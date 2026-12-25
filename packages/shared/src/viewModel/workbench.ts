// ────────────────────────────────────────────────────────────
// 工作台（Workbench）模块视图模型：总览 / 产物 / 定时 / 智能体 / 会话
// ────────────────────────────────────────────────────────────

import type { PendingInteraction } from './chat.ts';
import type { SourceControlState } from './sourceControl.ts';



/** 产物类型（对齐 Kettu Artifacts 的 document / slides / web / canvas / sheet）。 */
export type ArtifactKind = 'document' | 'slides' | 'web' | 'canvas' | 'sheet';

/** 产物来源：项目工作区中发现的文件，或导入并复制到扩展存储的副本。 */
export type ArtifactOrigin = 'workspace' | 'imported';

/** 工作台「产物」列表条目。 */
export interface ArtifactItem {
  readonly id: string;
  readonly title: string;
  readonly kind: ArtifactKind;
  /** 文件扩展名（不含点，小写），例如 `md`、`pptx`、`csv`。 */
  readonly format: string;
  /** 宿主上的绝对路径，用于在编辑器中打开与读取预览。 */
  readonly path: string;
  /** 项目内相对路径（导入产物为文件名）。 */
  readonly relativePath: string;
  readonly projectPath: string;
  readonly projectName: string;
  readonly origin: ArtifactOrigin;
  readonly size: number;
  readonly version: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  /** 最近一次在面板中打开时的更新时间；`updatedAt > seenAt` 表示上次打开后又有改动。 */
  readonly seenAt?: number;
  readonly deletedAt?: number;
  /** 卡片缩略预览文本摘要（文档首段、CSV 首几行或 HTML 标题），用于丰富卡片示意图。 */
  readonly snippet?: string;
  /** 轻量内联缩略图（如小型 SVG 画布的 data URL），用于卡片直接渲染真实图形。 */
  readonly thumbnailDataUrl?: string;
}

/** 产物内容预览类型：Markdown 渲染、代码/表格/图片或暂不支持。 */
export type ArtifactPreviewKind = 'markdown' | 'html' | 'csv' | 'text' | 'image' | 'unsupported';

export interface ArtifactPreviewData {
  readonly requestId: number;
  readonly artifactId: string;
  readonly format: string;
  readonly previewKind: ArtifactPreviewKind;
  readonly content?: string;
  readonly dataUrl?: string;
  readonly mimeType?: string;
  readonly truncated?: boolean;
  readonly error?: string;
}

/** 定时触发规则：每天、每周、固定间隔（分钟）、单次定时或 5 字段 Cron 表达式。 */
export type ScheduleFrequency =
  | { readonly kind: 'daily'; readonly time: string }
  | { readonly kind: 'weekly'; readonly days: readonly number[]; readonly time: string }
  | { readonly kind: 'interval'; readonly minutes: number }
  | { readonly kind: 'once'; readonly runAt: number }
  | { readonly kind: 'cron'; readonly expression: string };

/** 定时任务权限范围（参考 Kettu：只读 / 编辑项目 / 编辑并运行命令 + 联网开关）。 */
export interface ScheduleScope {
  readonly level: 'read' | 'edit' | 'commands';
  readonly web: boolean;
}

/** 事件驱动自动化的事件源类型（F6）。 */
export type AutomationEventSource = 'github-pr-comment' | 'ci-failure' | 'git-hook' | 'webhook';

/** 自动化通知策略（F6）：始终通知 / 仅在有发现时通知 / 静默后台运行。 */
export type ScheduleNotifyPolicy = 'always' | 'on-findings' | 'silent';

/** 自动化规则触发器（F6）：缺省为时间定时，向后兼容旧规则。 */
export type ScheduleTrigger =
  | { readonly kind: 'schedule' }
  | {
      readonly kind: 'event';
      readonly source: AutomationEventSource;
      readonly repoFilter?: string;
      readonly branchFilter?: string;
      readonly hookEvent?: 'post-commit' | 'post-checkout' | 'pre-push' | 'post-merge';
      readonly pollIntervalMinutes?: number;
      readonly webhookPath?: string;
    };

