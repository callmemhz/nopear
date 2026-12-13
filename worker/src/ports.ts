// Discover listening TCP ports on the worker machine (Linux `ss`, macOS `lsof`).
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ListeningPort } from '@nopear/protocol';

const execFileAsync = promisify(execFile);

/** Well-known infra/system ports filtered out of the dev-preview suggestion list (still reachable by manual port input). */
const IGNORED_PORTS = new Set([22, 53, 111, 631, 5353]);

/** Parse `ss -tlnpH` output into deduplicated listening ports sorted ascending. */
export function parseSsOutput(stdout: string): ListeningPort[] {
  const map = new Map<number, string | undefined>();
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const cols = line.split(/\s+/);
    // Format: State Recv-Q Send-Q Local-Address:Port Peer-Address:Port [Process]
    const localAddr = cols[3];
    if (!localAddr) continue;
    const m = /:(\d+)$/.exec(localAddr);
    if (!m) continue;
    const port = Number(m[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535 || IGNORED_PORTS.has(port)) continue;
    const procMatch = /users:\(\("([^"]+)"/.exec(line);
    const proc = procMatch?.[1];
    if (!map.has(port) || (!map.get(port) && proc)) map.set(port, proc);
  }
  return [...map.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([port, proc]) => (proc ? { port, process: proc } : { port }));
}

/** Parse `lsof -nP -iTCP -sTCP:LISTEN` output into deduplicated listening ports sorted ascending. */
export function parseLsofOutput(stdout: string): ListeningPort[] {
  const map = new Map<number, string | undefined>();
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('COMMAND ')) continue;
    const cols = line.split(/\s+/);
    const cmd = cols[0];
    // Find the column containing `:<port>` right before `(LISTEN)` or at the end.
    const portMatch = /:(\d+)(?:\s+\(LISTEN\))?$/.exec(line);
    if (!portMatch) continue;
    const port = Number(portMatch[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535 || IGNORED_PORTS.has(port)) continue;
    if (!map.has(port) || (!map.get(port) && cmd)) map.set(port, cmd);
  }
  return [...map.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([port, proc]) => (proc ? { port, process: proc } : { port }));
}

export async function listListeningPorts(): Promise<ListeningPort[]> {
  try {
    if (process.platform === 'linux') {
      const { stdout } = await execFileAsync('ss', ['-tlnpH'], { timeout: 2000, maxBuffer: 512 * 1024 });
      return parseSsOutput(stdout);
    }
    if (process.platform === 'darwin') {
      const { stdout } = await execFileAsync('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], { timeout: 2000, maxBuffer: 512 * 1024 });
      return parseLsofOutput(stdout);
    }
  } catch {
    // Best-effort discovery only; never fail the worker.
  }
  return [];
}
