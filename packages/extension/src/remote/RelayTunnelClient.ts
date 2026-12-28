/**
 * 自部署中转服务隧道客户端（运行在 Halo 宿主进程）：
 * - 通过 `createProxyAwareWebSocket` 主动出站建立 WSS 连接到用户的自建中转服务（兼容 HTTP/SOCKS5 代理与 WSL2 NAT/Mirrored）
 * - 将中转服务发来的 HTTP 请求与 `/ws` WebSocket 会话转发回本机 `RemoteBridgeServer`（127.0.0.1）
 * - 支持心跳保活、往返延迟测量、指数退避自动重连，以及 401/400/被顶替 致命错误快速停止
 */
import { request as httpRequest, type ClientRequest } from 'node:http';
import { WebSocket, type RawData } from 'ws';
import {
  buildRelayConnectWsUrl,
  parseRelayFrame,
  type RelayHeaders,
  type RelayHostFrame,
  type RelayServerFrame,
  type RemoteRelayStatus,
  type RemoteRelayView,
} from '@harness-deck/shared';
import { describeFetchError } from '../providers/proxyFetch.ts';

const HEARTBEAT_INTERVAL_MS = 25_000;
const INITIAL_CONNECT_TIMEOUT_MS = 12_000;
const RECONNECT_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000] as const;
const MAX_HTTP_CHUNK_BYTES = 256 * 1024;

const HTTP_STRIP_REQUEST_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
]);

const WS_STRIP_REQUEST_HEADERS = new Set([
  'connection',
  'upgrade',
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-extensions',
  'sec-websocket-accept',
]);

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

function isSafeLocalPath(url: unknown): url is string {
  return (
    typeof url === 'string' &&
    url.startsWith('/') &&
    !url.startsWith('//') &&
    !/[\r\n\0\s]/u.test(url)
  );
}

function toNodeHeaders(headers: RelayHeaders, strip: ReadonlySet<string>): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (strip.has(lower)) continue;
    out[lower] = Array.isArray(v) ? [...v] : String(v);
  }
  return out;
}

function toRelayHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined) continue;
    out[k.toLowerCase()] = Array.isArray(v) ? [...v] : v;
  }
  return out;
}

export interface RelayTunnelConnectTarget {
  readonly serverUrl: string;
  readonly tunnelId?: string;
  readonly token?: string;
}

export interface RelayTunnelClientOptions {
  readonly getLocalTarget: () => { readonly host: string; readonly port: number } | undefined;
  readonly createWebSocket?: (url: string, headers?: Record<string, string>) => WebSocket;
  readonly onStateChange: () => void;
  readonly log?: (line: string) => void;
  readonly connectTimeoutMs?: number;
  readonly heartbeatIntervalMs?: number;
}

export class RelayTunnelClient {
  private status: RemoteRelayStatus = 'stopped';
  private target: RelayTunnelConnectTarget | undefined;
  private publicUrl: string | undefined;
  private assignedTunnelId: string | undefined;
  private latencyMs: number | undefined;
  private error: string | undefined;
  private ws: WebSocket | undefined;
  private readonly localWsStreams = new Map<string, WebSocket>();
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private reconnectAttempt = 0;
  private generation = 0;

  constructor(private readonly options: RelayTunnelClientOptions) {}

  get currentStatus(): RemoteRelayStatus {
    return this.status;
  }

  getPublicUrl(): string | undefined {
    return this.status === 'connected' ? this.publicUrl : undefined;
  }

  getView(meta: {
    readonly enabled: boolean;
    readonly serverUrl?: string;
    readonly tunnelId?: string;
    readonly hasToken: boolean;
  }): RemoteRelayView {
    return {
      enabled: meta.enabled,
      status: this.status,
      ...(meta.serverUrl ? { serverUrl: meta.serverUrl } : {}),
      ...(this.publicUrl ? { publicUrl: this.publicUrl } : {}),
      ...(meta.tunnelId ? { tunnelId: meta.tunnelId } : this.assignedTunnelId && this.assignedTunnelId !== 'default' ? { tunnelId: this.assignedTunnelId } : {}),
      hasToken: meta.hasToken,
      ...(this.latencyMs !== undefined ? { latencyMs: this.latencyMs } : {}),
      ...(this.error ? { error: this.error } : {}),
    };
  }

