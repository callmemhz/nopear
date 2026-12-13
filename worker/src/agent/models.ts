// Pure TypeScript multi-provider LLM runtime (`anthropic-messages` + `openai-completions` + scripted test providers).
// Replaces @earendil-works/pi-ai & ModelRuntime with zero black-box dependencies while remaining 100% compatible
// with existing ~/.nopear/agent/models.json, auth.json, OpenRouter Free sync, and environment API keys.
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  applyApiProviderPatches,
  BUILTIN_API_PROVIDER_PRESETS,
  toApiProviderView,
  type AccountApiProviderPatch,
  type AccountApiProviderSecret,
  type AccountApiProviderView,
  type ModelInfo,
  type ThinkingLevel,
} from '@nopear/protocol';
import type { WorkerConfig } from '../config';
import { maybeRegisterFaux } from './faux';

export type ModelApiKind = 'anthropic-messages' | 'openai-completions' | 'openai-responses' | 'custom';

export interface RegisteredModel {
  provider: string;
  providerName?: string;
  id: string;
  name: string;
  api: ModelApiKind;
  baseUrl: string;
  apiKey?: string;
  hasAuth: boolean;
  reasoning: boolean;
  input: Array<'text' | 'image'>;
  contextWindow: number;
  maxTokens: number;
  headers?: Record<string, string>;
  thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null>>;
}

export type LlmContentPart =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string; signature?: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'toolCall'; id: string; name: string; arguments: Record<string, unknown> };

export interface LlmUsage {
  input: number;
  output: number;
  cost?: { total: number };
}

export interface LlmAssistantOutput {
  role: 'assistant';
  content: LlmContentPart[];
  stopReason: 'stop' | 'toolUse' | 'length' | 'error' | 'aborted';
  errorMessage?: string;
  provider?: string;
  model?: string;
  usage?: LlmUsage;
  timestamp?: number;
}

export type LlmMessage =
  | { role: 'user'; content: string | LlmContentPart[]; timestamp?: number }
  | LlmAssistantOutput
  | {
      role: 'toolResult';
      toolCallId: string;
      toolName: string;
      content: LlmContentPart[];
      isError?: boolean;
      timestamp?: number;
    };

export interface LlmToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface LlmContext {
  systemPrompt?: string;
  messages: LlmMessage[];
  tools?: LlmToolSpec[];
}

export interface LlmStreamOptions {
  maxTokens?: number;
  reasoning?: ThinkingLevel;
  toolChoice?: unknown;
  sessionId?: string;
  signal?: AbortSignal;
}

export type LlmStreamEvent =
  | { type: 'thinking_delta'; contentIndex: number; delta: string; partial: LlmAssistantOutput }
  | { type: 'text_delta'; contentIndex: number; delta: string; partial: LlmAssistantOutput }
  | { type: 'text_end'; contentIndex: number; content: string; partial: LlmAssistantOutput }
  | { type: 'toolcall_start'; contentIndex: number; partial: LlmAssistantOutput }
  | {
      type: 'toolcall_end';
      contentIndex: number;
      toolCall: Extract<LlmContentPart, { type: 'toolCall' }>;
      partial: LlmAssistantOutput;
    }
  | { type: 'done'; message: LlmAssistantOutput }
  | { type: 'error'; reason: 'error' | 'aborted'; error: { errorMessage: string; stopReason: 'error' | 'aborted' } };

export interface CustomProviderDriver {
  provider: string;
  models: Array<{
    id: string;
    name?: string;
    reasoning?: boolean;
    input?: Array<'text' | 'image'>;
    contextWindow?: number;
    maxTokens?: number;
  }>;
  stream: (model: RegisteredModel, context: LlmContext, options?: LlmStreamOptions) => AsyncIterable<LlmStreamEvent>;
}

interface RawModelsJson {
  providers?: Record<
    string,
    {
      baseUrl?: string;
      api?: string;
      apiKey?: string;
      headers?: Record<string, string>;
      models?: Array<{
        id?: string;
        name?: string;
        reasoning?: boolean;
        input?: Array<'text' | 'image'>;
        contextWindow?: number;
        maxTokens?: number;
        thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null>>;
      }>;
    }
  >;
}

const THINKING_BUDGETS: Record<ThinkingLevel, number> = {
  off: 0,
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 16_384,
  xhigh: 31_999,
  max: 64_000,
};

function isEnvVarPlaceholder(raw: string): boolean {
  return /^[A-Z][A-Z0-9_]{2,}$/.test(raw);
}

function resolveApiKey(
  rawKey: string | undefined,
  providerId: string,
  authMap: Record<string, string>,
  env: NodeJS.ProcessEnv,
): { apiKey?: string; hasAuth: boolean } {
  const trimmed = rawKey?.trim() ?? '';
  if (trimmed) {
    if (isEnvVarPlaceholder(trimmed)) {
      const fromEnv = env[trimmed]?.trim();
      if (fromEnv) return { apiKey: fromEnv, hasAuth: true };
      const fromAuth = authMap[providerId]?.trim();
      if (fromAuth) return { apiKey: fromAuth, hasAuth: true };
      return { apiKey: undefined, hasAuth: false };
    }
    return { apiKey: trimmed, hasAuth: true };
  }
  const fromAuth = authMap[providerId]?.trim();
  if (fromAuth) return { apiKey: fromAuth, hasAuth: true };
  const envGuess = env[`${providerId.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`]?.trim();
  if (envGuess) return { apiKey: envGuess, hasAuth: true };
  return { apiKey: undefined, hasAuth: false };
}

async function readJsonSafe<T>(path: string): Promise<T | null> {
  if (!path || !existsSync(path)) return null;
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch {
    return null;
  }
}

function extractAuthKeys(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string' && v.trim()) {
      out[k] = v.trim();
    } else if (v && typeof v === 'object') {
      const obj = v as Record<string, unknown>;
      const key = obj.key ?? obj.apiKey ?? obj.token ?? obj.accessToken;
      if (typeof key === 'string' && key.trim()) out[k] = key.trim();
    }
  }
  return out;
}

export class ModelRuntime {
  private fileModels: RegisteredModel[] = [];
  private accountProviders: AccountApiProviderSecret[] = [];
  private localCandidateSecrets: AccountApiProviderSecret[] = [];
  private readonly customDrivers = new Map<string, CustomProviderDriver>();

  constructor(
    private readonly opts: {
      authPaths: string[];
      modelsPaths: string[];
      accountProvidersPath?: string;
      env?: NodeJS.ProcessEnv;
    },
  ) {}

  static async create(opts: {
    authPath: string;
    modelsPath: string;
    agentDir?: string;
    env?: NodeJS.ProcessEnv;
  }): Promise<ModelRuntime> {
    const authPaths = [...new Set([opts.agentDir ? join(opts.agentDir, 'auth.json') : '', opts.authPath].filter(Boolean))];
    const modelsPaths = [...new Set([opts.agentDir ? join(opts.agentDir, 'models.json') : '', opts.modelsPath].filter(Boolean))];
    const accountProvidersPath = opts.agentDir ? join(opts.agentDir, 'account-providers.json') : undefined;
    const rt = new ModelRuntime({ authPaths, modelsPaths, accountProvidersPath, env: opts.env });
    if (accountProvidersPath && existsSync(accountProvidersPath)) {
      const cached = await readJsonSafe<AccountApiProviderSecret[]>(accountProvidersPath);
      if (Array.isArray(cached)) rt.accountProviders = cached;
    }
    await rt.refresh();
    return rt;
  }

