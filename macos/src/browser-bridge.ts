// Loopback Built-in Browser Automation Bridge (`127.0.0.1:<ephemeral>`, Bearer auth in `~/.nopear/desktop-browser.json`).
// Lets ANY Agent runtime on this machine (`NoPear (API)`, `Claude Code`, `Codex`, `Antigravity`, `Grok`) drive the
// visible Split-Pane Browser Tab right inside NoPear.app in real time!
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { WebContents } from 'electron';

export interface ConsoleEntry {
  level: 'log' | 'info' | 'warn' | 'error';
  message: string;
  source?: string;
  line?: number;
  ts: string;
}

export interface CallerSessionRef {
  workerId: string;
  sessionId: string;
}

export interface EnsureBrowserPaneRequest {
  url: string;
  newTab?: boolean;
  caller?: CallerSessionRef;
  selectTabId?: number;
}

export interface EnsureBrowserPaneResponse {
  tabId?: string;
  existingWcId?: number;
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
    | 'reload';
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

/** Injected into guest page to build a compact, LLM-friendly interactive element tree with stable `[e1]` refs. */
export const DOM_SNAPSHOT_JS = `(() => {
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

  const isVisible = (el) => {
    if (!el || !(el instanceof Element)) return false;
    const st = window.getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  };

  // Clear stale refs
  for (const old of document.querySelectorAll('[data-nopear-ref]')) {
    old.removeAttribute('data-nopear-ref');
  }

  const nodes = Array.from(document.querySelectorAll(INTERACTIVE_SEL)).filter(isVisible);
  const lines = [];
  let seq = 0;

  for (const el of nodes) {
    if (seq >= 120) break;
    const r = el.getBoundingClientRect();
    // Prioritize viewport + nearby elements, still include below-fold up to 120 items
    seq += 1;
    const ref = 'e' + seq;
    el.setAttribute('data-nopear-ref', ref);

    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role');
    const type = el.getAttribute('type');
    const kind = role ? tag + '[role=' + role + ']' : (type && tag === 'input' ? 'input[' + type + ']' : tag);

    const aria = el.getAttribute('aria-label') || '';
    const placeholder = el.getAttribute('placeholder') || '';
    const title = el.getAttribute('title') || '';
    const rawText = (aria || el.innerText || el.textContent || title || '').replace(/\\s+/g, ' ').trim().slice(0, 90);

    let extra = '';
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      const val = String(el.value ?? '').slice(0, 60);
      if (type === 'checkbox' || type === 'radio') {
        extra += el.checked ? ' checked' : ' unchecked';
      } else if (val) {
        extra += ' value=' + JSON.stringify(val);
      }
      if (placeholder) extra += ' placeholder=' + JSON.stringify(placeholder.slice(0, 50));
    } else if (tag === 'a') {
      const href = el.getAttribute('href') || '';
      if (href && !href.startsWith('javascript:')) extra += ' -> ' + href.slice(0, 80);
    }
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') extra += ' (disabled)';
    const inView = r.bottom >= 0 && r.top <= window.innerHeight ? '' : ' [offscreen]';

    lines.push('[' + ref + '] ' + kind + (rawText ? ' ' + JSON.stringify(rawText) : '') + extra + inView);
  }

  const bodyText = (document.body?.innerText || '')
    .split('\\n')
    .map((l) => l.replace(/\\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\\n')
    .slice(0, 2600);

  return {
    url: location.href,
    title: document.title || '',
    viewport: { width: window.innerWidth, height: window.innerHeight },
    scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY), maxY: Math.max(0, document.documentElement.scrollHeight - window.innerHeight) },
    elementCount: seq,
    elementsText: lines.join('\\n'),
    textExcerpt: bodyText,
  };
})()`;

interface TrackedWebview {
  wc: WebContents;
  logs: ConsoleEntry[];
  createdAt: number;
  lastUsedAt: number;
  ownerKey: string | null;
}

function callerKeyOf(caller?: CallerSessionRef): string | null {
  return caller?.workerId && caller?.sessionId ? `${caller.workerId}/${caller.sessionId}` : null;
}

function normalizeUrl(raw: string): string {
  const t = raw.trim();
  if (!t) return 'about:blank';
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(t) || /^(about|data|blob|javascript|mailto|tel|file):/i.test(t)) {
    return t;
  }
  if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d+)?(\/|$)/i.test(t)) return `http://${t}`;
  return `https://${t}`;
}

