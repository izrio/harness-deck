/**
 * 工作区本地目录浏览与搜索：
 * - 目录浏览：直接按目录懒加载 `readdir`，返回真实磁盘上的全部子目录（含空目录）与文件，不受 `@` 补全 50 条截断限制
 * - 递归搜索：在当前工作区下做 BFS 扫描，自动跳过 `.git`、`node_modules` 等超大依赖/缓存目录，避免符号链接环与路径逃逸
 */
import { readdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { FileCandidate } from '@harness-deck/shared';

/** 目录浏览与搜索均隐藏的系统垃圾与 Git 内部目录（避免误删 `.git` 损坏仓库）。 */
const ALWAYS_HIDDEN_NAMES: ReadonlySet<string> = new Set([
  '.git',
  '.DS_Store',
  'Thumbs.db',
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
]);

export const DEFAULT_DIR_MAX_ENTRIES = 5_000;
export const DEFAULT_SEARCH_MAX_RESULTS = 500;
export const DEFAULT_SEARCH_MAX_VISITED = 50_000;

export interface WorkspaceListOutput {
  readonly dirPath: string;
  readonly items: readonly FileCandidate[];
  readonly truncated?: boolean;
}

export interface ListDirectoryOptions {
  readonly maxEntries?: number;
}

export interface SearchFilesOptions {
  readonly maxResults?: number;
  readonly maxVisited?: number;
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
  const { targetDir } = await resolveInsideWorkspace(workspaceRoot, normDir);

  const dirents = await readdir(targetDir, { withFileTypes: true });
  const entries: { readonly name: string; readonly path: string; readonly kind: 'file' | 'directory' }[] = [];

  for (const dirent of dirents) {
    if (ALWAYS_HIDDEN_NAMES.has(dirent.name)) continue;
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
    entries.push({ name: dirent.name, path: relPath, kind });
  }

  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1;
    return compareNames(a.name, b.name);
  });

  const truncated = entries.length > maxEntries;
  const sliced = truncated ? entries.slice(0, maxEntries) : entries;
  return {
    dirPath: normDir,
    items: sliced.map((e): FileCandidate => ({ path: e.path, kind: e.kind })),
    ...(truncated ? { truncated: true } : {}),
  };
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
        matches.push({ item: { path: relPath, kind }, rank });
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
