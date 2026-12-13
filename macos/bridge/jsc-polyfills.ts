// Polyfills and native Swift host adapters for running @nopear/core inside macOS JavaScriptCore (JSContext).
// Zero WebView / DOM overhead; all I/O delegates to Swift URLSession, Keychain, and FileManager.

import type { KV, Platform } from '@nopear/core';

interface SwiftGlobals {
  __swiftLog?: (level: string, message: string) => void;
  __swiftScheduleTimer?: (id: number, ms: number) => void;
  __swiftCancelTimer?: (id: number) => void;
  __swiftRandomBase64?: (length: number) => string;
  __swiftStorageGet?: (store: string, key: string) => string | null | undefined;
  __swiftStorageSet?: (store: string, key: string, value: string) => void;
  __swiftStorageRemove?: (store: string, key: string) => void;
  __swiftFetchStart?: (
    reqId: number,
    url: string,
    method: string,
    headersJson: string,
    bodyKind: 'none' | 'text' | 'base64',
    bodyPayload: string,
  ) => void;
  __swiftFetchAbort?: (reqId: number) => void;
  __swiftEmitEvent?: (eventKind: string, payloadJson: string) => void;
  __swiftResolveCall?: (callId: number, ok: boolean, payloadJson: string) => void;
}

const host = globalThis as unknown as SwiftGlobals & Record<string, unknown>;

// ---------- Standard Base64 (RFC 4648) for Swift Data <-> Uint8Array ----------
const STD_B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const STD_DECODE = new Uint8Array(128).fill(255);
for (let i = 0; i < 64; i++) STD_DECODE[STD_B64.charCodeAt(i)] = i;

export function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  const len = bytes.length;
  let i = 0;
  for (; i + 2 < len; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out +=
      STD_B64[(n >> 18) & 63]! +
      STD_B64[(n >> 12) & 63]! +
      STD_B64[(n >> 6) & 63]! +
      STD_B64[n & 63]!;
  }
  const rest = len - i;
  if (rest === 1) {
    const n = bytes[i]! << 16;
    out += STD_B64[(n >> 18) & 63]! + STD_B64[(n >> 12) & 63]! + '==';
  } else if (rest === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
    out += STD_B64[(n >> 18) & 63]! + STD_B64[(n >> 12) & 63]! + STD_B64[(n >> 6) & 63]! + '=';
  }
  return out;
}

export function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/[\r\n\s]/g, '');
  let len = clean.length;
  if (len === 0) return new Uint8Array(0);
  let pad = 0;
  if (clean.endsWith('==')) pad = 2;
  else if (clean.endsWith('=')) pad = 1;
  const outLen = ((len * 3) >> 2) - pad;
  const out = new Uint8Array(outLen);
  let o = 0;
  const full = len - (pad > 0 ? 4 : 0);
  let i = 0;
  for (; i < full; i += 4) {
    const n =
      (STD_DECODE[clean.charCodeAt(i)]! << 18) |
      (STD_DECODE[clean.charCodeAt(i + 1)]! << 12) |
      (STD_DECODE[clean.charCodeAt(i + 2)]! << 6) |
      STD_DECODE[clean.charCodeAt(i + 3)]!;
    out[o++] = (n >> 16) & 0xff;
    out[o++] = (n >> 8) & 0xff;
    out[o++] = n & 0xff;
  }
  if (pad === 2) {
    const n = (STD_DECODE[clean.charCodeAt(i)]! << 18) | (STD_DECODE[clean.charCodeAt(i + 1)]! << 12);
    out[o++] = (n >> 16) & 0xff;
  } else if (pad === 1) {
    const n =
      (STD_DECODE[clean.charCodeAt(i)]! << 18) |
      (STD_DECODE[clean.charCodeAt(i + 1)]! << 12) |
      (STD_DECODE[clean.charCodeAt(i + 2)]! << 6);
    out[o++] = (n >> 16) & 0xff;
    out[o++] = (n >> 8) & 0xff;
  }
  return out;
}

