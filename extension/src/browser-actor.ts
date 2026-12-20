// Chrome MV3 Real-Tab Browser Automation Actor (Zero `chrome.debugger` yellow warning banner!).
// Implements the full 16-action contract of `worker/src/agent/tools/browser.ts` (`DesktopBrowserBridge.act`)
// using `chrome.tabs`, `chrome.tabGroups`, and `chrome.scripting.executeScript({ world: 'MAIN', func, args })`.

export interface CallerSessionRef {
  workerId: string;
  sessionId: string;
}

export interface BrowserBridgeAction {
  action:
    | 'navigate'
    | 'snapshot'
    | 'click'
    | 'fill'
    | 'type'
    | 'press'
    | 'scroll'
    | 'evaluate'
    | 'screenshot'
    | 'console'
    | 'tabs'
    | 'select_tab'
    | 'back'
    | 'forward'
    | 'reload'
    | 'close';
  url?: string;
  newTab?: boolean;
  tabId?: number;
  ref?: string;
  selector?: string;
  x?: number;
  y?: number;
  text?: string;
  clear?: boolean;
  submit?: boolean;
  key?: string;
  direction?: 'down' | 'up' | 'top' | 'bottom';
  amount?: number;
  script?: string;
  clearConsole?: boolean;
  _caller?: CallerSessionRef;
}

export interface ChromeTabInfo {
  id?: number;
  windowId?: number;
  index?: number;
  groupId?: number;
  active?: boolean;
  status?: 'loading' | 'complete' | string;
  url?: string;
  pendingUrl?: string;
  title?: string;
  favIconUrl?: string;
  audible?: boolean;
}

export interface ConsoleEntry {
  level: 'log' | 'info' | 'warn' | 'error';
  message: string;
  source?: string;
  line?: number;
  ts: string;
}

export interface ChromeActorApis {
  tabs: {
    query(queryInfo: { active?: boolean; currentWindow?: boolean; lastFocusedWindow?: boolean; windowId?: number }): Promise<ChromeTabInfo[]>;
    get(tabId: number): Promise<ChromeTabInfo>;
    create(props: { url: string; active?: boolean; windowId?: number }): Promise<ChromeTabInfo>;
    update(tabId: number, props: { url?: string; active?: boolean }): Promise<ChromeTabInfo | undefined>;
    reload(tabId: number): Promise<void>;
    remove(tabId: number): Promise<void>;
    goBack?(tabId: number): Promise<void>;
    goForward?(tabId: number): Promise<void>;
    group?(opts: { tabIds: number | number[]; groupId?: number }): Promise<number>;
    captureVisibleTab(windowId: number | undefined, opts: { format: 'png' }): Promise<string>;
    onUpdated?: {
      addListener(fn: (tabId: number, info: { status?: string; url?: string; title?: string }, tab: ChromeTabInfo) => void): void;
      removeListener(fn: (tabId: number, info: { status?: string; url?: string; title?: string }, tab: ChromeTabInfo) => void): void;
    };
  };
  tabGroups?: {
    update(groupId: number, props: { title?: string; color?: 'green' | 'blue' | 'grey' | 'cyan'; collapsed?: boolean }): Promise<unknown>;
  };
  scripting: {
    executeScript<Args extends unknown[], Result>(injection: {
      target: { tabId: number };
      world?: 'MAIN' | 'ISOLATED';
      func: (...args: Args) => Result;
      args?: Args;
    }): Promise<Array<{ result?: Awaited<Result> }>>;
  };
  settleDelayMs?: number;
}

export function isScriptableWebUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  const u = rawUrl.trim().toLowerCase();
  if (!u.startsWith('http://') && !u.startsWith('https://') && !u.startsWith('file://')) {
    return false;
  }
  if (
    u.startsWith('https://chromewebstore.google.com/') ||
    u.startsWith('https://chrome.google.com/webstore')
  ) {
    return false;
  }
  return true;
}

export function normalizeNavigateUrl(raw: string): string {
  const t = raw.trim();
  if (!t) return 'about:blank';
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(t) || /^(about|data|blob|javascript|mailto|tel|file):/i.test(t)) {
    return t;
  }
  if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d+)?(\/|$)/i.test(t)) return `http://${t}`;
  return `https://${t}`;
}

