import { useEffect, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { AllowlistRole } from '@nopear/protocol';
import { engine, useEngine } from '../engine';
import { ApiProvidersSection } from '../components/ApiProvidersSection';
import { Icon, type IconName } from '../components/Icons';
import { LocalAsrSection } from '../components/LocalAsrSection';
import { PageContainer, PageHeader } from '../components/PageHeader';
import { QuickAdd } from '../components/QuickAdd';
import { UsagePanel } from '../components/UsagePanel';
import { getDesktopBridge, isDesktopApp } from '../lib/desktop';
import { setWebFloatingDotEnabled, useWebFloatingDotEnabled } from '../lib/dotStore';
import { relativeTime } from '../lib/format';
import { requestNotificationPermission, setBrowserNotifyEnabled, useNotificationSettings } from '../lib/notifications';
import { useAdminOverview } from './admin';
import { reportError } from './root';

/** MCP client config example for a personal API token (Claude Code / Cursor …). */
export function mcpConfig(saasUrl: string, token: string): string {
  const url = `${saasUrl.replace(/\/+$/, '')}/mcp`;
  return JSON.stringify({ mcpServers: { nopear: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } } } }, null, 2);
}

function copy(text: string) {
  navigator.clipboard.writeText(text).catch(reportError);
}

function E2eToggle() {
  const settings = useEngine((s) => s.settings);
  const [busy, setBusy] = useState(false);
  const toggle = async () => {
    if (!settings) return;
    const on = !settings.e2e;
    if (on && !confirm('开启端到端加密后，SaaS 将无法读写机器数据：跨机器会话工具（session_history / session_start / session_tag）不可用。继续？')) return;
    setBusy(true);
    try { await engine.setE2e(on); } catch (e) { reportError(e); } finally { setBusy(false); }
  };
  return (
    <section className="card flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:gap-4">
      <div className="flex-1">
        <div className="text-sm font-medium">端到端加密（E2E）</div>
        <p className="muted mt-1 text-xs">开启后客户端与机器之间的数据面帧全部加密，诚实的 SaaS 只见密文；跨机器会话类工具仅在关闭时可用。注意此开关由 SaaS 下发，被攻破的 SaaS 可将机器切回明文；需要硬保证请在该机器的 worker 设 NOPEAR_E2E=required。</p>
      </div>
      <label className="flex shrink-0 items-center gap-2 text-sm">
        <input type="checkbox" checked={settings?.e2e ?? false} disabled={!settings || busy} onChange={() => void toggle()} />
        {settings ? (settings.e2e ? '已开启' : '已关闭') : '加载中…'}
      </label>
    </section>
  );
}

function CrossMachineSpawnToggle() {
  const settings = useEngine((s) => s.settings);
  const [busy, setBusy] = useState(false);
  const toggle = async () => {
    if (!settings) return;
    setBusy(true);
    try { await engine.setCrossMachineSpawn(!(settings.crossMachineSpawn ?? false)); } catch (e) { reportError(e); } finally { setBusy(false); }
  };
  const on = settings?.crossMachineSpawn ?? false;
  return (
    <section className="card flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:gap-4">
      <div className="flex-1">
        <div className="text-sm font-medium">跨机器派生会话</div>
        <p className="muted mt-1 text-xs">默认关闭。开启后，Agent 可通过 session_start 把子任务派发到你账号下的其他在线机器；关闭时仅允许在本机派生，遇到跨机权限或环境缺失会直接询问你。</p>
      </div>
      <label className="flex shrink-0 items-center gap-2 text-sm">
        <input type="checkbox" checked={on} disabled={!settings || busy} onChange={() => void toggle()} />
        {settings ? (on ? '已开启' : '已关闭') : '加载中…'}
      </label>
    </section>
  );
}

