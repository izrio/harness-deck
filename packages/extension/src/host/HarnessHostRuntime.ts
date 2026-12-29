/**
 * 核心宿主运行时（HarnessHostRuntime）：与具体 IDE（VS Code / JetBrains）完全解耦的编排中枢。
 *
 * 统一管理：
 * - 多底层生命周期（DeepSeek dsh、Claude Code、Pi、ZCode 与自定义 ACP 代理）及命令路径/版本缓存
 * - 第三方服务商配置、密钥状态同步与本机回环代理（ProviderProxy）
 * - Agent Skills 与统一 MCP 服务器扫描/安装/注入
 * - 工作台五模块协调器（WorkbenchHub）与后台隔离任务执行器（UnattendedRunner）
 * - 系统通知调度（NotificationDispatcher）与全部 16 个宿主命令
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import {
  filterUnexpiredSessions,
  type BackendChannelBinding,
  type BackendsState,
  type CliInstallStatus,
  type ClientSurface,
  type CommandView,
  type ContextDetail,
  type ExtensionsState,
  type HostSnapshot,
  type HostToWebview,
  type Item,
  type McpServerConfig,
  type ModelState,
  type OrchestrationBriefingView,
  type PermissionState,
  type ProjectsState,
  type RecentProject,
  type RemoteQuickTunnelView,
  type RemoteRelayView,
  type RemoteRouteKind,
  type RemoteScope,
  type RemoteState,
  type RepoWorktreeConfigSummary,
  type RuntimeStatus,
  type SessionListItem,
  type SubSessionView,
  type TabsState,
  type WebviewToHost,
  type WorkbenchModule,
  type WorkbenchState,
} from '@harness-deck/shared';
import { listTurnCheckpoints } from '../git/CheckpointManager.ts';
import { HaloDaemonRuntimeBridge } from '../daemon/RuntimeBridge.ts';
import { createAcpBackend } from '../backend/acp.ts';
import { createClaudeBackend } from '../backend/claude.ts';
import { createCodebuddyBackend } from '../backend/codebuddy.ts';
import { createCodexBackend } from '../backend/codex.ts';
import { createDshBackend } from '../backend/dsh.ts';
import { processEnvWithProxy, type BackendHost } from '../backend/host.ts';
import { createPiBackend } from '../backend/pi.ts';
import {
  CLAUDE_PROFILE,
  DSH_PROFILE,
  builtinProfiles,
  parseProfiles,
  type BuiltinHintId,
} from '../backend/profiles.ts';
import type { BackendProfile, RunningBackend } from '../backend/types.ts';
import { createZcodeBackend } from '../backend/zcode.ts';
import { getCliInstallStatus, installHaloCli, uninstallHaloCli } from '../cli/cliInstaller.ts';
import { ControlPlaneServer } from '../cli/controlPlaneServer.ts';
import { cleanupStaleLaunchFiles } from '../extensions/mcpService.ts';
import { PluginRegistry } from '../extensions/pluginRegistry.ts';
import { WorkbenchHub } from '../hub/WorkbenchHub.ts';
import {
  AgentOrchestrationMcpServer,
  ensureAgentsMcpBridgeScript,
  type AgentOrchestrationParentContext,
} from '../orchestration/AgentOrchestrationMcpServer.ts';
import { SubSessionOrchestrator } from '../orchestration/SubSessionOrchestrator.ts';
import { applyBriefingResolutions, computeExecutionRounds, planBriefing } from '../orchestration/BriefingPlanner.ts';
import { formatStandingOrdersPrompt } from '../orchestration/FormationPresets.ts';
import { getLocale, resolveLocale, setLocale, t, type HostMessageKey } from '../i18n.ts';
import { KeepAwakeManager } from '../runtime/KeepAwakeManager.ts';
import { NotificationDispatcher } from '../notifications/NotificationService.ts';
import {
  allocateWorktreePortOffset,
  buildProjectsState,
  createProjectWorktree,
  getWorktreePortOffset,
  listGitWorktrees,
  normalizeProjectPath,
  parseProjectConfigs,
  parseRecentProjects,
  projectBaseName,
  recordRecentProject,
  releaseWorktreePortOffset,
  removeProjectWorktree,
  removeRecentProjectFromList,
} from '../projects/ProjectService.ts';
import { loadRepoWorktreeConfig, mergeWorktreeConfigs } from '../projects/worktreeConfigParser.ts';
import { rewritePathPrefix } from '../projects/SessionRelocationService.ts';
import { detectRemoteForge, fetchIssueOrPrContext } from '../sourceControl/prWorkflowService.ts';
import {
  antigravityAccountIsolationPaths,
  clearCodebuddyDiskAuth,
  removeIsolatedAccountData,
} from '../accounts/AccountIsolation.ts';
import {
  accountApiKeySecretKey,
  accountCookieSecretKey,
  accountSlotSecretKey,
  isSystemAccountId,
  parseAccountsSetting,
  parseBackendChannelsSetting,
} from '../accounts/AccountStore.ts';
import { pruneDeletedReferencesFromProfiles } from '../accounts/SceneProfileStore.ts';
import {
  parseProvidersSetting,
  providerPoolSecretKey,
  providerSecretKey,
  pruneProviderFromRoutingGroups,
} from '../providers/ProviderStore.ts';
import { clearQuotaCacheFor, quotaProviderFor, type QuotaServiceOptions } from '../quota/provider.ts';
import { isWslEnvironment } from '../runtime/wsl.ts';
import { redactSecrets } from '../util/redact.ts';
import { UnifiedTabsModel } from '../vm/UnifiedTabs.ts';
import type { WorkbenchWithSummary } from '../vm/EditorContext.ts';
import {
  createAccountsMessageHandler,
  isAccountReferencedByRunningBackend,
  runSetBackendChannel,
  type AccountsHandlersDeps,
} from './modules/accountsHandlers.ts';
import { createAccountsProvidersModule } from './modules/accountsProvidersModule.ts';
import { createBackendEnvModule } from './modules/backendEnvModule.ts';
import { createBackendHostForProfile } from './modules/backendHostFactory.ts';
import { createCloudProxyModule, type CloudProxyModule } from './modules/cloudProxyModule.ts';
import { createCircleModule, type CircleModule } from './modules/circleModule.ts';
import { createExtensionsModule, type ExtensionsModule } from './modules/extensionsModule.ts';
import {
  createGatewayGovernanceModule,
  type GatewayGovernanceModule,
} from './modules/gatewayGovernanceModule.ts';
import { createHostCommandExecutor } from './modules/hostCommandsModule.ts';
import { createMemoryModule, type MemoryModule } from './modules/memoryModule.ts';
import { createPreferencesModule } from './modules/preferencesModule.ts';
import {
  createProjectsTurnsMessageHandler,
  loadRepoConfigsForProjects,
} from './modules/projectsTurnsHandlers.ts';
import { createProvidersMessageHandler } from './modules/providersHandlers.ts';
import { createQuotaHandler } from './modules/quotaModule.ts';
import { createRemoteAccessModule, type RemoteAccessModule } from './modules/remoteAccessModule.ts';
import { createRemoteStorageModule } from './modules/remoteStorageModule.ts';
import { registerHostSettingsWatcher } from './modules/settingsWatcher.ts';
import { createTerminalBrowserModule } from './modules/terminalBrowserModule.ts';
import { createHostUnattendedRunner } from './modules/unattendedRunnerFactory.ts';
import { createWorkspaceFilesModule } from './modules/workspaceFilesModule.ts';
import { ClientHub, UNICAST_HOST_MESSAGE_TYPES } from './ClientHub.ts';
import type { HostCommandId, HostPlatform } from './HostPlatform.ts';
import { CommandReceipts } from './receipts.ts';
import type { TailscaleExec } from '../remote/TailscaleService.ts';
import { isSchedulerLockHeld, schedulerLockPath } from '../sidecar/schedulerLock.ts';

const FOLDER_KEY = 'harnessDeck.folder';
const BACKEND_KEY = 'harnessDeck.backend';
const RECENT_PROJECTS_KEY = 'harnessDeck.recentProjects';
const SESSION_REGISTRY_KEY = 'harnessDeck.hub.sessionRegistry';
const UNIFIED_TABS_KEY = 'harnessDeck.unifiedTabs';
const WARM_CATALOG_CACHE_KEY = 'harnessDeck.warmCatalogCache';
/** 改名前保存的键：读取时兼容，写入只写新键。 */
const LEGACY_FOLDER_KEY = 'dsh.folder';
const LEGACY_BACKEND_KEY = 'dsh.backend';

interface CachedBackendCatalog {
  readonly models?: ModelState;
  readonly permissions?: PermissionState;
}

interface QueuedColdSend {
  readonly id: string;
  readonly message: Extract<WebviewToHost, { type: 'sendMessage' }>;
  readonly createdAt: number;
  readonly sessionKey: string;
  readonly tabKey?: string;
}

function isBlockingRuntimeStatus(status: RuntimeStatus): boolean {
  return (
    status.kind === 'failed' ||
    status.kind === 'notInstalled' ||
    status.kind === 'unsupportedVersion' ||
    status.kind === 'untrusted'
  );
}

function supportsCrossWorkspaceSingleProcess(kind: BackendProfile['kind']): boolean {
  // Codex / ACP / dsh 每次新建或恢复会话都会显式传入 cwd，单进程可按账号/渠道跨项目复用，无需切项目就重起整个底层进程
  return kind === 'acp' || kind === 'codex' || kind === 'dsh';
}

const BUILTIN_HINTS: Readonly<Record<BuiltinHintId, HostMessageKey>> = {
  pi: 'pi.hint',
  'pi-sign-in': 'pi.signIn',
  codebuddy: 'codebuddy.hint',
  'codebuddy-sign-in': 'codebuddy.signIn',
  claude: 'claude.hint',
  'claude-sign-in': 'claude.signIn',
  codex: 'codex.hint',
  'codex-sign-in': 'codex.signIn',
  opencode: 'acp.opencodeHint',
  'opencode-sign-in': 'acp.opencodeSignIn',
  antigravity: 'acp.antigravityHint',
  'antigravity-sign-in': 'acp.antigravitySignIn',
  zcode: 'zcode.hint',
  'zcode-sign-in': 'zcode.signIn',
};

const WORKBENCH_MESSAGE_TYPES: ReadonlySet<WebviewToHost['type']> = new Set([
  'openWorkbenchPanel',
  'refreshArtifacts',
  'importArtifacts',
  'renameArtifact',
  'deleteArtifact',
  'deleteArtifacts',
  'restoreArtifact',
  'restoreArtifacts',
  'eraseArtifact',
  'eraseArtifacts',
  'emptyArtifactsTrash',
  'markArtifactSeen',
  'readArtifactPreview',
  'refreshSourceControl',
  'openSourceControlDiff',
  'sourceControlCommit',
  'sourceControlPush',
  'sourceControlCreatePr',
  'sourceControlStageFile',
  'sourceControlUnstageFile',
  'sourceControlStageAll',
  'sourceControlUnstageAll',
  'sourceControlDiscardFile',
  'sourceControlDiscardAll',
  'sourceControlStageHunk',
  'sourceControlDiscardHunk',
  'sourceControlCheckoutBranch',
  'sourceControlCreateBranch',
  'sourceControlRenameBranch',
  'sourceControlDeleteBranch',
  'sourceControlMergeBranch',
  'sourceControlRebaseBranch',
  'sourceControlPull',
  'sourceControlFetch',
  'sourceControlContinueOp',
  'sourceControlAbortOp',
  'sourceControlResolveConflict',
  'sourceControlSetDiffMode',
  'sourceControlSetDiffBaseRef',
  'sourceControlFetchCiLogs',
  'sourceControlFetchPrReviews',
  'sourceControlFetchLog',
  'sourceControlFetchCommitDetail',
  'sourceControlOpenCommitFileDiff',
  'sourceControlCherryPick',
  'sourceControlRevertCommit',
  'sourceControlResetToCommit',
  'sourceControlStashSave',
  'sourceControlStashApply',
  'sourceControlStashPop',
  'sourceControlStashDrop',
  'sourceControlFetchStashDetail',
  'sourceControlOpenStashFileDiff',
  'sourceControlGenerateCommitMessage',
  'sourceControlGeneratePrDraft',
  'sourceControlSettlePr',
  'markUnreadRead',
  'upsertSchedule',
  'toggleSchedule',
  'deleteSchedule',
  'runScheduleNow',
  'cancelScheduleRun',
  'markScheduleRunRead',
  'testAutomationEvent',
  'upsertAgent',
  'deleteAgent',
  'startAgentSession',
  'delegateToAgent',
  'startProjectSession',
  'openProjectSession',
  'deleteProjectSession',
]);

export interface HarnessHostRuntime {
  handleWebviewMessage(message: WebviewToHost, clientId?: string): void;
  registerIdeClient?(clientId: string, send: (message: HostToWebview) => void): () => void;
  onViewVisible(): void;
  onWorkspaceChanged(): void;
  /** 宿主（如 VS Code 内置 Git 扩展）检测到外部仓库 HEAD / 分支变化时通知立即同步。 */
  onExternalGitChanged?(): void;
  executeCommand(cmd: HostCommandId): Promise<void>;
  getRemoteState?(): RemoteState;
  generateRemotePairing?(options?: { readonly scope?: RemoteScope; readonly routeKind?: RemoteRouteKind }): Promise<RemoteState>;
  updateRemoteConfig?(patch: {
    readonly selectedHost?: string;
    readonly scope?: RemoteScope;
    readonly tunnelUrl?: string;
  }): Promise<RemoteState>;
  setQuickTunnelEnabled?(enabled: boolean): Promise<RemoteQuickTunnelView>;
  updateRemoteRelayConfig?(patch: {
    readonly serverUrl?: string;
    readonly tunnelId?: string;
    readonly token?: string;
  }): Promise<{ readonly ok: true; readonly state: RemoteState } | { readonly ok: false; readonly error: string }>;
  setRemoteRelayEnabled?(enabled: boolean): Promise<RemoteRelayView>;
  configureTailscaleServe?(
    enabled: boolean,
  ): Promise<{ readonly ok: boolean; readonly manualCommand: string; readonly error?: string }>;
  dispose(): Promise<void>;
}

export interface HarnessHostRuntimeOptions {
  readonly createBackend?: (profile: BackendProfile, host: BackendHost) => RunningBackend;
  readonly remotePort?: number;
  readonly remoteBindHost?: string;
  readonly remoteStaticToken?: string;
  readonly remoteStaticScope?: RemoteScope;
  readonly tailscaleExec?: TailscaleExec;
  readonly fetchImpl?: typeof fetch;
  readonly runAntigravityUsageCli?: QuotaServiceOptions['runCliUsage'];
  readonly disableControlPlane?: boolean;
  readonly controlPlaneDiscoveryFile?: string;
  readonly controlPlaneToken?: string;
}

