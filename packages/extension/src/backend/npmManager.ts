/**
 * 系统 Node.js / npm 环境探测，以及通过 npm 安装、卸载、切换底层版本。
 * 不依赖 vscode API，便于单元测试和跨平台复用（Windows 上自动通过 spawnSpec 调 npm.cmd）。
 */
import { execFile, spawn } from 'node:child_process';
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { NodeEnvState } from '@harness-deck/shared';
import { describeFetchError } from '../providers/proxyFetch.ts';
import { locateExecutable, verifyExecutableFile } from '../runtime/locate.ts';
import { LineSplitter, spawnSpec, stopRuntime, trackChild } from '../runtime/launch.ts';
import { parseVersion } from '../runtime/version.ts';
import { isWslEnvironment, isWslWindowsPath } from '../runtime/wsl.ts';

const NPM_VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,99}$/u;
const PLATFORM_SUBVERSION_RE = /-(?:darwin|linux|win32)-(?:arm64|x64|ia32)(?:-(?:gnu|musl|msvc))?$/iu;
const MAX_RETURNED_VERSIONS = 80;
const ANTIGRAVITY_MANIFEST_BASE = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests';

export const MANAGED_BACKEND_VERSIONS_KEY = 'harnessDeck.managedBackendVersions';

export interface ManagedBackendVersionRecord {
  readonly executable: string;
  readonly version: string;
  readonly npmPackage: string;
  readonly installDir: string;
}

export interface ManagedNpmInstallResult {
  readonly ok: boolean;
  readonly message?: string;
  readonly record?: ManagedBackendVersionRecord;
}

export interface NodeEnvDetection {
  readonly state: NodeEnvState;
  readonly nodeCommand?: string;
  readonly npmCommand?: string;
  readonly npmGlobalBin?: string;
}

export interface NpmCommandResult {
  readonly ok: boolean;
  readonly message?: string;
}

/** 校验传入 `npm install -g <pkg>@<version>` 的版本号或 dist-tag，防止参数注入。 */
export function isValidNpmVersion(version: string): boolean {
  return NPM_VERSION_RE.test(version);
}

/** 解析 `npm list -g --depth=0 --json` 的输出，返回 `包名 -> 版本号`。 */
export function parseNpmGlobalList(stdout: string): Record<string, string> {
  try {
    const parsed = JSON.parse(stdout) as { dependencies?: Record<string, { version?: unknown }> };
    const deps = parsed?.dependencies;
    if (!deps || typeof deps !== 'object') return {};
    const versions: Record<string, string> = {};
    for (const [pkg, info] of Object.entries(deps)) {
      if (typeof info?.version === 'string' && info.version.trim()) {
        versions[pkg] = info.version.trim();
      }
    }
    return versions;
  } catch {
    return {};
  }
}

/** 解析 `npm view <pkg> versions --json` 的输出，返回从新到旧去重后的版本列表。 */
export function parseNpmVersionsOutput(stdout: string): string[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  const parsed: unknown = JSON.parse(trimmed);
  const raw = typeof parsed === 'string' ? [parsed] : Array.isArray(parsed) ? parsed : [];
  const valid = raw.filter((item): item is string => typeof item === 'string' && isValidNpmVersion(item));
  const unique = [...new Set(valid)];
  // 如 @openai/codex 会为每个版本额外发布 6 个平台后缀子版本（-linux-x64 等）；存在通用版本时自动滤除平台后缀项。
  const generic = unique.filter((ver) => !PLATFORM_SUBVERSION_RE.test(ver));
  const effective = generic.length > 0 ? generic : unique;
  return effective.reverse().slice(0, MAX_RETURNED_VERSIONS);
}

/** 校验并解析 globalState 中保存的 Halo 独立托管版本记录（WSL 下自动剔除 Windows 挂载路径）。 */
export function parseManagedBackendVersions(
  raw: unknown,
  options?: {
    readonly platform?: NodeJS.Platform;
    readonly isWsl?: boolean;
    readonly wslMountRoots?: readonly string[];
  },
): Record<string, ManagedBackendVersionRecord> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const platform = options?.platform ?? process.platform;
  const inWsl = platform === 'linux' && (options?.isWsl ?? isWslEnvironment());
  const out: Record<string, ManagedBackendVersionRecord> = {};
  for (const [id, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!id.trim() || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    const executable = typeof obj.executable === 'string' ? obj.executable.trim() : '';
    const version = typeof obj.version === 'string' ? obj.version.trim() : '';
    const npmPackage = typeof obj.npmPackage === 'string' ? obj.npmPackage.trim() : '';
    const installDir = typeof obj.installDir === 'string' ? obj.installDir.trim() : '';
    if (!executable || !version || !npmPackage || !installDir) continue;
    if (inWsl && (isWslWindowsPath(executable, options?.wslMountRoots) || isWslWindowsPath(installDir, options?.wslMountRoots))) {
      continue;
    }
    out[id] = { executable, version, npmPackage, installDir };
  }
  return out;
}

