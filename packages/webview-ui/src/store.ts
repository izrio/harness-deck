/**
 * Webview 端的状态：Host 推送的快照和增量合并在这里。
 * Host 是唯一的状态来源，这里只做缓存和按 id 的增量合并。
 */
import { useSyncExternalStore } from 'react';
import { loadState, postToHost, saveState } from './vscode.ts';
import {
  browserAnnotationKey,
  canonicalBrowserUrl,
  dedupeBrowserAnnotations,
  MAX_BROWSER_ANNOTATIONS,
} from './lib/browserAnnotations.ts';
import {
  DEFAULT_SESSION_EXPIRATION_DAYS,
  type AccountsState,
  type AppearanceState,
  type BrowserConsoleProperty,
  type BrowserDomElement,
  type BrowserDomTreeNode,
  type BrowserElementAnnotation,
  type BrowserState,
  type ClientSurface,
  type CommandView,
  type DiffContentData,
  type DiffRef,
  type ConnectionState,
  type ContextState,
  type ExtensionsState,
  type FileCandidate,
  type HostIdeKind,
  type Locale,
  type HostToWebview,
  type Item,
  type MarkdownPreviewData,
  type McpMarketDetail,
  type McpMarketItem,
  type ModelState,
  type PaneSessionSnapshot,
  type PendingInteraction,
  type PermissionState,
  type PreferencesState,
  type ProjectsState,
  type PromptImage,
  type ProviderModelItem,
  type ProvidersState,
  type QuotaView,
  type RemoteFileEntry,
  type RemoteScope,
  type RemoteState,
  type RemoteStorageBreadcrumb,
  type RemoteStoragesState,
  type RuntimeStatus,
  type SessionHeader,
  type SessionListItem,
  type SkillMarketDetail,
  type SkillMarketItem,
  type SourceControlCommitDetailView,
  type SourceControlCommitFileView,
  type SourceControlCommitView,
  type SplitLayoutKind,
  type BackendsState,
  type TabsState,
  type TerminalState,
  type WorkbenchModule,
  type WorkbenchState,
  type WorkspaceContentMatch,
  type WorkspaceState,
} from '@harness-deck/shared';

export type SettingsTab =
  | 'appearance'
  | 'notifications'
  | 'remote'
  | 'agents'
  | 'accounts'
  | 'providers'
  | 'skills'
  | 'mcp'
  | 'session'
  | 'commands'
  | 'projects'
  | 'other';

export type RightPanelTab = 'files' | 'git' | 'terminal' | 'browser';

export interface RightPanelTabItem {
  readonly id: string;
  readonly kind: RightPanelTab;
  readonly terminalSessionId?: string;
}

export interface PanelDirState {
  readonly items: readonly FileCandidate[];
  readonly loading: boolean;
  readonly loaded: boolean;
  readonly truncated?: boolean;
  readonly error?: string;
}

export interface PanelFilesState {
  /** 按规范化相对目录路径索引（`''` 代表根目录）的目录内容缓存。 */
  readonly dirs: Readonly<Record<string, PanelDirState>>;
  /** 搜索模式（query 非空）的文件名匹配结果状态。 */
  readonly search: {
    readonly requestId: number;
    readonly query: string;
    readonly items: readonly FileCandidate[];
    readonly loading: boolean;
    readonly truncated?: boolean;
    readonly error?: string;
  };
  /** 内容搜索模式（query 非空）的全文匹配行结果状态。 */
  readonly contentSearch: {
    readonly requestId: number;
    readonly query: string;
    readonly matches: readonly WorkspaceContentMatch[];
    readonly loading: boolean;
    readonly truncated?: boolean;
    readonly error?: string;
  };
  /** 宿主文件监听器推送的变更序号与受影响目录列表。 */
  readonly fsVersion: number;
  readonly changedDirs: readonly string[];
}

export interface OpenFileTab {
  readonly key: string;
  readonly data: DiffContentData;
  readonly pinned: boolean;
  readonly draft?: string;
  readonly saved?: string;
}

export interface FileReviewNote {
  readonly id: string;
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly snippet: string;
  readonly comment: string;
  readonly createdAt: number;
}

export interface BrowserFrameEvent {
  readonly data: string;
  readonly format?: 'png' | 'jpeg';
  readonly width: number;
  readonly height: number;
  readonly timestamp: number;
}

export interface BrowserInspectEvent {
  readonly mode: 'hover' | 'select' | 'annotate';
  readonly element?: BrowserDomElement;
  readonly implicit?: boolean;
}

export interface BrowserDomChildrenEvent {
  readonly selector: string;
  readonly children: readonly BrowserDomTreeNode[];
  readonly hasMore?: boolean;
}

export interface BrowserNetworkBodyEvent {
  readonly requestId: string;
  readonly body?: string;
  readonly base64Encoded?: boolean;
  readonly error?: string;
}

export interface BrowserConsoleObjectEvent {
  readonly requestId: string;
  readonly objectId: string;
  readonly properties?: readonly BrowserConsoleProperty[];
  readonly error?: string;
}

export interface BrowserConsoleCompletionsEvent {
  readonly requestId: string;
  readonly prefix: string;
  readonly items: readonly string[];
}

export interface BrowserElementScreenshotEvent {
  readonly requestId: string;
  readonly data?: string;
  readonly mediaType?: 'image/png';
  readonly error?: string;
}

export interface BrowserFindInPageEvent {
  readonly query: string;
  readonly activeIndex: number;
  readonly total: number;
}

export interface QuotaFetchResult {
  readonly requestId: number;
  readonly quota?: QuotaView;
  readonly error?: string;
}

const MAX_QUOTA_RESULTS = 16;

export interface Toast {
  readonly id: number;
  readonly level: 'info' | 'error';
  readonly text: string;
}

export interface OverviewDoneEntry {
  readonly id: string;
  readonly kind: 'blocking' | 'message';
  readonly title: string;
  readonly outcome: string;
  readonly answeredAt: number;
  readonly projectName?: string;
  readonly backendName?: string;
  readonly backendId?: string;
  readonly sessionId?: string;
  readonly projectPath?: string;
  readonly taskId?: string;
  readonly ruleId?: string;
  readonly summary?: string;
}

export interface OverviewUiState {
  readonly tab: 'open' | 'done';
  readonly deferredIds: readonly string[];
  readonly doneItems: readonly OverviewDoneEntry[];
  readonly selectedOpenId?: string;
  readonly selectedDoneId?: string;
}

export interface ViewState {
  readonly hostKind: HostIdeKind;
  readonly clientSurface: ClientSurface;
  readonly clientScope: RemoteScope;
  readonly ready: boolean;
  readonly runtime: RuntimeStatus;
  readonly connection: ConnectionState;
  readonly sessions: readonly SessionListItem[];
  readonly tabs: TabsState;
  /** 桌面端/宽屏多窗格分屏布局与各窗格槽位绑定的标签 key。 */
  readonly splitLayout: SplitLayoutKind;
  readonly splitSlotKeys: readonly string[];
  readonly paneSnapshots: Readonly<Record<string, PaneSessionSnapshot>>;
  /** 可选的底层和当前底层。 */
  readonly backends: BackendsState;
  /** 第三方编程套餐与自定义模型服务商及智能体绑定。 */
  readonly providers: ProvidersState;
  /** 各智能体官方渠道多账号管理与渠道路由状态。 */
  readonly accounts: AccountsState;
  /** 技能（SKILL.md）与统一 MCP 服务器状态。 */
  readonly extensions: ExtensionsState;
  /** 最近一次「从接口获取模型」的结果。 */
  readonly providerFetchResult?: {
    readonly requestId: number;
    readonly models: readonly ProviderModelItem[];
    readonly error?: string;
  };
  /** 最近一次「导出官方账号」的结果。 */
  readonly accountsExportResult?: {
    readonly requestId: number;
    readonly json: string;
    readonly count: number;
    readonly includesSecrets: boolean;
  };
  /** 最近一次官方订阅额度查询结果；`quota` 缺失表示不可用。 */
  readonly quotaFetchResult?: QuotaFetchResult;
  /** 按 requestId 索引的近期订阅额度查询结果，防止并发或乱序回包互相覆盖。 */
  readonly quotaFetchResults: Readonly<Record<number, QuotaFetchResult>>;
  readonly session: SessionHeader;
  readonly sessionKey: string;
  readonly items: readonly Item[];
  readonly models: ModelState;
  /** 当前会话等待处理的审批和提问。 */
  readonly interactions: readonly PendingInteraction[];
  readonly permissions: PermissionState;
  readonly workspace: WorkspaceState;
  readonly context: ContextState;
  readonly locale: Locale;
  readonly commands: readonly CommandView[];
  /** 最近一次 `@` 补全的结果。 */
  readonly fileCandidates: { readonly requestId: number; readonly items: readonly FileCandidate[] };
  /** 右侧面板「文件」标签页的工作区目录懒加载缓存与搜索结果。 */
  readonly panelFiles: PanelFilesState;
  /** 已配置的远端存储源列表（Google Cloud Storage / Google Drive / WebDAV）。 */
  readonly remoteStorages: RemoteStoragesState;
  /** 右侧面板当前正在浏览的远端文件目录内容。 */
  readonly remoteFiles: {
    readonly requestId: number;
    readonly storageId?: string;
    readonly dirPath: string;
    readonly breadcrumbs: readonly RemoteStorageBreadcrumb[];
    readonly items: readonly RemoteFileEntry[];
    readonly loading: boolean;
    readonly error?: string;
  };
  /** 最近一次本地或远端文件写操作结果（用于触发列表自动刷新）。 */
  readonly lastFileAction?: {
    readonly storageId: string;
    readonly action: 'upload' | 'download' | 'delete' | 'mkdir' | 'test' | 'create' | 'rename';
    readonly ok: boolean;
    readonly path?: string;
    readonly oldPath?: string;
    readonly n: number;
  };
  readonly toasts: readonly Toast[];
  /**
   * 把一段文字放进输入框；`n` 每次递增，输入框据此更新。
   * replace：「编辑后重发」和示例任务，换掉输入框里的内容；restore：消息没发出去，放回原文，输入框里已经新写的内容保留在后面；append：在现有草稿末尾追加批注内容。
   */
  readonly prefill: { readonly text: string; readonly n: number; readonly mode: 'replace' | 'restore' | 'append' };
  /** Host 通过文件选择器传入的图片列表；`n` 每次递增，输入框据此追加。 */
  readonly pendingImages: { readonly images: readonly PromptImage[]; readonly n: number };
  /** Host 通过文件选择器传入的新建任务附件路径；`n` 每次递增，新建任务弹窗据此追加 `@path`。 */
  readonly pendingTaskFiles: { readonly paths: readonly string[]; readonly n: number };
  /** 按运行时缓存的模型与权限目录（新建任务切换运行时时动态拉取并缓存）。 */
  readonly backendModelsCache: Readonly<
    Record<
      string,
      {
        readonly requestId: number;
        readonly models: ModelState;
        readonly permissions?: PermissionState;
      }
    >
  >;
  /** Host 要求聚焦输入框的次数，组件据此触发聚焦。 */
  readonly focusRequests: number;
  readonly appearance: AppearanceState;
  readonly preferences: PreferencesState;
  readonly projects: ProjectsState;
  readonly workbench: WorkbenchState;
  readonly activeModule: WorkbenchModule;
  readonly moduleExplicit: boolean;
  readonly pendingCreateTask: boolean;
  readonly pendingCreateSchedule: boolean;
  readonly inspectScheduleRuleId?: string;
  readonly overviewUi: OverviewUiState;
  readonly rightPanelOpen: boolean;
  readonly rightPanelTabs: readonly RightPanelTab[];
  readonly rightPanelTabItems: readonly RightPanelTabItem[];
  readonly rightPanelTab: RightPanelTab;
  readonly rightPanelActiveTabId?: string;
  readonly rightPanelWidth?: number;
  readonly rightPanelExplicit: boolean;
  readonly settingsOpen: boolean;
  readonly settingsTab: SettingsTab;
  readonly markdownPreview?: MarkdownPreviewData & { readonly loading?: boolean };
  readonly skillMarketDetail?: SkillMarketDetail;
  readonly mcpMarketDetail?: McpMarketDetail;
  readonly diffContent?: DiffContentData;
  /** 内置文件/Diff 查看器的多标签页列表与当前激活标签键（参考 Kettu FileTabBar）。 */
  readonly openFileTabs: readonly OpenFileTab[];
  readonly activeFileTabKey?: string;
  /** 代码审阅行级批注集合（参考 Kettu FileReviewDock，支持跨多文件汇总后一次发给智能体）。 */
  readonly fileReviews: readonly FileReviewNote[];
  readonly remote?: RemoteState;
  readonly terminal: TerminalState;
  /** 后台未选中终端的新输出未读标记（切到该终端时清除）。 */
  readonly terminalUnreadIds: Readonly<Record<string, boolean>>;
  /** 终端水平分屏的第二窗格会话 ID 与当前聚焦侧。 */
  readonly terminalSplitId?: string;
  readonly terminalFocusedSide: 'primary' | 'secondary';
  readonly browser: BrowserState;
  /** 按会话标签页 key 保存的已固定浏览器元素引用芯片（参考 Kettu）。 */
  readonly browserAnnotationsByTab: Readonly<Record<string, readonly BrowserElementAnnotation[]>>;
  /** 当前在内置浏览器中显式选中/高亮的区块快照（供 Composer 与 AI 自动读取）。 */
  readonly activeBrowserSelection?: BrowserElementAnnotation;
  /** 用户在 Composer 中主动临时排除的当前浏览器选中区块键（切换到新元素时自动恢复）。 */
  readonly activeBrowserSelectionExcludedKey?: string;
  readonly fileSavedResult?: {
    readonly path: string;
    readonly ok: boolean;
    readonly error?: string;
    readonly version?: string;
    readonly conflict?: boolean;
    readonly n: number;
  };
  readonly draftGeneratedResult?: {
    readonly requestId: number;
    readonly kind: 'commit' | 'pr';
    readonly message?: string;
    readonly title?: string;
    readonly body?: string;
    readonly error?: string;
  };
  readonly gitLogResult?: {
    readonly requestId: number;
    readonly commits: readonly SourceControlCommitView[];
    readonly hasMore: boolean;
    readonly append?: boolean;
    readonly error?: string;
  };
  readonly gitCommitDetailResult?: {
    readonly requestId: number;
    readonly detail?: SourceControlCommitDetailView;
    readonly error?: string;
  };
  readonly gitStashDetailResult?: {
    readonly requestId: number;
    readonly index: number;
    readonly files: readonly SourceControlCommitFileView[];
    readonly error?: string;
  };
  /** 图片内容缓存：`local:<localId>` 或 attachmentId → data URL；'loading' 读取中，'error' 读不到。 */
  readonly images: Readonly<Record<string, string>>;
  /** 会话 Markdown 中引用的本地/外部图片缓存：`src` → 加载状态与 data URL。 */
  readonly markdownImages: Readonly<Record<string, MarkdownImageEntry>>;
  /** 正在打开的 Diff：`key` 是 DiffRef 的 JSON，对应的行显示加载中。 */
  readonly openingDiff?: { readonly token: number; readonly key: string };
}

