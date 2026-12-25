import {
  backendCapabilities,
  isProviderReadyForBackend,
  type AccountAutomationConfig,
  type AccountConfig,
  type BackendChannelBinding,
  type HostSnapshot,
  type HostToWebview,
  type ProviderConfig,
  type SceneProfileBackendEntry,
  type SceneProfilesState,
  type WebviewToHost,
} from '@harness-deck/shared';
import type { AccountAuthFlowManager } from '../../accounts/AccountAuthFlow.ts';
import type { AccountInspectionResult } from '../../accounts/AccountInspector.ts';
import {
  antigravityAccountIsolationPaths,
  clearAccountCredentials,
  clearCodebuddyDiskAuth,
  removeIsolatedAccountData,
  resolveUserHome,
  switchCodebuddyCredentialSlot,
} from '../../accounts/AccountIsolation.ts';
import {
  buildAccountsExportJson,
  parseImportedAccountsJson,
  type ExportedAccountSecretBundle,
} from '../../accounts/AccountPortability.ts';
import {
  accountApiKeySecretKey,
  accountCookieSecretKey,
  accountSlotSecretKey,
  deleteAccountSetting,
  isSystemAccountId,
  setBackendChannelSetting,
  systemAccountId,
  toggleAccountDisabledSetting,
  upsertAccountSetting,
} from '../../accounts/AccountStore.ts';
import {
  deleteSceneProfile,
  markActiveSceneProfile,
  pruneDeletedReferencesFromProfiles,
  upsertSceneProfile,
} from '../../accounts/SceneProfileStore.ts';
import type { SessionChannelStore } from '../../accounts/SessionIsolationStore.ts';
import type { BackendProfile, RunningBackend } from '../../backend/types.ts';
import { join } from 'node:path';
import { t } from '../../i18n.ts';
import { describeFetchError } from '../../providers/proxyFetch.ts';
import { clearAntigravityQuotaCache } from '../../quota/antigravity.ts';
import { clearQuotaCacheFor, quotaProviderFor } from '../../quota/provider.ts';
import type { UnifiedTabsModel } from '../../vm/UnifiedTabs.ts';
import type { HostCommandId, HostPlatform } from '../HostPlatform.ts';

export interface AccountManagedEntry {
  readonly backend: RunningBackend;
  boundProviderSignature: string;
  readonly pinnedChannel?: BackendChannelBinding;
}

export interface AccountsHandlersDeps {
  readonly platform: HostPlatform;
  readonly storageRoot: string;
  readonly post: (message: HostToWebview) => void;
  readonly log?: (line: string) => void;
  readonly processEnv: (extra?: Readonly<Record<string, string | undefined>>) => Record<string, string | undefined>;
  readonly writeSetting: (section: string | undefined, key: string, value: unknown) => Promise<void>;
  readonly getProfiles: () => readonly BackendProfile[];
  readonly getActive: () => AccountManagedEntry | undefined;
  readonly getManagedBackend: (backendId: string) => AccountManagedEntry | undefined;
  readonly getAllManagedForBackend: (backendId: string) => readonly AccountManagedEntry[];
  readonly isBackendRunningTurn: (entry: AccountManagedEntry) => boolean;
  readonly isPerSessionProcessBackend: (backendId: string) => boolean;
  readonly readAccounts: () => readonly AccountConfig[];
  readonly readProviders: () => readonly ProviderConfig[];
  readonly readBackendChannels: () => Readonly<Record<string, BackendChannelBinding>>;
  readonly readProtocolGatewayEnabled: () => boolean;
  readonly readSceneProfiles: () => SceneProfilesState;
  readonly saveSceneProfiles: (state: SceneProfilesState) => Promise<void>;
  readonly getPrivacyMaskingEnabled?: () => boolean;
  readonly setPrivacyMaskingEnabled?: (enabled: boolean) => Promise<void>;
  readonly readSystemAccountLabels: () => Readonly<Record<string, string>>;
  readonly saveSystemAccountLabel: (id: string, label: string) => Promise<void>;
  readonly readHiddenSystemAccounts?: () => ReadonlySet<string>;
  readonly setSystemAccountHidden?: (id: string, hidden: boolean) => Promise<void>;
  readonly nextAutoAccountLabel: (backendId: string, accounts: readonly AccountConfig[]) => string;
  readonly currentSlotOwner: (backendId: string) => string | undefined;
  readonly activeSessionRefFor: (backendId: string) => { readonly sessionId?: string; readonly tabKey?: string };
  readonly channelSignatureFor: (backendId: string, binding: BackendChannelBinding) => string;
  readonly boundProviderSignatureFor: (backendId: string) => string;
  readonly captureChannelRollback: (
    backendId: string,
    ref: { readonly sessionId?: string; readonly tabKey?: string },
    prevSig: string | undefined,
  ) => (entry: AccountManagedEntry) => Promise<void>;
  readonly accountInspections: Map<string, AccountInspectionResult & { readonly checkedAt: number }>;
  readonly refreshingAccountIds: Set<string>;
  readonly sessionChannels: SessionChannelStore;
  readonly accountAuthFlow: AccountAuthFlowManager;
  readonly unifiedTabs: UnifiedTabsModel;
  readonly getAccountAutomation: () => AccountAutomationConfig;
  readonly persistAccountAutomation: (next: AccountAutomationConfig) => Promise<void>;
  readonly syncAccountAutoRefreshTimer: () => void;
  readonly syncCodebuddyCheckinTimer?: () => void;
  readonly runAccountCheckin?: (options?: {
    readonly id?: string;
    readonly backendId?: string;
    readonly manual?: boolean;
  }) => Promise<void>;
  readonly clearAccountCheckinRecord?: (accountId: string) => Promise<void>;
  readonly bumpAccountRevision: (backendId: string, accountId?: string) => void;
  readonly inspectOneAccount: (
    backendId: string,
    accountId: string,
    account: AccountConfig | undefined,
    includeQuota: boolean,
  ) => Promise<void>;
  readonly refreshAccountInspections: (opts: { readonly backendId?: string; readonly includeQuota?: boolean }) => Promise<void>;
  readonly evaluateAutoSwitch: (onlyBackendId?: string) => Promise<void>;
  readonly pushAccounts: () => void;
  readonly pushProviders: () => void;
  readonly pushBackends: () => void;
  readonly syncManagedBackendsForChannelChange: (onlyBackendId?: string) => void;
  readonly enqueueBackendTransition: (task: () => Promise<void>) => Promise<void>;
  readonly stopAndDeleteManagedBackend: (backendId: string) => Promise<void>;
  readonly activateBackend: (
    id: string,
    forceReload?: boolean,
    opts?: { readonly targetSessionId?: string; readonly openBlank?: boolean },
  ) => Promise<void>;
  readonly getLastActiveAntigravityAccountId?: () => string | undefined;
  readonly setLastActiveAntigravityAccountId: (id: string | undefined) => void;
  readonly setLastActiveCodebuddyAccountId: (id: string | undefined) => void;
  readonly channelFor?: (backendId: string) => BackendChannelBinding;
  readonly isManagedSessionRunning?: (backendId: string, sessionId?: string) => boolean;
  readonly pinManagedEntryChannel?: (backendId: string, channel: BackendChannelBinding) => void;
  readonly switchSessionToChannel?: (
    backendId: string,
    targetChannel: BackendChannelBinding,
    opts?: { readonly targetSessionId?: string; readonly openBlank?: boolean; readonly workspacePath?: string },
  ) => Promise<void>;
  readonly withUnifiedTabs: (snapshot: HostSnapshot) => HostSnapshot;
  readonly executeCommand: (cmd: HostCommandId) => Promise<void>;
}

function reportAccountError(deps: AccountsHandlersDeps, action: string, error: unknown): void {
  const detail = describeFetchError(error);
  deps.log?.(`账号操作异常（${action}）：${detail}`);
  deps.post({ type: 'toast', payload: { level: 'error', text: t('account.actionFailed', detail) } });
}

function clearAccountQuotaCacheForAccount(
  deps: AccountsHandlersDeps,
  backendId: string,
  accountId: string,
): void {
  const lower = backendId.toLowerCase();
  if (lower === 'antigravity') {
    const geminiDir = isSystemAccountId(accountId)
      ? join(resolveUserHome(deps.processEnv()), '.gemini')
      : antigravityAccountIsolationPaths(deps.storageRoot, backendId, accountId).geminiDir;
    clearAntigravityQuotaCache(geminiDir);
    return;
  }
  clearQuotaCacheFor(quotaProviderFor(deps.getProfiles().find((p) => p.id === backendId)));
}

