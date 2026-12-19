// Shared Dot (War Room) model, persistent snoozable bubble queue (never loses ignored notifications),
// and quick-action prompt builders ("🎙️ 一键闪念录音" & "🧭 该干嘛").
import { sessionKey, type Card, type Project, type Session } from '@nopear/protocol';
import type { SyncStorage } from './sessionGroups';

export const DOT_INBOX_STORAGE_KEY = 'nopear.dotInbox.v1';
export const DOT_ACTIVE_KEY = 'nopear.dotActiveSession.v1';
export const DOT_TITLE_PREFIX = '🎯 ';
export const DOT_STARTED_BUBBLE_TTL_MS = 8_000;
export const DOT_COMPLETED_BUBBLE_TTL_MS = 5_000;
export const DOT_URGENT_BUBBLE_TTL_MS = 12_000;
export const DOT_INBOX_MAX_ITEMS = 120;
export const DOT_VISIBLE_BUBBLES_MAX = 1;

export const DOT_LIVE_RADAR_OPEN = '<dot_live_radar>';
export const DOT_LIVE_RADAR_CLOSE = '</dot_live_radar>';

/** Strips hidden `<dot_live_radar>...</dot_live_radar>` block when rendering user message bubbles in UI. */
export function stripDotLiveRadar(text: string): string {
  const idx = text.indexOf(DOT_LIVE_RADAR_OPEN);
  if (idx < 0) return text;
  const endIdx = text.indexOf(DOT_LIVE_RADAR_CLOSE, idx);
  if (endIdx < 0) return text.slice(0, idx).trim();
  return `${text.slice(0, idx)}${text.slice(endIdx + DOT_LIVE_RADAR_CLOSE.length)}`.trim();
}

/**
 * Attaches a compact live cross-machine radar snapshot to a user message sent to a War Room (Dot),
 * so asking "你在忙啥" or "进展如何" always sees all running/blocked/completed sessions across every machine
 * (even when the War Room runs on a remote worker binary that hasn't been restarted yet).
 */
export function attachDotLiveRadar(
  userText: string,
  opts: {
    dotSessionId?: string;
    dotWorkerId?: string;
    allSessions: Iterable<Session>;
    machines: Record<string, { label?: string; online?: boolean } | undefined>;
    projects: Record<string, Project | undefined>;
    inbox?: DotInboxState;
  },
): string {
  if (userText.includes(DOT_LIVE_RADAR_OPEN)) return userText;
  const sessions = [...opts.allSessions].filter((s) => !s.archived && s.id !== opts.dotSessionId && !isDotSession(s));
  const running = sessions.filter((s) => s.status === 'running' || (s.taskCount || 0) > 0);
  const prompts = sessions.filter((s) => (s.promptCount || 0) > 0);
  const errored = sessions.filter((s) => s.status === 'error');
  const recentReusable = [...sessions]
    .filter((s) => s.status === 'idle' && (s.taskCount || 0) === 0 && (s.promptCount || 0) === 0)
    .sort((a, b) => (b.lastActivityAt || b.createdAt).localeCompare(a.lastActivityAt || a.createdAt))
    .slice(0, 8);
  const unreviewed = (opts.inbox?.items ?? [])
    .filter((i) => !i.read && i.kind !== 'started' && !isDotSession({ title: i.title }))
    .slice(0, 6);

  const fmtSession = (s: Session) => {
    const mLabel = opts.machines[s.workerId]?.label ?? s.workerId;
    const pLabel = s.projectId && opts.projects[s.projectId]?.name ? ` · ${opts.projects[s.projectId]!.name}` : '';
    const prev = s.preview ? ` — "${s.preview.replace(/\s+/g, ' ').slice(0, 70)}"` : '';
    return `[${mLabel}${pLabel}] ${s.title || s.id} (id=${s.id}, worker=${s.workerId})${prev}`;
  };

  const radarLines: string[] = [
    DOT_LIVE_RADAR_OPEN,
    '【全局跨机器实时任务雷达（供 War Room 总控参谋长盘点与派活使用）】',
  ];
  if (opts.dotWorkerId) {
    const selfLabel = opts.machines[opts.dotWorkerId]?.label ?? opts.dotWorkerId;
    radarLines.push(`- 当前总控所在机器：${selfLabel} (worker=${opts.dotWorkerId})`);
  }
  radarLines.push(
    `- 正在运行 (${running.length})：${running.length ? running.slice(0, 8).map(fmtSession).join(' | ') : '无'}`,
  );
  if (prompts.length > 0) {
    radarLines.push(`- 卡住待确认 (${prompts.length})：${prompts.map(fmtSession).join(' | ')}`);
  }
  if (errored.length > 0) {
    radarLines.push(`- 报错会话 (${errored.length})：${errored.slice(0, 5).map(fmtSession).join(' | ')}`);
  }
  if (unreviewed.length > 0) {
    radarLines.push(
      `- 待验收动态 (${unreviewed.length})：${unreviewed.map((i) => `${i.title} (${DOT_NOTICE_LABEL[i.kind]})`).join(' | ')}`,
    );
  }
  if (recentReusable.length > 0) {
    radarLines.push(
      `- 最近空闲可复用会话 (${recentReusable.length})：${recentReusable.map(fmtSession).join(' | ')}`,
    );
  }
  radarLines.push(
    '⚠️ 总控调度铁律：你是统管全局的 War Room 参谋长，只做调度、汇总与记看板/记忆，**严禁在当前总控会话里亲自调用 bash / Python / SSH / curl / read_file / edit 等本地工具翻代码、查配置或改文件**！',
    '- 凡需查项目或服务器配置、跑命令核实、排查问题、改代码、跑测试的任务：先看上方「最近空闲可复用会话」或调 `session_list(q)` 搜索同主题已有会话，**优先调 `session_send` 复用已有相关会话**；若无合适旧会话，则调 **`session_start`** 派生新子会话去执行（预计十几秒能出结论的轻量核查可顺手调一次 `session_wait` 把结论带回；耗时任务派发后立刻 2–3 行回执，切勿阻塞总控室）。仅当用户明确要求“就在当前总控直接跑”或派发工具报错不可用时才可例外。',
    DOT_LIVE_RADAR_CLOSE,
  );

  return `${userText.trim()}\n\n${radarLines.join('\n')}`;
}

