import type { DiffContentData } from '@harness-deck/shared';
import { postToHost, saveState } from '../../vscode.ts';
import { clearBrowserFrameForTab } from '../channels.ts';
import {
  allocatePanelRequestId,
  enqueuePendingTerminalCreate,
  getPendingTerminalCreates,
  getState,
  invalidatePanelRequests,
  normalizePanelDirKey,
  set,
  setLatestPanelDirRequestId,
} from '../core.ts';
import { emptyBrowser } from '../initialState.ts';
import type { FileReviewNote, OpenFileTab, RightPanelTab, RightPanelTabItem } from '../types.ts';

export const VALID_RIGHT_PANEL_TABS: ReadonlySet<RightPanelTab> = new Set([
  'files',
  'git',
  'terminal',
  'browser',
  'canvas',
]);

export function allocateRightPanelTabId(existing: readonly RightPanelTabItem[], kind: RightPanelTab): string {
  const used = new Set(existing.map((item) => item.id));
  if (!used.has(kind)) return kind;
  let seq = 2;
  while (used.has(`${kind}-${seq}`)) seq += 1;
  return `${kind}-${seq}`;
}

export function buildRightPanelTabItems(kinds: readonly RightPanelTab[]): readonly RightPanelTabItem[] {
  const items: RightPanelTabItem[] = [];
  for (const kind of kinds) {
    items.push({ id: allocateRightPanelTabId(items, kind), kind });
  }
  return items;
}

export function normalizeRightPanelTabs(raw: readonly string[] | undefined): readonly RightPanelTab[] {
  if (!Array.isArray(raw)) return [];
  const out: RightPanelTab[] = [];
  for (const item of raw) {
    if (VALID_RIGHT_PANEL_TABS.has(item as RightPanelTab)) {
      out.push(item as RightPanelTab);
    }
  }
  return out;
}

export function spawnTerminalForRightPanelTab(tabId: string, cwd?: string): void {
  const state = getState();
  const isReadOnly = state.clientSurface === 'mobile-web' && state.clientScope === 'read-only';
  if (isReadOnly) return;
  enqueuePendingTerminalCreate(tabId);
  postToHost({
    type: 'terminalCreate',
    payload: cwd ? { cwd } : {},
  });
}

export function ensureTerminalStartedForTab(tabId?: string): void {
  const state = getState();
  if (state.terminal.sessions.length > 0 || getPendingTerminalCreates() > 0) return;
  spawnTerminalForRightPanelTab(tabId ?? state.rightPanelActiveTabId ?? 'terminal');
}

export function setRightPanelOpen(open: boolean, tab?: RightPanelTab): void {
  const state = getState();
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
  setRightPanelOpen(!getState().rightPanelOpen);
}

