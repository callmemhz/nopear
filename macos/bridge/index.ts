// JavaScriptCore bridge wrapping @nopear/core for the native macOS SwiftUI client.
// Must import ./jsc-polyfills first so @nopear/core sees crypto, TextEncoder, AbortController, URL, timers, and fetch.
import { bytesToBase64, emitToSwift, jscPlatform, resolveSwiftCall } from './jsc-polyfills';
import {
  activeTaskCount,
  buildTurns,
  clampThinkingForRuntime,
  createNoPearEngine,
  entryState,
  groupBoard,
  machineUpdateView,
  noticeView,
  pickProjectSessionDefaults,
  pickProjectTarget,
  SaasClient,
  SaasError,
  selectMessages,
  sessionActivity,
  summarizeTools,
  toolCategory,
  type EngineState,
  type GroupEntry,
  type NoPearEngine,
  type Segment,
  type TimelineState,
  type ToolEntry,
  type Turn,
} from '@nopear/core';
import {
  sessionKey,
  type AgentRuntime,
  type AllowlistRole,
  type ApprovalMode,
  type Attachment,
  type AutoCompactSettings,
  type CardPatch,
  type FileBlock,
  type MemoryScope,
  type ThinkingLevel,
} from '@nopear/protocol';

let engine: NoPearEngine | null = null;
let unsubStore: (() => void) | null = null;
let unsubNotice: (() => void) | null = null;

function requireEngine(): NoPearEngine {
  if (!engine) throw new Error('NoPearEngine has not been initialized');
  return engine;
}

function makeSaasClient(customUrl?: string): SaasClient {
  const e = requireEngine();
  const st = e.store.getState();
  const baseUrl = (customUrl ?? st.saasUrl).trim().replace(/\/+$/, '');
  return new SaasClient({
    baseUrl,
    platform: jscPlatform,
    getToken: () => e.store.getState().token,
  });
}

// ---------- Compact tool input summary for native Swift Codable ----------
function summarizeToolInput(name: string, input: unknown): { summary: string; prettyJson: string } {
  if (input === undefined || input === null) return { summary: '', prettyJson: '' };
  let prettyJson = '';
  try {
    prettyJson = typeof input === 'string' ? input : JSON.stringify(input, null, 2);
  } catch {
    prettyJson = String(input);
  }
  if (typeof input !== 'object' || Array.isArray(input)) {
    const raw = String(prettyJson).replace(/\s+/g, ' ').trim();
    return { summary: raw.slice(0, 140), prettyJson };
  }
  const obj = input as Record<string, unknown>;
  const pick = (...keys: string[]): string | null => {
    for (const k of keys) {
      const v = obj[k];
      if (typeof v === 'string' && v.trim()) return v.replace(/\s+/g, ' ').trim();
    }
    return null;
  };
  let summary: string | null = null;
  if (name === 'bash' || name === 'powershell') {
    summary = pick('command', 'cmd', 'script');
  } else if (name === 'read' || name === 'write' || name === 'edit') {
    summary = pick('path', 'file_path', 'filePath', 'file');
  } else if (name === 'grep' || name === 'find' || name === 'ls') {
    const pat = pick('pattern', 'query', 'glob', 'name');
    const dir = pick('path', 'dir', 'cwd');
    summary = [pat, dir].filter(Boolean).join(' · ') || null;
  } else if (name === 'subagent') {
    summary = pick('goal', 'prompt', 'task', 'agent');
  }
  if (!summary) {
    summary = pick('path', 'command', 'query', 'url', 'title', 'name', 'goal', 'text');
  }
  if (!summary) {
    try {
      summary = JSON.stringify(obj);
    } catch {
      summary = '';
    }
  }
  return { summary: summary.slice(0, 160), prettyJson };
}

function serializeToolEntry(e: ToolEntry, live: boolean) {
  const { summary, prettyJson } = summarizeToolInput(e.name, e.input);
  return {
    kind: 'tool' as const,
    key: e.key,
    name: e.name,
    category: toolCategory(e.name),
    state: entryState(e, live),
    inputSummary: summary,
    inputJson: prettyJson,
    resultText: e.result?.text ?? null,
    isError: e.result?.isError ?? false,
    progress: e.progress ?? null,
    images: e.images ?? [],
    streaming: e.streaming,
  };
}

