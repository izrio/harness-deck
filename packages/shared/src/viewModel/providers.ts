/** 设置 -> Agent -> 服务商与官方渠道多账号管理视图模型。 */

import type { QuotaView } from './chat.ts';

// ────────────────────────────────────────────────────────────
// 设置 -> Agent -> 服务商（第三方编程套餐与自定义模型接口）
// ────────────────────────────────────────────────────────────

export type ProviderProtocol = 'anthropic' | 'openai-chat' | 'openai-responses' | 'gemini';

export type ProviderProxyMode = 'follow' | 'direct' | 'custom';

export type ProviderKeyRotation = 'rotate' | 'order';

/** 多 API Key 池的持久化非敏感槽位元数据（明文 Key 仅存宿主 SecretStorage）。 */
export interface ProviderApiKeySlotConfig {
  readonly id: string;
  readonly label?: string;
  /** 仅展示前缀+尾号的脱敏预览（如 `sk-a...9f4a`），不含完整密钥。 */
  readonly maskedPreview?: string;
  readonly disabled?: boolean;
}

/** 下发给 Webview 的多 API Key 槽位状态视图。 */
export interface ProviderApiKeySlotView extends ProviderApiKeySlotConfig {
  readonly hasSecret: boolean;
  readonly cooldownUntil?: number;
  readonly cooldownReason?: string;
}

/** 灵活模型映射规则（支持精确匹配与通配符，如 `claude-opus-*` -> `anthropic/claude-opus-4.6`）。 */
export interface ProviderModelMappingRule {
  readonly pattern: string;
  readonly target: string;
}

export type RoutingStrategy = 'smart' | 'order' | 'rotate' | 'usage' | 'pace';

export interface RoutingGroupMember {
  readonly id: string;
  readonly providerId: string;
  readonly model: string;
  readonly weight?: number;
  readonly disabled?: boolean;
}

/** 命名路由组配置（虚拟模型 ID 为 `group/<id>`）。 */
export interface RoutingGroupConfig {
  readonly id: string;
  readonly name: string;
  readonly strategy: RoutingStrategy;
  /** 会话级 Prompt Cache 粘性保护（默认 true）：命中健康缓存成员时优先留在同一上游。 */
  readonly cacheSticky?: boolean;
  readonly members: readonly RoutingGroupMember[];
  readonly description?: string;
}

export interface RoutingDecisionTrace {
  readonly id: string;
  readonly timestamp: number;
  readonly groupId: string;
  readonly groupName: string;
  readonly strategy: RoutingStrategy;
  readonly selectedProviderId: string;
  readonly selectedProviderName?: string;
  readonly selectedModel: string;
  readonly reason: string;
  readonly cacheStickyHit?: boolean;
  readonly latencyMs?: number;
  readonly status?: number;
  readonly fallbackUsed?: boolean;
  readonly backendId?: string;
}

export interface RoutingGroupMemberRuntime {
  readonly memberId: string;
  readonly providerId: string;
  readonly model: string;
  readonly healthy: boolean;
  readonly latencyMs?: number;
  readonly cooldownUntil?: number;
  readonly recentRequests?: number;
  readonly active?: boolean;
}

export interface RoutingGroupView extends RoutingGroupConfig {
  readonly virtualModelId: string;
  readonly lastDecision?: RoutingDecisionTrace;
  readonly memberStats?: readonly RoutingGroupMemberRuntime[];
}

export interface ProviderFailoverAttempt {
  readonly providerId: string;
  readonly providerName?: string;
  readonly status?: number;
  readonly durationMs?: number;
  readonly error?: string;
  readonly skippedCooldown?: boolean;
}

export interface ProviderCooldownStatus {
  readonly providerId: string;
  readonly until: number;
  readonly reason: string;
  readonly consecutiveFailures: number;
}

export type PrivacyMaskAction = 'mask' | 'warn' | 'block' | 'off';

