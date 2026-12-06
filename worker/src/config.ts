import { homedir, hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { THINKING_LEVELS, type ThinkingLevel } from '@nopear/protocol';

export interface WorkerConfig {
  saasUrl: string; bootstrapToken: string | null; label: string; home: string; agentDir: string;
  sessionsDir: string; blobsDir: string; defaultCwd: string; defaultModel: string; defaultThinking: ThinkingLevel;
  piAuthPath: string; piModelsPath: string; persona: string; askTimeoutMs: number; idleDisposeMs: number; version: string;
  /** NOPEAR_E2E: 'auto' follows the account's E2E switch; 'required' rejects all plaintext frames (and the saas client). */
  e2e: 'auto' | 'required';
  /** NOPEAR_CARD_WIP: max cards executed concurrently on this machine (≥ 1). */
  cardWip: number;
  /** NOPEAR_INSTALL_CODE: one-time install code written by the install script (removed after registration). */
  installCode: string | null;
  /** The worker's .env (cwd-relative, as loaded by `tsx --env-file-if-exists=.env`). */
  envFile: string;
  /** NOPEAR_DNS_ORDER: DNS result order for outbound connections. `ipv4first` (default) avoids stalls on hosts whose
   *  IPv6 path is flaky (the tunnel silently dies with 1006); `verbatim` keeps the resolver's order (IPv6-only hosts). */
  dnsOrder: 'ipv4first' | 'verbatim';
  /** NOPEAR_AUTO_TITLE (default on): after the first reply, ask the session's model for a short title. */
  autoTitle: boolean;
  /** NOPEAR_AUTO_UPDATE (default on): a one-line install may update itself when asked from the console. */
  autoUpdate: boolean;
  /** NOPEAR_CLAUDE_BIN: path or command name for Claude Code CLI (default 'claude'). */
  claudeBin?: string;
  /** NOPEAR_CLAUDE_PERMISSION_MODE: optional ACP mode passed to claude-agent-acp on session/new (absent = CLI default). */
  claudePermissionMode?: string;
  /** NOPEAR_CODEX_BIN: path or command name for Codex CLI (default 'codex'). */
  codexBin?: string;
  /** NOPEAR_AGY_BIN: path or command name for Antigravity CLI (default 'agy'). */
  agyBin?: string;
  /** NOPEAR_GROK_BIN: path or command name for Grok CLI (default 'grok'). */
  grokBin?: string;
  /** NOPEAR_CLAUDE_MODELS: comma-separated model IDs shown for Claude Code CLI. */
  claudeModels?: string;
  /** NOPEAR_CODEX_MODELS: comma-separated model IDs shown for Codex CLI. */
  codexModels?: string;
  /** NOPEAR_AGY_MODELS: comma-separated model IDs shown for Antigravity CLI. */
  agyModels?: string;
  /** NOPEAR_GROK_MODELS: comma-separated model IDs shown for Grok CLI. */
  grokModels?: string;
  /** NOPEAR_CLI_ISOLATE_CONFIG: skip global skills/customizations to reduce idle token usage while keeping login state. */
  cliIsolateConfig?: boolean;
  /** NOPEAR_OPENROUTER_FREE_SYNC (default on): auto-sync OpenRouter free models into Pi models.json on startup & periodically. */
  openrouterFreeSync?: boolean;
  /** NOPEAR_OPENROUTER_FREE_INTERVAL_MS (default 6h): periodic refresh interval in ms (0 = startup only). */
  openrouterFreeIntervalMs?: number;
}
const expand = (p: string): string => resolve(p.startsWith('~') ? join(homedir(), p.slice(1)) : p);
const num = (v: string | undefined, d: number): number => {
  if (v === undefined || v === '') return d;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`invalid number: ${v}`);
  return n;
};
/** The NOPEAR_HOME-local subset of the config; needs no NOPEAR_SAAS_URL (offline commands such as import-pi). */
export type LocalConfig = Pick<WorkerConfig, 'home' | 'sessionsDir' | 'defaultModel' | 'defaultThinking'>;
export function loadLocalConfig(env: NodeJS.ProcessEnv = process.env): LocalConfig {
  const home = expand(env.NOPEAR_HOME || '~/.nopear');
  const thinking = (env.NOPEAR_DEFAULT_THINKING || 'medium') as ThinkingLevel;
  if (!THINKING_LEVELS.includes(thinking)) throw new Error(`invalid NOPEAR_DEFAULT_THINKING: ${thinking}`);
  return {
    home,
    sessionsDir: join(home, 'sessions'),
    // '' = the first available model of the pi configuration (models.json / auth.json).
    defaultModel: env.NOPEAR_DEFAULT_MODEL?.trim() || '',
    defaultThinking: thinking,
  };
}
export function loadConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const saasUrl = env.NOPEAR_SAAS_URL?.trim().replace(/\/+$/, '');
  if (!saasUrl) throw new Error('NOPEAR_SAAS_URL is required');
  const { home, sessionsDir, defaultModel, defaultThinking } = loadLocalConfig(env);
  const e2e = env.NOPEAR_E2E || 'auto';
  if (e2e !== 'auto' && e2e !== 'required') throw new Error(`invalid NOPEAR_E2E: ${e2e}`);
  const wipRaw = env.NOPEAR_CARD_WIP;
  const cardWip = wipRaw === undefined || wipRaw === '' ? 1 : Number(wipRaw);
  if (!Number.isInteger(cardWip) || cardWip < 1) throw new Error(`invalid NOPEAR_CARD_WIP: ${wipRaw}`);
  const dnsOrder = env.NOPEAR_DNS_ORDER || 'ipv4first';
  if (dnsOrder !== 'ipv4first' && dnsOrder !== 'verbatim') throw new Error(`invalid NOPEAR_DNS_ORDER: ${dnsOrder}`);
  return {
    saasUrl,
    bootstrapToken: env.NOPEAR_SAAS_BOOTSTRAP_TOKEN || null,
    label: env.NOPEAR_LABEL || hostname(),
    home,
    agentDir: join(home, 'agent'),
    sessionsDir,
    blobsDir: join(home, 'blobs'),
    defaultCwd: expand(env.NOPEAR_DEFAULT_CWD || homedir()),
    defaultModel,
    defaultThinking,
    piAuthPath: expand(env.NOPEAR_PI_AUTH || '~/.pi/agent/auth.json'),
    piModelsPath: expand(env.NOPEAR_PI_MODELS || '~/.pi/agent/models.json'),
    persona: env.NOPEAR_PERSONA || 'Claude Code',
    askTimeoutMs: num(env.NOPEAR_ASK_TIMEOUT_MS, 0),
    idleDisposeMs: num(env.NOPEAR_IDLE_DISPOSE_MS, 600_000),
    version: '3.2.0',
    e2e,
    cardWip,
    installCode: env.NOPEAR_INSTALL_CODE?.trim() || null,
    envFile: resolve(process.cwd(), '.env'),
    dnsOrder,
    autoTitle: !['0', 'false', 'off'].includes((env.NOPEAR_AUTO_TITLE ?? '').trim().toLowerCase()),
    autoUpdate: !['0', 'false', 'off'].includes((env.NOPEAR_AUTO_UPDATE ?? '').trim().toLowerCase()),
    claudeBin: env.NOPEAR_CLAUDE_BIN?.trim() || 'claude',
    claudePermissionMode: env.NOPEAR_CLAUDE_PERMISSION_MODE?.trim() || undefined,
    codexBin: env.NOPEAR_CODEX_BIN?.trim() || 'codex',
    agyBin: env.NOPEAR_AGY_BIN?.trim() || 'agy',
    grokBin: env.NOPEAR_GROK_BIN?.trim() || 'grok',
    claudeModels: env.NOPEAR_CLAUDE_MODELS?.trim() || undefined,
    codexModels: env.NOPEAR_CODEX_MODELS?.trim() || undefined,
    agyModels: env.NOPEAR_AGY_MODELS?.trim() || undefined,
    grokModels: env.NOPEAR_GROK_MODELS?.trim() || undefined,
    cliIsolateConfig: ['1', 'true', 'on'].includes((env.NOPEAR_CLI_ISOLATE_CONFIG ?? '').trim().toLowerCase()),
    openrouterFreeSync: !['0', 'false', 'off'].includes((env.NOPEAR_OPENROUTER_FREE_SYNC ?? '').trim().toLowerCase()),
    openrouterFreeIntervalMs: num(env.NOPEAR_OPENROUTER_FREE_INTERVAL_MS, 6 * 60 * 60 * 1000),
  };
}