/** 单条定时规则的一次执行记录（保存在规则自身历史里，不进入左侧会话列表）。 */
export interface ScheduleRunRecord {
  readonly id: string;
  readonly ruleId: string;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly status: 'running' | 'succeeded' | 'failed' | 'cancelled';
  readonly trigger?: 'schedule' | 'manual' | 'event';
  readonly eventSummary?: string;
  readonly hasFindings?: boolean;
  readonly backendId: string;
  readonly projectPath: string;
  readonly sessionId?: string;
  readonly output?: string;
  readonly error?: string;
  readonly unread?: boolean;
}

/** 定时任务 / 事件驱动自动化规则。 */
export interface ScheduleRule {
  readonly id: string;
  readonly name: string;
  readonly prompt: string;
  readonly frequency: ScheduleFrequency;
  readonly backendId: string;
  readonly projectPath: string;
  readonly enabled: boolean;
  /** 触发方式（缺省 `{ kind: 'schedule' }`）。 */
  readonly trigger?: ScheduleTrigger;
  /** 通知策略（缺省 `'always'`）。 */
  readonly notifyPolicy?: ScheduleNotifyPolicy;
  /** webhook 触发地址（由宿主生成，供 UI 复制）。 */
  readonly webhookUrl?: string;
  /** 是否已在宿主 SecretStore 配置 Webhook 签名密钥（绝不回传明文）。 */
  readonly hasWebhookSecret?: boolean;
  /** 可选权限范围（用于展示与默认权限推导；缺省走全局 schedulePermission）。 */
  readonly scope?: ScheduleScope;
  /** 可选显式权限档位覆盖。 */
  readonly permissionPreset?: 'read-only' | 'workspace-write' | 'danger-full-access';
  /** 单次运行最长限时（分钟）；缺省使用全局超时。 */
  readonly timeLimitMinutes?: number;
  readonly createdAt: number;
  readonly nextRunAt?: number;
  readonly lastRunAt?: number;
  readonly lastStatus?: 'running' | 'succeeded' | 'failed' | 'cancelled';
  readonly runs: readonly ScheduleRunRecord[];
}

/** 智能体工具与权限配置。 */
export interface AgentToolConfig {
  readonly permissionPreset: 'read-only' | 'workspace-write' | 'danger-full-access';
  readonly readSearch: boolean;
  readonly editWrite: boolean;
  readonly bashCommand: boolean;
  readonly webFetch: boolean;
  readonly mcpTools: boolean;
}

/** 工作台「智能体」预设：保存专长、指令、模型与工具配置，支持直接开启会话或接受任务委派。 */
export interface AgentProfile {
  readonly id: string;
  readonly name: string;
  readonly specialty: string;
  readonly instructions: string;
  readonly backendId: string;
  readonly provider?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly tools: AgentToolConfig;
  readonly builtin?: boolean;
  readonly updatedAt: number;
}

/** 按项目分组展示的会话条目。 */
export interface GroupedSessionItem {
  readonly id: string;
  readonly title: string;
  readonly projectPath: string;
  readonly backendId: string;
  readonly backendName: string;
  readonly updatedAt: number;
  readonly running: boolean;
  readonly needsAttention?: boolean;
  readonly unread?: boolean;
  readonly agentName?: string;
  /** 该会话最近一次使用的模型显示名；从未上报过模型的会话没有。 */
  readonly model?: string;
  /** 该会话所在仓库的 Git 分支名（若有）。 */
  readonly branch?: string;
}

/** 按项目归组的会话集合。 */
export interface ProjectSessionGroup {
  readonly projectPath: string;
  readonly projectName: string;
  readonly isCurrent: boolean;
  readonly sessions: readonly GroupedSessionItem[];
}

/** 总览模块数据条目（支持 Kettu 风格内联审批/提问与上下文展示）。 */
export interface OverviewWaitingItem {
  readonly id: string;
  readonly kind: 'interaction';
  readonly title: string;
  readonly subtitle: string;
  readonly projectName?: string;
  readonly backendName?: string;
  readonly sessionId?: string;
  readonly projectPath?: string;
  readonly backendId?: string;
  /** 发起等待的时间戳（毫秒），用于排序与相对时间展示。 */
  readonly askedAt?: number;
  /** 若来源为保活底层的待处理审批/提问/计划确认，附带完整交互数据以支持总览内直接回复。 */
  readonly interaction?: PendingInteraction;
  /** 智能体提出请求前最近一段输出摘要（"它刚刚说了什么"）。 */
  readonly lastAssistantText?: string;
  /** 权限风险分级：safe 允许在总览中批量一次放行，destructive 提示高风险。 */
  readonly risk?: 'safe' | 'risky' | 'destructive';
}

