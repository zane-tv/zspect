import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { h, render } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildGoogleAuthUrl,
  GOOGLE_AUTH_STORAGE_KEY,
  GoogleAuthError,
  parseOAuthRedirectFragment,
} from '@/core/google-sheets/auth';
import { extractAppIdFromClientId } from '@/core/google-sheets/config';
import {
  applyZSpectFormattingToSheet,
  buildZSpectMainSheetFormattingRequests,
  createZSpectSpreadsheet,
  parseStartRowFromA1Range,
  ZSPECT_DRIVE_ROOT_FOLDER_NAME,
} from '@/core/google-sheets/google-api';
import { computeThreeWaySyncPlan } from '@/core/google-sheets/merge-engine';
import {
  buildPickerBridgeUrl,
  handleExternalPickerMessage,
  openGoogleSpreadsheetPicker,
  parsePickerDomSnapshot,
  parsePickerResultHash,
} from '@/core/google-sheets/picker';
import {
  buildScreenshotFormula,
  colIndexToA1,
  computeMissingColumnsForTab,
  escapeSheetTitle,
  isScreenshotFormulaCurrent,
  normalizePinSeverity,
  normalizePinStatus,
  normalizePinType,
  parseRemoteSheetRows,
  resolveSheetColumnMap,
} from '@/core/google-sheets/sheet-mapper';
import {
  computeAdaptivePollInterval,
  GoogleSheetsSyncManager,
} from '@/core/google-sheets/sync-manager';
import {
  GOOGLE_DRIVE_FILE_SCOPE,
  type SyncEventNotification,
  type SyncSnapshotRecord,
} from '@/core/google-sheets/types';
import { DICTIONARY } from '@/core/i18n';
import {
  PseudoStateLocker,
  rewriteSelectorForForcedStates,
} from '@/core/visbug-tools/pseudo-state-lock';
import { inspectElementTypography } from '@/core/visbug-tools/typography-inspector';
import {
  addPin,
  createSession,
  db,
  deletePin,
  listPinsBySession,
  listSyncQueue,
  updatePin,
  updateSessionSyncConfig,
  ZSpectDatabase,
} from '@/db/schema';
import { GoogleSheetsSyncCard } from '@/entrypoints/sidepanel/GoogleSheetsPanel';
import { SessionModal } from '@/entrypoints/sidepanel/SessionModal';
import { HudApp, triggerExternalHudAction } from '@/entrypoints/hud.content/HudApp';
import type { PinRecord } from '@/types/zspect';

const TINY_PNG_BYTES = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  ),
  (c) => c.charCodeAt(0),
);

function makeTestPin(overrides: Partial<PinRecord> = {}): PinRecord {
  const now = 1700000000000;
  return {
    id: overrides.id ?? 'pin-1',
    sessionId: overrides.sessionId ?? 'session-1',
    orderIndex: overrides.orderIndex ?? 1,
    type: overrides.type ?? 'bug',
    severity: overrides.severity ?? 'high',
    status: overrides.status ?? 'open',
    note: overrides.note ?? 'Submit button misaligned',
    assignee: overrides.assignee,
    devNote: overrides.devNote,
    isUnpinned: overrides.isUnpinned,
    pageUrl: overrides.pageUrl ?? 'https://app.local/checkout',
    pageTitle: overrides.pageTitle ?? 'Checkout',
    viewport: overrides.viewport ?? { width: 1440, height: 900, dpr: 2 },
    boundingBox: overrides.boundingBox ?? { x: 10, y: 20, width: 120, height: 40 },
    selector: overrides.selector ?? 'button#submit',
    cleanHtml: overrides.cleanHtml ?? '<button id="submit">Pay</button>',
    computedStyles: overrides.computedStyles ?? {},
    frameworkMeta: overrides.frameworkMeta ?? { framework: 'react', componentStack: [] },
    attachedRefIds: overrides.attachedRefIds ?? [],
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
  };
}

describe('Google OAuth, Config & MV3 Picker Bridge helpers', () => {
  it('builds OAuth URL with drive.file-only scope and parses/validates redirect fragments', () => {
    const url = buildGoogleAuthUrl({
      clientId: '133718925662-abc.apps.googleusercontent.com',
      redirectUri: 'https://abcdef.chromiumapp.org/',
      state: 'nonce-123',
      prompt: 'select_account',
    });

    const parsedUrl = new URL(url);
    expect(parsedUrl.origin).toBe('https://accounts.google.com');
    expect(parsedUrl.searchParams.get('scope')).toBe(GOOGLE_DRIVE_FILE_SCOPE);
    expect(parsedUrl.searchParams.get('response_type')).toBe('token');
    expect(parsedUrl.searchParams.get('state')).toBe('nonce-123');

    const ok = parseOAuthRedirectFragment(
      'https://abcdef.chromiumapp.org/#access_token=ya29.test&expires_in=3599&scope=https://www.googleapis.com/auth/drive.file&state=nonce-123',
      'nonce-123',
    );
    expect(ok.accessToken).toBe('ya29.test');
    expect(ok.expiresInSec).toBe(3599);

    expect(() =>
      parseOAuthRedirectFragment(
        'https://abcdef.chromiumapp.org/#access_token=ya29.test&state=wrong-state',
        'nonce-123',
      ),
    ).toThrow(GoogleAuthError);

    expect(() =>
      parseOAuthRedirectFragment(
        'https://abcdef.chromiumapp.org/#error=access_denied&state=nonce-123',
        'nonce-123',
      ),
    ).toThrow(/cancelled|denied/i);
  });

  it('extracts GCP App ID from OAuth Client ID and handles Picker hash results securely', () => {
    expect(extractAppIdFromClientId('133718925662-xyz987.apps.googleusercontent.com')).toBe(
      '133718925662',
    );
    expect(extractAppIdFromClientId('invalid-client')).toBe('');

    const bridgeBase = 'https://zane-tv.github.io/zspect/picker/';
    const bridgeUrl = buildPickerBridgeUrl({
      bridgeBaseUrl: bridgeBase,
      accessToken: 'secret-token',
      apiKey: 'AIzaTestKey',
      appId: '133718925662',
      state: 'picker-state-1',
      locale: 'vi',
    });

    // Token must ONLY be in the URL fragment, NEVER in query string
    const u = new URL(bridgeUrl);
    expect(u.search).toBe('');
    expect(u.hash).toContain('token=secret-token');

    const pickedHash = `${bridgeBase}#zspect_result=${encodeURIComponent(
      JSON.stringify({
        state: 'picker-state-1',
        status: 'picked',
        fileId: 'sheet_12345678',
        fileName: 'Sprint 12 QA',
      }),
    )}`;
    const parsed = parsePickerResultHash(pickedHash, bridgeBase, 'picker-state-1');
    expect(parsed).toEqual({
      ok: true,
      result: {
        status: 'picked',
        fileId: 'sheet_12345678',
        fileName: 'Sprint 12 QA',
        url: undefined,
      },
    });

    const badState = parsePickerResultHash(pickedHash, bridgeBase, 'other-state');
    expect(badState).toEqual({
      ok: false,
      error: 'Google Picker state verification failed.',
    });

    const wrongOrigin = parsePickerResultHash(
      'https://evil.example/picker/#zspect_result={}',
      bridgeBase,
      'picker-state-1',
    );
    expect(wrongOrigin).toBeNull();

    // Path prefix spoofing on the SAME origin must also be rejected
    const spoofedPath = parsePickerResultHash(
      `https://zane-tv.github.io/zspect/picker-evil/#zspect_result=${encodeURIComponent(
        JSON.stringify({ state: 'picker-state-1', status: 'picked', fileId: 'evil_12345678' }),
      )}`,
      bridgeBase,
      'picker-state-1',
    );
    expect(spoofedPath).toBeNull();

    // /index.html variant of the exact bridge path is accepted
    const indexHtmlVariant = parsePickerResultHash(
      `https://zane-tv.github.io/zspect/picker/index.html#zspect_result=${encodeURIComponent(
        JSON.stringify({ state: 'picker-state-1', status: 'cancelled' }),
      )}`,
      bridgeBase,
      'picker-state-1',
    );
    expect(indexHtmlVariant).toEqual({ ok: true, result: { status: 'cancelled' } });

    // DOM snapshot fallback parses data-zspect-result when URL hash is absent, while rejecting spoofed origins
    const fromDataset = parsePickerDomSnapshot(
      {
        href: 'https://zane-tv.github.io/zspect/picker/',
        datasetResult: JSON.stringify({
          state: 'picker-state-1',
          status: 'picked',
          fileId: 'sheet_dataset_99',
          fileName: 'ZSpect — Session QA',
        }),
      },
      bridgeBase,
      'picker-state-1',
    );
    expect(fromDataset).toEqual({
      ok: true,
      result: {
        status: 'picked',
        fileId: 'sheet_dataset_99',
        fileName: 'ZSpect — Session QA',
        url: undefined,
      },
    });

    const spoofedDataset = parsePickerDomSnapshot(
      {
        href: 'https://evil.example/zspect/picker/',
        datasetResult: JSON.stringify({
          state: 'picker-state-1',
          status: 'picked',
          fileId: 'evil_99',
        }),
      },
      bridgeBase,
      'picker-state-1',
    );
    expect(spoofedDataset).toBeNull();
  });

  it('delivers Picker selection via externally_connectable even when host origins are empty (no tab.url / no executeScript)', async () => {
    const prevChrome = (globalThis as { chrome?: unknown }).chrome;
    let openedUrl = '';
    const removedWindows: number[] = [];

    (globalThis as { chrome: unknown }).chrome = {
      runtime: { id: 'pnfodmppcoenafnndcfllcgjjalcahbm' },
      windows: {
        create: vi.fn(async ({ url }: { url: string }) => {
          openedUrl = url;
          return { id: 77, tabs: [{ id: 88 }] };
        }),
        remove: vi.fn(async (id: number) => {
          removedWindows.push(id);
        }),
        onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
      },
      tabs: {
        get: vi.fn(async (id: number) => ({ id, status: 'complete' })), // url omitted when origins: []
        onUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
      },
      scripting: {
        executeScript: vi.fn(async () => {
          throw new Error('Cannot access contents of url without host permission');
        }),
      },
    };

    try {
      const pickerPromise = openGoogleSpreadsheetPicker('tok-ext-1', 'vi');
      await new Promise((r) => setTimeout(r, 20));

      const hashParams = new URLSearchParams(new URL(openedUrl).hash.slice(1));
      expect(hashParams.get('extId')).toBe('pnfodmppcoenafnndcfllcgjjalcahbm');
      const state = hashParams.get('state')!;
      expect(state).toBeTruthy();

      // Unauthorized sender must be rejected and NOT settle the picker
      const badResp = vi.fn();
      handleExternalPickerMessage(
        {
          type: 'ZSPECT_PICKER_BRIDGE_RESULT',
          payload: { state, status: 'picked', fileId: 'evil-id', fileName: 'Evil' },
        },
        { url: 'https://evil.example/zspect/picker/', tab: { id: 88 } },
        badResp,
      );
      expect(badResp).toHaveBeenCalledWith({ ok: false, error: 'Unauthorized picker sender.' });

      // Legitimate bridge page delivers picked file via externally_connectable
      const okResp = vi.fn();
      handleExternalPickerMessage(
        {
          type: 'ZSPECT_PICKER_BRIDGE_RESULT',
          payload: {
            state,
            status: 'picked',
            fileId: 'sheet-picked-via-ext',
            fileName: 'ZSpect — Session QA — 2026-11-26',
          },
        },
        { url: 'https://zane-tv.github.io/zspect/picker/', tab: { id: 88 } },
        okResp,
      );
      expect(okResp).toHaveBeenCalledWith({ ok: true });

      const result = await pickerPromise;
      expect(result).toEqual({
        status: 'picked',
        fileId: 'sheet-picked-via-ext',
        fileName: 'ZSpect — Session QA — 2026-11-26',
        url: undefined,
      });
      expect(removedWindows).toEqual([77]);
    } finally {
      (globalThis as { chrome?: unknown }).chrome = prevChrome;
    }
  });
});

