// Local collaboration cache: the account's project list (for cwd auto-tagging and card paths) and
// global / project memories (for the synchronous systemPromptAppend hook). Filled via SaaS tools over the tunnel;
// memory entries go stale after ttlMs — a stale read returns the old value and refreshes in the background.
import { DOT_WAR_ROOM_SYSTEM_PROMPT, isDotSession } from '@nopear/core/dot';
import { formatLinkedSessionsReminder, resolveLinkedSessionFamily } from '@nopear/core/linkedSessions';
import { buildProjectActivityDigest } from '@nopear/core/projectActivity';
import {
  memoryKey,
  sessionIndexEntry,
  sessionKey,
  type MemoryDoc,
  type MemoryScope,
  type Project,
  type ProjectActivityEvent,
  type ProjectActivityReport,
  type Session,
  type SessionIndexEntry,
  type ToolName,
} from '@nopear/protocol';
import type { CollabLink } from './link';

const TTL_MS = 30_000;
const LINKED_SESSIONS_TTL_MS = 4_000;
const LINKED_SESSIONS_TIMEOUT_MS = 1_500;
const LOCAL_ACTIVITY_RING_MAX = 80;

interface MemEntry { content: string; at: number }
interface FeedCacheEntry {
  latestSeq: number;
  events: ProjectActivityEvent[];
  machineLabels: Record<string, string>;
  at: number;
}
interface SessionDigestCursor {
  remoteSeq?: number;
  localSeq?: number;
  peerFingerprints: Map<string, string>;
}

export class CollabCache {
  private projects = new Map<string, Project>();
  /** A project_list has been applied since construction / the last reset(): the project list is known. */
  private loaded = false;
  private memories = new Map<string, MemEntry>();
  private inflight = new Map<string, Promise<void>>();
  private sessionIndexCache: { entries: SessionIndexEntry[]; at: number } | null = null;
  private sessionIndexInflight: Promise<SessionIndexEntry[] | null> | null = null;
  private feedCache = new Map<string, FeedCacheEntry>();
  private feedInflight = new Map<string, Promise<FeedCacheEntry | null>>();
  private sessionCursors = new Map<string, SessionDigestCursor>();
  private localFallbackSeq = 0;
  private localFallbackEvents: ProjectActivityEvent[] = [];
  /** Bumped by reset(): replies to requests started before it (e.g. the previous owner's) are dropped. */
  private epoch = 0;
  /** Latest project_list request; an older reply arriving after a newer one is not applied. */
  private projectSeq = 0;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(private readonly o: { link: () => CollabLink | undefined; workerId: string; ttlMs?: number; now?: () => number }) {
    this.ttlMs = o.ttlMs ?? TTL_MS;
    this.now = o.now ?? Date.now;
  }

  /** Re-fetches project_list and returns the new id set. Returns null — keeping the cached list — on failure, a
   *  malformed result, or when superseded (a newer refresh or a reset() started meanwhile). */
  async refreshProjects(): Promise<Set<string> | null> {
    const seq = ++this.projectSeq;
    const epoch = this.epoch;
    const result = await this.call('project_list', {});
    if (result === undefined || seq !== this.projectSeq || epoch !== this.epoch) return null;
    const list = (result as { projects?: unknown } | null)?.projects;
    if (!Array.isArray(list) || !list.every(isProject)) {
      console.warn('[nopear] collab: malformed project_list result; keeping the cached projects');
      return null;
    }
    this.projects = new Map(list.map((p) => [p.id, p]));
    this.loaded = true;
    return this.projectIds();
  }

  /** Claim changed (claimed by / unbound from an account): drop projects + memories; in-flight replies are ignored. */
  reset(): void {
    this.epoch++;
    this.projectSeq++;
    this.projects = new Map();
    this.loaded = false;
    this.memories = new Map();
    this.inflight = new Map();
    this.sessionIndexCache = null;
    this.sessionIndexInflight = null;
    this.feedCache.clear();
    this.feedInflight.clear();
    this.sessionCursors.clear();
    this.localFallbackSeq = 0;
    this.localFallbackEvents = [];
  }

  /** Force next turn's `<linked-sessions-reminder>` check to re-query SaaS `session_list`. */
  invalidateSessionIndex(): void {
    this.sessionIndexCache = null;
  }

  /** Force next turn's `<project-activity-reminder>` check to re-query SaaS `project_feed`. */
  invalidateActivityFeed(): void {
    this.feedCache.clear();
  }

  /** Handle SaaS `memories.changed` push: refresh cached memory doc immediately & bust feed cache. */
  handleMemoriesChanged(scope: MemoryScope, projectId: string | null): void {
    this.invalidateActivityFeed();
    void this.prefetchMemory(scope, projectId);
  }

