import {
  clearSyncDataForSession,
  clearSyncQueueItems,
  createId,
  db,
  deletePin,
  deleteSyncSnapshots,
  ensureActiveSession,
  listPinsBySession,
  listReferences,
  listSyncQueue,
  listSyncSnapshots,
  notifyDbChanged,
  onLocalDbMutation,
  putPinRecordDirect,
  putSyncSnapshots,
  reindexSessionPins,
  updatePin,
  updateSessionSyncConfig,
} from '@/db/schema';
import type { PinRecord, ReferenceDNA, SessionRecord, ZSpectRuntimeMessage } from '@/types/zspect';
import {
  getValidAccessToken,
  GoogleAuthError,
  loadStoredAuth,
  signInWithGoogle,
  signOutGoogle,
} from './auth';
import { getEffectiveGoogleConfig } from './config';
import {
  appendSheetRows,
  applyZSpectFormattingToSheet,
  batchUpdateValues,
  createTabInSpreadsheet,
  createZSpectSpreadsheet,
  deleteSheetRowsDescending,
  ensureHeaderColumnsAndHideMeta,
  ensureZSpectSessionScreenshotsFolder,
  getDriveFileMeta,
  getSpreadsheetInfo,
  GoogleApiError,
  readSheetValues,
  revokeDriveFileAnyoneReader,
  setDriveFileAnyoneReader,
  updateSheetRowHeights,
  uploadPngToDrive,
} from './google-api';
import { computeThreeWaySyncPlan } from './merge-engine';
import { openGoogleSpreadsheetPicker, type PickerBridgeResult } from './picker';
import {
  buildCellRef,
  buildDriveViewUrl,
  buildPinSheetCellMap,
  buildScreenshotFormula,
  buildTechnicalContextRow,
  DEFAULT_TECH_TAB_NAME,
  isScreenshotFormulaCurrent,
  isValidDriveFileId,
  parseRemoteSheetRows,
  REQUIRED_EXISTING_TAB_COLUMNS,
  resolveSheetColumnMap,
  type SheetColumnMap,
  type SheetSemanticColumn,
} from './sheet-mapper';
import type {
  SessionSheetsSyncConfig,
  SessionSyncStatusSummary,
  SpreadsheetInfo,
  SyncConflictFieldItem,
  SyncEventNotification,
  SyncRuntimeStatus,
  UndoDeletedCacheEntry,
} from './types';

export interface AdaptivePollDecision {
  mode: 'foreground' | 'background' | 'paused';
  intervalMs: number;
}

export function computeAdaptivePollInterval(params: {
  hasForegroundClient: boolean;
  hasAnyClient: boolean;
  unchangedBackgroundPolls: number;
  consecutiveErrors: number;
  isOffline: boolean;
}): AdaptivePollDecision {
  if (!params.hasAnyClient) {
    return { mode: 'paused', intervalMs: 0 };
  }

  if (params.isOffline) {
    return {
      mode: params.hasForegroundClient ? 'foreground' : 'background',
      intervalMs: 15_000,
    };
  }

  if (params.consecutiveErrors > 0) {
    const backoff = Math.min(60_000, 5_000 * Math.pow(2, params.consecutiveErrors - 1));
    return {
      mode: params.hasForegroundClient ? 'foreground' : 'background',
      intervalMs: backoff,
    };
  }

  if (params.hasForegroundClient) {
    // 4 seconds (3–5s smart polling while HUD or Side Panel is open & visible)
    return { mode: 'foreground', intervalMs: 4_000 };
  }

  // Background backoff: 15s -> 30s
  const bgInterval = params.unchangedBackgroundPolls >= 2 ? 30_000 : 15_000;
  return { mode: 'background', intervalMs: bgInterval };
}

interface ConnectedClientState {
  kind: 'sidepanel' | 'hud';
  foreground: boolean;
}

const DEBOUNCE_PUSH_MS = 800;
const UNDO_CACHE_TTL_MS = 10 * 60 * 1000;

export interface SyncSessionOptions {
  forceFullRead?: boolean;
  automatic?: boolean;
  locale?: 'en' | 'vi';
}

interface PendingRerunEntry {
  forceFullRead: boolean;
  automatic: boolean;
  locale?: 'en' | 'vi';
  promise: Promise<void>;
  resolve: () => void;
  reject: (err: unknown) => void;
}

export class GoogleSheetsSyncManager {
  private clients = new Map<chrome.runtime.Port, ConnectedClientState>();
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private pushDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private inFlightSync = new Map<string, Promise<void>>();
  private pendingRerun = new Map<string, PendingRerunEntry>();
  private syncingSessions = new Set<string>();
  private unchangedBackgroundPolls = 0;
  private consecutiveErrors = 0;
  private authNeedsReauth = false;
  private undoCache = new Map<string, UndoDeletedCacheEntry>();
  private unsubscribeDbMutation: (() => void) | null = null;
  private initialized = false;

  init(): void {
    if (this.initialized) return;
    this.initialized = true;

    this.unsubscribeDbMutation = onLocalDbMutation((sessionId) => {
      this.scheduleDebouncedPush(sessionId);
    });

    if (typeof chrome !== 'undefined' && chrome.runtime?.onConnect) {
      chrome.runtime.onConnect.addListener((port) => {
        if (port.name === 'zspect-sidepanel' || port.name === 'zspect-hud') {
          this.registerClientPort(
            port,
            port.name === 'zspect-sidepanel' ? 'sidepanel' : 'hud',
          );
        }
      });
    }

    if (typeof self !== 'undefined' && typeof self.addEventListener === 'function') {
      self.addEventListener('online', () => {
        void this.triggerActiveSessionSync({ forceFullRead: false });
      });
    }
  }

