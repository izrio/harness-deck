import type { HostToWebview, WorkbenchModule } from '@harness-deck/shared';
import { WORKBENCH_MODULES } from '@harness-deck/shared/limits';
import { loadState } from '../../vscode.ts';
import { reconcileSplitState } from '../actions/chat.ts';
import {
  buildRightPanelTabItems,
  normalizeRightPanelTabs,
  VALID_RIGHT_PANEL_TABS,
} from '../actions/rightPanel.ts';
import { computeWorkspaceBucketSwap, getState, set } from '../core.ts';
import { persistActiveBackend } from '../initialState.ts';

export type SnapshotHostMessage = Extract<
  HostToWebview,
  {
    type:
      | 'snapshot'
      | 'runtimeStatus'
      | 'connection'
      | 'sessions'
      | 'tabs'
      | 'backends'
      | 'locale'
      | 'paneUpdate';
  }
>;

export function handleSnapshotMessage(message: SnapshotHostMessage): void {
  const state = getState();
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
        } else if (savedMod && (WORKBENCH_MODULES as readonly string[]).includes(savedMod)) {
          resolvedModule = savedMod;
        } else {
          resolvedModule = p.workbench !== undefined ? 'overview' : 'sessions';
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
        ...(p.subSessions ? { subSessions: p.subSessions } : {}),
        ...(p.remote !== undefined ? { remote: p.remote } : {}),
        ...(p.remoteStorages ? { remoteStorages: p.remoteStorages } : {}),
        ...(p.terminal ? { terminal: p.terminal } : {}),
        ...(p.browser
          ? {
              browser: p.browser,
              browsersByTab: {
                ...state.browsersByTab,
                [resolvedRightPanelTab === 'browser' && resolvedRightPanelActiveTabId
                  ? resolvedRightPanelActiveTabId
                  : 'browser']: p.browser,
              },
            }
          : {}),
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
    case 'locale':
      set({ locale: message.payload });
      return;
    case 'paneUpdate':
      set({
        paneSnapshots: {
          ...state.paneSnapshots,
          [message.payload.tabKey]: message.payload,
        },
      });
      return;
  }
}
