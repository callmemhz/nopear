// Universal Browser Operation Tool (`browser`) for ALL NoPear Agent runtimes:
// - Built-in `NoPear (API)` Agent Loop & Subagents (registered natively in `SessionHost`)
// - External ACP CLI Agents (`Claude Code`, `Codex`, `Antigravity`, `Grok`) via `LocalMcpBridge`
//
// Dual-backend execution:
// 1) Live Desktop Split-Pane Mode (`desktop-live`): when NoPear.app is open on this Mac, connects to
//    `~/.nopear/desktop-browser.json` (`127.0.0.1` authenticated loopback) and drives the visible Built-in Browser
//    pane right next to the chat session (auto-splitting a browser pane open if needed!).
// 2) Headless Chromium CDP Mode (`headless-cdp`): when NoPear.app is not running (e.g. remote Linux server,
//    headless machine, or CI), automatically launches local Chrome/Chromium/Edge/Brave with `--headless=new`
//    and drives it over pure WebSocket Chrome DevTools Protocol (zero Playwright npm dependency!).

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineTool, type ToolContentPart, type ToolDefinition } from './types';

export type BrowserActionKind =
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

export interface BrowserToolParams {
  action: BrowserActionKind;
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
  screenshot?: boolean;
  clearConsole?: boolean;
}

interface SnapshotData {
  url: string;
  title: string;
  viewport?: { width: number; height: number };
  scroll?: { x: number; y: number; maxY: number };
  elementCount?: number;
  elementsText?: string;
  textExcerpt?: string;
  consoleErrors?: Array<{ level: string; message: string; source?: string; line?: number }>;
}

const DOM_SNAPSHOT_JS = `(() => {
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

  for (const old of document.querySelectorAll('[data-nopear-ref]')) {
    old.removeAttribute('data-nopear-ref');
  }

  const nodes = Array.from(document.querySelectorAll(INTERACTIVE_SEL)).filter(isVisible);
  const lines = [];
  let seq = 0;

  for (const el of nodes) {
    if (seq >= 120) break;
    const r = el.getBoundingClientRect();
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

function normalizeUrl(raw: string): string {
  const t = raw.trim();
  if (!t) return 'about:blank';
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(t) || /^(about|data|blob|javascript|mailto|tel|file):/i.test(t)) {
    return t;
  }
  if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d+)?(\/|$)/i.test(t)) return `http://${t}`;
  return `https://${t}`;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function formatSnapshotReport(mode: string, snap: SnapshotData): string {
  const out: string[] = [];
  out.push(`[Browser · ${mode}] ${snap.url}${snap.title ? ` — "${snap.title}"` : ''}`);
  if (snap.viewport && snap.scroll) {
    out.push(
      `Viewport: ${snap.viewport.width}×${snap.viewport.height} | Scroll: y=${snap.scroll.y}/${snap.scroll.maxY} | Interactive elements: ${snap.elementCount ?? 0}`,
    );
  }
  if (snap.consoleErrors && snap.consoleErrors.length > 0) {
    out.push(`\nRecent Page Errors (${snap.consoleErrors.length}):`);
    for (const err of snap.consoleErrors.slice(-6)) {
      out.push(`  - [${err.level}] ${err.message}`);
    }
  }
  if (snap.elementsText) {
    out.push(`\nInteractive Elements (pass ref like "e1" to click/fill):`);
    out.push(snap.elementsText);
  } else {
    out.push(`\nInteractive Elements: (none visible)`);
  }
  if (snap.textExcerpt) {
    out.push(`\nVisible Text Excerpt:\n${snap.textExcerpt}`);
  }
  return out.join('\n');
}

// ---------------- Backend 1: Live Desktop Electron Browser Bridge ----------------

interface DesktopBridgeInfo {
  port: number;
  token: string;
  pid: number;
}

