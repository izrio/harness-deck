import type {
  AccountRegion,
  AccountView,
  BackendAccountCapability,
  QuotaWindowView,
} from '@harness-deck/shared';
import type { useT } from '../../../i18n.ts';

export const REGION_DEFAULT_VALUE = '__default__';

export type AccountSortMode = 'default' | 'quota' | 'sessionQuota' | 'expiring' | 'status';
export type AccountViewMode = 'grouped' | 'table';
export type AccountHealthFilter = 'all' | 'available' | 'low' | 'issue';

export interface AccountEditorState {
  readonly isNew: boolean;
  readonly id?: string;
  readonly isSystemDefault?: boolean;
  readonly backendId: string;
  readonly label: string;
  readonly isolateSessions: boolean;
  readonly region: AccountRegion | '';
  readonly tagsText: string;
  readonly notes: string;
  readonly apiKey: string;
  readonly hasSecret: boolean;
  readonly clearApiKey: boolean;
  readonly usageCookie: string;
  readonly hasUsageCookie: boolean;
  readonly clearUsageCookie: boolean;
  readonly setActive: boolean;
}

export interface AggregateQuotaWindow {
  readonly key: string;
  readonly kind: QuotaWindowView['kind'];
  readonly label: string;
  readonly remainingPercent: number;
  readonly severity: 'normal' | 'warning' | 'critical';
  readonly count: number;
}

export function emptyEditor(backendId: string): AccountEditorState {
  return {
    isNew: true,
    backendId,
    label: '',
    isolateSessions: false,
    region: '',
    tagsText: '',
    notes: '',
    apiKey: '',
    hasSecret: false,
    clearApiKey: false,
    usageCookie: '',
    hasUsageCookie: false,
    clearUsageCookie: false,
    setActive: true,
  };
}

export function editorFromAccount(account: AccountView): AccountEditorState {
  return {
    isNew: false,
    id: account.id,
    isSystemDefault: account.isSystemDefault === true,
    backendId: account.backendId,
    label: account.label,
    isolateSessions: account.isolateSessions === true,
    region: account.region ?? '',
    tagsText: (account.tags ?? []).join(', '),
    notes: account.notes ?? '',
    apiKey: '',
    hasSecret: account.hasSecret === true,
    clearApiKey: false,
    usageCookie: '',
    hasUsageCookie: account.hasUsageCookie === true,
    clearUsageCookie: false,
    setActive: false,
  };
}

export function parseTagsInput(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[,，]+/u)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  );
}

/** 过滤内部隐藏窗口（如 Antigravity 3p），供分组池与紧凑表格统一读取。 */
export function visibleQuotaWindows(account: AccountView): readonly QuotaWindowView[] {
  return (account.quota?.windows ?? []).filter((win) => win.label.trim().toLowerCase() !== '3p');
}

export function formatQuotaLabel(win: QuotaWindowView, t: ReturnType<typeof useT>): string {
  const kindLabel =
    win.kind === 'session'
      ? t('settings.accounts.quotaWindow.session')
      : win.kind === 'weekly' || win.kind === 'weeklyModel'
        ? t('settings.accounts.quotaWindow.weekly')
        : t('settings.accounts.quotaWindow.cycle');
  return win.label ? `${kindLabel}·${win.label}` : kindLabel;
}

export function formatQuotaValue(win: QuotaWindowView, t: ReturnType<typeof useT>): string {
  if (win.remainingAmount !== undefined) {
    const unit = win.unit?.trim() || t('usage.credits.unit');
    const rem = new Intl.NumberFormat(undefined, {
      maximumFractionDigits: Number.isInteger(win.remainingAmount) ? 0 : 1,
    }).format(win.remainingAmount);
    if (win.totalAmount !== undefined) {
      const tot = new Intl.NumberFormat(undefined, {
        maximumFractionDigits: Number.isInteger(win.totalAmount) ? 0 : 1,
      }).format(win.totalAmount);
      return `${rem}/${tot} ${unit}`;
    }
    return `${rem} ${unit}`;
  }
  return t('settings.accounts.quotaRemaining', Math.round(win.remainingPercent));
}

