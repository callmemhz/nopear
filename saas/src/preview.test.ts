import assert from 'node:assert/strict';
import http from 'node:http';
import { after, describe, it } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { generateSigningKey, randomId } from '@nopear/core/crypto';
import type { SaasToWorker, WorkerToSaas } from '@nopear/protocol';
import { LocalProxy } from '../../worker/src/proxy';
import { derivePreviewDomain } from './config';
import { WorkerHub } from './hub';
import { parsePreviewHost, PreviewGateway, rewriteLocationHeader, sanitizeNextPath, stripPreviewCookie } from './preview';
import type { SaasStore, UserRow, WorkerRow } from './store';

describe('preview helpers', () => {
  it('derives apex preview domain from publicUrl or explicit override', () => {
    assert.equal(derivePreviewDomain('https://nopear.dev'), 'nopear.dev');
    assert.equal(derivePreviewDomain('https://app.nopear.dev'), 'nopear.dev');
    assert.equal(derivePreviewDomain('http://localhost:8790'), null);
    assert.equal(derivePreviewDomain('http://10.10.0.100:8790'), null);
    assert.equal(derivePreviewDomain('http://localhost:8790', 'nopear.dev'), 'nopear.dev');
    assert.equal(derivePreviewDomain('https://nopear.dev', ''), null);
  });

  it('matches only single-label p-<id>.<domain> hosts', () => {
    assert.equal(parsePreviewHost('p-abc123def456.nopear.dev', 'nopear.dev'), 'abc123def456');
    assert.equal(parsePreviewHost('P-abc123def456.NOPEAR.DEV:443', 'nopear.dev'), 'abc123def456');
    assert.equal(parsePreviewHost('p-abc123def456.preview.nopear.dev', 'nopear.dev'), null);
    assert.equal(parsePreviewHost('nopear.dev', 'nopear.dev'), null);
    assert.equal(parsePreviewHost('app.nopear.dev', 'nopear.dev'), null);
    assert.equal(parsePreviewHost('p-abc123.evil.com', 'nopear.dev'), null);
  });

  it('sanitizes next paths, strips only preview cookie, and rewrites localhost Location', () => {
    assert.equal(sanitizeNextPath('/app?x=1#top'), '/app?x=1#top');
    assert.equal(sanitizeNextPath('//evil.com'), '/');
    assert.equal(sanitizeNextPath('https://evil.com'), '/');
    assert.equal(stripPreviewCookie('__nopear_preview=secret; session=abc; theme=dark'), 'session=abc; theme=dark');
    assert.equal(stripPreviewCookie('__nopear_preview=secret'), '');
    assert.equal(
      rewriteLocationHeader('http://localhost:5173/login?a=1', 5173, 'https://p-abc123.nopear.dev'),
      'https://p-abc123.nopear.dev/login?a=1',
    );
    assert.equal(
      rewriteLocationHeader('http://127.0.0.1:5173/next', 5173, 'https://p-abc123.nopear.dev'),
      'https://p-abc123.nopear.dev/next',
    );
    assert.equal(
      rewriteLocationHeader('https://example.com/out', 5173, 'https://p-abc123.nopear.dev'),
      'https://example.com/out',
    );
  });
});

