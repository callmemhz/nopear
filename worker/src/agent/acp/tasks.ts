// Background task tracking for ACP CLI sessions (Claude Code background shell commands & subagents,
// plus native ACP async_task_* session updates when advertised by the adapter).
import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { ACTIVE_TASK_STATES, type BackgroundTask, type Message, type TaskState } from '@nopear/protocol';
import type { AcpSessionUpdate } from './client';

const ACTIVE: ReadonlySet<string> = new Set<string>(ACTIVE_TASK_STATES);
const MAX_FINISHED = 8;
const MAX_REMEMBERED_CALLS = 200;
const POLL_MS = 2_000;
const TAIL_PREVIEW_BYTES = 4_096;
const TRANSCRIPT_MAX_BYTES = 64 * 1024;
const STALE_HYDRATED_MS = 30 * 60 * 1000;
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g;

const BG_CMD_RE = /Command running in background with ID:\s*([A-Za-z0-9_-]+)\.?\s*Output is being written to:\s*([^\s]+)/i;
const BG_AGENT_ID_RE = /\bagentId:\s*([A-Za-z0-9_-]+)/i;
const BG_OUTPUT_FILE_RE = /(?:output_file|Output is being written to):\s*([^\s]+)/i;
const TASK_NOTIF_BLOCK_RE = /<task-notification>([\s\S]*?)<\/task-notification>/gi;
const TASK_STOPPED_RE = /(?:Successfully stopped task|Killed shell|Stopped background task)[^A-Za-z0-9_-]+([A-Za-z0-9_-]+)/i;

function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, '').replace(/\r/g, '');
}

