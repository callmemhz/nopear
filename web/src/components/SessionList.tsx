import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useLocation, useNavigate, useParams } from '@tanstack/react-router';
import type { Session } from '@nopear/protocol';
import { sessionKey } from '@nopear/protocol';
import { engine, useEngine } from '../engine';
import { isDesktopApp } from '../lib/desktop';
import { relativeTime } from '../lib/format';
import { clearUnreadFor, useUnreadMap, type UnreadEntry } from '../lib/notifications';
import {
  buildSessionForest,
  buildSessionUrl,
  filterSessions,
  groupSessions,
  groupSessionsByWorkbenchGroups,
  loadCollapsed,
  matchesSearch,
  saveCollapsed,
  sessionActivity,
  SESSION_ACTIVITY_LABEL,
  UNGROUPED,
  UNOPENED_GROUP,
  type SessionActivity,
  type SessionFilter,
  type SessionGroup,
  type SessionTreeNode,
  type WorkbenchGroupRef,
} from '@nopear/core';
import { reportError } from '../routes/root';
import { clearDragEvent, decodeDragEvent, encodeDragEvent, hasWorkbenchDrag } from '../workbench/DesktopWorkbench';
import { collectLeaves, getActiveTab, resolveChatTargetLeaf, sameRef, useWorkbench } from '../workbench/splitTree';
import { Icon } from './Icons';

export type { SessionFilter } from '@nopear/core';
export type SessionDensity = 'compact' | 'detailed';
export type SessionSortMode = 'group' | 'project' | 'time';
/** Project filter values: '' = any project, NO_PROJECT = untagged sessions, else a project id. */
export const NO_PROJECT = UNGROUPED;
const COLLAPSED_KEY = 'nopear.sidebarCollapsed';
const PARENT_COLLAPSED_KEY = 'nopear.collapsedParentSessions.v1';
const GROUP_PAGE_SIZE = 10;
const GROUP_PAGE_STEP = 20;
const FLAT_PAGE_SIZE = 30;
const FLAT_PAGE_STEP = 30;

const DOT: Record<SessionActivity, string> = {
  running: 'bg-emerald-500 animate-pulse',
  // background subagents: a calmer, slower light than the agent's own turn
  background: 'bg-sky-500 animate-[pulse_3s_cubic-bezier(0.4,0,0.6,1)_infinite]',
  error: 'bg-red-500',
  idle: 'border border-line-strong',
};
/** Session status light. Pass `taskCount` so a session whose turn ended while its background tasks run still glows. */
export function StatusDot({ status, taskCount, className = '' }: { status: Session['status']; taskCount?: number; className?: string }) {
  const a = sessionActivity({ status, taskCount });
  return <span aria-label={SESSION_ACTIVITY_LABEL[a]} title={SESSION_ACTIVITY_LABEL[a]} data-activity={a} className={`inline-block h-2 w-2 shrink-0 rounded-full ${DOT[a]} ${className}`} />;
}

/** Flat filtered list split into pinned / rest (home page). */
export function useSessionList(filter: SessionFilter, project = '') {
  const sessions = useEngine((s) => s.sessions);
  const list = filterSessions(Object.values(sessions).flatMap((m) => Object.values(m)), filter, project);
  return { pinned: list.filter((s) => s.pinned && filter !== 'archived'), rest: list.filter((s) => !s.pinned || filter === 'archived') };
}

const ls = (): Storage | undefined => (typeof localStorage === 'undefined' ? undefined : localStorage);
/** Collapsed sidebar groups, persisted in localStorage. */
export function useCollapsedGroups() {
  const [collapsed, setCollapsed] = useState(() => loadCollapsed(ls(), COLLAPSED_KEY));
  const toggle = useCallback((id: string) => setCollapsed((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    saveCollapsed(ls(), COLLAPSED_KEY, next);
    return next;
  }), []);
  return { collapsed, toggle };
}

const STATUS_BAR: Record<Exclude<SessionActivity, 'idle'>, string> = {
  running: 'bg-emerald-500 animate-pulse',
  background: 'bg-sky-500 animate-[pulse_3s_cubic-bezier(0.4,0,0.6,1)_infinite]',
  error: 'bg-red-500',
};

const actionBtn = 'grid h-6 w-6 place-items-center rounded-md text-subtle hover:bg-active hover:text-ink';

