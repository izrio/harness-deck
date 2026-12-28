/** 通用偏好、通知、项目、Worktree 与云端开发环境视图模型。 */

import type { ChatCommand } from './chat.ts';
import type { OrchestrationPreferences } from './orchestration.ts';

/** 系统通知偏好（对应 harnessDeck.notifications.*）。 */
export interface NotificationPreferences {
  readonly enabled: boolean;
  /** 仅在窗口不在前台时通知。 */
  readonly onlyWhenUnfocused: boolean;
  /** Agent 等待确认（审批、提问、计划审阅）时通知。 */
  readonly onAttention: boolean;
  /** Agent 完成一轮回复时通知。 */
  readonly onTurnComplete: boolean;
  /** Agent 或运行环境异常退出时通知。 */
  readonly onUnexpectedExit: boolean;
  /** 定时任务 / 目标任务完成时通知。 */
  readonly onScheduledComplete: boolean;
}

/** 诊断与高级运行时偏好。 */
export interface AdvancedPreferences {
  readonly dshPath: string;
  readonly dshProfile: string;
  readonly zcodePath?: string;
  readonly claudePath?: string;
  readonly piPath?: string;
  readonly codexPath?: string;
  readonly codebuddyPath?: string;
  readonly backendTrace: boolean;
}

/** 面板设置页里的通用偏好（对应 harnessDeck.* 设置）。 */
export interface PreferencesState {
  readonly language: 'auto' | 'zh' | 'en';
  readonly includeActiveEditor: boolean;
  readonly showTurnChanges: boolean;
  /** 是否自动探测并展示官方订阅用量/额度（默认开启；关闭后不调用额度接口）。 */
  readonly fetchQuota?: boolean;
  /** 会话列表过期天数（默认 7 天；超过此天数未活跃的会话不展示，0 表示永不过期）。 */
  readonly sessionExpirationDays?: number;
  /** 定时任务无人值守默认权限（默认 danger-full-access「全部放行」）。 */
  readonly schedulePermission?: 'danger-full-access' | 'workspace-write' | 'read-only';
  /** 单会话多智能体协作（智能体派生子会话权限策略与并行上限）。 */
  readonly orchestration?: OrchestrationPreferences;
  readonly notifications?: NotificationPreferences;
  readonly advanced?: AdvancedPreferences;
  /** 用户保存的聊天命令（存好的提示词，所有 Agent 通用）。 */
  readonly chatCommands?: readonly ChatCommand[];
  /** 运行任务期间防止系统休眠（P0-1）。 */
  readonly keepAwakeWhileRunning?: boolean;
}

export type WorktreeStartupPolicy = 'wait-for-setup' | 'parallel';

export interface WorktreeDefaultTabSpec {
  readonly kind: 'terminal' | 'browser' | 'chat';
  readonly title?: string;
  readonly command?: string;
  readonly url?: string;
}

/** 单个项目新建/清理 worktree 时的配置（支持 repo 级 halo.yaml / orca.yaml / .worktreeinclude 与本地配置合并）。 */
export interface WorktreeProjectConfig {
  readonly copyFiles: readonly string[];
  readonly setupCommands: readonly string[];
  readonly verifyCommands: readonly string[];
  readonly archiveCommands?: readonly string[];
  readonly setupAgentStartupPolicy?: WorktreeStartupPolicy;
  readonly defaultTabs?: readonly WorktreeDefaultTabSpec[];
  readonly portOffsetStep?: number;
}

/** 仓库根目录声明式 worktree 配置的解析摘要。 */
export interface RepoWorktreeConfigSummary {
  readonly sourceFile?: '.halo/worktree.yaml' | 'halo.yaml' | 'orca.yaml';
  readonly hasWorktreeInclude?: boolean;
  readonly config: WorktreeProjectConfig;
  readonly error?: string;
}

/** `halo` CLI 安装到系统 PATH 的状态（F2）。 */
export interface CliInstallStatus {
  readonly installed: boolean;
  readonly installPath?: string;
  readonly cliScriptPath?: string;
  readonly onPath: boolean;
  readonly version?: string;
  readonly platform: 'darwin' | 'linux' | 'win32' | 'other';
  readonly isWsl?: boolean;
  readonly hint?: string;
  readonly error?: string;
}

/** 最近使用的项目。 */
export interface RecentProject {
  readonly path: string;
  readonly name: string;
  readonly lastOpenedAt: number;
  readonly isCurrent?: boolean;
}

/** 云端开发环境类型（用于图标/引导文案提示）。 */
export type CloudEnvironmentProvider = 'colab' | 'linux' | 'ssh' | 'custom';

/** SSH 远端宿主一键纳管配置（仅存主机/路径/端口与私钥路径，不存密码）。 */
export interface CloudSshConfig {
  readonly host: string;
  readonly user?: string;
  readonly port?: number;
  readonly identityFile?: string;
  readonly remotePath: string;
  readonly remotePort?: number;
  readonly sidecarPath?: string;
}

/** 云端开发环境连接状态。 */
export type CloudEnvironmentStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'error';

/** 已保存的云端开发环境条目（对应一台运行 Halo 无头服务的远端主机）。 */
export interface CloudEnvironmentView {
  readonly id: string;
  readonly name: string;
  readonly endpointUrl: string;
  readonly provider: CloudEnvironmentProvider;
  readonly ssh?: CloudSshConfig;
  readonly status: CloudEnvironmentStatus;
  readonly hasCredentials: boolean;
  readonly remoteProjectName?: string;
  readonly remoteProjectPath?: string;
  readonly lastConnectedAt?: number;
  readonly error?: string;
}

/** 当前面板激活的是本地工作区还是某个云端环境。 */
export type ActiveEnvironmentView =
  | { readonly kind: 'local' }
  | {
      readonly kind: 'cloud';
      readonly envId: string;
      readonly name: string;
      readonly provider: CloudEnvironmentProvider;
      readonly endpointUrl: string;
      readonly status: CloudEnvironmentStatus;
      readonly remoteProjectName?: string;
      readonly remoteProjectPath?: string;
      readonly error?: string;
    };

/** 项目与 worktree 设置状态。 */
export interface ProjectsState {
  readonly currentPath?: string;
  readonly recent: readonly RecentProject[];
  readonly configs: Readonly<Record<string, WorktreeProjectConfig>>;
  /** 各项目仓库内发现的声明式 worktree 配置摘要（`.halo/worktree.yaml` / `halo.yaml` / `orca.yaml` / `.worktreeinclude`）。 */
  readonly repoConfigs?: Readonly<Record<string, RepoWorktreeConfigSummary>>;
  /** 已配置的云端开发环境列表（Google Colab / 远端 Linux / 自定义 Halo Server）。 */
  readonly cloudEnvironments?: readonly CloudEnvironmentView[];
  /** 当前激活的环境（缺省视为本地）。 */
  readonly activeEnvironment?: ActiveEnvironmentView;
  /** 当连接到云端环境时，远端主机上可切换的项目目录列表。 */
  readonly cloudRecent?: readonly RecentProject[];
}
