// Built-in remote browser manager:
// - Launches a persistent-profile headless Chromium on demand (with CDP) for both human remote control and Agent browser-use.
// - Discovers existing CDP ports on the machine (e.g. Playwright / Antigravity browsers) so users can inspect & take over.
// - Serves a lightweight local HTTP + WS screencast UI (proxied via NoPear's `p-<id>.nopear.dev` preview subdomain).
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import WebSocket, { WebSocketServer } from 'ws';
import type { BrowserStatus, BrowserTarget } from '@nopear/protocol';
import { renderBrowserHtml } from './browser-ui';
import { listListeningPorts } from './ports';

const DEFAULT_IDLE_MS = 30 * 60 * 1000;
const CDP_CALL_TIMEOUT_MS = 15_000;

interface CdpListEntry {
  id: string;
  type: string;
  title?: string;
  url?: string;
  webSocketDebuggerUrl?: string;
}

/** Locate an installed Chromium / Chrome binary (env override → Playwright cache → system paths). */
export function findChromiumBinary(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.NOPEAR_BROWSER_BIN && existsSync(env.NOPEAR_BROWSER_BIN)) return env.NOPEAR_BROWSER_BIN;

  // 1) Playwright cache (~/.cache/ms-playwright/chromium-*)
  const pwRoot = join(homedir(), '.cache', 'ms-playwright');
  if (existsSync(pwRoot)) {
    try {
      const dirs = readdirSync(pwRoot)
        .filter((d) => /^chromium-\d+/.test(d))
        .sort()
        .reverse();
      for (const d of dirs) {
        const candidates = [
          join(pwRoot, d, 'chrome-linux64', 'chrome'),
          join(pwRoot, d, 'chrome-linux', 'chrome'),
          join(pwRoot, d, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
          join(pwRoot, d, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
        ];
        for (const c of candidates) if (existsSync(c)) return c;
      }
    } catch { /* ignore unreadable cache */ }
  }

  // 2) Common system paths
  const sys = [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ];
  for (const c of sys) if (existsSync(c)) return c;
  return null;
}

/** Lightweight single-target Chrome DevTools Protocol WebSocket client. */
export class CdpSession {
  private nextId = 1;
  private pending = new Map<number, { resolve(v: Record<string, unknown>): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> }>();
  private listeners = new Map<string, Set<(params: Record<string, unknown>) => void>>();

  private constructor(private readonly ws: WebSocket) {
    ws.on('message', (raw) => {
      let msg: { id?: number; result?: Record<string, unknown>; error?: { message?: string }; method?: string; params?: Record<string, unknown> };
      try { msg = JSON.parse(String(raw)); } catch { return; }
      if (typeof msg.id === 'number') {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
        else p.resolve(msg.result ?? {});
      } else if (msg.method) {
        const set = this.listeners.get(msg.method);
        if (set) for (const fn of set) fn(msg.params ?? {});
      }
    });
    ws.on('close', () => {
      for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error('CDP connection closed')); }
      this.pending.clear();
    });
  }

  static connect(wsUrl: string): Promise<CdpSession> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl, { maxPayload: 32 * 1024 * 1024 });
      const timer = setTimeout(() => { ws.terminate(); reject(new Error('CDP connect timeout')); }, 8000);
      ws.once('open', () => { clearTimeout(timer); resolve(new CdpSession(ws)); });
      ws.once('error', (err) => { clearTimeout(timer); reject(err); });
    });
  }

  call(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('CDP socket not open'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`CDP timeout: ${method}`));
      }, CDP_CALL_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify(params ? { id, method, params } : { id, method }));
    });
  }

  on(event: string, fn: (params: Record<string, unknown>) => void): () => void {
    let set = this.listeners.get(event);
    if (!set) { set = new Set(); this.listeners.set(event, set); }
    set.add(fn);
    return () => { set!.delete(fn); };
  }

  onClose(fn: () => void): void {
    this.ws.once('close', fn);
  }

  close(): void {
    try { this.ws.close(); } catch { this.ws.terminate(); }
  }
}

async function fetchJson<T>(url: string, init?: RequestInit, timeoutMs = 1500): Promise<T | null> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: ac.signal });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const KEY_CODES: Record<string, number> = {
  Backspace: 8, Tab: 9, Enter: 13, Escape: 27, Space: 32, ' ': 32,
  ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Delete: 46,
};

