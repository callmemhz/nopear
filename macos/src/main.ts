import {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  nativeImage,
  net,
  Notification,
  powerSaveBlocker,
  protocol,
  session,
  shell,
  systemPreferences,
  Tray,
  type MenuItemConstructorOptions,
} from 'electron';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { SenseVoiceService } from '../../worker/src/asr/sensevoice';
import { DesktopBrowserBridge, type BrowserBridgeAction } from './browser-bridge';
import { parseNoPearDeepLink, readBootstrapSeed } from './deeplink';
import { LocalWorkerSupervisor } from './local-worker';
import { DesktopSimulatorBridge } from './simulator';
import type { DesktopMenuCommand, TrayStatusPayload } from './preload';

declare const __NOPEAR_DEV_REPO_ROOT__: string;

const APP_SCHEME = 'nopear-app';
const APP_ORIGIN = `${APP_SCHEME}://app`;

// Register privileged custom protocol BEFORE app.whenReady() so localStorage, IndexedDB,
// WebCrypto (secure context), and streaming ReadableStream SSE fetches work natively!
protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let sleepBlockerId: number | null = null;
let pendingDeepLinks: string[] = [];
let latestTraySnap: TrayStatusPayload = {
  unreadCount: 0,
  runningCount: 0,
  promptCount: 0,
  topSessions: [],
};

const seed = readBootstrapSeed();
let activeSaasUrl = seed.defaultSaasUrl;

function resolveWebDistDir(): string {
  // Packaged app places web assets in `<Resources>/app/web-dist`, dev build reads `../web/dist`
  const bundled = resolve(__dirname, '..', 'web-dist');
  if (existsSync(join(bundled, 'index.html'))) return bundled;
  const workspaceDist = resolve(__dirname, '..', '..', 'web', 'dist');
  return workspaceDist;
}

function resolveDevRepoRoot(): string | null {
  const candidate =
    typeof __NOPEAR_DEV_REPO_ROOT__ === 'string' && __NOPEAR_DEV_REPO_ROOT__
      ? __NOPEAR_DEV_REPO_ROOT__
      : resolve(__dirname, '..', '..');
  return existsSync(join(candidate, 'worker', 'src', 'main.ts')) ? candidate : null;
}

function setSleepBlocker(enabled: boolean): void {
  if (enabled) {
    if (sleepBlockerId === null || !powerSaveBlocker.isStarted(sleepBlockerId)) {
      sleepBlockerId = powerSaveBlocker.start('prevent-app-suspension');
    }
  } else if (sleepBlockerId !== null) {
    if (powerSaveBlocker.isStarted(sleepBlockerId)) {
      powerSaveBlocker.stop(sleepBlockerId);
    }
    sleepBlockerId = null;
  }
}

const localWorker = new LocalWorkerSupervisor({
  devRepoRoot: resolveDevRepoRoot(),
  defaultSaasUrl: seed.defaultSaasUrl,
  onPreventSleepChange: setSleepBlocker,
});

const browserBridge = new DesktopBrowserBridge({
  requestOpenBrowserPane: (url, newTab) => {
    sendRendererCommand({
      type: 'open-browser',
      url,
      split: 'horizontal',
      newTab: Boolean(newTab),
      preserveFocus: true,
    });
  },
  requestSelectBrowserTabIndex: (index) => {
    sendRendererCommand({ type: 'select-browser-tab-index', index });
  },
});

const localAsr = new SenseVoiceService();
const simulatorBridge = new DesktopSimulatorBridge();

function sendRendererCommand(cmd: DesktopMenuCommand): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow();
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('nopear:command', cmd);
  }
}

function sendCommand(cmd: DesktopMenuCommand): void {
  showMainWindow();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('nopear:command', cmd);
  }
}

function dispatchDeepLink(rawUrl: string): void {
  const parsed = parseNoPearDeepLink(rawUrl);
  if (!parsed) return;
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isLoadingMainFrame()) {
    pendingDeepLinks.push(rawUrl);
    return;
  }
  sendCommand({ type: 'deep-link', parsed });
}

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow();
    return;
  }
  if (!mainWindow.isVisible()) mainWindow.show();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
}