/** Account auto-compaction: start summarizing old context once it reaches `thresholdTokens`. */
function AutoCompact() {
  const settings = useEngine((s) => s.settings);
  const ac = settings?.autoCompact;
  const [threshold, setThreshold] = useState('');
  const [keep, setKeep] = useState('');
  const [busy, setBusy] = useState(false);
  const k = (n: number) => String(Math.round(n / 1000));
  const shownThreshold = threshold || (ac ? k(ac.thresholdTokens) : '');
  const shownKeep = keep || (ac ? k(ac.keepRecentTokens) : '');
  const save = async (patch: Parameters<typeof engine.setAutoCompact>[0]) => {
    setBusy(true);
    try { await engine.setAutoCompact(patch); setThreshold(''); setKeep(''); } catch (e) { reportError(e); } finally { setBusy(false); }
  };
  const dirty = !!ac && ((threshold !== '' && threshold !== k(ac.thresholdTokens)) || (keep !== '' && keep !== k(ac.keepRecentTokens)));
  const kTokens = (v: string) => Number(v) * 1000;
  return (
    <section className="card space-y-3 p-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:gap-4">
        <div className="flex-1">
          <div className="text-sm font-medium">自动压缩上下文</div>
          <p className="muted mt-1 text-xs">会话上下文涨到阈值时，把较早的内容压成摘要，避免超过模型上限导致整轮请求被拒。压缩有损，完整历史仍保留在会话里。</p>
        </div>
        <label className="flex shrink-0 items-center gap-2 text-sm">
          <input type="checkbox" checked={ac?.enabled ?? true} disabled={!ac || busy} onChange={() => void save({ enabled: !ac?.enabled })} />
          {ac ? (ac.enabled ? '已开启' : '已关闭') : '加载中…'}
        </label>
      </div>
      <div className="flex flex-wrap items-end gap-4 text-sm">
        <label className="flex flex-col gap-1">
          <span className="muted text-xs">压缩阈值（千 tokens，20–900）</span>
          <input type="number" min={20} max={900} className="input w-32" value={shownThreshold} disabled={!ac || busy}
            onChange={(e) => setThreshold(e.target.value)} />
        </label>
        <label className="flex flex-col gap-1">
          <span className="muted text-xs">保留最近（千 tokens，1–200）</span>
          <input type="number" min={1} max={200} className="input w-32" value={shownKeep} disabled={!ac || busy}
            onChange={(e) => setKeep(e.target.value)} />
        </label>
        <button className="btn-primary" disabled={!dirty || busy}
          onClick={() => void save({ thresholdTokens: kTokens(shownThreshold), keepRecentTokens: kTokens(shownKeep) })}>保存</button>
      </div>
    </section>
  );
}

