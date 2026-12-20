export interface ExtensionActiveTab {
  id: number;
  windowId?: number;
  title: string;
  url: string;
  favIconUrl?: string;
  audible?: boolean;
}

export interface ExtensionPageCapture {
  tabId: number;
  title: string;
  url: string;
  selectionText?: string;
  textExcerpt?: string;
  screenshotBase64?: string;
  screenshotMediaType?: string;
}

export type ExtensionClipPayload = {
  kind: 'clip';
  mode: 'selection' | 'page' | 'war-room' | 'screenshot';
  title: string;
  url: string;
  selectionText?: string;
  textExcerpt?: string;
  screenshotBase64?: string;
  screenshotMediaType?: string;
};

export type ExtensionInboundEvent =
  | ExtensionClipPayload
  | { kind: 'auth-token'; saasUrl: string; token: string }
  | { kind: 'active-tab'; tab: ExtensionActiveTab | null }
  | { kind: 'open-session'; workerId: string; sessionId: string };

interface MinimalChromeRuntime {
  id?: string;
  getURL?: (path: string) => string;
  sendMessage?: (msg: unknown, cb?: (res: unknown) => void) => Promise<unknown> | void;
  onMessage?: {
    addListener: (fn: (msg: unknown, sender?: unknown, sendResponse?: (res: unknown) => void) => void) => void;
    removeListener: (fn: (msg: unknown, sender?: unknown, sendResponse?: (res: unknown) => void) => void) => void;
  };
  lastError?: { message?: string };
}

interface MinimalChromeGlobal {
  runtime?: MinimalChromeRuntime;
  tabs?: {
    create?: (props: { url: string; active?: boolean }) => Promise<unknown> | void;
  };
}

function getChromeGlobal(): MinimalChromeGlobal | undefined {
  const g = globalThis as unknown as { chrome?: MinimalChromeGlobal };
  return g.chrome;
}

export function isChromeExtension(): boolean {
  if ((globalThis as unknown as { __NOPEAR_CHROME_EXTENSION__?: boolean }).__NOPEAR_CHROME_EXTENSION__ === true) {
    return true;
  }
  if (typeof location === 'undefined') return false;
  return location.protocol === 'chrome-extension:' && Boolean(getChromeGlobal()?.runtime?.id);
}

const EXTENSION_RELAY_KEY = 'nopear.ext.browserRelay';
const relayListeners = new Set<(enabled: boolean) => void>();

export function getExtensionRelayEnabled(): boolean {
  try {
    if (typeof localStorage === 'undefined') return true;
    const raw = localStorage.getItem(EXTENSION_RELAY_KEY);
    return raw === null ? true : raw !== '0' && raw !== 'false';
  } catch {
    return true;
  }
}

export function setExtensionRelayEnabled(enabled: boolean): void {
  const next = Boolean(enabled);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(EXTENSION_RELAY_KEY, next ? '1' : '0');
    }
  } catch {
    /* ignore storage errors */
  }
  for (const fn of relayListeners) {
    try {
      fn(next);
    } catch {
      /* ignore */
    }
  }
}

export function subscribeExtensionRelayEnabled(cb: (enabled: boolean) => void): () => void {
  relayListeners.add(cb);
  return () => {
    relayListeners.delete(cb);
  };
}

export function formatExtensionPageClip(input: {
  title: string;
  url: string;
  selectionText?: string;
  textExcerpt?: string;
  includeExcerpt?: boolean;
}): string {
  const cleanTitle = (input.title || '').replace(/\s+/g, ' ').trim() || input.url || '当前网页';
  const safeTitle = cleanTitle.replace(/\[/g, '［').replace(/\]/g, '］');
  const header = input.url ? `📎 [${safeTitle}](${input.url})` : `📎 ${safeTitle}`;
  const sel = (input.selectionText || '').trim();
  if (sel) {
    const quoted = sel
      .split('\n')
      .map((line) => `> ${line}`)
      .join('\n');
    return `${header}\n${quoted}`;
  }
  if (input.includeExcerpt && input.textExcerpt?.trim()) {
    const excerpt = input.textExcerpt.trim().slice(0, 1200);
    return `${header}\n\n\`\`\`text\n${excerpt}\n\`\`\``;
  }
  return header;
}

