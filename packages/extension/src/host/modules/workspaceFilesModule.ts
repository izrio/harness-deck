import { mkdir, open as openFileHandle, readFile, realpath, rename as renameFs, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import type { ClientSurface, HostToWebview, SourceControlDiffMode, WebviewToHost } from '@harness-deck/shared';
import { t } from '../../i18n.ts';
import { createProxyAwareFetch } from '../../providers/proxyFetch.ts';
import { buildMobileDiffContent, buildMobileFileContent } from '../../remote/mobileDiff.ts';
import { buildImageDiffData, isImageFilePath } from '../../sourceControl/gitBranchDiff.ts';
import type { Workbench } from '../../vm/workbench.ts';
import {
  computeContentVersion,
  listWorkspaceDirectory,
  readLocalFileForPreview,
  searchWorkspaceContent,
  searchWorkspaceFiles,
} from '../../workbench/workspaceFiles.ts';
import { WorkspaceFileWatcher } from '../../workbench/WorkspaceFileWatcher.ts';
import type { ClientHub } from '../ClientHub.ts';
import type { HostPlatform } from '../HostPlatform.ts';
import { loadMarkdownImage, normalizeLocalPathInput } from '../markdownImage.ts';

export interface ClientRequestStore {
  readonly clientId: string;
  readonly surface: ClientSurface;
}

export interface WorkspaceFilesModuleDeps {
  readonly platform: HostPlatform;
  readonly clientHub: ClientHub;
  readonly post: (message: HostToWebview) => void;
  readonly log: (line: string) => void;
  readonly getWorkspacePath: () => string;
  readonly getActiveWorkspacePath: () => string | undefined;
  readonly getClientRequest: () => ClientRequestStore | undefined;
  readonly forwardOpenFileToActive: (message: WebviewToHost) => boolean;
  readonly refreshSourceControl: () => void;
  readonly fetchImpl?: typeof fetch;
}

export interface WorkspaceFilesModule {
  readonly watcher: WorkspaceFileWatcher;
  readonly mobileAwareWorkbench: Workbench;
  readonly sendInlineFile: (rawPath: string, options?: { readonly startLine?: number; readonly asText?: boolean }) => Promise<void>;
  readonly sendInlineDiff: (
    request: Parameters<Workbench['openDiff']>[0],
    meta?: {
      readonly sourceControlPath?: string;
      readonly staged?: boolean;
      readonly diffMode?: SourceControlDiffMode;
      readonly baseRef?: string;
    },
  ) => Promise<void>;
  readonly resolveRealPathInsideWorkspace: (rawPath: string, allowRoot?: boolean) => Promise<string | undefined>;
  readonly handleMessage: (message: WebviewToHost) => boolean;
  readonly dispose: () => void;
}

function formatCompactBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function createWorkspaceFilesModule(deps: WorkspaceFilesModuleDeps): WorkspaceFilesModule {
  const { platform, clientHub, post, log } = deps;

  const watcher = new WorkspaceFileWatcher({
    onChange: (dirs) => {
      post({ type: 'workspaceFilesChanged', payload: { dirs, timestamp: Date.now() } });
    },
    isActive: () => clientHub.isAnyClientVisible(),
    log,
  });

  const displayInlinePath = (rawPath: string): string => {
    if (!isAbsolute(rawPath)) return rawPath.replace(/\\/gu, '/');
    const rel = relative(deps.getWorkspacePath(), rawPath);
    return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel.replace(/\\/gu, '/') : rawPath;
  };

  const sendInlineFile = async (
    rawPath: string,
    options?: { readonly startLine?: number; readonly asText?: boolean },
  ): Promise<void> => {
    const workspacePath = deps.getWorkspacePath();
    const fullPath = isAbsolute(rawPath) ? resolve(rawPath) : resolve(workspacePath, rawPath);
    if (!isAbsolute(rawPath)) {
      const relCheck = relative(workspacePath, fullPath);
      if (relCheck.startsWith('..') || isAbsolute(relCheck)) {
        post({
          type: 'diffContent',
          payload: buildMobileFileContent(rawPath, undefined, t('open.failed', basename(rawPath), 'EACCES')),
        });
        return;
      }
    }
    const insideWorkspace = (() => {
      const rel = relative(workspacePath, fullPath);
      return !rel.startsWith('..') && !isAbsolute(rel);
    })();
    const displayPath = displayInlinePath(rawPath);
    const editable = insideWorkspace && platform.isWorkspaceTrusted();

    const diskPreview = await readLocalFileForPreview(fullPath, { ...(options?.asText ? { asText: true } : {}) });
    if (diskPreview.kind === 'media') {
      post({
        type: 'diffContent',
        payload: buildMobileFileContent(displayPath, '', undefined, {
          mediaDataUrl: diskPreview.dataUrl,
          mediaMimeType: diskPreview.mimeType,
          fileSize: diskPreview.fileSize,
        }),
      });
      return;
    }
    if (diskPreview.kind === 'binary') {
      post({
        type: 'diffContent',
        payload: buildMobileFileContent(
          displayPath,
          undefined,
          t('file.binaryUnsupported', formatCompactBytes(diskPreview.fileSize)),
          { fileSize: diskPreview.fileSize },
        ),
      });
      return;
    }
    if (diskPreview.kind === 'text') {
      post({
        type: 'diffContent',
        payload: buildMobileFileContent(displayPath, diskPreview.content, t('open.failed', basename(fullPath), 'ENOENT'), {
          editable,
          version: diskPreview.version,
          fileSize: diskPreview.fileSize,
          ...(options?.startLine !== undefined ? { startLine: options.startLine } : {}),
        }),
      });
      return;
    }

    const content = await platform.workbench.readFile(fullPath);
    const fileData = buildMobileFileContent(
      displayPath,
      content,
      t('open.failed', basename(fullPath), 'ENOENT'),
      {
        editable,
        ...(content !== undefined ? { version: computeContentVersion(content) } : {}),
        ...(options?.startLine !== undefined ? { startLine: options.startLine } : {}),
      },
    );
    post({ type: 'diffContent', payload: fileData });
  };

  const resolveDiffRootAndRel = (
    requestPath: string,
    sourceControlPath?: string,
  ): { readonly root: string; readonly relPath: string } | undefined => {
    const workspacePath = deps.getActiveWorkspacePath() || deps.getWorkspacePath();
    if (sourceControlPath) {
      const normSc = sourceControlPath.replace(/\\/gu, '/');
      const normReqPosix = resolve(requestPath).replace(/\\/gu, '/');
      const suffix = `/${normSc}`;
      if (normReqPosix.endsWith(suffix)) {
        const root = normReqPosix.slice(0, normReqPosix.length - suffix.length) || workspacePath;
        return { root, relPath: normSc };
      }
      return { root: workspacePath, relPath: normSc };
    }
    const absPath = isAbsolute(requestPath) ? resolve(requestPath) : resolve(workspacePath, requestPath);
    const rel = relative(workspacePath, absPath).replace(/\\/gu, '/');
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
      return { root: workspacePath, relPath: rel };
    }
    return undefined;
  };

  const resolveImageDiffPayload = async (
    requestPath: string,
    meta?: {
      readonly sourceControlPath?: string;
      readonly diffMode?: SourceControlDiffMode;
      readonly baseRef?: string;
    },
  ) => {
    const candidatePath = meta?.sourceControlPath ?? requestPath;
    if (!isImageFilePath(candidatePath)) return undefined;
    const loc = resolveDiffRootAndRel(requestPath, meta?.sourceControlPath);
    if (!loc) return undefined;
    return buildImageDiffData({
      root: loc.root,
      relPath: loc.relPath,
      ...(meta?.baseRef ? { baseRef: meta.baseRef } : {}),
      ...(meta?.diffMode ? { diffMode: meta.diffMode } : {}),
    });
  };

  const sendInlineDiff = async (
    request: Parameters<Workbench['openDiff']>[0],
    meta?: {
      readonly sourceControlPath?: string;
      readonly staged?: boolean;
      readonly diffMode?: SourceControlDiffMode;
      readonly baseRef?: string;
    },
  ): Promise<void> => {
    const imageDiff = await resolveImageDiffPayload(request.path, meta);
    const diffData = await buildMobileDiffContent(request, platform.workbench.readFile, {
      ...(imageDiff ?? {}),
      ...(meta?.sourceControlPath ? { sourceControlPath: meta.sourceControlPath } : {}),
      ...(meta?.staged !== undefined ? { staged: meta.staged } : {}),
      ...(meta?.diffMode ? { diffMode: meta.diffMode } : {}),
      ...(meta?.baseRef ? { baseRef: meta.baseRef } : {}),
    });
    post({
      type: 'diffContent',
      payload: {
        ...diffData,
        path: displayInlinePath(diffData.path),
      },
    });
  };

  const mobileAwareWorkbench: Workbench = {
    openDiff: async (request) => {
      const ctx = deps.getClientRequest();
      if (ctx?.surface === 'mobile-web') {
        const imageDiff = await resolveImageDiffPayload(request.path);
        const diffData = await buildMobileDiffContent(request, platform.workbench.readFile, imageDiff);
        clientHub.sendTo(ctx.clientId, { type: 'diffContent', payload: diffData });
        return;
      }
      return platform.workbench.openDiff(request);
    },
    readFile: (path) => platform.workbench.readFile(path),
    writeFile: (path, content) => platform.workbench.writeFile(path, content),
    deleteFile: (path) => platform.workbench.deleteFile(path),
    openFile: async (path, range) => {
      const ctx = deps.getClientRequest();
      if (ctx?.surface === 'mobile-web') {
        const content = await platform.workbench.readFile(path);
        const fileData = buildMobileFileContent(path, content, t('open.failed', basename(path), 'ENOENT'));
        clientHub.sendTo(ctx.clientId, { type: 'diffContent', payload: fileData });
        return;
      }
      return platform.workbench.openFile(path, range);
    },
    activeEditor: () => platform.workbench.activeEditor(),
    findFiles: (query) => platform.workbench.findFiles(query),
    dirtyFiles: () => platform.workbench.dirtyFiles(),
    saveAll: () => platform.workbench.saveAll(),
    confirm: async (message, detail, action) => {
      if (deps.getClientRequest()?.surface === 'mobile-web') return false;
      return platform.workbench.confirm(message, detail, action);
    },
    input: async (options) => {
      if (deps.getClientRequest()?.surface === 'mobile-web') return undefined;
      return platform.workbench.input(options);
    },
  };

  /**
   * 解析目标路径并沿最近存在的祖先目录做 `realpath` 校验，彻底防止符号链接逃逸工作区根目录。
   * `allowRoot: true` 时允许结果等于工作区根目录本身（用于定位上传/建目录的基准目录）。
   */
  const resolveRealPathInsideWorkspace = async (
    rawPath: string,
    allowRoot = false,
  ): Promise<string | undefined> => {
    const workspacePath = deps.getWorkspacePath();
    const resolvedWorkspace = resolve(workspacePath);
    const realRoot = await realpath(resolvedWorkspace).catch(() => resolvedWorkspace);
    const candidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(resolvedWorkspace, rawPath);
    const isLexicallyInside = (root: string): boolean => {
      const rel = relative(root, candidate);
      if (rel.startsWith('..') || isAbsolute(rel)) return false;
      return allowRoot || rel.length > 0;
    };
    if (!isLexicallyInside(resolvedWorkspace) && !isLexicallyInside(realRoot)) return undefined;

    const pendingSegments: string[] = [];
    let probe = candidate;
    while (true) {
      try {
        const resolvedBase = await realpath(probe);
        const resolvedTarget = pendingSegments.length > 0 ? resolve(resolvedBase, ...pendingSegments) : resolvedBase;
        const realRel = relative(realRoot, resolvedTarget);
        if (realRel.startsWith('..') || isAbsolute(realRel)) return undefined;
        if (!allowRoot && !realRel) return undefined;
        return resolvedTarget;
      } catch {
        const parent = dirname(probe);
        if (parent === probe) return undefined;
        pendingSegments.unshift(basename(probe));
        probe = parent;
      }
    }
  };

  const handleMessage = (message: WebviewToHost): boolean => {
    const workspacePath = deps.getWorkspacePath();

    if (message.type === 'previewFile') {
      void sendInlineFile(message.payload.path, {
        ...(message.payload.startLine !== undefined ? { startLine: message.payload.startLine } : {}),
        ...(message.payload.asText ? { asText: true } : {}),
      });
      return true;
    }

    if (message.type === 'openLocalFileInEditor') {
      void (async () => {
        if (!platform.isWorkspaceTrusted()) {
          post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return;
        }
        const rawPath = message.payload.path;
        const safeTarget = await resolveRealPathInsideWorkspace(rawPath, false);
        if (!safeTarget) {
          post({ type: 'toast', payload: { level: 'error', text: t('open.failed', basename(rawPath), 'EACCES') } });
          return;
        }
        await platform.workbench.openFile(
          safeTarget,
          message.payload.startLine !== undefined ? { startLine: message.payload.startLine } : undefined,
        );
      })();
      return true;
    }

    if (message.type === 'listWorkspaceFiles') {
      void (async () => {
        const { requestId, dirPath, query, showHidden } = message.payload;
        const trimmedQuery = query?.trim() ?? '';
        const rawDir = dirPath?.trim() ?? '';
        watcher.setWorkspace(workspacePath);
        if (!trimmedQuery && rawDir) {
          watcher.trackDirectory(rawDir);
        }
        try {
          const result = trimmedQuery
            ? await searchWorkspaceFiles(workspacePath, trimmedQuery, { ...(showHidden !== undefined ? { showHidden } : {}) })
            : await listWorkspaceDirectory(workspacePath, rawDir, { ...(showHidden !== undefined ? { showHidden } : {}) });
          post({
            type: 'workspaceFilesListed',
            payload: {
              requestId,
              dirPath: result.dirPath,
              query: trimmedQuery,
              items: result.items,
              ...(result.truncated ? { truncated: true } : {}),
            },
          });
        } catch (error) {
          post({
            type: 'workspaceFilesListed',
            payload: {
              requestId,
              dirPath: trimmedQuery ? '' : rawDir,
              query: trimmedQuery,
              items: [],
              error: error instanceof Error ? error.message : String(error),
            },
          });
        }
      })();
      return true;
    }

    if (message.type === 'searchWorkspaceContent') {
      void (async () => {
        const { requestId, query } = message.payload;
        try {
          const result = await searchWorkspaceContent(workspacePath, query);
          post({
            type: 'workspaceContentSearched',
            payload: {
              requestId,
              query: result.query,
              matches: result.matches,
              ...(result.truncated ? { truncated: true } : {}),
            },
          });
        } catch (error) {
          post({
            type: 'workspaceContentSearched',
            payload: {
              requestId,
              query: query.trim(),
              matches: [],
              error: error instanceof Error ? error.message : String(error),
            },
          });
        }
      })();
      return true;
    }

    if (message.type === 'deleteLocalFile') {
      void (async () => {
        const rawPath = message.payload.path;
        if (!platform.isWorkspaceTrusted()) {
          post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return;
        }
        try {
          const safeTarget = await resolveRealPathInsideWorkspace(rawPath, false);
          if (!safeTarget) {
            post({ type: 'toast', payload: { level: 'error', text: t('storage.deleteFailed', 'EACCES') } });
            return;
          }
          await rm(safeTarget, { recursive: message.payload.kind === 'directory', force: false });
          post({
            type: 'remoteFileActionDone',
            payload: { storageId: 'local', action: 'delete', ok: true, path: rawPath, message: t('storage.fileDeleted', basename(rawPath)) },
          });
          post({ type: 'toast', payload: { level: 'info', text: t('storage.fileDeleted', basename(rawPath)) } });
          watcher.notifyLocalMutation(dirname(rawPath) === '.' ? '' : dirname(rawPath));
          deps.refreshSourceControl();
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          post({ type: 'toast', payload: { level: 'error', text: t('storage.deleteFailed', detail) } });
        }
      })();
      return true;
    }

    if (message.type === 'createLocalFolder') {
      void (async () => {
        if (!platform.isWorkspaceTrusted()) {
          post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return;
        }
        const safeName = message.payload.name.replace(/[\\/]+/gu, '').trim();
        if (!safeName || safeName === '.' || safeName === '..' || safeName === '.git') {
          post({ type: 'toast', payload: { level: 'error', text: t('storage.mkdirFailed', 'Invalid folder name') } });
          return;
        }
        try {
          const relParent = message.payload.dirPath?.trim() ?? '';
          const rawDir = relParent ? resolve(workspacePath, relParent, safeName) : resolve(workspacePath, safeName);
          const safeTargetDir = await resolveRealPathInsideWorkspace(rawDir, false);
          if (!safeTargetDir) {
            post({ type: 'toast', payload: { level: 'error', text: t('storage.mkdirFailed', 'EACCES') } });
            return;
          }
          await mkdir(safeTargetDir, { recursive: true });
          const createdRel = relParent ? `${relParent.replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '')}/${safeName}` : safeName;
          post({
            type: 'remoteFileActionDone',
            payload: { storageId: 'local', action: 'mkdir', ok: true, path: createdRel, message: t('storage.folderCreated', safeName) },
          });
          post({ type: 'toast', payload: { level: 'info', text: t('storage.folderCreated', safeName) } });
          watcher.notifyLocalMutation(relParent);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          post({ type: 'toast', payload: { level: 'error', text: t('storage.mkdirFailed', detail) } });
        }
      })();
      return true;
    }

    if (message.type === 'createLocalFile') {
      void (async () => {
        if (!platform.isWorkspaceTrusted()) {
          post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return;
        }
        const safeName = message.payload.name.replace(/[\\/]+/gu, '').trim();
        if (!safeName || safeName === '.' || safeName === '..' || safeName === '.git') {
          post({ type: 'toast', payload: { level: 'error', text: t('storage.createFileFailed', 'Invalid file name') } });
          return;
        }
        try {
          const relParent = message.payload.dirPath?.trim() ?? '';
          const rawFile = relParent ? resolve(workspacePath, relParent, safeName) : resolve(workspacePath, safeName);
          const safeTarget = await resolveRealPathInsideWorkspace(rawFile, false);
          if (!safeTarget) {
            post({ type: 'toast', payload: { level: 'error', text: t('storage.createFileFailed', 'EACCES') } });
            return;
          }
          await mkdir(dirname(safeTarget), { recursive: true });
          const fh = await openFileHandle(safeTarget, 'wx');
          await fh.close();
          const createdRel = relParent ? `${relParent.replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '')}/${safeName}` : safeName;
          post({
            type: 'remoteFileActionDone',
            payload: { storageId: 'local', action: 'create', ok: true, path: createdRel, message: t('storage.fileCreated', safeName) },
          });
          post({ type: 'toast', payload: { level: 'info', text: t('storage.fileCreated', safeName) } });
          watcher.notifyLocalMutation(relParent);
          deps.refreshSourceControl();
          void sendInlineFile(createdRel);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          post({ type: 'toast', payload: { level: 'error', text: t('storage.createFileFailed', detail) } });
        }
      })();
      return true;
    }

    if (message.type === 'renameLocalFile') {
      void (async () => {
        if (!platform.isWorkspaceTrusted()) {
          post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return;
        }
        const oldRel = message.payload.oldPath.replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '');
        const newRel = message.payload.newPath.replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '');
        if (!oldRel || !newRel || oldRel === newRel) return;
        const oldSegments = oldRel.split('/');
        if (oldSegments.some((s) => !s || s === '.' || s === '..' || s === '.git')) {
          post({ type: 'toast', payload: { level: 'error', text: t('storage.renameFailed', 'Invalid path') } });
          return;
        }
        const segments = newRel.split('/');
        if (segments.some((s) => !s || s === '.' || s === '..' || s === '.git')) {
          post({ type: 'toast', payload: { level: 'error', text: t('storage.renameFailed', 'Invalid path') } });
          return;
        }
        if (newRel.startsWith(`${oldRel}/`)) {
          post({ type: 'toast', payload: { level: 'error', text: t('storage.renameFailed', 'Cannot move folder into itself') } });
          return;
        }
        try {
          const safeOld = await resolveRealPathInsideWorkspace(oldRel, false);
          const safeNew = await resolveRealPathInsideWorkspace(newRel, false);
          if (!safeOld || !safeNew) {
            post({ type: 'toast', payload: { level: 'error', text: t('storage.renameFailed', 'EACCES') } });
            return;
          }
          const [oldStat, newStat] = await Promise.all([
            stat(safeOld).catch(() => undefined),
            stat(safeNew).catch(() => undefined),
          ]);
          if (!oldStat) {
            post({ type: 'toast', payload: { level: 'error', text: t('storage.renameFailed', 'ENOENT') } });
            return;
          }
          if (newStat && (newStat.ino !== oldStat.ino || newStat.dev !== oldStat.dev)) {
            post({ type: 'toast', payload: { level: 'error', text: t('storage.renameFailed', 'EEXIST') } });
            return;
          }
          await mkdir(dirname(safeNew), { recursive: true });
          await renameFs(safeOld, safeNew);
          post({
            type: 'remoteFileActionDone',
            payload: {
              storageId: 'local',
              action: 'rename',
              ok: true,
              oldPath: oldRel,
              path: newRel,
              message: t('storage.fileRenamed', basename(newRel)),
            },
          });
          post({ type: 'toast', payload: { level: 'info', text: t('storage.fileRenamed', basename(newRel)) } });
          watcher.notifyLocalMutation(dirname(oldRel) === '.' ? '' : dirname(oldRel));
          watcher.notifyLocalMutation(dirname(newRel) === '.' ? '' : dirname(newRel));
          deps.refreshSourceControl();
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          post({ type: 'toast', payload: { level: 'error', text: t('storage.renameFailed', detail) } });
        }
      })();
      return true;
    }

    if (message.type === 'uploadLocalFiles') {
      void (async () => {
        if (!platform.isWorkspaceTrusted()) {
          post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return;
        }
        try {
          const rawBase = message.payload.dirPath?.trim()
            ? resolve(workspacePath, message.payload.dirPath.trim())
            : resolve(workspacePath);
          const safeBaseDir = await resolveRealPathInsideWorkspace(rawBase, true);
          if (!safeBaseDir) {
            post({ type: 'toast', payload: { level: 'error', text: t('storage.uploadFailed', 'EACCES') } });
            return;
          }
          const filesToWrite: { readonly name: string; readonly bytes: Buffer }[] = [];
          if (message.payload.files && message.payload.files.length > 0) {
            for (const f of message.payload.files) {
              filesToWrite.push({ name: basename(f.name) || f.name, bytes: Buffer.from(f.dataBase64, 'base64') });
            }
          } else {
            const picked = await platform.pickOpenDialog({
              canSelectFiles: true,
              canSelectFolders: false,
              canSelectMany: true,
              title: t('storage.uploadTitle'),
            });
            if (picked.length === 0) return;
            for (const src of picked) {
              filesToWrite.push({ name: basename(src), bytes: await readFile(src) });
            }
          }
          const targets: { readonly dest: string; readonly bytes: Buffer }[] = [];
          for (const item of filesToWrite) {
            const safeName = basename(item.name);
            const safeDest = await resolveRealPathInsideWorkspace(resolve(safeBaseDir, safeName), false);
            if (!safeDest) {
              post({ type: 'toast', payload: { level: 'error', text: t('storage.uploadFailed', 'EACCES') } });
              return;
            }
            targets.push({ dest: safeDest, bytes: item.bytes });
          }
          await mkdir(safeBaseDir, { recursive: true });
          for (const target of targets) {
            await writeFile(target.dest, target.bytes);
          }
          post({
            type: 'remoteFileActionDone',
            payload: { storageId: 'local', action: 'upload', ok: true, message: t('storage.uploaded', filesToWrite.length) },
          });
          post({ type: 'toast', payload: { level: 'info', text: t('storage.uploaded', filesToWrite.length) } });
          deps.refreshSourceControl();
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          post({ type: 'toast', payload: { level: 'error', text: t('storage.uploadFailed', detail) } });
        }
      })();
      return true;
    }

    if (message.type === 'saveWorkspaceFile') {
      void (async () => {
        const rawPath = message.payload.path;
        if (!platform.isWorkspaceTrusted()) {
          post({ type: 'fileSaved', payload: { path: rawPath, ok: false, error: t('workspace.untrusted') } });
          post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return;
        }
        const fullPath = isAbsolute(rawPath) ? resolve(rawPath) : resolve(workspacePath, rawPath);
        const relCheck = relative(workspacePath, fullPath);
        if (relCheck.startsWith('..') || isAbsolute(relCheck)) {
          post({ type: 'fileSaved', payload: { path: rawPath, ok: false, error: 'EACCES' } });
          post({ type: 'toast', payload: { level: 'error', text: t('file.saveFailed', basename(rawPath), 'EACCES') } });
          return;
        }
        try {
          const realRoot = await realpath(workspacePath).catch(() => resolve(workspacePath));
          const realTarget = await realpath(fullPath).catch(async () => {
            const realParent = await realpath(dirname(fullPath));
            return resolve(realParent, basename(fullPath));
          });
          const realRel = relative(realRoot, realTarget);
          if (realRel.startsWith('..') || isAbsolute(realRel)) {
            post({ type: 'fileSaved', payload: { path: rawPath, ok: false, error: 'EACCES' } });
            post({ type: 'toast', payload: { level: 'error', text: t('file.saveFailed', basename(rawPath), 'EACCES') } });
            return;
          }
        } catch {
          // 目标目录尚不存在时依赖后续 writeFile 报错
        }
        try {
          if (message.payload.expectedVersion && !message.payload.force) {
            const existing = await platform.workbench.readFile(fullPath);
            if (existing !== undefined && computeContentVersion(existing) !== message.payload.expectedVersion) {
              const conflictMsg = t('file.saveConflict', basename(fullPath));
              post({
                type: 'fileSaved',
                payload: { path: rawPath, ok: false, conflict: true, error: conflictMsg },
              });
              post({ type: 'toast', payload: { level: 'error', text: conflictMsg } });
              return;
            }
          }
          await platform.workbench.writeFile(fullPath, message.payload.content);
          const nextVersion = computeContentVersion(message.payload.content);
          post({ type: 'fileSaved', payload: { path: rawPath, ok: true, version: nextVersion } });
          post({ type: 'toast', payload: { level: 'info', text: t('file.saved', basename(fullPath)) } });
          watcher.notifyLocalMutation(dirname(rawPath) === '.' ? '' : dirname(rawPath));
          deps.refreshSourceControl();
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          post({ type: 'fileSaved', payload: { path: rawPath, ok: false, error: msg } });
          post({ type: 'toast', payload: { level: 'error', text: t('file.saveFailed', basename(fullPath), msg) } });
        }
      })();
      return true;
    }

    if (message.type === 'loadMarkdownImage') {
      void (async () => {
        const activeRoot = deps.getActiveWorkspacePath() ?? workspacePath;
        const fetchImpl = deps.fetchImpl ?? createProxyAwareFetch(() => platform.settings.getHttpProxy());
        const result = await loadMarkdownImage(message.payload.src, {
          workspacePath: activeRoot,
          fetchImpl,
          ...(message.payload.ifVersion ? { ifVersion: message.payload.ifVersion } : {}),
        });
        if (result.resolvedPath && activeRoot) {
          const relPath = relative(activeRoot, result.resolvedPath);
          if (relPath && !relPath.startsWith('..') && !isAbsolute(relPath)) {
            const relDir = dirname(relPath);
            if (relDir && relDir !== '.') watcher.trackDirectory(relDir);
          }
        }
        post({
          type: 'markdownImageData',
          payload: {
            src: message.payload.src,
            ...(result.dataUrl ? { dataUrl: result.dataUrl } : {}),
            ...(result.resolvedPath ? { resolvedPath: result.resolvedPath } : {}),
            ...(result.version ? { version: result.version } : {}),
            ...(result.unchanged ? { unchanged: true } : {}),
            ...(result.error ? { error: result.error } : {}),
          },
        });
      })();
      return true;
    }

    if (message.type === 'openFile') {
      const normalized = normalizeLocalPathInput(message.payload.path);
      const { startLine, endLine } = message.payload;
      const normalizedMessage: WebviewToHost = {
        type: 'openFile',
        payload: {
          path: normalized || message.payload.path,
          ...(startLine !== undefined ? { startLine } : {}),
          ...(endLine !== undefined ? { endLine } : {}),
        },
      };
      if (!deps.forwardOpenFileToActive(normalizedMessage)) {
        const targetPath =
          isAbsolute(normalizedMessage.payload.path) || /^[A-Za-z]:[\\/]/u.test(normalizedMessage.payload.path)
            ? normalizedMessage.payload.path
            : resolve(workspacePath, normalizedMessage.payload.path);
        void mobileAwareWorkbench.openFile(
          targetPath,
          startLine ? { startLine, ...(endLine ? { endLine } : {}) } : undefined,
        );
      }
      return true;
    }

    if (message.type === 'previewMarkdown') {
      void (async () => {
        const rawPath = message.payload.path;
        const normalized = normalizeLocalPathInput(rawPath) || rawPath;
        const fullPath = isAbsolute(normalized) ? resolve(normalized) : resolve(workspacePath, normalized);
        const content = await platform.workbench.readFile(fullPath);
        if (content === undefined) {
          post({
            type: 'markdownPreview',
            payload: { path: rawPath, title: basename(fullPath), error: t('open.failed', basename(fullPath), 'ENOENT') },
          });
          return;
        }
        post({
          type: 'markdownPreview',
          payload: { path: rawPath, title: basename(fullPath), content: content.slice(0, 500_000) },
        });
      })();
      return true;
    }

    return false;
  };

  return {
    watcher,
    mobileAwareWorkbench,
    sendInlineFile,
    sendInlineDiff,
    resolveRealPathInsideWorkspace,
    handleMessage,
    dispose: () => watcher.dispose(),
  };
}
