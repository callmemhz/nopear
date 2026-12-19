import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { readLocalWorkerDirectInfo } from './local-direct';

export type LocalWorkerStateKind =
  | 'stopped'
  | 'bootstrapping'
  | 'starting'
  | 'running'
  | 'externalRunning'
  | 'error';

export interface LocalWorkerSnapshot {
  status: LocalWorkerStateKind;
  shortLabel: string;
  pid: number | null;
  launchdLabel: string | null;
  localWorkerId: string | null;
  directReady: boolean;
  autoStartEnabled: boolean;
  preventSleepEnabled: boolean;
  recentLogs: string[];
  errorMessage: string | null;
}

interface SupervisorPrefs {
  autoStartEnabled: boolean;
  preventSleepEnabled: boolean;
}

const MAX_LOG_LINES = 220;

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

export function readAliveExternalPid(nopearHomeDir: string, excludingPid?: number | null): number | null {
  const pidPath = join(nopearHomeDir, 'worker.pid');
  if (!existsSync(pidPath)) return null;
  try {
    const raw = readFileSync(pidPath, 'utf8').trim();
    const pid = Number.parseInt(raw, 10);
    if (!Number.isFinite(pid) || pid === excludingPid) return null;
    return isPidAlive(pid) ? pid : null;
  } catch {
    return null;
  }
}

export function detectLoadedLaunchdLabel(): string | null {
  if (process.platform !== 'darwin') return null;
  try {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
    execFileSync('launchctl', ['print', `gui/${uid}/dev.nopear.worker`], { stdio: 'ignore' });
    return 'dev.nopear.worker';
  } catch {
    return null;
  }
}

function findNodeBinary(): string | null {
  const home = homedir();
  const candidates: string[] = [
    '/opt/homebrew/bin/node',
    '/usr/local/bin/node',
  ];
  const nvmDir = join(home, '.nvm', 'versions', 'node');
  if (existsSync(nvmDir)) {
    try {
      const versions = readdirSync(nvmDir).sort().reverse();
      for (const v of versions) {
        candidates.push(join(nvmDir, v, 'bin', 'node'));
      }
    } catch {
      // Ignore
    }
  }
  for (const dir of (process.env.PATH ?? '').split(':')) {
    if (dir) candidates.push(join(dir, 'node'));
  }

  for (const bin of candidates) {
    if (!existsSync(bin)) continue;
    try {
      const out = execFileSync(bin, ['-p', 'process.versions.node'], { encoding: 'utf8', timeout: 3000 }).trim();
      const [maj = 0, min = 0] = out.split('.').map(Number);
      if (maj > 22 || (maj === 22 && min >= 13)) return bin;
    } catch {
      continue;
    }
  }
  return null;
}

export class LocalWorkerSupervisor {
  private status: LocalWorkerStateKind = 'stopped';
  private stepText = '';
  private pid: number | null = null;
  private launchdLabel: string | null = null;
  private localWorkerId: string | null = null;
  private directReady = false;
  private errorMessage: string | null = null;
  private recentLogs: string[] = [];
  private prefs: SupervisorPrefs;

  private child: ChildProcess | null = null;
  private intentionalStop = false;
  private monitorTimer: ReturnType<typeof setInterval> | null = null;
  private currentSaasUrl = '';
  private readonly listeners = new Set<(snap: LocalWorkerSnapshot) => void>();

  private readonly nopearHomeDir: string;
  private readonly managedInstallDir: string;
  private readonly prefsFile: string;
  private readonly devRepoRoot: string | null;
  private readonly onPreventSleepChange?: (enabled: boolean) => void;

  constructor(opts?: {
    nopearHomeDir?: string;
    managedInstallDir?: string;
    prefsFile?: string;
    devRepoRoot?: string | null;
    defaultSaasUrl?: string;
    startMonitor?: boolean;
    onPreventSleepChange?: (enabled: boolean) => void;
  }) {
    const home = homedir();
    this.nopearHomeDir = opts?.nopearHomeDir ?? join(home, '.nopear');
    this.managedInstallDir = opts?.managedInstallDir ?? join(home, '.nopear-worker');
    this.prefsFile = opts?.prefsFile ?? join(this.nopearHomeDir, 'desktop-supervisor.json');
    this.devRepoRoot = opts?.devRepoRoot ?? null;
    this.currentSaasUrl = (opts?.defaultSaasUrl ?? '').trim().replace(/\/+$/, '');
    this.onPreventSleepChange = opts?.onPreventSleepChange;

    this.prefs = this.loadPrefs();
    this.refreshIdentityAndExternalState();
    this.loadLogTail();
    this.onPreventSleepChange?.(this.prefs.preventSleepEnabled);

    if (opts?.startMonitor !== false) {
      this.monitorTimer = setInterval(() => {
        this.periodicHealthCheck();
      }, 4000);
    }
  }

