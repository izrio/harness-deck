import type {
  AccountAutomationConfig,
  AccountConfig,
  BackendChannelBinding,
  HostToWebview,
  ProviderConfig,
  WebviewToHost,
} from '@harness-deck/shared';
import type { AccountInspectionResult } from '../../accounts/AccountInspector.ts';
import {
  antigravityQuotaEnvForAccount,
  antigravityTokensSameAccount,
  ensureAntigravityIsolatedTokenHydrated,
  isAntigravityTokenUsable,
  isNotOlderAntigravityToken,
  prepareAccountLaunchPatch,
  readAntigravityDiskTokenRaw,
  readAntigravityPrimaryTokenRaw,
  readCodebuddyDiskAuthSnapshot,
  syncActiveAntigravitySlotFromDisk,
} from '../../accounts/AccountIsolation.ts';
import {
  accountSlotSecretKey,
  activeOfficialAccountId,
  isSystemAccountId,
  systemAccountId,
} from '../../accounts/AccountStore.ts';
import type { BackendProfile } from '../../backend/types.ts';
import { t } from '../../i18n.ts';
import {
  clearQuotaCacheFor,
  queryAntigravityQuota,
  queryClaudeQuota,
  queryCodebuddyQuota,
  quotaProviderFor,
  type QuotaServiceOptions,
} from '../../quota/provider.ts';
import type { HostPlatform } from '../HostPlatform.ts';

export interface QuotaModuleDeps {
  readonly platform: HostPlatform;
  readonly storageRoot: string;
  readonly post: (message: HostToWebview) => void;
  readonly log: (line: string) => void;
  readonly isQuotaFetchEnabled: () => boolean;
  readonly getActiveProfile: () => BackendProfile | undefined;
  readonly getTargetBackendId: () => string;
  readonly getProfiles: () => readonly BackendProfile[];
  readonly effectiveProviderFor: (backendId: string) => ProviderConfig | undefined;
  readonly waitForSwitching: () => Promise<unknown>;
  readonly activeOfficialAccountIdForSession: (backendId: string) => string | undefined;
  readonly readBackendChannels: () => Readonly<Record<string, BackendChannelBinding>>;
  readonly readProviders: () => readonly ProviderConfig[];
  readonly readAccounts: () => readonly AccountConfig[];
  readonly processEnv: (extra?: Readonly<Record<string, string | undefined>>) => Record<string, string | undefined>;
  readonly getLastActiveAntigravityAccountId: () => string | undefined;
  readonly getLastActiveCodebuddyAccountId: () => string | undefined;
  readonly resolveAntigravityCliCommand: (profile: BackendProfile | undefined) => Promise<string | undefined>;
  readonly accountInspections: Map<string, AccountInspectionResult & { readonly checkedAt: number }>;
  readonly lastQuotaFailureLog: Map<string, string>;
  readonly pushAccounts: () => void;
  readonly getAccountAutomation: () => AccountAutomationConfig;
  readonly evaluateAutoSwitch: (backendId: string) => Promise<void>;
  readonly runAntigravityUsageCli?: QuotaServiceOptions['runCliUsage'];
}

