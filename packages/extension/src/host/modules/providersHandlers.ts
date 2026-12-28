import type {
  BackendChannelBinding,
  HostToWebview,
  ProviderConfig,
  RoutingGroupConfig,
  SceneProfilesState,
  WebviewToHost,
} from '@harness-deck/shared';
import { setBackendChannelSetting } from '../../accounts/AccountStore.ts';
import { pruneDeletedReferencesFromProfiles } from '../../accounts/SceneProfileStore.ts';
import type { ScopedProviderModelRegistry, SessionChannelStore } from '../../accounts/SessionIsolationStore.ts';
import type { WorkbenchHub } from '../../hub/WorkbenchHub.ts';
import { t } from '../../i18n.ts';
import { fetchRemoteProviderModels, type ProviderProxy } from '../../providers/ProviderProxy.ts';
import { createProviderProxyFetch, describeFetchError } from '../../providers/proxyFetch.ts';
import {
  bindProviderSetting,
  deleteProviderSetting,
  deleteRoutingGroupSetting,
  normalizeProviderId,
  providerPoolSecretKey,
  providerSecretKey,
  pruneProviderFromRoutingGroups,
  upsertProviderSetting,
  upsertRoutingGroupSetting,
} from '../../providers/ProviderStore.ts';
import type { HostPlatform } from '../HostPlatform.ts';

export interface ProvidersHandlersDeps {
  readonly platform: HostPlatform;
  readonly post: (message: HostToWebview) => void;
  readonly log: (line: string) => void;
  readonly readProviders: () => readonly ProviderConfig[];
  readonly readRoutingGroups: () => readonly RoutingGroupConfig[];
  readonly saveRoutingGroups: (groups: readonly RoutingGroupConfig[]) => Promise<void>;
  readonly readSceneProfiles: () => SceneProfilesState;
  readonly saveSceneProfiles: (state: SceneProfilesState) => Promise<void>;
  readonly readBackendChannels: () => Readonly<Record<string, BackendChannelBinding>>;
  readonly readProtocolGatewayEnabled: () => boolean;
  readonly apiKeyCache: Map<string, string>;
  readonly providerHasKey: Set<string>;
  readonly providerPoolHasKey: Map<string, Set<string>>;
  readonly providerPoolKeyCache: Map<string, Map<string, string>>;
  readonly scopedProviderModels: ScopedProviderModelRegistry;
  readonly sessionChannels: SessionChannelStore;
  readonly providerProxy: ProviderProxy;
  readonly writeSetting: (section: string | undefined, key: string, value: unknown) => Promise<void>;
  readonly getHub: () => WorkbenchHub | undefined;
  readonly hasAnyProviderUsingBackend: () => boolean;
  readonly clearGatewayLogTimer: () => void;
  readonly pushProviders: () => void;
  readonly pushAccounts: () => void;
  readonly syncManagedBackendsForChannelChange: (onlyBackendId?: string) => void;
}

