/**
 * 工作台右侧面板（WorkbenchRightPanel）：
 *
 * 采用按需打开的多标签页模式（首次展开为空白启动页，用户按需打开或由智能体触发）：
 * - 终端：内置 PTY 交互终端（分屏、搜索、重命名、dev-server 快捷打开、发给智能体）
 * - 浏览器：内置网页预览、元素标注与 DevTools
 * - 文件：工作区目录树、文件内容检索、实时监听刷新、远端存储与多标签查看
 * - Git：分支、未提交改动、内置 Diff 审阅、提交、推送与创建 PR
 * - 宽屏桌面（>=768px）：停靠在主内容区右侧；窄屏 / 移动端（<768px）：通过 shadcn/ui Sheet 右侧抽屉展开
 */
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useIsMobile } from '../../hooks/use-mobile.ts';
import { usePanelPresence } from '../../hooks/usePanelPresence.ts';
import { useT } from '../../i18n.ts';
import { cn } from '../../lib/utils.ts';
import {
  addRightPanelTab,
  closeRightPanelTab,
  selectRightPanelTabId,
  setRightPanelOpen,
  setRightPanelWidth,
  useView,
  type RightPanelTab,
} from '../../store.ts';
import {
  CloseIcon,
  ExpandPanelIcon,
  FilesIcon,
  FolderIcon,
  GitBranchIcon,
  GlobeIcon,
  PanelRightIcon,
  PlusIcon,
  TerminalIcon,
  WorkflowIcon,
  type IconProps,
} from '../icons.tsx';
import { matchParentSubSessions } from '../SubSessionBoard.tsx';

const LazyChangesView = lazy(() => import('./ChangesView.tsx').then((m) => ({ default: m.ChangesView })));
const LazyFilesView = lazy(() => import('./FilesView.tsx').then((m) => ({ default: m.FilesView })));
const LazyTerminalView = lazy(() => import('./TerminalView.tsx'));
const LazyBrowserView = lazy(() => import('./BrowserView.tsx'));
const LazyAgentCanvasView = lazy(() => import('./AgentCanvasView.tsx'));

const MIN_RIGHT_PANEL_WIDTH = 280;
const DEFAULT_RIGHT_PANEL_WIDTH = 360;
const DEFAULT_BROWSER_PANEL_WIDTH = 520;
const DEFAULT_FILES_VIEWER_PANEL_WIDTH = 560;
const DEFAULT_CANVAS_PANEL_WIDTH = 580;

function clampRightPanelWidth(raw: number): number {
  const viewportMax =
    typeof window !== 'undefined' && window.innerWidth > 0
      ? Math.max(480, Math.floor(window.innerWidth * 0.72))
      : 1_200;
  return Math.max(MIN_RIGHT_PANEL_WIDTH, Math.min(viewportMax, Math.round(raw)));
}

interface RightPanelTabDescriptor {
  readonly id: RightPanelTab;
  readonly label: string;
  readonly shortcut: string;
  readonly group: 'runtime' | 'workspace';
  readonly tabIcon: (props: IconProps) => ReactNode;
  readonly launcherIcon: (props: IconProps) => ReactNode;
  readonly badge?: ReactNode;
}

function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return target.isContentEditable || Boolean(target.closest('[contenteditable="true"]'));
}

