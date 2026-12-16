/**
 * 总览 v2 统一 44px 三段式顶栏（对齐 Kettu `.k-ov-topbar`）：
 * - 左：页面标题（窄屏详情态显示返回队列按钮）；
 * - 中：「待评审 / 全景 / 已处理」三视角分段切换（带阻塞计数与在跑微提示）；
 * - 右：待评审态提供「归档通知」与「上下文抽屉」开关，全局提供「刷新态势」按钮。
 */
import { Button } from '@/components/ui/button';
import { useT } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import type { OverviewTab } from '../../../store.ts';
import {
  ArrowLeftIcon,
  CheckCheckIcon,
  PanelRightIcon,
  RefreshIcon,
} from '../../icons.tsx';

export interface OverviewTopBarProps {
  readonly tab: OverviewTab;
  readonly openCount: number;
  readonly blockingCount: number;
  readonly unreadCount: number;
  readonly runningCount: number;
  readonly doneCount: number;
  readonly isNarrow: boolean;
  readonly showBackToList: boolean;
  readonly showTaskPanel: boolean;
  readonly remoteReadOnly: boolean;
  readonly onSelectTab: (tab: OverviewTab) => void;
  readonly onBackToList: () => void;
  readonly onToggleTaskPanel: () => void;
  readonly onMarkAllRead: () => void;
  readonly onRefresh: () => void;
}

export function OverviewTopBar({
  tab,
  openCount,
  blockingCount,
  unreadCount,
  runningCount,
  doneCount,
  isNarrow,
  showBackToList,
  showTaskPanel,
  remoteReadOnly,
  onSelectTab,
  onBackToList,
  onToggleTaskPanel,
  onMarkAllRead,
  onRefresh,
}: OverviewTopBarProps) {
  const t = useT();

  return (
    <header
      data-testid="overview-topbar"
      className="grid h-11 shrink-0 grid-cols-[1fr_auto_1fr] items-center gap-3 border-b border-line/70 bg-canvas px-4"
    >
      {/* 左栏：窄屏返回或标题 */}
      <div className="flex min-w-0 items-center gap-2">
        {showBackToList ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="overview-back-to-list"
            onClick={onBackToList}
            className="-ml-1.5 gap-1 text-ink-2 hover:text-ink"
          >
            <ArrowLeftIcon className="size-3.5" />
            <span>{t('wb.overview.backToList')}</span>
          </Button>
        ) : (
          <h1 className="m-0 truncate text-[14px] leading-5 font-semibold tracking-tight text-ink">
            {t('wb.overview.kettuTitle')}
          </h1>
        )}
      </div>

      {/* 中栏：待评审 / 全景 / 已处理三视角分段切换 */}
      <div className="flex min-w-0 justify-center">
        <div
          role="tablist"
          aria-label={t('wb.overview.tabsLabel')}
          className="inline-flex items-center gap-0.5 rounded-lg bg-field/85 p-0.5 dark:bg-surface/80"
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'open'}
            data-testid="overview-tab-open"
            onClick={() => onSelectTab('open')}
            className={cn(
              'inline-flex h-6.5 items-center gap-1.5 rounded-md px-2.5 text-caption whitespace-nowrap transition-colors',
              tab === 'open' ? 'bg-canvas font-medium text-ink shadow-xs dark:bg-page/90' : 'text-ink-3 hover:text-ink',
            )}
          >
            <span>{t('wb.overview.tabOpen')}</span>
            {openCount > 0 ? (
              <span
                data-testid="overview-open-count"
                className={cn(
                  'inline-flex items-center justify-center rounded-full px-1.5 py-0.5 text-micro leading-none tabular-nums',
                  blockingCount > 0
                    ? 'bg-orange-tint font-semibold text-orange'
                    : 'text-ink-3',
                )}
              >
                {openCount}
              </span>
            ) : (
              <span data-testid="overview-open-count" className="sr-only">
                0
              </span>
            )}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={tab === 'panorama'}
            data-testid="overview-tab-panorama"
            onClick={() => onSelectTab('panorama')}
            className={cn(
              'inline-flex h-6.5 items-center gap-1.5 rounded-md px-2.5 text-caption whitespace-nowrap transition-colors',
              tab === 'panorama'
                ? 'bg-canvas font-medium text-ink shadow-xs dark:bg-page/90'
                : 'text-ink-3 hover:text-ink',
            )}
          >
            <span>{t('wb.overview.tabPanorama')}</span>
            {runningCount > 0 ? (
              <span className="inline-flex items-center gap-1 text-micro text-ink-3 tabular-nums">
                <span className="size-1.5 rounded-full bg-brand" aria-hidden="true" />
                <span className="hidden sm:inline">{t('wb.overview.runningCountShort', runningCount)}</span>
              </span>
            ) : null}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={tab === 'done'}
            data-testid="overview-tab-done"
            onClick={() => onSelectTab('done')}
            className={cn(
              'inline-flex h-6.5 items-center gap-1.5 rounded-md px-2.5 text-caption whitespace-nowrap transition-colors',
              tab === 'done' ? 'bg-canvas font-medium text-ink shadow-xs dark:bg-page/90' : 'text-ink-3 hover:text-ink',
            )}
          >
            <span>{t('wb.overview.tabDone')}</span>
            {doneCount > 0 ? (
              <span className="text-micro text-ink-3 tabular-nums">{doneCount}</span>
            ) : null}
          </button>
        </div>
      </div>

      {/* 右栏：归档通知 / 上下文抽屉 / 刷新态势 */}
      <div className="flex min-w-0 items-center justify-end gap-1">
        {tab === 'open' && unreadCount > 0 && !remoteReadOnly ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="overview-mark-all-read"
            onClick={onMarkAllRead}
            className="gap-1 text-ink-2 hover:text-ink"
          >
            <CheckCheckIcon className="size-3.5" />
            <span className="hidden md:inline">{t('wb.overview.archiveReports')}</span>
          </Button>
        ) : null}

        {tab === 'open' && !isNarrow ? (
          <Button
            type="button"
            variant={showTaskPanel ? 'secondary' : 'ghost'}
            size="icon-xs"
            data-testid="overview-task-panel-toggle"
            aria-label={t('wb.overview.taskPanelToggle')}
            title={t('wb.overview.taskPanelToggle')}
            onClick={onToggleTaskPanel}
            className="text-ink-2 hover:text-ink"
          >
            <PanelRightIcon className="size-3.5" />
          </Button>
        ) : null}

        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          data-testid="overview-refresh-btn"
          aria-label={t('wb.overview.refreshStatus')}
          title={t('wb.overview.refreshStatus')}
          onClick={onRefresh}
          className="text-ink-2 hover:text-ink"
        >
          <RefreshIcon className="size-3.5" />
        </Button>
      </div>
    </header>
  );
}
