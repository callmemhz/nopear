import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from '@tanstack/react-router';
import {
  APP_VISIBILITIES,
  type AppLogLevel,
  type AppVisibility,
  type HostedApp,
  type HostedAppLogEntry,
} from '@nopear/protocol';
import {
  APP_VISIBILITY_HINT,
  APP_VISIBILITY_LABEL,
  APP_VISIBILITY_SHORT,
  formatAllowedEmailsInput,
  formatSpaceDomainPattern,
  isValidSpaceSlug,
  parseAllowedEmailsInput,
  sortHostedApps,
} from '@nopear/core';
import { engine, useEngine } from '../engine';
import { Icon } from '../components/Icons';
import { PageContainer, PageHeader } from '../components/PageHeader';
import { getDesktopBridge, isDesktopApp } from '../lib/desktop';
import { formatBytes, relativeTime } from '../lib/format';
import { useWorkbench } from '../workbench/splitTree';
import { reportError } from './root';

type AppCardTab = 'auth' | 'secrets' | 'releases' | 'logs';

function visibilityBadgeClass(v: AppVisibility): string {
  if (v === 'public') {
    return 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300';
  }
  if (v === 'restricted') {
    return 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300';
  }
  return 'border-zinc-300 bg-zinc-100 text-zinc-700 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300';
}

function SpaceHeaderCard() {
  const saasUrl = useEngine((s) => s.saasUrl);
  const spaceSlug = useEngine((s) => s.settings?.spaceSlug);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);

  const startEdit = () => {
    setDraft(spaceSlug ?? '');
    setEditing(true);
  };

  const save = async () => {
    const clean = draft.trim().toLowerCase();
    if (!isValidSpaceSlug(clean)) {
      reportError(new Error('空间标识需为 2–20 位小写字母或数字（不能包含连字符 -）'));
      return;
    }
    setBusy(true);
    try {
      await engine.setSpaceSlug(clean);
      setEditing(false);
    } catch (e) {
      reportError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card space-y-2.5 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-sm font-semibold">个人托管空间</div>
          <p className="muted mt-0.5 text-xs">
            在任意会话中让 Agent 调用 <code className="rounded bg-side px-1 py-0.5 font-mono">app_deploy</code>，即可免配服务器直出独立域名、内置 Google OAuth 鉴权与专属 SQLite 数据库。
          </p>
        </div>
        {!editing ? (
          <button type="button" className="btn-ghost text-xs" onClick={startEdit}>
            修改空间标识
          </button>
        ) : null}
      </div>

      {!editing ? (
        <div className="flex flex-wrap items-center gap-2 rounded-lg bg-side px-3 py-2 text-xs">
          <span className="muted">专属域名格式：</span>
          <code className="font-mono font-medium text-ink">
            {formatSpaceDomainPattern(saasUrl, spaceSlug)}
          </code>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <input
            className="input w-48 font-mono text-xs"
            value={draft}
            onChange={(e) => setDraft(e.target.value.toLowerCase().replace(/[^a-z0-9]/g, ''))}
            placeholder="如 zhaohe（2-20位字母数字）"
            maxLength={20}
            autoFocus
          />
          <button type="button" className="btn-primary text-xs" disabled={busy} onClick={() => void save()}>
            {busy ? '保存中…' : '保存'}
          </button>
          <button type="button" className="btn-ghost text-xs" disabled={busy} onClick={() => setEditing(false)}>
            取消
          </button>
        </div>
      )}
    </section>
  );
}

