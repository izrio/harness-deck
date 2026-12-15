/**
 * 工作台 · 总览模块（参考 Kettu Unified Home 三栏收件箱布局与逻辑）：
 *
 * - 宽屏（>=1180px）：左栏待处理/已处理列表 + 中栏居中阅读与内联回复 + 右栏任务上下文面板；
 * - 中屏（680–1179px）：右栏任务上下文默认收起，可由中栏右上角按钮切换展开；
 * - 窄屏（<680px）：单栏主/详切换（列表 ↔ 详情带返回按钮）。
 *
 * 核心能力：
 * 1. 左栏按「等你才能继续（阻塞）」与「消息（非阻塞未读）」两组归类，支持安全权限一键批量选择与放行、
 *    「全部标为已读」、「已处理」历史回看，以及底部常驻「正在运行」上弹抽屉（含进度与停止/跳转操作）；
 * 2. 中栏支持直接内联审批/回答提问/审阅计划（跨保活底层路由）、工作流门控审批、任务验收、定时结果完整 Markdown 阅读、
 *    「稍后处理 (L)」推后队列、键盘导航（J/K/↑/↓/L/E/Esc）与全部处理完毕空态；
 * 3. 右栏上下文面板动态展示当前选中项的目标、状态、项目、开始时间、步骤进度清单与关联已决定记录。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  OverviewRunningItem,
  OverviewUnreadItem,
  OverviewWaitingItem,
} from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { ScrollArea } from '@/components/ui/scroll-area';
import { useT } from '../../i18n.ts';
import { formatRunTimestamp } from '../../lib/scheduleFormat.ts';
import { relativeTime } from '../../lib/time.ts';
import { cn } from '../../lib/utils.ts';
import {
  deferOverviewItem,
  recordOverviewDone,
  removeOverviewDone,
  setActiveModule,
  setOverviewSelectedId,
  setOverviewTab,
  useView,
  type OverviewDoneEntry,
} from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import { BackendLogo } from '../BackendLogo.tsx';
import { LoaderGrid } from '../beautifului/LoaderGrid.tsx';
import { InteractionCard } from '../Interactions.tsx';
import { Markdown } from '../Markdown.tsx';
import {
  AlertTriangleIcon,
  ArrowLeftIcon,
  CalendarIcon,
  CheckCheckIcon,
  CheckCircleIcon,
  CheckIcon,
  ChevronDownIcon,
  ClockIcon,
  CloseIcon,
  ExternalLinkIcon,
  PanelRightIcon,
  PauseIcon,
  RotateCcwIcon,
  UndoIcon,
} from '../icons.tsx';

type OpenOverviewRow =
  | { readonly kind: 'waiting'; readonly id: string; readonly item: OverviewWaitingItem }
  | { readonly kind: 'unread'; readonly id: string; readonly item: OverviewUnreadItem };

const WIDE_OVERVIEW_PX = 1180;
const NARROW_OVERVIEW_PX = 680;

function isSafeBatchApproval(item: OverviewWaitingItem): boolean {
  return item.kind === 'interaction' && item.interaction?.kind === 'approval' && item.risk === 'safe';
}

export function OverviewView() {
  const t = useT();
  const locale = useView((s) => s.locale);
  const overview = useView((s) => s.workbench.overview);
  const tasks = useView((s) => s.workbench.tasks.items);
  const schedules = useView((s) => s.workbench.schedules);
  const backends = useView((s) => s.backends);
  const overviewUi = useView((s) => s.overviewUi);
  const clientSurface = useView((s) => s.clientSurface);
  const clientScope = useView((s) => s.clientScope);
  const remoteReadOnly = clientSurface === 'mobile-web' && clientScope === 'read-only';

  const rootRef = useRef<HTMLDivElement>(null);
  const [containerWidth, setContainerWidth] = useState(1280);
  const [taskPanelManual, setTaskPanelManual] = useState<boolean | undefined>(undefined);
  const [narrowPane, setNarrowPane] = useState<'list' | 'detail'>('list');
  const [runningPopoverOpen, setRunningPopoverOpen] = useState(false);
  const [batchSelectedIds, setBatchSelectedIds] = useState<readonly string[]>([]);
  const [gateFeedback, setGateFeedback] = useState('');

  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver !== 'function') return;
    const update = () => {
      if (el.clientWidth > 0) {
        setContainerWidth(el.clientWidth);
      }
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const isNarrow = containerWidth < NARROW_OVERVIEW_PX;
  const isWide = containerWidth >= WIDE_OVERVIEW_PX;

  const prevWideRef = useRef(isWide);
  useEffect(() => {
    if (prevWideRef.current !== isWide) {
      prevWideRef.current = isWide;
      setTaskPanelManual(undefined);
    }
  }, [isWide]);

  const showTaskPanel = !isNarrow && (taskPanelManual ?? isWide);

  const backendNameOf = (id?: string, fallback?: string) =>
    fallback || backends.items.find((b) => b.id === id)?.name || id || 'Halo';

  // 排序：最新在前，用户点过「稍后处理」的条目排到本组末尾
  const deferredOrder = useMemo(() => {
    const map = new Map<string, number>();
    overviewUi.deferredIds.forEach((id, idx) => map.set(id, idx + 1));
    return map;
  }, [overviewUi.deferredIds]);

  const sortedWaiting = useMemo(() => {
    return [...overview.waiting].sort((a, b) => {
      const da = deferredOrder.get(a.id) ?? 0;
      const db = deferredOrder.get(b.id) ?? 0;
      if (da !== db) return da - db;
      return (b.askedAt ?? 0) - (a.askedAt ?? 0);
    });
  }, [overview.waiting, deferredOrder]);

  const sortedUnread = useMemo(() => {
    return [...overview.unread].sort((a, b) => {
      const da = deferredOrder.get(a.id) ?? 0;
      const db = deferredOrder.get(b.id) ?? 0;
      if (da !== db) return da - db;
      return b.timestamp - a.timestamp;
    });
  }, [overview.unread, deferredOrder]);

  const openRows = useMemo<readonly OpenOverviewRow[]>(
    () => [
      ...sortedWaiting.map((item) => ({ kind: 'waiting' as const, id: item.id, item })),
      ...sortedUnread.map((item) => ({ kind: 'unread' as const, id: item.id, item })),
    ],
    [sortedWaiting, sortedUnread],
  );

  const safeApprovals = useMemo(() => sortedWaiting.filter(isSafeBatchApproval), [sortedWaiting]);

  // 自动清理已失效的批量选中项
  useEffect(() => {
    if (batchSelectedIds.length === 0) return;
    const valid = new Set(safeApprovals.map((item) => item.id));
    const filtered = batchSelectedIds.filter((id) => valid.has(id));
    if (filtered.length !== batchSelectedIds.length) {
      setBatchSelectedIds(filtered);
    }
  }, [safeApprovals, batchSelectedIds]);

  const selectedOpenRow = useMemo(() => {
    if (openRows.length === 0) return undefined;
    if (overviewUi.selectedOpenId) {
      const exact = openRows.find((r) => r.id === overviewUi.selectedOpenId);
      if (exact) return exact;
    }
    return openRows[0];
  }, [openRows, overviewUi.selectedOpenId]);

  const selectedDoneEntry = useMemo(() => {
    if (overviewUi.doneItems.length === 0) return undefined;
    if (overviewUi.selectedDoneId) {
      const exact = overviewUi.doneItems.find((d) => d.id === overviewUi.selectedDoneId);
      if (exact) return exact;
    }
    return overviewUi.doneItems[0];
  }, [overviewUi.doneItems, overviewUi.selectedDoneId]);

  const openSessionTarget = (projectPath?: string, sessionId?: string, backendId?: string) => {
    setActiveModule('sessions');
    if (sessionId && projectPath) {
      postToHost({
        type: 'openProjectSession',
        payload: { projectPath, sessionId, ...(backendId ? { backendId } : {}) },
      });
    } else if (sessionId) {
      postToHost({ type: 'switchSession', payload: { sessionId } });
    }
  };

  const openRowOrigin = (row: OpenOverviewRow) => {
    if (row.kind === 'waiting') {
      const { item } = row;
      if (item.kind === 'task-review' || item.kind === 'task-gate') {
        setActiveModule('tasks');
        return;
      }
      openSessionTarget(item.projectPath, item.sessionId, item.backendId);
      return;
    }
    const { item } = row;
    if (item.kind === 'schedule-run') {
      setActiveModule('schedules', item.ruleId);
      return;
    }
    if (item.kind === 'task-review') {
      setActiveModule('tasks');
      return;
    }
    openSessionTarget(item.projectPath, item.sessionId, item.backendId);
  };

  const handleArchiveUnread = (item: OverviewUnreadItem) => {
    recordOverviewDone({
      id: item.id,
      kind: 'message',
      title: item.title,
      outcome: t('wb.overview.archive'),
      answeredAt: Date.now(),
      ...(item.backendId ? { backendId: item.backendId, backendName: backendNameOf(item.backendId) } : {}),
      ...(item.sessionId ? { sessionId: item.sessionId } : {}),
      ...(item.projectPath ? { projectPath: item.projectPath } : {}),
      ...(item.taskId ? { taskId: item.taskId } : {}),
      ...(item.ruleId ? { ruleId: item.ruleId } : {}),
      summary: item.summary,
    });
    postToHost({ type: 'markUnreadRead', payload: { id: item.id } });
  };

  const handleMarkAllRead = () => {
    const now = Date.now();
    for (const item of sortedUnread) {
      recordOverviewDone({
        id: item.id,
        kind: 'message',
        title: item.title,
        outcome: t('wb.overview.archive'),
        answeredAt: now,
        ...(item.backendId ? { backendId: item.backendId, backendName: backendNameOf(item.backendId) } : {}),
        ...(item.sessionId ? { sessionId: item.sessionId } : {}),
        ...(item.projectPath ? { projectPath: item.projectPath } : {}),
        ...(item.taskId ? { taskId: item.taskId } : {}),
        ...(item.ruleId ? { ruleId: item.ruleId } : {}),
        summary: item.summary,
      });
    }
    postToHost({ type: 'markUnreadRead', payload: { all: true } });
  };

  const handleLater = (id: string) => {
    const idx = openRows.findIndex((r) => r.id === id);
    const nextRow = openRows[idx + 1] ?? openRows[0];
    deferOverviewItem(id);
    if (nextRow && nextRow.id !== id) {
      setOverviewSelectedId('open', nextRow.id);
    }
  };

  const handleBatchRespond = (decision: 'allow' | 'reject') => {
    if (remoteReadOnly || batchSelectedIds.length === 0) return;
    const selectedItems = safeApprovals.filter((item) => batchSelectedIds.includes(item.id));
    const now = Date.now();
    for (const item of selectedItems) {
      if (item.interaction?.kind !== 'approval') continue;
      postToHost({
        type: 'respondApproval',
        commandId: `overview-batch:${item.interaction.id}:${decision}`,
        payload: {
          id: item.interaction.id,
          decision,
          ...(item.backendId ? { backendId: item.backendId } : {}),
        },
      });
      recordOverviewDone({
        id: item.id,
        kind: 'blocking',
        title: item.title,
        outcome: decision === 'allow' ? t('approval.allow') : t('approval.reject'),
        answeredAt: now,
        ...(item.projectName ? { projectName: item.projectName } : {}),
        ...(item.backendName ? { backendName: item.backendName } : {}),
        ...(item.backendId ? { backendId: item.backendId } : {}),
        ...(item.sessionId ? { sessionId: item.sessionId } : {}),
        ...(item.projectPath ? { projectPath: item.projectPath } : {}),
      });
    }
    setBatchSelectedIds([]);
  };

  // Kettu 键盘快捷键：J/K/↑/↓ 切换行、L 稍后处理、E 打开来源、Esc 清空批量选择
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)
      ) {
        return;
      }
      if (document.querySelector('[role="dialog"], [role="menu"]')) return;

      const listIds =
        overviewUi.tab === 'open' ? openRows.map((r) => r.id) : overviewUi.doneItems.map((d) => d.id);
      const currentId = overviewUi.tab === 'open' ? selectedOpenRow?.id : selectedDoneEntry?.id;

      if (event.key === 'j' || event.key === 'ArrowDown') {
        if (listIds.length === 0) return;
        event.preventDefault();
        const curIdx = currentId ? listIds.indexOf(currentId) : -1;
        const nextId = listIds[Math.min(listIds.length - 1, curIdx + 1)];
        if (nextId) setOverviewSelectedId(overviewUi.tab, nextId);
      } else if (event.key === 'k' || event.key === 'ArrowUp') {
        if (listIds.length === 0) return;
        event.preventDefault();
        const curIdx = currentId ? listIds.indexOf(currentId) : listIds.length;
        const prevId = listIds[Math.max(0, curIdx - 1)];
        if (prevId) setOverviewSelectedId(overviewUi.tab, prevId);
      } else if ((event.key === 'l' || event.key === 'L') && overviewUi.tab === 'open' && selectedOpenRow) {
        event.preventDefault();
        handleLater(selectedOpenRow.id);
      } else if ((event.key === 'e' || event.key === 'E') && overviewUi.tab === 'open' && selectedOpenRow) {
        event.preventDefault();
        openRowOrigin(selectedOpenRow);
      } else if (event.key === 'Escape' && batchSelectedIds.length > 0) {
        event.preventDefault();
        setBatchSelectedIds([]);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [overviewUi.tab, openRows, overviewUi.doneItems, selectedOpenRow, selectedDoneEntry, batchSelectedIds.length]);

  const toggleBatchItem = (id: string) => {
    setBatchSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  // 查找当前选中项关联的完整任务/定时规则/待办，驱动中栏完整 Markdown 与右栏任务上下文
  const activeContextData = useMemo(() => {
    const taskId =
      overviewUi.tab === 'open'
        ? selectedOpenRow?.kind === 'waiting'
          ? selectedOpenRow.item.taskId
          : selectedOpenRow?.item.taskId
        : selectedDoneEntry?.taskId;
    const ruleId =
      overviewUi.tab === 'open'
        ? selectedOpenRow?.kind === 'unread'
          ? selectedOpenRow.item.ruleId
          : undefined
        : selectedDoneEntry?.ruleId;
    const runId =
      overviewUi.tab === 'open' && selectedOpenRow?.kind === 'unread' ? selectedOpenRow.item.runId : undefined;
    const sessionId =
      overviewUi.tab === 'open'
        ? selectedOpenRow?.kind === 'waiting'
          ? selectedOpenRow.item.sessionId
          : selectedOpenRow?.item.sessionId
        : selectedDoneEntry?.sessionId;
    const projectName =
      overviewUi.tab === 'open'
        ? selectedOpenRow?.kind === 'waiting'
          ? selectedOpenRow.item.projectName
          : undefined
        : selectedDoneEntry?.projectName;

    const matchedTask = taskId ? tasks.find((tk) => tk.id === taskId) : undefined;
    const matchedRule = ruleId ? schedules.find((r) => r.id === ruleId) : undefined;
    const matchedRun = matchedRule && runId ? matchedRule.runs.find((r) => r.id === runId) : matchedRule?.runs[0];
    const matchedTodos = overview.todos.filter((td) =>
      sessionId ? td.sessionId === sessionId : taskId ? td.taskId === taskId : false,
    );
    const isBlockingSelected = overviewUi.tab === 'open' && selectedOpenRow?.kind === 'waiting';
    const isRunningRelated = overview.running.some(
      (r) =>
        (taskId && r.taskId === taskId) ||
        (ruleId && r.ruleId === ruleId) ||
        (sessionId && r.sessionId === sessionId),
    );
    const relatedDecided = overviewUi.doneItems
      .filter(
        (d) =>
          (taskId && d.taskId === taskId) ||
          (sessionId && d.sessionId === sessionId) ||
          (projectName && d.projectName === projectName),
      )
      .slice(0, 3);

    return {
      matchedTask,
      matchedRule,
      matchedRun,
      matchedTodos,
      isBlockingSelected,
      isRunningRelated,
      relatedDecided,
      projectName: matchedTask?.projectName ?? projectName,
    };
  }, [overviewUi.tab, selectedOpenRow, selectedDoneEntry, tasks, schedules, overview.todos, overview.running, overviewUi.doneItems]);

  const waitingTagOf = (item: OverviewWaitingItem): { readonly label: string; readonly tone: 'warn' | 'err' | 'accent' } => {
    if (item.kind === 'task-gate') return { label: t('wb.overview.tagGate'), tone: 'warn' };
    if (item.kind === 'task-review') return { label: t('wb.overview.tagReview'), tone: 'accent' };
    if (item.risk === 'destructive') return { label: t('wb.overview.tagDanger'), tone: 'err' };
    if (item.interaction?.kind === 'question') {
      const isPlan = item.interaction.questions[0]?.intent?.kind === 'plan-review';
      return { label: isPlan ? t('wb.overview.tagPlan') : t('wb.overview.tagQuestion'), tone: 'warn' };
    }
    return { label: t('wb.overview.tagApproval'), tone: 'warn' };
  };

  const unreadTagOf = (item: OverviewUnreadItem): { readonly label: string; readonly tone: 'accent' | 'ok' } => {
    if (item.kind === 'schedule-run') return { label: t('wb.overview.tagSchedule'), tone: 'accent' };
    if (item.kind === 'task-review') return { label: t('wb.overview.tagReview'), tone: 'ok' };
    return { label: t('wb.overview.tagSession'), tone: 'ok' };
  };

  // 左栏：待处理 / 已处理列表 + 底部正在运行浮层
  const listColumn = (
    <aside
      data-testid="overview-list"
      className={cn(
        'flex min-h-0 flex-col overflow-hidden bg-sidebar',
        !isNarrow && 'border-r border-line/75',
      )}
    >
      {/* 顶栏：总览 + 待处理计数 + Open/Done 分段切换 */}
      <header className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-line/70 px-3.5">
        <div className="flex items-baseline gap-2">
          <h1 className="text-[14px] font-semibold tracking-tight text-ink">{t('wb.overview.kettuTitle')}</h1>
          <span className="text-caption text-ink-3 tabular-nums" data-testid="overview-open-count">
            {openRows.length}
          </span>
        </div>

        <div
          role="tablist"
          aria-label={t('wb.overview.kettuTitle')}
          className="inline-flex items-center gap-0.5 rounded-lg bg-field/85 p-0.5 dark:bg-page/60"
        >
          <button
            type="button"
            role="tab"
            aria-selected={overviewUi.tab === 'open'}
            data-testid="overview-tab-open"
            onClick={() => setOverviewTab('open')}
            className={cn(
              'rounded-md px-2.5 py-1 text-caption transition-colors',
              overviewUi.tab === 'open'
                ? 'bg-surface font-medium text-ink shadow-hairline'
                : 'text-ink-3 hover:text-ink',
            )}
          >
            {t('wb.overview.tabOpen')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={overviewUi.tab === 'done'}
            data-testid="overview-tab-done"
            onClick={() => setOverviewTab('done')}
            className={cn(
              'rounded-md px-2.5 py-1 text-caption transition-colors',
              overviewUi.tab === 'done'
                ? 'bg-surface font-medium text-ink shadow-hairline'
                : 'text-ink-3 hover:text-ink',
            )}
          >
            {t('wb.overview.tabDone')}
          </button>
        </div>
      </header>

      {/* 中间可滚动列表 */}
      <ScrollArea className="min-h-0 flex-1">
        <div className="flex flex-col gap-4 p-2.5" role="listbox" aria-label={t('wb.overview.kettuTitle')}>
          {overviewUi.tab === 'open' ? (
            <>
              {/* 1. 等你才能继续（阻塞项） */}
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
                      onClick={() =>
                        setBatchSelectedIds((prev) =>
                          prev.length === safeApprovals.length ? [] : safeApprovals.map((item) => item.id),
                        )
                      }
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
                    const tag = waitingTagOf(item);
                    const isCmd = item.interaction?.kind === 'approval' && item.interaction.subjectKind === 'command';

                    return (
                      <div
                        key={item.id}
                        role="option"
                        aria-selected={active}
                        data-testid={`overview-row-${item.id}`}
                        onClick={() => {
                          setBatchSelectedIds([]);
                          setOverviewSelectedId('open', item.id);
                          if (isNarrow) setNarrowPane('detail');
                        }}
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
                            toggleBatchItem(item.id);
                          }}
                        >
                          {batchEligible && (batchChecked || batchSelectedIds.length > 0) ? (
                            <Checkbox
                              checked={batchChecked}
                              aria-label={item.title}
                              onCheckedChange={() => toggleBatchItem(item.id)}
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
                            <span className="truncate">
                              · {item.projectName || item.subtitle}
                            </span>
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

              {/* 2. 消息（非阻塞未读） */}
              <section className="flex flex-col gap-1" data-testid="overview-block-unread">
                <div className="flex items-center justify-between gap-2 px-2 py-1">
                  <div className="flex items-center gap-1.5">
                    <span className="text-caption font-semibold text-ink-2">{t('wb.overview.messages')}</span>
                    <span className="text-caption text-ink-3 tabular-nums">{sortedUnread.length}</span>
                  </div>
                  {sortedUnread.length > 0 ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      data-testid="overview-mark-all-read"
                      onClick={handleMarkAllRead}
                      className="text-caption text-ink-2 hover:text-ink"
                    >
                      {t('wb.overview.markAllRead')}
                    </Button>
                  ) : null}
                </div>

                {sortedUnread.length === 0 ? (
                  <p className="px-2 py-2 text-caption text-ink-4">{t('wb.overview.unreadEmpty')}</p>
                ) : (
                  sortedUnread.map((item) => {
                    const active = batchSelectedIds.length === 0 && selectedOpenRow?.id === item.id;
                    const tag = unreadTagOf(item);
                    return (
                      <div
                        key={item.id}
                        role="option"
                        aria-selected={active}
                        data-testid={`overview-row-${item.id}`}
                        onClick={() => {
                          setBatchSelectedIds([]);
                          setOverviewSelectedId('open', item.id);
                          if (isNarrow) setNarrowPane('detail');
                        }}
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
            </>
          ) : /* 已处理（Done）列表 */
          overviewUi.doneItems.length === 0 ? (
            <div className="px-3 py-10 text-center text-caption text-ink-3">{t('wb.overview.doneEmpty')}</div>
          ) : (
            <div className="flex flex-col gap-1" data-testid="overview-done-list">
              {overviewUi.doneItems.map((entry) => {
                const active = selectedDoneEntry?.id === entry.id;
                return (
                  <div
                    key={entry.id}
                    role="option"
                    aria-selected={active}
                    data-testid={`overview-done-row-${entry.id}`}
                    onClick={() => {
                      setOverviewSelectedId('done', entry.id);
                      if (isNarrow) setNarrowPane('detail');
                    }}
                    className={cn(
                      'grid cursor-pointer grid-cols-[20px_minmax(0,1fr)] items-start gap-2.5 rounded-xl px-2.5 py-2.5 transition-colors',
                      active ? 'bg-surface text-ink shadow-hairline' : 'text-ink-2 hover:bg-hover hover:text-ink',
                    )}
                  >
                    <span className="mt-0.5 flex size-5 items-center justify-center text-ok">
                      <CheckCircleIcon className="size-4" />
                    </span>
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <span className="truncate text-body-sm font-medium text-ink">{entry.title}</span>
                      <div className="flex items-center gap-1.5 text-caption text-ink-3">
                        <span className="truncate">{entry.outcome}</span>
                        <span className="ml-auto shrink-0 tabular-nums">{relativeTime(entry.answeredAt, t)}</span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </ScrollArea>

      {/* 底部停靠「正在运行」上弹抽屉（参考 Kettu RunningNow） */}
      <footer className="shrink-0 border-t border-line/70 px-2.5 py-2">
        <Popover open={runningPopoverOpen} onOpenChange={setRunningPopoverOpen}>
          <PopoverTrigger asChild>
            <button
              type="button"
              data-testid="overview-running-now-trigger"
              className="flex w-full items-center justify-between gap-2 rounded-lg bg-surface/90 px-2.5 py-1.5 text-caption text-ink-2 shadow-hairline transition-colors hover:bg-hover hover:text-ink"
            >
              <span className="flex min-w-0 items-center gap-2 truncate">
                {overview.running.length > 0 ? (
                  <>
                    <LoaderGrid variant="Chase" size="sm" dotClassName="bg-orange" />
                    <span className="font-medium text-ink tabular-nums">
                      {t('wb.overview.runningNow', overview.running.length)}
                    </span>
                  </>
                ) : (
                  <>
                    <span className="size-1.5 shrink-0 rounded-full bg-line-strong" aria-hidden="true" />
                    <span>{t('wb.overview.runningNone')}</span>
                  </>
                )}
                {sortedWaiting.length > 0 ? (
                  <span className="inline-flex items-center gap-1 text-orange tabular-nums">
                    <span>·</span>
                    <span className="size-1.5 rounded-full bg-orange" aria-hidden="true" />
                    <span>{t('wb.overview.runningNeedYou', sortedWaiting.length)}</span>
                  </span>
                ) : null}
              </span>
              <ChevronDownIcon
                className={cn(
                  'size-3.5 shrink-0 text-ink-3 transition-transform duration-150',
                  runningPopoverOpen && 'rotate-180',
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
                <span className="text-caption text-ink-3 tabular-nums">{overview.running.length}</span>
              </div>

              {overview.running.length === 0 ? (
                <p className="px-2 py-4 text-center text-caption text-ink-3">{t('wb.overview.runningEmpty')}</p>
              ) : (
                <div className="flex max-h-64 flex-col gap-1 overflow-auto" data-testid="overview-block-running">
                  {overview.running.map((item) => (
                    <RunningNowRow
                      key={item.id}
                      item={item}
                      remoteReadOnly={remoteReadOnly}
                      onOpen={() => {
                        setRunningPopoverOpen(false);
                        if (item.kind === 'schedule') {
                          setActiveModule('schedules', item.ruleId);
                        } else if (item.kind === 'task') {
                          setActiveModule('tasks');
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

              {overview.upcoming.length > 0 ? (
                <div className="border-t border-line/60 pt-2" data-testid="overview-block-upcoming">
                  <div className="mb-1 flex items-center justify-between px-1.5">
                    <span className="text-micro font-medium text-ink-3">{t('wb.overview.upcoming')}</span>
                    <span className="text-micro text-ink-3 tabular-nums">{overview.upcoming.length}</span>
                  </div>
                  <div className="flex flex-col gap-0.5">
                    {overview.upcoming.slice(0, 3).map((up) => (
                      <button
                        key={up.id}
                        type="button"
                        onClick={() => {
                          setRunningPopoverOpen(false);
                          if (up.kind === 'schedule') {
                            setActiveModule('schedules', up.ruleId);
                          } else {
                            setActiveModule('tasks');
                          }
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
    </aside>
  );

  // 中栏：居中阅读与内联回复舞台
  const detailColumn = (
    <section
      data-testid="overview-detail"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-canvas"
    >
      {/* 顶栏：窄屏返回 + 右侧任务面板切换 */}
      <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-line/60 px-4">
        <div className="flex items-center gap-2">
          {isNarrow ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid="overview-back-to-list"
              onClick={() => setNarrowPane('list')}
            >
              <ArrowLeftIcon className="size-3.5" />
              {t('wb.overview.backToList')}
            </Button>
          ) : null}
        </div>
        {!isNarrow ? (
          <Button
            type="button"
            variant={showTaskPanel ? 'secondary' : 'ghost'}
            size="icon-xs"
            data-testid="overview-task-panel-toggle"
            aria-label={t('wb.overview.taskPanelToggle')}
            title={t('wb.overview.taskPanelToggle')}
            onClick={() => setTaskPanelManual(!showTaskPanel)}
          >
            <PanelRightIcon className="size-3.5" />
          </Button>
        ) : null}
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <div className="mx-auto flex w-full max-w-[640px] flex-col gap-5 px-6 py-8">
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
                        onClick={() => toggleBatchItem(item.id)}
                      >
                        <CloseIcon className="size-3" />
                      </Button>
                    </div>
                  ))}
              </div>

              <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
                <Button type="button" variant="ghost" size="sm" onClick={() => setBatchSelectedIds([])}>
                  {t('wb.overview.clearSelection')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="overview-batch-deny-all"
                  onClick={() => handleBatchRespond('reject')}
                >
                  {t('wb.overview.batchDenyAll')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  data-testid="overview-batch-allow-all"
                  className="bg-brand text-brand-foreground hover:opacity-90"
                  onClick={() => handleBatchRespond('allow')}
                >
                  <CheckIcon className="size-3.5" />
                  {t('wb.overview.batchAllowAll')}
                </Button>
              </div>
            </div>
          ) : overviewUi.tab === 'open' ? (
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
                  {overview.running.length > 0
                    ? t('wb.overview.caughtUpDesc', overview.running.length)
                    : t('wb.overview.caughtUpQuiet')}
                </p>
                {overview.running.length > 0 ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="mt-5"
                    onClick={() => setRunningPopoverOpen(true)}
                  >
                    {t('wb.overview.viewRunningNow')}
                  </Button>
                ) : null}
              </div>
            ) : selectedOpenRow.kind === 'waiting' ? (
              /* 阻塞项阅读与内联回复 */
              (() => {
                const item = selectedOpenRow.item;
                const tag = waitingTagOf(item);
                const isCmd = item.interaction?.kind === 'approval' && item.interaction.subjectKind === 'command';
                const originLabel =
                  item.kind === 'task-review' || item.kind === 'task-gate'
                    ? t('wb.overview.openTask')
                    : t('wb.overview.openSession');

                return (
                  <div className="flex flex-col gap-5" data-testid="overview-waiting-detail">
                    {/* Meta Header */}
                    <div className="flex flex-wrap items-center justify-between gap-2 text-caption text-ink-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <BackendLogo
                          backend={{ id: item.backendId ?? 'dsh', name: backendNameOf(item.backendId, item.backendName) }}
                          size="sm"
                        />
                        <span className="font-medium text-ink-2">
                          {backendNameOf(item.backendId, item.backendName)}
                        </span>
                        <span
                          className={cn(
                            'rounded-full px-2 py-0.5 text-micro font-medium',
                            tag.tone === 'err'
                              ? 'bg-err-tint text-err'
                              : tag.tone === 'accent'
                                ? 'bg-accent-tint text-accent-ink'
                                : 'bg-orange-tint text-orange',
                          )}
                        >
                          {tag.label}
                        </span>
                        {item.projectName ? <span>· {item.projectName}</span> : null}
                        {item.askedAt ? <span className="tabular-nums">· {relativeTime(item.askedAt, t)}</span> : null}
                      </div>

                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        data-testid="overview-open-origin"
                        onClick={() => openRowOrigin(selectedOpenRow)}
                      >
                        <ExternalLinkIcon className="size-3" />
                        {originLabel}
                      </Button>
                    </div>

                    {/* 主标题 */}
                    <h2
                      className={cn(
                        'leading-snug font-semibold tracking-tight text-ink',
                        isCmd ? 'font-mono text-[17px] break-all' : 'text-[22px]',
                      )}
                    >
                      {item.title}
                    </h2>

                    {/* 它刚刚说了什么 */}
                    {item.lastAssistantText ? (
                      <div className="flex flex-col gap-1 rounded-xl border border-line/70 bg-field/45 px-3.5 py-3 dark:bg-surface/55">
                        <span className="text-micro font-medium text-ink-3">{t('wb.overview.whatItSaid')}</span>
                        <p className="line-clamp-4 text-body-sm leading-relaxed text-ink-2">
                          {item.lastAssistantText}
                        </p>
                      </div>
                    ) : null}

                    {/* 高风险破坏性提示 */}
                    {item.risk === 'destructive' ? (
                      <div className="flex items-start gap-2 rounded-xl bg-err-tint px-3.5 py-2.5 text-body-sm text-err">
                        <AlertTriangleIcon className="mt-0.5 size-4 shrink-0" />
                        <span>{t('wb.overview.destructiveHint')}</span>
                      </div>
                    ) : null}

                    {/* 关键事实 Facts 卡片 */}
                    <dl className="grid grid-cols-[84px_minmax(0,1fr)] gap-x-3 gap-y-2 rounded-xl bg-field/55 px-4 py-3 text-caption dark:bg-surface/65">
                      {item.interaction?.kind === 'approval' && item.interaction.subject ? (
                        <>
                          <dt className="text-ink-3">
                            {item.interaction.subjectKind === 'command'
                              ? t('wb.overview.factsCommand')
                              : t('wb.overview.factsTarget')}
                          </dt>
                          <dd className="font-mono break-all text-ink">{item.interaction.subject}</dd>
                        </>
                      ) : null}
                      {item.projectName ? (
                        <>
                          <dt className="text-ink-3">{t('wb.overview.factsProject')}</dt>
                          <dd className="truncate text-ink">{item.projectName}</dd>
                        </>
                      ) : null}
                      <dt className="text-ink-3">{t('wb.overview.factsBackend')}</dt>
                      <dd className="truncate text-ink">{backendNameOf(item.backendId, item.backendName)}</dd>
                    </dl>

                    {/* 内联交互主体 */}
                    {item.interaction ? (
                      <InteractionCard
                        interaction={item.interaction}
                        backendId={item.backendId}
                        onAnswered={(outcome) => {
                          recordOverviewDone({
                            id: item.id,
                            kind: 'blocking',
                            title: item.title,
                            outcome,
                            answeredAt: Date.now(),
                            ...(item.projectName ? { projectName: item.projectName } : {}),
                            ...(item.backendName ? { backendName: item.backendName } : {}),
                            ...(item.backendId ? { backendId: item.backendId } : {}),
                            ...(item.sessionId ? { sessionId: item.sessionId } : {}),
                            ...(item.projectPath ? { projectPath: item.projectPath } : {}),
                          });
                        }}
                      />
                    ) : item.kind === 'task-gate' && item.taskId ? (
                      <div className="flex flex-col gap-3 rounded-xl border border-line/80 bg-surface p-4">
                        <p className="text-body-sm text-ink-2">{item.subtitle}</p>
                        <Input
                          size="sm"
                          disabled={remoteReadOnly}
                          value={gateFeedback}
                          placeholder={t('wb.overview.gateFeedbackPlaceholder')}
                          onChange={(e) => setGateFeedback(e.target.value)}
                        />
                        <div className="flex flex-wrap items-center justify-end gap-2">
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={remoteReadOnly}
                            onClick={() => {
                              postToHost({
                                type: 'rejectTaskGate',
                                payload: {
                                  taskId: item.taskId!,
                                  action: 'cancel',
                                  ...(gateFeedback.trim() ? { feedback: gateFeedback.trim() } : {}),
                                },
                              });
                              recordOverviewDone({
                                id: item.id,
                                kind: 'blocking',
                                title: item.title,
                                outcome: t('wb.overview.gateCancel'),
                                answeredAt: Date.now(),
                                ...(item.projectName ? { projectName: item.projectName } : {}),
                                taskId: item.taskId!,
                              });
                              setGateFeedback('');
                            }}
                          >
                            {t('wb.overview.gateCancel')}
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={remoteReadOnly}
                            onClick={() => {
                              postToHost({
                                type: 'rejectTaskGate',
                                payload: {
                                  taskId: item.taskId!,
                                  action: 'retry_prev',
                                  ...(gateFeedback.trim() ? { feedback: gateFeedback.trim() } : {}),
                                },
                              });
                              recordOverviewDone({
                                id: item.id,
                                kind: 'blocking',
                                title: item.title,
                                outcome: t('wb.overview.gateRetry'),
                                answeredAt: Date.now(),
                                ...(item.projectName ? { projectName: item.projectName } : {}),
                                taskId: item.taskId!,
                              });
                              setGateFeedback('');
                            }}
                          >
                            <RotateCcwIcon className="size-3.5" />
                            {t('wb.overview.gateRetry')}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            disabled={remoteReadOnly}
                            className="bg-brand text-brand-foreground hover:opacity-90"
                            onClick={() => {
                              postToHost({
                                type: 'approveTaskGate',
                                payload: {
                                  taskId: item.taskId!,
                                  ...(gateFeedback.trim() ? { feedback: gateFeedback.trim() } : {}),
                                },
                              });
                              recordOverviewDone({
                                id: item.id,
                                kind: 'blocking',
                                title: item.title,
                                outcome: t('wb.overview.gateApprove'),
                                answeredAt: Date.now(),
                                ...(item.projectName ? { projectName: item.projectName } : {}),
                                taskId: item.taskId!,
                              });
                              setGateFeedback('');
                            }}
                          >
                            <CheckIcon className="size-3.5" />
                            {t('wb.overview.gateApprove')}
                          </Button>
                        </div>
                      </div>
                    ) : item.kind === 'task-review' && item.taskId ? (
                      <div className="flex flex-col gap-4 rounded-xl border border-line/80 bg-surface p-4">
                        <div className="text-body-sm text-ink">
                          <Markdown text={activeContextData.matchedTask?.summary || item.subtitle} />
                        </div>
                        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line/60 pt-3">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={remoteReadOnly}
                            data-testid="overview-task-sendback"
                            onClick={() => {
                              postToHost({ type: 'updateTaskStatus', payload: { id: item.taskId!, status: 'todo' } });
                              recordOverviewDone({
                                id: item.id,
                                kind: 'blocking',
                                title: item.title,
                                outcome: t('wb.tasks.sendBack'),
                                answeredAt: Date.now(),
                                ...(item.projectName ? { projectName: item.projectName } : {}),
                                taskId: item.taskId!,
                              });
                            }}
                          >
                            <UndoIcon className="size-3.5" />
                            {t('wb.tasks.sendBack')}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            disabled={remoteReadOnly}
                            data-testid="overview-task-approve"
                            className="bg-brand text-brand-foreground hover:opacity-90"
                            onClick={() => {
                              postToHost({ type: 'updateTaskStatus', payload: { id: item.taskId!, status: 'done' } });
                              recordOverviewDone({
                                id: item.id,
                                kind: 'blocking',
                                title: item.title,
                                outcome: t('wb.tasks.approveDone'),
                                answeredAt: Date.now(),
                                ...(item.projectName ? { projectName: item.projectName } : {}),
                                taskId: item.taskId!,
                              });
                            }}
                          >
                            <CheckIcon className="size-3.5" />
                            {t('wb.tasks.approveDone')}
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <div className="flex items-center justify-between gap-3 rounded-xl border border-line/75 bg-surface px-4 py-3">
                        <span className="text-body-sm text-ink-2">{item.subtitle}</span>
                        <Button
                          type="button"
                          size="sm"
                          className="bg-brand text-brand-foreground hover:opacity-90"
                          onClick={() => openRowOrigin(selectedOpenRow)}
                        >
                          {t('wb.overview.handleNow')}
                        </Button>
                      </div>
                    )}

                    {/* 底部统一稍后处理条 */}
                    <div className="flex items-center justify-between border-t border-line/60 pt-3">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        data-testid="overview-later-btn"
                        onClick={() => handleLater(item.id)}
                        className="text-ink-2 hover:text-ink"
                      >
                        <ClockIcon className="size-3.5" />
                        <span>{t('wb.overview.later')}</span>
                        <kbd className="ml-1 hidden rounded border border-line/80 bg-inset px-1 font-mono text-micro text-ink-3 sm:inline">
                          L
                        </kbd>
                      </Button>
                    </div>
                  </div>
                );
              })()
            ) : (
              /* 非阻塞消息阅读视图 */
              (() => {
                const item = selectedOpenRow.item;
                const tag = unreadTagOf(item);
                const fullMarkdown =
                  item.kind === 'schedule-run'
                    ? activeContextData.matchedRun?.output || activeContextData.matchedRun?.error || item.summary
                    : item.kind === 'task-review'
                      ? activeContextData.matchedTask?.summary || item.summary
                      : item.summary;
                const originLabel =
                  item.kind === 'schedule-run'
                    ? t('wb.overview.openSchedule')
                    : item.kind === 'task-review'
                      ? t('wb.overview.openTask')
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
                        onClick={() => openRowOrigin(selectedOpenRow)}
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
                        onClick={() => handleLater(item.id)}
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
                        onClick={() => handleArchiveUnread(item)}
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
                } else if (selectedDoneEntry.taskId) {
                  setActiveModule('tasks');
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

  // 右栏：上下文任务面板（目标 / 属性 / 步骤 / 已决定）
  const taskPanelColumn = showTaskPanel ? (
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
          onClick={() => setTaskPanelManual(false)}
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
              {activeContextData.matchedTask?.prompt ||
                activeContextData.matchedRule?.prompt ||
                (overviewUi.tab === 'open'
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

            {activeContextData.matchedTask?.startedAt || activeContextData.matchedRun?.startedAt ? (
              <>
                <dt className="text-ink-3">{t('wb.overview.taskStarted')}</dt>
                <dd className="text-ink tabular-nums">
                  {formatRunTimestamp(
                    activeContextData.matchedTask?.startedAt ?? activeContextData.matchedRun!.startedAt,
                    locale,
                  )}
                </dd>
              </>
            ) : null}
          </dl>

          {/* 步骤（来自工作流步骤或会话/全局待办） */}
          <div className="flex flex-col gap-2 border-t border-line/60 pt-4" data-testid="overview-block-todos">
            <div className="flex items-center justify-between">
              <span className="text-micro font-medium text-ink-3">{t('wb.overview.taskSteps')}</span>
              <span className="text-micro text-ink-3 tabular-nums">
                {activeContextData.matchedTask?.workflow?.steps.length ??
                  (activeContextData.matchedTodos.length > 0
                    ? activeContextData.matchedTodos.length
                    : overview.todos.length)}
              </span>
            </div>

            {activeContextData.matchedTask?.workflow?.steps.length ? (
              <ol className="flex flex-col gap-2">
                {activeContextData.matchedTask.workflow.steps.map((step) => (
                  <li key={step.id} className="flex items-start gap-2 text-caption">
                    <span
                      className={cn(
                        'mt-1 size-2 shrink-0 rounded-full',
                        step.status === 'completed'
                          ? 'bg-ok'
                          : step.status === 'waiting_approval'
                            ? 'bg-orange'
                            : step.status === 'running'
                              ? 'bg-brand'
                              : 'bg-line-strong',
                      )}
                    />
                    <span className={cn('min-w-0 flex-1', step.status === 'completed' ? 'text-ink-3 line-through' : 'text-ink')}>
                      {step.name}
                    </span>
                  </li>
                ))}
              </ol>
            ) : (activeContextData.matchedTodos.length > 0 ? activeContextData.matchedTodos : overview.todos).length > 0 ? (
              <ul className="flex flex-col gap-2">
                {(activeContextData.matchedTodos.length > 0 ? activeContextData.matchedTodos : overview.todos)
                  .slice(0, 8)
                  .map((todo) => (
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
  ) : null;

  return (
    <div
      ref={rootRef}
      data-testid="workbench-overview"
      data-narrow={isNarrow ? 'true' : undefined}
      className={cn(
        'grid min-h-0 flex-1 overflow-hidden bg-canvas',
        isNarrow
          ? 'grid-cols-1'
          : showTaskPanel
            ? isWide
              ? 'grid-cols-[312px_minmax(0,1fr)_320px]'
              : 'grid-cols-[272px_minmax(0,1fr)_280px]'
            : 'grid-cols-[312px_minmax(0,1fr)]',
      )}
    >
      {isNarrow ? (narrowPane === 'list' ? listColumn : detailColumn) : (
        <>
          {listColumn}
          {detailColumn}
          {taskPanelColumn}
        </>
      )}
    </div>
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

function DoneEntryDetail({
  entry,
  onOpenOrigin,
  onRemove,
}: {
  readonly entry: OverviewDoneEntry;
  readonly onOpenOrigin: () => void;
  readonly onRemove: () => void;
}) {
  const t = useT();
  return (
    <div className="flex flex-col gap-5" data-testid="overview-done-detail">
      <div className="flex items-center justify-between gap-2 text-caption text-ink-3">
        <div className="flex items-center gap-2">
          {entry.backendId ? (
            <BackendLogo backend={{ id: entry.backendId, name: entry.backendName ?? entry.backendId }} size="sm" />
          ) : null}
          {entry.projectName ? <span>{entry.projectName}</span> : null}
          <span className="tabular-nums">{relativeTime(entry.answeredAt, t)}</span>
        </div>
        {entry.sessionId || entry.taskId || entry.ruleId ? (
          <Button type="button" variant="ghost" size="xs" onClick={onOpenOrigin}>
            <ExternalLinkIcon className="size-3" />
            {entry.ruleId
              ? t('wb.overview.openSchedule')
              : entry.taskId
                ? t('wb.overview.openTask')
                : t('wb.overview.openSession')}
          </Button>
        ) : null}
      </div>

      <h2 className="text-[20px] font-semibold tracking-tight text-ink/80">{entry.title}</h2>

      <div className="flex items-center justify-between gap-3 rounded-xl border border-line/70 bg-field/55 px-4 py-3 dark:bg-surface/65">
        <div className="flex items-center gap-2 text-body-sm text-ink">
          <CheckCircleIcon className="size-4 shrink-0 text-ok" />
          <span className="font-medium">{t('wb.overview.chosen')}：</span>
          <span>{entry.outcome}</span>
        </div>
        <Button type="button" variant="ghost" size="xs" onClick={onRemove}>
          {t('common.delete')}
        </Button>
      </div>

      {entry.summary ? (
        <div className="rounded-2xl border border-line/60 bg-surface/70 p-4 text-body-sm text-ink-2">
          <Markdown text={entry.summary} />
        </div>
      ) : null}
    </div>
  );
}