function createTrayTemplateImage(): Electron.NativeImage {
  // Crisp 18x18 macOS menu bar template icon (split-pane glyph rendered as data URL PNG/SVG fallback)
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 18 18" fill="none">
    <rect x="2" y="3" width="14" height="12" rx="2.5" stroke="black" stroke-width="1.5"/>
    <line x1="9" y1="3.5" x2="9" y2="14.5" stroke="black" stroke-width="1.4"/>
  </svg>`;
  const dataUrl = `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
  const img = nativeImage.createFromDataURL(dataUrl).resize({ width: 18, height: 18 });
  img.setTemplateImage(true);
  return img;
}

function rebuildTrayAndDock(): void {
  if (process.platform === 'darwin' && app.dock) {
    const badgeTotal = latestTraySnap.promptCount + latestTraySnap.unreadCount;
    app.dock.setBadge(badgeTotal > 0 ? String(badgeTotal) : '');
  }

  if (!tray) return;

  const titleParts: string[] = [];
  if (latestTraySnap.promptCount > 0) titleParts.push(`!${latestTraySnap.promptCount}`);
  else if (latestTraySnap.unreadCount > 0) titleParts.push(`${latestTraySnap.unreadCount}`);
  if (latestTraySnap.runningCount > 0) titleParts.push(`⚡${latestTraySnap.runningCount}`);
  tray.setTitle(titleParts.length > 0 ? ` ${titleParts.join(' ')}` : '');

  const lw = localWorker.snapshot();
  const lwOnline = lw.status === 'running' || lw.status === 'externalRunning';

  const items: MenuItemConstructorOptions[] = [
    { label: '打开 NoPear 工作台', click: () => showMainWindow() },
    { label: '新建会话标签页', accelerator: 'CmdOrCtrl+T', click: () => sendCommand({ type: 'new-tab' }) },
    { label: '向右分屏', accelerator: 'CmdOrCtrl+D', click: () => sendCommand({ type: 'split', direction: 'horizontal' }) },
    { type: 'separator' },
    { label: `本机 Worker：${lwOnline ? '🟢' : '⚪️'} ${lw.shortLabel}`, enabled: false },
  ];

  if (lw.status === 'running') {
    items.push(
      { label: '重启本机 Worker', click: () => void localWorker.restart(activeSaasUrl) },
      { label: '停止本机 Worker', click: () => localWorker.stop() },
    );
  } else if (lw.status === 'externalRunning' && lw.launchdLabel) {
    items.push({
      label: '停用 launchd 并改由客户端托管',
      click: () => void localWorker.takeoverFromLaunchd(activeSaasUrl),
    });
  } else if (lw.status === 'stopped' || lw.status === 'error') {
    items.push({
      label: '启动本机 Worker',
      click: () => void localWorker.start(activeSaasUrl),
    });
  }

  items.push(
    {
      label: '保持本机在线防休眠',
      type: 'checkbox',
      checked: lw.preventSleepEnabled,
      click: () => localWorker.setPreventSleep(!lw.preventSleepEnabled),
    },
    { type: 'separator' },
  );

  if (latestTraySnap.topSessions.length > 0) {
    for (const s of latestTraySnap.topSessions.slice(0, 8)) {
      const dot = s.activity === 'running' ? '🟢 ' : s.activity === 'error' ? '🔴 ' : '';
      items.push({
        label: `${dot}${s.title || '未命名会话'}`.slice(0, 44),
        click: () =>
          sendCommand({
            type: 'open-session',
            workerId: s.workerId,
            sessionId: s.sessionId,
          }),
      });
    }
    items.push({ type: 'separator' });
  }

  items.push(
    { label: '任务看板', click: () => sendCommand({ type: 'navigate', path: '/board' }) },
    { label: '机器管理', click: () => sendCommand({ type: 'navigate', path: '/machines' }) },
    { label: '设置…', accelerator: 'CmdOrCtrl+,', click: () => sendCommand({ type: 'navigate', path: '/settings' }) },
    { type: 'separator' },
    {
      label: '退出 NoPear',
      accelerator: 'CmdOrCtrl+Q',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  );

  tray.setContextMenu(Menu.buildFromTemplate(items));
}

function installAppMenu(): void {
  const template: MenuItemConstructorOptions[] = [
    {
      label: app.name,
      submenu: [
        { role: 'about', label: '关于 NoPear' },
        { type: 'separator' },
        {
          label: '设置…',
          accelerator: 'CmdOrCtrl+,',
          click: () => sendCommand({ type: 'navigate', path: '/settings' }),
        },
        { type: 'separator' },
        { role: 'hide', label: '隐藏 NoPear' },
        { role: 'hideOthers', label: '隐藏其他' },
        { role: 'unhide', label: '全部显示' },
        { type: 'separator' },
        {
          label: '退出 NoPear',
          accelerator: 'CmdOrCtrl+Q',
          click: () => {
            isQuitting = true;
            app.quit();
          },
        },
      ],
    },
    {
      label: '文件',
      submenu: [
        {
          label: '新会话',
          accelerator: 'CmdOrCtrl+N',
          click: () => sendCommand({ type: 'new-session', inNewSplit: false }),
        },
        {
          label: '在当前面板新建标签页',
          accelerator: 'CmdOrCtrl+T',
          click: () => sendCommand({ type: 'new-tab' }),
        },
        {
          label: '新建 Group 工作组',
          accelerator: 'CmdOrCtrl+Alt+T',
          click: () => sendCommand({ type: 'new-group' }),
        },
        {
          label: '打开内置浏览器分屏',
          accelerator: 'CmdOrCtrl+Shift+B',
          click: () => sendCommand({ type: 'open-browser', url: 'http://localhost:5173', split: 'horizontal' }),
        },
        {
          label: '打开 iOS 模拟器分屏',
          accelerator: 'CmdOrCtrl+Shift+I',
          click: () => sendCommand({ type: 'open-simulator', split: 'horizontal' }),
        },
        {
          label: '在新分屏开启新会话',
          accelerator: 'CmdOrCtrl+Shift+N',
          click: () => sendCommand({ type: 'new-session', inNewSplit: true }),
        },
        { type: 'separator' },
        {
          label: '向右分屏',
          accelerator: 'CmdOrCtrl+D',
          click: () => sendCommand({ type: 'split', direction: 'horizontal' }),
        },
        {
          label: '向下分屏',
          accelerator: 'CmdOrCtrl+Shift+D',
          click: () => sendCommand({ type: 'split', direction: 'vertical' }),
        },
        { type: 'separator' },
        {
          label: '关闭当前标签页',
          accelerator: 'CmdOrCtrl+W',
          click: () => sendCommand({ type: 'close-tab' }),
        },
        {
          label: '关闭当前分屏组',
          accelerator: 'CmdOrCtrl+Shift+W',
          click: () => sendCommand({ type: 'close-pane' }),
        },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '分屏与视图',
      submenu: [
        {
          label: '切换左侧栏',
          accelerator: 'CmdOrCtrl+B',
          click: () => sendCommand({ type: 'toggle-sidebar' }),
        },
        {
          label: '最大化 / 还原当前分屏',
          accelerator: 'CmdOrCtrl+Shift+Enter',
          click: () => sendCommand({ type: 'toggle-zoom' }),
        },
        { type: 'separator' },
        {
          label: '组内下一个标签页',
          accelerator: 'CmdOrCtrl+Shift+]',
          click: () => sendCommand({ type: 'cycle-tab', forward: true }),
        },
        {
          label: '组内上一个标签页',
          accelerator: 'CmdOrCtrl+Shift+[',
          click: () => sendCommand({ type: 'cycle-tab', forward: false }),
        },
        {
          label: '聚焦下一个分屏组',
          accelerator: 'CmdOrCtrl+]',
          click: () => sendCommand({ type: 'cycle-pane', forward: true }),
        },
        {
          label: '聚焦上一个分屏组',
          accelerator: 'CmdOrCtrl+[',
          click: () => sendCommand({ type: 'cycle-pane', forward: false }),
        },
        { type: 'separator' },
        ...Array.from({ length: 9 }, (_, i): MenuItemConstructorOptions => ({
          label: `切换到 Group ${i + 1}`,
          accelerator: `CmdOrCtrl+${i + 1}`,
          click: () => sendCommand({ type: 'select-group-index', index: i }),
        })),
        { type: 'separator' },
        {
          label: '布局：单屏 (1×1)',
          accelerator: 'CmdOrCtrl+Alt+1',
          click: () => sendCommand({ type: 'preset', preset: 'single' }),
        },
        {
          label: '布局：左右双栏',
          accelerator: 'CmdOrCtrl+Alt+2',
          click: () => sendCommand({ type: 'preset', preset: 'twoColumns' }),
        },
        {
          label: '布局：上下双栏',
          accelerator: 'CmdOrCtrl+Alt+3',
          click: () => sendCommand({ type: 'preset', preset: 'twoRows' }),
        },
        {
          label: '布局：四宫格 (2×2)',
          accelerator: 'CmdOrCtrl+Alt+4',
          click: () => sendCommand({ type: 'preset', preset: 'grid2x2' }),
        },
        { type: 'separator' },
        {
          label: '打开任务看板',
          accelerator: 'CmdOrCtrl+Shift+K',
          click: () => sendCommand({ type: 'navigate', path: '/board' }),
        },
        {
          label: '打开机器管理',
          accelerator: 'CmdOrCtrl+Shift+M',
          click: () => sendCommand({ type: 'navigate', path: '/machines' }),
        },
        { type: 'separator' },
        { role: 'reload', label: '重新加载界面' },
        { role: 'toggleDevTools', label: '开发者工具' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { role: 'togglefullscreen', label: '进入全屏幕' },
      ],
    },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'zoom', label: '缩放' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function registerCustomProtocol(): void {
  const webDist = resolveWebDistDir();

  protocol.handle(APP_SCHEME, async (req) => {
    const u = new URL(req.url);

    // 1) Same-origin streaming proxy (`nopear-app://app/__proxy/<base64url-origin>/api/...`)
    // Streams SSE (`/api/events`, `/api/w/:id/watch`) directly through Chromium's C++ network stack with zero CORS preflight!
    if (u.pathname.startsWith('/__proxy/')) {
      const rest = u.pathname.slice('/__proxy/'.length);
      const slash = rest.indexOf('/');
      const encodedOrigin = slash >= 0 ? rest.slice(0, slash) : rest;
      const targetPath = slash >= 0 ? rest.slice(slash) : '/';
      let targetOrigin: string;
      try {
        targetOrigin = Buffer.from(encodedOrigin, 'base64url').toString('utf8');
      } catch {
        return new Response('Invalid proxy origin', { status: 400 });
      }
      const targetUrl = `${targetOrigin}${targetPath}${u.search}`;
      const fwdHeaders = new Headers();
      req.headers.forEach((v, k) => {
        const lk = k.toLowerCase();
        if (lk === 'host' || lk === 'origin' || lk === 'referer') return;
        fwdHeaders.set(k, v);
      });

      const hasBody = req.method !== 'GET' && req.method !== 'HEAD' && req.body !== null;
      return net.fetch(targetUrl, {
        method: req.method,
        headers: fwdHeaders,
        ...(hasBody ? { body: req.body, duplex: 'half' } : {}),
        signal: req.signal,
      } as RequestInit);
    }

    // 2) Local static files from `web/dist` (with SPA `index.html` fallback)
    const cleanRel = normalize(decodeURIComponent(u.pathname)).replace(/^(\.\.(\/|\\|$))+/, '');
    let candidate = join(webDist, cleanRel);
    if (!existsSync(candidate) || statSync(candidate).isDirectory()) {
      candidate = join(webDist, 'index.html');
    }
    const ext = extname(candidate).toLowerCase();
    const mime = MIME_BY_EXT[ext] ?? 'application/octet-stream';
    const bytes = readFileSync(candidate);
    return new Response(bytes, {
      status: 200,
      headers: {
        'content-type': mime,
        'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable',
      },
    });
  });
}

function createMainWindow(): void {
  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 880,
    minHeight: 560,
    title: 'NoPear',
    titleBarStyle: 'hidden',
    trafficLightPosition: { x: 12, y: 9 },
    backgroundColor: '#262624',
    show: false,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      webviewTag: true,
    },
  });

  // Security: strip any preload / Node access from embedded `<webview>` guest pages!
  win.webContents.on('will-attach-webview', (_event, webPreferences) => {
    delete webPreferences.preload;
    webPreferences.nodeIntegration = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
  });

  mainWindow = win;

  win.once('ready-to-show', () => {
    win.show();
    if (pendingDeepLinks.length > 0) {
      const queued = pendingDeepLinks.splice(0);
      for (const raw of queued) dispatchDeepLink(raw);
    }
  });

  // External links in Markdown open in the user's default browser
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  // Resident Menu Bar behavior: hide window on red close button instead of killing SSE streams & local worker
  win.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault();
      win.hide();
    }
  });

  void win.loadURL(`${APP_ORIGIN}/`);
}

