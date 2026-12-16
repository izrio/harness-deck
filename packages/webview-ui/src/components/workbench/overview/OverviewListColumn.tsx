/**
 * 总览 v2 · 待评审左栏队列（对齐 Kettu 288px 队列）：
 * - 顶部轻量分类筛选胶囊（全部 / 授权 / 提问与计划 / 消息，>1 项时展示）；
 * - 分组展示「等你才能继续（阻塞）」与「消息」，支持安全审批一键批量选择；
 * - 底部常驻「正在运行」上弹抽屉（含进度与停止/跳转操作）。
 */
import type {
  OverviewRunningItem,
  OverviewUnreadItem,
  OverviewUpcomingItem,
  OverviewWaitingItem,
} from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { ScrollArea } from '@/components/ui/scroll-area';
import { useT } from '../../../i18n.ts';
import { relativeTime } from '../../../lib/time.ts';
import { cn } from '../../../lib/utils.ts';
import { BackendLogo } from '../../BackendLogo.tsx';
import { RunningNowDrawer } from './RunningNowDrawer.tsx';
import {
  isSafeBatchApproval,
  unreadTagOf,
  waitingTagOf,
  type OpenOverviewRow,
} from './overviewTypes.ts';

export type ReviewQueueFilter = 'all' | 'permission' | 'plan' | 'message';

export interface OverviewListColumnProps {
  readonly isNarrow: boolean;
  readonly filter: ReviewQueueFilter;
  readonly onFilterChange: (next: ReviewQueueFilter) => void;
  readonly totalOpenCount: number;
  readonly sortedWaiting: readonly OverviewWaitingItem[];
  readonly sortedUnread: readonly OverviewUnreadItem[];
  readonly safeApprovals: readonly OverviewWaitingItem[];
  readonly running: readonly OverviewRunningItem[];
  readonly upcoming: readonly OverviewUpcomingItem[];
  readonly selectedOpenRow: OpenOverviewRow | undefined;
  readonly batchSelectedIds: readonly string[];
  readonly remoteReadOnly: boolean;
  readonly locale: 'zh' | 'en';
  readonly runningPopoverOpen: boolean;
  readonly onRunningPopoverOpenChange: (open: boolean) => void;
  readonly backendNameOf: (id?: string, fallback?: string) => string;
  readonly onSelectOpenRow: (id: string) => void;
  readonly onToggleBatchAllSafe: () => void;
  readonly onToggleBatchItem: (id: string) => void;
}

