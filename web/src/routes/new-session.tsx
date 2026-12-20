import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { create } from 'zustand';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import {
  sessionKey,
  type AgentRuntime,
  type ApprovalMode,
  type Attachment,
  type Session,
  type ThinkingLevel,
} from '@nopear/protocol';
import {
  clampThinkingForRuntime,
  formatDotTitle,
  isLongText,
  mergeTranscribedText,
  pickInheritedSessionDefaults,
  pickProjectSessionDefaults,
  type GroupSessionSeed,
  type InheritedSessionDefaults,
} from '@nopear/core';
import { engine, useEngine } from '../engine';
import { ModelPicker } from '../components/ModelPicker';
import { AttachmentChips, AttachmentPicker } from '../components/Composer';
import { DirPicker } from '../components/DirPicker';
import { Icon, Spinner } from '../components/Icons';
import { ImageGroup, ViewableImage } from '../components/ImageViewer';
import { PageHeader } from '../components/PageHeader';
import { SelectMenu, type SelectOption } from '../components/SelectMenu';
import { VoiceInputButton, type VoiceInputHandle, type VoicePhase } from '../components/VoiceInputButton';
import { attachmentBytes } from '../lib/compress';
import { formatBytes } from '../lib/format';
import { usePasteAttachments } from '../lib/usePasteAttachments';

const NEW_DRAFT_WORKER_SCOPE = '__new__';
export const WEB_DEFAULT_DRAFT_KEY = '__web_new__';

export interface NewSessionDraftEntry {
  workerId: string;
  projectId: string;
  runtime: AgentRuntime;
  cwd: string;
  model: string;
  thinking: ThinkingLevel;
  approvalMode: ApprovalMode;
  isDot: boolean;
  text: string;
  attachments: Attachment[];
  userModified: boolean;
  status: 'editing' | 'creating' | 'failed';
  submittedText: string;
  submittedAttachments: Attachment[];
  error: string | null;
}

function makeDefaultDraftEntry(
  draftKey: string,
  init?: Partial<InheritedSessionDefaults>,
): NewSessionDraftEntry {
  const persistedText =
    engine.store.getState().drafts[sessionKey(NEW_DRAFT_WORKER_SCOPE, draftKey)] ?? '';
  return {
    workerId: init?.workerId ?? '',
    projectId: init?.projectId ?? '',
    runtime: init?.runtime ?? 'pi',
    cwd: init?.cwd ?? '',
    model: init?.model ?? '',
    thinking: init?.thinking ?? 'high',
    approvalMode: init?.approvalMode ?? 'yolo',
    isDot: false,
    text: persistedText,
    attachments: [],
    userModified: false,
    status: 'editing',
    submittedText: '',
    submittedAttachments: [],
    error: null,
  };
}

interface NewSessionDraftStore {
  entries: Record<string, NewSessionDraftEntry>;
  ensureEntry(
    key: string,
    init?: Partial<InheritedSessionDefaults>,
  ): NewSessionDraftEntry;
  patchEntry(key: string, patch: Partial<NewSessionDraftEntry>): void;
  setText(key: string, text: string): void;
  clearEntry(key: string): void;
  submitDraft(
    key: string,
    finalText: string,
    onSuccess: (workerId: string, sessionId: string) => void,
  ): Promise<void>;
  retryDraft(
    key: string,
    onSuccess: (workerId: string, sessionId: string) => void,
  ): Promise<void>;
  reeditDraft(key: string): void;
}

export function appendClipToWebNewDraft(opts: {
  text?: string;
  attachments?: Attachment[];
}): void {
  const store = useNewSessionDrafts.getState();
  const cur = store.ensureEntry(WEB_DEFAULT_DRAFT_KEY);
  if (opts.text?.trim()) {
    const merged = cur.text.trim() ? `${cur.text.trimEnd()}\n\n${opts.text.trim()}` : opts.text.trim();
    store.setText(WEB_DEFAULT_DRAFT_KEY, merged);
  }
  if (opts.attachments?.length) {
    const latest = useNewSessionDrafts.getState().entries[WEB_DEFAULT_DRAFT_KEY] ?? cur;
    store.patchEntry(WEB_DEFAULT_DRAFT_KEY, {
      attachments: [...latest.attachments, ...opts.attachments],
    });
  }
}

