import type {
  CloudEnvironmentStatus,
  HostSnapshot,
  HostToWebview,
  ProjectsState,
  RecentProject,
  RemoteState,
  RemoteStoragesState,
  WebviewToHost,
} from '@harness-deck/shared';
import { t } from '../../i18n.ts';
import { createProxyAwareFetch, createProxyAwareWebSocket } from '../../providers/proxyFetch.ts';
import { CloudEnvironmentStore, parseCloudPairingInput } from '../../remote/CloudEnvironmentStore.ts';
import { CloudHostConnection, pairWithCloudHost } from '../../remote/CloudHostClient.ts';
import { SshRemoteTunnelManager } from '../../remote/SshRemoteTunnelManager.ts';
import type { ClientHub } from '../ClientHub.ts';
import type { HostPlatform } from '../HostPlatform.ts';

/** 处于云环境代理模式时，仍由本地宿主直接处理的消息集合（确保随时可管理本地项目、云环境和宿主配置）。 */
const LOCAL_ONLY_IN_CLOUD_MODE: ReadonlySet<WebviewToHost['type']> = new Set([
  'addRecentProject',
  'removeRecentProject',
  'openSettings',
  'showLogs',
  'openExternal',
  'copyToClipboard',
  'setPreferences',
  'setAppearance',
  'setRemoteEnabled',
  'setRemoteConfig',
  'generateRemotePairing',
  'clearRemotePairing',
  'updateRemoteDevice',
  'revokeRemoteDevice',
  'disconnectAllRemote',
  'refreshRemoteNetwork',
  'probeTailscale',
  'configureTailscaleServe',
  'probeQuickTunnel',
  'setQuickTunnelEnabled',
  'setRemoteRelayConfig',
  'setRemoteRelayEnabled',
  'setRemotePushConfig',
  'testRemotePush',
  'updateImBotChannel',
  'generateImBotPairing',
  'clearImBotPairing',
  'revokeImBotUser',
  'testImBotChannel',
]);

const PASSIVE_CLOUD_MESSAGES: ReadonlySet<WebviewToHost['type']> = new Set([
  'refreshSourceControl',
  'fetchQuota',
  'searchFiles',
  'listWorkspaceFiles',
  'loadImage',
  'loadMarkdownImage',
  'fetchSkillMarket',
  'fetchSkillMarketDetail',
  'fetchMcpMarket',
  'fetchMcpMarketDetail',
]);

const ALLOWED_LOCAL_POST_IN_CLOUD_MODE: ReadonlySet<HostToWebview['type']> = new Set([
  'projects',
  'toast',
  'remote',
  'remoteStorages',
  'remoteStorageAuthProgress',
  'remoteFilesListed',
  'remoteFileActionDone',
  'diffContent',
]);

export interface CloudProxyState {
  activeEnvId?: string;
  connection?: CloudHostConnection;
  status: CloudEnvironmentStatus;
  error?: string;
  cloudRecent: readonly RecentProject[];
  lastSnapshot?: HostSnapshot;
}

export interface CloudProxyModuleDeps {
  readonly platform: HostPlatform;
  readonly clientHub: ClientHub;
  readonly post: (message: HostToWebview) => void;
  readonly log: (line: string) => void;
  readonly getClientId: () => string | undefined;
  readonly getLocalSnapshot: () => HostSnapshot;
  readonly getProjectsState: () => ProjectsState;
  readonly pushProjects: () => void;
  readonly getRemoteState: () => RemoteState | undefined;
  readonly getRemoteStoragesState: () => RemoteStoragesState;
  readonly checkGitStateNow: () => void;
  readonly fetchImpl?: typeof fetch;
}

export interface CloudProxyModule {
  readonly store: CloudEnvironmentStore;
  readonly state: CloudProxyState;
  readonly shouldSuppressLocalPost: (message: HostToWebview) => boolean;
  readonly handleManagementMessage: (message: WebviewToHost) => boolean;
  readonly handleProxyRouting: (message: WebviewToHost) => boolean;
  readonly disconnect: (restoreLocalSnapshot: boolean, notifyToast?: boolean) => void;
  readonly dispose: () => void;
}

