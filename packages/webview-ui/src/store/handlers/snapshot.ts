import type { HostToWebview, WorkbenchModule } from '@harness-deck/shared';
import { WORKBENCH_MODULES } from '@harness-deck/shared/limits';
import { loadState } from '../../vscode.ts';
import { reconcileSplitState } from '../actions/chat.ts';
import {
  buildRightPanelTabItems,
  normalizeRightPanelTabs,
  VALID_RIGHT_PANEL_TABS,
} from '../actions/rightPanel.ts';
import {
  allocateWorkbenchTabId,
  isWorkbenchTabModule,
  mergeTabOrder,
  normalizeWorkbenchTabs,
} from '../actions/workbench.ts';
import { computeWorkflowDraftScopePatch } from '../actions/workflowDraft.ts';
import {
  clearPendingTerminalCreates,
  computeWorkspaceBucketSwap,
  getLedger,
  getState,
  recordVanishGuardHit,
  set,
} from '../core.ts';
import { persistActiveBackend } from '../initialState.ts';
import type { WorkbenchTabItem } from '../types.ts';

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
      let resolvedWorkbenchTabs: readonly WorkbenchTabItem[] = state.workbenchTabs;
      let resolvedActiveWorkbenchTabId = state.activeWorkbenchTabId;
      let resolvedTabOrder: readonly string[] = state.tabOrder;
      let resolvedRightPanelOpen = state.rightPanelOpen;
      let resolvedRightPanelTabs = state.rightPanelTabs;
      let resolvedRightPanelTabItems = state.rightPanelTabItems;
      let resolvedRightPanelTab = state.rightPanelTab;
      let resolvedRightPanelActiveTabId = state.rightPanelActiveTabId;
      let resolvedRightPanelWidth = state.rightPanelWidth;
      if (!state.moduleExplicit) {
        let savedMod: WorkbenchModule | undefined;
        try {
          const persisted = loadState();
          savedMod = persisted.activeModule;
          if (Array.isArray(persisted.workbenchTabs)) {
            resolvedWorkbenchTabs = normalizeWorkbenchTabs(persisted.workbenchTabs);
          }
          if (typeof persisted.activeWorkbenchTabId === 'string') {
            resolvedActiveWorkbenchTabId = persisted.activeWorkbenchTabId;
          }
          if (Array.isArray(persisted.tabOrder)) {
            resolvedTabOrder = persisted.tabOrder.filter((k): k is string => typeof k === 'string');
          }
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
      if (isWorkbenchTabModule(resolvedModule)) {
        const matchedActive = resolvedActiveWorkbenchTabId
          ? resolvedWorkbenchTabs.find(
              (item) => item.id === resolvedActiveWorkbenchTabId && item.module === resolvedModule,
            )
          : undefined;
        const matchedAny =
          matchedActive ?? resolvedWorkbenchTabs.find((item) => item.module === resolvedModule);
        if (matchedAny) {
          resolvedActiveWorkbenchTabId = matchedAny.id;
        } else {
          const created: WorkbenchTabItem = {
            id: allocateWorkbenchTabId(resolvedWorkbenchTabs, resolvedModule),
            module: resolvedModule,
          };
          resolvedWorkbenchTabs = [...resolvedWorkbenchTabs, created];
          resolvedActiveWorkbenchTabId = created.id;
        }
      } else {
        resolvedActiveWorkbenchTabId = undefined;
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
      resolvedTabOrder = mergeTabOrder(
        nextTabs.items.map((t) => t.key),
        resolvedWorkbenchTabs.map((t) => t.id),
        resolvedTabOrder,
      );
      const reconciledSplit = reconcileSplitState(nextTabs, state.splitLayout, state.splitSlots, state.paneSnapshots);
      const workspaceSwap = computeWorkspaceBucketSwap(p.projects ?? state.projects, nextTabs, p.session);
      const draftScopePatch = computeWorkflowDraftScopePatch(state, {
        backendId: resolvedBackends.active,
        sessionId: p.session.id,
        tabKey: nextTabs.active,
      });
      const nextSessionKey = p.session.id ?? '';
      const reconcileReason = state.ready && state.sessionKey === nextSessionKey ? 'sync' : 'switch';
      const ledger = getLedger();
      const reconciled = ledger.reconcileSnapshot({
        sessionKey: nextSessionKey,
        prevSessionKey: state.sessionKey,
        prevItems: state.items,
        incomingItems: p.items,
        reason: reconcileReason,
        snapshotAt: p.snapshotAt,
      });
      const guard = ledger.checkVanishGuard({
        sessionKey: nextSessionKey,
        prevSessionKey: state.sessionKey,
        prevItems: state.items,
        nextItems: reconciled.items,
        reason: reconcileReason,
      });
      let nextItems = reconciled.items;
      let nextVanishGuardHits: number | undefined;
      if (guard.triggered) {
        nextVanishGuardHits = recordVanishGuardHit(guard.vanishedIds);
        console.warn('[Halo VanishGuard]', {
          source: 'snapshot',
          sessionKey: nextSessionKey,
          reason: reconcileReason,
          vanishedIds: guard.vanishedIds,
          totalHits: nextVanishGuardHits,
        });
        nextItems = guard.healedItems;
      }
      set({
        ...(p.hostKind ? { hostKind: p.hostKind } : {}),
        ...(p.clientSurface ? { clientSurface: p.clientSurface } : {}),
        ...(p.clientScope ? { clientScope: p.clientScope } : {}),
        ready: true,
        runtime: p.runtime,
        connection: p.connection,
        sessions: p.sessions,
        tabs: nextTabs,
        workbenchTabs: resolvedWorkbenchTabs,
        activeWorkbenchTabId: resolvedActiveWorkbenchTabId,
        tabOrder: resolvedTabOrder,
        splitSlots: reconciledSplit.splitSlots,
        splitSlotKeys: reconciledSplit.splitSlotKeys,
        paneSnapshots: reconciledSplit.paneSnapshots,
        backends: resolvedBackends,
        session: p.session,
        sessionKey: nextSessionKey,
        items: nextItems,
        ...(nextVanishGuardHits !== undefined ? { vanishGuardHits: nextVanishGuardHits } : {}),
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
        ...(p.memory !== undefined ? { memory: p.memory } : {}),
        ...(p.orchestrationBriefing !== undefined ? { orchestrationBriefing: p.orchestrationBriefing } : {}),
        ...draftScopePatch,
        ...(p.remote !== undefined ? { remote: p.remote } : {}),
        ...(p.remoteStorages ? { remoteStorages: p.remoteStorages } : {}),
        ...(p.terminal ? { terminal: p.terminal } : {}),
        ...(p.ports ? { ports: p.ports } : {}),
        ...(p.cliStatus ? { cliStatus: p.cliStatus } : {}),
        ...(p.circle ? { circle: p.circle } : {}),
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
      if (message.payload === 'idle') {
        clearPendingTerminalCreates();
      }
      set({ connection: message.payload });
      return;
    case 'sessions':
      set({ sessions: message.payload });
      return;
    case 'tabs': {
      const reconciled = reconcileSplitState(message.payload, state.splitLayout, state.splitSlots, state.paneSnapshots);
      const workspaceSwap = computeWorkspaceBucketSwap(state.projects, message.payload, state.session);
      const activeTabItem = message.payload.items.find((item) => item.key === message.payload.active);
      const draftScopePatch = computeWorkflowDraftScopePatch(state, {
        backendId: activeTabItem?.backendId ?? state.backends.active,
        sessionId: activeTabItem ? activeTabItem.sessionId : state.session.id,
        tabKey: message.payload.active,
      });
      const nextOrder = mergeTabOrder(
        message.payload.items.map((t) => t.key),
        state.workbenchTabs.map((t) => t.id),
        state.tabOrder,
      );
      set({
        tabs: message.payload,
        tabOrder: nextOrder,
        splitSlots: reconciled.splitSlots,
        splitSlotKeys: reconciled.splitSlotKeys,
        paneSnapshots: reconciled.paneSnapshots,
        ...draftScopePatch,
        ...(workspaceSwap ?? {}),
      });
      return;
    }
    case 'backends': {
      persistActiveBackend(message.payload);
      const draftScopePatch = computeWorkflowDraftScopePatch(state, {
        backendId: message.payload.active,
        sessionId: state.session.id,
        tabKey: state.tabs.active,
      });
      set({ backends: message.payload, ...draftScopePatch });
      return;
    }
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
