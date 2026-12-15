import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAgyUsage, parseClaudeUsage, parseCodexRateLimits } from './usage';

test('parseAgyUsage: parses both TTY space-aligned rows and non-TTY tab-delimited rows', () => {
  const ttySample = [
    '\r⠋ Fetching usage...\r⠙ Fetching usage...',
    'Quota:',
    'Gemini Models          Weekly Limit Remaining     95%   2026-12-13 14:59 JST',
    'Gemini Models          Five Hour Limit Remaining  94%   2026-12-07 05:59 JST',
    'Claude and GPT models  Weekly Limit Remaining     50%   2026-12-12 22:07 JST',
    'Claude and GPT models  Five Hour Limit Remaining  100%  1970-01-01 09:00 JST',
  ].join('\n');

  assert.deepEqual(parseAgyUsage(ttySample), [
    { group: 'Gemini Models', label: '周额度', remainingPct: 95, resetsAt: '2026-12-13 14:59 JST' },
    { group: 'Gemini Models', label: '5 小时额度', remainingPct: 94, resetsAt: '2026-12-07 05:59 JST' },
    { group: 'Claude and GPT models', label: '周额度', remainingPct: 50, resetsAt: '2026-12-12 22:07 JST' },
    { group: 'Claude and GPT models', label: '5 小时额度', remainingPct: 100 },
  ]);

  const pipedTabSample = [
    'Gemini Models\tWeekly Limit Remaining\t79%\t2026-12-20T05:59:07Z',
    'Gemini Models\tFive Hour Limit Remaining\t80%\t2026-12-13T20:39:58Z',
    'Claude and GPT models\tWeekly Limit Remaining\t100%\t',
    'Claude and GPT models\tFive Hour Limit Remaining\t100%\t',
  ].join('\n');

  const piped = parseAgyUsage(pipedTabSample);
  assert.equal(piped.length, 4);
  assert.equal(piped[0]!.group, 'Gemini Models');
  assert.equal(piped[0]!.label, '周额度');
  assert.equal(piped[0]!.remainingPct, 79);
  assert.ok(piped[0]!.resetsAt);
  assert.equal(piped[2]!.remainingPct, 100);
  assert.equal(piped[2]!.resetsAt, undefined);
});

test('parseClaudeUsage: parses subscription quota bars including Fable tier and ANSI cursor-forward codes', () => {
  const sample = [
    'Settings  Status  Config  Usage  Stats',
    'Current\x1b[1Csession',
    '████░░░░░░  32%used',
    'Resets 5:59pm (Asia/Tokyo)',
    'Current week (all models)',
    '██████░░░░  60% used',
    'Resets Dec 12 at 10pm (Asia/Tokyo)',
    'Current week (Fable)',
    '████░░░░░░  39%used',
    'Resets Dec 12 at 10pm (Asia/Tokyo)',
    'Current week (Sonnet only)',
    '█░░░░░░░░░  12% used',
    'Resets Dec 12 at 10pm (Asia/Tokyo)',
  ].join('\n');

  const res = parseClaudeUsage(sample);
  assert.equal(res.billingMode, 'subscription');
  assert.deepEqual(res.items, [
    { group: 'Claude', label: '5 小时额度', remainingPct: 68, resetsAt: '5:59pm (Asia/Tokyo)' },
    { group: 'Claude', label: '周额度', remainingPct: 40, resetsAt: 'Dec 12 at 10pm (Asia/Tokyo)' },
    { group: 'Claude', label: '周额度（Fable）', remainingPct: 61, resetsAt: 'Dec 12 at 10pm (Asia/Tokyo)' },
    { group: 'Claude', label: '周额度（Sonnet）', remainingPct: 88, resetsAt: 'Dec 12 at 10pm (Asia/Tokyo)' },
  ]);
});

test('parseClaudeUsage: detects API Usage Billing mode cleanly when no subscription bars are present', () => {
  const sample = [
    'Claude Code v2.1.337 · API Usage Billing',
    'Session',
    'Estimated cost: $0.0000',
  ].join('\n');

  const res = parseClaudeUsage(sample);
  assert.equal(res.billingMode, 'api');
  assert.deepEqual(res.items, []);
  assert.ok(res.note?.includes('API 计费模式'));
});

test('parseCodexRateLimits: parses ChatGPT / Codex rateLimits JSON-RPC payload', () => {
  const parsed = parseCodexRateLimits(
    {
      rateLimitsByLimitId: {
        codex: {
          limitId: 'codex',
          planType: 'prolite',
          primary: {
            usedPercent: 2,
            windowDurationMins: 10080,
            resetsAt: 1797659585,
          },
          secondary: null,
          credits: { hasCredits: false, unlimited: false, balance: '0' },
        },
      },
    },
    'prolite',
  );
  assert.equal(parsed.planLabel, 'ProLite');
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0]!.group, 'Codex ProLite');
  assert.equal(parsed.items[0]!.label, '周额度');
  assert.equal(parsed.items[0]!.remainingPct, 98);
  assert.ok(parsed.items[0]!.resetsAt);
});
