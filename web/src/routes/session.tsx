import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { activeTaskCount, buildSessionUrl, emptyTimeline, isDesignOpenTrigger, type GroupSessionSeed } from '@nopear/core';
import { sessionKey, type ListeningPort, type PreviewEntry, type Session } from '@nopear/protocol';
import { engine, saasClient, useEngine } from '../engine';
import { MessageList } from '../components/MessageList';
import { FilePreviewProvider } from '../components/FilePreviewModal';
import { BtwPanel } from '../components/BtwPanel';
import { Composer } from '../components/Composer';
import { AskCard } from '../components/AskCard';
import { SidePanel, type SidePanelTab } from '../components/SidePanel';
import { RightDockPane, type RightDockItem } from '../components/RightDockPane';
import { emitDesignCanvasUpdated, OPEN_DESIGN_CANVAS_EVENT } from '../components/DesignPane';
import { ModelPicker } from '../components/ModelPicker';
import { StatusDot } from '../components/SessionList';
import { writeClipboard } from '../components/CopyButton';
import { useOpenLinkedSession } from '../components/LinkedSessionCard';
import { Icon, type IconName } from '../components/Icons';
import { Popover } from '../components/Popover';
import { SelectMenu, type SelectOption } from '../components/SelectMenu';
import { MobileMenuButton } from '../components/Drawer';
import { fileViewerTargetKey, type FileViewerTarget } from '../lib/fileViewer';
import { useIsCompact } from '../lib/useMediaQuery';
import { registerInlinePreviewHandler } from '../lib/preview';
import { clearActiveSession, setActiveSession } from '../lib/notifications';
import { useWorkbench } from '../workbench/splitTree';
import { reportError } from './root';

const EMPTY = emptyTimeline();

/** Project tag picker styled as a chip (sessions.update projectId; '' clears the tag). */
function ProjectTag({
  workerId,
  sessionId,
  projectId,
  onProjectChange,
}: {
  workerId: string;
  sessionId: string;
  projectId: string | null;
  onProjectChange?: (projectId: string) => void;
}) {
  const projects = useEngine((s) => s.projects);
  const list = useMemo(() => Object.values(projects).sort((a, b) => a.name.localeCompare(b.name)), [projects]);
  const stale = projectId !== null && !projects[projectId];
  const options = useMemo<SelectOption[]>(() => [
    { value: '', label: '无项目' },
    ...(stale && projectId ? [{ value: projectId, label: projectId }] : []),
    ...list.map((p) => ({ value: p.id, label: p.name })),
  ], [list, stale, projectId]);
  return (
    <SelectMenu
      variant="chip"
      leadingIcon="folder"
      title="项目标签"
      aria-label="项目标签"
      value={projectId ?? ''}
      options={options}
      onChange={(next) => {
        onProjectChange?.(next);
        engine.updateSession(workerId, sessionId, { projectId: next || null }).catch(reportError);
      }}
    />
  );
}

function MenuItem({ icon, label, onClick, title }: { icon: IconName; label: string; onClick: () => void; title?: string }) {
  return (
    <button role="menuitem" className="flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-[13px] hover:bg-hover" title={title} onClick={onClick}>
      <Icon name={icon} size={15} className="text-subtle" />{label}
    </button>
  );
}

