import { useEffect, useMemo, useRef, useState } from 'react';
import { activeTaskCount } from '@nopear/core';
import { sessionKey } from '@nopear/protocol';
import { engine, useEngine } from '../engine';
import { Icon } from '../components/Icons';
import { Popover } from '../components/Popover';
import { StatusDot } from '../components/SessionList';
import type { SidePanelTab } from '../components/SidePanel';
import { getDesktopBridge, type SplitDirection } from '../lib/desktop';
import { clearUnreadFor, useUnreadMap } from '../lib/notifications';
import { NewSessionView } from '../routes/new-session';
import { reportError } from '../routes/root';
import { SessionMoreMenu, SessionView } from '../routes/session';
import {
  collectLeaves,
  computeBodyDropZone,
  DRAG_MIME,
  findLeaf,
  getActiveTab,
  refKey,
  topEdgeLeafIds,
  topLeftLeafId,
  useWorkbench,
  type PaneDropZone,
  type PaneLeaf,
  type PaneTab,
  type SplitBranch,
  type SplitNode,
  type WorkbenchDragPayload,
} from './splitTree';

let currentMemoryDrag: WorkbenchDragPayload | null = null;

export function encodeDragEvent(e: React.DragEvent, payload: WorkbenchDragPayload): void {
  currentMemoryDrag = payload;
  const raw = JSON.stringify(payload);
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData(DRAG_MIME, raw);
  e.dataTransfer.setData('text/plain', raw);
}

export function clearDragEvent(): void {
  currentMemoryDrag = null;
}

function decodeDragEvent(e: React.DragEvent): WorkbenchDragPayload | null {
  if (currentMemoryDrag) return currentMemoryDrag;
  const raw = e.dataTransfer.getData(DRAG_MIME) || e.dataTransfer.getData('text/plain');
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as WorkbenchDragPayload;
    if (parsed && (parsed.kind === 'session' || parsed.kind === 'tab' || parsed.kind === 'pane')) {
      return parsed;
    }
  } catch {
    // Not a workbench payload
  }
  return null;
}

function hasWorkbenchDrag(e: React.DragEvent): boolean {
  if (currentMemoryDrag) return true;
  return Array.from(e.dataTransfer.types).includes(DRAG_MIME);
}

export function DesktopWorkbench() {
  const root = useWorkbench((s) => s.root);
  const zoomedPaneId = useWorkbench((s) => s.zoomedPaneId);

  const leaves = useMemo(() => collectLeaves(root), [root]);
  const paneCount = leaves.length;
  const tlId = useMemo(() => topLeftLeafId(root), [root]);
  const topEdges = useMemo(() => topEdgeLeafIds(root), [root]);

  // Keep SSE watches open for ALL sessions across all tabs in all split groups
  const allRefsKey = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const l of leaves) {
      for (const t of l.tabs) {
        if (t.session) {
          const k = refKey(t.session);
          if (!seen.has(k)) {
            seen.add(k);
            list.push(k);
          }
        }
      }
    }
    return list.sort().join('|');
  }, [leaves]);

  useEffect(() => {
    const keys = allRefsKey ? allRefsKey.split('|') : [];
    const pairs = keys.map((k) => {
      const idx = k.indexOf('/');
      return { workerId: k.slice(0, idx), sessionId: k.slice(idx + 1) };
    });
    for (const p of pairs) engine.openSession(p.workerId, p.sessionId);
    return () => {
      for (const p of pairs) engine.closeSession(p.workerId, p.sessionId);
    };
  }, [allRefsKey]);

  const zoomedLeaf = zoomedPaneId ? findLeaf(root, zoomedPaneId) : undefined;

  if (zoomedLeaf) {
    return (
      <div className="flex h-full w-full overflow-hidden bg-app">
        <PaneGroupContainer
          leaf={zoomedLeaf}
          paneCount={paneCount}
          isZoomed
          isTopLeftPane
          isOnTopEdge
        />
      </div>
    );
  }

  return (
    <div className="flex h-full w-full overflow-hidden bg-app">
      <SplitNodeView node={root} paneCount={paneCount} topLeftId={tlId} topEdges={topEdges} />
    </div>
  );
}

