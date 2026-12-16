/**
 * 远程桥接入站路由协调器：统一编排 LAN / WSL2 NAT portproxy / Tailscale Serve / Quick Tunnel / 自建 Relay 隧道及白名单 Host/Origin。
 */
import type { WebSocket } from 'ws';
import {
  normalizeRelayServerUrl,
  normalizeRelayTunnelId,
  type RemoteQuickTunnelView,
  type RemoteRelayView,
  type RemoteRouteKind,
  type RemoteScope,
  type RemoteTailscaleView,
  type RemoteWslNatInfo,
} from '@harness-deck/shared';
import type { SecretStore } from '../host/HostPlatform.ts';
import { isWslEnvironment } from '../runtime/wsl.ts';
import {
  buildWslPortProxyCommand,
  hasMatchingPortProxyRule,
  mergeLanInterfaces,
  probeWslHostNetwork,
  type WslHostNetworkProbe,
  type WslHostNetworkSnapshot,
} from './NetworkInterfaces.ts';
import { QuickTunnelManager, type QuickTunnelExec, type QuickTunnelSpawn } from './QuickTunnelService.ts';
import { RelayTunnelClient } from './RelayTunnelClient.ts';
import {
  configureTailscaleServe,
  normalizeTunnelUrl,
  probeTailscaleStatus,
  type TailscaleExec,
} from './TailscaleService.ts';

export const DEFAULT_REMOTE_PORT = 37890;
const RELAY_TOKEN_SECRET_KEY = 'harnessDeck.remote.relayToken';

export interface StoredRemoteConfig {
  readonly enabled: boolean;
  readonly port?: number;
  readonly selectedHost?: string;
  readonly scope: RemoteScope;
  readonly tunnelUrl?: string;
  readonly tailscaleDnsName?: string;
  readonly tailscaleServeUrl?: string;
  readonly relayEnabled?: boolean;
  readonly relayServerUrl?: string;
  readonly relayTunnelId?: string;
}

export function parseRemoteConfig(raw: unknown): StoredRemoteConfig {
  if (!raw || typeof raw !== 'object') {
    return { enabled: false, scope: 'operate' };
  }
  const obj = raw as Record<string, unknown>;
  const port =
    typeof obj.port === 'number' && Number.isInteger(obj.port) && obj.port >= 1024 && obj.port <= 65535
      ? obj.port
      : undefined;
  const relayServerUrl =
    typeof obj.relayServerUrl === 'string' ? normalizeRelayServerUrl(obj.relayServerUrl) : undefined;
  const relayTunnelId =
    typeof obj.relayTunnelId === 'string' ? normalizeRelayTunnelId(obj.relayTunnelId) : undefined;
  return {
    enabled: obj.enabled === true,
    ...(port !== undefined ? { port } : {}),
    ...(typeof obj.selectedHost === 'string' && obj.selectedHost.trim()
      ? { selectedHost: obj.selectedHost.trim() }
      : {}),
    scope: obj.scope === 'read-only' ? 'read-only' : obj.scope === 'owner' ? 'owner' : 'operate',
    ...(typeof obj.tunnelUrl === 'string' && normalizeTunnelUrl(obj.tunnelUrl)
      ? { tunnelUrl: normalizeTunnelUrl(obj.tunnelUrl) }
      : {}),
    ...(typeof obj.tailscaleDnsName === 'string' && obj.tailscaleDnsName.trim()
      ? { tailscaleDnsName: obj.tailscaleDnsName.trim() }
      : {}),
    ...(typeof obj.tailscaleServeUrl === 'string' && normalizeTunnelUrl(obj.tailscaleServeUrl)
      ? { tailscaleServeUrl: normalizeTunnelUrl(obj.tailscaleServeUrl) }
      : {}),
    ...(obj.relayEnabled === true ? { relayEnabled: true } : {}),
    ...(relayServerUrl ? { relayServerUrl } : {}),
    ...(relayTunnelId ? { relayTunnelId } : {}),
  };
}

export interface RemoteRouteCoordinatorOptions {
  readonly secrets?: SecretStore;
  readonly bindHost?: string;
  readonly configuredPort?: number;
  readonly getListeningPort: () => number | undefined;
  readonly tailscaleExec?: TailscaleExec;
  readonly quickTunnelExec?: QuickTunnelExec;
  readonly quickTunnelSpawn?: QuickTunnelSpawn;
  readonly createWebSocket?: (url: string, headers?: Record<string, string>) => WebSocket;
  readonly wslNetworkProbe?: WslHostNetworkProbe;
  readonly onStateChange: () => void;
  readonly log: (line: string) => void;
}

