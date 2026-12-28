/**
 * 工作台「产物」库（参考 Kettu Artifacts）：
 * - 自动扫描已知项目里最近可交付文件（文档 / 幻灯片 / 网页 / 画布 / 表格），
 *   排除依赖与构建目录；导入的文件复制到扩展存储，不改动用户原文件；
 * - 记录持久化在 globalState，保存用户重命名、已读时间、软删除（保留 30 天）与永久删除标记；
 * - 软删除只从产物库隐藏（工作区原文件保留在磁盘上），永久删除工作区记录后直到文件再次修改前不再自动收录；
 * - 读预览统一按文件格式返回 Markdown / HTML / CSV / 文本 / SVG 图片，Office/PDF 等二进制提示用编辑器打开。
 */
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, open as openFileHandle, readFile, readdir, rm, stat } from 'node:fs/promises';
import { basename, extname, join, relative } from 'node:path';
import type {
  ArtifactItem,
  ArtifactKind,
  ArtifactOrigin,
  ArtifactPreviewData,
  ArtifactPreviewKind,
} from '@harness-deck/shared';
import { normalizeProjectPath, projectBaseName } from '../projects/ProjectService.ts';

export const ARTIFACTS_STORAGE_KEY = 'harnessDeck.hub.artifacts';
export const ARTIFACT_TRASH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_ARTIFACTS = 600;
const MAX_DISMISSED = 1_000;
const MAX_SCAN_PROJECTS = 20;
const MAX_SCAN_FILES_PER_PROJECT = 120;
const MAX_SCAN_VISITED_PER_PROJECT = 6_000;
const MAX_SCAN_DEPTH = 5;
const MAX_PREVIEW_TEXT_BYTES = 500 * 1024;
const MAX_PREVIEW_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_SNIPPET_READ_BYTES = 2 * 1024;
const MAX_SNIPPET_CHARS = 220;
const MAX_SVG_THUMBNAIL_BYTES = 12 * 1024;

const ARTIFACT_EXTENSION_MAP: Readonly<Record<string, ArtifactKind>> = {
  '.md': 'document',
  '.markdown': 'document',
  '.mdx': 'document',
  '.txt': 'document',
  '.doc': 'document',
  '.docx': 'document',
  '.pdf': 'document',
  '.rtf': 'document',
  '.odt': 'document',
  '.ppt': 'slides',
  '.pptx': 'slides',
  '.key': 'slides',
  '.odp': 'slides',
  '.html': 'web',
  '.htm': 'web',
  '.csv': 'sheet',
  '.tsv': 'sheet',
  '.xls': 'sheet',
  '.xlsx': 'sheet',
  '.ods': 'sheet',
  '.numbers': 'sheet',
  '.svg': 'canvas',
  '.drawio': 'canvas',
  '.excalidraw': 'canvas',
};

const SCAN_SKIP_DIRS: ReadonlySet<string> = new Set([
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
  'vendor',
]);

