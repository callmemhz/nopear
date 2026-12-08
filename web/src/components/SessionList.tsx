import { useCallback, useMemo, useState } from 'react';
import { Link, useParams } from '@tanstack/react-router';
import type { Session } from '@nopear/protocol';
import { sessionKey } from '@nopear/protocol';
import { engine, useEngine } from '../engine';
import { relativeTime } from '../lib/format';
import { useUnreadMap, type UnreadEntry } from '../lib/notifications';
import { filterSessions, groupSessions, loadCollapsed, matchesSearch, saveCollapsed, sessionActivity, SESSION_ACTIVITY_LABEL, UNGROUPED, type SessionActivity, type SessionFilter, type SessionGroup } from '@nopear/core';
import { reportError } from '../routes/root';
import { Icon } from './Icons';

export type { SessionFilter } from '@nopear/core';
export type SessionDensity = 'compact' | 'detailed';
export type SessionSortMode = 'project' | 'time';
/** Project filter values: '' = any project, NO_PROJECT = untagged sessions, else a project id. */
export const NO_PROJECT = UNGROUPED;
const COLLAPSED_KEY = 'nopear.sidebarCollapsed';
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

const actionBtn = 'grid h-6 w-6 place-items-center rounded-md text-subtle hover:bg-active hover:text-ink';

function Row({ s, density, unread, isChild = false, crossMachine = false, projectName, onSelect }: {
  s: Session; density: SessionDensity; unread?: UnreadEntry; isChild?: boolean; crossMachine?: boolean; projectName?: string; onSelect?: () => void;
}) {
  const params = useParams({ strict: false }) as { sessionId?: string; workerId?: string };
  const label = useEngine((st) => st.machines[s.workerId]?.label ?? s.workerId);
  const active = params.sessionId === s.id && (params.workerId === undefined || params.workerId === s.workerId);
  const toggle = (patch: { pinned?: boolean; starred?: boolean; archived?: boolean }) => (e: React.MouseEvent) => {
    e.preventDefault(); e.stopPropagation();
    engine.updateSession(s.workerId, s.id, patch).catch(reportError);
  };
  const tip = [s.title || '未命名会话', [projectName, label, s.preview].filter(Boolean).join(' · ')].filter(Boolean).join('\n');
  const previewText = s.preview?.replace(/\s+/g, ' ').trim();
  const detailed = density === 'detailed';
  return (
    <Link
      to="/s/$workerId/$sessionId"
      params={{ workerId: s.workerId, sessionId: s.id }}
      onClick={onSelect}
      title={tip}
      aria-current={active ? 'page' : undefined}
      data-unread={unread ? unread.kind : undefined}
      data-density={density}
      className={`group/row relative flex flex-col justify-center rounded-lg px-2 text-[14px] md:text-[13.5px] transition-colors ${
        detailed ? 'py-1.5' : 'h-10 md:h-8'
      } ${active ? 'bg-active text-ink' : unread ? 'text-ink hover:bg-hover' : 'text-ink/85 hover:bg-hover'}`}
    >
      <div className="flex w-full items-center gap-2">
        {isChild && <span className="shrink-0 text-[11px] text-faint" aria-hidden="true">↳</span>}
        <StatusDot status={s.status} taskCount={s.taskCount} />
        {s.runtime && s.runtime !== 'pi' && (
          <span className="shrink-0 rounded bg-active px-1 py-0.5 text-[10px] font-medium uppercase text-subtle" title={`引擎: ${s.runtime}`}>
            {s.runtime === 'claude' ? 'CC' : s.runtime === 'codex' ? 'CX' : s.runtime === 'agy' ? 'AGY' : 'GK'}
          </span>
        )}
        {crossMachine && (
          <span className="shrink-0 rounded bg-active px-1 py-0.5 text-[10px] text-subtle" title={`跨机器子会话 · ${label}`}>
            {label}
          </span>
        )}
        <span className={`min-w-0 flex-1 truncate ${unread ? 'font-semibold' : ''}`}>{s.title || '未命名会话'}</span>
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
        <div data-testid="session-detail-line" className="mt-0.5 flex items-center gap-1 pl-4 text-[11.5px] text-faint">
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
  );
}

function SectionHeader({ name, count, unreadCount = 0, collapsed, archived = false, onToggle, onNew, onArchiveToggle }: {
  name: string; count?: number; unreadCount?: number; collapsed?: boolean; archived?: boolean;
  onToggle?: () => void; onNew?: () => void; onArchiveToggle?: () => void;
}) {
  const label = (
    <>
      {onToggle && <Icon name="chevronRight" size={12} className={`transition-transform ${collapsed ? '' : 'rotate-90'}`} />}
      <span className="truncate">{name}</span>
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
          title={`在「${name}」新建会话`} aria-label={`在「${name}」新建会话`} onClick={onNew}>
          <Icon name="plus" size={14} />
        </button>
      )}
    </div>
  );
}