export const useNewSessionDrafts = create<NewSessionDraftStore>((set, get) => ({
  entries: {},

  ensureEntry(key, init) {
    const existing = get().entries[key];
    if (existing) return existing;
    const fresh = makeDefaultDraftEntry(key, init);
    set((st) => ({ entries: { ...st.entries, [key]: fresh } }));
    return fresh;
  },

  patchEntry(key, patch) {
    set((st) => {
      const cur = st.entries[key] ?? makeDefaultDraftEntry(key);
      return { entries: { ...st.entries, [key]: { ...cur, ...patch } } };
    });
  },

  setText(key, text) {
    engine.setDraft(NEW_DRAFT_WORKER_SCOPE, key, text);
    set((st) => {
      const cur = st.entries[key] ?? makeDefaultDraftEntry(key);
      return { entries: { ...st.entries, [key]: { ...cur, text } } };
    });
  },

  clearEntry(key) {
    engine.setDraft(NEW_DRAFT_WORKER_SCOPE, key, '');
    set((st) => {
      if (!(key in st.entries)) return st;
      const next = { ...st.entries };
      delete next[key];
      return { entries: next };
    });
  },

  async submitDraft(key, finalText, onSuccess) {
    const cur = get().entries[key];
    if (!cur || cur.status === 'creating') return;
    if (finalText.trim() === '' && cur.attachments.length === 0) return;

    const workerId = cur.workerId;
    const submittedAttachments = [...cur.attachments];
    // Keep text safely persisted in `engine.drafts` until `createSession` actually succeeds!
    engine.setDraft(NEW_DRAFT_WORKER_SCOPE, key, finalText);

    set((st) => ({
      entries: {
        ...st.entries,
        [key]: {
          ...cur,
          text: '',
          attachments: [],
          status: 'creating',
          submittedText: finalText,
          submittedAttachments,
          error: null,
        },
      },
    }));

    try {
      const args: Parameters<typeof engine.createSession>[1] = {
        text: finalText,
        thinking: cur.thinking,
      };
      if (cur.runtime !== 'pi') {
        args.runtime = cur.runtime;
        args.approvalMode = cur.approvalMode;
      }
      if (cur.cwd.trim()) args.cwd = cur.cwd.trim();
      if (cur.projectId) args.projectId = cur.projectId;
      if (cur.model) args.model = cur.model;
      if (cur.isDot) {
        args.isDot = true;
        const projName = cur.projectId ? engine.store.getState().projects[cur.projectId]?.name : undefined;
        args.title = formatDotTitle(projName ? `${projName} War Room` : 'War Room', true);
      }
      if (submittedAttachments.length) args.attachments = submittedAttachments;

      const created = await engine.createSession(workerId, args);
      if (cur.isDot) {
        void engine.updateSession(workerId, created.id, { isDot: true, pinned: true }).catch(() => {});
      }
      get().clearEntry(key);
      onSuccess(workerId, created.id);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      set((st) => {
        const latest = st.entries[key];
        if (!latest) return st;
        return {
          entries: {
            ...st.entries,
            [key]: {
              ...latest,
              status: 'failed',
              error: msg,
            },
          },
        };
      });
    }
  },

  async retryDraft(key, onSuccess) {
    const cur = get().entries[key];
    if (!cur || cur.status === 'creating') return;
    const finalText = cur.submittedText;
    const submittedAttachments = cur.submittedAttachments;
    if (finalText.trim() === '' && submittedAttachments.length === 0) return;

    set((st) => ({
      entries: {
        ...st.entries,
        [key]: {
          ...cur,
          status: 'creating',
          error: null,
        },
      },
    }));

    try {
      const args: Parameters<typeof engine.createSession>[1] = {
        text: finalText,
        thinking: cur.thinking,
      };
      if (cur.runtime !== 'pi') {
        args.runtime = cur.runtime;
        args.approvalMode = cur.approvalMode;
      }
      if (cur.cwd.trim()) args.cwd = cur.cwd.trim();
      if (cur.projectId) args.projectId = cur.projectId;
      if (cur.model) args.model = cur.model;
      if (cur.isDot) {
        args.isDot = true;
        const projName = cur.projectId ? engine.store.getState().projects[cur.projectId]?.name : undefined;
        args.title = formatDotTitle(projName ? `${projName} War Room` : 'War Room', true);
      }
      if (submittedAttachments.length) args.attachments = submittedAttachments;

      const created = await engine.createSession(cur.workerId, args);
      if (cur.isDot) {
        void engine.updateSession(cur.workerId, created.id, { isDot: true, pinned: true }).catch(() => {});
      }
      get().clearEntry(key);
      onSuccess(cur.workerId, created.id);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      set((st) => {
        const latest = st.entries[key];
        if (!latest) return st;
        return {
          entries: {
            ...st.entries,
            [key]: {
              ...latest,
              status: 'failed',
              error: msg,
            },
          },
        };
      });
    }
  },

  reeditDraft(key) {
    const cur = get().entries[key];
    if (!cur) return;
    const restoredText = cur.text ? `${cur.submittedText}\n${cur.text}` : cur.submittedText;
    const restoredAttachments = [...cur.submittedAttachments, ...cur.attachments];
    engine.setDraft(NEW_DRAFT_WORKER_SCOPE, key, restoredText);
    set((st) => ({
      entries: {
        ...st.entries,
        [key]: {
          ...cur,
          text: restoredText,
          attachments: restoredAttachments,
          status: 'editing',
          submittedText: '',
          submittedAttachments: [],
          error: null,
        },
      },
    }));
  },
}));

