import type { OverviewRunningItem, OverviewUpcomingItem } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { useT } from '../../../i18n.ts';
import { formatRunTimestamp } from '../../../lib/scheduleFormat.ts';
import { cn } from '../../../lib/utils.ts';
import { setActiveModule } from '../../../store.ts';
import { postToHost } from '../../../vscode.ts';
import { LoaderGrid } from '../../beautifului/LoaderGrid.tsx';
import { CalendarIcon, ChevronDownIcon, PauseIcon } from '../../icons.tsx';
import { openSessionTarget } from './overviewTypes.ts';

export interface RunningNowDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly running: readonly OverviewRunningItem[];
  readonly upcoming: readonly OverviewUpcomingItem[];
  readonly waitingCount: number;
  readonly locale: 'zh' | 'en';
  readonly remoteReadOnly: boolean;
}

export function RunningNowDrawer({
  open,
  onOpenChange,
  running,
  upcoming,
  waitingCount,
  locale,
  remoteReadOnly,
}: RunningNowDrawerProps) {
  const t = useT();

  return (
    <footer className="shrink-0 border-t border-line/70 px-2.5 py-2">
      <Popover open={open} onOpenChange={onOpenChange}>
        <PopoverTrigger asChild>
          <button
            type="button"
            data-testid="overview-running-now-trigger"
            className="flex w-full items-center justify-between gap-2 rounded-lg bg-surface/90 px-2.5 py-1.5 text-caption text-ink-2 shadow-hairline transition-colors hover:bg-hover hover:text-ink"
          >
            <span className="flex min-w-0 items-center gap-2 truncate">
              {running.length > 0 ? (
                <>
                  <LoaderGrid variant="Chase" size="sm" dotClassName="bg-orange" />
                  <span className="font-medium text-ink tabular-nums">
                    {t('wb.overview.runningNow', running.length)}
                  </span>
                </>
              ) : (
                <>
                  <span className="size-1.5 shrink-0 rounded-full bg-line-strong" aria-hidden="true" />
                  <span>{t('wb.overview.runningNone')}</span>
                </>
              )}
              {waitingCount > 0 ? (
                <span className="inline-flex items-center gap-1 text-orange tabular-nums">
                  <span>·</span>
                  <span className="size-1.5 rounded-full bg-orange" aria-hidden="true" />
                  <span>{t('wb.overview.runningNeedYou', waitingCount)}</span>
                </span>
              ) : null}
            </span>
            <ChevronDownIcon
              className={cn(
                'size-3.5 shrink-0 text-ink-3 transition-transform duration-150',
                open && 'rotate-180',
              )}
            />
          </button>
        </PopoverTrigger>
        <PopoverContent
          side="top"
          align="start"
          sideOffset={8}
          data-testid="overview-running-now-panel"
          className="w-80 p-2"
        >
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between px-1.5 pt-0.5">
              <span className="text-caption font-semibold text-ink">{t('wb.overview.running')}</span>
              <span className="text-caption text-ink-3 tabular-nums">{running.length}</span>
            </div>

            {running.length === 0 ? (
              <p className="px-2 py-4 text-center text-caption text-ink-3">{t('wb.overview.runningEmpty')}</p>
            ) : (
              <div className="flex max-h-64 flex-col gap-1 overflow-auto" data-testid="overview-block-running">
                {running.map((item) => (
                  <RunningNowRow
                    key={item.id}
                    item={item}
                    remoteReadOnly={remoteReadOnly}
                    onOpen={() => {
                      onOpenChange(false);
                      if (item.kind === 'schedule') {
                        setActiveModule('schedules', item.ruleId);
                      } else {
                        openSessionTarget(item.projectPath, item.sessionId, item.backendId);
                      }
                    }}
                    onStop={() => {
                      if (item.kind === 'schedule' && item.ruleId) {
                        postToHost({ type: 'cancelScheduleRun', payload: { id: item.ruleId } });
                      } else if (item.backendId) {
                        postToHost({
                          type: 'interrupt',
                          payload: {
                            backendId: item.backendId,
                            ...(item.sessionId ? { sessionId: item.sessionId } : {}),
                          },
                        });
                      }
                    }}
                  />
                ))}
              </div>
            )}

            {upcoming.length > 0 ? (
              <div className="border-t border-line/60 pt-2" data-testid="overview-block-upcoming">
                <div className="mb-1 flex items-center justify-between px-1.5">
                  <span className="text-micro font-medium text-ink-3">{t('wb.overview.upcoming')}</span>
                  <span className="text-micro text-ink-3 tabular-nums">{upcoming.length}</span>
                </div>
                <div className="flex flex-col gap-0.5">
                  {upcoming.slice(0, 3).map((up) => (
                    <button
                      key={up.id}
                      type="button"
                      onClick={() => {
                        onOpenChange(false);
                        setActiveModule('schedules', up.ruleId);
                      }}
                      className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-caption text-ink-2 transition-colors hover:bg-hover hover:text-ink"
                    >
                      <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
                        <CalendarIcon className="size-3 shrink-0 text-ink-3" />
                        <span className="truncate">{up.title}</span>
                      </span>
                      {up.nextRunAt ? (
                        <span className="shrink-0 text-micro text-ink-3 tabular-nums">
                          {formatRunTimestamp(up.nextRunAt, locale)}
                        </span>
                      ) : null}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        </PopoverContent>
      </Popover>
    </footer>
  );
}

function RunningNowRow({
  item,
  remoteReadOnly,
  onOpen,
  onStop,
}: {
  readonly item: OverviewRunningItem;
  readonly remoteReadOnly: boolean;
  readonly onOpen: () => void;
  readonly onStop: () => void;
}) {
  const t = useT();
  const canStop = !remoteReadOnly && (item.kind === 'schedule' || item.kind === 'session');
  return (
    <div className="flex items-center justify-between gap-2 rounded-xl px-2 py-2 transition-colors hover:bg-hover">
      <button type="button" onClick={onOpen} className="flex min-w-0 flex-1 items-center gap-2.5 text-left">
        <LoaderGrid variant="Chase" size="sm" dotClassName="bg-orange" />
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-caption font-medium text-ink">{item.title}</span>
          <span className="truncate text-micro text-ink-3">
            {item.step || [item.backendName, item.projectName].filter(Boolean).join(' · ')}
          </span>
        </div>
        {item.totalSteps && item.totalSteps > 0 ? (
          <span className="shrink-0 text-micro text-ink-3 tabular-nums">
            {item.doneSteps ?? 0}/{item.totalSteps}
          </span>
        ) : null}
      </button>

      {canStop ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={t('wb.overview.pauseRun')}
          title={t('wb.overview.pauseRun')}
          onClick={onStop}
          className="shrink-0 text-ink-3 hover:text-err"
        >
          <PauseIcon className="size-3" />
        </Button>
      ) : null}
    </div>
  );
}