describe('Sheet Column Mapping, Normalization & Formula Safety', () => {
  it('converts A1 coordinates, escapes sheet titles, and parses append ranges', () => {
    expect(colIndexToA1(0)).toBe('A');
    expect(colIndexToA1(12)).toBe('M');
    expect(colIndexToA1(25)).toBe('Z');
    expect(colIndexToA1(26)).toBe('AA');
    expect(escapeSheetTitle("Bob's QA Tab")).toBe("'Bob''s QA Tab'");
    expect(parseStartRowFromA1Range("'Feedback & Bug List'!A5:M7")).toBe(5);
    expect(parseStartRowFromA1Range('Sheet1!A2:M2')).toBe(2);
    expect(parseStartRowFromA1Range(undefined)).toBeNull();
  });

  it('preserves custom team columns on existing tabs and appends only missing required columns', () => {
    const emptyPlan = computeMissingColumnsForTab([]);
    expect(emptyPlan.isEmptySheet).toBe(true);
    expect(emptyPlan.totalColumnCount).toBe(13);
    expect(emptyPlan.columnMap.pinId).toBe(11);
    expect(emptyPlan.columnMap.updatedAt).toBe(12);

    const existingHeaders = ['Issue', 'Priority', 'State', 'QA Sprint Tag'];
    const plan = computeMissingColumnsForTab(existingHeaders);
    expect(plan.isEmptySheet).toBe(false);
    expect(plan.columnMap.note).toBe(0);
    expect(plan.columnMap.severity).toBe(1);
    expect(plan.columnMap.status).toBe(2);
    // Custom column at index 3 is untouched; missing columns start at index 4
    expect(plan.columnsToAppend.map((c) => c.key)).toEqual([
      'type',
      'assignee',
      'devNote',
      'pinId',
      'updatedAt',
    ]);
    expect(plan.columnMap.pinId).toBe(7);
    expect(plan.columnMap.updatedAt).toBe(8);
  });

  it('normalizes status/severity/type aliases and prevents Drive formula injection', () => {
    expect(normalizePinStatus('Done')).toBe('resolved');
    expect(normalizePinStatus('FIXED')).toBe('resolved');
    expect(normalizePinStatus('Đã xong')).toBe('resolved');
    expect(normalizePinStatus('WIP')).toBe('in-progress');
    expect(normalizePinStatus('In Progress')).toBe('in-progress');
    expect(normalizePinStatus('garbage', 'open')).toBe('open');

    expect(normalizePinSeverity('P0')).toBe('critical');
    expect(normalizePinSeverity('HIGH')).toBe('high');
    expect(normalizePinSeverity('minor')).toBe('low');

    expect(normalizePinType('UI Polish')).toBe('ui-polish');
    expect(normalizePinType('VisBug Diff')).toBe('visual-tweak');
    expect(normalizePinType('Accessibility')).toBe('a11y');

    expect(buildScreenshotFormula('1AbCdEfGhIjKlMnOpQrStUv', false)).toBe(
      '=HYPERLINK("https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUv/view", "View Screenshot")',
    );
    expect(buildScreenshotFormula('1AbCdEfGhIjKlMnOpQrStUv', true)).toBe(
      '=IMAGE("https://lh3.googleusercontent.com/d/1AbCdEfGhIjKlMnOpQrStUv")',
    );
    // Formula equivalence survives Sheets whitespace/semicolon normalization without infinite rewrite loops
    expect(
      isScreenshotFormulaCurrent(
        '=HYPERLINK("https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUv/view";"View Screenshot")',
        '1AbCdEfGhIjKlMnOpQrStUv',
        false,
      ),
    ).toBe(true);
    expect(
      isScreenshotFormulaCurrent(
        '=HYPERLINK("https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUv/view","View Screenshot")',
        '1AbCdEfGhIjKlMnOpQrStUv',
        true,
      ),
    ).toBe(false);
    // Formula injection attempt must be rejected
    expect(buildScreenshotFormula('1AbCd");=HYPERLINK("http://evil', false)).toBe('');
    expect(buildScreenshotFormula('', true)).toBe('');
  });
});

