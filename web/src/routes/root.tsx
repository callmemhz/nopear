import { useEffect } from 'react';
import { Outlet, useLocation, useNavigate } from '@tanstack/react-router';
import { engine, useEngine } from '../engine';
import { Sidebar } from '../components/Sidebar';
import { OfflineBanner } from '../components/OfflineBanner';
import { Drawer, MobileNavProvider, useMobileNav } from '../components/Drawer';
import { useIsMobile } from '../lib/useMediaQuery';
import { startWebNotifications } from '../lib/notifications';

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

function AppShell() {
  const isMobile = useIsMobile();
  const { open, close } = useMobileNav();
  const navigate = useNavigate();
  const pathname = useLocation({ select: (l) => l.pathname });
  useEffect(() => { close(); }, [pathname, close]);
  useEffect(() => { if (!isMobile) close(); }, [isMobile, close]);
  useEffect(() => startWebNotifications((workerId, sessionId) => {
    void navigate({ to: '/s/$workerId/$sessionId', params: { workerId, sessionId } });
  }), [navigate]);

  return (
    <div className="flex h-full overflow-hidden">
      {!isMobile && <Sidebar />}
      {isMobile && (
        <Drawer open={open} onClose={close} side="left" label="导航菜单">
          <Sidebar mobile onNavigate={close} />
        </Drawer>
      )}
      <main className="flex min-w-0 flex-1 flex-col bg-app">
        <OfflineBanner />
        <div className="min-h-0 flex-1"><Outlet /></div>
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
