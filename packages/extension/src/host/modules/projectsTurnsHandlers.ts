import { basename, isAbsolute, relative } from 'node:path';
import {
  deriveTurns,
  type ClientSurface,
  type HostSnapshot,
  type HostToWebview,
  type RecentProject,
  type TabsState,
  type WebviewToHost,
} from '@harness-deck/shared';
import { DSH_PROFILE } from '../../backend/profiles.ts';
import type { BackendProfile, RunningBackend } from '../../backend/types.ts';
import { restoreTurnCheckpoint } from '../../git/CheckpointManager.ts';
import type { WorkbenchHub } from '../../hub/WorkbenchHub.ts';
import { t } from '../../i18n.ts';
import {
  EMPTY_WORKTREE_CONFIG,
  createProjectWorktree,
  normalizeProjectPath,
  parseProjectConfigs,
  removeProjectWorktree,
  removeRecentProjectFromList,
  updateProjectConfigsMap,
} from '../../projects/ProjectService.ts';
import type { UnifiedTabsModel } from '../../vm/UnifiedTabs.ts';
import { buildContextHandoffPrompt } from '../../vm/handoff.ts';
import type { Workbench } from '../../vm/workbench.ts';
import type { HostPlatform } from '../HostPlatform.ts';

export interface ProjectManagedEntry {
  readonly backend: RunningBackend;
  workspacePath: string;
}

export interface ProjectsTurnsHandlersDeps {
  readonly platform: HostPlatform;
  readonly post: (message: HostToWebview) => void;
  readonly log: (line: string) => void;
  readonly recentProjectsKey: string;
  readonly folderKey: string;
  readonly mobileAwareWorkbench: Workbench;
  readonly unifiedTabs: UnifiedTabsModel;
  readonly splitTabKeys: Set<string>;
  readonly getClientSurface: () => ClientSurface | undefined;
  readonly getWorkspacePath: () => string;
  readonly setWorkspacePath: (next: string) => void;
  readonly getWorkspaceFolders: () => readonly { readonly path: string; readonly name: string }[];
  readonly getProfiles: () => readonly BackendProfile[];
  readonly getActive: () => ProjectManagedEntry | undefined;
  readonly setActive: (entry: ProjectManagedEntry | undefined) => void;
  readonly getTargetBackendId: () => string;
  readonly setTargetBackendId: (id: string) => void;
  readonly worktreeBackends: Map<string, ProjectManagedEntry>;
  readonly worktreePoolKey: (backendId: string, cwd: string) => string;
  readonly createPooledEntry: (poolKey: string, profile: BackendProfile, cwd: string) => ProjectManagedEntry;
  readonly findManagedForTab: (tab: UnifiedTabsModel['items'][number]) => ProjectManagedEntry | undefined;
  readonly isBackendRunningTurn: (entry: ProjectManagedEntry) => boolean;
  readonly readRecentProjects: () => readonly RecentProject[];
  readonly saveRecentProjectPath: (projectPath: string) => Promise<void>;
  readonly writeSetting: (section: string | undefined, key: string, value: unknown) => Promise<void>;
  readonly getHub: () => WorkbenchHub | undefined;
  readonly pushProjects: () => void;
  readonly pushUnifiedTabs: (force?: boolean) => void;
  readonly buildUnifiedTabsState: () => TabsState;
  readonly emitPaneUpdateForTab: (tab: UnifiedTabsModel['items'][number]) => void;
  readonly switchWorkspace: (nextPath: string) => Promise<void>;
  readonly switchBackend: (id: string) => Promise<void>;
  readonly openNewTabInActive: () => Promise<void>;
  readonly startIfNeeded: () => void;
  readonly ensureUnifiedTabsRestored: (entry: ProjectManagedEntry | undefined) => void;
  readonly withSuppressedTabSync: (fn: () => Promise<void>) => Promise<void>;
  readonly enqueueBackendTransition: (task: () => Promise<void>) => Promise<void>;
  readonly stopAndDeleteWorktreeBackendsForPath: (target: string) => Promise<void>;
  readonly activateBackend: (id: string) => Promise<void>;
  readonly updateStatusBar: () => void;
  readonly isAnyClientVisible: () => boolean;
  readonly withUnifiedTabs: (snapshot: HostSnapshot) => HostSnapshot;
  readonly setLastPostedTabsJson: (json: string) => void;
}