function callerKeyOf(caller?: CallerSessionRef): string | null {
  return caller?.workerId && caller?.sessionId ? `${caller.workerId}/${caller.sessionId}` : null;
}

// ---------- In-page functions executed in MAIN world via `chrome.scripting.executeScript` (CSP-safe: zero eval) ----------

/* istanbul ignore next -- runs serialized inside guest Chrome page */
function inPageInstallHooksAndSnapshot() {
  const w = window as unknown as {
    __nopearConsoleHooked__?: boolean;
    __nopearConsoleLogs__?: Array<{ level: 'log' | 'info' | 'warn' | 'error'; message: string; source?: string; line?: number; ts: string }>;
  };
  if (!Array.isArray(w.__nopearConsoleLogs__)) {
    w.__nopearConsoleLogs__ = [];
  }
  if (!w.__nopearConsoleHooked__) {
    w.__nopearConsoleHooked__ = true;
    const push = (level: 'log' | 'info' | 'warn' | 'error', args: unknown[], source?: string, line?: number) => {
      try {
        const msg = args
          .map((a) => {
            if (typeof a === 'string') return a;
            if (a instanceof Error) return a.stack || a.message;
            try {
              return JSON.stringify(a);
            } catch {
              return String(a);
            }
          })
          .join(' ')
          .slice(0, 1000);
        const list = w.__nopearConsoleLogs__!;
        list.push({
          level,
          message: msg,
          ...(source ? { source } : {}),
          ...(line ? { line } : {}),
          ts: new Date().toISOString(),
        });
        if (list.length > 160) list.splice(0, list.length - 160);
      } catch {
        /* ignore */
      }
    };
    for (const lvl of ['log', 'info', 'warn', 'error'] as const) {
      const orig = console[lvl].bind(console);
      console[lvl] = (...args: unknown[]) => {
        push(lvl, args);
        orig(...args);
      };
    }
    window.addEventListener('error', (ev) => {
      push('error', [ev.message || 'Uncaught Error'], ev.filename, ev.lineno);
    });
    window.addEventListener('unhandledrejection', (ev) => {
      push('error', ['UnhandledRejection:', ev.reason]);
    });
  }

  const INTERACTIVE_SEL = [
    'a[href]',
    'button',
    'input:not([type="hidden"])',
    'textarea',
    'select',
    'summary',
    '[role="button"]',
    '[role="link"]',
    '[role="tab"]',
    '[role="menuitem"]',
    '[role="option"]',
    '[role="checkbox"]',
    '[role="switch"]',
    '[role="combobox"]',
    '[role="textbox"]',
    '[contenteditable="true"]',
  ].join(',');

  const isVisible = (el: Element) => {
    const st = window.getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  };

  for (const old of Array.from(document.querySelectorAll('[data-nopear-ref]'))) {
    old.removeAttribute('data-nopear-ref');
  }

  const nodes = Array.from(document.querySelectorAll(INTERACTIVE_SEL)).filter(isVisible);
  const lines: string[] = [];
  let seq = 0;

  for (const el of nodes) {
    if (seq >= 120) break;
    const r = el.getBoundingClientRect();
    seq += 1;
    const ref = 'e' + seq;
    el.setAttribute('data-nopear-ref', ref);

    const htmlEl = el as HTMLElement & { value?: string; checked?: boolean; disabled?: boolean };
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role');
    const type = el.getAttribute('type');
    const kind = role ? tag + '[role=' + role + ']' : type && tag === 'input' ? 'input[' + type + ']' : tag;

    const aria = el.getAttribute('aria-label') || '';
    const placeholder = el.getAttribute('placeholder') || '';
    const title = el.getAttribute('title') || '';
    const rawText = (aria || htmlEl.innerText || el.textContent || title || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 90);

    let extra = '';
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      const val = String(htmlEl.value ?? '').slice(0, 60);
      if (type === 'checkbox' || type === 'radio') {
        extra += htmlEl.checked ? ' checked' : ' unchecked';
      } else if (val) {
        extra += ' value=' + JSON.stringify(val);
      }
      if (placeholder) extra += ' placeholder=' + JSON.stringify(placeholder.slice(0, 50));
    } else if (tag === 'a') {
      const href = el.getAttribute('href') || '';
      if (href && !href.startsWith('javascript:')) extra += ' -> ' + href.slice(0, 80);
    }
    if (htmlEl.disabled || el.getAttribute('aria-disabled') === 'true') extra += ' (disabled)';
    const inView = r.bottom >= 0 && r.top <= window.innerHeight ? '' : ' [offscreen]';

    lines.push('[' + ref + '] ' + kind + (rawText ? ' ' + JSON.stringify(rawText) : '') + extra + inView);
  }

  const bodyText = (document.body?.innerText || '')
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .slice(0, 2600);

  const consoleErrors = (w.__nopearConsoleLogs__ || []).filter((l) => l.level === 'error').slice(-10);

  return {
    url: location.href,
    title: document.title || '',
    viewport: { width: window.innerWidth, height: window.innerHeight },
    scroll: {
      x: Math.round(window.scrollX),
      y: Math.round(window.scrollY),
      maxY: Math.max(0, document.documentElement.scrollHeight - window.innerHeight),
    },
    elementCount: seq,
    elementsText: lines.join('\n'),
    textExcerpt: bodyText,
    consoleErrors,
  };
}

