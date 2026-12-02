import Dexie, { type Table } from 'dexie';
import type {
  SessionSheetsSyncConfig,
  SyncQueueItem,
  SyncSnapshotRecord,
} from '@/core/google-sheets/types';
import type { PinRecord, ReferenceDNA, SessionRecord } from '@/types/zspect';

export class ZSpectDatabase extends Dexie {
  sessions!: Table<SessionRecord, string>;
  pins!: Table<PinRecord, string>;
  references!: Table<ReferenceDNA, string>;
  syncSnapshots!: Table<SyncSnapshotRecord, [string, string]>;
  syncQueue!: Table<SyncQueueItem, number>;

  constructor() {
    super('ZSpectDB');
    this.version(1).stores({
      sessions: 'id, updatedAt, createdAt',
      pins: 'id, sessionId, [sessionId+orderIndex], type, severity, status, pageUrl, createdAt',
      references: 'id, &alias, sourceUrl, createdAt',
    });
    this.version(2).stores({
      sessions: 'id, updatedAt, createdAt',
      pins: 'id, sessionId, [sessionId+orderIndex], type, severity, status, pageUrl, createdAt',
      references: 'id, &alias, sourceUrl, createdAt',
      syncSnapshots: '[sessionId+pinId], sessionId, pinId',
      syncQueue: '++id, sessionId, pinId, createdAt',
    });
  }
}

export const db = new ZSpectDatabase();

const ACTIVE_SESSION_STORAGE_KEY = 'zspect_active_session_id';

type LocalMutationListener = (sessionId: string) => void;
const localMutationListeners = new Set<LocalMutationListener>();

export function onLocalDbMutation(listener: LocalMutationListener): () => void {
  localMutationListeners.add(listener);
  return () => localMutationListeners.delete(listener);
}

function emitLocalMutation(sessionId: string): void {
  for (const listener of localMutationListeners) {
    try {
      listener(sessionId);
    } catch {
      // Never break DB writes on listener errors
    }
  }
}

