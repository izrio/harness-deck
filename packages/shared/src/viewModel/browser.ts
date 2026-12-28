/** 右侧面板内置浏览器状态与 AI MCP 连接信息。 */

export type BrowserStatus = 'stopped' | 'starting' | 'running' | 'error';

export type BrowserViewportPreset = 'responsive' | 'desktop' | 'tablet' | 'mobile';

export type BrowserConsoleLevel = 'log' | 'info' | 'warn' | 'error' | 'debug';

export type BrowserConsoleEntryKind =
  | 'console'
  | 'exception'
  | 'browser'
  | 'command'
  | 'result'
  | 'group'
  | 'groupCollapsed'
  | 'table';

export interface BrowserConsoleStackFrame {
  readonly functionName: string;
  readonly url: string;
  readonly lineNumber: number;
  readonly columnNumber: number;
}

export interface BrowserConsoleProperty {
  readonly name: string;
  readonly value: BrowserConsoleArg;
  readonly isOwn?: boolean;
  readonly internal?: boolean;
}

export interface BrowserConsoleArg {
  readonly type: 'string' | 'number' | 'boolean' | 'undefined' | 'symbol' | 'bigint' | 'object' | 'function';
  readonly subtype?: string;
  readonly className?: string;
  readonly value?: string | number | boolean | null;
  readonly description?: string;
  readonly objectId?: string;
  readonly preview?: readonly BrowserConsoleProperty[];
  readonly overflow?: boolean;
}

export interface BrowserConsoleFormattedSegment {
  readonly text?: string;
  readonly style?: Readonly<Record<string, string>>;
  readonly arg?: BrowserConsoleArg;
}

export interface BrowserConsoleTableData {
  readonly columns: readonly string[];
  readonly rows: readonly Readonly<Record<string, string>>[];
}

export interface BrowserConsoleEntry {
  readonly id: number;
  readonly level: BrowserConsoleLevel;
  readonly text: string;
  readonly timestamp: number;
  readonly kind?: BrowserConsoleEntryKind;
  readonly args?: readonly BrowserConsoleArg[];
  readonly formatted?: readonly BrowserConsoleFormattedSegment[];
  readonly source?: BrowserConsoleStackFrame;
  readonly stackTrace?: readonly BrowserConsoleStackFrame[];
  readonly groupDepth?: number;
  readonly groupId?: number;
  readonly parentGroupId?: number;
  readonly table?: BrowserConsoleTableData;
}

export interface BrowserAiActionView {
  readonly tool: string;
  readonly summary: string;
  readonly at: number;
  readonly x?: number;
  readonly y?: number;
}

export interface BrowserDomBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface BrowserDomGapRect extends BrowserDomBox {
  readonly axis: 'row' | 'column';
}

export interface BrowserDomBoxModel {
  readonly margin: readonly [number, number, number, number];
  readonly border: readonly [number, number, number, number];
  readonly padding: readonly [number, number, number, number];
  readonly rowGap?: number;
  readonly columnGap?: number;
  readonly gapRects?: readonly BrowserDomGapRect[];
}

export interface BrowserDomBreadcrumb {
  readonly label: string;
  readonly selector: string;
}

export interface BrowserDomChildSummary {
  readonly label: string;
  readonly selector: string;
  readonly childCount: number;
  readonly textPreview?: string;
}

export interface BrowserDomTreeNode {
  readonly selector: string;
  readonly nodeType: 'doctype' | 'element' | 'text' | 'comment';
  readonly tag?: string;
  readonly label?: string;
  readonly attributes?: readonly { readonly name: string; readonly value: string }[];
  readonly text?: string;
  readonly inlineText?: string;
  readonly childCount: number;
  readonly children?: readonly BrowserDomTreeNode[];
  readonly hasMoreChildren?: boolean;
}

export interface BrowserCssDeclaration {
  readonly name: string;
  readonly value: string;
  readonly important?: boolean;
  readonly disabled?: boolean;
  readonly overridden?: boolean;
}

export interface BrowserCssRule {
  readonly selector: string;
  readonly source?: string;
  readonly origin: 'inline' | 'regular' | 'user-agent' | 'inherited';
  readonly inheritedFrom?: string;
  readonly declarations: readonly BrowserCssDeclaration[];
}

export interface BrowserElementAttributes {
  readonly href?: string;
  readonly alt?: string;
  readonly placeholder?: string;
  readonly title?: string;
  readonly type?: string;
  readonly value?: string;
}

/** 供对话输入框与已发送气泡引用的结构化页面元素快照（参考 Kettu BrowserElementAnnotation）。 */
export interface BrowserElementAnnotation {
  readonly id: string;
  readonly url: string;
  readonly pageTitle?: string;
  readonly selector: string;
  readonly tag: string;
  readonly domId?: string;
  readonly classes?: readonly string[];
  readonly label?: string;
  readonly role?: string;
  readonly accessibleName?: string;
  /** 经敏感表单与密码后代脱敏后的可见渲染文本。 */
  readonly text?: string;
  readonly attributes?: BrowserElementAttributes;
  /** 命中的非 UA 来源 CSS（如 `Overview.vue:110 (.quality-overview__body)`）。 */
  readonly sourceCss?: string;
  readonly rect: BrowserDomBox;
  readonly viewport: { readonly width: number; readonly height: number };
  /** 仅用于页面视口选中态叠层展示 margin / padding / gap，不写入发送文本。 */
  readonly boxModel?: BrowserDomBoxModel;
}