function httpReq(opts: {
  port: number;
  hostHeader: string;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: opts.port,
      method: opts.method ?? 'GET',
      path: opts.path,
      headers: { host: opts.hostHeader, ...(opts.headers ?? {}) },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

describe('preview subdomain end-to-end tunnel', async () => {
  const userId = 'u_dev';
  const workerId = `w_${randomId(8)}`;
  const userRow: UserRow = {
    id: userId, email: 'dev@nopear.dev', googleSub: null, createdAt: new Date().toISOString(), lastSeenAt: null, disabledAt: null,
  };
  const workerRow: WorkerRow = {
    workerId, userId, label: 'devbox', workerPub: 'pub', secretHash: 'hash', version: '3.2.0',
    lastSeenAt: null, createdAt: new Date().toISOString(), claimTokenHash: null, claimExpiresAt: null,
  };
  const fakeStore = {
    users: { get: async (id: string) => (id === userId ? userRow : null) },
    workers: {
      get: async (id: string) => (id === workerId ? workerRow : null),
      update: async () => {},
      setClaimTokenHash: async () => {},
    },
    clients: { list: async () => [] },
    settings: {
      get: async () => ({ e2e: false, autoCompact: { enabled: true, thresholdTokens: 300_000, keepRecentTokens: 20_000 } }),
      getApiProviders: async () => [],
    },
    allowlist: { count: async () => 0, get: async () => null },
  } as unknown as SaasStore;

  // 1) Local dev server on the "remote worker" machine (HTTP + WebSocket echo).
  const localServer = http.createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { location: `http://localhost:${localPort}/after` });
      res.end();
      return;
    }
    if (req.url?.startsWith('/echo')) {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json', 'x-from-local': 'yes' });
        res.end(JSON.stringify({
          method: req.method,
          url: req.url,
          host: req.headers.host,
          cookie: req.headers.cookie ?? null,
          body: Buffer.concat(chunks).toString('utf8'),
        }));
      });
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('hello from local dev server');
  });
  const localWss = new WebSocketServer({ noServer: true });
  localServer.on('upgrade', (req, socket, head) => {
    localWss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('message', (data, isBinary) => {
        if (isBinary) ws.send(data, { binary: true });
        else ws.send(`echo:${String(data)}`);
      });
    });
  });
  await new Promise<void>((r) => localServer.listen(0, '127.0.0.1', () => r()));
  const localPort = (localServer.address() as { port: number }).port;

  // 2) SaaS HTTP + WS server wiring WorkerHub + PreviewGateway directly (same hook as server.ts).
  const signing = generateSigningKey();
  const hub = new WorkerHub({ store: fakeStore, signingSeed: signing.seed, onPresence: () => {} });
  const preview = new PreviewGateway({
    store: fakeStore,
    hub,
    publicUrl: 'https://nopear.dev',
    previewDomain: 'nopear.dev',
    sessionSecret: 'preview-test-secret',
  });
  hub.setProxyHandlers(preview);

  const tunnelWss = new WebSocketServer({ noServer: true });
  const saasServer = http.createServer((req, res) => {
    const pid = parsePreviewHost(req.headers.host, 'nopear.dev');
    if (pid) {
      void preview.handleHttp(req, res, pid);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  saasServer.on('upgrade', (req, socket, head) => {
    const pid = parsePreviewHost(req.headers.host, 'nopear.dev');
    if (pid) {
      void preview.handleUpgrade(req, socket, head, pid);
      return;
    }
    if (req.url === '/worker/connect') {
      tunnelWss.handleUpgrade(req, socket, head, (ws) => hub.attach(workerId, ws));
      return;
    }
    socket.destroy();
  });
  await new Promise<void>((r) => saasServer.listen(0, '127.0.0.1', () => r()));
  const saasPort = (saasServer.address() as { port: number }).port;

  // 3) Connect worker tunnel backed by LocalProxy.
  const workerWs = new WebSocket(`ws://127.0.0.1:${saasPort}/worker/connect`);
  const localProxy = new LocalProxy((f: WorkerToSaas) => {
    if (workerWs.readyState === WebSocket.OPEN) workerWs.send(JSON.stringify(f));
  });
  await new Promise<void>((resolve, reject) => {
    workerWs.once('open', () => resolve());
    workerWs.once('error', reject);
  });
  workerWs.on('message', (data) => {
    const f = JSON.parse(String(data)) as SaasToWorker;
    if (f.t === 'proxy.ports') {
      workerWs.send(JSON.stringify({ t: 'proxy.ports.res', id: f.id, ports: [{ port: localPort, process: 'node' }] }));
      return;
    }
    if (f.t.startsWith('proxy.')) {
      localProxy.handle(f as Parameters<LocalProxy['handle']>[0]);
    }
  });
  // Wait briefly for hub.attach to register the socket.
  await new Promise((r) => setTimeout(r, 30));

  after(async () => {
    localProxy.closeAll();
    workerWs.terminate();
    preview.close();
    hub.close();
    for (const c of tunnelWss.clients) c.terminate();
    tunnelWss.close();
    saasServer.close();
    for (const c of localWss.clients) c.terminate();
    localWss.close();
    localServer.close();
  });

  it('proxies authenticated HTTP, strips preview cookie, rewrites redirects, handles 502, and proxies WebSockets', async () => {
    const created = await preview.createSession(userId, workerId, localPort, '/echo?hello=1');
    assert.match(created.origin, /^https:\/\/p-[a-z0-9]{12}\.nopear\.dev$/);
    assert.equal(created.port, localPort);
    const previewHost = new URL(created.origin).host;

    // Reusing the same (userId, workerId, port) keeps the same preview subdomain id.
    const reused = await preview.createSession(userId, workerId, localPort, '/other');
    assert.equal(reused.id, created.id);

    // 1) Unauthenticated request to preview subdomain → 401.
    const unauth = await httpReq({ port: saasPort, hostHeader: previewHost, path: '/' });
    assert.equal(unauth.status, 401);

    // 2) Redeem one-time auth ticket → 302 to /echo?hello=1 + HttpOnly cookie.
    const authUrl = new URL(created.url);
    const authRes = await httpReq({ port: saasPort, hostHeader: previewHost, path: authUrl.pathname + authUrl.search });
    assert.equal(authRes.status, 302);
    assert.equal(authRes.headers.location, '/echo?hello=1');
    const setCookie = Array.isArray(authRes.headers['set-cookie']) ? authRes.headers['set-cookie'][0]! : String(authRes.headers['set-cookie'] ?? '');
    assert.match(setCookie, /^__nopear_preview=/);
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /Secure/i);
    const cookiePair = setCookie.split(';')[0]!;

    // 3) Replaying the same one-time ticket → 401.
    const replay = await httpReq({ port: saasPort, hostHeader: previewHost, path: authUrl.pathname + authUrl.search });
    assert.equal(replay.status, 401);

    // 4) Authenticated POST with body + app cookie: preview cookie must NOT leak to local server.
    const postRes = await httpReq({
      port: saasPort,
      hostHeader: previewHost,
      method: 'POST',
      path: '/echo?hello=1',
      headers: { cookie: `${cookiePair}; app_session=xyz`, 'content-type': 'text/plain' },
      body: 'payload-123',
    });
    assert.equal(postRes.status, 200);
    assert.equal(postRes.headers['x-from-local'], 'yes');
    const echoed = JSON.parse(postRes.body.toString('utf8')) as Record<string, unknown>;
    assert.equal(echoed.method, 'POST');
    assert.equal(echoed.url, '/echo?hello=1');
    assert.equal(echoed.host, `127.0.0.1:${localPort}`);
    assert.equal(echoed.cookie, 'app_session=xyz');
    assert.equal(echoed.body, 'payload-123');

    // 5) Local redirect Location header rewritten from localhost:<port> to preview origin.
    const redirRes = await httpReq({
      port: saasPort,
      hostHeader: previewHost,
      path: '/redirect',
      headers: { cookie: cookiePair },
    });
    assert.equal(redirRes.status, 302);
    assert.equal(redirRes.headers.location, `${created.origin}/after`);

    // 6) Unlistened local port returns friendly 502.
    const dead = await preview.createSession(userId, workerId, 1, '/');
    const deadHost = new URL(dead.origin).host;
    const deadAuthUrl = new URL(dead.url);
    const deadAuthRes = await httpReq({ port: saasPort, hostHeader: deadHost, path: deadAuthUrl.pathname + deadAuthUrl.search });
    const deadCookie = String(deadAuthRes.headers['set-cookie']?.[0] ?? '').split(';')[0]!;
    const deadRes = await httpReq({ port: saasPort, hostHeader: deadHost, path: '/', headers: { cookie: deadCookie } });
    assert.equal(deadRes.status, 502);

    // 7) Authenticated WebSocket upgrade + bidirectional text & binary frames.
    const ws = new WebSocket(`ws://127.0.0.1:${saasPort}/hmr`, {
      headers: { host: previewHost, cookie: cookiePair, origin: created.origin },
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    const textReply = new Promise<string>((resolve) => {
      ws.once('message', (d) => resolve(String(d)));
    });
    ws.send('ping-hmr');
    assert.equal(await textReply, 'echo:ping-hmr');

    const binReply = new Promise<Buffer>((resolve) => {
      ws.once('message', (d) => resolve(Buffer.from(d as Buffer)));
    });
    ws.send(Buffer.from([1, 2, 3, 4]), { binary: true });
    assert.deepEqual(await binReply, Buffer.from([1, 2, 3, 4]));
    ws.close();

    // 8) listSessions returns active previews + listening ports; deleteSession revokes the port.
    const listed = await preview.listSessions(userId, workerId);
    assert.ok(listed.previews.some((p) => p.port === localPort && p.id === created.id));
    assert.deepEqual(listed.listening, [{ port: localPort, process: 'node' }]);
    assert.equal(preview.deleteSession(userId, workerId, localPort), true);
    const afterDelete = await httpReq({ port: saasPort, hostHeader: previewHost, path: '/', headers: { cookie: cookiePair } });
    assert.equal(afterDelete.status, 401);
  });
});
