import { useEffect, useRef } from 'react';
import { Outlet, useLocation, useNavigate } from '@tanstack/react-router';
import { parseLoopbackUrl, sessionActivity } from '@nopear/core';
import { engine, saasClient, useEngine } from '../engine';
import { Sidebar } from '../components/Sidebar';
import { OfflineBanner } from '../components/OfflineBanner';
import { Drawer, MobileNavProvider, useMobileNav } from '../components/Drawer';
import { getDesktopBridge, isDesktopApp } from '../lib/desktop';
import { useIsMobile } from '../lib/useMediaQuery';
import { startWebNotifications, useUnreadMap } from '../lib/notifications';
import { DesktopWorkbench } from '../workbench/DesktopWorkbench';
import { useWorkbench } from '../workbench/splitTree';
import { ackDotSession, ensureDotInboxSyncStarted } from '../lib/dotStore';
import {
  consumePendingExtensionClips,
  extensionBrowserAct,
  getExtensionRelayEnabled,
  isChromeExtension,
  onExtensionEvent,
  showExtensionNotification,
  updateExtensionBadge,
} from '../lib/extension';
import { deliverExtensionClipToWorkspace, ExtensionTabBar } from '../components/ExtensionTabBar';
import { WebFloatingDotWidget } from './dot-companion';

export function RootLayout() {
  const error = useEngine((s) => s.error);
  return (
    <>
      <Outlet />
      {error && (
        <div className="fixed bottom-4 left-1/2 z-[70] flex max-w-[calc(100vw-2rem)] -translate-x-1/2 items-center gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-2 text-sm text-red-700 shadow-lg dark:border-red-900 dark:bg-red-950 dark:text-red-300">
          <span className="min-w-0 break-words">{error}</span>
          <button className="shrink-0 text-xs underline" onClick={() => engine.store.setState({ error: null })}>关闭</button>
        </div>
      )}
    </>
  );
}

