/**
 * 工作区本地目录浏览、文件名模糊搜索、内容全文检索与安全读取工具（参考 Kettu files.ts 升级）：
 * - 目录浏览：直接按目录懒加载 `readdir`，标记常见隐藏/构建忽略目录（`ignored: true`），支持 `showHidden` 过滤；
 * - 文件名搜索：BFS 扫描 + fzf 风格子序列模糊匹配排序，自动跳过 `.git` / `node_modules` 等超大缓存目录；
 * - 内容搜索：优先使用 `git grep -z -n -I -i -F --untracked --exclude-standard` 极速检索，
 *   非 Git 仓库自动回退到纯 Node 分批文本扫描（跳过二进制 NUL 字节与超大文件）；
 * - 乐观并发指纹：基于 SHA-256 计算文件内容版本 `computeContentVersion`，防止覆盖智能体/外部编辑器改动。
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { open, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import type { FileCandidate, WorkspaceContentMatch } from '@harness-deck/shared';

/** 目录浏览与搜索均隐藏的系统垃圾与 Git 内部目录（避免误删 `.git` 损坏仓库）。 */
const ALWAYS_HIDDEN_NAMES: ReadonlySet<string> = new Set([
  '.git',
  '.DS_Store',
  'Thumbs.db',
]);

/** 常见构建产物/依赖/缓存目录：默认标为 `ignored: true`，供界面弱化显示或在关闭“显示隐藏与忽略项”时折叠。 */
const COMMON_IGNORED_NAMES: ReadonlySet<string> = new Set([
  'node_modules',
  '.pnpm-store',
  '.yarn',
  '.gradle',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.venv',
  'venv',
  '.tox',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.cache',
  'dist',
  'build',
  'out',
  'coverage',
  'target',
]);

/** 递归搜索时不深入展开的超大依赖、缓存或构建产物目录（在树视图中仍可手动点击展开浏览）。 */
const SEARCH_SKIP_RECURSION_DIRS: ReadonlySet<string> = new Set([
  '.git',
  '.svn',
  '.hg',
  'node_modules',
  '.pnpm-store',
  '.yarn',
  '.gradle',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.venv',
  'venv',
  '.tox',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.cache',
  'dist',
  'build',
  'out',
  'coverage',
  'target',
]);

export const DEFAULT_DIR_MAX_ENTRIES = 5_000;
export const DEFAULT_SEARCH_MAX_RESULTS = 500;
export const DEFAULT_SEARCH_MAX_VISITED = 50_000;
export const DEFAULT_CONTENT_MAX_RESULTS = 500;
export const DEFAULT_CONTENT_MAX_FILES = 2_500;
export const DEFAULT_CONTENT_MAX_FILE_BYTES = 512 * 1024;
export const CONTENT_MATCH_MAX_CHARS = 300;
export const BINARY_PROBE_BYTES = 8_000;
export const MAX_MEDIA_PREVIEW_BYTES = 8 * 1024 * 1024;
export const MAX_TEXT_PREVIEW_BYTES = 4 * 1024 * 1024;

const IMAGE_MIME_MAP: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
};

export interface WorkspaceListOutput {
  readonly dirPath: string;
  readonly items: readonly FileCandidate[];
  readonly truncated?: boolean;
}

export interface ListDirectoryOptions {
  readonly maxEntries?: number;
  /** 为 false 时隐藏点文件与常见依赖/构建忽略目录（默认 true 保持完整列表可见）。 */
  readonly showHidden?: boolean;
}

export interface SearchFilesOptions {
  readonly maxResults?: number;
  readonly maxVisited?: number;
  readonly showHidden?: boolean;
}

export interface ContentSearchOptions {
  readonly maxResults?: number;
  readonly maxFiles?: number;
  readonly timeoutMs?: number;
}

export interface WorkspaceContentSearchOutput {
  readonly query: string;
  readonly matches: readonly WorkspaceContentMatch[];
  readonly truncated?: boolean;
}

