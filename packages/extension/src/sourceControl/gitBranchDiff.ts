/**
 * 分支合并 Diff（相对 `merge-base` 到当前工作区）与二进制图片 Diff 辅助（F5）。
 * 不依赖 vscode API，便于单元测试与 Host/Remote 复用。
 */
import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import type {
  DiffContentData,
  SourceControlBranchDiffView,
  SourceControlDiffMode,
  SourceControlFileStatus,
  SourceControlFileView,
} from '@harness-deck/shared';
import { parseNumstatZ, runGit } from './gitStatus.ts';

const execFileAsync = promisify(execFile);
const TIMEOUT_MS = 10_000;
const MAX_FILES = 500;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
};

export function getImageMimeType(relPath: string): string | undefined {
  return IMAGE_MIME_BY_EXT[extname(relPath).toLowerCase()];
}

export function isImageFilePath(relPath: string): boolean {
  return getImageMimeType(relPath) !== undefined;
}

function isSafeRelativePath(root: string, relPath: string): boolean {
  if (!relPath || isAbsolute(relPath)) return false;
  const resolvedRoot = resolve(root);
  const resolvedTarget = resolve(resolvedRoot, relPath);
  const rel = relative(resolvedRoot, resolvedTarget);
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
}

function normalizeGitPath(relPath: string): string {
  return relPath.replace(/\\/gu, '/');
}

async function refExists(cwd: string, ref: string): Promise<boolean> {
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith('-') || /[\0\r\n]/u.test(trimmed)) return false;
  try {
    await runGit(['rev-parse', '--verify', '--quiet', `${trimmed}^{commit}`], cwd);
    return true;
  } catch {
    return false;
  }
}

async function readOriginHeadTarget(cwd: string): Promise<string | undefined> {
  try {
    const out = (await runGit(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], cwd)).trim();
    if (!out || out.endsWith('/HEAD')) return undefined;
    return out;
  } catch {
    return undefined;
  }
}

export interface PrecomputedBranchRefs {
  readonly local: readonly string[];
  readonly remote: readonly string[];
}

/**
 * 解析分支比较基线引用。
 * 优先级：`preferredBaseRef` -> `origin/HEAD` -> `origin/main` -> `origin/master` -> `main` -> `master`。
 * 支持复用外部已拉取的分支列表以消除重复 `for-each-ref` 与顺序 `rev-parse --verify` 子进程。
 */
export async function resolveBaseRef(
  cwd: string,
  preferredBaseRef?: string,
  precomputedRefs?: PrecomputedBranchRefs,
): Promise<{ readonly baseRef: string; readonly availableBaseRefs: readonly string[] } | undefined> {
  const originHeadPromise = readOriginHeadTarget(cwd);
  let localNames: readonly string[];
  let remoteNames: readonly string[];

  if (precomputedRefs) {
    localNames = precomputedRefs.local;
    remoteNames = precomputedRefs.remote;
  } else {
    const rawRefs = await runGit(
      ['for-each-ref', '--format=%(refname)\x1f%(refname:short)', 'refs/heads', 'refs/remotes'],
      cwd,
    ).catch(() => '');
    const locals: string[] = [];
    const remotes: string[] = [];
    for (const line of rawRefs.split(/\r?\n/u)) {
      if (!line.trim()) continue;
      const sep = line.indexOf('\x1f');
      if (sep < 0) continue;
      const fullRef = line.slice(0, sep).trim();
      const shortName = line.slice(sep + 1).trim();
      if (!shortName || shortName.endsWith('/HEAD')) continue;
      if (fullRef.startsWith('refs/remotes/')) remotes.push(shortName);
      else if (fullRef.startsWith('refs/heads/')) locals.push(shortName);
    }
    localNames = locals;
    remoteNames = remotes;
  }

  const originHead = await originHeadPromise;
  const knownRefs = new Set<string>();
  for (const name of remoteNames) {
    if (name && !name.endsWith('/HEAD')) knownRefs.add(name);
  }
  for (const name of localNames) {
    if (name && !name.endsWith('/HEAD')) knownRefs.add(name);
  }

  const orderedCandidates = [
    preferredBaseRef?.trim(),
    originHead,
    'origin/main',
    'origin/master',
    'main',
    'master',
  ].filter((item): item is string => Boolean(item));

  const seenCandidates = new Set<string>();
  const validCandidates: string[] = [];
  for (const candidate of orderedCandidates) {
    if (seenCandidates.has(candidate)) continue;
    seenCandidates.add(candidate);
    if (knownRefs.has(candidate)) {
      validCandidates.push(candidate);
    } else if (candidate === preferredBaseRef?.trim() || candidate === originHead) {
      if (await refExists(cwd, candidate)) {
        validCandidates.push(candidate);
      }
    }
  }

  const availableSet = new Set<string>(validCandidates);
  for (const name of knownRefs) {
    availableSet.add(name);
  }

  const baseRef = validCandidates[0];
  if (!baseRef) return undefined;
  return {
    baseRef,
    availableBaseRefs: [...availableSet],
  };
}

