import { backendCapabilities, type AccountView, type BackendView, type QuotaWindowView } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useT } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import { postToHost } from '../../../vscode.ts';
import { BackendLogo } from '../../BackendLogo.tsx';
import {
  BanIcon,
  CheckIcon,
  ClockIcon,
  LogInIcon,
  LogOutIcon,
  MoreIcon,
  PencilIcon,
  RefreshIcon,
  SpinnerIcon,
  TrashIcon,
} from '../../icons.tsx';
import { formatQuotaLabel, formatQuotaValue, formatResetCountdown } from './accountUtils.ts';

function QuotaRing({
  window: win,
  testId,
  layout,
}: {
  readonly window: QuotaWindowView;
  readonly testId: string;
  readonly layout: 'horizontal' | 'compact';
}) {
  const t = useT();
  const pct = Math.max(0, Math.min(100, Math.round(win.remainingPercent)));
  const radius = 19;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - pct / 100);
  const toneClass =
    pct <= 10 || win.severity === 'critical'
      ? 'text-red'
      : pct <= 30 || win.severity === 'warning'
        ? 'text-orange'
        : 'text-green';
  const label = formatQuotaLabel(win, t);
  const valueText = formatQuotaValue(win, t);
  const resetLabel = formatResetCountdown(win.resetsAt, t);
  const hasExplicitAmount = win.remainingAmount !== undefined;

  const ringSvg = (
    <div className="relative flex size-12 shrink-0 items-center justify-center">
      <svg viewBox="0 0 48 48" className="size-12 -rotate-90" data-slot="quota-ring" aria-hidden="true">
        <circle
          cx="24"
          cy="24"
          r={radius}
          fill="none"
          stroke="var(--line)"
          strokeOpacity="0.55"
          strokeWidth="3.5"
        />
        <circle
          cx="24"
          cy="24"
          r={radius}
          fill="none"
          stroke="currentColor"
          strokeWidth="3.5"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
          className={cn('transition-[stroke-dashoffset] duration-300', toneClass)}
          style={{
            filter: 'drop-shadow(0 0 3px color-mix(in srgb, currentColor 30%, transparent))',
          }}
        />
      </svg>
      <span className="pointer-events-none absolute font-mono text-micro font-semibold text-ink tabular-nums">
        {pct}%
      </span>
    </div>
  );

  if (layout === 'horizontal') {
    return (
      <div
        data-testid={testId}
        className="flex items-center gap-3 rounded-xl bg-canvas/70 px-3 py-2 dark:bg-page/45"
      >
        {ringSvg}
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate text-caption font-medium text-ink" title={label}>
            {label}
          </span>
          <span className="truncate text-micro text-ink-2 tabular-nums">{valueText}</span>
          {resetLabel ? (
            <span className="inline-flex items-center gap-1 text-micro leading-3.5 text-ink-3 tabular-nums">
              <ClockIcon className="size-2.5 shrink-0" />
              <span className="truncate">{resetLabel}</span>
            </span>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid={testId}
      className="flex min-w-0 flex-col items-center gap-1 rounded-xl bg-canvas/70 px-2 py-2 text-center dark:bg-page/45"
    >
      {ringSvg}
      <span className="w-full truncate text-micro font-medium text-ink-2" title={label}>
        {label}
      </span>
      {hasExplicitAmount ? (
        <span className="w-full truncate text-micro text-ink-3 tabular-nums">{valueText}</span>
      ) : (
        <span className="sr-only">{valueText}</span>
      )}
      {resetLabel ? (
        <span className="inline-flex max-w-full items-center gap-1 text-micro leading-3.5 text-ink-3 tabular-nums">
          <ClockIcon className="size-2.5 shrink-0" />
          <span className="truncate">{resetLabel}</span>
        </span>
      ) : null}
    </div>
  );
}

export function AccountQuotaCard({
  backend,
  account,
  channel,
  isRefreshing,
  fetchQuotaEnabled,
  onEdit,
  onDelete,
}: {
  readonly backend: BackendView;
  readonly account: AccountView;
  readonly channel: BackendView['activeChannel'];
  readonly isRefreshing: boolean;
  readonly fetchQuotaEnabled: boolean;
  readonly onEdit: () => void;
  readonly onDelete: () => void;
}) {
  const t = useT();
  const caps = backend.capabilities ?? backendCapabilities(backend);
  const accountCap = caps.account;
  const activeMode = channel?.mode ?? 'official';
  const activeAccountId =
    channel?.mode === 'official' ? (channel.accountId ?? `system:${backend.id}`) : undefined;
  const isCurrent = activeMode === 'official' && activeAccountId === account.id;

  const statusKey = `settings.accounts.status.${account.status}` as const;
  const showUse = !isCurrent;
  const showLogin = accountCap?.loginKind !== 'api-key' || account.isSystemDefault;
  const showLogout = account.status === 'authenticated' || account.status === 'expired';
  const showDelete = !account.isSystemDefault;
  const showDisable = !account.isSystemDefault;
  const hasPrimary = showUse || showLogin || true;
  const hasSecondary = showLogout || showDelete || showDisable;
  const visibleQuotaWindows = (account.quota?.windows ?? []).filter(
    (win) => win.label.trim().toLowerCase() !== '3p',
  );
  const showIdentity = Boolean(account.identity && account.identity !== account.label);

  const switchToOfficial = () => {
    postToHost({
      type: 'setBackendChannel',
      payload: {
        backendId: backend.id,
        mode: 'official',
        accountId: account.id,
      },
    });
  };

  return (
    <Card
      data-testid={`account-row-${account.id}`}
      className={cn(
        'flex flex-col justify-between gap-3 rounded-2xl border p-4 shadow-none transition-colors',
        isCurrent
          ? 'bento-card-default'
          : 'border-line/75 bg-field/55 hover:border-line-strong hover:bg-field/80 dark:bg-surface/65 dark:hover:bg-surface/85 dark:inset-shadow-[0_1px_rgb(255_255_255/4%)]',
        account.disabled && 'opacity-65',
      )}
    >
      {/* 顶部：智能体标识 + 账号名 + 状态圆点 + 快捷菜单 */}
      <div className="flex flex-col gap-2.5">
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-canvas/85 ring-1 ring-inset ring-line/55 dark:bg-page/60">
              <BackendLogo backend={backend} size="sm" />
            </div>
            <div className="flex min-w-0 flex-col">
              <div className="flex items-center gap-1.5">
                <span
                  className={cn(
                    'size-2 shrink-0 rounded-full',
                    isCurrent ? 'bg-green' : account.status === 'expired' ? 'bg-orange' : 'bg-ink-4',
                  )}
                  data-testid={isCurrent ? `account-active-${account.id}` : `account-dot-${account.id}`}
                  aria-label={isCurrent ? t('settings.accounts.activeBadge') : undefined}
                  title={isCurrent ? t('settings.accounts.activeBadge') : undefined}
                />
                <span
                  className={cn(
                    'truncate text-body-sm leading-5',
                    isCurrent ? 'font-semibold text-ink' : 'font-medium text-ink-2',
                  )}
                  title={account.label}
                >
                  {account.label}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-micro text-ink-3">
                <span className="truncate font-medium text-ink-2/85">{backend.name}</span>
                {account.plan ? (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="truncate">{account.plan}</span>
                  </>
                ) : null}
                {account.status === 'logging-in' ? (
                  <span className="inline-flex items-center gap-1 text-accent-ink">
                    <SpinnerIcon className="size-2.5" />
                    <span>{t(statusKey)}</span>
                  </span>
                ) : account.status === 'expired' ? (
                  <span className="font-medium text-orange">{t(statusKey)}</span>
                ) : account.status !== 'authenticated' ? (
                  <span>{t(statusKey)}</span>
                ) : null}
              </div>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="text-ink-3 hover:text-ink"
              disabled={isRefreshing}
              data-testid={`account-refresh-${account.id}`}
              aria-label={t('settings.accounts.refreshOne')}
              title={t('settings.accounts.refreshOne')}
              onClick={() =>
                postToHost({
                  type: 'refreshAccount',
                  payload: { id: account.id, backendId: account.backendId, includeQuota: fetchQuotaEnabled },
                })
              }
            >
              {isRefreshing ? <SpinnerIcon className="size-3.5" /> : <RefreshIcon className="size-3.5" />}
            </Button>

            {hasPrimary || hasSecondary ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className="shrink-0 text-ink-3 hover:text-ink"
                    data-testid={`account-actions-${account.id}`}
                    aria-label={t('common.moreActions')}
                    title={t('common.moreActions')}
                  >
                    <MoreIcon className="size-3.5" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-44">
                  {showUse ? (
                    <DropdownMenuItem
                      className="gap-2 text-body-sm"
                      data-testid={`account-use-${account.id}`}
                      onSelect={switchToOfficial}
                    >
                      <CheckIcon className="size-3.5 text-ink-2" />
                      <span>{t('settings.accounts.use')}</span>
                    </DropdownMenuItem>
                  ) : null}
                  {showLogin ? (
                    <DropdownMenuItem
                      className="gap-2 text-body-sm"
                      data-testid={`account-login-${account.id}`}
                      onSelect={() =>
                        postToHost({ type: 'loginAccount', payload: { id: account.id, backendId: account.backendId } })
                      }
                    >
                      <LogInIcon className="size-3.5 text-ink-2" />
                      <span>
                        {account.status === 'authenticated'
                          ? t('settings.accounts.relogin')
                          : t('settings.accounts.login')}
                      </span>
                    </DropdownMenuItem>
                  ) : null}
                  <DropdownMenuItem
                    className="gap-2 text-body-sm"
                    data-testid={`account-edit-${account.id}`}
                    onSelect={onEdit}
                  >
                    <PencilIcon className="size-3.5 text-ink-2" />
                    <span>{t('settings.accounts.edit')}</span>
                  </DropdownMenuItem>
                  {hasPrimary && hasSecondary ? <DropdownMenuSeparator /> : null}
                  {showDisable ? (
                    <DropdownMenuItem
                      className="gap-2 text-body-sm"
                      data-testid={`account-toggle-disabled-${account.id}`}
                      onSelect={() =>
                        postToHost({
                          type: 'toggleAccountDisabled',
                          payload: { id: account.id, disabled: !account.disabled },
                        })
                      }
                    >
                      <BanIcon className="size-3.5 text-ink-2" />
                      <span>
                        {account.disabled ? t('settings.accounts.enable') : t('settings.accounts.disable')}
                      </span>
                    </DropdownMenuItem>
                  ) : null}
                  {showLogout ? (
                    <DropdownMenuItem
                      className="gap-2 text-body-sm"
                      data-testid={`account-logout-${account.id}`}
                      onSelect={() => postToHost({ type: 'logoutAccount', payload: { id: account.id } })}
                    >
                      <LogOutIcon className="size-3.5 text-ink-2" />
                      <span>{t('settings.accounts.logout')}</span>
                    </DropdownMenuItem>
                  ) : null}
                  {showDelete ? (
                    <DropdownMenuItem
                      variant="destructive"
                      className="gap-2 text-body-sm"
                      data-testid={`account-delete-${account.id}`}
                      onSelect={onDelete}
                    >
                      <TrashIcon className="size-3.5" />
                      <span>{t('settings.accounts.delete')}</span>
                    </DropdownMenuItem>
                  ) : null}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
          </div>
        </div>

        {/* 身份信息与备注 */}
        {showIdentity || account.notes ? (
          <div className="flex flex-col gap-0.5 text-caption text-ink-3">
            {showIdentity ? (
              <span className="truncate font-mono" title={account.identity}>
                {account.identity}
              </span>
            ) : null}
            {account.notes ? (
              <span className="truncate" title={account.notes}>
                {account.notes}
              </span>
            ) : null}
          </div>
        ) : null}

        {/* 环形配额仪表区 */}
        {visibleQuotaWindows.length > 0 ? (
          <div
            className={cn(visibleQuotaWindows.length === 1 ? 'flex flex-col' : 'grid grid-cols-2 gap-2')}
            data-testid={`account-quota-bars-${account.id}`}
          >
            {visibleQuotaWindows.slice(0, 4).map((win, idx) => (
              <QuotaRing
                key={`${win.kind}:${win.label}:${idx}`}
                window={win}
                layout={visibleQuotaWindows.length === 1 ? 'horizontal' : 'compact'}
                testId={`account-quota-ring-${account.id}-${idx}`}
              />
            ))}
          </div>
        ) : null}
      </div>

      {/* 底部：标签/属性与一键切号 */}
      {(account.tags && account.tags.length > 0) ||
      account.isolateSessions ||
      account.disabled ||
      (showUse && !account.disabled) ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line/50 pt-2.5">
          <div className="flex min-w-0 flex-wrap items-center gap-1">
            {account.disabled ? (
              <span className="rounded-md bg-orange-tint/65 px-1.5 py-0.5 text-micro font-medium text-orange">
                {t('settings.accounts.disabledBadge')}
              </span>
            ) : null}
            {account.isolateSessions ? (
              <span className="rounded-md bg-canvas/85 px-1.5 py-0.5 text-micro text-ink-3 dark:bg-page/55">
                {t('settings.accounts.isolatedSessionBadge')}
              </span>
            ) : null}
            {(account.tags ?? []).map((tag) => (
              <span
                key={tag}
                className="rounded-md bg-canvas/85 px-1.5 py-0.5 text-micro text-ink-2 dark:bg-page/55"
              >
                #{tag}
              </span>
            ))}
          </div>

          {showUse && !account.disabled ? (
            <Button
              type="button"
              variant="secondary"
              size="xs"
              className="shrink-0"
              data-testid={`account-quick-use-${account.id}`}
              onClick={switchToOfficial}
            >
              <span>{t('settings.accounts.quickUse')}</span>
            </Button>
          ) : null}
        </div>
      ) : null}
    </Card>
  );
}
