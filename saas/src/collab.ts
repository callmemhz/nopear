// Collab service — SaaS collaboration hub logic shared by REST, MCP, /api/tools and tunnel frames.
// The store does not cascade; every cascade (delete project, unbind machine) and every dispatch lives here.
import {
  applyApiProviderPatches, CARD_MOVE_STATES, CARD_STATES, MEMORY_MAX_BYTES,
  type AccountApiProviderPatch, type AccountSettings, type AppLogLevel, type AutoCompactSettings, type Card, type CardPatch, type CardState,
  type HostedApp, type HostedAppDeployInput, type HostedAppLogEntry, type HostedAppPatch, type MemoryDoc, type MemoryScope,
  type Project, type ProjectActivityEvent,
  type Routine, type RoutineCreateInput, type RoutinePatch, type RoutineRun,
  type RpcOp, type SaasEvent, type SaasToWorker, type SessionIndexEntry, type ToolErrorCode, type ToolOutcome,
  type WorkerToSaas,
} from '@nopear/protocol';
import { summarizeMemoryDelta } from '@nopear/core/projectActivity';
import type { HostedAppsManager } from './apps';
import type { RoutinesManager } from './routines';
import type { ProjectActivityInsert, SaasStore, WorkerRow } from './store';
import { executeTool } from './tools';

export interface CollabHub {
  isOnline(workerId: string): boolean;
  sendToWorker(workerId: string, f: SaasToWorker): boolean;
  plainRpc(workerId: string, op: RpcOp, args: unknown, timeoutMs?: number): Promise<ToolOutcome>;
  pushAuthz(workerId: string): Promise<void>;
}
export interface CollabEvents { emit(userId: string, e: SaasEvent): void }
export type ToolCaller = { userId: string; workerId: string | null; sessionId?: string };

export class CollabError extends Error {
  constructor(readonly code: ToolErrorCode, message: string) {
    super(message);
    this.name = 'CollabError';
  }
}

export interface MachineSummary { workerId: string; label: string; online: boolean; runningCards: Card[] }

const SESSION_LIMIT_DEFAULT = 50;
const SESSION_LIMIT_MAX = 500;
/** `projectId` input: absent (undefined), `null` (no project) or a non-empty string; anything else → `bad_request`. */
function checkProjectIdInput(v: unknown): void {
  if (v !== undefined && v !== null && (typeof v !== 'string' || v === '')) {
    throw new CollabError('bad_request', 'projectId must be a non-empty string or null');
  }
}
/** Optional string filter/id: absent or a string; anything else → `bad_request`. */
function checkOptString(name: string, v: unknown): void {
  if (v !== undefined && typeof v !== 'string') throw new CollabError('bad_request', `${name} must be a string`);
}
/** Cards a worker holds in its `cards` set. */
const inWorkerSet = (c: Card | null, workerId: string): boolean =>
  !!c && c.workerId === workerId && (c.state === 'queued' || c.state === 'running');

export class Collab {
  readonly store: SaasStore;
  readonly hub: CollabHub;
  readonly apps?: HostedAppsManager;
  readonly routines?: RoutinesManager;
  private events: CollabEvents;

  constructor(opts: { store: SaasStore; hub: CollabHub; events: CollabEvents; apps?: HostedAppsManager; routines?: RoutinesManager }) {
    this.store = opts.store;
    this.hub = opts.hub;
    this.events = opts.events;
    this.apps = opts.apps;
    this.routines = opts.routines;
  }

  private requireApps(): HostedAppsManager {
    if (!this.apps) throw new CollabError('internal', 'Hosted apps service is not initialized on this server');
    return this.apps;
  }

  private requireRoutines(): RoutinesManager {
    if (!this.routines) throw new CollabError('internal', 'Routines service is not initialized on this server');
    return this.routines;
  }