export const DOT_WAR_ROOM_SYSTEM_PROMPT = [
  '# War Room (Dot) 参谋长工作准则',
  '',
  '你是统管跨机器全局任务的战情室（War Room / Dot）常驻参谋长，核心职责是**理解意图、统筹调度、复用/派生会话与汇报结论**，绝不把自己变成干杂活的单兵终端：',
  '1. **全局视角**：当用户问「在忙啥」「进展如何」「有哪些任务」时，问的是账号下所有机器正在运行、待确认或刚跑完的会话与看板任务（绝不是只看你自己这一个进程）；请结合消息附带的 `<dot_live_radar>` 或主动调用 `session_list` / `machine_list` / `card_list` / `session_history` 准确汇报。',
  '2. **严禁亲自下场跑细节（先复用 `session_send`，无匹配则新开 `session_start`）**：',
  '   - 凡是需要**读项目/机器文件、跑终端命令（bash/Python/SSH/curl/kubectl/docker/git）、核查服务权限或配置、排查线上/本地问题、写代码、跑测试**的具体任务，**严禁在当前 War Room 主会话里亲自调用本地文件或命令行工具逐步执行**！',
  '   - **第一步（优先复用）**：检查 `<dot_live_radar>` 中的最近空闲会话，或调用 `session_list`（传 `q` 关键词 / `projectId`）查找同主题、未归档的已有会话；若存在上下文契合的会话，优先调用 **`session_send`** 复用它继续跟进。',
  '   - **第二步（新开兜底）**：若没有高度相关的已有会话（或属于全新独立任务，避免串上下文），调用 **`session_start`** 在目标机器与项目目录派生新子会话（写明清晰的 `title` 与自包含的任务 `prompt`）。',
  '   - **第三步（回执与短等待）**：中长耗时任务派发后**立刻用 2–3 行回执**（「已复用会话《xxx》/ 已新开子会话《xxx》处理，完成后自动通知」），保持总控随时秒回；若是预计 10–15 秒内可出结论的轻量核查问答，派发后可调一次 `session_wait(timeoutMs: 15000)`，拿到结论直接精炼汇报，若超时仍在跑则立即告知用户后台完成后会自动冒泡通知。',
  '   - **仅有的直接处理场景**：全局盘点汇报、记看板/Todo（`card_create` / `card_update` / `card_move`）、写记忆（`memory_get` / `memory_update`）或 Verno 文档、无需查机器文件/跑命令的纯问答讨论，以及用户明确指定“就在总控当前会话直接查”或 `session_start`/`session_send` 因 E2E/跨机开关报错无法派发时（跨机开关未开时应提示用户或改为在当前机器派生）。',
  '3. **善用看板与 Verno 文档记忆**：收到灵感、规划或 Todo 时，调用 `card_create` 记入收件箱或通过 Verno MCP 写入文档/多维表格；长期规矩写入 `memory_update`（保留原有标记外内容）或 Verno 规矩文档。',
  '4. **沟通风格**：直接说事、结论先行、不寒暄、不阿谀奉承。日常回复与派活回执控制在 3–5 行以内。',
].join('\n');

