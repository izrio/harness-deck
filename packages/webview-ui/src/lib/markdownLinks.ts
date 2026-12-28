/**
 * Markdown 链接与图片地址解析工具：
 * - 允许 `https:` / `http:` / `mailto:` / `file:` / 相对与绝对本地路径 / `img` 的 `data:image/*`
 * - 拒绝 `javascript:`、`vbscript:`、`data:text/html` 等不安全协议
 * - 支持解析 `file://` URI、Windows 盘符路径、`#L10-L20` / `:10` / `:10:5` 行号，以及图片路径判定
 */
import { getDesktopShell } from './desktopShell.ts';
import { isIdeWebviewEnvironment } from '../transport.ts';
import { postToHost } from '../vscode.ts';

const SAFE_LINK_PROTOCOL_RE = /^(?:https?:|mailto:|file:)/iu;
const SAFE_DATA_IMAGE_RE =
  /^data:image\/(?:png|jpe?g|gif|webp|bmp|x-icon|vnd\.microsoft\.icon|avif|svg\+xml);base64,/iu;
const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/u;
const FILE_WITH_LINE_SUFFIX_RE = /^[^:/?#\s]+\.[A-Za-z0-9]{1,10}:\d+(?:-\d+|:\d+(?:-\d+(?::\d+)?)?)?$/u;
const IMAGE_FILE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|ico|avif|svg)$/iu;
const MARKDOWN_FILE_EXT_RE = /\.(?:md|markdown|mdx)$/iu;

export function isMarkdownPath(path: string): boolean {
  return MARKDOWN_FILE_EXT_RE.test(path);
}

export type MarkdownLinkTarget =
  | { readonly kind: 'external'; readonly url: string }
  | { readonly kind: 'file'; readonly path: string; readonly startLine?: number; readonly endLine?: number }
  | { readonly kind: 'anchor'; readonly hash: string };

interface LineRange {
  readonly startLine?: number;
  readonly endLine?: number;
}

