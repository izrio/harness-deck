// ────────────────────────────────────────────────────────────
// 设置 -> 扩展（技能 Skills + MCP 服务器统一管理）
// ────────────────────────────────────────────────────────────

/** 从 Git 仓库或本地目录安装的 Agent Skill（SKILL.md）。 */
export interface InstalledSkillView {
  /** 唯一标识（规范化目录名）。 */
  readonly id: string;
  /** SKILL.md 中的名称。 */
  readonly name: string;
  /** SKILL.md 中的描述。 */
  readonly description: string;
  /** 来源 Git 仓库地址或本地目录路径。 */
  readonly repoUrl: string;
  /** 来源类型：默认 git，本地导入为 local。 */
  readonly sourceKind?: 'git' | 'local';
  /** 本地导入来源标记（如 Claude Code、Codex、本地目录等）。 */
  readonly importedFrom?: string;
  /** 分支、Tag 或 Commit 引用（可选）。 */
  readonly ref?: string;
  /** 仓库内的相对子目录路径（根目录为空或 undefined）。 */
  readonly subpath?: string;
  /** 安装或最近同步时的 Git commit 短哈希。 */
  readonly commit?: string;
  /** 本地已安装的 SKILL.md 绝对路径（支持面板内 Markdown 预览）。 */
  readonly skillMdPath: string;
  /** 是否启用（启用时在目标 Agent 启动时自动带上）。 */
  readonly enabled: boolean;
  /** 限定的目标 Agent id 列表；undefined 或空数组表示对所有 Agent 生效。 */
  readonly agents?: readonly string[];
  readonly installedAt: number;
  readonly updatedAt: number;
  /** 正在同步更新或移除。 */
  readonly busy?: 'updating' | 'removing';
}

/** 扫描 Git 仓库发现的候选 Skill。 */
export interface DiscoveredGitSkill {
  readonly name: string;
  readonly description: string;
  /** 仓库内的相对子目录路径（根目录为空字符串）。 */
  readonly subpath: string;
}

/** 从本机各 Agent 技能目录或用户选择的本地目录扫描出的可导入 SKILL.md 候选。 */
export interface SkillImportCandidate {
  readonly key: string;
  readonly name: string;
  readonly description: string;
  /** 技能目录绝对路径（内含 SKILL.md）。 */
  readonly sourceDir: string;
  readonly sourceAgentId: string;
  readonly sourceAgentName: string;
  /** 当前已安装技能列表中是否已存在同 ID 技能。 */
  readonly conflict?: boolean;
}

export type SkillMarketCategory = 'dev' | 'frontend' | 'docs' | 'design';

export type SkillMarketSort = 'all-time' | 'trending' | 'hot';

/** 技能市场中的单个可安装技能条目（实时对接 skills.sh 榜单与检索，支持离线精选兜底）。 */
export interface SkillMarketItem {
  readonly id: string;
  readonly name: string;
  readonly repo: string;
  readonly ref: string;
  readonly subpath: string;
  readonly category: SkillMarketCategory;
  readonly description: string;
  readonly descZh?: string;
  readonly descEn?: string;
  /** skills.sh 技能 slug（用于拼接 https://skills.sh/<repo>/<skillId> 详情地址）。 */
  readonly skillId?: string;
  /** skills.sh 详情页地址。 */
  readonly url?: string;
  /** 来自在线市场（如 skills.sh）的安装热度统计。 */
  readonly installs?: number;
  /** 官方/认证发布者标记（对齐 Kettu `trust === 'official' || 'verified'`）。 */
  readonly isOfficial?: boolean;
  /** 发布者显示名（如 Anthropic、OpenAI、Vercel Labs、Cloudflare 等）。 */
  readonly publisher?: string;
  /** skills.sh 近几周安装趋势。 */
  readonly weeklyInstalls?: readonly number[];
}

export interface SkillMarketState {
  readonly items: readonly SkillMarketItem[];
  readonly loading?: boolean;
  readonly source: 'online' | 'fallback';
  readonly sort?: SkillMarketSort;
  readonly query?: string;
  readonly page?: number;
  readonly total?: number;
  readonly hasMore?: boolean;
  readonly updatedAt?: number;
  readonly error?: string;
}

/** 技能市场单个条目的完整详情（点击技能卡片时按需拉取 SKILL.md 与仓库元信息）。 */
export interface SkillMarketDetail {
  readonly id: string;
  readonly name: string;
  readonly repo: string;
  readonly ref: string;
  readonly subpath: string;
  readonly skillId?: string;
  readonly url: string;
  readonly repoUrl: string;
  readonly description: string;
  readonly markdown?: string;
  readonly installs?: number;
  readonly isOfficial?: boolean;
  readonly installCommand: string;
  readonly loading?: boolean;
  readonly error?: string;
}

export interface SkillsState {
  readonly items: readonly InstalledSkillView[];
  readonly installing?: boolean;
  readonly scanning?: boolean;
  readonly scanned?: {
    readonly repoUrl: string;
    readonly ref?: string;
    readonly skills: readonly DiscoveredGitSkill[];
  };
  readonly scanningImport?: boolean;
  readonly importCandidates?: readonly SkillImportCandidate[];
  readonly scannedSources?: readonly string[];
  readonly market?: SkillMarketState;
  readonly error?: string;
}

export type McpTransport = 'stdio' | 'http' | 'sse';

