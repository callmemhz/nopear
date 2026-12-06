// Per-CLI ACP flavor definitions: binary resolution, subscription auth, zero-telemetry enforcement,
// model lists, and cross-agent handoff context formatting.
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentRuntime, Message, ModelInfo, RuntimeInfo } from '@nopear/protocol';
import type { WorkerConfig } from '../../config';
import type { AcpInitializeResult } from './client';

export type CliRuntime = Exclude<AgentRuntime, 'pi'>;
export const CLI_RUNTIMES: readonly CliRuntime[] = ['claude', 'codex', 'agy', 'grok'];

export const CLAUDE_MODELS: readonly ModelInfo[] = [
  { id: 'default', name: 'Default (Opus 5)', reasoning: true },
  { id: 'claude-fable-5-2[1m]', name: 'Fable 5.2', reasoning: true },
  { id: 'claude-fable-5-1[1m]', name: 'Fable 5.1', reasoning: true },
  { id: 'opus', name: 'Opus 5', reasoning: true },
  { id: 'sonnet', name: 'Sonnet 5', reasoning: true },
  { id: 'haiku', name: 'Haiku 4.5', reasoning: true },
];

export const CODEX_MODELS: readonly ModelInfo[] = [
  { id: 'gpt-6-astra', name: 'GPT-6 Astra', reasoning: true },
  { id: 'gpt-6-luna', name: 'GPT-6 Luna', reasoning: true },
  { id: 'gpt-5.6-luna', name: 'GPT-5.6 Luna', reasoning: true },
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

/** Runtime-discovered model lists from live ACP `session/new` responses (overrides static fallbacks). */
const discoveredModels = new Map<CliRuntime, ModelInfo[]>();

export function recordDiscoveredModels(runtime: CliRuntime, models: ModelInfo[]): void {
  if (models.length > 0) discoveredModels.set(runtime, models);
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
    case 'claude': return parseModelList(cfg?.claudeModels, CLAUDE_MODELS)[0]!.id;
    case 'codex': return parseModelList(cfg?.codexModels, CODEX_MODELS)[0]!.id;
    case 'agy': return parseModelList(cfg?.agyModels, AGY_MODELS)[0]!.id;
    case 'grok': return parseModelList(cfg?.grokModels, GROK_MODELS)[0]!.id;
  }
}

export function isCliRuntime(rt: AgentRuntime | undefined): rt is CliRuntime {
  return rt !== undefined && rt !== 'pi' && (CLI_RUNTIMES as readonly string[]).includes(rt);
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
    return {
      command: adapter,
      args: [],
      env: {
        CLAUDE_CODE_EXECUTABLE: claudeBin,
        // Subscription login only: ensure ambient API key does not hijack auth
        ANTHROPIC_API_KEY: undefined,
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
        if (isolate) ccOpts.settingSources = ['project', 'local'];
        if (opts.systemPromptAppend) {
          ccOpts.systemPrompt = { type: 'preset', preset: 'claude_code', append: opts.systemPromptAppend };
        }
        return Object.keys(ccOpts).length > 0 ? { claudeCode: { options: ccOpts } } : undefined;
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

/**
 * Format prior conversation messages for mid-session cross-agent handoff.
 * - If `sinceMsgId` is provided, only includes messages strictly after that message (delta sync when returning to a previously used agent).
 * - Otherwise includes the full transcript (trimmed from oldest if exceeding `maxChars`).
 */
export function formatHandoffContext(
  messages: readonly Message[],
  opts: { sinceMsgId?: string; maxChars?: number } = {},
): string {
  const maxChars = opts.maxChars ?? 24_000;
  let slice: readonly Message[] = messages;
  let isDelta = false;

  if (opts.sinceMsgId) {
    const idx = messages.findIndex((m) => m.id === opts.sinceMsgId);
    if (idx >= 0) {
      slice = messages.slice(idx + 1);
      isDelta = true;
    }
  }

  const lines: string[] = [];
  for (const m of slice) {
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
        else if (b.type === 'tool_call') {
          const inp = typeof b.input === 'string' ? b.input : JSON.stringify(b.input ?? {});
          parts.push(`[ToolCall ${b.name}: ${inp.slice(0, 200)}]`);
        }
      }
      if (parts.length > 0) {
        const tag = m.runtime ? `Assistant (${m.runtime}${m.model ? `/${m.model}` : ''})` : 'Assistant';
        lines.push(`[${tag}]: ${parts.join('\n')}`);
      }
    } else if (m.role === 'tool') {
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
