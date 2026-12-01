/**
 * WSL 环境识别与 Windows 宿主机挂载路径判定。
 *
 * 在 WSL（Linux）中，默认会将 Windows 的 PATH（如 `/mnt/c/Users/.../nvm/nodejs`）追加到 Linux PATH：
 * Windows 侧通过 npm 安装的全局命令通常带有无后缀 POSIX shim，在 WSL 中具备执行权限，
 * 但其原生扩展（`.node`）或二进制属于 Windows 平台，在 WSL 的 Linux Node 下启动会直接崩溃。
 * 因此在 WSL 中自动探测 Node/npm 与各类智能体（dsh、Claude、Pi、ZCode、ACP 等）时，
 * 必须排除挂载自 Windows 宿主机的路径，仅检测 WSL 自身环境内的工具。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const DEFAULT_WSL_DRIVE_RE = /^\/mnt\/[a-zA-Z](?:\/|$)/u;
const WINDOWS_DRIVE_DEVICE_RE = /^[A-Za-z]:\\/u;
const WINDOWS_EXE_RE = /\.exe$/iu;
const BINFMT_MISC_DIR = '/proc/sys/fs/binfmt_misc';
const WSL_INIT_CANDIDATES = ['/init', '/tools/init'] as const;
const WSL_WINDOWS_SYSTEM_DIRS = [
  '/mnt/c/Windows/System32',
  '/mnt/c/WINDOWS/system32',
  '/mnt/c/Windows/System32/WindowsPowerShell/v1.0',
  '/mnt/c/WINDOWS/System32/WindowsPowerShell/v1.0',
  '/mnt/c/Windows',
] as const;

let cachedProcVersion: string | undefined;
let cachedDrvFsMountRoots: readonly string[] | undefined;

function readProcVersion(): string {
  if (cachedProcVersion !== undefined) return cachedProcVersion;
  try {
    cachedProcVersion = readFileSync('/proc/version', 'utf8');
  } catch {
    cachedProcVersion = '';
  }
  return cachedProcVersion;
}

/** 判断当前是否运行在 WSL 环境中（兼容 WSL1 / WSL2 及启用 WSLg 的情况）。 */
export function isWslEnvironment(
  env: Readonly<Record<string, string | undefined>> = process.env,
  procVersion?: string,
): boolean {
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP || env.WSLENV) return true;
  const version = procVersion ?? readProcVersion();
  return /microsoft|wsl/iu.test(version);
}

/** 解码 Linux `/proc/mounts` 中的八进制转义（例如空格 `\040`）。 */
function decodeProcMountPath(raw: string): string {
  return raw.replace(/\\([0-7]{3})/gu, (_, oct: string) => String.fromCharCode(parseInt(oct, 8)));
}

function normalizeMountRoot(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/u, '');
  return trimmed;
}

/** 从 `/proc/mounts` 文本中提取所有 Windows 宿主机驱动器（`drvfs`）的挂载根目录。 */
export function parseWslDrvFsMountRoots(procMounts: string): string[] {
  const roots = new Set<string>();
  for (const line of procMounts.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const parts = trimmed.split(/\s+/u);
    if (parts.length < 4) continue;
    const [device, rawMountPoint, fsType, rawOptions] = parts;
    if (!device || !rawMountPoint || !fsType || !rawOptions) continue;
    const options = rawOptions.split(',');
    const isDrvFs =
      fsType === 'drvfs' ||
      device === 'drvfs' ||
      WINDOWS_DRIVE_DEVICE_RE.test(device) ||
      options.some((opt) => opt === 'aname=drvfs' || opt.startsWith('aname=drvfs;'));
    if (!isDrvFs) continue;
    const mountPoint = normalizeMountRoot(decodeProcMountPath(rawMountPoint));
    if (mountPoint && mountPoint !== '/') {
      roots.add(mountPoint);
    }
  }
  return [...roots];
}

function readWslDrvFsMountRoots(): readonly string[] {
  if (cachedDrvFsMountRoots !== undefined) return cachedDrvFsMountRoots;
  if (process.platform !== 'linux') {
    cachedDrvFsMountRoots = [];
    return cachedDrvFsMountRoots;
  }
  try {
    cachedDrvFsMountRoots = parseWslDrvFsMountRoots(readFileSync('/proc/mounts', 'utf8'));
  } catch {
    cachedDrvFsMountRoots = [];
  }
  return cachedDrvFsMountRoots;
}

