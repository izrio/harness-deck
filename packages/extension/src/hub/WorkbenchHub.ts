/**
 * 工作台核心协调器（WorkbenchHub）：统一编排核心模块的状态与动作。
 *
 * 1. 总览（overview）：聚合「等我、待办、在跑、接下来、未读」五块实时状态
 * 2. 产物（artifacts）：扫描项目内的文档/幻灯片/网页/画布/表格与导入文件，维护产物库、回收站与内容预览
 * 3. 定时（schedules）：15 秒轮询触发 + 手动立即执行，调用 UnattendedRunner 隔离运行，结果只进规则历史、不进左侧会话列表
 * 4. 智能体（agents）：管理智能体专长/指令/模型/工具配置，支持直接开始会话或委派并立即发起会话
 * 5. 会话（sessions）：跨项目会话注册表与按项目分组会话管理
 */
import { randomBytes } from 'node:crypto';
import type {
  AgentProfile,
  HostSnapshot,
  HostToWebview,
  ProjectsState,
  ProviderConfig,
  SourceControlActionResult,
  SourceControlState,
  SubSessionView,
  WebviewToHost,
  WorkbenchState,
} from '@harness-deck/shared';
import type { BackendProfile, CrossProjectSession, ProgrammaticSessionRequest, SessionObservation } from '../backend/types.ts';
import type { DiffRequest } from '../vm/workbench.ts';
import type { DirectProviderCandidate } from '../sourceControl/gitDraftGenerator.ts';
import { t } from '../i18n.ts';
import { normalizeProjectPath } from '../projects/ProjectService.ts';
import { ArtifactLibrary } from './ArtifactLibrary.ts';
import {
  AutomationEventBus,
  type GitHookDispatchParams,
  type GitHookDispatchResult,
  type WebhookDispatchParams,
  type WebhookDispatchResult,
} from './AutomationEventBus.ts';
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
  hasActionableFindings,
  markScheduleRunAsRead,
  parseStoredScheduleData,
  shouldNotifyForRule,
  toggleScheduleRule,
  upsertScheduleRule,
  type StoredScheduleData,
} from './ScheduleEngine.ts';
import type { SchedulePermissionPreset, UnattendedRunner } from './UnattendedRunner.ts';
import { buildOverview } from './overviewBuilder.ts';
import { SessionRegistry } from './sessionRegistry.ts';
import { SourceControlController } from './sourceControlController.ts';
import { claimScheduleExecution, type ScheduleRunClaim } from '../storage/localSharedSync.ts';

const SCHEDULES_STORAGE_KEY = 'harnessDeck.hub.schedules';
const AUTOMATION_SEEN_IDS_KEY = 'harnessDeck.hub.automationSeenIds';
const AGENTS_STORAGE_KEY = 'harnessDeck.hub.agents';
const TICK_INTERVAL_MS = 15_000;
const PUSH_DEBOUNCE_MS = 150;

