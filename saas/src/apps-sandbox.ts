// Isolated, zero-idle-memory `/api/*` execution sandbox for NoPear Hosted Apps.
// Each `/api/*` request runs inside a disposable `node:worker_threads` isolate (`env: {}`, 48MB heap cap,
// 10s hard wall-clock termination) + locked V8 `vm` context (`codeGeneration.strings = false`, zero `process`/`require`),
// with DNS-verified SSRF protection and per-app isolated SQLite (`data.sqlite`, 100MB `max_page_count` cap).

import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { Worker } from 'node:worker_threads';
import type { AppLogLevel } from '@nopear/protocol';

export interface SandboxConsoleLog {
  level: AppLogLevel;
  message: string;
  ts: string;
}

export interface SandboxVisitorUser {
  email: string;
  isOwner: boolean;
}

export interface SandboxApiRequest {
  compiledCjsCode: string;
  dbPath: string;
  request: {
    url: string;
    method: string;
    headers: [string, string][];
    body?: Uint8Array | null;
  };
  user: SandboxVisitorUser | null;
  secrets: Record<string, string>;
  timeoutMs?: number;
  /** Test hook: allow loopback outbound fetch ONLY when explicitly enabled in unit tests. */
  allowLoopbackForTests?: boolean;
}

export interface SandboxApiResponse {
  status: number;
  headers: [string, string][];
  body: Buffer;
  logs: SandboxConsoleLog[];
  timedOut?: boolean;
   runtimeError?: string;
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums as [number, number, number, number];
}

export function isBlockedIpv4(ip: string): boolean {
  const oct = parseIpv4Octets(ip);
  if (!oct) return true;
  const [a, b, c] = oct;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918, incl. PVE homelab 10.10.0.0/24)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT / Tailscale)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & cloud metadata 169.254.169.254)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918 / Docker)
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24, 192.0.2.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

export function isBlockedIp(rawIp: string): boolean {
  const cleaned = rawIp.trim().replace(/^\[|\]$/g, '').split('%')[0]!.toLowerCase();
  const ver = isIP(cleaned);
  if (ver === 4) return isBlockedIpv4(cleaned);
  if (ver !== 6) return true;

  if (cleaned === '::' || cleaned === '::1' || cleaned === '0:0:0:0:0:0:0:0' || cleaned === '0:0:0:0:0:0:0:1') {
    return true;
  }
  // Unique Local (fc00::/7), Link-Local (fe80::/10), Multicast (ff00::/8), Documentation (2001:db8::/32)
  if (/^(fc|fd)/i.test(cleaned)) return true;
  if (/^fe[89ab]/i.test(cleaned)) return true;
  if (/^ff/i.test(cleaned)) return true;
  if (/^2001:0?db8:/i.test(cleaned)) return true;

  // IPv4-mapped IPv6 in dotted form (::ffff:127.0.0.1) or hex form (::ffff:7f00:1 / 64:ff9b::...)
  const dottedMatch = /(?:^|:)ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(cleaned);
  if (dottedMatch) return isBlockedIpv4(dottedMatch[1]!);

  const hexMapped = /(?:^|:)(?:ffff|64:ff9b):([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(cleaned);
  if (hexMapped) {
    const hi = parseInt(hexMapped[1]!, 16);
    const lo = parseInt(hexMapped[2]!, 16);
    const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    return isBlockedIpv4(v4);
  }

  return false;
}

export async function assertSafeOutboundUrl(rawUrl: string, allowLoopbackForTests = false): Promise<URL> {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid outbound fetch URL: ${rawUrl}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`Outbound fetch protocol not allowed: ${u.protocol}`);
  }
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) throw new Error('Outbound fetch missing hostname');

  if (!allowLoopbackForTests) {
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host === 'metadata.google.internal'
    ) {
      throw new Error(`SSRF blocked: outbound fetch to internal host "${host}" is forbidden`);
    }
  }

  if (isIP(host)) {
    if (allowLoopbackForTests && (host === '127.0.0.1' || host === '::1')) return u;
    if (isBlockedIp(host)) {
      throw new Error(`SSRF blocked: outbound fetch to private/reserved IP "${host}" is forbidden`);
    }
    return u;
  }

  const addrs = await lookup(host, { all: true, verbatim: true });
  if (!addrs.length) throw new Error(`DNS lookup returned no addresses for "${host}"`);
  for (const entry of addrs) {
    if (allowLoopbackForTests && (entry.address === '127.0.0.1' || entry.address === '::1')) continue;
    if (isBlockedIp(entry.address)) {
      throw new Error(`SSRF blocked: "${host}" resolved to private/reserved IP "${entry.address}"`);
    }
  }
  return u;
}

