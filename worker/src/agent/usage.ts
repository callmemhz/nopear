import { execFile, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import type { QuotaItem, RuntimeQuota, WorkerUsageResult } from '@nopear/protocol';
import type { WorkerConfig } from '../config';
import { hasClaudeFirstPartyOAuth, resolveCliBin } from './acp/flavors';

const execFileAsync = promisify(execFile);

const CACHE_TTL_MS = 120_000;
const AGY_TIMEOUT_MS = 15_000;
const CLAUDE_TIMEOUT_MS = 18_000;
const CODEX_TIMEOUT_MS = 10_000;

const ANSI_CURSOR_FWD_RE = /\x1b\[(\d*)C/g;
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

export function stripAnsi(raw: string): string {
  return raw
    .replace(ANSI_CURSOR_FWD_RE, (_m, n: string) => ' '.repeat(Math.min(16, Math.max(1, n ? Number(n) : 1))))
    .replace(ANSI_RE, '')
    .replace(/\r/g, '\n');
}

function formatEpochSeconds(sec: number | undefined | null): string | undefined {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec <= 86400) return undefined;
  return formatIsoOrRawTimestamp(new Date(sec * 1000).toISOString());
}

function formatIsoOrRawTimestamp(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed.startsWith('1970-01-01')) return undefined;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(trimmed)) {
    const d = new Date(trimmed);
    if (!Number.isNaN(d.getTime())) {
      const pad = (n: number) => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }
  }
  return trimmed;
}

function normalizeWindowLabel(raw: string): string {
  const lower = raw.toLowerCase();
  if (lower.includes('five hour') || lower.includes('5 hour') || lower.includes('current session')) {
    return '5 小时额度';
  }
  if (lower.includes('weekly') || lower.includes('current week')) {
    const paren = raw.match(/\(([^)]+)\)/)?.[1]?.trim();
    if (paren) {
      const pLow = paren.toLowerCase();
      if (pLow.includes('all model')) return '周额度';
      if (pLow.includes('sonnet')) return '周额度（Sonnet）';
      if (pLow.includes('opus')) return '周额度（Opus）';
      if (pLow.includes('fable')) return '周额度（Fable）';
      const cleaned = paren.replace(/\s+only$/i, '').trim();
      if (cleaned) return `周额度（${cleaned}）`;
    }
    if (lower.includes('sonnet')) return '周额度（Sonnet）';
    if (lower.includes('opus')) return '周额度（Opus）';
    if (lower.includes('fable')) return '周额度（Fable）';
    return '周额度';
  }
  if (lower.includes('extra')) return '额外额度';
  return raw.trim();
}

/**
 * Parse `agy usage` output.
 * Supports both TTY space-aligned columns and non-TTY `\t` tab-separated output:
 *   Gemini Models\tWeekly Limit Remaining\t79%\t2026-12-20T05:59:07Z
 *   Gemini Models          Weekly Limit Remaining     95%   2026-12-13 14:59 JST
 */
export function parseAgyUsage(raw: string): QuotaItem[] {
  const clean = stripAnsi(raw);
  const items: QuotaItem[] = [];
  for (const line of clean.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('Quota:') || trimmed.includes('Fetching usage')) continue;
    const m = trimmed.match(/^(.+?)(?:\t+|\s{2,})(.+?)(?:\t+|\s+)(\d{1,3})%(?:(?:\t+|\s+)(.+))?$/);
    if (!m) continue;
    const group = m[1]!.trim();
    const label = normalizeWindowLabel(m[2]!.trim());
    const remainingPct = Math.max(0, Math.min(100, Number(m[3])));
    const resetsAt = formatIsoOrRawTimestamp(m[4]);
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
  const byKey = new Map<string, QuotaItem>();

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
    const label = normalizeWindowLabel(heading);
    byKey.set(`${group}::${label}`, {
      group,
      label,
      remainingPct,
      ...(resetsAt ? { resetsAt } : {}),
    });
  }

  const items = [...byKey.values()];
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

