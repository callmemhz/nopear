// Tool executor — tool catalog, shared by MCP, POST /api/tools/:name and tunnel `t:'tool'`.
import { randomId } from '@nopear/core/crypto';
import {
  CARD_STATES, SESSION_CLASS_TOOLS, validateToolArgs,
  type AppLogLevel, type AppVisibility, type Block, type CardMoveState, type CardPatch, type CardState, type MemoryScope, type Message, type QueueDelivery, type RpcOp,
  type Session, type ToolErrorCode, type ToolName, type ToolOutcome,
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
    let content = a.content as string;
    if (a.mode === 'append') {
      const prev = (await c.getMemory(caller.userId, scope, projectId)).content;
      if (prev) content = `${prev}\n${content}`;
    }
    return { memory: await c.putMemory(caller.userId, scope, projectId, content) };
  },
  async machine_list(c, caller) {
    return { machines: await c.listMachines(caller.userId) };
  },
  async session_list(c, caller, a) {
    return {
      sessions: await c.querySessions(caller.userId, {
        projectId: opt<string>(a.projectId), workerId: opt<string>(a.workerId), q: opt<string>(a.q), limit: opt<number>(a.limit),
      }),
    };
  },
  async session_history(c, caller, a) {
    const workerId = a.workerId as string;
    const res = await workerRpc<{ messages: Message[] }>(c, workerId, 'messages.page', {
      sessionId: a.sessionId as string, limit: opt<number>(a.limit) ?? HISTORY_LIMIT_DEFAULT,
    });
    return {
      messages: (res.messages ?? []).map((m) => ({
        role: m.role, ts: m.ts,
        text: m.blocks.map(blockText).filter((t): t is string => t !== null).join('\n'),
      })),
    };
  },
  async session_start(c, caller, a) {
    const workerId = a.workerId as string;
    if (caller.workerId !== null && workerId !== caller.workerId) {
      const settings = await c.getSettings(caller.userId);
      if (!settings.crossMachineSpawn) {
        throw new CollabError(
          'forbidden',
          'cross-machine session_start is disabled in account settings; ask the user instead of delegating to another machine',
        );
      }
    }
    const projectId = opt<string>(a.projectId);
    const project = projectId === undefined ? undefined : await c.getProject(caller.userId, projectId);
    const cwd = opt<string>(a.cwd) ?? project?.paths[workerId];
    const args: Args = { text: a.prompt as string, clientMsgId: `tool-${randomId(8)}` };
    if (cwd !== undefined) args.cwd = cwd;
    if (projectId !== undefined) args.projectId = projectId;

    let runtime = opt<string>(a.runtime);
    let model = opt<string>(a.model);
    let approvalMode = opt<string>(a.approvalMode);
    if (typeof a.title === 'string' && a.title.trim()) args.title = a.title.trim();
    if (caller.workerId && caller.sessionId) {
      args.parentSessionId = caller.sessionId;
      args.parentWorkerId = caller.workerId;
      if (runtime === undefined || model === undefined) {
        try {
          const parentRes = await workerRpc<{ session: Session }>(c, caller.workerId, 'sessions.get', { sessionId: caller.sessionId });
          const parent = parentRes.session;
          if (runtime === undefined && parent?.runtime) runtime = parent.runtime;
          if (model === undefined && parent?.model && (!a.runtime || a.runtime === parent.runtime)) model = parent.model;
          if (approvalMode === undefined && parent?.approvalMode) approvalMode = parent.approvalMode;
        } catch {
          // Best-effort parent inheritance
        }
      }
    }
    if (runtime !== undefined) args.runtime = runtime;
    if (model !== undefined) args.model = model;
    if (approvalMode !== undefined) args.approvalMode = approvalMode;

    const res = await workerRpc<{ session: Session }>(c, workerId, 'sessions.create', args);
    return { sessionId: res.session.id };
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
};

function fail(code: ToolErrorCode, message: string): ToolOutcome {
  return { ok: false, error: { code, message } };
}

export async function executeTool(collab: Collab, caller: ToolCaller, name: string, args: unknown): Promise<ToolOutcome> {
  const invalid = validateToolArgs(name, args);
  if (invalid) return fail('bad_request', invalid);
  try {
    if (SESSION_CLASS_TOOLS.includes(name as ToolName)) await sessionGate(collab, caller, (args as Args).workerId as string);
    return { ok: true, result: await HANDLERS[name as ToolName](collab, caller, args as Args) };
  } catch (e) {
    if (e instanceof CollabError) return fail(e.code, e.message);
    return fail('internal', e instanceof Error ? e.message : String(e));
  }
}