export type DotNoticeKind = 'started' | 'completed' | 'prompt' | 'error';
export type DotBubbleState = 'popped' | 'snoozed';

export interface DotInboxItem {
  id: string;
  workerId: string;
  sessionId: string;
  kind: DotNoticeKind;
  title: string;
  preview: string;
  projectName?: string;
  machineLabel?: string;
  createdAt: number;
  poppedAt: number;
  bubbleState: DotBubbleState;
  /** True when the user explicitly clicked "收起 / ×" on a popped bubble (distinguishes intentional tucking from live popped bubbles). */
  userSnoozed?: boolean;
  /** True once the user has opened/replied to or acknowledged the item; kept in `items` for chronological War Room timeline display. */
  read?: boolean;
}

export interface DotInboxState {
  items: DotInboxItem[];
}

export const emptyDotInbox = (): DotInboxState => ({ items: [] });

export function noticeKindToDotKind(kind: 'session.idle' | 'session.error' | 'prompt'): DotNoticeKind {
  if (kind === 'prompt') return 'prompt';
  if (kind === 'session.error') return 'error';
  return 'completed';
}

export const DOT_NOTICE_LABEL: Record<DotNoticeKind, string> = {
  started: '开始执行',
  completed: '已完成',
  prompt: '待你确认',
  error: '执行出错',
};

/**
 * Recognizes a War Room (Dot) session via explicit `isDot` flag OR `🎯 ` / `[Dot]` title prefix
 * (ensuring 100% compatibility even on remote workers running older binaries before upgrade).
 */
export function isDotSession(s: Pick<Session, 'isDot' | 'title'>): boolean {
  if (s.isDot === true) return true;
  const t = (s.title ?? '').trim();
  return t.startsWith('🎯') || /^\[dot\]/i.test(t);
}

/** Formats session title when toggling `isDot` so title prefix stays consistent on older workers too. */
export function formatDotTitle(rawTitle: string, makeDot: boolean): string {
  const stripped = rawTitle.trim().replace(/^(?:🎯\s*|\[dot\]\s*)/i, '').trim();
  const base = stripped || '总控 War Room';
  return makeDot ? `${DOT_TITLE_PREFIX}${base}` : base;
}

/** Active non-archived War Room (Dot) sessions, ordered pinned first then most recently active. */
export function listDotSessions(all: Iterable<Session>): Session[] {
  const dots: Session[] = [];
  for (const s of all) {
    if (!s.archived && isDotSession(s)) dots.push(s);
  }
  return dots.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return b.lastActivityAt.localeCompare(a.lastActivityAt) || b.createdAt.localeCompare(a.createdAt);
  });
}

/** Direct child sessions spawned by a War Room Dot (`parentSessionId === dot.id`). */
export function childrenOfDot(dot: Pick<Session, 'id'>, all: Iterable<Session>): Session[] {
  const out: Session[] = [];
  for (const s of all) {
    if (!s.archived && s.parentSessionId === dot.id) out.push(s);
  }
  return out.sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
}

/**
 * Enqueues a background session completion, prompt, or error into the Dot queue:
 * - Never enqueues notifications from War Room (`isDot`) sessions themselves.
 * - Always pops (`bubbleState: 'popped'`) so completed tasks never pass unnoticed.
 * - Preserves earlier chronological events in `state.items` for the War Room timeline while marking any older unread card
 *   for the same `workerId/sessionId` as `read: true, bubbleState: 'snoozed'` so unread shortcuts/bubbles never duplicate.
 */
