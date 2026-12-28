/** Host -> Webview 快照、条目增量与下发消息类型。 */

import type { RuntimeStatus } from '../runtime.ts';
import type {
  AccountLoginProgress,
  AccountsState,
  AppearanceState,
  ArtifactPreviewData,
  BackendsState,
  BrowserConsoleProperty,
  BrowserDomElement,
  BrowserDomTreeNode,
  BrowserState,
  ChromeRelayState,
  CircleState,
  CliInstallStatus,
  ClientSurface,
  CommandView,
  ConfigSyncConfig,
  ConnectionState,
  ContextState,
  DiffContentData,
  ExtensionsState,
  FileCandidate,
  Item,
  Locale,
  MarkdownPreviewData,
  McpMarketDetail,
  MemoryState,
  ModelState,
  OrchestrationBriefingView,
  PaneSessionSnapshot,
  PendingInteraction,
  PermissionState,
  PortsState,
  PreferencesState,
  PrivacyPreviewResult,
  ProjectsState,
  ProviderModelItem,
  ProvidersState,
  QuotaView,
  RemoteScope,
  RemoteState,
  RemoteStorageAuthState,
  RemoteStorageListResult,
  RemoteStoragesState,
  RoutingDecisionTrace,
  SessionHeader,
  SessionListItem,
  SessionRelocationPlan,
  SessionRelocationRecord,
  SkillMarketDetail,
  SourceControlCommitDetailView,
  SourceControlCommitFileView,
  SourceControlCommitView,
  SourceControlCiLogsResult,
  SourceControlPrReviewsResult,
  SubSessionsState,
  TabsState,
  TerminalState,
  UsageSummaryView,
  WorkbenchModule,
  WorkbenchState,
  WorkspaceContentSearchResult,
  WorkspaceFilesResult,
  WorkspaceState,
} from '../viewModel.ts';
import type { PromptImage } from './primitives.ts';

export type HostIdeKind = 'vscode' | 'jetbrains';

export interface HostSnapshot {
  readonly hostKind?: HostIdeKind;
  readonly clientSurface?: ClientSurface;
  readonly clientScope?: RemoteScope;
  readonly runtime: RuntimeStatus;
  readonly connection: ConnectionState;
  readonly sessions: readonly SessionListItem[];
  readonly tabs: TabsState;
  readonly session: SessionHeader;
  readonly items: readonly Item[];
  readonly models: ModelState;
  readonly interactions: readonly PendingInteraction[];
  readonly permissions: PermissionState;
  readonly workspace: WorkspaceState;
  readonly context: ContextState;
  readonly commands: readonly CommandView[];
  readonly locale: Locale;
  readonly appearance: AppearanceState;
  readonly preferences?: PreferencesState;
  readonly backends: BackendsState;
  readonly providers?: ProvidersState;
  readonly accounts?: AccountsState;
  readonly projects?: ProjectsState;
  readonly extensions?: ExtensionsState;
  readonly workbench?: WorkbenchState;
  readonly subSessions?: SubSessionsState;
  readonly remote?: RemoteState;
  readonly remoteStorages?: RemoteStoragesState;
  readonly terminal?: TerminalState;
  readonly browser?: BrowserState;
  readonly circle?: CircleState;
  readonly ports?: PortsState;
  readonly cliStatus?: CliInstallStatus;
  /** 快照生成时间戳（ms），供 ThreadStateLedger 判定陈旧快照（P0-3）。 */
  readonly snapshotAt?: number;
  /** 跨底层本地长期记忆状态（P1-5）。 */
  readonly memory?: MemoryState;
  /** 当前待确认的编排战前 Briefing（P1-6）。 */
  readonly orchestrationBriefing?: OrchestrationBriefingView;
}

/**
 * 条目增量。`sessionKey` 标识当前会话（新对话为空字符串），Webview 丢弃不属于当前会话的增量。
 * `reset` 为 true 时 `upsert` 是完整列表；否则按 `order` 排列，`upsert` 中的条目替换同 id 的旧条目。
 */
export interface ItemsPatch {
  readonly sessionKey: string;
  readonly reset: boolean;
  readonly order: readonly string[];
  readonly upsert: readonly Item[];
  readonly snapshotAt?: number;
  readonly revision?: number;
  readonly reason?: 'reset' | 'sync' | 'switch';
}

