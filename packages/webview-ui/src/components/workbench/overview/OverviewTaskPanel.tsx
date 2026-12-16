import type { OverviewTodoItem } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { useT } from '../../../i18n.ts';
import { formatRunTimestamp } from '../../../lib/scheduleFormat.ts';
import { cn } from '../../../lib/utils.ts';
import { setOverviewSelectedId, setOverviewTab, type OverviewDoneEntry, type OverviewTab } from '../../../store.ts';
import { LoaderGrid } from '../../beautifului/LoaderGrid.tsx';
import { CheckCircleIcon, CloseIcon } from '../../icons.tsx';
import type { OpenOverviewRow, OverviewContextData } from './overviewTypes.ts';

export interface OverviewTaskPanelProps {
  readonly tab: OverviewTab;
  readonly locale: 'zh' | 'en';
  readonly selectedOpenRow: OpenOverviewRow | undefined;
  readonly selectedDoneEntry: OverviewDoneEntry | undefined;
  readonly activeContextData: OverviewContextData;
  readonly allTodos: readonly OverviewTodoItem[];
  readonly onClose: () => void;
}

export function OverviewTaskPanel({
  tab,
  locale,
  selectedOpenRow,
  selectedDoneEntry,
  activeContextData,
  allTodos,
  onClose,
}: OverviewTaskPanelProps) {
  const t = useT();
  const displayTodos = activeContextData.matchedTodos.length > 0 ? activeContextData.matchedTodos : allTodos;
  const startedAt = activeContextData.matchedRun?.startedAt;

  return (
    <aside
      data-testid="overview-task-panel"
      className="flex min-h-0 flex-col overflow-hidden border-l border-line/75 bg-sidebar"
    >
      <header className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-line/70 px-4">
        <span className="text-caption font-semibold text-ink">{t('wb.overview.taskPanelTitle')}</span>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={t('common.close')}
          onClick={onClose}
        >
          <CloseIcon className="size-3.5" />
        </Button>
      </header>

      <ScrollArea className="min-h-0 flex-1">
        <div className="flex flex-col gap-5 p-4">
          {/* 目标 */}
          <div className="flex flex-col gap-1.5">
            <span className="text-micro font-medium text-ink-3">{t('wb.overview.taskGoal')}</span>
            <p className="line-clamp-4 text-body-sm leading-relaxed text-ink">
              {activeContextData.matchedRule?.prompt ||
                (tab === 'open'
                  ? selectedOpenRow?.kind === 'waiting'
                    ? selectedOpenRow.item.subtitle || selectedOpenRow.item.title
                    : selectedOpenRow?.item.title
                  : selectedDoneEntry?.title) ||
                t('wb.overview.caughtUpTitle')}
            </p>
          </div>

          {/* 属性 */}
          <dl className="grid grid-cols-[72px_minmax(0,1fr)] gap-x-3 gap-y-2.5 border-t border-line/60 pt-4 text-caption">
            <dt className="text-ink-3">{t('wb.overview.taskStatus')}</dt>
            <dd className="flex items-center gap-1.5 font-medium text-ink">
              {activeContextData.isBlockingSelected ? (
                <>
                  <span className="session-status-dot-waiting" aria-hidden="true" />
                  <span className="text-orange">{t('wb.overview.taskStatusWaiting')}</span>
                </>
              ) : activeContextData.isRunningRelated ? (
                <>
                  <LoaderGrid variant="Chase" size="sm" dotClassName="bg-orange" />
                  <span>{t('wb.overview.taskStatusRunning')}</span>
                </>
              ) : (
                <>
                  <CheckCircleIcon className="size-3.5 text-ok" />
                  <span>{t('wb.overview.taskStatusDone')}</span>
                </>
              )}
            </dd>

            {activeContextData.projectName ? (
              <>
                <dt className="text-ink-3">{t('wb.overview.taskProject')}</dt>
                <dd className="truncate text-ink">{activeContextData.projectName}</dd>
              </>
            ) : null}

            {startedAt ? (
              <>
                <dt className="text-ink-3">{t('wb.overview.taskStarted')}</dt>
                <dd className="text-ink tabular-nums">{formatRunTimestamp(startedAt, locale)}</dd>
              </>
            ) : null}
          </dl>

          {/* 步骤（会话/全局待办） */}
          <div className="flex flex-col gap-2 border-t border-line/60 pt-4" data-testid="overview-block-todos">
            <div className="flex items-center justify-between">
              <span className="text-micro font-medium text-ink-3">{t('wb.overview.taskSteps')}</span>
              <span className="text-micro text-ink-3 tabular-nums">{displayTodos.length}</span>
            </div>

            {displayTodos.length > 0 ? (
              <ul className="flex flex-col gap-2">
                {displayTodos.slice(0, 8).map((todo) => (
                  <li key={todo.id} className="flex items-start gap-2 text-caption">
                    <span
                      className={cn(
                        'mt-1 size-2 shrink-0 rounded-full',
                        todo.status === 'in_progress' ? 'bg-brand' : 'bg-line-strong',
                      )}
                    />
                    <span className="min-w-0 flex-1 text-ink-2">{todo.content}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-caption text-ink-4">{t('wb.overview.todosEmpty')}</p>
            )}
          </div>

          {/* 已决定 */}
          {activeContextData.relatedDecided.length > 0 ? (
            <div className="flex flex-col gap-1.5 border-t border-line/60 pt-4">
              <span className="text-micro font-medium text-ink-3">{t('wb.overview.taskDecided')}</span>
              <div className="flex flex-col gap-1">
                {activeContextData.relatedDecided.map((d) => (
                  <button
                    key={d.id}
                    type="button"
                    onClick={() => {
                      setOverviewTab('done');
                      setOverviewSelectedId('done', d.id);
                    }}
                    className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-caption text-ink-2 transition-colors hover:bg-hover hover:text-ink"
                  >
                    <span className="truncate">{d.title}</span>
                    <span className="shrink-0 text-micro text-ink-3">{d.outcome}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      </ScrollArea>
    </aside>
  );
}