  /** Record a local-only fallback event when SaaS is offline or E2E prevents plaintext cloud activity sync. */
  recordLocalFallbackActivity(report: ProjectActivityReport): void {
    const seq = ++this.localFallbackSeq;
    this.localFallbackEvents.push({
      seq,
      projectId: report.projectId,
      kind: report.kind,
      workerId: this.o.workerId,
      sessionId: report.sessionId,
      ...(report.sessionTitle ? { sessionTitle: report.sessionTitle } : {}),
      ...(report.linkName ? { linkName: report.linkName } : {}),
      ...(report.cwd ? { cwd: report.cwd } : {}),
      ...(report.gitBranch ? { gitBranch: report.gitBranch } : {}),
      ...(report.commits ? { commits: report.commits } : {}),
      ...(report.touchedPaths ? { touchedPaths: report.touchedPaths } : {}),
      summary: report.summary,
      createdAt: new Date(this.now()).toISOString(),
    });
    if (this.localFallbackEvents.length > LOCAL_ACTIVITY_RING_MAX) {
      this.localFallbackEvents.splice(0, this.localFallbackEvents.length - LOCAL_ACTIVITY_RING_MAX);
    }
  }

  /**
   * Ensure Global Memory + Project Memory (when tagged) are warmed before a cold session builds its System Prompt,
   * bounded by a fast timeout so offline tunnels never block session launch.
   */
  async prepareSessionContext(meta: { projectId?: string }): Promise<void> {
    const link = this.o.link();
    if (!link || !link.connected()) return;
    const waits: Promise<void>[] = [];
    const gEntry = this.memories.get(memoryKey('global', null));
    if (!gEntry || this.now() - gEntry.at >= this.ttlMs) {
      waits.push(this.prefetchMemory('global', null));
    }
    if (meta.projectId) {
      const pEntry = this.memories.get(memoryKey('project', meta.projectId));
      if (!pEntry || this.now() - pEntry.at >= this.ttlMs) {
        waits.push(this.prefetchMemory('project', meta.projectId));
      }
    }
    if (waits.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all(waits),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, LINKED_SESSIONS_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Builds the per-turn `<linked-sessions-reminder>` live radar for sessions belonging to a >= 2 node
   * parent/child family tree across all online/indexed machines. Returns `undefined` for standalone sessions.
   */
  async linkedSessionsReminder(
    meta: { id: string },
    localSessions: readonly Session[],
  ): Promise<string | undefined> {
    const merged = await this.readMergedSessions(localSessions);
    const reminder = formatLinkedSessionsReminder(
      merged,
      { workerId: this.o.workerId, sessionId: meta.id },
      {},
    );
    return reminder || undefined;
  }

  /**
   * Combined per-turn dynamic context prefix:
   * 1. `<linked-sessions-reminder>` for multi-node parent/child session trees
   * 2. `<project-activity-reminder>` for cursor-based cross-session Git/memory/recap deltas & same-cwd conflict alerts
   */
  async turnContextPrefix(
    meta: { id: string; projectId?: string; cwd: string; gitBranch?: string },
    localSessions: readonly Session[],
  ): Promise<string | undefined> {
    const projectId = meta.projectId ?? this.matchProject(meta.cwd) ?? null;
    const link = this.o.link();
    const useRemoteFeed = Boolean(link && link.connected() && !link.e2eEnabled?.());

    const [mergedSessions, remoteFeed] = await Promise.all([
      this.readMergedSessions(localSessions),
      useRemoteFeed ? this.readProjectFeed(projectId) : Promise.resolve(null),
    ]);

    const selfRef = { workerId: this.o.workerId, sessionId: meta.id };
    const machineLabels = remoteFeed?.machineLabels ?? {};
    const linkedReminder = formatLinkedSessionsReminder(mergedSessions, selfRef, machineLabels);
    const family = resolveLinkedSessionFamily(mergedSessions, selfRef);
    const linkedFamilyKeys =
      family.length >= 2 ? new Set(family.map((n) => sessionKey(n.workerId, n.sessionId))) : undefined;

    const prevCursor = this.sessionCursors.get(meta.id);
    const usingRemote = remoteFeed !== null;
    const events = usingRemote ? remoteFeed.events : this.localFallbackEvents;
    const latestSeq = usingRemote ? remoteFeed.latestSeq : this.localFallbackSeq;
    const lastSeenSeq = usingRemote ? prevCursor?.remoteSeq : prevCursor?.localSeq;

    const digest = buildProjectActivityDigest({
      self: {
        workerId: this.o.workerId,
        sessionId: meta.id,
        projectId,
        cwd: meta.cwd,
        gitBranch: meta.gitBranch ?? null,
      },
      projectName: projectId ? this.projectName(projectId) : undefined,
      sessions: mergedSessions,
      linkedFamilyKeys,
      events,
      latestSeq,
      lastSeenSeq,
      lastPeerFingerprints: prevCursor?.peerFingerprints,
      machineLabels,
      nowMs: this.now(),
    });

    this.sessionCursors.set(meta.id, {
      remoteSeq: usingRemote ? digest.nextCursorSeq : prevCursor?.remoteSeq,
      localSeq: usingRemote ? prevCursor?.localSeq : digest.nextCursorSeq,
      peerFingerprints: digest.nextPeerFingerprints,
    });

    const combined = [linkedReminder, digest.reminder].filter(Boolean).join('\n\n');
    return combined || undefined;
  }

  private async readMergedSessions(localSessions: readonly Session[]): Promise<SessionIndexEntry[]> {
    const remote = await this.readSessionIndex();
    const byKey = new Map<string, SessionIndexEntry>();
    for (const e of remote) {
      byKey.set(`${e.workerId}:${e.sessionId}`, e);
    }
    for (const s of localSessions) {
      const entry = sessionIndexEntry(s);
      byKey.set(`${entry.workerId}:${entry.sessionId}`, entry);
    }
    return [...byKey.values()];
  }

  private async readProjectFeed(projectId: string | null): Promise<FeedCacheEntry | null> {
    const cacheKey = projectId ?? '__global__';
    const cached = this.feedCache.get(cacheKey);
    if (cached && this.now() - cached.at < LINKED_SESSIONS_TTL_MS) {
      return cached;
    }
    const link = this.o.link();
    if (!link || !link.connected()) {
      return cached ?? null;
    }
    let p = this.feedInflight.get(cacheKey);
    if (!p) {
      const epoch = this.epoch;
      const started = (async (): Promise<FeedCacheEntry | null> => {
        const res = await this.call('project_feed', {
          projectId,
          includeGlobal: true,
          limit: 30,
        });
        if (res === undefined || epoch !== this.epoch) return null;
        const body = res as {
          latestSeq?: unknown;
          events?: unknown;
          machineLabels?: unknown;
        } | null;
        if (!body || !Array.isArray(body.events)) return null;
        const latestSeq = typeof body.latestSeq === 'number' && Number.isFinite(body.latestSeq) ? body.latestSeq : 0;
        const events = body.events.filter(isProjectActivityEvent);
        const machineLabels: Record<string, string> = {};
        if (body.machineLabels && typeof body.machineLabels === 'object' && !Array.isArray(body.machineLabels)) {
          for (const [k, v] of Object.entries(body.machineLabels as Record<string, unknown>)) {
            if (typeof v === 'string' && v) machineLabels[k] = v;
          }
        }
        const entry: FeedCacheEntry = { latestSeq, events, machineLabels, at: this.now() };
        this.feedCache.set(cacheKey, entry);
        return entry;
      })().finally(() => {
        if (this.feedInflight.get(cacheKey) === started) this.feedInflight.delete(cacheKey);
      });
      this.feedInflight.set(cacheKey, started);
      p = started;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const fresh = await Promise.race([
        p,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), LINKED_SESSIONS_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
      return fresh ?? cached ?? null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async readSessionIndex(): Promise<SessionIndexEntry[]> {
    const cached = this.sessionIndexCache;
    if (cached && this.now() - cached.at < LINKED_SESSIONS_TTL_MS) {
      return cached.entries;
    }
    const link = this.o.link();
    if (!link || !link.connected()) {
      return cached?.entries ?? [];
    }
    let p = this.sessionIndexInflight;
    if (!p) {
      const epoch = this.epoch;
      const started = (async (): Promise<SessionIndexEntry[] | null> => {
        const res = await this.call('session_list', { limit: 200 });
        if (res === undefined || epoch !== this.epoch) return null;
        const raw = (res as { sessions?: unknown } | null)?.sessions;
        if (!Array.isArray(raw)) return null;
        const entries = raw.filter(isSessionIndexEntry);
        this.sessionIndexCache = { entries, at: this.now() };
        return entries;
      })().finally(() => {
        if (this.sessionIndexInflight === started) this.sessionIndexInflight = null;
      });
      this.sessionIndexInflight = started;
      p = started;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const fresh = await Promise.race([
        p,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), LINKED_SESSIONS_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
      return fresh ?? cached?.entries ?? [];
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** False until the first successful refreshProjects() (and again after reset()): an empty cache then means
   *  "unknown", not "no projects" — card paths must not be judged missing yet. */
  projectsLoaded(): boolean {
    return this.loaded;
  }

  projectIds(): Set<string> {
    return new Set(this.projects.keys());
  }

  projectPath(id: string): string | undefined {
    return this.projects.get(id)?.paths[this.o.workerId];
  }

  projectName(id: string): string | undefined {
    return this.projects.get(id)?.name;
  }

  /** D6: project whose local path is cwd or an ancestor of it (path-separator boundary); longest path wins. */
  matchProject(cwd: string): string | undefined {
    let best: { id: string; len: number } | undefined;
    for (const p of this.projects.values()) {
      const raw = p.paths[this.o.workerId];
      if (!raw) continue;
      const base = raw.length > 1 ? raw.replace(/\/+$/, '') : raw;
      const hit = cwd === base || cwd.startsWith(base.endsWith('/') ? base : `${base}/`);
      if (hit && (!best || base.length > best.len)) best = { id: p.id, len: base.length };
    }
    return best?.id;
  }

  /** Fetches one memory doc into the cache (concurrent calls share one request; failures keep the old value). */
  prefetchMemory(scope: MemoryScope, projectId: string | null): Promise<void> {
    const key = memoryKey(scope, projectId);
    const pending = this.inflight.get(key);
    if (pending) return pending;
    const epoch = this.epoch;
    const inflight = this.inflight;
    const p = (async () => {
      const args: Record<string, unknown> = scope === 'global' ? { scope } : { scope, projectId };
      const result = await this.call('memory_get', args);
      if (result === undefined || epoch !== this.epoch) return;
      const doc = (result as { memory?: unknown } | null)?.memory;
      if (isMemoryDoc(doc)) this.memories.set(key, { content: doc.content, at: this.now() });
      else console.warn(`[nopear] collab: malformed memory_get result for ${key}; keeping the cached value`);
    })().finally(() => { if (inflight.get(key) === p) inflight.delete(key); });
    inflight.set(key, p);
    return p;
  }

  /** Sync hook: War Room guidelines (when isDot) + "# 用户全局记忆" (+ "# 项目记忆（<name>）" when tagged) from the local cache; empty sections omitted. */
  systemPromptAppend(meta: { projectId?: string; isDot?: boolean; title?: string }): string | undefined {
    const parts: string[] = [];
    if (isDotSession({ isDot: meta.isDot, title: meta.title ?? '' })) {
      parts.push(DOT_WAR_ROOM_SYSTEM_PROMPT);
    }
    const g = this.read('global', null);
    if (g?.trim()) parts.push(`# 用户全局记忆\n\n${g}`);
    if (meta.projectId) {
      const p = this.read('project', meta.projectId);
      if (p?.trim()) parts.push(`# 项目记忆（${this.projectName(meta.projectId) ?? meta.projectId}）\n\n${p}`);
    }
    return parts.length ? parts.join('\n\n') : undefined;
  }

  private read(scope: MemoryScope, projectId: string | null): string | undefined {
    const e = this.memories.get(memoryKey(scope, projectId));
    if (!e || this.now() - e.at >= this.ttlMs) void this.prefetchMemory(scope, projectId);
    return e?.content;
  }

  /** Tool result, or undefined (logged) when unreachable / failed. */
  private async call(name: ToolName, args: Record<string, unknown>): Promise<unknown> {
    const link = this.o.link();
    if (!link) return undefined;
    try {
      const out = await link.callTool(name, args);
      if (out.ok) return out.result;
      console.warn(`[nopear] collab: ${name} failed: ${out.error.code} ${out.error.message}`);
    } catch (e) {
      console.warn(`[nopear] collab: ${name} failed: ${(e as Error).message}`);
    }
    return undefined;
  }
}

function isProject(v: unknown): v is Project {
  const p = v as Project | null;
  return !!p && typeof p === 'object' && typeof p.id === 'string' && typeof p.name === 'string'
    && !!p.paths && typeof p.paths === 'object';
}

function isMemoryDoc(v: unknown): v is MemoryDoc {
  return !!v && typeof v === 'object' && typeof (v as MemoryDoc).content === 'string';
}

function isSessionIndexEntry(v: unknown): v is SessionIndexEntry {
  const s = v as SessionIndexEntry | null;
  return !!s && typeof s === 'object' && typeof s.workerId === 'string' && typeof s.sessionId === 'string'
    && typeof s.title === 'string' && typeof s.status === 'string';
}

function isProjectActivityEvent(v: unknown): v is ProjectActivityEvent {
  const e = v as ProjectActivityEvent | null;
  return (
    !!e &&
    typeof e === 'object' &&
    typeof e.seq === 'number' &&
    typeof e.kind === 'string' &&
    typeof e.summary === 'string' &&
    typeof e.createdAt === 'string'
  );
}