export interface BrowserActionParams {
  action:
    | 'cdp_info' | 'tabs' | 'new_tab' | 'switch_tab' | 'close_tab'
    | 'navigate' | 'screenshot' | 'snapshot' | 'click' | 'type' | 'press' | 'scroll' | 'eval';
  url?: string;
  targetId?: string;
  selector?: string;
  x?: number;
  y?: number;
  text?: string;
  clear?: boolean;
  submit?: boolean;
  key?: string;
  deltaX?: number;
  deltaY?: number;
  expression?: string;
}

export class BrowserManager {
  private proc: ChildProcess | null = null;
  private cdpPort: number | null = null;
  private launching: Promise<number> | null = null;
  private uiServer: http.Server | null = null;
  private uiWss: WebSocketServer | null = null;
  private uiPort: number | null = null;
  private activeViewers = 0;
  private lastUsedAt = Date.now();
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private agentTargetId: string | null = null;
  private readonly idleMs: number;
  private readonly log: (msg: string) => void;

  constructor(private readonly opts: { home: string; idleMs?: number; log?: (msg: string) => void }) {
    this.idleMs = opts.idleMs ?? DEFAULT_IDLE_MS;
    this.log = opts.log ?? ((m) => console.warn(m));
  }

  get profileDir(): string {
    return join(this.opts.home, 'browser-profile');
  }

  get cdpInfoPath(): string {
    return join(this.opts.home, 'browser-cdp.json');
  }

  private touch(): void {
    this.lastUsedAt = Date.now();
  }

  private writeCdpInfo(): void {
    try {
      mkdirSync(this.opts.home, { recursive: true, mode: 0o700 });
      if (this.cdpPort) {
        writeFileSync(this.cdpInfoPath, JSON.stringify({
          cdpPort: this.cdpPort,
          cdpUrl: `http://127.0.0.1:${this.cdpPort}`,
          uiPort: this.uiPort,
          profileDir: this.profileDir,
          updatedAt: new Date().toISOString(),
        }, null, 2) + '\n', { mode: 0o600 });
      } else {
        rmSync(this.cdpInfoPath, { force: true });
      }
    } catch { /* best effort */ }
  }

