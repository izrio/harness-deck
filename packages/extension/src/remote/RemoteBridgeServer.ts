/**
 * 宿主内嵌 HTTP/WS 远程桥接服务器（HD-23 / HD-26 / HD-27）：
 * - 默认关闭；开启后托管 `dist/webview`、PWA 清单、配对接口 `/api/pair` 与鉴权 WebSocket `/ws`
 * - 严格校验 `Host`/`Origin`（防 DNS Rebinding）、`HttpOnly; SameSite=Strict` Cookie 与 `ScopeGuard`
 * - 支持局域网直连、Tailscale HTTPS 反代（`tailscale serve`）、Quick Tunnel、自建中继与 BYO 自定义隧道入口
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import {
  decryptE2eeEnvelope,
  encodeRelayFramePayload,
  encryptE2eeEnvelope,
  generateE2eeKeyPair,
  importE2eeRawKey,
  isE2eeEnvelope,
  type E2eeCryptoKey,
  type HostIdeKind,
  type HostToWebview,
  type Item,
  type ItemsPatch,
  type RemoteQuickTunnelView,
  type RemoteRelayView,
  type RemoteRouteKind,
  type RemoteScope,
  type RemoteState,
  type RemoteTailscaleView,
  type WebviewToHost,
} from '@harness-deck/shared';
import { parseWebviewMessage } from '@harness-deck/shared/bridge-schema';
import type { ClientHub } from '../host/ClientHub.ts';
import type { KeyValueStore, SecretStore } from '../host/HostPlatform.ts';
import {
  type DeviceAuthStore,
  parseCookieHeader,
  REMOTE_COOKIE_NAME,
} from './DeviceAuthStore.ts';
import type { WslHostNetworkProbe } from './NetworkInterfaces.ts';
import { HandoffManager, PairingManager } from './PairingManager.ts';
import type { PushService } from './PushService.ts';
import type { QuickTunnelExec, QuickTunnelSpawn } from './QuickTunnelService.ts';
import { handleRemoteHttpRequest, type RemoteWebhookHandler } from './remoteHttpHelpers.ts';
import {
  DEFAULT_REMOTE_PORT,
  parseRemoteConfig,
  RemoteRouteCoordinator,
  type StoredRemoteConfig,
} from './RemoteRouteCoordinator.ts';
import { authorizeRemoteMessage, isAllowedHostHeader, isAllowedOriginHeader } from './ScopeGuard.ts';
import { normalizeTunnelUrl, type TailscaleExec } from './TailscaleService.ts';

export { DEFAULT_REMOTE_PORT } from './RemoteRouteCoordinator.ts';

const REMOTE_CONFIG_KEY = 'harnessDeck.remote.config';
const MAX_WS_PAYLOAD_BYTES = 16 * 1024 * 1024;
const COMPRESSION_THRESHOLD_BYTES = 1024;

export interface RemoteBridgeServerOptions {
  readonly hostKind: HostIdeKind;
  readonly globalState: KeyValueStore;
  readonly secrets?: SecretStore;
  readonly clientHub: ClientHub;
  readonly deviceAuth: DeviceAuthStore;
  readonly pushService: PushService;
  readonly webviewDistRoot?: string;
  readonly port?: number;
  readonly bindHost?: string;
  readonly staticAuthToken?: string;
  readonly staticAuthScope?: RemoteScope;
  readonly locale: () => 'zh' | 'en';
  readonly onWebviewMessage: (message: WebviewToHost, clientId: string) => void;
  readonly onStateChange: () => void;
  readonly onWebhook?: RemoteWebhookHandler;
  readonly log: (line: string) => void;
  readonly tailscaleExec?: TailscaleExec;
  readonly quickTunnelExec?: QuickTunnelExec;
  readonly quickTunnelSpawn?: QuickTunnelSpawn;
  readonly createWebSocket?: (url: string, headers?: Record<string, string>) => WebSocket;
  readonly wslNetworkProbe?: WslHostNetworkProbe;
  readonly now?: () => number;
}

export class RemoteBridgeServer {
  private readonly pairing: PairingManager;
  private readonly handoffs: HandoffManager;
  private readonly routes: RemoteRouteCoordinator;
  private config: StoredRemoteConfig;
  private server: Server | undefined;
  private wss: WebSocketServer | undefined;
  private listeningPort: number | undefined;
  private errorMessage: string | undefined;
  private pairingExpiryTimer: ReturnType<typeof setTimeout> | undefined;
  private webhookHandler: RemoteWebhookHandler | undefined;
  private staticAuthToken: string | undefined;
  private staticAuthScope: RemoteScope;
  private totalRawBytesSent = 0;
  private totalWireBytesSent = 0;
  private reconnectCount = 0;
  private readonly activeDeviceCounts = new Map<string, number>();
  private readonly previouslyConnectedDevices = new Set<string>();

  constructor(private readonly options: RemoteBridgeServerOptions) {
    this.webhookHandler = options.onWebhook;
    this.staticAuthToken = options.staticAuthToken?.trim() || undefined;
    this.staticAuthScope = options.staticAuthScope ?? 'operate';
    this.pairing = new PairingManager(options.now);
    this.handoffs = new HandoffManager(options.now);
    this.config = parseRemoteConfig(options.globalState.get<unknown>(REMOTE_CONFIG_KEY));
    this.routes = new RemoteRouteCoordinator({
      ...(options.secrets ? { secrets: options.secrets } : {}),
      ...(options.bindHost ? { bindHost: options.bindHost } : {}),
      ...(options.port !== undefined ? { configuredPort: options.port } : {}),
      getListeningPort: () => this.listeningPort,
      ...(options.tailscaleExec ? { tailscaleExec: options.tailscaleExec } : {}),
      ...(options.quickTunnelExec ? { quickTunnelExec: options.quickTunnelExec } : {}),
      ...(options.quickTunnelSpawn ? { quickTunnelSpawn: options.quickTunnelSpawn } : {}),
      ...(options.createWebSocket ? { createWebSocket: options.createWebSocket } : {}),
      ...(options.wslNetworkProbe ? { wslNetworkProbe: options.wslNetworkProbe } : {}),
      onStateChange: () => options.onStateChange(),
      log: options.log,
    });
  }

  setWebhookHandler(handler: RemoteWebhookHandler | undefined): void {
    this.webhookHandler = handler;
  }

  get isRunning(): boolean {
    return Boolean(this.server?.listening);
  }

  get port(): number | undefined {
    return this.listeningPort;
  }

  get isEnabled(): boolean {
    return this.config.enabled;
  }

  async restoreIfEnabled(): Promise<void> {
    await this.routes.syncRelayTokenState();
    if (this.config.enabled) {
      await this.start();
      if (this.isRunning && this.config.relayEnabled && this.config.relayServerUrl) {
        void this.routes.connectRelayFromConfig(this.config);
      }
    }
  }

  async setEnabled(enabled: boolean): Promise<RemoteState> {
    this.config = { ...this.config, enabled };
    await this.persistConfig();
    if (enabled) {
      await this.start();
    } else {
      await this.stop();
    }
    this.options.onStateChange();
    return this.getState();
  }

  async updateConfig(patch: {
    readonly selectedHost?: string;
    readonly scope?: RemoteScope;
    readonly tunnelUrl?: string;
  }): Promise<RemoteState> {
    const nextTunnel =
      patch.tunnelUrl !== undefined ? normalizeTunnelUrl(patch.tunnelUrl) : this.config.tunnelUrl;
    this.config = {
      ...this.config,
      ...(patch.selectedHost !== undefined
        ? patch.selectedHost.trim()
          ? { selectedHost: patch.selectedHost.trim() }
          : {}
        : this.config.selectedHost
          ? { selectedHost: this.config.selectedHost }
          : {}),
      ...(patch.scope ? { scope: patch.scope } : {}),
      ...(nextTunnel ? { tunnelUrl: nextTunnel } : {}),
    };
    if (patch.selectedHost === '') {
      const { selectedHost: _omit, ...rest } = this.config;
      this.config = rest;
    }
    if (patch.tunnelUrl !== undefined && !nextTunnel) {
      const { tunnelUrl: _omit, ...rest } = this.config;
      this.config = rest;
    }
    await this.persistConfig();
    this.options.onStateChange();
    return this.getState();
  }

  async generatePairing(options: {
    readonly scope?: RemoteScope;
    readonly routeKind?: RemoteRouteKind;
  } = {}): Promise<RemoteState> {
    await this.ensureEnabledAndRunning();
    await this.refreshNetwork(false);
    const routeKind = options.routeKind ?? 'lan';
    const scope = options.scope ?? this.config.scope;
    const baseUrl = this.routes.resolvePairingBaseUrl(this.config, routeKind);
    const e2eePair = await generateE2eeKeyPair().catch(() => undefined);
    const view = this.pairing.generate({
      scope,
      baseUrl,
      routeKind,
      ...(e2eePair
        ? { e2eePublicKey: e2eePair.publicKeyB64, e2eePrivateKey: e2eePair.privateKey }
        : {}),
    });
    this.schedulePairingExpiry(view.expiresAt);
    this.options.onStateChange();
    return this.getState();
  }

  /** 重新探测 WSL 宿主机局域网网卡与 Windows portproxy 状态。 */
  async refreshNetwork(notify = true): Promise<RemoteState> {
    await this.routes.refreshNetwork(notify);
    return this.getState();
  }

  clearPairing(): RemoteState {
    this.pairing.clear();
    if (this.pairingExpiryTimer) {
      clearTimeout(this.pairingExpiryTimer);
      this.pairingExpiryTimer = undefined;
    }
    this.options.onStateChange();
    return this.getState();
  }

  async revokeDevice(deviceId: string): Promise<RemoteState> {
    this.handoffs.revokeForDevice(deviceId);
    await this.options.deviceAuth.revokeDevice(deviceId);
    this.options.clientHub.disconnectDevice(deviceId, 4001, 'Device revoked');
    this.options.onStateChange();
    return this.getState();
  }

  async updateDevice(
    deviceId: string,
    patch: { readonly name?: string; readonly scope?: RemoteScope },
  ): Promise<{ readonly state: RemoteState; readonly affectedClientIds: readonly string[] }> {
    const updated = await this.options.deviceAuth.updateDevice(deviceId, patch);
    const affectedClientIds =
      updated && patch.scope ? this.options.clientHub.updateDeviceScope(deviceId, updated.scope) : [];
    this.options.onStateChange();
    return { state: this.getState(), affectedClientIds };
  }

  async disconnectAllRemote(): Promise<RemoteState> {
    this.pairing.clear();
    this.handoffs.clear();
    this.options.clientHub.disconnectAllRemote(4000, 'Emergency disconnect');
    this.options.onStateChange();
    return this.getState();
  }

  async probeQuickTunnel(): Promise<RemoteQuickTunnelView> {
    return await this.routes.probeQuickTunnel();
  }

  async setQuickTunnelEnabled(enabled: boolean): Promise<RemoteQuickTunnelView> {
    if (!enabled) {
      await this.routes.quickTunnel.stop(true);
      return (
        this.routes.quickTunnel.getView() ?? {
          installed: true,
          status: 'stopped',
        }
      );
    }
    await this.ensureEnabledAndRunning();
    const port = this.listeningPort ?? this.options.port ?? 0;
    if (!port) {
      return { installed: true, status: 'error', error: 'Remote bridge is not running' };
    }
    return await this.routes.quickTunnel.start(port);
  }

  getRelayView(): RemoteRelayView {
    return this.routes.getRelayView(this.config);
  }

  async updateRelayConfig(patch: {
    readonly serverUrl?: string;
    readonly tunnelId?: string;
    readonly token?: string;
  }): Promise<{ readonly ok: true; readonly state: RemoteState } | { readonly ok: false; readonly error: string }> {
    const result = await this.routes.updateRelayConfig(this.config, patch, this.isRunning);
    if (!result.ok) return result;
    this.config = result.nextConfig;
    await this.persistConfig();
    this.options.onStateChange();
    return { ok: true, state: this.getState() };
  }

  async setRelayEnabled(enabled: boolean): Promise<RemoteRelayView> {
    if (!enabled) {
      const { relayEnabled: _omit, ...rest } = this.config;
      this.config = rest;
      await this.persistConfig();
      await this.routes.relayClient.stop(true);
      return this.getRelayView();
    }

    if (!this.config.relayServerUrl) {
      return {
        ...this.getRelayView(),
        status: 'error',
        error: 'Relay server URL is not configured',
      };
    }

    await this.ensureEnabledAndRunning();
    if (!this.isRunning) {
      return {
        ...this.getRelayView(),
        status: 'error',
        error: this.errorMessage || 'Remote bridge is not running',
      };
    }

    this.config = { ...this.config, relayEnabled: true };
    await this.persistConfig();
    return await this.routes.connectRelayFromConfig(this.config);
  }

  async probeTailscale(): Promise<RemoteTailscaleView> {
    return await this.routes.probeTailscale(this.config, async (next) => {
      this.config = next;
      await this.persistConfig();
    });
  }

  async configureTailscaleServe(
    enabled: boolean,
  ): Promise<{ readonly ok: boolean; readonly manualCommand: string; readonly error?: string }> {
    if (enabled) {
      await this.ensureEnabledAndRunning();
    }
    const port = this.listeningPort ?? this.options.port ?? 0;
    if (!port) {
      return {
        ok: false,
        manualCommand: 'tailscale serve --bg http://127.0.0.1:<port>',
        error: 'Remote bridge is not running',
      };
    }
    const result = await this.routes.configureTailscaleServe(port, enabled);
    await this.probeTailscale();
    return result;
  }

  getRoutes(): readonly { readonly kind: RemoteRouteKind; readonly url: string }[] {
    return this.routes.getRoutes(this.config);
  }

  /** 返回推送外链优先使用的完整会话地址（外网 HTTPS 优先，退化到 LAN）。 */
  buildSessionUrl(sessionId?: string): string | undefined {
    return this.routes.buildSessionUrl(this.config, this.isRunning, sessionId);
  }

  getState(): RemoteState {
    const { candidates, preferredAddress, localAddresses, wslAddress } = this.routes.resolveLanInterfaces();
    const selectedHost =
      this.config.selectedHost && candidates.some((c) => c.address === this.config.selectedHost)
        ? this.config.selectedHost
        : preferredAddress;
    const wslNat = this.routes.buildWslNatInfo(this.config, selectedHost, localAddresses, wslAddress);
    const connectedDevices = this.options.clientHub.connectedDeviceIds();
    const pairing = this.pairing.current();
    const quickTunnel = this.routes.quickTunnel.getView();
    const telemetry =
      this.totalRawBytesSent > 0
        ? {
            compressionRatio: Number((this.totalWireBytesSent / this.totalRawBytesSent).toFixed(4)),
            reconnectCount: this.reconnectCount,
          }
        : undefined;
    return {
      enabled: this.config.enabled,
      running: this.isRunning,
      ...(this.listeningPort !== undefined ? { port: this.listeningPort } : {}),
      bindHost: this.options.bindHost ?? '0.0.0.0',
      interfaces: candidates,
      selectedHost,
      scope: this.config.scope,
      connectedClients: this.options.clientHub.remoteClientCount(),
      devices: this.options.deviceAuth.listViews(connectedDevices),
      ...(pairing ? { pairing } : {}),
      ...(this.routes.tailscale ? { tailscale: this.routes.tailscale } : {}),
      ...(quickTunnel ? { quickTunnel } : {}),
      relay: this.getRelayView(),
      ...(this.config.tunnelUrl ? { tunnelUrl: this.config.tunnelUrl } : {}),
      push: this.options.pushService.getConfig(),
      ...(wslNat ? { wslNat } : {}),
      ...(telemetry ? { telemetry } : {}),
      ...(this.errorMessage ? { error: this.errorMessage } : {}),
    };
  }

  async start(): Promise<void> {
    if (this.server?.listening) return;
    this.errorMessage = undefined;
    await Promise.all([this.options.pushService.ensureVapidKeys(), this.refreshNetwork(false)]);

    const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD_BYTES });
    const server = createServer((req, res) => {
      void handleRemoteHttpRequest(
        {
          hostKind: this.options.hostKind,
          ...(this.options.webviewDistRoot ? { webviewDistRoot: this.options.webviewDistRoot } : {}),
          locale: this.options.locale,
          pairing: this.pairing,
          handoffs: this.handoffs,
          deviceAuth: this.options.deviceAuth,
          pushService: this.options.pushService,
          isRequestAuthorizedHost: (r) => this.isRequestAuthorizedHost(r),
          getRoutes: () => this.getRoutes(),
          revokeDevice: (deviceId) => this.revokeDevice(deviceId),
          onStateChange: () => this.options.onStateChange(),
          ...(this.webhookHandler ? { onWebhook: this.webhookHandler } : {}),
          verifyStaticBearer: (r) => this.verifyStaticBearer(r),
        },
        req,
        res,
      );
    });

    server.on('upgrade', (req, socket, head) => {
      this.handleWsUpgrade(req, socket, head, wss);
    });

    const bindHost = this.options.bindHost ?? '0.0.0.0';
    const preferredPort = this.options.port ?? this.config.port ?? DEFAULT_REMOTE_PORT;

    const listenOn = (targetPort: number): Promise<void> =>
      new Promise<void>((resolveListen, rejectListen) => {
        server.once('error', rejectListen);
        server.listen(targetPort, bindHost, () => {
          server.removeListener('error', rejectListen);
          resolveListen();
        });
      });

    try {
      await listenOn(preferredPort);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // 仅在 IDE 默认端口冲突时回退到系统分配端口；显式指定端口失败则直接报错
      if (this.options.port === undefined && preferredPort !== 0 && code === 'EADDRINUSE') {
        try {
          await listenOn(0);
        } catch (fallbackErr) {
          this.errorMessage = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
          this.options.log(`启动远程桥接失败：${this.errorMessage}`);
          wss.close();
          return;
        }
      } else {
        this.errorMessage = error instanceof Error ? error.message : String(error);
        this.options.log(`启动远程桥接失败：${this.errorMessage}`);
        wss.close();
        return;
      }
    }

    const addr = server.address();
    this.listeningPort = typeof addr === 'object' && addr ? addr.port : undefined;
    if (
      this.options.port === undefined &&
      this.listeningPort &&
      this.config.port !== this.listeningPort &&
      this.listeningPort === preferredPort
    ) {
      this.config = { ...this.config, port: this.listeningPort };
      await this.persistConfig();
    }
    this.server = server;
    this.wss = wss;
    this.options.log(`远程桥接已监听 ${bindHost}:${String(this.listeningPort)}`);
  }

  async stop(): Promise<void> {
    this.pairing.clear();
    this.handoffs.clear();
    await this.routes.stopAll();
    if (this.pairingExpiryTimer) {
      clearTimeout(this.pairingExpiryTimer);
      this.pairingExpiryTimer = undefined;
    }
    this.options.clientHub.disconnectAllRemote(4000, 'Remote bridge disabled');
    const wss = this.wss;
    const server = this.server;
    this.wss = undefined;
    this.server = undefined;
    this.listeningPort = undefined;
    this.errorMessage = undefined;

    if (wss) {
      for (const ws of wss.clients) {
        try {
          ws.close(1001, 'Server stopped');
        } catch {
          // ignore
        }
      }
      await new Promise<void>((resolveClose) => wss.close(() => resolveClose()));
    }
    if (server) {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  }

  private async ensureEnabledAndRunning(): Promise<void> {
    if (!this.config.enabled) {
      await this.setEnabled(true);
    } else if (!this.isRunning) {
      await this.start();
    }
  }

  private async persistConfig(): Promise<void> {
    await this.options.globalState.update(REMOTE_CONFIG_KEY, this.config);
  }

  private schedulePairingExpiry(expiresAt: number): void {
    if (this.pairingExpiryTimer) clearTimeout(this.pairingExpiryTimer);
    const delay = Math.max(50, expiresAt - (this.options.now?.() ?? Date.now()) + 20);
    this.pairingExpiryTimer = setTimeout(() => {
      this.pairingExpiryTimer = undefined;
      if (!this.pairing.current()) {
        this.options.onStateChange();
      }
    }, delay);
    this.pairingExpiryTimer.unref?.();
  }

  private isRequestAuthorizedHost(req: IncomingMessage): boolean {
    const { hosts, origins } = this.routes.allowedHostsAndOrigins(this.config);
    if (!isAllowedHostHeader(req.headers.host, hosts)) return false;
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    return isAllowedOriginHeader(originHeader, hosts, origins);
  }

  private verifyStaticBearer(req: IncomingMessage): { readonly scope: RemoteScope } | undefined {
    const expected = this.staticAuthToken;
    if (!expected) return undefined;
    const rawAuth = req.headers.authorization;
    const header = Array.isArray(rawAuth) ? rawAuth[0] : rawAuth;
    if (!header) return undefined;
    const match = /^Bearer\s+(.+)$/iu.exec(header.trim());
    const provided = match?.[1]?.trim();
    if (!provided) return undefined;
    const a = createHash('sha256').update(provided).digest();
    const b = createHash('sha256').update(expected).digest();
    if (!timingSafeEqual(a, b)) return undefined;
    return { scope: this.staticAuthScope };
  }

  private handleWsUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    wss: WebSocketServer,
  ): void {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!this.isRequestAuthorizedHost(req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    const cookies = parseCookieHeader(req.headers.cookie);
    const cookieDevice = this.options.deviceAuth.verifyCookie(cookies[REMOTE_COOKIE_NAME]);
    const staticBearer = cookieDevice ? undefined : this.verifyStaticBearer(req);
    const device =
      cookieDevice ??
      (staticBearer
        ? {
            id: 'static-token',
            name: 'Static Token',
            scope: staticBearer.scope,
            e2eeFingerprint: undefined,
          }
        : undefined);
    if (!device) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      const clientId = `remote:${device.id}:${randomUUID()}`;
      this.options.deviceAuth.touchDevice(device.id);
      const prevActiveCount = this.activeDeviceCounts.get(device.id) ?? 0;
      if (prevActiveCount === 0 && this.previouslyConnectedDevices.has(device.id)) {
        this.reconnectCount += 1;
      }
      this.activeDeviceCounts.set(device.id, prevActiveCount + 1);
      this.previouslyConnectedDevices.add(device.id);
      let connectionReleased = false;
      const releaseDeviceConnection = () => {
        if (connectionReleased) return;
        connectionReleased = true;
        const nextCount = Math.max(0, (this.activeDeviceCounts.get(device.id) ?? 1) - 1);
        if (nextCount === 0) {
          this.activeDeviceCounts.delete(device.id);
        } else {
          this.activeDeviceCounts.set(device.id, nextCount);
        }
      };

      const requireE2ee = Boolean(device.e2eeFingerprint);
      const e2eeKeyPromise: Promise<E2eeCryptoKey | undefined> = this.options.deviceAuth
        .getDeviceE2eeKey(device.id)
        .then((rec) => (rec ? importE2eeRawKey(rec.keyB64) : undefined))
        .catch(() => undefined);
      const HIGH_WATERMARK_BYTES = 2 * 1024 * 1024;
      const MAX_OUTBOUND_QUEUE_LENGTH = 512;
      const DROPPABLE_FRAME_TYPES: ReadonlySet<string> = new Set(['browserFrame', 'terminalOutput']);
      interface PendingItemsBatch {
        sessionKey: string;
        reset: boolean;
        order: readonly string[];
        upsert: Map<string, Item>;
        revision: number;
        snapshotAt: number;
        reason?: ItemsPatch['reason'];
      }
      type WorkbenchSlot = { readonly kind: 'workbench'; payload?: unknown };
      type ItemsSlot = { readonly kind: 'items'; batch?: PendingItemsBatch };
      type OutboundSlot =
        | { readonly kind: 'other'; readonly payload: unknown; readonly msgType?: string }
        | WorkbenchSlot
        | ItemsSlot;
      let sendQueue: OutboundSlot[] = [];
      let sendHead = 0;
      let sendLoopRunning = false;
      let activeWorkbenchSlot: WorkbenchSlot | undefined;
      let activeItemsSlot: ItemsSlot | undefined;
      let drainTimer: ReturnType<typeof setTimeout> | undefined;
      let resolveDrainWait: (() => void) | undefined;
      let receiveChain: Promise<void> = Promise.resolve();
      let sendSeq = 0;
      let lastRecvSeq = 0;

      const clearOutbound = () => {
        sendQueue = [];
        sendHead = 0;
        activeWorkbenchSlot = undefined;
        activeItemsSlot = undefined;
        if (drainTimer) {
          clearTimeout(drainTimer);
          drainTimer = undefined;
        }
        if (resolveDrainWait) {
          const resolveWait = resolveDrainWait;
          resolveDrainWait = undefined;
          resolveWait();
        }
      };

      const ensureQueueCapacity = (incomingMsgType: string | undefined): boolean => {
        if (sendQueue.length - sendHead < MAX_OUTBOUND_QUEUE_LENGTH) {
          return true;
        }
        if (incomingMsgType && DROPPABLE_FRAME_TYPES.has(incomingMsgType)) {
          return false;
        }
        const compacted: OutboundSlot[] = [];
        for (let i = sendHead; i < sendQueue.length; i += 1) {
          const slot = sendQueue[i]!;
          if (slot.kind === 'other' && slot.msgType && DROPPABLE_FRAME_TYPES.has(slot.msgType)) {
            continue;
          }
          if (slot.kind === 'workbench' && slot.payload === undefined) {
            continue;
          }
          if (slot.kind === 'items' && slot.batch === undefined) {
            continue;
          }
          compacted.push(slot);
        }
        sendQueue = compacted;
        sendHead = 0;
        if (sendQueue.length < MAX_OUTBOUND_QUEUE_LENGTH) {
          return true;
        }
        clearOutbound();
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(1008, 'Slow consumer');
        }
        return false;
      };

      const sendEncoded = async (payload: unknown) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        const json = JSON.stringify(payload);
        const isPong = Boolean(payload && typeof payload === 'object' && (payload as { type?: unknown }).type === 'pong');
        const shouldTryCompress = !isPong && json.length >= COMPRESSION_THRESHOLD_BYTES;
        let wire = json;
        if (shouldTryCompress) {
          const encoded = await encodeRelayFramePayload(json, {
            thresholdBytes: COMPRESSION_THRESHOLD_BYTES,
          });
          this.totalRawBytesSent += Buffer.byteLength(json, 'utf8');
          this.totalWireBytesSent += Buffer.byteLength(encoded, 'utf8');
          wire = encoded;
        }
        if (ws.readyState !== WebSocket.OPEN) return;
        if (!requireE2ee) {
          ws.send(wire);
          return;
        }
        const key = await e2eeKeyPromise;
        if (!key) {
          // E2EE 已启用但密钥不可用时拒绝明文回退，防止泄密
          ws.close(4002, 'E2EE key unavailable');
          return;
        }
        const seq = ++sendSeq;
        // 先压缩再加密（compress-then-encrypt）
        const envelope = await encryptE2eeEnvelope(key, wire, { kid: device.id, aad: 'h2w', seq });
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(envelope));
        }
      };

      const startDrainLoop = () => {
        if (sendLoopRunning) return;
        sendLoopRunning = true;
        void (async () => {
          try {
            while (ws.readyState === WebSocket.OPEN && sendHead < sendQueue.length) {
              if (ws.bufferedAmount > HIGH_WATERMARK_BYTES) {
                await new Promise<void>((resolveWait) => {
                  resolveDrainWait = resolveWait;
                  drainTimer = setTimeout(() => {
                    drainTimer = undefined;
                    if (resolveDrainWait === resolveWait) {
                      resolveDrainWait = undefined;
                    }
                    resolveWait();
                  }, 25);
                  drainTimer.unref?.();
                });
                continue;
              }
              const slot = sendQueue[sendHead]!;
              sendQueue[sendHead] = undefined as unknown as OutboundSlot;
              sendHead++;
              if (sendHead > 64 && sendHead * 2 >= sendQueue.length) {
                sendQueue = sendQueue.slice(sendHead);
                sendHead = 0;
              }
              if (slot.kind === 'workbench') {
                if (activeWorkbenchSlot === slot) activeWorkbenchSlot = undefined;
                const payload = slot.payload;
                slot.payload = undefined;
                if (payload === undefined) continue;
                await sendEncoded(payload);
              } else if (slot.kind === 'items') {
                if (activeItemsSlot === slot) activeItemsSlot = undefined;
                const batch = slot.batch;
                slot.batch = undefined;
                if (!batch) continue;
                await sendEncoded({
                  type: 'items',
                  payload: {
                    sessionKey: batch.sessionKey,
                    reset: batch.reset,
                    order: batch.order,
                    upsert: [...batch.upsert.values()],
                    revision: batch.revision,
                    snapshotAt: batch.snapshotAt,
                    ...(batch.reason ? { reason: batch.reason } : {}),
                  },
                });
              } else {
                await sendEncoded(slot.payload);
              }
            }
          } catch {
            // 忽略单帧发送异常
          } finally {
            sendLoopRunning = false;
            if (ws.readyState === WebSocket.OPEN && sendHead < sendQueue.length) {
              startDrainLoop();
            } else if (ws.readyState !== WebSocket.OPEN) {
              clearOutbound();
            }
          }
        })();
      };

      const sendPayload = (payload: unknown) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        const msgType =
          payload && typeof payload === 'object' ? (payload as { type?: unknown }).type : undefined;
        const msgTypeStr = typeof msgType === 'string' ? msgType : undefined;

        if (msgType === 'workbench') {
          if (activeWorkbenchSlot) {
            activeWorkbenchSlot.payload = payload;
          } else {
            if (!ensureQueueCapacity(msgTypeStr)) return;
            const slot: WorkbenchSlot = { kind: 'workbench', payload };
            activeWorkbenchSlot = slot;
            sendQueue.push(slot);
          }
          startDrainLoop();
          return;
        }

        if (msgType === 'items') {
          const patch = (payload as Extract<HostToWebview, { type: 'items' }>).payload;
          const activeBatch = activeItemsSlot?.batch;
          if (activeBatch && !patch.reset && activeBatch.sessionKey === patch.sessionKey) {
            for (const item of patch.upsert) {
              activeBatch.upsert.set(item.id, item);
            }
            const orderSet = new Set(patch.order);
            for (const id of activeBatch.upsert.keys()) {
              if (!orderSet.has(id)) activeBatch.upsert.delete(id);
            }
            activeBatch.order = patch.order;
            if (patch.revision !== undefined) activeBatch.revision = patch.revision;
            if (patch.snapshotAt !== undefined) activeBatch.snapshotAt = patch.snapshotAt;
            if (patch.reason !== undefined) activeBatch.reason = patch.reason;
          } else {
            if (activeItemsSlot && activeBatch?.sessionKey === patch.sessionKey && patch.reset) {
              activeItemsSlot.batch = undefined;
            }
            activeItemsSlot = undefined;
            if (!ensureQueueCapacity(msgTypeStr)) return;
            const slot: ItemsSlot = {
              kind: 'items',
              batch: {
                sessionKey: patch.sessionKey,
                reset: patch.reset,
                order: patch.order,
                upsert: new Map(patch.upsert.map((it) => [it.id, it])),
                revision: patch.revision ?? 0,
                snapshotAt: patch.snapshotAt ?? Date.now(),
                ...(patch.reason ? { reason: patch.reason } : {}),
              },
            };
            activeItemsSlot = slot;
            sendQueue.push(slot);
          }
          startDrainLoop();
          return;
        }

        if (msgType === 'snapshot') {
          // 完整快照覆盖先前尚未发出的增量 items 与 workbench，并使旧槽位失效
          if (activeItemsSlot) {
            activeItemsSlot.batch = undefined;
            activeItemsSlot = undefined;
          }
          if (activeWorkbenchSlot) {
            activeWorkbenchSlot.payload = undefined;
            activeWorkbenchSlot = undefined;
          }
        } else if (msgType === 'session' || msgType === 'interactions') {
          // 终止当前 items 合并槽位，保证后续 items 严格排在 session/interactions 之后
          activeItemsSlot = undefined;
        }

        const isPong = msgType === 'pong';
        // 非 E2EE、小消息且无队列在途且未触发高水位时走同步快路径；否则入队保证严格 FIFO 顺序与背压控制
        if (!requireE2ee && !sendLoopRunning && sendHead >= sendQueue.length && ws.bufferedAmount <= HIGH_WATERMARK_BYTES) {
          const json = JSON.stringify(payload);
          if (isPong || json.length < COMPRESSION_THRESHOLD_BYTES) {
            ws.send(json);
            return;
          }
        }

        if (!ensureQueueCapacity(msgTypeStr)) return;
        sendQueue.push({ kind: 'other', payload, ...(msgTypeStr ? { msgType: msgTypeStr } : {}) });
        startDrainLoop();
      };

      const unregister = this.options.clientHub.registerClient({
        id: clientId,
        surface: 'mobile-web',
        scope: device.scope,
        deviceId: device.id,
        visible: true,
        send: (msg: HostToWebview) => {
          sendPayload(msg);
        },
        close: (code, reason) => {
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close(code, reason);
          }
        },
      });

      this.options.onStateChange();

      ws.on('message', (rawData) => {
        receiveChain = receiveChain
          .then(async () => {
            this.options.deviceAuth.touchDevice(device.id);
            let rawObj: unknown;
            try {
              const text = typeof rawData === 'string' ? rawData : rawData.toString('utf8');
              rawObj = JSON.parse(text);
            } catch {
              return;
            }
            if (rawObj && typeof rawObj === 'object' && (rawObj as { type?: unknown }).type === 'ping') {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: 'pong' }));
              }
              return;
            }
            if (isE2eeEnvelope(rawObj)) {
              const key = await e2eeKeyPromise;
              if (!key) return;
              // 严格要求连接内单调递增 seq 防重放（仅在解密校验通过后才推进 lastRecvSeq）
              if (rawObj.seq === undefined || rawObj.seq <= lastRecvSeq) {
                return;
              }
              try {
                const plain = await decryptE2eeEnvelope(key, rawObj, { aad: 'w2h' });
                lastRecvSeq = rawObj.seq;
                rawObj = JSON.parse(plain);
              } catch {
                return;
              }
            } else if (requireE2ee) {
              // 已协商 E2EE 的设备严格拒绝明文业务帧，防止中继注入明文降级攻击
              return;
            }
            if (rawObj && typeof rawObj === 'object') {
              const obj = rawObj as { type?: unknown; payload?: { visible?: unknown } };
              if (obj.type === 'visibility') {
                this.options.clientHub.setClientVisible(clientId, obj.payload?.visible !== false);
                return;
              }
            }
            const parsed = parseWebviewMessage(rawObj);
            if (!parsed) return;

            const liveScope =
              this.options.clientHub.getClient(clientId)?.scope ??
              this.options.deviceAuth.getDevice(device.id)?.scope ??
              device.scope;
            const auth = authorizeRemoteMessage(liveScope, parsed);
            if (!auth.ok) {
              this.options.clientHub.sendTo(clientId, {
                type: 'toast',
                payload: { level: 'error', text: auth.reason },
              });
              return;
            }

            if (parsed.type === 'registerWebPushSubscription') {
              await this.options.deviceAuth.setPushSubscription(device.id, parsed.payload);
              this.options.onStateChange();
              return;
            }
            if (parsed.type === 'unregisterWebPushSubscription') {
              await this.options.deviceAuth.setPushSubscription(device.id, undefined);
              this.options.onStateChange();
              return;
            }

            this.options.onWebviewMessage(parsed, clientId);
          })
          .catch(() => undefined);
      });

      ws.on('close', () => {
        clearOutbound();
        releaseDeviceConnection();
        unregister();
        this.options.onStateChange();
      });

      ws.on('error', () => {
        clearOutbound();
        releaseDeviceConnection();
        unregister();
        this.options.onStateChange();
      });
    });
  }
}

export function fallbackWebviewDistRoot(baseDir: string): string {
  return join(baseDir, 'webview');
}