/** 计算 Halo 独立托管某底层版本所使用的隔离安装目录。 */
export function managedBackendDir(storageRoot: string, backendId: string): string {
  const safeId = backendId.replace(/[^a-zA-Z0-9._-]+/gu, '_') || 'backend';
  return join(storageRoot, 'runtime', 'backends', safeId);
}

/** 在 Halo 独立托管目录中定位 npm 包安装的可执行文件并读取实际解析到的版本号。 */
export async function resolveManagedNpmBin(
  installDir: string,
  pkg: string,
  preferredBinNames: readonly string[],
  platform: NodeJS.Platform = process.platform,
): Promise<{ readonly executable: string; readonly version?: string } | undefined> {
  const pkgJsonPath = join(installDir, 'node_modules', ...pkg.split('/'), 'package.json');
  let installedVersion: string | undefined;
  const candidateNames: string[] = [...preferredBinNames];
  try {
    const raw = await readFile(pkgJsonPath, 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown; bin?: unknown };
    if (typeof parsed.version === 'string' && parsed.version.trim()) {
      installedVersion = parsed.version.trim();
    }
    if (typeof parsed.bin === 'string') {
      const unscoped = pkg.includes('/') ? pkg.slice(pkg.indexOf('/') + 1) : pkg;
      if (unscoped && !candidateNames.includes(unscoped)) candidateNames.push(unscoped);
    } else if (parsed.bin && typeof parsed.bin === 'object' && !Array.isArray(parsed.bin)) {
      for (const binKey of Object.keys(parsed.bin as Record<string, unknown>)) {
        if (binKey && !candidateNames.includes(binKey)) candidateNames.push(binKey);
      }
    }
  } catch {
    // 忽略读取 package.json 失败，继续按 preferredBinNames 查找 .bin
  }

  const binDir = join(installDir, 'node_modules', '.bin');
  const extensions = platform === 'win32' ? ['.cmd', '.exe', '.bat', '.ps1', ''] : [''];
  for (const name of candidateNames) {
    for (const ext of extensions) {
      const candidate = join(binDir, `${name}${ext}`);
      const verified = await verifyExecutableFile(candidate, platform);
      if (verified) {
        return {
          executable: verified.command,
          ...(installedVersion ? { version: installedVersion } : {}),
        };
      }
    }
  }
  return undefined;
}

/** 在环境变量的 PATH 里补充一个目录（例如 npm 全局 bin），避免重复添加。 */
export function envWithExtraPath(
  env: Readonly<Record<string, string | undefined>>,
  extraDir: string | undefined,
  platform: NodeJS.Platform = process.platform,
): Record<string, string | undefined> {
  const dir = extraDir?.trim();
  if (!dir) return { ...env };
  const sep = platform === 'win32' ? ';' : ':';
  const key = platform === 'win32' && env.Path !== undefined && env.PATH === undefined ? 'Path' : 'PATH';
  const current = env.PATH ?? env.Path ?? '';
  const parts = current.split(sep).filter(Boolean);
  const exists = parts.some((entry) => (platform === 'win32' ? entry.toLowerCase() === dir.toLowerCase() : entry === dir));
  if (exists) return { ...env };
  return { ...env, [key]: [dir, ...parts].join(sep) };
}

/** npm 全局包的实际安装目录：POSIX 为 `<prefix>/lib/node_modules`，Windows 为 `<prefix>/node_modules`。 */
export function npmGlobalModulesRoot(
  npmGlobalBin: string | undefined,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (!npmGlobalBin) return undefined;
  const trimmed = npmGlobalBin.replace(/[\\/]+$/u, '');
  if (platform === 'win32') return `${trimmed}\\node_modules`;
  const prefix = trimmed.endsWith('/bin') ? trimmed.slice(0, -4) : trimmed;
  return `${prefix}/lib/node_modules`;
}