function SplitNodeView({
  node,
  paneCount,
  topLeftId,
  topEdges,
}: {
  node: SplitNode;
  paneCount: number;
  topLeftId: string;
  topEdges: Set<string>;
}) {
  if (node.kind === 'leaf') {
    return (
      <PaneGroupContainer
        leaf={node}
        paneCount={paneCount}
        isZoomed={false}
        isTopLeftPane={node.id === topLeftId}
        isOnTopEdge={topEdges.has(node.id)}
      />
    );
  }
  return <SplitBranchView branch={node} paneCount={paneCount} topLeftId={topLeftId} topEdges={topEdges} />;
}

function SplitBranchView({
  branch,
  paneCount,
  topLeftId,
  topEdges,
}: {
  branch: SplitBranch;
  paneCount: number;
  topLeftId: string;
  topEdges: Set<string>;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const updateRatio = useWorkbench((s) => s.updateRatio);
  const resetRatio = useWorkbench((s) => s.resetRatio);
  const isHoriz = branch.direction === 'horizontal';

  const onSashMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    const el = containerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const onMove = (ev: MouseEvent) => {
      const ratio = isHoriz
        ? (ev.clientX - rect.left) / Math.max(1, rect.width)
        : (ev.clientY - rect.top) / Math.max(1, rect.height);
      updateRatio(branch.id, ratio);
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
    document.body.style.cursor = isHoriz ? 'col-resize' : 'row-resize';
    document.body.style.userSelect = 'none';
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const firstPct = `${(branch.ratio * 100).toFixed(3)}%`;
  const secondPct = `${((1 - branch.ratio) * 100).toFixed(3)}%`;

  return (
    <div
      ref={containerRef}
      className={`flex h-full w-full min-h-0 min-w-0 overflow-hidden ${isHoriz ? 'flex-row' : 'flex-col'}`}
    >
      <div
        className="flex min-h-0 min-w-0 overflow-hidden"
        style={isHoriz ? { width: firstPct, height: '100%' } : { height: firstPct, width: '100%' }}
      >
        <SplitNodeView node={branch.first} paneCount={paneCount} topLeftId={topLeftId} topEdges={topEdges} />
      </div>

      {/* 1px hairline divider with 7px hit area */}
      <div
        role="separator"
        onMouseDown={onSashMouseDown}
        onDoubleClick={() => resetRatio(branch.id)}
        title="拖拽调整分屏比例 · 双击恢复 50/50"
        className={`app-no-drag group relative z-20 shrink-0 bg-line transition-colors hover:bg-accent active:bg-accent ${
          isHoriz ? 'h-full w-px cursor-col-resize' : 'h-px w-full cursor-row-resize'
        }`}
      >
        <div className={isHoriz ? 'absolute inset-y-0 -left-1 w-2.5' : 'absolute inset-x-0 -top-1 h-2.5'} />
      </div>

      <div
        className="flex min-h-0 min-w-0 overflow-hidden"
        style={isHoriz ? { width: secondPct, height: '100%' } : { height: secondPct, width: '100%' }}
      >
        <SplitNodeView node={branch.second} paneCount={paneCount} topLeftId={topLeftId} topEdges={topEdges} />
      </div>
    </div>
  );
}

function PaneGroupContainer({
  leaf,
  paneCount,
  isZoomed,
  isTopLeftPane,
  isOnTopEdge,
}: {
  leaf: PaneLeaf;
  paneCount: number;
  isZoomed: boolean;
  isTopLeftPane: boolean;
  isOnTopEdge: boolean;
}) {
  const focusedPaneId = useWorkbench((s) => s.focusedPaneId);
  const sidebarOpen = useWorkbench((s) => s.sidebarOpen);
  const setSidebarOpen = useWorkbench((s) => s.setSidebarOpen);
  const focusPane = useWorkbench((s) => s.focusPane);
  const selectTab = useWorkbench((s) => s.selectTab);
  const addDraftTab = useWorkbench((s) => s.addDraftTab);
  const closeTab = useWorkbench((s) => s.closeTab);
  const closeOtherTabs = useWorkbench((s) => s.closeOtherTabs);
  const splitPane = useWorkbench((s) => s.splitPane);
  const tearOffTab = useWorkbench((s) => s.tearOffTab);
  const toggleZoom = useWorkbench((s) => s.toggleZoom);
  const closePane = useWorkbench((s) => s.closePane);
  const replaceTabWithSession = useWorkbench((s) => s.replaceTabWithSession);
  const openSession = useWorkbench((s) => s.openSession);
  const handleDrop = useWorkbench((s) => s.handleDrop);

  const isFocused = focusedPaneId === leaf.id;
  const isMultiPane = paneCount > 1;
  const activeTab = getActiveTab(leaf);
  const activeRef = activeTab.session;

  const activeSession = useEngine((s) =>
    activeRef
      ? s.timelines[refKey(activeRef)]?.session ?? s.sessions[activeRef.workerId]?.[activeRef.sessionId]
      : undefined,
  );
  const activeTimelineTasks = useEngine((s) => (activeRef ? s.timelines[refKey(activeRef)]?.tasks : undefined));
  const taskCount = activeSession?.taskCount ?? (activeTimelineTasks ? activeTaskCount(activeTimelineTasks) : 0);

  const [panel, setPanel] = useState<SidePanelTab | null>(null);
  const [renamingTabId, setRenamingTabId] = useState<string | null>(null);
  const [renamingText, setRenamingText] = useState('');
  const [tailDropOver, setTailDropOver] = useState(false);
  const [bodyDropZone, setBodyDropZone] = useState<PaneDropZone | null>(null);
  const [layoutMenuOpen, setLayoutMenuOpen] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);

  // Reset side panel when switching active tab
  useEffect(() => {
    setPanel(null);
  }, [activeTab.id]);

  const commitRename = (tab: PaneTab) => {
    const typed = renamingText.trim();
    setRenamingTabId(null);
    if (!tab.session || !typed) return;
    const cur =
      engine.store.getState().sessions[tab.session.workerId]?.[tab.session.sessionId]?.title ?? '';
    if (typed !== cur) {
      engine.updateSession(tab.session.workerId, tab.session.sessionId, { title: typed }).catch(reportError);
    }
  };

  const needsTrafficLightSpace = !sidebarOpen && isTopLeftPane;

  return (
    <div
      onMouseDownCapture={() => {
        if (!isFocused) focusPane(leaf.id);
      }}
      className="flex h-full w-full min-h-0 min-w-0 flex-col bg-app"
    >
      {/* Ultra-compact 33px Group Tab Bar flush with top window edge */}
      <div className="relative flex h-[33px] shrink-0 select-none items-center border-b border-line bg-side">
        {needsTrafficLightSpace && (
          <div className="flex h-full shrink-0 items-center pl-[74px] pr-1">
            <button
              type="button"
              onClick={() => setSidebarOpen(true)}
              title="展开侧栏 (⌘B)"
              className="app-no-drag grid h-6 w-6 place-items-center rounded-md text-subtle hover:bg-hover hover:text-ink"
            >
              <Icon name="menu" size={14} />
            </button>
          </div>
        )}

        {/* Group Tabs Strip */}
        <div className="no-scrollbar flex h-full min-w-0 max-w-[calc(100%-130px)] shrink items-center overflow-x-auto">
          {leaf.tabs.map((tab, idx) => (
            <GroupTabItem
              key={tab.id}
              paneId={leaf.id}
              tab={tab}
              tabIndex={idx}
              tabCount={leaf.tabs.length}
              isActive={tab.id === activeTab.id}
              isPaneFocused={isFocused}
              isMultiPane={isMultiPane}
              isRenaming={renamingTabId === tab.id}
              renamingText={renamingText}
              onRenamingTextChange={setRenamingText}
              onSelect={() => {
                selectTab(leaf.id, tab.id);
                if (tab.session) clearUnreadFor(tab.session.workerId, tab.session.sessionId);
              }}
              onStartRename={(initialTitle) => {
                setRenamingText(initialTitle);
                setRenamingTabId(tab.id);
              }}
              onCommitRename={() => commitRename(tab)}
              onCancelRename={() => setRenamingTabId(null)}
              onClose={() => closeTab(leaf.id, tab.id)}
              onCloseOthers={() => closeOtherTabs(leaf.id, tab.id)}
              onTearOff={(dir) => tearOffTab(leaf.id, tab.id, dir)}
              onDropAtIndex={(payload, destIndex) => handleDrop(payload, leaf.id, 'center', destIndex)}
            />
          ))}

          {/* Inline `+` button to add a new tab in this group */}
          <button
            type="button"
            onClick={() => addDraftTab(leaf.id)}
            title="在此组新建标签页 (⌘T)"
            className="app-no-drag ml-1 grid h-6 w-6 shrink-0 place-items-center rounded-md text-subtle hover:bg-hover hover:text-ink"
          >
            <Icon name="plus" size={13} />
          </button>
        </div>

        {/* Empty Tab-Bar Spacer: `.app-drag` on top window edge so ONLY empty bar space moves the window, AND drop target to append tab! */}
        <div
          onDoubleClick={() => {
            if (isOnTopEdge) getDesktopBridge()?.windowZoom();
          }}
          onDragOver={(e) => {
            if (!hasWorkbenchDrag(e)) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            if (!tailDropOver) setTailDropOver(true);
          }}
          onDragLeave={() => setTailDropOver(false)}
          onDrop={(e) => {
            setTailDropOver(false);
            const payload = decodeDragEvent(e);
            if (!payload) return;
            e.preventDefault();
            handleDrop(payload, leaf.id, 'center', leaf.tabs.length);
          }}
          className={`h-full min-w-[28px] flex-1 ${isOnTopEdge ? 'app-drag' : ''} ${
            tailDropOver ? 'bg-accent/15' : ''
          }`}
        />

        {/* Compact Trailing Action Icons (`.app-no-drag`) */}
        <div className="app-no-drag flex shrink-0 items-center gap-0.5 pr-2">
          {activeRef && (
            <>
              <button
                type="button"
                onClick={() => setPanel((p) => (p === 'files' ? null : 'files'))}
                title="会话目录文件"
                className={`grid h-6 w-6 place-items-center rounded-md text-subtle hover:bg-hover hover:text-ink ${
                  panel === 'files' ? 'bg-active text-ink' : ''
                }`}
              >
                <Icon name="folder" size={13.5} />
              </button>

              <button
                type="button"
                onClick={() => setPanel((p) => (p === 'tasks' ? null : 'tasks'))}
                title="后台任务"
                className={`relative flex h-6 items-center gap-1 rounded-md px-1 text-subtle hover:bg-hover hover:text-ink ${
                  panel === 'tasks' ? 'bg-active text-ink' : ''
                }`}
              >
                <Icon name="tasks" size={13.5} />
                {taskCount > 0 && (
                  <span className="rounded-full bg-accent px-1.5 text-[9.5px] font-bold leading-3.5 text-white">
                    {taskCount}
                  </span>
                )}
              </button>

              <SessionMoreMenu
                session={activeSession}
                workerId={activeRef.workerId}
                onFork={() => {
                  engine
                    .fork(activeRef.workerId, activeRef.sessionId)
                    .then((s) => openSession({ workerId: activeRef.workerId, sessionId: s.id }, { split: 'horizontal' }), reportError);
                }}
              />

              <span className="mx-0.5 h-3.5 w-px bg-line" />
            </>
          )}

          {/* Whole-Pane Group Drag Handle (drag entire multi-tab group to swap or re-dock!) */}
          {isMultiPane && (
            <div
              draggable
              onDragStart={(e) => encodeDragEvent(e, { kind: 'pane', paneId: leaf.id })}
              onDragEnd={clearDragEvent}
              title="按住拖拽可移动整个标签组、合并或与其他分屏交换位置"
              className="grid h-6 w-6 cursor-grab place-items-center rounded-md text-subtle hover:bg-hover hover:text-ink active:cursor-grabbing"
            >
              <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                <rect x="2" y="2" width="5" height="5" rx="1" />
                <rect x="9" y="2" width="5" height="5" rx="1" />
                <rect x="2" y="9" width="5" height="5" rx="1" />
                <rect x="9" y="9" width="5" height="5" rx="1" />
              </svg>
            </div>
          )}

          {/* Quick Split Right */}
          <button
            type="button"
            onClick={() => splitPane(leaf.id, 'horizontal')}
            title="向右分屏 (⌘D)"
            className="grid h-6 w-6 place-items-center rounded-md text-subtle hover:bg-hover hover:text-ink"
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
              <rect x="1.75" y="2.5" width="12.5" height="11" rx="2" />
              <line x1="8" y1="2.75" x2="8" y2="13.25" />
            </svg>
          </button>

          {/* Split & Group Layout Menu */}
          <Popover
            open={layoutMenuOpen}
            onClose={() => setLayoutMenuOpen(false)}
            className="right-0 w-48"
            trigger={
              <button
                type="button"
                onClick={() => setLayoutMenuOpen((v) => !v)}
                title="分屏与布局菜单"
                className={`grid h-6 w-6 place-items-center rounded-md text-subtle hover:bg-hover hover:text-ink ${
                  layoutMenuOpen ? 'bg-active text-ink' : ''
                }`}
              >
                <Icon name="chevronDown" size={12} />
              </button>
            }
          >
            <div className="space-y-0.5 text-[12.5px]">
              <button
                type="button"
                className="flex w-full items-center justify-between rounded-md px-2 py-1.5 hover:bg-hover"
                onClick={() => { setLayoutMenuOpen(false); addDraftTab(leaf.id); }}
              >
                <span>在此组新建标签页</span>
                <span className="text-[11px] text-faint">⌘T</span>
              </button>
              <button
                type="button"
                className="flex w-full items-center justify-between rounded-md px-2 py-1.5 hover:bg-hover"
                onClick={() => { setLayoutMenuOpen(false); splitPane(leaf.id, 'horizontal'); }}
              >
                <span>向右分屏</span>
                <span className="text-[11px] text-faint">⌘D</span>
              </button>
              <button
                type="button"
                className="flex w-full items-center justify-between rounded-md px-2 py-1.5 hover:bg-hover"
                onClick={() => { setLayoutMenuOpen(false); splitPane(leaf.id, 'vertical'); }}
              >
                <span>向下分屏</span>
                <span className="text-[11px] text-faint">⌘⇧D</span>
              </button>
              {leaf.tabs.length > 1 && (
                <>
                  <button
                    type="button"
                    className="flex w-full items-center rounded-md px-2 py-1.5 hover:bg-hover"
                    onClick={() => { setLayoutMenuOpen(false); tearOffTab(leaf.id, activeTab.id, 'horizontal'); }}
                  >
                    移出当前标签到右分屏
                  </button>
                  <button
                    type="button"
                    className="flex w-full items-center rounded-md px-2 py-1.5 hover:bg-hover"
                    onClick={() => { setLayoutMenuOpen(false); tearOffTab(leaf.id, activeTab.id, 'vertical'); }}
                  >
                    移出当前标签到下分屏
                  </button>
                </>
              )}
              {isMultiPane && (
                <>
                  <div className="my-1 h-px bg-line" />
                  <button
                    type="button"
                    className="flex w-full items-center justify-between rounded-md px-2 py-1.5 hover:bg-hover"
                    onClick={() => { setLayoutMenuOpen(false); toggleZoom(leaf.id); }}
                  >
                    <span>{isZoomed ? '还原分屏视图' : '最大化当前分屏'}</span>
                    <span className="text-[11px] text-faint">⌘⇧↩</span>
                  </button>
                  <button
                    type="button"
                    className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40"
                    onClick={() => { setLayoutMenuOpen(false); closePane(leaf.id); }}
                  >
                    <span>关闭此分屏组</span>
                    <span className="text-[11px] opacity-75">⌘⇧W</span>
                  </button>
                </>
              )}
            </div>
          </Popover>
        </div>
      </div>

      {/* Active Tab Content + 6-Zone Directional Drop Target */}
      <div
        ref={bodyRef}
        onDragOver={(e) => {
          if (!hasWorkbenchDrag(e)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = 'move';
          const rect = bodyRef.current?.getBoundingClientRect();
          if (rect) {
            const z = computeBodyDropZone(e.clientX - rect.left, e.clientY - rect.top, rect.width, rect.height);
            if (z !== bodyDropZone) setBodyDropZone(z);
          }
        }}
        onDragLeave={(e) => {
          if (!bodyRef.current?.contains(e.relatedTarget as Node | null)) {
            setBodyDropZone(null);
          }
        }}
        onDrop={(e) => {
          const z = bodyDropZone;
          setBodyDropZone(null);
          const payload = decodeDragEvent(e);
          if (!payload || !z) return;
          e.preventDefault();
          handleDrop(payload, leaf.id, z);
        }}
        className="relative min-h-0 flex-1 overflow-hidden"
      >
        {activeRef ? (
          <SessionView
            key={refKey(activeRef)}
            workerId={activeRef.workerId}
            sessionId={activeRef.sessionId}
            embedded
            externalPanel={panel}
            onExternalPanelChange={setPanel}
            onOpenForked={(w, newSid) => openSession({ workerId: w, sessionId: newSid }, { split: 'horizontal' })}
          />
        ) : (
          <NewSessionView
            key={activeTab.id}
            embedded
            initialWorkerId={activeTab.prefill?.workerId}
            initialProjectId={activeTab.prefill?.projectId}
            onCreated={(w, newSid) => replaceTabWithSession(leaf.id, activeTab.id, { workerId: w, sessionId: newSid })}
          />
        )}

        {bodyDropZone && <DropZonePreviewOverlay zone={bodyDropZone} />}
      </div>
    </div>
  );
}

function GroupTabItem({
  paneId,
  tab,
  tabIndex,
  tabCount,
  isActive,
  isPaneFocused,
  isMultiPane,
  isRenaming,
  renamingText,
  onRenamingTextChange,
  onSelect,
  onStartRename,
  onCommitRename,
  onCancelRename,
  onClose,
  onCloseOthers,
  onTearOff,
  onDropAtIndex,
}: {
  paneId: string;
  tab: PaneTab;
  tabIndex: number;
  tabCount: number;
  isActive: boolean;
  isPaneFocused: boolean;
  isMultiPane: boolean;
  isRenaming: boolean;
  renamingText: string;
  onRenamingTextChange: (s: string) => void;
  onSelect: () => void;
  onStartRename: (initial: string) => void;
  onCommitRename: () => void;
  onCancelRename: () => void;
  onClose: () => void;
  onCloseOthers: () => void;
  onTearOff: (dir: SplitDirection) => void;
  onDropAtIndex: (payload: WorkbenchDragPayload, destIndex: number) => void;
}) {
  const ref = tab.session;
  const session = useEngine((s) =>
    ref ? s.timelines[refKey(ref)]?.session ?? s.sessions[ref.workerId]?.[ref.sessionId] : undefined,
  );
  const unreadMap = useUnreadMap();
  const hasUnread = Boolean(!isActive && ref && unreadMap[sessionKey(ref.workerId, ref.sessionId)]);

  const [dropSide, setDropSide] = useState<'left' | 'right' | null>(null);
  const itemRef = useRef<HTMLDivElement>(null);

  const title = session ? session.title || '未命名会话' : ref ? ref.sessionId.slice(0, 8) : '新会话';
  const canShowClose = tabCount > 1 || isMultiPane || ref !== null;

  return (
    <div
      ref={itemRef}
      draggable={!isRenaming}
      onDragStart={(e) => {
        if (isRenaming) {
          e.preventDefault();
          return;
        }
        encodeDragEvent(e, { kind: 'tab', paneId, tabId: tab.id });
      }}
      onDragEnd={clearDragEvent}
      onDragOver={(e) => {
        if (!hasWorkbenchDrag(e)) return;
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = 'move';
        const rect = itemRef.current?.getBoundingClientRect();
        if (rect) {
          const side = e.clientX - rect.left < rect.width * 0.5 ? 'left' : 'right';
          if (side !== dropSide) setDropSide(side);
        }
      }}
      onDragLeave={() => setDropSide(null)}
      onDrop={(e) => {
        const side = dropSide ?? 'right';
        setDropSide(null);
        const payload = decodeDragEvent(e);
        if (!payload) return;
        e.preventDefault();
        e.stopPropagation();
        onDropAtIndex(payload, side === 'right' ? tabIndex + 1 : tabIndex);
      }}
      onClick={onSelect}
      onDoubleClick={() => {
        if (ref) onStartRename(session?.title ?? '');
      }}
      onAuxClick={(e) => {
        // Middle-click closes tab like Chrome / VS Code
        if (e.button === 1 && canShowClose) {
          e.preventDefault();
          onClose();
        }
      }}
      onContextMenu={(e) => {
        // Shift+RightClick or Alt+Click quick tear-off helper
        if (e.altKey && tabCount > 1) {
          e.preventDefault();
          onTearOff('horizontal');
        }
        void onCloseOthers;
      }}
      title={ref ? `${title}（双击改名 · 拖拽排序、跨组合并或移至分屏边缘）` : '新会话（拖拽可移至其他组或分屏）'}
      className={`app-no-drag group relative flex h-full max-w-[196px] min-w-[96px] cursor-pointer items-center gap-1.5 border-r border-line px-2.5 text-[12px] transition-colors ${
        isActive ? 'bg-app font-medium text-ink' : 'text-subtle hover:bg-hover/75 hover:text-ink'
      }`}
    >
      {/* Top 2px focus accent bar on active tab */}
      {isActive && (
        <span
          className={`absolute inset-x-0 top-0 h-[2px] ${
            !isMultiPane || isPaneFocused ? 'bg-accent' : 'bg-line-strong'
          }`}
        />
      )}
      {/* Seamless connection covering the 1px bottom border of the tab bar */}
      {isActive && <span className="absolute inset-x-0 -bottom-px h-px bg-app" />}

      {/* Tab insertion slot indicator */}
      {dropSide === 'left' && <span className="absolute inset-y-0 left-0 z-20 w-[2.5px] bg-accent" />}
      {dropSide === 'right' && <span className="absolute inset-y-0 right-0 z-20 w-[2.5px] bg-accent" />}

      {session ? (
        <StatusDot status={session.status} taskCount={session.taskCount} />
      ) : ref ? (
        <StatusDot status="idle" />
      ) : (
        <span className={`text-[11px] ${isActive ? 'text-accent' : 'text-faint'}`}>✦</span>
      )}

      {isRenaming ? (
        <input
          autoFocus
          value={renamingText}
          onChange={(e) => onRenamingTextChange(e.target.value)}
          onClick={(e) => e.stopPropagation()}
          onBlur={onCommitRename}
          onKeyDown={(e) => {
            if (e.key === 'Enter') onCommitRename();
            if (e.key === 'Escape') onCancelRename();
          }}
          className="min-w-0 flex-1 rounded bg-elev px-1 py-0 text-[12px] text-ink outline-none ring-1 ring-accent"
        />
      ) : (
        <span className="min-w-0 flex-1 truncate">{title}</span>
      )}

      {hasUnread && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />}

      {canShowClose && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onClose();
          }}
          title="关闭标签页 (⌘W)"
          className={`grid h-4 w-4 shrink-0 place-items-center rounded text-subtle hover:bg-active hover:text-ink ${
            isActive ? 'opacity-80' : 'opacity-0 group-hover:opacity-80'
          }`}
        >
          <Icon name="x" size={10} />
        </button>
      )}
    </div>
  );
}

