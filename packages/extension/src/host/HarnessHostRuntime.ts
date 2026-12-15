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
import { mkdir, open as openFileHandle, readFile, realpath, rename as renameFs, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  DEFAULT_SESSION_EXPIRATION_DAYS,
  backendCapabilities,
  deriveTurns,
  filterUnexpiredSessions,
  isProviderReadyForBackend,
  normalizeSessionExpirationDays,
  type AccountAutomationConfig,
  type AccountConfig,
  type AccountLoginProgress,
  type AccountsState,
  type AccountView,
  type AdvancedPreferences,
  type AcpRegistryState,
  type AppearanceState,
  type BackendChannelBinding,
  type BackendsState,
  type ChatCommand,
  type ClientSurface,
  type CloudEnvironmentStatus,
  type DiscoveredGitSkill,
  type ExtensionsState,
  type FilePickKind,
  type HostSnapshot,
  type HostToWebview,
  type InstalledSkillView,
  type McpImportCandidate,
  type McpMarketState,
  type McpServerConfig,
  type McpServerStatusView,
  type NodeEnvState,
  type NotificationPreferences,
  type PreferencesState,
  type ProjectsState,
  type ProvidersState,
  type RecentProject,
  type RemoteQuickTunnelView,
  type RemoteRelayView,
  type RemoteRouteKind,
  type RemoteScope,
  type RemoteState,
  type RemoteStorageAuthState,
  type RemoteStoragesState,
  type RuntimeStatus,
  type SessionListItem,
  type SkillImportCandidate,
  type SkillMarketState,
  type TabsState,
  type ThemePreset,
  type WebviewToHost,
  type WorkbenchModule,
  type WorkbenchState,
} from '@harness-deck/shared';
import {
  captureTurnCheckpoint,
  listTurnCheckpoints,
  restoreTurnCheckpoint,
} from '../git/CheckpointManager.ts';
import { EmbeddedTerminalManager } from '../terminal/EmbeddedTerminalManager.ts';
import {
  BrowserMcpServer,
  buildBuiltinBrowserMcpConfig,
  ensureBrowserMcpBridgeScript,
} from '../browser/BrowserMcpServer.ts';
import { EmbeddedBrowserManager } from '../browser/EmbeddedBrowserManager.ts';
import { AccountAuthFlowManager } from '../accounts/AccountAuthFlow.ts';
import { inspectOfficialAccount, type AccountInspectionResult } from '../accounts/AccountInspector.ts';
import {
  accountIsolationDir,
  antigravityTokensSameAccount,
  clearAccountCredentials,
  isAntigravityTokenUsable,
  isNotOlderAntigravityToken,
  prepareAccountLaunchPatch,
  readAntigravityDiskTokenRaw,
  readAntigravityPrimaryTokenRaw,
  readCodebuddyDiskAuthSnapshot,
  removeIsolatedAccountData,
  switchAntigravityCredentialSlot,
  switchCodebuddyCredentialSlot,
  syncActiveAntigravitySlotFromDisk,
} from '../accounts/AccountIsolation.ts';
import {
  accountApiKeySecretKey,
  accountCookieSecretKey,
  accountSlotSecretKey,
  activeOfficialAccountId,
  deleteAccountSetting,
  isSystemAccountId,
  parseAccountsSetting,
  parseBackendChannelsSetting,
  resolveBackendChannel,
  setBackendChannelSetting,
  systemAccountId,
  toggleAccountDisabledSetting,
  upsertAccountSetting,
} from '../accounts/AccountStore.ts';
import {
  ACCOUNT_AUTOMATION_STORAGE_KEY,
  parseAccountAutomationConfig,
  pickBestAutoSwitchTarget,
} from '../accounts/AccountAutomation.ts';
import {
  buildAccountsExportJson,
  parseImportedAccountsJson,
  type ExportedAccountSecretBundle,
} from '../accounts/AccountPortability.ts';
import {
  SESSION_CHANNELS_STORAGE_KEY,
  ScopedProviderModelRegistry,
  buildProviderProxyScope,
  SessionChannelStore,
} from '../accounts/SessionIsolationStore.ts';
import { createAcpBackend } from '../backend/acp.ts';
import { parseAcpRegistry } from '../backend/acpRegistry.ts';
import { createClaudeBackend } from '../backend/claude.ts';
import { createCodebuddyBackend } from '../backend/codebuddy.ts';
import { createCodexBackend } from '../backend/codex.ts';
import { createDshBackend } from '../backend/dsh.ts';
import {
  BACKEND_ENV_CACHE_KEY,
  commandSpecForProfile,
  isAutoDetectedCommandSpec,
  isBackendEnvCacheComplete,
  parseBackendEnvCache,
  type CachedExecutableRecord,
  type PersistedBackendEnvCache,
} from '../backend/envCache.ts';
import { processEnvWithProxy, setNpmGlobalBin, type BackendHost } from '../backend/host.ts';
import {
  checkNpmOwnership,
  detectNodeEnv,
  fetchNpmVersions,
  installNpmPackage,
  installOrUpdateNativeBackend,
  isValidNpmVersion,
  listNpmGlobalPackages,
  probeCommandVersion,
  uninstallNpmPackage,
} from '../backend/npmManager.ts';
import { createPiBackend } from '../backend/pi.ts';
import {
  CLAUDE_PROFILE,
  DSH_PROFILE,
  builtinProfiles,
  deleteBackendSetting,
  nativeInstallerFor,
  npmPackageFor,
  parseProfiles,
  profileView,
  upsertBackendSetting,
  type BuiltinHintId,
} from '../backend/profiles.ts';
import type { BackendProfile, RunningBackend } from '../backend/types.ts';
import { createZcodeBackend } from '../backend/zcode.ts';
import { locateClaude } from '../claude/locate.ts';
import { locateCodebuddy } from '../codebuddy/locate.ts';
import { locateCodex } from '../codex/locate.ts';
import { parseMcpConfigFileContent, scanAgentMcpConfigs } from '../extensions/mcpImporter.ts';
import {
  McpOAuthStore,
  startMcpLoopbackOAuth,
  type LoopbackMcpOAuthHandle,
} from '../extensions/mcpOAuth.ts';
import { probeMcpServer } from '../extensions/mcpProber.ts';
import {
  backendExtensionsSignature,
  cleanupStaleLaunchFiles,
  deleteMcpServerSetting,
  importMcpServersSetting,
  normalizeMcpId,
  parseMcpServersSetting,
  prepareBackendLaunch,
  toggleMcpServerSetting,
  upsertMcpServerSetting,
} from '../extensions/mcpService.ts';
import {
  deleteInstalledSkill,
  importLocalSkills,
  installSkillsFromGit,
  loadInstalledSkills,
  scanAgentSkills,
  scanLocalSkillDirectory,
  scanSkillsFromGit,
  syncInstalledSkill,
  updateSkillEntry,
} from '../extensions/skillService.ts';
import { fetchMcpMarketDetail, fetchOnlineMcpMarket, fetchOnlineSkillMarket, fetchSkillMarketDetail } from '../extensions/marketService.ts';
import { UnattendedRunner, type SchedulePermissionPreset } from '../hub/UnattendedRunner.ts';
import { WorkbenchHub } from '../hub/WorkbenchHub.ts';
import { getLocale, resolveLocale, setLocale, t, type HostMessageKey } from '../i18n.ts';
import { NotificationDispatcher } from '../notifications/NotificationService.ts';
import { locatePi } from '../pi/locate.ts';
import { buildContextHandoffPrompt } from '../vm/handoff.ts';
import {
  buildProjectsState,
  createProjectWorktree,
  EMPTY_WORKTREE_CONFIG,
  normalizeProjectPath,
  parseProjectConfigs,
  parseRecentProjects,
  recordRecentProject,
  removeProjectWorktree,
  removeRecentProjectFromList,
  updateProjectConfigsMap,
} from '../projects/ProjectService.ts';
import { fetchRemoteProviderModels, ProviderProxy } from '../providers/ProviderProxy.ts';
import {
  prepareAcpProviderRuntime,
  prepareClaudeProviderRuntime,
  prepareCodebuddyProviderRuntime,
  prepareCodexProviderRuntime,
  prepareDshProviderRuntime,
  preparePiProviderRuntime,
  prepareZcodeProviderRuntime,
  writeClaudeProviderSettingsFile,
} from '../providers/ProviderRuntime.ts';
import { createProxyAwareFetch, createProxyAwareWebSocket, describeFetchError } from '../providers/proxyFetch.ts';
import { loadMarkdownImage, normalizeLocalPathInput } from './markdownImage.ts';
import {
  clearQuotaCacheFor,
  queryAntigravityQuota,
  queryClaudeQuota,
  queryCodebuddyQuota,
  quotaProviderFor,
  type QuotaServiceOptions,
} from '../quota/provider.ts';
import {
  bindProviderSetting,
  buildProvidersState,
  deleteProviderSetting,
  parseProvidersSetting,
  providerSecretKey,
  upsertProviderSetting,
} from '../providers/ProviderStore.ts';
import { safeProfile } from '../runtime/launch.ts';
import { extraSearchDirsForCommand, locateDsh, locateExecutable, verifyExecutableFile } from '../runtime/locate.ts';
import { isWslEnvironment, isWslWindowsPath } from '../runtime/wsl.ts';
import { redactSecrets } from '../util/redact.ts';
import { locateZcode, verifyZcodeTarget } from '../zcode/locate.ts';
import { UnifiedTabsModel } from '../vm/UnifiedTabs.ts';
import type { Workbench } from '../vm/workbench.ts';
import {
  computeContentVersion,
  listWorkspaceDirectory,
  readLocalFileForPreview,
  searchWorkspaceContent,
  searchWorkspaceFiles,
} from '../workbench/workspaceFiles.ts';
import { WorkspaceFileWatcher } from '../workbench/WorkspaceFileWatcher.ts';
import { ClientHub, UNICAST_HOST_MESSAGE_TYPES } from './ClientHub.ts';
import type { HostCommandId, HostPlatform } from './HostPlatform.ts';
import { CommandReceipts } from './receipts.ts';
import { DeviceAuthStore } from '../remote/DeviceAuthStore.ts';
import { CloudEnvironmentStore, parseCloudPairingInput } from '../remote/CloudEnvironmentStore.ts';
import { CloudHostConnection, pairWithCloudHost } from '../remote/CloudHostClient.ts';
import { SshRemoteTunnelManager } from '../remote/SshRemoteTunnelManager.ts';
import { buildMobileDiffContent, buildMobileFileContent } from '../remote/mobileDiff.ts';
import { PushService } from '../remote/PushService.ts';
import { RemoteBridgeServer } from '../remote/RemoteBridgeServer.ts';
import { ImBotManager } from '../remote/bots/ImBotManager.ts';
import { createRemoteStorageAdapter, type RemoteStorageAdapter } from '../storage/RemoteStorageClient.ts';
import { RemoteStorageStore } from '../storage/RemoteStorageStore.ts';
import {
  GOOGLE_OAUTH_CLIENT_ID_KEY,
  GOOGLE_OAUTH_CLIENT_SECRET_KEY,
  probeGcloudAuth,
  startGcloudAdcAuth,
  startGoogleLoopbackOAuth,
  type ActiveGoogleAuthHandle,
  type GcloudProbeResult,
} from '../storage/GoogleStorageAuth.ts';
import type { TailscaleExec } from '../remote/TailscaleService.ts';
import { isSchedulerLockHeld, schedulerLockPath } from '../sidecar/schedulerLock.ts';

