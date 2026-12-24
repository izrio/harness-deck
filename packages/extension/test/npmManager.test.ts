import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  antigravityManifestPlatform,
  checkNpmOwnership,
  detectNodeEnv,
  envWithExtraPath,
  fetchAntigravityLatestVersion,
  fetchNpmVersions,
  installManagedNpmPackage,
  installNpmPackage,
  isPathInside,
  isValidNpmVersion,
  listNpmGlobalPackages,
  npmGlobalModulesRoot,
  parseManagedBackendVersions,
  parseNpmGlobalList,
  parseNpmVersionsOutput,
  removeManagedNpmPackage,
  uninstallNpmPackage,
} from '../src/backend/npmManager.ts';
import { DSH_PROFILE, inferNpmPackageFromHint, npmPackageFor, npmPackageForProfile, profileView } from '../src/backend/profiles.ts';

const tempDirs: string[] = [];

async function makeTempBinDir(scripts: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'hd-npm-test-'));
  tempDirs.push(dir);
  for (const [name, content] of Object.entries(scripts)) {
    const file = join(dir, name);
    await writeFile(file, content, 'utf8');
    await chmod(file, 0o755);
  }
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('npmManager 纯函数', () => {
  it('校验 npm 版本号格式并拒绝非法参数', () => {
    expect(isValidNpmVersion('0.2.2-alpha.3')).toBe(true);
    expect(isValidNpmVersion('1.0.0')).toBe(true);
    expect(isValidNpmVersion('latest')).toBe(true);
    expect(isValidNpmVersion('--registry=http://evil')).toBe(false);
    expect(isValidNpmVersion('1.0.0 && rm -rf /')).toBe(false);
    expect(isValidNpmVersion('')).toBe(false);
    expect(isValidNpmVersion('../x')).toBe(false);
  });

  it('解析 npm list -g --depth=0 --json 输出', () => {
    expect(
      parseNpmGlobalList(
        JSON.stringify({
          dependencies: {
            '@deepseek-ai/dsh': { version: '0.2.2-alpha.3' },
            '@tencent-ai/codebuddy-code': { version: '2.181.0' },
            broken: {},
          },
        }),
      ),
    ).toEqual({
      '@deepseek-ai/dsh': '0.2.2-alpha.3',
      '@tencent-ai/codebuddy-code': '2.181.0',
    });
    expect(parseNpmGlobalList('not-json')).toEqual({});
  });

  it('解析 npm view versions 输出并倒序去重（自动过滤平台后缀子版本）', () => {
    expect(parseNpmVersionsOutput('["0.1.0","0.2.0","0.2.0","0.3.0-rc.1"]')).toEqual(['0.3.0-rc.1', '0.2.0', '0.1.0']);
    expect(
      parseNpmVersionsOutput(
        '["0.180.0","0.180.0-linux-x64","0.180.0-darwin-arm64","0.181.0-alpha.6","0.181.0-alpha.6-win32-x64"]',
      ),
    ).toEqual(['0.181.0-alpha.6', '0.180.0']);
    expect(parseNpmVersionsOutput('"1.0.0"')).toEqual(['1.0.0']);
    expect(parseNpmVersionsOutput('')).toEqual([]);
  });

  it('从自定义 ACP 安装提示提取 npm 包名', () => {
    expect(inferNpmPackageFromHint('npm install -g @google/gemini-cli')).toBe('@google/gemini-cli');
    expect(inferNpmPackageFromHint('npm i -g @zed-industries/claude-code-acp@0.12.0')).toBe('@zed-industries/claude-code-acp');
    expect(inferNpmPackageFromHint('pnpm add -g opencode-ai')).toBe('opencode-ai');
    expect(inferNpmPackageFromHint('npx -y @foo/my-agent@latest')).toBe('@foo/my-agent');
    expect(inferNpmPackageFromHint('brew install foo')).toBeUndefined();
    expect(
      npmPackageForProfile({
        id: 'gemini',
        kind: 'acp',
        name: 'Gemini',
        command: 'gemini',
        args: ['--acp'],
        env: {},
        installHint: '运行 npm install -g @google/gemini-cli 安装。',
      }),
    ).toBe('@google/gemini-cli');
  });

  it('补充 PATH 目录时不重复添加', () => {
    const updated = envWithExtraPath({ PATH: '/usr/bin:/bin' }, '/opt/npm/bin', 'linux');
    expect(updated.PATH).toBe('/opt/npm/bin:/usr/bin:/bin');
    expect(envWithExtraPath(updated, '/opt/npm/bin', 'linux').PATH).toBe('/opt/npm/bin:/usr/bin:/bin');

    const win = envWithExtraPath({ Path: 'C:\\Windows\\System32;C:\\npm' }, 'c:\\npm', 'win32');
    expect(win.Path).toBe('C:\\Windows\\System32;C:\\npm');
  });

  it('profileView 附带 npmPackage 和版本、繁忙状态', () => {
    expect(npmPackageFor('dsh')).toBe('@deepseek-ai/dsh');
    expect(npmPackageFor('custom')).toBeUndefined();
    expect(
      profileView(DSH_PROFILE, {
        available: true,
        version: '0.2.2-alpha.3',
        versions: ['0.2.2-alpha.3', '0.2.1'],
        busy: 'switching',
      }),
    ).toMatchObject({
      id: 'dsh',
      available: true,
      version: '0.2.2-alpha.3',
      npmPackage: '@deepseek-ai/dsh',
      versions: ['0.2.2-alpha.3', '0.2.1'],
      busy: 'switching',
    });
  });
});