export class RemoteRouteCoordinator {
  readonly quickTunnel: QuickTunnelManager;
  readonly relayClient: RelayTunnelClient;
  private relayHasToken = false;
  private relayTokenCache: string | undefined;
  tailscale: RemoteTailscaleView | undefined;
  private wslHostNetwork: WslHostNetworkSnapshot | undefined;
  private wslProbeInFlight: Promise<void> | undefined;

  constructor(private readonly options: RemoteRouteCoordinatorOptions) {
    this.quickTunnel = new QuickTunnelManager({
      ...(options.quickTunnelExec ? { exec: options.quickTunnelExec } : {}),
      ...(options.quickTunnelSpawn ? { spawn: options.quickTunnelSpawn } : {}),
      onStateChange: () => options.onStateChange(),
      log: options.log,
    });
    this.relayClient = new RelayTunnelClient({
      getLocalTarget: () => {
        const port = options.getListeningPort();
        if (!port) return undefined;
        const bindHost = options.bindHost;
        const host = bindHost && bindHost !== '0.0.0.0' && bindHost !== '::' ? bindHost : '127.0.0.1';
        return { host, port };
      },
      ...(options.createWebSocket ? { createWebSocket: options.createWebSocket } : {}),
      onStateChange: () => options.onStateChange(),
      log: options.log,
    });
    void this.syncRelayTokenState();
    // WSL 环境下后台静默预探测一次 Windows 宿主机局域网网卡（不阻塞扩展激活；单测绑定 loopback 时跳过）
    const bindHost = options.bindHost;
    const isLoopbackBind = bindHost === '127.0.0.1' || bindHost === '::1';
    if (!isLoopbackBind && (options.wslNetworkProbe || (process.platform === 'linux' && isWslEnvironment()))) {
      void this.refreshNetwork(true);
    }
  }

  async syncRelayTokenState(): Promise<string | undefined> {
    if (!this.options.secrets) {
      this.relayHasToken = Boolean(this.relayTokenCache);
      return this.relayTokenCache;
    }
    try {
      const secret = (await this.options.secrets.get(RELAY_TOKEN_SECRET_KEY))?.trim() || undefined;
      const changed = this.relayHasToken !== Boolean(secret);
      this.relayTokenCache = secret;
      this.relayHasToken = Boolean(secret);
      if (changed) {
        this.options.onStateChange();
      }
      return secret;
    } catch {
      return this.relayTokenCache;
    }
  }

  async connectRelayFromConfig(config: StoredRemoteConfig): Promise<RemoteRelayView> {
    const serverUrl = config.relayServerUrl;
    if (!serverUrl) {
      return this.getRelayView(config);
    }
    const token = await this.syncRelayTokenState();
    await this.relayClient.connect({
      serverUrl,
      ...(config.relayTunnelId ? { tunnelId: config.relayTunnelId } : {}),
      ...(token ? { token } : {}),
    });
    return this.getRelayView(config);
  }

  getRelayView(config: StoredRemoteConfig): RemoteRelayView {
    return this.relayClient.getView({
      enabled: config.relayEnabled === true,
      ...(config.relayServerUrl ? { serverUrl: config.relayServerUrl } : {}),
      ...(config.relayTunnelId ? { tunnelId: config.relayTunnelId } : {}),
      hasToken: this.relayHasToken,
    });
  }

  async updateRelayConfig(
    config: StoredRemoteConfig,
    patch: {
      readonly serverUrl?: string;
      readonly tunnelId?: string;
      readonly token?: string;
    },
    isRunning: boolean,
  ): Promise<{ readonly ok: true; readonly nextConfig: StoredRemoteConfig } | { readonly ok: false; readonly error: string }> {
    let nextServerUrl = config.relayServerUrl;
    if (patch.serverUrl !== undefined) {
      const trimmed = patch.serverUrl.trim();
      if (!trimmed) {
        nextServerUrl = undefined;
      } else {
        const normalized = normalizeRelayServerUrl(trimmed);
        if (!normalized) {
          return { ok: false, error: 'Invalid relay server URL (must start with https:// or http://)' };
        }
        nextServerUrl = normalized;
      }
    }

    let nextTunnelId = config.relayTunnelId;
    if (patch.tunnelId !== undefined) {
      const trimmed = patch.tunnelId.trim();
      if (!trimmed) {
        nextTunnelId = undefined;
      } else {
        const normalized = normalizeRelayTunnelId(trimmed);
        if (!normalized) {
          return { ok: false, error: 'Invalid tunnel ID (use 1-32 lowercase letters, digits, or hyphens)' };
        }
        nextTunnelId = normalized;
      }
    }

    if (patch.token !== undefined) {
      const trimmed = patch.token.trim();
      if (!trimmed) {
        this.relayTokenCache = undefined;
        this.relayHasToken = false;
        if (this.options.secrets) {
          await this.options.secrets.delete(RELAY_TOKEN_SECRET_KEY);
        }
      } else {
        this.relayTokenCache = trimmed;
        this.relayHasToken = true;
        if (this.options.secrets) {
          await this.options.secrets.store(RELAY_TOKEN_SECRET_KEY, trimmed);
        }
      }
    }

    const { relayServerUrl: _oldUrl, relayTunnelId: _oldTid, relayEnabled: _oldEnabled, ...rest } = config;
    const keepEnabled = Boolean(config.relayEnabled && nextServerUrl);
    const nextConfig: StoredRemoteConfig = {
      ...rest,
      ...(keepEnabled ? { relayEnabled: true } : {}),
      ...(nextServerUrl ? { relayServerUrl: nextServerUrl } : {}),
      ...(nextTunnelId ? { relayTunnelId: nextTunnelId } : {}),
    };

    if (keepEnabled && isRunning) {
      await this.connectRelayFromConfig(nextConfig);
    } else if (!keepEnabled && this.relayClient.currentStatus !== 'stopped') {
      await this.relayClient.stop(false);
    }
    return { ok: true, nextConfig };
  }