export function formatResetCountdown(
  resetsAt: number | undefined,
  t: ReturnType<typeof useT>,
  now: number = Date.now(),
): string | undefined {
  if (!resetsAt || !Number.isFinite(resetsAt)) return undefined;
  const diffMs = resetsAt - now;
  if (diffMs <= 60_000) return t('settings.accounts.quotaResetSoon');
  const totalMin = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMin / (60 * 24));
  const hours = Math.floor((totalMin % (60 * 24)) / 60);
  const mins = totalMin % 60;
  let duration: string;
  if (days > 0) duration = `${days}d ${hours}h`;
  else if (hours > 0) duration = mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  else duration = `${mins}m`;
  return t('settings.accounts.quotaResetIn', duration);
}

const SESSION_WINDOW_MS = 5 * 60 * 60 * 1000;
const WEEKLY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const CYCLE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * 参考 Magpie 的窗口周期进度刻度（`.q-elapsed`）：
 * 基于重置时间戳估算当前周期已流逝百分比，用于与剩余额度条对照判断消耗节奏。
 */
export function estimateWindowElapsedPercent(
  win: QuotaWindowView,
  now: number = Date.now(),
): number | undefined {
  if (!win.resetsAt || !Number.isFinite(win.resetsAt)) return undefined;
  const remainingMs = win.resetsAt - now;
  if (remainingMs <= 0) return undefined;
  const durationMs =
    win.kind === 'session'
      ? SESSION_WINDOW_MS
      : win.kind === 'weekly' || win.kind === 'weeklyModel'
        ? WEEKLY_WINDOW_MS
        : CYCLE_WINDOW_MS;
  if (remainingMs > durationMs * 1.05) return undefined;
  const elapsed = ((durationMs - Math.min(remainingMs, durationMs)) / durationMs) * 100;
  return Math.max(2, Math.min(98, Math.round(elapsed)));
}

/** 参考 Magpie 邮箱打码：对邮箱、API Key 掩码或用户名进行轻量脱敏，方便截图与录屏。 */
export function maskAccountIdentity(identity: string): string {
  const trimmed = identity.trim();
  if (!trimmed) return '';
  const at = trimmed.indexOf('@');
  if (at > 0 && at < trimmed.length - 1) {
    const local = trimmed.slice(0, at);
    const domain = trimmed.slice(at + 1);
    const prefix = local.length <= 2 ? local.slice(0, 1) : local.slice(0, Math.min(2, local.length - 1));
    return `${prefix}***@${domain}`;
  }
  if (trimmed.length <= 4) {
    return `${trimmed[0] ?? '*'}***`;
  }
  return `${trimmed.slice(0, 3)}***${trimmed.slice(-2)}`;
}

export function minVisibleQuotaPercent(acc: AccountView): number {
  const wins = visibleQuotaWindows(acc);
  if (wins.length === 0) return -1;
  return Math.min(...wins.map((w) => Math.max(0, Math.min(100, w.remainingPercent))));
}

export function sessionQuotaPercent(acc: AccountView): number {
  const sessionWin = visibleQuotaWindows(acc).find((w) => w.kind === 'session');
  if (!sessionWin) return -1;
  return Math.max(0, Math.min(100, sessionWin.remainingPercent));
}

export function earliestResetAt(acc: AccountView): number {
  const resets = visibleQuotaWindows(acc)
    .map((w) => w.resetsAt)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
  if (resets.length === 0) return Number.POSITIVE_INFINITY;
  return Math.min(...resets);
}

export function statusSortRank(acc: AccountView): number {
  if (acc.disabled) return 4;
  if (acc.status === 'authenticated') return 0;
  if (acc.status === 'logging-in') return 1;
  if (acc.status === 'expired') return 2;
  return 3;
}

export function isIssueAccount(acc: AccountView): boolean {
  return acc.disabled === true || acc.status === 'expired' || acc.status === 'unauthenticated' || Boolean(acc.error);
}

export function isAvailableAccount(acc: AccountView): boolean {
  return !acc.disabled && acc.status === 'authenticated';
}

export function isLowQuotaAccount(acc: AccountView, thresholdPercent: number = 25): boolean {
  if (!isAvailableAccount(acc)) return false;
  const wins = visibleQuotaWindows(acc);
  if (wins.length === 0) return false;
  return wins.some(
    (w) => w.severity === 'warning' || w.severity === 'critical' || Math.round(w.remainingPercent) <= thresholdPercent,
  );
}

/**
 * 参考 Magpie `.quota-all`：计算同一智能体多账号池的合并平均余量，
 * 仅在存在 ≥2 个启用且未过期的带配额账号时展示。
 */
