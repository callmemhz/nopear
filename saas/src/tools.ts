// Tool executor — tool catalog, shared by MCP, POST /api/tools/:name and tunnel `t:'tool'`.
import {
  formatChildSessionPrompt,
  formatPeerSessionMessage,
  resolveLinkedSessionFamily,
  resolveLinkedTarget,
  sanitizeLinkName,
} from '@nopear/core/linkedSessions';
import { randomId } from '@nopear/core/crypto';
import {
  CARD_STATES, SESSION_CLASS_TOOLS, validateToolArgs,
  type AgentRuntime, type AppLogLevel, type ApprovalMode, type AppVisibility, type Block, type CardMoveState, type CardPatch, type CardState, type MemoryScope, type Message, type QueueDelivery, type RoutineSessionMode, type RpcOp,
  type Session, type SessionIndexEntry, type ThinkingLevel, type ToolErrorCode, type ToolName, type ToolOutcome,
} from '@nopear/protocol';
import { CollabError, type Collab, type ToolCaller } from './collab';
import { workerAcceptsPlaintext } from './hub';

/** HTTP mapping for /api/tools/:name, plus `saas_unreachable` (worker-side only) → 502. */
export const TOOL_HTTP_STATUS: Record<ToolErrorCode, number> = {
  bad_request: 400, forbidden: 403, not_found: 404, too_large: 413, e2e_enabled: 409,
  machine_offline: 503, timeout: 504, internal: 500, saas_unreachable: 502,
};

const MEMORY_PREVIEW_CHARS = 200;
const HISTORY_LIMIT_DEFAULT = 50;
const WAIT_TIMEOUT_DEFAULT_MS = 15_000;
const WAIT_POLL_INTERVAL_MS = 300;
const WAIT_TAIL_MESSAGES = 4;
const WAIT_TIMELINE_PAGE_LIMIT = 24;
const WAIT_TIMELINE_MAX_SEGMENTS = 30;

export type SessionWaitTimelineSegment =
  | { kind: 'thinking'; text: string; truncated?: boolean }
  | { kind: 'tool'; name: string; summary?: string; state: 'running' | 'ok' | 'error'; input?: string; output?: string; truncated?: boolean }
  | { kind: 'text'; text: string; truncated?: boolean };

function clipText(raw: string, maxChars: number): string {
  if (raw.length <= maxChars) return raw;
  return `${raw.slice(0, Math.max(0, maxChars - 1))}…`;
}

function summarizeToolInput(input: unknown): { summary?: string; serialized?: string } {
  if (input === undefined || input === null) return {};
  if (typeof input === 'string') {
    const trimmed = input.trim();
    return {
      summary: trimmed ? clipText(trimmed.replace(/\s+/g, ' '), 160) : undefined,
      serialized: clipText(input, 2000),
    };
  }
  if (typeof input === 'object') {
    const rec = input as Record<string, unknown>;
    const candidate = rec.command ?? rec.cmd ?? rec.CommandLine ?? rec.path ?? rec.Path ?? rec.file_path ?? rec.url ?? rec.query ?? rec.prompt;
    const summary = typeof candidate === 'string' && candidate.trim()
      ? clipText(candidate.trim().replace(/\s+/g, ' '), 160)
      : undefined;
    let serialized: string | undefined;
    try {
      serialized = clipText(JSON.stringify(input), 2000);
    } catch {
      serialized = undefined;
    }
    return { summary, serialized };
  }
  return { serialized: clipText(String(input), 2000) };
}

function buildWaitTimeline(messages: Message[], sessionRunning: boolean): SessionWaitTimelineSegment[] {
  const resultsByCallId = new Map<string, { text: string; isError: boolean }>();
  for (const m of messages) {
    for (const b of m.blocks) {
      if (b.type === 'tool_result') {
        resultsByCallId.set(b.toolCallId, { text: b.text, isError: b.isError });
      }
    }
  }
  const segs: SessionWaitTimelineSegment[] = [];
  for (const m of messages) {
    if (m.role !== 'assistant') continue;
    for (const b of m.blocks) {
      if (b.type === 'thinking' && b.text.trim()) {
        segs.push({ kind: 'thinking', text: clipText(b.text.trim(), 2000) });
      } else if (b.type === 'tool_call') {
        const { summary, serialized } = summarizeToolInput(b.input);
        const res = resultsByCallId.get(b.id);
        const state: 'running' | 'ok' | 'error' = res
          ? (res.isError ? 'error' : 'ok')
          : (sessionRunning ? 'running' : 'ok');
        segs.push({
          kind: 'tool',
          name: clipText(b.name || 'tool', 60),
          ...(summary ? { summary } : {}),
          state,
          ...(serialized ? { input: serialized } : {}),
          ...(res?.text ? { output: clipText(res.text, 2000) } : {}),
        });
      } else if (b.type === 'text' && b.text.trim()) {
        segs.push({ kind: 'text', text: clipText(b.text.trim(), 2000) });
      }
    }
  }
  if (segs.length > WAIT_TIMELINE_MAX_SEGMENTS) {
    const tail = segs.slice(-WAIT_TIMELINE_MAX_SEGMENTS);
    if (tail[0]) tail[0] = { ...tail[0], truncated: true };
    return tail;
  }
  return segs;
}

