// NoPear RoutinesManager — 24/7 cloud scheduler (Cron + IANA timezone), offline catch-up queue,
// external Webhook trigger, and multi-mode session dispatcher (`spawn_child`, `new_session`, `reuse_session`).
import { randomBytes } from 'node:crypto';
import {
  AGENT_RUNTIMES,
  APPROVAL_MODES,
  ROUTINE_SESSION_MODES,
  THINKING_LEVELS,
  type AgentRuntime,
  type ApprovalMode,
  type Routine,
  type RoutineCreateInput,
  type RoutinePatch,
  type RoutineRun,
  type RoutineSessionMode,
  type RoutineTriggerKind,
  type Session,
  type SessionIndexEntry,
  type ThinkingLevel,
} from '@nopear/protocol';
import { sanitizeLinkName } from '@nopear/core/linkedSessions';
import {
  formatRoutineDateParts,
  isValidTimeZone,
  nextCronRunAt,
  renderRoutinePrompt,
  splitCronAndTz,
  validateCronExpression,
} from '@nopear/core/routines';
import { CollabError, type CollabEvents, type CollabHub } from './collab';
import { workerAcceptsPlaintext } from './hub';
import type { RoutineRow, RoutineRunRow, SaasStore } from './store';

function mintWebhookToken(): string {
  return `wh_${randomBytes(18).toString('base64url')}`;
}

function toPublicRun(r: RoutineRunRow): RoutineRun {
  return {
    id: r.id,
    routineId: r.routineId,
    trigger: r.trigger,
    status: r.status,
    workerId: r.workerId,
    sessionId: r.sessionId,
    sessionTitle: r.sessionTitle,
    summary: r.summary,
    error: r.error,
    triggeredAt: r.triggeredAt,
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
  };
}

export class RoutinesManager {
  private readonly store: SaasStore;
  private readonly hub: CollabHub;
  private readonly events: CollabEvents;
  private readonly publicUrl: string;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  private readonly inFlightRoutines = new Set<string>();

  constructor(opts: {
    store: SaasStore;
    hub: CollabHub;
    events: CollabEvents;
    publicUrl: string;
  }) {
    this.store = opts.store;
    this.hub = opts.hub;
    this.events = opts.events;
    this.publicUrl = opts.publicUrl.replace(/\/+$/, '');
  }

