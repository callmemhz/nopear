import { existsSync, readFileSync, statSync } from 'node:fs';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { isPidAlive } from './local-worker';

export const HEADER_LOCAL_TOKEN = 'x-nopear-local-token';
export const LOCAL_WORKER_INFO_FILE = 'worker.local.json';

export interface LocalWorkerDirectInfo {
  version: 1;
  workerId: string;
  saasUrl: string;
  socketPath: string;
  token: string;
  pid: number;
}

function normalizeOrigin(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

let cachedPath = '';
let cachedMtimeMs = -1;
let cachedInfo: LocalWorkerDirectInfo | null = null;

export function readLocalWorkerDirectInfo(nopearHomeDir: string): LocalWorkerDirectInfo | null {
  const infoPath = join(nopearHomeDir, LOCAL_WORKER_INFO_FILE);
  if (!existsSync(infoPath)) {
    if (cachedPath === infoPath) {
      cachedMtimeMs = -1;
      cachedInfo = null;
    }
    return null;
  }

  let parsed: LocalWorkerDirectInfo | null = null;
  try {
    const st = statSync(infoPath);
    if (cachedPath === infoPath && cachedMtimeMs === st.mtimeMs && cachedInfo) {
      parsed = cachedInfo;
    } else {
      const raw = JSON.parse(readFileSync(infoPath, 'utf8')) as Partial<LocalWorkerDirectInfo>;
      if (
        raw?.version === 1 &&
        typeof raw.workerId === 'string' &&
        raw.workerId.length > 0 &&
        typeof raw.saasUrl === 'string' &&
        typeof raw.socketPath === 'string' &&
        raw.socketPath.length > 0 &&
        typeof raw.token === 'string' &&
        raw.token.length > 0 &&
        typeof raw.pid === 'number' &&
        Number.isInteger(raw.pid)
      ) {
        parsed = {
          version: 1,
          workerId: raw.workerId,
          saasUrl: normalizeOrigin(raw.saasUrl),
          socketPath: raw.socketPath,
          token: raw.token,
          pid: raw.pid,
        };
      }
      cachedPath = infoPath;
      cachedMtimeMs = st.mtimeMs;
      cachedInfo = parsed;
    }
  } catch {
    return null;
  }

  if (!parsed) return null;
  if (!existsSync(parsed.socketPath)) return null;
  if (!isPidAlive(parsed.pid)) return null;
  return parsed;
}

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function toResponseHeaders(rawHeaders: IncomingMessage['headers']): Headers {
  const out = new Headers();
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (v === undefined) continue;
    if (HOP_BY_HOP_HEADERS.has(k.toLowerCase())) continue;
    if (Array.isArray(v)) {
      for (const item of v) out.append(k, item);
    } else {
      out.set(k, v);
    }
  }
  return out;
}

/**
 * Attempt to short-circuit `POST /api/w/<workerId>/{rpc,watch}` directly over the local Worker's
 * `AF_UNIX` domain socket (`~/.nopear/worker.sock`).
 *
 * Returns `Response` when handled locally, or `null` whenever the request is not a local worker
 * data-plane call or the local socket is unavailable / not yet synced (`401`), allowing seamless
 * fallback to the remote SaaS relay.
 */