  // ---------- helpers ----------
  /** Throws `forbidden` unless `workerId` is a machine of this user. */
  async requireWorker(userId: string, workerId: string): Promise<WorkerRow> {
    const w = await this.store.workers.get(workerId);
    if (!w || w.userId !== userId) throw new CollabError('forbidden', `machine ${workerId} does not belong to this account`);
    return w;
  }

  private async requireCard(userId: string, id: string): Promise<Card> {
    const c = await this.store.cards.get(userId, id);
    if (!c) throw new CollabError('not_found', `card ${id} not found`);
    return c;
  }

  private async checkPaths(userId: string, paths: unknown): Promise<Record<string, string>> {
    if (typeof paths !== 'object' || paths === null || Array.isArray(paths)) throw new CollabError('bad_request', 'paths must be an object');
    const out: Record<string, string> = {};
    for (const [workerId, p] of Object.entries(paths as Record<string, unknown>)) {
      if (typeof p !== 'string' || !p.startsWith('/')) throw new CollabError('bad_request', `path for machine ${workerId} must be an absolute path`);
      await this.requireWorker(userId, workerId);
      out[workerId] = p;
    }
    return out;
  }

  private async notifyProjectsChanged(userId: string): Promise<void> {
    for (const w of await this.store.workers.listByUser(userId)) {
      if (this.hub.isOnline(w.workerId)) this.hub.sendToWorker(w.workerId, { t: 'projects.changed' });
    }
  }

  private async notifyMemoriesChanged(userId: string, scope: MemoryScope, projectId: string | null): Promise<void> {
    for (const w of await this.store.workers.listByUser(userId)) {
      if (this.hub.isOnline(w.workerId)) {
        this.hub.sendToWorker(w.workerId, { t: 'memories.changed', scope, projectId });
      }
    }
  }

  /**
   * Recompute and push the worker's queued+running card set (no-op while offline; `hello` re-pushes). Scoped to the
   * machine's current owner: an unclaimed machine gets an empty set, never cards left behind by a previous owner.
   */
  async dispatch(workerId: string): Promise<void> {
    if (!this.hub.isOnline(workerId)) return;
    const userId = await this.claimedOwner(workerId);
    const cards = userId ? await this.store.cards.forWorker(workerId, userId) : [];
    this.hub.sendToWorker(workerId, { t: 'cards', cards });
  }

  private async dispatchChanged(before: Card | null, after: Card | null): Promise<void> {
    const ids = new Set<string>();
    for (const c of [before, after]) if (c?.workerId) ids.add(c.workerId);
    for (const w of ids) if (inWorkerSet(before, w) || inWorkerSet(after, w)) await this.dispatch(w);
  }

  // ---------- projects ----------
  listProjects(userId: string): Promise<Project[]> {
    return this.store.projects.list(userId);
  }

  async getProject(userId: string, id: string): Promise<Project> {
    const p = await this.store.projects.get(userId, id);
    if (!p) throw new CollabError('not_found', `project ${id} not found`);
    return p;
  }

  async createProject(userId: string, input: { name: string; description?: string; paths?: Record<string, string> }): Promise<Project> {
    if (typeof input.name !== 'string' || !input.name.trim()) throw new CollabError('bad_request', 'name is required');
    if (input.description !== undefined && typeof input.description !== 'string') throw new CollabError('bad_request', 'description must be a string');
    const paths = await this.checkPaths(userId, input.paths ?? {});
    const p = await this.store.projects.create(userId, { name: input.name, description: input.description ?? '', paths });
    this.events.emit(userId, { type: 'project.updated', project: p });
    await this.notifyProjectsChanged(userId);
    return p;
  }

