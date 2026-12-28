import type { BrowserElementAnnotation, HostToWebview } from '@harness-deck/shared';
import { canonicalBrowserUrl } from '../../lib/browserAnnotations.ts';
import { persistBrowserAnnotations } from '../actions/browserAnnotations.ts';
import { allocateRightPanelTabId } from '../actions/rightPanel.ts';
import {
  clearTerminalBuffer,
  emitBrowserClipboard,
  emitBrowserConsoleCompletions,
  emitBrowserConsoleObject,
  emitBrowserDomChildren,
  emitBrowserElementScreenshot,
  emitBrowserFindInPage,
  emitBrowserFrame,
  emitBrowserInspect,
  emitBrowserNetworkBody,
  emitTerminalOutput,
  recordTerminalOutput,
} from '../channels.ts';
import { consumePendingTerminalCreates, getState, set } from '../core.ts';
import type { RightPanelTabItem } from '../types.ts';

export type TerminalBrowserHostMessage = Extract<
  HostToWebview,
  {
    type:
      | 'terminalState'
      | 'terminalOutput'
      | 'portsState'
      | 'browserState'
      | 'browserFrame'
      | 'browserInspectResult'
      | 'browserDomChildren'
      | 'browserNetworkBody'
      | 'browserClipboardData'
      | 'browserConsoleObject'
      | 'browserConsoleCompletions'
      | 'browserElementScreenshot'
      | 'browserFindInPageResult'
      | 'chromeRelay';
  }
>;

