// Desktop Electron integration bridge (`window.nopearDesktop`).
// Safely degrades to no-op in regular Web browser and Vitest jsdom tests.

import type { AsrModelStatus, AsrTranscribeResult } from '@nopear/protocol';

export type SplitDirection = 'horizontal' | 'vertical';
export type WorkbenchPreset = 'single' | 'twoColumns' | 'twoRows' | 'grid2x2';

export interface LocalWorkerSnapshot {
  status: 'stopped' | 'bootstrapping' | 'starting' | 'running' | 'externalRunning' | 'error';
  shortLabel: string;
  pid: number | null;
  launchdLabel: string | null;
  localWorkerId: string | null;
  directReady?: boolean;
  autoStartEnabled: boolean;
  preventSleepEnabled: boolean;
  recentLogs: string[];
  errorMessage: string | null;
}

export interface TrayStatusPayload {
  unreadCount: number;
  runningCount: number;
  promptCount: number;
  topSessions: Array<{
    workerId: string;
    sessionId: string;
    title: string;
    activity: string;
  }>;
}

export type DesktopDeepLink =
  | { kind: 'auth'; token: string }
  | { kind: 'auth-error'; error: string }
  | { kind: 'claim'; workerId: string; token: string }
  | { kind: 'session'; workerId: string; sessionId: string };

export interface SimulatorDeviceInfo {
  udid: string;
  name: string;
  runtime: string;
  state: 'Booted' | 'Shutdown' | string;
  isAvailable: boolean;
}

export interface SimulatorFrameSnapshot {
  dataUrl: string;
  udid: string;
  deviceName: string;
  ts: string;
}

export type DesktopMenuCommand =
  | { type: 'new-session'; inNewSplit?: boolean }
  | { type: 'new-tab' }
  | { type: 'new-group' }
  | { type: 'select-group-index'; index: number }
  | { type: 'split'; direction: SplitDirection }
  | { type: 'close-tab' }
  | { type: 'close-pane' }
  | { type: 'toggle-sidebar' }
  | { type: 'toggle-zoom' }
  | { type: 'cycle-tab'; forward: boolean }
  | { type: 'cycle-pane'; forward: boolean }
  | { type: 'preset'; preset: WorkbenchPreset }
  | { type: 'navigate'; path: string }
  | { type: 'open-session'; workerId: string; sessionId: string; split?: SplitDirection }
  | {
      type: 'open-browser';
      url?: string;
      split?: SplitDirection;
      newTab?: boolean;
      preserveFocus?: boolean;
      caller?: { workerId: string; sessionId: string };
    }
  | { type: 'select-browser-tab-index'; index: number }
  | { type: 'open-simulator'; udid?: string; split?: SplitDirection }
  | { type: 'deep-link'; parsed: DesktopDeepLink };