/**
 * 判断给定 Linux 路径是否位于 WSL 挂载的 Windows 宿主机文件系统下。
 * 默认识别 `/mnt/<盘符>/...`（不误伤 `/mnt/wsl`、`/mnt/wslg` 等 Linux 内部挂载），
 * 同时兼容通过 `/etc/wsl.conf` 自定义 `automount.root` 产生的 `drvfs` 挂载点。
 */
export function isWslWindowsPath(filePath: string, mountRoots?: readonly string[]): boolean {
  const trimmed = filePath.trim();
  if (!trimmed) return false;
  if (DEFAULT_WSL_DRIVE_RE.test(trimmed)) return true;
  const roots = mountRoots ?? readWslDrvFsMountRoots();
  for (const rawRoot of roots) {
    const root = normalizeMountRoot(rawRoot);
    if (!root || root === '/') continue;
    if (trimmed === root || trimmed.startsWith(`${root}/`)) return true;
  }
  return false;
}

export interface WslWindowsSpawnSpec {
  readonly file: string;
  readonly args: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly viaInit: boolean;
}

function isEnabledMzBinfmtEntry(content: string): boolean {
  const lines = content
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines[0]?.toLowerCase() !== 'enabled') return false;
  return lines.some((line) => /^magic\s+4d5a$/iu.test(line));
}

/**
 * 检测 Linux 内核 `binfmt_misc` 是否已启用针对 Windows PE（`MZ` / `4d5a`）的 WSLInterop 规则。
 *
 * 在启用 `systemd=true` 的 WSL2（如 Ubuntu 22.04）中，`systemd-binfmt` 或 `binfmt-support`
 * 经常会清空 `/proc/sys/fs/binfmt_misc/WSLInterop`，导致直接 `spawn(".../chrome.exe")` 触发
 * `ENOEXEC` 并被 glibc 回退为 `/bin/sh chrome.exe`（报 `MZ...: not found` / `Syntax error`）。
 */
export function isWslBinfmtInteropEnabled(deps?: {
  readonly binfmtDir?: string;
  readonly readFile?: (filePath: string) => string;
  readonly listDir?: (dirPath: string) => readonly string[];
}): boolean {
  const dir = deps?.binfmtDir ?? BINFMT_MISC_DIR;
  const read = deps?.readFile ?? ((p: string) => readFileSync(p, 'utf8'));
  const list = deps?.listDir ?? ((p: string) => readdirSync(p));

  try {
    const status = read(join(dir, 'status')).trim().toLowerCase();
    if (status !== 'enabled') return false;
  } catch {
    return false;
  }

  let entries: readonly string[];
  try {
    entries = list(dir);
  } catch {
    return false;
  }

  const ordered = entries
    .filter((name) => name !== 'register' && name !== 'status')
    .sort((a, b) => {
      const aWsl = /^wslinterop/iu.test(a) ? 0 : 1;
      const bWsl = /^wslinterop/iu.test(b) ? 0 : 1;
      return aWsl - bWsl || a.localeCompare(b);
    });

  for (const name of ordered) {
    try {
      if (isEnabledMzBinfmtEntry(read(join(dir, name)))) {
        return true;
      }
    } catch {
      // ignore unreadable entry
    }
  }
  return false;
}

/** 查找 WSL 内置的 `/init`（或 `/tools/init`）互操作解释器路径。 */
export function findWslInitBinary(exists: (filePath: string) => boolean = existsSync): string | undefined {
  for (const candidate of WSL_INIT_CANDIDATES) {
    try {
      if (exists(candidate)) return candidate;
    } catch {
      // ignore
    }
  }
  return undefined;
}

/**
 * 在当前环境变量缺少或指向失效 `WSL_INTEROP` 套接字时，从 `/run/WSL` 查找可用的 `*_interop` 套接字。
 */
