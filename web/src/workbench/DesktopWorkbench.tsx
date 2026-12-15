import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { activeTaskCount, buildSessionUrl, sessionActivity, SESSION_ACTIVITY_LABEL } from '@nopear/core';
import { sessionKey, type Session } from '@nopear/protocol';
import { engine, useEngine } from '../engine';
import { FilePreviewProvider } from '../components/FilePreviewModal';
import { FileViewerPane, fileViewerTabMeta } from '../components/FileViewerPane';
import { Icon } from '../components/Icons';
import { Popover } from '../components/Popover';
import type { SidePanelTab } from '../components/SidePanel';
import { getDesktopBridge, type SplitDirection } from '../lib/desktop';
import { clearUnreadFor, useUnreadMap } from '../lib/notifications';
import { openRemoteBrowser } from '../lib/preview';
import { NewSessionView, useNewSessionDrafts } from '../routes/new-session';
import { reportError } from '../routes/root';
import { SessionMoreMenu, SessionView } from '../routes/session';
import { BrowserPane } from './BrowserPane';
import { SimulatorPane } from './SimulatorPane';
import {
  collectLeaves,
  computeBodyDropZone,
  DRAG_MIME,
  findLeaf,
  getActiveTab,
  isAuxiliaryTab,
  refKey,
  resolveChatTargetLeaf,
  topEdgeLeafIds,
  topLeftLeafId,
  useWorkbench,
  type PaneDropZone,
  type PaneLeaf,
  type PaneTab,
  type SplitBranch,
  type SplitNode,
  type WorkbenchDragPayload,
  type WorkbenchGroup,
} from './splitTree';

let currentMemoryDrag: WorkbenchDragPayload | null = null;

export function encodeDragEvent(e: React.DragEvent, payload: WorkbenchDragPayload): void {
  currentMemoryDrag = payload;
  if (typeof document !== 'undefined') {
    document.body.classList.add('workbench-dragging');
  }
  const raw = JSON.stringify(payload);
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData(DRAG_MIME, raw);
  e.dataTransfer.setData('text/plain', raw);
}

export function clearDragEvent(): void {
  currentMemoryDrag = null;
  if (typeof document !== 'undefined') {
    document.body.classList.remove('workbench-dragging');
  }
}

function decodeDragEvent(e: React.DragEvent): WorkbenchDragPayload | null {
  if (currentMemoryDrag) return currentMemoryDrag;
  const raw = e.dataTransfer.getData(DRAG_MIME) || e.dataTransfer.getData('text/plain');
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as WorkbenchDragPayload;
    if (
      parsed &&
      (parsed.kind === 'session' || parsed.kind === 'tab' || parsed.kind === 'pane' || parsed.kind === 'group')
    ) {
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
  const groups = useWorkbench((s) => s.groups);
  const activeGroupId = useWorkbench((s) => s.activeGroupId);
  const root = useWorkbench((s) => s.root);
  const zoomedPaneId = useWorkbench((s) => s.zoomedPaneId);

  const leaves = useMemo(() => collectLeaves(root), [root]);
  const paneCount = leaves.length;

  // Keep SSE watches open for ALL sessions across all tabs in ALL Workspace Groups so background Group badges stay live!
  const allRefsKey = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const g of groups) {
      for (const l of collectLeaves(g.root)) {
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
    }
    return list.sort().join('|');
  }, [groups]);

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

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onEnd = () => clearDragEvent();
    window.addEventListener('dragend', onEnd, true);
    window.addEventListener('drop', onEnd, true);
    return () => {
      window.removeEventListener('dragend', onEnd, true);
      window.removeEventListener('drop', onEnd, true);
    };
  }, []);

  const zoomedLeaf = zoomedPaneId ? findLeaf(root, zoomedPaneId) : undefined;

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-app">
      <WorkspaceGroupBar groups={groups} activeGroupId={activeGroupId} activeRoot={root} />
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {zoomedLeaf ? (
          <PaneGroupContainer
            leaf={zoomedLeaf}
            paneCount={paneCount}
            isZoomed
            isTopLeftPane={false}
            isOnTopEdge={false}
          />
        ) : (
          <SplitNodeView node={root} paneCount={paneCount} topLeftId="" topEdges={new Set()} />
        )}
      </div>
    </div>
  );
}

