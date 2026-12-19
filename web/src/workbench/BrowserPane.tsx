import { createElement, useEffect, useRef, useState } from 'react';
import { engine, saasClient, useEngine } from '../engine';
import { Icon } from '../components/Icons';
import { getDesktopBridge, isDesktopApp } from '../lib/desktop';
import { openRemoteBrowser } from '../lib/preview';
import { reportError } from '../routes/root';
import { collectLeaves, getActiveTab, resolveChatTargetLeaf, useWorkbench, type SessionRef } from './splitTree';

interface ElectronWebviewElement extends HTMLElement {
  src: string;
  canGoBack(): boolean;
  canGoForward(): boolean;
  goBack(): void;
  goForward(): void;
  reload(): void;
  loadURL(url: string): Promise<void>;
  getURL(): string;
  getTitle(): string;
  getWebContentsId(): number;
  isDevToolsOpened(): boolean;
  openDevTools(): void;
  closeDevTools(): void;
}

interface ConsoleItem {
  level: string;
  message: string;
  source?: string;
  line?: number;
  ts: string;
}

function normalizeOmniboxUrl(raw: string): string {
  const t = raw.trim();
  if (!t) return 'about:blank';
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(t)) return t;
  if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d+)?(\/|$)/i.test(t)) return `http://${t}`;
  if (/^:\d+(\/|$)/.test(t)) return `http://localhost${t}`;
  if (!t.includes('.') && !t.includes('/')) {
    return `https://www.google.com/search?q=${encodeURIComponent(t)}`;
  }
  return `https://${t}`;
}

/** Find the nearest active session in any sibling pane so 1-click "Send Screenshot / Console Errors to Chat" knows where to send! */
function findCompanionSession(): SessionRef | null {
  const st = useWorkbench.getState();
  const preferred = resolveChatTargetLeaf(st.root, st.focusedPaneId, st.lastChatPaneId);
  const preferredActive = getActiveTab(preferred);
  if (preferredActive?.session) return preferredActive.session;

  for (const leaf of collectLeaves(st.root)) {
    const active = leaf.tabs.find((t) => t.id === leaf.activeTabId) ?? leaf.tabs[0];
    if (active?.session) return active.session;
  }
  for (const leaf of collectLeaves(st.root)) {
    for (const tab of leaf.tabs) {
      if (tab.session) return tab.session;
    }
  }
  return null;
}

const QUICK_URLS = [
  { label: 'localhost:5173', url: 'http://localhost:5173' },
  { label: 'localhost:3000', url: 'http://localhost:3000' },
  { label: 'localhost:8080', url: 'http://localhost:8080' },
  { label: 'nopear.dev', url: 'https://nopear.dev' },
];