/** 统一管理的一台 MCP 服务器配置。 */
export interface McpServerConfig {
  /** 唯一标识。 */
  readonly id: string;
  /** 传给 Agent 的 MCP 服务器名称（如 github、context7）。 */
  readonly name: string;
  readonly transport: McpTransport;
  /** stdio 模式可执行命令。 */
  readonly command?: string;
  /** stdio 模式命令参数。 */
  readonly args?: readonly string[];
  /** stdio 模式额外环境变量。 */
  readonly env?: Readonly<Record<string, string>>;
  /** http / sse 模式端点地址。 */
  readonly url?: string;
  /** http / sse 模式请求头。 */
  readonly headers?: Readonly<Record<string, string>>;
  /** 是否启用。 */
  readonly enabled: boolean;
  /** 启动时交给哪些 Agent（Backend id 列表）。 */
  readonly agents: readonly string[];
  /** 导入来源标记（如 Claude Code、Pi、DeepSeek 等）。 */
  readonly importedFrom?: string;
}

/** 从各 Agent 配置文件扫描出的可导入 MCP 服务器候选。 */
export interface McpImportCandidate {
  readonly key: string;
  readonly name: string;
  readonly transport: McpTransport;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly sourceAgentId: string;
  readonly sourceAgentName: string;
  readonly sourcePath: string;
  /** 当前统一列表中是否已存在同名服务器。 */
  readonly conflict?: boolean;
}

export type McpMarketCategory = 'dev' | 'web' | 'data' | 'collab';

/** MCP 市场中的单个服务器条目（实时对接 https://mcpmarket.com/zh，支持官方 Registry 与离线精选兜底）。 */
export interface McpMarketItem {
  readonly id: string;
  readonly name: string;
  readonly transport: McpTransport;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly envKeys?: readonly string[];
  readonly url?: string;
  readonly needsConfig?: boolean;
  readonly category: McpMarketCategory;
  readonly description: string;
  readonly descZh?: string;
  readonly descEn?: string;
  readonly version?: string;
  readonly repositoryUrl?: string;
  /** mcpmarket.com 详情 slug（如 context7-1）。 */
  readonly slug?: string;
  /** mcpmarket.com 详情页地址（如 https://mcpmarket.com/zh/server/context7-1）。 */
  readonly marketUrl?: string;
  /** 作者 / 组织名称（如 upstash）。 */
  readonly author?: string;
  /** 品牌图标标识（对齐 Kettu `brand`，如 github / notion / figma / linear / supabase 等）。 */
  readonly brand?: string;
  /** 官方/认证发布者标记（对齐 Kettu `LISTINGS[].official`）。 */
  readonly isOfficial?: boolean;
  /** GitHub Star 热度。 */
  readonly stars?: number;
  /** NPM 包名（如 @upstash/context7-mcp）。 */
  readonly npmPackage?: string;
}

export interface McpMarketState {
  readonly items: readonly McpMarketItem[];
  readonly loading?: boolean;
  readonly source: 'online' | 'fallback';
  readonly query?: string;
  readonly total?: number;
  readonly nextCursor?: string;
  readonly hasMore?: boolean;
  readonly updatedAt?: number;
  readonly error?: string;
}

/** MCP 市场单个服务器的完整详情（点击卡片时按需拉取 mcpmarket.com 详情页与 GitHub README）。 */
export interface McpMarketDetail {
  readonly id: string;
  readonly name: string;
  readonly slug?: string;
  readonly marketUrl: string;
  readonly repositoryUrl?: string;
  readonly websiteUrl?: string;
  readonly npmPackage?: string;
  readonly author?: string;
  readonly brand?: string;
  readonly stars?: number;
  readonly version?: string;
  readonly transport: McpTransport;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly envKeys?: readonly string[];
  readonly url?: string;
  readonly needsConfig?: boolean;
  readonly description: string;
  readonly features?: readonly string[];
  readonly markdown?: string;
  readonly installCommand?: string;
  readonly loading?: boolean;
  readonly error?: string;
}

export type McpConnectionStatus = 'idle' | 'connecting' | 'connected' | 'auth_required' | 'error';

/** MCP 服务器暴露的单个工具摘要信息。 */
export interface McpToolInfo {
  readonly name: string;
  readonly description?: string;
  /** 工具输入参数的顶层字段名列表（必填字段可带 `*` 标记）。 */
  readonly inputParams?: readonly string[];
}

/** 单台 MCP 服务器的实时探测状态与可用工具列表。 */
export interface McpServerStatusView {
  readonly status: McpConnectionStatus;
  readonly tools?: readonly McpToolInfo[];
  readonly serverInfo?: {
    readonly name?: string;
    readonly version?: string;
  };
  readonly latencyMs?: number;
  readonly checkedAt?: number;
  readonly error?: string;
  /** 401 响应返回的 WWW-Authenticate 原始挑战头（用于 OAuth 2.1 发现）。 */
  readonly authChallenge?: string;
  /** 是否已通过 Halo 托管的 OAuth 2.1 授权。 */
  readonly oauthAuthorized?: boolean;
  /** OAuth 令牌过期时间戳（毫秒）。 */
  readonly oauthExpiresAt?: number;
  /** 已授予的 OAuth scope。 */
  readonly oauthScope?: string;
}

export interface McpOAuthProgressView {
  readonly serverId: string;
  readonly phase: 'discovering' | 'waiting_browser' | 'exchanging' | 'done' | 'error';
  readonly authUrl?: string;
  readonly error?: string;
}

export interface McpState {
  readonly servers: readonly McpServerConfig[];
  /** 按 server.id 索引的实时连接状态与工具目录。 */
  readonly statuses?: Readonly<Record<string, McpServerStatusView>>;
  readonly oauthProgress?: McpOAuthProgressView;
  readonly scanningImport?: boolean;
  readonly importCandidates?: readonly McpImportCandidate[];
  readonly scannedSources?: readonly string[];
  readonly market?: McpMarketState;
}

import type { PluginsState } from './circle.ts';

export interface ExtensionsState {
  readonly skills: SkillsState;
  readonly mcp: McpState;
  readonly plugins?: PluginsState;
}
