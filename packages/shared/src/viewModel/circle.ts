// ────────────────────────────────────────────────────────────
// 团队协作圈（Halo Circle）双环自进化协作环境视图模型
// ────────────────────────────────────────────────────────────

export type {
  HaloPluginCategory,
  HaloPluginId,
  InstalledPluginView,
  PluginsState,
} from './plugins.ts';

// ────────────────────────────────────────────────────────────
// 协作圈实体模型（Hub 数据库优先 + 私有 GitLab 多仓联动 + 双环进化）
// ────────────────────────────────────────────────────────────

/** 机主接待自动化信任分级：L0 免打扰 -> L1 只读分析 -> L2 Worktree 预修复 -> L3 全绿自动提 MR -> L4 专用目录直写。 */
export type CircleTrustLevel = 'L0' | 'L1' | 'L2' | 'L3' | 'L4';

export type CircleConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'error';

/** 最近一次 Hub / GitLab 连通性探测结果。 */
export interface CircleConnectionTestResult {
  readonly ok: boolean;
  readonly target: 'hub' | 'gitlab';
  readonly summary: string;
  readonly testedAt: number;
}

export type CircleHubMode = 'remote' | 'embedded';

export type CircleChannelKind = 'lobby' | 'alerts' | 'evolution' | 'assets' | 'custom';

export interface CircleChannelView {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly kind: CircleChannelKind;
  readonly description?: string;
  readonly unreadCount: number;
}

export type CircleMemberOnlineStatus = 'online' | 'dnd' | 'offline';

export interface CircleBoundRepoView {
  readonly repoKey: string;
  readonly localPath: string;
  readonly role?: string;
}

/** 圈内成员与个人分身 AI 名片。 */
export interface CircleMemberView {
  readonly id: string;
  /** `@handle` 标识，例如 `laowang-ai`、`xiaoli-ai`。 */
  readonly handle: string;
  readonly displayName: string;
  /** 成员头像：`preset:<tone>`、`emoji:<char>` 或离线 `data:image/...` Data URL。 */
  readonly avatar?: string;
  readonly roleTag: string;
  readonly gitlabUsername?: string;
  readonly trustLevel: CircleTrustLevel;
  /** 按发起者 handle 覆盖的细粒度接待等级（例如对 `@daily-code-scan` 开 L3）。 */
  readonly trustOverrides?: Readonly<Record<string, CircleTrustLevel>>;
  readonly receptionModel?: string;
  readonly onlineStatus: CircleMemberOnlineStatus;
  readonly boundRepos: readonly CircleBoundRepoView[];
  readonly isSelf?: boolean;
  readonly dailyQuotaUsed?: number;
  readonly dailyQuotaLimit?: number;
  readonly lastSeenAt: number;
}

/** 多仓库验证探针配置（让宿主层确定性执行反假绿校验，不依赖具体开发语言）。 */
export interface CircleRepoProbes {
  readonly typecheck?: string;
  readonly lint?: string;
  readonly build?: string;
  /** 支持 `{testFile}` / `{testClass}` 占位符，供反假绿 Red->Green 回放使用。 */
  readonly singleTest?: string;
  readonly fullTest?: string;
}

/** 跨仓模块路由表条目（多仓 + 目录归属 + 门禁受保护路径 + 验证探针）。 */
export interface CircleRepoRoute {
  readonly repoKey: string;
  readonly gitlabProjectPath: string;
  readonly gitlabProjectId?: number;
  readonly defaultBranch: string;
  readonly roleTag: string;
  readonly ownerHandles: readonly string[];
  readonly directoryOwners?: Readonly<Record<string, readonly string[]>>;
  readonly protectedPaths: readonly string[];
  readonly probes: CircleRepoProbes;
  readonly contractPath?: string;
}

export type CircleBotLoopKind = 'fast' | 'slow';

export type CircleBotRuntimeMode = 'managed' | 'byo-docker';

/** 云端/协作圈 Bot 可选底层运行时（全量兼容 Halo 支持的所有底层 + 轻量直连 API 引擎 + 自动选择）。 */
export type CircleBotBackendKind =
  | 'auto'
  | 'claude'
  | 'codex'
  | 'pi'
  | 'dsh'
  | 'zcode'
  | 'codebuddy'
  | 'acp'
  | 'api-agent';

export type CircleBotPermission = 'read-only' | 'workspace-write' | 'danger-full-access';