function validAccountIdSet(deps: AccountsHandlersDeps): ReadonlySet<string> {
  return new Set(deps.readAccounts().map((a) => a.id));
}

export async function isAccountReferencedByRunningBackend(
  deps: Pick<
    AccountsHandlersDeps,
    | 'platform'
    | 'getAllManagedForBackend'
    | 'isBackendRunningTurn'
    | 'isPerSessionProcessBackend'
    | 'channelFor'
    | 'readBackendChannels'
    | 'currentSlotOwner'
    | 'sessionChannels'
  >,
  backendId: string,
  accountId: string,
): Promise<boolean> {
  const managedList = deps.getAllManagedForBackend(backendId);
  const runningEntries = managedList.filter((entry) => deps.isBackendRunningTurn(entry));
  if (runningEntries.length === 0) return false;

  const lowerBackend = backendId.toLowerCase();
  const sysId = systemAccountId(backendId);
  const defaultBinding = deps.channelFor?.(backendId) ?? deps.readBackendChannels()[backendId];
  const resolveBindingAccountId = (binding: BackendChannelBinding | undefined): string | undefined =>
    binding?.mode === 'official' ? (binding.accountId ?? sysId) : undefined;
  const perSession = deps.isPerSessionProcessBackend(backendId);

  let codebuddyTargetUsesDiskSlot: boolean | undefined;
  const checkCodebuddyDiskSlotOwner = async (): Promise<boolean> => {
    if (lowerBackend !== 'codebuddy' || deps.currentSlotOwner(backendId) !== accountId) {
      return false;
    }
    if (codebuddyTargetUsesDiskSlot === undefined) {
      if (isSystemAccountId(accountId)) {
        codebuddyTargetUsesDiskSlot = true;
      } else {
        const apiKey = (await deps.platform.secrets.get(accountApiKeySecretKey(accountId)))?.trim();
        codebuddyTargetUsesDiskSlot = !apiKey;
      }
    }
    return codebuddyTargetUsesDiskSlot;
  };

  for (const entry of runningEntries) {
    if (perSession) {
      const controller = entry.backend.controller;
      const liveIds = controller.liveSessionIds?.();
      const candidateIds =
        liveIds && liveIds.length > 0
          ? liveIds
          : [controller.peekSnapshot?.().session.id].filter((sid): sid is string => Boolean(sid));
      const activeRunningIds = candidateIds.filter((sid) =>
        controller.isSessionRunning
          ? controller.isSessionRunning(sid) === true
          : controller.peekSnapshot?.().session.id === sid &&
            controller.peekSnapshot?.().session.running === true,
      );
      if (activeRunningIds.length > 0) {
        for (const sid of activeRunningIds) {
          const effBinding = deps.sessionChannels.getSessionBinding(backendId, sid) ?? defaultBinding;
          if (effBinding?.mode !== 'official') continue;
          const effAccId = resolveBindingAccountId(effBinding);
          if (effAccId === accountId) return true;
          // 仅当运行中会话确实走 official 且双方都未配置独立 API Key（共享磁盘槽位）时才阻断
          if (await checkCodebuddyDiskSlotOwner()) {
            const sessionUsesDiskSlot =
              !effAccId ||
              isSystemAccountId(effAccId) ||
              !(await deps.platform.secrets.get(accountApiKeySecretKey(effAccId)))?.trim();
            if (sessionUsesDiskSlot) return true;
          }
        }
      } else {
        const effBinding = entry.pinnedChannel ?? defaultBinding;
        if (effBinding?.mode === 'official') {
          const effAccId = resolveBindingAccountId(effBinding);
          if (effAccId === accountId) return true;
          if (await checkCodebuddyDiskSlotOwner()) {
            const effUsesDiskSlot =
              !effAccId ||
              isSystemAccountId(effAccId) ||
              !(await deps.platform.secrets.get(accountApiKeySecretKey(effAccId)))?.trim();
            if (effUsesDiskSlot) return true;
          }
        }
      }
      continue;
    }

    // 单进程池：若 pinnedChannel 存在，仅比对 pinnedChannel，避免叠加全局 defaultBinding 误阻断空闲默认账号
    if (entry.pinnedChannel) {
      if (resolveBindingAccountId(entry.pinnedChannel) === accountId) return true;
      continue;
    }
    const sid = entry.backend.controller.peekSnapshot?.().session.id;
    const effBinding = (sid ? deps.sessionChannels.getSessionBinding(backendId, sid) : undefined) ?? defaultBinding;
    if (resolveBindingAccountId(effBinding) === accountId) return true;
  }

  return false;
}

async function clearLastAutoSwitchIfDeleted(deps: AccountsHandlersDeps, deletedAccountId: string): Promise<void> {
  const automation = deps.getAccountAutomation();
  const last = automation.lastAutoSwitch;
  if (!last) return;
  if (last.fromAccountId !== deletedAccountId && last.toAccountId !== deletedAccountId) return;
  const { lastAutoSwitch: _omit, ...rest } = automation;
  await deps.persistAccountAutomation(rest);
}