// ---------------- IPC Handlers ----------------

ipcMain.on('nopear:bootstrap-seed', (event) => {
  event.returnValue = {
    ...seed,
    localWorker: localWorker.snapshot(),
  };
});

ipcMain.handle('nopear:open-external', async (_ev, url: string) => {
  if (typeof url === 'string' && (/^https?:\/\//i.test(url) || url.startsWith('mailto:'))) {
    await shell.openExternal(url);
  }
});

ipcMain.on('nopear:window-zoom', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMaximized()) mainWindow.unmaximize();
  else mainWindow.maximize();
});

ipcMain.on('nopear:tray-snapshot', (_ev, snap: TrayStatusPayload) => {
  latestTraySnap = snap;
  rebuildTrayAndDock();
});

ipcMain.on(
  'nopear:notify',
  (_ev, payload: { title: string; body: string; workerId?: string; sessionId?: string }) => {
    if (!Notification.isSupported()) return;
    const n = new Notification({
      title: payload.title,
      body: payload.body,
    });
    n.on('click', () => {
      showMainWindow();
      if (payload.workerId && payload.sessionId) {
        sendCommand({
          type: 'open-session',
          workerId: payload.workerId,
          sessionId: payload.sessionId,
        });
      }
    });
    n.show();
  },
);

