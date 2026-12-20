// NoPear Chrome Extension MV3 Background Service Worker:
// - Opens NoPear directly inside Chrome's native Side Panel (`chrome.sidePanel`)
// - Bridges active tab inspection, text selection / DOM excerpt extraction, and visible PNG screenshots
// - Provides right-click Context Menus ("引用到 NoPear" / "选中内容发给 NoPear" / "交由 NoPear 总控处理") & hotkeys
// - Auto-syncs SaaS OAuth token from any logged-in `nopear.dev` tab (zero-friction sign-in)
// - Executes Agent `browser` tool actions on real Chrome tabs via `ChromeBrowserActor` (zero yellow debugger bar!)

import {
  ChromeBrowserActor,
  isScriptableWebUrl,
  type BrowserBridgeAction,
  type ChromeActorApis,
  type ChromeTabInfo,
} from './browser-actor';

declare const chrome: {
  runtime: {
    id: string;
    getURL(path: string): string;
    sendMessage(msg: unknown): Promise<{ handled?: boolean } | undefined>;
    onInstalled: { addListener(fn: () => void): void };
    onStartup?: { addListener(fn: () => void): void };
    onMessage: {
      addListener(
        fn: (
          msg: Record<string, unknown>,
          sender: unknown,
          sendResponse: (res: unknown) => void,
        ) => boolean | void,
      ): void;
    };
  };
  sidePanel?: {
    setPanelBehavior(opts: { openPanelOnActionClick: boolean }): Promise<void>;
    open(opts: { windowId?: number; tabId?: number }): Promise<void>;
  };
  action: {
    setBadgeText(details: { text: string }): Promise<void>;
    setBadgeBackgroundColor(details: { color: string }): Promise<void>;
  };
  tabs: ChromeActorApis['tabs'] & {
    onActivated: { addListener(fn: (activeInfo: { tabId: number; windowId: number }) => void): void };
    onUpdated: {
      addListener(fn: (tabId: number, changeInfo: { status?: string; url?: string; title?: string }, tab: ChromeTabInfo) => void): void;
      removeListener(fn: (tabId: number, changeInfo: { status?: string }, tab: ChromeTabInfo) => void): void;
    };
  };
  tabGroups?: ChromeActorApis['tabGroups'];
  windows?: {
    onFocusChanged: { addListener(fn: (windowId: number) => void): void };
  };
  scripting: ChromeActorApis['scripting'];
  contextMenus?: {
    removeAll(cb?: () => void): void;
    create(props: {
      id: string;
      title: string;
      contexts: Array<'selection' | 'page' | 'frame' | 'link'>;
    }): void;
    onClicked: {
      addListener(
        fn: (
          info: { menuItemId: string | number; selectionText?: string; linkUrl?: string; pageUrl?: string },
          tab?: ChromeTabInfo,
        ) => void,
      ): void;
    };
  };
  commands?: {
    onCommand: { addListener(fn: (command: string, tab?: ChromeTabInfo) => void): void };
  };
  notifications?: {
    create(
      notificationId: string,
      options: { type: 'basic'; iconUrl: string; title: string; message: string },
    ): void;
    clear(notificationId: string): void;
    onClicked: { addListener(fn: (notificationId: string) => void): void };
  };
};

interface ActiveTabSnapshot {
  id: number;
  windowId?: number;
  title: string;
  url: string;
  favIconUrl?: string;
  audible?: boolean;
}

interface ClipPayload {
  kind: 'clip';
  mode: 'selection' | 'page' | 'war-room' | 'screenshot';
  title: string;
  url: string;
  selectionText?: string;
  textExcerpt?: string;
  screenshotBase64?: string;
  screenshotMediaType?: string;
}

const MENU_CLIP_SELECTION = 'nopear-clip-selection';
const MENU_CLIP_PAGE = 'nopear-clip-page';
const MENU_SEND_WAR_ROOM = 'nopear-send-war-room';

const browserActor = new ChromeBrowserActor({
  tabs: chrome.tabs,
  tabGroups: chrome.tabGroups,
  scripting: chrome.scripting,
});

const pendingClips: ClipPayload[] = [];
const notificationTargets = new Map<string, { workerId: string; sessionId: string; windowId?: number }>();
let pendingAuthWatch: { origin: string; helperTabId?: number } | null = null;

