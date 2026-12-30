import { useEffect, useRef, useState } from 'react';
import {
  TASK_STATE_LABEL,
  activityLine,
  splitTasks,
  summarizeInlineTasks,
  taskSeconds,
  taskTitle,
  taskTone,
  type TaskTone,
} from '@nopear/core';
import { isActiveTask, sessionKey, type BackgroundTask, type TaskTranscriptRef } from '@nopear/protocol';
import { engine, useEngine } from '../engine';
import { formatDuration } from '../lib/format';
import { reportError } from '../routes/root';
import { Icon } from './Icons';
import { TranscriptDialog } from './TranscriptDialog';

const EMPTY_TASKS: BackgroundTask[] = [];

const DOT_CLS: Record<TaskTone, string> = {
  live: 'animate-pulse bg-emerald-500',
  wait: 'bg-amber-500',
  ok: 'bg-emerald-500/65',
  bad: 'bg-red-500',
  off: 'bg-zinc-400',
};

function stripCodeFence(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('```') && trimmed.endsWith('```')) {
    const firstNl = trimmed.indexOf('\n');
    if (firstNl > 0) {
      return trimmed.slice(firstNl + 1, -3).replace(/``\\`/g, '```');
    }
  }
  return raw;
}

function InlineTaskLogTail({
  workerId,
  sessionId,
  transcript,
  live,
}: {
  workerId: string;
  sessionId: string;
  transcript: TaskTranscriptRef;
  live: boolean;
}) {
  const [text, setText] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const preRef = useRef<HTMLPreElement>(null);
  const stickRef = useRef(true);

  useEffect(() => {
    let mounted = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = () => {
      engine
        .taskTranscript(workerId, sessionId, transcript)
        .then((res) => {
          if (!mounted) return;
          const combined = res.messages
            .flatMap((m) => m.blocks)
            .map((b) => (b.type === 'text' ? stripCodeFence(b.text) : ''))
            .filter(Boolean)
            .join('\n');
          setText(combined);
          setErr(null);
          if (live && (!res.state || isActiveTask({ state: res.state }))) {
            timer = setTimeout(poll, 2000);
          }
        })
        .catch((e: unknown) => {
          if (!mounted) return;
          setErr(e instanceof Error ? e.message : String(e));
        });
    };
    poll();
    return () => {
      mounted = false;
      if (timer) clearTimeout(timer);
    };
  }, [workerId, sessionId, transcript.runId, transcript.step, live]);

  useEffect(() => {
    const el = preRef.current;
    if (el && stickRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [text]);

  return (
    <pre
      ref={preRef}
      data-testid="inline-task-log"
      onScroll={() => {
        const el = preRef.current;
        if (el) stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      }}
      className="mt-2 max-h-40 overflow-auto rounded-lg border border-line bg-zinc-950 px-2.5 py-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-all text-zinc-200"
    >
      {err ? `读取日志失败：${err}` : text === null ? '正在读取输出…' : text.trim() || (live ? '等待输出…' : '（无输出）')}
    </pre>
  );
}

/**
 * Native Claude-Desktop-style inline background tasks strip positioned directly above the Composer.
 * Always visible across single-session Web, macOS multi-pane Workbench (`embedded`), and Chrome Extension
 * whenever background commands or subagents are running, with one-click live log tail and isolated task stop.
 */
export function BackgroundTasksBar({
  workerId,
  sessionId,
  dimmed = false,
}: {
  workerId: string;
  sessionId: string;
  dimmed?: boolean;
}) {
  const key = sessionKey(workerId, sessionId);
  const tasks = useEngine((s) => s.timelines[key]?.tasks ?? EMPTY_TASKS);
  const { active, finished } = splitTasks(tasks);
  const summary = summarizeInlineTasks(tasks);

  const [expanded, setExpanded] = useState(false);
  const [tailIds, setTailIds] = useState<Record<string, boolean>>({});
  const [fullTranscript, setFullTranscript] = useState<{ ref: TaskTranscriptRef; title: string } | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (active.length === 0) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active.length]);

  // Auto-collapse if every task was cleared (e.g. session reset)
  useEffect(() => {
    if (tasks.length === 0 && expanded) setExpanded(false);
  }, [tasks.length, expanded]);

  if (!summary && !expanded) return null;
  if (tasks.length === 0) return null;

  const toggleTail = (taskId: string) => {
    setTailIds((prev) => ({ ...prev, [taskId]: !prev[taskId] }));
  };

  const stopOne = (taskId: string) => {
    engine.stopTask(workerId, sessionId, taskId).catch(reportError);
  };

  const renderTaskRow = (t: BackgroundTask) => {
    const tone = taskTone(t.state);
    const live = isActiveTask(t);
    const title = taskTitle(t);
    const act = activityLine(t.activity);
    const tailOpen = Boolean(tailIds[t.id]);
    return (
      <li key={t.id} data-testid="inline-task-row" data-task-id={t.id} className="px-3 py-2 text-[12px]">
        <div className="flex items-center gap-2">
          <span className={`h-2 w-2 shrink-0 rounded-full ${DOT_CLS[tone]}`} />
          <span className="min-w-0 flex-1 truncate font-medium text-ink" title={t.goal || title}>
            {title}
          </span>
          <span className="shrink-0 rounded bg-hover px-1.5 py-0.2 font-mono text-[10.5px] text-subtle">
            {t.agent}
          </span>
          <span className={`shrink-0 text-[11px] ${t.state === 'failed' ? 'text-red-600 dark:text-red-400' : 'text-subtle'}`}>
            {TASK_STATE_LABEL[t.state]}
          </span>
          <span className="shrink-0 font-mono text-[11px] text-faint">
            {formatDuration(taskSeconds(t, now))}
          </span>
          {t.transcript && (
            <button
              type="button"
              onClick={() => toggleTail(t.id)}
              className="btn-ghost shrink-0 px-1.5 py-0.5 text-[11px]"
            >
              {tailOpen ? '收起日志' : '实时日志'}
            </button>
          )}
          {t.transcript && tailOpen && (
            <button
              type="button"
              onClick={() => setFullTranscript({ ref: t.transcript!, title })}
              className="btn-ghost shrink-0 px-1.5 py-0.5 text-[11px]"
            >
              全屏
            </button>
          )}
          {live && (
            <button
              type="button"
              onClick={() => stopOne(t.id)}
              title="仅停止此后台任务（不影响当前对话）"
              className="btn-ghost shrink-0 px-1.5 py-0.5 text-[11px] text-red-600 hover:bg-red-500/10 dark:text-red-400"
            >
              停止
            </button>
          )}
        </div>
        {act && !tailOpen && (
          <div className="mt-0.5 truncate pl-4 font-mono text-[11px] text-subtle" title={act}>
            {act}
          </div>
        )}
        {t.activity?.output && !tailOpen && (
          <div className="mt-0.5 truncate pl-4 font-mono text-[11px] text-faint" title={t.activity.output}>
            {t.activity.output}
          </div>
        )}
        {t.error && (
          <div className="mt-1 line-clamp-2 break-words pl-4 text-[11px] text-red-600 dark:text-red-400" title={t.error}>
            {t.error}
          </div>
        )}
        {t.transcript && tailOpen && (
          <InlineTaskLogTail
            workerId={workerId}
            sessionId={sessionId}
            transcript={t.transcript}
            live={live}
          />
        )}
      </li>
    );
  };

  return (
    <div
      data-testid="background-tasks-bar"
      className={`chat-column mb-2 overflow-hidden rounded-xl border transition-colors ${
        dimmed
          ? 'border-line/40 bg-transparent shadow-none'
          : 'border-line bg-elev shadow-[0_1px_4px_rgba(31,30,29,0.04)]'
      }`}
    >
      <div
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setExpanded((v) => !v);
          }
        }}
        className="flex cursor-pointer items-center gap-2 px-3 py-1.5 text-[12.5px] select-none hover:bg-hover/60"
      >
        {summary ? (
          <>
            <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-emerald-500" />
            <span className="shrink-0 font-medium text-ink">{summary.headline}</span>
            <span className="text-faint">·</span>
            <span className="min-w-0 truncate text-subtle" title={summary.detail}>
              {summary.detail}
            </span>
            {summary.preview && !expanded && (
              <span className="hidden min-w-0 flex-1 truncate font-mono text-[11px] text-faint md:inline" title={summary.preview}>
                — {summary.preview}
              </span>
            )}
            <span className="ml-auto shrink-0 font-mono text-[11px] text-faint">
              {formatDuration(taskSeconds(summary.primaryTask, now))}
            </span>
            {summary.activeCount === 1 && !expanded && (
              <button
                type="button"
                aria-label="停止后台任务"
                title="仅停止此后台任务（不影响当前对话）"
                onClick={(e) => {
                  e.stopPropagation();
                  stopOne(summary.primaryTask.id);
                }}
                className="btn-ghost shrink-0 px-1.5 py-0.5 text-[11.5px] text-subtle hover:text-red-600 dark:hover:text-red-400"
              >
                停止
              </button>
            )}
          </>
        ) : (
          <>
            <span className="h-2 w-2 shrink-0 rounded-full bg-emerald-500/65" />
            <span className="font-medium text-subtle">后台任务已全部结束（{finished.length}）</span>
            <span className="ml-auto" />
          </>
        )}
        <Icon
          name="chevronRight"
          size={13}
          className={`shrink-0 text-subtle transition-transform ${expanded ? 'rotate-90' : ''}`}
        />
      </div>

      {expanded && (
        <ul className="max-h-64 divide-y divide-line/60 overflow-y-auto border-t border-line/70">
          {active.map(renderTaskRow)}
          {finished.slice(0, 4).map(renderTaskRow)}
        </ul>
      )}

      {fullTranscript && (
        <TranscriptDialog
          workerId={workerId}
          sessionId={sessionId}
          transcript={fullTranscript.ref}
          title={fullTranscript.title}
          onClose={() => setFullTranscript(null)}
        />
      )}
    </div>
  );
}
