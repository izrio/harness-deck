import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  applyHostMessage,
  closeWorkbenchTabsByModule,
  requestPrefill,
  setActiveModule,
  setActivePluginPanel,
  setRightPanelOpen,
  setRightPanelTab,
  useView,
  type WorkbenchTabModule,
} from './store.ts';
import { cn } from './lib/utils.ts';
import { isDesktopImmersiveWindow } from './lib/desktopShell.ts';
import { installEmptyAreaContextMenuGuard } from './lib/contextMenuGuard.ts';
import { installSelectionCopyHandler } from './lib/selectionCopy.ts';
import { applyHighContrast, applyMotionMode, applyThemeMode, applyThemePreset } from './theme.ts';
import {
  consumePendingDeepLinkSession,
  loadState,
  navigateToRemoteRoute,
  postToHost,
  saveState,
  startHostBridge,
  useTransportState,
} from './vscode.ts';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { SidebarProvider } from '@/components/ui/sidebar';
import { LoaderGrid, Shimmer } from './components/beautifului/index.ts';
import { HarnessDeckLogo } from './components/HarnessDeckLogo.tsx';
import { Composer } from './components/Composer.tsx';
import { Header } from './components/Header.tsx';
import { MobilePairingGate } from './components/MobilePairingGate.tsx';
import { MobileSelectionBar } from './components/MobileSelectionBar.tsx';
import { RuntimeBanner } from './components/RuntimeBanner.tsx';
import { SessionLoading } from './components/SessionLoading.tsx';
import { TabBar } from './components/TabBar.tsx';
import { SplitPaneWorkspace } from './components/SplitPaneWorkspace.tsx';
import { Thread } from './components/Thread.tsx';
import { Toasts } from './components/Toasts.tsx';
import { SessionsView } from './components/workbench/SessionsView.tsx';
import { WorkbenchRightPanel } from './components/workbench/WorkbenchRightPanel.tsx';
import { WorkbenchSidebar } from './components/workbench/WorkbenchSidebar.tsx';

const CommandPalette = lazy(() => import('./components/CommandPalette.tsx').then((m) => ({ default: m.CommandPalette })));
const DiffViewerModal = lazy(() => import('./components/DiffViewerModal.tsx').then((m) => ({ default: m.DiffViewerModal })));
const MarkdownPreviewModal = lazy(() => import('./components/MarkdownPreviewModal.tsx').then((m) => ({ default: m.MarkdownPreviewModal })));
const RuntimeSetupView = lazy(() => import('./components/RuntimeSetupView.tsx').then((m) => ({ default: m.RuntimeSetupView })));
const SettingsPage = lazy(() => import('./components/SettingsPage.tsx').then((m) => ({ default: m.SettingsPage })));
const AgentsView = lazy(() => import('./components/workbench/AgentsView.tsx').then((m) => ({ default: m.AgentsView })));
const ArtifactsView = lazy(() => import('./components/workbench/ArtifactsView.tsx').then((m) => ({ default: m.ArtifactsView })));
const CircleView = lazy(() => import('./components/workbench/CircleView.tsx').then((m) => ({ default: m.CircleView })));
const MarketplaceView = lazy(() => import('./components/workbench/MarketplaceView.tsx').then((m) => ({ default: m.MarketplaceView })));
const OverviewView = lazy(() => import('./components/workbench/OverviewView.tsx').then((m) => ({ default: m.OverviewView })));
const PluginPanelView = lazy(() => import('./components/workbench/PluginPanelView.tsx').then((m) => ({ default: m.PluginPanelView })));
const SchedulesView = lazy(() => import('./components/workbench/SchedulesView.tsx').then((m) => ({ default: m.SchedulesView })));
import {
  BeakerIcon,
  BookIcon,
  BugIcon,
  CodeIcon,
  DiffIcon,
  GlobeIcon,
  KeyIcon,
  SparklesIcon,
} from './components/icons.tsx';
import type { MessageKey } from './i18n.ts';
import { useT } from './i18n.ts';