describe('Node / npm 探测与包管理执行', () => {
  it('PATH 中没有 node 和 npm 时返回未安装状态', async () => {
    const emptyDir = await makeTempBinDir({});
    const res = await detectNodeEnv({ env: { PATH: emptyDir }, platform: 'linux' });
    expect(res.state).toEqual({ checked: true, hasNode: false, hasNpm: false });
    expect(res.npmCommand).toBeUndefined();
  });

  it('PATH 中只有 node 没有 npm 时准确区分', async () => {
    const dir = await makeTempBinDir({
      node: '#!/bin/sh\necho v22.22.2\n',
    });
    const res = await detectNodeEnv({ env: { PATH: dir }, platform: 'linux' });
    expect(res.state).toEqual({
      checked: true,
      hasNode: true,
      hasNpm: false,
      nodeVersion: 'v22.22.2',
    });
  });

  it('存在 node 和 npm 时读出版本号、全局包和可用版本，并执行安装/卸载', async () => {
    const logFile = join(await makeTempBinDir({}), 'npm-calls.log');
    const dir = await makeTempBinDir({
      node: '#!/bin/sh\necho v22.22.2\n',
      npm: `#!/bin/sh
echo "$@" >> "${logFile}"
case "$1" in
  --version) echo "10.9.2" ;;
  prefix) echo "/opt/npm-global" ;;
  list) echo '{"dependencies":{"@deepseek-ai/dsh":{"version":"0.2.1"}}}' ;;
  view) echo '["0.2.0","0.2.1","0.2.2"]' ;;
  install) echo "added 1 package" ;;
  uninstall) echo "removed 1 package" ;;
esac
`,
    });

    const detected = await detectNodeEnv({ env: { PATH: dir }, platform: 'linux' });
    expect(detected.state).toEqual({
      checked: true,
      hasNode: true,
      hasNpm: true,
      nodeVersion: 'v22.22.2',
      npmVersion: '10.9.2',
    });
    expect(detected.npmGlobalBin).toBe('/opt/npm-global/bin');

    const npmCmd = detected.npmCommand!;
    expect(await listNpmGlobalPackages(npmCmd, { PATH: dir }, 'linux')).toEqual({
      '@deepseek-ai/dsh': '0.2.1',
    });
    expect(await fetchNpmVersions(npmCmd, '@deepseek-ai/dsh', { PATH: dir }, 'linux')).toEqual(['0.2.2', '0.2.1', '0.2.0']);
    const calls = (await readFile(logFile, 'utf8')).trim().split('\n');
    expect(calls).toContain('view @deepseek-ai/dsh versions --json --fetch-retries=0 --fetch-timeout=8000');

    const logs: string[] = [];
    const installRes = await installNpmPackage(npmCmd, '@deepseek-ai/dsh', '0.2.2', { PATH: dir }, 'linux', (l) => logs.push(l));
    expect(installRes).toEqual({ ok: true });
    expect(logs.some((l) => l.includes('npm install -g @deepseek-ai/dsh@0.2.2'))).toBe(true);

    const badRes = await installNpmPackage(npmCmd, '@deepseek-ai/dsh', '--evil', { PATH: dir }, 'linux');
    expect(badRes.ok).toBe(false);

    const uninstallRes = await uninstallNpmPackage(npmCmd, '@deepseek-ai/dsh', { PATH: dir }, 'linux', (l) => logs.push(l));
    expect(uninstallRes).toEqual({ ok: true });
  });

  it('npm view 输出不是合法 JSON 时给出可读错误', async () => {
    const dir = await makeTempBinDir({
      npm: '#!/bin/sh\necho "npm notice something unrelated"\n',
    });
    await expect(fetchNpmVersions(join(dir, 'npm'), '@deepseek-ai/dsh', { PATH: dir }, 'linux')).rejects.toThrow(
      /不是合法 JSON.*npm notice something unrelated/u,
    );
  });
});

