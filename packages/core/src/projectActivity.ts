// Cross-Session Project Activity & Delta Change Feed (同项目跨会话实时增量广播 / 记忆热同步 / 并行写目录冲突雷达).
// Pure TypeScript shared across Worker, SaaS, Web, macOS, Chrome Extension, and Mobile.
// Zero LLM calls, cursor-based delta delivery (`lastSeenSeq`), Prompt-Cache preserving.
import {
  sessionKey,
  type MemoryScope,
  type ProjectActivityCommit,
  type ProjectActivityEvent,
  type SessionIndexEntry,
} from '@nopear/protocol';

export const PROJECT_ACTIVITY_REMINDER_OPEN = '<project-activity-reminder>';
export const PROJECT_ACTIVITY_REMINDER_CLOSE = '</project-activity-reminder>';

const MONOREPO_CONTAINER_DIRS = new Set([
  'packages',
  'apps',
  'services',
  'crates',
  'libs',
  'modules',
  'plugins',
  'workers',
  'servers',
  'clients',
]);

const BOOTSTRAP_PEER_WINDOW_MS = 6 * 3600_000; // 6h for recently active idle peers on turn 1
const DELTA_PEER_WINDOW_MS = 2 * 3600_000; // 2h for peer status transitions on subsequent turns
const BOOTSTRAP_EVENT_WINDOW_MS = 24 * 3600_000; // 24h for recent project activity on turn 1
const BOOTSTRAP_MAX_PEERS = 5;
const BOOTSTRAP_MAX_EVENTS = 5;
const DELTA_MAX_EVENTS = 6;
const REMINDER_MAX_CHARS = 1500;

