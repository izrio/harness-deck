/**
 * 零依赖标准 5 字段 Cron 求值器（minute hour dayOfMonth month dayOfWeek）：
 * - 默认按宿主机本地时区求值（让 Docker 容器通过 `TZ` 环境变量符合直觉），可选 `{ utc: true }` 切到 UTC；
 * - 支持 `*`、步长表达式（如每 N 分钟）、`n`、`a-b`、`a-b/step` 与逗号分隔列表，星期 `7` 归一化为 `0`（周日）；
 * - 日/星期同时受限时遵循 Vixie cron 的 OR 语义（任一命中即触发），否则按单一维度匹配。
 */
export interface CronDateOptions {
  /** 为 `true` 时按 UTC 读取/推进时间；默认 `false`（使用进程本地时区）。 */
  readonly utc?: boolean;
}

export interface ParsedCron {
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly doms: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly dows: ReadonlySet<number>;
  readonly domStar: boolean;
  readonly dowStar: boolean;
}

type CronDatePart = 'minute' | 'hour' | 'date' | 'month' | 'dayOfWeek';

const NUMERIC_TOKEN = /^\d+$/u;

function parseCronField(
  field: string,
  min: number,
  max: number,
  normalizeSunday = false,
): Set<number> | undefined {
  const out = new Set<number>();
  const parts = field.split(',');
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) return undefined;
    const stepParts = part.split('/');
    if (stepParts.length > 2) return undefined;
    const rangeStr = stepParts[0]?.trim() ?? '';
    const stepStr = stepParts[1];
    let step = 1;
    if (stepStr !== undefined) {
      const trimmedStep = stepStr.trim();
      if (!NUMERIC_TOKEN.test(trimmedStep)) return undefined;
      step = Number(trimmedStep);
      if (!Number.isInteger(step) || step <= 0) return undefined;
    }

    let start: number;
    let end: number;
    if (rangeStr === '*') {
      start = min;
      end = max;
    } else if (rangeStr.includes('-')) {
      const bounds = rangeStr.split('-');
      if (bounds.length !== 2) return undefined;
      const [aStr, bStr] = bounds as [string, string];
      if (!NUMERIC_TOKEN.test(aStr.trim()) || !NUMERIC_TOKEN.test(bStr.trim())) return undefined;
      start = Number(aStr.trim());
      end = Number(bStr.trim());
      if (start > end || start < min || end > max) return undefined;
    } else {
      if (!NUMERIC_TOKEN.test(rangeStr)) return undefined;
      const single = Number(rangeStr);
      if (single < min || single > max) return undefined;
      start = single;
      end = single;
    }

    for (let value = start; value <= end; value += step) {
      out.add(normalizeSunday && value === 7 ? 0 : value);
    }
  }
  return out.size > 0 ? out : undefined;
}

/** 解析标准 5 字段 Cron 表达式；非法表达式返回 `undefined`。 */
export function parseCronExpression(expr: string): ParsedCron | undefined {
  if (typeof expr !== 'string') return undefined;
  const fields = expr.trim().split(/\s+/u);
  if (fields.length !== 5) return undefined;
  const [minuteF, hourF, domF, monthF, dowF] = fields as [string, string, string, string, string];
  const minutes = parseCronField(minuteF, 0, 59);
  const hours = parseCronField(hourF, 0, 23);
  const doms = parseCronField(domF, 1, 31);
  const months = parseCronField(monthF, 1, 12);
  const dows = parseCronField(dowF, 0, 7, true);
  if (!minutes || !hours || !doms || !months || !dows) return undefined;
  return {
    minutes,
    hours,
    doms,
    months,
    dows,
    domStar: domF.trim() === '*',
    dowStar: dowF.trim() === '*',
  };
}

/** 校验标准 5 字段 Cron 表达式是否合法。 */
export function isValidCronExpression(expr: string): boolean {
  return parseCronExpression(expr) !== undefined;
}

function readPart(date: Date, part: CronDatePart, utc: boolean): number {
  switch (part) {
    case 'minute':
      return utc ? date.getUTCMinutes() : date.getMinutes();
    case 'hour':
      return utc ? date.getUTCHours() : date.getHours();
    case 'date':
      return utc ? date.getUTCDate() : date.getDate();
    case 'month':
      return (utc ? date.getUTCMonth() : date.getMonth()) + 1;
    case 'dayOfWeek':
      return utc ? date.getUTCDay() : date.getDay();
  }
}

function advancePart(date: Date, part: CronDatePart, amount: number, utc: boolean): void {
  switch (part) {
    case 'minute':
      if (utc) date.setUTCMinutes(date.getUTCMinutes() + amount);
      else date.setMinutes(date.getMinutes() + amount);
      break;
    case 'hour':
      if (utc) date.setUTCHours(date.getUTCHours() + amount);
      else date.setHours(date.getHours() + amount);
      break;
    case 'date':
      if (utc) date.setUTCDate(date.getUTCDate() + amount);
      else date.setDate(date.getDate() + amount);
      break;
    case 'month':
      if (utc) date.setUTCMonth(date.getUTCMonth() + amount, 1);
      else date.setMonth(date.getMonth() + amount, 1);
      break;
    case 'dayOfWeek':
      break;
  }
}

