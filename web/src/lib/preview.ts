import { saasClient } from '../engine';
import { getDesktopBridge } from './desktop';
import { useWorkbench } from '../workbench/splitTree';

/**
 * Open a machine's loopback port:
 * - On macOS Desktop: opens directly inside the Built-in Split-Pane Browser (`http://localhost:<port>` for local Mac worker,
 *   or via NoPear's preview tunnel URL for remote machines).
 * - On Web browser: opens a new tab through NoPear's preview subdomain tunnel.
 */
export async function openRemotePreview(workerId: string, port: number, path = '/'): Promise<void> {
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  const bridge = getDesktopBridge();
  if (bridge?.isDesktop) {
    try {
      const lw = await bridge.localWorker.getState();
      if (lw.localWorkerId && lw.localWorkerId === workerId) {
        useWorkbench.getState().openBrowser(`http://localhost:${port}${cleanPath}`, {
          split: 'horizontal',
          reuseExisting: true,
        });
        return;
      }
      const res = await saasClient().createPreview(workerId, port, cleanPath);
      useWorkbench.getState().openBrowser(res.url, {
        split: 'horizontal',
        reuseExisting: true,
      });
      return;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (typeof window !== 'undefined' && typeof window.alert === 'function') {
        window.alert(`无法打开预览（localhost:${port}）：${msg}`);
      }
      return;
    }
  }

  const win = typeof window !== 'undefined' ? window.open('about:blank', '_blank') : null;
  try {
    const res = await saasClient().createPreview(workerId, port, cleanPath);
    if (win && !win.closed) {
      try { win.opener = null; } catch { /* cross-origin / restricted */ }
      win.location.href = res.url;
    } else if (typeof window !== 'undefined') {
      window.open(res.url, '_blank', 'noopener,noreferrer');
    }
  } catch (err) {
    if (win && !win.closed) win.close();
    const msg = err instanceof Error ? err.message : String(err);
    if (typeof window !== 'undefined' && typeof window.alert === 'function') {
      window.alert(`无法打开远程预览（localhost:${port}）：${msg}`);
    }
  }
}
