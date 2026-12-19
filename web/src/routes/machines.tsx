import { useEffect, useState } from 'react';
import { Link } from '@tanstack/react-router';
import type { InstallCodeResult, Machine } from '@nopear/protocol';
import { machineUpdateView, type UpdateTone } from '@nopear/core';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { engine, saasClient, useEngine } from '../engine';
import { PageContainer, PageHeader } from '../components/PageHeader';
import { getDesktopBridge, isDesktopApp, type LocalWorkerSnapshot } from '../lib/desktop';
import { relativeTime } from '../lib/format';
import { reportError } from './root';
import { isForeignSaas, parseClaimLink } from '../lib/claimLink';

/** 「添加机器」: one-time install code + `curl … | bash` command (installs the worker and auto-claims it to this account). */
function AddMachine({ onClose }: { onClose: () => void }) {
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<InstallCodeResult | null>(null);
  const [copied, setCopied] = useState(false);
  const generate = async () => {
    setBusy(true);
    try { setResult(await engine.createInstallCode(label.trim() || undefined)); setCopied(false); } catch (e) { reportError(e); } finally { setBusy(false); }
  };
  const copy = (text: string) => { navigator.clipboard.writeText(text).then(() => setCopied(true), reportError); };
  return (
    <div className="card mt-4 space-y-2 p-3 text-xs">
      <div className="flex flex-wrap gap-2">
        <input className="input min-w-0 flex-1 text-xs" placeholder="机器名称（可选）" value={label} onChange={(e) => setLabel(e.target.value)} />
        <button className="btn-primary shrink-0 text-xs" disabled={busy} onClick={() => void generate()}>{result ? '重新生成' : '生成安装命令'}</button>
        <button className="btn-ghost shrink-0 text-xs" onClick={onClose}>关闭</button>
      </div>
      {result && (
        <>
          <p className="muted">在新机器（macOS / Linux / WSL2）的终端执行下面的命令：安装依赖与 worker、注册为后台服务（macOS 用 launchd，Linux 用 systemd），并自动认领到你的账号。</p>
          <div className="flex items-center gap-2">
            <code className="surface min-w-0 flex-1 overflow-x-auto whitespace-nowrap rounded p-2 font-mono">{result.command}</code>
            <button className="btn-ghost shrink-0 text-xs" onClick={() => copy(result.command)}>{copied ? '已复制' : '复制'}</button>
          </div>
          <p className="muted">安装码一次性有效，{new Date(result.expiresAt).toLocaleString('zh-CN')} 前可用。</p>
        </>
      )}
    </div>
  );
}

const TONE: Record<UpdateTone, string> = {
  ok: 'text-emerald-700 dark:text-emerald-400', info: 'text-subtle', warn: 'text-amber-700 dark:text-amber-400',
  busy: 'text-sky-700 dark:text-sky-400', bad: 'text-red-600 dark:text-red-400',
};

/** Worker version state + one-click update (or the command to run on that machine). */
export function UpdateLine({ m }: { m: Machine }) {
  const [copied, setCopied] = useState(false);
  const saasUrl = useEngine((s) => s.saasUrl);
  const origin = isDesktopApp() ? saasUrl : window.location.origin;
  const v = machineUpdateView(m, origin);
  if (!v) return null;
  return (
    <div className="mt-1 space-y-1 text-[12px]" data-update={m.workerId}>
      <div className="flex flex-wrap items-center gap-2">
        <span className={`${TONE[v.tone]} ${v.tone === 'busy' ? 'animate-pulse' : ''}`}>{v.label}</span>
        {v.canUpdate && (
          <button className="btn-primary px-2 py-0.5 text-[11px]" title="下载新版本，等这台机器上的会话都空闲后自动重启"
            onClick={() => engine.updateMachine(m.workerId).catch(reportError)}>更新</button>
        )}
      </div>
      {v.hint && <div className="muted text-[11px]">{v.hint}</div>}
      {v.command && (
        <div className="flex items-center gap-2">
          <code className="min-w-0 flex-1 truncate rounded bg-hover px-2 py-1 font-mono text-[11px]">{v.command}</code>
          <button className="btn-ghost px-2 py-0.5 text-[11px]" onClick={() => { void navigator.clipboard?.writeText(v.command!); setCopied(true); setTimeout(() => setCopied(false), 1500); }}>
            {copied ? '已复制' : '复制'}
          </button>
        </div>
      )}
    </div>
  );
}