  /** Ensure the local HTTP + WS screencast UI server is listening and return its port. */
  async ensureUiServer(): Promise<number> {
    if (this.uiServer && this.uiPort) return this.uiPort;
    const html = renderBrowserHtml();
    const wss = new WebSocketServer({ noServer: true });
    const server = http.createServer((req, res) => {
      void this.handleUiHttp(req, res, html).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: (err as Error)?.message ?? String(err) }));
        }
      });
    });
    server.on('upgrade', (req, socket, head) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (u.pathname !== '/ws') { socket.destroy(); return; }
      wss.handleUpgrade(req, socket, head, (ws) => {
        void this.handleViewerWs(ws, u).catch(() => { try { ws.close(); } catch { /* ignore */ } });
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    this.uiServer = server;
    this.uiWss = wss;
    this.uiPort = port;
    this.writeCdpInfo();
    return port;
  }

  /** Try adopting an already-running managed Chromium left alive across a worker restart (`browser-cdp.json` or `DevToolsActivePort`). */
  private async tryAdoptExistingBrowser(): Promise<number | null> {
    const candidatePorts = new Set<number>();
    try {
      if (existsSync(this.cdpInfoPath)) {
        const parsed = JSON.parse(readFileSync(this.cdpInfoPath, 'utf8')) as { cdpPort?: unknown };
        if (typeof parsed.cdpPort === 'number' && parsed.cdpPort > 0) {
          candidatePorts.add(parsed.cdpPort);
        }
      }
    } catch { /* ignore */ }
    try {
      const activePortFile = join(this.profileDir, 'DevToolsActivePort');
      if (existsSync(activePortFile)) {
        const firstLine = readFileSync(activePortFile, 'utf8').split('\n')[0]?.trim() ?? '';
        const p = Number(firstLine);
        if (Number.isInteger(p) && p > 0) candidatePorts.add(p);
      }
    } catch { /* ignore */ }

    for (const port of candidatePorts) {
      const ver = await fetchJson<{ webSocketDebuggerUrl?: string }>(
        `http://127.0.0.1:${port}/json/version`,
        undefined,
        900,
      );
      if (ver?.webSocketDebuggerUrl) {
        this.cdpPort = port;
        this.writeCdpInfo();
        return port;
      }
    }
    return null;
  }

  /** Remove stale `SingletonLock` / `DevToolsActivePort` (and terminate any wedged non-CDP orphan holding `profileDir`). */
  private cleanStaleProfileLocks(): void {
    const lockPath = join(this.profileDir, 'SingletonLock');
    try {
      let hasLock = false;
      try {
        lstatSync(lockPath);
        hasLock = true;
      } catch {
        hasLock = false;
      }
      if (hasLock) {
        try {
          const target = readlinkSync(lockPath); // e.g. "devbox-544523"
          const dash = target.lastIndexOf('-');
          const lockHost = dash > 0 ? target.slice(0, dash) : '';
          const lockPid = dash > 0 ? Number(target.slice(dash + 1)) : NaN;
          if (lockHost === hostname() && Number.isInteger(lockPid) && lockPid > 1 && lockPid !== process.pid) {
            try {
              process.kill(lockPid, 'SIGTERM');
            } catch {
              // Already dead
            }
          }
        } catch {
          // Non-symlink or unreadable
        }
      }
    } catch { /* ignore */ }

    for (const f of ['SingletonLock', 'SingletonSocket', 'SingletonCookie', 'DevToolsActivePort']) {
      try {
        rmSync(join(this.profileDir, f), { force: true });
      } catch { /* ignore */ }
    }
  }

  /** Ensure the managed persistent-profile Chromium is running and return its CDP port. */
  async ensureBrowser(): Promise<number> {
    this.touch();
    if (this.cdpPort && (!this.proc || !this.proc.killed)) {
      const ver = await fetchJson<{ webSocketDebuggerUrl?: string }>(`http://127.0.0.1:${this.cdpPort}/json/version`, undefined, 800);
      if (ver?.webSocketDebuggerUrl) return this.cdpPort;
      this.cdpPort = null;
    }
    const adopted = await this.tryAdoptExistingBrowser();
    if (adopted) return adopted;
    if (this.launching) return this.launching;
    this.launching = this.spawnBrowser().finally(() => { this.launching = null; });
    return this.launching;
  }

  private async spawnBrowser(): Promise<number> {
    const bin = findChromiumBinary();
    if (!bin) throw new Error('未找到 Chromium / Chrome，请安装 Playwright Chromium 或设置 NOPEAR_BROWSER_BIN');
    mkdirSync(this.profileDir, { recursive: true, mode: 0o700 });
    this.cleanStaleProfileLocks();
    const xdgConfig = join(this.profileDir, '.config');
    const xdgCache = join(this.profileDir, '.cache');
    mkdirSync(xdgConfig, { recursive: true, mode: 0o700 });
    mkdirSync(xdgCache, { recursive: true, mode: 0o700 });
    const args = [
      '--headless=new',
      '--remote-debugging-port=0',
      '--remote-debugging-address=127.0.0.1',
      `--user-data-dir=${this.profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--no-service-autorun',
      '--password-store=basic',
      '--use-mock-keychain',
      '--disable-background-networking',
      '--disable-crash-reporter',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-hang-monitor',
      '--disable-sync',
      '--window-size=1280,800',
      ...(process.platform === 'linux' ? ['--no-sandbox', '--no-zygote', '--disable-dbus'] : []),
      'about:blank',
    ];
    const child = spawn(bin, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: {
        ...process.env,
        XDG_CONFIG_HOME: xdgConfig,
        XDG_CACHE_HOME: xdgCache,
        ...(process.platform === 'linux' ? { DBUS_SESSION_BUS_ADDRESS: 'disabled:' } : {}),
      },
    });
    const activePortFile = join(this.profileDir, 'DevToolsActivePort');
    const cdpPort = await new Promise<number>((resolve, reject) => {
      let buf = '';
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(filePoll);
        fn();
      };
      const timer = setTimeout(() => {
        done(() => {
          child.kill('SIGKILL');
          reject(new Error('Chromium 启动超时'));
        });
      }, 30_000);
      const filePoll = setInterval(() => {
        try {
          if (!existsSync(activePortFile)) return;
          const firstLine = readFileSync(activePortFile, 'utf8').split('\n')[0]?.trim() ?? '';
          const p = Number(firstLine);
          if (Number.isInteger(p) && p > 0) {
            done(() => resolve(p));
          }
        } catch { /* ignore */ }
      }, 150);
      filePoll.unref?.();
      child.stderr?.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        const m = /DevTools listening on ws:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)\//.exec(buf);
        if (m) {
          done(() => resolve(Number(m[1])));
        }
      });
      child.once('error', (err) => done(() => reject(err)));
      child.once('exit', (code) => {
        done(() => reject(new Error(`Chromium 启动失败（exit ${code ?? '?'}）: ${buf.slice(-300)}`)));
      });
    });

    this.proc = child;
    this.cdpPort = cdpPort;
    this.touch();
    this.writeCdpInfo();
    child.once('exit', () => {
      if (this.proc === child) {
        this.proc = null;
        this.cdpPort = null;
        this.agentTargetId = null;
        this.writeCdpInfo();
      }
    });
    if (!this.idleTimer && this.idleMs > 0) {
      this.idleTimer = setInterval(() => {
        if (this.proc && this.activeViewers === 0 && Date.now() - this.lastUsedAt > this.idleMs) {
          this.log('[browser] idle timeout reached; stopping managed Chromium');
          this.stopBrowser();
        }
      }, 60_000);
      this.idleTimer.unref?.();
    }
    return cdpPort;
  }

  /** Ensure both the managed Chromium and its screencast UI server are running. */
  async ensure(): Promise<BrowserStatus> {
    await this.ensureBrowser();
    await this.ensureUiServer();
    return this.status();
  }

  stopBrowser(): void {
    const p = this.proc;
    this.proc = null;
    this.cdpPort = null;
    this.agentTargetId = null;
    this.writeCdpInfo();
    if (p && !p.killed) {
      try { p.kill('SIGTERM'); } catch { /* ignore */ }
    }
  }

  close(): void {
    if (this.idleTimer) { clearInterval(this.idleTimer); this.idleTimer = null; }
    this.stopBrowser();
    if (this.uiWss) {
      for (const c of this.uiWss.clients) c.terminate();
      this.uiWss.close();
      this.uiWss = null;
    }
    if (this.uiServer) {
      this.uiServer.close();
      this.uiServer = null;
      this.uiPort = null;
    }
  }

  private async listTargetsOnPort(port: number, managed: boolean): Promise<BrowserTarget[]> {
    const entries = await fetchJson<CdpListEntry[]>(`http://127.0.0.1:${port}/json/list`, undefined, 400);
    if (!Array.isArray(entries)) return [];
    return entries
      .filter((e) => e.type === 'page' && typeof e.id === 'string' && typeof e.webSocketDebuggerUrl === 'string')
      .map((e) => ({
        cdpPort: port,
        targetId: e.id,
        title: e.title || e.url || 'New Tab',
        url: e.url || 'about:blank',
        managed,
      }));
  }

  /** Discover page targets across the managed Chromium and any other local CDP-enabled browsers. */
  async discoverTargets(): Promise<BrowserTarget[]> {
    const ports = new Set<number>();
    if (this.cdpPort) ports.add(this.cdpPort);
    const listening = await listListeningPorts();
    for (const l of listening) {
      if (l.port === this.uiPort) continue;
      const p = (l.process ?? '').toLowerCase();
      // Only probe ports owned by chromium/chrome/playwright or the well-known CDP port 9222.
      if (l.port === 9222 || /chrom|electron|playwright|brave|edge/.test(p)) ports.add(l.port);
    }
    const groups = await Promise.all([...ports].map((port) => this.listTargetsOnPort(port, port === this.cdpPort)));
    return groups.flat();
  }

  async status(): Promise<BrowserStatus> {
    const targets = await this.discoverTargets();
    // If external CDP targets exist, ensure the UI server is up so the user can inspect them right away.
    if (targets.length > 0 && !this.uiPort) await this.ensureUiServer();
    return {
      available: findChromiumBinary() !== null || targets.length > 0,
      running: this.cdpPort !== null,
      uiPort: this.uiPort,
      cdpPort: this.cdpPort,
      targets,
    };
  }

  private async handleUiHttp(req: http.IncomingMessage, res: http.ServerResponse, html: string): Promise<void> {
    this.touch();
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && u.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(html);
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/targets') {
      const targets = await this.discoverTargets();
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ targets }));
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/tabs') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      let body: { port?: number; url?: string } = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { port?: number; url?: string }; } catch { /* empty */ }
      const cdpPort = body.port || this.cdpPort || await this.ensureBrowser();
      const created = await this.createTab(cdpPort, body.url || 'about:blank');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(created));
      return;
    }
    const delMatch = req.method === 'DELETE' ? /^\/api\/tabs\/(\d+)\/([^/]+)$/.exec(u.pathname) : null;
    if (delMatch) {
      const port = Number(delMatch[1]);
      const targetId = decodeURIComponent(delMatch[2]!);
      await fetchJson(`http://127.0.0.1:${port}/json/close/${encodeURIComponent(targetId)}`, undefined, 1500);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end('Not Found');
  }

  private async createTab(cdpPort: number, url = 'about:blank'): Promise<{ cdpPort: number; targetId: string; url: string }> {
    const encoded = encodeURIComponent(url);
    const created = await fetchJson<CdpListEntry>(`http://127.0.0.1:${cdpPort}/json/new?${encoded}`, { method: 'PUT' }, 2000)
      ?? await fetchJson<CdpListEntry>(`http://127.0.0.1:${cdpPort}/json/new?${encoded}`, { method: 'GET' }, 2000);
    if (!created?.id) throw new Error('无法新建标签页');
    return { cdpPort, targetId: created.id, url: created.url || url };
  }

  private async handleViewerWs(ws: WebSocket, u: URL): Promise<void> {
    const port = Number(u.searchParams.get('port'));
    const targetId = u.searchParams.get('target') ?? '';
    const initW = Math.max(360, Math.min(1920, Number(u.searchParams.get('w')) || 1280));
    const initH = Math.max(320, Math.min(1200, Number(u.searchParams.get('h')) || 800));
    const entries = await fetchJson<CdpListEntry[]>(`http://127.0.0.1:${port}/json/list`, undefined, 1500);
    const entry = entries?.find((e) => e.id === targetId && e.webSocketDebuggerUrl);
    if (!entry?.webSocketDebuggerUrl) {
      ws.send(JSON.stringify({ type: 'error', message: '目标标签页不存在或已关闭' }));
      ws.close();
      return;
    }

    const cdp = await CdpSession.connect(entry.webSocketDebuggerUrl);
    this.activeViewers++;
    this.touch();
    const isManaged = port === this.cdpPort;

    const sendMeta = async () => {
      if (ws.readyState !== WebSocket.OPEN) return;
      try {
        const ev = await cdp.call('Runtime.evaluate', { expression: 'JSON.stringify({url:location.href,title:document.title})', returnByValue: true });
        const raw = (ev.result as { value?: string } | undefined)?.value;
        if (raw) {
          const parsed = JSON.parse(raw) as { url?: string; title?: string };
          ws.send(JSON.stringify({ type: 'meta', url: parsed.url, title: parsed.title }));
        }
      } catch { /* ignore */ }
    };

    cdp.on('Page.screencastFrame', (params) => {
      const sessionId = params.sessionId as number | undefined;
      if (typeof sessionId === 'number') void cdp.call('Page.screencastFrameAck', { sessionId }).catch(() => {});
      if (ws.readyState === WebSocket.OPEN && typeof params.data === 'string') {
        const meta = (params.metadata ?? {}) as { deviceWidth?: number; deviceHeight?: number };
        ws.send(JSON.stringify({
          type: 'frame',
          data: params.data,
          width: meta.deviceWidth ?? initW,
          height: meta.deviceHeight ?? initH,
        }));
      }
    });
    cdp.on('Page.frameNavigated', () => { void sendMeta(); });
    cdp.onClose(() => { if (ws.readyState === WebSocket.OPEN) ws.close(); });

    await cdp.call('Page.enable');
    if (isManaged) {
      await cdp.call('Emulation.setDeviceMetricsOverride', { width: initW, height: initH, deviceScaleFactor: 1, mobile: false }).catch(() => {});
    }
    await cdp.call('Page.startScreencast', { format: 'jpeg', quality: 75, maxWidth: initW, maxHeight: initH });
    void sendMeta();

    ws.on('message', (raw) => {
      this.touch();
      let msg: Record<string, unknown>;
      try { msg = JSON.parse(String(raw)) as Record<string, unknown>; } catch { return; }
      void (async () => {
        switch (msg.type) {
          case 'mouse':
            await cdp.call('Input.dispatchMouseEvent', {
              type: String(msg.action),
              x: Number(msg.x) || 0,
              y: Number(msg.y) || 0,
              button: String(msg.button || 'left'),
              clickCount: Number(msg.clickCount) || 1,
              modifiers: Number(msg.modifiers) || 0,
            });
            break;
          case 'wheel':
            await cdp.call('Input.dispatchMouseEvent', {
              type: 'mouseWheel',
              x: Number(msg.x) || 0,
              y: Number(msg.y) || 0,
              deltaX: Number(msg.deltaX) || 0,
              deltaY: Number(msg.deltaY) || 0,
              modifiers: Number(msg.modifiers) || 0,
            });
            break;
          case 'key': {
            const key = String(msg.key ?? '');
            const text = typeof msg.text === 'string' ? msg.text : '';
            const code = typeof msg.code === 'string' ? msg.code : undefined;
            const keyCode = Number(msg.keyCode) || KEY_CODES[key] || 0;
            await cdp.call('Input.dispatchKeyEvent', {
              type: msg.action === 'keyUp' ? 'keyUp' : 'keyDown',
              key,
              ...(code ? { code } : {}),
              windowsVirtualKeyCode: keyCode,
              nativeVirtualKeyCode: keyCode,
              ...(text && msg.action !== 'keyUp' ? { text, unmodifiedText: text } : {}),
              modifiers: Number(msg.modifiers) || 0,
            });
            break;
          }
          case 'text':
            if (typeof msg.text === 'string' && msg.text) {
              await cdp.call('Input.insertText', { text: msg.text });
            }
            break;
          case 'navigate':
            if (typeof msg.url === 'string' && msg.url) {
              await cdp.call('Page.navigate', { url: msg.url });
              void sendMeta();
            }
            break;
          case 'back': {
            const h = await cdp.call('Page.getNavigationHistory');
            const idx = Number(h.currentIndex ?? 0);
            const list = (h.entries as { id: number }[] | undefined) ?? [];
            if (idx > 0 && list[idx - 1]) await cdp.call('Page.navigateToHistoryEntry', { entryId: list[idx - 1]!.id });
            break;
          }
          case 'forward': {
            const h = await cdp.call('Page.getNavigationHistory');
            const idx = Number(h.currentIndex ?? 0);
            const list = (h.entries as { id: number }[] | undefined) ?? [];
            if (idx + 1 < list.length && list[idx + 1]) await cdp.call('Page.navigateToHistoryEntry', { entryId: list[idx + 1]!.id });
            break;
          }
          case 'reload':
            await cdp.call('Page.reload');
            break;
          case 'viewport': {
            const w = Math.max(360, Math.min(1920, Number(msg.width) || 1280));
            const h = Math.max(320, Math.min(1200, Number(msg.height) || 800));
            if (isManaged) {
              await cdp.call('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false }).catch(() => {});
            }
            await cdp.call('Page.startScreencast', { format: 'jpeg', quality: 75, maxWidth: w, maxHeight: h });
            break;
          }
        }
      })().catch(() => { /* ignore individual CDP action errors */ });
    });

    ws.on('close', () => {
      this.activeViewers = Math.max(0, this.activeViewers - 1);
      this.touch();
      void cdp.call('Page.stopScreencast').catch(() => {}).finally(() => cdp.close());
    });
  }

  // ---------- Agent browser-use actions (shared Chromium instance with human viewer) ----------

  private async pickAgentTarget(cdpPort: number, explicitId?: string): Promise<CdpListEntry> {
    const entries = (await fetchJson<CdpListEntry[]>(`http://127.0.0.1:${cdpPort}/json/list`, undefined, 1500)) ?? [];
    const pages = entries.filter((e) => e.type === 'page' && e.webSocketDebuggerUrl);
    if (explicitId) {
      const hit = pages.find((p) => p.id === explicitId);
      if (hit) { this.agentTargetId = hit.id; return hit; }
    }
    if (this.agentTargetId) {
      const hit = pages.find((p) => p.id === this.agentTargetId);
      if (hit) return hit;
    }
    if (pages.length > 0) {
      this.agentTargetId = pages[0]!.id;
      return pages[0]!;
    }
    const created = await this.createTab(cdpPort, 'about:blank');
    this.agentTargetId = created.targetId;
    const after = (await fetchJson<CdpListEntry[]>(`http://127.0.0.1:${cdpPort}/json/list`, undefined, 1500)) ?? [];
    const hit = after.find((e) => e.id === created.targetId && e.webSocketDebuggerUrl);
    if (!hit) throw new Error('无法连接到新建标签页');
    return hit;
  }

  /** Execute one Agent browser-use action on the shared persistent-profile Chromium. */
  async runAction(p: BrowserActionParams): Promise<{ text: string; screenshotBase64?: string }> {
    const cdpPort = await this.ensureBrowser();
    await this.ensureUiServer();
    this.touch();

    if (p.action === 'cdp_info') {
      return {
        text: JSON.stringify({
          cdpPort,
          cdpUrl: `http://127.0.0.1:${cdpPort}`,
          uiPort: this.uiPort,
          profileDir: this.profileDir,
          activeTargetId: this.agentTargetId,
        }, null, 2),
      };
    }
    if (p.action === 'tabs') {
      const targets = await this.listTargetsOnPort(cdpPort, true);
      return { text: JSON.stringify({ activeTargetId: this.agentTargetId, tabs: targets }, null, 2) };
    }
    if (p.action === 'new_tab') {
      const created = await this.createTab(cdpPort, p.url || 'about:blank');
      this.agentTargetId = created.targetId;
      return { text: JSON.stringify(created) };
    }
    if (p.action === 'switch_tab') {
      if (!p.targetId) throw new Error('targetId is required');
      const hit = await this.pickAgentTarget(cdpPort, p.targetId);
      return { text: JSON.stringify({ targetId: hit.id, title: hit.title, url: hit.url }) };
    }
    if (p.action === 'close_tab') {
      const tid = p.targetId || this.agentTargetId;
      if (!tid) throw new Error('targetId is required');
      await fetchJson(`http://127.0.0.1:${cdpPort}/json/close/${encodeURIComponent(tid)}`, undefined, 1500);
      if (this.agentTargetId === tid) this.agentTargetId = null;
      return { text: JSON.stringify({ closed: tid }) };
    }

    const target = await this.pickAgentTarget(cdpPort, p.targetId);
    const cdp = await CdpSession.connect(target.webSocketDebuggerUrl!);
    try {
      switch (p.action) {
        case 'navigate': {
          if (!p.url) throw new Error('url is required');
          await cdp.call('Page.enable');
          const loaded = new Promise<void>((resolve) => {
            const off = cdp.on('Page.loadEventFired', () => { off(); resolve(); });
            setTimeout(() => { off(); resolve(); }, 8000);
          });
          await cdp.call('Page.navigate', { url: p.url });
          await loaded;
          const meta = await cdp.call('Runtime.evaluate', { expression: 'JSON.stringify({url:location.href,title:document.title})', returnByValue: true });
          return { text: String((meta.result as { value?: string } | undefined)?.value ?? p.url) };
        }
        case 'screenshot': {
          const shot = await cdp.call('Page.captureScreenshot', { format: 'jpeg', quality: 80 });
          const data = String(shot.data ?? '');
          const meta = await cdp.call('Runtime.evaluate', { expression: 'JSON.stringify({url:location.href,title:document.title})', returnByValue: true });
          return {
            text: `Screenshot captured: ${(meta.result as { value?: string } | undefined)?.value ?? target.url}`,
            screenshotBase64: data,
          };
        }
        case 'snapshot': {
          const expr = `(() => {
            const items = [];
            const els = document.querySelectorAll('a,button,input,textarea,select,[role="button"],[contenteditable="true"]');
            for (const el of els) {
              const r = el.getBoundingClientRect();
              if (r.width === 0 || r.height === 0) continue;
              const text = (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').trim().slice(0, 80);
              items.push({
                tag: el.tagName.toLowerCase(),
                type: el.getAttribute('type') || undefined,
                id: el.id || undefined,
                name: el.getAttribute('name') || undefined,
                text,
                x: Math.round(r.left + r.width / 2),
                y: Math.round(r.top + r.height / 2),
              });
              if (items.length >= 80) break;
            }
            return JSON.stringify({
              url: location.href,
              title: document.title,
              text: (document.body ? document.body.innerText : '').trim().slice(0, 4000),
              interactive: items,
            });
          })()`;
          const ev = await cdp.call('Runtime.evaluate', { expression: expr, returnByValue: true });
          return { text: String((ev.result as { value?: string } | undefined)?.value ?? '{}') };
        }
        case 'click': {
          let x = p.x;
          let y = p.y;
          if (p.selector) {
            const ev = await cdp.call('Runtime.evaluate', {
              expression: `(() => {
                const el = document.querySelector(${JSON.stringify(p.selector)});
                if (!el) return null;
                el.scrollIntoView({ block: 'center', inline: 'center' });
                const r = el.getBoundingClientRect();
                return JSON.stringify({ x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) });
              })()`,
              returnByValue: true,
            });
            const raw = (ev.result as { value?: string | null } | undefined)?.value;
            if (!raw) throw new Error(`selector not found: ${p.selector}`);
            const pt = JSON.parse(raw) as { x: number; y: number };
            x = pt.x; y = pt.y;
          }
          if (typeof x !== 'number' || typeof y !== 'number') throw new Error('selector or (x, y) is required');
          await cdp.call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
          await cdp.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
          return { text: `Clicked at (${x}, ${y})` };
        }
        case 'type': {
          if (typeof p.text !== 'string') throw new Error('text is required');
          if (p.selector) {
            const ok = await cdp.call('Runtime.evaluate', {
              expression: `(() => {
                const el = document.querySelector(${JSON.stringify(p.selector)});
                if (!el) return false;
                el.focus();
                ${p.clear ? `if ('value' in el) el.value = '';` : ''}
                return true;
              })()`,
              returnByValue: true,
            });
            if (!(ok.result as { value?: boolean } | undefined)?.value) throw new Error(`selector not found: ${p.selector}`);
          }
          await cdp.call('Input.insertText', { text: p.text });
          if (p.submit) {
            await cdp.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
            await cdp.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
          }
          return { text: `Typed ${p.text.length} chars${p.submit ? ' + Enter' : ''}` };
        }
        case 'press': {
          const key = p.key || 'Enter';
          const kc = KEY_CODES[key] || 0;
          await cdp.call('Input.dispatchKeyEvent', { type: 'keyDown', key, windowsVirtualKeyCode: kc, nativeVirtualKeyCode: kc });
          await cdp.call('Input.dispatchKeyEvent', { type: 'keyUp', key, windowsVirtualKeyCode: kc, nativeVirtualKeyCode: kc });
          return { text: `Pressed ${key}` };
        }
        case 'scroll': {
          const dx = p.deltaX ?? 0;
          const dy = p.deltaY ?? 400;
          await cdp.call('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 640, y: 400, deltaX: dx, deltaY: dy });
          return { text: `Scrolled (${dx}, ${dy})` };
        }
        case 'eval': {
          if (!p.expression) throw new Error('expression is required');
          const ev = await cdp.call('Runtime.evaluate', { expression: p.expression, returnByValue: true, awaitPromise: true });
          if (ev.exceptionDetails) throw new Error(JSON.stringify(ev.exceptionDetails));
          const val = (ev.result as { value?: unknown } | undefined)?.value;
          return { text: typeof val === 'string' ? val : JSON.stringify(val ?? null) };
        }
        default:
          throw new Error(`unknown action: ${String(p.action)}`);
      }
    } finally {
      cdp.close();
    }
  }
}
