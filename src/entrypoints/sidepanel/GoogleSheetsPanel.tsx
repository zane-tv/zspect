import { useEffect, useState } from 'preact/hooks';
import {
  Cloud,
  CloudOff,
  ExternalLink,
  FileSpreadsheet,
  FolderOpen,
  Link2Off,
  LogIn,
  LogOut,
  Plus,
  RefreshCw,
  Sparkles,
} from 'lucide-preact';
import type {
  SessionSyncStatusSummary,
  SpreadsheetInfo,
} from '@/core/google-sheets/types';
import type { useZSpectI18n, ZSpectLocale } from '@/core/i18n';
import type { SessionRecord, ZSpectRuntimeMessage } from '@/types/zspect';

function formatRelativeTime(ts?: number, locale: ZSpectLocale = 'en'): string {
  if (!ts) return '';
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (locale === 'vi') {
    if (diffSec < 10) return 'vừa xong';
    if (diffSec < 60) return `${diffSec}s trước`;
    const diffMin = Math.round(diffSec / 60);
    if (diffMin < 60) return `${diffMin}p trước`;
    const diffHr = Math.round(diffMin / 60);
    return `${diffHr}h trước`;
  }
  if (diffSec < 10) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  return `${diffHr}h ago`;
}

function getStatusDotColor(status: SessionSyncStatusSummary['status']): string {
  switch (status) {
    case 'idle':
      return '#248a3d';
    case 'syncing':
      return '#0071e3';
    case 'offline':
    case 'paused':
      return '#8e8e93';
    case 'auth-expired':
    case 'error':
      return '#b64400';
    default:
      return '#8e8e93';
  }
}

function getStatusLabel(
  summary: SessionSyncStatusSummary,
  t: ReturnType<typeof useZSpectI18n>['t'],
): string {
  switch (summary.status) {
    case 'syncing':
      return t.sheetsStatusSyncing;
    case 'offline':
      return summary.pendingQueueCount > 0
        ? `${t.sheetsStatusOffline} (${summary.pendingQueueCount} ${t.sheetsQueuedSuffix})`
        : t.sheetsStatusOffline;
    case 'paused':
      return t.sheetsStatusPaused;
    case 'auth-expired':
      return t.sheetsStatusExpired;
    case 'error':
      return t.sheetsStatusError;
    case 'idle': {
      const sec = summary.pollIntervalMs ? Math.round(summary.pollIntervalMs / 1000) : 0;
      return sec > 0 ? `${t.sheetsStatusSynced} · ${sec}s` : t.sheetsStatusSynced;
    }
    default:
      return '';
  }
}

export function GoogleSheetsStatusStrip({
  syncStatus,
  busyAction,
  t,
  onSyncNow,
  onOpenSettingsTab,
}: {
  syncStatus: SessionSyncStatusSummary | null;
  busyAction: string | null;
  t: ReturnType<typeof useZSpectI18n>['t'];
  onSyncNow: () => void;
  onOpenSettingsTab: () => void;
}) {
  if (!syncStatus?.linked || !syncStatus.syncConfig) return null;

  const isSyncing = syncStatus.status === 'syncing' || busyAction === 'sync';
  const dotColor = getStatusDotColor(syncStatus.status);
  const label = getStatusLabel(syncStatus, t);

  return (
    <div class="zs-card px-2.5 py-1.5 flex items-center justify-between gap-1.5 min-w-0">
      <button
        type="button"
        onClick={onOpenSettingsTab}
        class="flex items-center gap-1.5 min-w-0 flex-1 bg-transparent border-none p-0 text-left cursor-pointer"
        title={`${syncStatus.syncConfig.spreadsheetName} (${syncStatus.syncConfig.sheetName})`}
      >
        <span
          class="w-2 h-2 rounded-full shrink-0"
          style={{ backgroundColor: dotColor }}
        />
        <span class="text-[11px] font-semibold truncate">
          {syncStatus.syncConfig.spreadsheetName}
        </span>
        <span class="text-[10.5px] zs-muted shrink-0">· {label}</span>
      </button>

      <div class="flex items-center gap-1 shrink-0">
        <button
          type="button"
          disabled={isSyncing}
          title={t.sheetsSyncNowBtn}
          onClick={onSyncNow}
          class="w-6 h-6 flex items-center justify-center zs-icon-btn zs-muted zs-pressable cursor-pointer"
        >
          <RefreshCw size={12} class={isSyncing ? 'animate-spin' : ''} />
        </button>

        <a
          href={syncStatus.syncConfig.spreadsheetUrl}
          target="_blank"
          rel="noopener noreferrer"
          title={t.sheetsOpenSheetBtn}
          class="w-6 h-6 flex items-center justify-center zs-icon-btn zs-link zs-pressable"
        >
          <ExternalLink size={12} />
        </a>
      </div>
    </div>
  );
}

