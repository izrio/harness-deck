/**
 * 宿主内置浏览器管理器（EmbeddedBrowserManager）：
 * - 基于真实 Chromium / Chrome / Edge + Chrome DevTools Protocol (CDP)，无 X-Frame-Options / 跨域限制；
 * - 向 Webview 实时推送 `Page.startScreencast` JPEG 画面，并把用户的鼠标/滚轮/键盘事件原样透传给浏览器；
 * - 向内置 MCP Server 暴露高可靠 AI 自动化原语（navigate / snapshot / click / type / press_key / scroll / screenshot / evaluate / console / wait），
 *   让用户与 AI 共享同一个实时可见、可交互的浏览器会话。
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type {
  BrowserAiActionView,
  BrowserConsoleEntry,
  BrowserConsoleFormattedSegment,
  BrowserConsoleLevel,
  BrowserConsoleProperty,
  BrowserCssRule,
  BrowserDomElement,
  BrowserDomTreeNode,
  BrowserNetworkEntry,
  BrowserState,
  BrowserStatus,
  BrowserViewportPreset,
} from '@harness-deck/shared';
import { CdpClient, type CdpSocketLike } from './CdpClient.ts';
import {
  isWslEnvironment,
  isWslWindowsPath,
  resolveWslWindowsSpawnSpec,
} from '../runtime/wsl.ts';
import {
  cdpPropertyDescriptorsToProperties,
  cdpRemoteObjectToArg,
  extractCompletionTarget,
  extractConsoleTable,
  extractStackFrames,
  formatArgText,
  formatConsoleArgs,
} from './consoleFormat.ts';
import {
  DOM_INSPECT_SERIALIZER,
  buildGetDomChildrenScript,
  buildSearchDomScript,
  parseCdpMatchedStyles,
  type RawCdpMatchedStyles,
} from './domInspect.ts';

const MAX_CONSOLE_LOGS = 500;
const CONSOLE_OBJECT_GROUP = 'halo-console';
const COMMAND_LINE_COMPLETIONS = [
  '$',
  '$$',
  '$x',
  '$0',
  '$_',
  'clear',
  'copy',
  'dir',
  'dirxml',
  'keys',
  'values',
  'table',
  'inspect',
  'getEventListeners',
] as const;
const MAX_NETWORK_REQUESTS = 120;
const MAX_NETWORK_BODY_CHARS = 200_000;
const NETWORK_EMIT_DEBOUNCE_MS = 200;
const CONSOLE_EMIT_DEBOUNCE_MS = 120;
const FRAME_MIN_INTERVAL_MS = 16;
const FRAME_ACK_TIMEOUT_MS = 180;
const FRAME_ACK_MAX_CONSECUTIVE_TIMEOUTS = 3;
const CRISP_FRAME_SETTLE_MS = 450;
const DEFAULT_WIDTH = 1024;
const DEFAULT_HEIGHT = 720;
const DEFAULT_DEVICE_SCALE_FACTOR = 2;
const SCREECAST_JPEG_QUALITY = 72;
const CRISP_JPEG_QUALITY = 92;
const WSL_BRIDGE_MAX_STREAM_SCALE = 1;

export interface BrowserFramePayload {
  readonly data: string;
  readonly format?: 'png' | 'jpeg';
  readonly width: number;
  readonly height: number;
  readonly timestamp: number;
}

export interface BrowserMouseInput {
  readonly action: 'move' | 'down' | 'up' | 'wheel';
  readonly x: number;
  readonly y: number;
  readonly button?: 'left' | 'middle' | 'right' | 'none';
  readonly buttons?: number;
  readonly clickCount?: number;
  readonly deltaX?: number;
  readonly deltaY?: number;
  readonly modifiers?: number;
}

export interface BrowserKeyInput {
  readonly action: 'down' | 'up' | 'char';
  readonly key: string;
  readonly code?: string;
  readonly text?: string;
  readonly modifiers?: number;
}

export interface BrowserSnapshotElement {
  readonly ref: string;
  readonly tag: string;
  readonly role?: string;
  readonly name: string;
  readonly type?: string;
  readonly value?: string;
  readonly placeholder?: string;
  readonly href?: string;
  readonly disabled?: boolean;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface BrowserSelectedElementSummary {
  readonly label: string;
  readonly tag: string;
  readonly id?: string;
  readonly selector: string;
  readonly domPath?: string;
  readonly role?: string;
  readonly accessibleName?: string;
  readonly text?: string;
  readonly attributes?: BrowserDomElement['safeAttributes'];
  readonly frameUrl?: string;
  readonly rect: BrowserDomElement['rect'];
}

export interface BrowserPageSnapshot {
  readonly url: string;
  readonly title: string;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly text: string;
  readonly elements: readonly BrowserSnapshotElement[];
  readonly selectedElement?: BrowserSelectedElementSummary;
}

const KEY_CODE_MAP: Readonly<Record<string, { readonly keyCode: number; readonly code: string; readonly text?: string }>> = {
  Enter: { keyCode: 13, code: 'Enter', text: '\r' },
  Backspace: { keyCode: 8, code: 'Backspace' },
  Tab: { keyCode: 9, code: 'Tab' },
  Escape: { keyCode: 27, code: 'Escape' },
  Delete: { keyCode: 46, code: 'Delete' },
  ArrowLeft: { keyCode: 37, code: 'ArrowLeft' },
  ArrowUp: { keyCode: 38, code: 'ArrowUp' },
  ArrowRight: { keyCode: 39, code: 'ArrowRight' },
  ArrowDown: { keyCode: 40, code: 'ArrowDown' },
  Home: { keyCode: 36, code: 'Home' },
  End: { keyCode: 35, code: 'End' },
  PageUp: { keyCode: 33, code: 'PageUp' },
  PageDown: { keyCode: 34, code: 'PageDown' },
  ' ': { keyCode: 32, code: 'Space', text: ' ' },
};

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

function findInPath(commands: readonly string[], platform: NodeJS.Platform): string | undefined {
  const finder = platform === 'win32' ? 'where' : 'which';
  for (const cmd of commands) {
    try {
      const res = spawnSync(finder, [cmd], { encoding: 'utf8', timeout: 1_500, windowsHide: true });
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
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  readonly isWsl?: boolean;
  readonly exists?: (filePath: string) => boolean;
  readonly findInPath?: (commands: readonly string[], platform: NodeJS.Platform) => string | undefined;
  readonly findPlaywright?: (platform: NodeJS.Platform, home: string) => string | undefined;
}): string | undefined {
  const env = options?.env ?? process.env;
  const platform = options?.platform ?? process.platform;
  const home = options?.home ?? homedir();
  const exists = options?.exists ?? existsSync;
  const pathFinder = options?.findInPath ?? findInPath;
  const playwrightFinder = options?.findPlaywright ?? findPlaywrightOrPuppeteerBrowser;
  const inWsl = platform === 'linux' && (options?.isWsl ?? isWslEnvironment(env));

  const explicitCandidates = [
    options?.configuredPath?.trim(),
    env.CHROME_PATH?.trim(),
    env.CHROMIUM_PATH?.trim(),
    env.PUPPETEER_EXECUTABLE_PATH?.trim(),
  ].filter((v): v is string => Boolean(v));

  for (const candidate of explicitCandidates) {
    if (exists(candidate)) return candidate;
  }

  const staticCandidates: string[] = [];
  if (platform === 'darwin') {
    staticCandidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    );
  } else if (platform === 'win32') {
    const pf = env.ProgramFiles || 'C:\\Program Files';
    const pfx86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const localApp = env.LOCALAPPDATA || join(home, 'AppData', 'Local');
    staticCandidates.push(
      join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(pfx86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(pfx86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
    );
  } else {
    staticCandidates.push(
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
    );
  }

  for (const candidate of staticCandidates) {
    if (exists(candidate)) return candidate;
  }

  const fromPath = pathFinder(
    platform === 'win32'
      ? ['chrome.exe', 'msedge.exe', 'chromium.exe']
      : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'brave-browser'],
    platform,
  );
  if (fromPath && (!inWsl || !isWslWindowsPath(fromPath))) {
    return fromPath;
  }

  const fromPlaywright = playwrightFinder(platform, home);
  if (fromPlaywright) return fromPlaywright;

  // WSL2 宿主机 Windows 浏览器仅作为最后回退（优先使用 Linux 原生浏览器或 Playwright 缓存）
  if (inWsl) {
    const wslWindowsCandidates = [
      '/mnt/c/Program Files/Google/Chrome/Application/chrome.exe',
      '/mnt/c/Program Files (x86)/Google/Chrome/Application/chrome.exe',
      '/mnt/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
      '/mnt/c/Program Files/Microsoft/Edge/Application/msedge.exe',
    ];
    for (const candidate of wslWindowsCandidates) {
      if (exists(candidate)) return candidate;
    }
  }

  return undefined;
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

const WIN_DRIVE_PATH_RE = /^[A-Za-z]:\\/u;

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
    readonly toWinPath?: (linuxPath: string) => string | undefined;
    readonly probeWinEnv?: (varName: string) => string | undefined;
    readonly scanWinBase?: () => string | undefined;
  },
): { readonly linuxDir?: string; readonly arg?: string; readonly isWslWinExe: boolean } {
  const platform = deps?.platform ?? process.platform;
  const profileDir = join(storageRoot, 'browser-profile');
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
  const winProfileDir = `${cleanBase}\\Halo\\browser-profile-${hash}`;
  const linuxMount = toWslLinuxPath(winProfileDir);
  return {
    ...(linuxMount ? { linuxDir: linuxMount } : {}),
    arg: winProfileDir,
    isWslWinExe: true,
  };
}

/** 格式化浏览器过早退出时的可读错误（识别 WSL2 Windows `.exe` 互操作失效导致的 `MZ`/`Exec format error` 报错）。 */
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
  return `Browser exited early (code=${String(code)}, signal=${String(signal)}): ${stderrBuf.slice(-200)}`;
}

const WSL_CDP_BRIDGE_CSHARP = [
  'using System;',
  'using System.IO;',
  'using System.Net;',
  'using System.Net.WebSockets;',
  'using System.Text;',
  'using System.Threading;',
  'using System.Threading.Tasks;',
  'public static class HaloCdpBridge {',
  '  public static void Run(string origin) { RunAsync(origin).GetAwaiter().GetResult(); }',
  '  private static string ResolveWsUrl(string origin) {',
  '    if (origin.StartsWith("ws://", StringComparison.OrdinalIgnoreCase) || origin.StartsWith("wss://", StringComparison.OrdinalIgnoreCase)) return origin;',
  '    using (var wc = new WebClient()) {',
  '      wc.Encoding = Encoding.UTF8;',
  '      string listJson = wc.DownloadString(origin + "/json/list");',
  '      string url = ExtractPageWs(listJson);',
  '      if (!string.IsNullOrEmpty(url)) return url;',
  '      string created = wc.UploadString(origin + "/json/new?about:blank", "PUT", "");',
  '      url = ExtractWs(created);',
  '      if (!string.IsNullOrEmpty(url)) return url;',
  '    }',
  '    throw new Exception("No debuggable browser page target available");',
  '  }',
  '  private static string ExtractPageWs(string json) {',
  '    int idx = 0;',
  '    while (true) {',
  '      int t = json.IndexOf("\\"type\\"", idx, StringComparison.Ordinal);',
  '      if (t < 0) break;',
  '      int next = json.IndexOf("\\"type\\"", t + 6, StringComparison.Ordinal);',
  '      int end = next > 0 ? next : json.Length;',
  '      string slice = json.Substring(t, end - t);',
  '      if (slice.IndexOf("\\"page\\"", StringComparison.Ordinal) >= 0) {',
  '        string ws = ExtractWs(slice);',
  '        if (!string.IsNullOrEmpty(ws)) return ws;',
  '      }',
  '      idx = t + 6;',
  '    }',
  '    return ExtractWs(json);',
  '  }',
  '  private static string ExtractWs(string s) {',
  '    int k = s.IndexOf("\\"webSocketDebuggerUrl\\"", StringComparison.Ordinal);',
  '    if (k < 0) return null;',
  '    int c = s.IndexOf(":", k + 22, StringComparison.Ordinal);',
  '    if (c < 0) return null;',
  '    int q1 = s.IndexOf("\\"", c + 1, StringComparison.Ordinal);',
  '    if (q1 < 0) return null;',
  '    int q2 = s.IndexOf("\\"", q1 + 1, StringComparison.Ordinal);',
  '    if (q2 < 0) return null;',
  '    return s.Substring(q1 + 1, q2 - q1 - 1);',
  '  }',
  '  private static async Task RunAsync(string origin) {',
  '    string wsUrl = ResolveWsUrl(origin);',
  '    var stdoutStream = Console.OpenStandardOutput();',
  '    var stdin = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));',
  '    var ws = new ClientWebSocket();',
  '    await ws.ConnectAsync(new Uri(wsUrl), CancellationToken.None);',
  '    byte[] readyBytes = Encoding.UTF8.GetBytes("{\\"__halo_ready\\":true,\\"wsUrl\\":\\"" + wsUrl.Replace("\\\\", "\\\\\\\\").Replace("\\"", "\\\\\\"") + "\\"}\\n");',
  '    stdoutStream.Write(readyBytes, 0, readyBytes.Length);',
  '    stdoutStream.Flush();',
  '    var cts = new CancellationTokenSource();',
  '    var readWs = Task.Run(async () => {',
  '      var buf = new byte[262144];',
  '      var ms = new MemoryStream(262144);',
  '      try {',
  '        while (ws.State == WebSocketState.Open && !cts.IsCancellationRequested) {',
  '          ms.SetLength(0);',
  '          WebSocketReceiveResult r;',
  '          do {',
  '            r = await ws.ReceiveAsync(new ArraySegment<byte>(buf), cts.Token);',
  '            if (r.MessageType == WebSocketMessageType.Close) return;',
  '            ms.Write(buf, 0, r.Count);',
  '          } while (!r.EndOfMessage);',
  '          int len = (int)ms.Length;',
  '          byte[] raw = ms.GetBuffer();',
  '          int writePos = 0;',
  '          bool hasCrLf = false;',
  '          for (int i = 0; i < len; i++) {',
  '            byte b = raw[i];',
  '            if (b == 10 || b == 13) { hasCrLf = true; continue; }',
  '            if (hasCrLf) raw[writePos] = b;',
  '            writePos++;',
  '          }',
  '          ms.SetLength(writePos);',
  '          ms.WriteByte(10);',
  '          stdoutStream.Write(ms.GetBuffer(), 0, writePos + 1);',
  '          stdoutStream.Flush();',
  '        }',
  '      } catch {}',
  '      finally { cts.Cancel(); }',
  '    });',
  '    var readIn = Task.Run(async () => {',
  '      try {',
  '        string line;',
  '        while ((line = await stdin.ReadLineAsync()) != null && !cts.IsCancellationRequested) {',
  '          if (line.Length == 0) continue;',
  '          byte[] bytes = Encoding.UTF8.GetBytes(line);',
  '          await ws.SendAsync(new ArraySegment<byte>(bytes), WebSocketMessageType.Text, true, cts.Token);',
  '        }',
  '      } catch {}',
  '      finally { cts.Cancel(); }',
  '    });',
  '    await Task.WhenAny(readWs, readIn);',
  '    try { await ws.CloseAsync(WebSocketCloseStatus.NormalClosure, "", CancellationToken.None); } catch {}',
  '  }',
  '}',
].join('\n');

