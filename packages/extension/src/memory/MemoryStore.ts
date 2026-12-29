/**
 * 跨底层共享的本地透明可编辑长期记忆存储（MemoryStore）：
 * - 零原生依赖：使用 UTF-8 JSON 持久化 + 同目录临时文件 `fsync` + 原子 `rename`；
 * - 内存索引缓存：读取/检索直接命中缓存，变更后防抖/序列化落盘避免并发写撕裂；
 * - 双作用域：`global`（个人通用偏好）与 `project`（按规范化 `projectPath` 隔离）；
 * - 严格容量上限（默认 `MAX_MEMORIES = 2000`），超限时自动淘汰低重要度且 `temporary` 的陈旧条目；
 * - 严格支持 `incognito` 无痕模式：不读写、不累加 `accessCount`、拒绝写入。
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, statSync, watch, type FSWatcher } from 'node:fs';
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { withFileLock } from '../storage/localSharedSync.ts';
import {
  buildSearchIndex,
  clamp01,
  DEFAULT_MAX_RETRIEVED,
  DEFAULT_MIN_SCORE,
  findDuplicatesAndPruneCandidates,
  normalizeProjectPath,
  normalizeTags,
  retrieveRelevant,
  updateIndexedEntry,
  type MemoryDurability,
  type MemoryEntry,
  type MemoryScope,
  type MemorySearchIndex,
  type MemorySearchOptions,
  type MemorySearchResult,
  type MemorySource,
  type MemoryTidyOptions,
} from './MemorySearch.ts';

export const MAX_MEMORIES = 2000;
export const MAX_MEMORY_CONTENT_CHARS = 4000;
export const DEFAULT_MEMORY_IMPORTANCE = 0.6;
export const MEMORY_FILE_VERSION = 1;

export interface MemoryConfig {
  readonly enabled: boolean;
  readonly autoRetrieve: boolean;
  readonly maxRetrieved: number;
  readonly minScore: number;
}

export const DEFAULT_MEMORY_CONFIG: MemoryConfig = {
  enabled: true,
  autoRetrieve: true,
  maxRetrieved: DEFAULT_MAX_RETRIEVED,
  minScore: DEFAULT_MIN_SCORE,
};

export interface MemoryAddInput {
  readonly content: string;
  readonly scope?: MemoryScope;
  readonly projectPath?: string;
  readonly importance?: number;
  readonly durability?: MemoryDurability;
  readonly tags?: readonly string[];
  readonly source?: MemorySource;
  readonly embedding?: readonly number[];
  readonly incognito?: boolean;
}

export interface MemoryUpdatePatch {
  readonly content?: string;
  readonly scope?: MemoryScope;
  readonly projectPath?: string;
  readonly importance?: number;
  readonly durability?: MemoryDurability;
  readonly tags?: readonly string[];
  readonly embedding?: readonly number[] | null;
  readonly incognito?: boolean;
}

export interface MemoryListFilter {
  readonly scope?: MemoryScope | 'all';
  readonly projectPath?: string;
  readonly includeAllProjects?: boolean;
  readonly tag?: string;
  readonly durability?: MemoryDurability;
  readonly source?: MemorySource;
  readonly limit?: number;
}

export interface MemoryStoreSearchOptions extends MemorySearchOptions {
  /** 是否在命中时更新 `accessCount` / `lastAccessedAt`（`incognito` 时强制为 `false`）。 */
  readonly recordAccess?: boolean;
}

export interface MemoryStats {
  readonly total: number;
  readonly globalCount: number;
  readonly projectCount: number;
  readonly permanentCount: number;
  readonly temporaryCount: number;
  readonly projectCounts: Readonly<Record<string, number>>;
  readonly filePath: string;
  readonly maxMemories: number;
}

export interface MemoryTidyResult {
  readonly mergedGroups: number;
  readonly mergedEntriesRemoved: number;
  readonly prunedExpired: number;
  readonly remaining: number;
}

export interface MemoryStoreOptions {
  readonly filePath: string;
  readonly maxMemories?: number;
  readonly maxContentChars?: number;
  readonly persistDebounceMs?: number;
  readonly config?: Partial<MemoryConfig>;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
  /** 开启跨进程文件监听与 Read-Modify-Write 合并落盘（供 VS Code 与桌面端实时共享 `memory.json`）。 */
  readonly watchExternal?: boolean;
  /** 首次迁移源路径（例如旧版各自独立的 `<storageRoot>/memory.json`）。 */
  readonly legacyFilePath?: string;
  /** 记录已完成一次性迁移的标记文件路径，防止迁移后删除的记忆再次复活。 */
  readonly migrationMarkerPath?: string;
}

interface PersistedMemoryFile {
  readonly version: number;
  readonly config: MemoryConfig;
  readonly memories: MemoryEntry[];
}

function isErrnoCode(err: unknown, code: string): boolean {
  return Boolean(err && typeof err === 'object' && 'code' in err && (err as NodeJS.ErrnoException).code === code);
}

