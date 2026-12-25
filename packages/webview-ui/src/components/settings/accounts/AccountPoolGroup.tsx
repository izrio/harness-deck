import { useMemo, useState } from 'react';
import {
  backendCapabilities,
  isProviderReadyForBackend,
  type AccountCheckinStatus,
  type AccountView,
  type BackendView,
  type ProviderView,
} from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useT } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import { setSettingsTab } from '../../../store.ts';
import { postToHost } from '../../../vscode.ts';
import { BackendLogo } from '../../BackendLogo.tsx';
import {
  CalendarCheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ErrorIcon,
  EyeIcon,
  EyeOffIcon,
  LogInIcon,
  PlusIcon,
  RefreshIcon,
  SpinnerIcon,
} from '../../icons.tsx';
import { AccountActionsMenu } from './AccountActionsMenu.tsx';
import { AggregateQuotaPill, QuotaBar } from './QuotaBar.tsx';
import {
  computeAggregatePoolWindows,
  maskAccountIdentity,
  visibleQuotaWindows,
} from './accountUtils.ts';

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

export function AccountCheckinBadge({
  accountId,
  checkin,
}: {
  readonly accountId: string;
  readonly checkin: AccountCheckinStatus;
}) {
  const t = useT();
  const isSuccess = checkin.outcome === 'claimed' || checkin.outcome === 'done';
  const isFailed = checkin.outcome === 'failed';
  const label = isSuccess
    ? checkin.credit !== undefined
      ? t('settings.accounts.checkin.badgeDoneCredits', checkin.credit)
      : t('settings.accounts.checkin.badgeDone')
    : isFailed
      ? t('settings.accounts.checkin.badgeFailed')
      : checkin.outcome === 'inactive'
        ? t('settings.accounts.checkin.badgeInactive')
        : t('settings.accounts.checkin.badgeIneligible');

  const tooltipParts: string[] = [];
  if (checkin.streak !== undefined) {
    tooltipParts.push(t('settings.accounts.checkin.streak', checkin.streak));
  }
  if (checkin.message) {
    tooltipParts.push(checkin.message);
  }
  const tooltipText = tooltipParts.join(' · ');

  const pill = (
    <span
      tabIndex={tooltipText ? 0 : undefined}
      data-testid={`account-checkin-badge-${accountId}`}
      data-outcome={checkin.outcome}
      className={cn(
        'inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-micro font-medium',
        tooltipText && 'cursor-help',
        isSuccess
          ? 'bg-green-tint text-green dark:bg-green/15'
          : isFailed
            ? 'bg-red-tint text-red'
            : 'bg-field text-ink-3 dark:bg-hover/80',
      )}
    >
      {isFailed ? (
        <ErrorIcon className="size-2.5 shrink-0" />
      ) : (
        <CalendarCheckIcon className="size-2.5 shrink-0" />
      )}
      <span>{label}</span>
    </span>
  );

  if (!tooltipText) return pill;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{pill}</TooltipTrigger>
      <TooltipContent className="max-w-72 break-words">{tooltipText}</TooltipContent>
    </Tooltip>
  );
}

