// @nopear/worker entry: pi session host + sync log, reachable only through the SaaS tunnel
// (no listening port). Boot order: config → identity → models → meta → collab hooks →
// host → gateway → tunnel → collab attach (tools/memory/auto-tag/index/card executor). Unclaimed workers
// print a one-time claim link + terminal QR.
import { setDefaultResultOrder } from 'node:dns';
import { join } from 'node:path';
import qrcode from 'qrcode-terminal';
import { loadConfig } from './config';
import { loadOrCreateIdentity } from './identity';
import { createModelRuntime } from './agent/models';
import { MetaStore } from './agent/meta-store';
import { BlobStore } from './agent/blobs';
import { createSendFileTool } from './agent/send-file';
import { BrowserManager } from './browser';
import { ClientBrowserRelay } from './client-browser-relay';
import { SessionHost } from './agent/host';
import { syncCliAccountModels } from './agent/acp/flavors';
import { createOps } from './ops';
import { Gateway } from './gateway';
import {
  loadCachedAuthz,
  saveCachedAuthz,
  startLocalWorkerSocket,
  type LocalWorkerSocketHandle,
} from './local-socket';
import { PlatformKeyMismatchError, RegisterRejectedError, TunnelClient } from './tunnel';
import { createCollab } from './collab/index';
import { UPDATE_EXIT_CODE } from '@nopear/protocol';
import { canSelfUpdate, readBuild, swapInNewCode, Updater, writePidFile } from './update';

/** EX_CONFIG (sysexits.h): permanent registration failure (rejected register, pinned platform key mismatch).
 *  The systemd unit sets RestartPreventExitStatus=78 so it is not restarted in a loop. */
const EXIT_CONFIG = 78;
const isPermanent = (err: unknown): err is Error =>
  err instanceof RegisterRejectedError || err instanceof PlatformKeyMismatchError;