function WorkspaceGroupBar({
  groups,
  activeGroupId,
  activeRoot,
}: {
  groups: WorkbenchGroup[];
  activeGroupId: string;
  activeRoot: SplitNode;
}) {
  const sidebarOpen = useWorkbench((s) => s.sidebarOpen);
  const setSidebarOpen = useWorkbench((s) => s.setSidebarOpen);
  const selectGroup = useWorkbench((s) => s.selectGroup);
  const createGroup = useWorkbench((s) => s.createGroup);
  const renameGroup = useWorkbench((s) => s.renameGroup);
  const closeGroup = useWorkbench((s) => s.closeGroup);
  const closeOtherGroups = useWorkbench((s) => s.closeOtherGroups);
  const reorderGroups = useWorkbench((s) => s.reorderGroups);
  const moveSessionToGroup = useWorkbench((s) => s.moveSessionToGroup);
  const moveTabToGroup = useWorkbench((s) => s.moveTabToGroup);
  const openSessionInNewGroup = useWorkbench((s) => s.openSessionInNewGroup);
  const tileActiveGroupTabs = useWorkbench((s) => s.tileActiveGroupTabs);
  const applyPreset = useWorkbench((s) => s.applyPreset);
  const openBrowser = useWorkbench((s) => s.openBrowser);
  const openSimulator = useWorkbench((s) => s.openSimulator);

  const sessions = useEngine((s) => s.sessions);
  const unreadMap = useUnreadMap();

  const [renamingGroupId, setRenamingGroupId] = useState<string | null>(null);
  const [renamingText, setRenamingText] = useState('');
  const [dropGroupId, setDropGroupId] = useState<string | null>(null);
  const [plusDropOver, setPlusDropOver] = useState(false);
  const [ctxMenu, setCtxMenu] = useState<{ groupId: string; x: number; y: number } | null>(null);
  const ctxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!ctxMenu) return;
    const onDown = (ev: MouseEvent) => {
      if (!ctxRef.current?.contains(ev.target as Node | null)) setCtxMenu(null);
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setCtxMenu(null);
    };
    const onDismiss = () => setCtxMenu(null);
    window.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey);
    window.addEventListener('blur', onDismiss);
    return () => {
      window.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('blur', onDismiss);
    };
  }, [ctxMenu]);

  const activeLeaves = useMemo(() => collectLeaves(activeRoot), [activeRoot]);
  const totalActiveTabs = useMemo(
    () =>
      activeLeaves.reduce(
        (n, l) => n + l.tabs.filter((t) => t.session !== null || isAuxiliaryTab(t)).length,
        0,
      ),
    [activeLeaves],
  );

  const commitGroupRename = (gid: string) => {
    const clean = renamingText.trim();
    setRenamingGroupId(null);
    if (clean) renameGroup(gid, clean);
  };

  return (
    <div
      data-testid="workspace-group-bar"
      className="relative flex h-[33px] shrink-0 select-none items-center border-b border-line bg-side"
    >
      {!sidebarOpen && (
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

      {/* Workspace Group Pills */}
      <div className="no-scrollbar flex h-full min-w-0 items-center gap-1 overflow-x-auto px-2">
        {groups.map((g, idx) => {
          const isActive = g.id === activeGroupId;
          const gLeaves = collectLeaves(g.root);
          const gTabs = gLeaves.flatMap((l) => l.tabs);
          const itemCount = gTabs.filter((t) => t.session !== null || isAuxiliaryTab(t)).length;
          const hasRunning = gTabs.some(
            (t) => t.session && sessions[t.session.workerId]?.[t.session.sessionId]?.status === 'running',
          );
          const hasUnread =
            !isActive &&
            gTabs.some((t) => t.session && Boolean(unreadMap[sessionKey(t.session.workerId, t.session.sessionId)]));
          const isDropOver = dropGroupId === g.id;

          return (
            <div
              key={g.id}
              draggable={renamingGroupId !== g.id && groups.length > 1}
              onDragStart={(e) => {
                encodeDragEvent(e, { kind: 'group', groupId: g.id });
              }}
              onDragEnd={clearDragEvent}
              onDragOver={(e) => {
                if (!hasWorkbenchDrag(e)) return;
                e.preventDefault();
                e.stopPropagation();
                e.dataTransfer.dropEffect = 'move';
                if (dropGroupId !== g.id) setDropGroupId(g.id);
              }}
              onDragLeave={() => {
                if (dropGroupId === g.id) setDropGroupId(null);
              }}
              onDrop={(e) => {
                setDropGroupId(null);
                const payload = decodeDragEvent(e);
                if (!payload) return;
                e.preventDefault();
                e.stopPropagation();
                if (payload.kind === 'group') {
                  const fromIdx = groups.findIndex((x) => x.id === payload.groupId);
                  if (fromIdx >= 0 && fromIdx !== idx) reorderGroups(fromIdx, idx);
                } else if (payload.kind === 'session') {
                  moveSessionToGroup(payload.session, g.id);
                } else if (payload.kind === 'tab') {
                  const srcGid = payload.groupId ?? activeGroupId;
                  if (srcGid !== g.id) moveTabToGroup(srcGid, payload.paneId, payload.tabId, g.id);
                }
              }}
              onClick={() => selectGroup(g.id)}
              onDoubleClick={() => {
                setRenamingText(g.name);
                setRenamingGroupId(g.id);
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                const x = typeof window !== 'undefined' ? Math.min(e.clientX, window.innerWidth - 210) : e.clientX;
                const y = typeof window !== 'undefined' ? Math.min(e.clientY, window.innerHeight - 220) : e.clientY;
                setCtxMenu({ groupId: g.id, x, y });
              }}
              title={`${g.name}${idx < 9 ? ` (⌘${idx + 1})` : ''} · ${gLeaves.length} 个面板 · ${Math.max(1, itemCount)} 个会话 · 双击改名 · 可直接把会话或标签拖入此 Group`}
              className={`app-no-drag group/grp flex h-[24px] shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-[12px] transition-all ${
                isDropOver
                  ? 'bg-accent/20 text-accent ring-1 ring-accent'
                  : isActive
                    ? 'bg-elev font-semibold text-ink shadow-xs ring-1 ring-line-strong/80'
                    : 'text-subtle hover:bg-hover/80 hover:text-ink'
              }`}
            >
              {hasRunning ? (
                <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-emerald-500" />
              ) : hasUnread ? (
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
              ) : (
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${isActive ? 'bg-accent' : 'bg-line-strong'}`}
                />
              )}

              {renamingGroupId === g.id ? (
                <input
                  autoFocus
                  value={renamingText}
                  onChange={(e) => setRenamingText(e.target.value)}
                  onClick={(e) => e.stopPropagation()}
                  onBlur={() => commitGroupRename(g.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') commitGroupRename(g.id);
                    if (e.key === 'Escape') setRenamingGroupId(null);
                  }}
                  className="w-24 rounded bg-app px-1 py-0 text-[12px] font-medium text-ink outline-none ring-1 ring-accent"
                />
              ) : (
                <span className="max-w-[130px] truncate">{g.name}</span>
              )}

              {itemCount > 0 && (
                <span
                  className={`rounded px-1 text-[10px] font-medium ${
                    isActive ? 'bg-accent/15 text-accent' : 'bg-hover text-faint'
                  }`}
                >
                  {itemCount}
                </span>
              )}

              {groups.length > 1 && idx < 9 && !isActive && renamingGroupId !== g.id && (
                <span className="text-[10px] text-faint">⌘{idx + 1}</span>
              )}

              {groups.length > 1 && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    closeGroup(g.id);
                  }}
                  title={`关闭 ${g.name}`}
                  className={`grid h-3.5 w-3.5 place-items-center rounded text-subtle hover:bg-active hover:text-ink ${
                    isActive ? 'opacity-70' : 'opacity-0 group-hover/grp:opacity-75'
                  }`}
                >
                  <Icon name="x" size={9} />
                </button>
              )}
            </div>
          );
        })}

        {/* `+` Create New Workspace Group (also accepts session/tab drop to spin up a new Group!) */}
        <button
          type="button"
          onClick={() => createGroup()}
          onDragOver={(e) => {
            if (!hasWorkbenchDrag(e)) return;
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = 'move';
            if (!plusDropOver) setPlusDropOver(true);
          }}
          onDragLeave={() => setPlusDropOver(false)}
          onDrop={(e) => {
            setPlusDropOver(false);
            const payload = decodeDragEvent(e);
            if (!payload) return;
            e.preventDefault();
            e.stopPropagation();
            if (payload.kind === 'session') {
              openSessionInNewGroup(payload.session, { moveFromCurrent: true });
            } else if (payload.kind === 'tab') {
              const newGid = createGroup({ activate: false });
              moveTabToGroup(payload.groupId ?? activeGroupId, payload.paneId, payload.tabId, newGid);
            }
          }}
          title="新建 Group 工作组（也可直接把会话或标签拖到这里新建 Group）"
          className={`app-no-drag flex h-[23px] shrink-0 items-center gap-1 rounded-md px-1.5 text-[11.5px] text-subtle transition-colors hover:bg-hover hover:text-ink ${
            plusDropOver ? 'bg-accent/20 text-accent ring-1 ring-accent' : ''
          }`}
        >
          <Icon name="plus" size={12} />
          <span className="hidden sm:inline">Group</span>
        </button>
      </div>

      {/* Window Drag Region on Top Edge */}
      <div
        onDoubleClick={() => getDesktopBridge()?.windowZoom()}
        className="app-drag h-full min-w-[32px] flex-1"
      />

      {/* Current Group Quick Arrangement Controls */}
      <div className="app-no-drag flex shrink-0 items-center gap-1 pr-2.5">
        {totalActiveTabs > 1 && activeLeaves.length < totalActiveTabs && (
          <button
            type="button"
            onClick={() => tileActiveGroupTabs()}
            title="将当前 Group 内的所有标签一键平铺为分屏面板"
            className="flex h-[22px] items-center gap-1 rounded-md border border-line bg-elev/70 px-2 text-[11px] font-medium text-subtle transition-colors hover:border-line-strong hover:bg-hover hover:text-ink"
          >
            平铺面板
          </button>
        )}
        {activeLeaves.length > 1 && (
          <button
            type="button"
            onClick={() => applyPreset('single')}
            title="将当前 Group 内的分屏面板合并回单栏多标签"
            className="flex h-[22px] items-center gap-1 rounded-md border border-line bg-elev/70 px-2 text-[11px] font-medium text-subtle transition-colors hover:border-line-strong hover:bg-hover hover:text-ink"
          >
            合并标签
          </button>
        )}
        <button
          type="button"
          onClick={() => openBrowser('about:blank', { split: 'horizontal', reuseExisting: true })}
          title="在右侧面板打开内置浏览器 (⌘⇧B)"
          className="grid h-6 w-6 place-items-center rounded-md text-subtle hover:bg-hover hover:text-ink"
        >
          <svg width="13.5" height="13.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
            <circle cx="12" cy="12" r="9" />
            <path d="M3.6 9h16.8M3.6 15h16.8M12 3a14.5 14.5 0 0 1 0 18M12 3a14.5 14.5 0 0 0 0 18" />
          </svg>
        </button>
        <button
          type="button"
          onClick={() => openSimulator(undefined, { split: 'horizontal', reuseExisting: true })}
          title="在右侧面板打开 iOS 模拟器 (⌘⇧I)"
          className="grid h-6 w-6 place-items-center rounded-md text-subtle hover:bg-hover hover:text-ink"
        >
          <svg width="13.5" height="13.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
            <rect x="6" y="2.5" width="12" height="19" rx="2.6" />
            <line x1="10" y1="5.5" x2="14" y2="5.5" strokeLinecap="round" />
            <circle cx="12" cy="18.3" r="0.9" fill="currentColor" stroke="none" />
          </svg>
        </button>
      </div>

      {ctxMenu &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={ctxRef}
            role="menu"
            style={{ left: ctxMenu.x, top: ctxMenu.y }}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            onContextMenu={(e) => e.preventDefault()}
            className="fixed z-[95] w-48 rounded-xl border border-line bg-elev p-1 text-[12.5px] text-ink shadow-[0_10px_28px_rgba(0,0,0,0.18)]"
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const target = groups.find((x) => x.id === ctxMenu.groupId);
                setCtxMenu(null);
                if (target) {
                  setRenamingText(target.name);
                  setRenamingGroupId(target.id);
                }
              }}
              className="flex w-full items-center rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
            >
              重命名 Group…
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const gid = ctxMenu.groupId;
                setCtxMenu(null);
                selectGroup(gid);
                tileActiveGroupTabs();
              }}
              className="flex w-full items-center rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
            >
              组内会话平铺为分屏
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const gid = ctxMenu.groupId;
                setCtxMenu(null);
                selectGroup(gid);
                applyPreset('single');
              }}
              className="flex w-full items-center rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
            >
              组内面板合并为标签
            </button>
            <div className="my-1 h-px bg-line" />
            <button
              type="button"
              role="menuitem"
              disabled={groups.length <= 1}
              onClick={() => {
                const gid = ctxMenu.groupId;
                setCtxMenu(null);
                closeOtherGroups(gid);
              }}
              className="flex w-full items-center rounded-lg px-2.5 py-1.5 text-left hover:bg-hover disabled:pointer-events-none disabled:opacity-35"
            >
              关闭其他 Group
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const gid = ctxMenu.groupId;
                setCtxMenu(null);
                closeGroup(gid);
              }}
              className="flex w-full items-center rounded-lg px-2.5 py-1.5 text-left text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40"
            >
              {groups.length > 1 ? '关闭此 Group' : '清空重置此 Group'}
            </button>
          </div>,
          document.body,
        )}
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
  const groups = useWorkbench((s) => s.groups);
  const activeGroupId = useWorkbench((s) => s.activeGroupId);
  const root = useWorkbench((s) => s.root);
  const focusedPaneId = useWorkbench((s) => s.focusedPaneId);
  const lastChatPaneId = useWorkbench((s) => s.lastChatPaneId);
  const flash = useWorkbench((s) => s.flash);
  const focusPane = useWorkbench((s) => s.focusPane);
  const selectTab = useWorkbench((s) => s.selectTab);
  const addDraftTab = useWorkbench((s) => s.addDraftTab);
  const openBrowser = useWorkbench((s) => s.openBrowser);
  const openSimulator = useWorkbench((s) => s.openSimulator);
  const closeTab = useWorkbench((s) => s.closeTab);
  const closeOtherTabs = useWorkbench((s) => s.closeOtherTabs);
  const closeTabsToLeft = useWorkbench((s) => s.closeTabsToLeft);
  const closeTabsToRight = useWorkbench((s) => s.closeTabsToRight);
  const closeAllTabs = useWorkbench((s) => s.closeAllTabs);
  const splitPane = useWorkbench((s) => s.splitPane);
  const tearOffTab = useWorkbench((s) => s.tearOffTab);
  const moveTabToPane = useWorkbench((s) => s.moveTabToPane);
  const moveTabToGroup = useWorkbench((s) => s.moveTabToGroup);
  const createGroup = useWorkbench((s) => s.createGroup);
  const updateGroupDefaults = useWorkbench((s) => s.updateGroupDefaults);
  const toggleZoom = useWorkbench((s) => s.toggleZoom);
  const closePane = useWorkbench((s) => s.closePane);
  const openSession = useWorkbench((s) => s.openSession);
  const handleDrop = useWorkbench((s) => s.handleDrop);

  const isFocused = focusedPaneId === leaf.id;
  const isMultiPane = paneCount > 1;
  const panelNumber = useMemo(
    () => Math.max(1, collectLeaves(root).findIndex((l) => l.id === leaf.id) + 1),
    [root, leaf.id],
  );
  const otherPanelsInGroup = useMemo(
    () =>
      collectLeaves(root)
        .map((l, i) => ({ id: l.id, num: i + 1 }))
        .filter((p) => p.id !== leaf.id),
    [root, leaf.id],
  );
  const otherWorkspaceGroups = useMemo(
    () => groups.filter((g) => g.id !== activeGroupId).map((g) => ({ id: g.id, name: g.name })),
    [groups, activeGroupId],
  );
  const activeGroup = useMemo(
    () => groups.find((g) => g.id === activeGroupId),
    [groups, activeGroupId],
  );
  const engineSessions = useEngine((s) => s.sessions);
  const engineTimelines = useEngine((s) => s.timelines);
  const activeGroupSessions = useMemo(() => {
    const out: Session[] = [];
    const seen = new Set<string>();
    for (const l of collectLeaves(root)) {
      for (const t of l.tabs) {
        if (!t.session) continue;
        const k = refKey(t.session);
        if (seen.has(k)) continue;
        seen.add(k);
        const s =
          engineTimelines[k]?.session ?? engineSessions[t.session.workerId]?.[t.session.sessionId];
        if (s) out.push(s);
      }
    }
    return out;
  }, [root, engineSessions, engineTimelines]);
  const chatTargetId = useMemo(
    () => resolveChatTargetLeaf(root, focusedPaneId, lastChatPaneId).id,
    [root, focusedPaneId, lastChatPaneId],
  );
  const isChatTarget = chatTargetId === leaf.id;
  const activeTab = getActiveTab(leaf);
  const activeRef = activeTab.session;
  const [flashing, setFlashing] = useState(false);

  useEffect(() => {
    if (!isMultiPane || !flash || flash.paneId !== leaf.id) return;
    setFlashing(true);
    const t = setTimeout(() => setFlashing(false), 450);
    return () => clearTimeout(t);
  }, [flash, isMultiPane, leaf.id]);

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

  void isTopLeftPane;
  void isOnTopEdge;

  return (
    <div
      onMouseDownCapture={() => {
        if (!isFocused) focusPane(leaf.id);
      }}
      data-pane-focused={isFocused ? 'true' : 'false'}
      data-chat-target={isChatTarget ? 'true' : 'false'}
      className={`relative flex h-full w-full min-h-0 min-w-0 flex-col bg-app transition-shadow duration-200 ${
        isMultiPane
          ? flashing
            ? 'ring-2 ring-inset ring-accent/75'
            : isFocused
              ? 'ring-1 ring-inset ring-accent/40'
              : isChatTarget
                ? 'ring-1 ring-inset ring-accent/20'
                : ''
          : ''
      }`}
    >
      {/* Compact 29px Panel Tab Bar inside the current Group */}
      <div
        className={`relative flex h-[29px] shrink-0 select-none items-center border-b transition-opacity duration-150 ${
          isMultiPane && !isFocused
            ? 'border-line/70 bg-side/55 opacity-70 hover:opacity-100'
            : 'border-line bg-side/90 opacity-100'
        }`}
      >
        {/* When this Group is split into multiple Panels, render a subtle Panel Drag Grip (`⠿`) to rearrange panels within the Group */}
        {isMultiPane && (
          <div
            draggable
            onDragStart={(e) => {
              encodeDragEvent(e, { kind: 'pane', paneId: leaf.id });
            }}
            onDragEnd={clearDragEvent}
            onClick={() => focusPane(leaf.id)}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              focusPane(leaf.id);
              setLayoutMenuOpen(true);
            }}
            title={`面板 ${panelNumber}（按住拖拽可在此 Group 内任意调整面板位置或交换）`}
            className={`mx-1 flex h-5 w-5 shrink-0 cursor-grab items-center justify-center rounded text-[11px] transition-colors active:cursor-grabbing ${
              isFocused ? 'text-accent hover:bg-accent/15' : 'text-subtle hover:bg-hover hover:text-ink'
            }`}
          >
            ⠿
          </div>
        )}

        {/* Panel Tabs Strip */}
        <div className="no-scrollbar flex h-full min-w-0 max-w-[calc(100%-120px)] shrink items-center overflow-x-auto">
          {leaf.tabs.map((tab, idx) => (
            <GroupTabItem
              key={tab.id}
              activeGroupId={activeGroupId}
              paneId={leaf.id}
              tab={tab}
              tabIndex={idx}
              tabCount={leaf.tabs.length}
              isActive={tab.id === activeTab.id}
              isPaneFocused={isFocused}
              isChatTarget={isChatTarget}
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
              onClose={() => {
                if (!tab.session) useNewSessionDrafts.getState().clearEntry(tab.id);
                closeTab(leaf.id, tab.id);
              }}
              onCloseOthers={() => closeOtherTabs(leaf.id, tab.id)}
              onCloseLeft={() => closeTabsToLeft(leaf.id, tab.id)}
              onCloseRight={() => closeTabsToRight(leaf.id, tab.id)}
              onCloseAll={() => closeAllTabs(leaf.id)}
              onClosePane={() => closePane(leaf.id)}
              onSplitNew={(dir) => splitPane(leaf.id, dir)}
              onTearOff={(dir) => tearOffTab(leaf.id, tab.id, dir)}
              otherPanelsInGroup={otherPanelsInGroup}
              onMergeToPanel={(destPaneId) => moveTabToPane(leaf.id, tab.id, destPaneId)}
              otherWorkspaceGroups={otherWorkspaceGroups}
              onMoveToWorkspaceGroup={(destGroupId) => moveTabToGroup(activeGroupId, leaf.id, tab.id, destGroupId)}
              onMoveToNewWorkspaceGroup={() => {
                const newGid = createGroup({ activate: false });
                moveTabToGroup(activeGroupId, leaf.id, tab.id, newGid);
              }}
              onDropAtIndex={(payload, destIndex) => handleDrop(payload, leaf.id, 'center', destIndex)}
            />
          ))}

          {/* Inline `+` button to add a new tab in this panel */}
          <button
            type="button"
            onClick={() => addDraftTab(leaf.id)}
            title="在此面板新建标签页 (⌘T)"
            className="app-no-drag ml-1 grid h-5 w-5 shrink-0 place-items-center rounded text-subtle hover:bg-hover hover:text-ink"
          >
            <Icon name="plus" size={12.5} />
          </button>
        </div>

        {/* Empty Panel Tab-Bar Drop Target */}
        <div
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
          className={`h-full min-w-[24px] flex-1 ${tailDropOver ? 'bg-accent/15' : ''}`}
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

              <button
                type="button"
                onClick={() => setPanel((p) => (p === 'ports' ? null : 'ports'))}
                title="机器监听端口与远程浏览器预览"
                className={`grid h-6 w-6 place-items-center rounded-md text-subtle hover:bg-hover hover:text-ink ${
                  panel === 'ports' ? 'bg-active text-ink' : ''
                }`}
              >
                <Icon name="globe" size={13.5} />
              </button>

              <SessionMoreMenu
                session={activeSession}
                workerId={activeRef.workerId}
                sessionId={activeRef.sessionId}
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

          {/* Quick Open Built-in Browser in Right Panel (opens remote machine's shared Chromium when viewing a remote session!) */}
          <button
            type="button"
            onClick={() => {
              if (isAuxiliaryTab(activeTab)) {
                openBrowser('about:blank', { targetPaneId: leaf.id });
              } else if (activeRef) {
                void openRemoteBrowser(activeRef.workerId);
              } else {
                openBrowser('about:blank', { targetPaneId: leaf.id });
              }
            }}
            title={
              isAuxiliaryTab(activeTab)
                ? '在此右侧面板新增浏览器标签页'
                : activeRef
                  ? '在右侧面板打开此会话所属机器的内置共享浏览器 (⌘⇧B)'
                  : '在右侧面板打开内置浏览器 (⌘⇧B)'
            }
            className="grid h-6 w-6 place-items-center rounded-md text-subtle hover:bg-hover hover:text-ink"
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
              <circle cx="12" cy="12" r="9" />
              <path d="M3.6 9h16.8M3.6 15h16.8M12 3a14.5 14.5 0 0 1 0 18M12 3a14.5 14.5 0 0 0 0 18" />
            </svg>
          </button>

          {/* Quick Open iOS Simulator in Right Panel */}
          <button
            type="button"
            onClick={() =>
              isAuxiliaryTab(activeTab)
                ? openSimulator(undefined, { targetPaneId: leaf.id })
                : openSimulator(undefined, {
                    targetPaneId: leaf.id,
                    reuseExisting: true,
                    ...(activeRef ? { split: 'horizontal' as const } : {}),
                  })
            }
            title={isAuxiliaryTab(activeTab) ? '在此右侧面板打开 iOS 模拟器标签页' : '在右侧面板打开 iOS 模拟器 (⌘⇧I)'}
            className="grid h-6 w-6 place-items-center rounded-md text-subtle hover:bg-hover hover:text-ink"
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
              <rect x="6" y="2.5" width="12" height="19" rx="2.6" />
              <line x1="10" y1="5.5" x2="14" y2="5.5" strokeLinecap="round" />
              <circle cx="12" cy="18.3" r="0.9" fill="currentColor" stroke="none" />
            </svg>
          </button>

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
                onClick={() => {
                  setLayoutMenuOpen(false);
                  if (isAuxiliaryTab(activeTab)) {
                    openBrowser('about:blank', { targetPaneId: leaf.id });
                  } else {
                    openBrowser('about:blank', {
                      targetPaneId: leaf.id,
                      reuseExisting: true,
                      ...(activeRef ? { split: 'horizontal' as const } : {}),
                    });
                  }
                }}
              >
                <span>打开内置浏览器</span>
                <span className="text-[11px] text-faint">⌘⇧B</span>
              </button>
              <button
                type="button"
                className="flex w-full items-center justify-between rounded-md px-2 py-1.5 hover:bg-hover"
                onClick={() => {
                  setLayoutMenuOpen(false);
                  if (isAuxiliaryTab(activeTab)) {
                    openSimulator(undefined, { targetPaneId: leaf.id });
                  } else {
                    openSimulator(undefined, {
                      targetPaneId: leaf.id,
                      reuseExisting: true,
                      ...(activeRef ? { split: 'horizontal' as const } : {}),
                    });
                  }
                }}
              >
                <span>打开 iOS 模拟器</span>
                <span className="text-[11px] text-faint">⌘⇧I</span>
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
        {/* Keep all BrowserPane tabs in this leaf mounted simultaneously so multi-tab `<webview>` instances stay alive across tab switches */}
        {leaf.tabs
          .filter((t) => Boolean(t.browser))
          .map((t) => (
            <div key={t.id} className={t.id === activeTab.id ? 'h-full w-full' : 'hidden'}>
              <BrowserPane
                tabId={t.id}
                url={t.browser!.url}
                workerId={t.browser!.workerId}
                onFocusPane={() => {
                  if (!isFocused) focusPane(leaf.id);
                }}
              />
            </div>
          ))}

        {activeTab.browser ? null : activeTab.file ? (
          <FilePreviewProvider
            workerId={activeTab.file.target.workerId}
            sessionId={activeTab.file.target.sessionId ?? ''}
          >
            <FileViewerPane
              key={activeTab.id}
              target={activeTab.file.target}
              onFocusPane={() => {
                if (!isFocused) focusPane(leaf.id);
              }}
            />
          </FilePreviewProvider>
        ) : activeTab.simulator ? (
          <SimulatorPane
            key={activeTab.id}
            tabId={activeTab.id}
            udid={activeTab.simulator.udid}
            onFocusPane={() => {
              if (!isFocused) focusPane(leaf.id);
            }}
          />
        ) : activeRef ? (
          <SessionView
            key={refKey(activeRef)}
            workerId={activeRef.workerId}
            sessionId={activeRef.sessionId}
            embedded
            dimComposer={isMultiPane && !isFocused}
            externalPanel={panel}
            onExternalPanelChange={setPanel}
            onOpenForked={(w, newSid) => openSession({ workerId: w, sessionId: newSid }, { split: 'horizontal' })}
            onConfigTouch={(patch) => updateGroupDefaults(activeGroupId, patch)}
          />
        ) : (
          <NewSessionView
            key={activeTab.id}
            draftKey={activeTab.id}
            embedded
            initialWorkerId={activeTab.prefill?.workerId}
            initialProjectId={activeTab.prefill?.projectId}
            groupDefaults={activeGroup?.lastDefaults}
            groupSessions={activeGroupSessions}
            onUpdateGroupDefaults={(patch) => updateGroupDefaults(activeGroupId, patch)}
            onCreated={(w, newSid) => {
              const paneId = leaf.id;
              const tabId = activeTab.id;
              useWorkbench.getState().replaceTabWithSession(paneId, tabId, {
                workerId: w,
                sessionId: newSid,
              });
            }}
          />
        )}

        {bodyDropZone && (
          <DropZonePreviewOverlay
            zone={bodyDropZone}
            panelNumber={panelNumber}
            dragKind={currentMemoryDrag?.kind ?? 'tab'}
          />
        )}
      </div>
    </div>
  );
}

function GroupTabItem({
  activeGroupId,
  paneId,
  tab,
  tabIndex,
  tabCount,
  isActive,
  isPaneFocused,
  isChatTarget,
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
  onCloseLeft,
  onCloseRight,
  onCloseAll,
  onClosePane,
  onSplitNew,
  onTearOff,
  otherPanelsInGroup,
  onMergeToPanel,
  otherWorkspaceGroups,
  onMoveToWorkspaceGroup,
  onMoveToNewWorkspaceGroup,
  onDropAtIndex,
}: {
  activeGroupId: string;
  paneId: string;
  tab: PaneTab;
  tabIndex: number;
  tabCount: number;
  isActive: boolean;
  isPaneFocused: boolean;
  isChatTarget: boolean;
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
  onCloseLeft: () => void;
  onCloseRight: () => void;
  onCloseAll: () => void;
  onClosePane: () => void;
  onSplitNew: (dir: SplitDirection) => void;
  onTearOff: (dir: SplitDirection) => void;
  otherPanelsInGroup: Array<{ id: string; num: number }>;
  onMergeToPanel: (destPaneId: string) => void;
  otherWorkspaceGroups: Array<{ id: string; name: string }>;
  onMoveToWorkspaceGroup: (destGroupId: string) => void;
  onMoveToNewWorkspaceGroup: () => void;
  onDropAtIndex: (payload: WorkbenchDragPayload, destIndex: number) => void;
}) {
  const ref = tab.session;
  const session = useEngine((s) =>
    ref ? s.timelines[refKey(ref)]?.session ?? s.sessions[ref.workerId]?.[ref.sessionId] : undefined,
  );
  const browserMachine = useEngine((s) =>
    tab.browser?.workerId ? s.machines[tab.browser.workerId] : undefined,
  );
  const saasUrl = useEngine((s) => s.saasUrl);
  const unreadMap = useUnreadMap();
  const hasUnread = Boolean(!isActive && ref && unreadMap[sessionKey(ref.workerId, ref.sessionId)]);

  const [dropSide, setDropSide] = useState<'left' | 'right' | null>(null);
  const [ctxPos, setCtxPos] = useState<{ x: number; y: number } | null>(null);
  const itemRef = useRef<HTMLDivElement>(null);
  const ctxMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!ctxPos) return;
    const onPointerDown = (ev: MouseEvent) => {
      if (!ctxMenuRef.current?.contains(ev.target as Node | null)) setCtxPos(null);
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setCtxPos(null);
    };
    const onDismiss = () => setCtxPos(null);
    window.addEventListener('mousedown', onPointerDown, true);
    window.addEventListener('keydown', onKey);
    window.addEventListener('blur', onDismiss);
    window.addEventListener('resize', onDismiss);
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('blur', onDismiss);
      window.removeEventListener('resize', onDismiss);
    };
  }, [ctxPos]);

  useEffect(() => {
    if (isActive) {
      itemRef.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    }
  }, [isActive, ref?.workerId, ref?.sessionId]);

  const browserInfo = tab.browser;
  const fileMeta = tab.file ? fileViewerTabMeta(tab.file.target) : null;
  const simInfo = tab.simulator;
  const browserHost = browserInfo
    ? (() => {
        if (browserInfo.workerId) {
          const cleanTitle = browserInfo.title?.replace(/\s*·\s*NoPear Browser$/i, '').trim();
          const label = browserMachine?.label || browserInfo.workerId;
          if (cleanTitle && cleanTitle !== 'NoPear Browser') return `${cleanTitle} (${label})`;
          return `${label} 浏览器`;
        }
        if (!browserInfo.url || browserInfo.url === 'about:blank') return '内置浏览器';
        try {
          const u = new URL(browserInfo.url);
          return browserInfo.title || u.host || browserInfo.url;
        } catch {
          return browserInfo.title || browserInfo.url;
        }
      })()
    : null;
  const title = browserHost
    ? browserHost
    : fileMeta
      ? fileMeta.title
      : simInfo
        ? simInfo.deviceName || 'iOS 模拟器'
        : session
          ? session.title || '未命名会话'
          : ref
            ? ref.sessionId.slice(0, 8)
            : '新会话';
  const canShowClose = tabCount > 1 || isMultiPane || ref !== null || isAuxiliaryTab(tab);

  return (
    <div
      ref={itemRef}
      draggable={!isRenaming}
      onDragStart={(e) => {
        if (isRenaming) {
          e.preventDefault();
          return;
        }
        encodeDragEvent(e, { kind: 'tab', paneId, tabId: tab.id, groupId: activeGroupId });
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
        e.preventDefault();
        e.stopPropagation();
        if (e.altKey && tabCount > 1) {
          onTearOff('horizontal');
          return;
        }
        const menuW = 204;
        const menuH = 290;
        const x = typeof window !== 'undefined' ? Math.min(e.clientX, Math.max(8, window.innerWidth - menuW - 8)) : e.clientX;
        const y = typeof window !== 'undefined' ? Math.min(e.clientY, Math.max(8, window.innerHeight - menuH - 8)) : e.clientY;
        setCtxPos({ x, y });
      }}
      title={
        ref
          ? `${title}（右键菜单 · 双击改名 · 拖拽排序或移至分屏边缘）`
          : fileMeta?.subtitle
            ? `${fileMeta.title} · ${fileMeta.subtitle}`
            : `${title}（右键菜单 · 拖拽可移至其他组或分屏）`
      }
      className={`app-no-drag group relative flex h-full max-w-[196px] min-w-[96px] cursor-pointer items-center gap-1.5 border-r border-line px-2.5 text-[12px] transition-colors ${
        isActive ? 'bg-app font-medium text-ink' : 'text-subtle hover:bg-hover/75 hover:text-ink'
      }`}
    >
      {/* Top 2.5px focus accent bar on active tab */}
      {isActive && (
        <span
          className={`absolute inset-x-0 top-0 h-[2.5px] ${
            !isMultiPane || isPaneFocused
              ? 'bg-accent'
              : isChatTarget
                ? 'bg-accent/60'
                : 'bg-line-strong/60'
          }`}
        />
      )}
      {/* Seamless connection covering the 1px bottom border of the tab bar */}
      {isActive && <span className="absolute inset-x-0 -bottom-px h-px bg-app" />}

      {/* Tab insertion slot indicator */}
      {dropSide === 'left' && <span className="absolute inset-y-0 left-0 z-20 w-[2.5px] bg-accent" />}
      {dropSide === 'right' && <span className="absolute inset-y-0 right-0 z-20 w-[2.5px] bg-accent" />}

      {browserInfo ? (
        <span className={`text-[11px] ${isActive ? 'text-accent' : 'text-subtle'}`}>🌐</span>
      ) : fileMeta ? (
        <span className="shrink-0 text-[11.5px] leading-none">{fileMeta.icon}</span>
      ) : simInfo ? (
        <span className="shrink-0 text-[11.5px] leading-none">📱</span>
      ) : session ? (
        (() => {
          const act = sessionActivity({ status: session.status, taskCount: session.taskCount });
          if (act === 'idle') return null;
          const tone =
            act === 'running'
              ? 'bg-emerald-500 animate-pulse'
              : act === 'background'
                ? 'bg-sky-500 animate-[pulse_3s_cubic-bezier(0.4,0,0.6,1)_infinite]'
                : 'bg-red-500';
          return (
            <span
              aria-label={SESSION_ACTIVITY_LABEL[act]}
              title={SESSION_ACTIVITY_LABEL[act]}
              className={`h-3 w-[2.5px] shrink-0 rounded-full ${tone}`}
            />
          );
        })()
      ) : !ref ? (
        <span className={`text-[11px] ${isActive ? 'text-accent' : 'text-faint'}`}>✦</span>
      ) : null}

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

      {ctxPos &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={ctxMenuRef}
            role="menu"
            data-testid="tab-context-menu"
            style={{ left: ctxPos.x, top: ctxPos.y }}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            onContextMenu={(e) => e.preventDefault()}
            className="fixed z-[90] w-48 rounded-xl border border-line bg-elev p-1 text-[12.5px] text-ink shadow-[0_10px_28px_rgba(0,0,0,0.18)]"
          >
            <button
              type="button"
              role="menuitem"
              disabled={!canShowClose}
              onClick={() => {
                setCtxPos(null);
                onClose();
              }}
              className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left hover:bg-hover disabled:pointer-events-none disabled:opacity-35"
            >
              <span>关闭标签页</span>
              <span className="text-[11px] text-faint">⌘W</span>
            </button>
            <button
              type="button"
              role="menuitem"
              disabled={tabCount <= 1}
              onClick={() => {
                setCtxPos(null);
                onCloseOthers();
              }}
              className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left hover:bg-hover disabled:pointer-events-none disabled:opacity-35"
            >
              <span>关闭其他标签页</span>
            </button>
            <button
              type="button"
              role="menuitem"
              disabled={tabIndex === 0}
              onClick={() => {
                setCtxPos(null);
                onCloseLeft();
              }}
              className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left hover:bg-hover disabled:pointer-events-none disabled:opacity-35"
            >
              <span>关闭左侧标签页</span>
            </button>
            <button
              type="button"
              role="menuitem"
              disabled={tabIndex >= tabCount - 1}
              onClick={() => {
                setCtxPos(null);
                onCloseRight();
              }}
              className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left hover:bg-hover disabled:pointer-events-none disabled:opacity-35"
            >
              <span>关闭右侧标签页</span>
            </button>
            <button
              type="button"
              role="menuitem"
              disabled={tabCount === 1 && !ref && !isAuxiliaryTab(tab)}
              onClick={() => {
                setCtxPos(null);
                onCloseAll();
              }}
              className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left hover:bg-hover disabled:pointer-events-none disabled:opacity-35"
            >
              <span>关闭全部标签页</span>
            </button>

            {ref && (
              <>
                <div className="my-1 h-px bg-line" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setCtxPos(null);
                    onStartRename(session?.title ?? '');
                  }}
                  className="flex w-full items-center rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
                >
                  重命名会话…
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setCtxPos(null);
                    const url = buildSessionUrl({ saasUrl, workerId: ref.workerId, sessionId: ref.sessionId });
                    void navigator.clipboard?.writeText(url);
                  }}
                  className="flex w-full items-center rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
                >
                  复制对话链接
                </button>
              </>
            )}

            <div className="my-1 h-px bg-line" />
            {tabCount > 1 ? (
              <>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setCtxPos(null);
                    onTearOff('horizontal');
                  }}
                  className="flex w-full items-center rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
                >
                  在本 Group 右侧拆出面板
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setCtxPos(null);
                    onTearOff('vertical');
                  }}
                  className="flex w-full items-center rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
                >
                  在本 Group 下方拆出面板
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setCtxPos(null);
                    onSplitNew('horizontal');
                  }}
                  className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
                >
                  <span>在本 Group 右侧新建面板</span>
                  <span className="text-[11px] text-faint">⌘D</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setCtxPos(null);
                    onSplitNew('vertical');
                  }}
                  className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
                >
                  <span>在本 Group 下方新建面板</span>
                  <span className="text-[11px] text-faint">⌘⇧D</span>
                </button>
              </>
            )}

            {otherPanelsInGroup.map((p) => (
              <button
                key={p.id}
                type="button"
                role="menuitem"
                onClick={() => {
                  setCtxPos(null);
                  onMergeToPanel(p.id);
                }}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
              >
                <span>合并到本 Group 面板 {p.num}</span>
              </button>
            ))}

            <div className="my-1 h-px bg-line" />
            {otherWorkspaceGroups.map((g) => (
              <button
                key={g.id}
                type="button"
                role="menuitem"
                onClick={() => {
                  setCtxPos(null);
                  onMoveToWorkspaceGroup(g.id);
                }}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left font-medium text-accent hover:bg-hover"
              >
                <span className="truncate">移入 {g.name}</span>
              </button>
            ))}
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setCtxPos(null);
                onMoveToNewWorkspaceGroup();
              }}
              className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
            >
              <span>移到新的 Group</span>
            </button>

            {isMultiPane && (
              <>
                <div className="my-1 h-px bg-line" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setCtxPos(null);
                    onClosePane();
                  }}
                  className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40"
                >
                  <span>关闭此面板</span>
                  <span className="text-[11px] opacity-75">⌘⇧W</span>
                </button>
              </>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}

function DropZonePreviewOverlay({
  zone,
  panelNumber,
  dragKind,
}: {
  zone: PaneDropZone;
  panelNumber: number;
  dragKind: WorkbenchDragPayload['kind'];
}) {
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
      ? '在本 Group 左侧分出面板'
      : zone === 'right'
        ? '在本 Group 右侧分出面板'
        : zone === 'top'
          ? '在本 Group 上方分出面板'
          : zone === 'bottom'
            ? '在本 Group 下方分出面板'
            : '';

  return (
    <div className="pointer-events-none absolute inset-0 z-40">
      <div
        className={`absolute grid place-items-center rounded-xl border-2 border-accent bg-accent/14 transition-all duration-100 ${posClass}`}
      >
        {zone === 'center' || zone === 'swap' ? (
          dragKind === 'pane' ? (
            <div className="flex flex-col items-center gap-2.5">
              <span
                className={`rounded-full px-3.5 py-1.5 text-xs font-semibold shadow-sm ${
                  zone === 'center' ? 'bg-accent text-white' : 'border border-line bg-elev/90 text-subtle'
                }`}
              >
                合并标签到面板 {panelNumber}
              </span>
              <span
                className={`rounded-full px-3.5 py-1.5 text-xs font-semibold shadow-sm ${
                  zone === 'swap' ? 'bg-accent text-white' : 'border border-line bg-elev/90 text-subtle'
                }`}
              >
                与面板 {panelNumber} 交换位置
              </span>
            </div>
          ) : (
            <span className="rounded-full bg-accent px-3.5 py-1.5 text-xs font-semibold text-white shadow-sm">
              放入此面板标签页
            </span>
          )
        ) : (
          <span className="rounded-full bg-accent px-3.5 py-1.5 text-xs font-semibold text-white shadow-sm">
            {label}
          </span>
        )}
      </div>
    </div>
  );
}