function DesktopRuntimeSync() {
  const navigate = useNavigate();
  const saasUrl = useEngine((s) => s.saasUrl);
  const token = useEngine((s) => s.token);
  const syncing = useEngine((s) => s.syncing);
  const machines = useEngine((s) => s.machines);
  const sessions = useEngine((s) => s.sessions);
  const unreadMap = useUnreadMap();
  const autoBootedRef = useRef(false);

  // 1) Auto-start & auto-claim built-in local worker once authenticated (and always sync saasUrl into supervisor
  //    so if an external worker exits later, periodicHealthCheck knows the saasUrl to respawn it immediately!)
  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge || !token || syncing || autoBootedRef.current) return;
    autoBootedRef.current = true;
    void (async () => {
      try {
        const st = await bridge.localWorker.getState();
        if (!st.autoStartEnabled) return;
        let installCode: string | undefined;
        const alreadyRunning = st.status === 'running' || st.status === 'externalRunning';
        if (!alreadyRunning && (!st.localWorkerId || !engine.store.getState().machines[st.localWorkerId])) {
          try {
            const minted = await engine.createInstallCode('本机 Mac');
            installCode = minted.code;
          } catch {
            // Proceed without install code if already pinned
          }
        }
        await bridge.localWorker.ensureStarted(saasUrl, installCode);
      } catch {
        // Non-fatal
      }
    })();
  }, [token, syncing, saasUrl, machines]);

  // 2) Push live unread / running / prompt counts & top sessions to macOS Menu Bar Tray & Dock Badge
  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge) return;
    const all = Object.values(sessions)
      .flatMap((byId) => Object.values(byId))
      .filter((s) => !s.archived);
    const runningCount = all.filter((s) => s.status === 'running').length;
    const promptCount = all.reduce((sum, s) => sum + (s.promptCount || 0), 0);
    const unreadCount = Object.keys(unreadMap).length;
    const topSessions = [...all]
      .sort((a, b) => (b.lastActivityAt > a.lastActivityAt ? 1 : -1))
      .slice(0, 8)
      .map((s) => ({
        workerId: s.workerId,
        sessionId: s.id,
        title: s.title || '未命名会话',
        activity: sessionActivity(s),
      }));
    bridge.updateTraySnapshot({ unreadCount, runningCount, promptCount, topSessions });
  }, [sessions, unreadMap]);

  // 3) Native macOS notifications on background completion / prompts / errors
  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge) return;
    return engine.onNotice((n) => {
      if (!n.sessionId) return;
      const heading =
        n.kind === 'prompt' ? '需要你的确认' : n.kind === 'session.error' ? '会话任务出错' : '会话任务已完成';
      bridge.showNativeNotification({
        title: heading,
        body: n.title || '未命名会话',
        workerId: n.workerId,
        sessionId: n.sessionId,
      });
    });
  }, []);

  // 3b) Synchronous Main → Renderer right-hand BrowserPane locator & opener:
  //     Guarantees each session's Agent opens & drives a BrowserPane IMMEDIATELY to the right of its OWN split pane!
  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge?.browser?.onEnsurePaneRequest) return;
    return bridge.browser.onEnsurePaneRequest((req) =>
      useWorkbench.getState().ensureBrowserForCaller({
        url: req.url,
        newTab: req.newTab,
        caller: req.caller,
        selectTabId: req.selectTabId,
      }),
    );
  }, []);

  // 3c) Remote / Local Worker → Desktop Client `BrowserPane` E2EE Relay:
  //     Executes `browser` tool calls directly inside this client's local BrowserPane (zero datacenter IP anti-fraud!).
  //     If a remote machine navigates to its own `http://localhost:<port>`, transparently tunnels it via `createPreview`.
  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge?.browser?.act) return;
    return engine.onBrowserRequest(({ workerId, reqId, action }) => {
      void (async () => {
        let finalAction: Record<string, unknown> = action;
        try {
          if (action.action === 'navigate' && typeof action.url === 'string') {
            const loopback = parseLoopbackUrl(action.url);
            if (loopback) {
              const lw = await bridge.localWorker.getState().catch(() => null);
              if (!lw?.localWorkerId || lw.localWorkerId !== workerId) {
                const preview = await saasClient().createPreview(workerId, loopback.port, loopback.path);
                finalAction = { ...action, url: preview.url };
              }
            }
          }
          const result = await bridge.browser!.act(finalAction);
          await engine.rpc(workerId, 'browser.clientResult', { reqId, result });
        } catch (err) {
          await engine
            .rpc(workerId, 'browser.clientResult', {
              reqId,
              result: { ok: false, error: err instanceof Error ? err.message : String(err) },
            })
            .catch(() => {});
        }
      })();
    });
  }, []);
  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge) return;
    return bridge.onCommand((cmd) => {
      const wb = useWorkbench.getState();
      switch (cmd.type) {
        case 'new-session':
          wb.openNewSessionDraft({ inNewSplit: cmd.inNewSplit });
          void navigate({ to: '/' });
          break;
        case 'new-tab':
          wb.addDraftTab();
          void navigate({ to: '/' });
          break;
        case 'new-group':
          wb.createGroup();
          void navigate({ to: '/' });
          break;
        case 'select-group-index':
          wb.selectGroupByIndex(cmd.index);
          void navigate({ to: '/' });
          break;
        case 'split':
          wb.splitPane(undefined, cmd.direction);
          void navigate({ to: '/' });
          break;
        case 'close-tab':
          wb.closeTab();
          break;
        case 'close-pane':
          wb.closePane();
          break;
        case 'toggle-sidebar':
          wb.toggleSidebar();
          break;
        case 'toggle-zoom':
          wb.toggleZoom();
          break;
        case 'cycle-tab':
          wb.cycleTab(cmd.forward);
          void navigate({ to: '/' });
          break;
        case 'cycle-pane':
          wb.cyclePane(cmd.forward);
          void navigate({ to: '/' });
          break;
        case 'preset':
          wb.applyPreset(cmd.preset);
          void navigate({ to: '/' });
          break;
        case 'navigate':
          void navigate({ href: cmd.path });
          break;
        case 'open-session':
          wb.openSession({ workerId: cmd.workerId, sessionId: cmd.sessionId }, { split: cmd.split });
          void navigate({ to: '/' });
          break;
        case 'open-browser':
          wb.openBrowser(cmd.url ?? 'about:blank', {
            split: cmd.split ?? 'horizontal',
            reuseExisting: !cmd.newTab,
            dockInAuxiliary: Boolean(cmd.newTab),
            preserveFocus: cmd.preserveFocus,
            caller: cmd.caller,
          });
          void navigate({ to: '/' });
          break;
        case 'select-browser-tab-index':
          wb.selectBrowserTabByIndex(cmd.index);
          break;
        case 'open-simulator':
          wb.openSimulator(cmd.udid, { split: cmd.split ?? 'horizontal', reuseExisting: true });
          void navigate({ to: '/' });
          break;
        case 'deep-link': {
          const p = cmd.parsed;
          if (p.kind === 'auth') {
            void engine.completeLogin(p.token).then(() => navigate({ to: '/' }), reportError);
          } else if (p.kind === 'claim') {
            void navigate({ to: '/claim', search: { w: p.workerId, t: p.token } });
          } else if (p.kind === 'session') {
            wb.openSession({ workerId: p.workerId, sessionId: p.sessionId });
            void navigate({ to: '/' });
          }
          break;
        }
      }
    });
  }, [navigate]);

  return null;
}