// ---------- 1) console ----------
const formatArgs = (args: unknown[]) =>
  args
    .map((a) => {
      if (typeof a === 'string') return a;
      if (a instanceof Error) return `${a.name}: ${a.message}\n${a.stack ?? ''}`;
      try {
        return JSON.stringify(a);
      } catch {
        return String(a);
      }
    })
    .join(' ');

host.console = {
  log: (...a: unknown[]) => host.__swiftLog?.('info', formatArgs(a)),
  info: (...a: unknown[]) => host.__swiftLog?.('info', formatArgs(a)),
  debug: (...a: unknown[]) => host.__swiftLog?.('debug', formatArgs(a)),
  warn: (...a: unknown[]) => host.__swiftLog?.('warn', formatArgs(a)),
  error: (...a: unknown[]) => host.__swiftLog?.('error', formatArgs(a)),
};

// ---------- 2) setTimeout / clearTimeout ----------
let nextTimerId = 1;
const activeTimers = new Map<number, () => void>();

host.setTimeout = ((fn: (...args: unknown[]) => void, ms = 0, ...args: unknown[]): number => {
  const id = nextTimerId++;
  activeTimers.set(id, () => {
    fn(...args);
  });
  host.__swiftScheduleTimer?.(id, Math.max(0, Number(ms) || 0));
  return id;
}) as unknown;

host.clearTimeout = ((id?: number) => {
  if (typeof id !== 'number') return;
  if (activeTimers.delete(id)) {
    host.__swiftCancelTimer?.(id);
  }
}) as unknown;

host.__jscFireTimer = (id: number) => {
  const cb = activeTimers.get(id);
  if (!cb) return;
  activeTimers.delete(id);
  try {
    cb();
  } catch (err) {
    host.__swiftLog?.('error', `Timer #${id} threw: ${formatArgs([err])}`);
  }
};

if (typeof host.queueMicrotask !== 'function') {
  host.queueMicrotask = (cb: () => void) => {
    void Promise.resolve().then(cb);
  };
}

// ---------- 3) crypto.getRandomValues ----------
if (!host.crypto || typeof host.crypto !== 'object') {
  host.crypto = {};
}
const cryptoObj = host.crypto as Record<string, unknown>;
if (typeof cryptoObj.getRandomValues !== 'function') {
  cryptoObj.getRandomValues = <T extends ArrayBufferView>(view: T): T => {
    const b64 = host.__swiftRandomBase64?.(view.byteLength);
    if (!b64) throw new Error('__swiftRandomBase64 unavailable');
    const src = base64ToBytes(b64);
    const dst = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    dst.set(src.subarray(0, view.byteLength));
    return view;
  };
}

// ---------- 4) TextEncoder / TextDecoder (UTF-8 with fatal & streaming support) ----------
class Utf8Encoder {
  readonly encoding = 'utf-8';
  encode(input = ''): Uint8Array {
    const out: number[] = [];
    for (let i = 0; i < input.length; i++) {
      let c = input.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff && i + 1 < input.length) {
        const d = input.charCodeAt(i + 1);
        if (d >= 0xdc00 && d <= 0xdfff) {
          c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
          i++;
        }
      }
      if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd;
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
      else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
      else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return new Uint8Array(out);
  }
}

