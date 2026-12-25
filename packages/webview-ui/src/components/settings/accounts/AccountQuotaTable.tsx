import { Fragment, useState } from 'react';
import {
  backendCapabilities,
  type AccountView,
  type BackendView,
  type ProviderView,
} from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useT } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import { postToHost } from '../../../vscode.ts';
import { BackendLogo } from '../../BackendLogo.tsx';
import {
  ArrowDownIcon,
  CalendarCheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ErrorIcon,
  LogInIcon,
  RefreshIcon,
  SpinnerIcon,
} from '../../icons.tsx';
import { AccountActionsMenu } from './AccountActionsMenu.tsx';
import { AccountCheckinBadge } from './AccountPoolGroup.tsx';
import { QuotaBar } from './QuotaBar.tsx';
import {
  computeAggregatePoolWindows,
  maskAccountIdentity,
  pickTableQuotaWindows,
  type AccountSortMode,
} from './accountUtils.ts';

export interface TableBackendGroup {
  readonly backend: BackendView;
  readonly accounts: readonly AccountView[];
  readonly totalAccountCount: number;
  readonly hasSystemDefault: boolean;
  readonly channel: BackendView['activeChannel'];
}

/**
 * Magpie `.qt-wrap` 风格折叠分组配额对比表：
 * 每一列采用严格固定 96px 等宽进度条，方便多账号用户在 8+ 账号间快速横向扫描余量与重置节奏。
 */
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