function Row({
  s,
  density,
  showAgentBadge = false,
  hideOwnerGroupBadge = false,
  unread,
  isChild = false,
  crossMachine = false,
  projectName,
  descendantCount = 0,
  hasActiveDescendant = false,
  childrenCollapsed = false,
  onToggleChildren,
  onSelect,
}: {
  s: Session;
  density: SessionDensity;
  showAgentBadge?: boolean;
  hideOwnerGroupBadge?: boolean;
  unread?: UnreadEntry;
  isChild?: boolean;
  crossMachine?: boolean;
  projectName?: string;
  descendantCount?: number;
  hasActiveDescendant?: boolean;
  childrenCollapsed?: boolean;
  onToggleChildren?: () => void;
  onSelect?: () => void;
}) {
  const desktop = isDesktopApp();
  const params = useParams({ strict: false }) as { sessionId?: string; workerId?: string };
  const navigate = useNavigate();
  const pathname = useLocation({ select: (l) => l.pathname });
  const wbGroups = useWorkbench((w) => (desktop ? w.groups : null));
  const wbActiveGroupId = useWorkbench((w) => (desktop ? w.activeGroupId : ''));
  const wbRoot = useWorkbench((w) => (desktop ? w.root : null));
  const wbFocusId = useWorkbench((w) => (desktop ? w.focusedPaneId : ''));
  const wbLastChatId = useWorkbench((w) => (desktop ? w.lastChatPaneId : null));
  const saasUrl = useEngine((st) => st.saasUrl);
  const label = useEngine((st) => st.machines[s.workerId]?.label ?? s.workerId);
  const [ctxPos, setCtxPos] = useState<{ x: number; y: number } | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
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

  const ref = { workerId: s.workerId, sessionId: s.id };
  let active = params.sessionId === s.id && (params.workerId === undefined || params.workerId === s.workerId);
  let openInOtherPane = false;
  let ownerGroupName: string | null = null;
  let ownerIsActiveGroup = false;
  const activeGroupName = useMemo(
    () => wbGroups?.find((g) => g.id === wbActiveGroupId)?.name ?? 'Group 1',
    [wbGroups, wbActiveGroupId],
  );
  const allLeaves = useMemo(() => (desktop && wbRoot ? collectLeaves(wbRoot) : []), [desktop, wbRoot]);

  if (desktop && wbRoot && allLeaves.length > 0) {
    const isOnWorkbench = pathname === '/' || pathname === '/new' || pathname.startsWith('/s/');
    const targetLeaf = resolveChatTargetLeaf(wbRoot, wbFocusId, wbLastChatId);
    const targetRef = getActiveTab(targetLeaf).session;
    active = isOnWorkbench && sameRef(targetRef, ref);
    if (isOnWorkbench) {
      const openInActiveGroup = allLeaves.some((l) => l.tabs.some((t) => sameRef(t.session, ref)));
      if (!active && openInActiveGroup) {
        openInOtherPane = true;
      }
      if (wbGroups && wbGroups.length > 1) {
        if (openInActiveGroup) {
          ownerGroupName = activeGroupName;
          ownerIsActiveGroup = true;
        } else {
          const otherGrp = wbGroups.find(
            (g) =>
              g.id !== wbActiveGroupId &&
              collectLeaves(g.root).some((l) => l.tabs.some((t) => sameRef(t.session, ref))),
          );
          if (otherGrp) ownerGroupName = otherGrp.name;
        }
      }
    }
  }

  const commitInlineRename = () => {
    const typed = renaming?.trim();
    setRenaming(null);
    if (typed && typed !== s.title) {
      engine.updateSession(s.workerId, s.id, { title: typed }).catch(reportError);
    }
  };

  const openInWorkbench = (opts?: {
    split?: 'horizontal' | 'vertical';
    targetPaneId?: string;
    newTab?: boolean;
    replaceActive?: boolean;
    moveFromOtherPanes?: boolean;
  }) => {
    setCtxPos(null);
    clearUnreadFor(s.workerId, s.id);
    useWorkbench.getState().openSession(ref, opts);
    if (pathname !== '/') void navigate({ to: '/' });
    onSelect?.();
  };

  const toggle = (patch: { pinned?: boolean; starred?: boolean; archived?: boolean }) => (e: React.MouseEvent) => {
    e.preventDefault(); e.stopPropagation();
    engine.updateSession(s.workerId, s.id, patch).catch(reportError);
  };
  const baseTip = [s.title || '未命名会话', [projectName, label, s.preview].filter(Boolean).join(' · ')].filter(Boolean).join('\n');
  const tip = desktop
    ? `${baseTip}\n(单击：已打开则直接跳转，未打开则新建标签 · ⌘单击分屏 · 右键更多)`
    : baseTip;
  const previewText = (s.recap || s.preview || '').replace(/\s+/g, ' ').trim();
  const detailed = density === 'detailed';
  const activity = sessionActivity({ status: s.status, taskCount: s.taskCount });
  const barTone =
    activity !== 'idle'
      ? STATUS_BAR[activity]
      : childrenCollapsed && hasActiveDescendant
        ? STATUS_BAR.running
        : active
          ? 'bg-accent'
          : openInOtherPane
            ? 'bg-accent/45'
            : '';
  return (
    <>
    <Link
      to={desktop ? '/' : '/s/$workerId/$sessionId'}
      params={desktop ? undefined : { workerId: s.workerId, sessionId: s.id }}
      draggable={desktop && renaming === null}
      onDragStart={desktop ? (e) => encodeDragEvent(e, { kind: 'session', session: ref }) : undefined}
      onDragEnd={desktop ? clearDragEvent : undefined}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        const menuW = 224;
        const menuH = desktop ? 340 : 220;
        const x = typeof window !== 'undefined' ? Math.min(e.clientX, Math.max(8, window.innerWidth - menuW - 8)) : e.clientX;
        const y = typeof window !== 'undefined' ? Math.min(e.clientY, Math.max(8, window.innerHeight - menuH - 8)) : e.clientY;
        setCtxPos({ x, y });
      }}
      onClick={(e) => {
        if (renaming !== null) {
          e.preventDefault();
          return;
        }
        if (desktop) {
          e.preventDefault();
          clearUnreadFor(s.workerId, s.id);
          const split = e.metaKey ? (e.altKey ? 'vertical' : 'horizontal') : undefined;
          useWorkbench.getState().openSession(ref, {
            split,
            replaceActive: !split && e.shiftKey,
          });
          if (pathname !== '/') void navigate({ to: '/' });
        }
        onSelect?.();
      }}
      title={tip}
      aria-current={active ? 'page' : undefined}
      data-unread={unread ? unread.kind : undefined}
      data-density={density}
      className={`group/row relative flex flex-col justify-center rounded-lg pl-2.5 pr-1.5 text-[14px] md:text-[13.5px] transition-colors ${
        detailed ? 'py-1.5' : 'h-10 md:h-8'
      } ${active ? 'bg-active font-medium text-ink' : openInOtherPane ? 'bg-accent-soft/40 text-ink hover:bg-hover' : unread ? 'text-ink hover:bg-hover' : 'text-ink/85 hover:bg-hover'}`}
    >
      {barTone && (
        <span
          data-testid="session-status-bar"
          data-activity={activity}
          aria-label={SESSION_ACTIVITY_LABEL[activity]}
          title={SESSION_ACTIVITY_LABEL[activity]}
          className={`absolute inset-y-1.5 left-0 w-[2.5px] rounded-full ${barTone}`}
        />
      )}
      <div className="flex w-full items-center gap-1.5">
        {descendantCount > 0 && onToggleChildren ? (
          <button
            type="button"
            data-testid="toggle-child-sessions"
            aria-label={childrenCollapsed ? `展开 ${descendantCount} 个子会话` : '折叠子会话'}
            aria-expanded={!childrenCollapsed}
            title={childrenCollapsed ? `展开 ${descendantCount} 个子会话` : '折叠子会话树'}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onToggleChildren();
            }}
            className="grid h-4 w-4 shrink-0 place-items-center rounded text-subtle hover:bg-active hover:text-ink"
          >
            <Icon name="chevronRight" size={11} className={`transition-transform ${childrenCollapsed ? '' : 'rotate-90'}`} />
          </button>
        ) : (
          isChild && <span className="shrink-0 text-[11px] text-faint" aria-hidden="true">↳</span>
        )}
        {isChild && s.linkName && (
          <span className="max-w-[76px] shrink-0 truncate rounded bg-accent/12 px-1 py-0.2 font-mono text-[10px] font-medium text-accent" title={`关联子卡标识: #${s.linkName}`}>
            #{s.linkName}
          </span>
        )}
        {showAgentBadge && s.runtime && s.runtime !== 'pi' && (
          <span className="shrink-0 rounded bg-active px-1 py-0.5 text-[10px] font-medium uppercase text-subtle" title={`引擎: ${s.runtime}`}>
            {s.runtime === 'claude' ? 'CC' : s.runtime === 'codex' ? 'CX' : s.runtime === 'agy' ? 'AGY' : 'GK'}
          </span>
        )}
        {crossMachine && (
          <span className="shrink-0 rounded bg-active px-1 py-0.5 text-[10px] text-subtle" title={`跨机器子会话 · ${label}`}>
            {label}
          </span>
        )}
        {renaming !== null ? (
          <input
            autoFocus
            value={renaming}
            onChange={(e) => setRenaming(e.target.value)}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
            }}
            onBlur={commitInlineRename}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                commitInlineRename();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                setRenaming(null);
              }
            }}
            className="min-w-0 flex-1 rounded bg-elev px-1.5 py-0.5 text-[13px] text-ink outline-none ring-1 ring-accent"
          />
        ) : (
          <span className={`flex min-w-0 flex-1 items-center gap-1 ${unread ? 'font-semibold' : ''}`}>
            <span className="truncate">{s.title.replace(/^🎯\s*/, '') || '未命名会话'}</span>
          </span>
        )}
        {childrenCollapsed && descendantCount > 0 && (
          <span
            data-testid="collapsed-descendant-badge"
            className={`inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.2 text-[10px] font-medium ${
              hasActiveDescendant
                ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                : 'bg-active text-subtle'
            }`}
            title={`包含 ${descendantCount} 个关联子会话${hasActiveDescendant ? '（运行中）' : ''}`}
          >
            {hasActiveDescendant && <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />}
            <span>+{descendantCount}</span>
          </span>
        )}
        {!hideOwnerGroupBadge && ownerGroupName !== null && (
          <span
            className={`max-w-[68px] shrink-0 truncate rounded px-1 py-0.2 text-[9.5px] font-semibold group-hover/row:hidden ${
              ownerIsActiveGroup ? 'bg-accent/15 text-accent' : 'bg-hover text-subtle'
            }`}
            title={`位于 ${ownerGroupName}`}
          >
            {ownerGroupName}
          </span>
        )}
        {s.promptCount > 0 && <span className="chip bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300">待答 {s.promptCount}</span>}
        {unread && (
          <span
            className="h-2 w-2 shrink-0 rounded-full bg-accent group-focus-within/row:hidden group-hover/row:hidden"
            title={unread.kind === 'session.error' ? '任务出错（未读）' : unread.kind === 'prompt' ? '需要确认（未读）' : '任务已完成（未读）'}
            aria-label="未读"
          />
        )}
        {s.starred && <Icon name="star" size={12} className="fill-amber-400 text-amber-400 group-hover/row:hidden" />}
        <span className="shrink-0 text-[11px] text-faint group-focus-within/row:hidden group-hover/row:hidden">{relativeTime(s.lastActivityAt)}</span>
        <span className="hidden shrink-0 items-center group-focus-within/row:flex group-hover/row:flex">
          <button title={s.pinned ? '取消置顶' : '置顶'} aria-label={s.pinned ? '取消置顶' : '置顶'} className={actionBtn} onClick={toggle({ pinned: !s.pinned })}>
            <Icon name="pin" size={13} className={s.pinned ? 'fill-current' : ''} />
          </button>
          <button title={s.starred ? '取消星标' : '星标'} aria-label={s.starred ? '取消星标' : '星标'} className={actionBtn} onClick={toggle({ starred: !s.starred })}>
            <Icon name="star" size={13} className={s.starred ? 'fill-amber-400 text-amber-400' : ''} />
          </button>
          <button title={s.archived ? '取消归档' : '归档'} aria-label={s.archived ? '取消归档' : '归档'} className={actionBtn} onClick={toggle({ archived: !s.archived })}>
            <Icon name={s.archived ? 'unarchive' : 'archive'} size={13} />
          </button>
        </span>
      </div>
      {detailed && (
        <div data-testid="session-detail-line" className={`mt-0.5 flex items-center gap-1 text-[11.5px] text-faint ${isChild ? 'pl-3.5' : ''}`}>
          {projectName && (
            <>
              <span className="shrink-0 font-medium text-subtle" title="项目">{projectName}</span>
              <span className="shrink-0">·</span>
            </>
          )}
          <span className="shrink-0 font-medium text-subtle" title="机器">{label}</span>
          {previewText && (
            <>
              <span className="shrink-0">·</span>
              <span className="min-w-0 flex-1 truncate">{previewText}</span>
            </>
          )}
        </div>
      )}
    </Link>
    {ctxPos &&
      typeof document !== 'undefined' &&
      createPortal(
        <div
          ref={ctxMenuRef}
          role="menu"
          data-testid="sidebar-session-context-menu"
          style={{ left: ctxPos.x, top: ctxPos.y }}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
          className="fixed z-[90] w-56 rounded-xl border border-line bg-elev p-1 text-[12.5px] text-ink shadow-[0_10px_28px_rgba(0,0,0,0.18)]"
        >
          {desktop ? (
            <>
              <div className="px-2.5 py-1 text-[10.5px] font-medium text-faint">
                当前 Group：{activeGroupName}
              </div>
              <button
                type="button"
                role="menuitem"
                onClick={() => openInWorkbench()}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
              >
                <span>在新标签页打开（已开则跳转）</span>
                <span className="text-[11px] text-faint">单击</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => openInWorkbench({ split: 'horizontal' })}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
              >
                <span>在右侧新建面板打开</span>
                <span className="text-[11px] text-faint">⌘单击</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => openInWorkbench({ split: 'vertical' })}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
              >
                <span>在下方新建面板打开</span>
                <span className="text-[11px] text-faint">⌘⌥单击</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const targetLeaf = wbRoot ? resolveChatTargetLeaf(wbRoot, wbFocusId, wbLastChatId) : undefined;
                  openInWorkbench({
                    targetPaneId: targetLeaf?.id,
                    replaceActive: true,
                    moveFromOtherPanes: true,
                  });
                }}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-subtle hover:bg-hover hover:text-ink"
              >
                <span>替换当前标签页打开</span>
                <span className="text-[11px] text-faint">⇧单击</span>
              </button>

              <div className="my-1 h-px bg-line" />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setCtxPos(null);
                  clearUnreadFor(s.workerId, s.id);
                  useWorkbench.getState().openSessionInNewGroup(ref, { moveFromCurrent: false });
                  if (pathname !== '/') void navigate({ to: '/' });
                  onSelect?.();
                }}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left font-medium text-accent hover:bg-hover"
              >
                <span>在新的 Group 打开</span>
              </button>
              {wbGroups &&
                wbGroups
                  .filter((g) => g.id !== wbActiveGroupId)
                  .map((g) => (
                    <button
                      key={g.id}
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setCtxPos(null);
                        clearUnreadFor(s.workerId, s.id);
                        useWorkbench.getState().moveSessionToGroup(ref, g.id);
                        if (pathname !== '/') void navigate({ to: '/' });
                        onSelect?.();
                      }}
                      className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
                    >
                      <span className="truncate">放入 {g.name}</span>
                    </button>
                  ))}
            </>
          ) : (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setCtxPos(null);
                window.open(`/s/${encodeURIComponent(s.workerId)}/${encodeURIComponent(s.id)}`, '_blank', 'noopener');
              }}
              className="flex w-full items-center rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
            >
              在新浏览器标签页打开
            </button>
          )}

          <div className="my-1 h-px bg-line" />
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setCtxPos(null);
              setRenaming(s.title ?? '');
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
              const url = buildSessionUrl({ saasUrl, workerId: s.workerId, sessionId: s.id });
              void navigator.clipboard?.writeText(url);
            }}
            className="flex w-full items-center rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
          >
            复制对话链接
          </button>

          <div className="my-1 h-px bg-line" />
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setCtxPos(null);
              engine.updateSession(s.workerId, s.id, { pinned: !s.pinned }).catch(reportError);
            }}
            className="flex w-full items-center rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
          >
            {s.pinned ? '取消置顶' : '置顶会话'}
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setCtxPos(null);
              engine.updateSession(s.workerId, s.id, { starred: !s.starred }).catch(reportError);
            }}
            className="flex w-full items-center rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
          >
            {s.starred ? '取消星标' : '设为星标'}
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setCtxPos(null);
              engine.updateSession(s.workerId, s.id, { archived: !s.archived }).catch(reportError);
            }}
            className="flex w-full items-center rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
          >
            {s.archived ? '取消归档' : '归档会话'}
          </button>
        </div>,
        document.body,
      )}
    </>
  );
}

