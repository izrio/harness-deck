/**
 * 统一多实例标签栏（会话页签 + 工作台模块页签同栏展示）。
 * 支持跨类型拖动排序、横向滚轮/触控板滑动、溢出左右滚动按钮与边缘渐变、
 * 键盘切换与右键菜单（关闭当前 / 左侧 / 右侧 / 其他 / 全部）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TabView } from '@harness-deck/shared';
import {
  activateSessionTab,
  activateWorkbenchTab,
  closeWorkbenchTab,
  closeWorkbenchTabs,
  mergeTabOrder,
  moveUnifiedTab,
  setActiveModule,
  setSplitLayout,
  useView,
  type WorkbenchTabItem,
  type WorkbenchTabModule,
} from '../store.ts';
import { postToHost } from '../vscode.ts';
import { cn } from '../lib/utils.ts';
import { BackendLogo } from './BackendLogo.tsx';
import { WorkbenchModuleIcon } from './workbench/moduleIcon.tsx';
import { ChevronLeftIcon, ChevronRightIcon, CloseIcon, ColumnsIcon, GitBranchIcon, PlusIcon } from './icons.tsx';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from './ui/context-menu.tsx';
import { useT, type MessageKey } from '../i18n.ts';

type CloseScope = 'others' | 'left' | 'right' | 'all';

type UnifiedTabEntry =
  | { readonly kind: 'session'; readonly key: string; readonly tab: TabView }
  | { readonly kind: 'workbench'; readonly key: string; readonly tab: WorkbenchTabItem };

const DRAG_EDGE_PX = 28;
const DRAG_SCROLL_STEP_PX = 14;

/** 光标在标签中心线左侧表示插到它前面，右侧表示插到它后面。 */
function dropIndexAt(clientX: number, strip: HTMLElement | null): number {
  const elements = strip?.querySelectorAll<HTMLElement>('[role="tab"]');
  if (!elements) return 0;
  for (let i = 0; i < elements.length; i++) {
    const rect = elements[i]!.getBoundingClientRect();
    if (clientX < rect.left + rect.width / 2) return i;
  }
  return elements.length;
}

