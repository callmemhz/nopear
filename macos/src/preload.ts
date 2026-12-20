import { contextBridge, ipcRenderer } from 'electron';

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

export type DesktopMenuCommand =
  | { type: 'new-session'; inNewSplit?: boolean }
  | { type: 'new-tab' }
  | { type: 'new-group' }
  | { type: 'select-group-index'; index: number }
  | { type: 'split'; direction: 'horizontal' | 'vertical' }
  | { type: 'close-tab' }
  | { type: 'close-pane' }
  | { type: 'toggle-sidebar' }
  | { type: 'toggle-zoom' }
  | { type: 'cycle-tab'; forward: boolean }
  | { type: 'cycle-pane'; forward: boolean }
  | { type: 'preset'; preset: 'single' | 'twoColumns' | 'twoRows' | 'grid2x2' }
  | { type: 'navigate'; path: string }
  | { type: 'open-session'; workerId: string; sessionId: string; split?: 'horizontal' | 'vertical' }
  | {
      type: 'open-browser';
      url?: string;
      split?: 'horizontal' | 'vertical';
      newTab?: boolean;
      preserveFocus?: boolean;
      caller?: { workerId: string; sessionId: string };
    }
  | { type: 'select-browser-tab-index'; index: number }
  | { type: 'open-simulator'; udid?: string; split?: 'horizontal' | 'vertical' }
  | { type: 'deep-link'; parsed: unknown };

const bootstrapSeed = ipcRenderer.sendSync('nopear:bootstrap-seed');

