/**
 * 桌面端本地 CDP WebSocket 桥接服务（零外部依赖，仅监听 127.0.0.1 随机端口 + 随机路径令牌）：
 * - 把 Electron `WebContentsView.webContents.debugger` 桥接为标准 Chrome DevTools Protocol WebSocket；
 * - 只暴露当前内置浏览器视图本身，不暴露 Electron 主窗口，确保安全隔离；
 * - 让 sidecar 里的 `EmbeddedBrowserManager` 与 `halo-browser` MCP 工具零改动直连原生 WebContentsView。
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { Duplex } from 'node:stream';

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_PAYLOAD_BYTES = 32 * 1024 * 1024;

/** 定长 SHA-256 摘要 + timingSafeEqual，避免按字节短路泄露路径令牌前缀。 */
function safeEqualToken(actual: string, expected: string): boolean {
  const actualHash = createHash('sha256').update(actual, 'utf8').digest();
  const expectedHash = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(actualHash, expectedHash);
}

export interface CdpDebuggerLike {
  attach(protocolVersion?: string): void;
  detach(): void;
  isAttached(): boolean;
  sendCommand(method: string, commandParams?: Record<string, unknown>): Promise<unknown>;
  on(event: 'message', listener: (event: unknown, method: string, params: Record<string, unknown>) => void): unknown;
  removeListener(event: string, listener: (...args: unknown[]) => void): unknown;
}

export function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65_536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

interface WsClientSession {
  readonly socket: Duplex;
  buffer: Buffer;
  pendingChunks: Buffer[];
  pendingBytes: number;
  minBytesNeeded: number;
  fragments: Buffer[];
  fragmentBytes: number;
  fragmentOpcode: number;
  closed: boolean;
}

export class CdpBridgeServer {
  private server?: Server;
  private readonly token = randomBytes(24).toString('hex');
  private readonly clients = new Set<WsClientSession>();
  private wsUrlValue?: string;
  private closed = false;
  private readonly onDebuggerMessage: (event: unknown, method: string, params: Record<string, unknown>) => void;

  constructor(private readonly dbg: CdpDebuggerLike) {
    this.onDebuggerMessage = (_event, method, params) => {
      if (this.clients.size === 0) return;
      const payload = Buffer.from(JSON.stringify({ method, params: params ?? {} }), 'utf8');
      const frame = encodeWsFrame(0x1, payload);
      for (const client of this.clients) {
        if (!client.closed && !client.socket.destroyed) {
          try {
            client.socket.write(frame);
          } catch {
            // ignore broken pipe; close event will clean up
          }
        }
      }
    };
  }

  get wsUrl(): string | undefined {
    return this.wsUrlValue;
  }