export interface OverviewTodoItem {
  readonly id: string;
  readonly kind: 'agent-todo';
  readonly content: string;
  readonly status: 'pending' | 'in_progress';
  readonly contextLabel?: string;
  readonly sessionId?: string;
  readonly projectPath?: string;
  readonly backendId?: string;
}

export interface OverviewRunningItem {
  readonly id: string;
  readonly kind: 'session' | 'schedule';
  readonly title: string;
  readonly backendName: string;
  readonly projectName?: string;
  readonly startedAt?: number;
  readonly sessionId?: string;
  readonly projectPath?: string;
  readonly backendId?: string;
  readonly ruleId?: string;
  /** 当前正在执行的步骤说明（来自会话待办）。 */
  readonly step?: string;
  readonly doneSteps?: number;
  readonly totalSteps?: number;
}

export interface OverviewUpcomingItem {
  readonly id: string;
  readonly kind: 'schedule';
  readonly title: string;
  readonly backendName: string;
  readonly projectName?: string;
  readonly nextRunAt?: number;
  readonly ruleId?: string;
}

export interface OverviewUnreadItem {
  readonly id: string;
  readonly kind: 'session' | 'schedule-run';
  readonly title: string;
  readonly summary: string;
  readonly timestamp: number;
  readonly sessionId?: string;
  readonly projectPath?: string;
  readonly backendId?: string;
  readonly ruleId?: string;
  readonly runId?: string;
}

export interface WorkbenchOverview {
  readonly waiting: readonly OverviewWaitingItem[];
  readonly todos: readonly OverviewTodoItem[];
  readonly running: readonly OverviewRunningItem[];
  readonly upcoming: readonly OverviewUpcomingItem[];
  readonly unread: readonly OverviewUnreadItem[];
}

/** 内置终端标签页会话状态（右侧栏「终端」标签页）。 */
export interface TerminalSessionView {
  readonly id: string;
  readonly title: string;
  /** 用户手动重命名的标题（优先级高于自动标题）。 */
  readonly customTitle?: string;
  /** 根据前台运行进程或 OSC 0/2 自动推断的命令标题。 */
  readonly autoTitle?: string;
  readonly cwd: string;
  readonly running: boolean;
  /** 当前是否有前台命令正在运行（用于标签忙态呼吸点与关闭二次确认）。 */
  readonly busy?: boolean;
  /** 从输出流实时探测到的本地开发服务器地址（如 `http://localhost:5173`），支持一键在内置浏览器打开。 */
  readonly detectedUrl?: string;
  /** 终端是否处于备用屏幕模式（如 vim / less / htop）。 */
  readonly altScreen?: boolean;
  /** 终端是否开启 Bracketed Paste（DECSET ?2004h）。 */
  readonly bracketedPaste?: boolean;
  readonly exitCode?: number;
  readonly cols: number;
  readonly rows: number;
  readonly createdAt: number;
  readonly lastActivityAt?: number;
}

export interface TerminalState {
  readonly sessions: readonly TerminalSessionView[];
  readonly activeId?: string;
}

export interface WorkbenchState {
  readonly overview: WorkbenchOverview;
  /** 工作台「产物」列表（按最近更新倒序，不含最近删除）。 */
  readonly artifacts: readonly ArtifactItem[];
  /** 「最近删除」回收站中的产物（保留 30 天，按删除时间倒序）。 */
  readonly deletedArtifacts: readonly ArtifactItem[];
  readonly schedules: readonly ScheduleRule[];
  readonly agents: readonly AgentProfile[];
  readonly sessionGroups: readonly ProjectSessionGroup[];
  /** 源码控制只读状态（工作台「改动」模块）；读取前或非 Git 仓库时为空。 */
  readonly sourceControl?: SourceControlState;
}