/** 判断 child 是否等于 parent 或位于其目录内（跨平台，Windows 忽略大小写）。 */
export function isPathInside(
  child: string,
  parent: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const normalize = (value: string): string => {
    const slashed = value.replace(/\\/gu, '/').replace(/\/+$/u, '');
    return platform === 'win32' ? slashed.toLowerCase() : slashed;
  };
  const target = normalize(child);
  const root = normalize(parent);
  return target === root || target.startsWith(`${root}/`);
}

export interface NpmOwnershipInput {
  /** 当前解析到的可执行文件路径（可能是指向 node_modules 的软链接）。 */
  readonly executable?: string;
  /** `npm prefix -g` 对应的 bin 目录。 */
  readonly npmGlobalBin?: string;
  readonly packageName: string;
  /** `npm list -g --depth=0 --json` 的结果。 */
  readonly installedPackages: Readonly<Record<string, string>>;
  readonly platform?: NodeJS.Platform;
}

/**
 * 解析 Windows npm `.cmd` / `.ps1` shim 指向的脚本路径；若无法解析返回 undefined。
 */
async function resolveWindowsShimTarget(executable: string): Promise<string | undefined> {
  if (!/\.(?:cmd|ps1)$/iu.test(executable)) return undefined;
  try {
    const content = await readFile(executable, 'utf8');
    // npm 生成的 shim 包含类似 `"%dp0%\node_modules\..."` 或 `"$basedir/node_modules/..."`
    const match = /(?:"|%dp0%|~dp0|\$basedir)[\\/]+(node_modules[\\/][^"'\r\n]+)/iu.exec(content);
    if (!match?.[1]) return undefined;
    return resolve(dirname(executable), match[1].replace(/[\\/]+/gu, '/'));
  } catch {
    return undefined;
  }
}

/**
 * 这个底层是否由当前 npm 安装：
 * - 若已知当前生效的可执行文件路径（`executable`）与 `npmGlobalBin`，优先以实际可执行文件位置为准：
 *   避免 PATH 中优先命中 Homebrew / mise / Volta 时，仅因 npm 全局里曾装过旧副本就误覆盖。
 * - Windows 的 `.cmd`/`.ps1` shim 位于 `<prefix>` 下且内部指向 `<prefix>\node_modules`，兼容这两种位置。
 * - 尚未定位到可执行文件时，退回检查 `npm list -g` 结果。
 */
export async function checkNpmOwnership(input: NpmOwnershipInput): Promise<boolean> {
  const platform = input.platform ?? process.platform;
  const root = npmGlobalModulesRoot(input.npmGlobalBin, platform);
  const executable = input.executable;
  if (executable && root) {
    const [real, realRoot, realGlobalBin] = await Promise.all([
      realpath(executable).catch(() => executable),
      realpath(root).catch(() => root),
      input.npmGlobalBin ? realpath(input.npmGlobalBin).catch(() => input.npmGlobalBin) : Promise.resolve(undefined),
    ]);
    if (isPathInside(real, root, platform) || isPathInside(real, realRoot, platform)) return true;
    if (platform === 'win32') {
      const shimTarget = await resolveWindowsShimTarget(real);
      if (shimTarget && (isPathInside(shimTarget, root, platform) || isPathInside(shimTarget, realRoot, platform))) {
        return true;
      }
      if (input.npmGlobalBin && isPathInside(real, input.npmGlobalBin, platform)) return true;
      if (realGlobalBin && isPathInside(real, realGlobalBin, platform)) return true;
    }
    return false;
  }
  return Object.prototype.hasOwnProperty.call(input.installedPackages, input.packageName);
}

interface ExecResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: Error;
  readonly timedOut?: boolean;
}

function runCommand(
  command: string,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  timeoutMs: number,
  cwd?: string,
): Promise<ExecResult> {
  const spec = spawnSpec(command, args, platform, env);
  return new Promise((resolve) => {
    execFile(
      spec.file,
      spec.args,
      {
        env: env as NodeJS.ProcessEnv,
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
        ...(cwd ? { cwd } : {}),
        ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      },
      (error, stdout, stderr) => {
        const exitCode = error && 'code' in error && typeof error.code === 'number' ? error.code : error ? 1 : 0;
        resolve({
          code: exitCode,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          ...(error ? { error } : {}),
          ...(error?.killed === true ? { timedOut: true } : {}),
        });
      },
    );
  });
}