function serializeGroupEntry(e: GroupEntry, live: boolean) {
  if (e.kind === 'thinking') {
    return {
      kind: 'thinking' as const,
      key: e.key,
      text: e.text,
      streaming: e.streaming,
    };
  }
  return serializeToolEntry(e, live);
}

function serializeSegment(seg: Segment, live: boolean) {
  switch (seg.kind) {
    case 'text':
      return { kind: 'text' as const, key: seg.key, text: seg.text };
    case 'thinking':
      return { kind: 'thinking' as const, key: seg.key, text: seg.text, streaming: seg.streaming };
    case 'image':
      return { kind: 'image' as const, key: seg.key, mediaType: seg.block.mediaType, blob: seg.block.blob };
    case 'file':
      return { kind: 'file' as const, key: seg.key, file: seg.block };
    case 'error':
      return { kind: 'error' as const, key: seg.key, text: seg.text };
    case 'typing':
      return { kind: 'typing' as const, key: seg.key };
    case 'tools':
      return {
        kind: 'tools' as const,
        key: seg.key,
        summary: summarizeTools(seg.entries, live),
        entries: seg.entries.map((entry) => serializeGroupEntry(entry, live)),
      };
  }
}

function serializeTurn(turn: Turn, isLastTurn: boolean, sessionRunning: boolean) {
  if (turn.kind === 'message') {
    const m = turn.item.message;
    const text = m.blocks
      .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
      .map((b) => b.text)
      .join('');
    const images = m.blocks
      .filter((b): b is Extract<typeof b, { type: 'image' }> => b.type === 'image')
      .map((b) => ({ mediaType: b.mediaType, blob: b.blob }));
    const files = m.blocks.filter((b): b is FileBlock => b.type === 'file');
    const notice = noticeView(m);
    return {
      kind: 'message' as const,
      key: turn.key,
      messageId: m.id,
      role: m.role,
      text,
      ts: m.ts,
      status: m.status,
      clientMsgId: m.clientMsgId ?? null,
      errorText: m.errorText ?? turn.item.pending?.error ?? null,
      pendingStatus: turn.item.pending?.status ?? null,
      pendingAttachmentsCount: turn.item.pending?.attachments?.length ?? 0,
      images,
      files,
      notice,
    };
  }
  const live = sessionRunning && isLastTurn;
  return {
    kind: 'assistant' as const,
    key: turn.key,
    live,
    segments: turn.segments.map((s) => serializeSegment(s, live)),
  };
}

function serializeTimeline(key: string, tl: TimelineState, st: EngineState) {
  const slash = key.indexOf('/');
  const workerId = slash > 0 ? key.slice(0, slash) : '';
  const sessionId = slash > 0 ? key.slice(slash + 1) : key;
  const session = tl.session ?? st.sessions[workerId]?.[sessionId] ?? null;
  const running = session?.status === 'running';
  const items = selectMessages(tl);
  const turns = buildTurns(items);
  return {
    key,
    workerId,
    sessionId,
    cursor: tl.cursor ?? null,
    hasMore: tl.hasMore,
    session,
    turns: turns.map((t, idx) => serializeTurn(t, idx === turns.length - 1, running)),
    prompts: tl.prompts,
    tasks: tl.tasks,
    activeTaskCount: session?.taskCount ?? activeTaskCount(tl.tasks),
    queue: tl.queue ?? [],
    btw: tl.btw ?? [],
  };
}

// ---------- State slice emitters with 30ms timeline coalescing ----------
const dirtyTimelines = new Set<string>();
let timelineFlushTimer: ReturnType<typeof setTimeout> | null = null;

function flushDirtyTimelines() {
  timelineFlushTimer = null;
  if (!engine || dirtyTimelines.size === 0) return;
  const st = engine.store.getState();
  const keys = [...dirtyTimelines];
  dirtyTimelines.clear();
  for (const key of keys) {
    const tl = st.timelines[key];
    if (tl) {
      emitToSwift('timeline', serializeTimeline(key, tl, st));
    }
  }
}