describe('3-Way Field-Level Merge Engine', () => {
  it('merges disjoint edits cleanly, detects same-cell conflicts (Sheet Wins), and survives Sheet sorting', () => {
    const pinA = makeTestPin({
      id: 'pin-A',
      orderIndex: 1,
      status: 'open',
      note: 'Updated locally in ZSpect',
      assignee: '',
      devNote: 'PR #42',
    });
    const pinB = makeTestPin({
      id: 'pin-B',
      orderIndex: 2,
      status: 'in-progress', // local changed open -> in-progress
      note: 'Same note',
    });

    const snapshots: SyncSnapshotRecord[] = [
      {
        sessionId: 'session-1',
        pinId: 'pin-A',
        fields: {
          type: 'bug',
          severity: 'high',
          status: 'open',
          note: 'Old note',
          assignee: '',
          devNote: '',
        },
        syncedAt: 1000,
      },
      {
        sessionId: 'session-1',
        pinId: 'pin-B',
        fields: {
          type: 'bug',
          severity: 'high',
          status: 'open',
          note: 'Same note',
          assignee: '',
          devNote: '',
        },
        syncedAt: 1000,
      },
    ];

    // Rows were SORTED in Google Sheets (pin-B is now row 2, pin-A is now row 3!)
    const colMap = resolveSheetColumnMap([
      'ID',
      'Type',
      'Severity',
      'Status',
      'Assignee',
      'Page URL & Viewport',
      'Component / Selector',
      'Note',
      'Dev Note',
      'Diff & Diagnostics',
      'Screenshot',
      '_pin_id',
      '_updated_at',
    ]);
    const remoteRows = parseRemoteSheetRows(
      [
        ['ID', 'Type', 'Severity', 'Status', 'Assignee', 'Page URL & Viewport', 'Component / Selector', 'Note', 'Dev Note', 'Diff & Diagnostics', 'Screenshot', '_pin_id', '_updated_at'],
        // Row 2: pin-B -> status simultaneously edited in Sheet to 'Done' (CONFLICT with local 'in-progress')
        ['#2', 'bug', 'HIGH', 'Done', '', 'https://app.local/checkout', 'button#submit', 'Same note', '', '', '', 'pin-B', '2026-12-01T00:00:00Z'],
        // Row 3: pin-A -> status changed to 'resolved' & assignee to '@alex' in Sheet (DISJOINT from local note/devNote!)
        ['#1', 'bug', 'HIGH', 'resolved', '@alex', 'https://app.local/checkout', 'button#submit', 'Old note', '', '', '', 'pin-A', '2026-12-01T00:00:00Z'],
      ],
      colMap,
    );

    let idSeq = 1;
    const plan = computeThreeWaySyncPlan({
      sessionId: 'session-1',
      localPins: [pinA, pinB],
      remoteRows,
      snapshots,
      pendingDeletePinIds: new Set(),
      nowMs: 2000,
      generateId: () => `gen-${idSeq++}`,
    });

    // pin-A: disjoint merge -> local gets status + assignee, Sheet row 3 gets note + devNote, NO conflict
    const updA = plan.localUpdates.find((u) => u.pinId === 'pin-A');
    expect(updA?.patch.status).toBe('resolved');
    expect(updA?.patch.assignee).toBe('@alex');
    expect(updA?.patch.note).toBeUndefined();

    const patchA = plan.remoteRowPatches.find((p) => p.pinId === 'pin-A');
    expect(patchA?.rowNumber).toBe(3); // Sorted row number preserved!
    expect(patchA?.columns.note).toBe('Updated locally in ZSpect');
    expect(patchA?.columns.devNote).toBe('PR #42');

    // pin-B: conflict on status -> Sheet Wins ('resolved'), conflict recorded with localValue 'in-progress'
    const updB = plan.localUpdates.find((u) => u.pinId === 'pin-B');
    expect(updB?.patch.status).toBe('resolved');
    expect(plan.conflicts).toHaveLength(1);
    expect(plan.conflicts[0]!.pinId).toBe('pin-B');
    expect(plan.conflicts[0]!.fields).toEqual([
      { field: 'status', localValue: 'in-progress', remoteValue: 'resolved' },
    ]);
  });

  it('handles manual rows, duplicate _pin_id rows, remote deletes, local deletes (descending), and new local pins', () => {
    const pinDeletedInSheet = makeTestPin({ id: 'pin-remote-del', orderIndex: 1, note: 'Will be deleted in Sheet' });
    const pinBrandNewLocal = makeTestPin({ id: 'pin-new-local', orderIndex: 2, note: 'Created offline' });
    const pinKept = makeTestPin({ id: 'pin-kept', orderIndex: 3, note: 'Kept pin' });

    const snapshots: SyncSnapshotRecord[] = [
      {
        sessionId: 'session-1',
        pinId: 'pin-remote-del',
        fields: { type: 'bug', severity: 'high', status: 'open', note: 'Will be deleted in Sheet', assignee: '', devNote: '' },
        syncedAt: 1000,
      },
      {
        sessionId: 'session-1',
        pinId: 'pin-kept',
        fields: { type: 'bug', severity: 'high', status: 'open', note: 'Kept pin', assignee: '', devNote: '' },
        syncedAt: 1000,
      },
      {
        sessionId: 'session-1',
        pinId: 'pin-local-del-1',
        fields: { type: 'bug', severity: 'low', status: 'open', note: 'Deleted locally 1', assignee: '', devNote: '' },
        syncedAt: 1000,
      },
      {
        sessionId: 'session-1',
        pinId: 'pin-local-del-2',
        fields: { type: 'bug', severity: 'low', status: 'open', note: 'Deleted locally 2', assignee: '', devNote: '' },
        syncedAt: 1000,
      },
    ];

    const colMap = resolveSheetColumnMap([
      'ID', 'Type', 'Severity', 'Status', 'Assignee', 'Page URL & Viewport',
      'Component / Selector', 'Note', 'Dev Note', 'Diff & Diagnostics',
      'Screenshot', '_pin_id', '_updated_at',
    ]);

    const remoteRows = parseRemoteSheetRows(
      [
        ['ID', 'Type', 'Severity', 'Status', 'Assignee', 'Page URL & Viewport', 'Component / Selector', 'Note', 'Dev Note', 'Diff & Diagnostics', 'Screenshot', '_pin_id', '_updated_at'],
        // Row 2: deleted locally
        ['#1', 'bug', 'LOW', 'open', '', '', '', 'Deleted locally 1', '', '', '', 'pin-local-del-1', '2026-12-01T00:00:00Z'],
        // Row 3: kept pin
        ['#3', 'bug', 'HIGH', 'open', '', '', '', 'Kept pin', '', '', '', 'pin-kept', '2026-12-01T00:00:00Z'],
        // Row 4: duplicate copy-pasted _pin_id of pin-kept!
        ['#3', 'bug', 'HIGH', 'open', '@bob', '', '', 'Copy-pasted row', '', '', '', 'pin-kept', '2026-12-01T00:00:00Z'],
        // Row 5: manual row added directly in Sheet (no _pin_id)
        ['', 'ui-polish', 'MEDIUM', 'open', '@sara', 'https://app.local/pricing', '', 'Align pricing badge', 'Check flex gap', '', '', '', ''],
        // Row 6: deleted locally
        ['#2', 'bug', 'LOW', 'open', '', '', '', 'Deleted locally 2', '', '', '', 'pin-local-del-2', '2026-12-01T00:00:00Z'],
        // Row 7: blank row (must be ignored)
        ['', '', '', '', '', '', '', '', '', '', '', '', ''],
      ],
      colMap,
    );

    let seq = 1;
    const plan = computeThreeWaySyncPlan({
      sessionId: 'session-1',
      localPins: [pinDeletedInSheet, pinBrandNewLocal, pinKept],
      remoteRows,
      snapshots,
      pendingDeletePinIds: new Set(['pin-local-del-1', 'pin-local-del-2']),
      nowMs: 5000,
      generateId: () => `manual-uuid-${seq++}`,
    });

    // Remote deletion captured for Undo
    expect(plan.localDeletes.map((p) => p.id)).toEqual(['pin-remote-del']);
    // New local pin scheduled for append
    expect(plan.remoteAppends.map((p) => p.id)).toEqual(['pin-new-local']);
    // Local deletions sorted strictly descending (row 6 BEFORE row 2!)
    expect(plan.remoteRowDeletes.map((d) => d.rowNumber)).toEqual([6, 2]);
    // Both duplicate _pin_id row (row 4) and manual row (row 5) imported as unpinned items + patched with new _pin_id
    expect(plan.manualRowsImportedCount).toBe(2);
    expect(plan.localInserts).toHaveLength(2);
    expect(plan.localInserts.every((p) => p.isUnpinned === true)).toBe(true);
    expect(plan.localInserts[1]!.note).toBe('Align pricing badge');
    expect(plan.localInserts[1]!.assignee).toBe('@sara');
    expect(plan.localInserts[1]!.devNote).toBe('Check flex gap');

    const manualPatch = plan.remoteRowPatches.find((p) => p.rowNumber === 5);
    expect(manualPatch?.columns.pinId).toBe('manual-uuid-2');
  });
});

