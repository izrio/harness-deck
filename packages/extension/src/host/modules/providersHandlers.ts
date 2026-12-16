import type {
  BackendChannelBinding,
  HostToWebview,
  ProviderConfig,
  WebviewToHost,
} from '@harness-deck/shared';
import { setBackendChannelSetting } from '../../accounts/AccountStore.ts';
import type { ScopedProviderModelRegistry, SessionChannelStore } from '../../accounts/SessionIsolationStore.ts';
import type { WorkbenchHub } from '../../hub/WorkbenchHub.ts';
import { fetchRemoteProviderModels, type ProviderProxy } from '../../providers/ProviderProxy.ts';
import {
  bindProviderSetting,
  deleteProviderSetting,
  providerSecretKey,
  upsertProviderSetting,
} from '../../providers/ProviderStore.ts';
import type { HostPlatform } from '../HostPlatform.ts';

export interface ProvidersHandlersDeps {
  readonly platform: HostPlatform;
  readonly post: (message: HostToWebview) => void;
  readonly log: (line: string) => void;
  readonly readProviders: () => readonly ProviderConfig[];
  readonly readBackendChannels: () => Readonly<Record<string, BackendChannelBinding>>;
  readonly readProtocolGatewayEnabled: () => boolean;
  readonly apiKeyCache: Map<string, string>;
  readonly providerHasKey: Set<string>;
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
        const { providers: nextProviders, provider: saved } = upsertProviderSetting(deps.readProviders(), message.payload);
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
        await platform.secrets.delete(providerSecretKey(id));
        deps.apiKeyCache.delete(id);
        deps.providerHasKey.delete(id);
        deps.scopedProviderModels.deleteProvider(id);
        deps.sessionChannels.pruneProvider(id);
        const nextProviders = deleteProviderSetting(deps.readProviders(), id);
        await deps.writeSetting(undefined, 'providers', nextProviders.length > 0 ? nextProviders : undefined);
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
        } else if (!deps.hasAnyProviderUsingBackend()) {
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
          const effectiveKey =
            apiKey?.trim() ||
            (providerId
              ? (deps.apiKeyCache.get(providerId) ?? (await platform.secrets.get(providerSecretKey(providerId)))?.trim())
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
      return true;
    }

    return false;
  };
}
