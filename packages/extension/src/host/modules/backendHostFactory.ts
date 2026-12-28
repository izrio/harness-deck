import {
  deriveTurns,
  type AccountsState,
  type AppearanceState,
  type BackendChannelBinding,
  type BackendsState,
  type ExtensionsState,
  type FilePickKind,
  type HostToWebview,
  type InstalledSkillView,
  type McpServerConfig,
  type PreferencesState,
  type ProjectsState,
  type ProviderConfig,
  type ProvidersState,
  type WebviewToHost,
  type WorkbenchState,
} from '@harness-deck/shared';
import {
  accountIsolationDir,
  antigravityAccountIsolationPaths,
  buildAccountIsolationSpec,
  prepareAccountLaunchPatch,
} from '../../accounts/AccountIsolation.ts';
import { codebuddyAccountKey, prepareCodebuddyOAuthLaunch } from '../../accounts/CodebuddyAuthHandover.ts';
import { isSystemAccountId, systemAccountId } from '../../accounts/AccountStore.ts';
import type { CachedExecutableRecord } from '../../backend/envCache.ts';
import type { BackendHost } from '../../backend/host.ts';
import type { BackendProfile, RunningBackend } from '../../backend/types.ts';
import { prepareBackendLaunch } from '../../extensions/mcpService.ts';
import { captureTurnCheckpoint } from '../../git/CheckpointManager.ts';
import type { WorkbenchHub } from '../../hub/WorkbenchHub.ts';
import { t } from '../../i18n.ts';
import type { NotificationDispatcher } from '../../notifications/NotificationService.ts';
import { normalizeProjectPath } from '../../projects/ProjectService.ts';
import { isAutoDetectedCommandSpec } from '../../backend/envCache.ts';
import { resolveReachableWslHttpProxy } from '../../providers/proxy/wslWindowsProxy.ts';
import { isWslWindowsPath } from '../../runtime/wsl.ts';
import type { UnifiedTabsModel } from '../../vm/UnifiedTabs.ts';
import type { Workbench } from '../../vm/workbench.ts';
import type { HostPlatform } from '../HostPlatform.ts';
import type { AccountsProvidersModule } from './accountsProvidersModule.ts';

export interface HostManagedEntry {
  readonly backend: RunningBackend;
  modelLabel?: string;
  boundProviderSignature?: string;
  lastObservedSessionId?: string;
  workspacePath: string;
  readonly pinnedChannel?: BackendChannelBinding;
}

