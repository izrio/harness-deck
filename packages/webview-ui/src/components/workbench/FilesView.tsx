/**
 * Kettu 风格统一「文件」工作区（FilesView / FilesWorkspace）：
 * - 点击任意文件直接在「文件」模块内部多标签打开与编辑，绝不覆盖左侧主会话区；
 * - 顶部全宽多文件标签栏（FileTabBar）：左侧固定「显示/隐藏文件列表」切换按钮，右侧多文件标签支持预览态/双击固定、同名父目录消歧、未保存圆点、审阅计数、中键/右键关闭；
 * - 响应式双栏布局（参考 Kettu `WIDE_WORKSPACE_PX = 600`）：
 *   - 宽屏（>=600px）：左侧可拖拽调宽（180–380px）的文件树栏 + 右侧文件阅读/编辑舞台；
 *   - 窄屏（<600px）：未打开文件时直接全幅展示文件树；打开文件后全幅展示舞台，点击顶栏左侧按钮从左侧滑出文件树抽屉并在选文件或点舞台时自动收起；
 * - 图标体系采用 Kettu 同源 Material Icon Theme（`@iconify-icons/material-icon-theme`，离线静态打包，支持语义彩色目录闭合/展开图标）；
 * - 支持本地懒加载目录树 + 实时监听刷新、文件名模糊搜索 + `?` 内容全文检索、本轮改动过滤、内联新建/重命名与远端存储（GCS / Drive / WebDAV）。
 */
import { copyTextToClipboard } from '../../lib/clipboard.ts';
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { splitLabel } from '@harness-deck/shared/labels';
import type {
  RemoteFileEntry,
  RemoteStorageView,
  SourceControlFileView,
  WorkspaceContentMatch,
} from '@harness-deck/shared';
import { ScrollArea } from '@/components/ui/scroll-area';
import { useIsMobile } from '../../hooks/use-mobile.ts';
import { useT } from '../../i18n.ts';
import { cn } from '../../lib/utils.ts';
import {
  closeFileTab,
  fileTabKeyFor,
  pinFileTab,
  pushLocalToast,
  requestPanelContentSearch,
  requestPanelDir,
  requestPanelFilesSearch,
  requestPrefill,
  requestRemoteFiles,
  resetPanelFiles,
  setActiveModule,
  setRightPanelTab,
  useView,
  type OpenFileTab,
} from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import { FileStageView } from './FileStageView.tsx';
import { RemoteStorageDialog } from './RemoteStorageDialog.tsx';
import { FilesDialogs } from './files/FilesDialogs.tsx';
import { FilesExplorerToolbar } from './files/FilesExplorerToolbar.tsx';
import {
  clampRailWidth,
  DEFAULT_RAIL_WIDTH,
  entryParentDir,
  isValidEntryName,
  MIN_RAIL_WIDTH,
  normalizeRelPath,
  readBrowserFileBase64,
  WIDE_WORKSPACE_PX,
  type InlineEditState,
  type PendingDeleteTarget,
} from './files/filesHelpers.tsx';
import { LocalWorkspaceExplorer } from './files/LocalWorkspaceExplorer.tsx';
import { OpenFilesTabBar } from './files/OpenFilesTabBar.tsx';
import { RemoteStorageExplorer } from './files/RemoteStorageExplorer.tsx';

