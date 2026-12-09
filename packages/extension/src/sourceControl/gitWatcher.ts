/**
 * 工作区 Git 实时监听器（纯 Node.js，零 vscode 依赖）：
 * - 通过监听 `.git` 目录（而非 `HEAD` 单文件，避免 Git 原子重命名 `HEAD.lock -> HEAD` 后 inode 失效）
 *   以及 `<common-git-dir>/refs/heads`，在外部切换分支、提交、增删分支或合并/变基时毫秒级触发回调；
 * - 完整支持普通仓库、子目录、Git Submodule 与 Git Worktree（`.git` 文件指向真实 gitdir）；
 * - 内置极轻量的 `.git/HEAD` 定期兜底读取（仅当界面可见时运行，读取约 25 字节文件、不派生子进程），
 *   兼容 WSL2 `/mnt/<盘符>`（9P 不透传 Windows 侧 inotify）与文件系统事件丢失场景。
 */
import { watch, type FSWatcher } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { runGit } from './gitStatus.ts';

export interface ResolvedGitDirs {
  readonly root: string;
  readonly gitDir: string;
  readonly gitCommonDir: string;
}

export type GitChangeReason = 'head' | 'refs' | 'op' | 'repo-appeared' | 'repo-removed';

export interface GitChangeEvent {
  readonly reason: GitChangeReason;
  readonly branch?: string;
  readonly root?: string;
}

export interface GitWorkspaceWatcherOptions {
  /** 监听到 Git 状态或分支变化时回调。 */
  readonly onChange: (event: GitChangeEvent) => void;
  /** 是否存在可见客户端；为 false 时跳过后台兜底轮询以节省资源。 */
  readonly isActive: () => boolean;
  /** fs.watch 防抖毫秒数（默认 150ms）。 */
  readonly debounceMs?: number;
  /** 兜底读取 `.git/HEAD` 间隔毫秒数（默认 2500ms；传 0 禁用定时轮询）。 */
  readonly pollIntervalMs?: number;
  readonly log?: (line: string) => void;
}

const DEFAULT_DEBOUNCE_MS = 150;
const DEFAULT_POLL_INTERVAL_MS = 2_500;
const RESOLVE_TIMEOUT_MS = 5_000;

const GIT_OP_FILES = new Set([
  'MERGE_HEAD',
  'REBASE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'rebase-merge',
  'rebase-apply',
]);

/** 解析 `.git/HEAD` 文本内容为分支名（分离头指针返回 `'HEAD'`）。 */
export function parseGitHeadContent(content: string): string | undefined {
  const trimmed = content.trim();
  if (!trimmed) return undefined;
  const refMatch = /^ref:\s*(.+)$/u.exec(trimmed);
  if (refMatch) {
    const refPath = refMatch[1]!.trim();
    if (!refPath) return undefined;
    if (refPath.startsWith('refs/heads/')) {
      return refPath.slice('refs/heads/'.length) || undefined;
    }
    if (refPath.startsWith('refs/')) {
      return refPath.slice('refs/'.length) || undefined;
    }
    return refPath;
  }
  if (/^[0-9a-f]{7,64}$/iu.test(trimmed)) {
    return 'HEAD';
  }
  return undefined;
}

/** 解析工作区对应的仓库根目录、实际 `gitDir` 与公共 `gitCommonDir`（兼容 worktree 与子模块）。 */
export async function resolveGitDirs(cwd: string): Promise<ResolvedGitDirs | undefined> {
  const trimmed = cwd.trim();
  if (!trimmed) return undefined;
  try {
    const out = await runGit(['rev-parse', '--show-toplevel', '--git-dir', '--git-common-dir'], trimmed, RESOLVE_TIMEOUT_MS);
    const lines = out
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean);
    if (lines.length < 2) return undefined;
    const root = resolve(trimmed, lines[0]!);
    const gitDir = resolve(trimmed, lines[1]!);
    const gitCommonDir = lines[2] ? resolve(trimmed, lines[2]!) : gitDir;
    return { root, gitDir, gitCommonDir };
  } catch {
    return undefined;
  }
}