  async updateProject(userId: string, id: string, patch: { name?: string; description?: string; paths?: Record<string, string>; archived?: boolean }): Promise<Project> {
    await this.getProject(userId, id);
    if (patch.name !== undefined && (typeof patch.name !== 'string' || !patch.name.trim())) throw new CollabError('bad_request', 'name must be non-empty');
    if (patch.description !== undefined && typeof patch.description !== 'string') throw new CollabError('bad_request', 'description must be a string');
    if (patch.archived !== undefined && typeof patch.archived !== 'boolean') throw new CollabError('bad_request', 'archived must be a boolean');
    const paths = patch.paths === undefined ? undefined : await this.checkPaths(userId, patch.paths);
    const p = await this.store.projects.update(userId, id, { name: patch.name, description: patch.description, paths, archived: patch.archived });
    if (!p) throw new CollabError('not_found', `project ${id} not found`);
    this.events.emit(userId, { type: 'project.updated', project: p });
    await this.notifyProjectsChanged(userId);
    return p;
  }

  /** cards deleted (running sessions interrupted via `cards`), memory deleted, index tags cleared. */
  async deleteProject(userId: string, id: string): Promise<void> {
    if (!(await this.store.projects.delete(userId, id))) throw new CollabError('not_found', `project ${id} not found`);
    const cards = await this.store.cards.deleteByProject(userId, id);
    await this.store.memories.deleteProject(userId, id);
    await this.store.projectActivity.deleteProject(userId, id);
    await this.store.sessionIndex.clearProject(userId, id);
    for (const c of cards) this.events.emit(userId, { type: 'card.removed', cardId: c.id });
    const workers = new Set<string>();
    for (const c of cards) if (c.workerId && inWorkerSet(c, c.workerId)) workers.add(c.workerId);
    for (const w of workers) await this.dispatch(w);
    this.events.emit(userId, { type: 'project.removed', projectId: id });
    await this.notifyProjectsChanged(userId);
  }

  // ---------- cards ----------
  async listCards(userId: string, f: { projectId?: string; state?: CardState; workerId?: string }): Promise<Card[]> {
    if (f.state !== undefined && !CARD_STATES.includes(f.state)) throw new CollabError('bad_request', `unknown state: ${String(f.state)}`);
    checkOptString('projectId', f.projectId);
    checkOptString('workerId', f.workerId);
    return this.store.cards.list(userId, f);
  }

  async createCard(userId: string, input: { title: string; body?: string; projectId?: string | null }): Promise<Card> {
    if (typeof input.title !== 'string' || !input.title.trim()) throw new CollabError('bad_request', 'title is required');
    if (input.body !== undefined && typeof input.body !== 'string') throw new CollabError('bad_request', 'body must be a string');
    checkProjectIdInput(input.projectId);
    const projectId = input.projectId ?? null;
    if (projectId !== null) await this.getProject(userId, projectId);
    const order = (await this.store.cards.maxOrder(userId, 'inbox', null)) + 1;
    const c = await this.store.cards.create(userId, { title: input.title, body: input.body ?? '', projectId, order });
    this.events.emit(userId, { type: 'card.updated', card: c });
    return c;
  }