export interface MarkdownImageEntry {
  readonly status: 'loading' | 'loaded' | 'error';
  readonly dataUrl?: string;
  readonly resolvedPath?: string;
  readonly error?: string;
}

const emptyWorkbench: WorkbenchState = {
  overview: { waiting: [], todos: [], running: [], upcoming: [], unread: [] },
  schedules: [],
  agents: [],
  tasks: { items: [], autoRun: true },
  sessionGroups: [],
};

function readInitialBackends(): BackendsState {
  if (typeof (globalThis as { acquireVsCodeApi?: unknown }).acquireVsCodeApi !== 'function') {
    return { items: [], active: 'claude', defaultBackend: 'claude' };
  }
  try {
    const saved = loadState().activeBackend;
    if (saved?.id && saved.name) {
      return {
        items: [{ id: saved.id, name: saved.name, kind: saved.kind ?? 'acp' }],
        active: saved.id,
      };
    }
  } catch {
    // ignore
  }
  return { items: [], active: 'claude', defaultBackend: 'claude' };
}

function persistActiveBackend(backends: BackendsState | undefined): void {
  if (!backends) return;
  const current = backends.items.find((b) => b.id === backends.active);
  if (!current) return;
  try {
    saveState({ activeBackend: { id: current.id, name: current.name, kind: current.kind } });
  } catch {
    // 测试环境中 acquireVsCodeApi 未必已就绪，忽略本地持久化异常
  }
}

function readInitialHostKind(): HostIdeKind {
  return (globalThis as { __HARNESS_DECK_HOST__?: unknown }).__HARNESS_DECK_HOST__ === 'jetbrains' ? 'jetbrains' : 'vscode';
}

function readInitialClientSurface(): ClientSurface {
  return (globalThis as { __HARNESS_DECK_CLIENT_SURFACE__?: unknown }).__HARNESS_DECK_CLIENT_SURFACE__ === 'mobile-web'
    ? 'mobile-web'
    : 'ide';
}

const emptyBrowser: BrowserState = {
  status: 'stopped',
  url: 'about:blank',
  title: '',
  loading: false,
  canGoBack: false,
  canGoForward: false,
  viewportWidth: 1024,
  viewportHeight: 720,
  viewportPreset: 'responsive',
  aiEnabled: true,
  consoleLogs: [],
};

const initialState: ViewState = {
  hostKind: readInitialHostKind(),
  clientSurface: readInitialClientSurface(),
  clientScope: 'operate',
  ready: false,
  runtime: { kind: 'idle' },
  connection: 'idle',
  sessions: [],
  tabs: { items: [], active: '' },
  splitLayout: 'single',
  splitSlotKeys: [],
  paneSnapshots: {},
  backends: readInitialBackends(),
  providers: { items: [], protocolGatewayEnabled: false },
  accounts: { items: [], channels: {} },
  extensions: { skills: { items: [] }, mcp: { servers: [] } },
  quotaFetchResults: {},
  session: { title: '', running: false, hasOlder: false, loadingOlder: false, sync: 'idle' },
  sessionKey: '',
  items: [],
  models: { options: [] },
  interactions: [],
  permissions: { options: [] },
  workspace: { dirtyFiles: 0 },
  context: { includeActiveByDefault: true, pinned: [] },
  locale: 'zh',
  commands: [],
  fileCandidates: { requestId: -1, items: [] },
  panelFiles: {
    dirs: {},
    search: { requestId: -1, query: '', items: [], loading: false },
    contentSearch: { requestId: -1, query: '', matches: [], loading: false },
    fsVersion: 0,
    changedDirs: [],
  },
  remoteStorages: { items: [] },
  remoteFiles: { requestId: -1, dirPath: '', breadcrumbs: [], items: [], loading: false },
  toasts: [],
  prefill: { text: '', n: 0, mode: 'replace' },
  pendingImages: { images: [], n: 0 },
  pendingTaskFiles: { paths: [], n: 0 },
  backendModelsCache: {},
  focusRequests: 0,
  appearance: {},
  preferences: {
    language: 'auto',
    includeActiveEditor: true,
    showTurnChanges: false,
    fetchQuota: true,
    sessionExpirationDays: DEFAULT_SESSION_EXPIRATION_DAYS,
    schedulePermission: 'danger-full-access',
    notifications: {
      enabled: true,
      onlyWhenUnfocused: true,
      onAttention: true,
      onTurnComplete: true,
      onUnexpectedExit: true,
      onScheduledComplete: true,
    },
    advanced: {
      dshPath: '',
      dshProfile: 'web',
      backendTrace: false,
    },
    chatCommands: [],
  },
  projects: { recent: [], configs: {} },
  workbench: emptyWorkbench,
  activeModule: 'sessions',
  moduleExplicit: false,
  pendingCreateTask: false,
  pendingCreateSchedule: false,
  overviewUi: {
    tab: 'open',
    deferredIds: [],
    doneItems: [],
  },
  rightPanelOpen: false,
  rightPanelTabs: [],
  rightPanelTabItems: [],
  rightPanelTab: 'files',
  rightPanelExplicit: false,
  settingsOpen: false,
  settingsTab: 'appearance',
  openFileTabs: [],
  fileReviews: [],
  terminal: { sessions: [] },
  terminalUnreadIds: {},
  terminalFocusedSide: 'primary',
  browser: emptyBrowser,
  browserAnnotationsByTab: {},
  images: {},
  markdownImages: {},
};

interface WorkspaceScopedBucket {
  readonly openFileTabs: readonly OpenFileTab[];
  readonly activeFileTabKey?: string;
  readonly diffContent?: DiffContentData;
  readonly fileReviews: readonly FileReviewNote[];
  readonly panelFiles: PanelFilesState;
  readonly markdownImages: Readonly<Record<string, MarkdownImageEntry>>;
}

function createEmptyPanelFiles(): PanelFilesState {
  return {
    dirs: {},
    search: { requestId: -1, query: '', items: [], loading: false },
    contentSearch: { requestId: -1, query: '', matches: [], loading: false },
    fsVersion: 0,
    changedDirs: [],
  };
}

function createEmptyWorkspaceBucket(): WorkspaceScopedBucket {
  return {
    openFileTabs: [],
    fileReviews: [],
    panelFiles: createEmptyPanelFiles(),
    markdownImages: {},
  };
}

function normalizeWorkspaceBucketKey(raw: string | undefined): string {
  const clean = raw?.trim().replace(/\\/gu, '/').replace(/\/+$/u, '');
  return clean || '__default__';
}

function resolveActiveWorkspaceKey(
  projects: ProjectsState | undefined,
  tabs: TabsState | undefined,
  session: SessionHeader | undefined,
): string {
  const activeTab = tabs?.items.find((t) => t.key === tabs.active);
  const candidate = activeTab?.worktreePath ?? activeTab?.projectPath ?? session?.worktreePath ?? projects?.currentPath;
  return normalizeWorkspaceBucketKey(candidate);
}

let activeWorkspaceBucketKey = '__default__';
const workspaceBuckets = new Map<string, WorkspaceScopedBucket>();

function computeWorkspaceBucketSwap(
  nextProjects: ProjectsState | undefined,
  nextTabs: TabsState | undefined,
  nextSession: SessionHeader | undefined,
): Partial<ViewState> | undefined {
  const nextKey = resolveActiveWorkspaceKey(nextProjects, nextTabs, nextSession);
  if (nextKey === activeWorkspaceBucketKey) return undefined;
  workspaceBuckets.set(activeWorkspaceBucketKey, {
    openFileTabs: state.openFileTabs,
    ...(state.activeFileTabKey !== undefined ? { activeFileTabKey: state.activeFileTabKey } : {}),
    ...(state.diffContent !== undefined ? { diffContent: state.diffContent } : {}),
    fileReviews: state.fileReviews,
    panelFiles: state.panelFiles,
    markdownImages: state.markdownImages,
  });
  activeWorkspaceBucketKey = nextKey;
  minValidPanelRequestId = Math.max(minValidPanelRequestId, nextPanelSearchId);
  latestPanelDirRequestIds.clear();
  const restored = workspaceBuckets.get(nextKey) ?? createEmptyWorkspaceBucket();
  return {
    openFileTabs: restored.openFileTabs,
    activeFileTabKey: restored.activeFileTabKey,
    diffContent: restored.diffContent,
    fileReviews: restored.fileReviews,
    panelFiles: restored.panelFiles,
    markdownImages: restored.markdownImages,
  };
}

function matchesActiveSessionScope(meta: {
  readonly sessionKey?: string;
  readonly backendId?: string;
}): boolean {
  if (meta.backendId && state.backends.active && meta.backendId !== state.backends.active) {
    return false;
  }
  if (
    meta.sessionKey !== undefined &&
    meta.sessionKey !== '' &&
    state.sessionKey !== '' &&
    meta.sessionKey !== state.sessionKey
  ) {
    return false;
  }
  return true;
}

let state: ViewState = initialState;
const listeners = new Set<() => void>();
const terminalOutputListeners = new Set<(event: { readonly id: string; readonly data: string; readonly reset?: boolean }) => void>();
const terminalBuffers = new Map<string, string>();
const MAX_LOCAL_TERM_BUF = 512 * 1024;
let pendingTerminalCreates = 0;
const pendingTerminalTabQueue: string[] = [];

function spawnTerminalForRightPanelTab(tabId: string, cwd?: string): void {
  const isReadOnly = state.clientSurface === 'mobile-web' && state.clientScope === 'read-only';
  if (isReadOnly) return;
  pendingTerminalCreates += 1;
  pendingTerminalTabQueue.push(tabId);
  postToHost({
    type: 'terminalCreate',
    payload: cwd ? { cwd } : {},
  });
}