export function OverviewListColumn({
  isNarrow,
  filter,
  onFilterChange,
  totalOpenCount,
  sortedWaiting,
  sortedUnread,
  safeApprovals,
  running,
  upcoming,
  selectedOpenRow,
  batchSelectedIds,
  remoteReadOnly,
  locale,
  runningPopoverOpen,
  onRunningPopoverOpenChange,
  backendNameOf,
  onSelectOpenRow,
  onToggleBatchAllSafe,
  onToggleBatchItem,
}: OverviewListColumnProps) {
  const t = useT();

  const filterPills: readonly { readonly id: ReviewQueueFilter; readonly label: string }[] = [
    { id: 'all', label: t('wb.overview.filterAll') },
    { id: 'permission', label: t('wb.overview.filterPermission') },
    { id: 'plan', label: t('wb.overview.filterPlan') },
    { id: 'message', label: t('wb.overview.filterMessage') },
  ];

  const showWaitingSection = filter === 'all' || filter === 'permission' || filter === 'plan';
  const showUnreadSection = filter === 'all' || filter === 'message';
  const filteredEmpty =
    filter !== 'all' &&
    (!showWaitingSection || sortedWaiting.length === 0) &&
    (!showUnreadSection || sortedUnread.length === 0);

  return (
    <aside
      data-testid="overview-list"
      className={cn(
        'flex min-h-0 flex-col overflow-hidden bg-sidebar',
        !isNarrow && 'border-r border-line/75',
      )}
    >
      {/* 分类筛选胶囊（超过 1 条待评审时展示） */}
      {totalOpenCount > 1 ? (
        <div
          role="tablist"
          aria-label={t('wb.overview.kettuTitle')}
          data-testid="overview-queue-filters"
          className="flex shrink-0 flex-wrap items-center gap-1 border-b border-line/60 px-2.5 py-2"
        >
          {filterPills.map((pill) => {
            const active = filter === pill.id;
            return (
              <button
                key={pill.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`overview-filter-${pill.id}`}
                onClick={() => onFilterChange(pill.id)}
                className={cn(
                  'rounded-full px-2.5 py-0.5 text-caption transition-colors',
                  active ? 'bg-ink font-medium text-canvas' : 'text-ink-3 hover:bg-hover hover:text-ink',
                )}
              >
                {pill.label}
              </button>
            );
          })}
        </div>
      ) : null}

      {/* 中间可滚动队列 */}
      <ScrollArea className="min-h-0 flex-1">
        <div className="flex flex-col gap-4 p-2.5" role="listbox" aria-label={t('wb.overview.kettuTitle')}>
          {filteredEmpty ? (
            <div className="px-3 py-10 text-center text-caption text-ink-3" data-testid="overview-filter-empty">
              {t('wb.overview.emptyFiltered')}
            </div>
          ) : (
            <>
              {/* 1. 等你才能继续（阻塞项） */}
              {showWaitingSection ? (
                <section className="flex flex-col gap-1" data-testid="overview-block-waiting" data-blocking="true">
                  <div className="flex items-center justify-between gap-2 px-2 py-1">
                    <div className="flex items-center gap-1.5">
                      <span className="size-1.5 shrink-0 rounded-full bg-orange" aria-hidden="true" />
                      <span className="text-caption font-semibold text-orange">{t('wb.overview.needsYou')}</span>
                      <span className="text-caption text-ink-3 tabular-nums">{sortedWaiting.length}</span>
                    </div>
                    {!remoteReadOnly && safeApprovals.length >= 2 ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        data-testid="overview-batch-select-safe"
                        onClick={onToggleBatchAllSafe}
                        className="text-caption text-accent-ink hover:text-accent-ink"
                      >
                        {batchSelectedIds.length === safeApprovals.length
                          ? t('wb.overview.clearSelection')
                          : t('wb.overview.selectSafe')}
                      </Button>
                    ) : null}
                  </div>

                  {sortedWaiting.length === 0 ? (
                    <p className="px-2 py-2 text-caption text-ink-4">{t('wb.overview.waitingEmpty')}</p>
                  ) : (
                    sortedWaiting.map((item) => {
                      const active = batchSelectedIds.length === 0 && selectedOpenRow?.id === item.id;
                      const batchEligible = !remoteReadOnly && isSafeBatchApproval(item);
                      const batchChecked = batchSelectedIds.includes(item.id);
                      const tag = waitingTagOf(item, t);
                      const isCmd = item.interaction?.kind === 'approval' && item.interaction.subjectKind === 'command';

                      return (
                        <div
                          key={item.id}
                          role="option"
                          aria-selected={active}
                          data-testid={`overview-row-${item.id}`}
                          onClick={() => onSelectOpenRow(item.id)}
                          className={cn(
                            'group/row grid cursor-pointer grid-cols-[20px_minmax(0,1fr)_8px] items-start gap-2.5 rounded-xl px-2.5 py-2.5 transition-colors',
                            active
                              ? 'bg-surface text-ink shadow-hairline'
                              : 'text-ink-2 hover:bg-hover hover:text-ink',
                          )}
                        >
                          <div
                            className="mt-0.5 flex size-5 items-center justify-center"
                            onClick={(e) => {
                              if (!batchEligible) return;
                              e.stopPropagation();
                              onToggleBatchItem(item.id);
                            }}
                          >
                            {batchEligible && (batchChecked || batchSelectedIds.length > 0) ? (
                              <Checkbox
                                checked={batchChecked}
                                aria-label={item.title}
                                onCheckedChange={() => onToggleBatchItem(item.id)}
                              />
                            ) : (
                              <BackendLogo
                                backend={{ id: item.backendId ?? 'dsh', name: backendNameOf(item.backendId, item.backendName) }}
                                size="sm"
                              />
                            )}
                          </div>

                          <div className="flex min-w-0 flex-col gap-0.5">
                            <span
                              className={cn(
                                'truncate text-body-sm leading-snug text-ink',
                                active ? 'font-medium' : 'font-normal',
                                isCmd && 'font-mono text-caption',
                              )}
                            >
                              {item.title}
                            </span>
                            <div className="flex items-center gap-1.5 text-caption text-ink-3">
                              <span
                                className={cn(
                                  'shrink-0 font-medium',
                                  tag.tone === 'err'
                                    ? 'text-err'
                                    : tag.tone === 'accent'
                                      ? 'text-accent-ink'
                                      : 'text-orange',
                                )}
                              >
                                {tag.label}
                              </span>
                              <span className="truncate">· {item.projectName || item.subtitle}</span>
                              {item.askedAt ? (
                                <span className="ml-auto shrink-0 tabular-nums">{relativeTime(item.askedAt, t)}</span>
                              ) : null}
                            </div>
                          </div>

                          <span className="mt-2 size-1.5 rounded-full bg-orange" aria-hidden="true" />
                        </div>
                      );
                    })
                  )}
                </section>
              ) : null}

              {/* 2. 消息（非阻塞未读） */}
              {showUnreadSection ? (
                <section className="flex flex-col gap-1" data-testid="overview-block-unread">
                  <div className="flex items-center justify-between gap-2 px-2 py-1">
                    <div className="flex items-center gap-1.5">
                      <span className="text-caption font-semibold text-ink-2">{t('wb.overview.messages')}</span>
                      <span className="text-caption text-ink-3 tabular-nums">{sortedUnread.length}</span>
                    </div>
                  </div>

                  {sortedUnread.length === 0 ? (
                    <p className="px-2 py-2 text-caption text-ink-4">{t('wb.overview.unreadEmpty')}</p>
                  ) : (
                    sortedUnread.map((item) => {
                      const active = batchSelectedIds.length === 0 && selectedOpenRow?.id === item.id;
                      const tag = unreadTagOf(item, t);
                      return (
                        <div
                          key={item.id}
                          role="option"
                          aria-selected={active}
                          data-testid={`overview-row-${item.id}`}
                          onClick={() => onSelectOpenRow(item.id)}
                          className={cn(
                            'grid cursor-pointer grid-cols-[20px_minmax(0,1fr)_8px] items-start gap-2.5 rounded-xl px-2.5 py-2.5 transition-colors',
                            active
                              ? 'bg-surface text-ink shadow-hairline'
                              : 'text-ink-2 hover:bg-hover hover:text-ink',
                          )}
                        >
                          <div className="mt-0.5 flex size-5 items-center justify-center">
                            <BackendLogo
                              backend={{ id: item.backendId ?? 'dsh', name: backendNameOf(item.backendId) }}
                              size="sm"
                            />
                          </div>

                          <div className="flex min-w-0 flex-col gap-0.5">
                            <span
                              className={cn(
                                'truncate text-body-sm leading-snug text-ink',
                                active ? 'font-medium' : 'font-normal',
                              )}
                            >
                              {item.title}
                            </span>
                            <div className="flex items-center gap-1.5 text-caption text-ink-3">
                              <span
                                className={cn(
                                  'shrink-0 font-medium',
                                  tag.tone === 'ok' ? 'text-ok' : 'text-accent-ink',
                                )}
                              >
                                {tag.label}
                              </span>
                              <span className="truncate">· {item.summary}</span>
                              <span className="ml-auto shrink-0 tabular-nums">{relativeTime(item.timestamp, t)}</span>
                            </div>
                          </div>

                          <span className="session-status-dot-unread mt-2" aria-hidden="true" />
                        </div>
                      );
                    })
                  )}
                </section>
              ) : null}
            </>
          )}
        </div>
      </ScrollArea>

      {/* 底部停靠「正在运行」上弹抽屉（参考 Kettu RunningNow） */}
      <RunningNowDrawer
        open={runningPopoverOpen}
        onOpenChange={onRunningPopoverOpenChange}
        running={running}
        upcoming={upcoming}
        waitingCount={sortedWaiting.length}
        remoteReadOnly={remoteReadOnly}
        locale={locale}
      />
    </aside>
  );
}