/** Sidebar sessions: either grouped by project (default) or flat chronological order (`sortMode="time"`). */
export function SessionList({ filter, project = '', query = '', density = 'compact', sortMode = 'project', onNewInProject, onSelect }: {
  filter: SessionFilter; project?: string; query?: string; density?: SessionDensity; sortMode?: SessionSortMode;
  onNewInProject?: (projectId: string, recentWorkers: string[]) => void; onSelect?: () => void;
}) {
  const sessions = useEngine((s) => s.sessions);
  const projects = useEngine((s) => s.projects);
  const unread = useUnreadMap();
  const { collapsed, toggle } = useCollapsedGroups();
  const [limits, setLimits] = useState<Record<string, number>>({});
  const [flatLimit, setFlatLimit] = useState(FLAT_PAGE_SIZE);
  const [showArchivedProjects, setShowArchivedProjects] = useState(false);
  const allSessions = useMemo(() => Object.values(sessions).flatMap((m) => Object.values(m)), [sessions]);
  const grouped = useMemo(
    () => (sortMode === 'project'
      ? groupSessions(allSessions, projects, { filter, project, query })
      : { pinned: [] as Session[], groups: [] as SessionGroup[], archivedGroups: [] as SessionGroup[] }),
    [sortMode, allSessions, projects, filter, project, query]);
  const flat = useMemo(() => {
    if (sortMode !== 'time') return { pinned: [] as Session[], rest: [] as Session[] };
    const list = filterSessions(allSessions, filter, project).filter((s) => matchesSearch(s, query));
    return {
      pinned: filter === 'archived' ? [] : list.filter((s) => s.pinned),
      rest: filter === 'archived' ? list : list.filter((s) => !s.pinned),
    };
  }, [sortMode, allSessions, filter, project, query]);
  const pinned = sortMode === 'time' ? flat.pinned : grouped.pinned;
  const { groups, archivedGroups } = grouped;
  const { childrenByParent, nestedChildKeys } = useMemo(() => {
    const all: Session[] = sortMode === 'time'
      ? [...flat.pinned, ...flat.rest]
      : [
          ...grouped.pinned,
          ...grouped.groups.flatMap((g) => g.sessions),
          ...grouped.archivedGroups.flatMap((g) => g.sessions),
        ];
    const present = new Set(all.map((s) => sessionKey(s.workerId, s.id)));
    const byParent = new Map<string, Session[]>();
    const nested = new Set<string>();
    for (const s of all) {
      if (!s.parentSessionId) continue;
      const selfKey = sessionKey(s.workerId, s.id);
      const pKey = sessionKey(s.parentWorkerId ?? s.workerId, s.parentSessionId);
      if (pKey === selfKey || !present.has(pKey)) continue;
      let list = byParent.get(pKey);
      if (!list) { list = []; byParent.set(pKey, list); }
      list.push(s);
      nested.add(selfKey);
    }
    return { childrenByParent: byParent, nestedChildKeys: nested };
  }, [sortMode, flat, grouped]);
  const searching = query.trim() !== '';
  const archivedOpen = searching || showArchivedProjects;

  const renderTree = (s: Session, depth = 0, parentWorkerId?: string): React.ReactNode => {
    const k = sessionKey(s.workerId, s.id);
    const kids = depth < 4 ? childrenByParent.get(k) : undefined;
    const projectName = sortMode === 'time' && s.projectId ? projects[s.projectId]?.name : undefined;
    return (
      <div key={k}>
        <Row
          s={s}
          density={density}
          unread={unread[k]}
          isChild={depth > 0}
          crossMachine={depth > 0 && parentWorkerId !== undefined && parentWorkerId !== s.workerId}
          projectName={projectName}
          onSelect={onSelect}
        />
        {kids && kids.length > 0 && (
          <div className="ml-3 border-l border-line/70 pl-1.5" data-testid="child-sessions">
            {kids.map((c) => renderTree(c, depth + 1, s.workerId))}
          </div>
        )}
      </div>
    );
  };

  const empty = sortMode === 'time'
    ? pinned.length + flat.rest.length === 0
    : pinned.length + groups.length + archivedGroups.length === 0;
  if (empty) {
    return <p className="muted px-3 py-6 text-center text-xs">{searching ? '没有匹配的会话' : filter === 'archived' ? '没有归档的会话' : filter === 'starred' ? '没有星标会话' : '还没有会话'}</p>;
  }

  if (sortMode === 'time') {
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