export function resetNewSessionDrafts(): void {
  useNewSessionDrafts.setState({ entries: {} });
}

function PendingCreateBubble({
  text,
  attachments,
  status,
  error,
  onRetry,
  onReedit,
}: {
  text: string;
  attachments: Attachment[];
  status: 'creating' | 'failed';
  error: string | null;
  onRetry: () => void;
  onReedit: () => void;
}) {
  const long = isLongText(text);
  const [expanded, setExpanded] = useState(false);
  const collapsed = long && !expanded;

  return (
    <div className="mx-auto flex w-full max-w-[720px] flex-col items-end gap-1 px-3.5 pt-4 md:px-6">
      <div
        data-testid="pending-new-session-bubble"
        className={`max-w-[85%] rounded-2xl bg-bubble px-4 py-2.5 text-[15px] leading-7 ${
          status === 'failed' ? 'ring-1 ring-red-400' : 'opacity-75'
        }`}
      >
        {attachments.length > 0 && (
          <ImageGroup>
            <div className="mb-1.5 flex flex-wrap items-start gap-2">
              {attachments.map((a, i) =>
                a.kind === 'image' ? (
                  <ViewableImage
                    key={i}
                    src={`data:${a.mediaType};base64,${a.dataBase64}`}
                    className="max-h-48 rounded-lg"
                  />
                ) : (
                  <span key={i} className="chip gap-1.5 py-1 text-xs">
                    📄 {a.name} <span className="muted">{formatBytes(attachmentBytes(a))}</span>
                  </span>
                ),
              )}
            </div>
          </ImageGroup>
        )}
        {text && (
          <div
            data-testid="user-text"
            className={`whitespace-pre-wrap break-words ${
              collapsed
                ? 'max-h-[21rem] overflow-hidden [mask-image:linear-gradient(to_bottom,black_75%,transparent)]'
                : ''
            }`}
          >
            {text}
          </div>
        )}
        {long && (
          <button
            type="button"
            className="mt-1 text-[13px] font-medium text-subtle hover:text-ink"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? '收起' : '展开'}
          </button>
        )}
      </div>

      <div className="flex min-h-6 flex-wrap items-center justify-end gap-2 text-[12px]">
        {status === 'creating' && (
          <span className="muted inline-flex items-center gap-1.5">
            <Spinner className="text-accent" />
            发送中…
          </span>
        )}
        {status === 'failed' && (
          <>
            <span className="text-red-500">发送失败{error ? `：${error}` : ''}</span>
            <button type="button" className="underline hover:text-ink" onClick={onRetry}>
              重发
            </button>
            <button type="button" className="underline hover:text-ink" onClick={onReedit}>
              重新编辑
            </button>
          </>
        )}
      </div>
    </div>
  );
}

/** Temporary draft chat view for starting a new session without a modal dialog. */
export function NewSessionPage() {
  const search = useSearch({ strict: false }) as { workerId?: string; projectId?: string };
  return (
    <NewSessionView
      draftKey={WEB_DEFAULT_DRAFT_KEY}
      initialWorkerId={search.workerId}
      initialProjectId={search.projectId}
    />
  );
}