class Utf8Decoder {
  readonly encoding = 'utf-8';
  readonly fatal: boolean;
  private rest: number[] = [];
  constructor(label = 'utf-8', opts: { fatal?: boolean } = {}) {
    if (!/^utf-?8$/i.test(label)) throw new RangeError(`unsupported encoding ${label}`);
    this.fatal = !!opts.fatal;
  }
  decode(input?: ArrayBufferView | ArrayBuffer, opts: { stream?: boolean } = {}): string {
    const src =
      input === undefined
        ? new Uint8Array(0)
        : input instanceof ArrayBuffer
          ? new Uint8Array(input)
          : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    const bytes = this.rest.length ? Uint8Array.from([...this.rest, ...src]) : src;
    this.rest = [];
    let s = '';
    let i = 0;
    const bad = () => {
      if (this.fatal) throw new TypeError('invalid utf-8');
      s += '\ufffd';
    };
    while (i < bytes.length) {
      const b = bytes[i]!;
      const need = b < 0x80 ? 0 : b >= 0xf0 && b <= 0xf4 ? 3 : b >= 0xe0 ? 2 : b >= 0xc2 && b < 0xe0 ? 1 : -1;
      if (need < 0) {
        bad();
        i++;
        continue;
      }
      if (need > 0 && i + need >= bytes.length) {
        if (opts.stream) {
          this.rest = Array.from(bytes.subarray(i));
          break;
        }
        bad();
        break;
      }
      let cp = need === 0 ? b : need === 1 ? b & 31 : need === 2 ? b & 15 : b & 7;
      let ok = true;
      for (let k = 1; k <= need; k++) {
        const c = bytes[i + k]!;
        if ((c & 0xc0) !== 0x80) {
          ok = false;
          break;
        }
        cp = (cp << 6) | (c & 63);
      }
      if (!ok || (need === 2 && cp < 0x800) || (need === 3 && (cp < 0x10000 || cp > 0x10ffff)) || (cp >= 0xd800 && cp <= 0xdfff)) {
        bad();
        i++;
        continue;
      }
      s += String.fromCodePoint(cp);
      i += need + 1;
    }
    return s;
  }
}

if (typeof host.TextEncoder !== 'function') host.TextEncoder = Utf8Encoder;
if (typeof host.TextDecoder !== 'function') host.TextDecoder = Utf8Decoder;

// ---------- 5) AbortSignal / AbortController ----------
type AbortListener = () => void;

class JscAbortSignal {
  aborted = false;
  reason: unknown = undefined;
  onabort: (() => void) | null = null;
  private listeners = new Map<AbortListener, { once: boolean }>();

  addEventListener(type: string, listener: AbortListener | null | undefined, opts?: boolean | { once?: boolean }): void {
    if (type !== 'abort' || typeof listener !== 'function') return;
    if (this.aborted) {
      return;
    }
    const once = typeof opts === 'object' && opts !== null ? !!opts.once : false;
    if (!this.listeners.has(listener)) {
      this.listeners.set(listener, { once });
    }
  }

  removeEventListener(type: string, listener: AbortListener | null | undefined): void {
    if (type !== 'abort' || typeof listener !== 'function') return;
    this.listeners.delete(listener);
  }

  _fire(reason?: unknown): void {
    if (this.aborted) return;
    this.aborted = true;
    this.reason = reason ?? new Error('This operation was aborted');
    const entries = [...this.listeners.entries()];
    this.listeners.clear();
    if (typeof this.onabort === 'function') {
      try {
        this.onabort();
      } catch {
        /* ignore */
      }
    }
    for (const [fn] of entries) {
      try {
        fn();
      } catch {
        /* ignore */
      }
    }
  }
}

class JscAbortController {
  readonly signal = new JscAbortSignal();
  abort(reason?: unknown): void {
    this.signal._fire(reason);
  }
}

if (typeof host.AbortController !== 'function') {
  host.AbortSignal = JscAbortSignal;
  host.AbortController = JscAbortController;
}

