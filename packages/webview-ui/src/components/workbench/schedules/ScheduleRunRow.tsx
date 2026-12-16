import type { ScheduleRunRecord } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { useT } from '../../../i18n.ts';
import { formatDurationMs } from '../../../lib/scheduleFormat.ts';
import { relativeTime } from '../../../lib/time.ts';
import { cn } from '../../../lib/utils.ts';
import { postToHost } from '../../../vscode.ts';
import { LoaderGrid } from '../../beautifului/LoaderGrid.tsx';
import { Markdown } from '../../Markdown.tsx';
import {
  CheckCircleIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleXIcon,
} from '../../icons.tsx';

export interface ScheduleRunRowProps {
  readonly ruleId: string;
  readonly run: ScheduleRunRecord;
  readonly locale: 'zh' | 'en';
  readonly nowTick: number;
  readonly expanded: boolean;
  readonly onToggle: () => void;
}

export function ScheduleRunRow({
  ruleId,
  run,
  locale,
  nowTick,
  expanded,
  onToggle,
}: ScheduleRunRowProps) {
  const t = useT();
  const durationMs =
    run.status === 'running'
      ? Math.max(1000, nowTick - run.startedAt)
      : run.endedAt
        ? Math.max(1000, run.endedAt - run.startedAt)
        : undefined;
  const triggerText =
    run.trigger === 'manual' ? t('wb.schedules.triggerManual') : t('wb.schedules.triggerSchedule');
  const summaryLine =
    run.status === 'failed' || run.status === 'cancelled'
      ? run.error || (run.status === 'cancelled' ? t('wb.schedules.statusCancelled') : t('wb.schedules.statusFailed'))
      : run.output?.split('\n').find((l) => l.trim().length > 0) ||
        (run.status === 'running' ? t('wb.schedules.statusRunning') : t('wb.schedules.statusSucceeded'));

  return (
    <div data-testid={`schedule-run-row-${run.id}`} className="flex flex-col">
      <button
        type="button"
        onClick={onToggle}
        className="flex w-full items-start gap-2.5 px-4 py-3 text-left transition-colors hover:bg-hover/65"
      >
        <span className="mt-0.5 inline-flex size-4 shrink-0 items-center justify-center">
          {run.status === 'running' ? (
            <LoaderGrid variant="Chase" size="sm" dotClassName="bg-orange" />
          ) : run.status === 'succeeded' ? (
            <CheckCircleIcon className="size-3.5 text-ok" />
          ) : (
            <CircleXIcon className={cn('size-3.5', run.status === 'cancelled' ? 'text-ink-3' : 'text-err')} />
          )}
        </span>

        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-caption font-medium text-ink tabular-nums">
              {relativeTime(run.startedAt, t)}
            </span>
            <div className="flex items-center gap-1.5 text-micro text-ink-3 tabular-nums">
              <span>{triggerText}</span>
              {durationMs !== undefined ? <span>· {formatDurationMs(durationMs, locale)}</span> : null}
              {run.unread ? <span className="session-status-dot-unread" /> : null}
              {expanded ? <ChevronDownIcon className="size-3" /> : <ChevronRightIcon className="size-3" />}
            </div>
          </div>
          <p className="truncate text-caption text-ink-2">{summaryLine}</p>
        </div>
      </button>

      {expanded ? (
        <div className="border-t border-line/40 bg-canvas/70 px-4 py-3 text-body-sm dark:bg-page/45">
          {run.error ? (
            <p className="mb-2 rounded-control bg-err-tint px-2.5 py-1.5 text-caption text-err">{run.error}</p>
          ) : null}
          {run.output ? (
            <div className="max-h-72 overflow-auto">
              <Markdown text={run.output} />
            </div>
          ) : !run.error ? (
            <p className="text-caption text-ink-3">{t('wb.schedules.statusSucceeded')}</p>
          ) : null}
          {run.unread ? (
            <div className="mt-2 flex justify-end">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => postToHost({ type: 'markScheduleRunRead', payload: { ruleId, runId: run.id } })}
              >
                {t('wb.schedules.markRead')}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