  async connect(target: RelayTunnelConnectTarget): Promise<RemoteRelayStatus> {
    await this.stop(false);
    this.target = target;
    this.reconnectAttempt = 0;
    this.error = undefined;
    this.publicUrl = undefined;
    this.assignedTunnelId = undefined;
    this.latencyMs = undefined;
    const gen = ++this.generation;
    return await this.openSocket(gen, 'connecting', true);
  }

  async stop(notify = true): Promise<void> {
    this.generation += 1;
    this.target = undefined;
    this.clearTimers();
    this.closeAllLocalStreams();
    const socket = this.ws;
    this.ws = undefined;
    if (socket) {
      this.closeTunnelSocket(socket, 1000, 'Client stopped');
    }
    this.status = 'stopped';
    this.publicUrl = undefined;
    this.assignedTunnelId = undefined;
    this.latencyMs = undefined;
    this.error = undefined;
    if (notify) {
      this.options.onStateChange();
    }
  }

  private clearTimers(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private closeAllLocalStreams(): void {
    for (const [, stream] of this.localWsStreams) {
      try {
        stream.removeAllListeners();
        stream.on('error', () => undefined);
        if (stream.readyState === WebSocket.OPEN) {
          stream.close(1001, 'Relay disconnected');
        } else if (stream.readyState === WebSocket.CONNECTING) {
          stream.terminate();
        }
      } catch {
        // ignore
      }
    }
    this.localWsStreams.clear();
  }

  private closeTunnelSocket(socket: WebSocket, code: number, reason: string): void {
    try {
      socket.removeAllListeners();
      socket.on('error', () => undefined);
      if (socket.readyState === WebSocket.OPEN) {
        socket.close(sanitizeCloseCode(code), reason);
      } else if (socket.readyState === WebSocket.CONNECTING) {
        socket.terminate();
      }
    } catch {
      // ignore
    }
  }

  private sendFrame(socket: WebSocket, frame: RelayHostFrame): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    try {
      socket.send(JSON.stringify(frame));
    } catch {
      // ignore
    }
  }