function safeDecodeURIComponent(value: string): string {
  if (!/%[0-9A-Fa-f]{2}/u.test(value)) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parseLineFragment(fragment: string): LineRange {
  if (!fragment) return {};
  const match = /^L?(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/iu.exec(fragment);
  if (!match?.[1]) return {};
  const startLine = Number(match[1]);
  if (!Number.isInteger(startLine) || startLine < 1) return {};
  const rawEnd = match[2] ? Number(match[2]) : undefined;
  const endLine = rawEnd && Number.isInteger(rawEnd) && rawEnd >= startLine ? rawEnd : undefined;
  return { startLine, ...(endLine ? { endLine } : {}) };
}

function stripTrailingLineSuffix(path: string): { readonly path: string } & LineRange {
  // 匹配 `:12`、`:12-20`、`:12:4`、`:12:4-20:8`（不误伤 Windows 盘符 `C:/`）
  const match = /^(.*?):(\d+)(?::\d+)?(?:-(\d+)(?::\d+)?)?$/u.exec(path);
  if (!match?.[1] || !match[2]) return { path };
  // 防止把裸盘符 `C:` 当作文件名
  if (/^[A-Za-z]$/u.test(match[1])) return { path };
  const startLine = Number(match[2]);
  if (!Number.isInteger(startLine) || startLine < 1) return { path };
  const rawEnd = match[3] ? Number(match[3]) : undefined;
  const endLine = rawEnd && Number.isInteger(rawEnd) && rawEnd >= startLine ? rawEnd : undefined;
  return { path: match[1], startLine, ...(endLine ? { endLine } : {}) };
}

/**
 * 传给 `react-markdown` 的 `urlTransform`：
 * 保留 `https://`、`http://`、`mailto:`、`file://`、本地路径和 `img` 的 `data:image/*;base64,...`，
 * 屏蔽 `javascript:` / `vbscript:` / `data:text/html` 等危险协议。
 */
export function transformMarkdownUrl(url: string, key?: string): string {
  const trimmed = url.trim();
  if (!trimmed) return '';
  if (SAFE_LINK_PROTOCOL_RE.test(trimmed)) return trimmed;
  if (key === 'src' && SAFE_DATA_IMAGE_RE.test(trimmed)) return trimmed;
  if (WINDOWS_DRIVE_PATH_RE.test(trimmed)) return trimmed;
  if (FILE_WITH_LINE_SUFFIX_RE.test(trimmed)) return trimmed;
  const colon = trimmed.indexOf(':');
  const slash = trimmed.indexOf('/');
  const query = trimmed.indexOf('?');
  const hash = trimmed.indexOf('#');
  const firstDelimiter = [slash, query, hash].filter((i) => i >= 0).reduce((min, i) => Math.min(min, i), Infinity);
  if (colon === -1 || colon > firstDelimiter) {
    return trimmed;
  }
  return '';
}

export function isSafeDataImageUrl(src: string | undefined): boolean {
  return Boolean(src && SAFE_DATA_IMAGE_RE.test(src.trim()));
}

export function isImageFilePath(path: string | undefined): boolean {
  if (!path) return false;
  const hashIdx = path.indexOf('#');
  const noHash = hashIdx >= 0 ? path.slice(0, hashIdx) : path;
  const queryIdx = noHash.indexOf('?');
  const clean = queryIdx >= 0 ? noHash.slice(0, queryIdx) : noHash;
  return IMAGE_FILE_EXT_RE.test(clean.trim());
}

export function basenameOfPath(path: string): string {
  const hashIdx = path.indexOf('#');
  const noHash = hashIdx >= 0 ? path.slice(0, hashIdx) : path;
  const queryIdx = noHash.indexOf('?');
  const clean = (queryIdx >= 0 ? noHash.slice(0, queryIdx) : noHash).replace(/[\\/]+$/u, '');
  const parts = clean.split(/[\\/]/u);
  return parts[parts.length - 1] || clean;
}

/** 将本地图片路径规范化用于去重比较（统一斜杠、移除前导 `./`、Windows 盘符小写）。 */
export function normalizeLocalImagePath(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return '';
  const slashes = trimmed.replace(/\\/gu, '/');
  const isUnc = slashes.startsWith('//');
  const collapsed = isUnc
    ? `//${slashes.slice(2).replace(/\/{2,}/gu, '/')}`
    : slashes.replace(/\/{2,}/gu, '/');
  const withoutDotSlash = collapsed.replace(/^(?:\.\/)+/u, '');
  if (/^[A-Z]:\//u.test(withoutDotSlash)) {
    return withoutDotSlash[0]!.toLowerCase() + withoutDotSlash.slice(1);
  }
  return withoutDotSlash;
}

/** 将 Markdown `<a>` 的 `href` 解析为外部链接、本地文件（带行号）或页内锚点。 */
export function parseMarkdownLink(href: string | undefined): MarkdownLinkTarget | undefined {
  const trimmed = href?.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('#')) return { kind: 'anchor', hash: trimmed };
  if (/^(?:https?:\/\/|mailto:)/iu.test(trimmed)) {
    return { kind: 'external', url: trimmed };
  }

  const hashIdx = trimmed.indexOf('#');
  const rawWithoutHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const fragment = hashIdx >= 0 ? trimmed.slice(hashIdx + 1) : '';
  const queryIdx = rawWithoutHash.indexOf('?');
  const rawBase = queryIdx >= 0 ? rawWithoutHash.slice(0, queryIdx) : rawWithoutHash;
  const fragmentRange = parseLineFragment(fragment);

  if (/^file:\/\//iu.test(rawBase)) {
    let rest = rawBase.slice('file://'.length);
    if (/^localhost\//iu.test(rest)) {
      rest = rest.slice('localhost'.length);
    } else if (!rest.startsWith('/')) {
      rest = `//${rest}`;
    }
    let decoded = safeDecodeURIComponent(rest);
    if (/^\/[A-Za-z]:[\\/]/u.test(decoded)) {
      decoded = decoded.slice(1);
    }
    if (!decoded) return undefined;
    if (fragmentRange.startLine) {
      return { kind: 'file', path: decoded, ...fragmentRange };
    }
    const stripped = stripTrailingLineSuffix(decoded);
    return { kind: 'file', ...stripped };
  }

  // 排除其他未识别的协议（如 vscode://、conversation://、javascript: 等）
  if (!WINDOWS_DRIVE_PATH_RE.test(rawBase) && !FILE_WITH_LINE_SUFFIX_RE.test(rawBase)) {
    const colon = rawBase.indexOf(':');
    const slash = rawBase.indexOf('/');
    const backslash = rawBase.indexOf('\\');
    const firstSep = [slash, backslash].filter((i) => i >= 0).reduce((min, i) => Math.min(min, i), Infinity);
    if (colon >= 0 && colon < firstSep) {
      return undefined;
    }
  }

  const decoded = safeDecodeURIComponent(rawBase);
  if (!decoded) return undefined;
  if (fragmentRange.startLine) {
    return { kind: 'file', path: decoded, ...fragmentRange };
  }
  const stripped = stripTrailingLineSuffix(decoded);
  return { kind: 'file', ...stripped };
}

/** 打开外部链接：兼容 VS Code / JetBrains IDE、Electron 桌面端与独立浏览器。 */
export function openExternalUrl(url: string): void {
  const trimmed = url.trim();
  if (!/^(?:https?:\/\/|mailto:)/iu.test(trimmed)) return;
  const openExternal = getDesktopShell()?.openExternal;
  if (openExternal) {
    void openExternal(trimmed);
    return;
  }
  if (!isIdeWebviewEnvironment() && typeof window !== 'undefined' && typeof window.open === 'function') {
    window.open(trimmed, '_blank', 'noopener,noreferrer');
    return;
  }
  postToHost({ type: 'openExternal', payload: { url: trimmed } });
}