export function inferMediaMimeType(filePath: string): string | undefined {
  return IMAGE_MIME_MAP[extname(filePath).toLowerCase()];
}

export function isBinaryBuffer(buf: Buffer): boolean {
  const probeLen = Math.min(buf.length, BINARY_PROBE_BYTES);
  for (let i = 0; i < probeLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export function computeContentVersion(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function isHiddenOrIgnoredName(name: string): boolean {
  return name.startsWith('.') || COMMON_IGNORED_NAMES.has(name);
}

function normalizeRelativeDir(raw: string | undefined): { readonly ok: true; readonly path: string } | { readonly ok: false } {
  if (!raw) return { ok: true, path: '' };
  const replaced = raw.replace(/\\/gu, '/').trim();
  if (!replaced || replaced === '.' || replaced === './') return { ok: true, path: '' };
  if (replaced.startsWith('/') || /^[a-zA-Z]:/u.test(replaced)) return { ok: false };
  const parts = replaced.split('/');
  const clean: string[] = [];
  for (const seg of parts) {
    if (!seg || seg === '.') continue;
    if (seg === '..') return { ok: false };
    clean.push(seg);
  }
  return { ok: true, path: clean.join('/') };
}

async function resolveInsideWorkspace(
  workspaceRoot: string,
  normDir: string,
): Promise<{ readonly realRoot: string; readonly targetDir: string }> {
  const resolvedRoot = resolve(workspaceRoot);
  const realRoot = await realpath(resolvedRoot).catch(() => resolvedRoot);
  const candidate = normDir ? resolve(resolvedRoot, normDir) : resolvedRoot;
  const lexicalRel = relative(resolvedRoot, candidate);
  if (lexicalRel.startsWith('..') || isAbsolute(lexicalRel)) {
    throw new Error('EACCES: path escapes workspace');
  }
  const realTarget = await realpath(candidate);
  const realRel = relative(realRoot, realTarget);
  if (realRel.startsWith('..') || isAbsolute(realRel)) {
    throw new Error('EACCES: symlink escapes workspace');
  }
  return { realRoot, targetDir: realTarget };
}

function compareNames(a: string, b: string): number {
  return a.localeCompare(b, undefined, { sensitivity: 'base' }) || a.localeCompare(b);
}

/** 列出指定相对目录下的直接子目录与文件（不递归）。 */
export async function listWorkspaceDirectory(
  workspaceRoot: string,
  dirPath = '',
  options: ListDirectoryOptions = {},
): Promise<WorkspaceListOutput> {
  const normalized = normalizeRelativeDir(dirPath);
  if (!normalized.ok) {
    throw new Error('EACCES: invalid directory path');
  }
  const normDir = normalized.path;
  const maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_DIR_MAX_ENTRIES);
  const showHidden = options.showHidden ?? true;
  const { targetDir } = await resolveInsideWorkspace(workspaceRoot, normDir);

  const dirents = await readdir(targetDir, { withFileTypes: true });
  const entries: {
    readonly name: string;
    readonly path: string;
    readonly kind: 'file' | 'directory';
    readonly ignored: boolean;
  }[] = [];

  for (const dirent of dirents) {
    if (ALWAYS_HIDDEN_NAMES.has(dirent.name)) continue;
    const ignored = isHiddenOrIgnoredName(dirent.name);
    if (!showHidden && ignored) continue;

    let kind: 'file' | 'directory' | undefined;
    if (dirent.isDirectory()) {
      kind = 'directory';
    } else if (dirent.isFile()) {
      kind = 'file';
    } else if (dirent.isSymbolicLink()) {
      try {
        const info = await stat(join(targetDir, dirent.name));
        kind = info.isDirectory() ? 'directory' : 'file';
      } catch {
        // 悬空符号链接仍按文件展示，避免静默丢失
        kind = 'file';
      }
    }
    if (!kind) continue;
    const relPath = normDir ? `${normDir}/${dirent.name}` : dirent.name;
    entries.push({ name: dirent.name, path: relPath, kind, ignored });
  }

  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1;
    return compareNames(a.name, b.name);
  });

  const truncated = entries.length > maxEntries;
  const sliced = truncated ? entries.slice(0, maxEntries) : entries;
  return {
    dirPath: normDir,
    items: sliced.map(
      (e): FileCandidate => ({
        path: e.path,
        kind: e.kind,
        ...(e.ignored ? { ignored: true } : {}),
      }),
    ),
    ...(truncated ? { truncated: true } : {}),
  };
}

