import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  deriveTurns,
  type ClientSurface,
  type HostSnapshot,
  type HostToWebview,
  type RecentProject,
  type RepoWorktreeConfigSummary,
  type TabsState,
  type WebviewToHost,
  type WorktreeProjectConfig,
} from '@harness-deck/shared';
import { DSH_PROFILE } from '../../backend/profiles.ts';
import type { BackendProfile, RunningBackend } from '../../backend/types.ts';
import { restoreTurnCheckpoint } from '../../git/CheckpointManager.ts';
import type { WorkbenchHub } from '../../hub/WorkbenchHub.ts';
import { t } from '../../i18n.ts';
import {
  EMPTY_WORKTREE_CONFIG,
  WorktreeDirtyError,
  allocateWorktreePortOffset,
  createProjectWorktree,
  getWorktreePortOffset,
  listGitWorktrees,
  normalizeProjectPath,
  parseProjectConfigs,
  releaseWorktreePortOffset,
  removeProjectWorktree,
  removeRecentProjectFromList,
  updateProjectConfigsMap,
  type CreateWorktreeResult,
} from '../../projects/ProjectService.ts';
import { loadRepoWorktreeConfig, mergeWorktreeConfigs } from '../../projects/worktreeConfigParser.ts';
import { fetchIssueOrPrContext } from '../../sourceControl/prWorkflowService.ts';
import type { UnifiedTabsModel } from '../../vm/UnifiedTabs.ts';
import { buildContextHandoffPrompt } from '../../vm/handoff.ts';
import type { Workbench } from '../../vm/workbench.ts';
import type { HostPlatform } from '../HostPlatform.ts';

/** 批量加载一组项目目录的仓库级 Worktree 配置摘要（供 Wave 4 `HarnessHostRuntime.pushProjects()` 使用）。 */
export async function loadRepoConfigsForProjects(
  projectPaths: readonly string[],
): Promise<Record<string, RepoWorktreeConfigSummary>> {
  const out: Record<string, RepoWorktreeConfigSummary> = {};
  const seen = new Set<string>();
  for (const raw of projectPaths) {
    const norm = normalizeProjectPath(raw) || raw;
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    try {
      const summary = await loadRepoWorktreeConfig(norm);
      if (summary) {
        out[norm] = summary;
      }
    } catch {
      // 单个项目读取异常不阻塞其余项目
    }
  }
  return out;
}