  async refreshNetwork(notify = true): Promise<void> {
    const bindHost = this.options.bindHost;
    const isLoopbackBind = bindHost === '127.0.0.1' || bindHost === '::1';
    if (!this.options.wslNetworkProbe && isLoopbackBind) {
      return;
    }
    const probe = this.options.wslNetworkProbe ?? probeWslHostNetwork;
    if (!this.wslProbeInFlight) {
      this.wslProbeInFlight = (async () => {
        try {
          const snapshot = await probe();
          if (snapshot) {
            this.wslHostNetwork = snapshot;
          }
        } catch {
          // 探测失败时保留已有本机网卡，不影响服务运行
        } finally {
          this.wslProbeInFlight = undefined;
        }
      })();
    }
    await this.wslProbeInFlight;
    if (notify) {
      this.options.onStateChange();
    }
  }

  async probeQuickTunnel(): Promise<RemoteQuickTunnelView> {
    return await this.quickTunnel.probe();
  }

  async probeTailscale(
    config: StoredRemoteConfig,
    persistConfig: (next: StoredRemoteConfig) => Promise<void>,
  ): Promise<RemoteTailscaleView> {
    this.tailscale = await probeTailscaleStatus(this.options.tailscaleExec);
    if (this.tailscale.dnsName || this.tailscale.serveUrl) {
      const nextDns = this.tailscale.dnsName;
      const nextServe = this.tailscale.serveUrl;
      if (nextDns !== config.tailscaleDnsName || nextServe !== config.tailscaleServeUrl) {
        const nextConfig: StoredRemoteConfig = {
          ...config,
          ...(nextDns ? { tailscaleDnsName: nextDns } : {}),
          ...(nextServe ? { tailscaleServeUrl: nextServe } : {}),
        };
        await persistConfig(nextConfig);
      }
    }
    this.options.onStateChange();
    return this.tailscale;
  }

  async configureTailscaleServe(
    port: number,
    enabled: boolean,
  ): Promise<{ readonly ok: boolean; readonly manualCommand: string; readonly error?: string }> {
    return await configureTailscaleServe(port, enabled, this.options.tailscaleExec);
  }

  resolveLanInterfaces() {
    return mergeLanInterfaces(undefined, this.wslHostNetwork?.windowsInterfaces ?? []);
  }

  buildWslNatInfo(
    config: StoredRemoteConfig,
    selectedHost: string,
    localAddresses: ReadonlySet<string>,
    wslAddress: string | undefined,
  ): RemoteWslNatInfo | undefined {
    const snapshot = this.wslHostNetwork;
    if (!snapshot || !wslAddress) return undefined;
    const isWindowsHostIp = snapshot.windowsInterfaces.some((item) => item.address === selectedHost);
    if (!isWindowsHostIp || localAddresses.has(selectedHost)) return undefined;
    const port = this.options.getListeningPort() ?? this.options.configuredPort ?? config.port ?? DEFAULT_REMOTE_PORT;
    return {
      active: true,
      wslAddress,
      windowsAddress: selectedHost,
      portProxyConfigured: hasMatchingPortProxyRule(snapshot.portProxyRules, port, wslAddress, selectedHost),
      setupCommand: buildWslPortProxyCommand(port, wslAddress),
    };
  }

