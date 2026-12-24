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
  clearAccountCredentials,
  removeIsolatedAccountData,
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
import { t } from '../../i18n.ts';
import { clearQuotaCacheFor, quotaProviderFor } from '../../quota/provider.ts';
import type { UnifiedTabsModel } from '../../vm/UnifiedTabs.ts';
import type { HostCommandId, HostPlatform } from '../HostPlatform.ts';

export interface AccountManagedEntry {
  readonly backend: RunningBackend;
  boundProviderSignature: string;
}

export interface AccountsHandlersDeps {
  readonly platform: HostPlatform;
  readonly storageRoot: string;
  readonly post: (message: HostToWebview) => void;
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
  readonly bumpAccountRevision: (backendId: string) => void;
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
  readonly setLastActiveAntigravityAccountId: (id: string) => void;
  readonly setLastActiveCodebuddyAccountId: (id: string) => void;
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

export function createAccountsMessageHandler(deps: AccountsHandlersDeps): (message: WebviewToHost) => boolean {
  const { platform, storageRoot, post } = deps;

  return (message: WebviewToHost): boolean => {
    if (message.type === 'upsertAccount') {
      void (async () => {
        const payload = message.payload;
        if (payload.id && isSystemAccountId(payload.id)) {
          await deps.setSystemAccountHidden?.(payload.id, false);
          await deps.saveSystemAccountLabel(payload.id, payload.label);
          if (payload.usageCookie !== undefined) {
            const cleanCookie = payload.usageCookie.trim();
            if (cleanCookie) await platform.secrets.store(accountCookieSecretKey(payload.id), cleanCookie);
            else await platform.secrets.delete(accountCookieSecretKey(payload.id));
            deps.bumpAccountRevision(payload.backendId);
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
          deps.bumpAccountRevision(saved.backendId);
        }
        if (payload.usageCookie !== undefined) {
          const cleanCookie = payload.usageCookie.trim();
          if (cleanCookie) await platform.secrets.store(accountCookieSecretKey(saved.id), cleanCookie);
          else await platform.secrets.delete(accountCookieSecretKey(saved.id));
          deps.bumpAccountRevision(saved.backendId);
        }
        await deps.writeSetting(undefined, 'accounts', nextAccounts.length > 0 ? nextAccounts : undefined);
        if (payload.setActive) {
          const lowerSavedBackend = saved.backendId.toLowerCase();
          const prevOwner = deps.currentSlotOwner(saved.backendId);
          const wasActiveSaved = deps.getActive()?.backend.profile.id === saved.backendId;
          const managedSaved = deps.getManagedBackend(saved.backendId);
          const perSessionSaved = deps.isPerSessionProcessBackend(saved.backendId);
          const savedRunning = managedSaved ? deps.isBackendRunningTurn(managedSaved) : false;
          const blockedByRunningTurn = savedRunning && (!perSessionSaved || lowerSavedBackend === 'codebuddy');
          clearQuotaCacheFor(quotaProviderFor(deps.getProfiles().find((p) => p.id === saved.backendId)));
          const nextBinding: BackendChannelBinding = { mode: 'official', accountId: saved.id };
          if (!blockedByRunningTurn) {
            const activeRef = deps.activeSessionRefFor(saved.backendId);
            const activeSessionRunning =
              perSessionSaved && activeRef.sessionId
                ? (managedSaved?.backend.controller.isSessionRunning?.(activeRef.sessionId) ?? false)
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
                const sw = await switchCodebuddyCredentialSlot({
                  targetAccountId: saved.id,
                  ...(prevOwner ? { previousAccountId: prevOwner } : {}),
                  secrets: platform.secrets,
                  env: deps.processEnv(),
                });
                if (sw.activated) deps.setLastActiveCodebuddyAccountId(saved.id);
              }
              if (managedSaved) {
                managedSaved.boundProviderSignature = deps.boundProviderSignatureFor(saved.backendId);
                if (!activeSessionRunning) {
                  await managedSaved.backend.controller.onSessionChannelChanged?.(activeRef.sessionId);
                }
              }
            } else if (managedSaved || lowerSavedBackend === 'codebuddy') {
              void deps.enqueueBackendTransition(async () => {
                const currentManaged = deps.getManagedBackend(saved.backendId);
                if (currentManaged && deps.isBackendRunningTurn(currentManaged)) {
                  await rollback(currentManaged);
                  return;
                }
                const isStillActive =
                  deps.getActive()?.backend.profile.id === saved.backendId || (!deps.getActive() && wasActiveSaved);
                if (currentManaged) {
                  await deps.stopAndDeleteManagedBackend(saved.backendId);
                }
                if (lowerSavedBackend === 'codebuddy') {
                  const sw = await switchCodebuddyCredentialSlot({
                    targetAccountId: saved.id,
                    ...(prevOwner ? { previousAccountId: prevOwner } : {}),
                    secrets: platform.secrets,
                    env: deps.processEnv(),
                  });
                  if (sw.activated) deps.setLastActiveCodebuddyAccountId(saved.id);
                }
                if (isStillActive) {
                  await deps.activateBackend(saved.backendId, false);
                } else {
                  deps.pushBackends();
                }
              });
            }
          } else {
            post({ type: 'toast', payload: { level: 'error', text: t('account.switchWhileRunning') } });
          }
        }
        if (payload.usageCookie !== undefined) {
          clearQuotaCacheFor(quotaProviderFor(deps.getProfiles().find((p) => p.id === saved.backendId)));
        }
        await deps.inspectOneAccount(saved.backendId, saved.id, saved, false);
        deps.pushAccounts();
        deps.syncManagedBackendsForChannelChange(saved.backendId);
        post({ type: 'toast', payload: { level: 'info', text: t('account.saved', saved.label) } });
      })();
      return true;
    }

    if (message.type === 'deleteAccount') {
      void (async () => {
        const id = message.payload.id;
        if (isSystemAccountId(id)) {
          const backendId = id.slice('system:'.length).trim();
          if (!backendId) return;
          const displayLabel =
            deps.readSystemAccountLabels()[id] ||
            deps.accountInspections.get(id)?.identity ||
            t('account.systemDefault');
          deps.accountAuthFlow.cancel(id);
          await Promise.all([
            platform.secrets.delete(accountApiKeySecretKey(id)),
            platform.secrets.delete(accountCookieSecretKey(id)),
            platform.secrets.delete(accountSlotSecretKey(id)),
          ]);
          await deps.saveSystemAccountLabel(id, '');
          await deps.setSystemAccountHidden?.(id, true);
          deps.accountInspections.delete(id);
          deps.sessionChannels.pruneAccount(backendId, id);
          const currentProfiles = deps.readSceneProfiles();
          const prunedProfiles = pruneDeletedReferencesFromProfiles(currentProfiles, { deletedAccountId: id });
          if (prunedProfiles !== currentProfiles) {
            await deps.saveSceneProfiles(prunedProfiles);
          }
          const remainingForBackend = deps.readAccounts().filter((a) => a.backendId === backendId);
          const currentChannels = deps.readBackendChannels();
          const curBinding = currentChannels[backendId];
          if (
            remainingForBackend.length > 0 &&
            (!curBinding ||
              (curBinding.mode === 'official' && (!curBinding.accountId || curBinding.accountId === id)))
          ) {
            const fallbackAcc = remainingForBackend.find((a) => !a.disabled) ?? remainingForBackend[0]!;
            const nextChannels = setBackendChannelSetting(currentChannels, backendId, {
              mode: 'official',
              accountId: fallbackAcc.id,
            });
            await deps.writeSetting(
              undefined,
              'backendChannels',
              Object.keys(nextChannels).length > 0 ? nextChannels : undefined,
            );
          }
          deps.bumpAccountRevision(backendId);
          deps.pushAccounts();
          deps.syncManagedBackendsForChannelChange(backendId);
          post({ type: 'toast', payload: { level: 'info', text: t('account.deleted', displayLabel) } });
          return;
        }
        const { accounts: nextAccounts, channels: nextChannels, removed } = deleteAccountSetting(
          deps.readAccounts(),
          deps.readBackendChannels(),
          id,
        );
        if (!removed) return;
        deps.accountAuthFlow.cancel(id);
        await removeIsolatedAccountData({
          backendId: removed.backendId,
          accountId: removed.id,
          storageRoot,
          secrets: platform.secrets,
        });
        deps.accountInspections.delete(id);
        deps.sessionChannels.pruneAccount(removed.backendId, removed.id);
        const currentProfiles = deps.readSceneProfiles();
        const prunedProfiles = pruneDeletedReferencesFromProfiles(currentProfiles, { deletedAccountId: removed.id });
        if (prunedProfiles !== currentProfiles) {
          await deps.saveSceneProfiles(prunedProfiles);
        }
        await deps.writeSetting(undefined, 'accounts', nextAccounts.length > 0 ? nextAccounts : undefined);
        await deps.writeSetting(
          undefined,
          'backendChannels',
          Object.keys(nextChannels).length > 0 ? nextChannels : undefined,
        );
        deps.bumpAccountRevision(removed.backendId);
        deps.pushAccounts();
        deps.syncManagedBackendsForChannelChange(removed.backendId);
        post({ type: 'toast', payload: { level: 'info', text: t('account.deleted', removed.label) } });
      })();
      return true;
    }

    if (message.type === 'toggleAccountDisabled') {
      void (async () => {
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
      })();
      return true;
    }

    if (message.type === 'refreshAccount') {
      void (async () => {
        const { id, backendId, includeQuota } = message.payload;
        if (deps.refreshingAccountIds.has(id)) return;
        deps.refreshingAccountIds.add(id);
        deps.pushAccounts();
        try {
          const profile = deps.getProfiles().find((p) => p.id === backendId);
          if (profile) clearQuotaCacheFor(quotaProviderFor(profile));
          const acc = isSystemAccountId(id) ? undefined : deps.readAccounts().find((a) => a.id === id);
          await deps.inspectOneAccount(backendId, id, acc, includeQuota !== false);
        } finally {
          deps.refreshingAccountIds.delete(id);
          deps.pushAccounts();
        }
        if (includeQuota !== false) {
          await deps.evaluateAutoSwitch(backendId);
        }
      })();
      return true;
    }

    if (message.type === 'setAccountAutomation') {
      void (async () => {
        const patch = message.payload;
        const next: AccountAutomationConfig = {
          ...deps.getAccountAutomation(),
          ...(patch.autoSwitchEnabled !== undefined ? { autoSwitchEnabled: patch.autoSwitchEnabled } : {}),
          ...(patch.autoSwitchThresholdPercent !== undefined
            ? { autoSwitchThresholdPercent: patch.autoSwitchThresholdPercent }
            : {}),
          ...(patch.autoSwitchStrategy !== undefined ? { autoSwitchStrategy: patch.autoSwitchStrategy } : {}),
          ...(patch.cacheStickySession !== undefined ? { cacheStickySession: patch.cacheStickySession } : {}),
          ...(patch.autoRefreshIntervalMin !== undefined
            ? { autoRefreshIntervalMin: patch.autoRefreshIntervalMin }
            : {}),
        };
        await deps.persistAccountAutomation(next);
        deps.syncAccountAutoRefreshTimer();
        deps.pushAccounts();
        if (next.autoSwitchEnabled) {
          await deps.evaluateAutoSwitch();
        }
      })();
      return true;
    }

    if (message.type === 'importAccounts') {
      void (async () => {
        try {
          const { entries } = parseImportedAccountsJson(message.payload.rawJson, message.payload.defaultBackendId);
          if (entries.length === 0) {
            post({ type: 'toast', payload: { level: 'error', text: t('account.importEmpty') } });
            return;
          }
          let working = deps.readAccounts();
          const knownBackendIds = new Set(deps.getProfiles().map((p) => p.id));
          const fallbackBackendId =
            message.payload.defaultBackendId && knownBackendIds.has(message.payload.defaultBackendId)
              ? message.payload.defaultBackendId
              : undefined;
          const affectedBackends = new Set<string>();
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
          await deps.writeSetting(undefined, 'accounts', working);
          for (const bid of affectedBackends) deps.bumpAccountRevision(bid);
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
          const msg = error instanceof Error ? error.message : String(error);
          post({ type: 'toast', payload: { level: 'error', text: t('account.importFailed', msg) } });
        }
      })();
      return true;
    }

    if (message.type === 'exportAccounts') {
      void (async () => {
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
      })();
      return true;
    }

    if (message.type === 'loginAccount') {
      void (async () => {
        const { id, backendId: requestedBackend } = message.payload;
        const configured = deps.readAccounts();
        const foundAccount = isSystemAccountId(id) ? undefined : configured.find((a) => a.id === id);
        const backendId =
          foundAccount?.backendId ??
          (isSystemAccountId(id) ? id.slice('system:'.length) : requestedBackend?.trim() ?? '');
        const profile = deps.getProfiles().find((p) => p.id === backendId);
        if (!profile) return;
        if (isSystemAccountId(id)) {
          await deps.setSystemAccountHidden?.(id, false);
        }
        if (profile.kind === 'dsh') {
          if (isSystemAccountId(id)) {
            await deps.executeCommand('configureApiKey');
            await deps.inspectOneAccount(profile.id, id, undefined, false);
            deps.pushAccounts();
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
        });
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

    if (message.type === 'logoutAccount') {
      void (async () => {
        const id = message.payload.id;
        const foundAccount = isSystemAccountId(id) ? undefined : deps.readAccounts().find((a) => a.id === id);
        const backendId = foundAccount?.backendId ?? (isSystemAccountId(id) ? id.slice('system:'.length) : '');
        if (!backendId) return;
        deps.accountAuthFlow.cancel(id);
        await clearAccountCredentials({
          backendId,
          accountId: id,
          storageRoot,
          baseEnv: deps.processEnv(),
          secrets: platform.secrets,
        });
        deps.accountInspections.delete(id);
        clearQuotaCacheFor(quotaProviderFor(deps.getProfiles().find((p) => p.id === backendId)));
        deps.bumpAccountRevision(backendId);
        await deps.inspectOneAccount(backendId, id, foundAccount, false);
        deps.pushAccounts();
        deps.syncManagedBackendsForChannelChange(backendId);
        post({ type: 'toast', payload: { level: 'info', text: t('account.loggedOut') } });
      })();
      return true;
    }

    if (message.type === 'refreshAccounts') {
      void deps.refreshAccountInspections({
        ...(message.payload.backendId ? { backendId: message.payload.backendId } : {}),
        includeQuota: message.payload.includeQuota !== false,
      });
      return true;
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
        const profile = deps.getProfiles().find((p) => p.id === backendId);
        if (!profile) return;
        const isSessionScope = scope === 'session';
        const managedList = deps.getAllManagedForBackend(backendId);
        const curTab = deps.unifiedTabs.current;
        const active = deps.getActive();
        const targetSessionId =
          requestedSessionId?.trim() ||
          (curTab?.backendId === backendId
            ? curTab.sessionId
            : active?.backend.profile.id === backendId
              ? active.backend.controller.peekSnapshot?.().session.id
              : undefined);
        const targetTabKey =
          requestedTabKey?.trim() || (curTab?.backendId === backendId ? curTab.key : undefined);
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
          const targetRunning = managedList.some((entry) =>
            entry.backend.controller.isSessionRunning
              ? entry.backend.controller.isSessionRunning(targetSessionId)
              : deps.isBackendRunningTurn(entry),
          );
          if (targetRunning) {
            post({ type: 'toast', payload: { level: 'error', text: t('account.switchWhileRunning') } });
            return;
          }
          if (lowerBackend === 'codebuddy' && mode === 'official' && managedList.some((entry) => deps.isBackendRunningTurn(entry))) {
            post({ type: 'toast', payload: { level: 'error', text: t('account.switchWhileRunning') } });
            return;
          }
        } else if (isSessionScope) {
          if (
            checkTargetSessionRunning() ||
            (lowerBackend === 'codebuddy' && mode === 'official' && managedList.some((entry) => deps.isBackendRunningTurn(entry)))
          ) {
            post({ type: 'toast', payload: { level: 'error', text: t('account.switchWhileRunning') } });
            return;
          }
        } else if (managedList.some((entry) => deps.isBackendRunningTurn(entry))) {
          post({ type: 'toast', payload: { level: 'error', text: t('account.switchWhileRunning') } });
          return;
        }

        const caps = backendCapabilities(profile);
        const wasActiveBackend = active?.backend.profile.id === backendId;
        const prevOwner = mode === 'official' ? deps.currentSlotOwner(backendId) : undefined;
        let nextBinding: BackendChannelBinding;
        if (mode === 'provider') {
          if (caps.protocols.kind !== 'supported') {
            post({ type: 'toast', payload: { level: 'error', text: t('account.providerUnsupported', profile.name) } });
            return;
          }
          const providers = deps.readProviders();
          const target = providers.find((p) => p.id === providerId);
          if (!target) {
            post({ type: 'toast', payload: { level: 'error', text: t('account.providerMissing') } });
            return;
          }
          const ready = isProviderReadyForBackend(target, profile, {
            protocolGatewayEnabled: deps.readProtocolGatewayEnabled(),
          });
          if (!ready) {
            post({ type: 'toast', payload: { level: 'error', text: t('account.providerIncompatible', target.name, profile.name) } });
            return;
          }
          nextBinding = { mode: 'provider', providerId: target.id };
        } else {
          const targetAccountId = accountId?.trim() || systemAccountId(backendId);
          if (isSystemAccountId(targetAccountId) && deps.readHiddenSystemAccounts?.().has(targetAccountId)) {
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
            const sw = await switchCodebuddyCredentialSlot({
              targetAccountId,
              ...(prevOwner ? { previousAccountId: prevOwner } : {}),
              secrets: platform.secrets,
              env: deps.processEnv(),
            });
            if (sw.activated) deps.setLastActiveCodebuddyAccountId(targetAccountId);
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
        if (isSessionScope && !perSessionProcess) {
          deps.pinManagedEntryChannel?.(backendId, prevDefaultChannel);
          // 切单个会话/空白标签前，将其他沿用旧默认渠道的打开标签显式固定到原账号，避免热进程与有效渠道失配
          for (const tab of deps.unifiedTabs.items) {
            if (tab.backendId !== backendId) continue;
            if (ref.sessionId && tab.sessionId === ref.sessionId) continue;
            if (!ref.sessionId && ref.tabKey && tab.key === ref.tabKey) continue;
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
          if (isSessionScope && !needsSlotSwitch && deps.switchSessionToChannel) {
            if (shouldSwitchControllerNow) {
              const targetWorkspace = curTabMatches ? (curTab?.worktreePath ?? curTab?.projectPath) : undefined;
              // 先让热池切换完成并切到目标账号进程，再广播 accounts/backends，避免前端在旧进程上过早触发 quota 探测
              await deps.switchSessionToChannel(backendId, nextBinding, {
                ...(ref.sessionId ? { targetSessionId: ref.sessionId } : { openBlank: true }),
                ...(targetWorkspace ? { workspacePath: targetWorkspace } : {}),
              });
            }
            deps.pushAccounts();
            deps.pushProviders();
            deps.pushBackends();
          } else if (existingManaged || needsSlotSwitch) {
            deps.pushAccounts();
            deps.pushProviders();
            deps.pushBackends();
            void deps.enqueueBackendTransition(async () => {
              const currentManaged = deps.getManagedBackend(backendId);
              if (currentManaged && deps.isBackendRunningTurn(currentManaged)) {
                await rollback(currentManaged);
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
      })();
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
          const msg = error instanceof Error ? error.message : String(error);
          post({ type: 'toast', payload: { level: 'error', text: msg } });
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
          const msg = error instanceof Error ? error.message : String(error);
          post({ type: 'toast', payload: { level: 'error', text: msg } });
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

          for (const entry of target.entries) {
            const backendProfile = profiles.find((p) => p.id === entry.backendId);
            if (!backendProfile) continue;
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
                !accounts.some((a) => a.id === accId && a.backendId === entry.backendId)
              ) {
                effectiveChannel = { mode: 'official', accountId: systemAccountId(entry.backendId) };
              }
            }
            appliedChannelByBackend.set(entry.backendId, effectiveChannel);
            nextChannels = setBackendChannelSetting(nextChannels, entry.backendId, effectiveChannel);
            channelsChanged = true;

            const activeRef = deps.activeSessionRefFor(entry.backendId);
            const managedList = deps.getAllManagedForBackend(entry.backendId);
            const sessionRunning = activeRef.sessionId
              ? (deps.isManagedSessionRunning?.(entry.backendId, activeRef.sessionId) ??
                managedList.some((m) => deps.isBackendRunningTurn(m)))
              : managedList.some((m) => deps.isBackendRunningTurn(m));
            if (!sessionRunning) {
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
                  secrets: platform.secrets,
                  env: deps.processEnv(),
                });
                if (sw.activated) deps.setLastActiveCodebuddyAccountId(targetAccountId);
              }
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

          for (const entry of target.entries) {
            if (!entry.model) continue;
            const managed = deps.getManagedBackend(entry.backendId) ?? deps.getAllManagedForBackend(entry.backendId)[0];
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
              .catch(() => undefined);
          }

          deps.pushAccounts();
          deps.pushProviders();
          deps.pushBackends();
          post({ type: 'toast', payload: { level: 'info', text: t('profile.applied', target.name) } });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          post({ type: 'toast', payload: { level: 'error', text: msg } });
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
          const msg = error instanceof Error ? error.message : String(error);
          post({ type: 'toast', payload: { level: 'error', text: msg } });
        }
      })();
      return true;
    }

    return false;
  };
}