/** 判断 `needle` 是否为 `haystack` 的有序子序列（fzf 风格模糊匹配）。 */
function isSubsequence(haystack: string, needle: string): boolean {
  if (!needle) return true;
  let hi = 0;
  for (let ni = 0; ni < needle.length; ni += 1) {
    const ch = needle[ni]!;
    const found = haystack.indexOf(ch, hi);
    if (found < 0) return false;
    hi = found + 1;
  }
  return true;
}

function matchRank(relPath: string, needle: string, tokens: readonly string[]): number | undefined {
  if (!needle) return 0;
  const lower = relPath.toLowerCase();
  const slash = lower.lastIndexOf('/');
  const name = slash >= 0 ? lower.slice(slash + 1) : lower;
  if (name === needle) return 0;
  if (name.startsWith(needle)) return 1;
  if (name.includes(needle)) return 2;
  if (lower.includes(needle)) return 3;
  if (tokens.length > 1 && tokens.every((tok) => lower.includes(tok))) return 4;
  if (needle.length >= 2 && isSubsequence(name, needle)) return 5;
  if (needle.length >= 2 && isSubsequence(lower, needle)) return 6;
  return undefined;
}

/** 在工作区内广度优先搜索匹配的文件与目录。 */
export async function searchWorkspaceFiles(
  workspaceRoot: string,
  query: string,
  options: SearchFilesOptions = {},
): Promise<WorkspaceListOutput> {
  const maxResults = Math.max(1, options.maxResults ?? DEFAULT_SEARCH_MAX_RESULTS);
  const maxVisited = Math.max(maxResults, options.maxVisited ?? DEFAULT_SEARCH_MAX_VISITED);
  const showHidden = options.showHidden ?? true;
  const needle = query.trim().replace(/\\/gu, '/').toLowerCase();
  const tokens = needle ? needle.split(/\s+/u).filter(Boolean) : [];

  const { targetDir: rootDir } = await resolveInsideWorkspace(workspaceRoot, '');

  const queue: { readonly fullDir: string; readonly relDir: string }[] = [{ fullDir: rootDir, relDir: '' }];
  const matches: { readonly item: FileCandidate; readonly rank: number }[] = [];
  let visited = 0;
  let truncated = false;

  while (queue.length > 0 && !truncated) {
    const current = queue.shift()!;
    let dirents;
    try {
      dirents = await readdir(current.fullDir, { withFileTypes: true });
    } catch {
      continue;
    }

    dirents.sort((a, b) => compareNames(a.name, b.name));

    for (const dirent of dirents) {
      if (ALWAYS_HIDDEN_NAMES.has(dirent.name)) continue;
      const ignored = isHiddenOrIgnoredName(dirent.name);
      if (!showHidden && ignored) continue;

      visited += 1;
      if (visited > maxVisited) {
        truncated = true;
        break;
      }

      const relPath = current.relDir ? `${current.relDir}/${dirent.name}` : dirent.name;
      const isSymlink = dirent.isSymbolicLink();
      let kind: 'file' | 'directory' | undefined;
      if (dirent.isDirectory()) {
        kind = 'directory';
      } else if (dirent.isFile()) {
        kind = 'file';
      } else if (isSymlink) {
        try {
          const info = await stat(join(current.fullDir, dirent.name));
          kind = info.isDirectory() ? 'directory' : 'file';
        } catch {
          kind = 'file';
        }
      }
      if (!kind) continue;

      const rank = matchRank(relPath, needle, tokens);
      if (rank !== undefined) {
        if (matches.length >= maxResults) {
          truncated = true;
          break;
        }
        matches.push({ item: { path: relPath, kind, ...(ignored ? { ignored: true } : {}) }, rank });
      }

      if (kind === 'directory' && !isSymlink && !SEARCH_SKIP_RECURSION_DIRS.has(dirent.name)) {
        queue.push({ fullDir: join(current.fullDir, dirent.name), relDir: relPath });
      }
    }
  }

  if (needle) {
    matches.sort(
      (a, b) =>
        a.rank - b.rank ||
        a.item.path.length - b.item.path.length ||
        compareNames(a.item.path, b.item.path),
    );
  } else {
    matches.sort((a, b) => a.item.path.length - b.item.path.length || compareNames(a.item.path, b.item.path));
  }

  return {
    dirPath: '',
    items: matches.map((m) => m.item),
    ...(truncated ? { truncated: true } : {}),
  };
}

