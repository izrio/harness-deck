import type {
  AccountsState,
  AppearanceState,
  ArtifactPreviewData,
  BackendsState,
  BrowserConsoleProperty,
  BrowserDomElement,
  BrowserDomTreeNode,
  BrowserElementAnnotation,
  BrowserState,
  ChatCommand,
  CircleState,
  CliInstallStatus,
  ClientSurface,
  CommandView,
  ConfigSyncConfig,
  ConnectionState,
  ContextState,
  DiffContentData,
  ExtensionsState,
  FileCandidate,
  HostIdeKind,
  Item,
  Locale,
  MarkdownPreviewData,
  McpMarketDetail,
  MemoryState,
  ModelState,
  OrchestrationBriefingView,
  OrchestrationExecutionMode,
  PaneSessionSnapshot,
  PendingInteraction,
  PermissionState,
  PortsState,
  PreferencesState,
  PrivacyPreviewResult,
  ProjectsState,
  PromptImage,
  ProviderModelItem,
  ProvidersState,
  QuotaView,
  RemoteFileEntry,
  RemoteScope,
  RemoteState,
  RemoteStorageBreadcrumb,
  RemoteStoragesState,
  RoutingDecisionTrace,
  RuntimeStatus,
  SessionHeader,
  SessionListItem,
  SessionRelocationPlan,
  SessionRelocationRecord,
  SkillMarketDetail,
  SourceControlCiLogsResult,
  SourceControlCommitDetailView,
  SourceControlCommitFileView,
  SourceControlCommitView,
  SourceControlPrReviewsResult,
  SplitLayoutKind,
  SplitSlotDescriptor,
  SubSessionsState,
  TabsState,
  TerminalState,
  UsageSummaryView,
  WorkbenchModule,
  WorkbenchState,
  WorkflowStepSpec,
  WorkspaceContentMatch,
  WorkspaceState,
} from '@harness-deck/shared';

export type SettingsTab =
  | 'appearance'
  | 'notifications'
  | 'remote'
  | 'agents'
  | 'accounts'
  | 'providers'
  | 'session'
  | 'memory'
  | 'commands'
  | 'projects'
  | 'other';

export type RightPanelTab = 'files' | 'git' | 'terminal' | 'browser' | 'canvas';

export interface RightPanelTabItem {
  readonly id: string;
  readonly kind: RightPanelTab;
  readonly terminalSessionId?: string;
}

export type WorkbenchTabModule = 'overview' | 'artifacts' | 'schedules' | 'marketplace' | 'agents' | 'circle';

export interface WorkbenchTabItem {
  readonly id: string;
  readonly module: WorkbenchTabModule;
  readonly inspectScheduleRuleId?: string;
}

export interface PanelDirState {
  readonly items: readonly FileCandidate[];
  readonly loading: boolean;
  readonly loaded: boolean;
  readonly truncated?: boolean;
  readonly error?: string;
}

export interface PanelFilesState {
  /** 按规范化相对目录路径索引（`''` 代表根目录）的目录内容缓存。 */
  readonly dirs: Readonly<Record<string, PanelDirState>>;
  /** 搜索模式（query 非空）的文件名匹配结果状态。 */
  readonly search: {
    readonly requestId: number;
    readonly query: string;
    readonly items: readonly FileCandidate[];
    readonly loading: boolean;
    readonly truncated?: boolean;
    readonly error?: string;
  };
  /** 内容搜索模式（query 非空）的全文匹配行结果状态。 */
  readonly contentSearch: {
    readonly requestId: number;
    readonly query: string;
    readonly matches: readonly WorkspaceContentMatch[];
    readonly loading: boolean;
    readonly truncated?: boolean;
    readonly error?: string;
  };
  /** 宿主文件监听器推送的变更序号与受影响目录列表。 */
  readonly fsVersion: number;
  readonly changedDirs: readonly string[];
}

export interface OpenFileTab {
  readonly key: string;
  readonly data: DiffContentData;
  readonly pinned: boolean;
  readonly draft?: string;
  readonly saved?: string;
}

export interface FileReviewNote {
  readonly id: string;
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly snippet: string;
  readonly comment: string;
  readonly createdAt: number;
}

