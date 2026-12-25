/** 通用基础视图模型：语言、连接、工作区、Diff 引用、外观与文件预览。 */

/** 界面语言：跟随 VS Code 的显示语言（中文用 zh，其他用 en），可以用设置 `harnessDeck.ui.language` 指定。 */
export type Locale = 'zh' | 'en';

export type ConnectionState = 'idle' | 'connecting' | 'connected';

export interface WorkspaceState {
  /** 工作区里有未保存内容的文件数。 */
  readonly dirtyFiles: number;
}

/**
 * 打开某个改动的 Diff：单次工具调用（来自会话日志，长期可用）、本轮汇总里的一个文件（Host 内存中），
 * 或整个会话对某个文件的累计改动（`path` 是 Host 给出的绝对路径）。
 */
export type DiffRef =
  | { readonly kind: 'tool'; readonly callId: string }
  | { readonly kind: 'turn'; readonly seq: number; readonly index: number }
  | { readonly kind: 'session'; readonly path: string };

export interface LineStats {
  readonly additions: number;
  readonly deletions: number;
}

export interface ChangedFileView extends Partial<LineStats> {
  /** 工作区相对路径（工作区外为绝对路径）。 */
  readonly path: string;
  readonly ref: DiffRef;
  readonly created?: boolean;
  readonly flags?: readonly ('binary' | 'oversized')[];
}

/** 当前会话累计改动的文件：显示在输入框上方的改动栏。 */
export interface SessionChangesView {
  readonly files: readonly ChangedFileView[];
  readonly additions: number;
  readonly deletions: number;
}

/**
 * 界面外观与排版（对应设置 `harnessDeck.ui.*`）。
 * - 主题：`theme`（浅色/深色/跟随系统）。
 * - 阅读与聊天：`fontFamily`、`fontSize`、`lineHeight`、`paragraphSpacing`、`contentWidth` 共用于聊天回复、计划和 Markdown 文件预览，切换主题不会改变这些设置。
 * - 终端与代码：`codeFontFamily`、`terminalFontSize`、`terminalLineHeight`。
 */
export type ThemePreset = 'default' | 'grove' | 'ocean' | 'ember' | 'iris';

/** 界面动效模式：system（跟随系统）、on（始终开启，适配云桌面 / 远程桌面）、reduced（减弱动效）。 */
export type MotionMode = 'system' | 'on' | 'reduced';

export interface AppearanceState {
  readonly theme?: 'system' | 'light' | 'dark';
  /** 精选 OKLCH 配色预设（default 为 Quiet Zinc / Cool Slate）。 */
  readonly preset?: ThemePreset;
  /** 高对比度增强模式（提升边框与文本对比度）。 */
  readonly highContrast?: boolean;
  /** 界面动效模式（默认跟随系统 prefers-reduced-motion）。 */
  readonly motion?: MotionMode;
  readonly fontSize?: number;
  readonly fontFamily?: string;
  readonly lineHeight?: number;
  readonly paragraphSpacing?: number;
  readonly contentWidth?: number;
  readonly codeFontFamily?: string;
  readonly terminalFontSize?: number;
  readonly terminalLineHeight?: number;
}

/** 面板内 Markdown 文件预览状态。 */
export interface MarkdownPreviewData {
  readonly path: string;
  readonly title: string;
  readonly content?: string;
  readonly error?: string;
}

/** 移动端与内置代码/Diff 审阅查看器数据（HD-25 / P0-1）。 */
export interface DiffContentData {
  readonly path: string;
  readonly title: string;
  readonly language?: string;
  readonly kind: 'pair' | 'unified' | 'cannotPreview' | 'file';
  readonly before?: string;
  readonly after?: string;
  readonly patchText?: string;
  readonly message?: string;
  readonly additions?: number;
  readonly deletions?: number;
  readonly truncated?: boolean;
  readonly readonly?: boolean;
  /** 是否允许在内置 CodeMirror 6 编辑器中直接保存修改。 */
  readonly editable?: boolean;
  /** 打开文件时直接定位并高亮的目标行号（1-based，例如从内容搜索或代码引用跳转）。 */
  readonly startLine?: number;
  /** 当前文件内容的 SHA-256 指纹，用于保存时的乐观并发冲突检测。 */
  readonly version?: string;
  /** 图片/SVG 媒体的内联 data URL（用于缩放预览，表示 after / 当前工作区版本）。 */
  readonly mediaDataUrl?: string;
  readonly mediaMimeType?: string;
  /** 变更前图片/SVG 媒体的内联 data URL（用于并排 / 滑块 / 叠层对比）。 */
  readonly beforeMediaDataUrl?: string;
  readonly beforeMediaMimeType?: string;
  /** 当前 Diff 的比较模式：working（相对 HEAD/暂存区）或 branch（相对 merge-base）。 */
  readonly diffMode?: 'working' | 'branch';
  /** 分支合并 Diff 所基于的基线引用名（如 `origin/main`）。 */
  readonly baseRef?: string;
  /** 文件原始字节数（用于媒体与大文件提示）。 */
  readonly fileSize?: number;
  /** 若来自 Git 工作区改动，记录相对路径与暂存态以支持按 Hunk 暂存/撤销。 */
  readonly sourceControlPath?: string;
  readonly staged?: boolean;
}