function readDesktopBridgeInfo(nopearHome: string): DesktopBridgeInfo | null {
  const file = join(nopearHome, 'desktop-browser.json');
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<DesktopBridgeInfo>;
    if (
      typeof parsed.port === 'number' &&
      parsed.port > 0 &&
      typeof parsed.token === 'string' &&
      parsed.token &&
      typeof parsed.pid === 'number' &&
      isPidAlive(parsed.pid)
    ) {
      return { port: parsed.port, token: parsed.token, pid: parsed.pid };
    }
  } catch {
    // Ignore
  }
  return null;
}

async function callDesktopBridge(
  info: DesktopBridgeInfo,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, any> | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${info.port}/act`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${info.token}`,
      },
      body: JSON.stringify(payload),
      signal: signal ?? AbortSignal.timeout(20_000),
    });
    if (!res.ok) return null;
    return (await res.json()) as Record<string, any>;
  } catch {
    return null;
  }
}

// ---------------- Backend 2: Headless Chromium WebSocket CDP Fallback ----------------

export function findChromiumBinary(): string | null {
  const envBin = (process.env.NOPEAR_CHROME_BIN ?? process.env.NOPEAR_BROWSER_BIN)?.trim();
  if (envBin && existsSync(envBin)) return envBin;

  // Playwright cache (~/.cache/ms-playwright/chromium-*) on Linux & macOS
  const pwRoot = join(homedir(), '.cache', 'ms-playwright');
  if (existsSync(pwRoot)) {
    try {
      const dirs = readdirSync(pwRoot)
        .filter((d) => /^chromium-\d+/.test(d))
        .sort()
        .reverse();
      for (const d of dirs) {
        const pwCandidates = [
          join(pwRoot, d, 'chrome-linux64', 'chrome'),
          join(pwRoot, d, 'chrome-linux', 'chrome'),
          join(pwRoot, d, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
          join(pwRoot, d, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
        ];
        for (const c of pwCandidates) {
          if (existsSync(c)) return c;
        }
      }
    } catch {
      // Ignore unreadable cache
    }
  }

  const macCandidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
  ];
  for (const c of macCandidates) {
    if (existsSync(c)) return c;
  }

  for (const cmd of ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable', 'microsoft-edge']) {
    try {
      const out = execFileSync('which', [cmd], { encoding: 'utf8', timeout: 2000 }).trim();
      if (out && existsSync(out)) return out;
    } catch {
      continue;
    }
  }
  return null;
}

class CdpConnection {
  private ws: WebSocket;
  private seq = 0;
  private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private readonly eventListeners = new Map<string, Set<(params: any) => void>>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as { id?: number; method?: string; params?: any; result?: any; error?: { message?: string } };
        if (typeof msg.id === 'number') {
          const waiter = this.pending.get(msg.id);
          if (!waiter) return;
          this.pending.delete(msg.id);
          if (msg.error) waiter.reject(new Error(msg.error.message || 'CDP error'));
          else waiter.resolve(msg.result);
        } else if (msg.method) {
          const subs = this.eventListeners.get(msg.method);
          if (subs) for (const fn of subs) fn(msg.params);
        }
      } catch {
        // Ignore malformed frame
      }
    });
    ws.addEventListener('close', () => {
      for (const [, w] of this.pending) w.reject(new Error('CDP WebSocket closed'));
      this.pending.clear();
    });
  }

  static async connect(wsUrl: string): Promise<CdpConnection> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket connect timeout')), 8000);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('CDP WebSocket connect error'));
      }, { once: true });
    });
    return new CdpConnection(ws);
  }

  get isOpen(): boolean {
    return this.ws.readyState === WebSocket.OPEN;
  }

  on(method: string, cb: (params: any) => void): () => void {
    let set = this.eventListeners.get(method);
    if (!set) {
      set = new Set();
      this.eventListeners.set(method, set);
    }
    set.add(cb);
    return () => set!.delete(cb);
  }

  send<T = any>(method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<T> {
    if (!this.isOpen) return Promise.reject(new Error('CDP connection is not open'));
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // Ignore
    }
  }
}

class HeadlessBrowserManager {
  private proc: ChildProcess | null = null;
  private profileDir: string | null = null;
  private externalBrowser = false;
  private debugPort = 0;
  private activeTargetId: string | null = null;
  private cdp: CdpConnection | null = null;
  private logs: Array<{ level: string; message: string; ts: string }> = [];
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private starting: Promise<CdpConnection> | null = null;