function sanitizeConfig(raw: unknown, fallback: MemoryConfig = DEFAULT_MEMORY_CONFIG): MemoryConfig {
  if (!raw || typeof raw !== 'object') return { ...fallback };
  const obj = raw as Record<string, unknown>;
  const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : fallback.enabled;
  const autoRetrieve = typeof obj.autoRetrieve === 'boolean' ? obj.autoRetrieve : fallback.autoRetrieve;
  const maxRetrieved =
    typeof obj.maxRetrieved === 'number' && Number.isFinite(obj.maxRetrieved)
      ? Math.max(1, Math.min(50, Math.floor(obj.maxRetrieved)))
      : fallback.maxRetrieved;
  const minScore =
    typeof obj.minScore === 'number' && Number.isFinite(obj.minScore)
      ? clamp01(obj.minScore)
      : fallback.minScore;
  return { enabled, autoRetrieve, maxRetrieved, minScore };
}

function sanitizeEmbedding(raw: unknown): readonly number[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: number[] = [];
  for (const item of raw) {
    if (typeof item !== 'number' || !Number.isFinite(item)) return undefined;
    out.push(item);
  }
  return out;
}

function sanitizeEntry(raw: unknown, maxContentChars: number): MemoryEntry | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : undefined;
  const content = typeof obj.content === 'string' ? obj.content.trim().slice(0, maxContentChars) : '';
  if (!id || !content) return undefined;

  const rawScope = obj.scope === 'project' ? 'project' : 'global';
  const normalizedProj = rawScope === 'project' ? normalizeProjectPath(typeof obj.projectPath === 'string' ? obj.projectPath : undefined) : undefined;
  const scope: MemoryScope = rawScope === 'project' && normalizedProj ? 'project' : 'global';

  const importance =
    typeof obj.importance === 'number' && Number.isFinite(obj.importance)
      ? clamp01(obj.importance)
      : DEFAULT_MEMORY_IMPORTANCE;
  const durability: MemoryDurability = obj.durability === 'temporary' ? 'temporary' : 'permanent';
  const tags = normalizeTags(Array.isArray(obj.tags) ? (obj.tags as string[]) : undefined);
  const source: MemorySource = obj.source === 'chat' || obj.source === 'auto' ? obj.source : 'manual';
  const createdAt =
    typeof obj.createdAt === 'number' && Number.isFinite(obj.createdAt) ? obj.createdAt : Date.now();
  const updatedAt =
    typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : createdAt;
  const lastAccessedAt =
    typeof obj.lastAccessedAt === 'number' && Number.isFinite(obj.lastAccessedAt) ? obj.lastAccessedAt : undefined;
  const accessCount =
    typeof obj.accessCount === 'number' && Number.isFinite(obj.accessCount) && obj.accessCount >= 0
      ? Math.floor(obj.accessCount)
      : 0;
  const embedding = sanitizeEmbedding(obj.embedding);

  return {
    id,
    content,
    scope,
    ...(scope === 'project' && normalizedProj ? { projectPath: normalizedProj } : {}),
    importance,
    durability,
    tags,
    source,
    createdAt,
    updatedAt,
    ...(lastAccessedAt !== undefined ? { lastAccessedAt } : {}),
    accessCount,
    ...(embedding ? { embedding } : {}),
  };
}

function isRetryableRenameError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveTimer) => {
    const t = setTimeout(resolveTimer, ms);
    t.unref?.();
  });
}

