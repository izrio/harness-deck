/**
 * 工作台核心协调器（WorkbenchHub）：统一编排五大模块的状态与动作。
 *
 * 1. 总览（overview）：聚合「等我、待办、在跑、接下来、未读」五块实时状态
 * 2. 定时（schedules）：15 秒轮询触发 + 手动立即执行，调用 UnattendedRunner 隔离运行，结果只进规则历史、不进左侧会话列表
 * 3. 智能体（agents）：管理智能体专长/指令/模型/工具配置，支持直接开始会话或委派任务
 * 4. 任务（tasks）：四列看板（待执行/执行中/待验收/已完成）及按顺序连续执行调度器
 * 5. 会话（sessions）：跨项目会话注册表与按项目分组会话管理
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import {
  DEFAULT_SESSION_EXPIRATION_DAYS,
  MAX_IMAGES,
  SESSION_EXPIRATION_DAY_MS,
  interpolateWorkflowPrompt,
  isSessionExpired,
  normalizeSessionExpirationDays,
  parseWorkflowYaml,
  type AgentProfile,
  type GroupedSessionItem,
  type HostSnapshot,
  type HostToWebview,
  type ImageView,
  type OverviewRunningItem,
  type OverviewTodoItem,
  type OverviewUnreadItem,
  type OverviewUpcomingItem,
  type OverviewWaitingItem,
  type ProjectsState,
  type ProjectSessionGroup,
  type PromptImage,
  type ProviderConfig,
  type SourceControlActionResult,
  type SourceControlState,
  type TaskBoardState,
  type TaskWorkflowState,
  type WebviewToHost,
  type WorkbenchModule,
  type WorkbenchOverview,
  type WorkbenchState,
} from '@harness-deck/shared';
import type { BackendProfile, CrossProjectSession, ProgrammaticSessionRequest, SessionObservation } from '../backend/types.ts';
import type { DiffRequest } from '../vm/workbench.ts';
import { readCurrentPrStatus, readGitFileAtRef, readGitStatus } from '../sourceControl/gitStatus.ts';
import { GitWorkspaceWatcher, type GitChangeEvent } from '../sourceControl/gitWatcher.ts';
import { readGitCommitDetail, readGitLog } from '../sourceControl/gitLog.ts';
import {
  applyStash,
  dropStash,
  popStash,
  readStashFileDiffContents,
  readStashFiles,
  saveStash,
} from '../sourceControl/gitStash.ts';
import {
  abortGitOperation,
  checkoutBranch,
  cherryPickCommit,
  commitAll,
  continueGitOperation,
  createBranch,
  createPullRequest,
  deleteBranch,
  discardAllFiles,
  discardFile,
  discardHunk,
  fetchRemote,
  mergeBranch,
  pullCurrentBranch,
  pushCurrentBranch,
  rebaseBranch,
  renameBranch,
  resetToCommit,
  resolveConflictFile,
  revertCommit,
  stageAllFiles,
  stageFile,
  stageHunk,
  unstageAllFiles,
  unstageFile,
} from '../sourceControl/gitWrite.ts';
import {
  generateCommitMessage,
  generatePrDraft,
  type DirectProviderCandidate,
} from '../sourceControl/gitDraftGenerator.ts';
import { t } from '../i18n.ts';
import {
  disambiguateProjectNames,
  isPathInsideProject,
  normalizeProjectPath,
  projectBaseName,
  resolveEnclosingProjectPath,
} from '../projects/ProjectService.ts';
import {
  composeAgentPrompt,
  deleteStoredAgent,
  parseStoredAgentData,
  resolveAgentProfiles,
  upsertStoredAgent,
  type StoredAgentData,
} from './AgentStore.ts';
import {
  appendHiddenSessionId,
  attachRunSessionId,
  beginScheduleRun,
  deleteScheduleRule,
  findDueRules,
  finishScheduleRun,
  markScheduleRunAsRead,
  parseStoredScheduleData,
  toggleScheduleRule,
  upsertScheduleRule,
  type StoredScheduleData,
} from './ScheduleEngine.ts';
import {
  activeRunningTask,
  clearDoneKanbanTasks,
  createKanbanTask,
  deleteKanbanTask,
  findDueScheduledTasks,
  isRecurringScheduledTask,
  markKanbanTaskRead,
  markScheduledTaskTriggered,
  nextQueuedTask,
  parseTaskBoardState,
  reorderKanbanTask,
  setKanbanAutoRun,
  spawnScheduledTaskRun,
  updateKanbanTask,
  updateKanbanTaskStatus,
} from './TaskBoardStore.ts';
import type { SchedulePermissionPreset, UnattendedRunner } from './UnattendedRunner.ts';

const SCHEDULES_STORAGE_KEY = 'harnessDeck.hub.schedules';
const AGENTS_STORAGE_KEY = 'harnessDeck.hub.agents';
const TASKS_STORAGE_KEY = 'harnessDeck.hub.tasks';
const SESSION_REGISTRY_KEY = 'harnessDeck.hub.sessionRegistry';
const DELETED_SESSIONS_KEY = 'harnessDeck.hub.deletedSessions';
const MAX_REGISTRY_SESSIONS = 400;
/** 用户从会话列表删除过的会话 key（`backendId:sessionId`），防止底层重新扫描后再次出现。 */
const MAX_DELETED_SESSIONS = 500;
const TICK_INTERVAL_MS = 15_000;

export interface StateStore {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): Thenable<void>;
  onDidExternalChange?(listener: () => void): () => void;
}

interface StoredRegistrySession {
  readonly id: string;
  readonly title: string;
  readonly projectPath: string;
  readonly backendId: string;
  readonly updatedAt: number;
  /** 首次登记到会话列表的时间；列表据此排序并保持位置稳定，不再随最近活动变化。 */
  readonly createdAt: number;
  readonly unread?: boolean;
  readonly unreadSummary?: string;
  readonly agentName?: string;
  /** 该会话最近一次使用的模型显示名，随会话打开时记录。 */
  readonly model?: string;
  /** 该会话所在仓库的 Git 分支名，随会话打开或源码控制同步时记录。 */
  readonly branch?: string;
}

export interface ActiveControllerContext {
  readonly backendId: string;
  readonly backendName: string;
  readonly workspacePath: string;
  readonly snapshot: HostSnapshot;
  readonly crossProjectSessions: readonly CrossProjectSession[];
  readonly latestAssistantText: (sessionId: string) => string | undefined;
}

export interface WorkbenchHubHost {
  readonly globalState: StateStore;
  /** 可选扩展数据目录：用于独立落盘任务附带的图片，避免 base64 进入 globalState 与快照。 */
  readonly storageDir?: string;
  readonly runner: UnattendedRunner;
  readonly locale: () => 'zh' | 'en';
  readonly isWorkspaceTrusted: () => boolean;
  readonly isWebviewVisible: () => boolean;
  /** 关闭指定会话打开的所有标签（删除会话时调用，避免留下空标签或继续停留在被删会话）。 */
  readonly closeSessionTabs?: (backendId: string, sessionId: string) => Promise<void>;
  /** 后台无头调度进程是否持有单实例锁；持有则 IDE 内的定时器跳过自动触发，避免重复。 */
  readonly isBackgroundSchedulerActive?: () => boolean;
  /** 定时规则变更后通知宿主（用于 Sidecar 在启用首条规则时拉起无头调度进程）。 */
  readonly onSchedulesChanged?: (hasEnabled: boolean) => void;
  /** 打开工作区文件或 Diff（工作台「改动」模块点击文件时调用）。 */
  readonly openFile?: (path: string) => Promise<void>;
  readonly openDiff?: (
    request: DiffRequest,
    meta?: { readonly sourceControlPath?: string; readonly staged?: boolean },
  ) => Promise<void>;
  /** 确认高危操作（如撤销改动）；未提供时默认允许（由前端弹确认框后带 confirmed=true）。 */
  readonly confirm?: (message: string, detail: string, action: string) => Promise<boolean>;
  /** 获取可用于快速生成 Commit/PR 的直连 Provider（含 API Key）。 */
  readonly getDirectProvider?: () => Promise<DirectProviderCandidate | undefined>;
  /** PR 结单时可选清理当前 worktree。 */
  readonly removeWorktree?: (worktreePath: string) => Promise<void>;
  readonly workspacePath: () => string;
  readonly projects: () => ProjectsState;
  readonly profiles: () => readonly BackendProfile[];
  readonly schedulePermission: () => SchedulePermissionPreset;
  /** 会话列表过期天数（默认 7 天；0 表示永不过期）。 */
  readonly sessionExpirationDays?: () => number;
  /** 当前活动及已打开标签页对应的会话 key（`backendId:sessionId`），过期策略豁免它们。 */
  readonly activeSessionKeys?: () => ReadonlySet<string>;
  readonly activeContext: () => ActiveControllerContext | undefined;
  readonly liveContexts?: () => readonly ActiveControllerContext[];
  readonly backendContext?: (backendId: string) => ActiveControllerContext | undefined;
  readonly switchProjectAndBackend: (projectPath: string, backendId?: string) => Promise<void>;
  /** 当任务勾选了独立 worktree 时，在执行前创建或准备对应的 git worktree。 */
  readonly prepareTaskWorktree?: (
    repoPath: string,
    branch?: string,
  ) => Promise<{ readonly worktreePath: string; readonly branch: string }>;
  readonly startProgrammaticSession: (req: ProgrammaticSessionRequest) => Promise<string | undefined>;
  readonly switchSessionInActive: (sessionId: string) => Promise<void>;
  readonly openNewSessionInActive: () => Promise<void>;
  readonly post: (message: HostToWebview) => void;
  readonly focusView: () => Thenable<unknown>;
  readonly openPanel: () => void;
  readonly notifyScheduledComplete?: (ruleName: string, status: 'succeeded' | 'failed') => void;
  readonly log: (line: string) => void;
  readonly now?: () => number;
  readonly enableTimer?: boolean;
  /** 是否启用工作区 Git 分支实时监听（默认随 `enableTimer !== false` 开启）。 */
  readonly enableGitWatch?: boolean;
  readonly gitWatchDebounceMs?: number;
  readonly gitWatchPollIntervalMs?: number;
  /** 源码控制状态更新后回调（用于同步 worktree 标签分支名等宿主状态）。 */
  readonly onSourceControlChanged?: (state: SourceControlState) => void;
}

interface ActiveTaskTracker {
  readonly taskId: string;
  readonly sessionId: string;
  sawRunning: boolean;
}

function parseDeletedSessionKeys(raw: unknown): Set<string> {
  if (!Array.isArray(raw)) return new Set();
  const keys = raw.filter((entry): entry is string => typeof entry === 'string' && entry.includes(':'));
  return new Set(keys.slice(-MAX_DELETED_SESSIONS));
}

export class WorkbenchHub {
  private scheduleData: StoredScheduleData;
  private hiddenSet: Set<string>;
  private agentData: StoredAgentData;
  private taskBoard: TaskBoardState;
  private readonly taskImages = new Map<string, readonly PromptImage[]>();
  private registry = new Map<string, StoredRegistrySession>();
  private deletedSessionKeys: Set<string>;
  private readonly runningRuleIds = new Set<string>();
  private readonly runningRuleAborts = new Map<string, AbortController>();
  private readonly sessionPrevRunning = new Map<string, boolean>();
  private activeTaskTracker: ActiveTaskTracker | undefined;
  private sourceControl: SourceControlState | undefined;
  private sourceControlSeq = 0;
  private sourceControlRefreshInFlight = 0;
  private pendingSourceControlAction:
    | { readonly workspacePath: string; readonly action: SourceControlActionResult }
    | undefined;
  private gitWatcher: GitWorkspaceWatcher | undefined;
  private bgRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  private pendingBgRefreshPr = false;
  private deferredBgRefreshPr: boolean | undefined;
  private taskDispatching = false;
  private tickTimer: ReturnType<typeof setInterval> | undefined;
  private pushTimer: ReturnType<typeof setTimeout> | undefined;
  private nextSessionExpirationAt: number | undefined;
  private unsubscribeExternalState: (() => void) | undefined;
  private readonly abort = new AbortController();

  constructor(private readonly host: WorkbenchHubHost) {
    const now = this.now();
    const interruptedNote =
      this.host.locale() === 'zh' ? 'VS Code 重启或扩展重载导致执行中断' : 'Interrupted by extension reload';
    this.scheduleData = parseStoredScheduleData(host.globalState.get(SCHEDULES_STORAGE_KEY), now, interruptedNote);
    this.hiddenSet = new Set(this.scheduleData.hiddenSessionIds);
    this.agentData = parseStoredAgentData(host.globalState.get(AGENTS_STORAGE_KEY));
    this.taskBoard = parseTaskBoardState(host.globalState.get(TASKS_STORAGE_KEY));
    this.deletedSessionKeys = parseDeletedSessionKeys(host.globalState.get(DELETED_SESSIONS_KEY));
    this.loadRegistry(host.globalState.get(SESSION_REGISTRY_KEY));

    this.unsubscribeExternalState = host.globalState.onDidExternalChange?.(() => {
      this.reloadSchedulesFromStore();
    });

    if (host.enableTimer !== false) {
      this.tickTimer = setInterval(() => {
        void this.tickSchedules();
      }, TICK_INTERVAL_MS);
      this.tickTimer.unref?.();
      // 启动后延迟 3 秒检查一次到期定时任务
      const bootTimer = setTimeout(() => {
        if (!this.abort.signal.aborted) void this.tickSchedules();
      }, 3_000);
      bootTimer.unref?.();
    }

    const gitWatchEnabled = host.enableGitWatch ?? host.enableTimer !== false;
    if (gitWatchEnabled) {
      this.gitWatcher = new GitWorkspaceWatcher({
        onChange: (event) => this.handleGitWatchEvent(event),
        isActive: () => this.host.isWebviewVisible(),
        ...(host.gitWatchDebounceMs !== undefined ? { debounceMs: host.gitWatchDebounceMs } : {}),
        ...(host.gitWatchPollIntervalMs !== undefined ? { pollIntervalMs: host.gitWatchPollIntervalMs } : {}),
        log: host.log,
      });
      this.syncGitWatcher();
    }
  }

  /** 外部进程（如后台无头调度或 IDE 另一端）更新了 global-state.json 时重新同步定时规则与历史。 */
  reloadSchedulesFromStore(): void {
    const raw = this.host.globalState.get(SCHEDULES_STORAGE_KEY);
    if (!raw || typeof raw !== 'object') return;
    const obj = raw as { rules?: unknown; hiddenSessionIds?: unknown };
    if (!Array.isArray(obj.rules)) return;
    const incoming = obj as StoredScheduleData;
    // 保留本进程正在执行中的规则快照，其余以磁盘最新结果为准，避免覆盖后台运行记录
    const mergedRules = incoming.rules.map((rule) => {
      if (!this.runningRuleIds.has(rule.id)) return rule;
      return this.scheduleData.rules.find((r) => r.id === rule.id) ?? rule;
    });
    const hiddenSessionIds = [...new Set([...(incoming.hiddenSessionIds ?? []), ...this.scheduleData.hiddenSessionIds])];
    this.scheduleData = { rules: mergedRules, hiddenSessionIds };
    this.hiddenSet = new Set(hiddenSessionIds);
    this.schedulePush();
  }

  dispose(): void {
    this.abort.abort(new Error('Extension deactivated'));
    this.unsubscribeExternalState?.();
    this.unsubscribeExternalState = undefined;
    this.gitWatcher?.dispose();
    this.gitWatcher = undefined;
    if (this.bgRefreshTimer) {
      clearTimeout(this.bgRefreshTimer);
      this.bgRefreshTimer = undefined;
    }
    if (this.tickTimer) clearInterval(this.tickTimer);
    if (this.pushTimer) clearTimeout(this.pushTimer);
  }

  /** 判断某个会话 id 是否属于定时任务的隐藏会话（按 `backendId:sessionId` 作用域隔离，并兼容历史裸 id 与无参查询）。 */
  isHiddenSession = (sessionId: string, backendId?: string): boolean => {
    if (backendId) {
      return this.hiddenSet.has(`${backendId}:${sessionId}`) || this.hiddenSet.has(sessionId);
    }
    if (this.hiddenSet.has(sessionId)) return true;
    for (const key of this.hiddenSet) {
      if (key.endsWith(`:${sessionId}`)) return true;
    }
    return false;
  };

