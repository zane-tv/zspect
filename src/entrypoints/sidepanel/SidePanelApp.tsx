import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  Bookmark,
  Check,
  CheckCircle2,
  Copy,
  Crosshair,
  ExternalLink,
  FileSpreadsheet,
  FileText,
  FolderArchive,
  Image as ImageIcon,
  LocateFixed,
  Moon,
  Pencil,
  Plus,
  Search,
  Sparkles,
  Sun,
  Trash2,
  User,
  Wrench,
  X,
} from 'lucide-preact';
import type {
  RemoteDeleteUndoSummary,
  SessionSyncStatusSummary,
  SyncConflictRecord,
} from '@/core/google-sheets/types';
import { useZSpectI18n } from '@/core/i18n';
import {
  buildIdeDeepLink,
  compileAiPrompt,
  compileSinglePinSection,
} from '@/core/prompt-compiler';
import { useZSpectTheme } from '@/core/theme/useTheme';
import {
  clearPinsBySession,
  createSession,
  deletePin,
  deleteReference,
  deleteSession,
  ensureActiveSession,
  listPinsBySession,
  listReferences,
  listSessions,
  renameReference,
  renameSession,
  setStoredSessionId,
  updatePin,
} from '@/db/schema';
import {
  buildCompositePinsImageBlob,
  copyImageAndOrTextToClipboard,
} from '@/exporters/image-sheet';
import {
  exportMarkdownZipBundle,
  generateMarkdownReport,
  slugifyFilename,
} from '@/exporters/markdown-exporter';
import type {
  IdeTarget,
  PinRecord,
  PinStatus,
  PinType,
  PromptDensity,
  ReferenceDNA,
  SessionRecord,
  ZSpectRuntimeMessage,
} from '@/types/zspect';
import { GoogleSheetsStatusStrip, GoogleSheetsSyncCard } from './GoogleSheetsPanel';
import { SessionModal, type SidePanelModalState } from './SessionModal';

function ZSpectLogoIcon({ className = 'w-5 h-5' }: { className?: string }) {
  return (
    <svg viewBox="0 0 512 512" class={className} fill="none" aria-hidden="true">
      <rect
        x="16"
        y="16"
        width="480"
        height="480"
        rx="120"
        fill="#1d1d1f"
        stroke="#545458"
        stroke-width="14"
      />
      <path fill="#ffffff" d="M124 128H286V166H162V248H124V128Z" />
      <path fill="#ffffff" d="M124 290H162V346H214V384H124V290Z" />
      <path fill="#ffffff" d="M232 346H350V276H388V384H232V346Z" />
      <line x1="178" y1="330" x2="314" y2="194" stroke="#ffffff" stroke-width="40" />
      <circle cx="358" cy="158" r="34" fill="#0071e3" />
    </svg>
  );
}

function useBlobUrl(blob?: Blob): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!blob) {
      setUrl(null);
      return;
    }
    const objectUrl = URL.createObjectURL(blob);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [blob]);
  return url;
}

function triggerBrowserDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function PinCard({
  pin,
  ide,
  references,
  t,
  onReload,
  onNotify,
}: {
  pin: PinRecord;
  ide: IdeTarget;
  references: ReferenceDNA[];
  t: ReturnType<typeof useZSpectI18n>['t'];
  onReload: () => void;
  onNotify: (msg: string) => void;
}) {
  const imgUrl = useBlobUrl(pin.croppedImageBlob);
  const noteInputRef = useRef<HTMLTextAreaElement>(null);
  const assigneeInputRef = useRef<HTMLInputElement>(null);
  const devNoteInputRef = useRef<HTMLInputElement>(null);
  const [noteDraft, setNoteDraft] = useState(pin.note);
  const [assigneeDraft, setAssigneeDraft] = useState(pin.assignee ?? '');
  const [devNoteDraft, setDevNoteDraft] = useState(pin.devNote ?? '');
  const [showLogs, setShowLogs] = useState(false);

  // Sync remote updates into input drafts only when that input is NOT actively focused
  useEffect(() => {
    if (noteInputRef.current !== document.activeElement) {
      setNoteDraft(pin.note);
    }
  }, [pin.note]);

  useEffect(() => {
    if (assigneeInputRef.current !== document.activeElement) {
      setAssigneeDraft(pin.assignee ?? '');
    }
  }, [pin.assignee]);

  useEffect(() => {
    if (devNoteInputRef.current !== document.activeElement) {
      setDevNoteDraft(pin.devNote ?? '');
    }
  }, [pin.devNote]);

  const refMap = useMemo(() => new Map(references.map((r) => [r.id, r])), [references]);

  const handleCopySingleAi = async () => {
    const md = compileSinglePinSection(pin, 'standard');
    await navigator.clipboard.writeText(md);
    onNotify(`${t.copiedPromptToast} (#${pin.orderIndex})`);
  };

  const handleCopyImage = async () => {
    if (!pin.croppedImageBlob) return;
    const res = await copyImageAndOrTextToClipboard({ imageBlob: pin.croppedImageBlob });
    onNotify(res === 'failed' ? t.clipboardImgDenied : `${t.copiedImageToast} (#${pin.orderIndex})`);
  };

  const handleJumpToElement = async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) return;
    chrome.tabs
      .sendMessage(tab.id, {
        type: 'ZSPECT_SCROLL_TO_PIN',
        selector: pin.selector,
        pageX: pin.boundingBox.pageX,
        pageY: pin.boundingBox.pageY,
      } satisfies ZSpectRuntimeMessage)
      .catch(() => {});
  };

  const errorCount =
    (pin.flightCapsule?.consoleErrors.length ?? 0) +
    (pin.flightCapsule?.networkIssues.length ?? 0);
  const isResolved = pin.status === 'resolved';

  return (
    <article
      class={`zs-card zs-anim-card p-2.5 flex flex-col gap-2 ${
        isResolved ? 'opacity-85' : ''
      }`}
    >
      {/* Compact Header Row */}
      <div class="flex items-center justify-between gap-1.5">
        <div class="flex items-center gap-1.5 min-w-0">
          <span
            class={`h-5 min-w-5 px-1 rounded-[6px] text-white text-[11px] font-semibold flex items-center justify-center gap-0.5 shrink-0 ${
              isResolved
                ? 'bg-[#248a3d]'
                : pin.severity === 'critical' || pin.severity === 'high'
                  ? 'bg-[#b64400]'
                  : 'bg-[#0071e3]'
            }`}
          >
            {isResolved ? <Check size={11} strokeWidth={2.8} /> : `#${pin.orderIndex}`}
          </span>
          <span class="text-[11px] font-semibold uppercase tracking-tight truncate">
            {pin.type}
          </span>
          {pin.isUnpinned && (
            <span class="px-1.5 py-0.2 rounded-[4px] zs-subtle-box text-[9.5px] font-semibold uppercase zs-muted shrink-0">
              {t.unpinnedBadge}
            </span>
          )}
          {(pin.severity === 'critical' || pin.severity === 'high') && !isResolved && (
            <span class="zs-status-urgent text-[10.5px] uppercase shrink-0">{pin.severity}</span>
          )}
        </div>

        <div class="flex items-center gap-1 shrink-0">
          <select
            value={pin.status}
            onChange={(e) => {
              void updatePin(pin.id, {
                status: (e.target as HTMLSelectElement).value as PinStatus,
              }).then(onReload);
            }}
            class="h-6 zs-input-subtle zs-select pl-2 text-[11px] font-medium"
          >
            <option value="open">Open</option>
            <option value="in-progress">WIP</option>
            <option value="resolved">Done</option>
          </select>

          {!pin.isUnpinned && (
            <button
              type="button"
              title={t.scrollToPinTooltip}
              onClick={() => void handleJumpToElement()}
              class="w-6 h-6 flex items-center justify-center zs-icon-btn zs-muted zs-pressable cursor-pointer"
            >
              <LocateFixed size={13} />
            </button>
          )}

          <button
            type="button"
            title={t.deleteItemTooltip}
            onClick={() => void deletePin(pin.id).then(onReload)}
            class="w-6 h-6 flex items-center justify-center zs-icon-btn zs-muted hover:text-[#ff453a] zs-pressable cursor-pointer"
          >
            <Trash2 size={13} />
          </button>
        </div>
      </div>

      {/* Cropped Annotated Screenshot */}
      {imgUrl && (
        <div class="relative rounded-[8px] overflow-hidden zs-subtle-box">
          <img
            src={imgUrl}
            alt={`Pin #${pin.orderIndex}`}
            class="w-full max-h-[140px] object-contain block"
          />
          <button
            type="button"
            onClick={() => void handleCopyImage()}
            class="absolute bottom-1.5 right-1.5 zs-frosted-hud zs-pressable h-6 px-2 text-[11px] font-medium flex items-center gap-1 cursor-pointer"
          >
            <ImageIcon size={11} />
            <span>{t.copyImgShort}</span>
          </button>
        </div>
      )}

      {/* Component / File / Page Metadata */}
      {(!pin.isUnpinned || pin.pageUrl || (pin.selector && pin.selector !== 'unpinned-sheet-row')) && (
        <div class="zs-subtle-box rounded-[8px] px-2.5 py-1.5 text-[11px] flex flex-col gap-0.5">
          <div class="flex items-center justify-between gap-2">
            <span class="font-medium truncate" title={pin.selector}>
              {pin.frameworkMeta.componentName
                ? `<${pin.frameworkMeta.componentName}> (${pin.frameworkMeta.framework})`
                : pin.selector}
            </span>
            {pin.frameworkMeta.sourceLocation && (
              <a
                href={buildIdeDeepLink(pin.frameworkMeta.sourceLocation, ide)}
                class="zs-link text-[11px] flex items-center gap-0.5 font-medium shrink-0"
              >
                {ide} <ExternalLink size={10} />
              </a>
            )}
          </div>
          {pin.pageUrl && (
            <div class="zs-muted truncate text-[10.5px]" title={pin.pageUrl}>
              {pin.pageUrl}
              {pin.viewport.width > 0 ? ` · ${pin.viewport.width}×${pin.viewport.height}` : ''}
            </div>
          )}
        </div>
      )}

      {/* Editable Feedback Note */}
      <textarea
        ref={noteInputRef}
        rows={2}
        value={noteDraft}
        data-gramm="false"
        data-gramm_editor="false"
        data-enable-grammarly="false"
        spellcheck={false}
        onInput={(e) => setNoteDraft((e.target as HTMLTextAreaElement).value)}
        onBlur={() => {
          if (noteDraft.trim() !== pin.note) {
            void updatePin(pin.id, { note: noteDraft.trim() }).then(onReload);
          }
        }}
        placeholder={t.notePlaceholder}
        class="zs-textarea"
      />

      {/* Compact 2-Way Sync Fields: Assignee + Dev Note */}
      <div class="grid grid-cols-[minmax(0,0.75fr)_minmax(0,1.25fr)] gap-1.5">
        <div class="relative min-w-0">
          <User size={11} class="absolute left-2 top-1/2 -translate-y-1/2 zs-muted pointer-events-none" />
          <input
            ref={assigneeInputRef}
            type="text"
            value={assigneeDraft}
            data-gramm="false"
            spellcheck={false}
            onInput={(e) => setAssigneeDraft((e.target as HTMLInputElement).value)}
            onBlur={() => {
              const cleaned = assigneeDraft.trim();
              if (cleaned !== (pin.assignee ?? '')) {
                void updatePin(pin.id, { assignee: cleaned || undefined }).then(onReload);
              }
            }}
            placeholder={t.assigneePlaceholder}
            class="w-full h-6.5 zs-input-subtle pl-6 pr-2 text-[11px]"
          />
        </div>
        <div class="relative min-w-0">
          <Wrench size={11} class="absolute left-2 top-1/2 -translate-y-1/2 zs-muted pointer-events-none" />
          <input
            ref={devNoteInputRef}
            type="text"
            value={devNoteDraft}
            data-gramm="false"
            spellcheck={false}
            onInput={(e) => setDevNoteDraft((e.target as HTMLInputElement).value)}
            onBlur={() => {
              const cleaned = devNoteDraft.trim();
              if (cleaned !== (pin.devNote ?? '')) {
                void updatePin(pin.id, { devNote: cleaned || undefined }).then(onReload);
              }
            }}
            placeholder={t.devNotePlaceholder}
            class="w-full h-6.5 zs-input-subtle pl-6 pr-2 text-[11px]"
          />
        </div>
      </div>

      {/* VisBug Before -> After Diff Preview */}
      {pin.visualDiff && (
        <div class="zs-subtle-box rounded-[8px] px-2.5 py-1.5 text-[11px] flex flex-col gap-0.5">
          <span class="font-semibold">VisBug Diff (Before → After)</span>
          {pin.visualDiff.styleChanges.slice(0, 3).map((sc) => (
            <div key={sc.property} class="font-mono text-[10.5px] zs-muted truncate">
              {sc.property}: {sc.before} → <strong class="zs-link">{sc.after}</strong>
            </div>
          ))}
          {pin.visualDiff.textChange && (
            <div class="zs-muted truncate">
              "{pin.visualDiff.textChange.before}" →{' '}
              <strong class="zs-link">"{pin.visualDiff.textChange.after}"</strong>
            </div>
          )}
        </div>
      )}

      {/* A11y Snapshot */}
      {pin.a11yAudit && (pin.type === 'a11y' || pin.a11yAudit.issues.length > 0) && (
        <div class="text-[11px] zs-muted flex items-center justify-between zs-subtle-box px-2.5 py-1 rounded-[7px]">
          <span class="truncate">WCAG {pin.a11yAudit.contrastRatio}:1</span>
          <span class={`shrink-0 ${pin.a11yAudit.wcagAA ? 'font-medium' : 'zs-status-urgent text-[11px]'}`}>
            {pin.a11yAudit.wcagAA ? 'AA Pass' : 'AA FAIL'}
          </span>
        </div>
      )}

      {/* Attached @ref Chips */}
      {pin.attachedRefIds.length > 0 && (
        <div class="flex flex-wrap gap-1">
          {pin.attachedRefIds.map((rid) => {
            const ref = refMap.get(rid);
            return ref ? (
              <span
                key={rid}
                class="px-2 py-0.5 rounded-[6px] zs-subtle-box text-[11px] zs-link font-medium truncate max-w-full"
              >
                @ref:{ref.alias}
              </span>
            ) : null;
          })}
        </div>
      )}

      {/* Bottom Action & Diagnostics Row */}
      <div
        class="flex items-center justify-between gap-1.5 pt-1.5"
        style={{ borderTop: '1px solid var(--zs-border)' }}
      >
        {errorCount > 0 ? (
          <button
            type="button"
            onClick={() => setShowLogs((s) => !s)}
            class="zs-status-urgent text-[11px] cursor-pointer hover:underline truncate"
          >
            {errorCount} {t.errorsAttached} {showLogs ? '▲' : '▼'}
          </button>
        ) : (
          <span class="text-[11px] zs-muted truncate">{t.readyForExport}</span>
        )}

        <div class="flex items-center gap-1 shrink-0 ml-auto">
          {pin.croppedImageBlob && (
            <button
              type="button"
              onClick={() => void handleCopyImage()}
              class="zs-btn-outline zs-pressable h-6.5 px-2 gap-1 text-[11px] whitespace-nowrap cursor-pointer"
            >
              <ImageIcon size={11} />
              <span>{t.copyImgShort}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleCopySingleAi()}
            class="zs-btn-outline zs-pressable h-6.5 px-2 gap-1 text-[11px] whitespace-nowrap cursor-pointer"
          >
            <Copy size={11} />
            <span>{t.copyAiShort}</span>
          </button>
        </div>
      </div>

      {showLogs && pin.flightCapsule && (
        <div class="zs-subtle-box rounded-[8px] p-2 text-[10.5px] font-mono flex flex-col gap-1 max-h-36 overflow-auto">
          {pin.flightCapsule.consoleErrors.map((err, idx) => (
            <div key={`ce-${idx}`} class="zs-status-urgent text-[10.5px] break-words">
              [{err.level}] {err.message}
            </div>
          ))}
          {pin.flightCapsule.networkIssues.map((net, idx) => (
            <div key={`ne-${idx}`} class="break-words">
              [{net.status}] {net.method} {net.url} ({net.durationMs}ms)
            </div>
          ))}
        </div>
      )}
    </article>
  );
}

