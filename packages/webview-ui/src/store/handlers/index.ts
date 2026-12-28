import type { HostToWebview } from '@harness-deck/shared';
import { handleChatMessage } from './chat.ts';
import { handleFilesMessage } from './files.ts';
import { handleSettingsWorkbenchMessage } from './settingsWorkbench.ts';
import { handleSnapshotMessage } from './snapshot.ts';
import { handleTerminalBrowserMessage } from './terminalBrowser.ts';

/** 应用一条 Host 消息。 */
export function applyHostMessage(message: HostToWebview): void {
  switch (message.type) {
    case 'snapshot':
    case 'runtimeStatus':
    case 'connection':
    case 'sessions':
    case 'tabs':
    case 'backends':
    case 'locale':
    case 'paneUpdate':
      handleSnapshotMessage(message);
      return;

    case 'session':
    case 'models':
    case 'interactions':
    case 'permissions':
    case 'workspace':
    case 'context':
    case 'commands':
    case 'fileCandidates':
    case 'items':
    case 'toast':
    case 'focusComposer':
    case 'attachImages':
    case 'restoreDraft':
    case 'imageData':
    case 'markdownImageData':
    case 'diffOpened':
    case 'navigateToSession':
    case 'sessionCheckpoints':
      handleChatMessage(message);
      return;

    case 'diffContent':
    case 'workspaceFilesListed':
    case 'workspaceContentSearched':
    case 'workspaceFilesChanged':
    case 'remoteStorages':
    case 'remoteStorageAuthProgress':
    case 'remoteFilesListed':
    case 'remoteFileActionDone':
    case 'fileSaved':
    case 'sourceControlDraftGenerated':
    case 'sourceControlLogResult':
    case 'sourceControlCommitDetail':
    case 'sourceControlStashDetail':
    case 'sourceControlCiLogsResult':
    case 'sourceControlPrReviewsResult':
      handleFilesMessage(message);
      return;

    case 'terminalState':
    case 'terminalOutput':
    case 'portsState':
    case 'browserState':
    case 'browserFrame':
    case 'browserInspectResult':
    case 'browserDomChildren':
    case 'browserNetworkBody':
    case 'browserClipboardData':
    case 'browserConsoleObject':
    case 'browserConsoleCompletions':
    case 'browserElementScreenshot':
    case 'browserFindInPageResult':
    case 'chromeRelay':
      handleTerminalBrowserMessage(message);
      return;

    case 'providers':
    case 'accounts':
    case 'accountLoginProgress':
    case 'accountsExported':
    case 'extensions':
    case 'providerModelsFetched':
    case 'routingGroupTested':
    case 'privacyMaskingPreviewed':
    case 'usageSummaryFetched':
    case 'usageCsvExported':
    case 'configSyncDone':
    case 'sessionRelocationPreviewed':
    case 'sessionRelocationDone':
    case 'quotaFetched':
    case 'appearance':
    case 'preferences':
    case 'projects':
    case 'workbench':
    case 'subSessions':
    case 'switchWorkbenchModule':
    case 'markdownPreview':
    case 'artifactPreview':
    case 'skillMarketDetail':
    case 'mcpMarketDetail':
    case 'circle':
    case 'remote':
    case 'taskFilesPicked':
    case 'backendModelsFetched':
    case 'cliStatus':
    case 'worktreeRemoveBlocked':
    case 'pluginActionResult':
    case 'pluginDirPicked':
    case 'memory':
    case 'orchestrationBriefing':
      handleSettingsWorkbenchMessage(message);
      return;

    default: {
      const _exhaustive: never = message;
      void _exhaustive;
    }
  }
}
