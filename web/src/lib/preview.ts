import { saasClient } from '../engine';

/**
 * Open a remote machine's loopback port in a new browser tab through NoPear's preview subdomain tunnel.
 * Opens a blank window synchronously first so Safari/Chrome popup blockers allow the navigation.
 */
export async function openRemotePreview(workerId: string, port: number, path = '/'): Promise<void> {
  const win = typeof window !== 'undefined' ? window.open('about:blank', '_blank') : null;
  try {
    const res = await saasClient().createPreview(workerId, port, path);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('nopear:previews-changed', { detail: { workerId } }));
    }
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

/**
 * Open the remote machine's built-in shared Chromium (or attach to a specific CDP tab) in a new browser tab.
 */
export async function openRemoteBrowser(
  workerId: string,
  opts?: { cdpPort?: number; targetId?: string; url?: string },
): Promise<void> {
  const win = typeof window !== 'undefined' ? window.open('about:blank', '_blank') : null;
  try {
    const res = await saasClient().openBrowser(workerId, opts);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('nopear:previews-changed', { detail: { workerId } }));
    }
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
      window.alert(`无法打开内置浏览器：${msg}`);
    }
  }
}