  private touchIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.dispose(), 5 * 60 * 1000);
    this.idleTimer.unref?.();
  }

  async ensurePage(ensureSharedCdpPort?: () => Promise<number>): Promise<CdpConnection> {
    this.touchIdle();
    if (this.cdp && this.cdp.isOpen && (this.externalBrowser || (this.proc && !this.proc.killed))) {
      return this.cdp;
    }
    if (this.starting) return this.starting;
    this.starting = this.boot(ensureSharedCdpPort).finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async attachToTarget(pageWs: string, targetId?: string): Promise<CdpConnection> {
    if (this.cdp) {
      this.cdp.close();
      this.cdp = null;
    }
    const conn = await CdpConnection.connect(pageWs);
    this.cdp = conn;
    this.activeTargetId = targetId ?? null;
    this.logs = [];

    await conn.send('Page.enable');
    await conn.send('Runtime.enable');
    await conn
      .send('Emulation.setDeviceMetricsOverride', {
        width: 1280,
        height: 820,
        deviceScaleFactor: 1,
        mobile: false,
      })
      .catch(() => {});

    conn.on('Runtime.consoleAPICalled', (p) => {
      const level = p?.type === 'error' ? 'error' : p?.type === 'warning' ? 'warn' : 'log';
      const text = Array.isArray(p?.args)
        ? p.args.map((a: any) => a?.value ?? a?.description ?? '').join(' ')
        : '';
      this.logs.push({ level, message: text.slice(0, 800), ts: new Date().toISOString() });
      if (this.logs.length > 150) this.logs.splice(0, this.logs.length - 150);
    });

    conn.on('Runtime.exceptionThrown', (p) => {
      const msg = p?.exceptionDetails?.exception?.description || p?.exceptionDetails?.text || 'Uncaught exception';
      this.logs.push({ level: 'error', message: String(msg).slice(0, 800), ts: new Date().toISOString() });
      if (this.logs.length > 150) this.logs.splice(0, this.logs.length - 150);
    });

    this.touchIdle();
    return conn;
  }

  private async listPageTargets(): Promise<Array<{ id: string; title?: string; url?: string; webSocketDebuggerUrl?: string }>> {
    const targetsRes = await fetch(`http://127.0.0.1:${this.debugPort}/json/list`, {
      signal: AbortSignal.timeout(5000),
    });
    const targets = (await targetsRes.json()) as Array<{
      id?: string;
      type?: string;
      title?: string;
      url?: string;
      webSocketDebuggerUrl?: string;
    }>;
    return targets
      .filter((t) => t.type === 'page' && t.id && t.webSocketDebuggerUrl)
      .map((t) => ({
        id: t.id!,
        title: t.title,
        url: t.url,
        webSocketDebuggerUrl: t.webSocketDebuggerUrl,
      }));
  }

  private async boot(ensureSharedCdpPort?: () => Promise<number>): Promise<CdpConnection> {
    this.dispose();

    if (ensureSharedCdpPort) {
      this.debugPort = await ensureSharedCdpPort();
      this.externalBrowser = true;
    } else {
      this.externalBrowser = false;
      const bin = findChromiumBinary();
      if (!bin) {
        throw new Error('未找到可用的浏览器内核（请打开 NoPear 桌面客户端使用内置浏览器，或安装 Chrome / Chromium）');
      }

      const dir = mkdtempSync(join(tmpdir(), 'nopear-cdp-'));
      this.profileDir = dir;

      const child = spawn(
        bin,
        [
          '--headless=new',
          '--disable-gpu',
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-background-networking',
          '--disable-dev-shm-usage',
          '--disable-sync',
          '--window-size=1280,820',
          ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
          '--remote-debugging-port=0',
          `--user-data-dir=${dir}`,
          'about:blank',
        ],
        { stdio: ['ignore', 'ignore', 'pipe'] },
      );
      this.proc = child;

      await new Promise<string>((resolve, reject) => {
        let stderrBuf = '';
        const timer = setTimeout(() => reject(new Error('Headless Chromium startup timed out')), 12_000);
        child.stderr?.on('data', (chunk: Buffer) => {
          stderrBuf += chunk.toString('utf8');
          const m = /DevTools listening on (ws:\/\/127\.0\.0\.1:(\d+)\/\S+)/.exec(stderrBuf);
          if (m) {
            clearTimeout(timer);
            this.debugPort = Number(m[2]);
            resolve(m[1]!);
          }
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`Headless Chromium exited early (code ${String(code)}): ${stderrBuf.slice(-300)}`));
        });
      });
    }

    const pages = await this.listPageTargets();
    let target = (this.activeTargetId && pages.find((p) => p.id === this.activeTargetId)) || pages[0];
    if (!target) {
      const created = await fetch(`http://127.0.0.1:${this.debugPort}/json/new?about:blank`, {
        method: 'PUT',
        signal: AbortSignal.timeout(5000),
      });
      const createdJson = (await created.json()) as { id?: string; webSocketDebuggerUrl?: string };
      if (createdJson.webSocketDebuggerUrl) {
        target = {
          id: createdJson.id ?? 'default',
          webSocketDebuggerUrl: createdJson.webSocketDebuggerUrl,
        };
      }
    }
    if (!target?.webSocketDebuggerUrl) throw new Error('Failed to attach to Chromium page target');
    return this.attachToTarget(target.webSocketDebuggerUrl, target.id);
  }

  private async evalJs<T = any>(conn: CdpConnection, expression: string): Promise<T> {
    const res = await conn.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res?.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'JS evaluation failed';
      throw new Error(desc);
    }
    return res?.result?.value as T;
  }

  private async takeSnapshot(conn: CdpConnection): Promise<SnapshotData> {
    const snap = await this.evalJs<SnapshotData>(conn, DOM_SNAPSHOT_JS);
    const consoleErrors = this.logs.filter((l) => l.level === 'error').slice(-10);
    return { ...snap, consoleErrors };
  }

  private targetExpr(params: BrowserToolParams): string {
    if (params.ref) {
      const cleanRef = String(params.ref).replace(/^\[|\]$/g, '').trim();
      return `document.querySelector('[data-nopear-ref=' + ${JSON.stringify(JSON.stringify(cleanRef))} + ']')`;
    }
    if (params.selector) {
      return `document.querySelector(${JSON.stringify(params.selector)})`;
    }
    return 'null';
  }

  async act(
    params: BrowserToolParams,
    ensureSharedCdpPort?: () => Promise<number>,
  ): Promise<{
    snapshot?: SnapshotData;
    pngBase64?: string;
    logs?: Array<{ level: string; message: string; ts: string }>;
    result?: unknown;
    tabs?: unknown[];
  }> {
    if (params.action === 'close') {
      this.dispose();
      return { result: 'closed' };
    }

    let conn = await this.ensurePage(ensureSharedCdpPort);

    if (params.action === 'navigate' && params.newTab) {
      if (!params.url) throw new Error('url is required for navigate');
      const targetUrl = normalizeUrl(params.url);
      const created = await fetch(
        `http://127.0.0.1:${this.debugPort}/json/new?${encodeURIComponent(targetUrl)}`,
        { method: 'PUT', signal: AbortSignal.timeout(5000) },
      );
      const createdJson = (await created.json()) as { id?: string; webSocketDebuggerUrl?: string };
      if (createdJson.webSocketDebuggerUrl) {
        conn = await this.attachToTarget(createdJson.webSocketDebuggerUrl, createdJson.id);
        await new Promise((r) => setTimeout(r, 600));
        return { snapshot: await this.takeSnapshot(conn) };
      }
    }

    switch (params.action) {
      case 'navigate': {
        if (!params.url) throw new Error('url is required for navigate');
        const targetUrl = normalizeUrl(params.url);
        const loaded = new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            off();
            resolve();
          }, 8000);
          const off = conn.on('Page.loadEventFired', () => {
            clearTimeout(timer);
            off();
            resolve();
          });
        });
        await conn.send('Page.navigate', { url: targetUrl });
        await loaded;
        await new Promise((r) => setTimeout(r, 250));
        return { snapshot: await this.takeSnapshot(conn) };
      }

      case 'reload': {
        await conn.send('Page.reload', {});
        await new Promise((r) => setTimeout(r, 400));
        return { snapshot: await this.takeSnapshot(conn) };
      }

      case 'back':
      case 'forward': {
        await this.evalJs(conn, params.action === 'back' ? 'history.back()' : 'history.forward()');
        await new Promise((r) => setTimeout(r, 400));
        return { snapshot: await this.takeSnapshot(conn) };
      }

      case 'snapshot': {
        return { snapshot: await this.takeSnapshot(conn) };
      }

      case 'click': {
        let x = params.x;
        let y = params.y;
        if (typeof x !== 'number' || typeof y !== 'number') {
          const expr = this.targetExpr(params);
          const coords = await this.evalJs<{ x: number; y: number } | null>(
            conn,
            `(() => {
              const el = ${expr};
              if (!el) return null;
              el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
              const r = el.getBoundingClientRect();
              return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
            })()`,
          );
          if (!coords) throw new Error(`Element not found for ${params.ref ? `ref=${params.ref}` : `selector=${params.selector}`}`);
          x = coords.x;
          y = coords.y;
        }
        await conn.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
        await conn.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
        await conn.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
        await new Promise((r) => setTimeout(r, 350));
        return { snapshot: await this.takeSnapshot(conn) };
      }

      case 'fill':
      case 'type': {
        const text = String(params.text ?? '');
        const shouldClear = params.action === 'fill' ? params.clear !== false : Boolean(params.clear);
        const expr = this.targetExpr(params);
        const ok = await this.evalJs<boolean>(
          conn,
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
        );
        if (!ok) throw new Error(`Input element not found for ${params.ref ? `ref=${params.ref}` : `selector=${params.selector}`}`);
        if (params.submit) {
          await conn.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
          await conn.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
          await new Promise((r) => setTimeout(r, 350));
        } else {
          await new Promise((r) => setTimeout(r, 150));
        }
        return { snapshot: await this.takeSnapshot(conn) };
      }

      case 'press': {
        const key = String(params.key || 'Enter');
        await conn.send('Input.dispatchKeyEvent', {
          type: 'keyDown',
          key,
          ...(key.length === 1 ? { text: key } : {}),
        });
        await conn.send('Input.dispatchKeyEvent', { type: 'keyUp', key });
        await new Promise((r) => setTimeout(r, 200));
        return { snapshot: await this.takeSnapshot(conn) };
      }

      case 'scroll': {
        const dir = params.direction ?? 'down';
        const amt = typeof params.amount === 'number' ? params.amount : 560;
        const expr = params.ref || params.selector ? this.targetExpr(params) : 'null';
        await this.evalJs(
          conn,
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
        );
        await new Promise((r) => setTimeout(r, 150));
        return { snapshot: await this.takeSnapshot(conn) };
      }

      case 'evaluate': {
        if (!params.script) throw new Error('script is required for evaluate');
        const val = await this.evalJs(conn, params.script);
        return { result: val ?? null };
      }

      case 'screenshot': {
        const shot = await conn.send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
        const snap = await this.takeSnapshot(conn);
        return { pngBase64: shot.data, snapshot: snap };
      }

      case 'console': {
        const logs = [...this.logs];
        if (params.clearConsole) this.logs = [];
        return { logs };
      }

      case 'tabs': {
        const pages = await this.listPageTargets();
        if (pages.length === 0) {
          const snap = await this.takeSnapshot(conn);
          return { tabs: [{ tabId: 1, url: snap.url, title: snap.title, active: true }] };
        }
        return {
          tabs: pages.map((p, idx) => ({
            tabId: idx + 1,
            targetId: p.id,
            url: p.url ?? '',
            title: p.title ?? '',
            active: p.id === this.activeTargetId || (!this.activeTargetId && idx === 0),
          })),
        };
      }

      case 'select_tab': {
        const pages = await this.listPageTargets();
        const idx = typeof params.tabId === 'number' ? params.tabId - 1 : -1;
        const chosen = pages[idx];
        if (!chosen?.webSocketDebuggerUrl) {
          throw new Error(`Tab ${String(params.tabId)} not found (total tabs: ${pages.length})`);
        }
        const nextConn = await this.attachToTarget(chosen.webSocketDebuggerUrl, chosen.id);
        return { snapshot: await this.takeSnapshot(nextConn) };
      }

      default:
        throw new Error(`Unsupported browser action: ${String(params.action)}`);
    }
  }

  dispose(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.cdp) {
      this.cdp.close();
      this.cdp = null;
    }
    this.externalBrowser = false;
    if (this.proc && !this.proc.killed) {
      try {
        this.proc.kill('SIGTERM');
      } catch {
        // Ignore
      }
      this.proc = null;
    }
    if (this.profileDir) {
      try {
        rmSync(this.profileDir, { recursive: true, force: true });
      } catch {
        // Ignore
      }
      this.profileDir = null;
    }
  }
}