export function NewSessionView({
  draftKey = WEB_DEFAULT_DRAFT_KEY,
  initialWorkerId,
  initialProjectId,
  groupDefaults,
  groupSessions,
  onUpdateGroupDefaults,
  embedded = false,
  onCreated,
}: {
  /** Stable tab ID on DesktopWorkbench (or `'__web_new__'` on Web) so switching tabs never loses typed or in-flight messages! */
  draftKey?: string;
  initialWorkerId?: string;
  initialProjectId?: string;
  /** Last configuration remembered for the active Workspace Group. */
  groupDefaults?: GroupSessionSeed | null;
  /** Live sessions currently open inside the active Workspace Group. */
  groupSessions?: Session[];
  /** Callback to persist any picker tweak or submitted config into the active Workspace Group. */
  onUpdateGroupDefaults?: (patch: Partial<GroupSessionSeed>) => void;
  embedded?: boolean;
  onCreated?: (workerId: string, sessionId: string) => void;
}) {
  const machines = useEngine((s) => s.machines);
  const conn = useEngine((s) => s.machineConn);
  const infos = useEngine((s) => s.workerInfo);
  const projects = useEngine((s) => s.projects);
  const sessions = useEngine((s) => s.sessions);

  const online = useMemo(
    () => Object.values(machines).filter((m) => m.online && conn[m.workerId] !== 'offline'),
    [machines, conn],
  );
  const onlineWorkerIds = useMemo(() => online.map((m) => m.workerId), [online]);
  const allSessions = useMemo(
    () => Object.values(sessions).flatMap((m) => Object.values(m)),
    [sessions],
  );
  const { activeProjects, archivedProjects } = useMemo(() => {
    const sorted = Object.values(projects).sort((a, b) => a.name.localeCompare(b.name));
    return {
      activeProjects: sorted.filter((p) => !p.archived),
      archivedProjects: sorted.filter((p) => p.archived),
    };
  }, [projects]);

  const projectPath = (w: string, pid: string) => (pid && projects[pid]?.paths[w]) || '';

  const inherited = useMemo(
    () =>
      pickInheritedSessionDefaults({
        prefill:
          initialWorkerId !== undefined || initialProjectId !== undefined
            ? {
                ...(initialWorkerId !== undefined ? { workerId: initialWorkerId } : {}),
                ...(initialProjectId !== undefined ? { projectId: initialProjectId } : {}),
              }
            : undefined,
        groupSeed: groupDefaults,
        groupSessions,
        allSessions,
        onlineWorkerIds,
        workerInfos: infos,
        projects,
      }),
    [
      initialWorkerId,
      initialProjectId,
      groupDefaults,
      groupSessions,
      allSessions,
      onlineWorkerIds,
      infos,
      projects,
    ],
  );

  const storedEntry = useNewSessionDrafts((s) => s.entries[draftKey]);
  const patchEntry = useNewSessionDrafts((s) => s.patchEntry);
  const setTextInStore = useNewSessionDrafts((s) => s.setText);
  const submitDraftInStore = useNewSessionDrafts((s) => s.submitDraft);
  const retryDraftInStore = useNewSessionDrafts((s) => s.retryDraft);
  const reeditDraftInStore = useNewSessionDrafts((s) => s.reeditDraft);

  useEffect(() => {
    useNewSessionDrafts.getState().ensureEntry(draftKey, inherited);
  }, [draftKey]);

  const entry: NewSessionDraftEntry = storedEntry ?? makeDefaultDraftEntry(draftKey, inherited);

  const {
    workerId,
    projectId,
    runtime,
    cwd,
    model,
    thinking,
    approvalMode,
    text,
    attachments,
    userModified,
    status,
    submittedText,
    submittedAttachments,
    error: err,
  } = entry;

  const busy = status === 'creating';
  const hasPendingSubmission = status === 'creating' || status === 'failed';
  const info = infos[workerId];
  const runtimes = info?.runtimes;

  const [browsingDir, setBrowsingDir] = useState(false);
  const [localErr, setLocalErr] = useState<string | null>(null);
  const ta = useRef<HTMLTextAreaElement>(null);
  const navigate = useNavigate();

  const onCreatedRef = useRef(onCreated);
  onCreatedRef.current = onCreated;
  const onUpdateGroupDefaultsRef = useRef(onUpdateGroupDefaults);
  onUpdateGroupDefaultsRef.current = onUpdateGroupDefaults;

  const commitUserConfig = (patch: Partial<NewSessionDraftEntry>) => {
    const merged = {
      workerId: patch.workerId ?? workerId,
      projectId: patch.projectId ?? projectId,
      cwd: patch.cwd ?? cwd,
      runtime: patch.runtime ?? runtime,
      model: patch.model ?? model,
      thinking: patch.thinking ?? thinking,
      approvalMode: patch.approvalMode ?? approvalMode,
    };
    patchEntry(draftKey, { ...patch, userModified: true });
    onUpdateGroupDefaultsRef.current?.(merged);
  };

  const handleSessionCreated = (createdWorkerId: string, createdSessionId: string) => {
    if (onCreatedRef.current) {
      onCreatedRef.current(createdWorkerId, createdSessionId);
    } else {
      void navigate({
        to: '/s/$workerId/$sessionId',
        params: { workerId: createdWorkerId, sessionId: createdSessionId },
        replace: true,
      });
    }
  };

  const attach = usePasteAttachments({
    current: attachments,
    onAdd: (added) => patchEntry(draftKey, { attachments: [...attachments, ...added] }),
    onError: setLocalErr,
  });

  // Sync URL search params / prefill when user clicks "+" on a project in sidebar
  const prevInitialRef = useRef(`${initialWorkerId ?? ''}::${initialProjectId ?? ''}`);
  useEffect(() => {
    const sig = `${initialWorkerId ?? ''}::${initialProjectId ?? ''}`;
    const changed = prevInitialRef.current !== sig;
    prevInitialRef.current = sig;
    if (!changed || status !== 'editing') return;
    if (initialProjectId !== undefined || initialWorkerId !== undefined) {
      patchEntry(draftKey, {
        workerId: inherited.workerId,
        projectId: inherited.projectId,
        cwd: inherited.cwd,
        runtime: inherited.runtime,
        model: inherited.model,
        thinking: inherited.thinking,
        approvalMode: inherited.approvalMode,
        userModified: false,
      });
    }
  }, [initialProjectId, initialWorkerId, draftKey, status, inherited, patchEntry]);

  // Keep clean, untouched new-tab drafts automatically synced with the Group's inherited config
  // (including when `machines` / `workerInfo` / `sessions` finish hydrating right after launch!).
  useEffect(() => {
    if (userModified || status !== 'editing') return;
    if (
      workerId !== inherited.workerId ||
      projectId !== inherited.projectId ||
      cwd !== inherited.cwd ||
      runtime !== inherited.runtime ||
      model !== inherited.model ||
      thinking !== inherited.thinking ||
      approvalMode !== inherited.approvalMode
    ) {
      patchEntry(draftKey, {
        workerId: inherited.workerId,
        projectId: inherited.projectId,
        cwd: inherited.cwd,
        runtime: inherited.runtime,
        model: inherited.model,
        thinking: inherited.thinking,
        approvalMode: inherited.approvalMode,
      });
    }
  }, [
    userModified,
    status,
    draftKey,
    workerId,
    projectId,
    cwd,
    runtime,
    model,
    thinking,
    approvalMode,
    inherited,
    patchEntry,
  ]);

  const selectedOnline = online.some((m) => m.workerId === workerId);
  useEffect(() => {
    if (!selectedOnline && online[0] && status === 'editing') {
      patchEntry(draftKey, { workerId: online[0].workerId });
    }
  }, [online, selectedOnline, status, draftKey, patchEntry]);

  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    const syncHeight = () => {
      if (!text) {
        el.style.height = '';
        el.style.overflowY = 'hidden';
        return;
      }
      if (el.clientWidth <= 0) return;
      el.style.height = 'auto';
      const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
      const max = Math.max(140, Math.round(vh * 0.38));
      const next = Math.min(el.scrollHeight, max);
      el.style.height = `${next}px`;
      el.style.overflowY = el.scrollHeight > max ? 'auto' : 'hidden';
    };
    syncHeight();
    if (!text) return;
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncHeight) : null;
    ro?.observe(el);
    window.addEventListener('resize', syncHeight);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', syncHeight);
    };
  }, [text]);

  const switchWorker = (nextW: string) => {
    const nextInfo = infos[nextW];
    const nextCwd = projectPath(nextW, projectId) || nextInfo?.defaultCwd || '';
    const rtOk = nextInfo?.runtimes?.find((r) => r.id === runtime && r.available);
    if (rtOk) {
      const modelOk = Boolean(model) && (rtOk.models.length === 0 || rtOk.models.some((m) => m.id === model));
      commitUserConfig({
        workerId: nextW,
        cwd: nextCwd,
        model: modelOk ? model : rtOk.defaultModel || nextInfo?.defaultModel || '',
      });
      return;
    }
    const firstAvail =
      nextInfo?.runtimes?.find((r) => r.available && r.id !== 'pi') ??
      nextInfo?.runtimes?.find((r) => r.available);
    const nextRt: AgentRuntime = firstAvail?.id ?? 'pi';
    commitUserConfig({
      workerId: nextW,
      cwd: nextCwd,
      runtime: nextRt,
      model: firstAvail ? firstAvail.defaultModel : nextInfo?.defaultModel || '',
      thinking: clampThinkingForRuntime(nextRt, thinking),
    });
  };

  const switchProject = (nextPid: string) => {
    const nextCwd = projectPath(workerId, nextPid) || info?.defaultCwd || cwd;
    const projDefaults = nextPid
      ? pickProjectSessionDefaults(allSessions, nextPid, {
          workerId,
          runtimes: info?.runtimes,
          defaultModel: info?.defaultModel,
          defaultThinking: info?.defaultThinking,
        })
      : null;
    if (projDefaults) {
      commitUserConfig({
        projectId: nextPid,
        cwd: nextCwd,
        runtime: projDefaults.runtime,
        model: projDefaults.model,
        thinking: projDefaults.thinking,
        ...(projDefaults.approvalMode ? { approvalMode: projDefaults.approvalMode } : {}),
      });
      return;
    }
    if (nextPid && info) {
      const firstAvail =
        info.runtimes?.find((r) => r.available && r.id !== 'pi') ??
        info.runtimes?.find((r) => r.available);
      const nextRt: AgentRuntime = firstAvail?.id ?? 'pi';
      commitUserConfig({
        projectId: nextPid,
        cwd: nextCwd,
        runtime: nextRt,
        model: firstAvail ? firstAvail.defaultModel : info.defaultModel,
        thinking: clampThinkingForRuntime(nextRt, info.defaultThinking),
      });
      return;
    }
    commitUserConfig({
      projectId: nextPid,
      ...(projectPath(workerId, nextPid) ? { cwd: projectPath(workerId, nextPid) } : {}),
    });
  };

  const switchRuntime = (next: AgentRuntime) => {
    const rt = runtimes?.find((r) => r.id === next);
    commitUserConfig({
      runtime: next,
      ...(rt ? { model: rt.defaultModel } : {}),
      thinking: clampThinkingForRuntime(next, thinking),
    });
  };

  const [voicePhase, setVoicePhase] = useState<VoicePhase>('idle');
  const voiceRef = useRef<VoiceInputHandle>(null);

  const isVoiceRecording = voicePhase === 'recording';
  const isVoiceTranscribing = voicePhase === 'transcribing';
  const canSend =
    !busy &&
    status !== 'failed' &&
    !isVoiceTranscribing &&
    selectedOnline &&
    (isVoiceRecording || text.trim() !== '' || attachments.length > 0);

  const submitWithText = async (finalText: string) => {
    if (busy || !selectedOnline) return;
    if (finalText.trim() === '' && attachments.length === 0) return;
    setLocalErr(null);
    onUpdateGroupDefaultsRef.current?.({
      workerId,
      projectId,
      cwd,
      runtime,
      model,
      thinking,
      approvalMode,
    });
    await submitDraftInStore(draftKey, finalText, handleSessionCreated);
  };

  const submit = async () => {
    if (!canSend) return;
    if (isVoiceRecording && voiceRef.current) {
      await voiceRef.current.finishAndSend();
      return;
    }
    await submitWithText(text);
  };

  return (
    <div className="flex h-full w-full min-w-0 flex-1 flex-col">
      {!embedded && <PageHeader title="新会话" />}

      {hasPendingSubmission ? (
        <div className="min-h-0 flex-1 overflow-y-auto pb-4">
          <PendingCreateBubble
            text={submittedText}
            attachments={submittedAttachments}
            status={status === 'failed' ? 'failed' : 'creating'}
            error={err}
            onRetry={() => void retryDraftInStore(draftKey, handleSessionCreated)}
            onReedit={() => reeditDraftInStore(draftKey)}
          />
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 text-center">
          {online.length === 0 ? (
            <div className="max-w-sm space-y-2">
              <div className="text-sm font-medium">没有在线的机器</div>
              <p className="muted text-xs">先在「机器」页认领一台并让它的 worker 在线。</p>
              <Link to="/machines" className="btn-primary mt-2 inline-flex">
                去认领机器
              </Link>
            </div>
          ) : (
            <div className="max-w-md space-y-1.5">
              <div className="text-[16px] font-medium text-ink/90">开始一段新对话</div>
              <p className="muted text-xs">
                在下方选好执行机器、目录和 Agent 引擎，直接发送即可开始。
              </p>
            </div>
          )}
        </div>
      )}

      {(online.length > 0 || hasPendingSubmission) && (
        <div className="px-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))] pt-1 md:px-4 md:pb-4">
          <div
            data-testid="attach-drop"
            data-dragging={attach.dragging}
            {...attach.dropProps}
            className={`mx-auto max-w-[720px] rounded-2xl border border-line bg-elev shadow-[0_2px_12px_rgba(31,30,29,0.05)] transition-colors focus-within:border-line-strong ${
              attach.dragging ? 'ring-2 ring-accent/40' : ''
            }`}
          >
            {/* Top metadata bar: pick machine, project, and working directory */}
            <div className="flex flex-wrap items-center gap-1.5 rounded-t-2xl border-b border-line/60 bg-hover/40 px-3 py-1.5 text-[12px] text-subtle">
              <SelectMenu
                variant="ghost"
                className="h-6 text-[12px] text-ink/85"
                leadingDot="online"
                aria-label="机器"
                title="选择执行机器"
                value={workerId}
                options={online.map(
                  (m): SelectOption => ({
                    value: m.workerId,
                    label: m.label || m.workerId,
                    dot: 'online',
                  }),
                )}
                onChange={(nextW) => switchWorker(nextW)}
              />

              <span className="text-faint">·</span>

              <SelectMenu
                variant="ghost"
                className="h-6 text-[12px] text-ink/80"
                aria-label="项目"
                title="项目分组"
                value={projectId}
                options={[
                  { value: '', label: '未分类' },
                  ...(projectId && !projects[projectId]
                    ? [{ value: projectId, label: projectId }]
                    : []),
                  ...activeProjects.map((p): SelectOption => ({ value: p.id, label: p.name })),
                  ...archivedProjects.map(
                    (p): SelectOption => ({ value: p.id, label: p.name, group: '已归档' }),
                  ),
                ]}
                onChange={(pid) => switchProject(pid)}
              />

              <button
                type="button"
                aria-pressed={Boolean(entry.isDot)}
                title="设为常驻 War Room (Dot)：负责全局调度、记待办、读写 Verno 记忆与派生后台子任务"
                onClick={() => patchEntry(draftKey, { isDot: !entry.isDot })}
                className={`inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11.5px] font-medium transition-colors ${
                  entry.isDot
                    ? 'bg-accent/15 text-accent ring-1 ring-accent/30'
                    : 'text-subtle hover:bg-hover hover:text-ink'
                }`}
              >
                <Icon name="target" size={12} />
                <span>War Room</span>
              </button>

              <span className="hidden text-faint sm:inline">·</span>

              <div className="flex min-w-0 basis-full items-center gap-1 sm:basis-auto sm:flex-1">
                <input
                  className="min-w-0 flex-1 bg-transparent font-mono text-[12px] md:text-[11.5px] text-subtle outline-none placeholder:text-faint hover:text-ink focus:text-ink"
                  aria-label="工作目录"
                  title="工作目录（可手输或点击右侧浏览）"
                  value={cwd}
                  placeholder={info?.defaultCwd || '/'}
                  onChange={(e) => commitUserConfig({ cwd: e.target.value })}
                />
                <button
                  type="button"
                  className="grid h-7 w-7 md:h-6 md:w-6 shrink-0 place-items-center rounded-md text-faint hover:bg-hover hover:text-ink"
                  title="浏览目录"
                  aria-label="浏览目录"
                  onClick={() => setBrowsingDir(true)}
                >
                  <Icon name="folder" size={13} />
                </button>
              </div>
            </div>

            {attachments.length > 0 && (
              <div className="px-3 pt-3">
                <AttachmentChips
                  items={attachments}
                  onRemove={(i) =>
                    patchEntry(draftKey, {
                      attachments: attachments.filter((_, j) => j !== i),
                    })
                  }
                />
              </div>
            )}

            <textarea
              ref={ta}
              rows={1}
              autoFocus={!hasPendingSubmission}
              disabled={busy || status === 'failed'}
              value={text}
              onChange={(e) => setTextInStore(draftKey, e.target.value)}
              onPaste={attach.onPaste}
              placeholder={
                busy
                  ? '正在创建会话并发送首条消息…'
                  : status === 'failed'
                    ? '上一条消息发送未完成，可在上方点击「重发」或「重新编辑」'
                    : '发一条消息开始…（Enter 发送，Shift+Enter 换行；可直接粘贴或拖入图片/文件）'
              }
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void submit();
                }
              }}
              className="block max-h-[36dvh] md:max-h-[40vh] min-h-[48px] w-full resize-none bg-transparent px-3.5 pt-3 md:px-4 md:pt-3.5 text-[16px] md:text-[15px] leading-relaxed outline-none placeholder:text-faint disabled:opacity-50"
            />

            {localErr && <p className="px-4 pt-1 text-xs text-red-600">{localErr}</p>}

            <div className="flex items-end justify-between gap-2 px-2 pb-2 pt-2 md:px-2.5 md:pb-2.5">
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
                <AttachmentPicker compact busy={attach.busy} onFiles={attach.addFiles} />
                <VoiceInputButton
                  ref={voiceRef}
                  workerId={workerId}
                  disabled={busy || status === 'failed'}
                  onPhaseChange={setVoicePhase}
                  onError={(e) => setLocalErr(e.message)}
                  onTranscript={(spoken) => {
                    const el = ta.current;
                    const selStart = el?.selectionStart ?? undefined;
                    const selEnd = el?.selectionEnd ?? undefined;
                    const curText = useNewSessionDrafts.getState().entries[draftKey]?.text ?? '';
                    const merged = mergeTranscribedText(curText, spoken, selStart, selEnd);
                    setTextInStore(draftKey, merged.text);
                    requestAnimationFrame(() => {
                      if (ta.current) {
                        ta.current.focus();
                        ta.current.setSelectionRange(merged.cursor, merged.cursor);
                      }
                    });
                  }}
                  onSendTranscript={(spoken) => {
                    const el = ta.current;
                    const curText = useNewSessionDrafts.getState().entries[draftKey]?.text ?? '';
                    const merged = mergeTranscribedText(
                      curText,
                      spoken,
                      el?.selectionStart ?? undefined,
                      el?.selectionEnd ?? undefined,
                    );
                    setTextInStore(draftKey, merged.text);
                    return submitWithText(merged.text);
                  }}
                />
                {runtimes && runtimes.length > 0 && (
                  <SelectMenu
                    variant="ghost"
                    aria-label="引擎"
                    title="Agent 引擎"
                    searchable={false}
                    value={runtime}
                    options={runtimes.map(
                      (r): SelectOption => ({
                        value: r.id,
                        label: `${r.name}${r.available ? '' : '（未安装）'}`,
                        disabled: !r.available,
                      }),
                    )}
                    onChange={(next) => switchRuntime(next as AgentRuntime)}
                  />
                )}
                <ModelPicker
                  compact
                  workerId={workerId}
                  runtime={runtime}
                  model={model}
                  thinking={thinking}
                  approvalMode={approvalMode}
                  onApprovalChange={(m) => commitUserConfig({ approvalMode: m })}
                  onChange={(v) =>
                    commitUserConfig({
                      model: v.model,
                      thinking: v.thinking,
                    })
                  }
                />
              </div>

              <button
                type="button"
                className="grid h-9 w-9 md:h-8 md:w-8 shrink-0 place-items-center rounded-full bg-accent text-white transition-opacity hover:opacity-90 disabled:opacity-30"
                disabled={!canSend}
                title={isVoiceRecording ? '结束录音并直接开始对话' : '发送'}
                aria-label="发送"
                onClick={() => void submit()}
              >
                {busy || isVoiceTranscribing ? (
                  <Spinner className="text-white" />
                ) : (
                  <Icon name="arrowRight" size={16} />
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {browsingDir && workerId && (
        <DirPicker
          workerId={workerId}
          initialPath={cwd || info?.defaultCwd || ''}
          onSelect={(p) => {
            commitUserConfig({ cwd: p });
            setBrowsingDir(false);
          }}
          onClose={() => setBrowsingDir(false)}
        />
      )}
    </div>
  );
}