function findWslPowerShell(): string | undefined {
  const candidates = [
    '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe',
    '/mnt/c/WINDOWS/System32/WindowsPowerShell/v1.0/powershell.exe',
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return findInPath(['powershell.exe', 'pwsh.exe'], 'linux');
}

/**
 * O(n) 按行分帧解码器：用 `Buffer[]` 累积跨 chunk 的大帧，仅在命中 `\n`（0x0a）时
 * 一次性合并并提取完整行，避免大消息到达时字符串 `+=` + `split('\n')` 带来的 O(n²) 拷贝抖动。
 */
export class Utf8LineChunkDecoder {
  private chunks: Buffer[] = [];
  private totalLength = 0;

  push(chunk: Buffer): string[] {
    if (chunk.length === 0) return [];
    const nlIndex = chunk.indexOf(0x0a);
    if (nlIndex === -1) {
      this.chunks.push(chunk);
      this.totalLength += chunk.length;
      return [];
    }

    const lines: string[] = [];
    let start = 0;
    let nextNl = nlIndex;
    while (nextNl !== -1) {
      let lineBuf: Buffer;
      if (this.chunks.length > 0) {
        if (nextNl > start) {
          this.chunks.push(chunk.subarray(start, nextNl));
          this.totalLength += nextNl - start;
        }
        lineBuf = Buffer.concat(this.chunks, this.totalLength);
        this.chunks = [];
        this.totalLength = 0;
      } else {
        lineBuf = chunk.subarray(start, nextNl);
      }
      const end = lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d ? lineBuf.length - 1 : lineBuf.length;
      lines.push(lineBuf.toString('utf8', 0, end));
      start = nextNl + 1;
      nextNl = chunk.indexOf(0x0a, start);
    }

    if (start < chunk.length) {
      const rest = chunk.subarray(start);
      this.chunks.push(rest);
      this.totalLength += rest.length;
    }
    return lines;
  }

  reset(): void {
    this.chunks = [];
    this.totalLength = 0;
  }
}

/**
 * WSL2 NAT 模式下 Linux 无法直连 Windows `127.0.0.1:<cdpPort>`：
 * 通过 Windows 内置 PowerShell + .NET `ClientWebSocket` 走标准输入输出管道转发 CDP JSON-RPC，
 * 免防火墙配置、免管理员权限、免额外依赖。
 */
export class WslCdpBridgeSocket extends EventEmitter implements CdpSocketLike {
  readyState = 0; // CONNECTING
  private readonly proc: ChildProcess;
  private readonly lineDecoder = new Utf8LineChunkDecoder();
  private stderrBuf = '';
  private closed = false;

  constructor(cdpOrigin: string, powerShellPath: string) {
    super();
    const safeOrigin = cdpOrigin.replace(/'/gu, "''");
    const script = `$ProgressPreference = 'SilentlyContinue'\nAdd-Type -TypeDefinition @'\n${WSL_CDP_BRIDGE_CSHARP}\n'@\n[HaloCdpBridge]::Run('${safeOrigin}')`;
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const cwd = existsSync('/mnt/c') ? '/mnt/c' : undefined;
    const spec = resolveWslWindowsSpawnSpec(powerShellPath, [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-EncodedCommand',
      encoded,
    ]);
    this.proc = spawn(spec.file, [...spec.args], {
      ...(cwd ? { cwd } : {}),
      ...(spec.env ? { env: spec.env } : {}),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    this.proc.stdout?.on('data', (chunk: Buffer) => {
      const lines = this.lineDecoder.push(chunk);
      for (const line of lines) {
        if (!line) continue;
        if (this.readyState === 0) {
          try {
            const parsed = JSON.parse(line) as { __halo_ready?: boolean };
            if (parsed.__halo_ready) {
              this.readyState = 1; // OPEN
              this.emit('open');
              continue;
            }
          } catch {
            // ignore non-JSON preamble
          }
          continue;
        }
        this.emit('message', line);
      }
    });

    this.proc.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      // 忽略 PowerShell -EncodedCommand 默认输出的 CLIXML 进度流
      if (text.trimStart().startsWith('#< CLIXML')) return;
      this.stderrBuf += text;
      if (this.stderrBuf.length > 2_048) this.stderrBuf = this.stderrBuf.slice(-2_048);
    });

    this.proc.once('error', (error) => {
      this.finishClose(error);
    });

    this.proc.once('exit', (code) => {
      if (this.readyState === 0 && !this.closed) {
        const detail = this.stderrBuf.trim().slice(-300) || `exit code ${String(code)}`;
        this.finishClose(new Error(`WSL CDP bridge exited before ready: ${detail}`));
      } else {
        this.finishClose();
      }
    });
  }

  send(data: string): void {
    if (this.readyState !== 1 || this.closed || !this.proc.stdin?.writable) {
      throw new Error('WSL CDP bridge is not open');
    }
    const clean = data.replace(/[\r\n]+/gu, '');
    this.proc.stdin.write(`${clean}\n`);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3; // CLOSED
    try {
      this.proc.stdin?.end();
    } catch {
      // ignore
    }
    try {
      this.proc.kill('SIGKILL');
    } catch {
      // ignore
    }
    this.emit('close');
  }

  private finishClose(error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3; // CLOSED
    if (error) {
      this.emit('error', error);
    }
    this.emit('close');
  }
}

const SNAPSHOT_SCRIPT = `(() => {
  const maxElements = __MAX_ELEMENTS__;
  const selectors = [
    'a[href]',
    'button',
    'input:not([type="hidden"])',
    'textarea',
    'select',
    '[role="button"]',
    '[role="link"]',
    '[role="textbox"]',
    '[role="checkbox"]',
    '[role="radio"]',
    '[role="tab"]',
    '[role="menuitem"]',
    '[role="combobox"]',
    '[contenteditable="true"]',
  ].join(',');

  document.querySelectorAll('[data-hd-ref]').forEach((el) => el.removeAttribute('data-hd-ref'));

  const nodes = Array.from(document.querySelectorAll(selectors));
  const elements = [];
  let seq = 1;

  for (const el of nodes) {
    if (elements.length >= maxElements) break;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) continue;
    if (rect.bottom < 0 || rect.right < 0 || rect.top > window.innerHeight * 2.5 || rect.left > window.innerWidth * 2) continue;

    const ref = 'e' + seq++;
    el.setAttribute('data-hd-ref', ref);

    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || undefined;
    const ariaLabel = el.getAttribute('aria-label') || '';
    const titleAttr = el.getAttribute('title') || '';
    const placeholder = el.getAttribute('placeholder') || undefined;
    const textContent = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
    const name = (ariaLabel || textContent || placeholder || titleAttr || el.getAttribute('name') || '').slice(0, 120);
    const type = el.getAttribute('type') || undefined;
    const href = tag === 'a' ? (el.getAttribute('href') || '').slice(0, 200) : undefined;
    const isInput = tag === 'input' || tag === 'textarea' || tag === 'select';
    const rawValue = isInput ? String(el.value ?? '') : undefined;
    const value = rawValue !== undefined ? (type === 'password' ? '***' : rawValue.slice(0, 120)) : undefined;
    const disabled = Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true');

    elements.push({
      ref,
      tag,
      ...(role ? { role } : {}),
      name,
      ...(type ? { type } : {}),
      ...(value !== undefined && value !== '' ? { value } : {}),
      ...(placeholder ? { placeholder } : {}),
      ...(href ? { href } : {}),
      ...(disabled ? { disabled: true } : {}),
      x: Math.round(rect.left + rect.width / 2),
      y: Math.round(rect.top + rect.height / 2),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    });
  }

  const rawText = (document.body?.innerText || '').replace(/\\n{3,}/g, '\\n\\n').trim();
  const text = rawText.length > 4000 ? rawText.slice(0, 4000) + '…' : rawText;

  return {
    url: window.location.href,
    title: document.title || '',
    viewport: { width: window.innerWidth, height: window.innerHeight },
    text,
    elements,
  };
})()`;

function normalizeCdpHeaders(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= 40) break;
    out[k] = typeof v === 'string' ? v.slice(0, 500) : String(v ?? '').slice(0, 500);
    count += 1;
  }
  return count > 0 ? out : undefined;
}

interface MutableNetworkEntry {
  requestId: string;
  url: string;
  method: string;
  resourceType: string;
  status?: number;
  statusText?: string;
  mimeType?: string;
  protocol?: string;
  fromCache?: boolean;
  encodedDataLength?: number;
  durationMs?: number;
  startedAt: number;
  startMonoSec?: number;
  finished: boolean;
  failed?: boolean;
  errorText?: string;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  postData?: string;
}

export interface EmbeddedBrowserManagerOptions {
  readonly storageRoot: string;
  readonly onStateChange: (state: BrowserState) => void;
  readonly onFrame: (frame: BrowserFramePayload) => void;
  readonly onAiActivity?: (action: BrowserAiActionView) => void;
  readonly onAiEnabledChange?: (enabled: boolean) => void;
  readonly configuredExecutablePath?: () => string | undefined;
  readonly initialAiEnabled?: boolean;
  readonly log?: (line: string) => void;
}

export class EmbeddedBrowserManager {
  private status: BrowserStatus = 'stopped';
  private url = 'about:blank';
  private title = '';
  private loading = false;
  private canGoBack = false;
  private canGoForward = false;
  private viewportWidth = DEFAULT_WIDTH;
  private viewportHeight = DEFAULT_HEIGHT;
  private deviceScaleFactor = DEFAULT_DEVICE_SCALE_FACTOR;
  private viewportPreset: BrowserViewportPreset = 'responsive';
  private aiEnabled: boolean;
  private mcpUrl?: string;
  private cdpUrl?: string;
  private executablePath?: string;
  private detectedExecutable?: string;
  private lastAiAction?: BrowserAiActionView;
  private consoleLogs: BrowserConsoleEntry[] = [];
  private consoleSeq = 0;
  private consoleGroupStack: number[] = [];
  private preserveConsoleLog = false;
  private lastSelectedSelector?: string;
  private lastSelectedElement?: BrowserDomElement;
  private lastSelectedUrl?: string;
  private styleSheetUrls = new Map<string, string>();
  private domCssEnabled = false;
  private domDocumentReady = false;
  private lastCommittedFrameUrl = 'about:blank';
  private networkMap = new Map<string, MutableNetworkEntry>();
  private networkOrder: string[] = [];
  private networkEmitTimer?: ReturnType<typeof setTimeout>;
  private consoleEmitTimer?: ReturnType<typeof setTimeout>;
  private error?: string;

  private child?: ChildProcess;
  private client?: CdpClient;
  private usingWslBridge = false;
  private lastFrame?: BrowserFramePayload;
  private lastFrameDigest?: string;
  private pendingFrame?: BrowserFramePayload;
  private pendingCdpAckSessionId?: number;
  private lastFrameSentAt = 0;
  private frameSeq = 0;
  private frameClientAware = false;
  private frameInFlight = false;
  private frameAckTimeouts = 0;
  private frameInFlightTimer?: ReturnType<typeof setTimeout>;
  private frameFlushTimer?: ReturnType<typeof setTimeout>;
  private crispFrameTimer?: ReturnType<typeof setTimeout>;
  private crispFrameInFlight = false;
  private mouseMoveInFlight = false;
  private pendingMouseMove?: BrowserMouseInput;
  private mouseWheelInFlight = false;
  private pendingMouseWheel?: {
    x: number;
    y: number;
    deltaX: number;
    deltaY: number;
    modifiers: number;
  };
  private navigationSeq = 0;
  private pageGeneration = 0;
  private launching?: Promise<BrowserState>;
  private disposed = false;

  constructor(private readonly options: EmbeddedBrowserManagerOptions) {
    this.aiEnabled = options.initialAiEnabled ?? true;
    this.detectedExecutable = discoverBrowserExecutable({
      configuredPath: options.configuredExecutablePath?.(),
    });
  }

  getState(): BrowserState {
    return {
      status: this.status,
      url: this.url,
      title: this.title,
      loading: this.loading,
      canGoBack: this.canGoBack,
      canGoForward: this.canGoForward,
      viewportWidth: this.viewportWidth,
      viewportHeight: this.viewportHeight,
      viewportPreset: this.viewportPreset,
      aiEnabled: this.aiEnabled,
      ...(this.mcpUrl ? { mcpUrl: this.mcpUrl } : {}),
      ...(this.cdpUrl ? { cdpUrl: this.cdpUrl } : {}),
      ...(this.executablePath ? { executablePath: this.executablePath } : {}),
      ...(this.detectedExecutable ? { detectedExecutable: this.detectedExecutable } : {}),
      ...(this.lastAiAction ? { lastAiAction: this.lastAiAction } : {}),
      consoleLogs: [...this.consoleLogs],
      preserveConsoleLog: this.preserveConsoleLog,
      networkRequests: this.networkOrder
        .map((id) => this.networkMap.get(id))
        .filter((entry): entry is MutableNetworkEntry => Boolean(entry))
        .map(({ startMonoSec: _ignore, ...rest }): BrowserNetworkEntry => ({ ...rest })),
      pageGeneration: this.pageGeneration,
      ...(this.error ? { error: this.error } : {}),
    };
  }

  getLastFrame(): BrowserFramePayload | undefined {
    return this.lastFrame;
  }

  /** Webview 完成一帧渲染后的背压回执：立即释放下一帧并通知 Chromium 继续推流。 */
  ackFrame(_timestamp?: number): void {
    if (this.disposed) return;
    this.frameClientAware = true;
    this.frameAckTimeouts = 0;
    if (this.frameInFlightTimer) {
      clearTimeout(this.frameInFlightTimer);
      this.frameInFlightTimer = undefined;
    }
    this.frameInFlight = false;
    if (this.pendingFrame) {
      this.flushPendingFrame();
    } else {
      this.flushPendingCdpAck();
    }
  }

  isAiEnabled(): boolean {
    return this.aiEnabled;
  }

  setAiEnabled(enabled: boolean): void {
    if (this.aiEnabled === enabled) return;
    this.aiEnabled = enabled;
    this.emitState();
    this.options.onAiEnabledChange?.(enabled);
  }

  setMcpUrl(url: string | undefined): void {
    if (this.mcpUrl === url) return;
    this.mcpUrl = url;
    this.emitState();
  }

  setConsoleOptions(options: { readonly preserveLog: boolean }): void {
    if (this.preserveConsoleLog === options.preserveLog) return;
    this.preserveConsoleLog = options.preserveLog;
    this.emitState();
  }

  clearConsole(): void {
    this.consoleLogs = [];
    this.consoleGroupStack = [];
    void this.client
      ?.send('Runtime.releaseObjectGroup', { objectGroup: CONSOLE_OBJECT_GROUP })
      .catch(() => undefined);
    this.emitState();
  }

  clearNetwork(): void {
    this.networkMap.clear();
    this.networkOrder = [];
    this.emitState();
  }