const sharedHeadless = new HeadlessBrowserManager();

export function disposeSharedHeadlessBrowser(): void {
  sharedHeadless.dispose();
}

export const BROWSER_TOOL_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: [
        'navigate',
        'snapshot',
        'click',
        'fill',
        'type',
        'press',
        'scroll',
        'evaluate',
        'screenshot',
        'console',
        'tabs',
        'select_tab',
        'back',
        'forward',
        'reload',
        'close',
      ],
      description:
        'Browser action: navigate (open URL), snapshot (read interactive [e1] element refs & text), click (by ref/selector/x,y), fill (replace input text by ref/selector), type (append text), press (keyboard key like Enter/Escape), scroll (up/down/top/bottom), evaluate (run JS expression), screenshot (capture live PNG), console (read console logs/errors), tabs/select_tab, back/forward/reload, close.',
    },
    url: { type: 'string', description: 'URL to open when action="navigate" (e.g. "http://localhost:5173").' },
    ref: { type: 'string', description: 'Interactive element reference from snapshot (e.g. "e1", "e3") for click/fill/type/scroll.' },
    selector: { type: 'string', description: 'CSS selector fallback when ref is not used (e.g. "#login-btn", "input[name=email]").' },
    text: { type: 'string', description: 'Text to input for action="fill" or action="type".' },
    submit: { type: 'boolean', description: 'Press Enter automatically after fill/type.' },
    clear: { type: 'boolean', description: 'Clear input before typing (defaults to true for fill, false for type).' },
    key: { type: 'string', description: 'Key name for action="press" (e.g. "Enter", "Escape", "Tab", "ArrowDown").' },
    x: { type: 'number', description: 'Viewport X coordinate for coordinate click.' },
    y: { type: 'number', description: 'Viewport Y coordinate for coordinate click.' },
    direction: { type: 'string', enum: ['down', 'up', 'top', 'bottom'], description: 'Scroll direction (default "down").' },
    amount: { type: 'number', description: 'Scroll pixels (default 560).' },
    script: { type: 'string', description: 'JavaScript expression to evaluate in page context for action="evaluate".' },
    screenshot: { type: 'boolean', description: 'Also attach a PNG screenshot after completing this action.' },
    newTab: { type: 'boolean', description: 'Open in a new browser tab when action="navigate".' },
    tabId: { type: 'number', description: 'Target tabId from action="tabs".' },
    clearConsole: { type: 'boolean', description: 'Clear stored console logs after reading when action="console".' },
  },
};