function runStreamingCommand(
  command: string,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  timeoutMs: number,
  label: string,
  onLog?: (line: string, stream: 'stdout' | 'stderr') => void,
): Promise<NpmCommandResult> {
  const spec = spawnSpec(command, args, platform, env);
  return new Promise((resolve) => {
    let settled = false;
    const child = spawn(spec.file, spec.args, {
      env: { ...env, NO_COLOR: '1' } as NodeJS.ProcessEnv,
      // 切到 home 执行安装/更新命令，避免项目目录的 .npmrc 或临时文件影响全局工具安装。
      cwd: homedir(),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: platform !== 'win32',
      windowsHide: true,
      ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    trackChild(child);

    const tail: string[] = [];
    const recordLine = (raw: string, stream: 'stdout' | 'stderr') => {
      const line = raw.trimEnd();
      if (!line) return;
      tail.push(line);
      if (tail.length > 20) tail.shift();
      onLog?.(line, stream);
    };
    const stdout = new LineSplitter((line) => recordLine(line, 'stdout'));
    const stderr = new LineSplitter((line) => recordLine(line, 'stderr'));

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      void stopRuntime(child, 2_000);
      resolve({ ok: false, message: `${label} timed out` });
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, message: error.message });
    });
    child.once('exit', (code) => {
      stdout.flush();
      stderr.flush();
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve({ ok: true });
      else resolve({ ok: false, message: tail.slice(-5).join('\n') || `${label} exited with code ${String(code)}` });
    });
  });
}

/** 探测本机是否存在 `node` 和 `npm`，并获取版本号与 npm 全局可执行目录。 */
export async function detectNodeEnv(options: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly isWsl?: boolean;
  readonly wslMountRoots?: readonly string[];
}): Promise<NodeEnvDetection> {
  const platform = options.platform ?? process.platform;
  const inWsl = platform === 'linux' && (options.isWsl ?? isWslEnvironment(options.env));
  const locateOpts = {
    env: options.env,
    platform,
    ...(options.isWsl !== undefined ? { isWsl: options.isWsl } : {}),
    ...(options.wslMountRoots !== undefined ? { wslMountRoots: options.wslMountRoots } : {}),
  };
  const [nodeLoc, npmLoc] = await Promise.all([
    locateExecutable('node', locateOpts),
    locateExecutable('npm', locateOpts),
  ]);

  let hasNode = nodeLoc.kind === 'found';
  let nodeVersion: string | undefined;
  if (nodeLoc.kind === 'found') {
    const res = await runCommand(nodeLoc.command, ['--version'], options.env, platform, 5_000);
    if (res.code === 0 && res.stdout.trim()) nodeVersion = res.stdout.trim();
    else if (res.error) hasNode = false;
  }

  let hasNpm = npmLoc.kind === 'found';
  let npmVersion: string | undefined;
  let npmGlobalBin: string | undefined;
  if (npmLoc.kind === 'found') {
    const [verRes, prefixRes] = await Promise.all([
      runCommand(npmLoc.command, ['--version'], options.env, platform, 5_000, homedir()),
      runCommand(npmLoc.command, ['prefix', '-g'], options.env, platform, 5_000, homedir()),
    ]);
    if (verRes.code === 0 && verRes.stdout.trim()) npmVersion = verRes.stdout.trim();
    else if (verRes.error) hasNpm = false;
    if (prefixRes.code === 0 && prefixRes.stdout.trim()) {
      const prefix = prefixRes.stdout.trim();
      const candidateBin = platform === 'win32' ? prefix : join(prefix, 'bin');
      if (!inWsl || !isWslWindowsPath(candidateBin, options.wslMountRoots)) {
        npmGlobalBin = candidateBin;
      }
    }
  }

  return {
    state: {
      checked: true,
      hasNode,
      hasNpm,
      ...(nodeVersion ? { nodeVersion } : {}),
      ...(npmVersion ? { npmVersion } : {}),
    },
    ...(hasNode && nodeLoc.kind === 'found' ? { nodeCommand: nodeLoc.command } : {}),
    ...(hasNpm && npmLoc.kind === 'found' ? { npmCommand: npmLoc.command } : {}),
    ...(npmGlobalBin ? { npmGlobalBin } : {}),
  };
}

