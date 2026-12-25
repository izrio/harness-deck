/**
 * Electron 独立桌面外壳配置、窗口状态持久化与静态壳资源解析（P3-11）：
 * - 统一解析配置目录、默认项目目录、内置 sidecar 与 Webview 资源路径；
 * - 持久化窗口尺寸、最大化状态、主题背景色与上次打开的项目目录，支持冷启动零白屏闪烁；
 * - 提供桌面本地协议（`halo-app://local/`）所需的 HTML 壳渲染与安全静态资源路径解析。
 */
import { homedir } from 'node:os';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface DesktopLaunchConfig {
  readonly configRoot: string;
  readonly projectPath: string;
  readonly explicitProject: boolean;
  readonly sidecarEntry: string;
  readonly webviewDistRoot: string;
  readonly globalShortcut: string;
  readonly port: number;
}

export interface WindowBounds {
  readonly width: number;
  readonly height: number;
  readonly x?: number;
  readonly y?: number;
}

export interface DesktopWindowState {
  readonly bounds: WindowBounds;
  readonly maximized: boolean;
  readonly isDark: boolean;
  readonly backgroundColor: string;
  readonly lastProjectPath?: string;
}

export const DEFAULT_WINDOW_BOUNDS: WindowBounds = {
  width: 1280,
  height: 820,
};

export const DEFAULT_DARK_BG = '#1c1e26';
export const DEFAULT_LIGHT_BG = '#f5f5f7';
export const DEFAULT_GLOBAL_SHORTCUT = 'CommandOrControl+Shift+H';
export const DESKTOP_APP_SCHEME = 'halo-app';
export const DESKTOP_APP_ORIGIN = `${DESKTOP_APP_SCHEME}://local`;

/** 解析桌面端启动参数（支持 CLI 与环境变量覆盖）。 */
export function resolveDesktopConfig(
  argv: readonly string[] = process.argv.slice(2),
  env: Readonly<Record<string, string | undefined>> = process.env,
  baseDir?: string,
): DesktopLaunchConfig {
  const here = baseDir ?? dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(here, '..', '..', '..');
  const configRoot = env.HARNESS_DECK_CONFIG_ROOT?.trim() || join(homedir(), '.harness-deck-desktop');
  const projectArg = argv.find((a) => !a.startsWith('-'));
  const envProject = env.HARNESS_DECK_PROJECT?.trim();
  const explicitProject = Boolean(projectArg || envProject);
  const projectPath = resolve(projectArg || envProject || process.cwd());
  const sidecarEntry =
    env.HARNESS_DECK_SIDECAR?.trim() || join(repoRoot, 'packages', 'extension', 'dist', 'sidecar.cjs');
  const webviewDistRoot =
    env.HARNESS_DECK_WEBVIEW_DIST?.trim() || join(repoRoot, 'packages', 'extension', 'dist', 'webview');
  const rawPort = Number.parseInt(env.HARNESS_DECK_DESKTOP_PORT ?? '0', 10);
  const port = Number.isFinite(rawPort) && rawPort > 0 && rawPort < 65536 ? rawPort : 0;
  const globalShortcut = env.HARNESS_DECK_SHORTCUT?.trim() || DEFAULT_GLOBAL_SHORTCUT;

  return {
    configRoot,
    projectPath,
    explicitProject,
    sidecarEntry,
    webviewDistRoot,
    globalShortcut,
    port,
  };
}

/** 校验并钳制持久化的窗口几何尺寸，防止异常 JSON 导致窗口不可见。 */
export function sanitizeWindowBounds(raw: unknown): WindowBounds {
  if (!raw || typeof raw !== 'object') return DEFAULT_WINDOW_BOUNDS;
  const obj = raw as Record<string, unknown>;
  const width =
    typeof obj.width === 'number' && Number.isFinite(obj.width)
      ? Math.max(720, Math.min(3840, Math.round(obj.width)))
      : DEFAULT_WINDOW_BOUNDS.width;
  const height =
    typeof obj.height === 'number' && Number.isFinite(obj.height)
      ? Math.max(520, Math.min(2160, Math.round(obj.height)))
      : DEFAULT_WINDOW_BOUNDS.height;
  const x = typeof obj.x === 'number' && Number.isFinite(obj.x) ? Math.round(obj.x) : undefined;
  const y = typeof obj.y === 'number' && Number.isFinite(obj.y) ? Math.round(obj.y) : undefined;
  return {
    width,
    height,
    ...(x !== undefined ? { x } : {}),
    ...(y !== undefined ? { y } : {}),
  };
}

const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/iu;

export function sanitizeHexColor(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  return HEX_COLOR_RE.test(trimmed) ? trimmed : fallback;
}

