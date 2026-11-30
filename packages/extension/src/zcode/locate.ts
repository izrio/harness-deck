/**
 * 查找本机的 ZCode CLI 运行时（`zcode-app-cli`）：
 * 1. 设置项 `harnessDeck.zcode.path` 或环境变量 `ZCODE_BIN`（显式配置时同时支持 `.cjs`/`.js` 脚本）
 * 2. PATH（以及 `~/.zcode/bin`、`~/.local/bin`）中的 `zcode` CLI 命令
 *
 * 注意：ZCode 桌面客户端（Electron 应用本体及内置 `resources/glm/zcode.cjs`）不支持直接作为独立
 * `app-server --stdio` CLI 运行时启动且没有 CLI 版本信息；自动探测阶段必须跳过桌面端应用与内置脚本，
 * 避免将其误判为“已安装但无版本”并导致运行时启动失败。
 */
import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { isWslWindowsExecutable, locateExecutable, verifyExecutableFile } from '../runtime/locate.ts';
import { isWslEnvironment, isWslWindowsPath } from '../runtime/wsl.ts';

export interface LocateZcodeOptions {
  readonly configuredPath?: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform: NodeJS.Platform;
  /** 当目标为 `.cjs`/`.js` 脚本且 PATH 中未安装独立 `node` 时，退回使用的宿主 Node（如 VS Code 的 `process.execPath`）。 */
  readonly fallbackNodePath?: string;
  readonly isWsl?: boolean;
  readonly wslMountRoots?: readonly string[];
}

export type LocateZcodeResult =
  | {
      readonly kind: 'found';
      /** 实际传给 spawn 的可执行文件（直接是 `zcode`，或 `node`）。 */
      readonly command: string;
      /** 放在 `app-server --stdio` 前面的前缀参数（若是脚本则为 `[scriptPath]`，否则为空）。 */
      readonly scriptArgs: readonly string[];
      /** 启动时需附加的环境变量（例如用 Electron 宿主充当 Node 时设 `ELECTRON_RUN_AS_NODE=1`）。 */
      readonly extraEnv: Readonly<Record<string, string>>;
      /** 用于缓存校验与状态展示的目标文件路径（脚本路径或可执行文件路径）。 */
      readonly targetPath: string;
      readonly source: 'setting' | 'path';
    }
  | { readonly kind: 'notFound'; readonly configuredPathInvalid: boolean };

function isNodeScript(filePath: string): boolean {
  return /\.(cjs|mjs|js)$/iu.test(filePath.trim());
}

/**
 * 纯路径判断目标是否属于 ZCode 桌面端（Electron 应用包或内置 `resources/glm/zcode.cjs`），
 * 用于跳过桌面端误检及清理旧版环境缓存。
 */
