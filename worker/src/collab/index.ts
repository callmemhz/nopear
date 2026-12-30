// Collaboration wiring: builds the SessionHost hooks (native tools, memory injection, cwd auto-tag,
// project-memory prefetch) and, once the tunnel exists, attaches the project cache refresh + stale-tag clearing
// (rebuilt on every (re)connect and claim change; a failed first project_list is retried with backoff), the session index push and the card executor to it. Hooks work
// before attach: the link is resolved per call (no link → tools answer saas_unreachable, cache reads stay empty).
import type { Card, MemoryScope, ProjectActivityReport, RpcArgs, Session, SessionKind } from '@nopear/protocol';
import {
  extractTurnConclusionFallback,
  formatGitCommitActivitySummary,
} from '@nopear/core/projectActivity';
import type { WorkerConfig } from '../config';
import type { HostDeps } from '../agent/host';
import { CollabCache } from './cache';
import { prepareLocalAppDeployArgs } from './app-bundler';
import { CardExecutor, type ExecutorHost } from './executor';
import { captureGitSnapshot, collectGitTurnDelta, type GitTurnSnapshot } from './git-tracker';
import { startIndexSync } from './index-sync';
import type { CollabLink } from './link';
import { createCollabTools } from './tools';

export type CollabHost = ExecutorHost & {
  list(a: { kinds?: SessionKind[] }): Session[];
  onSessionChange(l: (s: Session, removed?: boolean) => void): () => void;
  update(args: RpcArgs<'sessions.update'>): Promise<Session>;
};

/** Backoff between project_list retries while the project list is still unknown; the last entry is the cap. */
export const PROJECT_RETRY_DELAYS_MS: readonly number[] = [5_000, 10_000, 20_000, 60_000];

/** Schedules `fn` after `ms`; returns a cancel function. Default: an unref'd setTimeout. */
export type ScheduleRetry = (fn: () => void, ms: number) => () => void;
const defaultScheduleRetry: ScheduleRetry = (fn, ms) => {
  const t = setTimeout(fn, ms);
  t.unref?.();
  return () => clearTimeout(t);
};

export type CollabHooks = Required<
  Pick<
    HostDeps,
    | 'extraTools'
    | 'prepareSessionContext'
    | 'systemPromptAppend'
    | 'turnContextPrefix'
    | 'onTurnStart'
    | 'onTurnEnd'
    | 'autoProject'
    | 'onTagged'
    | 'callTool'
  >
>;

const SESSION_INDEX_MUTATING_TOOLS = new Set(['session_start', 'session_recap', 'session_message', 'session_tag']);
const ACTIVITY_FEED_MUTATING_TOOLS = new Set(['session_recap', 'memory_update', 'app_deploy', 'app_update']);

