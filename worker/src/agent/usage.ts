import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { QuotaItem, RuntimeQuota, WorkerUsageResult } from '@nopear/protocol';
import { resolveCliBin } from './acp/flavors';

const execFileAsync = promisify(execFile);

const CACHE_TTL_MS = 120_000;
const AGY_TIMEOUT_MS = 15_000;
const CLAUDE_TIMEOUT_MS = 16_000;

const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

export function stripAnsi(raw: string): string {
  return raw.replace(ANSI_RE, '').replace(/\r/g, '\n');
}

function normalizeWindowLabel(raw: string): string {
  const lower = raw.toLowerCase();
  if (lower.includes('five hour') || lower.includes('5 hour') || lower.includes('current session')) return '5 小时额度';
  if (lower.includes('weekly') || lower.includes('current week')) {
    if (lower.includes('sonnet')) return '周额度（Sonnet）';
    if (lower.includes('opus')) return '周额度（Opus）';
    return '周额度';
  }
  if (lower.includes('extra')) return '额外额度';
  return raw.trim();
}

/**
 * Parse `agy usage` output, e.g.:
 *   Quota:
 *   Gemini Models          Weekly Limit Remaining     95%   2026-12-13 14:59 JST
 *   Gemini Models          Five Hour Limit Remaining  94%   2026-12-07 05:59 JST
 *   Claude and GPT models  Weekly Limit Remaining     50%   2026-12-12 22:07 JST
 *   Claude and GPT models  Five Hour Limit Remaining  100%  1970-01-01 09:00 JST
 */
export function parseAgyUsage(raw: string): QuotaItem[] {
  const clean = stripAnsi(raw);
  const items: QuotaItem[] = [];
  for (const line of clean.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('Quota:') || trimmed.includes('Fetching usage')) continue;
    const m = trimmed.match(/^(.+?)\s{2,}(.+?)\s+(\d{1,3})%(?:\s+(.+))?$/);
    if (!m) continue;
    const group = m[1]!.trim();
    const label = normalizeWindowLabel(m[2]!.trim());
    const remainingPct = Math.max(0, Math.min(100, Number(m[3])));
    const resetRaw = m[4]?.trim();
    const resetsAt = resetRaw && !resetRaw.startsWith('1970-01-01') ? resetRaw : undefined;
    items.push({ group, label, remainingPct, ...(resetsAt ? { resetsAt } : {}) });
  }
  return items;
}

/**
 * Parse Claude Code TUI `/usage` screen output.
 * Supports both subscription plan limits (percentage used/left + Resets ...)
 * and API Usage Billing fallback when the account uses an API key.
 */
export function parseClaudeUsage(raw: string): {
  billingMode: 'subscription' | 'api';
  items: QuotaItem[];
  note?: string;
} {
  const clean = stripAnsi(raw);
  const lines = clean.split('\n').map((l) => l.trim()).filter(Boolean);
  const items: QuotaItem[] = [];

  const SECTION_RE = /^(Current\s+session|Current\s+week(?:\s*\([^)]+\))?|Extra\s+usage)/i;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const sec = line.match(SECTION_RE);
    if (!sec) continue;
    const heading = sec[1]!.trim();
    const blockLines = [line];
    for (let j = i + 1; j < Math.min(lines.length, i + 4); j++) {
      if (SECTION_RE.test(lines[j]!)) break;
      blockLines.push(lines[j]!);
    }
    const windowBlock = blockLines.join('\n');
    const pctMatch = windowBlock.match(/(\d{1,3})%\s*(used|left|remaining)/i);
    if (!pctMatch) continue;
    const val = Math.max(0, Math.min(100, Number(pctMatch[1])));
    const mode = pctMatch[2]!.toLowerCase();
    const remainingPct = mode === 'used' ? Math.max(0, 100 - val) : val;
    const resetMatch = windowBlock.match(/Resets?\s+([^\n·|]+)/i);
    const resetsAt = resetMatch?.[1]?.trim();
    const group = heading.toLowerCase().includes('extra') ? 'Extra' : 'Claude';
    items.push({
      group,
      label: normalizeWindowLabel(heading),
      remainingPct,
      ...(resetsAt ? { resetsAt } : {}),
    });
  }

  if (items.length > 0) {
    return { billingMode: 'subscription', items };
  }

  const joined = lines.join('\n');
  if (/API\s*Usage\s*Billing/i.test(joined) || /Estimated\s*cost:/i.test(joined)) {
    return {
      billingMode: 'api',
      items: [],
      note: '当前为 API 计费模式，无订阅周期配额限制',
    };
  }

  return {
    billingMode: 'subscription',
    items: [],
    note: '未能从 /usage 输出中解析到配额信息',
  };
}

