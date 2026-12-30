// SessionHost — NoPear's self-contained, plugin-driven TypeScript Agent Loop + ACP CLI session router.
// Replaces @earendil-works/pi-coding-agent & pi-subagents with zero black-box dependencies:
// - Native `@nopear/protocol` Message JSONL persistence (plus seamless lazy & batch migration of legacy Pi DAG JSONL)
// - Multi-turn tool execution loop (`read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`, `subagent`, `ask`, `send_file`, `collab/*`)
// - Direct O(1) `steer` & `followUp` queue management by `clientMsgId`
// - `/btw` non-mutating side-question streaming, auto-titling, and context auto-compaction
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { readFile, unlink } from 'node:fs/promises';
import { join, resolve as resolvePath, sep } from 'node:path';
import { DESIGN_CANVAS_SYSTEM_GUIDE } from '@nopear/core/designCanvas';
import { LINKED_SESSIONS_SYSTEM_GUIDE, sanitizeLinkName } from '@nopear/core/linkedSessions';
import {
  AGENT_RUNTIMES,
  BTW_MAX_CHARS,
  DEFAULT_AUTO_COMPACT,
  normalizeAutoCompact,
  PAGE_DEFAULT,
  PAGE_MAX,
  SNAPSHOT_PAGE,
  TOOL_PROGRESS_MAX_CHARS,
  type AccountApiProviderPatch,
  type AccountApiProviderSecret,
  type AgentRuntime,
  type AutoCompactSettings,
  type Block,
  type BtwAnswer,
  type FileBlock,
  type Message,
  type Prompt,
  type QueueDelivery,
  type QueueItem,
  type RpcArgs,
  type RpcResult,
  type Session,
  type SessionEvent,
  type SessionKind,
  type WorkerInfo,
} from '@nopear/protocol';
import type { WorkerConfig } from '../config';
import { OpError } from '../errors';
import { ensurePrivateDir } from '../fsutil';
import { AcpSessionHost } from './acp/host';
import { defaultModelForCli, detectCliRuntimes, isCliRuntime, onDiscoveredModelsChange } from './acp/flavors';
import type { CallToolFn } from './acp/mcp-bridge';
import { ensureAgentDirCredentials } from './agent-dir';
import { createAskTool } from './ask';
import { prepareAttachments } from './attachments';
import type { BlobStore } from './blobs';
import { prepareSessionWorktree } from './git-worktree';
import { normalizeImageBlocks } from './image-normalize';
import { entryToMessage, previewOf, subagentNotice } from './mapping';
import type { MetaStore, SessionMeta } from './meta-store';
import {
  listModels,
  modelKey,
  resolveModel,
  type LlmContentPart,
  type LlmToolSpec,
  type ModelRuntime,
  type RegisteredModel,
} from './models';
import { syncOpenRouterFreeModels } from './openrouter-free';
import { appendOnce, rewriteSystemPrompt } from './persona';
import {
  canRetitle,
  completeAutoTitle,
  createSessionRenameTool,
  SESSION_RENAME_TOOL,
  wantsAutoTitle,
  type TitleSource,
} from './titles';
import { newEpoch, SyncLog, type Uncursored } from './synclog';
import { createEventBus, readRunStatus, subagentRunsDir, TaskTracker, taskState, type EventBus } from './tasks';
import { createBrowserTool, disposeSharedHeadlessBrowser } from './tools/browser';
import { createDesignCanvasTool } from './tools/design';
import { createSendFileTool } from './send-file';
import type { ClientBrowserRelay } from '../client-browser-relay';
import { createCoreCodingTools } from './tools/builtin';
import { SubagentCoordinator } from './tools/subagent';
import type { ImageContent, ToolDefinition } from './tools/types';
import {
  appendNativeTranscript,
  buildLlmMessagesFromTranscript,
  estimateContextTokens,
  estimateMessageTokens,
  isNativeMessageLine,
  loadTranscriptMessages,
  writeNativeTranscript,
} from './transcript';

export const AUTO_TITLE_MAX_TOKENS = 1024;
export const AUTO_TITLE_TRIES = 3;
export const AUTO_TITLE_TIMEOUT_MS = 120_000;

const BTW_MAX_TOKENS = 8192;
const BTW_TIMEOUT_MS = 10 * 60_000;
const BTW_FLUSH_MS = 300;
const BTW_MAX_CONCURRENT = 3;
const TRANSCRIPT_PAGE = 200;
const TRANSCRIPT_MAX = 1000;
const TAGGED_TIMEOUT_MS = 5000;
const MAX_TOOL_TURNS = 64;

export function btwPrompt(question: string): string {
  return (
    '<system-reminder>The user is asking a quick side question (/btw) while the main task continues separately. ' +
    'Answer it directly and concisely from what is already in this conversation. Do not call any tools: they will not run. ' +
    'This exchange is not saved to the conversation.</system-reminder>\n\n' +
    question
  );
}

export interface TurnEndOutcome {
  aborted: boolean;
  hadToolCalls: boolean;
  lastAssistantText?: string;
}

export function summarizeTurnMessages(messages: readonly Message[], startIdx: number): {
  hadToolCalls: boolean;
  lastAssistantText?: string;
} {
  let hadToolCalls = false;
  let lastAssistantText: string | undefined;
  for (let i = Math.max(0, startIdx); i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role === 'tool') hadToolCalls = true;
    for (const b of m.blocks) {
      if (b.type === 'tool_call' || b.type === 'tool_result') {
        hadToolCalls = true;
      }
    }
    if (m.role === 'assistant') {
      const txt = m.blocks
        .filter((b): b is Extract<Block, { type: 'text' }> => b.type === 'text')
        .map((b) => b.text.trim())
        .filter(Boolean)
        .join('\n')
        .trim();
      if (txt) lastAssistantText = txt;
    }
  }
  return { hadToolCalls, lastAssistantText };
}

export interface HostDeps {
  config: WorkerConfig;
  meta: MetaStore;
  blobs: BlobStore;
  models: ModelRuntime;
  workerId: string;
  extraTools?: (meta: SessionMeta) => ToolDefinition[];
  /** Optional async warm-up before `systemPromptAppend` reads cached memories on cold session boot. */
  prepareSessionContext?: (meta: SessionMeta) => Promise<void>;
  systemPromptAppend?: (meta: SessionMeta) => string | undefined;
  /** Optional dynamic per-turn prefix (e.g. `<linked-sessions-reminder>` + `<project-activity-reminder>`) prepended to outbound prompts without persisting in transcript. */
  turnContextPrefix?: (meta: SessionMeta) => Promise<string | undefined>;
  /** Optional deterministic turn lifecycle hooks for cross-session Git/activity tracking. */
  onTurnStart?: (meta: SessionMeta) => void;
  onTurnEnd?: (meta: SessionMeta, outcome: TurnEndOutcome) => Promise<void> | void;
  /** Optional tool allowlist for a session; undefined = all built-in + custom tools. */
  toolsFor?: (meta: SessionMeta) => string[] | undefined;
  /** Async subagent run state dir (tests); default = subagentRunsDir(). */
  subagentRunsDir?: string;
  /** Auto-tag cwd → projectId on create(). */
  autoProject?: (cwd: string) => string | undefined;
  /** Awaited (with timeout) whenever a session gets a project tag. */
  onTagged?: (projectId: string) => Promise<void>;
  taggedTimeoutMs?: number;
  /** Collaboration tool executor forwarded to ACP child sessions via LocalMcpBridge. */
  callTool?: CallToolFn;
  /** Shared persistent-profile Chromium CDP port provider (powers remote Web `端口 → 内置浏览器` human takeover). */
  ensureSharedCdpPort?: () => Promise<number>;
  /** End-to-end encrypted relay driving the user's connected Desktop Client `BrowserPane` directly. */
  clientBrowser?: ClientBrowserRelay;
}

interface PendingAsk {
  prompt: Prompt;
  answer(v: { answers: Record<string, string>; note?: string }): void;
  cancel(): void;
}

interface QueuedNativeSend {
  id: string; // clientMsgId
  text: string; // raw client text
  note: string; // attachment paths suffix appended by prepareAttachments
  fullText: string; // text + note
  images: ImageContent[];
  imageBlocks: Array<Extract<Block, { type: 'image' }>>;
  delivery: QueueDelivery;
  attachments: number;
  createdAt: string;
}

interface Live {
  meta: SessionMeta;
  messages: Message[];
  /** Messages published onto `log` up to `log.current()` — used by `snapshot()` for exact cursor consistency. */
  pubMessages: Message[];
  wasPiFormatOnDisk: boolean;
  model: RegisteredModel;
  tools: ToolDefinition[];
  bus: EventBus;
  tracker: TaskTracker;
  subagents: SubagentCoordinator;
  watchers: Set<(e: SessionEvent) => void>;
  enders: Set<(err: Error) => void>;
  asks: Map<string, PendingAsk>;
  queue: QueuedNativeSend[];
  seenClientMsgIds: Set<string>;
  liveMsg: Message | null;
  pubMsg: Message | null;
  liveSeq: number;
  log: SyncLog;
  running: boolean;
  pendingNoticeTurn: boolean;
  turnAbort: AbortController | null;
  lastError: string | undefined;
  titleTries: number;
  titleBusy: boolean;
  btw: Set<string>;
  chain: Promise<void>;
  idleWaiters: Array<() => void>;
  progressAt: Map<string, number>;
  idleTimer: ReturnType<typeof setTimeout> | null;
  lastUse: number;
  disposed: boolean;
  /** Inspection shim exposing `{ agent: { state: { systemPrompt, tools } } }`. */
  readonly session: {
    readonly agent: {
      readonly state: {
        readonly systemPrompt: string;
        readonly tools: LlmToolSpec[];
      };
    };
  };
}

const nowIso = () => new Date().toISOString();

