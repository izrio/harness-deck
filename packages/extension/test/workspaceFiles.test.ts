import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { HostToWebview } from '@harness-deck/shared';
import { createHarnessHostRuntime } from '../src/host/HarnessHostRuntime.ts';
import type { HostPlatform, KeyValueStore, SecretStore } from '../src/host/HostPlatform.ts';
import { authorizeRemoteMessage } from '../src/remote/ScopeGuard.ts';
import { noWorkbench } from '../src/vm/workbench.ts';
import {
  computeContentVersion,
  listWorkspaceDirectory,
  readLocalFileForPreview,
  searchWorkspaceContent,
  searchWorkspaceFiles,
} from '../src/workbench/workspaceFiles.ts';
import { WorkspaceFileWatcher } from '../src/workbench/WorkspaceFileWatcher.ts';

class MemoryKVStore implements KeyValueStore {
  readonly map = new Map<string, unknown>();
  get<T>(key: string): T | undefined {
    return this.map.get(key) as T | undefined;
  }
  async update(key: string, value: unknown): Promise<void> {
    if (value === undefined) this.map.delete(key);
    else this.map.set(key, value);
  }
}

class MemorySecretStore implements SecretStore {
  readonly map = new Map<string, string>();
  async get(key: string): Promise<string | undefined> {
    return this.map.get(key);
  }
  async store(key: string, value: string): Promise<void> {
    this.map.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.map.delete(key);
  }
  onDidChange(): () => void {
    return () => undefined;
  }
}

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe('workspaceFiles 本地目录浏览与搜索', () => {
  it('列出超过 50 个文件时不截断，包含空目录与点文件，并仅隐藏 .git / 系统元数据', async () => {
    const root = await makeTempDir('halo-ws-files-');
    await mkdir(join(root, '.git'));
    await mkdir(join(root, '.github', 'workflows'), { recursive: true });
    await mkdir(join(root, 'empty-dir'));
    await mkdir(join(root, 'node_modules', 'pkg'), { recursive: true });
    await writeFile(join(root, '.DS_Store'), 'junk');
    await writeFile(join(root, '.env'), 'FOO=bar\n');
    await writeFile(join(root, '.gitignore'), 'node_modules\n');
    for (let i = 1; i <= 80; i += 1) {
      await writeFile(join(root, `item-${String(i).padStart(3, '0')}.ts`), `export const n = ${i};\n`);
    }

    const listed = await listWorkspaceDirectory(root, '');
    const paths = listed.items.map((i) => `${i.kind}:${i.path}`);

    expect(listed.truncated).toBeUndefined();
    expect(paths).not.toContain('directory:.git');
    expect(paths).not.toContain('file:.DS_Store');
    expect(paths).toContain('directory:.github');
    expect(paths).toContain('directory:empty-dir');
    expect(paths).toContain('directory:node_modules');
    expect(paths).toContain('file:.env');
    expect(paths).toContain('file:.gitignore');
    expect(paths).toContain('file:item-001.ts');
    expect(paths).toContain('file:item-080.ts');
    // 3 目录 + 2 点文件 + 80 个普通文件 = 85 项全部返回
    expect(listed.items).toHaveLength(85);
    // 目录排在文件前面
    expect(listed.items.slice(0, 3).every((i) => i.kind === 'directory')).toBe(true);

    // 懒加载子目录与空目录
    const ghDir = await listWorkspaceDirectory(root, '.github');
    expect(ghDir.items).toEqual([{ path: '.github/workflows', kind: 'directory' }]);
    const emptyDir = await listWorkspaceDirectory(root, 'empty-dir');
    expect(emptyDir.items).toEqual([]);
  });

  it('拒绝目录穿越与指向工作区外部的符号链接目录', async () => {
    const root = await makeTempDir('halo-ws-safe-');
    const outside = await makeTempDir('halo-ws-outside-');
    await writeFile(join(outside, 'secret.txt'), 'nope');
    await symlink(outside, join(root, 'escape-link'));

    await expect(listWorkspaceDirectory(root, '../')).rejects.toThrow(/EACCES/u);
    await expect(listWorkspaceDirectory(root, '/etc')).rejects.toThrow(/EACCES/u);
    await expect(listWorkspaceDirectory(root, 'escape-link')).rejects.toThrow(/EACCES/u);
  });

  it('递归搜索支持深层匹配与多词检索，跳过 node_modules/.git 内部但不跳过 .github', async () => {
    const root = await makeTempDir('halo-ws-search-');
    await mkdir(join(root, '.git', 'hooks'), { recursive: true });
    await mkdir(join(root, '.github', 'workflows'), { recursive: true });
    await mkdir(join(root, 'node_modules', 'dep'), { recursive: true });
    await mkdir(join(root, 'packages', 'web', 'src'), { recursive: true });
    await writeFile(join(root, '.git', 'hooks', 'target.sh'), '');
    await writeFile(join(root, '.github', 'workflows', 'release-target.yml'), '');
    await writeFile(join(root, 'node_modules', 'dep', 'target.js'), '');
    await writeFile(join(root, 'packages', 'web', 'src', 'TargetPanel.tsx'), '');

    const res = await searchWorkspaceFiles(root, 'target');
    expect(res.items.map((i) => i.path)).toEqual([
      'packages/web/src/TargetPanel.tsx',
      '.github/workflows/release-target.yml',
    ]);

    const multiToken = await searchWorkspaceFiles(root, 'web panel');
    expect(multiToken.items.map((i) => i.path)).toEqual(['packages/web/src/TargetPanel.tsx']);

    // 达到 maxResults 上限时标记 truncated
    const limited = await searchWorkspaceFiles(root, 'target', { maxResults: 1 });
    expect(limited.items).toHaveLength(1);
    expect(limited.truncated).toBe(true);
  });

  it('HarnessHostRuntime 在无活跃底层时也能响应 listWorkspaceFiles，且 read-only 作用域放行', async () => {
    expect(authorizeRemoteMessage('read-only', { type: 'listWorkspaceFiles', payload: { requestId: 1 } })).toEqual({
      ok: true,
    });

    const workspace = await makeTempDir('halo-host-files-');
    const storageRoot = await makeTempDir('halo-host-storage-');
    await mkdir(join(workspace, 'src'));
    await writeFile(join(workspace, 'src', 'main.ts'), 'export {};\n');
    await writeFile(join(workspace, 'README.md'), '# hi\n');

    const posted: HostToWebview[] = [];
    const waiters = new Map<number, (msg: Extract<HostToWebview, { type: 'workspaceFilesListed' }>) => void>();
    const waitForListed = (requestId: number) =>
      new Promise<Extract<HostToWebview, { type: 'workspaceFilesListed' }>>((resolve) => {
        const existing = posted.find(
          (m): m is Extract<HostToWebview, { type: 'workspaceFilesListed' }> =>
            m.type === 'workspaceFilesListed' && m.payload.requestId === requestId,
        );
        if (existing) {
          resolve(existing);
          return;
        }
        waiters.set(requestId, resolve);
      });

    const platform: HostPlatform = {
      hostKind: 'vscode',
      extensionVersion: '0.0.0-test',
      storageRoot,
      globalState: new MemoryKVStore(),
      workspaceState: new MemoryKVStore(),
      settings: {
        get: <T,>(_key: string, fallback: T) => fallback,
        update: async () => undefined,
        onDidChange: () => () => undefined,
        getHttpProxy: () => undefined,
      },
      secrets: new MemorySecretStore(),
      workbench: noWorkbench,
      envLanguage: () => 'zh-cn',
      isWorkspaceTrusted: () => true,
      onDidGrantWorkspaceTrust: () => () => undefined,
      isWindowFocused: () => true,
      workspaceFolders: () => [{ name: 'demo', path: workspace }],
      postToWebview: (msg) => {
        posted.push(msg);
        if (msg.type === 'workspaceFilesListed') {
          const resolve = waiters.get(msg.payload.requestId);
          if (resolve) {
            waiters.delete(msg.payload.requestId);
            resolve(msg);
          }
        }
      },
      isWebviewVisible: () => true,
      focusChatView: async () => undefined,
      openWorkbenchPanel: () => undefined,
      log: () => undefined,
      runtimeLog: () => undefined,
      showLogs: () => undefined,
      openHostSettings: () => undefined,
      onStatusUpdate: () => undefined,
      openExternal: async () => false,
      resolveExternalOrigin: async (origin) => origin,
      writeClipboard: async () => undefined,
      showMessage: async () => undefined,
      pickQuickItem: async () => undefined,
      withCancellableProgress: async (_title, task) => task(() => undefined),
      pickOpenDialog: async () => [],
      openProjectWindow: async () => undefined,
      runInTerminal: async () => undefined,
    };

    const runtime = createHarnessHostRuntime(platform);
    cleanups.push(() => runtime.dispose());

    const rootPromise = waitForListed(101);
    runtime.handleWebviewMessage({ type: 'listWorkspaceFiles', payload: { requestId: 101 } });
    const rootResp = await rootPromise;
    expect(rootResp.payload.items).toEqual([
      { path: 'src', kind: 'directory' },
      { path: 'README.md', kind: 'file' },
    ]);

    const srcPromise = waitForListed(102);
    runtime.handleWebviewMessage({ type: 'listWorkspaceFiles', payload: { requestId: 102, dirPath: 'src' } });
    const srcResp = await srcPromise;
    expect(srcResp.payload.dirPath).toBe('src');
    expect(srcResp.payload.items).toEqual([{ path: 'src/main.ts', kind: 'file' }]);
  });

  it('支持 showHidden 过滤、子序列模糊搜索、文件内容搜索与媒体/二进制探测', async () => {
    const root = await makeTempDir('halo-ws-content-');
    await mkdir(join(root, 'src'), { recursive: true });
    await mkdir(join(root, 'node_modules', 'dep'), { recursive: true });
    await writeFile(join(root, '.env'), 'SECRET=1\n');
    await writeFile(join(root, 'src', 'UserProfileCard.tsx'), 'export function UserProfileCard() {\n  return "HELLO_NEEDLE_42";\n}\n');
    await writeFile(join(root, 'src', 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    await writeFile(join(root, 'src', 'bin.dat'), Buffer.from([0x89, 0x50, 0x4e, 0x00, 0x01, 0x02]));
    await writeFile(join(root, 'node_modules', 'dep', 'index.js'), 'HELLO_NEEDLE_42\n');

    // showHidden=false 隐藏点文件与 node_modules
    const visibleOnly = await listWorkspaceDirectory(root, '', { showHidden: false });
    expect(visibleOnly.items.map((i) => i.path)).toEqual(['src']);

    // 子序列模糊搜索命中 UserProfileCard.tsx
    const fuzzy = await searchWorkspaceFiles(root, 'upc');
    expect(fuzzy.items.map((i) => i.path)).toContain('src/UserProfileCard.tsx');

    // 内容搜索跳过 node_modules 与二进制，返回精确行号
    const contentRes = await searchWorkspaceContent(root, 'hello_needle_42');
    expect(contentRes.matches).toHaveLength(1);
    expect(contentRes.matches[0]?.path).toBe('src/UserProfileCard.tsx');
    expect(contentRes.matches[0]?.line).toBe(2);
    expect(contentRes.matches[0]?.preview).toContain('HELLO_NEEDLE_42');

    // 媒体/SVG 与二进制检测
    const svgMedia = await readLocalFileForPreview(join(root, 'src', 'logo.svg'));
    expect(svgMedia.kind).toBe('media');
    const svgText = await readLocalFileForPreview(join(root, 'src', 'logo.svg'), { asText: true });
    expect(svgText.kind).toBe('text');
    if (svgText.kind === 'text') {
      expect(svgText.version).toBe(computeContentVersion('<svg xmlns="http://www.w3.org/2000/svg"></svg>'));
    }
    const binPreview = await readLocalFileForPreview(join(root, 'src', 'bin.dat'));
    expect(binPreview.kind).toBe('binary');
  });

  it('WorkspaceFileWatcher 在文件变更时防抖通知目录', async () => {
    const root = await makeTempDir('halo-ws-watch-');
    const events: (readonly string[])[] = [];
    let resolveWatch: (() => void) | undefined;
    const seen = new Promise<void>((resolve) => {
      resolveWatch = resolve;
    });
    const watcher = new WorkspaceFileWatcher({
      debounceMs: 30,
      throttleMs: 30,
      isActive: () => true,
      onChange: (dirs) => {
        events.push(dirs);
        resolveWatch?.();
      },
    });
    cleanups.push(() => watcher.dispose());

    watcher.setWorkspace(root);
    await writeFile(join(root, 'touched.txt'), 'hi');
    await seen;
    expect(events.length).toBeGreaterThanOrEqual(1);
  });

  it('HarnessHostRuntime 支持 searchWorkspaceContent、createLocalFile、renameLocalFile 与乐观并发保存冲突检测', async () => {
    expect(authorizeRemoteMessage('read-only', { type: 'searchWorkspaceContent', payload: { requestId: 1, query: 'abc' } })).toEqual({
      ok: true,
    });
    expect(authorizeRemoteMessage('read-only', { type: 'createLocalFile', payload: { name: 'a.ts' } }).ok).toBe(false);

    const workspace = await makeTempDir('halo-host-ops-');
    const storageRoot = await makeTempDir('halo-host-ops-store-');
    await writeFile(join(workspace, 'note.ts'), 'const greeting = "HALO_SEARCH_TOKEN";\n');

    const posted: HostToWebview[] = [];
    const subscribers = new Set<(msg: HostToWebview) => void>();
    const waitForMsg = <T extends HostToWebview['type']>(
      type: T,
      pred?: (msg: Extract<HostToWebview, { type: T }>) => boolean,
    ) =>
      new Promise<Extract<HostToWebview, { type: T }>>((resolve) => {
        const matches = (m: HostToWebview): m is Extract<HostToWebview, { type: T }> =>
          m.type === type && (!pred || pred(m as Extract<HostToWebview, { type: T }>));
        const existing = posted.find(matches);
        if (existing) {
          resolve(existing);
          return;
        }
        const listener = (m: HostToWebview) => {
          if (matches(m)) {
            subscribers.delete(listener);
            resolve(m);
          }
        };
        subscribers.add(listener);
      });

    const platform: HostPlatform = {
      hostKind: 'vscode',
      extensionVersion: '0.0.0-test',
      storageRoot,
      globalState: new MemoryKVStore(),
      workspaceState: new MemoryKVStore(),
      settings: {
        get: <T,>(_key: string, fallback: T) => fallback,
        update: async () => undefined,
        onDidChange: () => () => undefined,
        getHttpProxy: () => undefined,
      },
      secrets: new MemorySecretStore(),
      workbench: {
        ...noWorkbench,
        readFile: async (p) => {
          try {
            const { readFile } = await import('node:fs/promises');
            return await readFile(p, 'utf8');
          } catch {
            return undefined;
          }
        },
        writeFile: async (p, content) => {
          await writeFile(p, content, 'utf8');
        },
      },
      envLanguage: () => 'zh-cn',
      isWorkspaceTrusted: () => true,
      onDidGrantWorkspaceTrust: () => () => undefined,
      isWindowFocused: () => true,
      workspaceFolders: () => [{ name: 'demo', path: workspace }],
      postToWebview: (msg) => {
        posted.push(msg);
        for (const fn of [...subscribers]) fn(msg);
      },
      isWebviewVisible: () => true,
      focusChatView: async () => undefined,
      openWorkbenchPanel: () => undefined,
      log: () => undefined,
      runtimeLog: () => undefined,
      showLogs: () => undefined,
      openHostSettings: () => undefined,
      onStatusUpdate: () => undefined,
      openExternal: async () => false,
      resolveExternalOrigin: async (origin) => origin,
      writeClipboard: async () => undefined,
      showMessage: async () => undefined,
      pickQuickItem: async () => undefined,
      withCancellableProgress: async (_title, task) => task(() => undefined),
      pickOpenDialog: async () => [],
      openProjectWindow: async () => undefined,
      runInTerminal: async () => undefined,
    };

    const runtime = createHarnessHostRuntime(platform);
    cleanups.push(() => runtime.dispose());

    // 1. 内容搜索
    runtime.handleWebviewMessage({ type: 'searchWorkspaceContent', payload: { requestId: 50, query: 'HALO_SEARCH_TOKEN' } });
    const searchMsg = await waitForMsg('workspaceContentSearched', (m) => m.payload.requestId === 50);
    expect(searchMsg.payload.matches).toHaveLength(1);
    expect(searchMsg.payload.matches[0]?.path).toBe('note.ts');

    // 2. 新建文件 -> 重命名
    runtime.handleWebviewMessage({ type: 'createLocalFile', payload: { name: 'draft.ts' } });
    const createdMsg = await waitForMsg('remoteFileActionDone', (m) => m.payload.action === 'create');
    expect(createdMsg.payload.path).toBe('draft.ts');

    runtime.handleWebviewMessage({ type: 'renameLocalFile', payload: { oldPath: 'draft.ts', newPath: 'renamed.ts' } });
    const renamedMsg = await waitForMsg('remoteFileActionDone', (m) => m.payload.action === 'rename');
    expect(renamedMsg.payload.oldPath).toBe('draft.ts');
    expect(renamedMsg.payload.path).toBe('renamed.ts');

    // 3. 乐观并发冲突检测与强制覆盖
    runtime.handleWebviewMessage({
      type: 'saveWorkspaceFile',
      payload: { path: 'note.ts', content: 'updated', expectedVersion: 'stale-version-hash' },
    });
    const conflictMsg = await waitForMsg('fileSaved', (m) => m.payload.path === 'note.ts' && !m.payload.ok);
    expect(conflictMsg.payload.conflict).toBe(true);

    runtime.handleWebviewMessage({
      type: 'saveWorkspaceFile',
      payload: { path: 'note.ts', content: 'updated', force: true },
    });
    const savedMsg = await waitForMsg('fileSaved', (m) => m.payload.path === 'note.ts' && m.payload.ok);
    expect(savedMsg.payload.version).toBe(computeContentVersion('updated'));
  });
});