function AccountPoolRow({
  backend,
  account,
  isCurrent,
  isRefreshing,
  isCheckingIn,
  fetchQuotaEnabled,
  maskIdentity,
  onUse,
  onEdit,
  onLogout,
  onDelete,
}: {
  readonly backend: BackendView;
  readonly account: AccountView;
  readonly isCurrent: boolean;
  readonly isRefreshing: boolean;
  readonly isCheckingIn: boolean;
  readonly fetchQuotaEnabled: boolean;
  readonly maskIdentity: boolean;
  readonly onUse: () => void;
  readonly onEdit: () => void;
  readonly onLogout: () => void;
  readonly onDelete: () => void;
}) {
  const t = useT();
  const [revealed, setRevealed] = useState(false);
  const caps = backend.capabilities ?? backendCapabilities(backend);
  const accountCap = caps.account;

  const windows = visibleQuotaWindows(account);
  const showIdentity = Boolean(account.identity && account.identity !== account.label);
  const effectiveMasked = maskIdentity && !revealed;
  const displayedIdentity =
    showIdentity && account.identity
      ? effectiveMasked
        ? maskAccountIdentity(account.identity)
        : account.identity
      : undefined;
  const statusKey = `settings.accounts.status.${account.status}` as const;
  const needsLoginAction =
    !account.disabled &&
    (account.status === 'expired' || account.status === 'unauthenticated') &&
    (accountCap?.loginKind !== 'api-key' || account.isSystemDefault);

  return (
    <div
      data-testid={`account-row-${account.id}`}
      data-active={isCurrent ? 'true' : 'false'}
      className={cn(
        'group/acct flex flex-col gap-2.5 px-4 py-3 transition-colors lg:flex-row lg:items-center lg:gap-4',
        isCurrent
          ? 'bg-accent-tint/30 dark:bg-accent-tint/18'
          : 'hover:bg-hover/40 dark:hover:bg-hover/30',
        account.disabled && 'opacity-60',
      )}
    >
      {/* 左侧：状态圆点 + 名称 + 套餐 + 状态标签 + 邮箱/标签/备注 */}
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span
            className={cn(
              'size-2 shrink-0 rounded-full',
              isCurrent
                ? 'bg-green'
                : account.error?.trim()
                  ? 'bg-red'
                  : account.status === 'expired'
                    ? 'bg-orange'
                    : 'bg-ink-4',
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

          {account.isSystemDefault && account.label !== t('settings.accounts.systemBadge') ? (
            <span className="shrink-0 rounded-md bg-field px-1.5 py-0.5 text-micro text-ink-3 dark:bg-hover/80">
              {t('settings.accounts.systemBadge')}
            </span>
          ) : null}

          {account.plan ? (
            <span className="shrink-0 rounded-md bg-field px-1.5 py-0.5 text-micro font-medium text-ink-2 dark:bg-hover/85">
              {account.plan}
            </span>
          ) : null}

          {account.error?.trim() ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <span
                  tabIndex={0}
                  data-testid={`account-error-${account.id}`}
                  aria-label={`${t('settings.accounts.errorBadge')}: ${account.error.trim()}`}
                  className="inline-flex shrink-0 cursor-help items-center gap-1 rounded-md bg-red-tint px-1.5 py-0.5 text-micro font-medium text-red"
                >
                  <ErrorIcon className="size-2.5 shrink-0" />
                  <span>{t('settings.accounts.errorBadge')}</span>
                </span>
              </TooltipTrigger>
              <TooltipContent className="max-w-72 break-words">{account.error.trim()}</TooltipContent>
            </Tooltip>
          ) : null}

          {account.disabled ? (
            <span className="shrink-0 rounded-md bg-orange-tint px-1.5 py-0.5 text-micro font-medium text-orange dark:bg-orange/15">
              {t('settings.accounts.disabledBadge')}
            </span>
          ) : account.status === 'logging-in' ? (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-accent-tint px-1.5 py-0.5 text-micro font-medium text-accent-ink">
              <SpinnerIcon className="size-2.5" />
              <span>{t(statusKey)}</span>
            </span>
          ) : account.status === 'expired' ? (
            <span className="shrink-0 rounded-md bg-orange-tint px-1.5 py-0.5 text-micro font-medium text-orange dark:bg-orange/15">
              {t(statusKey)}
            </span>
          ) : account.status !== 'authenticated' ? (
            <span className="shrink-0 rounded-md bg-field px-1.5 py-0.5 text-micro text-ink-3 dark:bg-hover/80">
              {t(statusKey)}
            </span>
          ) : null}

          {accountCap?.supportsCheckin && account.checkin ? (
            <AccountCheckinBadge accountId={account.id} checkin={account.checkin} />
          ) : null}

          {displayedIdentity ? (
            <span className="inline-flex min-w-0 items-center gap-1 text-caption text-ink-3">
              <span
                className="truncate font-mono"
                data-testid={`account-identity-${account.id}`}
                title={effectiveMasked ? undefined : account.identity}
              >
                {displayedIdentity}
              </span>
              {maskIdentity ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="text-ink-3 opacity-70 transition-opacity hover:text-ink group-hover/acct:opacity-100"
                  data-testid={`account-reveal-${account.id}`}
                  aria-pressed={revealed}
                  aria-label={
                    revealed ? t('settings.accounts.hideIdentity') : t('settings.accounts.revealIdentity')
                  }
                  title={
                    revealed ? t('settings.accounts.hideIdentity') : t('settings.accounts.revealIdentity')
                  }
                  onClick={() => setRevealed((v) => !v)}
                >
                  {revealed ? <EyeOffIcon className="size-3" /> : <EyeIcon className="size-3" />}
                </Button>
              ) : null}
            </span>
          ) : null}

          {account.isolateSessions ? (
            <span className="shrink-0 rounded-md bg-field/85 px-1.5 py-0.5 text-micro text-ink-3 dark:bg-page/55">
              {t('settings.accounts.isolatedSessionBadge')}
            </span>
          ) : null}

          {(account.tags ?? []).map((tag) => (
            <span
              key={tag}
              className="shrink-0 rounded-md bg-field/85 px-1.5 py-0.5 text-micro text-ink-2 dark:bg-page/55"
            >
              #{tag}
            </span>
          ))}
        </div>

        {account.notes ? (
          <div className="pl-4 text-micro text-ink-3 truncate" title={account.notes}>
            {account.notes}
          </div>
        ) : null}
      </div>

      {/* 中右侧：Magpie 风格水平配额条 */}
      {windows.length > 0 ? (
        <div
          data-testid={`account-quota-bars-${account.id}`}
          className={cn(
            'grid w-full shrink-0 gap-x-4 gap-y-2 lg:w-[340px]',
            windows.length === 1
              ? 'grid-cols-1 lg:w-[220px]'
              : windows.length >= 3
                ? 'grid-cols-1 sm:grid-cols-3 lg:w-[460px]'
                : 'grid-cols-1 sm:grid-cols-2',
          )}
        >
          {windows.slice(0, 3).map((win, idx) => (
            <QuotaBar
              key={`${win.kind}:${win.label}:${idx}`}
              window={win}
              variant="inline"
              testId={`account-quota-bar-${account.id}-${idx}`}
            />
          ))}
        </div>
      ) : null}

      {/* 最右侧：快捷动作 + 单号刷新 + 更多菜单 */}
      <div className="flex shrink-0 items-center justify-end gap-1">
        {needsLoginAction ? (
          <Button
            type="button"
            variant="outline"
            size="xs"
            className="border-orange/45 text-orange hover:bg-orange-tint/70 hover:text-orange"
            data-testid={`account-quick-login-${account.id}`}
            onClick={() =>
              postToHost({ type: 'loginAccount', payload: { id: account.id, backendId: account.backendId } })
            }
          >
            <LogInIcon className="size-3" />
            <span>
              {account.status === 'expired'
                ? t('settings.accounts.relogin')
                : t('settings.accounts.login')}
            </span>
          </Button>
        ) : null}

        {accountCap?.supportsCheckin && !account.disabled && account.status !== 'unauthenticated' ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className={cn(
              'text-ink-3 hover:text-ink',
              (account.checkin?.outcome === 'claimed' || account.checkin?.outcome === 'done') &&
                'text-green hover:text-green',
            )}
            disabled={isCheckingIn}
            data-testid={`account-checkin-${account.id}`}
            aria-label={t('settings.accounts.checkin.one')}
            title={t('settings.accounts.checkin.one')}
            onClick={() =>
              postToHost({
                type: 'checkinAccount',
                payload: { id: account.id, backendId: account.backendId },
              })
            }
          >
            {isCheckingIn ? (
              <SpinnerIcon className="size-3.5" />
            ) : (
              <CalendarCheckIcon className="size-3.5" />
            )}
          </Button>
        ) : null}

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

        <AccountActionsMenu
          backend={backend}
          account={account}
          isCurrent={isCurrent}
          onUse={onUse}
          onEdit={onEdit}
          onLogout={onLogout}
          onDelete={onDelete}
        />
      </div>
    </div>
  );
}