  /** Card state rules (shared by REST PATCH and card_move / card_update). */
  async patchCard(userId: string, id: string, patch: CardPatch): Promise<Card> {
    const before = await this.requireCard(userId, id);
    const { state, workerId } = patch;
    if (state !== undefined && !CARD_MOVE_STATES.includes(state)) {
      throw new CollabError('bad_request', `state ${String(state)} cannot be set; allowed: ${CARD_MOVE_STATES.join('|')}`);
    }
    if (workerId !== undefined && state === undefined) throw new CollabError('bad_request', 'workerId requires state');
    if (state === 'queued' && !workerId) throw new CollabError('bad_request', 'moving to queued requires workerId');
    checkOptString('workerId', workerId);
    checkProjectIdInput(patch.projectId);
    if (patch.title !== undefined && (typeof patch.title !== 'string' || !patch.title.trim())) throw new CollabError('bad_request', 'title must be non-empty');
    if (patch.body !== undefined && typeof patch.body !== 'string') throw new CollabError('bad_request', 'body must be a string');
    if (patch.order !== undefined && (typeof patch.order !== 'number' || !Number.isFinite(patch.order))) {
      throw new CollabError('bad_request', 'order must be a number');
    }
    if (patch.projectId) await this.getProject(userId, patch.projectId);

    const upd: Parameters<SaasStore['cards']['update']>[2] = {
      title: patch.title, body: patch.body, projectId: patch.projectId, order: patch.order,
    };
    if (state !== undefined) {
      let target: string | null;
      if (state === 'queued') {
        await this.requireWorker(userId, workerId!);
        target = workerId!;
      } else {
        target = state === 'inbox' ? null : before.workerId;
      }
      const sameColumn = before.state === state && (state !== 'queued' || before.workerId === target);
      upd.state = state;
      upd.workerId = target;
      if (state === 'inbox' || target !== before.workerId) upd.sessionId = null;
      if (patch.order === undefined && !sameColumn) {
        upd.order = (await this.store.cards.maxOrder(userId, state, state === 'queued' ? target : null)) + 1;
      }
    }
    const after = await this.store.cards.update(userId, id, upd);
    if (!after) throw new CollabError('not_found', `card ${id} not found`);
    this.events.emit(userId, { type: 'card.updated', card: after });
    await this.dispatchChanged(before, after);
    return after;
  }

  async deleteCard(userId: string, id: string): Promise<void> {
    const before = await this.requireCard(userId, id);
    if (!(await this.store.cards.delete(userId, id))) throw new CollabError('not_found', `card ${id} not found`);
    this.events.emit(userId, { type: 'card.removed', cardId: id });
    await this.dispatchChanged(before, null);
  }

  // ---------- memory ----------
  private async checkMemoryScope(userId: string, scope: MemoryScope, projectId: string | null): Promise<string | null> {
    if (scope === 'global') return null;
    if (scope !== 'project') throw new CollabError('bad_request', `unknown scope: ${String(scope)}`);
    if (!projectId) throw new CollabError('bad_request', 'projectId is required for project scope');
    checkOptString('projectId', projectId);
    await this.getProject(userId, projectId);
    return projectId;
  }

  async getMemory(userId: string, scope: MemoryScope, projectId: string | null): Promise<MemoryDoc> {
    const pid = await this.checkMemoryScope(userId, scope, projectId);
    return (await this.store.memories.get(userId, scope, pid)) ?? { scope, projectId: pid, content: '', updatedAt: '' };
  }

  async putMemory(
    userId: string,
    scope: MemoryScope,
    projectId: string | null,
    content: string,
    actor?: { workerId?: string | null; sessionId?: string; mode?: 'append' | 'replace' },
  ): Promise<MemoryDoc> {
    const pid = await this.checkMemoryScope(userId, scope, projectId);
    if (typeof content !== 'string') throw new CollabError('bad_request', 'content must be a string');
    if (Buffer.byteLength(content, 'utf8') > MEMORY_MAX_BYTES) throw new CollabError('too_large', `memory exceeds ${MEMORY_MAX_BYTES} bytes`);
    const prev = await this.store.memories.get(userId, scope, pid);
    const m = await this.store.memories.put(userId, scope, pid, content);
    this.events.emit(userId, { type: 'memory.updated', memory: m });

    // Record deterministic memory delta in project activity feed & broadcast live refresh to online workers
    const project = pid ? await this.store.projects.get(userId, pid) : null;
    const deltaSummary = summarizeMemoryDelta(
      prev?.content ?? '',
      content,
      actor?.mode ?? 'replace',
      scope,
      project?.name,
    );
    if (deltaSummary) {
      let sessionTitle: string | undefined;
      let linkName: string | undefined;
      if (actor?.workerId && actor?.sessionId) {
        const indexed = await this.store.sessionIndex.query(userId, { workerId: actor.workerId, limit: 200 });
        const hit = indexed.find((s) => s.sessionId === actor.sessionId);
        if (hit) {
          sessionTitle = hit.title;
          linkName = hit.linkName ?? undefined;
        }
      }
      await this.recordProjectActivity(userId, {
        projectId: pid,
        kind: 'memory_updated',
        workerId: actor?.workerId ?? null,
        sessionId: actor?.sessionId ?? null,
        ...(sessionTitle ? { sessionTitle } : {}),
        ...(linkName ? { linkName } : {}),
        summary: deltaSummary,
      });
    }
    await this.notifyMemoriesChanged(userId, scope, pid);
    return m;
  }

