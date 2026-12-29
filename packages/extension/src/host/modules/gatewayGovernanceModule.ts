/**
 * 网关治理与跨设备运维宿主模块（Gateway Governance Module）：
 *
 * 统一承载 7 项核心能力在宿主层的持久化状态与 Webview 消息处理：
 * 1. 流式截断自动续传开关（`streamContinuationEnabled`）
 * 2. 端侧可逆隐私脱敏规则与持久化确定性 HMAC 密钥（保持跨重启 Prompt Cache 稳定）
 * 3. 服务商 429/5xx 熔断冷却手动重置
 * 4. 本地持久化用量/成本账本（`usage.jsonl`）、预算告警（每类每日最多一次软提示）与 CSV 导出
 * 5. 跨设备零知识加密配置同步（推送/拉取/合并与定时自动同步）
 * 6. 项目会话目录安全搬迁（只读预演、带完整备份迁移、一键回滚与历史记录）
 */
import { mkdirSync, statSync, watch, type FSWatcher } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type {
  AccountAutomationConfig,
  AccountConfig,
  BackendChannelBinding,
  ConfigSyncConfig,
  HostToWebview,
  McpServerConfig,
  PrivacyAuditEntry,
  PrivacyMaskingConfig,
  ProviderConfig,
  RecentProject,
  SessionRelocationRecord,
  UsageBudgetConfig,
  UsageLedgerRange,
  UsageSummaryView,
  WebviewToHost,
  WorktreeProjectConfig,
} from '@harness-deck/shared';
import {
  accountApiKeySecretKey,
  accountCookieSecretKey,
  accountSlotSecretKey,
} from '../../accounts/AccountStore.ts';
import { getLocale, t } from '../../i18n.ts';
import {
  SESSION_RELOCATION_HISTORY_KEY,
  executeSessionRelocation,
  parseSessionRelocationHistory,
  previewSessionRelocation,
  rollbackSessionRelocation,
  type RelocationContext,
} from '../../projects/SessionRelocationService.ts';
import {
  PRIVACY_MASKING_CONFIG_KEY,
  PRIVACY_MASKING_SECRET_KEY,
  PrivacyAuditBuffer,
  PrivacyMaskingEngine,
  generatePrivacyHmacKey,
  parsePrivacyMaskingConfig,
} from '../../providers/privacyMasking.ts';
import { providerPoolSecretKey, providerSecretKey } from '../../providers/ProviderStore.ts';
import { describeFetchError } from '../../providers/proxyFetch.ts';
import {
  USAGE_BUDGET_STORAGE_KEY,
  UsageLedgerStore,
  parseUsageBudgetConfig,
  type UsageLedgerAppendInput,
} from '../../providers/usageLedger.ts';
import {
  CONFIG_SYNC_BUNDLE_VERSION,
  CONFIG_SYNC_PASSPHRASE_SECRET_KEY,
  CONFIG_SYNC_STATE_STORAGE_KEY,
  CONFIG_SYNC_STORAGE_KEY,
  DEFAULT_CONFIG_SYNC_FILE,
  LOCAL_SHARED_SYNC_STORAGE_ID,
  annotateLocalSyncPayload,
  buildLocalSyncStateFromPayload,
  createLocalSharedSyncAdapter,
  hasNewSyncTombstones,
  mergeSyncPayloads,
  parseConfigSyncConfig,
  parseLocalConfigSyncState,
  pullEncryptedConfigSync,
  pushEncryptedConfigSync,
  stampSyncPayloadTimestamps,
  syncPayloadContentDigest,
  syncPayloadSemanticDigest,
  type HaloSyncAccountSecret,
  type HaloSyncPayload,
  type LocalConfigSyncState,
} from '../../storage/ConfigSyncService.ts';
import { resolveLocalSharedDir } from '../../storage/localSharedSync.ts';
import type { RemoteStorageAdapter } from '../../storage/RemoteStorageClient.ts';
import type { HostPlatform } from '../HostPlatform.ts';

export const STREAM_CONTINUATION_STORAGE_KEY = 'harnessDeck.streamContinuationEnabled';

const MAX_RELOCATION_HISTORY = 20;
const USAGE_REFRESH_DEBOUNCE_MS = 250;

