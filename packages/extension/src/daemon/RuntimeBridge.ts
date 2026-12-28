/**
 * Runtime integration bridge between Halo's TypeScript Extension Host / Sidecar
 * and the persistent Rust `halo-daemon` supervisor.
 *
 * - Provides `DaemonChildAdapter`: a drop-in `ChildProcess`-compatible wrapper
 *   backed by `halo-daemon` so all 7 Halo runtimes (`dsh`, `claude`, `codex`,
 *   `codebuddy`, `acp`, `pi`, `zcode`) gain OS-level isolation, process-tree
 *   cleanup, and zero-plaintext credential proxying without rewriting controllers.
 * - Falls back transparently to `node:child_process.spawn` when `halo-daemon`
 *   is disabled (`HALO_DISABLE_RUST_DAEMON=1`) or unavailable.
 */
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { registerDaemonPtyClient } from '../terminal/ptyTransport.ts';
import { HaloDaemonClient, resolveDaemonBinary, type DaemonClientOptions } from './DaemonClient.ts';
import type {
  IsolationReport,
  PingResult,
  PtyInfo,
  SessionInfo,
  SessionIsolationSpec,
} from './types.ts';

const DAEMON_CHILD_KILL_SYMBOL = Symbol('haloDaemonChildKill');

interface DaemonManagedChild extends ChildProcess {
  readonly [DAEMON_CHILD_KILL_SYMBOL]: (force: boolean) => Promise<void>;
  readonly haloSessionId: string;
  readonly haloIsolation?: IsolationReport;
}

let activeDaemonClient: HaloDaemonClient | undefined;

export function registerActiveDaemonClient(client: HaloDaemonClient | undefined): void {
  activeDaemonClient = client;
  registerDaemonPtyClient(client);
}

export function getActiveDaemonClient(): HaloDaemonClient | undefined {
  return activeDaemonClient?.isConnected ? activeDaemonClient : undefined;
}

export function isDaemonManagedChild(child: ChildProcess): child is DaemonManagedChild {
  return typeof (child as Partial<DaemonManagedChild>)[DAEMON_CHILD_KILL_SYMBOL] === 'function';
}

export async function killDaemonManagedChild(child: ChildProcess, force: boolean): Promise<boolean> {
  if (!isDaemonManagedChild(child)) return false;
  await child[DAEMON_CHILD_KILL_SYMBOL](force);
  return true;
}

export interface ManagedSpawnOptions {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdio?: SpawnOptions['stdio'];
  readonly detached?: boolean;
  readonly windowsHide?: boolean;
  readonly windowsVerbatimArguments?: boolean;
  /** Optional session id for Rust supervisor tracking. */
  readonly sessionId?: string;
  /** Optional declarative Rust isolation spec (mount-ns, Landlock, vault gateway). */
  readonly isolation?: SessionIsolationSpec;
  /** Explicitly override daemon client (primarily for tests). */
  readonly daemonClient?: HaloDaemonClient;
}

