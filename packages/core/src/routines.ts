// Shared Routines / Automations logic:
// Zero-dependency 5-field Cron parser, IANA timezone evaluator (`Intl.DateTimeFormat`),
// human-readable Chinese schedule summaries, UI preset builders, and prompt template rendering.
import type { RoutineSessionMode, RoutineTriggerKind } from '@nopear/protocol';

export type CronCadencePreset = 'daily' | 'weekdays' | 'weekly' | 'hourly' | 'custom' | 'manual';

export interface ParsedCron {
  minutes: ReadonlySet<number>; // 0..59
  hours: ReadonlySet<number>;   // 0..23
  dom: ReadonlySet<number>;     // 1..31
  months: ReadonlySet<number>;  // 1..12
  dow: ReadonlySet<number>;     // 0..6 (0 = Sunday)
  domWildcard: boolean;
  dowWildcard: boolean;
}

const MONTH_ALIASES: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

const DOW_ALIASES: Record<string, number> = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
};

const DOW_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;

export const ROUTINE_SESSION_MODE_LABELS: Record<RoutineSessionMode, { title: string; hint: string }> = {
  spawn_child: {
    title: '挂在主会话下每日开子卡（推荐迭代）',
    hint: '每次运行作为主线会话的子卡 #run-MM-DD 启动，侧边栏自动折叠成树，跨天自动感知前序实验结论',
  },
  new_session: {
    title: '每次新建独立会话',
    hint: '每次触发开启一个全新、无历史包袱的独立会话，适合独立巡检或日报',
  },
  reuse_session: {
    title: '复用同一会话连续对话',
    hint: '每次触发往同一个会话追加新一轮消息，保留完整上下文连续跟进',
  },
};

function parseFieldToken(
  token: string,
  min: number,
  max: number,
  aliases?: Record<string, number>,
  normalizeSevenToZero = false,
): number[] | null {
  const cleanAtom = (raw: string): number | null => {
    const lower = raw.trim().toLowerCase();
    if (aliases && lower in aliases) return aliases[lower]!;
    if (!/^\d+$/.test(lower)) return null;
    let n = Number(lower);
    if (normalizeSevenToZero && n === 7) n = 0;
    if (n < min || n > max) return null;
    return n;
  };

  const [rangePart, stepPart, extra] = token.split('/');
  if (extra !== undefined || !rangePart) return null;
  let step = 1;
  if (stepPart !== undefined) {
    if (!/^\d+$/.test(stepPart)) return null;
    step = Number(stepPart);
    if (step <= 0 || step > max - min + 1) return null;
  }

  let start = min;
  let end = max;
  if (rangePart !== '*') {
    if (rangePart.includes('-')) {
      const [aRaw, bRaw, more] = rangePart.split('-');
      if (more !== undefined || !aRaw || !bRaw) return null;
      const a = cleanAtom(aRaw);
      let b = cleanAtom(bRaw);
      if (a === null || b === null) return null;
      // Handle `1-7` or `5-0` -> `5-7` on day-of-week when Sunday is written as 7
      if (normalizeSevenToZero && b === 0 && bRaw.trim() === '7') {
        const out: number[] = [];
        for (let v = a; v <= 7; v += step) out.push(v === 7 ? 0 : v);
        return out;
      }
      if (b < a) return null;
      start = a;
      end = b;
    } else {
      const single = cleanAtom(rangePart);
      if (single === null) return null;
      if (stepPart === undefined) return [single];
      start = single;
      end = max;
    }
  }

  const out: number[] = [];
  for (let v = start; v <= end; v += step) {
    out.push(normalizeSevenToZero && v === 7 ? 0 : v);
  }
  return out.length > 0 ? out : null;
}

function parseField(
  field: string,
  min: number,
  max: number,
  aliases?: Record<string, number>,
  normalizeSevenToZero = false,
): { values: Set<number>; wildcard: boolean } | null {
  const trimmed = field.trim();
  if (!trimmed) return null;
  const wildcard = trimmed === '*';
  const set = new Set<number>();
  for (const part of trimmed.split(',')) {
    const nums = parseFieldToken(part, min, max, aliases, normalizeSevenToZero);
    if (!nums) return null;
    for (const n of nums) set.add(n);
  }
  return set.size > 0 ? { values: set, wildcard } : null;
}