function utcDateKey(timestamp: number): string {
  const d = new Date(timestamp);
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function stripTransientConfigSyncFields(config: ConfigSyncConfig): ConfigSyncConfig {
  const { hasPassphrase: _omit, ...persisted } = config;
  return persisted;
}

export interface GatewayGovernanceModuleDeps {
  readonly platform: HostPlatform;
  readonly storageRoot: string;
  /** 本机跨客户端共享同步根目录（启用 `__local_shared__` 零知识实时加密同步时使用）。 */
  readonly sharedSyncRoot?: string;
  readonly post: (message: HostToWebview) => void;
  readonly log: (line: string) => void;
  readonly resetProviderCooldown: (providerId?: string) => void;
  readonly resolveRemoteStorageAdapter: (storageId: string) => Promise<RemoteStorageAdapter | undefined>;
  readonly readProviders: () => readonly ProviderConfig[];
  readonly readAccounts: () => readonly AccountConfig[];
  readonly readBackendChannels: () => Readonly<Record<string, BackendChannelBinding>>;
  readonly getAccountAutomation: () => AccountAutomationConfig;
  readonly readMcpServers: () => readonly McpServerConfig[];
  readonly readProtocolGatewayEnabled: () => boolean;
  readonly applySyncedPayload: (payload: HaloSyncPayload, strategy?: 'merge' | 'overwrite') => Promise<void>;
  readonly readRecentProjects: () => readonly RecentProject[];
  readonly readProjectConfigs: () => Readonly<Record<string, WorktreeProjectConfig>>;
  readonly readRegistryProjectPaths: () => readonly string[];
  readonly relocateHaloProjectRefs: (fromPath: string, toPath: string) => Promise<void>;
  readonly pushProviders: () => void;
  readonly pushAccounts: () => void;
  readonly pushProjects: () => void;
  /** 仅用于单测隔离磁盘目录；生产环境省略，由服务自动解析默认配置目录。 */
  readonly claudeConfigDir?: string;
  /** 仅用于单测隔离磁盘目录；生产环境省略，由服务自动解析默认配置目录。 */
  readonly codebuddyConfigDir?: string;
}

export interface GatewayGovernanceModule {
  readonly isStreamContinuationEnabled: () => boolean;
  readonly getPrivacyMaskingConfig: () => PrivacyMaskingConfig;
  readonly getPrivacyMasker: () => PrivacyMaskingEngine | undefined;
  readonly getPrivacyAudit: () => readonly PrivacyAuditEntry[];
  readonly recordPrivacyAudit: (entry: Omit<PrivacyAuditEntry, 'id' | 'timestamp'>) => void;
  readonly setPrivacyMaskingEnabled: (enabled: boolean) => Promise<void>;
  readonly recordUsage: (entry: UsageLedgerAppendInput) => void;
  readonly getUsageSummary: () => UsageSummaryView | undefined;
  readonly getUsageBudget: () => UsageBudgetConfig;
  readonly getConfigSyncConfig: () => ConfigSyncConfig;
  readonly getRelocationHistory: () => readonly SessionRelocationRecord[];
  readonly hydrateOnBoot: () => Promise<void>;
  readonly reloadSyncedState: () => void;
  /** 显式触发一次双向加密同步（供测试或本机共享文件变更重载使用）。 */
  readonly syncEncryptedNow: () => Promise<void>;
  readonly handleMessage: (message: WebviewToHost) => boolean;
  /** 等待当前已派发的异步治理任务全部落盘（便于测试与关闭前排空）。 */
  readonly flush: () => Promise<void>;
  readonly dispose: () => void;
}

export function createGatewayGovernanceModule(deps: GatewayGovernanceModuleDeps): GatewayGovernanceModule {
  const { platform, storageRoot, post, log } = deps;

  let disposed = false;
  const pendingTasks = new Set<Promise<void>>();

  let streamContinuationEnabled = platform.globalState.get<unknown>(STREAM_CONTINUATION_STORAGE_KEY) === true;

  let privacyMasking: PrivacyMaskingConfig = parsePrivacyMaskingConfig(
    platform.globalState.get<unknown>(PRIVACY_MASKING_CONFIG_KEY),
  );
  let privacyHmacKey: string | undefined;
  let privacyHmacKeyLoading: Promise<string> | undefined;
  let privacyMasker: PrivacyMaskingEngine | undefined;
  const privacyAudit = new PrivacyAuditBuffer(50, () => {
    if (!disposed) deps.pushProviders();
  });

  const usageLedger = new UsageLedgerStore(storageRoot);
  let usageBudget: UsageBudgetConfig = parseUsageBudgetConfig(
    platform.globalState.get<unknown>(USAGE_BUDGET_STORAGE_KEY),
  );
  let cachedUsageSummary: UsageSummaryView | undefined;
  let usageRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  const budgetAlertedDay = new Map<'daily' | 'monthly', string>();

  let configSync: ConfigSyncConfig = parseConfigSyncConfig(
    platform.globalState.get<unknown>(CONFIG_SYNC_STORAGE_KEY),
  );
  let localSyncState: LocalConfigSyncState | undefined = parseLocalConfigSyncState(
    platform.globalState.get<unknown>(CONFIG_SYNC_STATE_STORAGE_KEY),
  );
  let hasPassphrase = false;
  let autoSyncTimer: ReturnType<typeof setInterval> | undefined;
  let localSyncWatcher: FSWatcher | undefined;
  let localSyncReloadTimer: ReturnType<typeof setTimeout> | undefined;
  let localSyncPollTimer: ReturnType<typeof setInterval> | undefined;
  let localSyncOutboundTimer: ReturnType<typeof setTimeout> | undefined;
  let localSyncWatchedMtimeMs = 0;
  let localSyncWatchedFile = '';
  let applyingSyncedInbound = false;
  let syncInFlight = false;
  let syncInFlightPromise: Promise<void> | undefined;
  let pendingFollowUpSync: 'bidirectional' | 'pull-only' | undefined;
  let unsubLocalSyncSecrets: (() => void) | undefined;
  let unsubLocalSyncSettings: (() => void) | undefined;

  let relocationHistory: SessionRelocationRecord[] = parseSessionRelocationHistory(
    platform.globalState.get<unknown>(SESSION_RELOCATION_HISTORY_KEY),
  ).slice(0, MAX_RELOCATION_HISTORY);

  const trackTask = (task: () => Promise<void>): void => {
    const promise = task()
      .catch((error: unknown) => {
        log(`网关治理模块任务异常：${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => {
        pendingTasks.delete(promise);
      });
    pendingTasks.add(promise);
  };

  const getConfigSyncConfig = (): ConfigSyncConfig => ({
    ...configSync,
    hasPassphrase,
  });

  const persistConfigSync = async (): Promise<void> => {
    await platform.globalState.update(CONFIG_SYNC_STORAGE_KEY, stripTransientConfigSyncFields(configSync));
  };

  const currentSyncTargetKey = (storageId: string): string => {
    const fileName = configSync.remoteFileName || DEFAULT_CONFIG_SYNC_FILE;
    return `${storageId}:${fileName}`;
  };

  const getLastSyncedShaForTarget = (targetKey: string): string =>
    localSyncState && localSyncState.targetKey === targetKey
      ? (localSyncState.lastSyncedEnvelopeSha256 ?? '')
      : '';

  const saveLocalSyncState = async (
    payload: HaloSyncPayload,
    targetKey: string,
    envelopeSha256: string | undefined,
  ): Promise<void> => {
    localSyncState = buildLocalSyncStateFromPayload(
      payload,
      targetKey,
      envelopeSha256,
      localSyncState,
      Date.now(),
    );
    await platform.globalState.update(CONFIG_SYNC_STATE_STORAGE_KEY, localSyncState);
  };

  const ensurePrivacyHmacKey = async (): Promise<string> => {
    if (privacyHmacKey) return privacyHmacKey;
    if (privacyHmacKeyLoading) return privacyHmacKeyLoading;
    privacyHmacKeyLoading = (async () => {
      const stored = (await platform.secrets.get(PRIVACY_MASKING_SECRET_KEY))?.trim();
      if (stored) {
        privacyHmacKey = stored;
        return stored;
      }
      const generated = generatePrivacyHmacKey();
      await platform.secrets.store(PRIVACY_MASKING_SECRET_KEY, generated);
      privacyHmacKey = generated;
      return generated;
    })().finally(() => {
      privacyHmacKeyLoading = undefined;
    });
    return privacyHmacKeyLoading;
  };

  const rebuildPrivacyMasker = async (): Promise<void> => {
    if (!privacyMasking.enabled) {
      privacyMasker = undefined;
      return;
    }
    const key = await ensurePrivacyHmacKey();
    if (disposed || !privacyMasking.enabled) {
      privacyMasker = undefined;
      return;
    }
    privacyMasker = new PrivacyMaskingEngine({
      config: privacyMasking,
      hmacKey: key,
    });
  };

  const setPrivacyMaskingEnabled = async (enabled: boolean): Promise<void> => {
    const nextEnabled = enabled === true;
    if (privacyMasking.enabled === nextEnabled) return;
    privacyMasking = parsePrivacyMaskingConfig({
      ...privacyMasking,
      enabled: nextEnabled,
    });
    await rebuildPrivacyMasker();
    await platform.globalState.update(PRIVACY_MASKING_CONFIG_KEY, privacyMasking);
    if (!disposed) deps.pushProviders();
  };

  const recordPrivacyAudit = (entry: Omit<PrivacyAuditEntry, 'id' | 'timestamp'>): void => {
    if (disposed) return;
    privacyAudit.record(entry);
  };

  const maybeEmitBudgetAlert = (summary: UsageSummaryView): void => {
    if (disposed) return;
    const alertKind = summary.budgetAlert;
    if (!alertKind) return;
    const dayKey = utcDateKey(summary.generatedAt);
    if (budgetAlertedDay.get(alertKind) === dayKey) return;
    budgetAlertedDay.set(alertKind, dayKey);
    const periodLabel = getLocale() === 'zh' ? (alertKind === 'daily' ? '每日' : '每月') : alertKind;
    post({
      type: 'toast',
      payload: { level: 'error', text: t('gateway.budgetExceeded', periodLabel) },
    });
  };

  const refreshUsageSummary = async (range: UsageLedgerRange = '7d'): Promise<UsageSummaryView> => {
    const summary = await usageLedger.summarize(range, usageBudget);
    cachedUsageSummary = summary;
    maybeEmitBudgetAlert(summary);
    return summary;
  };

  const clearUsageRefreshTimer = (): void => {
    if (usageRefreshTimer) {
      clearTimeout(usageRefreshTimer);
      usageRefreshTimer = undefined;
    }
  };

  const scheduleUsageSummaryRefresh = (): void => {
    if (disposed || usageRefreshTimer) return;
    usageRefreshTimer = setTimeout(() => {
      usageRefreshTimer = undefined;
      if (disposed) return;
      trackTask(async () => {
        await refreshUsageSummary('7d');
        if (!disposed) deps.pushProviders();
      });
    }, USAGE_REFRESH_DEBOUNCE_MS);
    usageRefreshTimer.unref?.();
  };

  const effectiveLocalSharedDir = (): string | undefined =>
    deps.sharedSyncRoot ?? resolveLocalSharedDir();

  const resolveSyncAdapter = async (storageId: string): Promise<RemoteStorageAdapter | undefined> => {
    if (storageId === LOCAL_SHARED_SYNC_STORAGE_ID) {
      const dir = effectiveLocalSharedDir();
      return dir ? createLocalSharedSyncAdapter(dir) : undefined;
    }
    return deps.resolveRemoteStorageAdapter(storageId);
  };

  const buildLocalSyncPayload = async (includeSecrets: boolean): Promise<HaloSyncPayload> => {
    const providers = deps.readProviders();
    const accounts = deps.readAccounts();
    const backendChannels = deps.readBackendChannels();
    const accountAutomation = deps.getAccountAutomation();
    const mcpServers = deps.readMcpServers();
    const protocolGatewayEnabled = deps.readProtocolGatewayEnabled();

    const providerSecrets: Record<string, string> = {};
    const providerPoolSecrets: Record<string, Record<string, string>> = {};
    const accountSecrets: Record<string, HaloSyncAccountSecret> = {};
    let resolvedHmacKey: string | undefined;

    if (includeSecrets) {
      await Promise.all([
        ...providers.map(async (provider) => {
          const val = (await platform.secrets.get(providerSecretKey(provider.id)))?.trim();
          if (val) providerSecrets[provider.id] = val;
          if (provider.keyPool && provider.keyPool.length > 0) {
            const slotMap: Record<string, string> = {};
            await Promise.all(
              provider.keyPool.map(async (slot) => {
                const slotVal = (await platform.secrets.get(providerPoolSecretKey(provider.id, slot.id)))?.trim();
                if (slotVal) slotMap[slot.id] = slotVal;
              }),
            );
            if (Object.keys(slotMap).length > 0) {
              providerPoolSecrets[provider.id] = slotMap;
            }
          }
        }),
        ...accounts.map(async (account) => {
          const [apiKey, usageCookie, slotRaw] = await Promise.all([
            platform.secrets.get(accountApiKeySecretKey(account.id)),
            platform.secrets.get(accountCookieSecretKey(account.id)),
            platform.secrets.get(accountSlotSecretKey(account.id)),
          ]);
          const cleanApiKey = apiKey?.trim();
          const cleanCookie = usageCookie?.trim();
          const cleanSlot = slotRaw?.trim();
          if (cleanApiKey || cleanCookie || cleanSlot) {
            accountSecrets[account.id] = {
              ...(cleanApiKey ? { apiKey: cleanApiKey } : {}),
              ...(cleanCookie ? { usageCookie: cleanCookie } : {}),
              ...(cleanSlot ? { slotRaw: cleanSlot } : {}),
            };
          }
        }),
        (async () => {
          resolvedHmacKey =
            privacyHmacKey ?? (await platform.secrets.get(PRIVACY_MASKING_SECRET_KEY))?.trim() ?? undefined;
        })(),
      ]);
    }

    return {
      version: CONFIG_SYNC_BUNDLE_VERSION,
      exportedAt: Date.now(),
      includesSecrets: includeSecrets,
      providers,
      ...(includeSecrets && Object.keys(providerSecrets).length > 0 ? { providerSecrets } : {}),
      ...(includeSecrets && Object.keys(providerPoolSecrets).length > 0 ? { providerPoolSecrets } : {}),
      accounts,
      ...(includeSecrets && Object.keys(accountSecrets).length > 0 ? { accountSecrets } : {}),
      backendChannels,
      accountAutomation,
      privacyMasking,
      ...(includeSecrets && resolvedHmacKey ? { privacyHmacKey: resolvedHmacKey } : {}),
      usageBudget,
      mcpServers,
      streamContinuationEnabled,
      protocolGatewayEnabled,
    };
  };

  const applyLocalGovernanceFromSyncedPayload = async (merged: HaloSyncPayload): Promise<void> => {
    if (merged.streamContinuationEnabled !== undefined) {
      streamContinuationEnabled = merged.streamContinuationEnabled === true;
      await platform.globalState.update(STREAM_CONTINUATION_STORAGE_KEY, streamContinuationEnabled);
    }
    if (merged.privacyHmacKey?.trim()) {
      const nextKey = merged.privacyHmacKey.trim();
      await platform.secrets.store(PRIVACY_MASKING_SECRET_KEY, nextKey);
      privacyHmacKey = nextKey;
    }
    if (merged.privacyMasking !== undefined) {
      privacyMasking = parsePrivacyMaskingConfig(merged.privacyMasking);
      await platform.globalState.update(PRIVACY_MASKING_CONFIG_KEY, privacyMasking);
      await rebuildPrivacyMasker();
    } else if (merged.privacyHmacKey?.trim() && privacyMasking.enabled) {
      await rebuildPrivacyMasker();
    }
    if (merged.usageBudget !== undefined) {
      usageBudget = parseUsageBudgetConfig(merged.usageBudget);
      await platform.globalState.update(USAGE_BUDGET_STORAGE_KEY, usageBudget);
      await refreshUsageSummary('7d');
    }
  };

  const isRemoteBundleMissingError = (error: unknown): boolean => {
    const msg = error instanceof Error ? error.message : String(error);
    return /not found|ENOENT|404/iu.test(msg);
  };

  /**
   * 双向自动加密同步：
   * 1. 先尝试拉取远端/共享密文并按 `merge` 合并到本地（跳过未变化密文）；
   * 2. 若合并结果与远端存在增量或远端尚未建档，再加密推送，避免多端互相覆盖。
   */
  const pruneOrphanedLocalSecretsForDeletedEntities = async (
    payload: HaloSyncPayload,
    prevState: LocalConfigSyncState | undefined,
  ): Promise<void> => {
    if (!prevState || !payload.includesSecrets) return;
    const deletions: Promise<void>[] = [];
    const liveProviderIds = new Set((payload.providers ?? []).map((p) => p.id));
    for (const pid of Object.keys(prevState.providers)) {
      if (liveProviderIds.has(pid)) continue;
      deletions.push(platform.secrets.delete(providerSecretKey(pid)));
      for (const sid of Object.keys(prevState.providerPoolSecrets[pid] ?? {})) {
        deletions.push(platform.secrets.delete(providerPoolSecretKey(pid, sid)));
      }
    }
    const liveAccountIds = new Set((payload.accounts ?? []).map((a) => a.id));
    for (const aid of Object.keys(prevState.accounts)) {
      if (liveAccountIds.has(aid)) continue;
      deletions.push(platform.secrets.delete(accountApiKeySecretKey(aid)));
      deletions.push(platform.secrets.delete(accountCookieSecretKey(aid)));
      deletions.push(platform.secrets.delete(accountSlotSecretKey(aid)));
    }
    if (deletions.length === 0) return;
    applyingSyncedInbound = true;
    try {
      await Promise.all(deletions);
    } finally {
      applyingSyncedInbound = false;
    }
  };

  const runAutoSync = async (
    mode: 'bidirectional' | 'pull-only' = 'bidirectional',
    options?: { readonly queueIfBusy?: boolean },
  ): Promise<void> => {
    if (disposed) return;
    if (syncInFlight) {
      if (options?.queueIfBusy) {
        if (pendingFollowUpSync !== 'bidirectional') {
          pendingFollowUpSync = mode;
        }
      }
      return;
    }
    const targetStorageId = configSync.storageId;
    if (!configSync.enabled || !targetStorageId || !hasPassphrase) return;
    syncInFlight = true;
    const task = (async () => {
    try {
      const passphrase = (await platform.secrets.get(CONFIG_SYNC_PASSPHRASE_SECRET_KEY))?.trim();
      if (disposed) return;
      if (!passphrase) {
        hasPassphrase = false;
        syncAutoSyncTimer();
        syncLocalRealtimeSync();
        return;
      }
      const adapter = await resolveSyncAdapter(targetStorageId);
      if (disposed || !adapter) return;

      const targetKey = currentSyncTargetKey(targetStorageId);
      const remoteOpts = configSync.remoteFileName ? { remoteFileName: configSync.remoteFileName } : undefined;
      let pulled: { readonly payload: HaloSyncPayload; readonly syncedAt: number; readonly sha256: string } | undefined;
      try {
        pulled = await pullEncryptedConfigSync(adapter, passphrase, remoteOpts);
      } catch (pullErr) {
        if (!isRemoteBundleMissingError(pullErr)) {
          throw pullErr;
        }
      }
      if (disposed) return;

      const rawLocalPayload = await buildLocalSyncPayload(configSync.includeSecrets);
      if (disposed) return;
      const localPayload = annotateLocalSyncPayload(rawLocalPayload, localSyncState, targetKey);

      let effectivePayload = localPayload;
      let pulledChanges = false;
      const remoteDigest = pulled ? syncPayloadSemanticDigest(pulled.payload) : undefined;
      const lastKnownSha = getLastSyncedShaForTarget(targetKey);

      if (pulled && pulled.sha256 !== lastKnownSha) {
        const merged = mergeSyncPayloads(localPayload, pulled.payload, 'merge');
        const contentChanged = syncPayloadContentDigest(merged) !== syncPayloadContentDigest(localPayload);
        const prevTombs =
          localSyncState && localSyncState.targetKey === targetKey ? localSyncState.tombstones : undefined;
        const tombstonesAdded = hasNewSyncTombstones(prevTombs, merged.tombstones);

        if (contentChanged || tombstonesAdded) {
          applyingSyncedInbound = true;
          try {
            await applyLocalGovernanceFromSyncedPayload(merged);
            await deps.applySyncedPayload(merged, 'merge');
          } finally {
            applyingSyncedInbound = false;
          }
          if (disposed) return;
          pulledChanges = true;
        }
        effectivePayload = merged;
        await saveLocalSyncState(effectivePayload, targetKey, pulled.sha256);
        if (disposed) return;
      }

      const payloadToPush = stampSyncPayloadTimestamps(effectivePayload);
      const effectiveDigest = syncPayloadSemanticDigest(payloadToPush);
      if (mode === 'pull-only') {
        if (pulledChanges && pulled) {
          const okMsg = t('sync.pullOk');
          configSync = parseConfigSyncConfig({
            ...configSync,
            lastSyncAt: pulled.syncedAt,
            lastSyncAction: 'pull',
            lastSyncOk: true,
            lastSyncMessage: okMsg,
          });
          await persistConfigSync();
          if (!disposed) {
            deps.pushProviders();
            deps.pushAccounts();
          }
        }
        return;
      }

      if (pulled && remoteDigest === effectiveDigest) {
        if (pulledChanges) {
          const okMsg = t('sync.pullOk');
          configSync = parseConfigSyncConfig({
            ...configSync,
            lastSyncAt: pulled.syncedAt,
            lastSyncAction: 'pull',
            lastSyncOk: true,
            lastSyncMessage: okMsg,
          });
          await persistConfigSync();
          if (!disposed) {
            deps.pushProviders();
            deps.pushAccounts();
          }
        }
        return;
      }

      const pushed = await pushEncryptedConfigSync(adapter, payloadToPush, passphrase, remoteOpts);
      if (disposed) return;
      await pruneOrphanedLocalSecretsForDeletedEntities(
        payloadToPush,
        localSyncState && localSyncState.targetKey === targetKey ? localSyncState : undefined,
      );
      if (disposed) return;
      await saveLocalSyncState(payloadToPush, targetKey, pushed.sha256);
      if (disposed) return;
      const okMsg = t('sync.pushOk', pushed.fileName);
      configSync = parseConfigSyncConfig({
        ...configSync,
        lastSyncAt: pushed.syncedAt,
        lastSyncAction: 'push',
        lastSyncOk: true,
        lastSyncMessage: okMsg,
      });
      await persistConfigSync();
      if (!disposed) {
        deps.pushProviders();
        if (pulledChanges) deps.pushAccounts();
      }
    } catch (error) {
      if (disposed) return;
      const detail = describeFetchError(error);
      log(`定时加密配置同步失败：${detail}`);
      configSync = parseConfigSyncConfig({
        ...configSync,
        lastSyncAt: Date.now(),
        lastSyncAction: mode === 'pull-only' ? 'pull' : 'push',
        lastSyncOk: false,
        lastSyncMessage: detail,
      });
      await persistConfigSync();
      if (!disposed) deps.pushProviders();
    } finally {
      syncInFlight = false;
      syncInFlightPromise = undefined;
      const followUp = pendingFollowUpSync;
      pendingFollowUpSync = undefined;
      if (followUp && !disposed) {
        trackTask(() => runAutoSync(followUp));
      }
    }
    })();
    syncInFlightPromise = task;
    await task;
  };

  const clearAutoSyncTimer = (): void => {
    if (autoSyncTimer) {
      clearInterval(autoSyncTimer);
      autoSyncTimer = undefined;
    }
  };

  const clearLocalRealtimeSync = (): void => {
    if (localSyncReloadTimer) {
      clearTimeout(localSyncReloadTimer);
      localSyncReloadTimer = undefined;
    }
    if (localSyncPollTimer) {
      clearInterval(localSyncPollTimer);
      localSyncPollTimer = undefined;
    }
    if (localSyncOutboundTimer) {
      clearTimeout(localSyncOutboundTimer);
      localSyncOutboundTimer = undefined;
    }
    localSyncWatcher?.close();
    localSyncWatcher = undefined;
    localSyncWatchedFile = '';
    unsubLocalSyncSecrets?.();
    unsubLocalSyncSecrets = undefined;
    unsubLocalSyncSettings?.();
    unsubLocalSyncSettings = undefined;
  };

  const scheduleLocalOutboundPush = (): void => {
    if (disposed || applyingSyncedInbound) return;
    if (!configSync.enabled || configSync.storageId !== LOCAL_SHARED_SYNC_STORAGE_ID || !hasPassphrase) return;
    if (localSyncOutboundTimer) clearTimeout(localSyncOutboundTimer);
    localSyncOutboundTimer = setTimeout(() => {
      localSyncOutboundTimer = undefined;
      trackTask(() => runAutoSync('bidirectional', { queueIfBusy: true }));
    }, 300);
    localSyncOutboundTimer.unref?.();
  };

  const isSyncedSecretKey = (key: string): boolean =>
    key.startsWith('harnessDeck.provider.') ||
    key.startsWith('harnessDeck.account.') ||
    key === PRIVACY_MASKING_SECRET_KEY;

  const syncLocalRealtimeSync = (): void => {
    clearLocalRealtimeSync();
    if (disposed) return;
    if (!configSync.enabled || configSync.storageId !== LOCAL_SHARED_SYNC_STORAGE_ID || !hasPassphrase) return;
    const sharedDir = effectiveLocalSharedDir();
    if (!sharedDir) return;

    const targetName = basename((configSync.remoteFileName || DEFAULT_CONFIG_SYNC_FILE).replace(/\\/gu, '/')) || DEFAULT_CONFIG_SYNC_FILE;
    const targetPath = join(sharedDir, targetName);
    localSyncWatchedFile = targetPath;
    try {
      localSyncWatchedMtimeMs = statSync(targetPath).mtimeMs;
    } catch {
      localSyncWatchedMtimeMs = 0;
    }

    const triggerPull = (): void => {
      if (localSyncReloadTimer) clearTimeout(localSyncReloadTimer);
      localSyncReloadTimer = setTimeout(() => {
        localSyncReloadTimer = undefined;
        trackTask(() => runAutoSync('pull-only', { queueIfBusy: true }));
      }, 80);
      localSyncReloadTimer.unref?.();
    };

    try {
      mkdirSync(sharedDir, { recursive: true });
      localSyncWatcher = watch(sharedDir, (_eventType, filename) => {
        if (filename && filename !== targetName) return;
        triggerPull();
      });
      localSyncWatcher.on('error', () => {
        // ignore FSWatcher errors
      });
    } catch {
      // ignore if fs.watch unsupported
    }

    if (process.platform === 'linux' && /^\/mnt\/[a-z](?:\/|$)/iu.test(targetPath)) {
      localSyncPollTimer = setInterval(() => {
        if (!localSyncWatchedFile) return;
        void stat(localSyncWatchedFile)
          .then((st) => {
            if (st.mtimeMs !== localSyncWatchedMtimeMs) {
              localSyncWatchedMtimeMs = st.mtimeMs;
              triggerPull();
            }
          })
          .catch(() => undefined);
      }, 1_500);
      localSyncPollTimer.unref?.();
    }

    unsubLocalSyncSecrets = platform.secrets.onDidChange((key) => {
      if (configSync.includeSecrets && isSyncedSecretKey(key)) {
        scheduleLocalOutboundPush();
      }
    });

    unsubLocalSyncSettings = platform.settings.onDidChange((changedKeys) => {
      for (const k of changedKeys) {
        if (
          k === '*' ||
          k === 'providers' ||
          k === 'accounts' ||
          k === 'backendChannels' ||
          k === 'mcpServers' ||
          k === 'protocolGateway'
        ) {
          scheduleLocalOutboundPush();
          break;
        }
      }
    });
  };

  const syncAutoSyncTimer = (): void => {
    clearAutoSyncTimer();
    if (disposed) return;
    if (!configSync.enabled || !configSync.storageId || !hasPassphrase) return;
    if (configSync.autoSyncIntervalMin <= 0) return;
    autoSyncTimer = setInterval(() => {
      trackTask(() => runAutoSync('bidirectional'));
    }, configSync.autoSyncIntervalMin * 60_000);
    autoSyncTimer.unref?.();
  };

  const buildRelocationContext = (): RelocationContext => ({
    storageRoot,
    ...(deps.claudeConfigDir !== undefined ? { claudeConfigDir: deps.claudeConfigDir } : {}),
    ...(deps.codebuddyConfigDir !== undefined ? { codebuddyConfigDir: deps.codebuddyConfigDir } : {}),
    haloRecentProjects: deps.readRecentProjects(),
    haloProjectConfigs: deps.readProjectConfigs(),
    haloRegistryProjectPaths: deps.readRegistryProjectPaths(),
  });

  const recordUsage = (entry: UsageLedgerAppendInput): void => {
    if (disposed) return;
    trackTask(async () => {
      await usageLedger.append(entry);
      scheduleUsageSummaryRefresh();
    });
  };

  const hydrateOnBoot = async (): Promise<void> => {
    const [storedHmac, storedPassphrase] = await Promise.all([
      platform.secrets.get(PRIVACY_MASKING_SECRET_KEY),
      platform.secrets.get(CONFIG_SYNC_PASSPHRASE_SECRET_KEY),
    ]);
    if (disposed) return;

    if (storedHmac?.trim()) {
      privacyHmacKey = storedHmac.trim();
    }
    if (privacyMasking.enabled) {
      await rebuildPrivacyMasker();
    }

    hasPassphrase = Boolean(storedPassphrase?.trim());
    syncAutoSyncTimer();
    syncLocalRealtimeSync();
    if (configSync.enabled && configSync.storageId === LOCAL_SHARED_SYNC_STORAGE_ID && hasPassphrase) {
      trackTask(() => runAutoSync('bidirectional'));
    }

    await refreshUsageSummary('7d');
    if (!disposed) {
      deps.pushProviders();
    }
  };

  const handleMessage = (message: WebviewToHost): boolean => {
    if (message.type === 'setStreamContinuation') {
      trackTask(async () => {
        streamContinuationEnabled = message.payload.enabled === true;
        await platform.globalState.update(STREAM_CONTINUATION_STORAGE_KEY, streamContinuationEnabled);
        scheduleLocalOutboundPush();
        deps.pushProviders();
      });
      return true;
    }

    if (message.type === 'setPrivacyMasking') {
      trackTask(async () => {
        privacyMasking = parsePrivacyMaskingConfig(message.payload);
        await rebuildPrivacyMasker();
        await platform.globalState.update(PRIVACY_MASKING_CONFIG_KEY, privacyMasking);
        scheduleLocalOutboundPush();
        deps.pushProviders();
        post({ type: 'toast', payload: { level: 'info', text: t('gateway.privacySaved') } });
      });
      return true;
    }

    if (message.type === 'previewPrivacyMasking') {
      trackTask(async () => {
        const { requestId, text, config } = message.payload;
        const effectiveConfig = parsePrivacyMaskingConfig(config ?? privacyMasking);
        const hmacKey = await ensurePrivacyHmacKey();
        const engine = new PrivacyMaskingEngine({
          config: effectiveConfig,
          hmacKey,
        });
        const result = engine.previewText(text);
        post({ type: 'privacyMaskingPreviewed', payload: { requestId, result } });
      });
      return true;
    }

    if (message.type === 'clearPrivacyAudit') {
      privacyAudit.clear();
      return true;
    }

    if (message.type === 'resetProviderCooldown') {
      deps.resetProviderCooldown(message.payload.providerId);
      deps.pushProviders();
      post({ type: 'toast', payload: { level: 'info', text: t('gateway.cooldownReset') } });
      return true;
    }

    if (message.type === 'fetchUsageSummary') {
      trackTask(async () => {
        const { requestId, range } = message.payload;
        const summary = await usageLedger.summarize(range, usageBudget);
        cachedUsageSummary = summary;
        maybeEmitBudgetAlert(summary);
        post({ type: 'usageSummaryFetched', payload: { requestId, summary } });
      });
      return true;
    }

    if (message.type === 'exportUsageCsv') {
      trackTask(async () => {
        const { requestId, range } = message.payload;
        const { csv, count } = await usageLedger.exportCsv(range);
        post({ type: 'usageCsvExported', payload: { requestId, csv, count } });
      });
      return true;
    }

    if (message.type === 'setUsageBudget') {
      trackTask(async () => {
        const { dailyUsd, monthlyUsd } = message.payload;
        const nextDaily = dailyUsd === null ? undefined : dailyUsd !== undefined ? dailyUsd : usageBudget.dailyUsd;
        const nextMonthly =
          monthlyUsd === null ? undefined : monthlyUsd !== undefined ? monthlyUsd : usageBudget.monthlyUsd;
        usageBudget = parseUsageBudgetConfig({
          ...(nextDaily !== undefined ? { dailyUsd: nextDaily } : {}),
          ...(nextMonthly !== undefined ? { monthlyUsd: nextMonthly } : {}),
        });
        await platform.globalState.update(USAGE_BUDGET_STORAGE_KEY, usageBudget);
        scheduleLocalOutboundPush();
        await refreshUsageSummary('7d');
        deps.pushProviders();
        post({ type: 'toast', payload: { level: 'info', text: t('gateway.budgetSaved') } });
      });
      return true;
    }

    if (message.type === 'clearUsageLedger') {
      trackTask(async () => {
        clearUsageRefreshTimer();
        await usageLedger.clear();
        budgetAlertedDay.clear();
        await refreshUsageSummary('7d');
        deps.pushProviders();
        post({ type: 'toast', payload: { level: 'info', text: t('gateway.usageCleared') } });
      });
      return true;
    }

    if (message.type === 'setConfigSync') {
      trackTask(async () => {
        const patch = message.payload;
        if (patch.passphrase !== undefined) {
          const cleanPass = patch.passphrase.trim();
          if (cleanPass) {
            await platform.secrets.store(CONFIG_SYNC_PASSPHRASE_SECRET_KEY, cleanPass);
            hasPassphrase = true;
          } else {
            await platform.secrets.delete(CONFIG_SYNC_PASSPHRASE_SECRET_KEY);
            hasPassphrase = false;
          }
        }
        configSync = parseConfigSyncConfig({
          ...configSync,
          ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
          ...(patch.storageId !== undefined ? { storageId: patch.storageId } : {}),
          ...(patch.remoteFileName !== undefined ? { remoteFileName: patch.remoteFileName } : {}),
          ...(patch.includeSecrets !== undefined ? { includeSecrets: patch.includeSecrets } : {}),
          ...(patch.autoSyncIntervalMin !== undefined ? { autoSyncIntervalMin: patch.autoSyncIntervalMin } : {}),
        });
        await persistConfigSync();
        syncAutoSyncTimer();
        syncLocalRealtimeSync();
        deps.pushProviders();
        post({ type: 'toast', payload: { level: 'info', text: t('sync.saved') } });
        if (configSync.enabled && configSync.storageId === LOCAL_SHARED_SYNC_STORAGE_ID && hasPassphrase) {
          trackTask(() => runAutoSync('bidirectional'));
        }
      });
      return true;
    }

    if (message.type === 'runConfigSync') {
      trackTask(async () => {
        const { requestId, direction, strategy, passphrase: explicitPassphrase } = message.payload;
        if (syncInFlight) {
          const busyMsg = t('sync.inFlight');
          post({
            type: 'configSyncDone',
            payload: { requestId, direction, ok: false, message: busyMsg, config: getConfigSyncConfig() },
          });
          post({ type: 'toast', payload: { level: 'error', text: busyMsg } });
          return;
        }
        syncInFlight = true;
        try {
          const storageId = configSync.storageId?.trim();
          if (!storageId) {
            const errMsg = t('sync.missingStorage');
            post({
              type: 'configSyncDone',
              payload: { requestId, direction, ok: false, message: errMsg, config: getConfigSyncConfig() },
            });
            post({ type: 'toast', payload: { level: 'error', text: errMsg } });
            return;
          }
          const adapter = await resolveSyncAdapter(storageId);
          if (!adapter) {
            const errMsg = t('sync.missingStorage');
            post({
              type: 'configSyncDone',
              payload: { requestId, direction, ok: false, message: errMsg, config: getConfigSyncConfig() },
            });
            post({ type: 'toast', payload: { level: 'error', text: errMsg } });
            return;
          }
          const effectivePassphrase =
            explicitPassphrase?.trim() || (await platform.secrets.get(CONFIG_SYNC_PASSPHRASE_SECRET_KEY))?.trim();
          if (!effectivePassphrase) {
            const errMsg = t('sync.missingPassphrase');
            post({
              type: 'configSyncDone',
              payload: { requestId, direction, ok: false, message: errMsg, config: getConfigSyncConfig() },
            });
            post({ type: 'toast', payload: { level: 'error', text: errMsg } });
            return;
          }

          const targetKey = currentSyncTargetKey(storageId);
          if (direction === 'push') {
            const rawLocal = await buildLocalSyncPayload(configSync.includeSecrets);
            const annotated = annotateLocalSyncPayload(rawLocal, localSyncState, targetKey);
            const payload = stampSyncPayloadTimestamps(annotated);
            const pushed = await pushEncryptedConfigSync(adapter, payload, effectivePassphrase, {
              ...(configSync.remoteFileName ? { remoteFileName: configSync.remoteFileName } : {}),
            });
            await saveLocalSyncState(payload, targetKey, pushed.sha256);
            const okMsg = t('sync.pushOk', pushed.fileName);
            configSync = parseConfigSyncConfig({
              ...configSync,
              lastSyncAt: pushed.syncedAt,
              lastSyncAction: 'push',
              lastSyncOk: true,
              lastSyncMessage: okMsg,
            });
            await persistConfigSync();
            deps.pushProviders();
            post({
              type: 'configSyncDone',
              payload: {
                requestId,
                direction: 'push',
                ok: true,
                message: okMsg,
                syncedAt: pushed.syncedAt,
                config: getConfigSyncConfig(),
              },
            });
            post({ type: 'toast', payload: { level: 'info', text: okMsg } });
          } else {
            const pulled = await pullEncryptedConfigSync(adapter, effectivePassphrase, {
              ...(configSync.remoteFileName ? { remoteFileName: configSync.remoteFileName } : {}),
            });
            const rawLocal = await buildLocalSyncPayload(pulled.payload.includesSecrets);
            const localPayload = annotateLocalSyncPayload(rawLocal, localSyncState, targetKey);
            const effectiveStrategy = strategy ?? 'merge';
            const merged = mergeSyncPayloads(localPayload, pulled.payload, effectiveStrategy);
            applyingSyncedInbound = true;
            try {
              await applyLocalGovernanceFromSyncedPayload(merged);
              await deps.applySyncedPayload(merged, effectiveStrategy);
            } finally {
              applyingSyncedInbound = false;
            }
            await saveLocalSyncState(merged, targetKey, pulled.sha256);
            const okMsg = t('sync.pullOk');
            configSync = parseConfigSyncConfig({
              ...configSync,
              lastSyncAt: pulled.syncedAt,
              lastSyncAction: 'pull',
              lastSyncOk: true,
              lastSyncMessage: okMsg,
            });
            await persistConfigSync();
            deps.pushProviders();
            deps.pushAccounts();
            post({
              type: 'configSyncDone',
              payload: {
                requestId,
                direction: 'pull',
                ok: true,
                message: okMsg,
                syncedAt: pulled.syncedAt,
                config: getConfigSyncConfig(),
              },
            });
            post({ type: 'toast', payload: { level: 'info', text: okMsg } });
          }
        } catch (error) {
          const detail = describeFetchError(error);
          const failMsg = t('sync.failed', detail);
          configSync = parseConfigSyncConfig({
            ...configSync,
            lastSyncAt: Date.now(),
            lastSyncAction: direction,
            lastSyncOk: false,
            lastSyncMessage: detail,
          });
          await persistConfigSync();
          deps.pushProviders();
          post({
            type: 'configSyncDone',
            payload: { requestId, direction, ok: false, message: failMsg, config: getConfigSyncConfig() },
          });
          post({ type: 'toast', payload: { level: 'error', text: failMsg } });
        } finally {
          syncInFlight = false;
        }
      });
      return true;
    }

    if (message.type === 'previewSessionRelocation') {
      trackTask(async () => {
        const { requestId, oldPath, newPath } = message.payload;
        try {
          const plan = await previewSessionRelocation(oldPath, newPath, buildRelocationContext());
          post({ type: 'sessionRelocationPreviewed', payload: { requestId, plan } });
        } catch (error) {
          const errMsg = error instanceof Error ? error.message : String(error);
          post({ type: 'sessionRelocationPreviewed', payload: { requestId, error: errMsg } });
        }
      });
      return true;
    }

    if (message.type === 'executeSessionRelocation') {
      trackTask(async () => {
        const { requestId, oldPath, newPath, overwrite } = message.payload;
        try {
          const res = await executeSessionRelocation(oldPath, newPath, {
            ...buildRelocationContext(),
            ...(overwrite !== undefined ? { overwrite } : {}),
          });
          await deps.relocateHaloProjectRefs(res.migratedHaloPaths.oldPath, res.migratedHaloPaths.newPath);
          relocationHistory = [
            res.record,
            ...relocationHistory.filter((item) => item.id !== res.record.id),
          ].slice(0, MAX_RELOCATION_HISTORY);
          await platform.globalState.update(SESSION_RELOCATION_HISTORY_KEY, relocationHistory);
          deps.pushProviders();
          deps.pushProjects();
          const okMsg = t('relocation.executed', res.record.totalSessions);
          post({
            type: 'sessionRelocationDone',
            payload: {
              requestId,
              action: 'execute',
              ok: true,
              message: okMsg,
              record: res.record,
            },
          });
          post({ type: 'toast', payload: { level: 'info', text: okMsg } });
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          const failMsg = t('relocation.failed', detail);
          post({
            type: 'sessionRelocationDone',
            payload: { requestId, action: 'execute', ok: false, message: failMsg },
          });
          post({ type: 'toast', payload: { level: 'error', text: failMsg } });
        }
      });
      return true;
    }

    if (message.type === 'rollbackSessionRelocation') {
      trackTask(async () => {
        const { requestId, relocationId } = message.payload;
        try {
          const res = await rollbackSessionRelocation(relocationId, storageRoot);
          await deps.relocateHaloProjectRefs(res.newPath, res.oldPath);
          let updatedRecord: SessionRelocationRecord | undefined;
          relocationHistory = relocationHistory.map((item) => {
            if (item.id !== relocationId) return item;
            updatedRecord = { ...item, rolledBack: true };
            return updatedRecord;
          });
          await platform.globalState.update(SESSION_RELOCATION_HISTORY_KEY, relocationHistory);
          deps.pushProviders();
          deps.pushProjects();
          const okMsg = t('relocation.rolledBack', res.restoredStores);
          post({
            type: 'sessionRelocationDone',
            payload: {
              requestId,
              action: 'rollback',
              ok: true,
              message: okMsg,
              ...(updatedRecord ? { record: updatedRecord } : {}),
            },
          });
          post({ type: 'toast', payload: { level: 'info', text: okMsg } });
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          const failMsg = t('relocation.failed', detail);
          post({
            type: 'sessionRelocationDone',
            payload: { requestId, action: 'rollback', ok: false, message: failMsg },
          });
          post({ type: 'toast', payload: { level: 'error', text: failMsg } });
        }
      });
      return true;
    }

    return false;
  };

  const flush = async (): Promise<void> => {
    while (pendingTasks.size > 0) {
      await Promise.all([...pendingTasks]);
    }
  };

  const dispose = (): void => {
    disposed = true;
    clearUsageRefreshTimer();
    clearAutoSyncTimer();
    clearLocalRealtimeSync();
  };

  return {
    isStreamContinuationEnabled: () => streamContinuationEnabled,
    getPrivacyMaskingConfig: () => privacyMasking,
    getPrivacyMasker: () => privacyMasker,
    getPrivacyAudit: () => privacyAudit.list(),
    recordPrivacyAudit,
    setPrivacyMaskingEnabled,
    recordUsage,
    getUsageSummary: () => cachedUsageSummary,
    getUsageBudget: () => usageBudget,
    getConfigSyncConfig,
    getRelocationHistory: () => relocationHistory,
    hydrateOnBoot,
    reloadSyncedState: () => {
      streamContinuationEnabled = platform.globalState.get<unknown>(STREAM_CONTINUATION_STORAGE_KEY) === true;
      privacyMasking = parsePrivacyMaskingConfig(
        platform.globalState.get<unknown>(PRIVACY_MASKING_CONFIG_KEY),
      );
      usageBudget = parseUsageBudgetConfig(
        platform.globalState.get<unknown>(USAGE_BUDGET_STORAGE_KEY),
      );
      void rebuildPrivacyMasker().catch(() => undefined);
      if (!disposed) deps.pushProviders();
    },
    syncEncryptedNow: async () => {
      if (syncInFlightPromise) {
        await syncInFlightPromise.catch(() => undefined);
      }
      await runAutoSync('bidirectional', { queueIfBusy: true });
      await flush();
    },
    handleMessage,
    flush,
    dispose,
  };
}