function HostedAppCard({ app }: { app: HostedApp }) {
  const desktop = isDesktopApp();
  const navigate = useNavigate();
  const [expandedTab, setExpandedTab] = useState<AppCardTab | null>(null);
  const [copied, setCopied] = useState(false);
  const [opening, setOpening] = useState(false);
  const [busy, setBusy] = useState(false);

  // Auth tab state
  const [visDraft, setVisDraft] = useState<AppVisibility>(app.visibility);
  const [allowMembersDraft, setAllowMembersDraft] = useState(app.allowWorkspaceMembers);
  const [emailsDraft, setEmailsDraft] = useState(() => formatAllowedEmailsInput(app.allowedEmails));

  // Secrets tab state
  const [secretKeyDraft, setSecretKeyDraft] = useState('');
  const [secretValDraft, setSecretValDraft] = useState('');

  // Logs tab state
  const [logs, setLogs] = useState<HostedAppLogEntry[]>([]);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logLevelFilter, setLogLevelFilter] = useState<'all' | AppLogLevel>('all');

  useEffect(() => {
    setVisDraft(app.visibility);
    setAllowMembersDraft(app.allowWorkspaceMembers);
    setEmailsDraft(formatAllowedEmailsInput(app.allowedEmails));
  }, [app.visibility, app.allowWorkspaceMembers, app.allowedEmails]);

  const loadLogs = async (lvl: 'all' | AppLogLevel = logLevelFilter) => {
    setLogsLoading(true);
    try {
      const items = await engine.getAppLogs(app.id, {
        limit: 60,
        ...(lvl !== 'all' ? { level: lvl } : {}),
      });
      setLogs(items);
    } catch (e) {
      reportError(e);
    } finally {
      setLogsLoading(false);
    }
  };

  const toggleTab = (tab: AppCardTab) => {
    if (expandedTab === tab) {
      setExpandedTab(null);
      return;
    }
    setExpandedTab(tab);
    if (tab === 'logs') void loadLogs();
  };

  const copyUrl = () => {
    navigator.clipboard
      .writeText(app.url)
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      })
      .catch(reportError);
  };

  const launchApp = async (inBrowserPane: boolean) => {
    setOpening(true);
    try {
      const launchUrl = app.visibility === 'public' ? app.url : await engine.openAppUrl(app.id);
      if (inBrowserPane && desktop) {
        useWorkbench.getState().openBrowser(launchUrl, { split: 'horizontal', reuseExisting: true });
        void navigate({ to: '/' });
      } else if (desktop) {
        await getDesktopBridge()?.openExternal(launchUrl);
      } else {
        window.open(launchUrl, '_blank', 'noopener,noreferrer');
      }
    } catch (e) {
      reportError(e);
    } finally {
      setOpening(false);
    }
  };

  const saveAuth = async () => {
    setBusy(true);
    try {
      await engine.updateApp(app.id, {
        visibility: visDraft,
        allowWorkspaceMembers: allowMembersDraft,
        allowedEmails: parseAllowedEmailsInput(emailsDraft),
      });
    } catch (e) {
      reportError(e);
    } finally {
      setBusy(false);
    }
  };

  const toggleEnabled = async () => {
    setBusy(true);
    try {
      await engine.updateApp(app.id, { enabled: !app.enabled });
    } catch (e) {
      reportError(e);
    } finally {
      setBusy(false);
    }
  };

  const addOrUpdateSecret = async () => {
    const key = secretKeyDraft.trim();
    const val = secretValDraft;
    if (!key || !val) return;
    setBusy(true);
    try {
      await engine.updateApp(app.id, { secrets: { [key]: val } });
      setSecretKeyDraft('');
      setSecretValDraft('');
    } catch (e) {
      reportError(e);
    } finally {
      setBusy(false);
    }
  };

  const deleteSecret = async (key: string) => {
    if (!confirm(`删除环境变量「${key}」？`)) return;
    setBusy(true);
    try {
      await engine.updateApp(app.id, { secrets: { [key]: null } });
    } catch (e) {
      reportError(e);
    } finally {
      setBusy(false);
    }
  };

  const rollbackTo = async (versionId: string) => {
    if (!confirm(`确定将「${app.title}」回滚到版本 ${versionId}？（应用专属 SQLite 数据库不会被回滚或清空）`)) return;
    setBusy(true);
    try {
      await engine.updateApp(app.id, { rollbackToVersion: versionId });
    } catch (e) {
      reportError(e);
    } finally {
      setBusy(false);
    }
  };

  const removeApp = async () => {
    if (!confirm(`确定永久下线并删除小程序「${app.title} (${app.slug})」及其全部静态版本与 SQLite 数据？此操作不可撤销。`)) return;
    setBusy(true);
    try {
      await engine.deleteApp(app.id);
    } catch (e) {
      reportError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <article className="card space-y-3 p-4" data-testid={`hosted-app-card-${app.slug}`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`inline-block h-2 w-2 shrink-0 rounded-full ${
                app.enabled ? 'bg-emerald-500' : 'bg-zinc-400'
              }`}
              title={app.enabled ? '运行中' : '已暂停'}
            />
            <h2 className="truncate text-sm font-semibold">{app.title}</h2>
            <code className="rounded bg-side px-1.5 py-0.5 font-mono text-[11px] text-subtle">{app.slug}</code>
            <span className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${visibilityBadgeClass(app.visibility)}`}>
              {APP_VISIBILITY_SHORT[app.visibility]}
            </span>
            {!app.enabled && (
              <span className="rounded-full bg-zinc-200 px-2 py-0.5 text-[11px] text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400">
                已暂停
              </span>
            )}
          </div>
          {app.description && <p className="muted mt-1 text-xs">{app.description}</p>}
          <div className="muted mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]">
            <span>版本：{app.activeVersionId ?? '未发布'}</span>
            <span>静态：{formatBytes(app.storageBytes)}</span>
            {app.hasApi && <span>后端：/api 沙箱</span>}
            {(app.dbBytes > 0 || app.hasApi) && <span>SQLite：{formatBytes(app.dbBytes)}</span>}
            {app.secretKeys.length > 0 && <span>密钥：{app.secretKeys.length} 项</span>}
            <span>更新于 {relativeTime(app.updatedAt)}</span>
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {desktop && (
            <button
              type="button"
              className="btn-ghost border panel px-2.5 py-1 text-xs"
              disabled={opening || !app.enabled}
              onClick={() => void launchApp(true)}
              title="在右侧内置浏览器分屏中免登录打开并调试"
            >
              <Icon name="monitor" size={13} /> 右侧预览
            </button>
          )}
          <button
            type="button"
            className="btn-primary px-2.5 py-1 text-xs"
            disabled={opening || !app.enabled}
            onClick={() => void launchApp(false)}
          >
            <Icon name="externalLink" size={13} /> {opening ? '打开中…' : '打开'}
          </button>
        </div>
      </div>

      {/* URL Bar */}
      <div className="flex items-center gap-2 rounded-lg bg-side px-3 py-1.5 text-xs">
        <Icon name="globe" size={13} className="text-subtle" />
        <code className="min-w-0 flex-1 truncate font-mono text-subtle">{app.url}</code>
        <button type="button" className="btn-ghost px-1.5 py-0.5 text-[11px]" onClick={copyUrl}>
          {copied ? '已复制' : '复制链接'}
        </button>
      </div>

      {/* Action Tabs */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2.5 text-xs">
        <div className="flex flex-wrap items-center gap-1">
          {(
            [
              ['auth', '访问鉴权'],
              ['secrets', `Secrets (${app.secretKeys.length})`],
              ['releases', `版本 (${app.releases.length})`],
              ['logs', '运行日志'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => toggleTab(id)}
              className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
                expandedTab === id ? 'bg-ink text-app' : 'text-subtle hover:bg-hover hover:text-ink'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            className="btn-ghost px-2 py-1 text-xs"
            disabled={busy}
            onClick={() => void toggleEnabled()}
          >
            {app.enabled ? '暂停访问' : '恢复访问'}
          </button>
          <button
            type="button"
            className="btn-danger px-2 py-1 text-xs"
            disabled={busy}
            onClick={() => void removeApp()}
          >
            删除
          </button>
        </div>
      </div>

      {/* Expanded Tab Panels */}
      {expandedTab === 'auth' && (
        <div className="space-y-3 rounded-lg border border-line bg-side/50 p-3 text-xs">
          <div className="grid gap-2 sm:grid-cols-3">
            {APP_VISIBILITIES.map((v) => (
              <button
                key={v}
                type="button"
                onClick={() => setVisDraft(v)}
                className={`rounded-lg border p-2.5 text-left transition ${
                  visDraft === v
                    ? 'border-ink bg-app shadow-xs'
                    : 'border-line bg-app/50 hover:bg-hover'
                }`}
              >
                <div className="font-semibold">{APP_VISIBILITY_LABEL[v]}</div>
                <div className="muted mt-0.5 text-[11px] leading-snug">{APP_VISIBILITY_HINT[v]}</div>
              </button>
            ))}
          </div>

          {visDraft === 'restricted' && (
            <div className="space-y-2.5 pt-1">
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={allowMembersDraft}
                  onChange={(e) => setAllowMembersDraft(e.target.checked)}
                />
                <span>允许当前 NoPear 工作区白名单内的全部成员访问</span>
              </label>
              <div className="space-y-1">
                <label className="muted block">额外授权的 Google 邮箱（多个用逗号或换行分隔）</label>
                <textarea
                  rows={2}
                  className="input font-mono text-xs"
                  placeholder="friend@gmail.com, teammate@company.com"
                  value={emailsDraft}
                  onChange={(e) => setEmailsDraft(e.target.value)}
                />
              </div>
            </div>
          )}

          <div className="flex justify-end">
            <button type="button" className="btn-primary text-xs" disabled={busy} onClick={() => void saveAuth()}>
              {busy ? '保存中…' : '保存访问权限'}
            </button>
          </div>
        </div>
      )}

      {expandedTab === 'secrets' && (
        <div className="space-y-3 rounded-lg border border-line bg-side/50 p-3 text-xs">
          <p className="muted">
            加密存储于云端，仅注入小程序后端 <code className="font-mono">env.secrets</code>，前端网页无法读取。
          </p>
          {app.secretKeys.length === 0 ? (
            <div className="muted">暂未配置任何环境变量。</div>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {app.secretKeys.map((k) => (
                <span key={k} className="inline-flex items-center gap-1.5 rounded-md border border-line bg-app px-2 py-1 font-mono">
                  <span>{k}</span>
                  <button
                    type="button"
                    className="text-subtle hover:text-red-500"
                    disabled={busy}
                    onClick={() => void deleteSecret(k)}
                    title={`删除 ${k}`}
                  >
                    ✕
                  </button>
                </span>
              ))}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <input
              className="input w-40 font-mono text-xs"
              placeholder="变量名 (如 API_KEY)"
              value={secretKeyDraft}
              onChange={(e) => setSecretKeyDraft(e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, ''))}
            />
            <input
              type="password"
              className="input min-w-[180px] flex-1 font-mono text-xs"
              placeholder="变量值（保存后不可明文查看，同名将覆盖）"
              value={secretValDraft}
              onChange={(e) => setSecretValDraft(e.target.value)}
            />
            <button
              type="button"
              className="btn-primary shrink-0 text-xs"
              disabled={busy || !secretKeyDraft.trim() || !secretValDraft}
              onClick={() => void addOrUpdateSecret()}
            >
              保存密钥
            </button>
          </div>
        </div>
      )}

      {expandedTab === 'releases' && (
        <div className="space-y-1.5 rounded-lg border border-line bg-side/50 p-3 text-xs">
          {app.releases.length === 0 ? (
            <div className="muted">暂无发版记录。</div>
          ) : (
            app.releases.map((rel) => {
              const isCurrent = rel.versionId === app.activeVersionId;
              return (
                <div
                  key={rel.versionId}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-app px-3 py-2"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <code className="font-mono font-semibold">{rel.versionId}</code>
                      {isCurrent && (
                        <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                          当前生效
                        </span>
                      )}
                      {rel.hasApi && <span className="muted text-[11px]">含 /api</span>}
                      <span className="muted text-[11px]">
                        {rel.fileCount} 个文件 · {formatBytes(rel.sizeBytes)} · {relativeTime(rel.createdAt)}
                      </span>
                    </div>
                    {rel.note && <div className="muted mt-0.5 truncate text-[11px]">{rel.note}</div>}
                  </div>
                  {!isCurrent && (
                    <button
                      type="button"
                      className="btn-ghost border panel px-2 py-0.5 text-[11px]"
                      disabled={busy}
                      onClick={() => void rollbackTo(rel.versionId)}
                    >
                      回滚到此版本
                    </button>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}

      {expandedTab === 'logs' && (
        <div className="space-y-2 rounded-lg border border-line bg-side/50 p-3 text-xs">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              {(['all', 'error'] as const).map((lvl) => (
                <button
                  key={lvl}
                  type="button"
                  onClick={() => {
                    setLogLevelFilter(lvl);
                    void loadLogs(lvl);
                  }}
                  className={`rounded px-2 py-0.5 text-[11px] ${
                    logLevelFilter === lvl ? 'bg-ink text-app' : 'text-subtle hover:bg-hover'
                  }`}
                >
                  {lvl === 'all' ? '全部日志' : '仅看报错'}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="btn-ghost px-2 py-0.5 text-[11px]"
              disabled={logsLoading}
              onClick={() => void loadLogs()}
            >
              <Icon name="refresh" size={12} /> {logsLoading ? '刷新中…' : '刷新'}
            </button>
          </div>

          {logs.length === 0 ? (
            <div className="muted py-2">{logsLoading ? '加载日志中…' : '暂无日志记录。'}</div>
          ) : (
            <div className="max-h-64 space-y-1 overflow-y-auto rounded border border-line bg-app p-2 font-mono text-[11px]">
              {logs.map((l) => (
                <div
                  key={l.id}
                  className={
                    l.level === 'error'
                      ? 'text-red-600 dark:text-red-400'
                      : l.level === 'warn'
                        ? 'text-amber-600 dark:text-amber-400'
                        : 'text-zinc-700 dark:text-zinc-300'
                  }
                >
                  <span className="text-faint">[{new Date(l.ts).toLocaleTimeString()}]</span>{' '}
                  {l.userEmail ? <span className="text-subtle">({l.userEmail}) </span> : null}
                  <span className="whitespace-pre-wrap break-all">{l.message}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </article>
  );
}

export function AppsPage() {
  const appsMap = useEngine((s) => s.apps);
  const apps = useMemo(() => sortHostedApps(appsMap), [appsMap]);
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    void engine.refreshApps().catch(() => {});
  }, []);

  const refresh = async () => {
    setRefreshing(true);
    try {
      await engine.refreshApps();
    } catch (e) {
      reportError(e);
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title="托管应用"
        leading={
          <Link to="/settings" className="btn-icon h-8 w-8" aria-label="返回设置">
            <Icon name="arrowLeft" size={16} />
          </Link>
        }
        actions={
          <button type="button" className="btn-ghost text-xs" disabled={refreshing} onClick={() => void refresh()}>
            <Icon name="refresh" size={14} /> {refreshing ? '刷新中…' : '刷新'}
          </button>
        }
      />
      <PageContainer className="space-y-4">
        <SpaceHeaderCard />

        {apps.length === 0 ? (
          <div className="card space-y-2 p-8 text-center">
            <div className="text-sm font-medium">还没有部署任何托管应用</div>
            <p className="muted mx-auto max-w-md text-xs leading-relaxed">
              直接在任意机器会话或总控室里对 Agent 说：
              <br />
              <span className="text-ink">
                「帮我写一个周末聚餐报名小程序，带 SQLite 存报名名单，部署到 NoPear 并设为公开访问」
              </span>
              <br />
              Agent 会自动编译发布并返回专属 <code className="font-mono">*.nopear.dev</code> 链接。
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {apps.map((app) => (
              <HostedAppCard key={app.id} app={app} />
            ))}
          </div>
        )}
      </PageContainer>
    </div>
  );
}
