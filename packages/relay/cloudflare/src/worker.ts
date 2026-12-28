/**
 * Halo Cloudflare Workers + Durable Objects 无服务器 E2EE 中继：
 * - 与 `packages/relay/src/server.ts` 及 `packages/shared/src/relayProtocol.ts` v1 协议兼容
 * - 健康检查：`GET /health` 与 `GET /_halo/relay/health`
 * - 鉴权：`/_halo/relay/connect` 使用 SHA-256 定长摘要 + 恒定时间 XOR 比较校验 `HALO_RELAY_AUTH_TOKEN`
 *   （非显式设置 `RELAY_ALLOW_INSECURE_NO_TOKEN=1` 时默认 fail-closed 拒绝无令牌部署）
 * - 隔离路由：按 `tunnelId` 映射到独立的 Durable Object `RelayRoom` 实例
 * - 零明文留存：仅按帧头元数据透传字节流/密文帧，不持久化、不记录业务载荷
 * - 安全边界：强制执行单帧体积上限、房间最大客户端连接数、挂起 HTTP 上限与心跳超时清理
 */

export const RELAY_PROTOCOL_VERSION = 1;
export const RELAY_CONNECT_PATH = '/_halo/relay/connect';
export const RELAY_HEALTH_PATH = '/_halo/relay/health';
export const RELAY_SIMPLE_HEALTH_PATH = '/health';
export const DEFAULT_RELAY_TUNNEL_ID = 'default';

const DEFAULT_MAX_CLIENT_FRAME_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_HOST_FRAME_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_HTTP_BODY_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_HTTP_RESPONSE_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_CLIENTS_PER_ROOM = 64;
const DEFAULT_MAX_PENDING_HTTP_PER_ROOM = 256;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 65_000;
const DEFAULT_WS_OPEN_TIMEOUT_MS = 10_000;

const TUNNEL_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/u;

const HTTP_HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const WS_HANDSHAKE_HEADERS = new Set([
  'connection',
  'upgrade',
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-extensions',
  'sec-websocket-accept',
]);

export type RelayHeaderValue = string | readonly string[];
export type RelayHeaders = Readonly<Record<string, RelayHeaderValue>>;

export interface DurableObjectStubLike {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
}

export interface DurableObjectNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): DurableObjectStubLike;
}

export interface DurableObjectStateLike {
  readonly id?: unknown;
}

export interface RelayWorkerEnv {
  readonly RELAY_ROOM: DurableObjectNamespaceLike;
  /** 生产环境通过 `wrangler secret put HALO_RELAY_AUTH_TOKEN` 注入。 */
  readonly HALO_RELAY_AUTH_TOKEN?: string;
  /** 仅本地调试允许设为 `"1"` 跳过令牌校验。 */
  readonly RELAY_ALLOW_INSECURE_NO_TOKEN?: string;
  /** 可选多开发机子域名根域名（例如 `relay.example.com`）。 */
  readonly RELAY_BASE_DOMAIN?: string;
  /** 可选客户端单帧体积上限（字节，默认 8 MiB）。 */
  readonly RELAY_MAX_FRAME_BYTES?: string;
  /** 可选主机隧道单帧体积上限（字节，默认 32 MiB）。 */
  readonly RELAY_MAX_HOST_FRAME_BYTES?: string;
  /** 可选房间最大客户端连接数（默认 64）。 */
  readonly RELAY_MAX_CLIENTS_PER_ROOM?: string;
  /** 可选 HTTP 请求体上限（字节，默认 16 MiB）。 */
  readonly RELAY_MAX_HTTP_BODY_BYTES?: string;
  /** 可选心跳间隔（毫秒，默认 25_000）。 */
  readonly RELAY_HEARTBEAT_INTERVAL_MS?: string;
  /** 可选心跳超时（毫秒，默认 65_000）。 */
  readonly RELAY_HEARTBEAT_TIMEOUT_MS?: string;
}