export type PrivacyCategoryKey = 'secrets' | 'emails' | 'ips' | 'custom';

export interface PrivacyCategoryActions {
  readonly secrets: PrivacyMaskAction;
  readonly emails: PrivacyMaskAction;
  readonly ips: PrivacyMaskAction;
  readonly custom: PrivacyMaskAction;
}

export interface PrivacyMaskingConfig {
  readonly enabled: boolean;
  readonly maskSecrets: boolean;
  readonly maskEmails: boolean;
  readonly maskIps: boolean;
  /** 分级动作策略（缺省时由布尔开关推导为 `mask` / `off`）。 */
  readonly actions?: PrivacyCategoryActions;
  readonly customTerms: readonly string[];
  readonly neverMask: readonly string[];
}

/** 近期隐私脱敏/拦截审计记录（仅驻留内存环形缓冲，绝不落盘或保留原始明文）。 */
export interface PrivacyAuditEntry {
  readonly id: string;
  readonly timestamp: number;
  readonly action: 'masked' | 'warned' | 'blocked';
  readonly categories: readonly PrivacyCategoryKey[];
  readonly matchCount: number;
  /** 安全脱敏摘要（仅类型、脱敏前缀与长度，绝无完整原文）。 */
  readonly previewHints?: readonly string[];
  readonly providerId?: string;
  readonly providerName?: string;
  readonly backendId?: string;
  readonly model?: string;
}

export interface PrivacyPreviewMatch {
  readonly category: PrivacyCategoryKey;
  readonly action: PrivacyMaskAction;
  readonly placeholder?: string;
  readonly hint: string;
}

export interface PrivacyPreviewResult {
  readonly outputText: string;
  readonly maskedCount: number;
  readonly warnedCount: number;
  readonly blocked: boolean;
  readonly blockedCategories: readonly PrivacyCategoryKey[];
  readonly matches: readonly PrivacyPreviewMatch[];
}

export type UsageLedgerRange = '24h' | '7d' | '30d' | 'all';

export interface UsageBudgetConfig {
  readonly dailyUsd?: number;
  readonly monthlyUsd?: number;
}

export interface UsageBreakdownRow {
  readonly key: string;
  readonly label: string;
  readonly requests: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens: number;
  readonly costUsd: number;
}

export interface UsageDailyPoint {
  readonly date: string;
  readonly requests: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly costUsd: number;
}

export interface UsageSummaryView {
  readonly range: UsageLedgerRange;
  readonly generatedAt: number;
  readonly totalRequests: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly totalCacheReadTokens: number;
  readonly totalCacheWriteTokens: number;
  readonly totalReasoningTokens: number;
  readonly cacheHitRate: number;
  readonly totalCostUsd: number;
  readonly todayCostUsd: number;
  readonly monthCostUsd: number;
  readonly budget?: UsageBudgetConfig;
  readonly budgetAlert?: 'daily' | 'monthly';
  readonly byModel: readonly UsageBreakdownRow[];
  readonly byBackend: readonly UsageBreakdownRow[];
  readonly byProvider: readonly UsageBreakdownRow[];
  readonly byProject: readonly UsageBreakdownRow[];
  readonly byDay: readonly UsageDailyPoint[];
}

export interface ConfigSyncConfig {
  readonly enabled: boolean;
  readonly storageId?: string;
  readonly remoteFileName?: string;
  readonly includeSecrets: boolean;
  readonly autoSyncIntervalMin: number;
  readonly hasPassphrase?: boolean;
  readonly lastSyncAt?: number;
  readonly lastSyncAction?: 'push' | 'pull';
  readonly lastSyncOk?: boolean;
  readonly lastSyncMessage?: string;
}

export interface SessionRelocationTargetItem {
  readonly store: 'claude' | 'codebuddy' | 'halo-registry' | 'halo-projects';
  readonly sourcePath: string;
  readonly targetPath: string;
  readonly sessionCount: number;
  readonly hasConflict: boolean;
}