function DropZonePreviewOverlay({ zone }: { zone: PaneDropZone }) {
  const posClass =
    zone === 'left'
      ? 'inset-y-2 left-2 w-[47%]'
      : zone === 'right'
        ? 'inset-y-2 right-2 w-[47%]'
        : zone === 'top'
          ? 'inset-x-2 top-2 h-[47%]'
          : zone === 'bottom'
            ? 'inset-x-2 bottom-2 h-[47%]'
            : 'inset-2';

  const label =
    zone === 'left'
      ? '向左分屏'
      : zone === 'right'
        ? '向右分屏'
        : zone === 'top'
          ? '向上分屏'
          : zone === 'bottom'
            ? '向下分屏'
            : '';

  return (
    <div className="pointer-events-none absolute inset-0 z-40">
      <div
        className={`absolute grid place-items-center rounded-xl border-2 border-accent bg-accent/14 transition-all duration-100 ${posClass}`}
      >
        {zone === 'center' || zone === 'swap' ? (
          <div className="flex flex-col items-center gap-2.5">
            <span
              className={`rounded-full px-3.5 py-1.5 text-xs font-semibold shadow-sm ${
                zone === 'center' ? 'bg-accent text-white' : 'border border-line bg-elev/90 text-subtle'
              }`}
            >
              合并到标签组
            </span>
            <span
              className={`rounded-full px-3.5 py-1.5 text-xs font-semibold shadow-sm ${
                zone === 'swap' ? 'bg-accent text-white' : 'border border-line bg-elev/90 text-subtle'
              }`}
            >
              交换面板位置
            </span>
          </div>
        ) : (
          <span className="rounded-full bg-accent px-3.5 py-1.5 text-xs font-semibold text-white shadow-sm">
            {label}
          </span>
        )}
      </div>
    </div>
  );
}