export interface CodexRateLimitWindow {
  usedPercent?: number | null;
  windowDurationMins?: number | null;
  resetsAt?: number | null;
}

export interface CodexRateLimitBucket {
  limitId?: string | null;
  limitName?: string | null;
  planType?: string | null;
  primary?: CodexRateLimitWindow | null;
  secondary?: CodexRateLimitWindow | null;
  credits?: {
    hasCredits?: boolean;
    unlimited?: boolean;
    balance?: string | null;
  } | null;
}

function codexWindowLabel(mins: number | null | undefined, fallback: string): string {
  if (!mins || mins <= 0) return fallback;
  if (mins >= 9000 && mins <= 11500) return '周额度';
  if (mins >= 240 && mins <= 360) return '5 小时额度';
  if (mins >= 1380 && mins <= 1500) return '日额度';
  if (mins >= 60) return `${Math.round(mins / 60)} 小时额度`;
  return `${mins} 分钟额度`;
}

function formatPlanLabel(planType: string | null | undefined): string | undefined {
  if (!planType) return undefined;
  const p = planType.toLowerCase();
  if (p === 'prolite') return 'ProLite';
  if (p === 'pro') return 'Pro';
  if (p === 'plus') return 'Plus';
  if (p === 'team') return 'Team';
  if (p === 'enterprise') return 'Enterprise';
  if (p === 'free') return 'Free';
  return planType;
}

export function parseCodexRateLimits(
  rateLimitsResp: {
    rateLimits?: CodexRateLimitBucket | null;
    rateLimitsByLimitId?: Record<string, CodexRateLimitBucket> | null;
  } | null | undefined,
  accountPlanType?: string | null,
): { planLabel?: string; items: QuotaItem[]; note?: string } {
  const buckets: CodexRateLimitBucket[] = [];
  if (rateLimitsResp?.rateLimitsByLimitId && Object.keys(rateLimitsResp.rateLimitsByLimitId).length > 0) {
    buckets.push(...Object.values(rateLimitsResp.rateLimitsByLimitId));
  } else if (rateLimitsResp?.rateLimits) {
    buckets.push(rateLimitsResp.rateLimits);
  }

  const planLabel = formatPlanLabel(accountPlanType ?? buckets[0]?.planType);
  const items: QuotaItem[] = [];

  for (const b of buckets) {
    const group = b.limitName?.trim() || (planLabel ? `Codex ${planLabel}` : 'Codex');
    if (b.primary && typeof b.primary.usedPercent === 'number') {
      const remainingPct = Math.max(0, Math.min(100, Math.round(100 - b.primary.usedPercent)));
      const resetsAt = formatEpochSeconds(b.primary.resetsAt);
      items.push({
        group,
        label: codexWindowLabel(b.primary.windowDurationMins, '主周期额度'),
        remainingPct,
        ...(resetsAt ? { resetsAt } : {}),
      });
    }
    if (b.secondary && typeof b.secondary.usedPercent === 'number') {
      const remainingPct = Math.max(0, Math.min(100, Math.round(100 - b.secondary.usedPercent)));
      const resetsAt = formatEpochSeconds(b.secondary.resetsAt);
      items.push({
        group,
        label: codexWindowLabel(b.secondary.windowDurationMins, '短周期额度'),
        remainingPct,
        ...(resetsAt ? { resetsAt } : {}),
      });
    }
  }

  const credits = buckets[0]?.credits;
  const note =
    credits?.unlimited
      ? '额外额度：无限制'
      : credits?.hasCredits && credits.balance && credits.balance !== '0'
        ? `额外积分余额：${credits.balance}`
        : undefined;

  return { planLabel, items, ...(note ? { note } : {}) };
}

