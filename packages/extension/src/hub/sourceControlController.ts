/**
 * 源码控制状态控制器（SourceControlController）：管理 GitWorkspaceWatcher 生命周期、
 * 工作区源码控制快照缓存、刷新并发序保护、后台节流刷新与 PR 状态异步补齐。
 */
import type {
  SourceControlActionResult,
  SourceControlDiffMode,
  SourceControlState,
  WebviewToHost,
} from '@harness-deck/shared';
import { normalizeProjectPath } from '../projects/ProjectService.ts';
import { readCurrentPrStatus, readGitStatus } from '../sourceControl/gitStatus.ts';
import { GitWorkspaceWatcher, type GitChangeEvent } from '../sourceControl/gitWatcher.ts';
import { handleSourceControlAction } from './sourceControlActions.ts';
import type { WorkbenchHubHost } from './WorkbenchHub.ts';

export interface SourceControlControllerDeps {
  readonly host: WorkbenchHubHost;
  readonly signal: AbortSignal;
  readonly now: () => number;
  readonly schedulePush: () => void;
  readonly pushNow: () => void;
  readonly dispatchGitHook?: (params: {
    readonly hookEvent: 'post-commit' | 'post-checkout' | 'pre-push' | 'post-merge';
    readonly repoPath: string;
    readonly branch?: string;
    readonly summary?: string;
  }) => Promise<unknown> | void;
}

export class SourceControlController {
  private sourceControl: SourceControlState | undefined;
  private diffMode: SourceControlDiffMode = 'working';
  private baseRef: string | undefined;
  private sourceControlSeq = 0;
  private sourceControlRefreshInFlight = 0;
  private pendingSourceControlAction:
    | { readonly workspacePath: string; readonly action: SourceControlActionResult }
    | undefined;
  private gitWatcher: GitWorkspaceWatcher | undefined;
  private bgRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  private pendingBgRefreshPr = false;
  private deferredBgRefreshPr: boolean | undefined;

  constructor(private readonly deps: SourceControlControllerDeps) {
    const { host } = deps;
    const gitWatchEnabled = host.enableGitWatch ?? host.enableTimer !== false;
    if (gitWatchEnabled) {
      this.gitWatcher = new GitWorkspaceWatcher({
        onChange: (event) => this.handleGitWatchEvent(event),
        isActive: () => this.deps.host.isWebviewVisible(),
        ...(host.gitWatchDebounceMs !== undefined ? { debounceMs: host.gitWatchDebounceMs } : {}),
        ...(host.gitWatchPollIntervalMs !== undefined ? { pollIntervalMs: host.gitWatchPollIntervalMs } : {}),
        log: host.log,
      });
      this.syncGitWatcher();
    }
  }

  get state(): SourceControlState | undefined {
    return this.sourceControl;
  }

  dispose(): void {
    this.gitWatcher?.dispose();
    this.gitWatcher = undefined;
    if (this.bgRefreshTimer) {
      clearTimeout(this.bgRefreshTimer);
      this.bgRefreshTimer = undefined;
    }
  }

  /** 将 Git 监听器对齐到当前活动工作区路径（切换项目、标签或 worktree 时调用）。 */
  syncGitWatcher(): void {
    if (this.deps.signal.aborted) return;
    this.gitWatcher?.setWorkspace(this.deps.host.workspacePath());
  }

  /** 立即检查当前工作区 Git 分支是否变化（窗口聚焦、面板重新可见、外部 Git 事件或回合完成时调用）。 */
  checkGitStateNow(options?: { readonly forceRefresh?: boolean }): void {
    if (this.deps.signal.aborted) return;
    this.syncGitWatcher();
    if (this.gitWatcher) {
      void this.gitWatcher.checkNow({ recheckRepo: true }).then((changed) => {
        if (!changed && options?.forceRefresh) {
          this.scheduleBackgroundSourceControlRefresh(false);
        }
      });
      return;
    }
    if (options?.forceRefresh || this.sourceControl) {
      this.scheduleBackgroundSourceControlRefresh(false);
    }
  }