async function main(): Promise<void> {
  const config = loadConfig();
  // Before any socket is opened: a flaky IPv6 path to the SaaS edge silently kills the tunnel (close 1006).
  setDefaultResultOrder(config.dnsOrder);
  const identity = loadOrCreateIdentity(config.home, config.saasUrl);
  // createModelRuntime registers the scripted faux provider (model faux/echo) when NOPEAR_TEST_FAUX=1.
  const models = await createModelRuntime(config);
  const meta = new MetaStore(join(config.home, 'sessions.json'));
  await meta.load();
  const blobs = new BlobStore(config.blobsDir);

  // Hooks resolve the tunnel lazily: sessions built before attach just see SaaS as unreachable.
  const browser = new BrowserManager({ home: config.home });
  const clientBrowser = new ClientBrowserRelay();
  const collab = createCollab({ config, workerId: identity.workerId });
  const host = new SessionHost({ config, meta, blobs, models, workerId: identity.workerId, ...collab.hooks,
    ensureSharedCdpPort: () => browser.ensureBrowser(),
    clientBrowser,
    extraTools: (m) => [...collab.hooks.extraTools(m), createSendFileTool({ cwd: m.cwd, blobs })] });
  await host.init();
  void syncCliAccountModels(config).catch((err: unknown) =>
    console.warn(`[nopear] CLI account model sync failed: ${(err as Error)?.message ?? err}`),
  );

  let openrouterTimer: ReturnType<typeof setInterval> | undefined;
  if (config.openrouterFreeSync) {
    const runSync = () => {
      void host.syncOpenRouterModels()
        .then((r) => console.log(`[nopear] synced ${r.count} OpenRouter free models`))
        .catch((err: unknown) => console.warn(`[nopear] OpenRouter free models sync failed: ${(err as Error)?.message ?? err}`));
    };
    runSync();
    if (config.openrouterFreeIntervalMs && config.openrouterFreeIntervalMs > 0) {
      openrouterTimer = setInterval(runSync, config.openrouterFreeIntervalMs);
      openrouterTimer.unref?.();
    }
  }

  const build = readBuild();
  const selfUpdate = canSelfUpdate({ build, autoUpdate: config.autoUpdate });
  // eslint-disable-next-line prefer-const -- assigned after the tunnel exists (the updater reports through it)
  let updater: Updater | undefined;

  const { ops, watches } = createOps({ config, host, blobs, clientBrowser });
  const gateway = new Gateway({ identity, ops, watches, e2eMode: config.e2e });
  const cachedAuthz = loadCachedAuthz(config.home);
  if (cachedAuthz) {
    gateway.setAuthz(cachedAuthz);
  }
  let localSocket: LocalWorkerSocketHandle | null = null;
  try {
    localSocket = await startLocalWorkerSocket({
      home: config.home,
      workerId: identity.workerId,
      saasUrl: config.saasUrl,
      gateway,
    });
    if (localSocket) {
      console.log(`[nopear] local direct socket listening at ${localSocket.socketPath}`);
    }
  } catch (err) {
    console.warn(`[nopear] local direct socket unavailable: ${(err as Error)?.message ?? err}`);
  }
  const tunnel = new TunnelClient({
    config, identity, gateway, browser,
    // Account auto-compaction rides on every authz push; unclaimed (no settings) falls back to the defaults.
    onAuthz: (f) => {
      saveCachedAuthz(config.home, f);
      host.setAutoCompact(f.claimed ? f.autoCompact : undefined);
      if (!f.claimed) {
        void host.setAccountProviders([]);
      } else if (f.apiProviders !== undefined) {
        void host.setAccountProviders(f.apiProviders);
      }
    },
    onClaimLink: (url) => {
      console.log('\n[nopear] 本机尚未认领。登录 SaaS 后打开下面的链接（或扫码）认领这台机器（10 分钟内有效）：');
      console.log(url);
      qrcode.generate(url, { small: true }, (qr) => console.log(qr));
    },
    onState: (s) => { console.log(`[nopear] tunnel ${s}`); if (s === 'online') updater?.reannounce(); },
    ...(build ? { build } : {}),
    selfUpdate,
    ...(selfUpdate ? { onUpdate: () => void updater?.update() } : {}),
    onFatal: (err) => {
      console.error(`[nopear] fatal: ${err.message}`);
      void shutdown('fatal', isPermanent(err) ? EXIT_CONFIG : 1);
    },
  });
  const detach = collab.attach(tunnel, host);
  updater = new Updater({
    saasUrl: config.saasUrl,
    busy: () => host.busyCount(),
    report: (state, message) => tunnel.reportUpdate(state, message),
    restart: () => void shutdown('update', UPDATE_EXIT_CODE, () => { if (swapInNewCode()) console.log('[nopear] new code swapped in'); }),
    log: (m) => console.warn(m),
  });
  const removePid = writePidFile(config.home);

  let closing = false;
  const shutdown = async (sig: string, code = 0, beforeExit?: () => void) => {
    if (closing) return;
    closing = true;
    console.log(`[nopear] ${sig}: shutting down`);
    const force = setTimeout(() => process.exit(1), 10_000);
    force.unref();
    try {
      if (openrouterTimer) clearInterval(openrouterTimer);
      updater?.dispose();
      removePid();
      detach();
      browser.close();
      await localSocket?.close();
      await tunnel.stop();
      await host.shutdown();
    } catch (err) {
      console.warn(`[nopear] shutdown error: ${(err as Error)?.message ?? err}`);
    }
    beforeExit?.();
    process.exit(code);
  };
  // Install before tunnel.start(): first-boot register may retry for a long time while SaaS is down.
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  // update.sh (run by hand) put new code in place: restart once idle; the service manager starts the new code.
  process.on('SIGUSR2', () => { console.log('[nopear] SIGUSR2: restart when idle (new code installed)'); updater?.restartWhenIdle(); });

  console.log(`[nopear] worker ${identity.workerId} (${config.label}) → ${config.saasUrl} build=${build ?? 'source'}${selfUpdate ? ' (self-update)' : ''}`);
  console.log(`[nopear] home=${config.home} defaultModel=${config.defaultModel} defaultCwd=${config.defaultCwd}`);
  try {
    await tunnel.start();
  } catch (err) {
    // Permanent register rejection (bad bootstrap token / install code, 409 conflict, platform key mismatch):
    // retrying can't help — exit EX_CONFIG so systemd does not restart-loop.
    if (!isPermanent(err)) throw err;
    console.error(`[nopear] fatal: ${err.message}`);
    closing = true;
    detach();
    await localSocket?.close().catch(() => {});
    await host.shutdown().catch(() => {});
    process.exit(EXIT_CONFIG);
  }
}

// Defense in depth:
// 1) Ignore EPIPE / SIGPIPE on stdout/stderr so if a parent GUI host restarts or closes a log pipe,
//    `console.log` / `console.warn` never terminates the worker process.
// 2) A stray background rejection is logged, never fatal (Node would otherwise exit the worker).
process.stdout?.on?.('error', () => {});
process.stderr?.on?.('error', () => {});
if (process.platform !== 'win32') {
  process.on('SIGPIPE', () => {});
}
process.on('unhandledRejection', (e) => console.error('[nopear] unhandled rejection', e));

main().catch((err: unknown) => {
  console.error(`[nopear] fatal: ${(err as Error)?.stack ?? err}`);
  process.exit(1);
});
