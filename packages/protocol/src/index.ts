// nopear v3 protocol — the single source of truth shared by saas, worker, core, web, mobile.
// JSON fields camelCase; timestamps ISO-8601 UTC.

export const PROTOCOL_VERSION = 3 as const;

// ---------- constants ----------
export const HKDF_SALT = 'nopear/v3';
export const AUTHZ_PREFIX = 'nopear-authz:v3';
export const REPLAY_WINDOW_MS = 5 * 60 * 1000;
export const SYNC_LOG_LIMIT = 2000;
export const SNAPSHOT_PAGE = 100;
export const PAGE_DEFAULT = 100;
export const PAGE_MAX = 500;
export const FILES_MAX_ENTRIES = 500;
export const FILE_READ_MAX_BYTES = 100 * 1024 * 1024;
export const TOOL_PROGRESS_MAX_CHARS = 4096;
export const PREVIEW_MAX_CHARS = 160;
export const RPC_TIMEOUT_MS = 60_000;
export const BINARY_RPC_TIMEOUT_MS = 300_000;
export const SSE_PING_MS = 15_000;
/** Client SSE watchdog: a long-lived stream with no bytes (event or `: ping`) for this long is treated as stalled,
 *  aborted and reopened (2.5 × SSE_PING_MS). */
export const SSE_STALL_MS = 40_000;
export const TUNNEL_PING_MS = 30_000;
export const TUNNEL_DEAD_MS = 90_000;
export const TUNNEL_MAX_FRAME_BYTES = 160 * 1024 * 1024;
export const CLAIM_TOKEN_TTL_MS = 10 * 60 * 1000;
export const SAAS_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const HEADER_CLIENT = 'x-nopear-client';
export const HEADER_WORKER = 'x-nopear-worker';
export const HEADER_PLAIN = 'x-nopear-plain';
export const INSTALL_CODE_TTL_MS = 30 * 60 * 1000;
export const MEMORY_MAX_BYTES = 64 * 1024;
/** SaaS internal client identity for plaintext `rpc` frames (session-class tools); accepted only in plaintext mode. */
export const SAAS_CLIENT_PUB = 'saas';
/** Wire message of the worker's `rpc.err 400 bad_request` for a plaintext frame it refuses (NOPEAR_E2E=required / e2e on). */
export const PLAINTEXT_DISABLED_MESSAGE = 'plaintext disabled on this worker';
export const VISION_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;

export function authzMessage(userId: string, clientPub: string): string {
  return `${AUTHZ_PREFIX}:${userId}:${clientPub}`;
}
export function sessionKey(workerId: string, sessionId: string): string {
  return `${workerId}/${sessionId}`;
}
export function formatCursor(epoch: string, n: number): string {
  return `${epoch}.${n}`;
}
export function parseCursor(cursor: string): { epoch: string; n: number } | null {
  const m = /^([A-Za-z0-9]+)\.(\d+)$/.exec(cursor);
  if (!m) return null;
  const n = Number(m[2]);
  if (!Number.isSafeInteger(n)) return null;
  return { epoch: m[1]!, n };
}

// ---------- core model ----------
export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export const THINKING_LEVELS: readonly ThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export type ApprovalMode = 'yolo' | 'autoEdits' | 'ask' | 'plan';
export const APPROVAL_MODES: readonly ApprovalMode[] = ['yolo', 'autoEdits', 'ask', 'plan'];
export type AgentRuntime = 'pi' | 'claude' | 'codex' | 'agy' | 'grok';
export const AGENT_RUNTIMES: readonly AgentRuntime[] = ['pi', 'claude', 'codex', 'agy', 'grok'];
export type SessionKind = 'chat';
export type SessionStatus = 'idle' | 'running' | 'error';

export interface Session {
  id: string;
  workerId: string;
  kind: SessionKind;
  /** Agent runtime powering this session; absent = 'pi' (backward compatible). */
  runtime?: AgentRuntime;
  /** Project tag (SaaS collaboration hub project id). */
  projectId?: string;
  /** Parent session when spawned via `session_start` (supports cross-machine parent). */
  parentSessionId?: string;
  parentWorkerId?: string;
  /** Short handle in a linked-session tree (e.g. `studio`, `v2`, `boing-timelapse`). */
  linkName?: string;
  /** Latest 1-2 sentence milestone recap posted via `session_recap` (`wrap_up`). */
  recap?: string;
  /** Active git branch when running inside an isolated git worktree (`useWorktree: true`). */
  gitBranch?: string;
  /** Persistent War Room (Dot) coordinator session flag. */
  isDot?: boolean;
  title: string;
  cwd: string;
  status: SessionStatus;
  createdAt: string;
  lastActivityAt: string;
  preview: string;
  pinned: boolean;
  starred: boolean;
  archived: boolean;
  model: string;
  thinking: ThinkingLevel;
  /** Tool permission / execution mode for CLI runtimes (default 'yolo'). */
  approvalMode?: ApprovalMode;
  promptCount: number;
  taskCount: number;
}

export type Role = 'user' | 'assistant' | 'tool' | 'system';
/** role=tool messages: one tool_result block, followed by any image blocks the tool returned (e.g. `read` on a png)
 *  and, for the worker-native `send_file` tool, one `file` block. */
export type Block =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'tool_call'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; toolCallId: string; toolName: string; text: string; isError: boolean }
  | { type: 'image'; mediaType: string; blob: string }
  | FileBlock;
/** A file the agent delivered to the user (`send_file`); `blob` = BlobStore sha256 hex, fetched via `blobs.get`. */
export interface FileBlock {
  type: 'file';
  name: string;
  mediaType: string;
  size: number;
  blob: string;
  title?: string;
  note?: string;
  /** Original absolute path on the worker machine when available (enables instant local streaming & Reveal in Finder). */
  path?: string;
}
/** Name of the worker-native tool that delivers a file to the user as a `file` block. */
export const SEND_FILE_TOOL = 'send_file';

export type NoticeStatus = 'completed' | 'failed' | 'paused' | 'stopped' | 'attention';
/** Structured marker on role=system messages for background-subagent notifications (full text stays in the text block). */
export interface MessageNotice { kind: 'subagent'; title: string; status?: NoticeStatus; agent?: string }

export type MessageStatus = 'streaming' | 'complete' | 'error';
export interface Message {
  id: string;
  sessionId: string;
  role: Role;
  blocks: Block[];
  ts: string;
  status: MessageStatus;
  clientMsgId?: string;
  runtime?: AgentRuntime;
  model?: string;
  errorText?: string;
  usage?: { input: number; output: number; costUsd: number };
  /** role=system only: background-subagent notification marker (clients render a compact card). */
  notice?: MessageNotice;
}

export interface AskOption { label: string; description?: string }
export interface AskQuestion { question: string; header: string; multiSelect: boolean; options: AskOption[] }
export interface Prompt { id: string; sessionId: string; questions: AskQuestion[]; createdAt: string }

/**
 * `/btw <question>`: a side question answered from the session's current context while it keeps working. No tools,
 * nothing written to the session (it never enters the history); the answer streams back as `btw` session events.
 */
export type BtwStatus = 'running' | 'done' | 'error';
export interface BtwAnswer {
  /** Client-generated; repeated `btw` events with the same id carry the whole answer so far. */
  id: string;
  question: string; text: string; status: BtwStatus; error?: string;
  /** provider/modelId that answered. */
  model?: string;
  ts: string;
}
export const BTW_MAX_CHARS = 4000;
/** `/btw question` → `question`; anything else → null. */
export function parseBtw(text: string): string | null {
  const m = /^\/btw(?:\s+([\s\S]*))?$/i.exec(text.trim());
  return m ? (m[1] ?? '').trim() : null;
}

/** queued/running/paused = active (can be stopped); the rest = finished, kept briefly so its transcript stays reachable. */
export type TaskState = 'queued' | 'running' | 'paused' | 'complete' | 'failed' | 'stopped';
export const ACTIVE_TASK_STATES: readonly TaskState[] = ['queued', 'running', 'paused'];
export const isActiveTask = (t: { state: TaskState }): boolean => ACTIVE_TASK_STATES.includes(t.state);
/** What a run (or one workflow step) is doing / last did. */
export interface TaskActivity {
  /** Tool running now, or the last one used (`toolArgs` = a short preview of its arguments). */
  tool?: string; toolArgs?: string;
  turns?: number; tools?: number;
  /** Last line of its own output. */
  output?: string;
  lastActivityAt?: string;
}
/** Where a run's conversation lives: pass to `tasks.transcript`. */
export interface TaskTranscriptRef { runId: string; step: number }
/** One step of a workflow (or of a chain / parallel run). */
export interface TaskStep {
  key: string; label: string; agent: string; state: TaskState;
  startedAt?: string; endedAt?: string; model?: string;
  activity?: TaskActivity; transcript?: TaskTranscriptRef;
  /** Why it failed (model / provider error, timeout…). */
  error?: string;
}
export interface BackgroundTask {
  id: string;
  /** `subagent` | `workflow` | `chain` | `parallel`, or the agent name. */
  agent: string;
  goal: string; state: TaskState; startedAt: string; endedAt?: string; model?: string;
  activity?: TaskActivity;
  /** Why it failed (model / provider error, timeout…). */
  error?: string;
  /** Set for multi-step runs (workflows, chains, parallel). */
  steps?: TaskStep[];
  /** Set for a single-agent run. */
  transcript?: TaskTranscriptRef;
}

