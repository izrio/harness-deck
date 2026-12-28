import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KeepAwakeManager } from '../src/runtime/KeepAwakeManager.ts';
import { createIdeRpcClient, JsonRpcPeer } from '../src/sidecar/protocol.ts';

class FakeChild extends EventEmitter {
  readonly signals: (NodeJS.Signals | undefined)[] = [];
  exitSyncOnKill = false;

  kill(signal?: NodeJS.Signals): boolean {
    this.signals.push(signal);
    if (this.exitSyncOnKill) this.emit('exit', null, signal ?? 'SIGTERM');
    return true;
  }
}

interface SpawnCall {
  command: string;
  args: readonly string[];
  options: SpawnOptions;
  child: FakeChild;
}

function createSpawnHarness() {
  const calls: SpawnCall[] = [];
  const spawnFn = (command: string, args: readonly string[], options: SpawnOptions): ChildProcess => {
    const child = new FakeChild();
    calls.push({ command, args, options, child });
    return child as unknown as ChildProcess;
  };
  return { calls, spawnFn };
}

const managers: KeepAwakeManager[] = [];

function track(manager: KeepAwakeManager): KeepAwakeManager {
  managers.push(manager);
  return manager;
}

afterEach(() => {
  for (const manager of managers.splice(0)) manager.dispose();
  vi.useRealTimers();
});

