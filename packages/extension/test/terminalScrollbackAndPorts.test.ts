import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PortsState } from '@harness-deck/shared';
import {
  ActivePortsAggregator,
  parseLsofListenOutput,
  parseProcNetTcp,
} from '../src/terminal/ActivePortsAggregator.ts';
import {
  EmbeddedTerminalManager,
  RESTORED_SCROLLBACK_BANNER,
  type TerminalPortContext,
} from '../src/terminal/EmbeddedTerminalManager.ts';
import {
  DEFAULT_SCROLLBACK_MAX_AGE_MS,
  sanitizeScrollbackId,
  SCROLLBACK_DIR_NAME,
  TerminalScrollbackStore,
} from '../src/terminal/scrollbackStore.ts';
import {
  findAllLocalDevUrls,
  findLocalDevUrl,
  parseLocalUrlPort,
  TerminalOutputScanner,
} from '../src/terminal/terminalOutputScanner.ts';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('TerminalScrollbackStore (F4)', () => {
  it('supports debounced writes, immediate flush, read, clear, and delete', async () => {
    const root = await makeTempDir('halo-sb-');
    let now = 1_700_000_000_000;
    const store = new TerminalScrollbackStore({
      storageRoot: root,
      debounceMs: 40,
      now: () => now,
    });

    try {
      let current = 'first output\n';
      store.schedule('term-1', { title: 'dev', cwd: '/repo/a' }, () => current);
      current += 'second output\n';
      store.schedule('term-1', { title: 'dev-server', cwd: '/repo/a' }, () => current);

      // Wait deterministically for the debounced flush to land on disk
      await vi.waitFor(async () => {
        expect(await store.read('term-1')).toBe('first output\nsecond output\n');
      });

      const entries = await store.listPersisted();
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        id: 'term-1',
        title: 'dev-server',
        cwd: '/repo/a',
        updatedAt: now,
      });

      // Immediate flush bypasses long debounce
      const longStore = new TerminalScrollbackStore({
        storageRoot: root,
        debounceMs: 60_000,
        now: () => (now += 10),
      });
      try {
        longStore.schedule('term-2', { title: 'build', cwd: '/repo/b' }, () => 'flushed immediately\n');
        await longStore.flush('term-2');
        expect(await longStore.read('term-2')).toBe('flushed immediately\n');

        // clear truncates file and resets sizeBytes to 0
        await longStore.clear('term-2');
        expect(await longStore.read('term-2')).toBe('');
        const afterClear = (await longStore.listPersisted()).find((e) => e.id === 'term-2');
        expect(afterClear?.sizeBytes).toBe(0);

        // delete removes file and index entry
        await longStore.delete('term-2');
        expect(await longStore.read('term-2')).toBeUndefined();
        expect((await longStore.listPersisted()).find((e) => e.id === 'term-2')).toBeUndefined();
      } finally {
        longStore.dispose();
      }
    } finally {
      store.dispose();
    }
  });

  it('flushAll writes every pending session', async () => {
    const root = await makeTempDir('halo-sb-all-');
    const store = new TerminalScrollbackStore({ storageRoot: root, debounceMs: 60_000 });
    try {
      store.schedule('a', { title: 'A', cwd: '/a' }, () => 'alpha');
      store.schedule('b', { title: 'B', cwd: '/b' }, () => 'beta');
      await store.flushAll();
      expect(await store.read('a')).toBe('alpha');
      expect(await store.read('b')).toBe('beta');
    } finally {
      store.dispose();
    }
  });

  it('trims snapshots on UTF-8 byte boundaries without producing U+FFFD', async () => {
    const root = await makeTempDir('halo-sb-utf8-');
    const store = new TerminalScrollbackStore({
      storageRoot: root,
      maxBytes: 25,
    });
    try {
      const content = '中文输出第一行\n中文输出第二行\n终端日志完毕\n';
      await store.save('term-utf8', { title: 'utf8', cwd: '/repo' }, content);
      const restored = await store.read('term-utf8');
      expect(restored).toBeDefined();
      expect(restored!).not.toContain('\uFFFD');
      expect(Buffer.byteLength(restored!, 'utf8')).toBeLessThanOrEqual(25);
      expect(restored!).toContain('完毕');
    } finally {
      store.dispose();
    }
  });

  it('sanitizes session IDs to prevent path traversal and collisions', async () => {
    const root = await makeTempDir('halo-sb-safe-');
    const store = new TerminalScrollbackStore({ storageRoot: root });
    try {
      const unsafe1 = '../../../etc/passwd';
      const unsafe2 = 'etc/passwd';
      const safe1 = sanitizeScrollbackId(unsafe1);
      const safe2 = sanitizeScrollbackId(unsafe2);
      expect(safe1).not.toContain('..');
      expect(safe1).not.toContain('/');
      expect(safe1).not.toContain('\\');
      expect(safe1).not.toBe(safe2);

      const resolved = store.resolveLogPath(unsafe1);
      expect(resolved.startsWith(join(root, SCROLLBACK_DIR_NAME))).toBe(true);

      await store.save(unsafe1, { title: 'bad', cwd: '/' }, 'safe content');
      expect(await store.read(unsafe1)).toBe('safe content');
      expect(await store.read(unsafe2)).toBeUndefined();
    } finally {
      store.dispose();
    }
  });

  it('prunes entries older than 7 days and keeps at most 20 most recent files', async () => {
    const root = await makeTempDir('halo-sb-prune-');
    let now = 1_700_000_000_000;
    const store = new TerminalScrollbackStore({
      storageRoot: root,
      now: () => now,
    });
    try {
      // Save 1 expired entry (older than 7 days)
      await store.save('expired-old', { title: 'old', cwd: '/old' }, 'stale');

      // Advance clock past 7 days
      now += DEFAULT_SCROLLBACK_MAX_AGE_MS + 1_000;

      // Save 25 fresh entries
      for (let i = 1; i <= 25; i += 1) {
        now += 100;
        await store.save(`term-${i}`, { title: `t-${i}`, cwd: `/repo/${i}` }, `log-${i}`);
      }

      // Drop an orphan file with old name that isn't in index
      const orphanPath = join(store.baseDir, 'orphan.log');
      await writeFile(orphanPath, 'orphan');

      const { removedIds } = await store.prune();
      expect(removedIds).toContain('expired-old');
      expect(removedIds).toContain('term-1');
      expect(removedIds).toContain('term-5');
      expect(removedIds).not.toContain('term-6');
      expect(removedIds).not.toContain('term-25');

      const remaining = await store.listPersisted();
      expect(remaining).toHaveLength(20);
      expect(remaining[0]?.id).toBe('term-25');
      expect(remaining[19]?.id).toBe('term-6');
      expect(await store.read('expired-old')).toBeUndefined();
      expect(await store.read('term-5')).toBeUndefined();
      expect(await store.read('term-6')).toBe('log-6');

      const logFiles = (await readdir(store.baseDir)).filter((f) => f.endsWith('.log'));
      expect(logFiles).toHaveLength(20);
    } finally {
      store.dispose();
    }
  });
});

