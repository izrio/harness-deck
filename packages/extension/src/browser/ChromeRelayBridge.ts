/**
 * 宿主侧轻量 Chrome 扩展接管桥接（ChromeRelayBridge）：
 * - 仅绑定本地回环 `127.0.0.1` WebSocket 服务（默认随机端口），拒绝一切非回环监听；
 * - 使用 256-bit 随机高熵令牌 + 定长 SHA-256 摘要 `timingSafeEqual` 恒定时间校验；
 * - 严格校验 `Origin`（仅允许 `chrome-extension://` 或无 Origin 的本地原生客户端，拒绝网页 Origin）、
 *   `Host`（防 DNS Rebinding）与单帧体积上限（`maxPayload`）；
 * - 按 `scopeId` 追踪隔离的 Chrome Tab Group 列表与命令请求-响应（带超时与断连清理）；
 * - 将当前端口与令牌以 `0600` 权限原子写入本地安全配置文件，供扩展/本地工具读取。
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, rename, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';

export type ChromeRelayAction =
  | 'open'
  | 'snapshot'
  | 'click'
  | 'type'
  | 'screenshot'
  | 'listTabs'
  | 'closeGroup';

export interface ChromeRelayGroupInfo {
  readonly scopeId: string;
  readonly groupId?: number;
  readonly title?: string;
  readonly color?: string;
  readonly tabCount?: number;
  readonly lastActiveAt?: number;
}

export interface ChromeRelayConfigFile {
  readonly version: 1;
  readonly host: '127.0.0.1';
  readonly port: number;
  readonly token: string;
  readonly wsUrl: string;
  readonly updatedAt: number;
}

export interface ChromeRelayStatus {
  readonly running: boolean;
  readonly connected: boolean;
  readonly host: '127.0.0.1';
  readonly port?: number;
  readonly wsUrl?: string;
  readonly token: string;
  readonly configPath: string;
  readonly groupCount: number;
  readonly groups: readonly ChromeRelayGroupInfo[];
  readonly pendingCount: number;
  readonly extensionId?: string;
  readonly extensionVersion?: string;
  readonly connectedAt?: number;
}

export interface ChromeRelayBridgeOptions {
  /** 监听端口；默认 0（由操作系统分配空闲端口）。 */
  readonly port?: number;
  /** 安全配置文件路径（0600 权限）；默认 `~/.halo/chrome-relay.json`。 */
  readonly configPath?: string;
  /** 初始认证令牌；默认随机生成 32 字节（64 位 hex）。 */
  readonly token?: string;
  /** 单条 WebSocket 消息最大字节数；默认 16 MiB（足够承载全页 PNG base64 截图）。 */
  readonly maxPayloadBytes?: number;
  /** `sendCommand` 默认超时时间（毫秒）；默认 30_000。 */
  readonly defaultTimeoutMs?: number;
  /** 可选扩展 ID 白名单（小写 32 位 Chrome Extension ID）；为空时允许任意合法 `chrome-extension://` Origin。 */
  readonly allowedExtensionIds?: readonly string[];
  /** 是否允许无 `Origin` 请求头的本地原生客户端（如 Node 测试/CLI）；默认 true。 */
  readonly allowMissingOrigin?: boolean;
  /** 可选日志输出回调。 */
  readonly log?: (line: string) => void;
}

interface PendingCommand {
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly scopeId: string;
  readonly action: ChromeRelayAction;
  readonly socket: WebSocket;
}

interface ExtensionFrame {
  readonly type?: string;
  readonly id?: string;
  readonly ok?: boolean;
  readonly result?: unknown;
  readonly error?: string;
  readonly extensionId?: string;
  readonly extensionVersion?: string;
  readonly groups?: readonly ChromeRelayGroupInfo[];
  readonly event?: string;
  readonly scopeId?: string;
  readonly data?: unknown;
}

const LOOPBACK_HOST = '127.0.0.1';
const DEFAULT_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const CHROME_EXTENSION_ORIGIN_RE = /^chrome-extension:\/\/([a-z0-9]{16,64})$/iu;
const VALID_CLOSE_TOKEN_REGENERATED = 4001;
const VALID_CLOSE_REPLACED = 4000;
const VALID_CLOSE_SHUTDOWN = 1001;

function generateRelayToken(): string {
  return randomBytes(32).toString('hex');
}