  private registerClientPort(port: chrome.runtime.Port, kind: 'sidepanel' | 'hud'): void {
    this.clients.set(port, { kind, foreground: true });
    this.unchangedBackgroundPolls = 0;
    this.recomputePollingSchedule(true);

    port.onMessage.addListener((msg: { foreground?: boolean; active?: boolean }) => {
      const current = this.clients.get(port);
      if (!current) return;
      const nextFg =
        typeof msg?.foreground === 'boolean'
          ? msg.foreground
          : typeof msg?.active === 'boolean'
            ? msg.active
            : current.foreground;
      if (current.foreground !== nextFg) {
        current.foreground = nextFg;
        if (nextFg) this.unchangedBackgroundPolls = 0;
        this.recomputePollingSchedule(nextFg);
      }
    });

    port.onDisconnect.addListener(() => {
      this.clients.delete(port);
      this.recomputePollingSchedule(false);
    });
  }

  private getClientPresence(): { hasForegroundClient: boolean; hasAnyClient: boolean } {
    let hasForegroundClient = false;
    for (const state of this.clients.values()) {
      if (state.foreground) {
        hasForegroundClient = true;
        break;
      }
    }
    return {
      hasForegroundClient,
      hasAnyClient: this.clients.size > 0,
    };
  }

  private getCurrentPollDecision(): AdaptivePollDecision {
    const { hasForegroundClient, hasAnyClient } = this.getClientPresence();
    const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
    return computeAdaptivePollInterval({
      hasForegroundClient,
      hasAnyClient,
      unchangedBackgroundPolls: this.unchangedBackgroundPolls,
      consecutiveErrors: this.consecutiveErrors,
      isOffline,
    });
  }

  private recomputePollingSchedule(triggerSoon = false): void {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }

    const decision = this.getCurrentPollDecision();
    this.broadcastSyncStateUpdated();

    if (decision.mode === 'paused' || this.authNeedsReauth) {
      return;
    }

