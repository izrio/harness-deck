// ────────────────────────────────────────────────────────────
// 手机端远程互通（HD-22–HD-28）
// ────────────────────────────────────────────────────────────

export type ClientSurface = 'ide' | 'mobile-web';
export type RemoteScope = 'read-only' | 'operate' | 'owner';
export type RemoteRouteKind = 'lan' | 'tailscale' | 'quick-tunnel' | 'relay' | 'tunnel';
export type RemoteWebhookPreset =
  | 'bark'
  | 'ntfy'
  | 'feishu'
  | 'wecom'
  | 'dingtalk'
  | 'telegram'
  | 'slack'
  | 'discord'
  | 'custom';

export interface RemoteQuickTunnelView {
  readonly installed: boolean;
  readonly status: 'stopped' | 'starting' | 'running' | 'error';
  readonly version?: string;
  readonly url?: string;
  readonly error?: string;
}

export type RemoteRelayStatus = 'stopped' | 'connecting' | 'connected' | 'reconnecting' | 'error';

export interface RemoteRelayView {
  readonly enabled: boolean;
  readonly status: RemoteRelayStatus;
  /** 自建中转服务器地址（如 https://halo.example.com）。 */
  readonly serverUrl?: string;
  /** 连接成功后由中转服务分配的手机端访问公网根地址。 */
  readonly publicUrl?: string;
  /** 可选隧道 ID（用于多开发机子域名路由，如 dev1 → https://dev1.halo.example.com）。 */
  readonly tunnelId?: string;
  /** 本机安全凭据存储中是否已保存接入密钥（明文绝不下发到 Webview）。 */
  readonly hasToken: boolean;
  /** 最近一次隧道心跳往返延迟（毫秒）。 */
  readonly latencyMs?: number;
  readonly error?: string;
}

export interface RemoteInterfaceCandidate {
  readonly name: string;
  readonly address: string;
}

export interface RemoteDeviceView {
  readonly id: string;
  readonly name: string;
  readonly scope: RemoteScope;
  readonly createdAt: number;
  readonly lastSeenAt: number;
  readonly connected: boolean;
  readonly pushSubscribed?: boolean;
}

export interface RemotePairingView {
  readonly url: string;
  readonly code: string;
  readonly scope: RemoteScope;
  readonly expiresAt: number;
  readonly routeKind: RemoteRouteKind;
}

export interface RemoteTailscaleView {
  readonly installed: boolean;
  readonly loggedIn: boolean;
  readonly dnsName?: string;
  readonly serveUrl?: string;
  readonly serveEnabled?: boolean;
  readonly error?: string;
}

export interface RemoteWebhookChannelConfig {
  /** 主推送地址（或 Telegram 自定义 API 代理根地址；Bark 也支持直接填 Device Key）。 */
  readonly url: string;
  /** 可选凭证/密钥：飞书/钉钉加签密钥、ntfy/自定义 JSON Bearer Token、Telegram Bot Token。 */
  readonly secret?: string;
  /** Telegram 目标 Chat ID（私聊或群组 ID）。 */
  readonly chatId?: string;
  /** Bark 自定义推送分组名（默认 Halo）。 */
  readonly group?: string;
}

export interface RemoteWebhookConfig {
  readonly enabled: boolean;
  readonly preset: RemoteWebhookPreset;
  /** 当前激活渠道的主地址（始终与 `channels[preset].url` 同步，兼容旧快照）。 */
  readonly url: string;
  /** 当前激活渠道的密钥/Token（始终与 `channels[preset].secret` 同步）。 */
  readonly secret?: string;
  /** 当前激活渠道的 Telegram Chat ID（始终与 `channels[preset].chatId` 同步）。 */
  readonly chatId?: string;
  /** 当前激活渠道的 Bark 分组（始终与 `channels[preset].group` 同步）。 */
  readonly group?: string;
  /** 按渠道独立保存的配置表：切换渠道互不覆盖，切回即恢复。 */
  readonly channels?: Readonly<Partial<Record<RemoteWebhookPreset, RemoteWebhookChannelConfig>>>;
}

export interface RemotePushConfig {
  readonly webPushEnabled: boolean;
  readonly vapidPublicKey?: string;
  readonly suppressWhenFocused: boolean;
  readonly webhook: RemoteWebhookConfig;
}