  // ---------- cross-session project activity feed ----------
  async recordProjectActivity(userId: string, input: ProjectActivityInsert): Promise<ProjectActivityEvent | null> {
    const summary = typeof input.summary === 'string' ? input.summary.trim().slice(0, 320) : '';
    if (!summary) return null;
    if (input.projectId !== null) {
      const p = await this.store.projects.get(userId, input.projectId);
      if (!p) return null;
    }
    // Deduplicate back-to-back identical events from the same session
    const recent = await this.store.projectActivity.query(userId, {
      projectId: input.projectId,
      includeGlobal: input.projectId === null,
      limit: 3,
    });
    const last = recent.events.at(-1);
    if (
      last &&
      last.kind === input.kind &&
      last.projectId === input.projectId &&
      last.workerId === input.workerId &&
      last.sessionId === input.sessionId &&
      last.summary === summary
    ) {
      return last;
    }
    return this.store.projectActivity.append(userId, {
      ...input,
      summary,
      ...(input.sessionTitle ? { sessionTitle: input.sessionTitle.trim().slice(0, 120) } : {}),
      ...(input.linkName ? { linkName: input.linkName.trim().slice(0, 48) } : {}),
      ...(input.cwd ? { cwd: input.cwd.trim().slice(0, 300) } : {}),
      ...(input.gitBranch ? { gitBranch: input.gitBranch.trim().slice(0, 120) } : {}),
      ...(input.commits ? { commits: input.commits.slice(0, 6).map((c) => ({ sha: String(c.sha ?? '').slice(0, 16), subject: String(c.subject ?? '').trim().slice(0, 180) })) } : {}),
      ...(input.touchedPaths ? { touchedPaths: input.touchedPaths.slice(0, 8).map((p) => String(p ?? '').trim().slice(0, 80)).filter(Boolean) } : {}),
    });
  }

  async queryProjectActivity(
    userId: string,
    opts: { projectId?: string | null; includeGlobal?: boolean; afterSeq?: number; limit?: number },
  ): Promise<{ latestSeq: number; events: ProjectActivityEvent[]; hasMore: boolean }> {
    if (opts.projectId !== undefined && opts.projectId !== null) {
      checkOptString('projectId', opts.projectId);
      await this.getProject(userId, opts.projectId);
    }
    return this.store.projectActivity.query(userId, opts);
  }

  // ---------- settings ----------
  getSettings(userId: string): Promise<AccountSettings> {
    return this.store.settings.get(userId);
  }

