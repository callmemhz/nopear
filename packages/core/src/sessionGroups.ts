// Sidebar / drawer session list model (shared by web and mobile): filter (all / starred / archived + project + search) and group by project.
import { THINKING_LEVELS, type AgentRuntime, type ApprovalMode, type Project, type RuntimeInfo, type Session, type ThinkingLevel } from '@nopear/protocol';

export type SessionFilter = 'all' | 'starred' | 'archived';
/** Group / project-filter id for sessions without a (known) project. */
export const UNGROUPED = '__none__';

export interface SessionGroup { id: string; name: string; sessions: Session[]; lastActivityAt: string }

export function matchesSearch(s: Session, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return (s.title ?? '').toLowerCase().includes(q) || (s.preview ?? '').toLowerCase().includes(q);
}

/** Sessions passing the status filter and project filter ('' any, UNGROUPED untagged, else a project id), newest first. */
export function filterSessions(all: Session[], filter: SessionFilter, project = ''): Session[] {
  const list = all.filter((s) => (filter === 'archived' ? s.archived : !s.archived && (filter !== 'starred' || s.starred))
    && (project === '' || (project === UNGROUPED ? !s.projectId : s.projectId === project)));
  return list.sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
}

/**
 * Pinned sessions (not in archived view) get their own section; the rest are grouped one group per project, ordered by
 * the group's most recent activity; untagged sessions (or tagged with a project that no longer exists) go to 「未分类」, last.
 * Projects marked `archived` are separated into `archivedGroups` (unless the user explicitly filters by a single project).
 */
export function groupSessions(all: Session[], projects: Record<string, Project>, o: { filter: SessionFilter; project: string; query: string }) {
  const list = filterSessions(all, o.filter, o.project).filter((s) => matchesSearch(s, o.query));
  const pinned = o.filter === 'archived' ? [] : list.filter((s) => s.pinned);
  const rest = o.filter === 'archived' ? list : list.filter((s) => !s.pinned);
  const byId = new Map<string, SessionGroup>();
  for (const s of rest) { // already newest first, so each group's first session sets its lastActivityAt
    const p = s.projectId ? projects[s.projectId] : undefined;
    const id = p ? p.id : UNGROUPED;
    let g = byId.get(id);
    if (!g) { g = { id, name: p ? p.name : '未分类', sessions: [], lastActivityAt: s.lastActivityAt }; byId.set(id, g); }
    g.sessions.push(s);
  }
  const splitArchived = o.project === '';
  // When viewing the main list with no filter/search, include archived projects even if they have 0 active sessions so they remain discoverable and restorable.
  if (splitArchived && o.filter === 'all' && o.query.trim() === '') {
    for (const p of Object.values(projects)) {
      if (p.archived && !byId.has(p.id)) {
        byId.set(p.id, { id: p.id, name: p.name, sessions: [], lastActivityAt: p.updatedAt });
      }
    }
  }
  const allGroups = [...byId.values()].sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
  if (!splitArchived) return { pinned, groups: allGroups, archivedGroups: [] as SessionGroup[] };
  const groups: SessionGroup[] = [];
  const archivedGroups: SessionGroup[] = [];
  for (const g of allGroups) {
    if (g.id !== UNGROUPED && projects[g.id]?.archived) archivedGroups.push(g);
    else groups.push(g);
  }
  return { pinned, groups, archivedGroups };
}

/** Minimal synchronous storage (localStorage-like). */
export interface SyncStorage { getItem(k: string): string | null; setItem(k: string, v: string): void }