export async function tryProxyLocalWorkerRequest(opts: {
  nopearHomeDir: string;
  targetOrigin: string;
  targetPathWithQuery: string;
  method: string;
  headers: Headers;
  body?: ArrayBuffer;
  signal?: AbortSignal;
  connectTimeoutMs?: number;
}): Promise<Response | null> {
  if (opts.method !== 'POST') return null;

  const qIdx = opts.targetPathWithQuery.indexOf('?');
  const pathname = qIdx >= 0 ? opts.targetPathWithQuery.slice(0, qIdx) : opts.targetPathWithQuery;
  const match = /^\/api\/w\/([^/]+)\/(rpc|watch)$/.exec(pathname);
  if (!match) return null;

  let requestedWorkerId: string;
  try {
    requestedWorkerId = decodeURIComponent(match[1]!);
  } catch {
    return null;
  }

  const info = readLocalWorkerDirectInfo(opts.nopearHomeDir);
  if (!info) return null;
  if (info.workerId !== requestedWorkerId) return null;
  if (info.saasUrl && normalizeOrigin(opts.targetOrigin) !== info.saasUrl) return null;
  if (opts.signal?.aborted) return null;

  const reqHeaders: Record<string, string> = {};
  opts.headers.forEach((v, k) => {
    const lk = k.toLowerCase();
    if (lk === 'host' || lk === 'origin' || lk === 'referer' || lk === 'content-length') return;
    reqHeaders[k] = v;
  });
  reqHeaders[HEADER_LOCAL_TOKEN] = info.token;
  const bodyBuf = opts.body && opts.body.byteLength > 0 ? Buffer.from(opts.body) : undefined;
  if (bodyBuf) {
    reqHeaders['content-length'] = String(bodyBuf.byteLength);
  }

  const connectTimeoutMs = opts.connectTimeoutMs ?? 1500;

  return new Promise<Response | null>((resolve) => {
    let settled = false;
    const finish = (value: Response | null) => {
      if (settled) return;
      settled = true;
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      opts.signal?.removeEventListener('abort', onSignalAbort);
      resolve(value);
    };

    const clientReq = httpRequest({
      socketPath: info.socketPath,
      path: opts.targetPathWithQuery,
      method: 'POST',
      headers: reqHeaders,
    });

    let connectTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      clientReq.destroy();
      finish(null);
    }, connectTimeoutMs);
    connectTimer.unref?.();

    clientReq.on('socket', (sock) => {
      const clearConnectTimer = () => {
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
      };
      if (!sock.connecting) {
        clearConnectTimer();
      } else {
        sock.once('connect', clearConnectTimer);
      }
    });

    const onSignalAbort = () => {
      clientReq.destroy();
      finish(null);
    };
    opts.signal?.addEventListener('abort', onSignalAbort, { once: true });

    clientReq.on('error', () => {
      finish(null);
    });

    clientReq.on('response', (res) => {
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }

      const status = res.statusCode ?? 502;
      // 401 (brand-new clientPub not yet pushed via SaaS authz), 403/404 (token/worker mismatch), or 5xx:
      // fall back cleanly to SaaS. Keep 200 and 400 (e.g. PLAINTEXT_DISABLED_MESSAGE) on the fast local path.
      if (status === 401 || status === 403 || status === 404 || status >= 500) {
        res.resume();
        res.destroy();
        finish(null);
        return;
      }

      const resHeaders = toResponseHeaders(res.headers);
      const contentType = (resHeaders.get('content-type') ?? '').toLowerCase();

      if (contentType.startsWith('text/event-stream')) {
        // Long-lived SSE watch stream: keep listening for caller abort after headers resolve.
        opts.signal?.removeEventListener('abort', onSignalAbort);
        let streamClosed = false;
        const abortStream = () => {
          if (streamClosed) return;
          streamClosed = true;
          res.destroy();
          clientReq.destroy();
        };
        opts.signal?.addEventListener('abort', abortStream, { once: true });

        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const closeController = () => {
              if (streamClosed) return;
              streamClosed = true;
              opts.signal?.removeEventListener('abort', abortStream);
              try {
                controller.close();
              } catch {
                // Ignore already-closed controller
              }
            };

            res.on('data', (chunk: Buffer) => {
              if (streamClosed) return;
              try {
                controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
              } catch {
                abortStream();
              }
            });
            res.on('end', closeController);
            res.on('close', closeController);
            res.on('error', () => {
              if (streamClosed) return;
              streamClosed = true;
              opts.signal?.removeEventListener('abort', abortStream);
              try {
                controller.close();
              } catch {
                // Ignore
              }
            });
          },
          cancel() {
            opts.signal?.removeEventListener('abort', abortStream);
            abortStream();
          },
        });

        finish(new Response(stream, { status, headers: resHeaders }));
        return;
      }

      // Bounded RPC response (`application/octet-stream` or JSON error body)
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const full = Buffer.concat(chunks);
        finish(new Response(full, { status, headers: resHeaders }));
      });
      res.on('error', () => {
        finish(null);
      });
    });

    if (bodyBuf) {
      clientReq.write(bodyBuf);
    }
    clientReq.end();
  });
}