export interface StateStore {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): Thenable<void>;
  onDidExternalChange?(listener: (changedKeys?: ReadonlySet<string>) => void): () => void;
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
    meta?: {
      readonly sourceControlPath?: string;
      readonly staged?: boolean;
      readonly diffMode?: 'working' | 'branch';
      readonly baseRef?: string;
      readonly mediaDataUrl?: string;
      readonly mediaMimeType?: string;
      readonly beforeMediaDataUrl?: string;
      readonly beforeMediaMimeType?: string;
    },
  ) => Promise<void>;
  /** 获取用户配置的 HTTP 代理地址（供 CI/PR 拉取与事件轮询走代理）。 */
  readonly getHttpProxy?: () => string | undefined;
  /** 获取 Webhook 外部基地址（缺省回退为 `/api/webhooks/<id>`）。 */
  readonly getWebhookBaseUrl?: () => string | undefined;
  /** 读取指定自动化规则的 Webhook 签名密钥。 */
  readonly getWebhookSecret?: (ruleId: string) => Promise<string | undefined>;
  /** 写入指定自动化规则的 Webhook 签名密钥。 */
  readonly setWebhookSecret?: (ruleId: string, secret: string) => Promise<void>;
  /** 删除指定自动化规则的 Webhook 签名密钥。 */
  readonly deleteWebhookSecret?: (ruleId: string) => Promise<void>;
  /** 获取 GitLab 访问令牌（供事件轮询使用）。 */
  readonly getGitLabToken?: () => Promise<string | undefined> | string | undefined;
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
  /** 产物存储根目录（扩展 globalStorage 下的 artifacts 子目录）。 */
  readonly artifactsDir?: string;
  /** 本机跨客户端共享同步根目录（用于多客户端并开时的定时任务单次执行抢占锁）。 */
  readonly sharedSyncRoot?: string;
  /** 导入产物时打开宿主文件选择器。 */
  readonly pickOpenDialog?: (options: {
    readonly canSelectFiles: boolean;
    readonly canSelectFolders: boolean;
    readonly canSelectMany: boolean;
    readonly title: string;
    readonly filters?: Readonly<Record<string, readonly string[]>>;
  }) => Promise<readonly string[]>;
  /** 会话列表过期天数（默认 7 天；0 表示永不过期）。 */
  readonly sessionExpirationDays?: () => number;
  /** 当前活动及已打开标签页对应的会话 key（`backendId:sessionId`），过期策略豁免它们。 */
  readonly activeSessionKeys?: () => ReadonlySet<string>;
  readonly activeContext: () => ActiveControllerContext | undefined;
  readonly liveContexts?: (reuseActive?: ActiveControllerContext) => readonly ActiveControllerContext[];
  readonly backendContext?: (backendId: string) => ActiveControllerContext | undefined;
  readonly getSubSessions?: () => readonly SubSessionView[];
  readonly switchProjectAndBackend: (projectPath: string, backendId?: string) => Promise<void>;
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

export class WorkbenchHub {
  private scheduleData: StoredScheduleData;
  private hiddenSet: Set<string>;
  private agentData: StoredAgentData;
  private readonly runningRuleIds = new Set<string>();
  private readonly runningRuleAborts = new Map<string, AbortController>();
  private tickTimer: ReturnType<typeof setInterval> | undefined;
  private pushTimer: ReturnType<typeof setTimeout> | undefined;
  private lastPushedStateJson: string | undefined;
  private unsubscribeExternalState: (() => void) | undefined;
  private readonly abort = new AbortController();

  private readonly sessions: SessionRegistry;
  private readonly sourceControlController: SourceControlController;
  private readonly artifacts: ArtifactLibrary;
  private readonly eventBus: AutomationEventBus;