export function computeAggregatePoolWindows(
  accounts: readonly AccountView[],
  t: ReturnType<typeof useT>,
): readonly AggregateQuotaWindow[] {
  const eligible = accounts.filter((acc) => !acc.disabled && acc.status !== 'expired' && visibleQuotaWindows(acc).length > 0);
  if (eligible.length < 2) return [];

  const buckets = new Map<
    string,
    {
      readonly kind: QuotaWindowView['kind'];
      readonly label: string;
      sum: number;
      count: number;
    }
  >();

  for (const acc of eligible) {
    const seenKeys = new Set<string>();
    for (const win of visibleQuotaWindows(acc)) {
      const normalizedLabel = win.label.trim();
      const key = normalizedLabel ? `${win.kind}:${normalizedLabel.toLowerCase()}` : win.kind;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const pct = Math.max(0, Math.min(100, win.remainingPercent));
      const existing = buckets.get(key);
      if (existing) {
        existing.sum += pct;
        existing.count += 1;
      } else {
        buckets.set(key, {
          kind: win.kind,
          label: formatQuotaLabel(win, t),
          sum: pct,
          count: 1,
        });
      }
    }
  }

  return [...buckets.entries()]
    .slice(0, 3)
    .map(([key, bucket]) => {
      const avg = Math.round(bucket.sum / bucket.count);
      const severity: AggregateQuotaWindow['severity'] =
        avg <= 10 ? 'critical' : avg <= 30 ? 'warning' : 'normal';
      return {
        key,
        kind: bucket.kind,
        label: bucket.label,
        remainingPercent: avg,
        severity,
        count: bucket.count,
      };
    });
}

/** 从账号配额窗口中选出表格视图的「5小时 / 主窗口」与「每周 / 次窗口」两列展示数据。 */
export function pickTableQuotaWindows(
  account: AccountView,
): { readonly primary?: QuotaWindowView; readonly secondary?: QuotaWindowView } {
  const wins = visibleQuotaWindows(account);
  if (wins.length === 0) return {};
  const sessionWin = wins.find((w) => w.kind === 'session');
  const weeklyWin = wins.find((w) => w.kind === 'weekly' || w.kind === 'weeklyModel' || w.kind === 'cycle');
  if (sessionWin || weeklyWin) {
    return {
      ...(sessionWin ? { primary: sessionWin } : {}),
      ...(weeklyWin ? { secondary: weeklyWin } : {}),
    };
  }
  return {
    primary: wins[0],
    secondary: wins[1],
  };
}

export function formatRelativeSyncTime(
  accounts: readonly AccountView[],
  t: ReturnType<typeof useT>,
  now: number = Date.now(),
): string {
  let latest = 0;
  for (const acc of accounts) {
    const ts = Math.max(acc.checkedAt ?? 0, acc.quota?.queriedAt ?? 0);
    if (ts > latest) latest = ts;
  }
  if (!latest) return t('settings.accounts.summary.notSyncedYet');
  const diffMin = Math.max(0, Math.floor((now - latest) / 60_000));
  if (diffMin < 1) return t('settings.accounts.summary.syncedJustNow');
  if (diffMin < 60) return t('settings.accounts.summary.syncedMinsAgo', diffMin);
  return t('settings.accounts.summary.syncedHoursAgo', Math.floor(diffMin / 60));
}

/** 纯基于能力描述符生成添加账号网格卡片的副标题，不按 backend.kind 分支。 */
export function formatBackendPickerSubtitle(
  cap: BackendAccountCapability | undefined,
  t: ReturnType<typeof useT>,
): string {
  if (!cap) return t('settings.accounts.picker.capCli');
  if (cap.loginKind === 'api-key') return t('settings.accounts.picker.capApiKey');
  if (cap.supportsRegion) return t('settings.accounts.picker.capCliRegion');
  if (cap.loginKind === 'oauth-cli') {
    return cap.supportsQuota
      ? t('settings.accounts.picker.capOauthQuota')
      : t('settings.accounts.picker.capOauth');
  }
  if (cap.supportsQuota) return t('settings.accounts.picker.capCliQuota');
  return t('settings.accounts.picker.capCli');
}

export function quotaToneClasses(
  remainingPercent: number,
  severity?: QuotaWindowView['severity'],
): { readonly bar: string; readonly text: string } {
  const pct = Math.max(0, Math.min(100, Math.round(remainingPercent)));
  if (pct <= 10 || severity === 'critical') {
    return { bar: 'bg-red', text: 'text-red' };
  }
  if (pct <= 30 || severity === 'warning') {
    return { bar: 'bg-orange', text: 'text-orange' };
  }
  return { bar: 'bg-brand', text: 'text-ink' };
}