// ---------- 6) URLSearchParams & URL ----------
class JscURLSearchParams {
  private entriesList: [string, string][] = [];
  constructor(init?: string | Record<string, string> | [string, string][]) {
    if (typeof init === 'string') {
      const q = init.startsWith('?') ? init.slice(1) : init;
      if (q) {
        for (const part of q.split('&')) {
          if (!part) continue;
          const eq = part.indexOf('=');
          const k = eq < 0 ? part : part.slice(0, eq);
          const v = eq < 0 ? '' : part.slice(eq + 1);
          this.entriesList.push([decodeURIComponent(k.replace(/\+/g, ' ')), decodeURIComponent(v.replace(/\+/g, ' '))]);
        }
      }
    } else if (Array.isArray(init)) {
      for (const [k, v] of init) this.entriesList.push([String(k), String(v)]);
    } else if (init && typeof init === 'object') {
      for (const [k, v] of Object.entries(init)) this.entriesList.push([k, String(v)]);
    }
  }
  append(name: string, value: string): void {
    this.entriesList.push([String(name), String(value)]);
  }
  set(name: string, value: string): void {
    const k = String(name);
    const v = String(value);
    let replaced = false;
    this.entriesList = this.entriesList.filter(([ek], idx) => {
      if (ek !== k) return true;
      if (!replaced) {
        this.entriesList[idx] = [k, v];
        replaced = true;
        return true;
      }
      return false;
    });
    if (!replaced) this.entriesList.push([k, v]);
  }
  get(name: string): string | null {
    const found = this.entriesList.find(([k]) => k === name);
    return found ? found[1] : null;
  }
  has(name: string): boolean {
    return this.entriesList.some(([k]) => k === name);
  }
  delete(name: string): void {
    this.entriesList = this.entriesList.filter(([k]) => k !== name);
  }
  toString(): string {
    return this.entriesList
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join('&');
  }
}

class JscURL {
  protocol: string;
  hostname: string;
  port: string;
  host: string;
  pathname: string;
  search: string;
  hash: string;
  origin: string;
  href: string;
  searchParams: JscURLSearchParams;

