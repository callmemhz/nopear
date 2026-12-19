import { saasClient } from '../engine';
import { getDesktopBridge } from './desktop';
import { useWorkbench, type SessionRef } from '../workbench/splitTree';

export interface InlinePreviewTarget {
  workerId: string;
  url: string;
  origin: string;
  port: number;
  title: string;
  kind: 'port' | 'browser';
  nonce: number;
  auto?: boolean;
}

type InlinePreviewHandler = (target: InlinePreviewTarget) => void;
type InlineBrowserOpenCheck = (workerId: string) => boolean;
let inlineHandler: InlinePreviewHandler | null = null;
let inlineBrowserCheck: InlineBrowserOpenCheck | null = null;
const inFlightAutoBrowser = new Map<string, Promise<void>>();

/** Register a right-side inline preview pane handler (used by standalone Web SessionView). */
export function registerInlinePreviewHandler(
  fn: InlinePreviewHandler | null,
  isBrowserOpen?: InlineBrowserOpenCheck | null,
): () => void {
  inlineHandler = fn;
  inlineBrowserCheck = isBrowserOpen ?? null;
  return () => {
    if (inlineHandler === fn) inlineHandler = null;
    if (inlineBrowserCheck === isBrowserOpen) inlineBrowserCheck = null;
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
 * Open a machine's loopback port:
 * - On macOS Desktop (`!opts?.newTab`): opens directly inside the Built-in Split-Pane Browser
 *   (`http://localhost:<port>` for local Mac worker, or via NoPear's preview tunnel URL for remote machines).
 * - On standalone Web session pages (`!opts?.newTab`): opens in the resizable right-side PreviewPane.
 * - Otherwise (`newTab: true` or mobile web): opens in a new browser tab.
 */
export async function openRemotePreview(
  workerId: string,
  port: number,
  path = '/',
  opts?: { newTab?: boolean; caller?: SessionRef },
): Promise<void> {
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  const bridge = !opts?.newTab ? getDesktopBridge() : null;
  if (bridge?.isDesktop) {
    try {
      const lw = await bridge.localWorker.getState();
      if (lw.localWorkerId && lw.localWorkerId === workerId) {
        useWorkbench.getState().openBrowser(`http://localhost:${port}${cleanPath}`, {
          reuseExisting: true,
          ...(opts?.caller ? { caller: opts.caller } : {}),
        });
        return;
      }
      const res = await saasClient().createPreview(workerId, port, cleanPath);
      notifyChanged(workerId);
      useWorkbench.getState().openBrowser(res.url, {
        reuseExisting: true,
        ...(opts?.caller ? { caller: opts.caller } : {}),
      });
      return;
    } catch (err) {
      showError(`无法打开预览（localhost:${port}）`, err);
      return;
    }
  }

  const handler = !opts?.newTab ? inlineHandler : null;
  if (handler) {
    try {
      const res = await saasClient().createPreview(workerId, port, cleanPath);
      notifyChanged(workerId);
      handler({
        workerId,
        url: res.url,
        origin: res.origin,
        port,
        title: `localhost:${port}${cleanPath !== '/' ? cleanPath : ''}`,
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
    const res = await saasClient().createPreview(workerId, port, cleanPath);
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
 * Opens in Built-in Split-Pane Browser on macOS Desktop, or resizable right-side PreviewPane on Web.
 * When `opts.auto` is true (triggered automatically by a live Agent `browser` tool call):
 * - Does not reload or re-mint a ticket if that machine's browser pane is already open!
 * - Keeps keyboard focus in the user's chat composer (`preserveFocus: true`).
 * - Avoids popup-blocked `window.open` or blocking `window.alert` dialogs.
 */
export async function openRemoteBrowser(
  workerId: string,
  opts?: {
    cdpPort?: number;
    targetId?: string;
    url?: string;
    newTab?: boolean;
    auto?: boolean;
    caller?: SessionRef;
  },
): Promise<void> {
  const isAuto = Boolean(opts?.auto);
  if (isAuto) {
    const existingTask = inFlightAutoBrowser.get(workerId);
    if (existingTask) return existingTask;
  }

  const run = async (): Promise<void> => {
    const reqOpts = {
      ...(opts?.cdpPort !== undefined ? { cdpPort: opts.cdpPort } : {}),
      ...(opts?.targetId !== undefined ? { targetId: opts.targetId } : {}),
      ...(opts?.url !== undefined ? { url: opts.url } : {}),
    };

    const bridge = !opts?.newTab ? getDesktopBridge() : null;
    if (bridge?.isDesktop) {
      // On macOS Desktop, the `browser` tool always drives each session's own embedded BrowserPane directly!
      if (isAuto) return;
      useWorkbench.getState().openBrowser(opts?.url ?? 'about:blank', {
        reuseExisting: true,
        ifNotOpen: !opts?.url,
        ...(opts?.caller ? { caller: opts.caller } : {}),
      });
      return;
    }

    const handler = !opts?.newTab ? inlineHandler : null;
    if (handler) {
      if (isAuto && inlineBrowserCheck?.(workerId)) {
        handler({
          workerId,
          url: '',
          origin: '',
          port: 0,
          title: '内置浏览器',
          kind: 'browser',
          nonce: 0,
          auto: true,
        });
        return;
      }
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
          ...(isAuto ? { auto: true } : {}),
        });
      } catch (err) {
        if (!isAuto) showError('无法打开内置浏览器', err);
      }
      return;
    }

    if (isAuto) return;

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
  };

  if (!isAuto) return run();
  const task = run().finally(() => {
    if (inFlightAutoBrowser.get(workerId) === task) {
      inFlightAutoBrowser.delete(workerId);
    }
  });
  inFlightAutoBrowser.set(workerId, task);
  return task;
}
