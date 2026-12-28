import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { engine, useEngine } from '../engine';
import { NO_PROJECT, SessionList, type SessionDensity, type SessionFilter, type SessionSortMode } from './SessionList';
import { Popover } from './Popover';
import { Icon } from './Icons';
import { SelectMenu } from './SelectMenu';
import { useResizable } from '../lib/useResizable';
import { clearAllUnread, requestNotificationPermission, useNotificationSettings, useUnreadCount } from '../lib/notifications';
import { pickProjectTarget } from '@nopear/core';
import { isDesktopApp } from '../lib/desktop';
import { useWorkbench } from '../workbench/splitTree';

const FILTER_LABEL: Record<SessionFilter, string> = { all: '全部', starred: '星标', archived: '归档' };
const DENSITY_LABEL: Record<SessionDensity, string> = { compact: '精简', detailed: '详细' };
const SORT_LABEL: Record<SessionSortMode, string> = { group: '按分组', project: '按项目', time: '按时间' };
const DENSITY_KEY = 'nopear.sessionDensity';
const SORT_KEY = 'nopear.sessionSortMode';
const SHOW_AGENT_KEY = 'nopear.showAgentBadge';

function loadDensity(): SessionDensity {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(DENSITY_KEY) === 'detailed' ? 'detailed' : 'compact';
  } catch {
    return 'compact';
  }
}

function loadSortMode(): SessionSortMode {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(SORT_KEY) : null;
    if (raw === 'group' && isDesktopApp()) return 'group';
    if (raw === 'time') return 'time';
    return 'project';
  } catch {
    return 'project';
  }
}

function loadShowAgentBadge(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(SHOW_AGENT_KEY) === '1';
  } catch {
    return false;
  }
}