  async setSettings(
    userId: string,
    s: {
      e2e?: boolean;
      crossMachineSpawn?: boolean;
      spaceSlug?: string;
      autoCompact?: Partial<AutoCompactSettings>;
      apiProviders?: AccountApiProviderPatch[];
    },
  ): Promise<AccountSettings> {
    const cur = await this.store.settings.get(userId);
    // PATCH semantics: an absent field keeps its current value; present fields are validated here (the store only
    // normalizes ranges).
    if (s?.e2e !== undefined && typeof s.e2e !== 'boolean') throw new CollabError('bad_request', 'e2e must be a boolean');
    if (s?.crossMachineSpawn !== undefined && typeof s.crossMachineSpawn !== 'boolean') {
      throw new CollabError('bad_request', 'crossMachineSpawn must be a boolean');
    }
    let spaceSlugChanged = false;
    if (s?.spaceSlug !== undefined) {
      if (typeof s.spaceSlug !== 'string') throw new CollabError('bad_request', 'spaceSlug must be a string');
      try {
        const res = await this.store.apps.setSpaceSlug(userId, s.spaceSlug);
        if (res === 'conflict') throw new CollabError('bad_request', `空间标识 "${s.spaceSlug}" 已被占用，请换一个名称`);
        spaceSlugChanged = res !== cur.spaceSlug;
      } catch (err) {
        if (err instanceof CollabError) throw err;
        throw new CollabError('bad_request', err instanceof Error ? err.message : String(err));
      }
    }
    const ac = s?.autoCompact;
    if (ac !== undefined) {
      if (ac === null || typeof ac !== 'object') throw new CollabError('bad_request', 'autoCompact must be an object');
      if (ac.enabled !== undefined && typeof ac.enabled !== 'boolean') throw new CollabError('bad_request', 'autoCompact.enabled must be a boolean');
      for (const k of ['thresholdTokens', 'keepRecentTokens'] as const) {
        const v = ac[k];
        if (v !== undefined && (typeof v !== 'number' || !Number.isFinite(v))) throw new CollabError('bad_request', `autoCompact.${k} must be a number`);
      }
    }
    if (s?.apiProviders !== undefined) {
      if (!Array.isArray(s.apiProviders)) throw new CollabError('bad_request', 'apiProviders must be an array');
      const existingSecrets = await this.store.settings.getApiProviders(userId);
      let nextSecrets;
      try {
        nextSecrets = applyApiProviderPatches(existingSecrets, s.apiProviders);
      } catch (err) {
        throw new CollabError('bad_request', err instanceof Error ? err.message : String(err));
      }
      await this.store.settings.putApiProviders(userId, nextSecrets);
    }
    const next: AccountSettings = {
      e2e: s?.e2e ?? cur.e2e,
      crossMachineSpawn: s?.crossMachineSpawn ?? cur.crossMachineSpawn ?? false,
      autoCompact: { ...cur.autoCompact, ...(ac ?? {}) },
    };
    const saved = await this.store.settings.put(userId, next);
    this.events.emit(userId, { type: 'settings.updated', settings: saved });
    if (spaceSlugChanged && this.apps) {
      const { apps } = await this.apps.listApps(userId);
      for (const app of apps) this.events.emit(userId, { type: 'app.updated', app });
    }
    for (const w of await this.store.workers.listByUser(userId)) await this.hub.pushAuthz(w.workerId);
    return saved;
  }

  // ---------- hosted apps (<app>-<space>.nopear.dev) ----------
  async listHostedApps(userId: string): Promise<{ spaceSlug: string; apps: HostedApp[] }> {
    return this.requireApps().listApps(userId);
  }

  async deployHostedApp(userId: string, input: HostedAppDeployInput): Promise<HostedApp> {
    const app = await this.requireApps().deployApp(userId, input);
    this.events.emit(userId, { type: 'app.updated', app });
    return app;
  }

  async updateHostedApp(userId: string, idOrSlug: string, patch: HostedAppPatch): Promise<HostedApp> {
    const app = await this.requireApps().updateApp(userId, idOrSlug, patch);
    this.events.emit(userId, { type: 'app.updated', app });
    return app;
  }

  async deleteHostedApp(userId: string, idOrSlug: string): Promise<{ deleted: true; id: string; slug: string }> {
    const out = await this.requireApps().deleteApp(userId, idOrSlug);
    this.events.emit(userId, { type: 'app.removed', appId: out.id });
    return out;
  }

  async readHostedAppLogs(
    userId: string,
    idOrSlug: string,
    opts?: { limit?: number; level?: AppLogLevel },
  ): Promise<{ slug: string; logs: HostedAppLogEntry[] }> {
    return this.requireApps().readLogs(userId, idOrSlug, opts);
  }