export interface SessionRelocationPlan {
  readonly oldPath: string;
  readonly newPath: string;
  readonly items: readonly SessionRelocationTargetItem[];
  readonly totalSessions: number;
  readonly warnings: readonly string[];
}

export interface SessionRelocationRecord {
  readonly id: string;
  readonly oldPath: string;
  readonly newPath: string;
  readonly migratedAt: number;
  readonly totalSessions: number;
  readonly backupDir: string;
  readonly rolledBack?: boolean;
}

export interface ProviderModelItem {
  readonly id: string;
  readonly name?: string;
  /** 上下文上限（如 "200k"、"1M" 或数字字符串）。 */
  readonly contextWindow?: string;
  /** 最大输出上限（如 "64k"、"128k" 或数字字符串）。 */
  readonly maxOutputTokens?: string;
  /** 思考档位列表（如 ["low", "medium", "high"]）。 */
  readonly efforts?: readonly string[];
  /** 是否支持图片输入。 */
  readonly vision?: boolean;
}

/** 写入设置 `harnessDeck.providers` 的服务商非敏感配置（API Key 仅保存在本机 SecretStorage）。 */
export interface ProviderConfig {
  readonly id: string;
  readonly name: string;
  readonly presetId?: string;
  readonly anthropicUrl?: string;
  readonly openaiChatUrl?: string;
  readonly openaiResponsesUrl?: string;
  /** Google Gemini 原生协议地址（如 https://generativelanguage.googleapis.com/v1beta）。 */
  readonly geminiUrl?: string;
  /** 是否将该服务商的 OpenAI Chat Completions 接口通过本地网关转换为 Claude (Anthropic) 协议。 */
  readonly convertOpenaiToAnthropic?: boolean;
  /** 主服务商遇到 429/5xx 或首包超时时的有序故障转移备用服务商 id 列表。 */
  readonly fallbackProviderIds?: readonly string[];
  /** 触发 429/5xx 熔断冷却的基础秒数（默认 60 秒，连续失败指数退避）。 */
  readonly cooldownSeconds?: number;
  /** 故障转移前的首包响应超时（毫秒，防止卡在空思考/保活流上阻塞切换）。 */
  readonly answerTimeoutMs?: number;
  /** 单服务商独立代理模式：`follow` 跟随全局、`direct` 直连绕过代理、`custom` 使用 `proxyUrl`。 */
  readonly proxyMode?: ProviderProxyMode;
  /** 当 `proxyMode === 'custom'` 时的代理地址（支持 http / https / socks5 / socks5h）。 */
  readonly proxyUrl?: string;
  /** 自定义计费倍率（如 0.5 表示官方标价 5 折，0 表示免费额度；缺省为 1）。 */
  readonly priceRate?: number;
  /** 灵活模型映射规则表（支持精确名与 `*` 通配符），优先于默认/小模型回退。 */
  readonly modelMapping?: readonly ProviderModelMappingRule[];
  /** 多 API Key 槽位池（非敏感元数据；明文仅存本机 SecretStorage）。 */
  readonly keyPool?: readonly ProviderApiKeySlotConfig[];
  /** 多 Key 池调度策略：`rotate` 轮询或 `order` 顺序故障转移。 */
  readonly keyRotation?: ProviderKeyRotation;
  readonly models: readonly ProviderModelItem[];
  readonly defaultModel?: string;
  readonly smallModel?: string;
  /** 绑定的底层智能体 id 列表（如 ['dsh', 'claude', 'oh-my-pi', 'codebuddy']）。 */
  readonly boundBackendIds: readonly string[];
  /** 绑定的工作台智能体预设 id 列表（如 ['builtin-builder']）。 */
  readonly boundAgentIds?: readonly string[];
}

