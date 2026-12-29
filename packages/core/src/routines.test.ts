import { describe, expect, it } from 'vitest';
import {
  buildCronFromPreset,
  describeCronSchedule,
  nextCronRunAt,
  parsePresetFromCron,
  renderRoutinePrompt,
  validateCronExpression,
} from './routines';

describe('routines cron & prompt helpers', () => {
  it('validates 5-field cron expressions and rejects malformed ones', () => {
    expect(validateCronExpression(null)).toBeNull();
    expect(validateCronExpression('0 9 * * *')).toBeNull();
    expect(validateCronExpression('30 8 * * 1-5')).toBeNull();
    expect(validateCronExpression('*/15 * * * *')).toBeNull();
    expect(validateCronExpression('CRON_TZ=Asia/Shanghai 0 9 * * 1,3,5')).toBeNull();
    expect(validateCronExpression('61 9 * * *')).toContain('无效');
    expect(validateCronExpression('0 25 * * *')).toContain('无效');
    expect(validateCronExpression('bad cron')).toContain('无效');
  });

  it('computes timezone-accurate nextCronRunAt across Asia/Shanghai and weekday filters', () => {
    // 2026-12-29T00:30:00Z = 2026-12-29 08:30 Asia/Shanghai (Tuesday)
    const baseMs = Date.parse('2026-12-29T00:30:00.000Z');
    // Daily 09:00 Asia/Shanghai -> same day 01:00:00Z
    expect(nextCronRunAt('0 9 * * *', 'Asia/Shanghai', baseMs)).toBe('2026-12-29T01:00:00.000Z');

    // After 09:00 Asia/Shanghai -> next day 01:00:00Z
    const afterNineMs = Date.parse('2026-12-29T01:00:00.000Z');
    expect(nextCronRunAt('0 9 * * *', 'Asia/Shanghai', afterNineMs)).toBe('2026-12-30T01:00:00.000Z');

    // Friday 18:00 Asia/Shanghai (2027-01-01 is Friday; after 10:00Z on Saturday 2027-01-02 -> Monday 2027-01-05 00:30Z for 08:30 Asia/Shanghai)
    const satMs = Date.parse('2027-01-02T05:00:00.000Z'); // Saturday 13:00 CST
    expect(nextCronRunAt('30 8 * * 1-5', 'Asia/Shanghai', satMs)).toBe('2027-01-04T00:30:00.000Z'); // Monday 08:30 CST
  });

  it('formats human Chinese descriptions and round-trips UI presets', () => {
    expect(describeCronSchedule('0 9 * * *')).toBe('每天 09:00');
    expect(describeCronSchedule('30 8 * * 1-5')).toBe('工作日 08:30');
    expect(describeCronSchedule('0 * * * *')).toBe('每小时整点');
    expect(describeCronSchedule('0 10 * * 1')).toBe('每周一 10:00');
    expect(describeCronSchedule(null)).toBe('仅手动 / Webhook 触发');

    const built = buildCronFromPreset({ preset: 'weekdays', hour: 8, minute: 30 });
    expect(built).toBe('30 8 * * 1-5');
    expect(parsePresetFromCron(built)).toEqual({ preset: 'weekdays', hour: 8, minute: 30, weekday: 1 });
  });

  it('interpolates {{date}}, {{datetime}}, and appends webhook {{payload}} cleanly', () => {
    const atMs = Date.parse('2026-12-29T01:05:00.000Z'); // 09:05 Asia/Shanghai
    const out1 = renderRoutinePrompt('执行 {{date}} 搜推离线评测（触发方式：{{trigger}}）', {
      timezone: 'Asia/Shanghai',
      atMs,
      trigger: 'webhook',
      payload: '{"parquet":"s3://tinyhog/2026-12-28"}',
    });
    expect(out1).toContain('2026-12-29');
    expect(out1).toContain('触发方式：webhook');
    expect(out1).toContain('<routine-trigger-payload trigger="webhook">');
    expect(out1).toContain('tinyhog/2026-12-28');
  });
});
