import type { AccountAutomationConfig, AccountView } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { useT } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import { ChevronRightIcon } from '../../icons.tsx';
import { formatRelativeSyncTime, isAvailableAccount } from './accountUtils.ts';

export function AccountSummaryStrip({
  accounts,
  automation,
  onOpenPolicy,
}: {
  readonly accounts: readonly AccountView[];
  readonly automation?: AccountAutomationConfig;
  readonly onOpenPolicy: () => void;
}) {
  const t = useT();
  const autoSwitchOn = automation?.autoSwitchEnabled === true;
  const threshold = automation?.autoSwitchThresholdPercent ?? 5;
  const strategy = automation?.autoSwitchStrategy ?? 'highest-quota';
  const refreshInterval = automation?.autoRefreshIntervalMin ?? 0;

  const strategyLabel =
    strategy === 'expiring-soon'
      ? t('settings.accounts.summary.strategyExpiringShort')
      : strategy === 'round-robin'
        ? t('settings.accounts.summary.strategyRoundRobinShort')
        : t('settings.accounts.summary.strategyHighestShort');

  const ruleParts: string[] = [t('settings.accounts.summary.autoSwitchRule', threshold, strategyLabel)];
  if (automation?.cacheStickySession) {
    ruleParts.push(t('settings.accounts.summary.cacheStickyShort'));
  }

  const availableCount = accounts.filter(isAvailableAccount).length;
  const expiredCount = accounts.filter((a) => !a.disabled && a.status === 'expired').length;
  const disabledCount = accounts.filter((a) => a.disabled === true).length;

  const healthParts: string[] = [];
  if (accounts.length === 0) {
    healthParts.push(t('settings.accounts.summary.emptyPool'));
  } else {
    healthParts.push(t('settings.accounts.summary.availableCount', availableCount));
    if (expiredCount > 0) healthParts.push(t('settings.accounts.summary.expiredCount', expiredCount));
    if (disabledCount > 0) healthParts.push(t('settings.accounts.summary.disabledCount', disabledCount));
  }

  const syncCaption = formatRelativeSyncTime(accounts, t);
  const autoCheckinOn = automation?.codebuddyAutoCheckin === true;
  const refreshSecondary = autoCheckinOn
    ? `${syncCaption} · ${t('settings.accounts.summary.autoCheckinShort')}`
    : syncCaption;

  return (
    <Card
      data-testid="accounts-summary-strip"
      className="gap-0 overflow-hidden rounded-2xl border border-line/75 bg-surface py-0 shadow-none dark:bg-surface/85 dark:inset-shadow-[0_1px_rgb(255_255_255/4%)]"
    >
      <div className="grid grid-cols-1 divide-y divide-line/55 sm:grid-cols-3 sm:divide-x sm:divide-y-0">
        {/* 列 1：低配额自动切号 */}
        <div className="flex min-w-0 flex-col gap-1 px-4 py-3">
          <span className="text-micro font-medium text-ink-3">
            {t('settings.accounts.summary.autoSwitch')}
          </span>
          <div className="flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className={cn('size-2 shrink-0 rounded-full', autoSwitchOn ? 'bg-green' : 'bg-ink-4')}
            />
            <span className="truncate text-body font-semibold text-ink">
              {autoSwitchOn
                ? t('settings.accounts.summary.enabled')
                : t('settings.accounts.summary.disabled')}
            </span>
          </div>
          <span
            className="truncate text-micro text-ink-3 tabular-nums"
            title={autoSwitchOn ? ruleParts.join(' · ') : t('settings.accounts.summary.autoSwitchOffHint')}
          >
            {autoSwitchOn
              ? ruleParts.join(' · ')
              : t('settings.accounts.summary.autoSwitchOffHint')}
          </span>
        </div>

        {/* 列 2：后台定时刷新 */}
        <div className="flex min-w-0 flex-col gap-1 px-4 py-3">
          <span className="text-micro font-medium text-ink-3">
            {t('settings.accounts.summary.refresh')}
          </span>
          <span className="truncate text-body font-semibold text-ink tabular-nums">
            {refreshInterval > 0
              ? t('settings.accounts.automation.refreshMin', refreshInterval)
              : t('settings.accounts.summary.refreshManual')}
          </span>
          <span className="truncate text-micro text-ink-3 tabular-nums" title={refreshSecondary}>
            {refreshSecondary}
          </span>
        </div>

        {/* 列 3：池内健康状态 + 策略入口 */}
        <div className="flex min-w-0 items-center justify-between gap-2 px-4 py-3">
          <div className="flex min-w-0 flex-col gap-1">
            <span className="text-micro font-medium text-ink-3">
              {t('settings.accounts.summary.poolHealth')}
            </span>
            <span className="truncate text-body font-semibold text-ink tabular-nums">
              {healthParts.join(' · ')}
            </span>
            {automation?.lastAutoSwitch ? (
              <span
                className="truncate text-micro text-ink-3"
                title={t(
                  'settings.accounts.automation.lastSwitch',
                  automation.lastAutoSwitch.toLabel,
                  automation.lastAutoSwitch.reason === 'expired'
                    ? t('settings.accounts.automation.reasonExpired')
                    : t('settings.accounts.automation.reasonQuota'),
                )}
              >
                {t(
                  'settings.accounts.automation.lastSwitch',
                  automation.lastAutoSwitch.toLabel,
                  automation.lastAutoSwitch.reason === 'expired'
                    ? t('settings.accounts.automation.reasonExpired')
                    : t('settings.accounts.automation.reasonQuota'),
                )}
              </span>
            ) : null}
          </div>

          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="shrink-0 text-accent-ink hover:bg-accent-tint/70 hover:text-accent-ink"
            data-testid="accounts-summary-policy"
            onClick={onOpenPolicy}
          >
            <span>{t('settings.accounts.summary.policyAction')}</span>
            <ChevronRightIcon className="size-3" />
          </Button>
        </div>
      </div>
    </Card>
  );
}
