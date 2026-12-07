// Preview subdomain reverse proxy (`p-<id>.<previewDomain>`):
// relays authenticated HTTP + WebSocket requests over the worker's outbound tunnel to `127.0.0.1:<port>`.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { randomId } from '@nopear/core/crypto';
import { TUNNEL_MAX_FRAME_BYTES, type BrowserStatus, type ListeningPort, type PreviewEntry, type PreviewListResult, type PreviewSessionResult } from '@nopear/protocol';
import { accountUsable } from './allowlist';
import type { WorkerHub, WorkerProxyFrame, WorkerProxyHandlers } from './hub';
import type { SaasStore } from './store';

const COOKIE_NAME = '__nopear_preview';
const AUTH_PATH = '/__nopear_preview_auth';
const TICKET_TTL_MS = 60_000;
const COOKIE_TTL_MS = 12 * 60 * 60 * 1000;
const ROUTE_IDLE_TTL_MS = 4 * 60 * 60 * 1000;
const HTTP_FIRST_BYTE_TIMEOUT_MS = 60_000;
const WS_OPEN_TIMEOUT_MS = 15_000;
const CHUNK_BYTES = 256 * 1024;
const SWEEP_INTERVAL_MS = 5 * 60_000;

const HTTP_HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

export class PreviewError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = 'PreviewError';
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Extract `<id>` from `Host: p-<id>.<previewDomain>[:port]`; null if not a preview subdomain. */
export function parsePreviewHost(hostHeader: string | undefined, previewDomain: string | null): string | null {
  if (!hostHeader || !previewDomain) return null;
  const host = hostHeader.trim().toLowerCase().replace(/:\d+$/, '');
  const re = new RegExp(`^p-([a-z0-9]{6,24})\\.${escapeRegExp(previewDomain.toLowerCase())}$`);
  const m = re.exec(host);
  return m ? m[1]! : null;
}

/** Normalize a post-auth redirect target so it can never leave the preview origin. */
export function sanitizeNextPath(raw: string | undefined): string {
  if (!raw || typeof raw !== 'string') return '/';
  const s = raw.trim();
  if (!s.startsWith('/') || s.startsWith('//') || s.includes('\r') || s.includes('\n')) return '/';
  return s;
}

function randomLowerId(len = 12): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += alphabet[bytes[i]! % alphabet.length];
  return out;
}

function signCookie(secret: string, payload: { pid: string; uid: string; exp: number }): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const mac = createHmac('sha256', `preview:${secret}`).update(body).digest('base64url');
  return `${body}.${mac}`;
}

function verifyCookie(secret: string, value: string, expectedPid: string, now: number): { uid: string } | null {
  const parts = value.split('.');
  if (parts.length !== 2) return null;
  const [body, mac] = parts as [string, string];
  const expected = createHmac('sha256', `preview:${secret}`).update(body).digest();
  let got: Buffer;
  try { got = Buffer.from(mac, 'base64url'); } catch { return null; }
  if (got.length !== expected.length || !timingSafeEqual(got, expected)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as { pid?: unknown; uid?: unknown; exp?: unknown };
    if (p.pid !== expectedPid || typeof p.uid !== 'string' || typeof p.exp !== 'number' || p.exp < now) return null;
    return { uid: p.uid };
  } catch {
    return null;
  }
}

function readCookie(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    if (k === name) return part.slice(eq + 1).trim();
  }
  return null;
}

/** Strip only our preview auth cookie from the Cookie header, preserving any cookies owned by the local app. */
export function stripPreviewCookie(cookieHeader: string): string {
  return cookieHeader
    .split(';')
    .map((p) => p.trim())
    .filter((p) => p.length > 0 && !p.startsWith(`${COOKIE_NAME}=`))
    .join('; ');
}

function isSendableWsCloseCode(code: unknown): code is number {
  if (typeof code !== 'number' || !Number.isInteger(code)) return false;
  return code === 1000 || (code >= 1001 && code <= 1003) || (code >= 1007 && code <= 1014) || (code >= 3000 && code <= 4999);
}

/** Rewrite `Location: http://localhost:<port>/...` back to the preview origin so redirects stay in the tunnel. */
export function rewriteLocationHeader(value: string, port: number, previewOrigin: string): string {
  const re = new RegExp(`^https?:\\/\\/(?:localhost|127\\.0\\.0\\.1|0\\.0\\.0\\.0|\\[::1\\]):${port}(?=\\/|$|\\?|#)`, 'i');
  return re.test(value) ? value.replace(re, previewOrigin) : value;
}

