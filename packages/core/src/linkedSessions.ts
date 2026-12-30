// Shared Linked Sessions (内联开卡 / 多级关联会话树 / 自动互感雷达 / 跨卡点对点消息) domain logic.
// Pure TypeScript shared across Web, macOS, Chrome Extension, Mobile, SaaS, and Worker.
import {
  sessionKey,
  type AgentRuntime,
  type ApprovalMode,
  type Session,
  type SessionIndexEntry,
  type SessionStatus,
} from '@nopear/protocol';
import { stripProjectActivityReminder } from './projectActivity';

export const LINKED_SESSIONS_REMINDER_OPEN = '<linked-sessions-reminder>';
export const LINKED_SESSIONS_REMINDER_CLOSE = '</linked-sessions-reminder>';

export const PEER_MESSAGE_OPEN_PREFIX = '<peer-session-message';
export const PEER_MESSAGE_CLOSE = '</peer-session-message>';

export const LINKED_SESSIONS_SYSTEM_GUIDE = [
  '# 关联子会话开卡与多卡协同（Linked Sessions）',
  '当前会话原生支持在对话中「开卡」派生关联子会话（支持多层嵌套、跨机器/跨引擎协同、自动互相感知与跨卡传话）：',
  '1. **直接开卡（`session_start`, `initiation: "user_asked"`）**：当用户说“开个卡…”、“新开个子会话…”或要求把某项任务拆到独立子会话并行推进时，立即调用 `session_start`（填好清晰的 `title`、简短英文代号 `name` 如 `"studio"` / `"feed-video"`、自包含的 `prompt` 以及从当前对话提炼的 `background`；若多张卡同时修改同一 Git 仓库代码，传 `useWorktree: true` 自动建独立分支目录防冲突），开完用一句话告知用户并结束当前支线动作，不要在本会话重复执行子卡的任务。',
  '2. **主动提案开卡（`session_start`, `initiation: "offer"`）**：当讨论中衍生出一个适合拆出去独立跟进的支线话题，而用户尚未明确拍板开卡时，可调用 `session_start` 并设 `initiation: "offer"`，聊天界面会渲染一张可配置机器/引擎/Worktree 的提案卡供用户一键启动。',
  '3. **跨卡点对点捎话（`session_message`）**：当用户在当前会话做出了影响其他关联卡的决定（如改技术方案、暂停某功能、接口变更），直接调 `session_message`（`to` 填对方的短代号 `name` 或 `sessionId`）把背景与要求同步过去。',
  '4. **阶段小结回传（`session_recap`）**：如果你本身是被派生的子会话，在完成一个关键阶段或收尾时调用 `session_recap` 写 1-2 句大白话结论（如需用户一键点选下一步，可同时传 `ask` 与 `actions` 选项数组），父会话卡片与整棵关联树会实时显示你的最新进展。',
  '5. **云端定时例行任务（`routine_create` / `routine_list` / `routine_update` / `routine_run` / `routine_delete`）**：当用户希望把某项工作（如推荐系统每日实验评估、线上数据巡检、数仓归档触发跑分）设为每天/每周定时自动运行或由 Webhook 触发时，直接调用 `routine_create`（推荐 `sessionMode: "spawn_child"` 挂在主会话下每日自动派生子卡，跨天自动感知前序结论）。',
  '6. **跨会话项目感知与架构变更同步（`project_feed` / `memory_update` / `session_recap`）**：系统会通过 `<project-activity-reminder>` 自动向你推送同项目其他会话的新提交、未提交改动、阶段结论及记忆更新。当你在本会话修改了共享协议/Schema/接口契约/环境变量/部署架构时，主动调用 `memory_update(scope: "project", ...)` 或 `session_recap` 沉淀结论，其他并行会话会在下一轮立即收到增量通知；遇到并行同目录提醒或可能冲突的改动时，先用 `git status`、`project_feed` 或 `session_history` 对齐。',
].join('\n');