/** Collapsed group ids from their persisted JSON form (garbage → empty set). */
export function parseCollapsed(raw: string | null | undefined): Set<string> {
  try {
    const v: unknown = JSON.parse(raw ?? '[]');
    return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}
export const serializeCollapsed = (ids: Set<string>): string => JSON.stringify([...ids]);
/** A new set with `id` toggled. */
export function toggleCollapsed(ids: Set<string>, id: string): Set<string> {
  const next = new Set(ids);
  if (next.has(id)) next.delete(id); else next.add(id);
  return next;
}

export function loadCollapsed(storage: Pick<SyncStorage, 'getItem'> | undefined, key: string): Set<string> {
  try {
    return parseCollapsed(storage?.getItem(key));
  } catch {
    return new Set();
  }
}
export function saveCollapsed(storage: Pick<SyncStorage, 'setItem'> | undefined, key: string, ids: Set<string>): void {
  try { storage?.setItem(key, serializeCollapsed(ids)); } catch { /* not remembered */ }
}

/** The most recently active non-archived session (the mobile app's default screen), or null. */
export function latestSession<S extends Pick<Session, 'archived' | 'lastActivityAt'>>(all: Iterable<S>): S | null {
  let best: S | null = null;
  for (const s of all) if (!s.archived && (!best || s.lastActivityAt > best.lastActivityAt)) best = s;
  return best;
}

/**
 * Machine + cwd for a new session in a project: the open session's machine, else the machine of the group's most recent
 * sessions, else any online machine — whichever is online and has a path for the project.
 */
export function pickProjectTarget(p: Project, o: { current?: string; recent: string[]; online: Set<string> }): { workerId?: string; cwd?: string } {
  const candidates = [...(o.current ? [o.current] : []), ...o.recent, ...Object.keys(p.paths)];
  const w = candidates.find((id) => o.online.has(id) && p.paths[id]);
  return w ? { workerId: w, cwd: p.paths[w]! } : {};
}

const RUNTIME_THINKING_LEVELS: Record<AgentRuntime, readonly ThinkingLevel[]> = {
  pi: THINKING_LEVELS,
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  agy: ['low', 'medium', 'high', 'xhigh'],
  codex: ['low', 'medium', 'high', 'xhigh'],
  grok: ['low', 'medium', 'high', 'xhigh'],
};

/** Clamp a thinking level to one supported by `runtime`. */
export function clampThinkingForRuntime(runtime: AgentRuntime, thinking: ThinkingLevel): ThinkingLevel {
  const levels = RUNTIME_THINKING_LEVELS[runtime] ?? THINKING_LEVELS;
  if (levels.includes(thinking)) return thinking;
  return levels.includes('high') ? 'high' : levels[0]!;
}

export interface ProjectSessionDefaults {
  runtime: AgentRuntime;
  model: string;
  thinking: ThinkingLevel;
  approvalMode?: ApprovalMode;
}

/**
 * Most recently used agent runtime, model, thinking effort (and approval mode) for a project, validated against the
 * target worker's available runtimes/models when provided. Prefers non-archived sessions and sessions on `workerId`.
 */
export function pickProjectSessionDefaults(
  sessions: Iterable<Session>,
  projectId: string,
  opts: { workerId?: string; runtimes?: RuntimeInfo[]; defaultModel?: string; defaultThinking?: ThinkingLevel } = {},
): ProjectSessionDefaults | null {
  if (!projectId) return null;
  const candidates: Session[] = [];
  for (const s of sessions) {
    if (s.projectId === projectId) candidates.push(s);
  }
  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    if (a.archived !== b.archived) return a.archived ? 1 : -1;
    if (opts.workerId) {
      const aMatch = a.workerId === opts.workerId;
      const bMatch = b.workerId === opts.workerId;
      if (aMatch !== bMatch) return aMatch ? -1 : 1;
    }
    return b.lastActivityAt.localeCompare(a.lastActivityAt) || b.createdAt.localeCompare(a.createdAt);
  });

  const runtimes = opts.runtimes && opts.runtimes.length > 0 ? opts.runtimes : undefined;
  for (const s of candidates) {
    const rt: AgentRuntime = s.runtime ?? 'pi';
    if (runtimes) {
      const rtInfo = runtimes.find((r) => r.id === rt);
      if (!rtInfo || !rtInfo.available) continue;
      const modelOk = Boolean(s.model) && (rtInfo.models.length === 0 || rtInfo.models.some((m) => m.id === s.model));
      const model = modelOk ? s.model : (rtInfo.defaultModel || opts.defaultModel || s.model);
      const thinking = clampThinkingForRuntime(rt, s.thinking || opts.defaultThinking || 'medium');
      return { runtime: rt, model, thinking, ...(s.approvalMode ? { approvalMode: s.approvalMode } : {}) };
    }
    // Older worker without `runtimes` metadata only supports 'pi'.
    if (rt !== 'pi') continue;
    const model = s.model || opts.defaultModel || '';
    const thinking = clampThinkingForRuntime(rt, s.thinking || opts.defaultThinking || 'medium');
    return { runtime: rt, model, thinking, ...(s.approvalMode ? { approvalMode: s.approvalMode } : {}) };
  }
  return null;
}

/**
 * Canonical shareable / debuggable web URL for a session (`https://<host>/s/<workerId>/<sessionId>`).
 * Prefers explicit `http(s)` `saasUrl` (essential inside Electron `nopear-app://app` and Mobile),
 * falls back to browser `windowOrigin` when `saasUrl` is relative `''`, and defaults to `https://nopear.dev`.
 */
export function buildSessionUrl(opts: {
  saasUrl?: string;
  windowOrigin?: string;
  workerId: string;
  sessionId: string;
}): string {
  const pickHttpOrigin = (raw?: string): string | null => {
    const trimmed = (raw ?? '').trim().replace(/\/+$/, '');
    return /^https?:\/\//i.test(trimmed) ? trimmed : null;
  };
  const base = pickHttpOrigin(opts.saasUrl) ?? pickHttpOrigin(opts.windowOrigin) ?? 'https://nopear.dev';
  return `${base}/s/${encodeURIComponent(opts.workerId)}/${encodeURIComponent(opts.sessionId)}`;
}