function clipText(raw: string, maxChars: number): string {
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(0, maxChars - 1))}…`;
}

/** Strip `<project-activity-reminder>...</project-activity-reminder>` blocks from display text. */
export function stripProjectActivityReminder(text: string): string {
  if (!text.includes(PROJECT_ACTIVITY_REMINDER_OPEN)) return text;
  let out = text;
  for (;;) {
    const start = out.indexOf(PROJECT_ACTIVITY_REMINDER_OPEN);
    if (start < 0) break;
    const end = out.indexOf(PROJECT_ACTIVITY_REMINDER_CLOSE, start);
    if (end < 0) break;
    const before = out.slice(0, start).trimEnd();
    const after = out.slice(end + PROJECT_ACTIVITY_REMINDER_CLOSE.length).trimStart();
    out = before && after ? `${before}\n\n${after}` : before || after;
  }
  return out;
}

/**
 * Group git-relative file paths into compact module/directory buckets so large commits summarize cleanly
 * (e.g. `["packages/protocol/src/index.ts", "web/src/App.tsx"]` -> `["packages/protocol", "web"]`).
 */
export function summarizeTouchedPaths(filePaths: readonly string[], maxBuckets = 6): string[] {
  const counts = new Map<string, number>();
  for (const raw of filePaths) {
    let p = raw.trim();
    if (!p) continue;
    // Strip surrounding quotes from `git status --porcelain` or rename arrows `old -> new`
    if (p.includes(' -> ')) {
      p = p.split(' -> ').pop()!.trim();
    }
    if (p.startsWith('"') && p.endsWith('"') && p.length >= 2) {
      p = p.slice(1, -1);
    }
    p = p.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!p) continue;

    const segs = p.split('/').filter(Boolean);
    if (segs.length === 0) continue;
    let bucket: string;
    if (segs.length === 1) {
      bucket = segs[0]!;
    } else if (MONOREPO_CONTAINER_DIRS.has(segs[0]!) && segs.length >= 2) {
      bucket = `${segs[0]}/${segs[1]}`;
    } else {
      bucket = segs[0]!;
    }
    counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
  }

  const ordered = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([bucket]) => bucket);
  if (ordered.length <= maxBuckets) return ordered;
  return [...ordered.slice(0, maxBuckets), `+${ordered.length - maxBuckets} more`];
}

/**
 * Deterministic, zero-LLM summary of a `memory_update` write (`append` or `replace`).
 * Returns `''` when the effective trimmed text did not change.
 */
export function summarizeMemoryDelta(
  prevContent: string,
  nextContent: string,
  mode: 'append' | 'replace',
  scope: MemoryScope,
  projectName?: string,
): string {
  const prevTrim = prevContent.trim();
  const nextTrim = nextContent.trim();
  if (prevTrim === nextTrim) return '';

  const scopeLabel =
    scope === 'global'
      ? '全局记忆'
      : projectName?.trim()
        ? `项目记忆(${projectName.trim()})`
        : '项目记忆';

  if (!nextTrim) {
    return `${scopeLabel}已清空`;
  }
  if (!prevTrim) {
    return `${scopeLabel}初始化: ${clipText(nextTrim, 190)}`;
  }

  const toLines = (s: string) =>
    s
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

  const prevLines = toLines(prevTrim);
  const nextLines = toLines(nextTrim);

  const prevCounts = new Map<string, number>();
  for (const l of prevLines) prevCounts.set(l, (prevCounts.get(l) ?? 0) + 1);

  const added: string[] = [];
  const nextCounts = new Map<string, number>();
  for (const l of nextLines) {
    const seen = (nextCounts.get(l) ?? 0) + 1;
    nextCounts.set(l, seen);
    if (seen > (prevCounts.get(l) ?? 0)) {
      added.push(l);
    }
  }

  let removedCount = 0;
  for (const [l, count] of prevCounts.entries()) {
    const after = nextCounts.get(l) ?? 0;
    if (after < count) removedCount += count - after;
  }

  if (mode === 'append' || (added.length > 0 && removedCount === 0)) {
    const snippet = clipText(added.slice(0, 3).join(' / ') || nextTrim, 190);
    return `${scopeLabel}新增: ${snippet}`;
  }

  if (added.length > 0) {
    const snippet = clipText(added.slice(0, 3).join(' / '), 175);
    return `${scopeLabel}更新 (+${added.length}/-${removedCount} 行): ${snippet}`;
  }

  return `${scopeLabel}精简 (-${removedCount} 行)`;
}

/**
 * Deterministic 1-sentence turn conclusion extractor (0 LLM calls) used when a turn modified files
 * without explicitly calling `session_recap`.
 */
export function extractTurnConclusionFallback(assistantText: string, maxChars = 140): string | undefined {
  if (!assistantText || !assistantText.trim()) return undefined;
  // Remove fenced code blocks first so we don't summarize raw code snippets
  const withoutCode = assistantText.replace(/```[\s\S]*?```/g, ' ');
  const rawLines = withoutCode.split(/\r?\n/);
  const cleanLine = (line: string) =>
    line
      .replace(/^\s*#{1,6}\s+/, '')
      .replace(/^\s*>\s*/, '')
      .replace(/^\s*[-*+]\s+/, '')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .trim();

  // Prefer non-heading body lines over section titles like `## 改动说明` / `### Summary`
  const proseLines = rawLines
    .filter((l) => !/^\s*#{1,6}\s+/.test(l))
    .map(cleanLine)
    .filter((l) => l.length >= 4);
  const lines = proseLines.length > 0 ? proseLines : rawLines.map(cleanLine).filter((l) => l.length >= 4);

  if (lines.length === 0) return undefined;
  const first = lines[0]!;
  // Stop at Chinese fullwidth sentence punctuation (`。！？`) or ASCII `.!?` followed by whitespace/end (preserving `v2.1` / `foo.ts`)
  const sentenceMatch = /^(.{8,}?(?:[。！？]|[.!?](?=\s|$)))/.exec(first);
  const candidate = sentenceMatch ? sentenceMatch[1]! : first;
  return clipText(candidate, maxChars);
}

/**
 * Build a deterministic summary string for a `git_commit` activity report.
 */
