import { describe, expect, it } from 'vitest';
import { parseAgyUsage, parseClaudeUsage } from './usage';

describe('parseAgyUsage', () => {
  it('parses agy usage rows and omits 1970-01-01 placeholder reset timestamps', () => {
    const sample = [
      '\r⠋ Fetching usage...\r⠙ Fetching usage...',
      'Quota:',
      'Gemini Models          Weekly Limit Remaining     95%   2026-12-13 14:59 JST',
      'Gemini Models          Five Hour Limit Remaining  94%   2026-12-07 05:59 JST',
      'Claude and GPT models  Weekly Limit Remaining     50%   2026-12-12 22:07 JST',
      'Claude and GPT models  Five Hour Limit Remaining  100%  1970-01-01 09:00 JST',
    ].join('\n');

    expect(parseAgyUsage(sample)).toEqual([
      { group: 'Gemini Models', label: '周额度', remainingPct: 95, resetsAt: '2026-12-13 14:59 JST' },
      { group: 'Gemini Models', label: '5 小时额度', remainingPct: 94, resetsAt: '2026-12-07 05:59 JST' },
      { group: 'Claude and GPT models', label: '周额度', remainingPct: 50, resetsAt: '2026-12-12 22:07 JST' },
      { group: 'Claude and GPT models', label: '5 小时额度', remainingPct: 100 },
    ]);
  });
});

describe('parseClaudeUsage', () => {
  it('parses subscription quota bars from Claude Code /usage TUI output', () => {
    const sample = [
      'Settings  Status  Config  Usage  Stats',
      'Current session',
      '████░░░░░░  32% used',
      'Resets 5:59pm (Asia/Tokyo)',
      'Current week (all models)',
      '██████░░░░  60% used',
      'Resets Dec 12 at 10pm (Asia/Tokyo)',
      'Current week (Sonnet only)',
      '█░░░░░░░░░  12% used',
      'Resets Dec 12 at 10pm (Asia/Tokyo)',
    ].join('\n');

    const res = parseClaudeUsage(sample);
    expect(res.billingMode).toBe('subscription');
    expect(res.items).toEqual([
      { group: 'Claude', label: '5 小时额度', remainingPct: 68, resetsAt: '5:59pm (Asia/Tokyo)' },
      { group: 'Claude', label: '周额度', remainingPct: 40, resetsAt: 'Dec 12 at 10pm (Asia/Tokyo)' },
      { group: 'Claude', label: '周额度（Sonnet）', remainingPct: 88, resetsAt: 'Dec 12 at 10pm (Asia/Tokyo)' },
    ]);
  });

  it('detects API Usage Billing mode cleanly when no subscription bars are present', () => {
    const sample = [
      'Claude Code v2.1.337 · API Usage Billing',
      'Session',
      'Estimated cost: $0.0000',
    ].join('\n');

    const res = parseClaudeUsage(sample);
    expect(res.billingMode).toBe('api');
    expect(res.items).toEqual([]);
    expect(res.note).toContain('API 计费模式');
  });
});
