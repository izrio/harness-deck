/** 源码控制（Git 状态、分支、贮藏、提交日志与 PR）视图模型。 */

export type SourceControlFileStatus =
  | 'modified'
  | 'added'
  | 'deleted'
  | 'renamed'
  | 'untracked'
  | 'conflicted';

/** 工作台「改动」里的一行：一个文件的 Git 状态与增删行数。 */
export interface SourceControlFileView {
  readonly path: string;
  readonly status: SourceControlFileStatus;
  /** 是否已暂存（index 有改动）。 */
  readonly staged: boolean;
  readonly additions?: number;
  readonly deletions?: number;
}

export interface SourceControlGhStatus {
  readonly installed: boolean;
  readonly authenticated: boolean;
  readonly detail?: string;
}

export interface SourceControlPrChecks {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly pending: number;
}

export interface SourceControlPrStatus {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly state: 'OPEN' | 'MERGED' | 'CLOSED';
  readonly mergeStateStatus?: string;
  readonly reviewDecision?: string;
  readonly checks?: SourceControlPrChecks;
}

export type SourceControlInProgressOp = 'merge' | 'rebase' | 'cherry-pick' | 'revert';

export type SourceControlRefKind = 'head' | 'local' | 'remote' | 'tag';

export interface SourceControlRefBadge {
  readonly name: string;
  readonly kind: SourceControlRefKind;
}

/** Git 分支或标签条目（用于 IDEA 风格分支树与快捷切换）。 */
export interface SourceControlBranchView {
  readonly name: string;
  readonly kind: 'local' | 'remote' | 'tag';
  readonly current?: boolean;
  readonly upstream?: string;
  readonly ahead?: number;
  readonly behind?: number;
  readonly lastCommitHash?: string;
  readonly lastCommitSubject?: string;
  readonly lastCommitDate?: number;
}

/** Git 贮藏（Stash）条目。 */
export interface SourceControlStashView {
  readonly index: number;
  readonly ref: string;
  readonly branch?: string;
  readonly message: string;
  readonly date?: number;
}

/** Git 日志列表中的单条提交（含父提交列表，用于渲染 DAG 提交图谱）。 */
export interface SourceControlCommitView {
  readonly hash: string;
  readonly shortHash: string;
  readonly parents: readonly string[];
  readonly author: string;
  readonly email?: string;
  readonly date: number;
  readonly subject: string;
  readonly refs: readonly SourceControlRefBadge[];
}

/** 某次提交或贮藏中的单个变更文件。 */
export interface SourceControlCommitFileView {
  readonly path: string;
  readonly oldPath?: string;
  readonly status: SourceControlFileStatus;
  readonly additions?: number;
  readonly deletions?: number;
}

/** 单次提交的完整详情（含正文与文件改动列表）。 */
export interface SourceControlCommitDetailView {
  readonly hash: string;
  readonly shortHash: string;
  readonly parents: readonly string[];
  readonly author: string;
  readonly email?: string;
  readonly date: number;
  readonly subject: string;
  readonly body: string;
  readonly files: readonly SourceControlCommitFileView[];
}

export interface SourceControlActionResult {
  readonly kind:
    | 'commit'
    | 'commitAndPush'
    | 'amend'
    | 'push'
    | 'pr'
    | 'stage'
    | 'stageAll'
    | 'unstage'
    | 'unstageAll'
    | 'discard'
    | 'discardAll'
    | 'checkout'
    | 'branch'
    | 'renameBranch'
    | 'deleteBranch'
    | 'merge'
    | 'rebase'
    | 'pull'
    | 'fetch'
    | 'stashSave'
    | 'stashApply'
    | 'stashPop'
    | 'stashDrop'
    | 'cherryPick'
    | 'revertCommit'
    | 'reset'
    | 'continueOp'
    | 'abortOp'
    | 'resolveConflict'
    | 'settle';
  readonly ok: boolean;
  readonly at: number;
  readonly message?: string;
}

/** 源码控制 Diff 模式：工作区改动或相对 `merge-base` 的分支汇总改动。 */
export type SourceControlDiffMode = 'working' | 'branch';