function toStringEnvRecord(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

/**
 * `ChildProcess`-compatible adapter backed by a Rust `halo-daemon` supervised session.
 */
export class DaemonChildAdapter extends EventEmitter {
  readonly haloSessionId: string;
  readonly stdin: Writable;
  readonly stdout: PassThrough;
  readonly stderr: PassThrough;
  pid: number | undefined = undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  haloIsolation: IsolationReport | undefined = undefined;

  private readonly client: HaloDaemonClient;
  private ready = false;
  private exited = false;
  private readonly pendingWrites: Array<{ chunk: Buffer; close: boolean }> = [];

  constructor(
    client: HaloDaemonClient,
    command: string,
    args: readonly string[],
    options: ManagedSpawnOptions,
  ) {
    super();
    this.client = client;
    this.haloSessionId = options.sessionId ?? `sess-${randomUUID()}`;
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();

    this.stdin = new Writable({
      write: (chunk: Buffer | string, _enc, cb) => {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
        if (!this.ready) {
          this.pendingWrites.push({ chunk: buf, close: false });
          cb();
          return;
        }
        this.client
          .writeSession(this.haloSessionId, buf, false)
          .then(() => cb())
          .catch((err: unknown) => cb(err instanceof Error ? err : new Error(String(err))));
      },
      final: (cb) => {
        if (!this.ready) {
          this.pendingWrites.push({ chunk: Buffer.alloc(0), close: true });
          cb();
          return;
        }
        this.client
          .writeSession(this.haloSessionId, Buffer.alloc(0), true)
          .then(() => cb())
          .catch(() => cb());
      },
    });

    const isolation: SessionIsolationSpec = options.isolation ?? {
      level: 'off',
      workspaceDir: options.cwd,
    };

    void this.bootstrap(
      command,
      args,
      options.cwd,
      toStringEnvRecord(options.env),
      isolation,
      Boolean(options.windowsVerbatimArguments),
    );
  }

  private async bootstrap(
    command: string,
    args: readonly string[],
    cwd: string,
    env: Record<string, string>,
    isolation: SessionIsolationSpec,
    windowsVerbatimArguments: boolean,
  ): Promise<void> {
    let spawnedInDaemon = false;
    try {
      const info = await this.client.spawnSession({
        sessionId: this.haloSessionId,
        command,
        args: [...args],
        cwd,
        env,
        isolation,
        ...(windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
      spawnedInDaemon = true;
      this.pid = info.pid;
      this.haloIsolation = info.isolation;

      await this.client.attachSession(this.haloSessionId, 0, {
        onOutput: (chunk, data) => {
          if (chunk.stream === 'stdout') {
            this.stdout.write(data);
          } else {
            this.stderr.write(data);
          }
        },
        onExit: (ev) => {
          if (this.exited) return;
          this.exited = true;
          this.exitCode = ev.exitCode ?? (ev.status === 'killed' ? null : 0);
          this.signalCode = ev.status === 'killed' ? 'SIGKILL' : null;
          this.stdout.end();
          this.stderr.end();
          this.emit('exit', this.exitCode, this.signalCode);
          this.emit('close', this.exitCode, this.signalCode);
        },
      });

      while (!this.killed && this.pendingWrites.length > 0) {
        const next = this.pendingWrites.shift()!;
        await this.client.writeSession(this.haloSessionId, next.chunk, next.close).catch(() => undefined);
      }

      this.ready = true;
      this.emit('spawn');

      if (this.killed && !this.exited) {
        await this.client.killSession(this.haloSessionId, true).catch(() => undefined);
      }
    } catch (error) {
      if (spawnedInDaemon && !this.exited) {
        await this.client.killSession(this.haloSessionId, true).catch(() => undefined);
      }
      const err = error instanceof Error ? error : new Error(String(error));
      this.stdout.end();
      this.stderr.end();
      this.emit('error', err);
    }
  }

  readonly [DAEMON_CHILD_KILL_SYMBOL] = async (force: boolean): Promise<void> => {
    this.killed = true;
    if (this.exited) return;
    if (!this.ready) return;
    await this.client.killSession(this.haloSessionId, force).catch(() => undefined);
  };

  kill(signal?: NodeJS.Signals | number): boolean {
    const force = signal === 'SIGKILL' || signal === 9;
    this.killed = true;
    if (this.ready && !this.exited) {
      void this.client.killSession(this.haloSessionId, force).catch(() => undefined);
    }
    return true;
  }

  unref(): this {
    return this;
  }

  ref(): this {
    return this;
  }
}

/**
 * Spawn a managed child process through Rust `halo-daemon` when connected,
 * transparently falling back to `node:child_process.spawn` otherwise.
 */
export function spawnManagedChild(
  command: string,
  args: readonly string[],
  options: ManagedSpawnOptions,
): ChildProcess {
  const client = options.daemonClient ?? getActiveDaemonClient();
  if (client?.isConnected && process.env.HALO_DISABLE_RUST_DAEMON !== '1') {
    return new DaemonChildAdapter(client, command, args, options) as unknown as ChildProcess;
  }

  const env: NodeJS.ProcessEnv = { ...options.env };
  for (const key of options.isolation?.stripEnvKeys ?? []) {
    delete env[key];
  }

  return nodeSpawn(command, [...args], {
    cwd: options.cwd,
    env,
    stdio: options.stdio ?? ['pipe', 'pipe', 'pipe'],
    detached: options.detached,
    windowsHide: options.windowsHide ?? true,
    ...(options.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
}

export interface RuntimeBridgeOptions extends DaemonClientOptions {
  readonly getHttpProxy?: () => string | undefined;
  readonly log?: (line: string) => void;
}

/**
 * Host-level coordinator that keeps the IDE connected to the persistent Rust
 * `halo-daemon`, synchronizes proxy/vault configuration, and detaches cleanly
 * on Extension Host reload without killing running sessions or PTYs.
 */
export class HaloDaemonRuntimeBridge {
  private client: HaloDaemonClient | undefined;
  private pingInfo: PingResult | undefined;
  private startPromise: Promise<PingResult | undefined> | undefined;
  private disposed = false;

  constructor(private readonly options: RuntimeBridgeOptions = {}) {}

  get isConnected(): boolean {
    return Boolean(this.client?.isConnected);
  }

  get capabilities(): PingResult['capabilities'] | undefined {
    return this.pingInfo?.capabilities;
  }

  get gatewayOrigin(): string | undefined {
    return this.pingInfo?.gatewayOrigin;
  }

  /** Lazily connect to or start `halo-daemon`. Safe to call repeatedly; never throws. */
  async ensureStarted(): Promise<PingResult | undefined> {
    if (this.disposed || process.env.HALO_DISABLE_RUST_DAEMON === '1' || process.env.VITEST === 'true') {
      return undefined;
    }
    if (this.client?.isConnected && this.pingInfo) {
      return this.pingInfo;
    }
    if (this.startPromise) {
      return this.startPromise;
    }
    this.startPromise = this.doStart().finally(() => {
      this.startPromise = undefined;
    });
    return this.startPromise;
  }

  private async doStart(): Promise<PingResult | undefined> {
    const bin = resolveDaemonBinary(this.options);
    if (!bin) {
      this.options.log?.('halo-daemon: native binary not found, using Node fallback');
      return undefined;
    }
    try {
      const client = await HaloDaemonClient.connectOrStart({
        ...this.options,
        binaryPath: bin,
      });
      if (this.disposed) {
        client.disconnect();
        return undefined;
      }
      const ping = await client.ping();
      if (this.disposed) {
        client.disconnect();
        return undefined;
      }
      const proxy = this.options.getHttpProxy?.();
      if (proxy?.trim()) {
        await client.setProxy(proxy.trim()).catch(() => undefined);
      }
      if (this.disposed) {
        client.disconnect();
        return undefined;
      }
      this.client = client;
      this.pingInfo = ping;
      registerActiveDaemonClient(client);
      this.options.log?.(
        `halo-daemon: connected (pid=${ping.pid}, mountNs=${ping.capabilities.userMountNs}, landlock=${ping.capabilities.landlock}, gateway=${ping.gatewayOrigin})`,
      );
      return ping;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.options.log?.(`halo-daemon: unavailable (${msg}), using Node fallback`);
      return undefined;
    }
  }

  async syncHttpProxy(httpProxy?: string): Promise<void> {
    if (!this.client?.isConnected) return;
    await this.client.setProxy(httpProxy).catch(() => undefined);
  }

  async syncVaultSecret(secretId: string, value: string): Promise<boolean> {
    if (!this.client?.isConnected) return false;
    try {
      await this.client.putVaultSecret(secretId, value);
      return true;
    } catch {
      return false;
    }
  }

  async deleteVaultSecret(secretId: string): Promise<void> {
    if (!this.client?.isConnected) return;
    await this.client.deleteVaultSecret(secretId).catch(() => undefined);
  }

  async listSessions(): Promise<SessionInfo[]> {
    if (!this.client?.isConnected) return [];
    return this.client.listSessions().catch(() => []);
  }

  async listPtys(): Promise<PtyInfo[]> {
    if (!this.client?.isConnected) return [];
    return this.client.listPtys().catch(() => []);
  }

  /**
   * Disconnect from `halo-daemon` on IDE reload WITHOUT shutting down the daemon,
   * so active agent sessions and PTY terminals survive Extension Host reloads.
   */
  dispose(): void {
    this.disposed = true;
    if (this.client && getActiveDaemonClient() === this.client) {
      registerActiveDaemonClient(undefined);
    }
    this.client?.disconnect();
    this.client = undefined;
    this.pingInfo = undefined;
  }
}