function DesktopLocalWorkerCard() {
  const bridge = getDesktopBridge();
  const saasUrl = useEngine((s) => s.saasUrl);
  const machines = useEngine((s) => s.machines);
  const [snap, setSnap] = useState<LocalWorkerSnapshot | null>(() => bridge?.bootstrapSeed?.localWorker ?? null);
  const [showLogs, setShowLogs] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!bridge) return;
    void bridge.localWorker.getState().then(setSnap);
    return bridge.localWorker.onStateChange(setSnap);
  }, [bridge]);

  if (!bridge || !snap) return null;
  const isRunning = snap.status === 'running' || snap.status === 'externalRunning';
  const isClaimed = Boolean(snap.localWorkerId && machines[snap.localWorkerId]);

  const startOrClaim = async () => {
    setBusy(true);
    try {
      let code: string | undefined;
      if (!isClaimed) {
        const minted = await engine.createInstallCode('本机 Mac');
        code = minted.code;
      }
      setSnap(await bridge.localWorker.start(saasUrl, code));
    } catch (e) {
      reportError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card space-y-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className={`h-2.5 w-2.5 rounded-full ${isRunning ? 'bg-emerald-500' : snap.status === 'error' ? 'bg-red-500' : 'bg-zinc-400'}`} />
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-semibold">本机内置 Worker 托管</span>
              {snap.directReady && (
                <span
                  className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300"
                  title="本机会话数据面（发消息、流式输出、附件预览、内置浏览器）已直连本地 Unix Socket，不绕经公网服务器"
                >
                  本地直连
                </span>
              )}
            </div>
            <div className="muted text-xs">
              {snap.shortLabel}
              {snap.localWorkerId ? ` · ${snap.localWorkerId}` : ''}
            </div>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {snap.status === 'externalRunning' && snap.launchdLabel && (
            <button
              className="btn-ghost border panel text-xs"
              disabled={busy}
              onClick={() => { setBusy(true); void bridge.localWorker.takeoverLaunchd(saasUrl).then(setSnap).finally(() => setBusy(false)); }}
            >
              接管 launchd 服务
            </button>
          )}
          {isRunning ? (
            <>
              <button
                className="btn-ghost border panel text-xs"
                disabled={busy}
                onClick={() => { setBusy(true); void bridge.localWorker.restart(saasUrl).then(setSnap).finally(() => setBusy(false)); }}
              >
                重启
              </button>
              {(snap.status === 'running' || (snap.status === 'externalRunning' && !snap.launchdLabel)) && (
                <button
                  className="btn-ghost border panel text-xs"
                  disabled={busy}
                  onClick={() => void bridge.localWorker.stop().then(setSnap)}
                >
                  停止
                </button>
              )}
            </>
          ) : (
            <button className="btn-primary text-xs" disabled={busy} onClick={() => void startOrClaim()}>
              {busy ? '启动中…' : '立即启动'}
            </button>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-4 text-xs text-subtle">
        <label className="inline-flex cursor-pointer items-center gap-1.5">
          <input
            type="checkbox"
            checked={snap.autoStartEnabled}
            onChange={(e) => void bridge.localWorker.setAutoStart(e.target.checked, saasUrl).then(setSnap)}
          />
          <span>打开客户端时自动上线本机 Worker</span>
        </label>
        <label className="inline-flex cursor-pointer items-center gap-1.5">
          <input
            type="checkbox"
            checked={snap.preventSleepEnabled}
            onChange={(e) => void bridge.localWorker.setPreventSleep(e.target.checked).then(setSnap)}
          />
          <span>防休眠保持在线</span>
        </label>
        <button className="ml-auto text-accent hover:underline" onClick={() => setShowLogs((v) => !v)}>
          {showLogs ? '收起日志' : '查看本机日志'}
        </button>
      </div>

      {showLogs && (
        <pre className="max-h-48 overflow-auto rounded-lg border border-line bg-code p-2.5 font-mono text-[11px] leading-5 text-subtle">
          {snap.recentLogs.length > 0 ? snap.recentLogs.join('\n') : '暂无日志'}
        </pre>
      )}
    </div>
  );
}

export function MachinesPage() {
  const machines = useEngine((s) => s.machines);
  const conn = useEngine((s) => s.machineConn);
  const myPub = useEngine((s) => s.clientPub);
  const qc = useQueryClient();
  const clients = useQuery({ queryKey: ['clients'], queryFn: () => saasClient().listClients() });
  const [link, setLink] = useState('');
  const [editing, setEditing] = useState<Record<string, string>>({});
  const [adding, setAdding] = useState(false);

  const claim = async () => {
    const p = parseClaimLink(link);
    if (!p) { reportError(new Error('无效的认领链接')); return; }
    if (isForeignSaas(p, engine.store.getState().saasUrl)
      && !confirm(`该链接指向另一个 SaaS（${p.saasUrl}），而当前登录的是 ${engine.store.getState().saasUrl}。仍要在当前 SaaS 上认领吗？`)) return;
    try { await engine.claim(p.workerId, p.claimToken); setLink(''); } catch (e) { reportError(e); }
  };
  const list = Object.values(machines).sort((a, b) => a.label.localeCompare(b.label));
  return (
    <div className="flex h-full flex-col">
      <PageHeader
        mobileOnly
        title="机器"
        actions={<button className="btn-primary text-xs" onClick={() => setAdding(!adding)}>＋ 添加机器</button>}
      />
      <PageContainer className="space-y-6 md:space-y-8">
        {isDesktopApp() && <DesktopLocalWorkerCard />}
        <section>
          <div className="hidden items-center gap-3 md:flex">
            <div className="flex-1">
              <h1 className="text-xl font-semibold tracking-tight">机器</h1>
              <p className="muted mt-1 text-sm">每台机器运行一个 worker，经 SaaS 中转（可在设置里开启端到端加密）。</p>
            </div>
            <button className="btn-primary shrink-0" onClick={() => setAdding(!adding)}>＋ 添加机器</button>
          </div>
          <p className="muted text-xs md:hidden">每台机器运行一个 worker，经 SaaS 中转（可在设置里开启端到端加密）。</p>
          {adding && <AddMachine onClose={() => setAdding(false)} />}
          <div className="card mt-4 flex flex-col gap-2 p-3 sm:flex-row">
            <input className="input min-w-0 flex-1 font-mono text-xs" placeholder="粘贴 worker 终端打印的认领链接（…/claim?w=…&t=…）" value={link} onChange={(e) => setLink(e.target.value)} />
            <button className="btn-primary shrink-0 justify-center" disabled={!link.trim()} onClick={() => void claim()}>认领</button>
          </div>
          <div className="mt-4 space-y-2">
            {list.length === 0 && <p className="muted text-sm">还没有认领任何机器。</p>}
            {list.map((m) => {
              const online = m.online && conn[m.workerId] !== 'offline';
              const edit = editing[m.workerId];
              return (
                <div key={m.workerId} className="card flex flex-col gap-2 p-3 text-sm sm:flex-row sm:items-center sm:gap-3">
                  <div className="flex min-w-0 flex-1 items-start gap-2.5 sm:items-center">
                    <span className={`mt-1.5 sm:mt-0 h-2 w-2 shrink-0 rounded-full ${online ? 'bg-emerald-500' : 'bg-zinc-300 dark:bg-zinc-600'}`} />
                    <div className="min-w-0 flex-1">
                      {edit !== undefined ? (
                        <input className="input h-8 sm:h-7 max-w-xs py-0" autoFocus value={edit}
                          onChange={(e) => setEditing({ ...editing, [m.workerId]: e.target.value })}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') setEditing({});
                            if (e.key === 'Enter') { engine.renameMachine(m.workerId, edit.trim()).catch(reportError); setEditing({}); }
                          }} />
                      ) : <div className="truncate font-medium">{m.label || m.workerId}</div>}
                      <div className="muted break-all font-mono text-[11px]">{m.workerId} · v{m.version || '?'}{m.update?.build ? `（${m.update.build}）` : ''} · {online ? '在线' : m.lastSeenAt ? `离线（${relativeTime(m.lastSeenAt)}）` : '离线'}</div>
                      <UpdateLine m={m} />
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1 border-t border-line/60 pt-2 sm:border-0 sm:pt-0">
                    <Link to="/memory/$workerId" params={{ workerId: m.workerId }} className="btn-ghost text-xs" title="编辑这台机器的 AGENTS.md 记忆">机器记忆</Link>
                    <button className="btn-ghost text-xs" onClick={() => setEditing({ [m.workerId]: m.label })}>重命名</button>
                    <button className="btn-danger text-xs" onClick={() => { if (confirm(`解绑「${m.label || m.workerId}」？worker 会回到未认领状态。`)) engine.removeMachine(m.workerId).catch(reportError); }}>解绑</button>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
        <section>
          <h2 className="text-sm font-semibold">已登记客户端</h2>
          <p className="muted mt-1 text-xs">每个浏览器 / 手机一把密钥。吊销后它将无法再解密或控制你的机器。</p>
          <div className="mt-3 space-y-1.5">
            {clients.isLoading && <p className="muted text-xs">加载中…</p>}
            {clients.data?.clients.map((c) => (
              <div key={c.clientPub} className="card flex flex-wrap items-center gap-2 px-3 py-2 text-xs sm:flex-nowrap sm:gap-3">
                <span className="font-medium">{c.label}</span>
                {c.clientPub === myPub && <span className="chip">当前</span>}
                <span className="muted min-w-0 flex-1 truncate font-mono">{c.clientPub}</span>
                <span className="muted shrink-0">{relativeTime(c.createdAt)}</span>
                <button className="btn-danger shrink-0 px-2 py-0.5 text-xs" onClick={async () => {
                  if (!confirm(c.clientPub === myPub ? '吊销当前浏览器？之后需要重新登录。' : `吊销「${c.label}」？`)) return;
                  try { await saasClient().deleteClient(c.clientPub); await qc.invalidateQueries({ queryKey: ['clients'] }); } catch (e) { reportError(e); }
                }}>吊销</button>
              </div>
            ))}
          </div>
        </section>
      </PageContainer>
    </div>
  );
}