export class DesktopBrowserBridge {
  private server: Server | null = null;
  private port = 0;
  private readonly token = randomBytes(24).toString('base64url');
  private readonly bridgeFile: string;
  private readonly webviews = new Map<number, TrackedWebview>();
  private activeWebviewId: number | null = null;
  private readonly pendingWaiters: Array<(wc: WebContents) => void> = [];

  constructor(
    private readonly opts: {
      nopearHomeDir?: string;
      requestOpenBrowserPane: (url: string, newTab?: boolean, caller?: CallerSessionRef) => void;
      ensureBrowserPane?: (req: EnsureBrowserPaneRequest) => Promise<EnsureBrowserPaneResponse | null>;
      requestSelectBrowserTabIndex?: (zeroBasedIndex: number) => void;
      onWebviewLog?: (wcId: number, entry: ConsoleEntry) => void;
    },
  ) {
    const home = opts.nopearHomeDir ?? join(homedir(), '.nopear');
    this.bridgeFile = join(home, 'desktop-browser.json');
  }

  registerWebview(wc: WebContents): void {
    const id = wc.id;
    const now = Date.now();
    const tracked: TrackedWebview = {
      wc,
      logs: [],
      createdAt: now,
      lastUsedAt: now,
      ownerKey: null,
    };
    this.webviews.set(id, tracked);
    this.activeWebviewId = id;
    try {
      // Allow hidden background 3D/WebGL tabs to throttle `requestAnimationFrame` when idle;
      // `act()` / `captureActiveWebviewPng()` temporarily unthrottles during Agent automation!
      wc.setBackgroundThrottling?.(true);
    } catch {
      // Ignore on mock WebContents in unit tests
    }

    const pushLog = (level: ConsoleEntry['level'], message: string, source?: string, line?: number) => {
      const entry: ConsoleEntry = {
        level,
        message: String(message ?? '').slice(0, 1000),
        ...(source ? { source } : {}),
        ...(line ? { line } : {}),
        ts: new Date().toISOString(),
      };
      tracked.logs.push(entry);
      if (tracked.logs.length > 160) tracked.logs.splice(0, tracked.logs.length - 160);
      this.opts.onWebviewLog?.(id, entry);
    };

    wc.on('console-message', (ev) => {
      const lvl: ConsoleEntry['level'] =
        ev.level === 'error' ? 'error' : ev.level === 'warning' ? 'warn' : ev.level === 'info' ? 'info' : 'log';
      pushLog(lvl, ev.message, ev.sourceId, ev.lineNumber);
    });

    wc.on('did-fail-load', (_ev, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (errorCode === -3) return; // ERR_ABORTED on fast redirect
      if (isMainFrame) {
        pushLog('error', `[Navigation Failed ${errorCode}] ${errorDescription} (${validatedURL})`);
      }
    });

    wc.on('focus', () => {
      tracked.lastUsedAt = Date.now();
      this.activeWebviewId = id;
    });

    wc.once('destroyed', () => {
      this.webviews.delete(id);
      if (this.activeWebviewId === id) {
        const latest = [...this.webviews.values()].sort((a, b) => b.lastUsedAt - a.lastUsedAt)[0];
        this.activeWebviewId = latest ? latest.wc.id : null;
      }
    });

    // Resolve any pending `ensureWebview` waiter
    while (this.pendingWaiters.length > 0) {
      const w = this.pendingWaiters.shift();
      w?.(wc);
    }
  }

