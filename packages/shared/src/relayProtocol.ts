/**
 * Halo 自部署中转服务（Self-hosted Relay）反向隧道线缆协议（v1）：
 * - 开发机（Halo Host）主动出站建立 WSS 长连接到自建中转服务 `/_halo/relay/connect`
 * - 手机浏览器访问中转服务公网地址后，HTTP 请求与 `/ws` WebSocket 会话经由此隧道多路复用回开发机本地 `RemoteBridgeServer`
 * - 所有配对、设备 Cookie、ScopeGuard 权限边界仍完全留在开发机本地校验，中转端仅作 L7 透传
 */

export const RELAY_PROTOCOL_VERSION = 1;
export const RELAY_CONNECT_PATH = '/_halo/relay/connect';
export const RELAY_HEALTH_PATH = '/_halo/relay/health';
export const DEFAULT_RELAY_TUNNEL_ID = 'default';

export type RelayHeaderValue = string | readonly string[];
export type RelayHeaders = Readonly<Record<string, RelayHeaderValue>>;

export type RelayServerFrame =
  | {
      readonly type: 'registered';
      readonly protocolVersion: number;
      readonly tunnelId: string;
      readonly publicUrl: string;
    }
  | { readonly type: 'ping'; readonly ts: number }
  | { readonly type: 'pong'; readonly ts: number }
  | {
      readonly type: 'http.request';
      readonly id: string;
      readonly method: string;
      readonly url: string;
      readonly headers: RelayHeaders;
      readonly bodyBase64?: string;
    }
  | {
      readonly type: 'ws.open';
      readonly streamId: string;
      readonly url: string;
      readonly headers: RelayHeaders;
    }
  | {
      readonly type: 'ws.data';
      readonly streamId: string;
      readonly data: string;
      readonly binary?: boolean;
    }
  | {
      readonly type: 'ws.close';
      readonly streamId: string;
      readonly code?: number;
      readonly reason?: string;
    };

export type RelayHostFrame =
  | { readonly type: 'ping'; readonly ts: number }
  | { readonly type: 'pong'; readonly ts: number }
  | {
      readonly type: 'http.response.head';
      readonly id: string;
      readonly status: number;
      readonly headers: RelayHeaders;
    }
  | {
      readonly type: 'http.response.chunk';
      readonly id: string;
      readonly dataBase64: string;
    }
  | {
      readonly type: 'http.response.end';
      readonly id: string;
      readonly error?: string;
    }
  | { readonly type: 'ws.opened'; readonly streamId: string }
  | {
      readonly type: 'ws.error';
      readonly streamId: string;
      readonly status: number;
      readonly reason?: string;
    }
  | {
      readonly type: 'ws.data';
      readonly streamId: string;
      readonly data: string;
      readonly binary?: boolean;
    }
  | {
      readonly type: 'ws.close';
      readonly streamId: string;
      readonly code?: number;
      readonly reason?: string;
    };

const TUNNEL_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/u;

/**
 * 规范化自建中转服务器地址（允许 `https://` 与用于本地/内网调试的 `http://`），返回纯净 origin。
 */
export function normalizeRelayServerUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
    if (!parsed.hostname) return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

/**
 * 规范化可选隧道标识（用于多开发机子域名路由，满足 DNS label 约束：小写字母/数字/连字符，1-32 字符）。
 */
export function normalizeRelayTunnelId(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim().toLowerCase();
  if (!trimmed) return undefined;
  if (!TUNNEL_ID_RE.test(trimmed)) return undefined;
  return trimmed;
}

/** 根据中转服务器 HTTP(S) 根地址构建隧道 WebSocket 连接 URL。 */
export function buildRelayConnectWsUrl(serverUrl: string, tunnelId?: string): string {
  const parsed = new URL(serverUrl);
  const wsProto = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  const query = tunnelId ? `?tunnelId=${encodeURIComponent(tunnelId)}` : '';
  return `${wsProto}//${parsed.host}${RELAY_CONNECT_PATH}${query}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string';
}

function isOptionalNumber(value: unknown): value is number | undefined {
  return value === undefined || isFiniteNumber(value);
}

function isValidHttpStatus(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599;
}

function isRelayHeaders(value: unknown): value is RelayHeaders {
  if (!isPlainObject(value)) return false;
  for (const header of Object.values(value)) {
    if (typeof header === 'string') continue;
    if (Array.isArray(header) && header.every((item) => typeof item === 'string')) continue;
    return false;
  }
  return true;
}

function validateRelayFrame(obj: Record<string, unknown>): boolean {
  switch (obj.type) {
    case 'registered':
      return (
        isFiniteNumber(obj.protocolVersion) &&
        isNonEmptyString(obj.tunnelId) &&
        isNonEmptyString(obj.publicUrl)
      );
    case 'ping':
    case 'pong':
      return isFiniteNumber(obj.ts);
    case 'http.request':
      return (
        isNonEmptyString(obj.id) &&
        isNonEmptyString(obj.method) &&
        isNonEmptyString(obj.url) &&
        isRelayHeaders(obj.headers) &&
        isOptionalString(obj.bodyBase64)
      );
    case 'ws.open':
      return isNonEmptyString(obj.streamId) && isNonEmptyString(obj.url) && isRelayHeaders(obj.headers);
    case 'http.response.head':
      return isNonEmptyString(obj.id) && isValidHttpStatus(obj.status) && isRelayHeaders(obj.headers);
    case 'http.response.chunk':
      return isNonEmptyString(obj.id) && typeof obj.dataBase64 === 'string';
    case 'http.response.end':
      return isNonEmptyString(obj.id) && isOptionalString(obj.error);
    case 'ws.opened':
      return isNonEmptyString(obj.streamId);
    case 'ws.error':
      return isNonEmptyString(obj.streamId) && isValidHttpStatus(obj.status) && isOptionalString(obj.reason);
    case 'ws.data':
      return (
        isNonEmptyString(obj.streamId) &&
        typeof obj.data === 'string' &&
        (obj.binary === undefined || typeof obj.binary === 'boolean')
      );
    case 'ws.close':
      return isNonEmptyString(obj.streamId) && isOptionalNumber(obj.code) && isOptionalString(obj.reason);
    default:
      return false;
  }
}

export function parseRelayFrame(raw: string): RelayServerFrame | RelayHostFrame | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isPlainObject(parsed)) return undefined;
  if (!validateRelayFrame(parsed)) return undefined;
  return parsed as unknown as RelayServerFrame | RelayHostFrame;
}