export function ensureTerminalStartedForTab(tabId?: string): void {
  if (state.terminal.sessions.length > 0 || pendingTerminalCreates > 0) return;
  spawnTerminalForRightPanelTab(tabId ?? state.rightPanelActiveTabId ?? 'terminal');
}

export function subscribeTerminalOutput(
  listener: (event: { readonly id: string; readonly data: string; readonly reset?: boolean }) => void,
): () => void {
  terminalOutputListeners.add(listener);
  return () => terminalOutputListeners.delete(listener);
}

export function getTerminalBuffer(id: string): string {
  return terminalBuffers.get(id) ?? '';
}

const browserFrameListeners = new Set<(frame: BrowserFrameEvent) => void>();
let lastBrowserFrame: BrowserFrameEvent | undefined;
const browserInspectListeners = new Set<(event: BrowserInspectEvent) => void>();
const browserDomChildrenListeners = new Set<(event: BrowserDomChildrenEvent) => void>();
const browserNetworkBodyListeners = new Set<(event: BrowserNetworkBodyEvent) => void>();
const browserClipboardListeners = new Set<(text: string) => void>();
const browserConsoleObjectListeners = new Set<(event: BrowserConsoleObjectEvent) => void>();
const browserConsoleCompletionsListeners = new Set<(event: BrowserConsoleCompletionsEvent) => void>();
const browserElementScreenshotListeners = new Set<(event: BrowserElementScreenshotEvent) => void>();
const browserFindInPageListeners = new Set<(event: BrowserFindInPageEvent) => void>();

export function subscribeBrowserFrame(listener: (frame: BrowserFrameEvent) => void): () => void {
  browserFrameListeners.add(listener);
  return () => browserFrameListeners.delete(listener);
}

export function getLastBrowserFrame(): BrowserFrameEvent | undefined {
  return lastBrowserFrame;
}

export function subscribeBrowserInspect(listener: (event: BrowserInspectEvent) => void): () => void {
  browserInspectListeners.add(listener);
  return () => browserInspectListeners.delete(listener);
}

export function subscribeBrowserDomChildren(listener: (event: BrowserDomChildrenEvent) => void): () => void {
  browserDomChildrenListeners.add(listener);
  return () => browserDomChildrenListeners.delete(listener);
}

export function subscribeBrowserNetworkBody(listener: (event: BrowserNetworkBodyEvent) => void): () => void {
  browserNetworkBodyListeners.add(listener);
  return () => browserNetworkBodyListeners.delete(listener);
}

export function subscribeBrowserClipboard(listener: (text: string) => void): () => void {
  browserClipboardListeners.add(listener);
  return () => browserClipboardListeners.delete(listener);
}

export function subscribeBrowserConsoleObject(listener: (event: BrowserConsoleObjectEvent) => void): () => void {
  browserConsoleObjectListeners.add(listener);
  return () => browserConsoleObjectListeners.delete(listener);
}

export function subscribeBrowserConsoleCompletions(
  listener: (event: BrowserConsoleCompletionsEvent) => void,
): () => void {
  browserConsoleCompletionsListeners.add(listener);
  return () => browserConsoleCompletionsListeners.delete(listener);
}

export function subscribeBrowserElementScreenshot(
  listener: (event: BrowserElementScreenshotEvent) => void,
): () => void {
  browserElementScreenshotListeners.add(listener);
  return () => browserElementScreenshotListeners.delete(listener);
}

export function subscribeBrowserFindInPage(
  listener: (event: BrowserFindInPageEvent) => void,
): () => void {
  browserFindInPageListeners.add(listener);
  return () => browserFindInPageListeners.delete(listener);
}
let toastId = 0;
let nextPanelSearchId = 1_000_000;
let minValidPanelRequestId = 0;
const latestPanelDirRequestIds = new Map<string, number>();

function normalizePanelDirKey(dirPath: string): string {
  return dirPath.replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '');
}

function set(next: Partial<ViewState>): void {
  // 读屏按 <html lang> 选发音：界面语言变了要跟着改
  if (next.locale && next.locale !== state.locale && typeof document !== 'undefined') document.documentElement.lang = next.locale === 'zh' ? 'zh-CN' : 'en';
  state = { ...state, ...next };
  for (const listener of listeners) listener();
}

export function getState(): ViewState {
  return state;
}

export function useView<T>(selector: (state: ViewState) => T): T {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => selector(state),
  );
}

/** 字体设置先在本地生效，Host 写完设置后会再推送一次。 */
export function setAppearanceLocal(appearance: ViewState['appearance']): void {
  set({ appearance });
}

/** 通用偏好先在本地生效，Host 写完设置后会再推送一次。 */
export function setPreferencesLocal(preferences: PreferencesState): void {
  set({ preferences });
}

export function setProjectsLocal(projects: ProjectsState): void {
  set({ projects });
}

/** 本地协议转换网关开关先在本地生效，Host 写完设置并启停网关后会推送完整 ProvidersState。 */
export function setProtocolGatewayLocal(enabled: boolean): void {
  set({
    providers: {
      ...state.providers,
      protocolGatewayEnabled: enabled,
      ...(enabled ? {} : { protocolGatewayOrigin: undefined }),
    },
  });
}

export function setExtensionsLocal(extensions: ExtensionsState): void {
  set({ extensions });
}

export function setActiveModule(activeModule: WorkbenchModule, inspectScheduleRuleId?: string): void {
  if (activeModule === 'changes') {
    setRightPanelOpen(true, 'git');
    return;
  }
  set({
    activeModule,
    moduleExplicit: true,
    pendingCreateTask: false,
    pendingCreateSchedule: false,
    settingsOpen: false,
    markdownPreview: undefined,
    diffContent: undefined,
    inspectScheduleRuleId,
  });
  try {
    saveState({ activeModule });
  } catch {
    // 测试环境中 acquireVsCodeApi 未必已就绪，忽略本地持久化异常
  }
}

export function requestCreateSchedule(): void {
  set({
    activeModule: 'schedules',
    moduleExplicit: true,
    pendingCreateSchedule: true,
    pendingCreateTask: false,
    settingsOpen: false,
    markdownPreview: undefined,
    diffContent: undefined,
    inspectScheduleRuleId: undefined,
  });
  try {
    saveState({ activeModule: 'schedules' });
  } catch {
    // ignore in test env
  }
}

export function consumePendingCreateSchedule(): void {
  if (state.pendingCreateSchedule) {
    set({ pendingCreateSchedule: false });
  }
}

export function clearInspectScheduleRuleId(): void {
  if (state.inspectScheduleRuleId !== undefined) {
    set({ inspectScheduleRuleId: undefined });
  }
}

export function setOverviewTab(tab: 'open' | 'done'): void {
  set({ overviewUi: { ...state.overviewUi, tab } });
}

export function setOverviewSelectedId(tab: 'open' | 'done', id: string | undefined): void {
  set({
    overviewUi: {
      ...state.overviewUi,
      ...(tab === 'open' ? { selectedOpenId: id } : { selectedDoneId: id }),
    },
  });
}

export function deferOverviewItem(id: string): void {
  const rest = state.overviewUi.deferredIds.filter((item) => item !== id);
  set({
    overviewUi: {
      ...state.overviewUi,
      deferredIds: [...rest, id],
    },
  });
}

export function recordOverviewDone(entry: OverviewDoneEntry): void {
  const next = [entry, ...state.overviewUi.doneItems.filter((item) => item.id !== entry.id)].slice(0, 50);
  set({
    overviewUi: {
      ...state.overviewUi,
      doneItems: next,
      deferredIds: state.overviewUi.deferredIds.filter((id) => id !== entry.id),
    },
  });
}

export function removeOverviewDone(id: string): void {
  set({
    overviewUi: {
      ...state.overviewUi,
      doneItems: state.overviewUi.doneItems.filter((item) => item.id !== id),
    },
  });
}

export function requestCreateTask(): void {
  set({
    activeModule: 'tasks',
    moduleExplicit: true,
    pendingCreateTask: true,
    settingsOpen: false,
    markdownPreview: undefined,
    diffContent: undefined,
  });
  try {
    saveState({ activeModule: 'tasks' });
  } catch {
    // ignore in test env
  }
}

export function consumePendingCreateTask(): void {
  if (state.pendingCreateTask) {
    set({ pendingCreateTask: false });
  }
}

const VALID_RIGHT_PANEL_TABS: ReadonlySet<RightPanelTab> = new Set(['files', 'git', 'terminal', 'browser']);

function allocateRightPanelTabId(existing: readonly RightPanelTabItem[], kind: RightPanelTab): string {
  const used = new Set(existing.map((item) => item.id));
  if (!used.has(kind)) return kind;
  let seq = 2;
  while (used.has(`${kind}-${seq}`)) seq += 1;
  return `${kind}-${seq}`;
}

function buildRightPanelTabItems(kinds: readonly RightPanelTab[]): readonly RightPanelTabItem[] {
  const items: RightPanelTabItem[] = [];
  for (const kind of kinds) {
    items.push({ id: allocateRightPanelTabId(items, kind), kind });
  }
  return items;
}

function normalizeRightPanelTabs(raw: readonly string[] | undefined): readonly RightPanelTab[] {
  if (!Array.isArray(raw)) return [];
  const out: RightPanelTab[] = [];
  for (const item of raw) {
    if (VALID_RIGHT_PANEL_TABS.has(item as RightPanelTab)) {
      out.push(item as RightPanelTab);
    }
  }
  return out;
}

export function setRightPanelOpen(open: boolean, tab?: RightPanelTab): void {
  let nextItems = state.rightPanelTabItems;
  let nextActiveId = state.rightPanelActiveTabId;
  let nextTab = state.rightPanelTab;
  if (tab !== undefined) {
    const existing = nextItems.find((item) => item.kind === tab);
    if (existing) {
      nextActiveId = existing.id;
    } else {
      const created: RightPanelTabItem = { id: allocateRightPanelTabId(nextItems, tab), kind: tab };
      nextItems = [...nextItems, created];
      nextActiveId = created.id;
    }
    nextTab = tab;
  }
  const nextTabs = nextItems.map((item) => item.kind);
  set({
    rightPanelOpen: open,
    rightPanelTabs: nextTabs,
    rightPanelTabItems: nextItems,
    rightPanelTab: nextTab,
    ...(nextActiveId !== undefined ? { rightPanelActiveTabId: nextActiveId } : {}),
    rightPanelExplicit: true,
    ...(open ? { settingsOpen: false } : {}),
  });
  try {
    saveState({
      rightPanelOpen: open,
      rightPanelTabs: nextTabs,
      rightPanelTab: nextTab,
      ...(nextActiveId !== undefined ? { rightPanelActiveTabId: nextActiveId } : {}),
    });
  } catch {
    // ignore in test env
  }
}

export function toggleRightPanel(): void {
  setRightPanelOpen(!state.rightPanelOpen);
}

/** 新增一个右侧面板标签实例（支持同类多开，新开终端标签时立即启动终端无需二次点击）。 */
export function addRightPanelTab(
  kind: RightPanelTab,
  options?: { readonly skipAutoCreate?: boolean; readonly cwd?: string },
): RightPanelTabItem {
  const created: RightPanelTabItem = {
    id: allocateRightPanelTabId(state.rightPanelTabItems, kind),
    kind,
  };
  const nextItems = [...state.rightPanelTabItems, created];
  const nextTabs = nextItems.map((item) => item.kind);
  set({
    rightPanelTabs: nextTabs,
    rightPanelTabItems: nextItems,
    rightPanelTab: kind,
    rightPanelActiveTabId: created.id,
    rightPanelOpen: true,
    rightPanelExplicit: true,
    settingsOpen: false,
  });
  try {
    saveState({
      rightPanelOpen: true,
      rightPanelTabs: nextTabs,
      rightPanelTab: kind,
      rightPanelActiveTabId: created.id,
    });
  } catch {
    // ignore in test env
  }
  if (kind === 'terminal' && !options?.skipAutoCreate) {
    spawnTerminalForRightPanelTab(created.id, options?.cwd);
  }
  return created;
}

/** 激活指定 ID 的右侧面板标签页。 */
export function selectRightPanelTabId(id: string): void {
  const found = state.rightPanelTabItems.find((item) => item.id === id);
  if (!found) return;
  set({
    rightPanelActiveTabId: found.id,
    rightPanelTab: found.kind,
    rightPanelOpen: true,
    rightPanelExplicit: true,
    settingsOpen: false,
  });
  if (
    found.kind === 'terminal' &&
    found.terminalSessionId &&
    state.terminal.sessions.some((s) => s.id === found.terminalSessionId) &&
    state.terminal.activeId !== found.terminalSessionId
  ) {
    postToHost({ type: 'terminalSelect', payload: { id: found.terminalSessionId } });
  }
  try {
    saveState({
      rightPanelOpen: true,
      rightPanelTab: found.kind,
      rightPanelActiveTabId: found.id,
    });
  } catch {
    // ignore in test env
  }
}