// Self-contained Worker Thread bootstrap script (pure ESM/CJS JavaScript run with `eval: true` in an isolated thread).
const SANDBOX_WORKER_SCRIPT = `
'use strict';
const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const vm = require('node:vm');
const dns = require('node:dns/promises');
const net = require('node:net');

const logs = [];
function pushLog(level, args) {
  if (logs.length >= 80) return;
  const msg = args.map((a) => {
    if (typeof a === 'string') return a;
    if (a instanceof Error) return a.stack || a.message;
    try { return JSON.stringify(a); } catch { return String(a); }
  }).join(' ').slice(0, 2000);
  logs.push({ level, message: msg, ts: new Date().toISOString() });
}

function parseIpv4(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const out = [];
  for (const p of parts) {
    if (!/^\\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    out.push(n);
  }
  return out;
}

function blockedV4(ip) {
  const o = parseIpv4(ip);
  if (!o) return true;
  const [a, b, c] = o;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  return false;
}

function blockedIp(raw) {
  const s = String(raw || '').trim().replace(/^\\[|\\]$/g, '').split('%')[0].toLowerCase();
  const v = net.isIP(s);
  if (v === 4) return blockedV4(s);
  if (v !== 6) return true;
  if (s === '::' || s === '::1' || s === '0:0:0:0:0:0:0:0' || s === '0:0:0:0:0:0:0:1') return true;
  if (/^(fc|fd)/i.test(s) || /^fe[89ab]/i.test(s) || /^ff/i.test(s) || /^2001:0?db8:/i.test(s)) return true;
  const dm = /(?:^|:)ffff:(\\d+\\.\\d+\\.\\d+\\.\\d+)$/i.exec(s);
  if (dm) return blockedV4(dm[1]);
  const hm = /(?:^|:)(?:ffff|64:ff9b):([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(s);
  if (hm) {
    const hi = parseInt(hm[1], 16);
    const lo = parseInt(hm[2], 16);
    return blockedV4(((hi >> 8) & 255) + '.' + (hi & 255) + '.' + ((lo >> 8) & 255) + '.' + (lo & 255));
  }
  return false;
}

async function checkOutboundUrl(rawUrl) {
  const u = new URL(String(rawUrl));
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('Outbound fetch protocol not allowed: ' + u.protocol);
  }
  const host = u.hostname.replace(/^\\[|\\]$/g, '').toLowerCase();
  if (!workerData.allowLoopbackForTests) {
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host === 'metadata.google.internal') {
      throw new Error('SSRF blocked: internal host "' + host + '" is forbidden');
    }
  }
  if (net.isIP(host)) {
    if (workerData.allowLoopbackForTests && (host === '127.0.0.1' || host === '::1')) return u;
    if (blockedIp(host)) throw new Error('SSRF blocked: private IP "' + host + '" is forbidden');
    return u;
  }
  const addrs = await dns.lookup(host, { all: true, verbatim: true });
  if (!addrs.length) throw new Error('DNS lookup failed for "' + host + '"');
  for (const e of addrs) {
    if (workerData.allowLoopbackForTests && (e.address === '127.0.0.1' || e.address === '::1')) continue;
    if (blockedIp(e.address)) throw new Error('SSRF blocked: "' + host + '" resolved to "' + e.address + '"');
  }
  return u;
}

async function safeFetch(input, init) {
  let currentUrl = input instanceof Request ? input.url : String(input);
  let currentInit = init ? { ...init } : {};
  if (input instanceof Request && !init) {
    currentInit = {
      method: input.method,
      headers: input.headers,
      body: input.method !== 'GET' && input.method !== 'HEAD' ? await input.arrayBuffer() : undefined,
    };
  }
  for (let hop = 0; hop <= 5; hop++) {
    const validated = await checkOutboundUrl(currentUrl);
    const res = await fetch(validated, { ...currentInit, redirect: 'manual' });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) return res;
      currentUrl = new URL(loc, validated).toString();
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && String(currentInit.method || 'GET').toUpperCase() === 'POST')) {
        currentInit = { ...currentInit, method: 'GET', body: undefined };
      }
      continue;
    }
    return res;
  }
  throw new Error('Too many redirects in outbound fetch');
}

function createDbCapabilities(sqlite) {
  sqlite.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000; PRAGMA foreign_keys = ON; PRAGMA max_page_count = 25600;');
  sqlite.exec('CREATE TABLE IF NOT EXISTS _nopear_kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, updated_at TEXT NOT NULL);');

  const bindArgs = (params) => {
    if (params === undefined) return [];
    return Array.isArray(params) ? params : [params];
  };

  const dbApi = Object.freeze({
    query(sql, params) {
      return sqlite.prepare(String(sql)).all(...bindArgs(params));
    },
    all(sql, params) {
      return sqlite.prepare(String(sql)).all(...bindArgs(params));
    },
    get(sql, params) {
      const row = sqlite.prepare(String(sql)).get(...bindArgs(params));
      return row === undefined ? null : row;
    },
    first(sql, params) {
      const row = sqlite.prepare(String(sql)).get(...bindArgs(params));
      return row === undefined ? null : row;
    },
    run(sql, params) {
      const out = sqlite.prepare(String(sql)).run(...bindArgs(params));
      return { changes: Number(out.changes), lastInsertRowid: Number(out.lastInsertRowid) };
    },
    exec(sql) {
      sqlite.exec(String(sql));
    },
  });

  const kvGetStmt = sqlite.prepare('SELECT v FROM _nopear_kv WHERE k = ?');
  const kvSetStmt = sqlite.prepare(
    'INSERT INTO _nopear_kv (k, v, updated_at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at'
  );
  const kvDelStmt = sqlite.prepare('DELETE FROM _nopear_kv WHERE k = ?');
  const kvAllStmt = sqlite.prepare('SELECT k, v FROM _nopear_kv ORDER BY k ASC LIMIT 1000');
  const kvPrefixStmt = sqlite.prepare('SELECT k, v FROM _nopear_kv WHERE k >= ? AND k < ? ORDER BY k ASC LIMIT 1000');

  const parseVal = (raw) => {
    try { return JSON.parse(raw); } catch { return raw; }
  };

  const kvApi = Object.freeze({
    get(key) {
      const row = kvGetStmt.get(String(key));
      return row ? parseVal(String(row.v)) : null;
    },
    set(key, value) {
      const encoded = JSON.stringify(value === undefined ? null : value);
      if (encoded.length > 512 * 1024) throw new Error('KV value exceeds 512KB limit');
      kvSetStmt.run(String(key), encoded, new Date().toISOString());
    },
    delete(key) {
      return Number(kvDelStmt.run(String(key)).changes) > 0;
    },
    list(prefix) {
      const p = prefix ? String(prefix) : '';
      const rows = p ? kvPrefixStmt.all(p, p + '\\uffff') : kvAllStmt.all();
      return rows.map((r) => ({ key: String(r.k), value: parseVal(String(r.v)) }));
    },
  });

  return { dbApi, kvApi };
}

(async () => {
  let sqlite = null;
  try {
    sqlite = new DatabaseSync(workerData.dbPath);
    const { dbApi, kvApi } = createDbCapabilities(sqlite);

    const sandboxConsole = Object.freeze({
      log: (...a) => pushLog('info', a),
      info: (...a) => pushLog('info', a),
      warn: (...a) => pushLog('warn', a),
      error: (...a) => pushLog('error', a),
      debug: (...a) => pushLog('info', a),
    });

    const moduleObj = { exports: {} };
    const sandboxGlobals = {
      console: sandboxConsole,
      fetch: safeFetch,
      Request,
      Response,
      Headers,
      URL,
      URLSearchParams,
      TextEncoder,
      TextDecoder,
      Blob,
      FormData,
      ReadableStream,
      WritableStream,
      TransformStream,
      AbortController,
      AbortSignal,
      crypto: globalThis.crypto,
      atob: globalThis.atob,
      btoa: globalThis.btoa,
      structuredClone: globalThis.structuredClone,
      setTimeout,
      clearTimeout,
      queueMicrotask,
      module: moduleObj,
      exports: moduleObj.exports,
    };
    sandboxGlobals.globalThis = sandboxGlobals;
    sandboxGlobals.self = sandboxGlobals;

    const ctx = vm.createContext(sandboxGlobals, {
      name: 'nopear-app-sandbox',
      codeGeneration: { strings: false, wasm: false },
    });

    const script = new vm.Script(workerData.compiledCjsCode, {
      filename: 'api-handler.js',
      importModuleDynamically: () => {
        throw new Error('Dynamic import() is disabled inside NoPear Apps sandbox');
      },
    });
    script.runInContext(ctx, { timeout: 5000 });

    const exported = moduleObj.exports;
    const handler =
      typeof exported?.default?.fetch === 'function'
        ? exported.default.fetch.bind(exported.default)
        : typeof exported?.fetch === 'function'
          ? exported.fetch.bind(exported)
          : typeof exported?.default === 'function'
            ? exported.default
            : typeof exported === 'function'
              ? exported
              : null;

    if (!handler) {
      throw new Error('App /api module must export default { async fetch(request, env) { ... } }');
    }

    const method = String(workerData.request.method || 'GET').toUpperCase();
    const hasBody = method !== 'GET' && method !== 'HEAD' && workerData.request.body && workerData.request.body.byteLength > 0;
    const req = new Request(workerData.request.url, {
      method,
      headers: workerData.request.headers,
      ...(hasBody ? { body: workerData.request.body } : {}),
    });

    const env = Object.freeze({
      user: workerData.user ? Object.freeze({ ...workerData.user }) : null,
      secrets: Object.freeze({ ...workerData.secrets }),
      db: dbApi,
      kv: kvApi,
      fetch: safeFetch,
    });

    const rawOut = await handler(req, env);
    let resp;
    if (rawOut instanceof Response) {
      resp = rawOut;
    } else if (rawOut !== undefined && rawOut !== null && typeof rawOut === 'object') {
      resp = Response.json(rawOut);
    } else if (typeof rawOut === 'string') {
      resp = new Response(rawOut, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    } else {
      resp = new Response(null, { status: 204 });
    }

    const headers = [];
    resp.headers.forEach((v, k) => headers.push([k, v]));
    const ab = await resp.arrayBuffer();
    if (ab.byteLength > 16 * 1024 * 1024) {
      throw new Error('App /api response exceeds 16MB limit');
    }
    parentPort.postMessage({
      ok: true,
      status: resp.status,
      headers,
      body: new Uint8Array(ab),
      logs,
    });
  } catch (err) {
    const msg = err instanceof Error ? (err.stack || err.message) : String(err);
    pushLog('error', [msg]);
    parentPort.postMessage({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      logs,
    });
  } finally {
    try { sqlite?.close(); } catch {}
  }
})();
`;