export type HostToWebview =
  | { readonly type: 'snapshot'; readonly payload: HostSnapshot }
  | { readonly type: 'runtimeStatus'; readonly payload: RuntimeStatus }
  | { readonly type: 'connection'; readonly payload: ConnectionState }
  | { readonly type: 'sessions'; readonly payload: readonly SessionListItem[] }
  | { readonly type: 'tabs'; readonly payload: TabsState }
  | { readonly type: 'session'; readonly payload: SessionHeader; readonly sessionKey?: string; readonly backendId?: string }
  | { readonly type: 'items'; readonly payload: ItemsPatch }
  | { readonly type: 'models'; readonly payload: ModelState; readonly sessionKey?: string; readonly backendId?: string }
  | { readonly type: 'interactions'; readonly payload: readonly PendingInteraction[]; readonly sessionKey?: string; readonly backendId?: string }
  | { readonly type: 'permissions'; readonly payload: PermissionState; readonly sessionKey?: string; readonly backendId?: string }
  | { readonly type: 'workspace'; readonly payload: WorkspaceState; readonly sessionKey?: string; readonly backendId?: string }
  | { readonly type: 'context'; readonly payload: ContextState; readonly sessionKey?: string; readonly backendId?: string }
  | { readonly type: 'locale'; readonly payload: Locale }
  | { readonly type: 'appearance'; readonly payload: AppearanceState }
  | { readonly type: 'preferences'; readonly payload: PreferencesState }
  | { readonly type: 'backends'; readonly payload: BackendsState }
  | { readonly type: 'providers'; readonly payload: ProvidersState }
  | { readonly type: 'accounts'; readonly payload: AccountsState }
  | { readonly type: 'accountLoginProgress'; readonly payload: AccountLoginProgress | undefined }
  | {
      readonly type: 'accountsExported';
      readonly payload: {
        readonly requestId: number;
        readonly json: string;
        readonly count: number;
        readonly includesSecrets: boolean;
      };
    }
  | {
      readonly type: 'providerModelsFetched';
      readonly payload: { readonly requestId: number; readonly models: readonly ProviderModelItem[]; readonly error?: string };
    }
  | {
      readonly type: 'routingGroupTested';
      readonly payload: {
        readonly requestId: number;
        readonly groupId: string;
        readonly ok: boolean;
        readonly decision?: RoutingDecisionTrace;
        readonly error?: string;
      };
    }
  | {
      readonly type: 'privacyMaskingPreviewed';
      readonly payload: { readonly requestId: number; readonly result: PrivacyPreviewResult };
    }
  | {
      readonly type: 'usageSummaryFetched';
      readonly payload: { readonly requestId: number; readonly summary: UsageSummaryView };
    }
  | {
      readonly type: 'usageCsvExported';
      readonly payload: { readonly requestId: number; readonly csv: string; readonly count: number };
    }
  | {
      readonly type: 'configSyncDone';
      readonly payload: {
        readonly requestId: number;
        readonly direction: 'push' | 'pull';
        readonly ok: boolean;
        readonly message: string;
        readonly syncedAt?: number;
        readonly config?: ConfigSyncConfig;
      };
    }
  | {
      readonly type: 'sessionRelocationPreviewed';
      readonly payload: {
        readonly requestId: number;
        readonly plan?: SessionRelocationPlan;
        readonly error?: string;
      };
    }
  | {
      readonly type: 'sessionRelocationDone';
      readonly payload: {
        readonly requestId: number;
        readonly action: 'execute' | 'rollback';
        readonly ok: boolean;
        readonly message: string;
        readonly record?: SessionRelocationRecord;
      };
    }
  /** 官方订阅额度查询结果；`quota` 缺失表示查不到（非官方订阅、凭据失效或请求失败），前端应隐藏标识。 */
  | {
      readonly type: 'quotaFetched';
      readonly payload: { readonly requestId: number; readonly quota?: QuotaView; readonly error?: string };
    }
  | { readonly type: 'projects'; readonly payload: ProjectsState }
  | { readonly type: 'extensions'; readonly payload: ExtensionsState }
  | { readonly type: 'workbench'; readonly payload: WorkbenchState }
  | { readonly type: 'artifactPreview'; readonly payload: ArtifactPreviewData }
  | { readonly type: 'subSessions'; readonly payload: SubSessionsState }
  | { readonly type: 'switchWorkbenchModule'; readonly payload: { readonly module: WorkbenchModule } }
  | { readonly type: 'markdownPreview'; readonly payload: MarkdownPreviewData }
  | { readonly type: 'diffContent'; readonly payload: DiffContentData }
  | { readonly type: 'remote'; readonly payload: RemoteState }
  | { readonly type: 'remoteStorages'; readonly payload: RemoteStoragesState }
  | { readonly type: 'remoteStorageAuthProgress'; readonly payload: RemoteStorageAuthState }
  | { readonly type: 'remoteFilesListed'; readonly payload: RemoteStorageListResult }
  | {
      readonly type: 'remoteFileActionDone';
      readonly payload: {
        readonly storageId: string;
        readonly action: 'upload' | 'download' | 'delete' | 'mkdir' | 'test' | 'create' | 'rename';
        readonly ok: boolean;
        readonly message?: string;
        readonly path?: string;
        readonly oldPath?: string;
        readonly download?: {
          readonly name: string;
          readonly mimeType?: string;
          readonly dataBase64: string;
        };
      };
    }
  | { readonly type: 'navigateToSession'; readonly payload: { readonly sessionId?: string } }
  | { readonly type: 'diffOpened'; readonly payload: { readonly token: number } }
  | { readonly type: 'imageData'; readonly payload: { readonly attachmentId: string; readonly dataUrl?: string } }
  | {
      readonly type: 'markdownImageData';
      readonly payload: {
        readonly src: string;
        readonly dataUrl?: string;
        readonly resolvedPath?: string;
        /** 本地文件内容版本指纹（mtimeMs:ctimeMs:size），用于条件重验避免展示旧缓存图。 */
        readonly version?: string;
        /** 请求携带 `ifVersion` 且磁盘文件未变化时为 true，Webview 保留现有缓存即可。 */
        readonly unchanged?: boolean;
        readonly error?: string;
      };
    }
  | { readonly type: 'commands'; readonly payload: readonly CommandView[] }
  | { readonly type: 'fileCandidates'; readonly payload: { readonly requestId: number; readonly items: readonly FileCandidate[] } }
  | { readonly type: 'workspaceFilesListed'; readonly payload: WorkspaceFilesResult }
  | { readonly type: 'workspaceContentSearched'; readonly payload: WorkspaceContentSearchResult }
  | { readonly type: 'workspaceFilesChanged'; readonly payload: { readonly dirs?: readonly string[]; readonly timestamp: number } }
  | { readonly type: 'toast'; readonly payload: { readonly level: 'info' | 'error'; readonly text: string } }
  | { readonly type: 'attachImages'; readonly payload: { readonly images: readonly PromptImage[]; readonly tabKey?: string } }
  | { readonly type: 'taskFilesPicked'; readonly payload: { readonly paths: readonly string[] } }
  | {
      readonly type: 'backendModelsFetched';
      readonly payload: {
        readonly requestId: number;
        readonly backendId: string;
        readonly models: ModelState;
        readonly permissions?: PermissionState;
      };
    }
  /** 消息没能发出去（没连上、建不了会话…）：输入框发送时已经清空，把文字放回去。 */
  | { readonly type: 'restoreDraft'; readonly payload: { readonly text: string; readonly tabKey?: string } }
  | { readonly type: 'focusComposer'; readonly payload: Record<string, never> }
  | {
      readonly type: 'fileSaved';
      readonly payload: {
        readonly path: string;
        readonly ok: boolean;
        readonly error?: string;
        readonly version?: string;
        readonly conflict?: boolean;
      };
    }
  | {
      readonly type: 'sourceControlDraftGenerated';
      readonly payload: {
        readonly requestId: number;
        readonly kind: 'commit' | 'pr';
        readonly message?: string;
        readonly title?: string;
        readonly body?: string;
        readonly error?: string;
      };
    }
  | {
      readonly type: 'sourceControlLogResult';
      readonly payload: {
        readonly requestId: number;
        readonly commits: readonly SourceControlCommitView[];
        readonly hasMore: boolean;
        readonly append?: boolean;
        readonly error?: string;
      };
    }
  | {
      readonly type: 'sourceControlCommitDetail';
      readonly payload: {
        readonly requestId: number;
        readonly detail?: SourceControlCommitDetailView;
        readonly error?: string;
      };
    }
  | {
      readonly type: 'sourceControlStashDetail';
      readonly payload: {
        readonly requestId: number;
        readonly index: number;
        readonly files: readonly SourceControlCommitFileView[];
        readonly error?: string;
      };
    }
  | { readonly type: 'terminalState'; readonly payload: TerminalState }
  | { readonly type: 'terminalOutput'; readonly payload: { readonly id: string; readonly data: string; readonly reset?: boolean } }
  | { readonly type: 'browserState'; readonly tabId?: string; readonly payload: BrowserState }
  | {
      readonly type: 'browserFrame';
      readonly tabId?: string;
      readonly payload: {
        readonly data: string;
        readonly format?: 'png' | 'jpeg';
        readonly width: number;
        readonly height: number;
        readonly timestamp: number;
      };
    }
  | {
      readonly type: 'browserInspectResult';
      readonly payload: {
        readonly mode: 'hover' | 'select' | 'annotate';
        readonly element?: BrowserDomElement;
        readonly implicit?: boolean;
      };
    }
  | {
      readonly type: 'browserDomChildren';
      readonly payload: {
        readonly selector: string;
        readonly children: readonly BrowserDomTreeNode[];
        readonly hasMore?: boolean;
      };
    }
  | {
      readonly type: 'browserNetworkBody';
      readonly payload: {
        readonly requestId: string;
        readonly body?: string;
        readonly base64Encoded?: boolean;
        readonly error?: string;
      };
    }
  | {
      readonly type: 'browserClipboardData';
      readonly payload: {
        readonly text: string;
      };
    }
  | {
      readonly type: 'browserConsoleObject';
      readonly payload: {
        readonly requestId: string;
        readonly objectId: string;
        readonly properties?: readonly BrowserConsoleProperty[];
        readonly error?: string;
      };
    }
  | {
      readonly type: 'browserConsoleCompletions';
      readonly payload: {
        readonly requestId: string;
        readonly prefix: string;
        readonly items: readonly string[];
      };
    }
  | {
      readonly type: 'browserElementScreenshot';
      readonly payload: {
        readonly requestId: string;
        readonly data?: string;
        readonly mediaType?: 'image/png';
        readonly error?: string;
      };
    }
  | {
      readonly type: 'browserFindInPageResult';
      readonly payload: {
        readonly query: string;
        readonly activeIndex: number;
        readonly total: number;
      };
    }
  | { readonly type: 'skillMarketDetail'; readonly payload: SkillMarketDetail }
  | { readonly type: 'mcpMarketDetail'; readonly payload: McpMarketDetail }
  | { readonly type: 'circle'; readonly payload: CircleState }
  | {
      readonly type: 'sessionCheckpoints';
      readonly payload: { readonly sessionId: string; readonly turns: readonly number[]; readonly backendId?: string };
    }
  | { readonly type: 'paneUpdate'; readonly payload: PaneSessionSnapshot }
  | { readonly type: 'portsState'; readonly payload: PortsState }
  | { readonly type: 'cliStatus'; readonly payload: CliInstallStatus }
  | { readonly type: 'sourceControlCiLogsResult'; readonly payload: SourceControlCiLogsResult }
  | { readonly type: 'sourceControlPrReviewsResult'; readonly payload: SourceControlPrReviewsResult }
  | {
      readonly type: 'worktreeRemoveBlocked';
      readonly payload: {
        readonly path: string;
        readonly dirtyFilesCount: number;
        readonly unmergedCommitsCount: number;
        readonly reason: string;
      };
    }
  | {
      readonly type: 'pluginActionResult';
      readonly payload: {
        readonly pluginId?: string;
        readonly action: 'install' | 'uninstall' | 'saveSecret' | 'deleteSecret' | 'invoke' | 'refresh';
        readonly ok: boolean;
        readonly message?: string;
      };
    }
  | {
      readonly type: 'pluginDirPicked';
      readonly payload: {
        readonly dirPath?: string;
      };
    }
  | { readonly type: 'chromeRelay'; readonly payload: ChromeRelayState }
  | { readonly type: 'memory'; readonly payload: MemoryState }
  | { readonly type: 'orchestrationBriefing'; readonly payload: OrchestrationBriefingView | undefined };
