import type { HostSnapshot, HostToWebview, RemoteScope, RemoteState, WebviewToHost } from '@harness-deck/shared';
import { getLocale, t } from '../../i18n.ts';
import { createProxyAwareFetch, createProxyAwareWebSocket, type FetchLike } from '../../providers/proxyFetch.ts';
import { DeviceAuthStore } from '../../remote/DeviceAuthStore.ts';
import { PushService } from '../../remote/PushService.ts';
import { RemoteBridgeServer } from '../../remote/RemoteBridgeServer.ts';
import type { TailscaleExec } from '../../remote/TailscaleService.ts';
import { ImBotManager } from '../../remote/bots/ImBotManager.ts';
import type { ClientHub } from '../ClientHub.ts';
import type { HostPlatform } from '../HostPlatform.ts';

export interface RemoteAccessModuleDeps {
  readonly platform: HostPlatform;
  readonly clientHub: ClientHub;
  readonly post: (message: HostToWebview) => void;
  readonly log: (line: string) => void;
  readonly updateStatusBar: () => void;
  readonly getSnapshot: () => HostSnapshot;
  readonly startIfNeeded: () => void;
  readonly handleWebviewMessage: (message: WebviewToHost, clientId?: string) => void;
  readonly remotePort?: number;
  readonly remoteBindHost?: string;
  readonly remoteStaticToken?: string;
  readonly remoteStaticScope?: RemoteScope;
  readonly tailscaleExec?: TailscaleExec;
  readonly fetchImpl?: FetchLike;
}

export interface RemoteAccessModule {
  readonly deviceAuthStore: DeviceAuthStore;
  readonly pushService: PushService;
  readonly remoteBridge: RemoteBridgeServer;
  readonly imBotManager: ImBotManager;
  readonly currentState: () => RemoteState;
  readonly push: () => void;
  readonly observeHostMessage: (message: HostToWebview) => void;
  readonly restoreOnBoot: () => void;
  readonly handleMessage: (message: WebviewToHost) => boolean;
  readonly dispose: () => Promise<void>;
}

