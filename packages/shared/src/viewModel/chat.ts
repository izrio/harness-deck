/** 对话、会话、标签、分屏、上下文、模型、权限、额度与工作区检索视图模型。 */

import type { ChangedFileView, DiffRef, LineStats, SessionChangesView } from './common.ts';
import type { BackendChannelBinding } from './providers.ts';

/**
 * 附带给底层的编辑器上下文：当前文件（只给路径，底层需要时自己读）或选中的代码（带内容和行号）。
 * `path` 是工作区相对路径（工作区外为绝对路径）。
 */
export interface AttachmentView {
  readonly kind: 'file' | 'selection';
  readonly path: string;
  /** 选区的起止行（从 1 开始）。 */
  readonly startLine?: number;
  readonly endLine?: number;
}

/**
 * 消息里的一张图片。已经存进 dsh 的用 `attachmentId` 按需读取；还在发送中的本地回显用 `localId`，
 * 图片内容留在 Webview 里，不随视图模型来回传。
 */
export interface ImageView {
  readonly attachmentId?: string;
  readonly localId?: string;
  readonly mediaType: string;
  readonly name?: string;
  readonly width?: number;
  readonly height?: number;
}

/** 输入框上方的上下文标签。 */
export interface ContextState {
  /** 当前编辑器：有选区时是选区，否则是文件。`key` 变化时 Webview 恢复默认的附带状态。 */
  readonly active?: AttachmentView & { readonly key: string };
  /** 默认是否附带当前编辑器（设置 `harnessDeck.context.includeActiveEditor`）。 */
  readonly includeActiveByDefault: boolean;
  /** 用「添加到对话」固定下来的选区，发送后清空。 */
  readonly pinned: readonly (AttachmentView & { readonly id: string })[];
}

/** 斜杠命令：插件自带的模板、底层命令、或用户自定义的聊天命令。 */
export interface CommandView {
  readonly name: string;
  readonly description: string;
  /** 参数提示，例如 `<text>`。 */
  readonly hint?: string;
  /** plugin：插件自带的模板；agent：底层（dsh 或 ACP 代理）的斜杠命令；skill：底层的 skill（也用 `/name` 调用）；custom：用户保存的聊天命令。 */
  readonly source: 'plugin' | 'agent' | 'skill' | 'custom';
  /** 用户保存的聊天命令提示词全文；选用时填入输入框，可改再发。 */
  readonly prompt?: string;
}

export type ChatCommandFieldType = 'text' | 'textarea' | 'select' | 'checkbox' | 'number' | 'date' | 'file' | 'image';

export interface ChatCommandFieldOption {
  readonly label: string;
  readonly value: string;
}

export interface ChatCommandField {
  readonly key: string;
  readonly label: string;
  readonly type: ChatCommandFieldType;
  readonly placeholder?: string;
  readonly description?: string;
  readonly required?: boolean;
  readonly defaultValue?: string | number | boolean;
  readonly options?: readonly ChatCommandFieldOption[];
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
  readonly accept?: string;
  readonly multiple?: boolean;
}

/**
 * 用户在「设置 -> 会话 -> 聊天命令」中保存的常用提示词模板。
 * 在输入框输入 `/` 即可检索选用，填入输入框后可继续修改再发送；所有 Agent 通用。
 */
export interface ChatCommand {
  readonly name: string;
  readonly prompt: string;
  readonly description?: string;
  readonly fields?: readonly ChatCommandField[];
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly shortcut?: string;
}

/** `@` 补全与工作区文件条目的候选。 */
export interface FileCandidate {
  readonly path: string;
  readonly kind: 'file' | 'directory';
  /** 是否属于隐藏/忽略条目（如 `.env`、`node_modules` 或 `.gitignore` 规则命中）。 */
  readonly ignored?: boolean;
  /** 文件字节数（目录省略）。 */
  readonly size?: number;
}

/** 列出工作区本地目录内容或搜索工作区文件的单播结果。 */
export interface WorkspaceFilesResult {
  readonly requestId: number;
  /** 浏览模式下的相对目录路径（空字符串表示工作区根目录）；搜索模式下为 `''`。 */
  readonly dirPath: string;
  /** 搜索关键词（空字符串表示目录浏览模式）。 */
  readonly query: string;
  readonly items: readonly FileCandidate[];
  /** 因目录或搜索命中条目过多而截断时为 true。 */
  readonly truncated?: boolean;
  readonly error?: string;
}

