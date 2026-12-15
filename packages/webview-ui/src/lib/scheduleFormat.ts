/**
 * 定时任务计划格式化、5 字段 Cron 校验、未来三次触发预览与 Kettu 6 个开箱示例模板。
 */
import type { Locale, ScheduleFrequency, ScheduleScope } from '@harness-deck/shared';

export interface RoutineExampleTemplate {
  readonly id: 'triage' | 'tests' | 'dependencies' | 'changelog' | 'links' | 'review';
  readonly name: Record<Locale, string>;
  readonly prompt: Record<Locale, string>;
  readonly frequency: ScheduleFrequency;
  readonly scope: ScheduleScope;
}

export const ROUTINE_EXAMPLE_TEMPLATES: readonly RoutineExampleTemplate[] = [
  {
    id: 'triage',
    name: { zh: '早间整理', en: 'Morning triage' },
    prompt: {
      zh: '总结上次运行以来新开或更新的 issue 和 PR，标出紧急的。',
      en: 'Summarize the issues and pull requests opened or updated since the last run, and flag anything urgent.',
    },
    frequency: { kind: 'weekly', days: [1, 2, 3, 4, 5], time: '09:00' },
    scope: { level: 'read', web: false },
  },
  {
    id: 'tests',
    name: { zh: '夜间测试', en: 'Nightly test sweep' },
    prompt: {
      zh: '跑完整的测试，逐个说明失败和可能的原因。',
      en: 'Run the full test suite and explain each failure with its likely cause.',
    },
    frequency: { kind: 'daily', time: '02:00' },
    scope: { level: 'commands', web: false },
  },
  {
    id: 'dependencies',
    name: { zh: '依赖检查', en: 'Dependency audit' },
    prompt: {
      zh: '查依赖的更新和已知漏洞，说明哪些要紧。',
      en: 'Check the dependencies for updates and known vulnerabilities, and say which ones matter.',
    },
    frequency: { kind: 'weekly', days: [1], time: '08:30' },
    scope: { level: 'read', web: true },
  },
  {
    id: 'changelog',
    name: { zh: '更新日志草稿', en: 'Changelog draft' },
    prompt: {
      zh: '按区域整理本周合并的 PR，写出发布说明的草稿。',
      en: 'Draft release notes from the pull requests merged this week, grouped by area.',
    },
    frequency: { kind: 'weekly', days: [5], time: '17:00' },
    scope: { level: 'read', web: false },
  },
  {
    id: 'links',
    name: { zh: '文档链接检查', en: 'Docs link check' },
    prompt: {
      zh: '找出文档里失效的链接和它们所在的页面。',
      en: 'Find broken links in the docs and list the pages they are on.',
    },
    frequency: { kind: 'interval', minutes: 360 },
    scope: { level: 'read', web: true },
  },
  {
    id: 'review',
    name: { zh: '每周回顾', en: 'Weekly review' },
    prompt: {
      zh: '总结这周项目里改了什么、还有什么没做完。',
      en: 'Summarize what changed in the project this week and what is still open.',
    },
    frequency: { kind: 'weekly', days: [7], time: '20:00' },
    scope: { level: 'read', web: false },
  },
];

export const INTERVAL_MINUTE_OPTIONS = [5, 10, 15, 30, 60, 120, 180, 240, 360, 480, 720] as const;
export const TIME_LIMIT_MINUTE_OPTIONS = [15, 30, 60, 120, 240] as const;

const ZH_WEEKDAYS: Readonly<Record<number, string>> = {
  1: '周一',
  2: '周二',
  3: '周三',
  4: '周四',
  5: '周五',
  6: '周六',
  7: '周日',
};

const EN_WEEKDAYS: Readonly<Record<number, string>> = {
  1: 'Mon',
  2: 'Tue',
  3: 'Wed',
  4: 'Thu',
  5: 'Fri',
  6: 'Sat',
  7: 'Sun',
};

function trimLeadingZeroHour(time: string): string {
  const m = /^0(\d:\d{2})$/u.exec(time.trim());
  return m ? m[1]! : time.trim();
}

