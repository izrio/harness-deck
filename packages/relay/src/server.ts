/**
 * Halo 自部署中转服务端（Self-hosted Relay Server）：
 * - 方案 A：默认单机根路径直出（`https://halo.example.com/`），并可选通过 `RELAY_BASE_DOMAIN`
 *   支持多开发机按子域名隔离（`https://<tunnelId>.halo.example.com/`）
 * - 开发机主动出站建立 WSS 长连接到 `/_halo/relay/connect`；手机端所有 HTTP 与 `/ws` 流量
 *   均通过隧道多路复用回开发机本地 `RemoteBridgeServer`，设备配对与 Cookie/ScopeGuard 边界不变
 */
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, STATUS_CODES, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import {
  DEFAULT_RELAY_TUNNEL_ID,
  normalizeRelayServerUrl,
  normalizeRelayTunnelId,
  parseRelayFrame,
  RELAY_CONNECT_PATH,
  RELAY_HEALTH_PATH,
  RELAY_PROTOCOL_VERSION,
  type RelayHeaders,
  type RelayHostFrame,
  type RelayServerFrame,
} from '@harness-deck/shared';

const DEFAULT_PORT = 8787;
const DEFAULT_HOST = '0.0.0.0';
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_WS_OPEN_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000;
const MAX_TUNNEL_WS_PAYLOAD_BYTES = 32 * 1024 * 1024;
const MAX_BROWSER_WS_PAYLOAD_BYTES = 8 * 1024 * 1024;
const MAX_PENDING_HTTP_PER_TUNNEL = 256;
const MAX_PENDING_WS_UPGRADES_PER_TUNNEL = 128;
const MAX_WS_STREAMS_PER_TUNNEL = 256;
const MAX_WS_BUFFERED_BYTES = 16 * 1024 * 1024;
const MAX_HTTP_RESPONSE_BYTES = 32 * 1024 * 1024;
const MAX_TUNNELS = 256;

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

export interface RelayServerOptions {
  readonly host?: string;
  readonly port?: number;
  /** 可选接入密钥；非空时开发机连接 `/_halo/relay/connect` 必须携带匹配的 Bearer Token。 */
  readonly token?: string;
  /** 可选规范公网根地址（例如 `https://halo.example.com`）；省略时自动依据反向代理请求头推导。 */
  readonly publicUrl?: string;
  /** 可选多机子域名根域名（例如 `halo.example.com`）；启用后非默认 tunnelId 路由到 `<tunnelId>.<baseDomain>`。 */
  readonly baseDomain?: string;
  readonly requestTimeoutMs?: number;
  readonly maxBodyBytes?: number;
  readonly heartbeatIntervalMs?: number;
  readonly log?: (line: string) => void;
}

export interface RelayServerHandle {
  readonly server: Server;
  readonly host: string;
  readonly port: number;
  readonly mode: 'single' | 'subdomain';
  readonly connectedTunnelIds: () => readonly string[];
  readonly close: () => Promise<void>;
}

interface PendingHttp {
  readonly res: ServerResponse;
  readonly timer: ReturnType<typeof setTimeout>;
  headSent: boolean;
  bytesSent: number;
}

interface PendingWsUpgrade {
  readonly req: IncomingMessage;
  readonly socket: Duplex;
  readonly head: Buffer;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface TunnelSession {
  readonly tunnelId: string;
  readonly publicUrl: string;
  readonly ws: WebSocket;
  readonly pendingHttp: Map<string, PendingHttp>;
  readonly pendingWsUpgrades: Map<string, PendingWsUpgrade>;
  readonly wsStreams: Map<string, WebSocket>;
  missedPongs: number;
  heartbeatTimer?: ReturnType<typeof setInterval>;
}

function sha256(text: string): Buffer {
  return createHash('sha256').update(text, 'utf8').digest();
}

function safeTokenEqual(expected: string, actual: string | undefined): boolean {
  if (!actual) return false;
  return timingSafeEqual(sha256(expected), sha256(actual));
}

function extractBearerToken(req: IncomingMessage): string | undefined {
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    const match = auth.match(/^Bearer\s+(.+)$/iu);
    if (match?.[1]) return match[1].trim();
  }
  const alt = req.headers['x-halo-relay-token'];
  if (typeof alt === 'string' && alt.trim()) return alt.trim();
  return undefined;
}

