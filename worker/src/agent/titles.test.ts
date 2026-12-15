import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  canRetitle,
  cleanTitle,
  completeAutoTitle,
  rankAutoTitleModels,
  wantsAutoTitle,
} from './titles';
import type { ModelRuntime, RegisteredModel } from './models';

test('cleanTitle: first line, no quotes/markdown/prefix/trailing punctuation, capped', () => {
  assert.equal(cleanTitle('「爬山游戏改赛璐璐画风」。\n多余的解释'), '爬山游戏改赛璐璐画风');
  assert.equal(cleanTitle('\n\n**Title: Fix tunnel reconnect loop.**'), 'Fix tunnel reconnect loop');
  assert.equal(cleanTitle('# 标题：部署 NoPear'), '部署 NoPear');
  assert.equal(cleanTitle('   '), '');
  assert.equal([...cleanTitle('字'.repeat(80))].length, 40);
});

test('title precedence: user > agent > auto > prompt; only first-prompt titles get an auto title', () => {
  assert.ok(canRetitle(undefined, 'auto'));
  assert.ok(canRetitle('auto', 'agent'));
  assert.ok(canRetitle('agent', 'agent'));
  assert.ok(!canRetitle('user', 'agent'));
  assert.ok(!canRetitle('agent', 'auto'));
  assert.ok(canRetitle('user', 'user'));
  assert.ok(wantsAutoTitle(undefined) && wantsAutoTitle('prompt'));
  assert.ok(!wantsAutoTitle('auto') && !wantsAutoTitle('user'));
});

test('autoTitlePrompt: with a reply both sides; without one (failed run / tools only) the request alone', async () => {
  const { autoTitlePrompt } = await import('./titles');
  assert.equal(autoTitlePrompt(' fix login ', ' sure '), 'User:\nfix login\n\nAssistant:\nsure\n\nTitle:');
  assert.equal(autoTitlePrompt('fix login', '  '), 'User:\nfix login\n\nTitle:');
});

test('rankAutoTitleModels & completeAutoTitle: prioritizes fast flash/fable models and cascades past failing providers', async () => {
  const mk = (provider: string, id: string, api: RegisteredModel['api'] = 'openai-completions'): RegisteredModel => ({
    provider,
    id,
    name: id,
    api,
    baseUrl: 'https://example.test/v1',
    apiKey: 'sk-test',
    hasAuth: true,
    reasoning: true,
    input: ['text'],
    contextWindow: 128_000,
    maxTokens: 8192,
  });

  const opus = mk('xmax-claude', 'claude-opus-5-5', 'anthropic-messages');
  const flash = mk('xmax-deepseek', 'deepseek-v4-1-flash');
  const free = mk('openrouter-free', 'google/gemma-4-31b-it:free');
  const ranked = rankAutoTitleModels([free, opus, flash]);
  assert.equal(ranked[0]!.id, 'deepseek-v4-1-flash');
  assert.equal(ranked[1]!.id, 'claude-opus-5-5');
  assert.equal(ranked[2]!.id, 'google/gemma-4-31b-it:free');

  const tried: string[] = [];
  const fakeModels = {
    getAvailableSnapshot: () => [opus, flash],
    completeSimple: async (m: RegisteredModel) => {
      tried.push(`${m.provider}/${m.id}`);
      if (m.id === 'claude-opus-5-5') {
        return {
          role: 'assistant',
          content: [],
          stopReason: 'error',
          errorMessage: 'HTTP 502: temporary upstream failure',
          provider: m.provider,
          model: m.id,
        };
      }
      return {
        role: 'assistant',
        content: [{ type: 'text', text: '「Game Jam 复盘整理」' }],
        stopReason: 'stop',
        provider: m.provider,
        model: m.id,
      };
    },
  } as unknown as ModelRuntime;

  const title = await completeAutoTitle(fakeModels, '帮我整理 Game Jam 数据', '好的', {
    preferredModel: opus,
    sessionId: 's_test',
    tryNum: 1,
    maxTries: 3,
  });
  assert.equal(title, 'Game Jam 复盘整理');
  assert.deepEqual(tried, ['xmax-claude/claude-opus-5-5', 'xmax-deepseek/deepseek-v4-1-flash']);
});