/** 工作区文件内容搜索的单条行命中结果。 */
export interface WorkspaceContentMatch {
  readonly path: string;
  readonly line: number;
  readonly column?: number;
  readonly preview: string;
}

/** 工作区文件内容搜索的单播结果。 */
export interface WorkspaceContentSearchResult {
  readonly requestId: number;
  readonly query: string;
  readonly matches: readonly WorkspaceContentMatch[];
  readonly truncated?: boolean;
  readonly error?: string;
}

/** 对话流中的一个条目。`id` 在同一个会话内稳定，Webview 按 id 增量更新。 */
export type Item =
  | {
      readonly kind: 'user';
      readonly id: string;
      readonly text: string;
      /** 本地回显的状态：发送中 / 已被 dsh 接收但还在排队 / 发送失败。持久消息没有这个字段。 */
      readonly pending?: 'sending' | 'queued' | 'failed';
      readonly requestId?: string;
      readonly error?: string;
      /** 随消息附带的编辑器上下文（从消息末尾的上下文块解析出来，正文里不显示）。 */
      readonly attachments?: readonly AttachmentView[];
      /** 随消息发送的图片。 */
      readonly images?: readonly ImageView[];
      /** 在 dsh 队列里等待的消息：可以编辑、删除、插队。`next-step` 表示已插队，在当前回复的下一步送达。 */
      readonly queue?: { readonly itemId: string; readonly target: 'next-turn' | 'next-step' };
    }
  | {
      readonly kind: 'assistant';
      readonly id: string;
      readonly markdown: string;
      readonly reasoning?: string;
      /** 正在流式输出。 */
      readonly streaming: boolean;
      /** 用户停止生成后保留下来的部分回复。 */
      readonly interrupted?: boolean;
    }
  | {
      readonly kind: 'activity';
      readonly id: string;
      readonly tool: string;
      /** 渲染样式：命令、文件修改、子代理、其他。 */
      readonly variant: 'command' | 'edit' | 'subagent' | 'generic';
      /** 一行摘要：工具名和参数，用 `joinLabel` 拼、`splitLabel` 拆（见 labels.ts），例如 `bash` + `pnpm test`。文件修改时是文件路径。 */
      readonly label: string;
      readonly status: 'running' | 'ok' | 'error';
      /** 展开后显示的结果文本（已截断）。 */
      readonly output?: string;
      /** 文件修改的增删行数。 */
      readonly stats?: LineStats;
      /** 新建文件。 */
      readonly created?: boolean;
      /** 可以打开 Diff。 */
      readonly diff?: DiffRef;
      /** 子代理（variant 为 subagent）：委派的任务、状态和最终回答。 */
      readonly subagent?: SubagentView;
    }
  | {
      /** 连续的只读操作（读文件、搜索）合并成一行。 */
      readonly kind: 'explore';
      readonly id: string;
      readonly summary: string;
      readonly status: 'running' | 'ok' | 'error';
      readonly entries: readonly {
        readonly id: string;
        /** 工具名和目标，格式同活动行的 `label`。 */
        readonly label: string;
        readonly status: 'running' | 'ok' | 'error';
        /** 读取的是一个文件时它的路径（工作区相对或绝对）：点击打开。 */
        readonly path?: string;
      }[];
    }
  | {
      /** 一轮结束时的改动汇总。 */
      readonly kind: 'changes';
      readonly id: string;
      readonly turn: number;
      /** turn：dsh 记录的本轮改动（含命令造成的）；tools：Host 重启后汇总不可用，退回按文件工具汇总。 */
      readonly source: 'turn' | 'tools';
      readonly files: readonly ChangedFileView[];
      readonly total: number;
    }
  | {
      /** 一轮结束：显示这一轮用了多久（来自 dsh 的 turn/start、turn/end 时间）。 */
      readonly kind: 'turnDone';
      readonly id: string;
      readonly durationMs: number;
      /** 正常完成；被停止或出错时这一轮另有提示，这里只显示用时。 */
      readonly completed: boolean;
    }
  | {
      readonly kind: 'notice';
      readonly id: string;
      readonly level: 'info' | 'warning' | 'error';
      readonly text: string;
      /** 可选的处理入口，例如缺少 API Key 时打开 dsh 设置。 */
      readonly action?: { readonly kind: 'openWebUI' | 'configureApiKey'; readonly label: string };
    };