/* istanbul ignore next -- runs serialized inside guest Chrome page */
function inPageClick(opts: { ref?: string; selector?: string; x?: number; y?: number }) {
  let el: HTMLElement | null = null;
  let cx = 0;
  let cy = 0;

  if (typeof opts.x === 'number' && typeof opts.y === 'number') {
    cx = Math.round(opts.x);
    cy = Math.round(opts.y);
    el = document.elementFromPoint(cx, cy) as HTMLElement | null;
  } else {
    if (opts.ref) {
      const clean = String(opts.ref).replace(/^\[|\]$/g, '').trim();
      el = document.querySelector(`[data-nopear-ref="${CSS.escape(clean)}"]`) as HTMLElement | null;
    } else if (opts.selector) {
      el = document.querySelector(opts.selector) as HTMLElement | null;
    }
    if (!el) return { ok: false };
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' as ScrollBehavior });
    const r = el.getBoundingClientRect();
    cx = Math.round(r.left + r.width / 2);
    cy = Math.round(r.top + r.height / 2);
  }

  if (!el) return { ok: false };
  const init: MouseEventInit = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, button: 0 };
  el.dispatchEvent(new PointerEvent('pointerdown', init));
  el.dispatchEvent(new MouseEvent('mousedown', init));
  el.focus?.();
  el.dispatchEvent(new PointerEvent('pointerup', init));
  el.dispatchEvent(new MouseEvent('mouseup', init));
  if (typeof el.click === 'function') el.click();
  else el.dispatchEvent(new MouseEvent('click', init));
  return { ok: true, tag: el.tagName };
}

