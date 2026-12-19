import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseNoPearDeepLink, readBootstrapSeed } from './deeplink';
import { HEADER_LOCAL_TOKEN, LOCAL_WORKER_INFO_FILE, tryProxyLocalWorkerRequest } from './local-direct';
import { LocalWorkerSupervisor } from './local-worker';
import { DesktopSimulatorBridge } from './simulator';

test('parseNoPearDeepLink: handles OAuth token, OAuth errors, and worker claim deep links', () => {
  assert.deepEqual(parseNoPearDeepLink('nopear://auth#token=abc_123.xyz'), {
    kind: 'auth',
    token: 'abc_123.xyz',
  });
  assert.deepEqual(parseNoPearDeepLink('nopear://auth#error=access_pending'), {
    kind: 'auth-error',
    error: 'access_pending',
  });
  assert.deepEqual(parseNoPearDeepLink('nopear://claim?w=w_mac1&t=sec_999'), {
    kind: 'claim',
    workerId: 'w_mac1',
    token: 'sec_999',
  });
  assert.deepEqual(parseNoPearDeepLink('nopear://s/w_mac1/38e89948-e836'), {
    kind: 'session',
    workerId: 'w_mac1',
    sessionId: '38e89948-e836',
  });
  assert.equal(parseNoPearDeepLink('https://example.com/auth#token=x'), null);
});

