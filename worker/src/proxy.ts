// Local loopback HTTP + WebSocket proxy driven by SaaS tunnel frames.
// Forwards `proxy.*` frames to `127.0.0.1:<port>` on the worker machine and streams responses back.
import http from 'node:http';
import WebSocket from 'ws';
import type { SaasToWorker, WorkerToSaas } from '@nopear/protocol';

const CHUNK_BYTES = 256 * 1024;
const HTTP_HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);
const WS_STRIP_HEADERS = new Set([
  ...HTTP_HOP_BY_HOP,
  'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions', 'sec-websocket-protocol',
]);

function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/** Valid close codes that may be passed to `WebSocket.close(code)` (RFC 6455 §7.4). */
export function isSendableWsCloseCode(code: unknown): code is number {
  if (typeof code !== 'number' || !Number.isInteger(code)) return false;
  if (code === 1000) return true;
  if (code >= 1001 && code <= 1003) return true;
  if (code >= 1007 && code <= 1014) return true;
  if (code >= 3000 && code <= 4999) return true;
  return false;
}

function pairsToHeaderMap(pairs: [string, string][], strip: Set<string>): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [rawK, v] of pairs) {
    const k = rawK.toLowerCase();
    if (!k || strip.has(k)) continue;
    const prev = out[k];
    if (prev === undefined) out[k] = v;
    else if (Array.isArray(prev)) prev.push(v);
    else out[k] = [prev, v];
  }
  return out;
}

function rawHeadersToPairs(raw: string[]): [string, string][] {
  const out: [string, string][] = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const k = raw[i]!;
    const v = raw[i + 1]!;
    if (HTTP_HOP_BY_HOP.has(k.toLowerCase())) continue;
    out.push([k, v]);
  }
  return out;
}

export class LocalProxy {
  private reqs = new Map<string, http.ClientRequest>();
  private sockets = new Map<string, { ws: WebSocket; opened: boolean }>();
  private readonly host: string;

  constructor(private readonly send: (f: WorkerToSaas) => void, opts?: { host?: string }) {
    this.host = opts?.host ?? '127.0.0.1';
  }

  handle(f: Extract<SaasToWorker, {
    t: 'proxy.req' | 'proxy.req.body' | 'proxy.req.end' | 'proxy.abort' | 'proxy.ws.open' | 'proxy.ws.data' | 'proxy.ws.close';
  }>): void {
    switch (f.t) {
      case 'proxy.req': this.onReq(f); return;
      case 'proxy.req.body': this.onReqBody(f); return;
      case 'proxy.req.end': this.onReqEnd(f); return;
      case 'proxy.abort': this.onAbort(f.id); return;
      case 'proxy.ws.open': this.onWsOpen(f); return;
      case 'proxy.ws.data': this.onWsData(f); return;
      case 'proxy.ws.close': this.onWsClose(f); return;
    }
  }

  private onReq(f: Extract<SaasToWorker, { t: 'proxy.req' }>): void {
    if (!isValidPort(f.port)) {
      this.send({ t: 'proxy.err', id: f.id, status: 400, message: `invalid port: ${f.port}` });
      return;
    }
    const headers = pairsToHeaderMap(f.headers, HTTP_HOP_BY_HOP);
    if (!headers.host) headers.host = `${this.host}:${f.port}`;
    let responded = false;
    let settled = false;
    const req = http.request({
      hostname: this.host,
      port: f.port,
      method: f.method,
      path: f.path || '/',
      headers,
    }, (res) => {
      responded = true;
      this.send({
        t: 'proxy.res',
        id: f.id,
        status: res.statusCode ?? 200,
        ...(res.statusMessage ? { statusMessage: res.statusMessage } : {}),
        headers: rawHeadersToPairs(res.rawHeaders),
      });
      res.on('data', (chunk: Buffer) => {
        if (settled) return;
        for (let off = 0; off < chunk.length; off += CHUNK_BYTES) {
          const slice = chunk.subarray(off, Math.min(off + CHUNK_BYTES, chunk.length));
          this.send({ t: 'proxy.res.body', id: f.id, data: slice.toString('base64') });
        }
      });
      res.on('end', () => {
        if (settled) return;
        settled = true;
        this.reqs.delete(f.id);
        this.send({ t: 'proxy.res.end', id: f.id });
      });
      res.on('error', () => {
        if (settled) return;
        settled = true;
        this.reqs.delete(f.id);
        this.send({ t: 'proxy.res.end', id: f.id });
      });
    });

    req.on('error', (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      this.reqs.delete(f.id);
      if (responded) {
        this.send({ t: 'proxy.res.end', id: f.id });
      } else {
        const status = err.code === 'ETIMEDOUT' ? 504 : 502;
        const detail = err.code === 'ECONNREFUSED'
          ? `localhost:${f.port} 未在监听（Connection refused）`
          : `无法连接 localhost:${f.port}（${err.code ?? err.message}）`;
        this.send({ t: 'proxy.err', id: f.id, status, message: detail });
      }
    });

    this.reqs.set(f.id, req);
  }