/** Sanitize or derive a short kebab-case handle (`linkName`) for a linked session card. */
export function sanitizeLinkName(raw: string | undefined | null, fallbackTitle?: string): string | undefined {
  const clean = (s: string) =>
    s
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 32);

  if (typeof raw === 'string' && raw.trim()) {
    const out = clean(raw);
    if (out) return out;
  }
  if (typeof fallbackTitle === 'string' && fallbackTitle.trim()) {
    const ascii = fallbackTitle
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 24);
    if (ascii.length >= 2) return ascii;
  }
  return undefined;
}

/** Strip `<linked-sessions-reminder>` and `<project-activity-reminder>` blocks from display text. */
export function stripLinkedSessionsReminder(text: string): string {
  let out = stripProjectActivityReminder(text);
  if (!out.includes(LINKED_SESSIONS_REMINDER_OPEN)) return out;
  for (;;) {
    const start = out.indexOf(LINKED_SESSIONS_REMINDER_OPEN);
    if (start < 0) break;
    const end = out.indexOf(LINKED_SESSIONS_REMINDER_CLOSE, start);
    if (end < 0) break;
    const before = out.slice(0, start).trimEnd();
    const after = out.slice(end + LINKED_SESSIONS_REMINDER_CLOSE.length).trimStart();
    out = before && after ? `${before}\n\n${after}` : before || after;
  }
  return out;
}

export interface PeerSessionMessageView {
  fromName: string;
  fromSessionId?: string;
  fromWorkerId?: string;
  summary: string;
  message: string;
}

