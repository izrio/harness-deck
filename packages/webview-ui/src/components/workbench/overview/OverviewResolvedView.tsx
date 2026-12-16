/**
 * 总览 v2 · 已处理历史流（对齐 Kettu `ResolvedView`，820px 居中单列按自然日分组）：
 * - 按「今天 / 昨天 / 更早」自然日归组，展示已决策结果、时间与摘要；
 * - 支持一键跳转来源会话/定时任务或移除记录。
 */
import { useMemo } from 'react';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { useT } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import { removeOverviewDone, setActiveModule, type OverviewDoneEntry } from '../../../store.ts';
import { BackendLogo } from '../../BackendLogo.tsx';
import { CheckCircleIcon, ExternalLinkIcon, LayersIcon, TrashIcon } from '../../icons.tsx';
import { openSessionTarget } from './overviewTypes.ts';

type DayBucket = 'today' | 'yesterday' | 'earlier';

function startOfLocalDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function dayBucketOf(at: number, now: number): DayBucket {
  const diffDays = Math.floor((startOfLocalDay(now) - startOfLocalDay(at)) / 86_400_000);
  if (diffDays <= 0) return 'today';
  if (diffDays === 1) return 'yesterday';
  return 'earlier';
}

function formatDoneTime(at: number, bucket: DayBucket, locale: 'zh' | 'en'): string {
  const d = new Date(at);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (bucket === 'today') return `${hh}:${mm}`;
  const month = d.getMonth() + 1;
  const day = d.getDate();
  return locale === 'zh' ? `${month}月${day}日 ${hh}:${mm}` : `${month}/${day} ${hh}:${mm}`;
}

export interface OverviewResolvedViewProps {
  readonly items: readonly OverviewDoneEntry[];
  readonly locale: 'zh' | 'en';
}

export function OverviewResolvedView({ items, locale }: OverviewResolvedViewProps) {
  const t = useT();
  const now = Date.now();

  const grouped = useMemo(() => {
    const buckets: Record<DayBucket, OverviewDoneEntry[]> = {
      today: [],
      yesterday: [],
      earlier: [],
    };
    for (const entry of items) {
      buckets[dayBucketOf(entry.answeredAt, now)].push(entry);
    }
    return (['today', 'yesterday', 'earlier'] as const)
      .filter((day) => buckets[day].length > 0)
      .map((day) => ({ day, rows: buckets[day] }));
  }, [items, now]);

  const dayLabel = (day: DayBucket) =>
    day === 'today'
      ? t('wb.overview.history.dayToday')
      : day === 'yesterday'
        ? t('wb.overview.history.dayYesterday')
        : t('wb.overview.history.dayEarlier');

  if (items.length === 0) {
    return (
      <ScrollArea className="min-h-0 flex-1 bg-canvas">
        <div
          className="mx-auto flex max-w-[820px] flex-col items-center gap-2 px-6 py-16 text-center"
          data-testid="overview-done-empty"
        >
          <CheckCircleIcon className="size-6 text-ink-3/70" />
          <div className="text-body font-medium text-ink">{t('wb.overview.doneEmpty')}</div>
          <p className="m-0 max-w-sm text-body-sm text-ink-3">{t('wb.overview.doneEmptyDesc')}</p>
        </div>
      </ScrollArea>
    );
  }

  return (
    <ScrollArea className="min-h-0 flex-1 bg-canvas">
      <div className="mx-auto flex w-full max-w-[820px] flex-col gap-6 px-6 py-6 pb-14" data-testid="overview-done-list">
        <div className="flex items-baseline justify-between gap-2">
          <div className="flex items-baseline gap-2">
            <h2 className="m-0 text-[15px] leading-5 font-medium text-ink">{t('wb.overview.history.title')}</h2>
            <span className="text-caption text-ink-3 tabular-nums">
              {t('wb.overview.history.subtitle', items.length)}
            </span>
          </div>
        </div>

        {grouped.map(({ day, rows }) => (
          <section key={day} className="flex flex-col gap-2" aria-label={dayLabel(day)}>
            <h3 className="m-0 px-1 text-caption font-medium text-ink-3">{dayLabel(day)}</h3>
            <div className="flex flex-col divide-y divide-line/55 overflow-hidden rounded-2xl bg-field/55 dark:bg-surface/65">
              {rows.map((entry) => {
                const declined = /拒绝|reject|deny/iu.test(entry.outcome);
                const metaParts = [entry.backendName, entry.projectName].filter(Boolean);
                const hasOrigin = Boolean(entry.ruleId || entry.sessionId);
                return (
                  <div
                    key={entry.id}
                    data-testid={`overview-done-${entry.id}`}
                    className="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-hover/40"
                  >
                    <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg bg-canvas/85 text-ink-2 dark:bg-page/60">
                      {entry.backendId ? (
                        <BackendLogo
                          backend={{ id: entry.backendId, name: entry.backendName || entry.backendId }}
                          size="sm"
                        />
                      ) : (
                        <LayersIcon className="size-3.5" />
                      )}
                    </span>

                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13px] font-medium text-ink">{entry.title}</div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-caption text-ink-3">
                        <span className="inline-flex items-center gap-1 text-ink-2">
                          <span
                            className={cn('size-1.5 rounded-full', declined ? 'bg-red' : 'bg-green')}
                            aria-hidden="true"
                          />
                          <span>{entry.outcome}</span>
                        </span>
                        {metaParts.length > 0 ? (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="truncate">{metaParts.join(' · ')}</span>
                          </>
                        ) : null}
                      </div>
                      {entry.summary ? (
                        <p className="mt-1 mb-0 line-clamp-2 text-caption text-ink-3">{entry.summary}</p>
                      ) : null}
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      <span className="mr-1 font-mono text-caption text-ink-3 tabular-nums">
                        {formatDoneTime(entry.answeredAt, day, locale)}
                      </span>
                      {hasOrigin ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          onClick={() => {
                            if (entry.ruleId) {
                              setActiveModule('schedules', entry.ruleId);
                            } else {
                              openSessionTarget(entry.projectPath, entry.sessionId, entry.backendId);
                            }
                          }}
                          className="gap-1 text-ink-2 hover:text-ink"
                        >
                          <ExternalLinkIcon className="size-3" />
                          <span className="hidden sm:inline">
                            {entry.ruleId ? t('wb.overview.openSchedule') : t('wb.overview.openSession')}
                          </span>
                        </Button>
                      ) : null}
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label={t('wb.overview.history.remove')}
                        title={t('wb.overview.history.remove')}
                        onClick={() => removeOverviewDone(entry.id)}
                        className="text-ink-3 hover:text-red"
                      >
                        <TrashIcon className="size-3.5" />
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        ))}
      </div>
    </ScrollArea>
  );
}