describe('npm 安装归属', () => {
  it('识别 npm 全局目录', () => {
    expect(npmGlobalModulesRoot('/usr/local/bin', 'linux')).toBe('/usr/local/lib/node_modules');
    expect(npmGlobalModulesRoot('/opt/npm-global/bin/', 'linux')).toBe('/opt/npm-global/lib/node_modules');
    expect(npmGlobalModulesRoot('C:\\Users\\me\\AppData\\Roaming\\npm', 'win32')).toBe(
      'C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules',
    );
  });

  it('判断路径是否在目录内（分隔符与大小写）', () => {
    expect(isPathInside('/usr/local/lib/node_modules/x/bin.js', '/usr/local/lib/node_modules', 'linux')).toBe(true);
    expect(isPathInside('/opt/homebrew/Cellar/x/bin', '/usr/local/lib/node_modules', 'linux')).toBe(false);
    expect(
      isPathInside('C:\\Users\\Me\\npm\\node_modules\\x\\bin.cmd', 'c:\\users\\me\\npm\\node_modules', 'win32'),
    ).toBe(true);
  });

  it('npm list 里有包时视为 npm 安装', async () => {
    expect(
      await checkNpmOwnership({
        packageName: '@deepseek-ai/dsh',
        installedPackages: { '@deepseek-ai/dsh': '0.2.1' },
      }),
    ).toBe(true);
  });

  it('可执行文件真实路径在 npm node_modules 下时视为 npm 安装', async () => {
    const prefix = await mkdtemp(join(tmpdir(), 'hd-npm-prefix-'));
    tempDirs.push(prefix);
    const exeDir = join(prefix, 'lib', 'node_modules', '@deepseek-ai', 'dsh');
    await mkdir(exeDir, { recursive: true });
    const exe = join(exeDir, 'bin.js');
    await writeFile(exe, '');
    expect(
      await checkNpmOwnership({
        packageName: '@deepseek-ai/dsh',
        installedPackages: {},
        executable: exe,
        npmGlobalBin: join(prefix, 'bin'),
        platform: 'linux',
      }),
    ).toBe(true);
  });

  it('Homebrew 安装不被当成 npm 所有（即使 npm 全局里存在旧副本）', async () => {
    const brew = await makeTempBinDir({ claude: '#!/bin/sh\nexit 0\n' });
    const npmPrefix = await mkdtemp(join(tmpdir(), 'hd-npm-prefix-'));
    tempDirs.push(npmPrefix);
    await mkdir(join(npmPrefix, 'bin'), { recursive: true });
    expect(
      await checkNpmOwnership({
        packageName: '@anthropic-ai/claude-code',
        installedPackages: { '@anthropic-ai/claude-code': '1.0.0' },
        executable: join(brew, 'claude'),
        npmGlobalBin: join(npmPrefix, 'bin'),
        platform: 'linux',
      }),
    ).toBe(false);
  });

  it('Windows 上位于 npm 全局目录的 .cmd shim 视为 npm 所有', async () => {
    const npmPrefix = await mkdtemp(join(tmpdir(), 'hd-npm-win-'));
    tempDirs.push(npmPrefix);
    const shim = join(npmPrefix, 'claude.cmd');
    await writeFile(shim, '@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n)\r\n', 'utf8');
    expect(
      await checkNpmOwnership({
        packageName: '@anthropic-ai/claude-code',
        installedPackages: {},
        executable: shim,
        npmGlobalBin: npmPrefix,
        platform: 'win32',
      }),
    ).toBe(true);
  });
});

