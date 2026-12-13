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
  | { type: 'open-browser'; url?: string; split?: 'horizontal' | 'vertical' }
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

  onCommand(cb: (cmd: DesktopMenuCommand) => void): () => void {
    const handler = (_ev: unknown, cmd: DesktopMenuCommand) => cb(cmd);
    ipcRenderer.on('nopear:command', handler);
    return () => {
      ipcRenderer.removeListener('nopear:command', handler);
    };
  },
};

contextBridge.exposeInMainWorld('nopearDesktop', desktopBridge);