/** 计算 `HEAD` 与指定基线引用的 `merge-base` 提交哈希。 */
export async function computeMergeBase(cwd: string, baseRef: string): Promise<string | undefined> {
  const trimmed = baseRef.trim();
  if (!trimmed || trimmed.startsWith('-') || /[\0\r\n]/u.test(trimmed)) return undefined;
  try {
    const out = (await runGit(['merge-base', 'HEAD', trimmed], cwd)).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

function statusFromNameStatusCode(code: string): SourceControlFileStatus {
  const head = code[0]?.toUpperCase() ?? 'M';
  switch (head) {
    case 'A':
    case 'C':
      return 'added';
    case 'D':
      return 'deleted';
    case 'R':
      return 'renamed';
    case 'U':
      return 'conflicted';
    case 'M':
    case 'T':
    default:
      return 'modified';
  }
}

/** 解析 `git diff --name-status -z`。重命名/复制为 `R100\0old\0new\0`。 */
export function parseNameStatusZ(stdout: string): Map<string, SourceControlFileStatus> {
  const tokens = stdout.split('\0');
  const result = new Map<string, SourceControlFileStatus>();
  for (let i = 0; i < tokens.length; i++) {
    const code = tokens[i];
    if (!code) continue;
    const head = code[0]?.toUpperCase();
    if (head === 'R' || head === 'C') {
      const nextPath = tokens[i + 2];
      i += 2;
      if (nextPath) result.set(nextPath, statusFromNameStatusCode(code));
      continue;
    }
    const path = tokens[i + 1];
    i += 1;
    if (path) result.set(path, statusFromNameStatusCode(code));
  }
  return result;
}

/**
 * 读取相对 `merge-base` 到当前工作区的合并改动列表（含已提交 + 已暂存 + 未暂存 + 未跟踪文件）。
 */
export async function readBranchCombinedDiff(
  cwd: string,
  preferredBaseRef?: string,
  precomputedRefs?: PrecomputedBranchRefs,
): Promise<SourceControlBranchDiffView | undefined> {
  const resolved = await resolveBaseRef(cwd, preferredBaseRef, precomputedRefs);
  if (!resolved) return undefined;
  const mergeBase = await computeMergeBase(cwd, resolved.baseRef);
  if (!mergeBase) return undefined;

  const [nameStatusOut, numstatOut, untrackedOut, stagedOnlyOut] = await Promise.all([
    runGit(['diff', '--name-status', '-z', mergeBase], cwd).catch(() => ''),
    runGit(['diff', '--numstat', '-z', mergeBase], cwd).catch(() => ''),
    runGit(['ls-files', '--others', '--exclude-standard', '-z'], cwd).catch(() => ''),
    runGit(['diff', '--cached', '--name-only', '-z'], cwd).catch(() => ''),
  ]);

  const statusMap = parseNameStatusZ(nameStatusOut);
  const statsMap = parseNumstatZ(numstatOut);
  const stagedSet = new Set(stagedOnlyOut.split('\0').filter(Boolean));

  const byPath = new Map<string, SourceControlFileView>();
  for (const [path, status] of statusMap) {
    const statEntry = statsMap.get(path);
    byPath.set(path, {
      path,
      status,
      staged: stagedSet.has(path),
      ...(statEntry ? { additions: statEntry.additions, deletions: statEntry.deletions } : {}),
    });
  }

  for (const rawPath of untrackedOut.split('\0')) {
    if (!rawPath || byPath.has(rawPath)) continue;
    byPath.set(rawPath, {
      path: rawPath,
      status: 'untracked',
      staged: false,
    });
  }

  const allFiles = [...byPath.values()].sort((a, b) => {
    if (a.status === 'conflicted' && b.status !== 'conflicted') return -1;
    if (b.status === 'conflicted' && a.status !== 'conflicted') return 1;
    return a.path.localeCompare(b.path);
  });

  const additions = allFiles.reduce((sum, file) => sum + (file.additions ?? 0), 0);
  const deletions = allFiles.reduce((sum, file) => sum + (file.deletions ?? 0), 0);

  return {
    baseRef: resolved.baseRef,
    mergeBase,
    availableBaseRefs: resolved.availableBaseRefs,
    files: allFiles.slice(0, MAX_FILES),
    additions,
    deletions,
  };
}

/**
 * 读取指定 Git 引用处的图片二进制并编码为 base64 data URL（上限 10MB）。
 * 非图片扩展名、文件不存在或超限时返回 `undefined`。
 */
export async function readGitBinaryAtRef(
  root: string,
  relPath: string,
  ref = 'HEAD',
): Promise<{ readonly dataUrl: string; readonly mimeType: string } | undefined> {
  if (!isSafeRelativePath(root, relPath)) return undefined;
  if (ref.startsWith('-') || /[\0\r\n]/u.test(ref)) return undefined;
  const mimeType = getImageMimeType(relPath);
  if (!mimeType) return undefined;
  const normalized = normalizeGitPath(relPath);
  try {
    const { stdout } = await execFileAsync('git', ['-C', root, 'show', `${ref}:${normalized}`], {
      encoding: 'buffer',
      maxBuffer: MAX_IMAGE_BYTES,
      timeout: TIMEOUT_MS,
      windowsHide: true,
    });
    if (!Buffer.isBuffer(stdout) || stdout.length === 0 || stdout.length > MAX_IMAGE_BYTES) {
      return undefined;
    }
    return {
      dataUrl: `data:${mimeType};base64,${stdout.toString('base64')}`,
      mimeType,
    };
  } catch {
    return undefined;
  }
}

async function readDiskImageDataUrl(
  root: string,
  relPath: string,
): Promise<{ readonly dataUrl: string; readonly mimeType: string } | undefined> {
  if (!isSafeRelativePath(root, relPath)) return undefined;
  const mimeType = getImageMimeType(relPath);
  if (!mimeType) return undefined;
  const absPath = resolve(root, relPath);
  try {
    const info = await stat(absPath);
    if (!info.isFile() || info.size === 0 || info.size > MAX_IMAGE_BYTES) return undefined;
    const buffer = await readFile(absPath);
    if (buffer.length === 0 || buffer.length > MAX_IMAGE_BYTES) return undefined;
    return {
      dataUrl: `data:${mimeType};base64,${buffer.toString('base64')}`,
      mimeType,
    };
  } catch {
    return undefined;
  }
}

/**
 * 构建图片 Diff 的前后版本 data URL（`beforeMediaDataUrl` 与 `mediaDataUrl`）。
 * 支持工作区模式（对比 `HEAD`）与分支模式（对比 `merge-base`）。
 */
export async function buildImageDiffData(params: {
  readonly root: string;
  readonly relPath: string;
  readonly baseRef?: string;
  readonly title?: string;
  readonly diffMode?: SourceControlDiffMode;
}): Promise<
  | Pick<
      DiffContentData,
      'mediaDataUrl' | 'mediaMimeType' | 'beforeMediaDataUrl' | 'beforeMediaMimeType'
    >
  | undefined
> {
  if (!isSafeRelativePath(params.root, params.relPath)) return undefined;
  if (!getImageMimeType(params.relPath)) return undefined;

  let effectiveRef = 'HEAD';
  if (params.diffMode === 'branch') {
    const candidateRef = params.baseRef?.trim() || (await resolveBaseRef(params.root))?.baseRef;
    if (candidateRef) {
      const mergeBase = await computeMergeBase(params.root, candidateRef);
      effectiveRef = mergeBase ?? candidateRef;
    }
  } else if (params.baseRef?.trim()) {
    effectiveRef = params.baseRef.trim();
  }

  const [beforeImage, afterImage] = await Promise.all([
    readGitBinaryAtRef(params.root, params.relPath, effectiveRef),
    readDiskImageDataUrl(params.root, params.relPath),
  ]);

  if (!beforeImage && !afterImage) return undefined;

  return {
    ...(afterImage
      ? { mediaDataUrl: afterImage.dataUrl, mediaMimeType: afterImage.mimeType }
      : {}),
    ...(beforeImage
      ? { beforeMediaDataUrl: beforeImage.dataUrl, beforeMediaMimeType: beforeImage.mimeType }
      : {}),
  };
}
