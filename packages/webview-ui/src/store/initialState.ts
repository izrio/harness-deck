import {
  DEFAULT_SESSION_EXPIRATION_DAYS,
  type BackendsState,
  type BrowserState,
  type ClientSurface,
  type HostIdeKind,
  type WorkbenchState,
} from '@harness-deck/shared';
import { loadState, saveState } from '../vscode.ts';
import type { PanelFilesState, ViewState } from './types.ts';

export const emptyWorkbench: WorkbenchState = {
  overview: { waiting: [], todos: [], running: [], upcoming: [], unread: [] },
  artifacts: [],
  deletedArtifacts: [],
  schedules: [],
  agents: [],
  sessionGroups: [],
};

export function readInitialBackends(): BackendsState {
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

export function persistActiveBackend(backends: BackendsState | undefined): void {
  if (!backends) return;
  const current = backends.items.find((b) => b.id === backends.active);
  if (!current) return;
  try {
    saveState({ activeBackend: { id: current.id, name: current.name, kind: current.kind } });
  } catch {
    // 测试环境中 acquireVsCodeApi 未必已就绪，忽略本地持久化异常
  }
}

export function readInitialHostKind(): HostIdeKind {
  return (globalThis as { __HARNESS_DECK_HOST__?: unknown }).__HARNESS_DECK_HOST__ === 'jetbrains' ? 'jetbrains' : 'vscode';
}

export function readInitialClientSurface(): ClientSurface {
  return (globalThis as { __HARNESS_DECK_CLIENT_SURFACE__?: unknown }).__HARNESS_DECK_CLIENT_SURFACE__ === 'mobile-web'
    ? 'mobile-web'
    : 'ide';
}

export const emptyBrowser: BrowserState = {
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

export function createEmptyPanelFiles(): PanelFilesState {
  return {
    dirs: {},
    search: { requestId: -1, query: '', items: [], loading: false },
    contentSearch: { requestId: -1, query: '', matches: [], loading: false },
    fsVersion: 0,
    changedDirs: [],
  };
}

export const initialState: ViewState = {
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
  splitSlots: [],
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
  panelFiles: createEmptyPanelFiles(),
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
  subSessions: { items: [] },
  vanishGuardHits: 0,
  workflowDraftsByScope: {},
  activeModule: 'sessions',
  workbenchTabs: [],
  activeWorkbenchTabId: undefined,
  tabOrder: [],
  moduleExplicit: false,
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
  ports: { items: [], updatedAt: 0 },
  terminal: { sessions: [] },
  terminalUnreadIds: {},
  terminalFocusedSide: 'primary',
  browser: emptyBrowser,
  browsersByTab: {},
  browserAnnotationsByTab: {},
  images: {},
  markdownImages: {},
};
