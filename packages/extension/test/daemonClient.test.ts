import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildAccountIsolationSpec } from '../src/accounts/AccountIsolation.ts';
import { processEnvWithProxy } from '../src/backend/host.ts';
import { HaloDaemonClient, resolveDaemonBinary } from '../src/daemon/DaemonClient.ts';
import { createProcessSpawner, DaemonProcessSpawner } from '../src/daemon/ProcessSpawner.ts';
import {
  isDaemonManagedChild,
  registerActiveDaemonClient,
  spawnManagedChild,
} from '../src/daemon/RuntimeBridge.ts';
import type { SpawnSessionParams } from '../src/daemon/types.ts';
import { spawnPtyProcess } from '../src/terminal/ptyTransport.ts';

const tempDirs: string[] = [];
const daemonsToShutdown: HaloDaemonClient[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  registerActiveDaemonClient(undefined);
  while (daemonsToShutdown.length > 0) {
    const client = daemonsToShutdown.pop()!;
    try {
      await client.shutdown();
    } catch {
      client.disconnect();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('HaloDaemonClient & ProcessSpawner (Rust isolation bridge)', () => {
  const daemonBinary = resolveDaemonBinary();

  it('falls back cleanly to NodeProcessSpawner when binary is unavailable', async () => {
    const dir = makeTempDir('halo-fallback-');
    const spawner = await createProcessSpawner({
      binaryPath: join(dir, 'non-existent-halo-daemon'),
      socketPath: join(dir, 'missing.sock'),
    });
    expect(spawner.engine).toBe('node-fallback');

    const handle = await spawner.spawn({
      sessionId: 'node-s1',
      command: process.execPath,
      args: ['-e', 'process.stdout.write("FROM_NODE_FALLBACK")'],
      cwd: dir,
    });

    const out = await new Promise<string>((resolve) => {
      let buf = '';
      handle.onOutput((_stream, data) => {
        buf += data.toString('utf8');
      });
      handle.onExit(() => resolve(buf));
    });
    expect(out).toBe('FROM_NODE_FALLBACK');
    expect(handle.isolation.mountNsApplied).toBe(false);
  });

  it.skipIf(!daemonBinary || process.platform === 'win32')(
    'isolates concurrent accounts via mount namespace & vault gateway and survives client reconnect',
    async () => {
      const dir = makeTempDir('halo-rust-bridge-');
      const socketPath = join(dir, 'daemon.sock');

      const client1 = await HaloDaemonClient.connectOrStart({
        binaryPath: daemonBinary,
        socketPath,
      });
      daemonsToShutdown.push(client1);

      const ping = await client1.ping();
      expect(ping.protocolVersion).toBe(1);
      expect(ping.gatewayOrigin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);

      // 1. Concurrent L2 credential isolation at the exact same hardcoded path.
      if (ping.capabilities.userMountNs) {
        const sharedCredPath = join(dir, 'shared-antigravity-token');
        const acctA = join(dir, 'acct-a.token');
        const acctB = join(dir, 'acct-b.token');
        writeFileSync(sharedCredPath, 'HOST_TOKEN');
        writeFileSync(acctA, 'ACCOUNT_A_TOKEN');
        writeFileSync(acctB, 'ACCOUNT_B_TOKEN');

        const spawner = new DaemonProcessSpawner(client1);
        const runReader = async (sessionId: string, source: string) => {
          const handle = await spawner.spawn({
            sessionId,
            command: process.execPath,
            args: ['-e', `process.stdout.write(require('fs').readFileSync(${JSON.stringify(sharedCredPath)}, 'utf8'))`],
            cwd: dir,
            isolation: {
              level: 'workspace',
              accountId: sessionId,
              bindMounts: [{ source, target: sharedCredPath, readOnly: true }],
            },
          });
          expect(handle.isolation.mountNsApplied).toBe(true);
          return new Promise<string>((resolve) => {
            let text = '';
            handle.onOutput((_s, chunk) => {
              text += chunk.toString('utf8');
            });
            handle.onExit(() => resolve(text));
          });
        };

        const [valA, valB] = await Promise.all([
          runReader('acct-a', acctA),
          runReader('acct-b', acctB),
        ]);
        expect(valA).toBe('ACCOUNT_A_TOKEN');
        expect(valB).toBe('ACCOUNT_B_TOKEN');
        expect(readFileSync(sharedCredPath, 'utf8')).toBe('HOST_TOKEN');
      }

      // 2. Zero-plaintext vault + loopback credential gateway from TS.
      let receivedHeader = '';
      const mockUpstream = createServer((req, res) => {
        receivedHeader = String(req.headers['x-api-key'] ?? '');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
      await new Promise<void>((resolve) => mockUpstream.listen(0, '127.0.0.1', () => resolve()));
      const upstreamPort = (mockUpstream.address() as AddressInfo).port;

      const realKey = 'sk-real-secret-stored-in-rust-vault-only';
      await client1.putVaultSecret('acct:claude:work', realKey);

      const gwHandle = await new DaemonProcessSpawner(client1).spawn({
        sessionId: 'sess-ts-gw',
        command: process.execPath,
        args: [
          '-e',
          `
          if (Object.values(process.env).some(v => v && v.includes('stored-in-rust-vault'))) process.exit(9);
          fetch(process.env.ANTHROPIC_BASE_URL + '/v1/messages', {
            headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY }
          }).then(r => r.text()).then(t => process.stdout.write(t));
          `,
        ],
        cwd: dir,
        isolation: {
          level: 'workspace',
          gatewayBindings: [
            {
              secretId: 'acct:claude:work',
              upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}`,
              authHeader: 'x-api-key',
              urlEnvKey: 'ANTHROPIC_BASE_URL',
              tokenEnvKey: 'ANTHROPIC_API_KEY',
            },
          ],
        },
      });

      const gwOut = await new Promise<string>((resolve) => {
        let text = '';
        gwHandle.onOutput((_s, chunk) => {
          text += chunk.toString('utf8');
        });
        gwHandle.onExit((ev) => {
          expect(ev.exitCode).toBe(0);
          resolve(text);
        });
      });
      mockUpstream.close();
      expect(gwOut).toBe('{"ok":true}');
      expect(receivedHeader).toBe(realKey);

      // 3. Disconnect client1 (simulating IDE reload) while a session stays alive, then reconnect client2.
      await client1.spawnSession({
        sessionId: 'sess-persist-1',
        command: process.execPath,
        args: [
          '-e',
          `
          process.stdout.write('BEFORE_RELOAD\\n');
          process.stdin.once('data', (d) => {
            process.stdout.write('AFTER:' + d.toString('utf8').trim() + '\\n');
            process.exit(0);
          });
          `,
        ],
        cwd: dir,
      });

      await new Promise<void>((resolve) => {
        void client1.attachSession('sess-persist-1', 0, {
          onOutput: (_chunk, data) => {
            if (data.toString('utf8').includes('BEFORE_RELOAD')) resolve();
          },
        });
      });

      // Drop client1 without shutting down daemon.
      daemonsToShutdown.pop();
      client1.disconnect();

      // Client2 reconnects to the SAME daemon socket and recovers the running session.
      const client2 = await HaloDaemonClient.connectOrStart({
        binaryPath: daemonBinary,
        socketPath,
      });
      daemonsToShutdown.push(client2);

      const sessions = await client2.listSessions();
      const persisted = sessions.find((s) => s.sessionId === 'sess-persist-1');
      expect(persisted?.status).toBe('running');

      let recovered = '';
      const exited = new Promise<void>((resolve) => {
        void client2.attachSession('sess-persist-1', 0, {
          onOutput: (_chunk, data) => {
            recovered += data.toString('utf8');
          },
          onExit: () => resolve(),
        });
      });
      await client2.writeSession('sess-persist-1', 'PING_FROM_CLIENT2\n', true);
      await exited;

      expect(recovered).toContain('BEFORE_RELOAD');
      expect(recovered).toContain('AFTER:PING_FROM_CLIENT2');
    },
  );

  it('builds declarative account isolation spec with sibling denyReadPaths and Antigravity bind-mount on Linux', () => {
    const spec = buildAccountIsolationSpec({
      backendId: 'antigravity',
      accountId: 'acct-work',
      siblingAccountIds: ['system:antigravity', 'acct-work', 'acct-personal'],
      storageRoot: '/data/halo',
      workspaceDir: '/repo/demo',
      baseEnv: { HOME: '/home/tester' },
      platform: 'linux',
    });

    // Antigravity / Codex 自带嵌套 OS 沙箱，默认跳过外层 Landlock/Seatbelt（level='off'），
    // 避免阻断内层终端沙箱导致隐藏 Auto 模式；但仍完整保留 mount-ns 的 bindMounts 与 denyReadPaths。
    expect(spec.level).toBe('off');
    expect(spec.workspaceDir).toBe('/repo/demo');
    expect(spec.writablePaths).toEqual(['/data/halo/accounts/antigravity/acct-work', '/home/tester/.gemini']);
    expect(spec.denyReadPaths).toEqual([
      '/data/halo/accounts/antigravity/acct-personal',
      '/home/tester/.gemini/jetski-standalone-oauth-token',
    ]);
    expect(spec.bindMounts).toEqual([
      {
        source: '/data/halo/accounts/antigravity/acct-work/.gemini/antigravity-cli/antigravity-oauth-token',
        target: '/home/tester/.gemini/antigravity-cli/antigravity-oauth-token',
        readOnly: false,
      },
    ]);

    const codexSpec = buildAccountIsolationSpec({
      backendId: 'codex',
      accountId: 'system:codex',
      storageRoot: '/data/halo',
      workspaceDir: '/repo/demo',
      baseEnv: { HOME: '/home/tester' },
      platform: 'linux',
    });
    expect(codexSpec.level).toBe('off');

    const claudeSpec = buildAccountIsolationSpec({
      backendId: 'claude',
      accountId: 'system:claude',
      storageRoot: '/data/halo',
      workspaceDir: '/repo/demo',
      baseEnv: { HOME: '/home/tester' },
      platform: 'linux',
    });
    expect(claudeSpec.level).toBe('workspace');

    const explicitStrict = buildAccountIsolationSpec({
      backendId: 'antigravity',
      accountId: 'acct-work',
      storageRoot: '/data/halo',
      workspaceDir: '/repo/demo',
      baseEnv: { HOME: '/home/tester' },
      level: 'strict',
      platform: 'linux',
    });
    expect(explicitStrict.level).toBe('strict');
  });

  it.skipIf(!daemonBinary || process.platform === 'win32')(
    'routes spawnManagedChild and spawnPtyProcess through Rust halo-daemon when registered',
    async () => {
      const dir = makeTempDir('halo-managed-bridge-');
      const socketPath = join(dir, 'daemon.sock');

      const client = await HaloDaemonClient.connectOrStart({
        binaryPath: daemonBinary,
        socketPath,
      });
      daemonsToShutdown.push(client);
      registerActiveDaemonClient(client);

      // 1. spawnManagedChild produces a ChildProcess-compatible adapter backed by Rust halo-daemon.
      const child = spawnManagedChild(process.execPath, ['-e', 'process.stdout.write("VIA_RUST_CHILD")'], {
        cwd: dir,
        env: { ...process.env },
      });
      expect(isDaemonManagedChild(child)).toBe(true);

      const childOut = await new Promise<string>((resolve) => {
        let out = '';
        child.stdout?.on('data', (chunk: Buffer) => {
          out += chunk.toString('utf8');
        });
        child.once('exit', () => resolve(out));
      });
      expect(childOut).toBe('VIA_RUST_CHILD');

      // 2. spawnPtyProcess automatically selects the `halo-daemon` native PTY provider.
      const pty = spawnPtyProcess({
        cwd: dir,
        cols: 88,
        rows: 26,
        env: { ...process.env, SHELL: '/bin/sh' },
        forceProvider: 'halo-daemon',
      });
      expect(pty.provider).toBe('halo-daemon');
      expect(pty.usesPty).toBe(true);

      const ptyOut = await new Promise<string>((resolve) => {
        let out = '';
        pty.onData((chunk) => {
          out += chunk;
          if (out.includes('RUST_PTY_OK')) {
            pty.kill();
          }
        });
        pty.onExit(() => resolve(out));
        pty.write('echo RUST_PTY_OK; exit 0\n');
      });
      expect(ptyOut).toContain('RUST_PTY_OK');
    },
  );

  it('forwards windowsVerbatimArguments to halo-daemon session.spawn', async () => {
    const captured: SpawnSessionParams[] = [];
    const fakeClient = {
      isConnected: true,
      spawnSession: vi.fn(async (params: SpawnSessionParams) => {
        captured.push(params);
        return {
          sessionId: params.sessionId,
          pid: 4321,
          status: 'running' as const,
          startedAtMs: Date.now(),
          isolation: {
            level: 'off' as const,
            mountNsApplied: false,
            landlockApplied: false,
            seatbeltApplied: false,
            jobObjectApplied: true,
            bindMountCount: 0,
            maskedPathCount: 0,
            gatewayRouteCount: 0,
          },
          lastSeq: 0,
        };
      }),
      attachSession: vi.fn(async () => ({
        session: {
          sessionId: 'test',
          pid: 4321,
          status: 'exited' as const,
          exitCode: 0,
          startedAtMs: Date.now(),
          exitedAtMs: Date.now(),
          isolation: {
            level: 'off' as const,
            mountNsApplied: false,
            landlockApplied: false,
            seatbeltApplied: false,
            jobObjectApplied: true,
            bindMountCount: 0,
            maskedPathCount: 0,
            gatewayRouteCount: 0,
          },
          lastSeq: 0,
        },
        replayed: [],
      })),
      killSession: vi.fn(async () => undefined),
    } as unknown as HaloDaemonClient;

    const child = spawnManagedChild('C:\\Windows\\system32\\cmd.exe', ['/d', '/s', '/c', '"zcode.cmd ^"app-server^""'], {
      cwd: 'C:\\repo',
      env: { PATH: 'C:\\npm' },
      windowsVerbatimArguments: true,
      daemonClient: fakeClient,
    });

    await new Promise<void>((resolve) => child.once('spawn', () => resolve()));
    expect(captured).toHaveLength(1);
    expect(captured[0]?.windowsVerbatimArguments).toBe(true);
    expect(captured[0]?.args).toEqual(['/d', '/s', '/c', '"zcode.cmd ^"app-server^""']);
  });

  it('strips inherited ELECTRON_RUN_AS_NODE in processEnvWithProxy unless explicitly passed', () => {
    const prev = process.env.ELECTRON_RUN_AS_NODE;
    process.env.ELECTRON_RUN_AS_NODE = '1';
    try {
      expect(processEnvWithProxy().ELECTRON_RUN_AS_NODE).toBeUndefined();
      expect(processEnvWithProxy({ ELECTRON_RUN_AS_NODE: '1' }).ELECTRON_RUN_AS_NODE).toBe('1');
    } finally {
      if (prev === undefined) delete process.env.ELECTRON_RUN_AS_NODE;
      else process.env.ELECTRON_RUN_AS_NODE = prev;
    }
  });

  it('rejects in-flight pending RPC promises cleanly when HaloDaemonClient.disconnect() is called', async () => {
    const dir = makeTempDir('halo-disconnect-');
    const socketPath = join(dir, 'hanging.sock');
    const server = createNetServer((socket) => {
      // Keep the socket open without replying to RPC requests.
      socket.resume();
    });
    await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
    try {
      const client = await HaloDaemonClient.connectOrStart({
        binaryPath: join(dir, 'unused-bin'),
        socketPath,
      });
      const pending = client.ping();
      client.disconnect();
      await expect(pending).rejects.toThrow(/disconnected/iu);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('kills daemon session when attachSession fails and drains pendingWrites before emitting spawn', async () => {
    const events: string[] = [];
    const killSession = vi.fn(async () => undefined);
    const fakeFailAttach = {
      isConnected: true,
      spawnSession: vi.fn(async (params: SpawnSessionParams) => ({
        sessionId: params.sessionId,
        pid: 1001,
        status: 'running' as const,
        startedAtMs: Date.now(),
        isolation: {
          level: 'off' as const,
          mountNsApplied: false,
          landlockApplied: false,
          seatbeltApplied: false,
          jobObjectApplied: false,
          bindMountCount: 0,
          maskedPathCount: 0,
          gatewayRouteCount: 0,
        },
        lastSeq: 0,
      })),
      attachSession: vi.fn(async () => {
        throw new Error('attach boom');
      }),
      killSession,
    } as unknown as HaloDaemonClient;

    const failedChild = spawnManagedChild('node', ['-v'], {
      cwd: process.cwd(),
      env: {},
      daemonClient: fakeFailAttach,
    });
    const err = await new Promise<Error>((resolve) => failedChild.once('error', resolve));
    expect(err.message).toContain('attach boom');
    expect(killSession).toHaveBeenCalledTimes(1);

    const fakeOrder = {
      isConnected: true,
      spawnSession: vi.fn(async (params: SpawnSessionParams) => ({
        sessionId: params.sessionId,
        pid: 1002,
        status: 'running' as const,
        startedAtMs: Date.now(),
        isolation: {
          level: 'off' as const,
          mountNsApplied: false,
          landlockApplied: false,
          seatbeltApplied: false,
          jobObjectApplied: false,
          bindMountCount: 0,
          maskedPathCount: 0,
          gatewayRouteCount: 0,
        },
        lastSeq: 0,
      })),
      attachSession: vi.fn(async () => ({
        session: {
          sessionId: 's',
          pid: 1002,
          status: 'running' as const,
          startedAtMs: Date.now(),
          isolation: {
            level: 'off' as const,
            mountNsApplied: false,
            landlockApplied: false,
            seatbeltApplied: false,
            jobObjectApplied: false,
            bindMountCount: 0,
            maskedPathCount: 0,
            gatewayRouteCount: 0,
          },
          lastSeq: 0,
        },
        replayed: [],
      })),
      writeSession: vi.fn(async (_id: string, buf: Buffer) => {
        await Promise.resolve();
        events.push(`write:${buf.toString('utf8')}`);
      }),
      killSession: vi.fn(async () => undefined),
    } as unknown as HaloDaemonClient;

    const orderedChild = spawnManagedChild('node', ['-v'], {
      cwd: process.cwd(),
      env: {},
      daemonClient: fakeOrder,
    });
    orderedChild.stdin?.write('first');
    await new Promise<void>((resolve) => {
      orderedChild.once('spawn', () => {
        events.push('spawn');
        resolve();
      });
    });
    expect(events).toEqual(['write:first', 'spawn']);
  });
});
