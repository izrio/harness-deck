/**
 * 跨平台 `halo` CLI PATH 安装器（F2）。
 *
 * - macOS / Linux / WSL2：写入可执行包装脚本 `~/.local/bin/halo`（chmod 0o755）
 * - Windows：写入 `%LOCALAPPDATA%\Halo\bin\halo.cmd`
 * - WSL2 下检测 `$PATH` 时自动排除 `/mnt/<盘符>` 等 Windows 挂载路径。
 */
import { existsSync } from 'node:fs';
import { access, chmod, constants, mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CliInstallStatus } from '@harness-deck/shared';
import { isWslEnvironment, isWslWindowsPath } from '../runtime/wsl.ts';

export interface CliInstallerOptions {
  readonly extensionDir?: string;
  readonly homeDir?: string;
  readonly envPath?: string;
  readonly platform?: NodeJS.Platform;
  readonly localAppData?: string;
  readonly nodePath?: string;
  readonly isWsl?: boolean;
  readonly version?: string;
}

function normalizePlatform(platform: NodeJS.Platform): CliInstallStatus['platform'] {
  if (platform === 'darwin' || platform === 'linux' || platform === 'win32') return platform;
  return 'other';
}

function currentModuleDir(): string | undefined {
  if (typeof __dirname === 'string') return __dirname;
  try {
    return dirname(fileURLToPath(import.meta.url));
  } catch {
    return undefined;
  }
}

/** 定位构建产物 `dist/halo-cli.mjs`。 */
export function resolveBuiltCliPath(extensionDir?: string): string | undefined {
  const candidates: string[] = [];
  if (extensionDir) {
    candidates.push(join(extensionDir, 'dist', 'halo-cli.mjs'));
    candidates.push(join(extensionDir, 'halo-cli.mjs'));
  } else {
    const dir = currentModuleDir();
    if (dir) {
      candidates.push(join(dir, 'halo-cli.mjs'));
      candidates.push(join(dir, '..', 'dist', 'halo-cli.mjs'));
      candidates.push(join(dir, '..', '..', 'dist', 'halo-cli.mjs'));
    }
  }
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) return candidate;
    } catch {
      // ignore unreadable candidate
    }
  }
  return undefined;
}

function resolveInstallTarget(options: CliInstallerOptions): { readonly binDir: string; readonly installPath: string } {
  const platform = options.platform ?? process.platform;
  const home = options.homeDir ?? homedir();
  if (platform === 'win32') {
    const base = options.localAppData ?? process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local');
    const binDir = join(base, 'Halo', 'bin');
    return { binDir, installPath: join(binDir, 'halo.cmd') };
  }
  const binDir = join(home, '.local', 'bin');
  return { binDir, installPath: join(binDir, 'halo') };
}

function cleanPathEntry(entry: string, platform: NodeJS.Platform): string {
  const trimmed = entry.trim().replace(/^"+|"+$/gu, '');
  if (!trimmed) return '';
  const sepRe = platform === 'win32' ? /[\\/]+$/u : /\/+$/u;
  const cleaned = normalize(trimmed).replace(sepRe, '');
  return platform === 'win32' ? cleaned.toLowerCase() : cleaned;
}

function isDirOnPath(
  binDir: string,
  options: { readonly platform: NodeJS.Platform; readonly envPath: string; readonly isWsl: boolean },
): boolean {
  const sep = options.platform === 'win32' ? ';' : ':';
  const target = cleanPathEntry(binDir, options.platform);
  if (!target) return false;
  for (const raw of options.envPath.split(sep)) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (options.platform === 'linux' && options.isWsl && isWslWindowsPath(trimmed)) {
      continue;
    }
    if (cleanPathEntry(trimmed, options.platform) === target) {
      return true;
    }
  }
  return false;
}

function quoteShSingle(value: string): string {
  return `'${value.replace(/'/gu, "'\\''")}'`;
}