export function formatScheduleWords(freq: ScheduleFrequency, locale: Locale): string {
  if (freq.kind === 'daily') {
    const t = trimLeadingZeroHour(freq.time);
    return locale === 'zh' ? `每天 ${t}` : `Daily ${t}`;
  }
  if (freq.kind === 'weekly') {
    const days = [...new Set(freq.days)].sort((a, b) => a - b);
    const t = trimLeadingZeroHour(freq.time);
    const isWeekdays = days.length === 5 && days.every((d, i) => d === i + 1);
    const isWeekends = days.length === 2 && days[0] === 6 && days[1] === 7;
    if (isWeekdays) return locale === 'zh' ? `工作日 ${t}` : `Weekdays ${t}`;
    if (isWeekends) return locale === 'zh' ? `周末 ${t}` : `Weekends ${t}`;
    if (days.length === 7) return locale === 'zh' ? `每天 ${t}` : `Daily ${t}`;
    const names = days.map((d) => (locale === 'zh' ? ZH_WEEKDAYS[d] : EN_WEEKDAYS[d])).filter(Boolean);
    if (locale === 'zh') {
      return names.length === 1 ? `每${names[0]} ${t}` : `每${names.join('、')} ${t}`;
    }
    return `${names.join(', ')} ${t}`;
  }
  if (freq.kind === 'interval') {
    const mins = Math.max(1, Math.round(freq.minutes));
    if (mins % 60 === 0) {
      const hours = mins / 60;
      return locale === 'zh' ? `每 ${hours} 小时，从 0:00 起算` : `Every ${hours}h`;
    }
    return locale === 'zh' ? `每 ${mins} 分钟` : `Every ${mins}m`;
  }
  if (freq.kind === 'once') {
    const d = new Date(freq.runAt);
    const str = d.toLocaleString(locale === 'zh' ? 'zh-CN' : 'en-US', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    return locale === 'zh' ? `一次 · ${str}` : `Once · ${str}`;
  }
  return `Cron · ${freq.expression.trim()}`;
}

export function formatScopePill(
  scope: ScheduleScope | undefined,
  permissionPreset: 'read-only' | 'workspace-write' | 'danger-full-access' | undefined,
  locale: Locale,
): string {
  if (scope) {
    const base =
      scope.level === 'read'
        ? locale === 'zh'
          ? '只读'
          : 'Read only'
        : scope.level === 'edit'
          ? locale === 'zh'
            ? '编辑项目'
            : 'Edit project'
          : locale === 'zh'
            ? '编辑并运行命令'
            : 'Edit and run commands';
    if (scope.web) {
      return locale === 'zh' ? `${base} · 联网` : `${base} · web`;
    }
    return base;
  }
  if (permissionPreset === 'read-only') return locale === 'zh' ? '只读' : 'Read only';
  if (permissionPreset === 'workspace-write') return locale === 'zh' ? '编辑项目' : 'Edit project';
  return locale === 'zh' ? '编辑并运行命令' : 'Edit and run commands';
}

function parseCronField(field: string, min: number, max: number, normalizeDow = false): Set<number> | undefined {
  const out = new Set<number>();
  for (const rawPart of field.split(',')) {
    const part = rawPart.trim();
    if (!part) return undefined;
    const slashParts = part.split('/');
    if (slashParts.length > 2) return undefined;
    const [rangeStr, stepStr] = slashParts;
    const step = stepStr !== undefined ? Number(stepStr) : 1;
    if (!Number.isInteger(step) || step <= 0) return undefined;

    let start: number;
    let end: number;
    if (rangeStr === '*') {
      start = min;
      end = max;
    } else if (rangeStr?.includes('-')) {
      const dashParts = rangeStr.split('-');
      if (dashParts.length !== 2) return undefined;
      start = Number(dashParts[0]);
      end = Number(dashParts[1]);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start > end) return undefined;
    } else {
      const single = Number(rangeStr);
      if (!Number.isInteger(single)) return undefined;
      start = single;
      end = single;
    }
    if (start < min || end > max) return undefined;
    for (let v = start; v <= end; v += step) {
      out.add(normalizeDow && v === 7 ? 0 : v);
    }
  }
  return out.size > 0 ? out : undefined;
}

export function isValidCronExpression(expression: string): boolean {
  const fields = expression.trim().split(/\s+/u);
  if (fields.length !== 5) return false;
  const [minF, hourF, domF, monthF, dowF] = fields as [string, string, string, string, string];
  return Boolean(
    parseCronField(minF, 0, 59) &&
      parseCronField(hourF, 0, 23) &&
      parseCronField(domF, 1, 31) &&
      parseCronField(monthF, 1, 12) &&
      parseCronField(dowF, 0, 7, true),
  );
}

