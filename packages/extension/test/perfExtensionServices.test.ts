import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EmbeddedBrowserManager } from '../src/browser/EmbeddedBrowserManager.ts';
import { clearBrowserDiscoveryCache } from '../src/browser/browserDiscovery.ts';
import { CircleHubStore } from '../src/circle/hub/store.ts';
import { captureTurnCheckpoint, listTurnCheckpoints, restoreTurnCheckpoint } from '../src/git/CheckpointManager.ts';
import { ArtifactLibrary, scanProjectArtifacts } from '../src/hub/ArtifactLibrary.ts';
import { UsageLedgerStore } from '../src/providers/usageLedger.ts';
import { FileKeyValueStore, FileSettingsStore } from '../src/sidecar/fileStores.ts';
import { encryptSyncBundleAsync, decryptSyncBundleAsync } from '../src/storage/ConfigSyncService.ts';
import { ActivePortsAggregator } from '../src/terminal/ActivePortsAggregator.ts';
import { searchWorkspaceContent, searchWorkspaceFiles } from '../src/workbench/workspaceFiles.ts';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  clearBrowserDiscoveryCache();
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe('Extension performance fixes', () => {
  it('EmbeddedBrowserManager construction is lazy and does not synchronously probe browser executables', async () => {
    const dir = await makeTempDir('hd-perf-browser-');
    let configuredPathRead = 0;
    const manager = new EmbeddedBrowserManager({
      storageRoot: dir,
      configuredExecutablePath: () => {
        configuredPathRead += 1;
        return undefined;
      },
      onStateChange: () => undefined,
      onFrame: () => undefined,
    });

    // Constructor must NOT synchronously call configuredExecutablePath or spawn `which`
    expect(configuredPathRead).toBe(0);
    expect(manager.getState().detectedExecutable).toBeUndefined();

    // Explicit async probe triggers discovery lazily
    await manager.refreshAvailable();
    expect(configuredPathRead).toBe(1);
    await manager.dispose();
  });

  it('ArtifactLibrary reuses cached snippet and SVG thumbnail when mtimeMs and size are unchanged', async () => {
    const projectDir = await makeTempDir('hd-perf-artifacts-');
    const mdPath = join(projectDir, 'README.md');
    const svgPath = join(projectDir, 'diagram.svg');
    await writeFile(mdPath, '# Hello\n\nOriginal snippet line\n', 'utf8');
    await writeFile(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>', 'utf8');

    const mdStat = await stat(mdPath);
    const svgStat = await stat(svgPath);

    const existingByPath = new Map([
      [
        mdPath,
        {
          id: 'id-md',
          title: 'README',
          kind: 'document' as const,
          format: 'md',
          path: mdPath,
          relativePath: 'README.md',
          projectPath: projectDir,
          origin: 'workspace' as const,
          size: mdStat.size,
          version: 1,
          createdAt: mdStat.mtimeMs,
          updatedAt: mdStat.mtimeMs,
          mtimeMs: mdStat.mtimeMs,
          snippet: 'CACHED_SNIPPET_MARKER',
        },
      ],
      [
        svgPath,
        {
          id: 'id-svg',
          title: 'diagram',
          kind: 'canvas' as const,
          format: 'svg',
          path: svgPath,
          relativePath: 'diagram.svg',
          projectPath: projectDir,
          origin: 'workspace' as const,
          size: svgStat.size,
          version: 1,
          createdAt: svgStat.mtimeMs,
          updatedAt: svgStat.mtimeMs,
          mtimeMs: svgStat.mtimeMs,
          thumbnailDataUrl: 'data:image/svg+xml;base64,CACHED',
        },
      ],
    ]);

    const scanned = await scanProjectArtifacts(projectDir, { existingByPath });
    const mdItem = scanned.find((item) => item.path === mdPath);
    const svgItem = scanned.find((item) => item.path === svgPath);
    expect(mdItem?.snippet).toBe('CACHED_SNIPPET_MARKER');
    expect(svgItem?.thumbnailDataUrl).toBe('data:image/svg+xml;base64,CACHED');

    // ArtifactLibrary skips redundant persist() when nothing changed
    let persistCalls = 0;
    const state = new Map<string, unknown>();
    const lib = new ArtifactLibrary({
      globalState: {
        get: <T>(k: string) => state.get(k) as T | undefined,
        update: async (k: string, v: unknown) => {
          persistCalls += 1;
          state.set(k, v);
        },
      },
      getKnownProjectPaths: () => [projectDir],
      now: () => 1_760_000_000_000,
    });
    await lib.refresh();
    expect(persistCalls).toBe(1);
    await lib.refresh();
    expect(persistCalls).toBe(1);
  });

  it('CircleHubStore dirty-table SQLite persistence preserves full data integrity across reopen', async () => {
    const dir = await makeTempDir('hd-perf-circle-');
    const dbPath = join(dir, 'circle.sqlite');

    const store1 = new CircleHubStore({ dbPath, circleName: 'Perf Circle', inviteCode: 'perf-123' });
    store1.createChannel({ name: 'Backend', slug: 'backend' });
    store1.upsertMember({
      handle: 'alice-ai',
      displayName: 'Alice',
      roleTag: 'Backend',
      trustLevel: 'L2',
      trustOverrides: {},
      onlineStatus: 'online',
      boundRepos: [],
      dailyQuotaUsed: 0,
      dailyQuotaLimit: 40,
    });
    store1.upsertRepoRoute({
      repoKey: 'api-core',
      gitlabProjectPath: 'team/api-core',
      defaultBranch: 'main',
      roleTag: 'backend',
      ownerHandles: ['alice-ai'],
      protectedPaths: [],
      probes: {},
    });
    store1.postMessage({
      channelId: 'ch-backend',
      senderHandle: 'alice-ai',
      senderName: 'Alice',
      senderKind: 'human',
      content: 'hello dirty tables',
    });
    store1.setMemberOnlineStatus('alice-ai', 'dnd');
    store1.recordLesson({
      scope: 'api-core',
      pattern: 'Always validate pagination limit before running SQL query',
      triggerCondition: 'Adding new list endpoint in api-core',
      summary: 'Bounds check SQL limit',
      source: 'manual',
      dateKey: '2026-12-20',
      repoKey: 'api-core',
      ownerHandle: 'alice-ai',
    });
    store1.close();

    const store2 = new CircleHubStore({ dbPath });
    const snap = store2.getSnapshot();
    expect(snap.circleName).toBe('Perf Circle');
    expect(snap.channels.some((c) => c.id === 'ch-backend')).toBe(true);
    expect(snap.members.find((m) => m.handle === 'alice-ai')?.onlineStatus).toBe('dnd');
    expect(snap.repoRoutes.map((r) => r.repoKey)).toEqual(['api-core']);
    expect(snap.messages.some((m) => m.content === 'hello dirty tables')).toBe(true);
    expect(snap.lessons.length).toBe(1);
    store2.close();
  });

  it('FileKeyValueStore batches concurrent updates and persists accurately', async () => {
    const dir = await makeTempDir('hd-perf-kv-');
    const filePath = join(dir, 'global-state.json');
    const store = await FileKeyValueStore.open(filePath);
    try {
      const updates = Promise.all([
        store.update('a', 1),
        store.update('b', 2),
        store.update('c', 3),
        store.update('d', { nested: true }),
      ]);
      await updates;
      const disk = JSON.parse(await readFile(filePath, 'utf8')) as Record<string, unknown>;
      expect(disk).toEqual({ a: 1, b: 2, c: 3, d: { nested: true } });
      expect((await readFile(filePath, 'utf8')).includes('\n  ')).toBe(false);
    } finally {
      store.dispose();
    }
  });

  it('workspaceFiles skips dist/target dirs and streams git grep truncation cleanly', async () => {
    const dir = await makeTempDir('hd-perf-ws-');
    await mkdir(join(dir, 'src'), { recursive: true });
    await mkdir(join(dir, 'dist'), { recursive: true });
    await mkdir(join(dir, 'target'), { recursive: true });
    await writeFile(join(dir, 'src', 'app.ts'), 'export const NEEDLE_TOKEN = 1;\n'.repeat(20), 'utf8');
    await writeFile(join(dir, 'dist', 'bundle.js'), 'const NEEDLE_TOKEN = 999;\n', 'utf8');
    await writeFile(join(dir, 'target', 'artifact.txt'), 'NEEDLE_TOKEN\n', 'utf8');

    const fileResults = await searchWorkspaceFiles(dir, 'bundle');
    expect(fileResults.items.map((i) => i.path)).toEqual([]);
    const targetResults = await searchWorkspaceFiles(dir, 'artifact');
    expect(targetResults.items.map((i) => i.path)).toEqual([]);

    await execFileAsync('git', ['init'], { cwd: dir });
    await writeFile(join(dir, '.gitignore'), 'dist/\ntarget/\n', 'utf8');
    const grepRes = await searchWorkspaceContent(dir, 'NEEDLE_TOKEN', { maxResults: 5 });
    expect(grepRes.truncated).toBe(true);
    expect(grepRes.matches.length).toBe(5);
    expect(grepRes.matches.every((m) => m.path === 'src/app.ts')).toBe(true);
  });

  it('ActivePortsAggregator skips probe when there are zero terminals and deduplicates concurrent refreshes', async () => {
    const probe = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return [{ pid: 123, port: 3000, terminalId: 't1' }];
    });
    let sessions: { id: string; title: string; cwd: string; pid?: number; busy: boolean; detectedUrls: readonly string[] }[] = [];
    const agg = new ActivePortsAggregator({
      getSessions: () => sessions,
      probeListeners: probe,
    });

    await agg.refresh();
    expect(probe).toHaveBeenCalledTimes(0);

    sessions = [{ id: 't1', title: 'bash', cwd: '/tmp', pid: 123, busy: false, detectedUrls: [] }];
    await Promise.all([agg.refresh(), agg.refresh(), agg.refresh()]);
    expect(probe).toHaveBeenCalledTimes(1);
    agg.dispose();
  });

  it('ConfigSyncService async scrypt round-trips cleanly', async () => {
    const payload = {
      version: 1 as const,
      exportedAt: Date.now(),
      includesSecrets: false,
      providers: [],
    };
    const envelope = await encryptSyncBundleAsync(payload, 'perf-passphrase');
    const decoded = await decryptSyncBundleAsync(JSON.stringify(envelope), 'perf-passphrase');
    expect(decoded.version).toBe(1);
    expect(decoded.includesSecrets).toBe(false);
  });

  it('UsageLedgerStore caches summary until new records are appended', async () => {
    const dir = await makeTempDir('hd-perf-usage-');
    const store = new UsageLedgerStore(dir);
    await store.append({ source: 'turn', model: 'gpt-4o', inputTokens: 100, outputTokens: 50 });
    const s1 = await store.summarize('all');
    const s2 = await store.summarize('all');
    expect(s1).toBe(s2);
    await store.append({ source: 'turn', model: 'gpt-4o', inputTokens: 200, outputTokens: 100 });
    const s3 = await store.summarize('all');
    expect(s3).not.toBe(s1);
    expect(s3.totalRequests).toBe(2);
  });

  it('CheckpointManager delta restore restores changed files and prunes beyond 30 checkpoints', async () => {
    const repo = await makeTempDir('hd-perf-ckpt-');
    await execFileAsync('git', ['init'], { cwd: repo });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    await writeFile(join(repo, 'keep.txt'), 'constant\n', 'utf8');
    await writeFile(join(repo, 'change.txt'), 'v0\n', 'utf8');
    await execFileAsync('git', ['add', '-A'], { cwd: repo });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repo });

    for (let turn = 1; turn <= 35; turn += 1) {
      await writeFile(join(repo, 'change.txt'), `v${turn}\n`, 'utf8');
      expect(await captureTurnCheckpoint(repo, 'sess-prune', turn)).toBe(true);
    }

    const turns = await listTurnCheckpoints(repo, 'sess-prune');
    expect(turns.length).toBe(30);
    expect(turns[0]).toBe(6);
    expect(turns.at(-1)).toBe(35);

    await writeFile(join(repo, 'extra.txt'), 'temp\n', 'utf8');
    const restored = await restoreTurnCheckpoint(repo, 'sess-prune', 30);
    expect(restored.ok).toBe(true);
    expect(restored.restoredFiles).toBe(1);
    expect(restored.removedFiles).toBe(1);
    expect(await readFile(join(repo, 'change.txt'), 'utf8')).toBe('v30\n');
    expect(await readFile(join(repo, 'keep.txt'), 'utf8')).toBe('constant\n');
    await expect(readFile(join(repo, 'extra.txt'), 'utf8')).rejects.toThrow();
  });

  it('FileKeyValueStore and FileSettingsStore ignore reloadFromDisk during dirty debounce window', async () => {
    const dir = await makeTempDir('hd-reload-dirty-');
    const kvPath = join(dir, 'kv.json');
    const settingsPath = join(dir, 'settings.json');
    await writeFile(kvPath, JSON.stringify({ k: 'disk-old' }), 'utf8');
    await writeFile(settingsPath, JSON.stringify({ editor: { fontSize: 12 } }), 'utf8');

    const kv = await FileKeyValueStore.open(kvPath);
    const settings = await FileSettingsStore.open(settingsPath);
    try {
      const kvUpdate = kv.update('k', 'mem-new');
      await writeFile(kvPath, JSON.stringify({ k: 'disk-external' }), 'utf8');
      await kv.reloadFromDisk();
      expect(kv.get<string>('k')).toBe('mem-new');
      await kv.flush();
      await kvUpdate;
      expect(JSON.parse(await readFile(kvPath, 'utf8'))).toEqual({ k: 'mem-new' });

      const settingsUpdate = settings.update('editor.fontSize', 16);
      await writeFile(settingsPath, JSON.stringify({ editor: { fontSize: 99 } }), 'utf8');
      await settings.reloadFromDisk();
      expect(settings.get<number>('editor.fontSize', 0)).toBe(16);
      await settings.flush();
      await settingsUpdate;
      expect(JSON.parse(await readFile(settingsPath, 'utf8'))).toEqual({ editor: { fontSize: 16 } });
    } finally {
      kv.dispose();
      settings.dispose();
    }
  });

  it('CircleHubStore and CircleHubRegistry JSON fallback persist latest state and block stale async overwrite on close', async () => {
    const dir = await makeTempDir('hd-circle-json-race-');
    const storeDbDir = join(dir, 'store-db-dir');
    const registryDbDir = join(dir, 'registry-db-dir');
    await mkdir(storeDbDir, { recursive: true });
    await mkdir(registryDbDir, { recursive: true });

    let holdNextWrite = false;
    let releaseHeldWrite: (() => void) | undefined;
    let heldWriteStarted: (() => void) | undefined;
    const waitHeldWriteStarted = () =>
      new Promise<void>((resolve) => {
        heldWriteStarted = resolve;
      });
    const makeGate = () =>
      new Promise<void>((resolve) => {
        releaseHeldWrite = resolve;
      });

    vi.resetModules();
    vi.doMock('node:fs/promises', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:fs/promises')>();
      return {
        ...actual,
        writeFile: async (path: Parameters<typeof actual.writeFile>[0], data: Parameters<typeof actual.writeFile>[1], ...rest: unknown[]) => {
          const p = String(path);
          if (holdNextWrite && p.endsWith('.tmp')) {
            holdNextWrite = false;
            const gate = makeGate();
            heldWriteStarted?.();
            await gate;
          }
          return (actual.writeFile as (...args: unknown[]) => ReturnType<typeof actual.writeFile>)(path, data, ...rest);
        },
      };
    });

    try {
      const [{ CircleHubStore: MockedStore }, { CircleHubRegistry: MockedRegistry }] = await Promise.all([
        import('../src/circle/hub/store.ts'),
        import('../src/circle/hub/registry.ts'),
      ]);

      // 1. CircleHubStore
      const store = new MockedStore({ dbPath: storeDbDir, circleName: 'Initial' });
      expect(store.storageEngine).toBe('json-wal');
      const storeGatePromise = waitHeldWriteStarted();
      holdNextWrite = true;
      store.updateServerSettings({ circleName: 'Stale Async Name' });
      await storeGatePromise;

      // Update again while first async write is in-flight, then close() immediately
      store.updateServerSettings({ circleName: 'Latest Sync Name' });
      store.close();

      // Release stale async write and let microtasks settle
      releaseHeldWrite?.();
      await new Promise((r) => setTimeout(r, 30));

      const storeJson = JSON.parse(await readFile(`${storeDbDir}.json`, 'utf8')) as { circleName: string };
      expect(storeJson.circleName).toBe('Latest Sync Name');

      // 2. CircleHubRegistry
      const registry = new MockedRegistry({ dbPath: registryDbDir, bootstrapCircle: { circleName: 'Reg Initial' } });
      expect(registry.storageEngine).toBe('json-wal');
      const regStore = registry.listStores()[0]!;

      const regGatePromise = waitHeldWriteStarted();
      holdNextWrite = true;
      regStore.updateServerSettings({ circleName: 'Reg Stale Async' });
      await regGatePromise;

      regStore.updateServerSettings({ circleName: 'Reg Latest Sync' });
      registry.close();

      releaseHeldWrite?.();
      await new Promise((r) => setTimeout(r, 30));

      const regJson = JSON.parse(await readFile(`${registryDbDir}.circles.json`, 'utf8')) as { circleName: string }[];
      expect(regJson[0]?.circleName).toBe('Reg Latest Sync');
    } finally {
      releaseHeldWrite?.();
      vi.doUnmock('node:fs/promises');
      vi.resetModules();
    }
  });

  it('browserDiscovery does not permanently cache misses and EmbeddedBrowserManager guards stale probe overwrites', async () => {
    const dir = await makeTempDir('hd-browser-cache-');
    const missingPath = join(dir, 'fake-chrome');
    let fakeExists = false;

    // 1. Test real cache behavior in browserDiscovery without depending on host Chrome installation
    vi.resetModules();
    vi.doMock('node:fs/promises', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:fs/promises')>();
      return {
        ...actual,
        access: async (path: Parameters<typeof actual.access>[0]) => {
          if (String(path) === missingPath && fakeExists) return undefined;
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
        readdir: async () => [],
      };
    });
    vi.doMock('node:child_process', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:child_process')>();
      return {
        ...actual,
        execFile: (_cmd: unknown, _args: unknown, _opts: unknown, cb?: (err: Error | null, res?: unknown) => void) => {
          const err = Object.assign(new Error('not found'), { code: 'ENOENT' });
          if (typeof cb === 'function') cb(err);
          return undefined;
        },
      };
    });
    try {
      const disc = await import('../src/browser/browserDiscovery.ts');
      disc.clearBrowserDiscoveryCache();
      // First probe misses and must NOT be permanently cached
      expect(await disc.discoverBrowserExecutableAsync({ configuredPath: missingPath })).toBeUndefined();
      fakeExists = true;
      expect(await disc.discoverBrowserExecutableAsync({ configuredPath: missingPath })).toBe(missingPath);
      disc.clearBrowserDiscoveryCache();
    } finally {
      vi.doUnmock('node:fs/promises');
      vi.doUnmock('node:child_process');
      vi.resetModules();
    }

    // 2. Test stale probe race in EmbeddedBrowserManager
    let resolveSlow!: (v: string | undefined) => void;
    let resolveFast!: (v: string | undefined) => void;
    let callCount = 0;

    vi.resetModules();
    vi.doMock('../src/browser/browserDiscovery.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../src/browser/browserDiscovery.ts')>();
      return {
        ...actual,
        discoverBrowserExecutableAsync: vi.fn((opts?: { force?: boolean }) => {
          callCount += 1;
          if (callCount === 1) {
            return new Promise<string | undefined>((resolve) => {
              resolveSlow = resolve;
            });
          }
          expect(opts?.force).toBe(true);
          return new Promise<string | undefined>((resolve) => {
            resolveFast = resolve;
          });
        }),
      };
    });

    try {
      const { EmbeddedBrowserManager: MockedManager } = await import('../src/browser/EmbeddedBrowserManager.ts');
      const manager = new MockedManager({
        storageRoot: dir,
        onStateChange: () => undefined,
        onFrame: () => undefined,
      });

      const slowProbe = manager.refreshAvailable(false);
      const fastForcedProbe = manager.refreshAvailable(true);

      resolveFast('/usr/bin/new-chrome');
      expect(await fastForcedProbe).toBe('/usr/bin/new-chrome');
      expect(manager.getState().detectedExecutable).toBe('/usr/bin/new-chrome');

      // Late settlement of older probe must NOT overwrite newer forced result
      resolveSlow('/usr/bin/stale-chrome');
      expect(await slowProbe).toBe('/usr/bin/new-chrome');
      expect(manager.getState().detectedExecutable).toBe('/usr/bin/new-chrome');
      await manager.dispose();
    } finally {
      vi.doUnmock('../src/browser/browserDiscovery.ts');
      vi.resetModules();
    }
  });

  it('ActivePortsAggregator clears stale items when sessions drop to zero', async () => {
    vi.useFakeTimers();
    try {
      let sessions: { id: string; title: string; cwd: string; pid?: number; busy: boolean; detectedUrls: readonly string[] }[] = [
        { id: 't1', title: 'dev', cwd: '/tmp', pid: 123, busy: false, detectedUrls: [] },
      ];
      const probe = vi.fn(async () =>
        sessions.length > 0 ? [{ pid: 123, port: 3000, terminalId: 't1' }] : [],
      );
      const onStateChange = vi.fn();
      const agg = new ActivePortsAggregator({
        getSessions: () => sessions,
        probeListeners: probe,
        onStateChange,
      });

      await agg.refresh();
      expect(agg.getState().items).toHaveLength(1);

      sessions = [];
      agg.startPolling(1_000);
      await vi.advanceTimersByTimeAsync(1_100);
      expect(agg.getState().items).toHaveLength(0);
      expect(onStateChange).toHaveBeenCalledTimes(2);
      expect(probe).toHaveBeenCalledTimes(1);
      agg.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