/** 读取 `npm list -g --depth=0 --json` 中已安装的全局包版本。 */
export async function listNpmGlobalPackages(
  npmCommand: string,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): Promise<Record<string, string>> {
  const res = await runCommand(npmCommand, ['list', '-g', '--depth=0', '--json'], env, platform, 10_000, homedir());
  if (!res.stdout.trim()) return {};
  return parseNpmGlobalList(res.stdout);
}

/** 查询 npm registry 上某个包的可安装版本列表（从新到旧）。 */
export async function fetchNpmVersions(
  npmCommand: string,
  pkg: string,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): Promise<string[]> {
  const timeoutMs = 20_000;
  // 让 npm 自己快速失败并打印真实错误码，而不是在内置重试里耗到被外层 kill（那时 stderr 往往为空）。
  const res = await runCommand(
    npmCommand,
    ['view', pkg, 'versions', '--json', '--fetch-retries=0', '--fetch-timeout=8000'],
    env,
    platform,
    timeoutMs,
    homedir(),
  );
  if (res.timedOut) {
    throw new Error(`npm view 超时（${String(timeoutMs)}ms），请检查网络、代理或 registry 配置`);
  }
  if (res.code !== 0) {
    throw new Error(res.stderr.trim() || res.error?.message || `npm view failed (${String(res.code)})`);
  }
  try {
    return parseNpmVersionsOutput(res.stdout);
  } catch (error) {
    const snippet = res.stdout.trim().slice(0, 200).replace(/\s+/gu, ' ');
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`npm view 输出不是合法 JSON${snippet ? `：${snippet}` : ''}（${detail}）`);
  }
}

/** 通过 `npm install -g <pkg>[@<version>]` 安装或切换版本。 */
export async function installNpmPackage(
  npmCommand: string,
  pkg: string,
  version: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
  onLog?: (line: string, stream: 'stdout' | 'stderr') => void,
): Promise<NpmCommandResult> {
  if (version !== undefined && !isValidNpmVersion(version)) {
    return { ok: false, message: `Invalid version: ${version}` };
  }
  const spec = version ? `${pkg}@${version}` : pkg;
  onLog?.(`$ npm install -g ${spec}`, 'stdout');
  return runStreamingCommand(npmCommand, ['install', '-g', spec], env, platform, 180_000, 'npm install', onLog);
}

/**
 * 在 Halo 独立目录中通过 `npm install --prefix <dir> <pkg>[@<version>]` 安装指定版本，
 * 用于对 Homebrew / 官方独立安装包 / Desktop 应用等外部安装的底层进行无侵入版本切换。
 */
export async function installManagedNpmPackage(options: {
  readonly npmCommand: string;
  readonly storageRoot: string;
  readonly backendId: string;
  readonly pkg: string;
  readonly version: string | undefined;
  readonly preferredBinNames: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly onLog?: (line: string, stream: 'stdout' | 'stderr') => void;
}): Promise<ManagedNpmInstallResult> {
  const platform = options.platform ?? process.platform;
  if (options.version !== undefined && !isValidNpmVersion(options.version)) {
    return { ok: false, message: `Invalid version: ${options.version}` };
  }
  const installDir = managedBackendDir(options.storageRoot, options.backendId);
  await mkdir(installDir, { recursive: true });
  // 写入干净的 private package.json，避免 npm 向上查找祖先 package.json 或受旧版本依赖锁死影响
  await writeFile(join(installDir, 'package.json'), '{"private":true}\n', 'utf8');
  const spec = options.version ? `${options.pkg}@${options.version}` : options.pkg;
  options.onLog?.(`$ npm install --prefix ${installDir} --no-audit --no-fund ${spec}`, 'stdout');
  const res = await runStreamingCommand(
    options.npmCommand,
    ['install', '--prefix', installDir, '--no-audit', '--no-fund', spec],
    options.env,
    platform,
    180_000,
    'npm install',
    options.onLog,
  );
  if (!res.ok) return res;
  const resolved = await resolveManagedNpmBin(installDir, options.pkg, options.preferredBinNames, platform);
  if (!resolved) {
    return { ok: false, message: `Installed ${spec}, but executable was not found in ${join(installDir, 'node_modules', '.bin')}` };
  }
  const resolvedVersion =
    resolved.version ??
    (await probeCommandVersion(resolved.executable, options.env, platform)) ??
    options.version ??
    'latest';
  return {
    ok: true,
    record: {
      executable: resolved.executable,
      version: resolvedVersion,
      npmPackage: options.pkg,
      installDir,
    },
  };
}