function clipMatchLine(line: string, needleLower: string): { readonly preview: string; readonly column?: number } {
  const clean = line.replace(/\r$/u, '');
  const idx = clean.toLowerCase().indexOf(needleLower);
  if (clean.length <= CONTENT_MATCH_MAX_CHARS) {
    return { preview: clean, ...(idx >= 0 ? { column: idx + 1 } : {}) };
  }
  const half = Math.floor(CONTENT_MATCH_MAX_CHARS / 2);
  const start = idx > half ? Math.max(0, idx - 60) : 0;
  const end = Math.min(clean.length, start + CONTENT_MATCH_MAX_CHARS);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < clean.length ? '…' : '';
  return {
    preview: `${prefix}${clean.slice(start, end)}${suffix}`,
    ...(idx >= 0 ? { column: idx + 1 } : {}),
  };
}

function parseGitGrepLine(
  rawLine: string,
  needleLower: string,
): WorkspaceContentMatch | undefined {
  if (!rawLine) return undefined;
  const nul1 = rawLine.indexOf('\0');
  if (nul1 < 0) return undefined;
  const path = rawLine.slice(0, nul1).replace(/\\/gu, '/');
  const rest = rawLine.slice(nul1 + 1);
  const nul2 = rest.indexOf('\0');
  let lineNumStr = '';
  let text = '';
  if (nul2 >= 0) {
    lineNumStr = rest.slice(0, nul2);
    text = rest.slice(nul2 + 1);
  } else {
    const colon = rest.indexOf(':');
    if (colon < 0) return undefined;
    lineNumStr = rest.slice(0, colon);
    text = rest.slice(colon + 1);
  }
  const line = Number(lineNumStr);
  if (!path || !Number.isInteger(line) || line <= 0) return undefined;
  const clipped = clipMatchLine(text, needleLower);
  return {
    path,
    line,
    ...(clipped.column !== undefined ? { column: clipped.column } : {}),
    preview: clipped.preview,
  };
}

function runGitGrepStream(
  rootDir: string,
  query: string,
  needleLower: string,
  maxResults: number,
  timeoutMs: number,
): Promise<
  | { readonly ok: true; readonly matches: readonly WorkspaceContentMatch[]; readonly truncated: boolean }
  | { readonly ok: false }