function buildUnixWrapper(cliScriptPath: string, nodePath?: string): string {
  const scriptLiteral = quoteShSingle(cliScriptPath);
  if (nodePath?.trim()) {
    const nodeLiteral = quoteShSingle(nodePath.trim());
    return `#!/usr/bin/env sh\nif [ -x ${nodeLiteral} ]; then\n  exec ${nodeLiteral} ${scriptLiteral} "$@"\nfi\nexec node ${scriptLiteral} "$@"\n`;
  }
  return `#!/usr/bin/env sh\nexec node ${scriptLiteral} "$@"\n`;
}

function buildWindowsWrapper(cliScriptPath: string, nodePath?: string): string {
  const nodeCmd = nodePath?.trim() ? `"${nodePath.trim()}"` : 'node';
  return `@echo off\r\nsetlocal\r\n${nodeCmd} "${cliScriptPath}" %*\r\n`;
}

function buildPathHint(binDir: string, platform: NodeJS.Platform): string {
  if (platform === 'win32') {
    return `Add "${binDir}" to your user PATH and restart your terminal.`;
  }
  return `export PATH="${binDir}:$PATH"`;
}

async function isInstalledAt(installPath: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    await access(installPath, platform === 'win32' ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** 查询 `halo` CLI 在当前环境下的安装与 PATH 状态。 */
export async function getCliInstallStatus(options: CliInstallerOptions = {}): Promise<CliInstallStatus> {
  const platform = options.platform ?? process.platform;
  const isWsl = platform === 'linux' ? (options.isWsl ?? isWslEnvironment()) : false;
  const envPath = options.envPath ?? process.env.PATH ?? '';
  const { binDir, installPath } = resolveInstallTarget(options);
  const cliScriptPath = resolveBuiltCliPath(options.extensionDir);
  const installed = await isInstalledAt(installPath, platform);
  const onPath = isDirOnPath(binDir, { platform, envPath, isWsl });

  let hint: string | undefined;
  if (!cliScriptPath) {
    hint = 'Built halo-cli.mjs not found. Run build before installing the CLI.';
  } else if (!onPath) {
    hint = buildPathHint(binDir, platform);
  }

  return {
    installed,
    installPath,
    ...(cliScriptPath ? { cliScriptPath } : {}),
    onPath,
    ...(options.version ? { version: options.version } : {}),
    platform: normalizePlatform(platform),
    ...(platform === 'linux' ? { isWsl } : {}),
    ...(hint ? { hint } : {}),
  };
}

/** 将 `halo` CLI 安装到用户可执行目录并返回最新状态。 */
export async function installHaloCli(options: CliInstallerOptions = {}): Promise<CliInstallStatus> {
  const platform = options.platform ?? process.platform;
  const cliScriptPath = resolveBuiltCliPath(options.extensionDir);
  if (!cliScriptPath) {
    const status = await getCliInstallStatus(options);
    return {
      ...status,
      error: 'Built halo-cli.mjs not found. Please build the extension first.',
    };
  }

  const { binDir, installPath } = resolveInstallTarget(options);
  try {
    await mkdir(binDir, { recursive: true });
    if (platform === 'win32') {
      await writeFile(installPath, buildWindowsWrapper(cliScriptPath, options.nodePath), 'utf8');
    } else {
      await writeFile(installPath, buildUnixWrapper(cliScriptPath, options.nodePath), { encoding: 'utf8', mode: 0o755 });
      await chmod(installPath, 0o755);
    }
  } catch (err) {
    const status = await getCliInstallStatus(options);
    return {
      ...status,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  return getCliInstallStatus(options);
}

/** 卸载已安装的 `halo` CLI 包装脚本并返回最新状态。 */
export async function uninstallHaloCli(options: CliInstallerOptions = {}): Promise<CliInstallStatus> {
  const { installPath } = resolveInstallTarget(options);
  try {
    await rm(installPath, { force: true });
  } catch (err) {
    const status = await getCliInstallStatus(options);
    return {
      ...status,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  return getCliInstallStatus(options);
}