/** Normalize optional `CRON_TZ=<zone> <5-fields>` or plain 5-field cron expression. */
export function splitCronAndTz(
  rawCron: string,
  fallbackTz = 'Asia/Shanghai',
): { cronExpr: string; timezone: string } {
  let s = rawCron.trim();
  let tz = fallbackTz;
  const m = /^(?:CRON_TZ|TZ)=([^\s]+)\s+(.+)$/i.exec(s);
  if (m) {
    tz = m[1]!.trim();
    s = m[2]!.trim();
  }
  return { cronExpr: s.replace(/\s+/g, ' '), timezone: tz };
}

export function parseCronExpression(rawCron: string): ParsedCron | null {
  const { cronExpr } = splitCronAndTz(rawCron);
  const parts = cronExpr.split(' ').filter(Boolean);
  if (parts.length !== 5) return null;
  const minF = parseField(parts[0]!, 0, 59);
  const hourF = parseField(parts[1]!, 0, 23);
  const domF = parseField(parts[2]!, 1, 31);
  const monF = parseField(parts[3]!, 1, 12, MONTH_ALIASES);
  const dowF = parseField(parts[4]!, 0, 6, DOW_ALIASES, true);
  if (!minF || !hourF || !domF || !monF || !dowF) return null;
  return {
    minutes: minF.values,
    hours: hourF.values,
    dom: domF.values,
    months: monF.values,
    dow: dowF.values,
    domWildcard: domF.wildcard,
    dowWildcard: dowF.wildcard,
  };
}

export function validateCronExpression(rawCron: string | null | undefined): string | null {
  if (rawCron === null || rawCron === undefined || rawCron.trim() === '') return null;
  return parseCronExpression(rawCron)
    ? null
    : '无效的 5 段 Cron 表达式（格式：分 时 日 月 周，如 "0 9 * * *"）';
}

export function isValidTimeZone(tz: string): boolean {
  if (!tz || typeof tz !== 'string') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz.trim() });
    return true;
  } catch {
    return false;
  }
}

export function detectLocalTimeZone(fallback = 'Asia/Shanghai'): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz && isValidTimeZone(tz)) return tz;
  } catch {
    // Fallback
  }
  return fallback;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();
function getZonedFormatter(timeZone: string): Intl.DateTimeFormat {
  const tz = isValidTimeZone(timeZone) ? timeZone : 'UTC';
  let fmt = formatterCache.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      weekday: 'short',
    });
    formatterCache.set(tz, fmt);
  }
  return fmt;
}

interface ZonedParts {
  year: number;
  month: number;  // 1..12
  day: number;    // 1..31
  hour: number;   // 0..23
  minute: number; // 0..59
  dow: number;    // 0..6
}

function getZonedParts(ms: number, timeZone: string): ZonedParts {
  const parts = getZonedFormatter(timeZone).formatToParts(new Date(ms));
  let year = 1970;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let dow = 0;
  for (const p of parts) {
    switch (p.type) {
      case 'year': year = Number(p.value); break;
      case 'month': month = Number(p.value); break;
      case 'day': day = Number(p.value); break;
      case 'hour': hour = Number(p.value) % 24; break;
      case 'minute': minute = Number(p.value); break;
      case 'weekday': {
        const w = DOW_ALIASES[p.value.slice(0, 3).toLowerCase()];
        if (w !== undefined) dow = w;
        break;
      }
    }
  }
  return { year, month, day, hour, minute, dow };
}

function matchesDay(parsed: ParsedCron, dom: number, dow: number): boolean {
  const domOk = parsed.dom.has(dom);
  const dowOk = parsed.dow.has(dow);
  // Standard Vixie cron semantics: when BOTH dom and dow are restricted (non-'*'), match if EITHER matches;
  // when at least one is '*', BOTH must match.
  if (!parsed.domWildcard && !parsed.dowWildcard) {
    return domOk || dowOk;
  }
  return domOk && dowOk;
}

