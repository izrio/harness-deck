import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { HostToWebview } from '@harness-deck/shared';
import { createHarnessHostRuntime } from '../src/host/HarnessHostRuntime.ts';
import type { HostPlatform, KeyValueStore, SecretStore } from '../src/host/HostPlatform.ts';
import { authorizeRemoteMessage } from '../src/remote/ScopeGuard.ts';
import { noWorkbench } from '../src/vm/workbench.ts';
import { listWorkspaceDirectory, searchWorkspaceFiles } from '../src/workbench/workspaceFiles.ts';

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
});