const IMAGE_PREVIEW_FORMATS: Readonly<Record<string, string>> = {
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

export interface StoredArtifactRecord {
  readonly id: string;
  readonly title: string;
  readonly kind: ArtifactKind;
  readonly format: string;
  readonly path: string;
  readonly relativePath: string;
  readonly projectPath: string;
  readonly origin: ArtifactOrigin;
  readonly size: number;
  readonly version: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly seenAt?: number;
  readonly deletedAt?: number;
  /** 最近一次扫描/导入时的文件 mtime（毫秒），用于检测外部修改与永久删除后的重现。 */
  readonly mtimeMs: number;
  readonly snippet?: string;
  readonly thumbnailDataUrl?: string;
}

export interface StoredArtifactDismissedEntry {
  readonly path: string;
  readonly mtimeMs: number;
}

export interface StoredArtifactData {
  readonly records: readonly StoredArtifactRecord[];
  readonly dismissed: readonly StoredArtifactDismissedEntry[];
}

export interface ScannedArtifactFile {
  readonly path: string;
  readonly relativePath: string;
  readonly projectPath: string;
  readonly kind: ArtifactKind;
  readonly format: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly createdAt: number;
  readonly snippet?: string;
  readonly thumbnailDataUrl?: string;
}

export interface ArtifactLibraryDeps {
  readonly globalState: {
    get<T>(key: string): T | undefined;
    update(key: string, value: unknown): PromiseLike<void>;
  };
  readonly getKnownProjectPaths: () => readonly string[];
  readonly now: () => number;
  readonly artifactsDir?: string;
  readonly persist?: (data: StoredArtifactData) => Promise<void>;
}

function isArtifactKind(value: unknown): value is ArtifactKind {
  return value === 'document' || value === 'slides' || value === 'web' || value === 'canvas' || value === 'sheet';
}

function isArtifactOrigin(value: unknown): value is ArtifactOrigin {
  return value === 'workspace' || value === 'imported';
}

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export function classifyArtifactFile(filePath: string): { readonly kind: ArtifactKind; readonly format: string } | undefined {
  const format = extname(filePath).slice(1).toLowerCase();
  const kind = ARTIFACT_EXTENSION_MAP[`.${format}`];
  return kind ? { kind, format } : undefined;
}

export function artifactTitleFromPath(filePath: string): string {
  const base = basename(filePath);
  const ext = extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  return (stem || base).trim() || base;
}

/** 解析持久化产物库数据，丢弃非法条目并清理超过 30 天软删除保留期的记录。 */
export function parseStoredArtifactData(raw: unknown, now: number): StoredArtifactData {
  const records: StoredArtifactRecord[] = [];
  const dismissed: StoredArtifactDismissedEntry[] = [];
  const seenIds = new Set<string>();
  const seenPaths = new Set<string>();
  if (raw && typeof raw === 'object') {
    const obj = raw as { records?: unknown; dismissed?: unknown };
    if (Array.isArray(obj.records)) {
      for (const entry of obj.records) {
        if (!entry || typeof entry !== 'object') continue;
        const r = entry as Record<string, unknown>;
        if (typeof r.id !== 'string' || !r.id) continue;
        if (typeof r.path !== 'string' || !r.path) continue;
        if (!isArtifactKind(r.kind)) continue;
        if (seenIds.has(r.id) || seenPaths.has(r.path)) continue;
        const format =
          typeof r.format === 'string' && r.format
            ? r.format.toLowerCase()
            : (extname(r.path).slice(1).toLowerCase() || 'bin');
        const deletedAt = finiteNumber(r.deletedAt, Number.NaN);
        if (Number.isFinite(deletedAt) && deletedAt + ARTIFACT_TRASH_TTL_MS <= now) continue;
        const updatedAt = finiteNumber(r.updatedAt, now);
        const seenAt = finiteNumber(r.seenAt, Number.NaN);
        const record: StoredArtifactRecord = {
          id: r.id,
          title: typeof r.title === 'string' && r.title.trim() ? r.title.trim() : artifactTitleFromPath(r.path),
          kind: r.kind,
          format,
          path: r.path,
          relativePath:
            typeof r.relativePath === 'string' && r.relativePath ? r.relativePath : basename(r.path),
          projectPath: typeof r.projectPath === 'string' ? normalizeProjectPath(r.projectPath) : '',
          origin: isArtifactOrigin(r.origin) ? r.origin : 'workspace',
          size: Math.max(0, finiteNumber(r.size, 0)),
          version: Math.max(1, Math.floor(finiteNumber(r.version, 1))),
          createdAt: finiteNumber(r.createdAt, updatedAt),
          updatedAt,
          ...(Number.isFinite(seenAt) ? { seenAt } : {}),
          ...(Number.isFinite(deletedAt) ? { deletedAt } : {}),
          mtimeMs: finiteNumber(r.mtimeMs, updatedAt),
          ...(typeof r.snippet === 'string' && r.snippet.trim()
            ? { snippet: r.snippet.slice(0, MAX_SNIPPET_CHARS) }
            : {}),
          ...(typeof r.thumbnailDataUrl === 'string' &&
          r.thumbnailDataUrl.startsWith('data:image/svg+xml;base64,') &&
          r.thumbnailDataUrl.length <= MAX_SVG_THUMBNAIL_BYTES * 2
            ? { thumbnailDataUrl: r.thumbnailDataUrl }
            : {}),
        };
        seenIds.add(record.id);
        seenPaths.add(record.path);
        records.push(record);
      }
    }
    if (Array.isArray(obj.dismissed)) {
      for (const entry of obj.dismissed) {
        if (!entry || typeof entry !== 'object') continue;
        const d = entry as Record<string, unknown>;
        if (typeof d.path !== 'string' || !d.path) continue;
        dismissed.push({ path: d.path, mtimeMs: finiteNumber(d.mtimeMs, 0) });
      }
    }
  }
  return {
    records: records.slice(-MAX_ARTIFACTS),
    dismissed: dismissed.slice(-MAX_DISMISSED),
  };
}

export function renameArtifactRecord(
  records: readonly StoredArtifactRecord[],
  id: string,
  title: string,
): readonly StoredArtifactRecord[] {
  const nextTitle = title.trim();
  if (!nextTitle) return records;
  return records.map((record) => (record.id === id ? { ...record, title: nextTitle } : record));
}

export function softDeleteArtifactRecord(
  records: readonly StoredArtifactRecord[],
  id: string,
  at: number,
): readonly StoredArtifactRecord[] {
  return records.map((record) =>
    record.id === id && record.deletedAt === undefined ? { ...record, deletedAt: at } : record,
  );
}

export function restoreArtifactRecord(
  records: readonly StoredArtifactRecord[],
  id: string,
): readonly StoredArtifactRecord[] {
  return records.map((record) => {
    if (record.id !== id || record.deletedAt === undefined) return record;
    const { deletedAt: _deletedAt, ...rest } = record;
    return rest;
  });
}

export function eraseArtifactRecord(
  records: readonly StoredArtifactRecord[],
  id: string,
): readonly StoredArtifactRecord[] {
  return records.filter((record) => record.id !== id);
}

export function emptyArtifactTrashRecords(
  records: readonly StoredArtifactRecord[],
): readonly StoredArtifactRecord[] {
  return records.filter((record) => record.deletedAt === undefined);
}

export function markArtifactSeenRecord(
  records: readonly StoredArtifactRecord[],
  id: string,
): readonly StoredArtifactRecord[] {
  return records.map((record) =>
    record.id === id ? { ...record, seenAt: record.updatedAt } : record,
  );
}

/** 把项目扫描结果合并进已存记录：保留用户重命名/已读/删除状态，检测文件变化递增版本。 */
export function mergeScannedArtifacts(
  records: readonly StoredArtifactRecord[],
  scanned: readonly ScannedArtifactFile[],
  dismissed: readonly StoredArtifactDismissedEntry[],
  now: number,
): readonly StoredArtifactRecord[] {
  const byPath = new Map(records.map((record) => [record.path, record]));
  const dismissedByPath = new Map(dismissed.map((entry) => [entry.path, entry]));
  const seenPaths = new Set<string>();
  const next: StoredArtifactRecord[] = [];

  for (const item of scanned) {
    if (seenPaths.has(item.path)) continue;
    seenPaths.add(item.path);
    const hidden = dismissedByPath.get(item.path);
    if (hidden && item.mtimeMs <= hidden.mtimeMs) continue;
    const existing = byPath.get(item.path);
    if (existing) {
      const changed = item.mtimeMs > existing.mtimeMs + 1 || item.size !== existing.size;
      const snippet = item.snippet ?? (changed ? undefined : existing.snippet);
      const thumbnailDataUrl = item.thumbnailDataUrl ?? (changed ? undefined : existing.thumbnailDataUrl);
      next.push({
        ...existing,
        kind: item.kind,
        format: item.format,
        relativePath: item.relativePath,
        projectPath: item.projectPath,
        size: item.size,
        mtimeMs: item.mtimeMs,
        createdAt: existing.createdAt || item.createdAt || now,
        ...(changed ? { updatedAt: Math.max(now, item.mtimeMs), version: existing.version + 1 } : {}),
        ...(snippet ? { snippet } : {}),
        ...(thumbnailDataUrl ? { thumbnailDataUrl } : {}),
      });
      continue;
    }
    const updatedAt = item.mtimeMs || now;
    next.push({
      id: randomUUID(),
      title: artifactTitleFromPath(item.path),
      kind: item.kind,
      format: item.format,
      path: item.path,
      relativePath: item.relativePath,
      projectPath: item.projectPath,
      origin: 'workspace',
      size: item.size,
      version: 1,
      createdAt: item.createdAt || updatedAt || now,
      updatedAt,
      seenAt: updatedAt,
      mtimeMs: item.mtimeMs,
      ...(item.snippet ? { snippet: item.snippet } : {}),
      ...(item.thumbnailDataUrl ? { thumbnailDataUrl: item.thumbnailDataUrl } : {}),
    });
  }

  for (const record of records) {
    if (record.origin === 'imported') {
      next.push(record);
      continue;
    }
    // 工作区记录未出现在本轮扫描（文件已删除或项目已移除）即移除；软删除记录只要文件还在就会被上面保留。
    if (seenPaths.has(record.path)) continue;
    const hidden = dismissedByPath.get(record.path);
    if (hidden) continue;
  }

  return next.slice(-MAX_ARTIFACTS);
}

export function toArtifactItem(record: StoredArtifactRecord): ArtifactItem {
  return {
    id: record.id,
    title: record.title,
    kind: record.kind,
    format: record.format,
    path: record.path,
    relativePath: record.relativePath,
    projectPath: record.projectPath,
    projectName: record.projectPath ? projectBaseName(record.projectPath) : '',
    origin: record.origin,
    size: record.size,
    version: record.version,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.seenAt !== undefined ? { seenAt: record.seenAt } : {}),
    ...(record.deletedAt !== undefined ? { deletedAt: record.deletedAt } : {}),
    ...(record.snippet ? { snippet: record.snippet } : {}),
    ...(record.thumbnailDataUrl ? { thumbnailDataUrl: record.thumbnailDataUrl } : {}),
  };
}