describe('KeepAwakeManager', () => {
  it('tracks multiple owners with idempotent acquire/release and single underlying lock', () => {
    const { calls, spawnFn } = createSpawnHarness();
    const manager = track(new KeepAwakeManager({ platform: 'darwin', pid: 4242, spawn: spawnFn }));

    expect(manager.isHolding()).toBe(false);
    expect(manager.getActiveCount()).toBe(0);

    manager.acquire('session-a');
    manager.acquire('session-a');
    manager.acquire('session-b');
    expect(manager.getActiveCount()).toBe(2);
    expect(manager.isHolding()).toBe(true);
    expect(calls).toHaveLength(1);

    manager.release('session-a');
    expect(manager.getActiveCount()).toBe(1);
    expect(manager.isHolding()).toBe(true);
    expect(calls[0]!.child.signals).toHaveLength(0);

    manager.release('session-a');
    manager.release('unknown');
    expect(manager.getActiveCount()).toBe(1);

    manager.release('session-b');
    expect(manager.getActiveCount()).toBe(0);
    expect(manager.isHolding()).toBe(false);
    expect(calls[0]!.child.signals).toEqual(['SIGTERM']);
  });

  it('syncActiveOwners applies set diffs and ignores empty ids without restarting a live lock', () => {
    const { calls, spawnFn } = createSpawnHarness();
    const manager = track(new KeepAwakeManager({ platform: 'darwin', pid: 100, spawn: spawnFn }));

    manager.syncActiveOwners(new Set(['s1', 's2', '']));
    expect(manager.getActiveCount()).toBe(2);
    expect(calls).toHaveLength(1);

    manager.syncActiveOwners(new Set(['s2', 's3']));
    expect(manager.getActiveCount()).toBe(2);
    expect(manager.isHolding()).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.child.signals).toHaveLength(0);

    manager.syncActiveOwners(new Set());
    expect(manager.getActiveCount()).toBe(0);
    expect(manager.isHolding()).toBe(false);
    expect(calls[0]!.child.signals).toEqual(['SIGTERM']);

    manager.syncActiveOwners(new Set(['s4']));
    expect(calls).toHaveLength(2);
    expect(manager.isHolding()).toBe(true);
  });

  it('setEnabled(false) immediately releases the OS lock and setEnabled(true) reacquires for active owners', () => {
    const { calls, spawnFn } = createSpawnHarness();
    const manager = track(
      new KeepAwakeManager({ enabled: false, platform: 'darwin', spawn: spawnFn }),
    );

    manager.acquire('s1');
    expect(manager.getActiveCount()).toBe(1);
    expect(manager.isHolding()).toBe(false);
    expect(calls).toHaveLength(0);

    manager.setEnabled(true);
    expect(manager.isHolding()).toBe(true);
    expect(calls).toHaveLength(1);

    manager.setEnabled(false);
    expect(manager.isHolding()).toBe(false);
    expect(calls[0]!.child.signals).toEqual(['SIGTERM']);

    manager.acquire('s2');
    expect(manager.isHolding()).toBe(false);
    expect(calls).toHaveLength(1);

    manager.setEnabled(true);
    expect(manager.isHolding()).toBe(true);
    expect(manager.getActiveCount()).toBe(2);
    expect(calls).toHaveLength(2);
  });

  it('prefers injected nativeBlocker over platform commands and toggles it once per transition', () => {
    const { calls, spawnFn } = createSpawnHarness();
    let starts = 0;
    let stops = 0;
    const nativeBlocker = {
      start: () => {
        starts += 1;
      },
      stop: () => {
        stops += 1;
      },
    };
    const manager = track(
      new KeepAwakeManager({ platform: 'linux', isWsl: () => true, spawn: spawnFn, nativeBlocker }),
    );

    manager.acquire('a');
    manager.acquire('b');
    expect(manager.isHolding()).toBe(true);
    expect(starts).toBe(1);
    expect(calls).toHaveLength(0);

    manager.release('a');
    expect(starts).toBe(1);
    expect(stops).toBe(0);

    manager.release('b');
    expect(manager.isHolding()).toBe(false);
    expect(stops).toBe(1);

    manager.setEnabled(false);
    manager.setEnabled(true);
    expect(stops).toBe(1);
  });

  it('uses macOS caffeinate -i -w <pid> with ignored stdio', () => {
    const { calls, spawnFn } = createSpawnHarness();
    const manager = track(new KeepAwakeManager({ platform: 'darwin', pid: 98765, spawn: spawnFn }));

    manager.acquire('turn-1');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.command).toBe('caffeinate');
    expect(calls[0]!.args).toEqual(['-i', '-w', '98765']);
    expect(calls[0]!.options.stdio).toBe('ignore');
    expect(manager.isHolding()).toBe(true);
  });

  it('uses systemd-inhibit on native Linux with idle-only inhibitor and sleep infinity', () => {
    const { calls, spawnFn } = createSpawnHarness();
    const manager = track(
      new KeepAwakeManager({ platform: 'linux', isWsl: () => false, spawn: spawnFn }),
    );

    manager.acquire('task-1');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.command).toBe('systemd-inhibit');
    expect(calls[0]!.args).toEqual([
      '--what=idle',
      '--who=Halo',
      '--why=Coding agent is running',
      '--mode=block',
      'sleep',
      'infinity',
    ]);
    expect(calls[0]!.options.stdio).toBe('ignore');
  });

  it('degrades silently to no-op on WSL2 without spawning systemd-inhibit', () => {
    const { calls, spawnFn } = createSpawnHarness();
    const manager = track(
      new KeepAwakeManager({ platform: 'linux', isWsl: () => true, spawn: spawnFn }),
    );

    expect(() => {
      manager.acquire('task-1');
      manager.syncActiveOwners(new Set(['task-2']));
      manager.setEnabled(true);
    }).not.toThrow();
    expect(calls).toHaveLength(0);
    expect(manager.isHolding()).toBe(false);
  });

  it('uses hidden PowerShell SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED) on Windows', () => {
    const { calls, spawnFn } = createSpawnHarness();
    const manager = track(new KeepAwakeManager({ platform: 'win32', spawn: spawnFn }));

    manager.acquire('turn-win');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.command.toLowerCase()).toContain('powershell');
    expect(calls[0]!.options.windowsHide).toBe(true);
    expect(calls[0]!.options.stdio).toBe('ignore');
    const script = calls[0]!.args.join(' ');
    expect(script).toContain('SetThreadExecutionState');
    expect(script).toContain('2147483649');
    expect(script).toContain('2147483648');

    manager.release('turn-win');
    expect(calls[0]!.child.signals).toEqual(['SIGTERM']);
  });

  it('degrades to no-op for unsupported platforms', () => {
    const { calls, spawnFn } = createSpawnHarness();
    const manager = track(new KeepAwakeManager({ platform: 'freebsd', spawn: spawnFn }));
    manager.acquire('a');
    expect(calls).toHaveLength(0);
    expect(manager.isHolding()).toBe(false);
  });

  it('handles missing commands (sync throw and async ENOENT) without retry storms or throwing', async () => {
    vi.useFakeTimers();
    const logs: string[] = [];
    const syncManager = track(
      new KeepAwakeManager({
        platform: 'linux',
        isWsl: () => false,
        retryBaseDelayMs: 10,
        logger: (msg) => logs.push(msg),
        spawn: () => {
          throw Object.assign(new Error('spawn systemd-inhibit ENOENT'), { code: 'ENOENT' });
        },
      }),
    );
    expect(() => syncManager.acquire('a')).not.toThrow();
    expect(syncManager.isHolding()).toBe(false);
    expect(logs.some((line) => line.includes('not found'))).toBe(true);

    const calls: FakeChild[] = [];
    const asyncManager = track(
      new KeepAwakeManager({
        platform: 'linux',
        isWsl: () => false,
        retryBaseDelayMs: 10,
        logger: () => undefined,
        spawn: () => {
          const child = new FakeChild();
          calls.push(child);
          return child as unknown as ChildProcess;
        },
      }),
    );
    asyncManager.acquire('a');
    expect(asyncManager.isHolding()).toBe(true);
    calls[0]!.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
    expect(asyncManager.isHolding()).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toHaveLength(1);
    expect(asyncManager.isHolding()).toBe(false);
  });

  it('retries unexpected exits at most 2 times with backoff, then falls back to no-op until next cycle', async () => {
    vi.useFakeTimers();
    const { calls, spawnFn } = createSpawnHarness();
    const logs: string[] = [];
    const manager = track(
      new KeepAwakeManager({
        platform: 'darwin',
        spawn: spawnFn,
        retryBaseDelayMs: 100,
        logger: (message) => logs.push(message),
      }),
    );

    manager.acquire('s1');
    expect(calls).toHaveLength(1);
    expect(manager.isHolding()).toBe(true);

    // error + exit 连续触发只算一次失败
    calls[0]!.child.emit('error', new Error('crashed'));
    calls[0]!.child.emit('exit', 1, null);
    expect(manager.isHolding()).toBe(false);
    expect(calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(99);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(2);

    // 第 1 次重试进程再次崩溃，等待 2 倍退避后启动第 2 次重试
    calls[1]!.child.emit('exit', 1, null);
    await vi.advanceTimersByTimeAsync(199);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(3);

    // 第 2 次重试仍失败 -> 降级 no-op，不再继续 fork
    calls[2]!.child.emit('exit', 1, null);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(3);
    expect(manager.isHolding()).toBe(false);
    expect(logs.some((line) => line.includes('falling back to no-op'))).toBe(true);

    // 非空集合同步不会无限重置降级；全部释放后重新进入新周期才恢复尝试
    manager.syncActiveOwners(new Set(['s2']));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(3);

    manager.release('s2');
    manager.acquire('s3');
    expect(calls).toHaveLength(4);
    expect(manager.isHolding()).toBe(true);
  });

  it('cancels pending retry timers on release, disable and dispose', async () => {
    vi.useFakeTimers();
    const { calls, spawnFn } = createSpawnHarness();

    const released = track(new KeepAwakeManager({ platform: 'darwin', spawn: spawnFn, retryBaseDelayMs: 50 }));
    released.acquire('a');
    calls[0]!.child.emit('exit', 1, null);
    released.release('a');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toHaveLength(1);

    const disabled = track(new KeepAwakeManager({ platform: 'darwin', spawn: spawnFn, retryBaseDelayMs: 50 }));
    disabled.acquire('a');
    calls[1]!.child.emit('exit', 1, null);
    disabled.setEnabled(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toHaveLength(2);

    const disposed = track(new KeepAwakeManager({ platform: 'darwin', spawn: spawnFn, retryBaseDelayMs: 50 }));
    disposed.acquire('a');
    calls[2]!.child.emit('exit', 1, null);
    disposed.dispose();
    disposed.dispose();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toHaveLength(3);
    expect(disposed.isHolding()).toBe(false);
  });

  it('does not treat intentional kill exit as a crash even when kill emits exit synchronously', () => {
    vi.useFakeTimers();
    const { calls, spawnFn } = createSpawnHarness();
    const manager = track(new KeepAwakeManager({ platform: 'darwin', spawn: spawnFn, retryBaseDelayMs: 10 }));

    manager.acquire('a');
    calls[0]!.child.exitSyncOnKill = true;
    manager.release('a');
    expect(calls[0]!.child.signals).toEqual(['SIGTERM']);
    expect(manager.isHolding()).toBe(false);
    vi.advanceTimersByTime(10_000);
    expect(calls).toHaveLength(1);
  });

  it('dispose is idempotent and cleans up native blocker, child process and further calls', () => {
    let starts = 0;
    let stops = 0;
    const nativeManager = track(
      new KeepAwakeManager({
        nativeBlocker: {
          start: () => {
            starts += 1;
          },
          stop: () => {
            stops += 1;
          },
        },
      }),
    );
    nativeManager.acquire('a');
    expect(starts).toBe(1);
    nativeManager.dispose();
    nativeManager.dispose();
    nativeManager.acquire('b');
    nativeManager.setEnabled(true);
    nativeManager.syncActiveOwners(new Set(['c']));
    expect(stops).toBe(1);
    expect(starts).toBe(1);
    expect(nativeManager.isHolding()).toBe(false);

    const { calls, spawnFn } = createSpawnHarness();
    const childManager = track(new KeepAwakeManager({ platform: 'win32', spawn: spawnFn }));
    childManager.acquire('x');
    childManager.dispose();
    childManager.dispose();
    childManager.acquire('y');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.child.signals).toEqual(['SIGTERM']);
    expect(childManager.isHolding()).toBe(false);
  });

  it('IdeRpcClient.setKeepAwake emits host/setKeepAwake NDJSON notifications', () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const lines: string[] = [];
    output.setEncoding('utf8');
    output.on('data', (chunk: string) => lines.push(chunk));

    const peer = new JsonRpcPeer(input, output, {
      onRequest: async () => ({}),
      onNotification: () => undefined,
    });
    const ide = createIdeRpcClient(peer);

    ide.setKeepAwake(true);
    ide.setKeepAwake(false);
    peer.close();

    const messages = lines
      .join('')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { jsonrpc: string; method: string; params: unknown });
    expect(messages).toEqual([
      { jsonrpc: '2.0', method: 'host/setKeepAwake', params: { active: true } },
      { jsonrpc: '2.0', method: 'host/setKeepAwake', params: { active: false } },
    ]);
  });
});