/**
 * 一个子代理。dsh 的 subagent 工具立即返回子会话 id，子代理在后台运行；
 * 结束时父会话收到一条 `subagent-settled` 通知，带着子代理的最终回答。
 */
export interface SubagentView {
  /** 子会话 id；工具还没返回时没有。 */
  readonly childId?: string;
  /** 交给子代理的任务。 */
  readonly prompt?: string;
  readonly state: 'running' | 'done' | 'failed';
  /** 子代理的最终回答（Markdown），或失败原因。 */
  readonly result?: string;
  /** 开始和结束的时间（毫秒时间戳，dsh 所在机器的时钟）。 */
  readonly startedAt?: number;
  readonly endedAt?: number;
}

export interface QuestionView {
  readonly id: string;
  readonly header?: string;
  readonly question: string;
  readonly detail?: string;
  readonly options: readonly { readonly label: string; readonly description?: string }[];
  readonly multiSelect: boolean;
  /** 计划审阅（`exit_plan_mode`）：`detail` 是计划的 Markdown，批准选项的标签是 `approve`。 */
  readonly intent?: { readonly kind: 'plan-review'; readonly approve: string; readonly keepPlanning?: string };
}

/** 等待用户处理的请求，显示在对话流末尾。 */
export type PendingInteraction =
  | {
      readonly kind: 'approval';
      readonly id: string;
      readonly toolName: string;
      /** dsh 给出的原因（优先中文）。 */
      readonly reason: string;
      /** 要执行的命令或要修改的文件。 */
      readonly subject?: string;
      readonly subjectKind?: 'command' | 'file';
      /** 能预览将要写入的内容。 */
      readonly previewable: boolean;
      /** 要修改的文件在 VS Code 里有未保存内容：先保存或放弃，避免冲突。 */
      readonly dirtyFiles: readonly string[];
      /** 底层提供「始终允许」这一类操作时的按钮文字（ACP 代理的 allow_always 选项）；没有时只有允许本次 / 拒绝。 */
      readonly allowAlways?: string;
    }
  | {
      readonly kind: 'question';
      readonly id: string;
      readonly questions: readonly QuestionView[];
    };

export interface SessionListItem {
  readonly id: string;
  readonly title: string;
  readonly updatedAt: number;
  readonly running: boolean;
  /** 有等待处理的审批或提问。 */
  readonly needsAttention?: boolean;
}

export interface ModelOption {
  readonly provider: string;
  readonly model: string;
  readonly name: string;
  readonly group: string;
  readonly description?: string;
  /** 计费倍率（CodeBuddy 的 credits，如 0.29 表示 0.29 倍）；底层未提供时省略。 */
  readonly multiplier?: number;
  readonly efforts: readonly { readonly id: string; readonly name: string }[];
  readonly defaultEffort?: string;
}

export interface ModelState {
  /** 模型目录为空：还没有配置 API Key。 */
  readonly needsApiKey?: boolean;
  readonly options: readonly ModelOption[];
  readonly current?: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string };
}

export interface PermissionState {
  /** dsh 的权限预设目录（read-only、workspace-write、danger-full-access 及用户自定义的）。 */
  readonly options: readonly string[];
  /** 当前会话的预设；不匹配任何预设时为 custom。 */
  readonly current?: string;
  /** 底层给的显示名和说明（ACP 代理的模式）；没有时用 dsh 预设的翻译名或原名。 */
  readonly labels?: Readonly<Record<string, { readonly name: string; readonly description?: string }>>;
}

/** 一组 token 用量。`input` 只算未命中缓存的输入；缓存读取、写入单独计数。 */
export interface TokenBreakdown {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  /** 输出中的推理部分（已包含在 output 里），底层不提供时为 undefined。 */
  readonly reasoning?: number;
}

/** 最近一次模型请求的响应性能指标（首字耗时与生成速度）。 */
export interface RequestPerformance {
  /** 首字耗时（从发起请求到收到首个模型输出/推理字符的毫秒数）。 */
  readonly ttftMs?: number;
  /** 生成速度（输出 token / 秒）。 */
  readonly tokensPerSec?: number;
  /** 本轮请求耗时（毫秒）。 */
  readonly durationMs?: number;
}

