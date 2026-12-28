/**
 * TypeScript JSON-RPC 2.0 client for the persistent Rust `halo-daemon` supervisor.
 *
 * - Connects over a private Unix Domain Socket (mode 0600);
 * - Automatically spawns a detached `halo-daemon` if none is listening yet so
 *   sessions survive IDE Extension Host reloads;
 * - Keeps zero Node native ABI dependencies.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type {
  AttachPtyResult,
  AttachSessionResult,
  OutputChunk,
  PingResult,
  PtyExitEvent,
  PtyInfo,
  PtyOutputChunk,
  SessionExitEvent,
  SessionInfo,
  SpawnPtyParams,
  SpawnSessionParams,
} from './types.ts';

export interface DaemonClientOptions {
  readonly binaryPath?: string;
  readonly socketPath?: string;
  readonly extensionDir?: string;
  readonly startupTimeoutMs?: number;
}

export interface SessionStreamHandlers {
  readonly onOutput?: (chunk: OutputChunk, data: Buffer) => void;
  readonly onExit?: (event: SessionExitEvent) => void;
}

export interface PtyStreamHandlers {
  readonly onOutput?: (chunk: PtyOutputChunk, data: Buffer) => void;
  readonly onExit?: (event: PtyExitEvent) => void;
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

interface RpcMessage {
  readonly id?: number;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string };
  readonly method?: string;
  readonly params?: unknown;
}

export function defaultDaemonSocketPath(): string {
  const base = process.env.XDG_RUNTIME_DIR?.trim() || tmpdir();
  return join(base, 'halo', 'halo-daemon.sock');
}

/** Locate the `halo-daemon` native binary across packaged and workspace dev paths. */
export function resolveDaemonBinary(options: Pick<DaemonClientOptions, 'binaryPath' | 'extensionDir'> = {}): string | undefined {
  if (options.binaryPath !== undefined) {
    const explicit = options.binaryPath.trim();
    return explicit && existsSync(explicit) ? explicit : undefined;
  }

  const exe = process.platform === 'win32' ? 'halo-daemon.exe' : 'halo-daemon';
  const platformTag = `${process.platform}-${process.arch}`;
  const candidates: string[] = [];

  if (process.env.HALO_DAEMON_BIN?.trim()) {
    candidates.push(process.env.HALO_DAEMON_BIN.trim());
  }
  if (options.extensionDir?.trim()) {
    candidates.push(join(options.extensionDir, 'dist', 'bin', platformTag, exe));
    candidates.push(join(options.extensionDir, 'dist', 'bin', exe));
    candidates.push(join(options.extensionDir, 'bin', platformTag, exe));
    candidates.push(join(options.extensionDir, 'bin', exe));
  }
  // Packaged CJS bundle location (`dist/extension.cjs` or `dist/sidecar.cjs` -> sibling `bin/`).
  const bundleDir = typeof __dirname === 'string' && __dirname ? __dirname : undefined;
  if (bundleDir) {
    candidates.push(join(bundleDir, 'bin', platformTag, exe));
    candidates.push(join(bundleDir, 'bin', exe));
  }
  // Workspace dev fallback paths (release first, then debug).
  const cwd = process.cwd();
  candidates.push(resolve(cwd, 'target', 'release', exe));
  candidates.push(resolve(cwd, 'target', 'debug', exe));
  candidates.push(resolve(cwd, '..', '..', 'target', 'release', exe));
  candidates.push(resolve(cwd, '..', '..', 'target', 'debug', exe));

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function tryConnectUnixSocket(socketPath: string): Promise<Socket> {
  return new Promise((resolveSocket, rejectSocket) => {
    const sock = createConnection(socketPath);
    const onError = (err: Error) => {
      sock.removeAllListeners();
      sock.destroy();
      rejectSocket(err);
    };
    sock.once('error', onError);
    sock.once('connect', () => {
      sock.off('error', onError);
      resolveSocket(sock);
    });
  });
}

interface DaemonReadyInfo {
  readonly tcp?: string;
  readonly authToken?: string;
}

function tryConnectTcp(hostPort: string): Promise<Socket> {
  const idx = hostPort.lastIndexOf(':');
  const host = idx > 0 ? hostPort.slice(0, idx) : '127.0.0.1';
  const port = Number(idx > 0 ? hostPort.slice(idx + 1) : hostPort);
  return new Promise((resolveSocket, rejectSocket) => {
    const sock = createConnection({ host, port });
    const onError = (err: Error) => {
      sock.removeAllListeners();
      sock.destroy();
      rejectSocket(err);
    };
    sock.once('error', onError);
    sock.once('connect', () => {
      sock.off('error', onError);
      resolveSocket(sock);
    });
  });
}

const MAX_DAEMON_LINE_BYTES = 64 * 1024 * 1024;
const MAX_DAEMON_READY_LINE_BYTES = 64 * 1024;

function spawnDetachedDaemon(
  binaryPath: string,
  socketPath: string,
  timeoutMs: number,
): Promise<DaemonReadyInfo> {
  return new Promise((resolveReady, rejectReady) => {
    const daemonEnv: NodeJS.ProcessEnv = { ...process.env };
    delete daemonEnv.ELECTRON_RUN_AS_NODE;
    const child = spawn(binaryPath, ['serve', '--socket', socketPath], {
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: daemonEnv,
    });

    let settled = false;
    let stdoutBuf = '';
    let stderrTail = '';

    const finish = (err?: Error, info: DaemonReadyInfo = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.removeAllListeners();
      child.stderr?.removeAllListeners();
      child.removeAllListeners();
      // Detach IO and unref so the daemon survives IDE Extension Host reloads.
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      if (err) {
        rejectReady(err);
      } else {
        resolveReady(info);
      }
    };

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Ignore if child already exited.
      }
      finish(new Error(`halo-daemon startup timed out after ${timeoutMs}ms${stderrTail ? `: ${stderrTail}` : ''}`));
    }, timeoutMs);
    timer.unref?.();

    child.once('error', (err) => finish(err));
    child.once('exit', (code, signal) => {
      finish(new Error(`halo-daemon exited before ready (code=${code ?? 'null'}, signal=${signal ?? 'null'})${stderrTail ? `: ${stderrTail}` : ''}`));
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = `${stderrTail}${chunk.toString('utf8')}`.slice(-1024);
    });

    child.stdout?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      const searchFrom = stdoutBuf.length;
      stdoutBuf += text;
      let start = 0;
      let nl = stdoutBuf.indexOf('\n', searchFrom);
      while (nl >= 0) {
        const line = stdoutBuf.slice(start, nl).trim();
        start = nl + 1;
        if (line) {
          try {
            const parsed = JSON.parse(line) as { ready?: boolean; tcp?: string; authToken?: string };
            if (parsed.ready === true) {
              finish(undefined, {
                ...(typeof parsed.tcp === 'string' ? { tcp: parsed.tcp } : {}),
                ...(typeof parsed.authToken === 'string' ? { authToken: parsed.authToken } : {}),
              });
              return;
            }
          } catch {
            // Ignore non-JSON lines if any precede readiness.
          }
        }
        nl = stdoutBuf.indexOf('\n', start);
      }
      stdoutBuf = start > 0 ? stdoutBuf.slice(start) : stdoutBuf;
      if (stdoutBuf.length > MAX_DAEMON_READY_LINE_BYTES) {
        stdoutBuf = '';
      }
    });
  });
}