/** 兼容 Cloudflare Workers `WebSocket` 与纯单测 Mock Socket 的最小接口。 */
export interface RelaySocketLike {
  readonly readyState: number;
  accept?(): void;
  send(data: string | ArrayBuffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void;
  addEventListener(type: 'close', listener: (event: { readonly code?: number; readonly reason?: string }) => void): void;
  addEventListener(type: 'error', listener: (event: unknown) => void): void;
}

export interface RelayRoomConfig {
  readonly maxClientFrameBytes?: number;
  readonly maxHostFrameBytes?: number;
  readonly maxHttpBodyBytes?: number;
  readonly maxHttpResponseBytes?: number;
  readonly maxClientsPerRoom?: number;
  readonly maxPendingHttpPerRoom?: number;
  readonly requestTimeoutMs?: number;
  readonly heartbeatIntervalMs?: number;
  readonly heartbeatTimeoutMs?: number;
  readonly wsOpenTimeoutMs?: number;
  readonly now?: () => number;
}

export interface RelayRoomSnapshot {
  readonly tunnelId: string;
  readonly hostConnected: boolean;
  readonly activeClients: number;
  readonly pendingWsUpgrades: number;
  readonly pendingHttpRequests: number;
}

interface HostFrame {
  readonly type: string;
  readonly ts?: number;
  readonly id?: string;
  readonly status?: number;
  readonly headers?: RelayHeaders;
  readonly dataBase64?: string;
  readonly error?: string;
  readonly streamId?: string;
  readonly reason?: string;
  readonly data?: string;
  readonly binary?: boolean;
  readonly code?: number;
}

interface PendingHttpEntry {
  readonly timer: ReturnType<typeof setTimeout>;
  readonly resolve: (response: Response) => void;
  status: number;
  headers: Record<string, string>;
  writer?: WritableStreamDefaultWriter<Uint8Array>;
  responseBytes: number;
  headReceived: boolean;
  nullBodyStatus: boolean;
  settled: boolean;
}

interface ClientStreamEntry {
  readonly streamId: string;
  readonly socket: RelaySocketLike;
  lastSeenTs: number;
  lastPingTs: number;
  opened: boolean;
}

interface HostSession {
  readonly tunnelId: string;
  readonly publicUrl: string;
  readonly socket: RelaySocketLike;
  lastSeenTs: number;
  lastPingTs: number;
}

const WS_READY_CONNECTING = 0;
const WS_READY_OPEN = 1;

const textEncoder = new TextEncoder();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** 零分配 UTF-8 字节长度计算；提供 `limit` 时超出立即提前返回。 */
function utf8ByteLength(text: string, limit?: number): number {
  if (limit !== undefined && text.length * 3 <= limit) {
    return text.length * 3;
  }
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
    if (limit !== undefined && bytes > limit) {
      return bytes;
    }
  }
  return bytes;
}

function dataByteLength(data: unknown, limit?: number): number {
  if (typeof data === 'string') return utf8ByteLength(data, limit);
  if (data instanceof ArrayBuffer) return data.byteLength;
  if (ArrayBuffer.isView(data)) return data.byteLength;
  return 0;
}

function toUint8Array(data: ArrayBuffer | ArrayBufferView): Uint8Array {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function sanitizeCloseCode(code: number | undefined): number {
  if (code === undefined) return 1000;
  if (
    code === 1000 ||
    code === 1001 ||
    code === 1002 ||
    code === 1003 ||
    (code >= 1007 && code <= 1014) ||
    (code >= 3000 && code <= 4999)
  ) {
    return code;
  }
  return 1000;
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (text.length * 3 <= maxBytes) return text;
  if (utf8ByteLength(text, maxBytes) <= maxBytes) return text;
  // Each UTF-16 code unit encodes to at least 1 UTF-8 byte, so slicing first avoids O(N^2) scanning.
  let end = Math.min(text.length, maxBytes);
  while (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
    if (utf8ByteLength(text.slice(0, end), maxBytes) <= maxBytes) {
      return text.slice(0, end);
    }
    end -= 1;
  }
  return '';
}

function randomId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function headersToRelayRecord(headers: Headers, stripSet: ReadonlySet<string>): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (stripSet.has(lower)) return;
    out[lower] = value;
  });
  return out;
}

function filterResponseHeaders(headers: RelayHeaders | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (HTTP_HOP_BY_HOP_HEADERS.has(lower)) continue;
    out[lower] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  return out;
}

function extractHostname(hostHeader: string | null): string | undefined {
  if (!hostHeader) return undefined;
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    return end > 1 ? trimmed.slice(1, end) : undefined;
  }
  const colon = trimmed.indexOf(':');
  return colon >= 0 ? trimmed.slice(0, colon) : trimmed;
}