/** 直接读取 `<gitDir>/HEAD`（零子进程开销），返回原始内容与解析出的分支名。 */
export async function readGitHeadSnapshot(
  gitDir: string,
): Promise<{ readonly raw: string; readonly branch?: string } | undefined> {
  try {
    const raw = (await readFile(join(gitDir, 'HEAD'), 'utf8')).trim();
    if (!raw) return undefined;
    const branch = parseGitHeadContent(raw);
    return { raw, ...(branch ? { branch } : {}) };
  } catch {
    return undefined;
  }
}

function normalizeWatchName(filename: string | Buffer | null | undefined): string {
  if (!filename) return '';
  return typeof filename === 'string' ? filename : filename.toString('utf8');
}

function classifyGitDirEvent(filename: string): GitChangeReason | undefined {
  if (!filename) return 'head';
  const base = basename(filename);
  if (!base || base.endsWith('.lock')) return undefined;
  if (base === 'HEAD') return 'head';
  if (base === 'packed-refs') return 'refs';
  if (GIT_OP_FILES.has(base)) return 'op';
  return undefined;
}

function reasonPriority(reason: GitChangeReason): number {
  switch (reason) {
    case 'head':
    case 'repo-appeared':
    case 'repo-removed':
      return 3;
    case 'op':
      return 2;
    case 'refs':
      return 1;
  }
}

export class GitWorkspaceWatcher {
  private readonly debounceMs: number;
  private readonly pollIntervalMs: number;
  private currentCwd: string | undefined;
  private dirs: ResolvedGitDirs | undefined;
  private lastHeadRaw: string | undefined;
  private watchers: FSWatcher[] = [];
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private pendingReason: GitChangeReason | undefined;
  private attachSeq = 0;
  private attaching = false;
  private attachPromise: Promise<void> = Promise.resolve();
  private checking = false;
  private disposed = false;

  constructor(private readonly options: GitWorkspaceWatcherOptions) {
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    if (this.pollIntervalMs > 0) {
      this.pollTimer = setInterval(() => {
        if (!this.disposed && this.options.isActive()) {
          void this.checkNow();
        }
      }, this.pollIntervalMs);
      this.pollTimer.unref?.();
    }
  }

  /** 更新当前监听的工作区路径；路径不变时不重复重建监听。 */
  setWorkspace(cwd: string): void {
    if (this.disposed) return;
    const normalized = cwd.trim();
    if (!normalized) {
      this.currentCwd = undefined;
      this.dirs = undefined;
      this.lastHeadRaw = undefined;
      this.attachSeq += 1;
      this.closeWatchers();
      this.clearDebounce();
      return;
    }
    if (normalized === this.currentCwd) {
      return;
    }
    this.currentCwd = normalized;
    this.dirs = undefined;
    this.lastHeadRaw = undefined;
    this.closeWatchers();
    this.clearDebounce();
    const seq = ++this.attachSeq;
    this.attachPromise = this.attach(normalized, seq);
  }

  /** 等待当前工作区的异步 Git 目录解析与监听器挂载完成（便于测试确定性等待）。 */
  waitUntilReady(): Promise<void> {
    return this.attachPromise;
  }

  /** 将内存中的已知 HEAD 同步到磁盘最新值（用于内部写操作后避免兜底轮询误报）。 */
  async syncKnownHead(): Promise<void> {
    if (this.disposed || !this.dirs) return;
    const snap = await readGitHeadSnapshot(this.dirs.gitDir);
    if (snap && !this.disposed) {
      this.lastHeadRaw = snap.raw;
    }
  }