  async mintHostedAppOpenUrl(userId: string, idOrSlug: string, userEmail: string, next?: string): Promise<string> {
    const mgr = this.requireApps();
    const { row, spaceSlug } = await mgr.getAppByIdOrSlug(userId, idOrSlug);
    return mgr.mintVisitorLaunchUrl({
      appId: row.id,
      spaceSlug,
      appSlug: row.slug,
      email: userEmail,
      next,
    });
  }

  // ---------- routines / automations ----------
  listRoutines(userId: string): Promise<Routine[]> {
    return this.requireRoutines().list(userId);
  }

  getRoutine(userId: string, id: string): Promise<Routine> {
    return this.requireRoutines().get(userId, id);
  }

  listRoutineRuns(userId: string, routineId: string, limit?: number): Promise<RoutineRun[]> {
    return this.requireRoutines().listRuns(userId, routineId, limit);
  }

  createRoutine(userId: string, input: RoutineCreateInput): Promise<Routine> {
    return this.requireRoutines().create(userId, input);
  }

  updateRoutine(userId: string, id: string, patch: RoutinePatch): Promise<Routine> {
    return this.requireRoutines().update(userId, id, patch);
  }

  rotateRoutineWebhook(userId: string, id: string): Promise<Routine> {
    return this.requireRoutines().rotateWebhook(userId, id);
  }

  runRoutineNow(userId: string, id: string, payload?: string): Promise<{ routine: Routine; run: RoutineRun }> {
    return this.requireRoutines().runNow(userId, id, { payload });
  }

  deleteRoutine(userId: string, id: string): Promise<void> {
    return this.requireRoutines().delete(userId, id);
  }

  // ---------- sessions index / machines ----------
  async querySessions(userId: string, f: { projectId?: string; workerId?: string; q?: string; limit?: number }): Promise<SessionIndexEntry[]> {
    checkOptString('projectId', f.projectId);
    checkOptString('workerId', f.workerId);
    checkOptString('q', f.q);
    const n = f.limit === undefined || !Number.isFinite(f.limit) ? SESSION_LIMIT_DEFAULT : Math.floor(f.limit);
    const limit = Math.min(Math.max(n, 1), SESSION_LIMIT_MAX);
    return this.store.sessionIndex.query(userId, { projectId: f.projectId, workerId: f.workerId, q: f.q, limit });
  }

  async listMachines(userId: string): Promise<MachineSummary[]> {
    const running = await this.store.cards.list(userId, { state: 'running' });
    return (await this.store.workers.listByUser(userId)).map((w) => ({
      workerId: w.workerId, label: w.label, online: this.hub.isOnline(w.workerId),
      runningCards: running.filter((c) => c.workerId === w.workerId),
    }));
  }

  /** Machine unbind: queued/running/review cards → inbox, index entries + project paths of the machine removed. */
  async onMachineRemoved(userId: string, workerId: string): Promise<void> {
    let order = await this.store.cards.maxOrder(userId, 'inbox', null);
    for (const c of await this.store.cards.byWorker(workerId)) {
      if (c.state !== 'queued' && c.state !== 'running' && c.state !== 'review') continue;
      const moved = await this.store.cards.update(userId, c.id, { state: 'inbox', workerId: null, sessionId: null, order: ++order });
      if (moved) this.events.emit(userId, { type: 'card.updated', card: moved });
    }
    await this.store.sessionIndex.deleteWorker(workerId);
    const changed = await this.store.projects.removeWorkerPaths(userId, workerId);
    for (const p of changed) this.events.emit(userId, { type: 'project.updated', project: p });
    if (changed.length) await this.notifyProjectsChanged(userId);
    await this.dispatch(workerId);
  }

  // ---------- tunnel frames (WorkerFrameHandlers) ----------
  private async claimedOwner(workerId: string): Promise<string | null> {
    return (await this.store.workers.get(workerId))?.userId ?? null;
  }

  async onHello(workerId: string): Promise<void> {
    if (!(await this.claimedOwner(workerId))) return;
    await this.dispatch(workerId);
    if (this.routines) {
      void this.routines.onWorkerOnline(workerId).catch(() => {});
    }
  }