export interface BrowserFrameEvent {
  readonly tabId?: string;
  readonly data: string;
  readonly format?: 'png' | 'jpeg';
  readonly width: number;
  readonly height: number;
  readonly timestamp: number;
}

export interface BrowserInspectEvent {
  readonly mode: 'hover' | 'select' | 'annotate';
  readonly element?: BrowserDomElement;
  readonly implicit?: boolean;
}

export interface BrowserDomChildrenEvent {
  readonly selector: string;
  readonly children: readonly BrowserDomTreeNode[];
  readonly hasMore?: boolean;
}

export interface BrowserNetworkBodyEvent {
  readonly requestId: string;
  readonly body?: string;
  readonly base64Encoded?: boolean;
  readonly error?: string;
}

export interface BrowserConsoleObjectEvent {
  readonly requestId: string;
  readonly objectId: string;
  readonly properties?: readonly BrowserConsoleProperty[];
  readonly error?: string;
}

export interface BrowserConsoleCompletionsEvent {
  readonly requestId: string;
  readonly prefix: string;
  readonly items: readonly string[];
}

export interface BrowserElementScreenshotEvent {
  readonly requestId: string;
  readonly data?: string;
  readonly mediaType?: 'image/png';
  readonly error?: string;
}

export interface BrowserFindInPageEvent {
  readonly query: string;
  readonly activeIndex: number;
  readonly total: number;
}

export interface QuotaFetchResult {
  readonly requestId: number;
  readonly quota?: QuotaView;
  readonly error?: string;
}

export interface Toast {
  readonly id: number;
  readonly level: 'info' | 'error';
  readonly text: string;
}

export interface OverviewDoneEntry {
  readonly id: string;
  readonly kind: 'blocking' | 'message';
  readonly title: string;
  readonly outcome: string;
  readonly answeredAt: number;
  readonly projectName?: string;
  readonly backendName?: string;
  readonly backendId?: string;
  readonly sessionId?: string;
  readonly projectPath?: string;
  readonly ruleId?: string;
  readonly summary?: string;
}

export type OverviewTab = 'open' | 'panorama' | 'done';

export interface OverviewUiState {
  readonly tab: OverviewTab;
  readonly deferredIds: readonly string[];
  readonly doneItems: readonly OverviewDoneEntry[];
  readonly selectedOpenId?: string;
  readonly selectedDoneId?: string;
}

export interface MarkdownImageEntry {
  readonly status: 'loading' | 'loaded' | 'error';
  readonly dataUrl?: string;
  readonly resolvedPath?: string;
  readonly version?: string;
  readonly error?: string;
}

export interface WorkflowDraftState {
  readonly steps: readonly WorkflowStepSpec[];
  readonly mode: OrchestrationExecutionMode;
  readonly recipeName?: string;
  readonly selectedStepId?: string;
}

