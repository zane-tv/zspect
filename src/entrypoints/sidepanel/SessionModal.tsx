import { useEffect, useRef, useState } from 'preact/hooks';
import { FolderPlus, Link2Off, Pencil, Trash2, X } from 'lucide-preact';
import type { useZSpectI18n } from '@/core/i18n';

export type SidePanelModalState =
  | { kind: 'create' }
  | { kind: 'rename'; sessionId: string; currentTitle: string }
  | { kind: 'delete'; sessionId: string; currentTitle: string }
  | { kind: 'unlink-sheet'; sessionId: string; spreadsheetName: string };

function todayLocalDate(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function initialDraftForModal(modal: SidePanelModalState | null): string {
  if (!modal) return '';
  if (modal.kind === 'create') return `QA Session — ${todayLocalDate()}`;
  if (modal.kind === 'rename') return modal.currentTitle;
  return '';
}

export function SessionModal({
  modal,
  t,
  onClose,
  onCreateSession,
  onRenameSession,
  onDeleteSession,
  onConfirmUnlinkSheet,
}: {
  modal: SidePanelModalState | null;
  t: ReturnType<typeof useZSpectI18n>['t'];
  onClose: () => void;
  onCreateSession: (title: string) => Promise<void> | void;
  onRenameSession: (sessionId: string, title: string) => Promise<void> | void;
  onDeleteSession: (sessionId: string) => Promise<void> | void;
  onConfirmUnlinkSheet: (sessionId: string) => Promise<void> | void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const confirmBtnRef = useRef<HTMLButtonElement>(null);
  const [nameDraft, setNameDraft] = useState(() => initialDraftForModal(modal));
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!modal) return;
    setSubmitting(false);
    setErrorMsg(null);
    setNameDraft(initialDraftForModal(modal));

    const id = window.setTimeout(() => {
      if (modal.kind === 'create' || modal.kind === 'rename') {
        const el = inputRef.current;
        if (el) {
          el.focus();
          el.select();
        }
      } else {
        confirmBtnRef.current?.focus();
      }
    }, 20);
    return () => window.clearTimeout(id);
  }, [modal]);

  useEffect(() => {
    if (!modal) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [modal, submitting, onClose]);

  if (!modal) return null;

  const isTextForm = modal.kind === 'create' || modal.kind === 'rename';
  const isDestructive = modal.kind === 'delete' || modal.kind === 'unlink-sheet';
  const trimmedName = nameDraft.trim();
  const canSubmit = isTextForm ? trimmedName.length > 0 && !submitting : !submitting;

  const presets = [t.modalPresetQaSprint, t.modalPresetUiAudit, t.modalPresetBugBash];

  const handleApplyPreset = (presetLabel: string) => {
    setNameDraft(`${presetLabel} — ${todayLocalDate()}`);
    window.setTimeout(() => {
      const el = inputRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    }, 10);
  };

  const handleSubmit = async (e?: Event) => {
    e?.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    setErrorMsg(null);
    try {
      if (modal.kind === 'create') {
        await onCreateSession(trimmedName);
      } else if (modal.kind === 'rename') {
        if (trimmedName !== modal.currentTitle) {
          await onRenameSession(modal.sessionId, trimmedName);
        }
      } else if (modal.kind === 'delete') {
        await onDeleteSession(modal.sessionId);
      } else if (modal.kind === 'unlink-sheet') {
        await onConfirmUnlinkSheet(modal.sessionId);
      }
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const headerTitle =
    modal.kind === 'create'
      ? t.modalCreateSessionTitle
      : modal.kind === 'rename'
        ? t.modalRenameSessionTitle
        : modal.kind === 'delete'
          ? t.modalDeleteSessionTitle
          : t.modalUnlinkSheetTitle;

  const primaryLabel =
    modal.kind === 'create'
      ? t.modalCreateSessionBtn
      : modal.kind === 'rename'
        ? t.modalRenameSessionBtn
        : modal.kind === 'delete'
          ? t.modalDeleteSessionBtn
          : t.modalUnlinkSheetConfirmBtn;

  return (
    <div
      class="zs-modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !submitting) {
          onClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="zs-modal-title"
        class="w-full max-w-[332px] zs-popover-surface zs-anim-popover p-3.5 flex flex-col gap-3 text-[12px]"
      >
        {/* Header */}
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-2 min-w-0">
            <span
              class={`w-6 h-6 rounded-[7px] flex items-center justify-center shrink-0 ${
                isDestructive
                  ? 'bg-[#ff3b30]/12 text-[#ff3b30]'
                  : 'bg-[#0071e3]/12 text-[#0071e3]'
              }`}
            >
              {modal.kind === 'create' && <FolderPlus size={13.5} />}
              {modal.kind === 'rename' && <Pencil size={13} />}
              {modal.kind === 'delete' && <Trash2 size={13} />}
              {modal.kind === 'unlink-sheet' && <Link2Off size={13} />}
            </span>
            <h2 id="zs-modal-title" class="m-0 text-[13px] font-semibold tracking-[-0.15px] truncate">
              {headerTitle}
            </h2>
          </div>

          <button
            type="button"
            aria-label={t.modalCancelBtn}
            disabled={submitting}
            onClick={onClose}
            class="w-6 h-6 flex items-center justify-center zs-icon-btn zs-muted zs-pressable shrink-0 cursor-pointer"
          >
            <X size={13.5} />
          </button>
        </div>

        {/* Body */}
        <form onSubmit={(e) => void handleSubmit(e)} class="flex flex-col gap-2.5">
          {isTextForm ? (
            <>
              <label class="flex flex-col gap-1.5">
                <span class="text-[11px] font-medium zs-muted">{t.sessionNameLabel}</span>
                <input
                  ref={inputRef}
                  type="text"
                  value={nameDraft}
                  data-gramm="false"
                  spellcheck={false}
                  autoComplete="off"
                  onInput={(e) => setNameDraft((e.target as HTMLInputElement).value)}
                  placeholder={t.modalSessionNamePlaceholder}
                  class="w-full h-8 zs-input px-2.5 text-[12px]"
                />
              </label>

              {modal.kind === 'create' && (
                <div class="flex flex-col gap-1">
                  <span class="text-[10.5px] zs-muted">{t.modalQuickPresetsLabel}</span>
                  <div class="grid grid-cols-3 gap-1.5">
                    {presets.map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        onClick={() => handleApplyPreset(preset)}
                        class="h-6 px-1.5 rounded-[6px] zs-subtle-box text-[10.5px] font-medium whitespace-nowrap truncate hover:border-[#0071e3] zs-pressable cursor-pointer"
                      >
                        {preset}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </>
          ) : (
            <p class="m-0 text-[11.5px] zs-muted leading-relaxed">
              {modal.kind === 'delete'
                ? t.modalDeleteSessionDesc.replace('{name}', modal.currentTitle)
                : t.sheetsUnlinkConfirm.replace('{name}', modal.spreadsheetName)}
            </p>
          )}

          {errorMsg && (
            <div class="zs-status-urgent text-[11px] leading-snug">{errorMsg}</div>
          )}

          {/* Footer */}
          <div class="flex items-center justify-end gap-1.5 pt-1">
            <button
              type="button"
              disabled={submitting}
              onClick={onClose}
              class="zs-btn-outline zs-pressable h-7.5 px-3 text-[11.5px] cursor-pointer"
            >
              {t.modalCancelBtn}
            </button>
            <button
              ref={confirmBtnRef}
              type="submit"
              disabled={!canSubmit}
              class={`${
                isDestructive ? 'zs-btn-danger' : 'zs-btn-primary'
              } zs-pressable h-7.5 px-3.5 text-[11.5px] cursor-pointer`}
            >
              {primaryLabel}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