  constructor(input: string, base?: string) {
    let raw = String(input).trim();
    if (base !== undefined && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) {
      const b = new JscURL(base);
      if (raw.startsWith('//')) {
        raw = `${b.protocol}${raw}`;
      } else if (raw.startsWith('/')) {
        raw = `${b.origin}${raw}`;
      } else {
        const dir = b.pathname.slice(0, b.pathname.lastIndexOf('/') + 1);
        raw = `${b.origin}${dir}${raw}`;
      }
    }
    const m = /^([a-zA-Z][a-zA-Z0-9+.-]*:)(\/\/([^/?#]*))?([^?#]*)(\?[^#]*)?(#[\s\S]*)?$/.exec(raw);
    if (!m) throw new TypeError(`Invalid URL: ${input}`);
    this.protocol = m[1]!.toLowerCase();
    const hasAuthority = m[2] !== undefined;
    const authority = m[3] ?? '';
    if (hasAuthority) {
      // Strip optional userinfo@
      const atIdx = authority.lastIndexOf('@');
      const hostPort = atIdx >= 0 ? authority.slice(atIdx + 1) : authority;
      if (hostPort.startsWith('[')) {
        const closeIdx = hostPort.indexOf(']');
        if (closeIdx < 0) throw new TypeError(`Invalid IPv6 URL: ${input}`);
        this.hostname = hostPort.slice(0, closeIdx + 1).toLowerCase();
        const after = hostPort.slice(closeIdx + 1);
        this.port = after.startsWith(':') ? after.slice(1) : '';
      } else {
        const colonIdx = hostPort.indexOf(':');
        this.hostname = (colonIdx >= 0 ? hostPort.slice(0, colonIdx) : hostPort).toLowerCase();
        this.port = colonIdx >= 0 ? hostPort.slice(colonIdx + 1) : '';
      }
      if (this.port && !/^\d+$/.test(this.port)) throw new TypeError(`Invalid port in URL: ${input}`);
      if ((this.protocol === 'http:' && this.port === '80') || (this.protocol === 'https:' && this.port === '443')) {
        this.port = '';
      }
      if ((this.protocol === 'http:' || this.protocol === 'https:') && !this.hostname) {
        throw new TypeError(`Invalid host in URL: ${input}`);
      }
      this.host = this.port ? `${this.hostname}:${this.port}` : this.hostname;
      this.pathname = m[4] || '/';
      this.origin =
        this.protocol === 'http:' || this.protocol === 'https:' ? `${this.protocol}//${this.host}` : 'null';
    } else {
      this.hostname = '';
      this.port = '';
      this.host = '';
      this.pathname = m[4] ?? '';
      this.origin = 'null';
    }
    this.search = m[5] && m[5] !== '?' ? m[5] : '';
    this.hash = m[6] && m[6] !== '#' ? m[6] : '';
    this.searchParams = new JscURLSearchParams(this.search);
    this.href = hasAuthority
      ? `${this.protocol}//${this.host}${this.pathname}${this.search}${this.hash}`
      : `${this.protocol}${this.pathname}${this.search}${this.hash}`;
  }
  toString(): string {
    return this.href;
  }
}

if (typeof host.URLSearchParams !== 'function') host.URLSearchParams = JscURLSearchParams;
if (typeof host.URL !== 'function') host.URL = JscURL;

// ---------- 7) Streaming fetch backed by Swift URLSession ----------
interface PendingRead {
  resolve: (r: ReadableStreamReadResult<Uint8Array>) => void;
  reject: (err: Error) => void;
}

interface ActiveFetch {
  resolveHeaders: ((res: Response) => void) | null;
  rejectHeaders: ((err: Error) => void) | null;
  chunks: Uint8Array[];
  waiters: PendingRead[];
  done: boolean;
  error: Error | null;
  cancelled: boolean;
  cleanupAbort?: () => void;
}

let nextFetchId = 1;
const activeFetches = new Map<number, ActiveFetch>();

function makeJscResponse(reqId: number, state: ActiveFetch, status: number, statusText: string): Response {
  const reader = {
    read(): Promise<ReadableStreamReadResult<Uint8Array>> {
      if (state.chunks.length > 0) {
        const value = state.chunks.shift()!;
        return Promise.resolve({ done: false, value });
      }
      if (state.error) {
        return Promise.reject(state.error);
      }
      if (state.done || state.cancelled) {
        return Promise.resolve({ done: true, value: undefined });
      }
      return new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
        state.waiters.push({ resolve, reject });
      });
    },
    cancel(): Promise<void> {
      if (!state.done && !state.cancelled) {
        state.cancelled = true;
        state.chunks.length = 0;
        host.__swiftFetchAbort?.(reqId);
        while (state.waiters.length > 0) {
          state.waiters.shift()!.resolve({ done: true, value: undefined });
        }
        state.cleanupAbort?.();
        activeFetches.delete(reqId);
      }
      return Promise.resolve();
    },
  };

  async function readAllBytes(): Promise<Uint8Array> {
    const parts: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      parts.push(r.value);
      total += r.value.byteLength;
    }
    if (parts.length === 0) return new Uint8Array(0);
    if (parts.length === 1) return parts[0]!;
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) {
      merged.set(p, offset);
      offset += p.byteLength;
    }
    return merged;
  }

  const res = {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    body: {
      getReader: () => reader,
    },
    async arrayBuffer(): Promise<ArrayBuffer> {
      const bytes = await readAllBytes();
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    },
    async text(): Promise<string> {
      const bytes = await readAllBytes();
      return new TextDecoder().decode(bytes);
    },
    async json(): Promise<unknown> {
      const txt = await res.text();
      return JSON.parse(txt);
    },
  };
  return res as unknown as Response;
}

host.__jscFetchOnResponse = (reqId: number, status: number, statusText: string) => {
  const st = activeFetches.get(reqId);
  if (!st || !st.resolveHeaders) return;
  const resolve = st.resolveHeaders;
  st.resolveHeaders = null;
  st.rejectHeaders = null;
  resolve(makeJscResponse(reqId, st, status, statusText));
};

host.__jscFetchOnChunk = (reqId: number, chunkBase64: string) => {
  const st = activeFetches.get(reqId);
  if (!st || st.cancelled || st.done) return;
  const bytes = base64ToBytes(chunkBase64);
  if (bytes.byteLength === 0) return;
  const waiter = st.waiters.shift();
  if (waiter) {
    waiter.resolve({ done: false, value: bytes });
  } else {
    st.chunks.push(bytes);
  }
};