/** 「更多」: copy session link / pin / star / archive / fork / machine memory, plus the working directory. */
export function SessionMoreMenu({
  session,
  workerId,
  sessionId,
  onFork,
}: {
  session: Session | undefined;
  workerId: string;
  sessionId?: string;
  onFork: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const resolvedSessionId = sessionId ?? session?.id;
  const update = (patch: { pinned?: boolean; starred?: boolean; archived?: boolean }) => {
    setOpen(false);
    if (session) engine.updateSession(workerId, session.id, patch).catch(reportError);
  };
  const copyLink = () => {
    if (!resolvedSessionId) return;
    const url = buildSessionUrl({
      saasUrl: engine.store.getState().saasUrl,
      windowOrigin: typeof window !== 'undefined' ? window.location.origin : undefined,
      workerId,
      sessionId: resolvedSessionId,
    });
    void writeClipboard(url).then((ok) => {
      if (!ok) return;
      setCopiedLink(true);
      setTimeout(() => {
        setCopiedLink(false);
        setOpen(false);
      }, 650);
    });
  };
  return (
    <Popover open={open} onClose={() => { setOpen(false); setCopiedLink(false); }} className="right-0 w-56"
      trigger={
        <button className={`btn-icon ${open ? 'bg-active text-ink' : ''}`} title="更多" aria-label="更多" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
          <Icon name="more" size={18} />
        </button>
      }>
      <div role="menu">
        {session?.cwd && <div className="truncate px-2 pb-1.5 pt-0.5 font-mono text-[11px] text-faint" title={session.cwd}>{session.cwd}</div>}
        {resolvedSessionId && (
          <MenuItem
            icon={copiedLink ? 'check' : 'copy'}
            label={copiedLink ? '已复制对话链接' : '复制对话链接'}
            title="复制此会话的网页/调试链接"
            onClick={copyLink}
          />
        )}
        {session && (
          <>
            <MenuItem icon="pin" label={session.pinned ? '取消置顶' : '置顶'} onClick={() => update({ pinned: !session.pinned })} />
            <MenuItem icon="star" label={session.starred ? '取消星标' : '星标'} onClick={() => update({ starred: !session.starred })} />
            <MenuItem icon={session.archived ? 'unarchive' : 'archive'} label={session.archived ? '取消归档' : '归档'} onClick={() => update({ archived: !session.archived })} />
          </>
        )}
        <MenuItem icon="fork" label="分叉" title="从当前末尾分叉出新会话" onClick={() => { setOpen(false); onFork(); }} />
        {resolvedSessionId && (
          <Link
            role="menuitem"
            to="/routines"
            search={{ fromWorker: workerId, fromSession: resolvedSessionId }}
            onClick={() => setOpen(false)}
            title="以此会话为主线创建每日/定时例行任务（自动派生每日迭代子卡）"
            className="flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-[13px] hover:bg-hover"
          >
            <Icon name="clock" size={15} className="text-subtle" />设为例行任务…
          </Link>
        )}
        <Link role="menuitem" to="/memory/$workerId" params={{ workerId }} title="编辑这台机器的 AGENTS.md 记忆"
          className="flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-[13px] hover:bg-hover">
          <Icon name="book" size={15} className="text-subtle" />机器记忆
        </Link>
      </div>
    </Popover>
  );
}

export function SessionPage() {
  const { workerId, sessionId } = useParams({ strict: false }) as { workerId: string; sessionId: string };
  // Key the whole subtree by session so local UI state (attachments, steer, rename, file path…) never leaks across sessions.
  return <SessionView key={sessionKey(workerId, sessionId)} workerId={workerId} sessionId={sessionId} />;
}

export function SessionView({
  workerId,
  sessionId,
  embedded = false,
  dimComposer = false,
  externalPanel,
  onExternalPanelChange,
  onOpenForked,
  onConfigTouch,
}: {
  workerId: string;
  sessionId: string;
  /** When embedded inside a DesktopWorkbench split-pane tab, the 33px group tab bar owns the header controls. */
  embedded?: boolean;
  /** When true (unfocused split pane in multi-pane mode), floats & fades the composer to ~9% opacity so messages fill the full pane unobstructed. */
  dimComposer?: boolean;
  externalPanel?: SidePanelTab | null;
  onExternalPanelChange?: (next: SidePanelTab | null) => void;
  onOpenForked?: (workerId: string, newSessionId: string) => void;
  onConfigTouch?: (patch: Partial<GroupSessionSeed>) => void;
}) {
  const key = sessionKey(workerId, sessionId);
  const timeline = useEngine((s) => s.timelines[key]) ?? EMPTY;
  const listed = useEngine((s) => s.sessions[workerId]?.[sessionId]);
  const machine = useEngine((s) => s.machines[workerId]);
  const conn = useEngine((s) => s.machineConn[workerId]);
  const session = timeline.session ?? listed;
  const openLinked = useOpenLinkedSession();
  const parentWorkerId = session?.parentWorkerId ?? workerId;
  const parentSessionId = session?.parentSessionId;
  const parentLive = useEngine((s) =>
    parentSessionId ? s.sessions[parentWorkerId]?.[parentSessionId] : undefined,
  );
  const parentIndexed = useEngine((s) =>
    parentSessionId ? s.sessionIndex[sessionKey(parentWorkerId, parentSessionId)] : undefined,
  );
  const parentLabel = parentSessionId
    ? parentLive?.linkName
      ? `#${parentLive.linkName}`
      : parentIndexed?.linkName
        ? `#${parentIndexed.linkName}`
        : (parentLive?.title || parentIndexed?.title || '父会话').slice(0, 20)
    : null;
  const navigate = useNavigate();
  const isCompact = useIsCompact();
  const [internalPanel, setInternalPanel] = useState<SidePanelTab | null>(null);
  const panel = externalPanel !== undefined ? externalPanel : internalPanel;
  const setPanel = onExternalPanelChange ?? setInternalPanel;
  const [renaming, setRenaming] = useState<string | null>(null);
  const [pendingTitle, setPendingTitle] = useState<string | null>(null);
  const renameSkipBlurRef = useRef(false);
  const [previews, setPreviews] = useState<PreviewEntry[]>([]);
  const [listeningPorts, setListeningPorts] = useState<ListeningPort[]>([]);
  const [dockItems, setDockItems] = useState<RightDockItem[]>([]);
  const [activeDockId, setActiveDockId] = useState<string>('');
  const dockItemsRef = useRef<RightDockItem[]>([]);
  dockItemsRef.current = dockItems;
  const dockRef = useRef<HTMLDivElement>(null);
  const promptsRef = useRef<HTMLDivElement>(null);
  const composerWrapRef = useRef<HTMLDivElement>(null);
  const composerTaRef = useRef<HTMLTextAreaElement>(null);
  const [dockHeight, setDockHeight] = useState(160);
  const [promptsHeight, setPromptsHeight] = useState(0);

  const openDockFile = useCallback((target: FileViewerTarget) => {
    const key = fileViewerTargetKey(target);
    const itemId = `file:${key}`;
    setDockItems((prev) => {
      const idx = prev.findIndex(
        (i) => i.kind === 'file' && fileViewerTargetKey(i.target) === key,
      );
      if (idx >= 0) {
        const copy = [...prev];
        copy[idx] = { ...copy[idx]!, kind: 'file', target };
        return copy;
      }
      return [...prev, { id: itemId, kind: 'file', target }];
    });
    setActiveDockId(itemId);
  }, []);

  const openSessionDesignCanvas = useCallback((preserveFocus = false) => {
    if (embedded) {
      useWorkbench.getState().openDesignCanvas({ workerId, sessionId }, { preserveFocus });
      return;
    }
    const itemId = `design:${workerId}/${sessionId}`;
    setDockItems((prev) => {
      const idx = prev.findIndex((i) => i.id === itemId);
      const item: RightDockItem = {
        id: itemId,
        kind: 'design',
        target: { workerId, sessionId },
        title: session?.title,
      };
      if (idx >= 0) {
        const copy = [...prev];
        copy[idx] = item;
        return copy;
      }
      return [...prev, item];
    });
    setActiveDockId(itemId);
    setPanel(null);
  }, [embedded, workerId, sessionId, session?.title, setPanel]);

  useEffect(() => {
    const onOpenReq = (ev: Event) => {
      const detail = (ev as CustomEvent<{ workerId?: string; sessionId?: string }>).detail;
      if (detail?.workerId === workerId && detail?.sessionId === sessionId) {
        openSessionDesignCanvas(false);
      }
    };
    window.addEventListener(OPEN_DESIGN_CANVAS_EVENT, onOpenReq);
    return () => window.removeEventListener(OPEN_DESIGN_CANVAS_EVENT, onOpenReq);
  }, [workerId, sessionId, openSessionDesignCanvas]);

  const designActivity = useMemo(() => {
    const callIds = new Set<string>();
    let resultCount = 0;
    for (const msg of timeline.messages) {
      for (const b of msg.blocks) {
        if (b.type === 'tool_call' && isDesignOpenTrigger(b.name, b.input)) {
          callIds.add(b.id);
        } else if (b.type === 'tool_result' && callIds.has(b.toolCallId) && !b.isError) {
          resultCount += 1;
        }
      }
    }
    return { callCount: callIds.size, resultCount };
  }, [timeline.messages]);

  const designSeenRef = useRef<{ initialized: boolean; callCount: number; resultCount: number }>({
    initialized: false,
    callCount: 0,
    resultCount: 0,
  });
  useEffect(() => {
    if (!designSeenRef.current.initialized) {
      if (!timeline.session && timeline.messages.length === 0) return;
      designSeenRef.current = {
        initialized: true,
        callCount: designActivity.callCount,
        resultCount: designActivity.resultCount,
      };
      return;
    }
    const prev = designSeenRef.current;
    if (designActivity.callCount > prev.callCount || designActivity.resultCount > prev.resultCount) {
      designSeenRef.current = {
        initialized: true,
        callCount: designActivity.callCount,
        resultCount: designActivity.resultCount,
      };
      openSessionDesignCanvas(true);
      emitDesignCanvasUpdated(workerId, sessionId);
    }
  }, [timeline.session, timeline.messages.length, designActivity, openSessionDesignCanvas, workerId, sessionId]);

  const closeDockItem = useCallback((id: string) => {
    setDockItems((prev) => {
      const idx = prev.findIndex((i) => i.id === id);
      if (idx < 0) return prev;
      const next = prev.filter((i) => i.id !== id);
      setActiveDockId((curActive) => {
        if (curActive !== id) return curActive;
        return next[Math.min(idx, next.length - 1)]?.id ?? '';
      });
      return next;
    });
  }, []);

  useEffect(() => {
    if (embedded || isCompact) return;
    return registerInlinePreviewHandler(
      (target) => {
        const itemId =
          target.kind === 'browser'
            ? `preview:browser:${target.workerId}`
            : `preview:port:${target.workerId}:${target.port}`;
        setDockItems((prev) => {
          const idx = prev.findIndex((i) => i.id === itemId);
          if (idx >= 0) {
            if (target.auto) return prev;
            const copy = [...prev];
            copy[idx] = { id: itemId, kind: 'preview', target };
            return copy;
          }
          return [...prev, { id: itemId, kind: 'preview', target }];
        });
        setActiveDockId(itemId);
        setPanel(null);
      },
      (wid) => dockItemsRef.current.some((i) => i.id === `preview:browser:${wid}`),
    );
  }, [embedded, isCompact, setPanel]);

  useEffect(() => {
    if (!embedded || typeof ResizeObserver === 'undefined') return;
    const dockEl = dockRef.current;
    const promptsEl = promptsRef.current;
    const ro = new ResizeObserver(() => {
      if (dockEl) setDockHeight(Math.ceil(dockEl.getBoundingClientRect().height));
      if (promptsEl) setPromptsHeight(Math.ceil(promptsEl.getBoundingClientRect().height));
    });
    if (dockEl) {
      setDockHeight(Math.ceil(dockEl.getBoundingClientRect().height) || 160);
      ro.observe(dockEl);
    }
    if (promptsEl) {
      setPromptsHeight(Math.ceil(promptsEl.getBoundingClientRect().height));
      ro.observe(promptsEl);
    }
    return () => ro.disconnect();
  }, [embedded, timeline.prompts.length, timeline.btw?.length]);

  useEffect(() => {
    engine.openSession(workerId, sessionId);
    setActiveSession(workerId, sessionId);
    return () => {
      clearActiveSession(workerId, sessionId);
      engine.closeSession(workerId, sessionId);
    };
  }, [workerId, sessionId]);
  useEffect(() => {
    if (!embedded && !isCompact && (session?.taskCount ?? 0) > 0 && panel === null) setPanel('tasks');
  }, [session?.taskCount, isCompact, embedded, panel, setPanel]);

  const offline = !machine?.online || conn === 'offline';
  const running = session?.status === 'running';
  const onPreviewsChange = useCallback((p: PreviewEntry[], l: ListeningPort[]) => {
    setPreviews(p);
    setListeningPorts(l);
  }, []);
  useEffect(() => {
    if (offline) return;
    let cancelled = false;
    const load = () => {
      void saasClient().listPreviews(workerId).then((res) => {
        if (!cancelled) { setPreviews(res.previews); setListeningPorts(res.listening); }
      }).catch(() => {});
    };
    load();
    const onChanged = (e: Event) => {
      const detail = (e as CustomEvent<{ workerId?: string }>).detail;
      if (!detail?.workerId || detail.workerId === workerId) load();
    };
    window.addEventListener('nopear:previews-changed', onChanged);
    return () => { cancelled = true; window.removeEventListener('nopear:previews-changed', onChanged); };
  }, [workerId, offline]);
  // Stable callbacks so memo(MessageItem) actually skips unchanged items; `running` is read from the store at call time.
  const onRewind = useCallback((messageId: string) => {
    const st = engine.store.getState();
    const cur = st.timelines[key]?.session ?? st.sessions[workerId]?.[sessionId];
    if (cur?.status === 'running') { reportError(new Error('运行中不能撤回，请先中断')); return; }
    engine.rewind(workerId, sessionId, messageId).then((text) => engine.setDraft(workerId, sessionId, text), reportError);
  }, [key, workerId, sessionId]);
  const onFork = useCallback((messageId?: string) => {
    engine.fork(workerId, sessionId, messageId).then(
      (s) => {
        if (onOpenForked) onOpenForked(workerId, s.id);
        else void navigate({ to: '/s/$workerId/$sessionId', params: { workerId, sessionId: s.id } });
      },
      reportError,
    );
  }, [workerId, sessionId, navigate, onOpenForked]);
  const actions = useMemo(() => ({
    onRewind,
    onFork,
    onRetry: (cid: string) => { engine.retrySend(workerId, sessionId, cid).catch(reportError); },
    onReedit: (cid: string) => { engine.setDraft(workerId, sessionId, engine.discardSend(workerId, sessionId, cid)); },
  }), [onRewind, onFork, workerId, sessionId]);
  const startRename = () => {
    renameSkipBlurRef.current = false;
    setRenaming(pendingTitle ?? session?.title ?? '');
  };
  const cancelRename = () => {
    renameSkipBlurRef.current = true;
    setRenaming(null);
  };
  const commitRename = () => {
    if (renameSkipBlurRef.current) {
      renameSkipBlurRef.current = false;
      return;
    }
    const typed = renaming?.trim();
    renameSkipBlurRef.current = true;
    setRenaming(null);
    if (typed && session && typed !== session.title) {
      setPendingTitle(typed);
      engine.updateSession(workerId, sessionId, { title: typed })
        .catch(reportError)
        .finally(() => setPendingTitle((cur) => (cur === typed ? null : cur)));
    }
  };
  const togglePanel = (t: SidePanelTab) => setPanel(panel === t ? null : t);
  const taskCount = session?.taskCount ?? activeTaskCount(timeline.tasks);

  return (
    <FilePreviewProvider workerId={workerId} sessionId={sessionId} onOpenTarget={openDockFile}>
    <div className="flex h-full w-full min-w-0 flex-1">
      <div className="flex min-w-0 flex-1 flex-col">
        {!embedded && (
          <header className="panel safe-top flex min-h-12 shrink-0 items-center gap-1.5 border-b px-2.5 md:gap-2.5 md:px-4">
            <MobileMenuButton />
            {session && <StatusDot status={session.status} taskCount={taskCount} />}
            {renaming !== null ? (
              <input
                className="input h-8 min-w-0 flex-1 max-w-sm py-0 text-[16px] md:text-[14px] font-medium"
                autoFocus
                aria-label="会话标题"
                value={renaming}
                onChange={(e) => setRenaming(e.target.value)}
                onBlur={commitRename}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === 'Enter') { e.preventDefault(); commitRename(); }
                  if (e.key === 'Escape') { e.preventDefault(); cancelRename(); }
                }}
              />
            ) : (
              <button className="min-w-0 truncate rounded-md px-1 py-0.5 text-left text-[14px] font-medium hover:bg-hover" title="点击改名" onClick={startRename}>
                {pendingTitle || session?.title || '未命名会话'}
              </button>
            )}
            <div className="flex-1" />
            <button
              type="button"
              className={`btn-icon ${
                dockItems.some((i) => i.kind === 'design')
                  ? 'bg-active text-ink'
                  : designActivity.callCount > 0
                    ? 'text-accent'
                    : ''
              }`}
              title="打开 Design 对比画布（多方案预览 · 圈选局部修改）"
              aria-label="Design 画布"
              onClick={() => openSessionDesignCanvas(false)}
            >
              <span aria-hidden className="text-[15px] leading-none">🎨</span>
            </button>
            <button className={`btn-icon ${panel === 'files' ? 'bg-active text-ink' : ''}`} title="文件" aria-label="文件" aria-pressed={panel === 'files'} onClick={() => togglePanel('files')}>
              <Icon name="folder" size={17} />
            </button>
            <button className={`btn-icon relative ${panel === 'tasks' ? 'bg-active text-ink' : ''}`} title="后台任务" aria-label="后台任务" aria-pressed={panel === 'tasks'} onClick={() => togglePanel('tasks')}>
              <Icon name="tasks" size={17} />
              {taskCount > 0 && <span className="absolute right-0.5 top-0.5 md:-right-0.5 md:-top-0.5 grid h-4 min-w-4 place-items-center rounded-full bg-accent px-1 text-[10px] font-semibold text-white">{taskCount}</span>}
            </button>
            <button
              className={`relative inline-flex items-center justify-center rounded-lg text-subtle hover:bg-hover hover:text-ink ${
                previews.length > 0 ? 'h-8 gap-1 px-2 text-[12px] font-mono' : 'btn-icon'
              } ${panel === 'ports' ? 'bg-active text-ink' : ''}`}
              title={
                previews.length > 0
                  ? `已代理端口：${previews.map((p) => ':' + p.port).join(', ')}`
                  : listeningPorts.length > 0
                    ? `端口预览（检测到 ${listeningPorts.length} 个监听端口）`
                    : '端口预览'
              }
              aria-label="端口预览"
              aria-pressed={panel === 'ports'}
              onClick={() => togglePanel('ports')}
            >
              <Icon name="globe" size={17} className={previews.length > 0 ? 'text-emerald-600 dark:text-emerald-400' : ''} />
              {previews.length > 0 && (
                <>
                  <span className="hidden md:inline font-medium text-ink">
                    :{previews[0]!.port}{previews.length > 1 ? ` +${previews.length - 1}` : ''}
                  </span>
                  <span className="absolute right-0.5 top-0.5 grid h-4 min-w-4 place-items-center rounded-full bg-emerald-600 px-1 text-[10px] font-semibold text-white md:hidden">
                    {previews.length}
                  </span>
                </>
              )}
            </button>
            <SessionMoreMenu session={session} workerId={workerId} sessionId={sessionId} onFork={() => actions.onFork()} />
          </header>
        )}
        {embedded ? (
          <div
            className="relative min-h-0 flex-1"
            onMouseDownCapture={(e) => {
              if (!dimComposer) return;
              const rect = composerWrapRef.current?.getBoundingClientRect();
              if (!rect) return;
              const insideComposer =
                e.clientX >= rect.left &&
                e.clientX <= rect.right &&
                e.clientY >= rect.top &&
                e.clientY <= rect.bottom;
              if (!insideComposer) return;
              const target = e.target as HTMLElement | null;
              if (target?.closest('a, button, input, textarea, pre, code, p, li, h1, h2, h3, h4, table, [data-testid="tool-group"]')) {
                return;
              }
              requestAnimationFrame(() => composerTaRef.current?.focus());
            }}
          >
            <MessageList
              workerId={workerId}
              sessionId={sessionId}
              timeline={timeline}
              actions={actions}
              bottomInset={dimComposer ? Math.max(28, promptsHeight + 24) : Math.max(148, dockHeight + 4)}
            />
            <div ref={dockRef} className="pointer-events-none absolute inset-x-0 bottom-0 z-10 flex flex-col">
              <div ref={promptsRef} className="pointer-events-auto">
                <BtwPanel workerId={workerId} sessionId={sessionId} items={timeline.btw ?? []} />
                {timeline.prompts.length > 0 && (
                  <div className="max-h-[45vh] overflow-y-auto px-2.5 md:px-4">
                    {timeline.prompts.map((p) => <AskCard key={p.id} workerId={workerId} prompt={p} />)}
                  </div>
                )}
              </div>
              <div
                ref={composerWrapRef}
                data-testid="composer-dock"
                data-dimmed={dimComposer ? 'true' : 'false'}
                className={
                  dimComposer
                    ? 'pointer-events-none select-none opacity-[0.09] transition-opacity duration-200'
                    : 'pointer-events-auto bg-gradient-to-t from-app via-app/95 to-transparent pt-3 opacity-100 transition-opacity duration-150'
                }
              >
                <Composer
                  workerId={workerId}
                  sessionId={sessionId}
                  running={running}
                  disabled={offline}
                  dimmed={dimComposer}
                  textareaRef={composerTaRef}
                  header={session && (
                    <>
                      {parentSessionId && parentLabel && (
                        <>
                          <button
                            type="button"
                            data-testid="jump-parent-session"
                            title="点击跳转到父会话（⌘单击在右侧分屏打开）"
                            onClick={(e) =>
                              openLinked(
                                { workerId: parentWorkerId, sessionId: parentSessionId },
                                e.metaKey ? { split: 'horizontal' } : undefined,
                              )
                            }
                            className="inline-flex shrink-0 items-center gap-0.5 rounded bg-accent/12 px-1.5 py-0.5 text-[11px] font-medium text-accent hover:bg-accent/20"
                          >
                            <span>↑ {parentLabel}</span>
                          </button>
                          <span className="text-faint">·</span>
                        </>
                      )}
                      {session.linkName && (
                        <>
                          <span className="shrink-0 rounded bg-active px-1.5 py-0.5 font-mono text-[11px] text-subtle" title="当前会话短标识">
                            #{session.linkName}
                          </span>
                          <span className="text-faint">·</span>
                        </>
                      )}
                      <span className="inline-flex shrink-0 items-center gap-1.5 font-medium text-ink/80" title={`执行机器：${machine?.label || workerId}`}>
                        <span className={`inline-block h-1.5 w-1.5 rounded-full ${offline ? 'bg-zinc-400' : 'bg-emerald-500'}`} />
                        <span className="max-w-28 truncate md:max-w-none">{machine?.label || workerId}</span>
                        {offline && <span className="text-amber-600 dark:text-amber-400">· 离线</span>}
                      </span>
                      <span className="text-faint">·</span>
                      <ProjectTag
                        workerId={workerId}
                        sessionId={sessionId}
                        projectId={session.projectId ?? null}
                        onProjectChange={(pid) =>
                          onConfigTouch?.({
                            workerId,
                            projectId: pid,
                            cwd: session.cwd,
                            runtime: session.runtime ?? 'pi',
                            model: session.model,
                            thinking: session.thinking,
                            approvalMode: session.approvalMode ?? 'yolo',
                          })
                        }
                      />
                      {session.gitBranch && (
                        <>
                          <span className="hidden text-faint sm:inline">·</span>
                          <span className="hidden max-w-36 shrink-0 truncate rounded bg-active px-1.5 py-0.2 font-mono text-[10.5px] text-subtle sm:inline" title={`Git 分支：${session.gitBranch}`}>
                            ⎇ {session.gitBranch}
                          </span>
                        </>
                      )}
                      {session.cwd && (
                        <>
                          <span className="hidden text-faint sm:inline">·</span>
                          <span className="hidden min-w-0 truncate font-mono text-[11px] text-faint sm:inline" title={session.cwd}>{session.cwd}</span>
                        </>
                      )}
                    </>
                  )}
                  toolbar={session && (
                    <ModelPicker compact workerId={workerId} runtime={session.runtime ?? 'pi'} model={session.model} thinking={session.thinking}
                      approvalMode={session.approvalMode ?? 'yolo'}
                      disabled={running}
                      approvalDisabled={offline}
                      onRuntimeChange={(runtime, defaultModel) => {
                        onConfigTouch?.({
                          workerId,
                          projectId: session.projectId ?? '',
                          cwd: session.cwd,
                          runtime,
                          model: defaultModel ?? session.model,
                          thinking: session.thinking,
                          approvalMode: session.approvalMode ?? 'yolo',
                        });
                        engine.updateSession(workerId, sessionId, { runtime, ...(defaultModel ? { model: defaultModel } : {}) }).catch(reportError);
                      }}
                      onApprovalChange={(approvalMode) => {
                        onConfigTouch?.({
                          workerId,
                          projectId: session.projectId ?? '',
                          cwd: session.cwd,
                          runtime: session.runtime ?? 'pi',
                          model: session.model,
                          thinking: session.thinking,
                          approvalMode,
                        });
                        engine.updateSession(workerId, sessionId, { approvalMode }).catch(reportError);
                      }}
                      onChange={(v) => {
                        onConfigTouch?.({
                          workerId,
                          projectId: session.projectId ?? '',
                          cwd: session.cwd,
                          runtime: session.runtime ?? 'pi',
                          model: v.model,
                          thinking: v.thinking,
                          approvalMode: session.approvalMode ?? 'yolo',
                        });
                        engine.updateSession(workerId, sessionId, v).catch(reportError);
                      }} />
                  )}
                />
              </div>
            </div>
          </div>
        ) : (
          <>
            <div className="min-h-0 flex-1">
              <MessageList workerId={workerId} sessionId={sessionId} timeline={timeline} actions={actions} />
            </div>
            <BtwPanel workerId={workerId} sessionId={sessionId} items={timeline.btw ?? []} />
            {timeline.prompts.length > 0 && (
              <div className="max-h-[50%] overflow-y-auto px-2.5 md:px-4">
                {timeline.prompts.map((p) => <AskCard key={p.id} workerId={workerId} prompt={p} />)}
              </div>
            )}
            <Composer workerId={workerId} sessionId={sessionId} running={running} disabled={offline}
              header={session && (
                <>
                  {parentSessionId && parentLabel && (
                    <>
                      <button
                        type="button"
                        data-testid="jump-parent-session"
                        title="点击跳转到父会话"
                        onClick={() => openLinked({ workerId: parentWorkerId, sessionId: parentSessionId })}
                        className="inline-flex shrink-0 items-center gap-0.5 rounded bg-accent/12 px-1.5 py-0.5 text-[11px] font-medium text-accent hover:bg-accent/20"
                      >
                        <span>↑ {parentLabel}</span>
                      </button>
                      <span className="text-faint">·</span>
                    </>
                  )}
                  {session.linkName && (
                    <>
                      <span className="shrink-0 rounded bg-active px-1.5 py-0.5 font-mono text-[11px] text-subtle" title="当前会话短标识">
                        #{session.linkName}
                      </span>
                      <span className="text-faint">·</span>
                    </>
                  )}
                  <span className="inline-flex shrink-0 items-center gap-1.5 font-medium text-ink/80" title={`执行机器：${machine?.label || workerId}`}>
                    <span className={`inline-block h-1.5 w-1.5 rounded-full ${offline ? 'bg-zinc-400' : 'bg-emerald-500'}`} />
                    <span className="max-w-28 truncate md:max-w-none">{machine?.label || workerId}</span>
                    {offline && <span className="text-amber-600 dark:text-amber-400">· 离线</span>}
                  </span>
                  <span className="text-faint">·</span>
                  <ProjectTag workerId={workerId} sessionId={sessionId} projectId={session.projectId ?? null} />
                  {session.gitBranch && (
                    <>
                      <span className="hidden text-faint sm:inline">·</span>
                      <span className="hidden max-w-36 shrink-0 truncate rounded bg-active px-1.5 py-0.2 font-mono text-[10.5px] text-subtle sm:inline" title={`Git 分支：${session.gitBranch}`}>
                        ⎇ {session.gitBranch}
                      </span>
                    </>
                  )}
                  {session.cwd && (
                    <>
                      <span className="hidden text-faint sm:inline">·</span>
                      <span className="hidden min-w-0 truncate font-mono text-[11px] text-faint sm:inline" title={session.cwd}>{session.cwd}</span>
                    </>
                  )}
                </>
              )}
              toolbar={session && (
                <ModelPicker compact workerId={workerId} runtime={session.runtime ?? 'pi'} model={session.model} thinking={session.thinking}
                  approvalMode={session.approvalMode ?? 'yolo'}
                  disabled={running}
                  approvalDisabled={offline}
                  onRuntimeChange={(runtime, defaultModel) =>
                    engine.updateSession(workerId, sessionId, { runtime, ...(defaultModel ? { model: defaultModel } : {}) }).catch(reportError)}
                  onApprovalChange={(approvalMode) =>
                    engine.updateSession(workerId, sessionId, { approvalMode }).catch(reportError)}
                  onChange={(v) => engine.updateSession(workerId, sessionId, v).catch(reportError)} />
              )} />
          </>
        )}
      </div>
      {panel && (
        <SidePanel
          workerId={workerId}
          sessionId={sessionId}
          tasks={timeline.tasks}
          offline={offline}
          portCount={previews.length}
          onPreviewsChange={onPreviewsChange}
          tab={panel}
          onTab={setPanel}
          onClose={() => setPanel(null)}
        />
      )}
      {!embedded && dockItems.length > 0 && (
        <RightDockPane
          items={dockItems}
          activeId={activeDockId}
          compact={isCompact}
          onSelect={setActiveDockId}
          onCloseItem={closeDockItem}
          onCloseAll={() => setDockItems([])}
        />
      )}
    </div>
    </FilePreviewProvider>
  );
}