function genMsgId(existing: readonly Message[]): string {
  const used = new Set(existing.map((m) => m.id));
  for (let i = 0; i < 64; i++) {
    const id = randomBytes(4).toString('hex');
    if (!used.has(id)) return id;
  }
  return randomBytes(6).toString('hex');
}

function previewOfBranch(msgs: readonly Message[]): string {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]!;
    if (m.role === 'tool') continue;
    const p = previewOf(m);
    if (p) return p;
  }
  return '';
}

function fileBlockOfDetails(details: unknown): FileBlock | null {
  const d = details as { nopearFile?: Record<string, unknown>; fleetFile?: Record<string, unknown> } | undefined;
  const f = d?.nopearFile ?? d?.fleetFile;
  if (!f || typeof f !== 'object') return null;
  const { name, mediaType, size, blob, title, note, path } = f;
  if (
    typeof name !== 'string' ||
    typeof mediaType !== 'string' ||
    typeof size !== 'number' ||
    typeof blob !== 'string' ||
    !/^[0-9a-f]{64}$/.test(blob)
  ) {
    return null;
  }
  const b: FileBlock = { type: 'file', name, mediaType, size, blob };
  if (typeof title === 'string' && title) b.title = title;
  if (typeof note === 'string' && note) b.note = note;
  if (typeof path === 'string' && path) b.path = path;
  return b;
}

function readOptionalFile(path: string): string {
  try {
    if (existsSync(path)) return readFileSync(path, 'utf8').trim();
  } catch {
    // ignore unreadable optional context file
  }
  return '';
}

export class SessionHost {
  private readonly live = new Map<string, Live>();
  private readonly loading = new Map<string, Promise<Live>>();
  private readonly listeners = new Set<(s: Session, removed?: boolean) => void>();
  private readonly workerInfoListeners = new Set<() => void>();
  private readonly offDiscoveredModels: () => void;
  private readonly cli: AcpSessionHost;
  private closed = false;
  private autoCompact: AutoCompactSettings | null = null;

  constructor(private readonly deps: HostDeps) {
    this.offDiscoveredModels = onDiscoveredModelsChange(() => {
      if (!this.closed) this.notifyWorkerInfoChange();
    });
    this.cli = new AcpSessionHost({
      config: deps.config,
      meta: deps.meta,
      blobs: deps.blobs,
      models: deps.models,
      workerId: deps.workerId,
      notify: (id) => this.notify(id),
      autoProject: deps.autoProject,
      onTagged: deps.onTagged ? (pid) => this.tagged(pid) : undefined,
      prepareSessionContext: deps.prepareSessionContext,
      systemPromptAppend: deps.systemPromptAppend,
      turnContextPrefix: deps.turnContextPrefix,
      onTurnStart: deps.onTurnStart,
      onTurnEnd: deps.onTurnEnd,
      callTool: deps.callTool,
      sessionTools: (sessionId) => {
        const sMeta = sessionId ? deps.meta.get(sessionId) : undefined;
        return [
          createBrowserTool({
            nopearHome: deps.config.home,
            ensureSharedCdpPort: deps.ensureSharedCdpPort,
            clientBrowser: deps.clientBrowser,
            workerId: deps.workerId,
            sessionId,
          }),
          createSendFileTool({
            cwd: sMeta?.cwd || deps.config.defaultCwd,
            blobs: deps.blobs,
          }),
          createDesignCanvasTool({
            nopearHome: deps.config.home,
            sessionId,
          }),
        ];
      },
    });
  }

  private get cfg(): WorkerConfig {
    return this.deps.config;
  }

  setAutoCompact(v: AutoCompactSettings | undefined): void {
    this.autoCompact = v ? normalizeAutoCompact(v) : null;
  }

  async init(): Promise<void> {
    for (const d of [this.cfg.home, this.cfg.agentDir, this.cfg.sessionsDir, this.cfg.blobsDir]) {
      ensurePrivateDir(d);
    }
    ensureAgentDirCredentials(this.cfg);
  }

  // ---------------- Queries ----------------

