import type {
  AccountAutomationConfig,
  AccountConfig,
  AccountLoginProgress,
  AccountsState,
  AccountView,
  BackendChannelBinding,
  ConfigSyncConfig,
  PrivacyAuditEntry,
  PrivacyMaskingConfig,
  ProviderApiKeySlotView,
  ProviderConfig,
  ProvidersState,
  RoutingGroupConfig,
  SceneProfilesState,
  SessionRelocationRecord,
  UsageSummaryView,
  HostToWebview,
  WebviewToHost,
} from '@harness-deck/shared';
import {
  ACCOUNT_AUTOMATION_STORAGE_KEY,
  parseAccountAutomationConfig,
  pickBestAutoSwitchTarget,
} from '../../accounts/AccountAutomation.ts';
import { AccountAuthFlowManager } from '../../accounts/AccountAuthFlow.ts';
import { inspectOfficialAccount, type AccountInspectionResult } from '../../accounts/AccountInspector.ts';
import { switchCodebuddyCredentialSlot } from '../../accounts/AccountIsolation.ts';
import {
  activeOfficialAccountId,
  isSystemAccountId,
  parseAccountsSetting,
  parseBackendChannelsSetting,
  resolveBackendChannel,
  systemAccountId,
  upsertAccountSetting,
} from '../../accounts/AccountStore.ts';
import {
  SCENE_PROFILES_STORAGE_KEY,
  parseSceneProfilesState,
} from '../../accounts/SceneProfileStore.ts';
import { ScopedProviderModelRegistry, SessionChannelStore, SESSION_CHANNELS_STORAGE_KEY } from '../../accounts/SessionIsolationStore.ts';
import type { BackendProfile, RunningBackend } from '../../backend/types.ts';
import { t } from '../../i18n.ts';
import { ProviderProxy } from '../../providers/ProviderProxy.ts';
import type { PrivacyMaskingEngine } from '../../providers/privacyMasking.ts';
import type { UsageLedgerAppendInput } from '../../providers/usageLedger.ts';
import {
  ROUTING_GROUPS_STORAGE_KEY,
  buildProvidersState,
  parseProvidersSetting,
  parseRoutingGroupsSetting,
  providerPoolSecretKey,
  providerSecretKey,
} from '../../providers/ProviderStore.ts';
import { clearQuotaCacheFor, quotaProviderFor, type QuotaServiceOptions } from '../../quota/provider.ts';
import { extraSearchDirsForCommand, locateExecutable } from '../../runtime/locate.ts';
import type { UnifiedTabsModel } from '../../vm/UnifiedTabs.ts';
import type { HostPlatform } from '../HostPlatform.ts';

const SYSTEM_ACCOUNT_LABELS_KEY = 'harnessDeck.systemAccountLabels';
const HIDDEN_SYSTEM_ACCOUNTS_KEY = 'harnessDeck.hiddenSystemAccounts';

export interface AccountsManagedEntry {
  readonly backend: RunningBackend;
  boundProviderSignature: string;
  lastObservedSessionId?: string;
  readonly pinnedChannel?: BackendChannelBinding;
}

export interface ProviderGovernanceHooks {
  readonly isStreamContinuationEnabled: () => boolean;
  readonly getPrivacyMaskingConfig: () => PrivacyMaskingConfig;
  readonly getPrivacyMasker: () => PrivacyMaskingEngine | undefined;
  readonly getPrivacyAudit?: () => readonly PrivacyAuditEntry[];
  readonly recordPrivacyAudit?: (entry: Omit<PrivacyAuditEntry, 'id' | 'timestamp'>) => void;
  readonly setPrivacyMaskingEnabled?: (enabled: boolean) => Promise<void>;
  readonly recordUsage: (entry: UsageLedgerAppendInput) => void;
  readonly getUsageSummary: () => UsageSummaryView | undefined;
  readonly getConfigSyncConfig: () => ConfigSyncConfig;
  readonly getRelocationHistory: () => readonly SessionRelocationRecord[];
}