function escapeXmlAttr(v: string): string {
  return v
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function unescapeXmlAttr(v: string): string {
  return v
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** Wrap a peer-to-peer message sent via `session_message` so both the target Agent and UI recognize it cleanly. */
export function formatPeerSessionMessage(input: PeerSessionMessageView): string {
  const attrs = [
    `from="${escapeXmlAttr(input.fromName.trim() || 'peer')}"`,
    ...(input.fromSessionId ? [`fromSessionId="${escapeXmlAttr(input.fromSessionId)}"`] : []),
    ...(input.fromWorkerId ? [`fromWorkerId="${escapeXmlAttr(input.fromWorkerId)}"`] : []),
    `summary="${escapeXmlAttr(input.summary.trim())}"`,
  ].join(' ');
  return `${PEER_MESSAGE_OPEN_PREFIX} ${attrs}>\n${input.message.trim()}\n${PEER_MESSAGE_CLOSE}`;
}

/** Parse `<peer-session-message ...>...</peer-session-message>` from a `role: 'user'` message text, if present. */
export function parsePeerSessionMessage(rawText: string): PeerSessionMessageView | null {
  const cleaned = stripLinkedSessionsReminder(rawText).trim();
  if (!cleaned.startsWith(PEER_MESSAGE_OPEN_PREFIX)) return null;
  const tagEnd = cleaned.indexOf('>');
  const closeIdx = cleaned.lastIndexOf(PEER_MESSAGE_CLOSE);
  if (tagEnd < 0 || closeIdx < tagEnd) return null;
  const attrStr = cleaned.slice(PEER_MESSAGE_OPEN_PREFIX.length, tagEnd);
  const readAttr = (name: string): string | undefined => {
    const m = new RegExp(`${name}="([^"]*)"`).exec(attrStr);
    return m ? unescapeXmlAttr(m[1]!) : undefined;
  };
  const fromName = readAttr('from') || '关联会话';
  const summary = readAttr('summary') || '';
  const fromSessionId = readAttr('fromSessionId') || undefined;
  const fromWorkerId = readAttr('fromWorkerId') || undefined;
  const message = cleaned.slice(tagEnd + 1, closeIdx).trim();
  return {
    fromName,
    ...(fromSessionId ? { fromSessionId } : {}),
    ...(fromWorkerId ? { fromWorkerId } : {}),
    summary,
    message,
  };
}

/** Format the initial user prompt delivered to a newly spawned child session when `background` is provided. */
export function formatChildSessionPrompt(opts: {
  prompt: string;
  background?: string;
  parentTitle?: string;
  parentLinkName?: string;
  parentSessionId?: string;
  parentWorkerId?: string;
}): string {
  const bg = opts.background?.trim();
  if (!bg) return opts.prompt.trim();
  const parentTag = [
    opts.parentLinkName ? `\`${opts.parentLinkName}\`` : '',
    opts.parentTitle ? `「${opts.parentTitle}」` : '',
    opts.parentSessionId ? `(${opts.parentSessionId})` : '',
  ]
    .filter(Boolean)
    .join(' ');
  const header = parentTag ? `背景（来自父会话 ${parentTag}）：` : '背景（来自父会话）：';
  return `${header}\n${bg}\n\n---\n\n${opts.prompt.trim()}`;
}

export interface LinkedSessionNode {
  workerId: string;
  sessionId: string;
  key: string;
  handle: string;
  title: string;
  status: SessionStatus;
  cwd: string;
  runtime?: AgentRuntime;
  model?: string;
  parentSessionId?: string | null;
  parentWorkerId?: string | null;
  parentKey?: string;
  parentHandle?: string;
  gitBranch?: string | null;
  recap?: string | null;
  preview?: string;
  createdAt: string;
  lastActivityAt: string;
  depth: number;
}

/**
 * Given all known `SessionIndexEntry` records for an account and a reference session `{ workerId, sessionId }`,
 * resolves the entire connected family tree (root + all descendants at any depth, ordered pre-order DFS by `createdAt`).
 */
export function resolveLinkedSessionFamily(
  entries: readonly SessionIndexEntry[],
  selfRef: { workerId: string; sessionId: string },
): LinkedSessionNode[] {
  const byKey = new Map<string, SessionIndexEntry>();
  const bySessionId = new Map<string, SessionIndexEntry>();
  for (const e of entries) {
    const k = sessionKey(e.workerId, e.sessionId);
    byKey.set(k, e);
    if (!bySessionId.has(e.sessionId)) bySessionId.set(e.sessionId, e);
  }

  const selfKey = sessionKey(selfRef.workerId, selfRef.sessionId);
  const selfEntry = byKey.get(selfKey) ?? bySessionId.get(selfRef.sessionId);
  if (!selfEntry) return [];

  const parentEntryOf = (e: SessionIndexEntry): SessionIndexEntry | undefined => {
    if (!e.parentSessionId) return undefined;
    const pKey = sessionKey(e.parentWorkerId || e.workerId, e.parentSessionId);
    if (pKey === sessionKey(e.workerId, e.sessionId)) return undefined;
    return byKey.get(pKey) ?? bySessionId.get(e.parentSessionId);
  };

  // 1. Climb to the root of this family tree (cycle-safe)
  let root = selfEntry;
  const seenUp = new Set<string>([sessionKey(root.workerId, root.sessionId)]);
  for (;;) {
    const p = parentEntryOf(root);
    if (!p) break;
    const pk = sessionKey(p.workerId, p.sessionId);
    if (seenUp.has(pk)) break;
    seenUp.add(pk);
    root = p;
  }

  // 2. Build parent -> children adjacency across all entries
  const childrenMap = new Map<string, SessionIndexEntry[]>();
  for (const e of byKey.values()) {
    const p = parentEntryOf(e);
    if (!p) continue;
    const pk = sessionKey(p.workerId, p.sessionId);
    let arr = childrenMap.get(pk);
    if (!arr) {
      arr = [];
      childrenMap.set(pk, arr);
    }
    arr.push(e);
  }
  for (const arr of childrenMap.values()) {
    arr.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.sessionId.localeCompare(b.sessionId));
  }

  // 3. Assign unique, readable handles within the family (`top` for unnamed root, `linkName` or `card-N` for unnamed children)
  const usedHandles = new Set<string>();
  const handleByKey = new Map<string, string>();
  let autoIdx = 1;
  const assignHandle = (e: SessionIndexEntry, isRoot: boolean): string => {
    const base =
      (e.linkName && e.linkName.trim()) ||
      (isRoot ? 'top' : sanitizeLinkName(undefined, e.title) || `card-${autoIdx++}`);
    let candidate = base;
    let suffix = 2;
    while (usedHandles.has(candidate)) {
      candidate = `${base}-${suffix++}`;
    }
    usedHandles.add(candidate);
    const k = sessionKey(e.workerId, e.sessionId);
    handleByKey.set(k, candidate);
    return candidate;
  };

  const out: LinkedSessionNode[] = [];
  const visited = new Set<string>();
  const walk = (e: SessionIndexEntry, depth: number, parentKey?: string) => {
    const k = sessionKey(e.workerId, e.sessionId);
    if (visited.has(k)) return;
    visited.add(k);
    const handle = assignHandle(e, depth === 0);
    out.push({
      workerId: e.workerId,
      sessionId: e.sessionId,
      key: k,
      handle,
      title: e.title,
      status: e.status,
      cwd: e.cwd,
      runtime: e.runtime,
      model: e.model,
      parentSessionId: e.parentSessionId,
      parentWorkerId: e.parentWorkerId,
      parentKey,
      parentHandle: parentKey ? handleByKey.get(parentKey) : undefined,
      gitBranch: e.gitBranch,
      recap: e.recap,
      preview: e.preview,
      createdAt: e.createdAt,
      lastActivityAt: e.lastActivityAt,
      depth,
    });
    for (const child of childrenMap.get(k) ?? []) {
      walk(child, depth + 1, k);
    }
  };
  walk(root, 0);
  return out;
}

/**
 * Resolve a target session specifier `to` (`linkName` handle like `"studio"` / `"top"`, `sessionId`, or `"workerId/sessionId"`),
 * prioritizing the caller's own linked family tree before falling back to all account sessions.
 */
export function resolveLinkedTarget(
  entries: readonly SessionIndexEntry[],
  callerRef: { workerId: string; sessionId: string } | null,
  to: string,
): SessionIndexEntry | null {
  const needle = to.trim();
  if (!needle) return null;
  const lower = needle.toLowerCase();

  if (callerRef) {
    const family = resolveLinkedSessionFamily(entries, callerRef);
    const hit = family.find(
      (n) =>
        n.handle.toLowerCase() === lower ||
        n.sessionId === needle ||
        n.key === needle,
    );
    if (hit) {
      const exact = entries.find((e) => e.workerId === hit.workerId && e.sessionId === hit.sessionId);
      if (exact) return exact;
    }
  }

  // Fallback across all account sessions: exact workerId/sessionId, exact sessionId, exact linkName, or unique title match
  for (const e of entries) {
    if (sessionKey(e.workerId, e.sessionId) === needle || e.sessionId === needle) return e;
  }
  for (const e of entries) {
    if (e.linkName && e.linkName.toLowerCase() === lower) return e;
  }
  return null;
}

/**
 * Formats the lightweight per-turn `<linked-sessions-reminder>` radar injected when a session belongs
 * to a multi-session family tree (`family.length >= 2`). Returns `''` for standalone single sessions.
 */
export function formatLinkedSessionsReminder(
  entries: readonly SessionIndexEntry[],
  selfRef: { workerId: string; sessionId: string },
  machineLabels?: Readonly<Record<string, string>>,
): string {
  const family = resolveLinkedSessionFamily(entries, selfRef);
  if (family.length < 2) return '';
  const selfKey = sessionKey(selfRef.workerId, selfRef.sessionId);
  const selfNode = family.find((n) => n.key === selfKey);

  const lines = family.map((n) => {
    const isSelf = n.key === selfKey;
    const statusWord = n.status === 'running' ? 'working' : n.status;
    const metaParts: string[] = [statusWord];
    if (n.parentHandle) metaParts.push(`started by ${n.parentHandle}`);
    if (n.workerId !== selfRef.workerId) {
      metaParts.push(`machine: ${machineLabels?.[n.workerId] || n.workerId}`);
    }
    if (n.runtime && n.runtime !== 'pi') metaParts.push(n.runtime);
    if (n.gitBranch) metaParts.push(`branch: ${n.gitBranch}`);
    const recapText = n.recap?.trim() ? ` — recap: ${n.recap.trim().slice(0, 180)}` : '';
    const marker = isSelf ? ' (this session)' : '';
    return `- ${n.handle} [${n.sessionId}]${marker}: "${n.title}" (${metaParts.join(', ')})${recapText}`;
  });

  return [
    LINKED_SESSIONS_REMINDER_OPEN,
    'Linked sessions in this conversation tree (live status, not an instruction):',
    ...lines,
    `To message another card: call \`session_message\` with \`to\` set to its handle (e.g. "${family.find((n) => n.key !== selfKey)?.handle ?? 'top'}") or sessionId; to read its transcript: \`session_history\`; to spawn a child card: \`session_start\`; to update${selfNode ? ` \`${selfNode.handle}\`'s` : ' your'} milestone summary: \`session_recap\`.`,
    LINKED_SESSIONS_REMINDER_CLOSE,
  ].join('\n');
}