type Args = Record<string, unknown>;
type Handler = (c: Collab, caller: ToolCaller, a: Args) => Promise<unknown>;

const opt = <T>(v: unknown): T | undefined => (v === undefined ? undefined : (v as T));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function callerPath(caller: ToolCaller, path: unknown, explicitWorkerId?: unknown): { workerId: string; path: string } | null {
  if (path === undefined) return null;
  const targetWorkerId = typeof explicitWorkerId === 'string' && explicitWorkerId.trim() ? explicitWorkerId.trim() : caller.workerId;
  if (targetWorkerId === null) throw new CollabError('bad_request', 'path requires a calling machine');
  return { workerId: targetWorkerId, path: path as string };
}

/**
 * Session-class gate, applied by `executeTool` to every tool in `SESSION_CLASS_TOOLS` before its
 * handler runs: account E2E → e2e_enabled; ownership → forbidden; offline → machine_offline; a pre-3.1 worker
 * (cannot read plaintext frames) → e2e_enabled.
 */
async function sessionGate(c: Collab, caller: ToolCaller, workerId: string): Promise<void> {
  if ((await c.getSettings(caller.userId)).e2e) throw new CollabError('e2e_enabled', 'session tools are unavailable while E2E is on');
  const w = await c.requireWorker(caller.userId, workerId);
  if (!c.hub.isOnline(workerId)) throw new CollabError('machine_offline', `machine ${workerId} is offline`);
  if (!workerAcceptsPlaintext(w.version)) {
    throw new CollabError('e2e_enabled', `machine ${workerId} runs a worker older than 3.1 that cannot serve session tools`);
  }
}

/** Plaintext RPC for a session-class tool (the gate already ran in `executeTool`). */
async function workerRpc<T>(c: Collab, workerId: string, op: RpcOp, args: unknown): Promise<T> {
  const o = await c.hub.plainRpc(workerId, op, args);
  if (!o.ok) throw new CollabError(o.error.code, o.error.message);
  return o.result as T;
}

function blockText(b: Block): string | null {
  if (b.type === 'text') return b.text;
  if (b.type === 'tool_call') return `[tool ${b.name}]`;
  if (b.type === 'image') return '[image]';
  return null;
}