/** A `messages.send` queued by pi while the session runs (not yet delivered to the model). */
export type QueueDelivery = 'followUp' | 'steer';
export interface QueueItem {
  /** = the send's clientMsgId. */
  id: string;
  /** The text as sent (without the worker's attachment annotations). */
  text: string;
  delivery: QueueDelivery;
  /** Number of attachments sent with it. */
  attachments: number;
  createdAt: string;
}

export interface ModelInfo { id: string; name: string; reasoning: boolean; group?: string }
export interface RuntimeInfo {
  id: AgentRuntime;
  name: string;
  available: boolean;
  defaultModel: string;
  models: ModelInfo[];
}
export interface WorkerInfo {
  workerId: string;
  label: string;
  version: string;
  defaultCwd: string;
  defaultModel: string;
  defaultThinking: ThinkingLevel;
  models: ModelInfo[];
  /** Available runtimes on this worker (pi, claude, codex, agy, grok). Absent on older workers (= pi only). */
  runtimes?: RuntimeInfo[];
}
export interface FileEntry { name: string; type: 'file' | 'dir'; size: number; mtime: string }
export interface FileListing { path: string; entries: FileEntry[]; truncated: boolean }
export type MemoryScope = 'global' | 'project';
export interface MemoryFile { scope: MemoryScope; path: string; content: string; exists: boolean }
export interface Attachment { kind: 'image' | 'file'; name: string; mediaType: string; dataBase64: string }
export interface ClientAuthz { clientPub: string; label: string; sig: string }

// ---------- SaaS collaboration hub (plaintext on SaaS) ----------
export interface Project {
  id: string;                 // p_<随机>
  name: string;
  description: string;
  paths: Record<string, string>;   // workerId → 该机器上的绝对路径（可空对象；workerId 必须属于本账号）
  /** Archived projects are collapsed into the sidebar's archived section until restored. */
  archived?: boolean;
  createdAt: string; updatedAt: string;
}
export type CardState = 'inbox' | 'queued' | 'running' | 'review' | 'done';
export const CARD_STATES: readonly CardState[] = ['inbox', 'queued', 'running', 'review', 'done'];
/** Target states a user / tool may set; `running`/`review` are set only by the executing worker (`card.state`). */
export type CardMoveState = 'inbox' | 'queued' | 'done';
export const CARD_MOVE_STATES: readonly CardMoveState[] = ['inbox', 'queued', 'done'];
export interface Card {
  id: string;                 // c_<随机>
  projectId: string | null;   // 卡可以没有项目
  /** Persistent War Room (Dot) coordinator session flag. */
  isDot?: boolean;
  title: string;
  body: string;               // 需求描述（markdown）
  state: CardState;
  workerId: string | null;    // inbox: null；queued/running/review: 执行机器；done: 保留最后执行机器（从未执行为 null）
  sessionId: string | null;   // 最近一次执行会话（与 workerId 同生命周期：进 inbox 时一并清空）
  order: number;              // 列内排序（小在前）；列 = state（queued 再按 workerId 分列）
  createdAt: string; updatedAt: string;
  error?: string;             // 最近一次执行失败原因；收到新的 running 上报时清除
}
export interface CardPatch {
  title?: string; body?: string; projectId?: string | null;
  state?: CardMoveState; workerId?: string; order?: number;
}
export interface MemoryDoc { scope: MemoryScope; projectId: string | null; content: string; updatedAt: string }  // global 时 projectId=null
export interface SessionIndexEntry {        // SaaS 维护的跨机器会话索引（来自 worker 推送）
  workerId: string; sessionId: string; title: string; preview: string;
  status: SessionStatus; projectId: string | null; cwd: string;
  runtime?: AgentRuntime; model?: string;
  parentSessionId?: string | null; parentWorkerId?: string | null;
  linkName?: string | null; recap?: string | null; gitBranch?: string | null;
  createdAt: string; lastActivityAt: string;
}
/**
 * Account-level context auto-compaction. The worker turns this into pi's
 * `compaction` settings; `thresholdTokens` is an absolute context size (not a ratio) because
 * what overflows is a token count, and providers disagree about how many tokens a window holds.
 */
export interface AutoCompactSettings {
  enabled: boolean;
  /** Start compacting once the context estimate reaches this many tokens. */
  thresholdTokens: number;
  /** Keep roughly this many of the most recent tokens verbatim; older ones become a summary. */
  keepRecentTokens: number;
}
/** Defaults are what a new account gets and what a missing field falls back to. 300k is far below any
 *  modern window, so compaction runs while there is still room to summarize. */