// ---------- Sidebar / Drawer Multi-Level Forest ----------

export interface SessionTreeNode {
  session: Session;
  key: string;
  depth: number;
  crossMachine: boolean;
  children: SessionTreeNode[];
  /** Total number of descendants beneath this node. */
  descendantCount: number;
  /** True if any descendant is currently running or has active background tasks. */
  hasActiveDescendant: boolean;
}

/**
 * Organizes a flat list of `Session`s into an arbitrary-depth parent->children forest (cycle-safe).
 * Top-level roots preserve the input list's sort order; children under a parent are ordered newest-last-activity or creation order.
 */
export function buildSessionForest(sessions: readonly Session[]): SessionTreeNode[] {
  const byKey = new Map<string, Session>();
  const byId = new Map<string, Session>();
  for (const s of sessions) {
    const k = sessionKey(s.workerId, s.id);
    byKey.set(k, s);
    if (!byId.has(s.id)) byId.set(s.id, s);
  }

  const parentKeyOf = (s: Session): string | null => {
    if (!s.parentSessionId) return null;
    const selfK = sessionKey(s.workerId, s.id);
    const candidateK = sessionKey(s.parentWorkerId ?? s.workerId, s.parentSessionId);
    if (candidateK !== selfK && byKey.has(candidateK)) return candidateK;
    const fallback = byId.get(s.parentSessionId);
    if (fallback) {
      const fk = sessionKey(fallback.workerId, fallback.id);
      if (fk !== selfK) return fk;
    }
    return null;
  };

  // Detect cycles: verify walking up from `s` terminates without revisiting `selfK`
  const resolvedParent = new Map<string, string>();
  for (const s of sessions) {
    const selfK = sessionKey(s.workerId, s.id);
    const pk = parentKeyOf(s);
    if (!pk) continue;
    let cur: string | null = pk;
    const seen = new Set<string>([selfK]);
    let cycle = false;
    while (cur) {
      if (seen.has(cur)) {
        cycle = true;
        break;
      }
      seen.add(cur);
      const pSess = byKey.get(cur);
      cur = pSess ? parentKeyOf(pSess) : null;
    }
    if (!cycle) resolvedParent.set(selfK, pk);
  }

  const childrenMap = new Map<string, Session[]>();
  for (const s of sessions) {
    const selfK = sessionKey(s.workerId, s.id);
    const pk = resolvedParent.get(selfK);
    if (!pk) continue;
    let arr = childrenMap.get(pk);
    if (!arr) {
      arr = [];
      childrenMap.set(pk, arr);
    }
    arr.push(s);
  }

  const buildNode = (s: Session, depth: number, parentWorkerId?: string): SessionTreeNode => {
    const k = sessionKey(s.workerId, s.id);
    const rawKids = childrenMap.get(k) ?? [];
    const children = rawKids.map((c) => buildNode(c, depth + 1, s.workerId));
    let descendantCount = 0;
    let hasActiveDescendant = false;
    for (const ch of children) {
      descendantCount += 1 + ch.descendantCount;
      if (ch.session.status === 'running' || (ch.session.taskCount ?? 0) > 0 || ch.hasActiveDescendant) {
        hasActiveDescendant = true;
      }
    }
    return {
      session: s,
      key: k,
      depth,
      crossMachine: depth > 0 && parentWorkerId !== undefined && parentWorkerId !== s.workerId,
      children,
      descendantCount,
      hasActiveDescendant,
    };
  };

  const roots: SessionTreeNode[] = [];
  for (const s of sessions) {
    const selfK = sessionKey(s.workerId, s.id);
    if (!resolvedParent.has(selfK)) {
      roots.push(buildNode(s, 0));
    }
  }
  return roots;
}

