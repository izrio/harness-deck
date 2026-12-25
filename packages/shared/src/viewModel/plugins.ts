/**
 * 开放声明式插件系统视图模型（F9）：
 * 同时兼容官方预置插件（`halo.circle`）与用户/工作区声明式第三方插件（`halo-plugin.json`）。
 */

export type HaloPluginId = 'halo.circle';

export type HaloPluginCategory = 'collab' | 'workflow' | 'quality' | 'devtools';

export type HaloPluginSource = 'official' | 'local' | 'workspace';

export type HaloPluginTemplateId = 'linear' | 'github-issues';

export type HaloPluginPermission = 'network' | 'mcp' | 'secrets' | 'commands' | 'sidebar';

export interface HaloPluginSecretSpec {
  readonly key: string;
  readonly label: string;
  readonly description?: string;
  readonly required?: boolean;
}

export interface HaloPluginCommandSpec {
  readonly name: string;
  readonly description: string;
  readonly prompt: string;
  readonly hint?: string;
}

export interface HaloPluginPanelAction {
  readonly id: string;
  readonly label: string;
  readonly kind: 'prompt' | 'openUrl' | 'command';
  readonly value: string;
}

export interface HaloPluginPanelCard {
  readonly id: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly badge?: string;
  readonly actions?: readonly HaloPluginPanelAction[];
}

export interface HaloPluginPanelSpec {
  readonly title: string;
  readonly icon?: string;
  readonly mode: 'cards' | 'iframe';
  readonly description?: string;
  readonly cards?: readonly HaloPluginPanelCard[];
  /** 沙盒化 HTTPS/localhost 页面地址（仅在声明 `'network'` 权限时允许加载）。 */
  readonly iframeUrl?: string;
}

export interface HaloPluginMcpSpec {
  readonly name: string;
  readonly transport: 'stdio' | 'http' | 'sse';
  readonly command?: string;
  readonly args?: readonly string[];
  /** 环境变量映射，支持 `${secret:KEY}` 占位符。 */
  readonly env?: Readonly<Record<string, string>>;
  readonly url?: string;
  /** 请求头映射，支持 `${secret:KEY}` 占位符。 */
  readonly headers?: Readonly<Record<string, string>>;
}

export interface HaloPluginManifest {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly category: HaloPluginCategory;
  readonly author?: string;
  readonly homepage?: string;
  readonly permissions: readonly HaloPluginPermission[];
  readonly secrets?: readonly HaloPluginSecretSpec[];
  readonly mcpServers?: readonly HaloPluginMcpSpec[];
  readonly commands?: readonly HaloPluginCommandSpec[];
  readonly panel?: HaloPluginPanelSpec;
}

/** 已安装插件视图（市场 -> 插件分类），兼容官方插件与第三方声明式插件。 */
export interface InstalledPluginView {
  readonly id: string;
  readonly name: string;
  readonly nameZh: string;
  readonly nameEn: string;
  readonly taglineZh: string;
  readonly taglineEn: string;
  readonly descriptionZh: string;
  readonly descriptionEn: string;
  readonly version: string;
  readonly category: HaloPluginCategory;
  readonly official: boolean;
  readonly enabled: boolean;
  /** 插件来源（官方预置 / 用户目录 / 工作区目录）。 */
  readonly source?: HaloPluginSource;
  readonly author?: string;
  readonly homepage?: string;
  /** 声明的权限清单。 */
  readonly permissions?: readonly HaloPluginPermission[];
  /** 声明的密钥规格（不含明文值）。 */
  readonly secrets?: readonly HaloPluginSecretSpec[];
  /** 已在宿主机密存储中配置完毕的密钥 key 列表。 */
  readonly configuredSecrets?: readonly string[];
  /** 声明贡献的 MCP 服务器列表。 */
  readonly mcpServers?: readonly HaloPluginMcpSpec[];
  /** 声明贡献的斜杠命令列表。 */
  readonly commands?: readonly HaloPluginCommandSpec[];
  /** 声明挂载的侧栏/工作台面板规格。 */
  readonly panel?: HaloPluginPanelSpec;
  /** 插件目录绝对路径（第三方插件用于排查与卸载提示）。 */
  readonly installPath?: string;
  /** 清单校验或加载错误提示。 */
  readonly error?: string;
  /** 启用后挂载的工作台模块 ID（如 `circle`）。 */
  readonly workbenchModule?: 'circle';
  /** 启用后自动注入本地底层的内置 MCP 服务器名（如 `halo-circle`）。 */
  readonly contributedMcpName?: string;
  /** 能力亮点标签（中英文）。 */
  readonly highlightsZh: readonly string[];
  readonly highlightsEn: readonly string[];
}

export interface PluginsState {
  readonly items: readonly InstalledPluginView[];
}