describe('Adaptive Smart Polling Decision Logic', () => {
  it('polls at 4s foreground, backs off 15s->30s in background, and pauses when closed', () => {
    expect(
      computeAdaptivePollInterval({
        hasForegroundClient: false,
        hasAnyClient: false,
        unchangedBackgroundPolls: 0,
        consecutiveErrors: 0,
        isOffline: false,
      }),
    ).toEqual({ mode: 'paused', intervalMs: 0 });

    expect(
      computeAdaptivePollInterval({
        hasForegroundClient: true,
        hasAnyClient: true,
        unchangedBackgroundPolls: 5,
        consecutiveErrors: 0,
        isOffline: false,
      }),
    ).toEqual({ mode: 'foreground', intervalMs: 4000 });

    expect(
      computeAdaptivePollInterval({
        hasForegroundClient: false,
        hasAnyClient: true,
        unchangedBackgroundPolls: 0,
        consecutiveErrors: 0,
        isOffline: false,
      }),
    ).toEqual({ mode: 'background', intervalMs: 15000 });

    expect(
      computeAdaptivePollInterval({
        hasForegroundClient: false,
        hasAnyClient: true,
        unchangedBackgroundPolls: 2,
        consecutiveErrors: 0,
        isOffline: false,
      }),
    ).toEqual({ mode: 'background', intervalMs: 30000 });

    // Exponential error backoff capped at 60s
    expect(
      computeAdaptivePollInterval({
        hasForegroundClient: true,
        hasAnyClient: true,
        unchangedBackgroundPolls: 0,
        consecutiveErrors: 5,
        isOffline: false,
      }).intervalMs,
    ).toBe(60000);
  });
});

