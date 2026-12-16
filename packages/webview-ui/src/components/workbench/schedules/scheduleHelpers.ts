import type { ScheduleFrequency, ScheduleRule, ScheduleScope } from '@harness-deck/shared';

export interface RoutineDraft {
  readonly name: string;
  readonly prompt: string;
  readonly frequency: ScheduleFrequency;
  readonly backendId: string;
  readonly projectPath: string;
  readonly scope: ScheduleScope;
  readonly timeLimitMinutes: number;
  readonly enabled: boolean;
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