export async function runAppApiSandbox(opts: SandboxApiRequest): Promise<SandboxApiResponse> {
  const timeoutMs = opts.timeoutMs ?? 10_000;

  return new Promise<SandboxApiResponse>((resolve) => {
    let settled = false;
    const worker = new Worker(SANDBOX_WORKER_SCRIPT, {
      eval: true,
      env: {},
      workerData: {
        compiledCjsCode: opts.compiledCjsCode,
        dbPath: opts.dbPath,
        request: opts.request,
        user: opts.user,
        secrets: opts.secrets,
        allowLoopbackForTests: Boolean(opts.allowLoopbackForTests),
      },
      resourceLimits: {
        maxOldGenerationSizeMb: 48,
        maxYoungGenerationSizeMb: 16,
      },
    });

    const finish = (res: SandboxApiResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate().catch(() => {});
      resolve(res);
    };

    const timer = setTimeout(() => {
      finish({
        status: 504,
        headers: [['content-type', 'application/json; charset=utf-8']],
        body: Buffer.from(JSON.stringify({ error: { code: 'timeout', message: 'App /api sandbox execution timed out' } }), 'utf8'),
        logs: [
          {
            level: 'error',
            message: `Sandbox terminated after exceeding ${timeoutMs}ms execution limit`,
            ts: new Date().toISOString(),
          },
        ],
        timedOut: true,
      });
    }, timeoutMs);

    worker.on('message', (msg: { ok: boolean; status?: number; headers?: [string, string][]; body?: Uint8Array; error?: string; logs?: SandboxConsoleLog[] }) => {
      if (msg.ok) {
        finish({
          status: msg.status ?? 200,
          headers: msg.headers ?? [],
          body: Buffer.from(msg.body ?? []),
          logs: msg.logs ?? [],
        });
      } else {
        finish({
          status: 500,
          headers: [['content-type', 'application/json; charset=utf-8']],
          body: Buffer.from(JSON.stringify({ error: { code: 'app_runtime_error', message: msg.error || 'App handler threw an error' } }), 'utf8'),
          logs: msg.logs ?? [],
          runtimeError: msg.error || 'App handler threw an error',
        });
      }
    });

    worker.on('error', (err) => {
      const message = err instanceof Error ? err.message : String(err);
      finish({
        status: 500,
        headers: [['content-type', 'application/json; charset=utf-8']],
        body: Buffer.from(JSON.stringify({ error: { code: 'sandbox_crash', message } }), 'utf8'),
        logs: [{ level: 'error', message: `Sandbox worker error: ${message}`, ts: new Date().toISOString() }],
        runtimeError: message,
      });
    });

    worker.on('exit', (code) => {
      if (!settled) {
        finish({
          status: 500,
          headers: [['content-type', 'application/json; charset=utf-8']],
          body: Buffer.from(JSON.stringify({ error: { code: 'sandbox_exit', message: `Sandbox exited unexpectedly (code ${code})` } }), 'utf8'),
          logs: [{ level: 'error', message: `Sandbox exited unexpectedly (code ${code})`, ts: new Date().toISOString() }],
          runtimeError: `Sandbox exited (code ${code})`,
        });
      }
    });
  });
}