ipcMain.handle('nopear:worker:state', () => localWorker.snapshot());
ipcMain.handle('nopear:worker:ensure', (_ev, saasUrl: string, installCode?: string) => {
  if (saasUrl) activeSaasUrl = saasUrl.replace(/\/+$/, '');
  return localWorker.ensureStartedIfEnabled(activeSaasUrl, installCode);
});
ipcMain.handle('nopear:worker:start', (_ev, saasUrl: string, installCode?: string) => {
  if (saasUrl) activeSaasUrl = saasUrl.replace(/\/+$/, '');
  return localWorker.start(activeSaasUrl, installCode);
});
ipcMain.handle('nopear:worker:stop', () => localWorker.stop());
ipcMain.handle('nopear:worker:restart', (_ev, saasUrl: string) => {
  if (saasUrl) activeSaasUrl = saasUrl.replace(/\/+$/, '');
  return localWorker.restart(activeSaasUrl);
});
ipcMain.handle('nopear:worker:takeover', (_ev, saasUrl: string) => {
  if (saasUrl) activeSaasUrl = saasUrl.replace(/\/+$/, '');
  return localWorker.takeoverFromLaunchd(activeSaasUrl);
});
ipcMain.handle('nopear:worker:set-autostart', (_ev, enabled: boolean, saasUrl?: string) =>
  localWorker.setAutoStart(Boolean(enabled), saasUrl || activeSaasUrl),
);
ipcMain.handle('nopear:worker:set-preventsleep', (_ev, enabled: boolean) =>
  localWorker.setPreventSleep(Boolean(enabled)),
);