export function createCloudProxyModule(deps: CloudProxyModuleDeps): CloudProxyModule {
  const { platform, clientHub, post, log } = deps;
  const store = new CloudEnvironmentStore(platform.globalState, platform.secrets);
  const sshTunnelManager = new SshRemoteTunnelManager();
  let cloudConnectSeq = 0;

  const state: CloudProxyState = {
    status: 'disconnected',
    cloudRecent: [],
  };

  const mergeCloudSnapshot = (remoteSnapshot: HostSnapshot): HostSnapshot => {
    const localProjects = deps.getProjectsState();
    const mergedProjects: ProjectsState = {
      ...localProjects,
      ...(remoteSnapshot.projects?.configs
        ? { configs: { ...localProjects.configs, ...remoteSnapshot.projects.configs } }
        : {}),
    };
    const remoteState = deps.getRemoteState();
    return {
      ...remoteSnapshot,
      hostKind: platform.hostKind,
      projects: mergedProjects,
      remoteStorages: deps.getRemoteStoragesState(),
      ...(remoteState ? { remote: remoteState } : {}),
    };
  };

  const syncRemoteProjectMetadata = async (
    envId: string,
    remotePath: string | undefined,
    remoteFolderName: string | undefined,
    recent: readonly RecentProject[] | undefined,
  ): Promise<void> => {
    if (state.activeEnvId !== envId) return;
    if (recent) {
      state.cloudRecent = recent;
    }
    const existing = store.get(envId);
    if (!existing) return;
    const nextPath = remotePath?.trim() || existing.remoteProjectPath;
    const nextName =
      remoteFolderName?.trim() ||
      (nextPath ? (nextPath.split(/[\\/]+/u).filter(Boolean).pop() ?? nextPath) : existing.remoteProjectName);
    if (nextPath !== existing.remoteProjectPath || nextName !== existing.remoteProjectName) {
      await store.update(envId, {
        ...(nextName ? { remoteProjectName: nextName } : {}),
        ...(nextPath ? { remoteProjectPath: nextPath } : {}),
      });
    }
  };

  const pushLocalSnapshotNow = (): void => {
    const localSnap = deps.getLocalSnapshot();
    const remoteState = deps.getRemoteState();
    clientHub.broadcast({
      type: 'snapshot',
      payload: {
        ...localSnap,
        hostKind: platform.hostKind,
        projects: deps.getProjectsState(),
        ...(remoteState ? { remote: remoteState } : {}),
      },
    });
  };

  const disconnect = (restoreLocalSnapshot: boolean, notifyToast = false): void => {
    cloudConnectSeq += 1;
    const prevEnvId = state.activeEnvId;
    const wasActive = Boolean(prevEnvId);
    state.connection?.dispose();
    state.connection = undefined;
    if (prevEnvId) sshTunnelManager.close(prevEnvId);
    state.activeEnvId = undefined;
    state.status = 'disconnected';
    state.error = undefined;
    state.cloudRecent = [];
    state.lastSnapshot = undefined;
    if (restoreLocalSnapshot) {
      pushLocalSnapshotNow();
      deps.checkGitStateNow();
    } else {
      deps.pushProjects();
    }
    if (wasActive && notifyToast) {
      post({ type: 'toast', payload: { level: 'info', text: t('cloud.disconnected') } });
    }
  };

  const connect = async (envId: string): Promise<void> => {
    const seq = ++cloudConnectSeq;
    const entry = store.get(envId);
    if (!entry) {
      post({ type: 'toast', payload: { level: 'error', text: t('cloud.notFound') } });
      return;
    }

    state.connection?.dispose();
    state.connection = undefined;
    state.activeEnvId = envId;
    state.status = 'connecting';
    state.error = undefined;
    state.cloudRecent = [];
    state.lastSnapshot = undefined;
    deps.pushProjects();

    let effectiveEndpointUrl = entry.endpointUrl;
    let cookieValue = await store.getCookie(envId);
    if (seq !== cloudConnectSeq) return;

    if (entry.provider === 'ssh' && entry.ssh) {
      try {
        const tunnel = await sshTunnelManager.connect(envId, entry.ssh, () => {
          if (state.activeEnvId === envId && state.status === 'connected') {
            state.status = 'reconnecting';
            deps.pushProjects();
          }
        });
        if (seq !== cloudConnectSeq) {
          sshTunnelManager.close(envId);
          return;
        }
        effectiveEndpointUrl = tunnel.localEndpointUrl;
        if (!cookieValue && tunnel.pairingCode) {
          const paired = await pairWithCloudHost({
            endpointUrl: effectiveEndpointUrl,
            code: tunnel.pairingCode,
            deviceName: `Halo (${platform.hostKind})`,
          });
          if (seq !== cloudConnectSeq) return;
          if (!paired.ok) {
            sshTunnelManager.close(envId);
            state.status = 'error';
            state.error = paired.error;
            deps.pushProjects();
            post({ type: 'toast', payload: { level: 'error', text: t('cloud.pairFailed', paired.error) } });
            return;
          }
          cookieValue = paired.cookieValue;
          await store.setCookie(envId, cookieValue);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (seq !== cloudConnectSeq) return;
        state.status = 'error';
        state.error = msg;
        deps.pushProjects();
        post({ type: 'toast', payload: { level: 'error', text: t('cloud.pairFailed', msg) } });
        return;
      }
    }

    if (!cookieValue) {
      state.status = 'error';
      deps.pushProjects();
      post({ type: 'toast', payload: { level: 'error', text: t('cloud.missingCredentials') } });
      return;
    }

    const conn = new CloudHostConnection({
      envId,
      endpointUrl: effectiveEndpointUrl,
      cookieValue,
      createWebSocket: createProxyAwareWebSocket(() => platform.settings.getHttpProxy()),
      log,
      onStatusChange: (status, error) => {
        if (state.activeEnvId !== envId) return;
        const prevStatus = state.status;
        state.status = status;
        state.error = error;
        if (status === 'connected') {
          void store.update(envId, { lastConnectedAt: Date.now() }).then(() => {
            if (state.activeEnvId === envId) {
              deps.pushProjects();
            }
          });
          if (prevStatus !== 'connected') {
            post({ type: 'toast', payload: { level: 'info', text: t('cloud.connected', entry.name) } });
          }
        }
        deps.pushProjects();
      },
      onMessage: (remoteMsg) => {
        if (state.activeEnvId !== envId) return;
        if (remoteMsg.type === 'snapshot') {
          void syncRemoteProjectMetadata(
            envId,
            remoteMsg.payload.projects?.currentPath,
            remoteMsg.payload.session.folder,
            remoteMsg.payload.projects?.recent,
          ).then(() => {
            if (state.activeEnvId !== envId) return;
            const merged = mergeCloudSnapshot(remoteMsg.payload);
            state.lastSnapshot = merged;
            clientHub.broadcast({ type: 'snapshot', payload: merged });
          });
          return;
        }
        if (remoteMsg.type === 'projects') {
          void syncRemoteProjectMetadata(
            envId,
            remoteMsg.payload.currentPath,
            undefined,
            remoteMsg.payload.recent,
          ).then(() => {
            if (state.activeEnvId !== envId) return;
            deps.pushProjects();
          });
          return;
        }
        clientHub.broadcast(remoteMsg);
      },
    });
    state.connection = conn;
    conn.start();
  };

  const handleManagementMessage = (message: WebviewToHost): boolean => {
    if (message.type === 'addCloudEnvironment') {
      void (async () => {
        if (message.payload.provider === 'ssh' && message.payload.ssh) {
          const ssh = message.payload.ssh;
          const entry = await store.add({
            name: message.payload.name?.trim() || ssh.host,
            endpointUrl: `ssh://${ssh.host}`,
            provider: 'ssh',
            ssh,
            remoteProjectPath: ssh.remotePath,
          });
          deps.pushProjects();
          post({ type: 'toast', payload: { level: 'info', text: t('cloud.added', entry.name) } });
          if (message.payload.connectNow !== false) {
            await connect(entry.id);
          }
          return;
        }
        const parsed = parseCloudPairingInput(message.payload.pairingUrlOrEndpoint ?? '', message.payload.pairingCode);
        if (!parsed) {
          post({ type: 'toast', payload: { level: 'error', text: t('cloud.invalidEndpoint') } });
          return;
        }
        if (!parsed.pairingCode) {
          post({ type: 'toast', payload: { level: 'error', text: t('cloud.pairingCodeRequired') } });
          return;
        }
        const fetchImpl = deps.fetchImpl ?? createProxyAwareFetch(() => platform.settings.getHttpProxy());
        const paired = await pairWithCloudHost({
          endpointUrl: parsed.endpointUrl,
          code: parsed.pairingCode,
          deviceName: `Halo (${platform.hostKind})`,
          fetchImpl,
        });
        if (!paired.ok) {
          post({ type: 'toast', payload: { level: 'error', text: t('cloud.pairFailed', paired.error) } });
          return;
        }
        const entry = await store.add(
          {
            name: message.payload.name?.trim() || parsed.suggestedName,
            endpointUrl: parsed.endpointUrl,
            provider: message.payload.provider ?? parsed.inferredProvider,
          },
          paired.cookieValue,
        );
        deps.pushProjects();
        post({ type: 'toast', payload: { level: 'info', text: t('cloud.added', entry.name) } });
        if (message.payload.connectNow !== false) {
          await connect(entry.id);
        }
      })();
      return true;
    }

    if (message.type === 'updateCloudEnvironment') {
      void (async () => {
        const existing = store.get(message.payload.id);
        if (!existing) {
          post({ type: 'toast', payload: { level: 'error', text: t('cloud.notFound') } });
          return;
        }
        let nextEndpoint = existing.endpointUrl;
        let nextCookie: string | undefined;
        let nextProvider = message.payload.provider ?? existing.provider;
        if (message.payload.pairingUrlOrEndpoint || message.payload.pairingCode) {
          const parsed = parseCloudPairingInput(
            message.payload.pairingUrlOrEndpoint ?? existing.endpointUrl,
            message.payload.pairingCode,
          );
          if (!parsed) {
            post({ type: 'toast', payload: { level: 'error', text: t('cloud.invalidEndpoint') } });
            return;
          }
          nextEndpoint = parsed.endpointUrl;
          if (!message.payload.provider) {
            nextProvider = existing.provider;
          }
          if (parsed.pairingCode) {
            const fetchImpl = deps.fetchImpl ?? createProxyAwareFetch(() => platform.settings.getHttpProxy());
            const paired = await pairWithCloudHost({
              endpointUrl: parsed.endpointUrl,
              code: parsed.pairingCode,
              deviceName: `Halo (${platform.hostKind})`,
              fetchImpl,
            });
            if (!paired.ok) {
              post({ type: 'toast', payload: { level: 'error', text: t('cloud.pairFailed', paired.error) } });
              return;
            }
            nextCookie = paired.cookieValue;
          }
        }
        const updated = await store.update(
          existing.id,
          {
            ...(message.payload.name !== undefined ? { name: message.payload.name } : {}),
            endpointUrl: message.payload.ssh ? `ssh://${message.payload.ssh.host}` : nextEndpoint,
            provider: nextProvider,
            ...(message.payload.ssh ? { ssh: message.payload.ssh, remoteProjectPath: message.payload.ssh.remotePath } : {}),
          },
          nextCookie,
        );
        deps.pushProjects();
        if (updated) {
          post({ type: 'toast', payload: { level: 'info', text: t('cloud.updated', updated.name) } });
          if (
            message.payload.reconnect ||
            (state.activeEnvId === updated.id && (nextCookie || nextEndpoint !== existing.endpointUrl))
          ) {
            await connect(updated.id);
          }
        }
      })();
      return true;
    }

    if (message.type === 'connectCloudEnvironment') {
      void connect(message.payload.id);
      return true;
    }

    if (message.type === 'disconnectCloudEnvironment') {
      disconnect(true, true);
      return true;
    }

    if (message.type === 'removeCloudEnvironment') {
      void (async () => {
        const existing = store.get(message.payload.id);
        if (state.activeEnvId === message.payload.id) {
          disconnect(true, false);
        }
        const removed = await store.remove(message.payload.id);
        deps.pushProjects();
        if (removed && existing) {
          post({ type: 'toast', payload: { level: 'info', text: t('cloud.removed', existing.name) } });
        }
      })();
      return true;
    }

    if (message.type === 'switchCloudProject') {
      if (state.connection) {
        const sent = state.connection.send({
          type: 'openProject',
          payload: { path: message.payload.path, inPlace: true },
        });
        if (!sent) {
          post({ type: 'toast', payload: { level: 'error', text: t('cloud.notConnected') } });
        }
      }
      return true;
    }

    return false;
  };

  const handleProxyRouting = (message: WebviewToHost): boolean => {
    if (!state.activeEnvId) return false;
    if (message.type === 'openProject') {
      disconnect(true, false);
      return false;
    }
    if (message.type === 'ready') {
      const clientId = deps.getClientId();
      const snap = state.lastSnapshot
        ? mergeCloudSnapshot(state.lastSnapshot)
        : mergeCloudSnapshot(deps.getLocalSnapshot());
      if (clientId) {
        clientHub.sendTo(clientId, { type: 'snapshot', payload: snap });
      } else {
        clientHub.broadcast({ type: 'snapshot', payload: snap });
      }
      state.connection?.send({ type: 'ready', payload: {} });
      return true;
    }
    if (!LOCAL_ONLY_IN_CLOUD_MODE.has(message.type)) {
      const sent = state.connection?.send(message) ?? false;
      if (!sent && !PASSIVE_CLOUD_MESSAGES.has(message.type)) {
        post({ type: 'toast', payload: { level: 'error', text: t('cloud.notConnected') } });
      }
      return true;
    }
    return false;
  };

  return {
    store,
    state,
    shouldSuppressLocalPost: (message) =>
      Boolean(state.activeEnvId) && !ALLOWED_LOCAL_POST_IN_CLOUD_MODE.has(message.type),
    handleManagementMessage,
    handleProxyRouting,
    disconnect,
    dispose: () => {
      state.connection?.dispose();
      sshTunnelManager.closeAll();
      state.connection = undefined;
      state.activeEnvId = undefined;
    },
  };
}