/**
 * Magpie 风格统一智能体账号池分组卡：
 * 将智能体渠道路由（官方 / 第三方服务商）直接集成至卡片头部，
 * 避免原页面「上方账号卡 + 下方重复渠道路由矩阵」的心智割裂。
 */
export function AccountPoolGroup({
  backend,
  accounts,
  totalAccountCount,
  hasSystemDefault,
  providers,
  protocolGatewayEnabled,
  channel,
  refreshingSet,
  checkinInFlightSet = EMPTY_STRING_SET,
  fetchQuotaEnabled,
  maskIdentity,
  onAdd,
  onEdit,
  onLogout,
  onDelete,
}: {
  readonly backend: BackendView;
  readonly accounts: readonly AccountView[];
  readonly totalAccountCount: number;
  readonly hasSystemDefault: boolean;
  readonly providers: readonly ProviderView[];
  readonly protocolGatewayEnabled: boolean;
  readonly channel: BackendView['activeChannel'];
  readonly refreshingSet: ReadonlySet<string>;
  readonly checkinInFlightSet?: ReadonlySet<string>;
  readonly fetchQuotaEnabled: boolean;
  readonly maskIdentity: boolean;
  readonly onAdd: () => void;
  readonly onEdit: (account: AccountView) => void;
  readonly onLogout: (account: AccountView) => void;
  readonly onDelete: (account: AccountView) => void;
}) {
  const t = useT();
  const [showOfficialUnderProvider, setShowOfficialUnderProvider] = useState(false);

  const caps = backend.capabilities ?? backendCapabilities(backend);
  const accountCap = caps.account;
  const supportsProvider = caps.protocols.kind === 'supported';

  const compatibleProviders = useMemo(
    () =>
      supportsProvider
        ? providers.filter((p) => isProviderReadyForBackend(p, backend, { protocolGatewayEnabled }))
        : [],
    [supportsProvider, providers, backend, protocolGatewayEnabled],
  );

  const activeMode = channel?.mode ?? 'official';
  const activeAccountId =
    channel?.mode === 'official' ? (channel.accountId ?? `system:${backend.id}`) : undefined;
  const activeProviderId = channel?.mode === 'provider' ? channel.providerId : undefined;

  const aggregateWindows = useMemo(
    () => (activeMode === 'official' ? computeAggregatePoolWindows(accounts, t) : []),
    [activeMode, accounts, t],
  );

  const switchToOfficial = (accountId?: string) => {
    postToHost({
      type: 'setBackendChannel',
      payload: {
        backendId: backend.id,
        mode: 'official',
        accountId: accountId ?? activeAccountId ?? `system:${backend.id}`,
      },
    });
  };

  const switchToProvider = (providerId: string) => {
    if (!providerId) return;
    postToHost({
      type: 'setBackendChannel',
      payload: {
        backendId: backend.id,
        mode: 'provider',
        providerId,
      },
    });
  };

  const renderRows = activeMode === 'official' || showOfficialUnderProvider;

  return (
    <Card
      data-testid={`account-backend-card-${backend.id}`}
      className="gap-0 overflow-hidden rounded-2xl border border-line/75 bg-surface py-0 shadow-none dark:bg-surface/85 dark:inset-shadow-[0_1px_rgb(255_255_255/4%)]"
    >
      {/* 分组头部：品牌标识 + 账号数 + 内联官方/服务商切换 + 添加按钮 */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 px-4 py-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <BackendLogo backend={backend} size="sm" />
          <span className="truncate text-body font-semibold tracking-tight text-ink">
            {backend.name}
          </span>

          {activeMode === 'provider' ? (
            <span className="inline-flex items-center gap-1.5 text-caption text-ink-3">
              <span aria-hidden="true" className="size-1.5 rounded-full bg-green" />
              <span>{t('settings.accounts.pool.routedToProvider')}</span>
            </span>
          ) : (
            <span className="font-mono text-caption text-ink-3 tabular-nums">
              {t('settings.accounts.accountCount', totalAccountCount)}
            </span>
          )}

          {!supportsProvider ? (
            <span
              className="rounded-md bg-field px-1.5 py-0.5 text-micro text-ink-3 dark:bg-hover/80"
              title={t('settings.accounts.accountOnlyHint')}
            >
              {t('settings.accounts.pool.officialOnlyBadge')}
            </span>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* 官方 / 服务商 渠道分段切换 */}
          <div
            className="inline-flex h-ctl-sm items-center gap-0.5 rounded-lg bg-field/85 p-0.5 ring-1 ring-inset ring-line/65 dark:bg-page/65"
            role="group"
            aria-label={t('model.channel.label')}
          >
            <Button
              type="button"
              variant="ghost"
              size="xs"
              aria-pressed={activeMode === 'official'}
              data-testid={`channel-official-${backend.id}`}
              className={cn(
                'px-2.5',
                activeMode === 'official'
                  ? 'bg-accent-tint font-medium text-accent-ink ring-1 ring-inset ring-brand/35 hover:bg-accent-tint hover:text-accent-ink'
                  : 'text-ink-3 hover:bg-hover/70 hover:text-ink',
              )}
              onClick={() => switchToOfficial()}
            >
              <span>{t('settings.accounts.channelOfficialShort')}</span>
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              aria-pressed={activeMode === 'provider'}
              disabled={!supportsProvider || compatibleProviders.length === 0}
              data-testid={`channel-provider-${backend.id}`}
              title={
                !supportsProvider
                  ? t('settings.accounts.accountOnlyHint')
                  : compatibleProviders.length === 0
                    ? t('settings.accounts.noCompatibleProvider')
                    : undefined
              }
              className={cn(
                'px-2.5',
                activeMode === 'provider'
                  ? 'bg-accent-tint font-medium text-accent-ink ring-1 ring-inset ring-brand/35 hover:bg-accent-tint hover:text-accent-ink'
                  : 'text-ink-3 hover:bg-hover/70 hover:text-ink',
              )}
              onClick={() => {
                const target = activeProviderId ?? compatibleProviders[0]?.id;
                if (target) switchToProvider(target);
              }}
            >
              <span>{t('settings.accounts.channelProviderShort')}</span>
            </Button>
          </div>

          {/* 路由到服务商时，直接紧邻分段开关展示服务商选择器 + 管理链接 */}
          {supportsProvider && activeMode === 'provider' ? (
            <div className="flex items-center gap-1.5">
              {compatibleProviders.length > 0 ? (
                <Select value={activeProviderId ?? ''} onValueChange={switchToProvider}>
                  <SelectTrigger
                    size="sm"
                    className="w-48"
                    data-testid={`channel-provider-select-${backend.id}`}
                    aria-label={t('settings.accounts.providerSelectPlaceholder')}
                  >
                    <SelectValue placeholder={t('settings.accounts.providerSelectPlaceholder')} />
                  </SelectTrigger>
                  <SelectContent>
                    {compatibleProviders.map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        {p.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <span className="text-caption text-ink-3">
                  {t('settings.accounts.noCompatibleProvider')}
                </span>
              )}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="text-accent-ink hover:bg-accent-tint/70 hover:text-accent-ink"
                onClick={() => setSettingsTab('providers')}
              >
                <span>{t('settings.accounts.pool.manageProvider')}</span>
                <ChevronRightIcon className="size-3" />
              </Button>
            </div>
          ) : null}

          {accountCap?.supportsCheckin && totalAccountCount > 0 ? (
            (() => {
              const groupCheckingIn = accounts.some((acc) => checkinInFlightSet.has(acc.id));
              return (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={groupCheckingIn}
                  data-testid={`checkin-backend-${backend.id}`}
                  title={t('settings.accounts.checkin.allTitle')}
                  onClick={() =>
                    postToHost({ type: 'checkinAccount', payload: { backendId: backend.id } })
                  }
                >
                  {groupCheckingIn ? (
                    <SpinnerIcon className="size-3.5" />
                  ) : (
                    <CalendarCheckIcon className="size-3.5" />
                  )}
                  <span>
                    {groupCheckingIn
                      ? t('settings.accounts.checkin.checking')
                      : t('settings.accounts.checkin.btn')}
                  </span>
                </Button>
              );
            })()
          ) : null}

          {!hasSystemDefault ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="text-ink-2 hover:text-ink"
              data-testid={`restore-system-account-${backend.id}`}
              onClick={() => switchToOfficial(`system:${backend.id}`)}
            >
              <span>{t('settings.accounts.restoreSystemDefault')}</span>
            </Button>
          ) : null}

          {accountCap?.multiAccount ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="text-ink-3 hover:text-ink"
              data-testid={`add-account-${backend.id}`}
              aria-label={t('settings.accounts.add')}
              title={t('settings.accounts.add')}
              onClick={onAdd}
            >
              <PlusIcon className="size-3.5" />
            </Button>
          ) : null}
        </div>
      </div>

      {/* Magpie `.quota-all` 合并余量条（同智能体存在 >=2 个带配额启用账号时展示） */}
      {aggregateWindows.length > 0 ? (
        <div
          data-testid={`account-pool-aggregate-${backend.id}`}
          className="flex flex-wrap items-center gap-x-5 gap-y-1.5 border-t border-line/55 bg-field/60 px-4 py-2 dark:bg-page/45"
        >
          <span className="text-micro font-medium text-ink-3">
            {t('settings.accounts.pool.aggregateLabel')}
          </span>
          {aggregateWindows.map((win) => (
            <AggregateQuotaPill key={win.key} window={win} />
          ))}
        </div>
      ) : null}

      {/* 官方账号列表 */}
      {renderRows && accounts.length > 0 ? (
        <div className="divide-y divide-line/55 border-t border-line/55">
          {accounts.map((acc) => {
            const isCurrent = activeMode === 'official' && activeAccountId === acc.id;
            return (
              <AccountPoolRow
                key={acc.id}
                backend={backend}
                account={acc}
                isCurrent={isCurrent}
                isRefreshing={refreshingSet.has(acc.id)}
                isCheckingIn={checkinInFlightSet.has(acc.id)}
                fetchQuotaEnabled={fetchQuotaEnabled}
                maskIdentity={maskIdentity}
                onUse={() => switchToOfficial(acc.id)}
                onEdit={() => onEdit(acc)}
                onLogout={() => onLogout(acc)}
                onDelete={() => onDelete(acc)}
              />
            );
          })}
        </div>
      ) : activeMode === 'official' && accounts.length === 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line/55 px-4 py-3 text-caption text-ink-3">
          <span>{t('settings.accounts.pool.emptyBackend')}</span>
          <div className="flex items-center gap-1.5">
            {accountCap?.multiAccount ? (
              <Button type="button" variant="ghost" size="xs" onClick={onAdd}>
                <PlusIcon className="size-3" />
                <span>{t('settings.accounts.add')}</span>
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* 路由至服务商且存在本地官方账号时，保留可展开入口便于随时切回 */}
      {activeMode === 'provider' && accounts.length > 0 ? (
        <div className="border-t border-line/55 bg-field/35 px-4 py-1.5 dark:bg-page/30">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="-ml-2 text-ink-3 hover:text-ink"
            data-testid={`toggle-official-under-provider-${backend.id}`}
            onClick={() => setShowOfficialUnderProvider((v) => !v)}
          >
            {showOfficialUnderProvider ? (
              <ChevronDownIcon className="size-3" />
            ) : (
              <ChevronRightIcon className="size-3" />
            )}
            <span>
              {showOfficialUnderProvider
                ? t('settings.accounts.pool.collapseBackupAccounts')
                : t('settings.accounts.pool.expandBackupAccounts', accounts.length)}
            </span>
          </Button>
        </div>
      ) : null}
    </Card>
  );
}
