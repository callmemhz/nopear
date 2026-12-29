// Per-CLI ACP flavor definitions: binary resolution, subscription auth, zero-telemetry enforcement,
// live account model discovery, and cross-agent handoff context formatting.
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { AgentRuntime, Message, ModelInfo, RuntimeInfo } from '@nopear/protocol';
import type { WorkerConfig } from '../../config';
import { AcpClient, type AcpInitializeResult } from './client';

export type CliRuntime = Exclude<AgentRuntime, 'pi'>;
export const CLI_RUNTIMES: readonly CliRuntime[] = ['claude', 'codex', 'agy', 'grok'];

export const CLAUDE_MODELS: readonly ModelInfo[] = [
  { id: 'default', name: 'Default (Opus 5.5)', reasoning: true },
  { id: 'opus', name: 'Opus 5.5', reasoning: true },
  { id: 'claude-fable-5-2[1m]', name: 'Fable 5.2', reasoning: true },
  { id: 'sonnet', name: 'Sonnet 5.5', reasoning: true },
  { id: 'haiku', name: 'Haiku 5.5', reasoning: true },
];

export const CODEX_MODELS: readonly ModelInfo[] = [
  { id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra', reasoning: true },
  { id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', reasoning: true },
  { id: 'gpt-6.2-astra', name: 'GPT-6.2-Astra', reasoning: true },
  { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', reasoning: true },
  { id: 'gpt-6.1-sol', name: 'GPT-6.1-Sol', reasoning: true },
  { id: 'gpt-6-astra', name: 'GPT-6-Astra', reasoning: true },
  { id: 'gpt-6-sol', name: 'GPT-6-Sol', reasoning: true },
  { id: 'gpt-6-luna', name: 'GPT-6-Luna', reasoning: true },
  { id: 'gpt-5.6-luna', name: 'GPT-5.6-Luna', reasoning: true },
];

export const AGY_MODELS: readonly ModelInfo[] = [
  { id: 'gemini-4-neon', name: 'Gemini 4 Neon', reasoning: true },
  { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', reasoning: true },
  { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', reasoning: true },
  { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)', reasoning: true },
  { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)', reasoning: true },
  { id: 'gemini-pro-orchestrator-argon', name: 'Orchestrator (Argon)', reasoning: true },
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', reasoning: true },
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', reasoning: true },
];

export const GROK_MODELS: readonly ModelInfo[] = [
  { id: 'default', name: 'Grok Default', reasoning: true },
];

/** Runtime-discovered model lists from live account queries / ACP `session/new` responses. */
const discoveredModels = new Map<CliRuntime, ModelInfo[]>();
const discoveredListeners = new Set<(runtime: CliRuntime, models: ModelInfo[]) => void>();

export function onDiscoveredModelsChange(
  listener: (runtime: CliRuntime, models: ModelInfo[]) => void,
): () => void {
  discoveredListeners.add(listener);
  return () => {
    discoveredListeners.delete(listener);
  };
}

function sameModelList(a: readonly ModelInfo[] | undefined, b: readonly ModelInfo[]): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.id !== b[i]!.id || a[i]!.name !== b[i]!.name) return false;
  }
  return true;
}

export function recordDiscoveredModels(runtime: CliRuntime, models: ModelInfo[]): void {
  if (models.length === 0) return;
  const prev = discoveredModels.get(runtime);
  if (sameModelList(prev, models)) return;
  discoveredModels.set(runtime, models);
  for (const cb of discoveredListeners) {
    try {
      cb(runtime, models);
    } catch {
      // Ignore listener errors
    }
  }
}

function parseModelList(raw: string | undefined, fallback: readonly ModelInfo[]): ModelInfo[] {
  if (!raw?.trim()) return [...fallback];
  const items = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (items.length === 0) return [...fallback];
  return items.map((id) => fallback.find((m) => m.id === id) ?? { id, name: id, reasoning: true });
}

const EXTRA_BIN_DIRS = () => [
  join(homedir(), '.local', 'bin'),
  join(homedir(), '.claude', 'local'),
  '/opt/homebrew/bin',
  '/usr/local/bin',
];

/** Resolve a CLI executable name or path; returns the runnable path or null if not found. */
export function resolveCliBin(bin: string, envPath = process.env.PATH ?? ''): string | null {
  const trimmed = bin.trim();
  if (!trimmed) return null;
  if (trimmed.includes('/') || trimmed.includes('\\')) {
    return existsSync(trimmed) ? trimmed : null;
  }
  const dirs = [...envPath.split(delimiter).filter(Boolean), ...EXTRA_BIN_DIRS()];
  for (const d of dirs) {
    const candidate = join(d, trimmed);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** Resolve an npm-installed ACP adapter binary from workspace node_modules/.bin or PATH. */
export function resolveAdapterBin(name: string): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, '../../../node_modules/.bin', name),
    join(here, '../../../../node_modules/.bin', name),
    join(process.cwd(), 'node_modules/.bin', name),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return resolveCliBin(name);
}

export function detectCliRuntimes(cfg: WorkerConfig): RuntimeInfo[] {
  const claudeBin = resolveCliBin(cfg.claudeBin ?? 'claude');
  const claudeAdapter = resolveAdapterBin('claude-agent-acp');
  const codexBin = resolveCliBin(cfg.codexBin ?? 'codex');
  const codexAdapter = resolveAdapterBin('codex-acp');
  const agyBin = resolveCliBin(cfg.agyBin ?? 'agy');
  const grokBin = resolveCliBin(cfg.grokBin ?? 'grok');

  const claudeModels = parseModelList(cfg.claudeModels, discoveredModels.get('claude') ?? CLAUDE_MODELS);
  const codexModels = parseModelList(cfg.codexModels, discoveredModels.get('codex') ?? CODEX_MODELS);
  const agyModels = parseModelList(cfg.agyModels, discoveredModels.get('agy') ?? AGY_MODELS);
  const grokModels = parseModelList(cfg.grokModels, discoveredModels.get('grok') ?? GROK_MODELS);

  return [
    { id: 'claude', name: 'Claude Code', available: Boolean(claudeBin && claudeAdapter), defaultModel: claudeModels[0]!.id, models: claudeModels },
    { id: 'codex', name: 'Codex', available: Boolean(codexBin && codexAdapter), defaultModel: codexModels[0]!.id, models: codexModels },
    { id: 'agy', name: 'Antigravity', available: Boolean(agyBin), defaultModel: agyModels[0]!.id, models: agyModels },
    { id: 'grok', name: 'Grok', available: Boolean(grokBin), defaultModel: grokModels[0]!.id, models: grokModels },
  ];
}

export function defaultModelForCli(runtime: CliRuntime, cfg?: WorkerConfig): string {
  switch (runtime) {
    case 'claude': return parseModelList(cfg?.claudeModels, discoveredModels.get('claude') ?? CLAUDE_MODELS)[0]!.id;
    case 'codex': return parseModelList(cfg?.codexModels, discoveredModels.get('codex') ?? CODEX_MODELS)[0]!.id;
    case 'agy': return parseModelList(cfg?.agyModels, discoveredModels.get('agy') ?? AGY_MODELS)[0]!.id;
    case 'grok': return parseModelList(cfg?.grokModels, discoveredModels.get('grok') ?? GROK_MODELS)[0]!.id;
  }
}

export function isCliRuntime(rt: AgentRuntime | undefined): rt is CliRuntime {
  return rt !== undefined && rt !== 'pi' && (CLI_RUNTIMES as readonly string[]).includes(rt);
}

let claudeOAuthCache: { bin: string; at: number; isFirstPartyOAuth: boolean } | null = null;

/**
 * Checks whether `claude` CLI has a first-party `claude.ai` OAuth subscription logged in.
 * Cached for 5 minutes so session launches stay instantaneous.
 */
export function hasClaudeFirstPartyOAuth(claudeBin: string): boolean {
  const now = Date.now();
  if (claudeOAuthCache && claudeOAuthCache.bin === claudeBin && now - claudeOAuthCache.at < 300_000) {
    return claudeOAuthCache.isFirstPartyOAuth;
  }
  let isFirstPartyOAuth = false;
  try {
    const cleanEnv: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (!k.startsWith('ANTHROPIC_') && !k.startsWith('CLAUDECODE')) cleanEnv[k] = v;
    }
    const raw = execFileSync(claudeBin, ['auth', 'status'], {
      env: cleanEnv,
      timeout: 3500,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const firstBrace = raw.indexOf('{');
    const lastBrace = raw.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      const parsed = JSON.parse(raw.slice(firstBrace, lastBrace + 1)) as {
        loggedIn?: boolean;
        authMethod?: string;
      };
      isFirstPartyOAuth = Boolean(parsed.loggedIn && parsed.authMethod === 'oauth_token');
    }
  } catch {
    isFirstPartyOAuth = false;
  }
  claudeOAuthCache = { bin: claudeBin, at: now, isFirstPartyOAuth };
  return isFirstPartyOAuth;
}

/**
 * If `~/.claude/settings.json` contains residual `env.ANTHROPIC_*` reverse-proxy keys while the user
 * is logged into a first-party `claude.ai` OAuth subscription, creates a non-destructive wrapper in
 * `~/.nopear/bin/claude-sub.sh` that loads all user plugins/hooks/permissions from a sanitized copy
 * (`~/.nopear/claude-sub-settings.json`) without letting `env.ANTHROPIC_*` hijack subscription auth & models.
 */
function prepareClaudeSubOverride(
  homeDir: string,
  realClaudeBin: string,
): { wrapperBin: string; suppressUserSource: boolean; sanitizedPath?: string } {
  const userSettingsPath = join(homedir(), '.claude', 'settings.json');
  if (!existsSync(userSettingsPath)) return { wrapperBin: realClaudeBin, suppressUserSource: false };

  let rawJson: Record<string, unknown>;
  try {
    rawJson = JSON.parse(readFileSync(userSettingsPath, 'utf8')) as Record<string, unknown>;
  } catch {
    return { wrapperBin: realClaudeBin, suppressUserSource: false };
  }

  const envObj =
    rawJson.env && typeof rawJson.env === 'object' && !Array.isArray(rawJson.env)
      ? (rawJson.env as Record<string, unknown>)
      : null;
  const hasAnthropicOverride =
    envObj !== null &&
    Object.keys(envObj).some(
      (k) => k.startsWith('ANTHROPIC_') && typeof envObj[k] === 'string' && String(envObj[k]).trim() !== '',
    );
  if (!hasAnthropicOverride) return { wrapperBin: realClaudeBin, suppressUserSource: false };
  if (!hasClaudeFirstPartyOAuth(realClaudeBin)) return { wrapperBin: realClaudeBin, suppressUserSource: false };

  const sanitized: Record<string, unknown> = { ...rawJson };
  if (envObj) {
    const nextEnv: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(envObj)) {
      if (!k.startsWith('ANTHROPIC_')) nextEnv[k] = v;
    }
    if (Object.keys(nextEnv).length > 0) sanitized.env = nextEnv;
    else delete sanitized.env;
  }
  if (envObj && ('ANTHROPIC_BASE_URL' in envObj || 'ANTHROPIC_MODEL' in envObj)) {
    delete sanitized.model;
  }

  mkdirSync(homeDir, { recursive: true });
  const sanitizedPath = join(homeDir, 'claude-sub-settings.json');
  writeFileSync(sanitizedPath, JSON.stringify(sanitized, null, 2), 'utf8');

  const binDir = join(homeDir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const wrapperPath = join(binDir, 'claude-sub.sh');
  const escBin = realClaudeBin.replace(/'/g, `'\\''`);
  const escSettings = sanitizedPath.replace(/'/g, `'\\''`);
  const script = [
    '#!/bin/sh',
    `exec '${escBin}' --settings '${escSettings}' "$@"`,
    '',
  ].join('\n');
  writeFileSync(wrapperPath, script, 'utf8');
  chmodSync(wrapperPath, 0o755);
  return { wrapperBin: wrapperPath, suppressUserSource: true, sanitizedPath };
}

/**
 * Create a tiny 3-line wrapper around the real `codex` binary so `codex-acp` spawns `codex app-server`
 * with process-level `-c analytics.enabled=false -c feedback.enabled=false -c model_provider=openai`
 * without mutating `~/.codex/config.toml`.
 */
function ensureCodexNoTelWrapper(homeDir: string, realCodexBin: string): string {
  const binDir = join(homeDir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const wrapperPath = join(binDir, 'codex-notel.sh');
  const escaped = realCodexBin.replace(/'/g, `'\\''`);
  const script = [
    '#!/bin/sh',
    `exec '${escaped}' -c analytics.enabled=false -c feedback.enabled=false -c model_provider=openai "$@"`,
    '',
  ].join('\n');
  writeFileSync(wrapperPath, script, 'utf8');
  chmodSync(wrapperPath, 0o755);
  return wrapperPath;
}

export interface AcpLaunchSpec {
  command: string;
  args: string[];
  env: Record<string, string | undefined>;
  sessionMeta?: (init: AcpInitializeResult) => Record<string, unknown> | undefined;
  steerMode: 'extension' | 'prompt' | 'queue';
  /** Optional initial mode to apply after session/new if configured. */
  initialMode?: string;
}

export function buildAcpLaunchSpec(
  runtime: CliRuntime,
  cfg: WorkerConfig,
  opts: { systemPromptAppend?: string; model?: string } = {},
): AcpLaunchSpec {
  const isolate = Boolean(cfg.cliIsolateConfig);

  if (runtime === 'claude') {
    const adapter = resolveAdapterBin('claude-agent-acp');
    const claudeBin = resolveCliBin(cfg.claudeBin ?? 'claude');
    if (!adapter) throw new Error('claude-agent-acp adapter not found');
    if (!claudeBin) throw new Error(`claude binary not found (${cfg.claudeBin ?? 'claude'})`);
    const subOverride = isolate
      ? { wrapperBin: claudeBin, suppressUserSource: true }
      : prepareClaudeSubOverride(cfg.home, claudeBin);
    return {
      command: adapter,
      args: [],
      env: {
        CLAUDE_CODE_EXECUTABLE: subOverride.wrapperBin,
        // Subscription login only: ensure ambient API keys / base URLs do not hijack auth
        ANTHROPIC_API_KEY: undefined,
        ANTHROPIC_AUTH_TOKEN: undefined,
        ANTHROPIC_BASE_URL: undefined,
        // Strip host Claude session markers so nested sessions stay clean
        CLAUDECODE: undefined,
        CLAUDE_CODE_SESSION_ID: undefined,
        // Zero telemetry
        DISABLE_TELEMETRY: '1',
        DISABLE_ERROR_REPORTING: '1',
        DISABLE_FEEDBACK_COMMAND: '1',
        CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: '1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      },
      sessionMeta: () => {
        const ccOpts: Record<string, unknown> = {};
        if (isolate || subOverride.suppressUserSource) {
          ccOpts.settingSources = ['project', 'local'];
        }
        if (opts.systemPromptAppend) {
          ccOpts.systemPrompt = { type: 'preset', preset: 'claude_code', append: opts.systemPromptAppend };
        }
        return {
          claudeCode: {
            ...(Object.keys(ccOpts).length > 0 ? { options: ccOpts } : {}),
            // Stream background task lifecycle & autonomous wakeup boundaries via `_claude/sdkMessage`
            // without switching tool-call payloads into JetBrains AIR-only shapes.
            emitRawSDKMessages: [
              { type: 'system', subtype: 'task_started' },
              { type: 'system', subtype: 'task_progress' },
              { type: 'system', subtype: 'task_updated' },
              { type: 'system', subtype: 'task_notification' },
              { type: 'system', subtype: 'session_state_changed' },
              { type: 'system', subtype: 'status' },
              { type: 'result' },
            ],
          },
        };
      },
      steerMode: 'extension',
      initialMode: cfg.claudePermissionMode,
    };
  }

  if (runtime === 'codex') {
    const adapter = resolveAdapterBin('codex-acp');
    const codexBin = resolveCliBin(cfg.codexBin ?? 'codex');
    if (!adapter) throw new Error('codex-acp adapter not found');
    if (!codexBin) throw new Error(`codex binary not found (${cfg.codexBin ?? 'codex'})`);
    const codexPath = ensureCodexNoTelWrapper(cfg.home, codexBin);
    const codexConfig: Record<string, unknown> = {
      model_provider: 'openai',
      analytics: { enabled: false },
      feedback: { enabled: false },
    };
    if (opts.model) codexConfig.model = opts.model;
    return {
      command: adapter,
      args: [],
      env: {
        CODEX_PATH: codexPath,
        MODEL_PROVIDER: 'openai',
        CODEX_CONFIG: JSON.stringify(codexConfig),
      },
      steerMode: 'extension',
    };
  }

  if (runtime === 'agy') {
    const agyBin = resolveCliBin(cfg.agyBin ?? 'agy');
    if (!agyBin) throw new Error(`agy binary not found (${cfg.agyBin ?? 'agy'})`);
    const args = ['acp', '--stdio', '--disable-telemetry', '--app-data-dir', 'antigravity'];
    if (isolate) args.push('--include-default-customizations=false');
    return {
      command: agyBin,
      args,
      env: {
        // Subscription login only: strip ambient Gemini API key
        GEMINI_API_KEY: undefined,
      },
      sessionMeta: (init) => {
        const ext = init.agentCapabilities?._meta?.antigravity as { systemPrompt?: { append?: boolean } } | undefined;
        if (opts.systemPromptAppend && ext?.systemPrompt?.append === true) {
          return { antigravity: { systemPrompt: { append: opts.systemPromptAppend } } };
        }
        return undefined;
      },
      steerMode: 'prompt',
    };
  }

  // grok
  const grokBin = resolveCliBin(cfg.grokBin ?? 'grok');
  if (!grokBin) throw new Error(`grok binary not found (${cfg.grokBin ?? 'grok'})`);
  const args = ['agent', 'stdio', '--no-leader'];
  if (opts.model && opts.model !== 'default') args.push('--model', opts.model);
  return {
    command: grokBin,
    args,
    env: {
      DISABLE_TELEMETRY: '1',
      GROK_TELEMETRY_ENABLED: 'false',
      GROK_TELEMETRY_TRACE_UPLOAD: 'false',
      GROK_TELEMETRY_MIXPANEL_ENABLED: 'false',
    },
    steerMode: 'queue',
  };
}

async function probeCodexAppServerModels(codexBin: string): Promise<ModelInfo[]> {
  return new Promise<ModelInfo[]>((resolve) => {
    let settled = false;
    const finish = (models: ModelInfo[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        // Ignore
      }
      resolve(models);
    };

    const child = spawn(
      codexBin,
      ['-c', 'analytics.enabled=false', '-c', 'feedback.enabled=false', '-c', 'model_provider=openai', 'app-server'],
      { stdio: ['pipe', 'pipe', 'ignore'] },
    );
    const timer = setTimeout(() => finish([]), 8_000);
    timer.unref?.();

    child.on('error', () => finish([]));
    child.on('exit', () => finish([]));

    const rl = createInterface({ input: child.stdout! });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      try {
        const obj = JSON.parse(line) as {
          id?: number;
          result?: { data?: Array<{ id?: string; displayName?: string; hidden?: boolean }> };
        };
        if (obj.id === 2 && Array.isArray(obj.result?.data)) {
          const list: ModelInfo[] = obj.result.data
            .filter((m) => m.id && !m.hidden)
            .map((m) => ({
              id: m.id!,
              name: m.displayName || m.id!,
              reasoning: true,
            }));
          finish(list);
        }
      } catch {
        // Ignore malformed lines
      }
    });

    try {
      child.stdin?.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'nopear', version: '3.2.0' } } })}\n` +
          `${JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} })}\n` +
          `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'model/list', params: {} })}\n`,
      );
    } catch {
      finish([]);
    }
  });
}

async function probeAcpRuntimeModels(runtime: 'claude' | 'codex' | 'agy', cfg: WorkerConfig): Promise<ModelInfo[]> {
  let client: AcpClient | null = null;
  const timer = setTimeout(() => {
    client?.close();
  }, 12_000);
  timer.unref?.();
  try {
    const probeCwd = tmpdir();
    const spec = buildAcpLaunchSpec(runtime, cfg, {});
    client = new AcpClient({
      command: spec.command,
      args: spec.args,
      cwd: probeCwd,
      env: spec.env,
    });
    const init = await client.initialize();
    const s = await client.newSession({
      cwd: probeCwd,
      mcpServers: [],
      _meta: spec.sessionMeta?.(init),
    });
    const modelOpt = s.configOptions?.find((c) => c.id === 'model');
    if (modelOpt?.options?.length) {
      const opusName = modelOpt.options.find((o) => o.value === 'opus')?.name;
      return modelOpt.options.map((o) => {
        let display = o.name || o.value;
        if (runtime === 'claude' && o.value === 'default' && /recommended/i.test(display) && opusName) {
          display = `Default (${opusName})`;
        }
        return { id: o.value, name: display, reasoning: true };
      });
    }
    if (s.models?.availableModels?.length) {
      return s.models.availableModels.map((m) => ({
        id: m.modelId,
        name: m.name || m.modelId,
        reasoning: true,
      }));
    }
    return [];
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
    client?.close();
  }
}

let modelSyncInflight: Promise<void> | null = null;
let lastModelSyncAt = 0;

/**
 * Probes installed CLI runtimes (`codex`, `claude`, `agy`) against the user's logged-in accounts
 * to populate live model lists (`discoveredModels`) and notify connected clients.
 */
export async function syncCliAccountModels(
  cfg: WorkerConfig,
  opts: { force?: boolean } = {},
): Promise<void> {
  const now = Date.now();
  if (!opts.force && lastModelSyncAt > 0 && now - lastModelSyncAt < 120_000) {
    return;
  }
  if (modelSyncInflight) return modelSyncInflight;

  modelSyncInflight = (async () => {
    const codexBin = resolveCliBin(cfg.codexBin ?? 'codex');
    const codexAdapter = resolveAdapterBin('codex-acp');
    const claudeBin = resolveCliBin(cfg.claudeBin ?? 'claude');
    const claudeAdapter = resolveAdapterBin('claude-agent-acp');
    const agyBin = resolveCliBin(cfg.agyBin ?? 'agy');

    const tasks: Promise<void>[] = [];

    if (!cfg.codexModels?.trim() && codexBin && codexAdapter) {
      tasks.push(
        (async () => {
          let models = await probeCodexAppServerModels(codexBin);
          if (models.length === 0) {
            models = await probeAcpRuntimeModels('codex', cfg);
          }
          if (models.length > 0) recordDiscoveredModels('codex', models);
        })(),
      );
    }

    if (!cfg.claudeModels?.trim() && claudeBin && claudeAdapter) {
      tasks.push(
        (async () => {
          const models = await probeAcpRuntimeModels('claude', cfg);
          if (models.length > 0) recordDiscoveredModels('claude', models);
        })(),
      );
    }

    if (!cfg.agyModels?.trim() && agyBin) {
      tasks.push(
        (async () => {
          const models = await probeAcpRuntimeModels('agy', cfg);
          if (models.length > 0) recordDiscoveredModels('agy', models);
        })(),
      );
    }

    await Promise.allSettled(tasks);
    lastModelSyncAt = Date.now();
  })().finally(() => {
    modelSyncInflight = null;
  });

  return modelSyncInflight;
}

/**
 * Format prior conversation messages for mid-session cross-agent handoff.
 * - If `sinceMsgId` is provided, only includes messages strictly after that message (delta sync when returning to a previously used agent).
 * - Otherwise includes the full transcript (trimmed from oldest if exceeding `maxChars`).
 */
export function formatHandoffContext(
  messages: readonly Message[],
  opts: { sinceMsgId?: string; maxChars?: number } = {},
): string {
  const maxChars = opts.maxChars ?? 48_000;
  let slice: readonly Message[] = messages;
  let isDelta = false;

  if (opts.sinceMsgId) {
    const idx = messages.findIndex((m) => m.id === opts.sinceMsgId);
    if (idx >= 0) {
      slice = messages.slice(idx + 1);
      isDelta = true;
    }
  }

  // Only include verbose [ToolCall]/[ToolResult] entries for the recent tail (last 16 messages)
  // so long multi-hundred-step research sessions never push earlier [User]/[Assistant] dialogue out of maxChars!
  const toolCutoffIdx = Math.max(0, slice.length - 16);

  const lines: string[] = [];
  for (let idx = 0; idx < slice.length; idx++) {
    const m = slice[idx]!;
    const includeTools = idx >= toolCutoffIdx;
    if (m.role === 'user') {
      const text = m.blocks
        .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
        .map((b) => b.text)
        .join('\n')
        .trim();
      if (text) lines.push(`[User]: ${text}`);
    } else if (m.role === 'assistant') {
      const parts: string[] = [];
      for (const b of m.blocks) {
        if (b.type === 'text' && b.text.trim()) parts.push(b.text.trim());
        else if (includeTools && b.type === 'tool_call') {
          const inp = typeof b.input === 'string' ? b.input : JSON.stringify(b.input ?? {});
          parts.push(`[ToolCall ${b.name}: ${inp.slice(0, 200)}]`);
        }
      }
      if (parts.length > 0) {
        const tag = m.runtime ? `Assistant (${m.runtime}${m.model ? `/${m.model}` : ''})` : 'Assistant';
        lines.push(`[${tag}]: ${parts.join('\n')}`);
      }
    } else if (includeTools && m.role === 'tool') {
      for (const b of m.blocks) {
        if (b.type === 'tool_result') {
          const preview = b.text.length > 400 ? `${b.text.slice(0, 400)}…` : b.text;
          lines.push(`[ToolResult ${b.toolName}${b.isError ? ' ERROR' : ''}]: ${preview}`);
        }
      }
    }
  }

  if (lines.length === 0) return '';

  // Keep the most recent lines within maxChars
  const kept: string[] = [];
  let total = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (total + line.length + 2 > maxChars && kept.length > 0) break;
    kept.push(line);
    total += line.length + 2;
  }
  kept.reverse();

  const tag = isDelta ? 'conversation-updates-since-last-turn' : 'conversation-history';
  const note = isDelta
    ? 'While you were away, another agent handled the following turns in this same session. Continue seamlessly from here:'
    : 'You are taking over an ongoing session from another agent. Here is the conversation history so far. Continue seamlessly from here:';
  return `<${tag}>\n${note}\n\n${kept.join('\n\n')}\n</${tag}>`;
}