describe('TerminalOutputScanner multi-URL & parseLocalUrlPort (F7)', () => {
  it('tracks multiple unique local dev-server URLs and keeps latest detectedUrl compatible', () => {
    const scanner = new TerminalOutputScanner();
    const c1 = scanner.scan('API: http://127.0.0.1:4000/api\nUI: \x1b[32mhttp://0.0.0.0:5173/app\x1b[0m\n');
    expect(c1.detectedUrlChanged).toBe(true);
    expect(scanner.detectedUrl).toBe('http://localhost:5173/app');
    expect(scanner.getDetectedUrls()).toEqual([
      'http://127.0.0.1:4000/api',
      'http://localhost:5173/app',
    ]);

    // Re-seeing exact same latest URL does not report change
    const c2 = scanner.scan('still at http://0.0.0.0:5173/app\n');
    expect(c2.detectedUrlChanged).toBe(false);
    expect(scanner.getDetectedUrls()).toHaveLength(2);

    // Adding a third URL appends and moves detectedUrl
    const c3 = scanner.scan('Storybook: https://[::]:6006/\n');
    expect(c3.detectedUrlChanged).toBe(true);
    expect(scanner.detectedUrl).toBe('https://localhost:6006/');
    expect(scanner.getDetectedUrls()).toEqual([
      'http://127.0.0.1:4000/api',
      'http://localhost:5173/app',
      'https://localhost:6006/',
    ]);

    expect(findAllLocalDevUrls('a http://localhost:3000 b http://localhost:3000 c http://127.0.0.1:3001')).toEqual([
      'http://localhost:3000',
      'http://127.0.0.1:3001',
    ]);
    expect(findLocalDevUrl('a http://localhost:3000 b http://127.0.0.1:3001')).toBe('http://localhost:3000');

    // Caps at 16 most recent unique URLs
    for (let p = 8000; p < 8020; p += 1) {
      scanner.scan(`http://localhost:${p}\n`);
    }
    const capped = scanner.getDetectedUrls();
    expect(capped).toHaveLength(16);
    expect(capped[0]).toBe('http://localhost:8004');
    expect(capped[15]).toBe('http://localhost:8019');

    scanner.reset();
    expect(scanner.detectedUrl).toBeUndefined();
    expect(scanner.getDetectedUrls()).toEqual([]);
  });

  it('parseLocalUrlPort normalizes wildcards and rejects non-local or non-HTTP URLs', () => {
    expect(parseLocalUrlPort('http://0.0.0.0:5173/dashboard')).toEqual({
      host: 'localhost',
      port: 5173,
      url: 'http://localhost:5173/dashboard',
    });
    expect(parseLocalUrlPort('https://[::1]:8443/api')).toEqual({
      host: '[::1]',
      port: 8443,
      url: 'https://[::1]:8443/api',
    });
    expect(parseLocalUrlPort('http://127.0.0.1:3000')).toEqual({
      host: '127.0.0.1',
      port: 3000,
      url: 'http://127.0.0.1:3000',
    });
    expect(parseLocalUrlPort('http://example.com:3000')).toBeUndefined();
    expect(parseLocalUrlPort('ftp://localhost:21')).toBeUndefined();
    expect(parseLocalUrlPort('not a url')).toBeUndefined();
  });
});