export interface RemoteWslNatInfo {
  /** 当前运行在 WSL2 NAT 模式（选中的 Windows 宿主机局域网 IP 未直接绑定在 WSL 网卡上）。 */
  readonly active: boolean;
  /** WSL 虚拟网卡 IPv4（如 172.21.154.63）。 */
  readonly wslAddress: string;
  /** Windows 宿主机局域网 IPv4（如 192.168.100.32）。 */
  readonly windowsAddress: string;
  /** 是否已在 Windows 宿主机上检测到匹配的 netsh portproxy 转发规则。 */
  readonly portProxyConfigured: boolean;
  /** 供用户在 Windows 管理员 PowerShell 中一次性配置端口转发与防火墙放行的命令。 */
  readonly setupCommand: string;
}

export type ImBotPlatform = 'wecom' | 'feishu' | 'dingtalk' | 'telegram';
export type ImBotConnectionStatus = 'stopped' | 'connecting' | 'connected' | 'reconnecting' | 'error';
export type ImBotFeishuDomain = 'feishu' | 'lark';

export interface ImBotChannelView {
  readonly platform: ImBotPlatform;
  readonly enabled: boolean;
  readonly status: ImBotConnectionStatus;
  /** 企业微信 Bot ID、飞书 App ID、钉钉 Client ID (AppKey)。Telegram 留空。 */
  readonly appId?: string;
  /** 本机安全凭据存储中是否已保存 Secret / Bot Token（明文绝不下发到 Webview）。 */
  readonly hasSecret: boolean;
  /** 飞书部署区域（国内飞书 `feishu` 或国际版 `lark`）。 */
  readonly domain?: ImBotFeishuDomain;
  /** Telegram 可选自定义 API 代理根地址（默认 https://api.telegram.org）。 */
  readonly apiBase?: string;
  /** 手动配置的用户 ID / OpenID / Chat ID 白名单（免配对直接放行）。 */
  readonly allowlist: readonly string[];
  /** 群聊是否仅响应 @机器人 的消息（默认 true）。 */
  readonly requireMentionInGroup: boolean;
  /** 连接后获取到的机器人标识（例如 Telegram @username）。 */
  readonly botName?: string;
  readonly lastConnectedAt?: number;
  readonly lastMessageAt?: number;
  readonly error?: string;
}

export interface ImBotBoundUserView {
  readonly id: string;
  readonly platform: ImBotPlatform;
  readonly userId: string;
  readonly userName?: string;
  readonly chatId?: string;
  readonly chatType?: 'single' | 'group';
  readonly boundAt: number;
  readonly lastActiveAt: number;
}

export interface ImBotPairingView {
  readonly code: string;
  readonly expiresAt: number;
  readonly platform?: ImBotPlatform;
}

export interface ImBotsState {
  readonly channels: Readonly<Record<ImBotPlatform, ImBotChannelView>>;
  readonly boundUsers: readonly ImBotBoundUserView[];
  readonly pairing?: ImBotPairingView;
}

/** 远程弱网传输遥测视图（P2-7）。 */
export interface RemoteTransportTelemetryView {
  readonly rttMs?: number;
  readonly minRttMs?: number;
  readonly jitterMs?: number;
  readonly quality?: 'good' | 'fair' | 'poor' | 'offline';
  readonly reconnectCount?: number;
  readonly queuedOutgoing?: number;
  readonly compressionSavedBytes?: number;
  readonly compressionRatio?: number;
  readonly rawBytesSent?: number;
  readonly wireBytesSent?: number;
  readonly rawBytesReceived?: number;
  readonly wireBytesReceived?: number;
  readonly lastPongAt?: number;
  readonly updatedAt?: number;
}

export interface RemoteState {
  readonly enabled: boolean;
  readonly running: boolean;
  readonly port?: number;
  readonly bindHost: string;
  readonly interfaces: readonly RemoteInterfaceCandidate[];
  readonly selectedHost?: string;
  readonly scope: RemoteScope;
  readonly connectedClients: number;
  readonly devices: readonly RemoteDeviceView[];
  readonly pairing?: RemotePairingView;
  readonly tailscale?: RemoteTailscaleView;
  readonly quickTunnel?: RemoteQuickTunnelView;
  readonly relay?: RemoteRelayView;
  readonly tunnelUrl?: string;
  readonly push?: RemotePushConfig;
  readonly bots?: ImBotsState;
  readonly wslNat?: RemoteWslNatInfo;
  readonly telemetry?: RemoteTransportTelemetryView;
  readonly error?: string;
}