/**
 * Compute the next UTC timestamp (ISO string) strictly AFTER `afterMs` matching `cronExpr` in `timezone`.
 * Returns `null` when `cronExpr` is null/empty/invalid or has no occurrence within 366 days.
 */
export function nextCronRunAt(
  cronExpr: string | null | undefined,
  timezone = 'Asia/Shanghai',
  afterMs: number = Date.now(),
): string | null {
  if (!cronExpr || !cronExpr.trim()) return null;
  const split = splitCronAndTz(cronExpr, timezone);
  const parsed = parseCronExpression(split.cronExpr);
  if (!parsed) return null;
  const tz = isValidTimeZone(split.timezone) ? split.timezone : 'UTC';

  const MINUTE_MS = 60_000;
  // Start at the next whole minute boundary strictly > afterMs
  let cursor = (Math.floor(afterMs / MINUTE_MS) + 1) * MINUTE_MS;
  const limit = cursor + 366 * 24 * 60 * MINUTE_MS;

  while (cursor <= limit) {
    const z = getZonedParts(cursor, tz);
    if (!parsed.months.has(z.month)) {
      // Jump safely towards next day (at least 12h, or 24h - current hour)
      const hoursLeft = Math.max(1, 24 - z.hour);
      cursor += hoursLeft * 60 * MINUTE_MS - z.minute * MINUTE_MS;
      continue;
    }
    if (!matchesDay(parsed, z.day, z.dow)) {
      const minsToTomorrow = Math.max(1, (23 - z.hour) * 60 + (60 - z.minute));
      cursor += minsToTomorrow * MINUTE_MS;
      continue;
    }
    if (!parsed.hours.has(z.hour)) {
      const minsToNextHour = Math.max(1, 60 - z.minute);
      cursor += minsToNextHour * MINUTE_MS;
      continue;
    }
    if (!parsed.minutes.has(z.minute)) {
      cursor += MINUTE_MS;
      continue;
    }
    return new Date(cursor).toISOString();
  }
  return null;
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** Format a human-friendly Chinese schedule summary from a 5-field cron expression. */
export function describeCronSchedule(
  cronExpr: string | null | undefined,
  timezone?: string,
): string {
  if (!cronExpr || !cronExpr.trim()) return '仅手动 / Webhook 触发';
  const split = splitCronAndTz(cronExpr, timezone);
  const parts = split.cronExpr.split(' ');
  if (parts.length !== 5 || !parseCronExpression(split.cronExpr)) return `Cron: ${cronExpr.trim()}`;
  const [minS, hourS, domS, monS, dowS] = parts as [string, string, string, string, string];
  const tzSuffix = timezone && timezone !== 'Asia/Shanghai' ? ` (${timezone})` : '';

  if (/^\d+$/.test(minS) && hourS === '*' && domS === '*' && monS === '*' && dowS === '*') {
    const m = Number(minS);
    return m === 0 ? `每小时整点${tzSuffix}` : `每小时 :${pad2(m)}${tzSuffix}`;
  }
  const everyHours = /^0\s+\*\/(\d+)\s+\*\s+\*\s+\*$/.exec(split.cronExpr);
  if (everyHours) {
    return `每 ${everyHours[1]} 小时${tzSuffix}`;
  }
  if (/^\d+$/.test(minS) && /^\d+$/.test(hourS) && domS === '*' && monS === '*') {
    const hm = `${pad2(Number(hourS))}:${pad2(Number(minS))}`;
    if (dowS === '*') return `每天 ${hm}${tzSuffix}`;
    if (dowS === '1-5' || dowS.toLowerCase() === 'mon-fri') return `工作日 ${hm}${tzSuffix}`;
    if (dowS === '0,6' || dowS === '6,0') return `周末 ${hm}${tzSuffix}`;
    if (/^[0-7]$/.test(dowS)) {
      const d = Number(dowS) % 7;
      return `每${DOW_ZH[d]} ${hm}${tzSuffix}`;
    }
    const multiDow = dowS.split(',').every((x) => /^[0-7]$/.test(x));
    if (multiDow) {
      const names = dowS.split(',').map((x) => DOW_ZH[Number(x) % 7]).join('、');
      return `每${names} ${hm}${tzSuffix}`;
    }
  }
  return `Cron: ${split.cronExpr}${tzSuffix}`;
}

export function buildCronFromPreset(opts: {
  preset: CronCadencePreset;
  hour?: number;
  minute?: number;
  weekday?: number; // 0..6
  customCron?: string;
}): string | null {
  if (opts.preset === 'manual') return null;
  const h = Math.max(0, Math.min(23, Math.floor(opts.hour ?? 9)));
  const m = Math.max(0, Math.min(59, Math.floor(opts.minute ?? 0)));
  switch (opts.preset) {
    case 'hourly':
      return `${m} * * * *`;
    case 'daily':
      return `${m} ${h} * * *`;
    case 'weekdays':
      return `${m} ${h} * * 1-5`;
    case 'weekly': {
      const d = Math.max(0, Math.min(6, Math.floor(opts.weekday ?? 1)));
      return `${m} ${h} * * ${d}`;
    }
    case 'custom':
      return (opts.customCron ?? '0 9 * * *').trim() || null;
  }
}

export function parsePresetFromCron(cronExpr: string | null | undefined): {
  preset: CronCadencePreset;
  hour: number;
  minute: number;
  weekday: number;
} {
  if (!cronExpr || !cronExpr.trim()) {
    return { preset: 'manual', hour: 9, minute: 0, weekday: 1 };
  }
  const { cronExpr: clean } = splitCronAndTz(cronExpr);
  const parts = clean.split(' ');
  if (parts.length === 5) {
    const [minS, hourS, domS, monS, dowS] = parts as [string, string, string, string, string];
    if (/^\d+$/.test(minS) && hourS === '*' && domS === '*' && monS === '*' && dowS === '*') {
      return { preset: 'hourly', hour: 9, minute: Number(minS), weekday: 1 };
    }
    if (/^\d+$/.test(minS) && /^\d+$/.test(hourS) && domS === '*' && monS === '*') {
      const minute = Number(minS);
      const hour = Number(hourS);
      if (dowS === '*') return { preset: 'daily', hour, minute, weekday: 1 };
      if (dowS === '1-5') return { preset: 'weekdays', hour, minute, weekday: 1 };
      if (/^[0-7]$/.test(dowS)) return { preset: 'weekly', hour, minute, weekday: Number(dowS) % 7 };
    }
  }
  return { preset: 'custom', hour: 9, minute: 0, weekday: 1 };
}

export function formatRoutineDateParts(
  timezone = 'Asia/Shanghai',
  atMs: number = Date.now(),
): { date: string; monthDay: string; time: string; datetime: string } {
  const z = getZonedParts(atMs, timezone);
  const date = `${z.year}-${pad2(z.month)}-${pad2(z.day)}`;
  const monthDay = `${pad2(z.month)}-${pad2(z.day)}`;
  const time = `${pad2(z.hour)}:${pad2(z.minute)}`;
  return { date, monthDay, time, datetime: `${date} ${time}` };
}

export function renderRoutinePrompt(
  template: string,
  ctx: {
    timezone?: string;
    atMs?: number;
    trigger: RoutineTriggerKind;
    routineName?: string;
    payload?: string;
  },
): string {
  const stamp = formatRoutineDateParts(ctx.timezone ?? 'Asia/Shanghai', ctx.atMs ?? Date.now());
  const payloadStr = ctx.payload?.trim() ?? '';
  const hasPayloadVar = /\{\{\s*payload\s*\}\}/i.test(template);

  let rendered = template
    .replace(/\{\{\s*date\s*\}\}/gi, stamp.date)
    .replace(/\{\{\s*datetime\s*\}\}/gi, stamp.datetime)
    .replace(/\{\{\s*time\s*\}\}/gi, stamp.time)
    .replace(/\{\{\s*trigger\s*\}\}/gi, ctx.trigger)
    .replace(/\{\{\s*payload\s*\}\}/gi, payloadStr || '（无）');

  if (payloadStr && !hasPayloadVar) {
    rendered = `${rendered.trim()}\n\n<routine-trigger-payload trigger="${ctx.trigger}">\n${payloadStr}\n</routine-trigger-payload>`;
  }
  return rendered.trim();
}