/** 新增一个右侧面板标签实例（支持同类多开，新开终端标签时立即启动终端无需二次点击）。 */
export function addRightPanelTab(
  kind: RightPanelTab,
  options?: { readonly skipAutoCreate?: boolean; readonly cwd?: string },
): RightPanelTabItem {
  const state = getState();
  const created: RightPanelTabItem = {
    id: allocateRightPanelTabId(state.rightPanelTabItems, kind),
    kind,
  };
  const nextItems = [...state.rightPanelTabItems, created];
  const nextTabs = nextItems.map((item) => item.kind);
  const browserPatch =
    kind === 'browser'
      ? {
          browser:
            created.id === 'browser' && state.browsersByTab.browser
              ? state.browsersByTab.browser
              : { ...emptyBrowser, aiEnabled: state.browser.aiEnabled },
          browsersByTab: {
            ...state.browsersByTab,
            [created.id]:
              created.id === 'browser' && state.browsersByTab.browser
                ? state.browsersByTab.browser
                : { ...emptyBrowser, aiEnabled: state.browser.aiEnabled },
          },
        }
      : {};
  set({
    rightPanelTabs: nextTabs,
    rightPanelTabItems: nextItems,
    rightPanelTab: kind,
    rightPanelActiveTabId: created.id,
    rightPanelOpen: true,
    rightPanelExplicit: true,
    settingsOpen: false,
    ...browserPatch,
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
  } else if (kind === 'browser') {
    postToHost({ type: 'browserSelectTab', payload: { tabId: created.id } });
  }
  return created;
}

/** 激活指定 ID 的右侧面板标签页。 */
export function selectRightPanelTabId(id: string): void {
  const state = getState();
  const found = state.rightPanelTabItems.find((item) => item.id === id);
  if (!found) return;
  const browserPatch =
    found.kind === 'browser'
      ? {
          browser: state.browsersByTab[found.id] ?? { ...emptyBrowser, aiEnabled: state.browser.aiEnabled },
        }
      : {};
  set({
    rightPanelActiveTabId: found.id,
    rightPanelTab: found.kind,
    rightPanelOpen: true,
    rightPanelExplicit: true,
    settingsOpen: false,
    ...browserPatch,
  });
  if (
    found.kind === 'terminal' &&
    found.terminalSessionId &&
    state.terminal.sessions.some((s) => s.id === found.terminalSessionId) &&
    state.terminal.activeId !== found.terminalSessionId
  ) {
    postToHost({ type: 'terminalSelect', payload: { id: found.terminalSessionId } });
  } else if (found.kind === 'browser') {
    postToHost({ type: 'browserSelectTab', payload: { tabId: found.id } });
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
  const state = getState();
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
  const state = getState();
  let idx = state.rightPanelTabItems.findIndex((item) => item.id === idOrKind);
  if (idx < 0) {
    idx = state.rightPanelTabItems.findIndex((item) => item.kind === idOrKind);
  }
  if (idx < 0) return;
  const target = state.rightPanelTabItems[idx]!;
  const nextItems = state.rightPanelTabItems.filter((item) => item.id !== target.id);
  const nextTabs = nextItems.map((item) => item.kind);
  const closingActive = state.rightPanelActiveTabId === target.id;
  const fallback = closingActive
    ? nextItems[Math.min(idx, nextItems.length - 1)]
    : nextItems.find((item) => item.id === state.rightPanelActiveTabId) ?? nextItems[0];
  const nextActiveId = fallback?.id;
  const nextActiveKind = fallback?.kind ?? state.rightPanelTab;
  let browserClosePatch: Partial<Pick<ReturnType<typeof getState>, 'browser' | 'browsersByTab'>> = {};
  if (target.kind === 'browser') {
    const { [target.id]: _removed, ...restBrowsers } = state.browsersByTab;
    clearBrowserFrameForTab(target.id);
    const nextBrowserState =
      fallback?.kind === 'browser'
        ? (restBrowsers[fallback.id] ?? { ...emptyBrowser, aiEnabled: state.browser.aiEnabled })
        : { ...emptyBrowser, aiEnabled: state.browser.aiEnabled };
    browserClosePatch = {
      browsersByTab: restBrowsers,
      browser: nextBrowserState,
    };
  }
  set({
    rightPanelTabs: nextTabs,
    rightPanelTabItems: nextItems,
    rightPanelTab: nextActiveKind,
    rightPanelActiveTabId: nextActiveId,
    rightPanelExplicit: true,
    ...browserClosePatch,
  });
  if (target.kind === 'browser') {
    postToHost({ type: 'browserCloseTab', payload: { tabId: target.id } });
    if (typeof window !== 'undefined') {
      const desktopBrowser = (
        window as unknown as { harnessDeckDesktop?: { browser?: { destroy?: (tabId?: string) => Promise<void> } } }
      ).harnessDeckDesktop?.browser;
      void desktopBrowser?.destroy?.(target.id)?.catch(() => undefined);
    }
    if (fallback?.kind === 'browser') {
      postToHost({ type: 'browserSelectTab', payload: { tabId: fallback.id } });
    }
  }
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
  const state = getState();
  invalidatePanelRequests();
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
  const state = getState();
  const key = normalizePanelDirKey(dirPath);
  const requestId = allocatePanelRequestId();
  setLatestPanelDirRequestId(key, requestId);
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
  const state = getState();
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
  const requestId = allocatePanelRequestId();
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
  const state = getState();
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
  const requestId = allocatePanelRequestId();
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
  const state = getState();
  const requestId = allocatePanelRequestId();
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
  const state = getState();
  const clearDiff = state.diffContent?.kind === 'file' || state.diffContent?.kind === 'cannotPreview';
  set({
    openFileTabs: [],
    activeFileTabKey: undefined,
    ...(clearDiff ? { diffContent: undefined } : {}),
  });
}

export function selectFileTab(key: string): void {
  const found = getState().openFileTabs.find((tab) => tab.key === key);
  if (!found) return;
  set({ activeFileTabKey: key, diffContent: found.data });
}

export function pinFileTab(key: string): void {
  const next = getState().openFileTabs.map((tab) => (tab.key === key ? { ...tab, pinned: true } : tab));
  set({ openFileTabs: next });
}

export function closeFileTab(key: string): void {
  const state = getState();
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
  const target = getState().openFileTabs.find((tab) => tab.key === key);
  if (!target) return;
  set({ openFileTabs: [target], activeFileTabKey: target.key, diffContent: target.data });
}

export function updateFileTabDraft(key: string, draft: string): void {
  const state = getState();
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
  const state = getState();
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
    fileReviews: getState().fileReviews.map((note) => (note.id === id ? { ...note, comment: trimmed } : note)),
  });
}

export function removeFileReviewNote(id: string): void {
  set({ fileReviews: getState().fileReviews.filter((note) => note.id !== id) });
}

export function clearFileReviewNotes(): void {
  set({ fileReviews: [] });
}

export function setTerminalSplit(id?: string): void {
  const state = getState();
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
  const state = getState();
  if (!state.terminalUnreadIds[id]) return;
  const next = { ...state.terminalUnreadIds };
  delete next[id];
  set({ terminalUnreadIds: next });
}