function clientMatchesWorkerOs(workerPlatform: string | undefined): boolean {
  if (!workerPlatform || typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent;
  if (workerPlatform === 'darwin') return /Mac OS X|Macintosh/i.test(ua);
  if (workerPlatform === 'win32') return /Windows/i.test(ua);
  if (workerPlatform === 'linux') return /Linux/i.test(ua) && !/Android/i.test(ua);
  return false;
}

function ExtensionRuntimeSync() {
  const navigate = useNavigate();
  const locationObj = useLocation();
  const sessions = useEngine((s) => s.sessions);
  const unreadMap = useUnreadMap();
  const pathnameRef = useRef(locationObj.pathname);
  pathnameRef.current = locationObj.pathname;

  // 1) Sync unread / running / prompt counts to Chrome Extension action badge
  useEffect(() => {
    const all = Object.values(sessions)
      .flatMap((byId) => Object.values(byId))
      .filter((s) => !s.archived);
    const runningCount = all.filter((s) => s.status === 'running').length;
    const promptCount = all.reduce((sum, s) => sum + (s.promptCount || 0), 0);
    const unreadCount = Object.keys(unreadMap).length;
    updateExtensionBadge({ unreadCount, runningCount, promptCount });
  }, [sessions, unreadMap]);

  // 2) Push native Chrome notifications for background session completions / prompts / errors
  useEffect(() => {
    return engine.onNotice((n) => {
      if (!n.sessionId) return;
      const heading =
        n.kind === 'prompt' ? '需要你的确认' : n.kind === 'session.error' ? '会话任务出错' : '会话任务已完成';
      showExtensionNotification({
        title: heading,
        body: n.title || '未命名会话',
        workerId: n.workerId,
        sessionId: n.sessionId,
      });
    });
  }, []);

  // 3) Consume queued right-click / hotkey clips & handle live extension events
  useEffect(() => {
    let alive = true;
    void consumePendingExtensionClips().then(async (clips) => {
      if (!alive || clips.length === 0) return;
      for (const clip of clips) {
        await deliverExtensionClipToWorkspace({
          clip,
          pathname: pathnameRef.current,
          navigate,
          reportError,
        });
      }
    });
    const off = onExtensionEvent((ev) => {
      if (ev.kind === 'clip') {
        void deliverExtensionClipToWorkspace({
          clip: ev,
          pathname: pathnameRef.current,
          navigate,
          reportError,
        });
      } else if (ev.kind === 'open-session') {
        void navigate({
          to: '/s/$workerId/$sessionId',
          params: { workerId: ev.workerId, sessionId: ev.sessionId },
        });
      }
    });
    return () => {
      alive = false;
      off();
    };
  }, [navigate]);

  // 4) E2EE Worker → Real Chrome Tab Automation Relay (zero `chrome.debugger` yellow warning bar!)
  useEffect(() => {
    return engine.onBrowserRequest(({ workerId, reqId, action }) => {
      void (async () => {
        if (!getExtensionRelayEnabled()) {
          await engine
            .rpc(workerId, 'browser.clientResult', {
              reqId,
              result: { ok: false, error: 'Chrome 插件中的真实标签页接管已暂停，请开启顶栏「接管」后重试' },
            })
            .catch(() => {});
          return;
        }
        let finalAction: Record<string, unknown> = action;
        try {
          if (action.action === 'navigate' && typeof action.url === 'string') {
            const loopback = parseLoopbackUrl(action.url);
            if (loopback) {
              const wInfo = engine.store.getState().workerInfo[workerId];
              let useDirectLocal = false;
              if (clientMatchesWorkerOs((wInfo as { platform?: string } | undefined)?.platform)) {
                try {
                  const ctl = new AbortController();
                  const timer = setTimeout(() => ctl.abort(), 600);
                  await fetch(action.url, { method: 'HEAD', mode: 'no-cors', signal: ctl.signal });
                  clearTimeout(timer);
                  useDirectLocal = true;
                } catch {
                  useDirectLocal = false;
                }
              }
              if (!useDirectLocal) {
                const preview = await saasClient().createPreview(workerId, loopback.port, loopback.path);
                finalAction = { ...action, url: preview.url };
              }
            }
          }
          const result = await extensionBrowserAct(finalAction);
          await engine.rpc(workerId, 'browser.clientResult', { reqId, result });
        } catch (err) {
          await engine
            .rpc(workerId, 'browser.clientResult', {
              reqId,
              result: { ok: false, error: err instanceof Error ? err.message : String(err) },
            })
            .catch(() => {});
        }
      })();
    });
  }, []);

  return null;
}

function AppShell() {
  const desktop = isDesktopApp();
  const extension = isChromeExtension();
  const isMobile = useIsMobile();
  const sidebarOpen = useWorkbench((s) => s.sidebarOpen);
  const { open, close } = useMobileNav();
  const navigate = useNavigate();
  const locationObj = useLocation();
  const pathname = locationObj.pathname;

  useEffect(() => {
    ensureDotInboxSyncStarted();
  }, []);

  useEffect(() => { close(); }, [pathname, close]);
  useEffect(() => { if (!isMobile) close(); }, [isMobile, close]);
  useEffect(() => startWebNotifications((workerId, sessionId) => {
    if (desktop) {
      useWorkbench.getState().openSession({ workerId, sessionId });
      void navigate({ to: '/' });
    } else {
      void navigate({ to: '/s/$workerId/$sessionId', params: { workerId, sessionId } });
    }
  }), [navigate, desktop]);

  // If a route inside desktop app jumps to `/s/:w/:id` (e.g. from Board card click) or `/new`, sync into DesktopWorkbench!
  useEffect(() => {
    if (!desktop) return;
    if (pathname.startsWith('/s/')) {
      const parts = pathname.slice(3).split('/');
      const w = decodeURIComponent(parts[0] ?? '');
      const sid = decodeURIComponent(parts[1] ?? '');
        if (w && sid) {
          ackDotSession(w, sid);
          useWorkbench.getState().openSession({ workerId: w, sessionId: sid });
          void navigate({ to: '/', replace: true });
        }
    } else if (pathname === '/new') {
      const sp = new URLSearchParams(locationObj.searchStr ?? '');
      useWorkbench.getState().openNewSessionDraft({
        workerId: sp.get('workerId') ?? undefined,
        projectId: sp.get('projectId') ?? undefined,
      });
      void navigate({ to: '/', replace: true });
    }
  }, [desktop, pathname, locationObj.searchStr, navigate]);

  const showWorkbench = desktop && (pathname === '/' || pathname === '/new' || pathname.startsWith('/s/'));

  return (
    <div className="flex h-full overflow-hidden">
      {desktop && <DesktopRuntimeSync />}
      {extension && <ExtensionRuntimeSync />}
      {!isMobile && (!desktop || sidebarOpen) && <Sidebar />}
      {isMobile && (
        <Drawer open={open} onClose={close} side="left" label="导航菜单">
          <Sidebar mobile onNavigate={close} />
        </Drawer>
      )}
      <main className="relative flex min-w-0 flex-1 flex-col bg-app">
        {extension && <ExtensionTabBar onError={reportError} />}
        <OfflineBanner />
        {desktop ? (
          <>
            <div
              className={
                showWorkbench
                  ? 'min-h-0 flex-1 overflow-hidden'
                  : 'pointer-events-none absolute inset-0 -z-10 overflow-hidden opacity-0'
              }
              aria-hidden={!showWorkbench || undefined}
            >
              <DesktopWorkbench />
            </div>
            {!showWorkbench && (
              <div className="relative z-10 min-h-0 flex-1 overflow-hidden bg-app">
                <Outlet />
              </div>
            )}
          </>
        ) : (
          <div className="min-h-0 flex-1"><Outlet /></div>
        )}
        <WebFloatingDotWidget />
      </main>
    </div>
  );
}

export function AppLayout() {
  // init() no longer waits for /api/me when a cached snapshot is shown: a token found invalid afterwards
  // (or any later 401 logout) clears it here → back to /login.
  const token = useEngine((s) => s.token);
  const navigate = useNavigate();
  useEffect(() => {
    if (!token) void navigate({ to: '/login', search: { redirect: location.pathname + location.search } });
  }, [token, navigate]);
  return (
    <MobileNavProvider>
      <AppShell />
    </MobileNavProvider>
  );
}

/** Show an error toast through the engine store. */
export function reportError(e: unknown) {
  engine.store.setState({ error: e instanceof Error ? e.message : String(e) });
}