export function setRightPanelTab(tab: RightPanelTab, options?: { readonly skipAutoCreate?: boolean }): void {
  const existing =
    state.rightPanelTabItems.find((item) => item.id === state.rightPanelActiveTabId && item.kind === tab) ??
    state.rightPanelTabItems.find((item) => item.kind === tab);
  if (existing) {
    selectRightPanelTabId(existing.id);
    if (tab === 'terminal' && !options?.skipAutoCreate && state.terminal.sessions.length === 0) {
      ensureTerminalStartedForTab(existing.id);
    }
    return;
  }
  addRightPanelTab(tab, options);
}

export function closeRightPanelTab(idOrKind: string): void {
  let idx = state.rightPanelTabItems.findIndex((item) => item.id === idOrKind);
  if (idx < 0) {
    idx = state.rightPanelTabItems.findIndex((item) => item.kind === idOrKind);
  }
  if (idx < 0) return;
  const target = state.rightPanelTabItems[idx]!;
  const nextItems = state.rightPanelTabItems.filter((item) => item.id !== target.id);
  const nextTabs = nextItems.map((item) => item.kind);
  const closingActive = state.rightPanelActiveTabId === target.id;
  const fallback = closingActive ? nextItems[Math.min(idx, nextItems.length - 1)] : nextItems.find((item) => item.id === state.rightPanelActiveTabId) ?? nextItems[0];
  const nextActiveId = fallback?.id;
  const nextActiveKind = fallback?.kind ?? state.rightPanelTab;
  set({
    rightPanelTabs: nextTabs,
    rightPanelTabItems: nextItems,
    rightPanelTab: nextActiveKind,
    rightPanelActiveTabId: nextActiveId,
    rightPanelExplicit: true,
  });
  try {
    saveState({
      rightPanelTabs: nextTabs,
      rightPanelTab: nextActiveKind,
      ...(nextActiveId !== undefined ? { rightPanelActiveTabId: nextActiveId } : {}),
    });
  } catch {
    // ignore in test env
  }
}

export function setRightPanelWidth(width: number | undefined): void {
  const normalized = width !== undefined && Number.isFinite(width) ? Math.round(width) : undefined;
  set({ rightPanelWidth: normalized });
  try {
    saveState({ rightPanelWidth: normalized });
  } catch {
    // ignore in test env
  }
}

export function resetPanelFiles(): void {
  minValidPanelRequestId = nextPanelSearchId;
  latestPanelDirRequestIds.clear();
  set({
    panelFiles: {
      dirs: {},
      search: { requestId: -1, query: '', items: [], loading: false },
      contentSearch: { requestId: -1, query: '', matches: [], loading: false },
      fsVersion: state.panelFiles.fsVersion,
      changedDirs: [],
    },
  });
}

export function requestPanelDir(dirPath = '', showHidden?: boolean): void {
  const key = normalizePanelDirKey(dirPath);
  const requestId = ++nextPanelSearchId;
  latestPanelDirRequestIds.set(key, requestId);
  const prev = state.panelFiles.dirs[key];
  set({
    panelFiles: {
      ...state.panelFiles,
      dirs: {
        ...state.panelFiles.dirs,
        [key]: {
          items: prev?.items ?? [],
          loading: true,
          loaded: prev?.loaded ?? false,
          ...(prev?.truncated ? { truncated: true } : {}),
        },
      },
    },
  });
  postToHost({
    type: 'listWorkspaceFiles',
    payload: {
      requestId,
      ...(key ? { dirPath: key } : {}),
      ...(showHidden !== undefined ? { showHidden } : {}),
    },
  });
}

export function requestPanelFilesSearch(query: string, showHidden?: boolean): void {
  const trimmed = query.trim();
  if (!trimmed) {
    set({
      panelFiles: {
        ...state.panelFiles,
        search: { requestId: -1, query: '', items: [], loading: false },
      },
    });
    return;
  }
  const requestId = ++nextPanelSearchId;
  const sameQuery = state.panelFiles.search.query === trimmed;
  set({
    panelFiles: {
      ...state.panelFiles,
      search: {
        requestId,
        query: trimmed,
        items: sameQuery ? state.panelFiles.search.items : [],
        loading: true,
      },
    },
  });
  postToHost({
    type: 'listWorkspaceFiles',
    payload: {
      requestId,
      query: trimmed,
      ...(showHidden !== undefined ? { showHidden } : {}),
    },
  });
}

export function requestPanelContentSearch(query: string): void {
  const trimmed = query.trim();
  if (!trimmed) {
    set({
      panelFiles: {
        ...state.panelFiles,
        contentSearch: { requestId: -1, query: '', matches: [], loading: false },
      },
    });
    return;
  }
  const requestId = ++nextPanelSearchId;
  const sameQuery = state.panelFiles.contentSearch.query === trimmed;
  set({
    panelFiles: {
      ...state.panelFiles,
      contentSearch: {
        requestId,
        query: trimmed,
        matches: sameQuery ? state.panelFiles.contentSearch.matches : [],
        loading: true,
      },
    },
  });
  postToHost({
    type: 'searchWorkspaceContent',
    payload: { requestId, query: trimmed },
  });
}

export function requestRemoteFiles(storageId: string, dirPath = '', query = ''): void {
  const requestId = ++nextPanelSearchId;
  const sameTarget = state.remoteFiles.storageId === storageId && state.remoteFiles.dirPath === dirPath;
  set({
    remoteFiles: {
      requestId,
      storageId,
      dirPath,
      breadcrumbs: sameTarget ? state.remoteFiles.breadcrumbs : [],
      items: sameTarget ? state.remoteFiles.items : [],
      loading: true,
      error: undefined,
    },
  });
  postToHost({
    type: 'listRemoteFiles',
    payload: {
      requestId,
      storageId,
      ...(dirPath ? { dirPath } : {}),
      ...(query ? { query } : {}),
    },
  });
}

function normalizeSettingsTab(tab: SettingsTab | 'interface' | 'extensions'): SettingsTab {
  if (tab === 'interface') return 'appearance';
  if (tab === 'extensions') return 'skills';
  return tab;
}

export function openSettingsPage(tab?: SettingsTab | 'interface' | 'extensions'): void {
  set({ settingsOpen: true, markdownPreview: undefined, diffContent: undefined, ...(tab ? { settingsTab: normalizeSettingsTab(tab) } : {}) });
}

export function setSettingsTab(settingsTab: SettingsTab | 'interface' | 'extensions'): void {
  set({ settingsTab: normalizeSettingsTab(settingsTab) });
}

export function closeSettingsPage(): void {
  set({ settingsOpen: false });
}

export function toggleSettingsPage(): void {
  const nextOpen = !state.settingsOpen;
  set({ settingsOpen: nextOpen, ...(nextOpen ? { markdownPreview: undefined, diffContent: undefined } : {}) });
}

export function requestMarkdownPreview(path: string): void {
  const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  const title = slash >= 0 ? path.slice(slash + 1) : path;
  set({ markdownPreview: { path, title, loading: true } });
  postToHost({ type: 'previewMarkdown', payload: { path } });
}

export function closeMarkdownPreview(): void {
  set({ markdownPreview: undefined });
}

export function requestSkillMarketDetail(item: SkillMarketItem): void {
  const skillSlug = item.skillId?.trim() || item.name;
  const url = item.url?.trim() || `https://skills.sh/${item.repo}/${encodeURIComponent(skillSlug)}`;
  const repoUrl = /^https?:\/\//iu.test(item.repo) ? item.repo : `https://github.com/${item.repo}`;
  set({
    skillMarketDetail: {
      id: item.id,
      name: item.name,
      repo: item.repo,
      ref: item.ref,
      subpath: item.subpath,
      skillId: skillSlug,
      url,
      repoUrl,
      description: item.description,
      ...(item.installs !== undefined ? { installs: item.installs } : {}),
      ...(item.isOfficial ? { isOfficial: true } : {}),
      installCommand: `npx skills add ${item.repo} --skill ${skillSlug}`,
      loading: true,
    },
  });
  postToHost({
    type: 'fetchSkillMarketDetail',
    payload: {
      id: item.id,
      name: item.name,
      repo: item.repo,
      ref: item.ref,
      subpath: item.subpath,
      skillId: skillSlug,
      url,
      ...(item.installs !== undefined ? { installs: item.installs } : {}),
      ...(item.isOfficial ? { isOfficial: true } : {}),
      description: item.description,
    },
  });
}

export function closeSkillMarketDetail(): void {
  set({ skillMarketDetail: undefined });
}

export function requestMcpMarketDetail(item: McpMarketItem): void {
  const marketUrl =
    item.marketUrl?.trim() ||
    (item.slug ? `https://mcpmarket.com/zh/server/${encodeURIComponent(item.slug)}` : 'https://mcpmarket.com/zh');
  const installCommand = item.command
    ? [item.command, ...(item.args ?? [])].join(' ')
    : item.npmPackage
      ? `npx -y ${item.npmPackage}`
      : item.url;
  set({
    mcpMarketDetail: {
      id: item.id,
      name: item.name,
      ...(item.slug ? { slug: item.slug } : {}),
      marketUrl,
      ...(item.repositoryUrl ? { repositoryUrl: item.repositoryUrl } : {}),
      ...(item.npmPackage ? { npmPackage: item.npmPackage } : {}),
      ...(item.author ? { author: item.author } : {}),
      ...(item.stars !== undefined ? { stars: item.stars } : {}),
      ...(item.version ? { version: item.version } : {}),
      transport: item.transport,
      ...(item.command ? { command: item.command } : {}),
      ...(item.args ? { args: [...item.args] } : {}),
      ...(item.envKeys ? { envKeys: [...item.envKeys] } : {}),
      ...(item.url ? { url: item.url } : {}),
      ...(item.needsConfig ? { needsConfig: true } : {}),
      description: item.description,
      ...(installCommand ? { installCommand } : {}),
      loading: true,
    },
  });
  postToHost({
    type: 'fetchMcpMarketDetail',
    payload: {
      id: item.id,
      name: item.name,
      ...(item.slug ? { slug: item.slug } : {}),
      marketUrl,
      ...(item.repositoryUrl ? { repositoryUrl: item.repositoryUrl } : {}),
      ...(item.npmPackage ? { npmPackage: item.npmPackage } : {}),
      ...(item.author ? { author: item.author } : {}),
      ...(item.stars !== undefined ? { stars: item.stars } : {}),
      ...(item.version ? { version: item.version } : {}),
      transport: item.transport,
      ...(item.command ? { command: item.command } : {}),
      ...(item.args ? { args: [...item.args] } : {}),
      ...(item.envKeys ? { envKeys: [...item.envKeys] } : {}),
      ...(item.url ? { url: item.url } : {}),
      ...(item.needsConfig ? { needsConfig: true } : {}),
      description: item.description,
    },
  });
}

export function closeMcpMarketDetail(): void {
  set({ mcpMarketDetail: undefined });
}

export function fileTabKeyFor(data: DiffContentData): string {
  const norm = data.path.replace(/\\/gu, '/');
  if (data.kind === 'file' || data.kind === 'cannotPreview') return `file:${norm}`;
  return `diff:${norm}:${data.staged ? 'staged' : 'unstaged'}`;
}

export function closeDiffContent(): void {
  set({ diffContent: undefined, openFileTabs: [], activeFileTabKey: undefined });
}

/** 仅关闭文件模块内打开的全部文件标签（不影响独立 Git Diff 弹窗）。 */
export function closeAllFileTabs(): void {
  const clearDiff = state.diffContent?.kind === 'file' || state.diffContent?.kind === 'cannotPreview';
  set({
    openFileTabs: [],
    activeFileTabKey: undefined,
    ...(clearDiff ? { diffContent: undefined } : {}),
  });
}

export function selectFileTab(key: string): void {
  const found = state.openFileTabs.find((tab) => tab.key === key);
  if (!found) return;
  set({ activeFileTabKey: key, diffContent: found.data });
}

export function pinFileTab(key: string): void {
  const next = state.openFileTabs.map((tab) => (tab.key === key ? { ...tab, pinned: true } : tab));
  set({ openFileTabs: next });
}

