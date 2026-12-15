import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseNoPearDeepLink, readBootstrapSeed } from './deeplink';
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