  private onReqBody(f: Extract<SaasToWorker, { t: 'proxy.req.body' }>): void {
    const req = this.reqs.get(f.id);
    if (!req || req.destroyed) return;
    try {
      req.write(Buffer.from(f.data, 'base64'));
    } catch { /* error event handles cleanup */ }
  }

  private onReqEnd(f: Extract<SaasToWorker, { t: 'proxy.req.end' }>): void {
    const req = this.reqs.get(f.id);
    if (!req || req.destroyed) return;
    req.end();
  }

  private onAbort(id: string): void {
    const req = this.reqs.get(id);
    if (!req) return;
    this.reqs.delete(id);
    req.destroy();
  }

  private onWsOpen(f: Extract<SaasToWorker, { t: 'proxy.ws.open' }>): void {
    if (!isValidPort(f.port)) {
      this.send({ t: 'proxy.ws.err', id: f.id, status: 400, message: `invalid port: ${f.port}` });
      return;
    }
    const protoHeader = f.headers.find(([k]) => k.toLowerCase() === 'sec-websocket-protocol')?.[1];
    const protocols = protoHeader
      ? protoHeader.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined;
    const headers = pairsToHeaderMap(f.headers, WS_STRIP_HEADERS);
    if (!headers.host) headers.host = `${this.host}:${f.port}`;
    const flatHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
      flatHeaders[k] = Array.isArray(v) ? v.join(', ') : v;
    }

    const url = `ws://${this.host}:${f.port}${f.path || '/'}`;
    const ws = protocols?.length
      ? new WebSocket(url, protocols, { headers: flatHeaders })
      : new WebSocket(url, { headers: flatHeaders });
    const entry = { ws, opened: false };
    this.sockets.set(f.id, entry);

    ws.on('open', () => {
      entry.opened = true;
      this.send({
        t: 'proxy.ws.opened',
        id: f.id,
        ...(ws.protocol ? { protocol: ws.protocol } : {}),
      });
    });

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        const buf = Buffer.isBuffer(data)
          ? data
          : Array.isArray(data)
            ? Buffer.concat(data)
            : Buffer.from(data);
        this.send({ t: 'proxy.ws.data', id: f.id, data: buf.toString('base64'), binary: true });
      } else {
        this.send({ t: 'proxy.ws.data', id: f.id, data: String(data) });
      }
    });

    ws.on('unexpected-response', (_req, res) => {
      if (this.sockets.get(f.id) === entry) this.sockets.delete(f.id);
      res.resume();
      this.send({
        t: 'proxy.ws.err',
        id: f.id,
        status: res.statusCode ?? 502,
        message: res.statusMessage || 'WebSocket upgrade rejected',
      });
      ws.terminate();
    });

    ws.on('close', (code, reason) => {
      if (this.sockets.get(f.id) !== entry) return;
      this.sockets.delete(f.id);
      if (entry.opened) {
        const r = reason?.toString('utf8');
        this.send({
          t: 'proxy.ws.close',
          id: f.id,
          ...(isSendableWsCloseCode(code) ? { code } : {}),
          ...(r ? { reason: r } : {}),
        });
      }
    });

    ws.on('error', (err: NodeJS.ErrnoException) => {
      if (this.sockets.get(f.id) !== entry) return;
      if (!entry.opened) {
        this.sockets.delete(f.id);
        this.send({
          t: 'proxy.ws.err',
          id: f.id,
          status: 502,
          message: err.code === 'ECONNREFUSED'
            ? `localhost:${f.port} 未在监听（Connection refused）`
            : `WebSocket 无法连接 localhost:${f.port}（${err.code ?? err.message}）`,
        });
      }
    });
  }

  private onWsData(f: Extract<SaasToWorker, { t: 'proxy.ws.data' }>): void {
    const entry = this.sockets.get(f.id);
    if (!entry || entry.ws.readyState !== WebSocket.OPEN) return;
    if (f.binary) entry.ws.send(Buffer.from(f.data, 'base64'), { binary: true });
    else entry.ws.send(f.data, { binary: false });
  }

  private onWsClose(f: Extract<SaasToWorker, { t: 'proxy.ws.close' }>): void {
    const entry = this.sockets.get(f.id);
    if (!entry) return;
    this.sockets.delete(f.id);
    try {
      if (entry.ws.readyState === WebSocket.OPEN || entry.ws.readyState === WebSocket.CLOSING) {
        if (isSendableWsCloseCode(f.code)) entry.ws.close(f.code, f.reason);
        else entry.ws.close();
      } else {
        entry.ws.terminate();
      }
    } catch {
      entry.ws.terminate();
    }
  }

  closeAll(): void {
    for (const req of this.reqs.values()) req.destroy();
    this.reqs.clear();
    for (const { ws } of this.sockets.values()) {
      try { ws.terminate(); } catch { /* ignore */ }
    }
    this.sockets.clear();
  }
}
