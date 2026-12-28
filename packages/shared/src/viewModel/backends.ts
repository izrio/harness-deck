/** 底层智能体、能力描述符、Node 环境与 ACP 注册表视图模型。 */

import type { BackendChannelBinding, ProviderProtocol } from './providers.ts';

/** 第三方服务商协议能力：底层支持哪些协议，或只能用账号登录（无法绑定第三方服务商）。 */
export type BackendProtocolCapability =
  | { readonly kind: 'supported'; readonly protocols: readonly ProviderProtocol[] }
  | { readonly kind: 'account-only' };

/** 能查询订阅额度的服务商。 */
export type QuotaProviderId = 'claude' | 'antigravity' | 'codebuddy';

/** 官方账号的隔离策略。 */
export type AccountIsolationKind = 'config-dir' | 'credential-slot' | 'api-key' | 'single';

/** 官方渠道的登录触发方式。 */
export type AccountLoginKind = 'oauth-cli' | 'terminal' | 'acp-auth' | 'api-key';

/** 底层官方账号管理能力描述符。 */
export interface BackendAccountCapability {
  /** 是否支持官方渠道账号管理与登录。 */
  readonly supported: boolean;
  /** 是否支持添加并切换多个不同的官方账号。 */
  readonly multiAccount: boolean;
  /** 多账号隔离策略。 */
  readonly isolation: AccountIsolationKind;
  /** 触发官方登录的默认方式。 */
  readonly loginKind: AccountLoginKind;
  /** 是否支持区分区域（例如 CodeBuddy 的国内/国际/内部版）。 */
  readonly supportsRegion?: boolean;
  /** 是否支持按账号查询官方订阅额度。 */
  readonly supportsQuota?: boolean;
  /** 是否支持每日签到领取免费积分（如 CodeBuddy）。 */
  readonly supportsCheckin?: boolean;
  /** 是否支持为该账号独立隔离会话历史（config-dir 隔离时可选）。 */
  readonly supportsSessionIsolation?: boolean;
}

/**
 * 底层能做什么：由底层的描述符声明，界面只读这里，不再按 id / kind 判断功能是否可用。
 * 权限档位不在这里：它随会话由底层下发（`PermissionState.options`），每个底层可能不同。
 */
export interface BackendCapabilities {
  /** 可绑定的第三方服务商协议。 */
  readonly protocols: BackendProtocolCapability;
  /** 可查询订阅额度时对应的服务商；不填表示不支持。 */
  readonly quota?: QuotaProviderId;
  /** 官方渠道账号管理与多账号隔离能力。 */
  readonly account?: BackendAccountCapability;
  /** 能在浏览器打开底层自带的 Web UI（dsh 网页）。 */
  readonly webUi: boolean;
  /** 支持在插件里配置 API Key（dsh）。 */
  readonly apiKeySetup: boolean;
  /** 审批卡片显示底层的审批说明。 */
  readonly approvalHint: boolean;
  /** 回复过程中发送的消息可以插队到当前轮。 */
  readonly steer: boolean;
  /** 每轮结束汇总改动，包含命令造成的改动。 */
  readonly turnChanges: boolean;
  /** 子代理卡片。 */
  readonly subagents: boolean;
  /** 提问卡片（底层向用户提问）。 */
  readonly questions: boolean;
  /** `/goal` 持续目标。 */
  readonly goal: boolean;
  /** 支持随消息发送图片。 */
  readonly images: boolean;
  /** 回合级回滚能力：native 为底层原生；files 为按记录的工具片段恢复文件（对话不回退）；none 不支持。 */
  readonly rollback: 'native' | 'files' | 'none';
  /** 上下文压缩能力：native 为底层原生支持；dynamic 为按代理运行时上报的命令动态启用（如 ACP）；none 不支持。 */
  readonly compact: 'native' | 'dynamic' | 'none';
  /** 可以在独立的 git worktree 里运行会话。 */
  readonly worktree: boolean;
  /** 支持在单会话中作为协同节点/被调度启动子会话（Halo 编排器 + `halo-agents` MCP）。 */
  readonly orchestration: boolean;
  /** 支持在设置中编辑启动参数与 Profile（ACP 代理）。 */
  readonly editableProfile?: boolean;
  /** 匹配服务商绑定列表时兼容的别名底层 id（例如 pi 兼容 oh-my-pi）。 */
  readonly bindingAliases?: readonly string[];
}

/**
 * 底层：内置原生接入的 DeepSeek (dsh)、Claude Code (`claude -p`)、Codex (`codex app-server`)、CodeBuddy (`codebuddy -p`)、Pi (`pi --mode rpc`)、ZCode (`zcode app-server --stdio`)，
 * 或通过 ACP（Agent Client Protocol）接入的编程代理（如 OpenCode、Antigravity）。
 * 设置里可以配多个，界面上随时切换。
 */
