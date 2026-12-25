/**
 * 源码控制消息动作处理器（sourceControlActions）：处理来自 Webview 的所有 Git 读写、
 * Diff 打开、日志/暂存查询、草稿生成与 PR 结单消息。
 */
import { basename, isAbsolute, relative, resolve } from 'node:path';
import type {
  SourceControlActionResult,
  SourceControlDiffMode,
  SourceControlState,
  WebviewToHost,
} from '@harness-deck/shared';
import { t } from '../i18n.ts';
import {
  buildImageDiffData,
  computeMergeBase,
  isImageFilePath,
  resolveBaseRef,
} from '../sourceControl/gitBranchDiff.ts';
import { generateCommitMessage, generatePrDraft } from '../sourceControl/gitDraftGenerator.ts';
import { readGitCommitDetail, readGitLog } from '../sourceControl/gitLog.ts';
import {
  applyStash,
  dropStash,
  popStash,
  readStashFileDiffContents,
  readStashFiles,
  saveStash,
} from '../sourceControl/gitStash.ts';
import { readGitFileAtRef } from '../sourceControl/gitStatus.ts';
import { fetchFailingCiLogs, fetchPrReviewComments } from '../sourceControl/prWorkflowService.ts';
import {
  abortGitOperation,
  checkoutBranch,
  cherryPickCommit,
  commitAll,
  continueGitOperation,
  createBranch,
  createPullRequest,
  deleteBranch,
  discardAllFiles,
  discardFile,
  discardHunk,
  fetchRemote,
  mergeBranch,
  pullCurrentBranch,
  pushCurrentBranch,
  rebaseBranch,
  renameBranch,
  resetToCommit,
  resolveConflictFile,
  revertCommit,
  stageAllFiles,
  stageFile,
  stageHunk,
  unstageAllFiles,
  unstageFile,
} from '../sourceControl/gitWrite.ts';
import type { WorkbenchHubHost } from './WorkbenchHub.ts';

export interface SourceControlActionContext {
  readonly host: WorkbenchHubHost;
  readonly getState: () => SourceControlState | undefined;
  readonly getDiffMode?: () => SourceControlDiffMode;
  readonly getBaseRef?: () => string | undefined;
  readonly setDiffMode?: (mode: SourceControlDiffMode, baseRef?: string) => void;
  readonly setBaseRef?: (baseRef: string) => void;
  readonly refreshSourceControl: (
    lastAction?: SourceControlActionResult,
    options?: { readonly checkGh?: boolean; readonly refreshPrIfAuthed?: boolean },
  ) => Promise<void>;
  readonly dispatchGitHook?: (params: {
    readonly hookEvent: 'post-commit' | 'post-checkout' | 'pre-push' | 'post-merge';
    readonly repoPath: string;
    readonly branch?: string;
    readonly summary?: string;
  }) => Promise<unknown> | void;
  readonly pushNow: () => void;
  readonly now: () => number;
}

interface GitOpResult {
  readonly ok: boolean;
  readonly message?: string;
}

function isPathInsideRoot(root: string, targetPath: string): boolean {
  const rel = relative(root, resolve(root, targetPath));
  return !rel.startsWith('..') && !isAbsolute(rel);
}

function repoRoot(ctx: SourceControlActionContext): string {
  return ctx.getState()?.root ?? ctx.host.workspacePath();
}

function ensureTrusted(ctx: SourceControlActionContext): boolean {
  if (ctx.host.isWorkspaceTrusted()) return true;
  ctx.host.post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
  return false;
}

async function ensureTrustedWithRefresh(
  ctx: SourceControlActionContext,
  kind: SourceControlActionResult['kind'],
): Promise<boolean> {
  if (ctx.host.isWorkspaceTrusted()) return true;
  const action: SourceControlActionResult = { kind, ok: false, at: ctx.now(), message: t('workspace.untrusted') };
  await ctx.refreshSourceControl(action);
  ctx.host.post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
  return false;
}