describe('EmbeddedTerminalManager scrollback persistence, restore, envProvider & port context', () => {
  it('persists output, restores with banner, injects envProvider, clears/deletes on clear/close, and fires onUrlsChanged', async () => {
    const storageRoot = await makeTempDir('halo-term-persist-');
    let outputBuf = '';
    const urlEvents: (readonly TerminalPortContext[])[] = [];
    let resolveMarker: (() => void) | undefined;
    const markerSeen = new Promise<void>((resolve) => {
      resolveMarker = resolve;
    });

    const manager1 = new EmbeddedTerminalManager({
      storageRoot,
      scrollbackDebounceMs: 60_000,
      getEnv: () => ({ ...process.env, ...(process.platform !== 'win32' ? { SHELL: '/bin/sh' } : {}) }),
      envProvider: () => ({ HALO_TEST_PORT_OFFSET: '200' }),
      onStateChange: () => {},
      onUrlsChanged: (ctx) => {
        urlEvents.push(ctx);
      },
      onOutput: (ev) => {
        if (ev.reset) {
          outputBuf = ev.data;
          return;
        }
        outputBuf += ev.data;
        if (outputBuf.includes('OFFSET=200') && outputBuf.includes('localhost:5179') && outputBuf.includes('ENV_200_DONE')) {
          resolveMarker?.();
        }
      },
    });

    let savedId = '';
    try {
      const s = manager1.create({ cwd: process.cwd(), title: 'web-dev', cols: 80, rows: 24 });
      savedId = s.id;
      manager1.write(s.id, 'echo "OFFSET=$HALO_TEST_PORT_OFFSET http://localhost:5179/app ENV_200_DONE"\r');
      await markerSeen;

      expect(urlEvents.length).toBeGreaterThanOrEqual(1);
      const portCtx = manager1.getSessionPortContext();
      expect(portCtx).toHaveLength(1);
      expect(portCtx[0]?.detectedUrls).toContain('http://localhost:5179/app');
      expect(portCtx[0]?.title).toBe('web-dev');

      await manager1.flushScrollback();
      const persisted = await manager1.listPersistedSessions();
      expect(persisted.some((p) => p.id === savedId)).toBe(true);
    } finally {
      await manager1.flushScrollback();
      manager1.dispose();
    }

    // Second manager restores persisted session with dimmed banner
    let restoredOutput = '';
    const outputsById = new Map<string, string>();
    const manager2 = new EmbeddedTerminalManager({
      storageRoot,
      getEnv: () => ({ ...process.env, ...(process.platform !== 'win32' ? { SHELL: '/bin/sh' } : {}) }),
      onStateChange: () => {},
      onOutput: (ev) => {
        restoredOutput = ev.reset ? ev.data : restoredOutput + ev.data;
        const prev = outputsById.get(ev.id) ?? '';
        outputsById.set(ev.id, ev.reset ? ev.data : prev + ev.data);
      },
    });
    try {
      const restored = await manager2.restorePersistedSession(savedId);
      expect(restored).toBeDefined();
      expect(restored?.id).toBe(savedId);
      expect(restoredOutput).toContain(RESTORED_SCROLLBACK_BANNER);
      expect(restoredOutput).toContain('ENV_200_DONE');
      expect(manager2.getScrollback(savedId)).toContain('Restored scrollback');

      // Also test create({ restoreFromId })
      const cloned = manager2.create({ cwd: process.cwd(), title: 'clone', restoreFromId: savedId });
      await vi.waitFor(() => {
        expect(outputsById.get(cloned.id) ?? '').toContain('Restored scrollback');
      });
      expect(manager2.getScrollback(cloned.id)).toContain('Restored scrollback');
      expect(manager2.getScrollback(cloned.id)).toContain('ENV_200_DONE');

      // Clear truncates in-memory replay and disk scrollback
      manager2.clear(cloned.id);
      expect(manager2.getScrollback(cloned.id)).toBe('');
      const checkStore = new TerminalScrollbackStore({ storageRoot });
      try {
        await vi.waitFor(async () => {
          expect(await checkStore.read(cloned.id)).not.toBeTruthy();
        });
      } finally {
        checkStore.dispose();
      }

      // Close removes persisted entry
      manager2.close(savedId);
      await vi.waitFor(async () => {
        const remaining = await manager2.listPersistedSessions();
        expect(remaining.some((p) => p.id === savedId)).toBe(false);
      });
    } finally {
      await manager2.flushScrollback();
      manager2.dispose();
    }
  });
});