describe('Halo 独立托管版本安装与 Antigravity 清单探测', () => {
  it('解析托管版本记录并在 WSL 下剔除 Windows 挂载路径', () => {
    const parsed = parseManagedBackendVersions(
      {
        claude: {
          executable: '/home/me/.storage/runtime/backends/claude/node_modules/.bin/claude',
          version: '2.1.357',
          npmPackage: '@anthropic-ai/claude-code',
          installDir: '/home/me/.storage/runtime/backends/claude',
        },
        badWsl: {
          executable: '/mnt/c/Users/me/claude.cmd',
          version: '2.1.0',
          npmPackage: '@anthropic-ai/claude-code',
          installDir: '/mnt/c/Users/me',
        },
      },
      { platform: 'linux', isWsl: true },
    );
    expect(Object.keys(parsed)).toEqual(['claude']);
    expect(parsed.claude?.version).toBe('2.1.357');
  });

  it('通过 --prefix 在独立目录安装指定版本并定位可执行文件，卸载后清理干净', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'hd-managed-storage-'));
    tempDirs.push(storageRoot);
    const binDir = await makeTempBinDir({
      npm: `#!/bin/sh
# 模拟 npm install --prefix <dir> --no-audit --no-fund @anthropic-ai/claude-code@2.1.357
prefix=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--prefix" ]; then
    prefix="$2"
    shift 2
    continue
  fi
  shift
done
mkdir -p "$prefix/node_modules/@anthropic-ai/claude-code" "$prefix/node_modules/.bin"
printf '{"name":"@anthropic-ai/claude-code","version":"2.1.357","bin":{"claude":"cli.js"}}\n' > "$prefix/node_modules/@anthropic-ai/claude-code/package.json"
printf '#!/bin/sh\necho 2.1.357\n' > "$prefix/node_modules/.bin/claude"
chmod +x "$prefix/node_modules/.bin/claude"
`,
    });

    const res = await installManagedNpmPackage({
      npmCommand: join(binDir, 'npm'),
      storageRoot,
      backendId: 'claude',
      pkg: '@anthropic-ai/claude-code',
      version: '2.1.357',
      preferredBinNames: ['claude'],
      env: { PATH: `${binDir}:/usr/bin:/bin` },
      platform: 'linux',
    });
    expect(res.ok).toBe(true);
    expect(res.record?.version).toBe('2.1.357');
    expect(res.record?.executable).toBe(join(storageRoot, 'runtime', 'backends', 'claude', 'node_modules', '.bin', 'claude'));

    await removeManagedNpmPackage(res.record!.installDir);
  });

  it('从 Antigravity 官方发布清单读取最新版本', async () => {
    expect(antigravityManifestPlatform('linux', 'x64')).toBe('linux_amd64');
    expect(antigravityManifestPlatform('darwin', 'arm64')).toBe('darwin_arm64');
    expect(antigravityManifestPlatform('win32', 'x64')).toBe('windows_amd64');

    const fakeFetch: typeof fetch = async (url) => {
      expect(String(url)).toContain('/manifests/linux_amd64.json');
      return new Response(JSON.stringify({ version: '1.6.4', url: 'https://example.com/agy.tar.gz', sha512: 'abc' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const versions = await fetchAntigravityLatestVersion({ fetchImpl: fakeFetch, platform: 'linux', arch: 'x64' });
    expect(versions).toEqual(['1.6.4']);
  });
});