  async onIndex(workerId: string, f: Extract<WorkerToSaas, { t: 'index' }>): Promise<void> {
    const userId = await this.claimedOwner(workerId);
    if (!userId) return;
    const sessions = (f.sessions ?? []).map((e) => ({ ...e, workerId }));
    const removed = f.removed ?? [];
    if (f.full) {
      await this.store.sessionIndex.replaceWorker(userId, workerId, sessions);
    } else {
      await this.store.sessionIndex.upsert(userId, sessions);
      if (removed.length) await this.store.sessionIndex.remove(workerId, removed);
    }
    this.events.emit(userId, { type: 'session.indexed', workerId, full: !!f.full, sessions, removed });
    if (this.routines && sessions.length > 0) {
      void this.routines.onSessionIndexUpdated(userId, workerId, sessions).catch(() => {});
    }
  }

  async onProjectActivity(workerId: string, f: Extract<WorkerToSaas, { t: 'project.activity' }>): Promise<void> {
    const userId = await this.claimedOwner(workerId);
    if (!userId) return;
    if ((await this.getSettings(userId)).e2e) return;
    const r = f.report;
    if (!r || typeof r !== 'object' || typeof r.projectId !== 'string' || !r.projectId.trim()) return;
    if (r.kind !== 'git_commit' && r.kind !== 'worktree_edit' && r.kind !== 'session_recap') return;
    if (typeof r.sessionId !== 'string' || !r.sessionId.trim() || typeof r.summary !== 'string' || !r.summary.trim()) return;
    await this.recordProjectActivity(userId, {
      projectId: r.projectId.trim(),
      kind: r.kind,
      workerId,
      sessionId: r.sessionId.trim(),
      sessionTitle: typeof r.sessionTitle === 'string' ? r.sessionTitle : undefined,
      linkName: typeof r.linkName === 'string' ? r.linkName : undefined,
      cwd: typeof r.cwd === 'string' ? r.cwd : undefined,
      gitBranch: typeof r.gitBranch === 'string' ? r.gitBranch : undefined,
      commits: Array.isArray(r.commits) ? r.commits : undefined,
      touchedPaths: Array.isArray(r.touchedPaths) ? r.touchedPaths : undefined,
      summary: r.summary,
    });
  }

  /** accept running only from this worker's queued; review from its running (or queued with an error). */
  async onCardState(workerId: string, f: Extract<WorkerToSaas, { t: 'card.state' }>): Promise<void> {
    const userId = await this.claimedOwner(workerId);
    if (!userId) return;
    const before = await this.store.cards.get(userId, f.cardId);
    if (!before || before.workerId !== workerId) return;
    let upd: Parameters<SaasStore['cards']['update']>[2];
    if (f.state === 'running' && before.state === 'queued') {
      upd = { state: 'running', sessionId: f.sessionId ?? null, error: null };
    } else if (f.state === 'review' && (before.state === 'running' || (before.state === 'queued' && f.error))) {
      upd = { state: 'review' };
      if (f.sessionId) upd.sessionId = f.sessionId;
      if (f.error) upd.error = f.error;
    } else {
      return;
    }
    upd.order = (await this.store.cards.maxOrder(userId, f.state, null)) + 1;
    const after = await this.store.cards.update(userId, f.cardId, upd);
    if (!after) return;
    this.events.emit(userId, { type: 'card.updated', card: after });
    await this.dispatchChanged(before, after);
  }

  async onTool(workerId: string, f: Extract<WorkerToSaas, { t: 'tool' }>): Promise<ToolOutcome> {
    const userId = await this.claimedOwner(workerId);
    if (!userId) return { ok: false, error: { code: 'forbidden', message: 'machine is not claimed' } };
    return executeTool(this, { userId, workerId, sessionId: f.sessionId }, f.name, f.args);
  }
}