async function sendRuntimeMessage<T = unknown>(payload: Record<string, unknown>): Promise<T | null> {
  const runtime = getChromeGlobal()?.runtime;
  if (!runtime?.sendMessage) return null;
  return new Promise<T | null>((resolve) => {
    let settled = false;
    const finish = (val: unknown) => {
      if (settled) return;
      settled = true;
      resolve((val as T) ?? null);
    };
    try {
      const maybePromise = runtime.sendMessage!(payload, (res) => {
        if (runtime.lastError) {
          finish(null);
          return;
        }
        finish(res);
      });
      if (maybePromise && typeof (maybePromise as Promise<unknown>).then === 'function') {
        (maybePromise as Promise<unknown>).then(finish, () => finish(null));
      }
    } catch {
      finish(null);
    }
  });
}

export async function getExtensionActiveTab(): Promise<ExtensionActiveTab | null> {
  const res = await sendRuntimeMessage<{ ok?: boolean; tab?: ExtensionActiveTab | null }>({
    type: 'nopear:ext:get-active-tab',
  });
  return res?.tab ?? null;
}

export async function captureExtensionActiveTab(opts?: {
  includeScreenshot?: boolean;
  includeExcerpt?: boolean;
}): Promise<ExtensionPageCapture | null> {
  const res = await sendRuntimeMessage<{ ok?: boolean; capture?: ExtensionPageCapture | null; error?: string }>({
    type: 'nopear:ext:capture-active-tab',
    includeScreenshot: Boolean(opts?.includeScreenshot),
    includeExcerpt: Boolean(opts?.includeExcerpt),
  });
  if (!res?.ok) {
    if (res?.error) throw new Error(res.error);
    return null;
  }
  return res.capture ?? null;
}

export async function syncExtensionAuthFromWebTab(
  saasUrl: string,
  openLoginTabIfMissing = false,
): Promise<{ token?: string; openedTab?: boolean }> {
  const res = await sendRuntimeMessage<{ ok?: boolean; token?: string; openedTab?: boolean }>({
    type: 'nopear:ext:sync-auth',
    saasUrl,
    openLoginTabIfMissing,
  });
  return {
    token: typeof res?.token === 'string' && res.token ? res.token : undefined,
    openedTab: Boolean(res?.openedTab),
  };
}

export async function extensionBrowserAct(action: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await sendRuntimeMessage<Record<string, unknown>>({
    type: 'nopear:ext:browser-act',
    action,
  });
  if (!res) {
    return { ok: false, error: 'Chrome 插件后台未响应，请刷新扩展后重试' };
  }
  return res;
}

export async function consumePendingExtensionClips(): Promise<ExtensionClipPayload[]> {
  const res = await sendRuntimeMessage<{ ok?: boolean; clips?: ExtensionClipPayload[] }>({
    type: 'nopear:ext:consume-clips',
  });
  return Array.isArray(res?.clips) ? res!.clips : [];
}

export function updateExtensionBadge(stats: {
  unreadCount: number;
  runningCount: number;
  promptCount: number;
}): void {
  void sendRuntimeMessage({
    type: 'nopear:ext:update-badge',
    ...stats,
  });
}

export function showExtensionNotification(payload: {
  title: string;
  body: string;
  workerId: string;
  sessionId: string;
}): void {
  void sendRuntimeMessage({
    type: 'nopear:ext:notify',
    ...payload,
  });
}

export function openExtensionFullWorkspace(): void {
  const c = getChromeGlobal();
  const url = c?.runtime?.getURL?.('web/index.html');
  if (url && c?.tabs?.create) {
    void c.tabs.create({ url, active: true });
  } else if (typeof window !== 'undefined') {
    window.open(location.href, '_blank');
  }
}

export function onExtensionEvent(cb: (ev: ExtensionInboundEvent) => void): () => void {
  const onMessage = getChromeGlobal()?.runtime?.onMessage;
  if (!onMessage) return () => {};
  const listener = (raw: unknown, _sender?: unknown, sendResponse?: (res: unknown) => void) => {
    if (!raw || typeof raw !== 'object') return;
    const msg = raw as { type?: unknown; event?: ExtensionInboundEvent };
    if (msg.type === 'nopear:ext:event' && msg.event && typeof msg.event.kind === 'string') {
      cb(msg.event);
      sendResponse?.({ handled: true });
    }
  };
  onMessage.addListener(listener);
  return () => {
    onMessage.removeListener(listener);
  };
}