export function FilesView() {
  const t = useT();
  const isMobile = useIsMobile();
  const ready = useView((s) => s.ready);
  const clientSurface = useView((s) => s.clientSurface);
  const clientScope = useView((s) => s.clientScope);
  const projects = useView((s) => s.projects);
  const sessionFolder = useView((s) => s.session.folder);
  const sessionItems = useView((s) => s.items);
  const panelFiles = useView((s) => s.panelFiles);
  const remoteStorages = useView((s) => s.remoteStorages.items);
  const remoteFiles = useView((s) => s.remoteFiles);
  const lastFileAction = useView((s) => s.lastFileAction);
  const sourceControl = useView((s) => s.workbench.sourceControl);
  const fileReviews = useView((s) => s.fileReviews);
  const openFileTabs = useView((s) => s.openFileTabs);
  const activeFileTabKey = useView((s) => s.activeFileTabKey);

  const isMobileRemote = clientSurface === 'mobile-web';
  const readOnly = isMobileRemote && clientScope === 'read-only';
  const canManageStorages = !readOnly;

  const activeFileTab: OpenFileTab | undefined = useMemo(() => {
    if (openFileTabs.length === 0) return undefined;
    return openFileTabs.find((tab) => tab.key === activeFileTabKey) ?? openFileTabs[0];
  }, [openFileTabs, activeFileTabKey]);

  const activePreviewPath = activeFileTab ? normalizeRelPath(activeFileTab.data.path) : undefined;
  const hasOpenFiles = openFileTabs.length > 0;

  // 响应式宽度观测：宽屏双栏并排（左文件栏 + 右舞台），窄屏全幅舞台 + 左侧滑出抽屉
  const workspaceRef = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(false);
  const [railPref, setRailPref] = useState<boolean>(true);
  const [drawerOpen, setDrawerOpen] = useState<boolean>(false);
  const [railWidth, setRailWidth] = useState<number>(() => {
    try {
      const saved = Number(window.localStorage.getItem('halo.files.railWidth'));
      return Number.isFinite(saved) && saved >= MIN_RAIL_WIDTH ? clampRailWidth(saved) : DEFAULT_RAIL_WIDTH;
    } catch {
      return DEFAULT_RAIL_WIDTH;
    }
  });
  const railDraggingRef = useRef(false);
  const railDragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => () => railDragCleanupRef.current?.(), []);

  useEffect(() => {
    const el = workspaceRef.current;
    if (!el || typeof ResizeObserver !== 'function') return;
    const update = () => {
      if (el.clientWidth > 0) {
        setWide(el.clientWidth >= WIDE_WORKSPACE_PX);
      }
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // 打开新文件时在窄屏下自动收起抽屉，立即聚焦文件内容
  const prevActiveKeyRef = useRef<string | undefined>(activeFileTabKey);
  useEffect(() => {
    if (activeFileTabKey && activeFileTabKey !== prevActiveKeyRef.current && !wide) {
      setDrawerOpen(false);
    }
    prevActiveKeyRef.current = activeFileTabKey;
  }, [activeFileTabKey, wide]);

  const railVisible = !hasOpenFiles ? true : wide ? railPref : drawerOpen;

  const toggleRail = () => {
    if (wide) {
      setRailPref((prev) => !prev);
    } else {
      setDrawerOpen((prev) => !prev);
    }
  };

  const startRailResize = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!wide || event.button !== 0) return;
    event.preventDefault();
    railDragCleanupRef.current?.();
    const startX = event.clientX;
    const startW = railWidth;
    railDraggingRef.current = true;
    const prevSelect = document.body.style.userSelect;
    document.body.style.userSelect = 'none';

    const onMove = (ev: MouseEvent) => {
      if (!railDraggingRef.current) return;
      setRailWidth(clampRailWidth(startW + (ev.clientX - startX)));
    };
    const cleanup = () => {
      railDraggingRef.current = false;
      document.body.style.userSelect = prevSelect;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onEnd);
      if (railDragCleanupRef.current === cleanup) {
        railDragCleanupRef.current = null;
      }
    };
    const onEnd = (ev: MouseEvent) => {
      if (!railDraggingRef.current) return;
      cleanup();
      const nextW = clampRailWidth(startW + (ev.clientX - startX));
      setRailWidth(nextW);
      try {
        window.localStorage.setItem('halo.files.railWidth', String(nextW));
      } catch {
        // ignore
      }
    };
    railDragCleanupRef.current = cleanup;
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onEnd);
  };

  const [selectedSource, setSelectedSource] = useState<string>('local');
  const [remoteDirPath, setRemoteDirPath] = useState<string>('');
  const [query, setQuery] = useState('');
  const [searchMode, setSearchMode] = useState<'file' | 'content'>('file');
  const [scope, setScope] = useState<'all' | 'turn'>('all');
  const [showHidden, setShowHidden] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem('halo.files.showHidden');
      return saved === null ? true : saved !== 'false';
    } catch {
      return true;
    }
  });
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const expandedDirsRef = useRef<Record<string, boolean>>({});
  expandedDirsRef.current = expandedDirs;
  const [inlineEdit, setInlineEdit] = useState<InlineEditState | null>(null);
  const [storageDialogOpen, setStorageDialogOpen] = useState(false);
  const [editingStorage, setEditingStorage] = useState<RemoteStorageView | null>(null);
  const [mkdirOpen, setMkdirOpen] = useState(false);
  const [mkdirName, setMkdirName] = useState('');
  const [pendingDelete, setPendingDelete] = useState<PendingDeleteTarget | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const lastActionSeqRef = useRef<number>(0);
  const lastFsVersionRef = useRef<number>(panelFiles.fsVersion);
  const lastWorkspaceScopeRef = useRef<string | undefined>(undefined);

  const activeStorage = useMemo(
    () => (selectedSource === 'local' ? undefined : remoteStorages.find((s) => s.id === selectedSource)),
    [selectedSource, remoteStorages],
  );
  const effectiveSource = activeStorage ? activeStorage.id : 'local';

  const workspaceScopeKey = useMemo(() => {
    const env = projects.activeEnvironment;
    if (env?.kind === 'cloud') {
      return `cloud:${env.envId}:${env.status}:${env.remoteProjectPath ?? ''}:${sessionFolder ?? ''}`;
    }
    return `local:${projects.currentPath ?? ''}:${sessionFolder ?? ''}`;
  }, [projects.activeEnvironment, projects.currentPath, sessionFolder]);

  const turnTouchedPaths = useMemo(() => {
    const set = new Set<string>();
    const rootNorm = (sessionFolder || projects.currentPath || '').replace(/\\/gu, '/').replace(/\/+$/u, '');
    const toRel = (raw: string): string | undefined => {
      const norm = raw.replace(/\\/gu, '/').trim();
      if (!norm) return undefined;
      if (rootNorm && norm.startsWith(`${rootNorm}/`)) {
        return normalizeRelPath(norm.slice(rootNorm.length + 1));
      }
      if (!norm.startsWith('/') && !/^[a-zA-Z]:/u.test(norm)) {
        return normalizeRelPath(norm);
      }
      return undefined;
    };
    let lastUserIdx = -1;
    for (let i = sessionItems.length - 1; i >= 0; i -= 1) {
      if (sessionItems[i]?.kind === 'user') {
        lastUserIdx = i;
        break;
      }
    }
    for (let i = Math.max(0, lastUserIdx + 1); i < sessionItems.length; i += 1) {
      const item = sessionItems[i];
      if (!item) continue;
      if (item.kind === 'changes') {
        for (const f of item.files) {
          const rel = toRel(f.path);
          if (rel) set.add(rel);
        }
      } else if (item.kind === 'activity' && item.variant === 'edit') {
        const { detail } = splitLabel(item.label);
        const rel = toRel(detail || item.label);
        if (rel) set.add(rel);
      }
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [sessionItems, sessionFolder, projects.currentPath]);

  useEffect(() => {
    if (turnTouchedPaths.length === 0 && scope === 'turn') {
      setScope('all');
    }
  }, [turnTouchedPaths.length, scope]);

  useEffect(() => {
    if (selectedSource !== 'local' && !activeStorage) {
      setSelectedSource('local');
      setRemoteDirPath('');
    }
  }, [selectedSource, activeStorage]);

  const activeStorageConfigKey = activeStorage
    ? `${activeStorage.kind}:${activeStorage.endpoint ?? ''}:${activeStorage.bucket ?? ''}:${activeStorage.rootPath ?? ''}:${activeStorage.username ?? ''}:${String(activeStorage.hasSecret)}`
    : '';

  const showHiddenParam = showHidden ? undefined : false;

  const refreshLocalTree = (onlyDirs?: readonly string[]) => {
    if (onlyDirs && onlyDirs.length > 0) {
      const toRefresh = new Set<string>();
      for (const d of onlyDirs) {
        const norm = normalizeRelPath(d);
        if (!norm || expandedDirsRef.current[norm]) {
          toRefresh.add(norm);
        }
      }
      if (toRefresh.size === 0) toRefresh.add('');
      for (const dir of toRefresh) {
        requestPanelDir(dir, showHiddenParam);
      }
      return;
    }
    requestPanelDir('', showHiddenParam);
    for (const [dirPath, isExpanded] of Object.entries(expandedDirsRef.current)) {
      if (isExpanded && dirPath) {
        requestPanelDir(dirPath, showHiddenParam);
      }
    }
  };

  useEffect(() => {
    if (!ready) return;
    const trimmed = query.trim();
    if (effectiveSource === 'local') {
      const scopeChanged =
        lastWorkspaceScopeRef.current !== undefined && lastWorkspaceScopeRef.current !== workspaceScopeKey;
      lastWorkspaceScopeRef.current = workspaceScopeKey;
      if (scopeChanged) {
        setExpandedDirs({});
        expandedDirsRef.current = {};
        setInlineEdit(null);
        resetPanelFiles();
      }
      if (!trimmed) {
        requestPanelDir('', showHiddenParam);
        if (!scopeChanged) {
          for (const [dirPath, isExpanded] of Object.entries(expandedDirsRef.current)) {
            if (isExpanded && dirPath) {
              requestPanelDir(dirPath, showHiddenParam);
            }
          }
        }
        return;
      }
      if (searchMode === 'content') {
        const timer = setTimeout(() => requestPanelContentSearch(trimmed), 220);
        return () => clearTimeout(timer);
      }
      const timer = setTimeout(() => requestPanelFilesSearch(trimmed, showHiddenParam), 150);
      return () => clearTimeout(timer);
    }
    if (!trimmed) {
      requestRemoteFiles(effectiveSource, remoteDirPath, '');
      return;
    }
    const timer = setTimeout(() => requestRemoteFiles(effectiveSource, remoteDirPath, trimmed), 200);
    return () => clearTimeout(timer);
  }, [ready, effectiveSource, activeStorageConfigKey, remoteDirPath, query, searchMode, showHidden, workspaceScopeKey]);

  useEffect(() => {
    if (panelFiles.fsVersion === lastFsVersionRef.current) return;
    lastFsVersionRef.current = panelFiles.fsVersion;
    if (effectiveSource !== 'local' || !ready) return;
    const trimmed = query.trim();
    if (trimmed) {
      if (searchMode === 'content') {
        requestPanelContentSearch(trimmed);
      } else {
        requestPanelFilesSearch(trimmed, showHiddenParam);
      }
    } else {
      refreshLocalTree(panelFiles.changedDirs);
    }
  }, [panelFiles.fsVersion, effectiveSource, ready, query, searchMode, showHidden]);

  useEffect(() => {
    if (!lastFileAction || lastFileAction.n === lastActionSeqRef.current) return;
    lastActionSeqRef.current = lastFileAction.n;
    if (!lastFileAction.ok || lastFileAction.action === 'download' || lastFileAction.action === 'test') return;
    const trimmed = query.trim();
    if (lastFileAction.storageId === 'local' && effectiveSource === 'local') {
      if (trimmed) {
        if (searchMode === 'content') {
          requestPanelContentSearch(trimmed);
        } else {
          requestPanelFilesSearch(trimmed, showHiddenParam);
        }
      } else {
        refreshLocalTree();
      }
    } else if (lastFileAction.storageId === effectiveSource) {
      requestRemoteFiles(effectiveSource, remoteDirPath, trimmed);
    }
  }, [lastFileAction, effectiveSource, remoteDirPath, query, searchMode, showHidden]);

  const statusByPath = useMemo(() => {
    const map = new Map<string, SourceControlFileView['status']>();
    for (const file of sourceControl?.files ?? []) {
      map.set(file.path.replace(/\\/gu, '/'), file.status);
    }
    return map;
  }, [sourceControl?.files]);

  const dirtyDirSet = useMemo(() => {
    const set = new Set<string>();
    for (const filePath of statusByPath.keys()) {
      const parts = filePath.split('/');
      for (let i = 0; i < parts.length - 1; i += 1) {
        set.add(parts.slice(0, i + 1).join('/'));
      }
    }
    return set;
  }, [statusByPath]);

  const reviewCountByPath = useMemo(() => {
    const map = new Map<string, number>();
    for (const note of fileReviews) {
      const key = normalizeRelPath(note.path);
      map.set(key, (map.get(key) ?? 0) + 1);
    }
    return map;
  }, [fileReviews]);

  const duplicateTabTitles = useMemo(() => {
    const counts = new Map<string, number>();
    for (const tab of openFileTabs) {
      counts.set(tab.data.title, (counts.get(tab.data.title) ?? 0) + 1);
    }
    const dups = new Set<string>();
    for (const [title, count] of counts) {
      if (count > 1) dups.add(title);
    }
    return dups;
  }, [openFileTabs]);

  const groupedContentMatches = useMemo(() => {
    const groups = new Map<string, WorkspaceContentMatch[]>();
    for (const match of panelFiles.contentSearch.matches) {
      const norm = normalizeRelPath(match.path);
      const list = groups.get(norm);
      if (list) {
        list.push(match);
      } else {
        groups.set(norm, [match]);
      }
    }
    return [...groups.entries()];
  }, [panelFiles.contentSearch.matches]);

  const toggleShowHidden = () => {
    setShowHidden((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem('halo.files.showHidden', String(next));
      } catch {
        // ignore
      }
      return next;
    });
  };

  const toggleDir = (dirPath: string) => {
    const normalized = normalizeRelPath(dirPath);
    const willExpand = !expandedDirs[normalized];
    setExpandedDirs((prev) => ({ ...prev, [normalized]: willExpand }));
    if (willExpand) {
      const cached = panelFiles.dirs[normalized];
      if (!cached || (!cached.loaded && !cached.loading)) {
        requestPanelDir(normalized, showHiddenParam);
      }
    }
  };

  const collapseAllDirs = () => {
    setExpandedDirs({});
    expandedDirsRef.current = {};
  };

  const revealDirInTree = (dirPath: string) => {
    const normalized = normalizeRelPath(dirPath);
    if (!normalized) return;
    const parts = normalized.split('/');
    const nextExpanded: Record<string, boolean> = { ...expandedDirsRef.current };
    for (let i = 0; i < parts.length; i += 1) {
      const ancestor = parts.slice(0, i + 1).join('/');
      nextExpanded[ancestor] = true;
    }
    setExpandedDirs(nextExpanded);
    expandedDirsRef.current = nextExpanded;
    setQuery('');
  };

  const previewLocalFile = (path: string, startLine?: number, pin = false) => {
    postToHost({
      type: 'previewFile',
      payload: { path, ...(startLine !== undefined ? { startLine } : {}) },
    });
    if (pin) {
      const existing = openFileTabs.find((tab) => normalizeRelPath(tab.data.path) === normalizeRelPath(path));
      if (existing) pinFileTab(existing.key);
    }
    if (!wide) setDrawerOpen(false);
  };

  const openInIdeEditor = (path: string, startLine?: number) => {
    postToHost({
      type: 'openLocalFileInEditor',
      payload: { path, ...(startLine !== undefined ? { startLine } : {}) },
    });
  };

  const openGitDiffForFile = (path: string) => {
    postToHost({ type: 'openSourceControlDiff', payload: { path } });
  };

  const openDirInTerminal = (dirPath: string) => {
    if (readOnly) return;
    const base = (sessionFolder || projects.currentPath || '').replace(/\\/gu, '/').replace(/\/+$/u, '');
    const targetCwd = base && dirPath ? `${base}/${dirPath}` : base || undefined;
    postToHost({
      type: 'terminalCreate',
      payload: targetCwd ? { cwd: targetCwd } : {},
    });
    setRightPanelTab('terminal', { skipAutoCreate: true });
  };

  const mentionInChat = (path: string) => {
    setActiveModule('sessions');
    requestPrefill(`@${path} `, 'append');
  };

  const copyRelativePath = (path: string) => {
    void copyTextToClipboard(path).then((ok) => {
      if (ok) pushLocalToast('info', t('wb.rightPanel.filesPathCopied'));
    });
  };

  const startInlineCreate = (kind: 'create-file' | 'create-folder', dirPath: string) => {
    if (readOnly) return;
    const norm = normalizeRelPath(dirPath);
    if (norm && !expandedDirs[norm]) {
      setExpandedDirs((prev) => ({ ...prev, [norm]: true }));
      if (!panelFiles.dirs[norm]?.loaded) {
        requestPanelDir(norm, showHiddenParam);
      }
    }
    setScope('all');
    setQuery('');
    setInlineEdit({ kind, dirPath: norm });
  };

  const startInlineRename = (path: string, entryKind: 'file' | 'directory') => {
    if (readOnly) return;
    setInlineEdit({ kind: 'rename', path: normalizeRelPath(path), entryKind });
  };

  const commitInlineEdit = (value: string) => {
    const edit = inlineEdit;
    setInlineEdit(null);
    if (!edit) return;
    const trimmed = value.trim();
    if (!isValidEntryName(trimmed)) return;
    if (edit.kind === 'create-file') {
      postToHost({
        type: 'createLocalFile',
        payload: { ...(edit.dirPath ? { dirPath: edit.dirPath } : {}), name: trimmed },
      });
    } else if (edit.kind === 'create-folder') {
      postToHost({
        type: 'createLocalFolder',
        payload: { ...(edit.dirPath ? { dirPath: edit.dirPath } : {}), name: trimmed },
      });
    } else if (edit.kind === 'rename') {
      const parent = entryParentDir(edit.path);
      const nextPath = parent ? `${parent}/${trimmed}` : trimmed;
      if (nextPath === edit.path) return;
      postToHost({
        type: 'renameLocalFile',
        payload: { oldPath: edit.path, newPath: nextPath },
      });
    }
  };

  const previewRemoteEntry = (storageId: string, entry: RemoteFileEntry) => {
    postToHost({
      type: 'previewRemoteFile',
      payload: { storageId, entryId: entry.id, path: entry.path, name: entry.name },
    });
    if (!wide) setDrawerOpen(false);
  };

  const downloadRemoteEntry = (storageId: string, entry: RemoteFileEntry) => {
    postToHost({
      type: 'downloadRemoteFile',
      payload: { storageId, entryId: entry.id, path: entry.path, name: entry.name },
    });
  };

  const triggerUpload = () => {
    if (readOnly) return;
    if (isMobileRemote) {
      fileInputRef.current?.click();
      return;
    }
    if (effectiveSource === 'local') {
      postToHost({ type: 'uploadLocalFiles', payload: {} });
    } else {
      postToHost({
        type: 'uploadRemoteFiles',
        payload: { storageId: effectiveSource, ...(remoteDirPath ? { dirPath: remoteDirPath } : {}) },
      });
    }
  };

  const handleBrowserFilePicked = async (event: ChangeEvent<HTMLInputElement>) => {
    const picked = Array.from(event.target.files ?? []);
    event.target.value = '';
    if (picked.length === 0) return;
    const encoded = await Promise.all(
      picked.slice(0, 20).map(async (file) => ({
        name: file.name,
        dataBase64: await readBrowserFileBase64(file),
        ...(file.type ? { mimeType: file.type } : {}),
      })),
    );
    if (effectiveSource === 'local') {
      postToHost({ type: 'uploadLocalFiles', payload: { files: encoded } });
    } else {
      postToHost({
        type: 'uploadRemoteFiles',
        payload: {
          storageId: effectiveSource,
          ...(remoteDirPath ? { dirPath: remoteDirPath } : {}),
          files: encoded,
        },
      });
    }
  };

  const handleCreateFolder = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = mkdirName.trim();
    if (!trimmed) return;
    if (effectiveSource === 'local') {
      postToHost({ type: 'createLocalFolder', payload: { name: trimmed } });
    } else {
      postToHost({
        type: 'createRemoteFolder',
        payload: { storageId: effectiveSource, ...(remoteDirPath ? { dirPath: remoteDirPath } : {}), name: trimmed },
      });
    }
    setMkdirName('');
    setMkdirOpen(false);
  };

  const confirmDelete = () => {
    if (!pendingDelete) return;
    if (pendingDelete.source === 'local') {
      const targetTabKey = fileTabKeyFor({ path: pendingDelete.path, title: pendingDelete.name, kind: 'file' });
      if (openFileTabs.some((tab) => tab.key === targetTabKey)) {
        closeFileTab(targetTabKey);
      }
      if (pendingDelete.kind === 'directory') {
        for (const tab of openFileTabs) {
          if (normalizeRelPath(tab.data.path).startsWith(`${pendingDelete.path}/`)) {
            closeFileTab(tab.key);
          }
        }
        setExpandedDirs((prev) => {
          const next: Record<string, boolean> = {};
          for (const [key, val] of Object.entries(prev)) {
            if (key !== pendingDelete.path && !key.startsWith(`${pendingDelete.path}/`)) {
              next[key] = val;
            }
          }
          expandedDirsRef.current = next;
          return next;
        });
      }
      postToHost({
        type: 'deleteLocalFile',
        payload: { path: pendingDelete.path, kind: pendingDelete.kind },
      });
    } else {
      const targetTabKey = fileTabKeyFor({ path: pendingDelete.entry.path, title: pendingDelete.entry.name, kind: 'file' });
      if (openFileTabs.some((tab) => tab.key === targetTabKey)) {
        closeFileTab(targetTabKey);
      }
      postToHost({
        type: 'deleteRemoteFile',
        payload: {
          storageId: pendingDelete.storageId,
          entryId: pendingDelete.entry.id,
          path: pendingDelete.entry.path,
          name: pendingDelete.entry.name,
          kind: pendingDelete.entry.kind,
        },
      });
    }
    setPendingDelete(null);
  };

  const refreshCurrent = () => {
    const trimmed = query.trim();
    if (effectiveSource === 'local') {
      if (trimmed) {
        if (searchMode === 'content') {
          requestPanelContentSearch(trimmed);
        } else {
          requestPanelFilesSearch(trimmed, showHiddenParam);
        }
      } else {
        refreshLocalTree();
      }
    } else {
      requestRemoteFiles(effectiveSource, remoteDirPath, trimmed);
    }
  };

  const handleSearchChange = (raw: string) => {
    if (effectiveSource === 'local' && searchMode === 'file' && raw.startsWith('?')) {
      setSearchMode('content');
      setQuery(raw.slice(1));
      return;
    }
    setQuery(raw);
  };

  const trimmedQuery = query.trim();
  const hasExpandedDirs = Object.values(expandedDirs).some(Boolean);

  // 文件树 Explorer 内容（宽屏停靠在左侧，窄屏未开文件时铺满 / 开文件时从左侧抽屉滑出）
  const explorerContent = (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-sidebar" data-testid="files-explorer-rail">
      <FilesExplorerToolbar
        effectiveSource={effectiveSource}
        activeStorage={activeStorage}
        remoteStorages={remoteStorages}
        remoteBreadcrumbs={remoteFiles.breadcrumbs}
        canManageStorages={canManageStorages}
        readOnly={readOnly}
        query={query}
        searchMode={searchMode}
        scope={scope}
        turnTouchedCount={turnTouchedPaths.length}
        hasExpandedDirs={hasExpandedDirs}
        showHidden={showHidden}
        onSelectSource={(next) => {
          setSelectedSource(next);
          setRemoteDirPath('');
          setQuery('');
          setSearchMode('file');
          setInlineEdit(null);
        }}
        onEditStorage={(storage) => {
          setEditingStorage(storage);
          setStorageDialogOpen(true);
        }}
        onAddStorage={() => {
          setEditingStorage(null);
          setStorageDialogOpen(true);
        }}
        onSearchChange={handleSearchChange}
        onClearQuery={() => setQuery('')}
        onSearchModeChange={setSearchMode}
        onTriggerUpload={triggerUpload}
        onOpenMkdir={() => {
          setMkdirName('');
          setMkdirOpen(true);
        }}
        onRefresh={refreshCurrent}
        onScopeChange={setScope}
        onNewRootFile={() => startInlineCreate('create-file', '')}
        onCollapseAll={collapseAllDirs}
        onToggleShowHidden={toggleShowHidden}
        onSelectRemoteBreadcrumb={setRemoteDirPath}
      />

      <ScrollArea className="min-h-0 flex-1">
        <div className="flex flex-col px-2 py-2">
          {effectiveSource === 'local' ? (
            <LocalWorkspaceExplorer
              trimmedQuery={trimmedQuery}
              searchMode={searchMode}
              scope={scope}
              turnTouchedPaths={turnTouchedPaths}
              dirs={panelFiles.dirs}
              expandedDirs={expandedDirs}
              searchState={panelFiles.search}
              contentSearchState={panelFiles.contentSearch}
              groupedContentMatches={groupedContentMatches}
              activePreviewPath={activePreviewPath}
              statusByPath={statusByPath}
              dirtyDirSet={dirtyDirSet}
              reviewCountByPath={reviewCountByPath}
              inlineEdit={inlineEdit}
              readOnly={readOnly}
              onToggleDir={toggleDir}
              onRevealDir={revealDirInTree}
              onPreviewFile={previewLocalFile}
              onOpenInEditor={openInIdeEditor}
              onShowDiff={openGitDiffForFile}
              onOpenInTerminal={openDirInTerminal}
              onMention={mentionInChat}
              onCopyPath={copyRelativePath}
              onStartCreate={startInlineCreate}
              onStartRename={startInlineRename}
              onCommitInline={commitInlineEdit}
              onCancelInline={() => setInlineEdit(null)}
              onRequestDelete={setPendingDelete}
            />
          ) : (
            <RemoteStorageExplorer
              storageId={effectiveSource}
              items={remoteFiles.items}
              loading={remoteFiles.loading}
              error={remoteFiles.error}
              trimmedQuery={trimmedQuery}
              activePreviewPath={activePreviewPath}
              readOnly={readOnly}
              onEnterDir={(dir) => {
                setRemoteDirPath(dir);
                setQuery('');
              }}
              onPreviewEntry={previewRemoteEntry}
              onDownloadEntry={downloadRemoteEntry}
              onRequestDelete={setPendingDelete}
            />
          )}
        </div>
      </ScrollArea>
    </div>
  );

  return (
    <div ref={workspaceRef} className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="right-panel-files">
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => void handleBrowserFilePicked(e)}
      />

      {/* 顶部全宽多文件标签栏：左侧文件树开关 + 多文件标签（打开文件后展示） */}
      {hasOpenFiles ? (
        <OpenFilesTabBar
          openFileTabs={openFileTabs}
          activeFileTab={activeFileTab}
          railVisible={railVisible}
          wide={wide}
          duplicateTabTitles={duplicateTabTitles}
          reviewCountByPath={reviewCountByPath}
          onToggleRail={toggleRail}
          onCloseDrawer={() => setDrawerOpen(false)}
          onMentionInChat={mentionInChat}
          onCopyRelativePath={copyRelativePath}
        />
      ) : null}

      {/* 主体：未开文件时直接展示文件树；打开文件后宽屏左目录+右舞台、窄屏舞台+左侧抽屉 */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {!hasOpenFiles ? (
          explorerContent
        ) : wide ? (
          <>
            {railVisible ? (
              <>
                <aside
                  style={{ width: `${railWidth}px` }}
                  aria-label={t('wb.rightPanel.files')}
                  className="flex min-h-0 shrink-0 flex-col overflow-hidden"
                >
                  {explorerContent}
                </aside>
                <div
                  role="separator"
                  aria-orientation="vertical"
                  onMouseDown={startRailResize}
                  onDoubleClick={() => setRailWidth(DEFAULT_RAIL_WIDTH)}
                  className="group relative w-1 shrink-0 cursor-col-resize bg-sidebar-border/80 transition-colors hover:bg-accent/60"
                />
              </>
            ) : null}
            <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              {activeFileTab ? <FileStageView key={activeFileTab.key} tab={activeFileTab} /> : null}
            </div>
          </>
        ) : (
          <>
            <div
              className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
              onMouseDown={() => {
                if (drawerOpen) setDrawerOpen(false);
              }}
            >
              {activeFileTab ? <FileStageView key={activeFileTab.key} tab={activeFileTab} /> : null}
            </div>
            {drawerOpen ? (
              <aside
                aria-label={t('wb.rightPanel.files')}
                data-testid="files-explorer-drawer"
                onMouseDown={(e) => e.stopPropagation()}
                className={cn(
                  'absolute inset-y-0 left-0 z-20 flex max-w-[88%] flex-col overflow-hidden border-r border-line bg-sidebar shadow-raised',
                  isMobile ? 'w-[280px]' : 'w-[260px]',
                )}
              >
                {explorerContent}
              </aside>
            ) : null}
          </>
        )}
      </div>

      <RemoteStorageDialog
        open={storageDialogOpen}
        onOpenChange={setStorageDialogOpen}
        editing={editingStorage}
        onConnected={(id) => {
          setSelectedSource(id);
          setRemoteDirPath('');
          setQuery('');
        }}
        onDeleted={(id) => {
          if (selectedSource === id) {
            setSelectedSource('local');
            setRemoteDirPath('');
          }
        }}
      />

      <FilesDialogs
        mkdirOpen={mkdirOpen}
        mkdirName={mkdirName}
        pendingDelete={pendingDelete}
        onMkdirOpenChange={setMkdirOpen}
        onMkdirNameChange={setMkdirName}
        onCreateFolder={handleCreateFolder}
        onCloseDelete={() => setPendingDelete(null)}
        onConfirmDelete={confirmDelete}
      />
    </div>
  );
}