function SectionHeader({ name, count, unreadCount = 0, collapsed, archived = false, isActiveGroup = false, newTitle, onToggle, onNew, onArchiveToggle }: {
  name: string; count?: number; unreadCount?: number; collapsed?: boolean; archived?: boolean; isActiveGroup?: boolean; newTitle?: string;
  onToggle?: () => void; onNew?: () => void; onArchiveToggle?: () => void;
}) {
  const label = (
    <>
      {onToggle && <Icon name="chevronRight" size={12} className={`transition-transform ${collapsed ? '' : 'rotate-90'}`} />}
      {isActiveGroup && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" title="当前所在 Group" />}
      <span className={`truncate ${isActiveGroup ? 'text-ink' : ''}`}>{name}</span>
      {count !== undefined && <span className="font-normal text-faint">{count}</span>}
      {unreadCount > 0 && (
        <span className="ml-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-accent px-1 text-[10px] font-semibold leading-none text-white" title={`${unreadCount} 个未读`}>
          {unreadCount}
        </span>
      )}
    </>
  );
  const hoverBtn = 'grid h-7 w-7 md:h-6 md:w-6 place-items-center rounded-md text-subtle hover:bg-hover hover:text-ink focus:opacity-100 group-hover/hdr:opacity-100 [@media(hover:hover)]:opacity-0';
  return (
    <div className="group/hdr flex h-7 items-center gap-0.5 pl-2 pr-1 pt-2">
      {onToggle ? (
        <button className="flex min-w-0 flex-1 items-center gap-1 text-left text-[12px] font-medium text-subtle hover:text-ink"
          aria-expanded={!collapsed} title={collapsed ? '展开' : '折叠'} onClick={onToggle}>{label}</button>
      ) : (
        <div className="flex min-w-0 flex-1 items-center gap-1 text-[12px] font-medium text-subtle">{label}</div>
      )}
      {onArchiveToggle && (
        <button
          type="button"
          className={archived
            ? 'grid h-7 w-7 md:h-6 md:w-6 place-items-center rounded-md text-subtle opacity-65 hover:bg-hover hover:text-ink hover:opacity-100 focus:opacity-100 group-hover/hdr:opacity-100'
            : hoverBtn}
          title={archived ? `取消归档项目「${name}」` : `归档项目「${name}」`}
          aria-label={archived ? `取消归档项目「${name}」` : `归档项目「${name}」`}
          onClick={onArchiveToggle}
        >
          <Icon name={archived ? 'unarchive' : 'archive'} size={13} />
        </button>
      )}
      {onNew && (
        <button type="button" className={hoverBtn}
          title={newTitle ?? `在「${name}」新建会话`} aria-label={newTitle ?? `在「${name}」新建会话`} onClick={onNew}>
          <Icon name="plus" size={14} />
        </button>
      )}
    </div>
  );
}

/** Sidebar sessions: grouped by desktop Workbench Group (`sortMode="group"`), by project (`"project"`), or flat chronological (`"time"`). */
export function SessionList({ filter, project = '', query = '', density = 'compact', sortMode = 'project', showAgentBadge = false, onNewInProject, onSelect }: {
  filter: SessionFilter; project?: string; query?: string; density?: SessionDensity; sortMode?: SessionSortMode; showAgentBadge?: boolean;
  onNewInProject?: (projectId: string, recentWorkers: string[]) => void; onSelect?: () => void;
}) {
  const desktop = isDesktopApp();
  const navigate = useNavigate();
  const wbGroups = useWorkbench((w) => (desktop ? w.groups : null));
  const wbActiveGroupId = useWorkbench((w) => (desktop ? w.activeGroupId : ''));
  const effectiveSortMode: SessionSortMode = sortMode === 'group' && (!desktop || !wbGroups) ? 'project' : sortMode;
  const sessions = useEngine((s) => s.sessions);
  const projects = useEngine((s) => s.projects);
  const unread = useUnreadMap();
  const { collapsed, toggle } = useCollapsedGroups();
  const [collapsedParents, setCollapsedParents] = useState(() => loadCollapsed(ls(), PARENT_COLLAPSED_KEY));
  const toggleParent = useCallback((key: string) => setCollapsedParents((prev) => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key); else next.add(key);
    saveCollapsed(ls(), PARENT_COLLAPSED_KEY, next);
    return next;
  }), []);
  const [limits, setLimits] = useState<Record<string, number>>({});
  const [flatLimit, setFlatLimit] = useState(FLAT_PAGE_SIZE);
  const [showArchivedProjects, setShowArchivedProjects] = useState(false);
  const [dropGroupId, setDropGroupId] = useState<string | null>(null);
  const allSessions = useMemo(() => Object.values(sessions).flatMap((m) => Object.values(m)), [sessions]);
  const wbGroupRefs = useMemo<WorkbenchGroupRef[]>(() => {
    if (!desktop || !wbGroups) return [];
    return wbGroups.map((g) => {
      const seen = new Set<string>();
      const sessionKeys: string[] = [];
      for (const leaf of collectLeaves(g.root)) {
        for (const tab of leaf.tabs) {
          if (!tab.session) continue;
          const k = sessionKey(tab.session.workerId, tab.session.sessionId);
          if (!seen.has(k)) {
            seen.add(k);
            sessionKeys.push(k);
          }
        }
      }
      return { id: g.id, name: g.name, sessionKeys };
    });
  }, [desktop, wbGroups]);
  const byWbGroup = useMemo(
    () => (effectiveSortMode === 'group'
      ? groupSessionsByWorkbenchGroups(allSessions, wbGroupRefs, { filter, project, query })
      : { groups: [] as SessionGroup[], pinned: [] as Session[], unopened: [] as Session[] }),
    [effectiveSortMode, allSessions, wbGroupRefs, filter, project, query],
  );
  const grouped = useMemo(
    () => (effectiveSortMode === 'project'
      ? groupSessions(allSessions, projects, { filter, project, query })
      : { pinned: [] as Session[], groups: [] as SessionGroup[], archivedGroups: [] as SessionGroup[] }),
    [effectiveSortMode, allSessions, projects, filter, project, query]);
  const flat = useMemo(() => {
    if (effectiveSortMode !== 'time') return { pinned: [] as Session[], rest: [] as Session[] };
    const list = filterSessions(allSessions, filter, project).filter((s) => matchesSearch(s, query));
    return {
      pinned: filter === 'archived' ? [] : list.filter((s) => s.pinned),
      rest: filter === 'archived' ? list : list.filter((s) => !s.pinned),
    };
  }, [effectiveSortMode, allSessions, filter, project, query]);
  const pinned = effectiveSortMode === 'time' ? flat.pinned : effectiveSortMode === 'group' ? byWbGroup.pinned : grouped.pinned;
  const { groups, archivedGroups } = grouped;
  const { nodeByKey, nestedChildKeys } = useMemo(() => {
    const all: Session[] = effectiveSortMode === 'time'
      ? [...flat.pinned, ...flat.rest]
      : effectiveSortMode === 'group'
        ? [
            ...byWbGroup.groups.flatMap((g) => g.sessions),
            ...byWbGroup.pinned,
            ...byWbGroup.unopened,
          ]
        : [
            ...grouped.pinned,
            ...grouped.groups.flatMap((g) => g.sessions),
            ...grouped.archivedGroups.flatMap((g) => g.sessions),
          ];
    const forest = buildSessionForest(all);
    const byKey = new Map<string, SessionTreeNode>();
    const nested = new Set<string>();
    const indexNodes = (nodes: readonly SessionTreeNode[]) => {
      for (const n of nodes) {
        byKey.set(n.key, n);
        if (n.depth > 0) nested.add(n.key);
        if (n.children.length > 0) indexNodes(n.children);
      }
    };
    indexNodes(forest);
    return { nodeByKey: byKey, nestedChildKeys: nested };
  }, [effectiveSortMode, flat, byWbGroup, grouped]);
  const searching = query.trim() !== '';
  const archivedOpen = searching || showArchivedProjects;

  const renderTree = (s: Session, nodeOverride?: SessionTreeNode): React.ReactNode => {
    const k = sessionKey(s.workerId, s.id);
    const node = nodeOverride ?? nodeByKey.get(k);
    const kids = node?.children ?? [];
    const depth = node?.depth ?? 0;
    const isCollapsed = !searching && kids.length > 0 && collapsedParents.has(k);
    const projectName = (effectiveSortMode === 'time' || effectiveSortMode === 'group') && s.projectId ? projects[s.projectId]?.name : undefined;
    return (
      <div key={k}>
        <Row
          s={s}
          density={density}
          showAgentBadge={showAgentBadge}
          hideOwnerGroupBadge={effectiveSortMode === 'group'}
          unread={unread[k]}
          isChild={depth > 0}
          crossMachine={Boolean(node?.crossMachine)}
          projectName={projectName}
          descendantCount={node?.descendantCount ?? 0}
          hasActiveDescendant={Boolean(node?.hasActiveDescendant)}
          childrenCollapsed={isCollapsed}
          onToggleChildren={kids.length > 0 ? () => toggleParent(k) : undefined}
          onSelect={onSelect}
        />
        {kids.length > 0 && !isCollapsed && (
          <div className="ml-3 border-l border-line/70 pl-1.5" data-testid="child-sessions">
            {kids.map((c) => renderTree(c.session, c))}
          </div>
        )}
      </div>
    );
  };

  const empty = effectiveSortMode === 'time'
    ? pinned.length + flat.rest.length === 0
    : effectiveSortMode === 'group'
      ? byWbGroup.groups.length + byWbGroup.pinned.length + byWbGroup.unopened.length === 0
      : pinned.length + groups.length + archivedGroups.length === 0;
  if (empty) {
    return <p className="muted px-3 py-6 text-center text-xs">{searching ? '没有匹配的会话' : filter === 'archived' ? '没有归档的会话' : filter === 'starred' ? '没有星标会话' : '还没有会话'}</p>;
  }

  if (effectiveSortMode === 'group') {
    const unopenedTop = byWbGroup.unopened.filter((s) => !nestedChildKeys.has(sessionKey(s.workerId, s.id)));
    const unopenedShut = !searching && collapsed.has(UNOPENED_GROUP);
    const unopenedLimit = searching ? unopenedTop.length : (limits[UNOPENED_GROUP] ?? GROUP_PAGE_SIZE);
    const unopenedVisible = unopenedTop.slice(0, unopenedLimit);
    const unopenedRemaining = unopenedTop.length - unopenedVisible.length;
    const unopenedUnread = byWbGroup.unopened.reduce((n, s) => n + (unread[sessionKey(s.workerId, s.id)] ? 1 : 0), 0);

    return (
      <div>
        {byWbGroup.groups.map((g) => {
          const shut = !searching && collapsed.has(`wb:${g.id}`);
          const topLevel = g.sessions.filter((s) => !nestedChildKeys.has(sessionKey(s.workerId, s.id)));
          const groupUnread = g.sessions.reduce((n, s) => n + (unread[sessionKey(s.workerId, s.id)] ? 1 : 0), 0);
          const isActiveGrp = g.id === wbActiveGroupId;
          const isDropTarget = dropGroupId === g.id;
          return (
            <section
              key={g.id}
              data-testid="workbench-session-group"
              data-group={g.id}
              onDragOver={(e) => {
                if (!hasWorkbenchDrag(e)) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                if (dropGroupId !== g.id) setDropGroupId(g.id);
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null) && dropGroupId === g.id) {
                  setDropGroupId(null);
                }
              }}
              onDrop={(e) => {
                setDropGroupId(null);
                const payload = decodeDragEvent(e);
                if (!payload) return;
                e.preventDefault();
                e.stopPropagation();
                if (payload.kind === 'session') {
                  useWorkbench.getState().moveSessionToGroup(payload.session, g.id);
                  if (typeof window !== 'undefined' && window.location.pathname !== '/') void navigate({ to: '/' });
                } else if (payload.kind === 'tab' && payload.groupId && payload.groupId !== g.id) {
                  useWorkbench.getState().moveTabToGroup(payload.groupId, payload.paneId, payload.tabId, g.id);
                  if (typeof window !== 'undefined' && window.location.pathname !== '/') void navigate({ to: '/' });
                }
              }}
              className={`rounded-lg transition-colors ${isDropTarget ? 'bg-accent/10 ring-1 ring-accent' : ''}`}
            >
              <SectionHeader
                name={g.name}
                count={topLevel.length}
                unreadCount={shut ? groupUnread : 0}
                collapsed={shut}
                isActiveGroup={isActiveGrp}
                newTitle={`在分组「${g.name}」新建标签页`}
                onToggle={() => toggle(`wb:${g.id}`)}
                onNew={() => {
                  useWorkbench.getState().selectGroup(g.id);
                  useWorkbench.getState().openNewSessionDraft();
                  if (typeof window !== 'undefined' && window.location.pathname !== '/') void navigate({ to: '/' });
                  onSelect?.();
                }}
              />
              {!shut && (
                <>
                  {topLevel.map((s) => renderTree(s))}
                  {topLevel.length === 0 && (
                    <div className="px-4 py-1 text-[11.5px] text-faint">暂无打开标签（可拖入会话或点 + 新建）</div>
                  )}
                </>
              )}
            </section>
          );
        })}

        {pinned.length > 0 && (
          <section className="mt-2 border-t border-line/60 pt-1">
            <SectionHeader name="置顶（未在分组打开）" />
            {pinned.filter((s) => !nestedChildKeys.has(sessionKey(s.workerId, s.id))).map((s) => renderTree(s))}
          </section>
        )}

        {unopenedTop.length > 0 && (
          <section
            data-testid="workbench-unopened-group"
            className="mt-2 border-t border-line/60 pt-1"
          >
            <SectionHeader
              name="未打开"
              count={byWbGroup.unopened.length}
              unreadCount={unopenedShut ? unopenedUnread : 0}
              collapsed={unopenedShut}
              onToggle={() => toggle(UNOPENED_GROUP)}
            />
            {!unopenedShut && (
              <>
                {unopenedVisible.map((s) => renderTree(s))}
                {unopenedRemaining > 0 && (
                  <button
                    type="button"
                    className="flex h-8 md:h-7 w-full items-center gap-1 rounded-lg px-2 text-[12px] text-faint hover:bg-hover hover:text-ink"
                    onClick={() =>
                      setLimits((prev) => ({
                        ...prev,
                        [UNOPENED_GROUP]: (prev[UNOPENED_GROUP] ?? GROUP_PAGE_SIZE) + GROUP_PAGE_STEP,
                      }))
                    }
                  >
                    显示更多（还有 {unopenedRemaining} 条）
                  </button>
                )}
              </>
            )}
          </section>
        )}
      </div>
    );
  }

  if (effectiveSortMode === 'time') {
    const topLevel = flat.rest.filter((s) => !nestedChildKeys.has(sessionKey(s.workerId, s.id)));
    const visible = searching ? topLevel : topLevel.slice(0, flatLimit);
    const remaining = topLevel.length - visible.length;
    return (
      <div>
        {pinned.length > 0 && (
          <section>
            <SectionHeader name="置顶" />
            {pinned.filter((s) => !nestedChildKeys.has(sessionKey(s.workerId, s.id))).map((s) => renderTree(s))}
          </section>
        )}
        {visible.length > 0 && (
          <section data-testid="session-flat-list" className={pinned.length > 0 ? 'mt-1.5 border-t border-line/60 pt-1.5' : 'pt-1'}>
            {visible.map((s) => renderTree(s))}
            {remaining > 0 && (
              <button
                type="button"
                className="flex h-8 md:h-7 w-full items-center gap-1 rounded-lg px-2 text-[12px] text-faint hover:bg-hover hover:text-ink"
                onClick={() => setFlatLimit((n) => n + FLAT_PAGE_STEP)}
              >
                显示更多（还有 {remaining} 条）
              </button>
            )}
          </section>
        )}
      </div>
    );
  }

  const renderGroup = (g: SessionGroup, isArchived: boolean) => {
    const shut = !searching && collapsed.has(g.id);
    const onNew = onNewInProject && g.id !== UNGROUPED
      ? () => onNewInProject(g.id, [...new Set(g.sessions.map((s) => s.workerId))]) : undefined;
    const onArchiveToggle = g.id !== UNGROUPED && projects[g.id]
      ? () => { engine.updateProject(g.id, { archived: !isArchived }).catch(reportError); }
      : undefined;
    const topLevel = g.sessions.filter((s) => !nestedChildKeys.has(sessionKey(s.workerId, s.id)));
    const limit = searching ? topLevel.length : (limits[g.id] ?? GROUP_PAGE_SIZE);
    const visible = topLevel.slice(0, limit);
    const remaining = topLevel.length - visible.length;
    const groupUnread = g.sessions.reduce((n, s) => n + (unread[sessionKey(s.workerId, s.id)] ? 1 : 0), 0);
    return (
      <section key={g.id} data-testid="session-group" data-group={g.id} data-archived-project={isArchived ? 'true' : undefined}>
        <SectionHeader
          name={g.name}
          count={g.sessions.length}
          unreadCount={shut ? groupUnread : 0}
          collapsed={shut}
          archived={isArchived}
          onToggle={() => toggle(g.id)}
          onNew={onNew}
          onArchiveToggle={onArchiveToggle}
        />
        {!shut && (
          <>
            {visible.map((s) => renderTree(s))}
            {isArchived && g.sessions.length === 0 && (
              <div className="px-4 py-1 text-[11.5px] text-faint">暂无活跃会话</div>
            )}
            {remaining > 0 && (
              <button
                type="button"
                className="flex h-8 md:h-7 w-full items-center gap-1 rounded-lg px-2 text-[12px] text-faint hover:bg-hover hover:text-ink"
                onClick={() => setLimits((prev) => ({ ...prev, [g.id]: (prev[g.id] ?? GROUP_PAGE_SIZE) + GROUP_PAGE_STEP }))}
              >
                显示更多（还有 {remaining} 条）
              </button>
            )}
          </>
        )}
      </section>
    );
  };

  return (
    <div>
      {pinned.length > 0 && (
        <section>
          <SectionHeader name="置顶" />
          {pinned.filter((s) => !nestedChildKeys.has(sessionKey(s.workerId, s.id))).map((s) => renderTree(s))}
        </section>
      )}
      {groups.map((g) => renderGroup(g, Boolean(projects[g.id]?.archived)))}
      {archivedGroups.length > 0 && (
        <div className="mt-3 border-t border-line/60 pt-1.5" data-testid="archived-projects">
          <button
            type="button"
            className="flex h-7 w-full items-center gap-1.5 rounded-md px-2 text-left text-[12px] font-medium text-faint hover:bg-hover hover:text-ink"
            aria-expanded={archivedOpen}
            onClick={() => setShowArchivedProjects((v) => !v)}
          >
            <Icon name="chevronRight" size={12} className={`transition-transform ${archivedOpen ? 'rotate-90' : ''}`} />
            <Icon name="archive" size={12} />
            <span className="truncate">已归档项目</span>
            <span className="font-normal text-faint">{archivedGroups.length}</span>
          </button>
          {archivedOpen && (
            <div className="opacity-85">
              {archivedGroups.map((g) => renderGroup(g, true))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