export function handleTerminalBrowserMessage(message: TerminalBrowserHostMessage): void {
  const state = getState();
  switch (message.type) {
    case 'terminalState': {
      const nextTerm = message.payload;
      const prevIds = new Set(state.terminal.sessions.map((s) => s.id));
      const addedSessions = nextTerm.sessions.filter((s) => !prevIds.has(s.id));
      let nextTabItems = state.rightPanelTabItems;
      if (addedSessions.length > 0) {
        const targetTabIds = consumePendingTerminalCreates(addedSessions.length);
        for (let i = 0; i < addedSessions.length; i += 1) {
          const added = addedSessions[i]!;
          const targetTabId = targetTabIds[i];
          if (targetTabId) {
            nextTabItems = nextTabItems.map((item) =>
              item.id === targetTabId ? { ...item, terminalSessionId: added.id } : item,
            );
          }
        }
      }
      const validIds = new Set(nextTerm.sessions.map((s) => s.id));
      for (const prevId of prevIds) {
        if (!validIds.has(prevId)) clearTerminalBuffer(prevId);
      }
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
      recordTerminalOutput(id, data, reset);
      if (!reset) {
        const visibleInTerminal =
          state.rightPanelOpen &&
          state.rightPanelTab === 'terminal' &&
          (state.terminal.activeId === id || state.terminalSplitId === id);
        if (!visibleInTerminal && !state.terminalUnreadIds[id] && data.trim().length > 0) {
          set({ terminalUnreadIds: { ...state.terminalUnreadIds, [id]: true } });
        }
      }
      emitTerminalOutput(message.payload);
      return;
    }
    case 'portsState':
      set({ ports: message.payload });
      return;
    case 'browserState': {
      const rawBrowser = message.payload;
      const activeBrowserTabId =
        state.rightPanelTab === 'browser' && state.rightPanelActiveTabId
          ? state.rightPanelActiveTabId
          : 'browser';
      const targetTabId = message.tabId ?? activeBrowserTabId;
      const prevBrowser = state.browsersByTab[targetTabId] ?? (targetTabId === activeBrowserTabId ? state.browser : undefined);
      const nextBrowser =
        rawBrowser.chromeRelay !== undefined || prevBrowser?.chromeRelay === undefined
          ? rawBrowser
          : { ...rawBrowser, chromeRelay: prevBrowser.chromeRelay };
      const prevUrl = prevBrowser?.url ?? '';
      const urlChanged =
        Boolean(prevUrl) &&
        prevUrl !== 'about:blank' &&
        Boolean(nextBrowser.url) &&
        nextBrowser.url !== 'about:blank' &&
        canonicalBrowserUrl(nextBrowser.url) !== canonicalBrowserUrl(prevUrl);
      const prevGen = prevBrowser?.pageGeneration ?? 0;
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

      const isActiveBrowserTab = !message.tabId || targetTabId === activeBrowserTabId;
      const shouldClearActive = isActiveBrowserTab && state.activeBrowserSelection !== undefined && pageInvalidated;
      const aiTriggeredBrowser =
        Boolean(nextBrowser.lastAiAction) && nextBrowser.lastAiAction?.at !== prevBrowser?.lastAiAction?.at;
      const hasTargetTab = state.rightPanelTabItems.some((item) => item.id === targetTabId);
      const shouldAddBrowserTab =
        aiTriggeredBrowser &&
        (message.tabId ? !hasTargetTab : !state.rightPanelTabItems.some((item) => item.kind === 'browser'));
      const createdBrowserItem: RightPanelTabItem | undefined = shouldAddBrowserTab
        ? {
            id: message.tabId && !hasTargetTab ? targetTabId : allocateRightPanelTabId(state.rightPanelTabItems, 'browser'),
            kind: 'browser',
          }
        : undefined;
      const nextRightPanelTabItems = createdBrowserItem ? [...state.rightPanelTabItems, createdBrowserItem] : undefined;
      const nextRightPanelTabs = nextRightPanelTabItems ? nextRightPanelTabItems.map((item) => item.kind) : undefined;
      const becomeActiveCreated = Boolean(createdBrowserItem && state.rightPanelTabItems.length === 0);
      const nextRightPanelTab = becomeActiveCreated ? ('browser' as const) : undefined;
      const nextRightPanelActiveTabId = becomeActiveCreated ? createdBrowserItem?.id : undefined;
      set({
        ...(isActiveBrowserTab || becomeActiveCreated ? { browser: nextBrowser } : {}),
        browsersByTab: { ...state.browsersByTab, [targetTabId]: nextBrowser },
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
    case 'browserFrame': {
      const activeBrowserTabId =
        state.rightPanelTab === 'browser' && state.rightPanelActiveTabId
          ? state.rightPanelActiveTabId
          : 'browser';
      emitBrowserFrame(message.payload, message.tabId ?? activeBrowserTabId);
      return;
    }
    case 'browserInspectResult':
      emitBrowserInspect(message.payload);
      return;
    case 'browserDomChildren':
      emitBrowserDomChildren(message.payload);
      return;
    case 'browserNetworkBody':
      emitBrowserNetworkBody(message.payload);
      return;
    case 'browserClipboardData':
      emitBrowserClipboard(message.payload.text);
      return;
    case 'browserConsoleObject':
      emitBrowserConsoleObject(message.payload);
      return;
    case 'browserConsoleCompletions':
      emitBrowserConsoleCompletions(message.payload);
      return;
    case 'browserElementScreenshot':
      emitBrowserElementScreenshot(message.payload);
      return;
    case 'browserFindInPageResult':
      emitBrowserFindInPage(message.payload);
      return;
    case 'chromeRelay': {
      const activeBrowserTabId =
        state.rightPanelTab === 'browser' && state.rightPanelActiveTabId
          ? state.rightPanelActiveTabId
          : 'browser';
      const nextBrowser = { ...state.browser, chromeRelay: message.payload };
      const existingTabBrowser = state.browsersByTab[activeBrowserTabId];
      set({
        browser: nextBrowser,
        browsersByTab: {
          ...state.browsersByTab,
          [activeBrowserTabId]: existingTabBrowser
            ? { ...existingTabBrowser, chromeRelay: message.payload }
            : nextBrowser,
        },
      });
      return;
    }
  }
}