export class HaloDaemonClient {
  private readonly socket: Socket;
  private readonly pending = new Map<number, PendingCall>();
  private readonly subscribers = new Map<string, SessionStreamHandlers>();
  private readonly ptySubscribers = new Map<string, PtyStreamHandlers>();
  private nextId = 1;
  private bufferChunks: string[] = [];
  private bufferChars = 0;
  private skippingOverflow = false;
  private closed = false;

  get isConnected(): boolean {
    return !this.closed;
  }

  private constructor(socket: Socket) {
    this.socket = socket;
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => this.handleData(chunk));
    socket.on('close', () => this.handleClose(new Error('halo-daemon connection closed')));
    socket.on('error', (err) => this.handleClose(err));
  }

  /**
   * Connect to an already-running `halo-daemon` on `socketPath`, or spawn a detached one.
   */
  static async connectOrStart(options: DaemonClientOptions = {}): Promise<HaloDaemonClient> {
    const socketPath = options.socketPath ?? defaultDaemonSocketPath();

    try {
      const existing = await tryConnectUnixSocket(socketPath);
      return new HaloDaemonClient(existing);
    } catch {
      // No live daemon listening on this socket yet; start one below.
    }

    const binaryPath = resolveDaemonBinary(options);
    if (!binaryPath) {
      throw new Error('halo-daemon binary not found');
    }

    const readyInfo = await spawnDetachedDaemon(binaryPath, socketPath, options.startupTimeoutMs ?? 5_000);
    if (readyInfo.tcp && process.platform === 'win32') {
      const sock = await tryConnectTcp(readyInfo.tcp);
      const client = new HaloDaemonClient(sock);
      if (readyInfo.authToken) {
        try {
          await client.authenticate(readyInfo.authToken);
        } catch (error) {
          client.disconnect();
          throw error;
        }
      }
      return client;
    }
    const sock = await tryConnectUnixSocket(socketPath);
    return new HaloDaemonClient(sock);
  }

  private handleData(chunk: string): void {
    let start = 0;
    while (start < chunk.length) {
      const nl = chunk.indexOf('\n', start);
      if (nl < 0) {
        const rest = start === 0 ? chunk : chunk.slice(start);
        if (this.skippingOverflow) return;
        if (this.bufferChars + rest.length > MAX_DAEMON_LINE_BYTES) {
          this.skippingOverflow = true;
          this.bufferChunks.length = 0;
          this.bufferChars = 0;
          return;
        }
        this.bufferChunks.push(rest);
        this.bufferChars += rest.length;
        return;
      }
      const part = chunk.slice(start, nl);
      start = nl + 1;
      if (this.skippingOverflow) {
        this.skippingOverflow = false;
        continue;
      }
      if (this.bufferChars + part.length > MAX_DAEMON_LINE_BYTES) {
        this.bufferChunks.length = 0;
        this.bufferChars = 0;
        continue;
      }
      const raw =
        this.bufferChunks.length === 0
          ? part
          : (part && this.bufferChunks.push(part), this.bufferChunks.join(''));
      this.bufferChunks.length = 0;
      this.bufferChars = 0;
      const line = raw.trim();
      if (line) {
        this.handleLine(line);
      }
    }
  }

  private handleLine(line: string): void {
    let msg: RpcMessage;
    try {
      msg = JSON.parse(line) as RpcMessage;
    } catch {
      return;
    }
    if (typeof msg.id === 'number') {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      if (msg.error) {
        pending.reject(new Error(`halo-daemon RPC error (${msg.error.code}): ${msg.error.message}`));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }
    if (msg.method === 'session.output' && msg.params) {
      const chunk = msg.params as OutputChunk;
      const handler = this.subscribers.get(chunk.sessionId);
      if (handler?.onOutput) {
        handler.onOutput(chunk, Buffer.from(chunk.dataBase64, 'base64'));
      }
    } else if (msg.method === 'session.exit' && msg.params) {
      const event = msg.params as SessionExitEvent;
      const handler = this.subscribers.get(event.sessionId);
      this.subscribers.delete(event.sessionId);
      handler?.onExit?.(event);
    } else if (msg.method === 'pty.output' && msg.params) {
      const chunk = msg.params as PtyOutputChunk;
      const handler = this.ptySubscribers.get(chunk.ptyId);
      if (handler?.onOutput) {
        handler.onOutput(chunk, Buffer.from(chunk.dataBase64, 'base64'));
      }
    } else if (msg.method === 'pty.exit' && msg.params) {
      const event = msg.params as PtyExitEvent;
      const handler = this.ptySubscribers.get(event.ptyId);
      this.ptySubscribers.delete(event.ptyId);
      handler?.onExit?.(event);
    }
  }

  private handleClose(err: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) {
      pending.reject(err);
    }
    this.pending.clear();
  }

  private call<T>(method: string, params: unknown = {}): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error('halo-daemon client is disconnected'));
    }
    const id = this.nextId++;
    const payload = `${JSON.stringify({ id, method, params })}\n`;
    return new Promise<T>((resolveCall, rejectCall) => {
      this.pending.set(id, {
        resolve: (value) => resolveCall(value as T),
        reject: rejectCall,
      });
      this.socket.write(payload, (err) => {
        if (!err) return;
        const entry = this.pending.get(id);
        if (entry) {
          this.pending.delete(id);
          entry.reject(err);
        }
      });
    });
  }

  async authenticate(token: string): Promise<void> {
    await this.call('daemon.auth', { token });
  }

  ping(): Promise<PingResult> {
    return this.call<PingResult>('daemon.ping');
  }

  async setProxy(httpProxy?: string): Promise<void> {
    await this.call('daemon.setProxy', { httpProxy: httpProxy?.trim() || undefined });
  }

  async putVaultSecret(secretId: string, value: string): Promise<void> {
    await this.call('vault.put', { secretId, value });
  }

  async deleteVaultSecret(secretId: string): Promise<boolean> {
    const res = await this.call<{ deleted: boolean }>('vault.delete', { secretId });
    return res.deleted;
  }

  async listVaultSecrets(): Promise<string[]> {
    const res = await this.call<{ secretIds: string[] }>('vault.list');
    return res.secretIds;
  }

  spawnSession(params: SpawnSessionParams): Promise<SessionInfo> {
    return this.call<SessionInfo>('session.spawn', params);
  }

  async attachSession(
    sessionId: string,
    afterSeq = 0,
    handlers?: SessionStreamHandlers,
  ): Promise<AttachSessionResult> {
    if (handlers) {
      this.subscribers.set(sessionId, handlers);
    }
    const res = await this.call<AttachSessionResult>('session.attach', { sessionId, afterSeq });
    if (handlers?.onOutput) {
      for (const chunk of res.replayed) {
        handlers.onOutput(chunk, Buffer.from(chunk.dataBase64, 'base64'));
      }
    }
    if (res.session.status !== 'running') {
      this.subscribers.delete(sessionId);
      handlers?.onExit?.({
        sessionId: res.session.sessionId,
        status: res.session.status,
        exitCode: res.session.exitCode,
        exitedAtMs: res.session.exitedAtMs ?? Date.now(),
      });
    }
    return res;
  }

  async detachSession(sessionId: string): Promise<boolean> {
    this.subscribers.delete(sessionId);
    const res = await this.call<{ detached: boolean }>('session.detach', { sessionId });
    return res.detached;
  }

  async writeSession(sessionId: string, data: string | Buffer, closeStdin = false): Promise<void> {
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    await this.call('session.write', {
      sessionId,
      dataBase64: buf.toString('base64'),
      closeStdin,
    });
  }

  killSession(sessionId: string, force = false): Promise<SessionInfo> {
    return this.call<SessionInfo>('session.kill', { sessionId, force });
  }

  async listSessions(): Promise<SessionInfo[]> {
    const res = await this.call<{ sessions: SessionInfo[] }>('session.list');
    return res.sessions;
  }

  spawnPty(params: SpawnPtyParams): Promise<PtyInfo> {
    return this.call<PtyInfo>('pty.spawn', params);
  }

  async attachPty(
    ptyId: string,
    afterSeq = 0,
    handlers?: PtyStreamHandlers,
  ): Promise<AttachPtyResult> {
    if (handlers) {
      this.ptySubscribers.set(ptyId, handlers);
    }
    const res = await this.call<AttachPtyResult>('pty.attach', { ptyId, afterSeq });
    if (handlers?.onOutput) {
      for (const chunk of res.replayed) {
        handlers.onOutput(chunk, Buffer.from(chunk.dataBase64, 'base64'));
      }
    }
    if (res.pty.status !== 'running') {
      this.ptySubscribers.delete(ptyId);
      handlers?.onExit?.({
        ptyId: res.pty.ptyId,
        status: res.pty.status,
        exitCode: res.pty.exitCode,
        exitedAtMs: res.pty.exitedAtMs ?? Date.now(),
      });
    }
    return res;
  }

  async detachPty(ptyId: string): Promise<boolean> {
    this.ptySubscribers.delete(ptyId);
    const res = await this.call<{ detached: boolean }>('pty.detach', { ptyId });
    return res.detached;
  }

  async writePty(ptyId: string, data: string | Buffer): Promise<void> {
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    await this.call('pty.write', { ptyId, dataBase64: buf.toString('base64') });
  }

  async resizePty(ptyId: string, cols: number, rows: number): Promise<void> {
    await this.call('pty.resize', { ptyId, cols, rows });
  }

  killPty(ptyId: string): Promise<PtyInfo> {
    return this.call<PtyInfo>('pty.kill', { ptyId });
  }

  async listPtys(): Promise<PtyInfo[]> {
    const res = await this.call<{ ptys: PtyInfo[] }>('pty.list');
    return res.ptys;
  }

  async shutdown(): Promise<void> {
    await this.call('daemon.shutdown');
    this.disconnect();
  }

  /** Close this IDE client connection without killing the daemon or its running sessions. */
  disconnect(): void {
    this.handleClose(new Error('halo-daemon client disconnected'));
    this.subscribers.clear();
    this.ptySubscribers.clear();
    this.socket.destroy();
  }
}