> {
  return new Promise((resolvePromise) => {
    let settled = false;
    let truncated = false;
    let timedOut = false;
    let lineRemainder = '';
    const matches: WorkspaceContentMatch[] = [];

    let child;
    try {
      child = spawn(
        'git',
        ['grep', '-z', '-n', '-I', '-i', '-F', '--untracked', '--exclude-standard', '--no-color', '-e', query],
        {
          cwd: rootDir,
          stdio: ['ignore', 'pipe', 'ignore'],
          windowsHide: true,
        },
      );
    } catch {
      resolvePromise({ ok: false });
      return;
    }

    const finish = (result: { readonly ok: true; readonly matches: readonly WorkspaceContentMatch[]; readonly truncated: boolean } | { readonly ok: false }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
      if (matches.length > 0) {
        finish({ ok: true, matches, truncated: true });
      } else {
        finish({ ok: false });
      }
    }, timeoutMs);
    timer.unref?.();

    const processLine = (rawLine: string): boolean => {
      if (matches.length >= maxResults) {
        if (!truncated) {
          truncated = true;
          try {
            child.kill();
          } catch {
            // ignore
          }
          finish({ ok: true, matches, truncated: true });
        }
        return false;
      }
      const parsed = parseGitGrepLine(rawLine, needleLower);
      if (parsed) {
        matches.push(parsed);
      }
      return true;
    };

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (settled) return;
      const combined = lineRemainder + chunk;
      let start = 0;
      let nlIdx = combined.indexOf('\n', start);
      while (nlIdx >= 0) {
        const line = combined.slice(start, nlIdx);
        start = nlIdx + 1;
        if (!processLine(line)) return;
        nlIdx = combined.indexOf('\n', start);
      }
      lineRemainder = combined.slice(start);
    });

    child.on('error', () => {
      finish({ ok: false });
    });

    child.on('close', (code) => {
      if (settled) return;
      if (truncated || timedOut) {
        finish({ ok: true, matches, truncated: true });
        return;
      }
      if (lineRemainder) {
        processLine(lineRemainder);
        lineRemainder = '';
        if (settled) return;
      }
      if (code === 0 || code === 1) {
        finish({ ok: true, matches, truncated });
      } else {
        finish({ ok: false });
      }
    });
  });
}

/** 在工作区内按文件内容检索匹配行（优先 `git grep`，非 Git 仓库自动回退纯 Node 扫描）。 */
export async function searchWorkspaceContent(
  workspaceRoot: string,
  query: string,
  options: ContentSearchOptions = {},
): Promise<WorkspaceContentSearchOutput> {
  const trimmed = query.trim();
  if (!trimmed) {
    return { query: '', matches: [] };
  }
  const maxResults = Math.max(1, options.maxResults ?? DEFAULT_CONTENT_MAX_RESULTS);
  const maxFiles = Math.max(1, options.maxFiles ?? DEFAULT_CONTENT_MAX_FILES);
  const timeoutMs = Math.max(1_000, options.timeoutMs ?? 8_000);
  const needleLower = trimmed.toLowerCase();

  const { targetDir: rootDir } = await resolveInsideWorkspace(workspaceRoot, '');

  // 1. 优先尝试 git grep（流式读取并在达到 maxResults 后立即 terminate，避免 16MB maxBuffer 回退）
  const gitRes = await runGitGrepStream(rootDir, trimmed, needleLower, maxResults, timeoutMs);
  if (gitRes.ok) {
    return {
      query: trimmed,
      matches: gitRes.matches,
      ...(gitRes.truncated ? { truncated: true } : {}),
    };
  }

  // 2. 非 Git 目录回退：纯 Node BFS 文本扫描（跳过二进制与超大依赖目录）
  const queue: { readonly fullDir: string; readonly relDir: string }[] = [{ fullDir: rootDir, relDir: '' }];
  const matches: WorkspaceContentMatch[] = [];
  let scannedFiles = 0;
  let truncated = false;

  while (queue.length > 0 && !truncated) {
    const current = queue.shift()!;
    let dirents;
    try {
      dirents = await readdir(current.fullDir, { withFileTypes: true });
    } catch {
      continue;
    }
    dirents.sort((a, b) => compareNames(a.name, b.name));

    for (const dirent of dirents) {
      if (ALWAYS_HIDDEN_NAMES.has(dirent.name) || dirent.isSymbolicLink()) continue;
      const relPath = current.relDir ? `${current.relDir}/${dirent.name}` : dirent.name;
      const fullPath = join(current.fullDir, dirent.name);
      if (dirent.isDirectory()) {
        if (!SEARCH_SKIP_RECURSION_DIRS.has(dirent.name)) {
          queue.push({ fullDir: fullPath, relDir: relPath });
        }
        continue;
      }
      if (!dirent.isFile()) continue;

      scannedFiles += 1;
      if (scannedFiles > maxFiles) {
        truncated = true;
        break;
      }

      try {
        const info = await stat(fullPath);
        if (info.size === 0 || info.size > DEFAULT_CONTENT_MAX_FILE_BYTES) continue;
        const buf = await readFile(fullPath);
        if (isBinaryBuffer(buf)) continue;
        const content = buf.toString('utf8');
        if (!content.toLowerCase().includes(needleLower)) continue;
        const lines = content.split('\n');
        for (let i = 0; i < lines.length; i += 1) {
          const lineText = lines[i]!;
          if (!lineText.toLowerCase().includes(needleLower)) continue;
          if (matches.length >= maxResults) {
            truncated = true;
            break;
          }
          const clipped = clipMatchLine(lineText, needleLower);
          matches.push({
            path: relPath,
            line: i + 1,
            ...(clipped.column !== undefined ? { column: clipped.column } : {}),
            preview: clipped.preview,
          });
        }
      } catch {
        // 跳过无权限或并发消失的文件
      }
      if (truncated) break;
    }
  }

  return {
    query: trimmed,
    matches,
    ...(truncated ? { truncated: true } : {}),
  };
}

