import { THINKING_LEVELS, type AgentRuntime, type ApprovalMode, type ModelInfo, type ThinkingLevel } from '@nopear/protocol';

export const THINKING_LABEL: Record<ThinkingLevel, string> = {
  off: '关闭',
  minimal: '极少',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '很高',
  max: '最大',
};

export const RUNTIME_THINKING_LEVELS: Record<AgentRuntime, readonly ThinkingLevel[]> = {
  pi: THINKING_LEVELS,
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  agy: ['low', 'medium', 'high', 'xhigh'],
  codex: ['low', 'medium', 'high', 'xhigh'],
  grok: ['low', 'medium', 'high', 'xhigh'],
};

export interface ApprovalOption {
  id: ApprovalMode;
  label: string;
}

export const RUNTIME_APPROVAL_OPTIONS: Partial<Record<AgentRuntime, readonly ApprovalOption[]>> = {
  agy: [
    { id: 'yolo', label: 'Turbo' },
    { id: 'autoEdits', label: '自动改文件' },
    { id: 'ask', label: '每次确认' },
    { id: 'plan', label: 'Plan' },
  ],
  claude: [
    { id: 'yolo', label: 'Bypass' },
    { id: 'autoEdits', label: 'Auto Edits' },
    { id: 'ask', label: '每次确认' },
    { id: 'plan', label: 'Plan' },
  ],
  codex: [
    { id: 'yolo', label: 'Full Access' },
    { id: 'autoEdits', label: 'Agent' },
    { id: 'ask', label: '工作区' },
    { id: 'plan', label: '只读' },
  ],
  grok: [
    { id: 'yolo', label: 'Always Approve' },
    { id: 'ask', label: '每次确认' },
  ],
};

export const PROVIDER_GROUP_LABEL: Record<string, string> = {
  'openrouter-free': 'OpenRouter Free',
  openrouter: 'OpenRouter',
  anthropic: 'Claude / Anthropic',
  openai: 'GPT / OpenAI',
  google: 'Google',
  deepseek: 'DeepSeek',
  minimax: 'MiniMax',
  xai: 'xAI',
  groq: 'Groq',
};

export interface ModelGroup {
  group: string | null;
  items: ModelInfo[];
}

export function modelProviderOf(modelId: string): string {
  const slash = modelId.indexOf('/');
  return slash > 0 ? modelId.slice(0, slash) : '';
}

export function shortModelName(model: ModelInfo | string): string {
  if (typeof model !== 'string') {
    return model.name || shortModelName(model.id);
  }
  if (!model) return '默认模型';
  const slash = model.indexOf('/');
  return slash > 0 ? model.slice(slash + 1) : model;
}

/** Multi-token case-insensitive match against model name, full id, and channel/provider label. */
export function matchesModelQuery(m: ModelInfo, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const provider = modelProviderOf(m.id);
  const providerLabel = m.group || PROVIDER_GROUP_LABEL[provider] || provider;
  const hay = `${m.name} ${m.id} ${providerLabel}`.toLowerCase();
  const tokens = q.split(/\s+/).filter(Boolean);
  return tokens.every((tok) => hay.includes(tok));
}

export function groupModels(models: readonly ModelInfo[]): ModelGroup[] {
  if (models.length === 0) return [];
  const groups = new Map<string, ModelInfo[]>();
  for (const m of models) {
    const provider = modelProviderOf(m.id);
    const label = m.group || (provider ? (PROVIDER_GROUP_LABEL[provider] ?? provider) : '其他');
    const arr = groups.get(label);
    if (arr) arr.push(m);
    else groups.set(label, [m]);
  }
  if (groups.size === 1) {
    const [label, items] = [...groups.entries()][0]!;
    const hasExplicitGroup = items.some((m) => Boolean(m.group) || modelProviderOf(m.id) === 'openrouter-free');
    return [{ group: hasExplicitGroup ? label : null, items }];
  }
  return [...groups.entries()].map(([label, items]) => ({
    group: label,
    items,
  }));
}

export function filterAndGroupModels(
  models: readonly ModelInfo[],
  query: string,
  opts: { groupByProvider?: boolean; currentModel?: string } = {},
): ModelGroup[] {
  const { groupByProvider = true, currentModel } = opts;
  const list: ModelInfo[] =
    currentModel && !models.some((m) => m.id === currentModel)
      ? [{ id: currentModel, name: currentModel, reasoning: true }, ...models]
      : [...models];

  const filtered = query.trim() ? list.filter((m) => matchesModelQuery(m, query)) : list;
  if (filtered.length === 0) return [];
  return groupByProvider ? groupModels(filtered) : [{ group: null, items: filtered }];
}
