/**
 * 定时任务状态与触发引擎（纯状态变换，便于单元测试）。
 *
 * 每条定时规则保存自身的执行历史（`runs`），产生的后台会话 id 记录在 `hiddenSessionIds` 中，
 * 确保不会进入左侧会话列表或按项目分组的会话列表。
 */
import { randomUUID } from 'node:crypto';
import type {
  AutomationEventSource,
  ScheduleFrequency,
  ScheduleNotifyPolicy,
  ScheduleRule,
  ScheduleRunRecord,
  ScheduleScope,
  ScheduleTrigger,
} from '@harness-deck/shared';
import { normalizeProjectPath } from '../projects/ProjectService.ts';

export const MAX_RUNS_PER_RULE = 30;
export const MAX_HIDDEN_SESSIONS = 1_000;

const EVENT_SOURCES = new Set<AutomationEventSource>([
  'github-pr-comment',
  'ci-failure',
  'git-hook',
  'webhook',
]);

const HOOK_EVENTS = new Set<'post-commit' | 'post-checkout' | 'pre-push' | 'post-merge'>([
  'post-commit',
  'post-checkout',
  'pre-push',
  'post-merge',
]);

const NO_FINDINGS_EN_RE =
  /(?:^|[\s:：,，。.;；!！[\]`*#])(?:NO_FINDINGS|no\s+issues\s+found)(?:$|[\s:：,，。.;；!！[\]`*#])/iu;
const NO_FINDINGS_ZH_RE = /无发现/u;

export interface AutomationEventMatchInput {
  readonly source: AutomationEventSource;
  readonly repoPath?: string;
  readonly branch?: string;
  readonly hookEvent?: string;
}

export interface StoredScheduleData {
  readonly rules: readonly ScheduleRule[];
  readonly hiddenSessionIds: readonly string[];
}

export interface UpsertScheduleInput {
  readonly id?: string;
  readonly name: string;
  readonly prompt: string;
  readonly frequency: ScheduleFrequency;
  readonly backendId: string;
  readonly projectPath: string;
  readonly enabled?: boolean;
  readonly trigger?: ScheduleTrigger;
  readonly notifyPolicy?: ScheduleNotifyPolicy;
  readonly webhookSecret?: string;
  readonly scope?: ScheduleScope;
  readonly permissionPreset?: 'read-only' | 'workspace-write' | 'danger-full-access';
  readonly timeLimitMinutes?: number;
}

function normalizeScheduleTrigger(raw: unknown): ScheduleTrigger {
  if (!raw || typeof raw !== 'object') return { kind: 'schedule' };
  const t = raw as Partial<Extract<ScheduleTrigger, { kind: 'event' }>> & { kind?: unknown };
  if (t.kind !== 'event') return { kind: 'schedule' };
  if (typeof t.source !== 'string' || !EVENT_SOURCES.has(t.source as AutomationEventSource)) {
    return { kind: 'schedule' };
  }
  const source = t.source as AutomationEventSource;
  const repoFilter = typeof t.repoFilter === 'string' && t.repoFilter.trim() ? t.repoFilter.trim() : undefined;
  const branchFilter = typeof t.branchFilter === 'string' && t.branchFilter.trim() ? t.branchFilter.trim() : undefined;
  const hookEvent =
    typeof t.hookEvent === 'string' && HOOK_EVENTS.has(t.hookEvent as 'post-commit' | 'post-checkout' | 'pre-push' | 'post-merge')
      ? t.hookEvent
      : undefined;
  const pollIntervalMinutes =
    typeof t.pollIntervalMinutes === 'number' && Number.isFinite(t.pollIntervalMinutes) && t.pollIntervalMinutes >= 1
      ? Math.min(1_440, Math.round(t.pollIntervalMinutes))
      : undefined;
  const webhookPath = typeof t.webhookPath === 'string' && t.webhookPath.trim() ? t.webhookPath.trim() : undefined;
  return {
    kind: 'event',
    source,
    ...(repoFilter ? { repoFilter } : {}),
    ...(branchFilter ? { branchFilter } : {}),
    ...(hookEvent ? { hookEvent } : {}),
    ...(pollIntervalMinutes !== undefined ? { pollIntervalMinutes } : {}),
    ...(webhookPath ? { webhookPath } : {}),
  };
}

function normalizeNotifyPolicy(raw: unknown): ScheduleNotifyPolicy {
  if (raw === 'always' || raw === 'on-findings' || raw === 'silent') return raw;
  return 'always';
}

function matchesGlobOrExact(pattern: string, value: string): boolean {
  const cleanPattern = pattern.trim();
  if (!cleanPattern || cleanPattern === '*') return true;
  if (!cleanPattern.includes('*')) return value === cleanPattern;
  const escaped = cleanPattern
    .split('*')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'))
    .join('.*');
  return new RegExp(`^${escaped}$`, 'u').test(value);
}

/** 按事件源、仓库、分支与 Git Hook 类型筛选匹配的启用规则。 */
export function findMatchingEventRules(
  rules: readonly ScheduleRule[],
  event: AutomationEventMatchInput,
): readonly ScheduleRule[] {
  const normalizedEventRepo = event.repoPath ? normalizeProjectPath(event.repoPath) : undefined;
  return rules.filter((rule) => {
    if (!rule.enabled) return false;
    const trigger = normalizeScheduleTrigger(rule.trigger);
    if (trigger.kind !== 'event') return false;
    if (trigger.source !== event.source) return false;

    if (trigger.repoFilter) {
      if (!normalizedEventRepo) return false;
      const rawFilter = trigger.repoFilter.replace(/\\/gu, '/');
      const normalizedFilter = normalizeProjectPath(trigger.repoFilter);
      const repoPosix = normalizedEventRepo.replace(/\\/gu, '/');
      const suffix = rawFilter.replace(/^\/+|\/+$/gu, '').toLowerCase();
      const repoMatches =
        normalizedEventRepo === normalizedFilter ||
        (suffix.length > 0 && repoPosix.toLowerCase().endsWith(`/${suffix}`)) ||
        matchesGlobOrExact(rawFilter, repoPosix);
      if (!repoMatches) return false;
    }

    if (trigger.branchFilter) {
      if (!event.branch?.trim()) return false;
      if (!matchesGlobOrExact(trigger.branchFilter, event.branch.trim())) return false;
    }

    if (event.source === 'git-hook' && trigger.hookEvent) {
      if (event.hookEvent !== trigger.hookEvent) return false;
    }

    return true;
  });
}

/** 判断一次运行输出是否包含需要用户关注的可行动发现。 */
export function hasActionableFindings(
  output: string,
  status: 'done' | 'error' | 'cancelled',
): boolean {
  if (status === 'error') return true;
  if (status === 'cancelled') return false;
  const trimmed = output.trim();
  if (!trimmed) return false;
  if (NO_FINDINGS_EN_RE.test(trimmed) || NO_FINDINGS_ZH_RE.test(trimmed)) return false;
  return true;
}

/** 按规则的 `notifyPolicy` 决定本次运行是否应标记未读 / 推送通知。 */
export function shouldNotifyForRule(
  rule: ScheduleRule,
  status: 'done' | 'error' | 'cancelled',
  hasFindings: boolean,
): boolean {
  const policy = normalizeNotifyPolicy(rule.notifyPolicy);
  if (policy === 'silent') return false;
  if (policy === 'on-findings') return status === 'error' || hasFindings;
  return true;
}

function parseTimeHm(time: string): { hours: number; minutes: number } {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/u.exec(time.trim());
  if (!match) return { hours: 9, minutes: 0 };
  return { hours: Number(match[1]), minutes: Number(match[2]) };
}

function isoWeekday(date: Date): number {
  const day = date.getDay();
  return day === 0 ? 7 : day;
}

function parseCronField(field: string, min: number, max: number, normalizeDow = false): Set<number> | undefined {
  const out = new Set<number>();
  const parts = field.split(',');
  if (parts.length === 0) return undefined;
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) return undefined;
    const [rangeStr, stepStr] = part.split('/');
    if (part.split('/').length > 2) return undefined;
    const step = stepStr !== undefined ? Number(stepStr) : 1;
    if (!Number.isInteger(step) || step <= 0) return undefined;

    let start: number;
    let end: number;
    if (rangeStr === '*') {
      start = min;
      end = max;
    } else if (rangeStr?.includes('-')) {
      const [aStr, bStr] = rangeStr.split('-');
      if (rangeStr.split('-').length !== 2) return undefined;
      const a = Number(aStr);
      const b = Number(bStr);
      if (!Number.isInteger(a) || !Number.isInteger(b) || a > b) return undefined;
      start = a;
      end = b;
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

interface ParsedCron {
  readonly minutes: Set<number>;
  readonly hours: Set<number>;
  readonly doms: Set<number>;
  readonly months: Set<number>;
  readonly dows: Set<number>;
  readonly domStar: boolean;
  readonly dowStar: boolean;
}

export function parseCronExpression(expression: string): ParsedCron | undefined {
  const fields = expression.trim().split(/\s+/u);
  if (fields.length !== 5) return undefined;
  const [minF, hourF, domF, monthF, dowF] = fields as [string, string, string, string, string];
  const minutes = parseCronField(minF, 0, 59);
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

function computeNextCronRunAt(expression: string, nowMs: number): number | undefined {
  const parsed = parseCronExpression(expression);
  if (!parsed) return undefined;
  const start = new Date(nowMs);
  start.setSeconds(0, 0);
  start.setMinutes(start.getMinutes() + 1);
  // 最多向前扫描 366 天（按小时/天跳步，极速收敛）
  const limitMs = nowMs + 366 * 24 * 60 * 60_000;
  const cursor = new Date(start.getTime());

  while (cursor.getTime() <= limitMs) {
    if (!parsed.months.has(cursor.getMonth() + 1)) {
      cursor.setMonth(cursor.getMonth() + 1, 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }
    const domMatch = parsed.doms.has(cursor.getDate());
    const dowMatch = parsed.dows.has(cursor.getDay());
    const dayMatch =
      parsed.domStar && parsed.dowStar
        ? true
        : parsed.domStar
          ? dowMatch
          : parsed.dowStar
            ? domMatch
            : domMatch || dowMatch;
    if (!dayMatch) {
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }
    if (!parsed.hours.has(cursor.getHours())) {
      cursor.setHours(cursor.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (!parsed.minutes.has(cursor.getMinutes())) {
      cursor.setMinutes(cursor.getMinutes() + 1, 0, 0);
      continue;
    }
    return cursor.getTime();
  }
  return undefined;
}

/**
 * 计算规则下一次触发时间（毫秒时间戳）。
 * - `daily`：今天（若尚未过点）或明天的 HH:mm
 * - `weekly`：未来 7 天内最近一个匹配星期几的 HH:mm（1=周一 … 7=周日）
 * - `interval`：`nowMs + minutes * 60_000`
 * - `once`：若 `runAt > nowMs` 返回 `runAt`，否则返回 `undefined`
 * - `cron`：标准 5 字段 Cron 表达式（分 时 日 月 星期）的下一次触发时间
 */
export function computeNextRunAt(frequency: ScheduleFrequency, nowMs: number): number | undefined {
  switch (frequency.kind) {
    case 'daily': {
      const { hours, minutes } = parseTimeHm(frequency.time);
      const candidate = new Date(nowMs);
      candidate.setHours(hours, minutes, 0, 0);
      if (candidate.getTime() <= nowMs) {
        candidate.setDate(candidate.getDate() + 1);
      }
      return candidate.getTime();
    }
    case 'weekly': {
      const validDays = new Set(frequency.days.filter((d) => Number.isInteger(d) && d >= 1 && d <= 7));
      if (validDays.size === 0) validDays.add(1);
      const { hours, minutes } = parseTimeHm(frequency.time);
      for (let offset = 0; offset <= 7; offset++) {
        const candidate = new Date(nowMs);
        candidate.setDate(candidate.getDate() + offset);
        candidate.setHours(hours, minutes, 0, 0);
        if (validDays.has(isoWeekday(candidate)) && candidate.getTime() > nowMs) {
          return candidate.getTime();
        }
      }
      return undefined;
    }
    case 'interval': {
      const mins = Math.max(1, Math.min(10_080, Math.round(frequency.minutes)));
      return nowMs + mins * 60_000;
    }
    case 'once': {
      return Number.isFinite(frequency.runAt) && frequency.runAt > nowMs ? frequency.runAt : undefined;
    }
    case 'cron': {
      return computeNextCronRunAt(frequency.expression, nowMs);
    }
  }
}

/** 计算未来连续 `count` 次触发时间戳，便于界面预览「接下来三次」。 */
export function computeNextRuns(frequency: ScheduleFrequency, nowMs: number, count = 3): number[] {
  const result: number[] = [];
  let cursor = nowMs;
  for (let i = 0; i < count; i++) {
    const next = computeNextRunAt(frequency, cursor);
    if (next === undefined || next <= cursor) break;
    result.push(next);
    cursor = next;
    if (frequency.kind === 'once') break;
  }
  return result;
}

/** 启动时恢复数据：清理上次宿主关闭时遗留的 running 状态并重算 nextRunAt。 */
export function parseStoredScheduleData(raw: unknown, nowMs: number, interruptedNote: string): StoredScheduleData {
  if (!raw || typeof raw !== 'object') {
    return { rules: [], hiddenSessionIds: [] };
  }
  const obj = raw as { rules?: unknown; hiddenSessionIds?: unknown };
  const hiddenSessionIds = Array.isArray(obj.hiddenSessionIds)
    ? obj.hiddenSessionIds.filter((id): id is string => typeof id === 'string' && id.length > 0).slice(-MAX_HIDDEN_SESSIONS)
    : [];

  const rules: ScheduleRule[] = [];
  if (Array.isArray(obj.rules)) {
    for (const item of obj.rules) {
      if (!item || typeof item !== 'object') continue;
      const r = item as Partial<ScheduleRule>;
      if (typeof r.id !== 'string' || typeof r.name !== 'string' || typeof r.prompt !== 'string') continue;
      if (!r.frequency || typeof r.frequency !== 'object' || typeof r.backendId !== 'string' || typeof r.projectPath !== 'string') continue;
      const rawRuns = Array.isArray(r.runs) ? r.runs : [];
      const runs: ScheduleRunRecord[] = rawRuns
        .filter((run): run is ScheduleRunRecord => Boolean(run && typeof run === 'object' && typeof (run as ScheduleRunRecord).id === 'string'))
        .map((run) =>
          run.status === 'running'
            ? { ...run, status: 'failed' as const, endedAt: nowMs, error: run.error ?? interruptedNote }
            : run,
        )
        .slice(0, MAX_RUNS_PER_RULE);

      const enabled = Boolean(r.enabled);
      const trigger = normalizeScheduleTrigger(r.trigger);
      const notifyPolicy = normalizeNotifyPolicy(r.notifyPolicy);
      const isEventRule = trigger.kind === 'event';
      const lastStatus = r.lastStatus === 'running' ? 'failed' : r.lastStatus;
      // 事件规则不参与定时调度，nextRunAt 保持 undefined；定时规则沿用既有重算逻辑
      const nextRunAt =
        enabled && !isEventRule
          ? typeof r.nextRunAt === 'number' && Number.isFinite(r.nextRunAt)
            ? r.nextRunAt
            : computeNextRunAt(r.frequency, nowMs)
          : undefined;
      const webhookUrl = typeof r.webhookUrl === 'string' && r.webhookUrl.trim() ? r.webhookUrl.trim() : undefined;

      const scope =
        r.scope &&
        typeof r.scope === 'object' &&
        (r.scope.level === 'read' || r.scope.level === 'edit' || r.scope.level === 'commands')
          ? { level: r.scope.level, web: Boolean(r.scope.web) }
          : undefined;
      const permissionPreset =
        r.permissionPreset === 'read-only' ||
        r.permissionPreset === 'workspace-write' ||
        r.permissionPreset === 'danger-full-access'
          ? r.permissionPreset
          : undefined;
      const timeLimitMinutes =
        typeof r.timeLimitMinutes === 'number' && Number.isFinite(r.timeLimitMinutes) && r.timeLimitMinutes >= 5
          ? Math.min(720, Math.round(r.timeLimitMinutes))
          : undefined;

      const projectPath = normalizeProjectPath(r.projectPath) || r.projectPath;
      rules.push({
        id: r.id,
        name: r.name,
        prompt: r.prompt,
        frequency: r.frequency,
        backendId: r.backendId,
        projectPath,
        enabled: isEventRule ? enabled : enabled && (r.frequency.kind !== 'once' || nextRunAt !== undefined),
        trigger,
        notifyPolicy,
        ...(webhookUrl ? { webhookUrl } : {}),
        ...(scope ? { scope } : {}),
        ...(permissionPreset ? { permissionPreset } : {}),
        ...(timeLimitMinutes !== undefined ? { timeLimitMinutes } : {}),
        createdAt: typeof r.createdAt === 'number' ? r.createdAt : nowMs,
        ...(nextRunAt !== undefined ? { nextRunAt } : {}),
        ...(typeof r.lastRunAt === 'number' ? { lastRunAt: r.lastRunAt } : {}),
        ...(lastStatus ? { lastStatus } : {}),
        runs,
      });
    }
  }
  return { rules, hiddenSessionIds };
}

export function upsertScheduleRule(
  rules: readonly ScheduleRule[],
  input: UpsertScheduleInput,
  nowMs: number,
): { readonly rules: ScheduleRule[]; readonly rule: ScheduleRule } {
  const existing = input.id ? rules.find((r) => r.id === input.id) : undefined;
  const enabled = input.enabled ?? existing?.enabled ?? true;
  const trigger = normalizeScheduleTrigger(input.trigger ?? existing?.trigger);
  const notifyPolicy = normalizeNotifyPolicy(input.notifyPolicy ?? existing?.notifyPolicy);
  const isEventRule = trigger.kind === 'event';
  const nextRunAt = enabled && !isEventRule ? computeNextRunAt(input.frequency, nowMs) : undefined;
  const effectiveEnabled = isEventRule
    ? enabled
    : enabled && (input.frequency.kind !== 'once' || nextRunAt !== undefined);
  const projectPath = normalizeProjectPath(input.projectPath) || input.projectPath;

  const scope = input.scope ?? existing?.scope;
  const permissionPreset = input.permissionPreset ?? existing?.permissionPreset;
  const timeLimitMinutes = input.timeLimitMinutes ?? existing?.timeLimitMinutes;

  const rule: ScheduleRule = {
    id: existing?.id ?? input.id ?? `sched-${randomUUID().slice(0, 8)}`,
    name: input.name.trim(),
    prompt: input.prompt.trim(),
    frequency: input.frequency,
    backendId: input.backendId,
    projectPath,
    enabled: effectiveEnabled,
    trigger,
    notifyPolicy,
    ...(existing?.webhookUrl ? { webhookUrl: existing.webhookUrl } : {}),
    ...(scope ? { scope } : {}),
    ...(permissionPreset ? { permissionPreset } : {}),
    ...(timeLimitMinutes !== undefined ? { timeLimitMinutes } : {}),
    createdAt: existing?.createdAt ?? nowMs,
    ...(effectiveEnabled && nextRunAt !== undefined ? { nextRunAt } : {}),
    ...(existing?.lastRunAt !== undefined ? { lastRunAt: existing.lastRunAt } : {}),
    ...(existing?.lastStatus ? { lastStatus: existing.lastStatus } : {}),
    runs: existing?.runs ?? [],
  };

  const nextRules = existing
    ? rules.map((r) => (r.id === rule.id ? rule : r))
    : [rule, ...rules];
  return { rules: [...nextRules], rule };
}

export function toggleScheduleRule(
  rules: readonly ScheduleRule[],
  id: string,
  enabled: boolean,
  nowMs: number,
): ScheduleRule[] {
  return rules.map((r) => {
    if (r.id !== id) return r;
    const isEventRule = normalizeScheduleTrigger(r.trigger).kind === 'event';
    const { nextRunAt: _omit, ...rest } = r;
    if (isEventRule) {
      return {
        ...rest,
        enabled,
      };
    }
    const nextRunAt = enabled
      ? computeNextRunAt(
          r.frequency.kind === 'once' && r.frequency.runAt <= nowMs
            ? { kind: 'once', runAt: nowMs + 60_000 }
            : r.frequency,
          nowMs,
        )
      : undefined;
    return {
      ...rest,
      enabled: enabled && nextRunAt !== undefined,
      ...(enabled && nextRunAt !== undefined ? { nextRunAt } : {}),
    };
  });
}

export function deleteScheduleRule(rules: readonly ScheduleRule[], id: string): ScheduleRule[] {
  return rules.filter((r) => r.id !== id);
}

/** 找出当前到点且不在运行中的定时规则（自动跳过事件驱动规则）。 */
export function findDueRules(rules: readonly ScheduleRule[], nowMs: number, runningRuleIds: ReadonlySet<string>): ScheduleRule[] {
  return rules.filter(
    (r) =>
      r.enabled &&
      normalizeScheduleTrigger(r.trigger).kind === 'schedule' &&
      r.lastStatus !== 'running' &&
      !runningRuleIds.has(r.id) &&
      r.nextRunAt !== undefined &&
      r.nextRunAt <= nowMs,
  );
}

export function beginScheduleRun(
  rules: readonly ScheduleRule[],
  ruleId: string,
  nowMs: number,
  trigger: 'schedule' | 'manual' | 'event' = 'schedule',
  eventSummary?: string,
): { readonly rules: ScheduleRule[]; readonly run: ScheduleRunRecord | undefined } {
  const target = rules.find((r) => r.id === ruleId);
  if (!target) return { rules: [...rules], run: undefined };
  const cleanSummary = eventSummary?.trim();
  const run: ScheduleRunRecord = {
    id: `run-${randomUUID().slice(0, 8)}`,
    ruleId: target.id,
    startedAt: nowMs,
    status: 'running',
    trigger,
    ...(cleanSummary ? { eventSummary: cleanSummary } : {}),
    backendId: target.backendId,
    projectPath: target.projectPath,
  };
  const nextRules = rules.map((r) => {
    if (r.id !== ruleId) return r;
    const isEventRule = normalizeScheduleTrigger(r.trigger).kind === 'event';
    // 事件规则不推进 nextRunAt 且不因 frequency.kind === 'once' 关闭；定时规则沿用既有逻辑
    const nextEnabled = isEventRule ? r.enabled : r.frequency.kind === 'once' ? false : r.enabled;
    const nextRunAt = !isEventRule && nextEnabled ? computeNextRunAt(r.frequency, nowMs) : undefined;
    const { nextRunAt: _omit, ...rest } = r;
    return {
      ...rest,
      enabled: nextEnabled,
      ...(nextRunAt !== undefined ? { nextRunAt } : {}),
      lastRunAt: nowMs,
      lastStatus: 'running' as const,
      runs: [run, ...r.runs].slice(0, MAX_RUNS_PER_RULE),
    };
  });
  return { rules: nextRules, run };
}

export function attachRunSessionId(
  rules: readonly ScheduleRule[],
  ruleId: string,
  runId: string,
  sessionId: string,
): ScheduleRule[] {
  return rules.map((r) =>
    r.id === ruleId
      ? {
          ...r,
          runs: r.runs.map((run) => (run.id === runId ? { ...run, sessionId } : run)),
        }
      : r,
  );
}

export function finishScheduleRun(
  rules: readonly ScheduleRule[],
  ruleId: string,
  runId: string,
  outcome: {
    readonly status: 'succeeded' | 'failed' | 'cancelled';
    readonly endedAt: number;
    readonly sessionId?: string;
    readonly output?: string;
    readonly error?: string;
    readonly eventSummary?: string;
    readonly hasFindings?: boolean;
  },
): ScheduleRule[] {
  return rules.map((r) => {
    if (r.id !== ruleId) return r;
    const isEventRule = normalizeScheduleTrigger(r.trigger).kind === 'event';
    const nextRunAt = !isEventRule && r.enabled ? computeNextRunAt(r.frequency, outcome.endedAt) : undefined;
    const mappedStatus: 'done' | 'error' | 'cancelled' =
      outcome.status === 'failed' ? 'error' : outcome.status === 'cancelled' ? 'cancelled' : 'done';
    const effectiveHasFindings =
      outcome.hasFindings !== undefined
        ? outcome.hasFindings
        : hasActionableFindings(outcome.output ?? '', mappedStatus);
    const shouldMarkUnread = shouldNotifyForRule(r, mappedStatus, effectiveHasFindings);
    const cleanSummary = outcome.eventSummary?.trim();
    const { nextRunAt: _omit, ...rest } = r;
    return {
      ...rest,
      ...(nextRunAt !== undefined ? { nextRunAt } : {}),
      lastStatus: outcome.status,
      runs: r.runs.map((run) => {
        if (run.id !== runId) return run;
        const { unread: _prevUnread, ...runRest } = run;
        return {
          ...runRest,
          status: outcome.status,
          endedAt: outcome.endedAt,
          ...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}),
          ...(outcome.output ? { output: outcome.output } : {}),
          ...(outcome.error ? { error: outcome.error } : {}),
          ...(cleanSummary ? { eventSummary: cleanSummary } : {}),
          hasFindings: effectiveHasFindings,
          ...(shouldMarkUnread ? { unread: true } : {}),
        };
      }),
    };
  });
}

export function markScheduleRunAsRead(
  rules: readonly ScheduleRule[],
  ruleId?: string,
  runId?: string,
): ScheduleRule[] {
  return rules.map((r) => {
    if (ruleId && r.id !== ruleId) return r;
    const changed = r.runs.some((run) => (!runId || run.id === runId) && run.unread);
    if (!changed) return r;
    return {
      ...r,
      runs: r.runs.map((run) => {
        if (runId && run.id !== runId) return run;
        const { unread: _omit, ...rest } = run;
        return rest;
      }),
    };
  });
}

export function appendHiddenSessionId(existing: readonly string[], sessionId: string): string[] {
  if (!sessionId || existing.includes(sessionId)) return [...existing];
  return [...existing, sessionId].slice(-MAX_HIDDEN_SESSIONS);
}