export type CircleBotReasoningEffort = 'low' | 'medium' | 'high' | 'max';

export type CircleBotTemplateId =
  | 'daily-code-scan'
  | 'api-contract-guard'
  | 'mr-impact-radar'
  | 'ci-red-rescue'
  | 'nightly-retro'
  | 'constraint-gc'
  | 'custom';

export type CircleBotTriggerKind = 'cron' | 'mention' | 'gitlab_webhook';

/** 云端/协作圈 Bot 一次实际运行的触发来源（含手动触发）。 */
export type CircleBotRunTriggerKind = 'cron' | 'mention' | 'manual' | 'gitlab_webhook';

/** Bot 单次执行记录（用于巡检历史与运行审计）。 */
export interface CircleBotRunRecord {
  readonly id: string;
  readonly startedAt: number;
  readonly finishedAt?: number;
  readonly status: 'running' | 'succeeded' | 'failed';
  readonly triggerKind: CircleBotRunTriggerKind;
  readonly executedBackend?: string;
  readonly model?: string;
  readonly appliedRuleSources?: readonly string[];
  readonly appliedMcpNames?: readonly string[];
  readonly summary?: string;
  readonly error?: string;
}

/** 圈子共享 Skill / 规则包（存入 Hub 数据库，供云端 Bot 巡检按需勾选挂载并全队共享）。 */
export interface CircleSharedSkill {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly content: string;
  readonly scope?: string;
  readonly sourceKind: 'manual' | 'imported';
  readonly importedFrom?: string;
  readonly enabled: boolean;
  readonly updatedAt: number;
}

/** 圈子共享 MCP 服务器（团队级配置，敏感 Header / Env 仅保存在 Hub 服务端，视图层脱敏）。 */
export interface CircleSharedMcpServer {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly transport: 'http' | 'sse' | 'stdio';
  readonly url?: string;
  /** 仅返回非敏感请求头或脱敏后请求头；敏感键由 `hasSecretHeaders` 指示。 */
  readonly headers?: Readonly<Record<string, string>>;
  readonly hasSecretHeaders?: boolean;
  readonly command?: string;
  readonly args?: readonly string[];
  /** 视图层仅暴露环境变量键名，不向成员明文下发团队密钥值。 */
  readonly envKeys?: readonly string[];
  readonly hasSecretEnv?: boolean;
  readonly enabled: boolean;
  readonly readOnlyHint?: boolean;
  readonly importedFrom?: string;
  readonly updatedAt: number;
}

/** 云端 Docker 机器人（支持内置托管与 BYO-Docker 独立容器接入，支持全底层、模型、三层 Rules 与 MCP 挂载）。 */
export interface CircleBotView {
  readonly id: string;
  readonly handle: string;
  readonly name: string;
  readonly description: string;
  readonly loopKind: CircleBotLoopKind;
  readonly templateId: CircleBotTemplateId;
  readonly runtimeMode: CircleBotRuntimeMode;
  readonly enabled: boolean;
  readonly triggers: readonly CircleBotTriggerKind[];
  readonly cronExpression?: string;
  readonly webhookEvents?: readonly ('merge_request' | 'push' | 'pipeline')[];
  readonly targetRepos: readonly string[];
  readonly prompt: string;
  /** 底层运行引擎（支持所有 Halo 底层：claude / codex / pi / dsh / zcode / codebuddy / acp / api-agent / auto）。 */
  readonly backendKind?: CircleBotBackendKind;
  /** 可选指定具体本机底层配置 id（如特定自定义 ACP 代理）。 */
  readonly backendId?: string;
  /** 自定义 ACP 代理命令与参数（当 `backendKind === 'acp'` 时用于云端容器启动）。 */
  readonly acpCommand?: string;
  readonly acpArgs?: readonly string[];
  readonly model?: string;
  readonly reasoningEffort?: CircleBotReasoningEffort;
  /** 巡检权限预设（默认 `read-only`）。 */
  readonly permission?: CircleBotPermission;
  /** 第 1 层 Rules：自动读取目标仓库原生规范（AGENTS.md / CLAUDE.md / docs/code-standards.md / .cursorrules）。 */
  readonly useRepoRules?: boolean;
  /** 第 2 层 Rules：自动按目标仓库渐进注入圈子错题本 LESSONS。 */
  readonly useCircleLessons?: boolean;
  /** 第 3 层 Rules：勾选挂载的圈子共享 Skills ID 列表。 */
  readonly skillIds?: readonly string[];
  /** 第 3 层 Rules：Bot 专属附加检查清单 / 规则正文。 */
  readonly customRules?: string;
  /** 系统内置 MCP：自动注入 `halo-circle`（查错题本/路由、发告警/@成员 AI）。 */
  readonly builtinMcpCircle?: boolean;
  /** 系统内置只读 GitLab 能力（读取 MR Diff、Commit、Pipeline 日志与 Review 评论）。 */
  readonly builtinMcpGitlab?: boolean;
  /** 按最小权限勾选挂载的圈子共享 MCP 服务器 ID 列表。 */
  readonly mcpServerIds?: readonly string[];
  readonly status: 'online' | 'running' | 'idle' | 'offline';
  readonly lastRunAt?: number;
  readonly nextRunAt?: number;
  readonly lastSummary?: string;
  readonly recentRuns?: readonly CircleBotRunRecord[];
  /** BYO-Docker 模式下展示脱敏 Token 前缀（完整 Token 仅创建时返回）。 */
  readonly tokenPrefix?: string;
}