export function enqueueDotNotice(
  state: DotInboxState,
  input: {
    workerId: string;
    sessionId: string;
    kind: DotNoticeKind;
    title: string;
    isDot?: boolean;
    preview?: string;
    projectName?: string;
    machineLabel?: string;
    now?: number;
  },
): DotInboxState {
  const cleanTitle = (input.title || '未命名会话').trim();
  if (isDotSession({ isDot: input.isDot, title: cleanTitle })) {
    return state;
  }

  const now = input.now ?? Date.now();
  const key = sessionKey(input.workerId, input.sessionId);
  const cleanPreview = (input.preview ?? '').replace(/\s+/g, ' ').trim().slice(0, 140);

  // Guard against duplicate back-to-back notices for the exact same session & kind (e.g. main window + dot window both seeing the same SSE transition)
  const latestSame = state.items.find((it) => sessionKey(it.workerId, it.sessionId) === key);
  if (
    latestSame &&
    latestSame.kind === input.kind &&
    (Math.abs(now - latestSame.createdAt) < 8000 ||
      (cleanPreview.length > 0 &&
        latestSame.preview === cleanPreview &&
        Math.abs(now - latestSame.createdAt) < 60_000))
  ) {
    // If a fresher preview arrived for the same notice within the dedupe window, upgrade its preview in-place without re-duplicating
    if (cleanPreview && !latestSame.preview) {
      return {
        items: state.items.map((it) => (it.id === latestSame.id ? { ...it, preview: cleanPreview } : it)),
      };
    }
    return state;
  }

  const id = `${key}:${input.kind}:${now}`;
  const nextItem: DotInboxItem = {
    id,
    workerId: input.workerId,
    sessionId: input.sessionId,
    kind: input.kind,
    title: cleanTitle,
    preview: cleanPreview,
    ...(input.projectName ? { projectName: input.projectName } : {}),
    ...(input.machineLabel ? { machineLabel: input.machineLabel } : {}),
    createdAt: now,
    poppedAt: now,
    bubbleState: 'popped',
    userSnoozed: false,
    read: false,
  };

  // Drop superseded transient 'started' cards for the same session so War Room timeline stays clean,
  // while settling older unread milestone cards for the same session to read/snoozed.
  const settledHistory = state.items
    .filter((it) => !(sessionKey(it.workerId, it.sessionId) === key && it.kind === 'started'))
    .map((it) =>
      sessionKey(it.workerId, it.sessionId) === key && (!it.read || it.bubbleState !== 'snoozed')
        ? { ...it, read: true, bubbleState: 'snoozed' as const, userSnoozed: false }
        : it,
    );
  const items = [nextItem, ...settledHistory].slice(0, DOT_INBOX_MAX_ITEMS);
  return { items };
}

/**
 * Explicitly collapses ("收起气泡") a floating speech bubble:
 * - For transient `'started'` launch bubbles, marks it settled (`read: true, bubbleState: 'snoozed'`).
 * - For actionable status bubbles (`completed` / `prompt` / `error`), tucks it (`bubbleState: 'snoozed', userSnoozed: true`)
 *   so the user can re-pop it anytime without losing it.
 */
export function snoozeDotBubble(state: DotInboxState, id: string): DotInboxState {
  let changed = false;
  const items = state.items.map((it) => {
    if (it.id !== id || it.bubbleState === 'snoozed') return it;
    changed = true;
    if (it.kind === 'started') {
      return { ...it, read: true, bubbleState: 'snoozed' as const, userSnoozed: false };
    }
    return { ...it, bubbleState: 'snoozed' as const, userSnoozed: true };
  });
  return changed ? { items } : state;
}

export function snoozeAllPoppedBubbles(state: DotInboxState): DotInboxState {
  let changed = false;
  const items = state.items.map((it) => {
    if (it.bubbleState === 'snoozed') return it;
    changed = true;
    if (it.kind === 'started') {
      return { ...it, read: true, bubbleState: 'snoozed' as const, userSnoozed: false };
    }
    return { ...it, bubbleState: 'snoozed' as const, userSnoozed: true };
  });
  return changed ? { items } : state;
}

/**
 * Re-pops all unread snoozed status bubbles back onto the desktop above Dot
 * (invoked when the user clicks the collapsed speech-bubble pill on Dot).
 */