  /** 立即检查当前仓库 `.git/HEAD` 是否变化；仅在发生变化时触发回调。 */
  async checkNow(options?: { readonly recheckRepo?: boolean }): Promise<boolean> {
    if (this.disposed || !this.currentCwd || this.attaching || this.checking) return false;
    this.checking = true;
    const seq = this.attachSeq;
    const cwd = this.currentCwd;
    try {
      if (this.dirs) {
        const snap = await readGitHeadSnapshot(this.dirs.gitDir);
        if (this.disposed || seq !== this.attachSeq) return false;
        if (!snap) {
          const nextDirs = await resolveGitDirs(cwd);
          if (this.disposed || seq !== this.attachSeq) return false;
          if (!nextDirs) {
            this.closeWatchers();
            this.dirs = undefined;
            this.lastHeadRaw = undefined;
            this.options.onChange({ reason: 'repo-removed' });
            return true;
          }
          if (nextDirs.gitDir !== this.dirs.gitDir || nextDirs.gitCommonDir !== this.dirs.gitCommonDir) {
            this.dirs = nextDirs;
            this.openWatchers(nextDirs, seq);
          }
          const nextSnap = await readGitHeadSnapshot(nextDirs.gitDir);
          if (this.disposed || seq !== this.attachSeq) return false;
          if (nextSnap && nextSnap.raw !== this.lastHeadRaw) {
            this.lastHeadRaw = nextSnap.raw;
            this.options.onChange({
              reason: 'head',
              ...(nextSnap.branch ? { branch: nextSnap.branch } : {}),
              root: nextDirs.root,
            });
            return true;
          }
          return false;
        }
        if (snap.raw !== this.lastHeadRaw) {
          this.lastHeadRaw = snap.raw;
          this.options.onChange({
            reason: 'head',
            ...(snap.branch ? { branch: snap.branch } : {}),
            root: this.dirs.root,
          });
          return true;
        }
        return false;
      }

      // 当前非 Git 目录：仅当检测到 `.git` 出现或显式 recheckRepo 时重新探测
      let shouldProbe = options?.recheckRepo === true;
      if (!shouldProbe) {
        try {
          await stat(join(cwd, '.git'));
          shouldProbe = true;
        } catch {
          shouldProbe = false;
        }
      }
      if (!shouldProbe) return false;
      const resolved = await resolveGitDirs(cwd);
      if (this.disposed || seq !== this.attachSeq || !resolved) return false;
      this.dirs = resolved;
      const snap = await readGitHeadSnapshot(resolved.gitDir);
      if (this.disposed || seq !== this.attachSeq) return false;
      this.lastHeadRaw = snap?.raw;
      this.openWatchers(resolved, seq);
      this.options.onChange({
        reason: 'repo-appeared',
        ...(snap?.branch ? { branch: snap.branch } : {}),
        root: resolved.root,
      });
      return true;
    } finally {
      this.checking = false;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.attachSeq += 1;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    this.clearDebounce();
    this.closeWatchers();
    this.dirs = undefined;
    this.lastHeadRaw = undefined;
  }

  private async attach(cwd: string, seq: number): Promise<void> {
    this.attaching = true;
    try {
      const resolved = await resolveGitDirs(cwd);
      if (this.disposed || seq !== this.attachSeq) return;
      this.dirs = resolved;
      if (!resolved) return;
      const snap = await readGitHeadSnapshot(resolved.gitDir);
      if (this.disposed || seq !== this.attachSeq) return;
      this.lastHeadRaw = snap?.raw;
      this.openWatchers(resolved, seq);
    } finally {
      if (seq === this.attachSeq) {
        this.attaching = false;
      }
    }
  }

  private openWatchers(dirs: ResolvedGitDirs, seq: number): void {
    this.closeWatchers();
    const attachSafe = (
      targetDir: string,
      opts: { readonly recursive?: boolean },
      onFile: (filename: string) => void,
    ): boolean => {
      try {
        const w = watch(targetDir, { persistent: false, ...(opts.recursive ? { recursive: true } : {}) }, (_ev, rawName) => {
          if (this.disposed || seq !== this.attachSeq) return;
          onFile(normalizeWatchName(rawName));
        });
        w.on('error', () => {
          try {
            w.close();
          } catch {
            // ignore
          }
          this.watchers = this.watchers.filter((item) => item !== w);
        });
        this.watchers.push(w);
        return true;
      } catch {
        return false;
      }
    };

    // 1. 监听 gitDir 目录（捕获 HEAD 原子重命名、packed-refs 与 merge/rebase 标记）
    attachSafe(dirs.gitDir, {}, (filename) => {
      const reason = classifyGitDirEvent(filename);
      if (reason) this.scheduleEvent(reason, seq);
    });

    // 2. 监听 <gitCommonDir>/refs/heads（捕获增删分支与外部提交；优先递归以覆盖 `feat/xxx` 等多级分支名）
    const refsHeadsDir = join(dirs.gitCommonDir, 'refs', 'heads');
    const onRefsFile = (filename: string): void => {
      if (filename && basename(filename).endsWith('.lock')) return;
      this.scheduleEvent('refs', seq);
    };
    if (!attachSafe(refsHeadsDir, { recursive: true }, onRefsFile)) {
      attachSafe(refsHeadsDir, {}, onRefsFile);
    }

    // 3. 若 worktree 的 gitCommonDir 与 gitDir 不同，额外监听 gitCommonDir 中的 packed-refs
    if (dirs.gitCommonDir !== dirs.gitDir) {
      attachSafe(dirs.gitCommonDir, {}, (filename) => {
        const base = filename ? basename(filename) : '';
        if (!base || base === 'packed-refs') {
          this.scheduleEvent('refs', seq);
        }
      });
    }
  }

  private scheduleEvent(reason: GitChangeReason, seq: number): void {
    if (this.disposed || seq !== this.attachSeq) return;
    if (!this.pendingReason || reasonPriority(reason) > reasonPriority(this.pendingReason)) {
      this.pendingReason = reason;
    }
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      const pending = this.pendingReason;
      this.pendingReason = undefined;
      if (!pending || this.disposed || seq !== this.attachSeq) return;
      void this.flushEvent(pending, seq);
    }, this.debounceMs);
    this.debounceTimer.unref?.();
  }

  private async flushEvent(reason: GitChangeReason, seq: number): Promise<void> {
    const dirs = this.dirs;
    const cwd = this.currentCwd;
    if (!dirs || !cwd || this.disposed || seq !== this.attachSeq) return;
    const snap = await readGitHeadSnapshot(dirs.gitDir);
    if (this.disposed || seq !== this.attachSeq) return;
    if (!snap) {
      const nextDirs = await resolveGitDirs(cwd);
      if (this.disposed || seq !== this.attachSeq) return;
      if (!nextDirs) {
        this.closeWatchers();
        this.dirs = undefined;
        this.lastHeadRaw = undefined;
        this.options.onChange({ reason: 'repo-removed' });
        return;
      }
      if (nextDirs.gitDir !== dirs.gitDir || nextDirs.gitCommonDir !== dirs.gitCommonDir) {
        this.dirs = nextDirs;
        this.openWatchers(nextDirs, seq);
      }
      const nextSnap = await readGitHeadSnapshot(nextDirs.gitDir);
      if (this.disposed || seq !== this.attachSeq) return;
      if (nextSnap) this.lastHeadRaw = nextSnap.raw;
      this.options.onChange({
        reason: 'head',
        ...(nextSnap?.branch ? { branch: nextSnap.branch } : {}),
        root: nextDirs.root,
      });
      return;
    }
    let effectiveReason = reason;
    if (snap.raw !== this.lastHeadRaw) {
      this.lastHeadRaw = snap.raw;
      effectiveReason = 'head';
    }
    this.options.onChange({
      reason: effectiveReason,
      ...(snap.branch ? { branch: snap.branch } : {}),
      root: dirs.root,
    });
  }

  private clearDebounce(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    this.pendingReason = undefined;
  }

  private closeWatchers(): void {
    for (const w of this.watchers.splice(0)) {
      try {
        w.close();
      } catch {
        // ignore
      }
    }
  }
}