host.__jscFetchOnEnd = (reqId: number, errorMessage: string | null) => {
  const st = activeFetches.get(reqId);
  if (!st) return;
  st.cleanupAbort?.();
  activeFetches.delete(reqId);
  st.done = true;

  if (st.resolveHeaders) {
    const reject = st.rejectHeaders;
    st.resolveHeaders = null;
    st.rejectHeaders = null;
    reject?.(new Error(errorMessage || 'Network request ended before response'));
    return;
  }

  if (errorMessage && !st.cancelled) {
    const err = new Error(errorMessage);
    st.error = err;
    while (st.waiters.length > 0) {
      st.waiters.shift()!.reject(err);
    }
  } else {
    while (st.waiters.length > 0) {
      st.waiters.shift()!.resolve({ done: true, value: undefined });
    }
  }
};

export function jscFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : String(input);
  const method = (init?.method ?? 'GET').toUpperCase();
  const headers: Record<string, string> = {};
  if (init?.headers) {
    if (Array.isArray(init.headers)) {
      for (const [k, v] of init.headers) headers[k] = v;
    } else {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
        if (v !== undefined) headers[k] = String(v);
      }
    }
  }

  let bodyKind: 'none' | 'text' | 'base64' = 'none';
  let bodyPayload = '';
  const body = init?.body;
  if (typeof body === 'string') {
    bodyKind = 'text';
    bodyPayload = body;
  } else if (body instanceof Uint8Array) {
    bodyKind = 'base64';
    bodyPayload = bytesToBase64(body);
  } else if (body instanceof ArrayBuffer) {
    bodyKind = 'base64';
    bodyPayload = bytesToBase64(new Uint8Array(body));
  } else if (ArrayBuffer.isView(body)) {
    bodyKind = 'base64';
    bodyPayload = bytesToBase64(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
  }

  const signal = init?.signal;
  if (signal?.aborted) {
    return Promise.reject(new Error('Aborted'));
  }

  const reqId = nextFetchId++;
  return new Promise<Response>((resolve, reject) => {
    const st: ActiveFetch = {
      resolveHeaders: resolve,
      rejectHeaders: reject,
      chunks: [],
      waiters: [],
      done: false,
      error: null,
      cancelled: false,
    };

    if (signal) {
      const onAbort = () => {
        st.cancelled = true;
        activeFetches.delete(reqId);
        host.__swiftFetchAbort?.(reqId);
        if (st.rejectHeaders) {
          const rej = st.rejectHeaders;
          st.resolveHeaders = null;
          st.rejectHeaders = null;
          rej(new Error('Aborted'));
        } else {
          while (st.waiters.length > 0) {
            st.waiters.shift()!.resolve({ done: true, value: undefined });
          }
        }
      };
      signal.addEventListener('abort', onAbort, { once: true });
      st.cleanupAbort = () => signal.removeEventListener('abort', onAbort);
    }

    activeFetches.set(reqId, st);
    host.__swiftFetchStart?.(reqId, url, method, JSON.stringify(headers), bodyKind, bodyPayload);
  });
}

if (typeof host.fetch !== 'function') {
  host.fetch = jscFetch;
}

// ---------- 8) Native Swift KV adapters ----------
function swiftKV(storeName: 'plain' | 'secure' | 'big'): KV {
  return {
    async get(key: string): Promise<string | null> {
      const v = host.__swiftStorageGet?.(storeName, key);
      return typeof v === 'string' ? v : null;
    },
    async set(key: string, value: string): Promise<void> {
      host.__swiftStorageSet?.(storeName, key, value);
    },
    async remove(key: string): Promise<void> {
      host.__swiftStorageRemove?.(storeName, key);
    },
  };
}

export const jscPlatform: Platform = {
  fetch: jscFetch as unknown as typeof fetch,
  storage: swiftKV('plain'),
  secureStorage: swiftKV('secure'),
  bigStorage: swiftKV('big'),
  now: () => Date.now(),
};

export function emitToSwift(kind: string, payload: unknown): void {
  host.__swiftEmitEvent?.(kind, JSON.stringify(payload));
}

export function resolveSwiftCall(callId: number, ok: boolean, payload: unknown): void {
  host.__swiftResolveCall?.(callId, ok, JSON.stringify(payload ?? null));
}