/** 校验并应用官方账号/服务商渠道路由切换；返回 true 表示切换已生效。 */
export async function runSetBackendChannel(
  deps: AccountsHandlersDeps,
  payload: Extract<WebviewToHost, { type: 'setBackendChannel' }>['payload'],
): Promise<boolean> {
  const { platform, post } = deps;
  const {
    backendId,
    mode,
    accountId,
    providerId,
    scope,
    sessionId: requestedSessionId,
    tabKey: requestedTabKey,
  } = payload;
  const profile = deps.getProfiles().find((p) => p.id === backendId);
  if (!profile) {
    post({ type: 'toast', payload: { level: 'error', text: t('account.backendUnknown') } });
    return false;
  }
  const isSessionScope = scope === 'session';
  const managedList = deps.getAllManagedForBackend(backendId);
  const curTab = deps.unifiedTabs.current;
  const active = deps.getActive();
  const explicitSessionId = requestedSessionId?.trim();
  const explicitTabKey = requestedTabKey?.trim();
  const explicitTab = explicitTabKey
    ? deps.unifiedTabs.items.find((t) => t.key === explicitTabKey)
    : undefined;
  const targetSessionId =
    explicitSessionId ||
    (explicitTabKey
      ? (explicitTab?.backendId === backendId ? explicitTab.sessionId : undefined)
      : curTab?.backendId === backendId
        ? curTab.sessionId
        : active?.backend.profile.id === backendId
          ? active.backend.controller.peekSnapshot?.().session.id
          : undefined);
  const targetTabKey =
    explicitTabKey ||
    (explicitSessionId
      ? deps.unifiedTabs.items.find((t) => t.backendId === backendId && t.sessionId === explicitSessionId)?.key
      : curTab?.backendId === backendId
        ? curTab.key
        : undefined);
  const perSessionProcess = deps.isPerSessionProcessBackend(backendId);
  const lowerBackend = backendId.toLowerCase();

  const checkTargetSessionRunning = (): boolean => {
    if (!targetSessionId) return false;
    if (deps.isManagedSessionRunning) {
      return deps.isManagedSessionRunning(backendId, targetSessionId);
    }
    return managedList.some(
      (entry) =>
        entry.backend.controller.isSessionRunning?.(targetSessionId) === true ||
        (entry.backend.controller.peekSnapshot?.().session.id === targetSessionId &&
          entry.backend.controller.peekSnapshot?.().session.running === true),
    );
  };

  if (isSessionScope && perSessionProcess) {
    const targetRunning = targetSessionId
      ? managedList.some((entry) =>
          entry.backend.controller.isSessionRunning
            ? entry.backend.controller.isSessionRunning(targetSessionId)
            : deps.isBackendRunningTurn(entry),
        )
      : false;
    if (targetRunning) {
      post({ type: 'toast', payload: { level: 'error', text: t('account.switchWhileRunning') } });
      return false;
    }
    if (lowerBackend === 'codebuddy' && mode === 'official' && managedList.some((entry) => deps.isBackendRunningTurn(entry))) {
      post({ type: 'toast', payload: { level: 'error', text: t('account.switchWhileRunning') } });
      return false;
    }
  } else if (isSessionScope) {
    if (
      checkTargetSessionRunning() ||
      (lowerBackend === 'codebuddy' && mode === 'official' && managedList.some((entry) => deps.isBackendRunningTurn(entry)))
    ) {
      post({ type: 'toast', payload: { level: 'error', text: t('account.switchWhileRunning') } });
      return false;
    }
  } else if (managedList.some((entry) => deps.isBackendRunningTurn(entry))) {
    post({ type: 'toast', payload: { level: 'error', text: t('account.switchWhileRunning') } });
    return false;
  }

  const caps = backendCapabilities(profile);
  const wasActiveBackend = active?.backend.profile.id === backendId;
  let nextBinding: BackendChannelBinding;
  if (mode === 'provider') {
    if (caps.protocols.kind !== 'supported') {
      post({ type: 'toast', payload: { level: 'error', text: t('account.providerUnsupported', profile.name) } });
      return false;
    }
    const providers = deps.readProviders();
    const target = providers.find((p) => p.id === providerId);
    if (!target) {
      post({ type: 'toast', payload: { level: 'error', text: t('account.providerMissing') } });
      return false;
    }
    const ready = isProviderReadyForBackend(target, profile, {
      protocolGatewayEnabled: deps.readProtocolGatewayEnabled(),
    });
    if (!ready) {
      post({ type: 'toast', payload: { level: 'error', text: t('account.providerIncompatible', target.name, profile.name) } });
      return false;
    }
    nextBinding = { mode: 'provider', providerId: target.id };
  } else {
    const targetAccountId = accountId?.trim() || systemAccountId(backendId);
    if (!isSystemAccountId(targetAccountId)) {
      const targetAcc = deps.readAccounts().find((a) => a.id === targetAccountId);
      if (!targetAcc || targetAcc.backendId !== backendId || targetAcc.disabled) {
        post({ type: 'toast', payload: { level: 'error', text: t('account.notFound') } });
        return false;
      }
    } else if (deps.readHiddenSystemAccounts?.().has(targetAccountId)) {
      await deps.setSystemAccountHidden?.(targetAccountId, false);
      await deps.inspectOneAccount(backendId, targetAccountId, undefined, false);
    }
    nextBinding = { mode: 'official', accountId: targetAccountId };
    // 仅全局切换账号（非单标签会话隔离切换）时清掉该账号缓存额度；
    // 单标签并发多账号切换时保留各账号已有最近额度，避免来回切标签时剩余用量反复闪没。
    if (!isSessionScope) {
      const prevInsp = deps.accountInspections.get(targetAccountId);
      if (prevInsp?.quota) {
        const { quota: _staleQuota, ...restInsp } = prevInsp;
        deps.accountInspections.set(targetAccountId, restInsp);
      }
    }
  }
  if (!isSessionScope) {
    clearQuotaCacheFor(quotaProviderFor(profile));
  }

  const switchSlotIfNeeded = async (): Promise<void> => {
    if (nextBinding.mode !== 'official') return;
    const targetAccountId = nextBinding.accountId ?? systemAccountId(backendId);
    if (lowerBackend === 'codebuddy') {
      const latestPrevOwner = deps.currentSlotOwner(backendId);
      const sw = await switchCodebuddyCredentialSlot({
        targetAccountId,
        ...(latestPrevOwner ? { previousAccountId: latestPrevOwner } : {}),
        validAccountIds: validAccountIdSet(deps),
        secrets: platform.secrets,
        env: deps.processEnv(),
      });
      if (sw.activated && !sw.usedApiKey) deps.setLastActiveCodebuddyAccountId(targetAccountId);
    }
  };

  const ref = isSessionScope
    ? {
        ...(targetSessionId ? { sessionId: targetSessionId } : {}),
        ...(targetTabKey ? { tabKey: targetTabKey } : {}),
      }
    : deps.activeSessionRefFor(backendId);

  const existingManaged = deps.getManagedBackend(backendId);
  const prevSig = existingManaged?.boundProviderSignature;
  const rollback = deps.captureChannelRollback(backendId, ref, prevSig);
  const prevDefaultChannel: BackendChannelBinding =
    deps.channelFor?.(backendId) ??
    deps.readBackendChannels()[backendId] ??
    { mode: 'official', accountId: systemAccountId(backendId) };

  if (isSessionScope) {
    if (!perSessionProcess) {
      deps.pinManagedEntryChannel?.(backendId, prevDefaultChannel);
    }
    // 切单个会话/空白标签前，将其他沿用旧默认渠道的打开标签（含已有会话和空白草稿标签）显式固定到原账号，
    // 确保更新默认 backendChannels 记住上次选择时绝不影响其他已打开标签与已提交历史会话
    for (const tab of deps.unifiedTabs.items) {
      if (tab.backendId !== backendId) continue;
      if (ref.tabKey && tab.key === ref.tabKey) continue;
      if (ref.sessionId && tab.sessionId === ref.sessionId) continue;
      if (tab.sessionId) {
        if (!deps.sessionChannels.getSessionBinding(backendId, tab.sessionId)) {
          deps.sessionChannels.setSessionChannel(backendId, tab.sessionId, prevDefaultChannel);
        }
      } else if (!deps.sessionChannels.getDraftTabBinding(tab.key, backendId)) {
        deps.sessionChannels.setDraftTabChannel(tab.key, backendId, prevDefaultChannel);
      }
    }
  }

  if (ref.sessionId) {
    deps.sessionChannels.setSessionChannel(backendId, ref.sessionId, nextBinding);
  } else if (ref.tabKey) {
    if (isSessionScope) {
      deps.sessionChannels.setDraftTabChannel(ref.tabKey, backendId, nextBinding);
    } else {
      deps.sessionChannels.clearDraftTab(ref.tabKey);
    }
  }

  // 记住上次选择的账号作为后续新会话默认渠道；但单进程池在 scope: 'session' 下不篡改已 pin 的主托管实例签名
  const nextChannels = setBackendChannelSetting(deps.readBackendChannels(), backendId, nextBinding);
  if (existingManaged && (!isSessionScope || perSessionProcess)) {
    existingManaged.boundProviderSignature = deps.channelSignatureFor(backendId, nextBinding);
  }
  await deps.writeSetting(undefined, 'backendChannels', nextChannels);

  const needsSlotSwitch = nextBinding.mode === 'official' && lowerBackend === 'codebuddy';

  if (perSessionProcess) {
    if (needsSlotSwitch) {
      await switchSlotIfNeeded();
    }
    for (const entry of managedList) {
      entry.boundProviderSignature = deps.boundProviderSignatureFor(backendId);
      await entry.backend.controller.onSessionChannelChanged?.(ref.sessionId);
    }
    deps.pushAccounts();
    deps.pushProviders();
    deps.pushBackends();
    const activeNow = deps.getActive();
    if (wasActiveBackend && activeNow) {
      const snap = deps.withUnifiedTabs(
        activeNow.backend.controller.peekSnapshot?.() ?? activeNow.backend.controller.snapshot(),
      );
      post({ type: 'session', payload: snap.session });
      post({ type: 'models', payload: snap.models });
    }
  } else {
    const curTabMatches =
      (ref.tabKey && curTab?.key === ref.tabKey) ||
      (ref.sessionId && curTab?.sessionId === ref.sessionId);
    const shouldSwitchControllerNow = wasActiveBackend || Boolean(curTabMatches);
    const targetWorkspace = curTabMatches ? (curTab?.worktreePath ?? curTab?.projectPath) : undefined;
    const activeLivesInPool = wasActiveBackend && !existingManaged;

    if (
      !needsSlotSwitch &&
      deps.switchSessionToChannel &&
      (isSessionScope || activeLivesInPool)
    ) {
      if (shouldSwitchControllerNow) {
        await deps.switchSessionToChannel(backendId, nextBinding, {
          ...(ref.sessionId ? { targetSessionId: ref.sessionId } : { openBlank: true }),
          ...(targetWorkspace ? { workspacePath: targetWorkspace } : {}),
        });
      }
      deps.pushAccounts();
      deps.pushProviders();
      deps.pushBackends();
    } else if (managedList.length > 0 || needsSlotSwitch) {
      deps.pushAccounts();
      deps.pushProviders();
      deps.pushBackends();
      void deps.enqueueBackendTransition(async () => {
        const currentManagedList = deps.getAllManagedForBackend(backendId);
        const currentManaged = deps.getManagedBackend(backendId);
        const runningEntry = currentManagedList.find((entry) => deps.isBackendRunningTurn(entry));
        if (runningEntry) {
          await rollback(runningEntry);
          return;
        }
        const isStillActive =
          deps.getActive()?.backend.profile.id === backendId || (!deps.getActive() && wasActiveBackend);
        if (currentManaged) {
          await deps.stopAndDeleteManagedBackend(backendId);
        }
        await switchSlotIfNeeded();
        if (isStillActive) {
          await deps.activateBackend(
            backendId,
            false,
            ref.sessionId
              ? { targetSessionId: ref.sessionId }
              : isSessionScope
                ? { openBlank: true }
                : undefined,
          );
        } else {
          deps.pushBackends();
        }
      });
    } else {
      deps.pushAccounts();
      deps.pushProviders();
      deps.pushBackends();
      if (!isSessionScope) {
        deps.syncManagedBackendsForChannelChange(backendId);
      }
    }
  }

  const sysId = systemAccountId(backendId);
  const channelLabel =
    nextBinding.mode === 'provider'
      ? (deps.readProviders().find((p) => p.id === nextBinding.providerId)?.name ?? nextBinding.providerId)
      : nextBinding.accountId && !isSystemAccountId(nextBinding.accountId)
        ? (deps.readAccounts().find((a) => a.id === nextBinding.accountId)?.label ?? t('account.systemDefault'))
        : (deps.readSystemAccountLabels()[sysId] ||
            deps.accountInspections.get(sysId)?.identity ||
            t('account.systemDefault'));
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
  return true;
}