  getRoutes(config: StoredRemoteConfig): readonly { readonly kind: RemoteRouteKind; readonly url: string }[] {
    const routes: { kind: RemoteRouteKind; url: string }[] = [];
    const listeningPort = this.options.getListeningPort();
    if (listeningPort) {
      const { candidates, preferredAddress } = this.resolveLanInterfaces();
      const host =
        config.selectedHost && candidates.some((c) => c.address === config.selectedHost)
          ? config.selectedHost
          : preferredAddress;
      routes.push({ kind: 'lan', url: `http://${host}:${listeningPort}` });
    }
    const qtUrl = this.quickTunnel.getUrl();
    if (qtUrl) {
      routes.push({ kind: 'quick-tunnel', url: qtUrl });
    }
    if (this.tailscale?.serveUrl && this.tailscale.serveEnabled) {
      routes.push({ kind: 'tailscale', url: this.tailscale.serveUrl });
    }
    const relayUrl = this.relayClient.getPublicUrl();
    if (relayUrl) {
      routes.push({ kind: 'relay', url: relayUrl });
    }
    if (config.tunnelUrl) {
      routes.push({ kind: 'tunnel', url: config.tunnelUrl });
    }
    return routes;
  }

  /** 返回推送外链优先使用的完整会话地址（外网 HTTPS 优先，退化到 LAN）。 */
  buildSessionUrl(config: StoredRemoteConfig, isRunning: boolean, sessionId?: string): string | undefined {
    if (!isRunning) return undefined;
    const base =
      this.relayClient.getPublicUrl() ??
      this.quickTunnel.getUrl() ??
      (this.tailscale?.serveEnabled ? this.tailscale.serveUrl : undefined) ??
      config.tunnelUrl ??
      this.getRoutes(config).find((r) => r.kind === 'lan')?.url;
    if (!base) return undefined;
    const cleanBase = base.replace(/\/+$/u, '');
    return sessionId ? `${cleanBase}/?session=${encodeURIComponent(sessionId)}` : `${cleanBase}/`;
  }

  resolvePairingBaseUrl(config: StoredRemoteConfig, routeKind: RemoteRouteKind): string {
    if (routeKind === 'quick-tunnel' && this.quickTunnel.getUrl()) {
      return this.quickTunnel.getUrl()!;
    }
    if (routeKind === 'tailscale' && this.tailscale?.serveUrl) {
      return this.tailscale.serveUrl;
    }
    if (routeKind === 'relay' && this.relayClient.getPublicUrl()) {
      return this.relayClient.getPublicUrl()!;
    }
    if (routeKind === 'tunnel' && config.tunnelUrl) {
      return config.tunnelUrl;
    }
    const port = this.options.getListeningPort() ?? 0;
    // 绑定到具体地址（如 127.0.0.1 或某张网卡）时，配对链接必须使用该地址，否则手机无法访问
    const bindHost = this.options.bindHost;
    if (bindHost && bindHost !== '0.0.0.0' && bindHost !== '::') {
      const host = bindHost.includes(':') ? `[${bindHost}]` : bindHost;
      return `http://${host}:${port}`;
    }
    const { candidates, preferredAddress } = this.resolveLanInterfaces();
    const host =
      config.selectedHost && candidates.some((c) => c.address === config.selectedHost)
        ? config.selectedHost
        : preferredAddress;
    return `http://${host}:${port}`;
  }

  allowedHostsAndOrigins(config: StoredRemoteConfig): {
    readonly hosts: Set<string>;
    readonly origins: Set<string>;
  } {
    const hosts = new Set<string>(['localhost', '127.0.0.1', '::1']);
    const { candidates } = this.resolveLanInterfaces();
    for (const c of candidates) {
      hosts.add(c.address.toLowerCase());
    }
    if (config.selectedHost) {
      hosts.add(config.selectedHost.toLowerCase());
    }
    const tailscaleDns = this.tailscale?.dnsName ?? config.tailscaleDnsName;
    if (tailscaleDns) {
      hosts.add(tailscaleDns.toLowerCase());
    }
    const origins = new Set<string>();
    const addUrl = (raw: string | undefined): void => {
      if (!raw) return;
      try {
        const parsed = new URL(raw);
        hosts.add(parsed.hostname.toLowerCase());
        origins.add(parsed.origin.toLowerCase());
      } catch {
        // ignore
      }
    };
    addUrl(config.tunnelUrl);
    const tailscaleServeUrl = this.tailscale?.serveUrl ?? config.tailscaleServeUrl;
    if (tailscaleServeUrl) {
      origins.add(tailscaleServeUrl.toLowerCase());
    }
    addUrl(this.quickTunnel.getUrl());
    addUrl(this.relayClient.getPublicUrl());
    addUrl(config.relayServerUrl);
    return { hosts, origins };
  }

  async stopAll(): Promise<void> {
    await this.quickTunnel.stop(false);
    await this.relayClient.stop(false);
  }
}