export function TabBar() {
  const tabs = useView((s) => s.tabs);
  const workbenchTabs = useView((s) => s.workbenchTabs);
  const activeWorkbenchTabId = useView((s) => s.activeWorkbenchTabId);
  const activeModule = useView((s) => s.activeModule);
  const tabOrder = useView((s) => s.tabOrder);
  const splitLayout = useView((s) => s.splitLayout);
  const backends = useView((s) => s.backends);
  const clientSurface = useView((s) => s.clientSurface);
  const clientScope = useView((s) => s.clientScope);
  const remoteReadOnly = clientSurface === 'mobile-web' && clientScope === 'read-only';
  const strip = useRef<HTMLDivElement>(null);
  /** 正在拖动的标签 key 与当前落点（0..unifiedTabs.length）。 */
  const [drag, setDrag] = useState<{ key: string; at: number } | null>(null);
  const [scrollState, setScrollState] = useState<{ left: boolean; right: boolean }>({ left: false, right: false });
  const t = useT();

  const unifiedTabs = useMemo<readonly UnifiedTabEntry[]>(() => {
    const sessionByKey = new Map<string, TabView>(tabs.items.map((item) => [item.key, item]));
    const wbById = new Map<string, WorkbenchTabItem>(workbenchTabs.map((item) => [item.id, item]));
    const orderedKeys = mergeTabOrder(
      tabs.items.map((item) => item.key),
      workbenchTabs.map((item) => item.id),
      tabOrder,
    );
    const out: UnifiedTabEntry[] = [];
    for (const key of orderedKeys) {
      const sTab = sessionByKey.get(key);
      if (sTab) {
        out.push({ kind: 'session', key: sTab.key, tab: sTab });
        continue;
      }
      const wTab = wbById.get(key);
      if (wTab) {
        out.push({ kind: 'workbench', key: wTab.id, tab: wTab });
      }
    }
    return out;
  }, [tabs.items, workbenchTabs, tabOrder]);

  const { moduleCounts, moduleOrdinals } = useMemo(() => {
    const counts = new Map<WorkbenchTabModule, number>();
    const ordinals = new Map<string, number>();
    for (const entry of unifiedTabs) {
      if (entry.kind !== 'workbench') continue;
      const next = (counts.get(entry.tab.module) ?? 0) + 1;
      counts.set(entry.tab.module, next);
      ordinals.set(entry.tab.id, next);
    }
    return { moduleCounts: counts, moduleOrdinals: ordinals };
  }, [unifiedTabs]);

  const activeKey = activeModule === 'sessions' ? tabs.active : (activeWorkbenchTabId ?? '');

  const updateScrollState = useCallback(() => {
    const el = strip.current;
    if (!el) return;
    const hasOverflow = el.scrollWidth - el.clientWidth > 1;
    const left = hasOverflow && el.scrollLeft > 1;
    const right = hasOverflow && el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setScrollState((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);

  const scrollByDirection = useCallback(
    (direction: -1 | 1) => {
      const el = strip.current;
      if (!el) return;
      const step = Math.max(120, Math.round(el.clientWidth * 0.65));
      const delta = direction * step;
      if (typeof el.scrollBy === 'function') {
        el.scrollBy({ left: delta, behavior: 'smooth' });
      } else {
        el.scrollLeft += delta;
      }
      updateScrollState();
    },
    [updateScrollState],
  );

  // 监听原生非被动 wheel 事件：桌面鼠标垂直滚轮自动转为横向滚动，触控板双指横向滑动保持原生平滑体验
  useEffect(() => {
    const el = strip.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth + 1) return;
      if (Math.abs(event.deltaY) > Math.abs(event.deltaX) && event.deltaY !== 0) {
        event.preventDefault();
        const factor = event.deltaMode === 1 ? 28 : event.deltaMode === 2 ? Math.max(120, el.clientWidth * 0.8) : 1;
        el.scrollLeft += event.deltaY * factor;
        updateScrollState();
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(updateScrollState);
      observer.observe(el);
    }
    updateScrollState();
    return () => {
      el.removeEventListener('wheel', onWheel);
      observer?.disconnect();
    };
  }, [unifiedTabs.length, updateScrollState]);

  useEffect(() => {
    strip.current?.querySelector<HTMLElement>('.tab--active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    updateScrollState();
  }, [activeKey, unifiedTabs, updateScrollState]);

  if (unifiedTabs.length === 0) return null;

  const distinctProjects = new Set(
    tabs.items
      .map((item) => item.projectPath?.trim() || item.projectName?.trim())
      .filter((v): v is string => Boolean(v)),
  );
  const showProjectBadge = distinctProjects.size > 1;

  const activateEntry = (entry: UnifiedTabEntry) => {
    if (entry.kind === 'session') {
      activateSessionTab(entry.tab.key);
    } else {
      activateWorkbenchTab(entry.tab.id);
    }
  };

  const closeEntry = (entry: UnifiedTabEntry) => {
    if (entry.kind === 'session') {
      postToHost({ type: 'closeTab', payload: { key: entry.tab.key } });
    } else {
      closeWorkbenchTab(entry.tab.id);
    }
  };

  const closeMany = (anchorIndex: number, scope: CloseScope) => {
    const anchor = unifiedTabs[anchorIndex];
    if (!anchor) return;
    const targets = unifiedTabs.filter((_, idx) => {
      if (scope === 'left') return idx < anchorIndex;
      if (scope === 'right') return idx > anchorIndex;
      if (scope === 'others') return idx !== anchorIndex;
      return true;
    });
    const wbIds = targets.filter((e) => e.kind === 'workbench').map((e) => e.key);
    const sessionKeys = targets.filter((e) => e.kind === 'session').map((e) => e.key);

    if (wbIds.length > 0) {
      closeWorkbenchTabs(wbIds, scope === 'all' ? undefined : { activateKey: anchor.key });
    }
    if (sessionKeys.length > 0) {
      if (anchor.kind === 'session') {
        postToHost({ type: 'closeTabs', payload: { key: anchor.key, scope } });
      } else if (scope === 'all') {
        postToHost({ type: 'closeTabs', payload: { key: sessionKeys[0]!, scope: 'all' } });
      } else {
        for (const key of sessionKeys) {
          postToHost({ type: 'closeTab', payload: { key } });
        }
      }
    }
  };

  const endDrag = () => setDrag(null);
  const showScrollControls = scrollState.left || scrollState.right;

  return (
    <div className="flex shrink-0 items-center gap-1 border-b border-line/60 bg-canvas/80 px-2 py-0.5 max-md:px-1.5">
      {showScrollControls ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          data-testid="tabbar-scroll-left-btn"
          disabled={!scrollState.left}
          aria-label={t('tabs.scrollLeft')}
          title={t('tabs.scrollLeft')}
          className="shrink-0 text-ink-2 hover:bg-hover hover:text-ink"
          onClick={() => scrollByDirection(-1)}
        >
          <ChevronLeftIcon className="size-3.5" />
        </Button>
      ) : null}
      <div className="relative flex min-w-0 flex-1 items-center overflow-hidden">
        {scrollState.left ? (
          <span
            className="pointer-events-none absolute inset-y-0 left-0 z-10 w-5 bg-gradient-to-r from-canvas to-transparent"
            aria-hidden="true"
          />
        ) : null}
        <div
          className="tabs flex min-w-0 flex-1 touch-pan-x overscroll-x-contain items-center gap-1 overflow-x-auto overflow-y-hidden"
          role="tablist"
          aria-label={t('tabs.label')}
          ref={strip}
          data-testid="tabs"
          onScroll={updateScrollState}
          onDragOver={(event) => {
            if (!drag) return;
            event.preventDefault();
            if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
            const el = strip.current;
            if (el && el.scrollWidth > el.clientWidth + 1) {
              const rect = el.getBoundingClientRect();
              if (event.clientX - rect.left < DRAG_EDGE_PX) {
                el.scrollLeft -= DRAG_SCROLL_STEP_PX;
                updateScrollState();
              } else if (rect.right - event.clientX < DRAG_EDGE_PX) {
                el.scrollLeft += DRAG_SCROLL_STEP_PX;
                updateScrollState();
              }
            }
            setDrag({ ...drag, at: dropIndexAt(event.clientX, strip.current) });
          }}
          onDrop={(event) => {
            event.preventDefault();
            const key = drag?.key ?? '';
            const from = unifiedTabs.findIndex((item) => item.key === key);
            const at = drag?.at;
            endDrag();
            if (from < 0 || at === undefined || at < 0) return;
            // 落点是在原位置之后时，移除自身后目标下标要减一
            const toIndex = from < at ? at - 1 : at;
            if (toIndex !== from && toIndex < unifiedTabs.length) {
              moveUnifiedTab(key, toIndex);
            }
          }}
          onDragLeave={(event) => {
            if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
            if (drag) setDrag({ ...drag, at: -1 });
          }}
        >
          {unifiedTabs.map((entry, index) => {
            const active =
              entry.kind === 'session'
                ? activeModule === 'sessions' && entry.tab.key === tabs.active
                : activeModule !== 'sessions' && entry.tab.id === activeWorkbenchTabId;
            const dragging = drag?.key === entry.key;
            const showDropBefore = drag !== null && !dragging && drag.at === index;
            const showDropAfter = drag !== null && !dragging && drag.at === index + 1 && index === unifiedTabs.length - 1;

            if (entry.kind === 'workbench') {
              const wbTab = entry.tab;
              const baseLabel = t(`wb.nav.${wbTab.module}` as MessageKey);
              const isMulti = (moduleCounts.get(wbTab.module) ?? 0) > 1;
              const ordinal = moduleOrdinals.get(wbTab.id) ?? 1;
              const title = isMulti ? `${baseLabel} ${ordinal}` : baseLabel;
              return (
                <ContextMenu key={wbTab.id}>
                  <ContextMenuTrigger asChild>
                    <div
                      className={cn(
                        'tab group/tab relative flex h-7 min-w-[72px] max-w-[184px] flex-none items-center gap-1.5 rounded-control pr-1.5 pl-2.5 text-body-sm leading-4 select-none transition-[background-color,color,opacity] duration-100 max-md:min-h-7 max-md:min-w-[56px] max-md:max-w-[164px] max-md:gap-1 max-md:pr-1.5 max-md:pl-2',
                        active
                          ? 'tab--active cursor-default bg-surface font-medium text-ink shadow-hairline dark:bg-field'
                          : 'cursor-pointer text-ink-2 hover:bg-hover hover:text-ink',
                        dragging && 'opacity-40',
                      )}
                      role="tab"
                      aria-selected={active}
                      tabIndex={active ? 0 : -1}
                      draggable
                      data-tab-kind="workbench"
                      data-workbench-module={wbTab.module}
                      data-testid={`tabbar-module-tab-${wbTab.id}`}
                      title={title}
                      onClick={() => !active && activateWorkbenchTab(wbTab.id)}
                      onAuxClick={(event) => {
                        if (event.button === 1) closeEntry(entry);
                      }}
                      onDragStart={(event) => {
                        event.dataTransfer.effectAllowed = 'move';
                        event.dataTransfer.setData('text/plain', entry.key);
                        setDrag({ key: entry.key, at: index });
                      }}
                      onDragEnd={endDrag}
                      onKeyDown={(event) => {
                        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                          event.preventDefault();
                          const nextIndex = (index + (event.key === 'ArrowRight' ? 1 : unifiedTabs.length - 1)) % unifiedTabs.length;
                          const next = unifiedTabs[nextIndex];
                          if (next) {
                            activateEntry(next);
                            strip.current?.querySelectorAll<HTMLElement>('[role="tab"]')[nextIndex]?.focus();
                          }
                        } else if (event.key === 'Delete') {
                          closeEntry(entry);
                        }
                      }}
                    >
                      {showDropBefore ? (
                        <span className="pointer-events-none absolute inset-y-1 -left-[3px] w-0.5 rounded-full bg-brand" aria-hidden="true" />
                      ) : null}
                      {showDropAfter ? (
                        <span className="pointer-events-none absolute inset-y-1 -right-[3px] w-0.5 rounded-full bg-brand" aria-hidden="true" />
                      ) : null}
                      <span className={cn('inline-flex shrink-0 items-center', active ? 'text-ink' : 'text-ink-2')}>
                        <WorkbenchModuleIcon module={wbTab.module} className="size-3.5 shrink-0" />
                      </span>
                      <span className="tab__title min-w-0 flex-1 truncate leading-4">{title}</span>
                      <button
                        type="button"
                        className={cn(
                          'tab__close inline-flex size-4.5 shrink-0 items-center justify-center rounded-tight text-ink-3 transition-[opacity,background-color,color] duration-100 hover:bg-hover-2 hover:text-ink',
                          active
                            ? 'opacity-80 hover:opacity-100 [@media(hover:none)]:opacity-95'
                            : 'opacity-0 group-hover/tab:opacity-100 group-focus-visible/tab:opacity-100 max-md:hidden [@media(hover:none)]:opacity-60',
                        )}
                        tabIndex={-1}
                        draggable={false}
                        aria-label={t('tabs.close', title)}
                        title={t('tabs.closeTitle')}
                        onClick={(event) => {
                          event.stopPropagation();
                          closeEntry(entry);
                        }}
                      >
                        <CloseIcon className="size-3" />
                      </button>
                    </div>
                  </ContextMenuTrigger>
                  <ContextMenuContent className="min-w-44">
                    <ContextMenuItem onSelect={() => closeEntry(entry)}>{t('tabs.closeMenu')}</ContextMenuItem>
                    <ContextMenuSeparator />
                    <ContextMenuItem disabled={index === 0} onSelect={() => closeMany(index, 'left')}>
                      {t('tabs.closeLeft')}
                    </ContextMenuItem>
                    <ContextMenuItem disabled={index === unifiedTabs.length - 1} onSelect={() => closeMany(index, 'right')}>
                      {t('tabs.closeRight')}
                    </ContextMenuItem>
                    <ContextMenuItem disabled={unifiedTabs.length <= 1} onSelect={() => closeMany(index, 'others')}>
                      {t('tabs.closeOthers')}
                    </ContextMenuItem>
                    <ContextMenuSeparator />
                    <ContextMenuItem onSelect={() => closeMany(index, 'all')}>{t('tabs.closeAll')}</ContextMenuItem>
                  </ContextMenuContent>
                </ContextMenu>
              );
            }

            const tab = entry.tab;
            const backendId = tab.backendId ?? backends.active;
            const backendName = tab.backendName ?? backends.items.find((item) => item.id === backendId)?.name ?? backendId;
            const backend = backendId ? { id: backendId, name: backendName || backendId } : undefined;
            const tabTooltip = [backend?.name, tab.projectName, tab.title].filter(Boolean).join(' · ');
            return (
              <ContextMenu key={tab.key}>
                <ContextMenuTrigger asChild>
                  <div
                    className={cn(
                      'tab group/tab relative flex h-7 min-w-[72px] flex-none items-center gap-1.5 rounded-control pr-1.5 pl-2.5 text-body-sm leading-4 select-none transition-[background-color,color,opacity] duration-100 max-md:min-h-7 max-md:min-w-[56px] max-md:max-w-[164px] max-md:gap-1 max-md:pr-1.5 max-md:pl-2',
                      showProjectBadge ? 'max-w-[216px]' : 'max-w-[184px]',
                      active
                        ? 'tab--active cursor-default bg-surface font-medium text-ink shadow-hairline dark:bg-field'
                        : 'cursor-pointer text-ink-2 hover:bg-hover hover:text-ink',
                      dragging && 'opacity-40',
                    )}
                    role="tab"
                    aria-selected={active}
                    tabIndex={active ? 0 : -1}
                    draggable
                    data-tab-kind="session"
                    data-backend-id={backendId}
                    data-project-path={tab.projectPath}
                    title={tabTooltip}
                    onClick={() => !active && activateSessionTab(tab.key)}
                    onAuxClick={(event) => {
                      if (event.button === 1) closeEntry(entry);
                    }}
                    onDragStart={(event) => {
                      event.dataTransfer.effectAllowed = 'move';
                      event.dataTransfer.setData('text/plain', tab.key);
                      setDrag({ key: tab.key, at: index });
                    }}
                    onDragEnd={endDrag}
                    onKeyDown={(event) => {
                      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                        event.preventDefault();
                        const nextIndex = (index + (event.key === 'ArrowRight' ? 1 : unifiedTabs.length - 1)) % unifiedTabs.length;
                        const next = unifiedTabs[nextIndex];
                        if (next) {
                          activateEntry(next);
                          strip.current?.querySelectorAll<HTMLElement>('[role="tab"]')[nextIndex]?.focus();
                        }
                      } else if (event.key === 'Delete') {
                        closeEntry(entry);
                      }
                    }}
                  >
                    {showDropBefore ? (
                      <span className="pointer-events-none absolute inset-y-1 -left-[3px] w-0.5 rounded-full bg-brand" aria-hidden="true" />
                    ) : null}
                    {showDropAfter ? (
                      <span className="pointer-events-none absolute inset-y-1 -right-[3px] w-0.5 rounded-full bg-brand" aria-hidden="true" />
                    ) : null}
                    {tab.needsAttention ? (
                      <span className="dot dot--attention inline-block size-1.5 shrink-0 rounded-full bg-orange" aria-label={t('tabs.attention')} />
                    ) : tab.running ? (
                      <span className="dot dot--running inline-block size-1.5 shrink-0 rounded-full bg-brand" style={{ animation: 'pulse 1.4s ease-in-out infinite' }} aria-label={t('header.running')} />
                    ) : null}
                    {backend ? <BackendLogo backend={backend} size="sm" /> : null}
                    <span className="tab__title min-w-0 flex-1 truncate leading-4">{tab.title}</span>
                    {tab.worktreeBranch ? (
                      <span
                        className="hidden shrink-0 items-center gap-0.5 rounded bg-accent-tint px-1.5 py-0.5 font-mono text-micro leading-none text-accent-ink sm:inline-flex"
                        title={tab.worktreePath ?? tab.worktreeBranch}
                        data-testid="tab-worktree-badge"
                      >
                        <GitBranchIcon className="size-2.5 shrink-0" />
                        <span className="max-w-16 truncate">{tab.worktreeBranch}</span>
                      </span>
                    ) : showProjectBadge && tab.projectName ? (
                      <span
                        className="hidden shrink-0 items-center rounded bg-hover px-1.5 py-0.5 text-micro leading-none text-ink-3 sm:inline-flex"
                        title={tab.projectPath ?? tab.projectName}
                        data-testid="tab-project-badge"
                      >
                        <span className="max-w-16 truncate">{tab.projectName}</span>
                      </span>
                    ) : null}
                    <button
                      type="button"
                      className={cn(
                        'tab__close inline-flex size-4.5 shrink-0 items-center justify-center rounded-tight text-ink-3 transition-[opacity,background-color,color] duration-100 hover:bg-hover-2 hover:text-ink',
                        active
                          ? 'opacity-80 hover:opacity-100 [@media(hover:none)]:opacity-95'
                          : 'opacity-0 group-hover/tab:opacity-100 group-focus-visible/tab:opacity-100 max-md:hidden [@media(hover:none)]:opacity-60',
                      )}
                      tabIndex={-1}
                      draggable={false}
                      aria-label={t('tabs.close', tab.title)}
                      title={t('tabs.closeTitle')}
                      onClick={(event) => {
                        event.stopPropagation();
                        closeEntry(entry);
                      }}
                    >
                      <CloseIcon className="size-3" />
                    </button>
                  </div>
                </ContextMenuTrigger>
                <ContextMenuContent className="min-w-44">
                  <ContextMenuItem onSelect={() => closeEntry(entry)}>{t('tabs.closeMenu')}</ContextMenuItem>
                  <ContextMenuSeparator />
                  <ContextMenuItem disabled={index === 0} onSelect={() => closeMany(index, 'left')}>
                    {t('tabs.closeLeft')}
                  </ContextMenuItem>
                  <ContextMenuItem disabled={index === unifiedTabs.length - 1} onSelect={() => closeMany(index, 'right')}>
                    {t('tabs.closeRight')}
                  </ContextMenuItem>
                  <ContextMenuItem disabled={unifiedTabs.length <= 1} onSelect={() => closeMany(index, 'others')}>
                    {t('tabs.closeOthers')}
                  </ContextMenuItem>
                  <ContextMenuSeparator />
                  <ContextMenuItem onSelect={() => closeMany(index, 'all')}>{t('tabs.closeAll')}</ContextMenuItem>
                </ContextMenuContent>
              </ContextMenu>
            );
          })}
        </div>
        {scrollState.right ? (
          <span
            className="pointer-events-none absolute inset-y-0 right-0 z-10 w-5 bg-gradient-to-l from-canvas to-transparent"
            aria-hidden="true"
          />
        ) : null}
      </div>
      {showScrollControls ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          data-testid="tabbar-scroll-right-btn"
          disabled={!scrollState.right}
          aria-label={t('tabs.scrollRight')}
          title={t('tabs.scrollRight')}
          className="shrink-0 text-ink-2 hover:bg-hover hover:text-ink"
          onClick={() => scrollByDirection(1)}
        >
          <ChevronRightIcon className="size-3.5" />
        </Button>
      ) : null}
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        data-testid="tabbar-new-session-btn"
        disabled={remoteReadOnly}
        aria-label={t('header.new')}
        title={t('header.newTab')}
        className="shrink-0 text-ink-2 hover:bg-hover hover:text-ink"
        onClick={() => {
          setActiveModule('sessions');
          postToHost({ type: 'newSession', payload: {} });
        }}
      >
        <PlusIcon className="size-3.5" />
      </Button>
      {clientSurface !== 'mobile-web' && activeModule === 'sessions' ? (
        <Popover>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              data-testid="tabbar-split-layout-btn"
              aria-label={t('split.layoutLabel')}
              title={t('split.layoutLabel')}
              className={cn(
                'hidden shrink-0 text-ink-2 hover:bg-hover hover:text-ink md:inline-flex',
                splitLayout !== 'single' && 'bg-accent-tint/70 text-accent-ink',
              )}
            >
              <ColumnsIcon className="size-3.5" />
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" sideOffset={6} className="w-60 p-2">
            <div className="mb-1.5 px-1 text-micro font-medium tracking-wider uppercase text-ink-4">
              {t('split.layoutLabel')}
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              {(
                [
                  ['single', t('split.layout.single')],
                  ['cols-2', t('split.layout.cols2')],
                  ['rows-2', t('split.layout.rows2')],
                  ['grid-3', t('split.layout.grid3')],
                  ['grid-4', t('split.layout.grid4')],
                ] as const
              ).map(([kind, label]) => {
                const selected = splitLayout === kind;
                return (
                  <button
                    key={kind}
                    type="button"
                    data-testid={`split-layout-opt-${kind}`}
                    aria-pressed={selected}
                    className={cn(
                      'group/layout flex flex-col items-start gap-1.5 rounded-lg border px-2 py-2 text-left transition-colors duration-100',
                      kind === 'single' && 'col-span-2 flex-row items-center gap-2.5 py-1.5',
                      selected
                        ? 'border-line-strong bg-field/85 font-medium text-ink'
                        : 'border-line/50 bg-field/30 text-ink-2 hover:border-line hover:bg-hover hover:text-ink',
                    )}
                    onClick={() => setSplitLayout(kind)}
                  >
                    <SplitLayoutPreview kind={kind} active={selected} />
                    <span className="truncate text-caption leading-4">{label}</span>
                  </button>
                );
              })}
            </div>
          </PopoverContent>
        </Popover>
      ) : null}
    </div>
  );
}