export interface BackendView {
  readonly id: string;
  readonly name: string;
  readonly kind: 'dsh' | 'zcode' | 'claude' | 'pi' | 'codex' | 'codebuddy' | 'acp';
  /** 接入协议；与 kind 相同，独出来为后续多账号实例做准备。 */
  readonly driver?: string;
  /** 账号实例标识；旧数据没有时回退到 id。 */
  readonly instanceId?: string;
  /** 这个底层支持的功能；界面只读这里判断是否显示或置灰。宿主总会下发，旧快照或测试可省略，界面用 `backendCapabilities` 兜底。 */
  readonly capabilities?: BackendCapabilities;
  /** ACP 代理的启动命令（完整命令行，用于展示）。 */
  readonly command?: string;
  /** ACP 代理的可执行文件名/路径（用于表单编辑）。 */
  readonly executable?: string;
  /** ACP 代理的启动参数列表。 */
  readonly args?: readonly string[];
  /** ACP 代理的额外环境变量。 */
  readonly env?: Readonly<Record<string, string>>;
  /** 是否单会话进程模式。 */
  readonly singleSession?: boolean;
  /** 是否为内置智能体。 */
  readonly builtin?: boolean;
  /** 是否为用户自定义新增的外部智能体。 */
  readonly custom?: boolean;
  /** 内置 ACP 智能体是否已在 harnessDeck.backends 中被用户配置覆盖。 */
  readonly overridden?: boolean;
  /** 本机能不能找到这个底层的命令；undefined 表示还在检查。 */
  readonly available?: boolean;
  /** 当前已安装的版本（通过 npm list 或命令行探测）。 */
  readonly version?: string;
  /** 支持通过 npm 安装/卸载/切换版本的包名（内置底层或带有 npm 安装提示的外部 ACP 底层）。 */
  readonly npmPackage?: string;
  /** 本机已找到的底层是否归当前 npm 全局管理；false 表示由 Homebrew/原生安装包/mise 等外部方式安装，切换版本时将使用 Halo 独立托管目录。 */
  readonly npmOwned?: boolean;
  /** 当前是否正在使用由 Halo 独立托管的版本覆盖（用于外部安装底层的版本切换，支持一键恢复系统版本）。 */
  readonly managedVersion?: boolean;
  /** 可用的版本列表（从新到旧）；undefined 表示尚未拉取。 */
  readonly versions?: readonly string[];
  /** 正在拉取版本列表。 */
  readonly versionsLoading?: boolean;
  /** 拉取版本列表失败时的说明。 */
  readonly versionsError?: string;
  /** 支持通过官方独立安装脚本/内置命令安装或更新（如 Antigravity 的 install.sh / agy update，非 npm 包）。 */
  readonly nativeInstaller?: 'install-only' | 'install-and-update';
  /** 正在进行安装、卸载、更新、切换或恢复版本。 */
  readonly busy?: 'installing' | 'uninstalling' | 'switching' | 'updating' | 'restoring';
  /** 找不到时的安装命令（内置底层），可以复制。 */
  readonly installCommand?: string;
  /** 找不到时的安装提示（设置里写的 installHint）。 */
  readonly installHint?: string;
  /** dsh 网页的地址（本机 origin，不含启动令牌）；点击由宿主转发端口并在浏览器打开。 */
  readonly webUrl?: string;
  /** 该智能体在当前窗口进程中是否已启动保活。 */
  readonly alive?: boolean;
  /** 该智能体在当前窗口进程中是否有会话正在执行回复。 */
  readonly running?: boolean;
  /** 该智能体当前激活的模型渠道（官方账号或第三方服务商）。 */
  readonly activeChannel?: BackendChannelBinding;
}

/** 本机 Node.js 与 npm 的探测结果（底层通过 npm 安装和管理）。 */
export interface NodeEnvState {
  readonly checked: boolean;
  readonly hasNode: boolean;
  readonly hasNpm: boolean;
  readonly nodeVersion?: string;
  readonly npmVersion?: string;
}

/** 从用户配置的 ACP 注册表读取到的一条底层。 */
export interface AcpRegistryEntry {
  readonly id: string;
  readonly name: string;
  /** 可执行文件名（不含参数）。 */
  readonly command: string;
  readonly args?: readonly string[];
  readonly description?: string;
  readonly install?: string;
  readonly docs?: string;
}

export interface AcpRegistryState {
  readonly entries: readonly AcpRegistryEntry[];
  /** 注册表地址。 */
  readonly source?: string;
  readonly error?: string;
  readonly fetchedAt?: number;
}

export interface BackendsState {
  readonly items: readonly BackendView[];
  readonly active: string;
  /** 启动时默认启动的智能体 id（在设置中选中当前智能体时同步设为默认）。 */
  readonly defaultBackend?: string;
  /** 底层工作的文件夹名（首页显示）。 */
  readonly workspace?: string;
  /** 系统 Node.js 与 npm 状态。 */
  readonly nodeEnv?: NodeEnvState;
  /** 用户配置的 ACP 注册表地址（可为空）。 */
  readonly registryUrl?: string;
  /** 最近一次拉取的注册表内容。 */
  readonly registry?: AcpRegistryState;
}