ipcMain.handle('nopear:browser:screenshot', (_ev, webContentsId?: number) =>
  browserBridge.captureActiveWebviewPng(typeof webContentsId === 'number' ? webContentsId : undefined),
);
ipcMain.handle('nopear:browser:logs', (_ev, webContentsId?: number) =>
  browserBridge.getLogsForWebview(typeof webContentsId === 'number' ? webContentsId : undefined),
);
ipcMain.handle('nopear:browser:act', (_ev, action: BrowserBridgeAction) =>
  browserBridge.act(action),
);

ipcMain.handle('nopear:sim:list', () => simulatorBridge.listDevices());
ipcMain.handle('nopear:sim:boot', (_ev, udid: string) => simulatorBridge.bootDevice(udid));
ipcMain.handle('nopear:sim:shutdown', (_ev, udid: string) => simulatorBridge.shutdownDevice(udid));
ipcMain.handle('nopear:sim:frame', (_ev, udid?: string) =>
  simulatorBridge.captureFrame(typeof udid === 'string' && udid ? udid : undefined),
);
ipcMain.handle('nopear:sim:open-url', (_ev, udid: string | undefined, url: string) =>
  simulatorBridge.openUrl(typeof udid === 'string' && udid ? udid : undefined, url),
);
ipcMain.handle('nopear:sim:appearance', (_ev, udid: string | undefined, appearance: 'light' | 'dark') =>
  simulatorBridge.setAppearance(
    typeof udid === 'string' && udid ? udid : undefined,
    appearance === 'dark' ? 'dark' : 'light',
  ),
);
ipcMain.handle('nopear:sim:reveal', (_ev, udid?: string) =>
  simulatorBridge.revealNativeApp(typeof udid === 'string' && udid ? udid : undefined),
);

