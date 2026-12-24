import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { HostToWebview } from '@harness-deck/shared';
import { CLAUDE_PROFILE } from '../src/backend/profiles.ts';
import type { BackendProfile } from '../src/backend/types.ts';
import { createBackendEnvModule } from '../src/host/modules/backendEnvModule.ts';
import type { HostPlatform } from '../src/host/HostPlatform.ts';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeExec(dir: string, name: string, content: string): Promise<string> {
  const file = join(dir, name);
  await writeFile(file, content, 'utf8');
  await chmod(file, 0o755);
  return file;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function createFakePlatform(storageRoot: string): {
  readonly platform: HostPlatform;
  readonly globalMap: Map<string, unknown>;
} {
  const globalMap = new Map<string, unknown>();
  const settingsMap = new Map<string, unknown>();
  const platform = {
    hostKind: 'vscode',
    extensionVersion: '0.31.0',
    storageRoot,
    globalState: {
      get: <T>(key: string) => globalMap.get(key) as T | undefined,
      update: async (key: string, value: unknown) => {
        if (value === undefined) globalMap.delete(key);
        else globalMap.set(key, value);
      },
    },
    settings: {
      get: <T>(key: string, defaultValue: T) => (settingsMap.has(key) ? (settingsMap.get(key) as T) : defaultValue),
      update: async (key: string, value: unknown) => {
        if (value === undefined) settingsMap.delete(key);
        else settingsMap.set(key, value);
      },
      getHttpProxy: () => undefined,
      onDidChange: () => () => undefined,
    },
    isWorkspaceTrusted: () => true,
  } as unknown as HostPlatform;
  return { platform, globalMap };
}

describe('backendEnvModule 跨安装方式版本切换', () => {
  it.skipIf(process.platform === 'win32')('外部安装（Homebrew/原生）的 Claude Code 可独立托管切换版本并一键恢复系统版本，Antigravity 可拉取官方最新版本', async () => {
    const storageRoot = await makeTempDir('hd-env-storage-');
    const externalBin = await makeTempDir('hd-env-brew-');
    const npmBin = await makeTempDir('hd-env-npm-');
    const fakeHome = await makeTempDir('hd-env-home-');
    await mkdir(join(npmBin, 'lib', 'node_modules'), { recursive: true });

    const externalClaude = await writeExec(externalBin, 'claude', '#!/bin/sh\necho "2.1.311 (Claude Code)"\n');
    await writeExec(npmBin, 'node', '#!/bin/sh\necho v22.22.2\n');
    await writeExec(
      npmBin,
      'npm',
      `#!/bin/sh
case "$1" in
  --version) echo "10.9.7" ;;
  prefix) echo "${npmBin}" ;;
  list) echo '{"dependencies":{}}' ;;
  install)
    prefix=""
    spec=""
    while [ "$#" -gt 0 ]; do
      if [ "$1" = "--prefix" ]; then
        prefix="$2"
        shift 2
        continue
      fi
      spec="$1"
      shift
    done
    ver="\${spec##*@}"
    mkdir -p "$prefix/node_modules/@anthropic-ai/claude-code" "$prefix/node_modules/.bin"
    printf '{"name":"@anthropic-ai/claude-code","version":"%s","bin":{"claude":"cli.js"}}\n' "$ver" > "$prefix/node_modules/@anthropic-ai/claude-code/package.json"
    printf '#!/bin/sh\necho "%s (Claude Code)"\n' "$ver" > "$prefix/node_modules/.bin/claude"
    chmod +x "$prefix/node_modules/.bin/claude"
    ;;
esac
`,
    );

    const antigravityProfile: BackendProfile = {
      id: 'antigravity',
      kind: 'acp',
      name: 'Antigravity',
      command: 'agy',
      args: ['acp'],
      env: {},
    };
    const profiles: readonly BackendProfile[] = [CLAUDE_PROFILE, antigravityProfile];
    const { platform } = createFakePlatform(storageRoot);
    const posted: HostToWebview[] = [];
    const stopped: string[] = [];
    const pushWaiters: Array<() => void> = [];
    const notifyPush = (): void => {
      for (const resolve of pushWaiters.splice(0)) resolve();
    };
    const waitUntil = async (predicate: () => boolean): Promise<void> => {
      while (!predicate()) {
        await new Promise<void>((resolve) => {
          pushWaiters.push(resolve);
        });
      }
    };

    const mod = createBackendEnvModule({
      platform,
      post: (msg) => {
        posted.push(msg);
        notifyPush();
      },
      log: () => undefined,
      runtimeLog: () => undefined,
      processEnv: () => ({ PATH: `${externalBin}:${npmBin}:/usr/bin:/bin`, HOME: fakeHome }),
      getBuiltins: () => profiles,
      getProfiles: () => profiles,
      getWorkspacePath: () => fakeHome,
      getWorkspaceFolders: () => [{ name: 'ws', path: fakeHome }],
      getActive: () => undefined,
      getTargetBackendId: () => 'claude',
      getDefaultBackendId: () => 'claude',
      getManagedBackend: () => undefined,
      getAllManagedForBackend: () => [],
      isBackendRunning: () => false,
      isLastBackendRunning: () => false,
      channelFor: () => ({ mode: 'official' }),
      isAnyClientVisible: () => false,
      pushBackends: notifyPush,
      writeSetting: async () => undefined,
      enqueueBackendTransition: async (task) => task(),
      stopAndDeleteManagedBackend: async (id) => {
        stopped.push(id);
      },
      activateBackend: async () => undefined,
      createManagedEntry: () => {
        throw new Error('unused');
      },
      fetchImpl: async (url) => {
        expect(String(url)).toContain('/manifests/');
        return new Response(JSON.stringify({ version: '1.6.4', url: 'https://example.com/agy.tar.gz', sha512: 'abc' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    await mod.checkAvailability();
    const before = mod.buildBackendsState().items.find((b) => b.id === 'claude');
    expect(before?.available).toBe(true);
    expect(before?.version).toBe('2.1.311');
    expect(before?.npmOwned).toBe(false);
    expect(before?.managedVersion).toBeUndefined();
    expect(mod.getManagedExecutable('claude')).toBeUndefined();

    // 切换版本：因非 npm 全局安装，自动安装到 Halo 独立托管目录，不改动外部二进制
    mod.handleMessage({ type: 'installBackend', payload: { id: 'claude', version: '2.1.357' } });
    await waitUntil(() => mod.buildBackendsState().items.find((b) => b.id === 'claude')?.managedVersion === true && !mod.isBusy('claude'));

    const switched = mod.buildBackendsState().items.find((b) => b.id === 'claude');
    expect(switched?.version).toBe('2.1.357');
    expect(switched?.managedVersion).toBe(true);
    expect(mod.getManagedExecutable('claude')).toBe(
      join(storageRoot, 'runtime', 'backends', 'claude', 'node_modules', '.bin', 'claude'),
    );
    expect(stopped).toContain('claude');
    // 原外部二进制完好无损
    expect((await stat(externalClaude)).isFile()).toBe(true);

    // 一键恢复系统版本
    mod.handleMessage({ type: 'resetBackendManagedVersion', payload: { id: 'claude' } });
    await waitUntil(() => mod.buildBackendsState().items.find((b) => b.id === 'claude')?.managedVersion === undefined && !mod.isBusy('claude'));

    const restored = mod.buildBackendsState().items.find((b) => b.id === 'claude');
    expect(restored?.available).toBe(true);
    expect(restored?.version).toBe('2.1.311');
    expect(restored?.managedVersion).toBeUndefined();
    expect(mod.getManagedExecutable('claude')).toBeUndefined();

    // Antigravity 通过官方发布清单拉取最新版本
    mod.handleMessage({ type: 'fetchBackendVersions', payload: { id: 'antigravity' } });
    await waitUntil(() => (mod.buildBackendsState().items.find((b) => b.id === 'antigravity')?.versions?.length ?? 0) > 0);
    expect(mod.buildBackendsState().items.find((b) => b.id === 'antigravity')?.versions).toEqual(['1.6.4']);
  });
});
