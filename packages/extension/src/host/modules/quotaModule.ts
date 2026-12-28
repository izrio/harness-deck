import { homedir } from 'node:os';
import { join } from 'node:path';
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
  codebuddySnapshotsSameAccount,
  ensureAntigravityIsolatedTokenHydrated,
  isAntigravityTokenUsable,
  isNotOlderAntigravityToken,
  isNotOlderCodebuddySnapshot,
  prepareAccountLaunchPatch,
  readAntigravityDiskTokenRaw,
  readAntigravityPrimaryTokenRaw,
  readCodebuddyDiskAuthSnapshot,
  syncActiveAntigravitySlotFromDisk,
  SYSTEM_ANTIGRAVITY_LOGGED_OUT_SECRET_KEY,
} from '../../accounts/AccountIsolation.ts';
import {
  accountSlotSecretKey,
  activeOfficialAccountId,
  isSystemAccountId,
  systemAccountId,
} from '../../accounts/AccountStore.ts';
import type { BackendProfile } from '../../backend/types.ts';
import { t } from '../../i18n.ts';
import { describeFetchError } from '../../providers/proxyFetch.ts';
import {
  clearAntigravityQuotaCache,
} from '../../quota/antigravity.ts';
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
  readonly getActiveCodebuddyLoginAccountId?: () => string | undefined;
  readonly getAccountRevision?: (backendId: string, accountId?: string) => number;
  readonly isAccountActiveOrKnown?: (backendId: string, accountId: string) => boolean;
  readonly resolveAntigravityCliCommand: (profile: BackendProfile | undefined) => Promise<string | undefined>;
  readonly accountInspections: Map<string, AccountInspectionResult & { readonly checkedAt: number }>;
  readonly lastQuotaFailureLog: Map<string, string>;
  readonly pushAccounts: () => void;
  readonly getAccountAutomation: () => AccountAutomationConfig;
  readonly evaluateAutoSwitch: (backendId: string) => Promise<void>;
  readonly runAntigravityUsageCli?: QuotaServiceOptions['runCliUsage'];
  readonly fetchImpl?: QuotaServiceOptions['fetchImpl'];
}