export function closeFileTab(key: string): void {
  const idx = state.openFileTabs.findIndex((tab) => tab.key === key);
  if (idx < 0) return;
  const next = state.openFileTabs.filter((tab) => tab.key !== key);
  if (next.length === 0) {
    set({ openFileTabs: [], activeFileTabKey: undefined, diffContent: undefined });
    return;
  }
  if (state.activeFileTabKey === key) {
    const fallback = next[Math.min(idx, next.length - 1)]!;
    set({ openFileTabs: next, activeFileTabKey: fallback.key, diffContent: fallback.data });
  } else {
    set({ openFileTabs: next });
  }
}

export function closeOtherFileTabs(key: string): void {
  const target = state.openFileTabs.find((tab) => tab.key === key);
  if (!target) return;
  set({ openFileTabs: [target], activeFileTabKey: target.key, diffContent: target.data });
}

export function updateFileTabDraft(key: string, draft: string): void {
  const idx = state.openFileTabs.findIndex((tab) => tab.key === key);
  if (idx < 0) return;
  const tab = state.openFileTabs[idx]!;
  const isDirty = draft !== (tab.saved ?? tab.data.after ?? '');
  const updated: OpenFileTab = {
    ...tab,
    draft,
    pinned: tab.pinned || isDirty,
  };
  const next = [...state.openFileTabs];
  next[idx] = updated;
  set({ openFileTabs: next });
}

let nextFileReviewId = 0;

export function addFileReviewNote(input: {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly snippet: string;
  readonly comment: string;
}): FileReviewNote {
  const note: FileReviewNote = {
    id: `review-${++nextFileReviewId}`,
    path: input.path.replace(/\\/gu, '/'),
    startLine: Math.max(1, Math.min(input.startLine, input.endLine)),
    endLine: Math.max(1, Math.max(input.startLine, input.endLine)),
    snippet: input.snippet,
    comment: input.comment.trim(),
    createdAt: Date.now(),
  };
  set({ fileReviews: [...state.fileReviews, note] });
  return note;
}

export function updateFileReviewNote(id: string, comment: string): void {
  const trimmed = comment.trim();
  if (!trimmed) {
    removeFileReviewNote(id);
    return;
  }
  set({
    fileReviews: state.fileReviews.map((note) => (note.id === id ? { ...note, comment: trimmed } : note)),
  });
}

export function removeFileReviewNote(id: string): void {
  set({ fileReviews: state.fileReviews.filter((note) => note.id !== id) });
}

export function clearFileReviewNotes(): void {
  set({ fileReviews: [] });
}

export function setTerminalSplit(id?: string): void {
  if (!id || id === state.terminal.activeId) {
    set({ terminalSplitId: undefined, terminalFocusedSide: 'primary' });
    return;
  }
  const nextUnread = { ...state.terminalUnreadIds };
  delete nextUnread[id];
  set({ terminalSplitId: id, terminalUnreadIds: nextUnread });
}

export function setTerminalFocusedSide(side: 'primary' | 'secondary'): void {
  set({ terminalFocusedSide: side });
}

export function clearTerminalUnread(id: string): void {
  if (!state.terminalUnreadIds[id]) return;
  const next = { ...state.terminalUnreadIds };
  delete next[id];
  set({ terminalUnreadIds: next });
}

/** 图片在缓存里的键。 */
export function imageKey(image: { readonly attachmentId?: string; readonly localId?: string }): string | undefined {
  return image.attachmentId ?? (image.localId ? `local:${image.localId}` : undefined);
}

/** 记下本地图片（粘贴或拖进来的），发送中的回显用它显示。 */
export function registerLocalImage(localId: string, dataUrl: string): void {
  set({ images: { ...state.images, [`local:${localId}`]: dataUrl } });
}

/** 向 Host 读取 dsh 保存的图片；已经在读或读过时不重复请求。 */
export function requestImage(attachmentId: string): void {
  if (state.images[attachmentId] !== undefined) return;
  set({ images: { ...state.images, [attachmentId]: 'loading' } });
  postToHost({ type: 'loadImage', payload: { attachmentId } });
}

const MAX_MARKDOWN_IMAGE_CACHE = 48;

function trimMarkdownImageCache(
  cache: Readonly<Record<string, MarkdownImageEntry>>,
): Readonly<Record<string, MarkdownImageEntry>> {
  const keys = Object.keys(cache);
  if (keys.length <= MAX_MARKDOWN_IMAGE_CACHE) return cache;
  const next: Record<string, MarkdownImageEntry> = {};
  for (const key of keys.slice(keys.length - MAX_MARKDOWN_IMAGE_CACHE)) {
    next[key] = cache[key]!;
  }
  return next;
}

/** 向 Host 读取会话 Markdown 引用的图片；已在加载或已缓存时不重复请求，`force` 用于失败后手动重试。 */
export function requestMarkdownImage(src: string, force = false): void {
  const key = src.trim();
  if (!key) return;
  if (!force && state.markdownImages[key] !== undefined) return;
  set({
    markdownImages: trimMarkdownImageCache({
      ...state.markdownImages,
      [key]: { status: 'loading' },
    }),
  });
  postToHost({ type: 'loadMarkdownImage', payload: { src: key } });
}

/** Webview 自己发出的提示（例如粘贴的图片不能用）。 */
export function showToast(level: 'info' | 'error', text: string): void {
  applyHostMessage({ type: 'toast', payload: { level, text } });
}

let diffToken = 0;
/** 超过这个时间 Host 还没回复，就不再显示加载中（Host 那边仍会打开）。 */
const DIFF_SPINNER_LIMIT_MS = 20_000;

/** 打开 Diff：对应的行显示加载中，直到 Host 打开（或放弃）。 */
export function openDiff(ref: DiffRef, post: (token: number) => void): void {
  const token = ++diffToken;
  set({ openingDiff: { token, key: diffKey(ref) } });
  post(token);
  setTimeout(() => {
    if (state.openingDiff?.token === token) set({ openingDiff: undefined });
  }, DIFF_SPINNER_LIMIT_MS);
}

export function diffKey(ref: DiffRef): string {
  return JSON.stringify(ref);
}

function reconcileSplitState(
  tabs: TabsState,
  layout: SplitLayoutKind,
  prevSlots: readonly string[],
  prevSnapshots: Readonly<Record<string, PaneSessionSnapshot>>,
): {
  readonly splitSlotKeys: readonly string[];
  readonly paneSnapshots: Readonly<Record<string, PaneSessionSnapshot>>;
} {
  const validKeys = new Set(tabs.items.map((t) => t.key));
  const nextSnapshots: Record<string, PaneSessionSnapshot> = {};
  for (const [k, snap] of Object.entries(prevSnapshots)) {
    if (validKeys.has(k)) nextSnapshots[k] = snap;
  }
  if (layout === 'single') {
    return { splitSlotKeys: prevSlots, paneSnapshots: nextSnapshots };
  }
  const neededSecondary = layout === 'cols-2' || layout === 'rows-2' ? 1 : layout === 'grid-3' ? 2 : 3;
  const activeKey = tabs.active;
  const nextSlots: string[] = [];
  for (const k of prevSlots) {
    if (k !== activeKey && validKeys.has(k) && !nextSlots.includes(k)) {
      nextSlots.push(k);
    }
    if (nextSlots.length >= neededSecondary) break;
  }
  for (const tab of tabs.items) {
    if (nextSlots.length >= neededSecondary) break;
    if (tab.key !== activeKey && !nextSlots.includes(tab.key)) {
      nextSlots.push(tab.key);
    }
  }
  return { splitSlotKeys: nextSlots, paneSnapshots: nextSnapshots };
}

export function setSplitLayout(layout: SplitLayoutKind): void {
  const neededSecondary =
    layout === 'single' ? 0 : layout === 'cols-2' || layout === 'rows-2' ? 1 : layout === 'grid-3' ? 2 : 3;
  const activeKey = state.tabs.active;
  const others = state.tabs.items.map((t) => t.key).filter((k) => k !== activeKey);
  const nextSlots: string[] = [];
  for (const prevKey of state.splitSlotKeys) {
    if (prevKey !== activeKey && others.includes(prevKey) && !nextSlots.includes(prevKey)) {
      nextSlots.push(prevKey);
    }
    if (nextSlots.length >= neededSecondary) break;
  }
  for (const candidate of others) {
    if (nextSlots.length >= neededSecondary) break;
    if (!nextSlots.includes(candidate)) nextSlots.push(candidate);
  }
  set({ splitLayout: layout, splitSlotKeys: nextSlots });
  postToHost({ type: 'setSplitTabs', payload: { tabKeys: layout === 'single' ? [] : nextSlots } });
}

export function setSplitSlotTab(slotIndex: number, tabKey: string): void {
  const next = [...state.splitSlotKeys];
  while (next.length <= slotIndex) next.push('');
  next[slotIndex] = tabKey;
  const cleaned = next.filter((k) => k.length > 0);
  set({ splitSlotKeys: cleaned });
  postToHost({ type: 'setSplitTabs', payload: { tabKeys: state.splitLayout === 'single' ? [] : cleaned } });
}

export function closeSplitPane(slotIndex: number): void {
  const next = state.splitSlotKeys.filter((_, i) => i !== slotIndex);
  const nextLayout: SplitLayoutKind =
    next.length === 0 ? 'single' : next.length === 1 ? 'cols-2' : next.length === 2 ? 'grid-3' : 'grid-4';
  set({ splitLayout: nextLayout, splitSlotKeys: next });
  postToHost({ type: 'setSplitTabs', payload: { tabKeys: nextLayout === 'single' ? [] : next } });
}

function activeDraftTabKey(): string {
  return state.tabs.active || '__default__';
}

function persistBrowserAnnotations(byTab: Readonly<Record<string, readonly BrowserElementAnnotation[]>>): void {
  try {
    saveState({ browserAnnotationsByTab: byTab });
  } catch {
    // 忽略测试或受限环境下的本地状态持久化失败
  }
}

export function hydrateBrowserAnnotations(): void {
  if (Object.keys(state.browserAnnotationsByTab).length > 0) return;
  try {
    const saved = loadState().browserAnnotationsByTab;
    if (saved && typeof saved === 'object' && Object.keys(saved).length > 0) {
      set({ browserAnnotationsByTab: saved });
    }
  } catch {
    // ignore
  }
}

export function addBrowserAnnotation(
  annotation: BrowserElementAnnotation,
  options?: {
    readonly tabKey?: string;
    readonly focusComposer?: boolean;
    readonly switchToSessions?: boolean;
    readonly image?: PromptImage;
  },
): { readonly added: boolean; readonly updated: boolean; readonly limitReached: boolean } {
  const key = options?.tabKey || activeDraftTabKey();
  const current = state.browserAnnotationsByTab[key] ?? [];
  const targetKey = browserAnnotationKey(annotation);
  const existingIndex = current.findIndex((item) => browserAnnotationKey(item) === targetKey);
  let nextList: readonly BrowserElementAnnotation[];
  let result: { readonly added: boolean; readonly updated: boolean; readonly limitReached: boolean };
  if (existingIndex >= 0) {
    const copy = [...current];
    copy[existingIndex] = { ...annotation, id: current[existingIndex]!.id };
    nextList = copy;
    result = { added: false, updated: true, limitReached: false };
  } else if (current.length >= MAX_BROWSER_ANNOTATIONS) {
    return { added: false, updated: false, limitReached: true };
  } else {
    nextList = [...current, annotation];
    result = { added: true, updated: false, limitReached: false };
  }
  const byTab = { ...state.browserAnnotationsByTab, [key]: nextList };
  persistBrowserAnnotations(byTab);
  const nextImages = options?.image
    ? {
        ...state.images,
        [`local:${options.image.localId}`]: `data:${options.image.mediaType};base64,${options.image.data}`,
      }
    : state.images;
  set({
    browserAnnotationsByTab: byTab,
    ...(options?.switchToSessions
      ? { activeModule: 'sessions', moduleExplicit: true, settingsOpen: false }
      : {}),
    ...(options?.image
      ? {
          images: nextImages,
          pendingImages: { images: [options.image], n: state.pendingImages.n + 1 },
        }
      : {}),
    ...(options?.focusComposer ? { focusRequests: state.focusRequests + 1 } : {}),
  });
  return result;
}

