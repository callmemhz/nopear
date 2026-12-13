// Pure helpers for native iOS API channel configuration & MCP token config generation.
import {
  BUILTIN_API_PROVIDER_PRESETS,
  type ApiProviderModelConfig,
  type ApiProviderProtocol,
} from '@nopear/protocol';

export interface ChannelTemplate {
  key: string;
  label: string;
  idPrefix: string;
  name: string;
  api: ApiProviderProtocol;
  baseUrl: string;
  defaultModels: ApiProviderModelConfig[];
}

export const PROTOCOL_OPTIONS: ReadonlyArray<{
  value: ApiProviderProtocol;
  badge: string;
  label: string;
}> = [
  {
    value: 'anthropic-messages',
    badge: '/v1/messages',
    label: 'Anthropic Messages (/v1/messages · Claude 反代)',
  },
  {
    value: 'openai-responses',
    badge: '/v1/responses',
    label: 'OpenAI Responses (/v1/responses · GPT / Codex 反代)',
  },
  {
    value: 'openai-completions',
    badge: '/v1/chat/completions',
    label: 'OpenAI Chat (/v1/chat/completions · 通用反代 / OpenRouter)',
  },
];

export const PROTOCOL_BADGE: Record<ApiProviderProtocol, string> = {
  'anthropic-messages': '/v1/messages',
  'openai-responses': '/v1/responses',
  'openai-completions': '/v1/chat/completions',
};

export const CHANNEL_TEMPLATES: readonly ChannelTemplate[] = [
  {
    key: 'relay',
    label: '自定义反代',
    idPrefix: '',
    name: '',
    api: 'openai-completions',
    baseUrl: '',
    defaultModels: [],
  },
  {
    key: 'xmax',
    label: 'X-Max 反代',
    idPrefix: 'xmax-',
    name: 'X-Max · ',
    api: 'anthropic-messages',
    baseUrl: 'https://api-token.xmax.com',
    defaultModels: [],
  },
  ...BUILTIN_API_PROVIDER_PRESETS.map((p) => ({
    key: p.id,
    label: p.name,
    idPrefix: p.id,
    name: p.name,
    api: p.api,
    baseUrl: p.baseUrl,
    defaultModels: [...p.defaultModels],
  })),
];

export function slugifyChannelId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s·/]+/g, '-')
    .replace(/[^a-z0-9._-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 64);
}

export function serializeModelsInput(models: readonly ApiProviderModelConfig[]): string {
  return models
    .map((m) => (m.name && m.name !== m.id ? `${m.id} | ${m.name}` : m.id))
    .join('\n');
}

export function parseModelsInput(raw: string): ApiProviderModelConfig[] {
  const out: ApiProviderModelConfig[] = [];
  const seen = new Set<string>();
  for (const line of raw.split(/[\n,]+/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [idPart = '', namePart = ''] = trimmed.split('|').map((s) => s.trim());
    if (!idPart || seen.has(idPart)) continue;
    seen.add(idPart);
    const reasoning = !/non-reason|toolcall:free/i.test(idPart);
    const input: Array<'text' | 'image'> = /deepseek|minimax|r1/i.test(idPart)
      ? ['text']
      : ['text', 'image'];
    out.push({
      id: idPart,
      ...(namePart ? { name: namePart } : {}),
      reasoning,
      input,
    });
  }
  return out;
}

export function mcpConfigJson(saasUrl: string, token: string): string {
  const url = `${saasUrl.replace(/\/+$/, '')}/mcp`;
  return JSON.stringify(
    {
      mcpServers: {
        nopear: {
          type: 'http',
          url,
          headers: { Authorization: `Bearer ${token}` },
        },
      },
    },
    null,
    2,
  );
}