async function probeAgyUsage(cfg?: WorkerConfig): Promise<RuntimeQuota> {
  const checkedAt = new Date().toISOString();
  const bin = resolveCliBin(cfg?.agyBin ?? 'agy');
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
import os, pty, re, select, time, subprocess, sys, fcntl, termios, struct

bin_path = sys.argv[1]
cwd = sys.argv[2]
use_local_sources = sys.argv[3] == "1"

master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 45, 130, 0, 0))
env = {k: v for k, v in os.environ.items() if not k.startswith("ANTHROPIC_") and not k.startswith("CLAUDECODE")}
env["TERM"] = "xterm-256color"
env["DISABLE_TELEMETRY"] = "1"
env["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"] = "1"

cmd = [bin_path]
if use_local_sources:
    cmd.extend(["--setting-sources", "local"])

p = subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=slave, env=env, cwd=cwd, close_fds=True)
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

def safe_write(data):
    try:
        os.write(master, data)
    except OSError:
        pass

def plain_lower(b):
    s = b.decode("utf-8", errors="ignore")
    s = re.sub(r"\\x1b\\[(\\d*)C", " ", s)
    s = re.sub(r"\\x1b\\[[0-9;?]*[A-Za-z]|\\x1b\\][^\\x07]*(?:\\x07|\\x1b\\\\)|\\x1b[@-Z\\\\-_]", "", s)
    return s.lower()

read_for(2.8)
low = plain_lower(buf)
if "trust this folder" in low or "trustthisfolder" in low:
    safe_write(b"\\x1b[B")
    read_for(0.25)
    safe_write(b"\\r")
    read_for(2.4)

safe_write(b"/usage")
read_for(0.4)
safe_write(b"\\r")
read_for(0.4)
safe_write(b"\\r")
read_for(3.6)

try:
    p.terminate()
    p.wait(timeout=2)
except Exception:
    try:
        p.kill()
    except Exception:
        pass
try:
    os.close(master)
except OSError:
    pass