export function createCollab(o: { config: WorkerConfig; workerId: string; scheduleRetry?: ScheduleRetry }): {
  hooks: CollabHooks;
  attach(link: CollabLink, host: CollabHost): () => void;
} {
  let link: CollabLink | undefined;
  let attachedHost: CollabHost | undefined;
  const scheduleRetry = o.scheduleRetry ?? defaultScheduleRetry;
  const cache = new CollabCache({ link: () => link, workerId: o.workerId });
  const activeTurns = new Map<string, { startedAtMs: number; snapshot: Promise<GitTurnSnapshot> }>();
  const recapCalledInTurn = new Set<string>();

  const resolveSessionCwd = (sessionId?: string): string => {
    if (sessionId && attachedHost) {
      const found = attachedHost.list({}).find((s) => s.id === sessionId);
      if (found?.cwd) return found.cwd;
    }
    return o.config.defaultCwd;
  };

  const handleToolSideEffects = (
    name: string,
    args: Record<string, unknown>,
    ok: boolean,
    sessionId?: string,
  ): void => {
    if (!ok) return;
    if (SESSION_INDEX_MUTATING_TOOLS.has(name)) {
      cache.invalidateSessionIndex();
    }
    if (ACTIVITY_FEED_MUTATING_TOOLS.has(name)) {
      cache.invalidateActivityFeed();
    }
    if (name === 'session_recap' && sessionId) {
      recapCalledInTurn.add(sessionId);
    }
    if (name === 'memory_update') {
      const scope: MemoryScope = args.scope === 'project' ? 'project' : 'global';
      const pid = scope === 'project' && typeof args.projectId === 'string' ? args.projectId : null;
      void cache.prefetchMemory(scope, pid);
    }
  };

  const publishActivityReport = (report: ProjectActivityReport): void => {
    cache.invalidateActivityFeed();
    if (link && link.connected() && !link.e2eEnabled?.() && link.sendProjectActivity) {
      link.sendProjectActivity(report);
    } else {
      cache.recordLocalFallbackActivity(report);
    }
  };

  const hooks: CollabHooks = {
    extraTools: (meta) =>
      createCollabTools(
        () => link,
        meta.id,
        meta.cwd,
        (name, out, usedArgs) => handleToolSideEffects(name, usedArgs ?? {}, out.ok, meta.id),
      ),
    prepareSessionContext: (meta) => cache.prepareSessionContext(meta),
    systemPromptAppend: (meta) => cache.systemPromptAppend(meta),
    turnContextPrefix: async (meta) => {
      const localSessions = attachedHost ? attachedHost.list({ kinds: ['chat'] }) : [];
      return cache.turnContextPrefix(meta, localSessions);
    },
    onTurnStart: (meta) => {
      recapCalledInTurn.delete(meta.id);
      activeTurns.set(meta.id, {
        startedAtMs: Date.now(),
        snapshot: captureGitSnapshot(meta.cwd),
      });
    },
    onTurnEnd: async (meta, outcome) => {
      const turnState = activeTurns.get(meta.id);
      activeTurns.delete(meta.id);
      const hadExplicitRecap = recapCalledInTurn.has(meta.id);
      recapCalledInTurn.delete(meta.id);
      if (!turnState) return;

      try {
        const before = await turnState.snapshot;
        const delta = await collectGitTurnDelta(before, meta.cwd, turnState.startedAtMs);

        // Keep session's live gitBranch synced across UI, session_index, and linked/project radars
        const latestSession = attachedHost?.list({ kinds: ['chat'] }).find((s) => s.id === meta.id);
        const curBranch = latestSession?.gitBranch ?? meta.gitBranch;
        if (delta.gitBranch && delta.gitBranch !== curBranch && attachedHost) {
          try {
            await attachedHost.update({ sessionId: meta.id, gitBranch: delta.gitBranch });
          } catch {
            // Session may have been deleted mid-turn
          }
        }

        const projectId = latestSession?.projectId ?? meta.projectId ?? cache.matchProject(meta.cwd);
        if (!projectId) return;

        const sessionTitle = latestSession?.title ?? meta.title;
        const linkName = latestSession?.linkName ?? meta.linkName;
        const gitBranch = delta.gitBranch || curBranch;

        if (delta.commits.length > 0) {
          publishActivityReport({
            projectId,
            kind: 'git_commit',
            sessionId: meta.id,
            ...(sessionTitle ? { sessionTitle } : {}),
            ...(linkName ? { linkName } : {}),
            cwd: meta.cwd,
            ...(gitBranch ? { gitBranch } : {}),
            commits: delta.commits,
            ...(delta.commitTouchedPaths.length > 0 ? { touchedPaths: delta.commitTouchedPaths } : {}),
            summary: formatGitCommitActivitySummary({
              commits: delta.commits,
              gitBranch,
              touchedPaths: delta.commitTouchedPaths,
            }),
          });
          return;
        }

        if (
          !outcome.aborted &&
          outcome.hadToolCalls &&
          delta.dirtyTouchedPaths.length > 0 &&
          !hadExplicitRecap
        ) {
          const conclusion =
            extractTurnConclusionFallback(outcome.lastAssistantText ?? '') ||
            `更新了 ${delta.dirtyTouchedPaths.join(', ')}`;
          publishActivityReport({
            projectId,
            kind: 'worktree_edit',
            sessionId: meta.id,
            ...(sessionTitle ? { sessionTitle } : {}),
            ...(linkName ? { linkName } : {}),
            cwd: meta.cwd,
            ...(gitBranch ? { gitBranch } : {}),
            touchedPaths: delta.dirtyTouchedPaths,
            summary: conclusion,
          });
        }
      } catch {
        // Best-effort background tracking: never disrupt host turn lifecycle
      }
    },
    autoProject: (cwd) => cache.matchProject(cwd),
    onTagged: (projectId) => cache.prefetchMemory('project', projectId),
    callTool: async (name, args, sessionId) => {
      if (!link) {
        return { ok: false, error: { code: 'saas_unreachable', message: 'worker not connected to SaaS' } };
      }
      let wireArgs = args;
      if (name === 'app_deploy') {
        try {
          wireArgs = await prepareLocalAppDeployArgs(args, resolveSessionCwd(sessionId));
        } catch (err) {
          return {
            ok: false,
            error: { code: 'bad_request', message: err instanceof Error ? err.message : String(err) },
          };
        }
      }
      const out = await link.callTool(name, wireArgs, sessionId);
      handleToolSideEffects(name, wireArgs, out.ok, sessionId);
      return out;
    },
  };

  const attach = (l: CollabLink, host: CollabHost): (() => void) => {
    link = l;
    attachedHost = host;
    let detached = false;
    /** Latest project refresh; cards frames wait for it so project paths are known before cards start. */
    let refreshed: Promise<void> = Promise.resolve();
    let cardChain: Promise<void> = Promise.resolve();
    /** Bumped on unbind: queued card frames from before it are dropped. */
    let cardGen = 0;
    /** Last claim state reported by onClaimChanged (the first authz only sets the link's baseline: assume claimed). */
    let claimed = true;
    /** Pending project_list retry (cancel fn) and the backoff step of the next one. */
    let cancelRetry: (() => void) | undefined;
    let retryStep = 0;
    /** "project cards held" was logged for the current not-loaded period. */
    let heldWarned = false;

    const stopRetry = (restart: boolean) => {
      cancelRetry?.();
      cancelRetry = undefined;
      if (restart) retryStep = 0;
    };
    /** While the project list is unknown (first project_list failed), retry with backoff as long as connected and
     *  claimed. A disconnect stops it (the timer finds the link down and does not reschedule); connect/claim restart it. */
    const maybeRetry = () => {
      if (detached || cache.projectsLoaded() || !l.connected() || !claimed) {
        if (cache.projectsLoaded()) { stopRetry(true); heldWarned = false; }
        return;
      }
      if (cancelRetry) return;
      const ms = PROJECT_RETRY_DELAYS_MS[Math.min(retryStep, PROJECT_RETRY_DELAYS_MS.length - 1)]!;
      retryStep++;
      cancelRetry = scheduleRetry(() => {
        cancelRetry = undefined;
        if (detached || cache.projectsLoaded() || !l.connected() || !claimed) return;
        void refresh();
      }, ms);
    };

    const refresh = (): Promise<void> => {
      const p = (async () => {
        // null = failed / malformed / superseded by a newer refresh or a claim change: only the latest good
        // project_list may clear tags.
        const ids = await cache.refreshProjects();
        if (detached) return;
        maybeRetry();
        if (!ids) return;
        executor.resume(); // project cards held back while the list was unknown can start now
        for (const s of host.list({ kinds: ['chat'] })) {
          if (!s.projectId || ids.has(s.projectId)) continue;
          try { await host.update({ sessionId: s.id, projectId: null }); } catch (e) {
            console.warn(`[nopear] collab: clearing stale tag of ${s.id} failed: ${(e as Error).message}`);
          }
        }
      })().catch((e: unknown) => { console.warn(`[nopear] collab: project refresh failed: ${(e as Error)?.message ?? e}`); });
      refreshed = p;
      return p;
    };
    const onConnected = () => {
      stopRetry(true);
      void refresh();
      void cache.prefetchMemory('global', null);
    };

    const executor = new CardExecutor({
      host, link: l, wip: o.config.cardWip, defaultCwd: o.config.defaultCwd, projectPath: (id) => cache.projectPath(id),
      projectsReady: () => cache.projectsLoaded(),
    });
    const index = startIndexSync({ host, link: l });
    const offs = [
      l.onConnected(onConnected),
      l.onProjectsChanged(() => { void refresh(); }),
      ...(l.onMemoriesChanged
        ? [l.onMemoriesChanged(({ scope, projectId }) => { cache.handleMemoriesChanged(scope, projectId); })]
        : []),
      // Claimed by / unbound from an account mid-connection: the cache belongs to the previous state. Claimed →
      // rebuild as on connect (SaaS dropped the index while unclaimed); unclaimed → just forget, and drop the old
      // owner's cards as a cards:[] frame would (SaaS's own cards:[] is lost if the unbind happened while we were
      // offline, and SaaS sends no cards to an unclaimed worker). Card frames still waiting for a refresh are
      // the old owner's too: skip them.
      l.onClaimChanged((s) => {
        cache.reset();
        claimed = s.claimed;
        stopRetry(true);
        heldWarned = false;
        if (!s.claimed) {
          cardGen++;
          executor.onCards([]);
          return;
        }
        if (!l.connected()) return;
        onConnected();
        index.sendFull();
      }),
      l.onCards((cards: Card[]) => {
        const wait = refreshed;
        const gen = cardGen;
        cardChain = cardChain.then(() => wait).then(() => {
          if (detached || gen !== cardGen) return;
          executor.onCards(cards);
          if (!heldWarned && !cache.projectsLoaded() && cards.some((c) => c.state === 'queued' && c.projectId)) {
            heldWarned = true;
            console.warn('[nopear] collab: project list unknown (project_list failed); project cards held until it loads, retrying');
          }
        })
          .catch((e: unknown) => { console.warn(`[nopear] collab: card executor failed: ${(e as Error)?.message ?? e}`); });
      }),
      index.stop,
      () => executor.dispose(),
      () => stopRetry(true),
    ];
    if (l.connected()) onConnected();

    return () => {
      if (detached) return;
      detached = true;
      for (const off of offs) off();
      if (link === l) {
        link = undefined;
        attachedHost = undefined;
      }
    };
  };

  return { hooks, attach };
}