export function createAccountsMessageHandler(deps: AccountsHandlersDeps): (message: WebviewToHost) => boolean {
  const { platform, storageRoot, post } = deps;

  return (message: WebviewToHost): boolean => {
    if (message.type === 'upsertAccount') {
      void (async () => {
        try {
          const payload = message.payload;
          if (!deps.getProfiles().some((p) => p.id === payload.backendId)) {
            post({ type: 'toast', payload: { level: 'error', text: t('account.backendUnknown') } });
            return;
          }
          if (payload.id && isSystemAccountId(payload.id)) {
            await deps.setSystemAccountHidden?.(payload.id, false);
            await deps.saveSystemAccountLabel(payload.id, payload.label);
            if (payload.usageCookie !== undefined) {
              const cleanCookie = payload.usageCookie.trim();
              if (cleanCookie) await platform.secrets.store(accountCookieSecretKey(payload.id), cleanCookie);
              else await platform.secrets.delete(accountCookieSecretKey(payload.id));
              clearAccountQuotaCacheForAccount(deps, payload.backendId, payload.id);
            }
            await deps.inspectOneAccount(payload.backendId, payload.id, undefined, false);
            deps.pushAccounts();
            deps.syncManagedBackendsForChannelChange(payload.backendId);
            const displayLabel =
              deps.readSystemAccountLabels()[payload.id] ||
              deps.accountInspections.get(payload.id)?.identity ||
              t('account.systemDefault');
            post({ type: 'toast', payload: { level: 'info', text: t('account.saved', displayLabel) } });
            return;
          }
          const existingAccounts = deps.readAccounts();
          const trimmedLabel = payload.label.trim();
          const effectiveLabel =
            trimmedLabel ||
            (payload.id ? deps.accountInspections.get(payload.id)?.identity : undefined) ||
            deps.nextAutoAccountLabel(payload.backendId, existingAccounts);
          const clearingRegion = payload.region === '';
          const { accounts: rawNextAccounts, account: rawSaved } = upsertAccountSetting(existingAccounts, {
            ...(payload.id ? { id: payload.id } : {}),
            backendId: payload.backendId,
            label: effectiveLabel,
            ...(payload.isolateSessions !== undefined ? { isolateSessions: payload.isolateSessions } : {}),
            ...(payload.region ? { region: payload.region } : {}),
            ...(payload.tags !== undefined ? { tags: payload.tags } : {}),
            ...(payload.notes !== undefined ? { notes: payload.notes } : {}),
            ...(payload.disabled !== undefined ? { disabled: payload.disabled } : {}),
          });
          const saved: AccountConfig =
            clearingRegion && rawSaved.region !== undefined
              ? (({ region: _omitRegion, ...rest }) => rest)(rawSaved)
              : rawSaved;
          const nextAccounts = clearingRegion
            ? rawNextAccounts.map((acc) => (acc.id === saved.id ? saved : acc))
            : rawNextAccounts;

          // 先写入 accounts 元数据，再落盘 SecretStorage；若写 secret 失败则回滚 accounts，防止孤立密钥
          await deps.writeSetting(undefined, 'accounts', nextAccounts.length > 0 ? nextAccounts : undefined);
          try {
            if (payload.apiKey !== undefined) {
              const cleanKey = payload.apiKey.trim();
              if (cleanKey) await platform.secrets.store(accountApiKeySecretKey(saved.id), cleanKey);
              else await platform.secrets.delete(accountApiKeySecretKey(saved.id));
              deps.bumpAccountRevision(saved.backendId, saved.id);
            }
            if (payload.usageCookie !== undefined) {
              const cleanCookie = payload.usageCookie.trim();
              if (cleanCookie) await platform.secrets.store(accountCookieSecretKey(saved.id), cleanCookie);
              else await platform.secrets.delete(accountCookieSecretKey(saved.id));
            }
          } catch (secretError) {
            await deps
              .writeSetting(undefined, 'accounts', existingAccounts.length > 0 ? existingAccounts : undefined)
              .catch(() => undefined);
            throw secretError;
          }

          let switchBlocked = false;
          if (payload.setActive && !saved.disabled) {
            const lowerSavedBackend = saved.backendId.toLowerCase();
            const wasActiveSaved = deps.getActive()?.backend.profile.id === saved.backendId;
            const managedList = deps.getAllManagedForBackend(saved.backendId);
            const managedSaved = deps.getManagedBackend(saved.backendId);
            const perSessionSaved = deps.isPerSessionProcessBackend(saved.backendId);
            const savedRunning = managedList.some((entry) => deps.isBackendRunningTurn(entry));
            const blockedByRunningTurn = savedRunning && (!perSessionSaved || lowerSavedBackend === 'codebuddy');
            clearAccountQuotaCacheForAccount(deps, saved.backendId, saved.id);
            const nextBinding: BackendChannelBinding = { mode: 'official', accountId: saved.id };
            if (!blockedByRunningTurn) {
              const activeRef = deps.activeSessionRefFor(saved.backendId);
              const activeSessionRunning =
                perSessionSaved && activeRef.sessionId
                  ? managedList.some((m) => m.backend.controller.isSessionRunning?.(activeRef.sessionId) === true)
                  : false;
              const prevSig = managedSaved?.boundProviderSignature;
              const rollback = deps.captureChannelRollback(saved.backendId, activeRef, prevSig);
              if (!activeSessionRunning) {
                if (activeRef.sessionId) {
                  deps.sessionChannels.setSessionChannel(saved.backendId, activeRef.sessionId, nextBinding);
                } else if (activeRef.tabKey) {
                  deps.sessionChannels.clearDraftTab(activeRef.tabKey);
                }
              }
              const nextChannels = setBackendChannelSetting(deps.readBackendChannels(), saved.backendId, nextBinding);
              if (managedSaved) {
                managedSaved.boundProviderSignature = deps.channelSignatureFor(saved.backendId, nextBinding);
              }
              await deps.writeSetting(undefined, 'backendChannels', nextChannels);
              if (perSessionSaved) {
                if (lowerSavedBackend === 'codebuddy') {
                  const latestPrevOwner = deps.currentSlotOwner(saved.backendId);
                  const sw = await switchCodebuddyCredentialSlot({
                    targetAccountId: saved.id,
                    ...(latestPrevOwner ? { previousAccountId: latestPrevOwner } : {}),
                    validAccountIds: validAccountIdSet(deps),
                    secrets: platform.secrets,
                    env: deps.processEnv(),
                  });
                  if (sw.activated && !sw.usedApiKey) deps.setLastActiveCodebuddyAccountId(saved.id);
                }
                for (const entry of managedList) {
                  entry.boundProviderSignature = deps.boundProviderSignatureFor(saved.backendId);
                  if (!activeSessionRunning) {
                    await entry.backend.controller.onSessionChannelChanged?.(activeRef.sessionId);
                  }
                }
              } else if (
                lowerSavedBackend !== 'codebuddy' &&
                !managedSaved &&
                wasActiveSaved &&
                deps.switchSessionToChannel
              ) {
                const curTab = deps.unifiedTabs.current;
                const targetWorkspace = curTab?.backendId === saved.backendId ? (curTab.worktreePath ?? curTab.projectPath) : undefined;
                await deps.switchSessionToChannel(saved.backendId, nextBinding, {
                  ...(activeRef.sessionId ? { targetSessionId: activeRef.sessionId } : { openBlank: true }),
                  ...(targetWorkspace ? { workspacePath: targetWorkspace } : {}),
                });
              } else if (managedList.length > 0 || lowerSavedBackend === 'codebuddy') {
                void deps.enqueueBackendTransition(async () => {
                  const currentManagedList = deps.getAllManagedForBackend(saved.backendId);
                  const currentManaged = deps.getManagedBackend(saved.backendId);
                  const runningEntry = currentManagedList.find((entry) => deps.isBackendRunningTurn(entry));
                  if (runningEntry) {
                    await rollback(runningEntry);
                    return;
                  }
                  const isStillActive =
                    deps.getActive()?.backend.profile.id === saved.backendId || (!deps.getActive() && wasActiveSaved);
                  if (currentManaged) {
                    await deps.stopAndDeleteManagedBackend(saved.backendId);
                  }
                  if (lowerSavedBackend === 'codebuddy') {
                    const latestPrevOwner = deps.currentSlotOwner(saved.backendId);
                    const sw = await switchCodebuddyCredentialSlot({
                      targetAccountId: saved.id,
                      ...(latestPrevOwner ? { previousAccountId: latestPrevOwner } : {}),
                      validAccountIds: validAccountIdSet(deps),
                      secrets: platform.secrets,
                      env: deps.processEnv(),
                    });
                    if (sw.activated && !sw.usedApiKey) deps.setLastActiveCodebuddyAccountId(saved.id);
                  }
                  if (isStillActive) {
                    await deps.activateBackend(saved.backendId, false);
                  } else {
                    deps.pushBackends();
                  }
                });
              }
            } else {
              switchBlocked = true;
            }
          }
          if (payload.usageCookie !== undefined) {
            clearAccountQuotaCacheForAccount(deps, saved.backendId, saved.id);
          }
          await deps.inspectOneAccount(saved.backendId, saved.id, saved, false);
          deps.pushAccounts();
          deps.syncManagedBackendsForChannelChange(saved.backendId);
          if (switchBlocked) {
            post({
              type: 'toast',
              payload: { level: 'error', text: t('account.savedButSwitchBlocked', saved.label) },
            });
          } else {
            post({ type: 'toast', payload: { level: 'info', text: t('account.saved', saved.label) } });
          }
        } catch (error) {
          reportAccountError(deps, 'upsertAccount', error);
        }
      })();
      return true;
    }

    if (message.type === 'deleteAccount') {
      void (async () => {
        try {
          const id = message.payload.id;
          if (isSystemAccountId(id)) {
            const backendId = id.slice('system:'.length).trim();
            if (!backendId) return;
            if (deps.readHiddenSystemAccounts?.().has(id)) return;
            if (await isAccountReferencedByRunningBackend(deps, backendId, id)) {
              post({ type: 'toast', payload: { level: 'error', text: t('account.deleteWhileRunning') } });
              return;
            }
            const displayLabel =
              deps.readSystemAccountLabels()[id] ||
              deps.accountInspections.get(id)?.identity ||
              t('account.systemDefault');
            deps.accountAuthFlow.cancel(id);
            const lowerBackend = backendId.toLowerCase();
            const wasCodebuddySlotOwner = lowerBackend === 'codebuddy' && deps.currentSlotOwner(backendId) === id;
            const wasAntigravityLastActive =
              lowerBackend === 'antigravity' && deps.getLastActiveAntigravityAccountId?.() === id;
            if (wasCodebuddySlotOwner) {
              await clearCodebuddyDiskAuth(deps.processEnv());
              deps.setLastActiveCodebuddyAccountId(undefined);
            }
            if (wasAntigravityLastActive) {
              deps.setLastActiveAntigravityAccountId(undefined);
            }
            await Promise.all([
              platform.secrets.delete(accountApiKeySecretKey(id)),
              platform.secrets.delete(accountCookieSecretKey(id)),
              platform.secrets.delete(accountSlotSecretKey(id)),
            ]);
            await deps.saveSystemAccountLabel(id, '');
            await deps.setSystemAccountHidden?.(id, true);
            deps.accountInspections.delete(id);
            await deps.clearAccountCheckinRecord?.(id);
            clearAccountQuotaCacheForAccount(deps, backendId, id);
            deps.sessionChannels.pruneAccount(backendId, id);
            const currentProfiles = deps.readSceneProfiles();
            const prunedProfiles = pruneDeletedReferencesFromProfiles(currentProfiles, { deletedAccountId: id });
            if (prunedProfiles !== currentProfiles) {
              await deps.saveSceneProfiles(prunedProfiles);
            }
            await clearLastAutoSwitchIfDeleted(deps, id);
            const remainingForBackend = deps.readAccounts().filter((a) => a.backendId === backendId);
            const fallbackAcc = remainingForBackend.find((a) => !a.disabled);
            const currentChannels = deps.readBackendChannels();
            const curBinding = currentChannels[backendId];
            if (
              !curBinding ||
              (curBinding.mode === 'official' && (!curBinding.accountId || curBinding.accountId === id))
            ) {
              const nextChannels: Record<string, BackendChannelBinding> = { ...currentChannels };
              if (fallbackAcc) {
                nextChannels[backendId] = { mode: 'official', accountId: fallbackAcc.id };
              } else {
                delete nextChannels[backendId];
              }
              await deps.writeSetting(
                undefined,
                'backendChannels',
                Object.keys(nextChannels).length > 0 ? nextChannels : undefined,
              );
              if (wasCodebuddySlotOwner && fallbackAcc) {
                const sw = await switchCodebuddyCredentialSlot({
                  targetAccountId: fallbackAcc.id,
                  validAccountIds: validAccountIdSet(deps),
                  secrets: platform.secrets,
                  env: deps.processEnv(),
                });
                if (sw.activated && !sw.usedApiKey) deps.setLastActiveCodebuddyAccountId(fallbackAcc.id);
              }
            }
            deps.bumpAccountRevision(backendId, id);
            deps.pushAccounts();
            deps.syncManagedBackendsForChannelChange(backendId);
            post({ type: 'toast', payload: { level: 'info', text: t('account.deleted', displayLabel) } });
            return;
          }

          const existingRemoved = deps.readAccounts().find((a) => a.id === id);
          if (!existingRemoved) return;
          if (await isAccountReferencedByRunningBackend(deps, existingRemoved.backendId, existingRemoved.id)) {
            post({ type: 'toast', payload: { level: 'error', text: t('account.deleteWhileRunning') } });
            return;
          }

          const hiddenSystemAccounts = deps.readHiddenSystemAccounts?.() ?? new Set<string>();
          const prevChannels = deps.readBackendChannels();
          const { accounts: nextAccounts, channels: nextChannels, removed } = deleteAccountSetting(
            deps.readAccounts(),
            prevChannels,
            id,
            hiddenSystemAccounts,
          );
          if (!removed) return;

          deps.accountAuthFlow.cancel(id);
          const lowerRemovedBackend = removed.backendId.toLowerCase();
          const wasCodebuddySlotOwner =
            lowerRemovedBackend === 'codebuddy' && deps.currentSlotOwner(removed.backendId) === id;
          const wasAntigravityLastActive =
            lowerRemovedBackend === 'antigravity' && deps.getLastActiveAntigravityAccountId?.() === id;
          if (wasCodebuddySlotOwner) {
            await clearCodebuddyDiskAuth(deps.processEnv());
            deps.setLastActiveCodebuddyAccountId(undefined);
          }
          if (wasAntigravityLastActive) {
            deps.setLastActiveAntigravityAccountId(undefined);
          }

          await removeIsolatedAccountData({
            backendId: removed.backendId,
            accountId: removed.id,
            storageRoot,
            secrets: platform.secrets,
          });
          deps.accountInspections.delete(id);
          await deps.clearAccountCheckinRecord?.(id);
          clearAccountQuotaCacheForAccount(deps, removed.backendId, removed.id);
          deps.sessionChannels.pruneAccount(removed.backendId, removed.id);
          const currentProfiles = deps.readSceneProfiles();
          const prunedProfiles = pruneDeletedReferencesFromProfiles(currentProfiles, { deletedAccountId: removed.id });
          if (prunedProfiles !== currentProfiles) {
            await deps.saveSceneProfiles(prunedProfiles);
          }
          await clearLastAutoSwitchIfDeleted(deps, removed.id);
          await deps.writeSetting(undefined, 'accounts', nextAccounts.length > 0 ? nextAccounts : undefined);
          await deps.writeSetting(
            undefined,
            'backendChannels',
            Object.keys(nextChannels).length > 0 ? nextChannels : undefined,
          );

          const fallbackBinding = nextChannels[removed.backendId];
          const fallbackAccountId =
            fallbackBinding?.mode === 'official' ? fallbackBinding.accountId : undefined;
          if (
            wasCodebuddySlotOwner &&
            fallbackAccountId &&
            fallbackAccountId !== removed.id &&
            !hiddenSystemAccounts.has(fallbackAccountId)
          ) {
            // 绝不把已删除的账号 id 作为 previousAccountId，避免其残留磁盘凭据复活进 SecretStorage
            const sw = await switchCodebuddyCredentialSlot({
              targetAccountId: fallbackAccountId,
              validAccountIds: new Set(nextAccounts.map((a) => a.id)),
              secrets: platform.secrets,
              env: deps.processEnv(),
            });
            if (sw.activated && !sw.usedApiKey) deps.setLastActiveCodebuddyAccountId(fallbackAccountId);
          }

          deps.bumpAccountRevision(removed.backendId, removed.id);
          deps.pushAccounts();
          deps.syncManagedBackendsForChannelChange(removed.backendId);
          post({ type: 'toast', payload: { level: 'info', text: t('account.deleted', removed.label) } });
        } catch (error) {
          reportAccountError(deps, 'deleteAccount', error);
        }
      })();
      return true;
    }

    if (message.type === 'toggleAccountDisabled') {
      void (async () => {
        try {
          const { id, disabled } = message.payload;
          if (isSystemAccountId(id)) return;
          const { accounts: nextAccounts, target } = toggleAccountDisabledSetting(deps.readAccounts(), id, disabled);
          if (!target) return;
          await deps.writeSetting(undefined, 'accounts', nextAccounts);
          deps.pushAccounts();
          post({
            type: 'toast',
            payload: {
              level: 'info',
              text: disabled ? t('account.disabled', target.label) : t('account.enabled', target.label),
            },
          });
        } catch (error) {
          reportAccountError(deps, 'toggleAccountDisabled', error);
        }
      })();
      return true;
    }

    if (message.type === 'refreshAccount') {
      void (async () => {
        try {
          const { id, backendId, includeQuota } = message.payload;
          if (deps.refreshingAccountIds.has(id)) return;
          deps.refreshingAccountIds.add(id);
          deps.pushAccounts();
          try {
            clearAccountQuotaCacheForAccount(deps, backendId, id);
            const acc = isSystemAccountId(id) ? undefined : deps.readAccounts().find((a) => a.id === id);
            await deps.inspectOneAccount(backendId, id, acc, includeQuota !== false);
          } finally {
            deps.refreshingAccountIds.delete(id);
            deps.pushAccounts();
          }
          if (includeQuota !== false) {
            await deps.evaluateAutoSwitch(backendId);
          }
        } catch (error) {
          reportAccountError(deps, 'refreshAccount', error);
        }
      })();
      return true;
    }

    if (message.type === 'setAccountAutomation') {
      void (async () => {
        try {
          const prev = deps.getAccountAutomation();
          const patch = message.payload;
          const next: AccountAutomationConfig = {
            ...prev,
            ...(patch.autoSwitchEnabled !== undefined ? { autoSwitchEnabled: patch.autoSwitchEnabled } : {}),
            ...(patch.autoSwitchThresholdPercent !== undefined
              ? { autoSwitchThresholdPercent: patch.autoSwitchThresholdPercent }
              : {}),
            ...(patch.autoSwitchStrategy !== undefined ? { autoSwitchStrategy: patch.autoSwitchStrategy } : {}),
            ...(patch.cacheStickySession !== undefined ? { cacheStickySession: patch.cacheStickySession } : {}),
            ...(patch.autoRefreshIntervalMin !== undefined
              ? { autoRefreshIntervalMin: patch.autoRefreshIntervalMin }
              : {}),
            ...(patch.codebuddyAutoCheckin !== undefined
              ? { codebuddyAutoCheckin: patch.codebuddyAutoCheckin }
              : {}),
          };
          await deps.persistAccountAutomation(next);
          deps.syncAccountAutoRefreshTimer();
          deps.syncCodebuddyCheckinTimer?.();
          deps.pushAccounts();
          if (next.autoSwitchEnabled) {
            await deps.evaluateAutoSwitch();
          }
          if (next.codebuddyAutoCheckin === true && prev.codebuddyAutoCheckin !== true) {
            void deps.runAccountCheckin?.({ manual: false });
          }
        } catch (error) {
          reportAccountError(deps, 'setAccountAutomation', error);
        }
      })();
      return true;
    }

    if (message.type === 'checkinAccount') {
      void (async () => {
        try {
          await deps.runAccountCheckin?.({
            ...(message.payload.id ? { id: message.payload.id } : {}),
            ...(message.payload.backendId ? { backendId: message.payload.backendId } : {}),
            manual: true,
          });
        } catch (error) {
          reportAccountError(deps, 'checkinAccount', error);
        }
      })();
      return true;
    }

    if (message.type === 'importAccounts') {
      void (async () => {
        const storedSecretKeys: string[] = [];
        try {
          const { entries, warnings } = parseImportedAccountsJson(message.payload.rawJson, message.payload.defaultBackendId);
          if (warnings.some((w) => /invalid slotRaw/iu.test(w))) {
            throw new Error(t('account.invalidSlotJson'));
          }
          if (entries.length === 0) {
            post({ type: 'toast', payload: { level: 'error', text: t('account.importEmpty') } });
            return;
          }
          for (const entry of entries) {
            const rawSlot = entry.antigravitySlotRaw ?? entry.codebuddySlotRaw;
            if (rawSlot) {
              let parsedSlot: unknown;
              try {
                parsedSlot = JSON.parse(rawSlot);
              } catch {
                throw new Error(t('account.invalidSlotJson'));
              }
              if (!parsedSlot || typeof parsedSlot !== 'object' || Array.isArray(parsedSlot)) {
                throw new Error(t('account.invalidSlotJson'));
              }
            }
          }

          const existingAccounts = deps.readAccounts();
          let working = existingAccounts;
          const knownBackendIds = new Set(deps.getProfiles().map((p) => p.id));
          const fallbackBackendId =
            message.payload.defaultBackendId && knownBackendIds.has(message.payload.defaultBackendId)
              ? message.payload.defaultBackendId
              : undefined;
          const pendingSecrets: { readonly id: string; readonly backendId: string; readonly apiKey?: string; readonly usageCookie?: string; readonly slotRaw?: string }[] = [];
          const savedIds: { readonly id: string; readonly backendId: string }[] = [];

          for (const entry of entries) {
            const targetBackendId = knownBackendIds.has(entry.backendId) ? entry.backendId : fallbackBackendId;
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
            savedIds.push({ id: saved.id, backendId: saved.backendId });
            const slotRaw = entry.antigravitySlotRaw ?? entry.codebuddySlotRaw;
            pendingSecrets.push({
              id: saved.id,
              backendId: saved.backendId,
              ...(entry.apiKey ? { apiKey: entry.apiKey } : {}),
              ...(entry.usageCookie ? { usageCookie: entry.usageCookie } : {}),
              ...(slotRaw ? { slotRaw } : {}),
            });
          }
          if (savedIds.length === 0) {
            post({ type: 'toast', payload: { level: 'error', text: t('account.importEmpty') } });
            return;
          }
          await deps.writeSetting(undefined, 'accounts', working);
          try {
            for (const item of pendingSecrets) {
              if (item.apiKey) {
                const key = accountApiKeySecretKey(item.id);
                await platform.secrets.store(key, item.apiKey);
                storedSecretKeys.push(key);
              }
              if (item.usageCookie) {
                const key = accountCookieSecretKey(item.id);
                await platform.secrets.store(key, item.usageCookie);
                storedSecretKeys.push(key);
              }
              if (item.slotRaw) {
                const key = accountSlotSecretKey(item.id);
                await platform.secrets.store(key, item.slotRaw);
                storedSecretKeys.push(key);
              }
            }
          } catch (secretError) {
            await Promise.all(storedSecretKeys.map((k) => platform.secrets.delete(k).catch(() => undefined)));
            await deps
              .writeSetting(undefined, 'accounts', existingAccounts.length > 0 ? existingAccounts : undefined)
              .catch(() => undefined);
            throw secretError;
          }
          for (const { id, backendId } of savedIds) {
            deps.bumpAccountRevision(backendId, id);
          }
          await Promise.all(
            savedIds.map(({ id, backendId }) =>
              deps.inspectOneAccount(
                backendId,
                id,
                working.find((a) => a.id === id),
                false,
              ),
            ),
          );
          deps.pushAccounts();
          post({ type: 'toast', payload: { level: 'info', text: t('account.imported', savedIds.length) } });
        } catch (error) {
          const msg = describeFetchError(error);
          deps.log?.(`导入账号失败：${msg}`);
          post({ type: 'toast', payload: { level: 'error', text: t('account.importFailed', msg) } });
        }
      })();
      return true;
    }

    if (message.type === 'exportAccounts') {
      void (async () => {
        try {
          const { requestId, includeSecrets, backendId } = message.payload;
          const all = deps.readAccounts().filter((a) => !backendId || a.backendId === backendId);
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
            const identity = deps.accountInspections.get(acc.id)?.identity;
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
        } catch (error) {
          reportAccountError(deps, 'exportAccounts', error);
        }
      })();
      return true;
    }

    if (message.type === 'loginAccount') {
      void (async () => {
        try {
          const { id, backendId: requestedBackend } = message.payload;
          const configured = deps.readAccounts();
          const foundAccount = isSystemAccountId(id) ? undefined : configured.find((a) => a.id === id);
          const backendId =
            foundAccount?.backendId ??
            (isSystemAccountId(id) ? id.slice('system:'.length) : requestedBackend?.trim() ?? '');
          const profile = deps.getProfiles().find((p) => p.id === backendId);
          if (!profile) {
            post({ type: 'toast', payload: { level: 'error', text: t('account.backendUnknown') } });
            return;
          }
          if (isSystemAccountId(id)) {
            await deps.setSystemAccountHidden?.(id, false);
          }
          if (profile.kind === 'dsh') {
            if (isSystemAccountId(id)) {
              const dshManaged = deps.getManagedBackend(profile.id) ?? deps.getAllManagedForBackend(profile.id)[0];
              if (dshManaged) {
                await dshManaged.backend.controller.configureApiKey();
              } else if (deps.getActive()?.backend.profile.id === profile.id) {
                await deps.executeCommand('configureApiKey');
              } else {
                await deps.activateBackend(profile.id, false);
                await deps.getManagedBackend(profile.id)?.backend.controller.configureApiKey();
              }
              await deps.inspectOneAccount(profile.id, id, undefined, false);
              deps.pushAccounts();
            } else {
              post({ type: 'toast', payload: { level: 'info', text: t('account.dshCustomKeyHint') } });
            }
            return;
          }
          const prevOwner = deps.currentSlotOwner(profile.id);
          await deps.accountAuthFlow.startLogin({
            backendId: profile.id,
            backendName: profile.name,
            accountId: id,
            ...(foundAccount ? { account: foundAccount } : {}),
            ...(profile.kind === 'acp' ? { acpCommand: profile.command } : {}),
            ...(prevOwner ? { previousActiveAccountId: prevOwner } : {}),
            validAccountIds: new Set(configured.map((a) => a.id)),
          });
        } catch (error) {
          reportAccountError(deps, 'loginAccount', error);
        }
      })();
      return true;
    }

    if (message.type === 'cancelAccountLogin') {
      deps.accountAuthFlow.cancel(message.payload.id, { dismiss: message.payload.dismiss === true });
      return true;
    }

    if (message.type === 'submitAccountLoginCode') {
      if (!deps.accountAuthFlow.submitAuthCode(message.payload.id, message.payload.code)) {
        post({ type: 'toast', payload: { level: 'error', text: t('account.loginCodeNotAccepted') } });
      }
      return true;
    }

    if (message.type === 'checkAccountLogin') {
      void (async () => {
        try {
          const result = await deps.accountAuthFlow.checkNow(message.payload.id);
          if (result === 'inactive') {
            const id = message.payload.id;
            const foundAccount = id && !isSystemAccountId(id) ? deps.readAccounts().find((a) => a.id === id) : undefined;
            const backendId =
              foundAccount?.backendId ?? (id && isSystemAccountId(id) ? id.slice('system:'.length) : undefined);
            await deps.refreshAccountInspections({
              ...(backendId ? { backendId } : {}),
              includeQuota: true,
            });
          }
        } catch (error) {
          reportAccountError(deps, 'checkAccountLogin', error);
        }
      })();
      return true;
    }

    if (message.type === 'logoutAccount') {
      void (async () => {
        try {
          const id = message.payload.id;
          const foundAccount = isSystemAccountId(id) ? undefined : deps.readAccounts().find((a) => a.id === id);
          const backendId = foundAccount?.backendId ?? (isSystemAccountId(id) ? id.slice('system:'.length) : '');
          if (!backendId) return;
          if (await isAccountReferencedByRunningBackend(deps, backendId, id)) {
            post({ type: 'toast', payload: { level: 'error', text: t('account.logoutWhileRunning') } });
            return;
          }
          deps.accountAuthFlow.cancel(id);
          const isCodebuddySlotOwner =
            backendId.toLowerCase() === 'codebuddy' && deps.currentSlotOwner(backendId) === id;
          if (isCodebuddySlotOwner) {
            await clearCodebuddyDiskAuth(deps.processEnv());
            deps.setLastActiveCodebuddyAccountId(undefined);
          }
          await clearAccountCredentials({
            backendId,
            accountId: id,
            storageRoot,
            baseEnv: deps.processEnv(),
            secrets: platform.secrets,
            clearDiskAuth: isCodebuddySlotOwner,
          });
          deps.accountInspections.delete(id);
          await deps.clearAccountCheckinRecord?.(id);
          clearAccountQuotaCacheForAccount(deps, backendId, id);
          deps.bumpAccountRevision(backendId, id);
          await deps.inspectOneAccount(backendId, id, foundAccount, false);
          deps.pushAccounts();
          deps.syncManagedBackendsForChannelChange(backendId);
          post({ type: 'toast', payload: { level: 'info', text: t('account.loggedOut') } });
        } catch (error) {
          reportAccountError(deps, 'logoutAccount', error);
        }
      })();
      return true;
    }

    if (message.type === 'refreshAccounts') {
      void deps
        .refreshAccountInspections({
          ...(message.payload.backendId ? { backendId: message.payload.backendId } : {}),
          includeQuota: message.payload.includeQuota !== false,
        })
        .catch((error) => reportAccountError(deps, 'refreshAccounts', error));
      return true;
    }

    if (message.type === 'setBackendChannel') {
      void runSetBackendChannel(deps, message.payload).catch((error) =>
        reportAccountError(deps, 'setBackendChannel', error),
      );
      return true;
    }

    if (message.type === 'upsertSceneProfile') {
      void (async () => {
        try {
          const { state: nextState, profile: saved } = upsertSceneProfile(
            deps.readSceneProfiles(),
            message.payload,
          );
          await deps.saveSceneProfiles(nextState);
          deps.pushAccounts();
          post({ type: 'toast', payload: { level: 'info', text: t('profile.saved', saved.name) } });
        } catch (error) {
          reportAccountError(deps, 'upsertSceneProfile', error);
        }
      })();
      return true;
    }

    if (message.type === 'captureSceneProfile') {
      void (async () => {
        try {
          const payload = message.payload;
          const entries: SceneProfileBackendEntry[] = [];
          for (const profile of deps.getProfiles()) {
            const channel: BackendChannelBinding =
              deps.channelFor?.(profile.id) ??
              deps.readBackendChannels()[profile.id] ?? {
                mode: 'official',
                accountId: systemAccountId(profile.id),
              };
            const managed = deps.getManagedBackend(profile.id) ?? deps.getAllManagedForBackend(profile.id)[0];
            const currentModel = managed?.backend.controller.modelState().current;
            entries.push({
              backendId: profile.id,
              channel,
              ...(currentModel?.model ? { model: currentModel.model } : {}),
              ...(currentModel?.reasoningEffort ? { reasoningEffort: currentModel.reasoningEffort } : {}),
            });
          }

          let privacyMaskingEnabled: boolean | null | undefined;
          if (typeof payload.privacyMaskingEnabled === 'boolean') {
            privacyMaskingEnabled = payload.privacyMaskingEnabled;
          } else if (payload.privacyMaskingEnabled === null) {
            privacyMaskingEnabled = null;
          } else if (payload.includePrivacyState === true) {
            privacyMaskingEnabled = deps.getPrivacyMaskingEnabled?.() ?? false;
          }

          const { state: upsertedState, profile: saved } = upsertSceneProfile(deps.readSceneProfiles(), {
            name: payload.name,
            ...(payload.description !== undefined ? { description: payload.description } : {}),
            ...(payload.icon !== undefined ? { icon: payload.icon } : {}),
            entries,
            ...(privacyMaskingEnabled !== undefined ? { privacyMaskingEnabled } : {}),
          });
          const markedState = markActiveSceneProfile(upsertedState, saved.id);
          await deps.saveSceneProfiles(markedState);
          deps.pushAccounts();
          post({ type: 'toast', payload: { level: 'info', text: t('profile.saved', saved.name) } });
        } catch (error) {
          reportAccountError(deps, 'captureSceneProfile', error);
        }
      })();
      return true;
    }

    if (message.type === 'applySceneProfile') {
      void (async () => {
        try {
          const currentState = deps.readSceneProfiles();
          const target = currentState.items.find((p) => p.id === message.payload.id);
          if (!target) return;

          let nextChannels = deps.readBackendChannels();
          let channelsChanged = false;
          const providers = deps.readProviders();
          const accounts = deps.readAccounts();
          const profiles = deps.getProfiles();
          const protocolGatewayEnabled = deps.readProtocolGatewayEnabled();
          const appliedChannelByBackend = new Map<string, BackendChannelBinding>();
          const skippedRunningIds = new Set<string>();
          const skippedRunningNames: string[] = [];

          for (const entry of target.entries) {
            const backendProfile = profiles.find((p) => p.id === entry.backendId);
            if (!backendProfile) continue;
            const activeRef = deps.activeSessionRefFor(entry.backendId);
            const managedList = deps.getAllManagedForBackend(entry.backendId);
            const isRunning = deps.isPerSessionProcessBackend(entry.backendId) && activeRef.sessionId
              ? (deps.isManagedSessionRunning?.(entry.backendId, activeRef.sessionId) ??
                managedList.some((m) => deps.isBackendRunningTurn(m)))
              : managedList.some((m) => deps.isBackendRunningTurn(m));
            const caps = backendCapabilities(backendProfile);
            let effectiveChannel = entry.channel;
            if (effectiveChannel.mode === 'provider') {
              const targetProviderId = effectiveChannel.providerId;
              const targetProvider = providers.find((p) => p.id === targetProviderId);
              const compatible =
                caps.protocols.kind === 'supported' &&
                Boolean(targetProvider) &&
                isProviderReadyForBackend(targetProvider!, backendProfile, { protocolGatewayEnabled });
              if (!compatible) {
                effectiveChannel = { mode: 'official', accountId: systemAccountId(entry.backendId) };
              }
            } else {
              const accId = effectiveChannel.accountId?.trim();
              if (
                accId &&
                !isSystemAccountId(accId) &&
                !accounts.some((a) => a.id === accId && a.backendId === entry.backendId && !a.disabled)
              ) {
                effectiveChannel = { mode: 'official', accountId: systemAccountId(entry.backendId) };
              }
            }
            // CodeBuddy official 渠道共享全局磁盘 OAuth 槽位，任意会话运行中时跳过以免串槽
            const codebuddyDiskSlotBusy =
              entry.backendId.trim().toLowerCase() === 'codebuddy' &&
              effectiveChannel.mode === 'official' &&
              managedList.some((m) => deps.isBackendRunningTurn(m));
            if (isRunning || codebuddyDiskSlotBusy) {
              skippedRunningIds.add(entry.backendId);
              skippedRunningNames.push(backendProfile.name);
              continue;
            }
            appliedChannelByBackend.set(entry.backendId, effectiveChannel);
            nextChannels = setBackendChannelSetting(nextChannels, entry.backendId, effectiveChannel);
            channelsChanged = true;
            clearQuotaCacheFor(quotaProviderFor(backendProfile));
            deps.bumpAccountRevision(entry.backendId);

            if (activeRef.sessionId) {
              deps.sessionChannels.clearSessionChannel(entry.backendId, activeRef.sessionId);
            }
            if (activeRef.tabKey) {
              deps.sessionChannels.clearDraftTab(activeRef.tabKey);
            }
            if (
              effectiveChannel.mode === 'official' &&
              entry.backendId.trim().toLowerCase() === 'codebuddy'
            ) {
              const targetAccountId = effectiveChannel.accountId ?? systemAccountId(entry.backendId);
              const prevOwner = deps.currentSlotOwner(entry.backendId);
              const sw = await switchCodebuddyCredentialSlot({
                targetAccountId,
                ...(prevOwner ? { previousAccountId: prevOwner } : {}),
                validAccountIds: new Set(accounts.map((a) => a.id)),
                secrets: platform.secrets,
                env: deps.processEnv(),
              });
              if (sw.activated && !sw.usedApiKey) deps.setLastActiveCodebuddyAccountId(targetAccountId);
            }
          }

          if (channelsChanged) {
            await deps.writeSetting(
              undefined,
              'backendChannels',
              Object.keys(nextChannels).length > 0 ? nextChannels : undefined,
            );
          }

          if (target.privacyMaskingEnabled !== undefined) {
            await deps.setPrivacyMaskingEnabled?.(target.privacyMaskingEnabled);
          }

          const markedState = markActiveSceneProfile(currentState, target.id);
          await deps.saveSceneProfiles(markedState);
          deps.syncManagedBackendsForChannelChange();
          // 等待底层过渡队列完成重载，确保 selectModel 发给新控制器而非即将销毁的旧实例
          await deps.enqueueBackendTransition(async () => undefined);

          for (const entry of target.entries) {
            if (!entry.model || skippedRunningIds.has(entry.backendId)) continue;
            const activeNow = deps.getActive();
            const managed =
              (activeNow?.backend.profile.id === entry.backendId ? activeNow : undefined) ??
              deps.getManagedBackend(entry.backendId) ??
              deps.getAllManagedForBackend(entry.backendId)[0];
            if (!managed || deps.isBackendRunningTurn(managed)) continue;
            const appliedChannel = appliedChannelByBackend.get(entry.backendId) ?? entry.channel;
            const isRoutingGroup = entry.model.startsWith('group/');
            if (isRoutingGroup && appliedChannel.mode !== 'provider') continue;
            const modelState = managed.backend.controller.modelState();
            const matchedOption = modelState.options.find((o) => o.model === entry.model);
            const providerId = isRoutingGroup
              ? 'group'
              : appliedChannel.mode === 'provider'
                ? appliedChannel.providerId
                : (matchedOption?.provider ?? modelState.current?.provider);
            if (!providerId) continue;
            await managed.backend.controller
              .handle({
                type: 'selectModel',
                payload: {
                  provider: providerId,
                  model: entry.model,
                  ...(entry.reasoningEffort ? { reasoningEffort: entry.reasoningEffort } : {}),
                },
              })
              .catch((err) => {
                deps.log?.(`场景方案下发模型失败（backend=${entry.backendId}）：${describeFetchError(err)}`);
              });
          }

          deps.pushAccounts();
          deps.pushProviders();
          deps.pushBackends();
          post({ type: 'toast', payload: { level: 'info', text: t('profile.applied', target.name) } });
          if (skippedRunningNames.length > 0) {
            post({
              type: 'toast',
              payload: { level: 'error', text: t('account.sceneRunningSkipped', skippedRunningNames.join(', ')) },
            });
          }
        } catch (error) {
          reportAccountError(deps, 'applySceneProfile', error);
        }
      })();
      return true;
    }

    if (message.type === 'deleteSceneProfile') {
      void (async () => {
        try {
          const currentState = deps.readSceneProfiles();
          const target = currentState.items.find((p) => p.id === message.payload.id);
          const nextState = deleteSceneProfile(currentState, message.payload.id);
          await deps.saveSceneProfiles(nextState);
          deps.pushAccounts();
          if (target) {
            post({ type: 'toast', payload: { level: 'info', text: t('profile.deleted', target.name) } });
          }
        } catch (error) {
          reportAccountError(deps, 'deleteSceneProfile', error);
        }
      })();
      return true;
    }

    return false;
  };
}
