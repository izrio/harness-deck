import type { HostToWebview } from '@harness-deck/shared';
import { setActiveModule } from '../actions/workbench.ts';
import { computeWorkspaceBucketSwap, getMinValidAccountsExportRequestId, getState, set } from '../core.ts';
import type { QuotaFetchResult } from '../types.ts';

const MAX_QUOTA_RESULTS = 16;

export type SettingsWorkbenchHostMessage = Extract<
  HostToWebview,
  {
    type:
      | 'providers'
      | 'accounts'
      | 'accountLoginProgress'
      | 'accountsExported'
      | 'extensions'
      | 'providerModelsFetched'
      | 'routingGroupTested'
      | 'privacyMaskingPreviewed'
      | 'usageSummaryFetched'
      | 'usageCsvExported'
      | 'configSyncDone'
      | 'sessionRelocationPreviewed'
      | 'sessionRelocationDone'
      | 'quotaFetched'
      | 'appearance'
      | 'preferences'
      | 'projects'
      | 'workbench'
      | 'subSessions'
      | 'switchWorkbenchModule'
      | 'markdownPreview'
      | 'artifactPreview'
      | 'skillMarketDetail'
      | 'mcpMarketDetail'
      | 'circle'
      | 'remote'
      | 'taskFilesPicked'
      | 'backendModelsFetched'
      | 'cliStatus'
      | 'worktreeRemoveBlocked'
      | 'pluginActionResult'
      | 'pluginDirPicked'
      | 'memory'
      | 'orchestrationBriefing';
  }
>;

export function handleSettingsWorkbenchMessage(message: SettingsWorkbenchHostMessage): void {
  const state = getState();
  switch (message.type) {
    case 'providers':
      set({
        providers: message.payload,
        ...(state.routingGroupTestResult &&
        !message.payload.routingGroups?.some((g) => g.id === state.routingGroupTestResult?.groupId)
          ? { routingGroupTestResult: undefined }
          : {}),
      });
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
      if (message.payload.requestId < getMinValidAccountsExportRequestId()) {
        return;
      }
      if (
        state.accountsExportResult &&
        message.payload.requestId < state.accountsExportResult.requestId
      ) {
        return;
      }
      set({ accountsExportResult: message.payload });
      return;
    case 'extensions':
      set({ extensions: message.payload });
      return;
    case 'providerModelsFetched':
      if (state.providerFetchResult && message.payload.requestId < state.providerFetchResult.requestId) {
        return;
      }
      set({ providerFetchResult: message.payload });
      return;
    case 'routingGroupTested':
      if (
        state.routingGroupTestResult &&
        message.payload.requestId < state.routingGroupTestResult.requestId
      ) {
        return;
      }
      set({ routingGroupTestResult: message.payload });
      return;
    case 'privacyMaskingPreviewed':
      if (
        state.privacyPreviewResult &&
        message.payload.requestId < state.privacyPreviewResult.requestId
      ) {
        return;
      }
      set({ privacyPreviewResult: message.payload });
      return;
    case 'usageSummaryFetched':
      if (state.usageSummaryResult && message.payload.requestId < state.usageSummaryResult.requestId) {
        return;
      }
      set({
        usageSummaryResult: message.payload,
        providers: {
          ...state.providers,
          usageSummary: message.payload.summary,
        },
      });
      return;
    case 'usageCsvExported':
      set({ usageCsvExportResult: message.payload });
      return;
    case 'configSyncDone':
      set({
        configSyncResult: message.payload,
        ...(message.payload.config
          ? { providers: { ...state.providers, configSync: message.payload.config } }
          : {}),
      });
      return;
    case 'sessionRelocationPreviewed':
      set({ sessionRelocationPreview: message.payload });
      return;
    case 'sessionRelocationDone':
      set({ sessionRelocationResult: message.payload });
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
    case 'subSessions':
      set({ subSessions: message.payload });
      return;
    case 'switchWorkbenchModule':
      setActiveModule(message.payload.module);
      return;
    case 'markdownPreview':
      if (state.markdownPreview?.path === message.payload.path) {
        set({ markdownPreview: message.payload });
      }
      return;
    case 'artifactPreview':
      if (state.artifactPreview && message.payload.requestId < state.artifactPreview.requestId) {
        return;
      }
      set({ artifactPreview: message.payload });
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
    case 'circle':
      set({ circle: message.payload });
      return;
    case 'remote':
      set({ remote: message.payload });
      return;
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
    case 'cliStatus':
      set({ cliStatus: message.payload });
      return;
    case 'worktreeRemoveBlocked':
      set({
        worktreeRemoveBlocked: {
          ...message.payload,
          n: (state.worktreeRemoveBlocked?.n ?? 0) + 1,
        },
      });
      return;
    case 'pluginActionResult':
      set({
        pluginActionResult: {
          ...message.payload,
          n: (state.pluginActionResult?.n ?? 0) + 1,
        },
      });
      return;
    case 'pluginDirPicked':
      set({
        pickedPluginDir: {
          ...(message.payload.dirPath ? { dirPath: message.payload.dirPath } : {}),
          n: (state.pickedPluginDir?.n ?? 0) + 1,
        },
      });
      return;
    case 'memory':
      set({ memory: message.payload });
      return;
    case 'orchestrationBriefing':
      set({ orchestrationBriefing: message.payload });
      return;
  }
}
