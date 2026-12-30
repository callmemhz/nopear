import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { parseBtw, sessionKey, type Attachment } from '@nopear/protocol';
import { mergeTranscribedText } from '@nopear/core';
import { engine, useEngine } from '../engine';
import { attachmentBytes } from '../lib/compress';
import { formatBytes } from '../lib/format';
import { usePasteAttachments } from '../lib/usePasteAttachments';
import { ImageGroup, ViewableImage } from './ImageViewer';
import { reportError } from '../routes/root';
import { Icon, Spinner } from './Icons';
import { BackgroundTasksBar } from './BackgroundTasksBar';
import { QueueList } from './QueueList';
import { VoiceInputButton, type VoiceInputHandle, type VoicePhase } from './VoiceInputButton';

/** 📎 button (or a round ＋ icon when `compact`): hands picked files to the shared paste/drop pipeline (`usePasteAttachments().addFiles`). */
export function AttachmentPicker({ busy, onFiles, compact }: { busy: boolean; onFiles: (files: File[]) => void | Promise<void>; compact?: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  const pick = (files: FileList | null) => {
    if (!files || files.length === 0) return;
    void onFiles(Array.from(files));
    if (input.current) input.current.value = '';
  };
  return (
    <>
      <input ref={input} type="file" multiple hidden onChange={(e) => pick(e.target.files)} />
      {compact ? (
        <button type="button" className="btn-icon h-8 w-8" disabled={busy} onClick={() => input.current?.click()}
          title="添加图片或文件（也可直接粘贴或拖入）" aria-label="添加附件">
          {busy ? <Spinner /> : <Icon name="plus" size={18} />}
        </button>
      ) : (
        <button type="button" className="btn-ghost px-2 text-xs" disabled={busy} onClick={() => input.current?.click()} title="添加图片或文件（也可直接粘贴或拖入）">
          {busy ? '处理中…' : '📎 附件'}
        </button>
      )}
    </>
  );
}

function ImageThumb({ a, onRemove }: { a: Attachment; onRemove: () => void }) {
  const src = useMemo(() => `data:${a.mediaType};base64,${a.dataBase64}`, [a.mediaType, a.dataBase64]);
  return (
    <span className="relative inline-block" title={`${a.name} · ${formatBytes(attachmentBytes(a))}`}>
      <ViewableImage src={src} className="h-14 w-14 rounded-md border border-zinc-200 object-cover dark:border-zinc-700" />
      <button type="button" aria-label={`移除 ${a.name}`} onClick={onRemove}
        className="absolute -right-1.5 -top-1.5 grid h-5 w-5 place-items-center rounded-full bg-zinc-800/80 text-[10px] leading-none text-white hover:bg-red-600">✕</button>
    </span>
  );
}

/** Attached items: images as clickable thumbnails (in-page viewer, ←/→ across them), other files as name + size chips. */
export function AttachmentChips({ items, onRemove }: { items: Attachment[]; onRemove: (i: number) => void }) {
  if (items.length === 0) return null;
  return (
    <ImageGroup>
      <div className="flex flex-wrap items-center gap-2">
        {items.map((a, i) => a.kind === 'image' ? (
          <ImageThumb key={i} a={a} onRemove={() => onRemove(i)} />
        ) : (
          <span key={i} className="chip gap-1.5 py-1">
            📄 {a.name} <span className="muted">{formatBytes(attachmentBytes(a))}</span>
            <button type="button" aria-label={`移除 ${a.name}`} className="hover:text-red-500" onClick={() => onRemove(i)}>×</button>
          </span>
        ))}
      </div>
    </ImageGroup>
  );
}

const pendingComposerAttachments = new Map<string, Attachment[]>();
const composerAttachmentListeners = new Map<string, (items: Attachment[]) => void>();

/** Push external attachments (e.g. Chrome Extension active-tab screenshot) directly into a session's Composer. */
export function enqueueComposerAttachments(workerId: string, sessionId: string, items: Attachment[]): void {
  if (items.length === 0) return;
  const key = sessionKey(workerId, sessionId);
  const live = composerAttachmentListeners.get(key);
  if (live) {
    live(items);
    return;
  }
  const prev = pendingComposerAttachments.get(key) ?? [];
  pendingComposerAttachments.set(key, [...prev, ...items]);
}

/** Bottom input card: queued messages (QueueList), auto-growing textarea, attachments (📎 / paste / drop), `toolbar`
 *  (model pickers), send / stop. While running: Enter / ➤ = 发送（排队）, ⌘/Ctrl+Enter / 「插队发送」 = steer. */
export function Composer({ workerId, sessionId, running, disabled, dimmed, textareaRef, header, toolbar }: {
  workerId: string;
  sessionId: string;
  running: boolean;
  disabled?: boolean;
  dimmed?: boolean;
  textareaRef?: RefObject<HTMLTextAreaElement | null>;
  header?: ReactNode;
  toolbar?: ReactNode;
}) {
  const key = sessionKey(workerId, sessionId);
  const draft = useEngine((s) => s.drafts[key] ?? '');
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [voicePhase, setVoicePhase] = useState<VoicePhase>('idle');
  const voiceRef = useRef<VoiceInputHandle>(null);
  const internalTa = useRef<HTMLTextAreaElement>(null);
  const ta = textareaRef ?? internalTa;
  const attach = usePasteAttachments({
    current: attachments,
    onAdd: (a) => setAttachments((prev) => [...prev, ...a]),
    onError: (m) => reportError(new Error(m)),
  });
  useEffect(() => {
    const queued = pendingComposerAttachments.get(key);
    if (queued?.length) {
      pendingComposerAttachments.delete(key);
      setAttachments((prev) => [...prev, ...queued]);
    }
    const onPush = (items: Attachment[]) => setAttachments((prev) => [...prev, ...items]);
    composerAttachmentListeners.set(key, onPush);
    return () => {
      if (composerAttachmentListeners.get(key) === onPush) {
        composerAttachmentListeners.delete(key);
      }
    };
  }, [key]);
  // auto-grow up to ~40% of the viewport, then scroll.
  // Never measure `scrollHeight` when `draft` is empty (Chromium includes wrapped placeholder height,
  // which balloons to 40vh if measured during a transient narrow/zero-width flex pass or monitor switch),
  // and re-measure on container/window resize so switching screens always reflows cleanly.
  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    const syncHeight = () => {
      if (!draft) {
        el.style.height = '';
        el.style.overflowY = 'hidden';
        return;
      }
      if (el.clientWidth <= 0) return;
      el.style.height = 'auto';
      const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
      const max = Math.max(140, Math.round(vh * 0.38));
      const next = Math.min(el.scrollHeight, max);
      el.style.height = `${next}px`;
      el.style.overflowY = el.scrollHeight > max ? 'auto' : 'hidden';
    };
    syncHeight();
    if (!draft) return;
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncHeight) : null;
    ro?.observe(el);
    window.addEventListener('resize', syncHeight);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', syncHeight);
    };
  }, [draft, ta]);

  const sendWithText = (rawText: string, steer = false) => {
    if (disabled) return;
    const text = rawText.trim();
    if (!text && attachments.length === 0) return;
    const btw = parseBtw(text);
    if (btw !== null) { // side question: answered next to the session, never sent into it (attachments stay for later)
      if (!btw) return;
      engine.setDraft(workerId, sessionId, '');
      void engine.btw(workerId, sessionId, btw);
      return;
    }
    const opts: { attachments?: Attachment[]; delivery?: 'followUp' | 'steer' } = {};
    if (attachments.length) opts.attachments = attachments;
    if (running) opts.delivery = steer ? 'steer' : 'followUp';
    engine.setDraft(workerId, sessionId, '');
    setAttachments([]);
    engine.send(workerId, sessionId, text, opts).catch(reportError);
  };

  const send = (steer = false) => {
    if (disabled) return;
    if (voicePhase === 'recording' && voiceRef.current) {
      void voiceRef.current.finishAndSend(steer);
      return;
    }
    sendWithText(draft, steer);
  };
  const isVoiceRecording = voicePhase === 'recording';
  const isVoiceTranscribing = voicePhase === 'transcribing';
  const canSend = !disabled && !isVoiceTranscribing && (isVoiceRecording || draft.trim() !== '' || attachments.length > 0);
  const sendLabel = running ? '发送（排队）' : '发送';
  const mod = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl';

  return (
    <div className="px-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))] pt-1 md:px-4 md:pb-4">
      <BackgroundTasksBar workerId={workerId} sessionId={sessionId} dimmed={dimmed} />
      <QueueList workerId={workerId} sessionId={sessionId} />
      <div data-testid="attach-drop" data-dragging={attach.dragging} {...attach.dropProps}
        className={`chat-column rounded-2xl border transition-colors focus-within:border-line-strong ${
          dimmed
            ? 'border-line/50 bg-transparent shadow-none'
            : 'border-line bg-elev shadow-[0_2px_12px_rgba(31,30,29,0.05)]'
        } ${attach.dragging ? 'ring-2 ring-accent/40' : ''}`}>
        {header && (
          <div className={`flex items-center gap-2 rounded-t-2xl border-b px-3 py-1.5 text-[11.5px] text-subtle md:px-3.5 ${
            dimmed ? 'border-line/30 bg-transparent' : 'border-line/60 bg-hover/40'
          }`}>
            {header}
          </div>
        )}
        {attachments.length > 0 && <div className="px-3 pt-3"><AttachmentChips items={attachments} onRemove={(i) => setAttachments((prev) => prev.filter((_, j) => j !== i))} /></div>}
        <textarea
          ref={ta}
          className="block max-h-[36dvh] md:max-h-[40vh] min-h-[44px] md:min-h-[48px] w-full resize-none bg-transparent px-3.5 pt-2.5 md:px-4 md:pt-3 text-[16px] md:text-[15px] leading-6 text-ink outline-none placeholder:text-faint"
          rows={1}
          value={draft}
          disabled={disabled}
          aria-label="消息"
          placeholder={disabled ? '机器离线' : running ? `运行中 —— Enter 排队发送，${mod}+Enter 插队；/btw 顺便问一句不打断` : '发消息（Enter 发送，Shift+Enter 换行；/btw 顺便问一句）'}
          onChange={(e) => engine.setDraft(workerId, sessionId, e.target.value)}
          onPaste={attach.onPaste}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
            e.preventDefault();
            send(running && (e.metaKey || e.ctrlKey));
          }}
        />
        <div className="flex items-end gap-1.5 px-2 pb-2 pt-1">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
            <AttachmentPicker compact busy={attach.busy} onFiles={attach.addFiles} />
            <VoiceInputButton
              ref={voiceRef}
              workerId={workerId}
              disabled={disabled}
              onPhaseChange={setVoicePhase}
              onError={reportError}
              onTranscript={(spoken) => {
                const el = ta.current;
                const cur = engine.store.getState().drafts[key] ?? '';
                const merged = mergeTranscribedText(
                  cur,
                  spoken,
                  el?.selectionStart ?? undefined,
                  el?.selectionEnd ?? undefined,
                );
                engine.setDraft(workerId, sessionId, merged.text);
                requestAnimationFrame(() => {
                  if (ta.current) {
                    ta.current.focus();
                    ta.current.setSelectionRange(merged.cursor, merged.cursor);
                  }
                });
              }}
              onSendTranscript={(spoken, steer) => {
                const el = ta.current;
                const cur = engine.store.getState().drafts[key] ?? '';
                const merged = mergeTranscribedText(
                  cur,
                  spoken,
                  el?.selectionStart ?? undefined,
                  el?.selectionEnd ?? undefined,
                );
                sendWithText(merged.text, Boolean(steer));
              }}
            />
            {toolbar}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {running && canSend && (
              <button type="button" className="rounded-full px-2.5 py-1.5 text-[12.5px] text-subtle transition-colors hover:bg-hover hover:text-ink"
                aria-label="插队发送" title={`插队：当前工具调用结束后立即送达，而不是等本轮结束（${mod}+Enter）`} onClick={() => send(true)}>
                插队发送
              </button>
            )}
            {running && (
              <button className="grid h-9 w-9 md:h-8 md:w-8 place-items-center rounded-full bg-ink text-app transition-opacity hover:opacity-85" title="中断" aria-label="中断"
                onClick={() => engine.interrupt(workerId, sessionId).catch(reportError)}>
                <Icon name="stop" size={14} className="fill-current" />
              </button>
            )}
            {(!running || canSend || isVoiceTranscribing) && (
              <button className="grid h-9 w-9 md:h-8 md:w-8 place-items-center rounded-full bg-accent text-white transition-opacity hover:opacity-90 disabled:opacity-40"
                disabled={!canSend} onClick={() => send()} title={isVoiceRecording ? '结束录音并直接发送消息（Enter）' : running ? '发送（排队）：本轮结束后送达（Enter）' : sendLabel} aria-label={sendLabel}>
                {isVoiceTranscribing ? <Spinner className="text-white" /> : <Icon name="arrowUp" size={16} />}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