describe('parseProcNetTcp, parseLsofListenOutput & ActivePortsAggregator (F7)', () => {
  it('parseProcNetTcp parses IPv4/IPv6 LISTEN sockets (state 0A) and skips non-LISTEN rows', () => {
    const sample = [
      '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
      '   0: 0100007F:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12345 1 0000000000000000 100 0 0 10 0',
      '   1: 00000000000000000000000001000000:0BB8 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 67890 1 0000000000000000 100 0 0 10 0',
      '   2: 0100007F:1F90 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 99999 1 0000000000000000 100 0 0 10 0',
      '   3: 00000000:1436 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 0 1 0000000000000000 100 0 0 10 0',
    ].join('\n');

    expect(parseProcNetTcp(sample)).toEqual([
      { port: 5173, inode: '12345' },
      { port: 3000, inode: '67890' },
    ]);
  });

  it('parseLsofListenOutput parses field-formatted macOS lsof output', () => {
    const raw = [
      'p4242',
      'cnode',
      'n127.0.0.1:5173',
      'n[::1]:3000',
      'p9999',
      'cvite',
      'n*:4173',
    ].join('\n');

    expect(parseLsofListenOutput(raw)).toEqual([
      { pid: 4242, port: 5173, processName: 'node' },
      { pid: 4242, port: 3000, processName: 'node' },
      { pid: 9999, port: 4173, processName: 'vite' },
    ]);
  });

  it('deduplicates by (port, worktreePath) preferring terminal URL, groups by worktree, and sorts properly', async () => {
    const sessions: TerminalPortContext[] = [
      {
        id: 't1',
        title: 'frontend',
        cwd: '/wt/zeta',
        pid: 101,
        detectedUrls: ['https://localhost:5273/app', 'http://127.0.0.1:4100/health'],
        busy: true,
      },
      {
        id: 't2',
        title: 'api',
        cwd: '/wt/alpha',
        pid: 202,
        detectedUrls: ['http://localhost:3000/api'],
        busy: false,
      },
    ];

    const updates: PortsState[] = [];
    let now = 5_000;
    const agg = new ActivePortsAggregator({
      getSessions: () => sessions,
      resolveWorktree: (cwd) => {
        if (cwd === '/wt/zeta') {
          return { worktreePath: '/wt/zeta', worktreeName: 'zeta-app', branch: 'feat/zeta', portOffset: 100 };
        }
        if (cwd === '/wt/alpha') {
          return { worktreePath: '/wt/alpha', worktreeName: 'alpha-core', branch: 'main', portOffset: 0 };
        }
        return undefined;
      },
      probeListeners: async () => [
        // Duplicates terminal-scanned port 5273 in zeta-app (should keep https://localhost:5273/app, add processName)
        { pid: 101, port: 5273, processName: 'vite', terminalId: 't1' },
        // Listener-only port in alpha-core
        { pid: 202, port: 9229, processName: 'node', terminalId: 't2' },
        // Same port 3000 in zeta-app should NOT collide with port 3000 in alpha-core
        { pid: 101, port: 3000, processName: 'mock', terminalId: 't1' },
      ],
      onStateChange: (s) => updates.push(s),
      now: () => now,
    });

    try {
      const state = await agg.refresh();
      expect(state.updatedAt).toBe(5_000);
      expect(updates).toHaveLength(1);
      expect(state.items.map((i) => `${i.worktreeName}:${i.port}`)).toEqual([
        'alpha-core:3000',
        'alpha-core:9229',
        'zeta-app:3000',
        'zeta-app:4100',
        'zeta-app:5273',
      ]);

      const zeta5273 = state.items.find((i) => i.worktreeName === 'zeta-app' && i.port === 5273)!;
      expect(zeta5273).toMatchObject({
        url: 'https://localhost:5273/app',
        protocol: 'https',
        source: 'terminal-scan',
        processName: 'vite',
        branch: 'feat/zeta',
        portOffset: 100,
        terminalId: 't1',
        terminalTitle: 'frontend',
      });

      const alpha9229 = state.items.find((i) => i.worktreeName === 'alpha-core' && i.port === 9229)!;
      expect(alpha9229).toMatchObject({
        url: 'http://localhost:9229',
        protocol: 'http',
        source: 'listener-probe',
        processName: 'node',
        branch: 'main',
      });

      // Unchanged refresh keeps same detectedAt and does not emit duplicate onStateChange
      now = 9_000;
      const state2 = await agg.refresh();
      expect(state2.items[0]?.detectedAt).toBe(5_000);
      expect(updates).toHaveLength(1);
    } finally {
      agg.dispose();
    }
  });
});