export function createProjectsTurnsMessageHandler(deps: ProjectsTurnsHandlersDeps): (message: WebviewToHost) => boolean {
  const { platform, post, log, mobileAwareWorkbench, unifiedTabs, splitTabKeys } = deps;

  return (message: WebviewToHost): boolean => {
    const workspacePath = deps.getWorkspacePath();

    if (message.type === 'pickTaskFiles') {
      void (async () => {
        const basePath = message.payload.projectPath?.trim() || workspacePath;
        const selectFolders = message.payload.kind === 'folders';
        const picked = await platform.pickOpenDialog({
          canSelectMany: true,
          canSelectFiles: !selectFolders,
          canSelectFolders: selectFolders,
          defaultPath: basePath,
          title: t(selectFolders ? 'files.pickFoldersTitle' : 'files.pickFilesTitle'),
        });
        if (!picked || picked.length === 0) return;
        const paths = picked.map((rawPath) => {
          if (basePath) {
            const rel = relative(basePath, rawPath);
            if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
              return rel.replace(/\\/gu, '/');
            }
          }
          return rawPath.replace(/\\/gu, '/');
        });
        post({ type: 'taskFilesPicked', payload: { paths } });
      })();
      return true;
    }

    if (message.type === 'setProjectWorktreeConfig') {
      void (async () => {
        const currentConfigs = parseProjectConfigs(platform.settings.get<unknown>('projects', {}));
        const next = updateProjectConfigsMap(currentConfigs, message.payload.path, {
          copyFiles: message.payload.copyFiles,
          setupCommands: message.payload.setupCommands,
          verifyCommands: message.payload.verifyCommands,
        });
        await deps.writeSetting(undefined, 'projects', Object.keys(next).length > 0 ? next : undefined);
        deps.pushProjects();
      })();
      return true;
    }

    if (message.type === 'addRecentProject') {
      void (async () => {
        const directPath = message.payload.path?.trim();
        const folder =
          directPath ||
          (
            await platform.pickOpenDialog({
              canSelectMany: false,
              canSelectFiles: false,
              canSelectFolders: true,
              title: t('project.pickTitle'),
            })
          )[0];
        if (!folder) return;
        await deps.saveRecentProjectPath(folder);
        deps.pushProjects();
      })();
      return true;
    }

    if (message.type === 'removeRecentProject') {
      void (async () => {
        const next = removeRecentProjectFromList(deps.readRecentProjects(), message.payload.path);
        await platform.globalState.update(deps.recentProjectsKey, next);
        deps.getHub()?.removeProjectSessions(message.payload.path);
        deps.pushProjects();
      })();
      return true;
    }

    if (message.type === 'openProject') {
      const isMobileClient = deps.getClientSurface() === 'mobile-web';
      void (async () => {
        const targetPath = normalizeProjectPath(message.payload.path) || message.payload.path;
        const matching = deps.getWorkspaceFolders().find((f) => (normalizeProjectPath(f.path) || f.path) === targetPath);
        if (message.payload.inPlace || matching || isMobileClient) {
          await deps.switchWorkspace(matching ? (normalizeProjectPath(matching.path) || matching.path) : targetPath);
        } else {
          await deps.saveRecentProjectPath(targetPath);
          deps.pushProjects();
          await platform.openProjectWindow(targetPath);
        }
      })();
      return true;
    }

    if (message.type === 'setSplitTabs') {
      splitTabKeys.clear();
      for (const k of message.payload.tabKeys) {
        splitTabKeys.add(k);
      }
      for (const tab of unifiedTabs.items) {
        if (splitTabKeys.has(tab.key)) {
          deps.emitPaneUpdateForTab(tab);
        }
      }
      return true;
    }

    if (message.type === 'sendPaneMessage') {
      void (async () => {
        if (!platform.isWorkspaceTrusted()) {
          post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return;
        }
        const targetTab = unifiedTabs.items.find((tab) => tab.key === message.payload.tabKey);
        if (!targetTab) return;
        const entry = deps.findManagedForTab(targetTab);
        if (!entry) return;
        if (entry === deps.getActive() && targetTab.key !== unifiedTabs.current?.key) {
          post({ type: 'toast', payload: { level: 'info', text: t('split.sameBackendFocusHint') } });
          return;
        }
        if (targetTab.sessionId) {
          const snap = entry.backend.controller.peekSnapshot?.();
          if (snap?.session.id !== targetTab.sessionId) {
            await entry.backend.controller.handle({
              type: 'switchSession',
              payload: { sessionId: targetTab.sessionId },
            });
          }
        }
        await entry.backend.controller.handle({
          type: 'sendMessage',
          payload: { text: message.payload.text },
        });
        deps.emitPaneUpdateForTab(targetTab);
      })();
      return true;
    }

    if (message.type === 'newWorktreeSession') {
      void (async () => {
        if (!platform.isWorkspaceTrusted()) {
          post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return;
        }
        const repoPath = normalizeProjectPath(message.payload.path ?? workspacePath) || (message.payload.path ?? workspacePath);
        const configs = parseProjectConfigs(platform.settings.get<unknown>('projects', {}));
        const config = configs[repoPath] ?? EMPTY_WORKTREE_CONFIG;
        const branch =
          message.payload.branch ??
          (await mobileAwareWorkbench.input({
            title: t('project.worktreeBranchPrompt'),
            prompt: t('project.worktreeBranchPrompt'),
            placeHolder: 'feat/my-task',
            allowEmpty: true,
          }));
        if (branch === undefined && message.payload.branch === undefined) return;
        try {
          const result = await createProjectWorktree({
            repoPath,
            ...(branch ? { branch } : {}),
            config,
            log,
          });
          await deps.enqueueBackendTransition(async () => {
            await deps.saveRecentProjectPath(result.worktreePath);
            deps.setWorkspacePath(result.worktreePath);
            await platform.workspaceState.update(deps.folderKey, result.worktreePath);
            deps.startIfNeeded();
            const curActive = deps.getActive();
            deps.ensureUnifiedTabsRestored(curActive);
            const backendId = curActive?.backend.profile.id ?? deps.getTargetBackendId();
            unifiedTabs.openNew(backendId, {
              projectPath: result.worktreePath,
              worktree: { path: result.worktreePath, branch: result.branch },
            });
            const profile = curActive?.backend.profile ?? deps.getProfiles().find((p) => p.id === backendId) ?? DSH_PROFILE;
            const normWt = normalizeProjectPath(result.worktreePath) || result.worktreePath;
            const activeOtherWorkspace =
              !curActive || (normalizeProjectPath(curActive.workspacePath) || curActive.workspacePath) !== normWt;
            if (activeOtherWorkspace) {
              const poolKey = deps.worktreePoolKey(backendId, result.worktreePath);
              let pooled = deps.worktreeBackends.get(poolKey);
              if (!pooled) {
                pooled = deps.createPooledEntry(poolKey, profile, result.worktreePath);
                pooled.backend.start();
              }
              deps.setActive(pooled);
              deps.setTargetBackendId(profile.id);
              await deps.withSuppressedTabSync(async () => {
                pooled.backend.controller.setWorkspace(result.worktreePath, { skipAutoOpen: true });
                await pooled.backend.controller.handle({ type: 'newSession', payload: {} });
              });
              deps.updateStatusBar();
              if (deps.isAnyClientVisible()) {
                const snap = deps.withUnifiedTabs(pooled.backend.controller.snapshot());
                deps.setLastPostedTabsJson(JSON.stringify(snap.tabs));
                post({ type: 'snapshot', payload: snap });
              }
            } else if (curActive) {
              curActive.workspacePath = result.worktreePath;
              await deps.withSuppressedTabSync(async () => {
                curActive.backend.controller.setWorkspace(result.worktreePath, { skipAutoOpen: true });
                await curActive.backend.controller.handle({ type: 'newSession', payload: {} });
              });
            }
            deps.pushProjects();
            deps.pushUnifiedTabs(true);
            void deps.getHub()?.refreshSourceControl();
            post({ type: 'toast', payload: { level: 'info', text: t('project.worktreeSessionCreated', result.worktreePath) } });
          });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          post({ type: 'toast', payload: { level: 'error', text: t('project.worktreeFailed', msg) } });
        }
      })();
      return true;
    }

    if (message.type === 'removeWorktree') {
      void (async () => {
        if (!platform.isWorkspaceTrusted()) {
          post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return;
        }
        const target = normalizeProjectPath(message.payload.path) || message.payload.path;
        const runningOnTarget =
          deps.buildUnifiedTabsState().items.some(
            (tab) => tab.running && tab.worktreePath && (normalizeProjectPath(tab.worktreePath) || tab.worktreePath) === target,
          ) ||
          [...deps.worktreeBackends.values()].some(
            (entry) =>
              (normalizeProjectPath(entry.workspacePath) || entry.workspacePath) === target &&
              deps.isBackendRunningTurn(entry),
          );
        if (runningOnTarget) {
          post({ type: 'toast', payload: { level: 'error', text: t('rollback.running') } });
          return;
        }
        const confirmed =
          message.payload.confirmed === true ||
          (await mobileAwareWorkbench.confirm(
            t('project.worktreeRemoveConfirm'),
            t('project.worktreeRemoveDetail', target),
            t('project.worktreeRemoveAction'),
          ));
        if (!confirmed) return;
        try {
          await deps.stopAndDeleteWorktreeBackendsForPath(target);
          const { mainRepoPath } = await removeProjectWorktree({ worktreePath: target, log });
          const nextRecent = removeRecentProjectFromList(deps.readRecentProjects(), target);
          await platform.globalState.update(deps.recentProjectsKey, nextRecent);
          deps.getHub()?.removeProjectSessions(target);
          if (target === deps.getWorkspacePath() || !deps.getActive()) {
            await deps.switchWorkspace(mainRepoPath);
            if (!deps.getActive()) {
              await deps.activateBackend(deps.getTargetBackendId());
            }
          } else {
            deps.pushProjects();
          }
          post({ type: 'toast', payload: { level: 'info', text: t('project.worktreeRemoved', target) } });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          post({ type: 'toast', payload: { level: 'error', text: t('project.worktreeRemoveFailed', msg) } });
        }
      })();
      return true;
    }

    if (message.type === 'createWorktree') {
      void (async () => {
        if (!platform.isWorkspaceTrusted()) {
          post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return;
        }
        const targetPath = normalizeProjectPath(message.payload.path) || message.payload.path;
        const configs = parseProjectConfigs(platform.settings.get<unknown>('projects', {}));
        const config = configs[targetPath] ?? EMPTY_WORKTREE_CONFIG;
        const branch =
          message.payload.branch ??
          (await mobileAwareWorkbench.input({
            title: t('project.worktreeBranchPrompt'),
            prompt: t('project.worktreeBranchPrompt'),
            placeHolder: 'feat/my-task',
            allowEmpty: true,
          }));
        if (branch === undefined && message.payload.branch === undefined) return;
        try {
          const result = await createProjectWorktree({
            repoPath: message.payload.path,
            ...(branch ? { branch } : {}),
            config,
            log,
          });
          await deps.saveRecentProjectPath(result.worktreePath);
          deps.pushProjects();
          post({ type: 'toast', payload: { level: 'info', text: t('project.worktreeCreated', result.worktreePath) } });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          post({ type: 'toast', payload: { level: 'error', text: t('project.worktreeFailed', msg) } });
        }
      })();
      return true;
    }

    if (message.type === 'runProjectVerify') {
      void (async () => {
        if (!platform.isWorkspaceTrusted()) {
          post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return;
        }
        const targetPath = normalizeProjectPath(message.payload.path) || message.payload.path;
        const configs = parseProjectConfigs(platform.settings.get<unknown>('projects', {}));
        const config = configs[targetPath] ?? EMPTY_WORKTREE_CONFIG;
        if (config.verifyCommands.length === 0) {
          post({ type: 'toast', payload: { level: 'info', text: t('project.noVerifyCommands') } });
          return;
        }
        const termName = `Verify: ${basename(message.payload.path)}`;
        await platform.runInTerminal({
          name: termName,
          cwd: message.payload.path,
          commands: config.verifyCommands,
        });
        post({ type: 'toast', payload: { level: 'info', text: t('project.verifyStarted', basename(message.payload.path)) } });
      })();
      return true;
    }

    if (message.type === 'rollbackToTurn') {
      void (async () => {
        if (!platform.isWorkspaceTrusted()) {
          post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return;
        }
        const active = deps.getActive();
        const snap = active?.backend.controller.peekSnapshot?.() ?? active?.backend.controller.snapshot();
        const sid = snap?.session.id;
        if (!sid) {
          post({ type: 'toast', payload: { level: 'error', text: t('rollback.noTurn') } });
          return;
        }
        if (snap.session.running) {
          post({ type: 'toast', payload: { level: 'error', text: t('rollback.running') } });
          return;
        }
        const confirmed =
          message.payload.confirmed === true ||
          (await mobileAwareWorkbench.confirm(
            t('checkpoint.confirm', message.payload.turnSeq),
            t('checkpoint.confirmDetail', message.payload.turnSeq),
            t('checkpoint.action'),
          ));
        if (!confirmed) return;
        const targetCwd = active?.workspacePath ?? workspacePath;
        const res = await restoreTurnCheckpoint(targetCwd, sid, message.payload.turnSeq);
        if (res.ok) {
          void deps.getHub()?.refreshSourceControl();
          post({ type: 'toast', payload: { level: 'info', text: t('checkpoint.restored', message.payload.turnSeq) } });
        } else {
          post({ type: 'toast', payload: { level: 'error', text: t('checkpoint.failed', res.error ?? '') } });
        }
      })();
      return true;
    }

    if (message.type === 'forkSessionAtTurn' || message.type === 'editAndResendTurn') {
      void (async () => {
        const active = deps.getActive();
        const snap = active?.backend.controller.peekSnapshot?.() ?? active?.backend.controller.snapshot();
        if (!snap) return;
        const targetTurn = message.payload.turnSeq;
        const isEdit = message.type === 'editAndResendTurn';
        const targetCwd = active?.workspacePath ?? workspacePath;
        const sourceBackendId = active?.backend.profile.id;
        const sourceBackendName = active?.backend.profile.name ?? sourceBackendId;

        if (isEdit && message.payload.rollbackFiles && snap.session.id && targetTurn > 1) {
          await restoreTurnCheckpoint(targetCwd, snap.session.id, targetTurn - 1);
          void deps.getHub()?.refreshSourceControl();
        }

        const cutoffTurns = isEdit ? targetTurn - 1 : targetTurn;
        const turns = snap.session.turns ?? deriveTurns(snap.items, snap.session.running);
        const requestedTargetId = !isEdit ? message.payload.targetBackendId : undefined;
        const targetProfile = requestedTargetId
          ? deps.getProfiles().find((p) => p.id === requestedTargetId)
          : undefined;
        if (requestedTargetId && !targetProfile) {
          post({
            type: 'toast',
            payload: { level: 'error', text: t('handoff.unknownBackend', requestedTargetId) },
          });
          return;
        }
        const isCrossBackend = Boolean(targetProfile && targetProfile.id !== sourceBackendId);
        const handoffMode = !isEdit ? (message.payload.mode ?? 'send') : 'send';
        const handoffNote = !isEdit ? message.payload.note : undefined;

        const built = buildContextHandoffPrompt({
          items: snap.items,
          turns,
          cutoffTurns,
          sourceBackendName,
          targetBackendName: targetProfile?.name ?? sourceBackendName,
          workspacePath: targetCwd,
          note: handoffNote,
          isCrossBackend,
        });

        try {
          if (isCrossBackend && targetProfile) {
            await deps.switchBackend(targetProfile.id);
          }
          await deps.openNewTabInActive();

          const activeAfter = deps.getActive();
          if (isEdit) {
            const combined = `${built.contextBlock}${message.payload.text}`;
            await activeAfter?.backend.controller.handle({
              type: 'sendMessage',
              payload: { text: combined },
            });
          } else if (handoffMode === 'prefill') {
            post({ type: 'restoreDraft', payload: { text: built.prompt } });
            post({ type: 'focusComposer', payload: {} });
            post({
              type: 'toast',
              payload: {
                level: 'info',
                text: isCrossBackend && targetProfile
                  ? t('session.handedOffDraft', targetProfile.name)
                  : t('session.forked', targetTurn),
              },
            });
          } else {
            await activeAfter?.backend.controller.handle({
              type: 'sendMessage',
              payload: { text: built.prompt },
            });
            post({
              type: 'toast',
              payload: {
                level: 'info',
                text: isCrossBackend && targetProfile
                  ? t('session.handedOff', targetProfile.name, targetTurn)
                  : t('session.forked', targetTurn),
              },
            });
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          post({ type: 'toast', payload: { level: 'error', text: t('session.forkFailed', msg) } });
        }
      })();
      return true;
    }

    return false;
  };
}
