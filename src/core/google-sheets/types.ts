import type { PinRecord, PinSeverity, PinStatus, PinType } from '@/types/zspect';

export const GOOGLE_DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const DEFAULT_PICKER_BRIDGE_URL = 'https://zane-tv.github.io/zspect/picker/';

export interface GoogleAuthState {
  accessToken: string;
  expiresAt: number;
  scope: string;
  clientIdUsed: string;
  email?: string;
  name?: string;
  picture?: string;
}

export interface EffectiveGoogleConfig {
  clientId: string;
  apiKey: string;
  appId: string;
  pickerBridgeUrl: string;
  configured: boolean;
  redirectUri: string;
}

export interface SessionSheetsSyncConfig {
  spreadsheetId: string;
  spreadsheetName: string;
  spreadsheetUrl: string;
  sheetName: string;
  sheetId?: number;
  techSheetName?: string;
  techSheetId?: number;
  driveFolderId?: string;
  inlineThumbnails: boolean;
  autoSync: boolean;
  linkedAt: number;
  lastSyncedAt?: number;
  lastDriveModifiedTime?: string;
  lastDriveVersion?: string;
  lastError?: string | null;
}

export const SYNCED_PIN_FIELDS = [
  'type',
  'severity',
  'status',
  'note',
  'assignee',
  'devNote',
] as const;

export type SyncedPinField = (typeof SYNCED_PIN_FIELDS)[number];

export interface SyncedPinFields {
  type: PinType;
  severity: PinSeverity;
  status: PinStatus;
  note: string;
  assignee: string;
  devNote: string;
}

export interface SyncSnapshotRecord {
  sessionId: string;
  pinId: string;
  fields: SyncedPinFields;
  rowNumber?: number;
  sheetUpdatedAt?: string;
  syncedAt: number;
}

export interface SyncQueueItem {
  id?: number;
  sessionId: string;
  pinId: string;
  action: 'upsert' | 'delete';
  createdAt: number;
}

export interface SpreadsheetTabInfo {
  sheetId: number;
  title: string;
  index: number;
  rowCount?: number;
  columnCount?: number;
}

export interface SpreadsheetInfo {
  spreadsheetId: string;
  title: string;
  spreadsheetUrl: string;
  sheets: SpreadsheetTabInfo[];
}

export interface SyncConflictFieldItem {
  field: SyncedPinField;
  localValue: string;
  remoteValue: string;
}

export interface SyncConflictRecord {
  id: string;
  sessionId: string;
  pinId: string;
  orderIndex: number;
  fields: SyncConflictFieldItem[];
  createdAt: number;
}

export interface RemoteDeleteUndoSummary {
  undoToken: string;
  sessionId: string;
  pins: Array<{
    id: string;
    orderIndex: number;
    note: string;
  }>;
  createdAt: number;
}

export type SyncRuntimeStatus =
  | 'disconnected'
  | 'unlinked'
  | 'idle'
  | 'syncing'
  | 'offline'
  | 'paused'
  | 'auth-expired'
  | 'error';

export interface SessionSyncStatusSummary {
  auth: {
    signedIn: boolean;
    needsReauth: boolean;
    email?: string;
    name?: string;
  };
  config: EffectiveGoogleConfig;
  sessionId: string;
  linked: boolean;
  syncConfig?: SessionSheetsSyncConfig;
  status: SyncRuntimeStatus;
  pollMode: 'foreground' | 'background' | 'paused';
  pollIntervalMs: number;
  pendingQueueCount: number;
  lastSyncedAt?: number;
  lastError?: string | null;
}

export type SyncEventNotification =
  | {
      kind: 'conflict';
      conflict: SyncConflictRecord;
    }
  | {
      kind: 'remote-deleted';
      summary: RemoteDeleteUndoSummary;
    }
  | {
      kind: 'pulled-manual-rows';
      sessionId: string;
      count: number;
    }
  | {
      kind: 'sync-error';
      sessionId: string;
      message: string;
    };

export interface UndoDeletedCacheEntry {
  sessionId: string;
  pins: PinRecord[];
  createdAt: number;
}
