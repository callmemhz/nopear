// Sidebar / drawer session list model (shared by web and mobile): filter (all / starred / archived + project + search) and group by project.
import {
  THINKING_LEVELS,
  type AgentRuntime,
  type ApprovalMode,
  type Project,
  type RuntimeInfo,
  type Session,
  type ThinkingLevel,
  type WorkerInfo,
} from '@nopear/protocol';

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

export interface GroupSessionSeed {
  workerId?: string;
  projectId?: string | null;
  cwd?: string;
  runtime?: AgentRuntime;
  model?: string;
  thinking?: ThinkingLevel;
  approvalMode?: ApprovalMode;
  updatedAt?: string;
}

export interface InheritedSessionDefaults {
  workerId: string;
  projectId: string;
  cwd: string;
  runtime: AgentRuntime;
  model: string;
  thinking: ThinkingLevel;
  approvalMode: ApprovalMode;
  /** True when derived from Group/session history rather than bare machine fallbacks. */
  hasSeed: boolean;
}

function sessionToSeed(s: Session): GroupSessionSeed {
  return {
    workerId: s.workerId,
    projectId: s.projectId ?? '',
    cwd: s.cwd,
    runtime: s.runtime ?? 'pi',
    model: s.model,
    thinking: s.thinking,
    approvalMode: s.approvalMode ?? 'yolo',
    updatedAt: s.lastActivityAt || s.createdAt,
  };
}

/**
 * Derive initial configuration (`workerId`, `projectId`, `cwd`, `runtime`, `model`, `thinking`, `approvalMode`)
 * for a newly opened tab / new-session draft:
 * 1. Explicit `prefill` (e.g. clicking `+` on a specific Project or Machine in Sidebar) overrides `workerId` / `projectId`.
 * 2. Within a Workspace Group, inherits the most recent configuration used in that Group (`groupSeed` recorded from
 *    last draft/session interaction in that Group, or the most recently active open session in `groupSessions`).
 * 3. Falls back to the most recently active non-archived session across `allSessions`, then to online machine defaults.
 */