export interface ProviderView extends ProviderConfig {
  /** 本机安全凭据存储中是否已保存 API Key（含主 Key 或多 Key 池任一有效 Key；明文绝不下发到 Webview）。 */
  readonly hasApiKey: boolean;
  /** 多 Key 池各槽位的运行时状态（脱敏预览、是否已有密钥、429 冷却倒计时）。 */
  readonly keyPoolViews?: readonly ProviderApiKeySlotView[];
  /** 当前已启用且配置了密钥的活跃 Key 数量。 */
  readonly activeKeyCount?: number;
}

export interface ProviderGatewayLogEntry {
  readonly id: string;
  readonly timestamp: number;
  readonly level: 'info' | 'warn' | 'error';
  readonly providerId: string;
  readonly providerName?: string;
  readonly protocol: ProviderProtocol;
  readonly converted?: boolean;
  readonly method: string;
  readonly path: string;
  readonly targetUrl?: string;
  readonly requestModel?: string;
  readonly mappedModel?: string;
  readonly status?: number;
  readonly durationMs?: number;
  readonly message: string;
  readonly detail?: string;
  readonly attempts?: readonly ProviderFailoverAttempt[];
  readonly maskedCount?: number;
  readonly continuedCount?: number;
  readonly usage?: {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly cacheReadTokens?: number;
    readonly cacheWriteTokens?: number;
    readonly reasoningTokens?: number;
    readonly costUsd?: number;
  };
}

export interface ProvidersState {
  readonly items: readonly ProviderView[];
  /** 是否启用本地协议转换网关（支持 Anthropic ↔ OpenAI ↔ Gemini 双向协议转换，默认 false）。 */
  readonly protocolGatewayEnabled?: boolean;
  /** 本地网关当前监听地址（已启动时存在，如 http://127.0.0.1:xxxxx）。 */
  readonly protocolGatewayOrigin?: string;
  /** 本地网关最近的请求与协议转换日志。 */
  readonly gatewayLogs?: readonly ProviderGatewayLogEntry[];
  /** 是否启用流式截断自动续传（仅对支持 prefill 的协议/服务商生效）。 */
  readonly streamContinuationEnabled?: boolean;
  /** 端侧可逆隐私脱敏网关配置（默认关闭）。 */
  readonly privacyMasking?: PrivacyMaskingConfig;
  /** 近期隐私脱敏/告警/拦截审计流（纯内存环形缓冲，不含明文）。 */
  readonly privacyAudit?: readonly PrivacyAuditEntry[];
  /** 命名路由组（虚拟模型 `group/<id>`）列表与实时运行态。 */
  readonly routingGroups?: readonly RoutingGroupView[];
  /** 最近若干次路由组决策轨迹（供拓扑页实时展示）。 */
  readonly recentRoutingDecisions?: readonly RoutingDecisionTrace[];
  /** 当前处于 429/5xx 冷却期的服务商状态列表。 */
  readonly cooldowns?: readonly ProviderCooldownStatus[];
  /** 本地持久化用量与成本账本汇总（最近 7 天默认快照）。 */
  readonly usageSummary?: UsageSummaryView;
  /** 跨设备零知识加密配置同步状态（依托远端存储源）。 */
  readonly configSync?: ConfigSyncConfig;
  /** 近期项目会话路径搬迁记录（可用于一键回滚）。 */
  readonly relocationHistory?: readonly SessionRelocationRecord[];
}

// ────────────────────────────────────────────────────────────
// 设置 -> Agent -> 账号（各智能体官方渠道多账号管理与渠道路由）
// ────────────────────────────────────────────────────────────

export type AccountRegion = 'cn' | 'ai' | 'internal';

export type AccountAuthStatus = 'authenticated' | 'expired' | 'unauthenticated' | 'logging-in' | 'unknown';