export function createRemoteAccessModule(deps: RemoteAccessModuleDeps): RemoteAccessModule {
  const { platform, clientHub, post, log } = deps;

  const deviceAuthStore = new DeviceAuthStore(platform.globalState, undefined, platform.secrets);
  const pushService = new PushService(platform.globalState, deviceAuthStore, {
    isWindowFocused: () => platform.isWindowFocused(),
    fetchImpl: deps.fetchImpl ?? createProxyAwareFetch(() => platform.settings.getHttpProxy()),
    log,
  });

  let remoteBridge!: RemoteBridgeServer;
  let imBotManager!: ImBotManager;

  const currentState = (): RemoteState => {
    const base = remoteBridge.getState();
    return { ...base, bots: imBotManager.getState() };
  };

  const push = (): void => {
    clientHub.broadcastIde({ type: 'remote', payload: currentState() });
    deps.updateStatusBar();
  };

  remoteBridge = new RemoteBridgeServer({
    hostKind: platform.hostKind,
    globalState: platform.globalState,
    secrets: platform.secrets,
    clientHub,
    deviceAuth: deviceAuthStore,
    pushService,
    ...(platform.webviewDistRoot ? { webviewDistRoot: platform.webviewDistRoot } : {}),
    ...(deps.remotePort !== undefined ? { port: deps.remotePort } : {}),
    ...(deps.remoteBindHost ? { bindHost: deps.remoteBindHost } : {}),
    ...(deps.remoteStaticToken ? { staticAuthToken: deps.remoteStaticToken } : {}),
    ...(deps.remoteStaticScope ? { staticAuthScope: deps.remoteStaticScope } : {}),
    locale: getLocale,
    onWebviewMessage: (msg, clientId) => deps.handleWebviewMessage(msg, clientId),
    onStateChange: () => push(),
    log,
    ...(deps.tailscaleExec ? { tailscaleExec: deps.tailscaleExec } : {}),
    createWebSocket: createProxyAwareWebSocket(() => platform.settings.getHttpProxy()),
  });

  imBotManager = new ImBotManager({
    globalState: platform.globalState,
    secrets: platform.secrets,
    locale: getLocale,
    isWindowFocused: () => platform.isWindowFocused(),
    getSnapshot: () => deps.getSnapshot(),
    ensureBackendStarted: () => deps.startIfNeeded(),
    dispatchMessage: (msg) => deps.handleWebviewMessage(msg, 'ide'),
    onStateChange: () => push(),
    log,
    fetchImpl: deps.fetchImpl ?? createProxyAwareFetch(() => platform.settings.getHttpProxy()),
    createWebSocket: createProxyAwareWebSocket(() => platform.settings.getHttpProxy()),
  });

  const handleMessage = (message: WebviewToHost): boolean => {
    if (message.type === 'setRemoteEnabled') {
      void remoteBridge.setEnabled(message.payload.enabled).then((state) => {
        if (state.error) {
          post({ type: 'toast', payload: { level: 'error', text: t('remote.startFailed', state.error) } });
        }
      });
      return true;
    }
    if (message.type === 'setRemoteConfig') {
      void remoteBridge.updateConfig(message.payload);
      return true;
    }
    if (message.type === 'generateRemotePairing') {
      void remoteBridge.generatePairing(message.payload);
      return true;
    }
    if (message.type === 'clearRemotePairing') {
      remoteBridge.clearPairing();
      return true;
    }
    if (message.type === 'updateRemoteDevice') {
      void remoteBridge.updateDevice(message.payload.deviceId, message.payload).then(({ affectedClientIds }) => {
        if (affectedClientIds.length > 0) {
          const base = deps.getSnapshot();
          const remoteState = currentState();
          const snap: HostSnapshot = {
            ...base,
            ...(base.hostKind === undefined ? { hostKind: platform.hostKind } : {}),
            ...(base.remote === undefined ? { remote: remoteState } : {}),
          };
          for (const cid of affectedClientIds) {
            clientHub.sendTo(cid, { type: 'snapshot', payload: snap });
          }
        }
        post({ type: 'toast', payload: { level: 'info', text: t('remote.deviceUpdated') } });
      });
      return true;
    }
    if (message.type === 'revokeRemoteDevice') {
      void remoteBridge.revokeDevice(message.payload.deviceId).then(() => {
        post({ type: 'toast', payload: { level: 'info', text: t('remote.deviceRevoked') } });
      });
      return true;
    }
    if (message.type === 'disconnectAllRemote') {
      void remoteBridge.disconnectAllRemote().then(() => {
        post({ type: 'toast', payload: { level: 'info', text: t('remote.disconnectedAll') } });
      });
      return true;
    }
    if (message.type === 'refreshRemoteNetwork') {
      void remoteBridge.refreshNetwork(true);
      return true;
    }
    if (message.type === 'probeTailscale') {
      void remoteBridge.probeTailscale();
      return true;
    }
    if (message.type === 'configureTailscaleServe') {
      void remoteBridge.configureTailscaleServe(message.payload.enabled).then((res) => {
        if (!res.ok) {
          post({
            type: 'toast',
            payload: { level: 'error', text: t('remote.tailscaleServeFailed', res.manualCommand) },
          });
        } else {
          post({
            type: 'toast',
            payload: {
              level: 'info',
              text: message.payload.enabled ? t('remote.tailscaleServeEnabled') : t('remote.tailscaleServeDisabled'),
            },
          });
        }
      });
      return true;
    }
    if (message.type === 'probeQuickTunnel') {
      void remoteBridge.probeQuickTunnel();
      return true;
    }
    if (message.type === 'setQuickTunnelEnabled') {
      void remoteBridge.setQuickTunnelEnabled(message.payload.enabled).then((view) => {
        if (message.payload.enabled && view.status === 'error') {
          post({
            type: 'toast',
            payload: { level: 'error', text: t('remote.quickTunnelFailed', view.error ?? 'unknown') },
          });
        } else if (message.payload.enabled && view.url) {
          post({
            type: 'toast',
            payload: { level: 'info', text: t('remote.quickTunnelStarted', view.url) },
          });
        } else if (!message.payload.enabled) {
          post({
            type: 'toast',
            payload: { level: 'info', text: t('remote.quickTunnelStopped') },
          });
        }
      });
      return true;
    }
    if (message.type === 'setRemoteRelayConfig') {
      void remoteBridge.updateRelayConfig(message.payload).then((res) => {
        if (!res.ok) {
          post({
            type: 'toast',
            payload: { level: 'error', text: t('remote.relayConfigInvalid', res.error) },
          });
        } else {
          post({
            type: 'toast',
            payload: { level: 'info', text: t('remote.relayConfigSaved') },
          });
        }
      });
      return true;
    }
    if (message.type === 'setRemoteRelayEnabled') {
      void remoteBridge.setRelayEnabled(message.payload.enabled).then((view) => {
        if (message.payload.enabled && view.status === 'error') {
          post({
            type: 'toast',
            payload: { level: 'error', text: t('remote.relayFailed', view.error ?? 'unknown') },
          });
        } else if (message.payload.enabled && view.publicUrl) {
          post({
            type: 'toast',
            payload: { level: 'info', text: t('remote.relayConnected', view.publicUrl) },
          });
        } else if (!message.payload.enabled) {
          post({
            type: 'toast',
            payload: { level: 'info', text: t('remote.relayStopped') },
          });
        }
      });
      return true;
    }
    if (message.type === 'setRemotePushConfig') {
      void pushService.updateConfig(message.payload).then(() => push());
      return true;
    }
    if (message.type === 'testRemotePush') {
      const externalUrl = remoteBridge.buildSessionUrl();
      void pushService
        .dispatch(
          {
            kind: 'test',
            title: 'Halo',
            body: t('remote.pushTestBody'),
            ...(externalUrl ? { externalUrl } : {}),
          },
          { ignoreFocusCheck: true },
        )
        .then((res) => {
          if (res.webPushSent > 0 || res.webhookSent) {
            post({ type: 'toast', payload: { level: 'info', text: t('remote.pushTestOk') } });
          } else {
            post({ type: 'toast', payload: { level: 'info', text: t('remote.pushTestNone') } });
          }
        });
      return true;
    }
    if (message.type === 'updateImBotChannel') {
      void imBotManager.updateChannel(message.payload);
      return true;
    }
    if (message.type === 'generateImBotPairing') {
      imBotManager.generatePairing(message.payload.platform);
      return true;
    }
    if (message.type === 'clearImBotPairing') {
      imBotManager.clearPairing();
      return true;
    }
    if (message.type === 'revokeImBotUser') {
      void imBotManager.revokeBoundUser(message.payload.id).then((removed) => {
        if (removed) {
          post({ type: 'toast', payload: { level: 'info', text: t('remote.imBotUserRevoked') } });
        }
      });
      return true;
    }
    if (message.type === 'testImBotChannel') {
      void imBotManager.testChannel(message.payload.platform).then((res) => {
        if (res.ok) {
          post({
            type: 'toast',
            payload: { level: 'info', text: t('remote.imBotTestOk', res.detail ?? 'OK') },
          });
        } else {
          post({
            type: 'toast',
            payload: { level: 'error', text: t('remote.imBotTestFailed', res.detail ?? 'unknown') },
          });
        }
      });
      return true;
    }
    return false;
  };

  return {
    deviceAuthStore,
    pushService,
    remoteBridge,
    imBotManager,
    currentState,
    push,
    observeHostMessage: (message) => imBotManager.observeHostMessage(message),
    restoreOnBoot: () => {
      void remoteBridge.restoreIfEnabled().then(() => push());
      void imBotManager.restoreEnabled().then(() => push());
    },
    handleMessage,
    dispose: async () => {
      await imBotManager.dispose();
      await remoteBridge.stop();
    },
  };
}