  /** 判断会话是否已被用户从列表中删除。 */
  private isDeletedSession(backendId: string, sessionId: string): boolean {
    return this.deletedSessionKeys.has(`${backendId}:${sessionId}`);
  }

  private markSessionDeleted(backendId: string, sessionId: string): void {
    this.deletedSessionKeys.add(`${backendId}:${sessionId}`);
    if (this.deletedSessionKeys.size > MAX_DELETED_SESSIONS) {
      this.deletedSessionKeys = new Set([...this.deletedSessionKeys].slice(-MAX_DELETED_SESSIONS));
    }
    void this.host.globalState.update(DELETED_SESSIONS_KEY, [...this.deletedSessionKeys]);
  }

  /** 移除指定项目在会话注册表中的缓存记录（用于「设置 -> 项目」删除最近项目后同步清理残留分组）。 */
  removeProjectSessions(projectPath: string): void {
    const target = normalizeProjectPath(projectPath);
    if (!target) return;
    const knownPaths = this.knownProjectPaths().filter((p) => p !== target);
    let changed = false;
    for (const [key, rec] of this.registry) {
      if (!isPathInsideProject(target, rec.projectPath)) continue;
      const otherKnown = resolveEnclosingProjectPath(rec.projectPath, knownPaths);
      if (!otherKnown) {
        this.registry.delete(key);
        changed = true;
      }
    }
    if (changed) {
      this.persistRegistry();
      this.schedulePush();
    }
  }

  private knownProjectPaths(): string[] {
    const projects = this.host.projects();
    const seen = new Set<string>();
    const out: string[] = [];
    const add = (raw?: string) => {
      if (!raw) return;
      const norm = normalizeProjectPath(raw);
      if (!norm || seen.has(norm)) return;
      seen.add(norm);
      out.push(norm);
    };
    add(this.host.workspacePath());
    add(projects.currentPath);
    for (const p of projects.recent) add(p.path);
    for (const cfgPath of Object.keys(projects.configs)) add(cfgPath);
    for (const t of this.taskBoard.items) add(t.projectPath);
    for (const r of this.scheduleData.rules) add(r.projectPath);
    return out;
  }

  private allContexts(activeCtx?: ActiveControllerContext): readonly ActiveControllerContext[] {
    if (this.host.liveContexts) return this.host.liveContexts();
    return activeCtx ? [activeCtx] : [];
  }

  private contextFor(backendId: string, activeCtx?: ActiveControllerContext): ActiveControllerContext | undefined {
    if (this.host.backendContext) return this.host.backendContext(backendId);
    const active = activeCtx ?? this.host.activeContext();
    return active?.backendId === backendId ? active : undefined;
  }

  /** 当前完整工作台视图状态。 */
  state(): WorkbenchState {
    const activeCtx = this.host.activeContext();
    const contexts = this.allContexts(activeCtx);
    for (const ctx of contexts) {
      this.syncRegistryFromContext(ctx);
    }
    const agents = resolveAgentProfiles(this.agentData, this.host.locale());
    const sessionGroups = this.buildSessionGroups(contexts);
    const overview = this.buildOverview(activeCtx, contexts, sessionGroups);
    return {
      overview,
      schedules: this.scheduleData.rules,
      agents,
      tasks: this.taskBoard,
      sessionGroups,
      ...(this.sourceControl ? { sourceControl: this.sourceControl } : {}),
    };
  }

  /** 将 Git 监听器对齐到当前活动工作区路径（切换项目、标签或 worktree 时调用）。 */
  syncGitWatcher(): void {
    if (this.abort.signal.aborted) return;
    this.gitWatcher?.setWorkspace(this.host.workspacePath());
  }

  /** 立即检查当前工作区 Git 分支是否变化（窗口聚焦、面板重新可见、外部 Git 事件或回合完成时调用）。 */
  checkGitStateNow(options?: { readonly forceRefresh?: boolean }): void {
    if (this.abort.signal.aborted) return;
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

  private scheduleBackgroundSourceControlRefresh(refreshPrIfAuthed: boolean): void {
    if (this.abort.signal.aborted) return;
    if (refreshPrIfAuthed) this.pendingBgRefreshPr = true;
    if (this.bgRefreshTimer) clearTimeout(this.bgRefreshTimer);
    this.bgRefreshTimer = setTimeout(() => {
      this.bgRefreshTimer = undefined;
      const refreshPr = this.pendingBgRefreshPr;
      this.pendingBgRefreshPr = false;
      if (this.abort.signal.aborted) return;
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
    if (this.abort.signal.aborted) return;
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
        updatedAt: this.now(),
      };
      this.host.onSourceControlChanged?.(this.sourceControl);
      this.pushNow();
    }
    this.scheduleBackgroundSourceControlRefresh(branchChanged);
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
    const targetPath = this.host.workspacePath();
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
      });
      if (seq !== this.sourceControlSeq || this.abort.signal.aborted) return;