  getHomeDir(): string {
    return this.nopearHomeDir;
  }

  private loadPrefs(): SupervisorPrefs {
    if (existsSync(this.prefsFile)) {
      try {
        const raw = JSON.parse(readFileSync(this.prefsFile, 'utf8')) as Partial<SupervisorPrefs>;
        return {
          autoStartEnabled: raw.autoStartEnabled ?? true,
          preventSleepEnabled: raw.preventSleepEnabled ?? false,
        };
      } catch {
        // Fallback to defaults
      }
    }
    return { autoStartEnabled: true, preventSleepEnabled: false };
  }

  private savePrefs(): void {
    try {
      mkdirSync(dirname(this.prefsFile), { recursive: true, mode: 0o700 });
      writeFileSync(this.prefsFile, JSON.stringify(this.prefs, null, 2), { mode: 0o600 });
    } catch {
      // Ignore
    }
  }

  private loadLogTail(): void {
    const logPath = join(this.nopearHomeDir, 'worker.log');
    if (!existsSync(logPath)) return;
    try {
      const text = readFileSync(logPath, 'utf8');
      const lines = text.split('\n').filter(Boolean);
      this.recentLogs = lines.slice(-MAX_LOG_LINES);
    } catch {
      // Ignore
    }
  }

  onChange(cb: (snap: LocalWorkerSnapshot) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private emit(): void {
    const snap = this.snapshot();
    for (const cb of this.listeners) cb(snap);
  }

  snapshot(): LocalWorkerSnapshot {
    let shortLabel = '未启动';
    switch (this.status) {
      case 'stopped':
        shortLabel = '未启动';
        break;
      case 'bootstrapping':
        shortLabel = this.stepText || '正在准备运行环境…';
        break;
      case 'starting':
        shortLabel = '正在启动…';
        break;
      case 'running':
        shortLabel = `客户端托管运行中 (PID ${this.pid ?? '?'})`;
        break;
      case 'externalRunning':
        shortLabel = this.launchdLabel
          ? `外部服务运行中 (${this.launchdLabel} · PID ${this.pid ?? '?'})`
          : `独立常驻运行中 (PID ${this.pid ?? '?'})`;
        break;
      case 'error':
        shortLabel = `异常：${this.errorMessage ?? '启动失败'}`;
        break;
    }
    return {
      status: this.status,
      shortLabel,
      pid: this.pid,
      launchdLabel: this.launchdLabel,
      localWorkerId: this.localWorkerId,
      directReady: this.directReady,
      autoStartEnabled: this.prefs.autoStartEnabled,
      preventSleepEnabled: this.prefs.preventSleepEnabled,
      recentLogs: this.recentLogs.slice(-120),
      errorMessage: this.errorMessage,
    };
  }

  refreshIdentityAndExternalState(): void {
    const idFile = join(this.nopearHomeDir, 'identity.json');
    if (existsSync(idFile)) {
      try {
        const parsed = JSON.parse(readFileSync(idFile, 'utf8')) as { workerId?: unknown; saasUrl?: unknown };
        if (typeof parsed.workerId === 'string' && parsed.workerId) {
          this.localWorkerId = parsed.workerId;
        }
        if (!this.currentSaasUrl && typeof parsed.saasUrl === 'string' && parsed.saasUrl.trim()) {
          this.currentSaasUrl = parsed.saasUrl.trim().replace(/\/+$/, '');
        }
      } catch {
        // Ignore
      }
    }

    if (this.child && this.child.pid && isPidAlive(this.child.pid)) {
      this.status = 'running';
      this.pid = this.child.pid;
      this.launchdLabel = null;
      this.directReady = Boolean(
        this.localWorkerId && readLocalWorkerDirectInfo(this.nopearHomeDir)?.workerId === this.localWorkerId,
      );
      return;
    }

    const extPid = readAliveExternalPid(this.nopearHomeDir, this.child?.pid ?? null);
    if (extPid) {
      this.status = 'externalRunning';
      this.pid = extPid;
      this.launchdLabel = detectLoadedLaunchdLabel();
    } else if (this.status === 'externalRunning' || this.status === 'running') {
      this.status = 'stopped';
      this.pid = null;
      this.launchdLabel = null;
    }
    this.directReady = Boolean(
      this.status === 'externalRunning' &&
      this.localWorkerId &&
      readLocalWorkerDirectInfo(this.nopearHomeDir)?.workerId === this.localWorkerId,
    );
  }

  private periodicHealthCheck(): void {
    const prevStatus = this.status;
    const prevPid = this.pid;
    const prevDirect = this.directReady;
    this.refreshIdentityAndExternalState();
    this.loadLogTail();

    if (
      this.prefs.autoStartEnabled &&
      !this.intentionalStop &&
      this.status === 'stopped' &&
      this.currentSaasUrl
    ) {
      void this.start(this.currentSaasUrl);
      return;
    }

    if (prevStatus !== this.status || prevPid !== this.pid || prevDirect !== this.directReady) {
      this.emit();
    }
  }

  setAutoStart(enabled: boolean, saasUrl?: string): LocalWorkerSnapshot {
    this.prefs.autoStartEnabled = enabled;
    this.savePrefs();
    if (enabled && saasUrl && this.status === 'stopped') {
      void this.start(saasUrl);
    }
    this.emit();
    return this.snapshot();
  }

  setPreventSleep(enabled: boolean): LocalWorkerSnapshot {
    this.prefs.preventSleepEnabled = enabled;
    this.savePrefs();
    this.onPreventSleepChange?.(enabled);
    this.emit();
    return this.snapshot();
  }

  private resolveWorkerRoot(): string | null {
    const candidates = [
      this.devRepoRoot,
      this.managedInstallDir,
    ].filter((x): x is string => Boolean(x));

    for (const root of candidates) {
      if (existsSync(join(root, 'worker', 'src', 'main.ts')) && existsSync(join(root, 'node_modules'))) {
        return root;
      }
    }
    return null;
  }

  private async bootstrapWorkerIfNeeded(saasUrl: string, nodeBin: string): Promise<string> {
    const existing = this.resolveWorkerRoot();
    if (existing) return existing;

    this.status = 'bootstrapping';
    this.stepText = '正在下载并初始化本机 Worker…';
    this.emit();

    mkdirSync(this.managedInstallDir, { recursive: true });
    const tgzUrl = `${saasUrl.replace(/\/+$/, '')}/install/worker.tgz`;
    const npmBin = join(dirname(nodeBin), 'npm');

    execFileSync(
      '/bin/sh',
      ['-c', `curl -fsSL "${tgzUrl}" | tar -xzf - -C "${this.managedInstallDir}"`],
      { timeout: 120_000 },
    );

    this.stepText = '正在安装本机 Worker 依赖…';
    this.emit();

    execFileSync(
      npmBin,
      ['install', '-w', '@nopear/worker', '--include-workspace-root', '--no-audit', '--no-fund'],
      {
        cwd: this.managedInstallDir,
        env: { ...process.env, PATH: `${dirname(nodeBin)}:${process.env.PATH ?? '/usr/bin:/bin'}` },
        timeout: 180_000,
      },
    );

    return this.managedInstallDir;
  }

  async ensureStartedIfEnabled(saasUrl: string, installCode?: string): Promise<LocalWorkerSnapshot> {
    this.currentSaasUrl = saasUrl.replace(/\/+$/, '');
    this.refreshIdentityAndExternalState();
    if (this.status === 'running' || this.status === 'externalRunning') {
      this.emit();
      return this.snapshot();
    }
    if (!this.prefs.autoStartEnabled) {
      return this.snapshot();
    }
    return this.start(saasUrl, installCode);
  }

  async start(saasUrl: string, installCode?: string): Promise<LocalWorkerSnapshot> {
    const cleanUrl = saasUrl.trim().replace(/\/+$/, '');
    if (!cleanUrl) return this.snapshot();
    this.currentSaasUrl = cleanUrl;
    this.intentionalStop = false;
    this.errorMessage = null;

    this.refreshIdentityAndExternalState();
    if (this.status === 'running' || this.status === 'externalRunning' || this.status === 'starting' || this.status === 'bootstrapping') {
      this.emit();
      return this.snapshot();
    }

    const nodeBin = findNodeBinary();
    if (!nodeBin) {
      this.status = 'error';
      this.errorMessage = '未找到 Node.js >= 22.13（请安装 Node 22+）';
      this.emit();
      return this.snapshot();
    }

    let workerRoot: string;
    try {
      workerRoot = await this.bootstrapWorkerIfNeeded(cleanUrl, nodeBin);
    } catch (err) {
      this.status = 'error';
      this.errorMessage = err instanceof Error ? err.message : String(err);
      this.emit();
      return this.snapshot();
    }

    this.status = 'starting';
    this.emit();

    mkdirSync(this.nopearHomeDir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(this.nopearHomeDir, 0o700);
    } catch {
      // Ignore
    }

    const logFile = join(this.nopearHomeDir, 'worker.log');
    const logFd = openSync(logFile, 'a', 0o600);

    const home = homedir();
    const extraPath = [
      dirname(nodeBin),
      join(home, '.local', 'bin'),
      join(home, '.npm-global', 'bin'),
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
      '/usr/sbin',
      '/sbin',
      process.env.PATH ?? '',
    ]
      .filter(Boolean)
      .join(':');

    const tsxLoader = resolve(workerRoot, 'node_modules', 'tsx', 'dist', 'loader.mjs');
    const args = existsSync(tsxLoader)
      ? ['--env-file-if-exists=.env', '--import', tsxLoader, 'src/main.ts']
      : ['--env-file-if-exists=.env', '--import', 'tsx', 'src/main.ts'];

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      PATH: extraPath,
      NOPEAR_SAAS_URL: cleanUrl,
      NOPEAR_HOME: this.nopearHomeDir,
    };
    if (installCode) {
      env.NOPEAR_INSTALL_CODE = installCode;
    }

    try {
      const child = spawn(nodeBin, args, {
        cwd: join(workerRoot, 'worker'),
        env,
        detached: true,
        stdio: ['ignore', logFd, logFd],
      });
      child.unref();
      closeSync(logFd);

      this.child = child;
      this.pid = child.pid ?? null;
      this.status = 'running';
      this.emit();

      child.on('exit', (code, sig) => {
        if (this.child === child) {
          this.child = null;
          this.pid = null;
          this.loadLogTail();
          if (this.intentionalStop) {
            this.status = 'stopped';
          } else if (code === 78) {
            this.status = 'error';
            this.errorMessage = '机器认领被拒绝，请在机器页重新认领';
          } else {
            this.status = 'stopped';
            if (this.prefs.autoStartEnabled && this.currentSaasUrl) {
              setTimeout(() => {
                if (!this.intentionalStop && this.status === 'stopped') {
                  void this.start(this.currentSaasUrl);
                }
              }, 2500);
            }
          }
          this.refreshIdentityAndExternalState();
          this.emit();
        }
        void sig;
      });
    } catch (err) {
      try {
        closeSync(logFd);
      } catch {
        // Ignore
      }
      this.status = 'error';
      this.errorMessage = err instanceof Error ? err.message : String(err);
      this.emit();
    }

    setTimeout(() => {
      this.refreshIdentityAndExternalState();
      this.loadLogTail();
      this.emit();
    }, 1500);

    return this.snapshot();
  }