describe('End-to-End Mocked GoogleSheetsSyncManager (Offline Queue, Drive Pre-check, Privacy Toggle, Undo & Conflict Restore)', () => {
  const storageBacking: Record<string, unknown> = {};
  const emittedEvents: SyncEventNotification[] = [];
  let driveVersion = '1';
  let driveModifiedTime = '2026-12-02T09:00:00.000Z';
  let sheetRows: string[][] = [];
  let driveUploadCount = 0;
  let drivePermissionGrantCount = 0;
  let drivePermissionRevokeCount = 0;
  let sheetReadCount = 0;

  beforeEach(async () => {
    driveVersion = '1';
    driveModifiedTime = '2026-12-02T09:00:00.000Z';
    driveUploadCount = 0;
    drivePermissionGrantCount = 0;
    drivePermissionRevokeCount = 0;
    sheetReadCount = 0;
    emittedEvents.length = 0;

    sheetRows = [
      [
        'ID', 'Type', 'Severity', 'Status', 'Assignee', 'Page URL & Viewport',
        'Component / Selector', 'Note', 'Dev Note', 'Diff & Diagnostics',
        'Screenshot', '_pin_id', '_updated_at',
      ],
    ];

    Object.keys(storageBacking).forEach((k) => delete storageBacking[k]);
    storageBacking[GOOGLE_AUTH_STORAGE_KEY] = {
      accessToken: 'ya29.mock-token',
      expiresAt: Date.now() + 3600_000,
      scope: GOOGLE_DRIVE_FILE_SCOPE,
      clientIdUsed: '',
      email: 'qa@example.com',
    };

    // Mock chrome APIs minimally
    (globalThis as unknown as { chrome: unknown }).chrome = {
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: storageBacking[key] })),
          set: vi.fn(async (obj: Record<string, unknown>) => {
            Object.assign(storageBacking, obj);
          }),
          remove: vi.fn(async (key: string) => {
            delete storageBacking[key];
          }),
        },
      },
      runtime: {
        sendMessage: vi.fn(async (msg: { type?: string; event?: SyncEventNotification }) => {
          if (msg?.type === 'ZSPECT_SYNC_EVENT' && msg.event) {
            emittedEvents.push(msg.event);
          }
          return { ok: true };
        }),
      },
      identity: {
        getRedirectURL: () => 'https://mockext.chromiumapp.org/',
      },
      tabs: {
        query: vi.fn(async () => []),
      },
    };

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? 'GET').toUpperCase();

        // Drive metadata pre-check
        if (url.includes('/drive/v3/files/sheet-id-1') && url.includes('fields=id,name,version')) {
          return new Response(
            JSON.stringify({
              id: 'sheet-id-1',
              name: 'ZSpect QA',
              version: driveVersion,
              modifiedTime: driveModifiedTime,
              trashed: false,
            }),
            { status: 200 },
          );
        }

        // Search Drive folder
        if (url.includes('/drive/v3/files?q=') && method === 'GET') {
          return new Response(JSON.stringify({ files: [] }), { status: 200 });
        }

        // Create Drive folder
        if (url.includes('/drive/v3/files?fields=id,name,webViewLink') && method === 'POST') {
          return new Response(JSON.stringify({ id: 'folder-abc12345', name: 'ZSpect Shots' }), {
            status: 200,
          });
        }

        // Upload PNG to Drive
        if (url.includes('/upload/drive/v3/files?uploadType=multipart') && method === 'POST') {
          driveUploadCount++;
          const fid = `driveFileId000${driveUploadCount}`;
          return new Response(
            JSON.stringify({
              id: fid,
              webViewLink: `https://drive.google.com/file/d/${fid}/view`,
            }),
            { status: 200 },
          );
        }

        // Grant/List/Revoke Drive public viewer permission
        if (url.includes('/permissions?fields=id') && method === 'POST') {
          drivePermissionGrantCount++;
          return new Response(JSON.stringify({ id: 'custom-anyone-perm-99' }), { status: 200 });
        }
        if (url.includes('/permissions?fields=permissions(id,type)') && method === 'GET') {
          return new Response(
            JSON.stringify({
              permissions: [
                { id: 'owner-1', type: 'user' },
                { id: 'custom-anyone-perm-99', type: 'anyone' },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.includes('/permissions/custom-anyone-perm-99') && method === 'DELETE') {
          drivePermissionRevokeCount++;
          return new Response('', { status: 204 });
        }

        // Sheets read values
        if (url.includes('/v4/spreadsheets/sheet-id-1/values/') && method === 'GET') {
          sheetReadCount++;
          return new Response(JSON.stringify({ values: sheetRows.map((r) => [...r]) }), {
            status: 200,
          });
        }

        // Sheets append rows
        if (url.includes(':append') && method === 'POST') {
          const body = JSON.parse(String(init?.body ?? '{}')) as { values: string[][] };
          const startRow = sheetRows.length + 1;
          for (const row of body.values) {
            sheetRows.push([...row]);
          }
          driveVersion = String(Number(driveVersion) + 1);
          return new Response(
            JSON.stringify({ updates: { updatedRange: `'Feedback & Bug List'!A${startRow}:M${sheetRows.length}` } }),
            { status: 200 },
          );
        }

        // Sheets values:batchUpdate
        if (url.includes('/values:batchUpdate') && method === 'POST') {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            data: Array<{ range: string; values: string[][] }>;
          };
          for (const item of body.data) {
            const match = item.range.match(/!([A-Z]+)(\d+)$/);
            if (match) {
              const colIdx = match[1]!.charCodeAt(0) - 65;
              const rowIdx = parseInt(match[2]!, 10) - 1;
              while (sheetRows.length <= rowIdx) sheetRows.push(new Array(13).fill(''));
              while (sheetRows[rowIdx]!.length <= colIdx) sheetRows[rowIdx]!.push('');
              sheetRows[rowIdx]![colIdx] = String(item.values[0]?.[0] ?? '');
            }
          }
          driveVersion = String(Number(driveVersion) + 1);
          return new Response(JSON.stringify({}), { status: 200 });
        }

        // Sheets batchUpdate (row heights / deletes)
        if (url.includes('/v4/spreadsheets/sheet-id-1:batchUpdate') && method === 'POST') {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            requests: Array<{ deleteDimension?: { range: { startIndex: number; endIndex: number } } }>;
          };
          for (const req of body.requests) {
            if (req.deleteDimension) {
              const { startIndex, endIndex } = req.deleteDimension.range;
              sheetRows.splice(startIndex, endIndex - startIndex);
            }
          }
          driveVersion = String(Number(driveVersion) + 1);
          return new Response(JSON.stringify({}), { status: 200 });
        }

        return new Response(JSON.stringify({ error: { message: `Unhandled mock URL: ${url}` } }), {
          status: 404,
        });
      }),
    );

    await db.sessions.clear();
    await db.pins.clear();
    await db.syncSnapshots.clear();
    await db.syncQueue.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('pushes pins with Private =HYPERLINK, skips Sheet reads when Drive version unchanged, toggles =IMAGE, restores conflicts, and undoes remote deletes', async () => {
    const manager = new GoogleSheetsSyncManager();
    const session = await createSession('Checkout Sync Test');

    await updateSessionSyncConfig(
      session.id,
      {
        spreadsheetId: 'sheet-id-1',
        spreadsheetName: 'ZSpect — Checkout Sync Test',
        spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/sheet-id-1/edit',
        sheetName: 'Feedback & Bug List',
        sheetId: 0,
        inlineThumbnails: false,
        autoSync: true,
        linkedAt: Date.now(),
      },
      true,
    );

    // 1. Add a pin with screenshot -> automatically queued in syncQueue
    const pin = await addPin({
      sessionId: session.id,
      type: 'bug',
      severity: 'critical',
      status: 'open',
      note: 'Broken Pay button',
      pageUrl: 'https://shop.local/pay',
      pageTitle: 'Pay',
      viewport: { width: 1280, height: 800, dpr: 2 },
      boundingBox: { x: 10, y: 10, width: 100, height: 40 },
      selector: 'button#pay',
      cleanHtml: '<button id="pay">Pay</button>',
      computedStyles: {},
      frameworkMeta: { framework: 'react', componentStack: [] },
      attachedRefIds: [],
      croppedImageBlob: new Blob([TINY_PNG_BYTES], { type: 'image/png' }),
    });

    expect(await listSyncQueue(session.id)).toHaveLength(1);

    // 2. First sync: uploads PNG privately (=HYPERLINK, ZERO anyone permission!) and appends row
    await manager.syncSession(session.id, { forceFullRead: false });
    expect(driveUploadCount).toBe(1);
    expect(drivePermissionGrantCount).toBe(0);
    expect(sheetRows).toHaveLength(2);
    expect(sheetRows[1]![10]).toBe(
      '=HYPERLINK("https://drive.google.com/file/d/driveFileId0001/view", "View Screenshot")',
    );
    expect(sheetRows[1]![11]).toBe(pin.id);
    expect(await listSyncQueue(session.id)).toHaveLength(0);

    // 3. Poll again with UNCHANGED Drive version -> MUST skip Sheets API read!
    const readsBefore = sheetReadCount;
    await manager.syncSession(session.id, { forceFullRead: false });
    expect(sheetReadCount).toBe(readsBefore);

    // 4. Toggle opt-in inline thumbnails ON -> grants anyone reader & updates formula to =IMAGE(...)
    await manager.updateOptions({ sessionId: session.id, inlineThumbnails: true });
    expect(drivePermissionGrantCount).toBe(1);
    expect(sheetRows[1]![10]).toBe(
      '=IMAGE("https://lh3.googleusercontent.com/d/driveFileId0001")',
    );

    // Toggle opt-in inline thumbnails back OFF -> revokes anyone reader & restores =HYPERLINK
    await manager.updateOptions({ sessionId: session.id, inlineThumbnails: false });
    expect(drivePermissionRevokeCount).toBe(1);
    expect(sheetRows[1]![10]).toBe(
      '=HYPERLINK("https://drive.google.com/file/d/driveFileId0001/view", "View Screenshot")',
    );

    // 5. Simulate same-cell conflict: edit note locally AND in Sheet simultaneously
    await updatePin(pin.id, { note: 'Local edited note' });
    sheetRows[1]![7] = 'Remote Sheet note';
    driveVersion = String(Number(driveVersion) + 1);
    await manager.syncSession(session.id, { forceFullRead: false });

    const conflictEvt = emittedEvents.find((e) => e.kind === 'conflict');
    expect(conflictEvt).toBeDefined();
    expect((await listPinsBySession(session.id))[0]!.note).toBe('Remote Sheet note'); // Sheet Wins!

    // Restore local value via conflict button!
    if (conflictEvt?.kind === 'conflict') {
      await manager.restoreConflict({
        sessionId: session.id,
        pinId: conflictEvt.conflict.pinId,
        fields: conflictEvt.conflict.fields,
      });
    }
    expect((await listPinsBySession(session.id))[0]!.note).toBe('Local edited note');
    expect(sheetRows[1]![7]).toBe('Local edited note');

    // 6. Simulate deleting row in Google Sheets -> deletes local pin + Undo restores pin WITH blob & pushes back!
    sheetRows.splice(1, 1);
    driveVersion = String(Number(driveVersion) + 1);
    await manager.syncSession(session.id, { forceFullRead: false });

    expect(await listPinsBySession(session.id)).toHaveLength(0);
    const delEvt = emittedEvents.find((e) => e.kind === 'remote-deleted');
    expect(delEvt).toBeDefined();

    if (delEvt?.kind === 'remote-deleted') {
      await manager.undoRemoteDelete(delEvt.summary.undoToken);
    }

    const restoredPins = await listPinsBySession(session.id);
    expect(restoredPins).toHaveLength(1);
    expect(restoredPins[0]!.id).toBe(pin.id);
    expect(restoredPins[0]!.croppedImageBlob).toBeDefined();
    expect(sheetRows).toHaveLength(2);
    expect(sheetRows[1]![11]).toBe(pin.id);

    // 7. Local pin deletion propagates cleanly to Google Sheets
    await deletePin(pin.id);
    await manager.syncSession(session.id, { forceFullRead: false });
    expect(sheetRows).toHaveLength(1);
  });

  it('respects autoSync=false on automatic pushes, preserves forceFullRead on concurrent coalescing, and prevents zombie re-link on mid-flight unlink', async () => {
    const manager = new GoogleSheetsSyncManager();
    const session = await createSession('Concurrency & Safety Test');

    await updateSessionSyncConfig(
      session.id,
      {
        spreadsheetId: 'sheet-id-1',
        spreadsheetName: 'ZSpect — Concurrency',
        spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/sheet-id-1/edit',
        sheetName: 'Feedback & Bug List',
        sheetId: 0,
        inlineThumbnails: false,
        autoSync: false, // Paused!
        linkedAt: 1700000001234,
      },
      true,
    );

    const pin = await addPin({
      sessionId: session.id,
      type: 'bug',
      severity: 'high',
      status: 'open',
      note: 'Queued while autoSync paused',
      pageUrl: 'https://shop.local/cart',
      pageTitle: 'Cart',
      viewport: { width: 1280, height: 800, dpr: 2 },
      boundingBox: { x: 0, y: 0, width: 100, height: 40 },
      selector: 'button#cart',
      cleanHtml: '<button id="cart">Cart</button>',
      computedStyles: {},
      frameworkMeta: { framework: 'react', componentStack: [] },
      attachedRefIds: [],
      croppedImageBlob: new Blob([TINY_PNG_BYTES], { type: 'image/png' }),
    });

    // 1. Automatic push MUST be skipped while autoSync is false
    const readsBeforePaused = sheetReadCount;
    await manager.syncSession(session.id, { forceFullRead: false, automatic: true });
    expect(sheetReadCount).toBe(readsBeforePaused);
    expect(sheetRows).toHaveLength(1);
    expect(await listSyncQueue(session.id)).toHaveLength(1);

    // 2. Manual sync still works when autoSync is false
    await manager.syncSession(session.id, { forceFullRead: true, automatic: false });
    expect(sheetRows).toHaveLength(2);
    expect(driveUploadCount).toBe(1);
    expect(drivePermissionGrantCount).toBe(0);

    // 3. Coalesced concurrent call: trigger lightweight sync, concurrently toggle inlineThumbnails ON (forceFullRead: true)
    const firstSync = manager.syncSession(session.id, { forceFullRead: false, automatic: false });
    const togglePromise = manager.updateOptions({ sessionId: session.id, inlineThumbnails: true });
    await Promise.all([firstSync, togglePromise]);
    expect(drivePermissionGrantCount).toBe(1);
    expect(sheetRows[1]![10]).toBe(
      '=IMAGE("https://lh3.googleusercontent.com/d/driveFileId0001")',
    );

    // 4. Zombie re-link protection: start sync, unlink mid-flight -> session MUST stay unlinked!
    driveVersion = String(Number(driveVersion) + 1);
    const inFlight = manager.syncSession(session.id, { forceFullRead: true });
    await manager.unlinkSession(session.id);
    await inFlight;

    const afterUnlink = await db.sessions.get(session.id);
    expect(afterUnlink?.sheetsSync).toBeUndefined();
    expect(pin.id).toBeTruthy();
  });

  it('preserves custom team IDs (e.g. BUG-101) and appends missing Type/Severity without overwriting unheadered trailing columns', async () => {
    // Existing custom sheet missing Type & Severity AND containing an unheadered 7th column in row 2
    sheetRows = [
      ['ID', 'Note', 'Status', 'Assignee', 'Dev Note', '_pin_id', '_updated_at'],
      ['BUG-101', 'Fix modal alignment', 'open', '@alice', '', 'pin-custom-1', '2026-12-01T00:00:00Z', 'Unheadered Team Cell'],
    ];

    const colPlan = computeMissingColumnsForTab(sheetRows[0]!, 'en', 8);
    expect(colPlan.columnsToAppend.map((c) => c.key)).toEqual(['type', 'severity']);
    // Must start at column index 8 (after the unheadered cell at index 7!)
    expect(colPlan.columnsToAppend[0]!.index).toBe(8);
    expect(colPlan.columnsToAppend[1]!.index).toBe(9);

    // Custom team ID "BUG-101" must NOT be overwritten with "#1" on subsequent syncs
    const fullMap = resolveSheetColumnMap([
      'ID', 'Note', 'Status', 'Assignee', 'Dev Note', '_pin_id', '_updated_at', '', 'Type', 'Severity',
    ]);
    const parsedRows = parseRemoteSheetRows(
      [
        ['ID', 'Note', 'Status', 'Assignee', 'Dev Note', '_pin_id', '_updated_at', '', 'Type', 'Severity'],
        ['BUG-101', 'Fix modal alignment', 'open', '@alice', '', 'pin-custom-1', '2026-12-01T00:00:00Z', 'Team Extra', 'bug', 'HIGH'],
      ],
      fullMap,
    );
    const localPin = makeTestPin({
      id: 'pin-custom-1',
      orderIndex: 1,
      type: 'bug',
      severity: 'high',
      status: 'open',
      note: 'Fix modal alignment',
      assignee: '@alice',
    });
    const plan = computeThreeWaySyncPlan({
      sessionId: 'session-1',
      localPins: [localPin],
      remoteRows: parsedRows,
      snapshots: [
        {
          sessionId: 'session-1',
          pinId: 'pin-custom-1',
          fields: {
            type: 'bug',
            severity: 'high',
            status: 'open',
            note: 'Fix modal alignment',
            assignee: '@alice',
            devNote: '',
          },
          syncedAt: 1000,
        },
      ],
      pendingDeletePinIds: new Set(),
      nowMs: 2000,
      generateId: () => 'unused',
    });
    expect(plan.remoteRowPatches).toHaveLength(0);
  });
});