function safeTokenEqual(expected: string, actual: string | undefined): boolean {
  if (!expected || !actual) return false;
  const expectedDigest = createHash('sha256').update(expected, 'utf8').digest();
  const actualDigest = createHash('sha256').update(actual, 'utf8').digest();
  return timingSafeEqual(expectedDigest, actualDigest);
}

function rawDataToString(data: RawData): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

function normalizeHeader(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0].trim() || undefined;
  return undefined;
}

function extractTokenFromUpgrade(req: IncomingMessage): string | undefined {
  const auth = normalizeHeader(req.headers.authorization);
  if (auth && /^bearer\s+/iu.test(auth)) {
    return auth.slice(7).trim() || undefined;
  }
  const custom = normalizeHeader(req.headers['x-halo-relay-token']);
  if (custom) return custom;
  try {
    const parsed = new URL(req.url || '/', `http://${LOOPBACK_HOST}`);
    const queryToken = parsed.searchParams.get('token')?.trim();
    if (queryToken) return queryToken;
  } catch {
    return undefined;
  }
  return undefined;
}

function isAllowedHost(hostHeader: string | undefined, boundPort: number | undefined): boolean {
  if (!hostHeader) return true;
  const lower = hostHeader.trim().toLowerCase();
  if (!lower) return true;
  if (lower === LOOPBACK_HOST || lower === 'localhost') return true;
  if (boundPort !== undefined) {
    return lower === `${LOOPBACK_HOST}:${boundPort}` || lower === `localhost:${boundPort}`;
  }
  return /^(?:127\.0\.0\.1|localhost):\d{1,5}$/u.test(lower);
}

function rejectUpgrade(socket: Duplex, statusCode: number, reason: string): void {
  try {
    const body = `${reason}\n`;
    socket.write(
      `HTTP/1.1 ${statusCode} ${reason}\r\n` +
        'Content-Type: text/plain; charset=utf-8\r\n' +
        `Content-Length: ${Buffer.byteLength(body)}\r\n` +
        'Connection: close\r\n' +
        '\r\n' +
        body,
    );
  } catch {
    // ignore socket write error on teardown
  }
  socket.destroy();
}

function isValidGroupInfo(item: unknown): item is ChromeRelayGroupInfo {
  if (!item || typeof item !== 'object') return false;
  const record = item as Record<string, unknown>;
  return typeof record.scopeId === 'string' && record.scopeId.trim().length > 0;
}

export class ChromeRelayBridge {
  readonly host = LOOPBACK_HOST;
  readonly configPath: string;
  private readonly requestedPort: number;
  private readonly maxPayloadBytes: number;
  private readonly defaultTimeoutMs: number;
  private readonly allowedExtensionIds: ReadonlySet<string> | undefined;
  private readonly allowMissingOrigin: boolean;
  private readonly log?: (line: string) => void;

  private _token: string;
  private _port: number | undefined;
  private _wsUrl: string | undefined;
  private server: Server | undefined;
  private wss: WebSocketServer | undefined;
  private starting: Promise<ChromeRelayStatus> | undefined;
  private activeSocket: WebSocket | undefined;
  private extensionId: string | undefined;
  private extensionVersion: string | undefined;
  private connectedAt: number | undefined;
  private readonly groups = new Map<string, ChromeRelayGroupInfo>();
  private readonly pending = new Map<string, PendingCommand>();
  private readonly statusListeners = new Set<(status: ChromeRelayStatus) => void>();
  private disposed = false;

  constructor(options: ChromeRelayBridgeOptions = {}) {
    this.requestedPort = options.port ?? 0;
    this.configPath = options.configPath ?? join(homedir(), '.halo', 'chrome-relay.json');
    this._token = options.token?.trim() || generateRelayToken();
    this.maxPayloadBytes = options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.allowMissingOrigin = options.allowMissingOrigin ?? true;
    this.allowedExtensionIds =
      options.allowedExtensionIds && options.allowedExtensionIds.length > 0
        ? new Set(options.allowedExtensionIds.map((id) => id.trim().toLowerCase()).filter(Boolean))
        : undefined;
    this.log = options.log;
  }

  get token(): string {
    return this._token;
  }

  get port(): number | undefined {
    return this._port;
  }

  get wsUrl(): string | undefined {
    return this._wsUrl;
  }

