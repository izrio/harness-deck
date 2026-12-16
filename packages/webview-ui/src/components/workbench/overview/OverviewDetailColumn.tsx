import type { OverviewUnreadItem, OverviewWaitingItem } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { useT } from '../../../i18n.ts';
import { relativeTime } from '../../../lib/time.ts';
import { cn } from '../../../lib/utils.ts';
import { removeOverviewDone, setActiveModule, type OverviewDoneEntry } from '../../../store.ts';
import { BackendLogo } from '../../BackendLogo.tsx';
import { Markdown } from '../../Markdown.tsx';
import {
  CheckCheckIcon,
  CheckCircleIcon,
  CheckIcon,
  ClockIcon,
  CloseIcon,
  ExternalLinkIcon,
} from '../../icons.tsx';
import { DoneEntryDetail } from './DoneEntryDetail.tsx';
import { OverviewWaitingDetail } from './OverviewWaitingDetail.tsx';
import {
  openSessionTarget,
  unreadTagOf,
  type OpenOverviewRow,
  type OverviewContextData,
} from './overviewTypes.ts';

export interface OverviewDetailColumnProps {
  readonly tab: 'open' | 'done';
  readonly runningCount: number;
  readonly safeApprovals: readonly OverviewWaitingItem[];
  readonly batchSelectedIds: readonly string[];
  readonly selectedOpenRow: OpenOverviewRow | undefined;
  readonly selectedDoneEntry: OverviewDoneEntry | undefined;
  readonly activeContextData: OverviewContextData;
  readonly backendNameOf: (id?: string, fallback?: string) => string;
  readonly onGoToPanorama: () => void;
  readonly onOpenRunningPopover: () => void;
  readonly onToggleBatchItem: (id: string) => void;
  readonly onClearBatch: () => void;
  readonly onBatchRespond: (decision: 'allow' | 'reject') => void;
  readonly onOpenRowOrigin: (row: OpenOverviewRow) => void;
  readonly onLater: (id: string) => void;
  readonly onArchiveUnread: (item: OverviewUnreadItem) => void;
}