export function BrowserPane({
  tabId,
  url,
  workerId,
  ownerSession,
  onFocusPane,
}: {
  tabId: string;
  url: string;
  workerId?: string;
  ownerSession?: SessionRef | null;
  onFocusPane?: () => void;
}) {
  const desktop = isDesktopApp();
  const updateBrowserTab = useWorkbench((s) => s.updateBrowserTab);
  const remoteMachine = useEngine((s) => (workerId ? s.machines[workerId] : undefined));
  const isRemoteBrowser = Boolean(workerId);

  const webviewRef = useRef<ElectronWebviewElement | null>(null);
  const lastExternalUrlRef = useRef<string>(url);

  const [inputUrl, setInputUrl] = useState(url === 'about:blank' ? '' : url);
  const [loading, setLoading] = useState(false);
  const [canBack, setCanBack] = useState(false);
  const [canForward, setCanForward] = useState(false);
  const [mobileViewport, setMobileViewport] = useState(false);
  const [consoleOpen, setConsoleOpen] = useState(false);
  const [logs, setLogs] = useState<ConsoleItem[]>([]);
  const [sendingShot, setSendingShot] = useState(false);

  // Sync external URL changes (e.g. when an Agent calls `browser.navigate(url)`!)
  useEffect(() => {
    if (url === lastExternalUrlRef.current) return;
    lastExternalUrlRef.current = url;
    setInputUrl(url === 'about:blank' ? '' : url);
    const wv = webviewRef.current;
    if (desktop && wv && url && url !== 'about:blank') {
      try {
        if (wv.getURL() !== url) void wv.loadURL(url);
      } catch {
        wv.src = url;
      }
    }
  }, [url, desktop]);

  // Attach Electron `<webview>` lifecycle listeners
  useEffect(() => {
    if (!desktop) return;
    const wv = webviewRef.current;
    if (!wv) return;

    const syncWcId = () => {
      try {
        const wcId = wv.getWebContentsId();
        if (typeof wcId === 'number' && wcId > 0) {
          updateBrowserTab(tabId, { wcId });
        }
      } catch {
        // Guest not yet attached
      }
    };

    const syncNav = () => {
      syncWcId();
      try {
        const curUrl = wv.getURL();
        const curTitle = wv.getTitle();
        setCanBack(wv.canGoBack());
        setCanForward(wv.canGoForward());
        if (curUrl && curUrl !== 'about:blank') {
          lastExternalUrlRef.current = curUrl;
          setInputUrl(curUrl);
          updateBrowserTab(tabId, { url: curUrl, ...(curTitle ? { title: curTitle } : {}) });
        }
      } catch {
        // Webview not yet attached to DOM guest
      }
    };

    const onStart = () => {
      syncWcId();
      setLoading(true);
    };
    const onStop = () => {
      setLoading(false);
      syncNav();
    };
    const onTitle = (e: Event) => {
      const title = (e as Event & { title?: string }).title ?? '';
      if (title) updateBrowserTab(tabId, { title });
    };
    const onConsole = (e: Event) => {
      const ce = e as Event & { level?: number; message?: string; sourceId?: string; line?: number };
      const level = ce.level === 3 ? 'error' : ce.level === 2 ? 'warn' : 'log';
      setLogs((prev) => [
        ...prev.slice(-119),
        {
          level,
          message: String(ce.message ?? ''),
          source: ce.sourceId,
          line: ce.line,
          ts: new Date().toISOString(),
        },
      ]);
    };

    const onWebviewFocus = () => onFocusPane?.();
    const attachTimer = setTimeout(syncWcId, 40);
    wv.addEventListener('dom-ready', syncWcId);
    wv.addEventListener('focus', onWebviewFocus);
    wv.addEventListener('did-start-loading', onStart);
    wv.addEventListener('did-stop-loading', onStop);
    wv.addEventListener('did-navigate', syncNav);
    wv.addEventListener('did-navigate-in-page', syncNav);
    wv.addEventListener('page-title-updated', onTitle);
    wv.addEventListener('console-message', onConsole);

    return () => {
      clearTimeout(attachTimer);
      wv.removeEventListener('dom-ready', syncWcId);
      wv.removeEventListener('focus', onWebviewFocus);
      wv.removeEventListener('did-start-loading', onStart);
      wv.removeEventListener('did-stop-loading', onStop);
      wv.removeEventListener('did-navigate', syncNav);
      wv.removeEventListener('did-navigate-in-page', syncNav);
      wv.removeEventListener('page-title-updated', onTitle);
      wv.removeEventListener('console-message', onConsole);
    };
  }, [desktop, tabId, updateBrowserTab]);

  const navigateTo = (raw: string) => {
    const nextUrl = normalizeOmniboxUrl(raw);
    lastExternalUrlRef.current = nextUrl;
    setInputUrl(nextUrl === 'about:blank' ? '' : nextUrl);
    updateBrowserTab(tabId, { url: nextUrl });
    const wv = webviewRef.current;
    if (desktop && wv) {
      try {
        void wv.loadURL(nextUrl);
      } catch {
        wv.src = nextUrl;
      }
    }
  };

  const errorCount = logs.filter((l) => l.level === 'error').length;

  const sendScreenshotToChat = async () => {
    const bridge = getDesktopBridge();
    const companion = ownerSession ?? findCompanionSession();
    if (!companion) {
      reportError(new Error('请先在当前面板发送消息创建会话，截图将自动发回所属对话'));
      return;
    }
    const wv = webviewRef.current;
    if (!bridge?.browser || !wv) return;
    setSendingShot(true);
    try {
      let wcId: number | undefined;
      try { wcId = wv.getWebContentsId(); } catch { /* fallback to active */ }
      const shot = await bridge.browser.captureScreenshot(wcId);
      if (!shot) throw new Error('当前页面尚未加载完成，无法截图');
      const base64 = shot.dataUrl.replace(/^data:image\/png;base64,/, '');
      await engine.send(
        companion.workerId,
        companion.sessionId,
        `这是内置浏览器当前页面的截图（${shot.title ? `${shot.title} · ` : ''}${shot.url}）`,
        {
          attachments: [
            {
              kind: 'image',
              name: 'browser-screenshot.png',
              mediaType: 'image/png',
              dataBase64: base64,
            },
          ],
        },
      );
    } catch (e) {
      reportError(e);
    } finally {
      setSendingShot(false);
    }
  };

  const sendErrorsToDraft = () => {
    const companion = ownerSession ?? findCompanionSession();
    if (!companion) {
      reportError(new Error('请先在当前面板发送消息创建会话'));
      return;
    }
    const errs = logs.filter((l) => l.level === 'error' || l.level === 'warn').slice(-15);
    if (errs.length === 0) return;
    const formatted = [
      `内置浏览器页面（${lastExternalUrlRef.current}）捕获到以下控制台报错，请帮我排查：`,
      '```',
      ...errs.map((e) => `[${e.level.toUpperCase()}] ${e.message}${e.source ? ` (${e.source}:${e.line ?? 0})` : ''}`),
      '```',
    ].join('\n');
    const prev = engine.store.getState().drafts[`${companion.workerId}/${companion.sessionId}`] ?? '';
    engine.setDraft(companion.workerId, companion.sessionId, prev ? `${prev}\n\n${formatted}` : formatted);
  };

  const toggleDevTools = () => {
    const wv = webviewRef.current;
    if (!wv) return;
    try {
      if (wv.isDevToolsOpened()) wv.closeDevTools();
      else wv.openDevTools();
    } catch {
      // Ignore before guest attach
    }
  };

  const isBlank = !url || url === 'about:blank';

  return (
    <div className="flex h-full flex-col bg-app">
      {/* Compact Browser Address & Action Toolbar */}
      <div className="flex h-10 shrink-0 items-center gap-1 border-b border-line bg-panel px-2">
        {isRemoteBrowser ? (
          <>
            <div className="flex min-w-0 flex-1 items-center gap-2 px-1">
              <span className="h-2 w-2 shrink-0 rounded-full bg-emerald-500" />
              <span className="truncate text-[12.5px] font-medium text-ink">
                远程内置浏览器 · {remoteMachine?.label || workerId}
              </span>
              <span className="hidden truncate text-[11px] text-subtle sm:inline">
                （与 Agent 共享登录态与标签页）
              </span>
            </div>
            <button
              type="button"
              onClick={() => {
                if (workerId) void openRemoteBrowser(workerId);
              }}
              title="重新连接远程内置浏览器"
              className="rounded-md px-2 py-1 text-[11px] font-medium text-subtle hover:bg-hover hover:text-ink"
            >
              ↻ 重连
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              disabled={!canBack}
              onClick={() => webviewRef.current?.goBack()}
              title="后退"
              className="btn-icon h-7 w-7 disabled:opacity-30"
            >
              <span className="text-sm leading-none">←</span>
            </button>
            <button
              type="button"
              disabled={!canForward}
              onClick={() => webviewRef.current?.goForward()}
              title="前进"
              className="btn-icon h-7 w-7 disabled:opacity-30"
            >
              <span className="text-sm leading-none">→</span>
            </button>
            <button
              type="button"
              onClick={() => {
                if (desktop && webviewRef.current) webviewRef.current.reload();
                else navigateTo(inputUrl || url);
              }}
              title="刷新"
              className="btn-icon h-7 w-7"
            >
              <span className={`text-xs leading-none ${loading ? 'animate-spin' : ''}`}>↻</span>
            </button>

            <form
              className="flex min-w-0 flex-1 items-center"
              onSubmit={(e) => {
                e.preventDefault();
                navigateTo(inputUrl);
              }}
            >
              <input
                value={inputUrl}
                onChange={(e) => setInputUrl(e.target.value)}
                placeholder="输入网址或 localhost:端口（Agent 也可直接操控此浏览器）"
                className="h-7 w-full rounded-md border border-line bg-app px-2.5 font-mono text-[12px] text-ink outline-none focus:border-accent"
              />
            </form>

            {/* Responsive Mobile / Desktop Viewport Toggle */}
            <button
              type="button"
              onClick={() => setMobileViewport((v) => !v)}
              title={mobileViewport ? '切换为桌面宽屏视口' : '切换为手机 (390×844) 预览视口'}
              className={`rounded-md px-1.5 py-1 text-[11px] font-medium transition-colors ${
                mobileViewport ? 'bg-accent/15 text-accent' : 'text-subtle hover:bg-hover hover:text-ink'
              }`}
            >
              {mobileViewport ? '📱 390px' : '🖥 桌面'}
            </button>
          </>
        )}

        {desktop && (
          <>
            <button
              type="button"
              disabled={sendingShot || isBlank}
              onClick={() => void sendScreenshotToChat()}
              title="截取当前页面并发送到相邻会话"
              className="rounded-md px-2 py-1 text-[11px] font-medium text-subtle hover:bg-hover hover:text-ink disabled:opacity-40"
            >
              {sendingShot ? '截图中…' : '📸 发到会话'}
            </button>

            {!isRemoteBrowser && (
              <>
                <button
                  type="button"
                  onClick={() => setConsoleOpen((v) => !v)}
                  title="查看页面 Console 日志与报错"
                  className={`flex items-center gap-1 rounded-md px-1.5 py-1 font-mono text-[11px] ${
                    errorCount > 0
                      ? 'bg-red-500/15 text-red-600 dark:text-red-400'
                      : consoleOpen
                        ? 'bg-active text-ink'
                        : 'text-subtle hover:bg-hover hover:text-ink'
                  }`}
                >
                  <span>Console</span>
                  {errorCount > 0 && <span className="font-bold">{errorCount}</span>}
                </button>

                <button
                  type="button"
                  onClick={toggleDevTools}
                  title="打开 / 关闭 Chromium DevTools"
                  className="btn-icon h-7 w-7 text-[11px] font-mono"
                >
                  {'</>'}
                </button>
              </>
            )}
          </>
        )}

        <button
          type="button"
          onClick={() => {
            const b = getDesktopBridge();
            if (isRemoteBrowser && workerId) {
              if (b) {
                void saasClient()
                  .openBrowser(workerId)
                  .then((res) => b.openExternal(res.url))
                  .catch(reportError);
              } else {
                void openRemoteBrowser(workerId, { newTab: true });
              }
              return;
            }
            const target = lastExternalUrlRef.current;
            if (!target || target === 'about:blank') return;
            if (b) void b.openExternal(target);
            else window.open(target, '_blank', 'noopener,noreferrer');
          }}
          title="在系统默认浏览器中打开"
          className="btn-icon h-7 w-7"
        >
          <Icon name="arrowRight" size={14} />
        </button>
      </div>

      {/* Browser Viewport Surface */}
      <div
        className={`relative min-h-0 flex-1 overflow-auto ${
          mobileViewport ? 'grid place-items-center bg-side/70 p-4' : 'bg-white dark:bg-zinc-950'
        }`}
      >
        {isBlank ? (
          <div className="flex h-full w-full flex-col items-center justify-center gap-4 bg-app p-6 text-center">
            <div className="space-y-1">
              <div className="text-sm font-semibold text-ink">NoPear 内置浏览器</div>
              <p className="muted max-w-md text-xs">
                支持本地开发服务实时预览，且所有 Agent（NoPear API / Claude Code / Codex / Antigravity）均可通过{' '}
                <code className="rounded bg-side px-1 py-0.5 font-mono">browser</code> 工具自动操控此面板点击、填表、截图与排查报错。
              </p>
            </div>
            <div className="flex flex-wrap justify-center gap-2">
              {QUICK_URLS.map((q) => (
                <button
                  key={q.url}
                  type="button"
                  onClick={() => navigateTo(q.url)}
                  className="rounded-lg border border-line bg-panel px-3 py-1.5 font-mono text-xs hover:bg-hover"
                >
                  {q.label}
                </button>
              ))}
            </div>
          </div>
        ) : desktop ? (
          <div
            className={
              mobileViewport
                ? 'h-[844px] max-h-full w-[390px] overflow-hidden rounded-[28px] border-4 border-zinc-700 bg-white shadow-2xl'
                : 'h-full w-full'
            }
          >
            {createElement('webview', {
              ref: (el: ElectronWebviewElement | null) => {
                webviewRef.current = el;
              },
              src: url,
              partition: 'persist:nopear-browser',
              allowpopups: 'true',
              style: { width: '100%', height: '100%', display: 'inline-flex' },
            })}
          </div>
        ) : (
          <div
            className={
              mobileViewport
                ? 'h-[844px] max-h-full w-[390px] overflow-hidden rounded-[28px] border-4 border-zinc-700 bg-white shadow-2xl'
                : 'h-full w-full'
            }
          >
            <iframe
              src={url}
              title="NoPear Preview"
              className="h-full w-full border-0 bg-white"
              sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals"
            />
          </div>
        )}
      </div>

      {/* Collapsible Live Console Drawer */}
      {consoleOpen && (
        <div className="flex h-44 shrink-0 flex-col border-t border-line bg-panel text-xs">
          <div className="flex items-center justify-between border-b border-line px-3 py-1.5">
            <span className="font-medium">页面控制台日志（{logs.length}）</span>
            <div className="flex items-center gap-2">
              {logs.some((l) => l.level === 'error' || l.level === 'warn') && (
                <button
                  type="button"
                  onClick={sendErrorsToDraft}
                  className="rounded bg-accent px-2 py-0.5 text-[11px] font-medium text-white"
                >
                  把报错填入会话输入框
                </button>
              )}
              <button
                type="button"
                onClick={() => setLogs([])}
                className="text-[11px] text-subtle hover:text-ink"
              >
                清空
              </button>
              <button
                type="button"
                onClick={() => setConsoleOpen(false)}
                className="text-[11px] text-subtle hover:text-ink"
              >
                关闭
              </button>
            </div>
          </div>
          <div className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2 font-mono text-[11px]">
            {logs.length === 0 ? (
              <div className="muted py-4 text-center">暂无控制台输出</div>
            ) : (
              logs.map((l, idx) => (
                <div
                  key={idx}
                  className={`rounded px-2 py-1 ${
                    l.level === 'error'
                      ? 'bg-red-500/10 text-red-600 dark:text-red-400'
                      : l.level === 'warn'
                        ? 'bg-amber-500/10 text-amber-700 dark:text-amber-300'
                        : 'text-ink/85'
                  }`}
                >
                  <span className="mr-2 uppercase opacity-65">[{l.level}]</span>
                  <span className="break-all">{l.message}</span>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}