export function formatGitCommitActivitySummary(opts: {
  commits: readonly ProjectActivityCommit[];
  gitBranch?: string;
  touchedPaths?: readonly string[];
}): string {
  const { commits, gitBranch, touchedPaths } = opts;
  const branchTag = gitBranch?.trim() ? ` (${gitBranch.trim()})` : '';
  const pathTag = touchedPaths && touchedPaths.length > 0 ? ` [${touchedPaths.join(', ')}]` : '';
  if (commits.length === 0) {
    return clipText(`更新了 Git 提交${branchTag}${pathTag}`, 240);
  }
  if (commits.length === 1) {
    const c = commits[0]!;
    return clipText(`提交 ${c.sha}${branchTag}${pathTag}: ${c.subject}`, 240);
  }
  const subjects = commits
    .slice(0, 2)
    .map((c) => `${c.sha} ${c.subject}`)
    .join('; ');
  const extra = commits.length > 2 ? ` 等 ${commits.length} 个提交` : ` (${commits.length} 个提交)`;
  return clipText(`提交${branchTag}${pathTag}: ${subjects}${extra}`, 260);
}

function normalizeDirPath(p: string): string {
  const clean = p.replace(/\\/g, '/').trim();
  if (clean.length <= 1) return clean;
  return clean.replace(/\/+$/, '');
}

/** True when `cwdA` and `cwdB` are identical or one is a subdirectory of the other on the same machine. */
export function pathsOverlap(cwdA: string, cwdB: string): boolean {
  const a = normalizeDirPath(cwdA);
  const b = normalizeDirPath(cwdB);
  if (!a || !b) return false;
  if (a === b) return true;
  const aPrefix = a.endsWith('/') ? a : `${a}/`;
  const bPrefix = b.endsWith('/') ? b : `${b}/`;
  return b.startsWith(aPrefix) || a.startsWith(bPrefix);
}