const FOLDER_KEY = 'harnessDeck.folder';
const BACKEND_KEY = 'harnessDeck.backend';
const RECENT_PROJECTS_KEY = 'harnessDeck.recentProjects';
const UNIFIED_TABS_KEY = 'harnessDeck.unifiedTabs';
/** 改名前保存的键：读取时兼容，写入只写新键。 */
const LEGACY_FOLDER_KEY = 'dsh.folder';
const LEGACY_BACKEND_KEY = 'dsh.backend';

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
  'upsertAgent',
  'deleteAgent',
  'startAgentSession',
  'delegateToAgent',
  'createTask',
  'updateTask',
  'updateTaskStatus',
  'reorderTask',
  'deleteTask',
  'clearDoneTasks',
  'setTaskQueueAutoRun',
  'runTaskNow',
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
  readonly tailscaleExec?: TailscaleExec;
  readonly fetchImpl?: typeof fetch;
  readonly runAntigravityUsageCli?: QuotaServiceOptions['runCliUsage'];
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
  const remoteBridgeBox: { current?: RemoteBridgeServer } = {};
  const imBotManagerBox: { current?: ImBotManager } = {};
  let startIfNeededRef: () => void = () => undefined;
  let checkGitStateNowRef: () => void = () => undefined;
  const cloudProxyBox: {
    activeEnvId?: string;
    connection?: CloudHostConnection;
    status: CloudEnvironmentStatus;
    error?: string;
    cloudRecent: readonly RecentProject[];
    lastSnapshot?: HostSnapshot;
  } = {
    status: 'disconnected',
    cloudRecent: [],
  };

  const currentRemoteState = (): RemoteState | undefined => {
    if (!remoteBridgeBox.current) return undefined;
    const base = remoteBridgeBox.current.getState();
    return imBotManagerBox.current ? { ...base, bots: imBotManagerBox.current.getState() } : base;
  };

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
    onClientVisible: () => {
      checkGitStateNowRef();
    },
  });

  const isAnyClientVisible = (): boolean => clientHub.isAnyClientVisible();

  const remoteStorageStore = new RemoteStorageStore(platform.globalState, platform.secrets);
  const remoteStorageAdapters = new Map<string, { readonly signature: string; readonly adapter: RemoteStorageAdapter }>();
  let gcloudProbeCache: GcloudProbeResult | undefined;
  let googleOAuthHasSecretCache = Boolean(process.env.HALO_GOOGLE_OAUTH_CLIENT_SECRET?.trim());
  let remoteStorageAuthState: RemoteStorageAuthState = { status: 'idle' };
  let activeGoogleAuthHandle: ActiveGoogleAuthHandle | undefined;
  let googleAuthSeq = 0;

  const refreshGoogleOAuthSecretStatus = async (): Promise<boolean> => {
    const stored = (await platform.secrets.get(GOOGLE_OAUTH_CLIENT_SECRET_KEY))?.trim();
    googleOAuthHasSecretCache = Boolean(stored || process.env.HALO_GOOGLE_OAUTH_CLIENT_SECRET?.trim());
    return googleOAuthHasSecretCache;
  };

  const resolveGoogleOAuthClientId = (): string | undefined => {
    const saved = platform.globalState.get<unknown>(GOOGLE_OAUTH_CLIENT_ID_KEY);
    if (typeof saved === 'string' && saved.trim()) return saved.trim();
    const envVal = process.env.HALO_GOOGLE_OAUTH_CLIENT_ID?.trim();
    return envVal || undefined;
  };

  const buildRemoteStoragesState = (): RemoteStoragesState => {
    const googleClientId = resolveGoogleOAuthClientId();
    const googleOAuthHasSecret = googleOAuthHasSecretCache;
    return {
      ...remoteStorageStore.toState(),
      googleOAuthConfigured: Boolean(googleClientId && googleOAuthHasSecret),
      googleOAuthHasSecret,
      ...(googleClientId ? { googleClientId } : {}),
      ...(gcloudProbeCache ? { gcloudAvailable: gcloudProbeCache.gcloudAvailable, gcloudAdcReady: gcloudProbeCache.adcReady } : {}),
      ...(remoteStorageAuthState.status !== 'idle' ? { auth: remoteStorageAuthState } : {}),
    };
  };

  const post = (message: HostToWebview): void => {
    // 连接到云端环境期间，屏蔽本地底层的后台状态推送，仅保留本地项目/云环境列表、远端存储与本地 Toast
    if (
      cloudProxyBox.activeEnvId &&
      message.type !== 'projects' &&
      message.type !== 'toast' &&
      message.type !== 'remote' &&
      message.type !== 'remoteStorages' &&
      message.type !== 'remoteStorageAuthProgress' &&
      message.type !== 'remoteFilesListed' &&
      message.type !== 'remoteFileActionDone' &&
      message.type !== 'diffContent'
    ) {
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
              ...(message.payload.remoteStorages === undefined ? { remoteStorages: buildRemoteStoragesState() } : {}),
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
    imBotManagerBox.current?.observeHostMessage(outgoing);
    clientHub.broadcast(outgoing);
  };

  const displayInlinePath = (rawPath: string): string => {
    if (!isAbsolute(rawPath)) return rawPath.replace(/\\/gu, '/');
    const rel = relative(workspacePath, rawPath);
    return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel.replace(/\\/gu, '/') : rawPath;
  };

  const formatCompactBytes = (bytes: number): string => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  const sendInlineFile = async (
    rawPath: string,
    options?: { readonly startLine?: number; readonly asText?: boolean },
  ): Promise<void> => {
    const fullPath = isAbsolute(rawPath) ? resolve(rawPath) : resolve(workspacePath, rawPath);
    if (!isAbsolute(rawPath)) {
      const relCheck = relative(workspacePath, fullPath);
      if (relCheck.startsWith('..') || isAbsolute(relCheck)) {
        post({
          type: 'diffContent',
          payload: buildMobileFileContent(rawPath, undefined, t('open.failed', basename(rawPath), 'EACCES')),
        });
        return;
      }
    }
    const insideWorkspace = (() => {
      const rel = relative(workspacePath, fullPath);
      return !rel.startsWith('..') && !isAbsolute(rel);
    })();
    const displayPath = displayInlinePath(rawPath);
    const editable = insideWorkspace && platform.isWorkspaceTrusted();

    const diskPreview = await readLocalFileForPreview(fullPath, { ...(options?.asText ? { asText: true } : {}) });
    if (diskPreview.kind === 'media') {
      post({
        type: 'diffContent',
        payload: buildMobileFileContent(displayPath, '', undefined, {
          mediaDataUrl: diskPreview.dataUrl,
          mediaMimeType: diskPreview.mimeType,
          fileSize: diskPreview.fileSize,
        }),
      });
      return;
    }
    if (diskPreview.kind === 'binary') {
      post({
        type: 'diffContent',
        payload: buildMobileFileContent(
          displayPath,
          undefined,
          t('file.binaryUnsupported', formatCompactBytes(diskPreview.fileSize)),
          { fileSize: diskPreview.fileSize },
        ),
      });
      return;
    }
    if (diskPreview.kind === 'text') {
      post({
        type: 'diffContent',
        payload: buildMobileFileContent(displayPath, diskPreview.content, t('open.failed', basename(fullPath), 'ENOENT'), {
          editable,
          version: diskPreview.version,
          fileSize: diskPreview.fileSize,
          ...(options?.startLine !== undefined ? { startLine: options.startLine } : {}),
        }),
      });
      return;
    }

    const content = await platform.workbench.readFile(fullPath);
    const fileData = buildMobileFileContent(
      displayPath,
      content,
      t('open.failed', basename(fullPath), 'ENOENT'),
      {
        editable,
        ...(content !== undefined ? { version: computeContentVersion(content) } : {}),
        ...(options?.startLine !== undefined ? { startLine: options.startLine } : {}),
      },
    );
    post({ type: 'diffContent', payload: fileData });
  };

  const sendInlineDiff = async (
    request: Parameters<Workbench['openDiff']>[0],
    meta?: { readonly sourceControlPath?: string; readonly staged?: boolean },
  ): Promise<void> => {
    const diffData = await buildMobileDiffContent(request, platform.workbench.readFile);
    post({
      type: 'diffContent',
      payload: {
        ...diffData,
        path: displayInlinePath(diffData.path),
        ...(meta?.sourceControlPath ? { sourceControlPath: meta.sourceControlPath } : {}),
        ...(meta?.staged !== undefined ? { staged: meta.staged } : {}),
      },
    });
  };

  const checkpointsBySession = new Map<string, readonly number[]>();
  /** 按 `${backendId}:${sessionId}` 锁定每个会话首次绑定的工作区路径，防止切标签后后台检查点误打到其他仓库。 */
  const sessionBoundWorkspace = new Map<string, string>();
  const checkpointKey = (backendId: string, sessionId: string): string => `${backendId}\u0000${sessionId}`;
  const terminalManager = new EmbeddedTerminalManager({
    onStateChange: (state) => post({ type: 'terminalState', payload: state }),
    onOutput: (event) => post({ type: 'terminalOutput', payload: event }),
    getEnv: () => {
      const env: NodeJS.ProcessEnv = { ...process.env };
      processEnvWithProxy(env, platform.settings.getHttpProxy());
      return env;
    },
    log,
  });

  const workspaceFileWatcher = new WorkspaceFileWatcher({
    onChange: (dirs) => {
      post({ type: 'workspaceFilesChanged', payload: { dirs, timestamp: Date.now() } });
    },
    isActive: () => clientHub.isAnyClientVisible(),
    log,
  });

  const BROWSER_AI_ENABLED_KEY = 'harnessDeck.browserAiEnabled';
  let browserMcpBridgePath: string | undefined;
  const browserManager = new EmbeddedBrowserManager({
    storageRoot: platform.storageRoot,
    initialAiEnabled: platform.globalState.get<boolean>(BROWSER_AI_ENABLED_KEY) ?? true,
    configuredExecutablePath: () => platform.settings.get<string>('browser.executablePath', '') || undefined,
    onStateChange: (state) => post({ type: 'browserState', payload: state }),
    onFrame: (frame) => post({ type: 'browserFrame', payload: frame }),
    onAiEnabledChange: (enabled) => {
      void platform.globalState.update(BROWSER_AI_ENABLED_KEY, enabled);
    },
    log,
  });
  const browserMcpServer = new BrowserMcpServer(browserManager, {
    version: platform.extensionVersion,
    log,
  });
  const ensureBrowserMcpReady = async (): Promise<void> => {
    if (!browserManager.isAiEnabled()) return;
    try {
      await browserMcpServer.ensureStarted();
      if (!browserMcpBridgePath) {
        browserMcpBridgePath = await ensureBrowserMcpBridgeScript(platform.storageRoot);
      }
    } catch (error) {
      log(`启动内置浏览器 MCP 服务失败：${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const refreshSessionCheckpoints = async (
    cwd: string,
    backendId: string,
    sessionId: string | undefined,
  ): Promise<readonly number[]> => {
    if (!sessionId) return [];
    const key = checkpointKey(backendId, sessionId);
    const boundCwd = sessionBoundWorkspace.get(key) ?? cwd;
    const turns = await listTurnCheckpoints(boundCwd, sessionId);
    checkpointsBySession.set(key, turns);
    post({ type: 'sessionCheckpoints', payload: { sessionId, turns, backendId } });
    return turns;
  };

  const mobileAwareWorkbench: Workbench = {
    openDiff: async (request) => {
      const ctx = clientRequestContext.getStore();
      if (ctx?.surface === 'mobile-web') {
        const diffData = await buildMobileDiffContent(request, platform.workbench.readFile);
        clientHub.sendTo(ctx.clientId, { type: 'diffContent', payload: diffData });
        return;
      }
      return platform.workbench.openDiff(request);
    },
    readFile: (path) => platform.workbench.readFile(path),
    writeFile: (path, content) => platform.workbench.writeFile(path, content),
    deleteFile: (path) => platform.workbench.deleteFile(path),
    openFile: async (path, range) => {
      const ctx = clientRequestContext.getStore();
      if (ctx?.surface === 'mobile-web') {
        const content = await platform.workbench.readFile(path);
        const fileData = buildMobileFileContent(path, content, t('open.failed', basename(path), 'ENOENT'));
        clientHub.sendTo(ctx.clientId, { type: 'diffContent', payload: fileData });
        return;
      }
      return platform.workbench.openFile(path, range);
    },
    activeEditor: () => platform.workbench.activeEditor(),
    findFiles: (query) => platform.workbench.findFiles(query),
    dirtyFiles: () => platform.workbench.dirtyFiles(),
    saveAll: () => platform.workbench.saveAll(),
    confirm: async (message, detail, action) => {
      if (clientRequestContext.getStore()?.surface === 'mobile-web') return false;
      return platform.workbench.confirm(message, detail, action);
    },
    input: async (options) => {
      if (clientRequestContext.getStore()?.surface === 'mobile-web') return undefined;
      return platform.workbench.input(options);
    },
  };

  const deviceAuthStore = new DeviceAuthStore(platform.globalState, undefined, platform.secrets);
  const pushService = new PushService(platform.globalState, deviceAuthStore, {
    isWindowFocused: () => platform.isWindowFocused(),
    ...(runtimeOptions.fetchImpl ? { fetchImpl: runtimeOptions.fetchImpl } : {}),
    log,
  });

  const processEnv = (extra: Readonly<Record<string, string | undefined>> = {}): Record<string, string | undefined> =>
    processEnvWithProxy(extra, platform.settings.getHttpProxy());

  // 多根工作区与按项目分组会话：优先恢复上次选择的目录（包括最近项目），默认第一个工作区文件夹
  const folders = () => platform.workspaceFolders();
  const defaultWorkspacePath = (): string => normalizeProjectPath(folders()[0]?.path ?? homedir()) || homedir();
  const rawSavedFolder =
    platform.workspaceState.get<string>(FOLDER_KEY) ?? platform.workspaceState.get<string>(LEGACY_FOLDER_KEY);
  const savedFolder = rawSavedFolder ? normalizeProjectPath(rawSavedFolder) : undefined;
  const savedInRecent = savedFolder
    ? parseRecentProjects(platform.globalState.get<unknown>(RECENT_PROJECTS_KEY)).some((r) => r.path === savedFolder)
    : false;
  const matchedFolder = savedFolder ? folders().find((f) => normalizeProjectPath(f.path) === savedFolder)?.path : undefined;
  let workspacePath =
    (matchedFolder ? normalizeProjectPath(matchedFolder) : undefined) ??
    (savedFolder && savedInRecent ? savedFolder : undefined) ??
    defaultWorkspacePath();

  interface ManagedBackend {
    readonly backend: RunningBackend;
    profileSignature: string;
    boundProviderSignature: string;
    extensionsSignature: string;
    modelLabel?: string;
    lastObservedSessionId?: string;
    workspacePath: string;
    readonly poolKey?: string;
    readonly pinnedChannel?: BackendChannelBinding;
  }

  const managedBackends = new Map<string, ManagedBackend>();
  /** 独立 worktree / 作用域并行控制器池：按 `${backendId}::${normalizedWorktreePath}` 或渠道后缀索引，让同底层的多个 worktree/渠道真正并行执行。 */
  const worktreeBackends = new Map<string, ManagedBackend>();
  const splitTabKeys = new Set<string>();
  const worktreePoolKey = (backendId: string, cwd: string): string =>
    `${backendId}::${normalizeProjectPath(cwd) || cwd}`;
  const scopedChannelPoolKey = (backendId: string, cwd: string, channelSig: string): string =>
    `${worktreePoolKey(backendId, cwd)}::ch::${channelSig}`;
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
    }
    if (tab.worktreePath) {
      const pooled = worktreeBackends.get(worktreePoolKey(tab.backendId, tab.worktreePath));
      if (pooled) return pooled;
    }
    return managedBackends.get(tab.backendId);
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
  const emitPaneUpdateForTab = (tab: {
    readonly key: string;
    readonly backendId: string;
    readonly sessionId?: string;
    readonly worktreePath?: string;
    readonly worktreeBranch?: string;
  }): void => {
    const entry = findManagedForTab(tab);
    if (!entry) return;
    const snap = entry.backend.controller.peekSnapshot?.() ?? entry.backend.controller.snapshot();
    if (!snap) return;
    if (tab.sessionId && snap.session.id && snap.session.id !== tab.sessionId) return;
    if (!tab.sessionId && snap.session.id) return;
    post({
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
    });
  };
  const emitSplitUpdatesForBackend = (backendId: string, sourceEntry?: ManagedBackend): void => {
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

  const isBackendRunningTurn = (entry: ManagedBackend): boolean => {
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
  const builtins = () => builtinProfiles((id) => t(BUILTIN_HINTS[id]));
  const profiles = (): BackendProfile[] =>
    parseProfiles(platform.settings.get<unknown>('backends', []), log, builtins());

  const inWsl = process.platform === 'linux' && isWslEnvironment();
  const restoredEnvCache = parseBackendEnvCache(
    platform.globalState.get<unknown>(BACKEND_ENV_CACHE_KEY),
    process.platform,
    { isWsl: inWsl },
  );
  const availability = new Map<string, boolean>(Object.entries(restoredEnvCache?.availability ?? {}));
  const installedVersions = new Map<string, string>(Object.entries(restoredEnvCache?.installedVersions ?? {}));
  const availableVersions = new Map<string, readonly string[]>(
    Object.entries(restoredEnvCache?.availableVersions ?? {}),
  );
  const cachedExecutables = new Map<string, CachedExecutableRecord>(
    Object.entries(restoredEnvCache?.executables ?? {}),
  );
  const versionsLoading = new Set<string>();
  const versionsError = new Map<string, string>();
  const backendBusy = new Map<string, 'installing' | 'uninstalling' | 'switching' | 'updating'>();
  const npmOwnership = new Map<string, boolean>();
  let acpRegistry: AcpRegistryState | undefined;
  let nodeEnv: NodeEnvState = restoredEnvCache?.nodeEnv ?? { checked: false, hasNode: false, hasNpm: false };
  let npmCommand: string | undefined = restoredEnvCache?.npmCommand;
  let npmGlobalBin: string | undefined = restoredEnvCache?.npmGlobalBin;
  if (npmGlobalBin) setNpmGlobalBin(npmGlobalBin);

  const persistEnvCache = (): void => {
    const snapshot: PersistedBackendEnvCache = {
      schemaVersion: 1,
      platform: process.platform,
      ...(inWsl ? { wslIsolated: true } : {}),
      updatedAt: Date.now(),
      nodeEnv,
      ...(npmCommand ? { npmCommand } : {}),
      ...(npmGlobalBin ? { npmGlobalBin } : {}),
      availability: Object.fromEntries(availability),
      installedVersions: Object.fromEntries(installedVersions),
      availableVersions: Object.fromEntries(availableVersions),
      executables: Object.fromEntries(cachedExecutables),
    };
    void platform.globalState.update(BACKEND_ENV_CACHE_KEY, snapshot);
  };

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
    return {
      ...snapshot,
      sessions: filterSessionsForBackend(bid, snapshot.sessions, sid),
      session: {
        ...snapshot.session,
        channel: sessionChannel,
        ...(ckpts && ckpts.length > 0 ? { checkpoints: ckpts } : {}),
        ...(curTab?.worktreePath ? { worktreePath: curTab.worktreePath } : {}),
        ...(curTab?.worktreeBranch ? { worktreeBranch: curTab.worktreeBranch } : {}),
      },
      tabs: buildUnifiedTabsState(),
      terminal: terminalManager.getState(),
      browser: browserManager.getState(),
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
      sessionChannels.commitDraftToSession(backendId, reportedSessionId, cur.key, channelFor(backendId));
      unifiedTabs.bindCurrentSession(backendId, reportedSessionId, liveTitle, activeProject);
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

  const backendsState = (): BackendsState => {
    const builtinList = builtins();
    const builtinIds = new Set<string>([DSH_PROFILE.id, ...builtinList.map((b) => b.id)]);
    const rawCustom = platform.settings.get<unknown>('backends', []);
    const customParsed = parseProfiles(rawCustom, () => undefined, []);
    const overriddenIds = new Set(
      customParsed
        .map((p) => p.id)
        .filter((id) => id !== DSH_PROFILE.id && id !== 'zcode' && id !== 'claude' && id !== 'pi' && id !== 'codex' && id !== 'codebuddy' && builtinIds.has(id)),
    );
    return {
      items: profiles().map((p) => {
        const managed = managedBackends.get(p.id);
        const allEntries = allManagedForBackend(p.id);
        const alive = allEntries.some((entry) => {
          const st = entry.backend.currentStatus();
          return (
            st.kind !== 'idle' &&
            st.kind !== 'notInstalled' &&
            st.kind !== 'untrusted' &&
            st.kind !== 'failed'
          );
        });
        const running = lastBackendRunning.get(p.id) === true || allEntries.some((entry) => isBackendRunningTurn(entry));
        const webUrl = managed?.backend.webUrl?.();
        return {
          ...profileView(p, {
            ...(availability.has(p.id) ? { available: availability.get(p.id) } : {}),
            ...(npmOwnership.has(p.id) ? { npmOwned: npmOwnership.get(p.id) } : {}),
            ...(installedVersions.has(p.id) ? { version: installedVersions.get(p.id) } : {}),
            ...(availableVersions.has(p.id) ? { versions: availableVersions.get(p.id) } : {}),
            ...(versionsLoading.has(p.id) ? { versionsLoading: true } : {}),
            ...(versionsError.has(p.id) ? { versionsError: versionsError.get(p.id) } : {}),
            ...(backendBusy.has(p.id) ? { busy: backendBusy.get(p.id) } : {}),
            builtinIds,
            overriddenIds,
          }),
          ...(alive ? { alive: true } : {}),
          ...(running ? { running: true } : {}),
          ...(webUrl ? { webUrl } : {}),
          activeChannel: channelFor(p.id),
        };
      }),
      active: active?.backend.profile.id ?? targetBackendId,
      defaultBackend: defaultBackendId,
      workspace: folders().find((f) => (normalizeProjectPath(f.path) || f.path) === workspacePath)?.name ?? basename(workspacePath),
      nodeEnv,
      registryUrl: platform.settings.get<string>('acpRegistryUrl', ''),
      ...(acpRegistry ? { registry: acpRegistry } : {}),
    };
  };

  // ---- 最近项目、Worktree 配置与云端环境 ----
  const cloudEnvStore = new CloudEnvironmentStore(platform.globalState, platform.secrets);
  const readRecentProjects = () => parseRecentProjects(platform.globalState.get<unknown>(RECENT_PROJECTS_KEY));
  const saveRecentProjectPath = async (projectPath: string): Promise<void> => {
    const next = recordRecentProject(readRecentProjects(), projectPath);
    await platform.globalState.update(RECENT_PROJECTS_KEY, next);
  };
  if (folders().length > 0) {
    void saveRecentProjectPath(workspacePath);
  }
  const projectsState = (): ProjectsState => {
    const base = buildProjectsState({
      ...(folders().length > 0 ? { currentPath: workspacePath } : {}),
      recent: readRecentProjects(),
      configs: parseProjectConfigs(platform.settings.get<unknown>('projects', {})),
    });
    const cloudEnvironments = cloudEnvStore.toViews(
      cloudProxyBox.activeEnvId,
      cloudProxyBox.status,
      cloudProxyBox.error,
    );
    const activeEntry = cloudProxyBox.activeEnvId ? cloudEnvStore.get(cloudProxyBox.activeEnvId) : undefined;
    const activeEnvironment = activeEntry
      ? {
          kind: 'cloud' as const,
          envId: activeEntry.id,
          name: activeEntry.name,
          provider: activeEntry.provider,
          endpointUrl: activeEntry.endpointUrl,
          status: cloudProxyBox.status,
          ...(activeEntry.remoteProjectName ? { remoteProjectName: activeEntry.remoteProjectName } : {}),
          ...(activeEntry.remoteProjectPath ? { remoteProjectPath: activeEntry.remoteProjectPath } : {}),
          ...(cloudProxyBox.error ? { error: cloudProxyBox.error } : {}),
        }
      : { kind: 'local' as const };
    return {
      ...base,
      cloudEnvironments,
      activeEnvironment,
      ...(activeEntry && cloudProxyBox.cloudRecent.length > 0 ? { cloudRecent: cloudProxyBox.cloudRecent } : {}),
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

  const readSchedulePermission = (): SchedulePermissionPreset => {
    const raw = platform.settings.get<string>('schedules.permission', 'danger-full-access');
    return raw === 'workspace-write' || raw === 'read-only' ? raw : 'danger-full-access';
  };

  const readNotificationPreferences = (): NotificationPreferences => ({
    enabled: platform.settings.get<boolean>('notifications.enabled', true),
    onlyWhenUnfocused: platform.settings.get<boolean>('notifications.onlyWhenUnfocused', true),
    onAttention: platform.settings.get<boolean>('notifications.onAttention', true),
    onTurnComplete: platform.settings.get<boolean>('notifications.onTurnComplete', true),
    onUnexpectedExit: platform.settings.get<boolean>('notifications.onUnexpectedExit', true),
    onScheduledComplete: platform.settings.get<boolean>('notifications.onScheduledComplete', true),
  });

  const readAdvancedPreferences = (): AdvancedPreferences => ({
    dshPath: platform.settings.get<string>('dsh.path', ''),
    dshProfile: safeProfile(platform.settings.get<string>('dsh.profile', 'web') || 'web'),
    zcodePath: platform.settings.get<string>('zcode.path', ''),
    claudePath: platform.settings.get<string>('claude.path', ''),
    piPath: platform.settings.get<string>('pi.path', ''),
    codexPath: platform.settings.get<string>('codex.path', ''),
    codebuddyPath: platform.settings.get<string>('codebuddy.path', ''),
    backendTrace: platform.settings.get<boolean>('backendTrace', false),
  });

  const readChatCommands = (): ChatCommand[] => {
    const raw = platform.settings.get<unknown>('chatCommands', []);
    if (!Array.isArray(raw)) return [];
    const result: ChatCommand[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const rawName = typeof obj.name === 'string' ? obj.name.trim().replace(/^\/+/u, '') : '';
      const rawPrompt = typeof obj.prompt === 'string' ? obj.prompt : '';
      const rawDesc = typeof obj.description === 'string' ? obj.description.trim() : '';
      if (!rawName || /\s/u.test(rawName) || !rawPrompt.trim()) continue;
      const key = rawName.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({
        name: rawName,
        prompt: rawPrompt,
        ...(rawDesc ? { description: rawDesc } : {}),
      });
    }
    return result;
  };

  const isQuotaFetchEnabled = (): boolean => platform.settings.get<boolean>('quota.enabled', true);

  const readSessionExpirationDays = (): number =>
    normalizeSessionExpirationDays(
      platform.settings.get<number>('sessions.expirationDays', DEFAULT_SESSION_EXPIRATION_DAYS),
    );

  const readPreferences = (): PreferencesState => {
    const rawLang = platform.settings.get<string>('ui.language', 'auto');
    const language: PreferencesState['language'] = rawLang === 'zh' || rawLang === 'en' ? rawLang : 'auto';
    return {
      language,
      includeActiveEditor: platform.settings.get<boolean>('context.includeActiveEditor', true),
      showTurnChanges: platform.settings.get<boolean>('ui.showTurnChanges', false),
      fetchQuota: isQuotaFetchEnabled(),
      sessionExpirationDays: readSessionExpirationDays(),
      schedulePermission: readSchedulePermission(),
      notifications: readNotificationPreferences(),
      advanced: readAdvancedPreferences(),
      chatCommands: readChatCommands(),
    };
  };

  const readAppearance = (): AppearanceState => {
    const rawTheme = platform.settings.get<string>('ui.theme', 'dark');
    const theme = rawTheme === 'light' || rawTheme === 'dark' || rawTheme === 'system' ? rawTheme : 'dark';
    const rawPreset = platform.settings.get<string>('ui.preset', 'default');
    const preset: ThemePreset | undefined =
      rawPreset === 'grove' || rawPreset === 'ocean' || rawPreset === 'ember' || rawPreset === 'iris'
        ? rawPreset
        : undefined;
    const highContrast = platform.settings.get<boolean>('ui.highContrast', false);
    const size = platform.settings.get<number>('ui.fontSize', 0);
    const family = platform.settings.get<string>('ui.fontFamily', '').trim();
    const lineHeight = platform.settings.get<number>('ui.lineHeight', 0);
    const paragraphSpacing = platform.settings.get<number>('ui.paragraphSpacing', -1);
    const contentWidth = platform.settings.get<number>('ui.contentWidth', 0);
    const code = platform.settings.get<string>('ui.codeFontFamily', '').trim();
    const terminalFontSize = platform.settings.get<number>('ui.terminalFontSize', 0);
    const terminalLineHeight = platform.settings.get<number>('ui.terminalLineHeight', 0);
    return {
      ...(theme ? { theme } : {}),
      ...(preset ? { preset } : {}),
      ...(highContrast ? { highContrast: true } : {}),
      ...(Number.isFinite(size) && size > 0 ? { fontSize: Math.min(32, Math.max(8, Math.round(size))) } : {}),
      ...(family ? { fontFamily: family } : {}),
      ...(Number.isFinite(lineHeight) && lineHeight > 0
        ? { lineHeight: Math.min(2.4, Math.max(1.2, Number(lineHeight.toFixed(2)))) }
        : {}),
      ...(Number.isFinite(paragraphSpacing) && paragraphSpacing >= 0
        ? { paragraphSpacing: Math.min(32, Math.max(0, Math.round(paragraphSpacing))) }
        : {}),
      ...(Number.isFinite(contentWidth) && contentWidth > 0
        ? { contentWidth: Math.min(1600, Math.max(520, Math.round(contentWidth))) }
        : {}),
      ...(code ? { codeFontFamily: code } : {}),
      ...(Number.isFinite(terminalFontSize) && terminalFontSize > 0
        ? { terminalFontSize: Math.min(24, Math.max(9, Math.round(terminalFontSize))) }
        : {}),
      ...(Number.isFinite(terminalLineHeight) && terminalLineHeight > 0
        ? { terminalLineHeight: Math.min(2.4, Math.max(1.1, Number(terminalLineHeight.toFixed(2)))) }
        : {}),
    };
  };

  const pushBackends = (): void => {
    post({ type: 'backends', payload: backendsState() });
    hub?.schedulePush();
  };
  const pushProjects = (): void => {
    post({ type: 'projects', payload: projectsState() });
    hub?.schedulePush();
  };
  void cloudEnvStore.hydrateCredentialPresence().then(() => {
    if (cloudEnvStore.list().length > 0) {
      pushProjects();
    }
  });
  const pushRemoteStorages = (): void => {
    post({ type: 'remoteStorages', payload: buildRemoteStoragesState() });
  };
  const setRemoteStorageAuthState = (next: RemoteStorageAuthState): void => {
    remoteStorageAuthState = next;
    post({ type: 'remoteStorageAuthProgress', payload: next });
    pushRemoteStorages();
  };
  void Promise.all([remoteStorageStore.hydrateSecretPresence(), refreshGoogleOAuthSecretStatus()]).then(([, hasSecret]) => {
    if (remoteStorageStore.list().length > 0 || hasSecret) {
      pushRemoteStorages();
    }
  });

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
          const externalUrl = remoteBridgeBox.current?.buildSessionUrl(event.sessionId);
          await pushService.dispatch(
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
  const providerHasKey = new Set<string>();
  const apiKeyCache = new Map<string, string>();
  const scopedProviderModels = new ScopedProviderModelRegistry();
  const sessionChannels = new SessionChannelStore({
    load: () => platform.globalState.get<unknown>(SESSION_CHANNELS_STORAGE_KEY),
    save: (record) => void platform.globalState.update(SESSION_CHANNELS_STORAGE_KEY, record),
  });
  const readProviders = () => parseProvidersSetting(platform.settings.get<unknown>('providers', []));
  const readAccounts = () => parseAccountsSetting(platform.settings.get<unknown>('accounts', []));
  const readBackendChannels = () =>
    parseBackendChannelsSetting(platform.settings.get<unknown>('backendChannels', {}));
  const readProtocolGatewayEnabled = (): boolean =>
    platform.settings.get<boolean>('protocolGateway', false) === true;

  const accountInspections = new Map<string, AccountInspectionResult & { readonly checkedAt: number }>();
  const accountRevision = new Map<string, number>();
  const refreshingAccountIds = new Set<string>();
  let accountsChecking = false;
  let accountAutoRefreshTimer: ReturnType<typeof setInterval> | undefined;
  let accountAutomation: AccountAutomationConfig = parseAccountAutomationConfig(
    platform.globalState.get<unknown>(ACCOUNT_AUTOMATION_STORAGE_KEY),
  );
  const persistAccountAutomation = async (next: AccountAutomationConfig): Promise<void> => {
    accountAutomation = next;
    await platform.globalState.update(ACCOUNT_AUTOMATION_STORAGE_KEY, next);
  };
  const SYSTEM_ACCOUNT_LABELS_KEY = 'harnessDeck.systemAccountLabels';
  const readSystemAccountLabels = (): Record<string, string> => {
    const raw = platform.globalState.get<unknown>(SYSTEM_ACCOUNT_LABELS_KEY);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: Record<string, string> = {};
    for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof val === 'string' && val.trim()) out[key] = val.trim();
    }
    return out;
  };
  const saveSystemAccountLabel = async (sysId: string, rawLabel: string): Promise<void> => {
    const next = readSystemAccountLabels();
    const clean = rawLabel.trim();
    if (clean && clean !== t('account.systemDefault')) {
      next[sysId] = clean;
    } else {
      delete next[sysId];
    }
    await platform.globalState.update(SYSTEM_ACCOUNT_LABELS_KEY, next);
  };
  const isAutoAccountLabel = (label: string, backendName: string): boolean => {
    const escaped = backendName.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    return new RegExp(`^${escaped}\\s+#\\d+$`, 'u').test(label.trim());
  };
  const nextAutoAccountLabel = (backendId: string, existing: readonly AccountConfig[]): string => {
    const name = profiles().find((p) => p.id === backendId)?.name ?? backendId;
    const used = new Set(existing.filter((a) => a.backendId === backendId).map((a) => a.label));
    let n = existing.filter((a) => a.backendId === backendId).length + 2;
    while (used.has(`${name} #${n}`)) n += 1;
    return `${name} #${n}`;
  };

  let lastActiveAntigravityAccountId: string | undefined;
  let lastActiveCodebuddyAccountId: string | undefined;
  const lastQuotaFailureLog = new Map<string, string>();

  const currentSlotOwner = (backendId: string): string | undefined => {
    const lower = backendId.toLowerCase();
    if (lower === 'antigravity') {
      return (
        lastActiveAntigravityAccountId ??
        activeOfficialAccountId(backendId, readBackendChannels(), readProviders(), readAccounts())
      );
    }
    if (lower === 'codebuddy') {
      return (
        lastActiveCodebuddyAccountId ??
        activeOfficialAccountId(backendId, readBackendChannels(), readProviders(), readAccounts())
      );
    }
    return undefined;
  };

  const bumpAccountRevision = (backendId: string): void => {
    accountRevision.set(backendId, (accountRevision.get(backendId) ?? 0) + 1);
  };

  const channelFor = (backendId: string): BackendChannelBinding =>
    resolveBackendChannel(backendId, readBackendChannels(), readProviders(), readAccounts());

  const isPerSessionProcessBackend = (backendId: string): boolean => {
    const profile = profiles().find((p) => p.id === backendId);
    return profile?.kind === 'claude' || profile?.kind === 'codebuddy' || profile?.kind === 'pi';
  };

  const activeSessionRefFor = (backendId: string): { readonly sessionId?: string; readonly tabKey?: string } => {
    const curTab = unifiedTabs.current;
    if (curTab?.backendId === backendId) {
      return curTab.sessionId ? { sessionId: curTab.sessionId, tabKey: curTab.key } : { tabKey: curTab.key };
    }
    const lastTab = unifiedTabs.findLastByBackend(backendId);
    if (lastTab) {
      return lastTab.sessionId ? { sessionId: lastTab.sessionId, tabKey: lastTab.key } : { tabKey: lastTab.key };
    }
    const sid = managedBackends.get(backendId)?.lastObservedSessionId;
    return sid ? { sessionId: sid } : {};
  };

  const resolveSessionEffectiveChannel = (
    backendId: string,
    ref?: { readonly sessionId?: string; readonly tabKey?: string },
  ): BackendChannelBinding =>
    sessionChannels.resolveEffectiveChannel({
      backendId,
      ...(ref?.sessionId ? { sessionId: ref.sessionId } : {}),
      ...(ref?.tabKey ? { tabKey: ref.tabKey } : {}),
      backendChannels: readBackendChannels(),
      providers: readProviders(),
      accounts: readAccounts(),
    });

  const effectiveChannelFor = (backendId: string, explicitSessionId?: string): BackendChannelBinding =>
    resolveSessionEffectiveChannel(
      backendId,
      explicitSessionId ? { sessionId: explicitSessionId } : activeSessionRefFor(backendId),
    );

  const effectiveProviderFor = (backendId: string, explicitSessionId?: string) => {
    const binding = effectiveChannelFor(backendId, explicitSessionId);
    if (binding.mode !== 'provider') return undefined;
    return readProviders().find((p) => p.id === binding.providerId);
  };

  const activeOfficialAccountIdForSession = (backendId: string, explicitSessionId?: string): string | undefined => {
    const binding = effectiveChannelFor(backendId, explicitSessionId);
    if (binding.mode !== 'official') return undefined;
    return binding.accountId ?? systemAccountId(backendId);
  };

  const channelSignatureFor = (backendId: string, channel: BackendChannelBinding): string => {
    const providers = readProviders();
    const accounts = readAccounts();
    const provider = channel.mode === 'provider' ? providers.find((p) => p.id === channel.providerId) : undefined;
    const activeAcc =
      channel.mode === 'official' && channel.accountId && !isSystemAccountId(channel.accountId)
        ? accounts.find((a) => a.id === channel.accountId)
        : undefined;
    return JSON.stringify({
      channel,
      provider: provider ?? null,
      account: activeAcc ?? null,
      rev: accountRevision.get(backendId) ?? 0,
      gateway: readProtocolGatewayEnabled(),
    });
  };

  const boundProviderSignatureFor = (
    backendId: string,
    ref?: { readonly sessionId?: string; readonly tabKey?: string },
  ): string => channelSignatureFor(backendId, ref ? resolveSessionEffectiveChannel(backendId, ref) : effectiveChannelFor(backendId));

  const accountsState = (): AccountsState => {
    const profileList = profiles();
    const configured = readAccounts();
    const systemLabels = readSystemAccountLabels();
    const providers = readProviders();
    const rawChannels = readBackendChannels();
    const loginProg = accountAuthFlow.progress;

    const quotaEnabled = isQuotaFetchEnabled();
    const channels: Record<string, BackendChannelBinding> = {};
    const items: AccountView[] = [];

    for (const profile of profileList) {
      channels[profile.id] = resolveBackendChannel(profile.id, rawChannels, providers, configured);

      const sysId = systemAccountId(profile.id);
      const sysInsp = accountInspections.get(sysId);
      const sysLoggingIn =
        loginProg?.accountId === sysId &&
        (loginProg.phase === 'starting' ||
          loginProg.phase === 'waiting-browser' ||
          loginProg.phase === 'waiting-terminal' ||
          loginProg.phase === 'verifying');
      const sysDisplayLabel =
        systemLabels[sysId] ||
        (sysInsp?.identity && !sysInsp.identity.includes('…') ? sysInsp.identity : undefined) ||
        t('account.systemDefault');
      items.push({
        id: sysId,
        backendId: profile.id,
        label: sysDisplayLabel,
        isSystemDefault: true,
        status: sysLoggingIn ? 'logging-in' : (sysInsp?.status ?? 'unknown'),
        ...(sysInsp?.identity ? { identity: sysInsp.identity } : {}),
        ...(sysInsp?.plan ? { plan: sysInsp.plan } : {}),
        ...(sysInsp?.expiresAt !== undefined ? { expiresAt: sysInsp.expiresAt } : {}),
        ...(sysInsp?.hasSecret !== undefined ? { hasSecret: sysInsp.hasSecret } : {}),
        ...(sysInsp?.hasUsageCookie !== undefined ? { hasUsageCookie: sysInsp.hasUsageCookie } : {}),
        ...(quotaEnabled && sysInsp?.quota ? { quota: sysInsp.quota } : {}),
        ...(sysInsp?.checkedAt !== undefined ? { checkedAt: sysInsp.checkedAt } : {}),
        ...(sysInsp?.error ? { error: sysInsp.error } : {}),
      });

      for (const acc of configured.filter((a) => a.backendId === profile.id)) {
        const insp = accountInspections.get(acc.id);
        const loggingIn =
          loginProg?.accountId === acc.id &&
          (loginProg.phase === 'starting' ||
            loginProg.phase === 'waiting-browser' ||
            loginProg.phase === 'waiting-terminal' ||
            loginProg.phase === 'verifying');
        const resolvedLabel =
          isAutoAccountLabel(acc.label, profile.name) && insp?.identity && !insp.identity.includes('…')
            ? insp.identity
            : acc.label;
        items.push({
          id: acc.id,
          backendId: acc.backendId,
          label: resolvedLabel,
          ...(acc.isolateSessions ? { isolateSessions: true } : {}),
          ...(acc.region ? { region: acc.region } : {}),
          ...(acc.tags && acc.tags.length > 0 ? { tags: acc.tags } : {}),
          ...(acc.notes ? { notes: acc.notes } : {}),
          ...(acc.disabled ? { disabled: true } : {}),
          status: loggingIn ? 'logging-in' : (insp?.status ?? 'unknown'),
          ...(insp?.identity ? { identity: insp.identity } : {}),
          ...(insp?.plan ? { plan: insp.plan } : {}),
          ...(insp?.expiresAt !== undefined ? { expiresAt: insp.expiresAt } : {}),
          ...(insp?.hasSecret !== undefined ? { hasSecret: insp.hasSecret } : {}),
          ...(insp?.hasUsageCookie !== undefined ? { hasUsageCookie: insp.hasUsageCookie } : {}),
          ...(quotaEnabled && insp?.quota ? { quota: insp.quota } : {}),
          ...(insp?.checkedAt !== undefined ? { checkedAt: insp.checkedAt } : {}),
          createdAt: acc.createdAt,
          ...(insp?.error ? { error: insp.error } : {}),
        });
      }
    }

    return {
      items,
      channels,
      automation: accountAutomation,
      ...(loginProg ? { loginProgress: loginProg } : {}),
      ...(accountsChecking ? { checking: true } : {}),
      ...(refreshingAccountIds.size > 0 ? { refreshingIds: [...refreshingAccountIds] } : {}),
    };
  };

  const pushAccounts = (): void => {
    const payload = accountsState();
    if (active?.backend.controller.accountsChanged) {
      active.backend.controller.accountsChanged();
    } else {
      post({ type: 'accounts', payload });
    }
    for (const entry of allLiveManagedBackends()) {
      if (entry !== active) {
        entry.backend.controller.accountsChanged?.();
      }
    }
    pushBackends();
  };

  const resolveAntigravityCliCommand = async (profile: BackendProfile | undefined): Promise<string | undefined> => {
    if (!profile || profile.kind !== 'acp') return undefined;
    const cached = cachedExecutables.get(profile.id)?.command;
    if (cached) return cached;
    const acpEnv = processEnv(profile.env);
    const located = await locateExecutable(profile.command, {
      env: acpEnv,
      platform: process.platform,
      extraDirs: extraSearchDirsForCommand(profile.command, acpEnv, process.platform),
    });
    return located.kind === 'found' ? located.command : undefined;
  };

  const inspectOneAccount = async (
    backendId: string,
    accountId: string,
    account: AccountConfig | undefined,
    includeQuota = false,
  ): Promise<void> => {
    const effectiveIncludeQuota = includeQuota && isQuotaFetchEnabled();
    const activeAccountId = activeOfficialAccountId(backendId, readBackendChannels(), readProviders(), readAccounts());
    const isActiveSlot = activeAccountId === accountId;
    const lowerBackend = backendId.toLowerCase();
    let cliCommand: string | undefined;
    if (lowerBackend === 'antigravity' && effectiveIncludeQuota && isActiveSlot) {
      const canUseCli = isSystemAccountId(accountId)
        ? !lastActiveAntigravityAccountId || isSystemAccountId(lastActiveAntigravityAccountId)
        : lastActiveAntigravityAccountId === accountId;
      if (canUseCli) {
        const profile = profiles().find((p) => p.id === backendId);
        cliCommand = await resolveAntigravityCliCommand(profile);
      }
    }
    const res = await inspectOfficialAccount({
      backendId,
      accountId,
      ...(account ? { account } : {}),
      isActiveSlot,
      storageRoot,
      baseEnv: processEnv(),
      secrets: platform.secrets,
      includeQuota: effectiveIncludeQuota,
      getHttpProxy: () => platform.settings.getHttpProxy(),
      ...(cliCommand ? { cliCommand } : {}),
      ...(runtimeOptions.runAntigravityUsageCli ? { runAntigravityUsageCli: runtimeOptions.runAntigravityUsageCli } : {}),
    });
    const prev = accountInspections.get(accountId);
    // Antigravity 凭据托管在系统 Keyring / ADC 时，仅检查磁盘文件会误判为 unauthenticated；
    // 若此前已通过实时额度探测验证为 authenticated，非强制额度巡检绝不将其降级清空。
    if (
      lowerBackend === 'antigravity' &&
      isSystemAccountId(accountId) &&
      isActiveSlot &&
      !effectiveIncludeQuota &&
      res.status === 'unauthenticated' &&
      prev?.status === 'authenticated' &&
      prev.quota
    ) {
      return;
    }
    const mergedIdentity = res.identity ?? (!effectiveIncludeQuota && res.status === 'authenticated' ? prev?.identity : undefined);
    accountInspections.set(accountId, {
      ...res,
      ...(mergedIdentity ? { identity: mergedIdentity } : {}),
      ...(!effectiveIncludeQuota && isQuotaFetchEnabled() && prev?.quota && res.status === 'authenticated' ? { quota: prev.quota } : {}),
      checkedAt: Date.now(),
    });
    // 若用户新增账号时留空名称（使用自动占位名），登录识别出真实邮箱/用户名后自动回写，免去手动命名
    if (account && mergedIdentity && !mergedIdentity.includes('…')) {
      const profileName = profiles().find((p) => p.id === backendId)?.name ?? backendId;
      if (isAutoAccountLabel(account.label, profileName)) {
        const currentAccounts = readAccounts();
        const existingAcc = currentAccounts.find((a) => a.id === account.id);
        if (existingAcc && isAutoAccountLabel(existingAcc.label, profileName)) {
          const { accounts: renamed } = upsertAccountSetting(currentAccounts, {
            id: existingAcc.id,
            backendId: existingAcc.backendId,
            label: mergedIdentity,
            ...(existingAcc.isolateSessions ? { isolateSessions: true } : {}),
            ...(existingAcc.region ? { region: existingAcc.region } : {}),
          });
          await writeSetting(undefined, 'accounts', renamed);
        }
      }
    }
  };

  let evaluateAutoSwitchRef: (backendId?: string) => Promise<void> = async () => undefined;

  const refreshAccountInspections = async (options?: {
    readonly backendId?: string;
    readonly includeQuota?: boolean;
  }): Promise<void> => {
    accountsChecking = true;
    pushAccounts();
    try {
      const configured = readAccounts();
      const targets = options?.backendId
        ? profiles().filter((p) => p.id === options.backendId)
        : profiles();
      const jobs: Promise<void>[] = [];
      for (const p of targets) {
        const sysId = systemAccountId(p.id);
        jobs.push(inspectOneAccount(p.id, sysId, undefined, options?.includeQuota === true));
        for (const acc of configured.filter((a) => a.backendId === p.id)) {
          jobs.push(inspectOneAccount(p.id, acc.id, acc, options?.includeQuota === true));
        }
      }
      await Promise.all(jobs);
    } finally {
      accountsChecking = false;
      pushAccounts();
    }
    if (options?.includeQuota === true) {
      await evaluateAutoSwitchRef(options.backendId);
    }
  };

  const syncAccountAutoRefreshTimer = (): void => {
    if (accountAutoRefreshTimer) {
      clearInterval(accountAutoRefreshTimer);
      accountAutoRefreshTimer = undefined;
    }
    const mins = accountAutomation.autoRefreshIntervalMin;
    if (mins > 0) {
      accountAutoRefreshTimer = setInterval(() => {
        if (!accountsChecking) {
          void refreshAccountInspections({ includeQuota: isQuotaFetchEnabled() });
        }
      }, mins * 60_000);
      accountAutoRefreshTimer.unref?.();
    }
  };
  syncAccountAutoRefreshTimer();

  let syncManagedBackendsForChannelChange = (_targetBackendId?: string): void => undefined;

  const accountAuthFlow = new AccountAuthFlowManager({
    storageRoot: platform.storageRoot,
    workspacePath: () => workspacePath,
    processEnv: () => processEnv(),
    settingsGet: (k, def) => platform.settings.get(k, def),
    secrets: platform.secrets,
    openExternal: (url) => platform.openExternal(url),
    runInTerminal: (opts) => platform.runInTerminal(opts),
    log,
    onProgress: (progress: AccountLoginProgress | undefined) => {
      post({ type: 'accountLoginProgress', payload: progress });
      pushAccounts();
    },
    onComplete: async (accountId, backendId) => {
      const lowerBackend = backendId.toLowerCase();
      const currentBinding = channelFor(backendId);
      const activeId = currentBinding.mode === 'official' ? (currentBinding.accountId ?? systemAccountId(backendId)) : undefined;
      if (lowerBackend === 'antigravity') {
        lastActiveAntigravityAccountId = accountId;
        if (activeId && activeId !== accountId) {
          const restored = await switchAntigravityCredentialSlot({
            targetAccountId: activeId,
            previousAccountId: accountId,
            secrets: platform.secrets,
            env: processEnv(),
          });
          if (restored.activated) lastActiveAntigravityAccountId = activeId;
        }
      } else if (lowerBackend === 'codebuddy') {
        lastActiveCodebuddyAccountId = accountId;
        if (activeId && activeId !== accountId) {
          const restored = await switchCodebuddyCredentialSlot({
            targetAccountId: activeId,
            previousAccountId: accountId,
            secrets: platform.secrets,
            env: processEnv(),
          });
          if (restored.activated) lastActiveCodebuddyAccountId = activeId;
        }
      }
      clearQuotaCacheFor(quotaProviderFor(profiles().find((p) => p.id === backendId)));
      const acc = readAccounts().find((a) => a.id === accountId);
      await inspectOneAccount(backendId, accountId, acc, true);
      bumpAccountRevision(backendId);
      if (activeId === accountId) {
        syncManagedBackendsForChannelChange(backendId);
      }
      pushAccounts();
      post({ type: 'toast', payload: { level: 'info', text: t('account.loginSucceeded') } });
    },
  });

  let gatewayLogTimer: ReturnType<typeof setTimeout> | undefined;
  let scheduleGatewayLogPush = (): void => undefined;

  const providerProxy = new ProviderProxy({
    getProvider: (id) => readProviders().find((p) => p.id === id),
    getApiKey: async (id) => {
      const cached = apiKeyCache.get(id);
      if (cached !== undefined) return cached;
      const stored = (await platform.secrets.get(providerSecretKey(id)))?.trim();
      if (stored) {
        apiKeyCache.set(id, stored);
        providerHasKey.add(id);
      }
      return stored;
    },
    getSelectedModel: (id, scope) => scopedProviderModels.resolve(id, scope),
    isProtocolGatewayEnabled: readProtocolGatewayEnabled,
    getHttpProxy: () => platform.settings.getHttpProxy(),
    log,
    onLogChange: () => scheduleGatewayLogPush(),
  });

  const providersState = (): ProvidersState =>
    buildProvidersState(readProviders(), providerHasKey, {
      protocolGatewayEnabled: readProtocolGatewayEnabled(),
      ...(providerProxy.origin ? { protocolGatewayOrigin: providerProxy.origin } : {}),
      gatewayLogs: providerProxy.getLogs(),
    });

  const pushProviders = (): void => {
    if (active?.backend.controller.providersChanged) {
      active.backend.controller.providersChanged();
    } else {
      post({ type: 'providers', payload: providersState() });
    }
    for (const entry of allLiveManagedBackends()) {
      if (entry !== active) {
        entry.backend.controller.providersChanged?.();
      }
    }
    hub?.schedulePush();
  };

  scheduleGatewayLogPush = (): void => {
    if (gatewayLogTimer) return;
    gatewayLogTimer = setTimeout(() => {
      gatewayLogTimer = undefined;
      pushProviders();
    }, 30);
    gatewayLogTimer.unref?.();
  };

  if (readProtocolGatewayEnabled()) {
    void providerProxy
      .ensureStarted()
      .then(() => pushProviders())
      .catch((err: unknown) => log(`启动本地协议转换网关失败：${String(err)}`));
  }

  const refreshProviderSecretFlags = async (): Promise<void> => {
    const list = readProviders();
    await Promise.all(
      list.map(async (p) => {
        const val = (await platform.secrets.get(providerSecretKey(p.id)))?.trim();
        if (val) {
          apiKeyCache.set(p.id, val);
          providerHasKey.add(p.id);
        } else {
          apiKeyCache.delete(p.id);
          providerHasKey.delete(p.id);
        }
      }),
    );
  };
  void refreshProviderSecretFlags().then(() => pushProviders());

  disposers.push(
    platform.secrets.onDidChange((changedKey) => {
      void (async () => {
        for (const p of readProviders()) {
          if (changedKey === providerSecretKey(p.id)) {
            const val = (await platform.secrets.get(changedKey))?.trim();
            if (val) {
              apiKeyCache.set(p.id, val);
              providerHasKey.add(p.id);
            } else {
              apiKeyCache.delete(p.id);
              providerHasKey.delete(p.id);
            }
            pushProviders();
          }
        }
      })();
    }),
  );

  // ---- 扩展模块（Agent Skills 与统一 MCP 服务器管理） ----
  const storageRoot = platform.storageRoot;
  let installedSkills: InstalledSkillView[] = [];
  const skillBusy = new Map<string, 'updating' | 'removing'>();
  let skillsInstalling = false;
  let skillsScanning = false;
  let skillsScanned:
    | { readonly repoUrl: string; readonly ref?: string; readonly skills: readonly DiscoveredGitSkill[] }
    | undefined;
  let skillsScanningImport = false;
  let skillImportCandidates: readonly SkillImportCandidate[] | undefined;
  let skillScannedSources: readonly string[] | undefined;
  let skillsError: string | undefined;

  const readMcpServers = () => parseMcpServersSetting(platform.settings.get<unknown>('mcpServers', []));
  const readEffectiveMcpServers = (): readonly McpServerConfig[] => {
    const userServers = readMcpServers();
    if (!browserManager.isAiEnabled() || !browserMcpServer.url) return userServers;
    const allAgents = profiles().map((p) => p.id);
    return [
      ...userServers,
      buildBuiltinBrowserMcpConfig({
        mcpUrl: browserMcpServer.url,
        token: browserMcpServer.token,
        ...(browserMcpBridgePath ? { bridgeScriptPath: browserMcpBridgePath } : {}),
        agents: allAgents,
      }),
    ];
  };
  let mcpScanningImport = false;
  let mcpImportCandidates: readonly McpImportCandidate[] | undefined;
  let mcpScannedSources: readonly string[] | undefined;
  let skillMarket: SkillMarketState | undefined;
  let skillMarketSeq = 0;
  let mcpMarket: McpMarketState | undefined;
  let mcpMarketSeq = 0;
  const mcpStatuses = new Map<string, McpServerStatusView>();
  const mcpProbeSeq = new Map<string, number>();
  const mcpOAuthStore = new McpOAuthStore(platform.secrets);
  let mcpOAuthRevision = 0;
  let mcpOAuthProgress:
    | {
        readonly serverId: string;
        readonly phase: 'discovering' | 'waiting_browser' | 'exchanging' | 'done' | 'error';
        readonly authUrl?: string;
        readonly error?: string;
      }
    | undefined;
  let activeMcpOAuth: { readonly serverId: string; readonly handle: LoopbackMcpOAuthHandle } | undefined;
  const resolveMcpServersForLaunch = async (): Promise<readonly McpServerConfig[]> => {
    const fetchImpl = runtimeOptions.fetchImpl ?? createProxyAwareFetch(() => platform.settings.getHttpProxy());
    return mcpOAuthStore.applyToServers(readEffectiveMcpServers(), fetchImpl);
  };
  void mcpOAuthStore
    .hydrateSummaries(readMcpServers().map((s) => s.id))
    .then(() => {
      pushExtensions();
    })
    .catch(() => undefined);

  const extensionsState = (): ExtensionsState => {
    const servers = readMcpServers();
    const validIds = new Set(servers.map((s) => s.id));
    const statuses: Record<string, McpServerStatusView> = {};
    for (const s of servers) {
      const existing = mcpStatuses.get(s.id);
      const oauth = mcpOAuthStore.getSummary(s.id);
      if (existing || oauth) {
        statuses[s.id] = {
          ...(existing ?? { status: 'idle' }),
          ...(oauth
            ? {
                oauthAuthorized: true,
                ...(oauth.expiresAt !== undefined ? { oauthExpiresAt: oauth.expiresAt } : {}),
                ...(oauth.scope ? { oauthScope: oauth.scope } : {}),
              }
            : {}),
        };
      }
    }
    for (const [id, status] of mcpStatuses.entries()) {
      if (validIds.has(id) && !statuses[id]) statuses[id] = status;
    }
    return {
      skills: {
        items: installedSkills.map((s) => {
          const busy = skillBusy.get(s.id);
          return busy ? { ...s, busy } : s;
        }),
        ...(skillsInstalling ? { installing: true } : {}),
        ...(skillsScanning ? { scanning: true } : {}),
        ...(skillsScanned ? { scanned: skillsScanned } : {}),
        ...(skillsScanningImport ? { scanningImport: true } : {}),
        ...(skillImportCandidates !== undefined ? { importCandidates: skillImportCandidates } : {}),
        ...(skillScannedSources !== undefined ? { scannedSources: skillScannedSources } : {}),
        ...(skillMarket ? { market: skillMarket } : {}),
        ...(skillsError ? { error: skillsError } : {}),
      },
      mcp: {
        servers,
        ...(Object.keys(statuses).length > 0 ? { statuses } : {}),
        ...(mcpOAuthProgress ? { oauthProgress: mcpOAuthProgress } : {}),
        ...(mcpScanningImport ? { scanningImport: true } : {}),
        ...(mcpImportCandidates !== undefined ? { importCandidates: mcpImportCandidates } : {}),
        ...(mcpScannedSources !== undefined ? { scannedSources: mcpScannedSources } : {}),
        ...(mcpMarket ? { market: mcpMarket } : {}),
      },
    };
  };

  const MCP_PROBE_CONCURRENCY = 4;

  const probeOneMcpServer = async (server: McpServerConfig): Promise<void> => {
    const seq = (mcpProbeSeq.get(server.id) ?? 0) + 1;
    mcpProbeSeq.set(server.id, seq);
    const prev = mcpStatuses.get(server.id);
    mcpStatuses.set(server.id, {
      ...(prev?.tools ? { tools: prev.tools } : {}),
      ...(prev?.serverInfo ? { serverInfo: prev.serverInfo } : {}),
      status: 'connecting',
    });
    pushExtensions();
    if (server.transport === 'stdio' && !platform.isWorkspaceTrusted()) {
      if (mcpProbeSeq.get(server.id) !== seq) return;
      mcpStatuses.set(server.id, {
        status: 'error',
        error: t('mcp.probeUntrusted'),
        checkedAt: Date.now(),
      });
      pushExtensions();
      return;
    }
    const fetchImpl = runtimeOptions.fetchImpl ?? createProxyAwareFetch(() => platform.settings.getHttpProxy());
    const [effectiveServer] = await mcpOAuthStore.applyToServers([server], fetchImpl);
    const res = await probeMcpServer(effectiveServer ?? server, {
      fetchImpl,
      cwd: workspacePath,
      env: processEnv(),
    });
    if (mcpProbeSeq.get(server.id) !== seq) return;
    mcpStatuses.set(server.id, res);
    pushExtensions();
  };

  const probeMcpServerBatch = (servers: readonly McpServerConfig[]): void => {
    const queue = servers.filter((s) => s.enabled && mcpStatuses.get(s.id)?.status !== 'connecting');
    if (queue.length === 0) return;
    let cursor = 0;
    const workerCount = Math.min(MCP_PROBE_CONCURRENCY, queue.length);
    for (let i = 0; i < workerCount; i += 1) {
      void (async () => {
        while (cursor < queue.length) {
          const next = queue[cursor++];
          if (!next) break;
          await probeOneMcpServer(next);
        }
      })();
    }
  };

  const pushExtensions = (): void => {
    if (active?.backend.controller.extensionsChanged) {
      active.backend.controller.extensionsChanged();
    } else {
      post({ type: 'extensions', payload: extensionsState() });
    }
    for (const entry of allLiveManagedBackends()) {
      if (entry !== active) {
        entry.backend.controller.extensionsChanged?.();
      }
    }
  };

  let checking: Promise<void> | undefined;
  let checkDirty = false;
  const checkAvailability = (): Promise<void> => {
    checkDirty = true;
    return (checking ??= (async () => {
      while (checkDirty) {
        checkDirty = false;
        const osPlatform = process.platform;
        const dshPath = platform.settings.get<string>('dsh.path', '');
        const zcodePath = platform.settings.get<string>('zcode.path', '');
        const claudePath = platform.settings.get<string>('claude.path', '');
        const piPath = platform.settings.get<string>('pi.path', '');
        const codexPath = platform.settings.get<string>('codex.path', '');
        const codebuddyPath = platform.settings.get<string>('codebuddy.path', '');
        const detected = await detectNodeEnv({ env: processEnv(), platform: osPlatform });
        nodeEnv = detected.state;
        npmCommand = detected.npmCommand;
        npmGlobalBin = detected.npmGlobalBin;
        setNpmGlobalBin(npmGlobalBin);

        const npmPackages = npmCommand ? await listNpmGlobalPackages(npmCommand, processEnv(), osPlatform) : {};

        await Promise.all(
          profiles().map(async (p) => {
            const cmdSpec = commandSpecForProfile(p, dshPath, zcodePath, claudePath, piPath, codexPath, codebuddyPath);
            let isAvailable = false;
            let resolvedTarget: string | undefined;
            let isZcodeScript = false;

            if (p.kind === 'dsh') {
              const located = await locateDsh({ configuredPath: dshPath, env: processEnv(), platform: osPlatform });
              if (located.kind === 'found') {
                isAvailable = true;
                resolvedTarget = located.command;
              }
            } else if (p.kind === 'zcode') {
              const located = await locateZcode({
                configuredPath: zcodePath,
                env: processEnv(),
                platform: osPlatform,
                fallbackNodePath: process.execPath,
              });
              if (located.kind === 'found') {
                isAvailable = true;
                resolvedTarget = located.targetPath;
                isZcodeScript = located.scriptArgs.length > 0;
              }
            } else if (p.kind === 'claude') {
              const located = await locateClaude({
                configuredPath: claudePath,
                env: processEnv(),
                platform: osPlatform,
              });
              if (located.kind === 'found') {
                isAvailable = true;
                resolvedTarget = located.command;
              }
            } else if (p.kind === 'pi') {
              const located = await locatePi({
                configuredPath: piPath,
                env: processEnv(),
                platform: osPlatform,
              });
              if (located.kind === 'found') {
                isAvailable = true;
                resolvedTarget = located.command;
              }
            } else if (p.kind === 'codex') {
              const located = await locateCodex({
                configuredPath: codexPath,
                env: processEnv(),
                platform: osPlatform,
              });
              if (located.kind === 'found') {
                isAvailable = true;
                resolvedTarget = located.command;
              }
            } else if (p.kind === 'codebuddy') {
              const located = await locateCodebuddy({
                configuredPath: codebuddyPath,
                env: processEnv(),
                platform: osPlatform,
              });
              if (located.kind === 'found') {
                isAvailable = true;
                resolvedTarget = located.command;
              }
            } else {
              const acpEnv = processEnv(p.env);
              const located = await locateExecutable(p.command, {
                env: acpEnv,
                platform: osPlatform,
                extraDirs: extraSearchDirsForCommand(p.command, acpEnv, osPlatform),
              });
              if (located.kind === 'found') {
                isAvailable = true;
                resolvedTarget = located.command;
              }
            }

            availability.set(p.id, isAvailable);
            const pkg = npmPackageFor(p.id);
            if (isAvailable && pkg) {
              const owned = await checkNpmOwnership({
                packageName: pkg,
                installedPackages: npmPackages,
                ...(resolvedTarget ? { executable: resolvedTarget } : {}),
                ...(npmGlobalBin ? { npmGlobalBin } : {}),
                platform: osPlatform,
              });
              npmOwnership.set(p.id, owned);
            } else {
              npmOwnership.delete(p.id);
            }
            let version = pkg
              ? (npmPackages[pkg] ?? (p.id === 'pi' ? npmPackages['@mariozechner/pi-coding-agent'] : undefined))
              : undefined;
            if (
              !version &&
              isAvailable &&
              resolvedTarget &&
              (p.kind === 'dsh' ||
                p.kind === 'claude' ||
                p.kind === 'pi' ||
                p.kind === 'codex' ||
                p.kind === 'codebuddy' ||
                p.id === 'antigravity' ||
                (p.kind === 'zcode' && !isZcodeScript))
            ) {
              version = await probeCommandVersion(
                resolvedTarget,
                p.kind === 'acp' ? processEnv(p.env) : processEnv(),
                osPlatform,
              );
            }
            if (version) installedVersions.set(p.id, version);
            else installedVersions.delete(p.id);

            if (isAvailable && resolvedTarget) {
              const statMeta =
                p.kind === 'zcode'
                  ? await verifyZcodeTarget(resolvedTarget, osPlatform)
                  : await verifyExecutableFile(resolvedTarget, osPlatform);
              const mergedVer = version ?? cachedExecutables.get(p.id)?.version;
              cachedExecutables.set(p.id, {
                commandSpec: cmdSpec,
                command: resolvedTarget,
                ...(mergedVer ? { version: mergedVer } : {}),
                ...(statMeta ? { mtimeMs: statMeta.mtimeMs, size: statMeta.size } : {}),
              });
            } else {
              cachedExecutables.delete(p.id);
            }
          }),
        );
        persistEnvCache();
        pushBackends();
        if (
          isAnyClientVisible() &&
          active?.backend.currentStatus().kind === 'notInstalled' &&
          availability.get(active.backend.profile.id) === true
        ) {
          active.backend.start();
        }
      }
    })()
      .catch((error: unknown) => log(`检查底层是否安装失败：${String(error)}`))
      .finally(() => {
        checking = undefined;
      }));
  };

  const updateStatusBar = (): void => {
    const fallbackName = profiles().find((p) => p.id === targetBackendId)?.name ?? CLAUDE_PROFILE.name;
    const backendName = active?.backend.profile.name ?? fallbackName;
    const status: RuntimeStatus = active?.backend.currentStatus() ?? { kind: 'idle' };
    platform.onStatusUpdate({
      backendName,
      status,
      ...(active?.modelLabel ? { modelLabel: active.modelLabel } : {}),
      ...(remoteBridgeBox.current
        ? {
            remote: {
              enabled: remoteBridgeBox.current.isEnabled,
              running: remoteBridgeBox.current.isRunning,
              connectedClients: clientHub.remoteClientCount(),
            },
          }
        : {}),
    });
  };
  updateStatusBarRef = updateStatusBar;

  const writeSetting = async (sub: string | undefined, key: string, value: unknown): Promise<void> => {
    const fullKey = sub ? `${sub}.${key}` : key;
    await platform.settings.update(fullKey, value);
  };

  const applyAppearancePatch = async (
    patch: Extract<WebviewToHost, { type: 'setAppearance' }>['payload'],
  ): Promise<void> => {
    for (const [key, value] of Object.entries(patch) as [string, number | string | boolean | null | undefined][]) {
      if (value === undefined) continue;
      const cleared =
        value === null ||
        value === '' ||
        (key === 'theme' && value === 'dark') ||
        (key === 'preset' && value === 'default') ||
        (key === 'highContrast' && value === false) ||
        (key === 'paragraphSpacing' && typeof value === 'number' && value < 0) ||
        (key !== 'paragraphSpacing' && typeof value === 'number' && value <= 0);
      await writeSetting('ui', key, cleared ? undefined : value);
    }
  };

  const applyPreferencesPatch = async (
    patch: Extract<WebviewToHost, { type: 'setPreferences' }>['payload'],
  ): Promise<void> => {
    if (patch.language !== undefined) {
      await writeSetting('ui', 'language', patch.language === 'auto' ? undefined : patch.language);
    }
    if (patch.includeActiveEditor !== undefined) {
      await writeSetting('context', 'includeActiveEditor', patch.includeActiveEditor);
    }
    if (patch.showTurnChanges !== undefined) {
      await writeSetting('ui', 'showTurnChanges', patch.showTurnChanges);
    }
    if (patch.fetchQuota !== undefined) {
      await writeSetting('quota', 'enabled', patch.fetchQuota);
      if (!patch.fetchQuota) {
        for (const [accId, insp] of accountInspections.entries()) {
          if (insp.quota) {
            const { quota: _dropped, ...rest } = insp;
            accountInspections.set(accId, rest);
          }
        }
        pushAccounts();
      }
    }
    if (patch.sessionExpirationDays !== undefined) {
      const normalized = normalizeSessionExpirationDays(patch.sessionExpirationDays);
      await writeSetting(
        'sessions',
        'expirationDays',
        normalized === DEFAULT_SESSION_EXPIRATION_DAYS ? undefined : normalized,
      );
    }
    if (patch.schedulePermission !== undefined) {
      await writeSetting(
        'schedules',
        'permission',
        patch.schedulePermission === 'danger-full-access' ? undefined : patch.schedulePermission,
      );
    }
    if (patch.notifications) {
      for (const [key, value] of Object.entries(patch.notifications)) {
        if (value !== undefined) await writeSetting('notifications', key, value);
      }
    }
    if (patch.advanced) {
      if (patch.advanced.dshPath !== undefined) {
        await writeSetting('dsh', 'path', patch.advanced.dshPath.trim() || undefined);
      }
      if (patch.advanced.dshProfile !== undefined) {
        const trimmed = patch.advanced.dshProfile.trim();
        const normalized = trimmed ? safeProfile(trimmed) : 'web';
        await writeSetting('dsh', 'profile', normalized === 'web' ? undefined : normalized);
      }
      if (patch.advanced.zcodePath !== undefined) {
        await writeSetting('zcode', 'path', patch.advanced.zcodePath.trim() || undefined);
      }
      if (patch.advanced.claudePath !== undefined) {
        await writeSetting('claude', 'path', patch.advanced.claudePath.trim() || undefined);
      }
      if (patch.advanced.piPath !== undefined) {
        await writeSetting('pi', 'path', patch.advanced.piPath.trim() || undefined);
      }
      if (patch.advanced.codexPath !== undefined) {
        await writeSetting('codex', 'path', patch.advanced.codexPath.trim() || undefined);
      }
      if (patch.advanced.codebuddyPath !== undefined) {
        await writeSetting('codebuddy', 'path', patch.advanced.codebuddyPath.trim() || undefined);
      }
      if (patch.advanced.backendTrace !== undefined) {
        await writeSetting(undefined, 'backendTrace', patch.advanced.backendTrace);
      }
    }
    if (patch.chatCommands !== undefined) {
      await writeSetting(undefined, 'chatCommands', patch.chatCommands.length > 0 ? patch.chatCommands : undefined);
    }
  };

  const idleSnapshot = (): HostSnapshot => ({
    hostKind: platform.hostKind,
    runtime: backendBusy.has(targetBackendId) ? { kind: 'starting' } : { kind: 'idle' },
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
    commands: [],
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
    browser: browserManager.getState(),
  });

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

  const postForBackend = (backendId: string, message: HostToWebview, sourceEntry?: ManagedBackend): void => {
    const isSourceActive = sourceEntry !== undefined ? active === sourceEntry : active?.backend.profile.id === backendId;
    if (message.type === 'tabs') {
      syncUnifiedTabsFromBackendTabs(backendId, message.payload, sourceEntry);
      pushUnifiedTabs();
      return;
    }
    if (message.type === 'snapshot') {
      if (isSourceActive) {
        const patched = withUnifiedTabs(message.payload);
        lastPostedTabsJson = JSON.stringify(patched.tabs);
        post({ type: 'snapshot', payload: patched });
        const sid = patched.session.id;
        if (sid) {
          const ck = checkpointKey(backendId, sid);
          const boundCwd = sourceEntry?.workspacePath ?? active?.workspacePath ?? workspacePath;
          if (!sessionBoundWorkspace.has(ck)) sessionBoundWorkspace.set(ck, boundCwd);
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
        post({
          type: 'session',
          backendId,
          ...(message.sessionKey !== undefined ? { sessionKey: message.sessionKey } : sid ? { sessionKey: sid } : {}),
          payload: {
            ...message.payload,
            channel: sessionChannel,
            ...(ckpts && ckpts.length > 0 ? { checkpoints: ckpts } : {}),
            ...(curTab?.worktreePath ? { worktreePath: curTab.worktreePath } : {}),
            ...(curTab?.worktreeBranch ? { worktreeBranch: curTab.worktreeBranch } : {}),
          },
        });
        if (sid && ck) {
          const boundCwd = sourceEntry?.workspacePath ?? active?.workspacePath ?? workspacePath;
          if (!sessionBoundWorkspace.has(ck)) sessionBoundWorkspace.set(ck, boundCwd);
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
      if (
        message.type === 'models' ||
        message.type === 'interactions' ||
        message.type === 'permissions' ||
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

  const hostFor = (profile: BackendProfile, getEntry?: () => ManagedBackend | undefined): BackendHost => {
    const resolveEntry = (): ManagedBackend | undefined => getEntry?.() ?? managedBackends.get(profile.id);
    const isThisActive = (): boolean => {
      const entry = resolveEntry();
      return entry !== undefined ? active === entry : active?.backend.profile.id === profile.id;
    };
    return {
    globalState: platform.globalState,
    workspaceState: platform.workspaceState,
    storageRoot,
    extensionVersion: platform.extensionVersion,
    settings: platform.settings,
    isWorkspaceTrusted: () => platform.isWorkspaceTrusted(),
    processEnv,
    openExternal: (url) => platform.openExternal(url),
    resolveExternalOrigin: (origin) => platform.resolveExternalOrigin(origin),
    writeClipboard: (text) => platform.writeClipboard(text),
    showMessage: (level, message, actions) => platform.showMessage(level, message, actions),
    pickQuickItem: (items, options) => platform.pickQuickItem(items, options),
    withCancellableProgress: (title, task) => platform.withCancellableProgress(title, task),
    log,
    runtimeLog,
    workspacePath: () => resolveEntry()?.workspacePath ?? workspacePath,
    stateKey: (name) => {
      const targetWs = resolveEntry()?.workspacePath ?? workspacePath;
      return folders().length > 1 || targetWs !== defaultWorkspacePath() ? `${name}:${targetWs}` : name;
    },
    onStatus: (nextStatus) => {
      if (isThisActive()) {
        updateStatusBar();
      }
      const entry = resolveEntry();
      const sessionId = entry?.lastObservedSessionId;
      const agentName = profile.name;
      const notifier = notifierFor(profile.id);
      if (nextStatus.kind === 'failed') {
        notifier.observeRuntimeExit({
          kind: nextStatus.kind,
          message: nextStatus.message,
          ...(sessionId ? { sessionId } : {}),
          text: t('notify.unexpectedExit', agentName, nextStatus.message),
        });
      } else if (nextStatus.kind === 'reconnecting') {
        notifier.observeRuntimeExit({
          kind: nextStatus.kind,
          message: 'reconnecting',
          ...(sessionId ? { sessionId } : {}),
          text: t('notify.unexpectedExit', agentName, t('status.reconnecting', agentName)),
        });
      } else if (nextStatus.kind === 'connected') {
        notifier.observeRuntimeExit({ kind: nextStatus.kind, text: '' });
      }
      pushBackends();
    },
    controllerOptions: () => ({
      workbench: mobileAwareWorkbench,
      includeActiveEditor: () => platform.settings.get<boolean>('context.includeActiveEditor', true),
      post: (message) => postForBackend(profile.id, message, resolveEntry()),
      isVisible: () => isAnyClientVisible() && isThisActive(),
      log,
      folderLabel: () => {
        const targetWs = resolveEntry()?.workspacePath ?? workspacePath;
        return folders().length > 1 ? folders().find((f) => (normalizeProjectPath(f.path) || f.path) === targetWs)?.name : undefined;
      },
      selectFolder: () => void selectFolderCommand(),
      openExternal: openExternalVoid,
      showLogs: () => platform.showLogs(),
      appearance: readAppearance,
      preferences: readPreferences,
      backends: backendsState,
      providers: providersState,
      accounts: accountsState,
      projects: projectsState,
      extensions: extensionsState,
      runtimeMcpServers: readEffectiveMcpServers,
      showTurnChanges: () => platform.settings.get<boolean>('ui.showTurnChanges', false),
      openSettings: () => platform.openHostSettings(),
      setAppearance: applyAppearancePatch,
      setPreferences: applyPreferencesPatch,
      pickFiles: (kind?: FilePickKind) => {
        const selectFolders = kind === 'folders';
        return platform.pickOpenDialog({
          canSelectMany: true,
          canSelectFiles: !selectFolders,
          canSelectFolders: selectFolders,
          defaultPath: resolveEntry()?.workspacePath ?? workspacePath,
          title: t(selectFolders ? 'files.pickFoldersTitle' : 'files.pickFilesTitle'),
        });
      },
      onSessionObserve: (obs) => {
        const entry = resolveEntry();
        if (entry && obs.sessionId) entry.lastObservedSessionId = obs.sessionId;
        if (!suppressTabSync && isThisActive() && obs.sessionId && unifiedTabsRestored) {
          const cur = unifiedTabs.current;
          if (cur && cur.backendId === profile.id && !cur.sessionId) {
            sessionChannels.commitDraftToSession(profile.id, obs.sessionId, cur.key, channelFor(profile.id));
            unifiedTabs.bindCurrentSession(
              profile.id,
              obs.sessionId,
              obs.title && obs.title !== t('session.new') ? obs.title : undefined,
              entry?.workspacePath ?? workspacePath,
            );
          }
        }
        if (obs.sessionId && obs.title && obs.title !== t('session.new')) {
          unifiedTabs.updateCachedTitle(profile.id, obs.sessionId, obs.title);
        }
        notifierFor(profile.id).observeSession({
          ...obs,
          agentName: profile.name,
          format: {
            attention: (agent, title) => t('notify.attention', agent, title),
            turnComplete: (agent, title) => t('notify.turnComplete', agent, title),
            scheduledComplete: (title) => t('notify.scheduledComplete', title),
          },
        });
        const prevRunning = lastBackendRunning.get(profile.id) ?? false;
        const anyRunning = obs.running || allManagedForBackend(profile.id).some((item) => isBackendRunningTurn(item));
        const sessionKey = obs.sessionId ? `${profile.id}\u0000${obs.sessionId}` : undefined;
        const prevSessionRunning = sessionKey ? runningSessionKeys.has(sessionKey) : false;
        if (sessionKey) {
          if (obs.running) runningSessionKeys.add(sessionKey);
          else runningSessionKeys.delete(sessionKey);
        }
        if (prevRunning !== anyRunning) {
          lastBackendRunning.set(profile.id, anyRunning);
          pushBackends();
        }
        // 跨底层多回合 Git 检查点（P0-3）：仅在该会话自身从运行态结束时自动快照其绑定工作区到隐藏 ref
        if (obs.sessionId) {
          const ck = checkpointKey(profile.id, obs.sessionId);
          if (!sessionBoundWorkspace.has(ck)) {
            const matchedTab = unifiedTabs.items.find(
              (tab) => tab.backendId === profile.id && tab.sessionId === obs.sessionId,
            );
            sessionBoundWorkspace.set(
              ck,
              matchedTab?.worktreePath ?? matchedTab?.projectPath ?? entry?.workspacePath ?? workspacePath,
            );
          }
        }
        if (prevSessionRunning && !obs.running && obs.sessionId) {
          const snap = entry?.backend.controller.peekSnapshot?.() ?? entry?.backend.controller.snapshot();
          const turnCount = snap ? (snap.session.turns ?? deriveTurns(snap.items, false)).length : 0;
          const targetCwd =
            sessionBoundWorkspace.get(checkpointKey(profile.id, obs.sessionId)) ??
            entry?.workspacePath ??
            workspacePath;
          if (turnCount > 0) {
            void captureTurnCheckpoint(targetCwd, obs.sessionId, turnCount).then((ok) => {
              if (ok) void refreshSessionCheckpoints(targetCwd, profile.id, obs.sessionId);
            });
          }
          // 回合结束后智能体可能切换了分支、提交了代码或改动了文件，同步刷新源码控制状态
          hub?.checkGitStateNow({ forceRefresh: true });
        }
        pushUnifiedTabs();
        hub?.observeSession(obs, profile.id);
      },
      onSessionRekey: (oldSessionId, newSessionId) => {
        const oldCk = checkpointKey(profile.id, oldSessionId);
        const newCk = checkpointKey(profile.id, newSessionId);
        const boundCwd = sessionBoundWorkspace.get(oldCk);
        if (boundCwd) {
          sessionBoundWorkspace.set(newCk, boundCwd);
          sessionBoundWorkspace.delete(oldCk);
        }
        const prevCkpts = checkpointsBySession.get(oldCk);
        if (prevCkpts) {
          checkpointsBySession.set(newCk, prevCkpts);
          checkpointsBySession.delete(oldCk);
        }
        sessionChannels.rekeySession(profile.id, oldSessionId, newSessionId);
        scopedProviderModels.rekeySession(profile.id, oldSessionId, newSessionId);
        if (unifiedTabs.rekeySession(profile.id, oldSessionId, newSessionId)) {
          pushUnifiedTabs();
        }
      },
      isHiddenSession: (sessionId) => hub?.isHiddenSession(sessionId, profile.id) ?? false,
      workbenchState: () => {
        if (!hub || buildingWorkbenchState) return emptyWorkbenchState();
        buildingWorkbenchState = true;
        try {
          return hub.state();
        } finally {
          buildingWorkbenchState = false;
        }
      },
      onModelChange: (label) => {
        const entry = resolveEntry();
        if (entry) entry.modelLabel = label;
        if (isThisActive()) {
          updateStatusBar();
        }
        // 会话列表按会话展示模型，模型切换后让 Hub 立即同步注册表并推送
        hub?.schedulePush();
      },
    }),
    getCachedExecutable: (profileId, commandSpec) => {
      const entry = cachedExecutables.get(profileId);
      if (!entry || entry.commandSpec !== commandSpec) return undefined;
      if (inWsl && isAutoDetectedCommandSpec(entry.commandSpec) && isWslWindowsPath(entry.command)) {
        cachedExecutables.delete(profileId);
        persistEnvCache();
        return undefined;
      }
      return {
        command: entry.command,
        ...(entry.version ? { version: entry.version } : {}),
        ...(entry.mtimeMs !== undefined ? { mtimeMs: entry.mtimeMs } : {}),
        ...(entry.size !== undefined ? { size: entry.size } : {}),
      };
    },
    setCachedExecutable: (profileId, commandSpec, resolved) => {
      if (!resolved) {
        const hadExec = cachedExecutables.delete(profileId);
        const wasAvail = availability.get(profileId);
        availability.set(profileId, false);
        if (hadExec || wasAvail !== false) {
          persistEnvCache();
          pushBackends();
        }
        return;
      }
      const prev = cachedExecutables.get(profileId);
      const mergedVer = resolved.version ?? prev?.version;
      cachedExecutables.set(profileId, {
        commandSpec,
        command: resolved.command,
        ...(mergedVer ? { version: mergedVer } : {}),
        ...(resolved.mtimeMs !== undefined ? { mtimeMs: resolved.mtimeMs } : {}),
        ...(resolved.size !== undefined ? { size: resolved.size } : {}),
      });
      availability.set(profileId, true);
      if (resolved.version && !installedVersions.has(profileId)) {
        installedVersions.set(profileId, resolved.version);
      }
      persistEnvCache();
      pushBackends();
    },
    boundProvider: (backendId, sessionId) => {
      const pinned = resolveEntry()?.pinnedChannel;
      if (pinned) {
        return pinned.mode === 'provider' ? readProviders().find((p) => p.id === pinned.providerId) : undefined;
      }
      return effectiveProviderFor(backendId, sessionId);
    },
    resolveAccountConfigDir: (backendId, sessionId) => {
      const binding = resolveEntry()?.pinnedChannel ?? effectiveChannelFor(backendId, sessionId);
      if (binding.mode !== 'official') return undefined;
      const accountId = binding.accountId ?? systemAccountId(backendId);
      if (isSystemAccountId(accountId)) return undefined;
      const lower = backendId.toLowerCase();
      if (lower === 'claude' || lower === 'codebuddy' || lower === 'codex' || lower === 'pi' || lower === 'oh-my-pi') {
        return accountIsolationDir(storageRoot, backendId, accountId);
      }
      return undefined;
    },
    prepareAccountLaunch: async (backendId, baseEnv, sessionId) => {
      const binding = resolveEntry()?.pinnedChannel ?? effectiveChannelFor(backendId, sessionId);
      if (binding.mode !== 'official') return undefined;
      const accountId = binding.accountId ?? systemAccountId(backendId);
      const acc = isSystemAccountId(accountId) ? undefined : readAccounts().find((a) => a.id === accountId);
      const lowerBackend = backendId.toLowerCase();
      const prevSlotOwner = currentSlotOwner(backendId);
      const patch = await prepareAccountLaunchPatch({
        backendId,
        accountId,
        ...(acc ? { account: acc } : {}),
        storageRoot,
        baseEnv,
        secrets: platform.secrets,
        activateSlot: lowerBackend === 'antigravity' || lowerBackend === 'codebuddy',
        ...(prevSlotOwner ? { previousAccountId: prevSlotOwner } : {}),
      });
      if (lowerBackend === 'antigravity') {
        lastActiveAntigravityAccountId = accountId;
      } else if (lowerBackend === 'codebuddy') {
        lastActiveCodebuddyAccountId = accountId;
      }
      return patch;
    },
    ensureProviderProxy: async (scope) => {
      const hadOrigin = Boolean(providerProxy.origin);
      const origin = await providerProxy.ensureStarted();
      if (!hadOrigin && readProtocolGatewayEnabled()) {
        pushProviders();
      }
      const token = scope?.trim() ? providerProxy.issueScopeToken(scope.trim()) : providerProxy.token;
      return {
        origin,
        token,
      };
    },
    isProtocolGatewayEnabled: readProtocolGatewayEnabled,
    onProviderModelSelected: (providerId, model, scope) => {
      const bid = scope?.backendId ?? profile.id;
      const sid = scope?.sessionId;
      scopedProviderModels.set(providerId, model, {
        backendId: bid,
        ...(sid ? { sessionId: sid } : {}),
      });
      if (!isPerSessionProcessBackend(bid)) {
        scopedProviderModels.setBackendActive(bid, providerId, model);
      }
    },
    prepareBackendLaunch: async (targetProfile) => {
      await ensureBrowserMcpReady();
      return prepareBackendLaunch({
        storageRoot,
        profile: targetProfile,
        skills: installedSkills,
        mcpServers: await resolveMcpServersForLaunch(),
        env: processEnv(),
      });
    },
    };
  };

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
      if (nextSig === entry.boundProviderSignature) continue;
      if (isBackendRunningTurn(entry)) continue;
      const prevSig = entry.boundProviderSignature;
      entry.boundProviderSignature = nextSig;
      void enqueueBackendTransition(async () => {
        const current = managedBackends.get(id);
        if (!current) return;
        if (isBackendRunningTurn(current)) {
          current.boundProviderSignature = prevSig;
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
        if (nextPinnedSig === entry.boundProviderSignature) continue;
      } else {
        const nextSig = boundProviderSignatureFor(id);
        if (nextSig === entry.boundProviderSignature) continue;
      }
      if (isBackendRunningTurn(entry)) continue;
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

  const extensionsSignatureFor = (backendId: string): string =>
    JSON.stringify({
      base: backendExtensionsSignature(backendId, installedSkills, readMcpServers()),
      browserAiEnabled: browserManager.isAiEnabled(),
      mcpOAuthRevision,
    });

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
          const curTab = unifiedTabs.current;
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
      if (desiredBlank) {
        await entry.backend.controller.handle({ type: 'newSession', payload: {} });
      } else if (desiredSessionId) {
        await entry.backend.controller.handle({
          type: 'switchSession',
          payload: { sessionId: desiredSessionId },
        });
      }
      updateStatusBar();
      if (isAnyClientVisible()) {
        startIfNeeded();
        const snap = withUnifiedTabs(entry.backend.controller.snapshot());
        lastPostedTabsJson = JSON.stringify(snap.tabs);
        post({ type: 'snapshot', payload: snap });
      } else {
        pushBackends();
      }
    });

  let switching: Promise<void> = Promise.resolve();
  const enqueueBackendTransition = (task: () => Promise<void>): Promise<void> => {
    switching = switching.then(task, task);
    return switching;
  };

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

  const reloadSingleProcessBackendForChannel = async (
    backendId: string,
    targetChannel: BackendChannelBinding,
    options?: ActivateBackendOptions,
  ): Promise<boolean> => {
    if (isPerSessionProcessBackend(backendId)) return false;
    const existing = managedBackends.get(backendId);
    const nextSig = channelSignatureFor(backendId, targetChannel);
    if (!existing || existing.boundProviderSignature === nextSig) return false;
    const lowerBackend = backendId.toLowerCase();
    if (isBackendRunningTurn(existing)) {
      // 单进程底层正在跑其他渠道回合时，不能静默串渠道；非全局磁盘槽位底层直接拉起隔离的并行作用域控制器
      if (lowerBackend === 'antigravity') {
        post({ type: 'toast', payload: { level: 'error', text: t('account.switchWhileRunning') } });
        return false;
      }
      const profile = profiles().find((p) => p.id === backendId) ?? existing.backend.profile;
      const poolKey = scopedChannelPoolKey(backendId, workspacePath, nextSig);
      let pooled = worktreeBackends.get(poolKey);
      if (!pooled) {
        pooled = createPooledEntry(poolKey, profile, workspacePath, targetChannel);
        pooled.backend.start();
      }
      active = pooled;
      targetBackendId = profile.id;
      await withSuppressedTabSync(async () => {
        if (pooled!.workspacePath !== workspacePath) {
          pooled!.workspacePath = workspacePath;
          pooled!.backend.controller.setWorkspace(workspacePath, { skipAutoOpen: true });
        }
        if (options?.openBlank) {
          await pooled!.backend.controller.handle({ type: 'newSession', payload: {} });
        } else if (options?.targetSessionId) {
          await pooled!.backend.controller.handle({
            type: 'switchSession',
            payload: { sessionId: options.targetSessionId },
          });
        }
      });
      updateStatusBar();
      if (isAnyClientVisible()) {
        startIfNeeded();
        const snap = withUnifiedTabs(pooled.backend.controller.snapshot());
        lastPostedTabsJson = JSON.stringify(snap.tabs);
        post({ type: 'snapshot', payload: snap });
      }
      return true;
    }
    const prevOwner = targetChannel.mode === 'official' ? currentSlotOwner(backendId) : undefined;
    await stopAndDeleteManagedBackend(backendId);
    if (targetChannel.mode === 'official' && lowerBackend === 'antigravity') {
      const targetAccountId = targetChannel.accountId ?? systemAccountId(backendId);
      const sw = await switchAntigravityCredentialSlot({
        targetAccountId,
        ...(prevOwner ? { previousAccountId: prevOwner } : {}),
        secrets: platform.secrets,
        env: processEnv(),
      });
      if (sw.activated) lastActiveAntigravityAccountId = targetAccountId;
    }
    await activateBackend(backendId, false, options);
    return true;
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
      if (active) {
        await withSuppressedTabSync(() => active!.backend.controller.handle({ type: 'newSession', payload: {} }));
      }
      pushUnifiedTabs();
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
      pushProjects();
      void hub?.refreshSourceControl();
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
    const tabActivateOpts: ActivateBackendOptions = tab.sessionId
      ? { targetSessionId: tab.sessionId }
      : { openBlank: true };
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
      if (switchedController && isAnyClientVisible()) {
        startIfNeeded();
        const snap = withUnifiedTabs(active.backend.controller.snapshot());
        lastPostedTabsJson = JSON.stringify(snap.tabs);
        post({ type: 'snapshot', payload: snap });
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
      await activateBackend(
        nextActive.backendId,
        false,
        nextActive.sessionId ? { targetSessionId: nextActive.sessionId } : { openBlank: true },
      );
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

  const initialSkillsLoaded = loadInstalledSkills(storageRoot)
    .then((loaded) => {
      if (runtimeDisposed) return;
      installedSkills = loaded;
      reloadActiveIfExtensionsChanged();
      pushExtensions();
    })
    .catch((error: unknown) => {
      log(`读取已安装技能失败：${error instanceof Error ? error.message : String(error)}`);
    });
  void cleanupStaleLaunchFiles(storageRoot).catch(() => undefined);

  const fetchVersions = async (id: string): Promise<void> => {
    const pkg = npmPackageFor(id);
    if (!pkg || versionsLoading.has(id)) return;
    if (!nodeEnv.checked) await checkAvailability();
    if (!nodeEnv.hasNpm || !npmCommand) {
      pushBackends();
      return;
    }
    versionsLoading.add(id);
    versionsError.delete(id);
    pushBackends();
    try {
      const versions = await fetchNpmVersions(npmCommand, pkg, processEnv(), process.platform);
      availableVersions.set(id, versions);
      persistEnvCache();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      versionsError.set(id, message);
      log(`读取 ${pkg} 的版本列表失败（npm: ${npmCommand}）：${message}`);
    } finally {
      versionsLoading.delete(id);
      pushBackends();
    }
  };

  /**
   * npm 只管理自己安装的底层：已安装但不是 npm 装的（Homebrew / mise / Volta / 桌面端自带），
   * 直接 `npm install -g` 只会装第二份，覆盖不到用户现有的那份，所以拒绝并让用户用原方式管理。
   */
  const ensureNpmOwned = async (id: string, name: string, pkg: string): Promise<boolean> => {
    if (!npmCommand) return false;
    const installed = await listNpmGlobalPackages(npmCommand, processEnv(), process.platform);
    const executable = cachedExecutables.get(id)?.command;
    const owned = await checkNpmOwnership({
      packageName: pkg,
      installedPackages: installed,
      ...(executable ? { executable } : {}),
      ...(npmGlobalBin ? { npmGlobalBin } : {}),
      platform: process.platform,
    });
    if (!owned) {
      log(`拒绝用 npm 覆盖 ${id}：不是 npm 安装（${executable ?? '未找到可执行文件'}）`);
      post({ type: 'toast', payload: { level: 'error', text: t('backend.notNpmOwned', name, executable ?? pkg) } });
    }
    return owned;
  };

  const installOrSwitchBackend = async (id: string, version?: string): Promise<void> => {
    if (!platform.isWorkspaceTrusted()) {
      post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
      return;
    }
    const profile = profiles().find((p) => p.id === id);
    const name = profile?.name ?? id;
    const pkg = npmPackageFor(id);
    const nativeMode = !pkg ? nativeInstallerFor(id) : undefined;
    if (!pkg && !nativeMode) {
      post({ type: 'toast', payload: { level: 'error', text: t('backend.noNpmPackage', name) } });
      return;
    }
    if (backendBusy.has(id)) return;

    if (nativeMode) {
      const wasInstalled = availability.get(id) === true;
      const executable = cachedExecutables.get(id)?.command;
      backendBusy.set(id, wasInstalled ? 'updating' : 'installing');
      pushBackends();
      try {
        await enqueueBackendTransition(async () => {
          await stopAndDeleteManagedBackend(id);
        });
        const res = await installOrUpdateNativeBackend(id, {
          installed: wasInstalled,
          ...(executable ? { executable } : {}),
          env: processEnv(),
          platform: process.platform,
          onLog: runtimeLog,
        });
        cachedExecutables.delete(id);
        await checkAvailability();
        await enqueueBackendTransition(async () => {
          if (!active && targetBackendId === id) {
            await activateBackend(id);
          }
        });
        if (res.ok) {
          const nextVer = installedVersions.get(id);
          const text = wasInstalled
            ? nextVer
              ? t('backend.updateOkVersion', name, nextVer)
              : t('backend.updateOk', name)
            : t('backend.installOk', name);
          post({ type: 'toast', payload: { level: 'info', text } });
        } else {
          const text = wasInstalled
            ? t('backend.updateFailed', name, res.message ?? 'unknown error')
            : t('backend.installFailed', name, res.message ?? 'unknown error');
          post({ type: 'toast', payload: { level: 'error', text } });
        }
      } finally {
        backendBusy.delete(id);
        pushBackends();
      }
      return;
    }
    if (!pkg) return;

    if (version !== undefined && !isValidNpmVersion(version)) {
      post({ type: 'toast', payload: { level: 'error', text: t('backend.invalidVersion', version) } });
      return;
    }
    if (!nodeEnv.checked || !nodeEnv.hasNode || !nodeEnv.hasNpm || !npmCommand) await checkAvailability();
    if (!nodeEnv.hasNode || !nodeEnv.hasNpm || !npmCommand) {
      post({ type: 'toast', payload: { level: 'error', text: t('backend.nodeRequired') } });
      pushBackends();
      return;
    }

    const wasInstalled = availability.get(id) === true;
    if (wasInstalled && !(await ensureNpmOwned(id, name, pkg))) return;
    backendBusy.set(id, wasInstalled && version ? 'switching' : 'installing');
    pushBackends();

    try {
      await enqueueBackendTransition(async () => {
        await stopAndDeleteManagedBackend(id);
      });
      const res = await installNpmPackage(npmCommand, pkg, version, processEnv(), process.platform, runtimeLog);
      await checkAvailability();
      await enqueueBackendTransition(async () => {
        if (!active && targetBackendId === id) {
          await activateBackend(id);
        }
      });
      if (res.ok) {
        const text = version ? t('backend.installVersionOk', name, version) : t('backend.installOk', name);
        post({ type: 'toast', payload: { level: 'info', text } });
      } else {
        post({
          type: 'toast',
          payload: { level: 'error', text: t('backend.installFailed', name, res.message ?? 'unknown error') },
        });
      }
    } finally {
      backendBusy.delete(id);
      pushBackends();
    }
  };

  const uninstallBackend = async (id: string): Promise<void> => {
    if (!platform.isWorkspaceTrusted()) {
      post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
      return;
    }
    const profile = profiles().find((p) => p.id === id);
    const name = profile?.name ?? id;
    const pkg = npmPackageFor(id);
    if (!pkg) {
      post({ type: 'toast', payload: { level: 'error', text: t('backend.noNpmPackage', name) } });
      return;
    }
    if (backendBusy.has(id)) return;
    if (!nodeEnv.checked || !nodeEnv.hasNode || !nodeEnv.hasNpm || !npmCommand) await checkAvailability();
    if (!nodeEnv.hasNode || !nodeEnv.hasNpm || !npmCommand) {
      post({ type: 'toast', payload: { level: 'error', text: t('backend.nodeRequired') } });
      pushBackends();
      return;
    }

    if (availability.get(id) === true && !(await ensureNpmOwned(id, name, pkg))) return;
    backendBusy.set(id, 'uninstalling');
    pushBackends();

    try {
      await enqueueBackendTransition(async () => {
        await stopAndDeleteManagedBackend(id);
      });
      const res = await uninstallNpmPackage(npmCommand, pkg, processEnv(), process.platform, runtimeLog);
      await checkAvailability();
      await enqueueBackendTransition(async () => {
        if (!active && targetBackendId === id) {
          await activateBackend(id);
        }
      });
      if (res.ok) {
        post({ type: 'toast', payload: { level: 'info', text: t('backend.uninstallOk', name) } });
      } else {
        post({
          type: 'toast',
          payload: { level: 'error', text: t('backend.uninstallFailed', name, res.message ?? 'unknown error') },
        });
      }
    } finally {
      backendBusy.delete(id);
      pushBackends();
    }
  };

  void enqueueBackendTransition(async () => {
    await initialSkillsLoaded;
    if (runtimeDisposed) return;
    await activateBackend(defaultBackendId);
  });
  const current = (): RunningBackend | undefined => active?.backend;

  const unattendedRunner = new UnattendedRunner({
    getActiveDshClient: () => managedBackends.get(DSH_PROFILE.id)?.backend.dshClient?.(),
    getDshConfig: () => ({
      configuredPath: platform.settings.get<string>('dsh.path', ''),
      profile: safeProfile(platform.settings.get<string>('dsh.profile', 'web') || 'web'),
      env: processEnv(),
    }),
    getZcodeConfig: () => ({
      configuredPath: platform.settings.get<string>('zcode.path', ''),
      env: processEnv(),
    }),
    getClaudeConfig: () => ({
      configuredPath: platform.settings.get<string>('claude.path', ''),
      env: processEnv(),
    }),
    getPiConfig: () => ({
      configuredPath: platform.settings.get<string>('pi.path', ''),
      env: processEnv(),
    }),
    getCodexConfig: () => ({
      configuredPath: platform.settings.get<string>('codex.path', ''),
      env: processEnv(),
    }),
    getCodebuddyConfig: () => ({
      configuredPath: platform.settings.get<string>('codebuddy.path', ''),
      env: processEnv(),
    }),
    getEnvForProfile: (profileEnv) => processEnv(profileEnv),
    prepareBackendLaunch: async (targetProfile) => {
      await ensureBrowserMcpReady();
      return prepareBackendLaunch({
        storageRoot,
        profile: targetProfile,
        skills: installedSkills,
        mcpServers: await resolveMcpServersForLaunch(),
        env: processEnv(),
      });
    },
    prepareLaunchContext: async (targetProfile, baseEnv) => {
      const binding = effectiveChannelFor(targetProfile.id);
      if (binding.mode === 'provider') {
        const provider = readProviders().find((p) => p.id === binding.providerId);
        if (!provider) return undefined;
        const origin = await providerProxy.ensureStarted();
        const runScope = buildProviderProxyScope(targetProfile.id, `unattended-${randomUUID().slice(0, 8)}`);
        const scopedToken = providerProxy.issueScopeToken(runScope);
        const cleanups: (() => Promise<void>)[] = [
          async () => {
            providerProxy.revokeScopeToken(scopedToken);
          },
        ];
        const runCleanup = async (): Promise<void> => {
          await Promise.all(cleanups.map((fn) => fn().catch(() => undefined)));
        };
        if (targetProfile.kind === 'claude') {
          const adapted = prepareClaudeProviderRuntime({
            provider,
            proxyOrigin: origin,
            proxyToken: scopedToken,
            baseEnv,
            protocolGatewayEnabled: readProtocolGatewayEnabled(),
            proxyScope: runScope,
          });
          if (!adapted) {
            await runCleanup();
            return undefined;
          }
          const extraArgs: string[] = [];
          try {
            const settingsPath = await writeClaudeProviderSettingsFile(
              join(storageRoot, 'runtime'),
              provider.id,
              adapted.settingsJson,
              runScope,
            );
            extraArgs.push('--settings', settingsPath);
            cleanups.push(() => rm(settingsPath, { force: true }).catch(() => undefined));
          } catch {
            // 仅环境变量回退
          }
          return { env: adapted.env, extraArgs, cleanup: runCleanup };
        }
        if (targetProfile.kind === 'pi') {
          const adapted = await preparePiProviderRuntime({
            provider,
            proxyOrigin: origin,
            proxyToken: scopedToken,
            storageDir: storageRoot,
            baseEnv,
            proxyScope: runScope,
          });
          if (!adapted) {
            await runCleanup();
            return undefined;
          }
          return { env: adapted.env, extraArgs: adapted.args, cleanup: runCleanup };
        }
        if (targetProfile.kind === 'codex') {
          const adapted = prepareCodexProviderRuntime({
            provider,
            proxyOrigin: origin,
            proxyToken: scopedToken,
            baseEnv,
            proxyScope: runScope,
          });
          if (!adapted) {
            await runCleanup();
            return undefined;
          }
          return { env: adapted.env, extraArgs: adapted.args, cleanup: runCleanup };
        }
        if (targetProfile.kind === 'codebuddy') {
          const adapted = prepareCodebuddyProviderRuntime({
            provider,
            proxyOrigin: origin,
            proxyToken: scopedToken,
            baseEnv,
            proxyScope: runScope,
          });
          if (!adapted) {
            await runCleanup();
            return undefined;
          }
          return { env: adapted.env, cleanup: runCleanup };
        }
        if (targetProfile.kind === 'zcode') {
          const adapted = await prepareZcodeProviderRuntime({
            provider,
            proxyOrigin: origin,
            proxyToken: scopedToken,
            storageDir: storageRoot,
            baseEnv,
            proxyScope: runScope,
          });
          if (!adapted) {
            await runCleanup();
            return undefined;
          }
          return { env: adapted.env, cleanup: runCleanup };
        }
        if (targetProfile.kind === 'dsh') {
          const adapted = await prepareDshProviderRuntime(
            provider,
            origin,
            scopedToken,
            storageRoot,
            runScope,
          );
          if (!adapted) {
            await runCleanup();
            return undefined;
          }
          return {
            env: adapted.env ? processEnv(adapted.env) : baseEnv,
            launcherArgs: adapted.launcherArgs,
            cleanup: runCleanup,
          };
        }
        if (targetProfile.kind === 'acp') {
          const adapted = await prepareAcpProviderRuntime({
            profile: targetProfile,
            provider,
            proxyOrigin: origin,
            proxyToken: scopedToken,
            storageDir: storageRoot,
            baseEnv,
            protocolGatewayEnabled: readProtocolGatewayEnabled(),
            proxyScope: runScope,
          });
          if (!adapted) {
            await runCleanup();
            return undefined;
          }
          return { env: adapted.env, extraArgs: adapted.args, cleanup: runCleanup };
        }
        await runCleanup();
        return undefined;
      }

      const accountId = binding.accountId ?? systemAccountId(targetProfile.id);
      if (isSystemAccountId(accountId)) return undefined;
      const acc = readAccounts().find((a) => a.id === accountId);
      const patch = await prepareAccountLaunchPatch({
        backendId: targetProfile.id,
        accountId,
        ...(acc ? { account: acc } : {}),
        storageRoot,
        baseEnv,
        secrets: platform.secrets,
        // 后台定时任务绝不覆盖前台共享磁盘槽位
        activateSlot: false,
      });
      return patch ? { env: patch.env } : undefined;
    },
    extensionVersion: platform.extensionVersion,
    log,
    runtimeLog,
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
    storageDir: storageRoot,
    runner: unattendedRunner,
    locale: getLocale,
    isWorkspaceTrusted: () => platform.isWorkspaceTrusted(),
    isWebviewVisible: isAnyClientVisible,
    isBackgroundSchedulerActive: () =>
      platform.schedulerLockDir ? isSchedulerLockHeld(schedulerLockPath(platform.schedulerLockDir), process.pid) : false,
    ...(platform.onSchedulesChanged ? { onSchedulesChanged: platform.onSchedulesChanged } : {}),
    openFile: (path) => sendInlineFile(path),
    openDiff: (request, meta) => sendInlineDiff(request, meta),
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
      const { mainRepoPath } = await removeProjectWorktree({ worktreePath: target, log });
      const nextRecent = removeRecentProjectFromList(readRecentProjects(), target);
      await platform.globalState.update(RECENT_PROJECTS_KEY, nextRecent);
      hub?.removeProjectSessions(target);
      if (normalizeProjectPath(target) === normalizeProjectPath(workspacePath)) {
        await switchWorkspace(mainRepoPath);
      } else {
        pushProjects();
      }
    },
    workspacePath: () => workspacePath,
    projects: projectsState,
    profiles,
    schedulePermission: readSchedulePermission,
    sessionExpirationDays: readSessionExpirationDays,
    activeSessionKeys: activeSessionKeysForHub,
    activeContext: () => (active ? contextForManaged(active) : undefined),
    liveContexts: () => allLiveManagedBackends().map(contextForManaged),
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
    prepareTaskWorktree: async (repoPath, branch) => {
      const normalizedRepo = normalizeProjectPath(repoPath) || repoPath;
      const configs = parseProjectConfigs(platform.settings.get<unknown>('projects', {}));
      const config = configs[normalizedRepo] ?? EMPTY_WORKTREE_CONFIG;
      const result = await createProjectWorktree({
        repoPath: normalizedRepo,
        ...(branch?.trim() ? { branch: branch.trim() } : {}),
        config,
        log,
      });
      await saveRecentProjectPath(result.worktreePath);
      pushProjects();
      post({ type: 'toast', payload: { level: 'info', text: t('project.worktreeCreated', result.worktreePath) } });
      return { worktreePath: result.worktreePath, branch: result.branch };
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

  const pushRemote = (): void => {
    const state = currentRemoteState();
    if (!state) return;
    clientHub.broadcastIde({ type: 'remote', payload: state });
    updateStatusBar();
  };

  let handleWebviewMessageRef: (message: WebviewToHost, clientId?: string) => void = () => undefined;

  evaluateAutoSwitchRef = async (onlyBackendId?: string): Promise<void> => {
    if (!accountAutomation.autoSwitchEnabled) return;
    const state = accountsState();
    const targetBackends = onlyBackendId
      ? profiles().filter((p) => p.id === onlyBackendId)
      : profiles();

    for (const profile of targetBackends) {
      const channel = state.channels[profile.id];
      if (!channel || channel.mode !== 'official') continue;
      const managedList = allManagedForBackend(profile.id);
      if (managedList.some((m) => isBackendRunningTurn(m))) continue;

      const activeId = channel.accountId ?? systemAccountId(profile.id);
      const backendAccounts = state.items.filter((a) => a.backendId === profile.id);
      const decision = pickBestAutoSwitchTarget(backendAccounts, activeId, accountAutomation);
      if (!decision) continue;

      await persistAccountAutomation({
        ...accountAutomation,
        lastAutoSwitch: {
          backendId: profile.id,
          fromAccountId: activeId,
          toAccountId: decision.target.id,
          toLabel: decision.target.label,
          reason: decision.reason,
          at: Date.now(),
        },
      });
      handleWebviewMessageRef(
        {
          type: 'setBackendChannel',
          payload: { backendId: profile.id, mode: 'official', accountId: decision.target.id },
        },
        'ide',
      );
      post({
        type: 'toast',
        payload: { level: 'info', text: t('account.autoSwitched', profile.name, decision.target.label) },
      });
    }
  };

  const remoteBridge = new RemoteBridgeServer({
    hostKind: platform.hostKind,
    globalState: platform.globalState,
    secrets: platform.secrets,
    clientHub,
    deviceAuth: deviceAuthStore,
    pushService,
    ...(platform.webviewDistRoot ? { webviewDistRoot: platform.webviewDistRoot } : {}),
    ...(runtimeOptions.remotePort !== undefined ? { port: runtimeOptions.remotePort } : {}),
    ...(runtimeOptions.remoteBindHost ? { bindHost: runtimeOptions.remoteBindHost } : {}),
    locale: getLocale,
    onWebviewMessage: (msg, clientId) => handleWebviewMessageRef(msg, clientId),
    onStateChange: () => pushRemote(),
    log,
    ...(runtimeOptions.tailscaleExec ? { tailscaleExec: runtimeOptions.tailscaleExec } : {}),
    createWebSocket: createProxyAwareWebSocket(() => platform.settings.getHttpProxy()),
  });
  remoteBridgeBox.current = remoteBridge;

  const imBotManager = new ImBotManager({
    globalState: platform.globalState,
    secrets: platform.secrets,
    locale: getLocale,
    isWindowFocused: () => platform.isWindowFocused(),
    getSnapshot: () =>
      active
        ? withUnifiedTabs(active.backend.controller.peekSnapshot?.() ?? active.backend.controller.snapshot())
        : idleSnapshot(),
    ensureBackendStarted: () => startIfNeeded(),
    dispatchMessage: (msg) => handleWebviewMessageRef(msg, 'ide'),
    onStateChange: () => pushRemote(),
    log,
    fetchImpl: runtimeOptions.fetchImpl ?? createProxyAwareFetch(() => platform.settings.getHttpProxy()),
    createWebSocket: createProxyAwareWebSocket(() => platform.settings.getHttpProxy()),
  });
  imBotManagerBox.current = imBotManager;

  void remoteBridge.restoreIfEnabled().then(() => pushRemote());
  void imBotManager.restoreEnabled().then(() => pushRemote());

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
    platform.settings.onDidChange((changedKeys) => {
      const affects = (prefix: string): boolean => {
        if (changedKeys.has('*') || changedKeys.has(prefix)) return true;
        const dot = `${prefix}.`;
        for (const k of changedKeys) {
          if (k.startsWith(dot) || prefix.startsWith(`${k}.`)) return true;
        }
        return false;
      };
      const chat = current()?.controller;
      const pushPreferences = (): void => {
        if (chat) chat.preferencesChanged();
        else post({ type: 'preferences', payload: readPreferences() });
      };
      if (affects('dsh')) {
        log('dsh 运行时设置已修改，执行「Halo：重启智能体」后生效');
        pushPreferences();
      }
      if (affects('zcode')) {
        log('ZCode 运行时设置已修改，执行「Halo：重启智能体」后生效');
        pushPreferences();
      }
      if (affects('claude')) {
        log('Claude Code 运行时设置已修改，执行「Halo：重启智能体」后生效');
        pushPreferences();
      }
      if (affects('pi')) {
        log('Pi 运行时设置已修改，执行「Halo：重启智能体」后生效');
        pushPreferences();
      }
      if (affects('codex')) {
        log('Codex 运行时设置已修改，执行「Halo：重启智能体」后生效');
        pushPreferences();
      }
      if (affects('codebuddy')) {
        log('CodeBuddy 运行时设置已修改，执行「Halo：重启智能体」后生效');
        pushPreferences();
      }
      if (affects('defaultBackend')) {
        const configured = platform.settings.get<string>('defaultBackend', '').trim();
        if (configured) {
          const resolved = resolveBackendId(configured);
          if (resolved !== defaultBackendId) {
            defaultBackendId = resolved;
            void persistBackendKeys(resolved);
            if (resolved !== active?.backend.profile.id) {
              void selectBackendForCurrentTab(resolved, false);
            } else {
              pushBackends();
            }
          }
        }
      }
      if (affects('backends')) {
        const currentProfiles = profiles();
        const byId = new Map(currentProfiles.map((p) => [p.id, p]));
        if (!byId.has(defaultBackendId)) {
          defaultBackendId = fallbackBackendId();
          void persistDefaultBackend(defaultBackendId);
        }
        if (unifiedTabsRestored) {
          for (const tab of [...unifiedTabs.items]) {
            if (!byId.has(tab.backendId)) {
              unifiedTabs.removeBackend(tab.backendId, defaultBackendId);
            }
          }
        }
        for (const [id, entry] of [...managedBackends.entries()]) {
          const updated = byId.get(id);
          if (!updated) {
            if (id === active?.backend.profile.id) {
              void enqueueBackendTransition(async () => {
                await stopAndDeleteManagedBackend(id);
                await activateBackend(defaultBackendId);
              });
            } else {
              void enqueueBackendTransition(async () => {
                await stopAndDeleteManagedBackend(id);
                pushBackends();
                pushUnifiedTabs();
              });
            }
            continue;
          }
          if (JSON.stringify(updated) !== entry.profileSignature) {
            if (isBackendRunningTurn(entry)) continue;
            void enqueueBackendTransition(async () => {
              const current = managedBackends.get(id);
              if (!current || isBackendRunningTurn(current)) return;
              if (active === current) {
                targetBackendId = updated.id;
                await activateBackend(updated.id, true);
              } else {
                await stopAndDeleteManagedBackend(id);
                pushBackends();
              }
            });
          }
        }
        for (const [poolKey, entry] of [...worktreeBackends.entries()]) {
          const id = entry.backend.profile.id;
          const updated = byId.get(id);
          if (!updated || (JSON.stringify(updated) !== entry.profileSignature && !isBackendRunningTurn(entry))) {
            void enqueueBackendTransition(async () => {
              const current = worktreeBackends.get(poolKey);
              if (!current || (updated && isBackendRunningTurn(current))) return;
              worktreeBackends.delete(poolKey);
              if (active === current) active = undefined;
              await current.backend.stop().catch((error: unknown) => log(`停止并行底层失败：${String(error)}`));
              pushBackends();
            });
          }
        }
        pushBackends();
        pushUnifiedTabs();
        void checkAvailability();
      }
      if (affects('dsh.path') || affects('zcode.path') || affects('claude.path') || affects('pi.path') || affects('codex.path') || affects('codebuddy.path')) {
        void checkAvailability();
      }
      if (affects('context')) {
        chat?.workspaceChanged();
        pushPreferences();
      }
      if (
        affects('ui.theme') ||
        affects('ui.preset') ||
        affects('ui.highContrast') ||
        affects('ui.fontSize') ||
        affects('ui.fontFamily') ||
        affects('ui.lineHeight') ||
        affects('ui.paragraphSpacing') ||
        affects('ui.contentWidth') ||
        affects('ui.codeFontFamily') ||
        affects('ui.terminalFontSize') ||
        affects('ui.terminalLineHeight')
      ) {
        if (chat) chat.appearanceChanged();
        else post({ type: 'appearance', payload: readAppearance() });
      }
      if (affects('ui.showTurnChanges')) {
        chat?.workspaceChanged();
        pushPreferences();
      }
      if (affects('quota.enabled')) {
        if (!isQuotaFetchEnabled()) {
          for (const [accId, insp] of accountInspections.entries()) {
            if (insp.quota) {
              const { quota: _dropped, ...rest } = insp;
              accountInspections.set(accId, rest);
            }
          }
        }
        pushAccounts();
        pushPreferences();
      }
      if (affects('sessions') || affects('sessions.expirationDays')) {
        pushPreferences();
        if (active && isAnyClientVisible()) {
          const snap = active.backend.controller.peekSnapshot?.() ?? active.backend.controller.snapshot();
          post({
            type: 'sessions',
            payload: filterSessionsForBackend(active.backend.profile.id, snap.sessions, snap.session.id),
          });
        }
        hub?.pushNow();
      }
      if (
        affects('notifications') ||
        affects('backendTrace') ||
        affects('schedules') ||
        affects('chatCommands')
      ) {
        pushPreferences();
      }
      if (affects('projects')) {
        pushProjects();
      }
      if (affects('mcpServers')) {
        pushExtensions();
        reloadActiveIfExtensionsChanged();
      }
      if (affects('providers') || affects('protocolGateway') || affects('accounts') || affects('backendChannels')) {
        void (async () => {
          const anyUsesProvider = allLiveManagedBackends().some((entry) =>
            Boolean(entry.pinnedChannel?.mode === 'provider' || effectiveProviderFor(entry.backend.profile.id)),
          );
          if (readProtocolGatewayEnabled()) {
            await providerProxy.ensureStarted().catch((err: unknown) => log(`启动本地协议转换网关失败：${String(err)}`));
          } else if (!anyUsesProvider) {
            await providerProxy.dispose();
          }
          await refreshProviderSecretFlags();
          pushProviders();
          pushAccounts();
          syncManagedBackendsForChannelChange();
        })();
      }
      if (affects('ui.language')) {
        applyLocale();
        if (chat) chat.localeChanged();
        else post({ type: 'locale', payload: getLocale() });
        pushPreferences();
        pushBackends();
        pushUnifiedTabs();
        updateStatusBar();
      }
    }),
  );

  const commandReceipts = new CommandReceipts();

  /** 处于云环境代理模式时，仍由本地宿主直接处理的消息集合（确保随时可管理本地项目、云环境和宿主配置）。 */
  const LOCAL_ONLY_IN_CLOUD_MODE: ReadonlySet<WebviewToHost['type']> = new Set([
    'addRecentProject',
    'removeRecentProject',
    'openSettings',
    'showLogs',
    'openExternal',
    'setPreferences',
    'setAppearance',
    'setRemoteEnabled',
    'setRemoteConfig',
    'generateRemotePairing',
    'clearRemotePairing',
    'updateRemoteDevice',
    'revokeRemoteDevice',
    'disconnectAllRemote',
    'refreshRemoteNetwork',
    'probeTailscale',
    'configureTailscaleServe',
    'probeQuickTunnel',
    'setQuickTunnelEnabled',
    'setRemoteRelayConfig',
    'setRemoteRelayEnabled',
    'setRemotePushConfig',
    'testRemotePush',
    'updateImBotChannel',
    'generateImBotPairing',
    'clearImBotPairing',
    'revokeImBotUser',
    'testImBotChannel',
  ]);

  const PASSIVE_CLOUD_MESSAGES: ReadonlySet<WebviewToHost['type']> = new Set([
    'refreshSourceControl',
    'fetchQuota',
    'searchFiles',
    'listWorkspaceFiles',
    'loadImage',
    'loadMarkdownImage',
    'fetchSkillMarket',
    'fetchSkillMarketDetail',
    'fetchMcpMarket',
    'fetchMcpMarketDetail',
  ]);

  const mergeCloudSnapshot = (remoteSnapshot: HostSnapshot): HostSnapshot => {
    const localProjects = projectsState();
    const mergedProjects: ProjectsState = {
      ...localProjects,
      ...(remoteSnapshot.projects?.configs
        ? { configs: { ...localProjects.configs, ...remoteSnapshot.projects.configs } }
        : {}),
    };
    const remoteState = currentRemoteState();
    return {
      ...remoteSnapshot,
      hostKind: platform.hostKind,
      projects: mergedProjects,
      remoteStorages: buildRemoteStoragesState(),
      ...(remoteState ? { remote: remoteState } : {}),
    };
  };

  const syncRemoteProjectMetadata = async (
    envId: string,
    remotePath: string | undefined,
    remoteFolderName: string | undefined,
    recent: readonly RecentProject[] | undefined,
  ): Promise<void> => {
    if (cloudProxyBox.activeEnvId !== envId) return;
    if (recent) {
      cloudProxyBox.cloudRecent = recent;
    }
    const existing = cloudEnvStore.get(envId);
    if (!existing) return;
    const nextPath = remotePath?.trim() || existing.remoteProjectPath;
    const nextName =
      remoteFolderName?.trim() ||
      (nextPath ? (nextPath.split(/[\\/]+/u).filter(Boolean).pop() ?? nextPath) : existing.remoteProjectName);
    if (nextPath !== existing.remoteProjectPath || nextName !== existing.remoteProjectName) {
      await cloudEnvStore.update(envId, {
        ...(nextName ? { remoteProjectName: nextName } : {}),
        ...(nextPath ? { remoteProjectPath: nextPath } : {}),
      });
    }
  };

  const pushLocalSnapshotNow = (): void => {
    const localSnap = active
      ? withUnifiedTabs(active.backend.controller.peekSnapshot?.() ?? active.backend.controller.snapshot())
      : idleSnapshot();
    const remoteState = currentRemoteState();
    clientHub.broadcast({
      type: 'snapshot',
      payload: {
        ...localSnap,
        hostKind: platform.hostKind,
        projects: projectsState(),
        ...(remoteState ? { remote: remoteState } : {}),
      },
    });
  };

  let cloudConnectSeq = 0;

  const sshTunnelManager = new SshRemoteTunnelManager();

  const disconnectCloudEnv = (restoreLocalSnapshot: boolean, notifyToast = false): void => {
    cloudConnectSeq += 1;
    const prevEnvId = cloudProxyBox.activeEnvId;
    const wasActive = Boolean(prevEnvId);
    cloudProxyBox.connection?.dispose();
    cloudProxyBox.connection = undefined;
    if (prevEnvId) sshTunnelManager.close(prevEnvId);
    cloudProxyBox.activeEnvId = undefined;
    cloudProxyBox.status = 'disconnected';
    cloudProxyBox.error = undefined;
    cloudProxyBox.cloudRecent = [];
    cloudProxyBox.lastSnapshot = undefined;
    if (restoreLocalSnapshot) {
      pushLocalSnapshotNow();
      hub?.checkGitStateNow();
    } else {
      pushProjects();
    }
    if (wasActive && notifyToast) {
      post({ type: 'toast', payload: { level: 'info', text: t('cloud.disconnected') } });
    }
  };

  const connectCloudEnv = async (envId: string): Promise<void> => {
    const seq = ++cloudConnectSeq;
    const entry = cloudEnvStore.get(envId);
    if (!entry) {
      post({ type: 'toast', payload: { level: 'error', text: t('cloud.notFound') } });
      return;
    }

    cloudProxyBox.connection?.dispose();
    cloudProxyBox.connection = undefined;
    cloudProxyBox.activeEnvId = envId;
    cloudProxyBox.status = 'connecting';
    cloudProxyBox.error = undefined;
    cloudProxyBox.cloudRecent = [];
    cloudProxyBox.lastSnapshot = undefined;
    pushProjects();

    let effectiveEndpointUrl = entry.endpointUrl;
    let cookieValue = await cloudEnvStore.getCookie(envId);
    if (seq !== cloudConnectSeq) return;

    // SSH 远端宿主：先自动拉起远端无头服务并建立本地端口转发，再复用标准配对与 WSS 代理连接
    if (entry.provider === 'ssh' && entry.ssh) {
      try {
        const tunnel = await sshTunnelManager.connect(envId, entry.ssh, () => {
          if (cloudProxyBox.activeEnvId === envId && cloudProxyBox.status === 'connected') {
            cloudProxyBox.status = 'reconnecting';
            pushProjects();
          }
        });
        if (seq !== cloudConnectSeq) {
          sshTunnelManager.close(envId);
          return;
        }
        effectiveEndpointUrl = tunnel.localEndpointUrl;
        if (!cookieValue && tunnel.pairingCode) {
          const paired = await pairWithCloudHost({
            endpointUrl: effectiveEndpointUrl,
            code: tunnel.pairingCode,
            deviceName: `Halo (${platform.hostKind})`,
          });
          if (seq !== cloudConnectSeq) return;
          if (!paired.ok) {
            sshTunnelManager.close(envId);
            cloudProxyBox.status = 'error';
            cloudProxyBox.error = paired.error;
            pushProjects();
            post({ type: 'toast', payload: { level: 'error', text: t('cloud.pairFailed', paired.error) } });
            return;
          }
          cookieValue = paired.cookieValue;
          await cloudEnvStore.setCookie(envId, cookieValue);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (seq !== cloudConnectSeq) return;
        cloudProxyBox.status = 'error';
        cloudProxyBox.error = msg;
        pushProjects();
        post({ type: 'toast', payload: { level: 'error', text: t('cloud.pairFailed', msg) } });
        return;
      }
    }

    if (!cookieValue) {
      cloudProxyBox.status = 'error';
      pushProjects();
      post({ type: 'toast', payload: { level: 'error', text: t('cloud.missingCredentials') } });
      return;
    }

    const conn = new CloudHostConnection({
      envId,
      endpointUrl: effectiveEndpointUrl,
      cookieValue,
      createWebSocket: createProxyAwareWebSocket(() => platform.settings.getHttpProxy()),
      log,
      onStatusChange: (status, error) => {
        if (cloudProxyBox.activeEnvId !== envId) return;
        const prevStatus = cloudProxyBox.status;
        cloudProxyBox.status = status;
        cloudProxyBox.error = error;
        if (status === 'connected') {
          void cloudEnvStore.update(envId, { lastConnectedAt: Date.now() }).then(() => {
            if (cloudProxyBox.activeEnvId === envId) {
              pushProjects();
            }
          });
          if (prevStatus !== 'connected') {
            post({ type: 'toast', payload: { level: 'info', text: t('cloud.connected', entry.name) } });
          }
        }
        pushProjects();
      },
      onMessage: (remoteMsg) => {
        if (cloudProxyBox.activeEnvId !== envId) return;
        if (remoteMsg.type === 'snapshot') {
          void syncRemoteProjectMetadata(
            envId,
            remoteMsg.payload.projects?.currentPath,
            remoteMsg.payload.session.folder,
            remoteMsg.payload.projects?.recent,
          ).then(() => {
            if (cloudProxyBox.activeEnvId !== envId) return;
            const merged = mergeCloudSnapshot(remoteMsg.payload);
            cloudProxyBox.lastSnapshot = merged;
            clientHub.broadcast({ type: 'snapshot', payload: merged });
          });
          return;
        }
        if (remoteMsg.type === 'projects') {
          void syncRemoteProjectMetadata(
            envId,
            remoteMsg.payload.currentPath,
            undefined,
            remoteMsg.payload.recent,
          ).then(() => {
            if (cloudProxyBox.activeEnvId !== envId) return;
            pushProjects();
          });
          return;
        }
        clientHub.broadcast(remoteMsg);
      },
    });
    cloudProxyBox.connection = conn;
    conn.start();
  };

  const resolveStorageAdapter = async (storageId: string): Promise<{
    readonly config: ReturnType<RemoteStorageStore['get']>;
    readonly adapter?: RemoteStorageAdapter;
  }> => {
    const config = remoteStorageStore.get(storageId);
    if (!config) return { config: undefined };
    const secret = await remoteStorageStore.getSecret(storageId);
    const signature = JSON.stringify([config.kind, config.endpoint, config.bucket, config.rootPath, config.username, secret ?? '']);
    const cached = remoteStorageAdapters.get(storageId);
    if (cached && cached.signature === signature) {
      return { config, adapter: cached.adapter };
    }
    const fetchImpl = runtimeOptions.fetchImpl ?? createProxyAwareFetch(() => platform.settings.getHttpProxy());
    const adapter = createRemoteStorageAdapter(config, secret, fetchImpl);
    remoteStorageAdapters.set(storageId, { signature, adapter });
    return { config, adapter };
  };

  /**
   * 解析目标路径并沿最近存在的祖先目录做 `realpath` 校验，彻底防止符号链接逃逸工作区根目录。
   * `allowRoot: true` 时允许结果等于工作区根目录本身（用于定位上传/建目录的基准目录）。
   */
  const resolveRealPathInsideWorkspace = async (
    rawPath: string,
    allowRoot = false,
  ): Promise<string | undefined> => {
    const resolvedWorkspace = resolve(workspacePath);
    const realRoot = await realpath(resolvedWorkspace).catch(() => resolvedWorkspace);
    const candidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(resolvedWorkspace, rawPath);
    const isLexicallyInside = (root: string): boolean => {
      const rel = relative(root, candidate);
      if (rel.startsWith('..') || isAbsolute(rel)) return false;
      return allowRoot || rel.length > 0;
    };
    // 允许调用方传入基于原始 workspacePath 或规范化 realRoot 的路径（兼容 macOS /var -> /private/var 等软链工作区）
    if (!isLexicallyInside(resolvedWorkspace) && !isLexicallyInside(realRoot)) return undefined;

    // 沿祖先向上寻找最近真实存在的目录，再把剩余相对段拼回去检查
    const pendingSegments: string[] = [];
    let probe = candidate;
    while (true) {
      try {
        const resolvedBase = await realpath(probe);
        const resolvedTarget = pendingSegments.length > 0 ? resolve(resolvedBase, ...pendingSegments) : resolvedBase;
        const realRel = relative(realRoot, resolvedTarget);
        if (realRel.startsWith('..') || isAbsolute(realRel)) return undefined;
        if (!allowRoot && !realRel) return undefined;
        return resolvedTarget;
      } catch {
        const parent = dirname(probe);
        if (parent === probe) return undefined;
        pendingSegments.unshift(basename(probe));
        probe = parent;
      }
    }
  };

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

  const dispatchWebviewMessage = (message: WebviewToHost): void => {
    const commandId = 'commandId' in message ? message.commandId : undefined;
    if (commandId && !commandReceipts.accept(`${message.type}:${commandId}`)) return;

    // ---- 云端开发环境管理（本地与云代理模式下均由本地宿主直接处理） ----
    if (message.type === 'addCloudEnvironment') {
      void (async () => {
        if (message.payload.provider === 'ssh' && message.payload.ssh) {
          const ssh = message.payload.ssh;
          const entry = await cloudEnvStore.add({
            name: message.payload.name?.trim() || ssh.host,
            endpointUrl: `ssh://${ssh.host}`,
            provider: 'ssh',
            ssh,
            remoteProjectPath: ssh.remotePath,
          });
          pushProjects();
          post({ type: 'toast', payload: { level: 'info', text: t('cloud.added', entry.name) } });
          if (message.payload.connectNow !== false) {
            await connectCloudEnv(entry.id);
          }
          return;
        }
        const parsed = parseCloudPairingInput(message.payload.pairingUrlOrEndpoint ?? '', message.payload.pairingCode);
        if (!parsed) {
          post({ type: 'toast', payload: { level: 'error', text: t('cloud.invalidEndpoint') } });
          return;
        }
        if (!parsed.pairingCode) {
          post({ type: 'toast', payload: { level: 'error', text: t('cloud.pairingCodeRequired') } });
          return;
        }
        const fetchImpl = runtimeOptions.fetchImpl ?? createProxyAwareFetch(() => platform.settings.getHttpProxy());
        const paired = await pairWithCloudHost({
          endpointUrl: parsed.endpointUrl,
          code: parsed.pairingCode,
          deviceName: `Halo (${platform.hostKind})`,
          fetchImpl,
        });
        if (!paired.ok) {
          post({ type: 'toast', payload: { level: 'error', text: t('cloud.pairFailed', paired.error) } });
          return;
        }
        const entry = await cloudEnvStore.add(
          {
            name: message.payload.name?.trim() || parsed.suggestedName,
            endpointUrl: parsed.endpointUrl,
            provider: message.payload.provider ?? parsed.inferredProvider,
          },
          paired.cookieValue,
        );
        pushProjects();
        post({ type: 'toast', payload: { level: 'info', text: t('cloud.added', entry.name) } });
        if (message.payload.connectNow !== false) {
          await connectCloudEnv(entry.id);
        }
      })();
      return;
    }
    if (message.type === 'updateCloudEnvironment') {
      void (async () => {
        const existing = cloudEnvStore.get(message.payload.id);
        if (!existing) {
          post({ type: 'toast', payload: { level: 'error', text: t('cloud.notFound') } });
          return;
        }
        let nextEndpoint = existing.endpointUrl;
        let nextCookie: string | undefined;
        let nextProvider = message.payload.provider ?? existing.provider;
        if (message.payload.pairingUrlOrEndpoint || message.payload.pairingCode) {
          const parsed = parseCloudPairingInput(
            message.payload.pairingUrlOrEndpoint ?? existing.endpointUrl,
            message.payload.pairingCode,
          );
          if (!parsed) {
            post({ type: 'toast', payload: { level: 'error', text: t('cloud.invalidEndpoint') } });
            return;
          }
          nextEndpoint = parsed.endpointUrl;
          if (!message.payload.provider) {
            nextProvider = existing.provider;
          }
          if (parsed.pairingCode) {
            const fetchImpl = runtimeOptions.fetchImpl ?? createProxyAwareFetch(() => platform.settings.getHttpProxy());
            const paired = await pairWithCloudHost({
              endpointUrl: parsed.endpointUrl,
              code: parsed.pairingCode,
              deviceName: `Halo (${platform.hostKind})`,
              fetchImpl,
            });
            if (!paired.ok) {
              post({ type: 'toast', payload: { level: 'error', text: t('cloud.pairFailed', paired.error) } });
              return;
            }
            nextCookie = paired.cookieValue;
          }
        }
        const updated = await cloudEnvStore.update(
          existing.id,
          {
            ...(message.payload.name !== undefined ? { name: message.payload.name } : {}),
            endpointUrl: message.payload.ssh ? `ssh://${message.payload.ssh.host}` : nextEndpoint,
            provider: nextProvider,
            ...(message.payload.ssh ? { ssh: message.payload.ssh, remoteProjectPath: message.payload.ssh.remotePath } : {}),
          },
          nextCookie,
        );
        pushProjects();
        if (updated) {
          post({ type: 'toast', payload: { level: 'info', text: t('cloud.updated', updated.name) } });
          if (message.payload.reconnect || (cloudProxyBox.activeEnvId === updated.id && (nextCookie || nextEndpoint !== existing.endpointUrl))) {
            await connectCloudEnv(updated.id);
          }
        }
      })();
      return;
    }
    if (message.type === 'connectCloudEnvironment') {
      void connectCloudEnv(message.payload.id);
      return;
    }
    if (message.type === 'disconnectCloudEnvironment') {
      disconnectCloudEnv(true, true);
      return;
    }
    if (message.type === 'removeCloudEnvironment') {
      void (async () => {
        const existing = cloudEnvStore.get(message.payload.id);
        if (cloudProxyBox.activeEnvId === message.payload.id) {
          disconnectCloudEnv(true, false);
        }
        const removed = await cloudEnvStore.remove(message.payload.id);
        pushProjects();
        if (removed && existing) {
          post({ type: 'toast', payload: { level: 'info', text: t('cloud.removed', existing.name) } });
        }
      })();
      return;
    }
    if (message.type === 'switchCloudProject') {
      if (cloudProxyBox.connection) {
        const sent = cloudProxyBox.connection.send({
          type: 'openProject',
          payload: { path: message.payload.path, inPlace: true },
        });
        if (!sent) {
          post({ type: 'toast', payload: { level: 'error', text: t('cloud.notConnected') } });
        }
      }
      return;
    }

    // ---- 远端文件存储（Google Cloud Storage / Google Drive / WebDAV） ----
    if (message.type === 'upsertRemoteStorage') {
      void (async () => {
        const saved = await remoteStorageStore.upsert(message.payload);
        remoteStorageAdapters.delete(saved.id);
        pushRemoteStorages();
        post({ type: 'toast', payload: { level: 'info', text: t('storage.saved', saved.name) } });
      })();
      return;
    }
    if (message.type === 'deleteRemoteStorage') {
      void (async () => {
        const existing = remoteStorageStore.get(message.payload.id);
        remoteStorageAdapters.delete(message.payload.id);
        const removed = await remoteStorageStore.remove(message.payload.id);
        pushRemoteStorages();
        if (removed && existing) {
          post({ type: 'toast', payload: { level: 'info', text: t('storage.deleted', existing.name) } });
        }
      })();
      return;
    }
    if (message.type === 'probeRemoteStorageAuth') {
      void (async () => {
        const [probe] = await Promise.all([probeGcloudAuth(), refreshGoogleOAuthSecretStatus()]);
        gcloudProbeCache = probe;
        pushRemoteStorages();
      })();
      return;
    }
    if (message.type === 'cancelRemoteStorageOAuth') {
      googleAuthSeq += 1;
      activeGoogleAuthHandle?.cancel();
      activeGoogleAuthHandle = undefined;
      activeMcpOAuth?.handle.cancel();
      activeMcpOAuth = undefined;
      setRemoteStorageAuthState({ status: 'idle' });
      return;
    }
    if (message.type === 'startRemoteStorageOAuth') {
      void (async () => {
        const { kind, method, storageId, name, bucket, rootPath, clientId, clientSecret } = message.payload;
        if (kind === 'google-cloud-storage' && !bucket?.trim()) {
          const err = t('storage.authBucketMissing');
          setRemoteStorageAuthState({ status: 'error', kind, method, error: err });
          post({ type: 'toast', payload: { level: 'error', text: err } });
          return;
        }

        const seq = ++googleAuthSeq;
        activeGoogleAuthHandle?.cancel();
        activeGoogleAuthHandle = undefined;

        const previousClientId = resolveGoogleOAuthClientId();
        const incomingClientId = clientId?.trim();
        const incomingClientSecret = clientSecret?.trim();
        const resolvedClientId = incomingClientId || previousClientId;
        let resolvedClientSecret = incomingClientSecret || undefined;
        if (method === 'oauth') {
          if (!resolvedClientId) {
            const err = t('storage.authClientIdMissing');
            setRemoteStorageAuthState({ status: 'error', kind, method, error: err });
            post({ type: 'toast', payload: { level: 'error', text: err } });
            return;
          }
          const clientIdChanged = Boolean(incomingClientId && previousClientId && incomingClientId !== previousClientId);
          if (clientIdChanged && !incomingClientSecret) {
            // 更换了新的 Client ID 但未同时填写新的 Client Secret：先直接拦截提示，不破坏此前已保存的旧凭据
            const err = t('storage.authClientSecretMissing');
            setRemoteStorageAuthState({ status: 'error', kind, method, error: err });
            post({ type: 'toast', payload: { level: 'error', text: err } });
            return;
          }
          if (incomingClientSecret) {
            await platform.secrets.store(GOOGLE_OAUTH_CLIENT_SECRET_KEY, incomingClientSecret);
            googleOAuthHasSecretCache = true;
          } else {
            resolvedClientSecret =
              (await platform.secrets.get(GOOGLE_OAUTH_CLIENT_SECRET_KEY))?.trim() ||
              process.env.HALO_GOOGLE_OAUTH_CLIENT_SECRET?.trim() ||
              undefined;
            googleOAuthHasSecretCache = Boolean(resolvedClientSecret);
          }
          if (seq !== googleAuthSeq) return;
          if (!resolvedClientSecret) {
            if (incomingClientId) {
              await platform.globalState.update(GOOGLE_OAUTH_CLIENT_ID_KEY, resolvedClientId);
            }
            const err = t('storage.authClientSecretMissing');
            setRemoteStorageAuthState({ status: 'error', kind, method, error: err });
            post({ type: 'toast', payload: { level: 'error', text: err } });
            return;
          }
          if (incomingClientId) {
            await platform.globalState.update(GOOGLE_OAUTH_CLIENT_ID_KEY, resolvedClientId);
          }
          if (seq !== googleAuthSeq) return;
        }

        setRemoteStorageAuthState({ status: 'authorizing', kind, method });

        let handle: ActiveGoogleAuthHandle | undefined;
        try {
          const fetchImpl = runtimeOptions.fetchImpl ?? createProxyAwareFetch(() => platform.settings.getHttpProxy());
          handle =
            method === 'oauth'
              ? await startGoogleLoopbackOAuth({
                  kind,
                  clientId: resolvedClientId!,
                  ...(resolvedClientSecret ? { clientSecret: resolvedClientSecret } : {}),
                  openExternal: (url) => platform.openExternal(url),
                  fetchImpl,
                })
              : startGcloudAdcAuth({ kind, env: processEnv() });

          if (seq !== googleAuthSeq) {
            handle.cancel();
            return;
          }
          activeGoogleAuthHandle = handle;
          const result = await handle.promise;
          if (seq !== googleAuthSeq || activeGoogleAuthHandle !== handle) {
            return;
          }
          activeGoogleAuthHandle = undefined;

          const defaultName =
            kind === 'google-drive'
              ? result.email
                ? `Google Drive · ${result.email.split('@')[0]}`
                : 'Google Drive'
              : bucket?.trim() || 'Google Cloud Storage';

          const saved = await remoteStorageStore.upsert({
            ...(storageId ? { id: storageId } : {}),
            name: name?.trim() || defaultName,
            kind,
            ...(kind === 'google-cloud-storage' && bucket?.trim() ? { bucket: bucket.trim() } : {}),
            ...(rootPath?.trim() ? { rootPath: rootPath.trim() } : {}),
            ...(result.email ? { username: result.email } : {}),
            secret: result.secretJson,
          });
          remoteStorageAdapters.delete(saved.id);
          setRemoteStorageAuthState({
            status: 'succeeded',
            kind,
            method,
            storageId: saved.id,
            ...(result.email ? { email: result.email } : {}),
          });
          post({ type: 'toast', payload: { level: 'info', text: t('storage.authSucceeded', saved.name) } });
        } catch (error) {
          if (seq !== googleAuthSeq || (handle && activeGoogleAuthHandle !== handle)) {
            // 已被用户取消或被新一轮授权取代的旧句柄，静默忽略其延迟报错/超时
            return;
          }
          activeGoogleAuthHandle = undefined;
          const detail = describeFetchError(error);
          if (detail === 'Authorization cancelled') {
            setRemoteStorageAuthState({ status: 'idle' });
            return;
          }
          setRemoteStorageAuthState({ status: 'error', kind, method, error: detail });
          post({ type: 'toast', payload: { level: 'error', text: t('storage.authFailed', detail) } });
        }
      })();
      return;
    }
    if (message.type === 'testRemoteStorage') {
      void (async () => {
        try {
          const { config, adapter } = await resolveStorageAdapter(message.payload.id);
          if (!config || !adapter) {
            post({
              type: 'remoteFileActionDone',
              payload: { storageId: message.payload.id, action: 'test', ok: false, message: t('storage.notFound') },
            });
            post({ type: 'toast', payload: { level: 'error', text: t('storage.notFound') } });
            return;
          }
          await adapter.test();
          post({
            type: 'remoteFileActionDone',
            payload: { storageId: config.id, action: 'test', ok: true, message: t('storage.testOk', config.name) },
          });
          post({ type: 'toast', payload: { level: 'info', text: t('storage.testOk', config.name) } });
        } catch (error) {
          const detail = describeFetchError(error);
          post({
            type: 'remoteFileActionDone',
            payload: { storageId: message.payload.id, action: 'test', ok: false, message: detail },
          });
          post({ type: 'toast', payload: { level: 'error', text: t('storage.testFailed', detail) } });
        }
      })();
      return;
    }
    if (message.type === 'listRemoteFiles') {
      void (async () => {
        const { requestId, storageId, dirPath, query } = message.payload;
        try {
          const { adapter } = await resolveStorageAdapter(storageId);
          if (!adapter) {
            post({
              type: 'remoteFilesListed',
              payload: { requestId, storageId, dirPath: dirPath ?? '', breadcrumbs: [], items: [], error: t('storage.notFound') },
            });
            return;
          }
          const result = await adapter.list(dirPath ?? '', query);
          post({
            type: 'remoteFilesListed',
            payload: {
              requestId,
              storageId,
              dirPath: result.dirPath,
              breadcrumbs: result.breadcrumbs,
              items: result.items,
            },
          });
        } catch (error) {
          const detail = describeFetchError(error);
          post({
            type: 'remoteFilesListed',
            payload: { requestId, storageId, dirPath: dirPath ?? '', breadcrumbs: [], items: [], error: detail },
          });
        }
      })();
      return;
    }
    if (message.type === 'previewRemoteFile') {
      void (async () => {
        const { storageId, entryId, path: remotePath, name } = message.payload;
        try {
          const { adapter } = await resolveStorageAdapter(storageId);
          if (!adapter) {
            post({ type: 'toast', payload: { level: 'error', text: t('storage.notFound') } });
            return;
          }
          const { bytes } = await adapter.read(entryId, remotePath);
          if (bytes.length > 512 * 1024) {
            post({
              type: 'diffContent',
              payload: { path: remotePath, title: name, kind: 'cannotPreview', message: t('storage.previewTooLarge') },
            });
            return;
          }
          if (bytes.subarray(0, 8_192).includes(0)) {
            post({
              type: 'diffContent',
              payload: { path: remotePath, title: name, kind: 'cannotPreview', message: t('storage.previewBinary') },
            });
            return;
          }
          post({
            type: 'diffContent',
            payload: buildMobileFileContent(remotePath, bytes.toString('utf8'), t('storage.previewFailed', 'empty'), {
              editable: false,
            }),
          });
        } catch (error) {
          const detail = describeFetchError(error);
          post({
            type: 'diffContent',
            payload: { path: remotePath, title: name, kind: 'cannotPreview', message: t('storage.previewFailed', detail) },
          });
        }
      })();
      return;
    }
    if (message.type === 'downloadRemoteFile') {
      void (async () => {
        const { storageId, entryId, path: remotePath, name } = message.payload;
        const ctx = clientRequestContext.getStore();
        try {
          const { adapter } = await resolveStorageAdapter(storageId);
          if (!adapter) {
            post({ type: 'toast', payload: { level: 'error', text: t('storage.notFound') } });
            return;
          }
          const { bytes, mimeType } = await adapter.read(entryId, remotePath);
          const safeName = basename(name) || 'download';
          if (ctx?.surface === 'mobile-web') {
            post({
              type: 'remoteFileActionDone',
              payload: {
                storageId,
                action: 'download',
                ok: true,
                message: t('storage.downloadReady', safeName),
                download: {
                  name: safeName,
                  ...(mimeType ? { mimeType } : {}),
                  dataBase64: bytes.toString('base64'),
                },
              },
            });
            post({ type: 'toast', payload: { level: 'info', text: t('storage.downloadReady', safeName) } });
            return;
          }
          const picked = await platform.pickOpenDialog({
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            defaultPath: workspacePath,
            title: t('storage.downloadDirTitle'),
          });
          const destDir = picked[0];
          if (!destDir) return;
          const destPath = resolve(destDir, safeName);
          await writeFile(destPath, bytes);
          post({
            type: 'remoteFileActionDone',
            payload: { storageId, action: 'download', ok: true, message: t('storage.downloaded', safeName, destDir) },
          });
          post({ type: 'toast', payload: { level: 'info', text: t('storage.downloaded', safeName, destDir) } });
        } catch (error) {
          const detail = describeFetchError(error);
          post({
            type: 'remoteFileActionDone',
            payload: { storageId, action: 'download', ok: false, message: detail },
          });
          post({ type: 'toast', payload: { level: 'error', text: t('storage.downloadFailed', detail) } });
        }
      })();
      return;
    }
    if (message.type === 'uploadRemoteFiles') {
      void (async () => {
        const { storageId, dirPath, files } = message.payload;
        try {
          const { adapter } = await resolveStorageAdapter(storageId);
          if (!adapter) {
            post({ type: 'toast', payload: { level: 'error', text: t('storage.notFound') } });
            return;
          }
          const uploadList: { readonly name: string; readonly bytes: Buffer; readonly mimeType?: string }[] = [];
          if (files && files.length > 0) {
            for (const f of files) {
              uploadList.push({
                name: basename(f.name) || f.name,
                bytes: Buffer.from(f.dataBase64, 'base64'),
                ...(f.mimeType ? { mimeType: f.mimeType } : {}),
              });
            }
          } else {
            const picked = await platform.pickOpenDialog({
              canSelectFiles: true,
              canSelectFolders: false,
              canSelectMany: true,
              defaultPath: workspacePath,
              title: t('storage.uploadTitle'),
            });
            if (picked.length === 0) return;
            for (const filePath of picked) {
              const data = await readFile(filePath);
              uploadList.push({ name: basename(filePath), bytes: data });
            }
          }
          for (const item of uploadList) {
            await adapter.upload(dirPath ?? '', item.name, item.bytes, item.mimeType);
          }
          post({
            type: 'remoteFileActionDone',
            payload: { storageId, action: 'upload', ok: true, message: t('storage.uploaded', uploadList.length) },
          });
          post({ type: 'toast', payload: { level: 'info', text: t('storage.uploaded', uploadList.length) } });
        } catch (error) {
          const detail = describeFetchError(error);
          post({
            type: 'remoteFileActionDone',
            payload: { storageId, action: 'upload', ok: false, message: detail },
          });
          post({ type: 'toast', payload: { level: 'error', text: t('storage.uploadFailed', detail) } });
        }
      })();
      return;
    }
    if (message.type === 'deleteRemoteFile') {
      void (async () => {
        const { storageId, entryId, path: remotePath, name, kind } = message.payload;
        try {
          const { adapter } = await resolveStorageAdapter(storageId);
          if (!adapter) {
            post({ type: 'toast', payload: { level: 'error', text: t('storage.notFound') } });
            return;
          }
          await adapter.delete(entryId, remotePath, kind);
          post({
            type: 'remoteFileActionDone',
            payload: { storageId, action: 'delete', ok: true, message: t('storage.fileDeleted', name) },
          });
          post({ type: 'toast', payload: { level: 'info', text: t('storage.fileDeleted', name) } });
        } catch (error) {
          const detail = describeFetchError(error);
          post({
            type: 'remoteFileActionDone',
            payload: { storageId, action: 'delete', ok: false, message: detail },
          });
          post({ type: 'toast', payload: { level: 'error', text: t('storage.deleteFailed', detail) } });
        }
      })();
      return;
    }
    if (message.type === 'createRemoteFolder') {
      void (async () => {
        const { storageId, dirPath, name } = message.payload;
        try {
          const { adapter } = await resolveStorageAdapter(storageId);
          if (!adapter) {
            post({ type: 'toast', payload: { level: 'error', text: t('storage.notFound') } });
            return;
          }
          await adapter.mkdir(dirPath ?? '', name);
          post({
            type: 'remoteFileActionDone',
            payload: { storageId, action: 'mkdir', ok: true, message: t('storage.folderCreated', name) },
          });
          post({ type: 'toast', payload: { level: 'info', text: t('storage.folderCreated', name) } });
        } catch (error) {
          const detail = describeFetchError(error);
          post({
            type: 'remoteFileActionDone',
            payload: { storageId, action: 'mkdir', ok: false, message: detail },
          });
          post({ type: 'toast', payload: { level: 'error', text: t('storage.mkdirFailed', detail) } });
        }
      })();
      return;
    }

    // ---- 云端代理模式路由 ----
    if (cloudProxyBox.activeEnvId) {
      if (message.type === 'openProject') {
        // 在云端模式下选择任意本地项目，自动断开云连接并恢复本地快照，再按需切换本地工作区
        disconnectCloudEnv(true, false);
      } else if (message.type === 'ready') {
        const ctx = clientRequestContext.getStore();
        const snap = cloudProxyBox.lastSnapshot
          ? mergeCloudSnapshot(cloudProxyBox.lastSnapshot)
          : mergeCloudSnapshot(
              active
                ? withUnifiedTabs(active.backend.controller.peekSnapshot?.() ?? active.backend.controller.snapshot())
                : idleSnapshot(),
            );
        if (ctx) {
          clientHub.sendTo(ctx.clientId, { type: 'snapshot', payload: snap });
        } else {
          clientHub.broadcast({ type: 'snapshot', payload: snap });
        }
        cloudProxyBox.connection?.send({ type: 'ready', payload: {} });
        return;
      } else if (!LOCAL_ONLY_IN_CLOUD_MODE.has(message.type)) {
        const sent = cloudProxyBox.connection?.send(message) ?? false;
        if (!sent && !PASSIVE_CLOUD_MESSAGES.has(message.type)) {
          post({ type: 'toast', payload: { level: 'error', text: t('cloud.notConnected') } });
        }
        return;
      }
    }
    if (message.type === 'fetchBackendModels') {
      void (async () => {
        const { requestId, backendId } = message.payload;
        const profile = profiles().find((p) => p.id === backendId);
        if (!profile) {
          post({
            type: 'backendModelsFetched',
            payload: { requestId, backendId, models: { options: [] } },
          });
          return;
        }
        let entry = managedBackends.get(profile.id);
        if (!entry) {
          try {
            entry = createManagedEntry(profile);
          } catch (error) {
            log(`获取运行时 ${profile.name} 模型列表失败：${error instanceof Error ? error.message : String(error)}`);
            post({
              type: 'backendModelsFetched',
              payload: { requestId, backendId, models: { options: [] } },
            });
            return;
          }
        }
        const deadline = Date.now() + 4_000;
        while (entry.backend.controller.modelState().options.length === 0 && Date.now() < deadline) {
          const snap = entry.backend.controller.peekSnapshot?.();
          if (
            snap?.models.needsApiKey ||
            snap?.runtime.kind === 'notInstalled' ||
            snap?.runtime.kind === 'unsupportedVersion'
          ) {
            break;
          }
          await new Promise<void>((resolveWait) => setTimeout(resolveWait, 150));
        }
        const models = entry.backend.controller.modelState();
        const permissions = entry.backend.controller.peekSnapshot?.().permissions;
        post({
          type: 'backendModelsFetched',
          payload: {
            requestId,
            backendId,
            models,
            ...(permissions ? { permissions } : {}),
          },
        });
      })();
      return;
    }
    if (message.type === 'pickTaskFiles') {
      void (async () => {
        const basePath = message.payload.projectPath?.trim() || workspacePath;
        const selectFolders = message.payload.kind === 'folders';
        const picked = await platform.pickOpenDialog({
          canSelectMany: true,
          canSelectFiles: !selectFolders,
          canSelectFolders: selectFolders,
          defaultPath: basePath,
          title: t(selectFolders ? 'files.pickFoldersTitle' : 'files.pickFilesTitle'),
        });
        if (!picked || picked.length === 0) return;
        const paths = picked.map((rawPath) => {
          if (basePath) {
            const rel = relative(basePath, rawPath);
            if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
              return rel.replace(/\\/gu, '/');
            }
          }
          return rawPath.replace(/\\/gu, '/');
        });
        post({ type: 'taskFilesPicked', payload: { paths } });
      })();
      return;
    }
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
    if (message.type === 'checkBackendEnv') {
      void checkAvailability();
      return;
    }
    if (message.type === 'fetchAcpRegistry') {
      void (async () => {
        const url = message.payload.url.trim();
        const MAX_REGISTRY_BYTES = 262_144;
        try {
          const parsedUrl = new URL(url);
          if (parsedUrl.protocol !== 'https:') throw new Error('only https:// URLs are allowed');
          const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
          if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
          const contentLength = Number(response.headers.get('content-length'));
          if (Number.isFinite(contentLength) && contentLength > MAX_REGISTRY_BYTES) {
            throw new Error('registry is too large');
          }
          let raw: string;
          if (response.body) {
            const reader = response.body.getReader();
            const chunks: Uint8Array[] = [];
            let total = 0;
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value) {
                total += value.byteLength;
                if (total > MAX_REGISTRY_BYTES) {
                  await reader.cancel().catch(() => undefined);
                  throw new Error('registry is too large');
                }
                chunks.push(value);
              }
            }
            const merged = new Uint8Array(total);
            let offset = 0;
            for (const chunk of chunks) {
              merged.set(chunk, offset);
              offset += chunk.byteLength;
            }
            raw = new TextDecoder().decode(merged);
          } else {
            raw = await response.text();
            if (Buffer.byteLength(raw, 'utf8') > MAX_REGISTRY_BYTES) throw new Error('registry is too large');
          }
          const entries = parseAcpRegistry(JSON.parse(raw));
          await platform.settings.update('acpRegistryUrl', url);
          acpRegistry = { entries, source: url, fetchedAt: Date.now() };
          post({ type: 'toast', payload: { level: 'info', text: t('backend.registryLoaded', entries.length) } });
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          acpRegistry = { entries: [], source: url, error: detail, fetchedAt: Date.now() };
          post({ type: 'toast', payload: { level: 'error', text: t('backend.registryFailed', detail) } });
        }
        pushBackends();
      })();
      return;
    }
    if (message.type === 'fetchBackendVersions') {
      void fetchVersions(message.payload.id);
      return;
    }
    if (message.type === 'installBackend') {
      void installOrSwitchBackend(message.payload.id, message.payload.version);
      return;
    }
    if (message.type === 'uninstallBackend') {
      void uninstallBackend(message.payload.id);
      return;
    }
    if (message.type === 'upsertBackendProfile') {
      void (async () => {
        const next = upsertBackendSetting(platform.settings.get<unknown>('backends', []), message.payload);
        await writeSetting(undefined, 'backends', next);
      })();
      return;
    }
    if (message.type === 'deleteBackendProfile') {
      void (async () => {
        const next = deleteBackendSetting(platform.settings.get<unknown>('backends', []), message.payload.id);
        await writeSetting(undefined, 'backends', next.length > 0 ? next : undefined);
      })();
      return;
    }
    if (message.type === 'upsertProvider') {
      void (async () => {
        const { providers: nextProviders, provider: saved } = upsertProviderSetting(readProviders(), message.payload);
        if (message.payload.apiKey !== undefined) {
          const cleanKey = message.payload.apiKey.trim();
          if (cleanKey) {
            await platform.secrets.store(providerSecretKey(saved.id), cleanKey);
            apiKeyCache.set(saved.id, cleanKey);
            providerHasKey.add(saved.id);
          } else {
            await platform.secrets.delete(providerSecretKey(saved.id));
            apiKeyCache.delete(saved.id);
            providerHasKey.delete(saved.id);
          }
        }
        const hasOpenAiUrl = Boolean(saved.openaiChatUrl?.trim() || saved.openaiResponsesUrl?.trim());
        const needsGateway =
          hasOpenAiUrl &&
          (saved.convertOpenaiToAnthropic === true ||
            (!saved.anthropicUrl?.trim() && saved.boundBackendIds.includes('claude')));
        if (needsGateway && !readProtocolGatewayEnabled()) {
          await writeSetting(undefined, 'protocolGateway', true);
        }
        if (needsGateway || readProtocolGatewayEnabled()) {
          await providerProxy.ensureStarted().catch((err: unknown) => log(`启动本地协议转换网关失败：${String(err)}`));
        }
        await writeSetting(undefined, 'providers', nextProviders.length > 0 ? nextProviders : undefined);
        // 与旧版「服务商勾选绑定智能体」保持双向联动：勾选时切到该服务商，取消且正指向该服务商时回退官方
        let nextChannels = readBackendChannels();
        let channelsChanged = false;
        for (const bid of saved.boundBackendIds) {
          const cur = nextChannels[bid];
          if (cur?.mode !== 'provider' || cur.providerId !== saved.id) {
            nextChannels = setBackendChannelSetting(nextChannels, bid, { mode: 'provider', providerId: saved.id });
            channelsChanged = true;
          }
        }
        for (const [bid, binding] of Object.entries(nextChannels)) {
          if (binding.mode === 'provider' && binding.providerId === saved.id && !saved.boundBackendIds.includes(bid)) {
            nextChannels = setBackendChannelSetting(nextChannels, bid, { mode: 'official' });
            channelsChanged = true;
          }
        }
        if (channelsChanged) {
          await writeSetting(undefined, 'backendChannels', Object.keys(nextChannels).length > 0 ? nextChannels : undefined);
        }
        await hub?.syncProviderAgentBindings(saved);
        pushProviders();
        pushAccounts();
      })();
      return;
    }
    if (message.type === 'deleteProvider') {
      void (async () => {
        const id = message.payload.id;
        await platform.secrets.delete(providerSecretKey(id));
        apiKeyCache.delete(id);
        providerHasKey.delete(id);
        scopedProviderModels.deleteProvider(id);
        sessionChannels.pruneProvider(id);
        const nextProviders = deleteProviderSetting(readProviders(), id);
        await writeSetting(undefined, 'providers', nextProviders.length > 0 ? nextProviders : undefined);
        let nextChannels = readBackendChannels();
        let channelsChanged = false;
        for (const [bid, binding] of Object.entries(nextChannels)) {
          if (binding.mode === 'provider' && binding.providerId === id) {
            nextChannels = setBackendChannelSetting(nextChannels, bid, { mode: 'official' });
            channelsChanged = true;
          }
        }
        if (channelsChanged) {
          await writeSetting(undefined, 'backendChannels', Object.keys(nextChannels).length > 0 ? nextChannels : undefined);
        }
        await hub?.clearProviderAgentBindings(id);
        pushProviders();
        pushAccounts();
      })();
      return;
    }
    if (message.type === 'setProtocolGateway') {
      void (async () => {
        const enabled = message.payload.enabled;
        await writeSetting(undefined, 'protocolGateway', enabled ? true : undefined);
        const anyUsesProvider = allLiveManagedBackends().some((entry) =>
          Boolean(entry.pinnedChannel?.mode === 'provider' || effectiveProviderFor(entry.backend.profile.id)),
        );
        if (enabled) {
          await providerProxy.ensureStarted().catch((err: unknown) => log(`启动本地协议转换网关失败：${String(err)}`));
        } else if (!anyUsesProvider) {
          await providerProxy.dispose();
        }
        pushProviders();
        syncManagedBackendsForChannelChange();
      })();
      return;
    }
    if (message.type === 'clearProtocolGatewayLogs') {
      if (gatewayLogTimer) {
        clearTimeout(gatewayLogTimer);
        gatewayLogTimer = undefined;
      }
      providerProxy.clearLogs();
      pushProviders();
      return;
    }
    if (message.type === 'bindProviderAgents') {
      void (async () => {
        const nextProviders = bindProviderSetting(
          readProviders(),
          message.payload.id,
          message.payload.boundBackendIds,
          message.payload.boundAgentIds,
        );
        await writeSetting(undefined, 'providers', nextProviders.length > 0 ? nextProviders : undefined);
        let nextChannels = readBackendChannels();
        let channelsChanged = false;
        for (const bid of message.payload.boundBackendIds) {
          nextChannels = setBackendChannelSetting(nextChannels, bid, { mode: 'provider', providerId: message.payload.id });
          channelsChanged = true;
        }
        for (const [bid, binding] of Object.entries(nextChannels)) {
          if (
            binding.mode === 'provider' &&
            binding.providerId === message.payload.id &&
            !message.payload.boundBackendIds.includes(bid)
          ) {
            nextChannels = setBackendChannelSetting(nextChannels, bid, { mode: 'official' });
            channelsChanged = true;
          }
        }
        if (channelsChanged) {
          await writeSetting(undefined, 'backendChannels', Object.keys(nextChannels).length > 0 ? nextChannels : undefined);
        }
        const updated = nextProviders.find((p) => p.id === message.payload.id);
        if (updated) await hub?.syncProviderAgentBindings(updated);
        pushProviders();
        pushAccounts();
      })();
      return;
    }
    if (message.type === 'fetchProviderModels') {
      void (async () => {
        const { requestId, providerId, apiKey, anthropicUrl, openaiChatUrl, openaiResponsesUrl } = message.payload;
        try {
          const effectiveKey =
            apiKey?.trim() ||
            (providerId
              ? (apiKeyCache.get(providerId) ?? (await platform.secrets.get(providerSecretKey(providerId)))?.trim())
              : undefined);
          const models = await fetchRemoteProviderModels({
            ...(effectiveKey ? { apiKey: effectiveKey } : {}),
            ...(anthropicUrl ? { anthropicUrl } : {}),
            ...(openaiChatUrl ? { openaiChatUrl } : {}),
            ...(openaiResponsesUrl ? { openaiResponsesUrl } : {}),
          });
          post({ type: 'providerModelsFetched', payload: { requestId, models } });
        } catch (error) {
          const errMsg = error instanceof Error ? error.message : String(error);
          post({ type: 'providerModelsFetched', payload: { requestId, models: [], error: errMsg } });
        }
      })();
      return;
    }
    if (message.type === 'fetchQuota') {
      const { requestId, force } = message.payload;
      void (async () => {
        // 用户在设置里关闭「获取订阅用量」时，彻底跳过凭据读取、网络请求与 CLI 探测。
        if (!isQuotaFetchEnabled()) {
          post({ type: 'quotaFetched', payload: { requestId, error: t('usage.unavailable') } });
          return;
        }
        // Claude / Antigravity / CodeBuddy 分别有自己的订阅额度来源；其它底层直接回 unavailable，
        // 不读凭据、不发请求。绑定第三方服务商时（Claude / CodeBuddy）实际消耗的是编程套餐额度，
        // 官方订阅额度不再适用，同样隐藏。切换账号/重启底层期间 active 会短暂置空，必须按 targetBackendId
        // 解析当前目标底层，避免误回退到 defaultBackendId（如 dsh）导致额度标识永久消失。
        let backendId = active?.backend.profile.id ?? targetBackendId;
        let profile = active?.backend.profile ?? profiles().find((p) => p.id === backendId);
        let providerId = quotaProviderFor(profile);
        if (!providerId || (providerId !== 'antigravity' && effectiveProviderFor(backendId))) {
          post({ type: 'quotaFetched', payload: { requestId, error: t('usage.unavailable') } });
          return;
        }
        // Antigravity / CodeBuddy 的 OAuth 槽位依赖共享磁盘凭据目录，
        // 若当前正处于切换账号槽位/重启底层过渡期，需等待磁盘槽位切换完成后再查询，避免串读旧账号。
        if (providerId === 'antigravity' || providerId === 'codebuddy') {
          await switching.catch(() => undefined);
          if (!isQuotaFetchEnabled()) {
            post({ type: 'quotaFetched', payload: { requestId, error: t('usage.unavailable') } });
            return;
          }
          backendId = active?.backend.profile.id ?? targetBackendId;
          profile = active?.backend.profile ?? profiles().find((p) => p.id === backendId);
          providerId = quotaProviderFor(profile);
          if (!providerId || (providerId !== 'antigravity' && effectiveProviderFor(backendId))) {
            post({ type: 'quotaFetched', payload: { requestId, error: t('usage.unavailable') } });
            return;
          }
        }
        if (force) {
          clearQuotaCacheFor(providerId);
        }
        try {
          const activeAccId =
            activeOfficialAccountIdForSession(backendId) ??
            activeOfficialAccountId(backendId, readBackendChannels(), readProviders(), readAccounts()) ??
            systemAccountId(backendId);
          const accCfg = isSystemAccountId(activeAccId)
            ? undefined
            : readAccounts().find((a) => a.id === activeAccId);
          // Antigravity 仅在确认磁盘/Keyring 凭据归属当前激活槽位后，通过官方 `agy -p /usage --output-format json` CLI 查询
          // （严禁直连 `cloudcode-pa.googleapis.com` 内部接口），避免切换账号时串号。
          let antigravityRawToken: string | undefined;
          let antigravityDiskMatchedSlot = false;
          let staleSystemSlotReplaced = false;
          let canUseAntigravityCli = false;
          if (providerId === 'antigravity') {
            const envNow = processEnv();
            const storedSlot = (await platform.secrets.get(accountSlotSecretKey(activeAccId)))?.trim();
            const diskPrimary = (await readAntigravityPrimaryTokenRaw(envNow))?.trim();
            const diskCandidate = isSystemAccountId(activeAccId)
              ? (diskPrimary && isAntigravityTokenUsable(diskPrimary)
                  ? diskPrimary
                  : ((await readAntigravityDiskTokenRaw(envNow))?.trim() ?? diskPrimary))
              : diskPrimary;
            let diskBelongsToCustomAccount = false;
            if (isSystemAccountId(activeAccId) && diskCandidate) {
              const otherAccounts = readAccounts().filter((a) => a.backendId === backendId);
              for (const other of otherAccounts) {
                const otherSlot = (await platform.secrets.get(accountSlotSecretKey(other.id)))?.trim();
                if (otherSlot && antigravityTokensSameAccount(otherSlot, diskCandidate)) {
                  diskBelongsToCustomAccount = true;
                  break;
                }
              }
            }
            if (storedSlot) {
              if (
                diskCandidate &&
                !diskBelongsToCustomAccount &&
                antigravityTokensSameAccount(storedSlot, diskCandidate) &&
                isNotOlderAntigravityToken(diskCandidate, storedSlot)
              ) {
                antigravityRawToken = diskCandidate;
                antigravityDiskMatchedSlot = true;
              } else if (
                isSystemAccountId(activeAccId) &&
                !isAntigravityTokenUsable(storedSlot) &&
                diskCandidate &&
                isAntigravityTokenUsable(diskCandidate) &&
                (!lastActiveAntigravityAccountId || lastActiveAntigravityAccountId === activeAccId)
              ) {
                // 系统默认槽位已过期且本机磁盘凭据有效时，确认磁盘凭据不属于其他自定义账号后再自愈恢复，严防串号
                if (!diskBelongsToCustomAccount) {
                  antigravityRawToken = diskCandidate;
                  antigravityDiskMatchedSlot = true;
                  staleSystemSlotReplaced = true;
                } else {
                  antigravityRawToken = storedSlot;
                }
              } else {
                antigravityRawToken = storedSlot;
              }
              canUseAntigravityCli = isSystemAccountId(activeAccId)
                ? !diskBelongsToCustomAccount && (!lastActiveAntigravityAccountId || lastActiveAntigravityAccountId === activeAccId)
                : lastActiveAntigravityAccountId === activeAccId || antigravityDiskMatchedSlot;
            } else if (!isSystemAccountId(activeAccId)) {
              post({ type: 'quotaFetched', payload: { requestId, error: t('usage.unavailable') } });
              return;
            } else if (lastActiveAntigravityAccountId && !isSystemAccountId(lastActiveAntigravityAccountId)) {
              post({ type: 'quotaFetched', payload: { requestId, error: t('usage.unavailable') } });
              return;
            } else {
              canUseAntigravityCli = !diskBelongsToCustomAccount;
            }
          }
          const accPatch = await prepareAccountLaunchPatch({
            backendId,
            accountId: activeAccId,
            ...(accCfg ? { account: accCfg } : {}),
            storageRoot,
            baseEnv: processEnv(),
            secrets: platform.secrets,
            activateSlot: false,
          });
          let codebuddyRawToken: string | undefined;
          if (providerId === 'codebuddy') {
            if (!isSystemAccountId(activeAccId) && accPatch.env.CODEBUDDY_API_KEY?.trim()) {
              // 独立 API Key 账号不串读磁盘 OAuth 槽位
              codebuddyRawToken = '';
            } else {
              const slotKey = accountSlotSecretKey(activeAccId);
              const storedSlot = (await platform.secrets.get(slotKey))?.trim();
              const canReadDisk = isSystemAccountId(activeAccId)
                ? !lastActiveCodebuddyAccountId || lastActiveCodebuddyAccountId === activeAccId
                : lastActiveCodebuddyAccountId === activeAccId && Boolean(storedSlot);
              let resolvedSlot = storedSlot;
              if (canReadDisk) {
                const diskRaw = (await readCodebuddyDiskAuthSnapshot(processEnv()))?.trim();
                if (diskRaw) {
                  resolvedSlot = diskRaw;
                  if (diskRaw !== storedSlot) {
                    await platform.secrets.store(slotKey, diskRaw).catch(() => undefined);
                  }
                }
              }
              codebuddyRawToken = resolvedSlot ?? '';
            }
          }
          const query =
            providerId === 'claude'
              ? queryClaudeQuota
              : providerId === 'antigravity'
                ? queryAntigravityQuota
                : queryCodebuddyQuota;
          const antigravityCliCommand =
            providerId === 'antigravity' && canUseAntigravityCli ? await resolveAntigravityCliCommand(profile) : undefined;
          const debugReasons: string[] = [];
          const rawTokenJson =
            providerId === 'antigravity'
              ? antigravityRawToken
              : providerId === 'codebuddy'
                ? codebuddyRawToken
                : undefined;
          const quota = await query({
            env: accPatch.env,
            getHttpProxy: () => platform.settings.getHttpProxy(),
            ...(rawTokenJson !== undefined ? { rawTokenJson } : {}),
            ...(antigravityCliCommand ? { cliCommand: antigravityCliCommand } : {}),
            ...(providerId === 'antigravity' && runtimeOptions.runAntigravityUsageCli
              ? { runCliUsage: runtimeOptions.runAntigravityUsageCli }
              : {}),
            onDebug: (detail) => {
              debugReasons.push(detail);
            },
          });
          // 先回传单播结果给请求方，再广播 accounts：避免 pushAccounts 变更账号 status 导致前端提前作废当前 requestId。
          post(
            quota
              ? { type: 'quotaFetched', payload: { requestId, quota } }
              : { type: 'quotaFetched', payload: { requestId, error: t('usage.unavailable') } },
          );
          const failureKey = `${backendId}:${activeAccId}`;
          if (quota) {
            lastQuotaFailureLog.delete(failureKey);
            if (providerId === 'antigravity') {
              if (staleSystemSlotReplaced && antigravityRawToken) {
                await platform.secrets.store(accountSlotSecretKey(activeAccId), antigravityRawToken).catch(() => undefined);
              } else if (
                antigravityDiskMatchedSlot ||
                (isSystemAccountId(activeAccId) && !antigravityRawToken) ||
                canUseAntigravityCli
              ) {
                await syncActiveAntigravitySlotFromDisk({
                  accountId: activeAccId,
                  secrets: platform.secrets,
                  env: accPatch.env,
                }).catch(() => undefined);
              }
            }
            const prev = accountInspections.get(activeAccId);
            accountInspections.set(activeAccId, {
              status: 'authenticated',
              ...(prev?.identity ? { identity: prev.identity } : {}),
              ...(prev?.plan ? { plan: prev.plan } : {}),
              ...(prev?.expiresAt !== undefined ? { expiresAt: prev.expiresAt } : {}),
              ...(prev?.hasSecret !== undefined ? { hasSecret: prev.hasSecret } : {}),
              ...(prev?.hasUsageCookie !== undefined ? { hasUsageCookie: prev.hasUsageCookie } : {}),
              quota,
              checkedAt: Date.now(),
            });
            if (prev?.quota?.queriedAt !== quota.queriedAt || prev?.status !== 'authenticated') {
              pushAccounts();
            }
            if (accountAutomation.autoSwitchEnabled) {
              void evaluateAutoSwitchRef(backendId);
            }
          } else {
            const reasonText = debugReasons.length > 0 ? debugReasons.join('; ') : 'unavailable';
            const traceEnabled = platform.settings.get<boolean>('backendTrace', false);
            const hasRuntimeFailure = debugReasons.some(
              (r) => r !== 'disk-token-missing' && r !== 'credentials-missing',
            );
            if (traceEnabled || (hasRuntimeFailure && lastQuotaFailureLog.get(failureKey) !== reasonText)) {
              if (hasRuntimeFailure) {
                lastQuotaFailureLog.set(failureKey, reasonText);
              }
              log(`订阅额度暂不可用（backend=${backendId}，provider=${providerId}，account=${activeAccId}，reason=${reasonText}）`);
            }
          }
        } catch (error) {
          if (platform.settings.get<boolean>('backendTrace', false)) {
            log(`订阅额度查询异常（backend=${backendId}）：${error instanceof Error ? error.message : String(error)}`);
          }
          // 额度查询失败不应该打扰用户，前端收到 unavailable 会隐藏标识。
          post({ type: 'quotaFetched', payload: { requestId, error: t('usage.unavailable') } });
        }
      })();
      return;
    }
    if (message.type === 'upsertAccount') {
      void (async () => {
        const payload = message.payload;
        if (payload.id && isSystemAccountId(payload.id)) {
          // 本机默认账号支持自定义名称（留空恢复自动识别邮箱 / 默认名称）及附加凭据（如 CodeBuddy usage-cookie）
          await saveSystemAccountLabel(payload.id, payload.label);
          if (payload.usageCookie !== undefined) {
            const cleanCookie = payload.usageCookie.trim();
            if (cleanCookie) await platform.secrets.store(accountCookieSecretKey(payload.id), cleanCookie);
            else await platform.secrets.delete(accountCookieSecretKey(payload.id));
            bumpAccountRevision(payload.backendId);
          }
          await inspectOneAccount(payload.backendId, payload.id, undefined, false);
          pushAccounts();
          syncManagedBackendsForChannelChange(payload.backendId);
          const displayLabel =
            readSystemAccountLabels()[payload.id] ||
            accountInspections.get(payload.id)?.identity ||
            t('account.systemDefault');
          post({ type: 'toast', payload: { level: 'info', text: t('account.saved', displayLabel) } });
          return;
        }
        const existingAccounts = readAccounts();
        const trimmedLabel = payload.label.trim();
        const effectiveLabel =
          trimmedLabel ||
          (payload.id ? accountInspections.get(payload.id)?.identity : undefined) ||
          nextAutoAccountLabel(payload.backendId, existingAccounts);
        const { accounts: nextAccounts, account: saved } = upsertAccountSetting(existingAccounts, {
          ...(payload.id ? { id: payload.id } : {}),
          backendId: payload.backendId,
          label: effectiveLabel,
          ...(payload.isolateSessions !== undefined ? { isolateSessions: payload.isolateSessions } : {}),
          ...(payload.region ? { region: payload.region } : {}),
          ...(payload.tags !== undefined ? { tags: payload.tags } : {}),
          ...(payload.notes !== undefined ? { notes: payload.notes } : {}),
          ...(payload.disabled !== undefined ? { disabled: payload.disabled } : {}),
        });
        if (payload.apiKey !== undefined) {
          const cleanKey = payload.apiKey.trim();
          if (cleanKey) await platform.secrets.store(accountApiKeySecretKey(saved.id), cleanKey);
          else await platform.secrets.delete(accountApiKeySecretKey(saved.id));
          bumpAccountRevision(saved.backendId);
        }
        if (payload.usageCookie !== undefined) {
          const cleanCookie = payload.usageCookie.trim();
          if (cleanCookie) await platform.secrets.store(accountCookieSecretKey(saved.id), cleanCookie);
          else await platform.secrets.delete(accountCookieSecretKey(saved.id));
          bumpAccountRevision(saved.backendId);
        }
        await writeSetting(undefined, 'accounts', nextAccounts.length > 0 ? nextAccounts : undefined);
        if (payload.setActive) {
          const lowerSavedBackend = saved.backendId.toLowerCase();
          const prevOwner = currentSlotOwner(saved.backendId);
          const wasActiveSaved = active?.backend.profile.id === saved.backendId;
          const managedSaved = managedBackends.get(saved.backendId);
          const perSessionSaved = isPerSessionProcessBackend(saved.backendId);
          const savedRunning = managedSaved ? isBackendRunningTurn(managedSaved) : false;
          const blockedByRunningTurn = savedRunning && (!perSessionSaved || lowerSavedBackend === 'codebuddy');
          clearQuotaCacheFor(quotaProviderFor(profiles().find((p) => p.id === saved.backendId)));
          const nextBinding: BackendChannelBinding = {
            mode: 'official',
            accountId: saved.id,
          };
          if (!blockedByRunningTurn) {
            const activeRef = activeSessionRefFor(saved.backendId);
            const activeSessionRunning =
              perSessionSaved && activeRef.sessionId
                ? (managedSaved?.backend.controller.isSessionRunning?.(activeRef.sessionId) ?? false)
                : false;
            const prevSig = managedSaved?.boundProviderSignature;
            const rollback = captureChannelRollback(saved.backendId, activeRef, prevSig);
            if (!activeSessionRunning) {
              if (activeRef.sessionId) {
                sessionChannels.setSessionChannel(saved.backendId, activeRef.sessionId, nextBinding);
              } else if (activeRef.tabKey) {
                sessionChannels.clearDraftTab(activeRef.tabKey);
              }
            }
            const nextChannels = setBackendChannelSetting(readBackendChannels(), saved.backendId, nextBinding);
            if (managedSaved) {
              managedSaved.boundProviderSignature = channelSignatureFor(saved.backendId, nextBinding);
            }
            await writeSetting(undefined, 'backendChannels', nextChannels);
            if (perSessionSaved) {
              if (lowerSavedBackend === 'codebuddy') {
                const sw = await switchCodebuddyCredentialSlot({
                  targetAccountId: saved.id,
                  ...(prevOwner ? { previousAccountId: prevOwner } : {}),
                  secrets: platform.secrets,
                  env: processEnv(),
                });
                if (sw.activated) lastActiveCodebuddyAccountId = saved.id;
              }
              if (managedSaved) {
                managedSaved.boundProviderSignature = boundProviderSignatureFor(saved.backendId);
                if (!activeSessionRunning) {
                  await managedSaved.backend.controller.onSessionChannelChanged?.(activeRef.sessionId);
                }
              }
            } else if (managedSaved || lowerSavedBackend === 'antigravity' || lowerSavedBackend === 'codebuddy') {
              void enqueueBackendTransition(async () => {
                const currentManaged = managedBackends.get(saved.backendId);
                if (currentManaged && isBackendRunningTurn(currentManaged)) {
                  await rollback(currentManaged);
                  return;
                }
                const isStillActive = active?.backend.profile.id === saved.backendId || (!active && wasActiveSaved);
                if (currentManaged) {
                  await stopAndDeleteManagedBackend(saved.backendId);
                }
                if (lowerSavedBackend === 'antigravity') {
                  const sw = await switchAntigravityCredentialSlot({
                    targetAccountId: saved.id,
                    ...(prevOwner ? { previousAccountId: prevOwner } : {}),
                    secrets: platform.secrets,
                    env: processEnv(),
                  });
                  if (sw.activated) lastActiveAntigravityAccountId = saved.id;
                } else if (lowerSavedBackend === 'codebuddy') {
                  const sw = await switchCodebuddyCredentialSlot({
                    targetAccountId: saved.id,
                    ...(prevOwner ? { previousAccountId: prevOwner } : {}),
                    secrets: platform.secrets,
                    env: processEnv(),
                  });
                  if (sw.activated) lastActiveCodebuddyAccountId = saved.id;
                }
                if (isStillActive) {
                  await activateBackend(saved.backendId, false);
                } else {
                  pushBackends();
                }
              });
            }
          } else {
            post({ type: 'toast', payload: { level: 'error', text: t('account.switchWhileRunning') } });
          }
        }
        if (payload.usageCookie !== undefined) {
          clearQuotaCacheFor(quotaProviderFor(profiles().find((p) => p.id === saved.backendId)));
        }
        await inspectOneAccount(saved.backendId, saved.id, saved, false);
        pushAccounts();
        syncManagedBackendsForChannelChange(saved.backendId);
        post({ type: 'toast', payload: { level: 'info', text: t('account.saved', saved.label) } });
      })();
      return;
    }
    if (message.type === 'deleteAccount') {
      void (async () => {
        const id = message.payload.id;
        if (isSystemAccountId(id)) return;
        const { accounts: nextAccounts, channels: nextChannels, removed } = deleteAccountSetting(
          readAccounts(),
          readBackendChannels(),
          id,
        );
        if (!removed) return;
        accountAuthFlow.cancel(id);
        await removeIsolatedAccountData({
          backendId: removed.backendId,
          accountId: removed.id,
          storageRoot,
          secrets: platform.secrets,
        });
        accountInspections.delete(id);
        sessionChannels.pruneAccount(removed.backendId, removed.id);
        await writeSetting(undefined, 'accounts', nextAccounts.length > 0 ? nextAccounts : undefined);
        await writeSetting(undefined, 'backendChannels', Object.keys(nextChannels).length > 0 ? nextChannels : undefined);
        bumpAccountRevision(removed.backendId);
        pushAccounts();
        syncManagedBackendsForChannelChange(removed.backendId);
        post({ type: 'toast', payload: { level: 'info', text: t('account.deleted', removed.label) } });
      })();
      return;
    }
    if (message.type === 'toggleAccountDisabled') {
      void (async () => {
        const { id, disabled } = message.payload;
        if (isSystemAccountId(id)) return;
        const { accounts: nextAccounts, target } = toggleAccountDisabledSetting(readAccounts(), id, disabled);
        if (!target) return;
        await writeSetting(undefined, 'accounts', nextAccounts);
        pushAccounts();
        post({
          type: 'toast',
          payload: {
            level: 'info',
            text: disabled ? t('account.disabled', target.label) : t('account.enabled', target.label),
          },
        });
      })();
      return;
    }
    if (message.type === 'refreshAccount') {
      void (async () => {
        const { id, backendId, includeQuota } = message.payload;
        if (refreshingAccountIds.has(id)) return;
        refreshingAccountIds.add(id);
        pushAccounts();
        try {
          const profile = profiles().find((p) => p.id === backendId);
          if (profile) clearQuotaCacheFor(quotaProviderFor(profile));
          const acc = isSystemAccountId(id) ? undefined : readAccounts().find((a) => a.id === id);
          await inspectOneAccount(backendId, id, acc, includeQuota !== false);
        } finally {
          refreshingAccountIds.delete(id);
          pushAccounts();
        }
        if (includeQuota !== false) {
          await evaluateAutoSwitchRef(backendId);
        }
      })();
      return;
    }
    if (message.type === 'setAccountAutomation') {
      void (async () => {
        const patch = message.payload;
        const next: AccountAutomationConfig = {
          ...accountAutomation,
          ...(patch.autoSwitchEnabled !== undefined ? { autoSwitchEnabled: patch.autoSwitchEnabled } : {}),
          ...(patch.autoSwitchThresholdPercent !== undefined
            ? { autoSwitchThresholdPercent: patch.autoSwitchThresholdPercent }
            : {}),
          ...(patch.autoSwitchStrategy !== undefined ? { autoSwitchStrategy: patch.autoSwitchStrategy } : {}),
          ...(patch.autoRefreshIntervalMin !== undefined
            ? { autoRefreshIntervalMin: patch.autoRefreshIntervalMin }
            : {}),
        };
        await persistAccountAutomation(next);
        syncAccountAutoRefreshTimer();
        pushAccounts();
        if (next.autoSwitchEnabled) {
          await evaluateAutoSwitchRef();
        }
      })();
      return;
    }
    if (message.type === 'importAccounts') {
      void (async () => {
        try {
          const { entries } = parseImportedAccountsJson(message.payload.rawJson, message.payload.defaultBackendId);
          if (entries.length === 0) {
            post({ type: 'toast', payload: { level: 'error', text: t('account.importEmpty') } });
            return;
          }
          let working = readAccounts();
          const knownBackendIds = new Set(profiles().map((p) => p.id));
          const fallbackBackendId =
            message.payload.defaultBackendId && knownBackendIds.has(message.payload.defaultBackendId)
              ? message.payload.defaultBackendId
              : undefined;
          const affectedBackends = new Set<string>();
          const savedIds: { readonly id: string; readonly backendId: string }[] = [];
          for (const entry of entries) {
            const targetBackendId = knownBackendIds.has(entry.backendId)
              ? entry.backendId
              : fallbackBackendId;
            if (!targetBackendId) continue;
            const { accounts: nextAccounts, account: saved } = upsertAccountSetting(working, {
              backendId: targetBackendId,
              label: entry.label,
              ...(entry.isolateSessions ? { isolateSessions: true } : {}),
              ...(entry.region ? { region: entry.region } : {}),
              ...(entry.tags ? { tags: entry.tags } : {}),
              ...(entry.notes ? { notes: entry.notes } : {}),
              ...(entry.disabled ? { disabled: true } : {}),
            });
            working = nextAccounts;
            affectedBackends.add(saved.backendId);
            savedIds.push({ id: saved.id, backendId: saved.backendId });
            if (entry.apiKey) {
              await platform.secrets.store(accountApiKeySecretKey(saved.id), entry.apiKey);
            }
            if (entry.usageCookie) {
              await platform.secrets.store(accountCookieSecretKey(saved.id), entry.usageCookie);
            }
            if (entry.antigravitySlotRaw) {
              await platform.secrets.store(accountSlotSecretKey(saved.id), entry.antigravitySlotRaw);
            } else if (entry.codebuddySlotRaw) {
              await platform.secrets.store(accountSlotSecretKey(saved.id), entry.codebuddySlotRaw);
            }
          }
          if (savedIds.length === 0) {
            post({ type: 'toast', payload: { level: 'error', text: t('account.importEmpty') } });
            return;
          }
          await writeSetting(undefined, 'accounts', working);
          for (const bid of affectedBackends) bumpAccountRevision(bid);
          await Promise.all(
            savedIds.map(({ id, backendId }) =>
              inspectOneAccount(
                backendId,
                id,
                working.find((a) => a.id === id),
                false,
              ),
            ),
          );
          pushAccounts();
          post({ type: 'toast', payload: { level: 'info', text: t('account.imported', savedIds.length) } });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          post({ type: 'toast', payload: { level: 'error', text: t('account.importFailed', msg) } });
        }
      })();
      return;
    }
    if (message.type === 'exportAccounts') {
      void (async () => {
        const { requestId, includeSecrets, backendId } = message.payload;
        const all = readAccounts().filter((a) => !backendId || a.backendId === backendId);
        const secretsMap = new Map<string, ExportedAccountSecretBundle>();
        if (includeSecrets) {
          await Promise.all(
            all.map(async (acc) => {
              const [apiKey, usageCookie, slotRaw] = await Promise.all([
                platform.secrets.get(accountApiKeySecretKey(acc.id)),
                platform.secrets.get(accountCookieSecretKey(acc.id)),
                platform.secrets.get(accountSlotSecretKey(acc.id)),
              ]);
              if (apiKey || usageCookie || slotRaw) {
                secretsMap.set(acc.id, {
                  ...(apiKey ? { apiKey } : {}),
                  ...(usageCookie ? { usageCookie } : {}),
                  ...(slotRaw ? { slotRaw } : {}),
                });
              }
            }),
          );
        }
        const enriched = all.map((acc) => {
          const identity = accountInspections.get(acc.id)?.identity;
          return { ...acc, ...(identity ? { identity } : {}) };
        });
        const json = buildAccountsExportJson(enriched, secretsMap, {
          includeSecrets: includeSecrets === true,
        });
        post({
          type: 'accountsExported',
          payload: {
            requestId,
            json,
            count: all.length,
            includesSecrets: includeSecrets === true,
          },
        });
      })();
      return;
    }
    if (message.type === 'loginAccount') {
      void (async () => {
        const { id, backendId: requestedBackend } = message.payload;
        const configured = readAccounts();
        const foundAccount = isSystemAccountId(id) ? undefined : configured.find((a) => a.id === id);
        const backendId =
          foundAccount?.backendId ??
          (isSystemAccountId(id) ? id.slice('system:'.length) : requestedBackend?.trim() ?? '');
        const profile = profiles().find((p) => p.id === backendId);
        if (!profile) return;
        if (profile.kind === 'dsh') {
          if (isSystemAccountId(id)) {
            await executeCommand('configureApiKey');
            await inspectOneAccount(profile.id, id, undefined, false);
            pushAccounts();
          }
          return;
        }
        const prevOwner = currentSlotOwner(profile.id);
        await accountAuthFlow.startLogin({
          backendId: profile.id,
          backendName: profile.name,
          accountId: id,
          ...(foundAccount ? { account: foundAccount } : {}),
          ...(profile.kind === 'acp' ? { acpCommand: profile.command } : {}),
          ...(prevOwner ? { previousActiveAccountId: prevOwner } : {}),
        });
      })();
      return;
    }
    if (message.type === 'cancelAccountLogin') {
      accountAuthFlow.cancel(message.payload.id, { dismiss: message.payload.dismiss === true });
      return;
    }
    if (message.type === 'submitAccountLoginCode') {
      if (!accountAuthFlow.submitAuthCode(message.payload.id, message.payload.code)) {
        post({ type: 'toast', payload: { level: 'error', text: t('account.loginCodeNotAccepted') } });
      }
      return;
    }
    if (message.type === 'logoutAccount') {
      void (async () => {
        const id = message.payload.id;
        const foundAccount = isSystemAccountId(id) ? undefined : readAccounts().find((a) => a.id === id);
        const backendId = foundAccount?.backendId ?? (isSystemAccountId(id) ? id.slice('system:'.length) : '');
        if (!backendId) return;
        accountAuthFlow.cancel(id);
        await clearAccountCredentials({
          backendId,
          accountId: id,
          storageRoot,
          baseEnv: processEnv(),
          secrets: platform.secrets,
        });
        accountInspections.delete(id);
        clearQuotaCacheFor(quotaProviderFor(profiles().find((p) => p.id === backendId)));
        bumpAccountRevision(backendId);
        await inspectOneAccount(backendId, id, foundAccount, false);
        pushAccounts();
        syncManagedBackendsForChannelChange(backendId);
        post({ type: 'toast', payload: { level: 'info', text: t('account.loggedOut') } });
      })();
      return;
    }
    if (message.type === 'refreshAccounts') {
      void refreshAccountInspections({
        ...(message.payload.backendId ? { backendId: message.payload.backendId } : {}),
        includeQuota: message.payload.includeQuota !== false,
      });
      return;
    }
    if (message.type === 'setBackendChannel') {
      void (async () => {
        const {
          backendId,
          mode,
          accountId,
          providerId,
          scope,
          sessionId: requestedSessionId,
          tabKey: requestedTabKey,
        } = message.payload;
        const profile = profiles().find((p) => p.id === backendId);
        if (!profile) return;
        const isSessionScope = scope === 'session';
        const managedList = allManagedForBackend(backendId);
        const curTab = unifiedTabs.current;
        const targetSessionId =
          requestedSessionId?.trim() ||
          (curTab?.backendId === backendId
            ? curTab.sessionId
            : active?.backend.profile.id === backendId
              ? active.backend.controller.peekSnapshot?.().session.id
              : undefined);
        const targetTabKey =
          requestedTabKey?.trim() || (curTab?.backendId === backendId ? curTab.key : undefined);
        const perSessionProcess = isPerSessionProcessBackend(backendId);
        const lowerBackend = backendId.toLowerCase();

        if (isSessionScope && perSessionProcess) {
          const targetRunning = managedList.some((entry) =>
            entry.backend.controller.isSessionRunning
              ? entry.backend.controller.isSessionRunning(targetSessionId)
              : isBackendRunningTurn(entry),
          );
          if (targetRunning) {
            post({ type: 'toast', payload: { level: 'error', text: t('account.switchWhileRunning') } });
            return;
          }
          // CodeBuddy 官方 OAuth 账号共享本机磁盘槽位：若有其他会话仍在执行回合，禁止切换官方磁盘槽位以免串号
          if (lowerBackend === 'codebuddy' && mode === 'official' && managedList.some((entry) => isBackendRunningTurn(entry))) {
            post({ type: 'toast', payload: { level: 'error', text: t('account.switchWhileRunning') } });
            return;
          }
        } else if (managedList.some((entry) => isBackendRunningTurn(entry))) {
          post({ type: 'toast', payload: { level: 'error', text: t('account.switchWhileRunning') } });
          return;
        }

        const caps = backendCapabilities(profile);
        const wasActiveBackend = active?.backend.profile.id === backendId;
        const prevOwner = mode === 'official' ? currentSlotOwner(backendId) : undefined;
        let nextBinding: BackendChannelBinding;
        if (mode === 'provider') {
          if (caps.protocols.kind !== 'supported') {
            post({ type: 'toast', payload: { level: 'error', text: t('account.providerUnsupported', profile.name) } });
            return;
          }
          const providers = readProviders();
          const target = providers.find((p) => p.id === providerId);
          if (!target) {
            post({ type: 'toast', payload: { level: 'error', text: t('account.providerMissing') } });
            return;
          }
          const ready = isProviderReadyForBackend(target, profile, {
            protocolGatewayEnabled: readProtocolGatewayEnabled(),
          });
          if (!ready) {
            post({ type: 'toast', payload: { level: 'error', text: t('account.providerIncompatible', target.name, profile.name) } });
            return;
          }
          nextBinding = { mode: 'provider', providerId: target.id };
        } else {
          const targetAccountId = accountId?.trim() || systemAccountId(backendId);
          nextBinding = { mode: 'official', accountId: targetAccountId };
          // 清除目标账号在内存里缓存的旧额度，避免切换瞬间前端闪现过期的历史额度
          const prevInsp = accountInspections.get(targetAccountId);
          if (prevInsp?.quota) {
            const { quota: _staleQuota, ...restInsp } = prevInsp;
            accountInspections.set(targetAccountId, restInsp);
          }
        }
        clearQuotaCacheFor(quotaProviderFor(profile));

        if (isSessionScope) {
          // 修改当前会话/标签的渠道绑定，并同步持久化为该智能体的默认渠道（下次新建会话或退出重进后默认选中上次使用的账号）；
          // 其他已提交的历史会话已在 sessionChannels 中保存各自快照，不会受影响。
          const existingManaged = managedBackends.get(backendId);
          const prevSig = existingManaged?.boundProviderSignature;
          const rollback = captureChannelRollback(
            backendId,
            {
              ...(targetSessionId ? { sessionId: targetSessionId } : {}),
              ...(targetTabKey ? { tabKey: targetTabKey } : {}),
            },
            prevSig,
          );
          if (targetSessionId) {
            sessionChannels.setSessionChannel(backendId, targetSessionId, nextBinding);
          } else if (targetTabKey) {
            sessionChannels.setDraftTabChannel(targetTabKey, backendId, nextBinding);
          }
          const nextChannels = setBackendChannelSetting(readBackendChannels(), backendId, nextBinding);
          if (existingManaged) {
            // 提前同步签名，避免写入 backendChannels 触发 onDidChangeConfiguration 导致二次重启
            existingManaged.boundProviderSignature = channelSignatureFor(backendId, nextBinding);
          }
          await writeSetting(undefined, 'backendChannels', nextChannels);
          const needsSlotSwitch =
            nextBinding.mode === 'official' && (lowerBackend === 'antigravity' || lowerBackend === 'codebuddy');
          if (perSessionProcess) {
            if (needsSlotSwitch && lowerBackend === 'codebuddy' && nextBinding.mode === 'official') {
              const targetAccountId = nextBinding.accountId ?? systemAccountId(backendId);
              const sw = await switchCodebuddyCredentialSlot({
                targetAccountId,
                ...(prevOwner ? { previousAccountId: prevOwner } : {}),
                secrets: platform.secrets,
                env: processEnv(),
              });
              if (sw.activated) lastActiveCodebuddyAccountId = targetAccountId;
            }
            for (const entry of managedList) {
              entry.boundProviderSignature = boundProviderSignatureFor(backendId);
              await entry.backend.controller.onSessionChannelChanged?.(targetSessionId);
            }
            pushAccounts();
            pushProviders();
            pushBackends();
            if (wasActiveBackend && active) {
              const snap = withUnifiedTabs(active.backend.controller.peekSnapshot?.() ?? active.backend.controller.snapshot());
              post({ type: 'session', payload: snap.session });
              post({ type: 'models', payload: snap.models });
            }
          } else {
            pushAccounts();
            pushProviders();
            pushBackends();
            if (existingManaged || needsSlotSwitch) {
              void enqueueBackendTransition(async () => {
                const currentManaged = managedBackends.get(backendId);
                if (currentManaged && isBackendRunningTurn(currentManaged)) {
                  await rollback(currentManaged);
                  return;
                }
                const isStillActive = active?.backend.profile.id === backendId || (!active && wasActiveBackend);
                if (currentManaged) {
                  await stopAndDeleteManagedBackend(backendId);
                }
                if (nextBinding.mode === 'official' && lowerBackend === 'antigravity') {
                  const targetAccountId = nextBinding.accountId ?? systemAccountId(backendId);
                  const sw = await switchAntigravityCredentialSlot({
                    targetAccountId,
                    ...(prevOwner ? { previousAccountId: prevOwner } : {}),
                    secrets: platform.secrets,
                    env: processEnv(),
                  });
                  if (sw.activated) lastActiveAntigravityAccountId = targetAccountId;
                }
                if (isStillActive) {
                  await activateBackend(
                    backendId,
                    false,
                    targetSessionId ? { targetSessionId } : { openBlank: true },
                  );
                } else {
                  pushBackends();
                }
              });
            }
          }
        } else {
          // 设置页 / 命令面板切换：修改该智能体的全局默认渠道，并同步更新当前活动标签的渠道绑定，
          // 确保当前会话立即生效且退出重进后保持选中；其他已提交的历史会话仍保持各自独立绑定。
          const activeRef = activeSessionRefFor(backendId);
          const existingManaged = managedBackends.get(backendId);
          const prevSig = existingManaged?.boundProviderSignature;
          const rollback = captureChannelRollback(backendId, activeRef, prevSig);
          if (activeRef.sessionId) {
            sessionChannels.setSessionChannel(backendId, activeRef.sessionId, nextBinding);
          } else if (activeRef.tabKey) {
            sessionChannels.clearDraftTab(activeRef.tabKey);
          }
          const nextChannels = setBackendChannelSetting(readBackendChannels(), backendId, nextBinding);
          if (existingManaged) {
            // 提前同步签名，避免 onDidChangeConfiguration 重复触发一次并行重启
            existingManaged.boundProviderSignature = channelSignatureFor(backendId, nextBinding);
          }
          await writeSetting(undefined, 'backendChannels', nextChannels);
          pushAccounts();
          pushProviders();
          pushBackends();
          const needsSlotSwitch =
            nextBinding.mode === 'official' &&
            (lowerBackend === 'antigravity' || lowerBackend === 'codebuddy');
          if (perSessionProcess) {
            if (needsSlotSwitch && lowerBackend === 'codebuddy' && nextBinding.mode === 'official') {
              const targetAccountId = nextBinding.accountId ?? systemAccountId(backendId);
              const sw = await switchCodebuddyCredentialSlot({
                targetAccountId,
                ...(prevOwner ? { previousAccountId: prevOwner } : {}),
                secrets: platform.secrets,
                env: processEnv(),
              });
              if (sw.activated) lastActiveCodebuddyAccountId = targetAccountId;
            }
            for (const entry of managedList) {
              entry.boundProviderSignature = boundProviderSignatureFor(backendId);
              await entry.backend.controller.onSessionChannelChanged?.(activeRef.sessionId);
            }
            if (wasActiveBackend && active) {
              const snap = withUnifiedTabs(active.backend.controller.peekSnapshot?.() ?? active.backend.controller.snapshot());
              post({ type: 'session', payload: snap.session });
              post({ type: 'models', payload: snap.models });
            }
          } else if (existingManaged || needsSlotSwitch) {
            void enqueueBackendTransition(async () => {
              const currentManaged = managedBackends.get(backendId);
              if (currentManaged && isBackendRunningTurn(currentManaged)) {
                await rollback(currentManaged);
                return;
              }
              const isStillActive = active?.backend.profile.id === backendId || (!active && wasActiveBackend);
              // 先彻底停止旧账号的底层进程，再切换磁盘凭据槽位，防止退出中的旧进程回写旧账号 token 覆盖新槽位
              if (currentManaged) {
                await stopAndDeleteManagedBackend(backendId);
              }
              if (nextBinding.mode === 'official') {
                const targetAccountId = nextBinding.accountId ?? systemAccountId(backendId);
                if (lowerBackend === 'antigravity') {
                  const sw = await switchAntigravityCredentialSlot({
                    targetAccountId,
                    ...(prevOwner ? { previousAccountId: prevOwner } : {}),
                    secrets: platform.secrets,
                    env: processEnv(),
                  });
                  if (sw.activated) lastActiveAntigravityAccountId = targetAccountId;
                } else if (lowerBackend === 'codebuddy') {
                  const sw = await switchCodebuddyCredentialSlot({
                    targetAccountId,
                    ...(prevOwner ? { previousAccountId: prevOwner } : {}),
                    secrets: platform.secrets,
                    env: processEnv(),
                  });
                  if (sw.activated) lastActiveCodebuddyAccountId = targetAccountId;
                }
              }
              if (isStillActive) {
                await activateBackend(
                  backendId,
                  false,
                  activeRef.sessionId ? { targetSessionId: activeRef.sessionId } : undefined,
                );
              } else {
                pushBackends();
              }
            });
          } else {
            syncManagedBackendsForChannelChange(backendId);
          }
        }
        const sysId = systemAccountId(backendId);
        const channelLabel =
          nextBinding.mode === 'provider'
            ? (readProviders().find((p) => p.id === nextBinding.providerId)?.name ?? nextBinding.providerId)
            : nextBinding.accountId && !isSystemAccountId(nextBinding.accountId)
              ? (readAccounts().find((a) => a.id === nextBinding.accountId)?.label ?? t('account.systemDefault'))
              : (readSystemAccountLabels()[sysId] || accountInspections.get(sysId)?.identity || t('account.systemDefault'));
        post({
          type: 'toast',
          payload: {
            level: 'info',
            text:
              nextBinding.mode === 'provider'
                ? t('account.switchedToProvider', profile.name, channelLabel)
                : t('account.switchedToOfficial', profile.name, channelLabel),
          },
        });
      })();
      return;
    }
    if (message.type === 'testNotification') {
      void notifierFor(active?.backend.profile.id ?? defaultBackendId).sendTest(
        t('notify.test'),
        active?.lastObservedSessionId,
      );
      return;
    }
    if (message.type === 'scanGitSkills') {
      void (async () => {
        if (!platform.isWorkspaceTrusted()) {
          post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return;
        }
        if (skillsScanning) return;
        skillsScanning = true;
        skillsError = undefined;
        pushExtensions();
        try {
          skillsScanned = await scanSkillsFromGit({
            repoUrl: message.payload.repoUrl,
            ...(message.payload.ref ? { ref: message.payload.ref } : {}),
            ...(message.payload.subpath ? { subpath: message.payload.subpath } : {}),
            env: processEnv(),
          });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          skillsError = msg;
          post({ type: 'toast', payload: { level: 'error', text: t('skills.scanFailed', msg) } });
        } finally {
          skillsScanning = false;
          pushExtensions();
        }
      })();
      return;
    }
    if (message.type === 'installGitSkills') {
      void (async () => {
        if (!platform.isWorkspaceTrusted()) {
          post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return;
        }
        if (skillsInstalling) return;
        skillsInstalling = true;
        skillsError = undefined;
        pushExtensions();
        try {
          const res = await installSkillsFromGit({
            storageRoot,
            repoUrl: message.payload.repoUrl,
            ...(message.payload.ref ? { ref: message.payload.ref } : {}),
            ...(message.payload.subpath ? { subpath: message.payload.subpath } : {}),
            ...(message.payload.selectedSubpaths ? { selectedSubpaths: message.payload.selectedSubpaths } : {}),
            ...(message.payload.agents ? { agents: message.payload.agents } : {}),
            env: processEnv(),
          });
          installedSkills = res.all;
          skillsScanned = undefined;
          post({
            type: 'toast',
            payload: {
              level: 'info',
              text: t('skills.installOk', res.installed.length, res.installed.map((s) => s.name).join(', ')),
            },
          });
          reloadActiveIfExtensionsChanged();
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          skillsError = msg;
          post({ type: 'toast', payload: { level: 'error', text: t('skills.installFailed', msg) } });
        } finally {
          skillsInstalling = false;
          pushExtensions();
        }
      })();
      return;
    }
    if (message.type === 'updateSkill') {
      void (async () => {
        installedSkills = await updateSkillEntry({
          storageRoot,
          id: message.payload.id,
          ...(message.payload.enabled !== undefined ? { enabled: message.payload.enabled } : {}),
          ...(message.payload.agents !== undefined ? { agents: message.payload.agents } : {}),
        });
        pushExtensions();
        reloadActiveIfExtensionsChanged();
      })();
      return;
    }
    if (message.type === 'syncSkill') {
      void (async () => {
        if (!platform.isWorkspaceTrusted()) {
          post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return;
        }
        const id = message.payload.id;
        if (skillBusy.has(id)) return;
        skillBusy.set(id, 'updating');
        pushExtensions();
        try {
          installedSkills = await syncInstalledSkill({
            storageRoot,
            id,
            env: processEnv(),
          });
          const updated = installedSkills.find((s) => s.id === id);
          post({
            type: 'toast',
            payload: { level: 'info', text: t('skills.syncOk', updated?.name ?? id) },
          });
          reloadActiveIfExtensionsChanged();
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          post({ type: 'toast', payload: { level: 'error', text: t('skills.syncFailed', msg) } });
        } finally {
          skillBusy.delete(id);
          pushExtensions();
        }
      })();
      return;
    }
    if (message.type === 'deleteSkill') {
      void (async () => {
        const id = message.payload.id;
        const oldName = installedSkills.find((s) => s.id === id)?.name ?? id;
        installedSkills = await deleteInstalledSkill(storageRoot, id);
        pushExtensions();
        post({ type: 'toast', payload: { level: 'info', text: t('skills.deleted', oldName) } });
        reloadActiveIfExtensionsChanged();
      })();
      return;
    }
    if (message.type === 'scanAgentSkills') {
      void (async () => {
        if (skillsScanningImport) return;
        skillsScanningImport = true;
        pushExtensions();
        try {
          const existingIds = new Set(installedSkills.map((s) => s.id));
          const scanned = await scanAgentSkills({
            workspacePath,
            storageRoot,
            existingIds,
          });
          skillImportCandidates = scanned.items;
          skillScannedSources = scanned.scannedSources;
        } finally {
          skillsScanningImport = false;
          pushExtensions();
        }
      })();
      return;
    }
    if (message.type === 'pickLocalSkillDir') {
      void (async () => {
        const picked = await platform.pickOpenDialog({
          canSelectMany: false,
          canSelectFiles: false,
          canSelectFolders: true,
          defaultPath: workspacePath,
          title: t('skills.pickDirTitle'),
        });
        const folderPath = picked[0];
        if (!folderPath) return;
        const existingIds = new Set(installedSkills.map((s) => s.id));
        const fromDir = await scanLocalSkillDirectory(folderPath, existingIds).catch(() => []);
        if (fromDir.length === 0) {
          post({ type: 'toast', payload: { level: 'info', text: t('skills.noSkillsInDir') } });
          return;
        }
        const prev = skillImportCandidates ?? [];
        const newKeys = new Set(fromDir.map((item) => item.key));
        skillImportCandidates = [...fromDir, ...prev.filter((item) => !newKeys.has(item.key))];
        skillScannedSources = [...new Set([...(skillScannedSources ?? []), folderPath])];
        pushExtensions();
      })();
      return;
    }
    if (message.type === 'importLocalSkills') {
      void (async () => {
        if (!platform.isWorkspaceTrusted()) {
          post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return;
        }
        if (skillsInstalling) return;
        skillsInstalling = true;
        skillsError = undefined;
        pushExtensions();
        try {
          const res = await importLocalSkills({
            storageRoot,
            skills: message.payload.skills,
            ...(message.payload.agents ? { agents: message.payload.agents } : {}),
          });
          installedSkills = res.all;
          skillImportCandidates = undefined;
          post({
            type: 'toast',
            payload: {
              level: 'info',
              text: t('skills.imported', res.installed.length, res.installed.map((s) => s.name).join(', ')),
            },
          });
          reloadActiveIfExtensionsChanged();
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          skillsError = msg;
          post({ type: 'toast', payload: { level: 'error', text: t('skills.importFailed', msg) } });
        } finally {
          skillsInstalling = false;
          pushExtensions();
        }
      })();
      return;
    }
    if (message.type === 'upsertMcpServer') {
      void (async () => {
        const next = upsertMcpServerSetting(platform.settings.get<unknown>('mcpServers', []), message.payload);
        await writeSetting(undefined, 'mcpServers', next.length > 0 ? next : undefined);
        const savedId = normalizeMcpId(message.payload.id?.trim() || message.payload.name);
        mcpProbeSeq.set(savedId, (mcpProbeSeq.get(savedId) ?? 0) + 1);
        mcpStatuses.delete(savedId);
        pushExtensions();
        post({ type: 'toast', payload: { level: 'info', text: t('mcp.saved', message.payload.name) } });
        reloadActiveIfExtensionsChanged();
        const savedServer = readMcpServers().find((s) => s.id === savedId);
        if (savedServer?.enabled) {
          void probeOneMcpServer(savedServer);
        }
      })();
      return;
    }
    if (message.type === 'toggleMcpServer') {
      void (async () => {
        const next = toggleMcpServerSetting(platform.settings.get<unknown>('mcpServers', []), message.payload);
        await writeSetting(undefined, 'mcpServers', next.length > 0 ? next : undefined);
        if (message.payload.enabled === false) {
          mcpProbeSeq.set(message.payload.id, (mcpProbeSeq.get(message.payload.id) ?? 0) + 1);
          mcpStatuses.delete(message.payload.id);
        }
        pushExtensions();
        reloadActiveIfExtensionsChanged();
        if (message.payload.enabled === true) {
          const target = readMcpServers().find((s) => s.id === message.payload.id);
          if (target) void probeOneMcpServer(target);
        }
      })();
      return;
    }
    if (message.type === 'deleteMcpServer') {
      void (async () => {
        const id = message.payload.id;
        const oldName = readMcpServers().find((s) => s.id === id)?.name ?? id;
        const next = deleteMcpServerSetting(platform.settings.get<unknown>('mcpServers', []), id);
        await writeSetting(undefined, 'mcpServers', next.length > 0 ? next : undefined);
        if (activeMcpOAuth?.serverId === id) {
          activeMcpOAuth.handle.cancel();
          activeMcpOAuth = undefined;
        }
        if (mcpOAuthProgress?.serverId === id) {
          mcpOAuthProgress = undefined;
        }
        await mcpOAuthStore.delete(id);
        mcpOAuthRevision += 1;
        mcpProbeSeq.set(id, (mcpProbeSeq.get(id) ?? 0) + 1);
        mcpStatuses.delete(id);
        pushExtensions();
        post({ type: 'toast', payload: { level: 'info', text: t('mcp.deleted', oldName) } });
        reloadActiveIfExtensionsChanged();
      })();
      return;
    }
    if (message.type === 'probeMcpServers') {
      const servers = readMcpServers();
      const targetId = message.payload.id;
      if (targetId) {
        const target = servers.find((s) => s.id === targetId);
        if (target) void probeOneMcpServer(target);
      } else {
        probeMcpServerBatch(servers);
      }
      return;
    }
    if (message.type === 'startMcpOAuth') {
      void (async () => {
        const server = readMcpServers().find((s) => s.id === message.payload.id);
        if (!server || server.transport === 'stdio' || !server.url) {
          post({ type: 'toast', payload: { level: 'error', text: t('mcp.oauthUnsupported') } });
          return;
        }
        activeMcpOAuth?.handle.cancel();
        const fetchImpl = runtimeOptions.fetchImpl ?? createProxyAwareFetch(() => platform.settings.getHttpProxy());
        const wwwAuthenticate = mcpStatuses.get(server.id)?.authChallenge;
        mcpOAuthProgress = { serverId: server.id, phase: 'discovering' };
        pushExtensions();

        const handle = startMcpLoopbackOAuth({
          serverName: server.name,
          serverUrl: server.url,
          wwwAuthenticate,
          clientId: message.payload.clientId,
          scopes: message.payload.scopes,
          fetchImpl,
          onPhase: (phase, authUrl) => {
            mcpOAuthProgress = {
              serverId: server.id,
              phase,
              ...(authUrl ? { authUrl } : {}),
            };
            pushExtensions();
            if (phase === 'waiting_browser' && authUrl) {
              void platform.openExternal(authUrl);
            }
          },
        });
        activeMcpOAuth = { serverId: server.id, handle };
        try {
          const token = await handle.promise;
          await mcpOAuthStore.save(server.id, token);
          mcpOAuthRevision += 1;
          mcpOAuthProgress = undefined;
          if (activeMcpOAuth?.serverId === server.id) activeMcpOAuth = undefined;
          pushExtensions();
          post({ type: 'toast', payload: { level: 'info', text: t('mcp.oauthSuccess', server.name) } });
          reloadActiveIfExtensionsChanged();
          void probeOneMcpServer(server);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (activeMcpOAuth?.serverId === server.id) activeMcpOAuth = undefined;
          mcpOAuthProgress = msg.includes('cancelled')
            ? undefined
            : { serverId: server.id, phase: 'error', error: msg };
          pushExtensions();
          if (!msg.includes('cancelled')) {
            post({ type: 'toast', payload: { level: 'error', text: t('mcp.oauthFailed', server.name, msg) } });
          }
        }
      })();
      return;
    }
    if (message.type === 'cancelMcpOAuth') {
      if (activeMcpOAuth && activeMcpOAuth.serverId === message.payload.id) {
        activeMcpOAuth.handle.cancel();
        activeMcpOAuth = undefined;
      }
      if (mcpOAuthProgress?.serverId === message.payload.id) {
        mcpOAuthProgress = undefined;
        pushExtensions();
      }
      return;
    }
    if (message.type === 'revokeMcpOAuth') {
      void (async () => {
        const id = message.payload.id;
        const server = readMcpServers().find((s) => s.id === id);
        await mcpOAuthStore.delete(id);
        mcpOAuthRevision += 1;
        mcpStatuses.delete(id);
        pushExtensions();
        post({ type: 'toast', payload: { level: 'info', text: t('mcp.oauthRevoked', server?.name ?? id) } });
        reloadActiveIfExtensionsChanged();
        if (server?.enabled) void probeOneMcpServer(server);
      })();
      return;
    }
    if (message.type === 'scanAgentMcpConfigs') {
      void (async () => {
        if (mcpScanningImport) return;
        mcpScanningImport = true;
        pushExtensions();
        try {
          const existingIds = new Set(readMcpServers().map((s) => s.id));
          const scanned = await scanAgentMcpConfigs({
            workspacePath,
            dshProfile: safeProfile(platform.settings.get<string>('dsh.profile', 'web') || 'web'),
            existingIds,
          });
          mcpImportCandidates = scanned.items;
          mcpScannedSources = scanned.scannedSources;
        } finally {
          mcpScanningImport = false;
          pushExtensions();
        }
      })();
      return;
    }
    if (message.type === 'pickMcpConfigFile') {
      void (async () => {
        const picked = await platform.pickOpenDialog({
          canSelectMany: false,
          canSelectFiles: true,
          canSelectFolders: false,
          defaultPath: workspacePath,
          title: t('mcp.pickConfigTitle'),
          filters: {
            'MCP Config': ['json', 'jsonc', 'toml', 'yaml', 'yml'],
          },
        });
        const filePath = picked[0];
        if (!filePath) return;
        const content = await platform.workbench.readFile(filePath);
        if (!content) return;
        const parsed = parseMcpConfigFileContent(content, filePath, workspacePath);
        if (parsed.length === 0) {
          post({ type: 'toast', payload: { level: 'info', text: t('mcp.noServersInFile') } });
          return;
        }
        const existingIds = new Set(readMcpServers().map((s) => s.id));
        const fromFile: McpImportCandidate[] = parsed.map((server) => ({
          key: `file:${filePath}:${server.name}`,
          ...server,
          sourceAgentId: 'file',
          sourceAgentName: basename(filePath),
          sourcePath: filePath,
          ...(existingIds.has(normalizeMcpId(server.name)) ? { conflict: true } : {}),
        }));
        const prev = mcpImportCandidates ?? [];
        const prevKeys = new Set(fromFile.map((item) => item.key));
        mcpImportCandidates = [...fromFile, ...prev.filter((item) => !prevKeys.has(item.key))];
        mcpScannedSources = [...new Set([...(mcpScannedSources ?? []), filePath])];
        pushExtensions();
      })();
      return;
    }
    if (message.type === 'fetchSkillMarket') {
      void (async () => {
        const seq = ++skillMarketSeq;
        const sort = message.payload.sort ?? skillMarket?.sort ?? 'all-time';
        const page = message.payload.page ?? 0;
        const query = message.payload.query?.trim() || undefined;
        const isAppendPage = !query && page > 0 && skillMarket?.source === 'online' && (skillMarket.sort ?? 'all-time') === sort;
        const baseItems = isAppendPage ? (skillMarket?.items ?? []) : (skillMarket?.items ?? []);
        skillMarket = {
          items: baseItems,
          source: skillMarket?.source ?? 'fallback',
          loading: true,
          sort,
          page: isAppendPage ? (skillMarket?.page ?? 0) : page,
          ...(query ? { query } : {}),
          ...(skillMarket?.total !== undefined && isAppendPage ? { total: skillMarket.total } : {}),
          ...(skillMarket?.hasMore !== undefined && isAppendPage ? { hasMore: skillMarket.hasMore } : {}),
          ...(skillMarket?.updatedAt ? { updatedAt: skillMarket.updatedAt } : {}),
        };
        pushExtensions();
        const next = await fetchOnlineSkillMarket({
          query,
          sort,
          page,
          force: message.payload.force,
          getHttpProxy: () => platform.settings.getHttpProxy(),
        });
        if (seq !== skillMarketSeq) return;
        if (next.source === 'fallback' && next.error) {
          log(`在线技能市场请求失败，已回退离线精选：${next.error}`);
        }
        if (isAppendPage && next.source === 'online') {
          const seen = new Set(baseItems.map((item) => `${item.repo.toLowerCase()}:${(item.skillId ?? item.name).toLowerCase()}`));
          const appended = [...baseItems];
          for (const item of next.items) {
            const key = `${item.repo.toLowerCase()}:${(item.skillId ?? item.name).toLowerCase()}`;
            if (seen.has(key)) continue;
            seen.add(key);
            appended.push(item);
          }
          skillMarket = {
            ...next,
            items: appended,
          };
        } else if (isAppendPage && next.source === 'fallback') {
          skillMarket = {
            items: baseItems,
            source: 'online',
            sort,
            page: skillMarket?.page ?? 0,
            ...(skillMarket?.total !== undefined ? { total: skillMarket.total } : {}),
            hasMore: false,
            ...(skillMarket?.updatedAt ? { updatedAt: skillMarket.updatedAt } : {}),
            ...(next.error ? { error: next.error } : {}),
          };
        } else {
          skillMarket = next;
        }
        pushExtensions();
      })();
      return;
    }
    if (message.type === 'fetchSkillMarketDetail') {
      void (async () => {
        const detail = await fetchSkillMarketDetail({
          ...message.payload,
          getHttpProxy: () => platform.settings.getHttpProxy(),
        });
        post({ type: 'skillMarketDetail', payload: detail });
      })();
      return;
    }
    if (message.type === 'fetchMcpMarket') {
      void (async () => {
        const seq = ++mcpMarketSeq;
        mcpMarket = {
          items: mcpMarket?.items ?? [],
          source: mcpMarket?.source ?? 'fallback',
          loading: true,
          ...(message.payload.query ? { query: message.payload.query } : {}),
          ...(mcpMarket?.updatedAt ? { updatedAt: mcpMarket.updatedAt } : {}),
        };
        pushExtensions();
        const next = await fetchOnlineMcpMarket({
          query: message.payload.query,
          force: message.payload.force,
          getHttpProxy: () => platform.settings.getHttpProxy(),
        });
        if (seq !== mcpMarketSeq) return;
        if (next.source === 'fallback' && next.error) {
          log(`在线 MCP 市场请求失败，已回退离线精选：${next.error}`);
        }
        mcpMarket = next;
        pushExtensions();
      })();
      return;
    }
    if (message.type === 'fetchMcpMarketDetail') {
      void (async () => {
        const detail = await fetchMcpMarketDetail({
          ...message.payload,
          getHttpProxy: () => platform.settings.getHttpProxy(),
        });
        post({ type: 'mcpMarketDetail', payload: detail });
      })();
      return;
    }
    if (message.type === 'importMcpServers') {
      void (async () => {
        const next = importMcpServersSetting(
          platform.settings.get<unknown>('mcpServers', []),
          message.payload.servers,
          message.payload.agents,
        );
        await writeSetting(undefined, 'mcpServers', next.length > 0 ? next : undefined);
        mcpImportCandidates = undefined;
        const importedIds = new Set(message.payload.servers.map((s) => normalizeMcpId(s.name)));
        for (const id of importedIds) {
          mcpProbeSeq.set(id, (mcpProbeSeq.get(id) ?? 0) + 1);
          mcpStatuses.delete(id);
        }
        pushExtensions();
        post({
          type: 'toast',
          payload: { level: 'info', text: t('mcp.imported', message.payload.servers.length) },
        });
        reloadActiveIfExtensionsChanged();
        probeMcpServerBatch(readMcpServers().filter((s) => importedIds.has(s.id)));
      })();
      return;
    }
    if (message.type === 'setProjectWorktreeConfig') {
      void (async () => {
        const currentConfigs = parseProjectConfigs(platform.settings.get<unknown>('projects', {}));
        const next = updateProjectConfigsMap(currentConfigs, message.payload.path, {
          copyFiles: message.payload.copyFiles,
          setupCommands: message.payload.setupCommands,
          verifyCommands: message.payload.verifyCommands,
        });
        await writeSetting(undefined, 'projects', Object.keys(next).length > 0 ? next : undefined);
        pushProjects();
      })();
      return;
    }
    if (message.type === 'addRecentProject') {
      void (async () => {
        const directPath = message.payload.path?.trim();
        const folder =
          directPath ||
          (
            await platform.pickOpenDialog({
              canSelectMany: false,
              canSelectFiles: false,
              canSelectFolders: true,
              title: t('project.pickTitle'),
            })
          )[0];
        if (!folder) return;
        await saveRecentProjectPath(folder);
        pushProjects();
      })();
      return;
    }
    if (message.type === 'removeRecentProject') {
      void (async () => {
        const next = removeRecentProjectFromList(readRecentProjects(), message.payload.path);
        await platform.globalState.update(RECENT_PROJECTS_KEY, next);
        hub?.removeProjectSessions(message.payload.path);
        pushProjects();
      })();
      return;
    }
    if (message.type === 'openProject') {
      const ctx = clientRequestContext.getStore();
      const isMobileClient = ctx?.surface === 'mobile-web';
      void (async () => {
        const targetPath = normalizeProjectPath(message.payload.path) || message.payload.path;
        const matching = folders().find((f) => (normalizeProjectPath(f.path) || f.path) === targetPath);
        if (message.payload.inPlace || matching || isMobileClient) {
          await switchWorkspace(matching ? (normalizeProjectPath(matching.path) || matching.path) : targetPath);
        } else {
          await saveRecentProjectPath(targetPath);
          pushProjects();
          await platform.openProjectWindow(targetPath);
        }
      })();
      return;
    }
    if (message.type === 'setSplitTabs') {
      splitTabKeys.clear();
      for (const k of message.payload.tabKeys) {
        splitTabKeys.add(k);
      }
      for (const tab of unifiedTabs.items) {
        if (splitTabKeys.has(tab.key)) {
          emitPaneUpdateForTab(tab);
        }
      }
      return;
    }
    if (message.type === 'sendPaneMessage') {
      void (async () => {
        if (!platform.isWorkspaceTrusted()) {
          post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return;
        }
        const targetTab = unifiedTabs.items.find((tab) => tab.key === message.payload.tabKey);
        if (!targetTab) return;
        const entry = findManagedForTab(targetTab);
        if (!entry) return;
        // 若次级窗格与主窗格共享同一控制器实例，避免在后台静默切换主窗格的当前会话
        if (entry === active && targetTab.key !== unifiedTabs.current?.key) {
          post({ type: 'toast', payload: { level: 'info', text: t('split.sameBackendFocusHint') } });
          return;
        }
        if (targetTab.sessionId) {
          const snap = entry.backend.controller.peekSnapshot?.();
          if (snap?.session.id !== targetTab.sessionId) {
            await entry.backend.controller.handle({
              type: 'switchSession',
              payload: { sessionId: targetTab.sessionId },
            });
          }
        }
        await entry.backend.controller.handle({
          type: 'sendMessage',
          payload: { text: message.payload.text },
        });
        emitPaneUpdateForTab(targetTab);
      })();
      return;
    }
    if (message.type === 'newWorktreeSession') {
      void (async () => {
        if (!platform.isWorkspaceTrusted()) {
          post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return;
        }
        const repoPath = normalizeProjectPath(message.payload.path ?? workspacePath) || (message.payload.path ?? workspacePath);
        const configs = parseProjectConfigs(platform.settings.get<unknown>('projects', {}));
        const config = configs[repoPath] ?? EMPTY_WORKTREE_CONFIG;
        const branch =
          message.payload.branch ??
          (await mobileAwareWorkbench.input({
            title: t('project.worktreeBranchPrompt'),
            prompt: t('project.worktreeBranchPrompt'),
            placeHolder: 'feat/my-task',
            allowEmpty: true,
          }));
        if (branch === undefined && message.payload.branch === undefined) return;
        try {
          const result = await createProjectWorktree({
            repoPath,
            ...(branch ? { branch } : {}),
            config,
            log,
          });
          // 多 worktree 强隔离标签：始终通过串行队列分配独立并行控制器，绝不篡改主仓库控制器的 workspacePath
          await enqueueBackendTransition(async () => {
            await saveRecentProjectPath(result.worktreePath);
            workspacePath = result.worktreePath;
            await platform.workspaceState.update(FOLDER_KEY, workspacePath);
            startIfNeeded();
            ensureUnifiedTabsRestored(active);
            const backendId = active?.backend.profile.id ?? targetBackendId;
            unifiedTabs.openNew(backendId, {
              projectPath: result.worktreePath,
              worktree: { path: result.worktreePath, branch: result.branch },
            });
            const profile = active?.backend.profile ?? profiles().find((p) => p.id === backendId) ?? DSH_PROFILE;
            const normWt = normalizeProjectPath(result.worktreePath) || result.worktreePath;
            const activeOtherWorkspace =
              !active || (normalizeProjectPath(active.workspacePath) || active.workspacePath) !== normWt;
            if (activeOtherWorkspace) {
              const poolKey = worktreePoolKey(backendId, result.worktreePath);
              let pooled = worktreeBackends.get(poolKey);
              if (!pooled) {
                pooled = createPooledEntry(poolKey, profile, result.worktreePath);
                pooled.backend.start();
              }
              active = pooled;
              targetBackendId = profile.id;
              await withSuppressedTabSync(async () => {
                pooled!.backend.controller.setWorkspace(result.worktreePath, { skipAutoOpen: true });
                await pooled!.backend.controller.handle({ type: 'newSession', payload: {} });
              });
              updateStatusBar();
              if (isAnyClientVisible()) {
                const snap = withUnifiedTabs(pooled.backend.controller.snapshot());
                lastPostedTabsJson = JSON.stringify(snap.tabs);
                post({ type: 'snapshot', payload: snap });
              }
            } else if (active) {
              active.workspacePath = result.worktreePath;
              await withSuppressedTabSync(async () => {
                active!.backend.controller.setWorkspace(result.worktreePath, { skipAutoOpen: true });
                await active!.backend.controller.handle({ type: 'newSession', payload: {} });
              });
            }
            pushProjects();
            pushUnifiedTabs(true);
            void hub?.refreshSourceControl();
            post({ type: 'toast', payload: { level: 'info', text: t('project.worktreeSessionCreated', result.worktreePath) } });
          });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          post({ type: 'toast', payload: { level: 'error', text: t('project.worktreeFailed', msg) } });
        }
      })();
      return;
    }
    if (message.type === 'removeWorktree') {
      void (async () => {
        if (!platform.isWorkspaceTrusted()) {
          post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return;
        }
        const target = normalizeProjectPath(message.payload.path) || message.payload.path;
        // 若该 worktree 上仍有并行运行的会话标签，拒绝移除，避免中断进行中的智能体
        const runningOnTarget =
          buildUnifiedTabsState().items.some(
            (tab) => tab.running && tab.worktreePath && (normalizeProjectPath(tab.worktreePath) || tab.worktreePath) === target,
          ) ||
          [...worktreeBackends.values()].some(
            (entry) =>
              (normalizeProjectPath(entry.workspacePath) || entry.workspacePath) === target &&
              isBackendRunningTurn(entry),
          );
        if (runningOnTarget) {
          post({ type: 'toast', payload: { level: 'error', text: t('rollback.running') } });
          return;
        }
        const confirmed =
          message.payload.confirmed === true ||
          (await mobileAwareWorkbench.confirm(
            t('project.worktreeRemoveConfirm'),
            t('project.worktreeRemoveDetail', target),
            t('project.worktreeRemoveAction'),
          ));
        if (!confirmed) return;
        try {
          await stopAndDeleteWorktreeBackendsForPath(target);
          const { mainRepoPath } = await removeProjectWorktree({ worktreePath: target, log });
          const nextRecent = removeRecentProjectFromList(readRecentProjects(), target);
          await platform.globalState.update(RECENT_PROJECTS_KEY, nextRecent);
          hub?.removeProjectSessions(target);
          if (target === workspacePath || !active) {
            await switchWorkspace(mainRepoPath);
            if (!active) {
              await activateBackend(targetBackendId);
            }
          } else {
            pushProjects();
          }
          post({ type: 'toast', payload: { level: 'info', text: t('project.worktreeRemoved', target) } });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          post({ type: 'toast', payload: { level: 'error', text: t('project.worktreeRemoveFailed', msg) } });
        }
      })();
      return;
    }
    if (message.type === 'createWorktree') {
      void (async () => {
        if (!platform.isWorkspaceTrusted()) {
          post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return;
        }
        const targetPath = normalizeProjectPath(message.payload.path) || message.payload.path;
        const configs = parseProjectConfigs(platform.settings.get<unknown>('projects', {}));
        const config = configs[targetPath] ?? EMPTY_WORKTREE_CONFIG;
        const branch =
          message.payload.branch ??
          (await mobileAwareWorkbench.input({
            title: t('project.worktreeBranchPrompt'),
            prompt: t('project.worktreeBranchPrompt'),
            placeHolder: 'feat/my-task',
            allowEmpty: true,
          }));
        if (branch === undefined && message.payload.branch === undefined) return;
        try {
          const result = await createProjectWorktree({
            repoPath: message.payload.path,
            ...(branch ? { branch } : {}),
            config,
            log,
          });
          await saveRecentProjectPath(result.worktreePath);
          pushProjects();
          post({ type: 'toast', payload: { level: 'info', text: t('project.worktreeCreated', result.worktreePath) } });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          post({ type: 'toast', payload: { level: 'error', text: t('project.worktreeFailed', msg) } });
        }
      })();
      return;
    }
    if (message.type === 'runProjectVerify') {
      void (async () => {
        if (!platform.isWorkspaceTrusted()) {
          post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return;
        }
        const targetPath = normalizeProjectPath(message.payload.path) || message.payload.path;
        const configs = parseProjectConfigs(platform.settings.get<unknown>('projects', {}));
        const config = configs[targetPath] ?? EMPTY_WORKTREE_CONFIG;
        if (config.verifyCommands.length === 0) {
          post({ type: 'toast', payload: { level: 'info', text: t('project.noVerifyCommands') } });
          return;
        }
        const termName = `Verify: ${basename(message.payload.path)}`;
        await platform.runInTerminal({
          name: termName,
          cwd: message.payload.path,
          commands: config.verifyCommands,
        });
        post({ type: 'toast', payload: { level: 'info', text: t('project.verifyStarted', basename(message.payload.path)) } });
      })();
      return;
    }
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
    if (message.type === 'showLogs') {
      platform.showLogs();
      return;
    }
    if (message.type === 'selectFolder') {
      void selectFolderCommand();
      return;
    }
    if (message.type === 'previewFile') {
      void sendInlineFile(message.payload.path, {
        ...(message.payload.startLine !== undefined ? { startLine: message.payload.startLine } : {}),
        ...(message.payload.asText ? { asText: true } : {}),
      });
      return;
    }
    if (message.type === 'openLocalFileInEditor') {
      void (async () => {
        if (!platform.isWorkspaceTrusted()) {
          post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return;
        }
        const rawPath = message.payload.path;
        const safeTarget = await resolveRealPathInsideWorkspace(rawPath, false);
        if (!safeTarget) {
          post({ type: 'toast', payload: { level: 'error', text: t('open.failed', basename(rawPath), 'EACCES') } });
          return;
        }
        await platform.workbench.openFile(
          safeTarget,
          message.payload.startLine !== undefined ? { startLine: message.payload.startLine } : undefined,
        );
      })();
      return;
    }
    if (message.type === 'listWorkspaceFiles') {
      void (async () => {
        const { requestId, dirPath, query, showHidden } = message.payload;
        const trimmedQuery = query?.trim() ?? '';
        const rawDir = dirPath?.trim() ?? '';
        workspaceFileWatcher.setWorkspace(workspacePath);
        if (!trimmedQuery && rawDir) {
          workspaceFileWatcher.trackDirectory(rawDir);
        }
        try {
          const result = trimmedQuery
            ? await searchWorkspaceFiles(workspacePath, trimmedQuery, { ...(showHidden !== undefined ? { showHidden } : {}) })
            : await listWorkspaceDirectory(workspacePath, rawDir, { ...(showHidden !== undefined ? { showHidden } : {}) });
          post({
            type: 'workspaceFilesListed',
            payload: {
              requestId,
              dirPath: result.dirPath,
              query: trimmedQuery,
              items: result.items,
              ...(result.truncated ? { truncated: true } : {}),
            },
          });
        } catch (error) {
          post({
            type: 'workspaceFilesListed',
            payload: {
              requestId,
              dirPath: trimmedQuery ? '' : rawDir,
              query: trimmedQuery,
              items: [],
              error: error instanceof Error ? error.message : String(error),
            },
          });
        }
      })();
      return;
    }
    if (message.type === 'searchWorkspaceContent') {
      void (async () => {
        const { requestId, query } = message.payload;
        try {
          const result = await searchWorkspaceContent(workspacePath, query);
          post({
            type: 'workspaceContentSearched',
            payload: {
              requestId,
              query: result.query,
              matches: result.matches,
              ...(result.truncated ? { truncated: true } : {}),
            },
          });
        } catch (error) {
          post({
            type: 'workspaceContentSearched',
            payload: {
              requestId,
              query: query.trim(),
              matches: [],
              error: error instanceof Error ? error.message : String(error),
            },
          });
        }
      })();
      return;
    }
    if (message.type === 'deleteLocalFile') {
      void (async () => {
        const rawPath = message.payload.path;
        if (!platform.isWorkspaceTrusted()) {
          post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return;
        }
        try {
          const safeTarget = await resolveRealPathInsideWorkspace(rawPath, false);
          if (!safeTarget) {
            post({ type: 'toast', payload: { level: 'error', text: t('storage.deleteFailed', 'EACCES') } });
            return;
          }
          await rm(safeTarget, { recursive: message.payload.kind === 'directory', force: false });
          post({
            type: 'remoteFileActionDone',
            payload: { storageId: 'local', action: 'delete', ok: true, path: rawPath, message: t('storage.fileDeleted', basename(rawPath)) },
          });
          post({ type: 'toast', payload: { level: 'info', text: t('storage.fileDeleted', basename(rawPath)) } });
          workspaceFileWatcher.notifyLocalMutation(dirname(rawPath) === '.' ? '' : dirname(rawPath));
          void hub?.refreshSourceControl();
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          post({ type: 'toast', payload: { level: 'error', text: t('storage.deleteFailed', detail) } });
        }
      })();
      return;
    }
    if (message.type === 'createLocalFolder') {
      void (async () => {
        if (!platform.isWorkspaceTrusted()) {
          post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return;
        }
        const safeName = message.payload.name.replace(/[\\/]+/gu, '').trim();
        if (!safeName || safeName === '.' || safeName === '..' || safeName === '.git') {
          post({ type: 'toast', payload: { level: 'error', text: t('storage.mkdirFailed', 'Invalid folder name') } });
          return;
        }
        try {
          const relParent = message.payload.dirPath?.trim() ?? '';
          const rawDir = relParent ? resolve(workspacePath, relParent, safeName) : resolve(workspacePath, safeName);
          const safeTargetDir = await resolveRealPathInsideWorkspace(rawDir, false);
          if (!safeTargetDir) {
            post({ type: 'toast', payload: { level: 'error', text: t('storage.mkdirFailed', 'EACCES') } });
            return;
          }
          await mkdir(safeTargetDir, { recursive: true });
          const createdRel = relParent ? `${relParent.replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '')}/${safeName}` : safeName;
          post({
            type: 'remoteFileActionDone',
            payload: { storageId: 'local', action: 'mkdir', ok: true, path: createdRel, message: t('storage.folderCreated', safeName) },
          });
          post({ type: 'toast', payload: { level: 'info', text: t('storage.folderCreated', safeName) } });
          workspaceFileWatcher.notifyLocalMutation(relParent);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          post({ type: 'toast', payload: { level: 'error', text: t('storage.mkdirFailed', detail) } });
        }
      })();
      return;
    }
    if (message.type === 'createLocalFile') {
      void (async () => {
        if (!platform.isWorkspaceTrusted()) {
          post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return;
        }
        const safeName = message.payload.name.replace(/[\\/]+/gu, '').trim();
        if (!safeName || safeName === '.' || safeName === '..' || safeName === '.git') {
          post({ type: 'toast', payload: { level: 'error', text: t('storage.createFileFailed', 'Invalid file name') } });
          return;
        }
        try {
          const relParent = message.payload.dirPath?.trim() ?? '';
          const rawFile = relParent ? resolve(workspacePath, relParent, safeName) : resolve(workspacePath, safeName);
          const safeTarget = await resolveRealPathInsideWorkspace(rawFile, false);
          if (!safeTarget) {
            post({ type: 'toast', payload: { level: 'error', text: t('storage.createFileFailed', 'EACCES') } });
            return;
          }
          await mkdir(dirname(safeTarget), { recursive: true });
          const fh = await openFileHandle(safeTarget, 'wx');
          await fh.close();
          const createdRel = relParent ? `${relParent.replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '')}/${safeName}` : safeName;
          post({
            type: 'remoteFileActionDone',
            payload: { storageId: 'local', action: 'create', ok: true, path: createdRel, message: t('storage.fileCreated', safeName) },
          });
          post({ type: 'toast', payload: { level: 'info', text: t('storage.fileCreated', safeName) } });
          workspaceFileWatcher.notifyLocalMutation(relParent);
          void hub?.refreshSourceControl();
          void sendInlineFile(createdRel);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          post({ type: 'toast', payload: { level: 'error', text: t('storage.createFileFailed', detail) } });
        }
      })();
      return;
    }
    if (message.type === 'renameLocalFile') {
      void (async () => {
        if (!platform.isWorkspaceTrusted()) {
          post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return;
        }
        const oldRel = message.payload.oldPath.replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '');
        const newRel = message.payload.newPath.replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '');
        if (!oldRel || !newRel || oldRel === newRel) return;
        const oldSegments = oldRel.split('/');
        if (oldSegments.some((s) => !s || s === '.' || s === '..' || s === '.git')) {
          post({ type: 'toast', payload: { level: 'error', text: t('storage.renameFailed', 'Invalid path') } });
          return;
        }
        const segments = newRel.split('/');
        if (segments.some((s) => !s || s === '.' || s === '..' || s === '.git')) {
          post({ type: 'toast', payload: { level: 'error', text: t('storage.renameFailed', 'Invalid path') } });
          return;
        }
        if (newRel.startsWith(`${oldRel}/`)) {
          post({ type: 'toast', payload: { level: 'error', text: t('storage.renameFailed', 'Cannot move folder into itself') } });
          return;
        }
        try {
          const safeOld = await resolveRealPathInsideWorkspace(oldRel, false);
          const safeNew = await resolveRealPathInsideWorkspace(newRel, false);
          if (!safeOld || !safeNew) {
            post({ type: 'toast', payload: { level: 'error', text: t('storage.renameFailed', 'EACCES') } });
            return;
          }
          // 检测目标是否存在（允许大小写不敏感文件系统上的仅改大小写重命名）
          const [oldStat, newStat] = await Promise.all([
            stat(safeOld).catch(() => undefined),
            stat(safeNew).catch(() => undefined),
          ]);
          if (!oldStat) {
            post({ type: 'toast', payload: { level: 'error', text: t('storage.renameFailed', 'ENOENT') } });
            return;
          }
          if (newStat && (newStat.ino !== oldStat.ino || newStat.dev !== oldStat.dev)) {
            post({ type: 'toast', payload: { level: 'error', text: t('storage.renameFailed', 'EEXIST') } });
            return;
          }
          await mkdir(dirname(safeNew), { recursive: true });
          await renameFs(safeOld, safeNew);
          post({
            type: 'remoteFileActionDone',
            payload: {
              storageId: 'local',
              action: 'rename',
              ok: true,
              oldPath: oldRel,
              path: newRel,
              message: t('storage.fileRenamed', basename(newRel)),
            },
          });
          post({ type: 'toast', payload: { level: 'info', text: t('storage.fileRenamed', basename(newRel)) } });
          workspaceFileWatcher.notifyLocalMutation(dirname(oldRel) === '.' ? '' : dirname(oldRel));
          workspaceFileWatcher.notifyLocalMutation(dirname(newRel) === '.' ? '' : dirname(newRel));
          void hub?.refreshSourceControl();
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          post({ type: 'toast', payload: { level: 'error', text: t('storage.renameFailed', detail) } });
        }
      })();
      return;
    }
    if (message.type === 'uploadLocalFiles') {
      void (async () => {
        if (!platform.isWorkspaceTrusted()) {
          post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return;
        }
        try {
          const rawBase = message.payload.dirPath?.trim()
            ? resolve(workspacePath, message.payload.dirPath.trim())
            : resolve(workspacePath);
          const safeBaseDir = await resolveRealPathInsideWorkspace(rawBase, true);
          if (!safeBaseDir) {
            post({ type: 'toast', payload: { level: 'error', text: t('storage.uploadFailed', 'EACCES') } });
            return;
          }
          const filesToWrite: { readonly name: string; readonly bytes: Buffer }[] = [];
          if (message.payload.files && message.payload.files.length > 0) {
            for (const f of message.payload.files) {
              filesToWrite.push({ name: basename(f.name) || f.name, bytes: Buffer.from(f.dataBase64, 'base64') });
            }
          } else {
            const picked = await platform.pickOpenDialog({
              canSelectFiles: true,
              canSelectFolders: false,
              canSelectMany: true,
              title: t('storage.uploadTitle'),
            });
            if (picked.length === 0) return;
            for (const src of picked) {
              filesToWrite.push({ name: basename(src), bytes: await readFile(src) });
            }
          }
          const targets: { readonly dest: string; readonly bytes: Buffer }[] = [];
          for (const item of filesToWrite) {
            const safeName = basename(item.name);
            const safeDest = await resolveRealPathInsideWorkspace(resolve(safeBaseDir, safeName), false);
            if (!safeDest) {
              post({ type: 'toast', payload: { level: 'error', text: t('storage.uploadFailed', 'EACCES') } });
              return;
            }
            targets.push({ dest: safeDest, bytes: item.bytes });
          }
          await mkdir(safeBaseDir, { recursive: true });
          for (const target of targets) {
            await writeFile(target.dest, target.bytes);
          }
          post({
            type: 'remoteFileActionDone',
            payload: { storageId: 'local', action: 'upload', ok: true, message: t('storage.uploaded', filesToWrite.length) },
          });
          post({ type: 'toast', payload: { level: 'info', text: t('storage.uploaded', filesToWrite.length) } });
          void hub?.refreshSourceControl();
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          post({ type: 'toast', payload: { level: 'error', text: t('storage.uploadFailed', detail) } });
        }
      })();
      return;
    }
    if (message.type === 'saveWorkspaceFile') {
      void (async () => {
        const rawPath = message.payload.path;
        if (!platform.isWorkspaceTrusted()) {
          post({ type: 'fileSaved', payload: { path: rawPath, ok: false, error: t('workspace.untrusted') } });
          post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return;
        }
        const fullPath = isAbsolute(rawPath) ? resolve(rawPath) : resolve(workspacePath, rawPath);
        const relCheck = relative(workspacePath, fullPath);
        if (relCheck.startsWith('..') || isAbsolute(relCheck)) {
          post({ type: 'fileSaved', payload: { path: rawPath, ok: false, error: 'EACCES' } });
          post({ type: 'toast', payload: { level: 'error', text: t('file.saveFailed', basename(rawPath), 'EACCES') } });
          return;
        }
        // 解析真实路径防止符号链接逃逸工作区根目录
        try {
          const realRoot = await realpath(workspacePath).catch(() => resolve(workspacePath));
          const realTarget = await realpath(fullPath).catch(async () => {
            const realParent = await realpath(dirname(fullPath));
            return resolve(realParent, basename(fullPath));
          });
          const realRel = relative(realRoot, realTarget);
          if (realRel.startsWith('..') || isAbsolute(realRel)) {
            post({ type: 'fileSaved', payload: { path: rawPath, ok: false, error: 'EACCES' } });
            post({ type: 'toast', payload: { level: 'error', text: t('file.saveFailed', basename(rawPath), 'EACCES') } });
            return;
          }
        } catch {
          // 目标目录尚不存在时依赖后续 writeFile 报错
        }
        try {
          if (message.payload.expectedVersion && !message.payload.force) {
            const existing = await platform.workbench.readFile(fullPath);
            if (existing !== undefined && computeContentVersion(existing) !== message.payload.expectedVersion) {
              const conflictMsg = t('file.saveConflict', basename(fullPath));
              post({
                type: 'fileSaved',
                payload: { path: rawPath, ok: false, conflict: true, error: conflictMsg },
              });
              post({ type: 'toast', payload: { level: 'error', text: conflictMsg } });
              return;
            }
          }
          await platform.workbench.writeFile(fullPath, message.payload.content);
          const nextVersion = computeContentVersion(message.payload.content);
          post({ type: 'fileSaved', payload: { path: rawPath, ok: true, version: nextVersion } });
          post({ type: 'toast', payload: { level: 'info', text: t('file.saved', basename(fullPath)) } });
          workspaceFileWatcher.notifyLocalMutation(dirname(rawPath) === '.' ? '' : dirname(rawPath));
          void hub?.refreshSourceControl();
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          post({ type: 'fileSaved', payload: { path: rawPath, ok: false, error: msg } });
          post({ type: 'toast', payload: { level: 'error', text: t('file.saveFailed', basename(fullPath), msg) } });
        }
      })();
      return;
    }
    if (message.type === 'rollbackToTurn') {
      void (async () => {
        if (!platform.isWorkspaceTrusted()) {
          post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return;
        }
        const snap = active?.backend.controller.peekSnapshot?.() ?? active?.backend.controller.snapshot();
        const sid = snap?.session.id;
        if (!sid) {
          post({ type: 'toast', payload: { level: 'error', text: t('rollback.noTurn') } });
          return;
        }
        if (snap.session.running) {
          post({ type: 'toast', payload: { level: 'error', text: t('rollback.running') } });
          return;
        }
        const confirmed =
          message.payload.confirmed === true ||
          (await mobileAwareWorkbench.confirm(
            t('checkpoint.confirm', message.payload.turnSeq),
            t('checkpoint.confirmDetail', message.payload.turnSeq),
            t('checkpoint.action'),
          ));
        if (!confirmed) return;
        const targetCwd = active?.workspacePath ?? workspacePath;
        const res = await restoreTurnCheckpoint(targetCwd, sid, message.payload.turnSeq);
        if (res.ok) {
          void hub?.refreshSourceControl();
          post({ type: 'toast', payload: { level: 'info', text: t('checkpoint.restored', message.payload.turnSeq) } });
        } else {
          post({ type: 'toast', payload: { level: 'error', text: t('checkpoint.failed', res.error ?? '') } });
        }
      })();
      return;
    }
    if (message.type === 'forkSessionAtTurn' || message.type === 'editAndResendTurn') {
      void (async () => {
        const snap = active?.backend.controller.peekSnapshot?.() ?? active?.backend.controller.snapshot();
        if (!snap) return;
        const targetTurn = message.payload.turnSeq;
        const isEdit = message.type === 'editAndResendTurn';
        const targetCwd = active?.workspacePath ?? workspacePath;
        const sourceBackendId = active?.backend.profile.id;
        const sourceBackendName = active?.backend.profile.name ?? sourceBackendId;

        // 编辑重发且勾选了同步回滚工作区时，先回滚到上一回合检查点
        if (isEdit && message.payload.rollbackFiles && snap.session.id && targetTurn > 1) {
          await restoreTurnCheckpoint(targetCwd, snap.session.id, targetTurn - 1);
          void hub?.refreshSourceControl();
        }

        const cutoffTurns = isEdit ? targetTurn - 1 : targetTurn;
        const turns = snap.session.turns ?? deriveTurns(snap.items, snap.session.running);
        const requestedTargetId = !isEdit ? message.payload.targetBackendId : undefined;
        const targetProfile = requestedTargetId
          ? profiles().find((p) => p.id === requestedTargetId)
          : undefined;
        if (requestedTargetId && !targetProfile) {
          post({
            type: 'toast',
            payload: { level: 'error', text: t('handoff.unknownBackend', requestedTargetId) },
          });
          return;
        }
        const isCrossBackend = Boolean(targetProfile && targetProfile.id !== sourceBackendId);
        const handoffMode = !isEdit ? (message.payload.mode ?? 'send') : 'send';
        const handoffNote = !isEdit ? message.payload.note : undefined;

        const built = buildContextHandoffPrompt({
          items: snap.items,
          turns,
          cutoffTurns,
          sourceBackendName,
          targetBackendName: targetProfile?.name ?? sourceBackendName,
          workspacePath: targetCwd,
          note: handoffNote,
          isCrossBackend,
        });

        try {
          if (isCrossBackend && targetProfile) {
            await switchBackend(targetProfile.id);
          }
          await openNewTabInActive();

          if (isEdit) {
            const combined = `${built.contextBlock}${message.payload.text}`;
            await active?.backend.controller.handle({
              type: 'sendMessage',
              payload: { text: combined },
            });
          } else if (handoffMode === 'prefill') {
            post({ type: 'restoreDraft', payload: { text: built.prompt } });
            post({ type: 'focusComposer', payload: {} });
            post({
              type: 'toast',
              payload: {
                level: 'info',
                text: isCrossBackend && targetProfile
                  ? t('session.handedOffDraft', targetProfile.name)
                  : t('session.forked', targetTurn),
              },
            });
          } else {
            await active?.backend.controller.handle({
              type: 'sendMessage',
              payload: { text: built.prompt },
            });
            post({
              type: 'toast',
              payload: {
                level: 'info',
                text: isCrossBackend && targetProfile
                  ? t('session.handedOff', targetProfile.name, targetTurn)
                  : t('session.forked', targetTurn),
              },
            });
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          post({ type: 'toast', payload: { level: 'error', text: t('session.forkFailed', msg) } });
        }
      })();
      return;
    }
    if (message.type === 'terminalCreate') {
      if (!platform.isWorkspaceTrusted()) {
        post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
        return;
      }
      const fallbackCwd = active?.workspacePath || workspacePath;
      let resolvedCwd = fallbackCwd;
      if (message.payload.cwd?.trim()) {
        const requested = normalizeProjectPath(message.payload.cwd.trim()) || resolve(message.payload.cwd.trim());
        const allowedRoots = [
          normalizeProjectPath(fallbackCwd) || fallbackCwd,
          normalizeProjectPath(workspacePath) || workspacePath,
          ...readRecentProjects().map((p) => p.path),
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
      return;
    }
    if (message.type === 'terminalInput') {
      if (!platform.isWorkspaceTrusted()) return;
      terminalManager.write(message.payload.id, message.payload.data);
      return;
    }
    if (message.type === 'terminalResize') {
      terminalManager.resize(message.payload.id, message.payload.cols, message.payload.rows);
      return;
    }
    if (message.type === 'terminalClose') {
      terminalManager.close(message.payload.id);
      return;
    }
    if (message.type === 'terminalCloseAll') {
      terminalManager.closeAll();
      return;
    }
    if (message.type === 'terminalRename') {
      if (!platform.isWorkspaceTrusted()) return;
      terminalManager.rename(message.payload.id, message.payload.title);
      return;
    }
    if (message.type === 'terminalRestart') {
      if (!platform.isWorkspaceTrusted()) return;
      terminalManager.restart(message.payload.id);
      return;
    }
    if (message.type === 'terminalClear') {
      terminalManager.clear(message.payload.id);
      return;
    }
    if (message.type === 'terminalSelect') {
      terminalManager.select(message.payload.id);
      const scrollback = terminalManager.getScrollback(message.payload.id);
      if (scrollback) {
        post({ type: 'terminalOutput', payload: { id: message.payload.id, data: scrollback, reset: true } });
      }
      return;
    }
    if (message.type === 'browserLaunch') {
      if (!platform.isWorkspaceTrusted()) {
        post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
        return;
      }
      void (async () => {
        await ensureBrowserMcpReady();
        await browserManager.launch(message.payload);
      })();
      return;
    }
    if (message.type === 'browserStop') {
      void browserManager.stop();
      return;
    }
    if (message.type === 'browserNavigate') {
      if (!platform.isWorkspaceTrusted()) {
        post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
        return;
      }
      void (async () => {
        try {
          await ensureBrowserMcpReady();
          await browserManager.navigate(message.payload.url);
        } catch (error) {
          post({
            type: 'toast',
            payload: { level: 'error', text: error instanceof Error ? error.message : String(error) },
          });
        }
      })();
      return;
    }
    if (message.type === 'browserBack') {
      void browserManager.goBack().catch(() => undefined);
      return;
    }
    if (message.type === 'browserForward') {
      void browserManager.goForward().catch(() => undefined);
      return;
    }
    if (message.type === 'browserReload') {
      void browserManager.reload().catch(() => undefined);
      return;
    }
    if (message.type === 'browserResize') {
      void browserManager.resize(
        message.payload.width,
        message.payload.height,
        message.payload.preset,
        message.payload.deviceScaleFactor,
      );
      return;
    }
    if (message.type === 'browserMouse') {
      if (!platform.isWorkspaceTrusted()) return;
      void browserManager.dispatchMouse(message.payload).catch(() => undefined);
      return;
    }
    if (message.type === 'browserKey') {
      if (!platform.isWorkspaceTrusted()) return;
      void browserManager.dispatchKey(message.payload).catch(() => undefined);
      return;
    }
    if (message.type === 'browserSetAiEnabled') {
      browserManager.setAiEnabled(message.payload.enabled);
      if (message.payload.enabled) {
        void ensureBrowserMcpReady().then(() => {
          reloadActiveIfExtensionsChanged();
          pushExtensions();
        });
      } else {
        reloadActiveIfExtensionsChanged();
        pushExtensions();
      }
      return;
    }
    if (message.type === 'browserClearConsole') {
      browserManager.clearConsole();
      return;
    }
    if (message.type === 'browserClearNetwork') {
      browserManager.clearNetwork();
      return;
    }
    if (message.type === 'browserGetNetworkBody') {
      void (async () => {
        const res = await browserManager.getNetworkBody(message.payload.requestId);
        post({ type: 'browserNetworkBody', payload: res });
      })();
      return;
    }
    if (message.type === 'browserInspectAt') {
      if (!platform.isWorkspaceTrusted()) return;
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
      return;
    }
    if (message.type === 'browserSelectElement') {
      if (!platform.isWorkspaceTrusted()) return;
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
      return;
    }
    if (message.type === 'browserClearSelection') {
      if (!platform.isWorkspaceTrusted()) return;
      browserManager.clearSelectedElement();
      return;
    }
    if (message.type === 'browserEditElementStyle') {
      if (!platform.isWorkspaceTrusted()) return;
      void (async () => {
        const element = await browserManager.editElementStyle(
          message.payload.selector,
          message.payload.property,
          message.payload.value,
        );
        if (element) {
          post({
            type: 'browserInspectResult',
            payload: { mode: 'select', element },
          });
        }
      })();
      return;
    }
    if (message.type === 'browserGetDomChildren') {
      if (!platform.isWorkspaceTrusted()) return;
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
      return;
    }
    if (message.type === 'browserHoverElement') {
      if (!platform.isWorkspaceTrusted()) return;
      void (async () => {
        const element = await browserManager.hoverElement(message.payload.selector);
        post({
          type: 'browserInspectResult',
          payload: {
            mode: 'hover',
            ...(element ? { element } : {}),
          },
        });
      })();
      return;
    }
    if (message.type === 'browserDeleteElement') {
      if (!platform.isWorkspaceTrusted()) return;
      void (async () => {
        const element = await browserManager.deleteElement(message.payload.selector);
        if (element) {
          post({
            type: 'browserInspectResult',
            payload: {
              mode: 'select',
              element,
            },
          });
        }
      })();
      return;
    }
    if (message.type === 'browserSearchDom') {
      if (!platform.isWorkspaceTrusted()) return;
      void (async () => {
        const element = await browserManager.searchDom(message.payload.query);
        if (element) {
          post({
            type: 'browserInspectResult',
            payload: { mode: 'select', element },
          });
        }
      })();
      return;
    }
    if (message.type === 'browserFindInPage') {
      if (!platform.isWorkspaceTrusted()) return;
      void (async () => {
        const res = await browserManager.findInPage(message.payload);
        post({
          type: 'browserFindInPageResult',
          payload: res,
        });
      })();
      return;
    }
    if (message.type === 'browserCaptureElementScreenshot') {
      if (!platform.isWorkspaceTrusted()) return;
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
      return;
    }
    if (message.type === 'browserEvalConsole') {
      if (!platform.isWorkspaceTrusted()) return;
      void browserManager.evalConsole(message.payload.expression, message.payload.selectedSelector);
      return;
    }
    if (message.type === 'browserGetConsoleObject') {
      void (async () => {
        const res = await browserManager.getConsoleObject(message.payload.objectId);
        post({
          type: 'browserConsoleObject',
          payload: {
            requestId: message.payload.requestId,
            ...res,
          },
        });
      })();
      return;
    }
    if (message.type === 'browserConsoleComplete') {
      if (!platform.isWorkspaceTrusted()) return;
      void (async () => {
        const res = await browserManager.completeConsole(message.payload.expression, message.payload.selectedSelector);
        post({
          type: 'browserConsoleCompletions',
          payload: {
            requestId: message.payload.requestId,
            ...res,
          },
        });
      })();
      return;
    }
    if (message.type === 'browserSetConsoleOptions') {
      if (!platform.isWorkspaceTrusted()) return;
      browserManager.setConsoleOptions({ preserveLog: message.payload.preserveLog });
      return;
    }
    if (message.type === 'browserClipboard') {
      if (!platform.isWorkspaceTrusted()) return;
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
      return;
    }
    if (message.type === 'browserRequestFrame') {
      if (browserManager.isAiEnabled() && !browserMcpServer.url) {
        void ensureBrowserMcpReady();
      }
      const frame = browserManager.getLastFrame();
      if (frame) {
        post({ type: 'browserFrame', payload: frame });
      }
      return;
    }
    if (message.type === 'browserFrameAck') {
      browserManager.ackFrame(message.payload.timestamp);
      return;
    }
    if (message.type === 'loadMarkdownImage') {
      void (async () => {
        const fetchImpl = runtimeOptions.fetchImpl ?? createProxyAwareFetch(() => platform.settings.getHttpProxy());
        const result = await loadMarkdownImage(message.payload.src, {
          workspacePath: active?.workspacePath ?? workspacePath,
          fetchImpl,
        });
        post({
          type: 'markdownImageData',
          payload: {
            src: message.payload.src,
            ...(result.dataUrl ? { dataUrl: result.dataUrl } : {}),
            ...(result.resolvedPath ? { resolvedPath: result.resolvedPath } : {}),
            ...(result.error ? { error: result.error } : {}),
          },
        });
      })();
      return;
    }
    if (message.type === 'openFile') {
      const normalized = normalizeLocalPathInput(message.payload.path);
      const { startLine, endLine } = message.payload;
      const normalizedMessage: WebviewToHost = {
        type: 'openFile',
        payload: {
          path: normalized || message.payload.path,
          ...(startLine !== undefined ? { startLine } : {}),
          ...(endLine !== undefined ? { endLine } : {}),
        },
      };
      if (active) {
        void active.backend.controller.handle(normalizedMessage);
      } else {
        const targetPath =
          isAbsolute(normalizedMessage.payload.path) || /^[A-Za-z]:[\\/]/u.test(normalizedMessage.payload.path)
            ? normalizedMessage.payload.path
            : resolve(workspacePath, normalizedMessage.payload.path);
        void mobileAwareWorkbench.openFile(
          targetPath,
          startLine ? { startLine, ...(endLine ? { endLine } : {}) } : undefined,
        );
      }
      return;
    }
    if (message.type === 'previewMarkdown') {
      void (async () => {
        const rawPath = message.payload.path;
        const normalized = normalizeLocalPathInput(rawPath) || rawPath;
        const fullPath = isAbsolute(normalized) ? resolve(normalized) : resolve(workspacePath, normalized);
        const content = await platform.workbench.readFile(fullPath);
        if (content === undefined) {
          post({
            type: 'markdownPreview',
            payload: { path: rawPath, title: basename(fullPath), error: t('open.failed', basename(fullPath), 'ENOENT') },
          });
          return;
        }
        post({
          type: 'markdownPreview',
          payload: { path: rawPath, title: basename(fullPath), content: content.slice(0, 500_000) },
        });
      })();
      return;
    }
    if (message.type === 'setRemoteEnabled') {
      void remoteBridge.setEnabled(message.payload.enabled).then((state) => {
        if (state.error) {
          post({ type: 'toast', payload: { level: 'error', text: t('remote.startFailed', state.error) } });
        }
      });
      return;
    }
    if (message.type === 'setRemoteConfig') {
      void remoteBridge.updateConfig(message.payload);
      return;
    }
    if (message.type === 'generateRemotePairing') {
      void remoteBridge.generatePairing(message.payload);
      return;
    }
    if (message.type === 'clearRemotePairing') {
      remoteBridge.clearPairing();
      return;
    }
    if (message.type === 'updateRemoteDevice') {
      void remoteBridge.updateDevice(message.payload.deviceId, message.payload).then(({ affectedClientIds }) => {
        if (affectedClientIds.length > 0) {
          const base = active
            ? withUnifiedTabs(active.backend.controller.peekSnapshot?.() ?? active.backend.controller.snapshot())
            : idleSnapshot();
          const snap: HostSnapshot = {
            ...base,
            ...(base.hostKind === undefined ? { hostKind: platform.hostKind } : {}),
            ...(currentRemoteState() && base.remote === undefined ? { remote: currentRemoteState() } : {}),
          };
          for (const cid of affectedClientIds) {
            clientHub.sendTo(cid, { type: 'snapshot', payload: snap });
          }
        }
        post({ type: 'toast', payload: { level: 'info', text: t('remote.deviceUpdated') } });
      });
      return;
    }
    if (message.type === 'revokeRemoteDevice') {
      void remoteBridge.revokeDevice(message.payload.deviceId).then(() => {
        post({ type: 'toast', payload: { level: 'info', text: t('remote.deviceRevoked') } });
      });
      return;
    }
    if (message.type === 'disconnectAllRemote') {
      void remoteBridge.disconnectAllRemote().then(() => {
        post({ type: 'toast', payload: { level: 'info', text: t('remote.disconnectedAll') } });
      });
      return;
    }
    if (message.type === 'refreshRemoteNetwork') {
      void remoteBridge.refreshNetwork(true);
      return;
    }
    if (message.type === 'probeTailscale') {
      void remoteBridge.probeTailscale();
      return;
    }
    if (message.type === 'configureTailscaleServe') {
      void remoteBridge.configureTailscaleServe(message.payload.enabled).then((res) => {
        if (!res.ok) {
          post({
            type: 'toast',
            payload: { level: 'error', text: t('remote.tailscaleServeFailed', res.manualCommand) },
          });
        } else {
          post({
            type: 'toast',
            payload: { level: 'info', text: message.payload.enabled ? t('remote.tailscaleServeEnabled') : t('remote.tailscaleServeDisabled') },
          });
        }
      });
      return;
    }
    if (message.type === 'probeQuickTunnel') {
      void remoteBridge.probeQuickTunnel();
      return;
    }
    if (message.type === 'setQuickTunnelEnabled') {
      void remoteBridge.setQuickTunnelEnabled(message.payload.enabled).then((view) => {
        if (message.payload.enabled && view.status === 'error') {
          post({
            type: 'toast',
            payload: { level: 'error', text: t('remote.quickTunnelFailed', view.error ?? 'unknown') },
          });
        } else if (message.payload.enabled && view.url) {
          post({
            type: 'toast',
            payload: { level: 'info', text: t('remote.quickTunnelStarted', view.url) },
          });
        } else if (!message.payload.enabled) {
          post({
            type: 'toast',
            payload: { level: 'info', text: t('remote.quickTunnelStopped') },
          });
        }
      });
      return;
    }
    if (message.type === 'setRemoteRelayConfig') {
      void remoteBridge.updateRelayConfig(message.payload).then((res) => {
        if (!res.ok) {
          post({
            type: 'toast',
            payload: { level: 'error', text: t('remote.relayConfigInvalid', res.error) },
          });
        } else {
          post({
            type: 'toast',
            payload: { level: 'info', text: t('remote.relayConfigSaved') },
          });
        }
      });
      return;
    }
    if (message.type === 'setRemoteRelayEnabled') {
      void remoteBridge.setRelayEnabled(message.payload.enabled).then((view) => {
        if (message.payload.enabled && view.status === 'error') {
          post({
            type: 'toast',
            payload: { level: 'error', text: t('remote.relayFailed', view.error ?? 'unknown') },
          });
        } else if (message.payload.enabled && view.publicUrl) {
          post({
            type: 'toast',
            payload: { level: 'info', text: t('remote.relayConnected', view.publicUrl) },
          });
        } else if (!message.payload.enabled) {
          post({
            type: 'toast',
            payload: { level: 'info', text: t('remote.relayStopped') },
          });
        }
      });
      return;
    }
    if (message.type === 'setRemotePushConfig') {
      void pushService.updateConfig(message.payload).then(() => pushRemote());
      return;
    }
    if (message.type === 'testRemotePush') {
      const externalUrl = remoteBridge.buildSessionUrl();
      void pushService
        .dispatch(
          {
            kind: 'test',
            title: 'Halo',
            body: t('remote.pushTestBody'),
            ...(externalUrl ? { externalUrl } : {}),
          },
          { ignoreFocusCheck: true },
        )
        .then((res) => {
          if (res.webPushSent > 0 || res.webhookSent) {
            post({ type: 'toast', payload: { level: 'info', text: t('remote.pushTestOk') } });
          } else {
            post({ type: 'toast', payload: { level: 'info', text: t('remote.pushTestNone') } });
          }
        });
      return;
    }
    if (message.type === 'updateImBotChannel') {
      void imBotManager.updateChannel(message.payload);
      return;
    }
    if (message.type === 'generateImBotPairing') {
      imBotManager.generatePairing(message.payload.platform);
      return;
    }
    if (message.type === 'clearImBotPairing') {
      imBotManager.clearPairing();
      return;
    }
    if (message.type === 'revokeImBotUser') {
      void imBotManager.revokeBoundUser(message.payload.id).then((removed) => {
        if (removed) {
          post({ type: 'toast', payload: { level: 'info', text: t('remote.imBotUserRevoked') } });
        }
      });
      return;
    }
    if (message.type === 'testImBotChannel') {
      void imBotManager.testChannel(message.payload.platform).then((res) => {
        if (res.ok) {
          post({
            type: 'toast',
            payload: { level: 'info', text: t('remote.imBotTestOk', res.detail ?? 'OK') },
          });
        } else {
          post({
            type: 'toast',
            payload: { level: 'error', text: t('remote.imBotTestFailed', res.detail ?? 'unknown') },
          });
        }
      });
      return;
    }
    if (message.type === 'ready') {
      const isIdeClient = (clientRequestContext.getStore()?.surface ?? 'ide') === 'ide';
      const dshPath = platform.settings.get<string>('dsh.path', '');
      const zcodePath = platform.settings.get<string>('zcode.path', '');
      const claudePath = platform.settings.get<string>('claude.path', '');
      const piPath = platform.settings.get<string>('pi.path', '');
      const codexPath = platform.settings.get<string>('codex.path', '');
      const codebuddyPath = platform.settings.get<string>('codebuddy.path', '');
      if (
        !isBackendEnvCacheComplete(
          { nodeEnv, availability, executables: cachedExecutables },
          profiles(),
          dshPath,
          zcodePath,
          claudePath,
          piPath,
          codexPath,
          codebuddyPath,
        )
      ) {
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
        if (isIdeClient && pendingModule) {
          post({ type: 'switchWorkbenchModule', payload: { module: pendingModule } });
          pendingModule = undefined;
        }
        return;
      }
      void active.backend.controller.handle(message).then(() => {
        if (isIdeClient && pendingModule) {
          post({ type: 'switchWorkbenchModule', payload: { module: pendingModule } });
          pendingModule = undefined;
        }
      });
      return;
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

  const executeCommand = async (cmd: HostCommandId): Promise<void> => {
    switch (cmd) {
      case 'openWorkbench':
        pendingModule = 'overview';
        platform.openWorkbenchPanel(t('workbench.title'));
        post({ type: 'switchWorkbenchModule', payload: { module: 'overview' } });
        startIfNeeded();
        return;
      case 'openChat':
        await focusModule('sessions');
        return;
      case 'newSession':
        await focusModule('sessions');
        await openNewTabInActive();
        return;
      case 'interrupt':
        await current()?.controller.handle({ type: 'interrupt', payload: {} });
        return;
      case 'selectBackend': {
        const picked = await platform.pickQuickItem(
          profiles().map((p) => ({
            id: p.id,
            label: p.name,
            description:
              p.kind === 'dsh'
                ? 'dsh'
                : p.kind === 'claude'
                  ? 'claude -p'
                  : p.kind === 'pi'
                    ? 'pi --mode rpc'
                    : p.kind === 'zcode'
                      ? 'zcode app-server'
                      : p.kind === 'codex'
                        ? 'codex app-server'
                        : p.kind === 'codebuddy'
                          ? 'codebuddy -p'
                          : `ACP · ${p.command}`,
            picked: p.id === active?.backend.profile.id,
          })),
          { placeHolder: t('ext.selectBackend') },
        );
        if (!picked) return;
        await selectBackendForCurrentTab(picked.id, true);
        return;
      }
      case 'selectChannel': {
        const backendId = active?.backend.profile.id ?? defaultBackendId;
        const profile = profiles().find((p) => p.id === backendId);
        if (!profile) return;
        const state = accountsState();
        const curBinding = state.channels[backendId] ?? channelFor(backendId);
        const officialItems = state.items
          .filter((a) => a.backendId === backendId)
          .map((acc) => ({
            id: `official:${acc.id}`,
            label: `${t('account.officialPrefix')} · ${acc.label}`,
            description: [acc.identity, acc.plan].filter(Boolean).join(' · ') || acc.status,
            picked:
              curBinding.mode === 'official' &&
              (curBinding.accountId ?? systemAccountId(backendId)) === acc.id,
            mode: 'official' as const,
            accountId: acc.id,
          }));
        const gatewayOn = readProtocolGatewayEnabled();
        const providerItems = readProviders()
          .filter((p) => isProviderReadyForBackend(p, profile, { protocolGatewayEnabled: gatewayOn }))
          .map((p) => ({
            id: `provider:${p.id}`,
            label: `${t('account.providerPrefix')} · ${p.name}`,
            description: p.defaultModel || p.models[0]?.id || '',
            picked: curBinding.mode === 'provider' && curBinding.providerId === p.id,
            mode: 'provider' as const,
            providerId: p.id,
          }));
        const allOptions = [...officialItems, ...providerItems];
        const picked = await platform.pickQuickItem(allOptions, {
          placeHolder: t('ext.selectChannel', profile.name),
        });
        if (!picked) return;
        dispatchWebviewMessage({
          type: 'setBackendChannel',
          payload:
            picked.mode === 'provider'
              ? { backendId, mode: 'provider', providerId: picked.providerId }
              : { backendId, mode: 'official', accountId: picked.accountId },
        });
        return;
      }
      case 'loginAccount': {
        const state = accountsState();
        const backendId = active?.backend.profile.id ?? defaultBackendId;
        const profileMap = new Map(profiles().map((p) => [p.id, p]));
        const candidates = state.items
          .slice()
          .sort((a, b) => (a.backendId === backendId ? -1 : b.backendId === backendId ? 1 : 0))
          .map((acc) => ({
            id: acc.id,
            label: `${profileMap.get(acc.backendId)?.name ?? acc.backendId} · ${acc.label}`,
            description: [acc.identity, acc.status].filter(Boolean).join(' · '),
            backendId: acc.backendId,
          }));
        const picked = await platform.pickQuickItem(candidates, {
          placeHolder: t('ext.loginAccount'),
        });
        if (!picked) return;
        dispatchWebviewMessage({
          type: 'loginAccount',
          payload: { id: picked.id, backendId: picked.backendId },
        });
        return;
      }
      case 'selectModel': {
        const chat = current()?.controller;
        if (!chat) return;
        const models = chat.modelState();
        if (models.options.length === 0) {
          void platform.showMessage('info', t('ext.noModels'));
          return;
        }
        const candidates = models.options.flatMap((option) =>
          (option.efforts.length > 1 ? option.efforts : [undefined]).map((effort, idx) => {
            const description = [option.group, effort?.name].filter(Boolean).join(' · ');
            return {
              id: `${option.provider ?? ''}:${option.model}:${effort?.id ?? idx}`,
              label: option.name,
              ...(description ? { description } : {}),
              ...(option.description ? { detail: option.description } : {}),
              picked: option.provider === models.current?.provider && option.model === models.current?.model,
              option,
              effort: effort?.id ?? option.efforts[0]?.id,
            };
          }),
        );
        const picked = await platform.pickQuickItem(candidates, { placeHolder: t('ext.selectModel') });
        if (picked) {
          await chat.handle({
            type: 'selectModel',
            payload: {
              provider: picked.option.provider,
              model: picked.option.model,
              ...(picked.effort ? { reasoningEffort: picked.effort } : {}),
            },
          });
        }
        return;
      }
      case 'explainSelection': {
        const sending = current()?.controller.askAboutSelection('explain');
        await focusModule('sessions');
        await sending;
        return;
      }
      case 'fixSelection': {
        const sending = current()?.controller.askAboutSelection('fix');
        await focusModule('sessions');
        await sending;
        return;
      }
      case 'testSelection': {
        const sending = current()?.controller.askAboutSelection('test');
        await focusModule('sessions');
        await sending;
        return;
      }
      case 'addToChat':
        current()?.controller.pinActiveEditor();
        await focusModule('sessions');
        return;
      case 'configureApiKey':
        await current()?.controller.configureApiKey();
        return;
      case 'renameSession':
        await current()?.controller.renameSession();
        return;
      case 'selectFolder':
        await selectFolderCommand();
        return;
      case 'restartRuntime':
        current()?.restart();
        return;
      case 'openWebUI':
        await current()?.controller.handle({ type: 'openWebUI', payload: {} });
        return;
      case 'showLogs':
        platform.showLogs();
        return;
      case 'toggleRemoteBridge': {
        const nextEnabled = !remoteBridge.isEnabled;
        const state = await remoteBridge.setEnabled(nextEnabled);
        void platform.showMessage(
          state.error ? 'error' : 'info',
          state.error
            ? t('remote.startFailed', state.error)
            : nextEnabled
              ? t('remote.enabledNotice', state.selectedHost ?? '127.0.0.1', String(state.port ?? 0))
              : t('remote.disabledNotice'),
        );
        return;
      }
      case 'generateRemotePairing': {
        const state = await remoteBridge.generatePairing();
        if (state.pairing) {
          await platform.writeClipboard(state.pairing.url);
          void platform.showMessage('info', t('remote.pairingCopied', state.pairing.url));
        }
        return;
      }
      case 'showRemoteDevices': {
        const state = remoteBridge.getState();
        void platform.showMessage(
          'info',
          t('remote.devicesSummary', state.devices.length, state.connectedClients),
        );
        return;
      }
    }
  };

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
    onWorkspaceChanged: () => active?.backend.controller.workspaceChanged(),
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
      googleAuthSeq += 1;
      activeGoogleAuthHandle?.cancel();
      activeGoogleAuthHandle = undefined;
      activeMcpOAuth?.handle.cancel();
      activeMcpOAuth = undefined;
      cloudProxyBox.connection?.dispose();
      sshTunnelManager.closeAll();
      cloudProxyBox.connection = undefined;
      cloudProxyBox.activeEnvId = undefined;
      if (gatewayLogTimer) {
        clearTimeout(gatewayLogTimer);
        gatewayLogTimer = undefined;
      }
      if (accountAutoRefreshTimer) {
        clearInterval(accountAutoRefreshTimer);
        accountAutoRefreshTimer = undefined;
      }
      accountAuthFlow.dispose();
      terminalManager.dispose();
      workspaceFileWatcher.dispose();
      await browserMcpServer.stop();
      await browserManager.dispose();
      for (const dispose of disposers.splice(0)) dispose();
      await imBotManager.dispose();
      await remoteBridge.stop();
      clientHub.dispose();
      hub?.dispose();
      hub = undefined;
      const stops = [...managedBackends.values(), ...worktreeBackends.values()].map((entry) =>
        entry.backend.stop().catch((error: unknown) => log(`停止底层失败：${String(error)}`)),
      );
      managedBackends.clear();
      worktreeBackends.clear();
      splitTabKeys.clear();
      lastBackendRunning.clear();
      runningSessionKeys.clear();
      notifiers.clear();
      active = undefined;
      await Promise.all([...stops, providerProxy.dispose()]);
    },
  };
}

function emptyWorkbenchState(): WorkbenchState {
  return {
    overview: { waiting: [], todos: [], running: [], upcoming: [], unread: [] },
    schedules: [],
    agents: [],
    tasks: { items: [], autoRun: true },
    sessionGroups: [],
  };
}