export interface AccountsProvidersModuleDeps {
  readonly platform: HostPlatform;
  readonly storageRoot: string;
  readonly post: (message: HostToWebview) => void;
  readonly log: (line: string) => void;
  readonly processEnv: (extra?: Readonly<Record<string, string | undefined>>) => Record<string, string | undefined>;
  readonly getWorkspacePath: () => string;
  readonly getProfiles: () => readonly BackendProfile[];
  readonly getActive: () => AccountsManagedEntry | undefined;
  readonly getManagedBackend: (backendId: string) => AccountsManagedEntry | undefined;
  readonly getAllManagedForBackend: (backendId: string) => readonly AccountsManagedEntry[];
  readonly getAllLiveManagedBackends: () => readonly AccountsManagedEntry[];
  readonly isBackendRunningTurn: (entry: AccountsManagedEntry) => boolean;
  readonly unifiedTabs: UnifiedTabsModel;
  readonly getCachedExecutableCommand: (profileId: string) => string | undefined;
  readonly getManagedExecutable?: (backendId: string) => string | undefined;
  readonly isQuotaFetchEnabled: () => boolean;
  readonly writeSetting: (sub: string | undefined, key: string, value: unknown) => Promise<void>;
  readonly pushBackends: () => void;
  readonly scheduleHubPush: () => void;
  readonly syncManagedBackendsForChannelChange: (onlyBackendId?: string) => void;
  readonly dispatchWebviewMessage: (message: WebviewToHost, clientId?: string) => void;
  readonly getGovernance?: () => ProviderGovernanceHooks | undefined;
  readonly runAntigravityUsageCli?: QuotaServiceOptions['runCliUsage'];
}

export interface AccountsProvidersModule {
  readonly providerHasKey: Set<string>;
  readonly apiKeyCache: Map<string, string>;
  readonly providerPoolHasKey: Map<string, Set<string>>;
  readonly providerPoolKeyCache: Map<string, Map<string, string>>;
  readonly scopedProviderModels: ScopedProviderModelRegistry;
  readonly sessionChannels: SessionChannelStore;
  readonly accountInspections: Map<string, AccountInspectionResult & { readonly checkedAt: number }>;
  readonly refreshingAccountIds: Set<string>;
  readonly lastQuotaFailureLog: Map<string, string>;
  readonly accountAuthFlow: AccountAuthFlowManager;
  readonly providerProxy: ProviderProxy;
  readonly readProviders: () => readonly ProviderConfig[];
  readonly readRoutingGroups: () => readonly RoutingGroupConfig[];
  readonly saveRoutingGroups: (groups: readonly RoutingGroupConfig[]) => Promise<void>;
  readonly readSceneProfiles: () => SceneProfilesState;
  readonly saveSceneProfiles: (state: SceneProfilesState) => Promise<void>;
  readonly readAccounts: () => readonly AccountConfig[];
  readonly readBackendChannels: () => Readonly<Record<string, BackendChannelBinding>>;
  readonly readProtocolGatewayEnabled: () => boolean;
  readonly getAccountAutomation: () => AccountAutomationConfig;
  readonly persistAccountAutomation: (next: AccountAutomationConfig) => Promise<void>;
  readonly readSystemAccountLabels: () => Record<string, string>;
  readonly saveSystemAccountLabel: (sysId: string, rawLabel: string) => Promise<void>;
  readonly readHiddenSystemAccounts: () => ReadonlySet<string>;
  readonly setSystemAccountHidden: (sysId: string, hidden: boolean) => Promise<void>;
  readonly nextAutoAccountLabel: (backendId: string, existing: readonly AccountConfig[]) => string;
  readonly getLastActiveAntigravityAccountId: () => string | undefined;
  readonly setLastActiveAntigravityAccountId: (id: string | undefined) => void;
  readonly getLastActiveCodebuddyAccountId: () => string | undefined;
  readonly setLastActiveCodebuddyAccountId: (id: string | undefined) => void;
  readonly currentSlotOwner: (backendId: string) => string | undefined;
  readonly bumpAccountRevision: (backendId: string) => void;
  readonly channelFor: (backendId: string) => BackendChannelBinding;
  readonly isPerSessionProcessBackend: (backendId: string) => boolean;
  readonly activeSessionRefFor: (backendId: string) => { readonly sessionId?: string; readonly tabKey?: string };
  readonly resolveSessionEffectiveChannel: (
    backendId: string,
    ref?: { readonly sessionId?: string; readonly tabKey?: string },
  ) => BackendChannelBinding;
  readonly effectiveChannelFor: (backendId: string, explicitSessionId?: string) => BackendChannelBinding;
  readonly effectiveProviderFor: (backendId: string, explicitSessionId?: string) => ProviderConfig | undefined;
  readonly activeOfficialAccountIdForSession: (backendId: string, explicitSessionId?: string) => string | undefined;
  readonly channelSignatureFor: (backendId: string, channel: BackendChannelBinding) => string;
  readonly boundProviderSignatureFor: (
    backendId: string,
    ref?: { readonly sessionId?: string; readonly tabKey?: string },
  ) => string;
  readonly hasAnyProviderUsingBackend: () => boolean;
  readonly accountsState: () => AccountsState;
  readonly pushAccounts: () => void;
  readonly providersState: () => ProvidersState;
  readonly pushProviders: () => void;
  readonly refreshProviderSecretFlags: () => Promise<void>;
  readonly resolveAntigravityCliCommand: (profile: BackendProfile | undefined) => Promise<string | undefined>;
  readonly inspectOneAccount: (
    backendId: string,
    accountId: string,
    account: AccountConfig | undefined,
    includeQuota?: boolean,
  ) => Promise<void>;
  readonly refreshAccountInspections: (options?: {
    readonly backendId?: string;
    readonly includeQuota?: boolean;
  }) => Promise<void>;
  readonly syncAccountAutoRefreshTimer: () => void;
  readonly evaluateAutoSwitch: (onlyBackendId?: string) => Promise<void>;
  readonly clearAccountQuotaCache: () => void;
  readonly clearGatewayLogTimer: () => void;
  readonly startOnBoot: () => void;
  readonly dispose: () => Promise<void>;
}