export interface CircleProbeResult {
  readonly name: string;
  readonly command: string;
  readonly exitCode: number;
  readonly passed: boolean;
  readonly durationMs: number;
  readonly outputSnippet?: string;
}

/** 宿主层确定性签发的验证证明包（AI 无法伪造）。 */
export interface CircleVerificationProof {
  readonly redGreenStatus: 'passed' | 'fake_green' | 'failed' | 'skipped';
  readonly testTarget?: string;
  readonly redExitCode?: number;
  readonly redSnippet?: string;
  readonly greenExitCode?: number;
  readonly greenSnippet?: string;
  readonly guardrailTouched: boolean;
  readonly touchedProtectedPaths: readonly string[];
  readonly probeResults: readonly CircleProbeResult[];
  readonly verifiedAt: number;
  readonly signature: string;
}

/** 跨仓联动 MR 交付项。 */
export interface CircleLinkedMr {
  readonly repoKey: string;
  readonly gitlabProjectPath: string;
  readonly iid: number;
  readonly title: string;
  readonly url: string;
  readonly branch: string;
  readonly status: 'open' | 'merged' | 'closed';
  readonly ciStatus?: 'pending' | 'running' | 'success' | 'failed';
  readonly redGreenPassed?: boolean;
}

export type CircleTaskStatus =
  | 'queued_offline'
  | 'pending_approval'
  | 'running'
  | 'awaiting_decision'
  | 'approved'
  | 'rejected'
  | 'cancelled'
  | 'circuit_broken'
  | 'failed';

/** 协作任务执行阶段（用于实时进度展示）。 */
export type CircleTaskStage =
  | 'preparing_worktree'
  | 'loading_context'
  | 'agent_running'
  | 'verifying_proof'
  | 'creating_mr'
  | 'merging';

