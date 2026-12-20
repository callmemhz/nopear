import { useStore } from 'zustand';
import { createNoPearEngine, SaasClient, type EngineState } from '@nopear/core';
import { getDesktopBridge, isDesktopApp, type LocalWorkerSnapshot } from './lib/desktop';
import { getExtensionRelayEnabled, isChromeExtension } from './lib/extension';
import { desktopDefaultSaasUrl, platform } from './platform';

function uaSummary(): string {
  if (isDesktopApp()) return 'macOS · Desktop';
  const ua = navigator.userAgent;
  const browser = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const os = /Mac OS X/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : /iPhone|iPad/.test(ua) ? 'iOS' : '';
  return [browser, os].filter(Boolean).join(' / ');
}

const isDotCompanionWindow =
  typeof location !== 'undefined' && (location.pathname.startsWith('/dot') || location.hash.startsWith('#/dot'));
const isExtensionClient = isChromeExtension();

export const engine = createNoPearEngine({
  platform,
  defaultSaasUrl: desktopDefaultSaasUrl || (isExtensionClient ? 'https://nopear.dev' : location.origin),
  clientLabel: isDesktopApp()
    ? isDotCompanionWindow
      ? 'desktop · dot'
      : 'desktop · macOS'
    : isExtensionClient
      ? 'extension · Chrome'
      : 'web · ' + uaSummary(),
  // Main Workbench window hosts `<BrowserPane>`, and Chrome Extension drives real Chrome tabs when relay toggle is ON.
  clientBrowser: (isDesktopApp() && !isDotCompanionWindow) || (isExtensionClient && getExtensionRelayEnabled()),
});

const desktopBridge = getDesktopBridge();
if (desktopBridge) {
  const syncLocalDirect = (snap: LocalWorkerSnapshot | null | undefined) => {
    engine.setLocalDirectWorker(snap?.directReady && snap.localWorkerId ? snap.localWorkerId : null);
  };
  syncLocalDirect(desktopBridge.bootstrapSeed?.localWorker);
  void desktopBridge.localWorker.getState().then(syncLocalDirect).catch(() => {});
  desktopBridge.localWorker.onStateChange(syncLocalDirect);
}

export const ready = engine.init();
// Persist a pending snapshot-cache update before the tab goes away / to the background.
addEventListener('pagehide', () => engine.flushCache());
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') engine.flushCache();
  else engine.resume(); // back from a background tab / laptop sleep: reopen streams that silently stalled
});
// Network back / window focused / page restored from bfcache: health-check every stream now
// (Electron desktop sets `backgroundThrottling: false`, so `visibilitychange` alone does not fire on app focus).
addEventListener('online', () => engine.resume());
addEventListener('pageshow', () => engine.resume());
addEventListener('focus', () => engine.resume());

export function useEngine<T>(selector: (s: EngineState) => T): T {
  return useStore(engine.store, selector);
}

/** Plaintext control-plane client bound to the engine's current SaaS URL + token. */
export function saasClient(): SaasClient {
  const st = engine.store.getState();
  return new SaasClient({ baseUrl: st.saasUrl, platform, getToken: () => engine.store.getState().token });
}