  stop(): LocalWorkerSnapshot {
    this.intentionalStop = true;
    const pidToStop = this.child?.pid ?? readAliveExternalPid(this.nopearHomeDir, null);
    if (pidToStop) {
      try {
        process.kill(pidToStop, 'SIGTERM');
      } catch {
        // Ignore
      }
    }
    this.child = null;
    this.pid = null;
    this.status = 'stopped';
    this.refreshIdentityAndExternalState();
    this.emit();
    return this.snapshot();
  }

  async restart(saasUrl: string): Promise<LocalWorkerSnapshot> {
    const prevChildPid = this.child?.pid ?? readAliveExternalPid(this.nopearHomeDir, null);
    this.intentionalStop = true;
    if (prevChildPid) {
      try {
        process.kill(prevChildPid, 'SIGTERM');
      } catch {
        // Ignore
      }
    }
    this.child = null;
    this.pid = null;
    this.status = 'stopped';
    this.directReady = false;
    this.emit();

    await new Promise((r) => setTimeout(r, 700));
    return this.start(saasUrl);
  }

  async takeoverFromLaunchd(saasUrl: string): Promise<LocalWorkerSnapshot> {
    if (process.platform === 'darwin') {
      try {
        const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
        execFileSync('launchctl', ['bootout', `gui/${uid}/dev.nopear.worker`], { stdio: 'ignore' });
      } catch {
        // Ignore
      }
    }
    const extPid = readAliveExternalPid(this.nopearHomeDir, null);
    if (extPid) {
      try {
        process.kill(extPid, 'SIGTERM');
      } catch {
        // Ignore
      }
    }
    await new Promise((r) => setTimeout(r, 700));
    return this.start(saasUrl);
  }

  /**
   * Called when the Electron UI quits or restarts for a client update:
   * detaches the supervisor timer WITHOUT killing the local worker daemon so running local Agent sessions
   * continue uninterrupted across UI restarts/updates! (Explicit "停止本机 Worker" still calls `stop()`.)
   */
  shutdownOnAppQuit(): void {
    if (this.monitorTimer) {
      clearInterval(this.monitorTimer);
      this.monitorTimer = null;
    }
    if (this.child) {
      this.child.unref();
      this.child = null;
    }
  }
}