/** 写入设置 `harnessDeck.accounts` 的官方账号非敏感元数据（敏感凭据与密钥绝不写入此处）。 */
export interface AccountConfig {
  readonly id: string;
  readonly backendId: string;
  readonly label: string;
  /** 默认 false（仅隔离登录凭据，软链共享项目历史会话）；true 表示完全独立会话历史。 */
  readonly isolateSessions?: boolean;
  /** CodeBuddy 等支持多区域的官方渠道环境。 */
  readonly region?: AccountRegion;
  /** 自定义分类标签（如 主力 / 备用 / 团队），用于筛选与分组展示。 */
  readonly tags?: readonly string[];
  /** 可选账号备注信息（不含密钥）。 */
  readonly notes?: string;
  /** 是否临时禁用该账号（禁用后不参与低配额自动切号）。 */
  readonly disabled?: boolean;
  readonly createdAt: number;
}

/** 智能体当前的模型渠道绑定：使用官方渠道（指定或默认账号）还是第三方服务商。 */
export type BackendChannelBinding =
  | { readonly mode: 'official'; readonly accountId?: string }
  | { readonly mode: 'provider'; readonly providerId: string };

export type AccountAutoSwitchStrategy = 'highest-quota' | 'round-robin' | 'expiring-soon';

export type AccountCheckinOutcome = 'claimed' | 'done' | 'inactive' | 'ineligible' | 'failed';

/** 单账号最近一次每日签到状态（由宿主持久化并脱敏下发给 Webview）。 */
export interface AccountCheckinStatus {
  /** 所属签到自然日（北京时间 YYYY-MM-DD，用于跨天自动重置）。 */
  readonly day: string;
  /** 执行时间戳（epoch ms）。 */
  readonly at: number;
  readonly outcome: AccountCheckinOutcome;
  /** 本次或今日获得的积分（若接口返回）。 */
  readonly credit?: number;
  /** 连续签到天数（若接口返回）。 */
  readonly streak?: number;
  /** 服务端返回或宿主整理的脱敏提示文案（绝不含任何凭据原文）。 */
  readonly message?: string;
  /** 冷却/下次自动重试时间戳（epoch ms；手动立即签到可绕过）。 */
  readonly retryAfter?: number;
}

/** 参考 cockpit-tools 与 Magpie 的账号自动化策略（低配额自动切号 + 窗口紧迫度 + 缓存粘性 + 后台定时刷新 + 每日自动签到）。 */
export interface AccountAutomationConfig {
  readonly autoSwitchEnabled: boolean;
  /** 当活动账号最小剩余额度百分比 <= 该阈值时触发自动切号（0–50，默认 5）。 */
  readonly autoSwitchThresholdPercent: number;
  readonly autoSwitchStrategy: AccountAutoSwitchStrategy;
  /** 会话级 Prompt Cache 粘性保护：运行中或存在热缓存的会话仅在配额耗尽（0%）或凭据过期时切号，避免打穿缓存。 */
  readonly cacheStickySession?: boolean;
  /** 后台定时刷新所有官方账号额度的间隔分钟数；0 表示关闭。 */
  readonly autoRefreshIntervalMin: number;
  /** 开启 CodeBuddy 每日自动签到（北京时间每日每个可用账号自动领取一次）。 */
  readonly codebuddyAutoCheckin?: boolean;
  /** 最近一次自动切号记录。 */
  readonly lastAutoSwitch?: {
    readonly backendId: string;
    readonly fromAccountId: string;
    readonly toAccountId: string;
    readonly toLabel: string;
    readonly reason: 'quota-low' | 'expired';
    readonly at: number;
  };
}