/** 极简几何线框图，直观展示分屏布局结构。 */
function SplitLayoutPreview({
  kind,
  active,
}: {
  readonly kind: 'single' | 'cols-2' | 'rows-2' | 'grid-3' | 'grid-4';
  readonly active: boolean;
}) {
  const cell = cn(
    'rounded-[2px] transition-colors',
    active ? 'bg-ink/75' : 'bg-ink-3/35 group-hover/layout:bg-ink-3/60',
  );
  const secondaryCell = cn(
    'rounded-[2px] transition-colors',
    active ? 'bg-ink/35' : 'bg-ink-3/20 group-hover/layout:bg-ink-3/40',
  );
  return (
    <span
      aria-hidden="true"
      className={cn(
        'grid h-5 w-7 shrink-0 gap-[2px] rounded-tight border p-[2px]',
        active ? 'border-line-strong bg-surface/80' : 'border-line/70 bg-inset/60',
        kind === 'single' && 'grid-cols-1 grid-rows-1',
        kind === 'cols-2' && 'grid-cols-2 grid-rows-1',
        kind === 'rows-2' && 'grid-cols-1 grid-rows-2',
        (kind === 'grid-3' || kind === 'grid-4') && 'grid-cols-2 grid-rows-2',
      )}
    >
      {kind === 'single' ? <span className={cell} /> : null}
      {kind === 'cols-2' || kind === 'rows-2' ? (
        <>
          <span className={cell} />
          <span className={secondaryCell} />
        </>
      ) : null}
      {kind === 'grid-3' ? (
        <>
          <span className={cn(cell, 'row-span-2')} />
          <span className={secondaryCell} />
          <span className={secondaryCell} />
        </>
      ) : null}
      {kind === 'grid-4' ? (
        <>
          <span className={cell} />
          <span className={secondaryCell} />
          <span className={secondaryCell} />
          <span className={secondaryCell} />
        </>
      ) : null}
    </span>
  );
}