/** 上下文用量明细。 */
export interface ContextDetail {
  /** 最近一次模型请求的用量。 */
  readonly lastRequest?: TokenBreakdown;
  /** 本会话累计用量（底层给出的或本插件观察到的部分）。 */
  readonly session?: TokenBreakdown;
  /** 累计的模型请求次数。 */
  readonly requests?: number;
  /** 累计费用。 */
  readonly cost?: { readonly amount: number; readonly currency: string };
  /** 最近一次请求的响应性能（首字耗时、输出速度）。 */
  readonly performance?: RequestPerformance;
}

/** 订阅余量的展示模式：百分比双圆环（按时间窗口）或积分余额式（如 CodeBuddy）。 */
export type QuotaDisplayMode = 'percent' | 'credits';

/** 官方订阅的一个限额窗口（5 小时 / 每周 / 按模型的每周 / 计费周期）。百分比均为 0–100。 */
export interface QuotaWindowView {
  readonly kind: 'session' | 'weekly' | 'weeklyModel' | 'cycle';
  /**
   * 窗口附加名：按模型的每周填模型名（如 `Fable`）；Antigravity 的标准额度池填保留值
   * `gemini` / `3p`（Webview 翻译成池名），独立模型池保留服务端分组名（如 `Gemini 4 Argon`）；
   * CodeBuddy 计费周期可留空或用包名。
   */
  readonly label: string;
  /** 该额度分组包含的模型名列表（例如 Antigravity 额度池下的模型清单），底层未提供时为 undefined。 */
  readonly models?: readonly string[];
  readonly usedPercent: number;
  readonly remainingPercent: number;
  /** 积分模式下该窗口的绝对余额 / 总量 / 已用量（如 CodeBuddy 积分），底层未提供时为 undefined。 */
  readonly remainingAmount?: number;
  readonly totalAmount?: number;
  readonly usedAmount?: number;
  /** 可选自定义单位（如 `credits` / `积分`）；缺省时按界面语言包展示积分单位。 */
  readonly unit?: string;
  /** 重置时间（epoch ms），底层没给或尚未消耗时为 undefined。 */
  readonly resetsAt?: number;
  readonly severity?: 'normal' | 'warning' | 'critical';
  readonly isActive?: boolean;
}

/** 官方订阅用量与限额余量。由宿主查询后下发，不含任何凭据信息。 */
export interface QuotaView {
  /** 展示模式：未指定时默认 `'percent'`（窗口包含绝对积分数时自动按 `'credits'` 展示）。 */
  readonly mode?: QuotaDisplayMode;
  readonly windows: readonly QuotaWindowView[];
  /** 额外用量（按量计费的额度池），底层没开启时为 undefined。 */
  readonly extraUsage?: { readonly usedPercent: number; readonly remainingPercent: number };
  /** 查询时间（epoch ms）。 */
  readonly queriedAt: number;
}

/** 一轮对话：从用户消息开始，到 `turnDone`（或下一条用户消息）结束。 */
export interface TurnView {
  /** 这一轮的用户消息 id。 */
  readonly id: string;
  /** 从 1 开始的轮次。 */
  readonly seq: number;
  readonly status: 'running' | 'completed' | 'interrupted' | 'failed';
  /** 本轮用时（底层提供时）。 */
  readonly durationMs?: number;
  /** 本轮 token 用量（底层提供时；目前保留字段，尚未填充）。 */
  readonly usage?: TokenBreakdown;
  /** 本轮真正改过的文件（编辑活动与每轮改动汇总，去重）。 */
  readonly authoredPaths: readonly string[];
}

