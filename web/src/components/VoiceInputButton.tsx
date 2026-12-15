import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import type { AsrModelStatus } from '@nopear/protocol';
import { formatRecordingDuration } from '@nopear/core';
import { getDesktopBridge } from '../lib/desktop';
import {
  getAsrStatus,
  startVoiceRecording,
  transcribeVoiceWav,
  type ActiveVoiceRecording,
} from '../lib/voiceInput';
import { Icon, Spinner } from './Icons';

export type VoicePhase = 'idle' | 'recording' | 'transcribing';

export interface VoiceInputHandle {
  /** Current recording/transcribing phase. */
  readonly phase: VoicePhase;
  /** Stops active recording, transcribes, and triggers direct send (`onSendTranscript`). */
  finishAndSend(steer?: boolean): Promise<void>;
  /** Stops active recording, transcribes, and inserts into draft without sending. */
  finishToDraft(): Promise<void>;
  /** Cancels active recording immediately. */
  cancel(): void;
}

export interface VoiceInputButtonProps {
  workerId?: string;
  disabled?: boolean;
  /** Inserts transcribed text into the composer textarea draft without sending. */
  onTranscript: (text: string) => void;
  /** Transcribes and immediately sends the message (with optional `steer` flag). */
  onSendTranscript?: (text: string, steer?: boolean) => void | Promise<void>;
  onPhaseChange?: (phase: VoicePhase) => void;
  onError?: (err: Error) => void;
}