function computeNextSingleRun(freq: ScheduleFrequency, nowMs: number): number | undefined {
  if (freq.kind === 'daily') {
    const m = /^([01]\d|2[0-3]):([0-5]\d)$/u.exec(freq.time.trim());
    if (!m) return undefined;
    const c = new Date(nowMs);
    c.setHours(Number(m[1]), Number(m[2]), 0, 0);
    if (c.getTime() <= nowMs) c.setDate(c.getDate() + 1);
    return c.getTime();
  }
  if (freq.kind === 'weekly') {
    const m = /^([01]\d|2[0-3]):([0-5]\d)$/u.exec(freq.time.trim());
    if (!m) return undefined;
    const validDays = new Set(freq.days.filter((d) => d >= 1 && d <= 7));
    if (validDays.size === 0) return undefined;
    for (let offset = 0; offset <= 7; offset++) {
      const c = new Date(nowMs);
      c.setDate(c.getDate() + offset);
      c.setHours(Number(m[1]), Number(m[2]), 0, 0);
      const iso = c.getDay() === 0 ? 7 : c.getDay();
      if (validDays.has(iso) && c.getTime() > nowMs) return c.getTime();
    }
    return undefined;
  }
  if (freq.kind === 'interval') {
    const mins = Math.max(5, Math.min(10_080, Math.round(freq.minutes)));
    return nowMs + mins * 60_000;
  }
  if (freq.kind === 'once') {
    return Number.isFinite(freq.runAt) && freq.runAt > nowMs ? freq.runAt : undefined;
  }
  const fields = freq.expression.trim().split(/\s+/u);
  if (fields.length !== 5) return undefined;
  const [minF, hourF, domF, monthF, dowF] = fields as [string, string, string, string, string];
  const minutes = parseCronField(minF, 0, 59);
  const hours = parseCronField(hourF, 0, 23);
  const doms = parseCronField(domF, 1, 31);
  const months = parseCronField(monthF, 1, 12);
  const dows = parseCronField(dowF, 0, 7, true);
  if (!minutes || !hours || !doms || !months || !dows) return undefined;
  const domStar = domF.trim() === '*';
  const dowStar = dowF.trim() === '*';
  const cursor = new Date(nowMs);
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);
  const limitMs = nowMs + 366 * 24 * 60 * 60_000;
  while (cursor.getTime() <= limitMs) {
    if (!months.has(cursor.getMonth() + 1)) {
      cursor.setMonth(cursor.getMonth() + 1, 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }
    const domMatch = doms.has(cursor.getDate());
    const dowMatch = dows.has(cursor.getDay());
    const dayMatch = domStar && dowStar ? true : domStar ? dowMatch : dowStar ? domMatch : domMatch || dowMatch;
    if (!dayMatch) {
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }
    if (!hours.has(cursor.getHours())) {
      cursor.setHours(cursor.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (!minutes.has(cursor.getMinutes())) {
      cursor.setMinutes(cursor.getMinutes() + 1, 0, 0);
      continue;
    }
    return cursor.getTime();
  }
  return undefined;
}

export function previewNextRuns(freq: ScheduleFrequency, nowMs: number, count = 3): number[] {
  const out: number[] = [];
  let cursor = nowMs;
  for (let i = 0; i < count; i++) {
    const next = computeNextSingleRun(freq, cursor);
    if (next === undefined || next <= cursor) break;
    out.push(next);
    cursor = next;
    if (freq.kind === 'once') break;
  }
  return out;
}

export function formatRunTimestamp(ts: number, locale: Locale, nowMs = Date.now()): string {
  const target = new Date(ts);
  const now = new Date(nowMs);
  const sameDay =
    target.getFullYear() === now.getFullYear() &&
    target.getMonth() === now.getMonth() &&
    target.getDate() === now.getDate();
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  const isTomorrow =
    target.getFullYear() === tomorrow.getFullYear() &&
    target.getMonth() === tomorrow.getMonth() &&
    target.getDate() === tomorrow.getDate();
  const hhmm = target.toLocaleTimeString(locale === 'zh' ? 'zh-CN' : 'en-US', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  if (sameDay) return locale === 'zh' ? `今天 ${hhmm}` : `Today ${hhmm}`;
  if (isTomorrow) return locale === 'zh' ? `明天 ${hhmm}` : `Tomorrow ${hhmm}`;
  const md = target.toLocaleDateString(locale === 'zh' ? 'zh-CN' : 'en-US', {
    month: 'short',
    day: 'numeric',
    weekday: 'short',
  });
  return `${md} ${hhmm}`;
}

export function formatDurationMs(ms: number, locale: Locale): string {
  const sec = Math.max(1, Math.round(ms / 1000));
  if (sec < 60) return locale === 'zh' ? `${sec} 秒` : `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  if (min < 60) {
    return locale === 'zh' ? (rem > 0 ? `${min} 分 ${rem} 秒` : `${min} 分钟`) : rem > 0 ? `${min}m ${rem}s` : `${min}m`;
  }
  const h = Math.floor(min / 60);
  const remMin = min % 60;
  return locale === 'zh' ? `${h} 小时 ${remMin} 分` : `${h}h ${remMin}m`;
}