export function createQuotaHandler(deps: QuotaModuleDeps): (message: Extract<WebviewToHost, { type: 'fetchQuota' }>) => void {
  const { platform, post, log } = deps;

  return (message) => {
    const { requestId, force, backendId: requestedBackendId, accountId: requestedAccountId } = message.payload;
    void (async () => {
      if (!deps.isQuotaFetchEnabled()) {
        post({ type: 'quotaFetched', payload: { requestId, error: t('usage.unavailable') } });
        return;
      }

      const resolveTarget = () => {
        const activeProfile = deps.getActiveProfile();
        const explicitBackendId = requestedBackendId?.trim();
        const backendId = explicitBackendId || activeProfile?.id || deps.getTargetBackendId();
        const profile =
          (explicitBackendId ? deps.getProfiles().find((p) => p.id === explicitBackendId) : undefined) ??
          (activeProfile?.id === backendId ? activeProfile : undefined) ??
          deps.getProfiles().find((p) => p.id === backendId);
        const providerId = quotaProviderFor(profile);
        return { backendId, profile, providerId };
      };

      let { backendId, profile, providerId } = resolveTarget();
      const explicitAccId = requestedAccountId?.trim() || undefined;
      if (!providerId || (providerId !== 'antigravity' && !explicitAccId && deps.effectiveProviderFor(backendId))) {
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
        if (!providerId || (providerId !== 'antigravity' && !explicitAccId && deps.effectiveProviderFor(backendId))) {
          post({ type: 'quotaFetched', payload: { requestId, error: t('usage.unavailable') } });
          return;
        }
      }

      if (force && providerId !== 'antigravity') {
        clearQuotaCacheFor(providerId);
      }

      try {
        const activeAccId =
          explicitAccId ??
          deps.activeOfficialAccountIdForSession(backendId) ??
          activeOfficialAccountId(backendId, deps.readBackendChannels(), deps.readProviders(), deps.readAccounts()) ??
          systemAccountId(backendId);
        const revisionBefore = deps.getAccountRevision?.(backendId, activeAccId);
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
          if (force) {
            // 仅清除当前账号对应的 `.gemini` 缓存条目，不清空其他账号的热缓存，也不递增全局代次作废并发中的查询
            const targetGeminiDir = join(quotaEnv.HOME ?? quotaEnv.USERPROFILE ?? homedir(), '.gemini');
            clearAntigravityQuotaCache(targetGeminiDir);
          }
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
            // L1 目录隔离后自定义账号拥有独立的 `<storageRoot>/accounts/antigravity/<id>/.gemini`，
            // 不再覆写 `~/.gemini`；`system:antigravity` 启动 `agy acp` 时始终以 `~/.gemini` 为准，
            // 与 `AccountInspector` / `AccountIsolation` 保持单一事实来源，避免同邮箱或终端重新登录后误报 cli-unavailable。
            const diskPrimary = (await readAntigravityPrimaryTokenRaw(quotaEnv))?.trim();
            let systemLoggedOut = Boolean(
              (await platform.secrets.get(SYSTEM_ANTIGRAVITY_LOGGED_OUT_SECRET_KEY))?.trim(),
            );
            if (systemLoggedOut && diskPrimary) {
              await platform.secrets.delete(SYSTEM_ANTIGRAVITY_LOGGED_OUT_SECRET_KEY).catch(() => undefined);
              systemLoggedOut = false;
            }
            if (systemLoggedOut) {
              post({ type: 'quotaFetched', payload: { requestId, error: t('usage.unavailable') } });
              return;
            }
            const diskCandidate =
              diskPrimary && isAntigravityTokenUsable(diskPrimary)
                ? diskPrimary
                : ((await readAntigravityDiskTokenRaw(quotaEnv))?.trim() ?? diskPrimary);
            if (storedSlot) {
              if (
                diskCandidate &&
                antigravityTokensSameAccount(storedSlot, diskCandidate) &&
                isNotOlderAntigravityToken(diskCandidate, storedSlot)
              ) {
                antigravityRawToken = diskCandidate;
                antigravityDiskMatchedSlot = true;
              } else if (diskCandidate && isAntigravityTokenUsable(diskCandidate)) {
                antigravityRawToken = diskCandidate;
                antigravityDiskMatchedSlot = true;
                staleSystemSlotReplaced = true;
              } else {
                antigravityRawToken = storedSlot;
              }
            } else if (diskCandidate) {
              antigravityRawToken = diskCandidate;
              antigravityDiskMatchedSlot = true;
            }
            canUseAntigravityCli = true;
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
          const codebuddyLoginInProgress = Boolean(deps.getActiveCodebuddyLoginAccountId?.());
          if (!isSystemAccountId(activeAccId) && accPatch.env.CODEBUDDY_API_KEY?.trim()) {
            codebuddyRawToken = '';
          } else {
            const slotKey = accountSlotSecretKey(activeAccId);
            const storedSlot = (await platform.secrets.get(slotKey))?.trim();
            // 登录期间严禁读取/回写磁盘 .info 文件，防止把新账号凭据覆写到旧账号槽位
            const canReadDisk =
              !codebuddyLoginInProgress &&
              (isSystemAccountId(activeAccId)
                ? !lastActiveCodebuddyAccountId || lastActiveCodebuddyAccountId === activeAccId
                : lastActiveCodebuddyAccountId === activeAccId && Boolean(storedSlot));
            let resolvedSlot = storedSlot;
            if (canReadDisk) {
              const diskRaw = (await readCodebuddyDiskAuthSnapshot(deps.processEnv()))?.trim();
              if (diskRaw) {
                const diskFresherOrSame =
                  !storedSlot ||
                  ((isSystemAccountId(activeAccId) || codebuddySnapshotsSameAccount(storedSlot, diskRaw)) &&
                    isNotOlderCodebuddySnapshot(diskRaw, storedSlot));
                if (diskFresherOrSame) {
                  resolvedSlot = diskRaw;
                  if (
                    diskRaw !== storedSlot &&
                    deps.getAccountRevision?.(backendId, activeAccId) === revisionBefore &&
                    deps.isAccountActiveOrKnown?.(backendId, activeAccId) !== false
                  ) {
                    await platform.secrets.store(slotKey, diskRaw).catch(() => undefined);
                  }
                }
              }
            }
            codebuddyRawToken = resolvedSlot ?? '';
          }
        }

        const antigravityCliCommand =
          providerId === 'antigravity' && canUseAntigravityCli ? await deps.resolveAntigravityCliCommand(profile) : undefined;
        const debugReasons: string[] = [];
        const rawTokenJson =
          providerId === 'antigravity'
            ? antigravityRawToken
            : providerId === 'codebuddy'
              ? codebuddyRawToken
              : undefined;

        const queryOptions = {
          env: providerId === 'antigravity' && antigravityQuotaEnv ? antigravityQuotaEnv : accPatch.env,
          getHttpProxy: () => platform.settings.getHttpProxy(),
          ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
          ...(rawTokenJson !== undefined ? { rawTokenJson } : {}),
          ...(antigravityCliCommand ? { cliCommand: antigravityCliCommand } : {}),
          ...(providerId === 'antigravity' && deps.runAntigravityUsageCli
            ? { runCliUsage: deps.runAntigravityUsageCli }
            : {}),
          onDebug: (detail: string) => {
            debugReasons.push(detail);
          },
        };
        const quota =
          providerId === 'claude'
            ? await queryClaudeQuota(queryOptions)
            : providerId === 'antigravity'
              ? await queryAntigravityQuota({ ...queryOptions, ...(force ? { force: true } : {}) })
              : await queryCodebuddyQuota(queryOptions);

        post(
          quota
            ? { type: 'quotaFetched', payload: { requestId, quota } }
            : { type: 'quotaFetched', payload: { requestId, error: t('usage.unavailable') } },
        );

        const failureKey = `${backendId}:${activeAccId}`;
        if (quota) {
          const revisionAfter = deps.getAccountRevision?.(backendId, activeAccId);
          const revisionChanged = revisionBefore !== undefined && revisionAfter !== revisionBefore;
          const accountStillValid = deps.isAccountActiveOrKnown?.(backendId, activeAccId) !== false;
          if (!revisionChanged && accountStillValid) {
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
          log(`订阅额度查询异常（backend=${backendId}）：${describeFetchError(error)}`);
        }
        post({ type: 'quotaFetched', payload: { requestId, error: t('usage.unavailable') } });
      }
    })();
  };
}