/** 下发给 Webview 的脱敏官方账号视图模型（不含任何 Token、Cookie 或 API Key）。 */
export interface AccountView {
  readonly id: string;
  readonly backendId: string;
  readonly label: string;
  /** 是否为系统默认主目录中自动探测到的本机官方账号（不可删除，仅可登录/退出）。 */
  readonly isSystemDefault?: boolean;
  readonly isolateSessions?: boolean;
  readonly region?: AccountRegion;
  readonly tags?: readonly string[];
  readonly notes?: string;
  readonly disabled?: boolean;
  readonly status: AccountAuthStatus;
  /** 脱敏后的账号标识（如邮箱、用户名或掩码 Key）。 */
  readonly identity?: string;
  /** 订阅计划或认证方式（如 Max、Pro、Plus、Team、API Key）。 */
  readonly plan?: string;
  /** 凭据过期时间戳（epoch ms），未提供时为 undefined。 */
  readonly expiresAt?: number;
  /** 是否已配置额外凭据（例如 dsh 的官方 API Key 或 CodeBuddy 的 usage-cookie）。 */
  readonly hasSecret?: boolean;
  /** 是否已配置 CodeBuddy 额度查询 Cookie。 */
  readonly hasUsageCookie?: boolean;
  /** 最近一次查到的官方订阅额度。 */
  readonly quota?: QuotaView;
  /** 今日每日签到结果（仅支持签到的底层账号存在，按北京时间自然日重置）。 */
  readonly checkin?: AccountCheckinStatus;
  readonly checkedAt?: number;
  readonly createdAt?: number;
  readonly error?: string;
}

/** 官方登录流程的实时状态，用于前端登录弹窗展示授权链接、设备码或终端引导。 */
export interface AccountLoginProgress {
  readonly accountId: string;
  readonly backendId: string;
  readonly phase: 'starting' | 'waiting-browser' | 'waiting-terminal' | 'verifying' | 'succeeded' | 'failed' | 'cancelled';
  readonly authUrl?: string;
  readonly deviceCode?: string;
  readonly command?: string;
  readonly message?: string;
  /** 官方 CLI 正在等待用户粘贴浏览器授权后得到的授权码（或回调页完整网址），例如 `agy acp --login`。 */
  readonly needsAuthCode?: boolean;
  /** 用户点击「立即检测」后仍未检测到新凭据的次数，用于在弹窗内即时提示。 */
  readonly notDetectedCount?: number;
  /** 提交授权码失败（进程已退出、未处于等待状态或输入无效）的次数，用于前端立即解锁输入框。 */
  readonly codeRejectedCount?: number;
}

/** 一键场景方案中单个底层智能体的快照配置。 */
export interface SceneProfileBackendEntry {
  readonly backendId: string;
  readonly channel: BackendChannelBinding;
  readonly model?: string;
  readonly reasoningEffort?: string;
}

/** 一键场景方案（Profile）：保存多底层渠道/账号/模型/推理强度及可选隐私开关快照。 */
export interface SceneProfile {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly icon?: 'bolt' | 'wallet' | 'layers' | 'shield' | 'sparkles';
  readonly entries: readonly SceneProfileBackendEntry[];
  /** 可选：切换该方案时同步开启/关闭端侧隐私脱敏；undefined 表示保持现状。 */
  readonly privacyMaskingEnabled?: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface SceneProfilesState {
  readonly items: readonly SceneProfile[];
  readonly activeProfileId?: string;
  readonly previousProfileId?: string;
}

export interface AccountsState {
  readonly items: readonly AccountView[];
  /** 每个底层智能体当前激活的渠道路由（backendId -> official/provider）。 */
  readonly channels: Readonly<Record<string, BackendChannelBinding>>;
  /** 低配额自动切号与后台定时刷新策略。 */
  readonly automation?: AccountAutomationConfig;
  /** 一键场景方案列表与当前激活态。 */
  readonly profiles?: SceneProfilesState;
  /** 正在进行的官方登录任务状态。 */
  readonly loginProgress?: AccountLoginProgress;
  /** 正在批量刷新账号状态与额度。 */
  readonly checking?: boolean;
  /** 正在单独刷新的账号 id 列表。 */
  readonly refreshingIds?: readonly string[];
  /** 正在执行每日签到的账号 id 列表。 */
  readonly checkinInFlightIds?: readonly string[];
}