function ApiTokens() {
  const saasUrl = useEngine((s) => s.saasUrl);
  const qc = useQueryClient();
  const tokens = useQuery({ queryKey: ['apiTokens'], queryFn: () => engine.listApiTokens() });
  const [label, setLabel] = useState('');
  const [fresh, setFresh] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const create = async () => {
    setBusy(true);
    try {
      setFresh(await engine.createApiToken(label.trim() || 'MCP'));
      setLabel('');
      await qc.invalidateQueries({ queryKey: ['apiTokens'] });
    } catch (e) { reportError(e); } finally { setBusy(false); }
  };
  const remove = async (id: string, l: string) => {
    if (!confirm(`删除 token「${l}」？使用它的 MCP 客户端将无法再访问。`)) return;
    try { await engine.deleteApiToken(id); await qc.invalidateQueries({ queryKey: ['apiTokens'] }); } catch (e) { reportError(e); }
  };
  const config = fresh ? mcpConfig(saasUrl, fresh) : '';
  return (
    <section className="space-y-3">
      <div>
        <h2 className="text-sm font-semibold">个人 API token</h2>
        <p className="muted mt-1 text-xs">给 Claude Code / Cursor 等 MCP 客户端访问 SaaS 工具（项目、卡片、记忆、机器、会话）。</p>
      </div>
      <div className="card flex gap-2 p-3">
        <input className="input text-xs" placeholder="名称（如 laptop claude code）" value={label} onChange={(e) => setLabel(e.target.value)} />
        <button className="btn-primary shrink-0 text-xs" disabled={busy} onClick={() => void create()}>生成 token</button>
      </div>
      {fresh && (
        <div className="card space-y-2 border-amber-300 p-3 text-xs dark:border-amber-800">
          <div className="font-medium text-amber-700 dark:text-amber-300">token 只显示这一次，请立即复制保存。</div>
          <div className="flex items-center gap-2">
            <code className="min-w-0 flex-1 truncate font-mono">{fresh}</code>
            <button className="btn-ghost text-xs" onClick={() => copy(fresh)}>复制</button>
          </div>
          <div className="muted">MCP 配置示例：</div>
          <pre className="surface overflow-x-auto rounded p-2 font-mono text-[11px]">{config}</pre>
          <div className="flex justify-end gap-2">
            <button className="btn-ghost text-xs" onClick={() => copy(config)}>复制配置</button>
            <button className="btn-ghost text-xs" onClick={() => setFresh(null)}>我已保存</button>
          </div>
        </div>
      )}
      <div className="space-y-1.5">
        {tokens.isLoading && <p className="muted text-xs">加载中…</p>}
        {tokens.isError && <p className="text-xs text-red-500">{String(tokens.error)}</p>}
        {tokens.data?.length === 0 && <p className="muted text-xs">还没有 token。</p>}
        {tokens.data?.map((t) => (
          <div key={t.id} className="card flex flex-wrap items-center gap-2 px-3 py-2 text-xs sm:flex-nowrap sm:gap-3">
            <span className="min-w-0 flex-1 truncate font-medium">{t.label}</span>
            <span className="muted shrink-0">创建于 {relativeTime(t.createdAt)}</span>
            <span className="muted shrink-0">{t.lastUsedAt ? `最近使用 ${relativeTime(t.lastUsedAt)}` : '从未使用'}</span>
            <button className="btn-danger shrink-0 px-2 py-0.5 text-xs" onClick={() => void remove(t.id, t.label)}>删除</button>
          </div>
        ))}
      </div>
    </section>
  );
}

const ROLE_LABEL: Record<AllowlistRole, string> = { admin: '管理员', member: '成员' };

/** Login allowlist (成员). Hidden when logged out / `access` not loaded, and for members of an enabled list. */
export function Members() {
  const access = useEngine((s) => s.access);
  if (!access) return null;
  if (!access.allowlistEnabled) return <MembersOpenMode />;
  if (access.role !== 'admin') return null;
  return (
    <section className="space-y-3">
      <h2 className="text-sm font-semibold">成员</h2>
      <a href="/admin" className="card flex items-center gap-3 p-4 text-xs hover:bg-hover">
        <span className="flex-1">白名单、加入申请、禁用账号和所有机器，都在<span className="font-medium">管理后台</span>里管理。</span>
        <span className="text-subtle">打开 →</span>
      </a>
    </section>
  );
}

function MembersOpenMode() {
  const email = useEngine((s) => s.user?.email ?? null);
  const [busy, setBusy] = useState(false);
  const enable = async () => {
    if (!email) return;
    if (!confirm(`启用登录白名单并把 ${email} 设为管理员？启用后只有名单内的邮箱能登录。`)) return;
    setBusy(true);
    try { await engine.putAllowlist(email, 'admin'); } catch (e) { reportError(e); } finally { setBusy(false); }
  };
  return (
    <section className="space-y-3">
      <h2 className="text-sm font-semibold">成员</h2>
      <div className="card flex items-center gap-4 p-4">
        <p className="flex-1 text-xs text-amber-700 dark:text-amber-300">白名单未启用：任何人都能登录。</p>
        <button className="btn-primary shrink-0 text-xs" disabled={busy || !email} onClick={() => void enable()}>启用白名单（把我设为管理员）</button>
      </div>
    </section>
  );
}