export function pickInheritedSessionDefaults(opts: {
  prefill?: { workerId?: string; projectId?: string };
  groupSeed?: GroupSessionSeed | null;
  groupSessions?: Iterable<Session>;
  allSessions?: Iterable<Session>;
  onlineWorkerIds: readonly string[];
  workerInfos: Record<string, WorkerInfo | undefined>;
  projects: Record<string, Project | undefined>;
}): InheritedSessionDefaults {
  const onlineSet = new Set(opts.onlineWorkerIds);
  const canUseWorker = (w?: string): w is string =>
    Boolean(w && (onlineSet.size === 0 || onlineSet.has(w)));

  const groupList = [...(opts.groupSessions ?? [])].sort(
    (a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt) || b.createdAt.localeCompare(a.createdAt),
  );
  const allList = [...(opts.allSessions ?? [])]
    .filter((s) => !s.archived)
    .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt) || b.createdAt.localeCompare(a.createdAt));

  let chosenSeed: GroupSessionSeed | null = null;
  const topGroupSession = groupList.find((s) => canUseWorker(s.workerId)) ?? groupList[0];
  if (opts.groupSeed && (opts.groupSeed.workerId || opts.groupSeed.model || opts.groupSeed.runtime)) {
    const seedTs = opts.groupSeed.updatedAt ?? '';
    const sessTs = topGroupSession?.lastActivityAt ?? '';
    if (!topGroupSession || !seedTs || seedTs >= sessTs) {
      chosenSeed = opts.groupSeed;
    } else {
      chosenSeed = sessionToSeed(topGroupSession);
    }
  } else if (topGroupSession) {
    chosenSeed = sessionToSeed(topGroupSession);
  } else {
    const topGlobal = allList.find((s) => canUseWorker(s.workerId)) ?? allList[0];
    if (topGlobal) chosenSeed = sessionToSeed(topGlobal);
  }

  const workerId =
    (canUseWorker(opts.prefill?.workerId) ? opts.prefill!.workerId : undefined) ??
    (canUseWorker(chosenSeed?.workerId) ? chosenSeed!.workerId : undefined) ??
    groupList.find((s) => canUseWorker(s.workerId))?.workerId ??
    allList.find((s) => canUseWorker(s.workerId))?.workerId ??
    opts.onlineWorkerIds[0] ??
    opts.prefill?.workerId ??
    chosenSeed?.workerId ??
    '';

  const explicitProject = opts.prefill?.projectId !== undefined;
  const projectId = explicitProject ? (opts.prefill!.projectId ?? '') : (chosenSeed?.projectId ?? '');
  const projectCwd = (projectId && workerId && opts.projects[projectId]?.paths[workerId]) || '';
  const info = workerId ? opts.workerInfos[workerId] : undefined;

  let cwd = '';
  if (explicitProject) {
    cwd =
      projectCwd ||
      (chosenSeed?.workerId === workerId && (chosenSeed?.projectId ?? '') === projectId && chosenSeed?.cwd
        ? chosenSeed.cwd
        : '') ||
      info?.defaultCwd ||
      '';
  } else if (chosenSeed && chosenSeed.workerId === workerId && chosenSeed.cwd) {
    cwd = chosenSeed.cwd;
  } else {
    cwd = projectCwd || info?.defaultCwd || '';
  }

  const resolveFromSeed = (seed: GroupSessionSeed): InheritedSessionDefaults | null => {
    if (!seed.runtime && !seed.model) return null;
    const rt: AgentRuntime = seed.runtime ?? 'pi';
    if (info?.runtimes && info.runtimes.length > 0) {
      const rtInfo = info.runtimes.find((r) => r.id === rt && r.available);
      if (!rtInfo) return null;
      const modelOk =
        Boolean(seed.model) && (rtInfo.models.length === 0 || rtInfo.models.some((m) => m.id === seed.model));
      const model = modelOk ? seed.model! : rtInfo.defaultModel || info.defaultModel || '';
      const thinking = clampThinkingForRuntime(rt, seed.thinking || info.defaultThinking || 'high');
      const approvalMode: ApprovalMode = seed.approvalMode ?? 'yolo';
      return { workerId, projectId, cwd, runtime: rt, model, thinking, approvalMode, hasSeed: true };
    }
    if (!info) {
      return {
        workerId,
        projectId,
        cwd,
        runtime: rt,
        model: seed.model ?? '',
        thinking: clampThinkingForRuntime(rt, seed.thinking ?? 'high'),
        approvalMode: seed.approvalMode ?? 'yolo',
        hasSeed: true,
      };
    }
    if (rt === 'pi') {
      return {
        workerId,
        projectId,
        cwd,
        runtime: 'pi',
        model: seed.model || info.defaultModel || '',
        thinking: clampThinkingForRuntime('pi', seed.thinking || info.defaultThinking || 'high'),
        approvalMode: seed.approvalMode ?? 'yolo',
        hasSeed: true,
      };
    }
    return null;
  };

  // When an explicit projectId was requested (e.g. `/new?projectId=p1` or clicking `+` on a project), prefer that project's history first.
  if (explicitProject && projectId) {
    const projDef = pickProjectSessionDefaults(allList, projectId, {
      workerId,
      runtimes: info?.runtimes,
      defaultModel: info?.defaultModel,
      defaultThinking: info?.defaultThinking,
    });
    if (projDef) {
      return {
        workerId,
        projectId,
        cwd,
        runtime: projDef.runtime,
        model: projDef.model,
        thinking: projDef.thinking,
        approvalMode: projDef.approvalMode ?? chosenSeed?.approvalMode ?? 'yolo',
        hasSeed: true,
      };
    }
    // Explicit fresh project with zero sessions falls back to worker defaults (matching project-switch behavior)
    const firstAvailForProj =
      info?.runtimes?.find((r) => r.available && r.id !== 'pi') ?? info?.runtimes?.find((r) => r.available);
    const projRt: AgentRuntime = firstAvailForProj?.id ?? 'pi';
    return {
      workerId,
      projectId,
      cwd,
      runtime: projRt,
      model: firstAvailForProj ? firstAvailForProj.defaultModel : info?.defaultModel ?? '',
      thinking: clampThinkingForRuntime(projRt, info?.defaultThinking ?? 'high'),
      approvalMode: chosenSeed?.approvalMode ?? 'yolo',
      hasSeed: false,
    };
  }

  if (chosenSeed) {
    const fromSeed = resolveFromSeed(chosenSeed);
    if (fromSeed) return fromSeed;
  }

  if (projectId) {
    const projDef = pickProjectSessionDefaults(allList, projectId, {
      workerId,
      runtimes: info?.runtimes,
      defaultModel: info?.defaultModel,
      defaultThinking: info?.defaultThinking,
    });
    if (projDef) {
      return {
        workerId,
        projectId,
        cwd,
        runtime: projDef.runtime,
        model: projDef.model,
        thinking: projDef.thinking,
        approvalMode: projDef.approvalMode ?? 'yolo',
        hasSeed: true,
      };
    }
  }

  const firstAvail =
    info?.runtimes?.find((r) => r.available && r.id !== 'pi') ?? info?.runtimes?.find((r) => r.available);
  const nextRt: AgentRuntime = firstAvail?.id ?? 'pi';
  return {
    workerId,
    projectId,
    cwd,
    runtime: nextRt,
    model: firstAvail ? firstAvail.defaultModel : info?.defaultModel ?? '',
    thinking: clampThinkingForRuntime(nextRt, info?.defaultThinking ?? 'high'),
    approvalMode: 'yolo',
    hasSeed: false,
  };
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
