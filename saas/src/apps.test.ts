import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { generateSigningKey } from '@nopear/core/crypto';
import { parseHostedAppHost, parseHostedAppPathPrefix } from './apps';
import { assertSafeOutboundUrl, isBlockedIp, runAppApiSandbox } from './apps-sandbox';
import type { SaasConfigEnv } from './config';
import { buildServer } from './server';
import { openStore } from './store';

describe('NoPear Hosted Apps — Host Parsing & SSRF Firewall', () => {
  it('parses single-level <app>-<space>.<domain> hosts with multi-hyphen app slugs and ignores preview p-*', () => {
    assert.deepEqual(parseHostedAppHost('dinner-signup-zhaohe.nopear.dev', 'nopear.dev'), {
      appSlug: 'dinner-signup',
      spaceSlug: 'zhaohe',
    });
    assert.deepEqual(parseHostedAppHost('crm-u01.nopear.dev:8443', 'nopear.dev'), {
      appSlug: 'crm',
      spaceSlug: 'u01',
    });
    // PreviewGateway subdomains must never match HostedApps
    assert.equal(parseHostedAppHost('p-abc123def456.nopear.dev', 'nopear.dev'), null);
    assert.equal(parseHostedAppHost('nopear.dev', 'nopear.dev'), null);
    assert.equal(parseHostedAppHost('a.b.nopear.dev', 'nopear.dev'), null);

    assert.deepEqual(parseHostedAppPathPrefix('/_app/zhaohe/dinner-signup/api/items?page=2'), {
      spaceSlug: 'zhaohe',
      appSlug: 'dinner-signup',
      prefix: '/_app/zhaohe/dinner-signup',
      innerPath: '/api/items?page=2',
    });
  });

  it('blocks private, loopback, link-local, CGNAT, metadata, and IPv4-mapped IPv6 addresses', async () => {
    for (const bad of [
      '0.0.0.0',
      '127.0.0.1',
      '127.0.1.1',
      '10.0.0.1',
      '10.10.0.25',
      '100.64.1.2',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.50',
      '::1',
      '::',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      '::ffff:10.10.0.1',
      '::ffff:a0a:1',
    ]) {
      assert.equal(isBlockedIp(bad), true, `Expected ${bad} to be blocked`);
    }

    for (const pub of ['1.1.1.1', '8.8.8.8', '93.184.216.34', '2606:4700:4700::1111']) {
      assert.equal(isBlockedIp(pub), false, `Expected ${pub} to be allowed`);
    }

    await assert.rejects(() => assertSafeOutboundUrl('http://localhost:8790/api/me'), /SSRF blocked/);
    await assert.rejects(() => assertSafeOutboundUrl('http://metadata.google.internal/computeMetadata/v1/'), /SSRF blocked/);
    await assert.rejects(() => assertSafeOutboundUrl('http://169.254.169.254/latest/meta-data/'), /SSRF blocked/);
    await assert.rejects(() => assertSafeOutboundUrl('file:///etc/passwd'), /protocol not allowed/);
  });

  it('terminates runaway infinite loops cleanly via worker_threads timeout without blocking main event loop', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'nopear-sandbox-timeout-'));
    try {
      const out = await runAppApiSandbox({
        compiledCjsCode: 'module.exports = { async fetch() { while (true) {} } };',
        dbPath: join(tmp, 'data.sqlite'),
        request: { url: 'https://test.nopear.dev/api/hang', method: 'GET', headers: [] },
        user: null,
        secrets: {},
        timeoutMs: 350,
      });
      assert.equal(out.status, 504);
      assert.equal(out.timedOut, true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('NoPear Hosted Apps — End-to-End Gateway, 3-Tier Auth, SQLite/KV Sandbox & Rollback', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'nopear-apps-e2e-'));
  let closeServer: (() => Promise<void>) | null = null;

  after(async () => {
    await closeServer?.();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('deploys TS /api + SPA app, enforces owner/restricted/public auth, persists SQLite across rollbacks, and isolates host', async () => {
    const store = await openStore(`sqlite:${join(dataDir, 'saas.db')}`);
    const app = await buildServer({
      store,
      config: {
        port: 0,
        publicUrl: 'http://127.0.0.1:0',
        publicUrlExplicit: false,
        dataDir,
        db: `sqlite:${join(dataDir, 'saas.db')}`,
        signingSeed: generateSigningKey().seed,
        sessionSecret: 'test-session-secret-for-hosted-apps-32bytes',
        googleClientId: null,
        googleClientSecret: null,
        devLogin: true,
        bootstrapToken: null,
        redirectAllowlist: ['nopear://'],
        bodyLimitBytes: 32 * 1024 * 1024,
        webDir: dataDir,
        bootstrapAdmin: null,
        workerTgz: null,
        previewDomain: 'nopear.test',
      } satisfies SaasConfigEnv,
    });

    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const base = `http://127.0.0.1:${port}`;
    closeServer = async () => {
      await app.close();
      await store.close();
    };

    // Node's global `fetch` strips custom `Host` headers per Fetch spec; `rawReq` sends real `Host: <app>-<space>.nopear.test` over HTTP/1.1!
    const rawReq = (
      path: string,
      opts: { method?: string; headers?: Record<string, string>; body?: string } = {},
    ): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string; json: <T = unknown>() => T }> =>
      new Promise((resolve, reject) => {
        const req = httpRequest(
          {
            host: '127.0.0.1',
            port,
            path,
            method: opts.method ?? 'GET',
            headers: opts.headers ?? {},
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
            res.on('end', () => {
              const text = Buffer.concat(chunks).toString('utf8');
              resolve({
                status: res.statusCode ?? 0,
                headers: res.headers,
                text,
                json: <T = unknown>() => JSON.parse(text) as T,
              });
            });
          },
        );
        req.on('error', reject);
        if (opts.body) req.write(opts.body);
        req.end();
      });

    // 1) Owner signs in
    const loginRes = await fetch(`${base}/api/auth/dev`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'ZhaoHe@example.com' }),
    });
    assert.equal(loginRes.status, 200);
    const { token: ownerToken } = (await loginRes.json()) as { token: string };
    const authHeaders = { authorization: `Bearer ${ownerToken}`, 'content-type': 'application/json' };

    // 2) Deploy v1 with TypeScript `/api` handler using env.db, env.kv, env.secrets, env.user, and sandbox escape probes!
    const apiV1 = `
      export default {
        async fetch(req: Request, env: any): Promise<Response> {
          const u = new URL(req.url);
          env.db.exec('CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, author TEXT)');

          if (u.pathname === '/api/security') {
            let evalBlocked = false;
            try {
              (0, eval)('1 + 1');
            } catch {
              evalBlocked = true;
            }
            let fnBlocked = false;
            try {
              ({}).constructor.constructor('return 1')();
            } catch {
              fnBlocked = true;
            }
            let ssrfBlocked = false;
            try {
              await fetch('http://10.10.0.1/secret');
            } catch {
              ssrfBlocked = true;
            }
            return Response.json({
              hasProcess: typeof (globalThis as any).process !== 'undefined',
              hasRequire: typeof (globalThis as any).require !== 'undefined',
              evalBlocked,
              fnBlocked,
              ssrfBlocked,
              secretLen: String(env.secrets.THIRD_PARTY_KEY || '').length,
              user: env.user,
            });
          }

          if (req.method === 'POST' && u.pathname === '/api/items') {
            const body = await req.json() as { title: string };
            console.log('Adding item:', body.title);
            env.db.run('INSERT INTO items (title, author) VALUES (?, ?)', [body.title, env.user?.email ?? 'anon']);
            env.kv.set('last_title', body.title);
            return Response.json({ ok: true, count: env.db.query('SELECT * FROM items').length }, { status: 201 });
          }

          return Response.json({
            version: 'v1',
            items: await env.db.query('SELECT id, title, author FROM items ORDER BY id ASC'),
            lastTitle: env.kv.get('last_title'),
          });
        }
      };
    `;

    const deployRes = await fetch(`${base}/api/tools/app_deploy`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        args: {
          slug: 'team-notes',
          title: '团队便签',
          indexHtml: '<!doctype html><html><body><h1>Team Notes v1</h1></body></html>',
          apiCode: apiV1,
          visibility: 'owner',
          secrets: { THIRD_PARTY_KEY: 'sk-super-secret-value' },
        },
      }),
    });
    assert.equal(deployRes.status, 200);
    const deployed1 = ((await deployRes.json()) as { result: { app: { id: string; spaceSlug: string; activeVersionId: string; secretKeys: string[] } } }).result.app;
    assert.equal(deployed1.spaceSlug, 'zhaohe');
    assert.deepEqual(deployed1.secretKeys, ['THIRD_PARTY_KEY']);
    const v1Id = deployed1.activeVersionId;
    const appHostHeader = { host: `team-notes-${deployed1.spaceSlug}.nopear.test` };

    // 3) Unauthenticated request to `owner`-only app returns 401 on /api/* and 302 on HTML
    const unauthApi = await rawReq('/api/items', { headers: appHostHeader });
    assert.equal(unauthApi.status, 401);
    const unauthHtml = await rawReq('/', { headers: appHostHeader });
    assert.equal(unauthHtml.status, 302);
    assert.match(String(unauthHtml.headers.location || ''), /\/api\/auth\/app\/start\?/);

    // 4) Mint owner launch ticket (`POST /api/apps/:id/open`), exchange for HttpOnly session cookie!
    const openRes = await fetch(`${base}/api/apps/${deployed1.id}/open`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ next: '/dashboard' }),
    });
    assert.equal(openRes.status, 200);
    const { url: launchUrl } = (await openRes.json()) as { url: string };
    const launchPath = new URL(launchUrl).pathname + new URL(launchUrl).search;

    const ticketExchange = await rawReq(launchPath, { headers: appHostHeader });
    assert.equal(ticketExchange.status, 302);
    assert.equal(ticketExchange.headers.location, '/dashboard');
    const rawSetCookie = ticketExchange.headers['set-cookie'];
    const firstSetCookie = Array.isArray(rawSetCookie) ? rawSetCookie[0]! : String(rawSetCookie || '');
    const ownerCookie = firstSetCookie.split(';')[0]!;
    assert.match(ownerCookie, /^__nopear_app_sess=/);

    // 5) Authenticated owner checks `/__nopear/me`, SPA fallback `/dashboard`, security boundaries, and writes SQLite + KV
    const meRes = await rawReq('/__nopear/me', {
      headers: { ...appHostHeader, cookie: ownerCookie },
    });
    assert.equal(meRes.status, 200);
    const meJson = meRes.json<{ authenticated: boolean; user: { email: string; isOwner: boolean } }>();
    assert.equal(meJson.authenticated, true);
    assert.deepEqual(meJson.user, { email: 'zhaohe@example.com', isOwner: true });

    const spaRes = await rawReq('/dashboard', {
      headers: { ...appHostHeader, cookie: ownerCookie },
    });
    assert.equal(spaRes.status, 200);
    assert.match(spaRes.text, /Team Notes v1/);

    const secRes = await rawReq('/api/security', {
      headers: { ...appHostHeader, cookie: ownerCookie },
    });
    assert.equal(secRes.status, 200);
    assert.deepEqual(secRes.json(), {
      hasProcess: false,
      hasRequire: false,
      evalBlocked: true,
      fnBlocked: true,
      ssrfBlocked: true,
      secretLen: 'sk-super-secret-value'.length,
      user: { email: 'zhaohe@example.com', isOwner: true },
    });

    const createItem = await rawReq('/api/items', {
      method: 'POST',
      headers: { ...appHostHeader, cookie: ownerCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ title: '周五聚餐火锅' }),
    });
    assert.equal(createItem.status, 201);

    // 6) Restricted mode: external friend `alice@gmail.com` allowed, `mallory@gmail.com` rejected (403)
    const patchRes = await fetch(`${base}/api/apps/${deployed1.id}`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({
        visibility: 'restricted',
        allowedEmails: ['Alice@gmail.com'],
      }),
    });
    assert.equal(patchRes.status, 200);

    const signInVisitor = async (email: string): Promise<string> => {
      const start = await fetch(
        `${base}/api/auth/app/start?space=${deployed1.spaceSlug}&app=team-notes&dev_email=${encodeURIComponent(email)}`,
        { redirect: 'manual' },
      );
      assert.equal(start.status, 302);
      const loc = new URL(start.headers.get('location')!);
      const exch = await rawReq(`${loc.pathname}${loc.search}`, { headers: appHostHeader });
      const sc = exch.headers['set-cookie'];
      const cookieStr = Array.isArray(sc) ? sc[0]! : String(sc || '');
      return cookieStr.split(';')[0]!;
    };

    const aliceCookie = await signInVisitor('alice@gmail.com');
    const malloryCookie = await signInVisitor('mallory@gmail.com');

    const aliceRead = await rawReq('/api/items', {
      headers: { ...appHostHeader, cookie: aliceCookie },
    });
    assert.equal(aliceRead.status, 200);
    const aliceData = aliceRead.json<{ items: Array<{ title: string; author: string }>; lastTitle: string }>();
    assert.equal(aliceData.items.length, 1);
    assert.equal(aliceData.items[0]?.title, '周五聚餐火锅');
    assert.equal(aliceData.lastTitle, '周五聚餐火锅');

    const malloryRead = await rawReq('/api/items', {
      headers: { ...appHostHeader, cookie: malloryCookie },
    });
    assert.equal(malloryRead.status, 403);

    // 7) Deploy v2, then rollback to v1 and verify SQLite data survived intact!
    const deployV2 = await fetch(`${base}/api/tools/app_deploy`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        args: {
          slug: 'team-notes',
          indexHtml: '<!doctype html><html><body><h1>Team Notes v2</h1></body></html>',
          apiCode: `export default { async fetch(req, env) { return Response.json({ version: 'v2', count: env.db.query('SELECT * FROM items').length }); } }`,
          visibility: 'public',
        },
      }),
    });
    assert.equal(deployV2.status, 200);

    // Anonymous visitor can now read because visibility === 'public' (both via wildcard Host AND localhost `/_app/<space>/<app>` fallback!)
    const anonV2 = await rawReq('/api/items', { headers: appHostHeader });
    assert.equal(anonV2.status, 200);
    assert.deepEqual(anonV2.json(), { version: 'v2', count: 1 });

    const anonFallback = await fetch(`${base}/_app/${deployed1.spaceSlug}/team-notes/api/items`);
    assert.equal(anonFallback.status, 200);
    assert.deepEqual(await anonFallback.json(), { version: 'v2', count: 1 });

    // Rollback to v1
    const rollbackRes = await fetch(`${base}/api/tools/app_update`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ args: { slug: 'team-notes', rollbackToVersion: v1Id } }),
    });
    assert.equal(rollbackRes.status, 200);

    const anonAfterRollback = await rawReq('/api/items', { headers: appHostHeader });
    assert.equal(anonAfterRollback.status, 200);
    const rolledBackJson = anonAfterRollback.json<{ version: string; items: unknown[] }>();
    assert.equal(rolledBackJson.version, 'v1');
    assert.equal(rolledBackJson.items.length, 1);

    // 8) Logs contain our `console.log` entry
    const logsRes = await fetch(`${base}/api/tools/app_logs`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ args: { slug: 'team-notes', limit: 20 } }),
    });
    assert.equal(logsRes.status, 200);
    const logsJson = (await logsRes.json()) as { result: { logs: Array<{ message: string }> } };
    assert.ok(logsJson.result.logs.some((l) => l.message.includes('Adding item: 周五聚餐火锅')));
  });
});
