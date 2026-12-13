import { describe, expect, it } from 'vitest';
import type { ModelInfo } from '@nopear/protocol';
import { filterAndGroupModels, matchesModelQuery, shortModelName } from './modelPicker';

const SAMPLE: ModelInfo[] = [
  { id: 'anthropic/claude-sonnet-4-5', name: 'Claude Sonnet 4.5', reasoning: true },
  { id: 'openai/gpt-5-codex', name: 'GPT-5 Codex', reasoning: true },
  { id: 'openrouter-free/qwen-3-coder:free', name: 'Qwen 3 Coder (Free)', reasoning: true },
  { id: 'openrouter-free/deepseek-r1:free', name: 'DeepSeek R1 (Free)', reasoning: true },
];

describe('modelPicker helpers', () => {
  it('matches multi-token queries across model name, id, and provider group', () => {
    expect(matchesModelQuery(SAMPLE[2]!, 'free qwen')).toBe(true);
    expect(matchesModelQuery(SAMPLE[0]!, 'anthropic 4.5')).toBe(true);
    expect(matchesModelQuery(SAMPLE[1]!, 'claude')).toBe(false);
  });

  it('groups models by provider and preserves unknown currentModel when present', () => {
    const groups = filterAndGroupModels(SAMPLE, '', { currentModel: 'custom/local-llama' });
    expect(groups.map((g) => g.group)).toEqual(['custom', 'Claude / Anthropic', 'GPT / OpenAI', 'OpenRouter Free']);
    expect(groups[3]!.items).toHaveLength(2);

    const filtered = filterAndGroupModels(SAMPLE, 'deepseek', {});
    expect(filtered).toHaveLength(1);
    expect(filtered[0]!.items[0]!.id).toBe('openrouter-free/deepseek-r1:free');
  });

  it('extracts concise model names', () => {
    expect(shortModelName('anthropic/claude-sonnet-4-5')).toBe('claude-sonnet-4-5');
    expect(shortModelName('')).toBe('默认模型');
  });
});
