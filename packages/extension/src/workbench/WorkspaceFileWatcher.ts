/**
 * 工作区文件树实时监听器（参考 Kettu files-watch.ts，纯 Node.js，零 vscode 依赖）：
 * - macOS / Windows 优先单句柄 `fs.watch(root, { recursive: true, persistent: false })`；
 * - Linux（含 WSL2）或递归 watch 不可用时自动降级为根目录 + 已展开子目录的逐目录监听（上限 128 个，严防触碰 inotify 配额）；
 * - 过滤 `.git`、`node_modules`、常见缓存/构建目录噪声；
 * - 结合 150ms 防抖与 1000ms 最大突发节流，所有定时器均调用 `unref()`，避免阻塞进程退出。
 */
import { watch, type FSWatcher } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const DEFAULT_DEBOUNCE_MS = 150;
const DEFAULT_THROTTLE_MS = 1_000;
const MAX_WATCHED_DIRS = 128;

const IGNORED_PATH_SEGMENTS: ReadonlySet<string> = new Set([
  '.git',
  '.svn',
  '.hg',
  'node_modules',
  '.pnpm-store',
  '.yarn',
  '.gradle',
  '__pycache__',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  'dist',
  'build',
  'out',
  'coverage',
  'target',
]);

export interface WorkspaceFileWatcherOptions {
  readonly onChange: (dirs: readonly string[]) => void;
  readonly isActive: () => boolean;
  readonly debounceMs?: number;
  readonly throttleMs?: number;
  readonly log?: (line: string) => void;
}

function normalizeRelPath(raw: string): string {
  return raw.replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '');
}

function isIgnoredRelativePath(relPath: string): boolean {
  if (!relPath) return false;
  for (const seg of relPath.split('/')) {
    if (IGNORED_PATH_SEGMENTS.has(seg)) return true;
  }
  return false;
}

function normalizeWatchFileName(rawName: string | Buffer | null | undefined): string {
  if (!rawName) return '';
  return typeof rawName === 'string' ? rawName : rawName.toString('utf8');
}

export class WorkspaceFileWatcher {
  private readonly debounceMs: number;
  private readonly throttleMs: number;
  private rootPath: string | undefined;
  private recursiveMode = false;
  private readonly dirWatchers = new Map<string, FSWatcher>();
  private readonly trackedDirs = new Set<string>(['']);
  private readonly pendingDirs = new Set<string>();
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private throttleTimer: ReturnType<typeof setTimeout> | undefined;
  private lastEmitAt = 0;
  private disposed = false;

  constructor(private readonly options: WorkspaceFileWatcherOptions) {
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.throttleMs = options.throttleMs ?? DEFAULT_THROTTLE_MS;
  }

  setWorkspace(cwd: string): void {
    if (this.disposed) return;
    const normalized = cwd.trim() ? resolve(cwd.trim()) : '';
    if (!normalized) {
      this.rootPath = undefined;
      this.closeAll();
      this.clearTimers();
      this.pendingDirs.clear();
      this.trackedDirs.clear();
      this.trackedDirs.add('');
      return;
    }
    if (normalized === this.rootPath) return;
    this.rootPath = normalized;
    this.closeAll();
    this.clearTimers();
    this.pendingDirs.clear();
    this.trackedDirs.clear();
    this.trackedDirs.add('');
    this.attachRoot(normalized);
  }

  /** 在非递归（Linux/WSL2）模式下，当用户展开某个工作区子目录时顺带挂载目录监听。 */
  trackDirectory(relDir: string): void {
    if (this.disposed || !this.rootPath || this.recursiveMode) return;
    const norm = normalizeRelPath(relDir);
    if (!norm || isIgnoredRelativePath(norm) || this.trackedDirs.has(norm)) return;
    if (this.dirWatchers.size >= MAX_WATCHED_DIRS) return;
    this.trackedDirs.add(norm);
    this.attachSingleDir(norm);
  }

  /** 宿主内部写操作后主动通知（立即合并推给客户端）。 */
  notifyLocalMutation(relDir = ''): void {
    if (this.disposed || !this.rootPath) return;
    this.scheduleDir(normalizeRelPath(relDir));
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimers();
    this.closeAll();
    this.pendingDirs.clear();
    this.trackedDirs.clear();
    this.rootPath = undefined;
  }

  private attachRoot(root: string): void {
    this.recursiveMode = false;
    // macOS / Windows 优先尝试原生递归监听
    if (process.platform === 'darwin' || process.platform === 'win32') {
      try {
        const w = watch(root, { recursive: true, persistent: false }, (_event, rawName) => {
          if (this.disposed || this.rootPath !== root) return;
          const rel = normalizeRelPath(normalizeWatchFileName(rawName));
          if (isIgnoredRelativePath(rel)) return;
          const dir = rel ? normalizeRelPath(dirname(rel) === '.' ? '' : dirname(rel)) : '';
          this.scheduleDir(dir);
        });
        w.on('error', () => {
          try {
            w.close();
          } catch {
            // ignore
          }
          if (this.dirWatchers.get('__recursive__') === w) {
            this.dirWatchers.delete('__recursive__');
            this.recursiveMode = false;
            this.attachSingleDir('');
          }
        });
        this.dirWatchers.set('__recursive__', w);
        this.recursiveMode = true;
        return;
      } catch {
        // 降级为逐目录监听
      }
    }
    this.attachSingleDir('');
  }

  private attachSingleDir(relDir: string): void {
    if (!this.rootPath || this.dirWatchers.has(relDir) || this.dirWatchers.size >= MAX_WATCHED_DIRS) return;
    const fullDir = relDir ? join(this.rootPath, relDir) : this.rootPath;
    const rootSnapshot = this.rootPath;
    try {
      const w = watch(fullDir, { persistent: false }, (_event, rawName) => {
        if (this.disposed || this.rootPath !== rootSnapshot) return;
        const name = normalizeWatchFileName(rawName);
        if (name && isIgnoredRelativePath(normalizeRelPath(name))) return;
        this.scheduleDir(relDir);
      });
      w.on('error', () => {
        try {
          w.close();
        } catch {
          // ignore
        }
        if (this.dirWatchers.get(relDir) === w) {
          this.dirWatchers.delete(relDir);
        }
      });
      this.dirWatchers.set(relDir, w);
    } catch {
      // 目录不存在或无权限时静默跳过
    }
  }

  private scheduleDir(relDir: string): void {
    if (this.disposed || !this.options.isActive()) return;
    this.pendingDirs.add(relDir);
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      this.tryFlush();
    }, this.debounceMs);
    this.debounceTimer.unref?.();
  }

  private tryFlush(): void {
    if (this.disposed || this.pendingDirs.size === 0) return;
    const now = Date.now();
    const wait = this.throttleMs - (now - this.lastEmitAt);
    if (wait > 0 && this.lastEmitAt > 0) {
      if (!this.throttleTimer) {
        this.throttleTimer = setTimeout(() => {
          this.throttleTimer = undefined;
          this.tryFlush();
        }, wait);
        this.throttleTimer.unref?.();
      }
      return;
    }
    this.lastEmitAt = now;
    const dirs = [...this.pendingDirs];
    this.pendingDirs.clear();
    this.options.onChange(dirs);
  }

  private clearTimers(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    if (this.throttleTimer) {
      clearTimeout(this.throttleTimer);
      this.throttleTimer = undefined;
    }
  }

  private closeAll(): void {
    for (const w of this.dirWatchers.values()) {
      try {
        w.close();
      } catch {
        // ignore
      }
    }
    this.dirWatchers.clear();
  }
}