export const BROWSER_TOOL_DESCRIPTION =
  'Operate the built-in NoPear Browser (or headless Chromium fallback) to navigate web pages and localhost dev servers, inspect interactive DOM elements ([e1], [e2]…), click, fill forms, press keys, scroll, run JS, read Console errors, and capture visual PNG screenshots. When NoPear desktop is open, actions drive the user\'s live split-pane browser tab directly.';

import type { ClientBrowserRelay } from '../../client-browser-relay';

function formatDesktopBridgeResponse(
  modeLabel: string,
  action: string,
  res: Record<string, any>,
): ToolContentPart[] {
  const content: ToolContentPart[] = [];
  if (action === 'screenshot' && typeof res.pngBase64 === 'string') {
    content.push({
      type: 'text',
      text: `[Browser · ${modeLabel}] Captured screenshot (${res.width ?? '?'}×${res.height ?? '?'}) of ${res.url ?? ''}${res.title ? ` — "${res.title}"` : ''}`,
    });
    content.push({ type: 'image', data: res.pngBase64, mimeType: 'image/png' });
    return content;
  }

  if (res.snapshot) {
    content.push({ type: 'text', text: formatSnapshotReport(modeLabel, res.snapshot as SnapshotData) });
  } else if (res.logs) {
    const lines = (res.logs as Array<{ level: string; message: string; source?: string; line?: number }>).map(
      (l) => `[${l.level.toUpperCase()}] ${l.message}${l.source ? ` (${l.source}:${l.line ?? 0})` : ''}`,
    );
    content.push({
      type: 'text',
      text: lines.length > 0 ? `Browser Console (${lines.length}):\n${lines.join('\n')}` : 'Browser Console: (empty)',
    });
  } else if (res.tabs) {
    content.push({ type: 'text', text: `Open Browser Tabs:\n${JSON.stringify(res.tabs, null, 2)}` });
  } else {
    content.push({ type: 'text', text: JSON.stringify(res.result ?? res, null, 2) });
  }
  return content;
}