function toActiveTabSnapshot(t: ChromeTabInfo | undefined | null): ActiveTabSnapshot | null {
  if (!t || typeof t.id !== 'number') return null;
  const url = t.url || t.pendingUrl || '';
  if (url.startsWith('chrome-extension://')) return null;
  return {
    id: t.id,
    windowId: t.windowId,
    title: t.title || url || '当前标签页',
    url,
    favIconUrl: t.favIconUrl,
    audible: Boolean(t.audible),
  };
}

async function queryCurrentExternalTab(): Promise<ChromeTabInfo | null> {
  const active = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const hit = active.find((t) => typeof t.id === 'number' && !(t.url || '').startsWith('chrome-extension://'));
  if (hit) return hit;
  const all = await chrome.tabs.query({ lastFocusedWindow: true });
  const scriptable = all.find((t) => typeof t.id === 'number' && isScriptableWebUrl(t.url || t.pendingUrl));
  return scriptable ?? all.find((t) => typeof t.id === 'number' && !(t.url || '').startsWith('chrome-extension://')) ?? null;
}

async function broadcastEvent(event: Record<string, unknown>): Promise<boolean> {
  try {
    const res = await chrome.runtime.sendMessage({ type: 'nopear:ext:event', event });
    return Boolean(res?.handled);
  } catch {
    return false;
  }
}

async function emitOrQueueClip(clip: ClipPayload): Promise<void> {
  const delivered = await broadcastEvent(clip as unknown as Record<string, unknown>);
  if (!delivered) {
    pendingClips.push(clip);
    if (pendingClips.length > 20) pendingClips.splice(0, pendingClips.length - 20);
  }
}

/* istanbul ignore next -- runs inside webpage MAIN/ISOLATED world */
function inPageExtractSelectionAndExcerpt(wantExcerpt: boolean) {
  const selectionText = (window.getSelection?.()?.toString() || '').trim();
  const textExcerpt = wantExcerpt
    ? (document.body?.innerText || '')
        .split('\n')
        .map((l) => l.replace(/\s+/g, ' ').trim())
        .filter(Boolean)
        .join('\n')
        .slice(0, 1600)
    : '';
  return {
    title: document.title || '',
    url: location.href,
    selectionText,
    textExcerpt,
  };
}

async function captureTabDetails(
  tab: ChromeTabInfo,
  opts: { includeScreenshot?: boolean; includeExcerpt?: boolean; fallbackSelection?: string },
) {
  if (typeof tab.id !== 'number') return null;
  const rawUrl = tab.url || tab.pendingUrl || '';
  let title = tab.title || rawUrl;
  let url = rawUrl;
  let selectionText = (opts.fallbackSelection || '').trim();
  let textExcerpt = '';

  if (isScriptableWebUrl(rawUrl)) {
    try {
      const injected = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: inPageExtractSelectionAndExcerpt,
        args: [Boolean(opts.includeExcerpt)],
      });
      const out = injected[0]?.result;
      if (out) {
        if (out.title) title = out.title;
        if (out.url) url = out.url;
        if (out.selectionText) selectionText = out.selectionText;
        if (out.textExcerpt) textExcerpt = out.textExcerpt;
      }
    } catch {
      /* restricted frame or transient load */
    }
  }

  let screenshotBase64: string | undefined;
  let screenshotMediaType: string | undefined;
  if (opts.includeScreenshot) {
    if (!tab.active) {
      await chrome.tabs.update(tab.id, { active: true });
      await new Promise((r) => setTimeout(r, 100));
    }
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
    const comma = dataUrl.indexOf(',');
    screenshotBase64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
    screenshotMediaType = 'image/png';
  }

  return {
    tabId: tab.id,
    title,
    url,
    ...(selectionText ? { selectionText } : {}),
    ...(textExcerpt ? { textExcerpt } : {}),
    ...(screenshotBase64 ? { screenshotBase64, screenshotMediaType } : {}),
  };
}

/* istanbul ignore next -- runs inside SaaS web tab */
function inPageReadNoPearToken() {
  try {
    return localStorage.getItem('nopear.secure.nopear.token') || '';
  } catch {
    return '';
  }
}

async function readTokenFromSaasOrigin(saasOrigin: string): Promise<string | null> {
  const allTabs = await chrome.tabs.query({});
  for (const tab of allTabs) {
    if (typeof tab.id !== 'number') continue;
    const u = tab.url || '';
    if (!u.startsWith(`${saasOrigin}/`) && u !== saasOrigin) continue;
    try {
      const res = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: inPageReadNoPearToken,
      });
      const token = (res[0]?.result || '').trim();
      if (token) return token;
    } catch {
      /* tab might still be navigating */
    }
  }
  return null;
}

