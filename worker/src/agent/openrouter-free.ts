// Fetch and sync OpenRouter free text/chat models into Pi's models.json under a single `openrouter-free` provider group.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export const OPENROUTER_FREE_PROVIDER = 'openrouter-free';
export const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';

export interface PiModelEntry {
  id: string;
  name: string;
  reasoning: boolean;
  input: Array<'text' | 'image'>;
  contextWindow: number;
  maxTokens?: number;
}

export interface PiProviderEntry {
  baseUrl: string;
  api: string;
  apiKey: string;
  models: PiModelEntry[];
}

export interface PiModelsFile {
  providers: Record<string, PiProviderEntry>;
}

interface OpenRouterRawModel {
  id?: string;
  name?: string;
  context_length?: number;
  pricing?: { prompt?: string | number; completion?: string | number };
  architecture?: { input_modalities?: string[]; output_modalities?: string[] };
  supported_parameters?: string[];
  top_provider?: { max_completion_tokens?: number | null };
}

/** Pure filter + mapper from OpenRouter `/api/v1/models` payload to Pi model entries. */
export function parseOpenRouterFreeModels(payload: { data?: OpenRouterRawModel[] }): PiModelEntry[] {
  const list = Array.isArray(payload?.data) ? payload.data : [];
  const out: PiModelEntry[] = [];
  for (const m of list) {
    const id = typeof m.id === 'string' ? m.id.trim() : '';
    if (!id) continue;
    // Only include explicit `:free` models (avoids non-chat/audio preview artifacts)
    if (!id.endsWith(':free')) continue;
    const outMods = m.architecture?.output_modalities;
    if (Array.isArray(outMods) && outMods.length > 0 && !outMods.includes('text')) continue;

    const inMods = m.architecture?.input_modalities ?? [];
    const input: Array<'text' | 'image'> = ['text'];
    if (inMods.includes('image')) input.push('image');

    const params = m.supported_parameters ?? [];
    const reasoning = params.includes('reasoning') || params.includes('include_reasoning') || /reason|think|r1/i.test(id);
    const contextWindow = typeof m.context_length === 'number' && m.context_length > 0 ? m.context_length : 128_000;
    const maxTokens = typeof m.top_provider?.max_completion_tokens === 'number' && m.top_provider.max_completion_tokens > 0
      ? m.top_provider.max_completion_tokens
      : undefined;

    const rawName = (typeof m.name === 'string' && m.name.trim()) ? m.name.trim() : id;
    const name = rawName.replace(/\s*\(free\)\s*$/i, '').trim() || id;

    out.push({
      id,
      name,
      reasoning,
      input,
      contextWindow,
      ...(maxTokens ? { maxTokens } : {}),
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export async function fetchOpenRouterFreeModels(
  fetchImpl: typeof fetch = fetch,
  url = OPENROUTER_MODELS_URL,
): Promise<PiModelEntry[]> {
  const res = await fetchImpl(url, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`OpenRouter models API returned ${res.status}`);
  const json = (await res.json()) as { data?: OpenRouterRawModel[] };
  return parseOpenRouterFreeModels(json);
}

/**
 * Sync the `openrouter-free` provider group in `modelsPath`.
 * When `replaceAll` is true, drops all other providers; otherwise preserves any other providers.
 */
export async function syncOpenRouterFreeModels(opts: {
  modelsPath: string;
  apiKey?: string;
  replaceAll?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<{ count: number; models: PiModelEntry[] }> {
  const models = await fetchOpenRouterFreeModels(opts.fetchImpl);
  let existing: PiModelsFile = { providers: {} };
  if (!opts.replaceAll) {
    try {
      const parsed = JSON.parse(await readFile(opts.modelsPath, 'utf8')) as Partial<PiModelsFile>;
      if (parsed?.providers && typeof parsed.providers === 'object') {
        existing = { providers: { ...parsed.providers } };
      }
    } catch {
      // File missing or unreadable: start fresh
    }
  }

  // Keep existing apiKey if already set on openrouter-free; else reference env var OPENROUTER_API_KEY
  const prevKey = existing.providers[OPENROUTER_FREE_PROVIDER]?.apiKey;
  const apiKey = opts.apiKey?.trim() || prevKey || 'OPENROUTER_API_KEY';

  const next: PiModelsFile = {
    providers: {
      ...existing.providers,
      [OPENROUTER_FREE_PROVIDER]: {
        baseUrl: 'https://openrouter.ai/api/v1',
        api: 'openai-completions',
        apiKey,
        models,
      },
    },
  };

  await mkdir(dirname(opts.modelsPath), { recursive: true });
  const tmp = `${opts.modelsPath}.tmp`;
  await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  await rename(tmp, opts.modelsPath);
  return { count: models.length, models };
}