function cleanPath(raw: string): string {
  return raw.replace(/[.,;:'")\]}>]+$/, '');
}

function clip(s: string | undefined, max: number): string | undefined {
  if (!s) return undefined;
  const t = s.trim();
  if (!t) return undefined;
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function goalFromInput(input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const obj = input as Record<string, unknown>;
  for (const key of ['description', 'command', 'prompt', 'cmd']) {
    if (typeof obj[key] === 'string' && obj[key].trim()) {
      return clip(obj[key], 160);
    }
  }
  return undefined;
}

export interface ParsedBackgroundLaunch {
  id: string;
  agent: string;
  goal: string;
  outputFile?: string;
}

export function parseBackgroundTaskFromToolResult(
  text: string,
  toolName?: string,
  toolInput?: unknown,
): ParsedBackgroundLaunch | null {
  if (!text) return null;
  const cmdMatch = BG_CMD_RE.exec(text);
  if (cmdMatch) {
    const id = cmdMatch[1]!;
    const outputFile = cleanPath(cmdMatch[2]!);
    const goal = goalFromInput(toolInput) || `后台命令 ${id}`;
    return { id, agent: 'bash', goal, outputFile };
  }
  const agentMatch = BG_AGENT_ID_RE.exec(text);
  if (agentMatch) {
    const id = agentMatch[1]!;
    const fileMatch = BG_OUTPUT_FILE_RE.exec(text);
    const outputFile = fileMatch ? cleanPath(fileMatch[1]!) : undefined;
    const goal = goalFromInput(toolInput) || clip(toolName, 80) || `后台子任务 ${id}`;
    return { id, agent: 'subagent', goal, outputFile };
  }
  return null;
}

export interface ParsedTaskCompletion {
  id: string;
  state: TaskState;
  summary?: string;
  outputFile?: string;
}

function mapStatusToTaskState(raw: string | undefined): TaskState {
  switch ((raw ?? '').trim().toLowerCase()) {
    case 'running':
    case 'in_progress':
      return 'running';
    case 'paused':
      return 'paused';
    case 'queued':
    case 'pending':
      return 'queued';
    case 'failed':
    case 'error':
      return 'failed';
    case 'stopped':
    case 'killed':
    case 'cancelled':
    case 'canceled':
      return 'stopped';
    case 'completed':
    case 'complete':
    case 'done':
    case 'success':
      return 'complete';
    default:
      return 'complete';
  }
}

export function parseTaskCompletionsFromText(text: string): ParsedTaskCompletion[] {
  if (!text) return [];
  const results: ParsedTaskCompletion[] = [];
  let m: RegExpExecArray | null;
  TASK_NOTIF_BLOCK_RE.lastIndex = 0;
  while ((m = TASK_NOTIF_BLOCK_RE.exec(text)) !== null) {
    const body = m[1]!;
    const idM = /<task-id>\s*([^<\s]+)\s*<\/task-id>/i.exec(body);
    if (!idM) continue;
    const statusM = /<status>\s*([^<\s]+)\s*<\/status>/i.exec(body);
    const summaryM = /<summary>([\s\S]*?)<\/summary>/i.exec(body);
    const fileM = /<output-file>\s*([^<\s]+)\s*<\/output-file>/i.exec(body);
    results.push({
      id: idM[1]!,
      state: mapStatusToTaskState(statusM?.[1]),
      summary: clip(summaryM?.[1], 300),
      outputFile: fileM ? cleanPath(fileM[1]!) : undefined,
    });
  }
  const stopM = TASK_STOPPED_RE.exec(text);
  if (stopM) {
    results.push({ id: stopM[1]!, state: 'stopped' });
  }
  return results;
}

function readTailPreviewSync(filePath: string): { line?: string; mtimeMs?: number; exists: boolean } {
  let fd: number | null = null;
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return { exists: false };
    if (st.size === 0) return { exists: true, mtimeMs: st.mtimeMs };
    const len = Math.min(st.size, TAIL_PREVIEW_BYTES);
    const buf = Buffer.allocUnsafe(len);
    fd = openSync(filePath, 'r');
    readSync(fd, buf, 0, len, st.size - len);
    const lines = stripAnsi(buf.toString('utf8'))
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    return {
      exists: true,
      mtimeMs: st.mtimeMs,
      line: clip(lines.at(-1), 300),
    };
  } catch {
    return { exists: false };
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export async function readTaskOutputTail(filePath: string, maxBytes = TRANSCRIPT_MAX_BYTES): Promise<{ text: string; truncated: boolean }> {
  const fh = await open(filePath, 'r');
  try {
    const st = await fh.stat();
    if (st.size === 0) return { text: '', truncated: false };
    const truncated = st.size > maxBytes;
    const len = Math.min(st.size, maxBytes);
    const buf = Buffer.allocUnsafe(len);
    await fh.read(buf, 0, len, st.size - len);
    return { text: stripAnsi(buf.toString('utf8')), truncated };
  } finally {
    await fh.close();
  }
}

export function claudeTasksDirs(cwd: string, acpSessionId: string): string[] {
  if (!cwd || !acpSessionId) return [];
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const slug = cwd.replace(/[^A-Za-z0-9]/g, '-');
  const roots = new Set<string>(['/tmp', tmpdir()]);
  return [...roots].map((r) => join(r, `claude-${uid}`, slug, acpSessionId, 'tasks'));
}

export interface AcpTrackedTask {
  id: string;
  agent: string;
  goal: string;
  state: TaskState;
  startedAt: string;
  endedAt?: string;
  outputFile?: string;
  lastOutput?: string;
  lastTool?: string;
  error?: string;
  live: boolean;
}

export class AcpTaskTracker {
  private readonly tasks = new Map<string, AcpTrackedTask>();
  private readonly calls = new Map<string, { name: string; input: unknown }>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private lastJson = '[]';
  private disposed = false;

  constructor(private readonly onChange: (tasks: BackgroundTask[]) => void) {}

  current(): BackgroundTask[] {
    const active: BackgroundTask[] = [];
    const finished: BackgroundTask[] = [];
    for (const t of this.tasks.values()) {
      const bt: BackgroundTask = {
        id: t.id,
        agent: t.agent,
        goal: t.goal,
        state: t.state,
        startedAt: t.startedAt,
        ...(t.endedAt ? { endedAt: t.endedAt } : {}),
        ...(t.error ? { error: t.error } : {}),
        ...(t.lastTool || t.lastOutput
          ? { activity: { ...(t.lastTool ? { tool: t.lastTool } : {}), ...(t.lastOutput ? { output: t.lastOutput } : {}) } }
          : {}),
        ...(t.outputFile ? { transcript: { runId: t.id, step: 0 } } : {}),
      };
      if (ACTIVE.has(bt.state)) active.push(bt);
      else finished.push(bt);
    }
    finished.sort((a, b) => (b.endedAt ?? b.startedAt).localeCompare(a.endedAt ?? a.startedAt));
    return [...active, ...finished.slice(0, MAX_FINISHED)];
  }

  hasActive(): boolean {
    for (const t of this.tasks.values()) {
      if (ACTIVE.has(t.state)) return true;
    }
    return false;
  }

  getTask(taskId: string): AcpTrackedTask | undefined {
    return this.tasks.get(taskId);
  }

  observeToolCall(toolCallId: string, name: string, input: unknown): void {
    if (!toolCallId) return;
    if (this.calls.size >= MAX_REMEMBERED_CALLS) {
      const oldest = this.calls.keys().next().value;
      if (oldest !== undefined) this.calls.delete(oldest);
    }
    this.calls.set(toolCallId, { name, input });
  }

  observeToolResult(toolCallId: string, toolName: string, text: string, ts?: string): void {
    const call = toolCallId ? this.calls.get(toolCallId) : undefined;
    const launch = parseBackgroundTaskFromToolResult(text, toolName || call?.name, call?.input);
    if (launch) {
      const existing = this.tasks.get(launch.id);
      if (existing) {
        if (launch.outputFile && !existing.outputFile) existing.outputFile = launch.outputFile;
        if (!existing.goal || existing.goal === `后台命令 ${launch.id}`) existing.goal = launch.goal;
      } else {
        this.tasks.set(launch.id, {
          id: launch.id,
          agent: launch.agent,
          goal: launch.goal,
          state: 'running',
          startedAt: ts || new Date().toISOString(),
          outputFile: launch.outputFile,
          live: true,
        });
      }
      this.refreshTaskOutput(this.tasks.get(launch.id)!);
      this.syncPolling();
      this.emitIfChanged();
    }
    this.applyCompletions(text, ts);
  }

  observeText(text: string, ts?: string): void {
    this.applyCompletions(text, ts);
  }

  /** Handle native ACP `async_task_*` session updates (when emitted by adapters such as claude-agent-acp). */
  observeAcpUpdate(update: AcpSessionUpdate): boolean {
    const kind = update.sessionUpdate ?? update.type;
    if (kind !== 'async_task_spawned' && kind !== 'async_task_progress' && kind !== 'async_task_state_update') {
      return false;
    }
    const id = typeof update.asyncTaskId === 'string' ? update.asyncTaskId : '';
    if (!id) return true;
    const now = new Date().toISOString();

    if (kind === 'async_task_spawned') {
      const taskType = typeof update.taskType === 'string' && update.taskType ? update.taskType : 'background';
      const goal = clip(typeof update.description === 'string' ? update.description : undefined, 160)
        || clip(typeof update.name === 'string' ? update.name : undefined, 160)
        || `后台任务 ${id}`;
      const outputFile = typeof update.outputFilePath === 'string' && update.outputFilePath ? update.outputFilePath : undefined;
      const existing = this.tasks.get(id);
      if (existing) {
        existing.goal = goal;
        existing.agent = taskType;
        if (outputFile) existing.outputFile = outputFile;
        existing.live = true;
      } else {
        this.tasks.set(id, {
          id,
          agent: taskType,
          goal,
          state: 'running',
          startedAt: now,
          outputFile,
          live: true,
        });
      }
      this.refreshTaskOutput(this.tasks.get(id)!);
      this.syncPolling();
      this.emitIfChanged();
      return true;
    }

    const existing = this.tasks.get(id);
    if (!existing) return true;

    if (kind === 'async_task_progress') {
      if (typeof update.description === 'string' && update.description.trim()) {
        existing.goal = clip(update.description, 160) ?? existing.goal;
      }
      if (typeof update.lastToolName === 'string' && update.lastToolName.trim()) {
        existing.lastTool = clip(update.lastToolName, 60);
      }
      if (typeof update.summary === 'string' && update.summary.trim()) {
        existing.lastOutput = clip(update.summary, 300);
      }
      if (typeof update.outputFilePath === 'string' && update.outputFilePath) {
        existing.outputFile = update.outputFilePath;
      }
      this.emitIfChanged();
      return true;
    }

    // async_task_state_update
    const nextState = mapStatusToTaskState(typeof update.state === 'string' ? update.state : undefined);
    existing.state = nextState;
    if (!ACTIVE.has(nextState) && !existing.endedAt) {
      existing.endedAt = now;
    }
    if (typeof update.summary === 'string' && update.summary.trim()) {
      if (nextState === 'failed') existing.error = clip(update.summary, 600);
      else existing.lastOutput = clip(update.summary, 300);
    }
    if (typeof update.outputFilePath === 'string' && update.outputFilePath) {
      existing.outputFile = update.outputFilePath;
    }
    this.syncPolling();
    this.emitIfChanged();
    return true;
  }

  markStopped(taskId: string): void {
    const t = this.tasks.get(taskId);
    if (!t) return;
    t.state = 'stopped';
    t.endedAt = new Date().toISOString();
    this.syncPolling();
    this.emitIfChanged();
  }

  /** Reconstruct tasks from persisted session messages and optional Claude Code tasks directory. */
  hydrateFromMessages(
    messages: readonly Message[],
    opts?: { runtime?: string; cwd?: string; acpSessionId?: string; nowMs?: number },
  ): void {
    for (const m of messages) {
      for (const b of m.blocks) {
        if (b.type === 'tool_call') {
          this.observeToolCall(b.id, b.name, b.input);
        } else if (b.type === 'tool_result') {
          const call = this.calls.get(b.toolCallId);
          const launch = parseBackgroundTaskFromToolResult(b.text, b.toolName || call?.name, call?.input);
          if (launch && !this.tasks.has(launch.id)) {
            this.tasks.set(launch.id, {
              id: launch.id,
              agent: launch.agent,
              goal: launch.goal,
              state: 'running',
              startedAt: m.ts || new Date().toISOString(),
              outputFile: launch.outputFile,
              live: false,
            });
          }
          this.applyCompletions(b.text, m.ts, true);
        } else if (b.type === 'text') {
          this.applyCompletions(b.text, m.ts, true);
        }
      }
    }

    if (opts?.runtime === 'claude' && opts.cwd && opts.acpSessionId) {
      this.scanClaudeTasksDir(opts.cwd, opts.acpSessionId);
    }

    const nowMs = opts?.nowMs ?? Date.now();
    for (const t of this.tasks.values()) {
      if (t.outputFile) {
        const info = readTailPreviewSync(t.outputFile);
        if (info.line) t.lastOutput = info.line;
        if (!t.live && ACTIVE.has(t.state)) {
          if (!info.exists) {
            t.state = 'complete';
            t.endedAt = t.startedAt;
          } else if (info.mtimeMs !== undefined && nowMs - info.mtimeMs > STALE_HYDRATED_MS) {
            t.state = 'complete';
            t.endedAt = new Date(info.mtimeMs).toISOString();
          }
        }
      } else if (!t.live && ACTIVE.has(t.state)) {
        const startedMs = Date.parse(t.startedAt);
        if (Number.isFinite(startedMs) && nowMs - startedMs > STALE_HYDRATED_MS) {
          t.state = 'complete';
          t.endedAt = t.startedAt;
        }
      }
    }

    this.lastJson = JSON.stringify(this.current());
    this.syncPolling();
  }

  /** Scan Claude Code's `/tmp/claude-<uid>/<slug>/<sessionId>/tasks/*.output` for any undiscovered tasks. */
  scanClaudeTasksDir(cwd: string, acpSessionId: string): void {
    for (const dir of claudeTasksDirs(cwd, acpSessionId)) {
      let entries: string[];
      try {
        entries = readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of entries) {
        if (!name.endsWith('.output')) continue;
        const id = basename(name, '.output');
        if (!id || this.tasks.has(id)) continue;
        const outputFile = join(dir, name);
        try {
          const st = statSync(outputFile);
          if (!st.isFile()) continue;
          const startedAt = new Date(st.birthtimeMs || st.mtimeMs).toISOString();
          this.tasks.set(id, {
            id,
            agent: 'bash',
            goal: `后台任务 ${id}`,
            state: 'running',
            startedAt,
            outputFile,
            live: false,
          });
        } catch {
          // ignore
        }
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private applyCompletions(text: string, ts?: string, silent = false): void {
    const completions = parseTaskCompletionsFromText(text);
    if (completions.length === 0) return;
    let changed = false;
    for (const c of completions) {
      const t = this.tasks.get(c.id);
      if (!t) continue;
      t.state = c.state;
      if (!ACTIVE.has(c.state)) t.endedAt = ts || new Date().toISOString();
      if (c.outputFile && !t.outputFile) t.outputFile = c.outputFile;
      if (c.summary) {
        if (c.state === 'failed') t.error = c.summary;
        else t.lastOutput = c.summary;
      }
      changed = true;
    }
    if (changed && !silent) {
      this.syncPolling();
      this.emitIfChanged();
    }
  }

  private refreshTaskOutput(t: AcpTrackedTask): void {
    if (!t.outputFile) return;
    const info = readTailPreviewSync(t.outputFile);
    if (info.line) t.lastOutput = info.line;
  }

  private syncPolling(): void {
    if (this.disposed) return;
    if (this.hasActive()) {
      if (!this.pollTimer) {
        this.pollTimer = setInterval(() => this.poll(), POLL_MS);
        this.pollTimer.unref?.();
      }
    } else if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private poll(): void {
    if (this.disposed) return;
    for (const t of this.tasks.values()) {
      if (ACTIVE.has(t.state)) {
        this.refreshTaskOutput(t);
      }
    }
    this.emitIfChanged();
    if (!this.hasActive()) this.syncPolling();
  }

  private emitIfChanged(): void {
    if (this.disposed) return;
    const next = this.current();
    const json = JSON.stringify(next);
    if (json === this.lastJson) return;
    this.lastJson = json;
    this.onChange(next);
  }
}