export const DEFAULT_AUTO_COMPACT: AutoCompactSettings = { enabled: true, thresholdTokens: 300_000, keepRecentTokens: 20_000 };
export const AUTO_COMPACT_THRESHOLD_MIN = 20_000;
export const AUTO_COMPACT_THRESHOLD_MAX = 900_000;
export const AUTO_COMPACT_KEEP_MIN = 1_000;
export const AUTO_COMPACT_KEEP_MAX = 200_000;
/** Fill a partial/absent AutoCompactSettings with defaults and drop out-of-range numbers. */
export function normalizeAutoCompact(v: Partial<AutoCompactSettings> | null | undefined): AutoCompactSettings {
  const num = (n: unknown, d: number, min: number, max: number) =>
    (typeof n === 'number' && Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : d);
  return {
    enabled: typeof v?.enabled === 'boolean' ? v.enabled : DEFAULT_AUTO_COMPACT.enabled,
    thresholdTokens: num(v?.thresholdTokens, DEFAULT_AUTO_COMPACT.thresholdTokens, AUTO_COMPACT_THRESHOLD_MIN, AUTO_COMPACT_THRESHOLD_MAX),
    keepRecentTokens: num(v?.keepRecentTokens, DEFAULT_AUTO_COMPACT.keepRecentTokens, AUTO_COMPACT_KEEP_MIN, AUTO_COMPACT_KEEP_MAX),
  };
}
export type ApiProviderProtocol = 'anthropic-messages' | 'openai-completions' | 'openai-responses';
export interface ApiProviderModelConfig {
  id: string;
  name?: string;
  reasoning?: boolean;
  input?: Array<'text' | 'image'>;
  contextWindow?: number;
  maxTokens?: number;
}
/** Stored on SaaS per user account and pushed to the user's claimed workers via `authz` (never returned raw to clients). */
export interface AccountApiProviderSecret {
  id: string;
  name: string;
  api: ApiProviderProtocol;
  baseUrl: string;
  apiKey: string;
  enabled: boolean;
  models: ApiProviderModelConfig[];
}
/** Client-visible masked representation inside `AccountSettings.apiProviders`. */
export interface AccountApiProviderView {
  id: string;
  name: string;
  api: ApiProviderProtocol;
  baseUrl: string;
  hasKey: boolean;
  keyHint: string;
  enabled: boolean;
  models: ApiProviderModelConfig[];
}
/** PATCH mutation payload for one provider in `PATCH /api/settings { apiProviders }`. */
export interface AccountApiProviderPatch {
  id: string;
  name?: string;
  api?: ApiProviderProtocol;
  baseUrl?: string;
  /** Omitted = keep existing secret key; '' = clear key; non-empty = set new secret key. */
  apiKey?: string;
  enabled?: boolean;
  models?: ApiProviderModelConfig[];
  remove?: boolean;
}
export interface ApiProviderPreset {
  id: string;
  name: string;
  api: ApiProviderProtocol;
  baseUrl: string;
  placeholder: string;
  hint: string;
  defaultModels: ApiProviderModelConfig[];
}
export const BUILTIN_API_PROVIDER_PRESETS: readonly ApiProviderPreset[] = [
  {
    id: 'openrouter',
    name: 'OpenRouter',
    api: 'openai-completions',
    baseUrl: 'https://openrouter.ai/api/v1',
    placeholder: 'sk-or-v1-...',
    hint: '配置后自动解锁 OpenRouter 全部免费模型（openrouter-free/*）及下方已选付费模型',
    defaultModels: [
      { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4', reasoning: true, input: ['text', 'image'] },
      { id: 'google/gemini-2.5-pro', name: 'Gemini 2.5 Pro', reasoning: true, input: ['text', 'image'] },
      { id: 'openai/gpt-4.1', name: 'GPT-4.1', reasoning: false, input: ['text', 'image'] },
      { id: 'deepseek/deepseek-chat-v3-0324', name: 'DeepSeek V3', reasoning: false, input: ['text'] },
      { id: 'deepseek/deepseek-r1', name: 'DeepSeek R1', reasoning: true, input: ['text'] },
    ],
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    api: 'anthropic-messages',
    baseUrl: 'https://api.anthropic.com',
    placeholder: 'sk-ant-...',
    hint: 'Anthropic 官方 API 或兼容 Messages 协议网关',
    defaultModels: [
      { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', reasoning: true, input: ['text', 'image'] },
      { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', reasoning: true, input: ['text', 'image'] },
      { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', reasoning: true, input: ['text', 'image'] },
    ],
  },
  {
    id: 'openai',
    name: 'OpenAI',
    api: 'openai-completions',
    baseUrl: 'https://api.openai.com/v1',
    placeholder: 'sk-proj-...',
    hint: 'OpenAI 官方 API 或兼容 Chat Completions 协议网关',
    defaultModels: [
      { id: 'gpt-4.1', name: 'GPT-4.1', reasoning: false, input: ['text', 'image'] },
      { id: 'o4-mini', name: 'o4-mini', reasoning: true, input: ['text', 'image'] },
      { id: 'gpt-4.1-mini', name: 'GPT-4.1 Mini', reasoning: false, input: ['text', 'image'] },
    ],
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    api: 'openai-completions',
    baseUrl: 'https://api.deepseek.com',
    placeholder: 'sk-...',
    hint: 'DeepSeek 官方 API',
    defaultModels: [
      { id: 'deepseek-chat', name: 'DeepSeek V3 (Chat)', reasoning: false, input: ['text'] },
      { id: 'deepseek-reasoner', name: 'DeepSeek R1 (Reasoner)', reasoning: true, input: ['text'] },
    ],
  },
];

export function maskApiKey(raw: string | undefined): string {
  const k = (raw ?? '').trim();
  if (!k) return '';
  if (k.length <= 8) return `••••${k.slice(-2)}`;
  const prefix = k.slice(0, Math.min(6, Math.max(3, k.indexOf('-', 3) > 0 ? k.indexOf('-', 3) + 1 : 5)));
  return `${prefix}••••${k.slice(-4)}`;
}

export function toApiProviderView(p: AccountApiProviderSecret): AccountApiProviderView {
  const hasKey = Boolean(p.apiKey && p.apiKey.trim());
  return {
    id: p.id,
    name: p.name,
    api: p.api,
    baseUrl: p.baseUrl,
    hasKey,
    keyHint: hasKey ? maskApiKey(p.apiKey) : '',
    enabled: p.enabled,
    models: p.models,
  };
}

export function applyApiProviderPatches(
  current: readonly AccountApiProviderSecret[],
  patches: readonly AccountApiProviderPatch[],
): AccountApiProviderSecret[] {
  const byId = new Map<string, AccountApiProviderSecret>();
  for (const item of current) byId.set(item.id, { ...item, models: [...item.models] });

  for (const patch of patches) {
    const id = (patch.id ?? '').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '');
    if (!id || id.length > 64) throw new Error('provider id must be 1–64 chars of [a-z0-9._-]');
    if (patch.remove) {
      byId.delete(id);
      continue;
    }
    const preset = BUILTIN_API_PROVIDER_PRESETS.find((x) => x.id === id);
    const prev = byId.get(id);
    const api: ApiProviderProtocol =
      patch.api ?? prev?.api ?? preset?.api ?? 'openai-completions';
    if (api !== 'anthropic-messages' && api !== 'openai-completions' && api !== 'openai-responses') {
      throw new Error(`invalid provider api: ${String(api)}`);
    }
    const baseUrl = (patch.baseUrl ?? prev?.baseUrl ?? preset?.baseUrl ?? '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\/.+/i.test(baseUrl)) {
      throw new Error(`provider ${id}: baseUrl must start with http:// or https://`);
    }
    const name = (patch.name ?? prev?.name ?? preset?.name ?? id).trim().slice(0, 80) || id;
    const apiKey = patch.apiKey !== undefined ? patch.apiKey.trim() : (prev?.apiKey ?? '');
    const enabled = patch.enabled !== undefined ? Boolean(patch.enabled) : (prev?.enabled ?? true);
    const rawModels = patch.models !== undefined ? patch.models : (prev?.models ?? preset?.defaultModels ?? []);
    const seenModels = new Set<string>();
    const models: ApiProviderModelConfig[] = [];
    for (const m of rawModels) {
      const mid = (m?.id ?? '').trim();
      if (!mid || seenModels.has(mid)) continue;
      seenModels.add(mid);
      models.push({
        id: mid,
        ...(m.name?.trim() ? { name: m.name.trim() } : {}),
        ...(m.reasoning !== undefined ? { reasoning: Boolean(m.reasoning) } : {}),
        ...(Array.isArray(m.input) && m.input.length > 0 ? { input: m.input } : {}),
        ...(typeof m.contextWindow === 'number' && m.contextWindow > 0 ? { contextWindow: m.contextWindow } : {}),
        ...(typeof m.maxTokens === 'number' && m.maxTokens > 0 ? { maxTokens: m.maxTokens } : {}),
      });
    }
    byId.set(id, { id, name, api, baseUrl, apiKey, enabled, models });
  }
  return [...byId.values()];
}

// ---------- NoPear Hosted Apps (<app>-<space>.nopear.dev) ----------
export const APP_VISIBILITIES = ['owner', 'restricted', 'public'] as const;
export type AppVisibility = (typeof APP_VISIBILITIES)[number];
export const APP_LOG_LEVELS = ['info', 'warn', 'error'] as const;
export type AppLogLevel = (typeof APP_LOG_LEVELS)[number];

export interface HostedAppRelease {
  versionId: string;
  hasApi: boolean;
  fileCount: number;
  sizeBytes: number;
  note?: string;
  createdAt: string;
}

export interface HostedApp {
  id: string;
  slug: string;
  spaceSlug: string;
  title: string;
  description: string;
  url: string;
  visibility: AppVisibility;
  allowWorkspaceMembers: boolean;
  allowedEmails: string[];
  secretKeys: string[];
  enabled: boolean;
  activeVersionId: string | null;
  hasApi: boolean;
  releases: HostedAppRelease[];
  storageBytes: number;
  dbBytes: number;
  createdAt: string;
  updatedAt: string;
}

export interface HostedAppLogEntry {
  id: string;
  ts: string;
  level: AppLogLevel;
  method?: string;
  path?: string;
  status?: number;
  durationMs?: number;
  userEmail?: string | null;
  message: string;
}

export interface HostedAppPatch {
  title?: string;
  description?: string;
  visibility?: AppVisibility;
  allowWorkspaceMembers?: boolean;
  allowedEmails?: string[];
  secrets?: Record<string, string | null>;
  enabled?: boolean;
  rollbackToVersion?: string;
}

export interface HostedAppDeployInput {
  slug: string;
  title?: string;
  description?: string;
  indexHtml?: string;
  files?: Record<string, string>;
  apiCode?: string;
  bundleBase64?: string;
  visibility?: AppVisibility;
  allowWorkspaceMembers?: boolean;
  allowedEmails?: string[];
  secrets?: Record<string, string | null>;
  note?: string;
}

// ---------- NoPear Routines / Automations (24/7 Cloud Cron + Webhook + Linked Iteration Runs) ----------
export const ROUTINE_SESSION_MODES = ['spawn_child', 'new_session', 'reuse_session'] as const;
export type RoutineSessionMode = (typeof ROUTINE_SESSION_MODES)[number];
export const ROUTINE_TRIGGER_KINDS = ['schedule', 'manual', 'webhook'] as const;
export type RoutineTriggerKind = (typeof ROUTINE_TRIGGER_KINDS)[number];
export const ROUTINE_RUN_STATUSES = ['queued_offline', 'running', 'completed', 'failed'] as const;
export type RoutineRunStatus = (typeof ROUTINE_RUN_STATUSES)[number];

export interface Routine {
  id: string;
  name: string;
  prompt: string;
  enabled: boolean;
  /** Standard 5-field cron expression in `timezone` (e.g. `"0 9 * * *"`), or `null` for manual/webhook-only routines. */
  cronExpr: string | null;
  /** IANA timezone name (e.g. `"Asia/Shanghai"`). */
  timezone: string;
  workerId: string;
  projectId: string | null;
  cwd: string;
  runtime: AgentRuntime;
  model: string;
  thinking: ThinkingLevel;
  approvalMode: ApprovalMode;
  sessionMode: RoutineSessionMode;
  /** Anchor parent session ID on `workerId` when `sessionMode === 'spawn_child'`. */
  anchorSessionId: string | null;
  /** Most recent session ID created/reused by this routine. */
  lastSessionId: string | null;
  useWorktree: boolean;
  /** When true (default), if `workerId` is offline at scheduled time, dispatches 1 catch-up run once it comes online. */
  catchUpOffline: boolean;
  /** Secret webhook URL (`POST <publicUrl>/api/routines/webhook/<token>`). */
  webhookUrl: string;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastRunStatus: RoutineRunStatus | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RoutineRun {
  id: string;
  routineId: string;
  trigger: RoutineTriggerKind;
  status: RoutineRunStatus;
  workerId: string;
  sessionId: string | null;
  sessionTitle: string | null;
  summary: string | null;
  error: string | null;
  triggeredAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface RoutineCreateInput {
  name: string;
  prompt: string;
  workerId: string;
  enabled?: boolean;
  cronExpr?: string | null;
  timezone?: string;
  projectId?: string | null;
  cwd?: string;
  runtime?: AgentRuntime;
  model?: string;
  thinking?: ThinkingLevel;
  approvalMode?: ApprovalMode;
  sessionMode?: RoutineSessionMode;
  anchorSessionId?: string | null;
  useWorktree?: boolean;
  catchUpOffline?: boolean;
}

export interface RoutinePatch {
  name?: string;
  prompt?: string;
  workerId?: string;
  enabled?: boolean;
  cronExpr?: string | null;
  timezone?: string;
  projectId?: string | null;
  cwd?: string;
  runtime?: AgentRuntime;
  model?: string;
  thinking?: ThinkingLevel;
  approvalMode?: ApprovalMode;
  sessionMode?: RoutineSessionMode;
  anchorSessionId?: string | null;
  useWorktree?: boolean;
  catchUpOffline?: boolean;
}

// ---------- Cross-Session Project Activity & Delta Change Feed ----------
export const PROJECT_ACTIVITY_KINDS = [
  'git_commit',
  'worktree_edit',
  'memory_updated',
  'session_recap',
  'app_deployed',
] as const;
export type ProjectActivityKind = (typeof PROJECT_ACTIVITY_KINDS)[number];

export interface ProjectActivityCommit {
  sha: string;
  subject: string;
}

export interface ProjectActivityEvent {
  /** Monotonically increasing integer cursor within an account. */
  seq: number;
  /** Target project ID, or `null` for account-wide global events (e.g. global memory update). */
  projectId: string | null;
  kind: ProjectActivityKind;
  workerId: string | null;
  sessionId: string | null;
  sessionTitle?: string;
  linkName?: string;
  cwd?: string;
  gitBranch?: string;
  commits?: ProjectActivityCommit[];
  touchedPaths?: string[];
  summary: string;
  createdAt: string;
}

export interface ProjectActivityReport {
  projectId: string;
  kind: 'git_commit' | 'worktree_edit' | 'session_recap';
  sessionId: string;
  sessionTitle?: string;
  linkName?: string;
  cwd?: string;
  gitBranch?: string;
  commits?: ProjectActivityCommit[];
  touchedPaths?: string[];
  summary: string;
}

export interface AccountSettings {
  e2e: boolean;
  autoCompact: AutoCompactSettings;
  crossMachineSpawn?: boolean;
  /** Personal hosted-apps space slug (`https://<app>-<spaceSlug>.nopear.dev`). */
  spaceSlug?: string;
  /** Account-level NoPear API providers & masked key hints (shared across all machines of this account). */
  apiProviders?: AccountApiProviderView[];
}   // e2e / crossMachineSpawn 默认 false
export type ToolErrorCode = 'bad_request' | 'forbidden' | 'not_found' | 'too_large' | 'e2e_enabled' | 'machine_offline' | 'saas_unreachable' | 'timeout' | 'internal';
export interface ApiTokenInfo { id: string; label: string; createdAt: string; lastUsedAt: string | null }
export interface InstallCodeResult { code: string; command: string; expiresAt: string }
export type ToolOutcome = { ok: true; result: unknown } | { ok: false; error: { code: ToolErrorCode; message: string } };

export function memoryKey(scope: MemoryScope, projectId: string | null): string {
  if (scope === 'global') return 'global';
  if (!projectId) throw new Error('memoryKey: projectId is required for project scope');
  return `project:${projectId}`;
}
export function sessionIndexEntry(s: Session): SessionIndexEntry {
  return {
    workerId: s.workerId, sessionId: s.id, title: s.title, preview: s.preview, status: s.status,
    projectId: s.projectId ?? null, cwd: s.cwd,
    ...(s.runtime ? { runtime: s.runtime } : {}),
    ...(s.model ? { model: s.model } : {}),
    ...(s.parentSessionId ? { parentSessionId: s.parentSessionId } : {}),
    ...(s.parentWorkerId ? { parentWorkerId: s.parentWorkerId } : {}),
    ...(s.linkName ? { linkName: s.linkName } : {}),
    ...(s.recap ? { recap: s.recap } : {}),
    ...(s.gitBranch ? { gitBranch: s.gitBranch } : {}),
    createdAt: s.createdAt, lastActivityAt: s.lastActivityAt,
  };
}

// ---------- tool catalog (MCP + worker-native tools; one executor on SaaS) ----------
export type ToolName =
  | 'project_list' | 'project_get' | 'project_create' | 'project_update'
  | 'card_list' | 'card_create' | 'card_update' | 'card_move'
  | 'memory_get' | 'memory_update' | 'machine_list'
  | 'session_list' | 'session_history' | 'session_start' | 'session_send' | 'session_message' | 'session_recap' | 'session_stop' | 'session_wait' | 'session_tag'
  | 'app_list' | 'app_deploy' | 'app_update' | 'app_logs' | 'app_delete'
  | 'routine_list' | 'routine_create' | 'routine_update' | 'routine_run' | 'routine_delete'
  | 'project_feed';
/** Tools that need SaaS to read/write worker session data; unavailable while E2E is on. */
export const SESSION_CLASS_TOOLS: readonly ToolName[] = [
  'session_history', 'session_start', 'session_send', 'session_message', 'session_recap', 'session_stop', 'session_wait', 'session_tag',
];
export interface JsonObjectSchema {
  type: 'object'; properties: Record<string, JsonSchema>; required?: readonly string[]; additionalProperties?: false | JsonSchema; description?: string;
}
export interface JsonArraySchema {
  type: 'array'; items: JsonSchema; description?: string;
}
export type JsonSchema =
  | JsonObjectSchema
  | JsonArraySchema
  | { type: 'string' | 'number' | 'integer' | 'boolean'; enum?: readonly string[]; minimum?: number; maximum?: number; description?: string }
  | { type: readonly ['string', 'null']; description?: string };
export interface ToolDef { name: ToolName; description: string; parameters: JsonObjectSchema }

const str = (description?: string): JsonSchema => (description ? { type: 'string', description } : { type: 'string' });
const bool = (description?: string): JsonSchema => (description ? { type: 'boolean', description } : { type: 'boolean' });
const nullableStr = (description?: string): JsonSchema =>
  description ? { type: ['string', 'null'], description } : { type: ['string', 'null'] };
const strArray = (description?: string): JsonSchema =>
  ({ type: 'array', items: { type: 'string' }, ...(description ? { description } : {}) });
const strRecord = (valueSchema: JsonSchema, description?: string): JsonSchema =>
  ({ type: 'object', properties: {}, additionalProperties: valueSchema, ...(description ? { description } : {}) });
const obj = (properties: Record<string, JsonSchema>, required: readonly string[] = []): JsonObjectSchema =>
  ({ type: 'object', properties, required, additionalProperties: false });
const MEMORY_SCOPES: readonly MemoryScope[] = ['global', 'project'];
const PATH_DESC = '调用方机器上的项目绝对路径';

export const TOOL_CATALOG: readonly ToolDef[] = [
  { name: 'project_list', description: '列项目（含 paths、项目记忆前 200 字）', parameters: obj({}) },
  { name: 'project_get', description: '项目详情 + 项目记忆全文 + 各状态卡片计数', parameters: obj({ projectId: str() }, ['projectId']) },
  {
    name: 'project_create',
    description: '新建项目；path 记为 workerId（缺省为调用方机器）的路径（两者皆空时给 path → bad_request）',
    parameters: obj({ name: str(), description: str(), path: str(PATH_DESC), workerId: str('path 所属机器 ID（MCP 外部调用传 path 时必填）') }, ['name']),
  },
  {
    name: 'project_update',
    description: '修改项目；path 只改 workerId（缺省为调用方机器）那一项（两者皆空时给 path → bad_request）',
    parameters: obj({ projectId: str(), name: str(), description: str(), path: str(PATH_DESC), workerId: str('path 所属机器 ID（MCP 外部调用传 path 时必填）') }, ['projectId']),
  },
  {
    name: 'card_list',
    description: '列卡片（可按项目、状态、机器筛选）',
    parameters: obj({ projectId: str(), state: { type: 'string', enum: CARD_STATES }, workerId: str() }),
  },
  {
    name: 'card_create',
    description: '新建卡片，一律进收件箱',
    parameters: obj({ title: str(), body: str('需求描述（markdown）'), projectId: nullableStr() }, ['title']),
  },
  {
    name: 'card_update',
    description: '修改卡片标题/描述/项目，不改状态',
    parameters: obj({ cardId: str(), title: str(), body: str(), projectId: nullableStr() }, ['cardId']),
  },
  {
    name: 'card_move',
    description: '移动卡片到 inbox / queued / done；移到 queued 必须带 workerId（=派给该机器）；未给 order 时排到该列末尾',
    parameters: obj(
      { cardId: str(), state: { type: 'string', enum: CARD_MOVE_STATES }, workerId: str('移到 queued 时的执行机器'), order: { type: 'number' } },
      ['cardId', 'state'],
    ),
  },
  {
    name: 'memory_get',
    description: '读协作记忆（全局或项目）',
    parameters: obj({ scope: { type: 'string', enum: MEMORY_SCOPES }, projectId: nullableStr() }, ['scope']),
  },
  {
    name: 'memory_update',
    description: '写协作记忆；replace = 整体替换，append = 原内容末尾加换行后追加',
    parameters: obj(
      { scope: { type: 'string', enum: MEMORY_SCOPES }, projectId: nullableStr(), content: str(), mode: { type: 'string', enum: ['replace', 'append'] } },
      ['scope', 'content', 'mode'],
    ),
  },
  { name: 'machine_list', description: '机器 + 在线状态 + 各机器 running 状态的卡', parameters: obj({}) },
  {
    name: 'session_list',
    description: '跨机器会话索引（同 GET /api/sessions）；传 linkedOnly:true 时只返回当前会话所在派生树（父/子/兄弟/孙会话，含短代号 linkName、状态、分支与 recap）；E2E 开关下都可用',
    parameters: obj({
      projectId: str(), workerId: str(), q: str('标题/预览不区分大小写子串匹配'),
      linkedOnly: bool('仅列出与当前会话同一棵派生树的关联会话'),
      limit: { type: 'integer', minimum: 1, maximum: 500 },
    }),
  },
  {
    name: 'session_history',
    description: '读某台机器某个会话的历史消息（代理 messages.page）；sessionId 可传会话 ID 或关联会话短代号（如 "studio" / "top"），workerId 缺省时自动按索引或当前机器解析；返回 {messages:[{role, ts, text}]}；E2E 开启时不可用',
    parameters: obj({ workerId: str(), sessionId: str('目标 sessionId 或关联会话短代号 linkName'), limit: { type: 'integer', minimum: 1, maximum: PAGE_MAX } }, ['sessionId']),
  },
  {
    name: 'session_start',
    description: '在当前会话内「开卡」派生关联子会话（支持多层无限嵌套与跨会话自动互感）。两种模式：1) initiation="user_asked"（默认）：用户明确让开卡/新开子会话时立即拉起，在聊天流生成可点击的实时子会话卡；2) initiation="offer"：讨论中浮现独立大支线时先弹提案卡，由用户在卡上确认机器/引擎/worktree 后一键启动。workerId 缺省为当前机器（跨机器派活需开启「跨机器派生会话」）；同仓库并行改代码可传 useWorktree:true 自动建独立 git worktree 分支隔离；E2E 开启时不可用',
    parameters: obj({
      initiation: { type: 'string', enum: ['user_asked', 'offer'], description: 'user_asked=直接拉起子会话；offer=在聊天流展示提案卡交由用户一键确认启动' },
      workerId: str('目标机器 ID；缺省为当前会话所在机器'),
      title: str('子会话卡片标题（如 "推荐服务：榜单接口带上横版视频"）'),
      name: str('短代号 linkName（小写字母/数字/连字符，如 "feed-hot-video"、"studio"、"v2"），供关联会话互相感知与点对点发消息使用'),
      prompt: str('交给子会话的自包含任务说明（目标、涉及文件/目录、验收标准）'),
      background: str('从当前对话提炼的几句背景上下文，帮助子会话无缝衔接'),
      projectId: str(),
      cwd: str(),
      useWorktree: bool('是否在独立 git worktree 中启动，避免多张卡同时改同一工作目录产生未提交代码冲突'),
      branchName: str('useWorktree:true 时新建/检出的分支名（缺省用 name）'),
      sourceBranch: str('useWorktree:true 时的基线引用（如 "origin/main" 或 "HEAD"）'),
      runtime: { type: 'string', enum: AGENT_RUNTIMES },
      model: str(),
      approvalMode: { type: 'string', enum: APPROVAL_MODES },
    }, ['prompt']),
  },
  {
    name: 'session_send',
    description: '向已有会话追加消息或打回修改（代理 messages.send）；会话运行中时按 delivery（默认 followUp）入队，空闲时直接开启下一轮；返回 {queued}；E2E 开启时不可用',
    parameters: obj({
      workerId: str(), sessionId: str(), prompt: str(),
      delivery: { type: 'string', enum: ['followUp', 'steer'] },
    }, ['workerId', 'sessionId', 'prompt']),
  },
  {
    name: 'session_message',
    description: '给同一派生树（或账号下）的另一个关联会话发点对点同行消息（跨引擎、跨机器通用）：例如主会话拍板了新方向、接口变更或暂停某项工作，通知子卡/兄弟卡/父卡。to 可填短代号（如 "studio"、"top"、"v2"）或 sessionId；对方空闲时自动唤醒处理，运行中时按 delivery 入队；E2E 开启时不可用',
    parameters: obj({
      to: str('目标会话短代号 linkName（如 "studio"、"top"）、sessionId 或 "workerId/sessionId"'),
      summary: str('一句话消息主题（展示在聊天消息卡片标题上）'),
      message: str('完整同行消息正文（说明背景、用户原话或需要对方配合的改动，以及是否需要回复）'),
      delivery: { type: 'string', enum: ['followUp', 'steer'] },
    }, ['to', 'summary', 'message']),
  },
  {
    name: 'session_recap',
    description: '更新当前会话的一句话阶段结论（类似 wrap_up）：在完成一个里程碑、收尾或等待用户拍板时调用，父会话里的内联子会话卡和整棵关联树的实时状态雷达会立即同步显示这条结论；若需用户点选下一步，可同时传 ask 与 actions 渲染快捷操作卡；E2E 开启时不可用',
    parameters: obj({
      recap: str('1-2 句大白话阶段进展或收尾结论（做了什么、推到哪个分支/commit、还有什么待用户拍板）'),
      ask: str('可选：需要用户拍板确认的一句话问题'),
      actions: strArray('可选：提供给用户一键点击发送的快捷回复按钮文案列表（如 ["换吧", "先不换"]），首项为推荐项'),
    }, ['recap']),
  },
  {
    name: 'session_stop',
    description: '中断指定机器上正在运行的会话（代理 sessions.interrupt；已空闲时幂等返回 stopped:false）；E2E 开启时不可用',
    parameters: obj({ workerId: str(), sessionId: str() }, ['workerId', 'sessionId']),
  },
  {
    name: 'session_wait',
    description: '等待会话当前回合结束（idle/error 或出现待答提问），最长等待 timeoutMs（默认 15000，上限 25000），返回最新状态与最近消息摘要；E2E 开启时不可用',
    parameters: obj({
      workerId: str(), sessionId: str(),
      timeoutMs: { type: 'integer', minimum: 100, maximum: 25000 },
    }, ['workerId', 'sessionId']),
  },
  {
    name: 'session_tag',
    description: '给会话打/清项目标签（代理 sessions.update；projectId 为 null 清除）；E2E 开启时不可用',
    parameters: obj({ workerId: str(), sessionId: str(), projectId: nullableStr() }, ['workerId', 'sessionId', 'projectId']),
  },
  {
    name: 'app_list',
    description: '列出当前账号在 NoPear 云端托管的所有小程序（含访问地址 https://<app>-<space>.nopear.dev、Google 鉴权级别、版本与数据库占用）',
    parameters: obj({}),
  },
  {
    name: 'app_deploy',
    description: '将小程序一键部署或更新到 NoPear 云端（自动拥有 https://<slug>-<space>.nopear.dev 独立子域名、内置 Google OAuth 鉴权网关、按需 /api/* 隔离沙箱及独立 SQLite 数据库 env.db / env.kv）。可传本地目录 publicDir（如 "./dist"）+ 可选后端入口 apiEntry（如 "./api/index.ts"，Worker 会自动编译打包上传），或直接传内联 indexHtml / files / apiCode（export default { async fetch(req, env) }）。前端可请求同源 /__nopear/me 获取当前登录者邮箱，后端从 env.user / env.db / env.kv / env.secrets 读取能力',
    parameters: obj({
      slug: str('应用短标识（小写字母/数字/连字符，如 "dinner-signup"）'),
      title: str('展示名称'),
      description: str('一句话简介'),
      publicDir: str('调用方机器上的静态产物目录路径（相对当前会话 cwd 或绝对路径，如 "./dist"）'),
      apiEntry: str('调用方机器上的 /api/* 后端入口文件路径（支持 .ts/.js，导出 default { async fetch(req, env) }）'),
      indexHtml: str('免构建单页应用直接传入的 index.html 内容（与 publicDir 二选一）'),
      files: strRecord({ type: 'string' }, '免构建多文件文本映射，如 {"index.html":"...","app.js":"..."}'),
      apiCode: str('直接传入的 /api/* 后端 TS/ESM 代码（export default { async fetch(req, env) { ... } }）'),
      bundleBase64: str('由 Worker 自动打包生成的 gzip 归档 base64（通常无需手动填写）'),
      visibility: { type: 'string', enum: APP_VISIBILITIES, description: '访问权限：owner（仅自己，默认）/ restricted（指定成员或邮箱）/ public（公开访问）' },
      allowWorkspaceMembers: bool('visibility 为 restricted 时，是否允许所有 NoPear 白名单成员访问'),
      allowedEmails: strArray('visibility 为 restricted 时，额外允许访问的 Google 邮箱列表'),
      secrets: strRecord({ type: ['string', 'null'] }, '注入后端 env.secrets 的加密环境变量（传 null 删除某项）'),
      note: str('本次发版备注'),
    }, ['slug']),
  },
  {
    name: 'app_update',
    description: '修改已部署小程序的访问权限（owner / restricted / public）、白名单邮箱、加密环境变量 secrets、启停状态，或秒级回滚到指定历史版本（不丢 SQLite 数据）',
    parameters: obj({
      slug: str('应用短标识'),
      title: str(),
      description: str(),
      visibility: { type: 'string', enum: APP_VISIBILITIES },
      allowWorkspaceMembers: bool(),
      allowedEmails: strArray(),
      secrets: strRecord({ type: ['string', 'null'] }),
      enabled: bool('false 可临时停用访问'),
      rollbackToVersion: str('要回滚到的历史 versionId'),
    }, ['slug']),
  },
  {
    name: 'app_logs',
    description: '查看小程序 /api/* 沙箱最近的请求日志、console 输出与报错堆栈',
    parameters: obj({
      slug: str('应用短标识'),
      limit: { type: 'integer', minimum: 1, maximum: 200 },
      level: { type: 'string', enum: APP_LOG_LEVELS },
    }, ['slug']),
  },
  {
    name: 'app_delete',
    description: '下线并删除已托管的小程序（默认同时清理静态版本与 data.sqlite）',
    parameters: obj({
      slug: str('应用短标识'),
    }, ['slug']),
  },
  {
    name: 'routine_list',
    description: '列出当前账号的所有例行任务（Automations / Routines），含定时 Cron、下次执行时间、执行机器/引擎、会话组织模式、Webhook 触发地址及最近运行记录',
    parameters: obj({
      routineId: str('可选：传具体 routineId 则同时返回该例行任务最近的运行历史 runs'),
    }),
  },
  {
    name: 'routine_create',
    description: '创建云端 24/7 调度的例行任务（Automation / Routine）：支持按 5 段 Cron 表达式定时运行和外部 Webhook 触发。三种会话组织模式：1) sessionMode="spawn_child"（推荐每日迭代/实验巡检）：每次运行作为指定母会话（anchorSessionId，未传时若从会话内调用默认绑定当前会话）的关联子卡启动，天然在侧栏树聚合且跨天共享 <linked-sessions-reminder> 阶段结论；2) "new_session"：每次新建独立会话；3) "reuse_session"：每次在同一会话追加新一轮消息连续对比上下文',
    parameters: obj({
      name: str('例行任务名称（如 "搜推每日实验评估与配方迭代"）'),
      prompt: str('每次运行发给 Agent 的自包含任务指令（支持 {{date}}、{{datetime}}、{{trigger}}、{{payload}} 变量）'),
      workerId: str('执行机器 ID；从机器会话内调用时缺省为当前机器'),
      cronExpr: nullableStr('5 段 Cron 表达式（如每天早 9 点传 "0 9 * * *"，工作日 8:30 传 "30 8 * * 1-5"；仅手动或 Webhook 触发传 null）'),
      timezone: str('IANA 时区名（如 "Asia/Shanghai"，缺省为 Asia/Shanghai）'),
      enabled: bool('是否立即启用定时调度（默认 true）'),
      sessionMode: { type: 'string', enum: ROUTINE_SESSION_MODES, description: 'spawn_child=挂在母会话下派生每日子卡；new_session=每次新建独立会话；reuse_session=复用同一会话连续对话' },
      anchorSessionId: nullableStr('sessionMode="spawn_child" 时绑定的母会话 ID（缺省绑定当前调用会话或首跑自动建主线会话）'),
      projectId: nullableStr('关联项目 ID'),
      cwd: str('机器上的工作目录绝对路径（缺省取项目路径或当前会话 cwd）'),
      runtime: { type: 'string', enum: AGENT_RUNTIMES, description: '执行引擎（claude / codex / agy / pi / grok）' },
      model: str('指定模型 ID（缺省走该引擎默认模型）'),
      thinking: { type: 'string', enum: THINKING_LEVELS },
      approvalMode: { type: 'string', enum: APPROVAL_MODES, description: '无人值守建议默认 yolo 或 autoEdits' },
      useWorktree: bool('每次建新会话/子卡时是否自动切独立 git worktree 防冲突'),
      catchUpOffline: bool('机器离线错过定时点时，上线后是否自动补跑一次（默认 true）'),
    }, ['name', 'prompt']),
  },
  {
    name: 'routine_update',
    description: '修改已有例行任务的名称、提示词、Cron 定时规则、启停开关、执行机器/模型或会话模式',
    parameters: obj({
      routineId: str('例行任务 ID'),
      name: str(),
      prompt: str(),
      workerId: str(),
      cronExpr: nullableStr(),
      timezone: str(),
      enabled: bool(),
      sessionMode: { type: 'string', enum: ROUTINE_SESSION_MODES },
      anchorSessionId: nullableStr(),
      projectId: nullableStr(),
      cwd: str(),
      runtime: { type: 'string', enum: AGENT_RUNTIMES },
      model: str(),
      thinking: { type: 'string', enum: THINKING_LEVELS },
      approvalMode: { type: 'string', enum: APPROVAL_MODES },
      useWorktree: bool(),
      catchUpOffline: bool(),
    }, ['routineId']),
  },
  {
    name: 'routine_run',
    description: '立即手动触发一次例行任务运行（试跑验证或临时加跑一轮），返回本次创建的 run 与目标 sessionId',
    parameters: obj({
      routineId: str('例行任务 ID'),
      payload: str('可选：注入到本次运行 {{payload}} 的附加说明或实验参数 JSON'),
    }, ['routineId']),
  },
  {
    name: 'routine_delete',
    description: '删除指定的例行任务（已生成的历史会话保留不删）',
    parameters: obj({
      routineId: str('例行任务 ID'),
    }, ['routineId']),
  },
  {
    name: 'project_feed',
    description: '查询项目（及全局记忆）的跨会话实时变更流与活跃会话动态：包含同项目其他会话最近的 Git 提交、涉及模块目录、未提交代码改动、阶段结论 recap、项目/全局记忆增量更新及小程序发版记录；支持传 afterSeq 按游标增量拉取',
    parameters: obj({
      projectId: nullableStr('项目 ID；从会话内调用缺省自动取当前会话所属项目，传 null 仅查询全局记忆变更'),
      afterSeq: { type: 'integer', minimum: 0, description: '仅返回 seq > afterSeq 的增量变更事件' },
      includeGlobal: bool('查询指定项目时是否一并包含全局记忆变更（默认 true）'),
      limit: { type: 'integer', minimum: 1, maximum: 100, description: '返回的最大条数（默认 25，按时间从旧到新排序；截断时保留最新 N 条）' },
    }),
  },
];

function checkValue(key: string, schema: JsonSchema, v: unknown): string | null {
  if (Array.isArray(schema.type)) {
    return v === null || typeof v === 'string' ? null : `argument ${key} must be string or null`;
  }
  if (schema.type === 'array') {
    if (!Array.isArray(v)) return `argument ${key} must be array`;
    for (let i = 0; i < v.length; i++) {
      const err = checkValue(`${key}[${i}]`, schema.items, v[i]);
      if (err) return err;
    }
    return null;
  }
  if (schema.type === 'object') {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return `argument ${key} must be object`;
    return checkObject(schema, v as Record<string, unknown>, `${key}.`);
  }
  const s = schema as Extract<JsonSchema, { type: 'string' | 'number' | 'integer' | 'boolean' }>;
  const ok =
    s.type === 'integer' ? Number.isInteger(v)
      : s.type === 'number' ? typeof v === 'number' && Number.isFinite(v)
        : typeof v === s.type;
  if (!ok) return `argument ${key} must be ${s.type}`;
  if (s.enum && !s.enum.includes(v as string)) return `argument ${key} must be one of ${s.enum.join('|')}`;
  if (typeof v === 'number' && ((s.minimum !== undefined && v < s.minimum) || (s.maximum !== undefined && v > s.maximum))) {
    return `argument ${key} out of range`;
  }
  return null;
}
function checkObject(schema: JsonObjectSchema, args: Record<string, unknown>, prefix = ''): string | null {
  for (const k of schema.required ?? []) if (args[k] === undefined) return `missing required argument: ${prefix}${k}`;
  for (const [k, v] of Object.entries(args)) {
    const sub = Object.hasOwn(schema.properties, k) ? schema.properties[k] : undefined;
    if (!sub) {
      if (schema.additionalProperties === false) return `unknown argument: ${prefix}${k}`;
      if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        const err = checkValue(`${prefix}${k}`, schema.additionalProperties, v);
        if (err) return err;
      }
      continue;
    }
    if (v === undefined) continue;
    const err = checkValue(`${prefix}${k}`, sub, v);
    if (err) return err;
  }
  return null;
}
/** Validates tool arguments against TOOL_CATALOG's JSON Schema. null = valid, else a message. */
export function validateToolArgs(name: string, args: unknown): string | null {
  const def = TOOL_CATALOG.find((t) => t.name === name);
  if (!def) return `unknown tool: ${name}`;
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return 'arguments must be an object';
  return checkObject(def.parameters, args as Record<string, unknown>);
}

// ---------- errors ----------
export type ErrorCode = 'bad_request' | 'unauthorized' | 'not_found' | 'conflict' | 'too_large' | 'internal';
export interface RpcError { code: ErrorCode; message: string }

// ---------- Quota / Usage ----------
export interface QuotaItem {
  group: string;
  label: string;
  /** Remaining quota percentage (0–100). */
  remainingPct: number;
  /** Human-readable reset time if applicable (omitted when 100% full / not started). */
  resetsAt?: string;
}

export interface RuntimeQuota {
  runtime: 'agy' | 'claude' | 'codex';
  name: string;
  status: 'ok' | 'unavailable' | 'error';
  billingMode?: 'subscription' | 'api';
  items: QuotaItem[];
  note?: string;
  checkedAt: string;
}

export interface WorkerUsageResult {
  runtimes: RuntimeQuota[];
  checkedAt: string;
}

// ---------- Local ASR (SenseVoice Small) ----------
export interface AsrModelStatus {
  modelId: 'sensevoice-small';
  ready: boolean;
  downloading: boolean;
  /** Download progress percentage (0–100). */
  progressPct: number;
  downloadedBytes?: number;
  totalBytes?: number;
  sizeBytes?: number;
  modelDir?: string;
  error?: string;
}

export interface AsrTranscribeResult {
  text: string;
  rawText?: string;
  lang?: string;
  durationMs: number;
  elapsedMs: number;
}

// ---------- Design Canvas ----------
export interface DesignArtboard {
  id: string;
  title: string;
  subtitle?: string;
  width: number;
  height: number;
  html: string;
  updatedAt: string;
}

export interface SessionDesignDoc {
  sessionId: string;
  title?: string;
  artboards: DesignArtboard[];
  updatedAt: string;
}

// ---------- RPC catalog ----------
export type Empty = Record<string, never>;
interface SessionRef { sessionId: string }
export interface BinaryResult { bytes: Uint8Array; mediaType: string; name?: string }

export interface RpcCatalog {
  'worker.info': { args: Empty; result: WorkerInfo };
  'sessions.list': { args: { archived?: boolean; kinds?: SessionKind[] }; result: { sessions: Session[] } };
  'sessions.get': { args: SessionRef; result: { session: Session } };
  'sessions.create': {
    args: {
      text: string; clientMsgId: string; cwd?: string; title?: string; runtime?: AgentRuntime; model?: string; thinking?: ThinkingLevel; approvalMode?: ApprovalMode; attachments?: Attachment[];
      projectId?: string;
      parentSessionId?: string; parentWorkerId?: string;
      linkName?: string; recap?: string; gitBranch?: string;
      useWorktree?: boolean; branchName?: string; sourceBranch?: string;
      isDot?: boolean;
    };
    result: { session: Session };
  };
  'sessions.update': {
    args: SessionRef & {
      title?: string; pinned?: boolean; starred?: boolean; archived?: boolean; isDot?: boolean; runtime?: AgentRuntime; model?: string; thinking?: ThinkingLevel; approvalMode?: ApprovalMode;
      projectId?: string | null;
      linkName?: string | null; recap?: string | null; gitBranch?: string | null;
    };
    result: { session: Session };
  };
  'sessions.interrupt': { args: SessionRef; result: Empty };
  'sessions.resume': { args: SessionRef; result: Empty };
  'sessions.rewind': { args: SessionRef & { messageId: string }; result: { undoneText: string } };
  'sessions.fork': { args: SessionRef & { messageId?: string }; result: { session: Session } };
  'messages.page': { args: SessionRef & { before?: string; limit?: number }; result: { messages: Message[]; hasMore: boolean } };
  'messages.send': {
    args: SessionRef & { text: string; clientMsgId: string; attachments?: Attachment[]; delivery?: QueueDelivery };
    result: { queued: boolean };
  };
  /** Cancel a queued message (`id` = its clientMsgId); no longer queued (already delivered) → not_found. */
  'messages.queue.remove': { args: SessionRef & { id: string }; result: Empty };
  /** Edit a queued message's text and/or switch followUp ↔ steer (a switched item moves to the end of its new queue). */
  'messages.queue.update': { args: SessionRef & { id: string; text?: string; delivery?: QueueDelivery }; result: Empty };
  'prompts.answer': { args: SessionRef & { promptId: string; answers: Record<string, string>; note?: string }; result: Empty };
  /** Ask a `/btw` side question (see BtwAnswer); returns once accepted, the answer arrives as `btw` events. */
  'messages.btw': { args: SessionRef & { id: string; text: string }; result: Empty };
  'tasks.stop': { args: SessionRef & { taskId: string }; result: Empty };
  /**
   * Read-only conversation of a background run (or one of its steps), from `BackgroundTask.transcript` /
   * `TaskStep.transcript`. The newest `limit` messages (default 200); `hasMore` = older ones were left out.
   */
  'tasks.transcript': { args: SessionRef & TaskTranscriptRef & { limit?: number }; result: { messages: Message[]; hasMore: boolean; state?: TaskState } };
  'files.list': { args: SessionRef & { path?: string }; result: FileListing };
  'files.read': { args: SessionRef & { path: string }; result: BinaryResult };
  /** Machine-level directory picker: sub-directories only of an absolute path (or `~`, `~/x`); default = defaultCwd. */
  'dirs.list': { args: { path?: string; showHidden?: boolean }; result: FileListing };
  'blobs.get': { args: { hash: string }; result: BinaryResult };
  'memory.get': { args: Empty; result: { files: MemoryFile[] } };
  'memory.put': { args: { scope: MemoryScope; content: string }; result: { file: MemoryFile } };
  'models.syncOpenRouter': { args: Empty; result: { count: number; models: ModelInfo[] } };
  'models.getProviders': {
    args: Empty;
    result: {
      accountProviders: AccountApiProviderView[];
      localCandidates: AccountApiProviderView[];
    };
  };
  'models.putProviders': {
    args: { patches: AccountApiProviderPatch[]; importLocalIds?: string[] };
    result: { accountProviders: AccountApiProviderView[]; exportedSecrets?: AccountApiProviderSecret[] };
  };
  'models.probeChannel': {
    args: { baseUrl: string; apiKey?: string; providerId?: string };
    result: { models: string[] };
  };
  'usage.get': { args: { refresh?: boolean }; result: WorkerUsageResult };
  'asr.status': { args: Empty; result: AsrModelStatus };
  'asr.prepare': { args: Empty; result: AsrModelStatus };
  'asr.clear': { args: Empty; result: AsrModelStatus };
  'asr.transcribe': { args: { wavBase64: string; language?: string }; result: AsrTranscribeResult };
  'browser.clientResult': {
    args: { reqId: string; result: Record<string, unknown> };
    result: { ok: boolean };
  };
  'designs.get': {
    args: SessionRef;
    result: { doc: SessionDesignDoc };
  };
  'designs.put': {
    args: SessionRef & { title?: string; artboards: DesignArtboard[] };
    result: { doc: SessionDesignDoc };
  };
}
export type RpcOp = keyof RpcCatalog;
export type RpcArgs<O extends RpcOp> = RpcCatalog[O]['args'];
export type RpcResult<O extends RpcOp> = RpcCatalog[O]['result'];
export const BINARY_OPS = ['files.read', 'blobs.get'] as const satisfies readonly RpcOp[];
export type BinaryOp = (typeof BINARY_OPS)[number];
// Compile-time guard: BINARY_OPS must list exactly the ops whose result is a BinaryResult.
type OpsWithBinaryResult = { [O in RpcOp]: RpcResult<O> extends BinaryResult ? O : never }[RpcOp];
type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type AssertTrue<T extends true> = T;
export type __BinaryOpsMatchCatalog = AssertTrue<Equals<BinaryOp, OpsWithBinaryResult>>;
export function isBinaryOp(op: string): op is BinaryOp {
  return (BINARY_OPS as readonly string[]).includes(op);
}

// ---------- watch streams ----------
export type SessionEvent =
  | { type: 'snapshot'; cursor: string; session: Session; messages: Message[]; hasMore: boolean; prompts: Prompt[]; tasks: BackgroundTask[]; queue: QueueItem[] }
  | { type: 'message.upsert'; cursor: string; message: Message; replaces?: string }
  | { type: 'message.delta'; cursor: string; messageId: string; index: number; kind: 'text' | 'thinking'; text: string }
  | { type: 'messages.removed'; cursor: string; ids: string[] }
  | { type: 'session.updated'; cursor: string; session: Session }
  | { type: 'prompt.opened'; cursor: string; prompt: Prompt }
  | { type: 'prompt.closed'; cursor: string; promptId: string; reason: 'answered' | 'cancelled' | 'timeout' }
  | { type: 'tasks'; cursor: string; tasks: BackgroundTask[] }
  | { type: 'queue'; cursor: string; items: QueueItem[] }
  | { type: 'tool.progress'; cursor: string; toolCallId: string; text: string }
  | { type: 'btw'; cursor: string; btw: BtwAnswer };

export type MachineEvent =
  | { type: 'snapshot'; worker: WorkerInfo; sessions: Session[] }
  | { type: 'session.updated'; session: Session }
  | { type: 'session.removed'; sessionId: string }
  | { type: 'browser.request'; reqId: string; action: Record<string, unknown> };

export interface WatchCatalog {
  'session.watch': { args: { sessionId: string; cursor?: string }; event: SessionEvent };
  'machine.watch': { args: { clientBrowser?: boolean }; event: MachineEvent };
}
export type WatchOp = keyof WatchCatalog;
export type WatchArgs<W extends WatchOp> = WatchCatalog[W]['args'];
export type WatchEvent<W extends WatchOp> = WatchCatalog[W]['event'];

// ---------- E2E plaintext frame headers ----------
type OpArgs<O extends RpcOp | WatchOp> = O extends RpcOp ? RpcArgs<O> : O extends WatchOp ? WatchArgs<O> : never;
/** Discriminated by `op`: `args` is the args type of that RPC/watch op. */
export type RequestHeader = { [O in RpcOp | WatchOp]: { v: 3; rid: string; ts: number; op: O; args: OpArgs<O> } }[RpcOp | WatchOp];
export type ResponseHeader =
  | { ok: true; result?: unknown; mediaType?: string; name?: string }
  | { ok: false; error: RpcError };

// ---------- SaaS control plane ----------
export interface User { id: string; email: string }
export interface Client { clientPub: string; label: string; createdAt: string }
export interface Machine {
  workerId: string; label: string; workerPub: string; online: boolean; lastSeenAt: string | null; version: string;
  /** Present while online. */
  update?: MachineUpdate;
}
/**
 * Worker updates. `build` = content hash of the installer package the worker runs (absent: a source checkout,
 * which updates with git, not from here); `latest` = the package SaaS serves now. `self`: a one-line install
 * running as a launchd/systemd service (NOPEAR_AUTO_UPDATE≠0) can update itself on `POST /api/machines/:id/update`:
 * it downloads the new package, waits until no session is working, then restarts.
 */
export type WorkerUpdateState = 'downloading' | 'waiting' | 'restarting' | 'failed';
export interface MachineUpdate {
  build?: string; latest?: string; self: boolean;
  /** An update in progress (or the last one that failed); `message` e.g. how many sessions it waits for. */
  state?: WorkerUpdateState; message?: string;
}
/** `GET /update.sh`: update a one-line install in place (no install code; keeps worker/.env and all data). */
export const UPDATE_EXIT_CODE = 75;
export interface SaasConfig { googleEnabled: boolean; devLogin: boolean; publicUrl: string; previewEnabled?: boolean; appsEnabled?: boolean; appsDomain?: string | null }
export interface PreviewSessionResult { id: string; url: string; origin: string; port: number }
export interface ListeningPort { port: number; process?: string }
export interface PreviewEntry { id: string; port: number; origin: string; lastAccessAt: string }
export interface PreviewListResult { previews: PreviewEntry[]; listening: ListeningPort[] }
export interface BrowserTarget { cdpPort: number; targetId: string; title: string; url: string; managed: boolean }
export interface BrowserStatus { available: boolean; running: boolean; uiPort: number | null; cdpPort: number | null; targets: BrowserTarget[] }
/** Login allowlist (stored on SaaS; empty = disabled / open mode). Unrelated to the OAuth redirect allowlist. */
export type AllowlistRole = 'admin' | 'member';
export interface AllowlistEntry { email: string; role: AllowlistRole; addedBy: string; createdAt: string }
/** `GET /api/me`. Open mode: `role: null, allowlistEnabled: false`. */
export interface MeResult { user: User; role: AllowlistRole | null; allowlistEnabled: boolean }

// ---------- admin console (allowlist admins only; `/api/admin/*`) ----------
/**
 * Someone outside the allowlist signed in (verified Google email / dev login): instead of a bare rejection the
 * attempt is recorded for an admin to approve (→ allowlist) or reject. A rejected email stays rejected (later
 * attempts only bump `attempts`), so it never reappears as pending.
 */
export type AccessRequestStatus = 'pending' | 'rejected';
export interface AccessRequest { email: string; status: AccessRequestStatus; attempts: number; requestedAt: string; updatedAt: string }
/** A registered account as the admin sees it. `role` = allowlist role (null: not listed). */
export interface AdminUser {
  id: string; email: string; role: AllowlistRole | null; createdAt: string;
  /** Last authenticated request (coarse: refreshed at most every few minutes). */
  lastSeenAt: string | null;
  /** Disabled accounts cannot sign in, call the API, use API tokens, or connect their machines. */
  disabled: boolean;
  machines: number; machinesOnline: number; sessions: number; apiTokens: number;
}
/** Every registered machine across accounts; unclaimed ones have `ownerId: null`. */
export interface AdminMachine {
  workerId: string; label: string; ownerId: string | null; ownerEmail: string | null;
  version: string; online: boolean; lastSeenAt: string | null; createdAt: string;
}
export interface AdminOverview {
  users: number; disabledUsers: number; allowlist: number; pendingRequests: number;
  machines: number; machinesOnline: number; sessions: number; cards: number;
  /** New accounts per UTC day, last 30 days, oldest first; days without signups are included with 0. */
  signups: { date: string; count: number }[];
}
export type SaasEvent =
  | { type: 'machines'; machines: Machine[] }
  | { type: 'machine.updated'; machine: Machine }
  | { type: 'machine.removed'; workerId: string }
  | { type: 'project.updated'; project: Project } | { type: 'project.removed'; projectId: string }
  | { type: 'card.updated'; card: Card }          | { type: 'card.removed'; cardId: string }
  | { type: 'memory.updated'; memory: MemoryDoc }
  | { type: 'session.indexed'; workerId: string; full: boolean; sessions: SessionIndexEntry[]; removed: string[] }
  | { type: 'settings.updated'; settings: AccountSettings }
  | { type: 'app.updated'; app: HostedApp }
  | { type: 'app.removed'; appId: string }
  | { type: 'routine.updated'; routine: Routine }
  | { type: 'routine.removed'; routineId: string };
export interface SaasErrorBody { error: { code: string; message: string } }

// ---------- worker <-> SaaS tunnel frames (JSON text frames) ----------
// payload = b64url ciphertext, or b64url plaintext frame when `plain: true` (E2E off).
export type WorkerToSaas =
  | { t: 'hello'; version: string; label: string; claimTokenHash?: string; build?: string; selfUpdate?: boolean }
  | { t: 'update.state'; state: WorkerUpdateState; message?: string }
  | { t: 'rpc.res'; id: string; payload: string; plain?: true }
  | { t: 'rpc.err'; id: string; status: 400 | 401; code: 'bad_request' | 'unauthorized'; message: string }
  | { t: 'watch.data'; id: string; payload: string; plain?: true }
  | { t: 'watch.end'; id: string; code?: string }
  | { t: 'index'; full: boolean; sessions: SessionIndexEntry[]; removed: string[] }
  | { t: 'project.activity'; report: ProjectActivityReport }
  | { t: 'card.state'; cardId: string; state: 'running' | 'review'; sessionId?: string; error?: string }
  | { t: 'tool'; id: string; name: ToolName; args: Record<string, unknown>; sessionId?: string }
  | { t: 'proxy.res'; id: string; status: number; statusMessage?: string; headers: [string, string][] }
  | { t: 'proxy.res.body'; id: string; data: string }
  | { t: 'proxy.res.end'; id: string }
  | { t: 'proxy.err'; id: string; status: number; message: string }
  | { t: 'proxy.ws.opened'; id: string; protocol?: string; headers?: [string, string][] }
  | { t: 'proxy.ws.data'; id: string; data: string; binary?: boolean }
  | { t: 'proxy.ws.close'; id: string; code?: number; reason?: string }
  | { t: 'proxy.ws.err'; id: string; status: number; message: string }
  | { t: 'proxy.ports.res'; id: string; ports: ListeningPort[] }
  | { t: 'proxy.browser.res'; id: string; status?: BrowserStatus; error?: string }
  | { t: 'ping' }
  | { t: 'pong' };
export type SaasToWorker =
  | {
      t: 'authz';
      claimed: boolean;
      userId?: string;
      clients: ClientAuthz[];
      e2e: boolean;
      autoCompact?: AutoCompactSettings;
      apiProviders?: AccountApiProviderSecret[];
    }
  | { t: 'rpc'; id: string; clientPub: string; payload: string; plain?: true }
  | { t: 'watch'; id: string; clientPub: string; payload: string; plain?: true }
  | { t: 'watch.cancel'; id: string }
  | { t: 'tool.res'; id: string; result?: unknown; error?: { code: ToolErrorCode; message: string } }
  | { t: 'cards'; cards: Card[] }
  | { t: 'projects.changed' }
  | { t: 'memories.changed'; scope: MemoryScope; projectId: string | null }
  /** Update yourself (see MachineUpdate). */
  | { t: 'update' }
  | { t: 'proxy.req'; id: string; port: number; method: string; path: string; headers: [string, string][] }
  | { t: 'proxy.req.body'; id: string; data: string }
  | { t: 'proxy.req.end'; id: string }
  | { t: 'proxy.abort'; id: string }
  | { t: 'proxy.ws.open'; id: string; port: number; path: string; headers: [string, string][] }
  | { t: 'proxy.ws.data'; id: string; data: string; binary?: boolean }
  | { t: 'proxy.ws.close'; id: string; code?: number; reason?: string }
  | { t: 'proxy.ports'; id: string }
  | { t: 'proxy.browser'; id: string; action: 'status' | 'ensure' | 'stop' }
  | { t: 'ping' }
  | { t: 'pong' };
export interface WorkerRegisterRequest { workerId: string; workerPub: string; secretHash: string; installCode?: string }
export interface WorkerRegisterResponse { platformPub: string }