const HANDLERS: Record<ToolName, Handler> = {
  async project_list(c, caller) {
    const projects = await c.listProjects(caller.userId);
    return {
      projects: await Promise.all(projects.map(async (p) => ({
        ...p, memoryPreview: (await c.getMemory(caller.userId, 'project', p.id)).content.slice(0, MEMORY_PREVIEW_CHARS),
      }))),
    };
  },
  async project_get(c, caller, a) {
    const project = await c.getProject(caller.userId, a.projectId as string);
    const memory = await c.getMemory(caller.userId, 'project', project.id);
    const cardCounts = Object.fromEntries(CARD_STATES.map((s) => [s, 0])) as Record<CardState, number>;
    for (const card of await c.listCards(caller.userId, { projectId: project.id })) cardCounts[card.state] += 1;
    return { project, memory, cardCounts };
  },
  async project_create(c, caller, a) {
    const p = callerPath(caller, a.path, a.workerId);
    const project = await c.createProject(caller.userId, {
      name: a.name as string, description: opt<string>(a.description), paths: p ? { [p.workerId]: p.path } : {},
    });
    return { project };
  },
  async project_update(c, caller, a) {
    const p = callerPath(caller, a.path, a.workerId);
    const id = a.projectId as string;
    const paths = p ? { ...(await c.getProject(caller.userId, id)).paths, [p.workerId]: p.path } : undefined;
    const project = await c.updateProject(caller.userId, id, { name: opt<string>(a.name), description: opt<string>(a.description), paths });
    return { project };
  },
  async card_list(c, caller, a) {
    return {
      cards: await c.listCards(caller.userId, {
        projectId: opt<string>(a.projectId), state: opt<CardState>(a.state), workerId: opt<string>(a.workerId),
      }),
    };
  },
  async card_create(c, caller, a) {
    return {
      card: await c.createCard(caller.userId, { title: a.title as string, body: opt<string>(a.body), projectId: opt<string | null>(a.projectId) }),
    };
  },
  async card_update(c, caller, a) {
    const patch: CardPatch = { title: opt<string>(a.title), body: opt<string>(a.body), projectId: opt<string | null>(a.projectId) };
    return { card: await c.patchCard(caller.userId, a.cardId as string, patch) };
  },
  async card_move(c, caller, a) {
    const patch: CardPatch = { state: a.state as CardMoveState, workerId: opt<string>(a.workerId), order: opt<number>(a.order) };
    return { card: await c.patchCard(caller.userId, a.cardId as string, patch) };
  },
  async memory_get(c, caller, a) {
    return { memory: await c.getMemory(caller.userId, a.scope as MemoryScope, opt<string | null>(a.projectId) ?? null) };
  },
  async memory_update(c, caller, a) {
    const scope = a.scope as MemoryScope;
    const projectId = opt<string | null>(a.projectId) ?? null;
    const mode = a.mode === 'append' ? 'append' : 'replace';
    let content = a.content as string;
    if (mode === 'append') {
      const prev = (await c.getMemory(caller.userId, scope, projectId)).content;
      if (prev) content = `${prev}\n${content}`;
    }
    return {
      memory: await c.putMemory(caller.userId, scope, projectId, content, {
        workerId: caller.workerId,
        sessionId: caller.sessionId,
        mode,
      }),
    };
  },
  async machine_list(c, caller) {
    return { machines: await c.listMachines(caller.userId) };
  },
  async session_list(c, caller, a) {
    if (a.linkedOnly === true) {
      if (!caller.workerId || !caller.sessionId) {
        return { sessions: [] };
      }
      const all = await c.querySessions(caller.userId, { limit: 500 });
      const family = resolveLinkedSessionFamily(all, {
        workerId: caller.workerId,
        sessionId: caller.sessionId,
      });
      return { sessions: family };
    }
    return {
      sessions: await c.querySessions(caller.userId, {
        projectId: opt<string>(a.projectId), workerId: opt<string>(a.workerId), q: opt<string>(a.q), limit: opt<number>(a.limit),
      }),
    };
  },
  async session_history(c, caller, a) {
    const rawTarget = String(a.sessionId ?? '').trim();
    if (!rawTarget) throw new CollabError('bad_request', 'sessionId is required');
    let workerId = opt<string>(a.workerId);
    let sessionId = rawTarget;

    if (!workerId) {
      const all = await c.querySessions(caller.userId, { limit: 500 });
      const callerRef = caller.workerId && caller.sessionId
        ? { workerId: caller.workerId, sessionId: caller.sessionId }
        : null;
      const hit = resolveLinkedTarget(all, callerRef, rawTarget);
      if (hit) {
        workerId = hit.workerId;
        sessionId = hit.sessionId;
      } else if (rawTarget.includes('/')) {
        const idx = rawTarget.indexOf('/');
        workerId = rawTarget.slice(0, idx);
        sessionId = rawTarget.slice(idx + 1);
      } else if (caller.workerId) {
        workerId = caller.workerId;
      } else {
        throw new CollabError('bad_request', 'workerId is required when session is not in the linked index');
      }
    }
    await sessionGate(c, caller, workerId);
    const res = await workerRpc<{ messages: Message[] }>(c, workerId, 'messages.page', {
      sessionId, limit: opt<number>(a.limit) ?? HISTORY_LIMIT_DEFAULT,
    });
    return {
      workerId,
      sessionId,
      messages: (res.messages ?? []).map((m) => ({
        role: m.role, ts: m.ts,
        text: m.blocks.map(blockText).filter((t): t is string => t !== null).join('\n'),
      })),
    };
  },
  async session_start(c, caller, a) {
    const explicitWorkerId = opt<string>(a.workerId)?.trim() || undefined;
    const workerId = explicitWorkerId ?? caller.workerId ?? undefined;
    if (!workerId) {
      throw new CollabError('bad_request', 'workerId is required when calling session_start outside a machine session');
    }

    const initiation = a.initiation === 'offer' ? 'offer' : 'user_asked';
    const rawTitle = typeof a.title === 'string' && a.title.trim() ? a.title.trim() : undefined;
    const linkName = sanitizeLinkName(opt<string>(a.name), rawTitle);

    if (initiation === 'offer') {
      await c.requireWorker(caller.userId, workerId);
      const proposalId = `prop_${randomId(8)}`;
      const branchName = opt<string>(a.branchName)?.trim();
      return {
        offered: true,
        proposalId,
        workerId,
        title: rawTitle ?? (clipText(String(a.prompt ?? '').trim(), 48) || '新子会话提案'),
        ...(linkName ? { linkName } : {}),
        ...(a.useWorktree === true ? { useWorktree: true } : {}),
        ...(branchName ? { branchName } : {}),
        message: '已在当前对话中展示开卡提案卡片，用户可在卡上选择执行机器、引擎与 Git Worktree 分支后一键开启。请用一句话提示用户并结束该支线操作，不要在本会话内直接执行该任务。',
      };
    }

    if (caller.workerId !== null && workerId !== caller.workerId) {
      const settings = await c.getSettings(caller.userId);
      if (!settings.crossMachineSpawn) {
        throw new CollabError(
          'forbidden',
          'cross-machine session_start is disabled in account settings; ask the user instead of delegating to another machine',
        );
      }
    }
    await sessionGate(c, caller, workerId);

    let parent: Partial<Session> | undefined;
    if (caller.workerId && caller.sessionId) {
      try {
        const parentRes = await workerRpc<{ session: Session }>(c, caller.workerId, 'sessions.get', { sessionId: caller.sessionId });
        parent = parentRes.session;
      } catch {
        // Fallback to SaaS session index when live RPC is unavailable
      }
      if (!parent) {
        const indexed = await c.querySessions(caller.userId, { workerId: caller.workerId, limit: 200 });
        const hit = indexed.find((s) => s.sessionId === caller.sessionId);
        if (hit) {
          parent = {
            id: hit.sessionId,
            workerId: hit.workerId,
            title: hit.title,
            cwd: hit.cwd,
            projectId: hit.projectId ?? undefined,
            runtime: hit.runtime,
            model: hit.model,
            linkName: hit.linkName ?? undefined,
          };
        }
      }
    }

    const projectId = opt<string>(a.projectId) ?? parent?.projectId;
    const project = opt<string>(a.projectId) !== undefined
      ? await c.getProject(caller.userId, a.projectId as string)
      : projectId
        ? await c.getProject(caller.userId, projectId).catch(() => undefined)
        : undefined;

    const inheritedCwd =
      workerId === caller.workerId && parent?.cwd
        ? parent.cwd
        : project?.paths[workerId];
    const cwd = opt<string>(a.cwd) ?? inheritedCwd;

    const promptText = formatChildSessionPrompt({
      prompt: a.prompt as string,
      background: opt<string>(a.background),
      parentTitle: parent?.title,
      parentLinkName: parent?.linkName,
      parentSessionId: caller.sessionId,
      parentWorkerId: caller.workerId ?? undefined,
    });

    const args: Args = { text: promptText, clientMsgId: `tool-${randomId(8)}` };
    if (cwd !== undefined) args.cwd = cwd;
    if (projectId !== undefined) args.projectId = projectId;
    if (rawTitle) args.title = rawTitle;
    if (linkName) args.linkName = linkName;
    if (typeof a.useWorktree === 'boolean') args.useWorktree = a.useWorktree;
    if (typeof a.branchName === 'string' && a.branchName.trim()) args.branchName = a.branchName.trim();
    if (typeof a.sourceBranch === 'string' && a.sourceBranch.trim()) args.sourceBranch = a.sourceBranch.trim();

    let runtime = opt<string>(a.runtime);
    let model = opt<string>(a.model);
    let approvalMode = opt<string>(a.approvalMode);
    if (caller.workerId && caller.sessionId) {
      args.parentSessionId = caller.sessionId;
      args.parentWorkerId = caller.workerId;
      if (parent) {
        if (runtime === undefined && parent.runtime) runtime = parent.runtime;
        if (model === undefined && parent.model && (!a.runtime || a.runtime === parent.runtime)) model = parent.model;
        if (approvalMode === undefined && parent.approvalMode) approvalMode = parent.approvalMode;
      }
    }
    if (runtime !== undefined) args.runtime = runtime;
    if (model !== undefined) args.model = model;
    if (approvalMode !== undefined) args.approvalMode = approvalMode;

    const res = await workerRpc<{ session: Session }>(c, workerId, 'sessions.create', args);
    const created = res.session;
    return {
      sessionId: created.id,
      workerId,
      title: created.title,
      ...(created.linkName || linkName ? { linkName: created.linkName ?? linkName } : {}),
      ...(created.cwd ? { cwd: created.cwd } : {}),
      ...(created.gitBranch ? { gitBranch: created.gitBranch } : {}),
    };
  },
  async session_send(c, _caller, a) {
    const workerId = a.workerId as string;
    const delivery = opt<QueueDelivery>(a.delivery);
    const res = await workerRpc<{ queued: boolean }>(c, workerId, 'messages.send', {
      sessionId: a.sessionId as string,
      text: a.prompt as string,
      clientMsgId: `tool-${randomId(8)}`,
      ...(delivery ? { delivery } : {}),
    });
    return { queued: res.queued };
  },
  async session_message(c, caller, a) {
    const toRaw = String(a.to ?? '').trim();
    const summary = String(a.summary ?? '').trim();
    const message = String(a.message ?? '').trim();
    if (!toRaw || !summary || !message) {
      throw new CollabError('bad_request', 'to, summary, and message must be non-empty');
    }

    const all: SessionIndexEntry[] = await c.querySessions(caller.userId, { limit: 500 });
    const callerRef = caller.workerId && caller.sessionId
      ? { workerId: caller.workerId, sessionId: caller.sessionId }
      : null;

    let target = resolveLinkedTarget(all, callerRef, toRaw);
    if (!target && toRaw.includes('/')) {
      const idx = toRaw.indexOf('/');
      const w = toRaw.slice(0, idx).trim();
      const sid = toRaw.slice(idx + 1).trim();
      if (w && sid) {
        target = {
          workerId: w,
          sessionId: sid,
          title: sid,
          preview: '',
          status: 'idle',
          projectId: null,
          cwd: '',
          createdAt: '',
          lastActivityAt: '',
        };
      }
    }
    if (!target) {
      throw new CollabError(
        'not_found',
        `关联会话 "${toRaw}" 未找到；可调用 session_list (linkedOnly: true) 查看可用的短代号或 sessionId`,
      );
    }
    if (callerRef && target.workerId === callerRef.workerId && target.sessionId === callerRef.sessionId) {
      throw new CollabError('bad_request', '不能向当前会话自身发送 session_message');
    }

    await sessionGate(c, caller, target.workerId);

    let fromName = '关联会话';
    if (callerRef) {
      const family = resolveLinkedSessionFamily(all, callerRef);
      const selfNode = family.find((n) => n.workerId === callerRef.workerId && n.sessionId === callerRef.sessionId);
      if (selfNode) {
        fromName = selfNode.handle;
      } else {
        const selfEntry = all.find((e) => e.workerId === callerRef.workerId && e.sessionId === callerRef.sessionId);
        fromName = selfEntry?.linkName || selfEntry?.title || callerRef.sessionId;
      }
    }

    const formatted = formatPeerSessionMessage({
      fromName,
      ...(caller.sessionId ? { fromSessionId: caller.sessionId } : {}),
      ...(caller.workerId ? { fromWorkerId: caller.workerId } : {}),
      summary,
      message,
    });
    const delivery = opt<QueueDelivery>(a.delivery);
    const res = await workerRpc<{ queued: boolean }>(c, target.workerId, 'messages.send', {
      sessionId: target.sessionId,
      text: formatted,
      clientMsgId: `peer-${randomId(8)}`,
      ...(delivery ? { delivery } : {}),
    });
    return {
      delivered: true,
      queued: res.queued,
      toWorkerId: target.workerId,
      toSessionId: target.sessionId,
      toTitle: target.title,
      ...(target.linkName ? { toName: target.linkName } : {}),
    };
  },
  async session_recap(c, caller, a) {
    if (!caller.workerId || !caller.sessionId) {
      throw new CollabError('bad_request', 'session_recap can only be called from an active machine session');
    }
    const recap = String(a.recap ?? '').trim().slice(0, 500);
    if (!recap) throw new CollabError('bad_request', 'recap must be non-empty');
    await sessionGate(c, caller, caller.workerId);
    const updated = await workerRpc<{ session: Session }>(c, caller.workerId, 'sessions.update', {
      sessionId: caller.sessionId,
      recap,
    });
    const sess = updated?.session;
    const projectId = sess?.projectId ?? (
      await c.querySessions(caller.userId, { workerId: caller.workerId, limit: 200 })
    ).find((s) => s.sessionId === caller.sessionId)?.projectId ?? null;
    if (projectId) {
      await c.recordProjectActivity(caller.userId, {
        projectId,
        kind: 'session_recap',
        workerId: caller.workerId,
        sessionId: caller.sessionId,
        ...(sess?.title ? { sessionTitle: sess.title } : {}),
        ...(sess?.linkName ? { linkName: sess.linkName } : {}),
        ...(sess?.cwd ? { cwd: sess.cwd } : {}),
        ...(sess?.gitBranch ? { gitBranch: sess.gitBranch } : {}),
        summary: recap,
      });
    }
    return { ok: true, sessionId: caller.sessionId, recap };
  },
  async session_stop(c, _caller, a) {
    const workerId = a.workerId as string;
    const sessionId = a.sessionId as string;
    const cur = await workerRpc<{ session: Session }>(c, workerId, 'sessions.get', { sessionId });
    if (cur.session.status !== 'running') {
      return { ok: true, stopped: false, status: cur.session.status };
    }
    await workerRpc<Record<string, never>>(c, workerId, 'sessions.interrupt', { sessionId });
    return { ok: true, stopped: true, status: 'idle' };
  },
  async session_wait(c, _caller, a) {
    const workerId = a.workerId as string;
    const sessionId = a.sessionId as string;
    const timeoutMs = opt<number>(a.timeoutMs) ?? WAIT_TIMEOUT_DEFAULT_MS;
    const deadline = Date.now() + timeoutMs;
    let cur = (await workerRpc<{ session: Session }>(c, workerId, 'sessions.get', { sessionId })).session;
    while (cur.status === 'running' && cur.promptCount === 0 && Date.now() < deadline) {
      const remain = deadline - Date.now();
      if (remain <= 0) break;
      await sleep(Math.min(WAIT_POLL_INTERVAL_MS, remain));
      cur = (await workerRpc<{ session: Session }>(c, workerId, 'sessions.get', { sessionId })).session;
    }
    const page = await workerRpc<{ messages: Message[] }>(c, workerId, 'messages.page', {
      sessionId, limit: WAIT_TIMELINE_PAGE_LIMIT,
    });
    const allMsgs = page.messages ?? [];
    const tailMsgs = allMsgs.slice(-WAIT_TAIL_MESSAGES);
    let costUsd = 0;
    let errorText: string | undefined;
    for (const m of allMsgs) {
      if (typeof m.usage?.costUsd === 'number' && Number.isFinite(m.usage.costUsd)) {
        costUsd += m.usage.costUsd;
      }
      if (m.errorText?.trim()) {
        errorText = m.errorText.trim();
      }
    }
    const settled = cur.status !== 'running' || cur.promptCount > 0;
    return {
      sessionId: cur.id,
      status: cur.status,
      title: cur.title,
      preview: cur.preview,
      promptCount: cur.promptCount,
      settled,
      ...(costUsd > 0 ? { costUsd: Math.round(costUsd * 10000) / 10000 } : {}),
      ...(errorText ? { errorText } : {}),
      timeline: buildWaitTimeline(allMsgs, !settled),
      messages: tailMsgs.map((m) => ({
        role: m.role, ts: m.ts,
        text: m.blocks.map(blockText).filter((t): t is string => t !== null).join('\n'),
      })),
    };
  },
  async session_tag(c, caller, a) {
    const projectId = a.projectId as string | null;
    if (projectId !== null) await c.getProject(caller.userId, projectId);
    await workerRpc(c, a.workerId as string, 'sessions.update', { sessionId: a.sessionId as string, projectId });
    return { ok: true };
  },
  async app_list(c, caller) {
    return c.listHostedApps(caller.userId);
  },
  async app_deploy(c, caller, a) {
    if ((typeof a.publicDir === 'string' && a.publicDir.trim()) || (typeof a.apiEntry === 'string' && a.apiEntry.trim())) {
      if (!a.bundleBase64) {
        throw new CollabError(
          'bad_request',
          'publicDir / apiEntry requires calling app_deploy from a NoPear machine session (which packs local files automatically); for direct remote MCP calls pass indexHtml, files, or apiCode',
        );
      }
    }
    const app = await c.deployHostedApp(caller.userId, {
      slug: a.slug as string,
      title: opt<string>(a.title),
      description: opt<string>(a.description),
      indexHtml: opt<string>(a.indexHtml),
      files: opt<Record<string, string>>(a.files),
      apiCode: opt<string>(a.apiCode),
      bundleBase64: opt<string>(a.bundleBase64),
      visibility: opt<AppVisibility>(a.visibility),
      allowWorkspaceMembers: opt<boolean>(a.allowWorkspaceMembers),
      allowedEmails: opt<string[]>(a.allowedEmails),
      secrets: opt<Record<string, string | null>>(a.secrets),
      note: opt<string>(a.note),
    });
    if (caller.workerId && caller.sessionId) {
      const callerSess = (await c.querySessions(caller.userId, { workerId: caller.workerId, limit: 200 }))
        .find((s) => s.sessionId === caller.sessionId);
      if (callerSess?.projectId) {
        const noteText = typeof a.note === 'string' && a.note.trim() ? ` — ${a.note.trim()}` : '';
        await c.recordProjectActivity(caller.userId, {
          projectId: callerSess.projectId,
          kind: 'app_deployed',
          workerId: caller.workerId,
          sessionId: caller.sessionId,
          sessionTitle: callerSess.title,
          ...(callerSess.linkName ? { linkName: callerSess.linkName } : {}),
          summary: `部署应用 ${app.slug} (${app.url})${noteText}`,
        });
      }
    }
    return { app };
  },
  async app_update(c, caller, a) {
    const app = await c.updateHostedApp(caller.userId, a.slug as string, {
      title: opt<string>(a.title),
      description: opt<string>(a.description),
      visibility: opt<AppVisibility>(a.visibility),
      allowWorkspaceMembers: opt<boolean>(a.allowWorkspaceMembers),
      allowedEmails: opt<string[]>(a.allowedEmails),
      secrets: opt<Record<string, string | null>>(a.secrets),
      enabled: opt<boolean>(a.enabled),
      rollbackToVersion: opt<string>(a.rollbackToVersion),
    });
    return { app };
  },
  async app_logs(c, caller, a) {
    return c.readHostedAppLogs(caller.userId, a.slug as string, {
      limit: opt<number>(a.limit),
      level: opt<AppLogLevel>(a.level),
    });
  },
  async app_delete(c, caller, a) {
    return c.deleteHostedApp(caller.userId, a.slug as string);
  },
  async routine_list(c, caller, a) {
    const routines = await c.listRoutines(caller.userId);
    const routineId = opt<string>(a.routineId)?.trim();
    if (routineId) {
      const runs = await c.listRoutineRuns(caller.userId, routineId, 20);
      return { routines, runs };
    }
    return { routines };
  },
  async routine_create(c, caller, a) {
    const workerId = opt<string>(a.workerId)?.trim() || caller.workerId || '';
    if (!workerId) {
      throw new CollabError('bad_request', 'workerId is required when creating a routine from outside a machine session');
    }
    const sessionMode = opt<RoutineSessionMode>(a.sessionMode) ?? 'spawn_child';
    let anchorSessionId = a.anchorSessionId !== undefined ? (a.anchorSessionId as string | null) : undefined;
    if (
      sessionMode === 'spawn_child' &&
      anchorSessionId === undefined &&
      caller.sessionId &&
      caller.workerId === workerId
    ) {
      anchorSessionId = caller.sessionId;
    }
    let cwd = opt<string>(a.cwd)?.trim();
    if (!cwd && caller.sessionId && caller.workerId === workerId) {
      const all = await c.querySessions(caller.userId, { workerId, limit: 200 });
      const curSess = all.find((s) => s.sessionId === caller.sessionId);
      if (curSess?.cwd) cwd = curSess.cwd;
    }
    const routine = await c.createRoutine(caller.userId, {
      name: a.name as string,
      prompt: a.prompt as string,
      workerId,
      cronExpr: a.cronExpr !== undefined ? (a.cronExpr as string | null) : '0 9 * * *',
      timezone: opt<string>(a.timezone),
      enabled: opt<boolean>(a.enabled),
      sessionMode,
      anchorSessionId: anchorSessionId ?? null,
      projectId: opt<string | null>(a.projectId),
      cwd,
      runtime: opt<AgentRuntime>(a.runtime),
      model: opt<string>(a.model),
      thinking: opt<ThinkingLevel>(a.thinking),
      approvalMode: opt<ApprovalMode>(a.approvalMode),
      useWorktree: opt<boolean>(a.useWorktree),
      catchUpOffline: opt<boolean>(a.catchUpOffline),
    });
    return { routine };
  },
  async routine_update(c, caller, a) {
    const routine = await c.updateRoutine(caller.userId, a.routineId as string, {
      name: opt<string>(a.name),
      prompt: opt<string>(a.prompt),
      workerId: opt<string>(a.workerId),
      cronExpr: a.cronExpr !== undefined ? (a.cronExpr as string | null) : undefined,
      timezone: opt<string>(a.timezone),
      enabled: opt<boolean>(a.enabled),
      sessionMode: opt<RoutineSessionMode>(a.sessionMode),
      anchorSessionId: a.anchorSessionId !== undefined ? (a.anchorSessionId as string | null) : undefined,
      projectId: a.projectId !== undefined ? (a.projectId as string | null) : undefined,
      cwd: opt<string>(a.cwd),
      runtime: opt<AgentRuntime>(a.runtime),
      model: opt<string>(a.model),
      thinking: opt<ThinkingLevel>(a.thinking),
      approvalMode: opt<ApprovalMode>(a.approvalMode),
      useWorktree: opt<boolean>(a.useWorktree),
      catchUpOffline: opt<boolean>(a.catchUpOffline),
    });
    return { routine };
  },
  async routine_run(c, caller, a) {
    return c.runRoutineNow(caller.userId, a.routineId as string, opt<string>(a.payload));
  },
  async routine_delete(c, caller, a) {
    await c.deleteRoutine(caller.userId, a.routineId as string);
    return { ok: true };
  },
  async project_feed(c, caller, a) {
    let projectId: string | null | undefined =
      a.projectId !== undefined ? (a.projectId as string | null) : undefined;
    if (projectId === undefined && caller.workerId && caller.sessionId) {
      const callerSess = (await c.querySessions(caller.userId, { workerId: caller.workerId, limit: 200 }))
        .find((s) => s.sessionId === caller.sessionId);
      if (callerSess) {
        projectId = callerSess.projectId ?? null;
      }
    }
    const feed = await c.queryProjectActivity(caller.userId, {
      projectId,
      includeGlobal: opt<boolean>(a.includeGlobal),
      afterSeq: opt<number>(a.afterSeq),
      limit: opt<number>(a.limit),
    });
    const machines = await c.listMachines(caller.userId);
    const machineLabels: Record<string, string> = {};
    for (const m of machines) {
      if (m.label) machineLabels[m.workerId] = m.label;
    }
    const activeSessions =
      typeof projectId === 'string' && projectId
        ? (await c.querySessions(caller.userId, { projectId, limit: 30 })).filter(
            (s) => s.status === 'running' || Date.now() - Date.parse(s.lastActivityAt) <= 6 * 3600_000,
          )
        : [];
    return {
      projectId: projectId ?? null,
      latestSeq: feed.latestSeq,
      hasMore: feed.hasMore,
      events: feed.events,
      activeSessions,
      machineLabels,
    };
  },
};

function fail(code: ToolErrorCode, message: string): ToolOutcome {
  return { ok: false, error: { code, message } };
}

export async function executeTool(collab: Collab, caller: ToolCaller, name: string, args: unknown): Promise<ToolOutcome> {
  const invalid = validateToolArgs(name, args);
  if (invalid) return fail('bad_request', invalid);
  try {
    if (SESSION_CLASS_TOOLS.includes(name as ToolName)) {
      if ((await collab.getSettings(caller.userId)).e2e) {
        throw new CollabError('e2e_enabled', 'session tools are unavailable while E2E is on');
      }
      const explicitWorkerId = (args as Args).workerId;
      if (typeof explicitWorkerId === 'string' && explicitWorkerId.trim()) {
        await sessionGate(collab, caller, explicitWorkerId);
      }
    }
    return { ok: true, result: await HANDLERS[name as ToolName](collab, caller, args as Args) };
  } catch (e) {
    if (e instanceof CollabError) return fail(e.code, e.message);
    return fail('internal', e instanceof Error ? e.message : String(e));
  }
}