export function App() {
  useEffect(() => startHostBridge((msg) => applyHostMessage(msg)), []);

  const transport = useTransportState();
  const ready = useView((s) => s.ready);
  const runtime = useView((s) => s.runtime);
  const connection = useView((s) => s.connection);
  const backends = useView((s) => s.backends);
  const clientSurface = useView((s) => s.clientSurface);
  const clientScope = useView((s) => s.clientScope);
  const settingsOpen = useView((s) => s.settingsOpen);
  const hasPreview = useView((s) => s.markdownPreview !== undefined);
  // 文件查看统一收敛到右侧「文件」模块内展示，不再覆盖主会话区；主区域 DiffViewerModal 仅承接 Git Diff 对比
  // 若 Diff 已停靠至异构分屏（SplitPaneWorkspace），则不再叠加全局模态层，避免遮挡对话主区
  const diffDockedInSplit = useView(
    (s) => s.splitLayout !== 'single' && s.splitSlots.some((slot) => slot.kind === 'diff'),
  );
  const hasDiff = useView(
    (s) => s.diffContent !== undefined && (s.diffContent.kind === 'pair' || s.diffContent.kind === 'unified'),
  );
  const hasOverlayDiff = hasDiff && !diffDockedInSplit;
  const activeModule = useView((s) => s.activeModule);
  const activePluginPanelId = useView((s) => s.activePluginPanelId);
  const activePluginEnabled = useView((s) =>
    s.activePluginPanelId
      ? Boolean(s.extensions.plugins?.items.some((p) => p.id === s.activePluginPanelId && p.enabled && p.panel))
      : false,
  );
  useEffect(() => {
    if (activePluginPanelId && !activePluginEnabled) {
      setActivePluginPanel(undefined);
    }
  }, [activePluginPanelId, activePluginEnabled]);
  const workbenchTabs = useView((s) => s.workbenchTabs);
  const activeWorkbenchTabId = useView((s) => s.activeWorkbenchTabId);
  const circleEnabled = useView(
    (s) => Boolean(s.circle?.pluginEnabled || s.extensions.plugins?.items.some((p) => p.id === 'halo.circle' && p.enabled)),
  );
  useEffect(() => {
    if (!ready) return;
    if (!circleEnabled) {
      closeWorkbenchTabsByModule('circle', 'marketplace');
    }
  }, [ready, circleEnabled]);
  const empty = useView((s) => s.items.length === 0 && s.interactions.length === 0 && !s.session.running && !s.session.hasOlder);
  const needsApiKey = useView((s) => s.models.needsApiKey === true && s.connection === 'connected');
  const failure = useView((s) => (s.session.sync === 'failed' ? s.session.failure : undefined));
  const opening = useView((s) => s.session.id !== undefined && s.items.length === 0 && s.session.sync === 'opening');
  const sessionTitle = useView((s) => s.session.title);
  const t = useT();
  const appearance = useView((s) => s.appearance);
  const sessionGroups = useView((s) => s.workbench.sessionGroups);
  const deepLinkedRef = useRef(false);
  const isMobileRemote = clientSurface === 'mobile-web';
  const desktopImmersive = isDesktopImmersiveWindow() && !isMobileRemote;

  // 仅桌面 IDE 端抑制空白区右键菜单；移动端 Web 保留系统原生选字复制长按菜单
  useEffect(() => {
    if (isMobileRemote) return;
    return installEmptyAreaContextMenuGuard();
  }, [isMobileRemote]);

  // IDE Webview 下兜底 Ctrl/Cmd+C 与右键复制，将选中文本可靠同步至宿主系统剪贴板
  useEffect(() => installSelectionCopyHandler(), []);

  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() => {
    try {
      return loadState().sessionsSidebarOpen ?? true;
    } catch {
      return true;
    }
  });
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [worktreeDialogOpen, setWorktreeDialogOpen] = useState(false);
  const [worktreeBranch, setWorktreeBranch] = useState('');
  const rightPanelOpen = useView((s) => s.rightPanelOpen);
  const rightPanelTab = useView((s) => s.rightPanelTab);

  // 全局快捷键：Cmd/Ctrl+K 打开命令面板，Ctrl/Cmd+J 快速切换右侧栏终端
  // 焦点位于内置终端（.xterm）时，放行 Ctrl+K（行尾删除）与 Ctrl+J（换行）给 shell，仅保留 macOS Cmd 快捷键
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const targetEl = event.target instanceof Element ? event.target : null;
      const inXterm = Boolean(targetEl?.closest('.xterm'));
      if (inXterm && event.ctrlKey && !event.metaKey) return;
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setCommandPaletteOpen((open) => !open);
        return;
      }
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'j') {
        event.preventDefault();
        if (rightPanelOpen && rightPanelTab === 'terminal') {
          setRightPanelOpen(false);
        } else {
          setRightPanelTab('terminal');
          setRightPanelOpen(true);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [rightPanelOpen, rightPanelTab]);

  const toggleSidebar = () => {
    const next = !sidebarOpen;
    setSidebarOpen(next);
    try {
      saveState({ sessionsSidebarOpen: next });
    } catch {
      // ignore in test env
    }
  };

  const openNewWorktree = () => {
    if (isMobileRemote) {
      setWorktreeBranch('');
      setWorktreeDialogOpen(true);
      return;
    }
    postToHost({ type: 'newWorktreeSession', payload: {} });
  };

  // 手机端 PWA 从推送通知点开 `/?session=<id>` 时，首屏快照到达后自动跳到对应会话（支持跨项目/跨底层）
  useEffect(() => {
    if (!ready || deepLinkedRef.current || typeof window === 'undefined') return;
    deepLinkedRef.current = true;
    const targetSession =
      consumePendingDeepLinkSession() ?? new URLSearchParams(window.location.search).get('session');
    if (targetSession) {
      setActiveModule('sessions');
      let matched: { projectPath: string; backendId: string } | undefined;
      for (const group of sessionGroups) {
        const hit = group.sessions.find((s) => s.id === targetSession);
        if (hit) {
          matched = { projectPath: hit.projectPath, backendId: hit.backendId };
          break;
        }
      }
      if (matched) {
        postToHost({
          type: 'openProjectSession',
          payload: { sessionId: targetSession, projectPath: matched.projectPath, backendId: matched.backendId },
        });
      } else {
        postToHost({ type: 'switchSession', payload: { sessionId: targetSession } });
      }
      try {
        window.history.replaceState(null, '', window.location.pathname);
      } catch {
        // ignore
      }
    }
  }, [ready, sessionGroups]);

  // 适配移动端软键盘（visualViewport）与安全区高度，避免输入框/审批按钮被遮挡
  useEffect(() => {
    if (typeof window === 'undefined' || !window.visualViewport) return;
    const vv = window.visualViewport;
    const syncViewport = () => {
      const keyboardInset = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
      document.documentElement.style.setProperty('--hd-keyboard-inset', `${keyboardInset}px`);
    };
    syncViewport();
    vv.addEventListener('resize', syncViewport);
    vv.addEventListener('scroll', syncViewport);
    return () => {
      vv.removeEventListener('resize', syncViewport);
      vv.removeEventListener('scroll', syncViewport);
      document.documentElement.style.removeProperty('--hd-keyboard-inset');
    };
  }, []);

  useEffect(() => {
    const style = document.documentElement.style;
    const apply = (name: string, value: string | undefined) => (value ? style.setProperty(name, value) : style.removeProperty(name));

    // 阅读与聊天：聊天回复、计划和 Markdown 文件预览共用，与主题完全正交独立
    apply('--prose-font-family', appearance.fontFamily);
    apply('--prose-font-size', appearance.fontSize ? `${appearance.fontSize}px` : undefined);
    apply('--prose-line-height', appearance.lineHeight ? String(appearance.lineHeight) : undefined);
    apply('--prose-paragraph-spacing', appearance.paragraphSpacing !== undefined ? `${appearance.paragraphSpacing}px` : undefined);
    apply('--content-width', appearance.contentWidth ? `${appearance.contentWidth}px` : undefined);

    // 终端与代码
    apply('--hd-code-font-family', appearance.codeFontFamily);
    apply('--terminal-font-size', appearance.terminalFontSize ? `${appearance.terminalFontSize}px` : undefined);
    apply('--terminal-line-height', appearance.terminalLineHeight ? String(appearance.terminalLineHeight) : undefined);

    // 主题模式、OKLCH 预设、高对比度与动效模式（无闪烁切换，不影响阅读排版参数）
    applyThemeMode(appearance.theme ?? 'dark');
    applyThemePreset(appearance.preset ?? 'default');
    applyHighContrast(Boolean(appearance.highContrast));
    applyMotionMode(appearance.motion ?? 'system');
  }, [appearance]);

  if (transport.mode === 'mobile-web') {
    if (transport.status === 'checking') {
      return (
        <div className="app flex min-h-dvh items-center justify-center bg-canvas" data-testid="mobile-checking">
          <div className="flex items-center gap-2 text-body text-ink-2">
            <LoaderGrid />
            <Shimmer>{t('mobile.pair.connecting')}</Shimmer>
          </div>
        </div>
      );
    }
    if (transport.status === 'unauthenticated') {
      return (
        <div className="app flex min-h-dvh flex-col bg-canvas">
          <MobilePairingGate />
        </div>
      );
    }
  }

  const viewerOpen = !settingsOpen && (hasPreview || hasOverlayDiff);
  const pluginPanelOpen = !settingsOpen && !viewerOpen && Boolean(activePluginPanelId && activePluginEnabled);
  const hideChat = settingsOpen || viewerOpen || pluginPanelOpen || activeModule !== 'sessions';
  const currentBackend = backends.items.find((b) => b.id === backends.active);
  const runtimeHealthyOrStarting =
    runtime.kind === 'connected' ||
    runtime.kind === 'starting' ||
    runtime.kind === 'locating' ||
    connection === 'connected' ||
    connection === 'connecting';
  const allBackendsMissing =
    backends.items.length > 0 && backends.items.every((b) => b.available === false);
  const activeBackendMissing =
    runtime.kind === 'notInstalled' || (currentBackend !== undefined && currentBackend.available === false);
  const noBackendConfigured =
    backends.items.length === 0 || (!backends.active && runtime.kind === 'idle');
  const needsRuntimeSetup =
    ready &&
    empty &&
    !opening &&
    !runtimeHealthyOrStarting &&
    (allBackendsMissing || activeBackendMissing || noBackendConfigured);
  const isHomeHero = !needsRuntimeSetup && !opening && empty && !needsApiKey;
  const activeWorkbenchTab =
    activeModule !== 'sessions'
      ? (workbenchTabs.find((tab) => tab.id === activeWorkbenchTabId && tab.module === activeModule) ??
        workbenchTabs.find((tab) => tab.module === activeModule))
      : undefined;

  const renderWorkbenchModuleView = (mod: WorkbenchTabModule) => {
    switch (mod) {
      case 'overview':
        return <OverviewView />;
      case 'artifacts':
        return <ArtifactsView />;
      case 'schedules':
        return <SchedulesView />;
      case 'marketplace':
        return <MarketplaceView />;
      case 'agents':
        return <AgentsView />;
      case 'circle':
        return <CircleView />;
    }
  };

  const workspaceMainAndRight = (
    <>
      <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {!settingsOpen && !viewerOpen && !(activeModule === 'sessions' && needsRuntimeSetup && !pluginPanelOpen) ? (
          <TabBar />
        ) : null}
        {!settingsOpen && hasOverlayDiff ? (
          <Suspense fallback={null}>
            <DiffViewerModal />
          </Suspense>
        ) : !settingsOpen && hasPreview ? (
          <Suspense fallback={null}>
            <MarkdownPreviewModal />
          </Suspense>
        ) : null}
        {pluginPanelOpen && activePluginPanelId ? (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="active-plugin-panel-stage">
            <Suspense fallback={null}>
              <PluginPanelView pluginId={activePluginPanelId} onClose={() => setActivePluginPanel(undefined)} />
            </Suspense>
          </div>
        ) : null}
        {!settingsOpen && !viewerOpen && !pluginPanelOpen && activeModule !== 'sessions' && activeWorkbenchTab ? (
          <div
            key={activeWorkbenchTab.id}
            id={`workbench-panel-${activeWorkbenchTab.module}`}
            role="tabpanel"
            aria-labelledby={`workbench-tab-${activeWorkbenchTab.module}`}
            data-workbench-tab-id={activeWorkbenchTab.id}
            className="flex min-h-0 flex-1 flex-col overflow-hidden"
          >
            <Suspense fallback={null}>{renderWorkbenchModuleView(activeWorkbenchTab.module)}</Suspense>
          </div>
        ) : null}
        <SessionsView hidden={hideChat}>
          {ready && !needsRuntimeSetup ? <RuntimeBanner status={runtime} connection={connection} /> : null}
          <SplitPaneWorkspace>
            {needsRuntimeSetup ? (
              <Suspense fallback={null}>
                <RuntimeSetupView />
              </Suspense>
            ) : (
              <div
                data-testid={isHomeHero ? 'home-hero-layout' : 'chat-layout'}
                className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
              >
                {isHomeHero ? (
                  <div className="home-backdrop pointer-events-none absolute inset-0" aria-hidden="true" />
                ) : null}
                {failure ? (
                  <div className="content-column relative z-10 mt-2">
                    <div className="banner flex items-center gap-2 rounded-card bg-surface px-3 py-2 text-body-sm text-ink-2 shadow-card">
                      <span className="size-2 shrink-0 rounded-full bg-orange" />
                      <span>{t('session.failed', failure)}</span>
                    </div>
                  </div>
                ) : null}
                {opening ? (
                  <SessionLoading title={sessionTitle} />
                ) : empty && needsApiKey ? (
                  <ApiKeySetup />
                ) : isHomeHero ? (
                  <HomeHero />
                ) : (
                  <Thread />
                )}
                <Composer
                  variant={isHomeHero ? 'hero' : 'dock'}
                  onNewWorktree={openNewWorktree}
                  afterComposer={isHomeHero ? <HomeSuggestions /> : undefined}
                />
              </div>
            )}
          </SplitPaneWorkspace>
        </SessionsView>
      </main>
      {!settingsOpen ? <WorkbenchRightPanel /> : null}
    </>
  );

  return (
    <div
      className={cn('app', desktopImmersive && 'bg-inset dark:bg-page')}
      data-desktop-shell={desktopImmersive ? 'arc' : undefined}
      style={{ paddingBottom: 'var(--hd-keyboard-inset, 0px)' }}
    >
      <MobileSelectionBar />
      {!desktopImmersive ? (
        <Header
          sidebarOpen={sidebarOpen}
          onToggleSidebar={toggleSidebar}
          onOpenMobileDrawer={() => setMobileDrawerOpen(true)}
        />
      ) : null}
      {transport.mode === 'mobile-web' && transport.status !== 'connected' && transport.suggestedRoute ? (
        <button
          type="button"
          data-testid="mobile-route-fallback-banner"
          onClick={() => void navigateToRemoteRoute(transport.suggestedRoute!.url)}
          className="block w-full shrink-0 border-b border-line bg-accent-tint px-3 py-1.5 text-center text-body-sm font-medium text-accent-ink hover:underline"
        >
          {t('mobile.conn.switchRoute', t(`remote.route.${transport.suggestedRoute.kind}` as MessageKey))}
        </button>
      ) : null}
      {clientSurface === 'mobile-web' && clientScope === 'read-only' ? (
        <div
          className="shrink-0 border-b border-line bg-field px-3 py-1 text-center text-caption text-ink-2"
          data-testid="mobile-readonly-banner"
        >
          {t('mobile.readOnlyBanner')}
        </div>
      ) : null}
      {settingsOpen && hasPreview ? (
        <Suspense fallback={null}>
          <MarkdownPreviewModal />
        </Suspense>
      ) : settingsOpen ? (
        <Suspense fallback={null}>
          <SettingsPage />
        </Suspense>
      ) : null}

      <SidebarProvider
        keyboardShortcut={false}
        persistCookie={false}
        className={cn(
          'min-h-0 flex-1 flex-row overflow-hidden',
          desktopImmersive && 'bg-inset dark:bg-page',
          settingsOpen && 'hidden',
        )}
        aria-hidden={settingsOpen || undefined}
        data-testid="workbench-shell"
      >
        <WorkbenchSidebar
          open={sidebarOpen}
          mobileOpen={mobileDrawerOpen}
          desktopImmersive={desktopImmersive}
          onMobileOpenChange={setMobileDrawerOpen}
          onNewWorktree={openNewWorktree}
          onOpenCommandPalette={() => setCommandPaletteOpen(true)}
        />
        {desktopImmersive ? (
          <div
            data-testid="desktop-floating-canvas"
            className={cn(
              'my-1.5 mr-1.5 flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-2xl border border-line/75 bg-canvas shadow-xs dark:border-white/[0.08]',
              !sidebarOpen && 'ml-1.5',
            )}
          >
            <Header
              desktopImmersive
              sidebarOpen={sidebarOpen}
              onToggleSidebar={toggleSidebar}
              onOpenMobileDrawer={() => setMobileDrawerOpen(true)}
            />
            <div className="flex min-h-0 min-w-0 flex-1 flex-row overflow-hidden">{workspaceMainAndRight}</div>
          </div>
        ) : (
          workspaceMainAndRight
        )}
      </SidebarProvider>

      {commandPaletteOpen ? (
        <Suspense fallback={null}>
          <CommandPalette
            open={commandPaletteOpen}
            onOpenChange={setCommandPaletteOpen}
            onNewWorktree={openNewWorktree}
          />
        </Suspense>
      ) : null}

      <Dialog open={worktreeDialogOpen} onOpenChange={setWorktreeDialogOpen}>
        <DialogContent data-testid="mobile-worktree-session-dialog">
          <DialogHeader>
            <DialogTitle>{t('mobile.confirm.worktreeTitle')}</DialogTitle>
            <DialogDescription className="sr-only">{t('mobile.confirm.worktreePlaceholder')}</DialogDescription>
          </DialogHeader>
          <Input
            size="sm"
            data-testid="mobile-worktree-session-input"
            value={worktreeBranch}
            placeholder={t('mobile.confirm.worktreePlaceholder')}
            onChange={(e) => setWorktreeBranch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                postToHost({ type: 'newWorktreeSession', payload: { branch: worktreeBranch.trim() } });
                setWorktreeDialogOpen(false);
              }
            }}
          />
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" onClick={() => setWorktreeDialogOpen(false)}>
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              size="sm"
              data-testid="mobile-worktree-session-confirm"
              onClick={() => {
                postToHost({ type: 'newWorktreeSession', payload: { branch: worktreeBranch.trim() } });
                setWorktreeDialogOpen(false);
              }}
            >
              {t('wb.sessions.worktreeSession')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <div
        data-testid="toast-viewport"
        className="pointer-events-none fixed top-12 right-3 z-40 max-sm:left-3 [&_.toast]:pointer-events-auto"
      >
        <Toasts />
      </div>
    </div>
  );
}