export function isZcodeDesktopAppPath(filePath: string): boolean {
  const normalized = filePath.trim().replace(/\\/gu, '/');
  if (!normalized) return false;
  if (/(?:^|\/)ZCode\.app(?:\/|$)/iu.test(normalized)) return true;
  if (/(?:^|\/)resources\/(?:glm|app)\/zcode\.cjs$/iu.test(normalized)) return true;
  if (/(?:^|\/)(?:Programs|Program Files(?: \(x86\))?|opt|lib)\/ZCode\/zcode(?:\.exe)?$/iu.test(normalized)) return true;
  return false;
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * 判断候选可执行文件（含软链接目标）是否为 ZCode Electron 桌面客户端本体，
 * 通过路径特征及同级 `resources/app.asar` / `resources/glm/zcode.cjs` 识别，避免误启动桌面 GUI。
 */
export async function isZcodeDesktopExecutable(filePath: string): Promise<boolean> {
  if (isZcodeDesktopAppPath(filePath)) return true;
  let resolved = filePath;
  try {
    resolved = await realpath(filePath);
    if (resolved !== filePath && isZcodeDesktopAppPath(resolved)) return true;
  } catch {
    // 软链接无法解析时回退使用原始路径继续判断
  }
  const dir = dirname(resolved);
  const desktopMarkers = [
    join(dir, 'resources', 'app.asar'),
    join(dir, 'resources', 'glm', 'zcode.cjs'),
    join(dir, 'resources', 'app', 'zcode.cjs'),
    join(dir, 'resources', 'app', 'package.json'),
    join(dir, '..', 'Resources', 'app.asar'),
    join(dir, '..', 'Resources', 'glm', 'zcode.cjs'),
    join(dir, '..', 'Resources', 'app', 'zcode.cjs'),
    join(dir, '..', 'Resources', 'app', 'package.json'),
  ];
  for (const marker of desktopMarkers) {
    if (await pathExists(marker)) return true;
  }
  return false;
}

async function isReadableFile(filePath: string): Promise<boolean> {
  const trimmed = filePath.trim();
  if (!trimmed) return false;
  try {
    const info = await stat(trimmed);
    if (!info.isFile()) return false;
    await access(trimmed, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

export async function verifyZcodeTarget(
  targetPath: string | undefined,
  platform: NodeJS.Platform = process.platform,
): Promise<{ readonly mtimeMs: number; readonly size: number } | undefined> {
  const trimmed = targetPath?.trim();
  if (!trimmed) return undefined;
  if (isNodeScript(trimmed)) {
    try {
      const info = await stat(trimmed);
      if (!info.isFile()) return undefined;
      await access(trimmed, constants.R_OK);
      return { mtimeMs: info.mtimeMs, size: info.size };
    } catch {
      return undefined;
    }
  }
  const verified = await verifyExecutableFile(trimmed, platform);
  return verified ? { mtimeMs: verified.mtimeMs, size: verified.size } : undefined;
}

function zcodeCandidateNames(platform: NodeJS.Platform, env: LocateZcodeOptions['env']): string[] {
  if (platform !== 'win32') return ['zcode'];
  const extensions = (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map((ext) => ext.trim().toLowerCase())
    .filter(Boolean);
  return extensions.map((ext) => `zcode${ext}`);
}

function searchDirsForZcode(env: LocateZcodeOptions['env'], platform: NodeJS.Platform): string[] {
  const home = platform === 'win32' ? (env.HOME ?? env.USERPROFILE ?? homedir()) : (env.HOME ?? homedir());
  const extraDirs =
    platform === 'win32'
      ? [join(home, '.zcode', 'bin')]
      : [join(home, '.zcode', 'bin'), join(home, '.local', 'bin')];
  const current = env.PATH ?? env.Path ?? '';
  const pathDelimiter = platform === 'win32' ? ';' : ':';
  const pathDirs = current.split(pathDelimiter).filter(Boolean);
  // 常见 CLI 目录（~/.zcode/bin、~/.local/bin）优先于通用 PATH
  return [...extraDirs, ...pathDirs];
}

async function resolveScriptRunner(
  scriptPath: string,
  source: 'setting',
  options: LocateZcodeOptions,
): Promise<LocateZcodeResult> {
  const nodeLoc = await locateExecutable('node', {
    env: options.env,
    platform: options.platform,
    ...(options.isWsl !== undefined ? { isWsl: options.isWsl } : {}),
    ...(options.wslMountRoots !== undefined ? { wslMountRoots: options.wslMountRoots } : {}),
  });
  if (nodeLoc.kind === 'found') {
    return {
      kind: 'found',
      command: nodeLoc.command,
      scriptArgs: [scriptPath],
      extraEnv: {},
      targetPath: scriptPath,
      source,
    };
  }
  const fallback = options.fallbackNodePath ?? process.execPath;
  if (fallback && (await verifyExecutableFile(fallback, options.platform))) {
    return {
      kind: 'found',
      command: fallback,
      scriptArgs: [scriptPath],
      extraEnv: { ELECTRON_RUN_AS_NODE: '1' },
      targetPath: scriptPath,
      source,
    };
  }
  return { kind: 'notFound', configuredPathInvalid: true };
}

export async function locateZcode(options: LocateZcodeOptions): Promise<LocateZcodeResult> {
  const explicit = options.configuredPath?.trim() || options.env.ZCODE_BIN?.trim() || '';
  if (explicit) {
    if (isNodeScript(explicit)) {
      if (await isReadableFile(explicit)) {
        return resolveScriptRunner(explicit, 'setting', options);
      }
      return { kind: 'notFound', configuredPathInvalid: true };
    }
    const located = await locateExecutable('zcode', {
      configuredPath: explicit,
      env: options.env,
      platform: options.platform,
    });
    if (located.kind === 'found') {
      return {
        kind: 'found',
        command: located.command,
        scriptArgs: [],
        extraEnv: {},
        targetPath: located.command,
        source: 'setting',
      };
    }
    return { kind: 'notFound', configuredPathInvalid: true };
  }

  const inWsl = options.platform === 'linux' && (options.isWsl ?? isWslEnvironment(options.env));
  const names = zcodeCandidateNames(options.platform, options.env);
  const dirs = searchDirsForZcode(options.env, options.platform);
  const seenDirs = new Set<string>();

  for (const directory of dirs) {
    if (!directory) continue;
    const dedupKey = options.platform === 'win32' ? directory.toLowerCase() : directory;
    if (seenDirs.has(dedupKey)) continue;
    seenDirs.add(dedupKey);
    if (inWsl && isWslWindowsPath(directory, options.wslMountRoots)) continue;

    for (const name of names) {
      const candidate = join(directory, name);
      if (!(await verifyExecutableFile(candidate, options.platform))) continue;
      if (inWsl && (await isWslWindowsExecutable(candidate, options.wslMountRoots))) continue;
      if (await isZcodeDesktopExecutable(candidate)) continue;
      return {
        kind: 'found',
        command: candidate,
        scriptArgs: [],
        extraEnv: {},
        targetPath: candidate,
        source: 'path',
      };
    }
  }

  return { kind: 'notFound', configuredPathInvalid: false };
}
