"use strict";
(() => {
  // macos/bridge/jsc-polyfills.ts
  var host = globalThis;
  var STD_B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  var STD_DECODE = new Uint8Array(128).fill(255);
  for (let i = 0; i < 64; i++) STD_DECODE[STD_B64.charCodeAt(i)] = i;
  function bytesToBase64(bytes) {
    let out = "";
    const len = bytes.length;
    let i = 0;
    for (; i + 2 < len; i += 3) {
      const n = bytes[i] << 16 | bytes[i + 1] << 8 | bytes[i + 2];
      out += STD_B64[n >> 18 & 63] + STD_B64[n >> 12 & 63] + STD_B64[n >> 6 & 63] + STD_B64[n & 63];
    }
    const rest = len - i;
    if (rest === 1) {
      const n = bytes[i] << 16;
      out += STD_B64[n >> 18 & 63] + STD_B64[n >> 12 & 63] + "==";
    } else if (rest === 2) {
      const n = bytes[i] << 16 | bytes[i + 1] << 8;
      out += STD_B64[n >> 18 & 63] + STD_B64[n >> 12 & 63] + STD_B64[n >> 6 & 63] + "=";
    }
    return out;
  }
  function base64ToBytes(b64) {
    const clean3 = b64.replace(/[\r\n\s]/g, "");
    let len = clean3.length;
    if (len === 0) return new Uint8Array(0);
    let pad = 0;
    if (clean3.endsWith("==")) pad = 2;
    else if (clean3.endsWith("=")) pad = 1;
    const outLen = (len * 3 >> 2) - pad;
    const out = new Uint8Array(outLen);
    let o = 0;
    const full = len - (pad > 0 ? 4 : 0);
    let i = 0;
    for (; i < full; i += 4) {
      const n = STD_DECODE[clean3.charCodeAt(i)] << 18 | STD_DECODE[clean3.charCodeAt(i + 1)] << 12 | STD_DECODE[clean3.charCodeAt(i + 2)] << 6 | STD_DECODE[clean3.charCodeAt(i + 3)];
      out[o++] = n >> 16 & 255;
      out[o++] = n >> 8 & 255;
      out[o++] = n & 255;
    }
    if (pad === 2) {
      const n = STD_DECODE[clean3.charCodeAt(i)] << 18 | STD_DECODE[clean3.charCodeAt(i + 1)] << 12;
      out[o++] = n >> 16 & 255;
    } else if (pad === 1) {
      const n = STD_DECODE[clean3.charCodeAt(i)] << 18 | STD_DECODE[clean3.charCodeAt(i + 1)] << 12 | STD_DECODE[clean3.charCodeAt(i + 2)] << 6;
      out[o++] = n >> 16 & 255;
      out[o++] = n >> 8 & 255;
    }
    return out;
  }
  var formatArgs = (args) => args.map((a) => {
    if (typeof a === "string") return a;
    if (a instanceof Error) return `${a.name}: ${a.message}
${a.stack ?? ""}`;
    try {
      return JSON.stringify(a);
    } catch {
      return String(a);
    }
  }).join(" ");
  host.console = {
    log: (...a) => host.__swiftLog?.("info", formatArgs(a)),
    info: (...a) => host.__swiftLog?.("info", formatArgs(a)),
    debug: (...a) => host.__swiftLog?.("debug", formatArgs(a)),
    warn: (...a) => host.__swiftLog?.("warn", formatArgs(a)),
    error: (...a) => host.__swiftLog?.("error", formatArgs(a))
  };
  var nextTimerId = 1;
  var activeTimers = /* @__PURE__ */ new Map();
  host.setTimeout = ((fn, ms = 0, ...args) => {
    const id = nextTimerId++;
    activeTimers.set(id, () => {
      fn(...args);
    });
    host.__swiftScheduleTimer?.(id, Math.max(0, Number(ms) || 0));
    return id;
  });
  host.clearTimeout = ((id) => {
    if (typeof id !== "number") return;
    if (activeTimers.delete(id)) {
      host.__swiftCancelTimer?.(id);
    }
  });
  host.__jscFireTimer = (id) => {
    const cb = activeTimers.get(id);
    if (!cb) return;
    activeTimers.delete(id);
    try {
      cb();
    } catch (err) {
      host.__swiftLog?.("error", `Timer #${id} threw: ${formatArgs([err])}`);
    }
  };
  if (typeof host.queueMicrotask !== "function") {
    host.queueMicrotask = (cb) => {
      void Promise.resolve().then(cb);
    };
  }
  if (!host.crypto || typeof host.crypto !== "object") {
    host.crypto = {};
  }
  var cryptoObj = host.crypto;
  if (typeof cryptoObj.getRandomValues !== "function") {
    cryptoObj.getRandomValues = (view) => {
      const b64 = host.__swiftRandomBase64?.(view.byteLength);
      if (!b64) throw new Error("__swiftRandomBase64 unavailable");
      const src = base64ToBytes(b64);
      const dst = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
      dst.set(src.subarray(0, view.byteLength));
      return view;
    };
  }
  var Utf8Encoder = class {
    encoding = "utf-8";
    encode(input = "") {
      const out = [];
      for (let i = 0; i < input.length; i++) {
        let c = input.charCodeAt(i);
        if (c >= 55296 && c <= 56319 && i + 1 < input.length) {
          const d = input.charCodeAt(i + 1);
          if (d >= 56320 && d <= 57343) {
            c = 65536 + (c - 55296 << 10) + (d - 56320);
            i++;
          }
        }
        if (c >= 55296 && c <= 57343) c = 65533;
        if (c < 128) out.push(c);
        else if (c < 2048) out.push(192 | c >> 6, 128 | c & 63);
        else if (c < 65536) out.push(224 | c >> 12, 128 | c >> 6 & 63, 128 | c & 63);
        else out.push(240 | c >> 18, 128 | c >> 12 & 63, 128 | c >> 6 & 63, 128 | c & 63);
      }
      return new Uint8Array(out);
    }
  };
  var Utf8Decoder = class {
    encoding = "utf-8";
    fatal;
    rest = [];
    constructor(label = "utf-8", opts = {}) {
      if (!/^utf-?8$/i.test(label)) throw new RangeError(`unsupported encoding ${label}`);
      this.fatal = !!opts.fatal;
    }
    decode(input, opts = {}) {
      const src = input === void 0 ? new Uint8Array(0) : input instanceof ArrayBuffer ? new Uint8Array(input) : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
      const bytes = this.rest.length ? Uint8Array.from([...this.rest, ...src]) : src;
      this.rest = [];
      let s = "";
      let i = 0;
      const bad = () => {
        if (this.fatal) throw new TypeError("invalid utf-8");
        s += "\uFFFD";
      };
      while (i < bytes.length) {
        const b = bytes[i];
        const need = b < 128 ? 0 : b >= 240 && b <= 244 ? 3 : b >= 224 ? 2 : b >= 194 && b < 224 ? 1 : -1;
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
          const c = bytes[i + k];
          if ((c & 192) !== 128) {
            ok = false;
            break;
          }
          cp = cp << 6 | c & 63;
        }
        if (!ok || need === 2 && cp < 2048 || need === 3 && (cp < 65536 || cp > 1114111) || cp >= 55296 && cp <= 57343) {
          bad();
          i++;
          continue;
        }
        s += String.fromCodePoint(cp);
        i += need + 1;
      }
      return s;
    }
  };
  if (typeof host.TextEncoder !== "function") host.TextEncoder = Utf8Encoder;
  if (typeof host.TextDecoder !== "function") host.TextDecoder = Utf8Decoder;
  var JscAbortSignal = class {
    aborted = false;
    reason = void 0;
    onabort = null;
    listeners = /* @__PURE__ */ new Map();
    addEventListener(type, listener, opts) {
      if (type !== "abort" || typeof listener !== "function") return;
      if (this.aborted) {
        return;
      }
      const once = typeof opts === "object" && opts !== null ? !!opts.once : false;
      if (!this.listeners.has(listener)) {
        this.listeners.set(listener, { once });
      }
    }
    removeEventListener(type, listener) {
      if (type !== "abort" || typeof listener !== "function") return;
      this.listeners.delete(listener);
    }
    _fire(reason) {
      if (this.aborted) return;
      this.aborted = true;
      this.reason = reason ?? new Error("This operation was aborted");
      const entries = [...this.listeners.entries()];
      this.listeners.clear();
      if (typeof this.onabort === "function") {
        try {
          this.onabort();
        } catch {
        }
      }
      for (const [fn] of entries) {
        try {
          fn();
        } catch {
        }
      }
    }
  };
  var JscAbortController = class {
    signal = new JscAbortSignal();
    abort(reason) {
      this.signal._fire(reason);
    }
  };
  if (typeof host.AbortController !== "function") {
    host.AbortSignal = JscAbortSignal;
    host.AbortController = JscAbortController;
  }
  var JscURLSearchParams = class {
    entriesList = [];
    constructor(init) {
      if (typeof init === "string") {
        const q = init.startsWith("?") ? init.slice(1) : init;
        if (q) {
          for (const part of q.split("&")) {
            if (!part) continue;
            const eq = part.indexOf("=");
            const k = eq < 0 ? part : part.slice(0, eq);
            const v = eq < 0 ? "" : part.slice(eq + 1);
            this.entriesList.push([decodeURIComponent(k.replace(/\+/g, " ")), decodeURIComponent(v.replace(/\+/g, " "))]);
          }
        }
      } else if (Array.isArray(init)) {
        for (const [k, v] of init) this.entriesList.push([String(k), String(v)]);
      } else if (init && typeof init === "object") {
        for (const [k, v] of Object.entries(init)) this.entriesList.push([k, String(v)]);
      }
    }
    append(name, value) {
      this.entriesList.push([String(name), String(value)]);
    }
    set(name, value) {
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
    get(name) {
      const found = this.entriesList.find(([k]) => k === name);
      return found ? found[1] : null;
    }
    has(name) {
      return this.entriesList.some(([k]) => k === name);
    }
    delete(name) {
      this.entriesList = this.entriesList.filter(([k]) => k !== name);
    }
    toString() {
      return this.entriesList.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
    }
  };
  var JscURL = class _JscURL {
    protocol;
    hostname;
    port;
    host;
    pathname;
    search;
    hash;
    origin;
    href;
    searchParams;
    constructor(input, base) {
      let raw = String(input).trim();
      if (base !== void 0 && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) {
        const b = new _JscURL(base);
        if (raw.startsWith("//")) {
          raw = `${b.protocol}${raw}`;
        } else if (raw.startsWith("/")) {
          raw = `${b.origin}${raw}`;
        } else {
          const dir = b.pathname.slice(0, b.pathname.lastIndexOf("/") + 1);
          raw = `${b.origin}${dir}${raw}`;
        }
      }
      const m = /^([a-zA-Z][a-zA-Z0-9+.-]*:)(\/\/([^/?#]*))?([^?#]*)(\?[^#]*)?(#[\s\S]*)?$/.exec(raw);
      if (!m) throw new TypeError(`Invalid URL: ${input}`);
      this.protocol = m[1].toLowerCase();
      const hasAuthority = m[2] !== void 0;
      const authority = m[3] ?? "";
      if (hasAuthority) {
        const atIdx = authority.lastIndexOf("@");
        const hostPort = atIdx >= 0 ? authority.slice(atIdx + 1) : authority;
        if (hostPort.startsWith("[")) {
          const closeIdx = hostPort.indexOf("]");
          if (closeIdx < 0) throw new TypeError(`Invalid IPv6 URL: ${input}`);
          this.hostname = hostPort.slice(0, closeIdx + 1).toLowerCase();
          const after = hostPort.slice(closeIdx + 1);
          this.port = after.startsWith(":") ? after.slice(1) : "";
        } else {
          const colonIdx = hostPort.indexOf(":");
          this.hostname = (colonIdx >= 0 ? hostPort.slice(0, colonIdx) : hostPort).toLowerCase();
          this.port = colonIdx >= 0 ? hostPort.slice(colonIdx + 1) : "";
        }
        if (this.port && !/^\d+$/.test(this.port)) throw new TypeError(`Invalid port in URL: ${input}`);
        if (this.protocol === "http:" && this.port === "80" || this.protocol === "https:" && this.port === "443") {
          this.port = "";
        }
        if ((this.protocol === "http:" || this.protocol === "https:") && !this.hostname) {
          throw new TypeError(`Invalid host in URL: ${input}`);
        }
        this.host = this.port ? `${this.hostname}:${this.port}` : this.hostname;
        this.pathname = m[4] || "/";
        this.origin = this.protocol === "http:" || this.protocol === "https:" ? `${this.protocol}//${this.host}` : "null";
      } else {
        this.hostname = "";
        this.port = "";
        this.host = "";
        this.pathname = m[4] ?? "";
        this.origin = "null";
      }
      this.search = m[5] && m[5] !== "?" ? m[5] : "";
      this.hash = m[6] && m[6] !== "#" ? m[6] : "";
      this.searchParams = new JscURLSearchParams(this.search);
      this.href = hasAuthority ? `${this.protocol}//${this.host}${this.pathname}${this.search}${this.hash}` : `${this.protocol}${this.pathname}${this.search}${this.hash}`;
    }
    toString() {
      return this.href;
    }
  };
  if (typeof host.URLSearchParams !== "function") host.URLSearchParams = JscURLSearchParams;
  if (typeof host.URL !== "function") host.URL = JscURL;
  var nextFetchId = 1;
  var activeFetches = /* @__PURE__ */ new Map();
  function makeJscResponse(reqId, state, status, statusText) {
    const reader = {
      read() {
        if (state.chunks.length > 0) {
          const value = state.chunks.shift();
          return Promise.resolve({ done: false, value });
        }
        if (state.error) {
          return Promise.reject(state.error);
        }
        if (state.done || state.cancelled) {
          return Promise.resolve({ done: true, value: void 0 });
        }
        return new Promise((resolve, reject) => {
          state.waiters.push({ resolve, reject });
        });
      },
      cancel() {
        if (!state.done && !state.cancelled) {
          state.cancelled = true;
          state.chunks.length = 0;
          host.__swiftFetchAbort?.(reqId);
          while (state.waiters.length > 0) {
            state.waiters.shift().resolve({ done: true, value: void 0 });
          }
          state.cleanupAbort?.();
          activeFetches.delete(reqId);
        }
        return Promise.resolve();
      }
    };
    async function readAllBytes() {
      const parts = [];
      let total = 0;
      for (; ; ) {
        const r = await reader.read();
        if (r.done) break;
        parts.push(r.value);
        total += r.value.byteLength;
      }
      if (parts.length === 0) return new Uint8Array(0);
      if (parts.length === 1) return parts[0];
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
        getReader: () => reader
      },
      async arrayBuffer() {
        const bytes = await readAllBytes();
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      },
      async text() {
        const bytes = await readAllBytes();
        return new TextDecoder().decode(bytes);
      },
      async json() {
        const txt = await res.text();
        return JSON.parse(txt);
      }
    };
    return res;
  }
  host.__jscFetchOnResponse = (reqId, status, statusText) => {
    const st = activeFetches.get(reqId);
    if (!st || !st.resolveHeaders) return;
    const resolve = st.resolveHeaders;
    st.resolveHeaders = null;
    st.rejectHeaders = null;
    resolve(makeJscResponse(reqId, st, status, statusText));
  };
  host.__jscFetchOnChunk = (reqId, chunkBase64) => {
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
  host.__jscFetchOnEnd = (reqId, errorMessage) => {
    const st = activeFetches.get(reqId);
    if (!st) return;
    st.cleanupAbort?.();
    activeFetches.delete(reqId);
    st.done = true;
    if (st.resolveHeaders) {
      const reject = st.rejectHeaders;
      st.resolveHeaders = null;
      st.rejectHeaders = null;
      reject?.(new Error(errorMessage || "Network request ended before response"));
      return;
    }
    if (errorMessage && !st.cancelled) {
      const err = new Error(errorMessage);
      st.error = err;
      while (st.waiters.length > 0) {
        st.waiters.shift().reject(err);
      }
    } else {
      while (st.waiters.length > 0) {
        st.waiters.shift().resolve({ done: true, value: void 0 });
      }
    }
  };
  function jscFetch(input, init) {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = {};
    if (init?.headers) {
      if (Array.isArray(init.headers)) {
        for (const [k, v] of init.headers) headers[k] = v;
      } else {
        for (const [k, v] of Object.entries(init.headers)) {
          if (v !== void 0) headers[k] = String(v);
        }
      }
    }
    let bodyKind = "none";
    let bodyPayload = "";
    const body = init?.body;
    if (typeof body === "string") {
      bodyKind = "text";
      bodyPayload = body;
    } else if (body instanceof Uint8Array) {
      bodyKind = "base64";
      bodyPayload = bytesToBase64(body);
    } else if (body instanceof ArrayBuffer) {
      bodyKind = "base64";
      bodyPayload = bytesToBase64(new Uint8Array(body));
    } else if (ArrayBuffer.isView(body)) {
      bodyKind = "base64";
      bodyPayload = bytesToBase64(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
    }
    const signal = init?.signal;
    if (signal?.aborted) {
      return Promise.reject(new Error("Aborted"));
    }
    const reqId = nextFetchId++;
    return new Promise((resolve, reject) => {
      const st = {
        resolveHeaders: resolve,
        rejectHeaders: reject,
        chunks: [],
        waiters: [],
        done: false,
        error: null,
        cancelled: false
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
            rej(new Error("Aborted"));
          } else {
            while (st.waiters.length > 0) {
              st.waiters.shift().resolve({ done: true, value: void 0 });
            }
          }
        };
        signal.addEventListener("abort", onAbort, { once: true });
        st.cleanupAbort = () => signal.removeEventListener("abort", onAbort);
      }
      activeFetches.set(reqId, st);
      host.__swiftFetchStart?.(reqId, url, method, JSON.stringify(headers), bodyKind, bodyPayload);
    });
  }
  if (typeof host.fetch !== "function") {
    host.fetch = jscFetch;
  }
  function swiftKV(storeName) {
    return {
      async get(key) {
        const v = host.__swiftStorageGet?.(storeName, key);
        return typeof v === "string" ? v : null;
      },
      async set(key, value) {
        host.__swiftStorageSet?.(storeName, key, value);
      },
      async remove(key) {
        host.__swiftStorageRemove?.(storeName, key);
      }
    };
  }
  var jscPlatform = {
    fetch: jscFetch,
    storage: swiftKV("plain"),
    secureStorage: swiftKV("secure"),
    bigStorage: swiftKV("big"),
    now: () => Date.now()
  };
  function emitToSwift(kind, payload) {
    host.__swiftEmitEvent?.(kind, JSON.stringify(payload));
  }
  function resolveSwiftCall(callId, ok, payload) {
    host.__swiftResolveCall?.(callId, ok, JSON.stringify(payload ?? null));
  }

  // node_modules/@noble/ciphers/utils.js
  function isBytes(a) {
    return a instanceof Uint8Array || ArrayBuffer.isView(a) && a.constructor.name === "Uint8Array" && "BYTES_PER_ELEMENT" in a && a.BYTES_PER_ELEMENT === 1;
  }
  var atitle = (title) => title ? `"${title}" ` : "";
  function abool(value, title = "") {
    if (typeof value !== "boolean")
      throw new TypeError(atitle(title) + "expected boolean, got type=" + typeof value);
    return value;
  }
  function anumber(n, title = "") {
    if (typeof n !== "number")
      throw new TypeError(atitle(title) + "expected number, got " + typeof n);
    if (!Number.isSafeInteger(n) || n < 0)
      throw new RangeError(atitle(title) + "expected integer >= 0, got " + n);
    return n;
  }
  function abytes(value, length, title = "") {
    if (isBytes(value) && (length === void 0 || value.length === length))
      return value;
    if (length !== void 0)
      anumber(length, "length");
    const bytes = isBytes(value);
    const ofLen = length !== void 0 ? ` of length ${length}` : "";
    const got = bytes ? `length=${value.length}` : `type=${typeof value}`;
    const message = atitle(title) + "expected Uint8Array" + ofLen + ", got " + got;
    if (!bytes)
      throw new TypeError(message);
    throw new RangeError(message);
  }
  function aexists(instance, checkFinished = true) {
    if (instance.destroyed)
      throw new Error("hash was destroyed");
    if (checkFinished && instance.finished)
      throw new Error("digest() was already called");
  }
  function aoutput(out, instance) {
    abytes(out, void 0, "output");
    const min = instance.outputLen;
    if (!(out.length >= min)) {
      throw new RangeError('"output" expected length >= ' + min);
    }
  }
  function aoutput32(out, instance) {
    aoutput(out, instance);
    if (!isAligned32(out))
      throw new Error("invalid output, must be aligned");
  }
  function u8(arr) {
    return new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
  }
  function u32(arr) {
    return new Uint32Array(arr.buffer, arr.byteOffset, Math.floor(arr.byteLength / 4));
  }
  function clean(...arrays) {
    for (let i = 0; i < arrays.length; i++) {
      arrays[i].fill(0);
    }
  }
  function createView(arr) {
    return new DataView(arr.buffer, arr.byteOffset, arr.byteLength);
  }
  var isLE = /* @__PURE__ */ (() => new Uint8Array(new Uint32Array([287454020]).buffer)[0] === 68)();
  function byteSwap(word) {
    return word << 24 & 4278190080 | word << 8 & 16711680 | word >>> 8 & 65280 | word >>> 24 & 255;
  }
  var swap8IfBE = isLE ? (n) => n : (n) => byteSwap(n) >>> 0;
  function byteSwap32(arr) {
    for (let i = 0; i < arr.length; i++) {
      arr[i] = byteSwap(arr[i]);
    }
    return arr;
  }
  var swap32IfBE = isLE ? (u) => u : byteSwap32;
  function equalBytes(a, b) {
    a = abytes(a);
    b = abytes(b);
    if (a.length !== b.length)
      return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++)
      diff |= a[i] ^ b[i];
    return diff === 0;
  }
  function wrapMacConstructor(keyLen, macCons, fromMsg) {
    const mac = macCons;
    const getArgs = fromMsg || (() => []);
    const macC = (msg, key) => mac(key, ...getArgs(msg)).update(msg).digest();
    const tmp = mac(new Uint8Array(keyLen), ...getArgs(new Uint8Array(0)));
    macC.outputLen = tmp.outputLen;
    macC.blockLen = tmp.blockLen;
    macC.create = (key, ...args) => mac(key, ...args);
    return macC;
  }
  var wrapCipher = /* @__NO_SIDE_EFFECTS__ */ (params, constructor) => {
    function wrappedCipher(key, ...args) {
      abytes(key, void 0, "key");
      if (params.nonceLength !== void 0) {
        const nonce = args[0];
        abytes(nonce, params.varSizeNonce ? void 0 : params.nonceLength, "nonce");
      }
      const tagl = params.tagLength;
      const aadStart = params.nonceLength !== void 0 ? 1 : 0;
      if (!params.withAAD) {
        for (let i = aadStart; i < args.length; i++)
          if (isBytes(args[i]))
            throw new Error("AAD not supported");
      }
      if (params.withAAD && args[aadStart] !== void 0)
        abytes(args[aadStart], void 0, "AAD");
      const cipher = constructor(key, ...args);
      const checkOutput = (fnLength, output) => {
        if (output !== void 0) {
          if (fnLength !== 2)
            throw new Error("cipher output not supported");
          abytes(output, void 0, "output");
        }
      };
      let called = false;
      const wrCipher = {
        encrypt(data, output) {
          if (called)
            throw new Error("cannot encrypt() twice with same key + nonce");
          called = true;
          abytes(data, void 0, "data");
          checkOutput(cipher.encrypt.length, output);
          return cipher.encrypt(data, output);
        },
        decrypt(data, output) {
          abytes(data, void 0, "data");
          if (tagl && data.length < tagl)
            throw new Error('"ciphertext" expected length >= tagLength=' + tagl);
          checkOutput(cipher.decrypt.length, output);
          return cipher.decrypt(data, output);
        }
      };
      return wrCipher;
    }
    Object.assign(wrappedCipher, params);
    return wrappedCipher;
  };
  function getOutput(expectedLength, out, onlyAligned = true) {
    if (out === void 0)
      return new Uint8Array(expectedLength);
    abytes(out, expectedLength, "output");
    if (onlyAligned && !isAligned32(out))
      throw new Error("invalid output, must be aligned");
    return out;
  }
  function u64Lengths(dataLength, aadLength, isLE2) {
    anumber(dataLength);
    anumber(aadLength);
    abool(isLE2);
    const num = new Uint8Array(16);
    const view = createView(num);
    view.setBigUint64(0, BigInt(aadLength), isLE2);
    view.setBigUint64(8, BigInt(dataLength), isLE2);
    return num;
  }
  function isAligned32(bytes) {
    return bytes.byteOffset % 4 === 0;
  }
  function copyBytes(bytes) {
    return Uint8Array.from(abytes(bytes));
  }

  // node_modules/@noble/ciphers/_polyval.js
  var BLOCK_SIZE = 16;
  var ZEROS16 = /* @__PURE__ */ new Uint8Array(16);
  var ZEROS32 = /* @__PURE__ */ u32(ZEROS16);
  var POLY = 225;
  var mul2 = (s0, s1, s2, s3) => {
    const hiBit = s3 & 1;
    return {
      s3: s2 << 31 | s3 >>> 1,
      s2: s1 << 31 | s2 >>> 1,
      s1: s0 << 31 | s1 >>> 1,
      // NIST SP 800-38D §6.3 applies `V >> 1` and XORs R on carry. In this
      // 4x32-bit split, R = 0xe1 || 0^120 lives in the top byte of s0.
      s0: s0 >>> 1 ^ POLY << 24 & -(hiBit & 1)
      // reduce % poly
    };
  };
  var swapLE = (n) => (n >>> 0 & 255) << 24 | (n >>> 8 & 255) << 16 | (n >>> 16 & 255) << 8 | n >>> 24 & 255 | 0;
  var estimateWindow = (bytes) => {
    if (bytes > 64 * 1024)
      return 8;
    if (bytes > 1024)
      return 4;
    return 2;
  };
  var GHASH = class {
    blockLen = BLOCK_SIZE;
    outputLen = BLOCK_SIZE;
    s0 = 0;
    s1 = 0;
    s2 = 0;
    s3 = 0;
    finished = false;
    destroyed = false;
    t;
    W;
    windowSize;
    // We select bits per window adaptively based on expectedLength
    constructor(key, expectedLength) {
      abytes(key, 16, "key");
      key = copyBytes(key);
      const kView = createView(key);
      let k0 = kView.getUint32(0, false);
      let k1 = kView.getUint32(4, false);
      let k2 = kView.getUint32(8, false);
      let k3 = kView.getUint32(12, false);
      const doubles = [];
      for (let i = 0; i < 128; i++) {
        doubles.push({ s0: swapLE(k0), s1: swapLE(k1), s2: swapLE(k2), s3: swapLE(k3) });
        ({ s0: k0, s1: k1, s2: k2, s3: k3 } = mul2(k0, k1, k2, k3));
      }
      const W = estimateWindow(expectedLength || 1024);
      if (![1, 2, 4, 8].includes(W))
        throw new Error("ghash: invalid window size, expected 2, 4 or 8");
      this.W = W;
      const bits = 128;
      const windows = bits / W;
      const windowSize = this.windowSize = 2 ** W;
      const items = [];
      for (let w = 0; w < windows; w++) {
        for (let byte = 0; byte < windowSize; byte++) {
          let s0 = 0, s1 = 0, s2 = 0, s3 = 0;
          for (let j = 0; j < W; j++) {
            const bit = byte >>> W - j - 1 & 1;
            if (!bit)
              continue;
            const { s0: d0, s1: d1, s2: d2, s3: d3 } = doubles[W * w + j];
            s0 ^= d0, s1 ^= d1, s2 ^= d2, s3 ^= d3;
          }
          items.push({ s0, s1, s2, s3 });
        }
      }
      this.t = items;
    }
    _updateBlock(s0, s1, s2, s3) {
      s0 ^= this.s0, s1 ^= this.s1, s2 ^= this.s2, s3 ^= this.s3;
      const { W, t, windowSize } = this;
      let o0 = 0, o1 = 0, o2 = 0, o3 = 0;
      const mask = (1 << W) - 1;
      let w = 0;
      for (const num of [s0, s1, s2, s3]) {
        for (let bytePos = 0; bytePos < 4; bytePos++) {
          const byte = num >>> 8 * bytePos & 255;
          for (let bitPos = 8 / W - 1; bitPos >= 0; bitPos--) {
            const bit = byte >>> W * bitPos & mask;
            const { s0: e0, s1: e1, s2: e2, s3: e3 } = t[w * windowSize + bit];
            o0 ^= e0, o1 ^= e1, o2 ^= e2, o3 ^= e3;
            w += 1;
          }
        }
      }
      this.s0 = o0;
      this.s1 = o1;
      this.s2 = o2;
      this.s3 = o3;
    }
    update(data) {
      aexists(this);
      abytes(data);
      data = copyBytes(data);
      const b32 = u32(data);
      const blocks = Math.floor(data.length / BLOCK_SIZE);
      const left = data.length % BLOCK_SIZE;
      for (let i = 0; i < blocks; i++) {
        this._updateBlock(swap8IfBE(b32[i * 4 + 0]), swap8IfBE(b32[i * 4 + 1]), swap8IfBE(b32[i * 4 + 2]), swap8IfBE(b32[i * 4 + 3]));
      }
      if (left) {
        ZEROS16.set(data.subarray(blocks * BLOCK_SIZE));
        this._updateBlock(swap8IfBE(ZEROS32[0]), swap8IfBE(ZEROS32[1]), swap8IfBE(ZEROS32[2]), swap8IfBE(ZEROS32[3]));
        clean(ZEROS32);
      }
      return this;
    }
    destroy() {
      this.destroyed = true;
      const { t } = this;
      for (const elm of t) {
        elm.s0 = 0, elm.s1 = 0, elm.s2 = 0, elm.s3 = 0;
      }
    }
    digestInto(out) {
      aexists(this);
      aoutput32(out, this);
      this.finished = true;
      const { s0, s1, s2, s3 } = this;
      const o32 = u32(out);
      o32[0] = s0;
      o32[1] = s1;
      o32[2] = s2;
      o32[3] = s3;
      if (!isLE)
        swap32IfBE(o32.subarray(0, BLOCK_SIZE / 4));
    }
    digest() {
      const res = new Uint8Array(BLOCK_SIZE);
      this.digestInto(res);
      this.destroy();
      return res;
    }
  };
  var ghash = /* @__PURE__ */ wrapMacConstructor(16, (key, expectedLength) => new GHASH(key, expectedLength), (msg) => [msg.length]);

  // node_modules/@noble/ciphers/aes.js
  var BLOCK_SIZE2 = 16;
  var BLOCK_SIZE32 = 4;
  var EMPTY_BLOCK = /* @__PURE__ */ new Uint8Array(BLOCK_SIZE2);
  var POLY2 = 283;
  function validateKeyLength(key) {
    if (![16, 24, 32].includes(key.length))
      throw new Error('"aes key" expected Uint8Array of length 16/24/32, got length=' + key.length);
  }
  function mul22(n) {
    return n << 1 ^ POLY2 & -(n >> 7);
  }
  function mul(a, b) {
    let res = 0;
    for (; b > 0; b >>= 1) {
      res ^= a & -(b & 1);
      a = mul22(a);
    }
    return res;
  }
  var sbox = /* @__PURE__ */ (() => {
    const t = new Uint8Array(256);
    for (let i = 0, x = 1; i < 256; i++, x ^= mul22(x))
      t[i] = x;
    const box = new Uint8Array(256);
    box[0] = 99;
    for (let i = 0; i < 255; i++) {
      let x = t[255 - i];
      x |= x << 8;
      box[t[i]] = (x ^ x >> 4 ^ x >> 5 ^ x >> 6 ^ x >> 7 ^ 99) & 255;
    }
    clean(t);
    return box;
  })();
  var rotr32_8 = (n) => n << 24 | n >>> 8;
  var rotl32_8 = (n) => n << 8 | n >>> 24;
  function genTtable(sbox2, fn) {
    if (sbox2.length !== 256)
      throw new Error("wrong sbox length");
    const T0 = new Uint32Array(256).map((_, j) => fn(sbox2[j]));
    const T1 = T0.map(rotl32_8);
    const T2 = T1.map(rotl32_8);
    const T3 = T2.map(rotl32_8);
    const T01 = new Uint32Array(256 * 256);
    const T23 = new Uint32Array(256 * 256);
    const sbox22 = new Uint16Array(256 * 256);
    for (let i = 0; i < 256; i++) {
      for (let j = 0; j < 256; j++) {
        const idx = i * 256 + j;
        T01[idx] = T0[i] ^ T1[j];
        T23[idx] = T2[i] ^ T3[j];
        sbox22[idx] = sbox2[i] << 8 | sbox2[j];
      }
    }
    return { sbox: sbox2, sbox2: sbox22, T0, T1, T2, T3, T01, T23 };
  }
  var tableEncoding = /* @__PURE__ */ genTtable(sbox, (s) => mul(s, 3) << 24 | s << 16 | s << 8 | mul(s, 2));
  var xPowers = /* @__PURE__ */ (() => {
    const p = new Uint8Array(16);
    for (let i = 0, x = 1; i < 16; i++, x = mul22(x))
      p[i] = x;
    return p;
  })();
  function expandKeyLE(key) {
    abytes(key);
    const len = key.length;
    validateKeyLength(key);
    const { sbox2 } = tableEncoding;
    const toClean = [];
    if (!isLE || !isAligned32(key))
      toClean.push(key = copyBytes(key));
    const k32 = swap32IfBE(u32(key));
    const Nk = k32.length;
    const subByte = (n) => applySbox(sbox2, n, n, n, n);
    const xk = new Uint32Array(len + 28);
    xk.set(k32);
    for (let i = Nk; i < xk.length; i++) {
      let t = xk[i - 1];
      if (i % Nk === 0)
        t = subByte(rotr32_8(t)) ^ xPowers[i / Nk - 1];
      else if (Nk > 6 && i % Nk === 4)
        t = subByte(t);
      xk[i] = xk[i - Nk] ^ t;
    }
    clean(...toClean);
    return xk;
  }
  function apply0123(T01, T23, s0, s1, s2, s3) {
    return T01[s0 << 8 & 65280 | s1 >>> 8 & 255] ^ T23[s2 >>> 8 & 65280 | s3 >>> 24 & 255];
  }
  function applySbox(sbox2, s0, s1, s2, s3) {
    return sbox2[s0 & 255 | s1 & 65280] | sbox2[s2 >>> 16 & 255 | s3 >>> 16 & 65280] << 16;
  }
  function encrypt(xk, s0, s1, s2, s3) {
    const { sbox2, T01, T23 } = tableEncoding;
    let k = 0;
    s0 ^= xk[k++], s1 ^= xk[k++], s2 ^= xk[k++], s3 ^= xk[k++];
    const rounds = xk.length / 4 - 2;
    for (let i = 0; i < rounds; i++) {
      const t02 = xk[k++] ^ apply0123(T01, T23, s0, s1, s2, s3);
      const t12 = xk[k++] ^ apply0123(T01, T23, s1, s2, s3, s0);
      const t22 = xk[k++] ^ apply0123(T01, T23, s2, s3, s0, s1);
      const t32 = xk[k++] ^ apply0123(T01, T23, s3, s0, s1, s2);
      s0 = t02, s1 = t12, s2 = t22, s3 = t32;
    }
    const t0 = xk[k++] ^ applySbox(sbox2, s0, s1, s2, s3);
    const t1 = xk[k++] ^ applySbox(sbox2, s1, s2, s3, s0);
    const t2 = xk[k++] ^ applySbox(sbox2, s2, s3, s0, s1);
    const t3 = xk[k++] ^ applySbox(sbox2, s3, s0, s1, s2);
    return { s0: t0, s1: t1, s2: t2, s3: t3 };
  }
  function ctr32(xk, isLE2, nonce, src, dst) {
    abytes(nonce, BLOCK_SIZE2, "nonce");
    abytes(src);
    dst = getOutput(src.length, dst);
    const ctr = nonce;
    const c32 = u32(ctr);
    const view = createView(ctr);
    const src32 = u32(src);
    const dst32 = u32(dst);
    const ctrPos = isLE2 ? 0 : 12;
    const srcLen = src.length;
    let ctrNum = view.getUint32(ctrPos, isLE2);
    for (let i = 0; i + 4 <= src32.length; i += 4) {
      const { s0, s1, s2, s3 } = encrypt(xk, swap8IfBE(c32[0]), swap8IfBE(c32[1]), swap8IfBE(c32[2]), swap8IfBE(c32[3]));
      dst32[i + 0] = src32[i + 0] ^ swap8IfBE(s0);
      dst32[i + 1] = src32[i + 1] ^ swap8IfBE(s1);
      dst32[i + 2] = src32[i + 2] ^ swap8IfBE(s2);
      dst32[i + 3] = src32[i + 3] ^ swap8IfBE(s3);
      ctrNum = ctrNum + 1 >>> 0;
      view.setUint32(ctrPos, ctrNum, isLE2);
    }
    const start = BLOCK_SIZE2 * Math.floor(src32.length / BLOCK_SIZE32);
    if (start < srcLen) {
      const { s0, s1, s2, s3 } = encrypt(xk, swap8IfBE(c32[0]), swap8IfBE(c32[1]), swap8IfBE(c32[2]), swap8IfBE(c32[3]));
      const b32 = new Uint32Array([s0, s1, s2, s3]);
      swap32IfBE(b32);
      const buf = u8(b32);
      for (let i = start, pos = 0; i < srcLen; i++, pos++)
        dst[i] = src[i] ^ buf[pos];
      clean(b32);
    }
    return dst;
  }
  function computeTag(fn, isLE2, key, data, AAD) {
    const aadLength = AAD ? AAD.length : 0;
    const h = fn.create(key, data.length + aadLength);
    if (AAD)
      h.update(AAD);
    const num = u64Lengths(8 * data.length, 8 * aadLength, isLE2);
    h.update(data);
    h.update(num);
    const res = h.digest();
    clean(num);
    return res;
  }
  var gcm = /* @__PURE__ */ wrapCipher({ blockSize: 16, nonceLength: 12, tagLength: 16, withAAD: true, varSizeNonce: true }, function aesgcm(key, nonce, AAD) {
    if (nonce.length < 8)
      throw new Error("aes/gcm: invalid nonce length");
    const tagLength = 16;
    function _computeTag(authKey, tagMask, data) {
      const tag = computeTag(ghash, false, authKey, data, AAD);
      for (let i = 0; i < tagMask.length; i++)
        tag[i] ^= tagMask[i];
      return tag;
    }
    function deriveKeys() {
      const xk = expandKeyLE(key);
      const authKey = EMPTY_BLOCK.slice();
      const counter = EMPTY_BLOCK.slice();
      ctr32(xk, false, counter, counter, authKey);
      if (nonce.length === 12) {
        counter.set(nonce);
      } else {
        const nonceLen = EMPTY_BLOCK.slice();
        const view = createView(nonceLen);
        view.setBigUint64(8, BigInt(nonce.length * 8), false);
        const g2 = ghash.create(authKey).update(nonce).update(nonceLen);
        g2.digestInto(counter);
        g2.destroy();
      }
      const tagMask = ctr32(xk, false, counter, EMPTY_BLOCK);
      return { xk, authKey, counter, tagMask };
    }
    return {
      encrypt(plaintext) {
        const { xk, authKey, counter, tagMask } = deriveKeys();
        const out = new Uint8Array(plaintext.length + tagLength);
        const toClean = [xk, authKey, counter, tagMask];
        if (!isAligned32(plaintext))
          toClean.push(plaintext = copyBytes(plaintext));
        ctr32(xk, false, counter, plaintext, out.subarray(0, plaintext.length));
        const tag = _computeTag(authKey, tagMask, out.subarray(0, out.length - tagLength));
        toClean.push(tag);
        out.set(tag, plaintext.length);
        clean(...toClean);
        return out;
      },
      decrypt(ciphertext) {
        const { xk, authKey, counter, tagMask } = deriveKeys();
        const toClean = [xk, authKey, tagMask, counter];
        if (!isAligned32(ciphertext))
          toClean.push(ciphertext = copyBytes(ciphertext));
        const data = ciphertext.subarray(0, -tagLength);
        const passedTag = ciphertext.subarray(-tagLength);
        const tag = _computeTag(authKey, tagMask, data);
        toClean.push(tag);
        if (!equalBytes(tag, passedTag)) {
          clean(...toClean);
          throw new Error("aes-gcm: invalid tag");
        }
        const out = ctr32(xk, false, counter, data);
        clean(...toClean);
        return out;
      }
    };
  });

  // node_modules/@noble/hashes/_u64.js
  var fromNumH = (n) => n / 2 ** 32 | 0;
  var fromNumL = (n) => n >>> 0;
  function setU64FromNum(view, byteOffset, n, isLE2) {
    const h = fromNumH(n);
    const l = fromNumL(n);
    view.setUint32(byteOffset, isLE2 ? l : h, isLE2);
    view.setUint32(byteOffset + 4, isLE2 ? h : l, isLE2);
  }

  // node_modules/@noble/hashes/utils.js
  function isBytes2(a) {
    return a instanceof Uint8Array || ArrayBuffer.isView(a) && a.constructor.name === "Uint8Array" && "BYTES_PER_ELEMENT" in a && a.BYTES_PER_ELEMENT === 1;
  }
  var atitle2 = (title) => title ? `"${title}" ` : "";
  function anumber2(n, title = "") {
    if (typeof n !== "number")
      throw new TypeError(atitle2(title) + "expected number, got " + typeof n);
    if (!Number.isSafeInteger(n) || n < 0)
      throw new RangeError(atitle2(title) + "expected integer >= 0, got " + n);
    return n;
  }
  function abytes2(value, length, title = "") {
    if (isBytes2(value) && (length === void 0 || value.length === length))
      return value;
    if (length !== void 0)
      anumber2(length, "length");
    const bytes = isBytes2(value);
    const ofLen = length !== void 0 ? ` of length ${length}` : "";
    const got = bytes ? `length=${value.length}` : `type=${typeof value}`;
    const message = atitle2(title) + "expected Uint8Array" + ofLen + ", got " + got;
    if (!bytes)
      throw new TypeError(message);
    throw new RangeError(message);
  }
  function ahash(h) {
    if (typeof h !== "function" || typeof h.create !== "function")
      throw new TypeError("expected hash wrapped by utils.createHasher");
    anumber2(h.outputLen);
    anumber2(h.blockLen);
    if (h.outputLen < 1 || h.blockLen < 1)
      throw new Error("hash blockLen / outputLen must be >= 1");
  }
  var aobject = (value, label) => {
    if (value === null || typeof value !== "object" || Array.isArray(value))
      throw new TypeError((label === "object" ? "" : `"${label}" `) + "expected object, got type=" + typeof value);
  };
  var aopts = (value, label) => {
    aobject(value, label);
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null)
      throw new TypeError(`"${label}" expected plain object`);
    if (Object.hasOwn(value, "__proto__"))
      throw new TypeError(`"${label}.__proto__" is not allowed`);
  };
  function aexists2(instance, checkFinished = true) {
    if (instance.destroyed)
      throw new Error("hash was destroyed");
    if (checkFinished && instance.finished)
      throw new Error("digest() was already called");
  }
  function aoutput2(out, instance) {
    abytes2(out, void 0, "output");
    const min = instance.outputLen;
    if (!(out.length >= min)) {
      throw new RangeError('"output" expected length >= ' + min);
    }
  }
  function clean2(...arrays) {
    for (let i = 0; i < arrays.length; i++) {
      arrays[i].fill(0);
    }
  }
  function createView2(arr) {
    return new DataView(arr.buffer, arr.byteOffset, arr.byteLength);
  }
  function rotr(word, shift) {
    return word << 32 - shift | word >>> shift;
  }
  var hasHexBuiltin = /* @__PURE__ */ (() => (
    // @ts-ignore
    typeof Uint8Array.from([]).toHex === "function" && typeof Uint8Array.fromHex === "function"
  ))();
  var hexes = /* @__PURE__ */ Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
  function bytesToHex(bytes) {
    abytes2(bytes);
    if (hasHexBuiltin)
      return bytes.toHex();
    let hex = "";
    for (let i = 0; i < bytes.length; i++) {
      hex += hexes[bytes[i]];
    }
    return hex;
  }
  function asciiToBase16(ch) {
    return ch >= 48 && ch <= 57 ? ch - 48 : ch >= 65 && ch <= 70 ? ch - (65 - 10) : ch >= 97 && ch <= 102 ? ch - (97 - 10) : void 0;
  }
  function hexToBytes(hex) {
    if (typeof hex !== "string")
      throw new TypeError("hex string expected, got " + typeof hex);
    if (hasHexBuiltin) {
      try {
        return Uint8Array.fromHex(hex);
      } catch (error) {
        if (error instanceof SyntaxError)
          throw new RangeError(error.message);
        throw error;
      }
    }
    const hl = hex.length;
    const al = hl / 2;
    if (hl % 2)
      throw new RangeError("hex string expected, got unpadded hex of length " + hl);
    const array = new Uint8Array(al);
    for (let ai = 0, hi = 0; ai < al; ai++, hi += 2) {
      const n1 = asciiToBase16(hex.charCodeAt(hi));
      const n2 = asciiToBase16(hex.charCodeAt(hi + 1));
      if (n1 === void 0 || n2 === void 0) {
        const char = hex[hi] + hex[hi + 1];
        throw new RangeError('hex string expected, got non-hex character "' + char + '" at index ' + hi);
      }
      array[ai] = n1 * 16 + n2;
    }
    return array;
  }
  function checkOpts(defaults, opts, title = "opts") {
    aopts(defaults, "defaults");
    if (opts !== void 0)
      aopts(opts, title);
    const merged = Object.assign(/* @__PURE__ */ Object.create(null), defaults, opts);
    return merged;
  }
  function createHasher(hashCons, info = {}) {
    if (typeof hashCons !== "function")
      throw new TypeError('"hashCons" expected function, got type=' + typeof hashCons);
    info = checkOpts({}, info, "info");
    const hashC = (msg, opts) => hashCons(opts).update(msg).digest();
    const tmp = hashCons(void 0);
    hashC.outputLen = tmp.outputLen;
    hashC.blockLen = tmp.blockLen;
    hashC.canXOF = tmp.canXOF;
    hashC.create = (opts) => hashCons(opts);
    Object.assign(hashC, info);
    return Object.freeze(hashC);
  }
  function randomBytes(bytesLength = 32) {
    anumber2(bytesLength, "bytesLength");
    const cr = typeof globalThis === "object" ? globalThis.crypto : null;
    if (typeof cr?.getRandomValues !== "function")
      throw new Error("crypto.getRandomValues must be defined");
    if (bytesLength > 65536)
      throw new RangeError(`"bytesLength" expected <= 65536, got ${bytesLength}`);
    return cr.getRandomValues(new Uint8Array(bytesLength));
  }
  var oidNist = (suffix) => ({
    // Current NIST hashAlgs suffixes used here fit in one DER subidentifier octet.
    // Larger suffix values would need base-128 OID encoding and a different length byte.
    oid: Uint8Array.from([6, 9, 96, 134, 72, 1, 101, 3, 4, 2, suffix])
  });

  // node_modules/@noble/hashes/_md.js
  function Chi(a, b, c) {
    return a & b ^ ~a & c;
  }
  function Maj(a, b, c) {
    return a & b ^ a & c ^ b & c;
  }
  var HashMD = class {
    blockLen;
    outputLen;
    canXOF = false;
    padOffset;
    isLE;
    // For partial updates less than block size
    buffer;
    view;
    finished = false;
    length = 0;
    pos = 0;
    destroyed = false;
    constructor(blockLen, outputLen, padOffset, isLE2) {
      this.blockLen = blockLen;
      this.outputLen = outputLen;
      this.padOffset = padOffset;
      this.isLE = isLE2;
      this.buffer = new Uint8Array(blockLen);
      this.view = createView2(this.buffer);
    }
    update(data) {
      aexists2(this);
      abytes2(data);
      const { view, buffer, blockLen } = this;
      const len = data.length;
      let processed = false;
      for (let pos = 0; pos < len; ) {
        const take = Math.min(blockLen - this.pos, len - pos);
        if (take === blockLen) {
          const dataView = createView2(data);
          for (; blockLen <= len - pos; pos += blockLen)
            this.process(dataView, pos);
          processed = true;
          continue;
        }
        buffer.set(pos === 0 && take === len ? data : data.subarray(pos, pos + take), this.pos);
        this.pos += take;
        pos += take;
        if (this.pos === blockLen) {
          this.process(view, 0);
          this.pos = 0;
          processed = true;
        }
      }
      this.length += data.length;
      if (processed)
        this.roundClean();
      return this;
    }
    digestInto(out) {
      aexists2(this);
      aoutput2(out, this);
      this.finished = true;
      const { buffer, view, blockLen, isLE: isLE2 } = this;
      let { pos } = this;
      buffer[pos++] = 128;
      buffer.fill(0, pos);
      if (this.padOffset > blockLen - pos) {
        this.process(view, 0);
        buffer.fill(0);
      }
      setU64FromNum(view, blockLen - 8, this.length * 8, isLE2);
      this.process(view, 0);
      this.roundClean();
      const oview = out === buffer ? view : createView2(out);
      const len = this.outputLen;
      const outLen = len / 4;
      const state = this.get();
      if (len % 4 || outLen > state.length)
        throw new Error("invalid outputLen");
      for (let i = 0; i < outLen; i++)
        oview.setUint32(4 * i, state[i], isLE2);
    }
    digest() {
      const { buffer, outputLen } = this;
      this.digestInto(buffer);
      const res = buffer.slice(0, outputLen);
      this.destroy();
      return res;
    }
    _cloneIntoMeta(to) {
      const { buffer, length, finished, destroyed, pos } = this;
      to.destroyed = destroyed;
      to.finished = finished;
      to.length = length;
      to.pos = pos;
      if (pos)
        to.buffer.set(buffer);
      return to;
    }
    clone() {
      return this._cloneInto();
    }
  };
  var SHA256_IV = /* @__PURE__ */ Uint32Array.from([
    1779033703,
    3144134277,
    1013904242,
    2773480762,
    1359893119,
    2600822924,
    528734635,
    1541459225
  ]);

  // node_modules/@noble/hashes/sha2.js
  var SHA256_K = /* @__PURE__ */ Uint32Array.from([
    1116352408,
    1899447441,
    3049323471,
    3921009573,
    961987163,
    1508970993,
    2453635748,
    2870763221,
    3624381080,
    310598401,
    607225278,
    1426881987,
    1925078388,
    2162078206,
    2614888103,
    3248222580,
    3835390401,
    4022224774,
    264347078,
    604807628,
    770255983,
    1249150122,
    1555081692,
    1996064986,
    2554220882,
    2821834349,
    2952996808,
    3210313671,
    3336571891,
    3584528711,
    113926993,
    338241895,
    666307205,
    773529912,
    1294757372,
    1396182291,
    1695183700,
    1986661051,
    2177026350,
    2456956037,
    2730485921,
    2820302411,
    3259730800,
    3345764771,
    3516065817,
    3600352804,
    4094571909,
    275423344,
    430227734,
    506948616,
    659060556,
    883997877,
    958139571,
    1322822218,
    1537002063,
    1747873779,
    1955562222,
    2024104815,
    2227730452,
    2361852424,
    2428436474,
    2756734187,
    3204031479,
    3329325298
  ]);
  var SHA256_W = /* @__PURE__ */ new Uint32Array(64);
  var SHA2_32B = class extends HashMD {
    // We cannot use array here since array allows indexing by variable
    // which means optimizer/compiler cannot use registers.
    // Numeric initializers matter: starting the fields as `undefined` changes
    // V8's field representation and makes sha256 3x slower (measured).
    A = 0;
    B = 0;
    C = 0;
    D = 0;
    E = 0;
    F = 0;
    G = 0;
    H = 0;
    constructor(outputLen, IV) {
      super(64, outputLen, 8, false);
      this.A = IV[0] | 0;
      this.B = IV[1] | 0;
      this.C = IV[2] | 0;
      this.D = IV[3] | 0;
      this.E = IV[4] | 0;
      this.F = IV[5] | 0;
      this.G = IV[6] | 0;
      this.H = IV[7] | 0;
    }
    get() {
      const { A, B, C, D, E, F, G, H } = this;
      return [A, B, C, D, E, F, G, H];
    }
    // prettier-ignore
    set(A, B, C, D, E, F, G, H) {
      this.A = A | 0;
      this.B = B | 0;
      this.C = C | 0;
      this.D = D | 0;
      this.E = E | 0;
      this.F = F | 0;
      this.G = G | 0;
      this.H = H | 0;
    }
    _cloneInto(to) {
      (to ||= new this.constructor()).set(...this.get());
      return this._cloneIntoMeta(to);
    }
    process(view, offset) {
      for (let i = 0; i < 16; i++, offset += 4)
        SHA256_W[i] = view.getUint32(offset, false);
      for (let i = 16; i < 64; i++) {
        const W15 = SHA256_W[i - 15];
        const W2 = SHA256_W[i - 2];
        const s0 = rotr(W15, 7) ^ rotr(W15, 18) ^ W15 >>> 3;
        const s1 = rotr(W2, 17) ^ rotr(W2, 19) ^ W2 >>> 10;
        SHA256_W[i] = s1 + SHA256_W[i - 7] + s0 + SHA256_W[i - 16] | 0;
      }
      let { A, B, C, D, E, F, G, H } = this;
      for (let i = 0; i < 64; i++) {
        const sigma1 = rotr(E, 6) ^ rotr(E, 11) ^ rotr(E, 25);
        const T1 = H + sigma1 + Chi(E, F, G) + SHA256_K[i] + SHA256_W[i] | 0;
        const sigma0 = rotr(A, 2) ^ rotr(A, 13) ^ rotr(A, 22);
        const T2 = sigma0 + Maj(A, B, C) | 0;
        H = G;
        G = F;
        F = E;
        E = D + T1 | 0;
        D = C;
        C = B;
        B = A;
        A = T1 + T2 | 0;
      }
      A = A + this.A | 0;
      B = B + this.B | 0;
      C = C + this.C | 0;
      D = D + this.D | 0;
      E = E + this.E | 0;
      F = F + this.F | 0;
      G = G + this.G | 0;
      H = H + this.H | 0;
      this.set(A, B, C, D, E, F, G, H);
    }
    roundClean() {
      clean2(SHA256_W);
    }
    destroy() {
      this.destroyed = true;
      this.set(0, 0, 0, 0, 0, 0, 0, 0);
      clean2(this.buffer);
    }
  };
  var _SHA256 = class extends SHA2_32B {
    constructor() {
      super(32, SHA256_IV);
    }
  };
  var sha256 = /* @__PURE__ */ createHasher(
    () => new _SHA256(),
    /* @__PURE__ */ oidNist(1)
  );

  // node_modules/@noble/curves/utils.js
  function aarray(item, title, inner = () => {
  }) {
    if (!Array.isArray(item))
      throw new TypeError(`"${title}" expected array, got type=${typeof item}`);
    for (let i = 0; i < item.length; i++)
      inner(item[i], `${title}[${i}]`);
    return item;
  }
  var abytes3 = (value, length, title) => abytes2(value, length, title);
  var anumber3 = anumber2;
  function aobject2(value, title = "object") {
    if (value === null || typeof value !== "object" || Array.isArray(value))
      throw new TypeError(title === "object" ? "expected valid options object" : `"${title}" expected object, got type=${typeof value}`);
    return value;
  }
  function afunction(value, title) {
    if (typeof value !== "function")
      throw new TypeError(`"${title}" is invalid: expected function, got ${typeof value}`);
    return value;
  }
  var bytesToHex2 = bytesToHex;
  var hexToBytes2 = (hex) => hexToBytes(hex);
  var isBytes3 = isBytes2;
  var randomBytes2 = (bytesLength) => randomBytes(bytesLength);
  var _0n = /* @__PURE__ */ BigInt(0);
  var _1n = /* @__PURE__ */ BigInt(1);
  var atitle3 = (title) => title ? `"${title}" ` : "";
  function abool2(value, title = "") {
    if (typeof value !== "boolean")
      throw new TypeError(atitle3(title) + "expected boolean, got type=" + typeof value);
    return value;
  }
  function abignumber(n) {
    if (typeof n === "bigint") {
      if (!isPosBig(n))
        throw new RangeError("positive bigint expected, got " + n);
    } else
      anumber3(n);
    return n;
  }
  function asafenumber(value, title = "") {
    if (typeof value !== "number") {
      const prefix = title && `"${title}" `;
      throw new TypeError(prefix + "expected number, got type=" + typeof value);
    }
    if (!Number.isSafeInteger(value)) {
      const prefix = title && `"${title}" `;
      throw new RangeError(prefix + "expected safe integer, got " + value);
    }
  }
  function hexToNumber(hex) {
    if (typeof hex !== "string")
      throw new TypeError("hex string expected, got " + typeof hex);
    return hex === "" ? _0n : BigInt("0x" + hex);
  }
  function bytesToNumberBE(bytes) {
    return hexToNumber(bytesToHex(bytes));
  }
  function bytesToNumberLE(bytes) {
    return hexToNumber(bytesToHex(copyBytes2(abytes2(bytes)).reverse()));
  }
  function numberToBytesBE(n, len) {
    anumber2(len);
    if (len === 0)
      throw new Error("zero output length is invalid");
    n = abignumber(n);
    const expectedLen = len * 2;
    const hex = n.toString(16);
    if (hex.length > expectedLen)
      throw new RangeError("number is too large");
    return hexToBytes(hex.padStart(expectedLen, "0"));
  }
  function numberToBytesLE(n, len) {
    return numberToBytesBE(n, len).reverse();
  }
  function copyBytes2(bytes) {
    return Uint8Array.from(abytes3(bytes));
  }
  function isPosBig(n) {
    return typeof n === "bigint" && _0n <= n;
  }
  function inRange(n, min, max) {
    return isPosBig(n) && isPosBig(min) && isPosBig(max) && min <= n && n < max;
  }
  function aInRange(title, n, min, max) {
    if (!inRange(n, min, max))
      throw new RangeError("expected valid " + title + ": " + min + " <= n < " + max + ", got " + n);
  }
  function bitLen(n) {
    if (n < _0n)
      throw new Error("expected non-negative bigint, got " + n);
    return n === _0n ? 0 : n.toString(2).length;
  }
  var bitMask = (n) => {
    asafenumber(n, "n");
    return (_1n << BigInt(n)) - _1n;
  };
  function validateObject(object, fields = {}, optFields = {}, title = "object") {
    aobject2(object, title);
    aobject2(fields, "fields");
    aobject2(optFields, "optFields");
    function checkField(fieldName, expectedType, isOpt) {
      const label = title === "object" ? `param "${String(fieldName)}"` : `"${title}.${String(fieldName)}"`;
      const val = object[fieldName];
      if (!Object.hasOwn(object, fieldName) && (isOpt ? val !== void 0 : expectedType !== "function")) {
        throw new TypeError(`${label} is invalid: expected own property`);
      }
      if (isOpt && val === void 0)
        return;
      const current = typeof val;
      if (current !== expectedType || val === null)
        throw new TypeError(`${label} is invalid: expected ${expectedType}, got ${current}`);
    }
    const iter = (f, isOpt) => Object.entries(f).forEach(([k, v]) => checkField(k, v, isOpt));
    iter(fields, false);
    iter(optFields, true);
  }

  // node_modules/@noble/curves/abstract/modular.js
  var _0n2 = /* @__PURE__ */ BigInt(0);
  var _1n2 = /* @__PURE__ */ BigInt(1);
  var _2n = /* @__PURE__ */ BigInt(2);
  var _3n = /* @__PURE__ */ BigInt(3);
  var _4n = /* @__PURE__ */ BigInt(4);
  var _5n = /* @__PURE__ */ BigInt(5);
  var _7n = /* @__PURE__ */ BigInt(7);
  var _8n = /* @__PURE__ */ BigInt(8);
  var _9n = /* @__PURE__ */ BigInt(9);
  var _15n = /* @__PURE__ */ BigInt(15);
  var _16n = /* @__PURE__ */ BigInt(16);
  var POW_WINDOWED_MIN = /* @__PURE__ */ BigInt("0x10000000000000000");
  function mod(a, b) {
    if (b <= _0n2)
      throw new Error("mod: expected positive modulus, got " + b);
    const result = a % b;
    return result >= _0n2 ? result : b + result;
  }
  function pow(num, power, modulo) {
    if (modulo <= _1n2)
      throw new Error("pow: expected modulus > 1, got " + modulo);
    if (typeof power !== "bigint")
      throw new TypeError("invalid exponent: expected bigint, got " + typeof power);
    if (power < _0n2)
      throw new Error("invalid exponent, negatives unsupported");
    if (power === _0n2)
      return _1n2;
    if (power === _1n2)
      return num;
    let d = num % modulo;
    if (d < _0n2)
      d += modulo;
    if (power < POW_WINDOWED_MIN) {
      let p2 = _1n2;
      while (power > _0n2) {
        if (power & _1n2)
          p2 = p2 * d % modulo;
        d = d * d % modulo;
        power >>= _1n2;
      }
      return p2;
    }
    const digits = [];
    while (power > _0n2) {
      digits.push(Number(power & _15n));
      power >>= _4n;
    }
    const table = new Array(16);
    table[0] = _1n2;
    table[1] = d;
    for (let i = 2; i < 16; i++)
      table[i] = table[i - 1] * d % modulo;
    let p = table[digits[digits.length - 1]];
    for (let w = digits.length - 2; w >= 0; w--) {
      p = p * p % modulo;
      p = p * p % modulo;
      p = p * p % modulo;
      p = p * p % modulo;
      const digit = digits[w];
      if (digit !== 0)
        p = p * table[digit] % modulo;
    }
    return p;
  }
  function pow2(x, power, modulo) {
    if (modulo <= _1n2)
      throw new Error("pow2: expected modulus > 1, got " + modulo);
    if (power < _0n2)
      throw new Error("pow2: expected non-negative exponent, got " + power);
    let res = x;
    while (power-- > _0n2) {
      res *= res;
      res %= modulo;
    }
    return res;
  }
  function invert(number, modulo) {
    if (number === _0n2)
      throw new Error("invert: expected non-zero number");
    if (modulo <= _1n2)
      throw new Error("invert: expected modulus > 1, got " + modulo);
    let a = mod(number, modulo);
    let b = modulo;
    let x = _0n2, u = _1n2;
    while (a !== _0n2) {
      const q = b / a;
      const r = b - a * q;
      const m = x - u * q;
      b = a, a = r, x = u, u = m;
    }
    const gcd = b;
    if (gcd !== _1n2)
      throw new Error("invert: does not exist");
    return mod(x, modulo);
  }
  function assertIsSquare(Fp, root, n) {
    const F = Fp;
    if (!F.eql(F.sqr(root), n))
      throw new Error("Cannot find square root");
  }
  function aoddModulus(order, fnName) {
    if ((order & _1n2) === _0n2)
      throw new Error(fnName + ": expected odd modulus, got " + order);
  }
  function sqrt3mod4(Fp, n) {
    const F = Fp;
    const p1div4 = (F.ORDER + _1n2) / _4n;
    const root = F.pow(n, p1div4);
    assertIsSquare(F, root, n);
    return root;
  }
  function sqrt5mod8(Fp, n) {
    const F = Fp;
    const p5div8 = (F.ORDER - _5n) / _8n;
    const n2 = F.mul(n, _2n);
    const v = F.pow(n2, p5div8);
    const nv = F.mul(n, v);
    const i = F.mul(F.mul(nv, _2n), v);
    const root = F.mul(nv, F.sub(i, F.ONE));
    assertIsSquare(F, root, n);
    return root;
  }
  function sqrt9mod16(P) {
    const Fp_ = Field(P);
    const tn = tonelliShanks(P);
    const c1 = tn(Fp_, Fp_.neg(Fp_.ONE));
    const c2 = tn(Fp_, c1);
    const c3 = tn(Fp_, Fp_.neg(c1));
    const c4 = (P + _7n) / _16n;
    return ((Fp, n) => {
      const F = Fp;
      let tv1 = F.pow(n, c4);
      let tv2 = F.mul(tv1, c1);
      const tv3 = F.mul(tv1, c2);
      const tv4 = F.mul(tv1, c3);
      const e1 = F.eql(F.sqr(tv2), n);
      const e2 = F.eql(F.sqr(tv3), n);
      tv1 = F.cmov(tv1, tv2, e1);
      tv2 = F.cmov(tv4, tv3, e2);
      const e3 = F.eql(F.sqr(tv2), n);
      const root = F.cmov(tv1, tv2, e3);
      assertIsSquare(F, root, n);
      return root;
    });
  }
  function tonelliShanks(P) {
    if (P < _3n)
      throw new Error("sqrt is not defined for small field");
    aoddModulus(P, "tonelliShanks");
    let Q = P - _1n2;
    let S = 0;
    while (Q % _2n === _0n2) {
      Q /= _2n;
      S++;
    }
    let Z = _2n;
    const _Fp = Field(P);
    while (FpLegendre(_Fp, Z) === 1) {
      if (Z++ > 1e3)
        throw new Error("Cannot find square root: probably non-prime P");
    }
    if (S === 1)
      return sqrt3mod4;
    let cc = _Fp.pow(Z, Q);
    const Q1div2 = (Q + _1n2) / _2n;
    return function tonelliSlow(Fp, n) {
      const F = Fp;
      if (F.is0(n))
        return n;
      if (FpLegendre(F, n) !== 1)
        throw new Error("Cannot find square root");
      let M = S;
      let c = F.mul(F.ONE, cc);
      let t = F.pow(n, Q);
      let R = F.pow(n, Q1div2);
      while (!F.eql(t, F.ONE)) {
        if (F.is0(t))
          throw new Error("Cannot find square root: probably non-prime P");
        let i = 1;
        let t_tmp = F.sqr(t);
        while (!F.eql(t_tmp, F.ONE)) {
          i++;
          t_tmp = F.sqr(t_tmp);
          if (i === M)
            throw new Error("Cannot find square root");
        }
        const exponent = _1n2 << BigInt(M - i - 1);
        const b = F.pow(c, exponent);
        M = i;
        c = F.sqr(b);
        t = F.mul(t, c);
        R = F.mul(R, b);
      }
      return R;
    };
  }
  function FpSqrt(P) {
    aoddModulus(P, "Fp.sqrt");
    if (P % _4n === _3n)
      return sqrt3mod4;
    if (P % _8n === _5n)
      return sqrt5mod8;
    if (P % _16n === _9n)
      return sqrt9mod16(P);
    return tonelliShanks(P);
  }
  var isNegativeLE = (num, modulo) => (mod(num, modulo) & _1n2) === _1n2;
  var FIELD_FIELDS = [
    "create",
    "isValid",
    "is0",
    "neg",
    "inv",
    "sqrt",
    "sqr",
    "eql",
    "add",
    "sub",
    "mul",
    "pow",
    "div",
    "addN",
    "subN",
    "mulN",
    "sqrN"
  ];
  function validateField(field) {
    aobject2(field, "field");
    if (typeof field.ORDER !== "bigint")
      throw new TypeError('param "ORDER" is invalid: expected bigint, got ' + typeof field.ORDER);
    asafenumber(field.BYTES, "BYTES");
    asafenumber(field.BITS, "BITS");
    for (const name of FIELD_FIELDS)
      afunction(field[name], "field." + name);
    if (field.BYTES < 1 || field.BITS < 1)
      throw new Error("invalid field: expected BYTES/BITS > 0");
    if (field.ORDER <= _1n2)
      throw new Error("invalid field: expected ORDER > 1, got " + field.ORDER);
    return field;
  }
  function FpInvertBatch(Fp, nums, passZero = false) {
    validateField(Fp);
    aarray(nums, "nums");
    abool2(passZero, "passZero");
    const F = Fp;
    const inverted = new Array(nums.length).fill(passZero ? F.ZERO : void 0);
    const multipliedAcc = nums.reduce((acc, num, i) => {
      if (F.is0(num))
        return acc;
      inverted[i] = acc;
      return F.mul(acc, num);
    }, F.ONE);
    const invertedAcc = F.inv(multipliedAcc);
    nums.reduceRight((acc, num, i) => {
      if (F.is0(num))
        return acc;
      inverted[i] = F.mul(acc, inverted[i]);
      return F.mul(acc, num);
    }, invertedAcc);
    return inverted;
  }
  function FpLegendre(Fp, n) {
    validateField(Fp);
    const F = Fp;
    aoddModulus(F.ORDER, "FpLegendre");
    const p1mod2 = (F.ORDER - _1n2) / _2n;
    const powered = F.pow(n, p1mod2);
    const yes = F.eql(powered, F.ONE);
    const zero = F.eql(powered, F.ZERO);
    const no = F.eql(powered, F.neg(F.ONE));
    if (!yes && !zero && !no)
      throw new Error("invalid Legendre symbol result");
    return yes ? 1 : zero ? 0 : -1;
  }
  function nLength(n, nBitLength) {
    if (nBitLength !== void 0)
      anumber3(nBitLength);
    if (n <= _0n2)
      throw new Error("invalid n length: expected positive n, got " + n);
    if (nBitLength !== void 0 && nBitLength < 1)
      throw new Error("invalid n length: expected positive bit length, got " + nBitLength);
    const bits = bitLen(n);
    if (nBitLength !== void 0 && nBitLength < bits)
      throw new Error(`invalid n length: expected nBitLength (${nBitLength}) >= bitLen(n) (${bits})`);
    const _nBitLength = nBitLength !== void 0 ? nBitLength : bits;
    const nByteLength = Math.ceil(_nBitLength / 8);
    return { nBitLength: _nBitLength, nByteLength };
  }
  var FIELD_SQRT = /* @__PURE__ */ new WeakMap();
  var _Field = class {
    ORDER;
    BITS;
    BYTES;
    isLE;
    ZERO = _0n2;
    ONE = _1n2;
    _lengths;
    _mod;
    constructor(ORDER, opts = {}) {
      if (ORDER <= _1n2)
        throw new Error("invalid field: expected ORDER > 1, got " + ORDER);
      let _nbitLength = void 0;
      this.isLE = false;
      if (opts != null && typeof opts === "object") {
        if (typeof opts.BITS === "number")
          _nbitLength = opts.BITS;
        if (typeof opts.sqrt === "function")
          Object.defineProperty(this, "sqrt", { value: opts.sqrt, enumerable: true });
        if (typeof opts.isLE === "boolean")
          this.isLE = opts.isLE;
        if (opts.allowedLengths)
          this._lengths = Object.freeze(opts.allowedLengths.slice());
        if (typeof opts.modFromBytes === "boolean")
          this._mod = opts.modFromBytes;
      }
      const { nBitLength, nByteLength } = nLength(ORDER, _nbitLength);
      if (nByteLength > 2048)
        throw new Error("invalid field: expected ORDER of <= 2048 bytes");
      this.ORDER = ORDER;
      this.BITS = nBitLength;
      this.BYTES = nByteLength;
      Object.freeze(this);
    }
    create(num) {
      return mod(num, this.ORDER);
    }
    isValid(num) {
      if (typeof num !== "bigint")
        throw new TypeError("invalid field element: expected bigint, got " + typeof num);
      return _0n2 <= num && num < this.ORDER;
    }
    is0(num) {
      return num === _0n2;
    }
    // is valid and invertible
    isValidNot0(num) {
      return !this.is0(num) && this.isValid(num);
    }
    isOdd(num) {
      return (num & _1n2) === _1n2;
    }
    neg(num) {
      return mod(-num, this.ORDER);
    }
    eql(lhs, rhs) {
      return lhs === rhs;
    }
    sqr(num) {
      return mod(num * num, this.ORDER);
    }
    add(lhs, rhs) {
      return mod(lhs + rhs, this.ORDER);
    }
    sub(lhs, rhs) {
      return mod(lhs - rhs, this.ORDER);
    }
    mul(lhs, rhs) {
      return mod(lhs * rhs, this.ORDER);
    }
    pow(num, power) {
      return pow(num, power, this.ORDER);
    }
    div(lhs, rhs) {
      return mod(lhs * invert(rhs, this.ORDER), this.ORDER);
    }
    // Same as above, but doesn't normalize
    sqrN(num) {
      return num * num;
    }
    addN(lhs, rhs) {
      return lhs + rhs;
    }
    subN(lhs, rhs) {
      return lhs - rhs;
    }
    mulN(lhs, rhs) {
      return lhs * rhs;
    }
    inv(num) {
      return invert(num, this.ORDER);
    }
    sqrt(num) {
      let sqrt = FIELD_SQRT.get(this);
      if (!sqrt)
        FIELD_SQRT.set(this, sqrt = FpSqrt(this.ORDER));
      return sqrt(this, num);
    }
    toBytes(num) {
      return this.isLE ? numberToBytesLE(num, this.BYTES) : numberToBytesBE(num, this.BYTES);
    }
    fromBytes(bytes, skipValidation = false) {
      abytes3(bytes);
      const { _lengths: allowedLengths, BYTES, isLE: isLE2, ORDER, _mod: modFromBytes } = this;
      if (allowedLengths) {
        if (bytes.length < 1 || !allowedLengths.includes(bytes.length) || bytes.length > BYTES) {
          throw new Error("Field.fromBytes: expected " + allowedLengths + " bytes, got " + bytes.length);
        }
        const padded = new Uint8Array(BYTES);
        padded.set(bytes, isLE2 ? 0 : padded.length - bytes.length);
        bytes = padded;
      }
      if (bytes.length !== BYTES)
        throw new Error("Field.fromBytes: expected " + BYTES + " bytes, got " + bytes.length);
      let scalar = isLE2 ? bytesToNumberLE(bytes) : bytesToNumberBE(bytes);
      if (modFromBytes)
        scalar = mod(scalar, ORDER);
      if (!skipValidation) {
        if (!this.isValid(scalar))
          throw new Error("invalid field element: outside of range 0..ORDER");
      }
      return scalar;
    }
    // TODO: we don't need it here, move out to separate fn
    invertBatch(lst) {
      return FpInvertBatch(this, lst, true);
    }
    // We can't move this out because Fp6, Fp12 implement it
    // and it's unclear what to return in there.
    cmov(a, b, condition) {
      abool2(condition, "condition");
      return condition ? b : a;
    }
  };
  function Field(ORDER, opts = {}) {
    Object.freeze(_Field.prototype);
    return new _Field(ORDER, opts);
  }

  // node_modules/@noble/curves/abstract/curve.js
  var _0n3 = /* @__PURE__ */ BigInt(0);
  var _1n3 = /* @__PURE__ */ BigInt(1);
  var _4n2 = /* @__PURE__ */ BigInt(4);
  var BLIND_BYTES = 16;
  var BLIND_BITS = 128;
  var FW_WINDOW = 5;
  var TABLE_BYTES_MAX = /* @__PURE__ */ (() => 2 ** 31)();
  function validatePointCons(Point) {
    const pc = Point;
    if (typeof pc !== "function")
      throw new TypeError('"Point" expected constructor, got type=' + typeof Point);
    afunction(pc.fromAffine, "Point.fromAffine");
    afunction(pc.fromBytes, "Point.fromBytes");
    afunction(pc.fromHex, "Point.fromHex");
    aobject2(pc.BASE, "Point.BASE");
    aobject2(pc.ZERO, "Point.ZERO");
    validateField(pc.Fp);
    validateField(pc.Fn);
  }
  function normalizeZ(c, points) {
    validatePointCons(c);
    validateMSMPoints(points, c);
    const invertedZs = FpInvertBatch(c.Fp, points.map((p) => p.Z));
    return points.map((p, i) => c.fromAffine(p.toAffine(invertedZs[i])));
  }
  function validateW(W, bits, min = 1) {
    if (!Number.isSafeInteger(W) || W < min || W > bits)
      throw new Error("invalid window size, expected [" + min + ".." + bits + "], got W=" + W);
  }
  function validateTableBytes(numPoints, fpBytes) {
    const bytes = numPoints * (4 * fpBytes + 128);
    if (bytes > TABLE_BYTES_MAX)
      throw new Error("invalid window size: table would need ~" + Math.ceil(bytes / 2 ** 20) + " MiB, max " + TABLE_BYTES_MAX / 2 ** 20 + " MiB");
  }
  function probeRandomBytes(randomBytes4, length) {
    if (randomBytes4 === void 0)
      return void 0;
    afunction(randomBytes4, "randomBytes");
    try {
      const probe = randomBytes4(length);
      if (!isBytes3(probe) || probe.length !== length)
        return void 0;
    } catch {
      return void 0;
    }
    return randomBytes4;
  }
  function validateMSMPoints(points, c) {
    aarray(points, "points");
    points.forEach((p, i) => {
      if (!(p instanceof c))
        throw new Error("invalid point at index " + i);
    });
  }
  function validateMSMScalars(scalars, field, maxScalar) {
    if (!Array.isArray(scalars))
      throw new Error("array of scalars expected");
    scalars.forEach((s, i) => {
      const ok = maxScalar === void 0 ? field.isValid(s) : isPosBig(s) && s < maxScalar;
      if (!ok)
        throw new Error("invalid scalar at index " + i);
    });
  }
  var pointWindowSizes = /* @__PURE__ */ new WeakMap();
  function getWindowSize(P) {
    return pointWindowSizes.get(P) || 1;
  }
  function oddMultiples(p, size) {
    const dbl = p.double();
    const t = [p];
    for (let j = 1; j < size; j++)
      t.push(t[j - 1].add(dbl));
    return t;
  }
  function wnafDigits(n, W) {
    const size = 2 ** W;
    const half = size / 2;
    const mask = BigInt(size - 1);
    const d = [];
    while (n > _0n3) {
      let w = 0;
      if (n & _1n3) {
        w = Number(n & mask);
        if (w >= half)
          w -= size;
        n -= BigInt(w);
      }
      d.push(w);
      n >>= _1n3;
    }
    return d;
  }
  function signedWindowDigits(n, W, windows) {
    const size = 2 ** W;
    const half = size / 2;
    const mask = BigInt(size - 1);
    const shiftBy = BigInt(W);
    const d = [];
    for (let w = 0; w < windows; w++) {
      let v = Number(n & mask);
      n >>= shiftBy;
      if (v > half) {
        v -= size;
        n += _1n3;
      }
      d.push(v);
    }
    if (n !== _0n3)
      throw new Error("invalid wnaf");
    return d;
  }
  function wnafWalk(zero, tables, digits) {
    let max = 0;
    for (const d of digits)
      max = Math.max(max, d.length);
    let acc = zero;
    for (let bit = max - 1; bit >= 0; bit--) {
      if (bit !== max - 1)
        acc = acc.double();
      for (let i = 0; i < digits.length; i++) {
        const w = digits[i][bit];
        if (w) {
          const item = tables[i][Math.abs(w) - 1 >> 1];
          acc = acc.add(w < 0 ? item.negate() : item);
        }
      }
    }
    return acc;
  }
  var ScalarMultiplier = class {
    Point;
    BASE;
    ZERO;
    randomBytes;
    wnafPrecomputes = /* @__PURE__ */ new WeakMap();
    baseCanBeBlinded;
    bits;
    // Parametrized with a given Point class (not individual point)
    constructor(Point, randomBytes4) {
      validatePointCons(Point);
      this.randomBytes = probeRandomBytes(randomBytes4, BLIND_BYTES);
      this.Point = Point;
      this.BASE = Point.BASE;
      this.ZERO = Point.ZERO;
      this.bits = Point.Fn.BITS;
    }
    /**
     * Creates a signed fixed-window wNAF precomputation table: for every window w, the
     * multiples `[1..2^(W−1)]⋅2^(w⋅W)⋅P`, flattened. All doublings are baked into the table,
     * so cached multiplication is additions-only. `windows = ceil(bits/W) + 1`: the extra
     * window absorbs the final carry of signed-digit recoding.
     * For a 256-bit curve and W=6, the table is 44⋅32 = 1408 points.
     * @param point - Point instance
     * @param W - window size
     * @param bits - scalar bitlength the table must cover
     */
    buildWnafTable(point, W, bits) {
      const windows = Math.ceil(bits / W) + 1;
      const half = 2 ** (W - 1);
      const comp = [];
      let base = point;
      for (let w = 0; w < windows; w++) {
        let acc = base;
        for (let i = 0; i < half; i++) {
          comp.push(acc);
          acc = acc.add(base);
        }
        base = comp[comp.length - 1].double();
      }
      return { W, bits, windows, comp };
    }
    /**
     * Implements ec multiplication using precomputed signed fixed-window wNAF tables.
     * Constant-time: fixed window count with one table addition per window — zero digits feed
     * the fake accumulator — and no doublings; the lookup scans the whole window slice.
     * Scalar bounds are validated by the public entry points ({@link ScalarMultiplier.mulCT},
     * {@link ScalarMultiplier.mulCTBlinded}, {@link ScalarMultiplier.mulUnsafe});
     * signedWindowDigits throws if `n` exceeds the table.
     * @returns real and fake (for const-time) points
     */
    wnafCachedCT(precomputes, n) {
      const { W, windows, comp } = precomputes;
      const half = 2 ** (W - 1);
      const digits = signedWindowDigits(n, W, windows);
      let p = this.ZERO;
      let f = this.BASE;
      for (let w = 0; w < windows; w++) {
        const digit = digits[w];
        const start = w * half;
        const idx = Math.abs(digit) - 1;
        let sel = comp[start];
        for (let i = 1; i < half; i++)
          sel = i === idx ? comp[start + i] : sel;
        const neg = sel.negate();
        if (digit === 0)
          f = f.add(comp[start]);
        else
          p = p.add(digit < 0 ? neg : sel);
      }
      return { p, f };
    }
    // Cache key is point identity plus (W, bits); at most two entries exist per point (public-width
    // `Fn.BITS` and blinded `Fn.BITS + BLIND_BITS`). Callers must not reuse the same point with
    // incompatible `transform(...)` layouts and expect a separate cache entry.
    getWnafPrecomputes(W, point, bits, transform) {
      let entries = this.wnafPrecomputes.get(point);
      let comp = entries?.find((entry) => entry.W === W && entry.bits === bits);
      if (!comp) {
        comp = this.buildWnafTable(point, W, bits);
        if (typeof transform === "function")
          comp = { ...comp, comp: transform(comp.comp) };
        if (!entries) {
          entries = [];
          this.wnafPrecomputes.set(point, entries);
        }
        entries.push(comp);
      }
      return comp;
    }
    assertPoint(point) {
      if (!(point instanceof this.Point))
        throw new TypeError('"point" expected Point instance, got type=' + typeof point);
    }
    // Shared prologue of the constant-time entry points. Rejects scalar 0: in key/signature-style
    // callers a zero scalar means broken upstream plumbing, and concrete Points already reject it.
    // Uses inRange instead of Fn.isValidNot0: validateField() only certifies the arithmetic subset.
    validateMulInput(point, scalar) {
      this.assertPoint(point);
      if (!inRange(scalar, _1n3, this.Point.Fn.ORDER))
        throw new Error("invalid scalar");
    }
    // Constant-time dispatch shared by mulCT / mulCTBlinded. Un-precomputed points (W===1, e.g.
    // ECDH peer keys) skip building a throwaway cached table in favor of a small fixed-window
    // multiply. `n` must be < 2^bits.
    runCT(point, n, bits, transform) {
      const W = getWindowSize(point);
      if (W === 1)
        return this.fixedWindowCT(point, n, bits);
      return this.wnafCachedCT(this.getWnafPrecomputes(W, point, bits, transform), n);
    }
    mulCT(point, scalar, transform) {
      this.validateMulInput(point, scalar);
      return this.runCT(point, scalar, this.bits, transform);
    }
    mulCTBlinded(point, scalar, transform) {
      this.validateMulInput(point, scalar);
      if (this.randomBytes === void 0)
        throw new Error("randomBytes is required for scalar blinding");
      const bits = this.Point.Fn.BITS + BLIND_BITS;
      const blind = this.randomBytes(BLIND_BYTES);
      if (!isBytes3(blind) || blind.length !== BLIND_BYTES)
        throw new Error("randomBytes returned invalid byte array");
      blind[0] = blind[0] & 63 | 128;
      const n = scalar + bytesToNumberBE(blind) * this.Point.Fn.ORDER;
      return this.runCT(point, n, bits, transform);
    }
    /**
     * Constant-time multiplication `n*point` for an un-precomputed point, via a small fixed window.
     * A cached wNAF table only pays off when reused; a flat 2^FW_WINDOW table (`size-1` adds) is
     * far cheaper to build for a single use. The point-operation sequence is independent of `n`:
     * build the table, then per window exactly FW_WINDOW doublings, a data-oblivious scan over
     * every table entry, and one addition (adds the identity when the window digit is 0 — never
     * skipped).
     *
     * `n` must be `< 2^bits`. Assumes complete addition (adding the identity costs the same as any
     * add), which holds for the Weierstrass/Edwards point types used here. The table is left in
     * projective form (no normalizeZ): normalizing this small a table costs more than the
     * mixed-add savings it would buy for a single multiply.
     * @returns real point `p`; `f` duplicates it only to match {@link wnafCachedCT}'s return shape
     * (this path needs no fake accumulator — its op-count is already scalar-independent).
     */
    fixedWindowCT(point, n, bits) {
      const W = FW_WINDOW;
      const size = 1 << W;
      const mask = bitMask(W);
      const table = new Array(size);
      table[0] = this.ZERO;
      for (let i = 1; i < size; i++)
        table[i] = table[i - 1].add(point);
      const windows = Math.ceil(bits / W);
      let acc = this.ZERO;
      for (let window = windows - 1; window >= 0; window--) {
        if (window !== windows - 1)
          for (let d = 0; d < W; d++)
            acc = acc.double();
        const digit = Number(n >> BigInt(window * W) & mask);
        let sel = table[0];
        for (let i = 1; i < size; i++)
          sel = i === digit ? table[i] : sel;
        acc = acc.add(sel);
      }
      return { p: acc, f: acc };
    }
    shouldBlind(point, cofactor) {
      if (this.randomBytes === void 0)
        return false;
      if (cofactor === _1n3)
        return true;
      if (point !== this.BASE)
        return false;
      if (this.baseCanBeBlinded === void 0)
        this.baseCanBeBlinded = this.mulUnsafe(this.BASE, this.Point.Fn.ORDER).is0();
      return this.baseCanBeBlinded;
    }
    mulSecret(point, scalar, cofactor, transform) {
      return this.shouldBlind(point, cofactor) ? this.mulCTBlinded(point, scalar, transform) : this.mulCT(point, scalar, transform);
    }
    mulUnsafe(point, scalar, transform) {
      this.assertPoint(point);
      if (!isPosBig(scalar))
        throw new Error("invalid scalar");
      const W = getWindowSize(point);
      if (W === 1 || scalar >= this.Point.Fn.ORDER)
        return mulAddUnsafe(this.Point, [point], [scalar], true);
      const precomputes = this.getWnafPrecomputes(W, point, this.bits, transform);
      return this.wnafCachedCT(precomputes, scalar).p;
    }
    // Remembers the window size used for precomputed wNAF multiplication of the given point
    // and drops any previously built tables. Usually only the base point is precomputed.
    // W=1 resets the point to the un-precomputed (table-less) paths.
    // W is additionally capped so tables stay under ~2 GiB ({@link TABLE_BYTES_MAX}).
    setWindowSize(point, W) {
      this.assertPoint(point);
      validateW(W, this.bits);
      const windows = Math.ceil((this.bits + BLIND_BITS) / W) + 1;
      validateTableBytes(windows * 2 ** (W - 1), this.Point.Fp.BYTES);
      pointWindowSizes.set(point, W);
      this.wnafPrecomputes.delete(point);
    }
    // True when a window size is set: tables themselves are built lazily on first multiply.
    hasWindowSize(point) {
      return getWindowSize(point) !== 1;
    }
  };
  function mulAddUnsafe(c, points, scalars, allowOversized = false) {
    validatePointCons(c);
    validateMSMPoints(points, c);
    abool2(allowOversized, "allowOversized");
    validateMSMScalars(scalars, c.Fn, allowOversized ? c.Fn.ORDER ** _4n2 : void 0);
    if (points.length !== scalars.length)
      throw new Error("arrays of points and scalars must have equal length");
    const tables = points.map((p) => oddMultiples(p, 4));
    const digits = scalars.map((n) => wnafDigits(n, 4));
    return wnafWalk(c.ZERO, tables, digits);
  }
  function createField(order, field, isLE2) {
    if (field) {
      if (field.ORDER !== order)
        throw new Error("Field.ORDER must match order: Fp == p, Fn == n");
      validateField(field);
      return field;
    } else {
      return Field(order, { isLE: isLE2 });
    }
  }
  function createCurveFields(type, CURVE, curveOpts = {}, FpFnLE) {
    if (type !== "weierstrass" && type !== "edwards")
      throw new Error('expected curve type "weierstrass" or "edwards"');
    if (FpFnLE === void 0)
      FpFnLE = type === "edwards";
    if (!CURVE || typeof CURVE !== "object")
      throw new Error(`expected valid ${type} CURVE object`);
    validateObject(curveOpts);
    for (const p of ["p", "n", "h"]) {
      const val = CURVE[p];
      if (!(isPosBig(val) && val !== _0n3))
        throw new Error(`CURVE.${p} must be positive bigint`);
    }
    const Fp = createField(CURVE.p, curveOpts.Fp, FpFnLE);
    const Fn = createField(CURVE.n, curveOpts.Fn, FpFnLE);
    const _b = type === "weierstrass" ? "b" : "d";
    const params = ["Gx", "Gy", "a", _b];
    for (const p of params) {
      if (!Fp.isValid(CURVE[p]))
        throw new Error(`CURVE.${p} must be valid field element of CURVE.Fp`);
    }
    CURVE = Object.freeze(Object.assign({}, CURVE));
    return { CURVE, Fp, Fn };
  }
  function createKeygen(randomSecretKey, getPublicKey) {
    return function keygen(seed) {
      const secretKey = randomSecretKey(seed);
      return { secretKey, publicKey: getPublicKey(secretKey) };
    };
  }

  // node_modules/@noble/curves/abstract/edwards.js
  var _0n4 = /* @__PURE__ */ BigInt(0);
  var _1n4 = /* @__PURE__ */ BigInt(1);
  var _2n2 = /* @__PURE__ */ BigInt(2);
  var _4n3 = /* @__PURE__ */ BigInt(4);
  var _8n2 = /* @__PURE__ */ BigInt(8);
  function isEdValidXY(Fp, CURVE, x, y) {
    const x2 = Fp.sqr(x);
    const y2 = Fp.sqr(y);
    const left = Fp.add(Fp.mul(CURVE.a, x2), y2);
    const right = Fp.add(Fp.ONE, Fp.mul(CURVE.d, Fp.mul(x2, y2)));
    return Fp.eql(left, right);
  }
  function edwards(params, extraOpts = {}) {
    validateObject(extraOpts, {}, {}, "extraOpts");
    const opts = extraOpts;
    const validated = createCurveFields("edwards", params, opts, opts.FpFnLE);
    const { Fp, Fn } = validated;
    let CURVE = validated.CURVE;
    const { h: cofactor } = CURVE;
    if (FpLegendre(Fp, CURVE.a) !== 1)
      throw new Error("edwards: CURVE.a must be a square in Fp for complete addition formulas");
    if (FpLegendre(Fp, CURVE.d) !== -1)
      throw new Error("edwards: CURVE.d must be a non-square in Fp for complete addition formulas");
    validateObject(opts, {}, { uvRatio: "function", randomBytes: "function" });
    const randomBytes4 = opts.randomBytes === void 0 ? randomBytes2 : opts.randomBytes;
    const MASK = _2n2 << BigInt(Fp.BYTES * 8) - _1n4;
    function isOdd(n) {
      if (!Fp.isOdd)
        throw new Error("Field does not have .isOdd()");
      return Fp.isOdd(n);
    }
    const uvRatio2 = opts.uvRatio === void 0 ? (u, v) => {
      try {
        return { isValid: true, value: Fp.sqrt(Fp.div(u, v)) };
      } catch (e) {
        return { isValid: false, value: _0n4 };
      }
    } : opts.uvRatio;
    if (!isEdValidXY(Fp, CURVE, CURVE.Gx, CURVE.Gy))
      throw new Error("bad curve params: generator point");
    const mulA = Fp.eql(CURVE.a, Fp.neg(Fp.ONE)) ? (x) => Fp.neg(x) : Fp.eql(CURVE.a, Fp.ONE) ? (x) => x : (x) => Fp.mul(CURVE.a, x);
    function acoord(title, n, banZero = false) {
      const min = banZero ? _1n4 : _0n4;
      aInRange("coordinate " + title, n, min, MASK);
      return n;
    }
    function aedpoint(other) {
      if (!(other instanceof Point))
        throw new Error("EdwardsPoint expected");
    }
    class Point {
      static BASE = new Point(CURVE.Gx, CURVE.Gy, Fp.ONE, Fp.mul(CURVE.Gx, CURVE.Gy));
      static ZERO = new Point(Fp.ZERO, Fp.ONE, Fp.ONE, Fp.ZERO);
      static Fp = Fp;
      static Fn = Fn;
      X;
      Y;
      Z;
      T;
      constructor(X, Y, Z, T) {
        this.X = acoord("x", X);
        this.Y = acoord("y", Y);
        this.Z = acoord("z", Z, true);
        this.T = acoord("t", T);
        Object.freeze(this);
      }
      static CURVE() {
        return CURVE;
      }
      /**
       * Create one extended Edwards point from affine coordinates.
       * Does NOT validate that the point is on-curve or torsion-free.
       * Use `.assertValidity()` on adversarial inputs.
       */
      static fromAffine(p) {
        if (p instanceof Point)
          throw new Error("extended point not allowed");
        const { x, y } = p || {};
        acoord("x", x);
        acoord("y", y);
        return new Point(x, y, Fp.ONE, Fp.mul(x, y));
      }
      // Uses algo from RFC8032 5.1.3.
      static fromBytes(bytes, zip215 = false) {
        const len = Fp.BYTES;
        const { a, d } = CURVE;
        bytes = copyBytes2(abytes3(bytes, len, "point"));
        abool2(zip215, "zip215");
        const normed = copyBytes2(bytes);
        const lastByte = bytes[len - 1];
        normed[len - 1] = lastByte & ~128;
        const y = bytesToNumberLE(normed);
        const max = zip215 ? MASK : Fp.ORDER;
        aInRange("point.y", y, _0n4, max);
        const y2 = Fp.sqr(y);
        const u = Fp.sub(y2, Fp.ONE);
        const v = Fp.sub(Fp.mulN(d, y2), a);
        let { isValid, value: x } = uvRatio2(u, v);
        if (!isValid)
          throw new Error("bad point: invalid y coordinate");
        const isXOdd = isOdd(x);
        const isLastByteOdd = (lastByte & 128) !== 0;
        if (!zip215 && Fp.is0(x) && isLastByteOdd)
          throw new Error("bad point: x=0 and x_0=1");
        if (isLastByteOdd !== isXOdd)
          x = Fp.neg(x);
        return Point.fromAffine({ x, y });
      }
      static fromHex(hex, zip215 = false) {
        return Point.fromBytes(hexToBytes2(hex), zip215);
      }
      get x() {
        return this.toAffine().x;
      }
      get y() {
        return this.toAffine().y;
      }
      precompute(windowSize = 6, isLazy = true) {
        wnaf.setWindowSize(this, windowSize);
        if (!isLazy)
          this.multiply(_2n2);
        return this;
      }
      // Useful in fromAffine() - not for fromBytes(), which always created valid points.
      assertValidity() {
        const p = this;
        const { a, d } = CURVE;
        if (p.is0())
          throw new Error("bad point: ZERO");
        const { X, Y, Z, T } = p;
        const X2 = Fp.sqr(X);
        const Y2 = Fp.sqr(Y);
        const Z2 = Fp.sqr(Z);
        const Z4 = Fp.sqr(Z2);
        const aX2 = Fp.mul(X2, a);
        const left = Fp.mul(Fp.add(aX2, Y2), Z2);
        const right = Fp.add(Z4, Fp.mul(d, Fp.mul(X2, Y2)));
        if (!Fp.eql(left, right))
          throw new Error("bad point: equation left != right (1)");
        const XY = Fp.mul(X, Y);
        const ZT = Fp.mul(Z, T);
        if (!Fp.eql(XY, ZT))
          throw new Error("bad point: equation left != right (2)");
      }
      // Compare one point to another.
      equals(other) {
        aedpoint(other);
        const { X: X1, Y: Y1, Z: Z1 } = this;
        const { X: X2, Y: Y2, Z: Z2 } = other;
        const X1Z2 = Fp.mul(X1, Z2);
        const X2Z1 = Fp.mul(X2, Z1);
        const Y1Z2 = Fp.mul(Y1, Z2);
        const Y2Z1 = Fp.mul(Y2, Z1);
        return Fp.eql(X1Z2, X2Z1) && Fp.eql(Y1Z2, Y2Z1);
      }
      is0() {
        return this.equals(Point.ZERO);
      }
      negate() {
        return new Point(Fp.neg(this.X), this.Y, this.Z, Fp.neg(this.T));
      }
      // Fast algo for doubling Extended Point.
      // https://hyperelliptic.org/EFD/g1p/auto-twisted-extended.html#doubling-dbl-2008-hwcd
      // Cost: 4M + 4S + 1*a + 6add + 1*2.
      double() {
        const { X: X1, Y: Y1, Z: Z1 } = this;
        const A = Fp.sqr(X1);
        const B = Fp.sqr(Y1);
        const C = Fp.mul(Fp.sqr(Z1), _2n2);
        const D = mulA(A);
        const x1y1 = Fp.addN(X1, Y1);
        const E = Fp.sub(Fp.subN(Fp.sqr(x1y1), A), B);
        const G = Fp.addN(D, B);
        const F = Fp.subN(G, C);
        const H = Fp.subN(D, B);
        const X3 = Fp.mul(E, F);
        const Y3 = Fp.mul(G, H);
        const T3 = Fp.mul(E, H);
        const Z3 = Fp.mul(F, G);
        return new Point(X3, Y3, Z3, T3);
      }
      // Fast algo for adding 2 Extended Points.
      // https://hyperelliptic.org/EFD/g1p/auto-twisted-extended.html#addition-add-2008-hwcd
      // Cost: 9M + 1*a + 1*d + 7add.
      add(other) {
        aedpoint(other);
        const { d } = CURVE;
        const { X: X1, Y: Y1, Z: Z1, T: T1 } = this;
        const { X: X2, Y: Y2, Z: Z2, T: T2 } = other;
        const A = Fp.mul(X1, X2);
        const B = Fp.mul(Y1, Y2);
        const C = Fp.mul(Fp.mulN(T1, d), T2);
        const D = Fp.mul(Z1, Z2);
        const E = Fp.sub(Fp.subN(Fp.mulN(Fp.addN(X1, Y1), Fp.addN(X2, Y2)), A), B);
        const F = Fp.subN(D, C);
        const G = Fp.addN(D, C);
        const H = Fp.sub(B, mulA(A));
        const X3 = Fp.mul(E, F);
        const Y3 = Fp.mul(G, H);
        const T3 = Fp.mul(E, H);
        const Z3 = Fp.mul(F, G);
        return new Point(X3, Y3, Z3, T3);
      }
      subtract(other) {
        aedpoint(other);
        return this.add(other.negate());
      }
      // Constant-time multiplication.
      multiply(scalar) {
        if (!Fn.isValidNot0(scalar))
          throw new RangeError("invalid scalar: expected 1 <= sc < curve.n");
        const { p, f } = wnaf.mulSecret(this, scalar, cofactor, normalize);
        return normalize([p, f])[0];
      }
      // Non-constant-time multiplication. Uses double-and-add algorithm.
      // It's faster, but should only be used when you don't care about
      // an exposed private key e.g. sig verification.
      // Keeps the same subgroup-scalar contract: 0 is allowed for public-scalar callers, but
      // n and larger values are rejected instead of being reduced mod n to the identity point.
      multiplyUnsafe(scalar) {
        if (!Fn.isValid(scalar))
          throw new RangeError("invalid scalar: expected 0 <= sc < curve.n");
        if (scalar === _0n4)
          return Point.ZERO;
        if (this.is0() || scalar === _1n4)
          return this;
        return wnaf.mulUnsafe(this, scalar, normalize);
      }
      // Checks if point is of small order.
      // If you add something to small order point, you will have "dirty"
      // point with torsion component.
      // Clears cofactor and checks if the result is 0.
      isSmallOrder() {
        return this.clearCofactor().is0();
      }
      // Multiplies point by curve order and checks if the result is 0.
      // Returns `false` is the point is dirty.
      isTorsionFree() {
        return wnaf.mulUnsafe(this, CURVE.n).is0();
      }
      // Converts Extended point to default (x, y) coordinates.
      // Can accept precomputed Z^-1 - for example, from invertBatch.
      toAffine(invertedZ) {
        const p = this;
        let iz = invertedZ;
        if (iz != null && typeof iz !== "bigint")
          throw new TypeError('"invertedZ" expected bigint, got type=' + typeof iz);
        const { X, Y, Z } = p;
        const is0 = p.is0();
        if (iz == null)
          iz = is0 ? Fp.create(_8n2) : Fp.inv(Z);
        const x = Fp.mul(X, iz);
        const y = Fp.mul(Y, iz);
        const zz = Fp.mul(Z, iz);
        if (is0)
          return { x: Fp.ZERO, y: Fp.ONE };
        if (!Fp.eql(zz, Fp.ONE))
          throw new Error("invZ was invalid");
        return { x, y };
      }
      clearCofactor() {
        if (cofactor === _1n4)
          return this;
        if (cofactor === _2n2)
          return this.double();
        if (cofactor === _4n3)
          return this.double().double();
        if (cofactor === _8n2)
          return this.double().double().double();
        return this.multiplyUnsafe(cofactor);
      }
      toBytes() {
        const { x, y } = this.toAffine();
        const bytes = Fp.toBytes(y);
        bytes[bytes.length - 1] |= isOdd(x) ? 128 : 0;
        return bytes;
      }
      toHex() {
        return bytesToHex2(this.toBytes());
      }
      toString() {
        return `<Point ${this.is0() ? "ZERO" : this.toHex()}>`;
      }
    }
    const normalize = (points) => normalizeZ(Point, points);
    const wnaf = new ScalarMultiplier(Point, randomBytes4);
    if (wnaf.bits >= 6)
      Point.BASE.precompute(6);
    Object.freeze(Point.prototype);
    Object.freeze(Point);
    return Point;
  }

  // node_modules/@noble/curves/abstract/montgomery.js
  var _0n5 = /* @__PURE__ */ BigInt(0);
  var _1n5 = /* @__PURE__ */ BigInt(1);
  var _2n3 = /* @__PURE__ */ BigInt(2);
  function cmask(P, swap) {
    return P + swap - (swap >> _1n5 << _1n5);
  }
  function cswap(P) {
    const offset = BigInt(6) * P;
    return (mask, x_2, x_3) => {
      const sum = x_2 + x_3;
      const d = offset + x_3 - x_2;
      const a = (d * mask + x_2) % P;
      return { x_2: a, x_3: sum - a };
    };
  }
  function validateOpts(curve) {
    validateObject(curve, {
      P: "bigint",
      type: "string",
      adjustScalarBytes: "function",
      powPminus2: "function"
    }, {
      randomBytes: "function",
      scalarMultBase: "function"
    });
    return Object.freeze({ ...curve });
  }
  function montgomery(curveDef) {
    const CURVE = validateOpts(curveDef);
    const { P, type, adjustScalarBytes: adjustScalarBytes2, powPminus2, randomBytes: rand } = CURVE;
    const mulBaseHook = CURVE.scalarMultBase;
    const is25519 = type === "x25519";
    if (!is25519 && type !== "x448")
      throw new Error("invalid type");
    const randomBytes_ = rand === void 0 ? randomBytes2 : rand;
    const montgomeryBits = is25519 ? 255 : 448;
    const swap = cswap(P);
    const fieldLen = is25519 ? 32 : 56;
    const Gu = is25519 ? BigInt(9) : BigInt(5);
    const a24 = is25519 ? BigInt(121665) : BigInt(39081);
    const minScalar = is25519 ? _2n3 ** BigInt(254) : _2n3 ** BigInt(447);
    const maxAdded = is25519 ? BigInt(8) * (_2n3 ** BigInt(251) - _1n5) : BigInt(4) * (_2n3 ** BigInt(445) - _1n5);
    const maxScalar = minScalar + maxAdded + _1n5;
    const modP = (n) => mod(n, P);
    const GuBytes = encodeU(Gu);
    function encodeU(u) {
      return numberToBytesLE(modP(u), fieldLen);
    }
    function decodeU(u) {
      const _u = copyBytes2(abytes3(u, fieldLen, "uCoordinate"));
      if (is25519)
        _u[31] &= 127;
      return modP(bytesToNumberLE(_u));
    }
    function decodeScalar(scalar) {
      return bytesToNumberLE(adjustScalarBytes2(copyBytes2(abytes3(scalar, fieldLen, "scalar"))));
    }
    const lowOrderU = new Set(is25519 ? [
      _0n5,
      _1n5,
      P - _1n5,
      BigInt("325606250916557431795983626356110631294008115727848805560023387167927233504"),
      BigInt("39382357235489614581723060781553021112529911719440698176882885853963445705823")
    ] : [_0n5, _1n5, P - _1n5]);
    function scalarMult(scalar, u) {
      const pointU = decodeU(u);
      if (lowOrderU.has(pointU))
        throw new Error("invalid private or public key received");
      const pu = montgomeryLadder(pointU, decodeScalar(scalar));
      if (pu === _0n5)
        throw new Error("invalid private or public key received");
      return encodeU(pu);
    }
    function scalarMultBase(scalar) {
      if (mulBaseHook === void 0)
        return scalarMult(scalar, GuBytes);
      const k = decodeScalar(scalar);
      aInRange("scalar", k, minScalar, maxScalar);
      const pu = modP(mulBaseHook(k));
      if (pu === _0n5)
        throw new Error("invalid private or public key received");
      return encodeU(pu);
    }
    const getPublicKey = scalarMultBase;
    const getSharedSecret = scalarMult;
    function montgomeryLadder(u, scalar) {
      aInRange("u", u, _0n5, P);
      aInRange("scalar", scalar, minScalar, maxScalar);
      const k = scalar;
      const x_1 = u;
      let x_2 = _1n5;
      let z_2 = _0n5;
      let x_3 = u;
      let z_3 = _1n5;
      const kx = k ^ k >> _1n5;
      for (let t = BigInt(montgomeryBits - 1); t >= _0n5; t--) {
        const mask2 = cmask(P, kx >> t);
        ({ x_2, x_3 } = swap(mask2, x_2, x_3));
        ({ x_2: z_2, x_3: z_3 } = swap(mask2, z_2, z_3));
        const A = x_2 + z_2;
        const AA = modP(A * A);
        const B = x_2 - z_2;
        const BB = modP(B * B);
        const E = AA - BB;
        const C = x_3 + z_3;
        const D = x_3 - z_3;
        const DA = modP(D * A);
        const CB = modP(C * B);
        const dacb = DA + CB;
        const da_cb = DA - CB;
        x_3 = modP(dacb * dacb);
        z_3 = modP(x_1 * modP(da_cb * da_cb));
        x_2 = modP(AA * BB);
        z_2 = modP(E * (AA + modP(a24 * E)));
      }
      const mask = cmask(P, k);
      ({ x_2, x_3 } = swap(mask, x_2, x_3));
      ({ x_2: z_2, x_3: z_3 } = swap(mask, z_2, z_3));
      const z2 = powPminus2(z_2);
      return modP(x_2 * z2);
    }
    const lengths = {
      secretKey: fieldLen,
      publicKey: fieldLen,
      seed: fieldLen
    };
    const randomSecretKey = (seed) => {
      seed = seed === void 0 ? randomBytes_(fieldLen) : seed;
      abytes3(seed, lengths.seed, "seed");
      return seed;
    };
    const utils = { randomSecretKey };
    Object.freeze(lengths);
    Object.freeze(utils);
    return Object.freeze({
      keygen: createKeygen(randomSecretKey, getPublicKey),
      getSharedSecret,
      getPublicKey,
      scalarMult,
      scalarMultBase,
      utils,
      GuBytes: GuBytes.slice(),
      lengths
    });
  }

  // node_modules/@noble/curves/ed25519.js
  var _0n6 = /* @__PURE__ */ BigInt(0);
  var _1n6 = /* @__PURE__ */ BigInt(1);
  var _2n4 = /* @__PURE__ */ BigInt(2);
  var _3n2 = /* @__PURE__ */ BigInt(3);
  var _5n2 = /* @__PURE__ */ BigInt(5);
  var _8n3 = /* @__PURE__ */ BigInt(8);
  var ed25519_CURVE_p = /* @__PURE__ */ BigInt("0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffed");
  var ed25519_CURVE = /* @__PURE__ */ (() => ({
    p: ed25519_CURVE_p,
    n: BigInt("0x1000000000000000000000000000000014def9dea2f79cd65812631a5cf5d3ed"),
    h: _8n3,
    a: BigInt("0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffec"),
    d: BigInt("0x52036cee2b6ffe738cc740797779e89800700a4d4141d8ab75eb4dca135978a3"),
    Gx: BigInt("0x216936d3cd6e53fec0a4e231fdd6dc5c692cc7609525a7b2c9562d608f25d51a"),
    Gy: BigInt("0x6666666666666666666666666666666666666666666666666666666666666658")
  }))();
  function ed25519_pow_2_252_3(x) {
    const _10n = BigInt(10), _20n = BigInt(20), _40n = BigInt(40), _80n = BigInt(80);
    const P = ed25519_CURVE_p;
    const x2 = x * x % P;
    const b2 = x2 * x % P;
    const b4 = pow2(b2, _2n4, P) * b2 % P;
    const b5 = pow2(b4, _1n6, P) * x % P;
    const b10 = pow2(b5, _5n2, P) * b5 % P;
    const b20 = pow2(b10, _10n, P) * b10 % P;
    const b40 = pow2(b20, _20n, P) * b20 % P;
    const b80 = pow2(b40, _40n, P) * b40 % P;
    const b160 = pow2(b80, _80n, P) * b80 % P;
    const b240 = pow2(b160, _80n, P) * b80 % P;
    const b250 = pow2(b240, _10n, P) * b10 % P;
    const pow_p_5_8 = pow2(b250, _2n4, P) * x % P;
    return { pow_p_5_8, b2 };
  }
  function adjustScalarBytes(bytes) {
    bytes[0] &= 248;
    bytes[31] &= 127;
    bytes[31] |= 64;
    return bytes;
  }
  var ED25519_SQRT_M1 = /* @__PURE__ */ BigInt("19681161376707505956807079304988542015446066515923890162744021073123829784752");
  function uvRatio(u, v) {
    const P = ed25519_CURVE_p;
    const v3 = mod(v * v * v, P);
    const v7 = mod(v3 * v3 * v, P);
    const pow3 = ed25519_pow_2_252_3(u * v7).pow_p_5_8;
    let x = mod(u * v3 * pow3, P);
    const vx2 = mod(v * x * x, P);
    const root1 = x;
    const root2 = mod(x * ED25519_SQRT_M1, P);
    const useRoot1 = vx2 === u;
    const useRoot2 = vx2 === mod(-u, P);
    const noRoot = vx2 === mod(-u * ED25519_SQRT_M1, P);
    if (useRoot1)
      x = root1;
    if (useRoot2 || noRoot)
      x = root2;
    if (isNegativeLE(x, P))
      x = mod(-x, P);
    return { isValid: useRoot1 || useRoot2, value: x };
  }
  var ed25519_Point = /* @__PURE__ */ edwards(ed25519_CURVE, { uvRatio });
  var x25519 = /* @__PURE__ */ (() => {
    const P = ed25519_CURVE_p;
    const powPminus2 = (x) => {
      const { pow_p_5_8, b2 } = ed25519_pow_2_252_3(x);
      return mod(pow2(pow_p_5_8, _3n2, P) * b2, P);
    };
    return montgomery({
      P,
      type: "x25519",
      powPminus2,
      adjustScalarBytes,
      // ~3x faster fixed-base: [k]B on the birationally-equivalent Edwards curve using cached
      // base tables, mapped back via u = (1+y)/(1-y) = (Z+Y)/(Z-Y) with one Fermat inversion.
      // Same construction as libsodium's crypto_scalarmult_curve25519_base.
      scalarMultBase: (k) => {
        const kn = mod(k, ed25519_Point.Fn.ORDER);
        if (kn === _0n6)
          return _0n6;
        const p = ed25519_Point.BASE.multiply(kn);
        return mod((p.Z + p.Y) * powPminus2(mod(p.Z - p.Y, P)), P);
      }
    });
  })();

  // node_modules/@noble/hashes/hmac.js
  var _HMAC = class {
    oHash;
    iHash;
    blockLen;
    outputLen;
    canXOF = false;
    finished = false;
    destroyed = false;
    constructor(hash, key) {
      ahash(hash);
      abytes2(key, void 0, "key");
      this.iHash = hash.create();
      if (typeof this.iHash.update !== "function")
        throw new Error("expected Hash instance");
      this.blockLen = this.iHash.blockLen;
      this.outputLen = this.iHash.outputLen;
      const blockLen = this.blockLen;
      const pad = new Uint8Array(blockLen);
      pad.set(key.length > blockLen ? hash.create().update(key).digest() : key);
      for (let i = 0; i < pad.length; i++)
        pad[i] ^= 54;
      this.iHash.update(pad);
      this.oHash = hash.create();
      for (let i = 0; i < pad.length; i++)
        pad[i] ^= 54 ^ 92;
      this.oHash.update(pad);
      clean2(pad);
    }
    update(buf) {
      aexists2(this);
      this.iHash.update(buf);
      return this;
    }
    digestInto(out) {
      aexists2(this);
      aoutput2(out, this);
      this.finished = true;
      const buf = out.subarray(0, this.outputLen);
      this.iHash.digestInto(buf);
      this.oHash.update(buf);
      this.oHash.digestInto(buf);
      this.destroy();
    }
    digest() {
      const out = new Uint8Array(this.oHash.outputLen);
      this.digestInto(out);
      return out;
    }
    _cloneInto(to) {
      to ||= Object.create(Object.getPrototypeOf(this), {});
      const { oHash, iHash, finished, destroyed, blockLen, outputLen, canXOF } = this;
      to = to;
      to.finished = finished;
      to.destroyed = destroyed;
      to.blockLen = blockLen;
      to.outputLen = outputLen;
      to.canXOF = canXOF;
      to.oHash = oHash._cloneInto(to.oHash);
      to.iHash = iHash._cloneInto(to.iHash);
      return to;
    }
    clone() {
      return this._cloneInto();
    }
    destroy() {
      this.destroyed = true;
      this.oHash.destroy();
      this.iHash.destroy();
    }
  };
  var hmac = /* @__PURE__ */ (() => {
    const hmac_ = ((hash, key, message) => new _HMAC(hash, key).update(message).digest());
    hmac_.create = (hash, key) => new _HMAC(hash, key);
    return hmac_;
  })();

  // node_modules/@noble/hashes/hkdf.js
  var HKDF_COUNTER = /* @__PURE__ */ Uint8Array.of(0);
  var EMPTY_BUFFER = /* @__PURE__ */ Uint8Array.of();
  function expand(hash, prk, info, length = 32, _recycled) {
    ahash(hash);
    anumber2(length, "length");
    abytes2(prk, void 0, "prk");
    const olen = hash.outputLen;
    if (prk.length < olen)
      throw new Error('"prk" must be at least HashLen octets');
    if (length > 255 * olen)
      throw new Error("Length must be <= 255*HashLen");
    const blocks = Math.ceil(length / olen);
    if (info === void 0)
      info = EMPTY_BUFFER;
    else
      abytes2(info, void 0, "info");
    if (!blocks) {
      if (_recycled)
        clean2(prk);
      return new Uint8Array();
    }
    const okm = _recycled && blocks === 1 ? prk : new Uint8Array(blocks * olen);
    const { iHash, oHash } = hmac.create(hash, prk);
    const T = _recycled ? prk : new Uint8Array(olen);
    const worker = blocks > 1 ? _recycled?.iHash || hash.create() : void 0;
    for (let counter = 0; counter < blocks - 1; counter++) {
      HKDF_COUNTER[0] = counter + 1;
      const iWork = iHash._cloneInto(worker);
      if (counter)
        iWork.update(T);
      iWork.update(info).update(HKDF_COUNTER).digestInto(T);
      oHash._cloneInto(worker).update(T).digestInto(T);
      okm.set(T, olen * counter);
    }
    HKDF_COUNTER[0] = blocks;
    if (blocks > 1)
      iHash.update(T);
    iHash.update(info).update(HKDF_COUNTER).digestInto(T);
    oHash.update(T).digestInto(T);
    okm.set(T, olen * (blocks - 1));
    iHash.destroy();
    oHash.destroy();
    worker?.destroy();
    if (T !== okm)
      clean2(T);
    clean2(HKDF_COUNTER);
    if (length === okm.length)
      return okm;
    const res = okm.slice(0, length);
    clean2(okm);
    return res;
  }
  var hkdf = (hash, ikm, salt, info, length) => {
    ahash(hash);
    if (salt === void 0)
      salt = new Uint8Array(hash.outputLen);
    const HMAC = hmac.create(hash, salt).update(ikm);
    return expand(hash, HMAC.digest(), info, length, HMAC);
  };

  // packages/protocol/src/index.ts
  var HKDF_SALT = "nopear/v3";
  var REPLAY_WINDOW_MS = 5 * 60 * 1e3;
  var PAGE_MAX = 500;
  var FILE_READ_MAX_BYTES = 100 * 1024 * 1024;
  var RPC_TIMEOUT_MS = 6e4;
  var BINARY_RPC_TIMEOUT_MS = 3e5;
  var SSE_PING_MS = 15e3;
  var SSE_STALL_MS = 4e4;
  var TUNNEL_MAX_FRAME_BYTES = 160 * 1024 * 1024;
  var CLAIM_TOKEN_TTL_MS = 10 * 60 * 1e3;
  var SAAS_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1e3;
  var HEADER_CLIENT = "x-nopear-client";
  var HEADER_PLAIN = "x-nopear-plain";
  var INSTALL_CODE_TTL_MS = 30 * 60 * 1e3;
  var MEMORY_MAX_BYTES = 64 * 1024;
  var PLAINTEXT_DISABLED_MESSAGE = "plaintext disabled on this worker";
  function sessionKey(workerId, sessionId) {
    return `${workerId}/${sessionId}`;
  }
  var THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  var AGENT_RUNTIMES = ["pi", "claude", "codex", "agy", "grok"];
  var ACTIVE_TASK_STATES = ["queued", "running", "paused"];
  var isActiveTask = (t) => ACTIVE_TASK_STATES.includes(t.state);
  var CARD_STATES = ["inbox", "queued", "running", "review", "done"];
  var CARD_MOVE_STATES = ["inbox", "queued", "done"];
  function memoryKey(scope, projectId) {
    if (scope === "global") return "global";
    if (!projectId) throw new Error("memoryKey: projectId is required for project scope");
    return `project:${projectId}`;
  }
  var str = (description) => description ? { type: "string", description } : { type: "string" };
  var nullableStr = (description) => description ? { type: ["string", "null"], description } : { type: ["string", "null"] };
  var obj = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });
  var MEMORY_SCOPES = ["global", "project"];
  var PATH_DESC = "\u8C03\u7528\u65B9\u673A\u5668\u4E0A\u7684\u9879\u76EE\u7EDD\u5BF9\u8DEF\u5F84";
  var TOOL_CATALOG = [
    { name: "project_list", description: "\u5217\u9879\u76EE\uFF08\u542B paths\u3001\u9879\u76EE\u8BB0\u5FC6\u524D 200 \u5B57\uFF09", parameters: obj({}) },
    { name: "project_get", description: "\u9879\u76EE\u8BE6\u60C5 + \u9879\u76EE\u8BB0\u5FC6\u5168\u6587 + \u5404\u72B6\u6001\u5361\u7247\u8BA1\u6570", parameters: obj({ projectId: str() }, ["projectId"]) },
    {
      name: "project_create",
      description: "\u65B0\u5EFA\u9879\u76EE\uFF1Bpath \u8BB0\u4E3A\u8C03\u7528\u65B9\u673A\u5668\u7684\u8DEF\u5F84\uFF08\u8C03\u7528\u65B9\u673A\u5668\u4E3A null \u65F6\u7ED9 path \u2192 bad_request\uFF09",
      parameters: obj({ name: str(), description: str(), path: str(PATH_DESC) }, ["name"])
    },
    {
      name: "project_update",
      description: "\u4FEE\u6539\u9879\u76EE\uFF1Bpath \u53EA\u6539\u8C03\u7528\u65B9\u673A\u5668\u90A3\u4E00\u9879\uFF08\u8C03\u7528\u65B9\u673A\u5668\u4E3A null \u65F6\u7ED9 path \u2192 bad_request\uFF09",
      parameters: obj({ projectId: str(), name: str(), description: str(), path: str(PATH_DESC) }, ["projectId"])
    },
    {
      name: "card_list",
      description: "\u5217\u5361\u7247\uFF08\u53EF\u6309\u9879\u76EE\u3001\u72B6\u6001\u3001\u673A\u5668\u7B5B\u9009\uFF09",
      parameters: obj({ projectId: str(), state: { type: "string", enum: CARD_STATES }, workerId: str() })
    },
    {
      name: "card_create",
      description: "\u65B0\u5EFA\u5361\u7247\uFF0C\u4E00\u5F8B\u8FDB\u6536\u4EF6\u7BB1",
      parameters: obj({ title: str(), body: str("\u9700\u6C42\u63CF\u8FF0\uFF08markdown\uFF09"), projectId: nullableStr() }, ["title"])
    },
    {
      name: "card_update",
      description: "\u4FEE\u6539\u5361\u7247\u6807\u9898/\u63CF\u8FF0/\u9879\u76EE\uFF0C\u4E0D\u6539\u72B6\u6001",
      parameters: obj({ cardId: str(), title: str(), body: str(), projectId: nullableStr() }, ["cardId"])
    },
    {
      name: "card_move",
      description: "\u79FB\u52A8\u5361\u7247\u5230 inbox / queued / done\uFF1B\u79FB\u5230 queued \u5FC5\u987B\u5E26 workerId\uFF08=\u6D3E\u7ED9\u8BE5\u673A\u5668\uFF09\uFF1B\u672A\u7ED9 order \u65F6\u6392\u5230\u8BE5\u5217\u672B\u5C3E",
      parameters: obj(
        { cardId: str(), state: { type: "string", enum: CARD_MOVE_STATES }, workerId: str("\u79FB\u5230 queued \u65F6\u7684\u6267\u884C\u673A\u5668"), order: { type: "number" } },
        ["cardId", "state"]
      )
    },
    {
      name: "memory_get",
      description: "\u8BFB\u534F\u4F5C\u8BB0\u5FC6\uFF08\u5168\u5C40\u6216\u9879\u76EE\uFF09",
      parameters: obj({ scope: { type: "string", enum: MEMORY_SCOPES }, projectId: nullableStr() }, ["scope"])
    },
    {
      name: "memory_update",
      description: "\u5199\u534F\u4F5C\u8BB0\u5FC6\uFF1Breplace = \u6574\u4F53\u66FF\u6362\uFF0Cappend = \u539F\u5185\u5BB9\u672B\u5C3E\u52A0\u6362\u884C\u540E\u8FFD\u52A0",
      parameters: obj(
        { scope: { type: "string", enum: MEMORY_SCOPES }, projectId: nullableStr(), content: str(), mode: { type: "string", enum: ["replace", "append"] } },
        ["scope", "content", "mode"]
      )
    },
    { name: "machine_list", description: "\u673A\u5668 + \u5728\u7EBF\u72B6\u6001 + \u5404\u673A\u5668 running \u72B6\u6001\u7684\u5361", parameters: obj({}) },
    {
      name: "session_list",
      description: "\u8DE8\u673A\u5668\u4F1A\u8BDD\u7D22\u5F15\uFF08\u540C GET /api/sessions\uFF09\uFF1BE2E \u5F00\u5173\u4E0B\u90FD\u53EF\u7528",
      parameters: obj({
        projectId: str(),
        workerId: str(),
        q: str("\u6807\u9898/\u9884\u89C8\u4E0D\u533A\u5206\u5927\u5C0F\u5199\u5B50\u4E32\u5339\u914D"),
        limit: { type: "integer", minimum: 1, maximum: 500 }
      })
    },
    {
      name: "session_history",
      description: "\u8BFB\u67D0\u53F0\u673A\u5668\u67D0\u4E2A\u4F1A\u8BDD\u7684\u5386\u53F2\u6D88\u606F\uFF08\u4EE3\u7406 messages.page\uFF09\uFF0C\u8FD4\u56DE {messages:[{role, ts, text}]}\uFF1BE2E \u5F00\u542F\u65F6\u4E0D\u53EF\u7528",
      parameters: obj({ workerId: str(), sessionId: str(), limit: { type: "integer", minimum: 1, maximum: PAGE_MAX } }, ["workerId", "sessionId"])
    },
    {
      name: "session_start",
      description: "\u5728\u6307\u5B9A\u673A\u5668\u4E0A\u6D3E\u751F\u65B0\u4F1A\u8BDD\uFF08\u4EE3\u7406 sessions.create\uFF09\uFF1B\u9ED8\u8BA4\u7EE7\u627F\u5F53\u524D\u4F1A\u8BDD\u7684 runtime/model\uFF1B\u8DE8\u673A\u5668\u6D3E\u6D3B\u9700\u5728\u8D26\u53F7\u8BBE\u7F6E\u4E2D\u5F00\u542F\u300C\u8DE8\u673A\u5668\u6D3E\u751F\u4F1A\u8BDD\u300D\uFF1B\u8FD4\u56DE {sessionId}\uFF1BE2E \u5F00\u542F\u65F6\u4E0D\u53EF\u7528",
      parameters: obj({
        workerId: str(),
        prompt: str(),
        projectId: str(),
        cwd: str(),
        runtime: { type: "string", enum: AGENT_RUNTIMES },
        model: str()
      }, ["workerId", "prompt"])
    },
    {
      name: "session_tag",
      description: "\u7ED9\u4F1A\u8BDD\u6253/\u6E05\u9879\u76EE\u6807\u7B7E\uFF08\u4EE3\u7406 sessions.update\uFF1BprojectId \u4E3A null \u6E05\u9664\uFF09\uFF1BE2E \u5F00\u542F\u65F6\u4E0D\u53EF\u7528",
      parameters: obj({ workerId: str(), sessionId: str(), projectId: nullableStr() }, ["workerId", "sessionId", "projectId"])
    }
  ];
  var BINARY_OPS = ["files.read", "blobs.get"];
  function isBinaryOp(op) {
    return BINARY_OPS.includes(op);
  }

  // packages/core/src/crypto.ts
  var enc = new TextEncoder();
  var dec = new TextDecoder("utf-8", { fatal: true });
  var utf8 = {
    encode: (s) => enc.encode(s),
    decode: (b) => dec.decode(b)
  };
  var B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  var B64_CODES = Uint8Array.from(B64, (c) => c.charCodeAt(0));
  var B64_DECODE = new Uint8Array(128).fill(255);
  for (let i = 0; i < 64; i++) B64_DECODE[B64_CODES[i]] = i;
  var ENC_CHUNK = 24 * 1024;
  function b64Val(s, i) {
    const c = s.charCodeAt(i);
    const v = c < 128 ? B64_DECODE[c] : 255;
    if (v === 255) throw new Error("invalid base64url character");
    return v;
  }
  function fallbackEncode(bytes) {
    const parts = [];
    const codes = new Uint8Array(Math.ceil(Math.min(bytes.length, ENC_CHUNK) / 3) * 4);
    for (let start = 0; start < bytes.length; start += ENC_CHUNK) {
      const end = Math.min(start + ENC_CHUNK, bytes.length);
      let o = 0;
      let i = start;
      for (; i + 2 < end; i += 3) {
        const n = bytes[i] << 16 | bytes[i + 1] << 8 | bytes[i + 2];
        codes[o++] = B64_CODES[n >> 18];
        codes[o++] = B64_CODES[n >> 12 & 63];
        codes[o++] = B64_CODES[n >> 6 & 63];
        codes[o++] = B64_CODES[n & 63];
      }
      const rest = end - i;
      if (rest === 1) {
        const n = bytes[i] << 16;
        codes[o++] = B64_CODES[n >> 18];
        codes[o++] = B64_CODES[n >> 12 & 63];
      } else if (rest === 2) {
        const n = bytes[i] << 16 | bytes[i + 1] << 8;
        codes[o++] = B64_CODES[n >> 18];
        codes[o++] = B64_CODES[n >> 12 & 63];
        codes[o++] = B64_CODES[n >> 6 & 63];
      }
      parts.push(dec.decode(codes.subarray(0, o)));
    }
    return parts.join("");
  }
  function fallbackDecode(s) {
    const len = s.length;
    const rem = len & 3;
    if (rem === 1) throw new Error("invalid base64url length");
    const out = new Uint8Array((len >> 2) * 3 + (rem ? rem - 1 : 0));
    const full = len - rem;
    let o = 0;
    let i = 0;
    for (; i < full; i += 4) {
      const n = b64Val(s, i) << 18 | b64Val(s, i + 1) << 12 | b64Val(s, i + 2) << 6 | b64Val(s, i + 3);
      out[o++] = n >> 16;
      out[o++] = n >> 8;
      out[o++] = n;
    }
    if (rem === 2) {
      const a = b64Val(s, i);
      const b = b64Val(s, i + 1);
      if (b & 15) throw new Error("non-canonical base64url");
      out[o++] = a << 2 | b >> 4;
    } else if (rem === 3) {
      const a = b64Val(s, i);
      const b = b64Val(s, i + 1);
      const c = b64Val(s, i + 2);
      if (c & 3) throw new Error("non-canonical base64url");
      out[o++] = a << 2 | b >> 4;
      out[o++] = b << 4 | c >> 2;
    }
    return out;
  }
  var B64URL_RE = /^[A-Za-z0-9_-]*$/;
  function assertCanonical(s) {
    const rem = s.length & 3;
    if (rem === 1) throw new Error("invalid base64url length");
    if (!B64URL_RE.test(s)) throw new Error("invalid base64url character");
    if (rem !== 0 && b64Val(s, s.length - 1) & (rem === 2 ? 15 : 3)) throw new Error("non-canonical base64url");
  }
  var nativeToBase64 = Uint8Array.prototype.toBase64;
  var nativeFromBase64 = Uint8Array.fromBase64;
  var NodeBuffer = globalThis.Buffer;
  var encodeImpl = nativeToBase64 ? (bytes) => nativeToBase64.call(bytes, { alphabet: "base64url", omitPadding: true }) : NodeBuffer ? (bytes) => NodeBuffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64url") : fallbackEncode;
  var decodeImpl = nativeFromBase64 ? (s) => {
    assertCanonical(s);
    return nativeFromBase64(s, { alphabet: "base64url" });
  } : NodeBuffer ? (s) => {
    assertCanonical(s);
    const b = NodeBuffer.from(s, "base64url");
    return b.byteOffset === 0 && b.byteLength === b.buffer.byteLength ? new Uint8Array(b.buffer, 0, b.byteLength) : new Uint8Array(b);
  } : fallbackDecode;
  function b64url(bytes) {
    return encodeImpl(bytes);
  }
  function fromB64url(s) {
    return decodeImpl(s);
  }
  function randomBytes3(n) {
    return randomBytes(n);
  }
  function randomId(bytes) {
    return b64url(randomBytes3(bytes ?? 16));
  }
  function generateClientKey() {
    const priv = randomBytes3(32);
    return { priv, pub: publicKeyOf(priv) };
  }
  function publicKeyOf(priv) {
    return b64url(x25519.getPublicKey(priv));
  }
  function decodeKey32(b64, what) {
    const raw = fromB64url(b64);
    if (raw.length !== 32) throw new Error(`${what} must be 32 bytes`);
    return raw;
  }
  function deriveKey(ourPriv, peerPubB64, workerId, clientPubB64) {
    const shared = x25519.getSharedSecret(ourPriv, decodeKey32(peerPubB64, "public key"));
    return hkdf(sha256, shared, utf8.encode(HKDF_SALT), utf8.encode(`${workerId}:${clientPubB64}`), 32);
  }
  var NONCE = 12;
  var TAG = 16;
  var KEY = 32;
  function assertKey(key) {
    if (key.length !== KEY) throw new Error("key must be 32 bytes");
  }
  function seal(key, plaintext) {
    assertKey(key);
    const nonce = randomBytes3(NONCE);
    const ctTag = gcm(key, nonce).encrypt(plaintext);
    const out = new Uint8Array(NONCE + ctTag.length);
    out.set(nonce, 0);
    out.set(ctTag, NONCE);
    return out;
  }
  function open(key, sealed) {
    assertKey(key);
    if (sealed.length < NONCE + TAG) throw new Error("ciphertext too short");
    return gcm(key, sealed.subarray(0, NONCE)).decrypt(sealed.subarray(NONCE));
  }
  function encodeFrame(header, body) {
    const h = utf8.encode(JSON.stringify(header));
    const b = body ?? new Uint8Array(0);
    const out = new Uint8Array(4 + h.length + b.length);
    new DataView(out.buffer).setUint32(0, h.length, false);
    out.set(h, 4);
    out.set(b, 4 + h.length);
    return out;
  }
  function decodeFrame(bytes) {
    if (bytes.length < 4) throw new Error("frame too short");
    const len = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, false);
    if (4 + len > bytes.length) throw new Error("frame header length out of range");
    const header = JSON.parse(utf8.decode(bytes.subarray(4, 4 + len)));
    return { header, body: bytes.subarray(4 + len) };
  }

  // packages/core/src/sse.ts
  function createSseParser(onMessage) {
    let buf = "";
    let data = null;
    let event;
    let id;
    const dispatch = () => {
      if (data !== null) {
        const m = { data: data.join("\n") };
        if (event !== void 0) m.event = event;
        if (id !== void 0) m.id = id;
        onMessage(m);
      }
      data = null;
      event = void 0;
      id = void 0;
    };
    const line = (l) => {
      if (l === "") return dispatch();
      if (l.startsWith(":")) return;
      const i = l.indexOf(":");
      const field = i < 0 ? l : l.slice(0, i);
      let value = i < 0 ? "" : l.slice(i + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "data") (data ??= []).push(value);
      else if (field === "event") event = value;
      else if (field === "id") id = value;
    };
    const drain = (final) => {
      for (; ; ) {
        const m = /\r\n|\r|\n/.exec(buf);
        if (!m) break;
        if (!final && m[0] === "\r" && m.index === buf.length - 1) break;
        line(buf.slice(0, m.index));
        buf = buf.slice(m.index + m[0].length);
      }
    };
    return {
      push(chunk) {
        buf += chunk;
        drain(false);
      },
      end() {
        drain(true);
        if (buf) {
          line(buf);
          buf = "";
        }
        dispatch();
      }
    };
  }
  async function readSse(res, onMessage, signal, onActivity) {
    if (!res.body) return;
    const reader = res.body.getReader();
    const dec2 = new TextDecoder();
    const parser = createSseParser(onMessage);
    const onAbort = () => {
      void reader.cancel().catch(() => {
      });
    };
    if (signal?.aborted) onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      for (; ; ) {
        let r;
        try {
          r = await reader.read();
        } catch (e) {
          if (signal?.aborted) return;
          throw e;
        }
        if (r.done) break;
        try {
          onActivity?.();
        } catch {
        }
        parser.push(dec2.decode(r.value, { stream: true }));
        if (signal?.aborted) return;
      }
      parser.push(dec2.decode());
      parser.end();
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }
  function stallWatchdog(parent, ms) {
    const ctl = new AbortController();
    let stalled = false;
    let timer = null;
    const onParent = () => {
      clear();
      ctl.abort();
    };
    const clear = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const arm = () => {
      clear();
      if (ctl.signal.aborted || !(ms > 0) || !Number.isFinite(ms)) return;
      timer = setTimeout(() => {
        timer = null;
        stalled = true;
        ctl.abort();
      }, ms);
    };
    if (parent.aborted) ctl.abort();
    else {
      parent.addEventListener("abort", onParent, { once: true });
      arm();
    }
    return {
      signal: ctl.signal,
      get stalled() {
        return stalled;
      },
      kick: arm,
      dispose() {
        clear();
        parent.removeEventListener("abort", onParent);
      }
    };
  }

  // packages/core/src/saas.ts
  var SaasError = class extends Error {
    constructor(status, code, message) {
      super(message);
      this.status = status;
      this.code = code;
      this.name = "SaasError";
    }
    status;
    code;
  };
  async function errorFromResponse(res) {
    try {
      const j = await res.json();
      return { code: j.error?.code ?? `http_${res.status}`, message: j.error?.message ?? res.statusText };
    } catch {
      return { code: `http_${res.status}`, message: res.statusText || `HTTP ${res.status}` };
    }
  }
  function query(q) {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) if (v !== void 0) p.set(k, String(v));
    const s = p.toString();
    return s ? `?${s}` : "";
  }
  var SaasClient = class {
    baseUrl;
    platform;
    getToken;
    constructor(opts) {
      this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
      this.platform = opts.platform;
      this.getToken = opts.getToken;
    }
    headers(extra = {}) {
      const t = this.getToken();
      return { ...t ? { authorization: `Bearer ${t}` } : {}, ...extra };
    }
    async json(method, path, body) {
      const init = { method, headers: this.headers(body !== void 0 ? { "content-type": "application/json" } : {}) };
      if (body !== void 0) init.body = JSON.stringify(body);
      const res = await this.platform.fetch(this.baseUrl + path, init);
      if (!res.ok) {
        const e = await errorFromResponse(res);
        throw new SaasError(res.status, e.code, e.message);
      }
      if (res.status === 204) return void 0;
      const text = await res.text();
      return text ? JSON.parse(text) : void 0;
    }
    config() {
      return this.json("GET", "/api/config");
    }
    devLogin(email) {
      return this.json("POST", "/api/auth/dev", { email });
    }
    googleStartUrl(redirect) {
      return `${this.baseUrl}/api/auth/google/start?redirect=${encodeURIComponent(redirect)}`;
    }
    me() {
      return this.json("GET", "/api/me");
    }
    async logout() {
      await this.json("POST", "/api/auth/logout");
    }
    registerClient(clientPub, label) {
      return this.json("POST", "/api/clients", { clientPub, label });
    }
    listClients() {
      return this.json("GET", "/api/clients");
    }
    async deleteClient(clientPub) {
      await this.json("DELETE", `/api/clients/${encodeURIComponent(clientPub)}`);
    }
    machines() {
      return this.json("GET", "/api/machines");
    }
    claim(workerId, claimToken, label) {
      return this.json("POST", "/api/machines/claim", label !== void 0 ? { workerId, claimToken, label } : { workerId, claimToken });
    }
    async updateMachine(workerId) {
      return this.json("POST", `/api/machines/${encodeURIComponent(workerId)}/update`, {});
    }
    async renameMachine(workerId, label) {
      await this.json("PATCH", `/api/machines/${encodeURIComponent(workerId)}`, { label });
    }
    async removeMachine(workerId) {
      await this.json("DELETE", `/api/machines/${encodeURIComponent(workerId)}`);
    }
    createPreview(workerId, port, path) {
      return this.json("POST", `/api/machines/${encodeURIComponent(workerId)}/preview`, path !== void 0 ? { port, path } : { port });
    }
    // ---------- login allowlist admin ----------
    allowlist() {
      return this.json("GET", "/api/admin/allowlist");
    }
    putAllowlist(email, role) {
      return this.json("PUT", `/api/admin/allowlist/${encodeURIComponent(email)}`, { role });
    }
    async deleteAllowlist(email) {
      await this.json("DELETE", `/api/admin/allowlist/${encodeURIComponent(email)}`);
    }
    // ---------- admin console ----------
    adminOverview() {
      return this.json("GET", "/api/admin/overview");
    }
    adminUsers() {
      return this.json("GET", "/api/admin/users");
    }
    adminSetDisabled(userId, disabled) {
      return this.json("PATCH", `/api/admin/users/${encodeURIComponent(userId)}`, { disabled });
    }
    adminRequests() {
      return this.json("GET", "/api/admin/requests");
    }
    adminApproveRequest(email, role) {
      return this.json("POST", `/api/admin/requests/${encodeURIComponent(email)}/approve`, { role });
    }
    async adminRejectRequest(email) {
      await this.json("POST", `/api/admin/requests/${encodeURIComponent(email)}/reject`, {});
    }
    async adminDeleteRequest(email) {
      await this.json("DELETE", `/api/admin/requests/${encodeURIComponent(email)}`);
    }
    adminMachines() {
      return this.json("GET", "/api/admin/machines");
    }
    adminRemoveMachine(workerId) {
      return this.json("DELETE", `/api/admin/machines/${encodeURIComponent(workerId)}`);
    }
    // ---------- collaboration hub ----------
    settings() {
      return this.json("GET", "/api/settings");
    }
    patchSettings(patch) {
      return this.json("PATCH", "/api/settings", patch);
    }
    projects() {
      return this.json("GET", "/api/projects");
    }
    project(id) {
      return this.json("GET", `/api/projects/${encodeURIComponent(id)}`);
    }
    createProject(input) {
      return this.json("POST", "/api/projects", input);
    }
    updateProject(id, patch) {
      return this.json("PATCH", `/api/projects/${encodeURIComponent(id)}`, patch);
    }
    async deleteProject(id) {
      await this.json("DELETE", `/api/projects/${encodeURIComponent(id)}`);
    }
    cards(filter = {}) {
      return this.json("GET", `/api/cards${query(filter)}`);
    }
    createCard(input) {
      return this.json("POST", "/api/cards", input);
    }
    updateCard(id, patch) {
      return this.json("PATCH", `/api/cards/${encodeURIComponent(id)}`, patch);
    }
    async deleteCard(id) {
      await this.json("DELETE", `/api/cards/${encodeURIComponent(id)}`);
    }
    memory(scope, projectId) {
      return this.json("GET", `/api/memory${query(projectId !== null ? { scope, projectId } : { scope })}`);
    }
    putMemory(scope, projectId, content) {
      return this.json("PUT", "/api/memory", { scope, projectId, content });
    }
    sessionIndex(q = {}) {
      return this.json("GET", `/api/sessions${query(q)}`);
    }
    createApiToken(label) {
      return this.json("POST", "/api/tokens", { label });
    }
    apiTokens() {
      return this.json("GET", "/api/tokens");
    }
    async deleteApiToken(id) {
      await this.json("DELETE", `/api/tokens/${encodeURIComponent(id)}`);
    }
    createInstallCode(label) {
      return this.json("POST", "/api/machines/install-code", label !== void 0 ? { label } : {});
    }
    /** Plaintext SSE of machine presence. Resolves when the stream ends, `signal` aborts or the stream stalls (no bytes
     *  for `opts.stallMs`, default SSE_STALL_MS — the caller reconnects); throws on HTTP error. */
    async events(onEvent, signal, opts = {}) {
      const wd = stallWatchdog(signal, opts.stallMs ?? SSE_STALL_MS);
      const activity = () => {
        wd.kick();
        try {
          opts.onActivity?.();
        } catch {
        }
      };
      try {
        let res;
        try {
          res = await this.platform.fetch(`${this.baseUrl}/api/events`, { headers: this.headers({ accept: "text/event-stream" }), signal: wd.signal });
        } catch (e) {
          if (wd.signal.aborted) return;
          throw e;
        }
        if (!res.ok) {
          const e = await errorFromResponse(res);
          throw new SaasError(res.status, e.code, e.message);
        }
        activity();
        await readSse(res, (m) => {
          if (!m.data) return;
          try {
            onEvent(JSON.parse(m.data));
          } catch {
          }
        }, wd.signal, activity);
      } finally {
        wd.dispose();
      }
    }
    rawPost(path, body, headers, signal) {
      const init = { method: "POST", headers: this.headers({ "content-type": "application/octet-stream", ...headers }), body };
      if (signal) init.signal = signal;
      return this.platform.fetch(this.baseUrl + path, init);
    }
  };

  // packages/core/src/channel.ts
  var RpcCallError = class extends Error {
    constructor(code, message, status) {
      super(message);
      this.code = code;
      this.status = status;
      this.name = "RpcCallError";
    }
    code;
    status;
  };
  var WorkerChannel = class {
    workerId;
    saas;
    clientPub;
    key;
    plain;
    onStaleSettings;
    /** Sticky: this worker refused plaintext (NOPEAR_E2E=required) → always seal, whatever `plain()` says. */
    forceSealed = false;
    /** `plain()` is read per request: true → plaintext frames + `x-nopear-plain: 1` (account `settings.e2e === false`).
     *  `onStaleSettings` fires when the SaaS refuses a plaintext request with 409 `e2e_enabled` (account E2E is on but
     *  `plain()` still said off) so the owner can re-fetch settings. */
    constructor(opts) {
      this.saas = opts.saas;
      this.workerId = opts.workerId;
      this.clientPub = opts.clientKey.pub;
      this.key = deriveKey(opts.clientKey.priv, opts.workerPub, opts.workerId, opts.clientKey.pub);
      this.plain = opts.plain ?? (() => false);
      this.onStaleSettings = opts.onStaleSettings;
    }
    usePlain() {
      return !this.forceSealed && this.plain();
    }
    /** A failed plaintext request that was never executed and should be retried once sealed:
     *  - worker requires E2E (400 plaintext disabled) → sticky: this channel seals from now on;
     *  - SaaS says account E2E is on (409 `e2e_enabled`, stale settings) → this request only; owner re-fetches settings. */
    async plainRefused(res) {
      const e = await errorFromResponse(res);
      if (res.status === 400 && e.message === PLAINTEXT_DISABLED_MESSAGE) {
        this.forceSealed = true;
        return { refused: true, ...e };
      }
      if (res.status === 409 && e.code === "e2e_enabled") {
        try {
          this.onStaleSettings?.();
        } catch {
        }
        return { refused: true, ...e };
      }
      return { refused: false, ...e };
    }
    request(op, args, plain) {
      const frame = encodeFrame({ v: 3, rid: randomId(16), ts: Date.now(), op, args });
      return plain ? frame : seal(this.key, frame);
    }
    headers(plain, extra = {}) {
      return { [HEADER_CLIENT]: this.clientPub, ...plain ? { [HEADER_PLAIN]: "1" } : {}, ...extra };
    }
    path(kind) {
      return `/api/w/${encodeURIComponent(this.workerId)}/${kind}`;
    }
    async rpc(op, args, opts = {}) {
      const ctl = new AbortController();
      const timeout = opts.timeoutMs ?? (isBinaryOp(op) ? BINARY_RPC_TIMEOUT_MS : RPC_TIMEOUT_MS);
      const timer = setTimeout(() => ctl.abort(), timeout);
      const onAbort = () => ctl.abort();
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      let plain = this.usePlain();
      const post = async () => {
        try {
          return await this.saas.rawPost(this.path("rpc"), this.request(op, args, plain), this.headers(plain), ctl.signal);
        } catch (e) {
          if (ctl.signal.aborted && !opts.signal?.aborted) throw new RpcCallError("timeout", `${op} timed out`, 504);
          throw new RpcCallError("network", e instanceof Error ? e.message : String(e));
        }
      };
      try {
        let res = await post();
        if (!res.ok && plain) {
          const e = await this.plainRefused(res);
          if (!e.refused) throw new RpcCallError(e.code, e.message, res.status);
          plain = false;
          res = await post();
        }
        if (!res.ok) {
          const e = await errorFromResponse(res);
          throw new RpcCallError(e.code, e.message, res.status);
        }
        let bytes;
        try {
          bytes = new Uint8Array(await res.arrayBuffer());
        } catch (e) {
          if (ctl.signal.aborted && !opts.signal?.aborted) throw new RpcCallError("timeout", `${op} timed out`, 504);
          throw new RpcCallError("network", e instanceof Error ? e.message : String(e));
        }
        let frame;
        try {
          frame = decodeFrame(plain ? bytes : open(this.key, bytes));
        } catch {
          throw new RpcCallError("bad_response", "undecryptable response");
        }
        const h = frame.header;
        if (!h.ok) throw new RpcCallError(h.error.code, h.error.message);
        if (isBinaryOp(op)) {
          const r = { bytes: frame.body, mediaType: h.mediaType ?? "application/octet-stream" };
          if (h.name !== void 0) r.name = h.name;
          return r;
        }
        return h.result;
      } finally {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
      }
    }
    /** Open a watch and read it until it ends. `ended: 'closed'` = the stream closed, `signal` aborted, or it stalled
     *  (no bytes — events or `: ping` — for `opts.stallMs`, default SSE_STALL_MS); the caller reopens as usual. */
    async watch(op, args, onEvent, parent, opts = {}) {
      const wd = stallWatchdog(parent, opts.stallMs ?? SSE_STALL_MS);
      try {
        return await this.watchOnce(op, args, onEvent, wd.signal, () => {
          wd.kick();
          try {
            opts.onActivity?.();
          } catch {
          }
        });
      } finally {
        wd.dispose();
      }
    }
    async watchOnce(op, args, onEvent, signal, activity) {
      let plain = this.usePlain();
      const post = () => this.saas.rawPost(this.path("watch"), this.request(op, args, plain), this.headers(plain, { accept: "text/event-stream" }), signal).catch((e) => {
        if (signal.aborted) return null;
        throw new RpcCallError("network", e instanceof Error ? e.message : String(e));
      });
      let res = await post();
      if (!res) return { ended: "closed" };
      if (!res.ok && plain) {
        const e = await this.plainRefused(res);
        if (!e.refused) throw new RpcCallError(e.code, e.message, res.status);
        plain = false;
        res = await post();
        if (!res) return { ended: "closed" };
      }
      if (!res.ok) {
        const e = await errorFromResponse(res);
        throw new RpcCallError(e.code, e.message, res.status);
      }
      activity();
      let result = { ended: "closed" };
      const stop = new AbortController();
      const onAbort = () => stop.abort();
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        await readSse(res, (m) => {
          if (stop.signal.aborted) return;
          if (m.event === "offline") {
            result = { ended: "offline" };
            stop.abort();
            return;
          }
          if (m.event === "end") {
            result = m.data ? { ended: "end", code: m.data } : { ended: "end" };
            stop.abort();
            return;
          }
          if (!m.data) return;
          let ev;
          try {
            const bytes = fromB64url(m.data);
            ev = decodeFrame(plain ? bytes : open(this.key, bytes)).header;
          } catch {
            return;
          }
          onEvent(ev);
        }, stop.signal, activity);
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
      if (plain && result.ended === "end" && result.code === "plaintext_disabled" && this.plain()) this.forceSealed = true;
      return result;
    }
  };

  // packages/core/src/timeline.ts
  var LOCAL = "local:";
  var localId = (clientMsgId) => `${LOCAL}${clientMsgId}`;
  var isLocal = (m) => m.id.startsWith(LOCAL);
  var textOf = (m) => m.blocks.map((b) => b.type === "text" ? b.text : "").join("");
  function emptyTimeline() {
    return { messages: [], hasMore: true, prompts: [], tasks: [], queue: [], btw: [], progress: {}, pending: {} };
  }
  function withoutPending(s, ids) {
    if (ids.length === 0) return s;
    const pending = { ...s.pending };
    for (const id of ids) delete pending[id];
    const drop = new Set(ids.map(localId));
    return { ...s, pending, messages: s.messages.filter((m) => !drop.has(m.id)) };
  }
  function upsert(s, message, replaces) {
    let msgs = s.messages;
    let next = s;
    if (message.clientMsgId && (s.pending[message.clientMsgId] || msgs.some((m) => m.id === localId(message.clientMsgId)))) {
      replaces = replaces ?? localId(message.clientMsgId);
      const pending = { ...s.pending };
      delete pending[message.clientMsgId];
      next = { ...s, pending };
    }
    const existing = msgs.findIndex((m) => m.id === message.id);
    const repl = replaces ? msgs.findIndex((m) => m.id === replaces) : -1;
    msgs = [...msgs];
    if (repl >= 0) {
      msgs[repl] = message;
      if (existing >= 0 && existing !== repl) msgs.splice(existing, 1);
    } else if (existing >= 0) {
      msgs[existing] = message;
    } else {
      let at = msgs.length;
      while (at > 0 && isLocal(msgs[at - 1]) && message.role !== "user") at--;
      msgs.splice(at, 0, message);
    }
    return { ...next, messages: msgs };
  }
  function delta(s, messageId, index, kind, text) {
    const i = s.messages.findIndex((m) => m.id === messageId);
    const base = i >= 0 ? s.messages[i] : { id: messageId, sessionId: s.session?.id ?? "", role: "assistant", blocks: [], ts: (/* @__PURE__ */ new Date()).toISOString(), status: "streaming" };
    const blocks = [...base.blocks];
    const cur = blocks[index];
    if (cur && cur.type === kind) blocks[index] = { ...cur, text: cur.text + text };
    else {
      while (blocks.length < index) blocks.push({ type: "text", text: "" });
      blocks[index] = { type: kind, text };
    }
    const message = { ...base, blocks };
    const msgs = [...s.messages];
    if (i >= 0) msgs[i] = message;
    else msgs.push(message);
    return { ...s, messages: msgs };
  }
  function snapshot(s, e) {
    const locals = s.messages.filter(isLocal);
    const confirmed = s.messages.filter((m) => !isLocal(m));
    const first = e.messages[0];
    const at = first ? confirmed.findIndex((m) => m.id === first.id) : -1;
    const kept = at >= 0 ? confirmed.slice(0, at) : [];
    const ids = new Set(e.messages.map((m) => m.id));
    const messages = [...kept.filter((m) => !ids.has(m.id)), ...e.messages];
    const done = [];
    for (const p of Object.values(s.pending)) {
      const hit = e.messages.some((m) => m.role === "user" && (m.clientMsgId === p.clientMsgId || p.status === "sent" && textOf(m) === p.text));
      if (hit) done.push(p.clientMsgId);
    }
    const next = {
      ...s,
      session: e.session,
      messages: [...messages, ...locals],
      hasMore: at > 0 ? s.hasMore : e.hasMore,
      prompts: e.prompts,
      tasks: e.tasks,
      progress: {}
    };
    return withQueue(withoutPending(next, done), Array.isArray(e.queue) ? e.queue : []);
  }
  function withQueue(s, queue) {
    const now = new Set(queue.map((q) => q.id));
    const left = (s.queue ?? []).map((q) => q.id).filter((id) => !now.has(id));
    return { ...withoutPending(s, left), queue };
  }
  function upsertBtw(s, b) {
    if (s.btwHidden?.includes(b.id)) return s;
    const cur = s.btw ?? [];
    return { ...s, btw: cur.some((x) => x.id === b.id) ? cur.map((x) => x.id === b.id ? b : x) : [...cur, b] };
  }
  function dismissBtw(s, id) {
    return { ...s, btw: (s.btw ?? []).filter((x) => x.id !== id), btwHidden: [...(s.btwHidden ?? []).slice(-50), id] };
  }
  function applySessionEvent(s, e) {
    let n;
    switch (e.type) {
      case "snapshot":
        n = snapshot(s, e);
        break;
      case "message.upsert":
        n = upsert(s, e.message, e.replaces);
        break;
      case "message.delta":
        n = delta(s, e.messageId, e.index, e.kind, e.text);
        break;
      case "messages.removed": {
        const drop = new Set(e.ids);
        n = { ...s, messages: s.messages.filter((m) => !drop.has(m.id)) };
        break;
      }
      case "session.updated":
        n = { ...s, session: e.session };
        break;
      case "prompt.opened":
        n = { ...s, prompts: [...s.prompts.filter((p) => p.id !== e.prompt.id), e.prompt] };
        break;
      case "prompt.closed":
        n = { ...s, prompts: s.prompts.filter((p) => p.id !== e.promptId) };
        break;
      case "tasks":
        n = { ...s, tasks: e.tasks };
        break;
      case "queue":
        n = withQueue(s, e.items);
        break;
      case "tool.progress":
        n = { ...s, progress: { ...s.progress, [e.toolCallId]: e.text } };
        break;
      case "btw":
        n = upsertBtw(s, e.btw);
        break;
      default:
        n = s;
    }
    return { ...n, cursor: e.cursor };
  }
  function addOptimistic(s, p) {
    const blocks = [];
    if (p.text) blocks.push({ type: "text", text: p.text });
    for (const a of p.attachments ?? []) blocks.push({ type: "text", text: `\u{1F4CE} ${a.name}` });
    const message = { id: localId(p.clientMsgId), sessionId: s.session?.id ?? "", role: "user", blocks, ts: p.ts, status: "streaming", clientMsgId: p.clientMsgId };
    const pend = { clientMsgId: p.clientMsgId, text: p.text, status: "sending" };
    if (p.attachments) pend.attachments = p.attachments;
    return {
      ...s,
      messages: [...s.messages.filter((m) => m.id !== message.id), message],
      pending: { ...s.pending, [p.clientMsgId]: pend }
    };
  }
  function setPending(s, id, patch) {
    const p = s.pending[id];
    if (!p) return s;
    const next = { ...p, ...patch };
    if (patch.status !== "failed") delete next.error;
    return { ...s, pending: { ...s.pending, [id]: next } };
  }
  function markSendFailed(s, clientMsgId, error) {
    return setPending(s, clientMsgId, { status: "failed", error });
  }
  function markSent(s, clientMsgId) {
    return setPending(s, clientMsgId, { status: "sent" });
  }
  function markSending(s, clientMsgId) {
    return setPending(s, clientMsgId, { status: "sending" });
  }
  function dropPending(s, clientMsgId) {
    return withoutPending(s, [clientMsgId]);
  }
  function prependPage(s, page, hasMore) {
    const have = new Set(s.messages.map((m) => m.id));
    return { ...s, messages: [...page.filter((m) => !have.has(m.id)), ...s.messages], hasMore };
  }
  function dropQueued(s, id) {
    return withQueue(s, (s.queue ?? []).filter((q) => q.id !== id));
  }
  function selectMessages(s) {
    const owner = /* @__PURE__ */ new Map();
    const items = [];
    const queued = new Set((s.queue ?? []).map((q) => q.id));
    for (const m of s.messages) {
      if (queued.size && m.clientMsgId && queued.has(m.clientMsgId) && m.id.startsWith(LOCAL)) continue;
      if (m.role === "tool") {
        const results = m.blocks.filter((b) => b.type === "tool_result");
        const targets = results.map((r) => owner.get(r.toolCallId));
        if (results.length > 0 && targets.every(Boolean)) {
          results.forEach((r, i) => {
            targets[i].results[r.toolCallId] = r;
          });
          const images = m.blocks.filter((b) => b.type === "image");
          if (images.length) targets[0].resultImages[results[0].toolCallId] = images;
          const files = m.blocks.filter((b) => b.type === "file");
          if (files.length) targets[0].resultFiles[results[0].toolCallId] = files;
          continue;
        }
      }
      const item = { message: m, results: {}, resultImages: {}, resultFiles: {}, progress: {} };
      for (const b of m.blocks) {
        if (b.type === "tool_call") {
          owner.set(b.id, item);
          const p = s.progress[b.id];
          if (p !== void 0) item.progress[b.id] = p;
        }
      }
      if (m.clientMsgId && s.pending[m.clientMsgId] && m.id.startsWith(LOCAL)) item.pending = s.pending[m.clientMsgId];
      items.push(item);
    }
    return items;
  }

  // packages/core/src/notice.ts
  var LABEL = {
    completed: ["\u540E\u53F0\u4EFB\u52A1\u5B8C\u6210", "ok"],
    failed: ["\u540E\u53F0\u4EFB\u52A1\u5931\u8D25", "error"],
    paused: ["\u540E\u53F0\u4EFB\u52A1\u5DF2\u6682\u505C", "warn"],
    stopped: ["\u540E\u53F0\u4EFB\u52A1\u5DF2\u505C\u6B62", "warn"],
    attention: ["\u540E\u53F0\u4EFB\u52A1\u9700\u8981\u5904\u7406", "warn"]
  };
  function noticeView(m) {
    const n = m.notice;
    if (!n) return null;
    const text = m.blocks.map((b) => b.type === "text" ? b.text : "").join("\n");
    const [label, tone] = n.status ? LABEL[n.status] : ["\u540E\u53F0\u4EFB\u52A1\u901A\u77E5", "info"];
    const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
    const after = (lines[1] ?? "").replace(/\*\*/g, "");
    return { heading: n.agent ? `${label} \xB7 ${n.agent}` : label, summary: n.agent ? after : n.title, tone, text };
  }

  // packages/core/src/images.ts
  var IMAGE_BUDGET_BYTES = 3.5 * 1024 * 1024;
  var ATTACHMENTS_TOTAL_MAX_BYTES = 45 * 1024 * 1024;

  // packages/core/src/collab.ts
  var byOrder = (a, b) => a.order - b.order || (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0);
  function groupBoard(cards, projectId) {
    const out = { inbox: [], queued: {}, running: [], review: [], done: [] };
    for (const c of cards) {
      if (projectId !== void 0 && c.projectId !== projectId) continue;
      if (c.state === "queued") (out.queued[c.workerId ?? ""] ??= []).push(c);
      else out[c.state].push(c);
    }
    out.inbox.sort(byOrder);
    out.running.sort(byOrder);
    out.review.sort(byOrder);
    out.done.sort(byOrder);
    for (const list of Object.values(out.queued)) list.sort(byOrder);
    return out;
  }

  // packages/core/src/sessionGroups.ts
  function pickProjectTarget(p, o) {
    const candidates = [...o.current ? [o.current] : [], ...o.recent, ...Object.keys(p.paths)];
    const w = candidates.find((id) => o.online.has(id) && p.paths[id]);
    return w ? { workerId: w, cwd: p.paths[w] } : {};
  }
  var RUNTIME_THINKING_LEVELS = {
    pi: THINKING_LEVELS,
    claude: ["low", "medium", "high", "xhigh", "max"],
    agy: ["low", "medium", "high", "xhigh"],
    codex: ["low", "medium", "high", "xhigh"],
    grok: ["low", "medium", "high", "xhigh"]
  };
  function clampThinkingForRuntime(runtime, thinking) {
    const levels = RUNTIME_THINKING_LEVELS[runtime] ?? THINKING_LEVELS;
    if (levels.includes(thinking)) return thinking;
    return levels.includes("high") ? "high" : levels[0];
  }
  function pickProjectSessionDefaults(sessions, projectId, opts = {}) {
    if (!projectId) return null;
    const candidates = [];
    for (const s of sessions) {
      if (s.projectId === projectId) candidates.push(s);
    }
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => {
      if (a.archived !== b.archived) return a.archived ? 1 : -1;
      if (opts.workerId) {
        const aMatch = a.workerId === opts.workerId;
        const bMatch = b.workerId === opts.workerId;
        if (aMatch !== bMatch) return aMatch ? -1 : 1;
      }
      return b.lastActivityAt.localeCompare(a.lastActivityAt) || b.createdAt.localeCompare(a.createdAt);
    });
    const runtimes = opts.runtimes && opts.runtimes.length > 0 ? opts.runtimes : void 0;
    for (const s of candidates) {
      const rt = s.runtime ?? "pi";
      if (runtimes) {
        const rtInfo = runtimes.find((r) => r.id === rt);
        if (!rtInfo || !rtInfo.available) continue;
        const modelOk = Boolean(s.model) && (rtInfo.models.length === 0 || rtInfo.models.some((m) => m.id === s.model));
        const model2 = modelOk ? s.model : rtInfo.defaultModel || opts.defaultModel || s.model;
        const thinking2 = clampThinkingForRuntime(rt, s.thinking || opts.defaultThinking || "medium");
        return { runtime: rt, model: model2, thinking: thinking2, ...s.approvalMode ? { approvalMode: s.approvalMode } : {} };
      }
      if (rt !== "pi") continue;
      const model = s.model || opts.defaultModel || "";
      const thinking = clampThinkingForRuntime(rt, s.thinking || opts.defaultThinking || "medium");
      return { runtime: rt, model, thinking, ...s.approvalMode ? { approvalMode: s.approvalMode } : {} };
    }
    return null;
  }

  // packages/core/src/toolGroups.ts
  function toolCategory(name) {
    switch (name) {
      case "bash":
      case "powershell":
        return "command";
      case "read":
        return "read";
      case "write":
      case "edit":
        return "edit";
      case "grep":
      case "find":
      case "ls":
        return "search";
      case "subagent":
        return "subagent";
      default:
        return "other";
    }
  }
  function entryState(e, live = false) {
    if (e.result) return e.result.isError ? "error" : "ok";
    return e.progress !== void 0 || e.streaming || live ? "running" : "pending";
  }
  var PHRASE = {
    command: { verb: "\u8FD0\u884C\u4E86", unit: "\u6761", noun: "\u547D\u4EE4" },
    read: { verb: "\u8BFB\u53D6\u4E86", unit: "\u4E2A", noun: "\u6587\u4EF6" },
    edit: { verb: "\u4FEE\u6539\u4E86", unit: "\u4E2A", noun: "\u6587\u4EF6" },
    search: { verb: "\u641C\u7D22\u4E86", unit: "\u6B21", noun: "" },
    subagent: { verb: "\u542F\u52A8\u4E86", unit: "\u4E2A", noun: "\u5B50\u4EFB\u52A1" },
    other: { verb: "\u8C03\u7528\u4E86", unit: "\u4E2A", noun: "\u5DE5\u5177" }
  };
  function summarizeTools(entries, live = false) {
    const order = [];
    const counts = /* @__PURE__ */ new Map();
    let running = false;
    let failed = 0;
    let count = 0;
    for (const e of entries) {
      if (e.kind !== "tool") continue;
      const c = toolCategory(e.name);
      let k = counts.get(c);
      if (!k) {
        k = { n: 0, failed: 0 };
        counts.set(c, k);
        order.push(c);
      }
      k.n++;
      count++;
      const st = entryState(e, live);
      if (st === "error") {
        k.failed++;
        failed++;
      }
      if (st === "running") running = true;
    }
    const text = order.map((c) => {
      const { n, failed: f } = counts.get(c);
      const p = PHRASE[c];
      return `${p.verb} ${n} ${p.unit}${p.noun}${f ? `\uFF08${f} ${p.unit}\u5931\u8D25\uFF09` : ""}`;
    }).join("\uFF0C");
    return { text, running, failed, count };
  }
  function buildTurns(items) {
    const turns = [];
    let turn = null;
    let group = null;
    let held = [];
    const close = () => {
      if (turn) for (const t of held) turn.segments.push({ kind: "thinking", key: t.key, text: t.text, streaming: t.streaming });
      held = [];
      group = null;
    };
    const push = (s) => {
      close();
      turn.segments.push(s);
    };
    const addTool = (e) => {
      if (group) {
        group.entries.push(...held, e);
        held = [];
        return;
      }
      close();
      group = { kind: "tools", key: e.key, entries: [e] };
      turn.segments.push(group);
    };
    for (const it of items) {
      const m = it.message;
      if (m.role === "user" || m.role === "system") {
        close();
        turn = null;
        turns.push({ kind: "message", key: m.id, item: it });
        continue;
      }
      if (!turn) {
        turn = { kind: "assistant", key: m.id, segments: [] };
        turns.push(turn);
      }
      const streaming = m.status === "streaming";
      m.blocks.forEach((b, i) => {
        const key = `${m.id}:${i}`;
        switch (b.type) {
          case "text":
            if (b.text.trim()) push({ kind: "text", key, text: b.text });
            break;
          case "thinking": {
            const th = { kind: "thinking", key, text: b.text, streaming: streaming && i === m.blocks.length - 1 };
            if (group) held.push(th);
            else turn.segments.push({ kind: "thinking", key, text: th.text, streaming: th.streaming });
            break;
          }
          case "tool_call": {
            const e = { kind: "tool", key, name: b.name, input: b.input, streaming };
            const r = it.results[b.id];
            if (r) e.result = r;
            const p = it.progress[b.id];
            if (p !== void 0) e.progress = p;
            const im = it.resultImages[b.id];
            if (im?.length) e.images = im;
            addTool(e);
            it.resultFiles[b.id]?.forEach((f, j) => push({ kind: "file", key: `${key}:file${j}`, block: f }));
            break;
          }
          case "tool_result":
            addTool({ kind: "tool", key, name: b.toolName, result: b, streaming: false });
            break;
          case "image":
            push({ kind: "image", key, block: b });
            break;
          case "file":
            push({ kind: "file", key, block: b });
            break;
        }
      });
      if (m.status === "error") push({ kind: "error", key: `${m.id}:error`, text: m.errorText || "\u672C\u8F6E\u51FA\u9519" });
      else if (streaming && m.blocks.length === 0) push({ kind: "typing", key: `${m.id}:typing` });
    }
    close();
    return turns;
  }

  // packages/core/src/tasks.ts
  var activeTaskCount = (tasks) => tasks.filter(isActiveTask).length;
  function sessionActivity(s) {
    if (s.status === "running") return "running";
    if ((s.taskCount ?? 0) > 0) return "background";
    return s.status === "error" ? "error" : "idle";
  }

  // packages/core/src/machineUpdate.ts
  function mm(v) {
    const [a, b] = v.split(".").map((x) => Number.parseInt(x, 10));
    return [Number.isFinite(a) ? a : 0, Number.isFinite(b) ? b : 0];
  }
  function updateCommand(saasUrl) {
    return `curl -fsSL ${saasUrl.replace(/\/+$/, "")}/update.sh | bash`;
  }
  function machineUpdateView(m, saasUrl) {
    const u = m.update;
    if (!m.online || !u) return null;
    const command = updateCommand(saasUrl);
    if (u.state === "downloading") return { label: u.message || "\u6B63\u5728\u4E0B\u8F7D\u65B0\u7248\u672C\u2026", tone: "busy", canUpdate: false };
    if (u.state === "waiting") return { label: u.message || "\u65B0\u7248\u672C\u5DF2\u5C31\u7EEA\uFF0C\u7B49\u4F1A\u8BDD\u7A7A\u95F2\u540E\u91CD\u542F", tone: "busy", canUpdate: false };
    if (u.state === "restarting") return { label: u.message || "\u6B63\u5728\u91CD\u542F", tone: "busy", canUpdate: false };
    const [major, minor] = mm(m.version || "0");
    if (major < 3 || major === 3 && minor < 2) {
      return { label: "\u65E7\u7248\u672C", tone: "warn", canUpdate: false, command, hint: "\u9700\u8981\u5728\u90A3\u53F0\u673A\u5668\u4E0A\u624B\u52A8\u66F4\u65B0\u4E00\u6B21\uFF0C\u4E4B\u540E\u5C31\u80FD\u5728\u8FD9\u91CC\u4E00\u952E\u66F4\u65B0" };
    }
    const failed = u.state === "failed" ? `\u66F4\u65B0\u5931\u8D25\uFF1A${u.message || "\u672A\u77E5\u539F\u56E0"}` : null;
    if (!u.build) return { label: failed ?? "\u6E90\u7801\u8FD0\u884C", tone: failed ? "bad" : "info", canUpdate: false, hint: "\u4ECE\u6E90\u7801\u76EE\u5F55\u8FD0\u884C\u7684 worker\uFF1Agit pull \u540E\u91CD\u542F\u66F4\u65B0" };
    const behind = !!u.latest && u.latest !== u.build;
    const manual = u.self ? {} : { command, hint: "\u8FD9\u53F0 worker \u4E0D\u662F\u4EE5\u7CFB\u7EDF\u670D\u52A1\u8FD0\u884C\uFF08\u6216\u5173\u95ED\u4E86 NOPEAR_AUTO_UPDATE\uFF09\uFF0C\u8BF7\u5728\u90A3\u53F0\u673A\u5668\u4E0A\u8FD0\u884C\u66F4\u65B0\u547D\u4EE4" };
    if (failed) return { label: failed, tone: "bad", canUpdate: u.self, ...manual };
    if (behind) return { label: "\u6709\u65B0\u7248\u672C", tone: "warn", canUpdate: u.self, ...manual };
    return { label: u.latest ? "\u5DF2\u662F\u6700\u65B0" : `\u6784\u5EFA ${u.build}`, tone: "ok", canUpdate: false };
  }

  // node_modules/zustand/esm/vanilla.mjs
  var createStoreImpl = (createState) => {
    let state;
    const listeners = /* @__PURE__ */ new Set();
    const setState = (partial, replace) => {
      const nextState = typeof partial === "function" ? partial(state) : partial;
      if (!Object.is(nextState, state)) {
        const previousState = state;
        state = (replace != null ? replace : typeof nextState !== "object" || nextState === null) ? nextState : Object.assign({}, state, nextState);
        listeners.forEach((listener) => listener(state, previousState));
      }
    };
    const getState = () => state;
    const getInitialState = () => initialState;
    const subscribe = (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    };
    const api = { setState, getState, getInitialState, subscribe };
    const initialState = state = createState(setState, getState, api);
    return api;
  };
  var createStore = ((createState) => createState ? createStoreImpl(createState) : createStoreImpl);

  // packages/core/src/engine.ts
  var K_URL = "nopear.saasUrl";
  var K_DRAFTS = "nopear.drafts";
  var K_TOKEN = "nopear.token";
  var K_CLIENT = "nopear.clientKey";
  var CACHE_VERSION = 1;
  var K_CACHE_PTR = "nopear.cache.v1.current";
  var cacheKey = (saasUrl, userId) => `nopear.cache.v1:${saasUrl}:${userId}`;
  var CACHE_MAX_CHARS = 2e6;
  var CACHE_DELAY = 1e3;
  var CACHE_MAX_WAIT = 5e3;
  var CACHED_SLICES = ["user", "access", "settings", "machines", "workerInfo", "sessions", "projects", "cards", "sessionIndex"];
  var isRecord = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
  var TL_VERSION = 1;
  var TL_PREFIX = "nopear.tl.v1:";
  var K_TL_INDEX = "nopear.tl.v1.index";
  var TL_MAX_MESSAGES = 300;
  var TL_MAX_SESSIONS = 30;
  var TL_MAX_CHARS = 4e6;
  var TL_DELAY = 1500;
  var TL_MAX_WAIT = 5e3;
  var isLocalMsg = (m) => m.id.startsWith("local:");
  var isUnsettled = (m) => m.id.startsWith("live:") || m.status === "streaming";
  var RESUME_STALE_MS = SSE_PING_MS + 5e3;
  var BACKOFF_MIN = 500;
  var BACKOFF_MAX = 15e3;
  var PAGE = 100;
  var INDEX_LIMIT = 500;
  var COLLAB_EMPTY = { projects: {}, cards: {}, memories: {}, sessionIndex: {}, settings: null };
  var sleep = (ms, signal) => new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
  var jitter = (ms) => Math.round(ms * (0.8 + Math.random() * 0.4));
  var errMsg = (e) => e instanceof Error ? e.message : String(e);
  var authStatus = (e) => e instanceof RpcCallError && (e.status === 401 || e.status === 403);
  function createNoPearEngine(opts) {
    const { platform } = opts;
    const store = createStore(() => ({
      saasUrl: opts.defaultSaasUrl,
      token: null,
      user: null,
      access: null,
      clientPub: null,
      machines: {},
      machineConn: {},
      workerInfo: {},
      sessions: {},
      timelines: {},
      ...COLLAB_EMPTY,
      drafts: {},
      error: null,
      syncing: false
    }));
    const get = store.getState;
    const set = store.setState;
    let saas = new SaasClient({ baseUrl: opts.defaultSaasUrl, platform, getToken: () => get().token });
    let clientKey = null;
    let life = new AbortController();
    const channels = /* @__PURE__ */ new Map();
    const machineWatch = /* @__PURE__ */ new Map();
    const sessionWatch = /* @__PURE__ */ new Map();
    const listeners = /* @__PURE__ */ new Set();
    const notifiedPrompts = /* @__PURE__ */ new Set();
    let draftTimer = null;
    const stallMs = opts.stallMs ?? SSE_STALL_MS;
    const resumeStaleMs = opts.resumeStaleMs ?? RESUME_STALE_MS;
    const nowMs = () => Date.now();
    class StreamCtl {
      constructor(loop) {
        this.loop = loop;
      }
      loop;
      last = nowMs();
      attempt = null;
      wake = null;
      fast = false;
      /** Signal for one connection attempt (aborted with the loop, or by resume()). */
      unlink = null;
      begin() {
        this.end();
        const a = new AbortController();
        this.attempt = a;
        this.last = nowMs();
        if (this.loop.aborted) a.abort();
        else {
          const onLoop = () => a.abort();
          this.loop.addEventListener("abort", onLoop, { once: true });
          this.unlink = () => this.loop.removeEventListener("abort", onLoop);
        }
        return a.signal;
      }
      end() {
        this.unlink?.();
        this.unlink = null;
        this.attempt = null;
      }
      activity = () => {
        this.last = nowMs();
      };
      /** Reconnect backoff; returns at once after resume() asked for a fast retry. */
      async backoff(ms) {
        if (this.fast) {
          this.fast = false;
          return;
        }
        const w = new AbortController();
        this.wake = () => w.abort();
        const onLoop = () => w.abort();
        this.loop.addEventListener("abort", onLoop, { once: true });
        try {
          await sleep(ms, w.signal);
        } finally {
          this.wake = null;
          this.loop.removeEventListener("abort", onLoop);
        }
        this.fast = false;
      }
      resume() {
        if (this.loop.aborted) return;
        if (this.attempt && !this.attempt.signal.aborted) {
          if (nowMs() - this.last <= resumeStaleMs) return;
          this.fast = true;
          this.attempt.abort();
        } else {
          this.fast = true;
          this.wake?.();
        }
      }
    }
    const streams = /* @__PURE__ */ new Set();
    const streamOpts = (ctl) => ({ stallMs, onActivity: ctl.activity });
    const notify = (n) => {
      for (const l of listeners) {
        try {
          l(n);
        } catch {
        }
      }
    };
    const setError = (e) => set({ error: errMsg(e) });
    function upsertSession(workerId, s) {
      const prev = get().sessions[workerId]?.[s.id];
      if (prev) {
        if (prev.status === "running" && s.status === "idle") notify({ kind: "session.idle", workerId, sessionId: s.id, title: s.title });
        if (prev.status === "running" && s.status === "error") notify({ kind: "session.error", workerId, sessionId: s.id, title: s.title });
        const sw = sessionWatch.get(sessionKey(workerId, s.id));
        if (s.promptCount > prev.promptCount && (!sw || sw.dead)) notify({ kind: "prompt", workerId, sessionId: s.id, title: s.title });
      }
      set((st) => ({ sessions: { ...st.sessions, [workerId]: { ...st.sessions[workerId], [s.id]: s } } }));
    }
    function updateTimeline(key, f) {
      set((st) => ({ timelines: { ...st.timelines, [key]: f(st.timelines[key] ?? emptyTimeline()) } }));
    }
    const setConn = (workerId, c) => set((st) => ({ machineConn: { ...st.machineConn, [workerId]: c } }));
    function channel(workerId) {
      const m = get().machines[workerId];
      if (!m) throw new RpcCallError("not_found", `unknown machine ${workerId}`, 404);
      if (!clientKey) throw new RpcCallError("unauthorized", "not logged in", 401);
      const cacheKey2 = `${workerId}|${m.workerPub}|${clientKey.pub}`;
      let ch = channels.get(cacheKey2);
      if (!ch) {
        ch = new WorkerChannel({
          // Plaintext only once settings came from the SaaS this run — never on the strength of a cached copy.
          saas,
          workerId,
          workerPub: m.workerPub,
          clientKey,
          plain: () => settingsLive && get().settings?.e2e === false,
          // SaaS refused a plaintext request with 409 e2e_enabled: our settings are stale (the channel retried sealed).
          onStaleSettings: () => {
            void refreshSettings();
          }
        });
        channels.set(cacheKey2, ch);
      }
      return ch;
    }
    async function registerClient() {
      if (!clientKey) return;
      try {
        await saas.registerClient(clientKey.pub, opts.clientLabel);
      } catch (e) {
        if (e instanceof SaasError && e.status === 401) await doLogout(false);
        throw e;
      }
    }
    async function watchChecked(fn) {
      const r = await fn();
      if (r.ended === "end" && r.code === "unauthorized") throw new RpcCallError("unauthorized", "watch ended: unauthorized", 401);
      return r;
    }
    let settingsRefresh = null;
    function refreshSettings() {
      if (!settingsRefresh) {
        settingsRefresh = (async () => {
          try {
            applySettings((await saas.settings()).settings);
          } catch {
          } finally {
            settingsRefresh = null;
          }
        })();
      }
      return settingsRefresh;
    }
    const onPlaintextDisabled = () => refreshSettings();
    async function withAuthRetry(fn) {
      try {
        return await fn();
      } catch (e) {
        if (!authStatus(e)) throw e;
        await registerClient();
        return fn();
      }
    }
    const rpc = async (workerId, op, args) => {
      try {
        return await withAuthRetry(() => channel(workerId).rpc(op, args));
      } catch (e) {
        if (e instanceof RpcCallError && e.status === 503) markOffline(workerId);
        throw e;
      }
    };
    function markOffline(workerId) {
      stopMachineWatch(workerId);
      setConn(workerId, "offline");
    }
    function waitOnline(workerId, signal) {
      return new Promise((resolve) => {
        const ok = () => get().machines[workerId]?.online === true && get().machineConn[workerId] !== "offline";
        if (ok() || signal.aborted) return resolve();
        const unsub = store.subscribe(() => {
          if (ok() || signal.aborted) finish();
        });
        const finish = () => {
          unsub();
          signal.removeEventListener("abort", finish);
          resolve();
        };
        signal.addEventListener("abort", finish, { once: true });
      });
    }
    function onMachineEvent(workerId, e) {
      switch (e.type) {
        case "snapshot":
          set((st) => ({
            workerInfo: { ...st.workerInfo, [workerId]: e.worker },
            sessions: { ...st.sessions, [workerId]: Object.fromEntries(e.sessions.map((s) => [s.id, s])) }
          }));
          break;
        case "session.updated":
          upsertSession(workerId, e.session);
          break;
        case "session.removed":
          set((st) => {
            const m = { ...st.sessions[workerId] };
            delete m[e.sessionId];
            return { sessions: { ...st.sessions, [workerId]: m } };
          });
          break;
      }
    }
    function startMachineWatch(workerId) {
      const existing = machineWatch.get(workerId);
      if (existing && !existing.signal.aborted) return;
      const abort = new AbortController();
      const lifeSignal = life.signal;
      const onLifeAbort = () => abort.abort();
      lifeSignal.addEventListener("abort", onLifeAbort, { once: true });
      machineWatch.set(workerId, abort);
      setConn(workerId, "connecting");
      const ctl = new StreamCtl(abort.signal);
      streams.add(ctl);
      void (async () => {
        let delay = BACKOFF_MIN;
        while (!abort.signal.aborted) {
          try {
            const attempt = ctl.begin();
            const r = await withAuthRetry(() => watchChecked(() => channel(workerId).watch("machine.watch", {}, (e) => {
              delay = BACKOFF_MIN;
              if (get().machineConn[workerId] !== "online") setConn(workerId, "online");
              onMachineEvent(workerId, e);
            }, attempt, streamOpts(ctl))));
            if (abort.signal.aborted) break;
            if (r.ended === "offline") {
              if (get().machines[workerId]?.online !== true) {
                setConn(workerId, "offline");
                break;
              }
            }
            if (r.ended === "end" && r.code === "plaintext_disabled") await onPlaintextDisabled();
            else if (r.ended === "end") break;
            if (abort.signal.aborted) break;
          } catch (e) {
            if (abort.signal.aborted) break;
            if (e instanceof RpcCallError && e.status === 503) {
              setConn(workerId, "offline");
              break;
            }
            if (!get().token) break;
            if (authStatus(e)) {
              setError(e);
              break;
            }
          } finally {
            ctl.end();
          }
          setConn(workerId, "connecting");
          await ctl.backoff(jitter(delay));
          delay = Math.min(delay * 2, BACKOFF_MAX);
        }
        streams.delete(ctl);
        lifeSignal.removeEventListener("abort", onLifeAbort);
        if (machineWatch.get(workerId) === abort) machineWatch.delete(workerId);
      })();
    }
    function stopMachineWatch(workerId) {
      machineWatch.get(workerId)?.abort();
      machineWatch.delete(workerId);
    }
    function applyMachine(m) {
      set((st) => ({ machines: { ...st.machines, [m.workerId]: m } }));
      if (m.online) {
        if (get().machineConn[m.workerId] === "offline") setConn(m.workerId, "connecting");
        startMachineWatch(m.workerId);
      } else {
        stopMachineWatch(m.workerId);
        setConn(m.workerId, "offline");
      }
    }
    function forgetMachine(workerId) {
      stopMachineWatch(workerId);
      set((st) => {
        const drop = (r) => {
          const n = { ...r };
          delete n[workerId];
          return n;
        };
        const sessionIndex = Object.fromEntries(Object.entries(st.sessionIndex).filter(([, s]) => s.workerId !== workerId));
        return { machines: drop(st.machines), machineConn: drop(st.machineConn), workerInfo: drop(st.workerInfo), sessions: drop(st.sessions), sessionIndex };
      });
    }
    function restartWatches() {
      for (const workerId of [...machineWatch.keys()]) {
        stopMachineWatch(workerId);
        startMachineWatch(workerId);
      }
      for (const [key, w] of sessionWatch) {
        if (w.dead) continue;
        const i = key.indexOf("/");
        w.abort.abort();
        w.abort = new AbortController();
        startSessionWatch(key.slice(0, i), key.slice(i + 1), w.abort);
      }
    }
    let settingsHold = false;
    let settingsLive = false;
    function applySettings(next) {
      const prev = settingsLive ? get().settings : null;
      settingsLive = true;
      set({ settings: next });
      if (!settingsHold && prev && prev.e2e !== next.e2e) restartWatches();
    }
    let collabBuffer = null;
    let collabGen = 0;
    const upsert2 = (k, id, v) => set((st) => ({ [k]: { ...st[k], [id]: v } }));
    function applyCollab(e) {
      switch (e.type) {
        case "project.updated":
          upsert2("projects", e.project.id, e.project);
          break;
        case "project.removed":
          set((st) => {
            const projects = { ...st.projects };
            delete projects[e.projectId];
            const cards = Object.fromEntries(Object.entries(st.cards).filter(([, c]) => c.projectId !== e.projectId));
            const sessionIndex = Object.fromEntries(Object.entries(st.sessionIndex).map(([k, s]) => [k, s.projectId === e.projectId ? { ...s, projectId: null } : s]));
            return { projects, cards, sessionIndex };
          });
          break;
        case "card.updated":
          upsert2("cards", e.card.id, e.card);
          break;
        case "card.removed":
          set((st) => {
            const cards = { ...st.cards };
            delete cards[e.cardId];
            return { cards };
          });
          break;
        case "memory.updated":
          set((st) => ({ memories: { ...st.memories, [memoryKey(e.memory.scope, e.memory.projectId)]: e.memory } }));
          break;
        case "settings.updated":
          applySettings(e.settings);
          break;
        case "session.indexed":
          set((st) => {
            const next = {};
            for (const [k, s] of Object.entries(st.sessionIndex)) {
              if (s.workerId === e.workerId && (e.full || e.removed.includes(s.sessionId))) continue;
              next[k] = s;
            }
            for (const s of e.sessions) next[sessionKey(s.workerId, s.sessionId)] = s;
            return { sessionIndex: next };
          });
          break;
      }
    }
    function onCollabEvent(e) {
      if (collabBuffer) collabBuffer.push(e);
      applyCollab(e);
    }
    async function loadCollab(signal) {
      const gen = ++collabGen;
      const buffer = [];
      collabBuffer = buffer;
      try {
        const [{ settings }, { projects }, { cards }, { sessions }, { memory }] = await Promise.all([
          saas.settings(),
          saas.projects(),
          saas.cards(),
          saas.sessionIndex({ limit: INDEX_LIMIT }),
          saas.memory("global", null)
        ]);
        if (signal.aborted || gen !== collabGen) return;
        const prev = settingsLive ? get().settings : null;
        settingsLive = true;
        settingsHold = true;
        try {
          set({
            settings,
            projects: Object.fromEntries(projects.map((p) => [p.id, p])),
            cards: Object.fromEntries(cards.map((c) => [c.id, c])),
            sessionIndex: Object.fromEntries(sessions.map((s) => [sessionKey(s.workerId, s.sessionId), s])),
            memories: { [memoryKey("global", null)]: memory }
            // project memories are reloaded on demand
          });
          for (const e of buffer) applyCollab(e);
        } finally {
          settingsHold = false;
        }
        const now = get().settings;
        if (prev && now && prev.e2e !== now.e2e) restartWatches();
      } catch (e) {
        if (!signal.aborted && gen === collabGen) setError(e);
      } finally {
        if (collabBuffer === buffer) collabBuffer = null;
      }
    }
    function onSaasEvent(e) {
      if (e.type === "machines") {
        const keep = new Set(e.machines.map((m) => m.workerId));
        for (const id of Object.keys(get().machines)) if (!keep.has(id)) forgetMachine(id);
        for (const m of e.machines) applyMachine(m);
        if (get().syncing) set({ syncing: false });
      } else if (e.type === "machine.updated") applyMachine(e.machine);
      else if (e.type === "machine.removed") forgetMachine(e.workerId);
      else onCollabEvent(e);
    }
    function startEvents() {
      const signal = life.signal;
      const ctl = new StreamCtl(signal);
      streams.add(ctl);
      void (async () => {
        let delay = BACKOFF_MIN;
        while (!signal.aborted) {
          let fresh = true;
          try {
            await saas.events((e) => {
              delay = BACKOFF_MIN;
              onSaasEvent(e);
              if (e.type === "machines" && fresh) {
                fresh = false;
                void loadCollab(signal);
              }
            }, ctl.begin(), streamOpts(ctl));
          } catch (e) {
            if (e instanceof SaasError && e.status === 401) {
              streams.delete(ctl);
              await doLogout(false);
              return;
            }
          } finally {
            ctl.end();
          }
          if (signal.aborted) break;
          await ctl.backoff(jitter(delay));
          delay = Math.min(delay * 2, BACKOFF_MAX);
        }
        streams.delete(ctl);
      })();
    }
    function startSessionWatch(workerId, sessionId, abort) {
      const key = sessionKey(workerId, sessionId);
      const ctl = new StreamCtl(abort.signal);
      streams.add(ctl);
      void (async () => {
        let delay = BACKOFF_MIN;
        while (!abort.signal.aborted) {
          await waitOnline(workerId, abort.signal);
          if (abort.signal.aborted) break;
          try {
            const attempt = ctl.begin();
            const cursor = get().timelines[key]?.cursor;
            const r = await withAuthRetry(() => watchChecked(() => channel(workerId).watch("session.watch", cursor ? { sessionId, cursor } : { sessionId }, (e) => {
              delay = BACKOFF_MIN;
              const stale = tlHydrated.delete(key) && e.type === "snapshot";
              updateTimeline(key, (t) => applySessionEvent(stale ? { ...t, messages: t.messages.filter(isLocalMsg) } : t, e));
              if (e.type !== "message.delta" && e.type !== "tool.progress") noteTimeline(key);
              if (e.type === "snapshot" || e.type === "session.updated") upsertSession(workerId, e.session);
              if (e.type === "prompt.opened") {
                const pk = `${key}/${e.prompt.id}`;
                if (!notifiedPrompts.has(pk)) {
                  notifiedPrompts.add(pk);
                  const title = get().sessions[workerId]?.[sessionId]?.title ?? get().timelines[key]?.session?.title ?? sessionId;
                  notify({ kind: "prompt", workerId, sessionId, title });
                }
              }
            }, attempt, streamOpts(ctl))));
            if (abort.signal.aborted) break;
            if (r.ended === "end" && r.code === "plaintext_disabled") {
              await onPlaintextDisabled();
              if (abort.signal.aborted) break;
            } else if (r.ended === "end") break;
            if (r.ended === "offline") {
              setConn(workerId, "offline");
              continue;
            }
          } catch (e) {
            if (abort.signal.aborted) break;
            if (e instanceof RpcCallError && e.status === 503) {
              setConn(workerId, "offline");
              continue;
            }
            if (!get().token) break;
            if (authStatus(e)) {
              setError(e);
              break;
            }
          } finally {
            ctl.end();
          }
          await ctl.backoff(jitter(delay));
          delay = Math.min(delay * 2, BACKOFF_MAX);
        }
        streams.delete(ctl);
        const w = sessionWatch.get(key);
        if (w?.abort === abort) w.dead = true;
      })();
    }
    async function ensureClientKey() {
      if (clientKey) return clientKey;
      clientKey = generateClientKey();
      await platform.secureStorage.set(K_CLIENT, b64url(clientKey.priv));
      return clientKey;
    }
    async function start() {
      life.abort();
      life = new AbortController();
      const key = await ensureClientKey();
      set({ clientPub: key.pub });
      try {
        const { user, role, allowlistEnabled } = await saas.me();
        const prev = get().user;
        if (prev && prev.id !== user.id) await resetAccountState();
        set({ user, access: { role, allowlistEnabled } });
        cacheOn = true;
        await registerClient();
      } catch (e) {
        if (e instanceof SaasError && e.status === 401) {
          await doLogout(false);
          throw e;
        }
        setError(e);
      }
      if (get().token) startEvents();
    }
    function stopAll() {
      life.abort();
      for (const a of machineWatch.values()) a.abort();
      machineWatch.clear();
      for (const w of sessionWatch.values()) w.abort.abort();
      sessionWatch.clear();
      channels.clear();
    }
    async function doLogout(callServer) {
      cacheOn = false;
      cancelCacheWrite();
      if (callServer && get().token) {
        try {
          await saas.logout();
        } catch {
        }
      }
      stopAll();
      await clearCache();
      await clearTimelineCache();
      await platform.secureStorage.remove(K_TOKEN);
      if (draftTimer) {
        clearTimeout(draftTimer);
        draftTimer = null;
      }
      notifiedPrompts.clear();
      await platform.storage.remove(K_DRAFTS).catch(() => {
      });
      collabGen++;
      collabBuffer = null;
      settingsLive = false;
      set({ drafts: {}, token: null, user: null, access: null, machines: {}, machineConn: {}, workerInfo: {}, sessions: {}, timelines: {}, ...COLLAB_EMPTY, syncing: false });
    }
    async function resetAccountState() {
      cacheOn = false;
      cancelCacheWrite();
      await clearCache();
      await clearTimelineCache();
      for (const id of Object.keys(get().machines)) stopMachineWatch(id);
      collabGen++;
      collabBuffer = null;
      settingsLive = false;
      set({ user: null, access: null, machines: {}, machineConn: {}, workerInfo: {}, sessions: {}, timelines: {}, ...COLLAB_EMPTY, syncing: false });
    }
    let cacheOn = false;
    let cacheTimer = null;
    let cacheDirtySince = null;
    let cachePtr = null;
    let cacheSizeWarned = false;
    const cacheDelay = opts.cacheDelayMs ?? CACHE_DELAY;
    function cancelCacheWrite() {
      if (cacheTimer) clearTimeout(cacheTimer);
      cacheTimer = null;
      cacheDirtySince = null;
    }
    function scheduleCacheWrite() {
      const now = Date.now();
      cacheDirtySince ??= now;
      if (cacheTimer) clearTimeout(cacheTimer);
      const wait = Math.max(0, Math.min(cacheDelay, cacheDirtySince + Math.max(CACHE_MAX_WAIT, cacheDelay) - now));
      cacheTimer = setTimeout(writeCache, wait);
    }
    function writeCache() {
      cancelCacheWrite();
      const st = get();
      if (!cacheOn || !st.token || !st.user) return;
      const snap = { version: CACHE_VERSION, saasUrl: st.saasUrl, ...Object.fromEntries(CACHED_SLICES.map((k) => [k, st[k]])) };
      const json = JSON.stringify(snap);
      if (json.length > CACHE_MAX_CHARS) {
        if (!cacheSizeWarned) {
          cacheSizeWarned = true;
          console.warn(`[nopear] snapshot cache skipped: ${json.length} chars > ${CACHE_MAX_CHARS}`);
        }
        return;
      }
      void platform.storage.set(cacheKey(st.saasUrl, st.user.id), json).catch(() => {
      });
      const ptr = JSON.stringify({ saasUrl: st.saasUrl, userId: st.user.id });
      if (ptr !== cachePtr) {
        cachePtr = ptr;
        void platform.storage.set(K_CACHE_PTR, ptr).catch(() => {
        });
      }
    }
    async function clearCache() {
      cachePtr = null;
      const keys = /* @__PURE__ */ new Set();
      const st = get();
      if (st.user) keys.add(cacheKey(st.saasUrl, st.user.id));
      try {
        const p = JSON.parse(await platform.storage.get(K_CACHE_PTR) ?? "null");
        if (isRecord(p) && typeof p.saasUrl === "string" && typeof p.userId === "string") keys.add(cacheKey(p.saasUrl, p.userId));
      } catch {
      }
      await Promise.all([...keys, K_CACHE_PTR].map((k) => platform.storage.remove(k).catch(() => {
      })));
    }
    async function hydrateCache(url) {
      let ptr = null;
      try {
        ptr = JSON.parse(await platform.storage.get(K_CACHE_PTR) ?? "null");
      } catch {
      }
      if (!isRecord(ptr) || ptr.saasUrl !== url || typeof ptr.userId !== "string") return false;
      const key = cacheKey(url, ptr.userId);
      let snap = null;
      try {
        const raw = await platform.storage.get(key);
        if (raw === null) return false;
        snap = JSON.parse(raw);
      } catch {
      }
      const ok = isRecord(snap) && snap.version === CACHE_VERSION && snap.saasUrl === url && isRecord(snap.user) && snap.user.id === ptr.userId && ["machines", "workerInfo", "sessions", "projects", "cards", "sessionIndex"].every((k) => isRecord(snap[k]));
      if (!ok) {
        await platform.storage.remove(key).catch(() => {
        });
        return false;
      }
      const c = snap;
      const machines = Object.fromEntries(Object.entries(c.machines).map(([id, m]) => [id, { ...m, online: false }]));
      const known = (r) => Object.fromEntries(Object.entries(r).filter(([id]) => id in machines));
      cachePtr = JSON.stringify({ saasUrl: url, userId: ptr.userId });
      set({
        user: c.user,
        access: c.access ?? null,
        settings: c.settings ?? null,
        machines,
        machineConn: Object.fromEntries(Object.keys(machines).map((id) => [id, "connecting"])),
        workerInfo: known(c.workerInfo),
        sessions: known(c.sessions),
        projects: c.projects,
        cards: c.cards,
        sessionIndex: c.sessionIndex,
        syncing: true
      });
      return true;
    }
    store.subscribe((st, prev) => {
      if (!cacheOn || !st.token || !st.user) return;
      if (CACHED_SLICES.some((k) => st[k] !== prev[k])) scheduleCacheWrite();
    });
    const tlDelay = opts.timelineDelayMs ?? TL_DELAY;
    const tlMaxSessions = Math.max(1, opts.timelineMaxSessions ?? TL_MAX_SESSIONS);
    let tlGen = 0;
    let tlChain = Promise.resolve();
    let tlIndex = null;
    const tlHydrated = /* @__PURE__ */ new Set();
    const tlSaved = /* @__PURE__ */ new Map();
    const tlPending = /* @__PURE__ */ new Map();
    const tlOwner = () => {
      const st = get();
      return st.token && st.user ? `${st.saasUrl}:${st.user.id}` : null;
    };
    const tlStorageKey = (owner, key) => `${TL_PREFIX}${owner}:${key}`;
    function tlQueue(fn) {
      const p = tlChain.then(fn).catch(() => {
      });
      tlChain = p;
      return p;
    }
    async function tlLoadIndex(big) {
      if (tlIndex) return tlIndex;
      let v = null;
      try {
        v = JSON.parse(await big.get(K_TL_INDEX) ?? "null");
      } catch {
      }
      tlIndex = isRecord(v) && typeof v.owner === "string" && Array.isArray(v.keys) ? { owner: v.owner, keys: v.keys.filter((k) => typeof k === "string") } : { owner: "", keys: [] };
      return tlIndex;
    }
    async function tlTouch(big, owner, sk, add) {
      const idx = await tlLoadIndex(big);
      const drop = [];
      if (idx.owner !== owner) {
        drop.push(...idx.keys);
        idx.owner = owner;
        idx.keys = [];
      }
      const had = idx.keys.includes(sk);
      if (!had && !add && drop.length === 0) return;
      if (had || add) {
        idx.keys = idx.keys.filter((k) => k !== sk);
        idx.keys.push(sk);
      }
      while (idx.keys.length > tlMaxSessions) drop.push(idx.keys.shift());
      await Promise.all(drop.map((k) => big.remove(k).catch(() => {
      })));
      await big.set(K_TL_INDEX, JSON.stringify(idx));
    }
    const tlSig = (t) => `${t.cursor}|${t.hasMore}|${t.messages.filter((m) => !isLocalMsg(m)).length}`;
    function noteTimeline(key) {
      if (!platform.bigStorage || !tlOwner()) return;
      const t = get().timelines[key];
      if (!t?.cursor || t.messages.some((m) => !isLocalMsg(m) && isUnsettled(m))) return;
      if (tlSaved.get(key) === tlSig(t)) return;
      const now = Date.now();
      const prev = tlPending.get(key);
      if (prev) clearTimeout(prev.timer);
      const since = prev?.since ?? now;
      const wait = Math.max(0, Math.min(tlDelay, since + Math.max(TL_MAX_WAIT, tlDelay) - now));
      tlPending.set(key, { t, gen: tlGen, since, timer: setTimeout(() => writeTimeline(key), wait) });
    }
    function writeTimeline(key) {
      const p = tlPending.get(key);
      if (!p) return;
      clearTimeout(p.timer);
      tlPending.delete(key);
      const big = platform.bigStorage;
      const owner = tlOwner();
      if (!big || !owner || p.gen !== tlGen) return;
      const { t } = p;
      const confirmed = t.messages.filter((m) => !isLocalMsg(m));
      let messages = confirmed.slice(-TL_MAX_MESSAGES);
      const rec = { version: TL_VERSION, cursor: t.cursor, messages, hasMore: t.hasMore, prompts: t.prompts, tasks: t.tasks, queue: t.queue, savedAt: new Date(platform.now?.() ?? Date.now()).toISOString() };
      if (t.session) rec.session = t.session;
      let json = JSON.stringify({ ...rec, hasMore: t.hasMore || messages.length < confirmed.length });
      while (json.length > TL_MAX_CHARS && messages.length > 1) {
        messages = messages.slice(Math.ceil(messages.length / 2));
        json = JSON.stringify({ ...rec, messages, hasMore: true });
      }
      if (json.length > TL_MAX_CHARS) return;
      tlSaved.set(key, tlSig(t));
      const sk = tlStorageKey(owner, key);
      const gen = p.gen;
      void tlQueue(async () => {
        if (gen !== tlGen) return;
        await big.set(sk, json);
        await tlTouch(big, owner, sk, true);
      });
    }
    function flushTimelines() {
      for (const key of [...tlPending.keys()]) writeTimeline(key);
    }
    function waitUser(signal) {
      return new Promise((resolve) => {
        const ok = () => get().user !== null || !get().token || signal.aborted;
        if (ok()) return resolve();
        const unsub = store.subscribe(() => {
          if (ok()) finish();
        });
        const finish = () => {
          unsub();
          signal.removeEventListener("abort", finish);
          resolve();
        };
        signal.addEventListener("abort", finish, { once: true });
      });
    }
    async function hydrateTimeline(key) {
      const big = platform.bigStorage;
      const owner = tlOwner();
      if (!big || !owner) return;
      const gen = tlGen;
      const sk = tlStorageKey(owner, key);
      let rec = null;
      try {
        const raw = await big.get(sk);
        if (raw === null) return;
        rec = JSON.parse(raw);
      } catch {
      }
      if (gen !== tlGen || tlOwner() !== owner) return;
      const ok = isRecord(rec) && rec.version === TL_VERSION && typeof rec.cursor === "string" && Array.isArray(rec.messages) && typeof rec.hasMore === "boolean" && (rec.session === void 0 || isRecord(rec.session));
      if (!ok) {
        void tlQueue(async () => {
          if (gen === tlGen) await big.remove(sk);
        });
        return;
      }
      void tlQueue(async () => {
        if (gen === tlGen) await tlTouch(big, owner, sk, false);
      });
      const r = rec;
      const cur = get().timelines[key];
      if (cur && (cur.cursor || cur.messages.some((m) => !isLocalMsg(m)))) return;
      const base = cur ?? emptyTimeline();
      const prompts = Array.isArray(r.prompts) ? r.prompts : [];
      for (const pr of prompts) notifiedPrompts.add(`${key}/${pr.id}`);
      const t = {
        ...base,
        cursor: r.cursor,
        hasMore: r.hasMore,
        prompts,
        tasks: Array.isArray(r.tasks) ? r.tasks : [],
        queue: Array.isArray(r.queue) ? r.queue : [],
        messages: [...r.messages, ...base.messages]
        // base holds only optimistic sends here
      };
      if (r.session) t.session = r.session;
      set((st) => ({ timelines: { ...st.timelines, [key]: t } }));
      tlHydrated.add(key);
      tlSaved.set(key, tlSig(t));
    }
    async function clearTimelineCache() {
      tlGen++;
      for (const p of tlPending.values()) clearTimeout(p.timer);
      tlPending.clear();
      tlSaved.clear();
      tlHydrated.clear();
      const big = platform.bigStorage;
      if (!big) return;
      await tlQueue(async () => {
        const idx = await tlLoadIndex(big);
        await Promise.all([...idx.keys, K_TL_INDEX].map((k) => big.remove(k).catch(() => {
        })));
        tlIndex = { owner: "", keys: [] };
      });
    }
    async function refreshAccess() {
      try {
        const { user, role, allowlistEnabled } = await saas.me();
        set({ user, access: { role, allowlistEnabled } });
      } catch (e) {
        if (e instanceof SaasError && e.status === 401) await doLogout(false);
        else setError(e);
      }
    }
    function persistDrafts() {
      if (draftTimer) return;
      draftTimer = setTimeout(() => {
        draftTimer = null;
        void platform.storage.set(K_DRAFTS, JSON.stringify(get().drafts)).catch(() => {
        });
      }, 500);
    }
    async function sendWith(workerId, sessionId, clientMsgId, text, o) {
      const key = sessionKey(workerId, sessionId);
      const args = { sessionId, text, clientMsgId };
      if (o.attachments) args.attachments = o.attachments;
      if (o.delivery) args.delivery = o.delivery;
      try {
        await rpc(workerId, "messages.send", args);
        updateTimeline(key, (t) => markSent(t, clientMsgId));
      } catch (e) {
        updateTimeline(key, (t) => markSendFailed(t, clientMsgId, errMsg(e)));
      }
    }
    const engine2 = {
      store,
      async init() {
        const url = await platform.storage.get(K_URL) ?? opts.defaultSaasUrl;
        saas = new SaasClient({ baseUrl: url, platform, getToken: () => get().token });
        const token = await platform.secureStorage.get(K_TOKEN);
        let drafts = {};
        try {
          drafts = JSON.parse(await platform.storage.get(K_DRAFTS) ?? "{}");
        } catch {
        }
        const priv = await platform.secureStorage.get(K_CLIENT);
        if (priv) {
          try {
            const p = fromB64url(priv);
            clientKey = { priv: p, pub: publicKeyOf(p) };
          } catch {
            clientKey = null;
          }
        }
        set({ saasUrl: url, token, drafts, clientPub: clientKey?.pub ?? null });
        if (!token) return;
        if (await hydrateCache(url)) {
          cacheOn = true;
          void start().catch(() => {
          });
        } else await start().catch(() => {
        });
      },
      async setSaasUrl(url) {
        const u = url.trim().replace(/\/+$/, "");
        await doLogout(false);
        await platform.storage.set(K_URL, u);
        saas = new SaasClient({ baseUrl: u, platform, getToken: () => get().token });
        set({ saasUrl: u });
      },
      async loginDev(email) {
        const { token } = await saas.devLogin(email);
        await engine2.completeLogin(token);
      },
      async completeLogin(token) {
        await platform.secureStorage.set(K_TOKEN, token);
        set({ token, error: null });
        await start();
      },
      logout: () => doLogout(true),
      openSession(workerId, sessionId) {
        const key = sessionKey(workerId, sessionId);
        const w = sessionWatch.get(key);
        if (w) {
          w.refs++;
          if (w.dead) {
            w.dead = false;
            w.abort = new AbortController();
            startSessionWatch(workerId, sessionId, w.abort);
          }
          return;
        }
        const abort = new AbortController();
        sessionWatch.set(key, { refs: 1, abort, dead: false });
        if (!platform.bigStorage || !get().token || get().timelines[key]) {
          startSessionWatch(workerId, sessionId, abort);
          return;
        }
        void waitUser(abort.signal).then(() => hydrateTimeline(key)).catch(() => {
        }).finally(() => {
          if (sessionWatch.get(key)?.abort === abort && !abort.signal.aborted) startSessionWatch(workerId, sessionId, abort);
        });
      },
      closeSession(workerId, sessionId) {
        const key = sessionKey(workerId, sessionId);
        const w = sessionWatch.get(key);
        if (!w) return;
        if (--w.refs <= 0) {
          w.abort.abort();
          sessionWatch.delete(key);
        }
      },
      async loadEarlier(workerId, sessionId) {
        const key = sessionKey(workerId, sessionId);
        const first = get().timelines[key]?.messages.find((m) => !m.id.startsWith("local:") && !m.id.startsWith("live:"));
        const args = { sessionId, limit: PAGE };
        if (first) args.before = first.id;
        const r = await rpc(workerId, "messages.page", args);
        updateTimeline(key, (t) => prependPage(t, r.messages, r.hasMore));
        noteTimeline(key);
      },
      async createSession(workerId, args) {
        const { session } = await rpc(workerId, "sessions.create", { ...args, clientMsgId: randomId() });
        upsertSession(workerId, session);
        return session;
      },
      async btw(workerId, sessionId, question) {
        const key = sessionKey(workerId, sessionId);
        const id = randomId();
        const ts = new Date(platform.now?.() ?? Date.now()).toISOString();
        updateTimeline(key, (t) => upsertBtw(t, { id, question, text: "", status: "running", ts }));
        try {
          await rpc(workerId, "messages.btw", { sessionId, id, text: question });
        } catch (e) {
          const error = e instanceof Error ? e.message : String(e);
          updateTimeline(key, (t) => {
            const cur = (t.btw ?? []).find((b) => b.id === id);
            return cur && cur.status === "running" && !cur.text ? upsertBtw(t, { ...cur, status: "error", error }) : t;
          });
        }
      },
      dismissBtw(workerId, sessionId, id) {
        updateTimeline(sessionKey(workerId, sessionId), (t) => dismissBtw(t, id));
      },
      async send(workerId, sessionId, text, o = {}) {
        const clientMsgId = randomId();
        const p = { clientMsgId, text, ts: new Date(platform.now?.() ?? Date.now()).toISOString() };
        if (o.attachments) p.attachments = o.attachments;
        updateTimeline(sessionKey(workerId, sessionId), (t) => addOptimistic(t, p));
        await sendWith(workerId, sessionId, clientMsgId, text, o);
      },
      async retrySend(workerId, sessionId, clientMsgId) {
        const key = sessionKey(workerId, sessionId);
        const p = get().timelines[key]?.pending[clientMsgId];
        if (!p) return;
        updateTimeline(key, (t) => markSending(t, clientMsgId));
        await sendWith(workerId, sessionId, clientMsgId, p.text, p.attachments ? { attachments: p.attachments } : {});
      },
      discardSend(workerId, sessionId, clientMsgId) {
        const key = sessionKey(workerId, sessionId);
        const text = get().timelines[key]?.pending[clientMsgId]?.text ?? "";
        updateTimeline(key, (t) => dropPending(t, clientMsgId));
        return text;
      },
      async removeQueued(workerId, sessionId, id) {
        await rpc(workerId, "messages.queue.remove", { sessionId, id });
        updateTimeline(sessionKey(workerId, sessionId), (t) => dropQueued(t, id));
      },
      async updateQueued(workerId, sessionId, id, patch) {
        const args = { sessionId, id };
        if (patch.text !== void 0) args.text = patch.text;
        if (patch.delivery !== void 0) args.delivery = patch.delivery;
        await rpc(workerId, "messages.queue.update", args);
      },
      async interrupt(workerId, sessionId) {
        await rpc(workerId, "sessions.interrupt", { sessionId });
      },
      async resumeSession(workerId, sessionId) {
        await rpc(workerId, "sessions.resume", { sessionId });
      },
      async rewind(workerId, sessionId, messageId) {
        const { undoneText } = await rpc(workerId, "sessions.rewind", { sessionId, messageId });
        return undoneText;
      },
      async fork(workerId, sessionId, messageId) {
        const { session } = await rpc(workerId, "sessions.fork", messageId ? { sessionId, messageId } : { sessionId });
        upsertSession(workerId, session);
        return session;
      },
      async updateSession(workerId, sessionId, patch) {
        const { session } = await rpc(workerId, "sessions.update", { ...patch, sessionId });
        upsertSession(workerId, session);
      },
      async syncOpenRouterModels(workerId) {
        const res = await rpc(workerId, "models.syncOpenRouter", {});
        const info = await rpc(workerId, "worker.info", {});
        set((st) => ({ workerInfo: { ...st.workerInfo, [workerId]: info } }));
        return { count: res.count };
      },
      getWorkerUsage(workerId, refresh = false) {
        return rpc(workerId, "usage.get", refresh ? { refresh: true } : {});
      },
      async answerPrompt(workerId, sessionId, promptId, answers, note) {
        await rpc(workerId, "prompts.answer", note !== void 0 ? { sessionId, promptId, answers, note } : { sessionId, promptId, answers });
        updateTimeline(sessionKey(workerId, sessionId), (t) => ({ ...t, prompts: t.prompts.filter((p) => p.id !== promptId) }));
      },
      async stopTask(workerId, sessionId, taskId) {
        await rpc(workerId, "tasks.stop", { sessionId, taskId });
      },
      taskTranscript(workerId, sessionId, ref) {
        return rpc(workerId, "tasks.transcript", { sessionId, runId: ref.runId, step: ref.step });
      },
      rpc,
      async claim(workerId, claimToken, label) {
        const { machine } = await saas.claim(workerId, claimToken, label);
        applyMachine(machine);
      },
      async updateMachine(workerId) {
        const { machine } = await saas.updateMachine(workerId);
        applyMachine(machine);
      },
      async renameMachine(workerId, label) {
        await saas.renameMachine(workerId, label);
        const m = get().machines[workerId];
        if (m) set((st) => ({ machines: { ...st.machines, [workerId]: { ...m, label } } }));
      },
      async removeMachine(workerId) {
        await saas.removeMachine(workerId);
        forgetMachine(workerId);
      },
      setDraft(workerId, sessionId, text) {
        const key = sessionKey(workerId, sessionId);
        set((st) => {
          const drafts = { ...st.drafts };
          if (text) drafts[key] = text;
          else delete drafts[key];
          return { drafts };
        });
        persistDrafts();
      },
      async createProject(input) {
        const { project } = await saas.createProject(input);
        upsert2("projects", project.id, project);
        return project;
      },
      async updateProject(id, patch) {
        const { project } = await saas.updateProject(id, patch);
        upsert2("projects", project.id, project);
        return project;
      },
      async deleteProject(id) {
        await saas.deleteProject(id);
        applyCollab({ type: "project.removed", projectId: id });
      },
      async createCard(input) {
        const { card } = await saas.createCard(input);
        upsert2("cards", card.id, card);
        return card;
      },
      async updateCard(id, patch) {
        const { card } = await saas.updateCard(id, patch);
        upsert2("cards", card.id, card);
        return card;
      },
      async deleteCard(id) {
        await saas.deleteCard(id);
        applyCollab({ type: "card.removed", cardId: id });
      },
      async loadMemory(scope, projectId) {
        const { memory } = await saas.memory(scope, projectId);
        onCollabEvent({ type: "memory.updated", memory });
        return memory;
      },
      async saveMemory(scope, projectId, content) {
        const { memory } = await saas.putMemory(scope, projectId, content);
        onCollabEvent({ type: "memory.updated", memory });
        return memory;
      },
      async setE2e(on) {
        const { settings } = await saas.patchSettings({ e2e: on });
        applySettings(settings);
      },
      async setCrossMachineSpawn(on) {
        const { settings } = await saas.patchSettings({ crossMachineSpawn: on });
        applySettings(settings);
      },
      async setAutoCompact(patch) {
        const { settings } = await saas.patchSettings({ autoCompact: patch });
        applySettings(settings);
        return settings;
      },
      async createApiToken(label) {
        return (await saas.createApiToken(label)).token;
      },
      async listApiTokens() {
        return (await saas.apiTokens()).tokens;
      },
      async deleteApiToken(id) {
        await saas.deleteApiToken(id);
      },
      createInstallCode(label) {
        return saas.createInstallCode(label);
      },
      async listAllowlist() {
        return (await saas.allowlist()).entries;
      },
      async putAllowlist(email, role) {
        const { entry } = await saas.putAllowlist(email, role);
        await refreshAccess();
        return entry;
      },
      async deleteAllowlist(email) {
        await saas.deleteAllowlist(email);
        await refreshAccess();
      },
      admin: {
        overview: () => saas.adminOverview(),
        users: async () => (await saas.adminUsers()).users,
        setDisabled: async (userId, disabled) => {
          await saas.adminSetDisabled(userId, disabled);
        },
        requests: async () => (await saas.adminRequests()).requests,
        approve: async (email, role) => {
          await saas.adminApproveRequest(email, role);
        },
        reject: (email) => saas.adminRejectRequest(email),
        deleteRequest: (email) => saas.adminDeleteRequest(email),
        machines: async () => (await saas.adminMachines()).machines,
        removeMachine: async (workerId) => ({ deleted: (await saas.adminRemoveMachine(workerId)).deleted })
      },
      onNotice(l) {
        listeners.add(l);
        return () => {
          listeners.delete(l);
        };
      },
      flushCache() {
        if (cacheTimer) writeCache();
        flushTimelines();
      },
      resume() {
        if (!get().token) return;
        for (const ctl of [...streams]) ctl.resume();
        for (const [key, w] of sessionWatch) {
          if (!w.dead || w.refs <= 0) continue;
          const i = key.indexOf("/");
          w.dead = false;
          w.abort = new AbortController();
          startSessionWatch(key.slice(0, i), key.slice(i + 1), w.abort);
        }
      },
      dispose() {
        if (cacheTimer) writeCache();
        flushTimelines();
        cacheOn = false;
        stopAll();
        if (draftTimer) {
          clearTimeout(draftTimer);
          draftTimer = null;
          void platform.storage.set(K_DRAFTS, JSON.stringify(get().drafts)).catch(() => {
          });
        }
        listeners.clear();
      }
    };
    return engine2;
  }

  // macos/bridge/index.ts
  var engine = null;
  var unsubStore = null;
  var unsubNotice = null;
  function requireEngine() {
    if (!engine) throw new Error("NoPearEngine has not been initialized");
    return engine;
  }
  function makeSaasClient(customUrl) {
    const e = requireEngine();
    const st = e.store.getState();
    const baseUrl = (customUrl ?? st.saasUrl).trim().replace(/\/+$/, "");
    return new SaasClient({
      baseUrl,
      platform: jscPlatform,
      getToken: () => e.store.getState().token
    });
  }
  function summarizeToolInput(name, input) {
    if (input === void 0 || input === null) return { summary: "", prettyJson: "" };
    let prettyJson = "";
    try {
      prettyJson = typeof input === "string" ? input : JSON.stringify(input, null, 2);
    } catch {
      prettyJson = String(input);
    }
    if (typeof input !== "object" || Array.isArray(input)) {
      const raw = String(prettyJson).replace(/\s+/g, " ").trim();
      return { summary: raw.slice(0, 140), prettyJson };
    }
    const obj2 = input;
    const pick = (...keys) => {
      for (const k of keys) {
        const v = obj2[k];
        if (typeof v === "string" && v.trim()) return v.replace(/\s+/g, " ").trim();
      }
      return null;
    };
    let summary = null;
    if (name === "bash" || name === "powershell") {
      summary = pick("command", "cmd", "script");
    } else if (name === "read" || name === "write" || name === "edit") {
      summary = pick("path", "file_path", "filePath", "file");
    } else if (name === "grep" || name === "find" || name === "ls") {
      const pat = pick("pattern", "query", "glob", "name");
      const dir = pick("path", "dir", "cwd");
      summary = [pat, dir].filter(Boolean).join(" \xB7 ") || null;
    } else if (name === "subagent") {
      summary = pick("goal", "prompt", "task", "agent");
    }
    if (!summary) {
      summary = pick("path", "command", "query", "url", "title", "name", "goal", "text");
    }
    if (!summary) {
      try {
        summary = JSON.stringify(obj2);
      } catch {
        summary = "";
      }
    }
    return { summary: summary.slice(0, 160), prettyJson };
  }
  function serializeToolEntry(e, live) {
    const { summary, prettyJson } = summarizeToolInput(e.name, e.input);
    return {
      kind: "tool",
      key: e.key,
      name: e.name,
      category: toolCategory(e.name),
      state: entryState(e, live),
      inputSummary: summary,
      inputJson: prettyJson,
      resultText: e.result?.text ?? null,
      isError: e.result?.isError ?? false,
      progress: e.progress ?? null,
      images: e.images ?? [],
      streaming: e.streaming
    };
  }
  function serializeGroupEntry(e, live) {
    if (e.kind === "thinking") {
      return {
        kind: "thinking",
        key: e.key,
        text: e.text,
        streaming: e.streaming
      };
    }
    return serializeToolEntry(e, live);
  }
  function serializeSegment(seg, live) {
    switch (seg.kind) {
      case "text":
        return { kind: "text", key: seg.key, text: seg.text };
      case "thinking":
        return { kind: "thinking", key: seg.key, text: seg.text, streaming: seg.streaming };
      case "image":
        return { kind: "image", key: seg.key, mediaType: seg.block.mediaType, blob: seg.block.blob };
      case "file":
        return { kind: "file", key: seg.key, file: seg.block };
      case "error":
        return { kind: "error", key: seg.key, text: seg.text };
      case "typing":
        return { kind: "typing", key: seg.key };
      case "tools":
        return {
          kind: "tools",
          key: seg.key,
          summary: summarizeTools(seg.entries, live),
          entries: seg.entries.map((entry) => serializeGroupEntry(entry, live))
        };
    }
  }
  function serializeTurn(turn, isLastTurn, sessionRunning) {
    if (turn.kind === "message") {
      const m = turn.item.message;
      const text = m.blocks.filter((b) => b.type === "text").map((b) => b.text).join("");
      const images = m.blocks.filter((b) => b.type === "image").map((b) => ({ mediaType: b.mediaType, blob: b.blob }));
      const files = m.blocks.filter((b) => b.type === "file");
      const notice = noticeView(m);
      return {
        kind: "message",
        key: turn.key,
        messageId: m.id,
        role: m.role,
        text,
        ts: m.ts,
        status: m.status,
        clientMsgId: m.clientMsgId ?? null,
        errorText: m.errorText ?? turn.item.pending?.error ?? null,
        pendingStatus: turn.item.pending?.status ?? null,
        pendingAttachmentsCount: turn.item.pending?.attachments?.length ?? 0,
        images,
        files,
        notice
      };
    }
    const live = sessionRunning && isLastTurn;
    return {
      kind: "assistant",
      key: turn.key,
      live,
      segments: turn.segments.map((s) => serializeSegment(s, live))
    };
  }
  function serializeTimeline(key, tl, st) {
    const slash = key.indexOf("/");
    const workerId = slash > 0 ? key.slice(0, slash) : "";
    const sessionId = slash > 0 ? key.slice(slash + 1) : key;
    const session = tl.session ?? st.sessions[workerId]?.[sessionId] ?? null;
    const running = session?.status === "running";
    const items = selectMessages(tl);
    const turns = buildTurns(items);
    return {
      key,
      workerId,
      sessionId,
      cursor: tl.cursor ?? null,
      hasMore: tl.hasMore,
      session,
      turns: turns.map((t, idx) => serializeTurn(t, idx === turns.length - 1, running)),
      prompts: tl.prompts,
      tasks: tl.tasks,
      activeTaskCount: session?.taskCount ?? activeTaskCount(tl.tasks),
      queue: tl.queue ?? [],
      btw: tl.btw ?? []
    };
  }
  var dirtyTimelines = /* @__PURE__ */ new Set();
  var timelineFlushTimer = null;
  function flushDirtyTimelines() {
    timelineFlushTimer = null;
    if (!engine || dirtyTimelines.size === 0) return;
    const st = engine.store.getState();
    const keys = [...dirtyTimelines];
    dirtyTimelines.clear();
    for (const key of keys) {
      const tl = st.timelines[key];
      if (tl) {
        emitToSwift("timeline", serializeTimeline(key, tl, st));
      }
    }
  }
  function scheduleTimelineEmit(key) {
    dirtyTimelines.add(key);
    if (!timelineFlushTimer) {
      timelineFlushTimer = setTimeout(flushDirtyTimelines, 28);
    }
  }
  function emitAuthSlice(st) {
    emitToSwift("auth", {
      saasUrl: st.saasUrl,
      hasToken: Boolean(st.token),
      user: st.user,
      access: st.access,
      settings: st.settings,
      syncing: st.syncing,
      error: st.error,
      clientPub: st.clientPub
    });
  }
  function emitMachinesSlice(st) {
    const machines = Object.values(st.machines).map((m) => ({
      ...m,
      conn: st.machineConn[m.workerId] ?? (m.online ? "connecting" : "offline"),
      updateView: machineUpdateView(m, st.saasUrl) ?? null
    }));
    emitToSwift("machines", {
      machines,
      workerInfo: st.workerInfo
    });
  }
  function emitSessionsSlice(st) {
    const list = Object.values(st.sessions).flatMap((byId) => Object.values(byId)).map((s) => ({
      ...s,
      activity: sessionActivity(s)
    }));
    emitToSwift("sessions", { list });
  }
  function emitCollabSlice(st) {
    const projects = Object.values(st.projects).sort((a, b) => a.name.localeCompare(b.name));
    const cards = Object.values(st.cards);
    const board = groupBoard(cards);
    emitToSwift("collab", {
      projects,
      cards,
      board
    });
  }
  function emitDraftsSlice(st) {
    emitToSwift("drafts", { drafts: st.drafts });
  }
  function emitAllSlices(st) {
    emitAuthSlice(st);
    emitMachinesSlice(st);
    emitSessionsSlice(st);
    emitCollabSlice(st);
    emitDraftsSlice(st);
  }
  async function bootEngine(defaultSaasUrl, clientLabel) {
    if (engine) {
      unsubStore?.();
      unsubNotice?.();
      engine.dispose();
      engine = null;
    }
    const e = createNoPearEngine({
      platform: jscPlatform,
      defaultSaasUrl,
      clientLabel: clientLabel || "macOS \xB7 NoPear Native"
    });
    engine = e;
    unsubNotice = e.onNotice((notice) => {
      emitToSwift("notice", notice);
    });
    unsubStore = e.store.subscribe((st, prev) => {
      if (st.saasUrl !== prev.saasUrl || st.token !== prev.token || st.user !== prev.user || st.access !== prev.access || st.settings !== prev.settings || st.syncing !== prev.syncing || st.error !== prev.error || st.clientPub !== prev.clientPub) {
        emitAuthSlice(st);
      }
      if (st.machines !== prev.machines || st.machineConn !== prev.machineConn || st.workerInfo !== prev.workerInfo || st.saasUrl !== prev.saasUrl) {
        emitMachinesSlice(st);
      }
      if (st.sessions !== prev.sessions) {
        emitSessionsSlice(st);
      }
      if (st.projects !== prev.projects || st.cards !== prev.cards || st.machines !== prev.machines) {
        emitCollabSlice(st);
      }
      if (st.drafts !== prev.drafts) {
        emitDraftsSlice(st);
      }
      if (st.timelines !== prev.timelines) {
        for (const key of Object.keys(st.timelines)) {
          if (st.timelines[key] !== prev.timelines[key]) {
            scheduleTimelineEmit(key);
          }
        }
      }
    });
    emitAllSlices(e.store.getState());
    await e.init();
    emitAllSlices(e.store.getState());
    return { ok: true };
  }
  async function dispatchMethod(method, args) {
    switch (method) {
      case "boot":
        return bootEngine(
          String(args.defaultSaasUrl ?? "http://localhost:8790"),
          String(args.clientLabel ?? "macOS \xB7 NoPear Native")
        );
      case "clearError": {
        requireEngine().store.setState({ error: null });
        return { ok: true };
      }
      case "resume": {
        requireEngine().resume();
        return { ok: true };
      }
      case "flushCache": {
        requireEngine().flushCache();
        return { ok: true };
      }
      // ---------- Auth & SaaS config ----------
      case "saasConfig": {
        const url = typeof args.url === "string" && args.url.trim() ? args.url.trim() : void 0;
        return makeSaasClient(url).config();
      }
      case "setSaasUrl": {
        await requireEngine().setSaasUrl(String(args.url));
        return { saasUrl: requireEngine().store.getState().saasUrl };
      }
      case "googleStartUrl": {
        const url = typeof args.url === "string" && args.url.trim() ? args.url.trim() : void 0;
        const redirect = String(args.redirect ?? "nopear://auth");
        return { url: makeSaasClient(url).googleStartUrl(redirect) };
      }
      case "loginDev": {
        await requireEngine().loginDev(String(args.email).trim());
        return { ok: true };
      }
      case "completeLogin": {
        await requireEngine().completeLogin(String(args.token));
        return { ok: true };
      }
      case "logout": {
        await requireEngine().logout();
        return { ok: true };
      }
      // ---------- Multi-Session Split-Pane Lifecycle ----------
      case "openSession": {
        const e = requireEngine();
        const workerId = String(args.workerId);
        const sessionId = String(args.sessionId);
        e.openSession(workerId, sessionId);
        const key = sessionKey(workerId, sessionId);
        const existing = e.store.getState().timelines[key];
        if (existing) {
          emitToSwift("timeline", serializeTimeline(key, existing, e.store.getState()));
        }
        return { ok: true };
      }
      case "closeSession": {
        requireEngine().closeSession(String(args.workerId), String(args.sessionId));
        return { ok: true };
      }
      case "loadEarlier": {
        await requireEngine().loadEarlier(String(args.workerId), String(args.sessionId));
        return { ok: true };
      }
      case "projectDefaults": {
        const st = requireEngine().store.getState();
        const workerId = String(args.workerId ?? "");
        const projectId = String(args.projectId ?? "");
        const info = st.workerInfo[workerId];
        if (!info) return null;
        const allSessions = Object.values(st.sessions).flatMap((m) => Object.values(m));
        const defaults = projectId ? pickProjectSessionDefaults(allSessions, projectId, {
          workerId,
          runtimes: info.runtimes,
          defaultModel: info.defaultModel,
          defaultThinking: info.defaultThinking
        }) : null;
        const projectCwd = projectId && st.projects[projectId]?.paths[workerId] || info.defaultCwd;
        if (defaults) {
          return { ...defaults, cwd: projectCwd };
        }
        const firstAvail = info.runtimes?.find((r) => r.available);
        const runtime = firstAvail?.id ?? "pi";
        const model = firstAvail ? firstAvail.defaultModel : info.defaultModel;
        const thinking = clampThinkingForRuntime(runtime, info.defaultThinking);
        return { runtime, model, thinking, approvalMode: "yolo", cwd: projectCwd };
      }
      case "pickProjectWorker": {
        const st = requireEngine().store.getState();
        const projectId = String(args.projectId ?? "");
        const p = st.projects[projectId];
        if (!p) return {};
        const online = new Set(
          Object.values(st.machines).filter((m) => m.online && st.machineConn[m.workerId] !== "offline").map((m) => m.workerId)
        );
        const recent = Array.isArray(args.recent) ? args.recent : [];
        const current = typeof args.currentWorkerId === "string" ? args.currentWorkerId : void 0;
        return pickProjectTarget(p, { current, recent, online });
      }
      case "createSession": {
        const workerId = String(args.workerId);
        const createArgs = {
          text: String(args.text ?? ""),
          thinking: args.thinking ?? "medium"
        };
        if (typeof args.runtime === "string" && args.runtime !== "pi") {
          createArgs.runtime = args.runtime;
          createArgs.approvalMode = args.approvalMode ?? "yolo";
        }
        if (typeof args.cwd === "string" && args.cwd.trim()) createArgs.cwd = args.cwd.trim();
        if (typeof args.title === "string" && args.title.trim()) createArgs.title = args.title.trim();
        if (typeof args.projectId === "string" && args.projectId.trim()) createArgs.projectId = args.projectId.trim();
        if (typeof args.model === "string" && args.model.trim()) createArgs.model = args.model.trim();
        if (Array.isArray(args.attachments) && args.attachments.length > 0) {
          createArgs.attachments = args.attachments;
        }
        const session = await requireEngine().createSession(workerId, createArgs);
        return session;
      }
      case "send": {
        const workerId = String(args.workerId);
        const sessionId = String(args.sessionId);
        const text = String(args.text ?? "");
        const opts = {};
        if (Array.isArray(args.attachments) && args.attachments.length > 0) {
          opts.attachments = args.attachments;
        }
        if (args.delivery === "followUp" || args.delivery === "steer") {
          opts.delivery = args.delivery;
        }
        await requireEngine().send(workerId, sessionId, text, opts);
        return { ok: true };
      }
      case "setDraft": {
        requireEngine().setDraft(String(args.workerId), String(args.sessionId), String(args.text ?? ""));
        return { ok: true };
      }
      case "interrupt": {
        await requireEngine().interrupt(String(args.workerId), String(args.sessionId));
        return { ok: true };
      }
      case "resumeSession": {
        await requireEngine().resumeSession(String(args.workerId), String(args.sessionId));
        return { ok: true };
      }
      case "rewind": {
        const workerId = String(args.workerId);
        const sessionId = String(args.sessionId);
        const text = await requireEngine().rewind(workerId, sessionId, String(args.messageId));
        requireEngine().setDraft(workerId, sessionId, text);
        return { text };
      }
      case "fork": {
        const workerId = String(args.workerId);
        const sessionId = String(args.sessionId);
        const messageId = typeof args.messageId === "string" ? args.messageId : void 0;
        return requireEngine().fork(workerId, sessionId, messageId);
      }
      case "updateSession": {
        const workerId = String(args.workerId);
        const sessionId = String(args.sessionId);
        const patch = args.patch ?? {};
        await requireEngine().updateSession(workerId, sessionId, patch);
        return { ok: true };
      }
      case "answerPrompt": {
        const workerId = String(args.workerId);
        const sessionId = String(args.sessionId);
        const promptId = String(args.promptId);
        const answers = args.answers ?? {};
        const note = typeof args.note === "string" && args.note.trim() ? args.note.trim() : void 0;
        await requireEngine().answerPrompt(workerId, sessionId, promptId, answers, note);
        return { ok: true };
      }
      case "btw": {
        await requireEngine().btw(String(args.workerId), String(args.sessionId), String(args.question));
        return { ok: true };
      }
      case "dismissBtw": {
        requireEngine().dismissBtw(String(args.workerId), String(args.sessionId), String(args.id));
        return { ok: true };
      }
      case "retrySend": {
        await requireEngine().retrySend(String(args.workerId), String(args.sessionId), String(args.clientMsgId));
        return { ok: true };
      }
      case "discardSend": {
        const e = requireEngine();
        const workerId = String(args.workerId);
        const sessionId = String(args.sessionId);
        const text = e.discardSend(workerId, sessionId, String(args.clientMsgId));
        e.setDraft(workerId, sessionId, text);
        return { text };
      }
      case "removeQueued": {
        await requireEngine().removeQueued(String(args.workerId), String(args.sessionId), String(args.id));
        return { ok: true };
      }
      case "updateQueued": {
        await requireEngine().updateQueued(
          String(args.workerId),
          String(args.sessionId),
          String(args.id),
          args.patch ?? {}
        );
        return { ok: true };
      }
      case "stopTask": {
        await requireEngine().stopTask(String(args.workerId), String(args.sessionId), String(args.taskId));
        return { ok: true };
      }
      // ---------- Remote Blobs, Files, Directories & Previews ----------
      case "getBlob": {
        const res = await requireEngine().rpc(String(args.workerId), "blobs.get", { hash: String(args.hash) });
        return {
          base64: bytesToBase64(res.bytes),
          mediaType: res.mediaType,
          name: res.name ?? null
        };
      }
      case "listFiles": {
        const workerId = String(args.workerId);
        const sessionId = String(args.sessionId);
        const path = typeof args.path === "string" && args.path ? args.path : void 0;
        return requireEngine().rpc(workerId, "files.list", path ? { sessionId, path } : { sessionId });
      }
      case "listDirs": {
        const workerId = String(args.workerId);
        const path = typeof args.path === "string" && args.path ? args.path : void 0;
        const showHidden = Boolean(args.showHidden);
        return requireEngine().rpc(workerId, "dirs.list", { ...path ? { path } : {}, showHidden });
      }
      case "readFile": {
        const workerId = String(args.workerId);
        const sessionId = String(args.sessionId);
        const path = String(args.path);
        const res = await requireEngine().rpc(workerId, "files.read", { sessionId, path });
        let text = null;
        const sample = res.bytes.subarray(0, Math.min(res.bytes.byteLength, 4096));
        let hasNull = false;
        for (let i = 0; i < sample.length; i++) {
          if (sample[i] === 0) {
            hasNull = true;
            break;
          }
        }
        if (!hasNull && res.bytes.byteLength <= 2 * 1024 * 1024) {
          try {
            text = new TextDecoder("utf-8", { fatal: false }).decode(res.bytes);
          } catch {
            text = null;
          }
        }
        return {
          base64: bytesToBase64(res.bytes),
          mediaType: res.mediaType,
          name: res.name ?? path.split("/").pop() ?? path,
          size: res.bytes.byteLength,
          text
        };
      }
      case "createPreview": {
        const workerId = String(args.workerId);
        const port = Number(args.port);
        const path = typeof args.path === "string" ? args.path : "/";
        return makeSaasClient().createPreview(workerId, port, path);
      }
      // ---------- Machines ----------
      case "createInstallCode": {
        const label = typeof args.label === "string" && args.label.trim() ? args.label.trim() : void 0;
        return requireEngine().createInstallCode(label);
      }
      case "claimMachine": {
        const label = typeof args.label === "string" && args.label.trim() ? args.label.trim() : void 0;
        await requireEngine().claim(String(args.workerId), String(args.claimToken), label);
        return { ok: true };
      }
      case "renameMachine": {
        await requireEngine().renameMachine(String(args.workerId), String(args.label));
        return { ok: true };
      }
      case "updateMachine": {
        await requireEngine().updateMachine(String(args.workerId));
        return { ok: true };
      }
      case "removeMachine": {
        await requireEngine().removeMachine(String(args.workerId));
        return { ok: true };
      }
      case "getWorkerUsage": {
        return requireEngine().getWorkerUsage(String(args.workerId), Boolean(args.refresh));
      }
      case "getMachineMemory": {
        return requireEngine().rpc(String(args.workerId), "memory.get", {});
      }
      case "putMachineMemory": {
        return requireEngine().rpc(String(args.workerId), "memory.put", {
          scope: args.scope ?? "global",
          content: String(args.content ?? "")
        });
      }
      // ---------- Kanban Board & Projects & Shared Memory ----------
      case "createCard": {
        return requireEngine().createCard({
          title: String(args.title),
          body: typeof args.body === "string" ? args.body : void 0,
          projectId: typeof args.projectId === "string" && args.projectId ? args.projectId : null
        });
      }
      case "updateCard": {
        return requireEngine().updateCard(String(args.id), args.patch ?? {});
      }
      case "deleteCard": {
        await requireEngine().deleteCard(String(args.id));
        return { ok: true };
      }
      case "createProject": {
        return requireEngine().createProject({
          name: String(args.name),
          description: typeof args.description === "string" ? args.description : void 0,
          paths: args.paths ?? {}
        });
      }
      case "updateProject": {
        return requireEngine().updateProject(
          String(args.id),
          args.patch ?? {}
        );
      }
      case "deleteProject": {
        await requireEngine().deleteProject(String(args.id));
        return { ok: true };
      }
      case "loadMemory": {
        const scope = args.scope ?? "global";
        const projectId = scope === "project" && typeof args.projectId === "string" ? args.projectId : null;
        return requireEngine().loadMemory(scope, projectId);
      }
      case "saveMemory": {
        const scope = args.scope ?? "global";
        const projectId = scope === "project" && typeof args.projectId === "string" ? args.projectId : null;
        return requireEngine().saveMemory(scope, projectId, String(args.content ?? ""));
      }
      // ---------- Account Settings, Tokens & Admin ----------
      case "setE2e": {
        await requireEngine().setE2e(Boolean(args.on));
        return { ok: true };
      }
      case "setCrossMachineSpawn": {
        await requireEngine().setCrossMachineSpawn(Boolean(args.on));
        return { ok: true };
      }
      case "setAutoCompact": {
        return requireEngine().setAutoCompact(args.patch ?? {});
      }
      case "listApiTokens": {
        return { tokens: await requireEngine().listApiTokens() };
      }
      case "createApiToken": {
        return { token: await requireEngine().createApiToken(String(args.label)) };
      }
      case "deleteApiToken": {
        await requireEngine().deleteApiToken(String(args.id));
        return { ok: true };
      }
      case "listClients": {
        return makeSaasClient().listClients();
      }
      case "deleteClient": {
        await makeSaasClient().deleteClient(String(args.clientPub));
        return { ok: true };
      }
      case "listAllowlist": {
        return { entries: await requireEngine().listAllowlist() };
      }
      case "putAllowlist": {
        return requireEngine().putAllowlist(String(args.email), args.role ?? "member");
      }
      case "deleteAllowlist": {
        await requireEngine().deleteAllowlist(String(args.email));
        return { ok: true };
      }
      case "adminRequests": {
        return { requests: await requireEngine().admin.requests() };
      }
      case "adminApprove": {
        await requireEngine().admin.approve(String(args.email), args.role ?? "member");
        return { ok: true };
      }
      case "adminReject": {
        await requireEngine().admin.reject(String(args.email));
        return { ok: true };
      }
      default:
        throw new Error(`Unknown bridge method: ${method}`);
    }
  }
  var g = globalThis;
  g.__jscInvoke = (callId, method, argsJson) => {
    void (async () => {
      try {
        const parsed = argsJson ? JSON.parse(argsJson) : {};
        const result = await dispatchMethod(method, parsed);
        resolveSwiftCall(callId, true, result);
      } catch (err) {
        if (err instanceof SaasError) {
          resolveSwiftCall(callId, false, {
            message: err.message,
            code: err.code,
            status: err.status
          });
        } else {
          resolveSwiftCall(callId, false, {
            message: err instanceof Error ? err.message : String(err),
            code: "bridge_error"
          });
        }
      }
    })();
  };
})();
/*! Bundled license information:

@noble/ciphers/utils.js:
  (*! noble-ciphers - MIT License (c) 2023 Paul Miller (paulmillr.com) *)

@noble/curves/utils.js:
@noble/curves/abstract/modular.js:
@noble/curves/abstract/curve.js:
@noble/curves/abstract/edwards.js:
@noble/curves/abstract/montgomery.js:
@noble/curves/ed25519.js:
  (*! noble-curves - MIT License (c) 2022 Paul Miller (paulmillr.com) *)
*/