/** 从文本文件头部提取轻量摘要文本，供产物卡片缩略页展示真实内容。 */
export function extractTextSnippet(raw: string, format: string): string | undefined {
  const cleaned = raw.replace(/^﻿/u, '');
  if (format === 'csv' || format === 'tsv') {
    const lines = cleaned
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 4);
    const joined = lines.join('\n').slice(0, MAX_SNIPPET_CHARS).trim();
    return joined || undefined;
  }
  if (format === 'html' || format === 'htm') {
    const titleMatch = /<title[^>]*>([^<]+)<\/title>/iu.exec(cleaned);
    const headingMatch = /<h[12][^>]*>([\s\S]*?)<\/h[12]>/iu.exec(cleaned);
    const pMatch = /<p[^>]*>([\s\S]*?)<\/p>/iu.exec(cleaned);
    const parts = [titleMatch?.[1], headingMatch?.[1], pMatch?.[1]]
      .filter((s): s is string => Boolean(s))
      .map((s) => s.replace(/<[^>]+>/gu, ' ').replace(/\s+/gu, ' ').trim())
      .filter(Boolean);
    const unique = [...new Set(parts)];
    const joined = unique.join('\n').slice(0, MAX_SNIPPET_CHARS).trim();
    return joined || undefined;
  }
  // Markdown / Plain text：去掉 YAML frontmatter、HTML 注释/标签和常见 Markdown 语法符号，取前 4 行可读内容
  const withoutFrontmatter = cleaned
    .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/u, '')
    .replace(/<!--[\s\S]*?-->/gu, '');
  const lines: string[] = [];
  for (const rawLine of withoutFrontmatter.split(/\r?\n/u)) {
    const trimmedRaw = rawLine.trim();
    if (!trimmedRaw || trimmedRaw.startsWith('```') || /^[-=]{3,}$/u.test(trimmedRaw)) continue;
    const line = trimmedRaw
      .replace(/<[^>]+>/gu, ' ')
      .replace(/&nbsp;/giu, ' ')
      .replace(/&amp;/giu, '&')
      .replace(/&lt;/giu, '<')
      .replace(/&gt;/giu, '>')
      .replace(/&quot;/giu, '"')
      .replace(/^\s*#{1,6}\s+/u, '')
      .replace(/^\s*[-*+]\s+/u, '• ')
      .replace(/^\s*>\s+/u, '')
      .replace(/!\[([^\]]*)\]\([^)]*\)/gu, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
      .replace(/[`*_~]/gu, '')
      .replace(/\s+/gu, ' ')
      .trim();
    if (!line || /^[-=|•·\s]+$/u.test(line)) continue;
    lines.push(line);
    if (lines.length >= 4) break;
  }
  const joined = lines.join('\n').slice(0, MAX_SNIPPET_CHARS).trim();
  return joined || undefined;
}

async function readCardPreviewMeta(
  filePath: string,
  format: string,
  size: number,
): Promise<{ readonly snippet?: string; readonly thumbnailDataUrl?: string }> {
  try {
    if (format === 'svg' && size > 0 && size <= MAX_SVG_THUMBNAIL_BYTES) {
      const text = await readFile(filePath, 'utf8');
      if (/<svg[\s>]/iu.test(text) && !/<script[\s>]/iu.test(text)) {
        return {
          thumbnailDataUrl: `data:image/svg+xml;base64,${Buffer.from(text, 'utf8').toString('base64')}`,
        };
      }
      return {};
    }
    if (['md', 'markdown', 'mdx', 'txt', 'csv', 'tsv', 'html', 'htm'].includes(format) && size > 0) {
      const { text } = await readTextLimited(filePath, MAX_SNIPPET_READ_BYTES);
      const snippet = extractTextSnippet(text, format);
      return snippet ? { snippet } : {};
    }
  } catch {
    // 预览提取失败时回退到默认示意图，不阻塞扫描
  }
  return {};
}

function areArtifactRecordsEqual(
  prev: readonly StoredArtifactRecord[],
  next: readonly StoredArtifactRecord[],
): boolean {
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i]!;
    const b = next[i]!;
    if (
      a.id !== b.id ||
      a.path !== b.path ||
      a.title !== b.title ||
      a.kind !== b.kind ||
      a.format !== b.format ||
      a.relativePath !== b.relativePath ||
      a.projectPath !== b.projectPath ||
      a.origin !== b.origin ||
      a.size !== b.size ||
      a.version !== b.version ||
      a.createdAt !== b.createdAt ||
      a.updatedAt !== b.updatedAt ||
      a.seenAt !== b.seenAt ||
      a.deletedAt !== b.deletedAt ||
      a.mtimeMs !== b.mtimeMs ||
      a.snippet !== b.snippet ||
      a.thumbnailDataUrl !== b.thumbnailDataUrl
    ) {
      return false;
    }
  }
  return true;
}

export async function scanProjectArtifacts(
  projectPath: string,
  options?: {
    readonly maxFiles?: number;
    readonly maxVisited?: number;
    readonly maxDepth?: number;
    readonly existingByPath?: ReadonlyMap<string, StoredArtifactRecord>;
  },
): Promise<ScannedArtifactFile[]> {
  const maxFiles = options?.maxFiles ?? MAX_SCAN_FILES_PER_PROJECT;
  const maxVisited = options?.maxVisited ?? MAX_SCAN_VISITED_PER_PROJECT;
  const maxDepth = options?.maxDepth ?? MAX_SCAN_DEPTH;
  const existingByPath = options?.existingByPath;
  const normalizedProject = normalizeProjectPath(projectPath);
  const results: ScannedArtifactFile[] = [];
  let visited = 0;
  let stopped = false;

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (stopped || depth > maxDepth) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= maxFiles || visited >= maxVisited) {
        stopped = true;
        return;
      }
      visited++;
      if (entry.name.startsWith('.')) continue;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SCAN_SKIP_DIRS.has(entry.name)) continue;
        await walk(fullPath, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const classified = classifyArtifactFile(fullPath);
      if (!classified) continue;
      try {
        const info = await stat(fullPath);
        const existing = existingByPath?.get(fullPath);
        const unchanged =
          existing !== undefined &&
          existing.size === info.size &&
          Math.abs(existing.mtimeMs - info.mtimeMs) <= 1;
        const meta = unchanged
          ? {
              ...(existing.snippet ? { snippet: existing.snippet } : {}),
              ...(existing.thumbnailDataUrl ? { thumbnailDataUrl: existing.thumbnailDataUrl } : {}),
            }
          : await readCardPreviewMeta(fullPath, classified.format, info.size);
        results.push({
          path: fullPath,
          relativePath: relative(normalizedProject, fullPath).replace(/\\/gu, '/'),
          projectPath: normalizedProject,
          kind: classified.kind,
          format: classified.format,
          size: info.size,
          mtimeMs: info.mtimeMs,
          createdAt: info.birthtimeMs && info.birthtimeMs > 0 ? Math.min(info.birthtimeMs, info.mtimeMs) : info.mtimeMs,
          ...(meta.snippet ? { snippet: meta.snippet } : {}),
          ...(meta.thumbnailDataUrl ? { thumbnailDataUrl: meta.thumbnailDataUrl } : {}),
        });
      } catch {
        // 忽略扫描期间被删除或不可读取的文件
      }
    }
  };

  await walk(normalizedProject, 0);
  return results;
}

async function readTextLimited(
  filePath: string,
  maxBytes: number,
): Promise<{ readonly text: string; readonly truncated: boolean }> {
  const handle = await openFileHandle(filePath, 'r');
  try {
    const buffer = Buffer.alloc(maxBytes + 1);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes + 1, 0);
    const truncated = bytesRead > maxBytes;
    const slice = buffer.subarray(0, Math.min(bytesRead, maxBytes)).toString('utf8');
    return { text: slice, truncated };
  } finally {
    await handle.close();
  }
}

export interface ImportArtifactPathsResult {
  readonly imported: number;
  readonly skipped: number;
  readonly error?: string;
}

export class ArtifactLibrary {
  private records: readonly StoredArtifactRecord[];
  private dismissed: readonly StoredArtifactDismissedEntry[];
  private refreshing: Promise<void> | undefined;

  constructor(private readonly deps: ArtifactLibraryDeps) {
    const parsed = parseStoredArtifactData(deps.globalState.get(ARTIFACTS_STORAGE_KEY), deps.now());
    this.records = [...parsed.records];
    this.dismissed = [...parsed.dismissed];
  }

  private persist(): Promise<void> {
    const data: StoredArtifactData = { records: this.records, dismissed: this.dismissed };
    if (this.deps.persist) return this.deps.persist(data);
    return Promise.resolve(this.deps.globalState.update(ARTIFACTS_STORAGE_KEY, data));
  }

  listState(): { readonly artifacts: readonly ArtifactItem[]; readonly deletedArtifacts: readonly ArtifactItem[] } {
    const active: ArtifactItem[] = [];
    const deleted: ArtifactItem[] = [];
    for (const record of this.records) {
      const item = toArtifactItem(record);
      if (record.deletedAt !== undefined) deleted.push(item);
      else active.push(item);
    }
    active.sort((a, b) => b.updatedAt - a.updatedAt);
    deleted.sort((a, b) => (b.deletedAt ?? 0) - (a.deletedAt ?? 0));
    return { artifacts: active, deletedArtifacts: deleted };
  }

  private getRecord(id: string): StoredArtifactRecord | undefined {
    return this.records.find((record) => record.id === id);
  }

  /** 清理超过 30 天保留期的软删除记录，并顺带清理失效的永久删除忽略项。 */
  private purgeExpired(now: number): void {
    const expired = this.records.filter(
      (record) => record.deletedAt !== undefined && record.deletedAt + ARTIFACT_TRASH_TTL_MS <= now,
    );
    if (expired.length === 0) return;
    this.records = this.records.filter((record) => !expired.includes(record));
    for (const record of expired) {
      if (record.origin === 'imported') this.removeImportedDir(record.id);
    }
  }

  private removeImportedDir(id: string): void {
    if (!this.deps.artifactsDir) return;
    void rm(join(this.deps.artifactsDir, 'imported', id), { recursive: true, force: true }).catch(() => undefined);
  }

  /** 重新扫描已知项目并刷新产物库；并发调用共享同一次扫描。 */
  refresh(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      const now = this.deps.now();
      this.purgeExpired(now);
      const projectPaths: string[] = [];
      const seen = new Set<string>();
      for (const raw of this.deps.getKnownProjectPaths()) {
        const normalized = normalizeProjectPath(raw);
        if (!normalized || seen.has(normalized)) continue;
        seen.add(normalized);
        projectPaths.push(normalized);
        if (projectPaths.length >= MAX_SCAN_PROJECTS) break;
      }
      const existingByPath = new Map(this.records.map((record) => [record.path, record]));
      const groups = await Promise.all(
        projectPaths.map((projectPath) => scanProjectArtifacts(projectPath, { existingByPath })),
      );
      const scanned = groups.flat();
      const merged = mergeScannedArtifacts(this.records, scanned, this.dismissed, now);
      const activeImported = new Set(
        merged.filter((record) => record.origin === 'imported').map((record) => record.path),
      );
      this.dismissed = this.dismissed
        .filter((entry) => !activeImported.has(entry.path))
        .slice(-MAX_DISMISSED);
      const changed = !areArtifactRecordsEqual(this.records, merged);
      this.records = merged;
      if (changed) await this.persist();
    })().finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  async rename(id: string, title: string): Promise<boolean> {
    const next = renameArtifactRecord(this.records, id, title);
    if (next === this.records) return false;
    this.records = next;
    await this.persist();
    return true;
  }

  async softDelete(id: string): Promise<boolean> {
    if (!this.getRecord(id)) return false;
    this.records = softDeleteArtifactRecord(this.records, id, this.deps.now());
    await this.persist();
    return true;
  }

  async softDeleteMany(ids: readonly string[]): Promise<number> {
    const idSet = new Set(ids);
    const at = this.deps.now();
    let changed = 0;
    this.records = this.records.map((record) => {
      if (!idSet.has(record.id) || record.deletedAt !== undefined) return record;
      changed++;
      return { ...record, deletedAt: at };
    });
    if (changed > 0) await this.persist();
    return changed;
  }

  async restore(id: string): Promise<boolean> {
    const record = this.getRecord(id);
    if (!record || record.deletedAt === undefined) return false;
    this.records = restoreArtifactRecord(this.records, id);
    await this.persist();
    return true;
  }

  async restoreMany(ids: readonly string[]): Promise<number> {
    const idSet = new Set(ids);
    let changed = 0;
    this.records = this.records.map((record) => {
      if (!idSet.has(record.id) || record.deletedAt === undefined) return record;
      changed++;
      const { deletedAt: _deletedAt, ...rest } = record;
      return rest;
    });
    if (changed > 0) await this.persist();
    return changed;
  }

  async erase(id: string): Promise<boolean> {
    const record = this.getRecord(id);
    if (!record) return false;
    this.records = eraseArtifactRecord(this.records, id);
    if (record.origin === 'imported') {
      this.removeImportedDir(record.id);
    } else {
      this.dismissed = [...this.dismissed, { path: record.path, mtimeMs: record.mtimeMs }].slice(-MAX_DISMISSED);
    }
    await this.persist();
    return true;
  }

  async eraseMany(ids: readonly string[]): Promise<number> {
    const idSet = new Set(ids);
    const targets = this.records.filter((record) => idSet.has(record.id));
    if (targets.length === 0) return 0;
    this.records = this.records.filter((record) => !idSet.has(record.id));
    const newlyDismissed: StoredArtifactDismissedEntry[] = [];
    for (const record of targets) {
      if (record.origin === 'imported') {
        this.removeImportedDir(record.id);
      } else {
        newlyDismissed.push({ path: record.path, mtimeMs: record.mtimeMs });
      }
    }
    if (newlyDismissed.length > 0) {
      this.dismissed = [...this.dismissed, ...newlyDismissed].slice(-MAX_DISMISSED);
    }
    await this.persist();
    return targets.length;
  }

  async emptyTrash(): Promise<number> {
    const deleted = this.records.filter((record) => record.deletedAt !== undefined);
    if (deleted.length === 0) return 0;
    this.records = emptyArtifactTrashRecords(this.records);
    for (const record of deleted) {
      if (record.origin === 'imported') {
        this.removeImportedDir(record.id);
      } else {
        this.dismissed = [...this.dismissed, { path: record.path, mtimeMs: record.mtimeMs }].slice(-MAX_DISMISSED);
      }
    }
    await this.persist();
    return deleted.length;
  }

  async markSeen(id: string): Promise<boolean> {
    if (!this.getRecord(id)) return false;
    this.records = markArtifactSeenRecord(this.records, id);
    await this.persist();
    return true;
  }

  /** 导入外部文件：复制到扩展存储下的产物目录并登记为 imported 产物。 */
  async importPaths(filePaths: readonly string[], projectPath: string): Promise<ImportArtifactPathsResult> {
    const now = this.deps.now();
    const normalizedProject = normalizeProjectPath(projectPath);
    let imported = 0;
    let skipped = 0;
    let lastError: string | undefined;
    for (const raw of filePaths) {
      const source = raw.trim();
      if (!source) continue;
      const classified = classifyArtifactFile(source);
      if (!classified) {
        skipped++;
        continue;
      }
      try {
        const info = await stat(source);
        if (!info.isFile()) {
          skipped++;
          continue;
        }
        const id = randomUUID();
        let targetPath = source;
        if (this.deps.artifactsDir) {
          const destDir = join(this.deps.artifactsDir, 'imported', id);
          await mkdir(destDir, { recursive: true });
          targetPath = join(destDir, basename(source));
          await copyFile(source, targetPath);
        }
        const finalInfo = this.deps.artifactsDir ? await stat(targetPath) : info;
        const meta = await readCardPreviewMeta(targetPath, classified.format, finalInfo.size);
        const importedRecord: StoredArtifactRecord = {
          id,
          title: artifactTitleFromPath(source),
          kind: classified.kind,
          format: classified.format,
          path: targetPath,
          relativePath: basename(source),
          projectPath: normalizedProject,
          origin: 'imported',
          size: finalInfo.size,
          version: 1,
          createdAt: now,
          updatedAt: now,
          seenAt: now,
          mtimeMs: finalInfo.mtimeMs,
          ...(meta.snippet ? { snippet: meta.snippet } : {}),
          ...(meta.thumbnailDataUrl ? { thumbnailDataUrl: meta.thumbnailDataUrl } : {}),
        };
        this.records = [...this.records, importedRecord].slice(-MAX_ARTIFACTS);
        imported++;
      } catch (error) {
        skipped++;
        lastError = error instanceof Error ? error.message : String(error);
      }
    }
    if (imported > 0) await this.persist();
    return { imported, skipped, ...(lastError ? { error: lastError } : {}) };
  }

  /** 导入文件夹：递归扫描其中支持的产物文件并复制到扩展存储。 */
  async importDirectory(folderPath: string, projectPath: string): Promise<ImportArtifactPathsResult> {
    const scanned = await scanProjectArtifacts(folderPath, { maxFiles: 120, maxDepth: 6 });
    return this.importPaths(
      scanned.map((item) => item.path),
      projectPath,
    );
  }

  /** 读取产物内容用于面板内预览。 */
  async readPreview(id: string, requestId: number): Promise<ArtifactPreviewData> {
    const record = this.getRecord(id);
    if (!record) {
      return {
        requestId,
        artifactId: id,
        format: '',
        previewKind: 'unsupported',
        error: 'Artifact not found',
      };
    }
    const base = { requestId, artifactId: record.id, format: record.format };
    const unsupported = (): ArtifactPreviewData => ({ ...base, previewKind: 'unsupported' as const });
    try {
      const previewKind: ArtifactPreviewKind =
        ['md', 'markdown', 'mdx'].includes(record.format)
          ? 'markdown'
          : ['html', 'htm'].includes(record.format)
            ? 'html'
            : ['csv', 'tsv'].includes(record.format)
              ? 'csv'
              : record.format === 'txt'
                ? 'text'
                : IMAGE_PREVIEW_FORMATS[record.format]
                  ? 'image'
                  : 'unsupported';
      if (previewKind === 'unsupported') return unsupported();
      if (previewKind === 'image') {
        const info = await stat(record.path);
        if (info.size > MAX_PREVIEW_IMAGE_BYTES) return unsupported();
        const bytes = await readFile(record.path);
        const mimeType = IMAGE_PREVIEW_FORMATS[record.format]!;
        return { ...base, previewKind, dataUrl: `data:${mimeType};base64,${bytes.toString('base64')}`, mimeType };
      }
      const { text, truncated } = await readTextLimited(record.path, MAX_PREVIEW_TEXT_BYTES);
      return { ...base, previewKind, content: text, ...(truncated ? { truncated: true } : {}) };
    } catch (error) {
      return {
        ...base,
        previewKind: 'unsupported',
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