function setupSidePanelAndMenus(): void {
  void chrome.sidePanel?.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  if (!chrome.contextMenus) return;
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus?.create({
      id: MENU_CLIP_SELECTION,
      title: '将选中内容发给 NoPear',
      contexts: ['selection'],
    });
    chrome.contextMenus?.create({
      id: MENU_CLIP_PAGE,
      title: '将当前网页引用到 NoPear',
      contexts: ['page', 'frame', 'link'],
    });
    chrome.contextMenus?.create({
      id: MENU_SEND_WAR_ROOM,
      title: '交由 NoPear 总控 (War Room) 处理当前页',
      contexts: ['page', 'selection'],
    });
  });
}

setupSidePanelAndMenus();
chrome.runtime.onInstalled.addListener(setupSidePanelAndMenus);
chrome.runtime.onStartup?.addListener(() => {
  void chrome.sidePanel?.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
});

// Broadcast active tab changes so Side Panel's `ExtensionTabBar` updates in real time
async function pushActiveTabUpdate(): Promise<void> {
  const tab = await queryCurrentExternalTab();
  await broadcastEvent({
    kind: 'active-tab',
    tab: toActiveTabSnapshot(tab),
  });
}

chrome.tabs.onActivated.addListener(() => {
  void pushActiveTabUpdate();
});

chrome.windows?.onFocusChanged.addListener(() => {
  void pushActiveTabUpdate();
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (tab.active && (changeInfo.status === 'complete' || changeInfo.title || changeInfo.url)) {
    void pushActiveTabUpdate();
  }

  // Auto-complete extension sign-in as soon as a watched SaaS login tab finishes OAuth
  if (pendingAuthWatch && changeInfo.status === 'complete') {
    const u = tab.url || '';
    if (u.startsWith(`${pendingAuthWatch.origin}/`) || u === pendingAuthWatch.origin) {
      const watchSnap = pendingAuthWatch;
      void (async () => {
        const token = await readTokenFromSaasOrigin(watchSnap.origin);
        if (!token) return;
        pendingAuthWatch = null;
        await broadcastEvent({
          kind: 'auth-token',
          saasUrl: watchSnap.origin,
          token,
        });
        if (watchSnap.helperTabId === tabId) {
          void chrome.tabs.remove(tabId).catch(() => {});
        }
      })();
    }
  }
});

// Context Menu clicks (IMPORTANT: call `sidePanel.open` synchronously inside user gesture before any `await`!)
chrome.contextMenus?.onClicked.addListener((info, tab) => {
  if (typeof tab?.windowId === 'number') {
    void chrome.sidePanel?.open({ windowId: tab.windowId }).catch(() => {});
  } else if (typeof tab?.id === 'number') {
    void chrome.sidePanel?.open({ tabId: tab.id }).catch(() => {});
  }

  void (async () => {
    const targetTab = tab ?? (await queryCurrentExternalTab());
    if (!targetTab) return;
    const isWarRoom = info.menuItemId === MENU_SEND_WAR_ROOM;
    const isSelection = info.menuItemId === MENU_CLIP_SELECTION;
    const cap = await captureTabDetails(targetTab, {
      includeExcerpt: isWarRoom,
      fallbackSelection: info.selectionText,
    });
    if (!cap) return;
    await emitOrQueueClip({
      kind: 'clip',
      mode: isWarRoom ? 'war-room' : isSelection ? 'selection' : 'page',
      title: cap.title,
      url: info.linkUrl && info.menuItemId === MENU_CLIP_PAGE && !cap.selectionText ? info.linkUrl : cap.url,
      selectionText: cap.selectionText,
      textExcerpt: cap.textExcerpt,
    });
  })();
});

// Keyboard command (`Alt+Shift+K` / `⌥⇧K`)
chrome.commands?.onCommand.addListener((command, tab) => {
  if (command !== 'clip-current-tab') return;
  if (typeof tab?.windowId === 'number') {
    void chrome.sidePanel?.open({ windowId: tab.windowId }).catch(() => {});
  }
  void (async () => {
    const targetTab = tab ?? (await queryCurrentExternalTab());
    if (!targetTab) return;
    const cap = await captureTabDetails(targetTab, {});
    if (!cap) return;
    await emitOrQueueClip({
      kind: 'clip',
      mode: cap.selectionText ? 'selection' : 'page',
      title: cap.title,
      url: cap.url,
      selectionText: cap.selectionText,
    });
  })();
});