export const VoiceInputButton = forwardRef<VoiceInputHandle, VoiceInputButtonProps>(
  function VoiceInputButton(
    { workerId, disabled, onTranscript, onSendTranscript, onPhaseChange, onError },
    ref,
  ) {
    const [phase, setPhaseState] = useState<VoicePhase>('idle');
    const [sendingAfterTranscribe, setSendingAfterTranscribe] = useState(false);
    const [elapsedMs, setElapsedMs] = useState(0);
    const [level, setLevel] = useState(0);
    const [dlStatus, setDlStatus] = useState<AsrModelStatus | null>(null);
    const recorderRef = useRef<ActiveVoiceRecording | null>(null);
    const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

    const setPhase = useCallback(
      (next: VoicePhase) => {
        setPhaseState(next);
        onPhaseChange?.(next);
      },
      [onPhaseChange],
    );

    useEffect(() => {
      const desktopAsr = getDesktopBridge()?.asr;
      if (!desktopAsr) return;
      return desktopAsr.onStatusChange((st) => setDlStatus(st));
    }, []);

    const clearTimer = useCallback(() => {
      if (timerRef.current) {
        clearInterval(timerRef.current);
        timerRef.current = null;
      }
    }, []);

    const cancelRecording = useCallback(() => {
      clearTimer();
      const rec = recorderRef.current;
      recorderRef.current = null;
      rec?.cancel();
      setSendingAfterTranscribe(false);
      setPhase('idle');
      setElapsedMs(0);
      setLevel(0);
    }, [clearTimer, setPhase]);

    // Clean up mic on unmount
    useEffect(() => {
      return () => {
        clearTimer();
        recorderRef.current?.cancel();
        recorderRef.current = null;
      };
    }, [clearTimer]);

    // Allow Esc key to cancel recording cleanly
    useEffect(() => {
      if (phase !== 'recording') return;
      const onKey = (ev: KeyboardEvent) => {
        if (ev.key === 'Escape') {
          ev.preventDefault();
          ev.stopPropagation();
          cancelRecording();
        }
      };
      window.addEventListener('keydown', onKey, true);
      return () => window.removeEventListener('keydown', onKey, true);
    }, [phase, cancelRecording]);

    const start = async () => {
      if (disabled || phase !== 'idle') return;
      try {
        void getAsrStatus(workerId)
          .then((st) => setDlStatus(st))
          .catch(() => {});

        const startedAt = Date.now();
        const rec = await startVoiceRecording({
          onLevel: (lv) => setLevel(lv),
        });
        recorderRef.current = rec;
        setElapsedMs(0);
        setPhase('recording');
        timerRef.current = setInterval(() => {
          setElapsedMs(Date.now() - startedAt);
        }, 200);
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        onError?.(e);
      }
    };

    const finishInternal = useCallback(
      async (mode: 'draft' | 'send', steer = false) => {
        const rec = recorderRef.current;
        if (!rec) return;
        recorderRef.current = null;
        clearTimer();
        setSendingAfterTranscribe(mode === 'send');
        setPhase('transcribing');
        setLevel(0);
        try {
          const { wavBase64, durationMs } = await rec.stop();
          if (durationMs < 250) {
            setSendingAfterTranscribe(false);
            setPhase('idle');
            if (mode === 'send' && onSendTranscript) {
              // Even if voice segment was near-empty, let caller send existing draft if non-empty
              await onSendTranscript('', steer);
            }
            return;
          }
          const res = await transcribeVoiceWav(wavBase64, workerId);
          setSendingAfterTranscribe(false);
          setPhase('idle');
          if (mode === 'send' && onSendTranscript) {
            await onSendTranscript(res.text ?? '', steer);
          } else if (res.text) {
            onTranscript(res.text);
          }
        } catch (err) {
          setSendingAfterTranscribe(false);
          setPhase('idle');
          const e = err instanceof Error ? err : new Error(String(err));
          onError?.(e);
        }
      },
      [clearTimer, onError, onSendTranscript, onTranscript, setPhase, workerId],
    );

    useImperativeHandle(
      ref,
      () => ({
        phase,
        finishAndSend: (steer = false) => finishInternal('send', steer),
        finishToDraft: () => finishInternal('draft', false),
        cancel: cancelRecording,
      }),
      [cancelRecording, finishInternal, phase],
    );

    if (phase === 'recording') {
      const barScale = Math.max(0.2, Math.min(1, level));
      return (
        <div
          className="inline-flex h-8 items-center gap-1.5 rounded-full border border-red-500/40 bg-red-500/10 px-2.5 text-xs text-ink"
          role="group"
          aria-label="正在录音"
        >
          <span className="relative flex h-2 w-2">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-red-500 opacity-75" />
            <span className="relative inline-flex h-2 w-2 rounded-full bg-red-500" />
          </span>
          <span className="font-mono text-[11.5px] tabular-nums text-red-600 dark:text-red-400">
            {formatRecordingDuration(elapsedMs)}
          </span>
          <span className="flex h-3 w-4 items-center justify-center gap-[2px]" aria-hidden="true">
            {[0.55, 1, 0.7].map((mul, idx) => (
              <span
                key={idx}
                className="w-[2px] rounded-full bg-red-500 transition-all duration-75"
                style={{ height: `${Math.max(3, Math.round(12 * barScale * mul))}px` }}
              />
            ))}
          </span>
          <button
            type="button"
            onClick={cancelRecording}
            className="grid h-5 w-5 place-items-center rounded-full text-subtle transition-colors hover:bg-hover hover:text-ink"
            title="取消录音（Esc）"
            aria-label="取消录音"
          >
            <Icon name="x" size={13} />
          </button>
          <button
            type="button"
            onClick={() => void finishInternal('draft')}
            className="inline-flex h-5 items-center gap-0.5 rounded-full border border-line bg-elev px-2 text-[11px] font-medium text-ink transition-colors hover:bg-hover"
            title="结束录音并填入输入框（不立即发送）"
            aria-label="转文字"
          >
            <Icon name="check" size={11} />
            <span>转文字</span>
          </button>
          {onSendTranscript && (
            <button
              type="button"
              onClick={() => void finishInternal('send')}
              className="inline-flex h-5 items-center gap-0.5 rounded-full bg-accent px-2 text-[11px] font-medium text-white transition-opacity hover:opacity-90"
              title="结束录音并直接发送消息（也可直接点右侧发送按钮或按 Enter）"
              aria-label="录音直接发送"
            >
              <Icon name="arrowUp" size={11} />
              <span>发送</span>
            </button>
          )}
        </div>
      );
    }

    if (phase === 'transcribing') {
      const downloading = dlStatus && !dlStatus.ready && dlStatus.downloading;
      return (
        <span
          className="inline-flex h-8 items-center gap-1.5 rounded-full border border-line bg-hover/60 px-2.5 text-[11.5px] text-subtle"
          role="status"
        >
          <Spinner />
          <span>
            {downloading
              ? `首次下载 SenseVoice ${dlStatus.progressPct}%…`
              : dlStatus && !dlStatus.ready
                ? '准备本地模型…'
                : sendingAfterTranscribe
                  ? '识别并发送中…'
                  : '识别中…'}
          </span>
        </span>
      );
    }

    return (
      <button
        type="button"
        className="btn-icon h-8 w-8"
        disabled={disabled}
        onClick={() => void start()}
        title="语音输入（录音时点发送或按 Enter 可直接发出）"
        aria-label="语音输入"
      >
        <Icon name="mic" size={16} />
      </button>
    );
  },
);