export interface NoPearDesktopBridge {
  isDesktop: true;
  platform: string;
  bootstrapSeed?: {
    defaultSaasUrl: string;
    migratedStorage: Record<string, string>;
    localWorker?: LocalWorkerSnapshot;
  };
  openExternal(url: string): Promise<void>;
  files?: {
    isLocalWorker(workerId: string): boolean;
    getLocalMediaUrl(opts: {
      workerId: string;
      blobHash?: string;
      sourcePath?: string;
      mediaType?: string;
    }): string | null;
    revealInFinder(opts: {
      workerId: string;
      sourcePath?: string;
      blobHash?: string;
      name?: string;
    }): Promise<{ ok: boolean; path?: string; exported?: boolean; error?: string }>;
    saveFileAs(opts: {
      workerId: string;
      sourcePath?: string;
      blobHash?: string;
      name?: string;
    }): Promise<{ ok: boolean; path?: string; canceled?: boolean; error?: string }>;
    openInSystemApp(opts: {
      workerId: string;
      sourcePath?: string;
      blobHash?: string;
      name?: string;
    }): Promise<{ ok: boolean; path?: string; error?: string }>;
  };
  updateTraySnapshot(payload: TrayStatusPayload): void;
  showNativeNotification(payload: { title: string; body: string; workerId?: string; sessionId?: string }): void;
  windowZoom(): void;
  browser?: {
    captureScreenshot(webContentsId?: number): Promise<{ dataUrl: string; title: string; url: string } | null>;
    getConsoleLogs(webContentsId?: number): Promise<Array<{ level: string; message: string; source?: string; line?: number; ts: string }>>;
    act(action: Record<string, unknown>): Promise<Record<string, unknown>>;
    onEnsurePaneRequest?(
      cb: (req: {
        reqId: string;
        url: string;
        newTab?: boolean;
        caller?: { workerId: string; sessionId: string };
        selectTabId?: number;
      }) => { tabId?: string; existingWcId?: number },
    ): () => void;
  };
  simulator?: {
    listDevices(): Promise<SimulatorDeviceInfo[]>;
    bootDevice(udid: string): Promise<void>;
    shutdownDevice(udid: string): Promise<void>;
    captureFrame(udid?: string): Promise<SimulatorFrameSnapshot | null>;
    openUrl(udid: string | undefined, url: string): Promise<void>;
    setAppearance(udid: string | undefined, appearance: 'light' | 'dark'): Promise<void>;
    revealNativeApp(udid?: string): Promise<void>;
  };
  asr?: {
    getStatus(): Promise<AsrModelStatus>;
    prepare(): Promise<AsrModelStatus>;
    clear(): Promise<AsrModelStatus>;
    requestMicrophoneAccess(): Promise<boolean>;
    transcribe(wavBase64: string, language?: string): Promise<AsrTranscribeResult>;
    onStatusChange(cb: (status: AsrModelStatus) => void): () => void;
  };
  localWorker: {
    getState(): Promise<LocalWorkerSnapshot>;
    ensureStarted(saasUrl: string, installCode?: string): Promise<LocalWorkerSnapshot>;
    start(saasUrl: string, installCode?: string): Promise<LocalWorkerSnapshot>;
    stop(): Promise<LocalWorkerSnapshot>;
    restart(saasUrl: string): Promise<LocalWorkerSnapshot>;
    takeoverLaunchd(saasUrl: string): Promise<LocalWorkerSnapshot>;
    setAutoStart(enabled: boolean, saasUrl?: string): Promise<LocalWorkerSnapshot>;
    setPreventSleep(enabled: boolean): Promise<LocalWorkerSnapshot>;
    onStateChange(cb: (state: LocalWorkerSnapshot) => void): () => void;
  };
  dot?: {
    resize(opts: { width: number; height: number; focus?: boolean; focusable?: boolean }): void;
    openInWorkbench(workerId: string, sessionId: string): void;
    getState(): Promise<{ enabled: boolean; visible: boolean }>;
    setEnabled(enabled: boolean): Promise<{ enabled: boolean; visible: boolean }>;
    toggleDrawer(): void;
    onTrigger(cb: (action: 'toggle-drawer' | 'toggle-voice' | 'whats-next') => void): () => void;
    onStateChange?(cb: (state: { enabled: boolean; visible: boolean }) => void): () => void;
  };
  onCommand(cb: (cmd: DesktopMenuCommand) => void): () => void;
}

declare global {
  interface Window {
    nopearDesktop?: NoPearDesktopBridge;
  }
}

export function getDesktopBridge(): NoPearDesktopBridge | undefined {
  return typeof window !== 'undefined' ? window.nopearDesktop : undefined;
}

export function isDesktopApp(): boolean {
  return Boolean(getDesktopBridge()?.isDesktop);
}

const SEED_MARKER_KEY = 'nopear.desktop.seeded.v1';

/**
 * Seeds `localStorage` once on first Electron boot from any pre-existing native macOS credentials
 * (`kv.json` / `credentials.json`), without overwriting keys the user has already set in Electron.
 */
export function applyDesktopBootstrapSeedIfNeeded(): string | undefined {
  const bridge = getDesktopBridge();
  if (!bridge?.bootstrapSeed) return undefined;
  try {
    if (typeof localStorage !== 'undefined' && !localStorage.getItem(SEED_MARKER_KEY)) {
      for (const [k, v] of Object.entries(bridge.bootstrapSeed.migratedStorage)) {
        if (localStorage.getItem(k) === null && typeof v === 'string' && v.length > 0) {
          localStorage.setItem(k, v);
        }
      }
      localStorage.setItem(SEED_MARKER_KEY, '1');
    }
  } catch {
    // Ignore storage errors in restricted contexts
  }
  return bridge.bootstrapSeed.defaultSaasUrl;
}

function toBase64Url(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Rewrites external `http(s)://...` SaaS URLs to same-origin `nopear-app://app/__proxy/<origin>/...`
 * when running inside Electron's custom protocol so SSE streams and API calls bypass CORS preflights cleanly.
 */
export function rewriteDesktopProxyUrl(rawUrl: string): string {
  if (!isDesktopApp() || typeof location === 'undefined' || location.protocol !== 'nopear-app:') {
    return rawUrl;
  }
  try {
    const u = new URL(rawUrl, location.origin);
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      const encodedOrigin = toBase64Url(u.origin);
      return `${location.origin}/__proxy/${encodedOrigin}${u.pathname}${u.search}`;
    }
  } catch {
    // Return as-is
  }
  return rawUrl;
}