export function repopSnoozedDotBubbles(state: DotInboxState, nowMs = Date.now()): DotInboxState {
  let changed = false;
  const items = state.items.map((it) => {
    if (it.read || it.kind === 'started' || it.bubbleState === 'popped') return it;
    changed = true;
    return { ...it, bubbleState: 'popped' as const, userSnoozed: false, poppedAt: nowMs };
  });
  return changed ? { items } : state;
}

/**
 * Auto-fades transient `'started'` ("开始执行") launch bubbles after `startedTtlMs` (default 8s),
 * while keeping actionable status bubbles (`completed`, `prompt`, `error`) visibly popped on screen
 * until acknowledged or explicitly tucked (unless explicit `completedTtlMs` / `urgentTtlMs` overrides are passed).
 */
export function autoSnoozeExpiredBubbles(
  state: DotInboxState,
  nowMs: number,
  opts: { startedTtlMs?: number; completedTtlMs?: number; urgentTtlMs?: number } = {},
): DotInboxState {
  const startedTtl = opts.startedTtlMs ?? DOT_STARTED_BUBBLE_TTL_MS;
  const completedTtl = opts.completedTtlMs ?? Number.POSITIVE_INFINITY;
  const urgentTtl = opts.urgentTtlMs ?? Number.POSITIVE_INFINITY;
  let changed = false;
  const items = state.items.map((it) => {
    if (it.bubbleState !== 'popped') return it;
    if (it.kind === 'started') {
      if (nowMs - it.poppedAt < startedTtl) return it;
      changed = true;
      return { ...it, read: true, bubbleState: 'snoozed' as const, userSnoozed: false };
    }
    const ttl = it.kind === 'completed' ? completedTtl : urgentTtl;
    if (!Number.isFinite(ttl) || nowMs - it.poppedAt < ttl) return it;
    changed = true;
    return { ...it, bubbleState: 'snoozed' as const, userSnoozed: true };
  });
  return changed ? { items } : state;
}

/**
 * Marks one item as read/handled (clears unread shortcut & floating bubble) while keeping the event permanently
 * in `state.items` so it stays anchored at its chronological timestamp inside the War Room message stream.
 */
export function acknowledgeDotItem(state: DotInboxState, id: string): DotInboxState {
  let changed = false;
  const items = state.items.map((it) => {
    if (it.id !== id || (it.read && it.bubbleState === 'snoozed')) return it;
    changed = true;
    return { ...it, read: true, bubbleState: 'snoozed' as const, userSnoozed: false };
  });
  return changed ? { items } : state;
}

/**
 * Marks all pending unread items for a specific session as read (e.g. when the user enters or replies to that session)
 * without removing them from the War Room's chronological event timeline.
 */
export function acknowledgeSessionDotItems(
  state: DotInboxState,
  workerId: string,
  sessionId: string,
  onlyKind?: DotNoticeKind,
): DotInboxState {
  const key = sessionKey(workerId, sessionId);
  let changed = false;
  const items = state.items.map((it) => {
    if (sessionKey(it.workerId, it.sessionId) !== key) return it;
    if (onlyKind && it.kind !== onlyKind) return it;
    if (it.read && it.bubbleState === 'snoozed') return it;
    changed = true;
    return { ...it, read: true, bubbleState: 'snoozed' as const, userSnoozed: false };
  });
  return changed ? { items } : state;
}

export function acknowledgeAllDotItems(state: DotInboxState): DotInboxState {
  let changed = false;
  const items = state.items.map((it) => {
    if (it.read && it.bubbleState === 'snoozed') return it;
    changed = true;
    return { ...it, read: true, bubbleState: 'snoozed' as const, userSnoozed: false };
  });
  return changed ? { items } : state;
}

export type DotCompanionTone = 'urgent' | 'working' | 'unread' | 'calm';

export interface DotCompanionSummary {
  tone: DotCompanionTone;
  runningCount: number;
  livePromptCount: number;
  inboxCount: number;
  snoozedCount: number;
  urgentInboxCount: number;
  poppedBubbles: DotInboxItem[];
  hiddenPoppedCount: number;
}