export function createBrowserTool(opts?: {
  nopearHome?: string;
  ensureSharedCdpPort?: () => Promise<number>;
  clientBrowser?: ClientBrowserRelay;
  workerId?: string;
  sessionId?: string;
}): ToolDefinition {
  const nopearHome = opts?.nopearHome ?? join(homedir(), '.nopear');
  const ensureSharedCdpPort = opts?.ensureSharedCdpPort;
  const clientBrowser = opts?.clientBrowser;
  const caller =
    opts?.workerId && opts?.sessionId
      ? { workerId: opts.workerId, sessionId: opts.sessionId }
      : undefined;

  return defineTool({
    name: 'browser',
    label: 'Browser',
    description: BROWSER_TOOL_DESCRIPTION,
    parameters: BROWSER_TOOL_PARAMETERS,
    promptSnippet:
      'Use `browser` to open, test, and interact with web apps or `http://localhost:<port>` dev servers directly inside the user\'s client BrowserPane: `navigate` returns an interactive snapshot with `[e1]`, `[e2]` element refs; pass `ref: "e1"` to `click` or `fill`, use `console` to inspect JS errors, and `screenshot` to visually verify UI.',
    async execute(_toolCallId, rawParams, signal) {
      const params = (rawParams ?? {}) as unknown as BrowserToolParams;
      const action = params?.action;
      if (!action) {
        return {
          isError: true,
          content: [{ type: 'text', text: 'Missing required parameter: action' }],
        };
      }

      const bridgePayload: Record<string, unknown> = {
        ...(params as unknown as Record<string, unknown>),
        ...(caller ? { _caller: caller } : {}),
      };

      // 1) Fast path: Local Desktop Built-in Browser Split-Pane if NoPear.app is running on this machine!
      const desktopInfo = readDesktopBridgeInfo(nopearHome);
      if (desktopInfo && action !== 'close') {
        const res = await callDesktopBridge(desktopInfo, bridgePayload, signal);
        if (res) {
          if (!res.ok) {
            return {
              isError: true,
              content: [{ type: 'text', text: `Browser error: ${String(res.error ?? 'unknown error')}` }],
            };
          }
          const content = formatDesktopBridgeResponse('desktop-live', action, res);
          if (params.screenshot && action !== 'screenshot') {
            const shotRes = await callDesktopBridge(
              desktopInfo,
              { action: 'screenshot', tabId: params.tabId, ...(caller ? { _caller: caller } : {}) },
              signal,
            );
            if (shotRes?.ok && typeof shotRes.pngBase64 === 'string') {
              content.push({ type: 'image', data: shotRes.pngBase64, mimeType: 'image/png' });
            }
          }
          return { content };
        }
      }

      // 2) Client BrowserPane E2EE Relay: drive the user's connected NoPear.app BrowserPane directly (zero remote datacenter IP anti-fraud)!
      if (clientBrowser) {
        if (action === 'close') {
          return { content: [{ type: 'text', text: 'Client BrowserPane kept open under user control.' }] };
        }
        if (clientBrowser.hasOnlineClient()) {
          const res = await clientBrowser.act(bridgePayload, signal);
          if (!res.ok) {
            return {
              isError: true,
              content: [{ type: 'text', text: `Browser error: ${String(res.error ?? 'unknown error')}` }],
            };
          }
          const content = formatDesktopBridgeResponse('client-pane', action, res);
          if (params.screenshot && action !== 'screenshot') {
            const shotRes = await clientBrowser.act(
              { action: 'screenshot', tabId: params.tabId, ...(caller ? { _caller: caller } : {}) },
              signal,
            );
            if (shotRes?.ok && typeof shotRes.pngBase64 === 'string') {
              content.push({ type: 'image', data: shotRes.pngBase64, mimeType: 'image/png' });
            }
          }
          return { content };
        }

        if (process.env.NOPEAR_ALLOW_HEADLESS_BROWSER !== '1') {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: 'Browser error: 当前未检测到在线的 NoPear 桌面客户端浏览器面板（浏览器工具固定操纵你客户端右侧的 BrowserPane，不会在远程开发机无头打开网页以免触发账号异地风控）。请打开 Mac 客户端 NoPear.app 后重试。',
              },
            ],
          };
        }
      }

      // 2) Fallback: Shared Persistent Remote Browser (`BrowserManager` / Ports → 内置浏览器) or Headless Chromium CDP!
      const modeLabel = ensureSharedCdpPort ? 'shared-remote' : 'headless-cdp';
      try {
        const out = await sharedHeadless.act(params, ensureSharedCdpPort);
        const content: ToolContentPart[] = [];

        if (action === 'screenshot' && out.pngBase64) {
          content.push({
            type: 'text',
            text: out.snapshot
              ? formatSnapshotReport(modeLabel, out.snapshot)
              : `[Browser · ${modeLabel}] Captured screenshot`,
          });
          content.push({ type: 'image', data: out.pngBase64, mimeType: 'image/png' });
          return { content };
        }

        if (out.snapshot) {
          const takeoverHint =
            modeLabel === 'shared-remote' && action === 'navigate'
              ? '\n\n[Human Login Takeover Tip] If the user needs to log in, complete MFA/CAPTCHA, or view this live browser manually, include the clickable Markdown link `[👉 点击打开内置浏览器登录](#nopear-browser)` in your reply — clicking it opens this exact shared browser in NoPear\'s right-side panel.'
              : '';
          content.push({ type: 'text', text: `${formatSnapshotReport(modeLabel, out.snapshot)}${takeoverHint}` });
        } else if (out.logs) {
          const lines = out.logs.map((l) => `[${l.level.toUpperCase()}] ${l.message}`);
          content.push({
            type: 'text',
            text: lines.length > 0 ? `Browser Console (${lines.length}):\n${lines.join('\n')}` : 'Browser Console: (empty)',
          });
        } else if (out.tabs) {
          content.push({ type: 'text', text: `Open Browser Tabs:\n${JSON.stringify(out.tabs, null, 2)}` });
        } else {
          content.push({ type: 'text', text: JSON.stringify(out.result ?? null, null, 2) });
        }

        if (params.screenshot && action !== 'screenshot') {
          const shot = await sharedHeadless.act({ action: 'screenshot' }, ensureSharedCdpPort);
          if (shot.pngBase64) {
            content.push({ type: 'image', data: shot.pngBase64, mimeType: 'image/png' });
          }
        }

        return { content };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Browser error: ${err instanceof Error ? err.message : String(err)}` }],
        };
      }
    },
  });
}