export function removeBrowserAnnotation(annotationId: string, tabKey?: string): void {
  const key = tabKey || activeDraftTabKey();
  const current = state.browserAnnotationsByTab[key] ?? [];
  const next = current.filter((item) => item.id !== annotationId);
  if (next.length === current.length) return;
  const byTab = { ...state.browserAnnotationsByTab };
  if (next.length > 0) byTab[key] = next;
  else delete byTab[key];
  persistBrowserAnnotations(byTab);
  set({ browserAnnotationsByTab: byTab });
}

export function clearBrowserAnnotations(tabKey?: string): void {
  const key = tabKey || activeDraftTabKey();
  if (!(key in state.browserAnnotationsByTab)) return;
  const byTab = { ...state.browserAnnotationsByTab };
  delete byTab[key];
  persistBrowserAnnotations(byTab);
  set({ browserAnnotationsByTab: byTab });
}

/** 清理与指定页面 URL 关联的标注引用（用于页面刷新、跳转或关闭浏览器时同步取消选中）。 */
export function clearBrowserAnnotationsForUrl(url?: string): void {
  const entries = Object.entries(state.browserAnnotationsByTab);
  if (entries.length === 0) return;
  const canonical = url && url !== 'about:blank' ? canonicalBrowserUrl(url) : undefined;
  let changed = false;
  const nextByTab: Record<string, readonly BrowserElementAnnotation[]> = {};
  for (const [tabKey, list] of entries) {
    const filtered = canonical
      ? list.filter((item) => canonicalBrowserUrl(item.url) !== canonical)
      : [];
    if (filtered.length !== list.length) changed = true;
    if (filtered.length > 0) {
      nextByTab[tabKey] = filtered;
    }
  }
  if (!changed) return;
  persistBrowserAnnotations(nextByTab);
  set({ browserAnnotationsByTab: nextByTab });
}

export function restoreBrowserAnnotations(
  annotations: readonly BrowserElementAnnotation[],
  tabKey?: string,
): void {
  if (annotations.length === 0) return;
  const key = tabKey || activeDraftTabKey();
  const current = state.browserAnnotationsByTab[key] ?? [];
  const merged = dedupeBrowserAnnotations([...annotations, ...current]);
  const byTab = { ...state.browserAnnotationsByTab, [key]: merged };
  persistBrowserAnnotations(byTab);
  set({ browserAnnotationsByTab: byTab });
}

export function setActiveBrowserSelection(annotation: BrowserElementAnnotation | undefined): void {
  const nextKey = annotation ? browserAnnotationKey(annotation) : undefined;
  set({
    activeBrowserSelection: annotation,
    activeBrowserSelectionExcludedKey:
      nextKey && state.activeBrowserSelectionExcludedKey === nextKey
        ? state.activeBrowserSelectionExcludedKey
        : undefined,
  });
}

export function toggleActiveBrowserSelectionExcluded(): void {
  const active = state.activeBrowserSelection;
  if (!active) return;
  const key = browserAnnotationKey(active);
  set({
    activeBrowserSelectionExcludedKey:
      state.activeBrowserSelectionExcludedKey === key ? undefined : key,
  });
}

export function clearActiveBrowserSelection(notifyHost = false): void {
  set({
    activeBrowserSelection: undefined,
    activeBrowserSelectionExcludedKey: undefined,
  });
  if (notifyHost) {
    postToHost({ type: 'browserClearSelection', payload: {} });
  }
}

export function requestPrefill(
  text: string,
  mode: 'replace' | 'restore' | 'append' = 'replace',
  annotations?: readonly BrowserElementAnnotation[],
): void {
  if (annotations && annotations.length > 0) {
    restoreBrowserAnnotations(annotations);
  }
  set({ prefill: { text, n: state.prefill.n + 1, mode } });
}

export function pushLocalToast(level: 'info' | 'error', text: string): void {
  const toast = { id: ++toastId, level, text };
  set({ toasts: [...state.toasts, toast].slice(-3) });
  if (level !== 'error') setTimeout(() => dismissToast(toast.id), 4_000);
}

/** 将浏览器元素或 Markdown 选区批注追加到对话输入框，可选附带裁剪截图并切回对话面板。 */
export function injectAnnotationToComposer(input: {
  readonly text: string;
  readonly image?: PromptImage;
  readonly annotation?: BrowserElementAnnotation;
  readonly closePreview?: boolean;
}): void {
  if (input.annotation) {
    addBrowserAnnotation(input.annotation, {
      focusComposer: true,
      switchToSessions: true,
      ...(input.image ? { image: input.image } : {}),
    });
    if (input.text.trim()) {
      set({
        ...(input.closePreview ? { markdownPreview: undefined } : {}),
        prefill: { text: input.text, n: state.prefill.n + 1, mode: 'append' },
      });
    } else if (input.closePreview) {
      set({ markdownPreview: undefined });
    }
    return;
  }
  const nextImages = input.image
    ? {
        ...state.images,
        [`local:${input.image.localId}`]: `data:${input.image.mediaType};base64,${input.image.data}`,
      }
    : state.images;
  set({
    activeModule: 'sessions',
    moduleExplicit: true,
    settingsOpen: false,
    ...(input.closePreview ? { markdownPreview: undefined } : {}),
    prefill: { text: input.text, n: state.prefill.n + 1, mode: 'append' },
    ...(input.image
      ? {
          images: nextImages,
          pendingImages: { images: [input.image], n: state.pendingImages.n + 1 },
        }
      : {}),
    focusRequests: state.focusRequests + 1,
  });
}

export function dismissToast(id: number): void {
  set({ toasts: state.toasts.filter((toast) => toast.id !== id) });
}