export interface BrowserDomElement {
  readonly tag: string;
  readonly id?: string;
  readonly classes: readonly string[];
  readonly selector: string;
  /** 优先 `#id` / `data-testid` / 唯一语义属性 / 稳定非哈希类名的可读定位选择器。 */
  readonly stableSelector?: string;
  readonly label: string;
  readonly role?: string;
  readonly accessibleName?: string;
  readonly rect: BrowserDomBox;
  readonly boxModel?: BrowserDomBoxModel;
  readonly attributes: readonly { readonly name: string; readonly value: string }[];
  /** 经敏感字段脱敏后的关键交互属性（href / alt / placeholder / title / type / value）。 */
  readonly safeAttributes?: BrowserElementAttributes;
  readonly inlineStyle: string;
  readonly computedStyles: Readonly<Record<string, string>>;
  readonly allComputedStyles?: Readonly<Record<string, string>>;
  readonly matchedRules?: readonly BrowserCssRule[];
  /** 直接文本子节点短预览（供 Elements DOM 树展示）。 */
  readonly textPreview?: string;
  /** 元素及后代经脱敏后的可见渲染文本（innerText 截断，供 AI 与引用芯片读取）。 */
  readonly visibleText?: string;
  readonly outerHtml: string;
  /** 若元素位于同源 iframe 内，记录该 iframe 文档地址。 */
  readonly frameUrl?: string;
  readonly ancestors: readonly BrowserDomBreadcrumb[];
  readonly children: readonly BrowserDomChildSummary[];
  readonly domTree?: BrowserDomTreeNode;
  readonly doctype?: string;
}

export interface BrowserNetworkEntry {
  readonly requestId: string;
  readonly url: string;
  readonly method: string;
  readonly resourceType: string;
  readonly status?: number;
  readonly statusText?: string;
  readonly mimeType?: string;
  readonly protocol?: string;
  readonly fromCache?: boolean;
  readonly encodedDataLength?: number;
  readonly durationMs?: number;
  readonly startedAt: number;
  readonly finished: boolean;
  readonly failed?: boolean;
  readonly errorText?: string;
  readonly requestHeaders?: Readonly<Record<string, string>>;
  readonly responseHeaders?: Readonly<Record<string, string>>;
  readonly postData?: string;
}

export interface ChromeRelayTabGroupView {
  readonly scopeId: string;
  readonly groupId?: number;
  readonly title?: string;
  readonly color?: string;
  readonly tabCount?: number;
  readonly lastActiveAt?: number;
}

export interface ChromeRelayState {
  readonly enabled: boolean;
  readonly running: boolean;
  readonly connected: boolean;
  readonly port?: number;
  readonly token?: string;
  readonly extensionPath?: string;
  readonly browserName?: string;
  readonly tabGroups: readonly ChromeRelayTabGroupView[];
  readonly error?: string;
}

export interface BrowserState {
  /** 该浏览器实例所属标签页 ID（默认 `'browser'`，多会话独立浏览器为 `session-...`）。 */
  readonly tabId?: string;
  /** 绑定占用该浏览器实例的会话作用域标识（若由特定会话独占）。 */
  readonly ownerSession?: string;
  readonly status: BrowserStatus;
  readonly url: string;
  readonly title: string;
  readonly loading: boolean;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly viewportPreset: BrowserViewportPreset;
  /** 是否自动将内置浏览器作为 MCP 工具注入到 AI 智能体（默认 true）。 */
  readonly aiEnabled: boolean;
  /** 本地 MCP HTTP 端点（127.0.0.1），可供外部或 AI 代理连接。 */
  readonly mcpUrl?: string;
  /** 本地 CDP 调试地址（如 http://127.0.0.1:9222），支持外部工具直连。 */
  readonly cdpUrl?: string;
  /** 当前运行中的浏览器可执行路径或附着的远程地址。 */
  readonly executablePath?: string;
  /** 本机自动检测到的浏览器路径。 */
  readonly detectedExecutable?: string;
  /** 最近一次 AI 操作浏览器的摘要与坐标（用于在画面上展示操作高亮）。 */
  readonly lastAiAction?: BrowserAiActionView;
  /** 最近控制台日志与未捕获异常（环形缓冲）。 */
  readonly consoleLogs: readonly BrowserConsoleEntry[];
  /** 导航或刷新页面时是否保留已有控制台日志。 */
  readonly preserveConsoleLog?: boolean;
  /** 最近网络请求记录（环形缓冲，供 DevTools Network 面板调试）。 */
  readonly networkRequests?: readonly BrowserNetworkEntry[];
  /** 主框架每次重载、跳转或停止时递增的页面代数，供前端可靠感知同 URL 刷新并清理选中态。 */
  readonly pageGeneration?: number;
  /** Chrome 扩展接管桥接状态（P1-4）。 */
  readonly chromeRelay?: ChromeRelayState;
  readonly error?: string;
}