// ---------- Inline Chat Card Parser (`session_start` across all runtimes) ----------

export interface LinkedSessionCardModel {
  mode: 'spawning' | 'spawned' | 'offer' | 'error';
  initiation: 'user_asked' | 'offer';
  title: string;
  linkName?: string;
  prompt: string;
  background?: string;
  workerId?: string;
  sessionId?: string;
  proposalId?: string;
  projectId?: string;
  cwd?: string;
  useWorktree?: boolean;
  branchName?: string;
  sourceBranch?: string;
  gitBranch?: string;
  runtime?: AgentRuntime;
  model?: string;
  approvalMode?: ApprovalMode;
  errorMessage?: string;
}

/**
 * Recognizes `session_start` tool calls across all Agent runtimes (`session_start`, `mcp__nopear__session_start`,
 * `MCP Tool session_start`, `nopear:session_start`, `{ ToolName: "session_start" }`) and extracts a typed card view-model.
 */
export function parseLinkedSessionToolCall(
  toolName: string,
  rawInput: unknown,
  resultText?: string,
  isError?: boolean,
): LinkedSessionCardModel | null {
  const rec = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
    ? (rawInput as Record<string, unknown>)
    : null;
  const trimmed = toolName.trim();
  const isDirect =
    trimmed === 'session_start' ||
    trimmed === 'MCP Tool session_start' ||
    /^(?:mcp__nopear__session_start|nopear[:/.]session_start|mcp__ccd_session__start_session|start_session)$/i.test(trimmed);
  const isWrapped =
    rec !== null &&
    (rec.ToolName === 'session_start' || rec.ToolName === 'start_session') &&
    (!rec.ServerName || rec.ServerName === 'nopear' || rec.ServerName === 'ccd_session');

  if (!isDirect && !isWrapped) return null;

  const args =
    rec && rec.Arguments && typeof rec.Arguments === 'object' && !Array.isArray(rec.Arguments)
      ? (rec.Arguments as Record<string, unknown>)
      : rec ?? {};

  const strOf = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const initiation: 'user_asked' | 'offer' =
    args.initiation === 'offer' || args.initiation === 'own_initiative' ? 'offer' : 'user_asked';
  const prompt = strOf(args.prompt) ?? '';
  const background = strOf(args.background);
  const rawTitle = strOf(args.title) ?? (prompt.split('\n')[0]?.trim().slice(0, 48) || '关联子会话');
  const linkName = sanitizeLinkName(strOf(args.name), rawTitle);
  const workerId = strOf(args.workerId);
  const projectId = strOf(args.projectId);
  const cwd = strOf(args.cwd);
  const rawUseWt = args.useWorktree ?? args.use_worktree;
  const useWorktree = typeof rawUseWt === 'boolean' ? rawUseWt : undefined;
  const branchName = strOf(args.branchName) ?? strOf(args.branch_name);
  const sourceBranch = strOf(args.sourceBranch) ?? strOf(args.source_branch);
  const runtime = strOf(args.runtime) as AgentRuntime | undefined;
  const model = strOf(args.model);
  const approvalMode = strOf(args.approvalMode) as ApprovalMode | undefined;

  let parsedRes: Record<string, unknown> | null = null;
  if (typeof resultText === 'string' && resultText.trim()) {
    try {
      const j = JSON.parse(resultText.trim());
      if (j && typeof j === 'object' && !Array.isArray(j)) {
        parsedRes = j as Record<string, unknown>;
      }
    } catch {
      // Non-JSON error text
    }
  }

  const resErrObj =
    parsedRes?.error && typeof parsedRes.error === 'object'
      ? (parsedRes.error as { message?: unknown })
      : null;
  if (isError || resErrObj) {
    return {
      mode: 'error',
      initiation,
      title: rawTitle,
      ...(linkName ? { linkName } : {}),
      prompt,
      ...(background ? { background } : {}),
      ...(workerId ? { workerId } : {}),
      errorMessage:
        (typeof resErrObj?.message === 'string' && resErrObj.message) ||
        (typeof resultText === 'string' && resultText.trim()) ||
        '创建子会话失败',
    };
  }

  if (initiation === 'offer' || parsedRes?.offered === true) {
    return {
      mode: 'offer',
      initiation: 'offer',
      title: strOf(parsedRes?.title) ?? rawTitle,
      ...(strOf(parsedRes?.linkName) || linkName ? { linkName: strOf(parsedRes?.linkName) ?? linkName } : {}),
      prompt,
      ...(background ? { background } : {}),
      ...(strOf(parsedRes?.proposalId) ? { proposalId: strOf(parsedRes?.proposalId) } : {}),
      ...(strOf(parsedRes?.workerId) || workerId ? { workerId: strOf(parsedRes?.workerId) ?? workerId } : {}),
      ...(projectId ? { projectId } : {}),
      ...(cwd ? { cwd } : {}),
      ...(useWorktree !== undefined ? { useWorktree } : {}),
      ...(branchName ? { branchName } : {}),
      ...(sourceBranch ? { sourceBranch } : {}),
      ...(runtime ? { runtime } : {}),
      ...(model ? { model } : {}),
      ...(approvalMode ? { approvalMode } : {}),
    };
  }

  let spawnedSid = strOf(parsedRes?.sessionId);
  if (!spawnedSid && typeof resultText === 'string') {
    const localHit = /\blocal_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i.exec(resultText);
    if (localHit?.[1]) spawnedSid = `cli_ccd_${localHit[1]}`;
  } else if (spawnedSid?.startsWith('local_')) {
    spawnedSid = `cli_ccd_${spawnedSid.slice('local_'.length)}`;
  }
  const spawnedWid = strOf(parsedRes?.workerId) ?? workerId;
  if (spawnedSid) {
    return {
      mode: 'spawned',
      initiation: 'user_asked',
      title: strOf(parsedRes?.title) ?? rawTitle,
      ...(strOf(parsedRes?.linkName) || linkName ? { linkName: strOf(parsedRes?.linkName) ?? linkName } : {}),
      prompt,
      ...(background ? { background } : {}),
      ...(spawnedWid ? { workerId: spawnedWid } : {}),
      sessionId: spawnedSid,
      ...(projectId ? { projectId } : {}),
      ...(strOf(parsedRes?.cwd) || cwd ? { cwd: strOf(parsedRes?.cwd) ?? cwd } : {}),
      ...(strOf(parsedRes?.gitBranch) || branchName ? { gitBranch: strOf(parsedRes?.gitBranch) ?? branchName } : {}),
      ...(strOf(parsedRes?.runtime) || runtime ? { runtime: (strOf(parsedRes?.runtime) as AgentRuntime) ?? runtime } : {}),
      ...(strOf(parsedRes?.model) || model ? { model: strOf(parsedRes?.model) ?? model } : {}),
    };
  }

  return {
    mode: 'spawning',
    initiation: 'user_asked',
    title: rawTitle,
    ...(linkName ? { linkName } : {}),
    prompt,
    ...(background ? { background } : {}),
    ...(workerId ? { workerId } : {}),
    ...(projectId ? { projectId } : {}),
    ...(cwd ? { cwd } : {}),
    ...(useWorktree !== undefined ? { useWorktree } : {}),
    ...(branchName ? { branchName } : {}),
    ...(runtime ? { runtime } : {}),
    ...(model ? { model } : {}),
  };
}

