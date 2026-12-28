/**
 * Unified process spawning facade backed by Rust `halo-daemon` with automatic
 * graceful fallback to `node:child_process` when the native binary is unavailable.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { HaloDaemonClient, type DaemonClientOptions } from './DaemonClient.ts';
import type {
  IsolationReport,
  OutputStream,
  SessionExitEvent,
  SpawnSessionParams,
} from './types.ts';

export interface IsolatedProcessHandle {
  readonly sessionId: string;
  readonly pid: number;
  readonly engine: 'rust-daemon' | 'node-fallback';
  readonly isolation: IsolationReport;
  write(data: string | Buffer, closeStdin?: boolean): Promise<void>;
  kill(force?: boolean): Promise<void>;
  onOutput(listener: (stream: OutputStream, data: Buffer) => void): void;
  onExit(listener: (event: SessionExitEvent) => void): void;
}

export interface ProcessSpawner {
  readonly engine: 'rust-daemon' | 'node-fallback';
  spawn(params: SpawnSessionParams): Promise<IsolatedProcessHandle>;
}

export class DaemonProcessSpawner implements ProcessSpawner {
  readonly engine = 'rust-daemon' as const;

  constructor(readonly client: HaloDaemonClient) {}

  async spawn(params: SpawnSessionParams): Promise<IsolatedProcessHandle> {
    const outputListeners: Array<(stream: OutputStream, data: Buffer) => void> = [];
    const exitListeners: Array<(event: SessionExitEvent) => void> = [];
    const bufferedOutput: Array<{ stream: OutputStream; data: Buffer }> = [];
    let bufferedExit: SessionExitEvent | undefined;

    const info = await this.client.spawnSession(params);
    await this.client.attachSession(params.sessionId, 0, {
      onOutput: (chunk, data) => {
        if (outputListeners.length === 0) {
          bufferedOutput.push({ stream: chunk.stream, data });
        } else {
          for (const listener of outputListeners) listener(chunk.stream, data);
        }
      },
      onExit: (ev) => {
        bufferedExit = ev;
        for (const listener of exitListeners) listener(ev);
      },
    });

    return {
      sessionId: info.sessionId,
      pid: info.pid,
      engine: 'rust-daemon',
      isolation: info.isolation,
      write: (data, closeStdin) => this.client.writeSession(info.sessionId, data, closeStdin),
      kill: async (force = false) => {
        await this.client.killSession(info.sessionId, force);
      },
      onOutput: (listener) => {
        outputListeners.push(listener);
        while (bufferedOutput.length > 0) {
          const next = bufferedOutput.shift()!;
          listener(next.stream, next.data);
        }
      },
      onExit: (listener) => {
        exitListeners.push(listener);
        if (bufferedExit) listener(bufferedExit);
      },
    };
  }
}

export class NodeProcessSpawner implements ProcessSpawner {
  readonly engine = 'node-fallback' as const;

  spawn(params: SpawnSessionParams): Promise<IsolatedProcessHandle> {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of params.isolation?.stripEnvKeys ?? []) {
      delete env[key];
    }
    if (params.env) {
      for (const [k, v] of Object.entries(params.env)) {
        env[k] = v;
      }
    }

    const child = nodeSpawn(params.command, [...(params.args ?? [])], {
      cwd: params.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...(params.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });

    const outputListeners: Array<(stream: OutputStream, data: Buffer) => void> = [];
    const exitListeners: Array<(event: SessionExitEvent) => void> = [];
    const bufferedOutput: Array<{ stream: OutputStream; data: Buffer }> = [];
    let bufferedExit: SessionExitEvent | undefined;
    let killed = false;

    const emitOutput = (stream: OutputStream, data: Buffer) => {
      if (outputListeners.length === 0) {
        bufferedOutput.push({ stream, data });
      } else {
        for (const listener of outputListeners) listener(stream, data);
      }
    };

    let exitEmitted = false;
    const notifyExit = (ev: SessionExitEvent) => {
      if (exitEmitted) return;
      exitEmitted = true;
      bufferedExit = ev;
      for (const listener of exitListeners) listener(ev);
    };

    child.stdout?.on('data', (chunk: Buffer) => emitOutput('stdout', chunk));
    child.stderr?.on('data', (chunk: Buffer) => emitOutput('stderr', chunk));
    child.once('error', () => {
      notifyExit({
        sessionId: params.sessionId,
        status: killed ? 'killed' : 'exited',
        exitCode: undefined,
        exitedAtMs: Date.now(),
      });
    });
    child.once('close', (code) => {
      notifyExit({
        sessionId: params.sessionId,
        status: killed ? 'killed' : 'exited',
        exitCode: code ?? undefined,
        exitedAtMs: Date.now(),
      });
    });

    const isolation: IsolationReport = {
      level: params.isolation?.level ?? 'off',
      mountNsApplied: false,
      landlockApplied: false,
      seatbeltApplied: false,
      jobObjectApplied: false,
      bindMountCount: 0,
      maskedPathCount: 0,
      gatewayRouteCount: 0,
    };

    return Promise.resolve({
      sessionId: params.sessionId,
      pid: child.pid ?? 0,
      engine: 'node-fallback',
      isolation,
      write: (data, closeStdin) =>
        new Promise<void>((resolveWrite, rejectWrite) => {
          if (!child.stdin) {
            rejectWrite(new Error('stdin closed'));
            return;
          }
          child.stdin.write(data, (err) => {
            if (err) {
              rejectWrite(err);
              return;
            }
            if (closeStdin) child.stdin?.end();
            resolveWrite();
          });
        }),
      kill: (force = false) => {
        killed = true;
        child.kill(force ? 'SIGKILL' : 'SIGTERM');
        return Promise.resolve();
      },
      onOutput: (listener) => {
        outputListeners.push(listener);
        while (bufferedOutput.length > 0) {
          const next = bufferedOutput.shift()!;
          listener(next.stream, next.data);
        }
      },
      onExit: (listener) => {
        exitListeners.push(listener);
        if (bufferedExit) listener(bufferedExit);
      },
    });
  }
}

/**
 * Create a Rust-daemon backed `ProcessSpawner`, transparently falling back to
 * `NodeProcessSpawner` when `halo-daemon` is unavailable on the host.
 */
export async function createProcessSpawner(
  options: DaemonClientOptions = {},
): Promise<ProcessSpawner> {
  try {
    const client = await HaloDaemonClient.connectOrStart(options);
    await client.ping();
    return new DaemonProcessSpawner(client);
  } catch {
    return new NodeProcessSpawner();
  }
}