export function createProvidersMessageHandler(deps: ProvidersHandlersDeps): (message: WebviewToHost) => boolean {
  const { platform, post, log } = deps;

  return (message: WebviewToHost): boolean => {
    if (message.type === 'upsertProvider') {
      void (async () => {
        const existingProviders = deps.readProviders();
        const { providers: nextProviders, provider: saved } = upsertProviderSetting(existingProviders, message.payload);
        const prevProvider = existingProviders.find((p) => p.id === saved.id);

        if (message.payload.apiKey !== undefined) {
          const cleanKey = message.payload.apiKey.trim();
          if (cleanKey) {
            await platform.secrets.store(providerSecretKey(saved.id), cleanKey);
            deps.apiKeyCache.set(saved.id, cleanKey);
            deps.providerHasKey.add(saved.id);
          } else {
            await platform.secrets.delete(providerSecretKey(saved.id));
            deps.apiKeyCache.delete(saved.id);
            deps.providerHasKey.delete(saved.id);
          }
        }

        // 多 API Key 槽位池密钥增删与同步（明文仅存 SecretStorage）
        if (message.payload.keyPool !== undefined) {
          const savedSlots = saved.keyPool ?? [];
          const savedSlotIds = new Set(savedSlots.map((slot) => slot.id));
          const poolHas = deps.providerPoolHasKey.get(saved.id) ?? new Set<string>();
          const poolCache = deps.providerPoolKeyCache.get(saved.id) ?? new Map<string, string>();
          const incomingActive = message.payload.keyPool.filter((entry) => entry.remove !== true);
          const usedIncoming = new Set<number>();

          for (const slot of savedSlots) {
            let matchIdx = incomingActive.findIndex(
              (entry, idx) =>
                !usedIncoming.has(idx) &&
                typeof entry.id === 'string' &&
                entry.id.trim().length > 0 &&
                normalizeProviderId(entry.id) === slot.id,
            );
            if (matchIdx < 0) {
              matchIdx = incomingActive.findIndex(
                (entry, idx) =>
                  !usedIncoming.has(idx) && (!entry.id || normalizeProviderId(entry.id).length === 0),
              );
            }
            if (matchIdx < 0) continue;
            usedIncoming.add(matchIdx);
            const incoming = incomingActive[matchIdx]!;
            if (incoming.apiKey !== undefined) {
              const cleanSlotKey = incoming.apiKey.trim();
              if (cleanSlotKey) {
                await platform.secrets.store(providerPoolSecretKey(saved.id, slot.id), cleanSlotKey);
                poolHas.add(slot.id);
                poolCache.set(slot.id, cleanSlotKey);
              } else {
                await platform.secrets.delete(providerPoolSecretKey(saved.id, slot.id));
                poolHas.delete(slot.id);
                poolCache.delete(slot.id);
              }
            }
          }

          const removedSlotIds = new Set<string>();
          for (const prevSlot of prevProvider?.keyPool ?? []) {
            if (!savedSlotIds.has(prevSlot.id)) {
              removedSlotIds.add(prevSlot.id);
            }
          }
          for (const entry of message.payload.keyPool) {
            if (entry.remove === true && entry.id?.trim()) {
              const normalized = normalizeProviderId(entry.id);
              if (normalized && !savedSlotIds.has(normalized)) {
                removedSlotIds.add(normalized);
              }
            }
          }
          for (const removedId of removedSlotIds) {
            await platform.secrets.delete(providerPoolSecretKey(saved.id, removedId));
            poolHas.delete(removedId);
            poolCache.delete(removedId);
          }

          if (poolHas.size > 0) {
            deps.providerPoolHasKey.set(saved.id, poolHas);
          } else {
            deps.providerPoolHasKey.delete(saved.id);
          }
          if (poolCache.size > 0) {
            deps.providerPoolKeyCache.set(saved.id, poolCache);
          } else {
            deps.providerPoolKeyCache.delete(saved.id);
          }
        }
        const hasOpenAiUrl = Boolean(saved.openaiChatUrl?.trim() || saved.openaiResponsesUrl?.trim());
        const needsGateway =
          hasOpenAiUrl &&
          (saved.convertOpenaiToAnthropic === true ||
            (!saved.anthropicUrl?.trim() && saved.boundBackendIds.includes('claude')));
        if (needsGateway && !deps.readProtocolGatewayEnabled()) {
          await deps.writeSetting(undefined, 'protocolGateway', true);
        }
        if (needsGateway || deps.readProtocolGatewayEnabled()) {
          await deps.providerProxy.ensureStarted().catch((err: unknown) => log(`启动本地协议转换网关失败：${String(err)}`));
        }
        await deps.writeSetting(undefined, 'providers', nextProviders.length > 0 ? nextProviders : undefined);

        let nextChannels = deps.readBackendChannels();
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
          await deps.writeSetting(
            undefined,
            'backendChannels',
            Object.keys(nextChannels).length > 0 ? nextChannels : undefined,
          );
        }
        await deps.getHub()?.syncProviderAgentBindings(saved);
        deps.pushProviders();
        deps.pushAccounts();
      })();
      return true;
    }

    if (message.type === 'deleteProvider') {
      void (async () => {
        const id = message.payload.id;
        const existingProviders = deps.readProviders();
        const existingProvider = existingProviders.find((p) => p.id === id);
        await platform.secrets.delete(providerSecretKey(id));
        const slotIdsToDelete = new Set<string>();
        for (const slot of existingProvider?.keyPool ?? []) {
          slotIdsToDelete.add(slot.id);
        }
        for (const cachedSlotId of deps.providerPoolHasKey.get(id) ?? []) {
          slotIdsToDelete.add(cachedSlotId);
        }
        await Promise.all(
          [...slotIdsToDelete].map((slotId) => platform.secrets.delete(providerPoolSecretKey(id, slotId))),
        );
        deps.apiKeyCache.delete(id);
        deps.providerHasKey.delete(id);
        deps.providerPoolHasKey.delete(id);
        deps.providerPoolKeyCache.delete(id);
        deps.providerProxy.resetCooldown(id);
        deps.scopedProviderModels.deleteProvider(id);
        deps.sessionChannels.pruneProvider(id);
        const nextProviders = deleteProviderSetting(existingProviders, id);
        await deps.writeSetting(undefined, 'providers', nextProviders.length > 0 ? nextProviders : undefined);

        const currentGroups = deps.readRoutingGroups();
        const prunedGroups = pruneProviderFromRoutingGroups(currentGroups, id);
        if (prunedGroups !== currentGroups) {
          await deps.saveRoutingGroups(prunedGroups);
        }

        const currentProfiles = deps.readSceneProfiles();
        const prunedProfiles = pruneDeletedReferencesFromProfiles(currentProfiles, { deletedProviderId: id });
        if (prunedProfiles !== currentProfiles) {
          await deps.saveSceneProfiles(prunedProfiles);
        }

        let nextChannels = deps.readBackendChannels();
        let channelsChanged = false;
        for (const [bid, binding] of Object.entries(nextChannels)) {
          if (binding.mode === 'provider' && binding.providerId === id) {
            nextChannels = setBackendChannelSetting(nextChannels, bid, { mode: 'official' });
            channelsChanged = true;
          }
        }
        if (channelsChanged) {
          await deps.writeSetting(
            undefined,
            'backendChannels',
            Object.keys(nextChannels).length > 0 ? nextChannels : undefined,
          );
        }
        await deps.getHub()?.clearProviderAgentBindings(id);
        deps.pushProviders();
        deps.pushAccounts();
      })();
      return true;
    }

    if (message.type === 'setProtocolGateway') {
      void (async () => {
        const enabled = message.payload.enabled;
        await deps.writeSetting(undefined, 'protocolGateway', enabled ? true : undefined);
        if (enabled) {
          await deps.providerProxy.ensureStarted().catch((err: unknown) => log(`启动本地协议转换网关失败：${String(err)}`));
        } else if (!deps.hasAnyProviderUsingBackend() && deps.readRoutingGroups().length === 0) {
          await deps.providerProxy.dispose();
        }
        deps.pushProviders();
        deps.syncManagedBackendsForChannelChange();
      })();
      return true;
    }

    if (message.type === 'clearProtocolGatewayLogs') {
      deps.clearGatewayLogTimer();
      deps.providerProxy.clearLogs();
      deps.pushProviders();
      return true;
    }

    if (message.type === 'bindProviderAgents') {
      void (async () => {
        const nextProviders = bindProviderSetting(
          deps.readProviders(),
          message.payload.id,
          message.payload.boundBackendIds,
          message.payload.boundAgentIds,
        );
        await deps.writeSetting(undefined, 'providers', nextProviders.length > 0 ? nextProviders : undefined);
        let nextChannels = deps.readBackendChannels();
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
          await deps.writeSetting(
            undefined,
            'backendChannels',
            Object.keys(nextChannels).length > 0 ? nextChannels : undefined,
          );
        }
        const updated = nextProviders.find((p) => p.id === message.payload.id);
        if (updated) await deps.getHub()?.syncProviderAgentBindings(updated);
        deps.pushProviders();
        deps.pushAccounts();
      })();
      return true;
    }

    if (message.type === 'fetchProviderModels') {
      void (async () => {
        const { requestId, providerId, apiKey, anthropicUrl, openaiChatUrl, openaiResponsesUrl } = message.payload;
        try {
          const existingProvider = providerId
            ? deps.readProviders().find((p) => p.id === providerId)
            : undefined;
          let effectiveKey = apiKey?.trim() || undefined;
          if (!effectiveKey && existingProvider) {
            // 仅当请求的全部端点 origin 均属于已保存服务商的端点 origin 时，才允许复用已保存密钥，防止跨源外泄。
            const allowedOrigins = new Set<string>();
            for (const savedUrl of [
              existingProvider.anthropicUrl,
              existingProvider.openaiChatUrl,
              existingProvider.openaiResponsesUrl,
            ]) {
              const trimmed = savedUrl?.trim();
              if (!trimmed) continue;
              try {
                allowedOrigins.add(new URL(trimmed).origin);
              } catch {
                // ignore invalid saved url
              }
            }
            const requestedUrls = [anthropicUrl, openaiChatUrl, openaiResponsesUrl]
              .map((u) => u?.trim())
              .filter((u): u is string => Boolean(u));
            const allMatch =
              requestedUrls.length > 0 &&
              requestedUrls.every((raw) => {
                try {
                  return allowedOrigins.has(new URL(raw).origin);
                } catch {
                  return false;
                }
              });
            if (!allMatch) {
              post({
                type: 'providerModelsFetched',
                payload: {
                  requestId,
                  models: [],
                  error: 'Endpoint origin does not match the saved provider. Please re-enter the API key.',
                },
              });
              return;
            }
            effectiveKey =
              deps.apiKeyCache.get(existingProvider.id) ??
              (await platform.secrets.get(providerSecretKey(existingProvider.id)))?.trim();
            if (!effectiveKey && existingProvider.keyPool?.length) {
              const poolCache = deps.providerPoolKeyCache.get(existingProvider.id);
              for (const slot of existingProvider.keyPool) {
                if (slot.disabled) continue;
                const slotKey =
                  poolCache?.get(slot.id)?.trim() ??
                  (await platform.secrets.get(providerPoolSecretKey(existingProvider.id, slot.id)))?.trim();
                if (slotKey) {
                  effectiveKey = slotKey;
                  break;
                }
              }
            }
          }
          const fetchImpl = createProviderProxyFetch(
            existingProvider
              ? {
                  ...(existingProvider.proxyMode ? { proxyMode: existingProvider.proxyMode } : {}),
                  ...(existingProvider.proxyUrl ? { proxyUrl: existingProvider.proxyUrl } : {}),
                }
              : {},
            () => platform.settings.getHttpProxy(),
          );
          const models = await fetchRemoteProviderModels({
            ...(effectiveKey ? { apiKey: effectiveKey } : {}),
            ...(anthropicUrl ? { anthropicUrl } : {}),
            ...(openaiChatUrl ? { openaiChatUrl } : {}),
            ...(openaiResponsesUrl ? { openaiResponsesUrl } : {}),
            fetchImpl,
          });
          post({ type: 'providerModelsFetched', payload: { requestId, models } });
        } catch (error) {
          const errMsg = describeFetchError(error);
          post({ type: 'providerModelsFetched', payload: { requestId, models: [], error: errMsg } });
        }
      })();
      return true;
    }

    if (message.type === 'upsertRoutingGroup') {
      void (async () => {
        try {
          const { groups: nextGroups, group: saved } = upsertRoutingGroupSetting(
            deps.readRoutingGroups(),
            message.payload,
          );
          await deps.saveRoutingGroups(nextGroups);
          await deps.providerProxy
            .ensureStarted()
            .catch((err: unknown) => log(`启动本地协议转换网关失败：${String(err)}`));
          deps.pushProviders();
          post({ type: 'toast', payload: { level: 'info', text: t('routing.saved', saved.name) } });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          post({ type: 'toast', payload: { level: 'error', text: msg } });
        }
      })();
      return true;
    }

    if (message.type === 'deleteRoutingGroup') {
      void (async () => {
        try {
          const currentGroups = deps.readRoutingGroups();
          const target = currentGroups.find((g) => g.id === message.payload.id);
          const nextGroups = deleteRoutingGroupSetting(currentGroups, message.payload.id);
          await deps.saveRoutingGroups(nextGroups);
          deps.pushProviders();
          if (target) {
            post({ type: 'toast', payload: { level: 'info', text: t('routing.deleted', target.name) } });
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          post({ type: 'toast', payload: { level: 'error', text: msg } });
        }
      })();
      return true;
    }

    if (message.type === 'testRoutingGroup') {
      const { requestId, id } = message.payload;
      const result = deps.providerProxy.testRoutingGroup(id);
      post({
        type: 'routingGroupTested',
        payload: {
          requestId,
          groupId: id,
          ok: result.ok,
          ...(result.decision ? { decision: result.decision } : {}),
          ...(result.error ? { error: result.error } : {}),
        },
      });
      return true;
    }

    return false;
  };
}