export interface ViewState {
  readonly hostKind: HostIdeKind;
  readonly clientSurface: ClientSurface;
  readonly clientScope: RemoteScope;
  readonly ready: boolean;
  readonly runtime: RuntimeStatus;
  readonly connection: ConnectionState;
  readonly sessions: readonly SessionListItem[];
  readonly tabs: TabsState;
  /** 桌面端/宽屏多窗格分屏布局与各窗格槽位绑定的标签 key。 */
  readonly splitLayout: SplitLayoutKind;
  readonly splitSlotKeys: readonly string[];
  /** 异构分屏槽位描述符（chat / diff / terminal / browser，F4）。 */
  readonly splitSlots: readonly SplitSlotDescriptor[];
  readonly paneSnapshots: Readonly<Record<string, PaneSessionSnapshot>>;
  /** 可选的底层和当前底层。 */
  readonly backends: BackendsState;
  /** 第三方编程套餐与自定义模型服务商及智能体绑定。 */
  readonly providers: ProvidersState;
  /** 各智能体官方渠道多账号管理与渠道路由状态。 */
  readonly accounts: AccountsState;
  /** 技能（SKILL.md）与统一 MCP 服务器状态。 */
  readonly extensions: ExtensionsState;
  /** 最近一次「从接口获取模型」的结果。 */
  readonly providerFetchResult?: {
    readonly requestId: number;
    readonly models: readonly ProviderModelItem[];
    readonly error?: string;
  };
  /** 最近一次「测试路由组」的结果。 */
  readonly routingGroupTestResult?: {
    readonly requestId: number;
    readonly groupId: string;
    readonly ok: boolean;
    readonly decision?: RoutingDecisionTrace;
    readonly error?: string;
  };
  /** 最近一次「隐私脱敏实时沙盒预览」的结果。 */
  readonly privacyPreviewResult?: {
    readonly requestId: number;
    readonly result: PrivacyPreviewResult;
  };
  /** 最近一次「导出官方账号」的结果。 */
  readonly accountsExportResult?: {
    readonly requestId: number;
    readonly json: string;
    readonly count: number;
    readonly includesSecrets: boolean;
  };
  /** 最近一次主动查询的本地用量与费用汇总。 */
  readonly usageSummaryResult?: {
    readonly requestId: number;
    readonly summary: UsageSummaryView;
  };
  /** 最近一次导出的本地用量 CSV 内容。 */
  readonly usageCsvExportResult?: {
    readonly requestId: number;
    readonly csv: string;
    readonly count: number;
  };
  /** 最近一次加密配置同步（推送/拉取）结果。 */
  readonly configSyncResult?: {
    readonly requestId: number;
    readonly direction: 'push' | 'pull';
    readonly ok: boolean;
    readonly message: string;
    readonly syncedAt?: number;
    readonly config?: ConfigSyncConfig;
  };
  /** 最近一次项目会话搬迁预览结果。 */
  readonly sessionRelocationPreview?: {
    readonly requestId: number;
    readonly plan?: SessionRelocationPlan;
    readonly error?: string;
  };
  /** 最近一次项目会话搬迁执行/回滚结果。 */
  readonly sessionRelocationResult?: {
    readonly requestId: number;
    readonly action: 'execute' | 'rollback';
    readonly ok: boolean;
    readonly message: string;
    readonly record?: SessionRelocationRecord;
  };
  /** 最近一次官方订阅额度查询结果；`quota` 缺失表示不可用。 */
  readonly quotaFetchResult?: QuotaFetchResult;
  /** 按 requestId 索引的近期订阅额度查询结果，防止并发或乱序回包互相覆盖。 */
  readonly quotaFetchResults: Readonly<Record<number, QuotaFetchResult>>;
  readonly session: SessionHeader;
  readonly sessionKey: string;
  readonly items: readonly Item[];
  readonly models: ModelState;
  /** 当前会话等待处理的审批和提问。 */
  readonly interactions: readonly PendingInteraction[];
  readonly permissions: PermissionState;
  readonly workspace: WorkspaceState;
  readonly context: ContextState;
  readonly locale: Locale;
  readonly commands: readonly CommandView[];
  /** 最近一次 `@` 补全的结果。 */
  readonly fileCandidates: { readonly requestId: number; readonly items: readonly FileCandidate[] };
  /** 右侧面板「文件」标签页的工作区目录懒加载缓存与搜索结果。 */
  readonly panelFiles: PanelFilesState;
  /** 已配置的远端存储源列表（Google Cloud Storage / Google Drive / WebDAV）。 */
  readonly remoteStorages: RemoteStoragesState;
  /** 右侧面板当前正在浏览的远端文件目录内容。 */
  readonly remoteFiles: {
    readonly requestId: number;
    readonly storageId?: string;
    readonly dirPath: string;
    readonly breadcrumbs: readonly RemoteStorageBreadcrumb[];
    readonly items: readonly RemoteFileEntry[];
    readonly loading: boolean;
    readonly error?: string;
  };
  /** 最近一次本地或远端文件写操作结果（用于触发列表自动刷新）。 */
  readonly lastFileAction?: {
    readonly storageId: string;
    readonly action: 'upload' | 'download' | 'delete' | 'mkdir' | 'test' | 'create' | 'rename';
    readonly ok: boolean;
    readonly path?: string;
    readonly oldPath?: string;
    readonly n: number;
  };
  readonly toasts: readonly Toast[];
  /**
   * 把一段文字放进输入框；`n` 每次递增，输入框据此更新。
   * replace：「编辑后重发」和示例任务，换掉输入框里的内容；restore：消息没发出去，放回原文，输入框里已经新写的内容保留在后面；append：在现有草稿末尾追加批注内容。
   * `afterTabChange`：若设为当前 `tabs.active`，则延后到新会话标签到达切换完毕后再填入，避免 `newSession` 切标签时被空白草稿覆盖。
   */
  readonly prefill: {
    readonly text: string;
    readonly n: number;
    readonly mode: 'replace' | 'restore' | 'append';
    readonly afterTabChange?: string;
  };
  /** Host 通过文件选择器传入的图片列表；`n` 每次递增，输入框据此追加。 */
  readonly pendingImages: { readonly images: readonly PromptImage[]; readonly n: number };
  /** Host 通过文件选择器传入的委派附件路径；`n` 每次递增，委派弹窗据此追加 `@path`。 */
  readonly pendingTaskFiles: { readonly paths: readonly string[]; readonly n: number };
  /** 按运行时缓存的模型与权限目录（智能体切换运行时时动态拉取并缓存）。 */
  readonly backendModelsCache: Readonly<
    Record<
      string,
      {
        readonly requestId: number;
        readonly models: ModelState;
        readonly permissions?: PermissionState;
      }
    >
  >;
  /** Host 要求聚焦输入框的次数，组件据此触发聚焦。 */
  readonly focusRequests: number;
  /** 设置页等入口请求在 Composer 打开的 Prompt App 参数化命令。 */
  readonly pendingPromptApp?: ChatCommand;
  readonly appearance: AppearanceState;
  readonly preferences: PreferencesState;
  readonly projects: ProjectsState;
  readonly workbench: WorkbenchState;
  readonly subSessions: SubSessionsState;
  /** 跨底层本地长期记忆状态（P1-5）。 */
  readonly memory?: MemoryState;
  /** 当前待确认的编排战前 Briefing（P1-6）。 */
  readonly orchestrationBriefing?: OrchestrationBriefingView;
  /** VanishGuard 累计拦截并自愈的异常消失次数（P0-3）。 */
  readonly vanishGuardHits?: number;
  readonly focusedSubSessionId?: string;
  readonly workflowDraft?: WorkflowDraftState;
  /** 按会话作用域（`${backendId}:${sessionId}` 或 `tab:${tabKey}`）隔离保存的多智能体编排草稿。 */
  readonly workflowDraftsByScope: Readonly<Record<string, WorkflowDraftState>>;
  readonly activeModule: WorkbenchModule;
  /** 顶部标签栏中已打开的多实例工作台模块页签（与会话页签同栏展示）。 */
  readonly workbenchTabs: readonly WorkbenchTabItem[];
  /** 当前激活的工作台模块页签 ID；未设置时表示激活会话页签。 */
  readonly activeWorkbenchTabId?: string;
  /** 顶部标签栏中会话页签 key 与工作台模块页签 id 的统一排序。 */
  readonly tabOrder: readonly string[];
  readonly moduleExplicit: boolean;
  readonly pendingCreateSchedule: boolean;
  readonly inspectScheduleRuleId?: string;
  readonly overviewUi: OverviewUiState;
  readonly rightPanelOpen: boolean;
  readonly rightPanelTabs: readonly RightPanelTab[];
  readonly rightPanelTabItems: readonly RightPanelTabItem[];
  readonly rightPanelTab: RightPanelTab;
  readonly rightPanelActiveTabId?: string;
  readonly rightPanelWidth?: number;
  readonly rightPanelExplicit: boolean;
  readonly settingsOpen: boolean;
  readonly settingsTab: SettingsTab;
  readonly markdownPreview?: MarkdownPreviewData & { readonly loading?: boolean };
  /** 工作台「产物」查看器当前请求的内容预览。 */
  readonly artifactPreview?: ArtifactPreviewData;
  readonly skillMarketDetail?: SkillMarketDetail;
  readonly mcpMarketDetail?: McpMarketDetail;
  readonly diffContent?: DiffContentData;
  /** 内置文件/Diff 查看器的多标签页列表与当前激活标签键（参考 Kettu FileTabBar）。 */
  readonly openFileTabs: readonly OpenFileTab[];
  readonly activeFileTabKey?: string;
  /** 代码审阅行级批注集合（参考 Kettu FileReviewDock，支持跨多文件汇总后一次发给智能体）。 */
  readonly fileReviews: readonly FileReviewNote[];
  readonly remote?: RemoteState;
  readonly circle?: CircleState;
  /** 当前激活的第三方声明式插件面板 ID（F9）。 */
  readonly activePluginPanelId?: string;
  /** 多 worktree 活跃开发端口聚合状态（F7）。 */
  readonly ports: PortsState;
  /** `halo` CLI PATH 安装状态（F2）。 */
  readonly cliStatus?: CliInstallStatus;
  /** 最近一次拉取的失败 CI 日志结果（F3）。 */
  readonly ciLogsResult?: SourceControlCiLogsResult;
  /** 最近一次拉取的 PR/MR 评审评论结果（F3）。 */
  readonly prReviewsResult?: SourceControlPrReviewsResult;
  /** 最近一次非 force 移除 worktree 被阻止时的详情（用于弹出 Force Remove 确认框，F1）。 */
  readonly worktreeRemoveBlocked?: {
    readonly path: string;
    readonly dirtyFilesCount: number;
    readonly unmergedCommitsCount: number;
    readonly reason: string;
    readonly n: number;
  };
  /** 最近一次插件安装/卸载/密钥/动作操作结果（F9）。 */
  readonly pluginActionResult?: {
    readonly pluginId?: string;
    readonly action: 'install' | 'uninstall' | 'saveSecret' | 'deleteSecret' | 'invoke' | 'refresh';
    readonly ok: boolean;
    readonly message?: string;
    readonly n: number;
  };
  /** 最近一次系统目录选择器选中的本地插件目录（F9）。 */
  readonly pickedPluginDir?: {
    readonly dirPath?: string;
    readonly n: number;
  };
  readonly terminal: TerminalState;
  /** 后台未选中终端的新输出未读标记（切到该终端时清除）。 */
  readonly terminalUnreadIds: Readonly<Record<string, boolean>>;
  /** 终端水平分屏的第二窗格会话 ID 与当前聚焦侧。 */
  readonly terminalSplitId?: string;
  readonly terminalFocusedSide: 'primary' | 'secondary';
  readonly browser: BrowserState;
  /** 按右侧栏浏览器标签 ID 隔离的各标签页状态（多开浏览器互不串页）。 */
  readonly browsersByTab: Readonly<Record<string, BrowserState>>;
  /** 按会话标签页 key 保存的已固定浏览器元素引用芯片（参考 Kettu）。 */
  readonly browserAnnotationsByTab: Readonly<Record<string, readonly BrowserElementAnnotation[]>>;
  /** 当前在内置浏览器中显式选中/高亮的区块快照（供 Composer 与 AI 自动读取）。 */
  readonly activeBrowserSelection?: BrowserElementAnnotation;
  /** 用户在 Composer 中主动临时排除的当前浏览器选中区块键（切换到新元素时自动恢复）。 */
  readonly activeBrowserSelectionExcludedKey?: string;
  readonly fileSavedResult?: {
    readonly path: string;
    readonly ok: boolean;
    readonly error?: string;
    readonly version?: string;
    readonly conflict?: boolean;
    readonly n: number;
  };
  readonly draftGeneratedResult?: {
    readonly requestId: number;
    readonly kind: 'commit' | 'pr';
    readonly message?: string;
    readonly title?: string;
    readonly body?: string;
    readonly error?: string;
  };
  readonly gitLogResult?: {
    readonly requestId: number;
    readonly commits: readonly SourceControlCommitView[];
    readonly hasMore: boolean;
    readonly append?: boolean;
    readonly error?: string;
  };
  readonly gitCommitDetailResult?: {
    readonly requestId: number;
    readonly detail?: SourceControlCommitDetailView;
    readonly error?: string;
  };
  readonly gitStashDetailResult?: {
    readonly requestId: number;
    readonly index: number;
    readonly files: readonly SourceControlCommitFileView[];
    readonly error?: string;
  };
  /** 图片内容缓存：`local:<localId>` 或 attachmentId → data URL；'loading' 读取中，'error' 读不到。 */
  readonly images: Readonly<Record<string, string>>;
  /** 会话 Markdown 中引用的本地/外部图片缓存：`src` → 加载状态与 data URL。 */
  readonly markdownImages: Readonly<Record<string, MarkdownImageEntry>>;
  /** 正在打开的 Diff：`key` 是 DiffRef 的 JSON，对应的行显示加载中。 */
  readonly openingDiff?: { readonly token: number; readonly key: string };
}