export interface BackendHostFactoryDeps {
  readonly platform: HostPlatform;
  readonly storageRoot: string;
  readonly inWsl: boolean;
  readonly processEnv: (extra?: Readonly<Record<string, string | undefined>>) => Record<string, string | undefined>;
  readonly log: (line: string) => void;
  readonly runtimeLog: (line: string, stream: 'stdout' | 'stderr') => void;
  readonly getWorkspacePath: () => string;
  readonly defaultWorkspacePath: () => string;
  readonly getWorkspaceFolders: () => readonly { readonly path: string; readonly name: string }[];
  readonly getActive: () => HostManagedEntry | undefined;
  readonly getManagedBackend: (id: string) => HostManagedEntry | undefined;
  readonly getAllManagedForBackend: (id: string) => readonly HostManagedEntry[];
  readonly isBackendRunningTurn: (entry: HostManagedEntry) => boolean;
  readonly mobileAwareWorkbench: Workbench;
  readonly isAnyClientVisible: () => boolean;
  readonly postForBackend: (backendId: string, message: HostToWebview, sourceEntry?: HostManagedEntry) => void;
  readonly selectFolderCommand: () => Promise<void>;
  readonly openExternalVoid: (url: string) => void;
  readonly updateStatusBar: () => void;
  readonly notifierFor: (backendId: string) => NotificationDispatcher;
  readonly readAppearance: () => AppearanceState;
  readonly readPreferences: () => PreferencesState;
  readonly backendsState: () => BackendsState;
  readonly projectsState: () => ProjectsState;
  readonly extensionsState: () => ExtensionsState;
  readonly readEffectiveMcpServers: () => readonly McpServerConfig[];
  readonly getInstalledSkills: () => readonly InstalledSkillView[];
  readonly resolveMcpServersForLaunch: () => Promise<readonly McpServerConfig[]>;
  readonly ensureBrowserMcpReady: () => Promise<void>;
  readonly ensureAgentsMcpReady?: () => Promise<void>;
  readonly ensureMemoryMcpReady?: () => Promise<void>;
  readonly rebindOrchestrationParent?: (oldKey: string, newKey: string, newSessionId?: string) => void;
  readonly rebindMemorySessionKey?: (oldKey: string, newKey: string) => void;
  readonly onRunningStateChanged?: () => void;
  readonly applyAppearancePatch: (patch: Extract<WebviewToHost, { type: 'setAppearance' }>['payload']) => Promise<void>;
  readonly applyPreferencesPatch: (patch: Extract<WebviewToHost, { type: 'setPreferences' }>['payload']) => Promise<void>;
  readonly pushBackends: () => void;
  readonly pushUnifiedTabs: (force?: boolean) => void;
  readonly isSuppressTabSync: () => boolean;
  readonly isUnifiedTabsRestored: () => boolean;
  readonly unifiedTabs: UnifiedTabsModel;
  readonly lastBackendRunning: Map<string, boolean>;
  readonly runningSessionKeys: Set<string>;
  readonly checkpointKey: (backendId: string, sessionId: string) => string;
  readonly sessionBoundWorkspace: Map<string, string>;
  readonly checkpointsBySession: Map<string, readonly number[]>;
  readonly refreshSessionCheckpoints: (cwd: string, backendId: string, sessionId: string | undefined) => Promise<readonly number[]>;
  readonly getHub: () => WorkbenchHub | undefined;
  readonly readWorkbenchStateSafe: () => WorkbenchState;
  readonly availability: Map<string, boolean>;
  readonly installedVersions: Map<string, string>;
  readonly cachedExecutables: Map<string, CachedExecutableRecord>;
  readonly getManagedExecutable?: (id: string) => string | undefined;
  readonly persistEnvCache: () => void;
  readonly onBackendIdleAfterTurn?: (backendId: string) => void;
  readonly accountsProviders: AccountsProvidersModule;
}

const MAX_BOUND_WORKSPACES = 128;

