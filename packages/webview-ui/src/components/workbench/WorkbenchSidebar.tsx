/**
 * 工作台左侧栏（WorkbenchSidebar）：
 *
 * 顶部纵向呈现工作台核心模块导航（总览 / 产物 / 定时任务 / 智能体 / 会话），
 * 在「会话」下方参考 Kettu 风格按项目文件夹分组展示单行会话列表，左下角固定放置「设置」入口：
 * - 项目文件夹分组：展示文件夹图标与项目名、折叠时在行尾聚合展示组内最高优先级状态（橙点+九点 / 橙点 / 九点 / 蓝点）、
 *   悬停可一键在该项目内新建会话；每组默认展示前 5 条（活动/运行/待确认/未读永不折叠），超出可展开更多；
 * - 单行会话条目：左侧为智能体/底层品牌图标，中间为会话标题，右侧为 Kettu 三态语义状态指示器
 *   （运行中 = 九个橙点追逐动画、等你 = 橙点柔光环、做完了还没看 = 蓝点；空闲不占位）；
 * - 宽屏桌面（>=768px）：固定左侧栏，可由顶栏按钮折叠/展开；
 * - 窄屏 / 移动端（<768px）：通过 shadcn/ui Sheet 左侧抽屉承接完整导航、会话列表与设置入口。
 */
import { Fragment, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import type { GroupedSessionItem, ProjectSessionGroup, SubSessionView } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuButton,
  SidebarMenuItem,
} from '@/components/ui/sidebar';
import { useIsMobile } from '../../hooks/use-mobile.ts';
import { usePanelPresence } from '../../hooks/usePanelPresence.ts';
import { useT, type MessageKey } from '../../i18n.ts';
import { getDesktopPlatform, getDesktopWindowApi } from '../../lib/desktopShell.ts';
import { relativeTime } from '../../lib/time.ts';
import { cn } from '../../lib/utils.ts';
import {
  openWorkbenchTab,
  requestCreateSchedule,
  setActiveModule,
  setActivePluginPanel,
  setFocusedSubSessionId,
  toggleSettingsPage,
  useView,
} from '../../store.ts';
import { loadState, postToHost, saveState } from '../../vscode.ts';
import { BackendLogo } from '../BackendLogo.tsx';
import { HarnessDeckLogo } from '../HarnessDeckLogo.tsx';
import { WorkbenchModuleIcon } from './moduleIcon.tsx';
import { LoaderGrid } from '../beautifului/LoaderGrid.tsx';
import { CloudEnvironmentDialog } from '../CloudEnvironmentDialog.tsx';
import {
  CheckCircleIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClockIcon,
  CloseIcon,
  CloudIcon,
  ErrorIcon,
  FolderIcon,
  FolderOpenIcon,
  GitBranchIcon,
  PlusIcon,
  PuzzleIcon,
  SearchIcon,
  SettingsIcon,
  SlidersVerticalIcon,
  SquarePenIcon,
  TrashIcon,
} from '../icons.tsx';

export const SIDEBAR_MODULES = ['overview', 'artifacts', 'schedules', 'marketplace', 'agents', 'circle', 'sessions'] as const;
export type SidebarModule = (typeof SIDEBAR_MODULES)[number];

type SessionFilter = 'all' | 'running' | 'attention' | 'unread';
type SessionStatusKind = 'attention' | 'running' | 'unread';

/** 单个项目分组默认展示条数（参考 Kettu `SIDEBAR_ROWS_SHOWN`），超出后折叠为「展开更多」。 */
const PROJECT_ROWS_SHOWN = 5;

interface FallbackGroup extends ProjectSessionGroup {
  readonly isFallback?: boolean;
}

interface VisibleProjectGroup {
  readonly key: string;
  readonly group: FallbackGroup;
  readonly sessions: readonly GroupedSessionItem[];
  readonly activeBranch?: string;
}

function getSessionStatusKind(item: GroupedSessionItem): SessionStatusKind | undefined {
  if (item.needsAttention) return 'attention';
  if (item.running) return 'running';
  if (item.unread) return 'unread';
  return undefined;
}

/**
 * Kettu 风格单行会话状态指示器：
 * - 等待处理（attention）：橙点 + 柔光环
 * - 运行中（running）：九个橙色圆点顺时针追逐动画（LoaderGrid Chase）
 * - 做完了还没看（unread）：蓝点
 */
function SessionStatusMark({
  kind,
  label,
  testId,
  className,
}: {
  readonly kind: SessionStatusKind;
  readonly label: string;
  readonly testId?: string;
  readonly className?: string;
}) {
  return (
    <span
      role="img"
      data-testid={testId}
      data-status={kind}
      title={label}
      aria-label={label}
      className={cn('inline-flex size-4 shrink-0 items-center justify-center overflow-visible', className)}
    >
      {kind === 'attention' ? (
        <span className="session-status-dot-waiting" aria-hidden="true" />
      ) : kind === 'running' ? (
        <LoaderGrid variant="Chase" size="sm" dotClassName="bg-orange" />
      ) : (
        <span className="session-status-dot-unread" aria-hidden="true" />
      )}
    </span>
  );
}

/** 折叠项目文件夹时在行尾聚合展示组内最高优先级状态（橙点+九点 / 橙点 / 九点 / 蓝点）。 */
function CollapsedFolderStatusMark({
  sessions,
  projectName,
}: {
  readonly sessions: readonly GroupedSessionItem[];
  readonly projectName: string;
}) {
  const t = useT();
  const hasAttention = sessions.some((s) => Boolean(s.needsAttention));
  const hasRunning = sessions.some((s) => s.running);
  const hasUnread = sessions.some((s) => Boolean(s.unread));

  if (hasAttention && hasRunning) {
    const label = `${t('wb.sessions.statusWaiting')} · ${t('wb.sessions.statusRunning')}`;
    return (
      <span
        role="img"
        data-testid={`project-status-${projectName}`}
        data-status="attention-running"
        title={label}
        aria-label={label}
        className="inline-flex shrink-0 items-center gap-1.5"
      >
        <span className="session-status-dot-waiting" aria-hidden="true" />
        <span className="inline-flex size-4 items-center justify-center" aria-hidden="true">
          <LoaderGrid variant="Chase" size="sm" dotClassName="bg-orange" />
        </span>
      </span>
    );
  }
  if (hasAttention) {
    return (
      <SessionStatusMark
        kind="attention"
        label={t('wb.sessions.statusWaiting')}
        testId={`project-status-${projectName}`}
      />
    );
  }
  if (hasRunning) {
    return (
      <SessionStatusMark
        kind="running"
        label={t('wb.sessions.statusRunning')}
        testId={`project-status-${projectName}`}
      />
    );
  }
  if (hasUnread) {
    return (
      <SessionStatusMark
        kind="unread"
        label={t('wb.sessions.statusUnread')}
        testId={`project-status-${projectName}`}
      />
    );
  }
  return null;
}