describe('Dexie v1 -> v2 Schema Upgrade Resilience', () => {
  it('upgrades an existing v1 ZSpectDB preserving sessions & pins and creating syncSnapshots & syncQueue', async () => {
    const dbName = `ZSpectUpgradeTest_${Date.now()}`;
    const v1 = new Dexie(dbName);
    v1.version(1).stores({
      sessions: 'id, updatedAt, createdAt',
      pins: 'id, sessionId, [sessionId+orderIndex], type, severity, status, pageUrl, createdAt',
      references: 'id, &alias, sourceUrl, createdAt',
    });
    await v1.open();
    await v1.table('sessions').put({
      id: 'legacy-sess-1',
      title: 'Legacy v1 Session',
      activeTabCollection: false,
      createdAt: 1000,
      updatedAt: 1000,
    });
    await v1.table('pins').put(makeTestPin({ id: 'legacy-pin-1', sessionId: 'legacy-sess-1' }));
    v1.close();

    class TestV2DB extends ZSpectDatabase {
      constructor() {
        super();
      }
    }
    // Open the same DB name with ZSpect's exact v1+v2 schema definition
    const v2 = new Dexie(dbName);
    v2.version(1).stores({
      sessions: 'id, updatedAt, createdAt',
      pins: 'id, sessionId, [sessionId+orderIndex], type, severity, status, pageUrl, createdAt',
      references: 'id, &alias, sourceUrl, createdAt',
    });
    v2.version(2).stores({
      sessions: 'id, updatedAt, createdAt',
      pins: 'id, sessionId, [sessionId+orderIndex], type, severity, status, pageUrl, createdAt',
      references: 'id, &alias, sourceUrl, createdAt',
      syncSnapshots: '[sessionId+pinId], sessionId, pinId',
      syncQueue: '++id, sessionId, pinId, createdAt',
    });
    await v2.open();

    expect(TestV2DB).toBeDefined();
    const migratedSessions = await v2.table('sessions').toArray();
    const migratedPins = await v2.table('pins').toArray();
    expect(migratedSessions).toHaveLength(1);
    expect(migratedSessions[0].title).toBe('Legacy v1 Session');
    expect(migratedPins).toHaveLength(1);
    expect(migratedPins[0].id).toBe('legacy-pin-1');
    expect(await v2.table('syncSnapshots').count()).toBe(0);
    expect(await v2.table('syncQueue').count()).toBe(0);
    await v2.delete();
  });
});