function htmlErrorPage(res: ServerResponse, status: number, title: string, detail: string): void {
  if (res.headersSent || res.destroyed || res.writableEnded) return;
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<title>${status} ${esc(title)} · NoPear Preview</title>`
    + `<style>body{font-family:-apple-system,BlinkMacSystemFont,sans-serif;max-width:520px;margin:12vh auto;padding:0 20px;color:#222;line-height:1.6}`
    + `h1{font-size:20px;margin:0 0 8px}p{color:#555;margin:0}code{background:#f3f3f3;padding:2px 6px;border-radius:4px}</style></head>`
    + `<body><h1>${status} ${esc(title)}</h1><p>${esc(detail)}</p></body></html>`;
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(html);
}

function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  if (socket.destroyed) return;
  socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

interface PreviewRoute {
  id: string;
  userId: string;
  workerId: string;
  port: number;
  createdAt: number;
  lastAccessAt: number;
}

interface PreviewTicket {
  previewId: string;
  userId: string;
  exp: number;
}

interface PendingHttp {
  workerId: string;
  port: number;
  previewOrigin: string;
  res: ServerResponse;
  headersSent: boolean;
  timer: ReturnType<typeof setTimeout>;
  cleanup: () => void;
}

interface PendingWs {
  workerId: string;
  req: IncomingMessage;
  socket: Duplex;
  head: Buffer;
  ws: WebSocket | null;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface PreviewGatewayOpts {
  store: SaasStore;
  hub: WorkerHub;
  publicUrl: string;
  previewDomain: string | null;
  sessionSecret: string;
}

export class PreviewGateway implements WorkerProxyHandlers {
  private routes = new Map<string, PreviewRoute>();
  private routeKeyToId = new Map<string, string>();
  private tickets = new Map<string, PreviewTicket>();
  private pendingHttp = new Map<string, PendingHttp>();
  private pendingWs = new Map<string, PendingWs>();
  private pendingPorts = new Map<string, { workerId: string; resolve(ports: ListeningPort[]): void; timer: ReturnType<typeof setTimeout> }>();
  private pendingBrowser = new Map<string, { workerId: string; resolve(out: { status?: BrowserStatus; error?: string }): void; timer: ReturnType<typeof setTimeout> }>();
  private sweepTimer: ReturnType<typeof setInterval>;

  constructor(private readonly opts: PreviewGatewayOpts) {
    this.sweepTimer = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();
  }

  get enabled(): boolean {
    return this.opts.previewDomain !== null;
  }

  private previewOriginFor(id: string): { origin: string; secure: boolean } {
    const domain = this.opts.previewDomain;
    if (!domain) throw new PreviewError(400, 'preview_disabled', 'preview subdomain is not configured');
    let proto = 'https:';
    let portPart = '';
    try {
      const u = new URL(this.opts.publicUrl);
      proto = u.protocol === 'http:' ? 'http:' : 'https:';
      if (u.port) portPart = `:${u.port}`;
    } catch { /* default https */ }
    return { origin: `${proto}//p-${id}.${domain}${portPart}`, secure: proto === 'https:' };
  }

  /** Create (or reuse) a preview subdomain session for `(userId, workerId, port)` and mint a one-time auth URL. */
  async createSession(userId: string, workerId: string, port: number, rawPath?: string): Promise<PreviewSessionResult> {
    if (!this.opts.previewDomain) {
      throw new PreviewError(400, 'preview_disabled', '未配置预览泛域名（SAAS_PREVIEW_DOMAIN / SAAS_PUBLIC_URL）');
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new PreviewError(400, 'bad_request', 'port must be an integer between 1 and 65535');
    }
    const w = await this.opts.store.workers.get(workerId);
    if (!w || w.userId !== userId) {
      throw new PreviewError(404, 'not_found', 'machine not found');
    }
    if (!this.opts.hub.isOnline(workerId)) {
      throw new PreviewError(503, 'machine_offline', '该机器当前离线，无法预览本地端口');
    }

    const now = Date.now();
    const key = `${userId}\0${workerId}\0${port}`;
    let id = this.routeKeyToId.get(key);
    let route = id ? this.routes.get(id) : undefined;
    if (!route) {
      id = randomLowerId(12);
      route = { id, userId, workerId, port, createdAt: now, lastAccessAt: now };
      this.routes.set(id, route);
      this.routeKeyToId.set(key, id);
    } else {
      route.lastAccessAt = now;
    }

    const ticket = randomId(24);
    this.tickets.set(ticket, { previewId: route.id, userId, exp: now + TICKET_TTL_MS });

    const { origin } = this.previewOriginFor(route.id);
    const next = sanitizeNextPath(rawPath);
    const url = `${origin}${AUTH_PATH}?t=${encodeURIComponent(ticket)}&next=${encodeURIComponent(next)}`;
    return { id: route.id, url, origin, port };
  }

  /** List active proxied preview ports + currently listening TCP ports on `workerId`. */
  async listSessions(userId: string, workerId: string): Promise<PreviewListResult> {
    const previews: PreviewEntry[] = [];
    if (this.opts.previewDomain) {
      for (const r of this.routes.values()) {
        if (r.userId !== userId || r.workerId !== workerId) continue;
        const { origin } = this.previewOriginFor(r.id);
        previews.push({ id: r.id, port: r.port, origin, lastAccessAt: new Date(r.lastAccessAt).toISOString() });
      }
      previews.sort((a, b) => a.port - b.port);
    }
    const listening = await this.queryListeningPorts(workerId);
    return { previews, listening };
  }

  /** Stop/remove an active preview port route for `(userId, workerId, port)`. */
  deleteSession(userId: string, workerId: string, port: number): boolean {
    const key = `${userId}\0${workerId}\0${port}`;
    const id = this.routeKeyToId.get(key);
    if (!id) return false;
    this.routeKeyToId.delete(key);
    this.routes.delete(id);
    for (const [t, v] of this.tickets) if (v.previewId === id) this.tickets.delete(t);
    return true;
  }

  private queryListeningPorts(workerId: string): Promise<ListeningPort[]> {
    if (!this.opts.hub.isOnline(workerId)) return Promise.resolve([]);
    const id = randomId(12);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingPorts.delete(id)) resolve([]);
      }, 2500);
      this.pendingPorts.set(id, { workerId, resolve, timer });
      if (!this.opts.hub.sendToWorker(workerId, { t: 'proxy.ports', id })) {
        this.pendingPorts.delete(id);
        clearTimeout(timer);
        resolve([]);
      }
    });
  }

  /** Send a `proxy.browser` command to the worker (`status` / `ensure` / `stop`). */
  async browserAction(workerId: string, action: 'status' | 'ensure' | 'stop', timeoutMs = 20_000): Promise<BrowserStatus> {
    if (!this.opts.hub.isOnline(workerId)) {
      throw new PreviewError(503, 'machine_offline', '该机器当前离线');
    }
    const id = randomId(12);
    const out = await new Promise<{ status?: BrowserStatus; error?: string }>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingBrowser.delete(id)) resolve({ error: 'worker 未响应浏览器指令（可能需要更新 worker）' });
      }, timeoutMs);
      this.pendingBrowser.set(id, { workerId, resolve, timer });
      if (!this.opts.hub.sendToWorker(workerId, { t: 'proxy.browser', id, action })) {
        this.pendingBrowser.delete(id);
        clearTimeout(timer);
        resolve({ error: '该机器当前离线' });
      }
    });
    if (out.error || !out.status) {
      throw new PreviewError(502, 'browser_error', out.error || '浏览器启动失败');
    }
    return out.status;
  }

  /** Ensure the built-in remote browser (or viewer UI for an existing CDP tab) is up and return its preview URL. */
  async openBrowser(
    userId: string,
    workerId: string,
    opts?: { cdpPort?: number; targetId?: string; url?: string },
  ): Promise<PreviewSessionResult> {
    const w = await this.opts.store.workers.get(workerId);
    if (!w || w.userId !== userId) throw new PreviewError(404, 'not_found', 'machine not found');
    const attachingExternal = typeof opts?.cdpPort === 'number' && typeof opts?.targetId === 'string';
    let st = await this.browserAction(workerId, attachingExternal ? 'status' : 'ensure');
    if (!st.uiPort) st = await this.browserAction(workerId, 'ensure');
    if (!st.uiPort) throw new PreviewError(502, 'browser_error', '内置浏览器界面未就绪');
    const q = new URLSearchParams();
    if (opts?.cdpPort) q.set('port', String(opts.cdpPort));
    if (opts?.targetId) q.set('target', opts.targetId);
    if (opts?.url) q.set('url', opts.url);
    const qs = q.toString();
    return this.createSession(userId, workerId, st.uiPort, qs ? `/?${qs}` : '/');
  }

  private async authenticateRequest(req: IncomingMessage, previewId: string): Promise<PreviewRoute | null> {
    const route = this.routes.get(previewId);
    if (!route) return null;
    const raw = readCookie(req.headers.cookie, COOKIE_NAME);
    if (!raw) return null;
    const verified = verifyCookie(this.opts.sessionSecret, raw, previewId, Date.now());
    if (!verified || verified.uid !== route.userId) return null;
    const w = await this.opts.store.workers.get(route.workerId);
    if (!w || w.userId !== route.userId) return null;
    const u = await this.opts.store.users.get(route.userId);
    if (!u || !(await accountUsable(this.opts.store, u))) return null;
    route.lastAccessAt = Date.now();
    return route;
  }

  private buildForwardHeaders(req: IncomingMessage, port: number, previewOrigin: string, isWs: boolean): [string, string][] {
    const out: [string, string][] = [];
    const raw = req.rawHeaders;
    const proto = previewOrigin.startsWith('https://') ? 'https' : 'http';
    const origHost = req.headers.host ?? '';
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const k = raw[i]!;
      const v = raw[i + 1]!;
      const lower = k.toLowerCase();
      if (!isWs && HTTP_HOP_BY_HOP.has(lower)) continue;
      if (lower === 'host') continue;
      if (lower === 'cookie') {
        const cleaned = stripPreviewCookie(v);
        if (cleaned) out.push([k, cleaned]);
        continue;
      }
      if (lower === 'origin' && v.toLowerCase() === previewOrigin.toLowerCase()) {
        out.push([k, `http://127.0.0.1:${port}`]);
        continue;
      }
      out.push([k, v]);
    }
    out.push(['host', `127.0.0.1:${port}`]);
    if (origHost) out.push(['x-forwarded-host', origHost]);
    out.push(['x-forwarded-proto', proto]);
    return out;
  }

  /** Handle an incoming HTTP request targeting `p-<previewId>.<previewDomain>`. */
  async handleHttp(req: IncomingMessage, res: ServerResponse, previewId: string): Promise<void> {
    const urlStr = req.url ?? '/';
    const parsedUrl = new URL(urlStr, 'http://preview.local');
    if (parsedUrl.pathname === AUTH_PATH) {
      this.handleAuthExchange(parsedUrl, res, previewId);
      return;
    }

    const route = await this.authenticateRequest(req, previewId);
    if (!route) {
      htmlErrorPage(res, 401, '预览未授权或已过期', '请回到 NoPear 会话中重新点击本地链接以打开预览。');
      return;
    }
    if (!this.opts.hub.isOnline(route.workerId)) {
      htmlErrorPage(res, 503, '开发机已离线', '目标开发机当前未连接到 NoPear，请确认 worker 正在运行。');
      return;
    }

    const { origin } = this.previewOriginFor(previewId);
    const reqId = randomId(12);
    const headers = this.buildForwardHeaders(req, route.port, origin, false);

    const onClientClose = () => {
      const p = this.pendingHttp.get(reqId);
      if (!p) return;
      this.pendingHttp.delete(reqId);
      clearTimeout(p.timer);
      this.opts.hub.sendToWorker(route.workerId, { t: 'proxy.abort', id: reqId });
    };
    const cleanup = () => {
      req.off('aborted', onClientClose);
      res.off('close', onClientClose);
    };
    req.on('aborted', onClientClose);
    res.on('close', () => { if (!res.writableEnded) onClientClose(); });

    const timer = setTimeout(() => {
      const p = this.pendingHttp.get(reqId);
      if (!p) return;
      this.pendingHttp.delete(reqId);
      p.cleanup();
      this.opts.hub.sendToWorker(route.workerId, { t: 'proxy.abort', id: reqId });
      htmlErrorPage(res, 504, '预览超时', `开发机 localhost:${route.port} 响应超时。`);
    }, HTTP_FIRST_BYTE_TIMEOUT_MS);

    this.pendingHttp.set(reqId, {
      workerId: route.workerId,
      port: route.port,
      previewOrigin: origin,
      res,
      headersSent: false,
      timer,
      cleanup,
    });

    const sent = this.opts.hub.sendToWorker(route.workerId, {
      t: 'proxy.req',
      id: reqId,
      port: route.port,
      method: req.method ?? 'GET',
      path: urlStr,
      headers,
    });
    if (!sent) {
      this.pendingHttp.delete(reqId);
      clearTimeout(timer);
      cleanup();
      htmlErrorPage(res, 503, '开发机已离线', '目标开发机当前未连接到 NoPear。');
      return;
    }

    req.on('data', (chunk: Buffer) => {
      if (!this.pendingHttp.has(reqId)) return;
      for (let off = 0; off < chunk.length; off += CHUNK_BYTES) {
        const slice = chunk.subarray(off, Math.min(off + CHUNK_BYTES, chunk.length));
        this.opts.hub.sendToWorker(route.workerId, { t: 'proxy.req.body', id: reqId, data: slice.toString('base64') });
      }
    });
    req.on('end', () => {
      if (!this.pendingHttp.has(reqId)) return;
      this.opts.hub.sendToWorker(route.workerId, { t: 'proxy.req.end', id: reqId });
    });
    req.on('error', () => { onClientClose(); });
  }

  private handleAuthExchange(parsedUrl: URL, res: ServerResponse, previewId: string): void {
    const token = parsedUrl.searchParams.get('t') ?? '';
    const next = sanitizeNextPath(parsedUrl.searchParams.get('next') ?? '/');
    const ticket = this.tickets.get(token);
    if (!ticket || ticket.previewId !== previewId || ticket.exp < Date.now()) {
      this.tickets.delete(token);
      htmlErrorPage(res, 401, '预览链接已失效', '该一次性预览凭证已过期或已使用，请回到 NoPear 重新点击链接。');
      return;
    }
    this.tickets.delete(token);
    const route = this.routes.get(previewId);
    if (!route || route.userId !== ticket.userId) {
      htmlErrorPage(res, 404, '预览不存在', '请回到 NoPear 重新点击链接。');
      return;
    }
    const { secure } = this.previewOriginFor(previewId);
    const cookieVal = signCookie(this.opts.sessionSecret, {
      pid: previewId,
      uid: ticket.userId,
      exp: Date.now() + COOKIE_TTL_MS,
    });
    const attrs = [
      `${COOKIE_NAME}=${cookieVal}`,
      'Path=/',
      'HttpOnly',
      secure ? 'SameSite=None' : 'SameSite=Lax',
      `Max-Age=${Math.floor(COOKIE_TTL_MS / 1000)}`,
      ...(secure ? ['Secure'] : []),
    ];
    res.writeHead(302, {
      'set-cookie': attrs.join('; '),
      'location': next,
      'cache-control': 'no-store',
    });
    res.end();
  }

  /** Handle an incoming WebSocket upgrade targeting `p-<previewId>.<previewDomain>`. */
  async handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, previewId: string): Promise<void> {
    const route = await this.authenticateRequest(req, previewId);
    if (!route) return rejectUpgrade(socket, 401, 'Unauthorized');
    if (!this.opts.hub.isOnline(route.workerId)) return rejectUpgrade(socket, 503, 'Service Unavailable');

    const { origin } = this.previewOriginFor(previewId);
    const wsId = randomId(12);
    const headers = this.buildForwardHeaders(req, route.port, origin, true);

    const timer = setTimeout(() => {
      const p = this.pendingWs.get(wsId);
      if (!p || p.ws) return;
      this.pendingWs.delete(wsId);
      this.opts.hub.sendToWorker(route.workerId, { t: 'proxy.ws.close', id: wsId });
      rejectUpgrade(socket, 504, 'Gateway Timeout');
    }, WS_OPEN_TIMEOUT_MS);

    const entry: PendingWs = { workerId: route.workerId, req, socket, head, ws: null, timer };
    this.pendingWs.set(wsId, entry);

    socket.once('close', () => {
      const cur = this.pendingWs.get(wsId);
      if (!cur || cur.ws) return;
      this.pendingWs.delete(wsId);
      if (cur.timer) clearTimeout(cur.timer);
      this.opts.hub.sendToWorker(route.workerId, { t: 'proxy.ws.close', id: wsId });
    });

    const sent = this.opts.hub.sendToWorker(route.workerId, {
      t: 'proxy.ws.open',
      id: wsId,
      port: route.port,
      path: req.url ?? '/',
      headers,
    });
    if (!sent) {
      this.pendingWs.delete(wsId);
      clearTimeout(timer);
      rejectUpgrade(socket, 503, 'Service Unavailable');
    }
  }

  onProxyFrame(workerId: string, f: WorkerProxyFrame): void {
    switch (f.t) {
      case 'proxy.res': {
        const p = this.pendingHttp.get(f.id);
        if (!p || p.workerId !== workerId) return;
        clearTimeout(p.timer);
        if (p.res.destroyed || p.res.writableEnded) {
          this.pendingHttp.delete(f.id);
          p.cleanup();
          return;
        }
        p.headersSent = true;
        const headerMap: Record<string, string | string[]> = {};
        for (const [k, rawV] of f.headers) {
          const lower = k.toLowerCase();
          if (HTTP_HOP_BY_HOP.has(lower)) continue;
          const v = lower === 'location' ? rewriteLocationHeader(rawV, p.port, p.previewOrigin) : rawV;
          const prev = headerMap[k];
          if (prev === undefined) headerMap[k] = v;
          else if (Array.isArray(prev)) prev.push(v);
          else headerMap[k] = [prev, v];
        }
        p.res.writeHead(f.status, f.statusMessage, headerMap);
        return;
      }
      case 'proxy.res.body': {
        const p = this.pendingHttp.get(f.id);
        if (!p || p.workerId !== workerId) return;
        if (!p.res.destroyed && !p.res.writableEnded) {
          p.res.write(Buffer.from(f.data, 'base64'));
        }
        return;
      }
      case 'proxy.res.end': {
        const p = this.pendingHttp.get(f.id);
        if (!p || p.workerId !== workerId) return;
        this.pendingHttp.delete(f.id);
        clearTimeout(p.timer);
        p.cleanup();
        if (!p.res.destroyed && !p.res.writableEnded) p.res.end();
        return;
      }
      case 'proxy.err': {
        const p = this.pendingHttp.get(f.id);
        if (!p || p.workerId !== workerId) return;
        this.pendingHttp.delete(f.id);
        clearTimeout(p.timer);
        p.cleanup();
        if (!p.headersSent) htmlErrorPage(p.res, f.status || 502, '无法访问本地服务', f.message);
        else if (!p.res.destroyed && !p.res.writableEnded) p.res.end();
        return;
      }
      case 'proxy.ws.opened': {
        const p = this.pendingWs.get(f.id);
        if (!p || p.workerId !== workerId || p.ws) return;
        if (p.timer) { clearTimeout(p.timer); p.timer = null; }
        if (p.socket.destroyed) {
          this.pendingWs.delete(f.id);
          this.opts.hub.sendToWorker(workerId, { t: 'proxy.ws.close', id: f.id });
          return;
        }
        const wss = new WebSocketServer({
          noServer: true,
          maxPayload: TUNNEL_MAX_FRAME_BYTES,
          ...(f.protocol ? { handleProtocols: () => f.protocol! } : {}),
        });
        wss.handleUpgrade(p.req, p.socket, p.head, (ws) => {
          p.ws = ws;
          ws.on('message', (data, isBinary) => {
            if (!this.pendingWs.has(f.id)) return;
            if (isBinary) {
              const buf = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
              this.opts.hub.sendToWorker(workerId, { t: 'proxy.ws.data', id: f.id, data: buf.toString('base64'), binary: true });
            } else {
              this.opts.hub.sendToWorker(workerId, { t: 'proxy.ws.data', id: f.id, data: String(data) });
            }
          });
          ws.on('close', (code, reason) => {
            if (this.pendingWs.get(f.id) !== p) return;
            this.pendingWs.delete(f.id);
            const r = reason?.toString('utf8');
            this.opts.hub.sendToWorker(workerId, {
              t: 'proxy.ws.close',
              id: f.id,
              ...(isSendableWsCloseCode(code) ? { code } : {}),
              ...(r ? { reason: r } : {}),
            });
          });
          ws.on('error', () => { /* close follows */ });
        });
        return;
      }
      case 'proxy.ws.data': {
        const p = this.pendingWs.get(f.id);
        if (!p || p.workerId !== workerId || !p.ws || p.ws.readyState !== p.ws.OPEN) return;
        if (f.binary) p.ws.send(Buffer.from(f.data, 'base64'), { binary: true });
        else p.ws.send(f.data, { binary: false });
        return;
      }
      case 'proxy.ws.close': {
        const p = this.pendingWs.get(f.id);
        if (!p || p.workerId !== workerId) return;
        this.pendingWs.delete(f.id);
        if (p.timer) { clearTimeout(p.timer); p.timer = null; }
        if (p.ws) {
          try {
            if (isSendableWsCloseCode(f.code)) p.ws.close(f.code, f.reason);
            else p.ws.close();
          } catch { p.ws.terminate(); }
        } else {
          rejectUpgrade(p.socket, 502, 'Bad Gateway');
        }
        return;
      }
      case 'proxy.ws.err': {
        const p = this.pendingWs.get(f.id);
        if (!p || p.workerId !== workerId) return;
        this.pendingWs.delete(f.id);
        if (p.timer) { clearTimeout(p.timer); p.timer = null; }
        if (p.ws) p.ws.terminate();
        else rejectUpgrade(p.socket, f.status || 502, 'Bad Gateway');
        return;
      }
      case 'proxy.ports.res': {
        const p = this.pendingPorts.get(f.id);
        if (!p || p.workerId !== workerId) return;
        this.pendingPorts.delete(f.id);
        clearTimeout(p.timer);
        const ports = Array.isArray(f.ports)
          ? f.ports.filter((x): x is ListeningPort => typeof x?.port === 'number' && Number.isInteger(x.port) && x.port >= 1 && x.port <= 65535)
          : [];
        p.resolve(ports);
        return;
      }
      case 'proxy.browser.res': {
        const p = this.pendingBrowser.get(f.id);
        if (!p || p.workerId !== workerId) return;
        this.pendingBrowser.delete(f.id);
        clearTimeout(p.timer);
        p.resolve({ ...(f.status ? { status: f.status } : {}), ...(f.error ? { error: f.error } : {}) });
        return;
      }
    }
  }

  onWorkerOffline(workerId: string): void {
    for (const [id, p] of [...this.pendingHttp]) {
      if (p.workerId !== workerId) continue;
      this.pendingHttp.delete(id);
      clearTimeout(p.timer);
      p.cleanup();
      if (!p.headersSent) htmlErrorPage(p.res, 503, '开发机已断开', '目标开发机与 NoPear 的连接已断开。');
      else if (!p.res.destroyed && !p.res.writableEnded) p.res.end();
    }
    for (const [id, p] of [...this.pendingWs]) {
      if (p.workerId !== workerId) continue;
      this.pendingWs.delete(id);
      if (p.timer) clearTimeout(p.timer);
      if (p.ws) {
        try { p.ws.close(1001, 'machine offline'); } catch { p.ws.terminate(); }
      } else {
        rejectUpgrade(p.socket, 503, 'Service Unavailable');
      }
    }
    for (const [id, p] of [...this.pendingPorts]) {
      if (p.workerId !== workerId) continue;
      this.pendingPorts.delete(id);
      clearTimeout(p.timer);
      p.resolve([]);
    }
    for (const [id, p] of [...this.pendingBrowser]) {
      if (p.workerId !== workerId) continue;
      this.pendingBrowser.delete(id);
      clearTimeout(p.timer);
      p.resolve({ error: 'machine went offline' });
    }
  }

  private sweep(): void {
    const now = Date.now();
    for (const [t, v] of this.tickets) if (v.exp < now) this.tickets.delete(t);
    for (const [id, r] of this.routes) {
      if (now - r.lastAccessAt > ROUTE_IDLE_TTL_MS) {
        this.routes.delete(id);
        const key = `${r.userId}\0${r.workerId}\0${r.port}`;
        if (this.routeKeyToId.get(key) === id) this.routeKeyToId.delete(key);
      }
    }
  }

  close(): void {
    clearInterval(this.sweepTimer);
    for (const [, p] of this.pendingHttp) {
      clearTimeout(p.timer);
      p.cleanup();
      if (!p.res.destroyed && !p.res.writableEnded) p.res.end();
    }
    this.pendingHttp.clear();
    for (const [, p] of this.pendingWs) {
      if (p.timer) clearTimeout(p.timer);
      if (p.ws) p.ws.terminate();
      else p.socket.destroy();
    }
    this.pendingWs.clear();
    for (const [, p] of this.pendingPorts) { clearTimeout(p.timer); p.resolve([]); }
    this.pendingPorts.clear();
    for (const [, p] of this.pendingBrowser) { clearTimeout(p.timer); p.resolve({ error: 'server closing' }); }
    this.pendingBrowser.clear();
    this.tickets.clear();
  }
}
