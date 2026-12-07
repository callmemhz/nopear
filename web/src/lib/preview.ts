import { saasClient } from '../engine';

export interface InlinePreviewTarget {
  workerId: string;
  url: string;
  origin: string;
  port: number;
  title: string;
  kind: 'port' | 'browser';
  nonce: number;
}

type InlinePreviewHandler = (target: InlinePreviewTarget) => void;
let inlineHandler: InlinePreviewHandler | null = null;

/** Register a right-side inline preview pane handler (used by desktop SessionView). */
export function registerInlinePreviewHandler(fn: InlinePreviewHandler | null): () => void {
  inlineHandler = fn;
  return () => {
    if (inlineHandler === fn) inlineHandler = null;
  };
}

function notifyChanged(workerId: string): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('nopear:previews-changed', { detail: { workerId } }));
  }
}

function showError(prefix: string, err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err);
  if (typeof window !== 'undefined' && typeof window.alert === 'function') {
    window.alert(`${prefix}：${msg}`);
  }
}

/**
 * Open a remote machine's loopback port through NoPear's preview subdomain tunnel.
 * On desktop session pages this opens in the resizable right-side pane by default;
 * pass `{ newTab: true }` (or on mobile) to open in a new browser tab.
 */
export async function openRemotePreview(
  workerId: string,
  port: number,
  path = '/',
  opts?: { newTab?: boolean },
): Promise<void> {
  const handler = !opts?.newTab ? inlineHandler : null;
  if (handler) {
    try {
      const res = await saasClient().createPreview(workerId, port, path);
      notifyChanged(workerId);
      handler({
        workerId,
        url: res.url,
        origin: res.origin,
        port,
        title: `localhost:${port}${path && path !== '/' ? path : ''}`,
        kind: 'port',
        nonce: Date.now(),
      });
    } catch (err) {
      showError(`无法打开远程预览（localhost:${port}）`, err);
    }
    return;
  }

  const win = typeof window !== 'undefined' ? window.open('about:blank', '_blank') : null;
  try {
    const res = await saasClient().createPreview(workerId, port, path);
    notifyChanged(workerId);
    if (win && !win.closed) {
      try { win.opener = null; } catch { /* cross-origin / restricted */ }
      win.location.href = res.url;
    } else if (typeof window !== 'undefined') {
      window.open(res.url, '_blank', 'noopener,noreferrer');
    }
  } catch (err) {
    if (win && !win.closed) win.close();
    showError(`无法打开远程预览（localhost:${port}）`, err);
  }
}

/**
 * Open the remote machine's built-in shared Chromium (or attach to a specific CDP tab).
 * Opens in the resizable right-side pane on desktop session pages by default.
 */
export async function openRemoteBrowser(
  workerId: string,
  opts?: { cdpPort?: number; targetId?: string; url?: string; newTab?: boolean },
): Promise<void> {
  const handler = !opts?.newTab ? inlineHandler : null;
  const reqOpts = {
    ...(opts?.cdpPort !== undefined ? { cdpPort: opts.cdpPort } : {}),
    ...(opts?.targetId !== undefined ? { targetId: opts.targetId } : {}),
    ...(opts?.url !== undefined ? { url: opts.url } : {}),
  };
  if (handler) {
    try {
      const res = await saasClient().openBrowser(workerId, reqOpts);
      notifyChanged(workerId);
      handler({
        workerId,
        url: res.url,
        origin: res.origin,
        port: res.port,
        title: '内置浏览器',
        kind: 'browser',
        nonce: Date.now(),
      });
    } catch (err) {
      showError('无法打开内置浏览器', err);
    }
    return;
  }

  const win = typeof window !== 'undefined' ? window.open('about:blank', '_blank') : null;
  try {
    const res = await saasClient().openBrowser(workerId, reqOpts);
    notifyChanged(workerId);
    if (win && !win.closed) {
      try { win.opener = null; } catch { /* cross-origin / restricted */ }
      win.location.href = res.url;
    } else if (typeof window !== 'undefined') {
      window.open(res.url, '_blank', 'noopener,noreferrer');
    }
  } catch (err) {
    if (win && !win.closed) win.close();
    showError('无法打开内置浏览器', err);
  }
}