export function findWslInteropSocket(deps?: {
  readonly runWslDir?: string;
  readonly listDir?: (dirPath: string) => readonly string[];
  readonly statMtime?: (filePath: string) => number | undefined;
}): string | undefined {
  const dir = deps?.runWslDir ?? '/run/WSL';
  const list = deps?.listDir ?? ((p: string) => readdirSync(p));
  const statMtime =
    deps?.statMtime ??
    ((p: string) => {
      try {
        const st = statSync(p);
        return st.isSocket() ? st.mtimeMs : undefined;
      } catch {
        return undefined;
      }
    });

  let entries: readonly string[];
  try {
    entries = list(dir);
  } catch {
    return undefined;
  }

  const candidates: { path: string; mtime: number; isFallback: boolean }[] = [];
  for (const name of entries) {
    if (!/_interop$/u.test(name)) continue;
    const full = join(dir, name);
    const mtime = statMtime(full);
    if (mtime === undefined) continue;
    candidates.push({ path: full, mtime, isFallback: name === '1_interop' });
  }
  if (candidates.length === 0) return undefined;

  candidates.sort((a, b) => {
    if (a.isFallback !== b.isFallback) return a.isFallback ? 1 : -1;
    return b.mtime - a.mtime;
  });
  return candidates[0]?.path;
}

/** 将裸 Windows 可执行文件名（如 `cmd.exe`、`ipconfig.exe`）解析为 WSL 下的完整挂载路径。 */
export function resolveWslWindowsExecutablePath(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  exists: (filePath: string) => boolean = existsSync,
): string | undefined {
  const trimmed = command.trim();
  if (!trimmed) return undefined;
  if (trimmed.includes('/')) return trimmed;

  const pathDirs = (env.PATH ?? '')
    .split(':')
    .map((dir) => dir.trim())
    .filter(Boolean);
  const searchDirs = [...pathDirs, ...WSL_WINDOWS_SYSTEM_DIRS];
  const seen = new Set<string>();
  for (const dir of searchDirs) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    const full = join(dir, trimmed);
    try {
      if (exists(full)) return full;
    } catch {
      // ignore
    }
  }
  return undefined;
}

/**
 * 解析在 WSL2 中执行 Windows `.exe` 的实际 `spawn` 参数：
 * - 非 Linux、非 `.exe`、非 WSL，或内核 `binfmt_misc` WSLInterop 正常启用时，原样返回；
 * - 当 `binfmt_misc` WSLInterop 被清空/禁用但 `/init` 可用时，按 `binfmt_misc` `PF` 标志约定
 *   通过 `/init <exePath> <exePath> ...args` 显式经由 WSL 互操作桥拉起（保留 `argv[0]`，避免首个业务参数被吞）。
 */
export function resolveWslWindowsSpawnSpec(
  command: string,
  args: readonly string[],
  deps?: {
    readonly platform?: NodeJS.Platform;
    readonly env?: NodeJS.ProcessEnv;
    readonly isWsl?: boolean;
    readonly binfmtEnabled?: boolean;
    readonly initPath?: string | undefined;
    readonly exists?: (filePath: string) => boolean;
    readonly findInteropSocket?: () => string | undefined;
  },
): WslWindowsSpawnSpec {
  const platform = deps?.platform ?? process.platform;
  if (platform !== 'linux' || !WINDOWS_EXE_RE.test(command.trim())) {
    return { file: command, args: [...args], viaInit: false };
  }

  const env = deps?.env ?? process.env;
  const inWsl = deps?.isWsl ?? isWslEnvironment(env);
  if (!inWsl) {
    return { file: command, args: [...args], viaInit: false };
  }

  const binfmtEnabled = deps?.binfmtEnabled ?? isWslBinfmtInteropEnabled();
  if (binfmtEnabled) {
    return { file: command, args: [...args], viaInit: false };
  }

  const exists = deps?.exists ?? existsSync;
  const initPath = deps && 'initPath' in deps ? deps.initPath : findWslInitBinary(exists);
  if (!initPath) {
    return { file: command, args: [...args], viaInit: false };
  }

  const resolvedExe = resolveWslWindowsExecutablePath(command, env, exists);
  if (!resolvedExe) {
    return { file: command, args: [...args], viaInit: false };
  }

  let overrideEnv: NodeJS.ProcessEnv | undefined;
  const currentInterop = env.WSL_INTEROP?.trim();
  let interopValid = false;
  if (currentInterop) {
    try {
      interopValid = exists(currentInterop);
    } catch {
      interopValid = false;
    }
  }
  if (!interopValid) {
    const fallbackSocket = (deps?.findInteropSocket ?? findWslInteropSocket)();
    if (fallbackSocket) {
      overrideEnv = { ...env, WSL_INTEROP: fallbackSocket };
    }
  }

  return {
    file: initPath,
    args: [resolvedExe, resolvedExe, ...args],
    ...(overrideEnv ? { env: overrideEnv } : {}),
    viaInit: true,
  };
}