test('readBootstrapSeed: migrates previous native macOS kv.json, credentials.json, and identity.json', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nopear-seed-'));
  try {
    const appSupport = join(dir, 'AppSupport');
    const nopearHome = join(dir, '.nopear');
    mkdirSync(appSupport, { recursive: true });
    mkdirSync(nopearHome, { recursive: true });

    writeFileSync(
      join(appSupport, 'kv.json'),
      JSON.stringify({ 'nopear.saasUrl': 'https://nopear.dev/', 'nopear.sessionDensity': 'detailed' }),
    );
    writeFileSync(
      join(appSupport, 'credentials.json'),
      JSON.stringify({ 'nopear.token': 'tok_123', 'nopear.clientKey': '{"pub":"p","sec":"s"}' }),
    );
    writeFileSync(join(nopearHome, 'identity.json'), JSON.stringify({ workerId: 'w_local1' }));

    const seed = readBootstrapSeed({ appSupportDir: appSupport, nopearHomeDir: nopearHome });
    assert.equal(seed.defaultSaasUrl, 'https://nopear.dev');
    assert.equal(seed.migratedStorage['nopear.saasUrl'], 'https://nopear.dev/');
    assert.equal(seed.migratedStorage['nopear.secure.nopear.token'], 'tok_123');
    assert.equal(seed.migratedStorage['nopear.secure.nopear.clientKey'], '{"pub":"p","sec":"s"}');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('LocalWorkerSupervisor: detects local workerId and alive external worker.pid', () => {
  const tmpHome = mkdtempSync(join(tmpdir(), 'nopear-lw-'));
  try {
    writeFileSync(
      join(tmpHome, 'identity.json'),
      JSON.stringify({ workerId: 'w_testmac123', saasUrl: 'https://nopear.dev' }),
    );
    writeFileSync(join(tmpHome, 'worker.pid'), `${process.pid}\n`);

    const sup = new LocalWorkerSupervisor({
      nopearHomeDir: tmpHome,
      managedInstallDir: join(tmpHome, 'managed'),
      startMonitor: false,
    });
    const snap1 = sup.snapshot();
    assert.equal(snap1.localWorkerId, 'w_testmac123');
    assert.equal(snap1.status, 'externalRunning');
    assert.equal(snap1.pid, process.pid);

    rmSync(join(tmpHome, 'worker.pid'));
    sup.refreshIdentityAndExternalState();
    assert.equal(sup.snapshot().status, 'stopped');
    sup.shutdownOnAppQuit();
  } finally {
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('LocalWorkerSupervisor: shutdownOnAppQuit detaches without killing running worker, while explicit stop() terminates it', () => {
  const tmpHome = mkdtempSync(join(tmpdir(), 'nopear-lw-detach-'));
  const dummy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], {
    detached: true,
    stdio: 'ignore',
  });
  dummy.unref();
  const childPid = dummy.pid!;
  try {
    writeFileSync(join(tmpHome, 'worker.pid'), `${childPid}\n`);
    const sup = new LocalWorkerSupervisor({
      nopearHomeDir: tmpHome,
      managedInstallDir: join(tmpHome, 'managed'),
      startMonitor: false,
    });
    // Simulate client-spawned worker reference
    (sup as unknown as { child: typeof dummy }).child = dummy;
    sup.refreshIdentityAndExternalState();
    assert.equal(sup.snapshot().status, 'running');

    // Quitting/updating NoPear.app must NOT kill the worker!
    sup.shutdownOnAppQuit();
    let aliveAfterAppQuit = false;
    try {
      process.kill(childPid, 0);
      aliveAfterAppQuit = true;
    } catch {
      aliveAfterAppQuit = false;
    }
    assert.equal(aliveAfterAppQuit, true, 'worker daemon must stay alive across UI quit/update');

    // Next app launch re-adopts the surviving worker via worker.pid and explicit stop() stops it cleanly
    const nextSup = new LocalWorkerSupervisor({
      nopearHomeDir: tmpHome,
      managedInstallDir: join(tmpHome, 'managed'),
      startMonitor: false,
    });
    assert.equal(nextSup.snapshot().status, 'externalRunning');
    assert.equal(nextSup.snapshot().pid, childPid);
    nextSup.stop();
  } finally {
    try {
      process.kill(childPid, 'SIGKILL');
    } catch {
      // already dead
    }
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('DesktopSimulatorBridge: enumerates available iOS Simulators and captures JPEG frame when booted', async () => {
  const sim = new DesktopSimulatorBridge();
  const devices = await sim.listDevices();
  assert.ok(Array.isArray(devices));
  const booted = devices.find((d) => d.state === 'Booted');
  if (booted) {
    const snap = await sim.captureFrame(booted.udid);
    assert.ok(snap, 'expected non-null frame snapshot for booted simulator');
    assert.ok(snap.dataUrl.startsWith('data:image/jpeg;base64,'));
    assert.equal(snap.udid, booted.udid);
  }
});

test('tryProxyLocalWorkerRequest: short-circuits local worker rpc/watch over Unix socket and falls back cleanly on remote/401/offline', async () => {
  const tmpHome = mkdtempSync('/tmp/np-mac-direct-');
  const sockPath = join(tmpHome, 'worker.sock');
  const token = 'tok_local_secret_123';
  let watchClientClosed = false;

  const srv = createServer((req, res) => {
    if (req.headers[HEADER_LOCAL_TOKEN] !== token) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'forbidden', message: 'bad token' } }));
      return;
    }
    if (req.headers['x-nopear-client'] === 'unsynced_client') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'unauthorized', message: 'not synced yet' } }));
      return;
    }
    if (req.url === '/api/w/w_local1/rpc') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const out = Buffer.concat([Buffer.from('LOCAL:'), ...chunks]);
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'x-nopear-transport': 'local-socket',
        });
        res.end(out);
      });
      return;
    }
    if (req.url === '/api/w/w_local1/watch') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'x-nopear-transport': 'local-socket',
      });
      res.write('data: frame_1\n\n');
      req.on('close', () => {
        watchClientClosed = true;
      });
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => srv.listen(sockPath, resolve));

  try {
    writeFileSync(join(tmpHome, 'identity.json'), JSON.stringify({ workerId: 'w_local1', saasUrl: 'https://nopear.dev' }));
    writeFileSync(join(tmpHome, 'worker.pid'), `${process.pid}\n`);
    writeFileSync(
      join(tmpHome, LOCAL_WORKER_INFO_FILE),
      JSON.stringify({
        version: 1,
        workerId: 'w_local1',
        saasUrl: 'https://nopear.dev',
        socketPath: sockPath,
        token,
        pid: process.pid,
      }),
    );

    const sup = new LocalWorkerSupervisor({
      nopearHomeDir: tmpHome,
      managedInstallDir: join(tmpHome, 'managed'),
      startMonitor: false,
    });
    assert.equal(sup.snapshot().directReady, true);
    sup.shutdownOnAppQuit();

    // 1) Local worker RPC hits Unix socket directly
    const payload = new TextEncoder().encode('hello');
    const rpcRes = await tryProxyLocalWorkerRequest({
      nopearHomeDir: tmpHome,
      targetOrigin: 'https://nopear.dev',
      targetPathWithQuery: '/api/w/w_local1/rpc',
      method: 'POST',
      headers: new Headers({ 'x-nopear-client': 'pub_ok' }),
      body: payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength),
    });
    assert.ok(rpcRes);
    assert.equal(rpcRes.headers.get('x-nopear-transport'), 'local-socket');
    assert.equal(await rpcRes.text(), 'LOCAL:hello');

    // 2) Remote worker or non-matching SaaS origin returns null -> falls back to SaaS
    const remoteRes = await tryProxyLocalWorkerRequest({
      nopearHomeDir: tmpHome,
      targetOrigin: 'https://nopear.dev',
      targetPathWithQuery: '/api/w/w_remote99/rpc',
      method: 'POST',
      headers: new Headers({ 'x-nopear-client': 'pub_ok' }),
    });
    assert.equal(remoteRes, null);

    const wrongOriginRes = await tryProxyLocalWorkerRequest({
      nopearHomeDir: tmpHome,
      targetOrigin: 'https://other.example.com',
      targetPathWithQuery: '/api/w/w_local1/rpc',
      method: 'POST',
      headers: new Headers({ 'x-nopear-client': 'pub_ok' }),
    });
    assert.equal(wrongOriginRes, null);

    // 3) Unsynced brand-new clientPub (401 on local socket) returns null -> falls back to SaaS seamlessly
    const unsyncedRes = await tryProxyLocalWorkerRequest({
      nopearHomeDir: tmpHome,
      targetOrigin: 'https://nopear.dev',
      targetPathWithQuery: '/api/w/w_local1/rpc',
      method: 'POST',
      headers: new Headers({ 'x-nopear-client': 'unsynced_client' }),
    });
    assert.equal(unsyncedRes, null);

    // 4) SSE watch streams immediately and tears down socket on caller abort
    const ac = new AbortController();
    const watchRes = await tryProxyLocalWorkerRequest({
      nopearHomeDir: tmpHome,
      targetOrigin: 'https://nopear.dev',
      targetPathWithQuery: '/api/w/w_local1/watch',
      method: 'POST',
      headers: new Headers({ 'x-nopear-client': 'pub_ok', accept: 'text/event-stream' }),
      signal: ac.signal,
    });
    assert.ok(watchRes && watchRes.body);
    const reader = watchRes.body.getReader();
    const first = await reader.read();
    assert.equal(new TextDecoder().decode(first.value), 'data: frame_1\n\n');
    ac.abort();

    const deadline = Date.now() + 1000;
    while (!watchClientClosed && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(watchClientClosed, true);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    rmSync(tmpHome, { recursive: true, force: true });
  }
});
