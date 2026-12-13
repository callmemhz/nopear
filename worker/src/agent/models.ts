// Pure TypeScript multi-provider LLM runtime (`anthropic-messages` + `openai-completions` + scripted test providers).
// Replaces @earendil-works/pi-ai & ModelRuntime with zero black-box dependencies while remaining 100% compatible
// with existing ~/.nopear/agent/models.json, auth.json, OpenRouter Free sync, and environment API keys.
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ModelInfo, ThinkingLevel } from '@nopear/protocol';
import type { WorkerConfig } from '../config';
import { maybeRegisterFaux } from './faux';

export type ModelApiKind = 'anthropic-messages' | 'openai-completions' | 'custom';

export interface RegisteredModel {
  provider: string;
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
  private readonly customDrivers = new Map<string, CustomProviderDriver>();

  constructor(
    private readonly opts: {
      authPaths: string[];
      modelsPaths: string[];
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
    const rt = new ModelRuntime({ authPaths, modelsPaths, env: opts.env });
    await rt.refresh();
    return rt;
  }

  registerNativeProvider(driver: CustomProviderDriver): void {
    this.customDrivers.set(driver.provider, driver);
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

    const loaded: RegisteredModel[] = [];
    for (const [providerId, pcfg] of Object.entries(mergedProviders)) {
      if (!pcfg || typeof pcfg !== 'object') continue;
      const api: ModelApiKind = pcfg.api === 'anthropic-messages' ? 'anthropic-messages' : 'openai-completions';
      const baseUrl = (pcfg.baseUrl ?? '').trim().replace(/\/+$/, '');
      if (!baseUrl) continue;
      const { apiKey, hasAuth } = resolveApiKey(pcfg.apiKey, providerId, authMap, env);
      for (const m of pcfg.models ?? []) {
        if (!m?.id) continue;
        loaded.push({
          provider: providerId,
          id: m.id,
          name: m.name?.trim() || m.id,
          api,
          baseUrl,
          apiKey,
          hasAuth,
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
        loaded.push({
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
        `模型 ${model.provider}/${model.id} 尚未配置可用的 API Key（请在 ~/.nopear/agent/models.json、auth.json 或环境变量中配置密钥）`,
      );
    }
    if (model.api === 'anthropic-messages') {
      return streamAnthropicMessages(model, context, options);
    }
    return streamOpenAiCompletions(model, context, options);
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
      throw new Error(`HTTP ${res.status}: ${errText.slice(0, 500) || res.statusText}`);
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
      throw new Error(`HTTP ${res.status}: ${errText.slice(0, 500) || res.statusText}`);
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
  }));
}

export function resolveModel(rt: ModelRuntime, id: string): RegisteredModel | undefined {
  const i = id.indexOf('/');
  if (i <= 0 || i === id.length - 1) return undefined;
  return rt.getModel(id.slice(0, i), id.slice(i + 1));
}