async function finishWriteAction(
  ctx: SourceControlActionContext,
  kind: SourceControlActionResult['kind'],
  result: GitOpResult,
  successToast?: string,
): Promise<void> {
  await ctx.refreshSourceControl({
    kind,
    ok: result.ok,
    at: ctx.now(),
    ...(result.message ? { message: result.message } : {}),
  });
  if (result.ok) {
    if (successToast !== undefined) {
      ctx.host.post({ type: 'toast', payload: { level: 'info', text: successToast } });
    }
  } else {
    ctx.host.post({
      type: 'toast',
      payload: { level: 'error', text: t('sourceControl.actionFailed', result.message ?? '') },
    });
  }
}

export async function handleSourceControlAction(
  message: WebviewToHost,
  ctx: SourceControlActionContext,
): Promise<boolean> {
  switch (message.type) {
    case 'refreshSourceControl':
      await ctx.refreshSourceControl();
      return true;

    case 'sourceControlSetDiffMode':
      ctx.setDiffMode?.(message.payload.mode, message.payload.baseRef);
      await ctx.refreshSourceControl(undefined, { checkGh: false });
      return true;

    case 'sourceControlSetDiffBaseRef':
      ctx.setBaseRef?.(message.payload.baseRef);
      await ctx.refreshSourceControl(undefined, { checkGh: false });
      return true;

    case 'sourceControlFetchCiLogs': {
      const root = repoRoot(ctx);
      const branch = message.payload.branch?.trim() || ctx.getState()?.branch;
      const httpProxy = ctx.host.getHttpProxy?.();
      const gitlabToken = (await ctx.host.getGitLabToken?.())?.trim();
      const result = await fetchFailingCiLogs({
        cwd: root,
        ...(branch ? { branch } : {}),
        ...(httpProxy ? { httpProxy } : {}),
        ...(gitlabToken ? { gitlabToken } : {}),
      });
      ctx.host.post({
        type: 'sourceControlCiLogsResult',
        payload: {
          requestId: message.payload.requestId,
          ...result,
        },
      });
      if (result.ok) {
        ctx.host.post({
          type: 'toast',
          payload: {
            level: 'info',
            text:
              result.items.length > 0
                ? t('sourceControl.ciLogsFetched', result.items.length)
                : t('sourceControl.ciLogsEmpty'),
          },
        });
      } else if (result.error) {
        ctx.host.post({
          type: 'toast',
          payload: { level: 'error', text: result.error },
        });
      }
      return true;
    }

    case 'sourceControlFetchPrReviews': {
      const root = repoRoot(ctx);
      const prNumber = message.payload.prNumber ?? ctx.getState()?.pr?.number;
      const httpProxy = ctx.host.getHttpProxy?.();
      const gitlabToken = (await ctx.host.getGitLabToken?.())?.trim();
      const result = await fetchPrReviewComments({
        cwd: root,
        ...(prNumber !== undefined ? { prNumber } : {}),
        ...(httpProxy ? { httpProxy } : {}),
        ...(gitlabToken ? { gitlabToken } : {}),
      });
      ctx.host.post({
        type: 'sourceControlPrReviewsResult',
        payload: {
          requestId: message.payload.requestId,
          ...result,
        },
      });
      if (result.ok) {
        ctx.host.post({
          type: 'toast',
          payload: {
            level: 'info',
            text:
              result.comments.length > 0
                ? t('sourceControl.prReviewsFetched', result.comments.length)
                : t('sourceControl.prReviewsEmpty'),
          },
        });
      } else if (result.error) {
        ctx.host.post({
          type: 'toast',
          payload: { level: 'error', text: result.error },
        });
      }
      return true;
    }

    case 'openSourceControlDiff': {
      const root = repoRoot(ctx);
      const absPath = resolve(root, message.payload.path);
      if (!isPathInsideRoot(root, message.payload.path)) return true;
      const mode: SourceControlDiffMode = message.payload.mode ?? ctx.getDiffMode?.() ?? 'working';
      const requestedBaseRef =
        message.payload.baseRef?.trim() || ctx.getBaseRef?.() || ctx.getState()?.branchDiff?.baseRef;
      const filesForMode = mode === 'branch' ? (ctx.getState()?.branchDiff?.files ?? []) : (ctx.getState()?.files ?? []);
      const fileEntry = filesForMode.find((f) => f.path === message.payload.path);

      if (!ctx.host.openDiff) {
        await ctx.host.openFile?.(absPath);
        return true;
      }

      if (isImageFilePath(message.payload.path)) {
        const imageData = await buildImageDiffData({
          root,
          relPath: message.payload.path,
          diffMode: mode,
          ...(requestedBaseRef ? { baseRef: requestedBaseRef } : {}),
        });
        if (imageData) {
          ctx.host.post({
            type: 'diffContent',
            payload: {
              path: message.payload.path,
              title: basename(message.payload.path),
              kind: 'pair',
              before: '',
              after: '',
              readonly: true,
              ...imageData,
              diffMode: mode,
              ...(requestedBaseRef ? { baseRef: requestedBaseRef } : {}),
              sourceControlPath: message.payload.path,
              staged: Boolean(message.payload.staged ?? fileEntry?.staged),
            },
          });
          return true;
        }
      }

      if (fileEntry?.status === 'untracked') {
        await ctx.host.openFile?.(absPath);
        return true;
      }

      let ref = 'HEAD';
      let effectiveBaseRef: string | undefined;
      if (mode === 'branch') {
        effectiveBaseRef = requestedBaseRef ?? (await resolveBaseRef(root))?.baseRef;
        if (effectiveBaseRef) {
          const cached = ctx.getState()?.branchDiff;
          const mergeBase =
            cached?.baseRef === effectiveBaseRef && cached.mergeBase
              ? cached.mergeBase
              : await computeMergeBase(root, effectiveBaseRef);
          ref = mergeBase ?? effectiveBaseRef;
        }
      }

      const before = await readGitFileAtRef(root, message.payload.path, ref);
      if (before === undefined && fileEntry?.status !== 'added') {
        await ctx.host.openFile?.(absPath);
        return true;
      }
      await ctx.host.openDiff(
        {
          kind: 'contents',
          path: absPath,
          before: before ?? '',
          created: before === undefined,
          scope: 'session',
        },
        {
          sourceControlPath: message.payload.path,
          staged: Boolean(message.payload.staged ?? fileEntry?.staged),
          diffMode: mode,
          ...(effectiveBaseRef ? { baseRef: effectiveBaseRef } : {}),
        },
      );
      return true;
    }

    case 'sourceControlCommit': {
      if (!(await ensureTrustedWithRefresh(ctx, 'commit'))) return true;
      const cwd = repoRoot(ctx);
      const commitOpts: {
        stageAll?: boolean;
        files?: readonly string[];
        amend?: boolean;
      } = {};
      if (message.payload.stageAll !== undefined) commitOpts.stageAll = message.payload.stageAll;
      if (message.payload.files !== undefined) {
        // 校验所有路径均在仓库内，防目录穿越
        commitOpts.files = message.payload.files.filter((p) => isPathInsideRoot(cwd, p));
      }
      if (message.payload.amend !== undefined) commitOpts.amend = message.payload.amend;

      const commitRes = await commitAll(cwd, message.payload.message, commitOpts);
      let finalOk = commitRes.ok;
      let finalMsg = commitRes.message;
      const wantPush = Boolean(message.payload.push);
      const actionKind: SourceControlActionResult['kind'] = wantPush
        ? 'commitAndPush'
        : message.payload.amend
          ? 'amend'
          : 'commit';

      if (commitRes.ok && wantPush) {
        const pushRes = await pushCurrentBranch(cwd);
        finalOk = pushRes.ok;
        finalMsg = pushRes.message;
      }

      const action: SourceControlActionResult = {
        kind: actionKind,
        ok: finalOk,
        at: ctx.now(),
        ...(finalMsg ? { message: finalMsg } : {}),
      };
      await ctx.refreshSourceControl(action);
      if (commitRes.ok) {
        const branch = ctx.getState()?.branch;
        void ctx.dispatchGitHook?.({
          hookEvent: 'post-commit',
          repoPath: cwd,
          ...(branch ? { branch } : {}),
          summary: message.payload.message.split(/\r?\n/u)[0],
        });
        if (wantPush && finalOk) {
          void ctx.dispatchGitHook?.({
            hookEvent: 'pre-push',
            repoPath: cwd,
            ...(branch ? { branch } : {}),
            summary: `push ${branch ?? 'HEAD'}`,
          });
        }
      }
      ctx.host.post({
        type: 'toast',
        payload: finalOk
          ? {
              level: 'info',
              text: wantPush
                ? t('sourceControl.committedAndPushed')
                : message.payload.amend
                  ? t('sourceControl.amended')
                  : t('sourceControl.committed'),
            }
          : {
              level: 'error',
              text:
                commitRes.ok && wantPush
                  ? t('sourceControl.pushFailed', finalMsg ?? '')
                  : t('sourceControl.commitFailed', finalMsg ?? ''),
            },
      });
      return true;
    }

    case 'sourceControlPush': {
      if (!(await ensureTrustedWithRefresh(ctx, 'push'))) return true;
      const result = await pushCurrentBranch(ctx.host.workspacePath());
      const action: SourceControlActionResult = {
        kind: 'push',
        ok: result.ok,
        at: ctx.now(),
        ...(result.message ? { message: result.message } : {}),
      };
      await ctx.refreshSourceControl(action);
      if (result.ok) {
        const branch = ctx.getState()?.branch;
        void ctx.dispatchGitHook?.({
          hookEvent: 'pre-push',
          repoPath: repoRoot(ctx),
          ...(branch ? { branch } : {}),
          summary: `push ${branch ?? 'HEAD'}`,
        });
      }
      ctx.host.post({
        type: 'toast',
        payload: result.ok
          ? { level: 'info', text: t('sourceControl.pushed') }
          : { level: 'error', text: t('sourceControl.pushFailed', result.message ?? '') },
      });
      return true;
    }

    case 'sourceControlCreatePr': {
      if (!(await ensureTrustedWithRefresh(ctx, 'pr'))) return true;
      const result = await createPullRequest(ctx.host.workspacePath(), message.payload.title, message.payload.body);
      const action: SourceControlActionResult = {
        kind: 'pr',
        ok: result.ok,
        at: ctx.now(),
        ...(result.message ? { message: result.message } : {}),
      };
      // 无论成功或失败都刷新状态并更新 updatedAt，解除前端 busy 并传递 lastAction 供保留/清空草稿
      await ctx.refreshSourceControl(action);
      ctx.host.post({
        type: 'toast',
        payload: result.ok
          ? { level: 'info', text: t('sourceControl.prCreated') }
          : { level: 'error', text: t('sourceControl.prFailed', result.message ?? '') },
      });
      return true;
    }

    case 'sourceControlStageFile': {
      if (!ensureTrusted(ctx)) return true;
      const root = repoRoot(ctx);
      if (!isPathInsideRoot(root, message.payload.path)) return true;
      await finishWriteAction(ctx, 'stage', await stageFile(root, message.payload.path));
      return true;
    }

    case 'sourceControlUnstageFile': {
      if (!ensureTrusted(ctx)) return true;
      const root = repoRoot(ctx);
      if (!isPathInsideRoot(root, message.payload.path)) return true;
      await finishWriteAction(ctx, 'unstage', await unstageFile(root, message.payload.path));
      return true;
    }

    case 'sourceControlDiscardFile': {
      if (!ensureTrusted(ctx)) return true;
      const root = repoRoot(ctx);
      if (!isPathInsideRoot(root, message.payload.path)) return true;
      const confirmed =
        message.payload.confirmed === true ||
        (await ctx.host.confirm?.(
          t('sourceControl.discardConfirm', message.payload.path),
          t('sourceControl.discardDetail'),
          t('sourceControl.discardAction'),
        )) !== false;
      if (!confirmed) return true;
      const result = await discardFile(root, message.payload.path, Boolean(message.payload.untracked));
      await finishWriteAction(ctx, 'discard', result, t('sourceControl.discarded'));
      return true;
    }

    case 'sourceControlStageHunk': {
      if (!ensureTrusted(ctx)) return true;
      const result = await stageHunk(repoRoot(ctx), message.payload.patch);
      await finishWriteAction(ctx, 'stage', result, t('sourceControl.staged'));
      return true;
    }

    case 'sourceControlDiscardHunk': {
      if (!ensureTrusted(ctx)) return true;
      const result = await discardHunk(repoRoot(ctx), message.payload.patch);
      await finishWriteAction(ctx, 'discard', result, t('sourceControl.discarded'));
      return true;
    }

    case 'sourceControlCheckoutBranch': {
      if (!ensureTrusted(ctx)) return true;
      const result = await checkoutBranch(repoRoot(ctx), message.payload.branch);
      await finishWriteAction(ctx, 'checkout', result, t('sourceControl.branchSwitched', message.payload.branch));
      if (result.ok) {
        void ctx.dispatchGitHook?.({
          hookEvent: 'post-checkout',
          repoPath: repoRoot(ctx),
          branch: message.payload.branch,
          summary: `checkout ${message.payload.branch}`,
        });
      }
      return true;
    }

    case 'sourceControlCreateBranch': {
      if (!ensureTrusted(ctx)) return true;
      const result = await createBranch(repoRoot(ctx), message.payload.branch, message.payload.startPoint);
      await finishWriteAction(ctx, 'branch', result, t('sourceControl.branchCreated', message.payload.branch));
      return true;
    }

    case 'sourceControlStageAll': {
      if (!ensureTrusted(ctx)) return true;
      await finishWriteAction(ctx, 'stageAll', await stageAllFiles(repoRoot(ctx)));
      return true;
    }

    case 'sourceControlUnstageAll': {
      if (!ensureTrusted(ctx)) return true;
      await finishWriteAction(ctx, 'unstageAll', await unstageAllFiles(repoRoot(ctx)));
      return true;
    }

    case 'sourceControlDiscardAll': {
      if (!ensureTrusted(ctx)) return true;
      const confirmed =
        message.payload.confirmed === true ||
        (await ctx.host.confirm?.(
          t('sourceControl.discardAllConfirm'),
          t('sourceControl.discardDetail'),
          t('sourceControl.discardAction'),
        )) !== false;
      if (!confirmed) return true;
      await finishWriteAction(ctx, 'discardAll', await discardAllFiles(repoRoot(ctx)), t('sourceControl.discarded'));
      return true;
    }

    case 'sourceControlRenameBranch': {
      if (!ensureTrusted(ctx)) return true;
      const result = await renameBranch(repoRoot(ctx), message.payload.oldName, message.payload.newName);
      await finishWriteAction(
        ctx,
        'renameBranch',
        result,
        t('sourceControl.branchRenamed', message.payload.oldName, message.payload.newName),
      );
      return true;
    }

    case 'sourceControlMergeBranch': {
      if (!ensureTrusted(ctx)) return true;
      const result = await mergeBranch(repoRoot(ctx), message.payload.branch);
      await finishWriteAction(ctx, 'merge', result, t('sourceControl.merged', message.payload.branch));
      if (result.ok) {
        const branch = ctx.getState()?.branch;
        void ctx.dispatchGitHook?.({
          hookEvent: 'post-merge',
          repoPath: repoRoot(ctx),
          ...(branch ? { branch } : {}),
          summary: `merge ${message.payload.branch}`,
        });
      }
      return true;
    }

    case 'sourceControlRebaseBranch': {
      if (!ensureTrusted(ctx)) return true;
      const result = await rebaseBranch(repoRoot(ctx), message.payload.branch);
      await finishWriteAction(ctx, 'rebase', result, t('sourceControl.rebased', message.payload.branch));
      return true;
    }

    case 'sourceControlContinueOp': {
      if (!ensureTrusted(ctx)) return true;
      const result = await continueGitOperation(repoRoot(ctx), ctx.getState()?.inProgressOp);
      await finishWriteAction(ctx, 'continueOp', result, t('sourceControl.opContinued'));
      return true;
    }

    case 'sourceControlAbortOp': {
      if (!ensureTrusted(ctx)) return true;
      const result = await abortGitOperation(repoRoot(ctx), ctx.getState()?.inProgressOp);
      await finishWriteAction(ctx, 'abortOp', result, t('sourceControl.opAborted'));
      return true;
    }

    case 'sourceControlResolveConflict': {
      if (!ensureTrusted(ctx)) return true;
      const root = repoRoot(ctx);
      if (!isPathInsideRoot(root, message.payload.path)) return true;
      const result = await resolveConflictFile(root, message.payload.path, message.payload.strategy);
      await finishWriteAction(ctx, 'resolveConflict', result, t('sourceControl.conflictResolved', message.payload.path));
      return true;
    }

    case 'sourceControlFetchLog': {
      const root = repoRoot(ctx);
      try {
        const { commits, hasMore } = await readGitLog(root, {
          ...(message.payload.query !== undefined ? { query: message.payload.query } : {}),
          ...(message.payload.branch !== undefined ? { branch: message.payload.branch } : {}),
          ...(message.payload.limit !== undefined ? { limit: message.payload.limit } : {}),
          ...(message.payload.skip !== undefined ? { skip: message.payload.skip } : {}),
        });
        ctx.host.post({
          type: 'sourceControlLogResult',
          payload: {
            requestId: message.payload.requestId,
            commits,
            hasMore,
            ...(message.payload.skip && message.payload.skip > 0 ? { append: true } : {}),
          },
        });
      } catch (error) {
        ctx.host.post({
          type: 'sourceControlLogResult',
          payload: {
            requestId: message.payload.requestId,
            commits: [],
            hasMore: false,
            error: error instanceof Error ? error.message : String(error),
          },
        });
      }
      return true;
    }

    case 'sourceControlFetchCommitDetail': {
      const root = repoRoot(ctx);
      try {
        const detail = await readGitCommitDetail(root, message.payload.hash);
        ctx.host.post({
          type: 'sourceControlCommitDetail',
          payload: {
            requestId: message.payload.requestId,
            ...(detail ? { detail } : { error: 'commit not found' }),
          },
        });
      } catch (error) {
        ctx.host.post({
          type: 'sourceControlCommitDetail',
          payload: {
            requestId: message.payload.requestId,
            error: error instanceof Error ? error.message : String(error),
          },
        });
      }
      return true;
    }

    case 'sourceControlOpenCommitFileDiff': {
      const root = repoRoot(ctx);
      const absPath = resolve(root, message.payload.path);
      if (!isPathInsideRoot(root, message.payload.path)) return true;
      if (!ctx.host.openDiff) return true;
      const hash = message.payload.hash;
      const beforePath = message.payload.oldPath ?? message.payload.path;
      const [before, after] = await Promise.all([
        readGitFileAtRef(root, beforePath, `${hash}^`),
        readGitFileAtRef(root, message.payload.path, hash),
      ]);
      await ctx.host.openDiff({
        kind: 'contents',
        path: absPath,
        before: before ?? '',
        after: after ?? '',
        created: before === undefined,
        scope: 'turn',
      });
      return true;
    }

    case 'sourceControlCherryPick': {
      if (!ensureTrusted(ctx)) return true;
      const result = await cherryPickCommit(repoRoot(ctx), message.payload.hash);
      await finishWriteAction(ctx, 'cherryPick', result, t('sourceControl.cherryPicked', message.payload.hash.slice(0, 7)));
      return true;
    }

    case 'sourceControlRevertCommit': {
      if (!ensureTrusted(ctx)) return true;
      const result = await revertCommit(repoRoot(ctx), message.payload.hash);
      await finishWriteAction(ctx, 'revertCommit', result, t('sourceControl.reverted', message.payload.hash.slice(0, 7)));
      return true;
    }

    case 'sourceControlResetToCommit': {
      if (!ensureTrusted(ctx)) return true;
      if (message.payload.mode === 'hard' && message.payload.confirmed !== true) {
        const confirmed =
          (await ctx.host.confirm?.(
            t('sourceControl.resetHardConfirm', message.payload.hash.slice(0, 7)),
            t('sourceControl.discardDetail'),
            t('sourceControl.discardAction'),
          )) !== false;
        if (!confirmed) return true;
      }
      const result = await resetToCommit(repoRoot(ctx), message.payload.hash, message.payload.mode);
      await finishWriteAction(ctx, 'reset', result, t('sourceControl.resetDone', message.payload.hash.slice(0, 7)));
      return true;
    }

    case 'sourceControlStashSave': {
      if (!ensureTrusted(ctx)) return true;
      const root = repoRoot(ctx);
      const safePaths = message.payload.paths?.filter((p) => isPathInsideRoot(root, p));
      const result = await saveStash(root, {
        ...(message.payload.message !== undefined ? { message: message.payload.message } : {}),
        ...(message.payload.includeUntracked !== undefined ? { includeUntracked: message.payload.includeUntracked } : {}),
        ...(safePaths && safePaths.length > 0 ? { paths: safePaths } : {}),
      });
      await finishWriteAction(ctx, 'stashSave', result, t('sourceControl.stashSaved'));
      return true;
    }

    case 'sourceControlStashApply': {
      if (!ensureTrusted(ctx)) return true;
      await finishWriteAction(
        ctx,
        'stashApply',
        await applyStash(repoRoot(ctx), message.payload.index),
        t('sourceControl.stashApplied'),
      );
      return true;
    }

    case 'sourceControlStashPop': {
      if (!ensureTrusted(ctx)) return true;
      await finishWriteAction(
        ctx,
        'stashPop',
        await popStash(repoRoot(ctx), message.payload.index),
        t('sourceControl.stashPopped'),
      );
      return true;
    }

    case 'sourceControlStashDrop': {
      if (!ensureTrusted(ctx)) return true;
      const confirmed =
        message.payload.confirmed === true ||
        (await ctx.host.confirm?.(
          t('sourceControl.stashDropConfirm', message.payload.index),
          t('sourceControl.discardDetail'),
          t('sourceControl.discardAction'),
        )) !== false;
      if (!confirmed) return true;
      await finishWriteAction(
        ctx,
        'stashDrop',
        await dropStash(repoRoot(ctx), message.payload.index),
        t('sourceControl.stashDropped'),
      );
      return true;
    }

    case 'sourceControlFetchStashDetail': {
      const root = repoRoot(ctx);
      try {
        const files = await readStashFiles(root, message.payload.index);
        ctx.host.post({
          type: 'sourceControlStashDetail',
          payload: {
            requestId: message.payload.requestId,
            index: message.payload.index,
            files,
          },
        });
      } catch (error) {
        ctx.host.post({
          type: 'sourceControlStashDetail',
          payload: {
            requestId: message.payload.requestId,
            index: message.payload.index,
            files: [],
            error: error instanceof Error ? error.message : String(error),
          },
        });
      }
      return true;
    }

    case 'sourceControlOpenStashFileDiff': {
      const root = repoRoot(ctx);
      const absPath = resolve(root, message.payload.path);
      if (!isPathInsideRoot(root, message.payload.path)) return true;
      if (!ctx.host.openDiff) return true;
      const { before, after } = await readStashFileDiffContents(root, message.payload.index, message.payload.path);
      await ctx.host.openDiff({
        kind: 'contents',
        path: absPath,
        before: before ?? '',
        after: after ?? '',
        created: before === undefined,
        scope: 'turn',
      });
      return true;
    }

    case 'sourceControlDeleteBranch': {
      if (!ensureTrusted(ctx)) return true;
      const confirmed =
        message.payload.confirmed === true ||
        (await ctx.host.confirm?.(
          t('sourceControl.deleteBranchConfirm', message.payload.branch),
          t('sourceControl.deleteBranchDetail'),
          t('sourceControl.deleteBranchAction'),
        )) !== false;
      if (!confirmed) return true;
      const result = await deleteBranch(repoRoot(ctx), message.payload.branch, { force: message.payload.force });
      await finishWriteAction(ctx, 'deleteBranch', result, t('sourceControl.branchDeleted', message.payload.branch));
      return true;
    }

    case 'sourceControlPull': {
      if (!ensureTrusted(ctx)) return true;
      await finishWriteAction(ctx, 'pull', await pullCurrentBranch(repoRoot(ctx)), t('sourceControl.pulled'));
      return true;
    }

    case 'sourceControlFetch': {
      await finishWriteAction(ctx, 'fetch', await fetchRemote(repoRoot(ctx)), t('sourceControl.fetched'));
      return true;
    }

    case 'sourceControlGenerateCommitMessage': {
      const root = repoRoot(ctx);
      try {
        const provider = await ctx.host.getDirectProvider?.();
        const generated = await generateCommitMessage(root, {
          locale: ctx.host.locale(),
          ...(provider ? { provider } : {}),
        });
        ctx.host.post({
          type: 'sourceControlDraftGenerated',
          payload: {
            requestId: message.payload.requestId,
            kind: 'commit',
            message: generated.message,
          },
        });
      } catch (error) {
        ctx.host.post({
          type: 'sourceControlDraftGenerated',
          payload: {
            requestId: message.payload.requestId,
            kind: 'commit',
            error: error instanceof Error ? error.message : String(error),
          },
        });
      }
      return true;
    }

    case 'sourceControlGeneratePrDraft': {
      const root = repoRoot(ctx);
      try {
        const provider = await ctx.host.getDirectProvider?.();
        const generated = await generatePrDraft(root, {
          locale: ctx.host.locale(),
          ...(provider ? { provider } : {}),
        });
        ctx.host.post({
          type: 'sourceControlDraftGenerated',
          payload: {
            requestId: message.payload.requestId,
            kind: 'pr',
            title: generated.title,
            body: generated.body,
          },
        });
      } catch (error) {
        ctx.host.post({
          type: 'sourceControlDraftGenerated',
          payload: {
            requestId: message.payload.requestId,
            kind: 'pr',
            error: error instanceof Error ? error.message : String(error),
          },
        });
      }
      return true;
    }

    case 'sourceControlSettlePr': {
      const cwd = ctx.host.workspacePath();
      let settleError: string | undefined;
      if (message.payload.removeWorktree && ctx.host.removeWorktree) {
        try {
          await ctx.host.removeWorktree(cwd);
        } catch (error) {
          settleError = error instanceof Error ? error.message : String(error);
        }
      }
      await ctx.refreshSourceControl({
        kind: 'settle',
        ok: !settleError,
        at: ctx.now(),
        ...(settleError ? { message: settleError } : {}),
      });
      ctx.host.post({
        type: 'toast',
        payload: settleError
          ? { level: 'error', text: t('project.worktreeRemoveFailed', settleError) }
          : { level: 'info', text: t('sourceControl.prSettled') },
      });
      ctx.pushNow();
      return true;
    }

    default:
      return false;
  }
}
