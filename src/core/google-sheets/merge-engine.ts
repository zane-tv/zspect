import type { PinRecord } from '@/types/zspect';
import {
  extractSyncedFieldsFromPin,
  type ParsedSheetRow,
  type SheetSemanticColumn,
} from './sheet-mapper';
import {
  SYNCED_PIN_FIELDS,
  type SyncConflictFieldItem,
  type SyncConflictRecord,
  type SyncedPinField,
  type SyncedPinFields,
  type SyncSnapshotRecord,
} from './types';

function assignSyncedField<K extends SyncedPinField>(
  target: Partial<SyncedPinFields>,
  field: K,
  value: SyncedPinFields[K],
): void {
  target[field] = value;
}

export interface LocalPinUpdatePlan {
  pinId: string;
  patch: Partial<SyncedPinFields> & { updatedAt: number };
}

export interface RemoteRowPatchPlan {
  rowNumber: number;
  pinId: string;
  columns: Partial<Record<SheetSemanticColumn, string>>;
  needsScreenshotUpdate?: boolean;
}

export interface RemoteRowDeletePlan {
  rowNumber: number;
  pinId: string;
}

export interface ThreeWaySyncPlan {
  localInserts: PinRecord[];
  localUpdates: LocalPinUpdatePlan[];
  localDeletes: PinRecord[];
  remoteAppends: PinRecord[];
  remoteRowPatches: RemoteRowPatchPlan[];
  remoteRowDeletes: RemoteRowDeletePlan[]; // sorted descending by rowNumber!
  nextSnapshots: SyncSnapshotRecord[];
  snapshotDeletes: string[];
  conflicts: SyncConflictRecord[];
  manualRowsImportedCount: number;
}

export interface ComputeSyncPlanInput {
  sessionId: string;
  localPins: PinRecord[];
  remoteRows: ParsedSheetRow[];
  snapshots: SyncSnapshotRecord[];
  pendingDeletePinIds: Set<string>;
  nowMs?: number;
  generateId: () => string;
}

function buildUnpinnedRecordFromRow(params: {
  sessionId: string;
  pinId: string;
  orderIndex: number;
  row: ParsedSheetRow;
  nowMs: number;
}): PinRecord {
  const { sessionId, pinId, orderIndex, row, nowMs } = params;
  let pageTitle = 'Google Sheets';
  if (row.rawPageUrl) {
    try {
      pageTitle = new URL(row.rawPageUrl).hostname || 'Google Sheets';
    } catch {
      pageTitle = 'Google Sheets';
    }
  }

  return {
    id: pinId,
    sessionId,
    orderIndex,
    type: row.fields.type,
    severity: row.fields.severity,
    status: row.fields.status,
    note: row.fields.note,
    assignee: row.fields.assignee || undefined,
    devNote: row.fields.devNote || undefined,
    isUnpinned: true,
    pageUrl: row.rawPageUrl || '',
    pageTitle,
    viewport: { width: 0, height: 0, dpr: 1 },
    boundingBox: { x: 0, y: 0, width: 0, height: 0 },
    selector: row.rawTarget || 'unpinned-sheet-row',
    cleanHtml: '',
    computedStyles: {},
    frameworkMeta: {
      framework: 'unknown',
      componentStack: [],
    },
    attachedRefIds: [],
    createdAt: nowMs,
    updatedAt: nowMs,
  };
}

