/**
 * 会话 Markdown 图片安全读取：
 * - 支持本地图片（file:// URI、绝对路径、~/ 路径、相对工作区路径）
 * - 支持外部 http(s) 图片（经由统一代理 fetch，遵守 WSL2 与代理设置）
 * - 校验图片扩展名与文件头魔数，防止读取非图片敏感文件；返回 data URL 以兼容所有 Webview CSP
 */
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { extname, isAbsolute, resolve } from 'node:path';
import { describeFetchError, type FetchLike } from '../providers/proxyFetch.ts';

export const MAX_MARKDOWN_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_SVG_BYTES = 2 * 1024 * 1024;
const REMOTE_IMAGE_TIMEOUT_MS = 10_000;

const IMAGE_EXT_MIME: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
};

const SAFE_DATA_IMAGE_RE =
  /^data:image\/(?:png|jpe?g|gif|webp|bmp|x-icon|vnd\.microsoft\.icon|avif|svg\+xml);base64,[A-Za-z0-9+/=\s]+$/iu;

export interface MarkdownImageResult {
  readonly dataUrl?: string;
  readonly resolvedPath?: string;
  readonly version?: string;
  readonly unchanged?: boolean;
  readonly error?: string;
}

export interface LoadMarkdownImageOptions {
  readonly workspacePath: string;
  readonly fetchImpl?: FetchLike;
  readonly maxBytes?: number;
  readonly ifVersion?: string;
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** 去掉路径尾部的 `#fragment` 和 `?query`（不影响文件名本身不含 ?/# 的正常路径）。 */
function stripQueryAndHash(raw: string): string {
  const hashIdx = raw.indexOf('#');
  const withoutHash = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
  const queryIdx = withoutHash.indexOf('?');
  return queryIdx >= 0 ? withoutHash.slice(0, queryIdx) : withoutHash;
}

/** 将 `file://` URI 或 `~/` 路径规范为本地文件系统路径（不改变普通相对路径）。 */
export function normalizeLocalPathInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^file:\/\//iu.test(trimmed)) {
    const clean = stripQueryAndHash(trimmed);
    let rest = clean.slice('file://'.length);
    if (/^localhost\//iu.test(rest)) {
      rest = rest.slice('localhost'.length);
    } else if (!rest.startsWith('/')) {
      // UNC 路径：file://server/share/path -> //server/share/path
      rest = `//${rest}`;
    }
    const decoded = safeDecodeURIComponent(rest);
    // Windows 盘符路径：/C:/Users/... -> C:/Users/...
    if (/^\/[A-Za-z]:[\\/]/u.test(decoded)) {
      return decoded.slice(1);
    }
    return decoded;
  }
  const clean = stripQueryAndHash(trimmed);
  if (clean === '~') return homedir();
  if (clean.startsWith('~/') || clean.startsWith('~\\')) {
    return resolve(homedir(), clean.slice(2));
  }
  return clean;
}

export function resolveLocalImagePath(raw: string, workspacePath: string): string {
  const normalized = normalizeLocalPathInput(raw);
  if (!normalized) return '';
  if (isAbsolute(normalized) || /^[A-Za-z]:[\\/]/u.test(normalized)) {
    return normalized;
  }
  return resolve(workspacePath, normalized);
}

/** 根据文件魔数识别图片 MIME 类型（不信任仅靠扩展名伪装的非图片文件）。 */
export function detectImageMimeType(buf: Buffer, extHint?: string, contentTypeHint?: string): string | undefined {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buf.length >= 6 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return 'image/gif';
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) {
    return 'image/bmp';
  }
  if (buf.length >= 4 && buf[0] === 0x00 && buf[1] === 0x00 && (buf[2] === 0x01 || buf[2] === 0x02) && buf[3] === 0x00) {
    return 'image/x-icon';
  }
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buf.subarray(8, 12).toString('ascii');
    if (brand === 'avif' || brand === 'avis' || brand === 'mif1' || brand === 'msf1') {
      return 'image/avif';
    }
  }
  const normalizedExt = extHint?.toLowerCase();
  const normalizedCt = contentTypeHint?.split(';')[0]?.trim().toLowerCase();
  if (normalizedExt === '.svg' || normalizedCt === 'image/svg+xml') {
    if (buf.length > MAX_SVG_BYTES) return undefined;
    const head = buf.subarray(0, Math.min(buf.length, 4096)).toString('utf8');
    if (/<svg[\s>]/iu.test(head)) {
      return 'image/svg+xml';
    }
  }
  return undefined;
}