  async start(): Promise<string> {
    if (this.wsUrlValue) return this.wsUrlValue;
    if (!this.dbg.isAttached()) {
      this.dbg.attach('1.3');
    }
    this.dbg.on('message', this.onDebuggerMessage);

    const server = createServer((_req, res) => {
      res.writeHead(426, { 'Content-Type': 'text/plain', Connection: 'close' });
      res.end('WebSocket Upgrade Required');
    });
    server.on('upgrade', (req, socket, head) => {
      this.handleUpgrade(req, socket, head);
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });

    const address = server.address();
    if (!address || typeof address === 'string') {
      server.close();
      throw new Error('Failed to bind local CDP bridge port');
    }
    this.server = server;
    this.wsUrlValue = `ws://127.0.0.1:${address.port}/cdp/${this.token}`;
    return this.wsUrlValue;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.wsUrlValue = undefined;
    try {
      this.dbg.removeListener('message', this.onDebuggerMessage as (...args: unknown[]) => void);
    } catch {
      // ignore
    }
    for (const client of [...this.clients]) {
      this.closeClient(client);
    }
    this.clients.clear();
    const server = this.server;
    this.server = undefined;
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
    try {
      if (this.dbg.isAttached()) {
        this.dbg.detach();
      }
    } catch {
      // ignore
    }
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const expectedPath = `/cdp/${this.token}`;
    const rawUrl = typeof req.url === 'string' ? req.url : '';
    const rawKey = req.headers['sec-websocket-key'];
    const key = typeof rawKey === 'string' ? rawKey.trim() : '';
    const rawOrigin = req.headers.origin;
    const origin = Array.isArray(rawOrigin) ? rawOrigin.join(',') : (rawOrigin ?? '');
    if (this.closed || !safeEqualToken(rawUrl, expectedPath) || !key || origin.trim().length > 0) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const accept = createHash('sha1').update(`${key}${WS_MAGIC_GUID}`).digest('base64');
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '',
        '',
      ].join('\r\n'),
    );

    const session: WsClientSession = {
      socket,
      buffer: head.length > 0 ? Buffer.from(head) : Buffer.alloc(0),
      pendingChunks: [],
      pendingBytes: 0,
      minBytesNeeded: 2,
      fragments: [],
      fragmentBytes: 0,
      fragmentOpcode: 0,
      closed: false,
    };
    this.clients.add(session);

    const cleanup = () => {
      session.closed = true;
      this.clients.delete(session);
    };
    socket.on('close', cleanup);
    socket.on('error', cleanup);
    socket.on('data', (chunk: Buffer) => {
      if (session.closed || chunk.length === 0) return;
      session.pendingChunks.push(chunk);
      session.pendingBytes += chunk.length;
      if (session.buffer.length + session.pendingBytes >= session.minBytesNeeded) {
        this.drainFrames(session);
      }
    });

    if (session.buffer.length > 0) {
      this.drainFrames(session);
    }
  }

  private drainFrames(session: WsClientSession): void {
    while (!session.closed) {
      const totalBytes = session.buffer.length + session.pendingBytes;
      if (totalBytes < session.minBytesNeeded) return;
      if (session.pendingChunks.length > 0) {
        session.buffer =
          session.buffer.length === 0 && session.pendingChunks.length === 1
            ? session.pendingChunks[0]!
            : Buffer.concat(
                session.buffer.length > 0 ? [session.buffer, ...session.pendingChunks] : session.pendingChunks,
                totalBytes,
              );
        session.pendingChunks = [];
        session.pendingBytes = 0;
      }

      const buf = session.buffer;
      if (buf.length < 2) {
        session.minBytesNeeded = 2;
        return;
      }
      const b0 = buf[0]!;
      const b1 = buf[1]!;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buf.length < offset + 2) {
          session.minBytesNeeded = offset + 2;
          return;
        }
        payloadLen = buf.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (buf.length < offset + 8) {
          session.minBytesNeeded = offset + 8;
          return;
        }
        const bigLen = buf.readBigUInt64BE(offset);
        if (bigLen > BigInt(MAX_FRAME_PAYLOAD_BYTES)) {
          this.closeClient(session);
          return;
        }
        payloadLen = Number(bigLen);
        offset += 8;
      }

      if (payloadLen > MAX_FRAME_PAYLOAD_BYTES) {
        this.closeClient(session);
        return;
      }

      const maskLen = masked ? 4 : 0;
      if (buf.length < offset + maskLen + payloadLen) {
        session.minBytesNeeded = offset + maskLen + payloadLen;
        return;
      }

      const mask = masked ? buf.subarray(offset, offset + 4) : undefined;
      offset += maskLen;
      const payload = Buffer.from(buf.subarray(offset, offset + payloadLen));
      const remaining = buf.subarray(offset + payloadLen);
      session.buffer = remaining.length === 0 ? Buffer.alloc(0) : Buffer.from(remaining);
      session.minBytesNeeded = 2;

      if (mask) {
        for (let i = 0; i < payload.length; i += 1) {
          payload[i] = payload[i]! ^ mask[i & 3]!;
        }
      }

      if (opcode === 0x8) {
        // Close frame
        this.closeClient(session);
        return;
      }
      if (opcode === 0x9) {
        // Ping -> Pong
        this.safeWrite(session, encodeWsFrame(0xa, payload));
        continue;
      }
      if (opcode === 0xa) {
        // Pong
        continue;
      }

      if (opcode !== 0x0) {
        session.fragmentOpcode = opcode;
        session.fragments = [payload];
        session.fragmentBytes = payload.length;
      } else {
        session.fragmentBytes += payload.length;
        if (session.fragmentBytes > MAX_FRAME_PAYLOAD_BYTES) {
          this.closeClient(session);
          return;
        }
        session.fragments.push(payload);
      }

      if (fin) {
        const messageBuf =
          session.fragments.length === 1 ? session.fragments[0]! : Buffer.concat(session.fragments);
        const msgOpcode = session.fragmentOpcode;
        session.fragments = [];
        session.fragmentBytes = 0;
        session.fragmentOpcode = 0;
        if (msgOpcode === 0x1) {
          void this.handleTextMessage(session, messageBuf.toString('utf8'));
        }
      }
    }
  }

  private async handleTextMessage(session: WsClientSession, raw: string): Promise<void> {
    let parsed: { id?: number; method?: string; params?: Record<string, unknown> };
    try {
      parsed = JSON.parse(raw) as { id?: number; method?: string; params?: Record<string, unknown> };
    } catch {
      return;
    }
    if (typeof parsed.id !== 'number' || typeof parsed.method !== 'string') return;
    const { id, method, params } = parsed;

    try {
      const result = await this.dbg.sendCommand(method, params);
      this.safeWrite(
        session,
        encodeWsFrame(0x1, Buffer.from(JSON.stringify({ id, result: result ?? {} }), 'utf8')),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.safeWrite(
        session,
        encodeWsFrame(0x1, Buffer.from(JSON.stringify({ id, error: { code: -32000, message } }), 'utf8')),
      );
    }
  }

  private safeWrite(session: WsClientSession, frame: Buffer): void {
    if (session.closed || session.socket.destroyed) return;
    try {
      session.socket.write(frame);
    } catch {
      this.closeClient(session);
    }
  }

  private closeClient(session: WsClientSession): void {
    if (session.closed) return;
    session.closed = true;
    this.clients.delete(session);
    if (!session.socket.destroyed) {
      try {
        session.socket.write(encodeWsFrame(0x8, Buffer.alloc(0)));
      } catch {
        // ignore
      }
      session.socket.destroy();
    }
  }
}
