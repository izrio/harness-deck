import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { BrowserState, ChromeRelayState, HostToWebview, PortsState, RecentProject, WebviewToHost } from '@harness-deck/shared';
import { processEnvWithProxy } from '../../backend/host.ts';
import {
  BrowserMcpServer,
  ensureBrowserMcpBridgeScript,
  type BrowserTabSummary,
} from '../../browser/BrowserMcpServer.ts';
import { ChromeRelayBridge, type ChromeRelayStatus } from '../../browser/ChromeRelayBridge.ts';
import { EmbeddedBrowserManager } from '../../browser/EmbeddedBrowserManager.ts';
import { t } from '../../i18n.ts';
import {
  buildWorktreeEnv,
  getWorktreePortOffset,
  listGitWorktrees,
  normalizeProjectPath,
  projectBaseName,
  resolveEnclosingProjectPath,
} from '../../projects/ProjectService.ts';
import {
  ActivePortsAggregator,
  type WorktreePortMetadata,
} from '../../terminal/ActivePortsAggregator.ts';
import { EmbeddedTerminalManager } from '../../terminal/EmbeddedTerminalManager.ts';
import type { HostPlatform } from '../HostPlatform.ts';

const BROWSER_AI_ENABLED_KEY = 'harnessDeck.browserAiEnabled';
const CHROME_RELAY_ENABLED_KEY = 'harnessDeck.chromeRelayEnabled';
const DEFAULT_BROWSER_TAB_ID = 'browser';

function sanitizeBrowserTabDir(tabId: string): string {
  return tabId.replace(/[^a-zA-Z0-9._-]+/gu, '_').slice(0, 64) || DEFAULT_BROWSER_TAB_ID;
}

export interface TerminalBrowserModuleDeps {
  readonly platform: HostPlatform;
  readonly post: (message: HostToWebview) => void;
  readonly log: (line: string) => void;
  readonly getWorkspacePath: () => string;
  readonly getActiveWorkspacePath: () => string | undefined;
  readonly readRecentProjects: () => readonly RecentProject[];
  readonly onBrowserAiToggled: () => void;
}

export interface TerminalBrowserModule {
  readonly terminalManager: EmbeddedTerminalManager;
  readonly browserManager: EmbeddedBrowserManager;
  readonly browserMcpServer: BrowserMcpServer;
  readonly getBrowserMcpBridgePath: () => string | undefined;
  readonly ensureBrowserMcpReady: () => Promise<void>;
  readonly listBrowsers: () => readonly BrowserTabSummary[];
  readonly resolveBrowserForSession: (scopeId?: string) => { readonly tabId: string; readonly browser: EmbeddedBrowserManager };
  readonly closeBrowserTab: (tabId: string) => Promise<boolean>;
  readonly getBrowserState: () => BrowserState;
  readonly getChromeRelayState: () => ChromeRelayState;
  readonly chromeRelayBridge: ChromeRelayBridge;
  readonly getPortsState: () => PortsState;
  readonly handleMessage: (message: WebviewToHost) => boolean;
  readonly dispose: () => Promise<void>;
}

const WORKTREE_ENV_KEYS = [
  'HALO_ROOT_PATH',
  'HALO_WORKTREE_PATH',
  'HALO_WORKTREE_BRANCH',
  'HALO_PORT_OFFSET',
  'ORCA_ROOT_PATH',
  'ORCA_WORKTREE_PATH',
] as const;

interface CachedWorktreeMeta {
  readonly mainRepoPath: string;
  readonly worktreePath: string;
  readonly branch?: string;
}

const WORKTREE_NEGATIVE_TTL_MS = 60_000;

