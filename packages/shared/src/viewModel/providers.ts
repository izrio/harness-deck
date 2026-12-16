/** 设置 -> Agent -> 服务商与官方渠道多账号管理视图模型。 */

import type { QuotaView } from './chat.ts';

// ────────────────────────────────────────────────────────────
// 设置 -> Agent -> 服务商（第三方编程套餐与自定义模型接口）
// ────────────────────────────────────────────────────────────

export type ProviderProtocol = 'anthropic' | 'openai-chat' | 'openai-responses';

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
  /** 是否将该服务商的 OpenAI Chat Completions 接口通过本地网关转换为 Claude (Anthropic) 协议。 */
  readonly convertOpenaiToAnthropic?: boolean;
  readonly models: readonly ProviderModelItem[];
  readonly defaultModel?: string;
  readonly smallModel?: string;
  /** 绑定的底层智能体 id 列表（如 ['dsh', 'claude', 'oh-my-pi', 'codebuddy']）。 */
  readonly boundBackendIds: readonly string[];
  /** 绑定的工作台智能体预设 id 列表（如 ['builtin-builder']）。 */
  readonly boundAgentIds?: readonly string[];
}

export interface ProviderView extends ProviderConfig {
  /** 本机安全凭据存储中是否已保存 API Key（明文绝不下发到 Webview）。 */
  readonly hasApiKey: boolean;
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
}

export interface ProvidersState {
  readonly items: readonly ProviderView[];
  /** 是否启用本地协议转换网关（OpenAI 兼容 -> Claude Anthropic，默认 false）。 */
  readonly protocolGatewayEnabled?: boolean;
  /** 本地网关当前监听地址（已启动时存在，如 http://127.0.0.1:xxxxx）。 */
  readonly protocolGatewayOrigin?: string;
  /** 本地网关最近的请求与协议转换日志。 */
  readonly gatewayLogs?: readonly ProviderGatewayLogEntry[];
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

export type AccountAutoSwitchStrategy = 'highest-quota' | 'round-robin';

/** 参考 cockpit-tools 的账号自动化策略（低配额自动切号 + 后台定时刷新）。 */
export interface AccountAutomationConfig {
  readonly autoSwitchEnabled: boolean;
  /** 当活动账号最小剩余额度百分比 <= 该阈值时触发自动切号（0–50，默认 5）。 */
  readonly autoSwitchThresholdPercent: number;
  readonly autoSwitchStrategy: AccountAutoSwitchStrategy;
  /** 后台定时刷新所有官方账号额度的间隔分钟数；0 表示关闭。 */
  readonly autoRefreshIntervalMin: number;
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
}

export interface AccountsState {
  readonly items: readonly AccountView[];
  /** 每个底层智能体当前激活的渠道路由（backendId -> official/provider）。 */
  readonly channels: Readonly<Record<string, BackendChannelBinding>>;
  /** 低配额自动切号与后台定时刷新策略。 */
  readonly automation?: AccountAutomationConfig;
  /** 正在进行的官方登录任务状态。 */
  readonly loginProgress?: AccountLoginProgress;
  /** 正在批量刷新账号状态与额度。 */
  readonly checking?: boolean;
  /** 正在单独刷新的账号 id 列表。 */
  readonly refreshingIds?: readonly string[];
}