function scheduleTimelineEmit(key: string) {
  dirtyTimelines.add(key);
  if (!timelineFlushTimer) {
    timelineFlushTimer = setTimeout(flushDirtyTimelines, 28);
  }
}

function emitAuthSlice(st: EngineState) {
  emitToSwift('auth', {
    saasUrl: st.saasUrl,
    hasToken: Boolean(st.token),
    user: st.user,
    access: st.access,
    settings: st.settings,
    syncing: st.syncing,
    error: st.error,
    clientPub: st.clientPub,
  });
}

function emitMachinesSlice(st: EngineState) {
  const machines = Object.values(st.machines).map((m) => ({
    ...m,
    conn: st.machineConn[m.workerId] ?? (m.online ? 'connecting' : 'offline'),
    updateView: machineUpdateView(m, st.saasUrl) ?? null,
  }));
  emitToSwift('machines', {
    machines,
    workerInfo: st.workerInfo,
  });
}

function emitSessionsSlice(st: EngineState) {
  const list = Object.values(st.sessions)
    .flatMap((byId) => Object.values(byId))
    .map((s) => ({
      ...s,
      activity: sessionActivity(s),
    }));
  emitToSwift('sessions', { list });
}

function emitCollabSlice(st: EngineState) {
  const projects = Object.values(st.projects).sort((a, b) => a.name.localeCompare(b.name));
  const cards = Object.values(st.cards);
  const board = groupBoard(cards);
  emitToSwift('collab', {
    projects,
    cards,
    board,
  });
}

function emitDraftsSlice(st: EngineState) {
  emitToSwift('drafts', { drafts: st.drafts });
}

function emitAllSlices(st: EngineState) {
  emitAuthSlice(st);
  emitMachinesSlice(st);
  emitSessionsSlice(st);
  emitCollabSlice(st);
  emitDraftsSlice(st);
}

// ---------- Boot & RPC Dispatcher ----------
async function bootEngine(defaultSaasUrl: string, clientLabel: string) {
  if (engine) {
    unsubStore?.();
    unsubNotice?.();
    engine.dispose();
    engine = null;
  }
  const e = createNoPearEngine({
    platform: jscPlatform,
    defaultSaasUrl,
    clientLabel: clientLabel || 'macOS · NoPear Native',
  });
  engine = e;

  unsubNotice = e.onNotice((notice) => {
    emitToSwift('notice', notice);
  });

  unsubStore = e.store.subscribe((st, prev) => {
    if (
      st.saasUrl !== prev.saasUrl ||
      st.token !== prev.token ||
      st.user !== prev.user ||
      st.access !== prev.access ||
      st.settings !== prev.settings ||
      st.syncing !== prev.syncing ||
      st.error !== prev.error ||
      st.clientPub !== prev.clientPub
    ) {
      emitAuthSlice(st);
    }
    if (
      st.machines !== prev.machines ||
      st.machineConn !== prev.machineConn ||
      st.workerInfo !== prev.workerInfo ||
      st.saasUrl !== prev.saasUrl
    ) {
      emitMachinesSlice(st);
    }
    if (st.sessions !== prev.sessions) {
      emitSessionsSlice(st);
    }
    if (st.projects !== prev.projects || st.cards !== prev.cards || st.machines !== prev.machines) {
      emitCollabSlice(st);
    }
    if (st.drafts !== prev.drafts) {
      emitDraftsSlice(st);
    }
    if (st.timelines !== prev.timelines) {
      for (const key of Object.keys(st.timelines)) {
        if (st.timelines[key] !== prev.timelines[key]) {
          scheduleTimelineEmit(key);
        }
      }
    }
  });

  emitAllSlices(e.store.getState());
  await e.init();
  emitAllSlices(e.store.getState());
  return { ok: true };
}