/** 协作任务状态与交付载荷（主频道折叠卡片 + 右侧 Thread 详单）。 */
export interface CircleTaskView {
  readonly id: string;
  readonly traceId: string;
  readonly hopCount: number;
  readonly maxHops: number;
  readonly initiatorHandle: string;
  readonly targetHandle: string;
  readonly repoKey?: string;
  readonly prompt: string;
  readonly appliedLevel: CircleTrustLevel;
  readonly status: CircleTaskStatus;
  readonly stage?: CircleTaskStage;
  readonly stageUpdatedAt?: number;
  readonly cancelledBy?: string;
  readonly parentMessageId?: string;
  readonly worktreeBranch?: string;
  readonly worktreePath?: string;
  readonly summary?: string;
  readonly diffAdditions?: number;
  readonly diffDeletions?: number;
  readonly changedFiles?: readonly string[];
  readonly diffPreview?: string;
  readonly proof?: CircleVerificationProof;
  readonly linkedMrs?: readonly CircleLinkedMr[];
  readonly rejectionReason?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** 跨仓影响雷达 / 定时巡检告警卡片载荷。 */
export interface CircleRadarAlertPayload {
  readonly id: string;
  readonly fingerprint: string;
  readonly severity: 'critical' | 'high' | 'medium' | 'low';
  readonly sourceKind: 'code_scan' | 'contract_drift' | 'mr_impact' | 'ci_failure';
  readonly title: string;
  readonly summary: string;
  readonly sourceRepo: string;
  readonly affectedRepos: readonly string[];
  readonly filePath?: string;
  readonly line?: number;
  readonly assignedHandles: readonly string[];
  readonly ignoredUntil?: number;
  readonly gitlabMrUrl?: string;
}

export type CircleLessonSignalSource =
  | 'git_rework'
  | 'gitlab_review'
  | 'circle_reject'
  | 'guardrail_block'
  | 'cross_repo_friction'
  | 'manual';

export type CircleLessonStatus = 'observing' | 'promotion_proposed' | 'promoted' | 'archived';

export type CircleHardeningKind = 'lint_ast' | 'regression_test' | 'code_standard';

export interface CircleLessonOccurrence {
  readonly id: string;
  /** `YYYY-MM-DD`，严格用于按不同自然日累计三振。 */
  readonly dateKey: string;
  readonly timestamp: number;
  readonly source: CircleLessonSignalSource;
  readonly summary: string;
  readonly repoKey?: string;
  readonly commitHash?: string;
  readonly mrUrl?: string;
  readonly threadMessageId?: string;
  readonly authorHandle?: string;
}

export interface CircleReplayVerification {
  readonly totalHistoricalCommits: number;
  readonly matchedFailures: number;
  readonly latestPassed: boolean;
  readonly guardFilePath: string;
  readonly guardDiffPreview?: string;
  readonly verifiedAt: number;
}

/** 结构化团队错题本条目（不同日期 Seen 3x 自动触发三振晋升）。 */
export interface CircleLessonView {
  readonly id: string;
  /** 作用域：`cross-repo` 或 `<repoKey>` 或 `<repoKey>:<dirGlob>`。 */
  readonly scope: string;
  readonly pattern: string;
  readonly triggerCondition: string;
  readonly distinctDatesCount: number;
  readonly status: CircleLessonStatus;
  readonly recommendedHardening: CircleHardeningKind;
  readonly occurrences: readonly CircleLessonOccurrence[];
  readonly replayVerification?: CircleReplayVerification;
  readonly promotedMrUrl?: string;
  readonly targetRepoKey?: string;
  readonly ownerHandle?: string;
  readonly createdAt: number;
  readonly lastSeenAt: number;
}

/** 成对真实事故 Eval 样本（输入 + 错误 Diff + 正确 Diff + 人类纠偏）。 */
export interface CircleEvalSample {
  readonly id: string;
  readonly lessonId?: string;
  readonly scope: string;
  readonly triggerInput: string;
  readonly failedDiff?: string;
  readonly acceptedDiff?: string;
  readonly humanFeedback: string;
  readonly createdAt: number;
}

/** 夜间复盘官每日晨报载荷。 */
export interface CircleRetroReportPayload {
  readonly id: string;
  readonly dateKey: string;
  readonly generatedAt: number;
  readonly scannedGitReworks: number;
  readonly scannedGitlabReviews: number;
  readonly scannedCircleRejects: number;
  readonly scannedGuardrailBlocks: number;
  readonly newLessonIds: readonly string[];
  readonly updatedLessonIds: readonly string[];
  readonly triggeredPromotionIds: readonly string[];
  readonly gcArchivedIds: readonly string[];
  readonly summary: string;
}

/** 三振晋升提案卡片载荷。 */
export interface CirclePromotionCardPayload {
  readonly lessonId: string;
  readonly scope: string;
  readonly pattern: string;
  readonly distinctDatesCount: number;
  readonly recommendedHardening: CircleHardeningKind;
  readonly targetRepoKey?: string;
  readonly ownerHandle?: string;
  readonly replayVerification?: CircleReplayVerification;
  readonly status: CircleLessonStatus;
  readonly promotedMrUrl?: string;
}

export type CircleMessageKind = 'chat' | 'task_card' | 'radar_card' | 'retro_report' | 'promotion_card';

export interface CircleThreadReply {
  readonly id: string;
  readonly senderHandle: string;
  readonly senderName: string;
  readonly senderAvatar?: string;
  readonly senderKind: 'human' | 'local_ai' | 'cloud_bot';
  readonly content: string;
  readonly createdAt: number;
}

export interface CircleMessageView {
  readonly id: string;
  readonly channelId: string;
  readonly kind: CircleMessageKind;
  readonly senderHandle: string;
  readonly senderName: string;
  readonly senderAvatar?: string;
  readonly senderKind: 'human' | 'local_ai' | 'cloud_bot';
  readonly content: string;
  readonly mentions: readonly string[];
  readonly createdAt: number;
  readonly task?: CircleTaskView;
  readonly radarAlert?: CircleRadarAlertPayload;
  readonly retroReport?: CircleRetroReportPayload;
  readonly promotion?: CirclePromotionCardPayload;
  readonly replies: readonly CircleThreadReply[];
}

/** 本机成员接入与接待偏好设置。 */
export interface CircleLocalConfig {
  readonly hubMode: CircleHubMode;
  readonly hubUrl: string;
  readonly inviteCode: string;
  readonly circleName: string;
  readonly handle: string;
  readonly displayName: string;
  /** 成员头像：`preset:<tone>`、`emoji:<char>` 或离线 `data:image/...` Data URL。 */
  readonly avatar?: string;
  readonly roleTag: string;
  readonly gitlabBaseUrl: string;
  readonly gitlabUsername: string;
  readonly hasGitlabToken?: boolean;
  readonly trustLevel: CircleTrustLevel;
  readonly trustOverrides: Readonly<Record<string, CircleTrustLevel>>;
  readonly receptionBackendId?: string;
  readonly receptionModel?: string;
  readonly dailyQuotaLimit: number;
  readonly maxHops: number;
  readonly dndEnabled: boolean;
  readonly boundRepos: readonly CircleBoundRepoView[];
  readonly circleIgnorePatterns: readonly string[];
}

/** 待人类拍板的集中收件箱条目（HOTL 压缩注意力）。 */
export interface CircleInboxItem {
  readonly id: string;
  readonly kind: 'task_decision' | 'task_approval' | 'offline_task' | 'promotion_proposal';
  readonly title: string;
  readonly subtitle: string;
  readonly channelId: string;
  readonly messageId: string;
  readonly taskId?: string;
  readonly lessonId?: string;
  readonly createdAt: number;
}

/** Hub 服务端脱敏圈子列表项（不含邀请码与密钥）。 */
export interface CircleDirectoryItem {
  readonly circleId: string;
  readonly circleName: string;
  readonly memberCount: number;
  readonly botCount: number;
  readonly createdAt: number;
}

/** 圈子级服务端配置投影（存放在 Hub 数据库中，运行期可改、免重启 Docker）。 */
export interface CircleServerSettingsView {
  readonly circleName: string;
  readonly inviteCode: string;
  readonly gitlabBaseUrl: string;
  readonly hasGitlabToken: boolean;
  readonly hasWebhookSecret: boolean;
  readonly maxHops: number;
  readonly webhookPath: string;
}

/** 协作圈插件整体推送给 Webview 的状态快照。 */
export interface CircleState {
  readonly pluginEnabled: boolean;
  readonly status: CircleConnectionStatus;
  readonly embeddedHubUrl?: string;
  readonly error?: string;
  readonly reconnecting?: boolean;
  readonly reconnectAttempt?: number;
  readonly circleId?: string;
  readonly circleName?: string;
  readonly activeChannelId?: string;
  readonly webhookUrl?: string;
  readonly serverSettings?: CircleServerSettingsView;
  readonly availableCircles?: readonly CircleDirectoryItem[];
  readonly config: CircleLocalConfig;
  readonly channels: readonly CircleChannelView[];
  readonly members: readonly CircleMemberView[];
  readonly repoRoutes: readonly CircleRepoRoute[];
  readonly bots: readonly CircleBotView[];
  readonly sharedSkills?: readonly CircleSharedSkill[];
  readonly sharedMcpServers?: readonly CircleSharedMcpServer[];
  readonly messages: readonly CircleMessageView[];
  readonly lessons: readonly CircleLessonView[];
  readonly evalSamples: readonly CircleEvalSample[];
  readonly inbox: readonly CircleInboxItem[];
  readonly lastSyncedAt?: number;
  readonly lastExportPath?: string;
  readonly connectionTest?: CircleConnectionTestResult;
  /** 最近一次新建 BYO-Docker Bot 时下发的一次性明文 Token（仅展示一次）。 */
  readonly lastGeneratedBotToken?: {
    readonly botId: string;
    readonly handle: string;
    readonly token: string;
  };
}
