import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { BrowserStatus, ListeningPort, PreviewEntry } from '@nopear/protocol';
import { saasClient } from '../engine';
import { openRemoteBrowser, openRemotePreview } from '../lib/preview';
import { reportError } from '../routes/root';
import { Icon } from './Icons';

export function PortsPanel({
  workerId,
  offline,
  onPreviewsChange,
}: {
  workerId: string;
  offline: boolean;
  onPreviewsChange?: (previews: PreviewEntry[], listening: ListeningPort[]) => void;
}) {
  const [previews, setPreviews] = useState<PreviewEntry[]>([]);
  const [listening, setListening] = useState<ListeningPort[]>([]);
  const [browser, setBrowser] = useState<BrowserStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [browserBusy, setBrowserBusy] = useState(false);
  const [portInput, setPortInput] = useState('');

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const [res, b] = await Promise.all([
        saasClient().listPreviews(workerId),
        saasClient().browserStatus(workerId).catch(() => null),
      ]);
      setPreviews(res.previews);
      setListening(res.listening);
      setBrowser(b);
      onPreviewsChange?.(res.previews, res.listening);
    } catch (err) {
      reportError(err);
    } finally {
      setLoading(false);
    }
  }, [workerId, onPreviewsChange]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const openPort = async (port: number) => {
    await openRemotePreview(workerId, port, '/');
    void refresh();
  };

  const closePort = async (port: number) => {
    try {
      await saasClient().deletePreview(workerId, port);
      await refresh();
    } catch (err) {
      reportError(err);
    }
  };

  const launchBrowser = async (opts?: { cdpPort?: number; targetId?: string; url?: string }) => {
    setBrowserBusy(true);
    try {
      await openRemoteBrowser(workerId, opts);
      void refresh();
    } finally {
      setBrowserBusy(false);
    }
  };

  const stopManagedBrowser = async () => {
    setBrowserBusy(true);
    try {
      const b = await saasClient().stopBrowser(workerId);
      setBrowser(b);
      void refresh();
    } catch (err) {
      reportError(err);
    } finally {
      setBrowserBusy(false);
    }
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    const port = Number(portInput.trim());
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      reportError(new Error('请输入 1–65535 之间的端口号'));
      return;
    }
    setPortInput('');
    void openPort(port);
  };

  const procByPort = new Map(listening.map((l) => [l.port, l.process]));
  const activePorts = new Set(previews.map((p) => p.port));
  const otherListening = listening.filter((l) => !activePorts.has(l.port) && l.port !== browser?.uiPort);

  return (
    <div className="space-y-3 p-2.5 text-xs">
      <section className="card space-y-2 p-2.5">
        <div className="flex items-center gap-2">
          <Icon name="monitor" size={14} className={browser?.running ? 'text-emerald-600 dark:text-emerald-400' : 'text-subtle'} />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 font-medium text-ink">
              <span>内置浏览器</span>
              {browser?.running && <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />}
            </div>
            <div className="muted text-[11px]">
              {browser?.running
                ? `运行中（与 Agent 共享登录态${browser.cdpPort ? ` · CDP :${browser.cdpPort}` : ''}）`
                : '按需启动，支持远程登录与 Agent 协同操作'}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={offline || browserBusy}
            onClick={() => void launchBrowser()}
            className="btn-primary inline-flex h-7 flex-1 items-center justify-center gap-1.5 text-[12px]"
          >
            <Icon name="externalLink" size={12} />
            {browserBusy ? '启动中…' : browser?.running ? '打开内置浏览器' : '启动并打开浏览器'}
          </button>
          {browser?.running && (
            <button
              type="button"
              disabled={offline || browserBusy}
              onClick={() => void stopManagedBrowser()}
              title="停止内置浏览器释放内存"
              className="btn-ghost h-7 shrink-0 px-2 text-[11px] text-subtle hover:text-red-500"
            >
              停止
            </button>
          )}
        </div>
        {browser && browser.targets.length > 0 && (
          <ul className="space-y-1 border-t border-line pt-2" aria-label="浏览器标签页">
            {browser.targets.map((t) => (
              <li key={`${t.cdpPort}:${t.targetId}`} className="flex items-center gap-1.5 rounded-md px-1.5 py-1 hover:bg-hover">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1 truncate font-medium text-ink">
                    {!t.managed && <span className="chip shrink-0 font-mono text-[10px]">:{t.cdpPort}</span>}
                    <span className="truncate">{t.title || t.url}</span>
                  </div>
                  <div className="muted truncate font-mono text-[10px]">{t.url}</div>
                </div>
                <button
                  type="button"
                  disabled={offline || browserBusy}
                  onClick={() => void launchBrowser({ cdpPort: t.cdpPort, targetId: t.targetId })}
                  className="btn-ghost h-6 shrink-0 px-2 text-[11px]"
                >
                  接管
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <form onSubmit={onSubmit} className="flex items-center gap-1.5">
        <input
          type="text"
          inputMode="numeric"
          placeholder="输入端口号，如 5173"
          aria-label="端口号"
          disabled={offline}
          value={portInput}
          onChange={(e) => setPortInput(e.target.value)}
          className="input h-8 min-w-0 flex-1 py-0 font-mono text-[12px]"
        />
        <button type="submit" disabled={offline || !portInput.trim()} className="btn-primary h-8 shrink-0 px-2.5 text-[12px]">
          打开
        </button>
        <button
          type="button"
          onClick={() => void refresh()}
          disabled={loading}
          title="刷新端口列表"
          aria-label="刷新端口列表"
          className="btn-icon h-8 w-8 shrink-0"
        >
          <Icon name="refresh" size={14} className={loading ? 'animate-spin' : ''} />
        </button>
      </form>

      {previews.length > 0 && (
        <section className="space-y-1.5">
          <div className="muted px-1 text-[11px] font-medium">已代理端口（{previews.length}）</div>
          <ul className="space-y-1.5" aria-label="已代理端口">
            {previews.map((p) => {
              const proc = procByPort.get(p.port);
              const isBrowserUi = p.port === browser?.uiPort;
              return (
                <li key={p.port} className="card flex items-center gap-2 px-2.5 py-2">
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="font-mono font-semibold text-ink">:{p.port}</span>
                      {isBrowserUi ? <span className="chip">内置浏览器</span> : proc ? <span className="chip truncate">{proc}</span> : null}
                    </div>
                    <div className="muted truncate font-mono text-[11px]" title={p.origin}>
                      {p.origin.replace(/^https?:\/\//, '')}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={offline}
                    onClick={() => void openPort(p.port)}
                    title={`打开 :${p.port}`}
                    aria-label={`打开端口 ${p.port}`}
                    className="btn-ghost inline-flex h-7 shrink-0 items-center gap-1 px-2 text-[11px]"
                  >
                    <Icon name="externalLink" size={12} />打开
                  </button>
                  <button
                    type="button"
                    onClick={() => void closePort(p.port)}
                    title={`关闭 :${p.port} 代理`}
                    aria-label={`关闭端口 ${p.port} 代理`}
                    className="btn-icon h-7 w-7 shrink-0 text-subtle hover:text-red-500"
                  >
                    <Icon name="x" size={13} />
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {otherListening.length > 0 && (
        <section className="space-y-1.5">
          <div className="muted px-1 text-[11px] font-medium">本机监听中（{otherListening.length}）</div>
          <ul className="space-y-1" aria-label="本机监听端口">
            {otherListening.map((l) => (
              <li key={l.port} className="card flex items-center gap-2 px-2.5 py-1.5">
                <span className="font-mono font-medium text-ink">:{l.port}</span>
                {l.process && <span className="muted min-w-0 flex-1 truncate font-mono text-[11px]">{l.process}</span>}
                {!l.process && <span className="flex-1" />}
                <button
                  type="button"
                  disabled={offline}
                  onClick={() => void openPort(l.port)}
                  title={`代理并打开 :${l.port}`}
                  aria-label={`代理并打开端口 ${l.port}`}
                  className="btn-ghost inline-flex h-6 shrink-0 items-center gap-1 px-2 text-[11px]"
                >
                  <Icon name="externalLink" size={12} />打开
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {!loading && previews.length === 0 && otherListening.length === 0 && (
        <p className="muted px-3 py-4 text-center text-xs">
          {offline ? '机器当前离线' : '暂无已代理或监听中的端口，可直接输入端口号打开'}
        </p>
      )}
    </div>
  );
}