/** 应用一条 Host 消息。 */
export function applyHostMessage(message: HostToWebview): void {
  switch (message.type) {
    case 'snapshot': {
      const p = message.payload;
      let resolvedModule = state.activeModule;
      let resolvedRightPanelOpen = state.rightPanelOpen;
      let resolvedRightPanelTabs = state.rightPanelTabs;
      let resolvedRightPanelTabItems = state.rightPanelTabItems;
      let resolvedRightPanelTab = state.rightPanelTab;
      let resolvedRightPanelActiveTabId = state.rightPanelActiveTabId;
      let resolvedRightPanelWidth = state.rightPanelWidth;
      if (!state.moduleExplicit) {
        let savedMod: WorkbenchModule | undefined;
        try {
          savedMod = loadState().activeModule;
        } catch {
          savedMod = undefined;
        }
        if (savedMod === 'changes') {
          resolvedModule = p.workbench !== undefined ? 'overview' : 'sessions';
          if (!state.rightPanelExplicit) {
            resolvedRightPanelOpen = true;
            resolvedRightPanelTabs = ['git'];
            resolvedRightPanelTabItems = [{ id: 'git', kind: 'git' }];
            resolvedRightPanelTab = 'git';
            resolvedRightPanelActiveTabId = 'git';
          }
        } else {
          resolvedModule = savedMod ?? (p.workbench !== undefined ? 'overview' : 'sessions');
        }
      }
      if (!state.rightPanelExplicit) {
        try {
          const persisted = loadState();
          if (persisted.rightPanelOpen !== undefined) resolvedRightPanelOpen = persisted.rightPanelOpen;
          if (persisted.rightPanelTab !== undefined) resolvedRightPanelTab = persisted.rightPanelTab;
          if (Array.isArray(persisted.rightPanelTabs)) {
            resolvedRightPanelTabs = normalizeRightPanelTabs(persisted.rightPanelTabs);
          } else if (
            persisted.rightPanelOpen === true &&
            persisted.rightPanelTab &&
            VALID_RIGHT_PANEL_TABS.has(persisted.rightPanelTab)
          ) {
            resolvedRightPanelTabs = [persisted.rightPanelTab];
          }
          resolvedRightPanelTabItems = buildRightPanelTabItems(resolvedRightPanelTabs);
          const matchedPersistedId = persisted.rightPanelActiveTabId
            ? resolvedRightPanelTabItems.find((item) => item.id === persisted.rightPanelActiveTabId)
            : undefined;
          const matchedByKind = resolvedRightPanelTabItems.find((item) => item.kind === resolvedRightPanelTab);
          const chosen = matchedPersistedId ?? matchedByKind ?? resolvedRightPanelTabItems[0];
          resolvedRightPanelActiveTabId = chosen?.id;
          if (chosen) {
            resolvedRightPanelTab = chosen.kind;
          }
          if (typeof persisted.rightPanelWidth === 'number' && Number.isFinite(persisted.rightPanelWidth)) {
            resolvedRightPanelWidth = persisted.rightPanelWidth;
          }
        } catch {
          // ignore
        }
      }
      const resolvedBackends = p.backends ?? state.backends;
      persistActiveBackend(p.backends);
      const nextTabs = p.tabs ?? { items: [], active: '' };
      const reconciledSplit = reconcileSplitState(nextTabs, state.splitLayout, state.splitSlotKeys, state.paneSnapshots);
      const workspaceSwap = computeWorkspaceBucketSwap(p.projects ?? state.projects, nextTabs, p.session);
      set({
        ...(p.hostKind ? { hostKind: p.hostKind } : {}),
        ...(p.clientSurface ? { clientSurface: p.clientSurface } : {}),
        ...(p.clientScope ? { clientScope: p.clientScope } : {}),
        ready: true,
        runtime: p.runtime,
        connection: p.connection,
        sessions: p.sessions,
        tabs: nextTabs,
        splitSlotKeys: reconciledSplit.splitSlotKeys,
        paneSnapshots: reconciledSplit.paneSnapshots,
        backends: resolvedBackends,
        session: p.session,
        sessionKey: p.session.id ?? '',
        items: p.items,
        models: p.models,
        interactions: p.interactions,
        permissions: p.permissions,
        workspace: p.workspace,
        context: p.context,
        locale: p.locale,
        commands: p.commands,
        appearance: p.appearance ?? {},
        activeModule: resolvedModule,
        rightPanelOpen: resolvedRightPanelOpen,
        rightPanelTabs: resolvedRightPanelTabs,
        rightPanelTabItems: resolvedRightPanelTabItems,
        rightPanelTab: resolvedRightPanelTab,
        ...(resolvedRightPanelActiveTabId !== undefined ? { rightPanelActiveTabId: resolvedRightPanelActiveTabId } : {}),
        ...(resolvedRightPanelWidth !== undefined ? { rightPanelWidth: resolvedRightPanelWidth } : {}),
        ...(p.preferences ? { preferences: p.preferences } : {}),
        ...(p.providers ? { providers: p.providers } : {}),
        ...(p.accounts ? { accounts: p.accounts } : {}),
        ...(p.extensions ? { extensions: p.extensions } : {}),
        ...(p.projects ? { projects: p.projects } : {}),
        ...(p.workbench ? { workbench: p.workbench } : {}),
        ...(p.remote !== undefined ? { remote: p.remote } : {}),
        ...(p.remoteStorages ? { remoteStorages: p.remoteStorages } : {}),
        ...(p.terminal ? { terminal: p.terminal } : {}),
        ...(p.browser ? { browser: p.browser } : {}),
        ...(workspaceSwap ?? {}),
      });
      return;
    }
    case 'runtimeStatus':
      set({ runtime: message.payload });
      return;
    case 'connection':
      set({ connection: message.payload });
      return;
    case 'sessions':
      set({ sessions: message.payload });
      return;
    case 'tabs': {
      const reconciled = reconcileSplitState(message.payload, state.splitLayout, state.splitSlotKeys, state.paneSnapshots);
      const workspaceSwap = computeWorkspaceBucketSwap(state.projects, message.payload, state.session);
      set({
        tabs: message.payload,
        splitSlotKeys: reconciled.splitSlotKeys,
        paneSnapshots: reconciled.paneSnapshots,
        ...(workspaceSwap ?? {}),
      });
      return;
    }
    case 'backends':
      persistActiveBackend(message.payload);
      set({ backends: message.payload });
      return;
    case 'providers':
      set({ providers: message.payload });
      return;
    case 'accounts':
      set({ accounts: message.payload });
      return;
    case 'accountLoginProgress':
      set({
        accounts: {
          ...state.accounts,
          ...(message.payload ? { loginProgress: message.payload } : { loginProgress: undefined }),
        },
      });
      return;
    case 'accountsExported':
      set({ accountsExportResult: message.payload });
      return;
    case 'extensions':
      set({ extensions: message.payload });
      return;
    case 'providerModelsFetched':
      set({ providerFetchResult: message.payload });
      return;
    case 'quotaFetched': {
      const payload = message.payload;
      const nextMap: Record<number, QuotaFetchResult> = {
        ...state.quotaFetchResults,
        [payload.requestId]: payload,
      };
      const keys = Object.keys(nextMap);
      if (keys.length > MAX_QUOTA_RESULTS) {
        const sorted = keys.map(Number).sort((a, b) => a - b);
        for (const oldKey of sorted.slice(0, sorted.length - MAX_QUOTA_RESULTS)) {
          delete nextMap[oldKey];
        }
      }
      const nextLatest =
        !state.quotaFetchResult || payload.requestId >= state.quotaFetchResult.requestId
          ? payload
          : state.quotaFetchResult;
      set({ quotaFetchResult: nextLatest, quotaFetchResults: nextMap });
      return;
    }
    case 'session': {
      if (message.backendId && state.backends.active && message.backendId !== state.backends.active) {
        return;
      }
      const nextSessionKey = message.payload.id ?? message.sessionKey ?? state.sessionKey;
      const workspaceSwap = computeWorkspaceBucketSwap(state.projects, state.tabs, message.payload);
      set({
        session: message.payload,
        sessionKey: nextSessionKey,
        ...(workspaceSwap ?? {}),
      });
      return;
    }
    case 'models':
      if (!matchesActiveSessionScope(message)) return;
      set({ models: message.payload });
      return;
    case 'interactions':
      if (!matchesActiveSessionScope(message)) return;
      set({ interactions: message.payload });
      return;
    case 'permissions':
      if (!matchesActiveSessionScope(message)) return;
      set({ permissions: message.payload });
      return;
    case 'workspace':
      if (!matchesActiveSessionScope(message)) return;
      set({ workspace: message.payload });
      return;
    case 'context':
      if (!matchesActiveSessionScope(message)) return;
      set({ context: message.payload });
      return;
    case 'locale':
      set({ locale: message.payload });
      return;
    case 'appearance':
      set({ appearance: message.payload });
      return;
    case 'preferences':
      set({ preferences: message.payload });
      return;
    case 'projects': {
      const workspaceSwap = computeWorkspaceBucketSwap(message.payload, state.tabs, state.session);
      set({
        projects: message.payload,
        ...(workspaceSwap ?? {}),
      });
      return;
    }
    case 'workbench':
      set({ workbench: message.payload });
      return;
    case 'switchWorkbenchModule':
      setActiveModule(message.payload.module);
      return;
    case 'markdownPreview':
      if (state.markdownPreview?.path === message.payload.path) {
        set({ markdownPreview: message.payload });
      }
      return;
    case 'skillMarketDetail':
      if (state.skillMarketDetail?.id === message.payload.id) {
        set({ skillMarketDetail: { ...message.payload, loading: false } });
      }
      return;
    case 'mcpMarketDetail':
      if (state.mcpMarketDetail?.id === message.payload.id) {
        set({ mcpMarketDetail: { ...message.payload, loading: false } });
      }
      return;
    case 'diffContent': {
      const payload = message.payload;
      const isFilePayload = payload.kind === 'file' || payload.kind === 'cannotPreview';
      if (!isFilePayload) {
        set({
          diffContent: payload,
          openingDiff: undefined,
          settingsOpen: false,
          markdownPreview: undefined,
        });
        return;
      }
      const key = fileTabKeyFor(payload);
      const initialText = payload.after ?? '';
      const existingIdx = state.openFileTabs.findIndex((tab) => tab.key === key);
      let nextTabs: OpenFileTab[];
      if (existingIdx >= 0) {
        const prev = state.openFileTabs[existingIdx]!;
        const wasDirty = prev.draft !== undefined && prev.draft !== (prev.saved ?? prev.data.after ?? '');
        const updated: OpenFileTab = {
          ...prev,
          data: payload,
          saved: initialText,
          draft: wasDirty ? prev.draft : initialText,
        };
        nextTabs = [...state.openFileTabs];
        nextTabs[existingIdx] = updated;
      } else {
        const nextEntry: OpenFileTab = {
          key,
          data: payload,
          pinned: Boolean(payload.startLine),
          saved: initialText,
          draft: initialText,
        };
        const previewIdx = !nextEntry.pinned
          ? state.openFileTabs.findIndex((tab) => !tab.pinned && tab.data.kind === 'file')
          : -1;
        if (previewIdx >= 0) {
          nextTabs = [...state.openFileTabs];
          nextTabs[previewIdx] = nextEntry;
        } else {
          nextTabs = [...state.openFileTabs, nextEntry].slice(-12);
        }
      }
      // 打开文件时自动确保右侧「文件」模块可见（不覆盖左侧主会话区，参考 Kettu）
      let nextRightPanelOpen = state.rightPanelOpen;
      let nextRightPanelTabItems = state.rightPanelTabItems;
      let nextRightPanelTabs = state.rightPanelTabs;
      let nextRightPanelTab = state.rightPanelTab;
      let nextRightPanelActiveTabId = state.rightPanelActiveTabId;
      if (state.ready && (!state.rightPanelOpen || state.rightPanelTab !== 'files')) {
        const existingFilesTab = state.rightPanelTabItems.find((item) => item.kind === 'files');
        if (existingFilesTab) {
          nextRightPanelActiveTabId = existingFilesTab.id;
        } else {
          const created: RightPanelTabItem = {
            id: allocateRightPanelTabId(state.rightPanelTabItems, 'files'),
            kind: 'files',
          };
          nextRightPanelTabItems = [...state.rightPanelTabItems, created];
          nextRightPanelTabs = nextRightPanelTabItems.map((item) => item.kind);
          nextRightPanelActiveTabId = created.id;
        }
        nextRightPanelOpen = true;
        nextRightPanelTab = 'files';
      }
      set({
        diffContent: payload,
        openFileTabs: nextTabs,
        activeFileTabKey: key,
        openingDiff: undefined,
        markdownPreview: undefined,
        rightPanelOpen: nextRightPanelOpen,
        rightPanelTabItems: nextRightPanelTabItems,
        rightPanelTabs: nextRightPanelTabs,
        rightPanelTab: nextRightPanelTab,
        ...(nextRightPanelActiveTabId !== undefined ? { rightPanelActiveTabId: nextRightPanelActiveTabId } : {}),
      });
      return;
    }
    case 'remote':
      set({ remote: message.payload });
      return;
    case 'navigateToSession':
      set({
        activeModule: 'sessions',
        moduleExplicit: true,
        settingsOpen: false,
        markdownPreview: undefined,
        diffContent: undefined,
      });
      return;
    case 'imageData':
      set({ images: { ...state.images, [message.payload.attachmentId]: message.payload.dataUrl ?? 'error' } });
      return;
    case 'markdownImageData': {
      const { src, dataUrl, resolvedPath, error } = message.payload;
      const entry: MarkdownImageEntry = dataUrl
        ? { status: 'loaded', dataUrl, ...(resolvedPath ? { resolvedPath } : {}) }
        : { status: 'error', ...(resolvedPath ? { resolvedPath } : {}), ...(error ? { error } : {}) };
      set({
        markdownImages: trimMarkdownImageCache({
          ...state.markdownImages,
          [src]: entry,
        }),
      });
      return;
    }
    case 'diffOpened':
      if (state.openingDiff?.token === message.payload.token) set({ openingDiff: undefined });
      return;
    case 'commands':
      set({ commands: message.payload });
      return;
    case 'fileCandidates':
      if (message.payload.requestId >= state.fileCandidates.requestId) {
        set({ fileCandidates: message.payload });
      }
      return;
    case 'workspaceFilesListed': {
      const { requestId, dirPath, query, items, truncated, error } = message.payload;
      if (requestId <= minValidPanelRequestId) return;
      if (query) {
        if (requestId >= state.panelFiles.search.requestId) {
          set({
            panelFiles: {
              ...state.panelFiles,
              search: {
                requestId,
                query,
                items,
                loading: false,
                ...(truncated ? { truncated: true } : {}),
                ...(error ? { error } : {}),
              },
            },
          });
        }
        return;
      }
      const key = normalizePanelDirKey(dirPath);
      const expectedId = latestPanelDirRequestIds.get(key);
      if (expectedId !== undefined && requestId < expectedId) return;
      latestPanelDirRequestIds.set(key, requestId);
      set({
        panelFiles: {
          ...state.panelFiles,
          dirs: {
            ...state.panelFiles.dirs,
            [key]: {
              items,
              loading: false,
              loaded: true,
              ...(truncated ? { truncated: true } : {}),
              ...(error ? { error } : {}),
            },
          },
        },
      });
      return;
    }
    case 'workspaceContentSearched': {
      const { requestId, query, matches, truncated, error } = message.payload;
      if (requestId >= state.panelFiles.contentSearch.requestId) {
        set({
          panelFiles: {
            ...state.panelFiles,
            contentSearch: {
              requestId,
              query,
              matches,
              loading: false,
              ...(truncated ? { truncated: true } : {}),
              ...(error ? { error } : {}),
            },
          },
        });
      }
      return;
    }
    case 'workspaceFilesChanged': {
      set({
        panelFiles: {
          ...state.panelFiles,
          fsVersion: state.panelFiles.fsVersion + 1,
          changedDirs: message.payload.dirs ?? [],
        },
      });
      return;
    }
    case 'remoteStorages':
      set({ remoteStorages: message.payload });
      return;
    case 'remoteStorageAuthProgress':
      set({
        remoteStorages: {
          ...state.remoteStorages,
          auth: message.payload,
        },
      });
      return;
    case 'remoteFilesListed':
      if (message.payload.requestId >= state.remoteFiles.requestId) {
        set({
          remoteFiles: {
            requestId: message.payload.requestId,
            storageId: message.payload.storageId,
            dirPath: message.payload.dirPath,
            breadcrumbs: message.payload.breadcrumbs,
            items: message.payload.items,
            loading: false,
            ...(message.payload.error ? { error: message.payload.error } : {}),
          },
        });
      }
      return;
    case 'remoteFileActionDone': {
      const dl = message.payload.download;
      if (dl && typeof window !== 'undefined' && typeof document !== 'undefined') {
        try {
          const binary = atob(dl.dataBase64);
          const bytes = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
          const blob = new Blob([bytes], { type: dl.mimeType || 'application/octet-stream' });
          const url = URL.createObjectURL(blob);
          const anchor = document.createElement('a');
          anchor.href = url;
          anchor.download = dl.name;
          anchor.click();
          setTimeout(() => URL.revokeObjectURL(url), 1_000);
        } catch {
          // ignore download trigger failures in test env
        }
      }
      let nextTabs = state.openFileTabs;
      let nextActiveKey = state.activeFileTabKey;
      let nextDiff = state.diffContent;
      let nextReviews = state.fileReviews;
      if (message.payload.ok && message.payload.storageId === 'local') {
        if (message.payload.action === 'rename' && message.payload.oldPath && message.payload.path) {
          const oldNorm = message.payload.oldPath.replace(/\\/gu, '/');
          const newNorm = message.payload.path.replace(/\\/gu, '/');
          const remapPath = (p: string): string => {
            const norm = p.replace(/\\/gu, '/');
            if (norm === oldNorm) return newNorm;
            if (norm.startsWith(`${oldNorm}/`)) return `${newNorm}${norm.slice(oldNorm.length)}`;
            return norm;
          };
          nextTabs = state.openFileTabs.map((tab) => {
            const mapped = remapPath(tab.data.path);
            if (mapped === tab.data.path.replace(/\\/gu, '/')) return tab;
            const slash = mapped.lastIndexOf('/');
            const title = slash >= 0 ? mapped.slice(slash + 1) : mapped;
            const updatedData: DiffContentData = { ...tab.data, path: mapped, title };
            const updatedKey = fileTabKeyFor(updatedData);
            if (nextActiveKey === tab.key) {
              nextActiveKey = updatedKey;
              nextDiff = updatedData;
            }
            return { ...tab, key: updatedKey, data: updatedData };
          });
          nextReviews = state.fileReviews.map((note) => {
            const mapped = remapPath(note.path);
            return mapped === note.path ? note : { ...note, path: mapped };
          });
        } else if (message.payload.action === 'delete' && message.payload.path) {
          const delNorm = message.payload.path.replace(/\\/gu, '/');
          const matchesDel = (p: string): boolean => {
            const norm = p.replace(/\\/gu, '/');
            return norm === delNorm || norm.startsWith(`${delNorm}/`);
          };
          nextTabs = state.openFileTabs.filter((tab) => !matchesDel(tab.data.path));
          if (nextActiveKey && !nextTabs.some((tab) => tab.key === nextActiveKey)) {
            const fallback = nextTabs.at(-1);
            nextActiveKey = fallback?.key;
            nextDiff = fallback?.data;
          }
          nextReviews = state.fileReviews.filter((note) => !matchesDel(note.path));
        }
      }
      set({
        openFileTabs: nextTabs,
        activeFileTabKey: nextActiveKey,
        diffContent: nextDiff,
        fileReviews: nextReviews,
        lastFileAction: {
          storageId: message.payload.storageId,
          action: message.payload.action,
          ok: message.payload.ok,
          ...(message.payload.path ? { path: message.payload.path } : {}),
          ...(message.payload.oldPath ? { oldPath: message.payload.oldPath } : {}),
          n: (state.lastFileAction?.n ?? 0) + 1,
        },
      });
      return;
    }
    case 'items': {
      const patch = message.payload;
      if (patch.reset) {
        set({ sessionKey: patch.sessionKey, items: patch.upsert });
        return;
      }
      // 不属于当前会话的增量（切换会话的瞬间）直接丢弃，等下一次 reset
      if (patch.sessionKey !== state.sessionKey) return;
      const byId = new Map(state.items.map((item) => [item.id, item]));
      for (const item of patch.upsert) byId.set(item.id, item);
      set({ items: patch.order.map((id) => byId.get(id)).filter((item): item is Item => item !== undefined) });
      return;
    }
    case 'toast': {
      const toast = { id: ++toastId, ...message.payload };
      set({ toasts: [...state.toasts, toast].slice(-3) });
      // 普通提示自动消失；错误留着，直到用户关掉（最多同时 3 条，新的把旧的顶掉）
      if (message.payload.level !== 'error') setTimeout(() => dismissToast(toast.id), 4_000);
      return;
    }
    case 'focusComposer':
      set({ activeModule: 'sessions', moduleExplicit: true, settingsOpen: false, focusRequests: state.focusRequests + 1 });
      return;
    case 'attachImages': {
      if (message.payload.tabKey && state.tabs.active && message.payload.tabKey !== state.tabs.active) {
        return;
      }
      const nextImages = { ...state.images };
      for (const image of message.payload.images) {
        nextImages[`local:${image.localId}`] = `data:${image.mediaType};base64,${image.data}`;
      }
      set({
        images: nextImages,
        pendingImages: { images: message.payload.images, n: state.pendingImages.n + 1 },
      });
      return;
    }
    case 'taskFilesPicked':
      set({
        pendingTaskFiles: { paths: message.payload.paths, n: state.pendingTaskFiles.n + 1 },
      });
      return;
    case 'backendModelsFetched': {
      const { backendId, requestId, models, permissions } = message.payload;
      const prev = state.backendModelsCache[backendId];
      if (prev && requestId < prev.requestId) return;
      set({
        backendModelsCache: {
          ...state.backendModelsCache,
          [backendId]: {
            requestId,
            models,
            ...(permissions ? { permissions } : {}),
          },
        },
      });
      return;
    }
    case 'restoreDraft':
      if (message.payload.tabKey && state.tabs.active && message.payload.tabKey !== state.tabs.active) {
        return;
      }
      requestPrefill(message.payload.text, 'restore');
      return;
    case 'fileSaved': {
      const savedPath = message.payload.path.replace(/\\/gu, '/');
      let nextTabs = state.openFileTabs;
      let nextDiff = state.diffContent;
      if (message.payload.ok) {
        nextTabs = state.openFileTabs.map((tab) => {
          if (tab.data.kind !== 'file' || tab.data.path.replace(/\\/gu, '/') !== savedPath) return tab;
          const nextText = tab.draft ?? tab.data.after ?? '';
          const nextData: DiffContentData = {
            ...tab.data,
            after: nextText,
            ...(message.payload.version ? { version: message.payload.version } : {}),
          };
          if (state.activeFileTabKey === tab.key) nextDiff = nextData;
          return { ...tab, data: nextData, saved: nextText };
        });
      }
      set({
        openFileTabs: nextTabs,
        diffContent: nextDiff,
        fileSavedResult: {
          ...message.payload,
          n: (state.fileSavedResult?.n ?? 0) + 1,
        },
      });
      return;
    }
    case 'sourceControlDraftGenerated':
      set({ draftGeneratedResult: message.payload });
      return;
    case 'sourceControlLogResult':
      set({ gitLogResult: message.payload });
      return;
    case 'sourceControlCommitDetail':
      set({ gitCommitDetailResult: message.payload });
      return;
    case 'sourceControlStashDetail':
      set({ gitStashDetailResult: message.payload });
      return;
    case 'terminalState': {
      const nextTerm = message.payload;
      const prevIds = new Set(state.terminal.sessions.map((s) => s.id));
      const addedSessions = nextTerm.sessions.filter((s) => !prevIds.has(s.id));
      let nextTabItems = state.rightPanelTabItems;
      if (addedSessions.length > 0) {
        pendingTerminalCreates = Math.max(0, pendingTerminalCreates - addedSessions.length);
        for (const added of addedSessions) {
          const targetTabId = pendingTerminalTabQueue.shift();
          if (targetTabId) {
            nextTabItems = nextTabItems.map((item) =>
              item.id === targetTabId ? { ...item, terminalSessionId: added.id } : item,
            );
          }
        }
      }
      const validIds = new Set(nextTerm.sessions.map((s) => s.id));
      nextTabItems = nextTabItems.map((item) =>
        item.terminalSessionId && !validIds.has(item.terminalSessionId)
          ? { id: item.id, kind: item.kind }
          : item,
      );
      const nextSplitId =
        state.terminalSplitId && validIds.has(state.terminalSplitId) && state.terminalSplitId !== nextTerm.activeId
          ? state.terminalSplitId
          : undefined;
      const nextUnread: Record<string, boolean> = {};
      for (const [id, flag] of Object.entries(state.terminalUnreadIds)) {
        if (flag && validIds.has(id) && id !== nextTerm.activeId && id !== nextSplitId) {
          nextUnread[id] = true;
        }
      }
      set({
        terminal: nextTerm,
        rightPanelTabItems: nextTabItems,
        terminalSplitId: nextSplitId,
        ...(nextSplitId ? {} : { terminalFocusedSide: 'primary' }),
        terminalUnreadIds: nextUnread,
      });
      return;
    }
    case 'terminalOutput': {
      const { id, data, reset } = message.payload;
      if (reset) {
        terminalBuffers.set(id, data);
      } else {
        const next = (terminalBuffers.get(id) ?? '') + data;
        terminalBuffers.set(id, next.length > MAX_LOCAL_TERM_BUF ? next.slice(next.length - MAX_LOCAL_TERM_BUF) : next);
        const visibleInTerminal =
          state.rightPanelOpen &&
          state.rightPanelTab === 'terminal' &&
          (state.terminal.activeId === id || state.terminalSplitId === id);
        if (!visibleInTerminal && !state.terminalUnreadIds[id] && data.trim().length > 0) {
          set({ terminalUnreadIds: { ...state.terminalUnreadIds, [id]: true } });
        }
      }
      for (const listener of terminalOutputListeners) listener(message.payload);
      return;
    }
    case 'browserState': {
      const nextBrowser = message.payload;
      const prevUrl = state.browser.url;
      const urlChanged =
        Boolean(prevUrl) &&
        prevUrl !== 'about:blank' &&
        Boolean(nextBrowser.url) &&
        nextBrowser.url !== 'about:blank' &&
        canonicalBrowserUrl(nextBrowser.url) !== canonicalBrowserUrl(prevUrl);
    const prevGen = state.browser.pageGeneration ?? 0;
    const generationChanged =
      nextBrowser.pageGeneration !== undefined && nextBrowser.pageGeneration !== prevGen;
      const pageInvalidated =
        nextBrowser.status === 'stopped' ||
        nextBrowser.status === 'error' ||
        urlChanged ||
        generationChanged;

      let nextAnnotationsByTab: Readonly<Record<string, readonly BrowserElementAnnotation[]>> | undefined;
      if (pageInvalidated && Object.keys(state.browserAnnotationsByTab).length > 0) {
        const targetCanonical = prevUrl && prevUrl !== 'about:blank' ? canonicalBrowserUrl(prevUrl) : undefined;
        let changed = false;
        const rebuilt: Record<string, readonly BrowserElementAnnotation[]> = {};
        for (const [tabKey, list] of Object.entries(state.browserAnnotationsByTab)) {
          const kept = targetCanonical
            ? list.filter((item) => canonicalBrowserUrl(item.url) !== targetCanonical)
            : [];
          if (kept.length !== list.length) changed = true;
          if (kept.length > 0) rebuilt[tabKey] = kept;
        }
        if (changed) {
          persistBrowserAnnotations(rebuilt);
          nextAnnotationsByTab = rebuilt;
        }
      }

      const shouldClearActive = state.activeBrowserSelection !== undefined && pageInvalidated;
      const aiTriggeredBrowser =
        Boolean(nextBrowser.lastAiAction) && nextBrowser.lastAiAction?.at !== state.browser.lastAiAction?.at;
      const shouldAddBrowserTab = aiTriggeredBrowser && !state.rightPanelTabItems.some((item) => item.kind === 'browser');
      const createdBrowserItem: RightPanelTabItem | undefined = shouldAddBrowserTab
        ? { id: allocateRightPanelTabId(state.rightPanelTabItems, 'browser'), kind: 'browser' }
        : undefined;
      const nextRightPanelTabItems = createdBrowserItem ? [...state.rightPanelTabItems, createdBrowserItem] : undefined;
      const nextRightPanelTabs = nextRightPanelTabItems ? nextRightPanelTabItems.map((item) => item.kind) : undefined;
      const nextRightPanelTab =
        createdBrowserItem && state.rightPanelTabItems.length === 0 ? ('browser' as const) : undefined;
      const nextRightPanelActiveTabId =
        createdBrowserItem && state.rightPanelTabItems.length === 0 ? createdBrowserItem.id : undefined;
      set({
        browser: nextBrowser,
        ...(nextRightPanelTabs ? { rightPanelTabs: nextRightPanelTabs } : {}),
        ...(nextRightPanelTabItems ? { rightPanelTabItems: nextRightPanelTabItems } : {}),
        ...(nextRightPanelTab ? { rightPanelTab: nextRightPanelTab } : {}),
        ...(nextRightPanelActiveTabId ? { rightPanelActiveTabId: nextRightPanelActiveTabId } : {}),
        ...(nextAnnotationsByTab ? { browserAnnotationsByTab: nextAnnotationsByTab } : {}),
        ...(shouldClearActive
          ? { activeBrowserSelection: undefined, activeBrowserSelectionExcludedKey: undefined }
          : {}),
      });
      return;
    }
    case 'browserFrame':
      lastBrowserFrame = message.payload;
      for (const listener of browserFrameListeners) listener(message.payload);
      return;
    case 'browserInspectResult':
      for (const listener of browserInspectListeners) listener(message.payload);
      return;
    case 'browserDomChildren':
      for (const listener of browserDomChildrenListeners) listener(message.payload);
      return;
    case 'browserNetworkBody':
      for (const listener of browserNetworkBodyListeners) listener(message.payload);
      return;
    case 'browserClipboardData':
      for (const listener of browserClipboardListeners) listener(message.payload.text);
      return;
    case 'browserConsoleObject':
      for (const listener of browserConsoleObjectListeners) listener(message.payload);
      return;
    case 'browserConsoleCompletions':
      for (const listener of browserConsoleCompletionsListeners) listener(message.payload);
      return;
    case 'browserElementScreenshot':
      for (const listener of browserElementScreenshotListeners) listener(message.payload);
      return;
    case 'browserFindInPageResult':
      for (const listener of browserFindInPageListeners) listener(message.payload);
      return;
    case 'paneUpdate': {
      set({
        paneSnapshots: {
          ...state.paneSnapshots,
          [message.payload.tabKey]: message.payload,
        },
      });
      return;
    }
    case 'sessionCheckpoints':
      if (
        state.session.id === message.payload.sessionId &&
        (!message.payload.backendId || !state.backends.active || message.payload.backendId === state.backends.active)
      ) {
        set({
          session: {
            ...state.session,
            checkpoints: message.payload.turns,
          },
        });
      }
      return;
  }
}

/** 仅供测试：恢复初始状态。 */
export function resetStoreForTests(): void {
  pendingTerminalCreates = 0;
  pendingTerminalTabQueue.length = 0;
  activeWorkspaceBucketKey = '__default__';
  workspaceBuckets.clear();
  state = initialState;
  minValidPanelRequestId = 0;
  latestPanelDirRequestIds.clear();
  terminalBuffers.clear();
  lastBrowserFrame = undefined;
}
