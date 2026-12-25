/**
 * 终端滚动缓冲持久化存储（F4）：
 * - 将每个终端会话最近 512KB 的 UTF-8 安全尾部快照写入 `<storageRoot>/terminal-scrollback/<safeId>.log`；
 * - 同步维护 `index.json` 元数据索引（`id`、`title`、`cwd`、`updatedAt`、`sizeBytes`）；
 * - 输出高频到达时按防抖窗口（默认 2000ms）异步合并落盘，退出/销毁前支持 `flush(id)` / `flushAll()`；
 * - 自动清理超过 7 天的过期记录，最多保留 20 个最近更新的会话文件；
 * - 严格净化会话 ID 并校验解析后路径位于存储目录内，防止路径穿越。
 */
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, stat, truncate, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { DEFAULT_REPLAY_MAX_BYTES, trimUtf8Tail } from './terminalOutputScanner.ts';

export const SCROLLBACK_DIR_NAME = 'terminal-scrollback';
const INDEX_FILE_NAME = 'index.json';
export const DEFAULT_SCROLLBACK_DEBOUNCE_MS = 2_000;
export const DEFAULT_SCROLLBACK_MAX_FILES = 20;
export const DEFAULT_SCROLLBACK_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;

export interface ScrollbackIndexEntry {
  readonly id: string;
  readonly title: string;
  readonly cwd: string;
  readonly updatedAt: number;
  readonly sizeBytes: number;
}

export interface ScrollbackMeta {
  readonly title: string;
  readonly cwd: string;
}

export interface TerminalScrollbackStoreOptions {
  /** 宿主存储根目录；实际目录为 `<storageRoot>/terminal-scrollback`。省略时回退至 `~/.halo`。 */
  readonly storageRoot?: string;
  /** 异步落盘防抖间隔（毫秒），默认 2000ms。 */
  readonly debounceMs?: number;
  /** 单会话最大持久化字节数，默认 512KB。 */
  readonly maxBytes?: number;
  /** 最大保留文件数，默认 20。 */
  readonly maxFiles?: number;
  /** 最大保留时长（毫秒），默认 7 天。 */
  readonly maxAgeMs?: number;
  /** 可选时钟函数（测试用）。 */
  readonly now?: () => number;
  /** 可选日志回调。 */
  readonly log?: (line: string) => void;
}

interface PendingWrite {
  readonly id: string;
  title: string;
  cwd: string;
  getSnapshot: () => string;
  timer?: ReturnType<typeof setTimeout>;
}

/** 将会话 ID 净化为安全的文件名片段，防止路径穿越并避免不同非法 ID 碰撞。 */
export function sanitizeScrollbackId(id: string): string {
  const cleaned = id
    .replace(/[/\\]+/gu, '_')
    .replace(/\.\.+/gu, '_')
    .replace(/[^a-zA-Z0-9._-]/gu, '_')
    .replace(/^[._-]+|[._-]+$/gu, '')
    .slice(0, 120);
  if (!cleaned) {
    return `session-${createHash('sha256').update(id).digest('hex').slice(0, 12)}`;
  }
  if (cleaned !== id) {
    const hash = createHash('sha256').update(id).digest('hex').slice(0, 8);
    return `${cleaned.slice(0, 100)}-${hash}`;
  }
  return cleaned;
}

async function writeFileAtomic(filePath: string, data: Buffer | string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  await writeFile(tmpPath, data);
  await rename(tmpPath, filePath);
}

function isValidIndexEntry(value: unknown): value is ScrollbackIndexEntry {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === 'string' &&
    v.id.length > 0 &&
    typeof v.title === 'string' &&
    typeof v.cwd === 'string' &&
    typeof v.updatedAt === 'number' &&
    Number.isFinite(v.updatedAt) &&
    typeof v.sizeBytes === 'number' &&
    Number.isFinite(v.sizeBytes) &&
    v.sizeBytes >= 0
  );
}