export function WorkbenchSidebar({
  open = true,
  mobileOpen = false,
  desktopImmersive = false,
  onMobileOpenChange,
  onNewWorktree,
  onOpenCommandPalette,
}: {
  readonly open?: boolean;
  readonly mobileOpen?: boolean;
  readonly desktopImmersive?: boolean;
  readonly onMobileOpenChange?: (open: boolean) => void;
  readonly onNewWorktree?: () => void;
  readonly onOpenCommandPalette?: () => void;
}) {
  const t = useT();
  const isMobile = useIsMobile();
  const desktopPlatform = desktopImmersive ? getDesktopPlatform() : undefined;
  const isMacDesktop = desktopPlatform === 'darwin';
  const panelPresence = usePanelPresence(open);
  const clientSurface = useView((s) => s.clientSurface);
  const clientScope = useView((s) => s.clientScope);
  const isMobileRemote = clientSurface === 'mobile-web';
  const remoteReadOnly = isMobileRemote && clientScope === 'read-only';
  const canManageCloud = !remoteReadOnly;

  const activeModule = useView((s) => s.activeModule);
  const activePluginPanelId = useView((s) => s.activePluginPanelId);
  const locale = useView((s) => s.locale);
  const settingsOpen = useView((s) => s.settingsOpen);
  const session = useView((s) => s.session);
  const sessions = useView((s) => s.sessions);
  const backends = useView((s) => s.backends);
  const overview = useView((s) => s.workbench.overview);
  const schedules = useView((s) => s.workbench.schedules);
  const mcpState = useView((s) => s.extensions.mcp);
  const pluginsState = useView((s) => s.extensions.plugins);
  const circleState = useView((s) => s.circle);
  const circlePluginEnabled = Boolean(
    circleState?.pluginEnabled || pluginsState?.items.some((p) => p.id === 'halo.circle' && p.enabled),
  );
  const circleInboxBadge = circleState?.inbox.length ?? 0;
  const visibleModules = useMemo(
    () => SIDEBAR_MODULES.filter((mod) => mod !== 'circle' || circlePluginEnabled),
    [circlePluginEnabled],
  );
  const enabledPanelPlugins = useMemo(
    () =>
      (pluginsState?.items ?? []).filter(
        (p) => p.enabled && Boolean(p.panel) && p.id !== 'halo.circle' && p.permissions?.includes('sidebar'),
      ),
    [pluginsState?.items],
  );
  const sessionGroups = useView((s) => s.workbench.sessionGroups);
  const projectsState = useView((s) => s.projects);
  const sourceControl = useView((s) => s.workbench.sourceControl);
  const subSessions = useView((s) => s.subSessions.items);
  const focusedSubSessionId = useView((s) => s.focusedSubSessionId);

  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [sessionFilter, setSessionFilter] = useState<SessionFilter>('all');
  const [projectsExpanded, setProjectsExpanded] = useState<boolean>(() => loadState().projectsExpanded ?? false);
  const [collapsedProjects, setCollapsedProjects] = useState<Readonly<Record<string, boolean>>>(
    () => loadState().collapsedProjectPaths ?? {},
  );
  const [allRowsShown, setAllRowsShown] = useState<Readonly<Record<string, boolean>>>({});
  const [expandedSubSessions, setExpandedSubSessions] = useState<Readonly<Record<string, boolean>>>({});
  const [pendingDelete, setPendingDelete] = useState<GroupedSessionItem | undefined>(undefined);
  const [cloudDialogOpen, setCloudDialogOpen] = useState(false);
  const [addProjectOpen, setAddProjectOpen] = useState(false);
  const [addProjectPath, setAddProjectPath] = useState('');

  useEffect(() => {
    if (searchOpen) {
      requestAnimationFrame(() => searchInputRef.current?.focus());
    }
  }, [searchOpen]);

  // 参考 Kettu：总览徽标优先反映等待用户介入的阻塞数；定时任务行尾按失败 > 运行中 > 未读展示聚合状态。
  const overviewBadge = overview.waiting.length;
  const scheduleRunningCount = schedules.filter((r) => r.lastStatus === 'running').length;
  const scheduleHasFailedUnread = schedules.some((r) => r.runs.some((run) => run.unread && run.status === 'failed'));
  const scheduleHasUnread = schedules.some((r) => r.runs.some((run) => run.unread));

  const activeBackendId = backends.active;
  const activeBackendName = backends.items.find((b) => b.id === activeBackendId)?.name ?? activeBackendId;
  const currentSessionId = session.id;

  const effectiveGroups = useMemo<readonly FallbackGroup[]>(() => {
    if (sessionGroups.length > 0) return sessionGroups;
    if (sessions.length === 0) return [];
    return [
      {
        projectPath: '',
        projectName: t('wb.sessions.noProject'),
        isCurrent: true,
        isFallback: true,
        sessions: sessions.map((s) => ({
          id: s.id,
          title: s.title,
          projectPath: '',
          backendId: activeBackendId,
          backendName: activeBackendName,
          updatedAt: s.updatedAt,
          running: s.running,
          ...(s.needsAttention ? { needsAttention: true } : {}),
        })),
      },
    ];
  }, [sessionGroups, sessions, activeBackendId, activeBackendName, t]);

  const totalSessions = useMemo(
    () => effectiveGroups.reduce((sum, group) => sum + group.sessions.length, 0),
    [effectiveGroups],
  );
  const subSessionsByParent = useMemo(() => {
    const map = new Map<string, SubSessionView[]>();
    for (const item of subSessions) {
      if (!item.parentSessionId) continue;
      const key = `${item.parentBackendId}:${item.parentSessionId}`;
      const list = map.get(key);
      if (list) list.push(item);
      else map.set(key, [item]);
    }
    return map;
  }, [subSessions]);
  const q = query.trim().toLowerCase();
  const isFiltering = q.length > 0 || sessionFilter !== 'all';

  const visibleGroups = useMemo<readonly VisibleProjectGroup[]>(() => {
    const activeBranch = sourceControl?.available ? sourceControl.branch : undefined;
    const matchesFilter = (item: GroupedSessionItem) => {
      if (sessionFilter === 'running') return item.running;
      if (sessionFilter === 'attention') return Boolean(item.needsAttention);
      if (sessionFilter === 'unread') return Boolean(item.unread);
      return true;
    };

    const sortedGroups = [...effectiveGroups].sort((a, b) => {
      if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
      const aLatest = a.sessions.reduce((max, s) => Math.max(max, s.updatedAt), 0);
      const bLatest = b.sessions.reduce((max, s) => Math.max(max, s.updatedAt), 0);
      return bLatest - aLatest;
    });

    const result: VisibleProjectGroup[] = [];
    for (const group of sortedGroups) {
      const groupBranch = group.isCurrent ? activeBranch : undefined;
      const filteredSessions = [...group.sessions]
        .filter((item) => {
          if (!matchesFilter(item)) return false;
          if (!q) return true;
          const branch = item.branch ?? groupBranch;
          return (
            item.title.toLowerCase().includes(q) ||
            group.projectName.toLowerCase().includes(q) ||
            (branch?.toLowerCase().includes(q) ?? false) ||
            item.backendName.toLowerCase().includes(q) ||
            (item.agentName?.toLowerCase().includes(q) ?? false) ||
            (item.model?.toLowerCase().includes(q) ?? false)
          );
        })
        .sort((a, b) => b.updatedAt - a.updatedAt);

      if (isFiltering && filteredSessions.length === 0) continue;
      if (!isFiltering && filteredSessions.length === 0 && group.isFallback) continue;

      result.push({
        key: group.projectPath || `__project__:${group.projectName}`,
        group,
        sessions: filteredSessions,
        ...(groupBranch ? { activeBranch: groupBranch } : {}),
      });
    }
    return result;
  }, [effectiveGroups, sourceControl, q, sessionFilter, isFiltering]);

  const toggleProjectsSection = () => {
    setProjectsExpanded((prev) => {
      const next = !prev;
      saveState({ projectsExpanded: next });
      return next;
    });
  };

  const toggleProjectFolder = (groupKey: string) => {
    setCollapsedProjects((prev) => {
      const next = { ...prev, [groupKey]: !prev[groupKey] };
      saveState({ collapsedProjectPaths: next });
      return next;
    });
  };

  const toggleShowAllForGroup = (groupKey: string) => {
    setAllRowsShown((prev) => ({ ...prev, [groupKey]: !prev[groupKey] }));
  };

  const toggleSubSessions = (parentKey: string) => {
    setExpandedSubSessions((prev) => ({ ...prev, [parentKey]: !prev[parentKey] }));
  };

  const onNavKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const idx = visibleModules.indexOf(activeModule as SidebarModule);
    if (idx < 0) return;
    let nextIdx = -1;
    if (e.key === 'ArrowDown' || e.key === 'ArrowRight') nextIdx = (idx + 1) % visibleModules.length;
    else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') nextIdx = (idx - 1 + visibleModules.length) % visibleModules.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = visibleModules.length - 1;
    if (nextIdx < 0) return;
    e.preventDefault();
    const nextMod = visibleModules[nextIdx]!;
    setActiveModule(nextMod);
    tabRefs.current[nextIdx]?.focus();
  };

  const renderModuleIcon = (mod: SidebarModule) => (
    <WorkbenchModuleIcon module={mod} className="size-4 shrink-0" />
  );

  const filterLabelKey: Record<SessionFilter, MessageKey> = {
    all: 'wb.sessions.filterAll',
    running: 'wb.sessions.filterRunning',
    attention: 'wb.sessions.filterAttention',
    unread: 'wb.sessions.filterUnread',
  };

  const currentProjectItem = useMemo(() => {
    const curPath = projectsState.currentPath;
    const matched = projectsState.recent.find((p) => p.isCurrent || (curPath && p.path === curPath));
    if (matched) return matched;
    if (curPath) {
      const name = curPath.split(/[\\/]/u).filter(Boolean).pop() ?? curPath;
      return { path: curPath, name, isCurrent: true };
    }
    return undefined;
  }, [projectsState]);
  const desktopBranch = sourceControl?.available ? sourceControl.branch : undefined;

  const renderSidebarInner = (onPicked?: () => void) => (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      {/* 方案二独立桌面端：通顶沉浸式品牌栏 + 快捷项目切换胶囊 */}
      {desktopImmersive ? (
        <div className="flex shrink-0 flex-col gap-2 px-2.5 pt-1.5 pb-1">
          <div
            data-testid="desktop-sidebar-topbar"
            onDoubleClick={(event) => {
              const target = event.target as HTMLElement | null;
              if (target?.closest('button, a, input, [role="button"]')) return;
              getDesktopWindowApi()?.toggleMaximize();
            }}
            className={cn(
              'desktop-drag-region flex h-[34px] items-center justify-between gap-2 px-1',
              isMacDesktop && 'pl-[68px]',
            )}
          >
            <div className="flex min-w-0 items-center gap-2">
              {!isMacDesktop ? <HarnessDeckLogo className="size-4 shrink-0 rounded-sm" /> : null}
              <span className="truncate text-body font-semibold tracking-tight text-ink">Halo</span>
            </div>
            <div className="flex shrink-0 items-center gap-0.5">
              {onOpenCommandPalette ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  data-testid="desktop-sidebar-command-btn"
                  aria-label={t('cmdPalette.trigger')}
                  title={t('cmdPalette.trigger')}
                  className="text-ink-2 hover:bg-hover hover:text-ink"
                  onClick={onOpenCommandPalette}
                >
                  <SearchIcon className="size-3.5" />
                </Button>
              ) : null}
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                disabled={remoteReadOnly}
                data-testid="sidebar-top-new-session-btn"
                aria-label={t('wb.nav.newSession')}
                title={t('header.newTab')}
                className="text-ink-2 hover:bg-hover hover:text-ink"
                onClick={() => {
                  setActiveModule('sessions');
                  postToHost({ type: 'newSession', payload: {} });
                  onPicked?.();
                }}
              >
                <SquarePenIcon className="size-3.5" />
              </Button>
            </div>
          </div>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                data-testid="desktop-project-switcher"
                aria-label={t('desktop.switchProject')}
                title={currentProjectItem?.path ?? t('desktop.openFolder')}
                className="flex w-full items-center gap-2 rounded-xl border border-line/65 bg-surface/85 px-2.5 py-2 text-left transition-colors hover:bg-surface dark:border-white/[0.06] dark:bg-surface/65 dark:hover:bg-surface"
              >
                <FolderOpenIcon className="size-3.5 shrink-0 text-ink-2" />
                <div className="flex min-w-0 flex-1 items-center gap-1.5">
                  <span className="truncate text-body-sm font-medium text-ink">
                    {currentProjectItem?.name ?? t('wb.sessions.noProject')}
                  </span>
                  {desktopBranch ? (
                    <span className="shrink-0 truncate rounded-md bg-field px-1.5 py-0 font-mono text-micro text-ink-3 dark:bg-page/70">
                      {desktopBranch}
                    </span>
                  ) : null}
                </div>
                <ChevronDownIcon className="size-3.5 shrink-0 text-ink-3" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-60">
              {projectsState.recent.map((proj) => {
                const isCurrent = Boolean(proj.isCurrent || proj.path === projectsState.currentPath);
                return (
                  <DropdownMenuItem
                    key={proj.path}
                    data-testid={`desktop-project-item-${proj.name}`}
                    className="gap-2 text-body-sm"
                    onSelect={() => {
                      if (!isCurrent) {
                        postToHost({ type: 'openProject', payload: { path: proj.path, inPlace: true } });
                      }
                      onPicked?.();
                    }}
                  >
                    <FolderIcon className="size-3.5 shrink-0 text-ink-2" />
                    <span className="min-w-0 flex-1 truncate">{proj.name}</span>
                    {isCurrent ? <CheckIcon className="size-3.5 shrink-0 text-accent-ink" /> : null}
                  </DropdownMenuItem>
                );
              })}
              {projectsState.recent.length > 0 ? <DropdownMenuSeparator /> : null}
              <DropdownMenuItem
                data-testid="desktop-open-folder-item"
                className="gap-2 text-body-sm"
                onSelect={() => {
                  postToHost({ type: 'addRecentProject', payload: {} });
                  onPicked?.();
                }}
              >
                <PlusIcon className="size-3.5 shrink-0 text-accent-ink" />
                <span>{t('desktop.openFolder')}</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      ) : null}

      {/* 顶部工作台导航：非桌面端时总览上方固定「新建会话」按钮 */}
      <div className={cn('flex shrink-0 flex-col gap-0.5 px-2.5 pb-1', desktopImmersive ? 'pt-1' : 'pt-2.5')}>
        {!desktopImmersive ? (
          <button
            type="button"
            data-testid="sidebar-top-new-session-btn"
            disabled={remoteReadOnly}
            aria-label={t('wb.nav.newSession')}
            title={t('header.newTab')}
            className="flex w-full items-center gap-2.5 rounded-control px-2.5 py-2 text-left text-body leading-5 text-ink-2 transition-colors duration-100 hover:bg-hover hover:text-ink disabled:pointer-events-none disabled:opacity-45"
            onClick={() => {
              setActiveModule('sessions');
              postToHost({ type: 'newSession', payload: {} });
              onPicked?.();
            }}
          >
            <span className="inline-flex size-4 shrink-0 items-center justify-center text-ink-2">
              <SquarePenIcon className="size-4 shrink-0" />
            </span>
            <span className="truncate font-normal">{t('wb.nav.newSession')}</span>
          </button>
        ) : null}

        <div
          role="tablist"
          aria-orientation="vertical"
          aria-label={t('wb.nav.label')}
          data-testid="workbench-nav"
          onKeyDown={onNavKeyDown}
          className="flex flex-col gap-0.5"
        >
        {visibleModules.map((mod, index) => {
          const active = !settingsOpen && !activePluginPanelId && activeModule === mod;
          return (
            <div
              key={mod}
              className={cn(
                'group/nav-row flex items-center rounded-control transition-colors duration-100',
                active
                  ? 'bg-surface text-ink shadow-hairline'
                  : 'text-ink-2 hover:bg-hover hover:text-ink',
              )}
            >
              <button
                ref={(el) => {
                  tabRefs.current[index] = el;
                }}
                type="button"
                role="tab"
                id={`workbench-tab-${mod}`}
                data-testid={`workbench-tab-${mod}`}
                aria-selected={active}
                aria-controls={`workbench-panel-${mod}`}
                tabIndex={activeModule === mod ? 0 : -1}
                className="flex min-w-0 flex-1 items-center gap-2.5 px-2.5 py-2 text-left text-body leading-5"
                onClick={() => {
                  if (mod === 'sessions') {
                    if (active) {
                      toggleProjectsSection();
                    } else {
                      setActiveModule('sessions');
                      if (!projectsExpanded) toggleProjectsSection();
                    }
                    return;
                  }
                  openWorkbenchTab(mod);
                  onPicked?.();
                }}
              >
                <span className={cn('inline-flex size-4 shrink-0 items-center justify-center', active ? 'text-ink' : 'text-ink-2')}>
                  {renderModuleIcon(mod)}
                </span>
                <span className={cn('truncate', active ? 'font-medium text-ink' : 'font-normal')}>
                  {t(`wb.nav.${mod}` as MessageKey)}
                </span>

                {mod === 'overview' && overviewBadge > 0 ? (
                  <span
                    data-testid="overview-badge"
                    className="ml-auto inline-flex min-w-[18px] items-center justify-center rounded-full bg-orange-tint px-1.5 py-0.5 text-caption leading-none font-semibold text-orange tabular-nums ring-1 ring-inset ring-orange/35"
                  >
                    {overviewBadge > 99 ? '99+' : overviewBadge}
                  </span>
                ) : null}

                {mod === 'schedules' && (scheduleHasFailedUnread || scheduleRunningCount > 0 || scheduleHasUnread) ? (
                  <span
                    data-testid="schedules-signal"
                    className="ml-auto inline-flex shrink-0 items-center gap-1.5"
                  >
                    {scheduleHasFailedUnread ? (
                      <span
                        data-status="failed"
                        className="size-2 rounded-full bg-err"
                        aria-label={t('wb.schedules.statusFailed')}
                      />
                    ) : null}
                    {scheduleRunningCount > 0 ? (
                      <span
                        data-status="running"
                        className="inline-flex size-4 items-center justify-center"
                        aria-label={t('wb.schedules.statusRunning')}
                      >
                        <LoaderGrid variant="Chase" size="sm" dotClassName="bg-orange" />
                      </span>
                    ) : !scheduleHasFailedUnread && scheduleHasUnread ? (
                      <span
                        data-status="unread"
                        className="session-status-dot-unread"
                        aria-label={t('wb.sessions.statusUnread')}
                      />
                    ) : null}
                  </span>
                ) : null}

                {mod === 'marketplace' &&
                mcpState.servers.some((s) => {
                  if (!s.enabled) return false;
                  const st = mcpState.statuses?.[s.id];
                  return st?.status === 'auth_required' || st?.status === 'error';
                }) ? (
                  <span
                    data-testid="marketplace-attention-dot"
                    className="ml-auto size-2 shrink-0 rounded-full bg-orange"
                    aria-label={t('wb.market.sectionAttention')}
                  />
                ) : null}

                {mod === 'circle' && circleInboxBadge > 0 ? (
                  <span
                    data-testid="circle-sidebar-badge"
                    className="ml-auto inline-flex min-w-[18px] items-center justify-center rounded-full bg-orange-tint px-1.5 py-0.5 text-caption leading-none font-semibold text-orange tabular-nums ring-1 ring-inset ring-orange/35"
                  >
                    {circleInboxBadge > 99 ? '99+' : circleInboxBadge}
                  </span>
                ) : null}

                {mod === 'sessions' && totalSessions > 0 ? (
                  <span className="text-caption leading-4 font-normal text-ink-3 tabular-nums">{totalSessions}</span>
                ) : null}
              </button>

              {mod === 'schedules' && !remoteReadOnly ? (
                <div className="flex shrink-0 items-center pr-1.5">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    data-testid="sidebar-new-schedule-btn"
                    aria-label={t('wb.schedules.new')}
                    title={t('wb.schedules.new')}
                    className="text-ink-2 opacity-0 transition-opacity duration-100 hover:bg-hover-2 hover:text-ink focus-visible:opacity-100 group-focus-within/nav-row:opacity-100 group-hover/nav-row:opacity-100 [@media(hover:none)]:opacity-100"
                    onClick={() => {
                      requestCreateSchedule();
                      onPicked?.();
                    }}
                  >
                    <PlusIcon className="size-3.5" />
                  </Button>
                </div>
              ) : null}

              {mod === 'sessions' ? (
                <div className="flex shrink-0 items-center gap-1 pr-1.5">
                  <Button
                    type="button"
                    variant={searchOpen || query ? 'secondary' : 'ghost'}
                    size="icon-xs"
                    data-testid="sidebar-search-toggle"
                    aria-label={t('header.search')}
                    aria-pressed={searchOpen}
                    title={t('header.search')}
                    className={cn(
                      'text-ink-2 hover:bg-hover-2 hover:text-ink',
                      searchOpen || query
                        ? 'opacity-100'
                        : 'opacity-0 group-hover/nav-row:opacity-100 group-focus-within/nav-row:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100',
                    )}
                    onClick={() => {
                      if (searchOpen && !query) {
                        setSearchOpen(false);
                      } else if (searchOpen) {
                        searchInputRef.current?.focus();
                      } else {
                        setSearchOpen(true);
                      }
                    }}
                  >
                    <SearchIcon className="size-3.5" />
                  </Button>

                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        type="button"
                        variant={sessionFilter !== 'all' ? 'secondary' : 'ghost'}
                        size="icon-xs"
                        data-testid="sidebar-session-filter-btn"
                        aria-label={t('wb.sessions.filter')}
                        title={t('wb.sessions.filter')}
                        className={cn(
                          'text-ink-2 hover:bg-hover-2 hover:text-ink',
                          sessionFilter !== 'all'
                            ? 'opacity-100'
                            : 'opacity-0 group-hover/nav-row:opacity-100 group-focus-within/nav-row:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 [@media(hover:none)]:opacity-100',
                        )}
                      >
                        <SlidersVerticalIcon className="size-3.5" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="min-w-44">
                      {(['all', 'running', 'attention', 'unread'] as const).map((filter) => (
                        <DropdownMenuItem
                          key={filter}
                          data-testid={`sidebar-filter-${filter}`}
                          className="gap-2 text-body-sm"
                          onSelect={() => setSessionFilter(filter)}
                        >
                          {filter === 'running' ? (
                            <span className="inline-flex size-4 shrink-0 items-center justify-center">
                              <LoaderGrid variant="Chase" size="sm" dotClassName="bg-orange" />
                            </span>
                          ) : filter === 'attention' ? (
                            <span className="inline-flex size-4 shrink-0 items-center justify-center">
                              <span className="session-status-dot-waiting" aria-hidden="true" />
                            </span>
                          ) : filter === 'unread' ? (
                            <span className="inline-flex size-4 shrink-0 items-center justify-center">
                              <span className="session-status-dot-unread" aria-hidden="true" />
                            </span>
                          ) : null}
                          <span className="flex-1">{t(filterLabelKey[filter])}</span>
                          {sessionFilter === filter ? <CheckIcon className="size-3.5 text-accent-ink" /> : null}
                        </DropdownMenuItem>
                      ))}
                      <DropdownMenuSeparator />
                      {!remoteReadOnly ? (
                        <DropdownMenuItem
                          data-testid="sidebar-add-project-item"
                          className="gap-2 text-body-sm"
                          onSelect={() => {
                            if (isMobileRemote) {
                              setAddProjectPath('');
                              setAddProjectOpen(true);
                            } else {
                              postToHost({ type: 'addRecentProject', payload: {} });
                            }
                          }}
                        >
                          <FolderIcon className="size-3.5 text-ink-2" />
                          <span>{t('wb.sessions.addProject')}</span>
                        </DropdownMenuItem>
                      ) : null}
                      {canManageCloud ? (
                        <DropdownMenuItem
                          data-testid="sidebar-connect-cloud-item"
                          className="gap-2 text-body-sm"
                          onSelect={() => setCloudDialogOpen(true)}
                        >
                          <CloudIcon className="size-3.5 text-accent-ink" />
                          <span>{t('composer.connectCloud')}</span>
                        </DropdownMenuItem>
                      ) : null}
                      {onNewWorktree ? (
                        <DropdownMenuItem
                          disabled={remoteReadOnly}
                          data-testid="sidebar-worktree-session-item"
                          className="gap-2 text-body-sm"
                          onSelect={() => {
                            onNewWorktree();
                            onPicked?.();
                          }}
                        >
                          <GitBranchIcon className="size-3.5 text-ink-2" />
                          <span>{t('wb.sessions.worktreeSession')}</span>
                        </DropdownMenuItem>
                      ) : null}
                    </DropdownMenuContent>
                  </DropdownMenu>

                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    disabled={remoteReadOnly}
                    data-testid="sidebar-new-session-btn"
                    aria-label={t('header.new')}
                    title={t('header.newTab')}
                    className="text-ink-2 hover:bg-hover-2 hover:text-ink"
                    onClick={() => {
                      setActiveModule('sessions');
                      postToHost({ type: 'newSession', payload: {} });
                      onPicked?.();
                    }}
                  >
                    <PlusIcon className="size-3.5" />
                  </Button>

                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    data-testid="sidebar-projects-toggle"
                    aria-expanded={projectsExpanded || isFiltering}
                    aria-label={t('wb.sessions.toggleProjects')}
                    title={t('wb.sessions.toggleProjects')}
                    className="text-ink-2 hover:bg-hover-2 hover:text-ink"
                    onClick={toggleProjectsSection}
                  >
                    <ChevronRightIcon
                      data-testid="sidebar-projects-chevron"
                      className={cn(
                        'size-3.5 transition-transform duration-150',
                        (projectsExpanded || isFiltering) && 'rotate-90',
                      )}
                    />
                  </Button>
                </div>
              ) : null}
            </div>
          );
        })}
        {enabledPanelPlugins.map((plugin) => {
          const active = !settingsOpen && activePluginPanelId === plugin.id;
          const label =
            plugin.panel?.title || (locale === 'zh' ? plugin.nameZh : plugin.nameEn) || plugin.name;
          return (
            <div
              key={plugin.id}
              className={cn(
                'group/nav-row flex items-center rounded-control transition-colors duration-100',
                active
                  ? 'bg-surface text-ink shadow-hairline'
                  : 'text-ink-2 hover:bg-hover hover:text-ink',
              )}
            >
              <button
                type="button"
                data-testid={`sidebar-plugin-panel-${plugin.id}`}
                aria-current={active ? 'page' : undefined}
                className="flex min-w-0 flex-1 items-center gap-2.5 px-2.5 py-2 text-left text-body leading-5"
                onClick={() => {
                  setActivePluginPanel(plugin.id);
                  onPicked?.();
                }}
              >
                <span className={cn('inline-flex size-4 shrink-0 items-center justify-center', active ? 'text-ink' : 'text-ink-2')}>
                  <PuzzleIcon className="size-4 shrink-0" />
                </span>
                <span className={cn('truncate', active ? 'font-medium text-ink' : 'font-normal')}>
                  {label}
                </span>
              </button>
            </div>
          );
        })}
        </div>
      </div>

      {/* 会话搜索输入栏（点击搜索图标展开） */}
      {searchOpen || query ? (
        <div className="relative shrink-0 px-3 pt-1 pb-1.5">
          <SearchIcon className="pointer-events-none absolute top-1/2 left-5.5 size-3.5 -translate-y-1/2 text-ink-3" />
          <Input
            ref={searchInputRef}
            size="sm"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                setQuery('');
                setSearchOpen(false);
              }
            }}
            placeholder={t('header.search')}
            aria-label={t('header.search')}
            data-testid="sidebar-search-input"
            className="bg-surface/90 pr-7 pl-8 text-body-sm"
          />
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t('common.close')}
            onClick={() => {
              setQuery('');
              setSearchOpen(false);
            }}
            className="absolute top-1/2 right-4 -translate-y-1/2 text-ink-3 hover:bg-hover hover:text-ink"
          >
            <CloseIcon className="size-3" />
          </Button>
        </div>
      ) : null}

      {/* 当前生效筛选状态条（提供一键清除入口） */}
      {sessionFilter !== 'all' ? (
        <div className="flex shrink-0 items-center justify-between gap-2 px-5 pt-0.5 pb-1 text-caption text-ink-2">
          <span>
            {t('wb.sessions.filter')}：{t(filterLabelKey[sessionFilter])}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="sidebar-clear-filter"
            onClick={() => setSessionFilter('all')}
          >
            {t('wb.sessions.clearFilter')}
          </Button>
        </div>
      ) : null}

      {/* Kettu 风格按项目文件夹分组的会话列表 */}
      <SidebarContent className="gap-2.5 px-2.5 pt-1 pb-3">
        {projectsExpanded || isFiltering ? (
          totalSessions === 0 && effectiveGroups.length === 0 ? (
            <div className="px-2.5 py-4 text-body-sm text-ink-3">{t('wb.sessions.noSessions')}</div>
          ) : visibleGroups.length === 0 ? (
            <div className="px-2.5 py-6 text-center text-body-sm text-ink-3">{t('header.noMatch')}</div>
          ) : (
            <div className="flex min-w-0 w-full flex-col gap-2.5" data-testid="kettu-session-groups">
              {visibleGroups.map(({ key, group, sessions: groupSessions, activeBranch }) => {
                const folderOpen = isFiltering ? true : !collapsedProjects[key];
                const showingAll = isFiltering || Boolean(allRowsShown[key]);

                // 参考 Kettu `limitRows`：默认展示前 5 条，当前激活/运行中/待确认/未读的会话始终保持可见。
                const keepInSight = (sess: GroupedSessionItem) => {
                  const isActive =
                    activeModule === 'sessions' &&
                    !settingsOpen &&
                    group.isCurrent &&
                    sess.id === currentSessionId &&
                    sess.backendId === activeBackendId;
                  const children = subSessionsByParent.get(`${sess.backendId}:${sess.id}`);
                  const hasActiveChild =
                    children?.some((c) => c.status === 'running' || c.status === 'queued') ?? false;
                  return (
                    isActive ||
                    sess.running ||
                    Boolean(sess.needsAttention) ||
                    Boolean(sess.unread) ||
                    hasActiveChild
                  );
                };

                const displayedSessions = showingAll
                  ? groupSessions
                  : groupSessions.filter((sess, idx) => idx < PROJECT_ROWS_SHOWN || keepInSight(sess));
                const hiddenCount = Math.max(0, groupSessions.length - displayedSessions.length);
                const canCollapseBack =
                  !isFiltering &&
                  showingAll &&
                  groupSessions.filter((sess, idx) => idx >= PROJECT_ROWS_SHOWN && !keepInSight(sess)).length > 0;
                const canStartInProject = !remoteReadOnly && !group.isFallback && Boolean(group.projectPath);

                return (
                  <section
                    key={key}
                    aria-label={group.projectName}
                    data-testid={`project-group-${group.projectName}`}
                    className="flex min-w-0 w-full flex-col gap-0.5"
                  >
                    {/* 项目文件夹标题行（参考 Kettu：文件夹图标 + 项目名 + 悬停箭头/新建 + 折叠态聚合状态点） */}
                    <div className="group/folder relative flex items-center rounded-control hover:bg-hover/70">
                      <button
                        type="button"
                        data-testid={`project-group-toggle-${group.projectName}`}
                        aria-expanded={folderOpen}
                        title={group.projectPath || group.projectName}
                        onClick={() => toggleProjectFolder(key)}
                        className="flex min-w-0 flex-1 items-center gap-1.5 px-2 py-1 text-left text-caption font-medium text-ink-3 transition-colors group-hover/folder:text-ink-2"
                      >
                        {folderOpen ? (
                          <FolderOpenIcon className="size-3.5 shrink-0 text-ink-3" aria-hidden="true" />
                        ) : (
                          <FolderIcon className="size-3.5 shrink-0 text-ink-3" aria-hidden="true" />
                        )}
                        <span className="truncate">{group.projectName}</span>
                        <ChevronRightIcon
                          aria-hidden="true"
                          className={cn(
                            'size-3 shrink-0 text-ink-4 opacity-0 transition-[transform,opacity] duration-150 group-focus-within/folder:opacity-100 group-hover/folder:opacity-100',
                            folderOpen && 'rotate-90',
                          )}
                        />
                        {!folderOpen ? (
                          <span
                            className={cn(
                              'ml-auto inline-flex shrink-0 items-center transition-opacity duration-100',
                              canStartInProject && 'group-focus-within/folder:opacity-0 group-hover/folder:opacity-0',
                            )}
                          >
                            <CollapsedFolderStatusMark sessions={groupSessions} projectName={group.projectName} />
                          </span>
                        ) : null}
                      </button>

                      {canStartInProject ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          data-testid={`project-new-session-${group.projectName}`}
                          aria-label={`${t('wb.sessions.newInProject')} ${group.projectName}`}
                          title={t('wb.sessions.newInProject')}
                          className="absolute right-0.5 text-ink-3 opacity-0 transition-opacity duration-100 hover:bg-hover-2 hover:text-ink focus-visible:opacity-100 group-focus-within/folder:opacity-100 group-hover/folder:opacity-100 [@media(hover:none)]:opacity-100"
                          onClick={(e) => {
                            e.stopPropagation();
                            setActiveModule('sessions');
                            postToHost({
                              type: 'startProjectSession',
                              payload: { projectPath: group.projectPath },
                            });
                            onPicked?.();
                          }}
                        >
                          <PlusIcon className="size-3.5" />
                        </Button>
                      ) : null}
                    </div>

                    {/* 该项目下的会话列表（单行高可读：左智能体图标 + 中标题 + 右 Kettu 状态指示） */}
                    {folderOpen ? (
                      displayedSessions.length === 0 ? (
                        <div className="px-3 py-1 text-caption text-ink-4">{t('wb.sessions.noSessions')}</div>
                      ) : (
                        <SidebarMenu className="gap-0.5">
                          {displayedSessions.map((sess) => {
                            const branch = sess.branch ?? activeBranch;
                            const isActiveRow =
                              activeModule === 'sessions' &&
                              !settingsOpen &&
                              group.isCurrent &&
                              sess.id === currentSessionId &&
                              sess.backendId === activeBackendId;
                            const parentKey = `${sess.backendId}:${sess.id}`;
                            const children = subSessionsByParent.get(parentKey) ?? [];
                            const subExpanded = Boolean(expandedSubSessions[parentKey]);
                            const hasRunningSub = children.some((c) => c.status === 'running');
                            const hasQueuedSub = children.some((c) => c.status === 'queued');
                            const hasFailedSub = children.some((c) => c.status === 'failed');
                            const allSucceededSub =
                              children.length > 0 && children.every((c) => c.status === 'succeeded');
                            return (
                              <Fragment key={parentKey}>
                                <SessionListItemRow
                                  session={sess}
                                  projectName={group.projectName}
                                  {...(branch ? { branch } : {})}
                                  isFallback={Boolean(group.isFallback)}
                                  isActiveRow={isActiveRow}
                                  subSessionCount={children.length}
                                  onRequestDelete={setPendingDelete}
                                  {...(onPicked ? { onPicked } : {})}
                                />
                                {children.length > 0 ? (
                                  <SidebarMenuItem className="min-w-0 w-full pl-4">
                                    <button
                                      type="button"
                                      data-testid={`sidebar-subsessions-toggle-${sess.id}`}
                                      aria-expanded={subExpanded}
                                      title={
                                        subExpanded
                                          ? t('wb.sessions.collapseSubSessions', children.length)
                                          : t('wb.sessions.expandSubSessions', children.length)
                                      }
                                      onClick={() => toggleSubSessions(parentKey)}
                                      className="flex w-full min-w-0 items-center gap-1.5 rounded-control px-2 py-1 text-left text-caption text-ink-3 transition-colors hover:bg-hover hover:text-ink-2"
                                    >
                                      <ChevronRightIcon
                                        aria-hidden="true"
                                        className={cn(
                                          'size-3 shrink-0 text-ink-4 transition-transform duration-150',
                                          subExpanded && 'rotate-90',
                                        )}
                                      />
                                      <span className="min-w-0 flex-1 truncate">
                                        {t('wb.sessions.subSessionCount', children.length)}
                                      </span>
                                      {subExpanded ? (
                                        <span className="shrink-0 text-ink-4">{t('wb.sessions.showLess')}</span>
                                      ) : hasRunningSub ? (
                                        <LoaderGrid size="sm" className="shrink-0 text-orange" />
                                      ) : hasQueuedSub ? (
                                        <ClockIcon className="size-3 shrink-0 text-ink-3" />
                                      ) : hasFailedSub ? (
                                        <ErrorIcon className="size-3 shrink-0 text-red" />
                                      ) : allSucceededSub ? (
                                        <CheckCircleIcon className="size-3 shrink-0 text-green" />
                                      ) : null}
                                    </button>
                                  </SidebarMenuItem>
                                ) : null}
                                {subExpanded
                                  ? children.map((sub) => {
                                      const isFocusedSub = focusedSubSessionId === sub.id;
                                      return (
                                        <SidebarMenuItem key={sub.id} className="min-w-0 w-full pl-6">
                                          <SidebarMenuButton
                                            type="button"
                                            isActive={isFocusedSub}
                                            data-testid={`sidebar-subsession-${sub.id}`}
                                            title={`${sub.title} · ${sub.agentName || sub.backendName}`}
                                            className={cn(
                                              'items-center gap-1.5 rounded-control px-2 py-1 text-body-sm transition-colors duration-100',
                                              isFocusedSub
                                                ? 'bg-surface text-ink shadow-hairline dark:bg-white/[0.07]'
                                                : 'text-ink-3 hover:bg-hover hover:text-ink',
                                            )}
                                            onClick={() => {
                                              setActiveModule('sessions');
                                              setFocusedSubSessionId(sub.id);
                                              if (group.isFallback) {
                                                postToHost({ type: 'switchSession', payload: { sessionId: sess.id } });
                                              } else {
                                                postToHost({
                                                  type: 'openProjectSession',
                                                  payload: {
                                                    projectPath: sess.projectPath,
                                                    sessionId: sess.id,
                                                    backendId: sess.backendId,
                                                  },
                                                });
                                              }
                                              onPicked?.();
                                            }}
                                          >
                                            <BackendLogo
                                              backend={{ id: sub.backendId, name: sub.backendName }}
                                              size="sm"
                                            />
                                            <span className="min-w-0 flex-1 truncate">{sub.title}</span>
                                            {sub.status === 'running' ? (
                                              <LoaderGrid size="sm" className="shrink-0 text-orange" />
                                            ) : sub.status === 'queued' ? (
                                              <ClockIcon className="size-3 shrink-0 text-ink-3" />
                                            ) : sub.status === 'succeeded' ? (
                                              <CheckCircleIcon className="size-3 shrink-0 text-green" />
                                            ) : sub.status === 'failed' ? (
                                              <ErrorIcon className="size-3 shrink-0 text-red" />
                                            ) : null}
                                          </SidebarMenuButton>
                                        </SidebarMenuItem>
                                      );
                                    })
                                  : null}
                                {subExpanded && children.length > PROJECT_ROWS_SHOWN ? (
                                  <SidebarMenuItem className="min-w-0 w-full pl-6">
                                    <button
                                      type="button"
                                      data-testid={`sidebar-subsessions-collapse-${sess.id}`}
                                      onClick={() => toggleSubSessions(parentKey)}
                                      className="w-full rounded-control px-2 py-1 text-left text-caption text-ink-3 transition-colors hover:bg-hover hover:text-ink-2"
                                    >
                                      {t('wb.sessions.showLess')}
                                    </button>
                                  </SidebarMenuItem>
                                ) : null}
                              </Fragment>
                            );
                          })}
                          {hiddenCount > 0 ? (
                            <SidebarMenuItem>
                              <button
                                type="button"
                                data-testid={`project-show-more-${group.projectName}`}
                                onClick={() => toggleShowAllForGroup(key)}
                                className="w-full rounded-control px-2.5 py-1 text-left text-caption text-ink-3 transition-colors hover:bg-hover hover:text-ink-2"
                              >
                                {t('wb.sessions.showMore', hiddenCount)}
                              </button>
                            </SidebarMenuItem>
                          ) : canCollapseBack ? (
                            <SidebarMenuItem>
                              <button
                                type="button"
                                data-testid={`project-show-less-${group.projectName}`}
                                onClick={() => toggleShowAllForGroup(key)}
                                className="w-full rounded-control px-2.5 py-1 text-left text-caption text-ink-3 transition-colors hover:bg-hover hover:text-ink-2"
                              >
                                {t('wb.sessions.showLess')}
                              </button>
                            </SidebarMenuItem>
                          ) : null}
                        </SidebarMenu>
                      )
                    ) : null}
                  </section>
                );
              })}
            </div>
          )
        ) : null}
      </SidebarContent>

      {/* 左下角固定设置入口（桌面独立端附带本地内核就绪状态） */}
      <SidebarFooter
        className={cn(
          'mt-auto shrink-0 px-2.5 py-2',
          desktopImmersive ? 'border-t border-line/45' : 'border-t border-sidebar-border',
        )}
      >
        {desktopImmersive ? (
          <div className="flex items-center justify-between gap-2 px-1">
            <span
              data-testid="desktop-local-ready-indicator"
              className="inline-flex min-w-0 items-center gap-1.5 text-caption text-ink-3"
            >
              <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-green" />
              <span className="truncate">{t('desktop.localReady')}</span>
            </span>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              data-testid="settings-button"
              aria-label={t('header.settings')}
              title={t('header.settings')}
              aria-pressed={settingsOpen}
              onClick={() => {
                toggleSettingsPage();
                onPicked?.();
              }}
              className={cn(
                'shrink-0 text-ink-2 hover:bg-hover hover:text-ink',
                settingsOpen && 'bg-surface text-ink shadow-hairline dark:bg-white/[0.07]',
              )}
            >
              <SettingsIcon className="size-3.5" />
            </Button>
          </div>
        ) : (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="settings-button"
            aria-label={t('header.settings')}
            title={t('header.settings')}
            aria-pressed={settingsOpen}
            onClick={() => {
              toggleSettingsPage();
              onPicked?.();
            }}
            className={cn(
              'w-full justify-start gap-2.5 rounded-control px-2.5 text-body font-normal',
              settingsOpen
                ? 'bg-surface font-medium text-ink shadow-hairline hover:bg-surface dark:bg-white/[0.07]'
                : 'text-ink-2 hover:bg-hover hover:text-ink',
            )}
          >
            <SettingsIcon className="size-4 shrink-0" />
            <span className="truncate">{t('header.settings')}</span>
          </Button>
        )}
      </SidebarFooter>
    </div>
  );

  return (
    <>
      {isMobile ? (
        <Sheet open={mobileOpen} onOpenChange={(next) => onMobileOpenChange?.(next)}>
          <SheetContent
            side="left"
            className="flex w-[86vw] max-w-76 flex-col gap-0 bg-sidebar p-0"
            data-testid="mobile-sessions-sheet"
          >
            <SheetHeader className="border-b border-sidebar-border px-3.5 py-2.5">
              <SheetTitle className="text-body">{t('wb.sidebar.title')}</SheetTitle>
              <SheetDescription className="sr-only">{t('wb.nav.label')}</SheetDescription>
            </SheetHeader>
            {renderSidebarInner(() => onMobileOpenChange?.(false))}
          </SheetContent>
        </Sheet>
      ) : panelPresence.mounted ? (
        <Sidebar
          collapsible="none"
          aria-label={t('wb.sidebar.title')}
          data-testid="project-sessions-sidebar"
          data-state={panelPresence.shown ? 'expanded' : 'collapsed'}
          style={
            {
              '--sidebar-width': panelPresence.shown ? '16rem' : '0px',
            } as CSSProperties
          }
          className={cn(
            'h-full shrink-0 overflow-hidden transition-[width,border-color] duration-[260ms] ease-[var(--ease-drawer)] will-change-[width]',
            desktopImmersive
              ? 'border-r-0 bg-transparent'
              : panelPresence.shown
                ? 'border-r border-sidebar-border'
                : 'border-r border-transparent',
          )}
        >
          <div
            className={cn(
              'flex h-full min-h-0 w-64 flex-col transition-[transform,opacity] duration-[260ms] ease-[var(--ease-drawer)] will-change-transform',
              panelPresence.shown ? 'translate-x-0 opacity-100' : '-translate-x-full opacity-0',
            )}
          >
            {renderSidebarInner()}
          </div>
        </Sidebar>
      ) : null}

      <Dialog open={addProjectOpen} onOpenChange={setAddProjectOpen}>
        <DialogContent data-testid="sidebar-add-project-dialog">
          <DialogHeader>
            <DialogTitle>{t('settings.projects.addPathTitle')}</DialogTitle>
            <DialogDescription className="sr-only">{t('settings.projects.addPathPlaceholder')}</DialogDescription>
          </DialogHeader>
          <Input
            size="sm"
            className="font-mono text-body-sm"
            data-testid="sidebar-add-project-input"
            value={addProjectPath}
            placeholder={t('settings.projects.addPathPlaceholder')}
            onChange={(e) => setAddProjectPath(e.target.value)}
            onKeyDown={(e) => {
              const trimmed = addProjectPath.trim();
              if (e.key === 'Enter' && trimmed) {
                postToHost({ type: 'addRecentProject', payload: { path: trimmed } });
                setAddProjectOpen(false);
              }
            }}
          />
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" onClick={() => setAddProjectOpen(false)}>
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={!addProjectPath.trim()}
              data-testid="sidebar-add-project-confirm"
              onClick={() => {
                const trimmed = addProjectPath.trim();
                if (!trimmed) return;
                postToHost({ type: 'addRecentProject', payload: { path: trimmed } });
                setAddProjectOpen(false);
              }}
            >
              {t('settings.projects.add')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={pendingDelete !== undefined} onOpenChange={(next) => !next && setPendingDelete(undefined)}>
        <DialogContent data-testid="delete-session-dialog" className="sm:max-w-[420px]">
          <DialogHeader>
            <DialogTitle className="text-heading-sm">{t('wb.sessions.deleteTitle')}</DialogTitle>
            <DialogDescription className="text-body-sm leading-relaxed">
              {t('wb.sessions.deleteHint', pendingDelete?.title ?? '')}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" onClick={() => setPendingDelete(undefined)}>
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              data-testid="delete-session-confirm"
              onClick={() => {
                if (!pendingDelete) return;
                postToHost({
                  type: 'deleteProjectSession',
                  payload: { sessionId: pendingDelete.id, backendId: pendingDelete.backendId },
                });
                setPendingDelete(undefined);
              }}
            >
              <TrashIcon className="size-3.5" />
              {t('common.delete')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <CloudEnvironmentDialog open={cloudDialogOpen} onOpenChange={setCloudDialogOpen} />
    </>
  );
}

function SessionListItemRow({
  session,
  projectName,
  branch,
  isFallback,
  isActiveRow,
  subSessionCount = 0,
  onRequestDelete,
  onPicked,
}: {
  readonly session: GroupedSessionItem;
  readonly projectName: string;
  readonly branch?: string;
  readonly isFallback: boolean;
  readonly isActiveRow: boolean;
  readonly subSessionCount?: number;
  readonly onRequestDelete: (session: GroupedSessionItem) => void;
  readonly onPicked?: () => void;
}) {
  const t = useT();
  const canDelete = !session.running && !isFallback;
  const deleteTitle = session.running ? t('wb.sessions.deleteRunning') : t('wb.sessions.deleteSession');
  const statusKind = getSessionStatusKind(session);
  const statusLabel =
    statusKind === 'attention'
      ? t('wb.sessions.statusWaiting')
      : statusKind === 'running'
        ? t('wb.sessions.statusRunning')
        : statusKind === 'unread'
          ? t('wb.sessions.statusUnread')
          : undefined;

  const projectBranchLabel = branch ? `${projectName}/${branch}` : projectName;
  const tooltipParts = [
    session.title,
    projectBranchLabel,
    session.agentName ? `${session.backendName} · ${session.agentName}` : session.backendName,
    subSessionCount > 0 ? t('wb.sessions.subSessionCount', subSessionCount) : undefined,
    session.updatedAt > 0 ? relativeTime(session.updatedAt, t) : undefined,
  ].filter(Boolean);

  const openSession = () => {
    setActiveModule('sessions');
    if (isFallback) {
      postToHost({ type: 'switchSession', payload: { sessionId: session.id } });
    } else {
      postToHost({
        type: 'openProjectSession',
        payload: {
          projectPath: session.projectPath,
          sessionId: session.id,
          backendId: session.backendId,
        },
      });
    }
    onPicked?.();
  };

  const buttonNode = (
    <SidebarMenuButton
      type="button"
      isActive={isActiveRow}
      data-testid={`grouped-session-${session.id}`}
      title={tooltipParts.join(' · ')}
      className={cn(
        'items-center gap-2 rounded-control px-2 py-1.5 transition-colors duration-100 group-has-data-[sidebar=menu-action]/menu-item:pr-2 [&>span[data-status]]:overflow-visible',
        canDelete && 'group-focus-within/menu-item:pr-7 group-hover/menu-item:pr-7',
        isActiveRow
          ? 'bg-surface text-ink shadow-hairline hover:bg-surface data-[active=true]:bg-surface data-[active=true]:text-ink dark:bg-white/[0.07] dark:hover:bg-white/[0.08] dark:data-[active=true]:bg-white/[0.07]'
          : 'text-ink-2 hover:bg-hover hover:text-ink',
      )}
      onClick={openSession}
    >
      {/* 左侧：底层 / 智能体品牌图标（参考 Kettu 会话行左侧 AgentMark） */}
      <span
        className="inline-flex size-4 shrink-0 items-center justify-center"
        data-testid={`session-model-icon-${session.id}`}
        title={session.agentName ? `${session.backendName} · ${session.agentName}` : session.backendName}
      >
        <BackendLogo backend={{ id: session.backendId, name: session.backendName }} size="sm" />
        <span className="sr-only">{session.backendName}</span>
      </span>

      {/* 中间：单行截断会话标题 */}
      <span
        className={cn(
          'min-w-0 flex-1 truncate text-body leading-5',
          isActiveRow ? 'font-medium text-ink' : 'font-normal text-ink/90',
        )}
      >
        {session.title}
      </span>

      {/* 右侧：Kettu 三态状态槽（九点运行中 / 橙点柔光等你 / 蓝点已完成未读）；悬停可删除时让位给删除按钮 */}
      {statusKind && statusLabel ? (
        <SessionStatusMark
          kind={statusKind}
          label={statusLabel}
          testId={`session-status-${session.id}`}
          className={cn(
            'transition-opacity duration-100',
            canDelete && 'group-focus-within/menu-item:opacity-0 group-hover/menu-item:opacity-0',
          )}
        />
      ) : null}
    </SidebarMenuButton>
  );

  return (
    <SidebarMenuItem className="group/menu-item relative min-w-0 w-full">
      {isFallback ? (
        buttonNode
      ) : (
        <ContextMenu>
          <ContextMenuTrigger asChild>{buttonNode}</ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuItem variant="destructive" disabled={!canDelete} onSelect={() => onRequestDelete(session)}>
              <TrashIcon />
              {deleteTitle}
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      )}

      {!isFallback ? (
        <SidebarMenuAction
          disabled={!canDelete}
          title={deleteTitle}
          aria-label={deleteTitle}
          data-testid={`delete-session-${session.id}`}
          className={cn(
            'top-1.5 right-1 text-ink-3 hover:bg-hover-2 hover:text-ink',
            canDelete
              ? 'opacity-0 focus-visible:opacity-100 group-focus-within/menu-item:opacity-100 group-hover/menu-item:opacity-100'
              : 'hidden',
          )}
          onClick={() => onRequestDelete(session)}
        >
          <TrashIcon />
        </SidebarMenuAction>
      ) : null}
    </SidebarMenuItem>
  );
}