      const nextRootNorm = next.root ? normalizeProjectPath(next.root) : undefined;
      const sameRepo = Boolean(prev?.available && next.available && prevRootNorm && prevRootNorm === nextRootNorm);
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
      this.host.onSourceControlChanged?.(this.sourceControl);
      this.schedulePush();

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
          if (seq !== this.sourceControlSeq || this.abort.signal.aborted || !this.sourceControl?.available) return;
          if (this.sourceControl.root !== prRoot || this.sourceControl.branch !== prBranch) return;
          if (pr) {
            this.sourceControl = { ...this.sourceControl, pr };
            this.schedulePush();
          }
        });
      }
    } finally {
      this.sourceControlRefreshInFlight -= 1;
      if (
        this.sourceControlRefreshInFlight === 0 &&
        this.deferredBgRefreshPr !== undefined &&
        !this.abort.signal.aborted
      ) {
        const refreshPr = this.deferredBgRefreshPr;
        this.deferredBgRefreshPr = undefined;
        this.scheduleBackgroundSourceControlRefresh(refreshPr);
      }
    }
  }

  /** 主动合并推送最新 WorkbenchState 给 Webview。 */
  schedulePush(): void {
    if (this.pushTimer) return;
    this.pushTimer = setTimeout(() => {
      this.pushTimer = undefined;
      if (this.abort.signal.aborted) return;
      this.host.post({ type: 'workbench', payload: this.state() });
    }, 30);
  }

  pushNow(): void {
    if (this.pushTimer) {
      clearTimeout(this.pushTimer);
      this.pushTimer = undefined;
    }
    if (this.abort.signal.aborted) return;
    this.host.post({ type: 'workbench', payload: this.state() });
  }

  /** 同步某个第三方服务商绑定的工作台智能体预设：勾选的预设自动切换为该服务商的默认模型。 */
  async syncProviderAgentBindings(provider: ProviderConfig): Promise<void> {
    const boundSet = new Set(provider.boundAgentIds ?? []);
    const chosenModel = provider.defaultModel ?? provider.models[0]?.id;
    const locale = this.host.locale();
    const resolved = resolveAgentProfiles(this.agentData, locale);
    let nextData = this.agentData;
    let changed = false;

    for (const agent of resolved) {
      if (boundSet.has(agent.id)) {
        const nextBackend =
          provider.boundBackendIds.length > 0 && !provider.boundBackendIds.includes(agent.backendId)
            ? provider.boundBackendIds[0]!
            : agent.backendId;
        if (agent.provider !== provider.id || agent.model !== chosenModel || agent.backendId !== nextBackend) {
          nextData = upsertStoredAgent(
            nextData,
            {
              id: agent.id,
              name: agent.name,
              specialty: agent.specialty,
              instructions: agent.instructions,
              backendId: nextBackend,
              ...(chosenModel ? { provider: provider.id, model: chosenModel } : {}),
              ...(agent.reasoningEffort ? { reasoningEffort: agent.reasoningEffort } : {}),
              tools: agent.tools,
            },
            this.now(),
            locale,
          ).stored;
          changed = true;
        }
      } else if (agent.provider === provider.id) {
        nextData = upsertStoredAgent(
          nextData,
          {
            id: agent.id,
            name: agent.name,
            specialty: agent.specialty,
            instructions: agent.instructions,
            backendId: agent.backendId,
            tools: agent.tools,
          },
          this.now(),
          locale,
        ).stored;
        changed = true;
      }
    }

    if (changed) {
      this.agentData = nextData;
      await this.host.globalState.update(AGENTS_STORAGE_KEY, nextData);
      this.pushNow();
    }
  }

  async clearProviderAgentBindings(providerId: string): Promise<void> {
    const locale = this.host.locale();
    const resolved = resolveAgentProfiles(this.agentData, locale);
    let nextData = this.agentData;
    let changed = false;
    for (const agent of resolved) {
      if (agent.provider !== providerId) continue;
      nextData = upsertStoredAgent(
        nextData,
        {
          id: agent.id,
          name: agent.name,
          specialty: agent.specialty,
          instructions: agent.instructions,
          backendId: agent.backendId,
          tools: agent.tools,
        },
        this.now(),
        locale,
      ).stored;
      changed = true;
    }
    if (changed) {
      this.agentData = nextData;
      await this.host.globalState.update(AGENTS_STORAGE_KEY, nextData);
      this.pushNow();
    }
  }

  /** 监听前台或后台控制器的会话状态变化：驱动顺序任务流转与未读会话标记。 */
  observeSession(obs: SessionObservation, backendId?: string): void {
    const activeCtx = this.host.activeContext();
    const resolvedBackendId = backendId ?? activeCtx?.backendId ?? 'dsh';
    const sourceCtx = this.contextFor(resolvedBackendId, activeCtx);
    if (obs.sessionId && !this.isHiddenSession(obs.sessionId, backendId)) {
      const regKey = `${resolvedBackendId}:${obs.sessionId}`;
      const prevRunning = this.sessionPrevRunning.get(regKey) ?? false;
      this.sessionPrevRunning.set(regKey, obs.running);

      const existing = this.registry.get(regKey);
      const isActivelyViewed =
        this.host.isWebviewVisible() &&
        activeCtx?.backendId === resolvedBackendId &&
        activeCtx?.snapshot.session.id === obs.sessionId;

      if (prevRunning && !obs.running && !obs.turnAborted && !isActivelyViewed) {
        const summary = sourceCtx?.latestAssistantText(obs.sessionId) ?? '';
        if (existing) {
          this.registry.set(regKey, {
            ...existing,
            title: obs.title || existing.title,
            updatedAt: this.now(),
            unread: true,
            ...(summary ? { unreadSummary: summary.slice(0, 240) } : {}),
          });
          this.persistRegistry();
        }
      } else if (isActivelyViewed && existing?.unread) {
        const { unread: _u, unreadSummary: _s, ...rest } = existing;
        this.registry.set(regKey, rest);
        this.persistRegistry();
      }

      // 检查是否关联了正在执行的看板任务
      const tracker = this.activeTaskTracker;
      if (tracker && tracker.sessionId === obs.sessionId) {
        if (obs.running) {
          tracker.sawRunning = true;
        } else if (tracker.sawRunning || obs.hasTurnOutput || obs.turnAborted) {
          this.activeTaskTracker = undefined;
          void this.settleRunningTask(tracker.taskId, obs.sessionId, Boolean(obs.turnAborted), resolvedBackendId);
        }
      }
    }
    this.schedulePush();
  }

  /** 处理来自 Webview 的工作台专属消息；返回 true 表示已由 Hub 消费。 */
  async handleMessage(message: WebviewToHost): Promise<boolean> {
    switch (message.type) {
      case 'openWorkbenchPanel':
        this.host.openPanel();
        return true;

      case 'refreshSourceControl':
        await this.refreshSourceControl();
        return true;

      case 'openSourceControlDiff': {
        const root = this.sourceControl?.root ?? this.host.workspacePath();
        const absPath = resolve(root, message.payload.path);
        const relCheck = relative(root, absPath);
        if (relCheck.startsWith('..') || isAbsolute(relCheck)) return true;
        const fileEntry = this.sourceControl?.files.find((f) => f.path === message.payload.path);
        if (!this.host.openDiff || fileEntry?.status === 'untracked') {
          await this.host.openFile?.(absPath);
          return true;
        }
        const before = await readGitFileAtRef(root, message.payload.path, 'HEAD');
        if (before === undefined && fileEntry?.status !== 'added') {
          await this.host.openFile?.(absPath);
          return true;
        }
        await this.host.openDiff(
          {
            kind: 'contents',
            path: absPath,
            before: before ?? '',
            created: before === undefined,
            scope: 'session',
          },
          {
            sourceControlPath: message.payload.path,
            staged: Boolean(message.payload.staged ?? fileEntry?.staged),
          },
        );
        return true;
      }

      case 'sourceControlCommit': {
        if (!this.host.isWorkspaceTrusted()) {
          const action: SourceControlActionResult = { kind: 'commit', ok: false, at: this.now(), message: t('workspace.untrusted') };
          await this.refreshSourceControl(action);
          this.host.post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return true;
        }
        const cwd = this.sourceControl?.root ?? this.host.workspacePath();
        const commitOpts: {
          stageAll?: boolean;
          files?: readonly string[];
          amend?: boolean;
        } = {};
        if (message.payload.stageAll !== undefined) commitOpts.stageAll = message.payload.stageAll;
        if (message.payload.files !== undefined) {
          // 校验所有路径均在仓库内，防目录穿越
          const safeFiles = message.payload.files.filter((p) => {
            const rel = relative(cwd, resolve(cwd, p));
            return !rel.startsWith('..') && !isAbsolute(rel);
          });
          commitOpts.files = safeFiles;
        }
        if (message.payload.amend !== undefined) commitOpts.amend = message.payload.amend;

        const commitRes = await commitAll(cwd, message.payload.message, commitOpts);
        let finalOk = commitRes.ok;
        let finalMsg = commitRes.message;
        const wantPush = Boolean(message.payload.push);
        const actionKind: SourceControlActionResult['kind'] = wantPush
          ? 'commitAndPush'
          : message.payload.amend
            ? 'amend'
            : 'commit';

        if (commitRes.ok && wantPush) {
          const pushRes = await pushCurrentBranch(cwd);
          finalOk = pushRes.ok;
          finalMsg = pushRes.message;
        }

        const action: SourceControlActionResult = {
          kind: actionKind,
          ok: finalOk,
          at: this.now(),
          ...(finalMsg ? { message: finalMsg } : {}),
        };
        await this.refreshSourceControl(action);
        this.host.post({
          type: 'toast',
          payload: finalOk
            ? {
                level: 'info',
                text: wantPush
                  ? t('sourceControl.committedAndPushed')
                  : message.payload.amend
                    ? t('sourceControl.amended')
                    : t('sourceControl.committed'),
              }
            : {
                level: 'error',
                text:
                  commitRes.ok && wantPush
                    ? t('sourceControl.pushFailed', finalMsg ?? '')
                    : t('sourceControl.commitFailed', finalMsg ?? ''),
              },
        });
        return true;
      }

      case 'sourceControlPush': {
        if (!this.host.isWorkspaceTrusted()) {
          const action: SourceControlActionResult = { kind: 'push', ok: false, at: this.now(), message: t('workspace.untrusted') };
          await this.refreshSourceControl(action);
          this.host.post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return true;
        }
        const result = await pushCurrentBranch(this.host.workspacePath());
        const action: SourceControlActionResult = {
          kind: 'push',
          ok: result.ok,
          at: this.now(),
          ...(result.message ? { message: result.message } : {}),
        };
        await this.refreshSourceControl(action);
        this.host.post({
          type: 'toast',
          payload: result.ok
            ? { level: 'info', text: t('sourceControl.pushed') }
            : { level: 'error', text: t('sourceControl.pushFailed', result.message ?? '') },
        });
        return true;
      }

      case 'sourceControlCreatePr': {
        if (!this.host.isWorkspaceTrusted()) {
          const action: SourceControlActionResult = { kind: 'pr', ok: false, at: this.now(), message: t('workspace.untrusted') };
          await this.refreshSourceControl(action);
          this.host.post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return true;
        }
        const result = await createPullRequest(this.host.workspacePath(), message.payload.title, message.payload.body);
        const action: SourceControlActionResult = {
          kind: 'pr',
          ok: result.ok,
          at: this.now(),
          ...(result.message ? { message: result.message } : {}),
        };
        // 无论成功或失败都刷新状态并更新 updatedAt，解除前端 busy 并传递 lastAction 供保留/清空草稿
        await this.refreshSourceControl(action);
        this.host.post({
          type: 'toast',
          payload: result.ok
            ? { level: 'info', text: t('sourceControl.prCreated') }
            : { level: 'error', text: t('sourceControl.prFailed', result.message ?? '') },
        });
        return true;
      }

      case 'sourceControlStageFile': {
        if (!this.host.isWorkspaceTrusted()) {
          this.host.post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return true;
        }
        const root = this.sourceControl?.root ?? this.host.workspacePath();
        const relCheck = relative(root, resolve(root, message.payload.path));
        if (relCheck.startsWith('..') || isAbsolute(relCheck)) return true;
        const result = await stageFile(root, message.payload.path);
        await this.refreshSourceControl({
          kind: 'stage',
          ok: result.ok,
          at: this.now(),
          ...(result.message ? { message: result.message } : {}),
        });
        if (!result.ok) {
          this.host.post({ type: 'toast', payload: { level: 'error', text: t('sourceControl.actionFailed', result.message ?? '') } });
        }
        return true;
      }

      case 'sourceControlUnstageFile': {
        if (!this.host.isWorkspaceTrusted()) {
          this.host.post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return true;
        }
        const root = this.sourceControl?.root ?? this.host.workspacePath();
        const relCheck = relative(root, resolve(root, message.payload.path));
        if (relCheck.startsWith('..') || isAbsolute(relCheck)) return true;
        const result = await unstageFile(root, message.payload.path);
        await this.refreshSourceControl({
          kind: 'unstage',
          ok: result.ok,
          at: this.now(),
          ...(result.message ? { message: result.message } : {}),
        });
        if (!result.ok) {
          this.host.post({ type: 'toast', payload: { level: 'error', text: t('sourceControl.actionFailed', result.message ?? '') } });
        }
        return true;
      }

      case 'sourceControlDiscardFile': {
        if (!this.host.isWorkspaceTrusted()) {
          this.host.post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return true;
        }
        const root = this.sourceControl?.root ?? this.host.workspacePath();
        const relCheck = relative(root, resolve(root, message.payload.path));
        if (relCheck.startsWith('..') || isAbsolute(relCheck)) return true;
        const confirmed =
          message.payload.confirmed === true ||
          (await this.host.confirm?.(
            t('sourceControl.discardConfirm', message.payload.path),
            t('sourceControl.discardDetail'),
            t('sourceControl.discardAction'),
          )) !== false;
        if (!confirmed) return true;
        const result = await discardFile(root, message.payload.path, Boolean(message.payload.untracked));
        await this.refreshSourceControl({
          kind: 'discard',
          ok: result.ok,
          at: this.now(),
          ...(result.message ? { message: result.message } : {}),
        });
        this.host.post({
          type: 'toast',
          payload: result.ok
            ? { level: 'info', text: t('sourceControl.discarded') }
            : { level: 'error', text: t('sourceControl.actionFailed', result.message ?? '') },
        });
        return true;
      }

      case 'sourceControlStageHunk': {
        if (!this.host.isWorkspaceTrusted()) {
          this.host.post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return true;
        }
        const root = this.sourceControl?.root ?? this.host.workspacePath();
        const result = await stageHunk(root, message.payload.patch);
        await this.refreshSourceControl({
          kind: 'stage',
          ok: result.ok,
          at: this.now(),
          ...(result.message ? { message: result.message } : {}),
        });
        this.host.post({
          type: 'toast',
          payload: result.ok
            ? { level: 'info', text: t('sourceControl.staged') }
            : { level: 'error', text: t('sourceControl.actionFailed', result.message ?? '') },
        });
        return true;
      }

      case 'sourceControlDiscardHunk': {
        if (!this.host.isWorkspaceTrusted()) {
          this.host.post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return true;
        }
        const root = this.sourceControl?.root ?? this.host.workspacePath();
        const result = await discardHunk(root, message.payload.patch);
        await this.refreshSourceControl({
          kind: 'discard',
          ok: result.ok,
          at: this.now(),
          ...(result.message ? { message: result.message } : {}),
        });
        this.host.post({
          type: 'toast',
          payload: result.ok
            ? { level: 'info', text: t('sourceControl.discarded') }
            : { level: 'error', text: t('sourceControl.actionFailed', result.message ?? '') },
        });
        return true;
      }

      case 'sourceControlCheckoutBranch': {
        if (!this.host.isWorkspaceTrusted()) {
          this.host.post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return true;
        }
        const root = this.sourceControl?.root ?? this.host.workspacePath();
        const result = await checkoutBranch(root, message.payload.branch);
        await this.refreshSourceControl({
          kind: 'checkout',
          ok: result.ok,
          at: this.now(),
          ...(result.message ? { message: result.message } : {}),
        });
        this.host.post({
          type: 'toast',
          payload: result.ok
            ? { level: 'info', text: t('sourceControl.branchSwitched', message.payload.branch) }
            : { level: 'error', text: t('sourceControl.actionFailed', result.message ?? '') },
        });
        return true;
      }

      case 'sourceControlCreateBranch': {
        if (!this.host.isWorkspaceTrusted()) {
          this.host.post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return true;
        }
        const root = this.sourceControl?.root ?? this.host.workspacePath();
        const result = await createBranch(root, message.payload.branch, message.payload.startPoint);
        await this.refreshSourceControl({
          kind: 'branch',
          ok: result.ok,
          at: this.now(),
          ...(result.message ? { message: result.message } : {}),
        });
        this.host.post({
          type: 'toast',
          payload: result.ok
            ? { level: 'info', text: t('sourceControl.branchCreated', message.payload.branch) }
            : { level: 'error', text: t('sourceControl.actionFailed', result.message ?? '') },
        });
        return true;
      }

      case 'sourceControlStageAll': {
        if (!this.host.isWorkspaceTrusted()) {
          this.host.post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return true;
        }
        const root = this.sourceControl?.root ?? this.host.workspacePath();
        const result = await stageAllFiles(root);
        await this.refreshSourceControl({
          kind: 'stageAll',
          ok: result.ok,
          at: this.now(),
          ...(result.message ? { message: result.message } : {}),
        });
        if (!result.ok) {
          this.host.post({ type: 'toast', payload: { level: 'error', text: t('sourceControl.actionFailed', result.message ?? '') } });
        }
        return true;
      }

      case 'sourceControlUnstageAll': {
        if (!this.host.isWorkspaceTrusted()) {
          this.host.post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return true;
        }
        const root = this.sourceControl?.root ?? this.host.workspacePath();
        const result = await unstageAllFiles(root);
        await this.refreshSourceControl({
          kind: 'unstageAll',
          ok: result.ok,
          at: this.now(),
          ...(result.message ? { message: result.message } : {}),
        });
        if (!result.ok) {
          this.host.post({ type: 'toast', payload: { level: 'error', text: t('sourceControl.actionFailed', result.message ?? '') } });
        }
        return true;
      }

      case 'sourceControlDiscardAll': {
        if (!this.host.isWorkspaceTrusted()) {
          this.host.post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return true;
        }
        const confirmed =
          message.payload.confirmed === true ||
          (await this.host.confirm?.(
            t('sourceControl.discardAllConfirm'),
            t('sourceControl.discardDetail'),
            t('sourceControl.discardAction'),
          )) !== false;
        if (!confirmed) return true;
        const root = this.sourceControl?.root ?? this.host.workspacePath();
        const result = await discardAllFiles(root);
        await this.refreshSourceControl({
          kind: 'discardAll',
          ok: result.ok,
          at: this.now(),
          ...(result.message ? { message: result.message } : {}),
        });
        this.host.post({
          type: 'toast',
          payload: result.ok
            ? { level: 'info', text: t('sourceControl.discarded') }
            : { level: 'error', text: t('sourceControl.actionFailed', result.message ?? '') },
        });
        return true;
      }

      case 'sourceControlRenameBranch': {
        if (!this.host.isWorkspaceTrusted()) {
          this.host.post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return true;
        }
        const root = this.sourceControl?.root ?? this.host.workspacePath();
        const result = await renameBranch(root, message.payload.oldName, message.payload.newName);
        await this.refreshSourceControl({
          kind: 'renameBranch',
          ok: result.ok,
          at: this.now(),
          ...(result.message ? { message: result.message } : {}),
        });
        this.host.post({
          type: 'toast',
          payload: result.ok
            ? { level: 'info', text: t('sourceControl.branchRenamed', message.payload.oldName, message.payload.newName) }
            : { level: 'error', text: t('sourceControl.actionFailed', result.message ?? '') },
        });
        return true;
      }

      case 'sourceControlMergeBranch': {
        if (!this.host.isWorkspaceTrusted()) {
          this.host.post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return true;
        }
        const root = this.sourceControl?.root ?? this.host.workspacePath();
        const result = await mergeBranch(root, message.payload.branch);
        await this.refreshSourceControl({
          kind: 'merge',
          ok: result.ok,
          at: this.now(),
          ...(result.message ? { message: result.message } : {}),
        });
        this.host.post({
          type: 'toast',
          payload: result.ok
            ? { level: 'info', text: t('sourceControl.merged', message.payload.branch) }
            : { level: 'error', text: t('sourceControl.actionFailed', result.message ?? '') },
        });
        return true;
      }

      case 'sourceControlRebaseBranch': {
        if (!this.host.isWorkspaceTrusted()) {
          this.host.post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return true;
        }
        const root = this.sourceControl?.root ?? this.host.workspacePath();
        const result = await rebaseBranch(root, message.payload.branch);
        await this.refreshSourceControl({
          kind: 'rebase',
          ok: result.ok,
          at: this.now(),
          ...(result.message ? { message: result.message } : {}),
        });
        this.host.post({
          type: 'toast',
          payload: result.ok
            ? { level: 'info', text: t('sourceControl.rebased', message.payload.branch) }
            : { level: 'error', text: t('sourceControl.actionFailed', result.message ?? '') },
        });
        return true;
      }

      case 'sourceControlContinueOp': {
        if (!this.host.isWorkspaceTrusted()) {
          this.host.post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return true;
        }
        const root = this.sourceControl?.root ?? this.host.workspacePath();
        const result = await continueGitOperation(root, this.sourceControl?.inProgressOp);
        await this.refreshSourceControl({
          kind: 'continueOp',
          ok: result.ok,
          at: this.now(),
          ...(result.message ? { message: result.message } : {}),
        });
        this.host.post({
          type: 'toast',
          payload: result.ok
            ? { level: 'info', text: t('sourceControl.opContinued') }
            : { level: 'error', text: t('sourceControl.actionFailed', result.message ?? '') },
        });
        return true;
      }

      case 'sourceControlAbortOp': {
        if (!this.host.isWorkspaceTrusted()) {
          this.host.post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return true;
        }
        const root = this.sourceControl?.root ?? this.host.workspacePath();
        const result = await abortGitOperation(root, this.sourceControl?.inProgressOp);
        await this.refreshSourceControl({
          kind: 'abortOp',
          ok: result.ok,
          at: this.now(),
          ...(result.message ? { message: result.message } : {}),
        });
        this.host.post({
          type: 'toast',
          payload: result.ok
            ? { level: 'info', text: t('sourceControl.opAborted') }
            : { level: 'error', text: t('sourceControl.actionFailed', result.message ?? '') },
        });
        return true;
      }

      case 'sourceControlResolveConflict': {
        if (!this.host.isWorkspaceTrusted()) {
          this.host.post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return true;
        }
        const root = this.sourceControl?.root ?? this.host.workspacePath();
        const relCheck = relative(root, resolve(root, message.payload.path));
        if (relCheck.startsWith('..') || isAbsolute(relCheck)) return true;
        const result = await resolveConflictFile(root, message.payload.path, message.payload.strategy);
        await this.refreshSourceControl({
          kind: 'resolveConflict',
          ok: result.ok,
          at: this.now(),
          ...(result.message ? { message: result.message } : {}),
        });
        this.host.post({
          type: 'toast',
          payload: result.ok
            ? { level: 'info', text: t('sourceControl.conflictResolved', message.payload.path) }
            : { level: 'error', text: t('sourceControl.actionFailed', result.message ?? '') },
        });
        return true;
      }

      case 'sourceControlFetchLog': {
        const root = this.sourceControl?.root ?? this.host.workspacePath();
        try {
          const { commits, hasMore } = await readGitLog(root, {
            ...(message.payload.query !== undefined ? { query: message.payload.query } : {}),
            ...(message.payload.branch !== undefined ? { branch: message.payload.branch } : {}),
            ...(message.payload.limit !== undefined ? { limit: message.payload.limit } : {}),
            ...(message.payload.skip !== undefined ? { skip: message.payload.skip } : {}),
          });
          this.host.post({
            type: 'sourceControlLogResult',
            payload: {
              requestId: message.payload.requestId,
              commits,
              hasMore,
              ...(message.payload.skip && message.payload.skip > 0 ? { append: true } : {}),
            },
          });
        } catch (error) {
          this.host.post({
            type: 'sourceControlLogResult',
            payload: {
              requestId: message.payload.requestId,
              commits: [],
              hasMore: false,
              error: error instanceof Error ? error.message : String(error),
            },
          });
        }
        return true;
      }

      case 'sourceControlFetchCommitDetail': {
        const root = this.sourceControl?.root ?? this.host.workspacePath();
        try {
          const detail = await readGitCommitDetail(root, message.payload.hash);
          this.host.post({
            type: 'sourceControlCommitDetail',
            payload: {
              requestId: message.payload.requestId,
              ...(detail ? { detail } : { error: 'commit not found' }),
            },
          });
        } catch (error) {
          this.host.post({
            type: 'sourceControlCommitDetail',
            payload: {
              requestId: message.payload.requestId,
              error: error instanceof Error ? error.message : String(error),
            },
          });
        }
        return true;
      }

      case 'sourceControlOpenCommitFileDiff': {
        const root = this.sourceControl?.root ?? this.host.workspacePath();
        const absPath = resolve(root, message.payload.path);
        const relCheck = relative(root, absPath);
        if (relCheck.startsWith('..') || isAbsolute(relCheck)) return true;
        if (!this.host.openDiff) return true;
        const hash = message.payload.hash;
        const beforePath = message.payload.oldPath ?? message.payload.path;
        const [before, after] = await Promise.all([
          readGitFileAtRef(root, beforePath, `${hash}^`),
          readGitFileAtRef(root, message.payload.path, hash),
        ]);
        await this.host.openDiff({
          kind: 'contents',
          path: absPath,
          before: before ?? '',
          after: after ?? '',
          created: before === undefined,
          scope: 'turn',
        });
        return true;
      }

      case 'sourceControlCherryPick': {
        if (!this.host.isWorkspaceTrusted()) {
          this.host.post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return true;
        }
        const root = this.sourceControl?.root ?? this.host.workspacePath();
        const result = await cherryPickCommit(root, message.payload.hash);
        await this.refreshSourceControl({
          kind: 'cherryPick',
          ok: result.ok,
          at: this.now(),
          ...(result.message ? { message: result.message } : {}),
        });
        this.host.post({
          type: 'toast',
          payload: result.ok
            ? { level: 'info', text: t('sourceControl.cherryPicked', message.payload.hash.slice(0, 7)) }
            : { level: 'error', text: t('sourceControl.actionFailed', result.message ?? '') },
        });
        return true;
      }

      case 'sourceControlRevertCommit': {
        if (!this.host.isWorkspaceTrusted()) {
          this.host.post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return true;
        }
        const root = this.sourceControl?.root ?? this.host.workspacePath();
        const result = await revertCommit(root, message.payload.hash);
        await this.refreshSourceControl({
          kind: 'revertCommit',
          ok: result.ok,
          at: this.now(),
          ...(result.message ? { message: result.message } : {}),
        });
        this.host.post({
          type: 'toast',
          payload: result.ok
            ? { level: 'info', text: t('sourceControl.reverted', message.payload.hash.slice(0, 7)) }
            : { level: 'error', text: t('sourceControl.actionFailed', result.message ?? '') },
        });
        return true;
      }

      case 'sourceControlResetToCommit': {
        if (!this.host.isWorkspaceTrusted()) {
          this.host.post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return true;
        }
        if (message.payload.mode === 'hard' && message.payload.confirmed !== true) {
          const confirmed =
            (await this.host.confirm?.(
              t('sourceControl.resetHardConfirm', message.payload.hash.slice(0, 7)),
              t('sourceControl.discardDetail'),
              t('sourceControl.discardAction'),
            )) !== false;
          if (!confirmed) return true;
        }
        const root = this.sourceControl?.root ?? this.host.workspacePath();
        const result = await resetToCommit(root, message.payload.hash, message.payload.mode);
        await this.refreshSourceControl({
          kind: 'reset',
          ok: result.ok,
          at: this.now(),
          ...(result.message ? { message: result.message } : {}),
        });
        this.host.post({
          type: 'toast',
          payload: result.ok
            ? { level: 'info', text: t('sourceControl.resetDone', message.payload.hash.slice(0, 7)) }
            : { level: 'error', text: t('sourceControl.actionFailed', result.message ?? '') },
        });
        return true;
      }

      case 'sourceControlStashSave': {
        if (!this.host.isWorkspaceTrusted()) {
          this.host.post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return true;
        }
        const root = this.sourceControl?.root ?? this.host.workspacePath();
        const safePaths = message.payload.paths?.filter((p) => {
          const rel = relative(root, resolve(root, p));
          return !rel.startsWith('..') && !isAbsolute(rel);
        });
        const result = await saveStash(root, {
          ...(message.payload.message !== undefined ? { message: message.payload.message } : {}),
          ...(message.payload.includeUntracked !== undefined ? { includeUntracked: message.payload.includeUntracked } : {}),
          ...(safePaths && safePaths.length > 0 ? { paths: safePaths } : {}),
        });
        await this.refreshSourceControl({
          kind: 'stashSave',
          ok: result.ok,
          at: this.now(),
          ...(result.message ? { message: result.message } : {}),
        });
        this.host.post({
          type: 'toast',
          payload: result.ok
            ? { level: 'info', text: t('sourceControl.stashSaved') }
            : { level: 'error', text: t('sourceControl.actionFailed', result.message ?? '') },
        });
        return true;
      }

      case 'sourceControlStashApply': {
        if (!this.host.isWorkspaceTrusted()) {
          this.host.post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return true;
        }
        const root = this.sourceControl?.root ?? this.host.workspacePath();
        const result = await applyStash(root, message.payload.index);
        await this.refreshSourceControl({
          kind: 'stashApply',
          ok: result.ok,
          at: this.now(),
          ...(result.message ? { message: result.message } : {}),
        });
        this.host.post({
          type: 'toast',
          payload: result.ok
            ? { level: 'info', text: t('sourceControl.stashApplied') }
            : { level: 'error', text: t('sourceControl.actionFailed', result.message ?? '') },
        });
        return true;
      }

      case 'sourceControlStashPop': {
        if (!this.host.isWorkspaceTrusted()) {
          this.host.post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return true;
        }
        const root = this.sourceControl?.root ?? this.host.workspacePath();
        const result = await popStash(root, message.payload.index);
        await this.refreshSourceControl({
          kind: 'stashPop',
          ok: result.ok,
          at: this.now(),
          ...(result.message ? { message: result.message } : {}),
        });
        this.host.post({
          type: 'toast',
          payload: result.ok
            ? { level: 'info', text: t('sourceControl.stashPopped') }
            : { level: 'error', text: t('sourceControl.actionFailed', result.message ?? '') },
        });
        return true;
      }

      case 'sourceControlStashDrop': {
        if (!this.host.isWorkspaceTrusted()) {
          this.host.post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return true;
        }
        const confirmed =
          message.payload.confirmed === true ||
          (await this.host.confirm?.(
            t('sourceControl.stashDropConfirm', message.payload.index),
            t('sourceControl.discardDetail'),
            t('sourceControl.discardAction'),
          )) !== false;
        if (!confirmed) return true;
        const root = this.sourceControl?.root ?? this.host.workspacePath();
        const result = await dropStash(root, message.payload.index);
        await this.refreshSourceControl({
          kind: 'stashDrop',
          ok: result.ok,
          at: this.now(),
          ...(result.message ? { message: result.message } : {}),
        });
        this.host.post({
          type: 'toast',
          payload: result.ok
            ? { level: 'info', text: t('sourceControl.stashDropped') }
            : { level: 'error', text: t('sourceControl.actionFailed', result.message ?? '') },
        });
        return true;
      }

      case 'sourceControlFetchStashDetail': {
        const root = this.sourceControl?.root ?? this.host.workspacePath();
        try {
          const files = await readStashFiles(root, message.payload.index);
          this.host.post({
            type: 'sourceControlStashDetail',
            payload: {
              requestId: message.payload.requestId,
              index: message.payload.index,
              files,
            },
          });
        } catch (error) {
          this.host.post({
            type: 'sourceControlStashDetail',
            payload: {
              requestId: message.payload.requestId,
              index: message.payload.index,
              files: [],
              error: error instanceof Error ? error.message : String(error),
            },
          });
        }
        return true;
      }

      case 'sourceControlOpenStashFileDiff': {
        const root = this.sourceControl?.root ?? this.host.workspacePath();
        const absPath = resolve(root, message.payload.path);
        const relCheck = relative(root, absPath);
        if (relCheck.startsWith('..') || isAbsolute(relCheck)) return true;
        if (!this.host.openDiff) return true;
        const { before, after } = await readStashFileDiffContents(root, message.payload.index, message.payload.path);
        await this.host.openDiff({
          kind: 'contents',
          path: absPath,
          before: before ?? '',
          after: after ?? '',
          created: before === undefined,
          scope: 'turn',
        });
        return true;
      }

      case 'sourceControlDeleteBranch': {
        if (!this.host.isWorkspaceTrusted()) {
          this.host.post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return true;
        }
        const confirmed =
          message.payload.confirmed === true ||
          (await this.host.confirm?.(
            t('sourceControl.deleteBranchConfirm', message.payload.branch),
            t('sourceControl.deleteBranchDetail'),
            t('sourceControl.deleteBranchAction'),
          )) !== false;
        if (!confirmed) return true;
        const root = this.sourceControl?.root ?? this.host.workspacePath();
        const result = await deleteBranch(root, message.payload.branch, { force: message.payload.force });
        await this.refreshSourceControl({
          kind: 'deleteBranch',
          ok: result.ok,
          at: this.now(),
          ...(result.message ? { message: result.message } : {}),
        });
        this.host.post({
          type: 'toast',
          payload: result.ok
            ? { level: 'info', text: t('sourceControl.branchDeleted', message.payload.branch) }
            : { level: 'error', text: t('sourceControl.actionFailed', result.message ?? '') },
        });
        return true;
      }

      case 'sourceControlPull': {
        if (!this.host.isWorkspaceTrusted()) {
          this.host.post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return true;
        }
        const root = this.sourceControl?.root ?? this.host.workspacePath();
        const result = await pullCurrentBranch(root);
        await this.refreshSourceControl({
          kind: 'pull',
          ok: result.ok,
          at: this.now(),
          ...(result.message ? { message: result.message } : {}),
        });
        this.host.post({
          type: 'toast',
          payload: result.ok
            ? { level: 'info', text: t('sourceControl.pulled') }
            : { level: 'error', text: t('sourceControl.actionFailed', result.message ?? '') },
        });
        return true;
      }

      case 'sourceControlFetch': {
        const root = this.sourceControl?.root ?? this.host.workspacePath();
        const result = await fetchRemote(root);
        await this.refreshSourceControl({
          kind: 'fetch',
          ok: result.ok,
          at: this.now(),
          ...(result.message ? { message: result.message } : {}),
        });
        this.host.post({
          type: 'toast',
          payload: result.ok
            ? { level: 'info', text: t('sourceControl.fetched') }
            : { level: 'error', text: t('sourceControl.actionFailed', result.message ?? '') },
        });
        return true;
      }

      case 'sourceControlGenerateCommitMessage': {
        const root = this.sourceControl?.root ?? this.host.workspacePath();
        try {
          const provider = await this.host.getDirectProvider?.();
          const generated = await generateCommitMessage(root, {
            locale: this.host.locale(),
            ...(provider ? { provider } : {}),
          });
          this.host.post({
            type: 'sourceControlDraftGenerated',
            payload: {
              requestId: message.payload.requestId,
              kind: 'commit',
              message: generated.message,
            },
          });
        } catch (error) {
          this.host.post({
            type: 'sourceControlDraftGenerated',
            payload: {
              requestId: message.payload.requestId,
              kind: 'commit',
              error: error instanceof Error ? error.message : String(error),
            },
          });
        }
        return true;
      }

      case 'sourceControlGeneratePrDraft': {
        const root = this.sourceControl?.root ?? this.host.workspacePath();
        try {
          const provider = await this.host.getDirectProvider?.();
          const generated = await generatePrDraft(root, {
            locale: this.host.locale(),
            ...(provider ? { provider } : {}),
          });
          this.host.post({
            type: 'sourceControlDraftGenerated',
            payload: {
              requestId: message.payload.requestId,
              kind: 'pr',
              title: generated.title,
              body: generated.body,
            },
          });
        } catch (error) {
          this.host.post({
            type: 'sourceControlDraftGenerated',
            payload: {
              requestId: message.payload.requestId,
              kind: 'pr',
              error: error instanceof Error ? error.message : String(error),
            },
          });
        }
        return true;
      }

      case 'sourceControlSettlePr': {
        const cwd = this.host.workspacePath();
        if (message.payload.completeLinkedTask !== false) {
          const matchedTasks = this.taskBoard.items.filter(
            (task) =>
              task.status !== 'done' &&
              ((task.worktreePath && normalizeProjectPath(task.worktreePath) === normalizeProjectPath(cwd)) ||
                (this.sourceControl?.branch && task.worktreeBranch === this.sourceControl.branch)),
          );
          if (matchedTasks.length > 0) {
            let next = this.taskBoard;
            for (const task of matchedTasks) {
              next = updateKanbanTaskStatus(next, task.id, 'done', this.now());
            }
            this.taskBoard = next;
            await this.saveTaskBoard();
          }
        }
        let settleError: string | undefined;
        if (message.payload.removeWorktree && this.host.removeWorktree) {
          try {
            await this.host.removeWorktree(cwd);
          } catch (error) {
            settleError = error instanceof Error ? error.message : String(error);
          }
        }
        await this.refreshSourceControl({
          kind: 'settle',
          ok: !settleError,
          at: this.now(),
          ...(settleError ? { message: settleError } : {}),
        });
        this.host.post({
          type: 'toast',
          payload: settleError
            ? { level: 'error', text: t('project.worktreeRemoveFailed', settleError) }
            : { level: 'info', text: t('sourceControl.prSettled') },
        });
        this.pushNow();
        return true;
      }

      case 'markUnreadRead':
        await this.markUnreadRead(message.payload);
        return true;

      case 'upsertSchedule': {
        const projectPath = message.payload.projectPath || this.host.workspacePath();
        const { rules } = upsertScheduleRule(
          this.scheduleData.rules,
          {
            ...(message.payload.id ? { id: message.payload.id } : {}),
            name: message.payload.name,
            prompt: message.payload.prompt,
            frequency: message.payload.frequency,
            backendId: message.payload.backendId,
            projectPath,
            ...(message.payload.enabled !== undefined ? { enabled: message.payload.enabled } : {}),
            ...(message.payload.scope ? { scope: message.payload.scope } : {}),
            ...(message.payload.permissionPreset ? { permissionPreset: message.payload.permissionPreset } : {}),
            ...(message.payload.timeLimitMinutes !== undefined
              ? { timeLimitMinutes: message.payload.timeLimitMinutes }
              : {}),
          },
          this.now(),
        );
        await this.saveScheduleData({ ...this.scheduleData, rules });
        this.pushNow();
        return true;
      }

      case 'toggleSchedule': {
        const rules = toggleScheduleRule(this.scheduleData.rules, message.payload.id, message.payload.enabled, this.now());
        await this.saveScheduleData({ ...this.scheduleData, rules });
        this.pushNow();
        return true;
      }

      case 'deleteSchedule': {
        this.runningRuleAborts.get(message.payload.id)?.abort();
        const rules = deleteScheduleRule(this.scheduleData.rules, message.payload.id);
        await this.saveScheduleData({ ...this.scheduleData, rules });
        this.pushNow();
        return true;
      }

      case 'runScheduleNow':
        void this.executeScheduleRule(message.payload.id, 'manual');
        return true;

      case 'cancelScheduleRun': {
        const controller = this.runningRuleAborts.get(message.payload.id);
        if (controller) {
          controller.abort();
        }
        return true;
      }

      case 'markScheduleRunRead': {
        const rules = markScheduleRunAsRead(this.scheduleData.rules, message.payload.ruleId, message.payload.runId);
        await this.saveScheduleData({ ...this.scheduleData, rules });
        this.pushNow();
        return true;
      }

      case 'upsertAgent': {
        const { stored } = upsertStoredAgent(this.agentData, message.payload, this.now(), this.host.locale());
        this.agentData = stored;
        await this.host.globalState.update(AGENTS_STORAGE_KEY, stored);
        this.pushNow();
        return true;
      }

      case 'deleteAgent': {
        const stored = deleteStoredAgent(this.agentData, message.payload.id, this.host.locale());
        this.agentData = stored;
        await this.host.globalState.update(AGENTS_STORAGE_KEY, stored);
        this.pushNow();
        return true;
      }

      case 'startAgentSession':
        await this.startAgentSession(message.payload);
        return true;

      case 'delegateToAgent':
        await this.delegateToAgent(message.payload);
        return true;

      case 'createTask': {
        if (message.payload.workflowYaml?.trim()) {
          const parsedWf = parseWorkflowYaml(message.payload.workflowYaml);
          if (!parsedWf.ok) {
            this.host.post({ type: 'toast', payload: { level: 'error', text: parsedWf.error } });
            return true;
          }
        }
        const prevIds = new Set(this.taskBoard.items.map((item) => item.id));
        const rawImages = message.payload.images;
        const imageViews: readonly ImageView[] | undefined =
          rawImages && rawImages.length > 0
            ? rawImages.map((img) => ({
                localId: img.localId,
                mediaType: img.mediaType,
                ...(img.name ? { name: img.name } : {}),
              }))
            : undefined;
        const { board, task } = createKanbanTask(
          this.taskBoard,
          { ...message.payload, ...(imageViews ? { images: imageViews } : { images: undefined }) },
          this.now(),
        );
        if (rawImages && rawImages.length > 0) {
          await this.saveTaskImages(task.id, rawImages);
        }
        this.taskBoard = board;
        const nextIds = new Set(board.items.map((item) => item.id));
        const prunedIds = [...prevIds].filter((id) => !nextIds.has(id));
        if (prunedIds.length > 0) {
          void this.deleteTaskImages(prunedIds);
        }
        await this.saveTaskBoard();
        this.pushNow();
        if (message.payload.autoStart || this.taskBoard.autoRun) {
          void this.pumpTaskQueue(
            message.payload.autoStart ? task.id : undefined,
            message.payload.autoStart ? { userInitiated: true } : undefined,
          );
        }
        return true;
      }

      case 'updateTask': {
        if (message.payload.workflowYaml?.trim()) {
          const parsedWf = parseWorkflowYaml(message.payload.workflowYaml);
          if (!parsedWf.ok) {
            this.host.post({ type: 'toast', payload: { level: 'error', text: parsedWf.error } });
            return true;
          }
        }
        const existing = this.taskBoard.items.find((item) => item.id === message.payload.id);
        if (!existing || existing.status === 'in_progress') {
          return true;
        }
        const addedImages = message.payload.images ?? [];
        const hasKeepList = message.payload.keepImageLocalIds !== undefined;
        let nextImageViews: readonly ImageView[] | undefined;

        if (hasKeepList || addedImages.length > 0) {
          const existingFull = (await this.loadTaskImages(existing.id)) ?? [];
          const keepSet = hasKeepList
            ? new Set(message.payload.keepImageLocalIds)
            : new Set(existingFull.map((img) => img.localId));
          const keptFull = existingFull.filter((img) => keepSet.has(img.localId));
          const mergedFull = [...keptFull, ...addedImages].slice(0, MAX_IMAGES);
          if (mergedFull.length > 0) {
            await this.saveTaskImages(existing.id, mergedFull);
          } else {
            await this.deleteTaskImages([existing.id]);
          }
          const keptViews = (existing.images ?? []).filter((img) => (img.localId ? keepSet.has(img.localId) : false));
          const addedViews: ImageView[] = addedImages.map((img) => ({
            localId: img.localId,
            mediaType: img.mediaType,
            ...(img.name ? { name: img.name } : {}),
          }));
          nextImageViews = [...keptViews, ...addedViews].slice(0, MAX_IMAGES);
        }

        const { board, task } = updateKanbanTask(
          this.taskBoard,
          {
            id: message.payload.id,
            ...(message.payload.title !== undefined ? { title: message.payload.title } : {}),
            prompt: message.payload.prompt,
            ...(nextImageViews !== undefined ? { images: nextImageViews } : {}),
            projectPath: message.payload.projectPath,
            backendId: message.payload.backendId,
            ...(message.payload.provider !== undefined ? { provider: message.payload.provider } : {}),
            ...(message.payload.model !== undefined ? { model: message.payload.model } : {}),
            ...(message.payload.reasoningEffort !== undefined ? { reasoningEffort: message.payload.reasoningEffort } : {}),
            ...(message.payload.agentId !== undefined ? { agentId: message.payload.agentId } : {}),
            ...(message.payload.permissionPreset !== undefined ? { permissionPreset: message.payload.permissionPreset } : {}),
            ...(message.payload.useWorktree !== undefined ? { useWorktree: message.payload.useWorktree } : {}),
            ...(message.payload.worktreeBranch !== undefined ? { worktreeBranch: message.payload.worktreeBranch } : {}),
            schedule: message.payload.schedule ?? null,
            ...(message.payload.workflowYaml !== undefined ? { workflowYaml: message.payload.workflowYaml } : {}),
          },
          this.now(),
        );
        if (!task) return true;
        this.taskBoard = board;
        await this.saveTaskBoard();
        this.pushNow();
        if (this.taskBoard.autoRun) {
          void this.pumpTaskQueue();
        }
        return true;
      }

      case 'updateTaskStatus': {
        if (this.activeTaskTracker?.taskId === message.payload.id && message.payload.status !== 'in_progress') {
          this.activeTaskTracker = undefined;
        }
        this.taskBoard = updateKanbanTaskStatus(this.taskBoard, message.payload.id, message.payload.status, this.now());
        await this.saveTaskBoard();
        this.pushNow();
        if (this.taskBoard.autoRun) {
          void this.pumpTaskQueue();
        }
        return true;
      }

      case 'reorderTask': {
        this.taskBoard = reorderKanbanTask(this.taskBoard, message.payload.id, message.payload.direction);
        await this.saveTaskBoard();
        this.pushNow();
        return true;
      }

      case 'approveTaskGate': {
        const task = this.taskBoard.items.find((item) => item.id === message.payload.taskId);
        const wf = task?.workflow;
        const gate = wf?.awaitingGate;
        if (!task || !wf || !gate) return true;
        const now = this.now();
        const feedback = message.payload.feedback?.trim() || undefined;
        const { awaitingGate: _clearedGate, ...wfBase } = wf;
        const nextSteps = wf.steps.map((s, idx) =>
          idx === gate.stepIndex
            ? {
                ...s,
                status: 'completed' as const,
                ...(feedback ? { feedback } : {}),
                completedAt: now,
              }
            : s,
        );
        const nextIdx = gate.stepIndex + 1;
        if (nextIdx >= nextSteps.length) {
          const nextWf: TaskWorkflowState = {
            ...wfBase,
            currentStepIndex: nextSteps.length - 1,
            steps: nextSteps,
          };
          this.taskBoard = updateKanbanTaskStatus(this.taskBoard, task.id, 'done', now, {
            workflow: nextWf,
          });
          await this.saveTaskBoard();
          this.pushNow();
          return true;
        }
        const nextWf: TaskWorkflowState = {
          ...wfBase,
          currentStepIndex: nextIdx,
          steps: nextSteps,
        };
        this.taskBoard = updateKanbanTaskStatus(this.taskBoard, task.id, 'todo', now, {
          workflow: nextWf,
        });
        await this.saveTaskBoard();
        this.pushNow();
        void this.pumpTaskQueue(task.id, { userInitiated: true });
        return true;
      }

      case 'rejectTaskGate': {
        const task = this.taskBoard.items.find((item) => item.id === message.payload.taskId);
        const wf = task?.workflow;
        const gate = wf?.awaitingGate;
        if (!task || !wf || !gate) return true;
        const now = this.now();
        const feedback = message.payload.feedback?.trim() || undefined;
        const { awaitingGate: _clearedGate, ...wfBase } = wf;

        if (message.payload.action === 'retry_prev') {
          let prevAgentIdx = -1;
          for (let i = gate.stepIndex - 1; i >= 0; i -= 1) {
            if (wf.steps[i]?.kind === 'agent') {
              prevAgentIdx = i;
              break;
            }
          }
          if (prevAgentIdx >= 0) {
            const nextSteps = wf.steps.map((s, idx) => {
              if (idx === prevAgentIdx) {
                return {
                  ...s,
                  status: 'pending' as const,
                  ...(feedback ? { feedback } : {}),
                };
              }
              if (idx >= gate.stepIndex) {
                return { ...s, status: 'pending' as const };
              }
              return s;
            });
            const nextWf: TaskWorkflowState = {
              ...wfBase,
              currentStepIndex: prevAgentIdx,
              steps: nextSteps,
            };
            this.taskBoard = updateKanbanTaskStatus(this.taskBoard, task.id, 'todo', now, {
              workflow: nextWf,
            });
            await this.saveTaskBoard();
            this.pushNow();
            void this.pumpTaskQueue(task.id, { userInitiated: true });
            return true;
          }
        }

        const nextSteps = wf.steps.map((s, idx) =>
          idx === gate.stepIndex
            ? {
                ...s,
                status: 'failed' as const,
                ...(feedback ? { feedback } : {}),
                completedAt: now,
              }
            : s,
        );
        const nextWf: TaskWorkflowState = {
          ...wfBase,
          steps: nextSteps,
        };
        this.taskBoard = updateKanbanTaskStatus(this.taskBoard, task.id, 'review', now, {
          workflow: nextWf,
          ...(feedback ? { summary: feedback } : {}),
        });
        await this.saveTaskBoard();
        this.pushNow();
        return true;
      }

      case 'deleteTask': {
        if (this.activeTaskTracker?.taskId === message.payload.id) {
          this.activeTaskTracker = undefined;
        }
        this.taskBoard = deleteKanbanTask(this.taskBoard, message.payload.id);
        await this.deleteTaskImages([message.payload.id]);
        await this.saveTaskBoard();
        this.pushNow();
        return true;
      }

      case 'clearDoneTasks': {
        const removedIds = this.taskBoard.items
          .filter((item) => item.status === 'done' && !isRecurringScheduledTask(item))
          .map((item) => item.id);
        this.taskBoard = clearDoneKanbanTasks(this.taskBoard);
        if (removedIds.length > 0) {
          await this.deleteTaskImages(removedIds);
        }
        await this.saveTaskBoard();
        this.pushNow();
        return true;
      }

      case 'setTaskQueueAutoRun': {
        this.taskBoard = setKanbanAutoRun(this.taskBoard, message.payload.autoRun);
        await this.saveTaskBoard();
        this.pushNow();
        if (message.payload.autoRun) {
          void this.pumpTaskQueue();
        }
        return true;
      }

      case 'runTaskNow':
        void this.pumpTaskQueue(message.payload.id, { userInitiated: true });
        return true;

      case 'startProjectSession': {
        await this.host.switchProjectAndBackend(message.payload.projectPath, message.payload.backendId);
        await this.host.openNewSessionInActive();
        this.host.post({ type: 'switchWorkbenchModule', payload: { module: 'sessions' } });
        this.host.post({ type: 'focusComposer', payload: {} });
        this.pushNow();
        return true;
      }

      case 'openProjectSession': {
        await this.host.switchProjectAndBackend(message.payload.projectPath, message.payload.backendId);
        await this.host.switchSessionInActive(message.payload.sessionId);
        await this.clearSessionUnread(message.payload.sessionId, message.payload.backendId);
        this.host.post({ type: 'switchWorkbenchModule', payload: { module: 'sessions' } });
        this.pushNow();
        return true;
      }

      case 'deleteProjectSession': {
        const backendId = message.payload.backendId ?? this.host.activeContext()?.backendId ?? 'dsh';
        const sessionId = message.payload.sessionId;
        // 先记录删除标记，避免关闭标签触发的快照同步把会话重新写回注册表
        this.markSessionDeleted(backendId, sessionId);
        await this.host.closeSessionTabs?.(backendId, sessionId);
        const key = `${backendId}:${sessionId}`;
        if (this.registry.delete(key)) this.persistRegistry();
        this.sessionPrevRunning.delete(key);
        this.pushNow();
        return true;
      }

      default:
        return false;
    }
  }

  /** 定时轮询入口（测试也可直接调用）：同时触发到期定时规则与到期的定时看板任务。 */
  async tickSchedules(): Promise<void> {
    if (this.abort.signal.aborted) return;
    const now = this.now();
    if (this.nextSessionExpirationAt !== undefined && now > this.nextSessionExpirationAt) {
      this.nextSessionExpirationAt = undefined;
      this.schedulePush();
    }
    if (!this.host.isWorkspaceTrusted()) return;
    if (!this.host.isBackgroundSchedulerActive?.()) {
      const due = findDueRules(this.scheduleData.rules, now, this.runningRuleIds);
      for (const rule of due) {
        void this.executeScheduleRule(rule.id);
      }
    }
    const dueTasks = findDueScheduledTasks(this.taskBoard, now);
    if (dueTasks.length > 0 && !activeRunningTask(this.taskBoard)) {
      // 定时触发的看板任务绝不能抢占前台正在回复的用户会话
      void this.pumpTaskQueue(dueTasks[0]!.id, { allowScheduledReRun: true, userInitiated: false });
    }
  }

  /** 立即在隔离后台会话里执行一条定时规则。 */
  async executeScheduleRule(ruleId: string, trigger: 'schedule' | 'manual' = 'schedule'): Promise<void> {
    if (this.runningRuleIds.has(ruleId)) return;
    const rule = this.scheduleData.rules.find((r) => r.id === ruleId);
    if (!rule) return;
    if (!this.host.isWorkspaceTrusted()) {
      this.host.post({
        type: 'toast',
        payload: {
          level: 'error',
          text: this.host.locale() === 'zh' ? '当前工作区未受信任，无法运行定时任务' : 'Workspace is untrusted; cannot run scheduled task',
        },
      });
      return;
    }

    const profile = this.host.profiles().find((p) => p.id === rule.backendId) ?? this.host.profiles()[0];
    if (!profile) return;

    this.runningRuleIds.add(ruleId);
    const runAbort = new AbortController();
    const onHostAbort = () => runAbort.abort();
    if (this.abort.signal.aborted) {
      runAbort.abort();
    } else {
      this.abort.signal.addEventListener('abort', onHostAbort, { once: true });
    }
    this.runningRuleAborts.set(ruleId, runAbort);

    const { rules: startedRules, run } = beginScheduleRun(this.scheduleData.rules, ruleId, this.now(), trigger);
    if (!run) {
      this.runningRuleIds.delete(ruleId);
      this.runningRuleAborts.delete(ruleId);
      this.abort.signal.removeEventListener('abort', onHostAbort);
      return;
    }
    await this.saveScheduleData({ ...this.scheduleData, rules: startedRules });
    this.pushNow();

    const resolvedPermission: 'read-only' | 'workspace-write' | 'danger-full-access' =
      rule.permissionPreset ??
      (rule.scope?.level === 'read'
        ? 'read-only'
        : rule.scope?.level === 'edit'
          ? 'workspace-write'
          : rule.scope?.level === 'commands'
            ? 'danger-full-access'
            : this.host.schedulePermission());

    try {
      const outcome = await this.host.runner.run({
        profile,
        projectPath: rule.projectPath,
        prompt: rule.prompt,
        permission: resolvedPermission,
        ...(rule.timeLimitMinutes ? { timeoutMs: rule.timeLimitMinutes * 60_000 } : {}),
        signal: runAbort.signal,
        onSessionCreated: (sessionId) => {
          this.registerHiddenSession(profile.id, sessionId, ruleId, run.id);
        },
      });

      const wasCancelled = runAbort.signal.aborted && !this.abort.signal.aborted;
      const finalStatus: 'succeeded' | 'failed' | 'cancelled' = wasCancelled ? 'cancelled' : outcome.status;
      const finishedRules = finishScheduleRun(this.scheduleData.rules, ruleId, run.id, {
        status: finalStatus,
        endedAt: this.now(),
        ...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}),
        ...(outcome.output ? { output: outcome.output } : {}),
        ...(wasCancelled
          ? { error: this.host.locale() === 'zh' ? '已手动停止运行' : 'Stopped manually' }
          : outcome.error
            ? { error: outcome.error }
            : {}),
      });
      await this.saveScheduleData({ ...this.scheduleData, rules: finishedRules });
      if (finalStatus !== 'cancelled') {
        this.host.notifyScheduledComplete?.(rule.name, finalStatus);
      }
    } catch (error) {
      const wasCancelled = runAbort.signal.aborted && !this.abort.signal.aborted;
      const finishedRules = finishScheduleRun(this.scheduleData.rules, ruleId, run.id, {
        status: wasCancelled ? 'cancelled' : 'failed',
        endedAt: this.now(),
        error: wasCancelled
          ? this.host.locale() === 'zh'
            ? '已手动停止运行'
            : 'Stopped manually'
          : error instanceof Error
            ? error.message
            : String(error),
      });
      await this.saveScheduleData({ ...this.scheduleData, rules: finishedRules });
    } finally {
      this.abort.signal.removeEventListener('abort', onHostAbort);
      this.runningRuleAborts.delete(ruleId);
      this.runningRuleIds.delete(ruleId);
      this.pushNow();
    }
  }

  private registerHiddenSession(backendId: string, sessionId: string, ruleId: string, runId: string): void {
    const scopedKey = `${backendId}:${sessionId}`;
    this.hiddenSet.add(scopedKey);
    const hiddenSessionIds = appendHiddenSessionId(this.scheduleData.hiddenSessionIds, scopedKey);
    const rules = attachRunSessionId(this.scheduleData.rules, ruleId, runId, sessionId);
    this.scheduleData = { rules, hiddenSessionIds };
    void this.host.globalState.update(SCHEDULES_STORAGE_KEY, this.scheduleData);
  }

  private async startAgentSession(payload: Extract<WebviewToHost, { type: 'startAgentSession' }>['payload']): Promise<void> {
    const agents = resolveAgentProfiles(this.agentData, this.host.locale());
    const agent = agents.find((a) => a.id === payload.agentId);
    if (!agent) return;
    const projectPath = payload.projectPath || this.host.workspacePath();
    await this.host.switchProjectAndBackend(projectPath, agent.backendId);

    const initialText = payload.initialPrompt?.trim()
      ? composeAgentPrompt(agent, payload.initialPrompt)
      : composeAgentPrompt(
          agent,
          this.host.locale() === 'zh'
            ? `请以「${agent.name}」的身份就绪，简要确认你的专长与当前可用边界，等待我的下一步指令。`
            : `Stand by as "${agent.name}", briefly confirm your specialty and active tool boundaries, and await my instructions.`,
        );

    const sessionId = await this.host.startProgrammaticSession({
      prompt: initialText,
      title: `${agent.name}`,
      ...(agent.model
        ? {
            model: {
              ...(agent.provider ? { provider: agent.provider } : {}),
              model: agent.model,
              ...(agent.reasoningEffort ? { reasoningEffort: agent.reasoningEffort } : {}),
            },
          }
        : {}),
      permissionPreset: agent.tools.permissionPreset,
    });

    if (sessionId) {
      this.recordAgentOnSession(agent.backendId, sessionId, projectPath, agent.name, agent.name);
    }
    this.host.post({ type: 'switchWorkbenchModule', payload: { module: 'sessions' } });
    this.host.post({ type: 'focusComposer', payload: {} });
    this.pushNow();
  }

  private async delegateToAgent(payload: Extract<WebviewToHost, { type: 'delegateToAgent' }>['payload']): Promise<void> {
    const agents = resolveAgentProfiles(this.agentData, this.host.locale());
    const agent = agents.find((a) => a.id === payload.agentId);
    if (!agent) return;
    const projectPath = payload.projectPath || this.host.workspacePath();

    const { board, task } = createKanbanTask(
      this.taskBoard,
      {
        prompt: payload.prompt,
        projectPath,
        backendId: agent.backendId,
        ...(agent.provider ? { provider: agent.provider } : {}),
        ...(agent.model ? { model: agent.model } : {}),
        ...(agent.reasoningEffort ? { reasoningEffort: agent.reasoningEffort } : {}),
        agentId: agent.id,
      },
      this.now(),
    );
    this.taskBoard = board;
    await this.saveTaskBoard();
    const shouldRun = payload.runImmediately !== false || this.taskBoard.autoRun;
    this.host.post({ type: 'switchWorkbenchModule', payload: { module: 'tasks' as WorkbenchModule } });
    this.pushNow();
    if (shouldRun) {
      void this.pumpTaskQueue(
        payload.runImmediately !== false ? task.id : undefined,
        payload.runImmediately !== false ? { userInitiated: true } : undefined,
      );
    }
  }

  /** 按顺序调度下一个待执行看板任务（同一时刻最多运行 1 条任务）。 */
  private async pumpTaskQueue(
    explicitTaskId?: string,
    options?: { readonly allowScheduledReRun?: boolean; readonly userInitiated?: boolean },
  ): Promise<void> {
    if (this.taskDispatching || this.abort.signal.aborted) return;
    if (activeRunningTask(this.taskBoard)) return;
    if (!this.host.isWorkspaceTrusted()) return;

    // 若前台当前会话正忙于回复用户的手动提问，只有用户主动点击运行才允许接管，后台/定时触发必须等待空闲
    const ctx = this.host.activeContext();
    if (ctx?.snapshot.session.running && !options?.userInitiated) return;

    const now = this.now();
    const allowScheduledReRun = options?.allowScheduledReRun === true;
    const target = explicitTaskId
      ? this.taskBoard.items.find(
          (t) => t.id === explicitTaskId && (t.status === 'todo' || (allowScheduledReRun && t.status !== 'in_progress')),
        )
      : nextQueuedTask(this.taskBoard, now);
    if (!target) return;

    this.taskDispatching = true;
    let activeTask = target;
    try {
      const agents = resolveAgentProfiles(this.agentData, this.host.locale());
      const activeWorkflow = target.workflow;
      const wfStepIndex = activeWorkflow ? Math.max(0, Math.min(activeWorkflow.steps.length - 1, activeWorkflow.currentStepIndex)) : -1;
      const wfStep = activeWorkflow && wfStepIndex >= 0 ? activeWorkflow.steps[wfStepIndex] : undefined;

      if (activeWorkflow && wfStep?.kind === 'gate') {
        const prevOutput = activeWorkflow.steps
          .slice(0, wfStepIndex)
          .reverse()
          .find((s) => s.kind === 'agent' && s.output)?.output;
        const pausedWf: TaskWorkflowState = {
          ...activeWorkflow,
          currentStepIndex: wfStepIndex,
          steps: activeWorkflow.steps.map((s, idx) =>
            idx === wfStepIndex ? { ...s, status: 'waiting_approval' as const, startedAt: now } : s,
          ),
          awaitingGate: {
            stepIndex: wfStepIndex,
            stepId: wfStep.id,
            stepName: wfStep.name,
            ...(wfStep.gatePrompt ? { prompt: wfStep.gatePrompt } : {}),
            ...(prevOutput ? { previousOutput: prevOutput.slice(0, 600) } : {}),
            requestedAt: now,
          },
        };
        this.taskBoard = updateKanbanTaskStatus(this.taskBoard, target.id, 'review', now, {
          workflow: pausedWf,
          unread: true,
        });
        await this.saveTaskBoard();
        this.pushNow();
        return;
      }

      const stepBackendId = wfStep?.backendId || target.backendId;
      const stepModel = wfStep?.model || target.model;
      const stepAgentId = wfStep?.agentId || target.agentId;
      const agent: AgentProfile | undefined = stepAgentId ? agents.find((a) => a.id === stepAgentId) : undefined;

      let stepPrompt = target.prompt;
      if (activeWorkflow && wfStep) {
        const stepOutputs: Record<string, string> = {};
        let prevOutput: string | undefined;
        let lastFeedback: string | undefined = wfStep.feedback;
        for (let i = 0; i < wfStepIndex; i += 1) {
          const s = activeWorkflow.steps[i]!;
          if (s.output) {
            stepOutputs[s.id] = s.output;
            prevOutput = s.output;
          }
          if (s.feedback) {
            lastFeedback = s.feedback;
          }
        }
        stepPrompt = interpolateWorkflowPrompt(wfStep.prompt || '{{task.prompt}}', {
          taskPrompt: target.prompt,
          prevOutput,
          stepOutputs,
          gateFeedback: lastFeedback,
        });
        if (wfStep.feedback && !wfStep.prompt?.includes('{{gate.feedback}}')) {
          stepPrompt = `${stepPrompt}\n\n[Revision Feedback]\n${wfStep.feedback}`;
        }
      }
      const fullPrompt = agent ? composeAgentPrompt(agent, stepPrompt) : stepPrompt;
      const resolvedPermission =
        normalizeTaskPermissionPreset(wfStep?.permissionPreset || target.permissionPreset) ?? agent?.tools.permissionPreset;

      let preloadedImages: readonly PromptImage[] | undefined;
      if (isRecurringScheduledTask(target)) {
        // 周期定时任务：原定时计划卡片留在「待执行」并推进下次 scheduledAt，派生独立的执行记录卡片进入执行流转
        const prevIds = new Set(this.taskBoard.items.map((item) => item.id));
        const spawned = spawnScheduledTaskRun(this.taskBoard, target.id, now);
        if (!spawned.run) return;
        this.taskBoard = spawned.board;
        activeTask = spawned.run;
        const nextIds = new Set(spawned.board.items.map((item) => item.id));
        const prunedIds = [...prevIds].filter((id) => !nextIds.has(id));
        if (prunedIds.length > 0) {
          void this.deleteTaskImages(prunedIds);
        }
        if (target.images?.length) {
          preloadedImages = await this.loadTaskImages(target.id);
          if (preloadedImages && preloadedImages.length > 0) {
            await this.saveTaskImages(activeTask.id, preloadedImages);
          }
        }
      } else {
        if (target.schedule) {
          this.taskBoard = markScheduledTaskTriggered(this.taskBoard, target.id, now);
        }
        this.taskBoard = updateKanbanTaskStatus(this.taskBoard, target.id, 'in_progress', now);
      }
      await this.saveTaskBoard();
      this.pushNow();

      let executionProjectPath = activeTask.projectPath;
      let resolvedWorktreePath = activeTask.worktreePath;
      let resolvedWorktreeBranch = activeTask.worktreeBranch;
      if (activeTask.useWorktree && !resolvedWorktreePath && this.host.prepareTaskWorktree) {
        const wt = await this.host.prepareTaskWorktree(activeTask.projectPath, activeTask.worktreeBranch);
        resolvedWorktreePath = wt.worktreePath;
        resolvedWorktreeBranch = wt.branch;
        executionProjectPath = wt.worktreePath;
        this.taskBoard = updateKanbanTaskStatus(this.taskBoard, activeTask.id, 'in_progress', now, {
          worktreePath: wt.worktreePath,
          worktreeBranch: wt.branch,
        });
        await this.saveTaskBoard();
        this.pushNow();
      } else if (resolvedWorktreePath) {
        executionProjectPath = resolvedWorktreePath;
      }

      await this.host.switchProjectAndBackend(executionProjectPath, stepBackendId);
      const taskImages = preloadedImages ?? (activeTask.images?.length ? await this.loadTaskImages(activeTask.id) : undefined);
      const runningWorkflow: TaskWorkflowState | undefined = activeTask.workflow && wfStep
        ? (() => {
            const { awaitingGate: _clearedGate, ...wfBase } = activeTask.workflow;
            return {
              ...wfBase,
              currentStepIndex: wfStepIndex,
              steps: activeTask.workflow.steps.map((s, idx) =>
                idx === wfStepIndex ? { ...s, status: 'running' as const, startedAt: now } : s,
              ),
            };
          })()
        : undefined;
      if (runningWorkflow) {
        this.taskBoard = updateKanbanTaskStatus(this.taskBoard, activeTask.id, 'in_progress', now, {
          workflow: runningWorkflow,
        });
        await this.saveTaskBoard();
        this.pushNow();
      }
      const sessionId = await this.host.startProgrammaticSession({
        prompt: fullPrompt,
        ...(taskImages && taskImages.length > 0 ? { images: taskImages } : {}),
        title: wfStep ? `${activeTask.title} · ${wfStep.name}` : activeTask.title,
        ...(stepModel
          ? {
              model: {
                ...(activeTask.provider && !wfStep?.model ? { provider: activeTask.provider } : {}),
                model: stepModel,
                ...(activeTask.reasoningEffort ? { reasoningEffort: activeTask.reasoningEffort } : {}),
              },
            }
          : {}),
        ...(resolvedPermission ? { permissionPreset: resolvedPermission } : {}),
        skipPermissionConfirm: true,
      });

      if (!sessionId) {
        const errText =
          this.host.locale() === 'zh'
            ? '无法创建任务会话，请检查底层代理是否已安装并就绪'
            : 'Failed to start task session; check if the harness backend is installed and ready';
        this.taskBoard = updateKanbanTaskStatus(this.taskBoard, activeTask.id, 'todo', this.now(), { error: errText });
        this.taskBoard = setKanbanAutoRun(this.taskBoard, false);
        await this.saveTaskBoard();
        this.host.post({ type: 'toast', payload: { level: 'error', text: errText } });
        this.pushNow();
        return;
      }

      if (agent) {
        this.recordAgentOnSession(stepBackendId, sessionId, executionProjectPath, activeTask.title, agent.name);
      }
      const latest = this.taskBoard.items.find((t) => t.id === activeTask.id);
      if (latest) {
        const nextStatus = latest.status === 'in_progress' ? 'in_progress' : latest.status;
        this.taskBoard = updateKanbanTaskStatus(this.taskBoard, activeTask.id, nextStatus, this.now(), {
          sessionId,
          ...(resolvedWorktreePath ? { worktreePath: resolvedWorktreePath } : {}),
          ...(resolvedWorktreeBranch ? { worktreeBranch: resolvedWorktreeBranch } : {}),
        });
        if (nextStatus === 'in_progress') {
          this.activeTaskTracker = { taskId: activeTask.id, sessionId, sawRunning: false };
        }
        await this.saveTaskBoard();
        this.pushNow();
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.taskBoard = updateKanbanTaskStatus(this.taskBoard, activeTask.id, 'todo', this.now(), { error: msg });
      this.taskBoard = setKanbanAutoRun(this.taskBoard, false);
      await this.saveTaskBoard();
      this.pushNow();
    } finally {
      this.taskDispatching = false;
    }
  }

  private async settleRunningTask(
    taskId: string,
    sessionId: string,
    aborted: boolean,
    backendId?: string,
  ): Promise<void> {
    const ctx = backendId ? this.contextFor(backendId) : this.host.activeContext();
    const summary = ctx?.latestAssistantText(sessionId)?.slice(0, 500);
    const existingTask = this.taskBoard.items.find((t) => t.id === taskId);
    const wf = existingTask?.workflow;
    if (aborted) {
      const abortedNote = this.host.locale() === 'zh' ? '执行已中止，顺序队列已暂停' : 'Execution stopped; sequential queue paused';
      let resetWf: TaskWorkflowState | undefined;
      if (wf && wf.steps.length > 0) {
        const { awaitingGate: _clearedGate, ...wfBase } = wf;
        const idx = Math.max(0, Math.min(wf.steps.length - 1, wf.currentStepIndex));
        resetWf = {
          ...wfBase,
          steps: wf.steps.map((s, i) =>
            i === idx && s.status === 'running' ? { ...s, status: 'pending' as const } : s,
          ),
        };
      }
      this.taskBoard = updateKanbanTaskStatus(this.taskBoard, taskId, 'todo', this.now(), {
        sessionId,
        error: abortedNote,
        ...(resetWf ? { workflow: resetWf } : {}),
      });
      this.taskBoard = setKanbanAutoRun(this.taskBoard, false);
      await this.saveTaskBoard();
      this.pushNow();
      return;
    }

    if (wf && wf.steps.length > 0) {
      const { awaitingGate: _clearedGate, ...wfBase } = wf;
      const now = this.now();
      const idx = Math.max(0, Math.min(wf.steps.length - 1, wf.currentStepIndex));
      const fullOutput = ctx?.latestAssistantText(sessionId)?.slice(0, 6_000) ?? summary;
      const completedSteps = wf.steps.map((s, i) =>
        i === idx
          ? {
              ...s,
              status: 'completed' as const,
              sessionId,
              ...(fullOutput ? { output: fullOutput } : {}),
              completedAt: now,
            }
          : s,
      );
      const nextIdx = idx + 1;
      const nextStep = completedSteps[nextIdx];

      if (nextStep?.kind === 'gate') {
        const gatedSteps = completedSteps.map((s, i) =>
          i === nextIdx ? { ...s, status: 'waiting_approval' as const, startedAt: now } : s,
        );
        const nextWf: TaskWorkflowState = {
          ...wfBase,
          currentStepIndex: nextIdx,
          steps: gatedSteps,
          awaitingGate: {
            stepIndex: nextIdx,
            stepId: nextStep.id,
            stepName: nextStep.name,
            ...(nextStep.gatePrompt ? { prompt: nextStep.gatePrompt } : {}),
            ...(summary ? { previousOutput: summary } : {}),
            requestedAt: now,
          },
        };
        this.taskBoard = updateKanbanTaskStatus(this.taskBoard, taskId, 'review', now, {
          sessionId,
          ...(summary ? { summary } : {}),
          workflow: nextWf,
          unread: true,
        });
        await this.saveTaskBoard();
        this.pushNow();
        this.host.post({
          type: 'toast',
          payload: {
            level: 'info',
            text:
              this.host.locale() === 'zh'
                ? `工作流「${existingTask.title}」已到达人工门禁：${nextStep.name}`
                : `Workflow "${existingTask.title}" is waiting for manual gate: ${nextStep.name}`,
          },
        });
        if (this.taskBoard.autoRun) {
          await this.pumpTaskQueue();
        }
        return;
      }

      if (nextStep?.kind === 'agent') {
        const nextWf: TaskWorkflowState = {
          ...wfBase,
          currentStepIndex: nextIdx,
          steps: completedSteps,
        };
        this.taskBoard = updateKanbanTaskStatus(this.taskBoard, taskId, 'todo', now, {
          sessionId,
          ...(summary ? { summary } : {}),
          workflow: nextWf,
        });
        await this.saveTaskBoard();
        this.pushNow();
        await this.pumpTaskQueue(taskId);
        return;
      }

      const doneWf: TaskWorkflowState = {
        ...wfBase,
        currentStepIndex: idx,
        steps: completedSteps,
      };
      this.taskBoard = updateKanbanTaskStatus(this.taskBoard, taskId, 'review', now, {
        sessionId,
        ...(summary ? { summary } : {}),
        workflow: doneWf,
        unread: true,
      });
      await this.saveTaskBoard();
      this.pushNow();
      if (this.taskBoard.autoRun) {
        await this.pumpTaskQueue();
      }
      return;
    }

    this.taskBoard = updateKanbanTaskStatus(this.taskBoard, taskId, 'review', this.now(), {
      sessionId,
      ...(summary ? { summary } : {}),
      unread: true,
    });
    await this.saveTaskBoard();
    this.pushNow();

    if (this.taskBoard.autoRun) {
      await this.pumpTaskQueue();
    }
  }

  private async markUnreadRead(payload: { readonly id?: string; readonly all?: boolean }): Promise<void> {
    if (payload.all || !payload.id) {
      const rules = markScheduleRunAsRead(this.scheduleData.rules);
      await this.saveScheduleData({ ...this.scheduleData, rules });
      this.taskBoard = markKanbanTaskRead(this.taskBoard);
      await this.saveTaskBoard();
      for (const [k, v] of this.registry) {
        if (v.unread) {
          const { unread: _u, unreadSummary: _s, ...rest } = v;
          this.registry.set(k, rest);
        }
      }
      this.persistRegistry();
      this.pushNow();
      return;
    }

    const id = payload.id;
    if (id.startsWith('sched-run:')) {
      const [, ruleId, runId] = id.split(':');
      const rules = markScheduleRunAsRead(this.scheduleData.rules, ruleId, runId);
      await this.saveScheduleData({ ...this.scheduleData, rules });
    } else if (id.startsWith('task:')) {
      const taskId = id.slice('task:'.length);
      this.taskBoard = markKanbanTaskRead(this.taskBoard, taskId);
      await this.saveTaskBoard();
    } else if (id.startsWith('session:')) {
      const restKey = id.slice('session:'.length);
      const entry = this.registry.get(restKey);
      if (entry?.unread) {
        const { unread: _u, unreadSummary: _s, ...rest } = entry;
        this.registry.set(restKey, rest);
        this.persistRegistry();
      }
    }
    this.pushNow();
  }

  private async clearSessionUnread(sessionId: string, backendId?: string): Promise<void> {
    let changed = false;
    for (const [key, entry] of this.registry) {
      if (entry.id === sessionId && (!backendId || entry.backendId === backendId) && entry.unread) {
        const { unread: _u, unreadSummary: _s, ...rest } = entry;
        this.registry.set(key, rest);
        changed = true;
      }
    }
    if (changed) this.persistRegistry();
  }

  private recordAgentOnSession(backendId: string, sessionId: string, projectPath: string, title: string, agentName: string): void {
    const resolvedPath =
      resolveEnclosingProjectPath(projectPath, this.knownProjectPaths()) ??
      (normalizeProjectPath(projectPath) || projectPath);
    const key = `${backendId}:${sessionId}`;
    const existing = this.registry.get(key);
    this.registry.set(key, {
      id: sessionId,
      title: existing?.title || title,
      projectPath: resolvedPath,
      backendId,
      updatedAt: this.now(),
      createdAt: existing?.createdAt ?? this.now(),
      ...(existing?.unread ? { unread: true } : {}),
      ...(existing?.unreadSummary ? { unreadSummary: existing.unreadSummary } : {}),
      ...(existing?.model ? { model: existing.model } : {}),
      ...(existing?.branch ? { branch: existing.branch } : {}),
      agentName,
    });
    this.persistRegistry();
  }

  private syncRegistryFromContext(ctx: ActiveControllerContext): void {
    const knownPaths = this.knownProjectPaths();
    const currentProject = resolveEnclosingProjectPath(ctx.workspacePath, knownPaths);
    let dirty = false;
    const upsert = (id: string, title: string, projectPath: string, backendId: string, updatedAt: number) => {
      if (this.isHiddenSession(id, backendId) || this.isDeletedSession(backendId, id) || !projectPath) return;
      const key = `${backendId}:${id}`;
      const prev = this.registry.get(key);
      if (!prev || prev.title !== title || prev.projectPath !== projectPath || Math.abs(prev.updatedAt - updatedAt) > 1_000) {
        this.registry.set(key, {
          id,
          title,
          projectPath,
          backendId,
          updatedAt,
          createdAt: prev?.createdAt ?? (updatedAt > 0 ? updatedAt : this.now()),
          ...(prev?.unread ? { unread: true } : {}),
          ...(prev?.unreadSummary ? { unreadSummary: prev.unreadSummary } : {}),
          ...(prev?.agentName ? { agentName: prev.agentName } : {}),
          ...(prev?.model ? { model: prev.model } : {}),
          ...(prev?.branch ? { branch: prev.branch } : {}),
        });
        dirty = true;
      }
    };

    const explicitCwdIds = new Set<string>();
    for (const s of ctx.crossProjectSessions) {
      const explicitCwd = s.cwd.trim();
      if (explicitCwd) {
        explicitCwdIds.add(s.id);
        const targetProject = resolveEnclosingProjectPath(explicitCwd, knownPaths);
        if (!targetProject) continue;
        upsert(s.id, s.title, targetProject, ctx.backendId, s.updatedAt);
      } else {
        const prev = this.registry.get(`${ctx.backendId}:${s.id}`);
        const prevResolved = prev ? resolveEnclosingProjectPath(prev.projectPath, knownPaths) : undefined;
        const targetProject = prevResolved ?? currentProject;
        if (targetProject) upsert(s.id, s.title, targetProject, ctx.backendId, s.updatedAt);
      }
    }

    for (const s of ctx.snapshot.sessions) {
      if (explicitCwdIds.has(s.id)) continue;
      const prev = this.registry.get(`${ctx.backendId}:${s.id}`);
      const prevResolved = prev ? resolveEnclosingProjectPath(prev.projectPath, knownPaths) : undefined;
      const targetProject = prevResolved ?? currentProject;
      if (targetProject) upsert(s.id, s.title, targetProject, ctx.backendId, s.updatedAt);
    }

    // 当前打开的会话能拿到正在使用的模型与当前分支：记到注册表里，供会话列表逐条展示
    const activeSessionId = ctx.snapshot.session.id;
    const currentModel = ctx.snapshot.models.current;
    if (activeSessionId) {
      const key = `${ctx.backendId}:${activeSessionId}`;
      const rec = this.registry.get(key);
      if (rec) {
        let nextRec = rec;
        if (currentModel) {
          const option = ctx.snapshot.models.options.find(
            (o) => o.provider === currentModel.provider && o.model === currentModel.model,
          );
          const modelLabel = option?.name ?? currentModel.model;
          if (modelLabel && nextRec.model !== modelLabel) {
            nextRec = { ...nextRec, model: modelLabel };
          }
        }
        const activeBranch =
          this.sourceControl?.available && this.sourceControl.branch && rec.projectPath === currentProject
            ? this.sourceControl.branch
            : undefined;
        if (activeBranch && nextRec.branch !== activeBranch) {
          nextRec = { ...nextRec, branch: activeBranch };
        }
        if (nextRec !== rec) {
          this.registry.set(key, nextRec);
          dirty = true;
        }
      }
    }

    if (this.registry.size > MAX_REGISTRY_SESSIONS) {
      const sorted = [...this.registry.entries()].sort((a, b) => b[1].updatedAt - a[1].updatedAt).slice(0, MAX_REGISTRY_SESSIONS);
      this.registry = new Map(sorted);
      dirty = true;
    }
    if (dirty) this.persistRegistry();
  }

  private buildSessionGroups(contexts: readonly ActiveControllerContext[]): ProjectSessionGroup[] {
    const currentPath = normalizeProjectPath(this.host.workspacePath()) || this.host.workspacePath();
    const projects = this.host.projects();
    const profiles = this.host.profiles();
    const backendNameOf = (id: string) => profiles.find((p) => p.id === id)?.name ?? id;

    const liveMap = new Map<string, { running: boolean; needsAttention?: boolean; title?: string; updatedAt?: number }>();
    for (const ctx of contexts) {
      for (const s of ctx.snapshot.sessions) {
        liveMap.set(`${ctx.backendId}:${s.id}`, {
          running: s.running,
          ...(s.needsAttention ? { needsAttention: true } : {}),
          title: s.title,
          updatedAt: s.updatedAt,
        });
      }
      for (const s of ctx.crossProjectSessions) {
        const key = `${ctx.backendId}:${s.id}`;
        if (!liveMap.has(key)) {
          liveMap.set(key, {
            running: s.running,
            ...(s.needsAttention ? { needsAttention: true } : {}),
            title: s.title,
            updatedAt: s.updatedAt,
          });
        }
      }
    }

    const knownPaths = this.knownProjectPaths();
    const grouped = new Map<string, GroupedSessionItem[]>();
    /** 会话首次创建时间：列表顺序只看它，运行中的活动更新不再引起重排。 */
    const createdAtByKey = new Map<string, number>();
    for (const path of knownPaths) {
      if (path && !grouped.has(path)) grouped.set(path, []);
    }

    const expirationDays = normalizeSessionExpirationDays(
      this.host.sessionExpirationDays?.() ?? DEFAULT_SESSION_EXPIRATION_DAYS,
    );
    const now = this.now();
    const activeKeys = new Set<string>(this.host.activeSessionKeys?.() ?? []);
    for (const ctx of contexts) {
      const sid = ctx.snapshot.session.id;
      if (sid) activeKeys.add(`${ctx.backendId}:${sid}`);
    }
    let nextExpireAt: number | undefined;

    for (const [key, rec] of this.registry) {
      if (this.isHiddenSession(rec.id, rec.backendId) || this.isDeletedSession(rec.backendId, rec.id)) continue;
      const targetProject = resolveEnclosingProjectPath(rec.projectPath, knownPaths);
      if (!targetProject) continue;
      const live = liveMap.get(key);
      const effectiveUpdatedAt = live?.updatedAt ?? rec.updatedAt;
      const running = live?.running ?? false;
      const needsAttention = live?.needsAttention;
      const keep = activeKeys.has(key);
      if (
        isSessionExpired(
          {
            updatedAt: effectiveUpdatedAt,
            running,
            ...(needsAttention ? { needsAttention: true } : {}),
          },
          expirationDays,
          now,
          keep ? { keep: true } : undefined,
        )
      ) {
        continue;
      }
      if (
        !keep &&
        !running &&
        !needsAttention &&
        expirationDays > 0 &&
        Number.isFinite(effectiveUpdatedAt) &&
        effectiveUpdatedAt > 0
      ) {
        const expiresAt = effectiveUpdatedAt + expirationDays * SESSION_EXPIRATION_DAY_MS;
        nextExpireAt = nextExpireAt === undefined ? expiresAt : Math.min(nextExpireAt, expiresAt);
      }
      createdAtByKey.set(key, rec.createdAt);
      const branch =
        rec.branch ??
        (targetProject === currentPath && this.sourceControl?.available ? this.sourceControl.branch : undefined);
      grouped.get(targetProject)!.push({
        id: rec.id,
        title: live?.title || rec.title,
        projectPath: targetProject,
        backendId: rec.backendId,
        backendName: backendNameOf(rec.backendId),
        updatedAt: effectiveUpdatedAt,
        running,
        ...(needsAttention ? { needsAttention: true } : {}),
        ...(rec.unread ? { unread: true } : {}),
        ...(rec.agentName ? { agentName: rec.agentName } : {}),
        ...(rec.model ? { model: rec.model } : {}),
        ...(branch ? { branch } : {}),
      });
    }
    this.nextSessionExpirationAt = nextExpireAt;

    const recentMap = new Map<string, { readonly name: string; readonly lastOpenedAt: number }>();
    for (const p of projects.recent) {
      const norm = normalizeProjectPath(p.path);
      if (!norm) continue;
      const existing = recentMap.get(norm);
      if (!existing || p.lastOpenedAt > existing.lastOpenedAt) {
        recentMap.set(norm, { name: p.name, lastOpenedAt: p.lastOpenedAt });
      }
    }

    const baseEntries: { readonly projectPath: string; readonly baseName: string }[] = [];
    for (const projectPath of grouped.keys()) {
      const baseName = recentMap.get(projectPath)?.name ?? (projectBaseName(projectPath) || projectPath);
      baseEntries.push({ projectPath, baseName });
    }
    const disambiguatedNames = disambiguateProjectNames(baseEntries);

    const result: ProjectSessionGroup[] = [];
    for (const [projectPath, sessions] of grouped) {
      const keyOf = (s: GroupedSessionItem) => `${s.backendId}:${s.id}`;
      sessions.sort((a, b) => (createdAtByKey.get(keyOf(b)) ?? 0) - (createdAtByKey.get(keyOf(a)) ?? 0));
      result.push({
        projectPath,
        projectName: disambiguatedNames.get(projectPath) ?? (projectBaseName(projectPath) || projectPath),
        isCurrent: projectPath === currentPath,
        sessions,
      });
    }

    const newestCreatedAt = (group: ProjectSessionGroup): number => {
      let max = 0;
      for (const s of group.sessions) {
        max = Math.max(max, createdAtByKey.get(`${s.backendId}:${s.id}`) ?? 0);
      }
      return max;
    };
    result.sort((a, b) => {
      if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
      // 项目分组同样只看会话创建时间与项目打开时间，避免会话活动导致整组来回跳动
      const aActivity = Math.max(newestCreatedAt(a), recentMap.get(a.projectPath)?.lastOpenedAt ?? 0);
      const bActivity = Math.max(newestCreatedAt(b), recentMap.get(b.projectPath)?.lastOpenedAt ?? 0);
      if (aActivity !== bActivity) return bActivity - aActivity;
      const byName = a.projectName.localeCompare(b.projectName);
      if (byName !== 0) return byName;
      return a.projectPath.localeCompare(b.projectPath);
    });
    return result;
  }

  private buildOverview(
    activeCtx: ActiveControllerContext | undefined,
    contexts: readonly ActiveControllerContext[],
    sessionGroups: readonly ProjectSessionGroup[],
  ): WorkbenchOverview {
    const zh = this.host.locale() === 'zh';
    const profiles = this.host.profiles();
    const backendNameOf = (id: string) => profiles.find((p) => p.id === id)?.name ?? id;

    // 1. 等我（waiting）：所有保活底层当前会话的审批/提问/计划确认 + 其他会话里的待处理请求 + 看板「待验收」任务
    const waiting: OverviewWaitingItem[] = [];
    const seenAttentionSessions = new Set<string>();
    const seenInteractionIds = new Set<string>();
    const orderedContexts = activeCtx
      ? [activeCtx, ...contexts.filter((c) => c.backendId !== activeCtx.backendId)]
      : contexts;
    for (const ctx of orderedContexts) {
      const currentSessionId = ctx.snapshot.session.id;
      const projectName = basename(ctx.workspacePath) || ctx.workspacePath;
      const lastAssistantText = currentSessionId ? ctx.latestAssistantText(currentSessionId)?.slice(0, 600) : undefined;
      const askedAt = ctx.snapshot.session.runningSince ?? this.now();
      for (const inter of ctx.snapshot.interactions) {
        const dedupeKey = `${ctx.backendId}:${inter.id}`;
        if (seenInteractionIds.has(dedupeKey)) continue;
        seenInteractionIds.add(dedupeKey);
        if (currentSessionId) seenAttentionSessions.add(`${ctx.backendId}:${currentSessionId}`);
        if (inter.kind === 'approval') {
          const subjectLower = (inter.subject ?? '').toLowerCase();
          const toolLower = inter.toolName.toLowerCase();
          const isDestructive =
            /\b(?:rm\s+-rf|git\s+reset\s+--hard|git\s+push\s+(?:-f|--force)|drop\s+table|truncate\s+table|mkfs|dd\s+if=)\b/u.test(
              subjectLower,
            );
          const isSafe =
            !isDestructive &&
            (inter.subjectKind === 'file' ||
              /\b(?:read|view|list|glob|grep|search|find|ls|cat|stat|inspect)\b/u.test(toolLower));
          const risk: 'safe' | 'risky' | 'destructive' = isDestructive ? 'destructive' : isSafe ? 'safe' : 'risky';
          waiting.push({
            id: `inter:${ctx.backendId}:${inter.id}`,
            kind: 'interaction',
            title: `${inter.toolName}${inter.subject ? ` · ${inter.subject}` : ''}`,
            subtitle: inter.reason,
            projectName,
            backendName: ctx.backendName,
            ...(currentSessionId ? { sessionId: currentSessionId } : {}),
            projectPath: ctx.workspacePath,
            backendId: ctx.backendId,
            askedAt,
            interaction: inter,
            ...(lastAssistantText ? { lastAssistantText } : {}),
            risk,
          });
        } else {
          const firstQ = inter.questions[0];
          const isPlan = firstQ?.intent?.kind === 'plan-review';
          waiting.push({
            id: `inter:${ctx.backendId}:${inter.id}`,
            kind: 'interaction',
            title: isPlan ? (zh ? '计划待审阅确认' : 'Plan ready for review') : (firstQ?.header || (zh ? '智能体提问' : 'Agent question')),
            subtitle: firstQ?.question ?? '',
            projectName,
            backendName: ctx.backendName,
            ...(currentSessionId ? { sessionId: currentSessionId } : {}),
            projectPath: ctx.workspacePath,
            backendId: ctx.backendId,
            askedAt,
            interaction: inter,
            ...(lastAssistantText ? { lastAssistantText } : {}),
          });
        }
      }
    }

    for (const group of sessionGroups) {
      for (const s of group.sessions) {
        if (s.needsAttention && !seenAttentionSessions.has(`${s.backendId}:${s.id}`)) {
          waiting.push({
            id: `attn:${s.backendId}:${s.id}`,
            kind: 'interaction',
            title: s.title,
            subtitle: zh ? '有等待处理的审批或提问' : 'Pending approval or question',
            projectName: group.projectName,
            backendName: s.backendName,
            sessionId: s.id,
            projectPath: s.projectPath,
            backendId: s.backendId,
            askedAt: s.updatedAt,
          });
        }
      }
    }

    for (const task of this.taskBoard.items) {
      if (task.status === 'in_progress' && task.workflow?.awaitingGate) {
        waiting.push({
          id: `gate:${task.id}`,
          kind: 'task-gate',
          title: `${task.title} · ${task.workflow.awaitingGate.stepName}`,
          subtitle:
            task.workflow.awaitingGate.prompt ||
            (zh ? '工作流到达人工门控节点，等待你的审批' : 'Workflow reached a human gate awaiting your approval'),
          projectName: task.projectName,
          backendName: backendNameOf(task.backendId),
          ...(task.sessionId ? { sessionId: task.sessionId } : {}),
          projectPath: task.projectPath,
          backendId: task.backendId,
          taskId: task.id,
          askedAt: task.workflow.awaitingGate.requestedAt,
        });
      } else if (task.status === 'review') {
        waiting.push({
          id: `review:${task.id}`,
          kind: 'task-review',
          title: task.title,
          subtitle: task.summary ? firstLineText(task.summary) : zh ? '任务执行完成，等待验收' : 'Task completed, awaiting review',
          projectName: task.projectName,
          backendName: backendNameOf(task.backendId),
          ...(task.sessionId ? { sessionId: task.sessionId } : {}),
          projectPath: task.projectPath,
          backendId: task.backendId,
          taskId: task.id,
          askedAt: task.completedAt ?? task.createdAt,
        });
      }
    }

    // 2. 待办（todos）：当前/后台保活会话 todo_write 未完成项 + 看板「待执行」任务
    const todos: OverviewTodoItem[] = [];
    for (const ctx of orderedContexts) {
      if (!ctx.snapshot.session.todos) continue;
      ctx.snapshot.session.todos.forEach((todo, idx) => {
        if (todo.status === 'pending' || todo.status === 'in_progress') {
          todos.push({
            id: `agent-todo:${ctx.backendId}:${ctx.snapshot.session.id ?? 'draft'}:${idx}`,
            kind: 'agent-todo',
            content: todo.content,
            status: todo.status,
            contextLabel: ctx.snapshot.session.title,
            ...(ctx.snapshot.session.id ? { sessionId: ctx.snapshot.session.id } : {}),
            projectPath: ctx.workspacePath,
            backendId: ctx.backendId,
          });
        }
      });
    }
    for (const task of this.taskBoard.items) {
      if (task.status === 'todo') {
        todos.push({
          id: `kanban-todo:${task.id}`,
          kind: 'kanban-todo',
          content: task.title,
          status: 'pending',
          contextLabel: `${task.projectName} · ${backendNameOf(task.backendId)}`,
          projectPath: task.projectPath,
          backendId: task.backendId,
          taskId: task.id,
        });
      }
    }

    // 3. 在跑（running）：执行中的看板任务 + 执行中的定时规则 + 其他运行中会话
    const running: OverviewRunningItem[] = [];
    const runningTaskSessionIds = new Set<string>();
    for (const task of this.taskBoard.items) {
      if (task.status === 'in_progress') {
        if (task.sessionId) runningTaskSessionIds.add(`${task.backendId}:${task.sessionId}`);
        const wfSteps = task.workflow?.steps;
        const doneSteps = wfSteps ? wfSteps.filter((st) => st.status === 'completed' || st.status === 'skipped').length : undefined;
        const totalSteps = wfSteps ? wfSteps.length : undefined;
        const activeStep = wfSteps?.find((st) => st.status === 'running' || st.status === 'waiting_approval')?.name;
        running.push({
          id: `run-task:${task.id}`,
          kind: 'task',
          title: task.title,
          backendName: backendNameOf(task.backendId),
          projectName: task.projectName,
          ...(task.startedAt ? { startedAt: task.startedAt } : {}),
          ...(task.sessionId ? { sessionId: task.sessionId } : {}),
          projectPath: task.projectPath,
          backendId: task.backendId,
          taskId: task.id,
          ...(activeStep ? { step: activeStep } : {}),
          ...(doneSteps !== undefined ? { doneSteps } : {}),
          ...(totalSteps !== undefined ? { totalSteps } : {}),
        });
      }
    }

    for (const rule of this.scheduleData.rules) {
      if (rule.lastStatus === 'running' || this.runningRuleIds.has(rule.id)) {
        const activeRun = rule.runs.find((r) => r.status === 'running');
        running.push({
          id: `run-sched:${rule.id}`,
          kind: 'schedule',
          title: rule.name,
          backendName: backendNameOf(rule.backendId),
          projectName: basename(rule.projectPath) || rule.projectPath,
          ...(activeRun?.startedAt ? { startedAt: activeRun.startedAt } : {}),
          projectPath: rule.projectPath,
          backendId: rule.backendId,
          ruleId: rule.id,
        });
      }
    }

    const runningSinceMap = new Map<string, number>();
    const runningTodosMap = new Map<string, { readonly step?: string; readonly done: number; readonly total: number }>();
    for (const ctx of orderedContexts) {
      const sid = ctx.snapshot.session.id;
      if (!sid) continue;
      const key = `${ctx.backendId}:${sid}`;
      if (ctx.snapshot.session.runningSince) {
        runningSinceMap.set(key, ctx.snapshot.session.runningSince);
      }
      const list = ctx.snapshot.session.todos;
      if (list && list.length > 0) {
        const done = list.filter((td) => td.status === 'completed').length;
        const activeTodo = list.find((td) => td.status === 'in_progress')?.content;
        runningTodosMap.set(key, {
          ...(activeTodo ? { step: activeTodo } : {}),
          done,
          total: list.length,
        });
      }
    }

    for (const group of sessionGroups) {
      for (const s of group.sessions) {
        if (s.running && !runningTaskSessionIds.has(`${s.backendId}:${s.id}`)) {
          const key = `${s.backendId}:${s.id}`;
          const startedAt = runningSinceMap.get(key);
          const progress = runningTodosMap.get(key);
          running.push({
            id: `run-sess:${s.backendId}:${s.id}`,
            kind: 'session',
            title: s.title,
            backendName: s.backendName,
            projectName: group.projectName,
            ...(startedAt !== undefined ? { startedAt } : {}),
            sessionId: s.id,
            projectPath: s.projectPath,
            backendId: s.backendId,
            ...(progress?.step ? { step: progress.step } : {}),
            ...(progress ? { doneSteps: progress.done, totalSteps: progress.total } : {}),
          });
        }
      }
    }

    // 4. 接下来（upcoming）：已启用的定时规则 + 排队中或带定时的看板任务
    const upcoming: OverviewUpcomingItem[] = [];
    const queuedTasks = this.taskBoard.items.filter((t) => t.status === 'todo' || t.scheduledAt !== undefined);
    queuedTasks.forEach((task, index) => {
      upcoming.push({
        id: `up-task:${task.id}`,
        kind: 'queued-task',
        title: task.title,
        backendName: backendNameOf(task.backendId),
        projectName: task.projectName,
        ...(task.scheduledAt !== undefined ? { nextRunAt: task.scheduledAt } : { queuePosition: index + 1 }),
        taskId: task.id,
      });
    });

    const upcomingRules = this.scheduleData.rules
      .filter((r) => r.enabled && r.nextRunAt !== undefined && !this.runningRuleIds.has(r.id))
      .sort((a, b) => (a.nextRunAt ?? 0) - (b.nextRunAt ?? 0));
    for (const rule of upcomingRules) {
      upcoming.push({
        id: `up-sched:${rule.id}`,
        kind: 'schedule',
        title: rule.name,
        backendName: backendNameOf(rule.backendId),
        projectName: basename(rule.projectPath) || rule.projectPath,
        ...(rule.nextRunAt !== undefined ? { nextRunAt: rule.nextRunAt } : {}),
        ruleId: rule.id,
      });
    }

    // 5. 未读（unread）：未读定时运行结果 + 未读待验收任务 + 未读后台完成会话（按时间倒序）
    const unread: OverviewUnreadItem[] = [];
    for (const rule of this.scheduleData.rules) {
      for (const run of rule.runs) {
        if (!run.unread) continue;
        const summaryText =
          run.status === 'failed'
            ? run.error || (zh ? '定时任务执行失败' : 'Scheduled run failed')
            : firstLineText(run.output || (zh ? '已完成执行' : 'Run completed'));
        unread.push({
          id: `sched-run:${rule.id}:${run.id}`,
          kind: 'schedule-run',
          title: rule.name,
          summary: summaryText,
          timestamp: run.endedAt ?? run.startedAt,
          projectPath: rule.projectPath,
          backendId: rule.backendId,
          ruleId: rule.id,
          runId: run.id,
        });
      }
    }

    for (const task of this.taskBoard.items) {
      if (!task.unread) continue;
      unread.push({
        id: `task:${task.id}`,
        kind: 'task-review',
        title: task.title,
        summary: firstLineText(task.summary || (zh ? '任务已完成，可前往验收' : 'Task finished and ready for review')),
        timestamp: task.completedAt ?? task.createdAt,
        ...(task.sessionId ? { sessionId: task.sessionId } : {}),
        projectPath: task.projectPath,
        backendId: task.backendId,
        taskId: task.id,
      });
    }

    const knownPaths = this.knownProjectPaths();
    const visibleSessionKeys = new Set<string>();
    for (const group of sessionGroups) {
      for (const s of group.sessions) {
        visibleSessionKeys.add(`${s.backendId}:${s.id}`);
      }
    }
    for (const [key, rec] of this.registry) {
      if (
        !rec.unread ||
        !visibleSessionKeys.has(key) ||
        this.isHiddenSession(rec.id, rec.backendId) ||
        this.isDeletedSession(rec.backendId, rec.id)
      ) {
        continue;
      }
      const targetProject = resolveEnclosingProjectPath(rec.projectPath, knownPaths);
      if (!targetProject) continue;
      unread.push({
        id: `session:${key}`,
        kind: 'session',
        title: rec.title,
        summary: firstLineText(rec.unreadSummary || (zh ? '会话回复已完成' : 'Session reply finished')),
        timestamp: rec.updatedAt,
        sessionId: rec.id,
        projectPath: targetProject,
        backendId: rec.backendId,
      });
    }
    unread.sort((a, b) => b.timestamp - a.timestamp);

    return { waiting, todos, running, upcoming, unread };
  }

  private loadRegistry(raw: unknown): void {
    if (!Array.isArray(raw)) return;
    let needsPersist = false;
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object') continue;
      const r = entry as Partial<StoredRegistrySession>;
      if (typeof r.id !== 'string' || typeof r.title !== 'string' || typeof r.projectPath !== 'string' || typeof r.backendId !== 'string') {
        continue;
      }
      if (this.isHiddenSession(r.id, r.backendId)) continue;
      if (this.deletedSessionKeys.has(`${r.backendId}:${r.id}`)) continue;
      const projectPath = normalizeProjectPath(r.projectPath) || r.projectPath;
      const updatedAt = typeof r.updatedAt === 'number' ? r.updatedAt : 0;
      // 旧数据没有 createdAt：用当时的最近活动时间补一次，随后固定下来不再变化
      const createdAt = typeof r.createdAt === 'number' ? r.createdAt : updatedAt;
      if (typeof r.createdAt !== 'number') needsPersist = true;
      this.registry.set(`${r.backendId}:${r.id}`, {
        id: r.id,
        title: r.title,
        projectPath,
        backendId: r.backendId,
        updatedAt,
        createdAt,
        ...(r.unread ? { unread: true } : {}),
        ...(typeof r.unreadSummary === 'string' && r.unreadSummary ? { unreadSummary: r.unreadSummary } : {}),
        ...(typeof r.agentName === 'string' && r.agentName ? { agentName: r.agentName } : {}),
        ...(typeof r.model === 'string' && r.model ? { model: r.model } : {}),
        ...(typeof r.branch === 'string' && r.branch ? { branch: r.branch } : {}),
      });
    }
    if (needsPersist) this.persistRegistry();
  }

  private persistRegistry(): void {
    void this.host.globalState.update(SESSION_REGISTRY_KEY, [...this.registry.values()]);
  }

  private async saveScheduleData(next: StoredScheduleData): Promise<void> {
    this.scheduleData = next;
    this.hiddenSet = new Set(next.hiddenSessionIds);
    await this.host.globalState.update(SCHEDULES_STORAGE_KEY, next);
    this.host.onSchedulesChanged?.(next.rules.some((rule) => rule.enabled));
  }

  private async saveTaskBoard(): Promise<void> {
    await this.host.globalState.update(TASKS_STORAGE_KEY, this.taskBoard);
  }

  private taskImageFilePath(taskId: string): string | undefined {
    if (!this.host.storageDir) return undefined;
    const safeId = taskId.replace(/[^A-Za-z0-9_-]/gu, '_');
    return join(this.host.storageDir, 'task-images', `${safeId}.json`);
  }

  private async saveTaskImages(taskId: string, images: readonly PromptImage[]): Promise<void> {
    this.taskImages.set(taskId, images);
    const filePath = this.taskImageFilePath(taskId);
    if (!filePath) return;
    try {
      await mkdir(join(this.host.storageDir!, 'task-images'), { recursive: true });
      await writeFile(filePath, JSON.stringify(images), 'utf8');
    } catch (error) {
      this.host.log(`保存任务图片附件失败 (${taskId})：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async loadTaskImages(taskId: string): Promise<readonly PromptImage[] | undefined> {
    const cached = this.taskImages.get(taskId);
    if (cached && cached.length > 0) return cached;
    const filePath = this.taskImageFilePath(taskId);
    if (!filePath) return undefined;
    try {
      const raw = JSON.parse(await readFile(filePath, 'utf8')) as unknown;
      if (!Array.isArray(raw)) return undefined;
      const list = raw.filter(
        (entry): entry is PromptImage =>
          Boolean(
            entry &&
              typeof entry === 'object' &&
              typeof (entry as PromptImage).localId === 'string' &&
              typeof (entry as PromptImage).mediaType === 'string' &&
              typeof (entry as PromptImage).data === 'string' &&
              (entry as PromptImage).data.length > 0,
          ),
      );
      if (list.length > 0) {
        this.taskImages.set(taskId, list);
        return list;
      }
    } catch {
      // 文件不存在或已清理时静默降级为仅文本执行
    }
    return undefined;
  }

  private async deleteTaskImages(taskIds: readonly string[]): Promise<void> {
    for (const id of taskIds) {
      this.taskImages.delete(id);
      const filePath = this.taskImageFilePath(id);
      if (!filePath) continue;
      await rm(filePath, { force: true }).catch(() => undefined);
    }
  }

  private now(): number {
    return this.host.now ? this.host.now() : Date.now();
  }
}

function normalizeTaskPermissionPreset(
  preset?: string,
): 'read-only' | 'workspace-write' | 'danger-full-access' | undefined {
  const value = preset?.trim().toLowerCase();
  if (!value) return undefined;
  if (/^(?:read[-_ ]?only|readonly|plan|plan[-_ ]?mode|architect)$/u.test(value)) return 'read-only';
  if (/^(?:danger[-_ ]?full[-_ ]?access|bypass[-_ ]?permissions?|bypass|yolo|dont[-_ ]?ask|full[-_ ]?access|unrestricted|always[-_ ]?allow)$/u.test(value)) {
    return 'danger-full-access';
  }
  return 'workspace-write';
}

function firstLineText(markdown: string): string {
  const clean = markdown
    .split(/\r?\n/u)
    .map((l) => l.replace(/^[#*>\-\s`]+/u, '').trim())
    .find((l) => l.length > 0);
  const text = clean ?? markdown.replace(/\s+/gu, ' ').trim();
  return text.length > 100 ? `${text.slice(0, 100)}…` : text;
}