ipcMain.handle('nopear:asr:status', () => localAsr.getStatus());
ipcMain.handle('nopear:asr:prepare', () => localAsr.prepare());
ipcMain.handle('nopear:asr:clear', () => localAsr.clear());
ipcMain.handle('nopear:asr:request-mic', async () => {
  if (process.platform !== 'darwin') return true;
  const status = systemPreferences.getMediaAccessStatus('microphone');
  if (status === 'granted') return true;
  if (status === 'not-determined') {
    return systemPreferences.askForMediaAccess('microphone');
  }
  return false;
});
ipcMain.handle('nopear:asr:transcribe', (_ev, wavBase64: string, language?: string) =>
  localAsr.transcribe(wavBase64, language),
);

localAsr.onStatusChange((status) => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('nopear:asr:changed', status);
  }
});

localWorker.onChange((state) => {
  rebuildTrayAndDock();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('nopear:worker:changed', state);
  }
});

// ---------------- App Lifecycle & URL Scheme ----------------

app.setName('NoPear');

app.on('open-url', (event, url) => {
  event.preventDefault();
  dispatchDeepLink(url);
});

app.on('web-contents-created', (_ev, contents) => {
  if (contents.getType() === 'webview') {
    browserBridge.registerWebview(contents);
    // Allow OAuth/Target=_blank links inside embedded browser to navigate in-place rather than spawning loose windows
    contents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) {
        void contents.loadURL(url);
      }
      return { action: 'deny' };
    });
  }
});

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_ev, argv) => {
    showMainWindow();
    const deep = argv.find((a) => a.startsWith('nopear://'));
    if (deep) dispatchDeepLink(deep);
  });

  void app.whenReady().then(() => {
    app.setAsDefaultProtocolClient('nopear');
    registerCustomProtocol();

    // Allow microphone audio capture & clipboard access for NoPear's own privileged renderer origin
    session.defaultSession.setPermissionCheckHandler((_wc, permission, requestingOrigin) => {
      if (requestingOrigin.startsWith(APP_ORIGIN)) {
        if (
          permission === 'media' ||
          permission === 'clipboard-read' ||
          permission === 'clipboard-sanitized-write' ||
          permission === 'notifications'
        ) {
          return true;
        }
      }
      return false;
    });
    session.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
      const origin = details.requestingUrl || wc.getURL() || '';
      if (origin.startsWith(APP_ORIGIN)) {
        if (
          permission === 'media' ||
          permission === 'clipboard-read' ||
          permission === 'clipboard-sanitized-write' ||
          permission === 'notifications' ||
          permission === 'fullscreen'
        ) {
          callback(true);
          return;
        }
      }
      if (permission === 'fullscreen' || permission === 'clipboard-sanitized-write') {
        callback(true);
        return;
      }
      callback(false);
    });

    installAppMenu();
    void browserBridge.start();

    tray = new Tray(createTrayTemplateImage());
    tray.setToolTip('NoPear');
    rebuildTrayAndDock();

    createMainWindow();

    app.on('activate', () => {
      showMainWindow();
    });
  });
}

app.on('before-quit', () => {
  isQuitting = true;
  setSleepBlocker(false);
  browserBridge.stop();
  localWorker.shutdownOnAppQuit();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