  constructor(private readonly host: WorkbenchHubHost) {
    const now = this.now();
    const interruptedNote =
      this.host.locale() === 'zh' ? 'VS Code 重启或扩展重载导致执行中断' : 'Interrupted by extension reload';
    this.scheduleData = parseStoredScheduleData(host.globalState.get(SCHEDULES_STORAGE_KEY), now, interruptedNote);
    this.hiddenSet = new Set(this.scheduleData.hiddenSessionIds);
    this.agentData = parseStoredAgentData(host.globalState.get(AGENTS_STORAGE_KEY));

    this.artifacts = new ArtifactLibrary({
      globalState: host.globalState,
      getKnownProjectPaths: () => this.knownProjectPaths(),
      now: () => this.now(),
      ...(host.artifactsDir ? { artifactsDir: host.artifactsDir } : {}),
    });

    this.sessions = new SessionRegistry({
      globalState: host.globalState,
      workspacePath: host.workspacePath,
      projects: host.projects,
      profiles: host.profiles,
      isWebviewVisible: host.isWebviewVisible,
      ...(host.sessionExpirationDays ? { sessionExpirationDays: host.sessionExpirationDays } : {}),
      ...(host.activeSessionKeys ? { activeSessionKeys: host.activeSessionKeys } : {}),
      isHiddenSession: this.isHiddenSession,
      knownProjectPaths: () => this.knownProjectPaths(),
      getSourceControl: () => this.sourceControlController.state,
      now: () => this.now(),
      schedulePush: () => this.schedulePush(),
    });

    this.sourceControlController = new SourceControlController({
      host,
      signal: this.abort.signal,
      now: () => this.now(),
      schedulePush: () => this.schedulePush(),
      pushNow: () => this.pushNow(),
      dispatchGitHook: (params) => this.dispatchGitHook(params),
    });

    this.unsubscribeExternalState = host.globalState.onDidExternalChange?.((changedKeys) => {
      if (!changedKeys || changedKeys.has(SCHEDULES_STORAGE_KEY)) {
        this.reloadSchedulesFromStore();
      }
      if (!changedKeys || changedKeys.has(AGENTS_STORAGE_KEY)) {
        this.reloadAgentsFromStore();
      }
      if (
        !changedKeys ||
        changedKeys.has('harnessDeck.hub.sessionRegistry') ||
        changedKeys.has('harnessDeck.hub.deletedSessions')
      ) {
        this.sessions.reloadFromStore();
      }
    });

    this.eventBus = new AutomationEventBus({
      getRules: () => this.scheduleData.rules,
      onTrigger: (event) => {
        const promptOverride = event.eventSummary
          ? `${event.rule.prompt}\n\n---\nEvent context (${event.source}): ${event.eventSummary}`
          : undefined;
        void this.executeScheduleRule(event.rule.id, 'event', {
          eventSummary: event.eventSummary,
          ...(promptOverride ? { promptOverride } : {}),
        });
      },
      ...(host.getHttpProxy ? { getHttpProxy: host.getHttpProxy } : {}),
      ...(host.getGitLabToken ? { getGitLabToken: host.getGitLabToken } : {}),
      log: host.log,
      ...(host.now ? { now: host.now } : {}),
      loadSeenIds: () => host.globalState.get<readonly string[]>(AUTOMATION_SEEN_IDS_KEY),
      saveSeenIds: async (ids) => {
        await host.globalState.update(AUTOMATION_SEEN_IDS_KEY, ids);
      },
    });

    if (host.enableTimer !== false) {
      this.eventBus.startPolling();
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

  /** 外部进程更新了自定义智能体配置时热重载并推送视图。 */
  reloadAgentsFromStore(): void {
    const raw = this.host.globalState.get(AGENTS_STORAGE_KEY);
    if (!raw || typeof raw !== 'object') return;
    this.agentData = parseStoredAgentData(raw);
    this.schedulePush();
  }

  dispose(): void {
    this.abort.abort(new Error('Extension deactivated'));
    this.unsubscribeExternalState?.();
    this.unsubscribeExternalState = undefined;
    this.eventBus.dispose();
    this.sourceControlController.dispose();
    if (this.tickTimer) clearInterval(this.tickTimer);
    if (this.pushTimer) clearTimeout(this.pushTimer);
  }

  /** 暴露内部事件总线（供 Wave 4 `HarnessHostRuntime` 与 `RemoteBridgeServer` 接入）。 */
  getAutomationEventBus(): AutomationEventBus {
    return this.eventBus;
  }

  /** 派发外部 Webhook 请求至对应自动化规则。 */
  dispatchWebhook(
    params: Omit<WebhookDispatchParams, 'getSecret'> & Partial<Pick<WebhookDispatchParams, 'getSecret'>>,
  ): Promise<WebhookDispatchResult> {
    const getSecret = params.getSecret ?? this.host.getWebhookSecret;
    return this.eventBus.dispatchWebhook({
      ruleId: params.ruleId,
      rawBody: params.rawBody,
      headers: params.headers,
      ...(getSecret ? { getSecret } : {}),
      ...(params.authenticatedByBearer !== undefined ? { authenticatedByBearer: params.authenticatedByBearer } : {}),
    });
  }

  /** 派发 Git Hook 事件至匹配的自动化规则。 */
  dispatchGitHook(params: GitHookDispatchParams): Promise<GitHookDispatchResult> {
    return this.eventBus.dispatchGitHook(params);
  }

  /** 登记协作子会话 id 为隐藏会话，避免作为独立主会话重复出现在项目分组列表里。 */
  registerSubSessionHidden(backendId: string, sessionId: string): void {
    this.hiddenSet.add(`${backendId}:${sessionId}`);
  }

  /** 判断某个会话 id 是否属于定时任务或协作子会话的隐藏会话（按 `backendId:sessionId` 作用域隔离，并兼容历史裸 id 与无参查询）。 */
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

  /** 移除指定项目在会话注册表中的缓存记录（用于「设置 -> 项目」删除最近项目后同步清理残留分组）。 */
  removeProjectSessions(projectPath: string): void {
    this.sessions.removeProjectSessions(projectPath);
  }

  /** 解析当前可用自定义智能体配置。 */
  getAgents(): readonly AgentProfile[] {
    return resolveAgentProfiles(this.agentData, this.host.locale());
  }

  /** 当前完整工作台视图状态。 */
  state(): WorkbenchState {
    const activeCtx = this.host.activeContext();
    const contexts = this.allContexts(activeCtx);
    for (const ctx of contexts) {
      this.sessions.syncFromContext(ctx);
    }
    const agents = resolveAgentProfiles(this.agentData, this.host.locale());
    const sessionGroups = this.sessions.buildSessionGroups(contexts);
    const overview = buildOverview({
      locale: this.host.locale(),
      now: this.now(),
      profiles: this.host.profiles(),
      activeCtx,
      contexts,
      sessionGroups,
      scheduleRules: this.scheduleData.rules,
      runningRuleIds: this.runningRuleIds,
      subSessions: this.host.getSubSessions?.() ?? [],
      registryEntries: this.sessions.entries(),
      knownProjectPaths: this.knownProjectPaths(),
      isHiddenSession: this.isHiddenSession,
      isDeletedSession: (backendId, sessionId) => this.sessions.isDeletedSession(backendId, sessionId),
    });
    const sourceControl = this.sourceControlController.state;
    const artifactState = this.artifacts.listState();
    return {
      overview,
      artifacts: artifactState.artifacts,
      deletedArtifacts: artifactState.deletedArtifacts,
      schedules: this.scheduleData.rules,
      agents,
      sessionGroups,
      ...(sourceControl ? { sourceControl } : {}),
    };
  }

  /** 重新扫描已知项目并推送最新产物列表。 */
  async refreshArtifacts(): Promise<void> {
    await this.artifacts.refresh();
    this.pushNow();
  }

  private async importArtifacts(kind: 'file' | 'folder' = 'file'): Promise<void> {
    if (!this.host.pickOpenDialog) return;
    const zh = this.host.locale() === 'zh';
    try {
      const pickingFolder = kind === 'folder';
      const picked = await this.host.pickOpenDialog({
        canSelectFiles: !pickingFolder,
        canSelectFolders: pickingFolder,
        canSelectMany: !pickingFolder,
        title: pickingFolder
          ? zh
            ? '导入产物文件夹'
            : 'Import artifact folder'
          : zh
            ? '导入产物文件'
            : 'Import artifact files',
        ...(!pickingFolder
          ? {
              filters: {
                [zh ? '产物文件' : 'Artifact files']: [
            'md',
            'markdown',
            'mdx',
            'html',
            'htm',
            'csv',
            'tsv',
            'xlsx',
            'xls',
            'pptx',
            'ppt',
            'docx',
            'doc',
            'pdf',
            'txt',
            'svg',
          ],
              },
            }
          : {}),
      });
      if (picked.length === 0) return;
      const result = pickingFolder
        ? await this.artifacts.importDirectory(picked[0]!, this.host.workspacePath())
        : await this.artifacts.importPaths(picked, this.host.workspacePath());
      if (result.imported > 0) {
        this.pushNow();
        this.host.post({
          type: 'toast',
          payload: {
            level: 'info',
            text: zh ? `已导入 ${result.imported} 个产物` : `Imported ${result.imported} artifact${result.imported === 1 ? '' : 's'}`,
          },
        });
      } else {
        this.host.post({
          type: 'toast',
          payload: {
            level: 'error',
            text: zh ? '没有可导入的产物文件' : 'No supported artifact files selected',
          },
        });
      }
    } catch (error) {
      this.host.post({
        type: 'toast',
        payload: {
          level: 'error',
          text: zh
            ? `导入产物失败：${error instanceof Error ? error.message : String(error)}`
            : `Failed to import artifacts: ${error instanceof Error ? error.message : String(error)}`,
        },
      });
    }
  }

  /** 将 Git 监听器对齐到当前活动工作区路径（切换项目、标签或 worktree 时调用）。 */
  syncGitWatcher(): void {
    this.sourceControlController.syncGitWatcher();
  }

  /** 立即检查当前工作区 Git 分支是否变化（窗口聚焦、面板重新可见、外部 Git 事件或回合完成时调用）。 */
  checkGitStateNow(options?: { readonly forceRefresh?: boolean }): void {
    this.sourceControlController.checkGitStateNow(options);
  }

  /** 重新读取工作区的 Git 状态（只读），供「改动」模块打开、手动刷新、写操作或外部切分支后同步。 */
  async refreshSourceControl(
    lastAction?: SourceControlActionResult,
    options?: { readonly checkGh?: boolean; readonly refreshPrIfAuthed?: boolean },
  ): Promise<void> {
    await this.sourceControlController.refreshSourceControl(lastAction, options);
  }

  private emitState(): void {
    const next = this.state();
    const json = JSON.stringify(next);
    if (json === this.lastPushedStateJson) return;
    this.lastPushedStateJson = json;
    this.host.post({ type: 'workbench', payload: next });
  }

  /** 主动合并推送最新 WorkbenchState 给 Webview。 */
  schedulePush(): void {
    if (this.pushTimer) return;
    this.pushTimer = setTimeout(() => {
      this.pushTimer = undefined;
      if (this.abort.signal.aborted) return;
      this.emitState();
    }, PUSH_DEBOUNCE_MS);
  }

  pushNow(): void {
    if (this.pushTimer) {
      clearTimeout(this.pushTimer);
      this.pushTimer = undefined;
    }
    if (this.abort.signal.aborted) return;
    this.emitState();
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

  /** 监听前台或后台控制器的会话状态变化：维护未读会话标记与分组状态。 */
  observeSession(obs: SessionObservation, backendId?: string): void {
    const activeCtx = this.host.activeContext();
    const resolvedBackendId = backendId ?? activeCtx?.backendId ?? 'dsh';
    const sourceCtx = this.contextFor(resolvedBackendId, activeCtx);
    if (obs.sessionId && !this.isHiddenSession(obs.sessionId, backendId)) {
      this.sessions.observeSessionActivity(obs, resolvedBackendId, activeCtx, sourceCtx);
    }
    this.schedulePush();
  }

  /** 处理来自 Webview 的工作台专属消息；返回 true 表示已由 Hub 消费。 */
  async handleMessage(message: WebviewToHost): Promise<boolean> {
    if (await this.sourceControlController.handleMessage(message)) return true;

    switch (message.type) {
      case 'openWorkbenchPanel':
        this.host.openPanel();
        return true;

      case 'markUnreadRead':
        await this.markUnreadRead(message.payload);
        return true;

      case 'refreshArtifacts':
        void this.refreshArtifacts();
        return true;

      case 'importArtifacts':
        void this.importArtifacts(message.payload.kind);
        return true;

      case 'renameArtifact':
        void this.artifacts.rename(message.payload.id, message.payload.title).then(() => this.pushNow());
        return true;

      case 'deleteArtifact':
        void this.artifacts.softDelete(message.payload.id).then(() => this.pushNow());
        return true;

      case 'deleteArtifacts':
        void this.artifacts.softDeleteMany(message.payload.ids).then(() => this.pushNow());
        return true;

      case 'restoreArtifact':
        void this.artifacts.restore(message.payload.id).then(() => this.pushNow());
        return true;

      case 'restoreArtifacts':
        void this.artifacts.restoreMany(message.payload.ids).then(() => this.pushNow());
        return true;

      case 'eraseArtifact':
        void this.artifacts.erase(message.payload.id).then(() => this.pushNow());
        return true;

      case 'eraseArtifacts':
        void this.artifacts.eraseMany(message.payload.ids).then(() => this.pushNow());
        return true;

      case 'emptyArtifactsTrash':
        void this.artifacts.emptyTrash().then(() => this.pushNow());
        return true;

      case 'markArtifactSeen':
        void this.artifacts.markSeen(message.payload.id).then(() => this.schedulePush());
        return true;

      case 'readArtifactPreview':
        void this.artifacts
          .readPreview(message.payload.id, message.payload.requestId)
          .then((payload) => this.host.post({ type: 'artifactPreview', payload }));
        return true;

      case 'upsertSchedule': {
        const projectPath = message.payload.projectPath || this.host.workspacePath();
        const { rules, rule } = upsertScheduleRule(
          this.scheduleData.rules,
          {
            ...(message.payload.id ? { id: message.payload.id } : {}),
            name: message.payload.name,
            prompt: message.payload.prompt,
            frequency: message.payload.frequency,
            backendId: message.payload.backendId,
            projectPath,
            ...(message.payload.enabled !== undefined ? { enabled: message.payload.enabled } : {}),
            ...(message.payload.trigger ? { trigger: message.payload.trigger } : {}),
            ...(message.payload.notifyPolicy ? { notifyPolicy: message.payload.notifyPolicy } : {}),
            ...(message.payload.scope ? { scope: message.payload.scope } : {}),
            ...(message.payload.permissionPreset ? { permissionPreset: message.payload.permissionPreset } : {}),
            ...(message.payload.timeLimitMinutes !== undefined
              ? { timeLimitMinutes: message.payload.timeLimitMinutes }
              : {}),
          },
          this.now(),
        );
        const baseUrl = this.host.getWebhookBaseUrl?.()?.trim().replace(/\/+$/u, '');
        const isWebhookRule = rule.trigger?.kind === 'event' && rule.trigger.source === 'webhook';
        let hasWebhookSecret = Boolean(rule.hasWebhookSecret);
        if (isWebhookRule) {
          const suppliedSecret = message.payload.webhookSecret?.trim();
          if (suppliedSecret) {
            await this.host.setWebhookSecret?.(rule.id, suppliedSecret);
            hasWebhookSecret = true;
          } else {
            const existingSecret = (await this.host.getWebhookSecret?.(rule.id))?.trim();
            if (existingSecret) {
              hasWebhookSecret = true;
            } else if (this.host.setWebhookSecret) {
              const generated = randomBytes(32).toString('hex');
              await this.host.setWebhookSecret(rule.id, generated);
              hasWebhookSecret = true;
            }
          }
        } else {
          await this.host.deleteWebhookSecret?.(rule.id);
          hasWebhookSecret = false;
        }
        const finalRules = isWebhookRule
          ? rules.map((r) => {
              if (r.id !== rule.id || r.trigger?.kind !== 'event') return r;
              const webhookPath = r.trigger.webhookPath ?? `/api/webhooks/${r.id}`;
              return {
                ...r,
                trigger: { ...r.trigger, webhookPath },
                webhookUrl: baseUrl ? `${baseUrl}${webhookPath}` : webhookPath,
                ...(hasWebhookSecret ? { hasWebhookSecret: true } : {}),
              };
            })
          : rules.map((r) => {
              if (r.id !== rule.id || (!r.webhookUrl && !r.hasWebhookSecret)) return r;
              const { webhookUrl: _drop, hasWebhookSecret: _dropSecret, ...rest } = r;
              return rest;
            });
        await this.saveScheduleData({ ...this.scheduleData, rules: finalRules });
        this.pushNow();
        return true;
      }

      case 'testAutomationEvent': {
        const rule = this.scheduleData.rules.find((r) => r.id === message.payload.id);
        if (!rule) return true;
        const result = await this.eventBus.dispatchTestEvent(message.payload.id, message.payload.summary);
        if (result.ok) {
          this.host.post({
            type: 'toast',
            payload: { level: 'info', text: t('automation.testTriggered', rule.name) },
          });
        }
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
        await this.host.deleteWebhookSecret?.(message.payload.id);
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
        this.sessions.clearSessionUnread(message.payload.sessionId, message.payload.backendId);
        this.host.post({ type: 'switchWorkbenchModule', payload: { module: 'sessions' } });
        this.pushNow();
        return true;
      }

      case 'deleteProjectSession': {
        const backendId = message.payload.backendId ?? this.host.activeContext()?.backendId ?? 'dsh';
        const sessionId = message.payload.sessionId;
        // 先记录删除标记，避免关闭标签触发的快照同步把会话重新写回注册表
        this.sessions.markSessionDeleted(backendId, sessionId);
        await this.host.closeSessionTabs?.(backendId, sessionId);
        this.sessions.deleteSession(backendId, sessionId);
        this.pushNow();
        return true;
      }

      default:
        return false;
    }
  }

  /** 定时轮询入口（测试也可直接调用）：清理过期会话记录并触发到期定时规则。 */
  async tickSchedules(): Promise<void> {
    if (this.abort.signal.aborted) return;
    const now = this.now();
    if (this.sessions.consumeExpiredTick(now)) {
      this.schedulePush();
    }
    if (!this.host.isWorkspaceTrusted()) return;
    if (!this.host.isBackgroundSchedulerActive?.()) {
      const due = findDueRules(this.scheduleData.rules, now, this.runningRuleIds);
      for (const rule of due) {
        void this.executeScheduleRule(rule.id);
      }
    }
  }

  /** 立即在隔离后台会话里执行一条定时或事件驱动规则。 */
  async executeScheduleRule(
    ruleId: string,
    trigger: 'schedule' | 'manual' | 'event' = 'schedule',
    options?: { readonly eventSummary?: string; readonly promptOverride?: string },
  ): Promise<void> {
    if (this.runningRuleIds.has(ruleId)) return;
    const rule = this.scheduleData.rules.find((r) => r.id === ruleId);
    if (!rule) return;
    if (!this.host.isWorkspaceTrusted()) {
      this.host.post({
        type: 'toast',
        payload: {
          level: 'error',
          text:
            this.host.locale() === 'zh'
              ? '当前工作区未受信任，无法运行定时任务'
              : 'Workspace is untrusted; cannot run scheduled task',
        },
      });
      return;
    }

    const profile = this.host.profiles().find((p) => p.id === rule.backendId) ?? this.host.profiles()[0];
    if (!profile) return;

    let runClaim: ScheduleRunClaim | undefined;
    if (trigger === 'schedule' && this.host.sharedSyncRoot) {
      // 以规则本身的计划触发时间（nextRunAt）作为抢占槽位，避免跨分钟边界轮询导致重复执行
      const slotKey =
        rule.nextRunAt !== undefined ? `due-${rule.nextRunAt}` : `min-${Math.floor(this.now() / 60_000)}`;
      runClaim = await claimScheduleExecution(this.host.sharedSyncRoot, ruleId, slotKey, {
        log: (line) => this.host.log(line),
      });
      if (!runClaim) {
        // 同一计划触发槽位已由另一客户端进程抢占或执行完毕，避免重复触发
        return;
      }
    }

    this.runningRuleIds.add(ruleId);
    const runAbort = new AbortController();
    const onHostAbort = () => runAbort.abort();
    if (this.abort.signal.aborted) {
      runAbort.abort();
    } else {
      this.abort.signal.addEventListener('abort', onHostAbort, { once: true });
    }
    this.runningRuleAborts.set(ruleId, runAbort);

    const { rules: startedRules, run } = beginScheduleRun(
      this.scheduleData.rules,
      ruleId,
      this.now(),
      trigger,
      options?.eventSummary,
    );
    if (!run) {
      this.runningRuleIds.delete(ruleId);
      this.runningRuleAborts.delete(ruleId);
      this.abort.signal.removeEventListener('abort', onHostAbort);
      await runClaim?.release();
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

    const basePrompt = options?.promptOverride ?? rule.prompt;
    const effectivePrompt =
      rule.notifyPolicy === 'on-findings'
        ? `${basePrompt}\n\n(If there are no actionable issues or findings, reply with NO_FINDINGS.)`
        : basePrompt;

    try {
      const outcome = await this.host.runner.run({
        profile,
        projectPath: rule.projectPath,
        prompt: effectivePrompt,
        permission: resolvedPermission,
        ...(rule.timeLimitMinutes ? { timeoutMs: rule.timeLimitMinutes * 60_000 } : {}),
        signal: runAbort.signal,
        onSessionCreated: (sessionId) => {
          this.registerHiddenSession(profile.id, sessionId, ruleId, run.id);
        },
      });

      const wasCancelled = runAbort.signal.aborted && !this.abort.signal.aborted;
      const finalStatus: 'succeeded' | 'failed' | 'cancelled' = wasCancelled ? 'cancelled' : outcome.status;
      const mappedStatus: 'done' | 'error' | 'cancelled' =
        finalStatus === 'failed' ? 'error' : finalStatus === 'cancelled' ? 'cancelled' : 'done';
      const hasFindings = hasActionableFindings(outcome.output ?? '', mappedStatus);
      const finishedRules = finishScheduleRun(this.scheduleData.rules, ruleId, run.id, {
        status: finalStatus,
        endedAt: this.now(),
        ...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}),
        ...(outcome.output ? { output: outcome.output } : {}),
        ...(options?.eventSummary ? { eventSummary: options.eventSummary } : {}),
        hasFindings,
        ...(wasCancelled
          ? { error: this.host.locale() === 'zh' ? '已手动停止运行' : 'Stopped manually' }
          : outcome.error
            ? { error: outcome.error }
            : {}),
      });
      await this.saveScheduleData({ ...this.scheduleData, rules: finishedRules });
      if (finalStatus !== 'cancelled' && shouldNotifyForRule(rule, mappedStatus, hasFindings)) {
        this.host.notifyScheduledComplete?.(rule.name, finalStatus);
      }
    } catch (error) {
      const wasCancelled = runAbort.signal.aborted && !this.abort.signal.aborted;
      const finishedRules = finishScheduleRun(this.scheduleData.rules, ruleId, run.id, {
        status: wasCancelled ? 'cancelled' : 'failed',
        endedAt: this.now(),
        ...(options?.eventSummary ? { eventSummary: options.eventSummary } : {}),
        hasFindings: !wasCancelled,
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
      await runClaim?.release();
      this.pushNow();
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
    for (const r of this.scheduleData.rules) add(r.projectPath);
    return out;
  }

  private allContexts(activeCtx?: ActiveControllerContext): readonly ActiveControllerContext[] {
    if (this.host.liveContexts) return this.host.liveContexts(activeCtx);
    return activeCtx ? [activeCtx] : [];
  }

  private contextFor(backendId: string, activeCtx?: ActiveControllerContext): ActiveControllerContext | undefined {
    const active = activeCtx ?? this.host.activeContext();
    if (active?.backendId === backendId) return active;
    if (this.host.backendContext) return this.host.backendContext(backendId);
    return undefined;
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
      this.sessions.recordAgentOnSession(agent.backendId, sessionId, projectPath, agent.name, agent.name);
    }
    this.host.post({ type: 'switchWorkbenchModule', payload: { module: 'sessions' } });
    this.host.post({ type: 'focusComposer', payload: {} });
    this.pushNow();
  }

  private async delegateToAgent(payload: Extract<WebviewToHost, { type: 'delegateToAgent' }>['payload']): Promise<void> {
    await this.startAgentSession({
      agentId: payload.agentId,
      ...(payload.projectPath ? { projectPath: payload.projectPath } : {}),
      initialPrompt: payload.prompt,
    });
  }

  private async markUnreadRead(payload: { readonly id?: string; readonly all?: boolean }): Promise<void> {
    if (payload.all || !payload.id) {
      const rules = markScheduleRunAsRead(this.scheduleData.rules);
      await this.saveScheduleData({ ...this.scheduleData, rules });
      this.sessions.clearAllUnread();
      this.pushNow();
      return;
    }

    const id = payload.id;
    if (id.startsWith('sched-run:')) {
      const [, ruleId, runId] = id.split(':');
      const rules = markScheduleRunAsRead(this.scheduleData.rules, ruleId, runId);
      await this.saveScheduleData({ ...this.scheduleData, rules });
    } else if (id.startsWith('session:')) {
      const restKey = id.slice('session:'.length);
      this.sessions.clearUnreadByKey(restKey);
    }
    this.pushNow();
  }

  private async saveScheduleData(next: StoredScheduleData): Promise<void> {
    this.scheduleData = next;
    this.hiddenSet = new Set(next.hiddenSessionIds);
    await this.host.globalState.update(SCHEDULES_STORAGE_KEY, next);
    this.host.onSchedulesChanged?.(next.rules.some((rule) => rule.enabled));
  }

  private now(): number {
    return this.host.now ? this.host.now() : Date.now();
  }
}
