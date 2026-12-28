import type { DiffContentData, HostToWebview } from '@harness-deck/shared';
import { revalidateMarkdownImagesForDirs } from '../actions/chat.ts';
import { allocateRightPanelTabId, fileTabKeyFor } from '../actions/rightPanel.ts';
import {
  getLatestPanelDirRequestId,
  getMinValidPanelRequestId,
  getState,
  normalizePanelDirKey,
  set,
  setLatestPanelDirRequestId,
} from '../core.ts';
import type { OpenFileTab, RightPanelTabItem } from '../types.ts';

export type FilesHostMessage = Extract<
  HostToWebview,
  {
    type:
      | 'diffContent'
      | 'workspaceFilesListed'
      | 'workspaceContentSearched'
      | 'workspaceFilesChanged'
      | 'remoteStorages'
      | 'remoteStorageAuthProgress'
      | 'remoteFilesListed'
      | 'remoteFileActionDone'
      | 'fileSaved'
      | 'sourceControlDraftGenerated'
      | 'sourceControlLogResult'
      | 'sourceControlCommitDetail'
      | 'sourceControlStashDetail'
      | 'sourceControlCiLogsResult'
      | 'sourceControlPrReviewsResult';
  }
>;

export function handleFilesMessage(message: FilesHostMessage): void {
  const state = getState();
  switch (message.type) {
    case 'diffContent': {
      const payload = message.payload;
      const isFilePayload =
        (payload.kind === 'file' || payload.kind === 'cannotPreview') && !payload.beforeMediaDataUrl;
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
    case 'workspaceFilesListed': {
      const { requestId, dirPath, query, items, truncated, error } = message.payload;
      if (requestId <= getMinValidPanelRequestId()) return;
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
      const expectedId = getLatestPanelDirRequestId(key);
      if (expectedId !== undefined && requestId < expectedId) return;
      setLatestPanelDirRequestId(key, requestId);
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
      if (requestId <= getMinValidPanelRequestId()) return;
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
      const dirs = message.payload.dirs ?? [];
      set({
        panelFiles: {
          ...state.panelFiles,
          fsVersion: state.panelFiles.fsVersion + 1,
          changedDirs: dirs,
        },
      });
      revalidateMarkdownImagesForDirs(dirs, state.projects.currentPath);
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
      if (state.draftGeneratedResult && message.payload.requestId < state.draftGeneratedResult.requestId) {
        return;
      }
      set({ draftGeneratedResult: message.payload });
      return;
    case 'sourceControlLogResult':
      if (state.gitLogResult && message.payload.requestId < state.gitLogResult.requestId) {
        return;
      }
      set({ gitLogResult: message.payload });
      return;
    case 'sourceControlCommitDetail':
      if (state.gitCommitDetailResult && message.payload.requestId < state.gitCommitDetailResult.requestId) {
        return;
      }
      set({ gitCommitDetailResult: message.payload });
      return;
    case 'sourceControlStashDetail':
      set({ gitStashDetailResult: message.payload });
      return;
    case 'sourceControlCiLogsResult':
      set({ ciLogsResult: message.payload });
      return;
    case 'sourceControlPrReviewsResult':
      set({ prReviewsResult: message.payload });
      return;
  }
}