  private openSocket(
    gen: number,
    initialStatus: 'connecting' | 'reconnecting',
    awaitInitial: boolean,
  ): Promise<RemoteRelayStatus> {
    if (gen !== this.generation || !this.target) {
      return Promise.resolve('stopped');
    }
    this.clearTimers();
    this.status = initialStatus;
    if (initialStatus === 'connecting') {
      this.error = undefined;
    }
    this.options.onStateChange();

    const wsUrl = buildRelayConnectWsUrl(this.target.serverUrl, this.target.tunnelId);
    const headers: Record<string, string> = {};
    if (this.target.token) {
      headers.Authorization = `Bearer ${this.target.token}`;
    }
    if (this.target.tunnelId) {
      headers['X-Halo-Tunnel-Id'] = this.target.tunnelId;
    }

    let socket: WebSocket;
    try {
      socket = this.options.createWebSocket
        ? this.options.createWebSocket(wsUrl, headers)
        : new WebSocket(wsUrl, {
            headers,
            handshakeTimeout: this.options.connectTimeoutMs ?? INITIAL_CONNECT_TIMEOUT_MS,
          });
    } catch (err) {
      this.status = 'error';
      this.error = describeFetchError(err);
      this.options.onStateChange();
      return Promise.resolve('error');
    }

    this.ws = socket;

    return new Promise<RemoteRelayStatus>((resolveInitial) => {
      let initialSettled = !awaitInitial;
      let registered = false;
      let fatalError: string | undefined;

      const finishInitial = (next: RemoteRelayStatus) => {
        if (initialSettled) return;
        initialSettled = true;
        clearTimeout(initialTimer);
        resolveInitial(next);
      };

      const initialTimer = setTimeout(() => {
        if (initialSettled || gen !== this.generation) return;
        fatalError = 'Timed out waiting for relay registration';
        this.status = 'error';
        this.error = fatalError;
        this.closeTunnelSocket(socket, 1001, 'Registration timeout');
        this.ws = undefined;
        this.options.onStateChange();
        finishInitial('error');
      }, this.options.connectTimeoutMs ?? INITIAL_CONNECT_TIMEOUT_MS);
      initialTimer.unref?.();

      socket.on('unexpected-response', (_req, res) => {
        if (gen !== this.generation) return;
        const code = res.statusCode ?? 0;
        res.resume();
        if (code === 401 || code === 403) {
          fatalError = `Relay rejected credentials (HTTP ${code})`;
        } else if (code === 400) {
          fatalError = 'Relay rejected tunnel configuration (HTTP 400)';
        } else {
          fatalError = `Relay handshake failed (HTTP ${code || 'unknown'})`;
        }
        this.clearTimers();
        this.closeAllLocalStreams();
        if (this.ws === socket) {
          this.ws = undefined;
        }
        this.closeTunnelSocket(socket, 1000, fatalError);
        this.status = 'error';
        this.publicUrl = undefined;
        this.error = fatalError;
        this.options.log?.(`自建中转连接终止：${fatalError}`);
        this.options.onStateChange();
        finishInitial('error');
      });

      socket.on('open', () => {
        if (gen !== this.generation) {
          this.closeTunnelSocket(socket, 1000, 'Stale connection');
          return;
        }
        // 首次心跳立即测量往返延迟
        this.sendFrame(socket, { type: 'ping', ts: Date.now() });
        this.heartbeatTimer = setInterval(() => {
          if (gen !== this.generation || this.ws !== socket) return;
          this.sendFrame(socket, { type: 'ping', ts: Date.now() });
        }, this.options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS);
        this.heartbeatTimer.unref?.();
      });

      socket.on('message', (rawData) => {
        if (gen !== this.generation || this.ws !== socket) return;
        const text = rawDataToBuffer(rawData).toString('utf8');
        const frame = parseRelayFrame(text);
        if (!frame) return;
        const serverFrame = frame as RelayServerFrame;

        if (serverFrame.type === 'registered') {
          registered = true;
          this.reconnectAttempt = 0;
          this.status = 'connected';
          this.publicUrl = serverFrame.publicUrl;
          this.assignedTunnelId = serverFrame.tunnelId;
          this.error = undefined;
          this.options.log?.(`自建中转已连接：${serverFrame.publicUrl}`);
          this.options.onStateChange();
          finishInitial('connected');
          return;
        }

        if (serverFrame.type === 'ping') {
          this.sendFrame(socket, { type: 'pong', ts: serverFrame.ts });
          return;
        }

        if (serverFrame.type === 'pong') {
          const rtt = Math.max(0, Date.now() - serverFrame.ts);
          const firstSample = this.latencyMs === undefined;
          this.latencyMs = rtt;
          if (firstSample) {
            this.options.onStateChange();
          }
          return;
        }

        if (serverFrame.type === 'http.request') {
          this.handleHttpRequest(socket, serverFrame);
          return;
        }

        if (serverFrame.type === 'ws.open') {
          this.handleWsOpen(socket, serverFrame);
          return;
        }

        if (serverFrame.type === 'ws.data') {
          const localWs = this.localWsStreams.get(serverFrame.streamId);
          if (!localWs || localWs.readyState !== WebSocket.OPEN) return;
          try {
            if (serverFrame.binary) {
              localWs.send(Buffer.from(serverFrame.data, 'base64'), { binary: true });
            } else {
              localWs.send(serverFrame.data, { binary: false });
            }
          } catch {
            // ignore
          }
          return;
        }

        if (serverFrame.type === 'ws.close') {
          const localWs = this.localWsStreams.get(serverFrame.streamId);
          if (!localWs) return;
          this.localWsStreams.delete(serverFrame.streamId);
          try {
            if (localWs.readyState === WebSocket.OPEN || localWs.readyState === WebSocket.CONNECTING) {
              localWs.close(sanitizeCloseCode(serverFrame.code), serverFrame.reason ?? '');
            }
          } catch {
            // ignore
          }
        }
      });

      socket.on('error', (err) => {
        if (gen !== this.generation) return;
        if (!fatalError) {
          this.error = describeFetchError(err);
        }
      });

      socket.on('close', (code, reasonBuf) => {
        if (gen !== this.generation) return;
        this.clearTimers();
        this.closeAllLocalStreams();
        if (this.ws === socket) {
          this.ws = undefined;
        }

        const reason = reasonBuf.toString('utf8');
        if (code === 4002) {
          fatalError = reason || 'Tunnel replaced by another Halo instance using the same Tunnel ID';
        }

        if (fatalError) {
          this.status = 'error';
          this.publicUrl = undefined;
          this.error = fatalError;
          this.options.log?.(`自建中转连接终止：${fatalError}`);
          this.options.onStateChange();
          finishInitial('error');
          return;
        }

        // 首次连接就失败时直接把错误返回给调用方，同时保留重连或标红由首次判定决定
        if (!registered && awaitInitial && !initialSettled) {
          this.status = 'error';
          this.publicUrl = undefined;
          this.error = this.error || reason || `Relay connection closed (${code})`;
          this.options.onStateChange();
          finishInitial('error');
          return;
        }

        // 已连接后意外掉线 → 指数退避重连
        const delay = RECONNECT_DELAYS_MS[Math.min(this.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)] ?? 15_000;
        this.reconnectAttempt += 1;
        this.status = 'reconnecting';
        this.error = this.error || reason || undefined;
        this.options.onStateChange();
        finishInitial('reconnecting');

        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = undefined;
          void this.openSocket(gen, 'reconnecting', false);
        }, delay);
        this.reconnectTimer.unref?.();
      });
    });
  }

  private handleHttpRequest(
    tunnelSocket: WebSocket,
    frame: Extract<RelayServerFrame, { readonly type: 'http.request' }>,
  ): void {
    if (!isSafeLocalPath(frame.url)) {
      this.sendFrame(tunnelSocket, {
        type: 'http.response.end',
        id: frame.id,
        error: 'Rejected invalid local request path',
      });
      return;
    }
    const local = this.options.getLocalTarget();
    if (!local) {
      this.sendFrame(tunnelSocket, { type: 'http.response.end', id: frame.id, error: 'Local RemoteBridgeServer is not running' });
      return;
    }

    const body = frame.bodyBase64 ? Buffer.from(frame.bodyBase64, 'base64') : undefined;
    const headers = toNodeHeaders(frame.headers, HTTP_STRIP_REQUEST_HEADERS);
    if (body && body.length > 0) {
      headers['content-length'] = String(body.length);
    }

    let req: ClientRequest;
    try {
      req = httpRequest(
        {
          hostname: local.host,
          port: local.port,
          method: frame.method,
          path: frame.url,
          headers,
        },
        (res) => {
          this.sendFrame(tunnelSocket, {
            type: 'http.response.head',
            id: frame.id,
            status: res.statusCode ?? 502,
            headers: toRelayHeaders(res.headers),
          });

          res.on('data', (chunk: Buffer) => {
            if (chunk.length <= MAX_HTTP_CHUNK_BYTES) {
              this.sendFrame(tunnelSocket, {
                type: 'http.response.chunk',
                id: frame.id,
                dataBase64: chunk.toString('base64'),
              });
              return;
            }
            for (let offset = 0; offset < chunk.length; offset += MAX_HTTP_CHUNK_BYTES) {
              const slice = chunk.subarray(offset, offset + MAX_HTTP_CHUNK_BYTES);
              this.sendFrame(tunnelSocket, {
                type: 'http.response.chunk',
                id: frame.id,
                dataBase64: slice.toString('base64'),
              });
            }
          });

          res.on('end', () => {
            this.sendFrame(tunnelSocket, { type: 'http.response.end', id: frame.id });
          });

          res.on('error', (err) => {
            this.sendFrame(tunnelSocket, {
              type: 'http.response.end',
              id: frame.id,
              error: describeFetchError(err),
            });
          });
        },
      );
    } catch (err) {
      this.sendFrame(tunnelSocket, {
        type: 'http.response.end',
        id: frame.id,
        error: describeFetchError(err),
      });
      return;
    }

    req.on('error', (err) => {
      this.sendFrame(tunnelSocket, {
        type: 'http.response.end',
        id: frame.id,
        error: describeFetchError(err),
      });
    });

    if (body && body.length > 0) {
      req.write(body);
    }
    req.end();
  }

  private handleWsOpen(
    tunnelSocket: WebSocket,
    frame: Extract<RelayServerFrame, { readonly type: 'ws.open' }>,
  ): void {
    if (!isSafeLocalPath(frame.url)) {
      this.sendFrame(tunnelSocket, {
        type: 'ws.error',
        streamId: frame.streamId,
        status: 400,
        reason: 'Rejected invalid local WebSocket path',
      });
      return;
    }
    let parsedPath: URL;
    try {
      parsedPath = new URL(frame.url, 'http://localhost');
    } catch {
      this.sendFrame(tunnelSocket, {
        type: 'ws.error',
        streamId: frame.streamId,
        status: 400,
        reason: 'Rejected invalid local WebSocket path',
      });
      return;
    }
    if (parsedPath.pathname !== '/ws') {
      this.sendFrame(tunnelSocket, {
        type: 'ws.error',
        streamId: frame.streamId,
        status: 400,
        reason: 'Rejected non-/ws WebSocket path',
      });
      return;
    }
    const local = this.options.getLocalTarget();
    if (!local) {
      this.sendFrame(tunnelSocket, {
        type: 'ws.error',
        streamId: frame.streamId,
        status: 503,
        reason: 'Local RemoteBridgeServer is not running',
      });
      return;
    }

    const headers = toNodeHeaders(frame.headers, WS_STRIP_REQUEST_HEADERS);
    const localUrl = `ws://${local.host}:${local.port}${frame.url}`;
    let localWs: WebSocket;
    try {
      localWs = new WebSocket(localUrl, { headers });
    } catch (err) {
      this.sendFrame(tunnelSocket, {
        type: 'ws.error',
        streamId: frame.streamId,
        status: 502,
        reason: describeFetchError(err),
      });
      return;
    }
    let opened = false;
    let errored = false;

    localWs.on('unexpected-response', (_req, res) => {
      errored = true;
      const status = res.statusCode ?? 502;
      const reason = res.statusMessage || undefined;
      res.resume();
      try {
        localWs.terminate();
      } catch {
        // ignore
      }
      this.sendFrame(tunnelSocket, {
        type: 'ws.error',
        streamId: frame.streamId,
        status,
        ...(reason ? { reason } : {}),
      });
    });

    localWs.on('open', () => {
      opened = true;
      this.localWsStreams.set(frame.streamId, localWs);
      this.sendFrame(tunnelSocket, { type: 'ws.opened', streamId: frame.streamId });
    });

    localWs.on('message', (rawData, isBinary) => {
      const data = isBinary
        ? rawDataToBuffer(rawData).toString('base64')
        : rawDataToBuffer(rawData).toString('utf8');
      this.sendFrame(tunnelSocket, {
        type: 'ws.data',
        streamId: frame.streamId,
        data,
        ...(isBinary ? { binary: true } : {}),
      });
    });

    localWs.on('close', (code, reasonBuf) => {
      if (this.localWsStreams.get(frame.streamId) === localWs) {
        this.localWsStreams.delete(frame.streamId);
      }
      if (!opened) {
        if (!errored) {
          this.sendFrame(tunnelSocket, {
            type: 'ws.error',
            streamId: frame.streamId,
            status: 502,
            reason: reasonBuf.toString('utf8') || 'Local WebSocket closed before open',
          });
        }
        return;
      }
      const reason = reasonBuf.toString('utf8');
      this.sendFrame(tunnelSocket, {
        type: 'ws.close',
        streamId: frame.streamId,
        code: sanitizeCloseCode(code),
        ...(reason ? { reason } : {}),
      });
    });

    localWs.on('error', (err) => {
      if (!opened && !errored) {
        errored = true;
        this.sendFrame(tunnelSocket, {
          type: 'ws.error',
          streamId: frame.streamId,
          status: 502,
          reason: err.message || 'Local WebSocket error',
        });
      }
    });
  }
}