  async getNetworkBody(requestId: string): Promise<{
    readonly requestId: string;
    readonly body?: string;
    readonly base64Encoded?: boolean;
    readonly error?: string;
  }> {
    const client = this.client;
    if (!client?.connected) {
      return { requestId, error: 'Browser is not running' };
    }
    try {
      const res = await client.send<{ body?: string; base64Encoded?: boolean }>(
        'Network.getResponseBody',
        { requestId },
        6_000,
      );
      const rawBody = typeof res.body === 'string' ? res.body : '';
      const truncated =
        rawBody.length > MAX_NETWORK_BODY_CHARS
          ? `${rawBody.slice(0, MAX_NETWORK_BODY_CHARS)}\n… [truncated]`
          : rawBody;
      return {
        requestId,
        body: truncated,
        base64Encoded: Boolean(res.base64Encoded),
      };
    } catch (error) {
      return {
        requestId,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async ensureDomCssEnabled(client: CdpClient): Promise<boolean> {
    try {
      if (!this.domCssEnabled) {
        await client.send('DOM.enable', undefined, 3_000);
        await client.send('CSS.enable', undefined, 3_000);
        this.domCssEnabled = true;
      }
      if (!this.domDocumentReady) {
        // Chromium CDP 要求在 DOM.requestNode 前至少先请求一次文档根节点（导航触发 DOM.documentUpdated 后需重新拉取）
        await client.send('DOM.getDocument', { depth: 0 }, 3_000);
        this.domDocumentReady = true;
      }
      return true;
    } catch {
      return false;
    }
  }

  private async collectMatchedRules(
    client: CdpClient,
    selector: string,
    ancestorLabels: readonly string[],
    resolveExpression?: string,
  ): Promise<readonly BrowserCssRule[] | undefined> {
    if (!selector && !resolveExpression) return undefined;
    const ready = await this.ensureDomCssEnabled(client);
    if (!ready) return undefined;
    let objectId: string | undefined;
    try {
      const evalRes = await client.send<{ result?: { objectId?: string } }>(
        'Runtime.evaluate',
        {
          expression: resolveExpression ?? `document.querySelector(${JSON.stringify(selector)})`,
          returnByValue: false,
          awaitPromise: false,
        },
        3_000,
      );
      objectId = evalRes.result?.objectId;
      if (!objectId) return undefined;
      const nodeRes = await client.send<{ nodeId?: number }>('DOM.requestNode', { objectId }, 3_000);
      if (!nodeRes.nodeId) return undefined;
      const matched = await client.send<RawCdpMatchedStyles>(
        'CSS.getMatchedStylesForNode',
        { nodeId: nodeRes.nodeId },
        4_000,
      );
      return parseCdpMatchedStyles(matched, this.styleSheetUrls, ancestorLabels);
    } catch {
      return undefined;
    } finally {
      if (objectId) {
        void client.send('Runtime.releaseObject', { objectId }, 1_000).catch(() => undefined);
      }
    }
  }

  private async enrichElementWithStyles(
    client: CdpClient,
    element: BrowserDomElement,
    resolveExpression?: string,
  ): Promise<BrowserDomElement> {
    const ancestorLabels = element.ancestors.map((a) => a.label);
    const matchedRules = await this.collectMatchedRules(client, element.selector, ancestorLabels, resolveExpression);
    return matchedRules ? { ...element, matchedRules } : element;
  }

  private recordSelectedElement(element: BrowserDomElement): void {
    this.lastSelectedElement = element;
    this.lastSelectedUrl = this.url;
    if (element.selector) {
      this.lastSelectedSelector = element.selector;
    }
  }

  clearSelectedElement(): void {
    this.lastSelectedElement = undefined;
    this.lastSelectedSelector = undefined;
    this.lastSelectedUrl = undefined;
    if (this.client?.connected) {
      void this.client
        .send(
          'Runtime.evaluate',
          {
            expression: 'try { delete globalThis.__haloSelectedElement; } catch { globalThis.__haloSelectedElement = undefined; }',
            returnByValue: true,
            awaitPromise: false,
          },
          1_500,
        )
        .catch(() => undefined);
    }
  }

  getSelectedElement(): BrowserDomElement | undefined {
    return this.lastSelectedElement;
  }

  getSelectedElementSummary(): BrowserSelectedElementSummary | undefined {
    const el = this.lastSelectedElement;
    if (!el) return undefined;
    const text = el.visibleText || el.textPreview;
    const primarySelector = el.stableSelector || el.selector;
    return {
      label: el.label,
      tag: el.tag,
      ...(el.id ? { id: el.id } : {}),
      selector: primarySelector,
      ...(el.stableSelector && el.stableSelector !== el.selector ? { domPath: el.selector } : {}),
      ...(el.role ? { role: el.role } : {}),
      ...(el.accessibleName ? { accessibleName: el.accessibleName } : {}),
      ...(text ? { text } : {}),
      ...(el.safeAttributes ? { attributes: el.safeAttributes } : {}),
      ...(el.frameUrl ? { frameUrl: el.frameUrl } : {}),
      rect: el.rect,
    };
  }

  private buildDollarZeroPrelude(selector?: string): string {
    const fallback = selector ? `document.querySelector(${JSON.stringify(selector)})` : 'null';
    return (
      `var $0 = (globalThis.__haloSelectedElement && typeof globalThis.__haloSelectedElement.deref === 'function')` +
      ` ? globalThis.__haloSelectedElement.deref() : null;\n` +
      `if (!$0 || !$0.isConnected) $0 = ${fallback};\n`
    );
  }

  async inspectAt(x: number, y: number, includeDetail = true): Promise<BrowserDomElement | undefined> {
    const client = this.client;
    if (!client?.connected) return undefined;
    const clampedX = Math.max(0, Math.min(this.viewportWidth, Math.round(x)));
    const clampedY = Math.max(0, Math.min(this.viewportHeight, Math.round(y)));
    const pointLookupExpr = `(() => {
      let curDoc = document;
      let curX = ${clampedX};
      let curY = ${clampedY};
      let offsetX = 0;
      let offsetY = 0;
      let el = curDoc.elementFromPoint(curX, curY);
      for (let guard = 0; guard < 12 && el; guard += 1) {
        if (el.shadowRoot && typeof el.shadowRoot.elementFromPoint === 'function') {
          const inner = el.shadowRoot.elementFromPoint(curX, curY);
          if (inner && inner !== el) {
            el = inner;
            continue;
          }
        }
        if (el.tagName === 'IFRAME') {
          try {
            const frameDoc = el.contentDocument;
            if (frameDoc && typeof frameDoc.elementFromPoint === 'function') {
              const r = el.getBoundingClientRect();
              const nextX = curX - r.left;
              const nextY = curY - r.top;
              const inner = frameDoc.elementFromPoint(nextX, nextY);
              if (inner) {
                offsetX += r.left;
                offsetY += r.top;
                curX = nextX;
                curY = nextY;
                curDoc = frameDoc;
                el = inner;
                continue;
              }
            }
          } catch {}
        }
        break;
      }
      return { el, offsetX, offsetY };
    })()`;
    try {
      const res = await client.send<{ result?: { value?: BrowserDomElement | null } }>(
        'Runtime.evaluate',
        {
          expression: `(() => {
            ${DOM_INSPECT_SERIALIZER}
            const hit = ${pointLookupExpr};
            const el = hit && hit.el;
            if (!el) return null;
            if (${includeDetail ? 'true' : 'false'}) {
              try {
                if (typeof WeakRef === 'function') {
                  Object.defineProperty(globalThis, '__haloSelectedElement', {
                    value: new WeakRef(el),
                    configurable: true,
                    writable: true,
                    enumerable: false,
                  });
                }
              } catch {}
            }
            return serializeElement(el, {
              includeDetail: ${includeDetail ? 'true' : 'false'},
              viewportOffset: { x: hit.offsetX || 0, y: hit.offsetY || 0 },
            });
          })()`,
          returnByValue: true,
          awaitPromise: false,
        },
        4_000,
      );
      const el = res.result?.value ?? undefined;
      if (!el) return undefined;
      if (!includeDetail) return el;
      const enriched = await this.enrichElementWithStyles(client, el, `(${pointLookupExpr}).el`);
      this.recordSelectedElement(enriched);
      return enriched;
    } catch {
      return undefined;
    }
  }

  async selectElement(
    selector: string,
    scrollIntoView = false,
    implicit = false,
  ): Promise<BrowserDomElement | undefined> {
    const client = this.client;
    if (!client?.connected) return undefined;
    try {
      const res = await client.send<{ result?: { value?: BrowserDomElement | null } }>(
        'Runtime.evaluate',
        {
          expression: `(() => {
            ${DOM_INSPECT_SERIALIZER}
            const el = document.querySelector(${JSON.stringify(selector)});
            if (!el) return null;
            if (${scrollIntoView ? 'true' : 'false'}) {
              el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
            }
            if (${implicit ? 'false' : 'true'}) {
              try {
                if (typeof WeakRef === 'function') {
                  Object.defineProperty(globalThis, '__haloSelectedElement', {
                    value: new WeakRef(el),
                    configurable: true,
                    writable: true,
                    enumerable: false,
                  });
                }
              } catch {}
            }
            return serializeElement(el, { includeDetail: true });
          })()`,
          returnByValue: true,
          awaitPromise: false,
        },
        4_000,
      );
      if (scrollIntoView) {
        void this.captureQuickFrame('png');
      }
      const el = res.result?.value ?? undefined;
      if (!el) return undefined;
      const enriched = await this.enrichElementWithStyles(client, el);
      if (!implicit) {
        this.recordSelectedElement(enriched);
      }
      return enriched;
    } catch {
      return undefined;
    }
  }

  async hoverElement(selector?: string): Promise<BrowserDomElement | undefined> {
    const client = this.client;
    const trimmed = selector?.trim();
    if (!client?.connected || !trimmed) return undefined;
    try {
      const res = await client.send<{ result?: { value?: BrowserDomElement | null } }>(
        'Runtime.evaluate',
        {
          expression: `(() => {
            ${DOM_INSPECT_SERIALIZER}
            const el = document.querySelector(${JSON.stringify(trimmed)});
            if (!el) return null;
            return serializeElement(el, { includeDetail: false });
          })()`,
          returnByValue: true,
          awaitPromise: false,
        },
        3_000,
      );
      return res.result?.value ?? undefined;
    } catch {
      return undefined;
    }
  }

  async getDomChildren(selector: string): Promise<{ readonly children: readonly BrowserDomTreeNode[]; readonly hasMore: boolean }> {
    const client = this.client;
    if (!client?.connected) return { children: [], hasMore: false };
    try {
      const res = await client.send<{
        result?: { value?: { children?: readonly BrowserDomTreeNode[]; hasMore?: boolean } };
      }>(
        'Runtime.evaluate',
        {
          expression: buildGetDomChildrenScript(selector),
          returnByValue: true,
          awaitPromise: false,
        },
        4_000,
      );
      return {
        children: res.result?.value?.children ?? [],
        hasMore: Boolean(res.result?.value?.hasMore),
      };
    } catch {
      return { children: [], hasMore: false };
    }
  }

  async deleteElement(selector: string): Promise<BrowserDomElement | undefined> {
    const client = this.client;
    if (!client?.connected) return undefined;
    try {
      const res = await client.send<{ result?: { value?: BrowserDomElement | null } }>(
        'Runtime.evaluate',
        {
          expression: `(() => {
            ${DOM_INSPECT_SERIALIZER}
            const el = document.querySelector(${JSON.stringify(selector)});
            if (!el || el === document.documentElement || el === document.body) return null;
            const fallback = el.previousElementSibling || el.nextElementSibling || el.parentElement || document.body;
            el.remove();
            return serializeElement(fallback, { includeDetail: true });
          })()`,
          returnByValue: true,
          awaitPromise: false,
        },
        4_000,
      );
      const el = res.result?.value ?? undefined;
      if (!el) return undefined;
      await this.captureQuickFrame('png');
      const enriched = await this.enrichElementWithStyles(client, el);
      this.recordSelectedElement(enriched);
      return enriched;
    } catch {
      return undefined;
    }
  }

  async searchDom(query: string): Promise<BrowserDomElement | undefined> {
    const client = this.client;
    if (!client?.connected || !query.trim()) return undefined;
    try {
      const res = await client.send<{ result?: { value?: string | null } }>(
        'Runtime.evaluate',
        {
          expression: buildSearchDomScript(query),
          returnByValue: true,
          awaitPromise: false,
        },
        4_000,
      );
      const matchedSelector = res.result?.value;
      if (!matchedSelector) return undefined;
      return this.selectElement(matchedSelector, true);
    } catch {
      return undefined;
    }
  }

  /** 页内查找（零 DOM 侵入，优先使用 CSS Custom Highlight API 高亮匹配并滚动至当前命中项）。 */
  async findInPage(params: {
    readonly query: string;
    readonly caseSensitive?: boolean;
    readonly direction?: 'next' | 'prev';
    readonly clear?: boolean;
  }): Promise<{ readonly query: string; readonly activeIndex: number; readonly total: number }> {
    const query = params.clear ? '' : params.query;
    const caseSensitive = Boolean(params.caseSensitive);
    const direction = params.direction;
    const client = this.client;
    if (!client?.connected) {
      return { query, activeIndex: 0, total: 0 };
    }
    try {
      const res = await client.send<{
        result?: { value?: { activeIndex: number; total: number } };
      }>(
        'Runtime.evaluate',
        {
          expression: `(() => {
            const query = ${JSON.stringify(query)};
            const caseSensitive = ${JSON.stringify(caseSensitive)};
            const direction = ${JSON.stringify(direction ?? null)};
            const STYLE_ID = '__halo-find-highlight-style';
            const clearAll = () => {
              try {
                if (typeof CSS !== 'undefined' && CSS.highlights) {
                  CSS.highlights.delete('halo-find');
                  CSS.highlights.delete('halo-find-active');
                }
              } catch {}
              globalThis.__haloFindState = null;
            };
            if (!query) {
              clearAll();
              return { activeIndex: 0, total: 0 };
            }
            const needle = caseSensitive ? query : query.toLowerCase();
            const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA', 'TITLE']);
            const ranges = [];
            const root = document.body || document.documentElement;
            if (root && typeof document.createTreeWalker === 'function') {
              const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
              let node;
              while ((node = walker.nextNode())) {
                if (ranges.length >= 500) break;
                const parent = node.parentElement;
                if (!parent || SKIP.has(parent.tagName)) continue;
                const style = getComputedStyle(parent);
                if (style.display === 'none' || style.visibility === 'hidden') continue;
                const raw = node.nodeValue || '';
                if (!raw) continue;
                const hay = caseSensitive ? raw : raw.toLowerCase();
                let pos = 0;
                while (pos <= hay.length - needle.length) {
                  const idx = hay.indexOf(needle, pos);
                  if (idx < 0) break;
                  const range = document.createRange();
                  range.setStart(node, idx);
                  range.setEnd(node, idx + query.length);
                  const rect = range.getBoundingClientRect();
                  if (rect.width > 0 || rect.height > 0) {
                    ranges.push(range);
                    if (ranges.length >= 500) break;
                  }
                  pos = idx + Math.max(1, needle.length);
                }
              }
            }
            const total = ranges.length;
            if (total === 0) {
              clearAll();
              return { activeIndex: 0, total: 0 };
            }
            const prev = globalThis.__haloFindState;
            let activeIdx = 0;
            if (prev && prev.query === query && prev.caseSensitive === caseSensitive && typeof prev.index === 'number') {
              if (direction === 'next') activeIdx = (prev.index + 1) % total;
              else if (direction === 'prev') activeIdx = (prev.index - 1 + total) % total;
              else activeIdx = Math.max(0, Math.min(total - 1, prev.index));
            }
            globalThis.__haloFindState = { query, caseSensitive, index: activeIdx };
            const activeRange = ranges[activeIdx];
            if (activeRange) {
              const el = activeRange.startContainer.parentElement;
              if (el && typeof el.scrollIntoView === 'function') {
                el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
              }
            }
            try {
              if (typeof CSS !== 'undefined' && CSS.highlights && typeof Highlight === 'function') {
                if (!document.getElementById(STYLE_ID)) {
                  const styleEl = document.createElement('style');
                  styleEl.id = STYLE_ID;
                  styleEl.textContent = '::highlight(halo-find){background-color:rgba(250,204,21,0.45);color:inherit;}::highlight(halo-find-active){background-color:rgba(249,115,22,0.75);color:#fff;}';
                  (document.head || document.documentElement).appendChild(styleEl);
                }
                const otherRanges = ranges.filter((_, i) => i !== activeIdx);
                if (otherRanges.length > 0) CSS.highlights.set('halo-find', new Highlight(...otherRanges));
                else CSS.highlights.delete('halo-find');
                if (activeRange) CSS.highlights.set('halo-find-active', new Highlight(activeRange));
                else CSS.highlights.delete('halo-find-active');
              }
            } catch {}
            return { activeIndex: activeIdx + 1, total };
          })()`,
          returnByValue: true,
          awaitPromise: false,
        },
        4_000,
      );
      await this.captureQuickFrame('png');
      const val = res.result?.value;
      return {
        query,
        activeIndex: typeof val?.activeIndex === 'number' ? val.activeIndex : 0,
        total: typeof val?.total === 'number' ? val.total : 0,
      };
    } catch {
      return { query, activeIndex: 0, total: 0 };
    }
  }

  async editElementStyle(selector: string, property: string, value: string): Promise<BrowserDomElement | undefined> {
    const client = this.client;
    if (!client?.connected) return undefined;
    const rawVal = value.trim();
    const isImportant = /!\s*important$/iu.test(rawVal);
    const cleanVal = isImportant ? rawVal.replace(/\s*!\s*important$/iu, '').trim() : rawVal;
    try {
      const res = await client.send<{ result?: { value?: BrowserDomElement | null } }>(
        'Runtime.evaluate',
        {
          expression: `(() => {
            ${DOM_INSPECT_SERIALIZER}
            const el = document.querySelector(${JSON.stringify(selector)});
            if (!el) return null;
            const prop = ${JSON.stringify(property.trim())};
            const val = ${JSON.stringify(cleanVal)};
            if (val === '') {
              el.style.removeProperty(prop);
            } else {
              el.style.setProperty(prop, val, ${isImportant ? "'important'" : "''"});
            }
            return serializeElement(el, { includeDetail: true });
          })()`,
          returnByValue: true,
          awaitPromise: false,
        },
        4_000,
      );
      const el = res.result?.value ?? undefined;
      if (!el) return undefined;
      await this.captureQuickFrame('png');
      const enriched = await this.enrichElementWithStyles(client, el);
      this.recordSelectedElement(enriched);
      return enriched;
    } catch {
      return undefined;
    }
  }

  async evalConsole(expression: string, selectedSelector?: string): Promise<void> {
    const trimmed = expression.trim();
    if (!trimmed) return;
    this.pushConsole('info', trimmed, { kind: 'command' });
    const client = this.client;
    if (!client?.connected) {
      this.pushConsole('error', 'Browser is not running', { kind: 'exception' });
      return;
    }

    const selector = selectedSelector?.trim() || this.lastSelectedSelector;
    const usesDollarZero = /(?:^|[^.\w$])\$0(?![\w$])/u.test(trimmed);
    const isBareObjectLiteral =
      trimmed.startsWith('{') &&
      trimmed.endsWith('}') &&
      !trimmed.includes(';') &&
      !/\b(?:return|const|let|var|if|for|while|function|class|try|throw)\b/u.test(trimmed);
    const bodyExpr = isBareObjectLiteral ? `(${trimmed})` : trimmed;
    const evalExpr =
      usesDollarZero && (selector || this.lastSelectedElement)
        ? `${this.buildDollarZeroPrelude(selector)}${bodyExpr}`
        : bodyExpr;

    try {
      const res = await client.send<{
        result?: Record<string, unknown>;
        exceptionDetails?: {
          text?: unknown;
          url?: unknown;
          lineNumber?: unknown;
          columnNumber?: unknown;
          exception?: unknown;
          stackTrace?: unknown;
        };
      }>(
        'Runtime.evaluate',
        {
          expression: evalExpr,
          awaitPromise: true,
          returnByValue: false,
          generatePreview: true,
          includeCommandLineAPI: true,
          replMode: true,
          objectGroup: CONSOLE_OBJECT_GROUP,
        },
        8_000,
      );
      if (res.exceptionDetails) {
        const exceptionArg = res.exceptionDetails.exception
          ? cdpRemoteObjectToArg(res.exceptionDetails.exception)
          : undefined;
        const stackTrace = extractStackFrames(res.exceptionDetails.stackTrace, {
          url: res.exceptionDetails.url,
          lineNumber: res.exceptionDetails.lineNumber,
          columnNumber: res.exceptionDetails.columnNumber,
        });
        const errText = (
          exceptionArg?.description ||
          (typeof res.exceptionDetails.text === 'string' ? res.exceptionDetails.text : '') ||
          'Evaluation error'
        ).slice(0, 2_000);
        this.pushConsole('error', errText, {
          kind: 'exception',
          ...(exceptionArg ? { args: [exceptionArg] } : {}),
          ...(stackTrace[0] ? { source: stackTrace[0] } : {}),
          ...(stackTrace.length > 0 ? { stackTrace } : {}),
        });
        return;
      }
      const arg = cdpRemoteObjectToArg(res.result);
      const formattedText = arg.type === 'string' ? JSON.stringify(arg.value ?? '') : formatArgText(arg, true);
      this.pushConsole('log', formattedText.slice(0, 2_000), {
        kind: 'result',
        args: [arg],
      });
      this.scheduleCrispFrame(120);
    } catch (error) {
      this.pushConsole('error', (error instanceof Error ? error.message : String(error)).slice(0, 2_000), {
        kind: 'exception',
      });
    }
  }

  async getConsoleObject(objectId: string): Promise<{
    readonly objectId: string;
    readonly properties?: readonly BrowserConsoleProperty[];
    readonly error?: string;
  }> {
    const client = this.client;
    if (!client?.connected) {
      return { objectId, error: 'Browser is not running' };
    }
    try {
      const res = await client.send<{
        result?: unknown;
        internalProperties?: unknown;
      }>(
        'Runtime.getProperties',
        {
          objectId,
          ownProperties: true,
          accessorPropertiesOnly: false,
          generatePreview: true,
        },
        5_000,
      );
      const properties = cdpPropertyDescriptorsToProperties(res.result, res.internalProperties);
      const entriesIdx = properties.findIndex((p) => p.internal && p.name === '[[Entries]]' && p.value.objectId);
      if (entriesIdx >= 0) {
        const entriesProp = properties[entriesIdx]!;
        const entriesRes = await client
          .send<{ result?: unknown }>(
            'Runtime.getProperties',
            {
              objectId: entriesProp.value.objectId!,
              ownProperties: true,
              generatePreview: true,
            },
            3_000,
          )
          .catch(() => undefined);
        if (entriesRes?.result) {
          const entryItems = cdpPropertyDescriptorsToProperties(entriesRes.result).filter((p) => /^\d+$/u.test(p.name));
          if (entryItems.length > 0) {
            properties[entriesIdx] = {
              ...entriesProp,
              value: {
                ...entriesProp.value,
                preview: entryItems,
              },
            };
          }
        }
      }
      return { objectId, properties };
    } catch (error) {
      return {
        objectId,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async completeConsole(
    expression: string,
    selectedSelector?: string,
  ): Promise<{ readonly prefix: string; readonly items: readonly string[] }> {
    const target = extractCompletionTarget(expression);
    if (!target) return { prefix: '', items: [] };
    if (!target.receiver && !target.prefix) return { prefix: '', items: [] };

    const client = this.client;
    if (!client?.connected) {
      return { prefix: target.prefix, items: [] };
    }

    const selector = selectedSelector?.trim() || this.lastSelectedSelector;
    let targetExpr = 'globalThis';
    let needsDollarZero = false;
    if (target.receiver) {
      if (target.receiver === '$0' || target.receiver.startsWith('$0.')) {
        if (!selector) return { prefix: target.prefix, items: [] };
        needsDollarZero = true;
      }
      targetExpr = target.receiver;
    }

    const helperExpr = `(() => {
      ${needsDollarZero ? `var $0 = document.querySelector(${JSON.stringify(selector)});` : ''}
      var target = ${targetExpr};
      if (target === null || target === undefined) return [];
      var obj = typeof target === 'object' || typeof target === 'function' ? target : Object(target);
      var prefix = ${JSON.stringify(target.prefix)};
      var seen = new Set();
      var cur = obj;
      for (var depth = 0; cur && depth < 4; depth += 1) {
        var names = Object.getOwnPropertyNames(cur);
        for (var i = 0; i < names.length; i += 1) {
          var key = names[i];
          if (key === '__proto__') continue;
          if (!prefix || key.startsWith(prefix)) seen.add(key);
        }
        cur = Object.getPrototypeOf(cur);
      }
      return Array.from(seen).slice(0, 60);
    })()`;

    try {
      const res = await client.send<{ result?: { value?: unknown } }>(
        'Runtime.evaluate',
        {
          expression: helperExpr,
          returnByValue: true,
          awaitPromise: false,
          throwOnSideEffect: true,
        },
        1_500,
      );
      const rawItems = Array.isArray(res.result?.value)
        ? res.result.value.filter((v): v is string => typeof v === 'string')
        : [];
      const merged = new Set<string>(rawItems);
      if (!target.receiver) {
        for (const cmd of COMMAND_LINE_COMPLETIONS) {
          if (cmd.startsWith(target.prefix)) merged.add(cmd);
        }
      }
      const items = [...merged].sort((a, b) => a.localeCompare(b)).slice(0, 30);
      return { prefix: target.prefix, items };
    } catch {
      return { prefix: target.prefix, items: [] };
    }
  }

  async ensureRunning(url?: string): Promise<void> {
    if (this.status === 'running' && this.client?.connected) {
      return;
    }
    const next = await this.launch(url ? { url } : undefined);
    if (next.status !== 'running' || !this.client?.connected) {
      throw new Error(next.error || 'Failed to launch embedded browser');
    }
  }

  async launch(params?: {
    readonly url?: string;
    readonly cdpUrl?: string;
    readonly executablePath?: string;
    readonly width?: number;
    readonly height?: number;
    readonly deviceScaleFactor?: number;
  }): Promise<BrowserState> {
    if (this.launching) {
      const state = await this.launching;
      if (params?.url?.trim() && this.status === 'running' && this.client?.connected) {
        const nextUrl = normalizeBrowserUrl(params.url);
        if (nextUrl !== this.url) {
          await this.navigate(nextUrl).catch(() => undefined);
          return this.getState();
        }
      }
      return state;
    }
    this.launching = this.doLaunch(params).finally(() => {
      this.launching = undefined;
    });
    return this.launching;
  }

  private clampDeviceScaleFactor(raw?: number): number {
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return this.deviceScaleFactor;
    return Math.round(Math.max(1, Math.min(2, raw)) * 100) / 100;
  }

  private async doLaunch(params?: {
    readonly url?: string;
    readonly cdpUrl?: string;
    readonly executablePath?: string;
    readonly width?: number;
    readonly height?: number;
    readonly deviceScaleFactor?: number;
  }): Promise<BrowserState> {
    await this.stopInternal(false);

    if (params?.width) this.viewportWidth = Math.max(320, Math.min(2_560, Math.round(params.width)));
    if (params?.height) this.viewportHeight = Math.max(240, Math.min(2_000, Math.round(params.height)));
    if (params?.deviceScaleFactor !== undefined) {
      this.deviceScaleFactor = this.clampDeviceScaleFactor(params.deviceScaleFactor);
    }

    let targetUrl = 'about:blank';
    if (params?.url?.trim()) {
      try {
        targetUrl = normalizeBrowserUrl(params.url);
      } catch (err) {
        this.status = 'error';
        this.error = err instanceof Error ? err.message : String(err);
        this.emitState();
        return this.getState();
      }
    }

    this.status = 'starting';
    this.error = undefined;
    this.loading = true;
    this.emitState();

    try {
      let cdpHttpOrigin: string;
      let launchedWslWinExe = false;
      const requestedCdp = params?.cdpUrl?.trim();

      if (requestedCdp) {
        cdpHttpOrigin = requestedCdp.replace(/\/+$/u, '');
        this.executablePath = cdpHttpOrigin;
      } else {
        const execPath = discoverBrowserExecutable({
          configuredPath: params?.executablePath?.trim() || this.options.configuredExecutablePath?.(),
        });
        this.detectedExecutable = execPath;
        if (!execPath) {
          throw new Error(
            '未检测到本地 Chrome / Edge / Chromium 浏览器。请在连接设置中指定浏览器路径，或连接到已开启 --remote-debugging-port 的 CDP 地址。',
          );
        }
        this.executablePath = execPath;
        launchedWslWinExe = process.platform === 'linux' && /\.exe$/iu.test(execPath);
        cdpHttpOrigin = await this.spawnChromium(execPath);
      }

      const client = await this.connectCdpClient(cdpHttpOrigin, launchedWslWinExe);
      this.client = client;
      this.cdpUrl = cdpHttpOrigin;

      client.onClose(() => {
        if (this.client !== client) return;
        this.client = undefined;
        if (!this.disposed && this.status !== 'stopped') {
          this.status = 'stopped';
          this.loading = false;
          this.cdpUrl = undefined;
          this.emitState();
        }
      });

      this.wireCdpEvents(client);

      await Promise.all([
        client.send('Page.enable'),
        client.send('Runtime.enable'),
        client.send('Log.enable').catch(() => undefined),
        client.send('Network.enable').catch(() => undefined),
        this.applyViewportMetrics(client),
      ]);

      await this.startScreencast(client);

      this.status = 'running';
      this.loading = false;
      this.error = undefined;
      this.emitState();

      if (targetUrl !== 'about:blank') {
        try {
          await this.navigate(targetUrl);
        } catch (navError) {
          if (!this.client?.connected) {
            throw navError;
          }
          // 浏览器进程与 CDP 已成功就绪；初始页面导航失败（如本地端口尚未启动）仅记录页面错误，不终止浏览器实例
          this.options.log?.(
            `EmbeddedBrowser initial navigation failed: ${navError instanceof Error ? navError.message : String(navError)}`,
          );
          await this.syncNavigationState();
          if (!this.lastFrame) {
            await this.captureQuickFrame('png');
          }
        }
      } else {
        await this.syncNavigationState();
        await this.captureQuickFrame('png');
      }

      return this.getState();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.options.log?.(`EmbeddedBrowser launch failed: ${msg}`);
      await this.stopInternal(false);
      this.status = 'error';
      this.error = msg;
      this.loading = false;
      this.emitState();
      return this.getState();
    }
  }

  async stop(): Promise<void> {
    this.error = undefined;
    await this.stopInternal(true);
  }

  private async stopInternal(emit: boolean): Promise<void> {
    if (this.frameFlushTimer) {
      clearTimeout(this.frameFlushTimer);
      this.frameFlushTimer = undefined;
    }
    if (this.frameInFlightTimer) {
      clearTimeout(this.frameInFlightTimer);
      this.frameInFlightTimer = undefined;
    }
    if (this.crispFrameTimer) {
      clearTimeout(this.crispFrameTimer);
      this.crispFrameTimer = undefined;
    }
    if (this.networkEmitTimer) {
      clearTimeout(this.networkEmitTimer);
      this.networkEmitTimer = undefined;
    }
    if (this.consoleEmitTimer) {
      clearTimeout(this.consoleEmitTimer);
      this.consoleEmitTimer = undefined;
    }
    this.pendingFrame = undefined;
    this.pendingCdpAckSessionId = undefined;
    this.lastFrameDigest = undefined;
    this.frameInFlight = false;
    this.frameAckTimeouts = 0;
    this.crispFrameInFlight = false;
    this.usingWslBridge = false;
    this.mouseMoveInFlight = false;
    this.pendingMouseMove = undefined;
    this.mouseWheelInFlight = false;
    this.pendingMouseWheel = undefined;
    this.styleSheetUrls.clear();
    this.domCssEnabled = false;
    this.domDocumentReady = false;
    this.lastSelectedElement = undefined;
    this.lastSelectedSelector = undefined;
    this.lastSelectedUrl = undefined;

    const client = this.client;
    this.client = undefined;
    const child = this.child;
    this.child = undefined;
    if (client) {
      try {
        await client.send('Page.stopScreencast', undefined, 1_000).catch(() => undefined);
        // 由我们拉起的浏览器进程（尤其是 WSL2 下的 Windows Chrome）先通过 CDP 优雅关闭，确保立即释放 NTFS profile 锁
        if (child) {
          await client.send('Browser.close', undefined, 1_000).catch(() => undefined);
        }
      } catch {
        // ignore
      }
      client.close();
    }

    if (child) {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }

    this.status = 'stopped';
    this.loading = false;
    this.cdpUrl = undefined;
    this.lastFrame = undefined;
    this.pageGeneration += 1;
    if (emit && !this.disposed) {
      this.emitState();
    }
  }

  async navigate(rawUrl: string): Promise<{ readonly url: string; readonly title: string }> {
    const normalized = normalizeBrowserUrl(rawUrl);
    await this.ensureRunning();
    const client = this.requireClient();
    const navSeq = ++this.navigationSeq;
    const prevUrl = this.url;

    this.loading = true;
    this.url = normalized;
    this.error = undefined;
    this.emitState();

    const loadWait = this.waitForLoadEvent(client, 15_000);
    try {
      const navResult = await client.send<{ frameId?: string; loaderId?: string; errorText?: string }>(
        'Page.navigate',
        { url: normalized },
      );
      if (navResult.errorText) {
        loadWait.cancel();
        await this.captureQuickFrame('png');
        throw new Error(`Navigation failed: ${navResult.errorText}`);
      }
      if (!navResult.loaderId) {
        // 同文档导航（如仅切换 #hash 或重复提交相同地址）：Chrome 不会触发 loadEventFired，避免白等 15 秒
        if (normalized === prevUrl) {
          await client.send('Page.reload', { ignoreCache: false });
          await loadWait.promise;
        } else {
          loadWait.cancel();
          await this.sleep(60);
        }
      } else {
        await loadWait.promise;
      }
      if (navSeq !== this.navigationSeq) {
        return { url: this.url, title: this.title };
      }
      await this.syncNavigationState();
      // 跨域导航在 Chromium --headless=new 下会切换 RenderFrameHost，重新挂载 screencast 防止画面卡死在旧页面
      await this.restartScreencast(client);
      await this.captureQuickFrame('png');
      this.scheduleCrispFrame(350);
      return { url: this.url, title: this.title };
    } catch (error) {
      loadWait.cancel();
      if (navSeq === this.navigationSeq) {
        this.loading = false;
        this.error = error instanceof Error ? error.message : String(error);
        this.emitState();
      }
      throw error;
    }
  }

  async goBack(): Promise<{ readonly url: string; readonly title: string }> {
    const client = this.requireClient();
    const history = await client.send<{
      currentIndex: number;
      entries: readonly { id: number; url: string; title: string }[];
    }>('Page.getNavigationHistory');
    if (history.currentIndex > 0) {
      const target = history.entries[history.currentIndex - 1];
      if (target) {
        this.loading = true;
        this.emitState();
        const loadWait = this.waitForLoadEvent(client, 10_000);
        try {
          await client.send('Page.navigateToHistoryEntry', { entryId: target.id });
          await loadWait.promise;
        } finally {
          loadWait.cancel();
        }
        await this.syncNavigationState();
        await this.restartScreencast(client);
        await this.captureQuickFrame('png');
        this.scheduleCrispFrame(300);
      }
    }
    return { url: this.url, title: this.title };
  }

  async goForward(): Promise<{ readonly url: string; readonly title: string }> {
    const client = this.requireClient();
    const history = await client.send<{
      currentIndex: number;
      entries: readonly { id: number; url: string; title: string }[];
    }>('Page.getNavigationHistory');
    if (history.currentIndex + 1 < history.entries.length) {
      const target = history.entries[history.currentIndex + 1];
      if (target) {
        this.loading = true;
        this.emitState();
        const loadWait = this.waitForLoadEvent(client, 10_000);
        try {
          await client.send('Page.navigateToHistoryEntry', { entryId: target.id });
          await loadWait.promise;
        } finally {
          loadWait.cancel();
        }
        await this.syncNavigationState();
        await this.restartScreencast(client);
        await this.captureQuickFrame('png');
        this.scheduleCrispFrame(300);
      }
    }
    return { url: this.url, title: this.title };
  }

  async reload(): Promise<{ readonly url: string; readonly title: string }> {
    const client = this.requireClient();
    if (this.error && this.url && this.url !== 'about:blank') {
      return this.navigate(this.url);
    }
    this.loading = true;
    this.error = undefined;
    this.lastSelectedElement = undefined;
    this.lastSelectedSelector = undefined;
    this.lastSelectedUrl = undefined;
    this.pageGeneration += 1;
    this.emitState();
    const loadWait = this.waitForLoadEvent(client, 15_000);
    try {
      await client.send('Page.reload', { ignoreCache: false });
      await loadWait.promise;
    } finally {
      loadWait.cancel();
    }
    await this.syncNavigationState();
    await this.restartScreencast(client);
    await this.captureQuickFrame('png');
    this.scheduleCrispFrame(300);
    return { url: this.url, title: this.title };
  }

  async resize(
    width: number,
    height: number,
    preset?: BrowserViewportPreset,
    deviceScaleFactor?: number,
  ): Promise<void> {
    const nextW = Math.max(320, Math.min(2_560, Math.round(width)));
    const nextH = Math.max(240, Math.min(2_000, Math.round(height)));
    const nextPreset = preset ?? this.viewportPreset;
    const nextDpr = deviceScaleFactor !== undefined ? this.clampDeviceScaleFactor(deviceScaleFactor) : this.deviceScaleFactor;
    if (
      nextW === this.viewportWidth &&
      nextH === this.viewportHeight &&
      nextPreset === this.viewportPreset &&
      nextDpr === this.deviceScaleFactor
    ) {
      return;
    }
    this.viewportWidth = nextW;
    this.viewportHeight = nextH;
    this.viewportPreset = nextPreset;
    this.deviceScaleFactor = nextDpr;
    this.emitState();

    if (!this.client?.connected) return;
    try {
      await this.restartScreencast(this.client);
      await this.captureQuickFrame('png');
    } catch {
      // ignore transient resize errors
    }
  }

  async dispatchMouse(input: BrowserMouseInput): Promise<void> {
    const client = this.client;
    if (!client?.connected) return;
    const x = Math.max(0, Math.min(this.viewportWidth, Math.round(input.x)));
    const y = Math.max(0, Math.min(this.viewportHeight, Math.round(input.y)));
    const modifiers = input.modifiers ?? 0;

    if (input.action === 'wheel') {
      const deltaX = input.deltaX ?? 0;
      const deltaY = input.deltaY ?? 0;
      if (this.mouseWheelInFlight) {
        if (this.pendingMouseWheel) {
          this.pendingMouseWheel.x = x;
          this.pendingMouseWheel.y = y;
          this.pendingMouseWheel.deltaX += deltaX;
          this.pendingMouseWheel.deltaY += deltaY;
          this.pendingMouseWheel.modifiers = modifiers;
        } else {
          this.pendingMouseWheel = { x, y, deltaX, deltaY, modifiers };
        }
        return;
      }
      this.mouseWheelInFlight = true;
      let cur: { x: number; y: number; deltaX: number; deltaY: number; modifiers: number } | undefined = {
        x,
        y,
        deltaX,
        deltaY,
        modifiers,
      };
      try {
        while (cur && this.client === client && client.connected) {
          await client.send('Input.dispatchMouseEvent', {
            type: 'mouseWheel',
            x: cur.x,
            y: cur.y,
            deltaX: cur.deltaX,
            deltaY: cur.deltaY,
            modifiers: cur.modifiers,
          });
          cur = this.pendingMouseWheel;
          this.pendingMouseWheel = undefined;
        }
      } finally {
        this.mouseWheelInFlight = false;
        this.pendingMouseWheel = undefined;
      }
      return;
    }

    if (input.action === 'move') {
      const normalizedMove: BrowserMouseInput = {
        ...input,
        x,
        y,
        modifiers,
      };
      if (this.mouseMoveInFlight) {
        this.pendingMouseMove = normalizedMove;
        return;
      }
      this.mouseMoveInFlight = true;
      let cur: BrowserMouseInput | undefined = normalizedMove;
      try {
        while (cur && this.client === client && client.connected) {
          const inferredButton =
            cur.button ??
            (cur.buttons && (cur.buttons & 1) !== 0 ? 'left' : 'none');
          await client.send('Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x: cur.x,
            y: cur.y,
            button: inferredButton,
            ...(cur.buttons !== undefined ? { buttons: cur.buttons } : {}),
            clickCount: cur.clickCount ?? 0,
            modifiers: cur.modifiers ?? 0,
          });
          cur = this.pendingMouseMove;
          this.pendingMouseMove = undefined;
        }
      } finally {
        this.mouseMoveInFlight = false;
        this.pendingMouseMove = undefined;
      }
      return;
    }

    // 点击/释放事件自带精确坐标，丢弃尚未发出的过期 move，确保即时响应
    this.pendingMouseMove = undefined;
    const typeMap = {
      down: 'mousePressed',
      up: 'mouseReleased',
    } as const;

    const inferredButton = input.button ?? 'left';

    await client.send('Input.dispatchMouseEvent', {
      type: typeMap[input.action],
      x,
      y,
      button: inferredButton,
      ...(input.buttons !== undefined ? { buttons: input.buttons } : {}),
      clickCount: input.clickCount ?? 1,
      modifiers,
    });
  }

  async copySelection(cut = false): Promise<string> {
    const client = this.client;
    if (!client?.connected) return '';
    try {
      const res = await client.send<{ result?: { value?: string } }>(
        'Runtime.evaluate',
        {
          expression: `(() => {
            let active = document.activeElement;
            while (active && active.shadowRoot && active.shadowRoot.activeElement) {
              active = active.shadowRoot.activeElement;
            }
            if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) {
              const start = typeof active.selectionStart === 'number' ? active.selectionStart : 0;
              const end = typeof active.selectionEnd === 'number' ? active.selectionEnd : 0;
              if (end > start) {
                const value = String(active.value ?? '');
                const selected = value.slice(start, end);
                if (${cut ? 'true' : 'false'} && !active.readOnly && !active.disabled) {
                  const next = value.slice(0, start) + value.slice(end);
                  const proto = active.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
                  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
                  if (setter) setter.call(active, next);
                  else active.value = next;
                  active.setSelectionRange(start, start);
                  active.dispatchEvent(new Event('input', { bubbles: true }));
                }
                return selected;
              }
            }
            const sel = window.getSelection();
            const text = sel ? sel.toString() : '';
            if (${cut ? 'true' : 'false'} && text) {
              try { document.execCommand('cut'); } catch {}
            }
            return text;
          })()`,
          returnByValue: true,
          awaitPromise: false,
        },
        4_000,
      );
      const text = typeof res.result?.value === 'string' ? res.result.value : '';
      if (cut && text) {
        await this.captureQuickFrame('png');
      }
      return text;
    } catch {
      return '';
    }
  }

  async pasteText(text: string): Promise<void> {
    const client = this.client;
    if (!client?.connected || !text) return;
    await client.send('Input.insertText', { text });
    await this.captureQuickFrame('png');
  }

  async selectAll(): Promise<void> {
    const client = this.client;
    if (!client?.connected) return;
    try {
      await client.send(
        'Runtime.evaluate',
        {
          expression: `(() => {
            let active = document.activeElement;
            while (active && active.shadowRoot && active.shadowRoot.activeElement) {
              active = active.shadowRoot.activeElement;
            }
            if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA') && typeof active.select === 'function') {
              active.select();
              return;
            }
            if (active && active.isContentEditable) {
              const range = document.createRange();
              range.selectNodeContents(active);
              const sel = window.getSelection();
              if (sel) {
                sel.removeAllRanges();
                sel.addRange(range);
              }
              return;
            }
            try {
              if (document.execCommand('selectAll')) return;
            } catch {}
            const sel = window.getSelection();
            if (sel && document.body) {
              sel.selectAllChildren(document.body);
            }
          })()`,
          returnByValue: true,
          awaitPromise: false,
        },
        4_000,
      );
      await this.captureQuickFrame('png');
    } catch {
      // ignore
    }
  }

  async dispatchKey(input: BrowserKeyInput): Promise<void> {
    const client = this.client;
    if (!client?.connected) return;
    const modifiers = input.modifiers ?? 0;

    if (input.action === 'char') {
      const text = input.text ?? input.key;
      if (text) {
        await client.send('Input.insertText', { text });
      }
      return;
    }

    const mapped = KEY_CODE_MAP[input.key];
    const hasModifier = (modifiers & (1 | 2 | 4)) !== 0; // Alt / Ctrl / Meta

    if (input.action === 'down' && !mapped && !hasModifier && input.key.length === 1) {
      await client.send('Input.insertText', { text: input.key });
      return;
    }

    const type = input.action === 'down' ? 'rawKeyDown' : 'keyUp';
    const keyCode = mapped?.keyCode ?? (input.key.length === 1 ? input.key.toUpperCase().charCodeAt(0) : 0);
    const hasAccel = (modifiers & (2 | 4)) !== 0 && (modifiers & 1) === 0;
    const hasShift = (modifiers & 8) !== 0;
    const lowerKey = input.key.toLowerCase();
    const commands =
      input.action === 'down' && hasAccel
        ? lowerKey === 'z'
          ? [hasShift ? 'redo' : 'undo']
          : lowerKey === 'y' && !hasShift
            ? ['redo']
            : undefined
        : undefined;

    await client.send('Input.dispatchKeyEvent', {
      type,
      key: input.key,
      code: input.code ?? mapped?.code ?? '',
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
      modifiers,
      ...(commands ? { commands } : {}),
      ...(input.action === 'down' && mapped?.text && !hasModifier ? { text: mapped.text, unmodifiedText: mapped.text } : {}),
    });
  }

  // ---- AI 自动化原语（供 BrowserMcpServer 调用，实时同步画面与操作高亮） ----

  async aiNavigate(url: string): Promise<{ readonly url: string; readonly title: string }> {
    this.recordAiAction('browser_navigate', `打开 ${url}`);
    const result = await this.navigate(url);
    return result;
  }

  async aiSnapshot(maxElements = 60): Promise<BrowserPageSnapshot> {
    await this.ensureRunning();
    this.recordAiAction('browser_snapshot', '读取页面结构与可交互元素');
    const client = this.requireClient();
    const clamped = Math.max(10, Math.min(150, Math.round(maxElements)));
    const expression = SNAPSHOT_SCRIPT.replace('__MAX_ELEMENTS__', String(clamped));
    const evalRes = await client.send<{
      result?: { value?: BrowserPageSnapshot };
      exceptionDetails?: { text?: string };
    }>('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: false,
    });
    if (evalRes.exceptionDetails) {
      throw new Error(evalRes.exceptionDetails.text || 'Failed to collect page snapshot');
    }
    const snap = evalRes.result?.value;
    if (!snap) {
      throw new Error('Empty page snapshot');
    }
    this.url = snap.url || this.url;
    this.title = snap.title || this.title;
    this.emitState();
    const selectedElement = this.getSelectedElementSummary();
    return selectedElement ? { ...snap, selectedElement } : snap;
  }

  /** 读取用户在内置浏览器中当前选中/高亮的 DOM 区块详情（实时刷新页面状态，断连/移除时回退缓存）。 */
  async aiGetSelectedElement(): Promise<Record<string, unknown>> {
    this.recordAiAction('browser_selected_element', '读取当前选中的页面元素');
    const cached = this.lastSelectedElement;
    if (!cached) {
      return {
        selected: false,
        url: this.url,
        title: this.title,
        message: 'No element is currently selected in the Halo built-in browser.',
      };
    }

    let live: BrowserDomElement | undefined;
    let stale = false;
    const client = this.client;
    if (client?.connected) {
      try {
        const fallbackLookup = this.lastSelectedSelector
          ? `document.querySelector(${JSON.stringify(this.lastSelectedSelector)})`
          : 'null';
        const res = await client.send<{ result?: { value?: BrowserDomElement | null } }>(
          'Runtime.evaluate',
          {
            expression: `(() => {
              ${DOM_INSPECT_SERIALIZER}
              let el = (globalThis.__haloSelectedElement && typeof globalThis.__haloSelectedElement.deref === 'function')
                ? globalThis.__haloSelectedElement.deref()
                : null;
              if (!el || !el.isConnected) el = ${fallbackLookup};
              if (!el || !el.isConnected) return null;
              return serializeElement(el, { includeDetail: true });
            })()`,
            returnByValue: true,
            awaitPromise: false,
          },
          4_000,
        );
        if (res.result?.value) {
          live = await this.enrichElementWithStyles(
            client,
            res.result.value,
            `(() => { const w = globalThis.__haloSelectedElement?.deref?.(); return (w && w.isConnected) ? w : ${fallbackLookup}; })()`,
          );
          this.recordSelectedElement(live);
        } else {
          stale = true;
        }
      } catch {
        stale = true;
      }
    } else {
      stale = true;
    }

    const target = live ?? cached;
    const text = target.visibleText || target.textPreview;
    const matchedRules = target.matchedRules
      ?.filter((r) => r.origin !== 'user-agent' && r.declarations.length > 0)
      .slice(0, 6)
      .map((r) => ({
        selector: r.selector,
        ...(r.source ? { source: r.source } : {}),
        origin: r.origin,
        ...(r.inheritedFrom ? { inheritedFrom: r.inheritedFrom } : {}),
        declarations: r.declarations
          .filter((d) => !d.disabled && !d.overridden)
          .slice(0, 12)
          .map((d) => `${d.name}: ${d.value}${d.important ? ' !important' : ''}`),
      }));

    return {
      selected: true,
      ...(stale ? { stale: true } : {}),
      url: this.lastSelectedUrl || this.url,
      title: this.title,
      viewport: { width: this.viewportWidth, height: this.viewportHeight },
      label: target.label,
      tag: target.tag,
      ...(target.id ? { id: target.id } : {}),
      classes: target.classes,
      selector: target.stableSelector || target.selector,
      ...(target.stableSelector && target.stableSelector !== target.selector ? { domPath: target.selector } : {}),
      ...(target.role ? { role: target.role } : {}),
      ...(target.accessibleName ? { accessibleName: target.accessibleName } : {}),
      ...(text ? { text } : {}),
      ...(target.safeAttributes ? { attributes: target.safeAttributes } : {}),
      ...(target.frameUrl ? { frameUrl: target.frameUrl } : {}),
      rect: target.rect,
      computedStyles: target.computedStyles,
      ...(matchedRules && matchedRules.length > 0 ? { matchedRules } : {}),
      outerHtml: target.outerHtml,
    };
  }

  async aiClick(args: {
    readonly ref?: string;
    readonly selector?: string;
    readonly x?: number;
    readonly y?: number;
    readonly button?: 'left' | 'middle' | 'right';
    readonly doubleClick?: boolean;
  }): Promise<{ readonly x: number; readonly y: number; readonly label?: string }> {
    await this.ensureRunning();
    const coords = await this.resolveTargetCoords(args);
    const button = args.button ?? 'left';
    const label = coords.label || args.ref || args.selector || `(${coords.x}, ${coords.y})`;
    this.recordAiAction('browser_click', `点击 ${label}`, coords.x, coords.y);

    await this.dispatchMouse({ action: 'move', x: coords.x, y: coords.y, button: 'none' });
    await this.dispatchMouse({ action: 'down', x: coords.x, y: coords.y, button, clickCount: 1 });
    await this.dispatchMouse({ action: 'up', x: coords.x, y: coords.y, button, clickCount: 1 });
    if (args.doubleClick) {
      await this.dispatchMouse({ action: 'down', x: coords.x, y: coords.y, button, clickCount: 2 });
      await this.dispatchMouse({ action: 'up', x: coords.x, y: coords.y, button, clickCount: 2 });
    }
    await this.sleep(120);
    await this.syncNavigationState();
    return coords;
  }

  async aiType(args: {
    readonly ref?: string;
    readonly selector?: string;
    readonly text: string;
    readonly clear?: boolean;
    readonly submit?: boolean;
  }): Promise<{ readonly typed: number }> {
    await this.ensureRunning();
    const client = this.requireClient();

    if (args.ref || args.selector) {
      const coords = await this.resolveTargetCoords({ ref: args.ref, selector: args.selector });
      this.recordAiAction('browser_type', `输入文本到 ${coords.label || args.ref || args.selector}`, coords.x, coords.y);
      await this.dispatchMouse({ action: 'move', x: coords.x, y: coords.y, button: 'none' });
      await this.dispatchMouse({ action: 'down', x: coords.x, y: coords.y, button: 'left', clickCount: 1 });
      await this.dispatchMouse({ action: 'up', x: coords.x, y: coords.y, button: 'left', clickCount: 1 });
    } else {
      this.recordAiAction('browser_type', `输入文本（${args.text.length} 字符）`);
    }

    if (args.clear) {
      await client.send('Runtime.evaluate', {
        expression: `(() => {
          const el = document.activeElement;
          if (!el) return;
          if ('value' in el) {
            const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            if (setter) setter.call(el, '');
            else el.value = '';
            el.dispatchEvent(new Event('input', { bubbles: true }));
          } else if (el.isContentEditable) {
            el.textContent = '';
          }
        })()`,
      });
    }

    if (args.text) {
      await client.send('Input.insertText', { text: args.text });
    }
    if (args.submit) {
      await this.dispatchKey({ action: 'down', key: 'Enter' });
      await this.dispatchKey({ action: 'up', key: 'Enter' });
    }
    await this.sleep(100);
    await this.syncNavigationState();
    return { typed: args.text.length };
  }

  async aiPressKey(args: { readonly key: string; readonly modifiers?: number }): Promise<void> {
    await this.ensureRunning();
    this.recordAiAction('browser_press_key', `按键 ${args.key}`);
    await this.dispatchKey({ action: 'down', key: args.key, modifiers: args.modifiers });
    await this.dispatchKey({ action: 'up', key: args.key, modifiers: args.modifiers });
    await this.sleep(80);
    await this.syncNavigationState();
  }

  async aiScroll(args: {
    readonly deltaY?: number;
    readonly deltaX?: number;
    readonly x?: number;
    readonly y?: number;
    readonly selector?: string;
  }): Promise<void> {
    await this.ensureRunning();
    const deltaX = args.deltaX ?? 0;
    const deltaY = args.deltaY ?? 480;
    let x = args.x ?? Math.round(this.viewportWidth / 2);
    let y = args.y ?? Math.round(this.viewportHeight / 2);
    if (args.selector) {
      const resolved = await this.resolveTargetCoords({ selector: args.selector });
      x = resolved.x;
      y = resolved.y;
    }
    this.recordAiAction('browser_scroll', `滚动 (${deltaX}, ${deltaY})`, x, y);
    await this.dispatchMouse({ action: 'wheel', x, y, deltaX, deltaY });
    await this.sleep(120);
  }

  async aiScreenshot(args?: { readonly fullPage?: boolean }): Promise<{
    readonly data: string;
    readonly mimeType: 'image/png';
    readonly url: string;
    readonly title: string;
    readonly width: number;
    readonly height: number;
  }> {
    await this.ensureRunning();
    this.recordAiAction('browser_screenshot', args?.fullPage ? '截取整页画面' : '截取当前视口画面');
    const client = this.requireClient();
    const res = await client.send<{ data: string }>('Page.captureScreenshot', {
      format: 'png',
      ...(args?.fullPage ? { captureBeyondViewport: true } : {}),
    });
    return {
      data: res.data,
      mimeType: 'image/png',
      url: this.url,
      title: this.title,
      width: this.viewportWidth,
      height: this.viewportHeight,
    };
  }

  /** 按视口元素包围盒裁剪 PNG 截图（用于用户批注元素回传对话），不记录为 AI 操作。 */
  async captureElementScreenshot(rect: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  }): Promise<{ readonly data: string; readonly mediaType: 'image/png' } | undefined> {
    if (this.status !== 'running' || !this.client) return undefined;
    const pad = 8;
    const maxW = Math.max(1, this.viewportWidth);
    const maxH = Math.max(1, this.viewportHeight);
    const vx = Math.max(0, Math.floor(rect.x - pad));
    const vy = Math.max(0, Math.floor(rect.y - pad));
    const right = Math.min(maxW, Math.ceil(rect.x + rect.width + pad));
    const bottom = Math.min(maxH, Math.ceil(rect.y + rect.height + pad));
    const width = Math.max(1, right - vx);
    const height = Math.max(1, bottom - vy);
    // getBoundingClientRect() 返回视口相对坐标，而 CDP Page.captureScreenshot clip 使用页面文档坐标，需叠加当前滚动偏移
    let scrollX = 0;
    let scrollY = 0;
    try {
      const metrics = await this.client.send<{
        cssVisualViewport?: { pageX?: number; pageY?: number };
        cssLayoutViewport?: { pageX?: number; pageY?: number };
        visualViewport?: { pageX?: number; pageY?: number };
      }>('Page.getLayoutMetrics');
      scrollX =
        metrics?.cssVisualViewport?.pageX ??
        metrics?.cssLayoutViewport?.pageX ??
        metrics?.visualViewport?.pageX ??
        0;
      scrollY =
        metrics?.cssVisualViewport?.pageY ??
        metrics?.cssLayoutViewport?.pageY ??
        metrics?.visualViewport?.pageY ??
        0;
    } catch {
      // 忽略布局指标查询失败，回退为 0 滚动偏移
    }
    const x = Math.max(0, Math.floor(scrollX + vx));
    const y = Math.max(0, Math.floor(scrollY + vy));
    try {
      const res = await this.client.send<{ data: string }>('Page.captureScreenshot', {
        format: 'png',
        clip: { x, y, width, height, scale: 1 },
      });
      if (!res?.data) return undefined;
      return { data: res.data, mediaType: 'image/png' };
    } catch {
      return undefined;
    }
  }

  async aiEvaluate(expression: string): Promise<{ readonly value?: unknown; readonly error?: string }> {
    await this.ensureRunning();
    this.recordAiAction('browser_evaluate', '执行页面脚本');
    const client = this.requireClient();
    const usesDollarZero = /(?:^|[^.\w$])\$0(?![\w$])/u.test(expression);
    const evalExpression =
      usesDollarZero && (this.lastSelectedSelector || this.lastSelectedElement)
        ? `${this.buildDollarZeroPrelude(this.lastSelectedSelector)}${expression}`
        : expression;
    const res = await client.send<{
      result?: { value?: unknown; description?: string; type?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>('Runtime.evaluate', {
      expression: evalExpression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      return { error: res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Evaluation failed' };
    }
    return { value: res.result?.value !== undefined ? res.result.value : res.result?.description };
  }

  aiConsole(args?: { readonly limit?: number; readonly level?: string }): readonly BrowserConsoleEntry[] {
    const limit = Math.max(1, Math.min(MAX_CONSOLE_LOGS, args?.limit ?? 30));
    const filtered = args?.level
      ? this.consoleLogs.filter((entry) => entry.level === args.level)
      : this.consoleLogs;
    return filtered.slice(-limit);
  }

  async aiWait(args: {
    readonly ms?: number;
    readonly selector?: string;
    readonly text?: string;
    readonly timeoutMs?: number;
  }): Promise<{ readonly matched: boolean }> {
    await this.ensureRunning();
    const timeoutMs = Math.max(100, Math.min(30_000, args.timeoutMs ?? 8_000));
    if (!args.selector && !args.text) {
      const waitMs = Math.max(50, Math.min(15_000, args.ms ?? 1_000));
      this.recordAiAction('browser_wait', `等待 ${waitMs}ms`);
      await this.sleep(waitMs);
      return { matched: true };
    }
    this.recordAiAction('browser_wait', `等待 ${args.selector || args.text}`);
    const client = this.requireClient();
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const checkExpr = args.selector
        ? `Boolean(document.querySelector(${JSON.stringify(args.selector)}))`
        : `Boolean(document.body && document.body.innerText && document.body.innerText.includes(${JSON.stringify(args.text ?? '')}))`;
      const res = await client.send<{ result?: { value?: boolean } }>('Runtime.evaluate', {
        expression: checkExpr,
        returnByValue: true,
      });
      if (res.result?.value) {
        return { matched: true };
      }
      await this.sleep(200);
    }
    return { matched: false };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.stopInternal(false);
  }

  // ---- 内部实现 ----

  private requireClient(): CdpClient {
    if (!this.client?.connected) {
      throw new Error('Embedded browser is not running');
    }
    return this.client;
  }

  private recordAiAction(tool: string, summary: string, x?: number, y?: number): void {
    const action: BrowserAiActionView = {
      tool,
      summary,
      at: Date.now(),
      ...(x !== undefined ? { x } : {}),
      ...(y !== undefined ? { y } : {}),
    };
    this.lastAiAction = action;
    this.emitState();
    this.options.onAiActivity?.(action);
  }

  private async resolveTargetCoords(args: {
    readonly ref?: string;
    readonly selector?: string;
    readonly x?: number;
    readonly y?: number;
  }): Promise<{ readonly x: number; readonly y: number; readonly label?: string }> {
    if (args.x !== undefined && args.y !== undefined) {
      return { x: Math.round(args.x), y: Math.round(args.y) };
    }
    const selector = args.ref
      ? `[data-hd-ref=${JSON.stringify(args.ref.replace(/^@/u, ''))}]`
      : args.selector?.trim();
    if (!selector) {
      throw new Error('Please provide ref, selector, or (x, y) coordinates');
    }
    const client = this.requireClient();
    const res = await client.send<{
      result?: { value?: { found: boolean; x?: number; y?: number; label?: string } };
    }>('Runtime.evaluate', {
      expression: `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return { found: false };
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        const rect = el.getBoundingClientRect();
        const label = (el.getAttribute('aria-label') || el.innerText || el.getAttribute('placeholder') || el.tagName).replace(/\\s+/g, ' ').trim().slice(0, 60);
        return {
          found: true,
          x: Math.round(rect.left + rect.width / 2),
          y: Math.round(rect.top + rect.height / 2),
          label,
        };
      })()`,
      returnByValue: true,
    });
    const value = res.result?.value;
    if (!value?.found || value.x === undefined || value.y === undefined) {
      throw new Error(`Element not found: ${args.ref || selector}`);
    }
    return { x: value.x, y: value.y, ...(value.label ? { label: value.label } : {}) };
  }

  private async spawnChromium(execPath: string): Promise<string> {
    const resolved = resolveChromiumUserDataDir(this.options.storageRoot, execPath);
    if (resolved.linuxDir) {
      await mkdir(resolved.linuxDir, { recursive: true }).catch(() => undefined);
    }

    const args = [
      '--headless=new',
      '--remote-debugging-port=0',
      '--remote-debugging-address=127.0.0.1',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-crash-reporter',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--disable-extensions',
      '--disable-popup-blocking',
      `--window-size=${this.viewportWidth},${this.viewportHeight}`,
      ...(resolved.arg ? [`--user-data-dir=${resolved.arg}`] : []),
      'about:blank',
    ];

    const spec = resolveWslWindowsSpawnSpec(execPath, args);
    const cwd = resolved.isWslWinExe && existsSync('/mnt/c') ? '/mnt/c' : undefined;
    if (spec.viaInit) {
      this.options.log?.(
        `WSL2 binfmt_misc WSLInterop unavailable; launching Windows browser via ${spec.file}: ${execPath}`,
      );
    }
    const child = spawn(spec.file, [...spec.args], {
      ...(cwd ? { cwd } : {}),
      ...(spec.env ? { env: spec.env } : {}),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;

    const cdpOrigin = await new Promise<string>((resolve, reject) => {
      let settled = false;
      let stderrBuf = '';

      const finish = (err?: Error, origin?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(origin!);
      };

      const timer = setTimeout(() => {
        finish(new Error(`Timed out waiting for Chromium CDP endpoint (${stderrBuf.slice(-240)})`));
      }, 15_000);

      const handleChunk = (chunk: Buffer) => {
        stderrBuf += chunk.toString('utf8');
        if (stderrBuf.length > 8_192) stderrBuf = stderrBuf.slice(-8_192);
        const match = /DevTools listening on ws:\/\/([^/\s]+)/u.exec(stderrBuf);
        if (match?.[1]) {
          finish(undefined, `http://${match[1]}`);
        }
      };

      child.stderr?.on('data', handleChunk);
      child.stdout?.on('data', handleChunk);
      child.once('error', (error) => finish(error));
      child.once('exit', (code, signal) => {
        if (this.child === child) this.child = undefined;
        finish(new Error(formatChromiumEarlyExitError(code, signal, stderrBuf, execPath)));
      });
    });

    child.once('exit', () => {
      if (this.child !== child) return;
      this.child = undefined;
      if (!this.disposed && this.status !== 'stopped') {
        void this.stopInternal(true);
      }
    });

    return cdpOrigin;
  }

  private async connectCdpClient(cdpHttpOrigin: string, preferWslBridgeFallback: boolean): Promise<CdpClient> {
    try {
      const wsUrl = await this.resolvePageTargetWsUrl(cdpHttpOrigin, preferWslBridgeFallback ? 1_500 : undefined);
      this.usingWslBridge = false;
      return await CdpClient.connect(wsUrl);
    } catch (directError) {
      if (!preferWslBridgeFallback) throw directError;
      const psPath = findWslPowerShell();
      if (!psPath) throw directError;
      this.options.log?.(
        `WSL2 direct CDP fetch to ${cdpHttpOrigin} failed (${directError instanceof Error ? directError.message : String(directError)}); falling back to Windows stdio CDP bridge`,
      );
      const client = await CdpClient.connect(cdpHttpOrigin, {
        timeoutMs: 15_000,
        socketFactory: (origin) => new WslCdpBridgeSocket(origin, psPath),
      });
      this.usingWslBridge = true;
      return client;
    }
  }

  private async resolvePageTargetWsUrl(cdpHttpOrigin: string, timeoutMs?: number): Promise<string> {
    if (/^wss?:\/\//iu.test(cdpHttpOrigin)) return cdpHttpOrigin;
    const listUrl = `${cdpHttpOrigin}/json/list`;
    const signal = timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined;
    const res = await fetch(listUrl, signal ? { signal } : undefined);
    if (!res.ok) {
      throw new Error(`CDP /json/list failed (${res.status})`);
    }
    const targets = (await res.json()) as { type?: string; webSocketDebuggerUrl?: string }[];
    const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    if (page?.webSocketDebuggerUrl) {
      return page.webSocketDebuggerUrl;
    }
    const createRes = await fetch(`${cdpHttpOrigin}/json/new?about:blank`, {
      method: 'PUT',
      ...(signal ? { signal } : {}),
    });
    if (createRes.ok) {
      const created = (await createRes.json()) as { webSocketDebuggerUrl?: string };
      if (created.webSocketDebuggerUrl) return created.webSocketDebuggerUrl;
    }
    throw new Error('No debuggable browser page target available');
  }

  private wireCdpEvents(client: CdpClient): void {
    client.on('Page.screencastFrame', (params) => {
      const data = typeof params.data === 'string' ? params.data : '';
      const sessionId = typeof params.sessionId === 'number' ? params.sessionId : undefined;
      const meta = (params.metadata as { deviceWidth?: number; deviceHeight?: number } | undefined) ?? {};
      if (!data) {
        this.ackCdpScreencast(sessionId);
        return;
      }
      this.enqueueFrame(
        {
          data,
          format: 'jpeg',
          width: meta.deviceWidth ?? this.viewportWidth,
          height: meta.deviceHeight ?? this.viewportHeight,
          timestamp: Date.now(),
        },
        sessionId,
      );
      this.scheduleCrispFrame(CRISP_FRAME_SETTLE_MS);
    });

    client.on('Page.frameNavigated', (params) => {
      const frame = params.frame as { parentId?: string; url?: string } | undefined;
      if (frame && !frame.parentId && frame.url) {
        if (frame.url.startsWith('chrome-error://')) {
          return;
        }
        this.url = frame.url;
        this.error = undefined;
        if (frame.url !== 'about:blank') {
          if (this.preserveConsoleLog) {
            if (this.lastCommittedFrameUrl !== 'about:blank' || this.consoleLogs.length > 0) {
              this.pushConsole('info', `Navigated to ${frame.url}`, { kind: 'browser' });
            }
          } else if (this.consoleLogs.length > 0 || this.consoleGroupStack.length > 0) {
            this.consoleLogs = [];
            this.consoleGroupStack = [];
            void client
              .send('Runtime.releaseObjectGroup', { objectGroup: CONSOLE_OBJECT_GROUP })
              .catch(() => undefined);
          }
        }
        this.lastSelectedElement = undefined;
        this.lastSelectedSelector = undefined;
        this.lastSelectedUrl = undefined;
        this.pageGeneration += 1;
        this.lastCommittedFrameUrl = frame.url;
        this.emitState();
        void this.syncNavigationState();
      }
    });

    client.on('Page.navigatedWithinDocument', (params) => {
      const nextUrl = typeof params.url === 'string' ? params.url : '';
      if (nextUrl) {
        this.url = nextUrl;
        this.emitState();
        void this.syncNavigationState();
      }
    });

    client.on('Page.windowOpen', (params) => {
      const targetUrl = typeof params.url === 'string' ? params.url.trim() : '';
      if (targetUrl && targetUrl !== 'about:blank') {
        void this.navigate(targetUrl).catch(() => undefined);
      }
    });

    client.on('Page.loadEventFired', () => {
      this.loading = false;
      void this.syncNavigationState();
      this.scheduleCrispFrame(150);
    });

    client.on('Page.javascriptDialogOpening', () => {
      void client.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => undefined);
    });

    client.on('Runtime.consoleAPICalled', (params) => {
      const rawType = typeof params.type === 'string' ? params.type : 'log';
      if (rawType === 'clear') {
        if (!this.preserveConsoleLog) {
          this.consoleLogs = [];
          this.consoleGroupStack = [];
          void client
            .send('Runtime.releaseObjectGroup', { objectGroup: CONSOLE_OBJECT_GROUP })
            .catch(() => undefined);
          this.pushConsole('info', 'Console was cleared', { kind: 'browser' });
        }
        return;
      }
      if (rawType === 'endGroup') {
        this.consoleGroupStack.pop();
        return;
      }

      const level: BrowserConsoleLevel =
        rawType === 'error' || rawType === 'assert'
          ? 'error'
          : rawType === 'warning'
            ? 'warn'
            : rawType === 'info'
              ? 'info'
              : rawType === 'debug'
                ? 'debug'
                : 'log';

      const rawArgs = Array.isArray(params.args) ? params.args : [];
      const args = rawArgs.map((item) => cdpRemoteObjectToArg(item));
      const stackFrames = extractStackFrames(params.stackTrace);
      const source = stackFrames[0];
      const groupDepth = this.consoleGroupStack.length;
      const parentGroupId = this.consoleGroupStack.at(-1);
      const timestamp =
        typeof params.timestamp === 'number' && Number.isFinite(params.timestamp) && params.timestamp > 1e12
          ? Math.round(params.timestamp)
          : Date.now();

      if (rawType === 'startGroup' || rawType === 'startGroupCollapsed') {
        const kind = rawType === 'startGroupCollapsed' ? 'groupCollapsed' : 'group';
        const { text, formatted } = formatConsoleArgs(args);
        const nextGroupId = this.consoleSeq + 1;
        const entry = this.pushConsole(
          level,
          text || 'console.group',
          {
            kind,
            ...(args.length > 0 ? { args } : {}),
            ...(formatted ? { formatted } : {}),
            ...(source ? { source } : {}),
            ...(groupDepth > 0 ? { groupDepth } : {}),
            groupId: nextGroupId,
            ...(parentGroupId !== undefined ? { parentGroupId } : {}),
          },
          timestamp,
        );
        this.consoleGroupStack.push(entry.id);
        return;
      }

      const { text: baseText, formatted: baseFormatted } = formatConsoleArgs(args);
      if (rawType === 'table') {
        const table = extractConsoleTable(args[0]);
        this.pushConsole(
          level,
          baseText || 'console.table',
          {
            kind: 'table',
            ...(table ? { table } : {}),
            ...(args.length > 0 ? { args } : {}),
            ...(baseFormatted ? { formatted: baseFormatted } : {}),
            ...(source ? { source } : {}),
            ...(groupDepth > 0 ? { groupDepth } : {}),
            ...(parentGroupId !== undefined ? { parentGroupId } : {}),
          },
          timestamp,
        );
        return;
      }

      const needsPrefix = rawType === 'assert' && !baseText.startsWith('Assertion failed');
      const text = needsPrefix
        ? (baseText ? `Assertion failed: ${baseText}` : 'Assertion failed')
        : rawType === 'trace' && !baseText
          ? 'console.trace'
          : baseText;
      if (!text && args.length === 0) return;

      const formatted =
        needsPrefix && baseFormatted
          ? ([{ text: 'Assertion failed: ' }, ...baseFormatted] as readonly BrowserConsoleFormattedSegment[])
          : baseFormatted;
      const includeStack =
        (rawType === 'error' || rawType === 'assert' || rawType === 'warning' || rawType === 'trace') &&
        stackFrames.length > 0;

      this.pushConsole(
        level,
        text,
        {
          kind: 'console',
          ...(args.length > 0 ? { args } : {}),
          ...(formatted ? { formatted } : {}),
          ...(source ? { source } : {}),
          ...(includeStack ? { stackTrace: stackFrames } : {}),
          ...(groupDepth > 0 ? { groupDepth } : {}),
          ...(parentGroupId !== undefined ? { parentGroupId } : {}),
        },
        timestamp,
      );
    });

    client.on('Runtime.exceptionThrown', (params) => {
      const details = params.exceptionDetails as
        | {
            text?: unknown;
            url?: unknown;
            lineNumber?: unknown;
            columnNumber?: unknown;
            exception?: unknown;
            stackTrace?: unknown;
          }
        | undefined;
      const exceptionArg = details?.exception ? cdpRemoteObjectToArg(details.exception) : undefined;
      const stackFrames = extractStackFrames(details?.stackTrace, {
        url: details?.url,
        lineNumber: details?.lineNumber,
        columnNumber: details?.columnNumber,
      });
      const source = stackFrames[0];
      const groupDepth = this.consoleGroupStack.length;
      const parentGroupId = this.consoleGroupStack.at(-1);
      const text = (
        exceptionArg?.description ||
        (typeof details?.text === 'string' ? details.text : '') ||
        'Uncaught exception'
      ).slice(0, 2_000);
      this.pushConsole('error', text, {
        kind: 'exception',
        ...(exceptionArg ? { args: [exceptionArg] } : {}),
        ...(source ? { source } : {}),
        ...(stackFrames.length > 0 ? { stackTrace: stackFrames } : {}),
        ...(groupDepth > 0 ? { groupDepth } : {}),
        ...(parentGroupId !== undefined ? { parentGroupId } : {}),
      });
    });

    client.on('Log.entryAdded', (params) => {
      const entry = params.entry as
        | {
            level?: unknown;
            text?: unknown;
            url?: unknown;
            lineNumber?: unknown;
            stackTrace?: unknown;
            timestamp?: unknown;
          }
        | undefined;
      if (!entry) return;
      const text = typeof entry.text === 'string' ? entry.text.trim().slice(0, 2_000) : '';
      if (!text) return;
      const level: BrowserConsoleLevel =
        entry.level === 'error'
          ? 'error'
          : entry.level === 'warning'
            ? 'warn'
            : entry.level === 'info'
              ? 'info'
              : entry.level === 'verbose'
                ? 'debug'
                : 'log';
      const stackFrames = extractStackFrames(entry.stackTrace, {
        url: entry.url,
        lineNumber: entry.lineNumber,
      });
      const source = stackFrames[0];
      const groupDepth = this.consoleGroupStack.length;
      const parentGroupId = this.consoleGroupStack.at(-1);
      const timestamp =
        typeof entry.timestamp === 'number' && Number.isFinite(entry.timestamp) && entry.timestamp > 1e12
          ? Math.round(entry.timestamp)
          : Date.now();
      this.pushConsole(
        level,
        text,
        {
          kind: 'browser',
          ...(source ? { source } : {}),
          ...(stackFrames.length > 0 ? { stackTrace: stackFrames } : {}),
          ...(groupDepth > 0 ? { groupDepth } : {}),
          ...(parentGroupId !== undefined ? { parentGroupId } : {}),
        },
        timestamp,
      );
    });

    client.on('Network.requestWillBeSent', (params) => {
      const requestId = typeof params.requestId === 'string' ? params.requestId : '';
      const request = params.request as { url?: string; method?: string; headers?: unknown; postData?: string } | undefined;
      if (!requestId || !request?.url) return;
      if (request.url.startsWith('data:') && request.url.length > 512) return;
      const startedAt =
        typeof params.wallTime === 'number' && Number.isFinite(params.wallTime)
          ? Math.round(params.wallTime * 1_000)
          : Date.now();
      const startMonoSec = typeof params.timestamp === 'number' ? params.timestamp : undefined;
      const resourceType = typeof params.type === 'string' && params.type ? params.type : 'Other';
      const requestHeaders = normalizeCdpHeaders(request.headers);
      const postData = typeof request.postData === 'string' ? request.postData.slice(0, 20_000) : undefined;
      const entry: MutableNetworkEntry = {
        requestId,
        url: request.url.slice(0, 2_048),
        method: (request.method || 'GET').toUpperCase(),
        resourceType,
        startedAt,
        ...(startMonoSec !== undefined ? { startMonoSec } : {}),
        finished: false,
        ...(requestHeaders ? { requestHeaders } : {}),
        ...(postData ? { postData } : {}),
      };
      if (!this.networkMap.has(requestId)) {
        this.networkOrder.push(requestId);
        while (this.networkOrder.length > MAX_NETWORK_REQUESTS) {
          const oldest = this.networkOrder.shift();
          if (oldest) this.networkMap.delete(oldest);
        }
      }
      this.networkMap.set(requestId, entry);
      this.scheduleNetworkEmit();
    });

    client.on('Network.responseReceived', (params) => {
      const requestId = typeof params.requestId === 'string' ? params.requestId : '';
      const response = params.response as {
        status?: number;
        statusText?: string;
        mimeType?: string;
        protocol?: string;
        fromDiskCache?: boolean;
        fromServiceWorker?: boolean;
        headers?: unknown;
      } | undefined;
      if (!requestId || !response) return;
      const entry = this.networkMap.get(requestId);
      if (!entry) return;
      if (typeof response.status === 'number') entry.status = response.status;
      if (typeof response.statusText === 'string') entry.statusText = response.statusText;
      if (typeof response.mimeType === 'string') entry.mimeType = response.mimeType;
      if (typeof response.protocol === 'string') entry.protocol = response.protocol;
      if (response.fromDiskCache || response.fromServiceWorker) entry.fromCache = true;
      const responseHeaders = normalizeCdpHeaders(response.headers);
      if (responseHeaders) entry.responseHeaders = responseHeaders;
      if (typeof params.type === 'string' && params.type) entry.resourceType = params.type;
      this.scheduleNetworkEmit();
    });

    client.on('Network.loadingFinished', (params) => {
      const requestId = typeof params.requestId === 'string' ? params.requestId : '';
      const entry = requestId ? this.networkMap.get(requestId) : undefined;
      if (!entry) return;
      entry.finished = true;
      if (typeof params.encodedDataLength === 'number') {
        entry.encodedDataLength = Math.max(0, Math.round(params.encodedDataLength));
      }
      if (typeof params.timestamp === 'number' && entry.startMonoSec !== undefined) {
        entry.durationMs = Math.max(0, Math.round((params.timestamp - entry.startMonoSec) * 1_000));
      }
      this.scheduleNetworkEmit();
    });

    client.on('Network.loadingFailed', (params) => {
      const requestId = typeof params.requestId === 'string' ? params.requestId : '';
      const entry = requestId ? this.networkMap.get(requestId) : undefined;
      if (!entry) return;
      entry.finished = true;
      entry.failed = true;
      entry.errorText = typeof params.errorText === 'string' ? params.errorText : 'Request failed';
      if (typeof params.timestamp === 'number' && entry.startMonoSec !== undefined) {
        entry.durationMs = Math.max(0, Math.round((params.timestamp - entry.startMonoSec) * 1_000));
      }
      this.scheduleNetworkEmit();
    });

    client.on('DOM.documentUpdated', () => {
      this.domDocumentReady = false;
    });

    client.on('CSS.styleSheetAdded', (params) => {
      const header = params.header as { styleSheetId?: unknown; sourceURL?: unknown } | undefined;
      if (typeof header?.styleSheetId === 'string' && typeof header.sourceURL === 'string' && header.sourceURL) {
        this.styleSheetUrls.set(header.styleSheetId, header.sourceURL);
      }
    });

    client.on('CSS.styleSheetRemoved', (params) => {
      if (typeof params.styleSheetId === 'string') {
        this.styleSheetUrls.delete(params.styleSheetId);
      }
    });
  }

  private async applyViewportMetrics(client: CdpClient): Promise<void> {
    await client.send('Emulation.setDeviceMetricsOverride', {
      width: this.viewportWidth,
      height: this.viewportHeight,
      deviceScaleFactor: this.deviceScaleFactor,
      mobile: this.viewportPreset === 'mobile',
    });
  }

  private async startScreencast(client: CdpClient): Promise<void> {
    const streamScale = this.usingWslBridge
      ? Math.min(this.deviceScaleFactor, WSL_BRIDGE_MAX_STREAM_SCALE)
      : this.deviceScaleFactor;
    await client.send('Page.startScreencast', {
      format: 'jpeg',
      quality: SCREECAST_JPEG_QUALITY,
      maxWidth: Math.round(this.viewportWidth * streamScale),
      maxHeight: Math.round(this.viewportHeight * streamScale),
      everyNthFrame: 1,
    });
  }

  private async restartScreencast(client: CdpClient): Promise<void> {
    if (!client.connected) return;
    await this.applyViewportMetrics(client).catch(() => undefined);
    await client.send('Page.stopScreencast', undefined, 1_500).catch(() => undefined);
    await this.startScreencast(client).catch(() => undefined);
  }

  private scheduleCrispFrame(delayMs: number): void {
    if (this.disposed) return;
    if (this.crispFrameTimer) clearTimeout(this.crispFrameTimer);
    this.crispFrameTimer = setTimeout(() => {
      this.crispFrameTimer = undefined;
      if (this.disposed || this.status !== 'running' || !this.client?.connected || this.crispFrameInFlight) return;
      // 画面静止后仅补发高质量 JPEG（相比无损 PNG 体积缩小 5~10 倍，不阻塞 Chromium 渲染管线）
      void this.captureQuickFrame('jpeg', CRISP_JPEG_QUALITY, true);
    }, delayMs);
  }

  private async captureQuickFrame(
    format: 'png' | 'jpeg' = 'png',
    quality = CRISP_JPEG_QUALITY,
    skipIfSuperseded = false,
  ): Promise<void> {
    const client = this.client;
    if (!client?.connected) return;
    const seqBefore = this.frameSeq;
    if (skipIfSuperseded) {
      if (this.crispFrameInFlight) return;
      this.crispFrameInFlight = true;
    }
    try {
      const res = await client.send<{ data?: string }>(
        'Page.captureScreenshot',
        format === 'png' ? { format: 'png' } : { format: 'jpeg', quality },
        5_000,
      );
      if (skipIfSuperseded && this.frameSeq !== seqBefore) {
        return;
      }
      if (res.data) {
        this.enqueueFrame({
          data: res.data,
          format,
          width: this.viewportWidth,
          height: this.viewportHeight,
          timestamp: Date.now(),
        });
      }
    } catch {
      // ignore
    } finally {
      if (skipIfSuperseded) {
        this.crispFrameInFlight = false;
      }
    }
  }

  private computeFrameDigest(frame: BrowserFramePayload): string {
    const data = frame.data;
    const head = data.length <= 96 ? data : data.slice(0, 48);
    const tail = data.length <= 96 ? '' : data.slice(-48);
    return `${frame.format ?? 'jpeg'}:${data.length}:${head}:${tail}`;
  }

  private ackCdpScreencast(sessionId?: number): void {
    if (sessionId === undefined) return;
    const client = this.client;
    if (!client?.connected) return;
    void client.send('Page.screencastFrameAck', { sessionId }).catch(() => undefined);
  }

  private flushPendingCdpAck(): void {
    if (this.pendingCdpAckSessionId === undefined) return;
    const sid = this.pendingCdpAckSessionId;
    this.pendingCdpAckSessionId = undefined;
    this.ackCdpScreencast(sid);
  }

  private armFrameAckTimeout(): void {
    if (this.frameInFlightTimer) {
      clearTimeout(this.frameInFlightTimer);
    }
    this.frameInFlightTimer = setTimeout(() => {
      this.frameInFlightTimer = undefined;
      if (this.disposed) return;
      this.frameInFlight = false;
      this.frameAckTimeouts += 1;
      if (this.frameAckTimeouts >= FRAME_ACK_MAX_CONSECUTIVE_TIMEOUTS) {
        this.frameClientAware = false;
      }
      if (this.pendingFrame) {
        this.flushPendingFrame();
      } else {
        this.flushPendingCdpAck();
      }
    }, FRAME_ACK_TIMEOUT_MS);
  }

  private deliverFrame(frame: BrowserFramePayload): void {
    this.lastFrameSentAt = Date.now();
    this.lastFrameDigest = this.computeFrameDigest(frame);
    if (this.frameClientAware) {
      this.frameInFlight = true;
      this.armFrameAckTimeout();
    }
    // 发出当前帧时立即 ack CDP，实现 1 帧双缓冲流水线（Chromium 编码与 Webview 解码并行）
    this.flushPendingCdpAck();
    this.options.onFrame(frame);
  }

  private flushPendingFrame(): void {
    if (this.disposed || this.frameInFlight) return;
    const latest = this.pendingFrame;
    if (!latest) {
      this.flushPendingCdpAck();
      return;
    }
    const elapsed = Date.now() - this.lastFrameSentAt;
    if (elapsed < FRAME_MIN_INTERVAL_MS) {
      if (!this.frameFlushTimer) {
        this.frameFlushTimer = setTimeout(() => {
          this.frameFlushTimer = undefined;
          this.flushPendingFrame();
        }, FRAME_MIN_INTERVAL_MS - elapsed);
      }
      return;
    }
    this.pendingFrame = undefined;
    this.deliverFrame(latest);
  }

  private enqueueFrame(frame: BrowserFramePayload, cdpSessionId?: number): void {
    this.frameSeq += 1;
    this.lastFrame = frame;
    const digest = this.computeFrameDigest(frame);
    if (digest === this.lastFrameDigest) {
      this.ackCdpScreencast(cdpSessionId);
      return;
    }

    if (cdpSessionId !== undefined) {
      if (this.pendingCdpAckSessionId !== undefined && this.pendingCdpAckSessionId !== cdpSessionId) {
        this.ackCdpScreencast(this.pendingCdpAckSessionId);
      }
      this.pendingCdpAckSessionId = cdpSessionId;
    }

    if (this.frameInFlight) {
      // 上一帧尚未被 Webview 消费，覆盖为最新帧并暂缓 CDP ack，防止慢通道下编码堆积
      this.pendingFrame = frame;
      return;
    }

    const now = Date.now();
    const elapsed = now - this.lastFrameSentAt;
    if (elapsed >= FRAME_MIN_INTERVAL_MS) {
      this.pendingFrame = undefined;
      if (this.frameFlushTimer) {
        clearTimeout(this.frameFlushTimer);
        this.frameFlushTimer = undefined;
      }
      this.deliverFrame(frame);
      return;
    }

    this.pendingFrame = frame;
    if (!this.frameFlushTimer) {
      this.frameFlushTimer = setTimeout(() => {
        this.frameFlushTimer = undefined;
        this.flushPendingFrame();
      }, FRAME_MIN_INTERVAL_MS - elapsed);
    }
  }

  private async syncNavigationState(): Promise<void> {
    const client = this.client;
    if (!client?.connected) return;
    try {
      const history = await client.send<{
        currentIndex: number;
        entries: readonly { id: number; url: string; title: string }[];
      }>('Page.getNavigationHistory', undefined, 5_000);
      const current = history.entries[history.currentIndex];
      if (current) {
        const nextUrl = current.url;
        if (
          nextUrl &&
          !nextUrl.startsWith('chrome-error://') &&
          !(this.error && nextUrl === 'about:blank' && this.url !== 'about:blank')
        ) {
          this.url = nextUrl;
        }
        this.title = current.title || '';
      }
      this.canGoBack = history.currentIndex > 0;
      this.canGoForward = history.currentIndex + 1 < history.entries.length;
      this.loading = false;
      this.emitState();
    } catch {
      // ignore
    }
  }

  private waitForLoadEvent(
    client: CdpClient,
    timeoutMs: number,
  ): { readonly promise: Promise<void>; readonly cancel: () => void } {
    let cancel: () => void = () => undefined;
    const promise = new Promise<void>((resolve) => {
      let done = false;
      let domTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (domTimer) clearTimeout(domTimer);
        unsubLoad();
        unsubDom();
        unsubSameDoc();
        resolve();
      };
      cancel = finish;
      const timer = setTimeout(finish, timeoutMs);
      const unsubLoad = client.on('Page.loadEventFired', finish);
      const unsubSameDoc = client.on('Page.navigatedWithinDocument', finish);
      const unsubDom = client.on('Page.domContentEventFired', () => {
        if (domTimer) clearTimeout(domTimer);
        domTimer = setTimeout(finish, 250);
      });
    });
    return { promise, cancel };
  }

  private scheduleNetworkEmit(): void {
    if (this.disposed || this.networkEmitTimer) return;
    this.networkEmitTimer = setTimeout(() => {
      this.networkEmitTimer = undefined;
      if (!this.disposed) this.emitState();
    }, NETWORK_EMIT_DEBOUNCE_MS);
  }

  private scheduleConsoleEmit(): void {
    if (this.disposed || this.consoleEmitTimer) return;
    this.consoleEmitTimer = setTimeout(() => {
      this.consoleEmitTimer = undefined;
      if (!this.disposed) this.emitState();
    }, CONSOLE_EMIT_DEBOUNCE_MS);
  }

  private pushConsole(
    level: BrowserConsoleLevel,
    text: string,
    extra?: Omit<BrowserConsoleEntry, 'id' | 'level' | 'text' | 'timestamp'>,
    timestamp = Date.now(),
  ): BrowserConsoleEntry {
    const entry: BrowserConsoleEntry = {
      id: ++this.consoleSeq,
      level,
      text,
      timestamp,
      ...extra,
    };
    this.consoleLogs = [...this.consoleLogs.slice(-(MAX_CONSOLE_LOGS - 1)), entry];
    this.scheduleConsoleEmit();
    return entry;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private emitState(): void {
    if (this.disposed) return;
    if (this.networkEmitTimer) {
      clearTimeout(this.networkEmitTimer);
      this.networkEmitTimer = undefined;
    }
    if (this.consoleEmitTimer) {
      clearTimeout(this.consoleEmitTimer);
      this.consoleEmitTimer = undefined;
    }
    this.options.onStateChange(this.getState());
  }
}