export function computeThreeWaySyncPlan(input: ComputeSyncPlanInput): ThreeWaySyncPlan {
  const {
    sessionId,
    localPins,
    remoteRows,
    snapshots,
    pendingDeletePinIds,
    generateId,
  } = input;
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const localById = new Map(localPins.map((p) => [p.id, p]));
  const snapshotById = new Map(snapshots.map((s) => [s.pinId, s]));

  const localInserts: PinRecord[] = [];
  const localUpdates: LocalPinUpdatePlan[] = [];
  const localDeletes: PinRecord[] = [];
  const remoteAppends: PinRecord[] = [];
  const remoteRowPatches: RemoteRowPatchPlan[] = [];
  const remoteRowDeletes: RemoteRowDeletePlan[] = [];
  const nextSnapshots: SyncSnapshotRecord[] = [];
  const snapshotDeletes: string[] = [];
  const conflicts: SyncConflictRecord[] = [];
  let manualRowsImportedCount = 0;

  let nextOrderIndex = localPins.reduce((max, p) => Math.max(max, p.orderIndex), 0) + 1;

  // Deduplicate remote rows by _pin_id (if someone copy-pasted a row in Sheets,
  // treat the duplicate copy as a brand-new manual row needing its own _pin_id).
  const seenRemotePinIds = new Set<string>();
  const matchedRemoteByPinId = new Map<string, ParsedSheetRow>();
  const manualRows: ParsedSheetRow[] = [];

  for (const row of remoteRows) {
    if (!row.pinId) {
      manualRows.push(row);
      continue;
    }
    if (seenRemotePinIds.has(row.pinId)) {
      manualRows.push({ ...row, pinId: undefined });
      continue;
    }
    seenRemotePinIds.add(row.pinId);
    matchedRemoteByPinId.set(row.pinId, row);
  }

  // Case 1: Manual rows added directly in Google Sheets (no _pin_id)
  for (const row of manualRows) {
    const newPinId = generateId();
    const orderIndex = nextOrderIndex++;
    const importedPin = buildUnpinnedRecordFromRow({
      sessionId,
      pinId: newPinId,
      orderIndex,
      row,
      nowMs,
    });
    localInserts.push(importedPin);
    manualRowsImportedCount++;

    const patchCols: Partial<Record<SheetSemanticColumn, string>> = {
      pinId: newPinId,
      updatedAt: nowIso,
      type: importedPin.type,
      severity: importedPin.severity.toUpperCase(),
      status: importedPin.status,
    };
    if (!row.idDisplay) {
      patchCols.id = `#${orderIndex}`;
    }

    remoteRowPatches.push({
      rowNumber: row.rowNumber,
      pinId: newPinId,
      columns: patchCols,
    });

    nextSnapshots.push({
      sessionId,
      pinId: newPinId,
      fields: extractSyncedFieldsFromPin(importedPin),
      rowNumber: row.rowNumber,
      sheetUpdatedAt: nowIso,
      syncedAt: nowMs,
    });
  }

  // Cases 2, 5, 6: Remote rows with _pin_id
  for (const [pinId, row] of matchedRemoteByPinId.entries()) {
    const localPin = localById.get(pinId);
    const snapshot = snapshotById.get(pinId);

    // Case 5: Deleted locally in ZSpect -> delete row from Google Sheets
    if (!localPin && (pendingDeletePinIds.has(pinId) || snapshot)) {
      remoteRowDeletes.push({ rowNumber: row.rowNumber, pinId });
      snapshotDeletes.push(pinId);
      continue;
    }

    // Case 6: Remote row has _pin_id from another synced browser/teammate -> import locally
    if (!localPin && !snapshot) {
      const orderIndex = nextOrderIndex++;
      const importedPin = buildUnpinnedRecordFromRow({
        sessionId,
        pinId,
        orderIndex,
        row,
        nowMs,
      });
      localInserts.push(importedPin);
      nextSnapshots.push({
        sessionId,
        pinId,
        fields: extractSyncedFieldsFromPin(importedPin),
        rowNumber: row.rowNumber,
        sheetUpdatedAt: row.updatedAt ?? nowIso,
        syncedAt: nowMs,
      });
      continue;
    }

    // Case 2: Exists on BOTH sides -> 3-way field-level merge!
    if (localPin) {
      const localFields = extractSyncedFieldsFromPin(localPin);
      const remoteFields = row.fields;
      const baseFields = snapshot?.fields;

      const mergedFields: SyncedPinFields = { ...localFields };
      const localPatch: Partial<SyncedPinFields> = {};
      const remoteCols: Partial<Record<SheetSemanticColumn, string>> = {};
      const conflictItems: SyncConflictFieldItem[] = [];

      for (const field of SYNCED_PIN_FIELDS) {
        const localVal = localFields[field];
        const remoteVal = remoteFields[field];

        if (!baseFields) {
          if (localVal === remoteVal) continue;
          if (!localVal && remoteVal) {
            assignSyncedField(mergedFields, field, remoteVal);
            assignSyncedField(localPatch, field, remoteVal);
          } else if (localVal && !remoteVal) {
            remoteCols[field] = field === 'severity' ? localVal.toUpperCase() : localVal;
          } else {
            // Both non-empty & different without base snapshot: Sheet Wins + offer Restore local
            assignSyncedField(mergedFields, field, remoteVal);
            assignSyncedField(localPatch, field, remoteVal);
            conflictItems.push({
              field,
              localValue: localVal,
              remoteValue: remoteVal,
            });
          }
          continue;
        }

        const baseVal = baseFields[field];
        const localChanged = localVal !== baseVal;
        const remoteChanged = remoteVal !== baseVal;

        if (!localChanged && !remoteChanged) {
          continue;
        }
        if (localChanged && !remoteChanged) {
          // Only local changed -> push local value to Sheet
          remoteCols[field] = field === 'severity' ? localVal.toUpperCase() : localVal;
        } else if (!localChanged && remoteChanged) {
          // Only remote changed -> pull remote value to ZSpect
          assignSyncedField(mergedFields, field, remoteVal);
          assignSyncedField(localPatch, field, remoteVal);
        } else {
          // Both changed since last snapshot!
          if (localVal === remoteVal) {
            // Converged to identical value -> no conflict!
            continue;
          }
          // Same cell modified differently on both sides -> Sheet Wins + conflict toast!
          assignSyncedField(mergedFields, field, remoteVal);
          assignSyncedField(localPatch, field, remoteVal);
          conflictItems.push({
            field,
            localValue: localVal,
            remoteValue: remoteVal,
          });
        }
      }

      if (Object.keys(localPatch).length > 0) {
        localUpdates.push({
          pinId,
          patch: { ...localPatch, updatedAt: nowMs },
        });
      }

      const expectedIdDisplay = `#${localPin.orderIndex}`;
      const isManagedId = !row.idDisplay || /^#\d+$/.test(row.idDisplay);
      if (isManagedId && row.idDisplay !== expectedIdDisplay) {
        remoteCols.id = expectedIdDisplay;
      }

      const hasRemoteColChanges = Object.keys(remoteCols).length > 0;
      if (hasRemoteColChanges) {
        remoteCols.updatedAt = nowIso;
        remoteRowPatches.push({
          rowNumber: row.rowNumber,
          pinId,
          columns: remoteCols,
        });
      }

      if (conflictItems.length > 0) {
        conflicts.push({
          id: `${pinId}-${nowMs}`,
          sessionId,
          pinId,
          orderIndex: localPin.orderIndex,
          fields: conflictItems,
          createdAt: nowMs,
        });
      }

      nextSnapshots.push({
        sessionId,
        pinId,
        fields: mergedFields,
        rowNumber: row.rowNumber,
        sheetUpdatedAt: hasRemoteColChanges ? nowIso : row.updatedAt ?? snapshot?.sheetUpdatedAt,
        syncedAt: nowMs,
      });
    }
  }

  // Cases 3 & 4: Local pins NOT present in Google Sheets
  for (const localPin of localPins) {
    if (matchedRemoteByPinId.has(localPin.id)) continue;

    const wasSyncedBefore = snapshotById.has(localPin.id);
    if (wasSyncedBefore) {
      // Case 3: Row was deleted in Google Sheets -> delete Pin locally with Undo toast!
      localDeletes.push(localPin);
      snapshotDeletes.push(localPin.id);
    } else {
      // Case 4: Brand-new local Pin (or restored via Undo) -> append to Google Sheets!
      remoteAppends.push(localPin);
      nextSnapshots.push({
        sessionId,
        pinId: localPin.id,
        fields: extractSyncedFieldsFromPin(localPin),
        sheetUpdatedAt: nowIso,
        syncedAt: nowMs,
      });
    }
  }

  // Sort remoteRowDeletes descending by rowNumber so Google Sheets deleteDimension never shifts earlier indices!
  remoteRowDeletes.sort((a, b) => b.rowNumber - a.rowNumber);

  return {
    localInserts,
    localUpdates,
    localDeletes,
    remoteAppends,
    remoteRowPatches,
    remoteRowDeletes,
    nextSnapshots,
    snapshotDeletes,
    conflicts,
    manualRowsImportedCount,
  };
}