function normalizeBaseDomain(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim().toLowerCase().replace(/^\.+|\.+$/gu, '');
  if (!trimmed || trimmed.includes('/') || trimmed.includes(' ')) return undefined;
  return trimmed;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function offlineHtmlResponse(): Response {
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Halo Relay · Host Offline</title>
<style>
  body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #18181b; color: #f4f4f5; display: grid; place-items: center; min-height: 100vh; padding: 24px; }
  .card { max-width: 420px; width: 100%; background: #27272a; border: 1px solid #3f3f46; border-radius: 16px; padding: 24px; box-sizing: border-box; }
  h1 { margin: 0 0 8px; font-size: 16px; font-weight: 600; }
  p { margin: 0 0 16px; font-size: 13px; line-height: 1.6; color: #a1a1aa; }
  button { background: #3b82f6; color: #fff; border: 0; border-radius: 10px; padding: 8px 14px; font-size: 13px; cursor: pointer; }
</style>
</head>
<body>
  <div class="card">
    <h1>Halo 开发机当前未在线</h1>
    <p>云端中转运行正常，但尚未检测到对应隧道的开发机连接。请确认电脑端 IDE 已开启远程互通并连接此中转地址。</p>
    <button type="button" onclick="location.reload()">重新检测</button>
  </div>
</body>
</html>`;
  return new Response(html, {
    status: 503,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

export function normalizeRelayTunnelId(raw: string | null | undefined): string | undefined {
  const trimmed = raw?.trim().toLowerCase();
  if (!trimmed) return undefined;
  if (!TUNNEL_ID_RE.test(trimmed)) return undefined;
  return trimmed;
}

export function extractBearerToken(request: Request): string | undefined {
  const auth = request.headers.get('authorization');
  if (auth) {
    const match = auth.match(/^Bearer\s+(.+)$/iu);
    if (match?.[1]?.trim()) return match[1].trim();
  }
  const alt = request.headers.get('x-halo-relay-token');
  if (alt?.trim()) return alt.trim();
  return undefined;
}

async function sha256Bytes(text: string): Promise<Uint8Array> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', textEncoder.encode(text));
  return new Uint8Array(digest);
}

/**
 * 恒定时间令牌比对：先计算定长 SHA-256 摘要，再逐字节异或累加，杜绝长度或前缀短路泄露。
 */
export async function safeTokenEqual(expected: string, actual: string | undefined): Promise<boolean> {
  if (!expected || !actual) return false;
  const [expectedHash, actualHash] = await Promise.all([sha256Bytes(expected), sha256Bytes(actual)]);
  if (expectedHash.byteLength !== actualHash.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < expectedHash.byteLength; i += 1) {
    diff |= expectedHash[i]! ^ actualHash[i]!;
  }
  return diff === 0;
}

/**
 * 从请求解析目标 `tunnelId`：
 * - 若显式指定了 `?tunnelId=` 或 `X-Halo-Tunnel-Id`，必须符合 DNS label 约束（非法返回 `null`）
 * - 否则若配置了 `baseDomain`，从子域 `<tunnelId>.<baseDomain>` 提取
 * - 默认回落到 `'default'`
 */
export function resolveTunnelIdFromRequest(
  request: Request,
  rawBaseDomain?: string,
): string | null {
  const url = new URL(request.url);
  const explicit = url.searchParams.get('tunnelId') ?? request.headers.get('x-halo-tunnel-id');
  if (explicit !== null && explicit.trim() !== '') {
    return normalizeRelayTunnelId(explicit) ?? null;
  }

  const baseDomain = normalizeBaseDomain(rawBaseDomain);
  if (baseDomain) {
    const reqHost = extractHostname(request.headers.get('host')) ?? url.hostname.toLowerCase();
    const suffix = `.${baseDomain}`;
    if (reqHost.endsWith(suffix) && reqHost.length > suffix.length) {
      const sub = reqHost.slice(0, -suffix.length);
      return normalizeRelayTunnelId(sub) ?? null;
    }
  }

  return DEFAULT_RELAY_TUNNEL_ID;
}

function parseHostFrame(raw: string): HostFrame | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isPlainObject(parsed) || typeof parsed.type !== 'string') return undefined;
  return parsed as unknown as HostFrame;
}

function safeCloseSocket(socket: RelaySocketLike, code: number, reason: string): void {
  try {
    if (socket.readyState === WS_READY_OPEN || socket.readyState === WS_READY_CONNECTING) {
      socket.close(sanitizeCloseCode(code), truncateUtf8(reason, 123));
    }
  } catch {
    // ignore close errors on half-closed sockets
  }
}

function safeSendJson(socket: RelaySocketLike, payload: Record<string, unknown>): boolean {
  if (socket.readyState !== WS_READY_OPEN) return false;
  try {
    socket.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

async function readBodyWithLimit(request: Request, maxBytes: number): Promise<Uint8Array | 'too-large'> {
  if (!request.body) return new Uint8Array(0);
  const contentLength = request.headers.get('content-length');
  if (contentLength) {
    const declared = Number.parseInt(contentLength, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return 'too-large';
    }
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return 'too-large';
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 0) return new Uint8Array(0);
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

function buildConfigFromEnv(env: RelayWorkerEnv): RelayRoomConfig {
  return {
    maxClientFrameBytes: parsePositiveInt(env.RELAY_MAX_FRAME_BYTES, DEFAULT_MAX_CLIENT_FRAME_BYTES),
    maxHostFrameBytes: parsePositiveInt(env.RELAY_MAX_HOST_FRAME_BYTES, DEFAULT_MAX_HOST_FRAME_BYTES),
    maxClientsPerRoom: parsePositiveInt(env.RELAY_MAX_CLIENTS_PER_ROOM, DEFAULT_MAX_CLIENTS_PER_ROOM),
    maxHttpBodyBytes: parsePositiveInt(env.RELAY_MAX_HTTP_BODY_BYTES, DEFAULT_MAX_HTTP_BODY_BYTES),
    heartbeatIntervalMs: parsePositiveInt(env.RELAY_HEARTBEAT_INTERVAL_MS, DEFAULT_HEARTBEAT_INTERVAL_MS),
    heartbeatTimeoutMs: parsePositiveInt(env.RELAY_HEARTBEAT_TIMEOUT_MS, DEFAULT_HEARTBEAT_TIMEOUT_MS),
  };
}

/**
 * 单个 `tunnelId` 对应的无状态转发核心，独立于 Cloudflare Runtime，便于 Vitest 纯单测。
 */
export class RelayRoomCore {
  private readonly maxClientFrameBytes: number;
  private readonly maxHostFrameBytes: number;
  private readonly maxHttpBodyBytes: number;
  private readonly maxHttpResponseBytes: number;
  private readonly maxClientsPerRoom: number;
  private readonly maxPendingHttpPerRoom: number;
  private readonly requestTimeoutMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly wsOpenTimeoutMs: number;
  private readonly now: () => number;

  private host: HostSession | undefined;
  private readonly clients = new Map<string, ClientStreamEntry>();
  private readonly pendingWsTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly pendingHttp = new Map<string, PendingHttpEntry>();
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;

  constructor(config: RelayRoomConfig = {}) {
    this.maxClientFrameBytes = config.maxClientFrameBytes ?? DEFAULT_MAX_CLIENT_FRAME_BYTES;
    this.maxHostFrameBytes = config.maxHostFrameBytes ?? DEFAULT_MAX_HOST_FRAME_BYTES;
    this.maxHttpBodyBytes = config.maxHttpBodyBytes ?? DEFAULT_MAX_HTTP_BODY_BYTES;
    this.maxHttpResponseBytes = config.maxHttpResponseBytes ?? DEFAULT_MAX_HTTP_RESPONSE_BYTES;
    this.maxClientsPerRoom = config.maxClientsPerRoom ?? DEFAULT_MAX_CLIENTS_PER_ROOM;
    this.maxPendingHttpPerRoom = config.maxPendingHttpPerRoom ?? DEFAULT_MAX_PENDING_HTTP_PER_ROOM;
    this.requestTimeoutMs = config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.heartbeatIntervalMs = config.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.heartbeatTimeoutMs = config.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
    this.wsOpenTimeoutMs = config.wsOpenTimeoutMs ?? DEFAULT_WS_OPEN_TIMEOUT_MS;
    this.now = config.now ?? (() => Date.now());
  }

  getSnapshot(tunnelId = this.host?.tunnelId ?? DEFAULT_RELAY_TUNNEL_ID): RelayRoomSnapshot {
    return {
      tunnelId,
      hostConnected: Boolean(this.host && this.host.socket.readyState === WS_READY_OPEN),
      activeClients: this.clients.size,
      pendingWsUpgrades: this.pendingWsTimers.size,
      pendingHttpRequests: this.pendingHttp.size,
    };
  }

  startHeartbeat(): void {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      this.sweepHeartbeat();
    }, this.heartbeatIntervalMs);
    if (typeof (this.heartbeatTimer as { unref?: () => void }).unref === 'function') {
      (this.heartbeatTimer as { unref: () => void }).unref();
    }
  }

  stopHeartbeat(): void {
    if (!this.heartbeatTimer) return;
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
  }

  /**
   * 巡检 Host 与各客户端心跳：超时强制断开并清理挂起资源；空闲超过间隔则发送 `ping`。
   */
  sweepHeartbeat(): { readonly hostTimedOut: boolean; readonly closedClients: number } {
    const now = this.now();
    let hostTimedOut = false;
    let closedClients = 0;

    if (this.host) {
      const idleMs = now - this.host.lastSeenTs;
      if (idleMs > this.heartbeatTimeoutMs) {
        hostTimedOut = true;
        this.teardownHost(1001, 'Heartbeat timeout');
      } else if (now - this.host.lastPingTs >= this.heartbeatIntervalMs) {
        this.host.lastPingTs = now;
        safeSendJson(this.host.socket, { type: 'ping', ts: now });
      }
    }

    for (const [streamId, client] of [...this.clients.entries()]) {
      if (now - client.lastSeenTs > this.heartbeatTimeoutMs) {
        this.removeClient(streamId, 1001, 'Heartbeat timeout', true);
        closedClients += 1;
      }
    }

    if (!this.host && this.clients.size === 0) {
      this.stopHeartbeat();
    }

    return { hostTimedOut, closedClients };
  }

  /** 接入开发机 Host 隧道 WebSocket（同 `tunnelId` 新连接会替换旧连接）。 */
  attachHostSocket(socket: RelaySocketLike, tunnelId: string, publicUrl: string): void {
    if (this.host) {
      this.teardownHost(4002, 'Replaced by newer connection');
    }

    const now = this.now();
    const session: HostSession = {
      tunnelId,
      publicUrl,
      socket,
      lastSeenTs: now,
      lastPingTs: now,
    };
    this.host = session;
    this.startHeartbeat();

    socket.accept?.();
    safeSendJson(socket, {
      type: 'registered',
      protocolVersion: RELAY_PROTOCOL_VERSION,
      tunnelId,
      publicUrl,
    });

    socket.addEventListener('message', (event) => {
      if (this.host !== session) return;
      const size = dataByteLength(event.data, this.maxHostFrameBytes);
      if (size > this.maxHostFrameBytes) {
        this.teardownHost(1009, 'Host frame too large');
        return;
      }
      session.lastSeenTs = this.now();
      if (typeof event.data !== 'string') return;
      const frame = parseHostFrame(event.data);
      if (!frame) return;
      this.handleHostFrame(frame);
    });

    socket.addEventListener('close', () => {
      if (this.host === session) {
        this.teardownHost(1001, 'Host disconnected');
      }
    });

    socket.addEventListener('error', () => {
      if (this.host === session) {
        this.teardownHost(1011, 'Host socket error');
      }
    });
  }

  /**
   * 接入客户端 WebSocket（如手机端 `/ws`），返回 `{ ok: true, streamId }` 或拒绝状态码。
   * 仅透传密文/原始字节，不在 Room 内缓存或解析业务明文。
   */
  attachClientSocket(
    socket: RelaySocketLike,
    requestUrl: string,
    headers: RelayHeaders,
  ): { readonly ok: true; readonly streamId: string } | { readonly ok: false; readonly status: number; readonly error: string } {
    if (!this.host || this.host.socket.readyState !== WS_READY_OPEN) {
      return { ok: false, status: 503, error: 'Halo host is offline' };
    }
    if (this.clients.size >= this.maxClientsPerRoom) {
      return { ok: false, status: 429, error: 'Too many active clients in room' };
    }

    const streamId = randomId();
    const now = this.now();
    const entry: ClientStreamEntry = {
      streamId,
      socket,
      lastSeenTs: now,
      lastPingTs: now,
      opened: false,
    };
    this.clients.set(streamId, entry);

    const openTimer = setTimeout(() => {
      const current = this.clients.get(streamId);
      if (!current || current.opened) return;
      this.removeClient(streamId, 1011, 'Gateway timeout opening stream', true);
    }, this.wsOpenTimeoutMs);
    if (typeof (openTimer as { unref?: () => void }).unref === 'function') {
      (openTimer as { unref: () => void }).unref();
    }
    this.pendingWsTimers.set(streamId, openTimer);

    socket.accept?.();

    const sent = safeSendJson(this.host.socket, {
      type: 'ws.open',
      streamId,
      url: requestUrl,
      headers,
    });
    if (!sent) {
      this.removeClient(streamId, 1012, 'Halo host is offline', false);
      return { ok: false, status: 503, error: 'Halo host is offline' };
    }

    socket.addEventListener('message', (event) => {
      const current = this.clients.get(streamId);
      if (!current) return;
      const size = dataByteLength(event.data, this.maxClientFrameBytes);
      if (size > this.maxClientFrameBytes) {
        this.removeClient(streamId, 1009, 'Frame exceeds limit', true);
        return;
      }
      current.lastSeenTs = this.now();
      if (!this.host || this.host.socket.readyState !== WS_READY_OPEN) {
        this.removeClient(streamId, 1012, 'Halo host disconnected', false);
        return;
      }
      if (typeof event.data === 'string') {
        safeSendJson(this.host.socket, {
          type: 'ws.data',
          streamId,
          data: event.data,
        });
      } else if (event.data instanceof ArrayBuffer || ArrayBuffer.isView(event.data)) {
        safeSendJson(this.host.socket, {
          type: 'ws.data',
          streamId,
          data: bytesToBase64(toUint8Array(event.data)),
          binary: true,
        });
      }
    });

    socket.addEventListener('close', (event) => {
      if (!this.clients.has(streamId)) return;
      this.removeClient(streamId, event.code ?? 1000, event.reason ?? '', true);
    });

    socket.addEventListener('error', () => {
      if (!this.clients.has(streamId)) return;
      this.removeClient(streamId, 1011, 'Client socket error', true);
    });

    return { ok: true, streamId };
  }

  /** 经由 Host 隧道转发单次 HTTP 请求（与 `packages/relay/src/server.ts` 协议一致）。 */
  async forwardHttpRequest(request: Request): Promise<Response> {
    const hostOffline = (): Response => {
      const accept = request.headers.get('accept') ?? '';
      const pathname = new URL(request.url).pathname;
      if (accept.includes('application/json') || pathname.startsWith('/api/')) {
        return jsonResponse({ ok: false, error: 'Halo host is offline' }, 503);
      }
      return offlineHtmlResponse();
    };

    if (!this.host || this.host.socket.readyState !== WS_READY_OPEN) {
      return hostOffline();
    }

    if (this.pendingHttp.size >= this.maxPendingHttpPerRoom) {
      return jsonResponse({ ok: false, error: 'Too many pending requests' }, 503);
    }

    const body = await readBodyWithLimit(request, this.maxHttpBodyBytes);
    if (body === 'too-large') {
      return jsonResponse({ ok: false, error: 'Payload too large' }, 413);
    }

    const host = this.host;
    if (!host || host.socket.readyState !== WS_READY_OPEN) {
      return hostOffline();
    }

    if (this.pendingHttp.size >= this.maxPendingHttpPerRoom) {
      return jsonResponse({ ok: false, error: 'Too many pending requests' }, 503);
    }

    const id = randomId();
    const url = new URL(request.url);
    const headers = headersToRelayRecord(request.headers, HTTP_HOP_BY_HOP_HEADERS);
    headers['x-forwarded-proto'] = url.protocol === 'https:' ? 'https' : 'http';

    return await new Promise<Response>((resolve) => {
      const timer = setTimeout(() => {
        const pending = this.pendingHttp.get(id);
        if (!pending || pending.settled) return;
        pending.settled = true;
        this.pendingHttp.delete(id);
        if (pending.headReceived) {
          void pending.writer?.abort(new Error('Gateway timeout waiting for Halo host')).catch(() => undefined);
        } else {
          resolve(jsonResponse({ ok: false, error: 'Gateway timeout waiting for Halo host' }, 504));
        }
      }, this.requestTimeoutMs);
      if (typeof (timer as { unref?: () => void }).unref === 'function') {
        (timer as { unref: () => void }).unref();
      }

      const pending: PendingHttpEntry = {
        timer,
        resolve,
        status: 502,
        headers: {},
        responseBytes: 0,
        headReceived: false,
        nullBodyStatus: false,
        settled: false,
      };
      this.pendingHttp.set(id, pending);

      const frame: Record<string, unknown> = {
        type: 'http.request',
        id,
        method: request.method.toUpperCase(),
        url: `${url.pathname}${url.search}`,
        headers,
      };
      if (body.byteLength > 0) {
        frame.bodyBase64 = bytesToBase64(body);
      }

      const sent = safeSendJson(host.socket, frame);
      if (!sent) {
        clearTimeout(timer);
        pending.settled = true;
        this.pendingHttp.delete(id);
        resolve(jsonResponse({ ok: false, error: 'Halo host is offline' }, 503));
      }
    });
  }

  private handleHostFrame(frame: HostFrame): void {
    switch (frame.type) {
      case 'ping':
        if (this.host && typeof frame.ts === 'number') {
          safeSendJson(this.host.socket, { type: 'pong', ts: frame.ts });
        }
        return;
      case 'pong':
        return;
      case 'http.response.head': {
        if (!frame.id || typeof frame.status !== 'number') return;
        const pending = this.pendingHttp.get(frame.id);
        if (!pending || pending.settled || pending.headReceived) return;
        pending.headReceived = true;
        pending.status = frame.status;
        pending.headers = filterResponseHeaders(frame.headers);
        pending.nullBodyStatus = pending.status === 204 || pending.status === 304;
        if (pending.nullBodyStatus) {
          pending.resolve(new Response(null, { status: pending.status, headers: pending.headers }));
        } else {
          // Stream response chunks directly to avoid buffering full payloads in Durable Object memory.
          const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
          pending.writer = writable.getWriter();
          pending.resolve(new Response(readable, { status: pending.status, headers: pending.headers }));
        }
        return;
      }
      case 'http.response.chunk': {
        if (!frame.id || typeof frame.dataBase64 !== 'string' || !frame.dataBase64) return;
        const pending = this.pendingHttp.get(frame.id);
        if (!pending || pending.settled || !pending.headReceived || pending.nullBodyStatus) return;
        let chunk: Uint8Array<ArrayBuffer>;
        try {
          chunk = base64ToBytes(frame.dataBase64);
        } catch {
          // ignore malformed chunk base64; stream end will finalize
          return;
        }
        pending.responseBytes += chunk.byteLength;
        if (pending.responseBytes > this.maxHttpResponseBytes) {
          pending.settled = true;
          clearTimeout(pending.timer);
          this.pendingHttp.delete(frame.id);
          void pending.writer?.abort(new Error('Upstream response exceeded size limit')).catch(() => undefined);
          return;
        }
        void pending.writer?.write(chunk).catch(() => undefined);
        return;
      }
      case 'http.response.end': {
        if (!frame.id) return;
        const pending = this.pendingHttp.get(frame.id);
        if (!pending || pending.settled) return;
        pending.settled = true;
        clearTimeout(pending.timer);
        this.pendingHttp.delete(frame.id);
        if (!pending.headReceived) {
          pending.resolve(jsonResponse({ ok: false, error: frame.error ?? 'Halo host returned empty response' }, 502));
          return;
        }
        if (pending.nullBodyStatus) return;
        if (frame.error) {
          void pending.writer?.abort(new Error(frame.error)).catch(() => undefined);
        } else {
          void pending.writer?.close().catch(() => undefined);
        }
        return;
      }
      case 'ws.opened': {
        if (!frame.streamId) return;
        const client = this.clients.get(frame.streamId);
        if (!client) return;
        client.opened = true;
        this.clearPendingWsTimer(frame.streamId);
        return;
      }
      case 'ws.error': {
        if (!frame.streamId) return;
        this.removeClient(frame.streamId, 1011, frame.reason ?? `Upstream error ${frame.status ?? 502}`, false);
        return;
      }
      case 'ws.data': {
        if (!frame.streamId || typeof frame.data !== 'string') return;
        const client = this.clients.get(frame.streamId);
        if (!client || client.socket.readyState !== WS_READY_OPEN) return;
        if (frame.binary) {
          let rawBytes: Uint8Array<ArrayBuffer>;
          try {
            rawBytes = base64ToBytes(frame.data);
          } catch {
            this.removeClient(frame.streamId, 1007, 'Invalid binary frame encoding', true);
            return;
          }
          if (rawBytes.byteLength > this.maxClientFrameBytes) {
            this.removeClient(frame.streamId, 1009, 'Frame exceeds limit', true);
            return;
          }
          try {
            client.socket.send(rawBytes);
          } catch {
            this.removeClient(frame.streamId, 1011, 'Failed to forward frame to client', true);
          }
          return;
        }
        if (utf8ByteLength(frame.data, this.maxClientFrameBytes) > this.maxClientFrameBytes) {
          this.removeClient(frame.streamId, 1009, 'Frame exceeds limit', true);
          return;
        }
        try {
          client.socket.send(frame.data);
        } catch {
          this.removeClient(frame.streamId, 1011, 'Failed to forward frame to client', true);
        }
        return;
      }
      case 'ws.close': {
        if (!frame.streamId) return;
        this.removeClient(frame.streamId, frame.code ?? 1000, frame.reason ?? '', false);
        return;
      }
      default:
        return;
    }
  }

  private clearPendingWsTimer(streamId: string): void {
    const timer = this.pendingWsTimers.get(streamId);
    if (timer) {
      clearTimeout(timer);
      this.pendingWsTimers.delete(streamId);
    }
  }

  private removeClient(streamId: string, code: number, reason: string, notifyHost: boolean): void {
    this.clearPendingWsTimer(streamId);
    const client = this.clients.get(streamId);
    if (!client) return;
    this.clients.delete(streamId);
    safeCloseSocket(client.socket, code, reason);
    if (notifyHost && this.host && this.host.socket.readyState === WS_READY_OPEN) {
      safeSendJson(this.host.socket, {
        type: 'ws.close',
        streamId,
        code: sanitizeCloseCode(code),
        ...(reason ? { reason: truncateUtf8(reason, 123) } : {}),
      });
    }
    if (!this.host && this.clients.size === 0) {
      this.stopHeartbeat();
    }
  }

  private teardownHost(code: number, reason: string): void {
    const host = this.host;
    this.host = undefined;
    this.stopHeartbeat();

    if (host) {
      safeCloseSocket(host.socket, code, reason);
    }

    for (const [, pending] of this.pendingHttp) {
      if (pending.settled) continue;
      pending.settled = true;
      clearTimeout(pending.timer);
      if (pending.headReceived) {
        void pending.writer?.abort(new Error('Halo host disconnected')).catch(() => undefined);
      } else {
        pending.resolve(jsonResponse({ ok: false, error: 'Halo host disconnected' }, 502));
      }
    }
    this.pendingHttp.clear();

    for (const streamId of [...this.clients.keys()]) {
      this.removeClient(streamId, 1012, 'Host disconnected', false);
    }
  }
}

interface CloudflareWebSocketPair {
  readonly 0: RelaySocketLike;
  readonly 1: RelaySocketLike;
}

function createWebSocketPair(): [RelaySocketLike, RelaySocketLike] {
  const PairCtor = (globalThis as unknown as { WebSocketPair?: new () => CloudflareWebSocketPair }).WebSocketPair;
  if (!PairCtor) {
    throw new Error('WebSocketPair is unavailable in this runtime');
  }
  const pair = new PairCtor();
  return [pair[0], pair[1]];
}

function upgradeResponse(client: RelaySocketLike): Response {
  return new Response(null, { status: 101, webSocket: client } as ResponseInit & { webSocket: RelaySocketLike });
}

/** Cloudflare Durable Object：按 `tunnelId` 维护一个独立的 Halo 中继房间。 */
export class RelayRoom {
  private readonly core: RelayRoomCore;

  constructor(_state: DurableObjectStateLike, env: RelayWorkerEnv) {
    this.core = new RelayRoomCore(buildConfigFromEnv(env));
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const upgradeHeader = request.headers.get('upgrade')?.toLowerCase();

    if (url.pathname === RELAY_CONNECT_PATH) {
      if (upgradeHeader !== 'websocket') {
        return jsonResponse({ ok: false, error: 'Expected WebSocket upgrade' }, 426);
      }
      const tunnelId = normalizeRelayTunnelId(request.headers.get('x-halo-tunnel-id') ?? url.searchParams.get('tunnelId')) ?? DEFAULT_RELAY_TUNNEL_ID;
      const publicUrl = request.headers.get('x-halo-public-url') ?? url.origin;
      const [client, server] = createWebSocketPair();
      this.core.attachHostSocket(server, tunnelId, publicUrl);
      return upgradeResponse(client);
    }

    if (upgradeHeader === 'websocket') {
      const [client, server] = createWebSocketPair();
      const headers = headersToRelayRecord(request.headers, WS_HANDSHAKE_HEADERS);
      headers['x-forwarded-proto'] = url.protocol === 'https:' ? 'https' : 'http';
      const result = this.core.attachClientSocket(server, `${url.pathname}${url.search}`, headers);
      if (!result.ok) {
        return jsonResponse({ ok: false, error: result.error }, result.status);
      }
      return upgradeResponse(client);
    }

    return await this.core.forwardHttpRequest(request);
  }
}

/**
 * Worker 顶层请求处理器（导出供 Vitest 直接注入 Mock DurableObjectNamespace 测试）。
 */
export async function handleRelayWorkerRequest(request: Request, env: RelayWorkerEnv): Promise<Response> {
  const url = new URL(request.url);
  const mode = normalizeBaseDomain(env.RELAY_BASE_DOMAIN) ? 'subdomain' : 'single';

  if (
    (url.pathname === RELAY_SIMPLE_HEALTH_PATH || url.pathname === RELAY_HEALTH_PATH) &&
    (request.method === 'GET' || request.method === 'HEAD')
  ) {
    const body = JSON.stringify({
      ok: true,
      protocolVersion: RELAY_PROTOCOL_VERSION,
      runtime: 'cloudflare-workers',
      mode,
    });
    return new Response(request.method === 'HEAD' ? null : body, {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });
  }

  const tunnelId = resolveTunnelIdFromRequest(request, env.RELAY_BASE_DOMAIN);
  if (tunnelId === null) {
    return jsonResponse({ ok: false, error: 'Invalid tunnelId' }, 400);
  }

  if (url.pathname === RELAY_CONNECT_PATH) {
    const expectedToken = env.HALO_RELAY_AUTH_TOKEN?.trim() ?? '';
    const allowInsecure = env.RELAY_ALLOW_INSECURE_NO_TOKEN === '1';
    if (!expectedToken && !allowInsecure) {
      return jsonResponse({ ok: false, error: 'Relay auth token is not configured' }, 503);
    }
    if (expectedToken) {
      const provided = extractBearerToken(request);
      const valid = await safeTokenEqual(expectedToken, provided);
      if (!valid) {
        return jsonResponse({ ok: false, error: 'Unauthorized' }, 401);
      }
    }
  }

  const roomId = env.RELAY_ROOM.idFromName(tunnelId);
  const stub = env.RELAY_ROOM.get(roomId);

  const forwardHeaders = new Headers(request.headers);
  forwardHeaders.set('x-halo-tunnel-id', tunnelId);
  if (url.pathname === RELAY_CONNECT_PATH) {
    const baseDomain = normalizeBaseDomain(env.RELAY_BASE_DOMAIN);
    const proto = url.protocol === 'https:' ? 'https' : 'http';
    const publicUrl =
      baseDomain && tunnelId !== DEFAULT_RELAY_TUNNEL_ID
        ? `${proto}://${tunnelId}.${baseDomain}`
        : url.origin;
    forwardHeaders.set('x-halo-public-url', publicUrl);
  }

  const forwardedRequest = new Request(request.url, {
    method: request.method,
    headers: forwardHeaders,
    body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body,
  });

  return await stub.fetch(forwardedRequest);
}

export default {
  fetch(request: Request, env: RelayWorkerEnv): Promise<Response> {
    return handleRelayWorkerRequest(request, env);
  },
};