export function AccountQuotaTable({
  groups,
  providers,
  refreshingSet,
  checkinInFlightSet = EMPTY_STRING_SET,
  fetchQuotaEnabled,
  maskIdentity,
  sortMode,
  onToggleSessionQuotaSort,
  onEdit,
  onLogout,
  onDelete,
}: {
  readonly groups: readonly TableBackendGroup[];
  readonly providers: readonly ProviderView[];
  readonly refreshingSet: ReadonlySet<string>;
  readonly checkinInFlightSet?: ReadonlySet<string>;
  readonly fetchQuotaEnabled: boolean;
  readonly maskIdentity: boolean;
  readonly sortMode: AccountSortMode;
  readonly onToggleSessionQuotaSort: () => void;
  readonly onEdit: (account: AccountView) => void;
  readonly onLogout: (account: AccountView) => void;
  readonly onDelete: (account: AccountView) => void;
}) {
  const t = useT();
  const [collapsedByBackend, setCollapsedByBackend] = useState<Readonly<Record<string, boolean>>>({});

  const providerById = new Map(providers.map((p) => [p.id, p]));

  const isCollapsed = (group: TableBackendGroup): boolean => {
    const explicit = collapsedByBackend[group.backend.id];
    if (explicit !== undefined) return explicit;
    return group.channel?.mode === 'provider';
  };

  const toggleGroup = (backendId: string, currentCollapsed: boolean) => {
    setCollapsedByBackend((prev) => ({ ...prev, [backendId]: !currentCollapsed }));
  };

  if (groups.length === 0) {
    return (
      <Card className="rounded-2xl border border-line/75 bg-surface px-4 py-10 text-center text-body-sm text-ink-3 shadow-none dark:bg-surface/85">
        {t('settings.accounts.table.empty')}
      </Card>
    );
  }

  return (
    <Card
      data-testid="accounts-quota-table"
      className="gap-0 overflow-hidden rounded-2xl border border-line/75 bg-surface py-0 shadow-none dark:bg-surface/85 dark:inset-shadow-[0_1px_rgb(255_255_255/4%)]"
    >
      <Table className="text-body-sm">
        <TableHeader>
          <TableRow className="border-b border-line/65 hover:bg-transparent">
            <TableHead className="px-4 py-2.5 text-micro font-medium text-ink-3">
              {t('settings.accounts.table.colAgent')}
            </TableHead>
            <TableHead className="px-3 py-2.5 text-micro font-medium text-ink-3">
              {t('settings.accounts.table.colAccount')}
            </TableHead>
            <TableHead className="px-3 py-2.5 text-micro font-medium text-ink-3">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className={cn(
                  '-ml-2 px-1.5 text-micro font-medium',
                  sortMode === 'sessionQuota' ? 'text-ink' : 'text-ink-3 hover:text-ink',
                )}
                data-testid="accounts-table-sort-quota"
                onClick={onToggleSessionQuotaSort}
              >
                <span>{t('settings.accounts.table.colSession')}</span>
                <ArrowDownIcon
                  className={cn(
                    'size-3 transition-opacity',
                    sortMode === 'sessionQuota' ? 'opacity-100' : 'opacity-40',
                  )}
                />
              </Button>
            </TableHead>
            <TableHead className="px-3 py-2.5 text-micro font-medium text-ink-3">
              {t('settings.accounts.table.colWeekly')}
            </TableHead>
            <TableHead className="px-4 py-2.5 text-right text-micro font-medium text-ink-3">
              {t('settings.accounts.table.colActions')}
            </TableHead>
          </TableRow>
        </TableHeader>

        <TableBody>
          {groups.map((group) => {
            const { backend, accounts, totalAccountCount, hasSystemDefault, channel } = group;
            const caps = backend.capabilities ?? backendCapabilities(backend);
            const supportsProvider = caps.protocols.kind === 'supported';
            const activeMode = channel?.mode ?? 'official';
            const activeAccountId =
              channel?.mode === 'official' ? (channel.accountId ?? `system:${backend.id}`) : undefined;
            const boundProvider =
              channel?.mode === 'provider' ? providerById.get(channel.providerId) : undefined;
            const collapsed = isCollapsed(group);
            const aggregate = computeAggregatePoolWindows(accounts, t);
            const sessionAgg = aggregate.find((w) => w.kind === 'session');
            const weeklyAgg = aggregate.find(
              (w) => w.kind === 'weekly' || w.kind === 'weeklyModel' || w.kind === 'cycle',
            );
            const poolAvg =
              aggregate.length > 0
                ? Math.round(
                    aggregate.reduce((sum, w) => sum + w.remainingPercent, 0) / aggregate.length,
                  )
                : undefined;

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

            return (
              <Fragment key={backend.id}>
                {/* 分组汇总行 */}
                <TableRow
                  data-testid={`account-table-group-${backend.id}`}
                  className="border-b border-line/55 bg-field/45 hover:bg-field/70 dark:bg-page/35 dark:hover:bg-page/55"
                >
                  <TableCell className="px-4 py-2.5">
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        className="text-ink-3 hover:text-ink"
                        aria-expanded={!collapsed}
                        aria-label={
                          collapsed
                            ? t('settings.accounts.table.expandGroup')
                            : t('settings.accounts.table.collapseGroup')
                        }
                        data-testid={`account-table-fold-${backend.id}`}
                        onClick={() => toggleGroup(backend.id, collapsed)}
                      >
                        {collapsed ? (
                          <ChevronRightIcon className="size-3.5" />
                        ) : (
                          <ChevronDownIcon className="size-3.5" />
                        )}
                      </Button>
                      <BackendLogo backend={backend} size="sm" />
                      <span className="font-semibold text-ink">{backend.name}</span>
                      <span
                        className={cn(
                          'rounded-md px-1.5 py-0.5 text-micro font-medium',
                          activeMode === 'provider'
                            ? 'bg-accent-tint text-accent-ink'
                            : 'bg-canvas/90 text-ink-2 ring-1 ring-inset ring-line/60 dark:bg-surface/80',
                        )}
                      >
                        {activeMode === 'provider'
                          ? t('settings.accounts.channelProviderShort')
                          : !supportsProvider
                            ? t('settings.accounts.pool.officialOnlyBadge')
                            : t('settings.accounts.channelOfficialShort')}
                      </span>
                    </div>
                  </TableCell>

                  <TableCell className="px-3 py-2.5 text-caption text-ink-2">
                    {activeMode === 'provider' ? (
                      <span>{boundProvider?.name ?? t('settings.accounts.channelProvider')}</span>
                    ) : (
                      <span className="tabular-nums">
                        {t('settings.accounts.accountCount', totalAccountCount)}
                        {poolAvg !== undefined ? (
                          <>
                            <span aria-hidden="true"> · </span>
                            <span>{t('settings.accounts.pool.poolShort', poolAvg)}</span>
                          </>
                        ) : null}
                      </span>
                    )}
                  </TableCell>

                  <TableCell className="px-3 py-2.5 text-caption text-ink-3">
                    {activeMode === 'provider' ? (
                      <span>{t('settings.accounts.pool.managedByProvider')}</span>
                    ) : collapsed && sessionAgg ? (
                      <span className="font-mono text-caption text-ink-2 tabular-nums">
                        {sessionAgg.remainingPercent}%
                      </span>
                    ) : (
                      <span aria-hidden="true">—</span>
                    )}
                  </TableCell>

                  <TableCell className="px-3 py-2.5 text-caption text-ink-3">
                    {collapsed && weeklyAgg ? (
                      <span className="font-mono text-caption text-ink-2 tabular-nums">
                        {weeklyAgg.remainingPercent}%
                      </span>
                    ) : (
                      <span aria-hidden="true">—</span>
                    )}
                  </TableCell>

                  <TableCell className="px-4 py-2.5 text-right">
                    <div className="inline-flex items-center justify-end gap-1">
                      {!hasSystemDefault ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          className="text-ink-2 hover:text-ink"
                          data-testid={`account-table-restore-system-${backend.id}`}
                          onClick={() => switchToOfficial(`system:${backend.id}`)}
                        >
                          {t('settings.accounts.restoreSystemDefault')}
                        </Button>
                      ) : null}
                      {activeMode === 'provider' ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          className="text-accent-ink hover:bg-accent-tint/70 hover:text-accent-ink"
                          data-testid={`account-table-switch-official-${backend.id}`}
                          onClick={() => switchToOfficial()}
                        >
                          {t('settings.accounts.pool.switchToOfficial')}
                        </Button>
                      ) : collapsed ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          className="text-ink-2 hover:text-ink"
                          onClick={() => toggleGroup(backend.id, true)}
                        >
                          <span>{t('settings.accounts.table.expandGroup')}</span>
                          <ChevronRightIcon className="size-3" />
                        </Button>
                      ) : null}
                    </div>
                  </TableCell>
                </TableRow>

                {/* 子账号明细行 */}
                {!collapsed
                  ? accounts.map((acc) => {
                      const isCurrent = activeMode === 'official' && activeAccountId === acc.id;
                      const accountCap = caps.account;
                      const { primary, secondary } = pickTableQuotaWindows(acc);
                      const showIdentity = Boolean(acc.identity && acc.identity !== acc.label);
                      const displayedIdentity =
                        showIdentity && acc.identity
                          ? maskIdentity
                            ? maskAccountIdentity(acc.identity)
                            : acc.identity
                          : undefined;
                      const needsLogin =
                        !acc.disabled &&
                        (acc.status === 'expired' || acc.status === 'unauthenticated') &&
                        (accountCap?.loginKind !== 'api-key' || acc.isSystemDefault);
                      const isRefreshing = refreshingSet.has(acc.id);
                      const isCheckingIn = checkinInFlightSet.has(acc.id);

                      return (
                        <TableRow
                          key={acc.id}
                          data-testid={`account-row-${acc.id}`}
                          data-active={isCurrent ? 'true' : 'false'}
                          className={cn(
                            'border-b border-line/45',
                            isCurrent
                              ? 'bg-accent-tint/25 hover:bg-accent-tint/35 dark:bg-accent-tint/15'
                              : 'hover:bg-hover/35',
                            acc.disabled && 'opacity-60',
                          )}
                        >
                          <TableCell className="px-4 py-2.5 pl-10">
                            <div className="flex items-center gap-2">
                              <span
                                className={cn(
                                  'size-2 shrink-0 rounded-full',
                                  isCurrent
                                    ? 'bg-green'
                                    : acc.error?.trim()
                                      ? 'bg-red'
                                      : acc.status === 'expired'
                                        ? 'bg-orange'
                                        : 'bg-ink-4',
                                )}
                                data-testid={
                                  isCurrent ? `account-active-${acc.id}` : `account-dot-${acc.id}`
                                }
                              />
                              <span
                                className={cn(
                                  'max-w-36 truncate',
                                  isCurrent ? 'font-semibold text-ink' : 'font-medium text-ink-2',
                                )}
                                title={acc.label}
                              >
                                {acc.label}
                              </span>
                            </div>
                          </TableCell>

                          <TableCell className="px-3 py-2.5">
                            <div className="flex flex-col gap-0.5">
                              <div className="flex items-center gap-1.5">
                                {acc.plan ? (
                                  <span className="rounded-md bg-field px-1.5 py-0.5 text-micro font-medium text-ink-2 dark:bg-hover/85">
                                    {acc.plan}
                                  </span>
                                ) : null}
                                {(acc.tags ?? []).slice(0, 2).map((tag) => (
                                  <span key={tag} className="text-micro text-ink-3">
                                    #{tag}
                                  </span>
                                ))}
                              </div>
                              {displayedIdentity ? (
                                <span
                                  className="max-w-44 truncate font-mono text-micro text-ink-3"
                                  data-testid={`account-identity-${acc.id}`}
                                >
                                  {displayedIdentity}
                                </span>
                              ) : null}
                            </div>
                          </TableCell>

                          <TableCell className="px-3 py-2.5">
                            {primary ? (
                              <QuotaBar
                                window={primary}
                                variant="table"
                                testId={`account-quota-bar-${acc.id}-0`}
                              />
                            ) : (
                              <span className="text-caption text-ink-4">—</span>
                            )}
                          </TableCell>

                          <TableCell className="px-3 py-2.5">
                            {secondary ? (
                              <QuotaBar
                                window={secondary}
                                variant="table"
                                testId={`account-quota-bar-${acc.id}-1`}
                              />
                            ) : (
                              <span className="text-caption text-ink-4">—</span>
                            )}
                          </TableCell>

                          <TableCell className="px-4 py-2.5">
                            <div className="flex items-center justify-end gap-1.5">
                              {acc.error?.trim() ? (
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <span
                                      tabIndex={0}
                                      data-testid={`account-error-${acc.id}`}
                                      aria-label={`${t('settings.accounts.errorBadge')}: ${acc.error.trim()}`}
                                      className="inline-flex shrink-0 cursor-help items-center gap-1 rounded-md bg-red-tint px-1.5 py-0.5 text-micro font-medium text-red"
                                    >
                                      <ErrorIcon className="size-2.5 shrink-0" />
                                      <span>{t('settings.accounts.errorBadge')}</span>
                                    </span>
                                  </TooltipTrigger>
                                  <TooltipContent className="max-w-72 break-words">
                                    {acc.error.trim()}
                                  </TooltipContent>
                                </Tooltip>
                              ) : null}

                              {acc.disabled ? (
                                <span className="rounded-md bg-orange-tint px-1.5 py-0.5 text-micro font-medium text-orange dark:bg-orange/15">
                                  {t('settings.accounts.disabledBadge')}
                                </span>
                              ) : acc.status === 'logging-in' ? (
                                <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-accent-tint px-1.5 py-0.5 text-micro font-medium text-accent-ink">
                                  <SpinnerIcon className="size-2.5" />
                                  <span>{t('settings.accounts.status.logging-in')}</span>
                                </span>
                              ) : acc.status === 'expired' ? (
                                <span className="rounded-md bg-orange-tint px-1.5 py-0.5 text-micro font-medium text-orange dark:bg-orange/15">
                                  {t('settings.accounts.status.expired')}
                                </span>
                              ) : acc.status !== 'authenticated' ? (
                                <span className="rounded-md bg-field px-1.5 py-0.5 text-micro text-ink-3 dark:bg-hover/80">
                                  {t(`settings.accounts.status.${acc.status}` as const)}
                                </span>
                              ) : null}

                              {accountCap?.supportsCheckin && acc.checkin ? (
                                <AccountCheckinBadge accountId={acc.id} checkin={acc.checkin} />
                              ) : null}

                              {needsLogin ? (
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="xs"
                                  className="text-accent-ink hover:bg-accent-tint/70 hover:text-accent-ink"
                                  data-testid={`account-quick-login-${acc.id}`}
                                  onClick={() =>
                                    postToHost({
                                      type: 'loginAccount',
                                      payload: { id: acc.id, backendId: acc.backendId },
                                    })
                                  }
                                >
                                  <LogInIcon className="size-3" />
                                  <span>
                                    {acc.status === 'expired'
                                      ? t('settings.accounts.relogin')
                                      : t('settings.accounts.login')}
                                  </span>
                                </Button>
                              ) : null}

                              {accountCap?.supportsCheckin &&
                              !acc.disabled &&
                              acc.status !== 'unauthenticated' ? (
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon-xs"
                                  className={cn(
                                    'text-ink-3 hover:text-ink',
                                    (acc.checkin?.outcome === 'claimed' ||
                                      acc.checkin?.outcome === 'done') &&
                                      'text-green hover:text-green',
                                  )}
                                  disabled={isCheckingIn}
                                  data-testid={`account-checkin-${acc.id}`}
                                  aria-label={t('settings.accounts.checkin.one')}
                                  title={t('settings.accounts.checkin.one')}
                                  onClick={() =>
                                    postToHost({
                                      type: 'checkinAccount',
                                      payload: { id: acc.id, backendId: acc.backendId },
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
                                data-testid={`account-refresh-${acc.id}`}
                                aria-label={t('settings.accounts.refreshOne')}
                                title={t('settings.accounts.refreshOne')}
                                onClick={() =>
                                  postToHost({
                                    type: 'refreshAccount',
                                    payload: {
                                      id: acc.id,
                                      backendId: acc.backendId,
                                      includeQuota: fetchQuotaEnabled,
                                    },
                                  })
                                }
                              >
                                {isRefreshing ? (
                                  <SpinnerIcon className="size-3.5" />
                                ) : (
                                  <RefreshIcon className="size-3.5" />
                                )}
                              </Button>

                              <AccountActionsMenu
                                backend={backend}
                                account={acc}
                                isCurrent={isCurrent}
                                onUse={() => switchToOfficial(acc.id)}
                                onEdit={() => onEdit(acc)}
                                onLogout={() => onLogout(acc)}
                                onDelete={() => onDelete(acc)}
                              />
                            </div>
                          </TableCell>
                        </TableRow>
                      );
                    })
                  : null}
              </Fragment>
            );
          })}
        </TableBody>
      </Table>
    </Card>
  );
}