  toPublicRoutine(row: RoutineRow): Routine {
    return {
      id: row.id,
      name: row.name,
      prompt: row.prompt,
      enabled: row.enabled,
      cronExpr: row.cronExpr,
      timezone: row.timezone,
      workerId: row.workerId,
      projectId: row.projectId,
      cwd: row.cwd,
      runtime: row.runtime,
      model: row.model,
      thinking: row.thinking,
      approvalMode: row.approvalMode,
      sessionMode: row.sessionMode,
      anchorSessionId: row.anchorSessionId,
      lastSessionId: row.lastSessionId,
      useWorktree: row.useWorktree,
      catchUpOffline: row.catchUpOffline,
      webhookUrl: `${this.publicUrl}/api/routines/webhook/${row.webhookToken}`,
      nextRunAt: row.nextRunAt,
      lastRunAt: row.lastRunAt,
      lastRunStatus: row.lastRunStatus,
      lastError: row.lastError,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  start(intervalMs = 15_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick().catch(() => {});
    }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async list(userId: string): Promise<Routine[]> {
    const rows = await this.store.routines.listByUser(userId);
    return rows.map((r) => this.toPublicRoutine(r));
  }

  async get(userId: string, id: string): Promise<Routine> {
    const row = await this.store.routines.getById(userId, id);
    if (!row) throw new CollabError('not_found', `routine ${id} not found`);
    return this.toPublicRoutine(row);
  }

  async listRuns(userId: string, routineId: string, limit = 30): Promise<RoutineRun[]> {
    const row = await this.store.routines.getById(userId, routineId);
    if (!row) throw new CollabError('not_found', `routine ${routineId} not found`);
    const runs = await this.store.routines.listRuns(userId, routineId, limit);
    return runs.map(toPublicRun);
  }

  private async validateWorkerAndProject(
    userId: string,
    workerId: string,
    projectId: string | null,
    explicitCwd?: string,
  ): Promise<{ cwd: string }> {
    const w = await this.store.workers.get(workerId);
    if (!w || w.userId !== userId) {
      throw new CollabError('forbidden', `machine ${workerId} does not belong to this account`);
    }
    let resolvedCwd = (explicitCwd ?? '').trim();
    if (projectId !== null) {
      const p = await this.store.projects.get(userId, projectId);
      if (!p) throw new CollabError('not_found', `project ${projectId} not found`);
      if (!resolvedCwd && p.paths[workerId]) {
        resolvedCwd = p.paths[workerId]!;
      }
    }
    return { cwd: resolvedCwd };
  }

  private normalizeSchedule(
    rawCron: string | null | undefined,
    rawTimezone: string | undefined,
    enabled: boolean,
    nowMs = Date.now(),
  ): { cronExpr: string | null; timezone: string; nextRunAt: string | null } {
    const fallbackTz = rawTimezone?.trim() || 'Asia/Shanghai';
    if (!isValidTimeZone(fallbackTz)) {
      throw new CollabError('bad_request', `invalid IANA timezone: ${fallbackTz}`);
    }
    if (rawCron === null || rawCron === undefined || rawCron.trim() === '') {
      return { cronExpr: null, timezone: fallbackTz, nextRunAt: null };
    }
    const split = splitCronAndTz(rawCron, fallbackTz);
    if (!isValidTimeZone(split.timezone)) {
      throw new CollabError('bad_request', `invalid IANA timezone: ${split.timezone}`);
    }
    const err = validateCronExpression(split.cronExpr);
    if (err) throw new CollabError('bad_request', err);
    const nextRunAt = enabled ? nextCronRunAt(split.cronExpr, split.timezone, nowMs) : null;
    return { cronExpr: split.cronExpr, timezone: split.timezone, nextRunAt };
  }

  async create(userId: string, input: RoutineCreateInput, nowMs = Date.now()): Promise<Routine> {
    if ((await this.store.settings.get(userId)).e2e) {
      throw new CollabError('e2e_enabled', 'routines require cloud session dispatch and are unavailable while E2E is on');
    }
    const name = (input.name ?? '').trim();
    const prompt = (input.prompt ?? '').trim();
    const workerId = (input.workerId ?? '').trim();
    if (!name) throw new CollabError('bad_request', 'name is required');
    if (!prompt) throw new CollabError('bad_request', 'prompt is required');
    if (!workerId) throw new CollabError('bad_request', 'workerId is required');

    const projectId = input.projectId ?? null;
    const { cwd } = await this.validateWorkerAndProject(userId, workerId, projectId, input.cwd);

    const runtime: AgentRuntime = input.runtime && AGENT_RUNTIMES.includes(input.runtime) ? input.runtime : 'claude';
    const thinking: ThinkingLevel = input.thinking && THINKING_LEVELS.includes(input.thinking) ? input.thinking : 'medium';
    const approvalMode: ApprovalMode =
      input.approvalMode && APPROVAL_MODES.includes(input.approvalMode) ? input.approvalMode : 'yolo';
    const sessionMode: RoutineSessionMode =
      input.sessionMode && ROUTINE_SESSION_MODES.includes(input.sessionMode) ? input.sessionMode : 'spawn_child';

    const enabled = input.enabled !== false;
    const { cronExpr, timezone, nextRunAt } = this.normalizeSchedule(input.cronExpr, input.timezone, enabled, nowMs);

    const row = await this.store.routines.create(userId, {
      name,
      prompt,
      enabled,
      cronExpr,
      timezone,
      workerId,
      projectId,
      cwd,
      runtime,
      model: (input.model ?? '').trim(),
      thinking,
      approvalMode,
      sessionMode,
      anchorSessionId: input.anchorSessionId?.trim() || null,
      lastSessionId: input.anchorSessionId?.trim() || null,
      useWorktree: input.useWorktree === true,
      catchUpOffline: input.catchUpOffline !== false,
      webhookToken: mintWebhookToken(),
      nextRunAt,
      lastRunAt: null,
      lastRunStatus: null,
      lastError: null,
    });

    const pub = this.toPublicRoutine(row);
    this.events.emit(userId, { type: 'routine.updated', routine: pub });
    return pub;
  }

  async update(userId: string, id: string, patch: RoutinePatch, nowMs = Date.now()): Promise<Routine> {
    const cur = await this.store.routines.getById(userId, id);
    if (!cur) throw new CollabError('not_found', `routine ${id} not found`);

    if (patch.name !== undefined && !patch.name.trim()) {
      throw new CollabError('bad_request', 'name must be non-empty');
    }
    if (patch.prompt !== undefined && !patch.prompt.trim()) {
      throw new CollabError('bad_request', 'prompt must be non-empty');
    }

    const nextWorkerId = patch.workerId !== undefined ? patch.workerId.trim() : cur.workerId;
    const nextProjectId = patch.projectId !== undefined ? patch.projectId : cur.projectId;
    const { cwd } = await this.validateWorkerAndProject(
      userId,
      nextWorkerId,
      nextProjectId,
      patch.cwd !== undefined ? patch.cwd : cur.cwd,
    );

    const nextEnabled = patch.enabled !== undefined ? Boolean(patch.enabled) : cur.enabled;
    const rawCron = patch.cronExpr !== undefined ? patch.cronExpr : cur.cronExpr;
    const rawTz = patch.timezone !== undefined ? patch.timezone : cur.timezone;
    const scheduleChanged =
      patch.cronExpr !== undefined || patch.timezone !== undefined || patch.enabled !== undefined;
    const sched = scheduleChanged
      ? this.normalizeSchedule(rawCron, rawTz, nextEnabled, nowMs)
      : { cronExpr: cur.cronExpr, timezone: cur.timezone, nextRunAt: cur.nextRunAt };

    const updated = await this.store.routines.update(userId, id, {
      ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
      ...(patch.prompt !== undefined ? { prompt: patch.prompt.trim() } : {}),
      enabled: nextEnabled,
      cronExpr: sched.cronExpr,
      timezone: sched.timezone,
      nextRunAt: sched.nextRunAt,
      workerId: nextWorkerId,
      projectId: nextProjectId,
      cwd,
      ...(patch.runtime && AGENT_RUNTIMES.includes(patch.runtime) ? { runtime: patch.runtime } : {}),
      ...(patch.model !== undefined ? { model: patch.model.trim() } : {}),
      ...(patch.thinking && THINKING_LEVELS.includes(patch.thinking) ? { thinking: patch.thinking } : {}),
      ...(patch.approvalMode && APPROVAL_MODES.includes(patch.approvalMode)
        ? { approvalMode: patch.approvalMode }
        : {}),
      ...(patch.sessionMode && ROUTINE_SESSION_MODES.includes(patch.sessionMode)
        ? { sessionMode: patch.sessionMode }
        : {}),
      ...(patch.anchorSessionId !== undefined
        ? { anchorSessionId: patch.anchorSessionId?.trim() || null }
        : {}),
      ...(patch.useWorktree !== undefined ? { useWorktree: Boolean(patch.useWorktree) } : {}),
      ...(patch.catchUpOffline !== undefined ? { catchUpOffline: Boolean(patch.catchUpOffline) } : {}),
    });
    if (!updated) throw new CollabError('not_found', `routine ${id} not found`);
    const pub = this.toPublicRoutine(updated);
    this.events.emit(userId, { type: 'routine.updated', routine: pub });
    return pub;
  }

  async rotateWebhook(userId: string, id: string): Promise<Routine> {
    const updated = await this.store.routines.update(userId, id, {
      webhookToken: mintWebhookToken(),
    });
    if (!updated) throw new CollabError('not_found', `routine ${id} not found`);
    const pub = this.toPublicRoutine(updated);
    this.events.emit(userId, { type: 'routine.updated', routine: pub });
    return pub;
  }

  async delete(userId: string, id: string): Promise<void> {
    const ok = await this.store.routines.delete(userId, id);
    if (!ok) throw new CollabError('not_found', `routine ${id} not found`);
    this.events.emit(userId, { type: 'routine.removed', routineId: id });
  }

  /** Trigger a routine manually (from REST UI or `routine_run` MCP tool). */
  async runNow(
    userId: string,
    id: string,
    opts?: { payload?: string; nowMs?: number },
  ): Promise<{ routine: Routine; run: RoutineRun }> {
    const row = await this.store.routines.getById(userId, id);
    if (!row) throw new CollabError('not_found', `routine ${id} not found`);
    return this.executeRoutineRow(row, 'manual', opts?.payload, opts?.nowMs ?? Date.now());
  }

  /** Trigger a routine from an external HTTP `POST /api/routines/webhook/:token` call. */
  async triggerByWebhook(
    webhookToken: string,
    payload?: string,
    nowMs = Date.now(),
  ): Promise<{ routine: Routine; run: RoutineRun }> {
    const row = await this.store.routines.getByWebhookToken(webhookToken);
    if (!row) throw new CollabError('not_found', 'invalid webhook token');
    const user = await this.store.users.get(row.userId);
    if (!user || user.disabledAt) throw new CollabError('forbidden', 'account is disabled');
    if (!row.enabled) throw new CollabError('bad_request', 'routine is currently paused');
    return this.executeRoutineRow(row, 'webhook', payload, nowMs);
  }

  /** Periodic cron check — public so tests can step simulated time deterministically. */
  async tick(nowMs = Date.now()): Promise<number> {
    if (this.ticking) return 0;
    this.ticking = true;
    let fired = 0;
    try {
      const nowIso = new Date(nowMs).toISOString();
      const due = await this.store.routines.listDue(nowIso);
      for (const row of due) {
        if (this.inFlightRoutines.has(row.id)) continue;
        const nextRunAt = row.cronExpr
          ? nextCronRunAt(row.cronExpr, row.timezone, nowMs)
          : null;
        const advanced = await this.store.routines.update(row.userId, row.id, { nextRunAt });
        if (!advanced) continue;
        const user = await this.store.users.get(row.userId);
        if (!user || user.disabledAt) continue;
        fired += 1;
        await this.executeRoutineRow(advanced, 'schedule', undefined, nowMs).catch(() => {});
      }
    } finally {
      this.ticking = false;
    }
    return fired;
  }

  /** Called by `Collab.onHello(workerId)` when a machine connects: dispatches any offline catch-up runs. */
  async onWorkerOnline(workerId: string): Promise<void> {
    const pending = await this.store.routines.listOfflineRunsForWorker(workerId);
    for (const runRow of pending) {
      const routine = await this.store.routines.getById(runRow.userId, runRow.routineId);
      if (!routine) {
        await this.store.routines.updateRun(runRow.id, {
          status: 'failed',
          error: 'routine deleted',
          finishedAt: new Date().toISOString(),
        });
        continue;
      }
      await this.dispatchRunToOnlineWorker(routine, runRow, Date.now()).catch(() => {});
    }
  }

  /** Called by `Collab.onIndex(workerId, f)` when session statuses/recaps update on a worker. */
  async onSessionIndexUpdated(
    userId: string,
    workerId: string,
    sessions: readonly SessionIndexEntry[],
  ): Promise<void> {
    if (sessions.length === 0) return;
    const runningRuns = await this.store.routines.listRunningRunsForWorker(workerId);
    if (runningRuns.length === 0) return;
    const bySid = new Map(sessions.map((s) => [s.sessionId, s]));
    const finishedAt = new Date().toISOString();

    for (const run of runningRuns) {
      if (!run.sessionId) continue;
      const entry = bySid.get(run.sessionId);
      if (!entry || entry.status === 'running') continue;
      const nextStatus = entry.status === 'error' ? 'failed' : 'completed';
      const summary = (entry.recap || entry.preview || '').trim().slice(0, 400) || null;
      await this.store.routines.updateRun(run.id, {
        status: nextStatus,
        sessionTitle: entry.title || run.sessionTitle,
        summary,
        ...(nextStatus === 'failed' ? { error: summary || 'session ended with error' } : {}),
        finishedAt,
      });
      const updatedRoutine = await this.store.routines.update(userId, run.routineId, {
        lastRunStatus: nextStatus,
        lastError: nextStatus === 'failed' ? summary || 'session ended with error' : null,
      });
      if (updatedRoutine) {
        this.events.emit(userId, {
          type: 'routine.updated',
          routine: this.toPublicRoutine(updatedRoutine),
        });
      }
    }
  }

  private async executeRoutineRow(
    row: RoutineRow,
    trigger: RoutineTriggerKind,
    payload: string | undefined,
    nowMs: number,
  ): Promise<{ routine: Routine; run: RoutineRun }> {
    const nowIso = new Date(nowMs).toISOString();
    if ((await this.store.settings.get(row.userId)).e2e) {
      throw new CollabError('e2e_enabled', 'routines are unavailable while E2E is on');
    }
    const worker = await this.store.workers.get(row.workerId);
    if (!worker || worker.userId !== row.userId) {
      throw new CollabError('forbidden', `machine ${row.workerId} is no longer bound to this account`);
    }

    const online = this.hub.isOnline(row.workerId) && workerAcceptsPlaintext(worker.version);
    if (!online) {
      if (!row.catchUpOffline && trigger === 'schedule') {
        const failedRun = await this.store.routines.createRun({
          routineId: row.id,
          userId: row.userId,
          trigger,
          status: 'failed',
          workerId: row.workerId,
          sessionId: null,
          sessionTitle: null,
          summary: null,
          error: `机器 ${worker.label || row.workerId} 离线，已跳过本次运行`,
          payload: payload ?? null,
          triggeredAt: nowIso,
          startedAt: null,
          finishedAt: nowIso,
        });
        const upd = await this.store.routines.update(row.userId, row.id, {
          lastRunAt: nowIso,
          lastRunStatus: 'failed',
          lastError: failedRun.error,
        });
        const pub = this.toPublicRoutine(upd ?? row);
        this.events.emit(row.userId, { type: 'routine.updated', routine: pub });
        return { routine: pub, run: toPublicRun(failedRun) };
      }

      if (trigger === 'manual' && !row.catchUpOffline) {
        throw new CollabError('machine_offline', `machine ${worker.label || row.workerId} is offline`);
      }

      // Deduplicate pending offline catch-up so multi-day laptop sleep only queues ONE catch-up run
      const existingOffline = (await this.store.routines.listOfflineRunsForWorker(row.workerId)).find(
        (r) => r.routineId === row.id,
      );
      const queuedRun = existingOffline
        ? ((await this.store.routines.updateRun(existingOffline.id, {
            triggeredAt: nowIso,
            payload: payload ?? existingOffline.payload,
          })) ?? existingOffline)
        : await this.store.routines.createRun({
            routineId: row.id,
            userId: row.userId,
            trigger,
            status: 'queued_offline',
            workerId: row.workerId,
            sessionId: null,
            sessionTitle: null,
            summary: `等待机器 ${worker.label || row.workerId} 上线后自动补跑`,
            error: null,
            payload: payload ?? null,
            triggeredAt: nowIso,
            startedAt: null,
            finishedAt: null,
          });
      const upd = await this.store.routines.update(row.userId, row.id, {
        lastRunAt: nowIso,
        lastRunStatus: 'queued_offline',
        lastError: null,
      });
      const pub = this.toPublicRoutine(upd ?? row);
      this.events.emit(row.userId, { type: 'routine.updated', routine: pub });
      return { routine: pub, run: toPublicRun(queuedRun) };
    }

    const createdRun = await this.store.routines.createRun({
      routineId: row.id,
      userId: row.userId,
      trigger,
      status: 'running',
      workerId: row.workerId,
      sessionId: null,
      sessionTitle: null,
      summary: null,
      error: null,
      payload: payload ?? null,
      triggeredAt: nowIso,
      startedAt: nowIso,
      finishedAt: null,
    });

    return this.dispatchRunToOnlineWorker(row, createdRun, nowMs);
  }

  private async dispatchRunToOnlineWorker(
    row: RoutineRow,
    runRow: RoutineRunRow,
    nowMs: number,
  ): Promise<{ routine: Routine; run: RoutineRun }> {
    this.inFlightRoutines.add(row.id);
    const nowIso = new Date(nowMs).toISOString();
    try {
      const stamp = formatRoutineDateParts(row.timezone, nowMs);
      const renderedPrompt = renderRoutinePrompt(row.prompt, {
        timezone: row.timezone,
        atMs: nowMs,
        trigger: runRow.trigger,
        routineName: row.name,
        payload: runRow.payload ?? undefined,
      });

      let targetSessionId: string | null = null;
      let targetSessionTitle: string | null = null;
      let nextAnchorSessionId = row.anchorSessionId;

      if (row.sessionMode === 'reuse_session' && row.lastSessionId) {
        const sendOutcome = await this.hub.plainRpc(row.workerId, 'messages.send', {
          sessionId: row.lastSessionId,
          text: renderedPrompt,
          clientMsgId: `rtn-${runRow.id}`,
          delivery: 'followUp',
        });
        if (sendOutcome.ok) {
          targetSessionId = row.lastSessionId;
          targetSessionTitle = row.name;
        } else if (sendOutcome.error.code !== 'not_found') {
          throw new Error(sendOutcome.error.message);
        }
      }

      if (!targetSessionId) {
        const isChildSpawn = row.sessionMode === 'spawn_child' && Boolean(row.anchorSessionId);
        const runTitle = isChildSpawn
          ? `${row.name} · ${stamp.monthDay}`
          : row.sessionMode === 'spawn_child' && !row.anchorSessionId
            ? row.name
            : `${row.name} · ${stamp.monthDay} ${stamp.time}`;
        const linkName = isChildSpawn
          ? sanitizeLinkName(`run-${stamp.monthDay}-${stamp.time.replace(':', '')}`)
          : undefined;

        const createArgs: Record<string, unknown> = {
          text: renderedPrompt,
          clientMsgId: `rtn-${runRow.id}`,
          title: runTitle,
          thinking: row.thinking,
          approvalMode: row.approvalMode,
          ...(row.runtime !== 'pi' ? { runtime: row.runtime } : {}),
          ...(row.model ? { model: row.model } : {}),
          ...(row.cwd ? { cwd: row.cwd } : {}),
          ...(row.projectId ? { projectId: row.projectId } : {}),
          ...(row.useWorktree ? { useWorktree: true } : {}),
          ...(isChildSpawn
            ? {
                parentSessionId: row.anchorSessionId,
                parentWorkerId: row.workerId,
                ...(linkName ? { linkName } : {}),
              }
            : {}),
        };

        const createOutcome = await this.hub.plainRpc(row.workerId, 'sessions.create', createArgs);
        if (!createOutcome.ok) {
          throw new Error(createOutcome.error.message);
        }
        const created = (createOutcome.result as { session: Session }).session;
        targetSessionId = created.id;
        targetSessionTitle = created.title || runTitle;
        if (row.sessionMode === 'spawn_child' && !nextAnchorSessionId) {
          nextAnchorSessionId = created.id;
        }
      }

      const updatedRun =
        (await this.store.routines.updateRun(runRow.id, {
          status: 'running',
          sessionId: targetSessionId,
          sessionTitle: targetSessionTitle,
          summary: null,
          error: null,
          startedAt: nowIso,
        })) ?? runRow;

      const updatedRoutine =
        (await this.store.routines.update(row.userId, row.id, {
          anchorSessionId: nextAnchorSessionId,
          lastSessionId: targetSessionId,
          lastRunAt: nowIso,
          lastRunStatus: 'running',
          lastError: null,
        })) ?? row;

      const pub = this.toPublicRoutine(updatedRoutine);
      this.events.emit(row.userId, { type: 'routine.updated', routine: pub });
      return { routine: pub, run: toPublicRun(updatedRun) };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const failedRun =
        (await this.store.routines.updateRun(runRow.id, {
          status: 'failed',
          error: errMsg,
          finishedAt: nowIso,
        })) ?? runRow;
      const updatedRoutine =
        (await this.store.routines.update(row.userId, row.id, {
          lastRunAt: nowIso,
          lastRunStatus: 'failed',
          lastError: errMsg,
        })) ?? row;
      const pub = this.toPublicRoutine(updatedRoutine);
      this.events.emit(row.userId, { type: 'routine.updated', routine: pub });
      if (runRow.trigger === 'manual') {
        throw new CollabError('internal', errMsg);
      }
      return { routine: pub, run: toPublicRun(failedRun) };
    } finally {
      this.inFlightRoutines.delete(row.id);
    }
  }
}