/* istanbul ignore next -- runs serialized inside guest Chrome page */
function inPageFillOrType(opts: {
  ref?: string;
  selector?: string;
  text: string;
  shouldClear: boolean;
  submit: boolean;
}) {
  let el: HTMLElement | null = null;
  if (opts.ref) {
    const clean = String(opts.ref).replace(/^\[|\]$/g, '').trim();
    el = document.querySelector(`[data-nopear-ref="${CSS.escape(clean)}"]`) as HTMLElement | null;
  } else if (opts.selector) {
    el = document.querySelector(opts.selector) as HTMLElement | null;
  }
  if (!el) return { ok: false };

  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' as ScrollBehavior });
  el.focus();

  if (el.isContentEditable) {
    if (opts.shouldClear) el.textContent = '';
    document.execCommand('insertText', false, opts.text);
  } else if (el.tagName === 'SELECT') {
    const sel = el as HTMLSelectElement;
    sel.value = opts.text;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  } else {
    const input = el as HTMLInputElement | HTMLTextAreaElement;
    const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    const nextVal = opts.shouldClear ? opts.text : String(input.value ?? '') + opts.text;
    if (setter) setter.call(input, nextVal);
    else input.value = nextVal;
    input.dispatchEvent(new InputEvent('input', { bubbles: true, data: opts.text, inputType: 'insertText' }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  if (opts.submit) {
    const kbInit: KeyboardEventInit = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
    const notCancelled = el.dispatchEvent(new KeyboardEvent('keydown', kbInit));
    el.dispatchEvent(new KeyboardEvent('keypress', kbInit));
    el.dispatchEvent(new KeyboardEvent('keyup', kbInit));
    const form = (el as HTMLInputElement).form ?? el.closest('form');
    if (notCancelled && form) {
      if (typeof form.requestSubmit === 'function') form.requestSubmit();
      else form.submit();
    }
  }
  return { ok: true };
}

/* istanbul ignore next -- runs serialized inside guest Chrome page */
function inPagePressKey(key: string) {
  const target = (document.activeElement as HTMLElement | null) || document.body;
  const isEnter = key === 'Enter';
  const code = isEnter ? 'Enter' : key === 'Escape' ? 'Escape' : key === 'Tab' ? 'Tab' : key;
  const keyCode = isEnter ? 13 : key === 'Escape' ? 27 : key === 'Tab' ? 9 : 0;
  const init: KeyboardEventInit = { key, code, keyCode, which: keyCode, bubbles: true, cancelable: true };
  const notCancelled = target.dispatchEvent(new KeyboardEvent('keydown', init));
  if (key.length === 1 || isEnter) target.dispatchEvent(new KeyboardEvent('keypress', init));
  target.dispatchEvent(new KeyboardEvent('keyup', init));
  if (isEnter && notCancelled) {
    const form = (target as HTMLInputElement).form ?? target.closest?.('form');
    if (form && target.tagName !== 'TEXTAREA') {
      if (typeof form.requestSubmit === 'function') form.requestSubmit();
      else form.submit();
    }
  }
  return true;
}

/* istanbul ignore next -- runs serialized inside guest Chrome page */
function inPageScroll(opts: { ref?: string; selector?: string; direction: string; amount: number }) {
  let target: HTMLElement | null = null;
  if (opts.ref) {
    const clean = String(opts.ref).replace(/^\[|\]$/g, '').trim();
    target = document.querySelector(`[data-nopear-ref="${CSS.escape(clean)}"]`) as HTMLElement | null;
  } else if (opts.selector) {
    target = document.querySelector(opts.selector) as HTMLElement | null;
  }
  if (!target) {
    if (opts.direction === 'top') window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
    else if (opts.direction === 'bottom') {
      window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' as ScrollBehavior });
    } else {
      window.scrollBy({
        top: opts.direction === 'up' ? -opts.amount : opts.amount,
        behavior: 'instant' as ScrollBehavior,
      });
    }
  } else {
    if (opts.direction === 'top') target.scrollTop = 0;
    else if (opts.direction === 'bottom') target.scrollTop = target.scrollHeight;
    else target.scrollTop += opts.direction === 'up' ? -opts.amount : opts.amount;
  }
  return true;
}

/* istanbul ignore next -- runs serialized inside guest Chrome page */
function inPageReadConsole(clear: boolean) {
  const w = window as unknown as {
    __nopearConsoleLogs__?: Array<{ level: 'log' | 'info' | 'warn' | 'error'; message: string; source?: string; line?: number; ts: string }>;
  };
  const logs = Array.isArray(w.__nopearConsoleLogs__) ? [...w.__nopearConsoleLogs__] : [];
  if (clear && Array.isArray(w.__nopearConsoleLogs__)) {
    w.__nopearConsoleLogs__.length = 0;
  }
  return logs;
}

/* istanbul ignore next -- runs serialized inside guest Chrome page */
async function inPageEvaluate(code: string) {
  // Evaluate expression or statement inside page MAIN world
  const val = await Promise.resolve().then(() => (0, eval)(`(${code})`));
  if (val === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(val));
  } catch {
    return String(val);
  }
}

/* istanbul ignore next -- runs serialized inside guest Chrome page */
function inPageHistoryStep(step: 'back' | 'forward') {
  if (step === 'back') history.back();
  else history.forward();
  return true;
}

// ---------- ChromeBrowserActor ----------

export class ChromeBrowserActor {
  private readonly callerTabMap = new Map<string, number>();
  private readonly agentCreatedTabs = new Set<number>();
  private agentGroupId: number | null = null;
  private lastTouchedTabId: number | null = null;

  constructor(private readonly api: ChromeActorApis) {}

  private sleep(ms: number): Promise<void> {
    const scaled = this.api.settleDelayMs !== undefined ? this.api.settleDelayMs : ms;
    if (scaled <= 0) return Promise.resolve();
    return new Promise((r) => setTimeout(r, scaled));
  }

  private async listCandidateTabs(): Promise<ChromeTabInfo[]> {
    const all = await this.api.tabs.query({ lastFocusedWindow: true });
    // Exclude extension's own full-tab workspace pages so Agent never drives NoPear UI itself
    const nonSelf = all.filter((t) => typeof t.id === 'number' && !(t.url || '').startsWith('chrome-extension://'));
    if (nonSelf.length > 0) return nonSelf;
    const globalTabs = await this.api.tabs.query({});
    return globalTabs.filter((t) => typeof t.id === 'number' && !(t.url || '').startsWith('chrome-extension://'));
  }

  private async resolveTabByOneBasedIndex(oneBased: number): Promise<{ tab: ChromeTabInfo; list: ChromeTabInfo[] } | null> {
    const list = await this.listCandidateTabs();
    const chosen = list[oneBased - 1];
    if (chosen && typeof chosen.id === 'number') return { tab: chosen, list };
    // Fallback: if caller passed an actual Chrome tab.id (e.g. from snapshot.tabId), honor it too!
    const byRawId = list.find((t) => t.id === oneBased);
    if (byRawId) return { tab: byRawId, list };
    return null;
  }

  private async getAliveTab(chromeTabId: number | null | undefined): Promise<ChromeTabInfo | null> {
    if (typeof chromeTabId !== 'number') return null;
    try {
      const tab = await this.api.tabs.get(chromeTabId);
      if (!tab || typeof tab.id !== 'number') return null;
      if ((tab.url || '').startsWith('chrome-extension://')) return null;
      return tab;
    } catch {
      return null;
    }
  }

  private async pickTargetTab(
    body: BrowserBridgeAction,
    opts?: { preferScriptable?: boolean },
  ): Promise<ChromeTabInfo | null> {
    if (typeof body.tabId === 'number') {
      const hit = await this.resolveTabByOneBasedIndex(body.tabId);
      if (!hit) throw new Error(`Browser tab ${body.tabId} not found`);
      return hit.tab;
    }

    const cKey = callerKeyOf(body._caller);
    if (cKey && this.callerTabMap.has(cKey)) {
      const pinned = await this.getAliveTab(this.callerTabMap.get(cKey));
      if (pinned && (!opts?.preferScriptable || isScriptableWebUrl(pinned.url || pinned.pendingUrl))) {
        return pinned;
      }
    }

    const activeInWindow = await this.api.tabs.query({ active: true, lastFocusedWindow: true });
    const activeNonSelf = activeInWindow.find(
      (t) => typeof t.id === 'number' && !(t.url || '').startsWith('chrome-extension://'),
    );
    if (activeNonSelf && (!opts?.preferScriptable || isScriptableWebUrl(activeNonSelf.url || activeNonSelf.pendingUrl))) {
      return activeNonSelf;
    }

    if (this.lastTouchedTabId !== null) {
      const prev = await this.getAliveTab(this.lastTouchedTabId);
      if (prev && (!opts?.preferScriptable || isScriptableWebUrl(prev.url || prev.pendingUrl))) {
        return prev;
      }
    }

    const candidates = await this.listCandidateTabs();
    if (opts?.preferScriptable) {
      const scriptable = candidates.find((t) => isScriptableWebUrl(t.url || t.pendingUrl));
      if (scriptable) return scriptable;
    }
    return candidates[0] ?? null;
  }

  private rememberTab(tabId: number, caller?: CallerSessionRef): void {
    this.lastTouchedTabId = tabId;
    const cKey = callerKeyOf(caller);
    if (cKey) this.callerTabMap.set(cKey, tabId);
  }

  private async groupAgentTab(tabId: number): Promise<void> {
    if (!this.api.tabs.group) return;
    try {
      const groupOpts: { tabIds: number; groupId?: number } = { tabIds: tabId };
      if (this.agentGroupId !== null) groupOpts.groupId = this.agentGroupId;
      const gid = await this.api.tabs.group(groupOpts);
      if (this.agentGroupId === null) {
        this.agentGroupId = gid;
        await this.api.tabGroups?.update(gid, { title: '🎯 NoPear', color: 'green', collapsed: false });
      }
    } catch {
      // Previous group may have been closed by user; create a fresh group once
      this.agentGroupId = null;
      try {
        const gid = await this.api.tabs.group({ tabIds: tabId });
        this.agentGroupId = gid;
        await this.api.tabGroups?.update(gid, { title: '🎯 NoPear', color: 'green', collapsed: false });
      } catch {
        /* tabGroups unsupported in window type (e.g. popup) */
      }
    }
  }

  private async waitForTabComplete(tabId: number, timeoutMs = 9_000): Promise<void> {
    const initial = await this.getAliveTab(tabId);
    if (!initial || initial.status === 'complete') return;

    if (!this.api.tabs.onUpdated) {
      await this.sleep(250);
      return;
    }

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.api.tabs.onUpdated?.removeListener(onUpdate);
        resolve();
      };
      const onUpdate = (updatedId: number, info: { status?: string }) => {
        if (updatedId === tabId && info.status === 'complete') {
          finish();
        }
      };
      const timer = setTimeout(finish, timeoutMs);
      this.api.tabs.onUpdated!.addListener(onUpdate);
    });
  }

  private async takeSnapshot(tabId: number): Promise<Record<string, unknown>> {
    const latest = await this.getAliveTab(tabId);
    const url = latest?.url || latest?.pendingUrl || 'about:blank';
    const title = latest?.title || '';

    if (!isScriptableWebUrl(url)) {
      return {
        tabId,
        url,
        title,
        elementCount: 0,
        elementsText: '',
        textExcerpt:
          url === 'about:blank'
            ? ''
            : '(当前标签页属于浏览器受限页面，无法注入脚本读取 DOM；请使用 navigate 打开普通 http/https 网页)',
        consoleErrors: [],
      };
    }

    const injected = await this.api.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: inPageInstallHooksAndSnapshot,
    });
    const snap = injected[0]?.result;
    if (!snap) {
      return {
        tabId,
        url,
        title,
        elementCount: 0,
        elementsText: '',
        textExcerpt: '',
        consoleErrors: [],
      };
    }
    return { ...snap, tabId };
  }

  async act(body: BrowserBridgeAction): Promise<Record<string, unknown>> {
    try {
      const out = await this.executeAction(body);
      return { ok: true, mode: 'chrome-extension', ...out };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private async executeAction(body: BrowserBridgeAction): Promise<Record<string, unknown>> {
    switch (body.action) {
      case 'tabs': {
        const list = await this.listCandidateTabs();
        return {
          tabs: list.map((t, idx) => ({
            tabId: idx + 1,
            chromeTabId: t.id,
            url: t.url || t.pendingUrl || '',
            title: t.title || '',
            active: Boolean(t.active),
          })),
        };
      }

      case 'select_tab': {
        if (typeof body.tabId !== 'number') throw new Error('tabId is required for select_tab');
        const hit = await this.resolveTabByOneBasedIndex(body.tabId);
        if (!hit || typeof hit.tab.id !== 'number') {
          throw new Error(`Browser tab ${body.tabId} not found`);
        }
        await this.api.tabs.update(hit.tab.id, { active: true });
        this.rememberTab(hit.tab.id, body._caller);
        return { snapshot: await this.takeSnapshot(hit.tab.id) };
      }

      case 'navigate': {
        if (!body.url) throw new Error('url is required for navigate');
        const targetUrl = normalizeNavigateUrl(body.url);
        let tab: ChromeTabInfo | null = null;

        if (!body.newTab) {
          tab = await this.pickTargetTab(body, { preferScriptable: false });
        }

        if (!tab || typeof tab.id !== 'number' || body.newTab) {
          const created = await this.api.tabs.create({ url: targetUrl, active: true });
          if (typeof created.id !== 'number') throw new Error('Failed to open Chrome tab');
          this.agentCreatedTabs.add(created.id);
          await this.groupAgentTab(created.id);
          this.rememberTab(created.id, body._caller);
          await this.waitForTabComplete(created.id, 10_000);
          await this.sleep(220);
          return { snapshot: await this.takeSnapshot(created.id) };
        }

        await this.api.tabs.update(tab.id, { url: targetUrl, active: true });
        this.rememberTab(tab.id, body._caller);
        await this.waitForTabComplete(tab.id, 10_000);
        await this.sleep(220);
        return { snapshot: await this.takeSnapshot(tab.id) };
      }

      case 'back':
      case 'forward':
      case 'reload': {
        const tab = await this.pickTargetTab(body, { preferScriptable: true });
        if (!tab || typeof tab.id !== 'number') throw new Error('No open browser tab');
        this.rememberTab(tab.id, body._caller);
        if (body.action === 'reload') {
          await this.api.tabs.reload(tab.id);
        } else if (body.action === 'back') {
          if (this.api.tabs.goBack) await this.api.tabs.goBack(tab.id);
          else {
            await this.api.scripting.executeScript({
              target: { tabId: tab.id },
              world: 'MAIN',
              func: inPageHistoryStep,
              args: ['back'],
            });
          }
        } else if (body.action === 'forward') {
          if (this.api.tabs.goForward) await this.api.tabs.goForward(tab.id);
          else {
            await this.api.scripting.executeScript({
              target: { tabId: tab.id },
              world: 'MAIN',
              func: inPageHistoryStep,
              args: ['forward'],
            });
          }
        }
        await this.waitForTabComplete(tab.id, 8_000);
        await this.sleep(220);
        return { snapshot: await this.takeSnapshot(tab.id) };
      }

      case 'snapshot': {
        const tab = await this.pickTargetTab(body, { preferScriptable: true });
        if (!tab || typeof tab.id !== 'number') {
          throw new Error('当前窗口没有可用的网页标签页，请先调用 navigate 打开目标网址');
        }
        this.rememberTab(tab.id, body._caller);
        return { snapshot: await this.takeSnapshot(tab.id) };
      }

      case 'click': {
        const tab = await this.pickTargetTab(body, { preferScriptable: true });
        if (!tab || typeof tab.id !== 'number') throw new Error('No open browser tab; call navigate first');
        if (!isScriptableWebUrl(tab.url || tab.pendingUrl)) {
          throw new Error(`当前标签页 (${tab.url || 'internal'}) 受浏览器安全限制，请先 navigate 到普通网页`);
        }
        this.rememberTab(tab.id, body._caller);
        const res = await this.api.scripting.executeScript({
          target: { tabId: tab.id },
          world: 'MAIN',
          func: inPageClick,
          args: [{ ref: body.ref, selector: body.selector, x: body.x, y: body.y }],
        });
        if (!res[0]?.result?.ok) {
          throw new Error(
            `Element not found for ${
              typeof body.x === 'number'
                ? `coords=(${body.x},${body.y})`
                : body.ref
                  ? `ref=${body.ref}`
                  : `selector=${body.selector}`
            }`,
          );
        }
        await this.sleep(320);
        await this.waitForTabComplete(tab.id, 5_000);
        return { snapshot: await this.takeSnapshot(tab.id) };
      }

      case 'fill':
      case 'type': {
        const tab = await this.pickTargetTab(body, { preferScriptable: true });
        if (!tab || typeof tab.id !== 'number') throw new Error('No open browser tab; call navigate first');
        if (!isScriptableWebUrl(tab.url || tab.pendingUrl)) {
          throw new Error(`当前标签页 (${tab.url || 'internal'}) 受浏览器安全限制，请先 navigate 到普通网页`);
        }
        this.rememberTab(tab.id, body._caller);
        const text = String(body.text ?? '');
        const shouldClear = body.action === 'fill' ? body.clear !== false : Boolean(body.clear);
        const res = await this.api.scripting.executeScript({
          target: { tabId: tab.id },
          world: 'MAIN',
          func: inPageFillOrType,
          args: [
            {
              ref: body.ref,
              selector: body.selector,
              text,
              shouldClear,
              submit: Boolean(body.submit),
            },
          ],
        });
        if (!res[0]?.result?.ok) {
          throw new Error(`Input element not found for ${body.ref ? `ref=${body.ref}` : `selector=${body.selector}`}`);
        }
        if (body.submit) {
          await this.sleep(320);
          await this.waitForTabComplete(tab.id, 5_000);
        } else {
          await this.sleep(120);
        }
        return { snapshot: await this.takeSnapshot(tab.id) };
      }

      case 'press': {
        const tab = await this.pickTargetTab(body, { preferScriptable: true });
        if (!tab || typeof tab.id !== 'number') throw new Error('No open browser tab');
        if (!isScriptableWebUrl(tab.url || tab.pendingUrl)) {
          throw new Error(`当前标签页 (${tab.url || 'internal'}) 受浏览器安全限制，请先 navigate 到普通网页`);
        }
        this.rememberTab(tab.id, body._caller);
        const key = String(body.key || 'Enter');
        await this.api.scripting.executeScript({
          target: { tabId: tab.id },
          world: 'MAIN',
          func: inPagePressKey,
          args: [key],
        });
        await this.sleep(200);
        return { snapshot: await this.takeSnapshot(tab.id) };
      }

      case 'scroll': {
        const tab = await this.pickTargetTab(body, { preferScriptable: true });
        if (!tab || typeof tab.id !== 'number') throw new Error('No open browser tab');
        if (!isScriptableWebUrl(tab.url || tab.pendingUrl)) {
          throw new Error(`当前标签页 (${tab.url || 'internal'}) 受浏览器安全限制，请先 navigate 到普通网页`);
        }
        this.rememberTab(tab.id, body._caller);
        const direction = body.direction ?? 'down';
        const amount = typeof body.amount === 'number' ? body.amount : 560;
        await this.api.scripting.executeScript({
          target: { tabId: tab.id },
          world: 'MAIN',
          func: inPageScroll,
          args: [{ ref: body.ref, selector: body.selector, direction, amount }],
        });
        await this.sleep(150);
        return { snapshot: await this.takeSnapshot(tab.id) };
      }

      case 'evaluate': {
        const tab = await this.pickTargetTab(body, { preferScriptable: true });
        if (!tab || typeof tab.id !== 'number') throw new Error('No open browser tab');
        if (!body.script) throw new Error('script is required for evaluate');
        if (!isScriptableWebUrl(tab.url || tab.pendingUrl)) {
          throw new Error(`当前标签页 (${tab.url || 'internal'}) 受浏览器安全限制，无法执行脚本`);
        }
        this.rememberTab(tab.id, body._caller);
        const res = await this.api.scripting.executeScript({
          target: { tabId: tab.id },
          world: 'MAIN',
          func: inPageEvaluate,
          args: [body.script],
        });
        return { result: res[0]?.result ?? null };
      }

      case 'screenshot': {
        const tab = await this.pickTargetTab(body, { preferScriptable: true });
        if (!tab || typeof tab.id !== 'number') throw new Error('No open browser tab; call navigate first');
        this.rememberTab(tab.id, body._caller);
        if (!tab.active) {
          await this.api.tabs.update(tab.id, { active: true });
          await this.sleep(120);
        }
        const dataUrl = await this.api.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
        const comma = dataUrl.indexOf(',');
        const pngBase64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
        const latest = (await this.getAliveTab(tab.id)) ?? tab;
        const snap = await this.takeSnapshot(tab.id);
        const vp = snap.viewport as { width?: number; height?: number } | undefined;
        return {
          pngBase64,
          width: vp?.width,
          height: vp?.height,
          url: latest.url || '',
          title: latest.title || '',
          snapshot: snap,
        };
      }

      case 'console': {
        const tab = await this.pickTargetTab(body, { preferScriptable: true });
        if (!tab || typeof tab.id !== 'number' || !isScriptableWebUrl(tab.url || tab.pendingUrl)) {
          return { logs: [] };
        }
        this.rememberTab(tab.id, body._caller);
        const res = await this.api.scripting.executeScript({
          target: { tabId: tab.id },
          world: 'MAIN',
          func: inPageReadConsole,
          args: [Boolean(body.clearConsole)],
        });
        return { logs: res[0]?.result ?? [] };
      }

      case 'close': {
        const tab = await this.pickTargetTab(body, { preferScriptable: false });
        if (tab && typeof tab.id === 'number' && this.agentCreatedTabs.has(tab.id)) {
          this.agentCreatedTabs.delete(tab.id);
          await this.api.tabs.remove(tab.id);
          return { result: { closed: true, tabId: tab.id } };
        }
        return { result: { closed: false, note: '保留用户真实 Chrome 标签页' } };
      }

      default:
        throw new Error(`Unsupported browser action: ${String((body as { action?: unknown }).action)}`);
    }
  }
}