sys.stdout.write(buf.decode("utf-8", errors="ignore"))
`;

async function probeClaudeUsage(cwd: string, cfg?: WorkerConfig): Promise<RuntimeQuota> {
  const checkedAt = new Date().toISOString();
  const bin = resolveCliBin(cfg?.claudeBin ?? 'claude');
  if (!bin) {
    return { runtime: 'claude', name: 'Claude Code', status: 'unavailable', items: [], note: '未安装 claude CLI', checkedAt };
  }
  const py = resolveCliBin('python3');
  if (!py) {
    return { runtime: 'claude', name: 'Claude Code', status: 'unavailable', items: [], note: '需要 python3 驱动 TUI /usage', checkedAt };
  }
  const useLocalSources = hasClaudeFirstPartyOAuth(bin) ? '1' : '0';
  try {
    const { stdout, stderr } = await execFileAsync(py, ['-c', CLAUDE_PTY_SCRIPT, bin, cwd, useLocalSources], {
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

async function probeCodexUsage(cfg?: WorkerConfig): Promise<RuntimeQuota> {
  const checkedAt = new Date().toISOString();
  const bin = resolveCliBin(cfg?.codexBin ?? 'codex');
  if (!bin) {
    return { runtime: 'codex', name: 'Codex', status: 'unavailable', items: [], note: '未安装 codex CLI', checkedAt };
  }

  return new Promise<RuntimeQuota>((resolve) => {
    let settled = false;
    let rateResult: {
      rateLimits?: CodexRateLimitBucket | null;
      rateLimitsByLimitId?: Record<string, CodexRateLimitBucket> | null;
    } | null = null;
    let accountResult: {
      account?: { type?: string; email?: string; planType?: string } | null;
    } | null = null;
    let gotRate = false;
    let gotAccount = false;

    const finish = (quota: RuntimeQuota) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        // Ignore
      }
      resolve(quota);
    };

    const child = spawn(
      bin,
      ['-c', 'analytics.enabled=false', '-c', 'feedback.enabled=false', '-c', 'model_provider=openai', 'app-server'],
      { stdio: ['pipe', 'pipe', 'ignore'] },
    );

    const timer = setTimeout(() => {
      finish({
        runtime: 'codex',
        name: 'Codex',
        status: 'error',
        items: [],
        note: '查询 Codex 额度超时',
        checkedAt,
      });
    }, CODEX_TIMEOUT_MS);
    timer.unref?.();

    const maybeComplete = () => {
      if (!gotRate || !gotAccount) return;
      const acct = accountResult?.account;
      if (!acct) {
        finish({
          runtime: 'codex',
          name: 'Codex',
          status: 'error',
          items: [],
          note: '尚未登录 Codex 账号（请执行 codex login）',
          checkedAt,
        });
        return;
      }
      if (acct.type === 'apiKey') {
        finish({
          runtime: 'codex',
          name: 'Codex',
          status: 'ok',
          billingMode: 'api',
          items: [],
          note: '当前为 OpenAI API Key 计费模式，无订阅周期配额限制',
          checkedAt,
        });
        return;
      }
      const parsed = parseCodexRateLimits(rateResult, acct.planType);
      finish({
        runtime: 'codex',
        name: parsed.planLabel ? `Codex (${parsed.planLabel})` : 'Codex',
        status: parsed.items.length > 0 ? 'ok' : 'error',
        billingMode: 'subscription',
        items: parsed.items,
        ...(parsed.note ? { note: parsed.note } : !parsed.items.length ? { note: '未能获取 Codex 订阅额度' } : {}),
        checkedAt,
      });
    };

    child.on('error', (err) => {
      finish({
        runtime: 'codex',
        name: 'Codex',
        status: 'error',
        items: [],
        note: err.message.slice(0, 160),
        checkedAt,
      });
    });

    child.on('exit', () => {
      if (!settled) {
        finish({
          runtime: 'codex',
          name: 'Codex',
          status: 'error',
          items: [],
          note: 'codex app-server 提前退出',
          checkedAt,
        });
      }
    });

    const rl = createInterface({ input: child.stdout! });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      try {
        const obj = JSON.parse(line) as {
          id?: number;
          result?: unknown;
          error?: { message?: string };
        };
        if (obj.id === 2) {
          gotRate = true;
          if (!obj.error && obj.result && typeof obj.result === 'object') {
            rateResult = obj.result as typeof rateResult;
          }
          maybeComplete();
        } else if (obj.id === 3) {
          gotAccount = true;
          if (!obj.error && obj.result && typeof obj.result === 'object') {
            accountResult = obj.result as typeof accountResult;
          }
          maybeComplete();
        }
      } catch {
        // Ignore malformed JSON lines
      }
    });

    try {
      child.stdin?.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'nopear', version: '3.2.0' } } })}\n` +
          `${JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} })}\n` +
          `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read', params: {} })}\n` +
          `${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'account/read', params: {} })}\n`,
      );
    } catch (e) {
      finish({
        runtime: 'codex',
        name: 'Codex',
        status: 'error',
        items: [],
        note: (e instanceof Error ? e.message : String(e)).slice(0, 160),
        checkedAt,
      });
    }
  });
}

let cached: { at: number; value: WorkerUsageResult } | null = null;
let inflight: Promise<WorkerUsageResult> | null = null;

export async function getWorkerUsage(
  cwd: string,
  refresh = false,
  cfg?: WorkerConfig,
): Promise<WorkerUsageResult> {
  if (!refresh && cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return cached.value;
  }
  if (inflight) return inflight;
  inflight = (async () => {
    const [agy, claude, codex] = await Promise.all([
      probeAgyUsage(cfg),
      probeClaudeUsage(cwd, cfg),
      probeCodexUsage(cfg),
    ]);
    const value: WorkerUsageResult = {
      runtimes: [agy, claude, codex],
      checkedAt: new Date().toISOString(),
    };
    cached = { at: Date.now(), value };
    return value;
  })().finally(() => {
    inflight = null;
  });
  return inflight;
}