function extractHostname(hostHeader: string | undefined): string | undefined {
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

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function toRelayHeaders(headers: IncomingHttpHeaders, stripSet: ReadonlySet<string>): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (stripSet.has(lower)) continue;
    out[lower] = Array.isArray(value) ? [...value] : value;
  }
  return out;
}

function filterResponseHeaders(headers: RelayHeaders): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (HTTP_HOP_BY_HOP_HEADERS.has(lower)) continue;
    out[lower] = Array.isArray(value) ? [...value] : String(value);
  }
  return out;
}

function safeParseRequestUrl(raw: string | undefined, fallbackPath: string): URL | undefined {
  try {
    return new URL(raw ?? fallbackPath, 'http://localhost');
  } catch {
    return undefined;
  }
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (text.length * 3 <= maxBytes) return text;
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  // Each UTF-16 code unit encodes to at least 1 UTF-8 byte, so slicing first avoids O(N^2) scanning.
  let end = Math.min(text.length, maxBytes);
  while (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
    if (Buffer.byteLength(text.slice(0, end), 'utf8') <= maxBytes) {
      return text.slice(0, end);
    }
    end -= 1;
  }
  return '';
}

function inferRequestProto(req: IncomingMessage, configuredPublicUrl: string | undefined): 'http' | 'https' {
  if (configuredPublicUrl) {
    return configuredPublicUrl.startsWith('https://') ? 'https' : 'http';
  }
  const forwarded = req.headers['x-forwarded-proto'];
  if (typeof forwarded === 'string') {
    const first = forwarded.split(',')[0]?.trim().toLowerCase();
    if (first === 'https' || first === 'http') return first;
  }
  if ((req.socket as { encrypted?: boolean }).encrypted) return 'https';
  return 'http';
}

function writeRawHttpError(socket: Duplex, status: number, message?: string): void {
  const cleanMessage = message?.replace(/[\r\n\0]+/gu, ' ').trim();
  const reason = cleanMessage || STATUS_CODES[status] || 'Error';
  try {
    socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {
    // ignore broken pipe
  } finally {
    socket.destroy();
  }
}

function renderOfflineHtml(): string {
  return `<!doctype html>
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
    <p>中转服务运行正常，但尚未检测到开发机 Halo 插件的隧道连接。请确认电脑端 IDE 已开启「远程互通 → 自建中转」，然后点击重试。</p>
    <button type="button" onclick="location.reload()">重新检测</button>
  </div>
</body>
</html>`;
}

function sendFrame(ws: WebSocket, frame: RelayServerFrame): boolean {
  if (ws.readyState !== WebSocket.OPEN) return false;
  if (ws.bufferedAmount > MAX_WS_BUFFERED_BYTES) return false;
  try {
    ws.send(JSON.stringify(frame));
    return true;
  } catch {
    return false;
  }
}

async function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return await new Promise<Buffer>((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        rejectBody(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.pause();
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolveBody(chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      rejectBody(err);
    });
  });
}