const desktopBridge = {
  isDesktop: true as const,
  platform: process.platform,
  bootstrapSeed,

  openExternal(url: string): Promise<void> {
    return ipcRenderer.invoke('nopear:open-external', url);
  },

  updateTraySnapshot(payload: TrayStatusPayload): void {
    ipcRenderer.send('nopear:tray-snapshot', payload);
  },

  showNativeNotification(payload: {
    title: string;
    body: string;
    workerId?: string;
    sessionId?: string;
  }): void {
    ipcRenderer.send('nopear:notify', payload);
  },

  windowZoom(): void {
    ipcRenderer.send('nopear:window-zoom');
  },

  browser: {
    captureScreenshot(webContentsId?: number): Promise<{ dataUrl: string; title: string; url: string } | null> {
      return ipcRenderer.invoke('nopear:browser:screenshot', webContentsId);
    },
    getConsoleLogs(webContentsId?: number): Promise<Array<{ level: string; message: string; source?: string; line?: number; ts: string }>> {
      return ipcRenderer.invoke('nopear:browser:logs', webContentsId);
    },
    act(action: Record<string, unknown>): Promise<Record<string, unknown>> {
      return ipcRenderer.invoke('nopear:browser:act', action);
    },
    onEnsurePaneRequest(
      cb: (req: {
        reqId: string;
        url: string;
        newTab?: boolean;
        caller?: { workerId: string; sessionId: string };
        selectTabId?: number;
      }) => { tabId?: string; existingWcId?: number },
    ): () => void {
      const handler = (
        _ev: unknown,
        req: {
          reqId: string;
          url: string;
          newTab?: boolean;
          caller?: { workerId: string; sessionId: string };
          selectTabId?: number;
        },
      ) => {
        const res = cb(req);
        ipcRenderer.send('nopear:browser:ensure-pane:res', { reqId: req.reqId, ...res });
      };
      ipcRenderer.on('nopear:browser:ensure-pane', handler);
      return () => {
        ipcRenderer.removeListener('nopear:browser:ensure-pane', handler);
      };
    },
  },

  simulator: {
    listDevices() {
      return ipcRenderer.invoke('nopear:sim:list');
    },
    bootDevice(udid: string): Promise<void> {
      return ipcRenderer.invoke('nopear:sim:boot', udid);
    },
    shutdownDevice(udid: string): Promise<void> {
      return ipcRenderer.invoke('nopear:sim:shutdown', udid);
    },
    captureFrame(udid?: string) {
      return ipcRenderer.invoke('nopear:sim:frame', udid);
    },
    openUrl(udid: string | undefined, url: string): Promise<void> {
      return ipcRenderer.invoke('nopear:sim:open-url', udid, url);
    },
    setAppearance(udid: string | undefined, appearance: 'light' | 'dark'): Promise<void> {
      return ipcRenderer.invoke('nopear:sim:appearance', udid, appearance);
    },
    revealNativeApp(udid?: string): Promise<void> {
      return ipcRenderer.invoke('nopear:sim:reveal', udid);
    },
  },

  asr: {
    getStatus() {
      return ipcRenderer.invoke('nopear:asr:status');
    },
    prepare() {
      return ipcRenderer.invoke('nopear:asr:prepare');
    },
    clear() {
      return ipcRenderer.invoke('nopear:asr:clear');
    },
    requestMicrophoneAccess(): Promise<boolean> {
      return ipcRenderer.invoke('nopear:asr:request-mic');
    },
    transcribe(wavBase64: string, language?: string) {
      return ipcRenderer.invoke('nopear:asr:transcribe', wavBase64, language);
    },
    onStatusChange(cb: (status: unknown) => void): () => void {
      const handler = (_ev: unknown, status: unknown) => cb(status);
      ipcRenderer.on('nopear:asr:changed', handler);
      return () => {
        ipcRenderer.removeListener('nopear:asr:changed', handler);
      };
    },
  },

  localWorker: {
    getState() {
      return ipcRenderer.invoke('nopear:worker:state');
    },
    ensureStarted(saasUrl: string, installCode?: string) {
      return ipcRenderer.invoke('nopear:worker:ensure', saasUrl, installCode);
    },
    start(saasUrl: string, installCode?: string) {
      return ipcRenderer.invoke('nopear:worker:start', saasUrl, installCode);
    },
    stop() {
      return ipcRenderer.invoke('nopear:worker:stop');
    },
    restart(saasUrl: string) {
      return ipcRenderer.invoke('nopear:worker:restart', saasUrl);
    },
    takeoverLaunchd(saasUrl: string) {
      return ipcRenderer.invoke('nopear:worker:takeover', saasUrl);
    },
    setAutoStart(enabled: boolean, saasUrl?: string) {
      return ipcRenderer.invoke('nopear:worker:set-autostart', enabled, saasUrl);
    },
    setPreventSleep(enabled: boolean) {
      return ipcRenderer.invoke('nopear:worker:set-preventsleep', enabled);
    },
    onStateChange(cb: (state: unknown) => void): () => void {
      const handler = (_ev: unknown, state: unknown) => cb(state);
      ipcRenderer.on('nopear:worker:changed', handler);
      return () => {
        ipcRenderer.removeListener('nopear:worker:changed', handler);
      };
    },
  },

  dot: {
    resize(opts: { width: number; height: number; focus?: boolean; focusable?: boolean }): void {
      ipcRenderer.send('nopear:dot:resize', opts);
    },
    openInWorkbench(workerId: string, sessionId: string): void {
      ipcRenderer.send('nopear:dot:open-in-workbench', { workerId, sessionId });
    },
    getState(): Promise<{ enabled: boolean; visible: boolean }> {
      return ipcRenderer.invoke('nopear:dot:state');
    },
    setEnabled(enabled: boolean): Promise<{ enabled: boolean; visible: boolean }> {
      return ipcRenderer.invoke('nopear:dot:set-enabled', enabled);
    },
    toggleDrawer(): void {
      ipcRenderer.send('nopear:dot:toggle-drawer');
    },
    onTrigger(cb: (action: 'toggle-drawer' | 'toggle-voice' | 'whats-next') => void): () => void {
      const handler = (_ev: unknown, action: 'toggle-drawer' | 'toggle-voice' | 'whats-next') => cb(action);
      ipcRenderer.on('nopear:dot:trigger', handler);
      return () => {
        ipcRenderer.removeListener('nopear:dot:trigger', handler);
      };
    },
    onStateChange(cb: (state: { enabled: boolean; visible: boolean }) => void): () => void {
      const handler = (_ev: unknown, state: { enabled: boolean; visible: boolean }) => cb(state);
      ipcRenderer.on('nopear:dot:changed', handler);
      return () => {
        ipcRenderer.removeListener('nopear:dot:changed', handler);
      };
    },
  },

  onCommand(cb: (cmd: DesktopMenuCommand) => void): () => void {
    const handler = (_ev: unknown, cmd: DesktopMenuCommand) => cb(cmd);
    ipcRenderer.on('nopear:command', handler);
    return () => {
      ipcRenderer.removeListener('nopear:command', handler);
    };
  },
};

contextBridge.exposeInMainWorld('nopearDesktop', desktopBridge);