async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  const resolved = resolve(filePath);
  await mkdir(dirname(resolved), { recursive: true });
  const tmpPath = `${resolved}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  try {
    const handle = await open(tmpPath, 'wx', 0o600);
    try {
      await handle.writeFile(content, 'utf8');
      await handle.sync().catch(() => undefined);
    } finally {
      await handle.close();
    }
    let delayMs = 15;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await rename(tmpPath, resolved);
        return;
      } catch (err) {
        if (!isRetryableRenameError(err) || attempt === 4) {
          throw err;
        }
        await sleep(delayMs);
        delayMs *= 2;
      }
    }
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

function evictExcessEntries(map: Map<string, MemoryEntry>, maxMemories: number): MemoryEntry[] {
  const excess = map.size - maxMemories;
  if (excess <= 0) return [];
  const candidates = Array.from(map.values()).sort((a, b) => {
    const durDiff = (a.durability === 'temporary' ? 0 : 1) - (b.durability === 'temporary' ? 0 : 1);
    if (durDiff !== 0) return durDiff;
    if (a.importance !== b.importance) return a.importance - b.importance;
    const aTs = a.lastAccessedAt ?? a.updatedAt ?? a.createdAt;
    const bTs = b.lastAccessedAt ?? b.updatedAt ?? b.createdAt;
    if (aTs !== bTs) return aTs - bTs;
    return a.accessCount - b.accessCount;
  });
  const evicted: MemoryEntry[] = [];
  for (let i = 0; i < excess; i++) {
    const victim = candidates[i];
    if (victim) {
      map.delete(victim.id);
      evicted.push(victim);
    }
  }
  return evicted;
}

export class MemoryStore {
  readonly filePath: string;
  readonly maxMemories: number;
  readonly maxContentChars: number;
  private readonly persistDebounceMs: number;
  private readonly nowFn: () => number;
  private readonly log?: (line: string) => void;
  private readonly watchExternal: boolean;
  private readonly legacyFilePath?: string;
  private readonly migrationMarkerPath?: string;

  private config: MemoryConfig;
  private readonly entries = new Map<string, MemoryEntry>();
  private searchIndex?: MemorySearchIndex;
  private indexDirty = true;
  private dirty = false;
  private loaded = false;
  private loadingPromise?: Promise<boolean>;
  private configTouchedBeforeLoad = false;
  private pendingClearAllBeforeLoad = false;
  private readonly pendingUpserts = new Map<string, MemoryEntry>();
  private readonly pendingDeletes = new Set<string>();
  private flushConfigTouched = false;
  private flushClearAll = false;
  private readonly flushUpserts = new Map<string, MemoryEntry>();
  private readonly flushDeletes = new Set<string>();
  private readonly inFlightUpsertCounts = new Map<string, number>();
  private readonly inFlightDeleteCounts = new Map<string, number>();
  private inFlightClearAllCount = 0;
  private inFlightConfigTouchedCount = 0;
  private lastWrittenRaw = '';
  private lastWatchedMtimeMs = 0;
  private watcher?: FSWatcher;
  private reloadTimer?: ReturnType<typeof setTimeout>;
  private pollTimer?: ReturnType<typeof setInterval>;
  private disposed = false;
  private persistTimer?: ReturnType<typeof setTimeout>;
  private writeQueue: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<() => void>();

  constructor(options: MemoryStoreOptions) {
    this.filePath = resolve(options.filePath);
    this.maxMemories = Math.max(1, Math.floor(options.maxMemories ?? MAX_MEMORIES));
    this.maxContentChars = Math.max(64, Math.floor(options.maxContentChars ?? MAX_MEMORY_CONTENT_CHARS));
    this.persistDebounceMs = Math.max(0, Math.floor(options.persistDebounceMs ?? 80));
    this.config = sanitizeConfig(options.config, DEFAULT_MEMORY_CONFIG);
    this.nowFn = options.now ?? Date.now;
    this.log = options.log;
    this.watchExternal = options.watchExternal === true;
    this.legacyFilePath = options.legacyFilePath ? resolve(options.legacyFilePath) : undefined;
    this.migrationMarkerPath = options.migrationMarkerPath ? resolve(options.migrationMarkerPath) : undefined;
  }

  get isLoaded(): boolean {
    return this.loaded;
  }

  /** 从磁盘加载 UTF-8 JSON 数据并重建内存索引（单飞去重，且保留加载期间发生的内存变更）。 */
  async load(): Promise<void> {
    if (this.loadingPromise) {
      await this.loadingPromise;
      return;
    }
    const task = this.performLoad();
    this.loadingPromise = task;
    let shouldSchedulePersist = false;
    try {
      shouldSchedulePersist = await task;
    } finally {
      if (this.loadingPromise === task) {
        this.loadingPromise = undefined;
      }
    }
    if (shouldSchedulePersist && this.dirty) {
      this.schedulePersist();
    }
    if (this.watchExternal && !this.disposed && !this.watcher) {
      this.startWatching();
    }
  }

  private async readDiskPayload(targetPath: string): Promise<{
    readonly raw: string;
    readonly exists: boolean;
    readonly memories: readonly unknown[];
    readonly config: unknown;
  }> {
    try {
      const rawText = await readFile(targetPath, 'utf8');
      const parsed = JSON.parse(rawText) as Record<string, unknown>;
      const list = Array.isArray(parsed.memories) ? parsed.memories : [];
      return { raw: rawText, exists: true, memories: list, config: parsed.config };
    } catch (err) {
      if (isErrnoCode(err, 'ENOENT')) {
        return { raw: '', exists: false, memories: [], config: undefined };
      }
      this.log?.(`MemoryStore failed to load ${targetPath}: ${err instanceof Error ? err.message : String(err)}`);
      return { raw: '', exists: false, memories: [], config: undefined };
    }
  }

  private async performLoad(): Promise<boolean> {
    const primary = await this.readDiskPayload(this.filePath);
    this.lastWrittenRaw = primary.raw;

    let mergedDiskList: readonly unknown[] = primary.memories;
    let mergedConfig: unknown = primary.config;
    let migratedFromLegacy = false;

    if (
      this.legacyFilePath &&
      this.legacyFilePath !== this.filePath &&
      (!this.migrationMarkerPath || !existsSync(this.migrationMarkerPath))
    ) {
      const legacy = await this.readDiskPayload(this.legacyFilePath);
      if (legacy.exists && (legacy.memories.length > 0 || legacy.config !== undefined)) {
        const byId = new Map<string, MemoryEntry>();
        for (const item of primary.memories) {
          const e = sanitizeEntry(item, this.maxContentChars);
          if (e) byId.set(e.id, e);
        }
        let addedAny = false;
        for (const item of legacy.memories) {
          const e = sanitizeEntry(item, this.maxContentChars);
          if (!e) continue;
          const prev = byId.get(e.id);
          if (!prev || e.updatedAt > prev.updatedAt) {
            byId.set(e.id, e);
            addedAny = true;
            this.flushUpserts.set(e.id, e);
          }
        }
        if (mergedConfig === undefined && legacy.config !== undefined) {
          mergedConfig = legacy.config;
          this.flushConfigTouched = true;
          addedAny = true;
        }
        if (addedAny) {
          mergedDiskList = Array.from(byId.values());
          migratedFromLegacy = true;
        }
      }
      if (this.migrationMarkerPath) {
        await mkdir(dirname(this.migrationMarkerPath), { recursive: true }).catch(() => undefined);
        await writeFile(this.migrationMarkerPath, `${Date.now()}\n`, 'utf8').catch(() => undefined);
      }
    }

    const hadPending = this.applyLoadedState(mergedDiskList, mergedConfig);
    if (migratedFromLegacy) {
      this.dirty = true;
      return true;
    }
    return hadPending;
  }

  private applyLoadedState(diskMemories: readonly unknown[], diskConfig: unknown): boolean {
    const hadPendingMutations =
      this.pendingClearAllBeforeLoad ||
      this.configTouchedBeforeLoad ||
      this.pendingUpserts.size > 0 ||
      this.pendingDeletes.size > 0;

    if (diskConfig !== undefined && !this.configTouchedBeforeLoad) {
      this.config = sanitizeConfig(diskConfig, this.config);
    }

    const merged = new Map<string, MemoryEntry>();
    if (!this.pendingClearAllBeforeLoad) {
      for (const item of diskMemories) {
        const entry = sanitizeEntry(item, this.maxContentChars);
        if (entry && !this.pendingDeletes.has(entry.id)) {
          merged.set(entry.id, entry);
        }
      }
    }
    for (const [id, entry] of this.pendingUpserts) {
      if (!this.pendingDeletes.has(id)) {
        merged.set(id, entry);
      }
    }

    this.entries.clear();
    for (const [id, entry] of merged) {
      this.entries.set(id, entry);
    }

    this.pendingUpserts.clear();
    this.pendingDeletes.clear();
    this.pendingClearAllBeforeLoad = false;
    this.configTouchedBeforeLoad = false;

    const evictedOnLoad = this.enforceCapacity(hadPendingMutations || this.flushUpserts.size > 0);
    this.markIndexDirty();
    this.loaded = true;
    this.dirty = hadPendingMutations || evictedOnLoad;
    return this.dirty;
  }

  private shouldTrackPending(): boolean {
    return !this.loaded || Boolean(this.loadingPromise);
  }

  private recordPendingUpsert(entry: MemoryEntry): void {
    this.flushUpserts.set(entry.id, entry);
    this.flushDeletes.delete(entry.id);
    if (!this.shouldTrackPending()) return;
    this.pendingUpserts.set(entry.id, entry);
    this.pendingDeletes.delete(entry.id);
  }

  private recordPendingDelete(id: string): void {
    this.flushUpserts.delete(id);
    this.flushDeletes.add(id);
    if (!this.shouldTrackPending()) return;
    this.pendingUpserts.delete(id);
    this.pendingDeletes.add(id);
  }

  getConfig(): MemoryConfig {
    return { ...this.config };
  }

  updateConfig(patch: Partial<MemoryConfig>): MemoryConfig {
    this.config = sanitizeConfig(patch, this.config);
    this.flushConfigTouched = true;
    if (this.shouldTrackPending()) {
      this.configTouchedBeforeLoad = true;
    }
    this.dirty = true;
    this.schedulePersist();
    this.emitChange();
    return { ...this.config };
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  get(id: string): MemoryEntry | undefined {
    const trimmed = id.trim();
    if (!trimmed) return undefined;
    return this.entries.get(trimmed);
  }

  list(filter?: MemoryListFilter): MemoryEntry[] {
    const scopeFilter = filter?.scope ?? 'all';
    const normalizedProj = normalizeProjectPath(filter?.projectPath);
    const includeAllProjects = filter?.includeAllProjects === true;
    const tagFilter = filter?.tag?.trim().toLowerCase();

    const results: MemoryEntry[] = [];
    for (const entry of this.entries.values()) {
      if (scopeFilter === 'global' && entry.scope !== 'global') continue;
      if (scopeFilter === 'project' && entry.scope !== 'project') continue;
      if (entry.scope === 'project' && !includeAllProjects && normalizedProj && entry.projectPath !== normalizedProj) {
        continue;
      }
      if (tagFilter && !entry.tags.includes(tagFilter)) continue;
      if (filter?.durability && entry.durability !== filter.durability) continue;
      if (filter?.source && entry.source !== filter.source) continue;
      results.push(entry);
    }

    results.sort((a, b) => {
      if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
      return b.importance - a.importance;
    });

    if (typeof filter?.limit === 'number' && Number.isFinite(filter.limit)) {
      const limit = Math.max(0, Math.floor(filter.limit));
      return results.slice(0, limit);
    }
    return results;
  }

  add(input: MemoryAddInput): MemoryEntry {
    if (input.incognito === true) {
      throw new Error('Cannot save memory while incognito mode is active.');
    }

    const trimmed = input.content.trim();
    if (!trimmed) {
      throw new Error('Memory content cannot be empty.');
    }
    const content = trimmed.slice(0, this.maxContentChars);

    const normalizedProj = normalizeProjectPath(input.projectPath);
    const scope: MemoryScope = input.scope ?? (normalizedProj ? 'project' : 'global');
    if (scope === 'project' && !normalizedProj) {
      throw new Error('projectPath is required for project-scoped memory.');
    }

    const now = this.nowFn();
    const importance =
      typeof input.importance === 'number' && Number.isFinite(input.importance)
        ? clamp01(input.importance)
        : DEFAULT_MEMORY_IMPORTANCE;
    const durability: MemoryDurability = input.durability === 'temporary' ? 'temporary' : 'permanent';
    const tags = normalizeTags(input.tags);
    const source: MemorySource = input.source === 'chat' || input.source === 'auto' ? input.source : 'manual';
    const embedding = sanitizeEmbedding(input.embedding);

    const entry: MemoryEntry = {
      id: `mem_${randomUUID().slice(0, 12)}`,
      content,
      scope,
      ...(scope === 'project' && normalizedProj ? { projectPath: normalizedProj } : {}),
      importance,
      durability,
      tags,
      source,
      createdAt: now,
      updatedAt: now,
      accessCount: 0,
      ...(embedding ? { embedding } : {}),
    };

    this.entries.set(entry.id, entry);
    this.recordPendingUpsert(entry);
    this.enforceCapacity();
    this.markIndexDirty();
    this.dirty = true;
    this.schedulePersist();
    this.emitChange();
    return entry;
  }

  update(id: string, patch: MemoryUpdatePatch): MemoryEntry | undefined {
    if (patch.incognito === true) {
      throw new Error('Cannot update memory while incognito mode is active.');
    }

    const existing = this.entries.get(id.trim());
    if (!existing) return undefined;

    let content = existing.content;
    if (patch.content !== undefined) {
      const trimmed = patch.content.trim();
      if (!trimmed) {
        throw new Error('Memory content cannot be empty.');
      }
      content = trimmed.slice(0, this.maxContentChars);
    }

    const nextScope: MemoryScope = patch.scope ?? existing.scope;
    const rawProjectPath = patch.projectPath !== undefined ? patch.projectPath : existing.projectPath;
    const normalizedProj = nextScope === 'project' ? normalizeProjectPath(rawProjectPath) : undefined;
    if (nextScope === 'project' && !normalizedProj) {
      throw new Error('projectPath is required for project-scoped memory.');
    }

    const importance =
      patch.importance !== undefined && Number.isFinite(patch.importance)
        ? clamp01(patch.importance)
        : existing.importance;
    const durability: MemoryDurability = patch.durability ?? existing.durability;
    const tags = patch.tags !== undefined ? normalizeTags(patch.tags) : existing.tags;
    const embedding =
      patch.embedding === null
        ? undefined
        : patch.embedding !== undefined
          ? sanitizeEmbedding(patch.embedding)
          : existing.embedding;

    const updated: MemoryEntry = {
      ...existing,
      content,
      scope: nextScope,
      ...(nextScope === 'project' && normalizedProj ? { projectPath: normalizedProj } : {}),
      importance,
      durability,
      tags,
      updatedAt: this.nowFn(),
      ...(embedding ? { embedding } : {}),
    };
    if (nextScope === 'global' && 'projectPath' in updated) {
      delete (updated as { projectPath?: string }).projectPath;
    }
    if (patch.embedding === null && 'embedding' in updated) {
      delete (updated as { embedding?: readonly number[] }).embedding;
    }

    this.entries.set(updated.id, updated);
    this.recordPendingUpsert(updated);
    this.markIndexDirty();
    this.dirty = true;
    this.schedulePersist();
    this.emitChange();
    return updated;
  }

  remove(id: string): boolean {
    const trimmed = id.trim();
    const existed = this.entries.delete(trimmed);
    if (!existed) return false;
    this.recordPendingDelete(trimmed);
    this.markIndexDirty();
    this.dirty = true;
    this.schedulePersist();
    this.emitChange();
    return true;
  }

  /**
   * 清理记忆：
   * - 不传参数：清空全部记忆；
   * - 传 `'global'` / `'project'`：按作用域清空；
   * - 传 `{ scope, projectPath }`：精准清空某个项目的记忆。
   */
  clear(scope?: MemoryScope | { readonly scope?: MemoryScope; readonly projectPath?: string }): number {
    if (!scope) {
      const removed = this.entries.size;
      if (this.shouldTrackPending() && (this.loadingPromise || removed > 0)) {
        this.pendingClearAllBeforeLoad = true;
        this.pendingUpserts.clear();
        this.pendingDeletes.clear();
        this.entries.clear();
        this.markIndexDirty();
        this.dirty = true;
        this.schedulePersist();
        if (removed > 0) this.emitChange();
        return removed;
      }
      if (removed === 0) return 0;
      this.flushClearAll = true;
      this.flushUpserts.clear();
      this.flushDeletes.clear();
      this.entries.clear();
      this.markIndexDirty();
      this.dirty = true;
      this.schedulePersist();
      this.emitChange();
      return removed;
    }

    const targetScope = typeof scope === 'string' ? scope : scope.scope;
    const targetProject = typeof scope === 'string' ? undefined : normalizeProjectPath(scope.projectPath);

    let removed = 0;
    for (const [id, entry] of this.entries) {
      if (targetScope && entry.scope !== targetScope) continue;
      if (targetProject && entry.projectPath !== targetProject) continue;
      this.entries.delete(id);
      this.recordPendingDelete(id);
      removed++;
    }

    if (removed > 0) {
      this.markIndexDirty();
      this.dirty = true;
      this.schedulePersist();
      this.emitChange();
    }
    return removed;
  }

  search(query: string, opts?: MemoryStoreSearchOptions): MemorySearchResult[] {
    if (opts?.incognito === true) {
      return [];
    }
    if (!this.config.enabled) {
      return [];
    }

    const index = this.ensureIndex();
    const results = retrieveRelevant(index, query, {
      ...opts,
      maxResults: opts?.maxResults ?? this.config.maxRetrieved,
      minScore: opts?.minScore ?? this.config.minScore,
      now: opts?.now ?? this.nowFn(),
    });

    if (results.length > 0 && opts?.recordAccess !== false) {
      const now = opts?.now ?? this.nowFn();
      for (const hit of results) {
        const current = this.entries.get(hit.entry.id);
        if (!current) continue;
        const updated: MemoryEntry = {
          ...current,
          lastAccessedAt: now,
          accessCount: current.accessCount + 1,
        };
        this.entries.set(current.id, updated);
        this.recordPendingUpsert(updated);
        updateIndexedEntry(index, updated);
      }
      this.dirty = true;
      this.schedulePersist();
    }

    return results;
  }

  tidy(opts?: MemoryTidyOptions): MemoryTidyResult {
    const now = opts?.now ?? this.nowFn();
    const plan = findDuplicatesAndPruneCandidates(Array.from(this.entries.values()), {
      ...opts,
      now,
    });

    let mergedEntriesRemoved = 0;
    for (const merge of plan.merges) {
      const keep = this.entries.get(merge.keepId);
      if (!keep) continue;
      const updatedKeep: MemoryEntry = {
        ...keep,
        importance: merge.mergedImportance,
        durability: merge.mergedDurability,
        tags: merge.mergedTags,
        accessCount: merge.mergedAccessCount,
        ...(merge.mergedLastAccessedAt !== undefined ? { lastAccessedAt: merge.mergedLastAccessedAt } : {}),
        updatedAt: now,
      };
      this.entries.set(keep.id, updatedKeep);
      this.recordPendingUpsert(updatedKeep);
      for (const dropId of merge.dropIds) {
        if (this.entries.delete(dropId)) {
          this.recordPendingDelete(dropId);
          mergedEntriesRemoved++;
        }
      }
    }

    let prunedExpired = 0;
    for (const candidate of plan.prunes) {
      if (this.entries.delete(candidate.id)) {
        this.recordPendingDelete(candidate.id);
        prunedExpired++;
      }
    }

    if (mergedEntriesRemoved > 0 || prunedExpired > 0) {
      this.markIndexDirty();
      this.dirty = true;
      this.schedulePersist();
      this.emitChange();
    }

    return {
      mergedGroups: plan.merges.length,
      mergedEntriesRemoved,
      prunedExpired,
      remaining: this.entries.size,
    };
  }

  exportMarkdown(): string {
    const globalEntries: MemoryEntry[] = [];
    const byProject = new Map<string, MemoryEntry[]>();

    for (const entry of this.entries.values()) {
      if (entry.scope === 'global') {
        globalEntries.push(entry);
      } else {
        const key = entry.projectPath ?? 'unknown';
        const list = byProject.get(key);
        if (list) list.push(entry);
        else byProject.set(key, [entry]);
      }
    }

    const sortEntries = (list: MemoryEntry[]): MemoryEntry[] =>
      list.sort((a, b) => b.importance - a.importance || b.updatedAt - a.updatedAt);

    const formatEntry = (e: MemoryEntry): string => {
      const meta: string[] = [
        `id: ${e.id}`,
        `importance: ${e.importance.toFixed(2)}`,
        `durability: ${e.durability}`,
        `source: ${e.source}`,
        `access: ${e.accessCount}`,
      ];
      if (e.tags.length > 0) meta.push(`tags: ${e.tags.join(', ')}`);
      return `- ${e.content}\n  - _${meta.join(' | ')}_`;
    };

    const sections: string[] = ['# Halo Local Memory', ''];
    sections.push('## Global Memories');
    if (globalEntries.length === 0) {
      sections.push('_None_');
    } else {
      for (const e of sortEntries(globalEntries)) {
        sections.push(formatEntry(e));
      }
    }

    const sortedProjects = Array.from(byProject.keys()).sort();
    for (const proj of sortedProjects) {
      sections.push('', `## Project: ${proj}`);
      for (const e of sortEntries(byProject.get(proj)!)) {
        sections.push(formatEntry(e));
      }
    }

    sections.push('');
    return sections.join('\n');
  }

  getStats(): MemoryStats {
    let globalCount = 0;
    let projectCount = 0;
    let permanentCount = 0;
    let temporaryCount = 0;
    const projectCounts: Record<string, number> = {};

    for (const entry of this.entries.values()) {
      if (entry.scope === 'global') {
        globalCount++;
      } else {
        projectCount++;
        const key = entry.projectPath ?? 'unknown';
        projectCounts[key] = (projectCounts[key] ?? 0) + 1;
      }
      if (entry.durability === 'permanent') {
        permanentCount++;
      } else {
        temporaryCount++;
      }
    }

    return {
      total: this.entries.size,
      globalCount,
      projectCount,
      permanentCount,
      temporaryCount,
      projectCounts,
      filePath: this.filePath,
      maxMemories: this.maxMemories,
    };
  }

  /** 立即将所有待写变更原子序列化落盘，等待冷启动加载与并发写入队列排空。 */
  async flush(): Promise<void> {
    if (this.loadingPromise && !this.loaded) {
      await this.loadingPromise;
    }
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }

    if (!this.dirty) {
      await this.writeQueue;
      return;
    }

    const batchUpserts = new Map(this.flushUpserts);
    const batchDeletes = new Set(this.flushDeletes);
    const batchClearAll = this.flushClearAll;
    const batchConfigTouched = this.flushConfigTouched;
    const configSnapshot: MemoryConfig = { ...this.config };
    const entriesSnapshot = Array.from(this.entries.values());

    this.flushUpserts.clear();
    this.flushDeletes.clear();
    this.flushClearAll = false;
    this.flushConfigTouched = false;
    this.dirty = false;

    for (const id of batchUpserts.keys()) this.bumpCount(this.inFlightUpsertCounts, id, 1);
    for (const id of batchDeletes) this.bumpCount(this.inFlightDeleteCounts, id, 1);
    if (batchClearAll) this.inFlightClearAllCount += 1;
    if (batchConfigTouched) this.inFlightConfigTouchedCount += 1;

    let batchReleased = false;
    const releaseBatchTracking = (): void => {
      if (batchReleased) return;
      batchReleased = true;
      for (const id of batchUpserts.keys()) this.bumpCount(this.inFlightUpsertCounts, id, -1);
      for (const id of batchDeletes) this.bumpCount(this.inFlightDeleteCounts, id, -1);
      if (batchClearAll) this.inFlightClearAllCount = Math.max(0, this.inFlightClearAllCount - 1);
      if (batchConfigTouched) this.inFlightConfigTouchedCount = Math.max(0, this.inFlightConfigTouchedCount - 1);
    };

    const task = this.writeQueue.then(async () => {
      try {
        const doWrite = async (): Promise<void> => {
          let finalConfig = configSnapshot;
          let finalEntries = entriesSnapshot;
          let mergedMap: Map<string, MemoryEntry> | undefined;

          if (this.watchExternal) {
            const disk = await this.readDiskPayload(this.filePath);
            if (disk.exists) {
              if (!batchConfigTouched && disk.config !== undefined) {
                finalConfig = sanitizeConfig(disk.config, configSnapshot);
              }
              const merged = new Map<string, MemoryEntry>();
              if (!batchClearAll) {
                for (const item of disk.memories) {
                  const e = sanitizeEntry(item, this.maxContentChars);
                  if (e && !batchDeletes.has(e.id)) {
                    merged.set(e.id, e);
                  }
                }
              }
              for (const [id, entry] of batchUpserts) {
                if (batchDeletes.has(id)) continue;
                const existingDisk = merged.get(id);
                if (existingDisk && existingDisk.updatedAt > entry.updatedAt) {
                  const maxAccess = Math.max(existingDisk.accessCount, entry.accessCount);
                  const maxLastAccess =
                    existingDisk.lastAccessedAt !== undefined && entry.lastAccessedAt !== undefined
                      ? Math.max(existingDisk.lastAccessedAt, entry.lastAccessedAt)
                      : (existingDisk.lastAccessedAt ?? entry.lastAccessedAt);
                  merged.set(id, {
                    ...existingDisk,
                    accessCount: maxAccess,
                    ...(maxLastAccess !== undefined ? { lastAccessedAt: maxLastAccess } : {}),
                  });
                } else {
                  merged.set(id, entry);
                }
              }
              evictExcessEntries(merged, this.maxMemories);
              mergedMap = merged;
              finalEntries = Array.from(merged.values());
            }
          }

          const snapshot: PersistedMemoryFile = {
            version: MEMORY_FILE_VERSION,
            config: finalConfig,
            memories: finalEntries,
          };
          const serialized = JSON.stringify(snapshot, null, 2);
          await writeFileAtomic(this.filePath, serialized);
          this.lastWrittenRaw = serialized;
          try {
            this.lastWatchedMtimeMs = statSync(this.filePath).mtimeMs;
          } catch {
            // ignore
          }

          // 先释放当前批次在途计数，再将磁盘合并结果（含他端删除、新增、更新及容量淘汰）同步回内存
          releaseBatchTracking();
          if (mergedMap && !this.disposed) {
            let changedFromDisk = false;
            for (const id of Array.from(this.entries.keys())) {
              if (!mergedMap.has(id) && !this.hasPendingLocalUpsert(id)) {
                this.entries.delete(id);
                changedFromDisk = true;
              }
            }
            if (!this.hasPendingLocalClearAll()) {
              for (const [id, entry] of mergedMap) {
                if (this.hasPendingLocalDelete(id) || this.hasPendingLocalUpsert(id)) continue;
                const cur = this.entries.get(id);
                if (!cur || JSON.stringify(cur) !== JSON.stringify(entry)) {
                  this.entries.set(id, entry);
                  changedFromDisk = true;
                }
              }
            }
            if (!this.hasPendingLocalConfig() && JSON.stringify(finalConfig) !== JSON.stringify(this.config)) {
              this.config = finalConfig;
              changedFromDisk = true;
            }
            if (changedFromDisk) {
              const evictedExtra = this.enforceCapacity(true);
              this.markIndexDirty();
              if (evictedExtra) {
                this.dirty = true;
                this.schedulePersist();
              }
              this.emitChange();
            }
          }
        };

        if (this.watchExternal) {
          await withFileLock(this.filePath, doWrite);
        } else {
          await doWrite();
        }
      } finally {
        releaseBatchTracking();
      }
    });
    // 保持队列不断链，即使某次写入失败也能继续后续写入
    this.writeQueue = task.catch(() => undefined);
    await task;
  }

  /** 从磁盘重载外部进程写入的记忆变更并触发 `onChange` 实时刷新。 */
  async reloadFromDisk(): Promise<boolean> {
    if (this.disposed || !this.loaded) return false;
    await this.writeQueue;
    if (this.disposed || this.dirty) return false;

    const disk = await this.readDiskPayload(this.filePath);
    if (!disk.exists || !disk.raw || disk.raw === this.lastWrittenRaw) {
      return false;
    }
    this.lastWrittenRaw = disk.raw;

    const nextConfig = disk.config !== undefined ? sanitizeConfig(disk.config, this.config) : this.config;
    const nextEntries = new Map<string, MemoryEntry>();
    for (const item of disk.memories) {
      const e = sanitizeEntry(item, this.maxContentChars);
      if (e) nextEntries.set(e.id, e);
    }

    const prevSerialized = JSON.stringify({ config: this.config, memories: Array.from(this.entries.values()) });
    const nextSerialized = JSON.stringify({ config: nextConfig, memories: Array.from(nextEntries.values()) });
    if (prevSerialized === nextSerialized) return false;

    this.config = nextConfig;
    this.entries.clear();
    for (const [id, entry] of nextEntries) {
      this.entries.set(id, entry);
    }
    this.enforceCapacity(false);
    this.markIndexDirty();
    this.emitChange();
    return true;
  }

  private startWatching(): void {
    const dir = dirname(this.filePath);
    const targetName = basename(this.filePath);
    try {
      this.lastWatchedMtimeMs = statSync(this.filePath).mtimeMs;
    } catch {
      this.lastWatchedMtimeMs = 0;
    }
    try {
      mkdirSync(dir, { recursive: true });
      this.watcher = watch(dir, (_eventType, filename) => {
        if (filename && filename !== targetName) return;
        if (this.reloadTimer) clearTimeout(this.reloadTimer);
        this.reloadTimer = setTimeout(() => {
          this.reloadTimer = undefined;
          void this.reloadFromDisk();
        }, 80);
        this.reloadTimer.unref?.();
      });
      this.watcher.on('error', () => {
        // 忽略目录被删或文件系统不支持 watch 的异步错误
      });
    } catch {
      // ignore if fs.watch unsupported
    }

    if (process.platform === 'linux' && /^\/mnt\/[a-z](?:\/|$)/iu.test(this.filePath)) {
      this.pollTimer = setInterval(() => {
        void stat(this.filePath)
          .then((st) => {
            if (st.mtimeMs !== this.lastWatchedMtimeMs) {
              this.lastWatchedMtimeMs = st.mtimeMs;
              void this.reloadFromDisk();
            }
          })
          .catch(() => undefined);
      }, 1_500);
      this.pollTimer.unref?.();
    }
  }

  /** 释放防抖定时器与文件监听（调用方如需确保落盘应先 `await flush()`）。 */
  dispose(): void {
    this.disposed = true;
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    if (this.reloadTimer) {
      clearTimeout(this.reloadTimer);
      this.reloadTimer = undefined;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    this.watcher?.close();
    this.watcher = undefined;
  }

  private schedulePersist(): void {
    if (this.persistDebounceMs === 0) {
      void this.flush().catch((err) => {
        this.log?.(`MemoryStore flush failed: ${err instanceof Error ? err.message : String(err)}`);
      });
      return;
    }
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      void this.flush().catch((err) => {
        this.log?.(`MemoryStore flush failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }, this.persistDebounceMs);
    this.persistTimer.unref?.();
  }

  private markIndexDirty(): void {
    this.indexDirty = true;
    this.searchIndex = undefined;
  }

  private ensureIndex(): MemorySearchIndex {
    if (!this.indexDirty && this.searchIndex) {
      return this.searchIndex;
    }
    this.searchIndex = buildSearchIndex(Array.from(this.entries.values()));
    this.indexDirty = false;
    return this.searchIndex;
  }

  private emitChange(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // 避免单个监听器异常阻断其他监听器
      }
    }
  }

  private bumpCount(map: Map<string, number>, id: string, delta: number): void {
    const next = (map.get(id) ?? 0) + delta;
    if (next <= 0) map.delete(id);
    else map.set(id, next);
  }

  private hasPendingLocalUpsert(id: string): boolean {
    return this.flushUpserts.has(id) || (this.inFlightUpsertCounts.get(id) ?? 0) > 0;
  }

  private hasPendingLocalDelete(id: string): boolean {
    return this.flushDeletes.has(id) || (this.inFlightDeleteCounts.get(id) ?? 0) > 0;
  }

  private hasPendingLocalClearAll(): boolean {
    return this.flushClearAll || this.inFlightClearAllCount > 0;
  }

  private hasPendingLocalConfig(): boolean {
    return this.flushConfigTouched || this.inFlightConfigTouchedCount > 0;
  }

  /** 超出 `maxMemories` 时优先淘汰 `temporary`、低重要度、陈旧且低频访问的条目，并按需记入待删集合。 */
  private enforceCapacity(recordDeletes = true): boolean {
    const evicted = evictExcessEntries(this.entries, this.maxMemories);
    if (evicted.length === 0) return false;
    for (const victim of evicted) {
      if (recordDeletes) {
        this.recordPendingDelete(victim.id);
      } else if (this.shouldTrackPending()) {
        this.pendingUpserts.delete(victim.id);
      }
    }
    return true;
  }
}