async function dispatchMethod(method: string, args: Record<string, unknown>): Promise<unknown> {
  switch (method) {
    case 'boot':
      return bootEngine(
        String(args.defaultSaasUrl ?? 'http://localhost:8790'),
        String(args.clientLabel ?? 'macOS · NoPear Native'),
      );

    case 'clearError': {
      requireEngine().store.setState({ error: null });
      return { ok: true };
    }

    case 'resume': {
      requireEngine().resume();
      return { ok: true };
    }

    case 'flushCache': {
      requireEngine().flushCache();
      return { ok: true };
    }

    // ---------- Auth & SaaS config ----------
    case 'saasConfig': {
      const url = typeof args.url === 'string' && args.url.trim() ? args.url.trim() : undefined;
      return makeSaasClient(url).config();
    }

    case 'setSaasUrl': {
      await requireEngine().setSaasUrl(String(args.url));
      return { saasUrl: requireEngine().store.getState().saasUrl };
    }

    case 'googleStartUrl': {
      const url = typeof args.url === 'string' && args.url.trim() ? args.url.trim() : undefined;
      const redirect = String(args.redirect ?? 'nopear://auth');
      return { url: makeSaasClient(url).googleStartUrl(redirect) };
    }

    case 'loginDev': {
      await requireEngine().loginDev(String(args.email).trim());
      return { ok: true };
    }

    case 'completeLogin': {
      await requireEngine().completeLogin(String(args.token));
      return { ok: true };
    }

    case 'logout': {
      await requireEngine().logout();
      return { ok: true };
    }

    // ---------- Multi-Session Split-Pane Lifecycle ----------
    case 'openSession': {
      const e = requireEngine();
      const workerId = String(args.workerId);
      const sessionId = String(args.sessionId);
      e.openSession(workerId, sessionId);
      const key = sessionKey(workerId, sessionId);
      const existing = e.store.getState().timelines[key];
      if (existing) {
        emitToSwift('timeline', serializeTimeline(key, existing, e.store.getState()));
      }
      return { ok: true };
    }

    case 'closeSession': {
      requireEngine().closeSession(String(args.workerId), String(args.sessionId));
      return { ok: true };
    }

    case 'loadEarlier': {
      await requireEngine().loadEarlier(String(args.workerId), String(args.sessionId));
      return { ok: true };
    }

    case 'projectDefaults': {
      const st = requireEngine().store.getState();
      const workerId = String(args.workerId ?? '');
      const projectId = String(args.projectId ?? '');
      const info = st.workerInfo[workerId];
      if (!info) return null;
      const allSessions = Object.values(st.sessions).flatMap((m) => Object.values(m));
      const defaults = projectId
        ? pickProjectSessionDefaults(allSessions, projectId, {
            workerId,
            runtimes: info.runtimes,
            defaultModel: info.defaultModel,
            defaultThinking: info.defaultThinking,
          })
        : null;
      const projectCwd = (projectId && st.projects[projectId]?.paths[workerId]) || info.defaultCwd;
      if (defaults) {
        return { ...defaults, cwd: projectCwd };
      }
      const firstAvail = info.runtimes?.find((r) => r.available);
      const runtime = (firstAvail?.id ?? 'pi') as AgentRuntime;
      const model = firstAvail ? firstAvail.defaultModel : info.defaultModel;
      const thinking = clampThinkingForRuntime(runtime, info.defaultThinking);
      return { runtime, model, thinking, approvalMode: 'yolo' as ApprovalMode, cwd: projectCwd };
    }

    case 'pickProjectWorker': {
      const st = requireEngine().store.getState();
      const projectId = String(args.projectId ?? '');
      const p = st.projects[projectId];
      if (!p) return {};
      const online = new Set(
        Object.values(st.machines)
          .filter((m) => m.online && st.machineConn[m.workerId] !== 'offline')
          .map((m) => m.workerId),
      );
      const recent = Array.isArray(args.recent) ? (args.recent as string[]) : [];
      const current = typeof args.currentWorkerId === 'string' ? args.currentWorkerId : undefined;
      return pickProjectTarget(p, { current, recent, online });
    }

    case 'createSession': {
      const workerId = String(args.workerId);
      const createArgs: Parameters<NoPearEngine['createSession']>[1] = {
        text: String(args.text ?? ''),
        thinking: (args.thinking as ThinkingLevel | undefined) ?? 'medium',
      };
      if (typeof args.runtime === 'string' && args.runtime !== 'pi') {
        createArgs.runtime = args.runtime as AgentRuntime;
        createArgs.approvalMode = ((args.approvalMode as ApprovalMode | undefined) ?? 'yolo');
      }
      if (typeof args.cwd === 'string' && args.cwd.trim()) createArgs.cwd = args.cwd.trim();
      if (typeof args.title === 'string' && args.title.trim()) createArgs.title = args.title.trim();
      if (typeof args.projectId === 'string' && args.projectId.trim()) createArgs.projectId = args.projectId.trim();
      if (typeof args.model === 'string' && args.model.trim()) createArgs.model = args.model.trim();
      if (Array.isArray(args.attachments) && args.attachments.length > 0) {
        createArgs.attachments = args.attachments as Attachment[];
      }
      const session = await requireEngine().createSession(workerId, createArgs);
      return session;
    }

    case 'send': {
      const workerId = String(args.workerId);
      const sessionId = String(args.sessionId);
      const text = String(args.text ?? '');
      const opts: { attachments?: Attachment[]; delivery?: 'followUp' | 'steer' } = {};
      if (Array.isArray(args.attachments) && args.attachments.length > 0) {
        opts.attachments = args.attachments as Attachment[];
      }
      if (args.delivery === 'followUp' || args.delivery === 'steer') {
        opts.delivery = args.delivery;
      }
      await requireEngine().send(workerId, sessionId, text, opts);
      return { ok: true };
    }

    case 'setDraft': {
      requireEngine().setDraft(String(args.workerId), String(args.sessionId), String(args.text ?? ''));
      return { ok: true };
    }

    case 'interrupt': {
      await requireEngine().interrupt(String(args.workerId), String(args.sessionId));
      return { ok: true };
    }

    case 'resumeSession': {
      await requireEngine().resumeSession(String(args.workerId), String(args.sessionId));
      return { ok: true };
    }

    case 'rewind': {
      const workerId = String(args.workerId);
      const sessionId = String(args.sessionId);
      const text = await requireEngine().rewind(workerId, sessionId, String(args.messageId));
      requireEngine().setDraft(workerId, sessionId, text);
      return { text };
    }

    case 'fork': {
      const workerId = String(args.workerId);
      const sessionId = String(args.sessionId);
      const messageId = typeof args.messageId === 'string' ? args.messageId : undefined;
      return requireEngine().fork(workerId, sessionId, messageId);
    }

    case 'updateSession': {
      const workerId = String(args.workerId);
      const sessionId = String(args.sessionId);
      const patch = (args.patch ?? {}) as Parameters<NoPearEngine['updateSession']>[2];
      await requireEngine().updateSession(workerId, sessionId, patch);
      return { ok: true };
    }

    case 'answerPrompt': {
      const workerId = String(args.workerId);
      const sessionId = String(args.sessionId);
      const promptId = String(args.promptId);
      const answers = (args.answers ?? {}) as Record<string, string>;
      const note = typeof args.note === 'string' && args.note.trim() ? args.note.trim() : undefined;
      await requireEngine().answerPrompt(workerId, sessionId, promptId, answers, note);
      return { ok: true };
    }

    case 'btw': {
      await requireEngine().btw(String(args.workerId), String(args.sessionId), String(args.question));
      return { ok: true };
    }

    case 'dismissBtw': {
      requireEngine().dismissBtw(String(args.workerId), String(args.sessionId), String(args.id));
      return { ok: true };
    }

    case 'retrySend': {
      await requireEngine().retrySend(String(args.workerId), String(args.sessionId), String(args.clientMsgId));
      return { ok: true };
    }

    case 'discardSend': {
      const e = requireEngine();
      const workerId = String(args.workerId);
      const sessionId = String(args.sessionId);
      const text = e.discardSend(workerId, sessionId, String(args.clientMsgId));
      e.setDraft(workerId, sessionId, text);
      return { text };
    }

    case 'removeQueued': {
      await requireEngine().removeQueued(String(args.workerId), String(args.sessionId), String(args.id));
      return { ok: true };
    }

    case 'updateQueued': {
      await requireEngine().updateQueued(
        String(args.workerId),
        String(args.sessionId),
        String(args.id),
        (args.patch ?? {}) as { text?: string; delivery?: 'followUp' | 'steer' },
      );
      return { ok: true };
    }

    case 'stopTask': {
      await requireEngine().stopTask(String(args.workerId), String(args.sessionId), String(args.taskId));
      return { ok: true };
    }

    // ---------- Remote Blobs, Files, Directories & Previews ----------
    case 'getBlob': {
      const res = await requireEngine().rpc(String(args.workerId), 'blobs.get', { hash: String(args.hash) });
      return {
        base64: bytesToBase64(res.bytes),
        mediaType: res.mediaType,
        name: res.name ?? null,
      };
    }

    case 'listFiles': {
      const workerId = String(args.workerId);
      const sessionId = String(args.sessionId);
      const path = typeof args.path === 'string' && args.path ? args.path : undefined;
      return requireEngine().rpc(workerId, 'files.list', path ? { sessionId, path } : { sessionId });
    }

    case 'listDirs': {
      const workerId = String(args.workerId);
      const path = typeof args.path === 'string' && args.path ? args.path : undefined;
      const showHidden = Boolean(args.showHidden);
      return requireEngine().rpc(workerId, 'dirs.list', { ...(path ? { path } : {}), showHidden });
    }

    case 'readFile': {
      const workerId = String(args.workerId);
      const sessionId = String(args.sessionId);
      const path = String(args.path);
      const res = await requireEngine().rpc(workerId, 'files.read', { sessionId, path });
      let text: string | null = null;
      const sample = res.bytes.subarray(0, Math.min(res.bytes.byteLength, 4096));
      let hasNull = false;
      for (let i = 0; i < sample.length; i++) {
        if (sample[i] === 0) {
          hasNull = true;
          break;
        }
      }
      if (!hasNull && res.bytes.byteLength <= 2 * 1024 * 1024) {
        try {
          text = new TextDecoder('utf-8', { fatal: false }).decode(res.bytes);
        } catch {
          text = null;
        }
      }
      return {
        base64: bytesToBase64(res.bytes),
        mediaType: res.mediaType,
        name: res.name ?? path.split('/').pop() ?? path,
        size: res.bytes.byteLength,
        text,
      };
    }

    case 'createPreview': {
      const workerId = String(args.workerId);
      const port = Number(args.port);
      const path = typeof args.path === 'string' ? args.path : '/';
      return makeSaasClient().createPreview(workerId, port, path);
    }

    // ---------- Machines ----------
    case 'createInstallCode': {
      const label = typeof args.label === 'string' && args.label.trim() ? args.label.trim() : undefined;
      return requireEngine().createInstallCode(label);
    }

    case 'claimMachine': {
      const label = typeof args.label === 'string' && args.label.trim() ? args.label.trim() : undefined;
      await requireEngine().claim(String(args.workerId), String(args.claimToken), label);
      return { ok: true };
    }

    case 'renameMachine': {
      await requireEngine().renameMachine(String(args.workerId), String(args.label));
      return { ok: true };
    }

    case 'updateMachine': {
      await requireEngine().updateMachine(String(args.workerId));
      return { ok: true };
    }

    case 'removeMachine': {
      await requireEngine().removeMachine(String(args.workerId));
      return { ok: true };
    }

    case 'getWorkerUsage': {
      return requireEngine().getWorkerUsage(String(args.workerId), Boolean(args.refresh));
    }

    case 'getMachineMemory': {
      return requireEngine().rpc(String(args.workerId), 'memory.get', {});
    }

    case 'putMachineMemory': {
      return requireEngine().rpc(String(args.workerId), 'memory.put', {
        scope: (args.scope as MemoryScope | undefined) ?? 'global',
        content: String(args.content ?? ''),
      });
    }

    // ---------- Kanban Board & Projects & Shared Memory ----------
    case 'createCard': {
      return requireEngine().createCard({
        title: String(args.title),
        body: typeof args.body === 'string' ? args.body : undefined,
        projectId: typeof args.projectId === 'string' && args.projectId ? args.projectId : null,
      });
    }

    case 'updateCard': {
      return requireEngine().updateCard(String(args.id), (args.patch ?? {}) as CardPatch);
    }

    case 'deleteCard': {
      await requireEngine().deleteCard(String(args.id));
      return { ok: true };
    }

    case 'createProject': {
      return requireEngine().createProject({
        name: String(args.name),
        description: typeof args.description === 'string' ? args.description : undefined,
        paths: (args.paths as Record<string, string> | undefined) ?? {},
      });
    }

    case 'updateProject': {
      return requireEngine().updateProject(
        String(args.id),
        (args.patch ?? {}) as { name?: string; description?: string; paths?: Record<string, string>; archived?: boolean },
      );
    }

    case 'deleteProject': {
      await requireEngine().deleteProject(String(args.id));
      return { ok: true };
    }

    case 'loadMemory': {
      const scope = (args.scope as MemoryScope) ?? 'global';
      const projectId = scope === 'project' && typeof args.projectId === 'string' ? args.projectId : null;
      return requireEngine().loadMemory(scope, projectId);
    }

    case 'saveMemory': {
      const scope = (args.scope as MemoryScope) ?? 'global';
      const projectId = scope === 'project' && typeof args.projectId === 'string' ? args.projectId : null;
      return requireEngine().saveMemory(scope, projectId, String(args.content ?? ''));
    }

    // ---------- Account Settings, Tokens & Admin ----------
    case 'setE2e': {
      await requireEngine().setE2e(Boolean(args.on));
      return { ok: true };
    }

    case 'setCrossMachineSpawn': {
      await requireEngine().setCrossMachineSpawn(Boolean(args.on));
      return { ok: true };
    }

    case 'setAutoCompact': {
      return requireEngine().setAutoCompact((args.patch ?? {}) as Partial<AutoCompactSettings>);
    }

    case 'listApiTokens': {
      return { tokens: await requireEngine().listApiTokens() };
    }

    case 'createApiToken': {
      return { token: await requireEngine().createApiToken(String(args.label)) };
    }

    case 'deleteApiToken': {
      await requireEngine().deleteApiToken(String(args.id));
      return { ok: true };
    }

    case 'listClients': {
      return makeSaasClient().listClients();
    }

    case 'deleteClient': {
      await makeSaasClient().deleteClient(String(args.clientPub));
      return { ok: true };
    }

    case 'listAllowlist': {
      return { entries: await requireEngine().listAllowlist() };
    }

    case 'putAllowlist': {
      return requireEngine().putAllowlist(String(args.email), (args.role as AllowlistRole) ?? 'member');
    }

    case 'deleteAllowlist': {
      await requireEngine().deleteAllowlist(String(args.email));
      return { ok: true };
    }

    case 'adminRequests': {
      return { requests: await requireEngine().admin.requests() };
    }

    case 'adminApprove': {
      await requireEngine().admin.approve(String(args.email), (args.role as AllowlistRole) ?? 'member');
      return { ok: true };
    }

    case 'adminReject': {
      await requireEngine().admin.reject(String(args.email));
      return { ok: true };
    }

    default:
      throw new Error(`Unknown bridge method: ${method}`);
  }
}

const g = globalThis as unknown as Record<string, unknown>;
g.__jscInvoke = (callId: number, method: string, argsJson: string) => {
  void (async () => {
    try {
      const parsed = argsJson ? (JSON.parse(argsJson) as Record<string, unknown>) : {};
      const result = await dispatchMethod(method, parsed);
      resolveSwiftCall(callId, true, result);
    } catch (err) {
      if (err instanceof SaasError) {
        resolveSwiftCall(callId, false, {
          message: err.message,
          code: err.code,
          status: err.status,
        });
      } else {
        resolveSwiftCall(callId, false, {
          message: err instanceof Error ? err.message : String(err),
          code: 'bridge_error',
        });
      }
    }
  })();
};