/** 解析持久化的桌面状态（向后兼容旧版直接保存 `WindowBounds` 的 `desktop-window.json`）。 */
export function sanitizeDesktopWindowState(raw: unknown): DesktopWindowState {
  if (!raw || typeof raw !== 'object') {
    return {
      bounds: DEFAULT_WINDOW_BOUNDS,
      maximized: false,
      isDark: true,
      backgroundColor: DEFAULT_DARK_BG,
    };
  }
  const obj = raw as Record<string, unknown>;
  const bounds = sanitizeWindowBounds(obj.bounds && typeof obj.bounds === 'object' ? obj.bounds : obj);
  const maximized = obj.maximized === true;
  const isDark = typeof obj.isDark === 'boolean' ? obj.isDark : true;
  const fallbackBg = isDark ? DEFAULT_DARK_BG : DEFAULT_LIGHT_BG;
  const backgroundColor = sanitizeHexColor(obj.backgroundColor, fallbackBg);
  const lastProjectPath =
    typeof obj.lastProjectPath === 'string' && obj.lastProjectPath.trim().length > 0
      ? obj.lastProjectPath.trim()
      : undefined;
  return {
    bounds,
    maximized,
    isDark,
    backgroundColor,
    ...(lastProjectPath ? { lastProjectPath } : {}),
  };
}

/**
 * 解析独立桌面端启动时打开的项目目录：
 * 1. 若命令行参数或环境变量显式指定了项目路径，优先使用；
 * 2. 否则若持久化状态里有上次打开的目录且仍存在，优先恢复；
 * 3. 在打包态下避免默认落到程序安装目录（如 `C:\Users\...\AppData\Local\Programs\Halo`），回退到用户主目录。
 */
export function resolveDesktopInitialProject(options: {
  readonly config: DesktopLaunchConfig;
  readonly savedLastProjectPath?: string;
  readonly isPackaged: boolean;
  readonly dirExists: (dirPath: string) => boolean;
  readonly homeDir?: string;
}): string {
  if (options.config.explicitProject) {
    return options.config.projectPath;
  }
  if (options.savedLastProjectPath && options.dirExists(options.savedLastProjectPath)) {
    return options.savedLastProjectPath;
  }
  if (options.isPackaged) {
    return options.homeDir ?? homedir();
  }
  return options.config.projectPath;
}

/** 从 headless-server 输出中提取可访问的本机配对/入口 URL（保留兼容）。 */
export function parsePairingUrlFromLog(line: string): string | undefined {
  const match = /pairing URL:\s*(https?:\/\/\S+)/iu.exec(line);
  return match?.[1]?.trim();
}

export function contentTypeForAsset(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  switch (ext) {
    case '.js':
    case '.mjs':
      return 'application/javascript; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    case '.html':
      return 'text/html; charset=utf-8';
    case '.json':
    case '.map':
      return 'application/json; charset=utf-8';
    case '.svg':
      return 'image/svg+xml';
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.woff2':
      return 'font/woff2';
    case '.woff':
      return 'font/woff';
    default:
      return 'application/octet-stream';
  }
}

/** 安全解析 `halo-app://local/<path>` 对应的本地 Webview 静态文件路径，拒绝目录穿越。 */
export function resolveSafeWebviewAssetPath(webviewDistRoot: string, urlPathname: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPathname);
  } catch {
    return undefined;
  }
  const clean = decoded.replace(/^\/+/u, '');
  if (!clean || clean === 'index.html') return undefined;
  const root = resolve(webviewDistRoot);
  const full = resolve(root, clean);
  if (full !== root && !full.startsWith(`${root}${sep}`)) {
    return undefined;
  }
  return full;
}

/** 渲染独立桌面端 HTML 壳（离线加载内置 Webview 资源，首帧同步暗/浅底色防白屏闪烁）。 */
export function renderDesktopShellHtml(options: {
  readonly locale: 'zh' | 'en';
  readonly isDark: boolean;
  readonly backgroundColor: string;
  readonly platform: string;
}): string {
  const safeLang = options.locale === 'zh' ? 'zh-CN' : 'en';
  const htmlClass = options.isDark ? ' class="dark"' : '';
  const bodyClass = options.isDark ? 'ide-dark' : 'ide-light';
  const safeBg = sanitizeHexColor(options.backgroundColor, options.isDark ? DEFAULT_DARK_BG : DEFAULT_LIGHT_BG);
  const csp = [
    "default-src 'self' halo-app:",
    "script-src 'self' 'unsafe-inline' halo-app:",
    "style-src 'self' 'unsafe-inline' halo-app:",
    "img-src 'self' halo-app: data: blob:",
    "font-src 'self' halo-app: data:",
    "connect-src 'self' halo-app: ws://127.0.0.1:* http://127.0.0.1:*",
  ].join('; ');

  return `<!doctype html>
<html lang="${safeLang}"${htmlClass} data-desktop-platform="${options.platform}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="./index.css">
<title>Halo</title>
<style>html,body{background-color:${safeBg};}</style>
<script>
window.__HARNESS_DECK_HOST__ = 'jetbrains';
window.__HARNESS_DECK_CLIENT_SURFACE__ = 'ide';
</script>
</head>
<body class="${bodyClass}">
<div id="root"></div>
<script type="module" src="./index.js"></script>
</body>
</html>`;
}
