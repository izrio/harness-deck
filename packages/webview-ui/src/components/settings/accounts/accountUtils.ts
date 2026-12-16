import type { AccountRegion, AccountView, QuotaWindowView } from '@harness-deck/shared';
import type { useT } from '../../../i18n.ts';

export const REGION_DEFAULT_VALUE = '__default__';

export type AccountSortMode = 'default' | 'quota' | 'status';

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
  readonly usageCookie: string;
  readonly hasUsageCookie: boolean;
  readonly setActive: boolean;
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
    usageCookie: '',
    hasUsageCookie: false,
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
    usageCookie: '',
    hasUsageCookie: account.hasUsageCookie === true,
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

export function formatResetCountdown(resetsAt: number | undefined, t: ReturnType<typeof useT>): string | undefined {
  if (!resetsAt || !Number.isFinite(resetsAt)) return undefined;
  const diffMs = resetsAt - Date.now();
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

export function minVisibleQuotaPercent(acc: AccountView): number {
  const wins = (acc.quota?.windows ?? []).filter((w) => w.label.trim().toLowerCase() !== '3p');
  if (wins.length === 0) return -1;
  return Math.min(...wins.map((w) => Math.max(0, Math.min(100, w.remainingPercent))));
}

export function statusSortRank(acc: AccountView): number {
  if (acc.disabled) return 4;
  if (acc.status === 'authenticated') return 0;
  if (acc.status === 'logging-in') return 1;
  if (acc.status === 'expired') return 2;
  return 3;
}
