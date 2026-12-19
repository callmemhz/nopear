// Local AF_UNIX data-plane shortcut (`~/.nopear/worker.sock` + `~/.nopear/worker.local.json`).
// Exposes the exact same `/api/w/:workerId/{rpc,watch}` wire contract as the SaaS blind relay directly
// onto the local Worker's `Gateway`, guarded by 0600 filesystem permissions, a per-boot 256-bit local
// token (`x-nopear-local-token`), and `Gateway`'s Ed25519-verified `clientPub` + E2EE framing.
import { createHash, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  HEADER_CLIENT,
  HEADER_PLAIN,
  SSE_PING_MS,
  TUNNEL_MAX_FRAME_BYTES,
  type ClientAuthz,
  type SaasErrorBody,
} from '@nopear/protocol';
import { randomId } from '@nopear/core/crypto';
import type { Gateway } from './gateway';

export const HEADER_LOCAL_TOKEN = 'x-nopear-local-token';
export const LOCAL_WORKER_INFO_FILE = 'worker.local.json';
export const LOCAL_WORKER_AUTHZ_CACHE_FILE = 'authz.json';

/** macOS `sockaddr_un.sun_path` max is 104 bytes (incl. NUL); keep margin for safety. */
const MAX_UNIX_SUN_PATH_BYTES = 96;

export interface LocalWorkerDirectMeta {
  version: 1;
  workerId: string;
  saasUrl: string;
  socketPath: string;
  token: string;
  pid: number;
}

export interface CachedAuthzFrame {
  version: 1;
  claimed: boolean;
  userId?: string;
  clients: ClientAuthz[];
  e2e?: boolean;
}

export function normalizeOriginUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

function writeAtomicPrivateJson(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(data), { mode: 0o600 });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, filePath);
}

/**
 * Persist the latest SaaS `authz` frame (`clients` carries Ed25519 platform signatures verified by `Gateway.setAuthz`).
 * Allows local direct clients on the same machine to authenticate & E2EE-decrypt at 0ms on Worker boot or while offline.
 */
export function saveCachedAuthz(
  home: string,
  frame: { claimed: boolean; userId?: string; clients: ClientAuthz[]; e2e?: boolean },
): void {
  try {
    const rec: CachedAuthzFrame = {
      version: 1,
      claimed: frame.claimed,
      ...(frame.userId !== undefined ? { userId: frame.userId } : {}),
      clients: frame.clients,
      ...(frame.e2e !== undefined ? { e2e: frame.e2e } : {}),
    };
    writeAtomicPrivateJson(join(home, LOCAL_WORKER_AUTHZ_CACHE_FILE), rec);
  } catch {
    // Non-fatal cache write failure
  }
}

export function loadCachedAuthz(home: string): CachedAuthzFrame | null {
  const file = join(home, LOCAL_WORKER_AUTHZ_CACHE_FILE);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<CachedAuthzFrame>;
    if (parsed?.version !== 1 || typeof parsed.claimed !== 'boolean' || !Array.isArray(parsed.clients)) {
      return null;
    }
    const clients: ClientAuthz[] = [];
    for (const c of parsed.clients) {
      if (c && typeof c.clientPub === 'string' && typeof c.sig === 'string') {
        clients.push({
          clientPub: c.clientPub,
          label: typeof c.label === 'string' ? c.label : '',
          sig: c.sig,
        });
      }
    }
    return {
      version: 1,
      claimed: parsed.claimed,
      ...(typeof parsed.userId === 'string' ? { userId: parsed.userId } : {}),
      clients,
      ...(typeof parsed.e2e === 'boolean' ? { e2e: parsed.e2e } : {}),
    };
  } catch {
    return null;
  }
}