function ReferenceCard({
  refItem,
  t,
  onReload,
  onNotify,
}: {
  refItem: ReferenceDNA;
  t: ReturnType<typeof useZSpectI18n>['t'];
  onReload: () => void;
  onNotify: (msg: string) => void;
}) {
  const previewUrl = useBlobUrl(refItem.previewBlob);
  const [aliasDraft, setAliasDraft] = useState(refItem.alias);

  const handleCopyRefImg = async () => {
    if (!refItem.previewBlob) return;
    const res = await copyImageAndOrTextToClipboard({ imageBlob: refItem.previewBlob });
    onNotify(res === 'failed' ? t.clipboardImgDenied : t.copiedImageToast);
  };

  return (
    <article class="zs-card zs-anim-card p-2.5 flex flex-col gap-2">
      <div class="flex items-center justify-between gap-1.5">
        <div class="flex items-center gap-1 flex-1 min-w-0">
          <span class="text-[11.5px] font-semibold zs-link shrink-0">@ref:</span>
          <input
            type="text"
            value={aliasDraft}
            onInput={(e) => setAliasDraft((e.target as HTMLInputElement).value)}
            onBlur={() => {
              if (aliasDraft !== refItem.alias) {
                void renameReference(refItem.id, aliasDraft).then((clean) => {
                  setAliasDraft(clean);
                  onReload();
                });
              }
            }}
            class="flex-1 min-w-0 h-6.5 zs-input-subtle px-2 text-[12px] font-medium"
          />
        </div>
        <button
          type="button"
          title={t.deleteItemTooltip}
          onClick={() => void deleteReference(refItem.id).then(onReload)}
          class="w-6 h-6 shrink-0 flex items-center justify-center zs-icon-btn zs-muted hover:text-[#ff453a] zs-pressable cursor-pointer"
        >
          <Trash2 size={13} />
        </button>
      </div>

      {previewUrl && (
        <div class="relative rounded-[8px] overflow-hidden zs-subtle-box">
          <img
            src={previewUrl}
            alt={refItem.alias}
            class="w-full max-h-[130px] object-contain block"
          />
          <button
            type="button"
            onClick={() => void handleCopyRefImg()}
            class="absolute bottom-1.5 right-1.5 zs-frosted-hud zs-pressable h-6 px-2 text-[11px] font-medium flex items-center gap-1 cursor-pointer"
          >
            <ImageIcon size={11} />
            <span>{t.copyImgShort}</span>
          </button>
        </div>
      )}

      <div class="text-[11px] zs-muted truncate" title={refItem.sourceUrl}>
        {t.sourcePrefix} {refItem.sourceUrl}
      </div>

      {refItem.tailwindHint && (
        <div class="zs-subtle-box rounded-[8px] p-2 font-mono text-[10.5px] break-words">
          {refItem.tailwindHint}
        </div>
      )}

      <div class="flex items-center justify-between gap-2 pt-0.5">
        <span class="text-[11px] zs-muted truncate">
          {Object.keys(refItem.resolvedCssVars).length} vars ·{' '}
          {refItem.motionRules.transitions.length + refItem.motionRules.animations.length} motion
        </span>
        <button
          type="button"
          onClick={async () => {
            await navigator.clipboard.writeText(refItem.tailwindHint || refItem.domSkeleton);
            onNotify(`@ref:${refItem.alias} — DNA copied`);
          }}
          class="zs-btn-outline zs-pressable h-6.5 px-2.5 gap-1 text-[11px] whitespace-nowrap cursor-pointer"
        >
          <Copy size={11} />
          <span>{t.copyDnaShort}</span>
        </button>
      </div>
    </article>
  );
}