export function OverviewDetailColumn({
  tab,
  runningCount,
  safeApprovals,
  batchSelectedIds,
  selectedOpenRow,
  selectedDoneEntry,
  activeContextData,
  backendNameOf,
  onGoToPanorama,
  onOpenRunningPopover,
  onToggleBatchItem,
  onClearBatch,
  onBatchRespond,
  onOpenRowOrigin,
  onLater,
  onArchiveUnread,
}: OverviewDetailColumnProps) {
  const t = useT();

  return (
    <section
      data-testid="overview-detail"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-canvas"
    >
      <ScrollArea className="min-h-0 flex-1">
        <div className="mx-auto flex w-full max-w-[680px] flex-col gap-5 px-6 py-8">
          {batchSelectedIds.length > 0 ? (
            /* 批量安全授权视图 */
            <div className="flex flex-col gap-5" data-testid="overview-batch-detail">
              <div className="flex flex-col gap-1.5">
                <h2 className="text-[22px] font-semibold tracking-tight text-ink">
                  {t('wb.overview.batchTitle', batchSelectedIds.length)}
                </h2>
                <p className="rounded-xl bg-accent-tint/60 px-3.5 py-2.5 text-body-sm text-ink-2">
                  {t('wb.overview.batchHint')}
                </p>
              </div>

              <div className="flex flex-col divide-y divide-line/60 overflow-hidden rounded-2xl bg-field/55 dark:bg-surface/65">
                {safeApprovals
                  .filter((item) => batchSelectedIds.includes(item.id))
                  .map((item) => (
                    <div key={item.id} className="flex items-center justify-between gap-3 px-4 py-3">
                      <div className="flex min-w-0 items-center gap-2.5">
                        <BackendLogo
                          backend={{ id: item.backendId ?? 'dsh', name: backendNameOf(item.backendId, item.backendName) }}
                          size="sm"
                        />
                        <div className="flex min-w-0 flex-col">
                          <span className="truncate font-mono text-body-sm text-ink">{item.title}</span>
                          <span className="truncate text-caption text-ink-3">{item.projectName || item.subtitle}</span>
                        </div>
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label={t('common.close')}
                        onClick={() => onToggleBatchItem(item.id)}
                      >
                        <CloseIcon className="size-3" />
                      </Button>
                    </div>
                  ))}
              </div>

              <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
                <Button type="button" variant="ghost" size="sm" onClick={onClearBatch}>
                  {t('wb.overview.clearSelection')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="overview-batch-deny-all"
                  onClick={() => onBatchRespond('reject')}
                >
                  {t('wb.overview.batchDenyAll')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  data-testid="overview-batch-allow-all"
                  className="bg-brand text-brand-foreground hover:opacity-90"
                  onClick={() => onBatchRespond('allow')}
                >
                  <CheckIcon className="size-3.5" />
                  {t('wb.overview.batchAllowAll')}
                </Button>
              </div>
            </div>
          ) : tab === 'open' ? (
            !selectedOpenRow ? (
              /* 都处理完了空态 */
              <div
                data-testid="overview-caught-up"
                className="flex flex-col items-center justify-center py-16 text-center"
              >
                <span className="flex size-10 items-center justify-center rounded-full bg-ok-tint text-ok">
                  <CheckCircleIcon className="size-5" />
                </span>
                <h2 className="mt-4 text-[18px] font-semibold text-ink">{t('wb.overview.caughtUpTitle')}</h2>
                <p className="mt-1.5 text-body-sm text-ink-2">
                  {runningCount > 0 ? t('wb.overview.caughtUpDesc', runningCount) : t('wb.overview.caughtUpQuiet')}
                </p>
                <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    data-testid="overview-go-panorama"
                    onClick={onGoToPanorama}
                  >
                    {t('wb.overview.goToPanorama')}
                  </Button>
                  {runningCount > 0 ? (
                    <Button type="button" variant="outline" size="sm" onClick={onOpenRunningPopover}>
                      {t('wb.overview.viewRunningNow')}
                    </Button>
                  ) : null}
                </div>
              </div>
            ) : selectedOpenRow.kind === 'waiting' ? (
              <OverviewWaitingDetail
                item={selectedOpenRow.item}
                backendNameOf={backendNameOf}
                onOpenOrigin={() => onOpenRowOrigin(selectedOpenRow)}
                onLater={() => onLater(selectedOpenRow.item.id)}
              />
            ) : (
              /* 非阻塞消息阅读视图 */
              (() => {
                const item = selectedOpenRow.item;
                const tag = unreadTagOf(item, t);
                const fullMarkdown =
                  item.kind === 'schedule-run'
                    ? activeContextData.matchedRun?.output || activeContextData.matchedRun?.error || item.summary
                    : item.summary;
                const originLabel =
                  item.kind === 'schedule-run'
                    ? t('wb.overview.openSchedule')
                    : t('wb.overview.openSession');

                return (
                  <div className="flex flex-col gap-5" data-testid="overview-message-detail">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-caption text-ink-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <BackendLogo
                          backend={{ id: item.backendId ?? 'dsh', name: backendNameOf(item.backendId) }}
                          size="sm"
                        />
                        <span className="font-medium text-ink-2">{backendNameOf(item.backendId)}</span>
                        <span
                          className={cn(
                            'rounded-full px-2 py-0.5 text-micro font-medium',
                            tag.tone === 'ok' ? 'bg-ok-tint text-ok' : 'bg-accent-tint text-accent-ink',
                          )}
                        >
                          {tag.label}
                        </span>
                        <span className="tabular-nums">· {relativeTime(item.timestamp, t)}</span>
                      </div>

                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        data-testid="overview-open-origin"
                        onClick={() => onOpenRowOrigin(selectedOpenRow)}
                      >
                        <ExternalLinkIcon className="size-3" />
                        {originLabel}
                      </Button>
                    </div>

                    <h2 className="text-[22px] leading-snug font-semibold tracking-tight text-ink">{item.title}</h2>

                    <div className="rounded-2xl border border-line/70 bg-surface p-5 text-body text-ink">
                      <Markdown text={fullMarkdown} />
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line/60 pt-3">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        data-testid="overview-later-btn"
                        onClick={() => onLater(item.id)}
                        className="text-ink-2 hover:text-ink"
                      >
                        <ClockIcon className="size-3.5" />
                        {t('wb.overview.later')}
                      </Button>

                      <Button
                        type="button"
                        size="sm"
                        data-testid="overview-archive-btn"
                        className="bg-brand text-brand-foreground hover:opacity-90"
                        onClick={() => onArchiveUnread(item)}
                      >
                        <CheckCheckIcon className="size-3.5" />
                        {t('wb.overview.archive')}
                      </Button>
                    </div>
                  </div>
                );
              })()
            )
          ) : /* 已处理（Done）详情视图 */
          !selectedDoneEntry ? (
            <div className="flex flex-col items-center justify-center py-16 text-center">
              <h2 className="text-[16px] font-semibold text-ink">{t('wb.overview.doneEmpty')}</h2>
              <p className="mt-1.5 max-w-sm text-body-sm text-ink-3">{t('wb.overview.doneEmptyDesc')}</p>
            </div>
          ) : (
            <DoneEntryDetail
              entry={selectedDoneEntry}
              onOpenOrigin={() => {
                if (selectedDoneEntry.ruleId) {
                  setActiveModule('schedules', selectedDoneEntry.ruleId);
                } else if (selectedDoneEntry.sessionId) {
                  openSessionTarget(
                    selectedDoneEntry.projectPath,
                    selectedDoneEntry.sessionId,
                    selectedDoneEntry.backendId,
                  );
                }
              }}
              onRemove={() => removeOverviewDone(selectedDoneEntry.id)}
            />
          )}
        </div>
      </ScrollArea>
    </section>
  );
}