export function DotFloatingToggle() {
  const desktop = isDesktopApp();
  const webEnabled = useWebFloatingDotEnabled();
  const [desktopEnabled, setDesktopEnabled] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!desktop) return;
    const dot = getDesktopBridge()?.dot;
    if (!dot) {
      setDesktopEnabled(false);
      return;
    }
    let alive = true;
    void dot.getState().then(
      (st) => {
        if (alive) setDesktopEnabled(st.enabled);
      },
      () => {
        if (alive) setDesktopEnabled(false);
      },
    );
    const off = dot.onStateChange?.((st) => {
      if (alive) setDesktopEnabled(st.enabled);
    });
    return () => {
      alive = false;
      off?.();
    };
  }, [desktop]);

  const checked = desktop ? Boolean(desktopEnabled) : webEnabled;
  const loading = desktop && desktopEnabled === null;

  const toggle = async () => {
    if (desktop) {
      const dot = getDesktopBridge()?.dot;
      if (!dot || desktopEnabled === null) return;
      setBusy(true);
      try {
        const next = await dot.setEnabled(!desktopEnabled);
        setDesktopEnabled(next.enabled);
      } catch (e) {
        reportError(e);
      } finally {
        setBusy(false);
      }
      return;
    }
    setWebFloatingDotEnabled(!webEnabled);
  };

  return (
    <section className="card flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:gap-4">
      <div className="flex-1">
        <div className="text-sm font-medium">{desktop ? '桌面 Dot 悬浮窗' : '右下角总控悬浮球（Dot）'}</div>
        <p className="muted mt-1 text-xs">
          {desktop
            ? '在屏幕角落常驻迷你总控浮窗与任务完成气泡（快捷键 ⌘⇧. 展开，也可在顶部菜单栏切换）。关闭后将彻底隐藏桌面浮窗，后台任务提醒自动走 macOS 系统通知。'
            : '在页面右下角显示迷你总控入口与任务气泡提醒。关闭后隐藏悬浮球，仍可从左侧边栏置顶会话进入总控 War Room。'}
        </p>
      </div>
      <label className="flex shrink-0 items-center gap-2 text-sm">
        <input
          type="checkbox"
          data-testid="settings-dot-floating-toggle"
          checked={checked}
          disabled={loading || busy}
          onChange={() => void toggle()}
        />
        {loading ? '加载中…' : checked ? '已开启' : '已关闭'}
      </label>
    </section>
  );
}

function BrowserNotifications() {
  const { notifyEnabled, permission } = useNotificationSettings();
  const [busy, setBusy] = useState(false);

  const onToggle = async () => {
    if (permission === 'unsupported') return;
    if (permission !== 'granted') {
      setBusy(true);
      try { await requestNotificationPermission(); } finally { setBusy(false); }
      return;
    }
    setBrowserNotifyEnabled(!notifyEnabled);
  };

  const active = permission === 'granted' && notifyEnabled;
  const statusText =
    permission === 'unsupported' ? '当前浏览器不支持'
      : permission === 'denied' ? '已被浏览器拦截'
        : active ? '已开启' : '未开启';

  return (
    <section className="card flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:gap-4">
      <div className="flex-1">
        <div className="text-sm font-medium">浏览器桌面通知</div>
        <p className="muted mt-1 text-xs">
          任务完成、出错或需要确认时，若你不在该会话页面，通过浏览器系统通知提醒你；点击通知可直接跳回对应会话。
          {permission === 'denied' && '（当前已被浏览器拦截，请在地址栏左侧站点权限中允许通知。）'}
        </p>
      </div>
      {permission === 'default' ? (
        <button type="button" className="btn-primary shrink-0 text-xs" disabled={busy} onClick={() => void onToggle()}>
          {busy ? '请求权限中…' : '开启桌面通知'}
        </button>
      ) : (
        <label className="flex shrink-0 items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={active}
            disabled={permission === 'unsupported' || permission === 'denied' || busy}
            onChange={() => void onToggle()}
          />
          {statusText}
        </label>
      )}
    </section>
  );
}