chrome.notifications?.onClicked.addListener((notificationId) => {
  const target = notificationTargets.get(notificationId);
  notificationTargets.delete(notificationId);
  chrome.notifications?.clear(notificationId);
  if (!target) return;
  void broadcastEvent({
    kind: 'open-session',
    workerId: target.workerId,
    sessionId: target.sessionId,
  });
});

// Message router for NoPear Side Panel / Workspace Tab
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  const type = typeof msg?.type === 'string' ? msg.type : '';
  if (!type.startsWith('nopear:ext:') || type === 'nopear:ext:event') return false;

  void (async () => {
    try {
      switch (type) {
        case 'nopear:ext:get-active-tab': {
          const tab = await queryCurrentExternalTab();
          sendResponse({ ok: true, tab: toActiveTabSnapshot(tab) });
          return;
        }

        case 'nopear:ext:capture-active-tab': {
          const tab = await queryCurrentExternalTab();
          if (!tab) {
            sendResponse({ ok: false, error: '当前窗口没有可读取的网页标签页' });
            return;
          }
          const capture = await captureTabDetails(tab, {
            includeScreenshot: Boolean(msg.includeScreenshot),
            includeExcerpt: Boolean(msg.includeExcerpt),
          });
          sendResponse({ ok: true, capture });
          return;
        }

        case 'nopear:ext:consume-clips': {
          const clips = pendingClips.splice(0, pendingClips.length);
          sendResponse({ ok: true, clips });
          return;
        }

        case 'nopear:ext:sync-auth': {
          const rawUrl = typeof msg.saasUrl === 'string' && msg.saasUrl.trim() ? msg.saasUrl.trim() : 'https://nopear.dev';
          let origin: string;
          try {
            origin = new URL(rawUrl).origin;
          } catch {
            sendResponse({ ok: false, error: '无效的 SaaS 服务地址' });
            return;
          }
          const existingToken = await readTokenFromSaasOrigin(origin);
          if (existingToken) {
            sendResponse({ ok: true, token: existingToken });
            return;
          }
          if (msg.openLoginTabIfMissing) {
            const created = await chrome.tabs.create({ url: `${origin}/login`, active: true });
            pendingAuthWatch = { origin, helperTabId: created.id };
            sendResponse({ ok: true, openedTab: true });
            return;
          }
          sendResponse({ ok: true });
          return;
        }

        case 'nopear:ext:browser-act': {
          const action = (msg.action ?? {}) as unknown as BrowserBridgeAction;
          const res = await browserActor.act(action);
          sendResponse(res);
          return;
        }

        case 'nopear:ext:update-badge': {
          const promptCount = Number(msg.promptCount) || 0;
          const unreadCount = Number(msg.unreadCount) || 0;
          const runningCount = Number(msg.runningCount) || 0;
          if (promptCount > 0) {
            await chrome.action.setBadgeBackgroundColor({ color: '#d97706' });
            await chrome.action.setBadgeText({ text: String(promptCount) });
          } else if (unreadCount > 0) {
            await chrome.action.setBadgeBackgroundColor({ color: '#10b981' });
            await chrome.action.setBadgeText({ text: unreadCount > 99 ? '99+' : String(unreadCount) });
          } else if (runningCount > 0) {
            await chrome.action.setBadgeBackgroundColor({ color: '#3b82f6' });
            await chrome.action.setBadgeText({ text: '·' });
          } else {
            await chrome.action.setBadgeText({ text: '' });
          }
          sendResponse({ ok: true });
          return;
        }

        case 'nopear:ext:notify': {
          if (chrome.notifications) {
            const workerId = String(msg.workerId || '');
            const sessionId = String(msg.sessionId || '');
            const notifId = `nopear:${workerId}/${sessionId}:${Date.now()}`;
            notificationTargets.set(notifId, { workerId, sessionId });
            chrome.notifications.create(notifId, {
              type: 'basic',
              iconUrl: chrome.runtime.getURL('icons/icon-128.png'),
              title: String(msg.title || 'NoPear'),
              message: String(msg.body || ''),
            });
          }
          sendResponse({ ok: true });
          return;
        }

        default:
          sendResponse({ ok: false, error: `Unknown message type: ${type}` });
      }
    } catch (err) {
      sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  })();

  return true; // keep sendResponse channel open for async reply
});