export function WorkbenchRightPanel() {
  const t = useT();
  const isMobile = useIsMobile();
  const open = useView((s) => s.rightPanelOpen);
  const panelPresence = usePanelPresence(open);
  const openTabItems = useView((s) => s.rightPanelTabItems);
  const activeTabIdStored = useView((s) => s.rightPanelActiveTabId);
  const storedWidth = useView((s) => s.rightPanelWidth);
  const sourceControl = useView((s) => s.workbench.sourceControl);
  const dirtyFiles = useView((s) => s.workspace.dirtyFiles);
  const terminalSessions = useView((s) => s.terminal.sessions);
  const browser = useView((s) => s.browser);
  const browsersByTab = useView((s) => s.browsersByTab);
  const openFileTabsCount = useView((s) => s.openFileTabs.length);
  const allSubSessions = useView((s) => s.subSessions.items);
  const activeBackendId = useView((s) => s.backends.active);
  const activeSessionId = useView((s) => s.session.id);
  const activeTabKey = useView((s) => s.tabs.active);

  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const draggingRef = useRef(false);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const restoreWidthRef = useRef<number | undefined>(undefined);

  useEffect(() => () => dragCleanupRef.current?.(), []);

  const activeTabItem = openTabItems.length > 0
    ? (openTabItems.find((item) => item.id === activeTabIdStored) ?? openTabItems[0])
    : undefined;
  const activeTabId = activeTabItem?.id;
  const activeTabKind = activeTabItem?.kind;

  // 统计每种类型打开的标签数，同类打开多个时展示序号便于区分
  const tabKindCounts = useMemo(() => {
    const counts = new Map<RightPanelTab, number>();
    for (const item of openTabItems) {
      counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1);
    }
    return counts;
  }, [openTabItems]);

  const tabOrdinalById = useMemo(() => {
    const seen = new Map<RightPanelTab, number>();
    const map = new Map<string, number>();
    for (const item of openTabItems) {
      const next = (seen.get(item.kind) ?? 0) + 1;
      seen.set(item.kind, next);
      map.set(item.id, next);
    }
    return map;
  }, [openTabItems]);

  const defaultWidth =
    activeTabKind === 'canvas'
      ? DEFAULT_CANVAS_PANEL_WIDTH
      : activeTabKind === 'browser'
        ? DEFAULT_BROWSER_PANEL_WIDTH
        : activeTabKind === 'files' && openFileTabsCount > 0
          ? DEFAULT_FILES_VIEWER_PANEL_WIDTH
          : DEFAULT_RIGHT_PANEL_WIDTH;
  const effectiveWidth = clampRightPanelWidth(dragWidth ?? storedWidth ?? defaultWidth);
  const isResizing = dragWidth !== null;
  const expandedTargetWidth = clampRightPanelWidth(
    typeof window !== 'undefined' && window.innerWidth > 0 ? Math.floor(window.innerWidth * 0.65) : 760,
  );
  const isExpandedWidth = storedWidth !== undefined && storedWidth >= expandedTargetWidth - 24;

  const toggleExpandWidth = () => {
    if (isExpandedWidth) {
      setRightPanelWidth(restoreWidthRef.current);
      restoreWidthRef.current = undefined;
      return;
    }
    restoreWidthRef.current = storedWidth;
    setRightPanelWidth(expandedTargetWidth);
  };

  const startResize = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (isMobile || event.button !== 0) return;
    event.preventDefault();
    dragCleanupRef.current?.();
    const startX = event.clientX;
    const startW = effectiveWidth;
    draggingRef.current = true;
    setDragWidth(startW);
    const prevUserSelect = document.body.style.userSelect;
    document.body.style.userSelect = 'none';

    const onMove = (moveEvent: MouseEvent) => {
      if (!draggingRef.current) return;
      const nextW = clampRightPanelWidth(startW + (startX - moveEvent.clientX));
      setDragWidth(nextW);
    };
    const cleanup = () => {
      draggingRef.current = false;
      document.body.style.userSelect = prevUserSelect;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onEnd);
      if (dragCleanupRef.current === cleanup) {
        dragCleanupRef.current = null;
      }
    };
    const onEnd = (endEvent: MouseEvent) => {
      if (!draggingRef.current) return;
      cleanup();
      const finalW = clampRightPanelWidth(startW + (startX - endEvent.clientX));
      setDragWidth(null);
      setRightPanelWidth(finalW);
    };

    dragCleanupRef.current = cleanup;
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onEnd);
  };

  const changesCount = sourceControl?.available ? sourceControl.files.length : dirtyFiles;
  const runningTerminals = terminalSessions.filter((s) => s.running).length;
  const browserRunning = browser.status === 'running';
  const sessionSubSessions = useMemo(
    () =>
      matchParentSubSessions(allSubSessions, {
        backendId: activeBackendId,
        sessionId: activeSessionId,
        tabKey: activeTabKey,
      }),
    [allSubSessions, activeBackendId, activeSessionId, activeTabKey],
  );
  const activeCanvasRuns = sessionSubSessions.filter((s) => s.status === 'running' || s.status === 'queued').length;

  const tabCatalog = useMemo<readonly RightPanelTabDescriptor[]>(
    () => [
      {
        id: 'terminal',
        label: t('wb.rightPanel.terminal'),
        shortcut: 'T',
        group: 'runtime',
        tabIcon: TerminalIcon,
        launcherIcon: TerminalIcon,
        badge:
          runningTerminals > 0 ? (
            <span className="inline-flex h-4 items-center rounded-full bg-green-tint px-1.5 text-micro leading-none font-medium text-green tabular-nums">
              {runningTerminals}
            </span>
          ) : undefined,
      },
      {
        id: 'browser',
        label: t('wb.rightPanel.browser'),
        shortcut: 'P',
        group: 'runtime',
        tabIcon: GlobeIcon,
        launcherIcon: GlobeIcon,
        badge: browserRunning ? <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-green" /> : undefined,
      },
      {
        id: 'files',
        label: t('wb.rightPanel.files'),
        shortcut: 'F',
        group: 'workspace',
        tabIcon: FilesIcon,
        launcherIcon: FolderIcon,
      },
      {
        id: 'git',
        label: t('wb.rightPanel.git'),
        shortcut: 'G',
        group: 'workspace',
        tabIcon: GitBranchIcon,
        launcherIcon: GitBranchIcon,
        badge:
          changesCount > 0 ? (
            <span className="inline-flex h-4 items-center rounded-full bg-field px-1.5 text-micro leading-none font-medium text-ink-2 tabular-nums">
              {changesCount}
            </span>
          ) : undefined,
      },
      {
        id: 'canvas',
        label: t('wb.rightPanel.canvas'),
        shortcut: 'C',
        group: 'workspace',
        tabIcon: WorkflowIcon,
        launcherIcon: WorkflowIcon,
        badge:
          activeCanvasRuns > 0 ? (
            <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-brand" />
          ) : undefined,
      },
    ],
    [t, runningTerminals, browserRunning, changesCount, activeCanvasRuns],
  );

  const tabById = useMemo(
    () => new Map<RightPanelTab, RightPanelTabDescriptor>(tabCatalog.map((item) => [item.id, item])),
    [tabCatalog],
  );
  const runtimeCatalog = useMemo(() => tabCatalog.filter((item) => item.group === 'runtime'), [tabCatalog]);
  const workspaceCatalog = useMemo(() => tabCatalog.filter((item) => item.group === 'workspace'), [tabCatalog]);

  // 空白启动页单键快捷打开（T 终端 / P 浏览器 / F 文件 / G Git）
  useEffect(() => {
    if (!open || openTabItems.length > 0) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditableEventTarget(event.target)) return;
      const key = event.key.toUpperCase();
      const matched = tabCatalog.find((item) => item.shortcut === key);
      if (!matched) return;
      event.preventDefault();
      addRightPanelTab(matched.id);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, openTabItems.length, tabCatalog]);

  const handleOpenTabFromMenu = (id: RightPanelTab) => {
    setAddMenuOpen(false);
    addRightPanelTab(id);
  };

  const renderMenuItems = (items: readonly RightPanelTabDescriptor[], testIdPrefix: string) =>
    items.map((item) => {
      const ItemIcon = item.launcherIcon;
      return (
        <Button
          key={item.id}
          type="button"
          variant="ghost"
          size="sm"
          data-testid={`${testIdPrefix}-${item.id}`}
          className="w-full justify-between gap-2 rounded-xl px-2.5 font-normal text-ink hover:bg-hover"
          onClick={() => handleOpenTabFromMenu(item.id)}
        >
          <span className="flex min-w-0 items-center gap-2.5">
            <ItemIcon className="size-4 shrink-0 text-ink-2" />
            <span className="truncate">{item.label}</span>
            {item.badge}
          </span>
          <kbd className="inline-flex size-5 shrink-0 items-center justify-center rounded-md border border-line/70 bg-field/80 font-mono text-micro text-ink-3">
            {item.shortcut}
          </kbd>
        </Button>
      );
    });

  const addTabButton = (
    <Popover open={addMenuOpen} onOpenChange={setAddMenuOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          data-testid="right-panel-add-tab"
          aria-label={t('wb.rightPanel.addTab')}
          title={t('wb.rightPanel.addTab')}
          className="shrink-0 text-ink-2 hover:bg-hover hover:text-ink"
        >
          <PlusIcon className="size-3.5" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-56 p-1.5" data-testid="right-panel-add-menu">
        <div className="flex flex-col gap-0.5">
          {renderMenuItems(runtimeCatalog, 'right-panel-add-option')}
          <div className="my-1 border-t border-line/60" />
          {renderMenuItems(workspaceCatalog, 'right-panel-add-option')}
        </div>
      </PopoverContent>
    </Popover>
  );

  const rightHeaderActions = !isMobile ? (
    <div className="flex shrink-0 items-center gap-0.5">
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        data-testid="right-panel-expand"
        aria-label={isExpandedWidth ? t('wb.rightPanel.restoreWidth') : t('wb.rightPanel.expand')}
        title={isExpandedWidth ? t('wb.rightPanel.restoreWidth') : t('wb.rightPanel.expand')}
        className="shrink-0 text-ink-2 hover:bg-hover hover:text-ink"
        onClick={toggleExpandWidth}
      >
        <ExpandPanelIcon className="size-3.5" />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        data-testid="right-panel-close"
        aria-label={t('wb.rightPanel.close')}
        title={t('wb.rightPanel.close')}
        className="shrink-0 text-ink-2 hover:bg-hover hover:text-ink"
        onClick={() => setRightPanelOpen(false)}
      >
        <PanelRightIcon className="size-3.5" />
      </Button>
    </div>
  ) : null;

  const panelBody = activeTabId ? (
    <Tabs
      value={activeTabId}
      onValueChange={(v) => selectRightPanelTabId(v)}
      className="flex min-h-0 flex-1 flex-col gap-0 overflow-hidden"
    >
      <div className="flex h-ctl-default shrink-0 items-center justify-between gap-1 border-b border-sidebar-border px-2">
        <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-hidden">
          <TabsList
            variant="line"
            className="tabs h-ctl-default min-w-0 justify-start gap-0.5 overflow-x-auto overflow-y-hidden p-0"
          >
            {openTabItems.map((item) => {
              const meta = tabById.get(item.kind);
              if (!meta) return null;
              const TabIcon = meta.tabIcon;
              const multi = (tabKindCounts.get(item.kind) ?? 0) > 1;
              const ordinal = tabOrdinalById.get(item.id) ?? 1;
              const tabLabel = multi ? `${meta.label} ${ordinal}` : meta.label;
              const tabBrowser =
                item.kind === 'browser'
                  ? (browsersByTab[item.id] ?? (item.id === activeTabId ? browser : undefined))
                  : undefined;
              const tabBadge =
                item.kind === 'browser'
                  ? tabBrowser?.status === 'running'
                    ? <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-green" />
                    : undefined
                  : meta.badge;
              const tabTitle =
                item.kind === 'browser'
                  ? tabBrowser?.title || (tabBrowser?.url && tabBrowser.url !== 'about:blank' ? tabBrowser.url : tabLabel)
                  : tabLabel;
              return (
                <div key={item.id} className="group/tab relative inline-flex h-ctl-default flex-none items-center">
                  <TabsTrigger
                    value={item.id}
                    data-testid={`right-panel-tab-${item.id}`}
                    title={tabTitle}
                    className="h-ctl-default flex-none gap-1.5 rounded-none pl-2.5 pr-7 text-body-sm leading-4 after:bg-brand group-data-[orientation=horizontal]/tabs:after:bottom-0"
                    onClick={() => selectRightPanelTabId(item.id)}
                  >
                    <TabIcon className="size-3.5 shrink-0" />
                    <span>{tabLabel}</span>
                    {tabBadge}
                  </TabsTrigger>
                  <button
                    type="button"
                    data-testid={`right-panel-close-tab-${item.id}`}
                    aria-label={t('wb.rightPanel.closeTab', tabLabel)}
                    title={t('wb.rightPanel.closeTab', tabLabel)}
                    onClick={(e) => {
                      e.stopPropagation();
                      closeRightPanelTab(item.id);
                    }}
                    className={cn(
                      'absolute top-1/2 right-1 inline-flex size-4 -translate-y-1/2 items-center justify-center rounded-sm text-ink-3 transition-opacity hover:bg-hover hover:text-ink',
                      activeTabId === item.id
                        ? 'opacity-70 hover:opacity-100'
                        : 'opacity-0 group-hover/tab:opacity-100 group-focus-within/tab:opacity-100',
                    )}
                  >
                    <CloseIcon className="size-3" />
                  </button>
                </div>
              );
            })}
          </TabsList>
          {addTabButton}
        </div>
        {rightHeaderActions}
      </div>

      {openTabItems.map((item) => (
        <TabsContent
          key={item.id}
          value={item.id}
          className="mt-0 flex min-h-0 flex-1 flex-col overflow-hidden data-[state=inactive]:hidden"
        >
          {item.kind === 'files' ? (
            <Suspense fallback={<div className="p-4 text-body-sm text-ink-3">{t('thread.opening')}</div>}>
              <LazyFilesView />
            </Suspense>
          ) : null}
          {item.kind === 'git' ? (
            <Suspense fallback={<div className="p-4 text-body-sm text-ink-3">{t('thread.opening')}</div>}>
              <LazyChangesView compact />
            </Suspense>
          ) : null}
          {item.kind === 'terminal' && activeTabId === item.id ? (
            <Suspense fallback={<div className="p-4 text-body-sm text-ink-3">{t('thread.opening')}</div>}>
              <LazyTerminalView panelTabId={item.id} />
            </Suspense>
          ) : null}
          {item.kind === 'browser' && activeTabId === item.id ? (
            <Suspense fallback={<div className="p-4 text-body-sm text-ink-3">{t('thread.opening')}</div>}>
              <LazyBrowserView panelTabId={item.id} />
            </Suspense>
          ) : null}
          {item.kind === 'canvas' && activeTabId === item.id ? (
            <Suspense fallback={<div className="p-4 text-body-sm text-ink-3">{t('thread.opening')}</div>}>
              <LazyAgentCanvasView />
            </Suspense>
          ) : null}
        </TabsContent>
      ))}
    </Tabs>
  ) : (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex h-ctl-default shrink-0 items-center justify-between gap-1 border-b border-sidebar-border px-2">
        <div className="flex min-w-0 flex-1 items-center gap-0.5">{addTabButton}</div>
        {rightHeaderActions}
      </div>
      <div
        data-testid="right-panel-empty-launcher"
        className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-6 py-8"
      >
        <PanelRightIcon className="mb-3 size-6 text-ink-3/80" strokeWidth={1.6} />
        <div className="text-body font-medium text-ink">{t('wb.rightPanel.emptyTitle')}</div>
        <p className="mt-1.5 max-w-[260px] text-center text-body-sm leading-relaxed text-ink-3">
          {t('wb.rightPanel.emptyDesc')}
        </p>
        <div className="mt-5 w-full max-w-[272px] rounded-2xl border border-line/80 bg-surface p-1.5 shadow-card">
          <div className="flex flex-col gap-0.5">
            {renderMenuItems(runtimeCatalog, 'right-panel-launch')}
            <div className="my-1 border-t border-line/60" />
            {renderMenuItems(workspaceCatalog, 'right-panel-launch')}
          </div>
        </div>
      </div>
    </div>
  );

  if (isMobile) {
    return (
      <Sheet open={open} onOpenChange={(next) => setRightPanelOpen(next)}>
        <SheetContent
          side="right"
          className="flex w-[88vw] max-w-96 flex-col gap-0 bg-sidebar p-0"
          data-testid="workbench-right-panel"
        >
          <SheetHeader className="border-b border-sidebar-border px-3.5 py-2.5">
            <SheetTitle className="text-body">{t('wb.rightPanel.title')}</SheetTitle>
            <SheetDescription className="sr-only">{t('wb.rightPanel.title')}</SheetDescription>
          </SheetHeader>
          {panelBody}
        </SheetContent>
      </Sheet>
    );
  }

  if (!panelPresence.mounted) return null;

  return (
    <aside
      aria-label={t('wb.rightPanel.title')}
      data-testid="workbench-right-panel"
      data-state={panelPresence.shown ? 'expanded' : 'collapsed'}
      style={{ width: panelPresence.shown ? `${effectiveWidth}px` : '0px' }}
      className={cn(
        'relative flex h-full shrink-0 flex-col overflow-hidden border-l bg-sidebar',
        isResizing ? 'will-change-[width] transition-none' : 'transition-[width,border-color] duration-[260ms] ease-[var(--ease-drawer)]',
        panelPresence.shown ? 'border-sidebar-border' : 'border-transparent',
      )}
    >
      {/* 左侧拖拽调宽把手 */}
      {panelPresence.shown ? (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={t('wb.rightPanel.resize')}
          title={t('wb.rightPanel.resize')}
          data-testid="right-panel-resize-handle"
          onMouseDown={startResize}
          onDoubleClick={() => setRightPanelWidth(undefined)}
          className={cn(
            'group/resize absolute inset-y-0 left-0 z-20 w-2 cursor-col-resize touch-none',
          )}
        >
          <span
            aria-hidden="true"
            className={cn(
              'pointer-events-none absolute inset-y-0 left-0 w-[2px] transition-colors duration-150',
              isResizing ? 'bg-accent' : 'bg-transparent group-hover/resize:bg-accent/60',
            )}
          />
        </div>
      ) : null}

      {isResizing ? <div className="fixed inset-0 z-50 cursor-col-resize" aria-hidden="true" /> : null}

      <div
        style={{ width: `${effectiveWidth}px` }}
        className={cn(
          'flex h-full min-h-0 flex-col overflow-hidden',
          isResizing ? 'transition-none' : 'transition-[transform,opacity] duration-[260ms] ease-[var(--ease-drawer)]',
          panelPresence.shown ? 'translate-x-0 opacity-100' : 'translate-x-full opacity-0',
        )}
      >
        {panelBody}
      </div>
    </aside>
  );
}