/** 当前会话（或尚未创建的新对话）的元信息。 */
export interface SessionHeader {
  /** undefined 表示新对话：第一条消息发送时才在 dsh 里创建会话。 */
  readonly id?: string;
  readonly title: string;
  readonly running: boolean;
  /** 正在执行原生上下文压缩。 */
  readonly compacting?: boolean;
  readonly hasOlder: boolean;
  readonly loadingOlder: boolean;
  /** 从条目推导出的回合：每轮的用户消息、状态、用时和改过的文件（见 `turns.ts`）。 */
  readonly turns?: readonly TurnView[];
  /** 与 dsh 的同步状态。 */
  readonly sync: 'idle' | 'opening' | 'live' | 'disconnected' | 'failed';
  readonly failure?: string;
  /** 上下文窗口占用比例，0–1。 */
  readonly contextUsage?: number;
  /** 上下文已用和窗口大小（token），用于提示。 */
  readonly contextTokens?: { readonly used: number; readonly window: number };
  /** 上下文用量明细（缓存读写、输入输出、累计与费用），悬浮在上下文圆环上时展示；底层不提供时为 undefined。 */
  readonly contextDetail?: ContextDetail;
  /** 会话列表还在读取。 */
  readonly listLoading?: boolean;
  /** 计划模式（`/plan`）：dsh 只做计划，不改文件。 */
  readonly planMode?: boolean;
  /** dsh 的待办列表（`todo_write`），没有时为 undefined。 */
  readonly todos?: readonly { readonly content: string; readonly status: 'pending' | 'in_progress' | 'completed' }[];
  /** 长任务目标（`/goal`）。 */
  readonly goal?: {
    readonly objective: string;
    readonly phase: 'active' | 'paused' | 'blocked' | 'complete';
    readonly round: number;
    readonly maxRounds: number;
    readonly blockedReason?: string;
  };
  /** 多根工作区时当前对应的文件夹名。 */
  readonly folder?: string;
  /** 当前这一轮开始的时间（毫秒时间戳，dsh 所在机器的时钟）；运行中才有。 */
  readonly runningSince?: number;
  /** 这是一个子代理的会话：只能查看，消息由父会话里的代理发送。 */
  readonly subagentOf?: { readonly parentId: string };
  /** 本会话（已加载的历史里）改过的文件；没有改动时为 undefined。 */
  readonly changes?: SessionChangesView;
  /** 已记录 Git 检查点的回合序号列表（1-based，跨底层通用）。 */
  readonly checkpoints?: readonly number[];
  /** 当前会话绑定的独立 worktree 路径（如有）。 */
  readonly worktreePath?: string;
  /** 当前会话绑定的 worktree 分支名（如有）。 */
  readonly worktreeBranch?: string;
  /** 当前会话生效的渠道绑定（官方账号或第三方服务商），按会话独立隔离。 */
  readonly channel?: BackendChannelBinding;
  /** 无痕模式：开启后本会话不读取也不写入跨底层本地记忆，且不累计记忆访问次数。 */
  readonly incognito?: boolean;
}

/** 对话面板里打开的一个标签：一个会话，或还没发送第一条消息的新对话。 */
export interface TabView {
  /** 标签的标识，切换、关闭时用；新对话的标签在第一条消息发送后仍沿用同一个 key。 */
  readonly key: string;
  readonly sessionId?: string;
  /** 所属智能体（底层）id：用于在标签标题前展示智能体图标并支持跨智能体切换。 */
  readonly backendId?: string;
  /** 所属智能体显示名（用于图标回退与悬浮提示）。 */
  readonly backendName?: string;
  readonly title: string;
  readonly running: boolean;
  /** 有等待处理的审批或提问。 */
  readonly needsAttention?: boolean;
  /** 该标签所属的项目目录路径（用于多项目会话标签隔离与切换）。 */
  readonly projectPath?: string;
  /** 该标签所属的项目名称（多项目标签共存时用于区分项目来源）。 */
  readonly projectName?: string;
  /** 该标签绑定的独立 worktree 路径（支持多 worktree 并行运行）。 */
  readonly worktreePath?: string;
  /** 该标签绑定的 worktree 分支名。 */
  readonly worktreeBranch?: string;
}

export interface TabsState {
  readonly items: readonly TabView[];
  readonly active: string;
}

export type SplitLayoutKind = 'single' | 'cols-2' | 'rows-2' | 'grid-3' | 'grid-4';

/** 异构分屏槽位内容类型（F4："Split Anything"）。 */
export type SplitPaneKind = 'chat' | 'diff' | 'terminal' | 'browser';

/** 单个分屏槽位的内容描述符。 */
export type SplitSlotDescriptor =
  | { readonly kind: 'chat'; readonly tabKey: string }
  | { readonly kind: 'diff'; readonly path?: string }
  | { readonly kind: 'terminal'; readonly terminalId?: string }
  | { readonly kind: 'browser'; readonly tabId?: string };

/** 多窗格分屏时单个次级窗格的轻量实时会话切片。 */
export interface PaneSessionSnapshot {
  readonly tabKey: string;
  readonly backendId: string;
  readonly session: SessionHeader;
  readonly items: readonly Item[];
  readonly interactions: readonly PendingInteraction[];
}