export function createQuotaHandler(deps: QuotaModuleDeps): (message: Extract<WebviewToHost, { type: 'fetchQuota' }>) => void {
  const { platform, post, log } = deps;

  return (message) => {
    const { requestId, force } = message.payload;
    void (async () => {
      if (!deps.isQuotaFetchEnabled()) {
        post({ type: 'quotaFetched', payload: { requestId, error: t('usage.unavailable') } });
        return;
      }

      const resolveTarget = () => {
        const activeProfile = deps.getActiveProfile();
        const backendId = activeProfile?.id ?? deps.getTargetBackendId();
        const profile = activeProfile ?? deps.getProfiles().find((p) => p.id === backendId);
        const providerId = quotaProviderFor(profile);
        return { backendId, profile, providerId };
      };

      let { backendId, profile, providerId } = resolveTarget();
      if (!providerId || (providerId !== 'antigravity' && deps.effectiveProviderFor(backendId))) {
        post({ type: 'quotaFetched', payload: { requestId, error: t('usage.unavailable') } });
        return;
      }

      if (providerId === 'antigravity' || providerId === 'codebuddy') {
        await deps.waitForSwitching().catch(() => undefined);
        if (!deps.isQuotaFetchEnabled()) {
          post({ type: 'quotaFetched', payload: { requestId, error: t('usage.unavailable') } });
          return;
        }
        ({ backendId, profile, providerId } = resolveTarget());
        if (!providerId || (providerId !== 'antigravity' && deps.effectiveProviderFor(backendId))) {
          post({ type: 'quotaFetched', payload: { requestId, error: t('usage.unavailable') } });
          return;
        }
      }

      if (force) {
        clearQuotaCacheFor(providerId);
      }

      try {
        const activeAccId =
          deps.activeOfficialAccountIdForSession(backendId) ??
          activeOfficialAccountId(backendId, deps.readBackendChannels(), deps.readProviders(), deps.readAccounts()) ??
          systemAccountId(backendId);
        const accCfg = isSystemAccountId(activeAccId)
          ? undefined
          : deps.readAccounts().find((a) => a.id === activeAccId);

        let antigravityRawToken: string | undefined;
        let antigravityDiskMatchedSlot = false;
        let staleSystemSlotReplaced = false;
        let canUseAntigravityCli = false;
        let antigravityQuotaEnv: Record<string, string | undefined> | undefined;

        if (providerId === 'antigravity') {
          const envNow = deps.processEnv();
          const quotaEnv = antigravityQuotaEnvForAccount(envNow, deps.storageRoot, backendId, activeAccId);
          antigravityQuotaEnv = quotaEnv;
          const storedSlot = (await platform.secrets.get(accountSlotSecretKey(activeAccId)))?.trim();
          if (!isSystemAccountId(activeAccId)) {
            const hydrated = (
              await ensureAntigravityIsolatedTokenHydrated({
                storageRoot: deps.storageRoot,
                backendId,
                accountId: activeAccId,
                secrets: platform.secrets,
              })
            )?.trim();
            const diskPrimary = (await readAntigravityPrimaryTokenRaw(quotaEnv))?.trim();
            antigravityRawToken = diskPrimary ?? hydrated ?? storedSlot;
            if (!antigravityRawToken) {
              post({ type: 'quotaFetched', payload: { requestId, error: t('usage.unavailable') } });
              return;
            }
            antigravityDiskMatchedSlot = Boolean(diskPrimary && storedSlot && antigravityTokensSameAccount(storedSlot, diskPrimary));
            canUseAntigravityCli = true;
          } else {
            const diskPrimary = (await readAntigravityPrimaryTokenRaw(quotaEnv))?.trim();
            const diskCandidate =
              diskPrimary && isAntigravityTokenUsable(diskPrimary)
                ? diskPrimary
                : ((await readAntigravityDiskTokenRaw(quotaEnv))?.trim() ?? diskPrimary);
            let diskBelongsToCustomAccount = false;
            if (diskCandidate) {
              const otherAccounts = deps.readAccounts().filter((a) => a.backendId === backendId);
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
                !isAntigravityTokenUsable(storedSlot) &&
                diskCandidate &&
                isAntigravityTokenUsable(diskCandidate) &&
                !diskBelongsToCustomAccount
              ) {
                antigravityRawToken = diskCandidate;
                antigravityDiskMatchedSlot = true;
                staleSystemSlotReplaced = true;
              } else {
                antigravityRawToken = storedSlot;
              }
              canUseAntigravityCli = !diskBelongsToCustomAccount;
            } else {
              canUseAntigravityCli = !diskBelongsToCustomAccount;
            }
          }
        }

        const accPatch = await prepareAccountLaunchPatch({
          backendId,
          accountId: activeAccId,
          ...(accCfg ? { account: accCfg } : {}),
          storageRoot: deps.storageRoot,
          baseEnv: deps.processEnv(),
          secrets: platform.secrets,
          activateSlot: false,
        });

        let codebuddyRawToken: string | undefined;
        if (providerId === 'codebuddy') {
          const lastActiveCodebuddyAccountId = deps.getLastActiveCodebuddyAccountId();
          if (!isSystemAccountId(activeAccId) && accPatch.env.CODEBUDDY_API_KEY?.trim()) {
            codebuddyRawToken = '';
          } else {
            const slotKey = accountSlotSecretKey(activeAccId);
            const storedSlot = (await platform.secrets.get(slotKey))?.trim();
            const canReadDisk = isSystemAccountId(activeAccId)
              ? !lastActiveCodebuddyAccountId || lastActiveCodebuddyAccountId === activeAccId
              : lastActiveCodebuddyAccountId === activeAccId && Boolean(storedSlot);
            let resolvedSlot = storedSlot;
            if (canReadDisk) {
              const diskRaw = (await readCodebuddyDiskAuthSnapshot(deps.processEnv()))?.trim();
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
          providerId === 'antigravity' && canUseAntigravityCli ? await deps.resolveAntigravityCliCommand(profile) : undefined;
        const debugReasons: string[] = [];
        const rawTokenJson =
          providerId === 'antigravity'
            ? antigravityRawToken
            : providerId === 'codebuddy'
              ? codebuddyRawToken
              : undefined;

        const quota = await query({
          env: providerId === 'antigravity' && antigravityQuotaEnv ? antigravityQuotaEnv : accPatch.env,
          getHttpProxy: () => platform.settings.getHttpProxy(),
          ...(rawTokenJson !== undefined ? { rawTokenJson } : {}),
          ...(antigravityCliCommand ? { cliCommand: antigravityCliCommand } : {}),
          ...(providerId === 'antigravity' && deps.runAntigravityUsageCli
            ? { runCliUsage: deps.runAntigravityUsageCli }
            : {}),
          onDebug: (detail) => {
            debugReasons.push(detail);
          },
        });

        post(
          quota
            ? { type: 'quotaFetched', payload: { requestId, quota } }
            : { type: 'quotaFetched', payload: { requestId, error: t('usage.unavailable') } },
        );

        const failureKey = `${backendId}:${activeAccId}`;
        if (quota) {
          deps.lastQuotaFailureLog.delete(failureKey);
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
                env: antigravityQuotaEnv ?? accPatch.env,
              }).catch(() => undefined);
            }
          }
          const prev = deps.accountInspections.get(activeAccId);
          deps.accountInspections.set(activeAccId, {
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
            deps.pushAccounts();
          }
          if (deps.getAccountAutomation().autoSwitchEnabled) {
            void deps.evaluateAutoSwitch(backendId);
          }
        } else {
          const reasonText = debugReasons.length > 0 ? debugReasons.join('; ') : 'unavailable';
          const traceEnabled = platform.settings.get<boolean>('backendTrace', false);
          const hasRuntimeFailure = debugReasons.some(
            (r) => r !== 'disk-token-missing' && r !== 'credentials-missing',
          );
          if (traceEnabled || (hasRuntimeFailure && deps.lastQuotaFailureLog.get(failureKey) !== reasonText)) {
            if (hasRuntimeFailure) {
              deps.lastQuotaFailureLog.set(failureKey, reasonText);
            }
            log(`订阅额度暂不可用（backend=${backendId}，provider=${providerId}，account=${activeAccId}，reason=${reasonText}）`);
          }
        }
      } catch (error) {
        if (platform.settings.get<boolean>('backendTrace', false)) {
          log(`订阅额度查询异常（backend=${backendId}）：${error instanceof Error ? error.message : String(error)}`);
        }
        post({ type: 'quotaFetched', payload: { requestId, error: t('usage.unavailable') } });
      }
    })();
  };
}