function chooseSocketPath(home: string): { socketPath: string; fallbackDir: string | null } {
  const preferred = join(home, 'worker.sock');
  if (Buffer.byteLength(preferred, 'utf8') <= MAX_UNIX_SUN_PATH_BYTES) {
    return { socketPath: preferred, fallbackDir: null };
  }
  // Fallback for deep temp paths (e.g. macOS `/var/folders/...` in unit tests > 103 bytes)
  const hash = createHash('sha256').update(home).digest('hex').slice(0, 12);
  const shortBase = existsSync('/tmp') ? '/tmp' : tmpdir();
  const dir = join(shortBase, `npw-${process.getuid?.() ?? 0}-${hash}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return { socketPath: join(dir, 'w.sock'), fallbackDir: dir };
}

function safeTokenMatch(expected: string, actual: string | undefined): boolean {
  if (!actual) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function sendJsonError(res: ServerResponse, status: number, code: SaasErrorBody['error']['code'], message: string): void {
  const body = JSON.stringify({ error: { code, message } } satisfies SaasErrorBody);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'x-nopear-transport': 'local-socket',
  });
  res.end(body);
}

function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<Buffer | 'too_large'> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let tooLarge = false;
    req.on('data', (chunk: Buffer) => {
      if (tooLarge) return;
      total += chunk.length;
      if (total > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) resolve('too_large');
      else resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

function singleHeader(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v[0];
  return undefined;
}

export interface LocalWorkerSocketHandle {
  readonly socketPath: string;
  readonly infoPath: string;
  readonly token: string;
  close(): Promise<void>;
}

export async function startLocalWorkerSocket(opts: {
  home: string;
  workerId: string;
  saasUrl: string;
  gateway: Gateway;
  pingMs?: number;
  log?: (msg: string) => void;
}): Promise<LocalWorkerSocketHandle | null> {
  if (process.platform === 'win32') return null;

  const log = opts.log ?? ((m) => console.warn(m));
  const pingMs = opts.pingMs ?? SSE_PING_MS;
  mkdirSync(opts.home, { recursive: true, mode: 0o700 });

  const { socketPath, fallbackDir } = chooseSocketPath(opts.home);
  const infoPath = join(opts.home, LOCAL_WORKER_INFO_FILE);
  const token = randomId(32);

  try {
    rmSync(socketPath, { force: true });
  } catch {
    // Ignore stale unlink failure
  }

  const activeResponses = new Set<ServerResponse>();

  const server: Server = createServer(async (req, res) => {
    activeResponses.add(res);
    res.on('close', () => activeResponses.delete(res));

    try {
      const providedToken = singleHeader(req, HEADER_LOCAL_TOKEN);
      if (!safeTokenMatch(token, providedToken)) {
        sendJsonError(res, 403, 'forbidden', 'invalid local worker token');
        return;
      }

      const rawUrl = req.url ?? '/';
      const qIdx = rawUrl.indexOf('?');
      const pathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;

      if (req.method === 'GET' && pathname === '/health') {
        const body = JSON.stringify({ ok: true, workerId: opts.workerId, pid: process.pid });
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'content-length': Buffer.byteLength(body),
          'x-nopear-transport': 'local-socket',
        });
        res.end(body);
        return;
      }

      const m = /^\/api\/w\/([^/]+)\/(rpc|watch)$/.exec(pathname);
      if (req.method !== 'POST' || !m) {
        sendJsonError(res, 404, 'not_found', 'not found');
        return;
      }

      let targetWorkerId: string;
      try {
        targetWorkerId = decodeURIComponent(m[1]!);
      } catch {
        sendJsonError(res, 400, 'bad_request', 'invalid workerId');
        return;
      }
      if (targetWorkerId !== opts.workerId) {
        sendJsonError(res, 404, 'not_found', 'workerId mismatch');
        return;
      }

      const kind = m[2] as 'rpc' | 'watch';
      const clientPub = singleHeader(req, HEADER_CLIENT);
      if (!clientPub) {
        sendJsonError(res, 400, 'bad_request', `${HEADER_CLIENT} header required`);
        return;
      }

      const plainHdr = singleHeader(req, HEADER_PLAIN);
      if (plainHdr !== undefined && plainHdr !== '0' && plainHdr !== '1') {
        sendJsonError(res, 400, 'bad_request', `${HEADER_PLAIN} must be 0 or 1`);
        return;
      }
      const plain = plainHdr === '1';

      const body = await readRequestBody(req, TUNNEL_MAX_FRAME_BYTES);
      if (body === 'too_large') {
        sendJsonError(res, 413, 'payload_too_large', 'request frame too large');
        return;
      }
      if (body.length === 0) {
        sendJsonError(res, 400, 'bad_request', 'request body required');
        return;
      }

      const payload = body.toString('base64url');

      if (kind === 'rpc') {
        const out = await opts.gateway.handleRpc(clientPub, payload, plain);
        if (res.destroyed || res.writableEnded) return;
        if ('status' in out) {
          sendJsonError(res, out.status, out.code, out.message);
          return;
        }
        const bytes = Buffer.from(out.payload, 'base64url');
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': bytes.length,
          'x-nopear-transport': 'local-socket',
        });
        res.end(bytes);
        return;
      }

      // kind === 'watch' (SSE stream)
      let done = false;
      let headersSent = false;
      let cancelWatch: () => void = () => {};

      const ensureSseHeaders = () => {
        if (headersSent || res.destroyed) return;
        headersSent = true;
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
          'x-nopear-transport': 'local-socket',
        });
        res.flushHeaders?.();
      };

      const ping = setInterval(() => {
        if (done || res.destroyed) return;
        ensureSseHeaders();
        try {
          res.write(': ping\n\n');
        } catch {
          done = true;
          clearInterval(ping);
          cancelWatch();
          res.destroy();
        }
      }, pingMs);
      ping.unref?.();

      res.on('close', () => {
        if (!done) {
          done = true;
          clearInterval(ping);
          cancelWatch();
        }
      });

      const finishSse = (chunk: string) => {
        if (done) return;
        done = true;
        clearInterval(ping);
        if (res.destroyed) return;
        ensureSseHeaders();
        res.end(chunk);
      };

      const handle = opts.gateway.handleWatch(
        clientPub,
        payload,
        (framePayload) => {
          if (done || res.destroyed) return;
          ensureSseHeaders();
          const ok = res.write(`data: ${framePayload}\n\n`);
          if (!ok && res.writableLength > 8 * 1024 * 1024) {
            // Protect against an unresponsive stalled reader buffering unboundedly; client reconnects from cursor.
            done = true;
            clearInterval(ping);
            cancelWatch();
            res.destroy();
          }
        },
        (code) => {
          finishSse(code ? `event: end\ndata: ${code}\n\n` : 'event: end\ndata: \n\n');
        },
        plain,
      );

      if ('status' in handle) {
        done = true;
        clearInterval(ping);
        if (!headersSent && !res.destroyed) {
          sendJsonError(res, handle.status, handle.code, handle.message);
        }
        return;
      }

      cancelWatch = () => handle.cancel();
      if (done || res.destroyed) {
        handle.cancel();
        return;
      }
      ensureSseHeaders();
    } catch (err) {
      log(`[local-socket] request error: ${(err as Error)?.message ?? err}`);
      if (!res.headersSent && !res.destroyed) {
        sendJsonError(res, 500, 'internal', 'local worker socket error');
      } else if (!res.destroyed) {
        res.destroy();
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(socketPath);
  });

  try {
    chmodSync(socketPath, 0o600);
  } catch {
    // Ignore on filesystems that don't support socket chmod
  }

  const meta: LocalWorkerDirectMeta = {
    version: 1,
    workerId: opts.workerId,
    saasUrl: normalizeOriginUrl(opts.saasUrl),
    socketPath,
    token,
    pid: process.pid,
  };
  writeAtomicPrivateJson(infoPath, meta);

  let closed = false;
  return {
    socketPath,
    infoPath,
    token,
    async close() {
      if (closed) return;
      closed = true;
      try {
        rmSync(infoPath, { force: true });
      } catch {
        // Ignore
      }
      for (const res of activeResponses) {
        try {
          res.destroy();
        } catch {
          // Ignore
        }
      }
      activeResponses.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      try {
        rmSync(socketPath, { force: true });
        if (fallbackDir) rmSync(fallbackDir, { recursive: true, force: true });
      } catch {
        // Ignore
      }
    },
  };
}
