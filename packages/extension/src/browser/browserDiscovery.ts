/**
 * 浏览器 URL 规范化、可执行文件自动探测、WSL2 路径转换与启动错误格式化。
 */
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { access, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  isWslEnvironment,
  isWslWindowsPath,
  resolveWslWindowsSpawnSpec,
} from '../runtime/wsl.ts';

const execFileAsync = promisify(execFile);
const WIN_DRIVE_PATH_RE = /^[A-Za-z]:\\/u;
const browserDiscoverySyncCache = new Map<string, string | undefined>();
const browserDiscoveryAsyncCache = new Map<string, string | undefined>();
const browserDiscoveryInFlight = new Map<string, Promise<string | undefined>>();

async function pathExistsAsync(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function findInPathAsync(commands: readonly string[], platform: NodeJS.Platform): Promise<string | undefined> {
  const finder = platform === 'win32' ? 'where' : 'which';
  for (const cmd of commands) {
    try {
      const { stdout } = await execFileAsync(finder, [cmd], {
        encoding: 'utf8',
        timeout: 1_500,
        windowsHide: true,
      });
      if (stdout) {
        const first = stdout
          .split(/\r?\n/u)
          .map((line) => line.trim())
          .find(Boolean);
        if (first && (await pathExistsAsync(first))) return first;
      }
    } catch {
      // ignore
    }
  }
  return undefined;
}

async function findPlaywrightOrPuppeteerBrowserAsync(platform: NodeJS.Platform, home: string): Promise<string | undefined> {
  const roots = [
    join(home, '.cache', 'ms-playwright'),
    join(home, 'Library', 'Caches', 'ms-playwright'),
    join(home, 'AppData', 'Local', 'ms-playwright'),
  ];
  for (const root of roots) {
    try {
      const entries = await readdir(root);
      const dirs = entries
        .filter((name) => name.startsWith('chromium-'))
        .sort()
        .reverse();
      for (const dir of dirs) {
        const candidates =
          platform === 'darwin'
            ? [
                join(root, dir, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
                join(root, dir, 'chrome-mac-arm64', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
              ]
            : platform === 'win32'
              ? [join(root, dir, 'chrome-win', 'chrome.exe'), join(root, dir, 'chrome-win64', 'chrome.exe')]
              : [join(root, dir, 'chrome-linux', 'chrome'), join(root, dir, 'chrome-linux64', 'chrome')];
        for (const candidate of candidates) {
          if (await pathExistsAsync(candidate)) return candidate;
        }
      }
    } catch {
      // ignore
    }
  }

  if (platform === 'linux') {
    const puppeteerChromeRoot = join(home, '.cache', 'puppeteer', 'chrome');
    try {
      const entries = await readdir(puppeteerChromeRoot);
      const dirs = entries
        .filter((name) => name.startsWith('linux-'))
        .sort()
        .reverse();
      for (const dir of dirs) {
        const candidate = join(puppeteerChromeRoot, dir, 'chrome-linux64', 'chrome');
        if (await pathExistsAsync(candidate)) return candidate;
      }
    } catch {
      // ignore
    }
  }
  return undefined;
}

function getBrowserDiscoveryCacheKey(options?: {
  readonly configuredPath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  readonly isWsl?: boolean;
}): string {
  const env = options?.env ?? process.env;
  const platform = options?.platform ?? process.platform;
  const configuredPath = options?.configuredPath?.trim() ?? '';
  const inWsl = platform === 'linux' && (options?.isWsl ?? isWslEnvironment(env));
  return [
    platform,
    configuredPath,
    env.CHROME_PATH?.trim() ?? '',
    env.CHROMIUM_PATH?.trim() ?? '',
    env.PUPPETEER_EXECUTABLE_PATH?.trim() ?? '',
    inWsl ? 'wsl' : 'native',
  ].join('\0');
}

function buildStaticBrowserCandidates(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  home: string,
): string[] {
  if (platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ];
  }
  if (platform === 'win32') {
    const pf = env.ProgramFiles || 'C:\\Program Files';
    const pfx86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const localApp = env.LOCALAPPDATA || join(home, 'AppData', 'Local');
    return [
      join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(pfx86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(pfx86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
    ];
  }
  return [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
    '/usr/bin/microsoft-edge-stable',
    '/usr/bin/brave-browser',
    '/opt/google/chrome/chrome',
    '/opt/microsoft/msedge/msedge',
    '/snap/bin/chromium',
  ];
}

const WSL_WINDOWS_BROWSER_CANDIDATES = [
  '/mnt/c/Program Files/Google/Chrome/Application/chrome.exe',
  '/mnt/c/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/mnt/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/mnt/c/Program Files/Microsoft/Edge/Application/msedge.exe',
] as const;

export function clearBrowserDiscoveryCache(): void {
  browserDiscoverySyncCache.clear();
  browserDiscoveryAsyncCache.clear();
  browserDiscoveryInFlight.clear();
}

/** 规范化用户或 AI 输入的网址；禁止危险协议（javascript:/file:/chrome: 等）。 */
export function normalizeBrowserUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return 'about:blank';
  if (/^about:blank$/iu.test(trimmed)) return 'about:blank';

  if (
    /^localhost(?::\d+)?(?:[/?#]|$)/iu.test(trimmed) ||
    /^127\.0\.0\.1(?::\d+)?(?:[/?#]|$)/u.test(trimmed) ||
    /^\[::1\](?::\d+)?(?:[/?#]|$)/u.test(trimmed) ||
    /^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?(?:[/?#]|$)/u.test(trimmed) ||
    /^[a-z0-9.-]+:\d+(?:[/?#]|$)/iu.test(trimmed)
  ) {
    return `http://${trimmed}`;
  }

  const schemeMatch = /^([a-z][a-z0-9+.-]*):/iu.exec(trimmed);
  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase();
    if (scheme === 'http' || scheme === 'https') {
      return trimmed;
    }
    throw new Error(`Unsupported URL scheme: ${scheme}:`);
  }

  return `https://${trimmed}`;
}

export function findInPath(commands: readonly string[], platform: NodeJS.Platform): string | undefined {
  const finder = platform === 'win32' ? 'where' : 'which';
  for (const cmd of commands) {
    try {
      const res = spawnSync(finder, [cmd], {
        encoding: 'utf8',
        timeout: 1_500,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      if (res.status === 0 && res.stdout) {
        const first = res.stdout
          .split(/\r?\n/u)
          .map((line) => line.trim())
          .find(Boolean);
        if (first && existsSync(first)) return first;
      }
    } catch {
      // ignore
    }
  }
  return undefined;
}

function findPlaywrightOrPuppeteerBrowser(platform: NodeJS.Platform, home: string): string | undefined {
  const roots = [
    join(home, '.cache', 'ms-playwright'),
    join(home, 'Library', 'Caches', 'ms-playwright'),
    join(home, 'AppData', 'Local', 'ms-playwright'),
  ];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    try {
      const dirs = readdirSync(root)
        .filter((name) => name.startsWith('chromium-'))
        .sort()
        .reverse();
      for (const dir of dirs) {
        const candidates =
          platform === 'darwin'
            ? [
                join(root, dir, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
                join(root, dir, 'chrome-mac-arm64', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
              ]
            : platform === 'win32'
              ? [join(root, dir, 'chrome-win', 'chrome.exe'), join(root, dir, 'chrome-win64', 'chrome.exe')]
              : [join(root, dir, 'chrome-linux', 'chrome'), join(root, dir, 'chrome-linux64', 'chrome')];
        for (const candidate of candidates) {
          if (existsSync(candidate)) return candidate;
        }
      }
    } catch {
      // ignore
    }
  }

  if (platform === 'linux') {
    const puppeteerChromeRoot = join(home, '.cache', 'puppeteer', 'chrome');
    if (existsSync(puppeteerChromeRoot)) {
      try {
        const dirs = readdirSync(puppeteerChromeRoot)
          .filter((name) => name.startsWith('linux-'))
          .sort()
          .reverse();
        for (const dir of dirs) {
          const candidate = join(puppeteerChromeRoot, dir, 'chrome-linux64', 'chrome');
          if (existsSync(candidate)) return candidate;
        }
      } catch {
        // ignore
      }
    }
  }
  return undefined;
}

/** 自动探测本机可用的 Chromium / Chrome / Edge 可执行文件路径（支持 Linux / macOS / Windows / WSL2 / Playwright 缓存）。 */
export function discoverBrowserExecutable(options?: {
  readonly configuredPath?: string;
  readonly force?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  readonly isWsl?: boolean;
  readonly exists?: (filePath: string) => boolean;
  readonly findInPath?: (commands: readonly string[], platform: NodeJS.Platform) => string | undefined;
  readonly findPlaywright?: (platform: NodeJS.Platform, home: string) => string | undefined;
}): string | undefined {
  const canCache =
    !options?.env &&
    !options?.home &&
    options?.isWsl === undefined &&
    !options?.exists &&
    !options?.findInPath &&
    !options?.findPlaywright;
  const cacheKey = canCache ? getBrowserDiscoveryCacheKey(options) : undefined;
  if (cacheKey && !options?.force && browserDiscoverySyncCache.has(cacheKey)) {
    return browserDiscoverySyncCache.get(cacheKey);
  }

  const env = options?.env ?? process.env;
  const platform = options?.platform ?? process.platform;
  const home = options?.home ?? homedir();
  const exists = options?.exists ?? existsSync;
  const pathFinder = options?.findInPath ?? findInPath;
  const playwrightFinder = options?.findPlaywright ?? findPlaywrightOrPuppeteerBrowser;
  const inWsl = platform === 'linux' && (options?.isWsl ?? isWslEnvironment(env));

  const save = (result: string | undefined): string | undefined => {
    if (cacheKey) {
      if (result !== undefined) {
        browserDiscoverySyncCache.set(cacheKey, result);
        browserDiscoveryAsyncCache.set(cacheKey, result);
      } else if (options?.force) {
        browserDiscoverySyncCache.delete(cacheKey);
        browserDiscoveryAsyncCache.delete(cacheKey);
      }
    }
    return result;
  };

  const explicitCandidates = [
    options?.configuredPath?.trim(),
    env.CHROME_PATH?.trim(),
    env.CHROMIUM_PATH?.trim(),
    env.PUPPETEER_EXECUTABLE_PATH?.trim(),
  ].filter((v): v is string => Boolean(v));

  for (const candidate of explicitCandidates) {
    if (exists(candidate)) return save(candidate);
  }

  for (const candidate of buildStaticBrowserCandidates(platform, env, home)) {
    if (exists(candidate)) return save(candidate);
  }

  const fromPath = pathFinder(
    platform === 'win32'
      ? ['chrome.exe', 'msedge.exe', 'chromium.exe']
      : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'brave-browser'],
    platform,
  );
  if (fromPath && (!inWsl || !isWslWindowsPath(fromPath))) {
    return save(fromPath);
  }

  const fromPlaywright = playwrightFinder(platform, home);
  if (fromPlaywright) return save(fromPlaywright);

  // WSL2 宿主机 Windows 浏览器仅作为最后回退（优先使用 Linux 原生浏览器或 Playwright 缓存）
  if (inWsl) {
    for (const candidate of WSL_WINDOWS_BROWSER_CANDIDATES) {
      if (exists(candidate)) return save(candidate);
    }
  }

  return save(undefined);
}

/** 异步非阻塞自动探测本机可用的 Chromium / Chrome / Edge 可执行文件路径（带内存缓存与并发去重）。 */
export async function discoverBrowserExecutableAsync(options?: {
  readonly configuredPath?: string;
  readonly force?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  readonly isWsl?: boolean;
  readonly exists?: (filePath: string) => Promise<boolean>;
  readonly findInPath?: (commands: readonly string[], platform: NodeJS.Platform) => Promise<string | undefined>;
  readonly findPlaywright?: (platform: NodeJS.Platform, home: string) => Promise<string | undefined>;
}): Promise<string | undefined> {
  const canCache =
    !options?.env &&
    !options?.home &&
    options?.isWsl === undefined &&
    !options?.exists &&
    !options?.findInPath &&
    !options?.findPlaywright;
  const cacheKey = canCache ? getBrowserDiscoveryCacheKey(options) : undefined;
  if (cacheKey && !options?.force) {
    if (browserDiscoveryAsyncCache.has(cacheKey)) {
      return browserDiscoveryAsyncCache.get(cacheKey);
    }
    const existing = browserDiscoveryInFlight.get(cacheKey);
    if (existing) return existing;
  }

  const run = async (): Promise<string | undefined> => {
    const env = options?.env ?? process.env;
    const platform = options?.platform ?? process.platform;
    const home = options?.home ?? homedir();
    const exists = options?.exists ?? pathExistsAsync;
    const pathFinder = options?.findInPath ?? findInPathAsync;
    const playwrightFinder = options?.findPlaywright ?? findPlaywrightOrPuppeteerBrowserAsync;
    const inWsl = platform === 'linux' && (options?.isWsl ?? isWslEnvironment(env));

    const explicitCandidates = [
      options?.configuredPath?.trim(),
      env.CHROME_PATH?.trim(),
      env.CHROMIUM_PATH?.trim(),
      env.PUPPETEER_EXECUTABLE_PATH?.trim(),
    ].filter((v): v is string => Boolean(v));

    for (const candidate of explicitCandidates) {
      if (await exists(candidate)) return candidate;
    }

    for (const candidate of buildStaticBrowserCandidates(platform, env, home)) {
      if (await exists(candidate)) return candidate;
    }

    const fromPath = await pathFinder(
      platform === 'win32'
        ? ['chrome.exe', 'msedge.exe', 'chromium.exe']
        : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'brave-browser'],
      platform,
    );
    if (fromPath && (!inWsl || !isWslWindowsPath(fromPath))) {
      return fromPath;
    }

    const fromPlaywright = await playwrightFinder(platform, home);
    if (fromPlaywright) return fromPlaywright;

    if (inWsl) {
      for (const candidate of WSL_WINDOWS_BROWSER_CANDIDATES) {
        if (await exists(candidate)) return candidate;
      }
    }

    return undefined;
  };

  if (!cacheKey) {
    return run();
  }

  const promise = run()
    .then((result) => {
      if (browserDiscoveryInFlight.get(cacheKey) === promise) {
        if (result !== undefined) {
          browserDiscoveryAsyncCache.set(cacheKey, result);
          browserDiscoverySyncCache.set(cacheKey, result);
        } else if (options?.force) {
          browserDiscoveryAsyncCache.delete(cacheKey);
          browserDiscoverySyncCache.delete(cacheKey);
        }
      }
      return result;
    })
    .finally(() => {
      if (browserDiscoveryInFlight.get(cacheKey) === promise) {
        browserDiscoveryInFlight.delete(cacheKey);
      }
    });
  browserDiscoveryInFlight.set(cacheKey, promise);
  return promise;
}

function toWslWindowsPath(linuxPath: string): string | undefined {
  try {
    const res = spawnSync('wslpath', ['-w', linuxPath], {
      encoding: 'utf8',
      timeout: 1_500,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (res.status === 0 && res.stdout.trim()) {
      return res.stdout.trim();
    }
  } catch {
    // ignore
  }
  return undefined;
}

function toWslLinuxPath(winPath: string): string | undefined {
  const driveMatch = /^([A-Za-z]):[\\/](.*)$/u.exec(winPath.trim());
  if (driveMatch) {
    const drive = driveMatch[1]!.toLowerCase();
    const rest = driveMatch[2]!.replace(/\\/gu, '/');
    return `/mnt/${drive}/${rest}`;
  }
  try {
    const res = spawnSync('wslpath', ['-u', winPath], {
      encoding: 'utf8',
      timeout: 1_500,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (res.status === 0 && res.stdout.trim()) {
      return res.stdout.trim();
    }
  } catch {
    // ignore
  }
  return undefined;
}

function probeWindowsEnvVar(varName: string): string | undefined {
  const cmdPaths = ['/mnt/c/Windows/System32/cmd.exe', '/mnt/c/WINDOWS/system32/cmd.exe', 'cmd.exe'];
  const cwd = existsSync('/mnt/c') ? '/mnt/c' : undefined;
  for (const cmd of cmdPaths) {
    if (cmd.startsWith('/') && !existsSync(cmd)) continue;
    try {
      const spec = resolveWslWindowsSpawnSpec(cmd, ['/d', '/c', `echo %${varName}%`]);
      const res = spawnSync(spec.file, [...spec.args], {
        ...(cwd ? { cwd } : {}),
        ...(spec.env ? { env: spec.env } : {}),
        encoding: 'utf8',
        timeout: 2_500,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (res.status === 0 && res.stdout) {
        const line = res.stdout
          .split(/\r?\n/u)
          .map((s) => s.trim())
          .find((s) => WIN_DRIVE_PATH_RE.test(s) && !s.includes(`%${varName}%`));
        if (line) return line;
      }
    } catch {
      // ignore
    }
  }
  return undefined;
}

function scanMntCWindowsTemp(): string | undefined {
  const usersDir = '/mnt/c/Users';
  if (existsSync(usersDir)) {
    try {
      const ignored = new Set(['public', 'default', 'default user', 'all users', 'desktop.ini']);
      for (const entry of readdirSync(usersDir)) {
        if (ignored.has(entry.toLowerCase())) continue;
        const localDir = join(usersDir, entry, 'AppData', 'Local');
        if (existsSync(localDir)) {
          return `C:\\Users\\${entry}\\AppData\\Local`;
        }
      }
    } catch {
      // ignore
    }
  }
  if (existsSync('/mnt/c/Windows/Temp')) return 'C:\\Windows\\Temp';
  return undefined;
}

/**
 * 解析传给 Chromium `--user-data-dir` 的路径：
 * - 普通 Linux / macOS / Windows 直接使用 `<storageRoot>/browser-profile`；
 * - WSL2 启动 Windows `.exe`（如 `chrome.exe` / `msedge.exe`）时，禁止使用 `\\wsl.localhost\...` 9P 路径
 *   （Windows 9P 不支持 `LockFileEx`，会导致 Crashpad / Profile 立即以 code=21 崩溃），
 *   必须落到真实 Windows NTFS 盘符目录（如 `%LOCALAPPDATA%\Halo\browser-profile-<hash>`）。
 */
export function resolveChromiumUserDataDir(
  storageRoot: string,
  execPath: string,
  deps?: {
    readonly platform?: NodeJS.Platform;
    readonly env?: NodeJS.ProcessEnv;
    readonly profileSuffix?: string;
    readonly toWinPath?: (linuxPath: string) => string | undefined;
    readonly probeWinEnv?: (varName: string) => string | undefined;
    readonly scanWinBase?: () => string | undefined;
  },
): { readonly linuxDir?: string; readonly arg?: string; readonly isWslWinExe: boolean } {
  const platform = deps?.platform ?? process.platform;
  const sanitizedSuffix = deps?.profileSuffix
    ?.trim()
    .replace(/[^a-zA-Z0-9._-]+/gu, '_');
  const suffix = sanitizedSuffix ? `-${sanitizedSuffix}` : '';
  const profileDir = join(storageRoot, `browser-profile${suffix}`);
  const isWslWinExe = platform === 'linux' && /\.exe$/iu.test(execPath);
  if (!isWslWinExe) {
    return { linuxDir: profileDir, arg: profileDir, isWslWinExe: false };
  }

  const toWin = deps?.toWinPath ?? toWslWindowsPath;
  const converted = toWin(profileDir);
  if (converted && WIN_DRIVE_PATH_RE.test(converted)) {
    return { linuxDir: profileDir, arg: converted, isWslWinExe: true };
  }

  const env = deps?.env ?? process.env;
  const probeEnv = deps?.probeWinEnv ?? probeWindowsEnvVar;
  const scanBase = deps?.scanWinBase ?? scanMntCWindowsTemp;

  const winBase =
    (env.LOCALAPPDATA && WIN_DRIVE_PATH_RE.test(env.LOCALAPPDATA) ? env.LOCALAPPDATA : undefined) ??
    (env.TEMP && WIN_DRIVE_PATH_RE.test(env.TEMP) ? env.TEMP : undefined) ??
    probeEnv('LOCALAPPDATA') ??
    probeEnv('TEMP') ??
    scanBase();

  if (!winBase) {
    return { isWslWinExe: true };
  }

  const hash = createHash('sha256').update(storageRoot).digest('hex').slice(0, 12);
  const cleanBase = winBase.replace(/[\\/]+$/u, '');
  const winProfileDir = `${cleanBase}\\Halo\\browser-profile-${hash}${suffix}`;
  const linuxMount = toWslLinuxPath(winProfileDir);
  return {
    ...(linuxMount ? { linuxDir: linuxMount } : {}),
    arg: winProfileDir,
    isWslWinExe: true,
  };
}

/**
 * 判断 Chromium 过早退出是否由 `--user-data-dir` 已被其他浏览器进程锁定引起：
 * - Chromium 跨平台统一使用退出码 `21`（`RESULT_CODE_PROFILE_IN_USE`），在 Windows 无头模式下往往无 stderr 输出；
 * - Linux/macOS 下还可能输出 `ProcessSingleton` / `SingletonLock` / `profile appears to be in use` / `Opening in existing browser session`。
 */
export function isChromiumProfileInUseExit(
  code: number | null,
  signal: NodeJS.Signals | null,
  stderrBuf: string,
): boolean {
  if (signal) return false;
  if (code === 21) return true;
  return /profile appears to be in use|ProcessSingleton|SingletonLock|Opening in existing browser session/iu.test(
    stderrBuf,
  );
}

/** 格式化浏览器过早退出时的可读错误（识别 WSL2 Windows `.exe` 互操作失效与配置目录锁冲突）。 */
export function formatChromiumEarlyExitError(
  code: number | null,
  signal: NodeJS.Signals | null,
  stderrBuf: string,
  execPath: string,
): string {
  const tail = stderrBuf.trim().slice(-240);
  const isWinExe = /\.exe$/iu.test(execPath);
  const looksLikePeShellFallback =
    isWinExe &&
    (/MZ[\s\S]{0,60}not found/iu.test(stderrBuf) ||
      /Syntax error:\s*word unexpected/iu.test(stderrBuf) ||
      /Exec format error/iu.test(stderrBuf));
  const looksLikeWslInteropFailure =
    isWinExe &&
    (/UtilAcceptVsock|Cannot connect to interop|WSL_INTEROP|CreateNtProcess/iu.test(stderrBuf) ||
      looksLikePeShellFallback);

  if (looksLikeWslInteropFailure) {
    return (
      `WSL2 无法启动 Windows 浏览器（${execPath}）：当前 WSL 互操作（binfmt_misc / WSLInterop）不可用。` +
      `可在 WSL 内安装 Linux 版 Chromium/Chrome（如 sudo apt install chromium-browser），` +
      `恢复 WSLInterop（/usr/lib/binfmt.d/WSLInterop.conf），或在连接设置中填写远程 CDP 地址。` +
      (tail ? `（原始输出：${tail}）` : '')
    );
  }
  if (isChromiumProfileInUseExit(code, signal, stderrBuf)) {
    return (
      `浏览器配置目录已被其他实例占用或无法加锁（code=${String(code)}）。` +
      `请关闭残留的浏览器进程后重试，或在连接设置中填写远程 CDP 地址。` +
      (tail ? `（原始输出：${tail}）` : '')
    );
  }
  return tail
    ? `Browser exited early (code=${String(code)}, signal=${String(signal)}): ${tail}`
    : `Browser exited early (code=${String(code)}, signal=${String(signal)})`;
}

export interface CdpTargetDescriptor {
  readonly type?: string;
  readonly url?: string;
  readonly webSocketDebuggerUrl?: string;
}

const INTERNAL_PAGE_URL_RE = /^(?:chrome|chrome-untrusted|edge|devtools|chrome-extension):/iu;

/**
 * 构建内置无头 Chromium/Edge 的启动参数：
 * - 全平台禁用后台标签/遮挡窗口节流，防止隐藏无头窗口挂起渲染进程导致 CDP 超时；
 * - Windows（含 WSL2 启动宿主机 `.exe`）下追加 `--disable-gpu`，规避 `--headless=new` 在
 *   D3D11/ANGLE 初始化阶段卡死并阻塞 `Page.enable` 的问题。
 */
export function buildChromiumLaunchArgs(options: {
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly deviceScaleFactor: number;
  readonly userDataDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly isWslWinExe?: boolean;
}): string[] {
  const isWindowsTarget = (options.platform ?? process.platform) === 'win32' || options.isWslWinExe === true;
  return [
    '--headless=new',
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-crash-reporter',
    '--disable-background-networking',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-component-update',
    '--disable-sync',
    '--disable-extensions',
    '--disable-popup-blocking',
    ...(isWindowsTarget ? ['--disable-gpu'] : []),
    '--high-dpi-support=1',
    `--force-device-scale-factor=${options.deviceScaleFactor}`,
    `--window-size=${options.viewportWidth},${options.viewportHeight}`,
    ...(options.userDataDir ? [`--user-data-dir=${options.userDataDir}`] : []),
    'about:blank',
  ];
}

/**
 * 从 `/json/list` 结果中优先挑选普通网页/空白页 target，跳过 Edge/Chrome 内部 WebUI 页
 * （如 `edge://`、`chrome-untrusted://`、`devtools://`、`chrome-extension://`），避免向
 * 非普通页面 target 发送 `Page.enable` 导致超时或异常。
 */
export function selectDebuggablePageTarget(
  targets: readonly CdpTargetDescriptor[],
): { readonly preferred?: string; readonly fallback?: string } {
  const pages = targets.filter(
    (t): t is CdpTargetDescriptor & { readonly webSocketDebuggerUrl: string } =>
      t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string' && t.webSocketDebuggerUrl.length > 0,
  );
  if (pages.length === 0) return {};

  const blank = pages.find((t) => (t.url ?? '').trim() === 'about:blank');
  if (blank) return { preferred: blank.webSocketDebuggerUrl };

  const web = pages.find((t) => /^https?:\/\//iu.test((t.url ?? '').trim()));
  if (web) return { preferred: web.webSocketDebuggerUrl };

  const nonInternal = pages.find((t) => {
    const u = (t.url ?? '').trim();
    return u.length > 0 && !INTERNAL_PAGE_URL_RE.test(u);
  });
  if (nonInternal) return { preferred: nonInternal.webSocketDebuggerUrl };

  return { fallback: pages[0]!.webSocketDebuggerUrl };
}