function predictWorktreePath(repoPath: string, rawBranch?: string): { readonly branch: string; readonly worktreePath: string } {
  const resolvedRepo = resolve(repoPath);
  const branch = rawBranch?.trim() || `wt-${new Date().toISOString().replace(/[:.]/gu, '-').slice(0, 19)}`;
  const safeSuffix = branch.replace(/[^a-zA-Z0-9._-]+/gu, '-').replace(/^-+|-+$/gu, '') || 'worktree';
  const worktreePath = join(dirname(resolvedRepo), `${basename(resolvedRepo)}-${safeSuffix}`);
  return { branch, worktreePath };
}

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
  readonly emitPaneUpdateForTab: (tab: UnifiedTabsModel['items'][number], force?: boolean) => void;
  readonly prunePaneUpdateCache?: () => void;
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

  const loadMergedWorktreeConfig = async (repoPath: string): Promise<WorktreeProjectConfig> => {
    const normRepo = normalizeProjectPath(repoPath) || repoPath;
    const configs = parseProjectConfigs(platform.settings.get<unknown>('projects', {}));
    const localConfig = configs[normRepo] ?? EMPTY_WORKTREE_CONFIG;
    const repoSummary = await loadRepoWorktreeConfig(repoPath).catch(() => undefined);
    return mergeWorktreeConfigs(repoSummary?.config, localConfig);
  };

  const attachParallelSetupToasts = (result: CreateWorktreeResult): void => {
    if (!result.setupPromise) return;
    result.setupPromise.then(
      () => {
        post({ type: 'toast', payload: { level: 'info', text: t('projects.worktreeSetupParallelDone', result.branch) } });
      },
      (error: unknown) => {
        const msg = error instanceof Error ? error.message : String(error);
        log(`[worktree:setup-parallel] ${result.worktreePath}: ${msg}`);
        post({ type: 'toast', payload: { level: 'error', text: t('projects.worktreeSetupParallelFailed', msg) } });
      },
    );
  };

  const createWorktreeWithMergedConfig = async (repoPath: string, rawBranch?: string): Promise<CreateWorktreeResult> => {
    const merged = await loadMergedWorktreeConfig(repoPath);
    const { branch, worktreePath } = predictWorktreePath(repoPath, rawBranch);
    const portOffset = await allocateWorktreePortOffset(platform.globalState, worktreePath, merged.portOffsetStep);
    const httpProxy = platform.settings.getHttpProxy();
    try {
      const result = await createProjectWorktree({
        repoPath,
        branch,
        config: merged,
        log,
        portOffset,
        ...(httpProxy !== undefined ? { httpProxy } : {}),
        ...(merged.setupAgentStartupPolicy ? { startupPolicy: merged.setupAgentStartupPolicy } : {}),
      });
      attachParallelSetupToasts(result);
      return result;
    } catch (error) {
      await releaseWorktreePortOffset(platform.globalState, worktreePath).catch(() => false);
      throw error;
    }
  };

  const activateWorktreeSession = async (result: CreateWorktreeResult): Promise<void> => {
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
    });
  };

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
          ...(message.payload.archiveCommands !== undefined ? { archiveCommands: message.payload.archiveCommands } : {}),
          ...(message.payload.setupAgentStartupPolicy !== undefined
            ? { setupAgentStartupPolicy: message.payload.setupAgentStartupPolicy }
            : {}),
          ...(message.payload.defaultTabs !== undefined ? { defaultTabs: message.payload.defaultTabs } : {}),
          ...(message.payload.portOffsetStep !== undefined ? { portOffsetStep: message.payload.portOffsetStep } : {}),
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
      deps.prunePaneUpdateCache?.();
      for (const tab of unifiedTabs.items) {
        if (splitTabKeys.has(tab.key)) {
          deps.emitPaneUpdateForTab(tab, true);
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
          const result = await createWorktreeWithMergedConfig(repoPath, branch);
          await activateWorktreeSession(result);
          post({ type: 'toast', payload: { level: 'info', text: t('project.worktreeSessionCreated', result.worktreePath) } });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          post({ type: 'toast', payload: { level: 'error', text: t('project.worktreeFailed', msg) } });
        }
      })();
      return true;
    }

    if (message.type === 'createWorktreeFromIssueOrPr') {
      void (async () => {
        if (!platform.isWorkspaceTrusted()) {
          post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return;
        }
        const repoPath = normalizeProjectPath(message.payload.path ?? workspacePath) || (message.payload.path ?? workspacePath);
        const httpProxy = platform.settings.getHttpProxy();
        const gitlabToken = (await platform.secrets.get('harnessDeck.circle.gitlabToken'))?.trim();
        const circleConfig = platform.globalState.get<{ readonly gitlabBaseUrl?: string }>('harnessDeck.circle.config');
        const gitlabBaseUrl = circleConfig?.gitlabBaseUrl?.trim();
        try {
          const ctx = await fetchIssueOrPrContext({
            cwd: repoPath,
            reference: message.payload.reference,
            ...(httpProxy !== undefined ? { httpProxy } : {}),
            ...(gitlabToken ? { gitlabToken } : {}),
            ...(gitlabBaseUrl ? { gitlabBaseUrl } : {}),
          });
          const targetBranch = message.payload.branch?.trim() || ctx.suggestedBranch;
          const result = await createWorktreeWithMergedConfig(repoPath, targetBranch);
          await activateWorktreeSession(result);
          post({ type: 'switchWorkbenchModule', payload: { module: 'sessions' } });
          post({
            type: 'toast',
            payload: { level: 'info', text: t('projects.worktreeFromIssueCreated', ctx.number, result.branch) },
          });
          if (message.payload.autoStartAgent !== false) {
            const activeAfter = deps.getActive();
            await activeAfter?.backend.controller.handle({
              type: 'sendMessage',
              payload: { text: ctx.formattedPrompt },
            });
          } else {
            post({ type: 'restoreDraft', payload: { text: ctx.formattedPrompt } });
            post({ type: 'focusComposer', payload: {} });
          }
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
        const force = Boolean(message.payload.force);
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
          const worktrees = await listGitWorktrees(target).catch(() => []);
          const mainPath = worktrees[0]?.path ?? target;
          const mainRepoSummary = await loadRepoWorktreeConfig(mainPath).catch(() => undefined);
          const fallbackSummary = mainRepoSummary ? undefined : await loadRepoWorktreeConfig(target).catch(() => undefined);
          const configs = parseProjectConfigs(platform.settings.get<unknown>('projects', {}));
          const normMain = normalizeProjectPath(mainPath) || mainPath;
          const localConfig = configs[normMain] ?? configs[target] ?? EMPTY_WORKTREE_CONFIG;
          const merged = mergeWorktreeConfigs((mainRepoSummary ?? fallbackSummary)?.config, localConfig);
          const archiveCommands = merged.archiveCommands ?? [];
          const portOffset = getWorktreePortOffset(platform.globalState, target);
          const httpProxy = platform.settings.getHttpProxy();

          let archiveToastShown = false;
          const removeLog = (line: string) => {
            log(line);
            if (!archiveToastShown && archiveCommands.length > 0 && line.startsWith('执行归档命令')) {
              archiveToastShown = true;
              post({ type: 'toast', payload: { level: 'info', text: t('projects.worktreeArchiveRunning') } });
            }
          };
          const { mainRepoPath } = await removeProjectWorktree({
            worktreePath: target,
            log: removeLog,
            force,
            ...(archiveCommands.length > 0 ? { archiveCommands } : {}),
            ...(portOffset !== undefined ? { portOffset } : {}),
            ...(httpProxy !== undefined ? { httpProxy } : {}),
            onBeforeRemove: () => deps.stopAndDeleteWorktreeBackendsForPath(target),
          });
          await releaseWorktreePortOffset(platform.globalState, target);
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
          post({
            type: 'toast',
            payload: {
              level: 'info',
              text: force ? t('projects.worktreeForceRemoved', target) : t('project.worktreeRemoved', target),
            },
          });
        } catch (error) {
          if (error instanceof WorktreeDirtyError) {
            post({
              type: 'worktreeRemoveBlocked',
              payload: {
                path: target,
                dirtyFilesCount: error.dirtyFilesCount,
                unmergedCommitsCount: error.unmergedCommitsCount,
                reason: error.reason,
              },
            });
            post({ type: 'toast', payload: { level: 'error', text: t('projects.worktreeDirtyBlocked') } });
            return;
          }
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
          const result = await createWorktreeWithMergedConfig(message.payload.path, branch);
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