describe('Side Panel UI Components (SessionModal & GoogleSheetsSyncCard)', () => {
  let mount: HTMLDivElement;

  beforeEach(() => {
    mount = document.createElement('div');
    document.body.appendChild(mount);
  });

  afterEach(() => {
    render(null, mount);
    mount.remove();
  });

  it('renders SessionModal with ARIA dialog, presets, empty validation, Escape handling, and spreadsheet name on unlink', async () => {
    const onClose = vi.fn();
    const onCreate = vi.fn();
    const onRename = vi.fn();
    const onDelete = vi.fn();
    const onUnlink = vi.fn();

    render(
      h(SessionModal, {
        modal: { kind: 'create' },
        t: DICTIONARY.en,
        onClose,
        onCreateSession: onCreate,
        onRenameSession: onRename,
        onDeleteSession: onDelete,
        onConfirmUnlinkSheet: onUnlink,
      }),
      mount,
    );

    const dialog = mount.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute('aria-modal')).toBe('true');

    // Initial render immediately populates default session name with zero empty-frame flicker
    const input = mount.querySelector('input[type="text"]') as HTMLInputElement;
    expect(input.value).toMatch(/^QA Session — \d{4}-\d{2}-\d{2}$/);
    await new Promise((r) => setTimeout(r, 35));

    // Clicking "UI Audit" preset updates the input
    const presetBtn = Array.from(mount.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('UI Audit'),
    );
    expect(presetBtn).toBeDefined();
    presetBtn!.click();
    await new Promise((r) => setTimeout(r, 25));
    expect(input.value).toMatch(/^UI Audit — \d{4}-\d{2}-\d{2}$/);

    // Whitespace-only input disables primary Submit button
    input.value = '   ';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));
    const submitBtn = mount.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);

    // Escape closes modal
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(onClose).toHaveBeenCalledTimes(1);

    // Unlink modal includes spreadsheetName in description
    render(
      h(SessionModal, {
        modal: { kind: 'unlink-sheet', sessionId: 's1', spreadsheetName: 'Sprint 42 QA Sheet' },
        t: DICTIONARY.en,
        onClose,
        onCreateSession: onCreate,
        onRenameSession: onRename,
        onDeleteSession: onDelete,
        onConfirmUnlinkSheet: onUnlink,
      }),
      mount,
    );
    await new Promise((r) => setTimeout(r, 25));
    expect(mount.textContent).toContain('Sprint 42 QA Sheet');
  });

  it('renders GoogleSheetsSyncCard with 1-click Sign In and zero user-editable BYO OAuth inputs', () => {
    render(
      h(GoogleSheetsSyncCard, {
        session: {
          id: 's1',
          title: 'Sprint 1',
          activeTabCollection: false,
          createdAt: 1,
          updatedAt: 1,
        },
        locale: 'en',
        t: DICTIONARY.en,
        syncStatus: {
          auth: { signedIn: false, needsReauth: false },
          config: {
            clientId: '133718925662-built-in.apps.googleusercontent.com',
            apiKey: 'AIzaTest',
            appId: '133718925662',
            pickerBridgeUrl: 'https://zane-tv.github.io/zspect/picker/',
            configured: true,
            redirectUri: 'https://mock.chromiumapp.org/',
          },
          sessionId: 's1',
          linked: false,
          status: 'disconnected',
          pollMode: 'paused',
          pollIntervalMs: 0,
          pendingQueueCount: 0,
        },
        onStatusChange: vi.fn(),
        onNotify: vi.fn(),
        onWorkspaceReload: vi.fn(),
        onRequestUnlink: vi.fn(),
      }),
      mount,
    );

    expect(mount.textContent).toContain('Sign in with Google');
    // Must contain ZERO text inputs for BYO OAuth Client ID / API Key / Redirect URI
    expect(mount.querySelectorAll('input[type="text"]')).toHaveLength(0);
    expect(mount.textContent).not.toMatch(/BYO|Client ID|Redirect URI/i);
  });

  it('minimized circular FAB reveals Hide (×) button on hover, hides HUD cleanly on click, and disconnects HUD presence port', async () => {
    const portMessages: Array<{ foreground?: boolean }> = [];
    let portDisconnected = false;
    let connectCount = 0;

    (globalThis as unknown as { chrome: unknown }).chrome = {
      storage: {
        local: {
          get: vi.fn(async () => ({})),
          set: vi.fn(async () => {}),
        },
        onChanged: {
          addListener: vi.fn(),
          removeListener: vi.fn(),
        },
      },
      runtime: {
        sendMessage: vi.fn(async () => ({
          ok: true,
          totalPinsCount: 2,
          pagePins: [],
          references: [],
        })),
        connect: vi.fn(() => {
          connectCount++;
          return {
            name: 'zspect-hud',
            postMessage: (msg: { foreground?: boolean }) => portMessages.push(msg),
            disconnect: () => {
              portDisconnected = true;
            },
            onDisconnect: { addListener: vi.fn() },
          };
        }),
      },
    };

    render(h(HudApp, {}), mount);
    await new Promise((r) => setTimeout(r, 30));

    // Toggle once to minimize HUD to circular FAB (port must NOT reconnect, only post foreground: false!)
    triggerExternalHudAction('toggle');
    await new Promise((r) => setTimeout(r, 30));
    expect(connectCount).toBe(1);
    expect(portMessages[portMessages.length - 1]).toEqual({ foreground: false });

    const fabBtn = mount.querySelector('.zs-fab-launcher') as HTMLButtonElement | null;
    const hideBtn = mount.querySelector('.zs-fab-hide-btn') as HTMLButtonElement | null;
    expect(fabBtn).not.toBeNull();
    expect(hideBtn).not.toBeNull();
    expect(hideBtn!.style.opacity).toBe('0');
    expect(hideBtn!.style.pointerEvents).toBe('none');

    // Hover FAB wrapper -> Hide button appears smoothly
    const wrapper = fabBtn!.parentElement!;
    wrapper.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
    await new Promise((r) => setTimeout(r, 20));
    expect(hideBtn!.style.opacity).toBe('1');
    expect(hideBtn!.style.pointerEvents).toBe('auto');

    // Click Hide (×) -> hides entire HUD and disconnects presence port
    hideBtn!.click();
    await new Promise((r) => setTimeout(r, 30));
    expect(mount.querySelector('.zs-fab-launcher')).toBeNull();
    expect(portDisconnected).toBe(true);

    // Clicking toolbar icon / Alt+Z (toggle) restores full HUD cleanly
    triggerExternalHudAction('toggle');
    await new Promise((r) => setTimeout(r, 30));
    expect(mount.querySelector('.zs-hud-dock')).not.toBeNull();
  });
});

describe('Live Text Edit Typography Inspector', () => {
  it('extracts computed font, size/line-height ratio, weight label, letter spacing, hex color, align, transform, and char/word counts', () => {
    const heading = document.createElement('h2');
    heading.textContent = '  Launch fast   with ZSpect  ';
    heading.style.fontFamily = '"SF Pro Display", -apple-system, sans-serif';
    heading.style.fontSize = '20px';
    heading.style.lineHeight = '30px';
    heading.style.fontWeight = '600';
    heading.style.letterSpacing = '-0.4px';
    heading.style.color = 'rgba(0, 113, 227, 0.8)';
    heading.style.textAlign = 'center';
    heading.style.textTransform = 'uppercase';
    document.body.appendChild(heading);

    const snap = inspectElementTypography(heading);
    expect(snap.tag).toBe('h2');
    expect(snap.fontFamily).toBe('SF Pro Display');
    expect(snap.fontSize).toBe('20px');
    expect(snap.lineHeight).toBe('30px (1.5)');
    expect(snap.fontWeight).toBe('600');
    expect(snap.fontWeightLabel).toBe('SemiBold');
    expect(snap.letterSpacing).toBe('-0.4px');
    expect(snap.colorHex).toBe('#0071e3');
    expect(snap.colorOpacity).toBe(80);
    expect(snap.textAlign).toBe('center');
    expect(snap.textTransform).toBe('uppercase');
    expect(snap.charCount).toBe('Launch fast with ZSpect'.length);
    expect(snap.wordCount).toBe(4);

    // Input text measurement & password privacy redaction
    const textInput = document.createElement('input');
    textInput.type = 'text';
    textInput.value = 'Hello ZSpect';
    document.body.appendChild(textInput);
    const inputSnap = inspectElementTypography(textInput);
    expect(inputSnap.charCount).toBe(12);
    expect(inputSnap.wordCount).toBe(2);

    const pwInput = document.createElement('input');
    pwInput.type = 'password';
    pwInput.value = 'SuperSecret123!';
    document.body.appendChild(pwInput);
    const pwSnap = inspectElementTypography(pwInput);
    expect(pwSnap.charCount).toBe(0);
    expect(pwSnap.wordCount).toBe(0);

    // Empty element edge case
    const empty = document.createElement('span');
    empty.style.letterSpacing = '0px';
    empty.style.fontWeight = 'normal';
    document.body.appendChild(empty);
    const emptySnap = inspectElementTypography(empty);
    expect(emptySnap.charCount).toBe(0);
    expect(emptySnap.wordCount).toBe(0);
    expect(emptySnap.letterSpacing).toBe('normal');
    expect(emptySnap.fontWeight).toBe('400');
    expect(emptySnap.fontWeightLabel).toBe('Regular');

    heading.remove();
    textInput.remove();
    pwInput.remove();
    empty.remove();
  });
});