export function createAccountsProvidersModule(deps: AccountsProvidersModuleDeps): AccountsProvidersModule {
  const { platform, storageRoot, post, log, processEnv } = deps;

  const providerHasKey = new Set<string>();
  const apiKeyCache = new Map<string, string>();
  const providerPoolHasKey = new Map<string, Set<string>>();
  const providerPoolKeyCache = new Map<string, Map<string, string>>();
  const scopedProviderModels = new ScopedProviderModelRegistry();
  const sessionChannels = new SessionChannelStore({
    load: () => platform.globalState.get<unknown>(SESSION_CHANNELS_STORAGE_KEY),
    save: (record) => void platform.globalState.update(SESSION_CHANNELS_STORAGE_KEY, record),
  });

  const readProviders = () => parseProvidersSetting(platform.settings.get<unknown>('providers', []));
  const readRoutingGroups = (): RoutingGroupConfig[] =>
    parseRoutingGroupsSetting(platform.globalState.get<unknown>(ROUTING_GROUPS_STORAGE_KEY));
  const saveRoutingGroups = async (groups: readonly RoutingGroupConfig[]): Promise<void> => {
    await platform.globalState.update(ROUTING_GROUPS_STORAGE_KEY, groups.length > 0 ? [...groups] : undefined);
  };
  const readSceneProfiles = (): SceneProfilesState =>
    parseSceneProfilesState(platform.globalState.get<unknown>(SCENE_PROFILES_STORAGE_KEY));
  const saveSceneProfiles = async (state: SceneProfilesState): Promise<void> => {
    await platform.globalState.update(SCENE_PROFILES_STORAGE_KEY, state);
  };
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

  const readHiddenSystemAccounts = (): ReadonlySet<string> => {
    const raw = platform.globalState.get<unknown>(HIDDEN_SYSTEM_ACCOUNTS_KEY);
    if (!Array.isArray(raw)) return new Set();
    return new Set(
      raw.filter((item): item is string => typeof item === 'string' && isSystemAccountId(item)),
    );
  };

  const setSystemAccountHidden = async (sysId: string, hidden: boolean): Promise<void> => {
    if (!isSystemAccountId(sysId)) return;
    const next = new Set(readHiddenSystemAccounts());
    if (hidden) next.add(sysId);
    else next.delete(sysId);
    await platform.globalState.update(
      HIDDEN_SYSTEM_ACCOUNTS_KEY,
      next.size > 0 ? Array.from(next) : undefined,
    );
  };

  const isAutoAccountLabel = (label: string, backendName: string): boolean => {
    const escaped = backendName.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    return new RegExp(`^${escaped}\\s+#\\d+$`, 'u').test(label.trim());
  };

  const nextAutoAccountLabel = (backendId: string, existing: readonly AccountConfig[]): string => {
    const name = deps.getProfiles().find((p) => p.id === backendId)?.name ?? backendId;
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
    const profile = deps.getProfiles().find((p) => p.id === backendId);
    return profile?.kind === 'claude' || profile?.kind === 'codebuddy' || profile?.kind === 'pi';
  };

  const activeSessionRefFor = (backendId: string): { readonly sessionId?: string; readonly tabKey?: string } => {
    const curTab = deps.unifiedTabs.current;
    if (curTab?.backendId === backendId) {
      return curTab.sessionId ? { sessionId: curTab.sessionId, tabKey: curTab.key } : { tabKey: curTab.key };
    }
    const lastTab = deps.unifiedTabs.findLastByBackend(backendId);
    if (lastTab) {
      return lastTab.sessionId ? { sessionId: lastTab.sessionId, tabKey: lastTab.key } : { tabKey: lastTab.key };
    }
    const sid = deps.getManagedBackend(backendId)?.lastObservedSessionId;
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
      ...(provider ? { proxyOrigin: providerProxy.origin ?? null } : {}),
    });
  };

  const boundProviderSignatureFor = (
    backendId: string,
    ref?: { readonly sessionId?: string; readonly tabKey?: string },
  ): string =>
    channelSignatureFor(backendId, ref ? resolveSessionEffectiveChannel(backendId, ref) : effectiveChannelFor(backendId));

  /** 判断当前是否仍有任意运行中请求、存活底层进程、按会话子进程或已打开标签依赖本机服务商代理。 */
  const hasAnyProviderUsingBackend = (): boolean => {
    if (providerProxy.hasActiveRequests()) return true;
    if (readRoutingGroups().length > 0) return true;
    for (const entry of deps.getAllLiveManagedBackends()) {
      const bid = entry.backend.profile.id;
      if (entry.pinnedChannel?.mode === 'provider') return true;
      if (effectiveProviderFor(bid)) return true;
      const liveSessions = entry.backend.controller.liveSessionIds?.() ?? [];
      for (const sid of liveSessions) {
        if (resolveSessionEffectiveChannel(bid, { sessionId: sid }).mode === 'provider') {
          return true;
        }
      }
    }
    for (const tab of deps.unifiedTabs.items) {
      const ch = resolveSessionEffectiveChannel(
        tab.backendId,
        tab.sessionId ? { sessionId: tab.sessionId } : { tabKey: tab.key },
      );
      if (ch.mode === 'provider') return true;
    }
    return false;
  };

  let accountAuthFlow!: AccountAuthFlowManager;

  const accountsState = (): AccountsState => {
    const profileList = deps.getProfiles();
    const configured = readAccounts();
    const systemLabels = readSystemAccountLabels();
    const hiddenSystemAccounts = readHiddenSystemAccounts();
    const providers = readProviders();
    const rawChannels = readBackendChannels();
    const loginProg = accountAuthFlow.progress;

    const quotaEnabled = deps.isQuotaFetchEnabled();
    const channels: Record<string, BackendChannelBinding> = {};
    const items: AccountView[] = [];

    for (const profile of profileList) {
      const backendCustomAccounts = configured.filter((a) => a.backendId === profile.id);
      const sysId = systemAccountId(profile.id);
      const isSysHidden = hiddenSystemAccounts.has(sysId);
      let resolvedChannel = resolveBackendChannel(profile.id, rawChannels, providers, configured);
      if (
        isSysHidden &&
        resolvedChannel.mode === 'official' &&
        (!resolvedChannel.accountId || resolvedChannel.accountId === sysId) &&
        backendCustomAccounts.length > 0
      ) {
        const fallbackAcc = backendCustomAccounts.find((a) => !a.disabled) ?? backendCustomAccounts[0]!;
        resolvedChannel = { mode: 'official', accountId: fallbackAcc.id };
      }
      channels[profile.id] = resolvedChannel;

      if (!isSysHidden) {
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
      }

      for (const acc of backendCustomAccounts) {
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
      profiles: readSceneProfiles(),
      ...(loginProg ? { loginProgress: loginProg } : {}),
      ...(accountsChecking ? { checking: true } : {}),
      ...(refreshingAccountIds.size > 0 ? { refreshingIds: [...refreshingAccountIds] } : {}),
    };
  };

  const pushAccounts = (): void => {
    const payload = accountsState();
    const active = deps.getActive();
    if (active?.backend.controller.accountsChanged) {
      active.backend.controller.accountsChanged();
    } else {
      post({ type: 'accounts', payload });
    }
    for (const entry of deps.getAllLiveManagedBackends()) {
      if (entry !== active) {
        entry.backend.controller.accountsChanged?.();
      }
    }
    deps.pushBackends();
  };

  const resolveAntigravityCliCommand = async (profile: BackendProfile | undefined): Promise<string | undefined> => {
    if (!profile || profile.kind !== 'acp') return undefined;
    const cached = deps.getCachedExecutableCommand(profile.id);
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
    const effectiveIncludeQuota = includeQuota && deps.isQuotaFetchEnabled();
    const activeAccountId = activeOfficialAccountId(backendId, readBackendChannels(), readProviders(), readAccounts());
    const isActiveSlot = activeAccountId === accountId;
    const lowerBackend = backendId.toLowerCase();
    let cliCommand: string | undefined;
    if (lowerBackend === 'antigravity' && effectiveIncludeQuota) {
      const profile = deps.getProfiles().find((p) => p.id === backendId);
      cliCommand = await resolveAntigravityCliCommand(profile);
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
      ...(deps.runAntigravityUsageCli ? { runAntigravityUsageCli: deps.runAntigravityUsageCli } : {}),
    });
    const prev = accountInspections.get(accountId);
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
    const mergedIdentity =
      res.identity ?? (!effectiveIncludeQuota && res.status === 'authenticated' ? prev?.identity : undefined);
    accountInspections.set(accountId, {
      ...res,
      ...(mergedIdentity ? { identity: mergedIdentity } : {}),
      ...(!effectiveIncludeQuota && deps.isQuotaFetchEnabled() && prev?.quota && res.status === 'authenticated'
        ? { quota: prev.quota }
        : {}),
      checkedAt: Date.now(),
    });
    if (account && mergedIdentity && !mergedIdentity.includes('…')) {
      const profileName = deps.getProfiles().find((p) => p.id === backendId)?.name ?? backendId;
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
          await deps.writeSetting(undefined, 'accounts', renamed);
        }
      }
    }
  };

  const evaluateAutoSwitch = async (onlyBackendId?: string): Promise<void> => {
    if (!accountAutomation.autoSwitchEnabled) return;
    const state = accountsState();
    const targetBackends = onlyBackendId
      ? deps.getProfiles().filter((p) => p.id === onlyBackendId)
      : deps.getProfiles();

    for (const profile of targetBackends) {
      const channel = state.channels[profile.id];
      if (!channel || channel.mode !== 'official') continue;
      const managedList = deps.getAllManagedForBackend(profile.id);
      const isSessionRunning = managedList.some((m) => deps.isBackendRunningTurn(m));
      if (isSessionRunning) continue;

      const hasWarmCache = managedList.some((m) => {
        const snap = m.backend.controller.peekSnapshot?.();
        const detail = snap?.session.contextDetail;
        if (!detail) return false;
        return (
          (detail.lastRequest?.cacheRead ?? 0) > 0 ||
          (detail.lastRequest?.cacheWrite ?? 0) > 0 ||
          (detail.session?.cacheRead ?? 0) > 0 ||
          (detail.session?.cacheWrite ?? 0) > 0
        );
      });

      const activeId = channel.accountId ?? systemAccountId(profile.id);
      const backendAccounts = state.items.filter((a) => a.backendId === profile.id);
      const decision = pickBestAutoSwitchTarget(backendAccounts, activeId, accountAutomation, {
        isSessionRunning,
        hasWarmCache,
      });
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
      deps.dispatchWebviewMessage(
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

  const refreshAccountInspections = async (options?: {
    readonly backendId?: string;
    readonly includeQuota?: boolean;
  }): Promise<void> => {
    accountsChecking = true;
    pushAccounts();
    try {
      const configured = readAccounts();
      const hiddenSystemAccounts = readHiddenSystemAccounts();
      const targets = options?.backendId
        ? deps.getProfiles().filter((p) => p.id === options.backendId)
        : deps.getProfiles();
      const jobs: Promise<void>[] = [];
      for (const p of targets) {
        const sysId = systemAccountId(p.id);
        if (!hiddenSystemAccounts.has(sysId)) {
          jobs.push(inspectOneAccount(p.id, sysId, undefined, options?.includeQuota === true));
        }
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
      await evaluateAutoSwitch(options.backendId);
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
          void refreshAccountInspections({ includeQuota: deps.isQuotaFetchEnabled() });
        }
      }, mins * 60_000);
      accountAutoRefreshTimer.unref?.();
    }
  };
  syncAccountAutoRefreshTimer();

  accountAuthFlow = new AccountAuthFlowManager({
    storageRoot: platform.storageRoot,
    workspacePath: deps.getWorkspacePath,
    processEnv: () => processEnv(),
    settingsGet: (k, def) => platform.settings.get(k, def),
    ...(deps.getManagedExecutable ? { getManagedExecutable: deps.getManagedExecutable } : {}),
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
      const activeId =
        currentBinding.mode === 'official' ? (currentBinding.accountId ?? systemAccountId(backendId)) : undefined;
      if (lowerBackend === 'antigravity') {
        lastActiveAntigravityAccountId = accountId;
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
      clearQuotaCacheFor(quotaProviderFor(deps.getProfiles().find((p) => p.id === backendId)));
      const acc = readAccounts().find((a) => a.id === accountId);
      await inspectOneAccount(backendId, accountId, acc, true);
      bumpAccountRevision(backendId);
      if (activeId === accountId) {
        deps.syncManagedBackendsForChannelChange(backendId);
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
    getApiKeysForProvider: async (id) => {
      const provider = readProviders().find((p) => p.id === id);
      if (!provider?.keyPool?.length) return [];
      const cacheMap = providerPoolKeyCache.get(id) ?? new Map<string, string>();
      const hasSet = providerPoolHasKey.get(id) ?? new Set<string>();
      const out: { readonly id: string; readonly apiKey: string; readonly disabled?: boolean }[] = [];
      for (const slot of provider.keyPool) {
        let key = cacheMap.get(slot.id);
        if (key === undefined) {
          const stored = (await platform.secrets.get(providerPoolSecretKey(id, slot.id)))?.trim();
          if (stored) {
            key = stored;
            cacheMap.set(slot.id, stored);
            hasSet.add(slot.id);
            providerPoolKeyCache.set(id, cacheMap);
            providerPoolHasKey.set(id, hasSet);
          }
        }
        if (key) {
          out.push({
            id: slot.id,
            apiKey: key,
            ...(slot.disabled ? { disabled: true } : {}),
          });
        }
      }
      return out;
    },
    getRoutingGroup: (id) => readRoutingGroups().find((g) => g.id === id),
    getRoutingGroups: () => readRoutingGroups(),
    getSelectedModel: (id, scope) => scopedProviderModels.resolve(id, scope),
    isProtocolGatewayEnabled: readProtocolGatewayEnabled,
    isStreamContinuationEnabled: () => deps.getGovernance?.()?.isStreamContinuationEnabled() ?? false,
    getPrivacyMasker: () => deps.getGovernance?.()?.getPrivacyMasker(),
    onPrivacyAudit: (entry) => deps.getGovernance?.()?.recordPrivacyAudit?.(entry),
    onRoutingChange: () => scheduleGatewayLogPush(),
    getProjectPath: () => deps.getWorkspacePath(),
    onUsageRecorded: (entry) => deps.getGovernance?.()?.recordUsage(entry),
    onCooldownChange: () => pushProviders(),
    getHttpProxy: () => platform.settings.getHttpProxy(),
    log,
    onLogChange: () => scheduleGatewayLogPush(),
  });

  const providersState = (): ProvidersState => {
    const governance = deps.getGovernance?.();
    const usageSummary = governance?.getUsageSummary();
    const privacyAudit = governance?.getPrivacyAudit?.();
    const providersList = readProviders();
    const keyPoolViewsByProvider = new Map<string, readonly ProviderApiKeySlotView[]>();
    for (const p of providersList) {
      if (p.keyPool?.length) {
        const secretIds = providerPoolHasKey.get(p.id) ?? new Set<string>();
        keyPoolViewsByProvider.set(p.id, providerProxy.buildKeyPoolViews(p, secretIds));
      }
    }
    return buildProvidersState(providersList, providerHasKey, {
      protocolGatewayEnabled: readProtocolGatewayEnabled(),
      ...(providerProxy.origin ? { protocolGatewayOrigin: providerProxy.origin } : {}),
      gatewayLogs: providerProxy.getLogs(),
      cooldowns: providerProxy.getCooldowns(),
      keyPoolViewsByProvider,
      routingGroups: providerProxy.getRoutingGroupViews(),
      recentRoutingDecisions: providerProxy.getRecentRoutingDecisions(),
      ...(governance
        ? {
            streamContinuationEnabled: governance.isStreamContinuationEnabled(),
            privacyMasking: governance.getPrivacyMaskingConfig(),
            ...(privacyAudit ? { privacyAudit } : {}),
            ...(usageSummary ? { usageSummary } : {}),
            configSync: governance.getConfigSyncConfig(),
            relocationHistory: governance.getRelocationHistory(),
          }
        : {}),
    });
  };

  const pushProviders = (): void => {
    const active = deps.getActive();
    if (active?.backend.controller.providersChanged) {
      active.backend.controller.providersChanged();
    } else {
      post({ type: 'providers', payload: providersState() });
    }
    for (const entry of deps.getAllLiveManagedBackends()) {
      if (entry !== active) {
        entry.backend.controller.providersChanged?.();
      }
    }
    deps.scheduleHubPush();
  };

  scheduleGatewayLogPush = (): void => {
    if (gatewayLogTimer) return;
    gatewayLogTimer = setTimeout(() => {
      gatewayLogTimer = undefined;
      pushProviders();
    }, 30);
    gatewayLogTimer.unref?.();
  };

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
        if (p.keyPool?.length) {
          const poolHas = new Set<string>();
          const poolCache = new Map<string, string>();
          await Promise.all(
            p.keyPool.map(async (slot) => {
              const sk = (await platform.secrets.get(providerPoolSecretKey(p.id, slot.id)))?.trim();
              if (sk) {
                poolHas.add(slot.id);
                poolCache.set(slot.id, sk);
              }
            }),
          );
          if (poolHas.size > 0) {
            providerPoolHasKey.set(p.id, poolHas);
            providerPoolKeyCache.set(p.id, poolCache);
          } else {
            providerPoolHasKey.delete(p.id);
            providerPoolKeyCache.delete(p.id);
          }
        } else {
          providerPoolHasKey.delete(p.id);
          providerPoolKeyCache.delete(p.id);
        }
      }),
    );
  };

  const unsubSecrets = platform.secrets.onDidChange((changedKey) => {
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
          continue;
        }
        for (const slot of p.keyPool ?? []) {
          if (changedKey === providerPoolSecretKey(p.id, slot.id)) {
            const val = (await platform.secrets.get(changedKey))?.trim();
            const poolHas = providerPoolHasKey.get(p.id) ?? new Set<string>();
            const poolCache = providerPoolKeyCache.get(p.id) ?? new Map<string, string>();
            if (val) {
              poolHas.add(slot.id);
              poolCache.set(slot.id, val);
              providerPoolHasKey.set(p.id, poolHas);
              providerPoolKeyCache.set(p.id, poolCache);
            } else {
              poolHas.delete(slot.id);
              poolCache.delete(slot.id);
              if (poolHas.size === 0) providerPoolHasKey.delete(p.id);
              if (poolCache.size === 0) providerPoolKeyCache.delete(p.id);
            }
            pushProviders();
            break;
          }
        }
      }
    })();
  });

  const clearAccountQuotaCache = (): void => {
    for (const [accId, insp] of accountInspections.entries()) {
      if (insp.quota) {
        const { quota: _dropped, ...rest } = insp;
        accountInspections.set(accId, rest);
      }
    }
  };

  const clearGatewayLogTimer = (): void => {
    if (gatewayLogTimer) {
      clearTimeout(gatewayLogTimer);
      gatewayLogTimer = undefined;
    }
  };

  const startOnBoot = (): void => {
    if (readProtocolGatewayEnabled() || readRoutingGroups().length > 0) {
      void providerProxy
        .ensureStarted()
        .then(() => pushProviders())
        .catch((err: unknown) => log(`启动本地协议转换网关失败：${String(err)}`));
    }
    void refreshProviderSecretFlags().then(() => pushProviders());
  };

  return {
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
    getAccountAutomation: () => accountAutomation,
    persistAccountAutomation,
    readSystemAccountLabels,
    saveSystemAccountLabel,
    readHiddenSystemAccounts,
    setSystemAccountHidden,
    nextAutoAccountLabel,
    getLastActiveAntigravityAccountId: () => lastActiveAntigravityAccountId,
    setLastActiveAntigravityAccountId: (id) => {
      lastActiveAntigravityAccountId = id;
    },
    getLastActiveCodebuddyAccountId: () => lastActiveCodebuddyAccountId,
    setLastActiveCodebuddyAccountId: (id) => {
      lastActiveCodebuddyAccountId = id;
    },
    currentSlotOwner,
    bumpAccountRevision,
    channelFor,
    isPerSessionProcessBackend,
    activeSessionRefFor,
    resolveSessionEffectiveChannel,
    effectiveChannelFor,
    effectiveProviderFor,
    activeOfficialAccountIdForSession,
    channelSignatureFor,
    boundProviderSignatureFor,
    hasAnyProviderUsingBackend,
    accountsState,
    pushAccounts,
    providersState,
    pushProviders,
    refreshProviderSecretFlags,
    resolveAntigravityCliCommand,
    inspectOneAccount,
    refreshAccountInspections,
    syncAccountAutoRefreshTimer,
    evaluateAutoSwitch,
    clearAccountQuotaCache,
    clearGatewayLogTimer,
    startOnBoot,
    dispose: async () => {
      unsubSecrets();
      clearGatewayLogTimer();
      if (accountAutoRefreshTimer) {
        clearInterval(accountAutoRefreshTimer);
        accountAutoRefreshTimer = undefined;
      }
      accountAuthFlow.dispose();
      await providerProxy.dispose();
    },
  };
}