/** 清理 Halo 独立托管的某底层目录。 */
export async function removeManagedNpmPackage(installDir: string): Promise<void> {
  await rm(installDir, { recursive: true, force: true });
}

/** 将 Node.js 平台与架构映射为 Antigravity 官方发布清单文件名。 */
export function antigravityManifestPlatform(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | undefined {
  const os = platform === 'darwin' ? 'darwin' : platform === 'win32' ? 'windows' : platform === 'linux' ? 'linux' : undefined;
  const cpu = arch === 'arm64' ? 'arm64' : arch === 'x64' ? 'amd64' : undefined;
  if (!os || !cpu) return undefined;
  return `${os}_${cpu}`;
}

/** 从 Antigravity 官方发布清单获取当前最新版本号（外网请求必须使用代理感知 fetch）。 */
export async function fetchAntigravityLatestVersion(options: {
  readonly fetchImpl: (input: string | URL, init?: RequestInit) => Promise<Response>;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
}): Promise<string[]> {
  const manifestPlatform = antigravityManifestPlatform(options.platform, options.arch);
  if (!manifestPlatform) return [];
  const url = `${ANTIGRAVITY_MANIFEST_BASE}/${manifestPlatform}.json`;
  try {
    const response = await options.fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) {
      throw new Error(`HTTP ${String(response.status)}`);
    }
    const parsed = (await response.json()) as { version?: unknown };
    const version = typeof parsed?.version === 'string' ? parsed.version.trim().replace(/^v/u, '') : '';
    return version && isValidNpmVersion(version) ? [version] : [];
  } catch (error) {
    throw new Error(describeFetchError(error));
  }
}

/** 通过 `npm uninstall -g <pkg>` 卸载全局包。 */
export async function uninstallNpmPackage(
  npmCommand: string,
  pkg: string,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
  onLog?: (line: string, stream: 'stdout' | 'stderr') => void,
): Promise<NpmCommandResult> {
  onLog?.(`$ npm uninstall -g ${pkg}`, 'stdout');
  return runStreamingCommand(npmCommand, ['uninstall', '-g', pkg], env, platform, 60_000, 'npm uninstall', onLog);
}

/** 通过官方独立脚本或内置更新命令安装/更新非 npm 底层（如 Antigravity CLI `agy`）。 */
export async function installOrUpdateNativeBackend(
  id: string,
  options: {
    readonly installed: boolean;
    readonly executable?: string;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly platform?: NodeJS.Platform;
    readonly onLog?: (line: string, stream: 'stdout' | 'stderr') => void;
  },
): Promise<NpmCommandResult> {
  const platform = options.platform ?? process.platform;
  if (id === 'antigravity') {
    if (options.installed && options.executable) {
      options.onLog?.(`$ ${options.executable} update`, 'stdout');
      return runStreamingCommand(options.executable, ['update'], options.env, platform, 180_000, 'agy update', options.onLog);
    }
    if (platform === 'win32') {
      const cmd = 'irm https://antigravity.google/cli/install.ps1 | iex';
      options.onLog?.(`$ powershell -Command "${cmd}"`, 'stdout');
      return runStreamingCommand(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', cmd],
        options.env,
        platform,
        180_000,
        'Antigravity install',
        options.onLog,
      );
    }
    const cmd = 'curl -fsSL https://antigravity.google/cli/install.sh | bash';
    options.onLog?.(`$ ${cmd}`, 'stdout');
    return runStreamingCommand('bash', ['-lc', cmd], options.env, platform, 180_000, 'Antigravity install', options.onLog);
  }
  return { ok: false, message: `Unsupported native installer: ${id}` };
}

/** 对非 npm 安装的命令（例如 DeepSeek Desktop 自带的 dsh）通过 `--version` 读取版本号。 */
export async function probeCommandVersion(
  command: string,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  const res = await runCommand(command, ['--version'], env, platform, 3_000);
  if (res.code !== 0 || !res.stdout.trim()) return undefined;
  const parsed = parseVersion(res.stdout.trim());
  if (parsed) return res.stdout.trim().replace(/^v/u, '');
  const first = res.stdout.trim().split(/\r?\n/u, 1)[0]?.trim();
  const match = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/u.exec(first ?? '');
  return match?.[0];
}