  /** 重新读取工作区的 Git 状态（只读），供「改动」模块打开、手动刷新、写操作或外部切分支后同步。 */
  async refreshSourceControl(
    lastAction?: SourceControlActionResult,
    options?: { readonly checkGh?: boolean; readonly refreshPrIfAuthed?: boolean },
  ): Promise<void> {
    if (this.bgRefreshTimer) {
      clearTimeout(this.bgRefreshTimer);
      this.bgRefreshTimer = undefined;
      this.pendingBgRefreshPr = false;
    }
    this.deferredBgRefreshPr = undefined;
    const seq = ++this.sourceControlSeq;
    const targetPath = this.deps.host.workspacePath();
    const normTargetPath = normalizeProjectPath(targetPath) || targetPath;
    if (lastAction) {
      this.pendingSourceControlAction = { workspacePath: normTargetPath, action: lastAction };
      void this.gitWatcher?.syncKnownHead();
    } else if (this.pendingSourceControlAction && this.pendingSourceControlAction.workspacePath !== normTargetPath) {
      this.pendingSourceControlAction = undefined;
    }
    this.syncGitWatcher();
    this.sourceControlRefreshInFlight += 1;
    try {
      const prev = this.sourceControl;
      const prevRootNorm = prev?.root ? normalizeProjectPath(prev.root) : undefined;
      const next = await readGitStatus(targetPath, {
        ...(lastAction ? { lastAction } : {}),
        ...(options?.checkGh !== undefined ? { checkGh: options.checkGh } : {}),
        diffMode: this.diffMode,
        ...(this.baseRef ? { baseRef: this.baseRef } : {}),
      });
      if (seq !== this.sourceControlSeq || this.deps.signal.aborted) return;

      const nextRootNorm = next.root ? normalizeProjectPath(next.root) : undefined;
      const sameRepo = Boolean(prev?.available && next.available && prevRootNorm && prevRootNorm === nextRootNorm);
      if (prevRootNorm && nextRootNorm && prevRootNorm !== nextRootNorm) {
        this.baseRef = undefined;
      }
      const sameBranch = sameRepo && prev?.branch === next.branch;
      const skipGh = options?.checkGh === false;

      const pendingAction =
        this.pendingSourceControlAction?.workspacePath === normTargetPath
          ? this.pendingSourceControlAction.action
          : undefined;
      const resolvedLastAction = lastAction ?? pendingAction ?? (sameRepo ? prev?.lastAction : undefined);
      if (this.pendingSourceControlAction?.workspacePath === normTargetPath) {
        this.pendingSourceControlAction = undefined;
      }
      const resolvedGh = next.gh ?? (skipGh && sameRepo ? prev?.gh : undefined);
      const resolvedPr = next.pr ?? (skipGh && sameBranch && !options?.refreshPrIfAuthed ? prev?.pr : undefined);

      this.sourceControl = {
        ...next,
        ...(resolvedLastAction ? { lastAction: resolvedLastAction } : {}),
        ...(resolvedGh ? { gh: resolvedGh } : {}),
        ...(resolvedPr ? { pr: resolvedPr } : {}),
      };
      if (lastAction) {
        void this.gitWatcher?.syncKnownHead();
      }
      this.deps.host.onSourceControlChanged?.(this.sourceControl);
      this.deps.schedulePush();

      if (
        skipGh &&
        resolvedGh?.authenticated &&
        next.available &&
        next.root &&
        (!sameBranch || options?.refreshPrIfAuthed)
      ) {
        const prRoot = next.root;
        const prBranch = next.branch;
        void readCurrentPrStatus(prRoot).then((pr) => {
          if (seq !== this.sourceControlSeq || this.deps.signal.aborted || !this.sourceControl?.available) return;
          if (this.sourceControl.root !== prRoot || this.sourceControl.branch !== prBranch) return;
          if (pr) {
            this.sourceControl = { ...this.sourceControl, pr };
            this.deps.schedulePush();
          }
        });
      }
    } finally {
      this.sourceControlRefreshInFlight -= 1;
      if (
        this.sourceControlRefreshInFlight === 0 &&
        this.deferredBgRefreshPr !== undefined &&
        !this.deps.signal.aborted
      ) {
        const refreshPr = this.deferredBgRefreshPr;
        this.deferredBgRefreshPr = undefined;
        this.scheduleBackgroundSourceControlRefresh(refreshPr);
      }
    }
  }

  async handleMessage(message: WebviewToHost): Promise<boolean> {
    return handleSourceControlAction(message, {
      host: this.deps.host,
      getState: () => this.sourceControl,
      getDiffMode: () => this.diffMode,
      getBaseRef: () => this.baseRef,
      setDiffMode: (mode, baseRef) => {
        this.diffMode = mode;
        if (baseRef !== undefined) {
          const trimmed = baseRef.trim();
          this.baseRef = trimmed || undefined;
        }
      },
      setBaseRef: (baseRef) => {
        const trimmed = baseRef.trim();
        this.baseRef = trimmed || undefined;
      },
      refreshSourceControl: (lastAction, options) => this.refreshSourceControl(lastAction, options),
      ...(this.deps.dispatchGitHook ? { dispatchGitHook: this.deps.dispatchGitHook } : {}),
      pushNow: () => this.deps.pushNow(),
      now: () => this.deps.now(),
    });
  }

  private scheduleBackgroundSourceControlRefresh(refreshPrIfAuthed: boolean): void {
    if (this.deps.signal.aborted) return;
    if (refreshPrIfAuthed) this.pendingBgRefreshPr = true;
    if (this.bgRefreshTimer) clearTimeout(this.bgRefreshTimer);
    this.bgRefreshTimer = setTimeout(() => {
      this.bgRefreshTimer = undefined;
      const refreshPr = this.pendingBgRefreshPr;
      this.pendingBgRefreshPr = false;
      if (this.deps.signal.aborted) return;
      // 已有进行中的刷新时不抢占 seq（避免打断并丢弃刚发起的显式写操作 lastAction 或 gh 检测），结束后再补刷
      if (this.sourceControlRefreshInFlight > 0) {
        this.deferredBgRefreshPr = Boolean(this.deferredBgRefreshPr || refreshPr);
        return;
      }
      void this.refreshSourceControl(undefined, {
        checkGh: false,
        ...(refreshPr ? { refreshPrIfAuthed: true } : {}),
      });
    }, 80);
    this.bgRefreshTimer.unref?.();
  }

  private handleGitWatchEvent(event: GitChangeEvent): void {
    if (this.deps.signal.aborted) return;
    const prev = this.sourceControl;
    const sameRepo = Boolean(
      prev?.available &&
        (!event.root || !prev.root || normalizeProjectPath(event.root) === normalizeProjectPath(prev.root)),
    );
    const branchChanged = Boolean(
      event.reason === 'head' && event.branch && sameRepo && prev?.branch !== event.branch,
    );
    if (branchChanged && prev && event.branch) {
      const { pr: _dropPr, upstream: _dropUpstream, ahead: _dropAhead, behind: _dropBehind, ...rest } = prev;
      this.sourceControl = {
        ...rest,
        branch: event.branch,
        updatedAt: this.deps.now(),
      };
      this.deps.host.onSourceControlChanged?.(this.sourceControl);
      this.deps.pushNow();
    }
    this.scheduleBackgroundSourceControlRefresh(branchChanged);
  }
}