export function GoogleSheetsSyncCard({
  session,
  locale,
  t,
  syncStatus,
  onStatusChange,
  onNotify,
  onWorkspaceReload,
  onRequestUnlink,
}: {
  session: SessionRecord | null;
  locale: ZSpectLocale;
  t: ReturnType<typeof useZSpectI18n>['t'];
  syncStatus: SessionSyncStatusSummary | null;
  onStatusChange: (next: SessionSyncStatusSummary) => void;
  onNotify: (msg: string) => void;
  onWorkspaceReload: () => void;
  onRequestUnlink: (sessionId: string, spreadsheetName: string) => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);

  // Picked existing spreadsheet tab selector state
  const [pickedSheet, setPickedSheet] = useState<SpreadsheetInfo | null>(null);
  const [selectedTabName, setSelectedTabName] = useState<string>('');
  const [createNewTabMode, setCreateNewTabMode] = useState(false);
  const [newTabName, setNewTabName] = useState('');

  // Clear pending Picker selection if the user switches active sessions
  useEffect(() => {
    setPickedSheet(null);
  }, [session?.id]);

  const sendRuntime = async <T extends { ok: boolean; error?: string; status?: SessionSyncStatusSummary }>(
    msg: ZSpectRuntimeMessage,
  ): Promise<T> => {
    const res = (await chrome.runtime.sendMessage(msg)) as T;
    if (!res?.ok) {
      throw new Error(res?.error || 'Request failed');
    }
    if (res.status) {
      onStatusChange(res.status);
    }
    return res;
  };

  const handleSignIn = async () => {
    setBusy('signin');
    try {
      await sendRuntime({ type: 'ZSPECT_SHEETS_SIGN_IN' });
      onNotify(t.sheetsConnectedAs);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const handleSignOut = async () => {
    setBusy('signout');
    try {
      await sendRuntime({ type: 'ZSPECT_SHEETS_SIGN_OUT' });
      setPickedSheet(null);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const handleCreateNewSheet = async () => {
    if (!session) return;
    setBusy('create');
    try {
      await sendRuntime({
        type: 'ZSPECT_SHEETS_CREATE_AND_LINK',
        sessionId: session.id,
        locale,
      });
      onWorkspaceReload();
      onNotify(t.sheetsLinkedToast);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const handleOpenPicker = async () => {
    setBusy('picker');
    try {
      const res = await sendRuntime<{
        ok: boolean;
        error?: string;
        pickerResult?: { status: 'picked' | 'cancelled' };
        spreadsheetInfo?: SpreadsheetInfo;
      }>({
        type: 'ZSPECT_SHEETS_OPEN_PICKER',
        locale,
      });

      if (res.pickerResult?.status === 'picked' && res.spreadsheetInfo) {
        setPickedSheet(res.spreadsheetInfo);
        setSelectedTabName(res.spreadsheetInfo.sheets[0]?.title ?? '');
        setCreateNewTabMode(false);
        setNewTabName(session?.title.slice(0, 40) || 'ZSpect Feedback');
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const handleConfirmLinkExisting = async () => {
    if (!session || !pickedSheet) return;
    const targetName = createNewTabMode ? newTabName.trim() : selectedTabName;
    if (!targetName) return;

    setBusy('link');
    try {
      await sendRuntime({
        type: 'ZSPECT_SHEETS_LINK_EXISTING',
        sessionId: session.id,
        spreadsheetId: pickedSheet.spreadsheetId,
        sheetName: targetName,
        createNewTab: createNewTabMode,
        locale,
      });
      setPickedSheet(null);
      onWorkspaceReload();
      onNotify(t.sheetsLinkedToast);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const handleSyncNow = async () => {
    if (!session) return;
    setBusy('sync');
    try {
      await sendRuntime({
        type: 'ZSPECT_SHEETS_SYNC_NOW',
        sessionId: session.id,
      });
      onWorkspaceReload();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const handleFormatSheet = async () => {
    if (!session) return;
    setBusy('format');
    try {
      await sendRuntime({
        type: 'ZSPECT_SHEETS_FORMAT',
        sessionId: session.id,
        locale,
      });
      onNotify(t.sheetsFormattedToast);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const handleToggleAutoSync = async (next: boolean) => {
    if (!session) return;
    setBusy('opt-auto');
    try {
      await sendRuntime({
        type: 'ZSPECT_SHEETS_UPDATE_OPTIONS',
        sessionId: session.id,
        autoSync: next,
      });
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const handleToggleInlineThumbnails = async (next: boolean) => {
    if (!session) return;
    setBusy('opt-thumb');
    try {
      await sendRuntime({
        type: 'ZSPECT_SHEETS_UPDATE_OPTIONS',
        sessionId: session.id,
        inlineThumbnails: next,
      });
      onWorkspaceReload();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const isSignedIn = Boolean(syncStatus?.auth.signedIn);
  const needsReauth = Boolean(syncStatus?.auth.needsReauth);
  const isLinked = Boolean(syncStatus?.linked && syncStatus.syncConfig);
  const syncConfig = syncStatus?.syncConfig;
  const statusLabel = syncStatus ? getStatusLabel(syncStatus, t) : '';
  const isSyncing = syncStatus?.status === 'syncing' || busy === 'sync';

  return (
    <section class="zs-card zs-anim-card p-3 flex flex-col gap-2">
      {/* Header Row */}
      <div class="flex items-center justify-between gap-2">
        <div class="flex items-center gap-1.5 min-w-0">
          <FileSpreadsheet size={14} class="text-[#248a3d] shrink-0" />
          <span class="text-[12.5px] font-semibold truncate">{t.sheetsTitle}</span>
        </div>

        {isLinked && syncStatus && (
          <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full zs-subtle-box text-[10.5px] font-medium shrink-0">
            <span
              class="w-1.5 h-1.5 rounded-full"
              style={{ backgroundColor: getStatusDotColor(syncStatus.status) }}
            />
            <span>{statusLabel}</span>
          </span>
        )}
      </div>

      {/* Subtitle when not yet linked */}
      {!isLinked && (
        <div class="text-[11px] zs-muted leading-snug">{t.sheetsSubtitle}</div>
      )}

      {/* Auth Section — Built-in 1-click Google OAuth */}
      {!isSignedIn ? (
        <button
          type="button"
          disabled={busy !== null}
          onClick={() => void handleSignIn()}
          class="zs-btn-primary zs-pressable h-8 px-3 gap-1.5 w-full cursor-pointer"
        >
          <LogIn size={13} />
          <span>{t.sheetsSignInBtn}</span>
        </button>
      ) : (
        <div class="zs-subtle-box rounded-[8px] px-2.5 py-1.5 flex items-center justify-between gap-2">
          <div class="flex items-center gap-1.5 min-w-0">
            {needsReauth ? (
              <CloudOff size={12.5} class="zs-status-urgent shrink-0" />
            ) : (
              <Cloud size={12.5} class="text-[#248a3d] shrink-0" />
            )}
            <span class="text-[11px] font-medium truncate">
              {syncStatus?.auth.email || syncStatus?.auth.name || t.sheetsConnectedAs}
            </span>
          </div>

          <div class="flex items-center gap-1 shrink-0">
            {needsReauth && (
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void handleSignIn()}
                class="zs-btn-primary zs-pressable h-6 px-2 text-[10.5px] cursor-pointer"
              >
                {t.sheetsReconnectBtn}
              </button>
            )}
            <button
              type="button"
              disabled={busy !== null}
              title={t.sheetsSignOutBtn}
              onClick={() => void handleSignOut()}
              class="h-6 px-2 zs-btn-outline zs-pressable text-[10.5px] gap-1 cursor-pointer"
            >
              <LogOut size={10.5} />
              <span>{t.sheetsSignOutBtn}</span>
            </button>
          </div>
        </div>
      )}

      {/* Session Linking (When Signed In & Not Linked) */}
      {isSignedIn && !isLinked && !pickedSheet && (
        <div class="grid grid-cols-2 gap-1.5">
          <button
            type="button"
            disabled={busy !== null || !session}
            onClick={() => void handleCreateNewSheet()}
            class="zs-btn-primary zs-pressable h-8 px-2.5 gap-1.5 min-w-0 cursor-pointer"
          >
            <Plus size={13} class="shrink-0" />
            <span class="truncate">
              {busy === 'create' ? t.sheetsCreatingBtn : t.sheetsCreateNewBtn}
            </span>
          </button>

          <button
            type="button"
            disabled={busy !== null || !session}
            onClick={() => void handleOpenPicker()}
            class="zs-btn-outline zs-pressable h-8 px-2.5 gap-1.5 min-w-0 cursor-pointer"
          >
            <FolderOpen size={13} class="shrink-0" />
            <span class="truncate">
              {busy === 'picker' ? t.sheetsPickingBtn : t.sheetsPickExistingBtn}
            </span>
          </button>
        </div>
      )}

      {/* Tab Selector after picking an existing Spreadsheet via Google Picker */}
      {isSignedIn && !isLinked && pickedSheet && (
        <div class="zs-subtle-box rounded-[8px] p-2.5 flex flex-col gap-2">
          <div class="flex flex-col gap-0.5">
            <span class="text-[11px] font-semibold">{t.sheetsSelectTabTitle}</span>
            <span class="text-[10.5px] zs-muted truncate">{pickedSheet.title}</span>
          </div>

          <select
            value={createNewTabMode ? '__create_new__' : selectedTabName}
            onChange={(e) => {
              const val = (e.target as HTMLSelectElement).value;
              if (val === '__create_new__') {
                setCreateNewTabMode(true);
              } else {
                setCreateNewTabMode(false);
                setSelectedTabName(val);
              }
            }}
            class="h-7.5 zs-input zs-select pl-2.5 text-[11.5px]"
          >
            {pickedSheet.sheets.map((tab) => (
              <option key={tab.sheetId} value={tab.title}>
                {tab.title}
              </option>
            ))}
            <option value="__create_new__">{t.sheetsCreateNewTabOption}</option>
          </select>

          {createNewTabMode && (
            <input
              type="text"
              value={newTabName}
              onInput={(e) => setNewTabName((e.target as HTMLInputElement).value)}
              placeholder={t.sheetsNewTabNamePlaceholder}
              class="h-7 zs-input px-2.5 text-[11.5px]"
            />
          )}

          <div class="flex items-center justify-end gap-1.5">
            <button
              type="button"
              onClick={() => setPickedSheet(null)}
              class="zs-btn-outline zs-pressable h-7 px-2.5 text-[11px] cursor-pointer"
            >
              {t.sheetsCancelBtn}
            </button>
            <button
              type="button"
              disabled={busy !== null || (createNewTabMode && !newTabName.trim())}
              onClick={() => void handleConfirmLinkExisting()}
              class="zs-btn-primary zs-pressable h-7 px-3 text-[11px] cursor-pointer"
            >
              {t.sheetsAttachTabBtn}
            </button>
          </div>
        </div>
      )}

      {/* Linked Session Controls */}
      {isLinked && syncConfig && (
        <div class="flex flex-col gap-2">
          <div class="zs-subtle-box rounded-[8px] px-2.5 py-2 flex flex-col gap-1.5">
            <div class="flex items-center justify-between gap-1.5 min-w-0">
              <div class="min-w-0 flex-1">
                <div class="text-[11.5px] font-semibold truncate" title={syncConfig.spreadsheetName}>
                  {syncConfig.spreadsheetName}
                </div>
                <div class="text-[10.5px] zs-muted truncate">
                  Tab: <strong style={{ color: 'var(--zs-text)' }}>{syncConfig.sheetName}</strong>
                  {syncConfig.lastSyncedAt
                    ? ` · ${formatRelativeTime(syncConfig.lastSyncedAt, locale)}`
                    : ''}
                </div>
              </div>

              <a
                href={syncConfig.spreadsheetUrl}
                target="_blank"
                rel="noopener noreferrer"
                class="zs-btn-outline zs-pressable h-6.5 px-2 gap-1 text-[11px] zs-link shrink-0"
              >
                <span>{t.sheetsOpenSheetBtn}</span>
                <ExternalLink size={10.5} />
              </a>
            </div>

            <div class="flex items-center gap-1.5">
              <button
                type="button"
                disabled={busy !== null || isSyncing}
                onClick={() => void handleSyncNow()}
                class="zs-btn-primary zs-pressable h-7 px-2.5 gap-1 text-[11px] flex-1 cursor-pointer"
              >
                <RefreshCw size={11.5} class={isSyncing ? 'animate-spin' : ''} />
                <span>{t.sheetsSyncNowBtn}</span>
              </button>

              <button
                type="button"
                disabled={busy !== null || !session}
                title={t.sheetsFormatTooltip}
                onClick={() => void handleFormatSheet()}
                class="zs-btn-outline zs-pressable h-7 px-2.5 gap-1 text-[11px] cursor-pointer"
              >
                <Sparkles size={11.5} class={busy === 'format' ? 'animate-pulse text-[#0071e3]' : 'text-[#0071e3]'} />
                <span>{busy === 'format' ? t.sheetsFormattingBtn : t.sheetsFormatBtn}</span>
              </button>

              <button
                type="button"
                disabled={busy !== null || !session}
                onClick={() => {
                  if (session) onRequestUnlink(session.id, syncConfig.spreadsheetName);
                }}
                class="zs-btn-outline zs-pressable h-7 px-2.5 gap-1 text-[11px] zs-muted hover:!text-[#ff3b30] cursor-pointer"
              >
                <Link2Off size={11.5} />
                <span>{t.sheetsUnlinkBtn}</span>
              </button>
            </div>
          </div>

          {/* Toggles: Auto-Sync + Inline Thumbnails Privacy Opt-In */}
          <div class="flex flex-col gap-1.5 text-[11px]">
            <label class="flex items-center justify-between gap-2 cursor-pointer px-0.5">
              <span class="font-medium">{t.sheetsAutoSyncLabel}</span>
              <input
                type="checkbox"
                checked={syncConfig.autoSync}
                disabled={busy !== null}
                onChange={(e) =>
                  void handleToggleAutoSync((e.target as HTMLInputElement).checked)
                }
                class="accent-[#0071e3] cursor-pointer"
              />
            </label>

            <div class="zs-subtle-box rounded-[8px] p-2 flex flex-col gap-1">
              <label class="flex items-center justify-between gap-2 cursor-pointer">
                <span class="font-medium">{t.sheetsInlineThumbnailsLabel}</span>
                <input
                  type="checkbox"
                  checked={syncConfig.inlineThumbnails}
                  disabled={busy !== null}
                  onChange={(e) =>
                    void handleToggleInlineThumbnails((e.target as HTMLInputElement).checked)
                  }
                  class="accent-[#0071e3] cursor-pointer"
                />
              </label>
              <span class="text-[10px] zs-muted leading-snug">
                {t.sheetsInlineThumbnailsHint}
              </span>
            </div>
          </div>

          {syncStatus?.lastError && (
            <div class="zs-status-urgent text-[10.5px] leading-snug px-1">
              {syncStatus.lastError}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