export class TerminalScrollbackStore {
  readonly baseDir: string;
  private readonly indexPath: string;
  private readonly debounceMs: number;
  private readonly maxBytes: number;
  private readonly maxFiles: number;
  private readonly maxAgeMs: number;
  private readonly now: () => number;
  private readonly log?: (line: string) => void;
  private readonly pending = new Map<string, PendingWrite>();
  private opChain: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(options: TerminalScrollbackStoreOptions = {}) {
    const root = options.storageRoot ?? join(homedir(), '.halo');
    this.baseDir = resolve(join(root, SCROLLBACK_DIR_NAME));
    this.indexPath = join(this.baseDir, INDEX_FILE_NAME);
    this.debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_SCROLLBACK_DEBOUNCE_MS);
    this.maxBytes = Math.max(1, options.maxBytes ?? DEFAULT_REPLAY_MAX_BYTES);
    this.maxFiles = Math.max(1, options.maxFiles ?? DEFAULT_SCROLLBACK_MAX_FILES);
    this.maxAgeMs = Math.max(0, options.maxAgeMs ?? DEFAULT_SCROLLBACK_MAX_AGE_MS);
    this.now = options.now ?? (() => Date.now());
    this.log = options.log;
  }

  /** 解析会话 ID 对应的磁盘文件路径，强制校验位于 `baseDir` 内。 */
  resolveLogPath(id: string): string {
    const safeId = sanitizeScrollbackId(id);
    const full = resolve(join(this.baseDir, `${safeId}.log`));
    if (!full.startsWith(`${this.baseDir}${sep}`)) {
      throw new Error(`Unsafe scrollback path for session id: ${id}`);
    }
    return full;
  }

  /** 调度一次防抖异步持久化；连续输出期间合并写入且保持周期性落盘。 */
  schedule(id: string, meta: ScrollbackMeta, getSnapshot: () => string): void {
    if (this.disposed || !id) return;
    const existing = this.pending.get(id);
    if (existing) {
      existing.title = meta.title;
      existing.cwd = meta.cwd;
      existing.getSnapshot = getSnapshot;
      return;
    }
    const entry: PendingWrite = {
      id,
      title: meta.title,
      cwd: meta.cwd,
      getSnapshot,
    };
    this.pending.set(id, entry);
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      void this.flush(id).catch((err) => {
        this.log?.(`scrollback flush failed for ${id}: ${err instanceof Error ? err.message : String(err)}`);
      });
    }, this.debounceMs);
    entry.timer.unref?.();
  }

  /** 立即写入指定快照（绕过防抖定时器）。 */
  async save(id: string, meta: ScrollbackMeta, content: string): Promise<void> {
    if (!id) return;
    this.cancelPending(id);
    await this.enqueue(() => this.writeSnapshotInternal(id, meta, content));
  }

  /** 立即冲刷指定会话的待写快照。 */
  async flush(id: string): Promise<void> {
    const entry = this.pending.get(id);
    if (!entry) {
      await this.opChain;
      return;
    }
    this.cancelPending(id);
    const snapshot = entry.getSnapshot();
    const meta: ScrollbackMeta = { title: entry.title, cwd: entry.cwd };
    await this.enqueue(() => this.writeSnapshotInternal(id, meta, snapshot));
  }

  /** 立即冲刷所有会话的待写快照。 */
  async flushAll(): Promise<void> {
    const batch = [...this.pending.values()];
    for (const entry of batch) {
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = undefined;
      }
      this.pending.delete(entry.id);
    }
    await this.enqueue(async () => {
      for (const entry of batch) {
        const snapshot = entry.getSnapshot();
        await this.writeSnapshotInternal(entry.id, { title: entry.title, cwd: entry.cwd }, snapshot);
      }
    });
  }

  /** 读取指定会话的持久化滚动缓冲；不存在时返回 `undefined`。 */
  async read(id: string): Promise<string | undefined> {
    if (!id) return undefined;
    await this.opChain;
    try {
      const logPath = this.resolveLogPath(id);
      const buf = await readFile(logPath);
      return buf.toString('utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined;
      throw err;
    }
  }

  /** 清空指定会话的磁盘滚动缓冲（保留索引项并置 `sizeBytes: 0`）。 */
  async clear(id: string): Promise<void> {
    if (!id) return;
    this.cancelPending(id);
    await this.enqueue(async () => {
      const logPath = this.resolveLogPath(id);
      try {
        await truncate(logPath, 0);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
      }
      const entries = await this.readIndexInternal();
      const idx = entries.findIndex((item) => item.id === id);
      if (idx >= 0) {
        const prev = entries[idx]!;
        entries[idx] = {
          ...prev,
          updatedAt: this.now(),
          sizeBytes: 0,
        };
        await this.writeIndexInternal(entries);
      }
    });
  }

  /** 删除指定会话的滚动缓冲文件及索引元数据。 */
  async delete(id: string): Promise<void> {
    if (!id) return;
    this.cancelPending(id);
    await this.enqueue(async () => {
      const logPath = this.resolveLogPath(id);
      await unlink(logPath).catch((err) => {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
      });
      const entries = await this.readIndexInternal();
      const next = entries.filter((item) => item.id !== id);
      if (next.length !== entries.length) {
        await this.writeIndexInternal(next);
      }
    });
  }

  /** 返回按更新时间倒序排列的持久化会话元数据列表。 */
  async listPersisted(): Promise<readonly ScrollbackIndexEntry[]> {
    await this.opChain;
    const entries = await this.readIndexInternal();
    return entries.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** 清理超过 `maxAgeMs`（默认 7 天）或超过 `maxFiles`（默认 20 个）的历史滚动缓冲文件及孤立 `.log` 文件。 */
  async prune(): Promise<{ readonly removedIds: readonly string[] }> {
    let removedIds: string[] = [];
    await this.enqueue(async () => {
      const cutoff = this.now() - this.maxAgeMs;
      const entries = await this.readIndexInternal();
      entries.sort((a, b) => b.updatedAt - a.updatedAt);

      const kept: ScrollbackIndexEntry[] = [];
      const removed: ScrollbackIndexEntry[] = [];
      for (const entry of entries) {
        if (entry.updatedAt < cutoff || kept.length >= this.maxFiles) {
          removed.push(entry);
        } else {
          kept.push(entry);
        }
      }

      for (const entry of removed) {
        const logPath = this.resolveLogPath(entry.id);
        await unlink(logPath).catch(() => {});
      }

      if (removed.length > 0 || entries.length !== kept.length) {
        await this.writeIndexInternal(kept);
      }
      removedIds = removed.map((e) => e.id);

      // 清理无索引对应的孤立过期 `.log` 文件
      const activeFiles = new Set(kept.map((e) => `${sanitizeScrollbackId(e.id)}.log`));
      let files: string[];
      try {
        files = await readdir(this.baseDir);
      } catch {
        return;
      }
      const orphanCandidates: { name: string; full: string; mtimeMs: number }[] = [];
      for (const name of files) {
        if (!name.endsWith('.log') || activeFiles.has(name)) continue;
        const full = resolve(join(this.baseDir, name));
        if (!full.startsWith(`${this.baseDir}${sep}`)) continue;
        try {
          const st = await stat(full);
          orphanCandidates.push({ name, full, mtimeMs: st.mtimeMs });
        } catch {
          // ignore
        }
      }
      orphanCandidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
      const allowedOrphans = Math.max(0, this.maxFiles - kept.length);
      for (let i = 0; i < orphanCandidates.length; i += 1) {
        const item = orphanCandidates[i]!;
        if (item.mtimeMs < cutoff || i >= allowedOrphans) {
          await unlink(item.full).catch(() => {});
        }
      }
    });
    return { removedIds };
  }

  /** 停止所有防抖定时器（调用方如需落盘应先 `await flushAll()`）。 */
  dispose(): void {
    this.disposed = true;
    for (const entry of this.pending.values()) {
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = undefined;
      }
    }
    this.pending.clear();
  }

  private cancelPending(id: string): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    this.pending.delete(id);
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.opChain.then(task, task);
    this.opChain = run.catch(() => {});
    return run;
  }

  private async writeSnapshotInternal(id: string, meta: ScrollbackMeta, content: string): Promise<void> {
    const logPath = this.resolveLogPath(id);
    const tail = trimUtf8Tail(Buffer.from(content, 'utf8'), this.maxBytes);
    await writeFileAtomic(logPath, tail);

    const entries = await this.readIndexInternal();
    const nextEntry: ScrollbackIndexEntry = {
      id,
      title: meta.title,
      cwd: meta.cwd,
      updatedAt: this.now(),
      sizeBytes: tail.length,
    };
    const filtered = entries.filter((item) => item.id !== id);
    filtered.push(nextEntry);
    filtered.sort((a, b) => b.updatedAt - a.updatedAt);
    await this.writeIndexInternal(filtered);
  }

  private async readIndexInternal(): Promise<ScrollbackIndexEntry[]> {
    try {
      const raw = await readFile(this.indexPath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(isValidIndexEntry);
    } catch {
      return [];
    }
  }

  private async writeIndexInternal(entries: readonly ScrollbackIndexEntry[]): Promise<void> {
    await writeFileAtomic(this.indexPath, `${JSON.stringify(entries, null, 2)}\n`);
  }
}