export async function createRelayServer(options: RelayServerOptions = {}): Promise<RelayServerHandle> {
  const host = options.host ?? DEFAULT_HOST;
  const preferredPort = options.port ?? DEFAULT_PORT;
  const requiredToken = options.token?.trim() || undefined;
  const configuredPublicUrl = normalizeRelayServerUrl(options.publicUrl);
  const baseDomain = normalizeBaseDomain(options.baseDomain);
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const log = options.log ?? (() => undefined);

  const tunnels = new Map<string, TunnelSession>();
  const tunnelWss = new WebSocketServer({ noServer: true, maxPayload: MAX_TUNNEL_WS_PAYLOAD_BYTES });
  const browserWss = new WebSocketServer({ noServer: true, maxPayload: MAX_BROWSER_WS_PAYLOAD_BYTES });

  const teardownTunnel = (session: TunnelSession, closeCode = 1001, closeReason = 'Tunnel closed'): void => {
    if (session.heartbeatTimer) {
      clearInterval(session.heartbeatTimer);
      session.heartbeatTimer = undefined;
    }
    if (tunnels.get(session.tunnelId) === session) {
      tunnels.delete(session.tunnelId);
    }
    for (const [, pending] of session.pendingHttp) {
      clearTimeout(pending.timer);
      if (!pending.res.writableEnded) {
        if (!pending.headSent) {
          pending.res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          pending.res.end(JSON.stringify({ ok: false, error: 'Halo host disconnected' }));
        } else {
          pending.res.end();
        }
      }
    }
    session.pendingHttp.clear();

    for (const [, pendingWs] of session.pendingWsUpgrades) {
      clearTimeout(pendingWs.timer);
      writeRawHttpError(pendingWs.socket, 503, 'Host Disconnected');
    }
    session.pendingWsUpgrades.clear();

    for (const [, clientWs] of session.wsStreams) {
      try {
        if (clientWs.readyState === WebSocket.OPEN || clientWs.readyState === WebSocket.CONNECTING) {
          clientWs.close(1012, 'Host disconnected');
        }
      } catch {
        // ignore
      }
    }
    session.wsStreams.clear();

    try {
      if (session.ws.readyState === WebSocket.OPEN || session.ws.readyState === WebSocket.CONNECTING) {
        session.ws.close(sanitizeCloseCode(closeCode), closeReason);
      }
    } catch {
      // ignore
    }
  };

  const resolveTunnelForRequest = (req: IncomingMessage): TunnelSession | undefined => {
    const reqHost = extractHostname(req.headers.host);
    if (baseDomain && reqHost) {
      const suffix = `.${baseDomain}`;
      if (reqHost.endsWith(suffix) && reqHost.length > suffix.length) {
        const sub = reqHost.slice(0, -suffix.length);
        return tunnels.get(sub);
      }
      if (reqHost === baseDomain) {
        return tunnels.get(DEFAULT_RELAY_TUNNEL_ID);
      }
    }
    const direct = tunnels.get(DEFAULT_RELAY_TUNNEL_ID);
    if (direct) return direct;
    if (!baseDomain && tunnels.size === 1) {
      return tunnels.values().next().value;
    }
    return undefined;
  };

  const computeTunnelPublicUrl = (req: IncomingMessage, tunnelId: string): string => {
    const proto = inferRequestProto(req, configuredPublicUrl);
    if (baseDomain && tunnelId !== DEFAULT_RELAY_TUNNEL_ID) {
      return `${proto}://${tunnelId}.${baseDomain}`;
    }
    if (configuredPublicUrl) {
      return configuredPublicUrl;
    }
    const hostHeader = req.headers.host?.trim() || `127.0.0.1:${preferredPort}`;
    return `${proto}://${hostHeader}`;
  };

  const handleTunnelFrame = (session: TunnelSession, frame: RelayHostFrame): void => {
    switch (frame.type) {
      case 'ping':
        sendFrame(session.ws, { type: 'pong', ts: frame.ts });
        return;
      case 'pong':
        session.missedPongs = 0;
        return;
      case 'http.response.head': {
        const pending = session.pendingHttp.get(frame.id);
        if (!pending || pending.res.writableEnded || pending.headSent) return;
        pending.headSent = true;
        pending.res.writeHead(frame.status, filterResponseHeaders(frame.headers));
        return;
      }
      case 'http.response.chunk': {
        const pending = session.pendingHttp.get(frame.id);
        if (!pending || pending.res.writableEnded || pending.res.destroyed) return;
        if (frame.dataBase64) {
          const chunk = Buffer.from(frame.dataBase64, 'base64');
          pending.bytesSent += chunk.length;
          if (pending.bytesSent > MAX_HTTP_RESPONSE_BYTES || pending.res.writableLength > MAX_HTTP_RESPONSE_BYTES) {
            clearTimeout(pending.timer);
            session.pendingHttp.delete(frame.id);
            pending.res.destroy();
            return;
          }
          pending.res.write(chunk);
        }
        return;
      }
      case 'http.response.end': {
        const pending = session.pendingHttp.get(frame.id);
        if (!pending) return;
        clearTimeout(pending.timer);
        session.pendingHttp.delete(frame.id);
        if (pending.res.writableEnded) return;
        if (frame.error && !pending.headSent) {
          pending.res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          pending.res.end(JSON.stringify({ ok: false, error: frame.error }));
          return;
        }
        pending.res.end();
        return;
      }
      case 'ws.opened': {
        const pending = session.pendingWsUpgrades.get(frame.streamId);
        if (!pending) return;
        clearTimeout(pending.timer);
        session.pendingWsUpgrades.delete(frame.streamId);
        if (session.wsStreams.size >= MAX_WS_STREAMS_PER_TUNNEL) {
          writeRawHttpError(pending.socket, 503, 'Too many active WebSocket streams');
          return;
        }
        browserWss.handleUpgrade(pending.req, pending.socket, pending.head, (clientWs) => {
          session.wsStreams.set(frame.streamId, clientWs);

          clientWs.on('message', (rawData, isBinary) => {
            const payload = isBinary
              ? rawDataToBuffer(rawData).toString('base64')
              : rawDataToBuffer(rawData).toString('utf8');
            sendFrame(session.ws, {
              type: 'ws.data',
              streamId: frame.streamId,
              data: payload,
              ...(isBinary ? { binary: true } : {}),
            });
          });

          clientWs.on('close', (code, reason) => {
            if (session.wsStreams.get(frame.streamId) === clientWs) {
              session.wsStreams.delete(frame.streamId);
            }
            sendFrame(session.ws, {
              type: 'ws.close',
              streamId: frame.streamId,
              code: sanitizeCloseCode(code),
              ...(reason.length > 0 ? { reason: reason.toString('utf8') } : {}),
            });
          });

          clientWs.on('error', () => {
            if (session.wsStreams.get(frame.streamId) === clientWs) {
              session.wsStreams.delete(frame.streamId);
            }
            sendFrame(session.ws, {
              type: 'ws.close',
              streamId: frame.streamId,
              code: 1011,
              reason: 'Client socket error',
            });
          });
        });
        return;
      }
      case 'ws.error': {
        const pending = session.pendingWsUpgrades.get(frame.streamId);
        if (!pending) return;
        clearTimeout(pending.timer);
        session.pendingWsUpgrades.delete(frame.streamId);
        writeRawHttpError(pending.socket, frame.status || 502, frame.reason);
        return;
      }
      case 'ws.data': {
        const clientWs = session.wsStreams.get(frame.streamId);
        if (!clientWs || clientWs.readyState !== WebSocket.OPEN) return;
        if (clientWs.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
          session.wsStreams.delete(frame.streamId);
          try {
            clientWs.close(1011, 'Slow consumer');
          } catch {
            // ignore
          }
          sendFrame(session.ws, {
            type: 'ws.close',
            streamId: frame.streamId,
            code: 1011,
            reason: 'Slow consumer',
          });
          return;
        }
        try {
          if (frame.binary) {
            clientWs.send(Buffer.from(frame.data, 'base64'), { binary: true });
          } else {
            clientWs.send(frame.data, { binary: false });
          }
        } catch {
          // ignore send error; close event will clean up
        }
        return;
      }
      case 'ws.close': {
        const clientWs = session.wsStreams.get(frame.streamId);
        if (!clientWs) return;
        session.wsStreams.delete(frame.streamId);
        try {
          if (clientWs.readyState === WebSocket.OPEN || clientWs.readyState === WebSocket.CONNECTING) {
            clientWs.close(sanitizeCloseCode(frame.code), truncateUtf8(frame.reason ?? '', 123));
          }
        } catch {
          // ignore
        }
        return;
      }
    }
  };

  const handleTunnelUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    if (requiredToken) {
      const provided = extractBearerToken(req);
      if (!safeTokenEqual(requiredToken, provided)) {
        writeRawHttpError(socket, 401, 'Unauthorized');
        return;
      }
    }

    const parsedUrl = safeParseRequestUrl(req.url, RELAY_CONNECT_PATH);
    if (!parsedUrl) {
      writeRawHttpError(socket, 400, 'Bad Request');
      return;
    }
    const rawTunnelId =
      parsedUrl.searchParams.get('tunnelId') ??
      (typeof req.headers['x-halo-tunnel-id'] === 'string' ? req.headers['x-halo-tunnel-id'] : undefined);
    let tunnelId = DEFAULT_RELAY_TUNNEL_ID;
    if (rawTunnelId && rawTunnelId.trim()) {
      const normalized = normalizeRelayTunnelId(rawTunnelId);
      if (!normalized) {
        writeRawHttpError(socket, 400, 'Invalid tunnelId');
        return;
      }
      tunnelId = normalized;
    }

    if (!tunnels.has(tunnelId) && tunnels.size >= MAX_TUNNELS) {
      writeRawHttpError(socket, 503, 'Too many active tunnels');
      return;
    }

    const publicUrl = computeTunnelPublicUrl(req, tunnelId);

    tunnelWss.handleUpgrade(req, socket, head, (ws) => {
      const previous = tunnels.get(tunnelId);
      if (!previous && tunnels.size >= MAX_TUNNELS) {
        try {
          ws.close(1013, 'Too many active tunnels');
        } catch {
          // ignore
        }
        return;
      }
      if (previous) {
        log(`Tunnel "${tunnelId}" replaced by new host connection`);
        teardownTunnel(previous, 4002, 'Replaced by newer connection');
      }

      const session: TunnelSession = {
        tunnelId,
        publicUrl,
        ws,
        pendingHttp: new Map(),
        pendingWsUpgrades: new Map(),
        wsStreams: new Map(),
        missedPongs: 0,
      };
      tunnels.set(tunnelId, session);
      log(`Tunnel "${tunnelId}" connected -> ${publicUrl}`);

      sendFrame(ws, {
        type: 'registered',
        protocolVersion: RELAY_PROTOCOL_VERSION,
        tunnelId,
        publicUrl,
      });

      session.heartbeatTimer = setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) return;
        session.missedPongs += 1;
        if (session.missedPongs > 2) {
          log(`Tunnel "${tunnelId}" heartbeat timed out`);
          teardownTunnel(session, 1001, 'Heartbeat timeout');
          return;
        }
        sendFrame(ws, { type: 'ping', ts: Date.now() });
      }, heartbeatIntervalMs);
      session.heartbeatTimer.unref?.();

      ws.on('message', (rawData) => {
        const text = rawDataToBuffer(rawData).toString('utf8');
        const frame = parseRelayFrame(text);
        if (!frame) return;
        try {
          handleTunnelFrame(session, frame as RelayHostFrame);
        } catch (error) {
          log(`Failed to handle relay frame: ${error instanceof Error ? error.message : String(error)}`);
        }
      });

      ws.on('close', () => {
        log(`Tunnel "${tunnelId}" disconnected`);
        teardownTunnel(session);
      });

      ws.on('error', () => {
        teardownTunnel(session);
      });
    });
  };

  const handleBrowserWsUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    const tunnel = resolveTunnelForRequest(req);
    if (!tunnel || tunnel.ws.readyState !== WebSocket.OPEN) {
      writeRawHttpError(socket, 503, 'Halo Host Offline');
      return;
    }
    if (tunnel.pendingWsUpgrades.size >= MAX_PENDING_WS_UPGRADES_PER_TUNNEL) {
      writeRawHttpError(socket, 503, 'Too many pending WebSocket upgrades');
      return;
    }

    const streamId = randomUUID();
    const headers = toRelayHeaders(req.headers, WS_HANDSHAKE_HEADERS);
    headers['x-forwarded-proto'] = inferRequestProto(req, tunnel.publicUrl);

    const timer = setTimeout(() => {
      const pending = tunnel.pendingWsUpgrades.get(streamId);
      if (!pending) return;
      tunnel.pendingWsUpgrades.delete(streamId);
      writeRawHttpError(pending.socket, 504, 'Gateway Timeout');
    }, DEFAULT_WS_OPEN_TIMEOUT_MS);
    timer.unref?.();

    const clearPending = () => {
      const pending = tunnel.pendingWsUpgrades.get(streamId);
      if (!pending) return;
      clearTimeout(pending.timer);
      tunnel.pendingWsUpgrades.delete(streamId);
    };
    tunnel.pendingWsUpgrades.set(streamId, { req, socket, head, timer });
    socket.once('error', clearPending);
    socket.once('close', clearPending);

    const ok = sendFrame(tunnel.ws, {
      type: 'ws.open',
      streamId,
      url: req.url ?? '/ws',
      headers,
    });
    if (!ok) {
      clearTimeout(timer);
      tunnel.pendingWsUpgrades.delete(streamId);
      writeRawHttpError(socket, 503, 'Halo Host Offline');
    }
  };

  const handleHttpRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const parsedUrl = safeParseRequestUrl(req.url, '/');
    if (!parsedUrl) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'Bad Request' }));
      return;
    }
    if (parsedUrl.pathname === RELAY_HEALTH_PATH && (req.method === 'GET' || req.method === 'HEAD')) {
      const payload = JSON.stringify({
        ok: true,
        protocolVersion: RELAY_PROTOCOL_VERSION,
        mode: baseDomain ? 'subdomain' : 'single',
        connectedTunnels: tunnels.size,
      });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(req.method === 'HEAD' ? undefined : payload);
      return;
    }

    const tunnel = resolveTunnelForRequest(req);
    if (!tunnel || tunnel.ws.readyState !== WebSocket.OPEN) {
      const accept = String(req.headers.accept ?? '');
      const wantsJson = accept.includes('application/json') || parsedUrl.pathname.startsWith('/api/');
      if (wantsJson) {
        res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: 'Halo host is offline' }));
      } else {
        res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(renderOfflineHtml());
      }
      return;
    }

    let body: Buffer;
    try {
      body = await readRequestBody(req, maxBodyBytes);
    } catch (error) {
      const status = (error as { statusCode?: number }).statusCode === 413 ? 413 : 400;
      if (!res.destroyed && !res.writableEnded) {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: status === 413 ? 'Payload too large' : 'Invalid request body' }));
      }
      return;
    }

    if (tunnel.pendingHttp.size >= MAX_PENDING_HTTP_PER_TUNNEL) {
      res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'Too many pending requests' }));
      return;
    }

    const id = randomUUID();
    const headers = toRelayHeaders(req.headers, HTTP_HOP_BY_HOP_HEADERS);
    headers['x-forwarded-proto'] = inferRequestProto(req, tunnel.publicUrl);

    const timer = setTimeout(() => {
      const pending = tunnel.pendingHttp.get(id);
      if (!pending) return;
      tunnel.pendingHttp.delete(id);
      if (!pending.res.writableEnded) {
        if (!pending.headSent) {
          pending.res.writeHead(504, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          pending.res.end(JSON.stringify({ ok: false, error: 'Gateway timeout waiting for Halo host' }));
        } else {
          pending.res.end();
        }
      }
    }, requestTimeoutMs);
    timer.unref?.();

    tunnel.pendingHttp.set(id, { res, timer, headSent: false, bytesSent: 0 });
    res.once('close', () => {
      const pending = tunnel.pendingHttp.get(id);
      if (!pending) return;
      clearTimeout(pending.timer);
      tunnel.pendingHttp.delete(id);
    });

    const sent = sendFrame(tunnel.ws, {
      type: 'http.request',
      id,
      method: (req.method ?? 'GET').toUpperCase(),
      url: req.url ?? '/',
      headers,
      ...(body.length > 0 ? { bodyBase64: body.toString('base64') } : {}),
    });

    if (!sent) {
      clearTimeout(timer);
      tunnel.pendingHttp.delete(id);
      res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'Halo host is offline' }));
    }
  };

  const server = createServer((req, res) => {
    void handleHttpRequest(req, res).catch((error) => {
      log(`HTTP request handling error: ${error instanceof Error ? error.message : String(error)}`);
      try {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ ok: false, error: 'Internal relay error' }));
        } else if (!res.writableEnded) {
          res.end();
        }
      } catch {
        // ignore response errors on aborted requests
      }
    });
  });

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    });
    try {
      const parsedUrl = safeParseRequestUrl(req.url, '/');
      if (!parsedUrl) {
        writeRawHttpError(socket, 400, 'Bad Request');
        return;
      }
      if (parsedUrl.pathname === RELAY_CONNECT_PATH) {
        handleTunnelUpgrade(req, socket, head);
        return;
      }
      handleBrowserWsUpgrade(req, socket, head);
    } catch (error) {
      log(`WebSocket upgrade handling error: ${error instanceof Error ? error.message : String(error)}`);
      writeRawHttpError(socket, 500, 'Internal relay error');
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(preferredPort, host, () => {
      server.removeListener('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  const listeningPort = typeof addr === 'object' && addr ? addr.port : preferredPort;
  log(`Halo Relay listening on http://${host}:${listeningPort} (mode=${baseDomain ? 'subdomain' : 'single'})`);

  return {
    server,
    host,
    port: listeningPort,
    mode: baseDomain ? 'subdomain' : 'single',
    connectedTunnelIds: () => [...tunnels.keys()],
    close: async () => {
      for (const session of [...tunnels.values()]) {
        teardownTunnel(session, 1001, 'Relay server shutting down');
      }
      await new Promise<void>((resolveClose) => tunnelWss.close(() => resolveClose()));
      await new Promise<void>((resolveClose) => browserWss.close(() => resolveClose()));
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}