function WorkspaceTile({ to, icon, label, hint, badge }: {
  to: '/board' | '/projects' | '/memory' | '/machines' | '/apps' | '/routines' | '/admin';
  icon: IconName; label: string; hint: string; badge?: number;
}) {
  return (
    <Link to={to} className="card flex items-center gap-3 p-3.5 transition-colors hover:bg-hover">
      <div className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-side text-subtle">
        <Icon name={icon} size={18} />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5 text-sm font-medium">
          <span>{label}</span>
          {!!badge && <span className="rounded-full bg-amber-500 px-1.5 text-[11px] font-semibold leading-4 text-white">{badge}</span>}
        </div>
        <div className="muted truncate text-xs">{hint}</div>
      </div>
      <Icon name="chevronRight" size={15} className="text-faint" />
    </Link>
  );
}

function AdminWorkspaceTile() {
  const ov = useAdminOverview();
  return <WorkspaceTile to="/admin" icon="shield" label="管理后台" hint="白名单、加入申请与机器管理" badge={ov.data?.pendingRequests} />;
}

function WorkspaceSection() {
  const machines = useEngine((s) => s.machines);
  const conn = useEngine((s) => s.machineConn);
  const projects = useEngine((s) => s.projects);
  const apps = useEngine((s) => s.apps);
  const routines = useEngine((s) => s.routines);
  const access = useEngine((s) => s.access);
  const [quickOpen, setQuickOpen] = useState(false);

  const allMachines = Object.values(machines);
  const online = allMachines.filter((m) => m.online && conn[m.workerId] !== 'offline').length;
  const projectCount = Object.keys(projects).length;
  const appCount = Object.keys(apps).length;
  const allRoutines = Object.values(routines);
  const activeRoutineCount = allRoutines.filter((r) => r.enabled).length;
  const isAdmin = !!access?.allowlistEnabled && access.role === 'admin';

  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold">工作区</h2>
        <button type="button" className="btn-ghost text-xs" onClick={() => setQuickOpen((v) => !v)}>
          <Icon name="inbox" size={14} />{quickOpen ? '收起快速记一条' : '快速记一条'}
        </button>
      </div>
      {quickOpen && (
        <div className="card p-3">
          <QuickAdd autoFocus />
        </div>
      )}
      <div className="grid gap-2 sm:grid-cols-2">
        <WorkspaceTile to="/board" icon="board" label="看板" hint="管理待办卡片并派发给机器" />
        <WorkspaceTile
          to="/routines"
          icon="clock"
          label="例行任务"
          hint={
            allRoutines.length > 0
              ? `${activeRoutineCount} / ${allRoutines.length} 个启用中`
              : '定时巡检、每日实验迭代与 Webhook 触发'
          }
        />
        <WorkspaceTile to="/projects" icon="folder" label="项目" hint={projectCount ? `共 ${projectCount} 个项目` : '跨机器项目与路径配置'} />
        <WorkspaceTile to="/apps" icon="globe" label="应用" hint={appCount ? `已托管 ${appCount} 个小程序` : '免运维托管小程序与内置鉴权'} />
        <WorkspaceTile to="/memory" icon="book" label="记忆" hint="全局记忆与机器 AGENTS.md" />
        <WorkspaceTile to="/machines" icon="server" label="机器" hint={`${online} / ${allMachines.length} 台在线`} />
        {isAdmin && <AdminWorkspaceTile />}
      </div>
    </section>
  );
}

export function SettingsPage() {
  return (
    <div className="flex h-full flex-col">
      <PageHeader mobileOnly title="设置" />
      <PageContainer className="space-y-6 md:space-y-8">
        <h1 className="hidden text-xl font-semibold tracking-tight md:block">设置</h1>
        <UsagePanel />
        <WorkspaceSection />
        <ApiProvidersSection />
        <LocalAsrSection />
        <BrowserNotifications />
        <CrossMachineSpawnToggle />
        <E2eToggle />
        <AutoCompact />
        <Members />
        <ApiTokens />
      </PageContainer>
    </div>
  );
}