export function summarizeDotCompanionStatus(
  allSessions: Iterable<Session>,
  inbox: DotInboxState,
  maxVisibleBubbles = DOT_INBOX_MAX_ITEMS,
): DotCompanionSummary {
  let runningCount = 0;
  let livePromptCount = 0;
  for (const s of allSessions) {
    if (s.archived) continue;
    if (s.status === 'running' || (s.taskCount ?? 0) > 0) runningCount += 1;
    livePromptCount += s.promptCount || 0;
  }

  const activeItems = inbox.items.filter((it) => !it.read && !isDotSession({ title: it.title }));
  const allPopped = activeItems.filter((it) => it.bubbleState === 'popped');
  const poppedBubbles = allPopped.slice(0, maxVisibleBubbles);
  const hiddenPoppedCount = Math.max(0, allPopped.length - poppedBubbles.length);
  // Transient 'started' bubbles are live launch toasts, never counted as unread debt once tucked/expired
  const actionableUnread = activeItems.filter((it) => it.kind !== 'started');
  const actionablePoppedCount = actionableUnread.filter((it) => it.bubbleState === 'popped').length;
  const inboxCount = actionableUnread.length;
  const snoozedCount = Math.max(0, inboxCount - actionablePoppedCount);
  const urgentInboxCount = actionableUnread.filter((it) => it.kind === 'prompt' || it.kind === 'error').length;

  const tone: DotCompanionTone =
    livePromptCount > 0 || urgentInboxCount > 0
      ? 'urgent'
      : runningCount > 0
        ? 'working'
        : inboxCount > 0
          ? 'unread'
          : 'calm';

  return {
    tone,
    runningCount,
    livePromptCount,
    inboxCount,
    snoozedCount,
    urgentInboxCount,
    poppedBubbles,
    hiddenPoppedCount,
  };
}

function isValidInboxItem(v: unknown): v is DotInboxItem {
  if (!v || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r.id === 'string' &&
    typeof r.workerId === 'string' &&
    typeof r.sessionId === 'string' &&
    (r.kind === 'started' || r.kind === 'completed' || r.kind === 'prompt' || r.kind === 'error') &&
    typeof r.title === 'string' &&
    typeof r.preview === 'string' &&
    typeof r.createdAt === 'number' &&
    typeof r.poppedAt === 'number' &&
    (r.bubbleState === 'popped' || r.bubbleState === 'snoozed')
  );
}

/**
 * Parses `DotInboxState` from `localStorage` while preserving `'popped'` speech bubbles across
 * multi-window Electron `storage` syncs (`mainWindow` <-> `dotWindow`) and recovering legacy
 * auto-snoozed unread items (`!it.read && !it.userSnoozed`) back into visible speech bubbles!
 */
export function parseDotInbox(raw: string | null | undefined, nowMs = Date.now()): DotInboxState {
  if (!raw) return emptyDotInbox();
  try {
    const parsed = JSON.parse(raw) as { items?: unknown };
    if (!Array.isArray(parsed?.items)) return emptyDotInbox();
    const items = parsed.items
      .filter(isValidInboxItem)
      .filter((it) => !isDotSession({ title: it.title }))
      .slice(0, DOT_INBOX_MAX_ITEMS)
      .map((it) => {
        const isRead = Boolean(it.read);
        if (isRead) {
          return { ...it, read: true, bubbleState: 'snoozed' as const, userSnoozed: false };
        }
        if (it.kind === 'started') {
          const expired = nowMs - it.poppedAt >= DOT_STARTED_BUBBLE_TTL_MS;
          return expired
            ? { ...it, read: true, bubbleState: 'snoozed' as const, userSnoozed: false }
            : { ...it, read: false, bubbleState: it.bubbleState, userSnoozed: false };
        }
        const userSnoozed = Boolean(it.userSnoozed);
        const bubbleState: DotBubbleState = userSnoozed ? 'snoozed' : 'popped';
        return { ...it, read: false, userSnoozed, bubbleState };
      });
    return { items };
  } catch {
    return emptyDotInbox();
  }
}

export function serializeDotInbox(state: DotInboxState): string {
  return JSON.stringify({ items: state.items.slice(0, DOT_INBOX_MAX_ITEMS) });
}

export function loadDotInbox(
  storage: Pick<SyncStorage, 'getItem'> | undefined,
  key = DOT_INBOX_STORAGE_KEY,
): DotInboxState {
  try {
    return parseDotInbox(storage?.getItem(key));
  } catch {
    return emptyDotInbox();
  }
}

