import type {
  AutomationEventSource,
  Locale,
  ScheduleFrequency,
  ScheduleNotifyPolicy,
  ScheduleRule,
  ScheduleScope,
  ScheduleTrigger,
} from '@harness-deck/shared';
import type { Translate } from '../../../i18n.ts';
import { formatScheduleWords } from '../../../lib/scheduleFormat.ts';

export type GitHookEventName = NonNullable<Extract<ScheduleTrigger, { kind: 'event' }>['hookEvent']>;

export const AUTOMATION_EVENT_SOURCES: readonly AutomationEventSource[] = [
  'github-pr-comment',
  'ci-failure',
  'git-hook',
  'webhook',
];

export const GIT_HOOK_EVENTS: readonly GitHookEventName[] = [
  'post-commit',
  'post-checkout',
  'pre-push',
  'post-merge',
];

export const SCHEDULE_NOTIFY_POLICIES: readonly ScheduleNotifyPolicy[] = [
  'always',
  'on-findings',
  'silent',
];

export interface RoutineDraft {
  readonly name: string;
  readonly prompt: string;
  readonly frequency: ScheduleFrequency;
  readonly backendId: string;
  readonly projectPath: string;
  readonly scope: ScheduleScope;
  readonly timeLimitMinutes: number;
  readonly enabled: boolean;
  readonly trigger: ScheduleTrigger;
  readonly notifyPolicy: ScheduleNotifyPolicy;
  readonly webhookSecret?: string;
}

export function normalizeTrigger(trigger?: ScheduleTrigger): ScheduleTrigger {
  if (!trigger || trigger.kind === 'schedule') {
    return { kind: 'schedule' };
  }
  return trigger;
}

export function normalizeNotifyPolicy(policy?: ScheduleNotifyPolicy): ScheduleNotifyPolicy {
  if (policy === 'on-findings' || policy === 'silent') return policy;
  return 'always';
}

export function toMutableTrigger(trigger: ScheduleTrigger): ScheduleTrigger {
  if (trigger.kind !== 'event') {
    return { kind: 'schedule' };
  }
  const branchFilter = trigger.branchFilter?.trim();
  const repoFilter = trigger.repoFilter?.trim();
  const webhookPath = trigger.webhookPath?.trim();
  const pollInterval =
    trigger.source === 'github-pr-comment' || trigger.source === 'ci-failure'
      ? Math.max(1, Math.min(1_440, Math.round(trigger.pollIntervalMinutes ?? 5)))
      : undefined;
  const hookEvent =
    trigger.source === 'git-hook' ? (trigger.hookEvent ?? 'post-commit') : undefined;
  return {
    kind: 'event',
    source: trigger.source,
    ...(repoFilter ? { repoFilter } : {}),
    ...(branchFilter ? { branchFilter } : {}),
    ...(hookEvent ? { hookEvent } : {}),
    ...(pollInterval !== undefined ? { pollIntervalMinutes: pollInterval } : {}),
    ...(webhookPath ? { webhookPath } : {}),
  };
}

export function formatEventSourceLabel(source: AutomationEventSource, t: Translate): string {
  switch (source) {
    case 'github-pr-comment':
      return t('wb.schedules.eventSource.github-pr-comment');
    case 'ci-failure':
      return t('wb.schedules.eventSource.ci-failure');
    case 'git-hook':
      return t('wb.schedules.eventSource.git-hook');
    case 'webhook':
      return t('wb.schedules.eventSource.webhook');
  }
}

export function formatHookEventLabel(hookEvent: GitHookEventName, t: Translate): string {
  switch (hookEvent) {
    case 'post-commit':
      return t('wb.schedules.hookEvent.post-commit');
    case 'post-checkout':
      return t('wb.schedules.hookEvent.post-checkout');
    case 'pre-push':
      return t('wb.schedules.hookEvent.pre-push');
    case 'post-merge':
      return t('wb.schedules.hookEvent.post-merge');
  }
}

export function formatTriggerSummary(
  rule: Pick<ScheduleRule, 'trigger' | 'frequency'>,
  t: Translate,
  locale?: Locale,
): string {
  const trigger = rule.trigger;
  if (trigger?.kind === 'event') {
    const parts: string[] = [formatEventSourceLabel(trigger.source, t)];
    if (trigger.source === 'git-hook' && trigger.hookEvent) {
      parts.push(trigger.hookEvent);
    } else if (
      (trigger.source === 'github-pr-comment' || trigger.source === 'ci-failure') &&
      trigger.pollIntervalMinutes
    ) {
      parts.push(t('wb.schedules.timeLimitMin', trigger.pollIntervalMinutes));
    }
    if (trigger.branchFilter?.trim()) {
      parts.push(trigger.branchFilter.trim());
    }
    return parts.join(' · ');
  }
  const resolvedLocale: Locale = locale ?? (t('wb.schedules.badgeSchedule') === '定时' ? 'zh' : 'en');
  return formatScheduleWords(rule.frequency, resolvedLocale);
}

export function formatNotifyPolicy(policy: ScheduleNotifyPolicy | undefined, t: Translate): string {
  switch (policy) {
    case 'on-findings':
      return t('wb.schedules.notifyPolicy.on-findings');
    case 'silent':
      return t('wb.schedules.notifyPolicy.silent');
    default:
      return t('wb.schedules.notifyPolicy.always');
  }
}

export function projectBaseName(p: string): string {
  const clean = p.replace(/\\/gu, '/').replace(/\/+$/u, '');
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

export function inferScope(rule: ScheduleRule): ScheduleScope {
  if (rule.scope) return rule.scope;
  if (rule.permissionPreset === 'read-only') return { level: 'read', web: false };
  if (rule.permissionPreset === 'workspace-write') return { level: 'edit', web: false };
  return { level: 'commands', web: false };
}

export function mapScopeToPermission(
  scope: ScheduleScope,
): 'read-only' | 'workspace-write' | 'danger-full-access' {
  if (scope.level === 'read') return 'read-only';
  if (scope.level === 'edit') return 'workspace-write';
  return 'danger-full-access';
}

export function toMutableFrequency(freq: ScheduleFrequency) {
  return freq.kind === 'weekly'
    ? { kind: 'weekly' as const, days: [...freq.days], time: freq.time }
    : freq;
}

export function defaultOnceDateParts(runAt?: number): { readonly date: string; readonly time: string } {
  const d = new Date(runAt && runAt > Date.now() ? runAt : Date.now() + 60 * 60_000);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return { date: `${yyyy}-${mm}-${dd}`, time: `${hh}:${mi}` };
}

export function parseOnceDateParts(date: string, time: string): number {
  const parsed = Date.parse(`${date}T${time}:00`);
  return Number.isFinite(parsed) ? parsed : Date.now() + 60 * 60_000;
}