export function sameLinkedSessionCard(a: LinkedSessionCardModel, b: LinkedSessionCardModel): boolean {
  return (
    a.mode === b.mode &&
    a.initiation === b.initiation &&
    a.title === b.title &&
    a.linkName === b.linkName &&
    a.prompt === b.prompt &&
    a.background === b.background &&
    a.workerId === b.workerId &&
    a.sessionId === b.sessionId &&
    a.proposalId === b.proposalId &&
    a.gitBranch === b.gitBranch &&
    a.useWorktree === b.useWorktree &&
    a.branchName === b.branchName &&
    a.runtime === b.runtime &&
    a.model === b.model &&
    a.errorMessage === b.errorMessage
  );
}

// ---------- Turn Wrap-Up / Next-Step Quick-Action Box ----------

export interface WrapUpAction {
  label: string;
  prompt?: string;
}

export interface WrapUpBoxModel {
  recap: string;
  ask?: string;
  actions: WrapUpAction[];
  blocked?: boolean;
}

/**
 * Recognizes Claude Desktop `mcp__ccd_turn__wrap_up` AND NoPear `session_recap` (when `ask` or `actions` is provided)
 * so pending decision cards (`[换吧 ⌘↩]` `[先不换]`) render as clickable quick-reply boxes at the bottom of the turn.
 */