export function saveDotInbox(
  storage: Pick<SyncStorage, 'setItem'> | undefined,
  state: DotInboxState,
  key = DOT_INBOX_STORAGE_KEY,
): void {
  try {
    storage?.setItem(key, serializeDotInbox(state));
  } catch {
    /* ignore quota errors */
  }
}

/**
 * Builds the concise "🧭 该干嘛" (What's Next) briefing prompt sent to the active War Room Dot,
 * feeding it real-time open loops (blocked prompts, unreviewed completions, running sessions, and inbox todos).
 */
export function buildWhatsNextBriefingPrompt(opts: {
  allSessions: Iterable<Session>;
  inbox: DotInboxState;
  cards: Iterable<Card>;
  projects: Record<string, Project | undefined>;
}): string {
  const sessions = [...opts.allSessions].filter((s) => !s.archived);
  const waitingPrompts = sessions.filter((s) => (s.promptCount || 0) > 0);
  const errored = sessions.filter((s) => s.status === 'error');
  const running = sessions.filter((s) => s.status === 'running' || (s.taskCount || 0) > 0);
  const unreviewedDone = opts.inbox.items.filter(
    (it) => !it.read && it.kind === 'completed' && !isDotSession({ title: it.title }),
  );
  const todoCards = [...opts.cards]
    .filter((c) => c.state === 'inbox' || c.state === 'queued')
    .slice(0, 8);

  const fmtProj = (pid?: string | null) => (pid && opts.projects[pid]?.name ? `[${opts.projects[pid]!.name}] ` : '');

  const lines: string[] = [
    '帮我快速盘点一下现在最该干什么（直接给结论，控制在 4 行以内，不要客套话）：',
    '',
    '【当前实时现场快照】',
  ];

  if (waitingPrompts.length > 0) {
    lines.push(
      `- 卡住待拍板/提问 (${waitingPrompts.length})：${waitingPrompts.map((s) => `${fmtProj(s.projectId)}${s.title}`).join('；')}`,
    );
  }
  if (errored.length > 0) {
    lines.push(
      `- 报错待处理 (${errored.length})：${errored.map((s) => `${fmtProj(s.projectId)}${s.title}`).join('；')}`,
    );
  }
  if (unreviewedDone.length > 0) {
    lines.push(
      `- 刚跑完待你验收 (${unreviewedDone.length})：${unreviewedDone.slice(0, 5).map((it) => `${it.projectName ? `[${it.projectName}] ` : ''}${it.title}`).join('；')}`,
    );
  }
  if (running.length > 0) {
    lines.push(
      `- 后台正在跑 (${running.length})：${running.slice(0, 5).map((s) => `${fmtProj(s.projectId)}${s.title}`).join('；')}`,
    );
  }
  if (todoCards.length > 0) {
    lines.push(
      `- 收件箱待办卡片 (${todoCards.length})：${todoCards.map((c) => `${fmtProj(c.projectId)}${c.title}`).join('；')}`,
    );
  }
  if (
    waitingPrompts.length === 0 &&
    errored.length === 0 &&
    unreviewedDone.length === 0 &&
    running.length === 0 &&
    todoCards.length === 0
  ) {
    lines.push('- 当前没有卡住或未读的后台任务，收件箱暂无待办卡片（如有挂载 Verno 看板/待改总账可顺手查一眼）。');
  }

  lines.push('', '请按「1. 先拍板/处理 → 2. 验收刚跑完的 → 3. 建议下一步启动哪件事」给出最简短行动建议。');
  return lines.join('\n');
}

/**
 * Wraps a quick voice memo recorded from the Desktop Pet `🎙️` button so the War Room Dot
 * automatically routes Todos/plans to cards/Verno docs and delegates coding tasks to child sessions.
 */
export function buildQuickVoiceDispatchPrompt(transcript: string): string {
  const clean = transcript.trim();
  return [
    `[快捷语音闪念] ${clean}`,
    '',
    '（按内容直接调度并一句话回执：若是待办/规划/灵感，调 `card_create` 记入收件箱或写进关联 Verno 文档；若是长期规矩，写入记忆/规矩文档；若是需要查文件/配置、跑命令或动手开发/排查的任务，严禁在总控亲自跑本地命令，必须优先用 `session_list` + `session_send` 复用已有相关会话，无合适旧会话则用 `session_start` 新开子会话执行，保持本 War Room 简洁。）',
  ].join('\n');
}