interface ObservedSessionSignature {
  readonly sessionId: string | undefined;
  readonly title: string;
  readonly running: boolean;
  readonly sync: string;
  readonly turnAborted: boolean;
  readonly goalPhase: string | undefined;
  readonly goalObjective: string | undefined;
  readonly interactionIds: readonly string[];
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function sameObservation(prev: ObservedSessionSignature | undefined, next: ObservedSessionSignature): boolean {
  return (
    prev !== undefined &&
    prev.sessionId === next.sessionId &&
    prev.title === next.title &&
    prev.running === next.running &&
    prev.sync === next.sync &&
    prev.turnAborted === next.turnAborted &&
    prev.goalPhase === next.goalPhase &&
    prev.goalObjective === next.goalObjective &&
    sameStringArray(prev.interactionIds, next.interactionIds)
  );
}

export function createBackendHostForProfile(
  deps: BackendHostFactoryDeps,
  profile: BackendProfile,
  getEntry?: () => HostManagedEntry | undefined,
): BackendHost {
  const { platform, storageRoot, inWsl, processEnv, log, runtimeLog, accountsProviders } = deps;
  const resolveEntry = (): HostManagedEntry | undefined => getEntry?.() ?? deps.getManagedBackend(profile.id);
  const isThisActive = (): boolean => {
    const entry = resolveEntry();
    return entry !== undefined ? deps.getActive() === entry : deps.getActive()?.backend.profile.id === profile.id;
  };
  const lastObsByEntry = new WeakMap<HostManagedEntry, ObservedSessionSignature>();
  let lastObsFallback: ObservedSessionSignature | undefined;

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
    workspacePath: () => resolveEntry()?.workspacePath ?? deps.getWorkspacePath(),
    stateKey: (name) => {
      const targetWs = resolveEntry()?.workspacePath ?? deps.getWorkspacePath();
      return deps.getWorkspaceFolders().length > 1 || targetWs !== deps.defaultWorkspacePath()
        ? `${name}:${targetWs}`
        : name;
    },
    onStatus: (nextStatus) => {
      if (isThisActive()) {
        deps.updateStatusBar();
      }
      const entry = resolveEntry();
      const sessionId = entry?.lastObservedSessionId;
      const agentName = profile.name;
      const notifier = deps.notifierFor(profile.id);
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
      deps.pushBackends();
    },
    controllerOptions: () => ({
      workbench: deps.mobileAwareWorkbench,
      includeActiveEditor: () => platform.settings.get<boolean>('context.includeActiveEditor', true),
      post: (message) => deps.postForBackend(profile.id, message, resolveEntry()),
      isVisible: () => deps.isAnyClientVisible() && isThisActive(),
      log,
      folderLabel: () => {
        const targetWs = resolveEntry()?.workspacePath ?? deps.getWorkspacePath();
        const folders = deps.getWorkspaceFolders();
        return folders.length > 1
          ? folders.find((f) => (normalizeProjectPath(f.path) || f.path) === targetWs)?.name
          : undefined;
      },
      selectFolder: () => void deps.selectFolderCommand(),
      openExternal: deps.openExternalVoid,
      showLogs: () => platform.showLogs(),
      appearance: deps.readAppearance,
      preferences: deps.readPreferences,
      backends: deps.backendsState,
      providers: (): ProvidersState => accountsProviders.providersState(),
      accounts: (): AccountsState => accountsProviders.accountsState(),
      projects: deps.projectsState,
      extensions: deps.extensionsState,
      runtimeMcpServers: deps.readEffectiveMcpServers,
      showTurnChanges: () => platform.settings.get<boolean>('ui.showTurnChanges', false),
      openSettings: () => platform.openHostSettings(),
      setAppearance: deps.applyAppearancePatch,
      setPreferences: deps.applyPreferencesPatch,
      pickFiles: (kind?: FilePickKind) => {
        const selectFolders = kind === 'folders';
        return platform.pickOpenDialog({
          canSelectMany: true,
          canSelectFiles: !selectFolders,
          canSelectFolders: selectFolders,
          defaultPath: resolveEntry()?.workspacePath ?? deps.getWorkspacePath(),
          title: t(selectFolders ? 'files.pickFoldersTitle' : 'files.pickFilesTitle'),
        });
      },
      onSessionObserve: (obs) => {
        const entry = resolveEntry();
        if (entry && obs.sessionId) entry.lastObservedSessionId = obs.sessionId;
        const workspacePath = deps.getWorkspacePath();
        const curTab = deps.unifiedTabs.current;
        const needsDraftBind = Boolean(
          !deps.isSuppressTabSync() &&
            isThisActive() &&
            obs.sessionId &&
            deps.isUnifiedTabsRestored() &&
            curTab &&
            curTab.backendId === profile.id &&
            !curTab.sessionId,
        );
        const prevObs = entry ? lastObsByEntry.get(entry) : lastObsFallback;
        const nextObs: ObservedSessionSignature = {
          sessionId: obs.sessionId,
          title: obs.title,
          running: obs.running,
          sync: obs.sync,
          turnAborted: Boolean(obs.turnAborted),
          goalPhase: obs.goalPhase,
          goalObjective: obs.goalObjective,
          interactionIds: obs.interactionIds.length > 0 ? [...obs.interactionIds] : [],
        };
        const obsChanged = !sameObservation(prevObs, nextObs);
        if (!obsChanged && !needsDraftBind) {
          return;
        }
        if (entry) lastObsByEntry.set(entry, nextObs);
        else lastObsFallback = nextObs;

        let tabsMayHaveChanged = false;
        if (needsDraftBind && curTab && obs.sessionId) {
          accountsProviders.sessionChannels.commitDraftToSession(
            profile.id,
            obs.sessionId,
            curTab.key,
            entry?.pinnedChannel ?? accountsProviders.channelFor(profile.id),
          );
          deps.unifiedTabs.bindCurrentSession(
            profile.id,
            obs.sessionId,
            obs.title && obs.title !== t('session.new') ? obs.title : undefined,
            entry?.workspacePath ?? workspacePath,
          );
          deps.rebindOrchestrationParent?.(`tab:${curTab.key}`, `${profile.id}:${obs.sessionId}`, obs.sessionId);
          deps.rebindOrchestrationParent?.(`draft:${profile.id}`, `${profile.id}:${obs.sessionId}`, obs.sessionId);
          deps.rebindMemorySessionKey?.(`tab:${curTab.key}`, `${profile.id}:${obs.sessionId}`);
          deps.rebindMemorySessionKey?.(`draft:${profile.id}`, `${profile.id}:${obs.sessionId}`);
          tabsMayHaveChanged = true;
        }
        if (
          obs.sessionId &&
          obs.title &&
          obs.title !== t('session.new') &&
          (prevObs?.sessionId !== obs.sessionId || prevObs?.title !== obs.title)
        ) {
          deps.unifiedTabs.updateCachedTitle(profile.id, obs.sessionId, obs.title);
          tabsMayHaveChanged = true;
        }
        deps.notifierFor(profile.id).observeSession({
          ...obs,
          agentName: profile.name,
          format: {
            attention: (agent, title) => t('notify.attention', agent, title),
            turnComplete: (agent, title) => t('notify.turnComplete', agent, title),
            scheduledComplete: (title) => t('notify.scheduledComplete', title),
          },
        });
        const prevRunning = deps.lastBackendRunning.get(profile.id) ?? false;
        const anyRunning =
          obs.running || deps.getAllManagedForBackend(profile.id).some((item) => deps.isBackendRunningTurn(item));
        const sessionKey = obs.sessionId ? `${profile.id}\u0000${obs.sessionId}` : undefined;
        const prevSessionRunning = sessionKey ? deps.runningSessionKeys.has(sessionKey) : false;
        if (sessionKey) {
          if (obs.running) deps.runningSessionKeys.add(sessionKey);
          else deps.runningSessionKeys.delete(sessionKey);
        }
        if (prevRunning !== anyRunning) {
          deps.lastBackendRunning.set(profile.id, anyRunning);
          deps.pushBackends();
        }
        if (prevSessionRunning !== obs.running || prevRunning !== anyRunning) {
          deps.onRunningStateChanged?.();
          tabsMayHaveChanged = true;
        }
        if ((prevSessionRunning && !obs.running) || (prevRunning && !anyRunning)) {
          deps.onBackendIdleAfterTurn?.(profile.id);
        }
        if (obs.sessionId) {
          const ck = deps.checkpointKey(profile.id, obs.sessionId);
          if (!deps.sessionBoundWorkspace.has(ck)) {
            const matchedTab = deps.unifiedTabs.items.find(
              (tab) => tab.backendId === profile.id && tab.sessionId === obs.sessionId,
            );
            deps.sessionBoundWorkspace.set(
              ck,
              matchedTab?.worktreePath ?? matchedTab?.projectPath ?? entry?.workspacePath ?? workspacePath,
            );
            while (deps.sessionBoundWorkspace.size > MAX_BOUND_WORKSPACES) {
              const oldestKey = deps.sessionBoundWorkspace.keys().next().value;
              if (oldestKey === undefined) break;
              deps.sessionBoundWorkspace.delete(oldestKey);
            }
          }
        }
        if (prevSessionRunning && !obs.running && obs.sessionId) {
          const snap = entry?.backend.controller.peekSnapshot?.() ?? entry?.backend.controller.snapshot();
          const turnCount = snap ? (snap.session.turns ?? deriveTurns(snap.items, false)).length : 0;
          const targetCwd =
            deps.sessionBoundWorkspace.get(deps.checkpointKey(profile.id, obs.sessionId)) ??
            entry?.workspacePath ??
            workspacePath;
          if (turnCount > 0) {
            void captureTurnCheckpoint(targetCwd, obs.sessionId, turnCount).then((ok) => {
              if (ok) void deps.refreshSessionCheckpoints(targetCwd, profile.id, obs.sessionId);
            });
          }
          deps.getHub()?.checkGitStateNow({ forceRefresh: true });
        }
        if (
          tabsMayHaveChanged ||
          prevObs?.sessionId !== nextObs.sessionId ||
          prevObs?.sync !== nextObs.sync ||
          !sameStringArray(prevObs?.interactionIds ?? [], nextObs.interactionIds)
        ) {
          deps.pushUnifiedTabs();
        }
        const hub = deps.getHub();
        if (hub) {
          hub.observeSession(obs, profile.id);
          if (prevSessionRunning !== obs.running) {
            hub.pushNow();
          }
        }
      },
      onSessionRekey: (oldSessionId, newSessionId) => {
        const oldCk = deps.checkpointKey(profile.id, oldSessionId);
        const newCk = deps.checkpointKey(profile.id, newSessionId);
        const boundCwd = deps.sessionBoundWorkspace.get(oldCk);
        if (boundCwd) {
          deps.sessionBoundWorkspace.set(newCk, boundCwd);
          deps.sessionBoundWorkspace.delete(oldCk);
        }
        const prevCkpts = deps.checkpointsBySession.get(oldCk);
        if (prevCkpts) {
          deps.checkpointsBySession.set(newCk, prevCkpts);
          deps.checkpointsBySession.delete(oldCk);
        }
        accountsProviders.sessionChannels.rekeySession(profile.id, oldSessionId, newSessionId);
        accountsProviders.scopedProviderModels.rekeySession(profile.id, oldSessionId, newSessionId);
        deps.rebindOrchestrationParent?.(
          `${profile.id}:${oldSessionId}`,
          `${profile.id}:${newSessionId}`,
          newSessionId,
        );
        deps.rebindMemorySessionKey?.(`${profile.id}:${oldSessionId}`, `${profile.id}:${newSessionId}`);
        if (deps.unifiedTabs.rekeySession(profile.id, oldSessionId, newSessionId)) {
          deps.pushUnifiedTabs();
        }
      },
      isHiddenSession: (sessionId) => deps.getHub()?.isHiddenSession(sessionId, profile.id) ?? false,
      workbenchState: deps.readWorkbenchStateSafe,
      onModelChange: (label) => {
        const entry = resolveEntry();
        if (entry) entry.modelLabel = label;
        if (isThisActive()) {
          deps.updateStatusBar();
        }
        deps.getHub()?.schedulePush();
      },
    }),
    getCachedExecutable: (profileId, commandSpec) => {
      const entry = deps.cachedExecutables.get(profileId);
      if (!entry || entry.commandSpec !== commandSpec) return undefined;
      if (inWsl && isAutoDetectedCommandSpec(entry.commandSpec) && isWslWindowsPath(entry.command)) {
        deps.cachedExecutables.delete(profileId);
        deps.persistEnvCache();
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
        const hadExec = deps.cachedExecutables.delete(profileId);
        const wasAvail = deps.availability.get(profileId);
        deps.availability.set(profileId, false);
        if (hadExec || wasAvail !== false) {
          deps.persistEnvCache();
          deps.pushBackends();
        }
        return;
      }
      const prev = deps.cachedExecutables.get(profileId);
      const mergedVer = resolved.version ?? prev?.version;
      deps.cachedExecutables.set(profileId, {
        commandSpec,
        command: resolved.command,
        ...(mergedVer ? { version: mergedVer } : {}),
        ...(resolved.mtimeMs !== undefined ? { mtimeMs: resolved.mtimeMs } : {}),
        ...(resolved.size !== undefined ? { size: resolved.size } : {}),
      });
      deps.availability.set(profileId, true);
      if (resolved.version && !deps.installedVersions.has(profileId)) {
        deps.installedVersions.set(profileId, resolved.version);
      }
      deps.persistEnvCache();
      deps.pushBackends();
    },
    ...(deps.getManagedExecutable ? { managedExecutable: (id: string) => deps.getManagedExecutable?.(id) } : {}),
    boundProvider: (backendId, sessionId): ProviderConfig | undefined => {
      const pinned = resolveEntry()?.pinnedChannel;
      if (pinned) {
        return pinned.mode === 'provider'
          ? accountsProviders.readProviders().find((p) => p.id === pinned.providerId)
          : undefined;
      }
      return accountsProviders.effectiveProviderFor(backendId, sessionId);
    },
    providerSignature: (backendId, sessionId): string => {
      const pinned = resolveEntry()?.pinnedChannel;
      if (pinned) {
        return accountsProviders.channelSignatureFor(backendId, pinned);
      }
      return accountsProviders.boundProviderSignatureFor(backendId, sessionId ? { sessionId } : undefined);
    },
    resolveAccountConfigDir: (backendId, sessionId) => {
      const binding = resolveEntry()?.pinnedChannel ?? accountsProviders.effectiveChannelFor(backendId, sessionId);
      if (binding.mode !== 'official') return undefined;
      const accountId = binding.accountId ?? systemAccountId(backendId);
      if (isSystemAccountId(accountId)) return undefined;
      const lower = backendId.toLowerCase();
      if (lower === 'antigravity') {
        return antigravityAccountIsolationPaths(storageRoot, backendId, accountId).geminiDir;
      }
      if (lower === 'claude' || lower === 'codebuddy' || lower === 'codex' || lower === 'pi' || lower === 'oh-my-pi') {
        return accountIsolationDir(storageRoot, backendId, accountId);
      }
      return undefined;
    },
    prepareAccountLaunch: async (backendId, baseEnv, sessionId, options) => {
      const binding = resolveEntry()?.pinnedChannel ?? accountsProviders.effectiveChannelFor(backendId, sessionId);
      if (binding.mode !== 'official') return undefined;
      const accountId = binding.accountId ?? systemAccountId(backendId);
      const acc = isSystemAccountId(accountId)
        ? undefined
        : accountsProviders.readAccounts().find((a) => a.id === accountId);
      const lowerBackend = backendId.toLowerCase();
      const prevSlotOwner = accountsProviders.currentSlotOwner(backendId);
      const allAccounts = accountsProviders.readAccounts();
      const validAccountIds = new Set(allAccounts.map((a) => a.id));
      const useCodebuddyHandoverCoordinator = lowerBackend === 'codebuddy' && Boolean(options?.command);
      const patch = await prepareAccountLaunchPatch({
        backendId,
        accountId,
        ...(acc ? { account: acc } : {}),
        storageRoot,
        baseEnv,
        secrets: platform.secrets,
        activateSlot: lowerBackend === 'codebuddy' && !useCodebuddyHandoverCoordinator,
        validAccountIds,
        ...(prevSlotOwner ? { previousAccountId: prevSlotOwner } : {}),
      });
      // WSL2 下若子进程尚未配置 HTTP(S) 代理，自动探测并补注可连通的 Windows 宿主机系统代理，
      // 避免切换闲置账号后 CLI 静默刷新过期 OAuth token 时直连外网 DNS 失败导致 Authentication required。
      let launchEnv = { ...patch.env };
      if (!launchEnv.HTTPS_PROXY && !launchEnv.https_proxy && !launchEnv.HTTP_PROXY && !launchEnv.http_proxy) {
        const proxyStr = await resolveReachableWslHttpProxy(new URL('https://oauth2.googleapis.com/token')).catch(
          () => undefined,
        );
        if (proxyStr) {
          launchEnv.HTTPS_PROXY = proxyStr;
          launchEnv.HTTP_PROXY = proxyStr;
        }
      }
      let usedCodebuddyDiskSlot = patch.usedCodebuddyDiskSlot;
      let codebuddyHandoverAccessToken: string | undefined;
      let codebuddyHandoverAccountKey: string | undefined;
      let launchCleanup: (() => Promise<void>) | undefined = patch.cleanup;
      const workspaceDir = resolveEntry()?.workspacePath ?? deps.getWorkspacePath();
      if (useCodebuddyHandoverCoordinator && options?.command) {
        const oauthLaunch = await prepareCodebuddyOAuthLaunch({
          command: options.command,
          accountId,
          ...(acc ? { account: acc } : {}),
          storageRoot,
          cwd: workspaceDir,
          baseEnv: launchEnv,
          secrets: platform.secrets,
          ...(prevSlotOwner ? { currentSlotOwner: prevSlotOwner } : {}),
          validAccountIds,
          isOtherDiskSlotAccountRunning: () =>
            deps.getAllManagedForBackend(backendId).some((entry) => deps.isBackendRunningTurn(entry)),
          onActivatedDiskSlot: (id) => accountsProviders.setLastActiveCodebuddyAccountId(id),
          holdLeaseForRun: options.purpose === 'probe',
          log,
        });
        launchEnv = oauthLaunch.env;
        usedCodebuddyDiskSlot = oauthLaunch.usedCodebuddyDiskSlot;
        codebuddyHandoverAccessToken = oauthLaunch.handoverAccessToken;
        if (codebuddyHandoverAccessToken) {
          codebuddyHandoverAccountKey = codebuddyAccountKey(accountId, launchEnv);
        }
        launchCleanup = oauthLaunch.cleanup;
      }
      if (lowerBackend === 'antigravity') {
        accountsProviders.setLastActiveAntigravityAccountId(accountId);
      } else if (lowerBackend === 'codebuddy' && usedCodebuddyDiskSlot === true) {
        accountsProviders.setLastActiveCodebuddyAccountId(accountId);
      }
      const siblingAccountIds = allAccounts
        .filter((a) => a.backendId.toLowerCase() === lowerBackend)
        .map((a) => a.id);
      const otherAccountDirs = allAccounts
        .filter((a) => !(a.backendId.toLowerCase() === lowerBackend && a.id === accountId))
        .map((a) => accountIsolationDir(storageRoot, a.backendId, a.id));
      const isolation = buildAccountIsolationSpec({
        backendId,
        accountId,
        siblingAccountIds,
        otherAccountDirs,
        storageRoot,
        workspaceDir,
        ...(patch.configDir ? { configDir: patch.configDir } : {}),
        ...(acc?.isolateSessions ? { isolateSessions: true } : {}),
        ...(patch.stripEnvKeys ? { stripEnvKeys: patch.stripEnvKeys } : {}),
        baseEnv: launchEnv,
      });
      return {
        ...patch,
        env: launchEnv,
        isolation,
        ...(usedCodebuddyDiskSlot !== undefined ? { usedCodebuddyDiskSlot } : {}),
        ...(codebuddyHandoverAccessToken ? { codebuddyHandoverAccessToken } : {}),
        ...(codebuddyHandoverAccountKey ? { codebuddyHandoverAccountKey } : {}),
        ...(launchCleanup ? { cleanup: launchCleanup } : {}),
      };
    },
    ensureProviderProxy: async (scope) => {
      const { providerProxy } = accountsProviders;
      const hadOrigin = Boolean(providerProxy.origin);
      const origin = await providerProxy.ensureStarted();
      if (!hadOrigin) {
        const entry = resolveEntry();
        if (entry) {
          entry.boundProviderSignature = entry.pinnedChannel
            ? accountsProviders.channelSignatureFor(profile.id, entry.pinnedChannel)
            : accountsProviders.boundProviderSignatureFor(profile.id);
        }
        if (accountsProviders.readProtocolGatewayEnabled()) {
          accountsProviders.pushProviders();
        }
      }
      const token = scope?.trim() ? providerProxy.issueScopeToken(scope.trim()) : providerProxy.token;
      return { origin, token };
    },
    isProtocolGatewayEnabled: accountsProviders.readProtocolGatewayEnabled,
    onProviderModelSelected: (providerId, model, scope) => {
      const bid = scope?.backendId ?? profile.id;
      const sid = scope?.sessionId;
      accountsProviders.scopedProviderModels.set(providerId, model, {
        backendId: bid,
        ...(sid ? { sessionId: sid } : {}),
      });
      if (!accountsProviders.isPerSessionProcessBackend(bid)) {
        accountsProviders.scopedProviderModels.setBackendActive(bid, providerId, model);
      }
    },
    prepareBackendLaunch: async (targetProfile, options) => {
      await Promise.all([
        deps.ensureBrowserMcpReady(),
        deps.ensureAgentsMcpReady?.(),
        deps.ensureMemoryMcpReady?.(),
      ]);
      return prepareBackendLaunch({
        storageRoot,
        profile: targetProfile,
        skills: deps.getInstalledSkills(),
        mcpServers: await deps.resolveMcpServersForLaunch(),
        env: processEnv(),
        ...(options?.browserSessionId ? { browserSessionId: options.browserSessionId } : {}),
      });
    },
  };
}