export function createTerminalBrowserModule(deps: TerminalBrowserModuleDeps): TerminalBrowserModule {
  const { platform, post, log } = deps;
  const effectiveStorageRoot = platform.storageRoot || join(homedir(), '.halo');

  const worktreeCache = new Map<string, CachedWorktreeMeta>();
  const worktreeNegativeCache = new Map<string, number>();
  const worktreeRefreshInFlight = new Set<string>();

  const scheduleWorktreeRefresh = (cwd: string): void => {
    const normCwd = normalizeProjectPath(cwd);
    if (!normCwd || worktreeRefreshInFlight.has(normCwd)) return;
    const negExpiry = worktreeNegativeCache.get(normCwd);
    if (negExpiry !== undefined && negExpiry > Date.now()) return;
    worktreeRefreshInFlight.add(normCwd);
    void listGitWorktrees(cwd)
      .then((entries) => {
        const mainRepoPath = entries[0]?.path;
        if (!mainRepoPath) {
          worktreeNegativeCache.set(normCwd, Date.now() + WORKTREE_NEGATIVE_TTL_MS);
          return;
        }
        worktreeNegativeCache.delete(normCwd);
        for (const entry of entries) {
          const normEntry = normalizeProjectPath(entry.path);
          if (!normEntry) continue;
          worktreeNegativeCache.delete(normEntry);
          worktreeCache.set(normEntry, {
            mainRepoPath,
            worktreePath: entry.path,
            ...(entry.branch ? { branch: entry.branch } : {}),
          });
        }
      })
      .catch(() => {
        worktreeNegativeCache.set(normCwd, Date.now() + WORKTREE_NEGATIVE_TTL_MS);
      })
      .finally(() => {
        worktreeRefreshInFlight.delete(normCwd);
      });
  };

  const resolveWorktreeInfo = (cwd: string): {
    readonly mainRepoPath: string;
    readonly worktreePath: string;
    readonly branch?: string;
    readonly portOffset?: number;
  } => {
    const normCwd = normalizeProjectPath(cwd);
    const cached =
      (normCwd ? worktreeCache.get(normCwd) : undefined) ??
      (() => {
        if (!normCwd) return undefined;
        const enclosing = resolveEnclosingProjectPath(normCwd, worktreeCache.keys());
        return enclosing ? worktreeCache.get(enclosing) : undefined;
      })();
    if (!cached && normCwd) {
      scheduleWorktreeRefresh(cwd);
    }

    const knownRoots = [
      deps.getWorkspacePath(),
      deps.getActiveWorkspacePath() ?? '',
      ...deps.readRecentProjects().map((p) => p.path),
    ].filter(Boolean);
    const worktreePath = cached?.worktreePath ?? cwd;
    const mainRepoPath = cached?.mainRepoPath ?? resolveEnclosingProjectPath(cwd, knownRoots) ?? deps.getWorkspacePath() ?? cwd;
    const portOffset =
      getWorktreePortOffset(platform.globalState, worktreePath) ??
      (cwd !== worktreePath ? getWorktreePortOffset(platform.globalState, cwd) : undefined);

    return {
      mainRepoPath,
      worktreePath,
      ...(cached?.branch ? { branch: cached.branch } : {}),
      ...(portOffset !== undefined ? { portOffset } : {}),
    };
  };

  const resolveWorktreePortMeta = (cwd: string): WorktreePortMetadata => {
    const info = resolveWorktreeInfo(cwd);
    return {
      worktreePath: info.worktreePath,
      worktreeName: projectBaseName(info.worktreePath) || info.worktreePath,
      ...(info.branch ? { branch: info.branch } : {}),
      ...(info.portOffset !== undefined ? { portOffset: info.portOffset } : {}),
    };
  };

  let portsAggregatorRef: ActivePortsAggregator | undefined;

  const terminalManager = new EmbeddedTerminalManager({
    onStateChange: (state) => {
      post({ type: 'terminalState', payload: state });
      if (state.sessions.length > 0) {
        portsAggregatorRef?.startPolling();
      } else {
        portsAggregatorRef?.stopPolling();
      }
    },
    onOutput: (event) => post({ type: 'terminalOutput', payload: event }),
    onUrlsChanged: () => {
      void portsAggregatorRef?.refresh();
    },
    getEnv: () => {
      const env: NodeJS.ProcessEnv = { ...process.env };
      processEnvWithProxy(env, platform.settings.getHttpProxy());
      return env;
    },
    envProvider: (cwd) => {
      const info = resolveWorktreeInfo(cwd);
      const built = buildWorktreeEnv({
        mainRepoPath: info.mainRepoPath,
        worktreePath: info.worktreePath,
        branch: info.branch ?? '',
        ...(info.portOffset !== undefined ? { portOffset: info.portOffset } : {}),
        httpProxy: platform.settings.getHttpProxy(),
      });
      const result: Record<string, string> = {};
      for (const key of WORKTREE_ENV_KEYS) {
        const value = built[key];
        if (typeof value === 'string' && value.length > 0) {
          result[key] = value;
        }
      }
      return result;
    },
    storageRoot: effectiveStorageRoot,
    ...(platform.appRoot ? { appRoot: platform.appRoot } : {}),
    log,
  });

  const portsAggregator = new ActivePortsAggregator({
    getSessions: () => terminalManager.getSessionPortContext(),
    resolveWorktree: resolveWorktreePortMeta,
    onStateChange: (state) => {
      post({ type: 'portsState', payload: state });
    },
  });
  portsAggregatorRef = portsAggregator;
  // Polling starts lazily when the first terminal session is created and stops when count hits 0.

  let browserMcpBridgePath: string | undefined;
  let browserAiEnabled = platform.globalState.get<boolean>(BROWSER_AI_ENABLED_KEY) ?? true;
  let chromeRelayEnabled = platform.globalState.get<boolean>(CHROME_RELAY_ENABLED_KEY) === true;
  let chromeRelayError: string | undefined;
  let activeBrowserTabId = DEFAULT_BROWSER_TAB_ID;
  let isolatedTabSeq = 0;
  const browserManagers = new Map<string, EmbeddedBrowserManager>();
  const sessionToTabId = new Map<string, string>();
  const tabOwnerSession = new Map<string, string>();
  let mcpServerRef: BrowserMcpServer | undefined;

  let chromeExtensionPathResolved = false;
  let cachedChromeExtensionPath: string | undefined;

  const resolveChromeExtensionPath = (forceRetryIfMissing = false): string | undefined => {
    if (chromeExtensionPathResolved && (!forceRetryIfMissing || cachedChromeExtensionPath)) {
      return cachedChromeExtensionPath;
    }
    const candidates: string[] = [];
    if (platform.extensionDir) {
      candidates.push(join(platform.extensionDir, 'dist', 'chrome-extension'));
      candidates.push(join(platform.extensionDir, 'chrome-extension'));
    }
    try {
      const moduleDir =
        typeof __dirname === 'string' && __dirname ? __dirname : dirname(fileURLToPath(import.meta.url));
      candidates.push(join(moduleDir, 'chrome-extension'));
      candidates.push(resolve(moduleDir, '../../../../chrome-extension'));
    } catch {
      // ignore if unavailable in bundled runtime
    }
    if (platform.extensionDir) {
      candidates.push(join(platform.extensionDir, '..', 'chrome-extension'));
    }
    let found: string | undefined;
    for (const dir of candidates) {
      if (existsSync(dir)) {
        found = dir;
        break;
      }
    }
    cachedChromeExtensionPath = found;
    chromeExtensionPathResolved = true;
    return found;
  };

  const chromeRelayBridge = new ChromeRelayBridge({
    configPath: join(effectiveStorageRoot, 'chrome-relay.json'),
    log,
  });

  const buildChromeRelayState = (status: ChromeRelayStatus = chromeRelayBridge.getStatus()): ChromeRelayState => {
    const extensionPath = resolveChromeExtensionPath();
    return {
      enabled: chromeRelayEnabled,
      running: status.running,
      connected: status.connected,
      ...(status.port !== undefined ? { port: status.port } : {}),
      ...(status.token ? { token: status.token } : {}),
      ...(extensionPath ? { extensionPath } : {}),
      ...(status.extensionId ? { browserName: status.extensionId } : {}),
      tabGroups: status.groups.map((g) => ({
        scopeId: g.scopeId,
        ...(g.groupId !== undefined ? { groupId: g.groupId } : {}),
        ...(g.title ? { title: g.title } : {}),
        ...(g.color ? { color: g.color } : {}),
        ...(g.tabCount !== undefined ? { tabCount: g.tabCount } : {}),
        ...(g.lastActiveAt !== undefined ? { lastActiveAt: g.lastActiveAt } : {}),
      })),
      ...(chromeRelayError ? { error: chromeRelayError } : {}),
    };
  };

  const pushChromeRelayState = (status?: ChromeRelayStatus): void => {
    post({ type: 'chromeRelay', payload: buildChromeRelayState(status) });
  };

  const unsubscribeChromeRelay = chromeRelayBridge.onStatusChange((status) => {
    pushChromeRelayState(status);
  });

  const startChromeRelay = async (): Promise<void> => {
    chromeRelayError = undefined;
    try {
      const status = await chromeRelayBridge.start();
      pushChromeRelayState(status);
    } catch (error) {
      chromeRelayError = error instanceof Error ? error.message : String(error);
      log(`启动 Chrome Relay 桥接失败：${chromeRelayError}`);
      pushChromeRelayState();
      post({ type: 'toast', payload: { level: 'error', text: chromeRelayError } });
    }
  };

  if (chromeRelayEnabled && platform.isWorkspaceTrusted()) {
    void startChromeRelay();
  }

  const getOrCreateBrowser = (rawTabId?: string): EmbeddedBrowserManager => {
    const tabId = rawTabId?.trim() || activeBrowserTabId || DEFAULT_BROWSER_TAB_ID;
    const existing = browserManagers.get(tabId);
    if (existing) return existing;
    const managerStorageRoot =
      tabId === DEFAULT_BROWSER_TAB_ID
        ? platform.storageRoot
        : join(platform.storageRoot, 'browser-tabs', sanitizeBrowserTabDir(tabId));
    const created = new EmbeddedBrowserManager({
      tabId,
      storageRoot: managerStorageRoot,
      initialAiEnabled: browserAiEnabled,
      configuredExecutablePath: () => platform.settings.get<string>('browser.executablePath', '') || undefined,
      onStateChange: (state) => {
        // 所有会话的独立浏览器均上报轻量状态，便于右侧栏自动出现对应标签并实时更新状态点
        post({
          type: 'browserState',
          tabId,
          payload: tabId === activeBrowserTabId ? { ...state, chromeRelay: buildChromeRelayState() } : state,
        });
      },
      onFrame: (frame) => {
        if (tabId === activeBrowserTabId) {
          post({ type: 'browserFrame', tabId, payload: frame });
        }
      },
      onAiEnabledChange: (enabled) => {
        browserAiEnabled = enabled;
        void platform.globalState.update(BROWSER_AI_ENABLED_KEY, enabled);
      },
      log,
    });
    if (mcpServerRef?.url) {
      created.setMcpUrl(mcpServerRef.urlForScope(tabId));
    }
    browserManagers.set(tabId, created);
    return created;
  };

  const activeBrowser = (): EmbeddedBrowserManager => getOrCreateBrowser(activeBrowserTabId);
  // 预创建默认浏览器实例，确保首次快照与历史兼容路径立即可用
  getOrCreateBrowser(DEFAULT_BROWSER_TAB_ID);

  const releaseTabOwnership = (tabId: string): void => {
    const owner = tabOwnerSession.get(tabId);
    if (owner) {
      tabOwnerSession.delete(tabId);
      if (sessionToTabId.get(owner) === tabId) {
        sessionToTabId.delete(owner);
      }
    }
    for (const [sessionKey, mapped] of [...sessionToTabId.entries()]) {
      if (mapped === tabId) sessionToTabId.delete(sessionKey);
    }
  };

  const resolveBrowserForSession = (
    rawScopeId?: string,
  ): { readonly tabId: string; readonly browser: EmbeddedBrowserManager } => {
    const scopeId = rawScopeId?.trim();
    if (!scopeId) {
      return { tabId: activeBrowserTabId, browser: activeBrowser() };
    }
    const direct = browserManagers.get(scopeId);
    if (direct) {
      return { tabId: scopeId, browser: direct };
    }
    const mappedTabId = sessionToTabId.get(scopeId);
    if (mappedTabId) {
      const mapped = browserManagers.get(mappedTabId);
      if (mapped) {
        return { tabId: mappedTabId, browser: mapped };
      }
      sessionToTabId.delete(scopeId);
    }
    // 若当前活动浏览器标签尚未被其他会话占用，首个发起 AI 控制的会话认领该标签（保留用户已打开的页面与选中元素）；
    // 后续并行会话因该标签已被占用，自动获得完全独立的 Chromium 进程与隔离用户目录，互不干扰。
    if (!tabOwnerSession.has(activeBrowserTabId)) {
      const claimed = getOrCreateBrowser(activeBrowserTabId);
      sessionToTabId.set(scopeId, activeBrowserTabId);
      tabOwnerSession.set(activeBrowserTabId, scopeId);
      claimed.setOwnerSession(scopeId);
      return { tabId: activeBrowserTabId, browser: claimed };
    }
    const dedicated = getOrCreateBrowser(scopeId);
    sessionToTabId.set(scopeId, scopeId);
    tabOwnerSession.set(scopeId, scopeId);
    dedicated.setOwnerSession(scopeId);
    return { tabId: scopeId, browser: dedicated };
  };

  const createIsolatedBrowser = (options?: {
    readonly label?: string;
    readonly ownerSession?: string;
  }): { readonly tabId: string; readonly browser: EmbeddedBrowserManager } => {
    const safeLabel = options?.label
      ?.trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/gu, '-')
      .replace(/^-+|-+$/gu, '')
      .slice(0, 24);
    let tabId = '';
    do {
      isolatedTabSeq += 1;
      tabId = safeLabel ? `browser-${safeLabel}-${isolatedTabSeq}` : `browser-ai-${isolatedTabSeq}`;
    } while (browserManagers.has(tabId));
    const created = getOrCreateBrowser(tabId);
    const owner = options?.ownerSession?.trim() || tabId;
    tabOwnerSession.set(tabId, owner);
    created.setOwnerSession(owner);
    return { tabId, browser: created };
  };

  const listBrowsers = (): readonly BrowserTabSummary[] =>
    [...browserManagers.entries()].map(([tabId, mgr]) => {
      const st = mgr.getState();
      const ownerSession = tabOwnerSession.get(tabId) ?? st.ownerSession;
      return {
        tabId,
        ...(ownerSession ? { ownerSession } : {}),
        active: tabId === activeBrowserTabId,
        status: st.status,
        url: st.url,
        title: st.title,
      };
    });

  const closeBrowserTab = async (rawTabId: string): Promise<boolean> => {
    const targetId = rawTabId.trim();
    if (!targetId) return false;
    const target = browserManagers.get(targetId);
    releaseTabOwnership(targetId);
    if (target) {
      browserManagers.delete(targetId);
      await target.dispose().catch(() => undefined);
    }
    if (activeBrowserTabId === targetId) {
      const remaining = [...browserManagers.keys()];
      activeBrowserTabId = remaining[remaining.length - 1] ?? DEFAULT_BROWSER_TAB_ID;
      const fallback = getOrCreateBrowser(activeBrowserTabId);
      post({
        type: 'browserState',
        tabId: activeBrowserTabId,
        payload: { ...fallback.getState(), chromeRelay: buildChromeRelayState() },
      });
      const frame = fallback.getLastFrame();
      if (frame) {
        post({ type: 'browserFrame', tabId: activeBrowserTabId, payload: frame });
      }
    }
    return Boolean(target);
  };

  const browserMcpServer = new BrowserMcpServer(
    {
      resolveBrowser: resolveBrowserForSession,
      createIsolatedBrowser,
      listBrowsers,
      closeBrowser: closeBrowserTab,
      onServerUrlChange: (baseUrl) => {
        for (const [tabId, mgr] of browserManagers.entries()) {
          mgr.setMcpUrl(baseUrl ? browserMcpServer.urlForScope(tabId) : undefined);
        }
      },
    },
    {
      version: platform.extensionVersion,
      chromeRelay: chromeRelayBridge,
      log,
    },
  );
  mcpServerRef = browserMcpServer;

  const ensureBrowserMcpReady = async (): Promise<void> => {
    if (!browserAiEnabled) return;
    try {
      await browserMcpServer.ensureStarted();
      if (!browserMcpBridgePath) {
        browserMcpBridgePath = await ensureBrowserMcpBridgeScript(platform.storageRoot);
      }
    } catch (error) {
      log(`启动内置浏览器 MCP 服务失败：${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const handleMessage = (message: WebviewToHost): boolean => {
    if (message.type === 'terminalCreate') {
      if (!platform.isWorkspaceTrusted()) {
        post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
        return true;
      }
      const workspacePath = deps.getWorkspacePath();
      const fallbackCwd = deps.getActiveWorkspacePath() || workspacePath;
      let resolvedCwd = fallbackCwd;
      if (message.payload.cwd?.trim()) {
        const requested = normalizeProjectPath(message.payload.cwd.trim()) || resolve(message.payload.cwd.trim());
        const allowedRoots = [
          normalizeProjectPath(fallbackCwd) || fallbackCwd,
          normalizeProjectPath(workspacePath) || workspacePath,
          ...deps.readRecentProjects().map((p) => p.path),
        ];
        const insideAllowed = allowedRoots.some((root) => {
          const rel = relative(root, requested);
          return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
        });
        if (insideAllowed) resolvedCwd = requested;
      }
      terminalManager.create({
        cwd: resolvedCwd,
        ...(message.payload.title ? { title: message.payload.title } : {}),
        ...(message.payload.cols !== undefined ? { cols: message.payload.cols } : {}),
        ...(message.payload.rows !== undefined ? { rows: message.payload.rows } : {}),
      });
      return true;
    }

    if (message.type === 'terminalInput') {
      if (!platform.isWorkspaceTrusted()) return true;
      terminalManager.write(message.payload.id, message.payload.data);
      return true;
    }

    if (message.type === 'terminalResize') {
      terminalManager.resize(message.payload.id, message.payload.cols, message.payload.rows);
      return true;
    }

    if (message.type === 'terminalClose') {
      terminalManager.close(message.payload.id);
      void portsAggregator.refresh();
      return true;
    }

    if (message.type === 'terminalCloseAll') {
      terminalManager.closeAll();
      void portsAggregator.refresh();
      return true;
    }

    if (message.type === 'refreshPorts') {
      void (async () => {
        const state = await portsAggregator.refresh();
        post({ type: 'portsState', payload: state });
      })();
      return true;
    }

    if (message.type === 'terminalRename') {
      if (!platform.isWorkspaceTrusted()) return true;
      terminalManager.rename(message.payload.id, message.payload.title);
      return true;
    }

    if (message.type === 'terminalRestart') {
      if (!platform.isWorkspaceTrusted()) return true;
      terminalManager.restart(message.payload.id);
      return true;
    }

    if (message.type === 'terminalClear') {
      terminalManager.clear(message.payload.id);
      return true;
    }

    if (message.type === 'terminalSelect') {
      terminalManager.select(message.payload.id);
      const scrollback = terminalManager.getScrollback(message.payload.id);
      if (scrollback) {
        post({ type: 'terminalOutput', payload: { id: message.payload.id, data: scrollback, reset: true } });
      }
      return true;
    }

    if (message.type === 'browserSelectTab') {
      const nextTabId = message.payload.tabId.trim() || DEFAULT_BROWSER_TAB_ID;
      activeBrowserTabId = nextTabId;
      const target = getOrCreateBrowser(nextTabId);
      post({
        type: 'browserState',
        tabId: nextTabId,
        payload: { ...target.getState(), chromeRelay: buildChromeRelayState() },
      });
      const frame = target.getLastFrame();
      if (frame) {
        post({ type: 'browserFrame', tabId: nextTabId, payload: frame });
      }
      return true;
    }

    if (message.type === 'browserCloseTab') {
      void closeBrowserTab(message.payload.tabId);
      return true;
    }

    if (message.type === 'browserLaunch') {
      if (!platform.isWorkspaceTrusted()) {
        post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
        return true;
      }
      if (message.payload.tabId) {
        activeBrowserTabId = message.payload.tabId;
      }
      const target = getOrCreateBrowser(message.payload.tabId);
      void (async () => {
        await ensureBrowserMcpReady();
        await target.launch(message.payload);
      })();
      return true;
    }

    if (message.type === 'browserStop') {
      const target = getOrCreateBrowser(message.payload.tabId);
      void target.stop();
      return true;
    }

    if (message.type === 'browserNavigate') {
      if (!platform.isWorkspaceTrusted()) {
        post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
        return true;
      }
      if (message.payload.tabId) {
        activeBrowserTabId = message.payload.tabId;
      }
      const target = getOrCreateBrowser(message.payload.tabId);
      void (async () => {
        try {
          await ensureBrowserMcpReady();
          await target.navigate(message.payload.url);
        } catch (error) {
          post({
            type: 'toast',
            payload: { level: 'error', text: error instanceof Error ? error.message : String(error) },
          });
        }
      })();
      return true;
    }

    const browserManager = activeBrowser();

    if (message.type === 'browserBack') {
      void browserManager.goBack().catch(() => undefined);
      return true;
    }

    if (message.type === 'browserForward') {
      void browserManager.goForward().catch(() => undefined);
      return true;
    }

    if (message.type === 'browserReload') {
      void browserManager.reload().catch(() => undefined);
      return true;
    }

    if (message.type === 'browserResize') {
      void browserManager.resize(
        message.payload.width,
        message.payload.height,
        message.payload.preset,
        message.payload.deviceScaleFactor,
      );
      return true;
    }

    if (message.type === 'browserMouse') {
      if (!platform.isWorkspaceTrusted()) return true;
      void browserManager.dispatchMouse(message.payload).catch(() => undefined);
      return true;
    }

    if (message.type === 'browserKey') {
      if (!platform.isWorkspaceTrusted()) return true;
      void browserManager.dispatchKey(message.payload).catch(() => undefined);
      return true;
    }

    if (message.type === 'browserSetAiEnabled') {
      browserAiEnabled = message.payload.enabled;
      for (const mgr of browserManagers.values()) {
        mgr.setAiEnabled(message.payload.enabled);
      }
      if (message.payload.enabled) {
        void ensureBrowserMcpReady().then(() => {
          deps.onBrowserAiToggled();
        });
      } else {
        deps.onBrowserAiToggled();
      }
      return true;
    }

    if (message.type === 'browserClearConsole') {
      browserManager.clearConsole();
      return true;
    }

    if (message.type === 'browserClearNetwork') {
      browserManager.clearNetwork();
      return true;
    }

    if (message.type === 'browserGetNetworkBody') {
      void (async () => {
        const res = await browserManager.getNetworkBody(message.payload.requestId);
        post({ type: 'browserNetworkBody', payload: res });
      })();
      return true;
    }

    if (message.type === 'browserInspectAt') {
      if (!platform.isWorkspaceTrusted()) return true;
      void (async () => {
        const isSelect = Boolean(message.payload.select);
        const element = await browserManager.inspectAt(message.payload.x, message.payload.y, isSelect);
        post({
          type: 'browserInspectResult',
          payload: {
            mode: isSelect ? (message.payload.intent === 'annotate' ? 'annotate' : 'select') : 'hover',
            ...(element ? { element } : {}),
          },
        });
      })();
      return true;
    }

    if (message.type === 'browserSelectElement') {
      if (!platform.isWorkspaceTrusted()) return true;
      void (async () => {
        const implicit = Boolean(message.payload.implicit);
        const element = await browserManager.selectElement(
          message.payload.selector,
          message.payload.scrollIntoView,
          implicit,
        );
        post({
          type: 'browserInspectResult',
          payload: {
            mode: 'select',
            ...(element ? { element } : {}),
            ...(implicit ? { implicit: true } : {}),
          },
        });
      })();
      return true;
    }

    if (message.type === 'browserClearSelection') {
      if (!platform.isWorkspaceTrusted()) return true;
      browserManager.clearSelectedElement();
      return true;
    }

    if (message.type === 'browserEditElementStyle') {
      if (!platform.isWorkspaceTrusted()) return true;
      void (async () => {
        const element = await browserManager.editElementStyle(
          message.payload.selector,
          message.payload.property,
          message.payload.value,
        );
        if (element) {
          post({ type: 'browserInspectResult', payload: { mode: 'select', element } });
        }
      })();
      return true;
    }

    if (message.type === 'browserGetDomChildren') {
      if (!platform.isWorkspaceTrusted()) return true;
      void (async () => {
        const res = await browserManager.getDomChildren(message.payload.selector);
        post({
          type: 'browserDomChildren',
          payload: {
            selector: message.payload.selector,
            children: res.children,
            ...(res.hasMore ? { hasMore: true } : {}),
          },
        });
      })();
      return true;
    }

    if (message.type === 'browserHoverElement') {
      if (!platform.isWorkspaceTrusted()) return true;
      void (async () => {
        const element = await browserManager.hoverElement(message.payload.selector);
        post({
          type: 'browserInspectResult',
          payload: { mode: 'hover', ...(element ? { element } : {}) },
        });
      })();
      return true;
    }

    if (message.type === 'browserDeleteElement') {
      if (!platform.isWorkspaceTrusted()) return true;
      void (async () => {
        const element = await browserManager.deleteElement(message.payload.selector);
        if (element) {
          post({ type: 'browserInspectResult', payload: { mode: 'select', element } });
        }
      })();
      return true;
    }

    if (message.type === 'browserSearchDom') {
      if (!platform.isWorkspaceTrusted()) return true;
      void (async () => {
        const element = await browserManager.searchDom(message.payload.query);
        if (element) {
          post({ type: 'browserInspectResult', payload: { mode: 'select', element } });
        }
      })();
      return true;
    }

    if (message.type === 'browserFindInPage') {
      if (!platform.isWorkspaceTrusted()) return true;
      void (async () => {
        const res = await browserManager.findInPage(message.payload);
        post({ type: 'browserFindInPageResult', payload: res });
      })();
      return true;
    }

    if (message.type === 'browserCaptureElementScreenshot') {
      if (!platform.isWorkspaceTrusted()) return true;
      void (async () => {
        try {
          const captured = await browserManager.captureElementScreenshot(message.payload.rect);
          post({
            type: 'browserElementScreenshot',
            payload: captured
              ? { requestId: message.payload.requestId, data: captured.data, mediaType: captured.mediaType }
              : { requestId: message.payload.requestId, error: 'capture_unavailable' },
          });
        } catch (error) {
          post({
            type: 'browserElementScreenshot',
            payload: {
              requestId: message.payload.requestId,
              error: error instanceof Error ? error.message : String(error),
            },
          });
        }
      })();
      return true;
    }

    if (message.type === 'browserEvalConsole') {
      if (!platform.isWorkspaceTrusted()) return true;
      void browserManager.evalConsole(message.payload.expression, message.payload.selectedSelector);
      return true;
    }

    if (message.type === 'browserGetConsoleObject') {
      void (async () => {
        const res = await browserManager.getConsoleObject(message.payload.objectId);
        post({
          type: 'browserConsoleObject',
          payload: { requestId: message.payload.requestId, ...res },
        });
      })();
      return true;
    }

    if (message.type === 'browserConsoleComplete') {
      if (!platform.isWorkspaceTrusted()) return true;
      void (async () => {
        const res = await browserManager.completeConsole(message.payload.expression, message.payload.selectedSelector);
        post({
          type: 'browserConsoleCompletions',
          payload: { requestId: message.payload.requestId, ...res },
        });
      })();
      return true;
    }

    if (message.type === 'browserSetConsoleOptions') {
      if (!platform.isWorkspaceTrusted()) return true;
      browserManager.setConsoleOptions({ preserveLog: message.payload.preserveLog });
      return true;
    }

    if (message.type === 'browserClipboard') {
      if (!platform.isWorkspaceTrusted()) return true;
      void (async () => {
        const { action, text } = message.payload;
        if (action === 'copy' || action === 'cut') {
          const copied = await browserManager.copySelection(action === 'cut');
          if (copied) {
            await platform.writeClipboard(copied).catch(() => undefined);
            post({ type: 'browserClipboardData', payload: { text: copied } });
          }
        } else if (action === 'paste') {
          const toInsert = text !== undefined ? text : ((await platform.readClipboard?.().catch(() => '')) ?? '');
          if (toInsert) {
            await browserManager.pasteText(toInsert);
          }
        } else if (action === 'selectAll') {
          await browserManager.selectAll();
        }
      })();
      return true;
    }

    if (message.type === 'browserRequestFrame') {
      if (message.payload.tabId) {
        activeBrowserTabId = message.payload.tabId;
      }
      const targetTabId = message.payload.tabId ?? activeBrowserTabId;
      const target = getOrCreateBrowser(targetTabId);
      if (target.isAiEnabled() && !browserMcpServer.url) {
        void ensureBrowserMcpReady();
      }
      void target.refreshAvailable();
      post({
        type: 'browserState',
        tabId: targetTabId,
        payload: { ...target.getState(), chromeRelay: buildChromeRelayState() },
      });
      const frame = target.getLastFrame();
      if (frame) {
        post({ type: 'browserFrame', tabId: targetTabId, payload: frame });
      }
      return true;
    }

    if (message.type === 'browserFrameAck') {
      browserManager.ackFrame(message.payload.timestamp);
      return true;
    }

    if (message.type === 'setChromeRelayEnabled') {
      if (message.payload.enabled && !platform.isWorkspaceTrusted()) {
        post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
        return true;
      }
      chromeRelayEnabled = message.payload.enabled;
      void platform.globalState.update(CHROME_RELAY_ENABLED_KEY, chromeRelayEnabled);
      if (chromeRelayEnabled) {
        void startChromeRelay().then(() => {
          if (!chromeRelayError) {
            post({ type: 'toast', payload: { level: 'info', text: t('chromeRelay.enabled') } });
          }
        });
      } else {
        chromeRelayError = undefined;
        void chromeRelayBridge.stop().then(() => {
          pushChromeRelayState();
          post({ type: 'toast', payload: { level: 'info', text: t('chromeRelay.disabled') } });
        });
      }
      return true;
    }

    if (message.type === 'regenerateChromeRelayToken') {
      if (!platform.isWorkspaceTrusted()) {
        post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
        return true;
      }
      void (async () => {
        try {
          await chromeRelayBridge.regenerateToken();
          chromeRelayError = undefined;
          pushChromeRelayState();
          post({ type: 'toast', payload: { level: 'info', text: t('chromeRelay.tokenRegenerated') } });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          chromeRelayError = msg;
          pushChromeRelayState();
          post({ type: 'toast', payload: { level: 'error', text: msg } });
        }
      })();
      return true;
    }

    if (message.type === 'openChromeExtensionFolder') {
      const extPath = resolveChromeExtensionPath(true);
      if (!extPath) {
        post({ type: 'toast', payload: { level: 'error', text: t('chromeRelay.extensionFolderMissing') } });
        return true;
      }
      const openPromise = platform.openLocalFolder
        ? platform.openLocalFolder(extPath)
        : platform.openExternal(pathToFileURL(extPath).toString());
      void openPromise
        .catch(() => false)
        .then(async (opened) => {
          if (opened) {
            post({
              type: 'toast',
              payload: { level: 'info', text: t('chromeRelay.extensionFolderOpened', extPath) },
            });
            return;
          }
          await platform.writeClipboard(extPath).catch(() => undefined);
          post({
            type: 'toast',
            payload: { level: 'info', text: extPath },
          });
        });
      return true;
    }

    return false;
  };

  return {
    terminalManager,
    get browserManager() {
      return activeBrowser();
    },
    browserMcpServer,
    getBrowserMcpBridgePath: () => browserMcpBridgePath,
    ensureBrowserMcpReady,
    listBrowsers,
    resolveBrowserForSession,
    closeBrowserTab,
    getBrowserState: () => ({ ...activeBrowser().getState(), chromeRelay: buildChromeRelayState() }),
    getChromeRelayState: () => buildChromeRelayState(),
    chromeRelayBridge,
    getPortsState: () => portsAggregator.getState(),
    handleMessage,
    dispose: async () => {
      unsubscribeChromeRelay();
      await chromeRelayBridge.stop().catch(() => undefined);
      portsAggregator.dispose();
      await terminalManager.flushScrollback().catch(() => undefined);
      terminalManager.dispose();
      await browserMcpServer.stop();
      sessionToTabId.clear();
      tabOwnerSession.clear();
      const all = [...browserManagers.values()];
      browserManagers.clear();
      await Promise.all(all.map((mgr) => mgr.dispose().catch(() => undefined)));
    },
  };
}