export function createId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `zs-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function defaultSessionTitle(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `QA Session — ${y}-${m}-${d}`;
}

async function getStoredSessionId(): Promise<string | null> {
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    const res = await chrome.storage.local.get(ACTIVE_SESSION_STORAGE_KEY);
    return (res[ACTIVE_SESSION_STORAGE_KEY] as string | undefined) ?? null;
  }
  return null;
}

export async function setStoredSessionId(sessionId: string): Promise<void> {
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    await chrome.storage.local.set({ [ACTIVE_SESSION_STORAGE_KEY]: sessionId });
  }
}

export function notifyDbChanged(
  entity: 'pins' | 'references' | 'sessions',
  sessionId?: string,
  fromSync = false,
): void {
  const payload = { type: 'ZSPECT_DB_UPDATED' as const, entity, sessionId, fromSync };
  if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
    chrome.runtime.sendMessage(payload).catch(() => {});
  }
  if (typeof chrome !== 'undefined' && chrome.tabs?.query) {
    chrome.tabs
      .query({})
      .then((tabs) => {
        for (const tab of tabs) {
          if (tab.id) {
            chrome.tabs.sendMessage(tab.id, payload).catch(() => {});
          }
        }
      })
      .catch(() => {});
  }
}

async function enqueueSyncMutationInTx(
  sessionId: string,
  pinId: string,
  action: 'upsert' | 'delete',
): Promise<boolean> {
  const session = await db.sessions.get(sessionId);
  if (!session?.sheetsSync) return false;

  const existing = await db.syncQueue
    .where('sessionId')
    .equals(sessionId)
    .filter((item) => item.pinId === pinId)
    .toArray();

  if (existing.length > 0) {
    const idsToDelete = existing
      .map((item) => item.id)
      .filter((id): id is number => typeof id === 'number');
    if (idsToDelete.length > 0) {
      await db.syncQueue.bulkDelete(idsToDelete);
    }
  }

  await db.syncQueue.add({
    sessionId,
    pinId,
    action,
    createdAt: Date.now(),
  });
  return true;
}

export async function enqueueSyncMutation(
  sessionId: string,
  pinId: string,
  action: 'upsert' | 'delete',
): Promise<boolean> {
  let queued = false;
  await db.transaction('rw', [db.sessions, db.syncQueue], async () => {
    queued = await enqueueSyncMutationInTx(sessionId, pinId, action);
  });
  if (queued) {
    emitLocalMutation(sessionId);
  }
  return queued;
}

export async function listSyncQueue(sessionId: string): Promise<SyncQueueItem[]> {
  return db.syncQueue.where('sessionId').equals(sessionId).sortBy('createdAt');
}

export async function clearSyncQueueItems(ids: number[]): Promise<void> {
  if (ids.length === 0) return;
  await db.syncQueue.bulkDelete(ids);
}

export async function listSyncSnapshots(sessionId: string): Promise<SyncSnapshotRecord[]> {
  return db.syncSnapshots.where('sessionId').equals(sessionId).toArray();
}

export async function putSyncSnapshots(records: SyncSnapshotRecord[]): Promise<void> {
  if (records.length === 0) return;
  await db.syncSnapshots.bulkPut(records);
}

export async function deleteSyncSnapshots(sessionId: string, pinIds: string[]): Promise<void> {
  if (pinIds.length === 0) return;
  await db.syncSnapshots.bulkDelete(pinIds.map((pinId) => [sessionId, pinId] as [string, string]));
}

export async function clearSyncDataForSession(sessionId: string): Promise<void> {
  await db.transaction('rw', [db.syncSnapshots, db.syncQueue], async () => {
    await db.syncSnapshots.where('sessionId').equals(sessionId).delete();
    await db.syncQueue.where('sessionId').equals(sessionId).delete();
  });
}

export async function updateSessionSyncConfig(
  sessionId: string,
  sheetsSync: SessionSheetsSyncConfig | undefined,
  fromSync = false,
): Promise<void> {
  await db.sessions.update(sessionId, {
    sheetsSync,
    updatedAt: Date.now(),
  });
  notifyDbChanged('sessions', sessionId, fromSync);
}

export async function ensureActiveSession(): Promise<SessionRecord> {
  const storedId = await getStoredSessionId();
  if (storedId) {
    const found = await db.sessions.get(storedId);
    if (found) return found;
  }

  const latest = await db.sessions.orderBy('updatedAt').reverse().first();
  if (latest) {
    await setStoredSessionId(latest.id);
    return latest;
  }

  return createSession(defaultSessionTitle());
}

export async function createSession(title?: string): Promise<SessionRecord> {
  const now = Date.now();
  const record: SessionRecord = {
    id: createId(),
    title: title?.trim() || defaultSessionTitle(),
    activeTabCollection: false,
    createdAt: now,
    updatedAt: now,
  };
  await db.sessions.put(record);
  await setStoredSessionId(record.id);
  notifyDbChanged('sessions', record.id);
  return record;
}

export async function renameSession(id: string, title: string): Promise<void> {
  await db.sessions.update(id, { title: title.trim(), updatedAt: Date.now() });
  notifyDbChanged('sessions', id);
}

export async function deleteSession(id: string): Promise<SessionRecord> {
  await db.transaction('rw', [db.sessions, db.pins, db.syncSnapshots, db.syncQueue], async () => {
    await db.pins.where('sessionId').equals(id).delete();
    await db.syncSnapshots.where('sessionId').equals(id).delete();
    await db.syncQueue.where('sessionId').equals(id).delete();
    await db.sessions.delete(id);
  });
  notifyDbChanged('sessions', id);
  return ensureActiveSession();
}

export async function listSessions(): Promise<SessionRecord[]> {
  return db.sessions.orderBy('updatedAt').reverse().toArray();
}

export type NewPinInput = Omit<PinRecord, 'id' | 'orderIndex' | 'createdAt'>;

export interface MutationSyncOptions {
  skipSyncQueue?: boolean;
}

export async function addPin(
  input: NewPinInput,
  options?: MutationSyncOptions,
): Promise<PinRecord> {
  const now = Date.now();
  let record!: PinRecord;
  let queued = false;

  await db.transaction('rw', [db.pins, db.sessions, db.syncQueue], async () => {
    const existing = await db.pins.where('sessionId').equals(input.sessionId).toArray();
    const maxOrder = existing.reduce((max, p) => Math.max(max, p.orderIndex), 0);

    record = {
      ...input,
      id: createId(),
      orderIndex: maxOrder + 1,
      createdAt: now,
      updatedAt: now,
    };

    await db.pins.put(record);
    await db.sessions.update(input.sessionId, { updatedAt: now });
    if (!options?.skipSyncQueue) {
      queued = await enqueueSyncMutationInTx(input.sessionId, record.id, 'upsert');
    }
  });

  if (queued) emitLocalMutation(input.sessionId);
  notifyDbChanged('pins', input.sessionId, Boolean(options?.skipSyncQueue));
  return record;
}

export async function putPinRecordDirect(
  pin: PinRecord,
  options?: MutationSyncOptions,
): Promise<PinRecord> {
  let queued = false;
  await db.transaction('rw', [db.pins, db.sessions, db.syncQueue], async () => {
    await db.pins.put(pin);
    await db.sessions.update(pin.sessionId, { updatedAt: Date.now() });
    if (!options?.skipSyncQueue) {
      queued = await enqueueSyncMutationInTx(pin.sessionId, pin.id, 'upsert');
    }
  });

  if (queued) emitLocalMutation(pin.sessionId);
  notifyDbChanged('pins', pin.sessionId, Boolean(options?.skipSyncQueue));
  return pin;
}

export async function updatePin(
  id: string,
  patch: Partial<Omit<PinRecord, 'id' | 'sessionId'>>,
  options?: MutationSyncOptions,
): Promise<void> {
  let sessionId: string | null = null;
  let queued = false;
  const now = Date.now();

  await db.transaction('rw', [db.pins, db.sessions, db.syncQueue], async () => {
    const pin = await db.pins.get(id);
    if (!pin) return;
    sessionId = pin.sessionId;
    await db.pins.update(id, {
      ...patch,
      updatedAt: patch.updatedAt ?? now,
    });
    await db.sessions.update(pin.sessionId, { updatedAt: now });
    if (!options?.skipSyncQueue) {
      queued = await enqueueSyncMutationInTx(pin.sessionId, id, 'upsert');
    }
  });

  if (!sessionId) return;
  if (queued) emitLocalMutation(sessionId);
  notifyDbChanged('pins', sessionId, Boolean(options?.skipSyncQueue));
}

export async function reindexSessionPins(sessionId: string): Promise<void> {
  await db.transaction('rw', [db.pins], async () => {
    const remaining = await db.pins.where('sessionId').equals(sessionId).sortBy('orderIndex');
    for (let i = 0; i < remaining.length; i++) {
      const item = remaining[i]!;
      if (item.orderIndex !== i + 1) {
        await db.pins.update(item.id, { orderIndex: i + 1 });
      }
    }
  });
}

export async function deletePin(id: string, options?: MutationSyncOptions): Promise<void> {
  let sessionId: string | null = null;
  let queued = false;

  await db.transaction('rw', [db.pins, db.sessions, db.syncQueue], async () => {
    const pin = await db.pins.get(id);
    if (!pin) return;
    sessionId = pin.sessionId;
    await db.pins.delete(id);
    const remaining = await db.pins.where('sessionId').equals(pin.sessionId).sortBy('orderIndex');
    for (let i = 0; i < remaining.length; i++) {
      const item = remaining[i]!;
      if (item.orderIndex !== i + 1) {
        await db.pins.update(item.id, { orderIndex: i + 1 });
      }
    }
    await db.sessions.update(pin.sessionId, { updatedAt: Date.now() });
    if (!options?.skipSyncQueue) {
      queued = await enqueueSyncMutationInTx(pin.sessionId, id, 'delete');
    }
  });

  if (!sessionId) return;
  if (queued) emitLocalMutation(sessionId);
  notifyDbChanged('pins', sessionId, Boolean(options?.skipSyncQueue));
}

export async function clearPinsBySession(
  sessionId: string,
  options?: MutationSyncOptions,
): Promise<void> {
  let queued = false;
  await db.transaction('rw', [db.pins, db.sessions, db.syncQueue], async () => {
    const existingPins = await db.pins.where('sessionId').equals(sessionId).toArray();
    await db.pins.where('sessionId').equals(sessionId).delete();
    await db.sessions.update(sessionId, { updatedAt: Date.now() });
    if (!options?.skipSyncQueue) {
      for (const pin of existingPins) {
        const added = await enqueueSyncMutationInTx(sessionId, pin.id, 'delete');
        if (added) queued = true;
      }
    }
  });

  if (queued) emitLocalMutation(sessionId);
  notifyDbChanged('pins', sessionId, Boolean(options?.skipSyncQueue));
}

export async function listPinsBySession(sessionId: string): Promise<PinRecord[]> {
  return db.pins.where('sessionId').equals(sessionId).sortBy('orderIndex');
}

export function normalizeRefAlias(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/^@ref:?/i, '')
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return cleaned || 'ui-sample';
}

export type NewReferenceInput = Omit<ReferenceDNA, 'id' | 'alias' | 'createdAt'> & {
  alias: string;
};

export async function saveReference(input: NewReferenceInput): Promise<ReferenceDNA> {
  const baseAlias = normalizeRefAlias(input.alias);
  let candidate = baseAlias;
  let suffix = 2;

  while (await db.references.where('alias').equals(candidate).first()) {
    candidate = `${baseAlias}-${suffix}`;
    suffix++;
  }

  const record: ReferenceDNA = {
    ...input,
    id: createId(),
    alias: candidate,
    createdAt: Date.now(),
  };

  await db.references.put(record);
  notifyDbChanged('references');
  return record;
}

export async function renameReference(id: string, newAlias: string): Promise<string> {
  const base = normalizeRefAlias(newAlias);
  let candidate = base;
  let suffix = 2;
  while (true) {
    const conflict = await db.references.where('alias').equals(candidate).first();
    if (!conflict || conflict.id === id) break;
    candidate = `${base}-${suffix}`;
    suffix++;
  }
  await db.references.update(id, { alias: candidate });
  notifyDbChanged('references');
  return candidate;
}

export async function deleteReference(id: string): Promise<void> {
  await db.references.delete(id);
  notifyDbChanged('references');
}

export async function listReferences(): Promise<ReferenceDNA[]> {
  return db.references.orderBy('createdAt').reverse().toArray();
}