function FilterMenu({ filter, setFilter, project, setProject, density, setDensity, sortMode, setSortMode, showAgentBadge, setShowAgentBadge }: {
  filter: SessionFilter; setFilter: (f: SessionFilter) => void;
  project: string; setProject: (p: string) => void;
  density: SessionDensity; setDensity: (d: SessionDensity) => void;
  sortMode: SessionSortMode; setSortMode: (m: SessionSortMode) => void;
  showAgentBadge: boolean; setShowAgentBadge: (v: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const projects = useEngine((s) => s.projects);
  const { activeProjects, archivedProjects } = useMemo(() => {
    const sorted = Object.values(projects).sort((a, b) => a.name.localeCompare(b.name));
    return {
      activeProjects: sorted.filter((p) => !p.archived),
      archivedProjects: sorted.filter((p) => p.archived),
    };
  }, [projects]);
  const active = filter !== 'all' || project !== '';
  return (
    <Popover open={open} onClose={() => setOpen(false)} className="right-0 w-56 space-y-2"
      trigger={
        <button className={`btn-icon relative h-8 w-8 ${active ? 'bg-active text-ink' : ''}`} title="筛选与视图" aria-label="筛选会话" aria-expanded={open}
          onClick={() => setOpen(!open)}>
          <Icon name="filter" size={15} />
          {active && <span className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-accent" />}
        </button>
      }>
      <div className="space-y-1">
        <div className="px-0.5 text-[11px] text-subtle">视图</div>
        <div className="flex gap-1 rounded-lg bg-side p-0.5" role="group" aria-label="列表视图">
          {(Object.keys(DENSITY_LABEL) as SessionDensity[]).map((d) => (
            <button key={d} aria-pressed={density === d} onClick={() => setDensity(d)}
              className={`flex-1 rounded-md px-2 py-1 text-xs ${density === d ? 'bg-elev text-ink shadow-sm' : 'text-subtle hover:text-ink'}`}>{DENSITY_LABEL[d]}</button>
          ))}
        </div>
      </div>
      <div className="space-y-1">
        <div className="px-0.5 text-[11px] text-subtle">聚合 / 排序</div>
        <div className="flex gap-1 rounded-lg bg-side p-0.5" role="group" aria-label="排序方式">
          {((isDesktopApp() ? ['group', 'project', 'time'] : ['project', 'time']) as SessionSortMode[]).map((m) => (
            <button key={m} aria-pressed={sortMode === m} onClick={() => setSortMode(m)}
              className={`flex-1 rounded-md px-2 py-1 text-xs ${sortMode === m ? 'bg-elev text-ink shadow-sm' : 'text-subtle hover:text-ink'}`}>{SORT_LABEL[m]}</button>
          ))}
        </div>
      </div>
      <div className="space-y-1">
        <div className="px-0.5 text-[11px] text-subtle">Agent 类型标签</div>
        <div className="flex gap-1 rounded-lg bg-side p-0.5" role="group" aria-label="Agent 类型标签">
          <button
            type="button"
            aria-pressed={!showAgentBadge}
            onClick={() => setShowAgentBadge(false)}
            className={`flex-1 rounded-md px-2 py-1 text-xs ${!showAgentBadge ? 'bg-elev text-ink shadow-sm' : 'text-subtle hover:text-ink'}`}
          >
            隐藏
          </button>
          <button
            type="button"
            aria-pressed={showAgentBadge}
            onClick={() => setShowAgentBadge(true)}
            className={`flex-1 rounded-md px-2 py-1 text-xs ${showAgentBadge ? 'bg-elev text-ink shadow-sm' : 'text-subtle hover:text-ink'}`}
          >
            显示
          </button>
        </div>
      </div>
      <div className="space-y-1">
        <div className="px-0.5 text-[11px] text-subtle">筛选</div>
        <div className="flex gap-1 rounded-lg bg-side p-0.5" role="group" aria-label="会话状态">
          {(Object.keys(FILTER_LABEL) as SessionFilter[]).map((f) => (
            <button key={f} aria-pressed={filter === f} onClick={() => setFilter(f)}
              className={`flex-1 rounded-md px-2 py-1 text-xs ${filter === f ? 'bg-elev text-ink shadow-sm' : 'text-subtle hover:text-ink'}`}>{FILTER_LABEL[f]}</button>
          ))}
        </div>
      </div>
      <SelectMenu
        title="按项目筛选"
        aria-label="按项目筛选"
        value={project}
        options={[
          { value: '', label: '全部项目' },
          { value: NO_PROJECT, label: '无项目' },
          ...activeProjects.map((p) => ({ value: p.id, label: p.name })),
          ...archivedProjects.map((p) => ({ value: p.id, label: p.name, group: '已归档' })),
        ]}
        onChange={setProject}
      />
      {active && <button className="btn-ghost w-full justify-center py-1 text-xs" onClick={() => { setFilter('all'); setProject(''); }}>清除筛选</button>}
    </Popover>
  );
}

function initials(email: string | undefined): string {
  const name = (email ?? '').split('@')[0] ?? '';
  const parts = name.split(/[._\-+]/).filter(Boolean);
  const s = parts.length >= 2 ? parts[0]![0]! + parts[1]![0]! : name.slice(0, 2);
  return (s || '?').toUpperCase();
}

function Account({ onNavigate }: { onNavigate?: () => void }) {
  const user = useEngine((s) => s.user);
  const machines = useEngine((s) => s.machines);
  const conn = useEngine((s) => s.machineConn);
  const syncing = useEngine((s) => s.syncing);
  const navigate = useNavigate();
  const all = Object.values(machines);
  const online = all.filter((m) => m.online && conn[m.workerId] !== 'offline').length;
  return (
    <div className="panel flex items-center gap-2 border-t px-2 py-2">
      <div className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-ink text-[11px] font-semibold text-app" aria-hidden="true">{initials(user?.email)}</div>
      <div className="min-w-0 flex-1 leading-tight">
        <div className="truncate text-[13px]" title={user?.email}>{user?.email ?? '…'}</div>
        <Link to="/machines" onClick={onNavigate} className="inline-flex items-center gap-1 text-[11px] text-subtle hover:text-ink" title={`共 ${all.length} 台机器`}>
          <span className={`h-1.5 w-1.5 rounded-full ${online > 0 ? 'bg-emerald-500' : 'bg-line-strong'}`} />{syncing ? '同步中…' : `${online} 台在线`}
        </Link>
      </div>
      <Link to="/settings" onClick={onNavigate} className="btn-icon" title="设置" aria-label="设置" activeProps={{ className: 'bg-active text-ink' }}><Icon name="settings" size={16} /></Link>
      <button className="btn-icon" title="退出登录" aria-label="退出登录"
        onClick={() => { onNavigate?.(); void engine.logout().then(() => navigate({ to: '/login', search: { redirect: undefined } })); }}>
        <Icon name="logout" size={16} />
      </button>
    </div>
  );
}

export function Sidebar({ mobile = false, onNavigate }: { mobile?: boolean; onNavigate?: () => void } = {}) {
  const [filter, setFilter] = useState<SessionFilter>('all');
  const [project, setProject] = useState('');
  const [query, setQuery] = useState('');
  const [density, setDensityState] = useState<SessionDensity>(loadDensity);
  const setDensity = (d: SessionDensity) => {
    setDensityState(d);
    try { if (typeof localStorage !== 'undefined') localStorage.setItem(DENSITY_KEY, d); } catch { /* ignore */ }
  };
  const [sortMode, setSortModeState] = useState<SessionSortMode>(loadSortMode);
  const setSortMode = (m: SessionSortMode) => {
    setSortModeState(m);
    try { if (typeof localStorage !== 'undefined') localStorage.setItem(SORT_KEY, m); } catch { /* ignore */ }
  };
  const [showAgentBadge, setShowAgentBadgeState] = useState<boolean>(loadShowAgentBadge);
  const setShowAgentBadge = (v: boolean) => {
    setShowAgentBadgeState(v);
    try { if (typeof localStorage !== 'undefined') localStorage.setItem(SHOW_AGENT_KEY, v ? '1' : '0'); } catch { /* ignore */ }
  };
  const unreadCount = useUnreadCount();
  const { permission } = useNotificationSettings();
  const navigate = useNavigate();
  const params = useParams({ strict: false }) as { workerId?: string };
  const { width, handleProps } = useResizable({ storageKey: 'nopear.sidebarWidth', min: 200, max: 480, defaultWidth: 288 });

  const newInProject = (projectId: string, recent: string[]) => {
    const st = engine.store.getState();
    const p = st.projects[projectId];
    const online = new Set(Object.values(st.machines).filter((m) => m.online && st.machineConn[m.workerId] !== 'offline').map((m) => m.workerId));
    const target = p ? pickProjectTarget(p, { current: params.workerId, recent, online }) : {};
    if (isDesktopApp()) {
      useWorkbench.getState().openNewSessionDraft({ projectId, workerId: target.workerId });
      void navigate({ to: '/' });
    } else {
      void navigate({ to: '/new', search: { projectId, workerId: target.workerId } });
    }
    onNavigate?.();
  };

  const desktop = isDesktopApp() && !mobile;

  return (
    <aside
      className={`surface panel relative flex shrink-0 flex-col ${mobile ? 'h-full w-full' : 'border-r'}`}
      style={mobile ? undefined : { width }}
    >
      {!mobile && (
        <div {...handleProps} role="separator" aria-orientation="vertical" aria-label="调整侧栏宽度" title="拖动调整宽度，双击恢复默认"
          className="group absolute inset-y-0 -right-1.5 z-10 w-3 cursor-col-resize touch-none select-none">
          <div className="mx-auto h-full w-0.5 transition-colors group-hover:bg-line-strong group-active:bg-subtle" />
        </div>
      )}
      <div
        className={
          desktop
            ? 'app-drag flex h-[33px] shrink-0 items-center gap-1 border-b border-line pl-[74px] pr-2'
            : 'flex items-center gap-1 px-3 pb-2 pt-3'
        }
      >
        <Link
          to="/"
          onClick={onNavigate}
          className={`app-no-drag flex min-w-0 items-center gap-2 rounded-md ${desktop ? '' : 'flex-1'}`}
          title="NoPear"
        >
          <img src={`${import.meta.env.BASE_URL}favicon.svg`} alt="" className={desktop ? 'h-4.5 w-4.5 shrink-0' : 'h-6 w-6 shrink-0'} />
          <span className={`truncate font-semibold ${desktop ? 'text-[13px]' : 'text-[14px]'}`}>NoPear</span>
        </Link>
        {desktop && <div className="h-full flex-1" />}
        <button
          type="button"
          className={`app-no-drag btn-icon ${desktop ? 'h-6 w-6' : 'h-8 w-8'}`}
          aria-label="新会话"
          title={desktop ? '新建标签页 (⌘T · 按住 ⌘ 点击在新分屏打开)' : '新会话'}
          onClick={(e) => {
            if (desktop) {
              useWorkbench.getState().openNewSessionDraft({ inNewSplit: e.metaKey });
              void navigate({ to: '/' });
            } else {
              void navigate({ to: '/new', search: { workerId: undefined, projectId: undefined } });
            }
            onNavigate?.();
          }}
        >
          <Icon name="plus" size={desktop ? 14 : 17} />
        </button>
        {mobile && onNavigate && (
          <button type="button" className="btn-icon h-8 w-8" aria-label="关闭导航菜单" title="关闭导航菜单" onClick={onNavigate}>
            <Icon name="x" size={16} />
          </button>
        )}
      </div>
      <div className="flex items-center gap-1 px-2 pb-1 pt-1">
        <label className="relative min-w-0 flex-1">
          <Icon name="search" size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-faint" />
          <input className="input h-9 md:h-8 bg-transparent py-0 pl-8 text-[14px] md:text-[13px]" type="search" placeholder="搜索会话" aria-label="搜索会话"
            value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => { if (e.key === 'Escape') setQuery(''); }} />
        </label>
        <FilterMenu
          filter={filter}
          setFilter={setFilter}
          project={project}
          setProject={setProject}
          density={density}
          setDensity={setDensity}
          sortMode={sortMode}
          setSortMode={setSortMode}
          showAgentBadge={showAgentBadge}
          setShowAgentBadge={setShowAgentBadge}
        />
      </div>
      {unreadCount > 0 && (
        <div data-testid="unread-bar" className="mx-2 mt-1 flex items-center gap-2 rounded-lg bg-accent-soft px-2.5 py-1.5 text-[11.5px]">
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
          <span className="min-w-0 flex-1 truncate font-medium text-ink">{unreadCount} 个已完成未读</span>
          {permission === 'default' && (
            <button type="button" className="shrink-0 text-accent hover:underline" onClick={() => void requestNotificationPermission()}>
              开启通知
            </button>
          )}
          <button type="button" className="shrink-0 text-subtle hover:text-ink hover:underline" onClick={clearAllUnread}>
            全部已读
          </button>
        </div>
      )}
      {filter !== 'all' && (
        <div className="px-4 pt-1 text-[11px] text-subtle">只看{FILTER_LABEL[filter]}</div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-3">
        <SessionList filter={filter} project={project} query={query} density={density} sortMode={sortMode} showAgentBadge={showAgentBadge} onNewInProject={newInProject} onSelect={onNavigate} />
      </div>
      <Account onNavigate={onNavigate} />
    </aside>
  );
}