  registerNativeProvider(driver: CustomProviderDriver): void {
    this.customDrivers.set(driver.provider, driver);
  }

  getAccountProvidersSecrets(): AccountApiProviderSecret[] {
    return this.accountProviders.map((p) => ({ ...p, models: [...p.models] }));
  }

  getAccountProvidersView(): AccountApiProviderView[] {
    return this.accountProviders.map(toApiProviderView);
  }

  getLocalCandidatesView(): AccountApiProviderView[] {
    const existingAccountWithKey = new Set(
      this.accountProviders.filter((p) => p.apiKey.trim()).map((p) => p.id),
    );
    return this.localCandidateSecrets
      .filter((p) => !existingAccountWithKey.has(p.id))
      .map(toApiProviderView);
  }

  async setAccountProviders(providers: AccountApiProviderSecret[] | undefined): Promise<void> {
    this.accountProviders = Array.isArray(providers)
      ? providers.map((p) => ({ ...p, models: Array.isArray(p.models) ? [...p.models] : [] }))
      : [];
    await this.persistAccountProvidersCache();
    await this.refresh();
  }

  async patchAccountProviders(
    patches: readonly AccountApiProviderPatch[],
    importLocalIds?: readonly string[],
  ): Promise<{ accountProviders: AccountApiProviderView[]; exportedSecrets: AccountApiProviderSecret[] }> {
    const allPatches: AccountApiProviderPatch[] = [...patches];
    if (importLocalIds && importLocalIds.length > 0) {
      const wanted = new Set(importLocalIds.map((x) => x.trim().toLowerCase()));
      for (const loc of this.localCandidateSecrets) {
        if (!wanted.has(loc.id)) continue;
        allPatches.unshift({
          id: loc.id,
          name: loc.name,
          api: loc.api,
          baseUrl: loc.baseUrl,
          apiKey: loc.apiKey,
          enabled: true,
          models: loc.models,
        });
      }
    }
    this.accountProviders = applyApiProviderPatches(this.accountProviders, allPatches);
    await this.persistAccountProvidersCache();
    await this.refresh();
    return {
      accountProviders: this.getAccountProvidersView(),
      exportedSecrets: this.getAccountProvidersSecrets(),
    };
  }