function truncateToStartOf(date: Date, part: CronDatePart, utc: boolean): void {
  if (utc) date.setUTCSeconds(0, 0);
  else date.setSeconds(0, 0);
  if (part === 'minute') return;
  if (utc) date.setUTCMinutes(0);
  else date.setMinutes(0);
  if (part === 'hour') return;
  if (utc) date.setUTCHours(0);
  else date.setHours(0);
}

function matchesDay(parsed: ParsedCron, dom: number, dow: number): boolean {
  const domMatch = parsed.doms.has(dom);
  const dowMatch = parsed.dows.has(dow);
  if (parsed.domStar && parsed.dowStar) return true;
  if (parsed.domStar) return dowMatch;
  if (parsed.dowStar) return domMatch;
  return domMatch || dowMatch;
}

function nextGreater(values: ReadonlySet<number>, current: number): number | undefined {
  let best: number | undefined;
  for (const value of values) {
    if (value > current && (best === undefined || value < best)) best = value;
  }
  return best;
}

/** 判断给定时刻所在分钟是否命中 Cron 表达式（忽略秒与毫秒）。 */
export function matchesCronAt(expr: string, date: Date, opts: CronDateOptions = {}): boolean {
  const parsed = parseCronExpression(expr);
  if (!parsed || Number.isNaN(date.getTime())) return false;
  const utc = opts.utc === true;
  return (
    parsed.months.has(readPart(date, 'month', utc)) &&
    matchesDay(parsed, readPart(date, 'date', utc), readPart(date, 'dayOfWeek', utc)) &&
    parsed.hours.has(readPart(date, 'hour', utc)) &&
    parsed.minutes.has(readPart(date, 'minute', utc))
  );
}

/**
 * 计算严格晚于 `fromMs` 的下一次触发时刻（毫秒时间戳），向上取整到整分钟。
 * 按月/日/时/分逐级跳步，最多向前搜索 366 天；无匹配（如 2 月 30 日）返回 `undefined`。
 */
export function computeNextRunAt(
  expr: string,
  fromMs: number = Date.now(),
  opts: CronDateOptions = {},
): number | undefined {
  const parsed = parseCronExpression(expr);
  if (!parsed || !Number.isFinite(fromMs)) return undefined;
  const utc = opts.utc === true;
  const startMs = Math.floor(fromMs / 60_000) * 60_000 + 60_000;
  const limitMs = startMs + 366 * 24 * 60 * 60_000;
  const cursor = new Date(startMs);
  truncateToStartOf(cursor, 'minute', utc);

  while (cursor.getTime() <= limitMs) {
    const month = readPart(cursor, 'month', utc);
    if (!parsed.months.has(month)) {
      const nextMonth = nextGreater(parsed.months, month);
      if (nextMonth === undefined) {
        if (utc) cursor.setUTCFullYear(cursor.getUTCFullYear() + 1, 0, 1);
        else cursor.setFullYear(cursor.getFullYear() + 1, 0, 1);
      } else if (utc) cursor.setUTCMonth(nextMonth - 1, 1);
      else cursor.setMonth(nextMonth - 1, 1);
      truncateToStartOf(cursor, 'date', utc);
      continue;
    }
    if (!matchesDay(parsed, readPart(cursor, 'date', utc), readPart(cursor, 'dayOfWeek', utc))) {
      advancePart(cursor, 'date', 1, utc);
      truncateToStartOf(cursor, 'date', utc);
      continue;
    }
    const hour = readPart(cursor, 'hour', utc);
    if (!parsed.hours.has(hour)) {
      const nextHour = nextGreater(parsed.hours, hour);
      if (nextHour === undefined) {
        advancePart(cursor, 'date', 1, utc);
        truncateToStartOf(cursor, 'date', utc);
      } else {
        advancePart(cursor, 'hour', nextHour - hour, utc);
        truncateToStartOf(cursor, 'hour', utc);
      }
      continue;
    }
    const minute = readPart(cursor, 'minute', utc);
    if (!parsed.minutes.has(minute)) {
      const nextMinute = nextGreater(parsed.minutes, minute);
      if (nextMinute === undefined) {
        advancePart(cursor, 'hour', 1, utc);
        truncateToStartOf(cursor, 'hour', utc);
      } else {
        advancePart(cursor, 'minute', nextMinute - minute, utc);
        truncateToStartOf(cursor, 'minute', utc);
      }
      continue;
    }
    return cursor.getTime();
  }
  return undefined;
}