  getStatus(): ChromeRelayStatus {
    const groups = [...this.groups.values()].sort((a, b) => a.scopeId.localeCompare(b.scopeId));
    return {
      running: Boolean(this.server && this._port !== undefined),
      connected: this.activeSocket?.readyState === WebSocket.OPEN,
      host: this.host,
      ...(this._port !== undefined ? { port: this._port } : {}),
      ...(this._wsUrl ? { wsUrl: this._wsUrl } : {}),
      token: this._token,
      configPath: this.configPath,
      groupCount: groups.length,
      groups,
      pendingCount: this.pending.size,
      ...(this.extensionId ? { extensionId: this.extensionId } : {}),
      ...(this.extensionVersion ? { extensionVersion: this.extensionVersion } : {}),
      ...(this.connectedAt !== undefined ? { connectedAt: this.connectedAt } : {}),
    };
  }

  onStatusChange(listener: (status: ChromeRelayStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  async start(): Promise<ChromeRelayStatus> {
    if (this.disposed) {
      throw new Error('ChromeRelayBridge has been disposed');
    }
    if (this.server && this._port !== undefined) {
      return this.getStatus();
    }
    if (this.starting) return this.starting;

    this.starting = (async () => {
      const server = createServer((_req, res) => {
        const body = JSON.stringify({ error: 'WebSocket upgrade required' });
        res.writeHead(426, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': String(Buffer.byteLength(body)),
          'Cache-Control': 'no-store',
        });
        res.end(body);
      });

      const wss = new WebSocketServer({
        noServer: true,
        maxPayload: this.maxPayloadBytes,
      });

      server.on('upgrade', (req, socket, head) => {
        this.handleUpgrade(req, socket, head, wss);
      });

      wss.on('connection', (ws, req) => {
        this.handleConnection(ws, req);
      });

      await new Promise<void>((resolve, reject) => {
        server.once('error', (err) => {
          reject(err);
        });
        server.listen(this.requestedPort, LOOPBACK_HOST, () => {
          resolve();
        });
      });

      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        wss.close();
        server.close();
        throw new Error('Failed to bind ChromeRelayBridge loopback socket');
      }

      this.server = server;
      this.wss = wss;
      this._port = addr.port;
      this._wsUrl = `ws://${LOOPBACK_HOST}:${addr.port}/relay`;
      await this.writeConfigFile();
      this.log?.(`ChromeRelayBridge listening at ${this._wsUrl}`);
      this.emitStatus();
      return this.getStatus();
    })();

    try {
      return await this.starting;
    } finally {
      this.starting = undefined;
    }
  }