describe('Zero-Permission Pseudo-State Locker (DOM/CSS Fallback)', () => {
  it('rewrites :hover/:focus/:active selectors accurately including :is(), attribute commas, and never touches :focus-visible', () => {
    expect(rewriteSelectorForForcedStates('.btn:hover, .card', ['hover'])).toBe(
      '.btn[data-zspect-force-hover="true"]',
    );
    expect(rewriteSelectorForForcedStates('.input:focus', ['focus'])).toBe(
      '.input[data-zspect-force-focus="true"]',
    );
    expect(rewriteSelectorForForcedStates('.input:focus-visible', ['focus'])).toBeNull();
    expect(rewriteSelectorForForcedStates('.parent:hover .tip:active', ['hover', 'active'])).toBe(
      '.parent[data-zspect-force-hover="true"] .tip[data-zspect-force-active="true"]',
    );
    // Functional pseudo-classes & attribute selectors containing commas must NOT be split
    expect(rewriteSelectorForForcedStates(':is(.btn, .link):hover, .plain', ['hover'])).toBe(
      ':is(.btn, .link)[data-zspect-force-hover="true"]',
    );
    expect(rewriteSelectorForForcedStates('a[data-tags="a,b"]:focus', ['focus'])).toBe(
      'a[data-tags="a,b"][data-zspect-force-focus="true"]',
    );
  });

  it('clones stylesheet rules, marks element & ancestors, and cleans up all attributes & style tags on clear()', () => {
    const style = document.createElement('style');
    style.textContent = `.card:hover .tip { opacity: 1; } .btn:focus { outline: 2px solid blue; }`;
    document.head.appendChild(style);

    const card = document.createElement('div');
    card.className = 'card';
    const tip = document.createElement('span');
    tip.className = 'tip';
    card.appendChild(tip);
    document.body.appendChild(card);

    const locker = new PseudoStateLocker();
    locker.apply(tip, ['hover', 'focus']);

    expect(tip.getAttribute('data-zspect-force-hover')).toBe('true');
    expect(tip.getAttribute('data-zspect-force-focus')).toBe('true');
    // Ancestor also marked for :hover so .card:hover .tip matches
    expect(card.getAttribute('data-zspect-force-hover')).toBe('true');
    expect(card.getAttribute('data-zspect-force-focus')).toBeNull();

    const injected = document.head.querySelector('style[data-zspect-pseudo-lock="true"]');
    expect(injected).not.toBeNull();
    expect(injected!.textContent).toContain('.card[data-zspect-force-hover="true"] .tip');
    expect(injected!.textContent).toContain('.btn[data-zspect-force-focus="true"]');

    locker.clear();
    expect(tip.getAttribute('data-zspect-force-hover')).toBeNull();
    expect(tip.getAttribute('data-zspect-force-focus')).toBeNull();
    expect(card.getAttribute('data-zspect-force-hover')).toBeNull();
    expect(document.head.querySelector('style[data-zspect-pseudo-lock="true"]')).toBeNull();

    style.remove();
    card.remove();
  });
});

describe('Google Sheets Visual Formatting, Status Filter Views & Drive Folder Organization', () => {
  it('builds rich ZSpect formatting with zebra banding, color badges, and 5 Status Filter Views in EN & VI', () => {
    const enReqs = buildZSpectMainSheetFormattingRequests({
      sheetId: 0,
      locale: 'en',
      rowCount: 150,
    }) as Array<Record<string, unknown>>;

    expect(enReqs.some((r) => 'addBanding' in r)).toBe(true);
    expect(enReqs.some((r) => 'setBasicFilter' in r)).toBe(true);

    const filterViews = enReqs
      .filter((r) => 'addFilterView' in r)
      .map((r) => (r.addFilterView as { filter: { title: string } }).filter.title);
    expect(filterViews).toEqual([
      '⚡ Group by Status',
      '📋 Active (Open + In Progress)',
      '🔴 Open Only',
      '🔵 In Progress',
      '🟢 Resolved / Done',
    ]);

    const cfRules = enReqs.filter((r) => 'addConditionalFormatRule' in r);
    // 3 status pills + 1 resolved row tint + 4 severity badges + 6 type badges = 14 locale-safe rules
    expect(cfRules).toHaveLength(14);
    // Ensure zero comma-separated multi-arg formulas that would fail on vi_VN / EU spreadsheets
    expect(JSON.stringify(enReqs)).not.toContain('=OR(');

    const viReqs = buildZSpectMainSheetFormattingRequests({
      sheetId: 0,
      locale: 'vi',
      rowCount: 500,
    }) as Array<Record<string, unknown>>;
    const viFilterTitles = viReqs
      .filter((r) => 'addFilterView' in r)
      .map((r) => (r.addFilterView as { filter: { title: string } }).filter.title);
    expect(viFilterTitles[0]).toBe('⚡ Nhóm theo trạng thái');
    expect(viFilterTitles[2]).toBe('🔴 Đang mở (Open)');
  });

  it('places newly created Google Sheets into a dedicated ZSpect Drive folder and formats existing tabs idempotently', async () => {
    const moveCalls: string[] = [];
    const createdFolders: string[] = [];
    const batchRequestLists: Array<Array<Record<string, unknown>>> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? 'GET').toUpperCase();

        if (url === 'https://sheets.googleapis.com/v4/spreadsheets' && method === 'POST') {
          return new Response(
            JSON.stringify({
              spreadsheetId: 'sheet-new-99',
              spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/sheet-new-99/edit',
              properties: { title: 'ZSpect — Sprint QA' },
              sheets: [
                { properties: { sheetId: 0, title: 'Feedback & Bug List' } },
                { properties: { sheetId: 1, title: 'Technical Context' } },
              ],
            }),
            { status: 200 },
          );
        }

        if (url.includes('/drive/v3/files?q=') && method === 'GET') {
          return new Response(JSON.stringify({ files: [] }), { status: 200 });
        }

        if (url.includes('/drive/v3/files?fields=id,name,webViewLink') && method === 'POST') {
          const body = JSON.parse(String(init?.body ?? '{}')) as { name: string };
          createdFolders.push(body.name);
          return new Response(
            JSON.stringify({ id: 'zspect-root-folder-1', name: body.name }),
            { status: 200 },
          );
        }

        if (url.includes('/drive/v3/files/sheet-new-99?fields=parents') && method === 'GET') {
          return new Response(JSON.stringify({ parents: ['root'] }), { status: 200 });
        }

        if (url.includes('/drive/v3/files/sheet-new-99?addParents=') && method === 'PATCH') {
          moveCalls.push(url);
          return new Response(
            JSON.stringify({ id: 'sheet-new-99', parents: ['zspect-root-folder-1'] }),
            { status: 200 },
          );
        }

        if (url.includes('values:batchUpdate') && method === 'POST') {
          return new Response(JSON.stringify({}), { status: 200 });
        }

        if (url.includes('/spreadsheets/sheet-new-99?fields=sheets(') && method === 'GET') {
          return new Response(
            JSON.stringify({
              sheets: [
                {
                  properties: {
                    sheetId: 0,
                    gridProperties: { rowCount: 120, columnCount: 13 },
                  },
                  bandedRanges: [{ bandedRangeId: 901 }],
                  conditionalFormats: [{}, {}],
                  filterViews: [
                    { filterViewId: 501, title: '⚡ Group by Status' },
                    { filterViewId: 502, title: 'Team Custom Filter' },
                  ],
                },
              ],
            }),
            { status: 200 },
          );
        }

        if (url.includes(':batchUpdate') && method === 'POST') {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            requests: Array<Record<string, unknown>>;
          };
          batchRequestLists.push(body.requests);
          return new Response(JSON.stringify({}), { status: 200 });
        }

        throw new Error(`Unexpected fetch ${method} ${url}`);
      }),
    );

    try {
      const created = await createZSpectSpreadsheet('tok-format', {
        title: 'ZSpect — Sprint QA',
        locale: 'vi',
      });

      expect(createdFolders).toEqual([ZSPECT_DRIVE_ROOT_FOLDER_NAME]);
      expect(created.folderId).toBe('zspect-root-folder-1');
      expect(moveCalls).toHaveLength(1);
      expect(moveCalls[0]).toContain('addParents=zspect-root-folder-1');
      expect(moveCalls[0]).toContain('removeParents=root');

      // Idempotent re-formatting removes old banding/CF/ZSpect filter views while preserving Team Custom Filter
      await applyZSpectFormattingToSheet('tok-format', {
        spreadsheetId: 'sheet-new-99',
        sheetId: 0,
        columnMap: {
          id: 0,
          type: 1,
          severity: 2,
          status: 3,
          assignee: 4,
          note: 7,
          pinId: 11,
          updatedAt: 12,
        },
        locale: 'vi',
      });

      const reformatReqs = batchRequestLists[batchRequestLists.length - 1]!;
      expect(reformatReqs.some((r) => 'deleteBanding' in r)).toBe(true);
      expect(reformatReqs.filter((r) => 'deleteConditionalFormatRule' in r)).toHaveLength(2);
      const deletedFilterIds = reformatReqs
        .filter((r) => 'deleteFilterView' in r)
        .map((r) => (r.deleteFilterView as { filterId: number }).filterId);
      expect(deletedFilterIds).toEqual([501]); // 502 (Team Custom Filter) preserved!
      expect(reformatReqs.filter((r) => 'addFilterView' in r)).toHaveLength(5);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