function formatRelativeAge(isoTs: string, nowMs: number): string {
  const ms = Date.parse(isoTs);
  if (!Number.isFinite(ms)) return '';
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (diffSec < 60) return '刚刚';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h前`;
  return `${Math.floor(hours / 24)}d前`;
}

function peerFingerprint(s: SessionIndexEntry): string {
  return `${s.status}|${s.gitBranch ?? ''}|${(s.recap ?? '').trim()}|${s.cwd}`;
}

function formatSessionLabel(opts: {
  title?: string;
  linkName?: string | null;
  sessionId?: string | null;
}): string {
  const title = opts.title?.trim();
  const handle = opts.linkName?.trim();
  const sid = opts.sessionId?.trim();
  if (handle && title) return `${handle}「${clipText(title, 36)}」`;
  if (title) return `「${clipText(title, 40)}」`;
  if (handle) return handle;
  return sid ? `[${sid}]` : '其他会话';
}

function formatEventLine(
  e: ProjectActivityEvent,
  selfWorkerId: string,
  machineLabels: Readonly<Record<string, string>> | undefined,
  nowMs: number,
): string {
  const age = formatRelativeAge(e.createdAt, nowMs);
  const agePrefix = age ? `[${age}] ` : '';
  const machineTag =
    e.workerId && e.workerId !== selfWorkerId
      ? ` @${machineLabels?.[e.workerId] || e.workerId}`
      : '';
  const actor =
    e.sessionId || e.sessionTitle || e.linkName
      ? `${formatSessionLabel({ title: e.sessionTitle, linkName: e.linkName, sessionId: e.sessionId })}${machineTag}`
      : '控制台';

  switch (e.kind) {
    case 'memory_updated':
      return `- ${agePrefix}[记忆同步] ${actor}: ${clipText(e.summary, 200)}`;
    case 'git_commit':
      return `- ${agePrefix}[Git提交] ${actor}: ${clipText(e.summary, 210)}`;
    case 'worktree_edit': {
      const branch = e.gitBranch ? ` (${e.gitBranch})` : '';
      const paths = e.touchedPaths && e.touchedPaths.length > 0 ? ` [${e.touchedPaths.join(', ')}]` : '';
      return `- ${agePrefix}[未提交改动] ${actor}${branch}${paths}: ${clipText(e.summary, 170)}`;
    }
    case 'app_deployed':
      return `- ${agePrefix}[应用发布] ${actor}: ${clipText(e.summary, 200)}`;
    case 'session_recap':
    default: {
      const branch = e.gitBranch ? ` (${e.gitBranch})` : '';
      return `- ${agePrefix}[阶段结论] ${actor}${branch}: ${clipText(e.summary, 190)}`;
    }
  }
}

export interface ProjectActivityDigestInput {
  self: {
    workerId: string;
    sessionId: string;
    projectId?: string | null;
    cwd: string;
    gitBranch?: string | null;
  };
  projectName?: string;
  sessions: readonly SessionIndexEntry[];
  /** Keys (`workerId/sessionId`) already displayed in `<linked-sessions-reminder>` so we don't repeat them. */
  linkedFamilyKeys?: ReadonlySet<string>;
  events: readonly ProjectActivityEvent[];
  latestSeq: number;
  /** Undefined on a session's first observed turn (bootstrap mode); numeric cursor on subsequent turns (strictly delta-only). */
  lastSeenSeq?: number;
  lastPeerFingerprints?: ReadonlyMap<string, string>;
  machineLabels?: Readonly<Record<string, string>>;
  nowMs?: number;
}

export interface ProjectActivityDigestResult {
  /** Empty string (`""`) when nothing new needs to be injected (0 tokens). */
  reminder: string;
  /** Updated sequence cursor to store for this session. */
  nextCursorSeq: number;
  /** Updated peer fingerprint snapshot to store for this session. */
  nextPeerFingerprints: Map<string, string>;
}

/**
 * Computes the per-turn `<project-activity-reminder>` block with strict cursor-based delta semantics:
 * - Turn 1 (`lastSeenSeq === undefined`): injects active same-project siblings, same-cwd conflict alerts,
 *   and up to 5 recent project changes from the last 24h (skipping memory_updated since Turn 1 has fresh System Prompt memory).
 * - Turn 2+ (`lastSeenSeq !== undefined`): returns `""` (0 tokens) unless another session produced new activity
 *   (`seq > lastSeenSeq`, including live `memory_updated` diffs!) or newly entered an overlapping running cwd / changed peer state.
 */
export function buildProjectActivityDigest(input: ProjectActivityDigestInput): ProjectActivityDigestResult {
  const nowMs = input.nowMs ?? Date.now();
  const { self, sessions, events, linkedFamilyKeys, machineLabels } = input;
  const selfKey = sessionKey(self.workerId, self.sessionId);
  const projectId = self.projectId ?? null;
  const isBootstrap = input.lastSeenSeq === undefined;

  const maxEventSeq = events.reduce((m, e) => (e.seq > m ? e.seq : m), 0);
  const nextCursorSeq = Math.max(input.latestSeq, maxEventSeq, input.lastSeenSeq ?? 0);

  // Build current peer fingerprint map for all other sessions in the same project
  const nextPeerFingerprints = new Map<string, string>();
  const projectPeers: SessionIndexEntry[] = [];
  if (projectId) {
    for (const s of sessions) {
      const k = sessionKey(s.workerId, s.sessionId);
      if (k === selfKey) continue;
      if ((s.projectId ?? null) !== projectId) continue;
      projectPeers.push(s);
      nextPeerFingerprints.set(k, peerFingerprint(s));
    }
  }

  // 1. Concurrent same-cwd running conflict check (on the same machine)
  const conflictLines: string[] = [];
  for (const s of sessions) {
    const k = sessionKey(s.workerId, s.sessionId);
    if (k === selfKey) continue;
    if (s.workerId !== self.workerId || s.status !== 'running') continue;
    if (!pathsOverlap(self.cwd, s.cwd)) continue;
    if (!isBootstrap) {
      const prevFp = input.lastPeerFingerprints?.get(k);
      // Only re-warn on hot turns if this peer newly started running or changed cwd/branch
      if (prevFp && prevFp.startsWith('running|')) continue;
    }
    const branchInfo = s.gitBranch ? `, branch: ${s.gitBranch}` : '';
    conflictLines.push(
      `⚠️ 并行同目录提醒: 会话${formatSessionLabel({ title: s.title, linkName: s.linkName, sessionId: s.sessionId })} [${s.sessionId}] 正在同一工作目录 (${s.cwd}${branchInfo}) 运行，改代码或切分支前请先确认 git status 以防覆盖。`,
    );
  }

  // 2. Filter relevant events (excluding self-authored events)
  const sortedEvents = [...events].sort((a, b) => a.seq - b.seq);
  let candidateEvents: ProjectActivityEvent[];
  if (isBootstrap) {
    if (!projectId) {
      candidateEvents = [];
    } else {
      candidateEvents = sortedEvents.filter((e) => {
        if (e.workerId === self.workerId && e.sessionId === self.sessionId) return false;
        if (e.projectId !== projectId) return false;
        // Turn 1 already gets full Global + Project Memory via systemPromptAppend
        if (e.kind === 'memory_updated') return false;
        const ts = Date.parse(e.createdAt);
        if (Number.isFinite(ts) && nowMs - ts > BOOTSTRAP_EVENT_WINDOW_MS) return false;
        return true;
      });
    }
  } else {
    const floor = input.lastSeenSeq!;
    candidateEvents = sortedEvents.filter((e) => {
      if (e.seq <= floor) return false;
      if (e.workerId === self.workerId && e.sessionId === self.sessionId) return false;
      if (e.projectId === null) return true; // Global memory update reaches all hot sessions
      return projectId !== null && e.projectId === projectId;
    });
  }

  // Coalesce redundant consecutive `worktree_edit` / `session_recap` events from the same session, keeping the newest
  const coalescedEvents: ProjectActivityEvent[] = [];
  const latestTransientBySession = new Map<string, number>();
  for (const e of candidateEvents) {
    if ((e.kind === 'worktree_edit' || e.kind === 'session_recap') && e.sessionId) {
      const sk = `${e.kind}:${e.workerId ?? ''}:${e.sessionId}`;
      const prevIdx = latestTransientBySession.get(sk);
      if (prevIdx !== undefined) {
        coalescedEvents[prevIdx] = e;
        continue;
      }
      latestTransientBySession.set(sk, coalescedEvents.length);
    }
    coalescedEvents.push(e);
  }

  const maxEvents = isBootstrap ? BOOTSTRAP_MAX_EVENTS : DELTA_MAX_EVENTS;
  const omittedEventsCount = Math.max(0, coalescedEvents.length - maxEvents);
  const shownEvents = omittedEventsCount > 0 ? coalescedEvents.slice(-maxEvents) : coalescedEvents;

  const sessionsCoveredByEvents = new Set<string>();
  for (const e of shownEvents) {
    if (e.workerId && e.sessionId) {
      sessionsCoveredByEvents.add(sessionKey(e.workerId, e.sessionId));
    }
  }

  // 3. Non-family same-project peer radar
  const peerLines: string[] = [];
  if (projectId) {
    const nonFamilyPeers = projectPeers
      .filter((s) => !linkedFamilyKeys?.has(sessionKey(s.workerId, s.sessionId)))
      .sort((a, b) => {
        if (a.status === 'running' && b.status !== 'running') return -1;
        if (b.status === 'running' && a.status !== 'running') return 1;
        return b.lastActivityAt.localeCompare(a.lastActivityAt);
      });

    for (const s of nonFamilyPeers) {
      if (peerLines.length >= BOOTSTRAP_MAX_PEERS) break;
      const k = sessionKey(s.workerId, s.sessionId);
      const actMs = Date.parse(s.lastActivityAt);
      const ageOk = (windowMs: number) => !Number.isFinite(actMs) || nowMs - actMs <= windowMs;

      if (isBootstrap) {
        if (s.status !== 'running' && !ageOk(BOOTSTRAP_PEER_WINDOW_MS)) continue;
        if (s.status !== 'running' && sessionsCoveredByEvents.has(k)) continue;
      } else {
        const prevFp = input.lastPeerFingerprints?.get(k);
        const curFp = peerFingerprint(s);
        if (prevFp === curFp) continue;
        if (s.status !== 'running' && !ageOk(DELTA_PEER_WINDOW_MS)) continue;
        // If we already have an explicit event line for this session in this delta, don't duplicate an idle peer line
        if (s.status !== 'running' && sessionsCoveredByEvents.has(k)) continue;
      }

      const statusText = s.status === 'running' ? '运行中' : s.status;
      const meta: string[] = [statusText];
      if (s.workerId !== self.workerId) {
        meta.push(`machine: ${machineLabels?.[s.workerId] || s.workerId}`);
      }
      if (s.gitBranch) meta.push(`branch: ${s.gitBranch}`);
      const recapOrPreview = s.recap?.trim()
        ? ` — recap: ${clipText(s.recap, 140)}`
        : s.status === 'running' && s.preview?.trim()
          ? ` — ${clipText(s.preview, 90)}`
          : '';
      peerLines.push(
        `- ${formatSessionLabel({ title: s.title, linkName: s.linkName, sessionId: s.sessionId })} [${s.sessionId}] (${meta.join(', ')})${recapOrPreview}`,
      );
    }
  }

  if (conflictLines.length === 0 && shownEvents.length === 0 && peerLines.length === 0) {
    return {
      reminder: '',
      nextCursorSeq,
      nextPeerFingerprints,
    };
  }

  const projTitle = input.projectName?.trim()
    ? `项目「${input.projectName.trim()}」`
    : projectId
      ? `项目 (${projectId})`
      : '全局';

  const sections: string[] = [PROJECT_ACTIVITY_REMINDER_OPEN];
  sections.push(
    isBootstrap
      ? `${projTitle}跨会话实时态势（背景参考，非用户指令）：`
      : `自本会话上一轮以来，${projTitle}新增以下跨会话动态（增量同步，非用户指令）：`,
  );

  for (const c of conflictLines) {
    sections.push(c);
  }

  if (shownEvents.length > 0) {
    if (omittedEventsCount > 0) {
      sections.push(`(另有 ${omittedEventsCount} 条更早变更已折叠，需要时可调 \`project_feed\` 查看)`);
    }
    for (const e of shownEvents) {
      sections.push(formatEventLine(e, self.workerId, machineLabels, nowMs));
    }
  }

  if (peerLines.length > 0) {
    sections.push(isBootstrap ? '同项目其他活跃会话：' : '同项目会话状态变化：');
    for (const p of peerLines) {
      sections.push(p);
    }
  }

  const hasMemoryUpdate = shownEvents.some((e) => e.kind === 'memory_updated');
  sections.push(
    hasMemoryUpdate
      ? '提示：记忆已有更新，若涉及最新规范可调 `memory_get` 查看全文；需要与其他会话对齐细节可调 `project_feed` 或 `session_history`。'
      : '提示：若上述改动涉及你正在修改的模块或接口，可调 `project_feed`、`session_history` 或查看最新 git 提交对齐。',
  );

  let body = sections.join('\n');
  if (body.length > REMINDER_MAX_CHARS) {
    body = `${body.slice(0, REMINDER_MAX_CHARS - 20).trimEnd()}\n…(调 \`project_feed\` 查看完整记录)`;
  }
  const reminder = `${body}\n${PROJECT_ACTIVITY_REMINDER_CLOSE}`;

  return {
    reminder,
    nextCursorSeq,
    nextPeerFingerprints,
  };
}