/** 在工作区内安全读取文件头，判断是否为图片媒体或二进制文件（供内置文件预览器使用）。 */
export async function readLocalFileForPreview(
  fullPath: string,
  options?: { readonly asText?: boolean },
): Promise<
  | { readonly kind: 'media'; readonly dataUrl: string; readonly mimeType: string; readonly fileSize: number }
  | { readonly kind: 'binary'; readonly fileSize: number }
  | { readonly kind: 'text'; readonly content: string; readonly version: string; readonly fileSize: number }
  | { readonly kind: 'missing' }
> {
  try {
    const info = await stat(fullPath);
    if (!info.isFile()) return { kind: 'missing' };

    const mime = inferMediaMimeType(fullPath);
    const isSvg = mime === 'image/svg+xml';
    if (mime && (!isSvg || !options?.asText)) {
      if (info.size > MAX_MEDIA_PREVIEW_BYTES) {
        return { kind: 'binary', fileSize: info.size };
      }
      const bytes = await readFile(fullPath);
      return {
        kind: 'media',
        dataUrl: `data:${mime};base64,${bytes.toString('base64')}`,
        mimeType: mime,
        fileSize: info.size,
      };
    }

    // 读取前 8KB 判断是否为二进制文件（避免把大二进制读入字符串）
    const fh = await open(fullPath, 'r');
    try {
      const probe = Buffer.alloc(Math.min(info.size, BINARY_PROBE_BYTES));
      if (probe.length > 0) {
        const { bytesRead } = await fh.read(probe, 0, probe.length, 0);
        if (isBinaryBuffer(probe.subarray(0, bytesRead))) {
          return { kind: 'binary', fileSize: info.size };
        }
      }
    } finally {
      await fh.close();
    }

    if (info.size > MAX_TEXT_PREVIEW_BYTES) {
      return { kind: 'binary', fileSize: info.size };
    }

    const buf = await readFile(fullPath);
    const content = buf.toString('utf8');
    return {
      kind: 'text',
      content,
      version: computeContentVersion(content),
      fileSize: info.size,
    };
  } catch {
    return { kind: 'missing' };
  }
}
