import { useSyncExternalStore } from 'react';
import type { DiffContentData, ProjectsState, SessionHeader, TabsState } from '@harness-deck/shared';
import { resetChannelsForTests } from './channels.ts';
import { createEmptyPanelFiles, initialState } from './initialState.ts';
import type { FileReviewNote, MarkdownImageEntry, OpenFileTab, PanelFilesState, ViewState } from './types.ts';

interface WorkspaceScopedBucket {
  readonly openFileTabs: readonly OpenFileTab[];
  readonly activeFileTabKey?: string;
  readonly diffContent?: DiffContentData;
  readonly fileReviews: readonly FileReviewNote[];
  readonly panelFiles: PanelFilesState;
  readonly markdownImages: Readonly<Record<string, MarkdownImageEntry>>;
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

let state: ViewState = initialState;
const listeners = new Set<() => void>();

let activeWorkspaceBucketKey = '__default__';
const workspaceBuckets = new Map<string, WorkspaceScopedBucket>();

const PENDING_TERMINAL_CREATE_TTL_MS = 10_000;
interface PendingTerminalCreateEntry {
  readonly tabId: string;
  readonly createdAt: number;
}
const pendingTerminalTabQueue: PendingTerminalCreateEntry[] = [];

function pruneExpiredPendingTerminalCreates(now = Date.now()): void {
  while (
    pendingTerminalTabQueue.length > 0 &&
    now - pendingTerminalTabQueue[0]!.createdAt > PENDING_TERMINAL_CREATE_TTL_MS
  ) {
    pendingTerminalTabQueue.shift();
  }
}

let toastId = 0;
let nextPanelSearchId = 1_000_000;
let minValidPanelRequestId = 0;
let minValidAccountsExportRequestId = 0;
const latestPanelDirRequestIds = new Map<string, number>();
const revalidatingMarkdownImages = new Set<string>();

export function isMarkdownImageRevalidating(key: string): boolean {
  return revalidatingMarkdownImages.has(key);
}

export function markMarkdownImageRevalidating(key: string): void {
  revalidatingMarkdownImages.add(key);
}

export function clearMarkdownImageRevalidation(key?: string): void {
  if (key === undefined) {
    revalidatingMarkdownImages.clear();
  } else {
    revalidatingMarkdownImages.delete(key);
  }
}

export function normalizePanelDirKey(dirPath: string): string {
  return dirPath.replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '');
}

export function nextToastId(): number {
  return ++toastId;
}

export function allocatePanelRequestId(): number {
  return ++nextPanelSearchId;
}

export function getMinValidPanelRequestId(): number {
  return minValidPanelRequestId;
}

export function getMinValidAccountsExportRequestId(): number {
  return minValidAccountsExportRequestId;
}

export function setMinValidAccountsExportRequestId(requestId: number): void {
  minValidAccountsExportRequestId = Math.max(minValidAccountsExportRequestId, requestId);
}

export function invalidatePanelRequests(): void {
  minValidPanelRequestId = nextPanelSearchId;
  latestPanelDirRequestIds.clear();
}

export function getLatestPanelDirRequestId(key: string): number | undefined {
  return latestPanelDirRequestIds.get(key);
}

export function setLatestPanelDirRequestId(key: string, requestId: number): void {
  latestPanelDirRequestIds.set(key, requestId);
}

export function getPendingTerminalCreates(now = Date.now()): number {
  pruneExpiredPendingTerminalCreates(now);
  return pendingTerminalTabQueue.length;
}

export function enqueuePendingTerminalCreate(tabId: string, now = Date.now()): void {
  pruneExpiredPendingTerminalCreates(now);
  pendingTerminalTabQueue.push({ tabId, createdAt: now });
}

export function consumePendingTerminalCreates(
  addedCount: number,
  now = Date.now(),
): readonly (string | undefined)[] {
  pruneExpiredPendingTerminalCreates(now);
  const targets: (string | undefined)[] = [];
  for (let i = 0; i < addedCount; i += 1) {
    targets.push(pendingTerminalTabQueue.shift()?.tabId);
  }
  return targets;
}

export function clearPendingTerminalCreates(): void {
  pendingTerminalTabQueue.length = 0;
}

export function computeWorkspaceBucketSwap(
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
  revalidatingMarkdownImages.clear();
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

export function matchesActiveSessionScope(meta: {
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

export function set(next: Partial<ViewState>): void {
  // 读屏按 <html lang> 选发音：界面语言变了要跟着改
  if (next.locale && next.locale !== state.locale && typeof document !== 'undefined') {
    document.documentElement.lang = next.locale === 'zh' ? 'zh-CN' : 'en';
  }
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

/** 仅供测试：恢复初始状态。 */
export function resetStoreForTests(): void {
  clearPendingTerminalCreates();
  activeWorkspaceBucketKey = '__default__';
  workspaceBuckets.clear();
  state = initialState;
  minValidPanelRequestId = 0;
  minValidAccountsExportRequestId = 0;
  latestPanelDirRequestIds.clear();
  revalidatingMarkdownImages.clear();
  resetChannelsForTests();
}
