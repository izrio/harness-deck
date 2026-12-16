/**
 * 工作台 · 总览模块 v2（对齐 Kettu Adaptive Decision Desk & Panorama Workbench）：
 * - 统一 44px 三段式顶栏（标题 | 待评审 / 全景 / 已处理三视角切换 | 归档通知 / 上下文抽屉 / 刷新态势）；
 * - 按需 36px 系统提醒条（账号过期 / 额度高水位 / MCP 异常，健康时 0px 不占位）；
 * - 视角 1 · 待评审（open）：左栏 288px 分类筛选队列 + 中栏 680px 单层阅读与拍板台 + 右栏按需任务上下文抽屉；
 * - 视角 2 · 全景（panorama）：1040px 顶部 4 张态势脉搏卡 + 正在进行扁平作业列表 + 近期产物与完成双列 + 即将触发定时任务；
 * - 视角 3 · 已处理（done）：820px 按自然日（今天 / 昨天 / 更早）分组的决策审计历史流。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { OverviewUnreadItem, OverviewWaitingItem } from '@harness-deck/shared';
import { useT } from '../../i18n.ts';
import { cn } from '../../lib/utils.ts';
import {
  deferOverviewItem,
  recordOverviewDone,
  setActiveModule,
  setOverviewSelectedId,
  setOverviewTab,
  useView,
} from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import { OverviewAlertStrip } from './overview/OverviewAlertStrip.tsx';
import { OverviewDetailColumn } from './overview/OverviewDetailColumn.tsx';
import { OverviewListColumn, type ReviewQueueFilter } from './overview/OverviewListColumn.tsx';
import { OverviewPanoramaView } from './overview/OverviewPanoramaView.tsx';
import { OverviewResolvedView } from './overview/OverviewResolvedView.tsx';
import { OverviewTaskPanel } from './overview/OverviewTaskPanel.tsx';
import { OverviewTopBar } from './overview/OverviewTopBar.tsx';
import {
  isSafeBatchApproval,
  openSessionTarget,
  type OpenOverviewRow,
  type OverviewContextData,
} from './overview/overviewTypes.ts';

const WIDE_OVERVIEW_PX = 1180;
const NARROW_OVERVIEW_PX = 680;

function matchesWaitingFilter(item: OverviewWaitingItem, filter: ReviewQueueFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'message') return false;
  const kind = item.interaction?.kind;
  if (filter === 'permission') return kind === 'approval' || kind === undefined;
  return kind === 'question';
}

export function OverviewView() {
  const t = useT();
  const locale = useView((s) => s.locale);
  const overview = useView((s) => s.workbench.overview);
  const artifacts = useView((s) => s.workbench.artifacts);
  const schedules = useView((s) => s.workbench.schedules);
  const sourceControl = useView((s) => s.workbench.sourceControl);
  const backends = useView((s) => s.backends);
  const accounts = useView((s) => s.accounts);
  const mcpState = useView((s) => s.extensions.mcp);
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
  const [queueFilter, setQueueFilter] = useState<ReviewQueueFilter>('all');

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

  const filteredWaiting = useMemo(
    () => sortedWaiting.filter((item) => matchesWaitingFilter(item, queueFilter)),
    [sortedWaiting, queueFilter],
  );
  const filteredUnread = useMemo(
    () => (queueFilter === 'all' || queueFilter === 'message' ? sortedUnread : []),
    [sortedUnread, queueFilter],
  );

  const totalOpenCount = sortedWaiting.length + sortedUnread.length;

  const openRows = useMemo<readonly OpenOverviewRow[]>(
    () => [
      ...filteredWaiting.map((item) => ({ kind: 'waiting' as const, id: item.id, item })),
      ...filteredUnread.map((item) => ({ kind: 'unread' as const, id: item.id, item })),
    ],
    [filteredWaiting, filteredUnread],
  );

  const safeApprovals = useMemo(() => filteredWaiting.filter(isSafeBatchApproval), [filteredWaiting]);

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

  const openRowOrigin = (row: OpenOverviewRow) => {
    if (row.kind === 'waiting') {
      const { item } = row;
      openSessionTarget(item.projectPath, item.sessionId, item.backendId);
      return;
    }
    const { item } = row;
    if (item.kind === 'schedule-run') {
      setActiveModule('schedules', item.ruleId);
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

  const handleRefresh = () => {
    postToHost({ type: 'refreshSourceControl', payload: {} });
    postToHost({ type: 'refreshAccounts', payload: {} });
  };

  // Kettu 键盘快捷键（待评审视角）：J/K/↑/↓ 切换行、L 稍后处理、E 打开来源、Esc 清空批量选择
  useEffect(() => {
    if (overviewUi.tab !== 'open') return;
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

      const listIds = openRows.map((r) => r.id);
      const currentId = selectedOpenRow?.id;

      if (event.key === 'j' || event.key === 'ArrowDown') {
        if (listIds.length === 0) return;
        event.preventDefault();
        const curIdx = currentId ? listIds.indexOf(currentId) : -1;
        const nextId = listIds[Math.min(listIds.length - 1, curIdx + 1)];
        if (nextId) setOverviewSelectedId('open', nextId);
      } else if (event.key === 'k' || event.key === 'ArrowUp') {
        if (listIds.length === 0) return;
        event.preventDefault();
        const curIdx = currentId ? listIds.indexOf(currentId) : listIds.length;
        const prevId = listIds[Math.max(0, curIdx - 1)];
        if (prevId) setOverviewSelectedId('open', prevId);
      } else if ((event.key === 'l' || event.key === 'L') && selectedOpenRow) {
        event.preventDefault();
        handleLater(selectedOpenRow.id);
      } else if ((event.key === 'e' || event.key === 'E') && selectedOpenRow) {
        event.preventDefault();
        openRowOrigin(selectedOpenRow);
      } else if (event.key === 'Escape' && batchSelectedIds.length > 0) {
        event.preventDefault();
        setBatchSelectedIds([]);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [overviewUi.tab, openRows, selectedOpenRow, batchSelectedIds.length]);

  const toggleBatchItem = (id: string) => {
    setBatchSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  // 查找当前选中项关联的定时规则/待办，驱动中栏完整 Markdown 与右栏任务上下文
  const activeContextData = useMemo<OverviewContextData>(() => {
    const ruleId = selectedOpenRow?.kind === 'unread' ? selectedOpenRow.item.ruleId : undefined;
    const runId = selectedOpenRow?.kind === 'unread' ? selectedOpenRow.item.runId : undefined;
    const sessionId = selectedOpenRow?.item.sessionId;
    const projectName = selectedOpenRow?.kind === 'waiting' ? selectedOpenRow.item.projectName : undefined;

    const matchedRule = ruleId ? schedules.find((r) => r.id === ruleId) : undefined;
    const matchedRun = matchedRule && runId ? matchedRule.runs.find((r) => r.id === runId) : matchedRule?.runs[0];
    const matchedTodos = overview.todos.filter((td) => (sessionId ? td.sessionId === sessionId : false));
    const isBlockingSelected = selectedOpenRow?.kind === 'waiting';
    const isRunningRelated = overview.running.some(
      (r) => (ruleId && r.ruleId === ruleId) || (sessionId && r.sessionId === sessionId),
    );
    const relatedDecided = overviewUi.doneItems
      .filter((d) => (sessionId && d.sessionId === sessionId) || (projectName && d.projectName === projectName))
      .slice(0, 3);

    return {
      matchedRule,
      matchedRun,
      matchedTodos,
      isBlockingSelected,
      isRunningRelated,
      relatedDecided,
      projectName,
    };
  }, [selectedOpenRow, schedules, overview.todos, overview.running, overviewUi.doneItems]);

  const showBackToList = overviewUi.tab === 'open' && isNarrow && narrowPane === 'detail';

  const listColumn = (
    <OverviewListColumn
      isNarrow={isNarrow}
      filter={queueFilter}
      onFilterChange={setQueueFilter}
      totalOpenCount={totalOpenCount}
      sortedWaiting={filteredWaiting}
      sortedUnread={filteredUnread}
      safeApprovals={safeApprovals}
      running={overview.running}
      upcoming={overview.upcoming}
      selectedOpenRow={selectedOpenRow}
      batchSelectedIds={batchSelectedIds}
      remoteReadOnly={remoteReadOnly}
      locale={locale}
      runningPopoverOpen={runningPopoverOpen}
      onRunningPopoverOpenChange={setRunningPopoverOpen}
      backendNameOf={backendNameOf}
      onSelectOpenRow={(id) => {
        setBatchSelectedIds([]);
        setOverviewSelectedId('open', id);
        if (isNarrow) setNarrowPane('detail');
      }}
      onToggleBatchAllSafe={() =>
        setBatchSelectedIds((prev) =>
          prev.length === safeApprovals.length ? [] : safeApprovals.map((item) => item.id),
        )
      }
      onToggleBatchItem={toggleBatchItem}
    />
  );

  const detailColumn = (
    <OverviewDetailColumn
      tab="open"
      runningCount={overview.running.length}
      safeApprovals={safeApprovals}
      batchSelectedIds={batchSelectedIds}
      selectedOpenRow={selectedOpenRow}
      selectedDoneEntry={selectedDoneEntry}
      activeContextData={activeContextData}
      backendNameOf={backendNameOf}
      onGoToPanorama={() => setOverviewTab('panorama')}
      onOpenRunningPopover={() => setRunningPopoverOpen(true)}
      onToggleBatchItem={toggleBatchItem}
      onClearBatch={() => setBatchSelectedIds([])}
      onBatchRespond={handleBatchRespond}
      onOpenRowOrigin={openRowOrigin}
      onLater={handleLater}
      onArchiveUnread={handleArchiveUnread}
    />
  );

  return (
    <div
      ref={rootRef}
      data-testid="workbench-overview"
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-canvas"
    >
      {/* 1. 统一 44px 三段式顶栏 */}
      <OverviewTopBar
        tab={overviewUi.tab}
        openCount={totalOpenCount}
        blockingCount={sortedWaiting.length}
        unreadCount={sortedUnread.length}
        runningCount={overview.running.length}
        doneCount={overviewUi.doneItems.length}
        isNarrow={isNarrow}
        showBackToList={showBackToList}
        showTaskPanel={showTaskPanel}
        remoteReadOnly={remoteReadOnly}
        onSelectTab={(next) => {
          setOverviewTab(next);
          setNarrowPane('list');
        }}
        onBackToList={() => setNarrowPane('list')}
        onToggleTaskPanel={() => setTaskPanelManual((prev) => !(prev ?? isWide))}
        onMarkAllRead={handleMarkAllRead}
        onRefresh={handleRefresh}
      />

      {/* 2. 按需系统提醒条（健康时 0px） */}
      <OverviewAlertStrip
        accounts={accounts.items}
        mcpServers={mcpState.servers}
        mcpStatuses={mcpState.statuses}
      />

      {/* 3. 三视角主体 */}
      {overviewUi.tab === 'panorama' ? (
        <OverviewPanoramaView
          locale={locale}
          waitingCount={sortedWaiting.length}
          unreadCount={sortedUnread.length}
          running={overview.running}
          upcoming={overview.upcoming}
          unread={sortedUnread}
          doneItems={overviewUi.doneItems}
          artifacts={artifacts}
          backends={backends.items}
          accounts={accounts.items}
          sourceControl={sourceControl}
          remoteReadOnly={remoteReadOnly}
          onGoToReview={() => setOverviewTab('open')}
        />
      ) : overviewUi.tab === 'done' ? (
        <OverviewResolvedView items={overviewUi.doneItems} locale={locale} />
      ) : isNarrow ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {narrowPane === 'list' ? listColumn : detailColumn}
        </div>
      ) : (
        <div
          className={cn(
            'grid min-h-0 flex-1 overflow-hidden',
            showTaskPanel
              ? 'grid-cols-[288px_minmax(0,1fr)_300px]'
              : 'grid-cols-[288px_minmax(0,1fr)]',
          )}
        >
          {listColumn}
          {detailColumn}
          {showTaskPanel ? (
            <OverviewTaskPanel
              tab={overviewUi.tab}
              locale={locale}
              selectedOpenRow={selectedOpenRow}
              selectedDoneEntry={selectedDoneEntry}
              activeContextData={activeContextData}
              allTodos={overview.todos}
              onClose={() => setTaskPanelManual(false)}
            />
          ) : null}
        </div>
      )}
    </div>
  );
}