export function SidePanelApp() {
  const { theme, toggleTheme } = useZSpectTheme();
  const { locale, t, toggleLocale } = useZSpectI18n();
  const [activeTab, setActiveTab] = useState<'pins' | 'refs' | 'export'>('pins');
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [currentSession, setCurrentSession] = useState<SessionRecord | null>(null);
  const [pins, setPins] = useState<PinRecord[]>([]);
  const [references, setReferences] = useState<ReferenceDNA[]>([]);

  // Filters & Preferences
  const [searchQuery, setSearchQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState<'all' | PinType>('all');
  const [hideDone, setHideDone] = useState(false);
  const [ideTarget, setIdeTarget] = useState<IdeTarget>('cursor');
  const [density, setDensity] = useState<PromptDensity>('standard');
  const [exportBusy, setExportBusy] = useState<string | null>(null);
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [restrictedTabNotice, setRestrictedTabNotice] = useState(false);
  const [modalState, setModalState] = useState<SidePanelModalState | null>(null);

  // Google Sheets Sync State & Actionable Toasts
  const [syncStatus, setSyncStatus] = useState<SessionSyncStatusSummary | null>(null);
  const [syncQuickBusy, setSyncQuickBusy] = useState<string | null>(null);
  const [conflictQueue, setConflictQueue] = useState<SyncConflictRecord[]>([]);
  const [activeUndoDelete, setActiveUndoDelete] = useState<RemoteDeleteUndoSummary | null>(null);
  const activeSessionIdRef = useRef<string | undefined>(undefined);
  const conflictTimerRef = useRef<number | null>(null);
  const undoTimerRef = useRef<number | null>(null);
  const activeConflict = conflictQueue[0] ?? null;

  const notify = (msg: string) => {
    setToast(msg);
    window.setTimeout(() => {
      setToast((curr) => (curr === msg ? null : curr));
    }, 2400);
  };

  const refreshSyncStatus = async (sessionId?: string) => {
    if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) return;
    const targetSessionId = sessionId ?? activeSessionIdRef.current;
    try {
      const res = (await chrome.runtime.sendMessage({
        type: 'ZSPECT_SHEETS_GET_STATUS',
        sessionId: targetSessionId,
      } satisfies ZSpectRuntimeMessage)) as {
        ok?: boolean;
        status?: SessionSyncStatusSummary;
      };
      if (
        res?.ok &&
        res.status &&
        (!activeSessionIdRef.current || res.status.sessionId === activeSessionIdRef.current)
      ) {
        setSyncStatus(res.status);
      }
    } catch {
      // Ignore if background restarting
    }
  };

  const loadWorkspace = async () => {
    const active = await ensureActiveSession();
    activeSessionIdRef.current = active.id;
    const [allSessions, sessionPins, allRefs] = await Promise.all([
      listSessions(),
      listPinsBySession(active.id),
      listReferences(),
    ]);
    setCurrentSession(active);
    setSessions(allSessions);
    setPins(sessionPins);
    setReferences(allRefs);
    void refreshSyncStatus(active.id);
  };

  // Presence port for Adaptive Smart Polling (auto-reconnects if MV3 service worker restarts)
  useEffect(() => {
    if (typeof chrome === 'undefined' || !chrome.runtime?.connect) return;
    let cancelled = false;
    let port: chrome.runtime.Port | null = null;
    let reconnectTimer: number | null = null;

    const postVisibility = () => {
      try {
        port?.postMessage({ foreground: document.visibilityState === 'visible' });
      } catch {
        // Port disconnected
      }
    };

    const connectPort = () => {
      if (cancelled) return;
      try {
        const nextPort = chrome.runtime.connect({ name: 'zspect-sidepanel' });
        port = nextPort;
        postVisibility();
        nextPort.onDisconnect.addListener(() => {
          if (port === nextPort) port = null;
          if (!cancelled) {
            reconnectTimer = window.setTimeout(connectPort, 1500);
          }
        });
      } catch {
        // Extension context invalidated
      }
    };

    connectPort();
    document.addEventListener('visibilitychange', postVisibility);
    return () => {
      cancelled = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      document.removeEventListener('visibilitychange', postVisibility);
      try {
        port?.disconnect();
      } catch {
        // Ignore
      }
    };
  }, []);

  useEffect(() => {
    void loadWorkspace();

    const listener = (msg: ZSpectRuntimeMessage) => {
      if (msg?.type === 'ZSPECT_DB_UPDATED') {
        void loadWorkspace();
      } else if (msg?.type === 'ZSPECT_SYNC_STATE_UPDATED') {
        const currentId = activeSessionIdRef.current;
        if (!msg.sessionId || !currentId || msg.sessionId === currentId) {
          void refreshSyncStatus(currentId);
        }
      } else if (msg?.type === 'ZSPECT_SYNC_EVENT') {
        const evt = msg.event;
        if (evt.kind === 'conflict') {
          setConflictQueue((prev) => [...prev.slice(-4), evt.conflict]);
          if (conflictTimerRef.current) window.clearTimeout(conflictTimerRef.current);
          conflictTimerRef.current = window.setTimeout(() => setConflictQueue([]), 12000);
        } else if (evt.kind === 'remote-deleted') {
          setActiveUndoDelete(evt.summary);
          if (undoTimerRef.current) window.clearTimeout(undoTimerRef.current);
          undoTimerRef.current = window.setTimeout(() => setActiveUndoDelete(null), 9000);
        } else if (evt.kind === 'pulled-manual-rows') {
          notify(`+${evt.count} ${t.sheetsManualPullToast}`);
        } else if (evt.kind === 'sync-error') {
          notify(evt.message);
        }
      }
    };
    if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
      chrome.runtime.onMessage.addListener(listener);
      return () => chrome.runtime.onMessage.removeListener(listener);
    }
  }, [t]);

  const handleQuickSyncNow = async () => {
    if (!currentSession) return;
    setSyncQuickBusy('sync');
    try {
      const res = (await chrome.runtime.sendMessage({
        type: 'ZSPECT_SHEETS_SYNC_NOW',
        sessionId: currentSession.id,
      } satisfies ZSpectRuntimeMessage)) as {
        ok?: boolean;
        status?: SessionSyncStatusSummary;
        error?: string;
      };
      if (res?.ok && res.status) {
        setSyncStatus(res.status);
        await loadWorkspace();
      } else if (res?.error) {
        notify(res.error);
      }
    } finally {
      setSyncQuickBusy(null);
    }
  };

  const handleRestoreConflictLocal = async () => {
    if (!activeConflict) return;
    const target = activeConflict;
    setConflictQueue((prev) => prev.filter((item) => item.id !== target.id));
    try {
      const res = (await chrome.runtime.sendMessage({
        type: 'ZSPECT_SHEETS_RESTORE_CONFLICT',
        sessionId: target.sessionId,
        pinId: target.pinId,
        fields: target.fields,
      } satisfies ZSpectRuntimeMessage)) as { ok?: boolean; error?: string };
      if (res?.ok) {
        notify(t.sheetsRestoredLocalToast);
        await loadWorkspace();
      } else if (res?.error) {
        notify(res.error);
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err));
    }
  };

  const handleUndoRemoteDelete = async () => {
    if (!activeUndoDelete) return;
    const target = activeUndoDelete;
    setActiveUndoDelete(null);
    try {
      const res = (await chrome.runtime.sendMessage({
        type: 'ZSPECT_SHEETS_UNDO_DELETE',
        undoToken: target.undoToken,
      } satisfies ZSpectRuntimeMessage)) as { ok?: boolean; error?: string };
      if (res?.ok) {
        notify(t.sheetsUndoneToast);
        await loadWorkspace();
      } else if (res?.error) {
        notify(res.error);
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err));
    }
  };

  const handleToggleInspectOnActiveTab = async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) return;
    if (
      !tab.url ||
      (!tab.url.startsWith('http://') &&
        !tab.url.startsWith('https://') &&
        !tab.url.startsWith('file://'))
    ) {
      setRestrictedTabNotice(true);
      notify(t.restrictedTabMsg);
      return;
    }
    setRestrictedTabNotice(false);

    try {
      const pong = await chrome.tabs.sendMessage(tab.id, { type: 'ZSPECT_TOGGLE_HUD' });
      if (pong?.handled) return;
    } catch {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ['content-scripts/probe.js'],
        world: 'MAIN',
      });
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ['content-scripts/hud.js'],
      });
    }
  };

  const donePinsCount = useMemo(
    () => pins.filter((p) => p.status === 'resolved').length,
    [pins],
  );

  const filteredPins = useMemo(() => {
    return pins.filter((p) => {
      if (hideDone && p.status === 'resolved') return false;
      if (typeFilter !== 'all' && p.type !== typeFilter) return false;
      if (!searchQuery.trim()) return true;
      const q = searchQuery.toLowerCase();
      return (
        p.note.toLowerCase().includes(q) ||
        p.pageUrl.toLowerCase().includes(q) ||
        p.selector.toLowerCase().includes(q) ||
        (p.assignee?.toLowerCase().includes(q) ?? false) ||
        (p.devNote?.toLowerCase().includes(q) ?? false) ||
        (p.frameworkMeta.componentName?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [pins, hideDone, typeFilter, searchQuery]);

  const hasAnyPinImage = useMemo(
    () => filteredPins.some((p) => Boolean(p.croppedImageBlob)),
    [filteredPins],
  );

  const compiledAi = useMemo(
    () =>
      compileAiPrompt({
        sessionTitle: currentSession?.title,
        pins: filteredPins,
        references,
        density,
      }),
    [currentSession?.title, filteredPins, references, density],
  );

  const handleDownloadMarkdown = () => {
    if (!currentSession) return;
    const md = generateMarkdownReport({
      session: currentSession,
      pins: filteredPins,
      references,
      includeRelativeImages: false,
      locale,
    });
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    triggerBrowserDownload(blob, `${slugifyFilename(currentSession.title)}.md`);
    notify(t.exportedMdToast);
  };

  const handleDownloadZipBundle = async () => {
    if (!currentSession) return;
    setExportBusy('zip');
    try {
      const zipBlob = await exportMarkdownZipBundle({
        session: currentSession,
        pins: filteredPins,
        references,
      });
      triggerBrowserDownload(zipBlob, `${slugifyFilename(currentSession.title)}-bundle.zip`);
      notify(t.exportedZipToast);
    } finally {
      setExportBusy(null);
    }
  };

  const handleDownloadExcel = async () => {
    if (!currentSession) return;
    setExportBusy('xlsx');
    try {
      const { exportExcelReport } = await import('@/exporters/excel-exporter');
      const xlsxBlob = await exportExcelReport({
        session: currentSession,
        pins: filteredPins,
        references,
        locale,
      });
      triggerBrowserDownload(xlsxBlob, `${slugifyFilename(currentSession.title)}-qa.xlsx`);
      notify(t.exportedXlsxToast);
    } finally {
      setExportBusy(null);
    }
  };

  const handleCopyCompositeImageSheet = async () => {
    if (!currentSession) return;
    setExportBusy('sheet');
    try {
      const sheetBlob = await buildCompositePinsImageBlob(currentSession.title, filteredPins);
      if (!sheetBlob) return;
      const res = await copyImageAndOrTextToClipboard({ imageBlob: sheetBlob });
      notify(res === 'failed' ? t.clipboardImgDenied : t.copiedSheetToast);
    } finally {
      setExportBusy(null);
    }
  };

  const handleClearAllPins = async () => {
    if (!currentSession || pins.length === 0) return;
    if (!confirmClearAll) {
      setConfirmClearAll(true);
      window.setTimeout(() => setConfirmClearAll(false), 3000);
      return;
    }
    setConfirmClearAll(false);
    await clearPinsBySession(currentSession.id);
    await loadWorkspace();
    notify(t.toastClearedAllPins);
  };

  return (
    <div data-theme={theme} class="min-h-screen flex flex-col zs-canvas overflow-x-hidden text-[12px]">
      {/* 1. High-Density Pro Inspector Header */}
      <header class="sticky top-0 z-20 zs-header px-3 py-2 flex flex-col gap-1.5">
        {/* Top Row: Brand + Quick Theme/Lang + Inspect */}
        <div class="flex items-center justify-between gap-1.5 min-w-0">
          <div class="flex items-center gap-1.5 min-w-0">
            <ZSpectLogoIcon className="w-5 h-5 shrink-0" />
            <span class="text-[13.5px] font-semibold tracking-[-0.15px] truncate">ZSpect</span>
          </div>

          <div class="flex items-center gap-1 shrink-0">
            <button
              type="button"
              title={t.switchLangTooltip}
              onClick={toggleLocale}
              class="zs-btn-outline zs-pressable h-7 px-2 text-[10.5px] font-semibold uppercase tracking-wide cursor-pointer"
            >
              {locale}
            </button>

            <button
              type="button"
              title={theme === 'light' ? t.toggleDarkTooltip : t.toggleLightTooltip}
              aria-label="Toggle Light/Dark Theme"
              onClick={toggleTheme}
              class="zs-btn-outline zs-pressable w-7 h-7 p-0 cursor-pointer"
            >
              {theme === 'light' ? <Moon size={13} /> : <Sun size={13} />}
            </button>

            <button
              type="button"
              onClick={() => void handleToggleInspectOnActiveTab()}
              class="zs-btn-primary zs-pressable h-7 px-2.5 gap-1 whitespace-nowrap cursor-pointer"
            >
              <Crosshair size={12} />
              <span>{t.inspectTab}</span>
            </button>
          </div>
        </div>

        {/* Session Row (Compact 28px) */}
        <div class="flex items-center gap-1 min-w-0">
          <select
            value={currentSession?.id ?? ''}
            onChange={async (e) => {
              const nextId = (e.target as HTMLSelectElement).value;
              await setStoredSessionId(nextId);
              await loadWorkspace();
            }}
            class="flex-1 min-w-0 h-7 zs-input-subtle zs-select pl-2.5 text-[12px] font-medium truncate"
          >
            {sessions.map((s) => (
              <option key={s.id} value={s.id}>
                {s.title}
              </option>
            ))}
          </select>

          {currentSession && (
            <button
              type="button"
              title={t.sheetsTitle}
              onClick={() => setActiveTab('export')}
              class="relative zs-btn-outline zs-pressable w-7 h-7 p-0 shrink-0 cursor-pointer"
            >
              <FileSpreadsheet
                size={12.5}
                class={syncStatus?.linked ? 'text-[#248a3d]' : 'zs-muted'}
              />
              {syncStatus?.linked && (
                <span
                  class="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full border border-white"
                  style={{
                    backgroundColor:
                      syncStatus.status === 'error' || syncStatus.status === 'auth-expired'
                        ? '#b64400'
                        : syncStatus.status === 'syncing'
                          ? '#0071e3'
                          : '#248a3d',
                  }}
                />
              )}
            </button>
          )}

          {currentSession && (
            <button
              type="button"
              title={t.sessionNameLabel}
              onClick={() =>
                setModalState({
                  kind: 'rename',
                  sessionId: currentSession.id,
                  currentTitle: currentSession.title,
                })
              }
              class="zs-btn-outline zs-pressable w-7 h-7 p-0 shrink-0 zs-muted cursor-pointer"
            >
              <Pencil size={12} />
            </button>
          )}

          <button
            type="button"
            title={t.newSessionTooltip}
            onClick={() => setModalState({ kind: 'create' })}
            class="zs-btn-outline zs-pressable w-7 h-7 p-0 shrink-0 cursor-pointer"
          >
            <Plus size={13} />
          </button>

          {currentSession && sessions.length > 1 && (
            <button
              type="button"
              title={t.deleteSessionTooltip}
              onClick={() =>
                setModalState({
                  kind: 'delete',
                  sessionId: currentSession.id,
                  currentTitle: currentSession.title,
                })
              }
              class="zs-btn-outline zs-pressable w-7 h-7 p-0 shrink-0 zs-muted hover:text-[#ff453a] cursor-pointer"
            >
              <Trash2 size={12} />
            </button>
          )}
        </div>

        {/* Sleek 28px Segmented Tab Bar */}
        <nav class="grid grid-cols-3 zs-segmented">
          <button
            type="button"
            onClick={() => setActiveTab('pins')}
            class={`h-6.5 px-1.5 truncate zs-segmented-btn zs-pressable cursor-pointer ${
              activeTab === 'pins' ? 'zs-segmented-btn-active' : ''
            }`}
          >
            {t.tabPins} ({pins.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('refs')}
            class={`h-6.5 px-1.5 truncate zs-segmented-btn zs-pressable cursor-pointer ${
              activeTab === 'refs' ? 'zs-segmented-btn-active' : ''
            }`}
          >
            {t.tabRefs} ({references.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('export')}
            class={`h-6.5 px-1.5 truncate zs-segmented-btn zs-pressable cursor-pointer ${
              activeTab === 'export' ? 'zs-segmented-btn-active' : ''
            }`}
          >
            {t.tabExport}
          </button>
        </nav>
      </header>

      {restrictedTabNotice && (
        <div class="mx-2.5 mt-2 zs-card zs-anim-card p-2.5 text-[11.5px] zs-muted leading-snug">
          {t.restrictedTabMsg}
        </div>
      )}

      {/* 2. Tight Pro-Density Main Content (px-2.5 py-2.5, gap-2) */}
      <main class="flex-1 p-2.5 flex flex-col gap-2 min-w-0">
        {activeTab === 'pins' && (
          <>
            {/* Live Google Sheets Status Strip (only when linked) */}
            <GoogleSheetsStatusStrip
              syncStatus={syncStatus}
              busyAction={syncQuickBusy}
              t={t}
              onSyncNow={() => void handleQuickSyncNow()}
              onOpenSettingsTab={() => setActiveTab('export')}
            />

            {/* Compact Search & Filter Row */}
            <div class="flex flex-col gap-1.5 min-w-0">
              <div class="flex items-center gap-1.5 min-w-0">
                <div class="relative flex-1 min-w-0">
                  <Search
                    size={13}
                    class="absolute left-2.5 top-1/2 -translate-y-1/2 zs-muted"
                  />
                  <input
                    type="text"
                    value={searchQuery}
                    onInput={(e) => setSearchQuery((e.target as HTMLInputElement).value)}
                    placeholder={t.searchPlaceholder}
                    class="w-full h-7.5 zs-input pl-7.5 pr-2.5 text-[12px]"
                  />
                </div>

                <select
                  value={typeFilter}
                  onChange={(e) =>
                    setTypeFilter((e.target as HTMLSelectElement).value as 'all' | PinType)
                  }
                  class="h-7.5 shrink-0 max-w-[104px] zs-input zs-select pl-2 text-[11.5px] truncate"
                >
                  <option value="all">{t.filterAll}</option>
                  <option value="bug">{t.filterBug}</option>
                  <option value="ui-polish">{t.filterUiPolish}</option>
                  <option value="visual-tweak">{t.filterVisualTweak}</option>
                  <option value="a11y">{t.filterA11y}</option>
                  <option value="copy">{t.filterCopy}</option>
                  <option value="design-diff">{t.filterDesignDiff}</option>
                </select>
              </div>

              {/* Compact Secondary Action Strip: Hide Done Toggle + Clear All */}
              {pins.length > 0 && (
                <div class="flex items-center justify-between gap-1.5">
                  <button
                    type="button"
                    title={t.hideDoneTooltip}
                    onClick={() => setHideDone((h) => !h)}
                    class={`h-6.5 px-2 gap-1 rounded-[7px] text-[11px] font-medium inline-flex items-center whitespace-nowrap cursor-pointer zs-pressable ${
                      hideDone
                        ? 'bg-[#248a3d]/15 text-[#248a3d] border border-[#248a3d]/35'
                        : 'zs-btn-outline zs-muted'
                    }`}
                  >
                    <CheckCircle2 size={11.5} />
                    <span>
                      {t.hideDoneLabel}
                      {donePinsCount > 0 ? ` (${donePinsCount})` : ''}
                    </span>
                  </button>

                  <button
                    type="button"
                    title={t.clearAllPinsTooltip}
                    onClick={() => void handleClearAllPins()}
                    class={`h-6.5 shrink-0 px-2 gap-1 rounded-[7px] text-[11px] font-medium inline-flex items-center justify-center whitespace-nowrap cursor-pointer zs-pressable ${
                      confirmClearAll
                        ? 'bg-[#ff3b30] text-white border border-transparent'
                        : 'zs-btn-outline zs-muted hover:!text-[#ff3b30] hover:!border-[#ff3b30]'
                    }`}
                  >
                    <Trash2 size={11.5} />
                    <span>{confirmClearAll ? t.confirmClearBtn : t.clearAllBtn}</span>
                  </button>
                </div>
              )}
            </div>

            {filteredPins.length === 0 ? (
              <div class="zs-card zs-anim-card px-4 py-6 text-center flex flex-col items-center gap-2">
                <div class="w-8 h-8 rounded-[8px] zs-subtle-box flex items-center justify-center">
                  <Crosshair size={16} class="zs-muted" />
                </div>
                <div class="text-[13px] font-semibold">
                  {pins.length > 0 ? t.filteredEmptyPinsTitle : t.emptyPinsTitle}
                </div>
                <p class="text-[11.5px] zs-muted m-0 max-w-[240px] leading-relaxed">
                  {pins.length > 0 ? t.filteredEmptyPinsDesc : t.emptyPinsDesc}
                </p>
              </div>
            ) : (
              filteredPins.map((pin) => (
                <PinCard
                  key={pin.id}
                  pin={pin}
                  ide={ideTarget}
                  references={references}
                  t={t}
                  onReload={() => void loadWorkspace()}
                  onNotify={notify}
                />
              ))
            )}
          </>
        )}

        {activeTab === 'refs' && (
          <>
            <div class="text-[11.5px] zs-muted leading-snug px-0.5">{t.refsIntro}</div>

            {references.length === 0 ? (
              <div class="zs-card zs-anim-card px-4 py-6 text-center flex flex-col items-center gap-2">
                <div class="w-8 h-8 rounded-[8px] zs-subtle-box flex items-center justify-center">
                  <Bookmark size={16} class="zs-muted" />
                </div>
                <div class="text-[13px] font-semibold">{t.emptyRefsTitle}</div>
                <p class="text-[11.5px] zs-muted m-0 max-w-[240px] leading-relaxed">
                  {t.emptyRefsDesc}
                </p>
              </div>
            ) : (
              references.map((refItem) => (
                <ReferenceCard
                  key={refItem.id}
                  refItem={refItem}
                  t={t}
                  onReload={() => void loadWorkspace()}
                  onNotify={notify}
                />
              ))
            )}
          </>
        )}

        {activeTab === 'export' && (
          <>
            {/* 1. Google Sheets 2-Way Realtime Sync */}
            <GoogleSheetsSyncCard
              session={currentSession}
              locale={locale}
              t={t}
              syncStatus={syncStatus}
              onStatusChange={setSyncStatus}
              onNotify={notify}
              onWorkspaceReload={() => void loadWorkspace()}
              onRequestUnlink={(sessionId, spreadsheetName) =>
                setModalState({ kind: 'unlink-sheet', sessionId, spreadsheetName })
              }
            />

            {/* 2. Compact Single-Row Preferences Strip (IDE) */}
            <section class="zs-card zs-anim-card px-3 py-2 flex items-center justify-between gap-2">
              <span class="text-[12px] font-medium zs-muted whitespace-nowrap">
                {t.openSourceIdeLabel}
              </span>
              <select
                value={ideTarget}
                onChange={(e) =>
                  setIdeTarget((e.target as HTMLSelectElement).value as IdeTarget)
                }
                class="h-7 zs-input-subtle zs-select pl-2.5 text-[12px] font-medium"
              >
                <option value="cursor">Cursor</option>
                <option value="vscode">VS Code</option>
                <option value="windsurf">Windsurf</option>
              </select>
            </section>

            {/* 3. AI Prompt & Image Clipboard Studio */}
            <section class="zs-card zs-anim-card p-3 flex flex-col gap-2">
              <div class="flex items-center justify-between gap-2">
                <div class="flex items-center gap-1.5 min-w-0">
                  <Sparkles size={13} class="text-[#0071e3] shrink-0" />
                  <span class="text-[12.5px] font-semibold truncate">{t.aiCompilerTitle}</span>
                </div>
                <span class="text-[11px] font-medium zs-muted tabular-nums shrink-0">
                  ~{compiledAi.estimatedTokens} tok
                </span>
              </div>

              {/* Compact Density Selector */}
              <div class="grid grid-cols-3 zs-segmented">
                {(['compact', 'standard', 'forensic'] as PromptDensity[]).map((d) => (
                  <button
                    key={d}
                    type="button"
                    onClick={() => setDensity(d)}
                    class={`h-6 px-1 truncate zs-segmented-btn zs-pressable text-[11px] capitalize cursor-pointer ${
                      density === d ? 'zs-segmented-btn-active' : ''
                    }`}
                  >
                    {d}
                  </button>
                ))}
              </div>

              <pre class="zs-subtle-box rounded-[8px] p-2.5 text-[11px] leading-[1.45] font-mono max-h-[175px] overflow-auto whitespace-pre-wrap break-words m-0">
                {compiledAi.prompt}
              </pre>

              {/* Dual Action Row: Copy Image + Copy Prompt */}
              <div class="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  disabled={!hasAnyPinImage || exportBusy !== null}
                  onClick={() => void handleCopyCompositeImageSheet()}
                  class="zs-btn-outline zs-pressable h-8 px-2.5 gap-1.5 min-w-0 cursor-pointer"
                >
                  <ImageIcon size={13} class="shrink-0" />
                  <span class="truncate">
                    {exportBusy === 'sheet' ? t.copySheetBusy : t.copySheetImgBtn}
                  </span>
                </button>

                <button
                  type="button"
                  disabled={filteredPins.length === 0}
                  onClick={async () => {
                    await navigator.clipboard.writeText(compiledAi.prompt);
                    notify(t.copiedPromptToast);
                  }}
                  class="zs-btn-primary zs-pressable h-8 px-2.5 gap-1.5 min-w-0 cursor-pointer"
                >
                  <Check size={13} class="shrink-0" />
                  <span class="truncate">{t.copyPromptBtn}</span>
                </button>
              </div>
            </section>

            {/* 4. Export Report Card (.xlsx, .md, .zip) */}
            <section class="zs-card zs-anim-card p-3 flex flex-col gap-2">
              <div class="flex items-center justify-between gap-2">
                <span class="text-[12.5px] font-semibold truncate">
                  {t.exportFilesTitle} ({filteredPins.length})
                </span>
              </div>

              <button
                type="button"
                disabled={filteredPins.length === 0 || exportBusy !== null}
                onClick={() => void handleDownloadExcel()}
                class="zs-btn-primary zs-pressable h-8 px-3 gap-1.5 w-full cursor-pointer"
              >
                <FileSpreadsheet size={13} class="shrink-0" />
                <span class="truncate">
                  {exportBusy === 'xlsx' ? t.exportExcelBusy : t.exportExcelBtn}
                </span>
              </button>

              <div class="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  disabled={filteredPins.length === 0}
                  onClick={handleDownloadMarkdown}
                  class="zs-btn-outline zs-pressable h-7.5 px-2.5 gap-1.5 min-w-0 cursor-pointer"
                >
                  <FileText size={13} class="shrink-0" />
                  <span class="truncate">{t.exportMdBtn}</span>
                </button>

                <button
                  type="button"
                  disabled={filteredPins.length === 0 || exportBusy !== null}
                  onClick={() => void handleDownloadZipBundle()}
                  class="zs-btn-outline zs-pressable h-7.5 px-2.5 gap-1.5 min-w-0 cursor-pointer"
                >
                  <FolderArchive size={13} class="shrink-0" />
                  <span class="truncate">
                    {exportBusy === 'zip' ? t.exportZipBusy : t.exportZipBtn}
                  </span>
                </button>
              </div>
            </section>
          </>
        )}
      </main>

      {/* Non-blocking Actionable Toasts (Conflict Restore Local & Remote Delete Undo) */}
      {(activeConflict || activeUndoDelete || toast) && (
        <div class="fixed bottom-3 left-2.5 right-2.5 z-40 flex flex-col gap-1.5 pointer-events-none">
          {activeConflict && (
            <div class="zs-popover-surface zs-anim-dock px-3 py-2 flex items-center justify-between gap-2 pointer-events-auto text-[11px]">
              <div class="min-w-0 flex-1">
                <span class="font-semibold">
                  {t.sheetsConflictToastPrefix} #{activeConflict.orderIndex}
                </span>{' '}
                <span class="zs-muted">
                  ({activeConflict.fields.map((f) => f.field).join(', ')})
                  {conflictQueue.length > 1 ? ` · +${conflictQueue.length - 1}` : ''}
                </span>
              </div>
              <div class="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() => void handleRestoreConflictLocal()}
                  class="zs-btn-primary zs-pressable h-6 px-2 text-[10.5px] cursor-pointer"
                >
                  {t.sheetsRestoreLocalBtn}
                </button>
                <button
                  type="button"
                  aria-label="Dismiss"
                  onClick={() =>
                    setConflictQueue((prev) => prev.filter((item) => item.id !== activeConflict.id))
                  }
                  class="w-5 h-5 flex items-center justify-center zs-icon-btn zs-muted cursor-pointer"
                >
                  <X size={12} />
                </button>
              </div>
            </div>
          )}

          {activeUndoDelete && (
            <div class="zs-popover-surface zs-anim-dock px-3 py-2 flex items-center justify-between gap-2 pointer-events-auto text-[11px]">
              <div class="min-w-0 flex-1 truncate">
                <span class="font-semibold">
                  {activeUndoDelete.pins.length === 1
                    ? `#${activeUndoDelete.pins[0]!.orderIndex}`
                    : `${activeUndoDelete.pins.length} pins`}
                </span>{' '}
                <span class="zs-muted">{t.sheetsRemoteDeleteToast}</span>
              </div>
              <div class="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() => void handleUndoRemoteDelete()}
                  class="zs-btn-primary zs-pressable h-6 px-2.5 text-[10.5px] cursor-pointer"
                >
                  {t.sheetsUndoBtn}
                </button>
                <button
                  type="button"
                  aria-label="Dismiss"
                  onClick={() => setActiveUndoDelete(null)}
                  class="w-5 h-5 flex items-center justify-center zs-icon-btn zs-muted cursor-pointer"
                >
                  <X size={12} />
                </button>
              </div>
            </div>
          )}

          {toast && (
            <div class="zs-frosted-hud zs-anim-dock px-3 py-1.5 text-center text-[11.5px] font-medium truncate pointer-events-auto">
              {toast}
            </div>
          )}
        </div>
      )}

      <SessionModal
        modal={modalState}
        t={t}
        onClose={() => setModalState(null)}
        onCreateSession={async (title) => {
          await createSession(title);
          await loadWorkspace();
        }}
        onRenameSession={async (sessionId, title) => {
          await renameSession(sessionId, title);
          await loadWorkspace();
        }}
        onDeleteSession={async (sessionId) => {
          await deleteSession(sessionId);
          await loadWorkspace();
        }}
        onConfirmUnlinkSheet={async (sessionId) => {
          const res = (await chrome.runtime.sendMessage({
            type: 'ZSPECT_SHEETS_UNLINK',
            sessionId,
          } satisfies ZSpectRuntimeMessage)) as {
            ok?: boolean;
            status?: SessionSyncStatusSummary;
            error?: string;
          };
          if (res?.ok) {
            if (res.status) setSyncStatus(res.status);
            await loadWorkspace();
            notify(t.sheetsUnlinkedToast);
          } else if (res?.error) {
            notify(res.error);
          }
        }}
      />
    </div>
  );
}