  async start(): Promise<void> {
    if (this.server) return;
    const srv = createServer((req, res) => {
      void this.handleHttp(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        srv.off('error', reject);
        resolve();
      });
    });
    const addr = srv.address();
    this.port = typeof addr === 'object' && addr ? addr.port : 0;
    this.server = srv;

    try {
      mkdirSync(dirname(this.bridgeFile), { recursive: true, mode: 0o700 });
      writeFileSync(
        this.bridgeFile,
        JSON.stringify({ port: this.port, token: this.token, pid: process.pid }, null, 2),
        { mode: 0o600 },
      );
      chmodSync(this.bridgeFile, 0o600);
    } catch {
      // Non-fatal
    }
  }

  stop(): void {
    try {
      rmSync(this.bridgeFile, { force: true });
    } catch {
      // Ignore
    }
    if (this.server) {
      this.server.close();
      this.server = null;
    }
  }

  /** Temporarily unthrottle all alive webviews during an Agent action or screenshot so hidden tabs render immediately. */
  private setAllWebviewsThrottled(throttled: boolean): void {
    for (const t of this.webviews.values()) {
      if (t.wc.isDestroyed()) continue;
      try {
        t.wc.setBackgroundThrottling?.(throttled);
      } catch {
        // Ignore on mock WebContents
      }
    }
  }

  /** Capture a PNG screenshot of a specific webview (or the active one) for the UI toolbar's 1-click "Send to Chat" button! */
  async captureActiveWebviewPng(webContentsId?: number): Promise<{ dataUrl: string; title: string; url: string } | null> {
    const tracked = this.pickTracked(webContentsId);
    if (!tracked || tracked.wc.isDestroyed()) return null;
    try {
      tracked.wc.setBackgroundThrottling?.(false);
    } catch {
      // Ignore
    }
    try {
      const img = await tracked.wc.capturePage();
      const size = img.getSize();
      const resized = size.width > 1440 ? img.resize({ width: 1440 }) : img;
      return {
        dataUrl: `data:image/png;base64,${resized.toPNG().toString('base64')}`,
        title: tracked.wc.getTitle() || '',
        url: tracked.wc.getURL() || '',
      };
    } finally {
      try {
        tracked.wc.setBackgroundThrottling?.(true);
      } catch {
        // Ignore
      }
    }
  }

  getLogsForWebview(webContentsId?: number): ConsoleEntry[] {
    const tracked = this.pickTracked(webContentsId);
    return tracked ? [...tracked.logs] : [];
  }

  private orderedAlive(caller?: CallerSessionRef): TrackedWebview[] {
    const key = callerKeyOf(caller);
    const all = [...this.webviews.values()]
      .filter((t) => !t.wc.isDestroyed())
      .sort((a, b) => a.createdAt - b.createdAt || a.wc.id - b.wc.id);
    if (!key) return all;
    const owned = all.filter((t) => t.ownerKey === key);
    return owned.length > 0 ? owned : all;
  }

  private resolveByTabId(tabId: number, caller?: CallerSessionRef): { tracked: TrackedWebview; index: number } | null {
    const allOrdered = this.orderedAlive();
    const exactIdx = allOrdered.findIndex((t) => t.wc.id === tabId);
    if (exactIdx >= 0) return { tracked: allOrdered[exactIdx]!, index: exactIdx };
    const scoped = this.orderedAlive(caller);
    if (Number.isInteger(tabId) && tabId >= 1 && tabId <= scoped.length) {
      const picked = scoped[tabId - 1]!;
      const globalIdx = allOrdered.findIndex((t) => t.wc.id === picked.wc.id);
      return { tracked: picked, index: globalIdx >= 0 ? globalIdx : tabId - 1 };
    }
    return null;
  }

  private pickTracked(explicitId?: number, caller?: CallerSessionRef): TrackedWebview | null {
    if (typeof explicitId === 'number') {
      const hit = this.resolveByTabId(explicitId, caller);
      if (hit) return hit.tracked;
    }
    const key = callerKeyOf(caller);
    if (key) {
      const owned = [...this.webviews.values()]
        .filter((t) => !t.wc.isDestroyed() && t.ownerKey === key)
        .sort((a, b) => b.lastUsedAt - a.lastUsedAt);
      return owned[0] ?? null;
    }
    if (this.activeWebviewId && this.webviews.has(this.activeWebviewId)) {
      const t = this.webviews.get(this.activeWebviewId)!;
      if (!t.wc.isDestroyed()) return t;
    }
    const alive = [...this.webviews.values()]
      .filter((t) => !t.wc.isDestroyed())
      .sort((a, b) => b.lastUsedAt - a.lastUsedAt);
    return alive[0] ?? null;
  }

  /**
   * Ensure a `<webview>` exists immediately to the RIGHT of `caller`'s own split pane!
   * When `opts.ensureBrowserPane` is wired, queries the workbench split tree first so:
   * - Each chat pane opens/reuses ONLY the auxiliary browser pane directly on its right (never hijacking another pane!).
   * - If the user already manually opened a browser tab on the right of `caller`'s pane, binds & reuses its `existingWcId`!
   */
  private async ensureWebview(
    initialUrl = 'about:blank',
    forceNew = false,
    caller?: CallerSessionRef,
    explicitTabId?: number,
  ): Promise<TrackedWebview> {
    const cleanUrl = normalizeUrl(initialUrl);
    const key = callerKeyOf(caller);

    if (!this.opts.ensureBrowserPane) {
      if (!forceNew) {
        const existing = this.pickTracked(explicitTabId, caller);
        if (existing) return existing;
      }
      let cancelWait = () => {};
      const waitPromise = new Promise<WebContents>((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = this.pendingWaiters.indexOf(onReady);
          if (idx >= 0) this.pendingWaiters.splice(idx, 1);
          reject(new Error('Timed out waiting for built-in browser pane to mount'));
        }, 8000);
        const onReady = (wc: WebContents) => {
          clearTimeout(timer);
          resolve(wc);
        };
        cancelWait = () => {
          clearTimeout(timer);
          const idx = this.pendingWaiters.indexOf(onReady);
          if (idx >= 0) this.pendingWaiters.splice(idx, 1);
        };
        this.pendingWaiters.push(onReady);
      });
      try {
        this.opts.requestOpenBrowserPane(cleanUrl, forceNew, caller);
        const wc = await waitPromise;
        await this.waitForLoad(wc, 8000);
        const tracked = this.webviews.get(wc.id)!;
        if (key) tracked.ownerKey = key;
        return tracked;
      } catch (e) {
        cancelWait();
        throw e;
      }
    }

    // Register mount waiter BEFORE asking renderer to ensure/open the right-hand pane so fast mounts never race!
    let cancelWait = () => {};
    const waitPromise = new Promise<WebContents>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.pendingWaiters.indexOf(onReady);
        if (idx >= 0) this.pendingWaiters.splice(idx, 1);
        reject(new Error('Timed out waiting for built-in browser pane to mount'));
      }, 8000);
      const onReady = (wc: WebContents) => {
        clearTimeout(timer);
        resolve(wc);
      };
      cancelWait = () => {
        clearTimeout(timer);
        const idx = this.pendingWaiters.indexOf(onReady);
        if (idx >= 0) this.pendingWaiters.splice(idx, 1);
      };
      this.pendingWaiters.push(onReady);
    });

    try {
      const ensured = await this.opts.ensureBrowserPane({
        url: cleanUrl,
        newTab: forceNew,
        caller,
        selectTabId: explicitTabId,
      });
      if (!forceNew && typeof ensured?.existingWcId === 'number') {
        const existing = this.webviews.get(ensured.existingWcId);
        if (existing && !existing.wc.isDestroyed()) {
          cancelWait();
          if (key) existing.ownerKey = key;
          existing.lastUsedAt = Date.now();
          this.activeWebviewId = existing.wc.id;
          return existing;
        }
      }
      const wc = await waitPromise;
      await this.waitForLoad(wc, 8000);
      const tracked = this.webviews.get(wc.id)!;
      if (key) tracked.ownerKey = key;
      return tracked;
    } catch (e) {
      cancelWait();
      throw e;
    }
  }

  private waitForLoad(wc: WebContents, timeoutMs = 10_000): Promise<void> {
    if (wc.isDestroyed() || !wc.isLoadingMainFrame()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        wc.removeListener('did-finish-load', done);
        wc.removeListener('did-fail-load', done);
        wc.removeListener('did-stop-loading', done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      wc.once('did-finish-load', done);
      wc.once('did-fail-load', done);
      wc.once('did-stop-loading', done);
    });
  }

  private authorized(req: IncomingMessage): boolean {
    const hdr = req.headers.authorization ?? '';
    const expected = `Bearer ${this.token}`;
    const a = Buffer.from(hdr);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const send = (code: number, body: unknown) => {
      const json = JSON.stringify(body);
      res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(json) });
      res.end(json);
    };

    if (!this.authorized(req)) {
      send(401, { ok: false, error: 'unauthorized' });
      return;
    }

    if (req.method === 'GET' && req.url === '/health') {
      send(200, { ok: true, mode: 'desktop-live', tabs: this.webviews.size });
      return;
    }

    if (req.method !== 'POST' || req.url !== '/act') {
      send(404, { ok: false, error: 'not found' });
      return;
    }

    let raw = '';
    for await (const chunk of req) {
      raw += chunk.toString('utf8');
      if (raw.length > 2 * 1024 * 1024) {
        send(413, { ok: false, error: 'payload too large' });
        return;
      }
    }

    let body: BrowserBridgeAction;
    try {
      body = JSON.parse(raw) as BrowserBridgeAction;
    } catch {
      send(400, { ok: false, error: 'invalid json' });
      return;
    }

    const outcome = await this.act(body);
    send(200, outcome);
  }

  /** Execute a `BrowserBridgeAction` directly (called both from loopback HTTP `/act` and remote worker E2EE IPC). */
  async act(body: BrowserBridgeAction): Promise<Record<string, unknown>> {
    this.setAllWebviewsThrottled(false);
    try {
      const result = await this.executeAction(body);
      return { ok: true, mode: 'desktop-live', ...result };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      setTimeout(() => this.setAllWebviewsThrottled(true), 500).unref?.();
    }
  }

  private async takeSnapshot(tracked: TrackedWebview) {
    const snap = await tracked.wc.executeJavaScript(DOM_SNAPSHOT_JS, true);
    const recentErrors = tracked.logs.filter((l) => l.level === 'error').slice(-10);
    return { ...snap, tabId: tracked.wc.id, consoleErrors: recentErrors };
  }

  private resolveTargetExpr(body: BrowserBridgeAction): string {
    if (body.ref) {
      const cleanRef = String(body.ref).replace(/^\[|\]$/g, '').trim();
      return `document.querySelector('[data-nopear-ref=' + ${JSON.stringify(JSON.stringify(cleanRef))} + ']')`;
    }
    if (body.selector) {
      return `document.querySelector(${JSON.stringify(body.selector)})`;
    }
    return 'null';
  }

  private async executeAction(body: BrowserBridgeAction): Promise<Record<string, unknown>> {
    switch (body.action) {
      case 'tabs': {
        const list = this.orderedAlive(body._caller).map((t, idx) => ({
          tabId: idx + 1,
          wcId: t.wc.id,
          url: t.wc.getURL(),
          title: t.wc.getTitle(),
          active: t.wc.id === this.activeWebviewId,
        }));
        return { tabs: list };
      }

      case 'select_tab': {
        const hit = typeof body.tabId === 'number' ? this.resolveByTabId(body.tabId, body._caller) : null;
        if (!hit) {
          throw new Error(`Browser tab ${String(body.tabId)} not found`);
        }
        this.activeWebviewId = hit.tracked.wc.id;
        hit.tracked.lastUsedAt = Date.now();
        if (this.opts.ensureBrowserPane && body._caller) {
          await this.opts.ensureBrowserPane({
            url: hit.tracked.wc.getURL() || 'about:blank',
            caller: body._caller,
            selectTabId: hit.tracked.wc.id,
          });
        } else {
          this.opts.requestSelectBrowserTabIndex?.(hit.index);
        }
        return { snapshot: await this.takeSnapshot(hit.tracked) };
      }

      case 'navigate': {
        if (!body.url) throw new Error('url is required for navigate');
        const targetUrl = normalizeUrl(body.url);
        const tracked = await this.ensureWebview(
          targetUrl,
          Boolean(body.newTab),
          body._caller,
          body.tabId,
        );
        tracked.lastUsedAt = Date.now();
        this.activeWebviewId = tracked.wc.id;
        if (tracked.wc.getURL() !== targetUrl) {
          await tracked.wc.loadURL(targetUrl).catch(() => {});
          await this.waitForLoad(tracked.wc, 10_000);
        }
        await new Promise((r) => setTimeout(r, 250));
        return { snapshot: await this.takeSnapshot(tracked) };
      }

      case 'back':
      case 'forward':
      case 'reload': {
        const tracked = this.pickTracked(body.tabId, body._caller);
        if (!tracked) throw new Error('No open browser tab');
        if (body.action === 'back' && tracked.wc.navigationHistory.canGoBack()) tracked.wc.navigationHistory.goBack();
        else if (body.action === 'forward' && tracked.wc.navigationHistory.canGoForward()) tracked.wc.navigationHistory.goForward();
        else if (body.action === 'reload') tracked.wc.reload();
        await this.waitForLoad(tracked.wc, 8000);
        await new Promise((r) => setTimeout(r, 250));
        return { snapshot: await this.takeSnapshot(tracked) };
      }

      case 'snapshot': {
        const tracked =
          this.pickTracked(body.tabId, body._caller) ??
          (await this.ensureWebview('about:blank', false, body._caller, body.tabId));
        return { snapshot: await this.takeSnapshot(tracked) };
      }

      case 'click': {
        const tracked = this.pickTracked(body.tabId, body._caller);
        if (!tracked) throw new Error('No open browser tab; call navigate first');
        if (typeof body.x === 'number' && typeof body.y === 'number') {
          const x = Math.round(body.x);
          const y = Math.round(body.y);
          tracked.wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
          tracked.wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
        } else {
          const expr = this.resolveTargetExpr(body);
          const coords = (await tracked.wc.executeJavaScript(
            `(() => {
              const el = ${expr};
              if (!el) return null;
              el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
              const r = el.getBoundingClientRect();
              return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), tag: el.tagName };
            })()`,
            true,
          )) as { x: number; y: number } | null;
          if (!coords) throw new Error(`Element not found for ${body.ref ? `ref=${body.ref}` : `selector=${body.selector}`}`);
          tracked.wc.sendInputEvent({ type: 'mouseMove', x: coords.x, y: coords.y });
          tracked.wc.sendInputEvent({ type: 'mouseDown', x: coords.x, y: coords.y, button: 'left', clickCount: 1 });
          tracked.wc.sendInputEvent({ type: 'mouseUp', x: coords.x, y: coords.y, button: 'left', clickCount: 1 });
        }
        await new Promise((r) => setTimeout(r, 380));
        await this.waitForLoad(tracked.wc, 5000);
        return { snapshot: await this.takeSnapshot(tracked) };
      }

      case 'fill':
      case 'type': {
        const tracked = this.pickTracked(body.tabId, body._caller);
        if (!tracked) throw new Error('No open browser tab; call navigate first');
        const text = String(body.text ?? '');
        const shouldClear = body.action === 'fill' ? body.clear !== false : Boolean(body.clear);
        const expr = this.resolveTargetExpr(body);
        const ok = await tracked.wc.executeJavaScript(
          `(() => {
            const el = ${expr};
            if (!el) return false;
            el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
            el.focus();
            const text = ${JSON.stringify(text)};
            const shouldClear = ${JSON.stringify(shouldClear)};
            if (el.isContentEditable) {
              if (shouldClear) el.textContent = '';
              document.execCommand('insertText', false, text);
            } else if (el.tagName === 'SELECT') {
              el.value = text;
              el.dispatchEvent(new Event('change', { bubbles: true }));
            } else {
              const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
              const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
              const nextVal = shouldClear ? text : String(el.value ?? '') + text;
              if (setter) setter.call(el, nextVal);
              else el.value = nextVal;
              el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
            }
            return true;
          })()`,
          true,
        );
        if (!ok) throw new Error(`Input element not found for ${body.ref ? `ref=${body.ref}` : `selector=${body.selector}`}`);
        if (body.submit) {
          tracked.wc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
          tracked.wc.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
          await new Promise((r) => setTimeout(r, 350));
          await this.waitForLoad(tracked.wc, 5000);
        } else {
          await new Promise((r) => setTimeout(r, 150));
        }
        return { snapshot: await this.takeSnapshot(tracked) };
      }

      case 'press': {
        const tracked = this.pickTracked(body.tabId, body._caller);
        if (!tracked) throw new Error('No open browser tab');
        const key = String(body.key || 'Enter');
        tracked.wc.sendInputEvent({ type: 'keyDown', keyCode: key });
        if (key.length === 1) tracked.wc.sendInputEvent({ type: 'char', keyCode: key });
        tracked.wc.sendInputEvent({ type: 'keyUp', keyCode: key });
        await new Promise((r) => setTimeout(r, 250));
        return { snapshot: await this.takeSnapshot(tracked) };
      }

      case 'scroll': {
        const tracked = this.pickTracked(body.tabId, body._caller);
        if (!tracked) throw new Error('No open browser tab');
        const dir = body.direction ?? 'down';
        const amt = typeof body.amount === 'number' ? body.amount : 560;
        const expr = body.ref || body.selector ? this.resolveTargetExpr(body) : 'null';
        await tracked.wc.executeJavaScript(
          `(() => {
            const target = ${expr} || window;
            const dir = ${JSON.stringify(dir)};
            const amt = ${JSON.stringify(amt)};
            if (target === window) {
              if (dir === 'top') window.scrollTo({ top: 0, behavior: 'instant' });
              else if (dir === 'bottom') window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' });
              else window.scrollBy({ top: dir === 'up' ? -amt : amt, behavior: 'instant' });
            } else {
              if (dir === 'top') target.scrollTop = 0;
              else if (dir === 'bottom') target.scrollTop = target.scrollHeight;
              else target.scrollTop += dir === 'up' ? -amt : amt;
            }
          })()`,
          true,
        );
        await new Promise((r) => setTimeout(r, 180));
        return { snapshot: await this.takeSnapshot(tracked) };
      }

      case 'evaluate': {
        const tracked = this.pickTracked(body.tabId, body._caller);
        if (!tracked) throw new Error('No open browser tab');
        if (!body.script) throw new Error('script is required for evaluate');
        const val = await tracked.wc.executeJavaScript(
          `Promise.resolve().then(() => (${body.script}))`,
          true,
        );
        return { result: val ?? null };
      }

      case 'screenshot': {
        const tracked = this.pickTracked(body.tabId, body._caller);
        if (!tracked) throw new Error('No open browser tab; call navigate first');
        const img = await tracked.wc.capturePage();
        const size = img.getSize();
        const resized = size.width > 1440 ? img.resize({ width: 1440 }) : img;
        const finalSize = resized.getSize();
        return {
          pngBase64: resized.toPNG().toString('base64'),
          width: finalSize.width,
          height: finalSize.height,
          url: tracked.wc.getURL(),
          title: tracked.wc.getTitle(),
        };
      }

      case 'console': {
        const tracked = this.pickTracked(body.tabId, body._caller);
        if (!tracked) return { logs: [] };
        const logs = [...tracked.logs];
        if (body.clearConsole) tracked.logs.length = 0;
        return { logs };
      }

      default:
        throw new Error(`Unsupported browser action: ${String((body as { action?: unknown }).action)}`);
    }
  }
}