    const delay = triggerSoon ? Math.min(1200, decision.intervalMs) : decision.intervalMs;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.pollActiveSessionTick();
    }, delay);
  }

  private async pollActiveSessionTick(): Promise<void> {
    const { hasAnyClient } = this.getClientPresence();
    if (!hasAnyClient || this.authNeedsReauth) {
      return;
    }

    try {
      const auth = await loadStoredAuth();
      if (!auth) return;

      const session = await ensureActiveSession();
      if (session.sheetsSync?.autoSync) {
        await this.syncSession(session.id, { forceFullRead: false, automatic: true });
      }
    } finally {
      this.recomputePollingSchedule(false);
    }
  }

  scheduleDebouncedPush(sessionId: string): void {
    const existing = this.pushDebounceTimers.get(sessionId);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
      this.pushDebounceTimers.delete(sessionId);
      void this.syncSession(sessionId, { forceFullRead: false, automatic: true });
    }, DEBOUNCE_PUSH_MS);

    this.pushDebounceTimers.set(sessionId, timer);
  }

  async triggerActiveSessionSync(options?: { forceFullRead?: boolean }): Promise<void> {
    const session = await ensureActiveSession();
    if (session.sheetsSync?.autoSync) {
      await this.syncSession(session.id, {
        forceFullRead: Boolean(options?.forceFullRead),
        automatic: true,
      });
    }
  }

  private broadcastSyncStateUpdated(sessionId?: string): void {
    const msg: ZSpectRuntimeMessage = { type: 'ZSPECT_SYNC_STATE_UPDATED', sessionId };
    if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
      chrome.runtime.sendMessage(msg).catch(() => {});
    }
  }

  private broadcastSyncEvent(event: SyncEventNotification): void {
    const msg: ZSpectRuntimeMessage = { type: 'ZSPECT_SYNC_EVENT', event };
    if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
      chrome.runtime.sendMessage(msg).catch(() => {});
    }
  }

  private pruneUndoCache(): void {
    const cutoff = Date.now() - UNDO_CACHE_TTL_MS;
    for (const [token, entry] of this.undoCache.entries()) {
      if (entry.createdAt < cutoff) {
        this.undoCache.delete(token);
      }
    }
  }

  private async withValidToken<T>(operation: (token: string) => Promise<T>): Promise<T> {
    const token = await getValidAccessToken({ allowSilentRefresh: true });
    try {
      return await operation(token);
    } catch (err) {
      if (err instanceof GoogleApiError && err.isAuthError) {
        const refreshedToken = await getValidAccessToken({
          forceRefresh: true,
          allowSilentRefresh: true,
        });
        return operation(refreshedToken);
      }
      throw err;
    }
  }

  // ==========================================================================
  // Public Commands (invoked by SidePanel via background.ts message router)
  // ==========================================================================

  async getStatus(requestedSessionId?: string): Promise<SessionSyncStatusSummary> {
    const [auth, config, session] = await Promise.all([
      loadStoredAuth(),
      getEffectiveGoogleConfig(),
      requestedSessionId
        ? db.sessions.get(requestedSessionId).then((s) => s ?? ensureActiveSession())
        : ensureActiveSession(),
    ]);

    const queue = await listSyncQueue(session.id);
    const poll = this.getCurrentPollDecision();
    const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;

    const signedIn = Boolean(auth);
    const linked = Boolean(session.sheetsSync);
    let status: SyncRuntimeStatus = 'disconnected';

    if (!signedIn) {
      status = 'disconnected';
    } else if (this.authNeedsReauth) {
      status = 'auth-expired';
    } else if (!linked) {
      status = 'unlinked';
    } else if (this.syncingSessions.has(session.id)) {
      status = 'syncing';
    } else if (isOffline) {
      status = 'offline';
    } else if (!session.sheetsSync?.autoSync) {
      status = 'paused';
    } else if (session.sheetsSync.lastError) {
      status = 'error';
    } else {
      status = 'idle';
    }

    return {
      auth: {
        signedIn,
        needsReauth: this.authNeedsReauth,
        email: auth?.email,
        name: auth?.name,
      },
      config,
      sessionId: session.id,
      linked,
      syncConfig: session.sheetsSync,
      status,
      pollMode: session.sheetsSync?.autoSync ? poll.mode : 'paused',
      pollIntervalMs: session.sheetsSync?.autoSync ? poll.intervalMs : 0,
      pendingQueueCount: queue.length,
      lastSyncedAt: session.sheetsSync?.lastSyncedAt,
      lastError: session.sheetsSync?.lastError ?? null,
    };
  }

  async signIn(): Promise<SessionSyncStatusSummary> {
    await signInWithGoogle({ interactive: true });
    this.authNeedsReauth = false;
    this.consecutiveErrors = 0;
    this.recomputePollingSchedule(true);
    return this.getStatus();
  }

  async signOut(): Promise<SessionSyncStatusSummary> {
    await signOutGoogle();
    this.authNeedsReauth = false;
    this.consecutiveErrors = 0;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    this.broadcastSyncStateUpdated();
    return this.getStatus();
  }

  async createAndLinkSpreadsheet(
    sessionId: string,
    locale: 'en' | 'vi' = 'en',
  ): Promise<SessionSyncStatusSummary> {
    const session = await db.sessions.get(sessionId);
    if (!session) throw new Error('Session not found.');

    const created = await this.withValidToken((token) =>
      createZSpectSpreadsheet(token, {
        title: `ZSpect — ${session.title}`,
        locale,
      }),
    );

    const syncConfig: SessionSheetsSyncConfig = {
      spreadsheetId: created.spreadsheetId,
      spreadsheetName: created.title,
      spreadsheetUrl: created.spreadsheetUrl,
      sheetName: created.mainSheetName,
      sheetId: created.mainSheetId,
      techSheetName: created.techSheetName,
      techSheetId: created.techSheetId,
      inlineThumbnails: false,
      autoSync: true,
      linkedAt: Date.now(),
      lastError: null,
    };

    await clearSyncDataForSession(sessionId);
    await updateSessionSyncConfig(sessionId, syncConfig, true);
    await this.syncSession(sessionId, { forceFullRead: true, locale });
    this.recomputePollingSchedule(false);
    return this.getStatus(sessionId);
  }

  async openPicker(locale: 'en' | 'vi' = 'en'): Promise<{
    pickerResult: PickerBridgeResult;
    spreadsheetInfo?: SpreadsheetInfo;
  }> {
    const token = await getValidAccessToken({ allowSilentRefresh: true });
    const pickerResult = await openGoogleSpreadsheetPicker(token, locale);
    if (pickerResult.status === 'cancelled') {
      return { pickerResult };
    }

    const spreadsheetInfo = await this.withValidToken((t) =>
      getSpreadsheetInfo(t, pickerResult.fileId),
    );

    return {
      pickerResult,
      spreadsheetInfo,
    };
  }

  async inspectSpreadsheet(spreadsheetId: string): Promise<SpreadsheetInfo> {
    return this.withValidToken((token) => getSpreadsheetInfo(token, spreadsheetId));
  }

  async linkExistingSpreadsheet(params: {
    sessionId: string;
    spreadsheetId: string;
    sheetName: string;
    createNewTab?: boolean;
    locale?: 'en' | 'vi';
  }): Promise<SessionSyncStatusSummary> {
    const session = await db.sessions.get(params.sessionId);
    if (!session) throw new Error('Session not found.');

    const info = await this.withValidToken((token) =>
      getSpreadsheetInfo(token, params.spreadsheetId),
    );

    let targetTab = info.sheets.find((s) => s.title === params.sheetName);
    if (!targetTab && params.createNewTab) {
      targetTab = await this.withValidToken((token) =>
        createTabInSpreadsheet(token, params.spreadsheetId, params.sheetName, params.locale ?? 'en'),
      );
    }
    if (!targetTab) {
      throw new Error(`Tab "${params.sheetName}" was not found in "${info.title}".`);
    }

    const techTab = info.sheets.find((s) => s.title === DEFAULT_TECH_TAB_NAME);

    const syncConfig: SessionSheetsSyncConfig = {
      spreadsheetId: info.spreadsheetId,
      spreadsheetName: info.title,
      spreadsheetUrl: info.spreadsheetUrl,
      sheetName: targetTab.title,
      sheetId: targetTab.sheetId,
      techSheetName: techTab?.title,
      techSheetId: techTab?.sheetId,
      inlineThumbnails: false,
      autoSync: true,
      linkedAt: Date.now(),
      lastError: null,
    };

    await clearSyncDataForSession(params.sessionId);
    await updateSessionSyncConfig(params.sessionId, syncConfig, true);
    await this.syncSession(params.sessionId, {
      forceFullRead: true,
      locale: params.locale ?? 'en',
    });
    this.recomputePollingSchedule(false);
    return this.getStatus(params.sessionId);
  }

  async unlinkSession(sessionId: string): Promise<SessionSyncStatusSummary> {
    const debounce = this.pushDebounceTimers.get(sessionId);
    if (debounce) {
      clearTimeout(debounce);
      this.pushDebounceTimers.delete(sessionId);
    }
    await clearSyncDataForSession(sessionId);
    await updateSessionSyncConfig(sessionId, undefined, true);
    this.broadcastSyncStateUpdated(sessionId);
    return this.getStatus(sessionId);
  }

  async updateOptions(params: {
    sessionId: string;
    autoSync?: boolean;
    inlineThumbnails?: boolean;
  }): Promise<SessionSyncStatusSummary> {
    const session = await db.sessions.get(params.sessionId);
    if (!session?.sheetsSync) {
      throw new Error('Session is not linked to Google Sheets.');
    }

    const prevThumbnails = session.sheetsSync.inlineThumbnails;
    const nextConfig: SessionSheetsSyncConfig = {
      ...session.sheetsSync,
      autoSync: params.autoSync ?? session.sheetsSync.autoSync,
      inlineThumbnails: params.inlineThumbnails ?? session.sheetsSync.inlineThumbnails,
      lastError: null,
    };

    await updateSessionSyncConfig(params.sessionId, nextConfig, true);

    if (params.inlineThumbnails !== undefined && params.inlineThumbnails !== prevThumbnails) {
      await this.syncSession(params.sessionId, { forceFullRead: true });
    } else if (nextConfig.autoSync) {
      this.recomputePollingSchedule(true);
    } else {
      this.recomputePollingSchedule(false);
    }

    return this.getStatus(params.sessionId);
  }

  async formatLinkedSpreadsheet(
    sessionId: string,
    locale: 'en' | 'vi' = 'en',
  ): Promise<SessionSyncStatusSummary> {
    const session = await db.sessions.get(sessionId);
    const syncCfg = session?.sheetsSync;
    if (!session || !syncCfg) {
      throw new Error('Session is not linked to Google Sheets.');
    }
    const expectedLinkedAt = syncCfg.linkedAt;

    let sheetId = syncCfg.sheetId;
    let tabColCount: number | undefined;
    if (sheetId === undefined) {
      const info = await this.withValidToken((token) =>
        getSpreadsheetInfo(token, syncCfg.spreadsheetId),
      );
      const tab = info.sheets.find((s) => s.title === syncCfg.sheetName);
      if (!tab) {
        throw new Error(`Tab "${syncCfg.sheetName}" was not found in the spreadsheet.`);
      }
      sheetId = tab.sheetId;
      tabColCount = tab.columnCount;
    }

    const sheetValues = await this.withValidToken((token) =>
      readSheetValues(token, syncCfg.spreadsheetId, syncCfg.sheetName),
    );
    const headerRow = sheetValues[0] ?? [];
    const maxExistingRowLength = sheetValues.reduce((max, row) => Math.max(max, row.length), 0);
    const columnMap = await this.withValidToken((token) =>
      ensureHeaderColumnsAndHideMeta(token, {
        spreadsheetId: syncCfg.spreadsheetId,
        sheetId: sheetId!,
        sheetName: syncCfg.sheetName,
        currentColumnCount: tabColCount,
        headerRow,
        minNextColumn: maxExistingRowLength,
        locale,
      }),
    );

    await this.withValidToken((token) =>
      applyZSpectFormattingToSheet(token, {
        spreadsheetId: syncCfg.spreadsheetId,
        sheetId: sheetId!,
        columnMap,
        locale,
      }),
    );

    const refreshedMeta = await this.withValidToken((token) =>
      getDriveFileMeta(token, syncCfg.spreadsheetId),
    ).catch(() => null);

    await this.persistSyncConfigIfStillLinked(sessionId, expectedLinkedAt, {
      sheetId,
      lastDriveVersion: refreshedMeta?.version ?? syncCfg.lastDriveVersion,
      lastDriveModifiedTime: refreshedMeta?.modifiedTime ?? syncCfg.lastDriveModifiedTime,
      lastError: null,
    });

    this.broadcastSyncStateUpdated(sessionId);
    return this.getStatus(sessionId);
  }

  async restoreConflict(params: {
    sessionId: string;
    pinId: string;
    fields: SyncConflictFieldItem[];
  }): Promise<void> {
    const patch: Partial<PinRecord> = {};
    for (const item of params.fields) {
      (patch as Record<string, unknown>)[item.field] = item.localValue;
    }
    await updatePin(params.pinId, patch);
    await this.syncSession(params.sessionId, { forceFullRead: true });
  }

  async undoRemoteDelete(undoToken: string): Promise<{ restoredCount: number }> {
    this.pruneUndoCache();
    const entry = this.undoCache.get(undoToken);
    if (!entry) {
      throw new Error('Undo window expired for this deletion.');
    }
    this.undoCache.delete(undoToken);

    for (const pin of entry.pins) {
      await putPinRecordDirect({
        ...pin,
        updatedAt: Date.now(),
      });
    }
    await reindexSessionPins(entry.sessionId);
    notifyDbChanged('pins', entry.sessionId, false);
    await this.syncSession(entry.sessionId, { forceFullRead: true });
    return { restoredCount: entry.pins.length };
  }

  // ==========================================================================
  // Core 2-Way Sync Execution (Serialized Per Session)
  // ==========================================================================

  async syncSession(
    sessionId: string,
    options?: SyncSessionOptions,
  ): Promise<void> {
    const forceFullRead = Boolean(options?.forceFullRead);
    const automatic = Boolean(options?.automatic);
    const locale = options?.locale;

    const existing = this.inFlightSync.get(sessionId);
    if (existing) {
      let pending = this.pendingRerun.get(sessionId);
      if (!pending) {
        let resolveFn!: () => void;
        let rejectFn!: (err: unknown) => void;
        const promise = new Promise<void>((res, rej) => {
          resolveFn = res;
          rejectFn = rej;
        });
        pending = {
          forceFullRead,
          automatic,
          locale,
          promise,
          resolve: resolveFn,
          reject: rejectFn,
        };
        this.pendingRerun.set(sessionId, pending);
      } else {
        // Preserve strongest request flags: manual beats automatic, forceFullRead beats lightweight check
        pending.forceFullRead = pending.forceFullRead || forceFullRead;
        pending.automatic = pending.automatic && automatic;
        if (locale) pending.locale = locale;
      }
      await pending.promise;
      return;
    }

    const promise = this.executeSyncSession(sessionId, {
      forceFullRead,
      automatic,
      locale,
    }).finally(() => {
      this.inFlightSync.delete(sessionId);
      const next = this.pendingRerun.get(sessionId);
      if (next) {
        this.pendingRerun.delete(sessionId);
        this.syncSession(sessionId, {
          forceFullRead: next.forceFullRead,
          automatic: next.automatic,
          locale: next.locale,
        }).then(next.resolve, next.reject);
      }
    });

    this.inFlightSync.set(sessionId, promise);
    await promise;
  }

  private async isSessionStillLinked(
    sessionId: string,
    expectedLinkedAt: number,
  ): Promise<boolean> {
    const latest = await db.sessions.get(sessionId);
    return Boolean(latest?.sheetsSync && latest.sheetsSync.linkedAt === expectedLinkedAt);
  }

  private async persistSyncConfigIfStillLinked(
    sessionId: string,
    expectedLinkedAt: number,
    patch: Partial<SessionSheetsSyncConfig>,
  ): Promise<boolean> {
    const latest = await db.sessions.get(sessionId);
    if (!latest?.sheetsSync || latest.sheetsSync.linkedAt !== expectedLinkedAt) {
      return false;
    }
    await updateSessionSyncConfig(
      sessionId,
      {
        ...latest.sheetsSync,
        ...patch,
      },
      true,
    );
    return true;
  }

  private async ensureScreenshotUploadedAndPermitted(
    token: string,
    session: SessionRecord,
    syncCfg: SessionSheetsSyncConfig,
    pin: PinRecord,
  ): Promise<{
    driveFolderId?: string;
    fileId?: string;
    driveUrl?: string;
    isPublic?: boolean;
  }> {
    let driveFolderId = syncCfg.driveFolderId;
    let fileId = pin.driveImageFileId;
    let driveUrl = pin.driveImageUrl;
    let isPublic = Boolean(pin.driveImagePublic);

    if (!fileId && pin.croppedImageBlob) {
      if (!driveFolderId) {
        const folder = await ensureZSpectSessionScreenshotsFolder(token, session.title);
        driveFolderId = folder.id;
      }

      const fileName = `pin-${String(pin.orderIndex).padStart(2, '0')}-${pin.id.slice(0, 8)}.png`;
      try {
        const uploaded = await uploadPngToDrive(token, {
          fileName,
          folderId: driveFolderId,
          pngBlob: pin.croppedImageBlob,
        });
        fileId = uploaded.id;
        driveUrl = uploaded.webViewLink || buildDriveViewUrl(uploaded.id);
        isPublic = false;
      } catch (err) {
        if (err instanceof GoogleApiError && err.isNotFound) {
          // Folder was trashed/deleted in Drive -> recreate folder inside ZSpect/Screenshots and retry once
          const newFolder = await ensureZSpectSessionScreenshotsFolder(token, session.title);
          driveFolderId = newFolder.id;
          const uploaded = await uploadPngToDrive(token, {
            fileName,
            folderId: driveFolderId,
            pngBlob: pin.croppedImageBlob,
          });
          fileId = uploaded.id;
          driveUrl = uploaded.webViewLink || buildDriveViewUrl(uploaded.id);
          isPublic = false;
        } else {
          throw err;
        }
      }
    }

    if (fileId && isValidDriveFileId(fileId)) {
      if (syncCfg.inlineThumbnails && !isPublic) {
        await setDriveFileAnyoneReader(token, fileId);
        isPublic = true;
      } else if (!syncCfg.inlineThumbnails && isPublic) {
        await revokeDriveFileAnyoneReader(token, fileId);
        isPublic = false;
      }
    }

    return { driveFolderId, fileId, driveUrl, isPublic };
  }

  private async executeSyncSession(
    sessionId: string,
    options: { forceFullRead: boolean; automatic: boolean; locale?: 'en' | 'vi' },
  ): Promise<void> {
    const { forceFullRead, automatic, locale } = options;
    const session = await db.sessions.get(sessionId);
    const syncCfg = session?.sheetsSync;
    if (!session || !syncCfg) return;
    if (automatic && !syncCfg.autoSync) return;

    const expectedLinkedAt = syncCfg.linkedAt;

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.broadcastSyncStateUpdated(sessionId);
      return;
    }

    const pendingQueue = await listSyncQueue(sessionId);
    const capturedQueueIds = pendingQueue
      .map((item) => item.id)
      .filter((id): id is number => typeof id === 'number');
    const hasLocalChanges = pendingQueue.length > 0;

    let activeSyncCfg: SessionSheetsSyncConfig = { ...syncCfg };

    try {
      // Step 1: Lightweight Drive metadata check first (saves Sheets API read quota!)
      const driveMeta = await this.withValidToken((token) =>
        getDriveFileMeta(token, activeSyncCfg.spreadsheetId),
      );

      if (driveMeta.trashed) {
        const msg = 'Linked Spreadsheet was moved to Trash in Google Drive.';
        await this.persistSyncConfigIfStillLinked(sessionId, expectedLinkedAt, {
          autoSync: false,
          lastError: msg,
        });
        this.broadcastSyncEvent({ kind: 'sync-error', sessionId, message: msg });
        this.broadcastSyncStateUpdated(sessionId);
        return;
      }

      const driveChanged =
        !activeSyncCfg.lastDriveVersion ||
        !activeSyncCfg.lastDriveModifiedTime ||
        driveMeta.version !== activeSyncCfg.lastDriveVersion ||
        driveMeta.modifiedTime !== activeSyncCfg.lastDriveModifiedTime;

      if (!forceFullRead && !hasLocalChanges && !driveChanged) {
        this.consecutiveErrors = 0;
        const { hasForegroundClient } = this.getClientPresence();
        if (!hasForegroundClient) {
          this.unchangedBackgroundPolls++;
        }
        return;
      }

      this.syncingSessions.add(sessionId);
      this.unchangedBackgroundPolls = 0;
      this.broadcastSyncStateUpdated(sessionId);

      // Step 2: Read current Sheet rows & resolve headers
      let sheetValues = await this.withValidToken((token) =>
        readSheetValues(token, activeSyncCfg.spreadsheetId, activeSyncCfg.sheetName),
      );

      let headerRow = sheetValues[0] ?? [];
      let columnMap: SheetColumnMap = resolveSheetColumnMap(headerRow);

      const needsHeaderRepair =
        headerRow.length === 0 ||
        REQUIRED_EXISTING_TAB_COLUMNS.some((colKey) => columnMap[colKey] === undefined);

      if (needsHeaderRepair) {
        const info = await this.withValidToken((token) =>
          getSpreadsheetInfo(token, activeSyncCfg.spreadsheetId),
        );
        const tabInfo = info.sheets.find((s) => s.title === activeSyncCfg.sheetName);
        if (!tabInfo) {
          throw new Error(`Tab "${activeSyncCfg.sheetName}" no longer exists in Spreadsheet.`);
        }
        activeSyncCfg.sheetId = tabInfo.sheetId;
        const minNextColumn = sheetValues.reduce(
          (max, row) => Math.max(max, row.length),
          headerRow.length,
        );
        columnMap = await this.withValidToken((token) =>
          ensureHeaderColumnsAndHideMeta(token, {
            spreadsheetId: activeSyncCfg.spreadsheetId,
            sheetId: tabInfo.sheetId,
            sheetName: activeSyncCfg.sheetName,
            currentColumnCount: tabInfo.columnCount,
            headerRow,
            minNextColumn,
            locale,
          }),
        );
        if (sheetValues.length === 0) {
          sheetValues = [[]];
        }
      }

      // Abort cleanly if the user unlinked or deleted the session while we were reading Sheets
      if (!(await this.isSessionStillLinked(sessionId, expectedLinkedAt))) {
        return;
      }

      // Step 3: Compute deterministic 3-way merge plan
      const remoteRows = parseRemoteSheetRows(sheetValues, columnMap);
      const [localPins, snapshots, references] = await Promise.all([
        listPinsBySession(sessionId),
        listSyncSnapshots(sessionId),
        listReferences(),
      ]);
      const refMap = new Map<string, ReferenceDNA>(references.map((r) => [r.id, r]));
      const pendingDeletePinIds = new Set(
        pendingQueue.filter((q) => q.action === 'delete').map((q) => q.pinId),
      );

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();

      const plan = computeThreeWaySyncPlan({
        sessionId,
        localPins,
        remoteRows,
        snapshots,
        pendingDeletePinIds,
        nowMs,
        generateId: createId,
      });

      // Step 4: Upload missing screenshots & align Drive sharing permissions
      const localPinById = new Map(localPins.map((p) => [p.id, { ...p }]));
      const deletedLocalIds = new Set(plan.localDeletes.map((p) => p.id));

      for (const pin of localPinById.values()) {
        if (deletedLocalIds.has(pin.id)) continue;
        if (!pin.croppedImageBlob && !pin.driveImageFileId) continue;

        const uploadRes = await this.withValidToken((token) =>
          this.ensureScreenshotUploadedAndPermitted(token, session, activeSyncCfg, pin),
        );

        if (uploadRes.driveFolderId && uploadRes.driveFolderId !== activeSyncCfg.driveFolderId) {
          activeSyncCfg.driveFolderId = uploadRes.driveFolderId;
        }

        const driveChangedOnPin =
          uploadRes.fileId !== pin.driveImageFileId ||
          uploadRes.driveUrl !== pin.driveImageUrl ||
          Boolean(uploadRes.isPublic) !== Boolean(pin.driveImagePublic);

        if (driveChangedOnPin) {
          pin.driveImageFileId = uploadRes.fileId;
          pin.driveImageUrl = uploadRes.driveUrl;
          pin.driveImagePublic = uploadRes.isPublic;
          await updatePin(
            pin.id,
            {
              driveImageFileId: uploadRes.fileId,
              driveImageUrl: uploadRes.driveUrl,
              driveImagePublic: uploadRes.isPublic,
            },
            { skipSyncQueue: true },
          );
        }
      }

      if (!(await this.isSessionStillLinked(sessionId, expectedLinkedAt))) {
        return;
      }

      // Step 5: Execute remote Google Sheets writes (Patch -> Delete descending -> Append -> Row Heights)
      const rawBatchData: Array<{ range: string; values: unknown[][] }> = [];
      const formulaBatchData: Array<{ range: string; values: unknown[][] }> = [];
      const existingRowsNeedingHeight: number[] = [];

      for (const patch of plan.remoteRowPatches) {
        for (const [colKey, val] of Object.entries(patch.columns) as Array<
          [SheetSemanticColumn, string]
        >) {
          const colIdx = columnMap[colKey];
          if (colIdx === undefined) continue;
          rawBatchData.push({
            range: buildCellRef(activeSyncCfg.sheetName, patch.rowNumber, colIdx),
            values: [[val]],
          });
        }
      }

      // Ensure screenshot formulas on existing matched rows match current Drive ID & thumbnail mode
      if (columnMap.screenshot !== undefined) {
        for (const remoteRow of remoteRows) {
          if (!remoteRow.pinId) continue;
          const pin = localPinById.get(remoteRow.pinId);
          if (!pin || deletedLocalIds.has(pin.id) || !pin.driveImageFileId) continue;
          const expectedFormula = buildScreenshotFormula(
            pin.driveImageFileId,
            activeSyncCfg.inlineThumbnails,
          );
          if (
            expectedFormula &&
            !isScreenshotFormulaCurrent(
              remoteRow.rawScreenshot,
              pin.driveImageFileId,
              activeSyncCfg.inlineThumbnails,
            )
          ) {
            formulaBatchData.push({
              range: buildCellRef(activeSyncCfg.sheetName, remoteRow.rowNumber, columnMap.screenshot),
              values: [[expectedFormula]],
            });
            existingRowsNeedingHeight.push(remoteRow.rowNumber);
          }
        }
      }

      let didRemoteWrite = false;

      if (rawBatchData.length > 0) {
        await this.withValidToken((token) =>
          batchUpdateValues(token, activeSyncCfg.spreadsheetId, rawBatchData, 'RAW'),
        );
        didRemoteWrite = true;
      }

      if (formulaBatchData.length > 0) {
        await this.withValidToken((token) =>
          batchUpdateValues(token, activeSyncCfg.spreadsheetId, formulaBatchData, 'USER_ENTERED'),
        );
        didRemoteWrite = true;
      }

      // Delete rows removed locally BEFORE appending so final row indices stay exact
      const deletedRowNumbers: number[] = [];
      if (plan.remoteRowDeletes.length > 0) {
        if (activeSyncCfg.sheetId === undefined) {
          const info = await this.withValidToken((token) =>
            getSpreadsheetInfo(token, activeSyncCfg.spreadsheetId),
          );
          activeSyncCfg.sheetId = info.sheets.find((s) => s.title === activeSyncCfg.sheetName)?.sheetId;
        }
        if (activeSyncCfg.sheetId !== undefined) {
          const rowsToDelete = plan.remoteRowDeletes.map((d) => d.rowNumber);
          await this.withValidToken((token) =>
            deleteSheetRowsDescending(
              token,
              activeSyncCfg.spreadsheetId,
              activeSyncCfg.sheetId!,
              rowsToDelete,
            ),
          );
          deletedRowNumbers.push(...rowsToDelete);
          didRemoteWrite = true;
        }
      }

      // Translate surviving row numbers after deletions before applying row heights
      const finalRowsNeedingHeight: number[] = existingRowsNeedingHeight
        .filter((rowNum) => !deletedRowNumbers.includes(rowNum))
        .map((rowNum) => {
          const deletedAbove = deletedRowNumbers.filter((d) => d < rowNum).length;
          return rowNum - deletedAbove;
        });

      // Append new local pins (in post-delete row coordinates)
      if (plan.remoteAppends.length > 0) {
        const maxColIndex = Math.max(
          ...Object.values(columnMap).filter((v): v is number => v !== undefined),
          0,
        );
        const rowsToAppend: string[][] = [];
        const appendedFormulas: Array<{ offset: number; formula: string }> = [];

        plan.remoteAppends.forEach((rawPin, idx) => {
          const pin = localPinById.get(rawPin.id) ?? rawPin;
          const { rawValues, screenshotFormula } = buildPinSheetCellMap(
            pin,
            refMap,
            activeSyncCfg.inlineThumbnails,
            nowIso,
          );
          const rowArr = new Array<string>(maxColIndex + 1).fill('');
          for (const [colKey, val] of Object.entries(rawValues) as Array<
            [SheetSemanticColumn, string]
          >) {
            const colIdx = columnMap[colKey];
            if (colIdx !== undefined) {
              rowArr[colIdx] = val;
            }
          }
          rowsToAppend.push(rowArr);
          if (screenshotFormula) {
            appendedFormulas.push({ offset: idx, formula: screenshotFormula });
          }
        });

        const appendRes = await this.withValidToken((token) =>
          appendSheetRows(
            token,
            activeSyncCfg.spreadsheetId,
            activeSyncCfg.sheetName,
            rowsToAppend,
            'RAW',
            maxColIndex,
          ),
        );
        didRemoteWrite = true;

        if (
          appendRes.startRowNumber !== null &&
          columnMap.screenshot !== undefined &&
          appendedFormulas.length > 0
        ) {
          const appendFormulaWrites = appendedFormulas.map((item) => {
            const rowNum = appendRes.startRowNumber! + item.offset;
            finalRowsNeedingHeight.push(rowNum);
            return {
              range: buildCellRef(activeSyncCfg.sheetName, rowNum, columnMap.screenshot!),
              values: [[item.formula]],
            };
          });
          await this.withValidToken((token) =>
            batchUpdateValues(
              token,
              activeSyncCfg.spreadsheetId,
              appendFormulaWrites,
              'USER_ENTERED',
            ),
          );
        }
      }

      // Adjust row heights on true final row indices
      if (finalRowsNeedingHeight.length > 0 && activeSyncCfg.sheetId !== undefined) {
        const targetHeight = activeSyncCfg.inlineThumbnails ? 108 : 42;
        await this.withValidToken((token) =>
          updateSheetRowHeights(
            token,
            activeSyncCfg.spreadsheetId,
            activeSyncCfg.sheetId!,
            finalRowsNeedingHeight,
            targetHeight,
          ),
        ).catch(() => {
          // Non-critical visual formatting
        });
      }

      // Best-effort sync of Technical Context tab (Tab 2) — include remote deletes so Undo never creates duplicates
      const techDeletedPinIds = new Set<string>([
        ...plan.remoteRowDeletes.map((d) => d.pinId),
        ...plan.localDeletes.map((p) => p.id),
      ]);
      if (
        activeSyncCfg.techSheetName &&
        (plan.remoteAppends.length > 0 || techDeletedPinIds.size > 0)
      ) {
        await this.syncTechnicalContextTab(
          activeSyncCfg,
          plan.remoteAppends.map((p) => localPinById.get(p.id) ?? p),
          techDeletedPinIds,
        ).catch(() => {
          // Tab 2 sync is best-effort and must never fail Tab 1 sync
        });
      }

      if (!(await this.isSessionStillLinked(sessionId, expectedLinkedAt))) {
        return;
      }

      // Step 6: Apply local IndexedDB updates (with skipSyncQueue = true)
      for (const insertedPin of plan.localInserts) {
        await putPinRecordDirect(insertedPin, { skipSyncQueue: true });
      }

      for (const localUpd of plan.localUpdates) {
        await updatePin(localUpd.pinId, localUpd.patch, { skipSyncQueue: true });
      }

      if (plan.localDeletes.length > 0) {
        this.pruneUndoCache();
        const undoToken = createId();
        this.undoCache.set(undoToken, {
          sessionId,
          pins: plan.localDeletes,
          createdAt: nowMs,
        });

        for (const deletedPin of plan.localDeletes) {
          await deletePin(deletedPin.id, { skipSyncQueue: true });
        }

        this.broadcastSyncEvent({
          kind: 'remote-deleted',
          summary: {
            undoToken,
            sessionId,
            pins: plan.localDeletes.map((p) => ({
              id: p.id,
              orderIndex: p.orderIndex,
              note: p.note,
            })),
            createdAt: nowMs,
          },
        });
      }

      if (plan.localInserts.length > 0 || plan.localDeletes.length > 0) {
        await reindexSessionPins(sessionId);
        notifyDbChanged('pins', sessionId, true);
      }

      // Step 7: Persist snapshots & clear processed queue entries
      await putSyncSnapshots(plan.nextSnapshots);
      await deleteSyncSnapshots(sessionId, plan.snapshotDeletes);
      await clearSyncQueueItems(capturedQueueIds);

      // Step 8: Refresh Drive version/modifiedTime so our own writes don't trigger a redundant re-read
      let finalDriveVersion = driveMeta.version;
      let finalDriveModifiedTime = driveMeta.modifiedTime;
      if (didRemoteWrite) {
        const refreshedMeta = await this.withValidToken((token) =>
          getDriveFileMeta(token, activeSyncCfg.spreadsheetId),
        ).catch(() => null);
        if (refreshedMeta) {
          finalDriveVersion = refreshedMeta.version ?? finalDriveVersion;
          finalDriveModifiedTime = refreshedMeta.modifiedTime ?? finalDriveModifiedTime;
        }
      }

      await this.persistSyncConfigIfStillLinked(sessionId, expectedLinkedAt, {
        sheetId: activeSyncCfg.sheetId,
        driveFolderId: activeSyncCfg.driveFolderId,
        lastSyncedAt: Date.now(),
        lastDriveVersion: finalDriveVersion,
        lastDriveModifiedTime: finalDriveModifiedTime,
        lastError: null,
      });
      this.consecutiveErrors = 0;
      this.authNeedsReauth = false;

      // Step 9: Emit conflict & manual-row pull notifications
      for (const conflict of plan.conflicts) {
        this.broadcastSyncEvent({ kind: 'conflict', conflict });
      }
      if (plan.manualRowsImportedCount > 0) {
        this.broadcastSyncEvent({
          kind: 'pulled-manual-rows',
          sessionId,
          count: plan.manualRowsImportedCount,
        });
      }
    } catch (err) {
      this.consecutiveErrors++;

      const baseRecoveryPatch: Partial<SessionSheetsSyncConfig> = {
        sheetId: activeSyncCfg.sheetId,
        driveFolderId: activeSyncCfg.driveFolderId,
      };

      if (err instanceof GoogleAuthError) {
        if (err.code === 'TOKEN_EXPIRED' || err.code === 'NOT_SIGNED_IN') {
          this.authNeedsReauth = true;
        }
        await this.persistSyncConfigIfStillLinked(sessionId, expectedLinkedAt, {
          ...baseRecoveryPatch,
          lastError: err.message,
        });
      } else if (err instanceof GoogleApiError) {
        if (err.isNetworkError) {
          // Offline / transient network issue: keep queue intact, don't overwrite lastError harshly
          await this.persistSyncConfigIfStillLinked(sessionId, expectedLinkedAt, {
            ...baseRecoveryPatch,
            lastError: 'Offline — changes queued locally',
          });
        } else if (err.isNotFound || err.isForbidden) {
          const msg = err.isNotFound
            ? 'Spreadsheet not found or deleted.'
            : 'Permission denied on this Spreadsheet. Re-pick it with Google Picker.';
          await this.persistSyncConfigIfStillLinked(sessionId, expectedLinkedAt, {
            ...baseRecoveryPatch,
            autoSync: false,
            lastError: msg,
          });
          this.broadcastSyncEvent({ kind: 'sync-error', sessionId, message: msg });
        } else {
          await this.persistSyncConfigIfStillLinked(sessionId, expectedLinkedAt, {
            ...baseRecoveryPatch,
            lastError: err.message,
          });
        }
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        await this.persistSyncConfigIfStillLinked(sessionId, expectedLinkedAt, {
          ...baseRecoveryPatch,
          lastError: msg,
        });
      }
    } finally {
      this.syncingSessions.delete(sessionId);
      this.broadcastSyncStateUpdated(sessionId);
    }
  }

  private async syncTechnicalContextTab(
    syncCfg: SessionSheetsSyncConfig,
    appendedPins: PinRecord[],
    deletedPinIds: Set<string>,
  ): Promise<void> {
    if (!syncCfg.techSheetName) return;

    if (appendedPins.length > 0) {
      const techRows = appendedPins.map((pin) => buildTechnicalContextRow(pin));
      await this.withValidToken((token) =>
        appendSheetRows(
          token,
          syncCfg.spreadsheetId,
          syncCfg.techSheetName!,
          techRows,
          'RAW',
          6,
        ),
      );
    }

    if (deletedPinIds.size > 0 && syncCfg.techSheetId !== undefined) {
      const techValues = await this.withValidToken((token) =>
        readSheetValues(token, syncCfg.spreadsheetId, syncCfg.techSheetName!),
      );
      const rowsToDelete: number[] = [];
      for (let i = 1; i < techValues.length; i++) {
        const rowPinId = String(techValues[i]?.[6] ?? '').trim();
        if (rowPinId && deletedPinIds.has(rowPinId)) {
          rowsToDelete.push(i + 1);
        }
      }
      if (rowsToDelete.length > 0) {
        await this.withValidToken((token) =>
          deleteSheetRowsDescending(
            token,
            syncCfg.spreadsheetId,
            syncCfg.techSheetId!,
            rowsToDelete,
          ),
        );
      }
    }
  }
}

export const sheetsSyncManager = new GoogleSheetsSyncManager();