  async stop(): Promise<void> {
    if (this.starting) {
      try {
        await this.starting;
      } catch {
        // ignore startup failure during teardown
      }
    }

    const active = this.activeSocket;
    this.activeSocket = undefined;
    this.extensionId = undefined;
    this.extensionVersion = undefined;
    this.connectedAt = undefined;
    this.groups.clear();
    this.rejectAllPending(new Error('Chrome relay bridge stopped'));

    if (active && (active.readyState === WebSocket.OPEN || active.readyState === WebSocket.CONNECTING)) {
      try {
        active.close(VALID_CLOSE_SHUTDOWN, 'Bridge stopped');
      } catch {
        // ignore
      }
    }

    const wss = this.wss;
    const server = this.server;
    this.wss = undefined;
    this.server = undefined;
    this._port = undefined;
    this._wsUrl = undefined;

    if (wss) {
      for (const client of wss.clients) {
        try {
          client.terminate();
        } catch {
          // ignore
        }
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }

    if (server) {
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    this.emitStatus();
  }

  async regenerateToken(): Promise<string> {
    this._token = generateRelayToken();
    const oldSocket = this.activeSocket;
    this.activeSocket = undefined;
    this.extensionId = undefined;
    this.extensionVersion = undefined;
    this.connectedAt = undefined;
    this.groups.clear();
    this.rejectAllPending(new Error('Chrome relay token regenerated'));

    if (oldSocket && (oldSocket.readyState === WebSocket.OPEN || oldSocket.readyState === WebSocket.CONNECTING)) {
      try {
        oldSocket.close(VALID_CLOSE_TOKEN_REGENERATED, 'Token regenerated');
      } catch {
        // ignore
      }
    }

    if (this._port !== undefined) {
      await this.writeConfigFile();
    }
    this.emitStatus();
    return this._token;
  }

  async sendCommand<T = unknown>(
    scopeId: string,
    action: ChromeRelayAction,
    params: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<T> {
    const cleanScope = scopeId.trim();
    if (!cleanScope) {
      throw new Error('Chrome relay command requires a non-empty scopeId');
    }
    const socket = this.activeSocket;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      throw new Error('Chrome relay extension is not connected');
    }

    const effectiveTimeout =
      timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? Math.round(timeoutMs)
        : this.defaultTimeoutMs;
    const id = randomUUID();

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        this.emitStatus();
        reject(new Error(`Chrome relay command "${action}" timed out after ${effectiveTimeout}ms`));
      }, effectiveTimeout);
      timer.unref?.();

      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
        scopeId: cleanScope,
        action,
        socket,
      });

      const payload = JSON.stringify({
        type: 'request',
        id,
        scopeId: cleanScope,
        action,
        params,
      });

      socket.send(payload, (err) => {
        if (!err) return;
        const entry = this.pending.get(id);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.pending.delete(id);
        this.emitStatus();
        entry.reject(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.statusListeners.clear();
    void this.stop();
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, wss: WebSocketServer): void {
    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', `http://${LOOPBACK_HOST}`).pathname;
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }

    if (pathname !== '/' && pathname !== '/relay' && pathname !== '/ws') {
      rejectUpgrade(socket, 404, 'Not Found');
      return;
    }

    if (!isAllowedHost(normalizeHeader(req.headers.host), this._port)) {
      rejectUpgrade(socket, 403, 'Forbidden Host');
      return;
    }

    const origin = normalizeHeader(req.headers.origin);
    if (!this.isAllowedOrigin(origin)) {
      this.log?.(`ChromeRelayBridge rejected disallowed origin: ${origin ?? '<empty>'}`);
      rejectUpgrade(socket, 403, 'Forbidden Origin');
      return;
    }

    const providedToken = extractTokenFromUpgrade(req);
    if (!safeTokenEqual(this._token, providedToken)) {
      this.log?.('ChromeRelayBridge rejected unauthorized connection attempt');
      rejectUpgrade(socket, 401, 'Unauthorized');
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  }

  private isAllowedOrigin(origin: string | undefined): boolean {
    if (!origin) {
      return this.allowMissingOrigin;
    }
    const match = CHROME_EXTENSION_ORIGIN_RE.exec(origin);
    if (!match) return false;
    if (this.allowedExtensionIds) {
      const extId = match[1];
      return extId ? this.allowedExtensionIds.has(extId.toLowerCase()) : false;
    }
    return true;
  }

  private handleConnection(ws: WebSocket, req: IncomingMessage): void {
    const previous = this.activeSocket;
    if (previous && previous !== ws) {
      this.rejectPendingForSocket(previous, new Error('Chrome relay connection replaced'));
      try {
        previous.close(VALID_CLOSE_REPLACED, 'Replaced by newer connection');
      } catch {
        // ignore
      }
    }

    const origin = normalizeHeader(req.headers.origin);
    const originMatch = origin ? CHROME_EXTENSION_ORIGIN_RE.exec(origin) : null;

    this.activeSocket = ws;
    this.extensionId = originMatch ? originMatch[1] : undefined;
    this.extensionVersion = undefined;
    this.connectedAt = Date.now();
    this.groups.clear();
    this.emitStatus();

    ws.on('message', (data) => {
      this.handleMessage(ws, data);
    });

    ws.on('close', () => {
      this.rejectPendingForSocket(ws, new Error('Chrome relay extension disconnected'));
      if (this.activeSocket === ws) {
        this.activeSocket = undefined;
        this.extensionId = undefined;
        this.extensionVersion = undefined;
        this.connectedAt = undefined;
        this.groups.clear();
        this.emitStatus();
      }
    });

    ws.on('error', (err) => {
      this.log?.(`ChromeRelayBridge socket error: ${err.message}`);
    });
  }

  private handleMessage(ws: WebSocket, data: RawData): void {
    if (ws !== this.activeSocket) return;
    let frame: ExtensionFrame;
    try {
      const parsed: unknown = JSON.parse(rawDataToString(data));
      if (!parsed || typeof parsed !== 'object') return;
      frame = parsed as ExtensionFrame;
    } catch {
      this.log?.('ChromeRelayBridge ignored malformed JSON message');
      return;
    }

    switch (frame.type) {
      case 'ping': {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
        }
        return;
      }
      case 'hello': {
        if (typeof frame.extensionId === 'string' && frame.extensionId.trim()) {
          this.extensionId = frame.extensionId.trim();
        }
        if (typeof frame.extensionVersion === 'string' && frame.extensionVersion.trim()) {
          this.extensionVersion = frame.extensionVersion.trim();
        }
        if (Array.isArray(frame.groups)) {
          this.replaceGroups(frame.groups);
        }
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'welcome', version: 1 }));
        }
        this.emitStatus();
        return;
      }
      case 'groups': {
        if (Array.isArray(frame.groups)) {
          this.replaceGroups(frame.groups);
          this.emitStatus();
        }
        return;
      }
      case 'response': {
        if (typeof frame.id !== 'string' || !frame.id) return;
        const entry = this.pending.get(frame.id);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.pending.delete(frame.id);
        if (frame.ok) {
          this.updateGroupFromResult(entry.scopeId, entry.action, frame.result);
          this.emitStatus();
          entry.resolve(frame.result);
        } else {
          this.emitStatus();
          entry.reject(new Error(frame.error || `Chrome relay command "${entry.action}" failed`));
        }
        return;
      }
      default:
        return;
    }
  }

  private replaceGroups(items: readonly unknown[]): void {
    this.groups.clear();
    for (const item of items) {
      if (!isValidGroupInfo(item)) continue;
      const scopeId = item.scopeId.trim();
      this.groups.set(scopeId, {
        scopeId,
        ...(typeof item.groupId === 'number' ? { groupId: item.groupId } : {}),
        ...(typeof item.title === 'string' ? { title: item.title } : {}),
        ...(typeof item.color === 'string' ? { color: item.color } : {}),
        ...(typeof item.tabCount === 'number' ? { tabCount: item.tabCount } : {}),
        ...(typeof item.lastActiveAt === 'number' ? { lastActiveAt: item.lastActiveAt } : {}),
      });
    }
  }

  private updateGroupFromResult(scopeId: string, action: ChromeRelayAction, result: unknown): void {
    if (action === 'closeGroup') {
      this.groups.delete(scopeId);
      return;
    }
    if (!result || typeof result !== 'object') return;
    const record = result as Record<string, unknown>;
    if (action === 'listTabs' && Array.isArray(record.groups)) {
      this.replaceGroups(record.groups);
      return;
    }
    if (typeof record.groupId === 'number') {
      const existing = this.groups.get(scopeId);
      this.groups.set(scopeId, {
        scopeId,
        groupId: record.groupId,
        ...(typeof record.groupTitle === 'string'
          ? { title: record.groupTitle }
          : existing?.title
            ? { title: existing.title }
            : {}),
        ...(typeof record.color === 'string'
          ? { color: record.color }
          : existing?.color
            ? { color: existing.color }
            : {}),
        ...(Array.isArray(record.tabs)
          ? { tabCount: record.tabs.length }
          : typeof record.tabCount === 'number'
            ? { tabCount: record.tabCount }
            : existing?.tabCount !== undefined
              ? { tabCount: existing.tabCount }
              : {}),
        lastActiveAt: Date.now(),
      });
    }
  }

  private rejectPendingForSocket(socket: WebSocket, error: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      if (entry.socket !== socket) continue;
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(error);
    }
  }

  private rejectAllPending(error: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(error);
    }
  }

  private async writeConfigFile(): Promise<void> {
    if (this._port === undefined || !this._wsUrl) return;
    const dir = dirname(this.configPath);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const config: ChromeRelayConfigFile = {
      version: 1,
      host: this.host,
      port: this._port,
      token: this._token,
      wsUrl: this._wsUrl,
      updatedAt: Date.now(),
    };
    const tmpPath = `${this.configPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    await writeFile(tmpPath, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      await chmod(tmpPath, 0o600);
    } catch {
      // ignore chmod errors on filesystems without POSIX permissions
    }
    await rename(tmpPath, this.configPath);
    try {
      await chmod(this.configPath, 0o600);
    } catch {
      // ignore chmod errors on filesystems without POSIX permissions
    }
  }

  private emitStatus(): void {
    if (this.statusListeners.size === 0) return;
    const snapshot = this.getStatus();
    for (const listener of this.statusListeners) {
      try {
        listener(snapshot);
      } catch {
        // ignore listener errors
      }
    }
  }
}