export function createHarnessHostRuntime(
  platform: HostPlatform,
  runtimeOptions: HarnessHostRuntimeOptions = {},
): HarnessHostRuntime {
  const disposers: (() => void)[] = [];
  let runtimeDisposed = false;

  const applyLocale = (): void =>
    setLocale(resolveLocale(platform.envLanguage(), platform.settings.get<string>('ui.language', 'auto')));
  applyLocale();

  const log = (line: string): void => platform.log(redactSecrets(line));
  const runtimeLog = (line: string, stream: 'stdout' | 'stderr'): void =>
    platform.runtimeLog(redactSecrets(line), stream);

  const clientRequestContext = new AsyncLocalStorage<{
    readonly clientId: string;
    readonly surface: ClientSurface;
    readonly scope?: RemoteScope;
    readonly unicastSnapshot?: boolean;
  }>();

  let updateStatusBarRef: () => void = () => undefined;
  let remoteAccessRef: RemoteAccessModule | undefined;
  let cloudProxyRef: CloudProxyModule | undefined;
  let extensionsModuleRef: ExtensionsModule | undefined;
  let gatewayGovernanceRef: GatewayGovernanceModule | undefined;
  let circleModuleRef: CircleModule | undefined;
  const pluginRegistry = new PluginRegistry(platform.globalState, {
    secrets: platform.secrets,
    userPluginsDir: join(homedir(), '.halo', 'plugins'),
  });
  let cachedCliStatus: CliInstallStatus | undefined;
  let lastBaseCommands: readonly CommandView[] = [];
  let repoConfigsCache: Record<string, RepoWorktreeConfigSummary> = {};
  let repoConfigsLoadSeq = 0;
  let repoConfigsCacheJson = '{}';
  let controlPlaneServer: ControlPlaneServer | undefined;

  const expandPluginSlashCommand = (rawText: string): string => {
    const trimmed = rawText.trim();
    const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/u.exec(trimmed);
    if (!match) return rawText;
    const cmdName = match[1]!.toLowerCase();
    const trailingArgs = (match[2] ?? '').trim();
    const enabled = pluginRegistry.getEnabledCommands();
    const hit = enabled.find((cmd) => cmd.name.trim().replace(/^\/+/u, '').toLowerCase() === cmdName);
    if (!hit || !hit.prompt.trim()) return rawText;
    if (hit.prompt.includes('$ARGUMENTS')) {
      return hit.prompt.replace(/\$ARGUMENTS/gu, trailingArgs);
    }
    return trailingArgs ? `${hit.prompt}\n\n${trailingArgs}` : hit.prompt;
  };

  const removeWorktreeWithLifecycleHooks = async (
    targetPath: string,
    options?: { readonly force?: boolean },
  ): Promise<{ readonly mainRepoPath: string }> => {
    const target = normalizeProjectPath(targetPath) || targetPath;
    const worktrees = await listGitWorktrees(target).catch(() => []);
    const mainPath = worktrees[0]?.path ?? target;
    const mainRepoSummary = await loadRepoWorktreeConfig(mainPath).catch(() => undefined);
    const fallbackSummary = mainRepoSummary ? undefined : await loadRepoWorktreeConfig(target).catch(() => undefined);
    const configs = parseProjectConfigs(platform.settings.get<unknown>('projects', {}));
    const normMain = normalizeProjectPath(mainPath) || mainPath;
    const merged = mergeWorktreeConfigs((mainRepoSummary ?? fallbackSummary)?.config, configs[normMain] ?? configs[target]);
    const archiveCommands = merged.archiveCommands ?? [];
    const portOffset = getWorktreePortOffset(platform.globalState, target);
    const httpProxy = platform.settings.getHttpProxy();
    const { mainRepoPath } = await removeProjectWorktree({
      worktreePath: target,
      ...(options?.force !== undefined ? { force: options.force } : {}),
      ...(archiveCommands.length > 0 ? { archiveCommands } : {}),
      ...(portOffset !== undefined ? { portOffset } : {}),
      ...(httpProxy ? { httpProxy } : {}),
      log,
    });
    await releaseWorktreePortOffset(platform.globalState, target);
    const nextRecent = removeRecentProjectFromList(readRecentProjects(), target);
    await platform.globalState.update(RECENT_PROJECTS_KEY, nextRecent);
    hub?.removeProjectSessions(target);
    if (normalizeProjectPath(target) === normalizeProjectPath(workspacePath)) {
      await switchWorkspace(mainRepoPath);
    } else {
      pushProjects();
    }
    return { mainRepoPath };
  };

  const mergePluginCommands = (baseCommands: readonly CommandView[]): readonly CommandView[] => {
    const enabled = pluginRegistry.getEnabledCommands();
    if (enabled.length === 0) return baseCommands;
    const seen = new Set(baseCommands.map((c) => c.name.trim().toLowerCase()));
    const merged: CommandView[] = [...baseCommands];
    for (const cmd of enabled) {
      const normalized = cmd.name.trim().toLowerCase();
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      merged.push({
        name: cmd.name,
        description: cmd.description,
        ...(cmd.hint ? { hint: cmd.hint } : {}),
        source: 'plugin',
      });
    }
    return merged;
  };
  let startIfNeededRef: () => void = () => undefined;
  let checkGitStateNowRef: () => void = () => undefined;
  let onDirtyClientVisibleRef: (clientId: string) => void = () => undefined;
  let activeWorkspacePathRef: () => string | undefined = () => undefined;
  let forwardOpenFileToActiveRef: (message: WebviewToHost) => boolean = () => false;
  let readRecentProjectsRef: () => readonly RecentProject[] = () => [];
  let reloadActiveIfExtensionsChangedRef: () => void = () => undefined;
  let refreshSourceControlRef: () => void = () => undefined;
  let orchestratorRef: SubSessionOrchestrator | undefined;
  let memoryModuleRef: MemoryModule | undefined;
  let keepAwakeRef: KeepAwakeManager | undefined;
  let syncKeepAwakeOwnersRef: () => void = () => undefined;
  let currentMemorySessionKeyRef: () => string = () => '';
  type StoredPendingBriefing = OrchestrationBriefingView & {
    readonly projectPath: string;
    readonly parentKey: string;
    readonly parentBackendId: string;
    readonly parentPermission?: string;
  };
  let pendingBriefing: StoredPendingBriefing | undefined;
  const toBriefingView = (b: StoredPendingBriefing | undefined): OrchestrationBriefingView | undefined => {
    if (!b) return undefined;
    const { projectPath: _p, parentKey: _pk, parentBackendId: _pb, parentPermission: _pp, ...view } = b;
    return view;
  };
  let agentsMcpServerRef: AgentOrchestrationMcpServer | undefined;
  let agentsMcpBridgePathRef: string | undefined;
  let ensureAgentsMcpReadyRef: () => Promise<void> = async () => undefined;

  const currentRemoteState = (): RemoteState | undefined => remoteAccessRef?.currentState();

  const clientHub = new ClientHub({
    hostKind: platform.hostKind,
    postToIde: (message) => platform.postToWebview(message),
    isIdeVisible: () => platform.isWebviewVisible(),
    onRemoteClientsChanged: () => {
      updateStatusBarRef();
      if (clientHub.remoteClientCount() > 0) {
        startIfNeededRef();
        checkGitStateNowRef();
      }
      const remoteState = currentRemoteState();
      if (remoteState) {
        clientHub.broadcastIde({ type: 'remote', payload: remoteState });
      }
    },
    onClientVisible: (dirtyClientId) => {
      checkGitStateNowRef();
      if (dirtyClientId) {
        onDirtyClientVisibleRef(dirtyClientId);
      }
    },
  });

  const isAnyClientVisible = (): boolean => clientHub.isAnyClientVisible();

  const processEnv = (extra: Readonly<Record<string, string | undefined>> = {}): Record<string, string | undefined> =>
    processEnvWithProxy(extra, platform.settings.getHttpProxy());

  // 常驻 Rust `halo-daemon` 隔离与原生 PTY 底座（后台惰性拉起，无二进制时自动无感降级到 Node）
  const daemonBridge = new HaloDaemonRuntimeBridge({
    ...(platform.extensionDir ? { extensionDir: platform.extensionDir } : {}),
    getHttpProxy: () => platform.settings.getHttpProxy(),
    log,
  });
  void daemonBridge.ensureStarted();

  let workspacePathRef = (): string => '';

  const post = (message: HostToWebview): void => {
    if (cloudProxyRef?.shouldSuppressLocalPost(message)) {
      return;
    }
    const remoteState = message.type === 'snapshot' && message.payload.remote === undefined ? currentRemoteState() : undefined;
    const outgoing: HostToWebview =
      message.type === 'snapshot'
        ? {
            type: 'snapshot',
            payload: {
              ...message.payload,
              ...(message.payload.hostKind === undefined ? { hostKind: platform.hostKind } : {}),
              ...(remoteState ? { remote: remoteState } : {}),
              ...(message.payload.remoteStorages === undefined ? { remoteStorages: remoteStorageModule.buildState() } : {}),
            },
          }
        : message;

    const ctx = clientRequestContext.getStore();
    if (ctx) {
      if (outgoing.type === 'snapshot' && ctx.unicastSnapshot) {
        clientHub.sendTo(ctx.clientId, outgoing);
        return;
      }
      if (outgoing.type === 'switchWorkbenchModule' && ctx.unicastSnapshot) {
        clientHub.sendTo(ctx.clientId, outgoing);
        return;
      }
      if (UNICAST_HOST_MESSAGE_TYPES.has(outgoing.type)) {
        clientHub.sendTo(ctx.clientId, outgoing);
        return;
      }
    }
    const shouldObserveImBots =
      outgoing.type === 'snapshot' ||
      outgoing.type === 'items' ||
      outgoing.type === 'session' ||
      outgoing.type === 'interactions';
    if (shouldObserveImBots && remoteAccessRef) {
      const channels = remoteAccessRef.imBotManager.getState().channels;
      const anyBotActive =
        channels.wecom.enabled ||
        channels.feishu.enabled ||
        channels.dingtalk.enabled ||
        channels.telegram.enabled ||
        channels.wecom.status === 'connected' ||
        channels.feishu.status === 'connected' ||
        channels.dingtalk.status === 'connected' ||
        channels.telegram.status === 'connected' ||
        channels.wecom.status === 'connecting' ||
        channels.feishu.status === 'connecting' ||
        channels.dingtalk.status === 'connecting' ||
        channels.telegram.status === 'connecting';
      if (anyBotActive) {
        remoteAccessRef.observeHostMessage(outgoing);
      }
    }
    clientHub.broadcast(outgoing);
  };

  const remoteStorageModule = createRemoteStorageModule({
    platform,
    post,
    getWorkspacePath: () => workspacePathRef(),
    getClientSurface: () => clientRequestContext.getStore()?.surface,
    processEnv,
    ...(runtimeOptions.fetchImpl ? { fetchImpl: runtimeOptions.fetchImpl } : {}),
    onCancelMcpOAuth: () => extensionsModuleRef?.cancelActiveOAuth(),
  });

  const workspaceFilesModule = createWorkspaceFilesModule({
    platform,
    clientHub,
    post,
    log,
    getWorkspacePath: () => workspacePathRef(),
    getActiveWorkspacePath: () => activeWorkspacePathRef(),
    getClientRequest: () => clientRequestContext.getStore(),
    forwardOpenFileToActive: (message) => forwardOpenFileToActiveRef(message),
    refreshSourceControl: () => refreshSourceControlRef(),
    ...(runtimeOptions.fetchImpl ? { fetchImpl: runtimeOptions.fetchImpl } : {}),
  });
  const { mobileAwareWorkbench, sendInlineFile, sendInlineDiff } = workspaceFilesModule;
  const rawPlatformWorkbench = platform.workbench as WorkbenchWithSummary;
  const summaryAwareWorkbench: WorkbenchWithSummary =
    typeof rawPlatformWorkbench.activeEditorSummary === 'function'
      ? {
          ...mobileAwareWorkbench,
          activeEditorSummary: () => (platform.workbench as WorkbenchWithSummary).activeEditorSummary?.(),
        }
      : mobileAwareWorkbench;

  const terminalBrowserModule = createTerminalBrowserModule({
    platform,
    post,
    log,
    getWorkspacePath: () => workspacePathRef(),
    getActiveWorkspacePath: () => activeWorkspacePathRef(),
    readRecentProjects: () => readRecentProjectsRef(),
    onBrowserAiToggled: () => {
      reloadActiveIfExtensionsChangedRef();
      extensionsModuleRef?.push();
    },
  });
  const { terminalManager, browserMcpServer, ensureBrowserMcpReady } = terminalBrowserModule;

  const MAX_SESSION_METADATA_ENTRIES = 128;
  const setBoundedMapEntry = <K, V>(map: Map<K, V>, key: K, value: V): void => {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    while (map.size > MAX_SESSION_METADATA_ENTRIES) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  };
  const checkpointsBySession = new Map<string, readonly number[]>();
  /** 按 `${backendId}:${sessionId}` 锁定每个会话首次绑定的工作区路径，防止切标签后后台检查点误打到其他仓库。 */
  const sessionBoundWorkspace = new Map<string, string>();
  const checkpointKey = (backendId: string, sessionId: string): string => `${backendId}\u0000${sessionId}`;

  const refreshSessionCheckpoints = async (
    cwd: string,
    backendId: string,
    sessionId: string | undefined,
  ): Promise<readonly number[]> => {
    if (!sessionId) return [];
    const key = checkpointKey(backendId, sessionId);
    const boundCwd = sessionBoundWorkspace.get(key) ?? cwd;
    const turns = await listTurnCheckpoints(boundCwd, sessionId);
    setBoundedMapEntry(checkpointsBySession, key, turns);
    post({ type: 'sessionCheckpoints', payload: { sessionId, turns, backendId } });
    return turns;
  };

  // 多根工作区与按项目分组会话：IDE 宿主已打开项目时始终跟随当前 IDE 打开的目录（多根工作区保留上次选中的工作区根），
  // 避免被残留的旧工作区状态劫持；仅无头/空窗口时才回退最近项目
  const isIdeHost = platform.hostKind === 'vscode' || platform.hostKind === 'jetbrains';
  const folders = () => platform.workspaceFolders();
  const ideFolderPaths = (): string[] =>
    folders()
      .map((f) => normalizeProjectPath(f.path))
      .filter((p): p is string => Boolean(p));
  const defaultWorkspacePath = (): string => ideFolderPaths()[0] ?? (normalizeProjectPath(homedir()) || homedir());
  const rawSavedFolder =
    platform.workspaceState.get<string>(FOLDER_KEY) ?? platform.workspaceState.get<string>(LEGACY_FOLDER_KEY);
  const savedFolder = rawSavedFolder ? normalizeProjectPath(rawSavedFolder) : undefined;
  const savedInRecent = savedFolder
    ? parseRecentProjects(platform.globalState.get<unknown>(RECENT_PROJECTS_KEY)).some((r) => r.path === savedFolder)
    : false;
  const matchedFolder = savedFolder ? ideFolderPaths().find((p) => p === savedFolder) : undefined;
  let workspacePath =
    matchedFolder ??
    (isIdeHost && ideFolderPaths().length > 0
      ? defaultWorkspacePath()
      : savedFolder && savedInRecent
        ? savedFolder
        : defaultWorkspacePath());
  workspacePathRef = () => workspacePath;

  const cliInstallerOptions = () => ({
    ...(platform.extensionDir ? { extensionDir: platform.extensionDir } : {}),
    isWsl: isWslEnvironment(),
  });

  const refreshCliStatus = async (): Promise<CliInstallStatus> => {
    const status = await getCliInstallStatus(cliInstallerOptions());
    cachedCliStatus = status;
    return status;
  };

  const broadcastCommands = (): void => {
    post({ type: 'commands', payload: mergePluginCommands(lastBaseCommands) });
  };

  const reloadPluginsForWorkspace = async (dirPath: string): Promise<void> => {
    const wsPluginsDir = dirPath ? join(dirPath, '.halo', 'plugins') : undefined;
    try {
      await pluginRegistry.reload(wsPluginsDir);
      if (runtimeDisposed) return;
      broadcastCommands();
      extensionsModuleRef?.push();
    } catch (error) {
      log(`加载插件失败：${error instanceof Error ? error.message : String(error)}`);
    }
  };

  void reloadPluginsForWorkspace(workspacePath);
  void refreshCliStatus().then((status) => {
    if (!runtimeDisposed) {
      post({ type: 'cliStatus', payload: status });
    }
  }).catch(() => undefined);

  interface ManagedBackend {
    readonly backend: RunningBackend;
    profileSignature: string;
    boundProviderSignature: string;
    extensionsSignature: string;
    modelLabel?: string;
    lastObservedSessionId?: string;
    workspacePath: string;
    poolKey?: string;
    pinnedChannel?: BackendChannelBinding;
    pendingChannelReload?: boolean;
    /** 底层冷启动完成前用户先发出的待发消息队列与最近一次选择，连上后自动 flush。 */
    pendingColdSends?: QueuedColdSend[];
    flushingColdSends?: boolean;
    pendingModelSelection?: Extract<WebviewToHost, { type: 'selectModel' }>['payload'];
    pendingPermissionSelection?: Extract<WebviewToHost, { type: 'selectPermission' }>['payload'];
  }

  /** 冷启动前仍允许在 UI 中先看到上次的模型/权限选项，待底层就绪后无缝覆盖。 */
  const warmCatalogCache = new Map<string, CachedBackendCatalog>();
  const rawWarmCatalog = platform.globalState.get<unknown>(WARM_CATALOG_CACHE_KEY);
  if (rawWarmCatalog && typeof rawWarmCatalog === 'object' && !Array.isArray(rawWarmCatalog)) {
    for (const [k, v] of Object.entries(rawWarmCatalog as Record<string, unknown>)) {
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        warmCatalogCache.set(k, v as CachedBackendCatalog);
      }
    }
  }
  const persistWarmCatalog = (): void => {
    const out: Record<string, CachedBackendCatalog> = {};
    for (const [k, v] of warmCatalogCache.entries()) {
      out[k] = v;
    }
    void platform.globalState.update(WARM_CATALOG_CACHE_KEY, out).catch(() => undefined);
  };
  const rememberWarmCatalog = (
    backendId: string,
    patch: { readonly models?: ModelState; readonly permissions?: PermissionState },
  ): void => {
    const prev = warmCatalogCache.get(backendId) ?? {};
    let changed = false;
    let nextModels = prev.models;
    let nextPermissions = prev.permissions;
    if (patch.models && patch.models.options.length > 0 && !patch.models.needsApiKey) {
      if (prev.models !== patch.models && JSON.stringify(prev.models) !== JSON.stringify(patch.models)) {
        nextModels = patch.models;
        changed = true;
      }
    }
    if (patch.permissions && patch.permissions.options.length > 0) {
      if (prev.permissions !== patch.permissions && JSON.stringify(prev.permissions) !== JSON.stringify(patch.permissions)) {
        nextPermissions = patch.permissions;
        changed = true;
      }
    }
    if (!changed) return;
    warmCatalogCache.set(backendId, {
      ...(nextModels ? { models: nextModels } : {}),
      ...(nextPermissions ? { permissions: nextPermissions } : {}),
    });
    persistWarmCatalog();
  };

  let coldSendSeq = 0;
  /** 尚未创建 active 控制器前收到的冷发消息，待默认底层激活后转交给目标 ManagedBackend。 */
  const preActiveColdSends: QueuedColdSend[] = [];
  let preActiveModelSelection: Extract<WebviewToHost, { type: 'selectModel' }>['payload'] | undefined;
  let preActivePermissionSelection: Extract<WebviewToHost, { type: 'selectPermission' }>['payload'] | undefined;

  const isEntryConnected = (entry: ManagedBackend | undefined): boolean => {
    if (!entry) return false;
    const snap = entry.backend.controller.peekSnapshot?.();
    if (snap) return snap.connection === 'connected';
    return entry.backend.currentStatus().kind === 'connected';
  };

  const coldSendItemsFor = (sends: readonly QueuedColdSend[] | undefined): Item[] =>
    (sends ?? []).map((entry) => ({
      kind: 'user',
      id: entry.id,
      text: entry.message.payload.text,
      ...(entry.message.payload.images?.length
        ? {
            images: entry.message.payload.images.map((img) => ({
              localId: img.localId,
              mediaType: img.mediaType,
              ...(img.name ? { name: img.name } : {}),
            })),
          }
        : {}),
      pending: 'sending',
    }));

  const applyWarmCatalogAndColdOverlay = (
    snap: HostSnapshot,
    backendId: string,
    entry?: ManagedBackend,
  ): HostSnapshot => {
    const cached = warmCatalogCache.get(backendId);
    const pendingModel = entry?.pendingModelSelection ?? preActiveModelSelection;
    const pendingPerm = entry?.pendingPermissionSelection ?? preActivePermissionSelection;
    let models = snap.models;
    if (models.options.length === 0 && !models.needsApiKey && cached?.models && cached.models.options.length > 0) {
      models = cached.models;
    }
    if (pendingModel && models.options.length > 0 && snap.connection !== 'connected') {
      models = { ...models, current: pendingModel };
    }
    let permissions = snap.permissions;
    if (permissions.options.length === 0 && cached?.permissions && cached.permissions.options.length > 0) {
      permissions = cached.permissions;
    }
    if (pendingPerm && permissions.options.length > 0 && snap.connection !== 'connected') {
      permissions = { ...permissions, current: pendingPerm.preset };
    }

    const sends = entry ? entry.pendingColdSends : preActiveColdSends;
    if (!sends || sends.length === 0) {
      if (models === snap.models && permissions === snap.permissions) return snap;
      return { ...snap, models, permissions };
    }
    const curSessionKey = snap.session.id ?? '';
    const curTabKey = unifiedTabs.current?.key;
    const matchingSends = sends.filter((s) =>
      s.tabKey && curTabKey ? s.tabKey === curTabKey : s.sessionKey === curSessionKey,
    );
    if (matchingSends.length === 0) {
      if (models === snap.models && permissions === snap.permissions) return snap;
      return { ...snap, models, permissions };
    }
    const extraItems = coldSendItemsFor(matchingSends);
    const firstSend = matchingSends[0]!;
    return {
      ...snap,
      models,
      permissions,
      session: {
        ...snap.session,
        running: true,
        runningSince: snap.session.runningSince ?? firstSend.createdAt,
      },
      items: [...snap.items, ...extraItems],
    };
  };

  const abortColdSends = (entry: ManagedBackend, notifyFailureText?: string): void => {
    const queued = entry.pendingColdSends?.splice(0) ?? [];
    if (queued.length === 0) return;
    const combinedText = queued
      .map((q) => q.message.payload.text)
      .filter((txt) => txt.trim().length > 0)
      .join('\n\n');
    const restoreTabKey = queued[0]?.tabKey ?? unifiedTabs.current?.key;
    if (combinedText) {
      post({
        type: 'restoreDraft',
        payload: { text: combinedText, ...(restoreTabKey ? { tabKey: restoreTabKey } : {}) },
      });
    }
    if (notifyFailureText) {
      post({ type: 'toast', payload: { level: 'error', text: notifyFailureText } });
    }
    if (active === entry && isAnyClientVisible()) {
      const snap = applyWarmCatalogAndColdOverlay(
        withUnifiedTabs(entry.backend.controller.snapshot()),
        entry.backend.profile.id,
        entry,
      );
      lastPostedTabsJson = JSON.stringify(snap.tabs);
      post({ type: 'snapshot', payload: snap });
    }
  };

  const withAutoMemory = (
    msg: Extract<WebviewToHost, { type: 'sendMessage' }>,
    sessionKey?: string,
  ): Extract<WebviewToHost, { type: 'sendMessage' }> => {
    const text = msg.payload.text;
    const trimmedStart = text.trimStart();
    // 跳过已注入记忆块（防重入）或仍以 `/` 开头的系统斜杠命令，避免破坏各底层命令识别；
    // 无痕模式下 buildAutoRetrievedContext 严格返回 undefined。
    const memoryContext =
      trimmedStart.length > 0 &&
      !trimmedStart.startsWith('/') &&
      !trimmedStart.startsWith('<halo_memories>')
        ? memoryModuleRef?.buildAutoRetrievedContext(text, sessionKey)
        : undefined;
    if (!memoryContext) return msg;
    return { ...msg, payload: { ...msg.payload, text: `${memoryContext}\n\n${text}` } };
  };

  const flushColdSendsForEntry = async (entry: ManagedBackend): Promise<void> => {
    if (entry.flushingColdSends || !isEntryConnected(entry)) return;
    if (
      !entry.pendingModelSelection &&
      !entry.pendingPermissionSelection &&
      (!entry.pendingColdSends || entry.pendingColdSends.length === 0)
    ) {
      return;
    }
    entry.flushingColdSends = true;
    try {
      const pendingModel = entry.pendingModelSelection;
      if (pendingModel) {
        entry.pendingModelSelection = undefined;
        await entry.backend.controller.handle({ type: 'selectModel', payload: pendingModel }).catch(() => undefined);
      }
      const pendingPerm = entry.pendingPermissionSelection;
      if (pendingPerm) {
        entry.pendingPermissionSelection = undefined;
        await entry.backend.controller.handle({ type: 'selectPermission', payload: pendingPerm }).catch(() => undefined);
      }
      while (entry.pendingColdSends && entry.pendingColdSends.length > 0) {
        if (!isEntryConnected(entry)) break;
        const next = entry.pendingColdSends.shift()!;
        const memorySessionKey = next.sessionKey
          ? `${entry.backend.profile.id}:${next.sessionKey}`
          : next.tabKey
            ? unifiedTabs.current?.key === next.tabKey
              ? currentMemorySessionKeyRef()
              : `tab:${next.tabKey}`
            : undefined;
        const effectiveMessage = withAutoMemory(next.message, memorySessionKey);
        await entry.backend.controller.handle(effectiveMessage).catch((error: unknown) => {
          log(`发送冷启动排队消息失败：${error instanceof Error ? error.message : String(error)}`);
          if (next.message.payload.text.trim()) {
            post({
              type: 'restoreDraft',
              payload: {
                text: next.message.payload.text,
                ...(next.tabKey ? { tabKey: next.tabKey } : {}),
              },
            });
          }
        });
      }
    } finally {
      entry.flushingColdSends = false;
    }
  };

  const managedBackends = new Map<string, ManagedBackend>();
  /** 独立 worktree / 作用域并行控制器池：按 `${backendId}::${normalizedWorktreePath}` 或渠道后缀索引，让同底层的多个 worktree/渠道真正并行执行。 */
  const worktreeBackends = new Map<string, ManagedBackend>();
  const splitTabKeys = new Set<string>();
  const worktreePoolKey = (backendId: string, cwd: string): string =>
    `${backendId}::${normalizeProjectPath(cwd) || cwd}`;
  const scopedChannelPoolKey = (backendId: string, cwd: string, channelSig: string): string => {
    const profile = profiles().find((p) => p.id === backendId);
    if (profile && supportsCrossWorkspaceSingleProcess(profile.kind)) {
      return `${backendId}::ch::${channelSig}`;
    }
    return `${worktreePoolKey(backendId, cwd)}::ch::${channelSig}`;
  };
  const allLiveManagedBackends = (): ManagedBackend[] => [
    ...managedBackends.values(),
    ...worktreeBackends.values(),
  ];
  const allManagedForBackend = (backendId: string): ManagedBackend[] => {
    const entries: ManagedBackend[] = [];
    const main = managedBackends.get(backendId);
    if (main) entries.push(main);
    for (const entry of worktreeBackends.values()) {
      if (entry.backend.profile.id === backendId) entries.push(entry);
    }
    return entries;
  };
  const findManagedForInteraction = (
    backendId: string,
    interactionId?: string,
    sessionId?: string,
  ): ManagedBackend | undefined => {
    const candidates = allManagedForBackend(backendId);
    if (candidates.length === 0) return undefined;
    if (sessionId) {
      for (const entry of candidates) {
        const snap = entry.backend.controller.peekSnapshot?.();
        if (snap?.session.id === sessionId) {
          return entry;
        }
      }
    }
    if (interactionId) {
      for (const entry of candidates) {
        const snap = entry.backend.controller.peekSnapshot?.();
        if (snap?.interactions.some((inter) => inter.id === interactionId)) {
          return entry;
        }
      }
    }
    if (active && active.backend.profile.id === backendId) return active;
    const running = candidates.find((entry) => isBackendRunningTurn(entry));
    return running ?? candidates[0];
  };
  const findManagedForTab = (tab: {
    readonly key: string;
    readonly backendId: string;
    readonly sessionId?: string;
    readonly projectPath?: string;
    readonly worktreePath?: string;
    readonly worktreeBranch?: string;
  }): ManagedBackend | undefined => {
    if (!isPerSessionProcessBackend(tab.backendId)) {
      const desiredChannel = resolveSessionEffectiveChannel(
        tab.backendId,
        tab.sessionId ? { sessionId: tab.sessionId } : { tabKey: tab.key },
      );
      const desiredSig = channelSignatureFor(tab.backendId, desiredChannel);
      const scoped = worktreeBackends.get(
        scopedChannelPoolKey(tab.backendId, tab.worktreePath ?? tab.projectPath ?? workspacePath, desiredSig),
      );
      if (scoped) return scoped;
      if (tab.worktreePath) {
        const pooled = worktreeBackends.get(worktreePoolKey(tab.backendId, tab.worktreePath));
        if (pooled) return pooled;
      }
      const main = managedBackends.get(tab.backendId);
      if (main && main.boundProviderSignature === desiredSig) return main;
      if (!tab.worktreePath) {
        for (const entry of worktreeBackends.values()) {
          if (
            entry.backend.profile.id === tab.backendId &&
            entry.poolKey?.includes('::ch::') &&
            entry.boundProviderSignature === desiredSig
          ) {
            return entry;
          }
        }
      }
      return undefined;
    }
    if (tab.worktreePath) {
      const pooled = worktreeBackends.get(worktreePoolKey(tab.backendId, tab.worktreePath));
      if (pooled) return pooled;
    }
    return managedBackends.get(tab.backendId);
  };
  const MAX_WARM_CHANNEL_POOLS = 6;
  const evictExcessIdlePooledBackends = async (preservePoolKey?: string): Promise<void> => {
    const channelEntries = [...worktreeBackends.entries()].filter(([, entry]) =>
      entry.poolKey?.includes('::ch::'),
    );
    if (channelEntries.length < MAX_WARM_CHANNEL_POOLS) return;
    const toStop: ManagedBackend[] = [];
    for (const [poolKey, entry] of channelEntries) {
      if (channelEntries.length - toStop.length < MAX_WARM_CHANNEL_POOLS) break;
      if (poolKey === preservePoolKey || active === entry || isBackendRunningTurn(entry)) continue;
      if (unifiedTabs.items.some((tab) => findManagedForTab(tab) === entry)) continue;
      worktreeBackends.delete(poolKey);
      toStop.push(entry);
    }
    if (channelEntries.length - toStop.length >= MAX_WARM_CHANNEL_POOLS) {
      for (const [poolKey, entry] of channelEntries) {
        if (channelEntries.length - toStop.length < MAX_WARM_CHANNEL_POOLS) break;
        if (poolKey === preservePoolKey || active === entry || isBackendRunningTurn(entry)) continue;
        if (!worktreeBackends.has(poolKey)) continue;
        worktreeBackends.delete(poolKey);
        toStop.push(entry);
      }
    }
    await Promise.all(
      toStop.map((entry) =>
        entry.backend.stop().catch((error: unknown) => log(`回收多余通道进程失败：${String(error)}`)),
      ),
    );
  };
  const evictIdleWorktreeBackends = async (): Promise<void> => {
    const toStop: ManagedBackend[] = [];
    for (const [poolKey, entry] of [...worktreeBackends.entries()]) {
      if (active === entry) continue;
      if (isBackendRunningTurn(entry)) continue;
      const stillReferenced = unifiedTabs.items.some((tab) => findManagedForTab(tab) === entry);
      if (!stillReferenced) {
        worktreeBackends.delete(poolKey);
        toStop.push(entry);
      }
    }
    await Promise.all(
      toStop.map((entry) =>
        entry.backend.stop().catch((error: unknown) => log(`回收空闲 worktree 底层失败：${String(error)}`)),
      ),
    );
  };
  interface PaneSentCache {
    readonly itemsRev: number;
    readonly sessionRev: number;
    readonly itemsRef: HostSnapshot['items'];
    readonly sessionId: string | undefined;
    readonly running: boolean;
    readonly title: string;
    readonly sync: HostSnapshot['session']['sync'];
    readonly worktreePath: string | undefined;
    readonly worktreeBranch: string | undefined;
    readonly interactionsRef: HostSnapshot['interactions'];
    readonly interactionsLen: number;
  }
  const entryItemsRevision = new WeakMap<ManagedBackend, number>();
  const entrySessionRevision = new WeakMap<ManagedBackend, number>();
  const lastPaneUpdateByTab = new Map<string, PaneSentCache>();
  const prunePaneUpdateCache = (): void => {
    if (splitTabKeys.size === 0) {
      if (lastPaneUpdateByTab.size > 0) lastPaneUpdateByTab.clear();
      return;
    }
    for (const cachedKey of lastPaneUpdateByTab.keys()) {
      if (!splitTabKeys.has(cachedKey)) lastPaneUpdateByTab.delete(cachedKey);
    }
  };
  const emitPaneUpdateForTab = (
    tab: {
      readonly key: string;
      readonly backendId: string;
      readonly sessionId?: string;
      readonly worktreePath?: string;
      readonly worktreeBranch?: string;
    },
    force = false,
    targetClientId?: string,
  ): void => {
    const entry = findManagedForTab(tab);
    if (!entry) return;
    const snap = entry.backend.controller.peekSnapshot?.() ?? entry.backend.controller.snapshot();
    if (!snap) return;
    if (tab.sessionId && snap.session.id && snap.session.id !== tab.sessionId) return;
    if (!tab.sessionId && snap.session.id) return;
    const itemsRev = entryItemsRevision.get(entry) ?? 0;
    const sessionRev = entrySessionRevision.get(entry) ?? 0;
    const prev = lastPaneUpdateByTab.get(tab.key);
    if (
      !force &&
      prev &&
      prev.itemsRev === itemsRev &&
      prev.sessionRev === sessionRev &&
      prev.itemsRef === snap.items &&
      prev.sessionId === snap.session.id &&
      prev.running === snap.session.running &&
      prev.title === snap.session.title &&
      prev.sync === snap.session.sync &&
      prev.worktreePath === tab.worktreePath &&
      prev.worktreeBranch === tab.worktreeBranch &&
      prev.interactionsRef === snap.interactions &&
      prev.interactionsLen === snap.interactions.length
    ) {
      return;
    }
    const paneMessage: HostToWebview = {
      type: 'paneUpdate',
      payload: {
        tabKey: tab.key,
        backendId: tab.backendId,
        session: {
          ...snap.session,
          ...(tab.worktreePath ? { worktreePath: tab.worktreePath } : {}),
          ...(tab.worktreeBranch ? { worktreeBranch: tab.worktreeBranch } : {}),
        },
        items: snap.items,
        interactions: snap.interactions,
      },
    };
    if (targetClientId) {
      clientHub.sendTo(targetClientId, paneMessage);
      return;
    }
    lastPaneUpdateByTab.set(tab.key, {
      itemsRev,
      sessionRev,
      itemsRef: snap.items,
      sessionId: snap.session.id,
      running: snap.session.running,
      title: snap.session.title,
      sync: snap.session.sync,
      worktreePath: tab.worktreePath,
      worktreeBranch: tab.worktreeBranch,
      interactionsRef: snap.interactions,
      interactionsLen: snap.interactions.length,
    });
    post(paneMessage);
  };
  const emitReadySplitPanes = (targetClientId?: string): void => {
    if (splitTabKeys.size === 0) return;
    prunePaneUpdateCache();
    for (const tab of unifiedTabs.items) {
      if (splitTabKeys.has(tab.key)) {
        emitPaneUpdateForTab(tab, true, targetClientId);
      }
    }
  };
  const emitSplitUpdatesForBackend = (backendId: string, sourceEntry?: ManagedBackend): void => {
    prunePaneUpdateCache();
    if (splitTabKeys.size === 0) return;
    for (const tab of unifiedTabs.items) {
      if (!splitTabKeys.has(tab.key)) continue;
      if (tab.backendId !== backendId) continue;
      if (tab.key === unifiedTabs.current?.key) continue;
      if (sourceEntry && findManagedForTab(tab) !== sourceEntry) continue;
      emitPaneUpdateForTab(tab);
    }
  };
  const notifiers = new Map<string, NotificationDispatcher>();
  const lastBackendRunning = new Map<string, boolean>();
  const runningSessionKeys = new Set<string>();
  let active: ManagedBackend | undefined;
  activeWorkspacePathRef = () => active?.workspacePath;
  forwardOpenFileToActiveRef = (message) => {
    if (!active) return false;
    void active.backend.controller.handle(message);
    return true;
  };

  const isBackendRunningTurn = (entry: ManagedBackend): boolean => {
    if (entry.pendingColdSends && entry.pendingColdSends.length > 0) return true;
    const controller = entry.backend.controller;
    if (controller.hasRunningSession) return controller.hasRunningSession();
    const snap = controller.peekSnapshot?.();
    if (snap?.session.running) return true;
    if (snap?.sessions.some((s) => s.running)) return true;
    if (snap?.tabs.items.some((tab) => tab.running)) return true;
    return controller.allWorkspaceSessions?.().some((s) => s.running) ?? false;
  };

  const openExternalVoid = (url: string): void => {
    void platform.openExternal(url);
  };

  // ---- 底层列表、环境探测与切换 ----
  const inWsl = process.platform === 'linux' && isWslEnvironment();
  const builtins = () => builtinProfiles((id) => t(BUILTIN_HINTS[id]));
  const profiles = (): BackendProfile[] =>
    parseProfiles(platform.settings.get<unknown>('backends', []), log, builtins());

  let channelForRef: (id: string) => BackendChannelBinding = () => ({ mode: 'official' });
  let pushBackendsRef: () => void = () => undefined;
  let enqueueBackendTransitionRef: (task: () => Promise<void>) => Promise<void> = async (task) => task();
  let stopAndDeleteManagedBackendRef: (id: string) => Promise<void> = async () => undefined;
  let activateBackendRef: (id: string) => Promise<void> = async () => undefined;
  let createManagedEntryRef: (profile: BackendProfile) => ManagedBackend = () => {
    throw new Error('Runtime not initialized');
  };
  let targetBackendIdRef = (): string => '';
  let defaultBackendIdRef = (): string => '';

  const backendEnvModule = createBackendEnvModule({
    platform,
    post,
    log,
    runtimeLog,
    processEnv,
    getBuiltins: builtins,
    getProfiles: profiles,
    getWorkspacePath: () => workspacePath,
    getWorkspaceFolders: folders,
    getActive: () => active,
    getTargetBackendId: () => targetBackendIdRef(),
    getDefaultBackendId: () => defaultBackendIdRef(),
    getManagedBackend: (id) => managedBackends.get(id),
    getAllManagedForBackend: allManagedForBackend,
    isBackendRunning: (entry) => isBackendRunningTurn(entry as ManagedBackend),
    isLastBackendRunning: (id) => lastBackendRunning.get(id) === true,
    channelFor: (id) => channelForRef(id),
    isAnyClientVisible,
    pushBackends: () => pushBackendsRef(),
    writeSetting: (section, key, value) => writeSettingRef(section, key, value),
    enqueueBackendTransition: (task) => enqueueBackendTransitionRef(task),
    stopAndDeleteManagedBackend: (id) => stopAndDeleteManagedBackendRef(id),
    activateBackend: (id) => activateBackendRef(id),
    createManagedEntry: (profile) => createManagedEntryRef(profile),
    getWarmCatalog: (id) => warmCatalogCache.get(id),
    rememberWarmCatalog,
    ...(runtimeOptions.fetchImpl ? { fetchImpl: runtimeOptions.fetchImpl } : {}),
  });
  const {
    availability,
    installedVersions,
    cachedExecutables,
    getManagedExecutable,
    clearManagedOverride,
    persistEnvCache,
    checkAvailability,
  } = backendEnvModule;

  const savedBackend = (): string | undefined => {
    const raw =
      platform.globalState.get<string>(BACKEND_KEY) ??
      platform.workspaceState.get<string>(BACKEND_KEY) ??
      platform.globalState.get<string>(LEGACY_BACKEND_KEY) ??
      platform.workspaceState.get<string>(LEGACY_BACKEND_KEY);
    if (raw === 'oh-my-pi' && !profiles().some((p) => p.id === 'oh-my-pi')) {
      return 'pi';
    }
    return raw;
  };

  const fallbackBackendId = (): string =>
    profiles().some((p) => p.id === CLAUDE_PROFILE.id) ? CLAUDE_PROFILE.id : DSH_PROFILE.id;

  const resolveBackendId = (rawId: string | undefined): string => {
    const trimmed = rawId?.trim();
    if (!trimmed) return fallbackBackendId();
    const mapped = trimmed === 'oh-my-pi' && !profiles().some((p) => p.id === 'oh-my-pi') ? 'pi' : trimmed;
    return profiles().some((p) => p.id === mapped) ? mapped : fallbackBackendId();
  };

  const persistBackendKeys = async (id: string): Promise<void> => {
    await Promise.all([
      platform.globalState.update(BACKEND_KEY, id),
      platform.workspaceState.update(BACKEND_KEY, id),
    ]);
  };

  const initialSavedBackend = savedBackend();
  if (initialSavedBackend && platform.globalState.get<string>(BACKEND_KEY) === undefined) {
    void platform.globalState.update(BACKEND_KEY, initialSavedBackend);
  }
  const initialConfiguredDefault = platform.settings.get<string>('defaultBackend', '').trim();
  let defaultBackendId = resolveBackendId(initialConfiguredDefault || initialSavedBackend || fallbackBackendId());
  let targetBackendId = defaultBackendId;
  defaultBackendIdRef = () => defaultBackendId;
  targetBackendIdRef = () => targetBackendId;

  const persistDefaultBackend = async (id: string): Promise<void> => {
    const resolved = resolveBackendId(id);
    defaultBackendId = resolved;
    await Promise.all([
      persistBackendKeys(resolved),
      platform.settings.update('defaultBackend', resolved),
    ]);
  };

  // ---- 跨智能体 / 跨项目统一会话标签 ----
  const unifiedTabs = new UnifiedTabsModel({
    load: () =>
      platform.workspaceState.get<unknown>(UNIFIED_TABS_KEY) ??
      platform.workspaceState.get<unknown>(`${UNIFIED_TABS_KEY}:${workspacePath}`),
    save: (next) => void platform.workspaceState.update(UNIFIED_TABS_KEY, next),
  });
  let unifiedTabsRestored = false;
  let suppressTabSync = false;
  let lastPostedTabsJson = '';

  const projectDisplayName = (projectPath: string | undefined): string | undefined => {
    const trimmed = projectPath?.trim();
    if (!trimmed) return undefined;
    const norm = normalizeProjectPath(trimmed) || trimmed;
    const folder = folders().find((f) => (normalizeProjectPath(f.path) || f.path) === norm);
    if (folder?.name) return folder.name;
    const recent = readRecentProjects().find((r) => (normalizeProjectPath(r.path) || r.path) === norm);
    if (recent?.name) return recent.name;
    const clean = trimmed.replace(/[\\/]+$/u, '');
    const tail = clean.split(/[\\/]/u).pop();
    return tail || basename(clean) || trimmed;
  };

  const withSuppressedTabSync = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = suppressTabSync;
    suppressTabSync = true;
    try {
      return await fn();
    } finally {
      suppressTabSync = prev;
    }
  };

  const ensureUnifiedTabsRestored = (seedEntry?: ManagedBackend): { readonly restoredFromPersisted: boolean } => {
    if (unifiedTabsRestored) return { restoredFromPersisted: false };
    const currentProfiles = profiles();
    const validBackendIds = new Set(currentProfiles.map((p) => p.id));
    const seedId = seedEntry?.backend.profile.id ?? targetBackendId;
    const seedProject = seedEntry?.workspacePath ?? workspacePath;
    const snap = seedEntry?.backend.controller.peekSnapshot?.();
    const fallbackTabs = snap?.tabs.items.map((item) => ({
      ...(item.sessionId ? { sessionId: item.sessionId } : {}),
      title: item.title,
      ...(seedProject ? { projectPath: seedProject } : {}),
    }));
    const fallbackActiveSessionId = snap?.tabs.items.find((item) => item.key === snap.tabs.active)?.sessionId;
    const res = unifiedTabs.restore({
      defaultBackendId: seedId,
      ...(seedProject ? { defaultProjectPath: seedProject } : {}),
      validBackendIds,
      ...(fallbackTabs ? { fallbackTabs } : {}),
      ...(fallbackActiveSessionId ? { fallbackActiveSessionId } : {}),
    });
    unifiedTabsRestored = true;
    return res;
  };

  const buildUnifiedTabsState = (): TabsState => {
    const profileNames = new Map(profiles().map((p) => [p.id, p.name]));
    if (!unifiedTabsRestored || unifiedTabs.items.length === 0) {
      const fallbackId = active?.backend.profile.id ?? targetBackendId;
      const fallbackName = profileNames.get(fallbackId) ?? fallbackId;
      const fallbackProjectName = projectDisplayName(workspacePath);
      return {
        items: [
          {
            key: 'draft',
            backendId: fallbackId,
            backendName: fallbackName,
            ...(workspacePath ? { projectPath: workspacePath } : {}),
            ...(fallbackProjectName ? { projectName: fallbackProjectName } : {}),
            title: t('session.new'),
            running: false,
          },
        ],
        active: 'draft',
      };
    }
    const newTitle = t('session.new');
    return unifiedTabs.view((tab) => {
      const backendName = profileNames.get(tab.backendId) ?? tab.backendId;
      const effectiveProject = tab.worktreePath ?? tab.projectPath;
      const projectName = projectDisplayName(effectiveProject);
      if (!tab.sessionId) {
        return {
          backendName,
          ...(projectName ? { projectName } : {}),
          title: newTitle,
          running: false,
        };
      }
      const managed = findManagedForTab(tab);
      const workspaceMatches =
        !effectiveProject ||
        !managed?.workspacePath ||
        managed.workspacePath === effectiveProject;
      const snap = workspaceMatches ? managed?.backend.controller.peekSnapshot?.() : undefined;
      let title = tab.cachedTitle || newTitle;
      let running = false;
      let needsAttention = false;
      if (snap) {
        const matchedTab = snap.tabs.items.find((item) => item.sessionId === tab.sessionId);
        const matchedSess = snap.sessions.find((s) => s.id === tab.sessionId);
        if (snap.session.id === tab.sessionId) {
          title = snap.session.title || matchedTab?.title || matchedSess?.title || tab.cachedTitle || newTitle;
          running = snap.session.running;
          needsAttention = snap.interactions.length > 0 || matchedTab?.needsAttention === true || matchedSess?.needsAttention === true;
        } else if (matchedTab) {
          title = matchedTab.title || matchedSess?.title || tab.cachedTitle || newTitle;
          running = matchedTab.running;
          needsAttention = matchedTab.needsAttention === true || matchedSess?.needsAttention === true;
        } else if (matchedSess) {
          title = matchedSess.title || tab.cachedTitle || newTitle;
          running = matchedSess.running;
          needsAttention = matchedSess.needsAttention === true;
        }
        if (title && title !== newTitle) {
          unifiedTabs.updateCachedTitle(tab.backendId, tab.sessionId, title);
        }
      } else if (managed) {
        // 跨项目标签同样保持后台运行态与待审批提示，避免切换新会话项目后丢失其他标签的实时状态
        const cross = managed.backend.controller.allWorkspaceSessions?.().find((s) => s.id === tab.sessionId);
        if (cross) {
          title = cross.title || tab.cachedTitle || newTitle;
          running = cross.running;
          needsAttention = cross.needsAttention === true;
          if (title && title !== newTitle) {
            unifiedTabs.updateCachedTitle(tab.backendId, tab.sessionId, title);
          }
        }
      }
      return {
        backendName,
        ...(projectName ? { projectName } : {}),
        title,
        running,
        ...(needsAttention ? { needsAttention: true } : {}),
      };
    });
  };

  const keepSessionIdsForBackend = (backendId: string, activeSessionId?: string): Set<string> => {
    const keep = new Set<string>();
    if (activeSessionId) keep.add(activeSessionId);
    for (const tab of unifiedTabs.items) {
      if (tab.backendId === backendId && tab.sessionId) keep.add(tab.sessionId);
    }
    return keep;
  };

  const activeSessionKeysForHub = (): Set<string> => {
    const keys = new Set<string>();
    for (const tab of unifiedTabs.items) {
      if (tab.sessionId) keys.add(`${tab.backendId}:${tab.sessionId}`);
    }
    for (const [backendId, entry] of managedBackends) {
      const sid = entry.backend.controller.peekSnapshot?.().session.id;
      if (sid) keys.add(`${backendId}:${sid}`);
    }
    for (const entry of worktreeBackends.values()) {
      const sid = entry.backend.controller.peekSnapshot?.().session.id;
      if (sid) keys.add(`${entry.backend.profile.id}:${sid}`);
    }
    return keys;
  };

  const filterSessionsForBackend = (
    backendId: string,
    sessions: readonly SessionListItem[],
    activeSessionId?: string,
  ): SessionListItem[] =>
    filterUnexpiredSessions(
      sessions,
      readSessionExpirationDays(),
      Date.now(),
      keepSessionIdsForBackend(backendId, activeSessionId),
    );

  const withUnifiedTabs = (snapshot: HostSnapshot): HostSnapshot => {
    const curTab = unifiedTabs.current;
    const sid = snapshot.session.id;
    const bid = active?.backend.profile.id ?? targetBackendId;
    const ckpts = sid ? checkpointsBySession.get(checkpointKey(bid, sid)) : undefined;
    const sessionChannel = resolveSessionEffectiveChannel(
      bid,
      sid ? { sessionId: sid } : curTab?.backendId === bid ? { tabKey: curTab.key } : undefined,
    );
    const sessionScopeKey = sid ? `${bid}:${sid}` : curTab ? `tab:${curTab.key}` : `draft:${bid}`;
    const incognito = memoryModuleRef?.isIncognito(sessionScopeKey) ?? false;
    const briefingView = toBriefingView(pendingBriefing);
    return {
      ...snapshot,
      snapshotAt: Date.now(),
      sessions: filterSessionsForBackend(bid, snapshot.sessions, sid),
      session: {
        ...snapshot.session,
        channel: sessionChannel,
        ...(incognito ? { incognito: true } : {}),
        ...(ckpts && ckpts.length > 0 ? { checkpoints: ckpts } : {}),
        ...(curTab?.worktreePath ? { worktreePath: curTab.worktreePath } : {}),
        ...(curTab?.worktreeBranch ? { worktreeBranch: curTab.worktreeBranch } : {}),
      },
      tabs: buildUnifiedTabsState(),
      projects: projectsState(),
      commands: mergePluginCommands(snapshot.commands),
      terminal: terminalManager.getState(),
      browser: terminalBrowserModule.getBrowserState(),
      ports: terminalBrowserModule.getPortsState(),
      ...(cachedCliStatus ? { cliStatus: cachedCliStatus } : {}),
      subSessions: orchestratorRef?.getState() ?? { items: [] },
      ...(circleModuleRef ? { circle: circleModuleRef.getState() } : {}),
      ...(memoryModuleRef ? { memory: memoryModuleRef.getState(sessionScopeKey) } : {}),
      ...(briefingView ? { orchestrationBriefing: briefingView } : {}),
    };
  };

  const pushUnifiedTabs = (force = false): void => {
    if (!isAnyClientVisible()) return;
    const next = buildUnifiedTabsState();
    const json = JSON.stringify(next);
    if (!force && json === lastPostedTabsJson) return;
    lastPostedTabsJson = json;
    post({ type: 'tabs', payload: next });
  };

  const syncUnifiedTabsFromBackendTabs = (
    backendId: string,
    backendTabs: TabsState,
    sourceEntry?: ManagedBackend,
  ): void => {
    const isSourceActive = sourceEntry !== undefined ? active === sourceEntry : active?.backend.profile.id === backendId;
    if (suppressTabSync || !isSourceActive || !unifiedTabsRestored) return;
    const activeBackendTab = backendTabs.items.find((item) => item.key === backendTabs.active);
    if (!activeBackendTab) return;
    const reportedSessionId = activeBackendTab.sessionId;
    const cur = unifiedTabs.current;
    if (!cur || cur.backendId !== backendId) return;
    const liveTitle = activeBackendTab.title && activeBackendTab.title !== t('session.new') ? activeBackendTab.title : undefined;
    const activeProject = active?.workspacePath ?? workspacePath;
    if (!cur.sessionId && reportedSessionId) {
      sessionChannels.commitDraftToSession(
        backendId,
        reportedSessionId,
        cur.key,
        sourceEntry?.pinnedChannel ?? active?.pinnedChannel ?? channelFor(backendId),
      );
      unifiedTabs.bindCurrentSession(backendId, reportedSessionId, liveTitle, activeProject);
      orchestratorRef?.rebindParentKey(`tab:${cur.key}`, `${backendId}:${reportedSessionId}`, reportedSessionId);
      orchestratorRef?.rebindParentKey(`draft:${backendId}`, `${backendId}:${reportedSessionId}`, reportedSessionId);
      memoryModuleRef?.rebindSessionKey(`tab:${cur.key}`, `${backendId}:${reportedSessionId}`);
      memoryModuleRef?.rebindSessionKey(`draft:${backendId}`, `${backendId}:${reportedSessionId}`);
    } else if (cur.sessionId && !reportedSessionId) {
      unifiedTabs.openNew(backendId, { projectPath: activeProject });
    } else if (cur.sessionId && reportedSessionId && cur.sessionId !== reportedSessionId) {
      unifiedTabs.open(backendId, reportedSessionId, liveTitle, activeProject);
    } else if (cur.sessionId && reportedSessionId && liveTitle) {
      unifiedTabs.updateCachedTitle(backendId, reportedSessionId, liveTitle);
    }
  };

  const closeSessionInController = async (
    backendId: string,
    sessionId: string | undefined,
    worktreePath?: string,
  ): Promise<void> => {
    if (!sessionId || unifiedTabs.hasSession(backendId, sessionId)) return;
    const targets: ManagedBackend[] = [];
    if (worktreePath) {
      const pooled = worktreeBackends.get(worktreePoolKey(backendId, worktreePath));
      if (pooled) targets.push(pooled);
    }
    for (const entry of allManagedForBackend(backendId)) {
      if (!targets.includes(entry)) targets.push(entry);
    }
    for (const managed of targets) {
      const snap = managed.backend.controller.peekSnapshot?.();
      const internalTab = snap?.tabs.items.find((item) => item.sessionId === sessionId);
      if (!internalTab) continue;
      await withSuppressedTabSync(() =>
        managed.backend.controller.handle({ type: 'closeTab', payload: { key: internalTab.key } }),
      );
      return;
    }
  };

  const backendsState = (): BackendsState => backendEnvModule.buildBackendsState();

  // ---- 最近项目、Worktree 配置与云端环境 ----
  const readRecentProjects = () => parseRecentProjects(platform.globalState.get<unknown>(RECENT_PROJECTS_KEY));
  readRecentProjectsRef = readRecentProjects;
  const saveRecentProjectPath = async (projectPath: string): Promise<void> => {
    const next = recordRecentProject(readRecentProjects(), projectPath);
    await platform.globalState.update(RECENT_PROJECTS_KEY, next);
  };
  if (folders().length > 0) {
    for (const folder of folders()) {
      const norm = normalizeProjectPath(folder.path);
      if (norm) void saveRecentProjectPath(norm);
    }
    void saveRecentProjectPath(workspacePath);
  }
  const projectsState = (): ProjectsState => {
    const ideFolders = ideFolderPaths();
    let recent = readRecentProjects();
    for (const folderPath of ideFolders) {
      if (!recent.some((r) => r.path === folderPath)) {
        recent = recordRecentProject(recent, folderPath);
      }
    }
    const base = buildProjectsState({
      ...(ideFolders.length > 0 || workspacePath ? { currentPath: workspacePath } : {}),
      recent,
      configs: parseProjectConfigs(platform.settings.get<unknown>('projects', {})),
    });
    const cloudProxy = cloudProxyRef;
    const cloudEnvironments = cloudProxy
      ? cloudProxy.store.toViews(cloudProxy.state.activeEnvId, cloudProxy.state.status, cloudProxy.state.error)
      : [];
    const activeEntry = cloudProxy?.state.activeEnvId ? cloudProxy.store.get(cloudProxy.state.activeEnvId) : undefined;
    const activeEnvironment = activeEntry && cloudProxy
      ? {
          kind: 'cloud' as const,
          envId: activeEntry.id,
          name: activeEntry.name,
          provider: activeEntry.provider,
          endpointUrl: activeEntry.endpointUrl,
          status: cloudProxy.state.status,
          ...(activeEntry.remoteProjectName ? { remoteProjectName: activeEntry.remoteProjectName } : {}),
          ...(activeEntry.remoteProjectPath ? { remoteProjectPath: activeEntry.remoteProjectPath } : {}),
          ...(cloudProxy.state.error ? { error: cloudProxy.state.error } : {}),
        }
      : { kind: 'local' as const };
    return {
      ...base,
      ...(Object.keys(repoConfigsCache).length > 0 ? { repoConfigs: repoConfigsCache } : {}),
      cloudEnvironments,
      activeEnvironment,
      ...(activeEntry && cloudProxy && cloudProxy.state.cloudRecent.length > 0
        ? { cloudRecent: cloudProxy.state.cloudRecent }
        : {}),
    };
  };

  let hub: WorkbenchHub | undefined;
  let buildingWorkbenchState = false;
  let pendingModule: WorkbenchModule | undefined;

  const focusView = () => platform.focusChatView();
  const focusModule = async (mod: WorkbenchModule): Promise<void> => {
    pendingModule = mod;
    await focusView();
    post({ type: 'switchWorkbenchModule', payload: { module: mod } });
  };

  let onQuotaDisabledRef: () => void = () => undefined;
  const preferencesModule = createPreferencesModule({
    platform,
    onQuotaDisabled: () => onQuotaDisabledRef(),
  });
  const {
    writeSetting,
    readSchedulePermission,
    readOrchestrationPreferences,
    readNotificationPreferences,
    isQuotaFetchEnabled,
    readSessionExpirationDays,
    readKeepAwakeWhileRunning,
    readPreferences,
    readAppearance,
    applyAppearancePatch,
    applyPreferencesPatch,
  } = preferencesModule;

  const pushBackends = (): void => {
    post({ type: 'backends', payload: backendsState() });
    hub?.schedulePush();
  };
  pushBackendsRef = pushBackends;
  const refreshRepoConfigsAsync = (projectPaths: readonly string[]): void => {
    const seq = ++repoConfigsLoadSeq;
    void loadRepoConfigsForProjects(projectPaths)
      .then((loaded) => {
        if (runtimeDisposed || seq !== repoConfigsLoadSeq) return;
        const nextJson = JSON.stringify(loaded);
        if (nextJson === repoConfigsCacheJson) return;
        repoConfigsCache = loaded;
        repoConfigsCacheJson = nextJson;
        post({ type: 'projects', payload: projectsState() });
      })
      .catch(() => undefined);
  };
  const pushProjects = (): void => {
    const currentState = projectsState();
    post({ type: 'projects', payload: currentState });
    hub?.schedulePush();
    const projectPaths = [
      ...(currentState.currentPath ? [currentState.currentPath] : []),
      ...currentState.recent.map((r) => r.path),
    ];
    refreshRepoConfigsAsync(projectPaths);
  };
  remoteStorageModule.hydrateOnBoot();

  let switchBackendFn: (id: string, forceReload?: boolean) => Promise<void> = async () => undefined;
  let openSessionInActiveFn: (
    payload: Extract<WebviewToHost, { type: 'switchSession' }>['payload'],
  ) => Promise<void> = async () => undefined;

  const notifierFor = (backendId: string): NotificationDispatcher => {
    let dispatcher = notifiers.get(backendId);
    if (!dispatcher) {
      dispatcher = new NotificationDispatcher({
        isWindowFocused: () => platform.isWindowFocused(),
        getPreferences: readNotificationPreferences,
        actionLabel: () => t('notify.openSession'),
        onRemoteNotify: async (event, options) => {
          const externalUrl = remoteAccessRef?.remoteBridge.buildSessionUrl(event.sessionId);
          await remoteAccessRef?.pushService.dispatch(
            {
              kind: event.kind,
              title: 'Halo',
              body: event.message,
              ...(event.sessionId
                ? { sessionId: event.sessionId, url: `/?session=${encodeURIComponent(event.sessionId)}` }
                : { url: '/' }),
              ...(externalUrl ? { externalUrl } : {}),
            },
            options,
          );
        },
        showNotification: async (level, message, actionLabel) => {
          const choice = await platform.showMessage(level, message, [actionLabel]);
          return choice === actionLabel;
        },
        openSession: async (sessionId) => {
          await focusView();
          if (active?.backend.profile.id !== backendId) {
            await switchBackendFn(backendId);
          }
          post({ type: 'navigateToSession', payload: sessionId ? { sessionId } : {} });
          if (sessionId) {
            await openSessionInActiveFn({ sessionId });
          }
        },
      });
      notifiers.set(backendId, dispatcher);
    }
    return dispatcher;
  };

  // ---- 第三方服务商（Coding Plan 与自定义网关）、官方多账号与渠道路由 ----
  const storageRoot = platform.storageRoot;
  let syncManagedBackendsForChannelChange = (_targetBackendId?: string): void => undefined;
  let handleWebviewMessageRef: (message: WebviewToHost, clientId?: string) => void = () => undefined;
  let switchOfficialAccountRef: ((backendId: string, accountId: string) => Promise<boolean>) | undefined;

  const accountsProviders = createAccountsProvidersModule({
    platform,
    storageRoot,
    post,
    log,
    processEnv,
    getWorkspacePath: () => workspacePath,
    getProfiles: profiles,
    getActive: () => active,
    getManagedBackend: (backendId) => managedBackends.get(backendId),
    getAllManagedForBackend: allManagedForBackend,
    getAllLiveManagedBackends: allLiveManagedBackends,
    isBackendRunningTurn: (entry) => isBackendRunningTurn(entry as ManagedBackend),
    unifiedTabs,
    getCachedExecutableCommand: (profileId) => cachedExecutables.get(profileId)?.command,
    getManagedExecutable,
    isQuotaFetchEnabled,
    writeSetting,
    pushBackends,
    scheduleHubPush: () => hub?.schedulePush(),
    syncManagedBackendsForChannelChange: (onlyBackendId) => syncManagedBackendsForChannelChange(onlyBackendId),
    dispatchWebviewMessage: (message, clientId) => handleWebviewMessageRef(message, clientId),
    switchOfficialAccount: (backendId, accountId) =>
      switchOfficialAccountRef ? switchOfficialAccountRef(backendId, accountId) : Promise.resolve(false),
    getGovernance: () => gatewayGovernanceRef,
    ...(runtimeOptions.runAntigravityUsageCli ? { runAntigravityUsageCli: runtimeOptions.runAntigravityUsageCli } : {}),
  });
  const {
    providerHasKey,
    apiKeyCache,
    providerPoolHasKey,
    providerPoolKeyCache,
    scopedProviderModels,
    sessionChannels,
    accountInspections,
    refreshingAccountIds,
    lastQuotaFailureLog,
    accountAuthFlow,
    providerProxy,
    readProviders,
    readRoutingGroups,
    saveRoutingGroups,
    readSceneProfiles,
    saveSceneProfiles,
    readAccounts,
    readBackendChannels,
    readProtocolGatewayEnabled,
    persistAccountAutomation,
    readSystemAccountLabels,
    saveSystemAccountLabel,
    nextAutoAccountLabel,
    currentSlotOwner,
    bumpAccountRevision,
    getAccountRevision,
    isAccountActiveOrKnown,
    channelFor,
    isPerSessionProcessBackend,
    activeSessionRefFor,
    resolveSessionEffectiveChannel,
    effectiveChannelFor,
    effectiveProviderFor,
    activeOfficialAccountIdForSession,
    channelSignatureFor,
    boundProviderSignatureFor,
    accountsState,
    pushAccounts,
    providersState,
    pushProviders,
    resolveAntigravityCliCommand,
    inspectOneAccount,
    refreshAccountInspections,
    syncAccountAutoRefreshTimer,
    evaluateAutoSwitch,
    clearAccountQuotaCache,
    clearGatewayLogTimer,
  } = accountsProviders;
  channelForRef = channelFor;
  accountsProviders.startOnBoot();

  // ---- 跨底层长期记忆模块（MemoryStore + MemoryMcpServer + 无痕模式） ----
  currentMemorySessionKeyRef = (): string => {
    const curTab = unifiedTabs.current;
    const bid = active?.backend.profile.id ?? targetBackendId;
    const sid = active?.backend.controller.peekSnapshot?.()?.session.id ?? curTab?.sessionId;
    if (sid) return `${bid}:${sid}`;
    if (curTab?.key) return `tab:${curTab.key}`;
    return `draft:${bid}`;
  };
  const memoryModule = createMemoryModule({
    storageRoot,
    ...(platform.sharedSyncRoot ? { sharedSyncRoot: platform.sharedSyncRoot } : {}),
    version: platform.extensionVersion,
    post,
    log,
    getWorkspacePath: () => active?.workspacePath ?? workspacePath,
    getCurrentSessionKey: () => currentMemorySessionKeyRef(),
    isDisposed: () => runtimeDisposed,
    writeClipboard: (text) => platform.writeClipboard(text),
    onIncognitoChanged: (_key, incognito) => {
      const snap = active?.backend.controller.peekSnapshot?.();
      if (snap && isAnyClientVisible()) {
        post({
          type: 'session',
          payload: { ...snap.session, incognito },
          sessionKey: snap.session.id ?? '',
        });
      }
    },
    onEnabledChanged: () => {
      reloadActiveIfExtensionsChangedRef();
      extensionsModuleRef?.push();
    },
  });
  memoryModuleRef = memoryModule;

  // ---- 运行期间防系统空闲休眠 ----
  const keepAwake = new KeepAwakeManager({
    enabled: readKeepAwakeWhileRunning(),
    ...(platform.setKeepAwake
      ? {
          nativeBlocker: {
            start: () => platform.setKeepAwake?.(true),
            stop: () => platform.setKeepAwake?.(false),
          },
        }
      : {}),
    logger: (msg, detail) => log(`[KeepAwake] ${msg}${detail ? ` ${String(detail)}` : ''}`),
  });
  keepAwakeRef = keepAwake;
  const syncKeepAwakeOwners = (): void => {
    if (runtimeDisposed) return;
    const owners = new Set<string>();
    for (const key of runningSessionKeys) {
      owners.add(`session:${key}`);
    }
    for (const [bid, running] of lastBackendRunning.entries()) {
      if (running) owners.add(`backend:${bid}`);
    }
    for (const entry of allLiveManagedBackends()) {
      if (isBackendRunningTurn(entry)) {
        owners.add(`backend:${entry.backend.profile.id}`);
      }
    }
    for (const sub of orchestratorRef?.getState().items ?? []) {
      if (sub.status === 'running' || sub.status === 'queued') {
        owners.add(`sub:${sub.id}`);
      }
    }
    keepAwake.syncActiveOwners(owners);
  };
  syncKeepAwakeOwnersRef = syncKeepAwakeOwners;

  // ---- 扩展模块（Agent Skills 与统一 MCP 服务器管理） ----
  let writeSettingRef: (section: string | undefined, key: string, value: unknown) => Promise<void> = async () => undefined;
  const extensionsModule = createExtensionsModule({
    platform,
    storageRoot,
    post,
    log,
    getWorkspacePath: () => workspacePath,
    getProfiles: profiles,
    processEnv,
    writeSetting: (section, key, value) => writeSettingRef(section, key, value),
    isBrowserAiEnabled: () => terminalBrowserModule.browserManager.isAiEnabled(),
    getBrowserMcpInfo: () => ({
      ...(browserMcpServer.url ? { url: browserMcpServer.url } : {}),
      token: browserMcpServer.token,
      ...(terminalBrowserModule.getBrowserMcpBridgePath()
        ? { bridgeScriptPath: terminalBrowserModule.getBrowserMcpBridgePath() }
        : {}),
    }),
    isOrchestrationEnabled: () => readOrchestrationPreferences().enabled,
    getAgentsMcpInfo: () => ({
      ...(agentsMcpServerRef?.url ? { url: agentsMcpServerRef.url } : {}),
      token: agentsMcpServerRef?.token ?? '',
      ...(agentsMcpBridgePathRef ? { bridgeScriptPath: agentsMcpBridgePathRef } : {}),
    }),
    isCircleEnabled: () => pluginRegistry.isEnabled('halo.circle'),
    getCircleMcpInfo: () => circleModuleRef?.getMcpInfo() ?? { token: '' },
    isMemoryEnabled: () => memoryModule.isEnabled(),
    getMemoryMcpInfo: () => memoryModule.getMcpInfo(),
    getPluginsState: () => pluginRegistry.getState(),
    pluginRegistry,
    onPluginsChanged: () => {
      broadcastCommands();
      pushExtensions();
      reloadActiveIfExtensionsChangedRef();
    },
    onPluginActionPrompt: (value) => {
      post({ type: 'switchWorkbenchModule', payload: { module: 'sessions' } });
      post({ type: 'restoreDraft', payload: { text: value } });
      post({ type: 'focusComposer', payload: {} });
    },
    notifyExtensionsChanged: (state) => {
      if (active?.backend.controller.extensionsChanged) {
        active.backend.controller.extensionsChanged();
      } else {
        post({ type: 'extensions', payload: state });
      }
      for (const entry of allLiveManagedBackends()) {
        if (entry !== active) {
          entry.backend.controller.extensionsChanged?.();
        }
      }
    },
    reloadActiveIfExtensionsChanged: () => reloadActiveIfExtensionsChangedRef(),
    isDisposed: () => runtimeDisposed,
    ...(runtimeOptions.fetchImpl ? { fetchImpl: runtimeOptions.fetchImpl } : {}),
  });
  extensionsModuleRef = extensionsModule;
  const extensionsState = (): ExtensionsState => extensionsModule.getState();
  const pushExtensions = (): void => extensionsModule.push();
  const readEffectiveMcpServers = (): readonly McpServerConfig[] => extensionsModule.readEffectiveMcpServers();
  const resolveMcpServersForLaunch = (): Promise<readonly McpServerConfig[]> =>
    extensionsModule.resolveMcpServersForLaunch();
  const initialSkillsLoaded = extensionsModule.initialSkillsLoaded;

  const readRegistryProjectPaths = (): readonly string[] => {
    const raw = platform.globalState.get<unknown>(SESSION_REGISTRY_KEY);
    if (!Array.isArray(raw)) return [];
    const out: string[] = [];
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object') continue;
      const pp = (entry as { readonly projectPath?: unknown }).projectPath;
      if (typeof pp === 'string' && pp.trim()) out.push(pp);
    }
    return out;
  };

  const relocateHaloProjectRefs = async (fromPath: string, toPath: string): Promise<void> => {
    const currentRecent = readRecentProjects();
    let recentChanged = false;
    const rewrittenRecent = currentRecent.map((item) => {
      const nextPath = rewritePathPrefix(item.path, fromPath, toPath);
      if (!nextPath || nextPath === item.path) return item;
      recentChanged = true;
      return {
        ...item,
        path: nextPath,
        name: projectBaseName(nextPath) || item.name,
      };
    });
    if (recentChanged) {
      await platform.globalState.update(RECENT_PROJECTS_KEY, parseRecentProjects(rewrittenRecent));
    }

    const currentConfigs = parseProjectConfigs(platform.settings.get<unknown>('projects', {}));
    let configsChanged = false;
    const nextConfigs: Record<string, (typeof currentConfigs)[string]> = {};
    for (const [key, cfg] of Object.entries(currentConfigs)) {
      const nextKey = rewritePathPrefix(key, fromPath, toPath);
      const targetKey = nextKey ?? key;
      if (nextKey && nextKey !== key) configsChanged = true;
      nextConfigs[targetKey] = cfg;
    }
    if (configsChanged) {
      await writeSetting(undefined, 'projects', Object.keys(nextConfigs).length > 0 ? nextConfigs : undefined);
    }

    const rawRegistry = platform.globalState.get<unknown>(SESSION_REGISTRY_KEY);
    if (Array.isArray(rawRegistry)) {
      let registryChanged = false;
      const nextRegistry = rawRegistry.map((entry) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
        const rec = entry as Record<string, unknown>;
        if (typeof rec.projectPath !== 'string') return entry;
        const nextPath = rewritePathPrefix(rec.projectPath, fromPath, toPath);
        if (!nextPath || nextPath === rec.projectPath) return entry;
        registryChanged = true;
        return { ...rec, projectPath: nextPath };
      });
      if (registryChanged) {
        await platform.globalState.update(SESSION_REGISTRY_KEY, nextRegistry);
      }
    }

    for (const [ck, cwd] of sessionBoundWorkspace.entries()) {
      const nextCwd = rewritePathPrefix(cwd, fromPath, toPath);
      if (nextCwd && nextCwd !== cwd) {
        sessionBoundWorkspace.set(ck, nextCwd);
      }
    }
  };

  const gatewayGovernanceModule = createGatewayGovernanceModule({
    platform,
    storageRoot,
    ...(platform.sharedSyncRoot ? { sharedSyncRoot: platform.sharedSyncRoot } : {}),
    post,
    log,
    resetProviderCooldown: (providerId) => providerProxy.resetCooldown(providerId),
    resolveRemoteStorageAdapter: (storageId) => remoteStorageModule.resolveAdapter(storageId),
    readProviders,
    readAccounts,
    readBackendChannels,
    getAccountAutomation: accountsProviders.getAccountAutomation,
    readMcpServers: () => extensionsModule.readMcpServers(),
    readProtocolGatewayEnabled,
    applySyncedPayload: async (merged, strategy) => {
      const profileList = profiles();
      const knownBackendIds = new Set(profileList.map((p) => p.id));
      const affectedBackends = new Set<string>();

      const prevProviders = readProviders();
      const prevChannels = readBackendChannels();
      const sanitizedProviders =
        merged.providers !== undefined ? parseProvidersSetting(merged.providers) : undefined;
      if (sanitizedProviders !== undefined) {
        await writeSetting(undefined, 'providers', sanitizedProviders.length > 0 ? sanitizedProviders : undefined);
      }
      const validProviderIds = new Set((sanitizedProviders ?? readProviders()).map((p) => p.id));
      const tombstonedProviderIds = merged.tombstones?.providers;
      if (sanitizedProviders !== undefined) {
        let currentProfiles = readSceneProfiles();
        let profilesChanged = false;
        let currentGroups = readRoutingGroups();
        let groupsChanged = false;
        for (const oldProvider of prevProviders) {
          if (validProviderIds.has(oldProvider.id)) continue;
          if (strategy !== 'overwrite' && !tombstonedProviderIds?.[oldProvider.id]) continue;
          const slotIds = new Set<string>();
          for (const slot of oldProvider.keyPool ?? []) slotIds.add(slot.id);
          for (const cachedSlotId of providerPoolHasKey.get(oldProvider.id) ?? []) slotIds.add(cachedSlotId);
          await Promise.all([
            platform.secrets.delete(providerSecretKey(oldProvider.id)),
            ...[...slotIds].map((slotId) => platform.secrets.delete(providerPoolSecretKey(oldProvider.id, slotId))),
          ]);
          apiKeyCache.delete(oldProvider.id);
          providerHasKey.delete(oldProvider.id);
          providerPoolHasKey.delete(oldProvider.id);
          providerPoolKeyCache.delete(oldProvider.id);
          providerProxy.resetCooldown(oldProvider.id);
          scopedProviderModels.deleteProvider(oldProvider.id);
          sessionChannels.pruneProvider(oldProvider.id);
          const nextGroups = pruneProviderFromRoutingGroups(currentGroups, oldProvider.id);
          if (nextGroups !== currentGroups) {
            currentGroups = nextGroups;
            groupsChanged = true;
          }
          const nextProfiles = pruneDeletedReferencesFromProfiles(currentProfiles, {
            deletedProviderId: oldProvider.id,
          });
          if (nextProfiles !== currentProfiles) {
            currentProfiles = nextProfiles;
            profilesChanged = true;
          }
          for (const [bid, binding] of Object.entries(prevChannels)) {
            if (binding.mode === 'provider' && binding.providerId === oldProvider.id) {
              affectedBackends.add(bid);
            }
          }
        }
        if (groupsChanged) await saveRoutingGroups(currentGroups);
        if (profilesChanged) await saveSceneProfiles(currentProfiles);
      }
      if (merged.includesSecrets && merged.tombstones?.providerSecrets) {
        for (const providerId of Object.keys(merged.tombstones.providerSecrets)) {
          if (merged.providerSecrets?.[providerId]) continue;
          await platform.secrets.delete(providerSecretKey(providerId));
          apiKeyCache.delete(providerId);
          providerHasKey.delete(providerId);
        }
      }
      if (merged.includesSecrets && merged.tombstones?.providerPoolSecrets) {
        for (const [providerId, tombSlots] of Object.entries(merged.tombstones.providerPoolSecrets)) {
          for (const slotId of Object.keys(tombSlots)) {
            if (merged.providerPoolSecrets?.[providerId]?.[slotId]) continue;
            await platform.secrets.delete(providerPoolSecretKey(providerId, slotId));
            providerPoolKeyCache.get(providerId)?.delete(slotId);
            providerPoolHasKey.get(providerId)?.delete(slotId);
          }
        }
      }
      if (tombstonedProviderIds) {
        for (const providerId of Object.keys(tombstonedProviderIds)) {
          if (validProviderIds.has(providerId)) continue;
          const cachedSlots = [...(providerPoolHasKey.get(providerId) ?? [])];
          await Promise.all([
            platform.secrets.delete(providerSecretKey(providerId)),
            ...cachedSlots.map((slotId) => platform.secrets.delete(providerPoolSecretKey(providerId, slotId))),
          ]);
          apiKeyCache.delete(providerId);
          providerHasKey.delete(providerId);
          providerPoolHasKey.delete(providerId);
          providerPoolKeyCache.delete(providerId);
        }
      }
      if (merged.providerSecrets) {
        for (const [providerId, apiKey] of Object.entries(merged.providerSecrets)) {
          if (!validProviderIds.has(providerId)) continue;
          const clean = apiKey.trim();
          if (!clean) continue;
          await platform.secrets.store(providerSecretKey(providerId), clean);
          apiKeyCache.set(providerId, clean);
          providerHasKey.add(providerId);
        }
      }
      if (merged.providerPoolSecrets) {
        const providersById = new Map((sanitizedProviders ?? readProviders()).map((p) => [p.id, p]));
        for (const [providerId, slots] of Object.entries(merged.providerPoolSecrets)) {
          const provider = providersById.get(providerId);
          if (!provider) continue;
          const validSlotIds = new Set((provider.keyPool ?? []).map((s) => s.id));
          for (const [slotId, slotKey] of Object.entries(slots)) {
            if (!validSlotIds.has(slotId)) continue;
            const clean = slotKey.trim();
            if (!clean) continue;
            await platform.secrets.store(providerPoolSecretKey(providerId, slotId), clean);
            let poolKeys = providerPoolKeyCache.get(providerId);
            if (!poolKeys) {
              poolKeys = new Map();
              providerPoolKeyCache.set(providerId, poolKeys);
            }
            poolKeys.set(slotId, clean);
            let poolFlags = providerPoolHasKey.get(providerId);
            if (!poolFlags) {
              poolFlags = new Set();
              providerPoolHasKey.set(providerId, poolFlags);
            }
            poolFlags.add(slotId);
          }
        }
      }

      const prevAccounts = readAccounts();
      const sanitizedAccounts =
        merged.accounts !== undefined ? parseAccountsSetting(merged.accounts) : undefined;
      let effectiveAccounts = sanitizedAccounts;
      if (sanitizedAccounts !== undefined) {
        const preservedRunningAccounts: (typeof prevAccounts)[number][] = [];
        const deletedAccountIds = new Set<string>();
        const tombstonedAccountIds = merged.tombstones?.accounts;
        if (strategy === 'overwrite' || tombstonedAccountIds) {
          const nextAccountIds = new Set(sanitizedAccounts.map((acc) => acc.id));
          let currentProfiles = readSceneProfiles();
          let profilesChanged = false;
          for (const oldAcc of prevAccounts) {
            if (nextAccountIds.has(oldAcc.id)) continue;
            if (strategy !== 'overwrite' && !tombstonedAccountIds?.[oldAcc.id]) continue;
            const inUse = await isAccountReferencedByRunningBackend(
              {
                platform,
                getAllManagedForBackend: allManagedForBackend,
                isBackendRunningTurn: (entry) => isBackendRunningTurn(entry as ManagedBackend),
                isPerSessionProcessBackend,
                channelFor,
                readBackendChannels,
                currentSlotOwner,
                sessionChannels,
              },
              oldAcc.backendId,
              oldAcc.id,
            );
            if (inUse) {
              preservedRunningAccounts.push(oldAcc);
              log(`跳过同步覆盖删除运行中的账号：${oldAcc.id}（backend=${oldAcc.backendId}）`);
              continue;
            }
            affectedBackends.add(oldAcc.backendId);
            deletedAccountIds.add(oldAcc.id);
            accountAuthFlow.cancel(oldAcc.id);
            const lowerOldBackend = oldAcc.backendId.toLowerCase();
            if (lowerOldBackend === 'codebuddy' && currentSlotOwner(oldAcc.backendId) === oldAcc.id) {
              await clearCodebuddyDiskAuth(processEnv());
              accountsProviders.setLastActiveCodebuddyAccountId(undefined);
            }
            if (
              lowerOldBackend === 'antigravity' &&
              accountsProviders.getLastActiveAntigravityAccountId() === oldAcc.id
            ) {
              accountsProviders.setLastActiveAntigravityAccountId(undefined);
            }
            await removeIsolatedAccountData({
              backendId: oldAcc.backendId,
              accountId: oldAcc.id,
              storageRoot,
              secrets: platform.secrets,
            });
            accountInspections.delete(oldAcc.id);
            sessionChannels.pruneAccount(oldAcc.backendId, oldAcc.id);
            const nextProfiles = pruneDeletedReferencesFromProfiles(currentProfiles, {
              deletedAccountId: oldAcc.id,
            });
            if (nextProfiles !== currentProfiles) {
              currentProfiles = nextProfiles;
              profilesChanged = true;
            }
          }
          if (profilesChanged) await saveSceneProfiles(currentProfiles);
          if (deletedAccountIds.size > 0) {
            const automation = accountsProviders.getAccountAutomation();
            const last = automation.lastAutoSwitch;
            if (last && (deletedAccountIds.has(last.fromAccountId) || deletedAccountIds.has(last.toAccountId))) {
              const { lastAutoSwitch: _omit, ...rest } = automation;
              await persistAccountAutomation(rest);
            }
          }
        }
        effectiveAccounts =
          preservedRunningAccounts.length > 0
            ? [...sanitizedAccounts, ...preservedRunningAccounts]
            : sanitizedAccounts;
        await writeSetting(undefined, 'accounts', effectiveAccounts.length > 0 ? effectiveAccounts : undefined);
        for (const acc of effectiveAccounts) affectedBackends.add(acc.backendId);
      }

      const activeAccounts = effectiveAccounts ?? readAccounts();
      const validAccountsById = new Map(activeAccounts.map((acc) => [acc.id, acc]));
      if (merged.includesSecrets && merged.tombstones?.accountSecrets) {
        for (const [accountId, tombFields] of Object.entries(merged.tombstones.accountSecrets)) {
          const live = merged.accountSecrets?.[accountId];
          const knownAcc = validAccountsById.get(accountId);
          if (tombFields.apiKey !== undefined && !live?.apiKey) {
            await platform.secrets.delete(accountApiKeySecretKey(accountId));
            if (knownAcc) affectedBackends.add(knownAcc.backendId);
          }
          if (tombFields.usageCookie !== undefined && !live?.usageCookie) {
            await platform.secrets.delete(accountCookieSecretKey(accountId));
            if (knownAcc) affectedBackends.add(knownAcc.backendId);
          }
          if (tombFields.slotRaw !== undefined && !live?.slotRaw) {
            await platform.secrets.delete(accountSlotSecretKey(accountId));
            if (knownAcc) affectedBackends.add(knownAcc.backendId);
          }
        }
      }
      if (merged.tombstones?.accounts) {
        for (const accountId of Object.keys(merged.tombstones.accounts)) {
          if (validAccountsById.has(accountId)) continue;
          await Promise.all([
            platform.secrets.delete(accountApiKeySecretKey(accountId)),
            platform.secrets.delete(accountCookieSecretKey(accountId)),
            platform.secrets.delete(accountSlotSecretKey(accountId)),
          ]);
        }
      }
      if (merged.accountSecrets) {
        for (const [accountId, secret] of Object.entries(merged.accountSecrets)) {
          const knownAcc = validAccountsById.get(accountId);
          const isValidSystem =
            isSystemAccountId(accountId) && knownBackendIds.has(accountId.slice('system:'.length).trim());
          if (!knownAcc && !isValidSystem) continue;
          const targetBackendId = knownAcc?.backendId ?? accountId.slice('system:'.length).trim();
          if (secret.apiKey?.trim()) {
            await platform.secrets.store(accountApiKeySecretKey(accountId), secret.apiKey.trim());
            affectedBackends.add(targetBackendId);
          }
          if (secret.usageCookie?.trim()) {
            await platform.secrets.store(accountCookieSecretKey(accountId), secret.usageCookie.trim());
            affectedBackends.add(targetBackendId);
          }
          if (secret.slotRaw?.trim()) {
            const cleanSlot = secret.slotRaw.trim();
            let validSlotJson = false;
            try {
              const parsed: unknown = JSON.parse(cleanSlot);
              validSlotJson = Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed));
            } catch {
              validSlotJson = false;
            }
            if (validSlotJson) {
              const slotKey = accountSlotSecretKey(accountId);
              const prevSlot = (await platform.secrets.get(slotKey))?.trim();
              await platform.secrets.store(slotKey, cleanSlot);
              affectedBackends.add(targetBackendId);
              if (knownAcc && targetBackendId.toLowerCase() === 'antigravity') {
                const { appDataDir, tokenPath } = antigravityAccountIsolationPaths(
                  storageRoot,
                  targetBackendId,
                  accountId,
                );
                const diskRaw = await readFile(tokenPath, 'utf8').then((r) => r.trim(), () => '');
                if (prevSlot !== cleanSlot || diskRaw !== cleanSlot) {
                  await mkdir(appDataDir, { recursive: true, mode: 0o700 });
                  const tmpPath = `${tokenPath}.${process.pid}.${Date.now()}.tmp`;
                  await writeFile(tmpPath, cleanSlot, { encoding: 'utf8', mode: 0o600 });
                  try {
                    await rename(tmpPath, tokenPath);
                  } catch (error) {
                    await rm(tmpPath, { force: true }).catch(() => undefined);
                    throw error;
                  }
                }
              }
            }
          }
        }
      }

      if (merged.backendChannels !== undefined) {
        const sanitizedChannels = parseBackendChannelsSetting(merged.backendChannels);
        for (const bid of Object.keys(prevChannels)) affectedBackends.add(bid);
        await writeSetting(
          undefined,
          'backendChannels',
          Object.keys(sanitizedChannels).length > 0 ? sanitizedChannels : undefined,
        );
        for (const bid of Object.keys(sanitizedChannels)) affectedBackends.add(bid);
      }
      if (merged.accountAutomation !== undefined) {
        await persistAccountAutomation(merged.accountAutomation);
        syncAccountAutoRefreshTimer();
      }
      if (merged.mcpServers !== undefined) {
        await writeSetting(undefined, 'mcpServers', merged.mcpServers.length > 0 ? merged.mcpServers : undefined);
        pushExtensions();
        reloadActiveIfExtensionsChangedRef();
      }
      if (merged.protocolGatewayEnabled !== undefined) {
        await writeSetting(undefined, 'protocolGateway', merged.protocolGatewayEnabled ? true : undefined);
        if (merged.protocolGatewayEnabled) {
          await providerProxy.ensureStarted().catch((err: unknown) => log(`启动本地协议转换网关失败：${String(err)}`));
        }
      }
      await accountsProviders.refreshProviderSecretFlags();
      for (const bid of affectedBackends) {
        clearQuotaCacheFor(quotaProviderFor(profileList.find((p) => p.id === bid)));
        bumpAccountRevision(bid);
      }
      syncManagedBackendsForChannelChange();
    },
    readRecentProjects,
    readProjectConfigs: () => parseProjectConfigs(platform.settings.get<unknown>('projects', {})),
    readRegistryProjectPaths,
    relocateHaloProjectRefs,
    pushProviders,
    pushAccounts,
    pushProjects,
  });
  gatewayGovernanceRef = gatewayGovernanceModule;
  void gatewayGovernanceModule.hydrateOnBoot();

  const updateStatusBar = (): void => {
    const fallbackName = profiles().find((p) => p.id === targetBackendId)?.name ?? CLAUDE_PROFILE.name;
    const backendName = active?.backend.profile.name ?? fallbackName;
    const status: RuntimeStatus = active?.backend.currentStatus() ?? { kind: 'idle' };
    platform.onStatusUpdate({
      backendName,
      status,
      ...(active?.modelLabel ? { modelLabel: active.modelLabel } : {}),
      ...(remoteAccessRef
        ? {
            remote: {
              enabled: remoteAccessRef.remoteBridge.isEnabled,
              running: remoteAccessRef.remoteBridge.isRunning,
              connectedClients: clientHub.remoteClientCount(),
            },
          }
        : {}),
    });
  };
  updateStatusBarRef = updateStatusBar;

  writeSettingRef = writeSetting;
  onQuotaDisabledRef = () => {
    clearAccountQuotaCache();
    pushAccounts();
  };

  const idleSnapshot = (): HostSnapshot =>
    applyWarmCatalogAndColdOverlay(
      {
        hostKind: platform.hostKind,
        runtime: backendEnvModule.isBusy(targetBackendId) ? { kind: 'starting' } : { kind: 'idle' },
        connection: 'idle',
        sessions: [],
        tabs: buildUnifiedTabsState(),
        session: {
          title: t('session.new'),
          running: false,
          hasOlder: false,
          loadingOlder: false,
          sync: 'idle',
          channel: effectiveChannelFor(targetBackendId),
        },
        items: [],
        models: { options: [] },
        interactions: [],
        permissions: { options: [] },
        workspace: { dirtyFiles: platform.workbench.dirtyFiles().length },
        context: {
          includeActiveByDefault: platform.settings.get<boolean>('context.includeActiveEditor', true),
          pinned: [],
        },
        commands: mergePluginCommands([]),
        locale: getLocale(),
        appearance: readAppearance(),
        preferences: readPreferences(),
        backends: backendsState(),
        providers: providersState(),
        accounts: accountsState(),
        projects: projectsState(),
        extensions: extensionsState(),
        ...(hub ? { workbench: hub.state() } : {}),
        ...(currentRemoteState() ? { remote: currentRemoteState() } : {}),
        terminal: terminalManager.getState(),
        browser: terminalBrowserModule.getBrowserState(),
        ports: terminalBrowserModule.getPortsState(),
        ...(cachedCliStatus ? { cliStatus: cachedCliStatus } : {}),
        subSessions: orchestratorRef?.getState() ?? { items: [] },
        ...(circleModuleRef ? { circle: circleModuleRef.getState() } : {}),
        snapshotAt: Date.now(),
        memory: memoryModule.getState(currentMemorySessionKeyRef()),
        ...(toBriefingView(pendingBriefing) ? { orchestrationBriefing: toBriefingView(pendingBriefing) } : {}),
      },
      targetBackendId,
    );

  const selectFolderCommand = async (): Promise<void> => {
    const list = folders();
    if (list.length < 2) {
      void platform.showMessage('info', t('ext.singleFolder'));
      return;
    }
    const picked = await platform.pickQuickItem(
      list.map((f) => {
        const norm = normalizeProjectPath(f.path) || f.path;
        return { id: norm, label: f.name, description: f.path, picked: norm === workspacePath };
      }),
      { placeHolder: t('ext.selectFolder') },
    );
    if (!picked) return;
    const nextPath = normalizeProjectPath(picked.id) || picked.id;
    await switchWorkspace(nextPath);
  };

  interface TurnUsageBaseline {
    readonly input: number;
    readonly output: number;
    readonly cacheRead: number;
    readonly cacheWrite: number;
    readonly reasoning: number;
    readonly costUsd?: number;
  }
  const turnUsageSeenTotals = new Map<string, TurnUsageBaseline>();
  const sessionWasRunningForUsage = new Set<string>();
  const MAX_TRACKED_USAGE_SESSIONS = 200;

  const setTurnUsageBaseline = (key: string, baseline: TurnUsageBaseline): void => {
    if (turnUsageSeenTotals.has(key)) {
      turnUsageSeenTotals.delete(key);
    } else if (turnUsageSeenTotals.size >= MAX_TRACKED_USAGE_SESSIONS) {
      const oldest = turnUsageSeenTotals.keys().next().value;
      if (oldest !== undefined) turnUsageSeenTotals.delete(oldest);
    }
    turnUsageSeenTotals.set(key, baseline);
  };

  const recordDirectSessionUsageDelta = (
    backendId: string,
    sessionId: string,
    detail: ContextDetail | undefined,
    resolvedEntry: ManagedBackend | undefined,
    durationMsOverride?: number,
  ): void => {
    if (!detail) return;
    const key = checkpointKey(backendId, sessionId);
    const channel = resolvedEntry?.pinnedChannel ?? resolveSessionEffectiveChannel(backendId, { sessionId });
    const prev = turnUsageSeenTotals.get(key);
    const sessionTotals = detail.session;
    const nextBaseline: TurnUsageBaseline | undefined = sessionTotals
      ? {
          input: sessionTotals.input,
          output: sessionTotals.output,
          cacheRead: sessionTotals.cacheRead,
          cacheWrite: sessionTotals.cacheWrite,
          reasoning: sessionTotals.reasoning ?? 0,
          ...(detail.cost?.currency === 'USD' ? { costUsd: detail.cost.amount } : {}),
        }
      : undefined;

    if (nextBaseline) {
      setTurnUsageBaseline(key, nextBaseline);
    }

    // 经本地 ProviderProxy 转发的会话已在网关层逐请求入账，跳过回合汇总以避免重复计费
    if (channel.mode === 'provider') return;

    let dInput = 0;
    let dOutput = 0;
    let dCacheRead = 0;
    let dCacheWrite = 0;
    let dReasoning = 0;
    let dCostUsd: number | undefined;

    if (sessionTotals) {
      dInput = Math.max(0, sessionTotals.input - (prev?.input ?? 0));
      dOutput = Math.max(0, sessionTotals.output - (prev?.output ?? 0));
      dCacheRead = Math.max(0, sessionTotals.cacheRead - (prev?.cacheRead ?? 0));
      dCacheWrite = Math.max(0, sessionTotals.cacheWrite - (prev?.cacheWrite ?? 0));
      dReasoning = Math.max(0, (sessionTotals.reasoning ?? 0) - (prev?.reasoning ?? 0));
      if (detail.cost?.currency === 'USD') {
        const diff = detail.cost.amount - (prev?.costUsd ?? 0);
        if (Number.isFinite(diff) && diff > 0) dCostUsd = diff;
      }
    } else if (detail.lastRequest) {
      dInput = Math.max(0, detail.lastRequest.input);
      dOutput = Math.max(0, detail.lastRequest.output);
      dCacheRead = Math.max(0, detail.lastRequest.cacheRead);
      dCacheWrite = Math.max(0, detail.lastRequest.cacheWrite);
      dReasoning = Math.max(0, detail.lastRequest.reasoning ?? 0);
    }

    if (dInput + dOutput + dCacheRead + dCacheWrite + dReasoning <= 0) return;

    const snap = resolvedEntry?.backend.controller.peekSnapshot?.();
    const model = snap?.models.current?.model ?? resolvedEntry?.modelLabel ?? 'unknown';
    const projectPath = sessionBoundWorkspace.get(key) ?? resolvedEntry?.workspacePath ?? workspacePath;
    const durationMs = durationMsOverride ?? detail.performance?.durationMs;
    const dedupeKey = `turn:${backendId}:${sessionId}:${detail.requests ?? ''}:${sessionTotals?.input ?? dInput}:${sessionTotals?.output ?? dOutput}:${sessionTotals?.cacheRead ?? dCacheRead}`;

    gatewayGovernanceRef?.recordUsage({
      source: 'turn',
      dedupeKey,
      backendId,
      ...(projectPath ? { projectPath } : {}),
      sessionId,
      model,
      inputTokens: dInput,
      outputTokens: dOutput,
      cacheReadTokens: dCacheRead,
      cacheWriteTokens: dCacheWrite,
      reasoningTokens: dReasoning,
      ...(dCostUsd !== undefined ? { costUsd: dCostUsd } : {}),
      ...(durationMs !== undefined && durationMs >= 0 ? { durationMs } : {}),
    });
  };

  const observeTurnUsageForLedger = (
    backendId: string,
    message: HostToWebview,
    resolvedEntry: ManagedBackend | undefined,
  ): void => {
    if (message.type === 'snapshot') {
      const sid = message.payload.session.id;
      if (!sid) return;
      const key = checkpointKey(backendId, sid);
      const totals = message.payload.session.contextDetail?.session;
      if (totals) {
        setTurnUsageBaseline(key, {
          input: totals.input,
          output: totals.output,
          cacheRead: totals.cacheRead,
          cacheWrite: totals.cacheWrite,
          reasoning: totals.reasoning ?? 0,
          ...(message.payload.session.contextDetail?.cost?.currency === 'USD'
            ? { costUsd: message.payload.session.contextDetail.cost.amount }
            : {}),
        });
      }
      if (message.payload.session.running) sessionWasRunningForUsage.add(key);
      else sessionWasRunningForUsage.delete(key);
      return;
    }

    if (message.type === 'session') {
      const sid = message.payload.id;
      if (!sid) return;
      const key = checkpointKey(backendId, sid);
      if (message.payload.running) {
        if (!sessionWasRunningForUsage.has(key) && !turnUsageSeenTotals.has(key)) {
          const totals = message.payload.contextDetail?.session;
          if (totals) {
            setTurnUsageBaseline(key, {
              input: totals.input,
              output: totals.output,
              cacheRead: totals.cacheRead,
              cacheWrite: totals.cacheWrite,
              reasoning: totals.reasoning ?? 0,
              ...(message.payload.contextDetail?.cost?.currency === 'USD'
                ? { costUsd: message.payload.contextDetail.cost.amount }
                : {}),
            });
          }
        }
        sessionWasRunningForUsage.add(key);
      } else if (sessionWasRunningForUsage.delete(key)) {
        recordDirectSessionUsageDelta(backendId, sid, message.payload.contextDetail, resolvedEntry);
      } else {
        const totals = message.payload.contextDetail?.session;
        if (totals) {
          setTurnUsageBaseline(key, {
            input: totals.input,
            output: totals.output,
            cacheRead: totals.cacheRead,
            cacheWrite: totals.cacheWrite,
            reasoning: totals.reasoning ?? 0,
            ...(message.payload.contextDetail?.cost?.currency === 'USD'
              ? { costUsd: message.payload.contextDetail.cost.amount }
              : {}),
          });
        }
      }
      return;
    }

    if (message.type === 'items' && !message.payload.reset) {
      const turnDoneItem = message.payload.upsert.find((item) => item.kind === 'turnDone');
      if (!turnDoneItem || turnDoneItem.kind !== 'turnDone') return;
      const sid = message.payload.sessionKey || resolvedEntry?.backend.controller.peekSnapshot?.().session.id;
      if (!sid) return;
      const snap = resolvedEntry?.backend.controller.peekSnapshot?.();
      if (!snap || snap.session.id !== sid) return;
      recordDirectSessionUsageDelta(backendId, sid, snap.session.contextDetail, resolvedEntry, turnDoneItem.durationMs);
    }
  };

  const postForBackend = (backendId: string, message: HostToWebview, sourceEntry?: ManagedBackend): void => {
    const resolvedEntry = sourceEntry ?? (active?.backend.profile.id === backendId ? active : managedBackends.get(backendId));
    const isSourceActive = sourceEntry !== undefined ? active === sourceEntry : active?.backend.profile.id === backendId;
    if (resolvedEntry && (message.type === 'items' || message.type === 'snapshot')) {
      entryItemsRevision.set(resolvedEntry, (entryItemsRevision.get(resolvedEntry) ?? 0) + 1);
    }
    if (resolvedEntry && (message.type === 'session' || message.type === 'snapshot')) {
      entrySessionRevision.set(resolvedEntry, (entrySessionRevision.get(resolvedEntry) ?? 0) + 1);
    }
    observeTurnUsageForLedger(backendId, message, resolvedEntry);
    if (message.type === 'snapshot') {
      rememberWarmCatalog(backendId, { models: message.payload.models, permissions: message.payload.permissions });
      if (resolvedEntry && message.payload.connection === 'connected') {
        void flushColdSendsForEntry(resolvedEntry);
      } else if (resolvedEntry && isBlockingRuntimeStatus(message.payload.runtime)) {
        abortColdSends(resolvedEntry);
      }
    } else if (message.type === 'models') {
      rememberWarmCatalog(backendId, { models: message.payload });
    } else if (message.type === 'permissions') {
      rememberWarmCatalog(backendId, { permissions: message.payload });
    } else if (message.type === 'connection') {
      if (resolvedEntry && message.payload === 'connected') {
        void flushColdSendsForEntry(resolvedEntry);
      }
    } else if (message.type === 'runtimeStatus') {
      if (resolvedEntry && isBlockingRuntimeStatus(message.payload)) {
        abortColdSends(resolvedEntry);
      }
    }
    if (message.type === 'tabs') {
      syncUnifiedTabsFromBackendTabs(backendId, message.payload, sourceEntry);
      pushUnifiedTabs();
      return;
    }
    if (message.type === 'snapshot') {
      lastBaseCommands = message.payload.commands;
      if (isSourceActive) {
        const patched = applyWarmCatalogAndColdOverlay(withUnifiedTabs(message.payload), backendId, resolvedEntry);
        lastPostedTabsJson = JSON.stringify(patched.tabs);
        post({ type: 'snapshot', payload: patched });
        const sid = patched.session.id;
        if (sid) {
          const ck = checkpointKey(backendId, sid);
          const boundCwd = sourceEntry?.workspacePath ?? active?.workspacePath ?? workspacePath;
          if (!sessionBoundWorkspace.has(ck)) setBoundedMapEntry(sessionBoundWorkspace, ck, boundCwd);
          if (!checkpointsBySession.has(ck)) {
            void refreshSessionCheckpoints(boundCwd, backendId, sid);
          }
        }
      }
      emitSplitUpdatesForBackend(backendId, sourceEntry);
      return;
    }
    if (message.type === 'session') {
      if (isSourceActive) {
        const curTab = unifiedTabs.current;
        const sid = message.payload.id;
        const ck = sid ? checkpointKey(backendId, sid) : undefined;
        const ckpts = ck ? checkpointsBySession.get(ck) : undefined;
        const sessionChannel = resolveSessionEffectiveChannel(
          backendId,
          sid ? { sessionId: sid } : curTab?.backendId === backendId ? { tabKey: curTab.key } : undefined,
        );
        const pendingForView = (resolvedEntry?.pendingColdSends ?? []).filter((s) =>
          s.tabKey && curTab?.key ? s.tabKey === curTab.key : s.sessionKey === (sid ?? ''),
        );
        post({
          type: 'session',
          backendId,
          ...(message.sessionKey !== undefined ? { sessionKey: message.sessionKey } : sid ? { sessionKey: sid } : {}),
          payload: {
            ...message.payload,
            ...(pendingForView.length > 0
              ? {
                  running: true,
                  runningSince: message.payload.runningSince ?? pendingForView[0]!.createdAt,
                }
              : {}),
            channel: sessionChannel,
            ...(ckpts && ckpts.length > 0 ? { checkpoints: ckpts } : {}),
            ...(curTab?.worktreePath ? { worktreePath: curTab.worktreePath } : {}),
            ...(curTab?.worktreeBranch ? { worktreeBranch: curTab.worktreeBranch } : {}),
          },
        });
        if (sid && ck) {
          const boundCwd = sourceEntry?.workspacePath ?? active?.workspacePath ?? workspacePath;
          if (!sessionBoundWorkspace.has(ck)) setBoundedMapEntry(sessionBoundWorkspace, ck, boundCwd);
          if (!checkpointsBySession.has(ck)) {
            void refreshSessionCheckpoints(boundCwd, backendId, sid);
          }
        }
      }
      emitSplitUpdatesForBackend(backendId, sourceEntry);
      pushUnifiedTabs();
      return;
    }
    if (message.type === 'sessions') {
      if (isSourceActive && active) {
        const activeSessionId = active.backend.controller.peekSnapshot?.().session.id;
        post({
          type: 'sessions',
          payload: filterSessionsForBackend(backendId, message.payload, activeSessionId),
        });
      }
      pushUnifiedTabs();
      return;
    }
    if (isSourceActive || message.type === 'toast') {
      if (message.type === 'items' && resolvedEntry?.pendingColdSends?.length) {
        const curTab = unifiedTabs.current;
        const matchingSends = resolvedEntry.pendingColdSends.filter((s) =>
          s.tabKey && curTab?.key ? s.tabKey === curTab.key : s.sessionKey === message.payload.sessionKey,
        );
        if (matchingSends.length > 0) {
          const extra = coldSendItemsFor(matchingSends);
          const extraIds = extra.map((item) => item.id);
          post({
            type: 'items',
            payload: {
              ...message.payload,
              upsert: [...message.payload.upsert, ...extra],
              order: [...message.payload.order.filter((id) => !extraIds.includes(id)), ...extraIds],
            },
          });
          emitSplitUpdatesForBackend(backendId, sourceEntry);
          return;
        }
      }
      if (message.type === 'models') {
        const cached = warmCatalogCache.get(backendId)?.models;
        const payload =
          message.payload.options.length === 0 && !message.payload.needsApiKey && cached && cached.options.length > 0
            ? {
                ...cached,
                ...(resolvedEntry?.pendingModelSelection ? { current: resolvedEntry.pendingModelSelection } : {}),
              }
            : message.payload;
        post({ ...message, payload, backendId });
      } else if (message.type === 'permissions') {
        const cached = warmCatalogCache.get(backendId)?.permissions;
        const payload =
          message.payload.options.length === 0 && cached && cached.options.length > 0
            ? {
                ...cached,
                ...(resolvedEntry?.pendingPermissionSelection ? { current: resolvedEntry.pendingPermissionSelection.preset } : {}),
              }
            : message.payload;
        post({ ...message, payload, backendId });
      } else if (
        message.type === 'interactions' ||
        message.type === 'workspace' ||
        message.type === 'context'
      ) {
        post({ ...message, backendId });
      } else if (message.type === 'restoreDraft' || message.type === 'attachImages') {
        const curTabKey = unifiedTabs.current?.key;
        post({
          ...message,
          payload: {
            ...message.payload,
            ...(curTabKey && !message.payload.tabKey ? { tabKey: curTabKey } : {}),
          },
        } as HostToWebview);
      } else if (message.type === 'commands') {
        lastBaseCommands = message.payload;
        post({ type: 'commands', payload: mergePluginCommands(message.payload) });
      } else {
        post(message);
      }
    }
    if (message.type === 'items' || message.type === 'interactions') {
      emitSplitUpdatesForBackend(backendId, sourceEntry);
    }
    if (message.type === 'interactions') {
      pushUnifiedTabs();
    }
  };

  const readWorkbenchStateSafe = (): WorkbenchState => {
    if (!hub || buildingWorkbenchState) return emptyWorkbenchState();
    buildingWorkbenchState = true;
    try {
      return hub.state();
    } finally {
      buildingWorkbenchState = false;
    }
  };

  const hostFor = (profile: BackendProfile, getEntry?: () => ManagedBackend | undefined): BackendHost =>
    createBackendHostForProfile(
      {
        platform,
        storageRoot,
        inWsl,
        processEnv,
        log,
        runtimeLog,
        getWorkspacePath: () => workspacePath,
        defaultWorkspacePath,
        getWorkspaceFolders: folders,
        getActive: () => active,
        getManagedBackend: (id) => managedBackends.get(id),
        getAllManagedForBackend: allManagedForBackend,
        isBackendRunningTurn: (entry) => isBackendRunningTurn(entry as ManagedBackend),
        mobileAwareWorkbench: summaryAwareWorkbench,
        isAnyClientVisible,
        postForBackend: (backendId, msg, sourceEntry) => postForBackend(backendId, msg, sourceEntry as ManagedBackend | undefined),
        selectFolderCommand,
        openExternalVoid,
        updateStatusBar,
        notifierFor,
        readAppearance,
        readPreferences,
        backendsState,
        projectsState,
        extensionsState,
        readEffectiveMcpServers,
        getInstalledSkills: () => extensionsModule.getInstalledSkills(),
        resolveMcpServersForLaunch,
        ensureBrowserMcpReady,
        ensureAgentsMcpReady: () => ensureAgentsMcpReadyRef(),
        ensureMemoryMcpReady: () => memoryModule.ensureMcpReady(),
        rebindOrchestrationParent: (oldKey, newKey, newSessionId) =>
          orchestratorRef?.rebindParentKey(oldKey, newKey, newSessionId),
        rebindMemorySessionKey: (oldKey, newKey) => memoryModule.rebindSessionKey(oldKey, newKey),
        onRunningStateChanged: () => syncKeepAwakeOwnersRef(),
        applyAppearancePatch,
        applyPreferencesPatch,
        pushBackends,
        pushUnifiedTabs,
        isSuppressTabSync: () => suppressTabSync,
        isUnifiedTabsRestored: () => unifiedTabsRestored,
        unifiedTabs,
        lastBackendRunning,
        runningSessionKeys,
        checkpointKey,
        sessionBoundWorkspace,
        checkpointsBySession,
        refreshSessionCheckpoints,
        getHub: () => hub,
        readWorkbenchStateSafe,
        availability,
        installedVersions,
        cachedExecutables,
        getManagedExecutable,
        persistEnvCache,
        onBackendIdleAfterTurn: (backendId) => {
          const entries = allManagedForBackend(backendId);
          if (entries.some((item) => item.pendingChannelReload && !isBackendRunningTurn(item))) {
            for (const item of entries) {
              if (!isBackendRunningTurn(item)) item.pendingChannelReload = false;
            }
            syncManagedBackendsForChannelChange(backendId);
          }
        },
        accountsProviders,
      },
      profile,
      getEntry,
    );

  const create = (profile: BackendProfile, getEntry?: () => ManagedBackend | undefined): RunningBackend => {
    const profileHost = hostFor(profile, getEntry);
    if (runtimeOptions.createBackend) {
      return runtimeOptions.createBackend(profile, profileHost);
    }
    if (profile.kind === 'dsh') return createDshBackend(profile, profileHost);
    if (profile.kind === 'zcode') return createZcodeBackend(profile, profileHost);
    if (profile.kind === 'claude') return createClaudeBackend(profile, profileHost);
    if (profile.kind === 'pi') return createPiBackend(profile, profileHost);
    if (profile.kind === 'codex') return createCodexBackend(profile, profileHost);
    if (profile.kind === 'codebuddy') return createCodebuddyBackend(profile, profileHost);
    return createAcpBackend(profile, profileHost);
  };

  const startIfNeeded = (): void => {
    if (!active) return;
    const kind = active.backend.currentStatus().kind;
    if (kind === 'idle' || kind === 'notInstalled' || kind === 'untrusted') active.backend.start();
  };
  startIfNeededRef = startIfNeeded;

  syncManagedBackendsForChannelChange = (targetBackendIdOnly?: string): void => {
    for (const [id, entry] of [...managedBackends.entries()]) {
      if (targetBackendIdOnly && id !== targetBackendIdOnly) continue;
      if (isPerSessionProcessBackend(id)) {
        // 按会话起子进程的底层（Claude / CodeBuddy / Pi）仅刷新各会话空闲链接，不整机重启打断并发会话
        entry.boundProviderSignature = boundProviderSignatureFor(id);
        void entry.backend.controller.onSessionChannelChanged?.();
        continue;
      }
      const nextSig = boundProviderSignatureFor(id);
      if (nextSig === entry.boundProviderSignature) {
        entry.pendingChannelReload = false;
        continue;
      }
      if (isBackendRunningTurn(entry)) {
        entry.pendingChannelReload = true;
        continue;
      }
      entry.pendingChannelReload = false;
      const prevSig = entry.boundProviderSignature;
      const matchingTabs = unifiedTabs.items.filter((tab) => {
        if (tab.backendId !== id) return false;
        const tabCh = resolveSessionEffectiveChannel(
          id,
          tab.sessionId ? { sessionId: tab.sessionId } : { tabKey: tab.key },
        );
        return channelSignatureFor(id, tabCh) === prevSig;
      });
      if (matchingTabs.length > 0) {
        const promoKey = scopedChannelPoolKey(id, entry.workspacePath, prevSig);
        if (!worktreeBackends.has(promoKey)) {
          const promotedChannel =
            entry.pinnedChannel ??
            resolveSessionEffectiveChannel(
              id,
              matchingTabs[0]!.sessionId ? { sessionId: matchingTabs[0]!.sessionId } : { tabKey: matchingTabs[0]!.key },
            );
          managedBackends.delete(id);
          entry.poolKey = promoKey;
          entry.pinnedChannel = promotedChannel;
          worktreeBackends.set(promoKey, entry);
          if (active === entry) {
            const curTab = unifiedTabs.current;
            const curTabWantsPrev = curTab ? matchingTabs.some((t) => t.key === curTab.key) : true;
            if (!curTabWantsPrev) {
              void enqueueBackendTransition(async () => {
                if (active !== entry) return;
                targetBackendId = id;
                const curNow = unifiedTabs.current;
                const desiredCh = resolveSessionEffectiveChannel(
                  id,
                  curNow?.backendId === id
                    ? (curNow.sessionId ? { sessionId: curNow.sessionId } : { tabKey: curNow.key })
                    : undefined,
                );
                const opts =
                  curNow?.backendId === id
                    ? {
                        ...(curNow.sessionId ? { targetSessionId: curNow.sessionId } : { openBlank: true }),
                        ...(curNow.worktreePath || curNow.projectPath
                          ? { workspacePath: curNow.worktreePath ?? curNow.projectPath }
                          : {}),
                      }
                    : undefined;
                if (!(await reloadSingleProcessBackendForChannel(id, desiredCh, opts))) {
                  await activateBackend(id, false, opts);
                }
                pushBackends();
              });
            } else {
              pushBackends();
            }
          } else {
            pushBackends();
          }
          continue;
        }
      }
      entry.boundProviderSignature = nextSig;
      void enqueueBackendTransition(async () => {
        const current = managedBackends.get(id);
        if (!current) return;
        if (isBackendRunningTurn(current)) {
          current.boundProviderSignature = prevSig;
          current.pendingChannelReload = true;
          return;
        }
        if (active === current) {
          targetBackendId = id;
          await activateBackend(id, true);
          log(`已切换到底层 ${active?.backend.profile.name ?? id}`);
        } else {
          await stopAndDeleteManagedBackend(id);
          pushBackends();
        }
      });
    }
    for (const [poolKey, entry] of [...worktreeBackends.entries()]) {
      const id = entry.backend.profile.id;
      if (targetBackendIdOnly && id !== targetBackendIdOnly) continue;
      if (isPerSessionProcessBackend(id)) {
        entry.boundProviderSignature = boundProviderSignatureFor(id);
        void entry.backend.controller.onSessionChannelChanged?.();
        continue;
      }
      if (entry.pinnedChannel) {
        const nextPinnedSig = channelSignatureFor(id, entry.pinnedChannel);
        if (nextPinnedSig === entry.boundProviderSignature) {
          entry.pendingChannelReload = false;
          continue;
        }
      } else {
        const nextSig = boundProviderSignatureFor(id);
        if (nextSig === entry.boundProviderSignature) {
          entry.pendingChannelReload = false;
          continue;
        }
      }
      if (isBackendRunningTurn(entry)) {
        entry.pendingChannelReload = true;
        continue;
      }
      entry.pendingChannelReload = false;
      void enqueueBackendTransition(async () => {
        const current = worktreeBackends.get(poolKey);
        if (!current) return;
        if (isBackendRunningTurn(current)) {
          current.pendingChannelReload = true;
          return;
        }
        current.pendingChannelReload = false;
        const wasActive = active === current;
        worktreeBackends.delete(poolKey);
        if (wasActive) active = undefined;
        await current.backend.stop().catch((error: unknown) => log(`停止并行底层失败：${String(error)}`));
        if (wasActive) {
          const curTab = unifiedTabs.current;
          const desiredCh = resolveSessionEffectiveChannel(
            id,
            curTab?.backendId === id
              ? (curTab.sessionId ? { sessionId: curTab.sessionId } : { tabKey: curTab.key })
              : undefined,
          );
          const opts =
            curTab?.backendId === id
              ? {
                  ...(curTab.sessionId ? { targetSessionId: curTab.sessionId } : { openBlank: true }),
                  ...(curTab.worktreePath || curTab.projectPath
                    ? { workspacePath: curTab.worktreePath ?? curTab.projectPath }
                    : {}),
                }
              : undefined;
          targetBackendId = id;
          if (!(await reloadSingleProcessBackendForChannel(id, desiredCh, opts))) {
            await activateBackend(id, false, opts);
          }
        } else {
          pushBackends();
        }
      });
    }
  };

  // 启动时静默做一次纯本地凭据状态探测（不发网络请求，毫秒级完成）
  void refreshAccountInspections({ includeQuota: false }).catch(() => undefined);

  const captureChannelRollback = (
    backendId: string,
    ref: { readonly sessionId?: string; readonly tabKey?: string },
    prevSig: string | undefined,
  ) => {
    const prevBackendBinding = readBackendChannels()[backendId];
    const prevSession = ref.sessionId ? sessionChannels.getSessionBinding(backendId, ref.sessionId) : undefined;
    const prevDraft = !ref.sessionId && ref.tabKey ? sessionChannels.getDraftTabBinding(ref.tabKey, backendId) : undefined;
    return async (currentManaged: ManagedBackend): Promise<void> => {
      if (prevSig !== undefined) currentManaged.boundProviderSignature = prevSig;
      if (ref.sessionId) {
        if (prevSession) sessionChannels.setSessionChannel(backendId, ref.sessionId, prevSession);
        else sessionChannels.clearSessionChannel(backendId, ref.sessionId);
      } else if (ref.tabKey) {
        if (prevDraft) sessionChannels.setDraftTabChannel(ref.tabKey, backendId, prevDraft);
        else sessionChannels.clearDraftTab(ref.tabKey);
      }
      const restoredChannels: Record<string, BackendChannelBinding> = { ...readBackendChannels() };
      if (prevBackendBinding) restoredChannels[backendId] = prevBackendBinding;
      else delete restoredChannels[backendId];
      await writeSetting(undefined, 'backendChannels', Object.keys(restoredChannels).length > 0 ? restoredChannels : undefined);
      pushAccounts();
      pushProviders();
      pushBackends();
      post({ type: 'toast', payload: { level: 'error', text: t('account.switchWhileRunning') } });
    };
  };

  const stopAndDeleteManagedBackend = async (id: string): Promise<void> => {
    const existing = managedBackends.get(id);
    if (!existing) return;
    managedBackends.delete(id);
    lastBackendRunning.delete(id);
    const keyPrefix = `${id}\u0000`;
    for (const key of runningSessionKeys) {
      if (key.startsWith(keyPrefix)) runningSessionKeys.delete(key);
    }
    if (active === existing) {
      active = undefined;
    }
    await existing.backend.stop().catch((error: unknown) => log(`停止底层失败：${String(error)}`));
  };

  const extensionsSignatureFor = (backendId: string): string => extensionsModule.signatureFor(backendId);

  const stopAndDeleteWorktreeBackendsForPath = async (targetPath: string): Promise<void> => {
    const normTarget = normalizeProjectPath(targetPath) || targetPath;
    const toStop: ManagedBackend[] = [];
    for (const [poolKey, entry] of [...worktreeBackends.entries()]) {
      const entryNorm = normalizeProjectPath(entry.workspacePath) || entry.workspacePath;
      if (entryNorm === normTarget) {
        worktreeBackends.delete(poolKey);
        if (active === entry) {
          active = undefined;
        }
        toStop.push(entry);
      }
    }
    await Promise.all(
      toStop.map((entry) => entry.backend.stop().catch((error: unknown) => log(`停止 worktree 底层失败：${String(error)}`))),
    );
  };

  const createManagedEntry = (profile: BackendProfile): ManagedBackend => {
    const ownerRef: { entry?: ManagedBackend } = {};
    const backend = create(profile, () => ownerRef.entry);
    const entry: ManagedBackend = {
      backend,
      profileSignature: JSON.stringify(profile),
      boundProviderSignature: boundProviderSignatureFor(profile.id),
      extensionsSignature: extensionsSignatureFor(profile.id),
      workspacePath,
    };
    ownerRef.entry = entry;
    managedBackends.set(profile.id, entry);
    return entry;
  };

  interface ActivateBackendOptions {
    readonly openBlank?: boolean;
    readonly targetSessionId?: string;
  }

  const activateBackend = async (
    id: string,
    forceReload = false,
    options?: ActivateBackendOptions,
  ): Promise<void> =>
    withSuppressedTabSync(async () => {
      targetBackendId = id;
      const fallbackProfile = profiles().find((p) => p.id === CLAUDE_PROFILE.id) ?? DSH_PROFILE;
      const profile = profiles().find((p) => p.id === id) ?? fallbackProfile;
      if (forceReload) {
        await stopAndDeleteManagedBackend(profile.id);
      }
      let entry = managedBackends.get(profile.id);
      if (!entry) {
        try {
          entry = createManagedEntry(profile);
        } catch (error) {
          log(`启动底层 ${profile.name} 失败：${error instanceof Error ? error.message : String(error)}`);
          if (forceReload) {
            await stopAndDeleteManagedBackend(DSH_PROFILE.id);
          }
          entry = managedBackends.get(DSH_PROFILE.id) ?? createManagedEntry(DSH_PROFILE);
        }
      } else if (entry.workspacePath !== workspacePath) {
        entry.workspacePath = workspacePath;
        entry.backend.controller.setWorkspace(workspacePath, {
          skipAutoOpen: Boolean(options?.openBlank || options?.targetSessionId),
        });
      }
      let desiredBlank = options?.openBlank === true;
      let desiredSessionId = options?.targetSessionId;
      if (!unifiedTabsRestored) {
        const { restoredFromPersisted } = ensureUnifiedTabsRestored(entry);
        if (restoredFromPersisted && !options) {
          let curTab = unifiedTabs.current;
          const openIdeFolders = ideFolderPaths();
          if (isIdeHost && openIdeFolders.length > 0 && curTab) {
            const curTabProject = curTab.worktreePath ?? curTab.projectPath;
            const normTabProject = curTabProject ? normalizeProjectPath(curTabProject) : undefined;
            const inCurrentIde = Boolean(normTabProject && openIdeFolders.includes(normTabProject));
            // IDE 宿主启动时若恢复的活动标签属于其他项目（非当前 IDE 打开的目录且非 worktree），
            // 保持跟随当前 IDE 打开的项目，不让旧标签反向劫持底部项目路径
            if (!inCurrentIde && !curTab.worktreePath) {
              if (!curTab.sessionId) {
                unifiedTabs.setTabProject(curTab.key, workspacePath);
              } else {
                const matchingTab = unifiedTabs.findLastByProject(workspacePath, entry.backend.profile.id);
                if (matchingTab) {
                  unifiedTabs.setActive(matchingTab.key);
                  curTab = matchingTab;
                } else {
                  curTab = unifiedTabs.openNew(entry.backend.profile.id, { projectPath: workspacePath });
                }
              }
            }
          }
          if (curTab?.backendId === entry.backend.profile.id) {
            const curTabProject = curTab.worktreePath ?? curTab.projectPath;
            if (curTabProject && curTabProject !== workspacePath) {
              workspacePath = curTabProject;
              await platform.workspaceState.update(FOLDER_KEY, workspacePath);
              if (entry.workspacePath !== workspacePath) {
                entry.workspacePath = workspacePath;
                entry.backend.controller.setWorkspace(workspacePath, { skipAutoOpen: true });
              }
              pushProjects();
              void hub?.refreshSourceControl();
            }
            const currentControllerSession = entry.backend.controller.peekSnapshot?.().session.id;
            if (curTab.sessionId && curTab.sessionId !== currentControllerSession) {
              desiredSessionId = curTab.sessionId;
            } else if (!curTab.sessionId && currentControllerSession) {
              desiredBlank = true;
            }
          }
        }
      } else if (forceReload && !options) {
        const curTab = unifiedTabs.current;
        if (curTab?.backendId === entry.backend.profile.id) {
          const curTabProject = curTab.worktreePath ?? curTab.projectPath;
          if (curTabProject && curTabProject !== entry.workspacePath) {
            entry.workspacePath = curTabProject;
            entry.backend.controller.setWorkspace(curTabProject, { skipAutoOpen: true });
          }
          const currentControllerSession = entry.backend.controller.peekSnapshot?.().session.id;
          if (curTab.sessionId && curTab.sessionId !== currentControllerSession) {
            desiredSessionId = curTab.sessionId;
          } else if (!curTab.sessionId && currentControllerSession) {
            desiredBlank = true;
          }
        }
      }
      active = entry;
      targetBackendId = entry.backend.profile.id;
      if (preActiveColdSends.length > 0) {
        entry.pendingColdSends = [...(entry.pendingColdSends ?? []), ...preActiveColdSends.splice(0)];
      }
      if (preActiveModelSelection) {
        entry.pendingModelSelection = preActiveModelSelection;
        preActiveModelSelection = undefined;
      }
      if (preActivePermissionSelection) {
        entry.pendingPermissionSelection = preActivePermissionSelection;
        preActivePermissionSelection = undefined;
      }
      if (desiredBlank) {
        await entry.backend.controller.handle({ type: 'newSession', payload: {} });
      } else if (desiredSessionId) {
        await entry.backend.controller.handle({
          type: 'switchSession',
          payload: { sessionId: desiredSessionId },
        });
      }
      updateStatusBar();
      // 工作区受信任时在宿主激活阶段后台静默预热默认底层，无需等到 Webview 打开才开始启动
      if (isAnyClientVisible() || platform.isWorkspaceTrusted() || (entry.pendingColdSends && entry.pendingColdSends.length > 0)) {
        startIfNeeded();
      }
      if (isAnyClientVisible()) {
        const snap = applyWarmCatalogAndColdOverlay(
          withUnifiedTabs(entry.backend.controller.snapshot()),
          entry.backend.profile.id,
          entry,
        );
        lastPostedTabsJson = JSON.stringify(snap.tabs);
        post({ type: 'snapshot', payload: snap });
      } else {
        pushBackends();
      }
      if (isEntryConnected(entry)) {
        void flushColdSendsForEntry(entry);
      }
    });

  let switching: Promise<void> = Promise.resolve();
  const enqueueBackendTransition = (task: () => Promise<void>): Promise<void> => {
    switching = switching.then(task, task);
    return switching;
  };
  enqueueBackendTransitionRef = enqueueBackendTransition;
  stopAndDeleteManagedBackendRef = stopAndDeleteManagedBackend;
  activateBackendRef = (id) => activateBackend(id);
  createManagedEntryRef = createManagedEntry;

  const switchBackend = (id: string, forceReload = false): Promise<void> =>
    enqueueBackendTransition(async () => {
      if (!forceReload && active?.backend.profile.id === id) {
        if (isAnyClientVisible()) startIfNeeded();
        return;
      }
      targetBackendId = id;
      await activateBackend(id, forceReload);
      log(`已切换到底层 ${active?.backend.profile.name ?? id}`);
    });
  switchBackendFn = switchBackend;

  const createPooledEntry = (
    poolKey: string,
    profile: BackendProfile,
    cwd: string,
    pinnedChannel?: BackendChannelBinding,
  ): ManagedBackend => {
    const ownerRef: { entry?: ManagedBackend } = {};
    const parallelBackend = create(profile, () => ownerRef.entry);
    const entry: ManagedBackend = {
      backend: parallelBackend,
      profileSignature: JSON.stringify(profile),
      boundProviderSignature: pinnedChannel
        ? channelSignatureFor(profile.id, pinnedChannel)
        : boundProviderSignatureFor(profile.id),
      extensionsSignature: extensionsSignatureFor(profile.id),
      workspacePath: cwd,
      poolKey,
      ...(pinnedChannel ? { pinnedChannel } : {}),
    };
    ownerRef.entry = entry;
    worktreeBackends.set(poolKey, entry);
    return entry;
  };

  const activatePooledEntry = async (
    pooled: ManagedBackend,
    poolKey: string,
    effectiveCwd: string,
    options?: ActivateBackendOptions,
  ): Promise<void> => {
    const switchedController = active !== pooled;
    worktreeBackends.delete(poolKey);
    worktreeBackends.set(poolKey, pooled);
    active = pooled;
    targetBackendId = pooled.backend.profile.id;
    await withSuppressedTabSync(async () => {
      if (pooled.workspacePath !== effectiveCwd) {
        pooled.workspacePath = effectiveCwd;
        pooled.backend.controller.setWorkspace(effectiveCwd, { skipAutoOpen: true });
      }
      if (options?.openBlank) {
        await pooled.backend.controller.handle({ type: 'newSession', payload: {} });
      } else if (options?.targetSessionId) {
        await pooled.backend.controller.handle({
          type: 'switchSession',
          payload: { sessionId: options.targetSessionId },
        });
      }
    });
    updateStatusBar();
    if (isAnyClientVisible()) {
      startIfNeeded();
      const snap = applyWarmCatalogAndColdOverlay(
        withUnifiedTabs(pooled.backend.controller.snapshot()),
        pooled.backend.profile.id,
        pooled,
      );
      lastPostedTabsJson = JSON.stringify(snap.tabs);
      post({ type: 'snapshot', payload: snap });
    } else if (switchedController) {
      pushBackends();
    }
    if (isEntryConnected(pooled)) {
      void flushColdSendsForEntry(pooled);
    }
  };

  const reloadSingleProcessBackendForChannel = async (
    backendId: string,
    targetChannel: BackendChannelBinding,
    options?: ActivateBackendOptions & { readonly workspacePath?: string },
  ): Promise<boolean> => {
    if (isPerSessionProcessBackend(backendId)) return false;
    const effectiveCwd = options?.workspacePath ?? workspacePath;
    const nextSig = channelSignatureFor(backendId, targetChannel);
    const poolKey = scopedChannelPoolKey(backendId, effectiveCwd, nextSig);
    const existingPooled = worktreeBackends.get(poolKey);
    if (existingPooled) {
      await activatePooledEntry(existingPooled, poolKey, effectiveCwd, options);
      return true;
    }
    const existing = managedBackends.get(backendId);
    if (existing && existing.boundProviderSignature === nextSig) {
      if (active !== existing) {
        await activateBackend(backendId, false, options);
        return true;
      }
      return false;
    }
    // 单进程 ACP/RPC 底层（含 L1 目录隔离 + Rust mount-ns 的 Antigravity）按账号/渠道保活并行池：
    // 即使主 entry 已被提升/移入池中，也能直接为新账号起独立热进程，不打断也不串用原渠道热进程。
    const profile = profiles().find((p) => p.id === backendId) ?? existing?.backend.profile;
    if (!profile) return false;
    await evictExcessIdlePooledBackends(poolKey);
    const pooled = createPooledEntry(poolKey, profile, effectiveCwd, targetChannel);
    pooled.backend.start();
    await activatePooledEntry(pooled, poolKey, effectiveCwd, options);
    return true;
  };

  const pushBlankSessionView = (entry: ManagedBackend): void => {
    if (!isAnyClientVisible()) return;
    const bid = entry.backend.profile.id;
    const snap = applyWarmCatalogAndColdOverlay(
      withUnifiedTabs(entry.backend.controller.peekSnapshot?.() ?? entry.backend.controller.snapshot()),
      bid,
      entry,
    );
    post({ type: 'session', backendId: bid, sessionKey: '', payload: snap.session });
    post({ type: 'models', backendId: bid, sessionKey: '', payload: snap.models });
    post({ type: 'permissions', backendId: bid, sessionKey: '', payload: snap.permissions });
  };

  const openNewTabInActive = (): Promise<void> =>
    enqueueBackendTransition(async () => {
      ensureUnifiedTabsRestored(active);
      const backendId = active?.backend.profile.id ?? targetBackendId;
      const createdTab = unifiedTabs.openNew(backendId, { projectPath: workspacePath });
      const desiredChannel = resolveSessionEffectiveChannel(backendId, { tabKey: createdTab.key });
      if (await reloadSingleProcessBackendForChannel(backendId, desiredChannel, { openBlank: true })) {
        pushUnifiedTabs();
        return;
      }
      let shouldPushBlank = false;
      if (active) {
        shouldPushBlank = !active.backend.controller.peekSnapshot?.().session.id;
        await withSuppressedTabSync(() => active!.backend.controller.handle({ type: 'newSession', payload: {} }));
      }
      pushUnifiedTabs();
      if (shouldPushBlank && active) {
        pushBlankSessionView(active);
      }
    });

  const applyWorkspacePath = async (
    nextPath: string,
    options?: { readonly skipControllerSync?: boolean; readonly skipAutoOpen?: boolean },
  ): Promise<void> => {
    const changed = nextPath !== workspacePath;
    if (changed) {
      workspacePath = nextPath;
      await platform.workspaceState.update(FOLDER_KEY, workspacePath);
    }
    if (!options?.skipControllerSync && active && active.workspacePath !== workspacePath) {
      active.workspacePath = workspacePath;
      active.lastObservedSessionId = undefined;
      notifierFor(active.backend.profile.id).reset();
      await withSuppressedTabSync(async () => {
        active!.backend.controller.setWorkspace(workspacePath, {
          skipAutoOpen: options?.skipAutoOpen === true,
        });
      });
      active.backend.controller.backendsChanged();
    }
    if (changed) {
      void reloadPluginsForWorkspace(workspacePath);
      pushProjects();
      void hub?.refreshSourceControl();
      void hub?.refreshArtifacts();
    }
  };

  const activateUnifiedTabUnlocked = async (key: string): Promise<void> => {
    ensureUnifiedTabsRestored(active);
    const tab = unifiedTabs.setActive(key);
    if (!tab) return;
    // 跨项目 / 多 worktree 隔离标签：切回绑定了目标项目或 worktree 的标签时自动同步活动工作区
    const targetWorkspace = tab.worktreePath ?? tab.projectPath;
    if (targetWorkspace && targetWorkspace !== workspacePath) {
      workspacePath = targetWorkspace;
      await platform.workspaceState.update(FOLDER_KEY, workspacePath);
      pushProjects();
      void hub?.refreshSourceControl();
    }
    const desiredChannel = resolveSessionEffectiveChannel(
      tab.backendId,
      tab.sessionId ? { sessionId: tab.sessionId } : { tabKey: tab.key },
    );
    const tabActivateOpts: ActivateBackendOptions & { readonly workspacePath?: string } = {
      ...(tab.sessionId ? { targetSessionId: tab.sessionId } : { openBlank: true }),
      workspacePath: targetWorkspace ?? workspacePath,
    };
    const pooledTarget = (() => {
      const matched = findManagedForTab(tab);
      return matched?.poolKey ? matched : undefined;
    })();
    if (pooledTarget) {
      const switchedController = active !== pooledTarget;
      active = pooledTarget;
      targetBackendId = pooledTarget.backend.profile.id;
      if (targetWorkspace && active.workspacePath !== targetWorkspace) {
        active.workspacePath = targetWorkspace;
        active.lastObservedSessionId = undefined;
        notifierFor(active.backend.profile.id).reset();
        await withSuppressedTabSync(async () => {
          active!.backend.controller.setWorkspace(targetWorkspace, { skipAutoOpen: true });
        });
        active.backend.controller.backendsChanged();
      }
      const curSid = active.backend.controller.peekSnapshot?.().session.id;
      if (tab.sessionId ? curSid !== tab.sessionId : Boolean(curSid)) {
        await withSuppressedTabSync(async () => {
          if (tab.sessionId) {
            await active!.backend.controller.handle({
              type: 'switchSession',
              payload: { sessionId: tab.sessionId },
            });
          } else {
            await active!.backend.controller.handle({ type: 'newSession', payload: {} });
          }
        });
      }
      updateStatusBar();
      if (isAnyClientVisible()) {
        startIfNeeded();
        if (switchedController) {
          const snap = applyWarmCatalogAndColdOverlay(
            withUnifiedTabs(active.backend.controller.snapshot()),
            active.backend.profile.id,
            active,
          );
          lastPostedTabsJson = JSON.stringify(snap.tabs);
          post({ type: 'snapshot', payload: snap });
        } else if (!tab.sessionId && !curSid) {
          pushBlankSessionView(active);
        }
      }
      if (tab.sessionId) void refreshSessionCheckpoints(targetWorkspace ?? workspacePath, tab.backendId, tab.sessionId);
      pushUnifiedTabs(true);
      return;
    }
    const mainEntryForBackend = managedBackends.get(tab.backendId);
    if (tab.backendId !== active?.backend.profile.id || (mainEntryForBackend && active !== mainEntryForBackend)) {
      if (await reloadSingleProcessBackendForChannel(tab.backendId, desiredChannel, tabActivateOpts)) {
        if (tab.sessionId) void refreshSessionCheckpoints(targetWorkspace ?? workspacePath, tab.backendId, tab.sessionId);
        log(`已通过标签切换到底层 ${active?.backend.profile.name ?? tab.backendId}`);
        return;
      }
      await activateBackend(tab.backendId, false, tabActivateOpts);
      if (tab.sessionId) void refreshSessionCheckpoints(targetWorkspace ?? workspacePath, tab.backendId, tab.sessionId);
      log(`已通过标签切换到底层 ${active?.backend.profile.name ?? tab.backendId}`);
      return;
    }
    if (await reloadSingleProcessBackendForChannel(tab.backendId, desiredChannel, tabActivateOpts)) {
      if (tab.sessionId) void refreshSessionCheckpoints(targetWorkspace ?? workspacePath, tab.backendId, tab.sessionId);
      pushUnifiedTabs(true);
      return;
    }
    if (active) {
      if (targetWorkspace && active.workspacePath !== targetWorkspace) {
        active.workspacePath = targetWorkspace;
        active.lastObservedSessionId = undefined;
        notifierFor(active.backend.profile.id).reset();
        await withSuppressedTabSync(async () => {
          active!.backend.controller.setWorkspace(targetWorkspace, { skipAutoOpen: true });
        });
        active.backend.controller.backendsChanged();
      }
      const wasBlank = !active.backend.controller.peekSnapshot?.().session.id;
      await withSuppressedTabSync(async () => {
        if (tab.sessionId) {
          await active!.backend.controller.handle({
            type: 'switchSession',
            payload: { sessionId: tab.sessionId },
          });
        } else {
          await active!.backend.controller.handle({ type: 'newSession', payload: {} });
        }
      });
      if (tab.sessionId) void refreshSessionCheckpoints(targetWorkspace ?? workspacePath, tab.backendId, tab.sessionId);
      pushUnifiedTabs(true);
      if (!tab.sessionId && wasBlank) {
        pushBlankSessionView(active);
      }
      return;
    }
    pushUnifiedTabs(true);
  };

  /**
   * 跨项目隔离切换工作区：
   * - 保留顶部已打开的其他项目会话标签，不再重置标签栏；
   * - 当前在空的新对话标签上切换项目时，就地更新该标签归属项目；
   * - 当前在已有会话标签上切换项目时，保留当前标签，切到目标项目已有标签或新开一个空标签；
   * - `preserveCurrentTab: true` 供工作台跳转（紧接着会打开/新建指定会话）仅更新底层工作区路径。
   */
  const switchWorkspace = async (
    projectPath: string,
    options?: { readonly skipControllerSync?: boolean; readonly preserveCurrentTab?: boolean },
  ): Promise<void> => {
    const nextPath = normalizeProjectPath(projectPath) || projectPath;
    await saveRecentProjectPath(nextPath);
    if (options?.preserveCurrentTab) {
      if (nextPath === workspacePath) {
        pushProjects();
        return;
      }
      await applyWorkspacePath(nextPath, {
        skipControllerSync: options.skipControllerSync,
        skipAutoOpen: true,
      });
      pushUnifiedTabs();
      return;
    }

    await enqueueBackendTransition(async () => {
      ensureUnifiedTabsRestored(active);
      const cur = unifiedTabs.current;
      const curWorkspace = cur?.worktreePath ?? cur?.projectPath;
      if (nextPath === workspacePath && (!cur || curWorkspace === nextPath)) {
        if (cur && !cur.projectPath && !cur.worktreePath) {
          unifiedTabs.setTabProject(cur.key, nextPath);
          pushUnifiedTabs();
        }
        pushProjects();
        return;
      }

      if (cur && !cur.sessionId && !cur.worktreePath) {
        // 当前在空的新对话标签上切换项目：就地更新该标签归属的项目，保留其他项目标签
        unifiedTabs.setTabProject(cur.key, nextPath);
        await applyWorkspacePath(nextPath, {
          skipControllerSync: options?.skipControllerSync,
          skipAutoOpen: true,
        });
        if (!options?.skipControllerSync && active) {
          await withSuppressedTabSync(() => active!.backend.controller.handle({ type: 'newSession', payload: {} }));
        }
        pushProjects();
        pushUnifiedTabs(true);
        return;
      }

      // 当前在已有会话标签上切换项目：保留当前标签，优先激活目标项目已有标签，否则新开空标签
      const existing = unifiedTabs.findLastByProject(nextPath);
      if (existing) {
        await activateUnifiedTabUnlocked(existing.key);
        pushProjects();
        return;
      }

      const backendId = active?.backend.profile.id ?? targetBackendId;
      const createdTab = unifiedTabs.openNew(backendId, { projectPath: nextPath });
      await applyWorkspacePath(nextPath, {
        skipControllerSync: options?.skipControllerSync,
        skipAutoOpen: true,
      });
      const desiredChannel = resolveSessionEffectiveChannel(backendId, { tabKey: createdTab.key });
      if (!(await reloadSingleProcessBackendForChannel(backendId, desiredChannel, { openBlank: true }))) {
        if (!options?.skipControllerSync && active) {
          await withSuppressedTabSync(() => active!.backend.controller.handle({ type: 'newSession', payload: {} }));
        }
      }
      pushProjects();
      pushUnifiedTabs(true);
    });
  };

  const openSessionInActive = (
    payload: Extract<WebviewToHost, { type: 'switchSession' }>['payload'],
  ): Promise<void> =>
    enqueueBackendTransition(async () => {
      ensureUnifiedTabsRestored(active);
      const backendId = active?.backend.profile.id ?? targetBackendId;
      unifiedTabs.open(backendId, payload.sessionId, payload.label, workspacePath);
      const desiredChannel = resolveSessionEffectiveChannel(backendId, { sessionId: payload.sessionId });
      if (await reloadSingleProcessBackendForChannel(backendId, desiredChannel, { targetSessionId: payload.sessionId })) {
        pushUnifiedTabs();
        return;
      }
      if (active) {
        await withSuppressedTabSync(() => active!.backend.controller.handle({ type: 'switchSession', payload }));
      }
      pushUnifiedTabs();
    });
  openSessionInActiveFn = openSessionInActive;

  const activateUnifiedTab = (key: string): Promise<void> =>
    enqueueBackendTransition(() => activateUnifiedTabUnlocked(key));

  type ClosedTabLike = {
    readonly key?: string;
    readonly backendId: string;
    readonly sessionId?: string;
    readonly projectPath?: string;
    readonly worktreePath?: string;
  };
  /** 统一标签关闭后的收尾：同步底层标签、回收空闲并行控制器、切换活动标签与项目工作区并推送最新标签栏。 */
  const finishClosedTabs = async (
    closed: readonly ClosedTabLike[],
    activeChanged: boolean,
    nextActive: ClosedTabLike,
  ): Promise<void> => {
    for (const tab of closed) {
      if (!tab.sessionId && tab.key) {
        sessionChannels.clearDraftTab(tab.key);
      }
      await closeSessionInController(tab.backendId, tab.sessionId, tab.worktreePath);
    }
    if (activeChanged) {
      const nextWorkspace = nextActive.worktreePath ?? nextActive.projectPath;
      if (nextWorkspace && nextWorkspace !== workspacePath) {
        workspacePath = nextWorkspace;
        await platform.workspaceState.update(FOLDER_KEY, workspacePath);
        pushProjects();
        void hub?.refreshSourceControl();
      }
    }
    const nextTab = unifiedTabs.current;
    const pooledNext = activeChanged && nextTab ? findManagedForTab(nextTab) : undefined;
    if (activeChanged && pooledNext?.poolKey) {
      const switchedController = active !== pooledNext;
      active = pooledNext;
      targetBackendId = pooledNext.backend.profile.id;
      const nextWorkspace = nextActive.worktreePath ?? nextActive.projectPath;
      if (nextWorkspace && active.workspacePath !== nextWorkspace) {
        active.workspacePath = nextWorkspace;
        active.lastObservedSessionId = undefined;
        notifierFor(active.backend.profile.id).reset();
        await withSuppressedTabSync(async () => {
          active!.backend.controller.setWorkspace(nextWorkspace, { skipAutoOpen: true });
        });
        active.backend.controller.backendsChanged();
      }
      await withSuppressedTabSync(async () => {
        if (nextActive.sessionId) {
          await active!.backend.controller.handle({
            type: 'switchSession',
            payload: { sessionId: nextActive.sessionId },
          });
        } else {
          await active!.backend.controller.handle({ type: 'newSession', payload: {} });
        }
      });
      updateStatusBar();
      if (switchedController && isAnyClientVisible()) {
        startIfNeeded();
        const snap = withUnifiedTabs(active.backend.controller.snapshot());
        lastPostedTabsJson = JSON.stringify(snap.tabs);
        post({ type: 'snapshot', payload: snap });
      }
      await evictIdleWorktreeBackends();
      pushUnifiedTabs(true);
      return;
    }
    if (activeChanged && (nextActive.backendId !== active?.backend.profile.id || active?.poolKey)) {
      const nextWorkspace = nextActive.worktreePath ?? nextActive.projectPath;
      const desiredChannel = resolveSessionEffectiveChannel(
        nextActive.backendId,
        nextActive.sessionId ? { sessionId: nextActive.sessionId } : nextTab ? { tabKey: nextTab.key } : undefined,
      );
      const tabOpts = nextActive.sessionId ? { targetSessionId: nextActive.sessionId } : { openBlank: true };
      const reloaded = await reloadSingleProcessBackendForChannel(nextActive.backendId, desiredChannel, {
        ...tabOpts,
        ...(nextWorkspace ? { workspacePath: nextWorkspace } : {}),
      });
      if (!reloaded) {
        await activateBackend(nextActive.backendId, false, tabOpts);
      }
      await evictIdleWorktreeBackends();
      pushUnifiedTabs(true);
      return;
    }
    if (activeChanged && active) {
      const nextWorkspace = nextActive.worktreePath ?? nextActive.projectPath;
      const desiredChannel = resolveSessionEffectiveChannel(
        nextActive.backendId,
        nextActive.sessionId ? { sessionId: nextActive.sessionId } : nextTab ? { tabKey: nextTab.key } : undefined,
      );
      const reloaded = await reloadSingleProcessBackendForChannel(
        nextActive.backendId,
        desiredChannel,
        nextActive.sessionId ? { targetSessionId: nextActive.sessionId } : { openBlank: true },
      );
      if (!reloaded) {
        const wasBlank = !active.backend.controller.peekSnapshot?.().session.id;
        if (nextWorkspace && active.workspacePath !== nextWorkspace) {
          active.workspacePath = nextWorkspace;
          active.lastObservedSessionId = undefined;
          notifierFor(active.backend.profile.id).reset();
          await withSuppressedTabSync(async () => {
            active!.backend.controller.setWorkspace(nextWorkspace, { skipAutoOpen: true });
          });
          active.backend.controller.backendsChanged();
        }
        await withSuppressedTabSync(async () => {
          if (nextActive.sessionId) {
            await active!.backend.controller.handle({
              type: 'switchSession',
              payload: { sessionId: nextActive.sessionId },
            });
          } else {
            await active!.backend.controller.handle({ type: 'newSession', payload: {} });
          }
        });
        await evictIdleWorktreeBackends();
        pushUnifiedTabs(true);
        if (!nextActive.sessionId && wasBlank) {
          pushBlankSessionView(active);
        }
        return;
      }
    }
    await evictIdleWorktreeBackends();
    pushUnifiedTabs(true);
  };

  const closeUnifiedTab = (key: string): Promise<void> =>
    enqueueBackendTransition(async () => {
      ensureUnifiedTabsRestored(active);
      const res = unifiedTabs.close(key);
      if (!res) return;
      await finishClosedTabs([res.closed], res.activeChanged, res.nextActive);
    });

  /** 关闭某个会话在所有底层中打开的标签（删除会话时使用）。 */
  const closeUnifiedTabsForSession = (backendId: string, sessionId: string): Promise<void> =>
    enqueueBackendTransition(async () => {
      const ck = checkpointKey(backendId, sessionId);
      checkpointsBySession.delete(ck);
      sessionBoundWorkspace.delete(ck);
      ensureUnifiedTabsRestored(active);
      const keys = unifiedTabs.items
        .filter((tab) => tab.backendId === backendId && tab.sessionId === sessionId)
        .map((tab) => tab.key);
      const res = keys.length > 0 ? unifiedTabs.closeMany(keys) : undefined;
      if (!res) return;
      await finishClosedTabs(res.closed, res.activeChanged, res.nextActive);
    });

  /** 标签顺序只影响界面，不需要排队切底层。 */
  const moveUnifiedTab = (key: string, toIndex: number): void => {
    ensureUnifiedTabsRestored(active);
    if (unifiedTabs.move(key, toIndex)) pushUnifiedTabs();
  };

  const closeUnifiedTabs = (
    key: string,
    scope: Extract<WebviewToHost, { type: 'closeTabs' }>['payload']['scope'],
  ): Promise<void> =>
    enqueueBackendTransition(async () => {
      ensureUnifiedTabsRestored(active);
      const items = [...unifiedTabs.items];
      const index = items.findIndex((tab) => tab.key === key);
      if (index < 0) return;
      const keys = items
        .filter((_, i) => (scope === 'others' ? i !== index : scope === 'left' ? i < index : scope === 'right' ? i > index : true))
        .map((tab) => tab.key);
      const res = keys.length > 0 ? unifiedTabs.closeMany(keys) : undefined;
      if (!res) return;
      await finishClosedTabs(res.closed, res.activeChanged, res.nextActive);
    });

  const selectBackendForCurrentTab = (id: string, persistDefault = true): Promise<void> =>
    enqueueBackendTransition(async () => {
      ensureUnifiedTabsRestored(active);
      const resolved = resolveBackendId(id);
      if (persistDefault) {
        await persistDefaultBackend(resolved);
      }
      const cur = unifiedTabs.current;
      if (cur && !cur.sessionId) {
        // 当前在空的新对话标签上切换智能体：就地更新该标签的智能体归属，保留其他所有标签
        unifiedTabs.setTabBackend(cur.key, resolved);
        if (resolved !== active?.backend.profile.id) {
          await activateBackend(resolved, false, { openBlank: true });
          log(`已切换到底层 ${active?.backend.profile.name ?? resolved}`);
        } else {
          pushBackends();
          pushUnifiedTabs();
        }
        return;
      }
      if (resolved === active?.backend.profile.id) {
        pushBackends();
        return;
      }
      // 当前在已有会话的标签上切换智能体：保留当前标签，切到当前项目下目标智能体已有标签或新开一个空标签
      const existing = unifiedTabs.findLastByBackend(resolved, workspacePath);
      if (existing) {
        unifiedTabs.setActive(existing.key);
        await activateBackend(
          resolved,
          false,
          existing.sessionId ? { targetSessionId: existing.sessionId } : { openBlank: true },
        );
      } else {
        unifiedTabs.openNew(resolved, { projectPath: workspacePath });
        await activateBackend(resolved, false, { openBlank: true });
      }
      log(`已切换到底层 ${active?.backend.profile.name ?? resolved}`);
    });

  const reloadActiveIfExtensionsChanged = (): void => {
    for (const [id, entry] of [...managedBackends.entries()]) {
      const nextSig = extensionsSignatureFor(id);
      if (nextSig === entry.extensionsSignature) continue;
      if (isBackendRunningTurn(entry)) continue;
      const prevSig = entry.extensionsSignature;
      entry.extensionsSignature = nextSig;
      void enqueueBackendTransition(async () => {
        const current = managedBackends.get(id);
        if (!current) return;
        if (isBackendRunningTurn(current)) {
          current.extensionsSignature = prevSig;
          return;
        }
        if (active === current) {
          targetBackendId = id;
          await activateBackend(id, true);
        } else {
          await stopAndDeleteManagedBackend(id);
          pushBackends();
        }
      });
    }
    for (const [poolKey, entry] of [...worktreeBackends.entries()]) {
      const id = entry.backend.profile.id;
      const nextSig = extensionsSignatureFor(id);
      if (nextSig === entry.extensionsSignature) continue;
      if (isBackendRunningTurn(entry)) continue;
      entry.extensionsSignature = nextSig;
      void enqueueBackendTransition(async () => {
        const current = worktreeBackends.get(poolKey);
        if (!current || isBackendRunningTurn(current)) return;
        worktreeBackends.delete(poolKey);
        if (active === current) active = undefined;
        await current.backend.stop().catch((error: unknown) => log(`停止并行底层失败：${String(error)}`));
        pushBackends();
      });
    }
  };
  reloadActiveIfExtensionsChangedRef = reloadActiveIfExtensionsChanged;

  void cleanupStaleLaunchFiles(storageRoot).catch(() => undefined);

  void enqueueBackendTransition(async () => {
    await initialSkillsLoaded;
    if (runtimeDisposed) return;
    await activateBackend(defaultBackendId);
  });
  const current = (): RunningBackend | undefined => active?.backend;

  const unattendedRunner = createHostUnattendedRunner({
    platform,
    storageRoot,
    log,
    runtimeLog,
    processEnv,
    getActiveDshClient: () => {
      const entry = managedBackends.get(DSH_PROFILE.id);
      if (!entry) return undefined;
      const desiredChannel = effectiveChannelFor(DSH_PROFILE.id);
      const desiredSig = channelSignatureFor(DSH_PROFILE.id, desiredChannel);
      const entryChannel = entry.pinnedChannel ?? channelFor(DSH_PROFILE.id);
      const entrySig = channelSignatureFor(DSH_PROFILE.id, entryChannel);
      if (entry.boundProviderSignature !== desiredSig || entrySig !== desiredSig) {
        return undefined;
      }
      return entry.backend.dshClient?.();
    },
    ensureBrowserMcpReady,
    ensureAgentsMcpReady: () => ensureAgentsMcpReadyRef(),
    ensureMemoryMcpReady: () => memoryModule.ensureMcpReady(),
    getInstalledSkills: () => extensionsModule.getInstalledSkills(),
    resolveMcpServersForLaunch,
    channelFor,
    effectiveChannelFor,
    readProviders,
    readAccounts,
    readProtocolGatewayEnabled,
    providerProxy,
    getManagedExecutable,
    getWorkspacePath: () => workspacePath,
    isBackendRunningTurn: (backendId) => allManagedForBackend(backendId).some((entry) => isBackendRunningTurn(entry)),
    currentSlotOwner,
    setLastActiveCodebuddyAccountId: accountsProviders.setLastActiveCodebuddyAccountId,
  });

  const contextForManaged = (entry: ManagedBackend) => ({
    backendId: entry.backend.profile.id,
    backendName: entry.backend.profile.name,
    workspacePath: entry.workspacePath,
    snapshot: entry.backend.controller.peekSnapshot?.() ?? entry.backend.controller.snapshot(),
    crossProjectSessions: entry.backend.controller.allWorkspaceSessions?.() ?? [],
    latestAssistantText: (sid: string) => entry.backend.controller.latestAssistantText?.(sid),
  });

  hub = new WorkbenchHub({
    globalState: platform.globalState,
    runner: unattendedRunner,
    locale: getLocale,
    isWorkspaceTrusted: () => platform.isWorkspaceTrusted(),
    isWebviewVisible: isAnyClientVisible,
    isBackgroundSchedulerActive: () =>
      platform.schedulerLockDir ? isSchedulerLockHeld(schedulerLockPath(platform.schedulerLockDir), process.pid) : false,
    ...(platform.onSchedulesChanged ? { onSchedulesChanged: platform.onSchedulesChanged } : {}),
    openFile: (path) => sendInlineFile(path),
    openDiff: (request, meta) => sendInlineDiff(request, meta),
    getHttpProxy: () => platform.settings.getHttpProxy(),
    getWebhookBaseUrl: () => {
      const state = currentRemoteState();
      if (state?.tunnelUrl) return state.tunnelUrl;
      if (state?.relay?.publicUrl) return state.relay.publicUrl;
      if (state?.quickTunnel?.url) return state.quickTunnel.url;
      if (state?.running && state.port) return `http://127.0.0.1:${state.port}`;
      return undefined;
    },
    getWebhookSecret: (ruleId) => platform.secrets.get(`halo.automation.webhookSecret.${ruleId}`),
    setWebhookSecret: (ruleId, secret) => platform.secrets.store(`halo.automation.webhookSecret.${ruleId}`, secret),
    deleteWebhookSecret: (ruleId) => platform.secrets.delete(`halo.automation.webhookSecret.${ruleId}`),
    getGitLabToken: () => resolveScopedGitLabToken(workspacePath),
    confirm: (message, detail, action) => mobileAwareWorkbench.confirm(message, detail, action),
    getDirectProvider: async () => {
      const providers = readProviders();
      const activeId = active?.backend.profile.id;
      const ordered = [
        ...(activeId ? providers.filter((p) => p.boundBackendIds.includes(activeId)) : []),
        ...providers.filter((p) => !activeId || !p.boundBackendIds.includes(activeId)),
      ];
      for (const provider of ordered) {
        if (!provider.openaiChatUrl && !provider.anthropicUrl) continue;
        const apiKey = await platform.secrets.get(providerSecretKey(provider.id));
        if (apiKey?.trim()) {
          return { provider, apiKey: apiKey.trim() };
        }
      }
      return undefined;
    },
    removeWorktree: async (target) => {
      await removeWorktreeWithLifecycleHooks(target);
    },
    workspacePath: () => workspacePath,
    projects: projectsState,
    profiles,
    schedulePermission: readSchedulePermission,
    artifactsDir: join(storageRoot, 'artifacts'),
    ...(platform.sharedSyncRoot ? { sharedSyncRoot: platform.sharedSyncRoot } : {}),
    pickOpenDialog: (options) => platform.pickOpenDialog(options),
    sessionExpirationDays: readSessionExpirationDays,
    activeSessionKeys: activeSessionKeysForHub,
    getSubSessions: () => orchestratorRef?.getState().items ?? [],
    activeContext: () => (active ? contextForManaged(active) : undefined),
    liveContexts: (reuseActive) =>
      allLiveManagedBackends().map((entry) =>
        reuseActive &&
        entry === active &&
        reuseActive.backendId === entry.backend.profile.id &&
        reuseActive.workspacePath === entry.workspacePath
          ? reuseActive
          : contextForManaged(entry),
      ),
    backendContext: (backendId) => {
      if (active?.backend.profile.id === backendId) return contextForManaged(active);
      const entry = managedBackends.get(backendId) ?? allManagedForBackend(backendId)[0];
      return entry ? contextForManaged(entry) : undefined;
    },
    switchProjectAndBackend: async (projectPath, backendId) => {
      const targetId = backendId ?? active?.backend.profile.id;
      const switchingBackend = Boolean(targetId && targetId !== active?.backend.profile.id);
      await switchWorkspace(projectPath, { skipControllerSync: switchingBackend, preserveCurrentTab: true });
      if (switchingBackend && targetId) {
        await switchBackend(targetId);
      }
      startIfNeeded();
    },
    startProgrammaticSession: async (req) => {
      startIfNeeded();
      ensureUnifiedTabsRestored(active);
      const backendId = active?.backend.profile.id ?? targetBackendId;
      unifiedTabs.openNew(backendId, { projectPath: workspacePath });
      const sessionId = await withSuppressedTabSync(async () =>
        current()?.controller.startProgrammaticSession?.(req),
      );
      if (sessionId) {
        unifiedTabs.bindCurrentSession(backendId, sessionId, req.title, workspacePath);
      }
      pushUnifiedTabs();
      return sessionId;
    },
    switchSessionInActive: async (sessionId) => {
      startIfNeeded();
      await openSessionInActive({ sessionId });
    },
    openNewSessionInActive: async () => {
      startIfNeeded();
      await openNewTabInActive();
    },
    closeSessionTabs: (backendId, sessionId) => closeUnifiedTabsForSession(backendId, sessionId),
    post,
    focusView,
    openPanel: () => platform.openWorkbenchPanel(t('workbench.title')),
    notifyScheduledComplete: (ruleName, runStatus) => {
      if (runStatus === 'succeeded') {
        void notifierFor(active?.backend.profile.id ?? defaultBackendId).notify({
          kind: 'scheduledComplete',
          message: t('notify.scheduledComplete', ruleName),
        });
      }
    },
    onSourceControlChanged: (sc) => {
      if (sc.available && sc.branch && unifiedTabsRestored) {
        if (unifiedTabs.updateWorktreeBranch(workspacePath, sc.branch)) {
          pushUnifiedTabs();
        }
      }
    },
    log,
  });
  checkGitStateNowRef = () => hub?.checkGitStateNow();
  refreshSourceControlRef = () => void hub?.refreshSourceControl();

  const resolveScopedGitLabToken = async (cwd: string, explicitRef?: string): Promise<string | undefined> => {
    const configuredBase = circleModuleRef?.getState().config.gitlabBaseUrl?.trim();
    if (!configuredBase) return undefined;
    let expectedOrigin: string;
    try {
      expectedOrigin = new URL(configuredBase).origin;
    } catch {
      return undefined;
    }

    let targetOrigin: string | undefined;
    const trimmedRef = explicitRef?.trim();
    if (trimmedRef && /^https?:\/\//iu.test(trimmedRef)) {
      try {
        targetOrigin = new URL(trimmedRef).origin;
      } catch {
        return undefined;
      }
    } else {
      const httpProxy = platform.settings.getHttpProxy();
      const forge = await detectRemoteForge(cwd, {
        ...(httpProxy ? { httpProxy } : {}),
      });
      if (forge.remoteUrl && /^https?:\/\//iu.test(forge.remoteUrl)) {
        try {
          targetOrigin = new URL(forge.remoteUrl).origin;
        } catch {
          return undefined;
        }
      } else if (forge.forge === 'gitlab' && forge.host) {
        targetOrigin = `https://${forge.host.toLowerCase()}`;
      }
    }

    if (!targetOrigin || targetOrigin !== expectedOrigin) return undefined;
    const token = await platform.secrets.get('harnessDeck.circle.gitlabToken');
    return token?.trim() || undefined;
  };

  const resolveParentContext = (callerBackendId?: string): AgentOrchestrationParentContext => {
    const targetId = callerBackendId?.trim();
    const candidates = targetId ? allManagedForBackend(targetId) : [];
    const runningMatch = candidates.find((entry) => isBackendRunningTurn(entry));
    const activeTab = unifiedTabs.current;
    const matchingActive =
      active && (!targetId || active.backend.profile.id === targetId) ? active : undefined;
    const target = runningMatch ?? matchingActive ?? candidates[0] ?? active;
    const parentBackendId = target?.backend.profile.id ?? (targetId || targetBackendId || defaultBackendId);
    const snap = target?.backend.controller.peekSnapshot?.();
    const parentSessionId = snap?.session.id || target?.lastObservedSessionId || undefined;
    const parentTabKey =
      activeTab &&
      activeTab.backendId === parentBackendId &&
      (!parentSessionId || activeTab.sessionId === parentSessionId)
        ? activeTab.key
        : undefined;
    const boundCwd = parentSessionId
      ? sessionBoundWorkspace.get(checkpointKey(parentBackendId, parentSessionId))
      : undefined;
    const projectPath =
      boundCwd ??
      target?.workspacePath ??
      activeTab?.worktreePath ??
      activeTab?.projectPath ??
      workspacePath;
    const parentKey = parentSessionId
      ? `${parentBackendId}:${parentSessionId}`
      : parentTabKey
        ? `tab:${parentTabKey}`
        : `draft:${parentBackendId}`;
    return {
      parentKey,
      parentBackendId,
      ...(parentSessionId ? { parentSessionId } : {}),
      ...(parentTabKey ? { parentTabKey } : {}),
      projectPath,
      ...(snap?.permissions.current ? { parentPermission: snap.permissions.current } : {}),
    };
  };

  const sendReportToParent = async (sub: SubSessionView, focusIfNeeded: boolean): Promise<boolean> => {
    const activeSnap = active?.backend.controller.peekSnapshot?.();
    const activeBackendId = active?.backend.profile.id;
    const activeSessionId = activeSnap?.session.id;
    const activeTabKey = unifiedTabs.current?.key;
    const matchesForeground =
      Boolean(active && activeBackendId === sub.parentBackendId) &&
      (sub.parentSessionId
        ? activeSessionId === sub.parentSessionId
        : sub.parentTabKey
          ? activeTabKey === sub.parentTabKey
          : !activeSessionId);

    if (!focusIfNeeded && !matchesForeground) {
      return false;
    }
    if (!matchesForeground && focusIfNeeded) {
      if (sub.parentTabKey && unifiedTabs.items.some((tab) => tab.key === sub.parentTabKey)) {
        await activateUnifiedTab(sub.parentTabKey);
      } else {
        if (active?.backend.profile.id !== sub.parentBackendId) {
          await selectBackendForCurrentTab(sub.parentBackendId, true);
        }
        if (sub.parentSessionId) {
          await openSessionInActive({ sessionId: sub.parentSessionId });
        }
      }
    }
    if (!active || isBackendRunningTurn(active)) {
      if (focusIfNeeded) {
        post({ type: 'toast', payload: { level: 'error', text: t('subsession.reportUnavailable') } });
      }
      return false;
    }
    const body = sub.output?.trim() || sub.error?.trim() || '(no output)';
    const actor = sub.agentName ? `${sub.agentName} / ${sub.backendName}` : sub.backendName;
    const text = `[Sub-session Result · ${actor} · ${sub.title} (${sub.status})]\n\n${body}`;
    await active.backend.controller.handle({
      type: 'sendMessage',
      payload: { text, includeActive: false },
    });
    orchestratorRef?.markReported(sub.id);
    if (focusIfNeeded) {
      post({ type: 'toast', payload: { level: 'info', text: t('subsession.reported', sub.title) } });
    }
    return true;
  };

  const orchestrator = new SubSessionOrchestrator({
    runner: unattendedRunner,
    getProfiles: profiles,
    getBackendAvailability: (backendId) => availability.get(backendId),
    getAgentProfiles: () => hub?.getAgents() ?? [],
    getPreferences: readOrchestrationPreferences,
    isWorkspaceTrusted: () => platform.isWorkspaceTrusted(),
    storagePath: join(storageRoot, 'sub-sessions.json'),
    onChange: (state) => {
      post({ type: 'subSessions', payload: state });
      syncKeepAwakeOwnersRef();
      hub?.schedulePush();
    },
    onChildSessionCreated: (backendId, sessionId) => {
      hub?.registerSubSessionHidden(backendId, sessionId);
    },
    onAutoReport: (sub) => sendReportToParent(sub, false),
    log,
  });
  orchestratorRef = orchestrator;

  const agentsMcpServer = new AgentOrchestrationMcpServer({
    orchestrator,
    getProfiles: profiles,
    getBackendAvailability: (backendId) => availability.get(backendId),
    getBackendVersion: (backendId) => installedVersions.get(backendId),
    getBackendModels: (backendId) => {
      const live = managedBackends.get(backendId)?.backend.controller.modelState();
      if (live && live.options.length > 0) return live;
      return warmCatalogCache.get(backendId)?.models ?? live;
    },
    getAgentProfiles: () => hub?.getAgents() ?? [],
    getPreferences: readOrchestrationPreferences,
    isWorkspaceTrusted: () => platform.isWorkspaceTrusted(),
    resolveParentContext,
    version: platform.extensionVersion,
    log,
  });
  agentsMcpServerRef = agentsMcpServer;

  const ensureAgentsMcpReady = async (): Promise<void> => {
    if (runtimeDisposed || !readOrchestrationPreferences().enabled) return;
    try {
      await agentsMcpServer.ensureStarted();
      if (!agentsMcpBridgePathRef) {
        agentsMcpBridgePathRef = await ensureAgentsMcpBridgeScript(storageRoot);
      }
    } catch (error) {
      log(`启动内置智能体协作 MCP 服务失败：${error instanceof Error ? error.message : String(error)}`);
    }
  };
  ensureAgentsMcpReadyRef = ensureAgentsMcpReady;

  const handleOrchestrationSettingChanged = async (): Promise<void> => {
    if (runtimeDisposed) return;
    if (readOrchestrationPreferences().enabled) {
      await ensureAgentsMcpReady();
    } else {
      await agentsMcpServer.stop();
    }
    reloadActiveIfExtensionsChanged();
  };

  if (readOrchestrationPreferences().enabled) {
    void ensureAgentsMcpReady();
  }

  const remoteAccessModule = createRemoteAccessModule({
    platform,
    clientHub,
    post,
    log,
    updateStatusBar,
    getSnapshot: () =>
      active
        ? withUnifiedTabs(active.backend.controller.peekSnapshot?.() ?? active.backend.controller.snapshot())
        : idleSnapshot(),
    startIfNeeded,
    handleWebviewMessage: (msg, clientId) => handleWebviewMessageRef(msg, clientId),
    ...(runtimeOptions.remotePort !== undefined ? { remotePort: runtimeOptions.remotePort } : {}),
    ...(runtimeOptions.remoteBindHost ? { remoteBindHost: runtimeOptions.remoteBindHost } : {}),
    ...(runtimeOptions.remoteStaticToken ? { remoteStaticToken: runtimeOptions.remoteStaticToken } : {}),
    ...(runtimeOptions.remoteStaticScope ? { remoteStaticScope: runtimeOptions.remoteStaticScope } : {}),
    ...(runtimeOptions.tailscaleExec ? { tailscaleExec: runtimeOptions.tailscaleExec } : {}),
    ...(runtimeOptions.fetchImpl ? { fetchImpl: runtimeOptions.fetchImpl } : {}),
  });
  remoteAccessRef = remoteAccessModule;
  const { remoteBridge } = remoteAccessModule;
  remoteBridge.setWebhookHandler(async (params) => {
    if (!hub) {
      return { ok: false, triggered: false, statusCode: 404, reason: 'Workbench hub is not ready' };
    }
    return hub.dispatchWebhook(params);
  });
  remoteAccessModule.restoreOnBoot();

  const circleModule = createCircleModule({
    platform,
    storageRoot,
    pluginRegistry,
    post,
    log,
    getWorkspacePath: () => workspacePath,
    getProfiles: profiles,
    getActiveBackendId: () => active?.backend.profile.id ?? targetBackendId,
    getInstalledSkills: () => extensionsModule.getInstalledSkills(),
    getMcpServers: () => extensionsModule.readMcpServers(),
    getUnattendedRunner: () => unattendedRunner,
    onPluginStateChanged: () => {
      pushExtensions();
      reloadActiveIfExtensionsChangedRef();
    },
    onTakeoverToChat: (promptText) => {
      post({ type: 'switchWorkbenchModule', payload: { module: 'sessions' } });
      post({ type: 'restoreDraft', payload: { text: promptText } });
      post({ type: 'focusComposer', payload: {} });
    },
    isDisposed: () => runtimeDisposed,
  });
  circleModuleRef = circleModule;
  circleModule.restoreOnBoot();

  updateStatusBar();

  disposers.push(
    platform.onDidGrantWorkspaceTrust(() => {
      if (isAnyClientVisible()) startIfNeeded();
    }),
    ...(platform.onDidChangeWindowFocus
      ? [
          platform.onDidChangeWindowFocus((focused) => {
            if (focused) hub?.checkGitStateNow();
          }),
        ]
      : []),
    ...(platform.onDidChangeWorkspaceFolders
      ? [
          platform.onDidChangeWorkspaceFolders(() => {
            const nextFolders = ideFolderPaths();
            for (const folderPath of nextFolders) {
              void saveRecentProjectPath(folderPath);
            }
            const primary = nextFolders[0];
            const currentNorm = normalizeProjectPath(workspacePath) || workspacePath;
            if (primary && !nextFolders.includes(currentNorm)) {
              void switchWorkspace(primary);
            } else {
              pushProjects();
              void hub?.refreshSourceControl();
            }
          }),
        ]
      : []),
    registerHostSettingsWatcher({
      platform,
      post,
      log,
      applyLocale,
      getProfiles: profiles,
      fallbackBackendId,
      resolveBackendId,
      getDefaultBackendId: () => defaultBackendId,
      setDefaultBackendId: (id) => {
        defaultBackendId = id;
      },
      setTargetBackendId: (id) => {
        targetBackendId = id;
      },
      persistBackendKeys,
      persistDefaultBackend,
      getActive: () => active,
      setActive: (entry) => {
        active = entry as ManagedBackend | undefined;
      },
      getCurrentBackend: current,
      managedBackends,
      worktreeBackends,
      getAllLiveManagedBackends: allLiveManagedBackends,
      isBackendRunningTurn: (entry) => isBackendRunningTurn(entry as ManagedBackend),
      isUnifiedTabsRestored: () => unifiedTabsRestored,
      unifiedTabs,
      isAnyClientVisible,
      enqueueBackendTransition,
      stopAndDeleteManagedBackend,
      activateBackend,
      selectBackendForCurrentTab,
      checkAvailability,
      clearManagedOverride,
      isQuotaFetchEnabled,
      readPreferences,
      readAppearance,
      filterSessionsForBackend,
      pushBackends,
      pushUnifiedTabs,
      pushProjects,
      pushExtensions,
      reloadActiveIfExtensionsChanged,
      onOrchestrationChanged: () => void handleOrchestrationSettingChanged(),
      onKeepAwakeChanged: () => {
        keepAwake.setEnabled(readKeepAwakeWhileRunning());
        syncKeepAwakeOwners();
      },
      updateStatusBar,
      syncManagedBackendsForChannelChange,
      getHub: () => hub,
      accountsProviders,
    }),
  );

  const commandReceipts = new CommandReceipts();

  const cloudProxyModule = createCloudProxyModule({
    platform,
    clientHub,
    post,
    log,
    getClientId: () => clientRequestContext.getStore()?.clientId,
    getLocalSnapshot: () =>
      active
        ? withUnifiedTabs(active.backend.controller.peekSnapshot?.() ?? active.backend.controller.snapshot())
        : idleSnapshot(),
    getProjectsState: projectsState,
    pushProjects,
    getRemoteState: currentRemoteState,
    getRemoteStoragesState: () => remoteStorageModule.buildState(),
    checkGitStateNow: () => hub?.checkGitStateNow(),
    ...(runtimeOptions.fetchImpl ? { fetchImpl: runtimeOptions.fetchImpl } : {}),
  });
  cloudProxyRef = cloudProxyModule;
  void cloudProxyModule.store.hydrateCredentialPresence().then(() => {
    if (cloudProxyModule.store.list().length > 0) {
      pushProjects();
    }
  });

  const handleFetchQuota = createQuotaHandler({
    platform,
    storageRoot,
    post,
    log,
    isQuotaFetchEnabled,
    getActiveProfile: () => active?.backend.profile,
    getTargetBackendId: () => targetBackendId,
    getProfiles: profiles,
    effectiveProviderFor,
    waitForSwitching: () => switching,
    activeOfficialAccountIdForSession,
    readBackendChannels,
    readProviders,
    readAccounts,
    processEnv,
    getLastActiveAntigravityAccountId: accountsProviders.getLastActiveAntigravityAccountId,
    getLastActiveCodebuddyAccountId: accountsProviders.getLastActiveCodebuddyAccountId,
    getActiveCodebuddyLoginAccountId: () => accountsProviders.accountAuthFlow.activeCodebuddyLoginAccountId,
    getAccountRevision,
    isAccountActiveOrKnown,
    resolveAntigravityCliCommand,
    accountInspections,
    lastQuotaFailureLog,
    pushAccounts,
    getAccountAutomation: accountsProviders.getAccountAutomation,
    evaluateAutoSwitch: evaluateAutoSwitch,
    ...(runtimeOptions.runAntigravityUsageCli ? { runAntigravityUsageCli: runtimeOptions.runAntigravityUsageCli } : {}),
  });

  const handleProvidersMessage = createProvidersMessageHandler({
    platform,
    post,
    log,
    readProviders,
    readRoutingGroups,
    saveRoutingGroups,
    readSceneProfiles,
    saveSceneProfiles,
    readBackendChannels,
    readProtocolGatewayEnabled,
    apiKeyCache,
    providerHasKey,
    providerPoolHasKey,
    providerPoolKeyCache,
    scopedProviderModels,
    sessionChannels,
    providerProxy,
    writeSetting,
    getHub: () => hub,
    hasAnyProviderUsingBackend: accountsProviders.hasAnyProviderUsingBackend,
    clearGatewayLogTimer,
    pushProviders,
    pushAccounts,
    syncManagedBackendsForChannelChange,
  });

  let executeCommandRef: (cmd: HostCommandId) => Promise<void> = async () => undefined;

  const accountsHandlersDeps: AccountsHandlersDeps = {
    platform,
    storageRoot,
    post,
    log,
    processEnv,
    writeSetting,
    getProfiles: profiles,
    getActive: () => active,
    getManagedBackend: (backendId) => managedBackends.get(backendId),
    getAllManagedForBackend: allManagedForBackend,
    isBackendRunningTurn: (entry) => isBackendRunningTurn(entry as ManagedBackend),
    isPerSessionProcessBackend,
    readAccounts,
    readProviders,
    readBackendChannels,
    readProtocolGatewayEnabled,
    readSceneProfiles,
    saveSceneProfiles,
    getPrivacyMaskingEnabled: () => gatewayGovernanceModule.getPrivacyMaskingConfig().enabled,
    setPrivacyMaskingEnabled: (enabled) => gatewayGovernanceModule.setPrivacyMaskingEnabled(enabled),
    readSystemAccountLabels,
    saveSystemAccountLabel,
    readHiddenSystemAccounts: accountsProviders.readHiddenSystemAccounts,
    setSystemAccountHidden: accountsProviders.setSystemAccountHidden,
    nextAutoAccountLabel,
    currentSlotOwner,
    activeSessionRefFor,
    channelSignatureFor,
    boundProviderSignatureFor,
    captureChannelRollback: (backendId, ref, prevSig) => {
      const rb = captureChannelRollback(backendId, ref, prevSig);
      return (entry) => rb(entry as ManagedBackend);
    },
    accountInspections,
    refreshingAccountIds,
    sessionChannels,
    accountAuthFlow,
    unifiedTabs,
    getAccountAutomation: accountsProviders.getAccountAutomation,
    persistAccountAutomation,
    syncAccountAutoRefreshTimer,
    syncCodebuddyCheckinTimer: accountsProviders.syncCodebuddyCheckinTimer,
    runAccountCheckin: accountsProviders.runAccountCheckin,
    clearAccountCheckinRecord: accountsProviders.clearAccountCheckinRecord,
    bumpAccountRevision,
    inspectOneAccount,
    refreshAccountInspections,
    evaluateAutoSwitch,
    pushAccounts,
    pushProviders,
    pushBackends,
    syncManagedBackendsForChannelChange,
    enqueueBackendTransition,
    stopAndDeleteManagedBackend,
    activateBackend,
    getLastActiveAntigravityAccountId: accountsProviders.getLastActiveAntigravityAccountId,
    setLastActiveAntigravityAccountId: accountsProviders.setLastActiveAntigravityAccountId,
    setLastActiveCodebuddyAccountId: accountsProviders.setLastActiveCodebuddyAccountId,
    channelFor,
    isManagedSessionRunning: (backendId, sessionId) => {
      if (!sessionId) return false;
      return allManagedForBackend(backendId).some(
        (entry) =>
          entry.backend.controller.isSessionRunning?.(sessionId) === true ||
          (entry.backend.controller.peekSnapshot?.().session.id === sessionId &&
            entry.backend.controller.peekSnapshot?.().session.running === true),
      );
    },
    pinManagedEntryChannel: (backendId, channel) => {
      const entry = managedBackends.get(backendId);
      if (!entry) return;
      const pinned = entry.pinnedChannel ?? channel;
      const sig = channelSignatureFor(backendId, pinned);
      entry.pinnedChannel = pinned;
      entry.boundProviderSignature = sig;
      const promoKey = scopedChannelPoolKey(backendId, entry.workspacePath, sig);
      if (!worktreeBackends.has(promoKey)) {
        managedBackends.delete(backendId);
        entry.poolKey = promoKey;
        worktreeBackends.set(promoKey, entry);
      }
    },
    switchSessionToChannel: async (backendId, targetChannel, opts) => {
      await enqueueBackendTransition(async () => {
        const switched = await reloadSingleProcessBackendForChannel(backendId, targetChannel, opts);
        if (!switched) {
          const existing = managedBackends.get(backendId);
          if (!existing || active?.backend.profile.id !== backendId) {
            await activateBackend(backendId, false, opts);
          } else {
            // 同一热进程复用到当前会话/草稿标签时仍需推送最新 session.channel，避免前端滞留在旧账号视图
            if (isAnyClientVisible()) {
              const snap = withUnifiedTabs(
                active.backend.controller.peekSnapshot?.() ?? active.backend.controller.snapshot(),
              );
              const bid = active.backend.profile.id;
              post({
                type: 'session',
                backendId: bid,
                sessionKey: snap.session.id ?? '',
                payload: snap.session,
              });
            }
            pushUnifiedTabs(true);
          }
        }
      });
    },
    withUnifiedTabs,
    executeCommand: (cmd) => executeCommandRef(cmd),
  };
  switchOfficialAccountRef = (backendId, accountId) =>
    runSetBackendChannel(accountsHandlersDeps, { backendId, mode: 'official', accountId });
  const handleAccountsMessage = createAccountsMessageHandler(accountsHandlersDeps);

  const handleProjectsTurnsMessage = createProjectsTurnsMessageHandler({
    platform,
    post,
    log,
    recentProjectsKey: RECENT_PROJECTS_KEY,
    folderKey: FOLDER_KEY,
    mobileAwareWorkbench,
    unifiedTabs,
    splitTabKeys,
    getClientSurface: () => clientRequestContext.getStore()?.surface,
    getWorkspacePath: () => workspacePath,
    setWorkspacePath: (next) => {
      workspacePath = next;
    },
    getWorkspaceFolders: folders,
    getProfiles: profiles,
    getActive: () => active,
    setActive: (entry) => {
      active = entry as ManagedBackend | undefined;
    },
    getTargetBackendId: () => targetBackendId,
    setTargetBackendId: (id) => {
      targetBackendId = id;
    },
    worktreeBackends,
    worktreePoolKey,
    createPooledEntry,
    findManagedForTab,
    isBackendRunningTurn: (entry) => isBackendRunningTurn(entry as ManagedBackend),
    readRecentProjects,
    saveRecentProjectPath,
    writeSetting,
    getHub: () => hub,
    pushProjects,
    pushUnifiedTabs,
    buildUnifiedTabsState,
    emitPaneUpdateForTab,
    prunePaneUpdateCache,
    switchWorkspace,
    switchBackend,
    openNewTabInActive,
    startIfNeeded,
    ensureUnifiedTabsRestored: (entry) => ensureUnifiedTabsRestored(entry as ManagedBackend | undefined),
    withSuppressedTabSync,
    enqueueBackendTransition,
    stopAndDeleteWorktreeBackendsForPath,
    activateBackend,
    updateStatusBar,
    isAnyClientVisible,
    withUnifiedTabs,
    setLastPostedTabsJson: (json) => {
      lastPostedTabsJson = json;
    },
  });

  const handleWebviewMessage = (message: WebviewToHost, clientId = 'ide'): void => {
    const client = clientHub.getClient(clientId);
    const surface: ClientSurface = client?.surface ?? 'ide';
    clientRequestContext.run(
      {
        clientId,
        surface,
        ...(client?.scope ? { scope: client.scope } : {}),
        ...(message.type === 'ready' ? { unicastSnapshot: true } : {}),
      },
      () => dispatchWebviewMessage(message),
    );
  };
  handleWebviewMessageRef = handleWebviewMessage;
  onDirtyClientVisibleRef = (clientId) => {
    handleWebviewMessage({ type: 'ready', payload: {} }, clientId);
  };

  const dispatchWebviewMessage = (message: WebviewToHost): void => {
    const commandId = 'commandId' in message ? message.commandId : undefined;
    if (commandId && !commandReceipts.accept(`${message.type}:${commandId}`)) return;

    // ---- 领域模块消息分发 ----
    if (cloudProxyModule.handleManagementMessage(message)) return;
    if (remoteStorageModule.handleMessage(message)) return;
    if (cloudProxyModule.handleProxyRouting(message)) return;
    if (backendEnvModule.handleMessage(message)) return;
    if (WORKBENCH_MESSAGE_TYPES.has(message.type)) {
      void hub?.handleMessage(message);
      return;
    }
    if (message.type === 'selectBackend') {
      void selectBackendForCurrentTab(message.payload.id, true);
      return;
    }
    if (message.type === 'newSession') {
      void openNewTabInActive();
      return;
    }
    if (message.type === 'switchSession') {
      void openSessionInActive(message.payload);
      return;
    }
    if (message.type === 'activateTab') {
      void activateUnifiedTab(message.payload.key);
      return;
    }
    if (message.type === 'closeTab') {
      void closeUnifiedTab(message.payload.key);
      return;
    }
    if (message.type === 'moveTab') {
      moveUnifiedTab(message.payload.key, message.payload.toIndex);
      return;
    }
    if (message.type === 'closeTabs') {
      void closeUnifiedTabs(message.payload.key, message.payload.scope);
      return;
    }
    if (handleProvidersMessage(message)) return;
    if (gatewayGovernanceModule.handleMessage(message)) return;
    if (message.type === 'fetchQuota') {
      handleFetchQuota(message);
      return;
    }
    if (handleAccountsMessage(message)) return;
    if (message.type === 'testNotification') {
      void notifierFor(active?.backend.profile.id ?? defaultBackendId).sendTest(
        t('notify.test'),
        active?.lastObservedSessionId,
      );
      return;
    }
    if (extensionsModule.handleMessage(message)) return;
    if (circleModule.handleMessage(message)) return;
    if (handleProjectsTurnsMessage(message)) return;
    if (message.type === 'setAppearance') {
      void applyAppearancePatch(message.payload).catch((error: unknown) => {
        post({
          type: 'toast',
          payload: { level: 'error', text: t('appearance.failed', error instanceof Error ? error.message : String(error)) },
        });
        post({ type: 'appearance', payload: readAppearance() });
      });
      return;
    }
    if (message.type === 'setPreferences') {
      void applyPreferencesPatch(message.payload).catch((error: unknown) => {
        post({
          type: 'toast',
          payload: {
            level: 'error',
            text: t('preferences.failed', error instanceof Error ? error.message : String(error)),
          },
        });
        post({ type: 'preferences', payload: readPreferences() });
      });
      return;
    }
    if (message.type === 'openSettings') {
      platform.openHostSettings();
      return;
    }
    if (message.type === 'openExternal') {
      openExternalVoid(message.payload.url);
      return;
    }
    if (message.type === 'copyToClipboard') {
      void platform.writeClipboard(message.payload.text).catch(() => undefined);
      return;
    }
    if (message.type === 'showLogs') {
      platform.showLogs();
      return;
    }
    if (message.type === 'selectFolder') {
      void selectFolderCommand();
      return;
    }
    if (workspaceFilesModule.handleMessage(message)) return;
    if (terminalBrowserModule.handleMessage(message)) return;
    if (memoryModule.handleMessage(message)) return;
    if (remoteAccessModule.handleMessage(message)) return;
    if (message.type === 'getCliStatus') {
      void refreshCliStatus()
        .then((status) => {
          post({ type: 'cliStatus', payload: status });
        })
        .catch((error: unknown) => {
          log(`查询 CLI 状态失败：${error instanceof Error ? error.message : String(error)}`);
        });
      return;
    }
    if (message.type === 'installHaloCli') {
      void installHaloCli(cliInstallerOptions())
        .then((status) => {
          cachedCliStatus = status;
          post({ type: 'cliStatus', payload: status });
          if (status.error) {
            post({ type: 'toast', payload: { level: 'error', text: t('cli.installFailed', status.error) } });
          } else {
            post({ type: 'toast', payload: { level: 'info', text: t('cli.installed', status.installPath ?? '') } });
          }
        })
        .catch((error: unknown) => {
          post({
            type: 'toast',
            payload: { level: 'error', text: t('cli.installFailed', error instanceof Error ? error.message : String(error)) },
          });
        });
      return;
    }
    if (message.type === 'uninstallHaloCli') {
      void uninstallHaloCli(cliInstallerOptions())
        .then((status) => {
          cachedCliStatus = status;
          post({ type: 'cliStatus', payload: status });
          if (status.error) {
            post({ type: 'toast', payload: { level: 'error', text: t('cli.installFailed', status.error) } });
          } else {
            post({ type: 'toast', payload: { level: 'info', text: t('cli.uninstalled') } });
          }
        })
        .catch((error: unknown) => {
          post({
            type: 'toast',
            payload: { level: 'error', text: t('cli.installFailed', error instanceof Error ? error.message : String(error)) },
          });
        });
      return;
    }
    if (message.type === 'startSubSession') {
      const p = message.payload;
      const baseCtx = resolveParentContext();
      const parentBackendId = baseCtx.parentBackendId;
      const parentSessionId = p.parentSessionId ?? baseCtx.parentSessionId;
      const parentTabKey = p.parentTabKey ?? baseCtx.parentTabKey;
      const parentKey = parentSessionId
        ? `${parentBackendId}:${parentSessionId}`
        : parentTabKey
          ? `tab:${parentTabKey}`
          : baseCtx.parentKey;
      void orchestrator
        .start({
          parentKey,
          parentBackendId,
          ...(parentSessionId ? { parentSessionId } : {}),
          ...(parentTabKey ? { parentTabKey } : {}),
          ...(baseCtx.parentPermission ? { parentPermission: baseCtx.parentPermission } : {}),
          projectPath: baseCtx.projectPath,
          ...(p.backendId ? { backendId: p.backendId } : {}),
          ...(p.agentId ? { agentId: p.agentId } : {}),
          ...(p.model ? { model: p.model } : {}),
          ...(p.reasoningEffort ? { reasoningEffort: p.reasoningEffort } : {}),
          ...(p.title ? { title: p.title } : {}),
          prompt: p.prompt,
          ...(p.permission ? { permission: p.permission } : {}),
          ...(p.after ? { after: p.after } : {}),
          ...(p.retryOf ? { retryOf: p.retryOf } : {}),
          origin: 'user-composer',
          ...(p.autoReport !== undefined ? { autoReport: p.autoReport } : {}),
        })
        .catch((error: unknown) => {
          post({
            type: 'toast',
            payload: {
              level: 'error',
              text: t('subsession.startFailed', error instanceof Error ? error.message : String(error)),
            },
          });
        });
      return;
    }
    if (message.type === 'startSubSessionWorkflow') {
      const p = message.payload;
      const baseCtx = resolveParentContext();
      const parentBackendId = baseCtx.parentBackendId;
      const parentSessionId = p.parentSessionId ?? baseCtx.parentSessionId;
      const parentTabKey = p.parentTabKey ?? baseCtx.parentTabKey;
      const parentKey = parentSessionId
        ? `${parentBackendId}:${parentSessionId}`
        : parentTabKey
          ? `tab:${parentTabKey}`
          : baseCtx.parentKey;
      void orchestrator
        .startWorkflow({
          parentKey,
          parentBackendId,
          ...(parentSessionId ? { parentSessionId } : {}),
          ...(parentTabKey ? { parentTabKey } : {}),
          ...(baseCtx.parentPermission ? { parentPermission: baseCtx.parentPermission } : {}),
          projectPath: baseCtx.projectPath,
          goal: p.goal,
          steps: p.steps,
          origin: 'user-composer',
        })
        .catch((error: unknown) => {
          post({
            type: 'toast',
            payload: {
              level: 'error',
              text: t('subsession.startFailed', error instanceof Error ? error.message : String(error)),
            },
          });
        });
      return;
    }
    if (message.type === 'stopSubSession') {
      orchestrator.stop(message.payload.id, message.payload.cascade !== false);
      return;
    }
    if (message.type === 'stopAllSubSessions') {
      orchestrator.stopAll(message.payload.parentKey);
      return;
    }
    if (message.type === 'retrySubSession') {
      void orchestrator.retry(message.payload.id).catch((error: unknown) => {
        post({
          type: 'toast',
          payload: {
            level: 'error',
            text: t('subsession.startFailed', error instanceof Error ? error.message : String(error)),
          },
        });
      });
      return;
    }
    if (message.type === 'reportSubSessionToParent') {
      const sub = orchestrator.get(message.payload.id);
      if (!sub) return;
      void sendReportToParent(sub, true).catch(() => {
        post({ type: 'toast', payload: { level: 'error', text: t('subsession.reportUnavailable') } });
      });
      return;
    }
    if (message.type === 'dismissSubSession') {
      orchestrator.dismiss(message.payload.id);
      return;
    }
    if (message.type === 'clearCompletedSubSessions') {
      orchestrator.clearCompleted(message.payload.parentKey);
      return;
    }
    if (message.type === 'prepareOrchestrationBriefing') {
      const p = message.payload;
      const baseCtx = resolveParentContext();
      const parentBackendId = baseCtx.parentBackendId;
      const parentSessionId = p.parentSessionId ?? baseCtx.parentSessionId;
      const parentTabKey = p.parentTabKey ?? baseCtx.parentTabKey;
      const parentKey = parentSessionId
        ? `${parentBackendId}:${parentSessionId}`
        : parentTabKey
          ? `tab:${parentTabKey}`
          : baseCtx.parentKey;
      const defaultOrders = readOrchestrationPreferences().defaultStandingOrders;
      const plan = planBriefing({
        goal: p.goal,
        steps: [...p.steps],
        ...(p.formation ? { formation: p.formation } : {}),
        ...(p.standingOrders ? { standingOrders: p.standingOrders } : defaultOrders ? { standingOrders: defaultOrders } : {}),
      });
      const stored: StoredPendingBriefing = {
        id: `briefing-${randomUUID().slice(0, 8)}`,
        goal: plan.goal,
        ...(plan.formation ? { formation: plan.formation } : {}),
        standingOrders: plan.standingOrders,
        steps: plan.resolvedSteps,
        rounds: plan.rounds,
        conflicts: plan.conflicts,
        unresolvedConflicts: plan.unresolvedConflicts,
        cycleDetected: plan.cycleDetected,
        ...(plan.cycleStepIds.length > 0 ? { cycleStepIds: plan.cycleStepIds } : {}),
        estimatedMinutes: plan.estimate.estimatedMinutes,
        estimatedMinutesRange: plan.estimate.estimatedMinutesRange,
        estimatedCostRangeUsd: plan.estimate.estimatedCostRangeUsd,
        warnings: plan.estimate.warnings,
        ...(parentSessionId ? { parentSessionId } : {}),
        ...(parentTabKey ? { parentTabKey } : {}),
        createdAt: Date.now(),
        ...(plan.error ? { error: plan.error } : {}),
        projectPath: baseCtx.projectPath,
        parentKey,
        parentBackendId,
        ...(baseCtx.parentPermission ? { parentPermission: baseCtx.parentPermission } : {}),
      };
      pendingBriefing = stored;
      post({ type: 'orchestrationBriefing', payload: toBriefingView(stored) });
      return;
    }
    if (message.type === 'confirmOrchestrationBriefing') {
      const p = message.payload;
      if (!pendingBriefing || pendingBriefing.id !== p.briefingId) {
        post({ type: 'toast', payload: { level: 'error', text: t('briefing.missing') } });
        return;
      }
      const target = pendingBriefing;
      const resolvedSteps = applyBriefingResolutions(target.steps, p.resolutions ?? []);
      const roundsResult = computeExecutionRounds(resolvedSteps);
      if (roundsResult.cycleDetected) {
        const detail =
          roundsResult.cycleStepIds.length > 0
            ? `Circular dependency detected in orchestration steps: ${roundsResult.cycleStepIds.join(' -> ')}`
            : (roundsResult.error ?? 'Circular dependency detected in orchestration steps.');
        post({
          type: 'toast',
          payload: {
            level: 'error',
            text: t('subsession.startFailed', detail),
          },
        });
        return;
      }
      const orders = p.standingOrders ?? target.standingOrders;
      const ordersPrompt = formatStandingOrdersPrompt(orders);
      const executeMode = p.executeMode ?? 'direct';
      pendingBriefing = undefined;
      post({ type: 'orchestrationBriefing', payload: undefined });
      if (executeMode === 'guided') {
        const summaryLines = [
          `# Orchestration Plan`,
          '',
          `Goal: ${target.goal}`,
          ...(target.formation ? [`Formation: ${target.formation}`] : []),
          '',
          ordersPrompt,
          '',
          'Steps:',
          ...resolvedSteps.map((s) => `- **${s.label}** (\`${s.backendId}\`${s.after?.length ? `, after: ${s.after.join(', ')}` : ''})`),
        ];
        post({ type: 'restoreDraft', payload: { text: summaryLines.join('\n') } });
        post({ type: 'focusComposer', payload: {} });
        post({ type: 'toast', payload: { level: 'info', text: t('briefing.guidedDrafted') } });
        return;
      }
      void orchestrator
        .startWorkflow({
          parentKey: target.parentKey,
          parentBackendId: target.parentBackendId,
          ...(target.parentSessionId ? { parentSessionId: target.parentSessionId } : {}),
          ...(target.parentTabKey ? { parentTabKey: target.parentTabKey } : {}),
          ...(target.parentPermission ? { parentPermission: target.parentPermission } : {}),
          projectPath: target.projectPath,
          goal: `${target.goal}\n\n${ordersPrompt}`,
          steps: resolvedSteps,
          standingOrders: orders,
          origin: 'user-composer',
        })
        .then(() => {
          post({ type: 'toast', payload: { level: 'info', text: t('briefing.confirmed') } });
        })
        .catch((error: unknown) => {
          post({
            type: 'toast',
            payload: {
              level: 'error',
              text: t('subsession.startFailed', error instanceof Error ? error.message : String(error)),
            },
          });
        });
      return;
    }
    if (message.type === 'dismissOrchestrationBriefing') {
      if (!message.payload.briefingId || pendingBriefing?.id === message.payload.briefingId) {
        pendingBriefing = undefined;
        post({ type: 'orchestrationBriefing', payload: undefined });
      }
      return;
    }
    if (message.type === 'ready') {
      const reqCtx = clientRequestContext.getStore();
      const isIdeClient = (reqCtx?.surface ?? 'ide') === 'ide';
      const unicast = Boolean(reqCtx?.unicastSnapshot);
      const targetClientId = unicast ? reqCtx?.clientId : undefined;
      if (!backendEnvModule.isCacheComplete()) {
        // 退出请求级 AsyncLocalStorage，避免后台探测/进程继承 unicastSnapshot 上下文
        clientRequestContext.exit(() => {
          void checkAvailability();
        });
      }
      clientRequestContext.exit(() => {
        startIfNeeded();
        if (hub) {
          if (!hub.state().sourceControl) {
            void hub.refreshSourceControl();
          } else {
            hub.checkGitStateNow();
          }
        }
      });
      if (!active) {
        post({ type: 'snapshot', payload: idleSnapshot() });
        emitReadySplitPanes(targetClientId);
        if (isIdeClient && pendingModule) {
          post({ type: 'switchWorkbenchModule', payload: { module: pendingModule } });
          pendingModule = undefined;
        }
        return;
      }
      // 单播快照 resync 走只读 peekSnapshot()，避免调用 controller.snapshot() -> ViewPublisher.reset() 吞掉其他可见客户端尚未刷新的增量
      if (unicast && active.backend.controller.peekSnapshot) {
        const peek = active.backend.controller.peekSnapshot();
        const withWb: HostSnapshot = peek.workbench === undefined ? { ...peek, workbench: readWorkbenchStateSafe() } : peek;
        const patched = applyWarmCatalogAndColdOverlay(withUnifiedTabs(withWb), active.backend.profile.id, active);
        post({ type: 'snapshot', payload: patched });
        emitReadySplitPanes(targetClientId);
        if (isIdeClient && pendingModule) {
          post({ type: 'switchWorkbenchModule', payload: { module: pendingModule } });
          pendingModule = undefined;
        }
        return;
      }
      void active.backend.controller.handle(message).then(() => {
        emitReadySplitPanes(targetClientId);
        if (isIdeClient && pendingModule) {
          post({ type: 'switchWorkbenchModule', payload: { module: pendingModule } });
          pendingModule = undefined;
        }
      });
      return;
    }
    if (message.type === 'sendMessage') {
      const expandedText = expandPluginSlashCommand(message.payload.text);
      const baseMessage: Extract<WebviewToHost, { type: 'sendMessage' }> =
        expandedText !== message.payload.text
          ? { ...message, payload: { ...message.payload, text: expandedText } }
          : message;
      const currentEntry = active;
      if (!currentEntry) {
        const queued: QueuedColdSend = {
          id: `cold-send-${++coldSendSeq}`,
          message: baseMessage,
          createdAt: Date.now(),
          sessionKey: '',
          ...(unifiedTabs.current?.key ? { tabKey: unifiedTabs.current.key } : {}),
        };
        preActiveColdSends.push(queued);
        if (isAnyClientVisible()) {
          post({ type: 'snapshot', payload: idleSnapshot() });
        }
        return;
      }
      const status = currentEntry.backend.currentStatus();
      if (isBlockingRuntimeStatus(status)) {
        if (baseMessage.payload.text.trim()) {
          const curTabKey = unifiedTabs.current?.key;
          post({
            type: 'restoreDraft',
            payload: { text: message.payload.text, ...(curTabKey ? { tabKey: curTabKey } : {}) },
          });
        }
        void currentEntry.backend.controller.handle(baseMessage);
        return;
      }
      if (!isEntryConnected(currentEntry)) {
        startIfNeeded();
        const curSnap = currentEntry.backend.controller.peekSnapshot?.();
        const queued: QueuedColdSend = {
          id: `cold-send-${++coldSendSeq}`,
          message: baseMessage,
          createdAt: Date.now(),
          sessionKey: curSnap?.session.id ?? '',
          ...(unifiedTabs.current?.key ? { tabKey: unifiedTabs.current.key } : {}),
        };
        currentEntry.pendingColdSends = [...(currentEntry.pendingColdSends ?? []), queued];
        if (isAnyClientVisible()) {
          const snap = applyWarmCatalogAndColdOverlay(
            withUnifiedTabs(currentEntry.backend.controller.snapshot()),
            currentEntry.backend.profile.id,
            currentEntry,
          );
          lastPostedTabsJson = JSON.stringify(snap.tabs);
          post({ type: 'snapshot', payload: snap });
        }
        return;
      }
      void currentEntry.backend.controller.handle(withAutoMemory(baseMessage));
      return;
    }
    if (message.type === 'selectModel') {
      const currentEntry = active;
      if (!currentEntry) {
        preActiveModelSelection = message.payload;
        if (isAnyClientVisible()) {
          const cached = warmCatalogCache.get(targetBackendId)?.models;
          if (cached && cached.options.length > 0) {
            post({ type: 'models', backendId: targetBackendId, payload: { ...cached, current: message.payload } });
          }
        }
        return;
      }
      if (!isEntryConnected(currentEntry)) {
        currentEntry.pendingModelSelection = message.payload;
        const cached = warmCatalogCache.get(currentEntry.backend.profile.id)?.models;
        if (cached && cached.options.length > 0) {
          post({
            type: 'models',
            backendId: currentEntry.backend.profile.id,
            payload: { ...cached, current: message.payload },
          });
        }
        return;
      }
      void currentEntry.backend.controller.handle(message);
      return;
    }
    if (message.type === 'selectPermission') {
      const currentEntry = active;
      if (!currentEntry) {
        preActivePermissionSelection = message.payload;
        if (isAnyClientVisible()) {
          const cached = warmCatalogCache.get(targetBackendId)?.permissions;
          if (cached && cached.options.length > 0) {
            post({
              type: 'permissions',
              backendId: targetBackendId,
              payload: { ...cached, current: message.payload.preset },
            });
          }
        }
        return;
      }
      if (!isEntryConnected(currentEntry)) {
        currentEntry.pendingPermissionSelection = message.payload;
        const cached = warmCatalogCache.get(currentEntry.backend.profile.id)?.permissions;
        if (cached && cached.options.length > 0) {
          post({
            type: 'permissions',
            backendId: currentEntry.backend.profile.id,
            payload: { ...cached, current: message.payload.preset },
          });
        }
        return;
      }
      void currentEntry.backend.controller.handle(message);
      return;
    }
    if (message.type === 'interrupt') {
      const currentEntry = active;
      if (currentEntry && !isEntryConnected(currentEntry) && currentEntry.pendingColdSends?.length) {
        abortColdSends(currentEntry);
        return;
      }
    }
    if (
      (message.type === 'respondApproval' ||
        message.type === 'answerQuestion' ||
        message.type === 'previewApproval' ||
        message.type === 'interrupt') &&
      message.payload.backendId
    ) {
      const interactionId = 'id' in message.payload ? message.payload.id : undefined;
      const sessionId = message.type === 'interrupt' ? message.payload.sessionId : undefined;
      const target = findManagedForInteraction(message.payload.backendId, interactionId, sessionId);
      if (target) {
        void target.backend.controller.handle(message);
        return;
      }
    }
    void active?.backend.controller.handle(message);
  };

  const executeCommand = createHostCommandExecutor({
    platform,
    post,
    setPendingModule: (mod) => {
      pendingModule = mod;
    },
    startIfNeeded,
    focusModule,
    openNewTabInActive,
    getCurrentBackend: current,
    getActiveBackendId: () => active?.backend.profile.id,
    getDefaultBackendId: () => defaultBackendId,
    getProfiles: profiles,
    selectBackendForCurrentTab,
    getAccountsState: accountsState,
    channelFor,
    readProtocolGatewayEnabled,
    readProviders,
    dispatchWebviewMessage,
    selectFolderCommand,
    getRemoteBridge: () => remoteBridge,
  });
  executeCommandRef = executeCommand;

  const shouldStartControlPlane =
    runtimeOptions.disableControlPlane !== true &&
    (!process.env.VITEST || Boolean(runtimeOptions.controlPlaneDiscoveryFile));
  if (shouldStartControlPlane) {
    controlPlaneServer = new ControlPlaneServer(
      {
        getStatus: () => {
          const remoteState = currentRemoteState();
          const remoteUrl =
            remoteState?.tunnelUrl ??
            remoteState?.relay?.publicUrl ??
            remoteState?.quickTunnel?.url ??
            (remoteState?.running && remoteState.port ? `http://127.0.0.1:${remoteState.port}` : undefined);
          return {
            status: runtimeDisposed ? 'disposed' : 'running',
            hostKind: platform.hostKind,
            activeBackendId: active?.backend.profile.id ?? targetBackendId,
            workspacePath,
            tabs: buildUnifiedTabsState(),
            ports: terminalBrowserModule.getPortsState(),
            ...(remoteUrl ? { remoteUrl } : {}),
          };
        },
        listWorktrees: async () => {
          const entries = await listGitWorktrees(workspacePath);
          return {
            items: entries.map((entry) => ({
              ...entry,
              ...(getWorktreePortOffset(platform.globalState, entry.path) !== undefined
                ? { portOffset: getWorktreePortOffset(platform.globalState, entry.path) }
                : {}),
            })),
          };
        },
        createWorktree: async (input) => {
          const repoPath = normalizeProjectPath(input.path ?? workspacePath) || workspacePath;
          const httpProxy = platform.settings.getHttpProxy();
          let branch = input.branch;
          let issueOrPrPrompt: string | undefined;
          let issueOrPrTitle: string | undefined;
          const ref = input.pr?.trim() || input.issue?.trim();
          if (ref) {
            const gitlabToken = await resolveScopedGitLabToken(repoPath, ref);
            const ctx = await fetchIssueOrPrContext({
              cwd: repoPath,
              reference: ref,
              ...(httpProxy ? { httpProxy } : {}),
              ...(gitlabToken ? { gitlabToken } : {}),
            });
            branch = branch || ctx.suggestedBranch;
            issueOrPrPrompt = ctx.formattedPrompt;
            issueOrPrTitle = ctx.title;
          }
          const configs = parseProjectConfigs(platform.settings.get<unknown>('projects', {}));
          const repoSummary = await loadRepoWorktreeConfig(repoPath).catch(() => undefined);
          const mergedConfig = mergeWorktreeConfigs(repoSummary?.config, configs[repoPath]);
          const effectiveBranch =
            branch?.trim() || `wt-${new Date().toISOString().replace(/[:.]/gu, '-').slice(0, 19)}`;
          const safeSuffix = effectiveBranch.replace(/[^a-zA-Z0-9._-]+/gu, '-').replace(/^-+|-+$/gu, '') || 'worktree';
          const predictedPath = join(dirname(repoPath), `${basename(repoPath)}-${safeSuffix}`);
          const portOffset = await allocateWorktreePortOffset(
            platform.globalState,
            predictedPath,
            mergedConfig.portOffsetStep,
          );
          let created;
          try {
            created = await createProjectWorktree({
              repoPath,
              branch: effectiveBranch,
              config: mergedConfig,
              log,
              portOffset,
              ...(httpProxy ? { httpProxy } : {}),
              startupPolicy: mergedConfig.setupAgentStartupPolicy ?? 'wait-for-setup',
              runSetupInBackground: mergedConfig.setupAgentStartupPolicy === 'parallel',
            });
          } catch (err) {
            await releaseWorktreePortOffset(platform.globalState, predictedPath);
            throw err;
          }
          if (normalizeProjectPath(created.worktreePath) !== normalizeProjectPath(predictedPath)) {
            await releaseWorktreePortOffset(platform.globalState, predictedPath);
            await allocateWorktreePortOffset(
              platform.globalState,
              created.worktreePath,
              mergedConfig.portOffsetStep,
            );
          }
          await saveRecentProjectPath(created.worktreePath);
          pushProjects();
          return {
            worktreePath: created.worktreePath,
            branch: created.branch,
            mainRepoPath: repoPath,
            portOffset,
            ...(issueOrPrTitle ? { title: issueOrPrTitle } : {}),
            ...(issueOrPrPrompt ? { prompt: issueOrPrPrompt } : {}),
          };
        },
        removeWorktree: async (input) => {
          const { mainRepoPath } = await removeWorktreeWithLifecycleHooks(input.path, {
            ...(input.force !== undefined ? { force: input.force } : {}),
          });
          return { removed: input.path, mainRepoPath };
        },
        listSessions: () => ({
          tabs: buildUnifiedTabsState(),
          sessionGroups: hub?.state().sessionGroups ?? [],
        }),
        createSession: async (input) => {
          if (input.projectPath) {
            await switchWorkspace(input.projectPath, { preserveCurrentTab: true });
          }
          if (input.backendId) {
            await switchBackend(input.backendId);
          }
          await openNewTabInActive();
          const activeTab = unifiedTabs.current;
          if (input.prompt?.trim()) {
            handleWebviewMessage({ type: 'sendMessage', payload: { text: input.prompt } });
          }
          return {
            backendId: activeTab?.backendId ?? active?.backend.profile.id ?? targetBackendId,
            ...(activeTab?.key ? { tabKey: activeTab.key } : {}),
            ...(activeTab?.sessionId ? { sessionId: activeTab.sessionId } : {}),
            workspacePath,
          };
        },
        sendSessionMessage: async (sessionId, input) => {
          if (sessionId !== 'active') {
            const tab = unifiedTabs.items.find((item) => item.sessionId === sessionId || item.key === sessionId);
            if (tab) {
              await activateUnifiedTab(tab.key);
            } else {
              await openSessionInActive({ sessionId });
            }
          }
          handleWebviewMessage({ type: 'sendMessage', payload: { text: input.text } });
          const cur = unifiedTabs.current;
          return {
            sent: true,
            ...(cur?.sessionId ? { sessionId: cur.sessionId } : {}),
            ...(cur?.key ? { tabKey: cur.key } : {}),
          };
        },
        listTerminals: () => terminalManager.getState(),
        sendTerminalInput: (terminalId, input) => {
          const state = terminalManager.getState();
          const resolvedId = terminalId === 'active' ? state.activeId : terminalId;
          if (!resolvedId || !state.sessions.some((item) => item.id === resolvedId)) {
            throw new Error(`Terminal not found: ${terminalId}`);
          }
          const payload = input.appendNewline === false ? input.data : `${input.data}\r`;
          terminalManager.write(resolvedId, payload);
          return { sent: true, terminalId: resolvedId };
        },
        getChromeRelayStatus: () => {
          const relay = terminalBrowserModule.getChromeRelayState();
          return {
            enabled: relay.enabled,
            running: relay.running,
            connected: relay.connected,
            ...(relay.port !== undefined ? { port: relay.port } : {}),
            groupCount: relay.tabGroups.length,
            tabGroups: relay.tabGroups,
            ...(relay.error ? { error: relay.error } : {}),
          };
        },
        openBrowser: async (input) => {
          if (input.target === 'chrome') {
            const scopeId = input.tabId?.trim() || 'cli';
            const result = await terminalBrowserModule.chromeRelayBridge.sendCommand(scopeId, 'open', {
              url: input.url,
            });
            return { target: 'chrome', scopeId, result };
          }
          const target = terminalBrowserModule.resolveBrowserForSession(input.tabId);
          await target.browser.ensureRunning(input.url);
          const result = await target.browser.navigate(input.url);
          return { tabId: target.tabId, ...result };
        },
        screenshotBrowser: async (input) => {
          if (input.target === 'chrome') {
            const scopeId = input.tabId?.trim() || 'cli';
            const result = (await terminalBrowserModule.chromeRelayBridge.sendCommand(
              scopeId,
              'screenshot',
              {},
            )) as { readonly dataBase64?: string; readonly data?: string; readonly mimeType?: string };
            const base64 = result?.dataBase64 ?? result?.data ?? '';
            const mimeType = result?.mimeType ?? 'image/png';
            const buf = Buffer.from(base64, 'base64');
            if (input.outputPath) {
              await mkdir(dirname(input.outputPath), { recursive: true });
              await writeFile(input.outputPath, buf);
              return {
                target: 'chrome',
                scopeId,
                mimeType,
                bytes: buf.byteLength,
                outputPath: input.outputPath,
              };
            }
            return {
              target: 'chrome',
              scopeId,
              mimeType,
              bytes: buf.byteLength,
              dataBase64: base64,
            };
          }
          const target = terminalBrowserModule.resolveBrowserForSession(input.tabId);
          const shot = await target.browser.aiScreenshot();
          const buf = Buffer.from(shot.data, 'base64');
          if (input.outputPath) {
            await mkdir(dirname(input.outputPath), { recursive: true });
            await writeFile(input.outputPath, buf);
            return {
              tabId: target.tabId,
              mimeType: shot.mimeType,
              bytes: buf.byteLength,
              outputPath: input.outputPath,
            };
          }
          return {
            tabId: target.tabId,
            mimeType: shot.mimeType,
            bytes: buf.byteLength,
            dataBase64: shot.data,
          };
        },
        dispatchWebhook: async (ruleId, input) => {
          if (!hub) {
            return { ok: false, statusCode: 404, error: 'Workbench hub is not ready' };
          }
          const res = await hub.dispatchWebhook({
            ruleId,
            rawBody: input.rawBody,
            headers: input.headers,
            authenticatedByBearer: input.authenticatedByBearer,
          });
          return {
            ...res,
            accepted: res.triggered,
            ...(res.reason ? { error: res.reason } : {}),
          };
        },
        dispatchGitHook: async (input) => {
          if (!hub) {
            return { matched: 0, triggeredRuleIds: [], skippedRuleIds: [] };
          }
          return hub.dispatchGitHook({
            hookEvent: input.hookEvent,
            repoPath: input.repoPath ?? workspacePath,
            ...(input.branch ? { branch: input.branch } : {}),
            ...(input.summary ? { summary: input.summary } : {}),
          });
        },
      },
      {
        ...(runtimeOptions.controlPlaneDiscoveryFile ? { discoveryFile: runtimeOptions.controlPlaneDiscoveryFile } : {}),
        ...(runtimeOptions.controlPlaneToken ? { token: runtimeOptions.controlPlaneToken } : {}),
        workspacePath,
        hostKind: platform.hostKind,
        log,
      },
    );
    void controlPlaneServer.start().catch((error: unknown) => {
      log(`启动本地控制面失败：${error instanceof Error ? error.message : String(error)}`);
    });
  }

  const unsubExternalGlobalState = platform.globalState.onDidExternalChange?.((changedKeys) => {
    if (runtimeDisposed) return;
    if (!changedKeys || changedKeys.has(RECENT_PROJECTS_KEY)) {
      pushProjects();
    }
    if (
      !changedKeys ||
      changedKeys.has('harnessDeck.sessionChannels') ||
      changedKeys.has('harnessDeck.routingGroups') ||
      changedKeys.has('harnessDeck.sceneProfiles') ||
      changedKeys.has('harnessDeck.accountAutomation') ||
      changedKeys.has('harnessDeck.systemAccountLabels') ||
      changedKeys.has('harnessDeck.hiddenSystemAccounts')
    ) {
      accountsProviders.reloadSyncedState();
      syncManagedBackendsForChannelChange();
    }
    if (
      !changedKeys ||
      changedKeys.has('harnessDeck.streamContinuationEnabled') ||
      changedKeys.has('harnessDeck.privacyMasking') ||
      changedKeys.has('harnessDeck.usageBudget')
    ) {
      gatewayGovernanceModule.reloadSyncedState();
    }
  });
  if (unsubExternalGlobalState) {
    disposers.push(unsubExternalGlobalState);
  }

  return {
    handleWebviewMessage,
    registerIdeClient: (clientId, send) =>
      clientHub.registerClient({
        id: clientId,
        surface: 'ide',
        scope: 'operate',
        visible: true,
        send,
      }),
    onViewVisible: () => {
      startIfNeeded();
      hub?.checkGitStateNow();
    },
    onWorkspaceChanged: () => {
      active?.backend.controller.workspaceChanged();
    },
    onExternalGitChanged: () => hub?.checkGitStateNow({ forceRefresh: true }),
    executeCommand,
    getRemoteState: () => currentRemoteState() ?? remoteBridge.getState(),
    generateRemotePairing: (opts) => remoteBridge.generatePairing(opts),
    updateRemoteConfig: (patch) => remoteBridge.updateConfig(patch),
    setQuickTunnelEnabled: (enabled) => remoteBridge.setQuickTunnelEnabled(enabled),
    updateRemoteRelayConfig: (patch) => remoteBridge.updateRelayConfig(patch),
    setRemoteRelayEnabled: (enabled) => remoteBridge.setRelayEnabled(enabled),
    configureTailscaleServe: (enabled) => remoteBridge.configureTailscaleServe(enabled),
    dispose: async () => {
      runtimeDisposed = true;
      keepAwakeRef?.dispose();
      orchestrator.dispose();
      await agentsMcpServer.stop();
      await memoryModule.dispose();
      await circleModule.dispose();
      remoteStorageModule.dispose();
      gatewayGovernanceModule.dispose();
      extensionsModule.dispose();
      cloudProxyModule.dispose();
      workspaceFilesModule.dispose();
      await terminalBrowserModule.dispose();
      for (const dispose of disposers.splice(0)) dispose();
      await controlPlaneServer?.dispose();
      controlPlaneServer = undefined;
      await remoteAccessModule.dispose();
      clientHub.dispose();
      hub?.dispose();
      hub = undefined;
      const stops = [...managedBackends.values(), ...worktreeBackends.values()].map((entry) =>
        entry.backend.stop().catch((error: unknown) => log(`停止底层失败：${String(error)}`)),
      );
      managedBackends.clear();
      worktreeBackends.clear();
      splitTabKeys.clear();
      lastPaneUpdateByTab.clear();
      lastBackendRunning.clear();
      runningSessionKeys.clear();
      turnUsageSeenTotals.clear();
      sessionWasRunningForUsage.clear();
      notifiers.clear();
      active = undefined;
      await Promise.all([...stops, accountsProviders.dispose()]);
      daemonBridge.dispose();
    },
  };
}

function emptyWorkbenchState(): WorkbenchState {
  return {
    overview: { waiting: [], todos: [], running: [], upcoming: [], unread: [] },
    artifacts: [],
    deletedArtifacts: [],
    schedules: [],
    agents: [],
    sessionGroups: [],
  };
}
