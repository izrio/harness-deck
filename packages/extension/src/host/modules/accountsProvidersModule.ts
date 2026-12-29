import {
  backendCapabilities,
  type AccountAutomationConfig,
  type AccountCheckinStatus,
  type AccountConfig,
  type AccountLoginProgress,
  type AccountsState,
  type AccountView,
  type BackendChannelBinding,
  type ConfigSyncConfig,
  type PrivacyAuditEntry,
  type PrivacyMaskingConfig,
  type ProviderApiKeySlotView,
  type ProviderConfig,
  type ProvidersState,
  type RoutingGroupConfig,
  type SceneProfilesState,
  type SessionRelocationRecord,
  type UsageSummaryView,
  type HostToWebview,
  type WebviewToHost,
} from '@harness-deck/shared';
import {
  ACCOUNT_AUTOMATION_STORAGE_KEY,
  parseAccountAutomationConfig,
  pickBestAutoSwitchTarget,
} from '../../accounts/AccountAutomation.ts';
import { AccountAuthFlowManager } from '../../accounts/AccountAuthFlow.ts';
import { inspectOfficialAccount, type AccountInspectionResult } from '../../accounts/AccountInspector.ts';
import { clearCodebuddyDiskAuth, switchCodebuddyCredentialSlot } from '../../accounts/AccountIsolation.ts';
import {
  CODEBUDDY_CHECKIN_STORAGE_KEY,
  beijingDayString,
  parseAccountCheckinRecords,
  performCodebuddyCheckin,
  shouldAutoCheckinAccount,
} from '../../accounts/CodebuddyCheckin.ts';
import {
  ACCOUNT_API_KEY_SECRET_PREFIX,
  ACCOUNT_COOKIE_SECRET_PREFIX,
  ACCOUNT_SLOT_SECRET_PREFIX,
  accountApiKeySecretKey,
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
import { describeFetchError, type FetchLike } from '../../providers/proxyFetch.ts';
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
  readonly switchOfficialAccount?: (backendId: string, accountId: string) => Promise<boolean>;
  readonly getGovernance?: () => ProviderGovernanceHooks | undefined;
  readonly runAntigravityUsageCli?: QuotaServiceOptions['runCliUsage'];
  readonly checkinFetchImpl?: FetchLike;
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
  readonly bumpAccountRevision: (backendId: string, accountId?: string) => void;
  readonly getAccountRevision: (backendId: string, accountId?: string) => number;
  readonly isAccountActiveOrKnown: (backendId: string, accountId: string) => boolean;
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
  readonly syncCodebuddyCheckinTimer: () => void;
  readonly runAccountCheckin: (options?: {
    readonly id?: string;
    readonly backendId?: string;
    readonly manual?: boolean;
  }) => Promise<void>;
  readonly clearAccountCheckinRecord: (accountId: string) => Promise<void>;
  readonly evaluateAutoSwitch: (onlyBackendId?: string) => Promise<void>;
  readonly clearAccountQuotaCache: () => void;
  readonly clearGatewayLogTimer: () => void;
  readonly reloadSyncedState: () => void;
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
  const inspectingAccountIds = new Set<string>();
  const refreshingAccountIds = new Set<string>();
  const checkinInFlightIds = new Set<string>();
  const autoSwitchInFlight = new Set<string>();
  const lastAutoSwitchAt = new Map<string, number>();
  const AUTO_SWITCH_COOLDOWN_MS = 30_000;
  const AUTO_CHECKIN_TICK_MS = 15 * 60_000;
  const AUTO_CHECKIN_BOOT_DELAY_MS = 5_000;
  let activeRefreshCount = 0;
  let accountAutoRefreshTimer: ReturnType<typeof setInterval> | undefined;
  let codebuddyCheckinTimer: ReturnType<typeof setInterval> | undefined;
  let codebuddyBootCheckinTimer: ReturnType<typeof setTimeout> | undefined;
  let checkinRecords: Record<string, AccountCheckinStatus> = parseAccountCheckinRecords(
    platform.globalState.get<unknown>(CODEBUDDY_CHECKIN_STORAGE_KEY),
  );
  const persistCheckinRecords = async (): Promise<void> => {
    const keys = Object.keys(checkinRecords);
    await platform.globalState.update(CODEBUDDY_CHECKIN_STORAGE_KEY, keys.length > 0 ? { ...checkinRecords } : undefined);
  };
  const clearAccountCheckinRecord = async (accountId: string): Promise<void> => {
    if (!(accountId in checkinRecords)) return;
    const next = { ...checkinRecords };
    delete next[accountId];
    checkinRecords = next;
    await persistCheckinRecords();
  };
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

  const bumpAccountRevision = (backendId: string, accountId?: string): void => {
    const key = accountId?.trim() ? `${backendId}:${accountId.trim()}` : `${backendId}:*`;
    accountRevision.set(key, (accountRevision.get(key) ?? 0) + 1);
  };

  const getAccountRevision = (backendId: string, accountId?: string): number => {
    const wild = accountRevision.get(`${backendId}:*`) ?? 0;
    if (!accountId?.trim()) return wild;
    return wild + (accountRevision.get(`${backendId}:${accountId.trim()}`) ?? 0);
  };

  const isAccountActiveOrKnown = (backendId: string, accountId: string): boolean => {
    const cleanAccountId = accountId.trim();
    if (!cleanAccountId) return false;
    if (isSystemAccountId(cleanAccountId)) {
      return cleanAccountId.slice('system:'.length).trim() === backendId;
    }
    const accounts = readAccounts();
    if (accounts.some((a) => a.id === cleanAccountId && a.backendId === backendId)) {
      return true;
    }
    const activeId = activeOfficialAccountId(backendId, readBackendChannels(), readProviders(), accounts);
    return activeId === cleanAccountId;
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
    const effectiveAccId =
      channel.mode === 'official' ? (channel.accountId ?? systemAccountId(backendId)) : undefined;
    return JSON.stringify({
      channel,
      provider: provider ?? null,
      account: activeAcc ?? null,
      rev: getAccountRevision(backendId, effectiveAccId),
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
    const todayBeijing = beijingDayString();
    const channels: Record<string, BackendChannelBinding> = {};
    const items: AccountView[] = [];

    for (const profile of profileList) {
      const supportsCheckin = backendCapabilities(profile).account?.supportsCheckin === true;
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
        const sysCheckin = supportsCheckin ? checkinRecords[sysId] : undefined;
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
          ...(sysCheckin && sysCheckin.day === todayBeijing ? { checkin: sysCheckin } : {}),
          ...(sysInsp?.checkedAt !== undefined ? { checkedAt: sysInsp.checkedAt } : {}),
          ...(sysInsp?.error ? { error: sysInsp.error } : {}),
        });
      }

      for (const acc of backendCustomAccounts) {
        const insp = accountInspections.get(acc.id);
        const accCheckin = supportsCheckin ? checkinRecords[acc.id] : undefined;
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
          ...(accCheckin && accCheckin.day === todayBeijing ? { checkin: accCheckin } : {}),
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
      ...(activeRefreshCount > 0 ? { checking: true } : {}),
      ...(refreshingAccountIds.size > 0 ? { refreshingIds: [...refreshingAccountIds] } : {}),
      ...(checkinInFlightIds.size > 0 ? { checkinInFlightIds: [...checkinInFlightIds] } : {}),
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
    const lowerBackend = backendId.toLowerCase();
    // CodeBuddy 登录进行中独占磁盘 OAuth 槽位，期间禁止其他账号探测读取/覆写磁盘凭据以免串号
    const codebuddyDiskLockedByLogin =
      lowerBackend === 'codebuddy' && Boolean(accountAuthFlow.activeCodebuddyLoginAccountId);
    const isActiveSlot = codebuddyDiskLockedByLogin ? false : activeAccountId === accountId;
    let cliCommand: string | undefined;
    if (lowerBackend === 'antigravity' && effectiveIncludeQuota) {
      const profile = deps.getProfiles().find((p) => p.id === backendId);
      cliCommand = await resolveAntigravityCliCommand(profile);
    }
    let res: AccountInspectionResult;
    inspectingAccountIds.add(accountId);
    try {
      res = await inspectOfficialAccount({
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
    } finally {
      inspectingAccountIds.delete(accountId);
    }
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
      // 活跃会话本身处于 provider 模式时跳过官方账号自动切号
      const activeEffective = resolveSessionEffectiveChannel(profile.id, activeSessionRefFor(profile.id));
      if (activeEffective.mode !== 'official') continue;
      if (autoSwitchInFlight.has(profile.id)) continue;
      const lastAt = lastAutoSwitchAt.get(profile.id) ?? 0;
      if (Date.now() - lastAt < AUTO_SWITCH_COOLDOWN_MS) continue;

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

      autoSwitchInFlight.add(profile.id);
      try {
        let switched = false;
        if (deps.switchOfficialAccount) {
          switched = await deps.switchOfficialAccount(profile.id, decision.target.id);
        } else {
          deps.dispatchWebviewMessage(
            {
              type: 'setBackendChannel',
              payload: { backendId: profile.id, mode: 'official', accountId: decision.target.id },
            },
            'ide',
          );
          await new Promise((resolve) => setTimeout(resolve, 0));
          const updated = readBackendChannels()[profile.id];
          switched = updated?.mode === 'official' && updated.accountId === decision.target.id;
        }
        if (!switched) continue;
        lastAutoSwitchAt.set(profile.id, Date.now());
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
        post({
          type: 'toast',
          payload: { level: 'info', text: t('account.autoSwitched', profile.name, decision.target.label) },
        });
      } catch (error) {
        log(`自动切号失败（backend=${profile.id}）：${describeFetchError(error)}`);
      } finally {
        autoSwitchInFlight.delete(profile.id);
      }
    }
  };

  const refreshAccountInspections = async (options?: {
    readonly backendId?: string;
    readonly includeQuota?: boolean;
  }): Promise<void> => {
    activeRefreshCount += 1;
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
      activeRefreshCount = Math.max(0, activeRefreshCount - 1);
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
        if (activeRefreshCount === 0) {
          void refreshAccountInspections({ includeQuota: deps.isQuotaFetchEnabled() });
        }
      }, mins * 60_000);
      accountAutoRefreshTimer.unref?.();
    }
  };
  syncAccountAutoRefreshTimer();

  const formatSingleCheckinToast = (
    label: string,
    status: AccountCheckinStatus,
  ): { readonly level: 'info' | 'error'; readonly text: string } => {
    switch (status.outcome) {
      case 'claimed': {
        const parts: string[] = [];
        if (status.credit !== undefined) parts.push(t('account.checkinCreditReward', status.credit));
        if (status.streak !== undefined) parts.push(t('account.checkinStreak', status.streak));
        return {
          level: 'info',
          text:
            parts.length > 0
              ? t('account.checkinClaimed', label, parts.join(' · '))
              : t('account.checkinClaimedSimple', label),
        };
      }
      case 'done':
        return {
          level: 'info',
          text:
            status.credit !== undefined
              ? t('account.checkinAlreadyDoneCredits', label, status.credit)
              : t('account.checkinAlreadyDone', label),
        };
      case 'inactive':
        return { level: 'info', text: t('account.checkinInactive', label) };
      case 'ineligible':
        return {
          level: 'info',
          text: t('account.checkinIneligible', label, status.message ?? ''),
        };
      case 'failed':
        return {
          level: 'error',
          text: t('account.checkinFailed', label, status.message ?? 'unknown error'),
        };
    }
  };

  const runAccountCheckin = async (options?: {
    readonly id?: string;
    readonly backendId?: string;
    readonly manual?: boolean;
  }): Promise<void> => {
    const manual = options?.manual === true;
    const configured = readAccounts();
    const systemLabels = readSystemAccountLabels();
    const hiddenSystemAccounts = readHiddenSystemAccounts();
    const profiles = deps.getProfiles();
    const checkinProfiles = profiles.filter((p) => {
      if (options?.backendId && p.id !== options.backendId) return false;
      return backendCapabilities(p).account?.supportsCheckin === true;
    });

    interface CheckinTarget {
      readonly id: string;
      readonly backendId: string;
      readonly label: string;
      readonly account?: AccountConfig;
    }

    const targets: CheckinTarget[] = [];
    if (options?.id) {
      const id = options.id;
      const foundAcc = isSystemAccountId(id) ? undefined : configured.find((a) => a.id === id);
      const targetBackendId =
        foundAcc?.backendId ??
        (isSystemAccountId(id) ? id.slice('system:'.length) : options.backendId?.trim() ?? '');
      const profile = profiles.find((p) => p.id === targetBackendId);
      if (!profile || backendCapabilities(profile).account?.supportsCheckin !== true) {
        if (manual) {
          post({ type: 'toast', payload: { level: 'info', text: t('account.checkinUnsupported') } });
        }
        return;
      }
      if (!isSystemAccountId(id) && !foundAcc) {
        if (manual) {
          post({ type: 'toast', payload: { level: 'error', text: t('account.notFound') } });
        }
        return;
      }
      if (foundAcc?.disabled) {
        if (manual) {
          post({ type: 'toast', payload: { level: 'error', text: t('account.notFound') } });
        }
        return;
      }
      const insp = accountInspections.get(id);
      const label = foundAcc
        ? foundAcc.label
        : systemLabels[id] ||
          (insp?.identity && !insp.identity.includes('…') ? insp.identity : undefined) ||
          t('account.systemDefault');
      targets.push({ id, backendId: profile.id, label, ...(foundAcc ? { account: foundAcc } : {}) });
    } else {
      const nowMs = Date.now();
      for (const profile of checkinProfiles) {
        const sysId = systemAccountId(profile.id);
        if (!hiddenSystemAccounts.has(sysId)) {
          const sysInsp = accountInspections.get(sysId);
          // 自动签到时仅对已知不是未登录状态的系统默认账号尝试，或尚未检查过时由 performCodebuddyCheckin 检查磁盘凭据
          const skipUnauthenticatedAuto = !manual && sysInsp?.status === 'unauthenticated';
          if (!skipUnauthenticatedAuto && (manual || shouldAutoCheckinAccount(checkinRecords[sysId], nowMs))) {
            const label =
              systemLabels[sysId] ||
              (sysInsp?.identity && !sysInsp.identity.includes('…') ? sysInsp.identity : undefined) ||
              t('account.systemDefault');
            targets.push({ id: sysId, backendId: profile.id, label });
          }
        }
        for (const acc of configured.filter((a) => a.backendId === profile.id && !a.disabled)) {
          const insp = accountInspections.get(acc.id);
          const skipUnauthenticatedAuto = !manual && insp?.status === 'unauthenticated';
          if (!skipUnauthenticatedAuto && (manual || shouldAutoCheckinAccount(checkinRecords[acc.id], nowMs))) {
            targets.push({ id: acc.id, backendId: profile.id, label: acc.label, account: acc });
          }
        }
      }
    }

    const runnable = targets.filter((item) => !checkinInFlightIds.has(item.id));
    if (runnable.length === 0) {
      if (manual && targets.length === 0) {
        post({ type: 'toast', payload: { level: 'info', text: t('account.checkinNoTargets') } });
      }
      return;
    }

    for (const item of runnable) checkinInFlightIds.add(item.id);
    pushAccounts();

    const outcomes: { readonly target: CheckinTarget; readonly status: AccountCheckinStatus }[] = [];
    for (const target of runnable) {
      try {
        const result = await performCodebuddyCheckin({
          accountId: target.id,
          ...(target.account ? { account: target.account } : {}),
          isActiveSlot: currentSlotOwner(target.backendId) === target.id,
          env: processEnv(),
          secrets: platform.secrets,
          getHttpProxy: () => platform.settings.getHttpProxy(),
          ...(deps.checkinFetchImpl ? { fetchImpl: deps.checkinFetchImpl } : {}),
        });
        checkinRecords = { ...checkinRecords, [target.id]: result.status };
        await persistCheckinRecords();
        outcomes.push({ target, status: result.status });
        log(
          `[checkin] ${target.backendId}/${target.label}: ${result.status.outcome}` +
            (result.status.credit !== undefined ? ` (+${result.status.credit})` : '') +
            (result.status.message ? ` — ${result.status.message}` : ''),
        );
        if (result.status.outcome === 'claimed') {
          clearQuotaCacheFor('codebuddy');
          await inspectOneAccount(
            target.backendId,
            target.id,
            target.account,
            deps.isQuotaFetchEnabled(),
          );
        }
      } catch (err) {
        log(`[checkin] ${target.backendId}/${target.label} unexpected error: ${describeFetchError(err)}`);
      } finally {
        checkinInFlightIds.delete(target.id);
        pushAccounts();
      }
    }

    if (!manual || outcomes.length === 0) return;

    if (options?.id && outcomes.length === 1) {
      const only = outcomes[0]!;
      post({ type: 'toast', payload: formatSingleCheckinToast(only.target.label, only.status) });
      return;
    }

    let claimed = 0;
    let done = 0;
    let failed = 0;
    let skipped = 0;
    for (const { status } of outcomes) {
      if (status.outcome === 'claimed') claimed += 1;
      else if (status.outcome === 'done') done += 1;
      else if (status.outcome === 'failed') failed += 1;
      else skipped += 1;
    }
    const summaryParts: string[] = [];
    if (claimed > 0) summaryParts.push(t('account.checkinBatchClaimed', claimed));
    if (done > 0) summaryParts.push(t('account.checkinBatchDone', done));
    if (failed > 0) summaryParts.push(t('account.checkinBatchFailed', failed));
    if (skipped > 0) summaryParts.push(t('account.checkinBatchSkipped', skipped));
    post({
      type: 'toast',
      payload: {
        level: claimed === 0 && done === 0 && failed > 0 ? 'error' : 'info',
        text: t('account.checkinBatchSummary', summaryParts.join(' · ')),
      },
    });
  };

  const syncCodebuddyCheckinTimer = (): void => {
    if (codebuddyCheckinTimer) {
      clearInterval(codebuddyCheckinTimer);
      codebuddyCheckinTimer = undefined;
    }
    if (accountAutomation.codebuddyAutoCheckin === true) {
      codebuddyCheckinTimer = setInterval(() => {
        if (accountAutomation.codebuddyAutoCheckin === true && checkinInFlightIds.size === 0) {
          void runAccountCheckin({ manual: false });
        }
      }, AUTO_CHECKIN_TICK_MS);
      codebuddyCheckinTimer.unref?.();
    }
  };
  syncCodebuddyCheckinTimer();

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
      try {
        const lowerBackend = backendId.toLowerCase();
        const currentBinding = channelFor(backendId);
        const activeId =
          currentBinding.mode === 'official' ? (currentBinding.accountId ?? systemAccountId(backendId)) : undefined;
        const activeEffective = resolveSessionEffectiveChannel(backendId, activeSessionRefFor(backendId));
        const activeEffectiveId =
          activeEffective.mode === 'official' ? (activeEffective.accountId ?? systemAccountId(backendId)) : undefined;
        const tabUsesAccount = deps.unifiedTabs.items.some((tab) => {
          if (tab.backendId !== backendId) return false;
          const ch = resolveSessionEffectiveChannel(
            backendId,
            tab.sessionId ? { sessionId: tab.sessionId } : { tabKey: tab.key },
          );
          return ch.mode === 'official' && (ch.accountId ?? systemAccountId(backendId)) === accountId;
        });

        if (lowerBackend === 'antigravity') {
          // Antigravity 使用 L1 目录隔离，仅在目标账号即为当前激活官方账号时同步 lastActive，避免后台重登抢占槽位归属
          if (activeId === accountId || activeEffectiveId === accountId) {
            lastActiveAntigravityAccountId = accountId;
          }
        } else if (lowerBackend === 'codebuddy') {
          const validAccountIds = new Set(readAccounts().map((a) => a.id));
          const completedHasApiKey =
            !isSystemAccountId(accountId) &&
            Boolean((await platform.secrets.get(accountApiKeySecretKey(accountId)))?.trim());
          if (!completedHasApiKey) {
            lastActiveCodebuddyAccountId = accountId;
          }
          if (activeId && activeId !== accountId) {
            const restored = await switchCodebuddyCredentialSlot({
              targetAccountId: activeId,
              previousAccountId: accountId,
              validAccountIds,
              secrets: platform.secrets,
              env: processEnv(),
            });
            if (restored.usedApiKey) {
              // 当前活跃账号走独立 API Key，不占用磁盘槽位：备份刚登录的非目标账号并尝试恢复 system:codebuddy，避免串槽
              const sysId = systemAccountId(backendId);
              if (accountId !== sysId) {
                const sysRestored = await switchCodebuddyCredentialSlot({
                  targetAccountId: sysId,
                  previousAccountId: accountId,
                  validAccountIds,
                  secrets: platform.secrets,
                  env: processEnv(),
                });
                if (sysRestored.activated) {
                  lastActiveCodebuddyAccountId = sysId;
                } else {
                  await clearCodebuddyDiskAuth(processEnv());
                  lastActiveCodebuddyAccountId = undefined;
                }
              }
            } else if (restored.activated) {
              lastActiveCodebuddyAccountId = activeId;
            }
          }
        }
        clearQuotaCacheFor(quotaProviderFor(deps.getProfiles().find((p) => p.id === backendId)));
        const acc = readAccounts().find((a) => a.id === accountId);
        await inspectOneAccount(backendId, accountId, acc, true);
        bumpAccountRevision(backendId, accountId);
        if (activeId === accountId || activeEffectiveId === accountId || tabUsesAccount) {
          deps.syncManagedBackendsForChannelChange(backendId);
        }
        pushAccounts();
        post({ type: 'toast', payload: { level: 'info', text: t('account.loginSucceeded') } });
      } catch (error) {
        const detail = describeFetchError(error);
        log(`账号登录完成后续处理异常（backend=${backendId}, account=${accountId}）：${detail}`);
        post({ type: 'toast', payload: { level: 'error', text: t('account.actionFailed', detail) } });
      }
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
      try {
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
            return;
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
              return;
            }
          }
        }
        const matchedPrefix = [
          ACCOUNT_API_KEY_SECRET_PREFIX,
          ACCOUNT_COOKIE_SECRET_PREFIX,
          ACCOUNT_SLOT_SECRET_PREFIX,
        ].find((prefix) => changedKey.startsWith(prefix));
        if (matchedPrefix) {
          const accountId = changedKey.slice(matchedPrefix.length).trim();
          if (!accountId || inspectingAccountIds.has(accountId)) return;
          const acc = isSystemAccountId(accountId) ? undefined : readAccounts().find((a) => a.id === accountId);
          const backendId =
            acc?.backendId ?? (isSystemAccountId(accountId) ? accountId.slice('system:'.length).trim() : '');
          if (!backendId || !deps.getProfiles().some((p) => p.id === backendId)) return;
          // 仅 API Key 外部变更才递增账号 revision（slot 会由探测/续期自动回写，cookie 仅用于额度查询，避免误杀常驻热进程）
          if (matchedPrefix === ACCOUNT_API_KEY_SECRET_PREFIX) {
            bumpAccountRevision(backendId, accountId);
            deps.syncManagedBackendsForChannelChange(backendId);
          }
          await inspectOneAccount(backendId, accountId, acc, false);
          pushAccounts();
        }
      } catch (error) {
        log(`处理密钥变更事件异常（key=${changedKey}）：${describeFetchError(error)}`);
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
    if (accountAutomation.codebuddyAutoCheckin === true && !codebuddyBootCheckinTimer) {
      codebuddyBootCheckinTimer = setTimeout(() => {
        codebuddyBootCheckinTimer = undefined;
        if (accountAutomation.codebuddyAutoCheckin === true) {
          void runAccountCheckin({ manual: false });
        }
      }, AUTO_CHECKIN_BOOT_DELAY_MS);
      codebuddyBootCheckinTimer.unref?.();
    }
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
    syncCodebuddyCheckinTimer,
    runAccountCheckin,
    clearAccountCheckinRecord,
    evaluateAutoSwitch,
    clearAccountQuotaCache,
    clearGatewayLogTimer,
    reloadSyncedState: () => {
      sessionChannels.reload();
      accountAutomation = parseAccountAutomationConfig(
        platform.globalState.get<unknown>(ACCOUNT_AUTOMATION_STORAGE_KEY),
      );
      pushProviders();
      pushAccounts();
    },
    startOnBoot,
    dispose: async () => {
      unsubSecrets();
      clearGatewayLogTimer();
      if (accountAutoRefreshTimer) {
        clearInterval(accountAutoRefreshTimer);
        accountAutoRefreshTimer = undefined;
      }
      if (codebuddyCheckinTimer) {
        clearInterval(codebuddyCheckinTimer);
        codebuddyCheckinTimer = undefined;
      }
      if (codebuddyBootCheckinTimer) {
        clearTimeout(codebuddyBootCheckinTimer);
        codebuddyBootCheckinTimer = undefined;
      }
      accountAuthFlow.dispose();
      await providerProxy.dispose();
    },
  };
}