async function probeAgyUsage(): Promise<RuntimeQuota> {
  const checkedAt = new Date().toISOString();
  const bin = resolveCliBin('agy');
  if (!bin) {
    return { runtime: 'agy', name: 'Antigravity', status: 'unavailable', items: [], note: '未安装 agy CLI', checkedAt };
  }
  try {
    const { stdout, stderr } = await execFileAsync(bin, ['usage'], {
      timeout: AGY_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    });
    const items = parseAgyUsage(`${stdout}\n${stderr}`);
    if (items.length === 0) {
      return { runtime: 'agy', name: 'Antigravity', status: 'error', items: [], note: '未解析到额度数据', checkedAt };
    }
    return { runtime: 'agy', name: 'Antigravity', status: 'ok', billingMode: 'subscription', items, checkedAt };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { runtime: 'agy', name: 'Antigravity', status: 'error', items: [], note: msg.slice(0, 160), checkedAt };
  }
}

const CLAUDE_PTY_SCRIPT = `
import os, pty, select, time, subprocess, sys, fcntl, termios, struct

bin_path = sys.argv[1]
cwd = sys.argv[2]
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))
env = {k: v for k, v in os.environ.items() if not k.startswith("ANTHROPIC_")}
env["TERM"] = "xterm-256color"
env["DISABLE_TELEMETRY"] = "1"
env["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"] = "1"
p = subprocess.Popen([bin_path], stdin=slave, stdout=slave, stderr=slave, env=env, cwd=cwd, close_fds=True)
os.close(slave)

buf = bytearray()
def read_for(sec):
    end = time.time() + sec
    while time.time() < end:
        r, _, _ = select.select([master], [], [], 0.1)
        if r:
            try:
                chunk = os.read(master, 8192)
                if not chunk:
                    break
                buf.extend(chunk)
            except OSError:
                break

read_for(3.0)
low = buf.decode("utf-8", errors="ignore").lower()
if "trust this folder" in low or "trustthisfolder" in low:
    os.write(master, b"\\x1b[B\\r")
    read_for(2.0)

os.write(master, b"/usage")
read_for(0.5)
os.write(master, b"\\r")
read_for(0.5)
os.write(master, b"\\r")
read_for(3.8)
p.terminate()
try:
    p.wait(timeout=2)
except Exception:
    p.kill()
os.close(master)
sys.stdout.write(buf.decode("utf-8", errors="ignore"))
`;

async function probeClaudeUsage(cwd: string): Promise<RuntimeQuota> {
  const checkedAt = new Date().toISOString();
  const bin = resolveCliBin('claude');
  if (!bin) {
    return { runtime: 'claude', name: 'Claude Code', status: 'unavailable', items: [], note: '未安装 claude CLI', checkedAt };
  }
  const py = resolveCliBin('python3');
  if (!py) {
    return { runtime: 'claude', name: 'Claude Code', status: 'unavailable', items: [], note: '需要 python3 驱动 TUI /usage', checkedAt };
  }
  try {
    const { stdout, stderr } = await execFileAsync(py, ['-c', CLAUDE_PTY_SCRIPT, bin, cwd], {
      timeout: CLAUDE_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
    });
    const parsed = parseClaudeUsage(`${stdout}\n${stderr}`);
    return {
      runtime: 'claude',
      name: 'Claude Code',
      status: parsed.items.length > 0 || parsed.billingMode === 'api' ? 'ok' : 'error',
      billingMode: parsed.billingMode,
      items: parsed.items,
      ...(parsed.note ? { note: parsed.note } : {}),
      checkedAt,
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { runtime: 'claude', name: 'Claude Code', status: 'error', items: [], note: msg.slice(0, 160), checkedAt };
  }
}

let cached: { at: number; value: WorkerUsageResult } | null = null;
let inflight: Promise<WorkerUsageResult> | null = null;

export async function getWorkerUsage(cwd: string, refresh = false): Promise<WorkerUsageResult> {
  if (!refresh && cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return cached.value;
  }
  if (inflight) return inflight;
  inflight = (async () => {
    const [agy, claude] = await Promise.all([probeAgyUsage(), probeClaudeUsage(cwd)]);
    const value: WorkerUsageResult = {
      runtimes: [agy, claude],
      checkedAt: new Date().toISOString(),
    };
    cached = { at: Date.now(), value };
    return value;
  })().finally(() => {
    inflight = null;
  });
  return inflight;
}
