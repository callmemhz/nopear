import { execFile } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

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

function formatRuntimeName(runtimeKey: string): string {
  // e.g. "com.apple.CoreSimulator.SimRuntime.iOS-26-4" -> "iOS 26.4"
  const m = /SimRuntime\.([A-Za-z]+)-(\d+(?:-\d+)*)$/.exec(runtimeKey);
  if (!m) return runtimeKey;
  return `${m[1]} ${m[2]!.replace(/-/g, '.')}`;
}

export class DesktopSimulatorBridge {
  private inflightFrame: Promise<SimulatorFrameSnapshot | null> | null = null;
  private lastTargetUdid: string | null = null;

  async listDevices(): Promise<SimulatorDeviceInfo[]> {
    if (process.platform !== 'darwin') return [];
    try {
      const { stdout } = await execFileAsync('xcrun', ['simctl', 'list', 'devices', 'available', '-j'], {
        timeout: 8_000,
        maxBuffer: 8 * 1024 * 1024,
      });
      const parsed = JSON.parse(stdout) as {
        devices?: Record<
          string,
          Array<{
            udid?: string;
            name?: string;
            state?: string;
            isAvailable?: boolean;
          }>
        >;
      };
      const out: SimulatorDeviceInfo[] = [];
      for (const [rtKey, list] of Object.entries(parsed.devices ?? {})) {
        if (!/iOS|xrOS/i.test(rtKey)) continue;
        const runtime = formatRuntimeName(rtKey);
        for (const d of list ?? []) {
          if (!d.udid || !d.name || d.isAvailable === false) continue;
          out.push({
            udid: d.udid,
            name: d.name,
            runtime,
            state: d.state ?? 'Shutdown',
            isAvailable: true,
          });
        }
      }
      out.sort((a, b) => {
        const aBoot = a.state === 'Booted' ? 0 : 1;
        const bBoot = b.state === 'Booted' ? 0 : 1;
        if (aBoot !== bBoot) return aBoot - bBoot;
        const rtCmp = b.runtime.localeCompare(a.runtime, undefined, { numeric: true });
        if (rtCmp !== 0) return rtCmp;
        return a.name.localeCompare(b.name, undefined, { numeric: true });
      });
      return out;
    } catch {
      return [];
    }
  }

  async bootDevice(udid: string): Promise<void> {
    if (!udid) throw new Error('请选择要启动的模拟器设备');
    try {
      await execFileAsync('xcrun', ['simctl', 'boot', udid], { timeout: 25_000 });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/current state: Booted/i.test(msg)) {
        throw err;
      }
    }
  }

  async shutdownDevice(udid: string): Promise<void> {
    if (!udid) return;
    try {
      await execFileAsync('xcrun', ['simctl', 'shutdown', udid], { timeout: 15_000 });
    } catch {
      // Ignore already shut down
    }
  }

  async setAppearance(udid: string | undefined, appearance: 'light' | 'dark'): Promise<void> {
    const target = udid || 'booted';
    await execFileAsync('xcrun', ['simctl', 'ui', target, 'appearance', appearance], {
      timeout: 6_000,
    });
  }

  async openUrl(udid: string | undefined, url: string): Promise<void> {
    const trimmed = url.trim();
    if (!trimmed) return;
    const target = udid || 'booted';
    await execFileAsync('xcrun', ['simctl', 'openurl', target, trimmed], {
      timeout: 10_000,
    });
  }

  async revealNativeApp(udid?: string): Promise<void> {
    const args = ['-a', 'Simulator'];
    if (udid) {
      args.push('--args', '-CurrentDeviceUDID', udid);
    }
    await execFileAsync('open', args, { timeout: 6_000 });
  }

  async captureFrame(udid?: string): Promise<SimulatorFrameSnapshot | null> {
    if (process.platform !== 'darwin') return null;
    const reqTarget = udid || 'booted';
    if (this.inflightFrame && this.lastTargetUdid === reqTarget) {
      return this.inflightFrame;
    }
    this.lastTargetUdid = reqTarget;
    this.inflightFrame = this.captureFrameOnce(udid).finally(() => {
      this.inflightFrame = null;
    });
    return this.inflightFrame;
  }

  private async captureFrameOnce(udid?: string): Promise<SimulatorFrameSnapshot | null> {
    const devices = await this.listDevices();
    const chosen = udid
      ? devices.find((d) => d.udid === udid && d.state === 'Booted')
      : devices.find((d) => d.state === 'Booted');
    if (!chosen) return null;

    const tmpFile = join(
      tmpdir(),
      `nopear-sim-${chosen.udid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.jpg`,
    );
    try {
      await execFileAsync(
        'xcrun',
        ['simctl', 'io', chosen.udid, 'screenshot', '--type=jpeg', tmpFile],
        { timeout: 6_000 },
      );
      const bytes = await readFile(tmpFile);
      return {
        dataUrl: `data:image/jpeg;base64,${bytes.toString('base64')}`,
        udid: chosen.udid,
        deviceName: `${chosen.name} (${chosen.runtime})`,
        ts: new Date().toISOString(),
      };
    } catch {
      return null;
    } finally {
      await rm(tmpFile, { force: true }).catch(() => {});
    }
  }
}