  private async persistAccountProvidersCache(): Promise<void> {
    const p = this.opts.accountProvidersPath;
    if (!p) return;
    try {
      await mkdir(dirname(p), { recursive: true });
      const tmp = `${p}.tmp`;
      await writeFile(tmp, `${JSON.stringify(this.accountProviders, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      await rename(tmp, p);
    } catch {
      // Non-fatal cache write
    }
  }

  async refresh(): Promise<void> {
    const env = this.opts.env ?? process.env;
    const authMap: Record<string, string> = {};
    for (const ap of this.opts.authPaths) {
      Object.assign(authMap, extractAuthKeys(await readJsonSafe<unknown>(ap)));
    }

    const mergedProviders: NonNullable<RawModelsJson['providers']> = {};
    for (const mp of this.opts.modelsPaths) {
      const parsed = await readJsonSafe<RawModelsJson>(mp);
      if (parsed?.providers && typeof parsed.providers === 'object') {
        for (const [pid, pcfg] of Object.entries(parsed.providers)) {
          mergedProviders[pid] = pcfg;
        }
      }
    }

    // Snapshot local credentialed candidates (excluding openrouter-free synthetic group; mapped to `openrouter` if env key exists)
    const localDetected = new Map<string, AccountApiProviderSecret>();
    const envOpenRouterKey =
      env.OPENROUTER_API_KEY?.trim() ||
      authMap['openrouter']?.trim() ||
      authMap['openrouter-free']?.trim() ||
      (() => {
        const rawOr = mergedProviders['openrouter-free']?.apiKey?.trim() ?? '';
        return rawOr && !isEnvVarPlaceholder(rawOr) ? rawOr : '';
      })();
    if (envOpenRouterKey) {
      const orPreset = BUILTIN_API_PROVIDER_PRESETS.find((x) => x.id === 'openrouter')!;
      localDetected.set('openrouter', {
        id: 'openrouter',
        name: orPreset.name,
        api: orPreset.api,
        baseUrl: orPreset.baseUrl,
        apiKey: envOpenRouterKey,
        enabled: true,
        models: [...orPreset.defaultModels],
      });
    }

    for (const [providerId, pcfg] of Object.entries(mergedProviders)) {
      if (!pcfg || typeof pcfg !== 'object' || providerId === 'openrouter-free') continue;
      const api: ModelApiKind = pcfg.api === 'anthropic-messages' ? 'anthropic-messages' : 'openai-completions';
      const baseUrl = (pcfg.baseUrl ?? '').trim().replace(/\/+$/, '');
      if (!baseUrl) continue;
      const { apiKey, hasAuth } = resolveApiKey(pcfg.apiKey, providerId, authMap, env);
      if (hasAuth && apiKey) {
        const id = providerId.toLowerCase();
        const preset = BUILTIN_API_PROVIDER_PRESETS.find((x) => x.id === id);
        localDetected.set(id, {
          id,
          name: preset?.name ?? providerId,
          api,
          baseUrl,
          apiKey,
          enabled: true,
          models: (pcfg.models ?? [])
            .filter((m): m is NonNullable<typeof m> & { id: string } => Boolean(m?.id))
            .map((m) => ({
              id: m.id,
              ...(m.name ? { name: m.name } : {}),
              ...(m.reasoning !== undefined ? { reasoning: Boolean(m.reasoning) } : {}),
              ...(m.input ? { input: m.input } : {}),
              ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
              ...(m.maxTokens ? { maxTokens: m.maxTokens } : {}),
            })),
        });
      }
    }

    for (const [pid, envKey] of [
      ['anthropic', 'ANTHROPIC_API_KEY'],
      ['openai', 'OPENAI_API_KEY'],
      ['deepseek', 'DEEPSEEK_API_KEY'],
    ] as const) {
      if (localDetected.has(pid)) continue;
      const k = env[envKey]?.trim() || authMap[pid]?.trim();
      if (!k) continue;
      const preset = BUILTIN_API_PROVIDER_PRESETS.find((x) => x.id === pid)!;
      localDetected.set(pid, {
        id: pid,
        name: preset.name,
        api: preset.api,
        baseUrl: preset.baseUrl,
        apiKey: k,
        enabled: true,
        models: [...preset.defaultModels],
      });
    }
    this.localCandidateSecrets = [...localDetected.values()];

    // Account-level providers take top precedence across all machines of the user's account!
    const accountById = new Map<string, AccountApiProviderSecret>();
    for (const ap of this.accountProviders) {
      accountById.set(ap.id.toLowerCase(), ap);
    }
    const accountOpenRouter = accountById.get('openrouter');
    const sharedOpenRouterKey =
      (accountOpenRouter && accountOpenRouter.enabled && accountOpenRouter.apiKey.trim()) || envOpenRouterKey || '';

    const loaded: RegisteredModel[] = [];
    const seenModelKey = new Set<string>();
    const pushLoaded = (m: RegisteredModel) => {
      const k = `${m.provider}/${m.id}`;
      if (seenModelKey.has(k)) return;
      seenModelKey.add(k);
      loaded.push(m);
    };

    // 1) Materialize enabled Account Providers first
    for (const ap of this.accountProviders) {
      if (!ap.enabled) continue;
      const hasAuth = Boolean(ap.apiKey && ap.apiKey.trim());
      const preset = BUILTIN_API_PROVIDER_PRESETS.find((x) => x.id === ap.id);
      const effectiveModels = ap.models.length > 0 ? ap.models : (preset?.defaultModels ?? []);
      for (const m of effectiveModels) {
        if (!m?.id) continue;
        pushLoaded({
          provider: ap.id,
          providerName: ap.name || ap.id,
          id: m.id,
          name: m.name?.trim() || m.id,
          api: ap.api,
          baseUrl: ap.baseUrl.replace(/\/+$/, ''),
          apiKey: hasAuth ? ap.apiKey.trim() : undefined,
          hasAuth,
          reasoning: Boolean(m.reasoning),
          input: Array.isArray(m.input) && m.input.length > 0 ? m.input : ['text'],
          contextWindow: typeof m.contextWindow === 'number' && m.contextWindow > 0 ? m.contextWindow : 128_000,
          maxTokens: typeof m.maxTokens === 'number' && m.maxTokens > 0 ? m.maxTokens : 16_384,
        });
      }
    }

    // 2) Load local models.json (inheriting account OpenRouter key for `openrouter-free` automatically!)
    for (const [providerId, pcfg] of Object.entries(mergedProviders)) {
      if (!pcfg || typeof pcfg !== 'object') continue;
      const acctOverride = accountById.get(providerId.toLowerCase());
      if (acctOverride && !acctOverride.enabled) continue;
      const api: ModelApiKind =
        acctOverride?.api ??
        (pcfg.api === 'anthropic-messages'
          ? 'anthropic-messages'
          : pcfg.api === 'openai-responses'
            ? 'openai-responses'
            : 'openai-completions');
      const baseUrl = (acctOverride?.baseUrl ?? pcfg.baseUrl ?? '').trim().replace(/\/+$/, '');
      if (!baseUrl) continue;

      let resolved = resolveApiKey(pcfg.apiKey, providerId, authMap, env);
      if (acctOverride?.apiKey?.trim()) {
        resolved = { apiKey: acctOverride.apiKey.trim(), hasAuth: true };
      } else if (providerId === 'openrouter-free' && sharedOpenRouterKey) {
        resolved = { apiKey: sharedOpenRouterKey, hasAuth: true };
      }

      for (const m of pcfg.models ?? []) {
        if (!m?.id) continue;
        pushLoaded({
          provider: providerId,
          id: m.id,
          name: m.name?.trim() || m.id,
          api,
          baseUrl,
          apiKey: resolved.apiKey,
          hasAuth: resolved.hasAuth,
          reasoning: Boolean(m.reasoning),
          input: Array.isArray(m.input) && m.input.length > 0 ? m.input : ['text'],
          contextWindow: typeof m.contextWindow === 'number' && m.contextWindow > 0 ? m.contextWindow : 128_000,
          maxTokens: typeof m.maxTokens === 'number' && m.maxTokens > 0 ? m.maxTokens : 16_384,
          ...(pcfg.headers ? { headers: pcfg.headers } : {}),
          ...(m.thinkingLevelMap ? { thinkingLevelMap: m.thinkingLevelMap } : {}),
        });
      }
    }

    // Auto-discover standard env API keys if not already configured in models.json
    const builtins: Array<{
      provider: string;
      envKey: string;
      api: ModelApiKind;
      baseUrl: string;
      models: Array<{ id: string; name: string; reasoning: boolean; input: Array<'text' | 'image'>; contextWindow: number; maxTokens: number }>;
    }> = [
      {
        provider: 'anthropic',
        envKey: 'ANTHROPIC_API_KEY',
        api: 'anthropic-messages',
        baseUrl: 'https://api.anthropic.com',
        models: [
          { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', reasoning: true, input: ['text', 'image'], contextWindow: 200_000, maxTokens: 64_000 },
          { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', reasoning: true, input: ['text', 'image'], contextWindow: 200_000, maxTokens: 64_000 },
        ],
      },
      {
        provider: 'openai',
        envKey: 'OPENAI_API_KEY',
        api: 'openai-completions',
        baseUrl: 'https://api.openai.com/v1',
        models: [
          { id: 'gpt-5', name: 'GPT-5', reasoning: true, input: ['text', 'image'], contextWindow: 272_000, maxTokens: 64_000 },
          { id: 'gpt-4.1', name: 'GPT-4.1', reasoning: false, input: ['text', 'image'], contextWindow: 1_000_000, maxTokens: 32_768 },
        ],
      },
      {
        provider: 'deepseek',
        envKey: 'DEEPSEEK_API_KEY',
        api: 'openai-completions',
        baseUrl: 'https://api.deepseek.com/v1',
        models: [
          { id: 'deepseek-chat', name: 'DeepSeek V3', reasoning: false, input: ['text'], contextWindow: 128_000, maxTokens: 8192 },
          { id: 'deepseek-reasoner', name: 'DeepSeek R1', reasoning: true, input: ['text'], contextWindow: 128_000, maxTokens: 32_768 },
        ],
      },
    ];

    for (const b of builtins) {
      if (mergedProviders[b.provider]) continue;
      const key = env[b.envKey]?.trim() || authMap[b.provider]?.trim();
      if (!key) continue;
      for (const m of b.models) {
        pushLoaded({
          provider: b.provider,
          id: m.id,
          name: m.name,
          api: b.api,
          baseUrl: b.baseUrl,
          apiKey: key,
          hasAuth: true,
          reasoning: m.reasoning,
          input: m.input,
          contextWindow: m.contextWindow,
          maxTokens: m.maxTokens,
        });
      }
    }

    this.fileModels = loaded;
  }

  getAvailableSnapshot(): RegisteredModel[] {
    const custom: RegisteredModel[] = [];
    for (const d of this.customDrivers.values()) {
      for (const m of d.models) {
        custom.push({
          provider: d.provider,
          id: m.id,
          name: m.name || m.id,
          api: 'custom',
          baseUrl: '',
          hasAuth: true,
          reasoning: m.reasoning ?? true,
          input: m.input ?? ['text', 'image'],
          contextWindow: m.contextWindow ?? 200_000,
          maxTokens: m.maxTokens ?? 32_768,
        });
      }
    }
    // Authenticated models come first so default model selection always picks a runnable credentialed model
    const authed = this.fileModels.filter((m) => m.hasAuth);
    const unauthed = this.fileModels.filter((m) => !m.hasAuth);
    return [...custom, ...authed, ...unauthed];
  }

  async getAvailable(): Promise<RegisteredModel[]> {
    return this.getAvailableSnapshot();
  }

  getModel(provider: string, modelId: string): RegisteredModel | undefined {
    return this.getAvailableSnapshot().find((m) => m.provider === provider && m.id === modelId);
  }

  streamSimple(
    model: RegisteredModel,
    context: LlmContext,
    options?: LlmStreamOptions,
  ): AsyncIterable<LlmStreamEvent> {
    if (model.api === 'custom') {
      const driver = this.customDrivers.get(model.provider);
      if (!driver) {
        return singleErrorStream(`Unknown custom provider: ${model.provider}`);
      }
      return driver.stream(model, context, options);
    }
    if (!model.apiKey) {
      return singleErrorStream(
        `模型 ${model.provider}/${model.id} 尚未配置可用的 API Key（请在「设置 → NoPear API 模型密钥」中配置，配置后自动跟随账号同步）`,
      );
    }
    if (model.api === 'anthropic-messages') {
      return streamAnthropicMessages(model, context, options);
    }
    if (model.api === 'openai-responses') {
      return streamOpenAiResponses(model, context, options);
    }
    return streamOpenAiCompletions(model, context, options);
  }

  async probeChannelModels(args: { baseUrl: string; apiKey?: string; providerId?: string }): Promise<string[]> {
    const cleanBase = (args.baseUrl ?? '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\/.+/i.test(cleanBase)) throw new Error('请先填写有效的渠道 Base URL（以 http:// 或 https:// 开头）');
    let key = (args.apiKey ?? '').trim();
    if (!key && args.providerId) {
      const existing = this.accountProviders.find((p) => p.id === args.providerId);
      if (existing?.apiKey) key = existing.apiKey.trim();
    }
    if (!key) throw new Error('请先填写渠道 API Key');
    const url = /\/v\d+$/.test(cleanBase) ? `${cleanBase}/models` : `${cleanBase}/v1/models`;
    const res = await fetch(url, {
      headers: {
        accept: 'application/json',
        Authorization: `Bearer ${key}`,
        'x-api-key': key,
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(formatHttpApiError(res.status, res.statusText, errText));
    }
    const json = (await res.json()) as { data?: Array<{ id?: unknown }> };
    const ids = (Array.isArray(json?.data) ? json.data : [])
      .map((m) => (typeof m?.id === 'string' ? m.id.trim() : ''))
      .filter(Boolean);
    return [...new Set(ids)].sort((a, b) => a.localeCompare(b));
  }

  async completeSimple(
    model: RegisteredModel,
    context: LlmContext,
    options?: LlmStreamOptions,
  ): Promise<LlmAssistantOutput> {
    let last: LlmAssistantOutput = {
      role: 'assistant',
      content: [],
      stopReason: 'stop',
      provider: model.provider,
      model: model.id,
    };
    for await (const ev of this.streamSimple(model, context, options)) {
      if (ev.type === 'done') {
        return ev.message;
      }
      if (ev.type === 'error') {
        return {
          role: 'assistant',
          content: last.content,
          stopReason: ev.reason,
          errorMessage: ev.error.errorMessage,
          provider: model.provider,
          model: model.id,
        };
      }
      if ('partial' in ev) {
        last = ev.partial;
      }
    }
    return last;
  }
}

function singleErrorStream(message: string, reason: 'error' | 'aborted' = 'error'): AsyncIterable<LlmStreamEvent> {
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: 'error', reason, error: { errorMessage: message, stopReason: reason } };
    },
  };
}

// ---------------- SSE Line Reader ----------------

async function* readSseEvents(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<{ event: string; data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let eventName = '';
  let dataLines: string[] = [];

  try {
    while (true) {
      if (signal?.aborted) throw new Error('aborted');
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).replace(/\r$/, '');
        buffer = buffer.slice(nl + 1);
        if (line === '') {
          if (dataLines.length > 0) {
            yield { event: eventName, data: dataLines.join('\n') };
            dataLines = [];
          }
          eventName = '';
        } else if (line.startsWith('event:')) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
    }
    if (dataLines.length > 0) {
      yield { event: eventName, data: dataLines.join('\n') };
    }
  } finally {
    reader.releaseLock();
  }
}

function parseToolJsonSafe(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    const v = JSON.parse(trimmed);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : { value: v };
  } catch {
    return {};
  }
}

export function formatHttpApiError(status: number, statusText: string, errText: string): string {
  const trimmed = errText.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as {
        error?: { message?: unknown; metadata?: { raw?: unknown; provider_name?: unknown } } | string;
        message?: unknown;
      };
      if (typeof parsed.error === 'string' && parsed.error.trim()) {
        return `HTTP ${status}: ${parsed.error.trim()}`;
      }
      if (parsed.error && typeof parsed.error === 'object') {
        const rawMeta = typeof parsed.error.metadata?.raw === 'string' ? parsed.error.metadata.raw.trim() : '';
        const providerName =
          typeof parsed.error.metadata?.provider_name === 'string' ? parsed.error.metadata.provider_name.trim() : '';
        const msg = typeof parsed.error.message === 'string' ? parsed.error.message.trim() : '';
        if (rawMeta) {
          const prefix = providerName ? `[${providerName}] ` : '';
          return `HTTP ${status}: ${prefix}${rawMeta}`;
        }
        if (msg) return `HTTP ${status}: ${msg}`;
      }
      if (typeof parsed.message === 'string' && parsed.message.trim()) {
        return `HTTP ${status}: ${parsed.message.trim()}`;
      }
    } catch {
      // Fall through to plain text slice
    }
  }
  return `HTTP ${status}: ${trimmed.slice(0, 500) || statusText}`;
}

// ---------------- Anthropic Messages Streaming Adapter ----------------

function buildAnthropicMessagesPayload(
  model: RegisteredModel,
  context: LlmContext,
  options?: LlmStreamOptions,
): Record<string, unknown> {
  const outMessages: Array<{ role: 'user' | 'assistant'; content: unknown[] }> = [];

  const pushRoleBlock = (role: 'user' | 'assistant', blocks: unknown[]) => {
    if (blocks.length === 0) return;
    const prev = outMessages[outMessages.length - 1];
    if (prev && prev.role === role) {
      prev.content.push(...blocks);
    } else {
      outMessages.push({ role, content: [...blocks] });
    }
  };

  for (const m of context.messages) {
    if (m.role === 'user') {
      if (typeof m.content === 'string') {
        if (m.content) pushRoleBlock('user', [{ type: 'text', text: m.content }]);
      } else {
        const blocks: unknown[] = [];
        for (const p of m.content) {
          if (p.type === 'text' && p.text) blocks.push({ type: 'text', text: p.text });
          else if (p.type === 'image') {
            blocks.push({
              type: 'image',
              source: { type: 'base64', media_type: p.mimeType, data: p.data },
            });
          }
        }
        if (blocks.length > 0 && !blocks.some((b) => (b as { type?: string }).type === 'text')) {
          blocks.unshift({ type: 'text', text: '(attached image)' });
        }
        pushRoleBlock('user', blocks);
      }
    } else if (m.role === 'assistant') {
      const blocks: unknown[] = [];
      for (const p of m.content) {
        if (p.type === 'thinking' && p.signature && p.thinking) {
          blocks.push({ type: 'thinking', thinking: p.thinking, signature: p.signature });
        } else if (p.type === 'text' && p.text) {
          blocks.push({ type: 'text', text: p.text });
        } else if (p.type === 'toolCall') {
          blocks.push({
            type: 'tool_use',
            id: p.id,
            name: p.name,
            input: p.arguments ?? {},
          });
        }
      }
      pushRoleBlock('assistant', blocks);
    } else if (m.role === 'toolResult') {
      const contentParts: unknown[] = [];
      for (const p of m.content) {
        if (p.type === 'text') contentParts.push({ type: 'text', text: p.text });
        else if (p.type === 'image') {
          contentParts.push({
            type: 'image',
            source: { type: 'base64', media_type: p.mimeType, data: p.data },
          });
        }
      }
      pushRoleBlock('user', [
        {
          type: 'tool_result',
          tool_use_id: m.toolCallId,
          content: contentParts.length > 0 ? contentParts : '',
          ...(m.isError ? { is_error: true } : {}),
        },
      ]);
    }
  }

  let maxTokens = options?.maxTokens ?? model.maxTokens ?? 16_384;
  const level = options?.reasoning;
  const mappedLevel = level && model.thinkingLevelMap ? model.thinkingLevelMap[level] : level;
  const thinkingActive = Boolean(model.reasoning && level && level !== 'off' && mappedLevel !== null);
  let thinkingParam: Record<string, unknown> | undefined;

  if (thinkingActive && level) {
    const budget = THINKING_BUDGETS[level] ?? 8192;
    if (maxTokens <= budget) {
      maxTokens = Math.min(model.maxTokens || budget + 8192, budget + 8192);
    }
    const clampedBudget = Math.min(budget, Math.max(1024, maxTokens - 1024));
    if (maxTokens > clampedBudget) {
      thinkingParam = { type: 'enabled', budget_tokens: clampedBudget };
    }
  }

  const body: Record<string, unknown> = {
    model: model.id,
    max_tokens: maxTokens,
    stream: true,
    messages: outMessages,
  };
  if (context.systemPrompt) {
    body.system = context.systemPrompt;
  }
  if (context.tools && context.tools.length > 0) {
    body.tools = context.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
    }));
  }
  if (thinkingParam) {
    body.thinking = thinkingParam;
  }
  return body;
}

async function* streamAnthropicMessages(
  model: RegisteredModel,
  context: LlmContext,
  options?: LlmStreamOptions,
): AsyncGenerator<LlmStreamEvent> {
  const output: LlmAssistantOutput = {
    role: 'assistant',
    content: [],
    stopReason: 'stop',
    provider: model.provider,
    model: model.id,
    usage: { input: 0, output: 0 },
  };

  try {
    const url = model.baseUrl.endsWith('/v1') ? `${model.baseUrl}/messages` : `${model.baseUrl}/v1/messages`;
    const apiKey = model.apiKey!;
    const isOAuth = apiKey.includes('sk-ant-oat');
    const betas = ['fine-grained-tool-streaming-2025-05-14', 'interleaved-thinking-2025-05-14'];
    if (isOAuth) betas.unshift('claude-code-20250219', 'oauth-2025-04-20');

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'anthropic-version': '2023-06-01',
      'anthropic-beta': betas.join(','),
      ...(isOAuth ? { Authorization: `Bearer ${apiKey}` } : { 'x-api-key': apiKey }),
      ...(model.headers ?? {}),
    };

    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(buildAnthropicMessagesPayload(model, context, options)),
      signal: options?.signal,
    });

    if (!res.ok || !res.body) {
      const errText = await res.text().catch(() => '');
      throw new Error(formatHttpApiError(res.status, res.statusText, errText));
    }

    const blockSlotByRawIdx = new Map<number, number>();
    const partialJsonBySlot = new Map<number, string>();

    for await (const sse of readSseEvents(res.body, options?.signal)) {
      if (!sse.data || sse.data === '[DONE]') continue;
      let ev: Record<string, any>;
      try {
        ev = JSON.parse(sse.data) as Record<string, any>;
      } catch {
        continue;
      }

      if (ev.type === 'error') {
        throw new Error(ev.error?.message || JSON.stringify(ev.error || ev));
      }

      if (ev.type === 'message_start') {
        const u = ev.message?.usage;
        if (u && output.usage) {
          output.usage.input = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
          output.usage.output = u.output_tokens ?? 0;
        }
      } else if (ev.type === 'content_block_start' && ev.content_block) {
        const rawIdx = Number(ev.index ?? output.content.length);
        const cb = ev.content_block;
        if (cb.type === 'text') {
          const slot = output.content.length;
          output.content.push({ type: 'text', text: cb.text ?? '' });
          blockSlotByRawIdx.set(rawIdx, slot);
          if (cb.text) yield { type: 'text_delta', contentIndex: slot, delta: cb.text, partial: output };
        } else if (cb.type === 'thinking') {
          const slot = output.content.length;
          output.content.push({ type: 'thinking', thinking: cb.thinking ?? '', signature: cb.signature ?? '' });
          blockSlotByRawIdx.set(rawIdx, slot);
          if (cb.thinking) yield { type: 'thinking_delta', contentIndex: slot, delta: cb.thinking, partial: output };
        } else if (cb.type === 'tool_use') {
          const slot = output.content.length;
          const initialArgs = cb.input && typeof cb.input === 'object' && Object.keys(cb.input).length > 0 ? cb.input : {};
          output.content.push({ type: 'toolCall', id: String(cb.id ?? ''), name: String(cb.name ?? ''), arguments: initialArgs });
          blockSlotByRawIdx.set(rawIdx, slot);
          partialJsonBySlot.set(slot, '');
          yield { type: 'toolcall_start', contentIndex: slot, partial: output };
        }
      } else if (ev.type === 'content_block_delta' && ev.delta) {
        const slot = blockSlotByRawIdx.get(Number(ev.index));
        if (slot === undefined) continue;
        const part = output.content[slot];
        if (!part) continue;
        if (ev.delta.type === 'text_delta' && part.type === 'text' && typeof ev.delta.text === 'string') {
          part.text += ev.delta.text;
          yield { type: 'text_delta', contentIndex: slot, delta: ev.delta.text, partial: output };
        } else if (ev.delta.type === 'thinking_delta' && part.type === 'thinking' && typeof ev.delta.thinking === 'string') {
          part.thinking += ev.delta.thinking;
          yield { type: 'thinking_delta', contentIndex: slot, delta: ev.delta.thinking, partial: output };
        } else if (ev.delta.type === 'signature_delta' && part.type === 'thinking' && typeof ev.delta.signature === 'string') {
          part.signature = (part.signature ?? '') + ev.delta.signature;
        } else if (ev.delta.type === 'input_json_delta' && part.type === 'toolCall' && typeof ev.delta.partial_json === 'string') {
          partialJsonBySlot.set(slot, (partialJsonBySlot.get(slot) ?? '') + ev.delta.partial_json);
        }
      } else if (ev.type === 'content_block_stop') {
        const slot = blockSlotByRawIdx.get(Number(ev.index));
        if (slot === undefined) continue;
        const part = output.content[slot];
        if (!part) continue;
        if (part.type === 'text') {
          yield { type: 'text_end', contentIndex: slot, content: part.text, partial: output };
        } else if (part.type === 'toolCall') {
          const acc = partialJsonBySlot.get(slot) ?? '';
          if (acc.trim()) {
            part.arguments = parseToolJsonSafe(acc);
          }
          yield { type: 'toolcall_end', contentIndex: slot, toolCall: part, partial: output };
        }
      } else if (ev.type === 'message_delta') {
        const sr = ev.delta?.stop_reason;
        if (sr === 'tool_use') output.stopReason = 'toolUse';
        else if (sr === 'max_tokens') output.stopReason = 'length';
        else if (sr) output.stopReason = 'stop';
        if (ev.usage?.output_tokens != null && output.usage) {
          output.usage.output = ev.usage.output_tokens;
        }
      }
    }

    if (output.content.some((c) => c.type === 'toolCall')) {
      output.stopReason = 'toolUse';
    }
    yield { type: 'done', message: output };
  } catch (err) {
    const aborted = Boolean(options?.signal?.aborted);
    const reason = aborted ? 'aborted' : 'error';
    const msg = err instanceof Error ? err.message : String(err);
    yield { type: 'error', reason, error: { errorMessage: msg, stopReason: reason } };
  }
}

// ---------------- OpenAI-Compatible Chat Completions Streaming Adapter ----------------

function resolveOpenAiUrl(baseUrl: string): string {
  if (baseUrl.endsWith('/chat/completions')) return baseUrl;
  if (/\/v\d+$/.test(baseUrl)) return `${baseUrl}/chat/completions`;
  return `${baseUrl}/v1/chat/completions`;
}

function buildOpenAiPayload(
  model: RegisteredModel,
  context: LlmContext,
  options?: LlmStreamOptions,
): Record<string, unknown> {
  const messages: Array<Record<string, unknown>> = [];
  if (context.systemPrompt) {
    messages.push({ role: 'system', content: context.systemPrompt });
  }

  for (const m of context.messages) {
    if (m.role === 'user') {
      if (typeof m.content === 'string') {
        messages.push({ role: 'user', content: m.content });
      } else {
        const hasImage = m.content.some((p) => p.type === 'image');
        if (!hasImage) {
          const joined = m.content
            .filter((p): p is Extract<LlmContentPart, { type: 'text' }> => p.type === 'text')
            .map((p) => p.text)
            .join('\n');
          messages.push({ role: 'user', content: joined });
        } else {
          const parts: unknown[] = [];
          for (const p of m.content) {
            if (p.type === 'text' && p.text) parts.push({ type: 'text', text: p.text });
            else if (p.type === 'image') {
              parts.push({
                type: 'image_url',
                image_url: { url: `data:${p.mimeType};base64,${p.data}` },
              });
            }
          }
          messages.push({ role: 'user', content: parts });
        }
      }
    } else if (m.role === 'assistant') {
      const text = m.content
        .filter((p): p is Extract<LlmContentPart, { type: 'text' }> => p.type === 'text')
        .map((p) => p.text)
        .join('');
      const thinking = m.content
        .filter((p): p is Extract<LlmContentPart, { type: 'thinking' }> => p.type === 'thinking')
        .map((p) => p.thinking)
        .join('');
      const toolCalls = m.content
        .filter((p): p is Extract<LlmContentPart, { type: 'toolCall' }> => p.type === 'toolCall')
        .map((tc) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.arguments ?? {}),
          },
        }));
      const msgObj: Record<string, unknown> = {
        role: 'assistant',
        content: text || (toolCalls.length > 0 ? null : ''),
      };
      if (toolCalls.length > 0) msgObj.tool_calls = toolCalls;
      if (thinking && (model.provider.includes('deepseek') || model.id.includes('deepseek') || model.id.includes('reasoner'))) {
        msgObj.reasoning_content = thinking;
      }
      messages.push(msgObj);
    } else if (m.role === 'toolResult') {
      const text = m.content
        .filter((p): p is Extract<LlmContentPart, { type: 'text' }> => p.type === 'text')
        .map((p) => p.text)
        .join('\n');
      messages.push({
        role: 'tool',
        tool_call_id: m.toolCallId,
        content: text || (m.isError ? 'Tool failed' : 'OK'),
      });
    }
  }

  const body: Record<string, unknown> = {
    model: model.id,
    messages,
    stream: true,
    max_tokens: options?.maxTokens ?? model.maxTokens ?? 16_384,
  };

  if (context.tools && context.tools.length > 0) {
    body.tools = context.tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));
  }

  if (model.reasoning && options?.reasoning && options.reasoning !== 'off') {
    const effort =
      options.reasoning === 'minimal' || options.reasoning === 'low'
        ? 'low'
        : options.reasoning === 'medium'
          ? 'medium'
          : 'high';
    if (model.baseUrl.includes('openrouter.ai')) {
      body.reasoning = { effort };
    } else if (!model.id.includes('deepseek-reasoner')) {
      body.reasoning_effort = effort;
    }
  }

  return body;
}

async function* streamOpenAiCompletions(
  model: RegisteredModel,
  context: LlmContext,
  options?: LlmStreamOptions,
): AsyncGenerator<LlmStreamEvent> {
  const output: LlmAssistantOutput = {
    role: 'assistant',
    content: [],
    stopReason: 'stop',
    provider: model.provider,
    model: model.id,
    usage: { input: 0, output: 0 },
  };

  try {
    const url = resolveOpenAiUrl(model.baseUrl);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      Authorization: `Bearer ${model.apiKey!}`,
      ...(model.baseUrl.includes('openrouter.ai')
        ? { 'HTTP-Referer': 'https://nopear.dev', 'X-Title': 'NoPear' }
        : {}),
      ...(model.headers ?? {}),
    };

    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(buildOpenAiPayload(model, context, options)),
      signal: options?.signal,
    });

    if (!res.ok || !res.body) {
      const errText = await res.text().catch(() => '');
      throw new Error(formatHttpApiError(res.status, res.statusText, errText));
    }

    let thinkingSlot: number | null = null;
    let textSlot: number | null = null;
    const toolSlots = new Map<number, { slot: number; rawArgs: string }>();

    for await (const sse of readSseEvents(res.body, options?.signal)) {
      if (!sse.data || sse.data === '[DONE]') continue;
      let chunk: Record<string, any>;
      try {
        chunk = JSON.parse(sse.data) as Record<string, any>;
      } catch {
        continue;
      }

      if (chunk.error) {
        throw new Error(chunk.error?.message || JSON.stringify(chunk.error));
      }

      if (chunk.usage && output.usage) {
        output.usage.input = chunk.usage.prompt_tokens ?? output.usage.input;
        output.usage.output = chunk.usage.completion_tokens ?? output.usage.output;
      }

      const choice = chunk.choices?.[0];
      if (!choice) continue;
      const delta = choice.delta ?? {};

      const reasoningDelta =
        typeof delta.reasoning_content === 'string'
          ? delta.reasoning_content
          : typeof delta.reasoning === 'string'
            ? delta.reasoning
            : '';
      if (reasoningDelta) {
        if (thinkingSlot === null) {
          thinkingSlot = output.content.length;
          output.content.push({ type: 'thinking', thinking: '' });
        }
        const part = output.content[thinkingSlot] as Extract<LlmContentPart, { type: 'thinking' }>;
        part.thinking += reasoningDelta;
        yield { type: 'thinking_delta', contentIndex: thinkingSlot, delta: reasoningDelta, partial: output };
      }

      if (typeof delta.content === 'string' && delta.content.length > 0) {
        if (textSlot === null) {
          textSlot = output.content.length;
          output.content.push({ type: 'text', text: '' });
        }
        const part = output.content[textSlot] as Extract<LlmContentPart, { type: 'text' }>;
        part.text += delta.content;
        yield { type: 'text_delta', contentIndex: textSlot, delta: delta.content, partial: output };
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = Number(tc.index ?? 0);
          let entry = toolSlots.get(idx);
          if (!entry) {
            const slot = output.content.length;
            output.content.push({
              type: 'toolCall',
              id: String(tc.id ?? `call_${idx}`),
              name: String(tc.function?.name ?? ''),
              arguments: {},
            });
            entry = { slot, rawArgs: '' };
            toolSlots.set(idx, entry);
            yield { type: 'toolcall_start', contentIndex: slot, partial: output };
          } else {
            const part = output.content[entry.slot] as Extract<LlmContentPart, { type: 'toolCall' }>;
            if (tc.id && part.id.startsWith('call_')) part.id = String(tc.id);
            if (tc.function?.name && !part.name) part.name = String(tc.function.name);
          }
          if (typeof tc.function?.arguments === 'string') {
            entry.rawArgs += tc.function.arguments;
          }
        }
      }

      if (choice.finish_reason) {
        if (choice.finish_reason === 'tool_calls') output.stopReason = 'toolUse';
        else if (choice.finish_reason === 'length') output.stopReason = 'length';
        else output.stopReason = 'stop';
      }
    }

    if (textSlot !== null) {
      const part = output.content[textSlot] as Extract<LlmContentPart, { type: 'text' }>;
      yield { type: 'text_end', contentIndex: textSlot, content: part.text, partial: output };
    }

    for (const entry of toolSlots.values()) {
      const part = output.content[entry.slot] as Extract<LlmContentPart, { type: 'toolCall' }>;
      part.arguments = parseToolJsonSafe(entry.rawArgs);
      output.stopReason = 'toolUse';
      yield { type: 'toolcall_end', contentIndex: entry.slot, toolCall: part, partial: output };
    }

    yield { type: 'done', message: output };
  } catch (err) {
    const aborted = Boolean(options?.signal?.aborted);
    const reason = aborted ? 'aborted' : 'error';
    const msg = err instanceof Error ? err.message : String(err);
    yield { type: 'error', reason, error: { errorMessage: msg, stopReason: reason } };
  }
}

// ---------------- OpenAI Responses (`/v1/responses`) Streaming Adapter (Codex / GPT Reverse-Proxy Native) ----------------

function resolveOpenAiResponsesUrl(baseUrl: string): string {
  if (baseUrl.endsWith('/responses')) return baseUrl;
  if (/\/v\d+$/.test(baseUrl)) return `${baseUrl}/responses`;
  return `${baseUrl}/v1/responses`;
}

function buildOpenAiResponsesPayload(
  model: RegisteredModel,
  context: LlmContext,
  options?: LlmStreamOptions,
): Record<string, unknown> {
  const input: Array<Record<string, unknown>> = [];

  for (const m of context.messages) {
    if (m.role === 'user') {
      if (typeof m.content === 'string') {
        if (m.content) input.push({ role: 'user', content: m.content });
      } else {
        const parts: unknown[] = [];
        for (const p of m.content) {
          if (p.type === 'text' && p.text) parts.push({ type: 'input_text', text: p.text });
          else if (p.type === 'image') {
            parts.push({
              type: 'input_image',
              image_url: `data:${p.mimeType};base64,${p.data}`,
            });
          }
        }
        if (parts.length > 0) input.push({ role: 'user', content: parts });
      }
    } else if (m.role === 'assistant') {
      const text = m.content
        .filter((p): p is Extract<LlmContentPart, { type: 'text' }> => p.type === 'text')
        .map((p) => p.text)
        .join('');
      if (text) {
        input.push({
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text }],
        });
      }
      for (const p of m.content) {
        if (p.type === 'toolCall') {
          input.push({
            type: 'function_call',
            call_id: p.id,
            name: p.name,
            arguments: JSON.stringify(p.arguments ?? {}),
          });
        }
      }
    } else if (m.role === 'toolResult') {
      const text = m.content
        .filter((p): p is Extract<LlmContentPart, { type: 'text' }> => p.type === 'text')
        .map((p) => p.text)
        .join('\n');
      input.push({
        type: 'function_call_output',
        call_id: m.toolCallId,
        output: text || (m.isError ? 'Tool failed' : 'OK'),
      });
    }
  }

  const body: Record<string, unknown> = {
    model: model.id,
    input,
    stream: true,
    max_output_tokens: options?.maxTokens ?? model.maxTokens ?? 16_384,
  };

  if (context.systemPrompt) {
    body.instructions = context.systemPrompt;
  }

  if (context.tools && context.tools.length > 0) {
    body.tools = context.tools.map((t) => ({
      type: 'function',
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));
  }

  if (model.reasoning && options?.reasoning && options.reasoning !== 'off') {
    const effort =
      options.reasoning === 'minimal' || options.reasoning === 'low'
        ? 'low'
        : options.reasoning === 'medium'
          ? 'medium'
          : 'high';
    body.reasoning = { effort, summary: 'auto' };
  }

  return body;
}

async function* streamOpenAiResponses(
  model: RegisteredModel,
  context: LlmContext,
  options?: LlmStreamOptions,
): AsyncGenerator<LlmStreamEvent> {
  const output: LlmAssistantOutput = {
    role: 'assistant',
    content: [],
    stopReason: 'stop',
    provider: model.provider,
    model: model.id,
    usage: { input: 0, output: 0 },
  };

  try {
    const url = resolveOpenAiResponsesUrl(model.baseUrl);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      Authorization: `Bearer ${model.apiKey!}`,
      ...(model.headers ?? {}),
    };

    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(buildOpenAiResponsesPayload(model, context, options)),
      signal: options?.signal,
    });

    if (!res.ok || !res.body) {
      const errText = await res.text().catch(() => '');
      throw new Error(formatHttpApiError(res.status, res.statusText, errText));
    }

    let thinkingSlot: number | null = null;
    let textSlot: number | null = null;
    const fnByItemId = new Map<string, { slot: number; rawArgs: string; finalized: boolean }>();

    for await (const sse of readSseEvents(res.body, options?.signal)) {
      if (!sse.data || sse.data === '[DONE]') continue;
      let ev: Record<string, any>;
      try {
        ev = JSON.parse(sse.data) as Record<string, any>;
      } catch {
        continue;
      }

      const evType = String(ev.type || sse.event || '');
      if (evType === 'error' || evType === 'response.failed') {
        const errObj = ev.error ?? ev.response?.error;
        throw new Error(errObj?.message || JSON.stringify(errObj || ev));
      }

      if (evType === 'response.reasoning_summary_text.delta' || evType === 'response.reasoning_text.delta') {
        const delta = typeof ev.delta === 'string' ? ev.delta : '';
        if (delta) {
          if (thinkingSlot === null) {
            thinkingSlot = output.content.length;
            output.content.push({ type: 'thinking', thinking: '' });
          }
          const part = output.content[thinkingSlot] as Extract<LlmContentPart, { type: 'thinking' }>;
          part.thinking += delta;
          yield { type: 'thinking_delta', contentIndex: thinkingSlot, delta, partial: output };
        }
      } else if (evType === 'response.output_text.delta') {
        const delta = typeof ev.delta === 'string' ? ev.delta : '';
        if (delta) {
          if (textSlot === null) {
            textSlot = output.content.length;
            output.content.push({ type: 'text', text: '' });
          }
          const part = output.content[textSlot] as Extract<LlmContentPart, { type: 'text' }>;
          part.text += delta;
          yield { type: 'text_delta', contentIndex: textSlot, delta, partial: output };
        }
      } else if (evType === 'response.output_item.added' && ev.item?.type === 'function_call') {
        const itemId = String(ev.item.id ?? ev.item.call_id ?? `fc_${fnByItemId.size}`);
        const callId = String(ev.item.call_id ?? itemId);
        const slot = output.content.length;
        output.content.push({
          type: 'toolCall',
          id: callId,
          name: String(ev.item.name ?? ''),
          arguments: {},
        });
        fnByItemId.set(itemId, {
          slot,
          rawArgs: typeof ev.item.arguments === 'string' ? ev.item.arguments : '',
          finalized: false,
        });
        yield { type: 'toolcall_start', contentIndex: slot, partial: output };
      } else if (evType === 'response.function_call_arguments.delta') {
        const itemId = String(ev.item_id ?? '');
        const entry = fnByItemId.get(itemId);
        if (entry && typeof ev.delta === 'string') {
          entry.rawArgs += ev.delta;
        }
      } else if (evType === 'response.output_item.done' && ev.item?.type === 'function_call') {
        const itemId = String(ev.item.id ?? ev.item.call_id ?? '');
        let entry = fnByItemId.get(itemId);
        if (!entry) {
          const callId = String(ev.item.call_id ?? itemId ?? `fc_${fnByItemId.size}`);
          const slot = output.content.length;
          output.content.push({
            type: 'toolCall',
            id: callId,
            name: String(ev.item.name ?? ''),
            arguments: {},
          });
          entry = { slot, rawArgs: '', finalized: false };
          fnByItemId.set(itemId || callId, entry);
        }
        if (!entry.finalized) {
          const part = output.content[entry.slot] as Extract<LlmContentPart, { type: 'toolCall' }>;
          if (ev.item.call_id) part.id = String(ev.item.call_id);
          if (ev.item.name) part.name = String(ev.item.name);
          const finalRaw = typeof ev.item.arguments === 'string' && ev.item.arguments ? ev.item.arguments : entry.rawArgs;
          part.arguments = parseToolJsonSafe(finalRaw);
          entry.finalized = true;
          output.stopReason = 'toolUse';
          yield { type: 'toolcall_end', contentIndex: entry.slot, toolCall: part, partial: output };
        }
      } else if (evType === 'response.completed' && ev.response) {
        const u = ev.response.usage;
        if (u && output.usage) {
          output.usage.input = u.input_tokens ?? output.usage.input;
          output.usage.output = u.output_tokens ?? output.usage.output;
        }
        // Fallback if text or tool calls arrived only in completed snapshot
        if (Array.isArray(ev.response.output)) {
          for (const item of ev.response.output) {
            if (item?.type === 'message' && textSlot === null && Array.isArray(item.content)) {
              const joined = item.content
                .filter((c: any) => c?.type === 'output_text' && typeof c.text === 'string')
                .map((c: any) => c.text)
                .join('');
              if (joined) {
                textSlot = output.content.length;
                output.content.push({ type: 'text', text: joined });
                yield { type: 'text_delta', contentIndex: textSlot, delta: joined, partial: output };
              }
            }
          }
        }
      }
    }

    if (textSlot !== null) {
      const part = output.content[textSlot] as Extract<LlmContentPart, { type: 'text' }>;
      yield { type: 'text_end', contentIndex: textSlot, content: part.text, partial: output };
    }

    for (const entry of fnByItemId.values()) {
      if (!entry.finalized) {
        const part = output.content[entry.slot] as Extract<LlmContentPart, { type: 'toolCall' }>;
        part.arguments = parseToolJsonSafe(entry.rawArgs);
        entry.finalized = true;
        output.stopReason = 'toolUse';
        yield { type: 'toolcall_end', contentIndex: entry.slot, toolCall: part, partial: output };
      }
    }

    if (output.content.some((c) => c.type === 'toolCall')) {
      output.stopReason = 'toolUse';
    }
    yield { type: 'done', message: output };
  } catch (err) {
    const aborted = Boolean(options?.signal?.aborted);
    const reason = aborted ? 'aborted' : 'error';
    const msg = err instanceof Error ? err.message : String(err);
    yield { type: 'error', reason, error: { errorMessage: msg, stopReason: reason } };
  }
}

// ---------------- Exported Helpers Matching Previous `models.ts` API ----------------

export async function createModelRuntime(cfg: WorkerConfig): Promise<ModelRuntime> {
  const rt = await ModelRuntime.create({
    authPath: cfg.piAuthPath,
    modelsPath: cfg.piModelsPath,
    agentDir: cfg.agentDir,
  });
  maybeRegisterFaux(rt);
  return rt;
}

export const modelKey = (m: Pick<RegisteredModel, 'provider' | 'id'>): string => `${m.provider}/${m.id}`;

export async function listModels(rt: ModelRuntime): Promise<ModelInfo[]> {
  const models = await rt.getAvailable();
  return models.map((m) => ({
    id: modelKey(m),
    name: m.name || m.id,
    reasoning: Boolean(m.reasoning),
    ...(m.providerName ? { group: m.providerName } : {}),
  }));
}

export function resolveModel(rt: ModelRuntime, id: string): RegisteredModel | undefined {
  if (!id) return undefined;
  const i = id.indexOf('/');
  if (i > 0 && i < id.length - 1) {
    const exact = rt.getModel(id.slice(0, i), id.slice(i + 1));
    if (exact) return exact;
    const bare = id.slice(i + 1);
    return rt.getAvailableSnapshot().find((m) => m.hasAuth && m.id === bare);
  }
  return rt.getAvailableSnapshot().find((m) => m.hasAuth && m.id === id);
}