export function parseWrapUpToolCall(
  toolName: string,
  rawInput: unknown,
  isError?: boolean,
): WrapUpBoxModel | null {
  if (isError) return null;
  const rec = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
    ? (rawInput as Record<string, unknown>)
    : null;
  const trimmed = toolName.trim();
  const isCcdWrapUp = /^(?:mcp__ccd_turn__wrap_up|wrap_up)$/i.test(trimmed);
  const isRecap =
    trimmed === 'session_recap' ||
    trimmed === 'MCP Tool session_recap' ||
    /^(?:mcp__nopear__session_recap|nopear[:/.]session_recap)$/i.test(trimmed) ||
    (rec !== null && rec.ToolName === 'session_recap' && (!rec.ServerName || rec.ServerName === 'nopear'));

  if (!isCcdWrapUp && !isRecap) return null;

  const args =
    rec && rec.Arguments && typeof rec.Arguments === 'object' && !Array.isArray(rec.Arguments)
      ? (rec.Arguments as Record<string, unknown>)
      : rec ?? {};

  const recap = typeof args.recap === 'string' ? args.recap.trim() : '';
  const ask = typeof args.ask === 'string' && args.ask.trim() ? args.ask.trim() : undefined;
  const rawActions = Array.isArray(args.actions) ? args.actions : [];
  const actions: WrapUpAction[] = [];
  for (const item of rawActions) {
    if (typeof item === 'string' && item.trim()) {
      actions.push({ label: item.trim() });
    } else if (item && typeof item === 'object' && typeof (item as { label?: unknown }).label === 'string') {
      const label = ((item as { label: string }).label).trim();
      if (!label) continue;
      const prompt = typeof (item as { prompt?: unknown }).prompt === 'string' && (item as { prompt: string }).prompt.trim()
        ? (item as { prompt: string }).prompt.trim()
        : undefined;
      actions.push(prompt ? { label, prompt } : { label });
    }
  }

  // Plain `session_recap` with no `ask` and no `actions` stays a quiet milestone metadata update, not a prompt box
  if (isRecap && !ask && actions.length === 0) return null;
  if (!recap && !ask && actions.length === 0) return null;

  return {
    recap,
    ...(ask ? { ask } : {}),
    actions,
    ...(typeof args.blocked === 'boolean' ? { blocked: args.blocked } : {}),
  };
}

export function sameWrapUpBox(a: WrapUpBoxModel, b: WrapUpBoxModel): boolean {
  if (a.recap !== b.recap || a.ask !== b.ask || a.blocked !== b.blocked) return false;
  if (a.actions.length !== b.actions.length) return false;
  return a.actions.every((act, i) => act.label === b.actions[i]?.label && act.prompt === b.actions[i]?.prompt);
}