/** 分支合并 Diff（相对 `merge-base` 到当前工作区）汇总视图（F5）。 */
export interface SourceControlBranchDiffView {
  readonly baseRef: string;
  readonly mergeBase: string;
  readonly availableBaseRefs: readonly string[];
  readonly files: readonly SourceControlFileView[];
  readonly additions: number;
  readonly deletions: number;
}

/** 单条失败 CI 检查日志摘要（F3）。 */
export interface SourceControlCiLogItem {
  readonly name: string;
  readonly runId?: string;
  readonly url?: string;
  readonly status: string;
  readonly logTail: string;
}

/** 拉取当前分支失败 CI 日志的结果（F3）。 */
export interface SourceControlCiLogsResult {
  readonly requestId: number;
  readonly ok: boolean;
  readonly provider?: 'github' | 'gitlab';
  readonly branch?: string;
  readonly items: readonly SourceControlCiLogItem[];
  readonly formattedPrompt?: string;
  readonly error?: string;
}

/** 单条 PR/MR 评审评论（含行级 Diff 评论，F3）。 */
export interface SourceControlPrReviewComment {
  readonly id: string;
  readonly author: string;
  readonly body: string;
  readonly path?: string;
  readonly line?: number;
  readonly diffHunk?: string;
  readonly url?: string;
  readonly createdAt?: string;
  readonly kind: 'review' | 'comment' | 'inline';
}

/** 拉取当前分支 PR/MR 评审评论的结果（F3）。 */
export interface SourceControlPrReviewsResult {
  readonly requestId: number;
  readonly ok: boolean;
  readonly provider?: 'github' | 'gitlab';
  readonly prNumber?: number;
  readonly prUrl?: string;
  readonly comments: readonly SourceControlPrReviewComment[];
  readonly formattedPrompt?: string;
  readonly error?: string;
}

/** 源码控制只读状态：当前工作区的分支、远程、贮藏、进行中操作与未提交改动。 */
export interface SourceControlState {
  /** 当前工作区是否是 Git 仓库。 */
  readonly available: boolean;
  /** 仓库根目录（绝对路径）。 */
  readonly root?: string;
  readonly branch?: string;
  /** 当前分支对应的上游引用名（如 `origin/main`）。 */
  readonly upstream?: string;
  /** 领先上游的提交数（待推送）。 */
  readonly ahead?: number;
  /** 落后上游的提交数（待拉取）。 */
  readonly behind?: number;
  /** 本地分支列表（用于分支切换，保持兼容）。 */
  readonly branches?: readonly string[];
  /** 远程分支列表（如 `origin/main`）。 */
  readonly remoteBranches?: readonly string[];
  /** 标签列表。 */
  readonly tags?: readonly string[];
  /** 分支与标签完整元数据（本地 / 远程 / 标签，含最近提交与领先/落后计数）。 */
  readonly branchDetails?: readonly SourceControlBranchView[];
  /** 贮藏（Stash）列表。 */
  readonly stashes?: readonly SourceControlStashView[];
  /** 当前正在进行的合并/变基/拣选/回滚操作（常伴随冲突）。 */
  readonly inProgressOp?: SourceControlInProgressOp;
  /** 最近一次提交的完整信息（用于 Amend 自动回填）。 */
  readonly lastCommitMessage?: string;
  readonly remote?: string;
  readonly files: readonly SourceControlFileView[];
  readonly additions: number;
  readonly deletions: number;
  /** 文件太多时只返回前 N 个。 */
  readonly truncated?: boolean;
  /** 读取失败的原因。 */
  readonly error?: string;
  /** 当前展示的 Diff 模式（working / branch），缺省 working。 */
  readonly diffMode?: SourceControlDiffMode;
  /** `branch` 模式下的 `merge-base` 汇总改动视图。 */
  readonly branchDiff?: SourceControlBranchDiffView;
  /** GitHub CLI（gh）可用性与登录状态。 */
  readonly gh?: SourceControlGhStatus;
  /** 当前分支关联的 Pull Request 状态（需 gh 已登录且分支存在 PR）。 */
  readonly pr?: SourceControlPrStatus;
  /** 最近一次显式写操作的结果，供界面清理草稿或保留失败输入。 */
  readonly lastAction?: SourceControlActionResult;
  readonly updatedAt: number;
}