function ApiKeySetup() {
  const t = useT();
  return (
    <div className="empty flex min-h-0 flex-1 flex-col items-center justify-center px-5 py-6 text-center" data-testid="api-key-setup">
      <div
        className="mb-3 flex size-12 items-center justify-center rounded-window bg-surface text-ink shadow-raised"
        aria-hidden="true"
      >
        <KeyIcon className="size-5" />
      </div>
      <p className="mt-0 mb-1.5 text-heading font-semibold tracking-tight text-ink">{t('apiKey.title')}</p>
      <p className="mx-auto my-0 max-w-72 text-body leading-relaxed text-ink-2">{t('apiKey.hint')}</p>
      <div className="mt-4 flex flex-wrap justify-center gap-2">
        <Button type="button" size="sm" onClick={() => postToHost({ type: 'configureApiKey', payload: {} })}>
          <KeyIcon className="size-3.5" />
          {t('apiKey.configure')}
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={() => postToHost({ type: 'openExternal', payload: { url: 'https://platform.deepseek.com/api_keys' } })}>
          <GlobeIcon className="size-3.5" />
          {t('apiKey.get')}
        </Button>
      </div>
    </div>
  );
}

/** 首页上半区（居中一体化聚焦态：品牌徽标 + 主标题，智能体选择收敛至输入舱工具栏）。 */
function HomeHero() {
  const t = useT();

  return (
    <div className="empty relative z-10 flex min-h-0 flex-[0.85] shrink flex-col items-center justify-end overflow-hidden px-5 pt-4 pb-6 text-center max-md:px-4 max-md:pb-4">
      <div className="mx-auto flex w-full max-w-[680px] flex-col items-center gap-3 max-md:gap-2">
        <div className="relative flex items-center justify-center [@media(max-height:460px)]:hidden" aria-hidden="true">
          <div className="home-emblem-glow pointer-events-none absolute -inset-3 rounded-full blur-md" />
          <HarnessDeckLogo className="relative size-10 rounded-xl shadow-xs max-md:size-9" />
        </div>
        <h1 className="m-0 text-display leading-tight font-semibold tracking-[-0.025em] text-balance text-ink max-md:text-title">
          {t('empty.title')}
        </h1>
      </div>
    </div>
  );
}