  list(args: RpcArgs<'sessions.list'>): Session[] {
    const kinds = new Set<SessionKind>(args.kinds ?? ['chat']);
    return this.deps.meta
      .list()
      .filter((m) => kinds.has(m.kind) && (args.archived === undefined || m.archived === args.archived))
      .map((m) => this.toSession(m))
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.lastActivityAt.localeCompare(a.lastActivityAt));
  }

  get(id: string): Session {
    return this.toSession(this.metaOf(id));
  }

  async page(args: RpcArgs<'messages.page'>): Promise<RpcResult<'messages.page'>> {
    if (this.cli.isCliSession(this.metaOf(args.sessionId))) return this.cli.page(args);
    const live = await this.ensureLive(args.sessionId);
    const all = live.messages;
    const limit = Math.min(Math.max(1, args.limit ?? PAGE_DEFAULT), PAGE_MAX);
    let end = all.length;
    if (args.before) {
      const i = all.findIndex((m) => m.id === args.before);
      if (i < 0) throw new OpError('not_found', `message ${args.before} not on the active path`);
      end = i;
    }
    const start = Math.max(0, end - limit);
    return { messages: all.slice(start, end), hasMore: start > 0 };
  }

  async syncOpenRouterModels(): Promise<{ count: number; models: import('@nopear/protocol').ModelInfo[] }> {
    const { count } = await syncOpenRouterFreeModels({ modelsPath: this.cfg.piModelsPath });
    await this.deps.models.refresh();
    this.notifyWorkerInfoChange();
    const models = await listModels(this.deps.models);
    return { count, models };
  }

  async setAccountProviders(providers: AccountApiProviderSecret[] | undefined): Promise<void> {
    await this.deps.models.setAccountProviders(providers);
    this.notifyWorkerInfoChange();
  }

  getProviders(): RpcResult<'models.getProviders'> {
    return {
      accountProviders: this.deps.models.getAccountProvidersView(),
      localCandidates: this.deps.models.getLocalCandidatesView(),
    };
  }

  async putProviders(args: {
    patches: AccountApiProviderPatch[];
    importLocalIds?: string[];
  }): Promise<RpcResult<'models.putProviders'>> {
    if (!Array.isArray(args?.patches)) throw new OpError('bad_request', 'patches must be an array');
    let out;
    try {
      out = await this.deps.models.patchAccountProviders(args.patches, args.importLocalIds);
    } catch (err) {
      throw new OpError('bad_request', err instanceof Error ? err.message : String(err));
    }
    this.notifyWorkerInfoChange();
    return out;
  }

  async probeChannel(args: { baseUrl: string; apiKey?: string; providerId?: string }): Promise<{ models: string[] }> {
    try {
      const models = await this.deps.models.probeChannelModels(args);
      return { models };
    } catch (err) {
      throw new OpError('bad_request', err instanceof Error ? err.message : String(err));
    }
  }

  onWorkerInfoChange(listener: () => void): () => void {
    this.workerInfoListeners.add(listener);
    return () => {
      this.workerInfoListeners.delete(listener);
    };
  }

  private notifyWorkerInfoChange(): void {
    for (const cb of this.workerInfoListeners) cb();
  }

  async workerInfo(): Promise<WorkerInfo> {
    let defaultModel = this.cfg.defaultModel;
    try {
      defaultModel = modelKey(this.pickModel(undefined));
    } catch {
      /* keep raw setting when no model is configured yet */
    }
    const builtinModels = await listModels(this.deps.models);
    const runtimes = [
      { id: 'pi' as AgentRuntime, name: 'NoPear (API)', available: builtinModels.length > 0, defaultModel, models: builtinModels },
      ...detectCliRuntimes(this.cfg),
    ];
    return {
      workerId: this.deps.workerId,
      label: this.cfg.label,
      version: this.cfg.version,
      defaultCwd: this.cfg.defaultCwd,
      defaultModel,
      defaultThinking: this.cfg.defaultThinking,
      models: builtinModels,
      runtimes,
    };
  }

  lastError(id: string): string | undefined {
    const m = this.deps.meta.get(id);
    if (m && this.cli.isCliSession(m)) return this.cli.lastError(id);
    return this.live.get(id)?.lastError;
  }

  async activeTools(id: string): Promise<string[]> {
    const live = await this.ensureLive(id);
    return live.tools.map((t) => t.name);
  }

  async costUsd(id: string): Promise<number> {
    const live = await this.ensureLive(id);
    let total = 0;
    for (const m of live.messages) {
      if (m.role === 'assistant' && m.usage?.costUsd) total += m.usage.costUsd;
    }
    return total;
  }

  onSessionChange(listener: (s: Session, removed?: boolean) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // ---------------- Lifecycle Commands ----------------

  async create(
    args: RpcArgs<'sessions.create'>,
    opts: { projectId?: string; cwd?: string; title?: string; autoStart?: boolean } = {},
  ): Promise<Session> {
    const argTag: unknown = args.projectId;
    if (argTag !== undefined && (typeof argTag !== 'string' || !argTag)) {
      throw new OpError('bad_request', 'projectId must be a non-empty string');
    }
    const runtime = args.runtime ?? 'pi';
    if (!AGENT_RUNTIMES.includes(runtime)) {
      throw new OpError('bad_request', `unknown runtime ${String(runtime)}`);
    }
    if (isCliRuntime(runtime)) {
      const meta = await this.cli.create({ ...args, runtime }, opts);
      return this.get(meta.id);
    }

    const model = this.pickModel(args.model);
    const baseCwd = opts.cwd ?? args.cwd ?? this.cfg.defaultCwd;
    mkdirSync(baseCwd, { recursive: true });
    const cleanLinkName = sanitizeLinkName(args.linkName);
    let cwd = baseCwd;
    let gitBranch: string | undefined;
    if (args.useWorktree) {
      const wt = await prepareSessionWorktree({
        baseCwd,
        nopearHome: this.cfg.home,
        branchName: args.branchName,
        linkName: cleanLinkName,
        sourceBranch: args.sourceBranch,
      });
      cwd = wt.cwd;
      gitBranch = wt.gitBranch;
    }
    const id = randomUUID();
    const sessionFile = join(this.cfg.sessionsDir, `${id}.jsonl`);
    const now = nowIso();
    const text = args.text ?? '';
    const meta: SessionMeta = {
      id,
      kind: 'chat',
      title: opts.title ?? args.title ?? (text.trim().slice(0, 40) || '新会话'),
      cwd,
      sessionFile,
      createdAt: now,
      lastActivityAt: now,
      preview: '',
      pinned: false,
      starred: false,
      archived: false,
      model: modelKey(model),
      thinking: args.thinking ?? this.cfg.defaultThinking,
      titleSource: opts.title !== undefined || args.title !== undefined ? 'user' : 'prompt',
    };
    const projectId = opts.projectId ?? args.projectId ?? this.deps.autoProject?.(baseCwd);
    if (projectId) meta.projectId = projectId;
    if (args.parentSessionId) meta.parentSessionId = args.parentSessionId;
    if (args.parentWorkerId) meta.parentWorkerId = args.parentWorkerId;
    if (cleanLinkName) meta.linkName = cleanLinkName;
    if (gitBranch) meta.gitBranch = gitBranch;
    if (args.isDot) meta.isDot = true;
    await this.deps.meta.put(meta);
    await this.ensureLive(meta.id);
    this.notify(meta.id);
    if (projectId) await this.tagged(projectId);
    if (opts.autoStart !== false && (text.trim() || args.attachments?.length)) {
      await this.send({ sessionId: meta.id, text, clientMsgId: args.clientMsgId, attachments: args.attachments });
    }
    return this.get(meta.id);
  }

  async update(args: RpcArgs<'sessions.update'>): Promise<Session> {
    const cur = this.metaOf(args.sessionId);

    // Seamless switch from CLI runtime -> Built-in TS engine ('pi')
    if (this.cli.isCliSession(cur)) {
      if (args.runtime === 'pi') {
        if (this.cli.statusOf(cur.id) === 'running') {
          throw new OpError('conflict', '运行中无法切换引擎，请先中断或等待本轮结束');
        }
        const nextModel = args.model ? this.pickModel(args.model) : this.pickModel(undefined);
        await this.deps.meta.patch(cur.id, {
          runtime: 'pi',
          model: modelKey(nextModel),
          ...(args.thinking ? { thinking: args.thinking } : {}),
        });
        this.notify(cur.id);
        return this.get(cur.id);
      }
      await this.cli.update(args);
      return this.get(cur.id);
    }

    // Seamless switch from Built-in TS engine ('pi') -> CLI runtime
    if (args.runtime !== undefined && isCliRuntime(args.runtime)) {
      const live = this.live.get(cur.id);
      if (live?.running) {
        throw new OpError('conflict', '运行中无法切换引擎，请先中断或等待本轮结束');
      }
      if (live) {
        if (live.wasPiFormatOnDisk) {
          await writeNativeTranscript(cur.sessionFile, live.messages);
          live.wasPiFormatOnDisk = false;
        }
        await this.disposeLive(live);
      } else if (cur.sessionFile && existsSync(cur.sessionFile)) {
        const loaded = await loadTranscriptMessages({
          sessionId: cur.id,
          sessionFile: cur.sessionFile,
          leafId: cur.leafId,
          blobs: this.deps.blobs,
        });
        if (loaded.wasPiFormat) {
          await writeNativeTranscript(cur.sessionFile, loaded.messages);
        }
      }
      const nextModel = args.model ?? defaultModelForCli(args.runtime, this.cfg);
      await this.deps.meta.patch(cur.id, { runtime: args.runtime, model: nextModel }, ['leafId']);
      await this.cli.update({ ...args, runtime: args.runtime, model: nextModel });
      return this.get(cur.id);
    }

    const patch: Partial<SessionMeta> = {};
    let resolvedModel: RegisteredModel | undefined;
    if (args.model !== undefined) {
      resolvedModel = resolveModel(this.deps.models, args.model);
      if (!resolvedModel) throw new OpError('bad_request', `unknown model ${args.model}`);
      patch.model = args.model;
    }
    for (const k of ['title', 'pinned', 'starred', 'archived', 'isDot', 'thinking'] as const) {
      if (args[k] !== undefined) (patch as Record<string, unknown>)[k] = args[k];
    }
    if (args.title !== undefined) patch.titleSource = 'user';
    const unsetKeys: Array<keyof SessionMeta> = [];
    const tag = args.projectId;
    if (tag !== undefined && tag !== null && (typeof tag !== 'string' || !tag)) {
      throw new OpError('bad_request', 'projectId must be a non-empty string or null');
    }
    if (tag) patch.projectId = tag;
    else if (tag === null) unsetKeys.push('projectId');

    if (args.linkName !== undefined) {
      const clean = args.linkName === null ? undefined : sanitizeLinkName(args.linkName);
      if (clean) patch.linkName = clean;
      else unsetKeys.push('linkName');
    }
    if (args.recap !== undefined) {
      const clean = typeof args.recap === 'string' ? args.recap.trim().slice(0, 400) : '';
      if (clean) patch.recap = clean;
      else unsetKeys.push('recap');
    }
    if (args.gitBranch !== undefined) {
      const clean = typeof args.gitBranch === 'string' ? args.gitBranch.trim().slice(0, 120) : '';
      if (clean) patch.gitBranch = clean;
      else unsetKeys.push('gitBranch');
    }

    await this.deps.meta.patch(cur.id, patch, unsetKeys);
    if (tag) await this.tagged(tag);

    const live = this.live.get(cur.id);
    if (live) {
      live.meta = this.metaOf(cur.id);
      if (resolvedModel) live.model = resolvedModel;
    }
    this.sessionChanged(cur.id);
    return this.get(cur.id);
  }

  async delete(id: string): Promise<void> {
    const s = this.get(id);
    const meta = this.metaOf(id);
    if (this.cli.isCliSession(meta)) {
      await this.cli.delete(id);
      await this.deps.meta.delete(id);
      for (const l of this.listeners) l(s, true);
      return;
    }
    const live = this.live.get(id);
    if (live) {
      for (const end of [...live.enders]) end(new OpError('not_found', `session ${id} was deleted`));
      await this.disposeLive(live);
    }
    if (meta.sessionFile && existsSync(meta.sessionFile)) {
      await unlink(meta.sessionFile).catch(() => {});
    }
    await this.deps.meta.delete(id);
    for (const l of this.listeners) l(s, true);
  }

  // ---------------- Messaging, Queue & Steering ----------------

  async send(args: RpcArgs<'messages.send'>): Promise<RpcResult<'messages.send'>> {
    if (this.cli.isCliSession(this.metaOf(args.sessionId))) return this.cli.send(args);
    const live = await this.ensureLive(args.sessionId);
    if (live.disposed) return this.send(args);

    const cid = args.clientMsgId;
    if (
      live.seenClientMsgIds.has(cid) ||
      live.queue.some((q) => q.id === cid) ||
      live.messages.some((m) => m.clientMsgId === cid)
    ) {
      return { queued: live.running };
    }

    const rawText = args.text ?? '';
    const { text: fullText, images } = await prepareAttachments(live.meta.cwd, rawText, args.attachments);
    if (!fullText.trim() && images.length === 0) {
      throw new OpError('bad_request', 'empty message');
    }

    const imageBlocks: Array<Extract<Block, { type: 'image' }>> = [];
    for (const img of images) {
      const hash = await this.deps.blobs.put(Buffer.from(img.data, 'base64'), img.mimeType);
      imageBlocks.push({ type: 'image', mediaType: img.mimeType, blob: hash });
    }

    const note = fullText.startsWith(rawText) ? fullText.slice(rawText.length) : '';
    const delivery: QueueDelivery = args.delivery ?? 'followUp';
    const item: QueuedNativeSend = {
      id: cid,
      text: rawText,
      note,
      fullText,
      images,
      imageBlocks,
      delivery,
      attachments: args.attachments?.length ?? 0,
      createdAt: nowIso(),
    };

    live.seenClientMsgIds.add(cid);
    await this.deps.meta.patch(live.meta.id, { lastActivityAt: nowIso() });
    live.meta = this.metaOf(live.meta.id);

    if (live.running) {
      live.queue.push(item);
      this.queueChanged(live);
      return { queued: true };
    }

    live.running = true;
    live.lastError = undefined;
    this.sessionChanged(live.meta.id);
    void this.runAgentLoop(live, item);
    return { queued: false };
  }

  async queueRemove(args: RpcArgs<'messages.queue.remove'>): Promise<void> {
    if (this.cli.isCliSession(this.metaOf(args.sessionId))) return this.cli.queueRemove(args);
    const live = this.live.get(args.sessionId);
    if (!live) {
      this.metaOf(args.sessionId);
      throw new OpError('not_found', `message ${args.id} is not queued`);
    }
    const idx = live.queue.findIndex((q) => q.id === args.id);
    if (idx < 0) throw new OpError('not_found', `message ${args.id} is not queued`);
    live.queue.splice(idx, 1);
    live.seenClientMsgIds.delete(args.id);
    this.queueChanged(live);
  }

  async queueUpdate(args: RpcArgs<'messages.queue.update'>): Promise<void> {
    if (args.text !== undefined && typeof args.text !== 'string') {
      throw new OpError('bad_request', 'text must be a string');
    }
    if (args.delivery !== undefined && args.delivery !== 'steer' && args.delivery !== 'followUp') {
      throw new OpError('bad_request', 'delivery must be steer|followUp');
    }
    if (this.cli.isCliSession(this.metaOf(args.sessionId))) return this.cli.queueUpdate(args);
    const live = this.live.get(args.sessionId);
    if (!live) {
      this.metaOf(args.sessionId);
      throw new OpError('not_found', `message ${args.id} is not queued`);
    }
    const entry = live.queue.find((q) => q.id === args.id);
    if (!entry) throw new OpError('not_found', `message ${args.id} is not queued`);

    const textChanged = args.text !== undefined && args.text !== entry.text;
    const moved = args.delivery !== undefined && args.delivery !== entry.delivery;
    if (!textChanged && !moved) return;

    if (textChanged) {
      const text = args.text!;
      const paths = entry.note.replace(/^\n\n/, '');
      const fullText = paths ? `${text}${text ? '\n\n' : ''}${paths}` : text;
      if (!fullText.trim() && entry.imageBlocks.length === 0) {
        throw new OpError('bad_request', 'empty message');
      }
      entry.text = text;
      entry.note = fullText.slice(text.length);
      entry.fullText = fullText;
    }
    if (moved) {
      entry.delivery = args.delivery!;
      live.queue = [...live.queue.filter((q) => q !== entry), entry];
    }
    this.queueChanged(live);
  }

  private queueItems(live: Live): QueueItem[] {
    const ordered = [
      ...live.queue.filter((q) => q.delivery === 'steer'),
      ...live.queue.filter((q) => q.delivery === 'followUp'),
    ];
    return ordered.map((q) => ({
      id: q.id,
      text: q.text,
      delivery: q.delivery,
      attachments: q.attachments,
      createdAt: q.createdAt,
    }));
  }

  private popNextQueued(live: Live, onlySteer = false): QueuedNativeSend | undefined {
    const steerIdx = live.queue.findIndex((q) => q.delivery === 'steer');
    if (steerIdx >= 0) {
      const [item] = live.queue.splice(steerIdx, 1);
      this.queueChanged(live);
      return item;
    }
    if (onlySteer) return undefined;
    const followIdx = live.queue.findIndex((q) => q.delivery === 'followUp');
    if (followIdx >= 0) {
      const [item] = live.queue.splice(followIdx, 1);
      this.queueChanged(live);
      return item;
    }
    return undefined;
  }

  private queueChanged(live: Live): void {
    this.enqueue(live, async () => ({ type: 'queue', items: this.queueItems(live) }), 'queue');
  }

  // ---------------- Core Built-in Agent Loop ----------------

  private async persistAndPublishMessage(live: Live, msg: Message, replaces?: string): Promise<void> {
    live.messages.push(msg);
    const shouldMigrate = live.wasPiFormatOnDisk;
    if (shouldMigrate) {
      live.wasPiFormatOnDisk = false;
    }
    await appendNativeTranscript(
      live.meta.sessionFile,
      msg,
      shouldMigrate ? live.messages : undefined,
    );

    const id = live.meta.id;
    this.enqueue(
      live,
      async () => {
        if (msg.role === 'assistant' && (!replaces || live.pubMsg?.id === replaces)) {
          live.pubMsg = null;
        }
        live.pubMessages.push(msg);
        const p = msg.role !== 'tool' ? previewOf(msg) : '';
        const patch: Partial<SessionMeta> = msg.role === 'user' ? { lastActivityAt: msg.ts } : {};
        if (p) patch.preview = p;
        const unset: Array<keyof SessionMeta> = shouldMigrate && live.meta.leafId !== undefined ? ['leafId'] : [];
        if (Object.keys(patch).length > 0 || unset.length > 0) {
          await this.deps.meta.patch(id, patch, unset);
          live.meta = this.metaOf(id);
        }
        if (msg.role === 'user') this.notify(id);
        return replaces ? { type: 'message.upsert', message: msg, replaces } : { type: 'message.upsert', message: msg };
      },
      `message.upsert(${msg.role})`,
    );
  }

  private async persistUserItem(live: Live, item: QueuedNativeSend): Promise<void> {
    const blocks: Block[] = [];
    if (item.fullText) blocks.push({ type: 'text', text: item.fullText });
    blocks.push(...item.imageBlocks);
    const userMsg: Message = {
      id: genMsgId(live.messages),
      sessionId: live.meta.id,
      role: 'user',
      blocks,
      ts: nowIso(),
      status: 'complete',
      clientMsgId: item.id,
    };
    await this.persistAndPublishMessage(live, userMsg);
  }

  private async runAgentLoop(live: Live, initialItem?: QueuedNativeSend): Promise<void> {
    let nextItem: QueuedNativeSend | undefined = initialItem;

    try {
      while (!live.disposed) {
        if (!nextItem && !live.pendingNoticeTurn) break;
        const ac = new AbortController();
        live.turnAbort = ac;
        live.lastError = undefined;
        live.pendingNoticeTurn = false;

        const msgStartIdx = live.messages.length;
        try {
          this.deps.onTurnStart?.(live.meta);
        } catch {
          // ignore hook error
        }
        await this.deps.prepareSessionContext?.(live.meta).catch(() => {});

        if (nextItem) {
          await this.persistUserItem(live, nextItem);
        }
        await this.executeModelTurnSequence(live, ac);

        const turnSummary = summarizeTurnMessages(live.messages, msgStartIdx);
        void Promise.resolve(
          this.deps.onTurnEnd?.(live.meta, {
            aborted: ac.signal.aborted,
            hadToolCalls: turnSummary.hadToolCalls,
            lastAssistantText: turnSummary.lastAssistantText,
          }),
        ).catch(() => {});

        live.turnAbort = null;
        if (ac.signal.aborted) {
          // Explicit interrupt stops the active turn; remaining queued messages stay queued unless cleared
          break;
        }
        nextItem = this.popNextQueued(live, false);
      }
    } catch (err) {
      live.lastError = err instanceof Error ? err.message : String(err);
    } finally {
      live.turnAbort = null;
      await this.maybeAutoCompact(live).catch(() => {});
      this.finishRun(live);
    }
  }

  private async executeModelTurnSequence(live: Live, ac: AbortController): Promise<void> {
    const toolByName = new Map(live.tools.map((t) => [t.name, t]));
    const turnPrefix = (await this.deps.turnContextPrefix?.(live.meta).catch(() => undefined))?.trim() ?? '';

    for (let step = 0; step < MAX_TOOL_TURNS; step++) {
      if (ac.signal.aborted || live.disposed) return;

      // Re-resolve model against latest ModelRuntime so keys added in Settings take effect immediately on open sessions
      const refreshedModel = resolveModel(this.deps.models, live.meta.model || modelKey(live.model));
      if (refreshedModel) live.model = refreshedModel;
      const model = live.model;
      const systemPrompt = this.buildSystemPrompt(live.meta, live.tools);
      const llmTools = this.toLlmTools(live.tools);
      const history = await buildLlmMessagesFromTranscript(live.messages, this.deps.blobs);
      if (turnPrefix) {
        for (let hi = history.length - 1; hi >= 0; hi--) {
          const hm = history[hi]!;
          if (hm.role === 'user') {
            if (typeof hm.content === 'string') {
              hm.content = hm.content ? `${turnPrefix}\n\n${hm.content}` : turnPrefix;
            } else {
              const parts = [...hm.content];
              const firstTextIdx = parts.findIndex((p) => p.type === 'text');
              if (firstTextIdx >= 0) {
                const tp = parts[firstTextIdx] as { type: 'text'; text: string };
                parts[firstTextIdx] = { type: 'text', text: `${turnPrefix}\n\n${tp.text}` };
              } else {
                parts.unshift({ type: 'text', text: turnPrefix });
              }
              hm.content = parts;
            }
            break;
          }
        }
      }
      const level = live.meta.thinking;

      const liveId = `live:${++live.liveSeq}`;
      live.liveMsg = {
        id: liveId,
        sessionId: live.meta.id,
        role: 'assistant',
        blocks: [],
        ts: nowIso(),
        status: 'streaming',
      };
      const initialSnap = structuredClone(live.liveMsg);
      this.enqueue(
        live,
        async () => {
          live.pubMsg = structuredClone(initialSnap);
          return { type: 'message.upsert', message: initialSnap };
        },
        'message.upsert(live)',
      );

      let streamErr: { reason: 'error' | 'aborted'; message: string } | null = null;
      let finalUsage: Message['usage'] | undefined;
      const toolCalls: Array<Extract<LlmContentPart, { type: 'toolCall' }>> = [];

      const stream = this.deps.models.streamSimple(
        model,
        { systemPrompt, messages: history, tools: llmTools },
        {
          ...(model.reasoning && level && level !== 'off' ? { reasoning: level } : {}),
          sessionId: live.meta.id,
          signal: ac.signal,
        },
      );

      for await (const ev of stream) {
        if (live.disposed) return;
        const lm = live.liveMsg;
        if (!lm) break;

        if (ev.type === 'thinking_delta' || ev.type === 'text_delta') {
          const kind = ev.type === 'text_delta' ? 'text' : 'thinking';
          const index = ev.contentIndex;
          const delta = ev.delta;
          applyDelta(lm, index, kind, delta);
          this.enqueue(
            live,
            async () => {
              if (live.pubMsg?.id === liveId) applyDelta(live.pubMsg, index, kind, delta);
              return { type: 'message.delta', messageId: liveId, index, kind, text: delta };
            },
            'message.delta',
          );
        } else if (ev.type === 'toolcall_end') {
          const tc = ev.toolCall;
          toolCalls.push(tc);
          lm.blocks[ev.contentIndex] = {
            type: 'tool_call',
            id: tc.id,
            name: tc.name,
            input: tc.arguments,
          };
          // Fill any sparse hole if needed
          for (let i = 0; i < lm.blocks.length; i++) {
            if (!lm.blocks[i]) lm.blocks[i] = { type: 'text', text: '' };
          }
          const snap = structuredClone(lm);
          this.enqueue(
            live,
            async () => {
              live.pubMsg = structuredClone(snap);
              return { type: 'message.upsert', message: snap };
            },
            'message.upsert(toolcall)',
          );
        } else if (ev.type === 'done') {
          if (ev.message.usage) {
            finalUsage = {
              input: ev.message.usage.input ?? 0,
              output: ev.message.usage.output ?? 0,
              costUsd: ev.message.usage.cost?.total ?? 0,
            };
          }
          // Ensure final blocks reflect exact done output
          const finalBlocks: Block[] = [];
          for (const part of ev.message.content) {
            if (part.type === 'thinking') finalBlocks.push({ type: 'thinking', text: part.thinking });
            else if (part.type === 'text') finalBlocks.push({ type: 'text', text: part.text });
            else if (part.type === 'toolCall') {
              finalBlocks.push({ type: 'tool_call', id: part.id, name: part.name, input: part.arguments });
              if (!toolCalls.some((x) => x.id === part.id)) toolCalls.push(part);
            }
          }
          if (finalBlocks.length > 0) lm.blocks = finalBlocks;
        } else if (ev.type === 'error') {
          streamErr = { reason: ev.reason, message: ev.error.errorMessage };
        }
      }

      const completedBlocks = live.liveMsg?.blocks.filter(Boolean) ?? [];
      live.liveMsg = null;

      if (streamErr) {
        if (streamErr.reason === 'aborted' && completedBlocks.length === 0) {
          this.enqueue(
            live,
            async () => {
              if (live.pubMsg?.id === liveId) live.pubMsg = null;
              return { type: 'messages.removed', ids: [liveId] };
            },
            'messages.removed(aborted)',
          );
          return;
        }
        if (streamErr.reason === 'error') {
          live.lastError = streamErr.message || 'error';
        }
        const errMsg: Message = {
          id: genMsgId(live.messages),
          sessionId: live.meta.id,
          role: 'assistant',
          blocks: completedBlocks,
          ts: nowIso(),
          status: 'error',
          errorText: streamErr.message || streamErr.reason,
          model: modelKey(model),
          ...(finalUsage ? { usage: finalUsage } : {}),
        };
        await this.persistAndPublishMessage(live, errMsg, liveId);
        return;
      }

      const assistantMsg: Message = {
        id: genMsgId(live.messages),
        sessionId: live.meta.id,
        role: 'assistant',
        blocks: completedBlocks,
        ts: nowIso(),
        status: 'complete',
        model: modelKey(model),
        ...(finalUsage ? { usage: finalUsage } : {}),
      };
      await this.persistAndPublishMessage(live, assistantMsg, liveId);

      if (toolCalls.length === 0) {
        return;
      }

      // Execute tool calls sequentially
      for (const tc of toolCalls) {
        if (ac.signal.aborted || live.disposed) return;
        const tool = toolByName.get(tc.name);
        let textResult = '';
        let isError = false;
        const extraBlocks: Block[] = [];

        const emitProgress = (progressText: string) => {
          const now = Date.now();
          if (now - (live.progressAt.get(tc.id) ?? 0) < 250) return;
          live.progressAt.set(tc.id, now);
          const clipped = progressText.slice(-TOOL_PROGRESS_MAX_CHARS);
          if (clipped) {
            this.enqueue(live, async () => ({ type: 'tool.progress', toolCallId: tc.id, text: clipped }), 'tool.progress');
          }
        };

        if (!tool) {
          isError = true;
          textResult = `Unknown tool: ${tc.name}`;
        } else {
          try {
            const res = await tool.execute(
              tc.id,
              tc.arguments ?? {},
              ac.signal,
              (partial) => {
                const t = partial.content
                  .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
                  .map((c) => c.text)
                  .join('');
                emitProgress(t);
              },
              {
                cwd: live.meta.cwd,
                sessionId: live.meta.id,
                signal: ac.signal,
                onProgress: emitProgress,
              },
            );
            isError = Boolean(res.isError);
            const normalized = await normalizeImageBlocks(res.content);
            textResult = normalized
              .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
              .map((c) => c.text)
              .join('\n');

            for (const c of normalized) {
              if (c.type === 'image') {
                const hash = await this.deps.blobs.put(Buffer.from(c.data, 'base64'), c.mimeType);
                extraBlocks.push({ type: 'image', mediaType: c.mimeType, blob: hash });
              }
            }
            if (!isError) {
              const fb = fileBlockOfDetails(res.details);
              if (fb) extraBlocks.push(fb);
            }
          } catch (err) {
            if (ac.signal.aborted) return;
            isError = true;
            textResult = err instanceof Error ? err.message : String(err);
          } finally {
            live.progressAt.delete(tc.id);
          }
        }

        if (tc.name.toLowerCase() === 'subagent') {
          void live.tracker.refresh();
        }

        const toolMsg: Message = {
          id: genMsgId(live.messages),
          sessionId: live.meta.id,
          role: 'tool',
          ts: nowIso(),
          status: 'complete',
          blocks: [
            {
              type: 'tool_result',
              toolCallId: tc.id,
              toolName: tc.name,
              text: textResult,
              isError,
            },
            ...extraBlocks,
          ],
        };
        await this.persistAndPublishMessage(live, toolMsg);
      }

      // Mid-run `steer` delivery: inject any queued `steer` messages right after tool results before the next LLM call!
      while (true) {
        const steered = this.popNextQueued(live, true);
        if (!steered) break;
        await this.persistUserItem(live, steered);
      }
    }
  }

  private async maybeAutoCompact(live: Live): Promise<void> {
    const ac = this.autoCompact ?? DEFAULT_AUTO_COMPACT;
    if (!ac.enabled || live.disposed || live.lastError) return;
    const estTokens = estimateContextTokens(live.messages);
    if (estTokens <= ac.thresholdTokens || live.messages.length < 6) return;

    // Keep trailing messages up to keepRecentTokens, summarize everything older since the previous compaction
    let keptTokens = 0;
    let splitIdx = live.messages.length;
    while (splitIdx > 2) {
      const prev = live.messages[splitIdx - 1]!;
      const t = estimateMessageTokens(prev);
      if (keptTokens + t > ac.keepRecentTokens && splitIdx < live.messages.length) break;
      keptTokens += t;
      splitIdx--;
    }
    // Don't split right between an assistant tool_call and its tool_result
    while (splitIdx < live.messages.length && live.messages[splitIdx]?.role === 'tool') {
      splitIdx++;
    }
    if (splitIdx <= 1 || splitIdx >= live.messages.length) return;

    const toSummarize = live.messages.slice(0, splitIdx);
    const tail = live.messages.slice(splitIdx);
    const llmHistory = await buildLlmMessagesFromTranscript(toSummarize, this.deps.blobs);
    if (llmHistory.length === 0) return;

    const summaryRes = await this.deps.models.completeSimple(
      live.model,
      {
        systemPrompt:
          'Summarize the conversation so far concisely so a coding agent can continue seamlessly. Include user goals, architectural decisions, modified file paths, resolved bugs, and remaining next steps.',
        messages: [
          ...llmHistory,
          { role: 'user', content: [{ type: 'text', text: 'Write a structured handoff summary of the conversation above.' }] },
        ],
      },
      { maxTokens: 4096, signal: AbortSignal.timeout(90_000) },
    );
    const summaryText = summaryRes.content
      .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
      .map((c) => c.text)
      .join('\n')
      .trim();
    if (!summaryText || summaryRes.stopReason === 'error') return;

    const compactionMsg: Message = {
      id: genMsgId(live.messages),
      sessionId: live.meta.id,
      role: 'system',
      ts: nowIso(),
      status: 'complete',
      blocks: [{ type: 'text', text: `（上下文已压缩）\n${summaryText}` }],
    };

    // Insert compaction marker right before kept tail so UI keeps all messages AND future LLM turns start at compactionMsg!
    live.messages = [...toSummarize, compactionMsg, ...tail];
    live.wasPiFormatOnDisk = false;
    await writeNativeTranscript(live.meta.sessionFile, live.messages);
    this.enqueue(live, async () => ({ type: 'message.upsert', message: compactionMsg }), 'message.upsert(compaction)');
  }

  private finishRun(live: Live): void {
    live.running = false;
    const orphan = live.liveMsg?.id;
    live.liveMsg = null;
    if (orphan) {
      this.enqueue(
        live,
        async () => {
          if (live.pubMsg?.id === orphan) live.pubMsg = null;
          return { type: 'messages.removed', ids: [orphan] };
        },
        'messages.removed(orphan)',
      );
    }
    this.sessionChanged(live.meta.id);
    void this.maybeAutoTitle(live);
    const waiters = live.idleWaiters.splice(0);
    for (const w of waiters) w();
    this.scheduleIdle(live);
  }

  // ---------------- Interrupt, Resume, Rewind, Fork ----------------

  async interrupt(id: string): Promise<void> {
    if (this.cli.isCliSession(this.metaOf(id))) return this.cli.interrupt(id);
    const live = this.live.get(id);
    if (!live || !live.running) throw new OpError('conflict', 'session is not running');
    for (const a of [...live.asks.values()]) a.cancel();
    live.turnAbort?.abort();
  }

  async resume(id: string): Promise<void> {
    if (this.cli.isCliSession(this.metaOf(id))) return this.cli.resume(id);
    await this.send({
      sessionId: id,
      text: '请从上次中断处继续完成。',
      clientMsgId: `resume_${Date.now().toString(36)}`,
    });
  }

  async rewind(id: string, messageId: string): Promise<string> {
    if (this.cli.isCliSession(this.metaOf(id))) {
      const text = await this.cli.rewind(id, messageId);
      this.sessionChanged(id);
      return text;
    }
    const live = await this.ensureLive(id);
    if (live.running) throw new OpError('conflict', 'session is running');
    const idx = live.messages.findIndex((m) => m.id === messageId);
    if (idx < 0 || live.messages[idx]!.role !== 'user') {
      throw new OpError('bad_request', 'rewind target must be a user message on the active path');
    }
    const target = live.messages[idx]!;
    const editorText = target.blocks
      .filter((b): b is Extract<Block, { type: 'text' }> => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
    const removed = live.messages.slice(idx);
    const removedIds = removed.map((m) => m.id);
    for (const rm of removed) {
      if (rm.clientMsgId) live.seenClientMsgIds.delete(rm.clientMsgId);
    }

    const kept = live.messages.slice(0, idx);
    live.messages = kept;
    live.lastError = undefined;
    live.wasPiFormatOnDisk = false;
    await writeNativeTranscript(live.meta.sessionFile, kept);

    const preview = previewOfBranch(kept);
    const lastUser = [...kept].reverse().find((m) => m.role === 'user');
    const lastActivityAt = lastUser?.ts ?? live.meta.createdAt;
    // Update in-memory meta immediately so synchronous host.get(id).preview reflects the rewound tip right away
    live.meta = { ...live.meta, preview, lastActivityAt };
    delete live.meta.leafId;

    this.enqueue(
      live,
      async () => {
        const dropSet = new Set(removedIds);
        live.pubMessages = live.pubMessages.filter((m) => !dropSet.has(m.id));
        try {
          await this.deps.meta.patch(id, { preview, lastActivityAt }, ['leafId']);
          live.meta = this.metaOf(id);
        } catch (err) {
          console.warn(`[nopear] rewind meta patch failed (${id}): ${(err as Error)?.message ?? err}`);
        }
        return { type: 'messages.removed', ids: removedIds };
      },
      'messages.removed(rewind)',
    );
    this.sessionChanged(id);
    await live.chain;
    return editorText;
  }

  async fork(id: string, messageId?: string): Promise<Session> {
    if (this.cli.isCliSession(this.metaOf(id))) {
      return this.cli.fork(id, messageId);
    }
    const live = await this.ensureLive(id);
    let end = live.messages.length;
    if (messageId) {
      const idx = live.messages.findIndex((m) => m.id === messageId);
      if (idx < 0) throw new OpError('bad_request', 'nothing to fork');
      end = idx + 1;
    }
    const sliced = live.messages.slice(0, end);
    if (sliced.length === 0) throw new OpError('bad_request', 'nothing to fork');
    if (!sliced.some((m) => m.role === 'assistant')) {
      throw new OpError('bad_request', 'fork point has no assistant reply yet');
    }

    const newId = randomUUID();
    const sessionFile = join(this.cfg.sessionsDir, `${newId}.jsonl`);
    const forked = sliced.map((m) => ({ ...m, sessionId: newId }));
    await writeNativeTranscript(sessionFile, forked);

    const now = nowIso();
    const meta: SessionMeta = {
      ...live.meta,
      id: newId,
      kind: 'chat',
      title: `${live.meta.title}（fork）`,
      sessionFile,
      createdAt: now,
      lastActivityAt: now,
      preview: previewOfBranch(forked),
      pinned: false,
      starred: false,
      archived: false,
    };
    delete meta.projectId;
    delete meta.leafId;
    await this.deps.meta.put(meta);
    this.notify(meta.id);
    return this.get(meta.id);
  }

  // ---------------- Prompts, Tasks & `/btw` ----------------

  async answerPrompt(args: RpcArgs<'prompts.answer'>): Promise<void> {
    if (this.cli.isCliSession(this.metaOf(args.sessionId))) return this.cli.answerPrompt(args);
    const live = this.live.get(args.sessionId);
    const ask = live?.asks.get(args.promptId);
    if (!ask) throw new OpError('not_found', `no pending prompt ${args.promptId}`);
    ask.answer({ answers: args.answers, ...(args.note ? { note: args.note } : {}) });
  }

  async stopTask(id: string, taskId: string): Promise<void> {
    if (this.cli.isCliSession(this.metaOf(id))) return this.cli.stopTask(id, taskId);
    const live = await this.ensureLive(id);
    if (!live.tracker.active().some((t) => t.id === taskId)) {
      throw new OpError('not_found', `no running task ${taskId}`);
    }
    await live.tracker.stop(taskId);
  }

  async btw(args: RpcArgs<'messages.btw'>): Promise<RpcResult<'messages.btw'>> {
    if (this.cli.isCliSession(this.metaOf(args.sessionId))) {
      throw new OpError('bad_request', '当前仅内置引擎会话支持 /btw');
    }
    const id = typeof args.id === 'string' ? args.id : '';
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new OpError('bad_request', 'id is required');
    const question = typeof args.text === 'string' ? args.text.trim() : '';
    if (!question) throw new OpError('bad_request', 'question is empty');
    if (question.length > BTW_MAX_CHARS) throw new OpError('too_large', `question exceeds ${BTW_MAX_CHARS} chars`);

    const live = await this.ensureLive(args.sessionId);
    const model = live.model;
    if (!model) throw new OpError('bad_request', 'this session has no model');
    if (live.btw.has(id)) return {};
    if (live.btw.size >= BTW_MAX_CONCURRENT) {
      throw new OpError('conflict', `at most ${BTW_MAX_CONCURRENT} /btw questions at a time`);
    }
    live.btw.add(id);
    const entry: BtwAnswer = {
      id,
      question,
      text: '',
      status: 'running',
      model: modelKey(model),
      ts: nowIso(),
    };
    this.emitBtw(live, entry);
    void this.runBtw(live, entry, model);
    return {};
  }

  private emitBtw(live: Live, entry: BtwAnswer): void {
    const snap = { ...entry };
    this.enqueue(live, async () => ({ type: 'btw', btw: snap }), 'btw');
  }

  private async runBtw(live: Live, entry: BtwAnswer, model: RegisteredModel): Promise<void> {
    let sent = '';
    let lastAt = 0;
    const flush = () => {
      if (entry.text === sent || Date.now() - lastAt < BTW_FLUSH_MS) return;
      sent = entry.text;
      lastAt = Date.now();
      this.emitBtw(live, entry);
    };
    try {
      const systemPrompt = this.buildSystemPrompt(live.meta, live.tools);
      const tools = this.toLlmTools(live.tools);
      const history = await buildLlmMessagesFromTranscript(live.messages, this.deps.blobs);
      const level = live.meta.thinking;
      const stream = this.deps.models.streamSimple(
        model,
        {
          systemPrompt,
          messages: [
            ...history,
            { role: 'user', content: [{ type: 'text', text: btwPrompt(entry.question) }], timestamp: Date.now() },
          ],
          tools,
        },
        {
          maxTokens: BTW_MAX_TOKENS,
          ...(model.reasoning && level && level !== 'off' ? { reasoning: level } : {}),
          sessionId: live.meta.id,
          signal: AbortSignal.timeout(BTW_TIMEOUT_MS),
        },
      );

      let triedTools = false;
      const textFromParts = (parts: readonly LlmContentPart[]) =>
        parts
          .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
          .map((p) => p.text)
          .join('');

      for await (const ev of stream) {
        if (ev.type === 'text_delta' || ev.type === 'text_end') {
          entry.text = textFromParts(ev.partial.content);
          flush();
        } else if (ev.type === 'toolcall_start') {
          triedTools = true;
        } else if (ev.type === 'done') {
          entry.text = textFromParts(ev.message.content);
        } else if (ev.type === 'error') {
          throw new Error(ev.error.errorMessage || ev.reason);
        }
      }
      if (!entry.text.trim()) {
        entry.text = triedTools
          ? '（它想调用工具来回答；/btw 不执行工具，需要的话把这个问题作为普通消息发给它。）'
          : '（没有回答）';
      }
      entry.status = 'done';
    } catch (err) {
      entry.status = 'error';
      entry.error = String((err as Error)?.message ?? err).slice(0, 600);
    } finally {
      live.btw.delete(entry.id);
      this.emitBtw(live, entry);
      this.scheduleIdle(live);
    }
  }

  async taskTranscript(args: RpcArgs<'tasks.transcript'>): Promise<RpcResult<'tasks.transcript'>> {
    const meta = this.metaOf(args.sessionId);
    if (this.cli.isCliSession(meta)) return this.cli.taskTranscript(args);
    if (typeof args.runId !== 'string' || !Number.isInteger(args.step) || args.step < 0) {
      throw new OpError('bad_request', 'runId and step are required');
    }
    const st = readRunStatus(args.runId, this.runsDir());
    if (!st) throw new OpError('not_found', `no background run ${args.runId}`);
    const step = st.steps?.[args.step];
    if (!step) throw new OpError('not_found', `run ${args.runId} has no step ${args.step}`);
    const state = taskState(step.status ?? st.state);
    const root = meta.sessionFile.replace(/\.jsonl$/, '') + sep;
    if (!step.sessionFile) return { messages: [], hasMore: false, state };
    const file = resolvePath(step.sessionFile);
    if (!meta.sessionFile || !file.startsWith(root)) {
      throw new OpError('not_found', `run ${args.runId} does not belong to this session`);
    }
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch {
      return { messages: [], hasMore: false, state };
    }
    const all: Message[] = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let entry: unknown;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (isNativeMessageLine(entry)) {
        all.push({ ...entry, sessionId: meta.id, id: `${args.runId}:${args.step}:${entry.id}` });
      } else {
        const m = await entryToMessage(meta.id, entry, this.deps.blobs, new Map());
        if (m) all.push({ ...m, id: `${args.runId}:${args.step}:${m.id}` });
      }
    }
    const limit = Math.min(Math.max(Math.trunc(args.limit ?? TRANSCRIPT_PAGE), 1), TRANSCRIPT_MAX);
    return { messages: all.slice(-limit), hasMore: all.length > limit, state };
  }

  private runsDir(): string {
    return this.deps.subagentRunsDir ?? subagentRunsDir();
  }

  // ---------------- Watch, Idle & Shutdown ----------------

  async waitIdle(id: string): Promise<void> {
    const m = this.deps.meta.get(id);
    if (m && this.cli.isCliSession(m)) return this.cli.waitIdle(id);
    const live = this.live.get(id);
    if (!live) return;
    if (live.running) await new Promise<void>((r) => live.idleWaiters.push(r));
    await live.chain;
  }

  async watch(id: string, cursor: string | undefined, emit: (e: SessionEvent) => void, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    if (this.cli.isCliSession(this.metaOf(id))) {
      return this.cli.watch(id, cursor, emit, signal, (m) => this.toSession(m));
    }
    const live = await this.ensureLive(id);
    const send = (e: SessionEvent) => {
      try {
        emit(e);
      } catch {
        /* sink errors isolated */
      }
    };
    let attached = false;
    await this.runExclusive(live, async () => {
      if (live.disposed) return;
      const replay = live.log.since(cursor);
      if (replay) {
        for (const e of replay) send(e);
      } else {
        send(this.snapshot(live));
      }
      live.watchers.add(send);
      attached = true;
      this.scheduleIdle(live);
    });
    if (!attached) return this.watch(id, cursor, emit, signal);

    let ender!: (err: Error) => void;
    try {
      await new Promise<void>((resolve, reject) => {
        ender = reject;
        live.enders.add(ender);
        if (signal.aborted) return resolve();
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
    } finally {
      live.enders.delete(ender);
      live.watchers.delete(send);
      this.scheduleIdle(live);
    }
  }

  busyCount(): number {
    let n = this.cli.busyCount();
    for (const live of this.live.values()) {
      if (live.disposed) continue;
      if (
        live.running ||
        live.queue.length > 0 ||
        live.tracker.active().length > 0 ||
        live.btw.size > 0 ||
        live.asks.size > 0
      ) {
        n++;
      }
    }
    return n;
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    this.offDiscoveredModels();
    await this.cli.shutdown();
    disposeSharedHeadlessBrowser();
    for (const l of [...this.live.values()]) {
      for (const a of [...l.asks.values()]) a.cancel();
      l.turnAbort?.abort();
      await l.chain;
      await this.disposeLive(l);
    }
  }

  // ---------------- Internals ----------------

  private buildSystemPrompt(meta: SessionMeta, tools: readonly ToolDefinition[]): string {
    const customSystem = readOptionalFile(join(meta.cwd, 'SYSTEM.md'));
    const agentMemory = readOptionalFile(join(this.cfg.agentDir, 'AGENTS.md'));
    const projectAgents =
      readOptionalFile(join(meta.cwd, 'AGENTS.md')) || readOptionalFile(join(meta.cwd, 'CLAUDE.md'));

    let base = customSystem;
    if (!base) {
      const toolBullets = tools
        .filter((t) => t.promptSnippet)
        .map((t) => `- \`${t.name}\`: ${t.promptSnippet}`)
        .join('\n');
      const parts = [
        `You are ${this.cfg.persona}, an expert coding assistant.`,
        `Current working directory: ${meta.cwd}`,
        toolBullets ? `Available core tools:\n${toolBullets}` : '',
        agentMemory ? `# Machine Instructions\n${agentMemory}` : '',
        projectAgents ? `# Repository Instructions\n${projectAgents}` : '',
      ].filter(Boolean);
      base = parts.join('\n\n');
    }

    const rewritten = rewriteSystemPrompt(base, this.cfg.persona) ?? base;
    const latestMeta = this.deps.meta.get(meta.id) ?? meta;
    let out = appendOnce(rewritten, this.deps.systemPromptAppend?.(latestMeta)) ?? rewritten;
    if (tools.some((t) => t.name === 'session_start')) {
      out = appendOnce(out, LINKED_SESSIONS_SYSTEM_GUIDE) ?? out;
    }
    if (tools.some((t) => t.name === 'design_canvas')) {
      out = appendOnce(out, DESIGN_CANVAS_SYSTEM_GUIDE) ?? out;
    }
    return out;
  }

  private toLlmTools(tools: readonly ToolDefinition[]): LlmToolSpec[] {
    return tools.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));
  }

  private async tagged(projectId: string): Promise<void> {
    if (!this.deps.onTagged) return;
    const ms = this.deps.taggedTimeoutMs ?? TAGGED_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timedOut = await Promise.race([
        Promise.resolve(this.deps.onTagged(projectId)).then(() => false),
        new Promise<true>((r) => {
          timer = setTimeout(() => r(true), ms);
        }),
      ]);
      if (timedOut) console.warn(`[nopear] onTagged(${projectId}) timed out after ${ms}ms; continuing`);
    } catch (err) {
      console.warn(`[nopear] onTagged(${projectId}) failed: ${(err as Error)?.message ?? err}`);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private metaOf(id: string): SessionMeta {
    const m = this.deps.meta.get(id);
    if (!m) throw new OpError('not_found', `session ${id} not found`);
    return m;
  }

  private pickModel(id: string | undefined): RegisteredModel {
    if (id !== undefined) {
      const m = resolveModel(this.deps.models, id);
      if (!m) throw new OpError('bad_request', `unknown model ${id}`);
      return m;
    }
    const m = resolveModel(this.deps.models, this.cfg.defaultModel) ?? this.deps.models.getAvailableSnapshot()[0];
    if (!m) throw new OpError('internal', 'no model available');
    return m;
  }

  private toSession(m: SessionMeta): Session {
    if (this.cli.isCliSession(m)) return this.cli.toSession(m);
    const live = this.live.get(m.id);
    const status = live?.running ? 'running' : live?.lastError ? 'error' : 'idle';
    const preview = live ? live.meta.preview : m.preview;
    const s: Session = {
      id: m.id,
      workerId: this.deps.workerId,
      kind: m.kind,
      title: m.title,
      cwd: m.cwd,
      status,
      createdAt: m.createdAt,
      lastActivityAt: m.lastActivityAt,
      preview,
      pinned: m.pinned,
      starred: m.starred,
      archived: m.archived,
      model: m.model,
      thinking: m.thinking,
      promptCount: live?.asks.size ?? 0,
      taskCount: live?.tracker.active().length ?? 0,
    };
    if (m.runtime && m.runtime !== 'pi') s.runtime = m.runtime;
    if (m.projectId) s.projectId = m.projectId;
    if (m.parentSessionId) s.parentSessionId = m.parentSessionId;
    if (m.parentWorkerId) s.parentWorkerId = m.parentWorkerId;
    if (m.linkName) s.linkName = m.linkName;
    if (m.recap) s.recap = m.recap;
    if (m.gitBranch) s.gitBranch = m.gitBranch;
    if (m.isDot) s.isDot = true;
    return s;
  }

  private async retitle(id: string, title: string, source: TitleSource): Promise<string | null> {
    const cur = this.deps.meta.get(id);
    if (!cur) return '会话不存在';
    if (!canRetitle(cur.titleSource, source)) return '用户手动设置过标题，保持不变';
    if (cur.title === title && cur.titleSource === source) return null;
    await this.deps.meta.patch(id, { title, titleSource: source });
    const live = this.live.get(id);
    if (live) live.meta = this.metaOf(id);
    this.sessionChanged(id);
    return null;
  }

  private async maybeAutoTitle(live: Live): Promise<void> {
    if (!this.cfg.autoTitle || live.titleBusy || live.titleTries >= AUTO_TITLE_TRIES || live.disposed) return;
    if (!wantsAutoTitle(this.deps.meta.get(live.meta.id)?.titleSource)) return;

    const firstUserMsg = live.messages.find((m) => m.role === 'user');
    const firstUser =
      firstUserMsg?.blocks
        .filter((b): b is Extract<Block, { type: 'text' }> => b.type === 'text')
        .map((b) => b.text)
        .join('\n') ?? '';
    const firstReply =
      live.messages
        .filter((m) => m.role === 'assistant')
        .map((m) =>
          m.blocks
            .filter((b): b is Extract<Block, { type: 'text' }> => b.type === 'text')
            .map((b) => b.text)
            .join('\n'),
        )
        .find((t) => t.trim()) ?? '';

    if (!firstUser.trim()) return;
    const model = live.model;
    if (!model) return;

    live.titleTries += 1;
    live.titleBusy = true;
    try {
      const title = await completeAutoTitle(this.deps.models, firstUser, firstReply, {
        preferredModel: model,
        sessionId: live.meta.id,
        tryNum: live.titleTries,
        maxTries: AUTO_TITLE_TRIES,
        maxTokens: AUTO_TITLE_MAX_TOKENS,
        timeoutMs: Math.min(AUTO_TITLE_TIMEOUT_MS, 25_000),
      });
      if (!title) return;
      live.titleTries = AUTO_TITLE_TRIES;
      if (wantsAutoTitle(this.deps.meta.get(live.meta.id)?.titleSource)) {
        await this.retitle(live.meta.id, title, 'auto');
      }
    } finally {
      live.titleBusy = false;
    }
  }

  private notify(id: string): void {
    const m = this.deps.meta.get(id);
    if (!m) return;
    const s = this.toSession(m);
    for (const l of this.listeners) l(s);
  }

  private sessionChanged(id: string): void {
    const live = this.live.get(id);
    if (live) this.enqueue(live, async () => ({ type: 'session.updated', session: this.get(id) }));
    else this.notify(id);
  }

  private enqueue(live: Live, produce: () => Promise<Uncursored | null>, label = 'event'): void {
    live.chain = live.chain
      .then(async () => {
        const ev = await produce();
        if (!ev) return;
        const out = live.log.append(ev);
        for (const w of live.watchers) w(out);
        if (ev.type === 'session.updated') this.notify(live.meta.id);
      })
      .catch((err: unknown) =>
        console.warn(`[nopear] publish failed (${live.meta.id}): lost ${label}: ${(err as Error)?.message ?? err}`),
      );
  }

  private runExclusive(live: Live, fn: () => Promise<void>): Promise<void> {
    const p = live.chain.then(fn);
    live.chain = p.catch(() => {});
    return p;
  }

  private snapshot(live: Live): SessionEvent {
    const start = Math.max(0, live.pubMessages.length - SNAPSHOT_PAGE);
    const messages = live.pubMessages.slice(start);
    if (live.pubMsg) messages.push(structuredClone(live.pubMsg));
    return {
      type: 'snapshot',
      cursor: live.log.current(),
      session: this.get(live.meta.id),
      messages,
      hasMore: start > 0,
      prompts: [...live.asks.values()].map((a) => a.prompt),
      tasks: live.tracker.current(),
      queue: this.queueItems(live),
    };
  }

  private ensureLive(id: string): Promise<Live> {
    const existing = this.live.get(id);
    if (existing && !existing.disposed) {
      existing.lastUse = Date.now();
      return Promise.resolve(existing);
    }
    const pending = this.loading.get(id);
    if (pending) return pending;

    const meta = this.metaOf(id);
    const p = this.build(meta).finally(() => this.loading.delete(id));
    this.loading.set(id, p);
    return p;
  }

  private async build(initialMeta: SessionMeta): Promise<Live> {
    if (this.closed) throw new OpError('internal', 'host is shut down');

    let meta = initialMeta;
    if (!meta.sessionFile) {
      const assigned = join(this.cfg.sessionsDir, `${meta.id}.jsonl`);
      await this.deps.meta.patch(meta.id, { sessionFile: assigned });
      meta = this.metaOf(meta.id);
    }

    const loaded = await loadTranscriptMessages({
      sessionId: meta.id,
      sessionFile: meta.sessionFile,
      leafId: meta.leafId,
      blobs: this.deps.blobs,
      onWarn: (msg) => console.warn(`[nopear] ${meta.id}: ${msg}`),
    });

    const bus = createEventBus();
    const model = resolveModel(this.deps.models, meta.model) ?? this.pickModel(undefined);

    let live!: Live;
    const askTool = createAskTool({
      sessionId: meta.id,
      open: (p) => this.openPrompt(live, p),
      wait: (_sid, pid, signal) => this.waitPrompt(live, pid, signal),
    });
    const renameTool = createSessionRenameTool({
      rename: (t) => this.retitle(meta.id, t, 'agent'),
    });

    const subagents = new SubagentCoordinator({
      sessionId: meta.id,
      nopearHome: this.cfg.home,
      agentDir: this.cfg.agentDir,
      getSessionFile: () => live.meta.sessionFile,
      getCwd: () => live.meta.cwd,
      getModel: () => live.model,
      getThinking: () => live.meta.thinking,
      getSystemPrompt: () => this.buildSystemPrompt(live.meta, live.tools),
      models: this.deps.models,
      blobs: this.deps.blobs,
      runsDir: this.runsDir(),
      bus,
      clientBrowser: this.deps.clientBrowser,
      workerId: this.deps.workerId,
      onBackgroundNotice: (text) => {
        if (live.disposed) return;
        void (async () => {
          const sysMsg: Message = {
            id: genMsgId(live.messages),
            sessionId: live.meta.id,
            role: 'system',
            ts: nowIso(),
            status: 'complete',
            blocks: [{ type: 'text', text }],
            notice: subagentNotice(text),
          };
          await this.persistAndPublishMessage(live, sysMsg);
          if (live.disposed) return;
          live.pendingNoticeTurn = true;
          if (!live.running) {
            live.running = true;
            live.lastError = undefined;
            this.sessionChanged(live.meta.id);
            void this.runAgentLoop(live);
          }
        })();
      },
    });

    const allTools: ToolDefinition[] = [
      ...createCoreCodingTools(meta.cwd),
      createBrowserTool({
        nopearHome: this.cfg.home,
        ensureSharedCdpPort: this.deps.ensureSharedCdpPort,
        clientBrowser: this.deps.clientBrowser,
        workerId: this.deps.workerId,
        sessionId: meta.id,
      }),
      createDesignCanvasTool({
        nopearHome: this.cfg.home,
        sessionId: meta.id,
      }),
      subagents.createTool(),
      askTool,
      renameTool,
      ...(this.deps.extraTools?.(meta) ?? []),
    ];

    const allow = this.deps.toolsFor?.(meta);
    const activeTools = allow
      ? (() => {
          const allowed = new Set([...allow, askTool.name, SESSION_RENAME_TOOL]);
          return allTools.filter((t) => allowed.has(t.name));
        })()
      : allTools;

    let lastRunningTasks = 0;
    const tracker = new TaskTracker({
      eventBus: bus,
      readStatus: (runId) => readRunStatus(runId, this.runsDir()),
      onChange: (tasks) => {
        this.enqueue(live, async () => ({ type: 'tasks', tasks }));
        const running = live.tracker.active().length;
        if (running !== lastRunningTasks) {
          lastRunningTasks = running;
          this.sessionChanged(meta.id);
        }
        this.scheduleIdle(live);
      },
      log: (m) => console.warn(`[nopear] ${meta.id}: ${m}`),
    });

    const seenClientMsgIds = new Set<string>();
    for (const m of loaded.messages) {
      if (m.clientMsgId) seenClientMsgIds.add(m.clientMsgId);
    }

    const self = this;
    live = {
      meta,
      messages: loaded.messages,
      pubMessages: [...loaded.messages],
      wasPiFormatOnDisk: loaded.wasPiFormat,
      model,
      tools: activeTools,
      bus,
      tracker,
      subagents,
      watchers: new Set(),
      enders: new Set(),
      asks: new Map(),
      queue: [],
      seenClientMsgIds,
      liveMsg: null,
      pubMsg: null,
      liveSeq: 0,
      log: new SyncLog(newEpoch()),
      running: false,
      pendingNoticeTurn: false,
      turnAbort: null,
      lastError: undefined,
      titleTries: 0,
      titleBusy: false,
      btw: new Set(),
      chain: Promise.resolve(),
      idleWaiters: [],
      progressAt: new Map(),
      idleTimer: null,
      lastUse: Date.now(),
      disposed: false,
      get session() {
        return {
          agent: {
            state: {
              systemPrompt: self.buildSystemPrompt(live.meta, live.tools),
              tools: self.toLlmTools(live.tools),
            },
          },
        };
      },
    };

    this.live.set(meta.id, live);
    this.scheduleIdle(live);
    void tracker.refresh();
    return live;
  }

  private openPrompt(live: Live, prompt: Prompt): void {
    live.asks.set(prompt.id, { prompt, answer: () => {}, cancel: () => {} });
    this.enqueue(live, async () => ({ type: 'prompt.opened', prompt }));
    this.sessionChanged(live.meta.id);
  }

  private waitPrompt(
    live: Live,
    promptId: string,
    signal: AbortSignal,
  ): Promise<{ answers: Record<string, string>; note?: string } | 'timeout'> {
    return new Promise((resolve, reject) => {
      const entry = live.asks.get(promptId);
      if (!entry) return reject(new Error('prompt not open'));
      let timer: ReturnType<typeof setTimeout> | null = null;
      const close = (reason: 'answered' | 'cancelled' | 'timeout') => {
        if (!live.asks.has(promptId)) return false;
        live.asks.delete(promptId);
        if (timer) clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        this.enqueue(live, async () => ({ type: 'prompt.closed', promptId, reason }));
        this.sessionChanged(live.meta.id);
        this.scheduleIdle(live);
        return true;
      };
      const onAbort = () => {
        if (close('cancelled')) reject(new Error('cancelled'));
      };
      entry.answer = (v) => {
        if (close('answered')) resolve(v);
      };
      entry.cancel = onAbort;
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
      if (this.cfg.askTimeoutMs > 0) {
        timer = setTimeout(() => {
          if (close('timeout')) resolve('timeout');
        }, this.cfg.askTimeoutMs);
      }
    });
  }

  private isIdle(live: Live): boolean {
    return (
      !this.closed &&
      !live.disposed &&
      live.watchers.size === 0 &&
      !live.running &&
      live.queue.length === 0 &&
      live.asks.size === 0 &&
      live.tracker.active().length === 0 &&
      live.btw.size === 0
    );
  }

  private scheduleIdle(live: Live, delay = this.cfg.idleDisposeMs): void {
    if (live.idleTimer) {
      clearTimeout(live.idleTimer);
      live.idleTimer = null;
    }
    if (!this.isIdle(live)) return;
    live.idleTimer = setTimeout(() => {
      live.idleTimer = null;
      if (this.live.get(live.meta.id) !== live || !this.isIdle(live)) return;
      const since = Date.now() - live.lastUse;
      if (since < this.cfg.idleDisposeMs) return this.scheduleIdle(live, this.cfg.idleDisposeMs - since);
      live.disposed = true;
      this.live.delete(live.meta.id);
      void live.chain.then(() => this.disposeLive(live));
    }, delay);
    live.idleTimer.unref?.();
  }

  private async disposeLive(live: Live): Promise<void> {
    live.disposed = true;
    if (live.idleTimer) clearTimeout(live.idleTimer);
    live.tracker.dispose();
    live.subagents.dispose();
    if (this.live.get(live.meta.id) === live) this.live.delete(live.meta.id);
    for (const w of live.idleWaiters.splice(0)) w();
  }
}

function applyDelta(msg: Message, index: number, kind: 'text' | 'thinking', text: string): void {
  for (let i = msg.blocks.length; i < index; i++) msg.blocks[i] = { type: 'text', text: '' };
  const cur = msg.blocks[index];
  if (cur && cur.type === kind) cur.text += text;
  else msg.blocks[index] = { type: kind, text } as Block;
}