async function readResponseWithLimit(response: Response, maxBytes: number): Promise<Buffer | 'too_large'> {
  const lengthHeader = response.headers.get('content-length');
  if (lengthHeader) {
    const declared = Number(lengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return 'too_large';
    }
  }
  if (!response.body) {
    const ab = await response.arrayBuffer();
    if (ab.byteLength > maxBytes) return 'too_large';
    return Buffer.from(ab);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return 'too_large';
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

export async function loadMarkdownImage(src: string, options: LoadMarkdownImageOptions): Promise<MarkdownImageResult> {
  const trimmed = src.trim();
  if (!trimmed) return { error: 'invalid_src' };
  const maxBytes = options.maxBytes ?? MAX_MARKDOWN_IMAGE_BYTES;

  if (/^data:/iu.test(trimmed)) {
    if (!SAFE_DATA_IMAGE_RE.test(trimmed)) return { error: 'unsupported_type' };
    if (trimmed.length > Math.ceil((maxBytes * 4) / 3) + 128) return { error: 'too_large' };
    return { dataUrl: trimmed };
  }

  if (/^https?:\/\//iu.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return { error: 'invalid_url' };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { error: 'unsupported_protocol' };
    }
    const fetchImpl = options.fetchImpl;
    if (!fetchImpl) return { error: 'fetch_unavailable' };
    try {
      const response = await fetchImpl(parsed.toString(), {
        headers: { Accept: 'image/*,*/*;q=0.5' },
        signal: AbortSignal.timeout(REMOTE_IMAGE_TIMEOUT_MS),
      });
      if (!response.ok) {
        return { error: `HTTP ${response.status}` };
      }
      const contentType = response.headers.get('content-type') ?? '';
      const baseCt = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
      const extHint = extname(parsed.pathname).toLowerCase();
      if (baseCt && !baseCt.startsWith('image/') && baseCt !== 'application/octet-stream' && baseCt !== 'binary/octet-stream') {
        return { error: 'unsupported_type' };
      }
      const bytes = await readResponseWithLimit(response, maxBytes);
      if (bytes === 'too_large') return { error: 'too_large' };
      if (bytes.length === 0) return { error: 'empty' };
      const mime = detectImageMimeType(bytes, extHint, contentType);
      if (!mime) return { error: 'unsupported_type' };
      return { dataUrl: `data:${mime};base64,${bytes.toString('base64')}` };
    } catch (error) {
      return { error: describeFetchError(error) };
    }
  }

  const resolvedPath = resolveLocalImagePath(trimmed, options.workspacePath);
  if (!resolvedPath) return { error: 'invalid_path' };

  const ext = extname(resolvedPath).toLowerCase();
  if (!(ext in IMAGE_EXT_MIME)) {
    return { resolvedPath, error: 'unsupported_type' };
  }

  try {
    const info = await stat(resolvedPath);
    if (!info.isFile()) return { resolvedPath, error: 'not_a_file' };
    if (info.size === 0) return { resolvedPath, error: 'empty' };
    if (info.size > maxBytes) return { resolvedPath, error: 'too_large' };
    const version = `${info.mtimeMs}:${info.ctimeMs}:${info.size}`;
    if (options.ifVersion && options.ifVersion === version) {
      return {
        resolvedPath,
        version,
        unchanged: true,
      };
    }
    const buf = await readFile(resolvedPath);
    const mime = detectImageMimeType(buf, ext);
    if (!mime) return { resolvedPath, error: 'unsupported_type' };
    return {
      dataUrl: `data:${mime};base64,${buf.toString('base64')}`,
      resolvedPath,
      version,
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return { resolvedPath, error: code ?? (error instanceof Error ? error.message : String(error)) };
  }
}