/** 首页快捷起步胶囊条（极简一排动态上下文胶囊，自动感知 Git 改动、当前打开文件与自定义命令）。 */
function HomeSuggestions() {
  const t = useT();
  const sourceControl = useView((s) => s.workbench.sourceControl);
  const dirtyFiles = useView((s) => s.workspace.dirtyFiles);
  const activeContext = useView((s) => s.context.active);
  const chatCommands = useView((s) => s.preferences.chatCommands);

  const changesCount = sourceControl?.available ? sourceControl.files.length : dirtyFiles;
  const activeFileName = activeContext?.path.split(/[\\/]/u).pop() || undefined;
  const customCommand = chatCommands?.find((c) => c.name.trim() && c.prompt.trim());

  const pills: Array<{
    readonly key: string;
    readonly label: string;
    readonly prompt: string;
    readonly icon: ReactNode;
    readonly iconTone: string;
  }> = [];

  if (changesCount > 0) {
    pills.push({
      key: 'reviewChanges',
      label: t('empty.suggest.reviewChanges', changesCount),
      prompt: t('empty.suggest.reviewChangesPrompt'),
      icon: <DiffIcon className="size-3.5" />,
      iconTone: 'text-orange',
    });
  }

  if (activeFileName) {
    pills.push({
      key: 'explainFile',
      label: t('empty.suggest.explainFile', activeFileName),
      prompt: t('empty.suggest.explainFilePrompt'),
      icon: <CodeIcon className="size-3.5" />,
      iconTone: 'text-accent-ink',
    });
  }

  if (customCommand) {
    const cleanName = customCommand.name.replace(/^\/+/u, '');
    pills.push({
      key: `custom:${cleanName}`,
      label: `/${cleanName}`,
      prompt: customCommand.prompt,
      icon: <SparklesIcon className="size-3.5" />,
      iconTone: 'text-accent-ink',
    });
  }

  const defaults = [
    {
      key: 'project',
      label: t('empty.suggest.project'),
      prompt: t('empty.suggest.projectPrompt'),
      icon: <BookIcon className="size-3.5" />,
      iconTone: 'text-accent-ink',
    },
    {
      key: 'bugs',
      label: t('empty.suggest.bugs'),
      prompt: t('empty.suggest.bugsPrompt'),
      icon: <BugIcon className="size-3.5" />,
      iconTone: 'text-orange',
    },
    {
      key: 'tests',
      label: activeFileName ? t('empty.suggest.testsForFile', activeFileName) : t('empty.suggest.tests'),
      prompt: t('empty.suggest.testsPrompt'),
      icon: <BeakerIcon className="size-3.5" />,
      iconTone: 'text-green',
    },
    ...(changesCount === 0
      ? [
          {
            key: 'commit',
            label: t('empty.suggest.commit'),
            prompt: t('empty.suggest.commitPrompt'),
            icon: <DiffIcon className="size-3.5" />,
            iconTone: 'text-ink-3',
          },
        ]
      : []),
  ];

  for (const item of defaults) {
    if (pills.length >= 4) break;
    pills.push(item);
  }

  return (
    <div
      className="suggestions flex w-full max-w-[680px] flex-wrap items-center justify-center gap-2 max-md:gap-1.5"
      data-testid="suggestions"
    >
      {pills.map((pill) => (
        <button
          key={pill.key}
          type="button"
          title={pill.prompt}
          data-testid={`suggestion-${pill.key}`}
          className="suggestion group inline-flex h-ctl-sm max-w-full items-center gap-1.5 rounded-full border border-line/75 bg-surface/70 px-3 text-body-sm text-ink-2 shadow-2xs backdrop-blur-xs transition-[background-color,border-color,color,transform] duration-150 hover:border-line-strong hover:bg-surface hover:text-ink active:scale-[0.98] max-md:h-ctl-xs max-md:px-2.5 max-md:text-caption"
          onClick={() => requestPrefill(pill.prompt)}
        >
          <span className={cn('inline-flex shrink-0 items-center', pill.iconTone)}>{pill.icon}</span>
          <span className="max-w-44 truncate leading-4">{pill.label}</span>
        </button>
      ))}
    </div>
  );
}
