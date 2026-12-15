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
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';
import { splitLabel } from '@harness-deck/shared/labels';
import type {
  RemoteFileEntry,
  RemoteStorageView,
  SourceControlFileView,
  WorkspaceContentMatch,
} from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useIsMobile } from '../../hooks/use-mobile.ts';
import { useT } from '../../i18n.ts';
import { cn } from '../../lib/utils.ts';
import {
  closeAllFileTabs,
  closeFileTab,
  closeOtherFileTabs,
  fileTabKeyFor,
  pinFileTab,
  pushLocalToast,
  requestPanelContentSearch,
  requestPanelDir,
  requestPanelFilesSearch,
  requestPrefill,
  requestRemoteFiles,
  resetPanelFiles,
  selectFileTab,
  setActiveModule,
  setRightPanelTab,
  useView,
  type OpenFileTab,
  type PanelDirState,
} from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import {
  AtSignIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  CollapseAllIcon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  EyeIcon,
  EyeOffIcon,
  FilePlusIcon,
  FileSearchIcon,
  FileTypeIcon,
  FolderPlusIcon,
  FolderTreeIcon,
  GitCompareIcon,
  HardDriveIcon,
  PencilIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
  TerminalIcon,
  TextSearchIcon,
  TrashIcon,
  UploadIcon,
} from '../icons.tsx';
import { StorageVendorLogo } from '../StorageVendorLogo.tsx';
import { FileStageView } from './FileStageView.tsx';
import { RemoteStorageDialog } from './RemoteStorageDialog.tsx';

/** 达到该宽度时右侧文件列表与文件阅读区并排停靠；低于该宽度时切换为右侧抽屉（参考 Kettu）。 */
const WIDE_WORKSPACE_PX = 600;
const MIN_RAIL_WIDTH = 180;
const DEFAULT_RAIL_WIDTH = 236;
const MAX_RAIL_WIDTH = 380;

function clampRailWidth(raw: number): number {
  return Math.max(MIN_RAIL_WIDTH, Math.min(MAX_RAIL_WIDTH, Math.round(raw)));
}

function normalizeRelPath(raw: string): string {
  return raw.replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '');
}

function entryBaseName(normalizedPath: string): string {
  const slash = normalizedPath.lastIndexOf('/');
  return slash >= 0 ? normalizedPath.slice(slash + 1) : normalizedPath;
}

function entryParentDir(normalizedPath: string): string {
  const slash = normalizedPath.lastIndexOf('/');
  return slash >= 0 ? normalizedPath.slice(0, slash) : '';
}

function formatFileSize(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

async function readBrowserFileBase64(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function isValidEntryName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return false;
  if (trimmed === '.' || trimmed === '..' || trimmed === '.git') return false;
  return !/[\\/]/u.test(trimmed);
}

function renderHighlightedText(text: string, query: string): ReactNode {
  const needle = query.trim().toLowerCase();
  if (!needle) return text;
  const lower = text.toLowerCase();
  const idx = lower.indexOf(needle);
  if (idx >= 0) {
    return (
      <>
        {text.slice(0, idx)}
        <mark className="rounded-xs bg-accent-tint px-0.5 text-ink">{text.slice(idx, idx + needle.length)}</mark>
        {text.slice(idx + needle.length)}
      </>
    );
  }
  return text;
}

const STATUS_BADGE_MAP: Record<SourceControlFileView['status'], { readonly letter: string; readonly cls: string }> = {
  modified: { letter: 'M', cls: 'text-orange' },
  added: { letter: 'A', cls: 'text-green' },
  deleted: { letter: 'D', cls: 'text-red' },
  renamed: { letter: 'R', cls: 'text-accent-ink' },
  untracked: { letter: 'U', cls: 'text-green' },
  conflicted: { letter: '!', cls: 'text-red' },
};

type PendingDeleteTarget =
  | { readonly source: 'local'; readonly path: string; readonly name: string; readonly kind: 'file' | 'directory' }
  | { readonly source: 'remote'; readonly storageId: string; readonly entry: RemoteFileEntry };

type InlineEditState =
  | { readonly kind: 'create-file'; readonly dirPath: string }
  | { readonly kind: 'create-folder'; readonly dirPath: string }
  | { readonly kind: 'rename'; readonly path: string; readonly entryKind: 'file' | 'directory' };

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

  // 响应式宽度观测：宽屏双栏并排（左舞台 + 右文件栏），窄屏全幅舞台 + 右侧滑出抽屉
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
    const startX = event.clientX;
    const startW = railWidth;
    railDraggingRef.current = true;
    const prevSelect = document.body.style.userSelect;
    document.body.style.userSelect = 'none';

    const onMove = (ev: MouseEvent) => {
      if (!railDraggingRef.current) return;
      setRailWidth(clampRailWidth(startW + (ev.clientX - startX)));
    };
    const onEnd = (ev: MouseEvent) => {
      if (!railDraggingRef.current) return;
      railDraggingRef.current = false;
      document.body.style.userSelect = prevSelect;
      const nextW = clampRailWidth(startW + (ev.clientX - startX));
      setRailWidth(nextW);
      try {
        window.localStorage.setItem('halo.files.railWidth', String(nextW));
      } catch {
        // ignore
      }
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onEnd);
    };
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
      if (sessionItems[i]!.kind === 'user') {
        lastUserIdx = i;
        break;
      }
    }
    for (let i = Math.max(0, lastUserIdx + 1); i < sessionItems.length; i += 1) {
      const item = sessionItems[i]!;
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
    void navigator.clipboard
      ?.writeText(path)
      .then(() => {
        pushLocalToast('info', t('wb.rightPanel.filesPathCopied'));
      })
      .catch(() => undefined);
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
  const rootDirState = panelFiles.dirs[''];
  const searchState = panelFiles.search;
  const contentSearchState = panelFiles.contentSearch;
  const hasExpandedDirs = Object.values(expandedDirs).some(Boolean);

  // 文件树 Explorer 内容（宽屏停靠在左侧，窄屏未开文件时铺满 / 开文件时从左侧抽屉滑出）
  const explorerContent = (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-sidebar" data-testid="files-explorer-rail">
      {/* 来源切换栏：本地工作区 / Google Cloud Storage / Google Drive / WebDAV */}
      <div className="flex shrink-0 items-center gap-1.5 border-b border-sidebar-border px-2.5 py-2">
        <Select
          value={effectiveSource}
          onValueChange={(next) => {
            setSelectedSource(next);
            setRemoteDirPath('');
            setQuery('');
            setSearchMode('file');
            setInlineEdit(null);
          }}
        >
          <SelectTrigger
            size="sm"
            data-testid="right-panel-files-source"
            className="min-w-0 flex-1 bg-surface/90 text-body-sm"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="local">
              <span className="inline-flex items-center gap-1.5">
                <HardDriveIcon className="size-3.5 text-ink-3" />
                <span>{t('wb.rightPanel.filesSourceLocal')}</span>
              </span>
            </SelectItem>
            {remoteStorages.map((storage) => (
              <SelectItem key={storage.id} value={storage.id}>
                <span className="inline-flex items-center gap-1.5">
                  <StorageVendorLogo kind={storage.kind} size="sm" />
                  <span className="truncate">{storage.name}</span>
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        {activeStorage && canManageStorages ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid="right-panel-files-edit-storage"
            aria-label={t('wb.rightPanel.filesEditStorage')}
            title={t('wb.rightPanel.filesEditStorage')}
            onClick={() => {
              setEditingStorage(activeStorage);
              setStorageDialogOpen(true);
            }}
            className="shrink-0 text-ink-2 hover:text-ink"
          >
            <PencilIcon className="size-3.5" />
          </Button>
        ) : null}

        {canManageStorages ? (
          <Button
            type="button"
            variant="outline"
            size="icon-sm"
            data-testid="right-panel-files-add-storage"
            aria-label={t('wb.rightPanel.filesAddStorage')}
            title={t('wb.rightPanel.filesAddStorage')}
            onClick={() => {
              setEditingStorage(null);
              setStorageDialogOpen(true);
            }}
            className="shrink-0"
          >
            <PlusIcon className="size-3.5" />
          </Button>
        ) : null}
      </div>

      {/* 搜索与模式切换 + 常用文件操作工具栏 */}
      <div className="flex shrink-0 flex-col gap-1.5 border-b border-sidebar-border px-2.5 py-2">
        <div className="flex items-center gap-1.5">
          <div className="relative min-w-0 flex-1">
            <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-3" />
            <Input
              size="sm"
              value={query}
              onChange={(e) => handleSearchChange(e.target.value)}
              placeholder={
                effectiveSource === 'local' && searchMode === 'content'
                  ? t('wb.rightPanel.filesContentSearch')
                  : t('wb.rightPanel.filesSearch')
              }
              aria-label={
                effectiveSource === 'local' && searchMode === 'content'
                  ? t('wb.rightPanel.filesContentSearch')
                  : t('wb.rightPanel.filesSearch')
              }
              data-testid="right-panel-files-search"
              className={cn(
                'bg-surface/90 pl-8 text-body-sm',
                effectiveSource === 'local' ? 'pr-16' : 'pr-7',
              )}
            />
            <div className="absolute top-1/2 right-1 flex -translate-y-1/2 items-center gap-0.5">
              {query ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t('common.close')}
                  onClick={() => setQuery('')}
                  className="text-ink-3 hover:bg-hover hover:text-ink"
                >
                  <CloseIcon className="size-3" />
                </Button>
              ) : null}
              {effectiveSource === 'local' ? (
                <>
                  <Button
                    type="button"
                    variant={searchMode === 'file' ? 'secondary' : 'ghost'}
                    size="icon-xs"
                    aria-label={t('wb.rightPanel.filesModeFile')}
                    title={t('wb.rightPanel.filesModeFile')}
                    aria-pressed={searchMode === 'file'}
                    data-testid="right-panel-files-mode-file"
                    onClick={() => setSearchMode('file')}
                  >
                    <FileSearchIcon className="size-3" />
                  </Button>
                  <Button
                    type="button"
                    variant={searchMode === 'content' ? 'secondary' : 'ghost'}
                    size="icon-xs"
                    aria-label={t('wb.rightPanel.filesModeContent')}
                    title={t('wb.rightPanel.filesModeContent')}
                    aria-pressed={searchMode === 'content'}
                    data-testid="right-panel-files-mode-content"
                    onClick={() => setSearchMode('content')}
                  >
                    <TextSearchIcon className="size-3" />
                  </Button>
                </>
              ) : null}
            </div>
          </div>
          {!readOnly ? (
            <>
              <Button
                type="button"
                variant="outline"
                size="icon-sm"
                data-testid="right-panel-files-upload"
                aria-label={t('wb.rightPanel.filesUpload')}
                title={t('wb.rightPanel.filesUpload')}
                onClick={triggerUpload}
              >
                <UploadIcon className="size-3.5" />
              </Button>
              <Button
                type="button"
                variant="outline"
                size="icon-sm"
                data-testid="right-panel-files-mkdir"
                aria-label={t('wb.rightPanel.filesNewFolder')}
                title={t('wb.rightPanel.filesNewFolder')}
                onClick={() => {
                  setMkdirName('');
                  setMkdirOpen(true);
                }}
              >
                <FolderPlusIcon className="size-3.5" />
              </Button>
            </>
          ) : null}
          <Button
            type="button"
            variant="outline"
            size="icon-sm"
            data-testid="right-panel-files-refresh"
            aria-label={t('wb.rightPanel.filesRefresh')}
            title={t('wb.rightPanel.filesRefresh')}
            onClick={refreshCurrent}
          >
            <RefreshIcon className="size-3.5" />
          </Button>
        </div>

        {/* 本地模式次级操作条 */}
        {effectiveSource === 'local' ? (
          <div className="flex items-center justify-between gap-1">
            {turnTouchedPaths.length > 0 ? (
              <div className="inline-flex items-center rounded-lg bg-field/80 p-0.5 text-caption" data-testid="right-panel-files-scope">
                <button
                  type="button"
                  data-testid="right-panel-files-scope-all"
                  onClick={() => setScope('all')}
                  className={cn(
                    'rounded-md px-2 py-0.5 transition-colors',
                    scope === 'all' ? 'bg-surface font-medium text-ink shadow-hairline' : 'text-ink-3 hover:text-ink',
                  )}
                >
                  {t('wb.rightPanel.filesScopeAll')}
                </button>
                <button
                  type="button"
                  data-testid="right-panel-files-scope-turn"
                  onClick={() => setScope('turn')}
                  className={cn(
                    'rounded-md px-2 py-0.5 transition-colors tabular-nums',
                    scope === 'turn' ? 'bg-surface font-medium text-ink shadow-hairline' : 'text-ink-3 hover:text-ink',
                  )}
                >
                  {t('wb.rightPanel.filesScopeTurn', turnTouchedPaths.length)}
                </button>
              </div>
            ) : (
              <span className="truncate text-caption text-ink-3">{t('wb.rightPanel.files')}</span>
            )}

            <div className="flex shrink-0 items-center gap-0.5">
              {!readOnly ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  data-testid="right-panel-files-new-file"
                  aria-label={t('wb.rightPanel.filesNewFile')}
                  title={t('wb.rightPanel.filesNewFile')}
                  onClick={() => startInlineCreate('create-file', '')}
                  className="text-ink-3 hover:text-ink"
                >
                  <FilePlusIcon className="size-3.5" />
                </Button>
              ) : null}
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                disabled={!hasExpandedDirs}
                data-testid="right-panel-files-collapse-all"
                aria-label={t('wb.rightPanel.filesCollapseAll')}
                title={t('wb.rightPanel.filesCollapseAll')}
                onClick={collapseAllDirs}
                className="text-ink-3 hover:text-ink"
              >
                <CollapseAllIcon className="size-3.5" />
              </Button>
              <Button
                type="button"
                variant={!showHidden ? 'secondary' : 'ghost'}
                size="icon-xs"
                data-testid="right-panel-files-toggle-hidden"
                aria-label={showHidden ? t('wb.rightPanel.filesHideHidden') : t('wb.rightPanel.filesShowHidden')}
                title={showHidden ? t('wb.rightPanel.filesHideHidden') : t('wb.rightPanel.filesShowHidden')}
                aria-pressed={!showHidden}
                onClick={toggleShowHidden}
                className="text-ink-3 hover:text-ink"
              >
                {showHidden ? <EyeIcon className="size-3.5" /> : <EyeOffIcon className="size-3.5" />}
              </Button>
            </div>
          </div>
        ) : null}
      </div>

      {/* 远端面包屑导航 */}
      {effectiveSource !== 'local' && remoteFiles.breadcrumbs.length > 0 ? (
        <div
          className="flex shrink-0 flex-wrap items-center gap-0.5 border-b border-sidebar-border px-2.5 py-1.5 text-caption text-ink-3"
          data-testid="right-panel-remote-breadcrumbs"
        >
          {remoteFiles.breadcrumbs.map((crumb, idx) => {
            const isLast = idx === remoteFiles.breadcrumbs.length - 1;
            return (
              <span key={`${crumb.id}:${idx}`} className="inline-flex min-w-0 items-center gap-0.5">
                {idx > 0 ? <ChevronRightIcon className="size-3 shrink-0 text-ink-3/70" /> : null}
                <button
                  type="button"
                  disabled={isLast}
                  onClick={() => setRemoteDirPath(crumb.id)}
                  className={cn(
                    'max-w-[120px] truncate rounded px-1 py-0.5 transition-colors',
                    isLast ? 'font-medium text-ink' : 'hover:bg-hover hover:text-ink',
                  )}
                >
                  {crumb.label}
                </button>
              </span>
            );
          })}
        </div>
      ) : null}

      <ScrollArea className="min-h-0 flex-1">
        <div className="flex flex-col px-2 py-2">
          {effectiveSource === 'local' ? (
            trimmedQuery && searchMode === 'content' ? (
              contentSearchState.loading && contentSearchState.matches.length === 0 ? (
                <div className="px-2 py-6 text-center text-body-sm text-ink-3">{t('wb.rightPanel.filesLoading')}</div>
              ) : contentSearchState.error && contentSearchState.matches.length === 0 ? (
                <div className="px-3 py-6 text-center text-body-sm text-err">{contentSearchState.error}</div>
              ) : groupedContentMatches.length === 0 ? (
                <div className="px-2 py-6 text-center text-body-sm text-ink-3" data-testid="right-panel-content-empty">
                  {t('wb.rightPanel.filesContentNoMatch')}
                </div>
              ) : (
                <div className="flex flex-col gap-2" data-testid="right-panel-content-results">
                  {groupedContentMatches.map(([filePath, list]) => {
                    const name = entryBaseName(filePath);
                    const dir = entryParentDir(filePath);
                    return (
                      <div key={filePath} className="flex flex-col gap-0.5">
                        <button
                          type="button"
                          title={filePath}
                          onClick={() => previewLocalFile(filePath, list[0]?.line)}
                          className="flex items-center gap-1.5 rounded-control px-2 py-1 text-left hover:bg-hover"
                        >
                          <FileTypeIcon path={filePath} className="size-3.5 shrink-0" />
                          <span className="truncate text-body-sm font-medium text-ink">{name}</span>
                          {dir ? (
                            <span className="min-w-0 flex-1 truncate font-mono text-micro text-ink-3">{dir}</span>
                          ) : (
                            <span className="flex-1" />
                          )}
                          <span className="shrink-0 rounded-full bg-field px-1.5 text-micro text-ink-3 tabular-nums">
                            {list.length}
                          </span>
                        </button>
                        <div className="flex flex-col gap-0.5 pl-4">
                          {list.map((m, idx) => (
                            <button
                              key={`${m.line}:${idx}`}
                              type="button"
                              data-testid={`right-panel-content-match-${filePath}:${m.line}`}
                              onClick={() => previewLocalFile(filePath, m.line)}
                              className="flex w-full items-baseline gap-2 rounded-control px-2 py-1 text-left font-mono text-caption text-ink-2 transition-colors hover:bg-hover hover:text-ink"
                            >
                              <span className="w-8 shrink-0 text-right text-micro text-ink-4 tabular-nums">
                                {m.line}
                              </span>
                              <span className="min-w-0 flex-1 truncate">
                                {renderHighlightedText(m.preview.trim(), trimmedQuery)}
                              </span>
                            </button>
                          ))}
                        </div>
                      </div>
                    );
                  })}
                  {contentSearchState.truncated ? (
                    <div className="px-2 py-1.5 text-center text-caption text-ink-3">
                      {t('wb.rightPanel.filesContentTruncated', contentSearchState.matches.length)}
                    </div>
                  ) : null}
                </div>
              )
            ) : trimmedQuery ? (
              searchState.loading && searchState.items.length === 0 ? (
                <div className="px-2 py-6 text-center text-body-sm text-ink-3">{t('wb.rightPanel.filesLoading')}</div>
              ) : searchState.error && searchState.items.length === 0 ? (
                <div className="px-3 py-6 text-center text-body-sm text-err">{searchState.error}</div>
              ) : searchState.items.length === 0 ? (
                <div className="px-2 py-6 text-center text-body-sm text-ink-3">{t('wb.rightPanel.filesNoMatch')}</div>
              ) : (
                <div className="flex flex-col gap-0.5" data-testid="right-panel-files-flat">
                  {searchState.items.map((item) => {
                    const normalized = normalizeRelPath(item.path);
                    const name = entryBaseName(normalized);
                    const dir = entryParentDir(normalized);
                    const status = statusByPath.get(normalized);
                    const badge = status ? STATUS_BADGE_MAP[status] : undefined;
                    const reviewCount = reviewCountByPath.get(normalized) ?? 0;
                    const isSelected = item.kind === 'file' && activePreviewPath === normalized;
                    return (
                      <LocalEntryContextMenu
                        key={`${item.kind}:${normalized}`}
                        path={normalized}
                        name={name}
                        kind={item.kind}
                        readOnly={readOnly}
                        hasGitChanges={Boolean(status)}
                        onOpen={() =>
                          item.kind === 'file' ? previewLocalFile(normalized) : revealDirInTree(normalized)
                        }
                        onOpenInEditor={() => openInIdeEditor(normalized)}
                        onShowDiff={() => openGitDiffForFile(normalized)}
                        onNewFile={() => startInlineCreate('create-file', item.kind === 'directory' ? normalized : dir)}
                        onNewFolder={() => startInlineCreate('create-folder', item.kind === 'directory' ? normalized : dir)}
                        onOpenInTerminal={() => openDirInTerminal(item.kind === 'directory' ? normalized : dir)}
                        onMention={() => mentionInChat(normalized)}
                        onCopyPath={() => copyRelativePath(normalized)}
                        onRename={() => startInlineRename(normalized, item.kind)}
                        onDelete={() => setPendingDelete({ source: 'local', path: normalized, name, kind: item.kind })}
                      >
                        <div
                          className={cn(
                            'group flex w-full items-center gap-1 rounded-control pr-1 transition-colors duration-100 hover:bg-hover',
                            isSelected && 'bg-hover font-medium',
                            item.ignored && 'opacity-60',
                          )}
                        >
                          <button
                            type="button"
                            title={normalized}
                            data-testid={`right-panel-file-${normalized}`}
                            className="flex min-w-0 flex-1 items-center gap-2 py-1.5 pl-2 text-left"
                            onClick={() => {
                              if (item.kind === 'file') {
                                previewLocalFile(normalized);
                              } else {
                                revealDirInTree(normalized);
                              }
                            }}
                            onDoubleClick={() => {
                              if (item.kind === 'file') previewLocalFile(normalized, undefined, true);
                            }}
                          >
                            <FileTypeIcon
                              path={normalized}
                              folder={item.kind === 'directory'}
                              className="size-4 shrink-0"
                            />
                            <span className="min-w-0 flex-1 truncate text-body-sm text-ink">
                              {renderHighlightedText(name, trimmedQuery)}
                            </span>
                            {dir ? (
                              <span className="max-w-28 shrink-0 truncate font-mono text-caption text-ink-3">{dir}</span>
                            ) : null}
                            {reviewCount > 0 ? (
                              <span className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-accent-tint px-1 text-micro font-medium text-accent-ink tabular-nums">
                                {reviewCount}
                              </span>
                            ) : null}
                            {badge ? (
                              <span className={cn('shrink-0 font-mono text-caption font-semibold', badge.cls)}>
                                {badge.letter}
                              </span>
                            ) : null}
                          </button>
                          {!readOnly ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              aria-label={t('wb.rightPanel.filesDelete')}
                              title={t('wb.rightPanel.filesDelete')}
                              data-testid={`right-panel-delete-${normalized}`}
                              onClick={() =>
                                setPendingDelete({ source: 'local', path: normalized, name, kind: item.kind })
                              }
                              className="shrink-0 text-ink-3 opacity-0 transition-opacity hover:bg-red-tint hover:text-err group-hover:opacity-100 focus-visible:opacity-100"
                            >
                              <TrashIcon className="size-3" />
                            </Button>
                          ) : null}
                        </div>
                      </LocalEntryContextMenu>
                    );
                  })}
                  {searchState.truncated ? (
                    <div
                      data-testid="right-panel-files-truncated"
                      className="px-2 py-1.5 text-center text-caption text-ink-3"
                    >
                      {t('wb.rightPanel.filesSearchTruncated', searchState.items.length)}
                    </div>
                  ) : null}
                </div>
              )
            ) : scope === 'turn' && turnTouchedPaths.length > 0 ? (
              <div className="flex flex-col gap-0.5" data-testid="right-panel-files-turn-list">
                {turnTouchedPaths.map((normalized) => {
                  const name = entryBaseName(normalized);
                  const dir = entryParentDir(normalized);
                  const status = statusByPath.get(normalized);
                  const badge = status ? STATUS_BADGE_MAP[status] : undefined;
                  const reviewCount = reviewCountByPath.get(normalized) ?? 0;
                  const isSelected = activePreviewPath === normalized;
                  return (
                    <div
                      key={normalized}
                      className={cn(
                        'group flex w-full items-center gap-1 rounded-control pr-1 transition-colors duration-100 hover:bg-hover',
                        isSelected && 'bg-hover font-medium',
                      )}
                    >
                      <button
                        type="button"
                        title={normalized}
                        onClick={() => previewLocalFile(normalized)}
                        onDoubleClick={() => previewLocalFile(normalized, undefined, true)}
                        className="flex min-w-0 flex-1 items-center gap-2 py-1.5 pl-2 text-left"
                      >
                        <FileTypeIcon path={normalized} className="size-4 shrink-0" />
                        <span className="min-w-0 flex-1 truncate text-body-sm text-ink">{name}</span>
                        {dir ? (
                          <span className="max-w-28 shrink-0 truncate font-mono text-caption text-ink-3">{dir}</span>
                        ) : null}
                        {reviewCount > 0 ? (
                          <span className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-accent-tint px-1 text-micro font-medium text-accent-ink tabular-nums">
                            {reviewCount}
                          </span>
                        ) : null}
                        {badge ? (
                          <span className={cn('shrink-0 font-mono text-caption font-semibold', badge.cls)}>
                            {badge.letter}
                          </span>
                        ) : null}
                      </button>
                    </div>
                  );
                })}
              </div>
            ) : !rootDirState || (rootDirState.loading && !rootDirState.loaded && rootDirState.items.length === 0) ? (
              <div className="px-2 py-6 text-center text-body-sm text-ink-3">{t('wb.rightPanel.filesLoading')}</div>
            ) : rootDirState.error && rootDirState.items.length === 0 ? (
              <div className="px-3 py-6 text-center text-body-sm text-err" data-testid="right-panel-files-error">
                {rootDirState.error}
              </div>
            ) : rootDirState.items.length === 0 && !inlineEdit ? (
              <div className="px-2 py-6 text-center text-body-sm text-ink-3">{t('wb.rightPanel.filesEmpty')}</div>
            ) : (
              <div className="flex flex-col gap-0.5" data-testid="right-panel-files-tree">
                {inlineEdit && (inlineEdit.kind === 'create-file' || inlineEdit.kind === 'create-folder') && inlineEdit.dirPath === '' ? (
                  <InlineNameRow
                    depth={0}
                    kind={inlineEdit.kind === 'create-folder' ? 'directory' : 'file'}
                    initialValue=""
                    placeholder={
                      inlineEdit.kind === 'create-folder'
                        ? t('wb.rightPanel.filesNewFolderPlaceholder')
                        : t('wb.rightPanel.filesNewFilePlaceholder')
                    }
                    invalidLabel={t('wb.rightPanel.filesInvalidName')}
                    onCommit={commitInlineEdit}
                    onCancel={() => setInlineEdit(null)}
                  />
                ) : null}
                <WorkspaceDirEntries
                  dirPath=""
                  depth={0}
                  dirs={panelFiles.dirs}
                  expandedDirs={expandedDirs}
                  activePreviewPath={activePreviewPath}
                  statusByPath={statusByPath}
                  dirtyDirSet={dirtyDirSet}
                  reviewCountByPath={reviewCountByPath}
                  inlineEdit={inlineEdit}
                  readOnly={readOnly}
                  deleteLabel={t('wb.rightPanel.filesDelete')}
                  loadingLabel={t('wb.rightPanel.filesLoading')}
                  emptyDirLabel={t('wb.rightPanel.filesEmptyDir')}
                  truncatedLabel={(count) => t('wb.rightPanel.filesTruncated', count)}
                  newFilePlaceholder={t('wb.rightPanel.filesNewFilePlaceholder')}
                  newFolderPlaceholder={t('wb.rightPanel.filesNewFolderPlaceholder')}
                  invalidNameLabel={t('wb.rightPanel.filesInvalidName')}
                  onToggleDir={toggleDir}
                  onPreviewFile={(path, pin) => previewLocalFile(path, undefined, pin)}
                  onOpenInEditor={(path) => openInIdeEditor(path)}
                  onShowDiff={openGitDiffForFile}
                  onOpenInTerminal={openDirInTerminal}
                  onMention={mentionInChat}
                  onCopyPath={copyRelativePath}
                  onStartCreate={startInlineCreate}
                  onStartRename={startInlineRename}
                  onCommitInline={commitInlineEdit}
                  onCancelInline={() => setInlineEdit(null)}
                  onRequestDelete={(target) => setPendingDelete({ source: 'local', ...target })}
                />
              </div>
            )
          ) : remoteFiles.loading && remoteFiles.items.length === 0 ? (
            <div className="px-2 py-6 text-center text-body-sm text-ink-3">{t('wb.rightPanel.filesLoading')}</div>
          ) : remoteFiles.error ? (
            <div className="px-3 py-6 text-center text-body-sm text-err" data-testid="right-panel-remote-error">
              {remoteFiles.error}
            </div>
          ) : remoteFiles.items.length === 0 ? (
            <div className="px-2 py-6 text-center text-body-sm text-ink-3" data-testid="right-panel-remote-empty">
              {trimmedQuery ? t('wb.rightPanel.filesNoMatch') : t('wb.rightPanel.filesRemoteEmpty')}
            </div>
          ) : (
            <div className="flex flex-col gap-0.5" data-testid="right-panel-remote-list">
              {remoteFiles.items.map((entry) => {
                const isSelected = entry.kind === 'file' && activePreviewPath === normalizeRelPath(entry.path);
                const sizeLabel = entry.kind === 'file' ? formatFileSize(entry.size) : '';
                return (
                  <div
                    key={`${entry.kind}:${entry.id}`}
                    className={cn(
                      'group flex w-full items-center gap-1 rounded-control pr-1 transition-colors duration-100 hover:bg-hover',
                      isSelected && 'bg-hover font-medium',
                    )}
                  >
                    <button
                      type="button"
                      title={entry.path}
                      data-testid={`right-panel-remote-item-${entry.name}`}
                      onClick={() => {
                        if (entry.kind === 'directory') {
                          setRemoteDirPath(entry.path);
                          setQuery('');
                        } else {
                          previewRemoteEntry(effectiveSource, entry);
                        }
                      }}
                      className="flex min-w-0 flex-1 items-center gap-2 py-1.5 pl-2 text-left"
                    >
                      <FileTypeIcon
                        path={entry.name}
                        folder={entry.kind === 'directory'}
                        className="size-4 shrink-0"
                      />
                      <span className="min-w-0 flex-1 truncate text-body-sm text-ink">{entry.name}</span>
                      {sizeLabel ? (
                        <span className="shrink-0 font-mono text-micro tabular-nums text-ink-3 group-hover:hidden">
                          {sizeLabel}
                        </span>
                      ) : null}
                    </button>

                    <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                      {entry.kind === 'file' ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          data-testid={`right-panel-remote-download-${entry.name}`}
                          aria-label={t('wb.rightPanel.filesDownload')}
                          title={t('wb.rightPanel.filesDownload')}
                          onClick={() => downloadRemoteEntry(effectiveSource, entry)}
                          className="text-ink-3 hover:text-ink"
                        >
                          <DownloadIcon className="size-3" />
                        </Button>
                      ) : null}
                      {!readOnly ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          data-testid={`right-panel-remote-delete-${entry.name}`}
                          aria-label={t('wb.rightPanel.filesDelete')}
                          title={t('wb.rightPanel.filesDelete')}
                          onClick={() => setPendingDelete({ source: 'remote', storageId: effectiveSource, entry })}
                          className="text-ink-3 hover:bg-red-tint hover:text-err"
                        >
                          <TrashIcon className="size-3" />
                        </Button>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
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
        <div
          className="flex shrink-0 items-center gap-1 border-b border-sidebar-border bg-sidebar px-2 py-1"
          data-testid="file-viewer-tabbar"
        >
          <Button
            type="button"
            variant={railVisible ? 'secondary' : 'ghost'}
            size="icon-xs"
            data-testid="files-toggle-rail"
            aria-label={railVisible ? t('wb.rightPanel.filesHideRail') : t('wb.rightPanel.filesShowRail')}
            title={railVisible ? t('wb.rightPanel.filesHideRail') : t('wb.rightPanel.filesShowRail')}
            onClick={toggleRail}
            className="shrink-0 text-ink-2 hover:text-ink"
          >
            <FolderTreeIcon className="size-3.5" />
          </Button>
          <div className="h-3.5 w-px shrink-0 bg-sidebar-border" />
          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
            {openFileTabs.map((tab) => {
              const isTabActive = tab.key === activeFileTab?.key;
              const tabNormPath = normalizeRelPath(tab.data.path);
              const tabDirty =
                tab.data.kind === 'file' &&
                Boolean(tab.data.editable) &&
                tab.draft !== undefined &&
                tab.draft !== (tab.saved ?? tab.data.after ?? '');
              const tabReviews = reviewCountByPath.get(tabNormPath) ?? 0;
              const parentDir = duplicateTabTitles.has(tab.data.title)
                ? entryParentDir(tabNormPath).split('/').at(-1)
                : undefined;

              return (
                <ContextMenu key={tab.key}>
                  <ContextMenuTrigger asChild>
                    <div
                      data-testid={`file-viewer-tab-${tabNormPath}`}
                      data-preview={tab.pinned ? undefined : 'true'}
                      onMouseDown={(e) => {
                        if (e.button === 1) {
                          e.preventDefault();
                          closeFileTab(tab.key);
                        }
                      }}
                      className={cn(
                        'group flex shrink-0 items-center gap-1 rounded-chip px-2 py-0.5 text-caption transition-colors',
                        isTabActive
                          ? 'bg-surface font-medium text-ink shadow-hairline dark:bg-field'
                          : 'cursor-pointer text-ink-3 hover:bg-hover hover:text-ink',
                      )}
                    >
                      <button
                        type="button"
                        title={tabNormPath}
                        onClick={() => {
                          selectFileTab(tab.key);
                          if (!wide) setDrawerOpen(false);
                        }}
                        onDoubleClick={() => pinFileTab(tab.key)}
                        className="flex items-center gap-1.5"
                      >
                        <FileTypeIcon path={tabNormPath} className="size-3.5 shrink-0" />
                        <span className={cn('max-w-36 truncate', !tab.pinned && 'italic')}>
                          {tab.data.title}
                        </span>
                        {parentDir ? (
                          <span className="max-w-20 truncate font-mono text-micro text-ink-3">{parentDir}</span>
                        ) : null}
                        {tabDirty ? (
                          <span aria-label={t('diff.modal.unsaved')} className="size-1.5 shrink-0 rounded-full bg-orange" />
                        ) : null}
                        {tabReviews > 0 ? (
                          <span className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-accent-tint px-1 text-micro font-medium text-accent-ink tabular-nums">
                            {tabReviews}
                          </span>
                        ) : null}
                      </button>
                      <button
                        type="button"
                        data-testid={`file-viewer-close-${tabNormPath}`}
                        aria-label={t('diff.modal.tabClose')}
                        onClick={(e) => {
                          e.stopPropagation();
                          closeFileTab(tab.key);
                        }}
                        className="inline-flex size-4 items-center justify-center rounded text-ink-3 opacity-60 hover:bg-hover-2 hover:text-ink hover:opacity-100"
                      >
                        <CloseIcon className="size-2.5" />
                      </button>
                    </div>
                  </ContextMenuTrigger>
                  <ContextMenuContent className="w-48">
                    {!tab.pinned ? (
                      <ContextMenuItem onSelect={() => pinFileTab(tab.key)}>
                        <span>{t('diff.modal.tabPin')}</span>
                      </ContextMenuItem>
                    ) : null}
                    <ContextMenuItem onSelect={() => mentionInChat(tabNormPath)}>
                      <AtSignIcon className="size-3.5" />
                      <span>{t('wb.rightPanel.filesMentionChat')}</span>
                    </ContextMenuItem>
                    <ContextMenuItem onSelect={() => copyRelativePath(tabNormPath)}>
                      <CopyIcon className="size-3.5" />
                      <span>{t('wb.rightPanel.filesCopyPath')}</span>
                    </ContextMenuItem>
                    <ContextMenuSeparator />
                    <ContextMenuItem onSelect={() => closeFileTab(tab.key)}>
                      <span>{t('diff.modal.tabClose')}</span>
                    </ContextMenuItem>
                    <ContextMenuItem onSelect={() => closeOtherFileTabs(tab.key)}>
                      <span>{t('diff.modal.tabCloseOthers')}</span>
                    </ContextMenuItem>
                    <ContextMenuItem onSelect={closeAllFileTabs}>
                      <span>{t('diff.modal.tabCloseAll')}</span>
                    </ContextMenuItem>
                  </ContextMenuContent>
                </ContextMenu>
              );
            })}
          </div>
        </div>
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
              {activeFileTab ? <FileStageView tab={activeFileTab} /> : null}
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
              {activeFileTab ? <FileStageView tab={activeFileTab} /> : null}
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

      {/* 新建文件夹弹窗 */}
      <Dialog open={mkdirOpen} onOpenChange={setMkdirOpen}>
        <DialogContent className="sm:max-w-[360px]" data-testid="right-panel-mkdir-dialog">
          <form onSubmit={handleCreateFolder} className="flex flex-col gap-4">
            <DialogHeader>
              <DialogTitle className="text-heading-sm">{t('wb.rightPanel.filesNewFolderTitle')}</DialogTitle>
              <DialogDescription className="sr-only">{t('wb.rightPanel.filesNewFolderTitle')}</DialogDescription>
            </DialogHeader>
            <Input
              size="sm"
              autoFocus
              data-testid="right-panel-mkdir-input"
              value={mkdirName}
              onChange={(e) => setMkdirName(e.target.value)}
              placeholder={t('wb.rightPanel.filesNewFolderPlaceholder')}
            />
            <DialogFooter className="gap-2">
              <Button type="button" variant="ghost" size="sm" onClick={() => setMkdirOpen(false)}>
                {t('common.cancel')}
              </Button>
              <Button type="submit" size="sm" disabled={!mkdirName.trim()} data-testid="right-panel-mkdir-confirm">
                {t('storage.dialog.saveBtn')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* 删除二次确认弹窗 */}
      <Dialog open={pendingDelete !== null} onOpenChange={(next) => !next && setPendingDelete(null)}>
        <DialogContent className="sm:max-w-[380px]" data-testid="right-panel-delete-dialog">
          <DialogHeader>
            <DialogTitle className="text-heading-sm">{t('wb.rightPanel.filesDeleteTitle')}</DialogTitle>
            <DialogDescription className="text-body-sm leading-relaxed">
              {t(
                'wb.rightPanel.filesDeleteDesc',
                pendingDelete?.source === 'local' ? pendingDelete.name : (pendingDelete?.entry.name ?? ''),
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={() => setPendingDelete(null)}>
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              data-testid="right-panel-delete-confirm"
              onClick={confirmDelete}
            >
              {t('wb.rightPanel.filesDelete')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function InlineNameRow({
  depth,
  kind,
  initialValue,
  placeholder,
  invalidLabel,
  onCommit,
  onCancel,
}: {
  readonly depth: number;
  readonly kind: 'file' | 'directory';
  readonly initialValue: string;
  readonly placeholder: string;
  readonly invalidLabel: string;
  readonly onCommit: (value: string) => void;
  readonly onCancel: () => void;
}) {
  const [value, setValue] = useState(initialValue);
  const inputRef = useRef<HTMLInputElement>(null);
  const composingRef = useRef(false);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    if (initialValue && kind === 'file') {
      const dot = initialValue.lastIndexOf('.');
      if (dot > 0) {
        el.setSelectionRange(0, dot);
        return;
      }
    }
    el.select();
  }, [initialValue, kind]);

  const invalid = value.trim().length > 0 && !isValidEntryName(value);

  const handleSubmit = () => {
    if (!value.trim()) {
      onCancel();
      return;
    }
    if (!isValidEntryName(value)) return;
    onCommit(value);
  };

  return (
    <div className="flex flex-col gap-0.5 py-0.5" style={{ paddingLeft: `${(kind === 'directory' ? 8 : 24) + depth * 14}px` }}>
      <div className="flex items-center gap-1.5 pr-1">
        <FileTypeIcon
          path={value || (kind === 'directory' ? 'folder' : 'file.txt')}
          folder={kind === 'directory'}
          className="size-4 shrink-0"
        />
        <Input
          ref={inputRef}
          size="xs"
          value={value}
          placeholder={placeholder}
          data-testid="right-panel-inline-name-input"
          onChange={(e) => setValue(e.target.value)}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
          onBlur={handleSubmit}
          onKeyDown={(e: ReactKeyboardEvent<HTMLInputElement>) => {
            if (composingRef.current || e.nativeEvent.isComposing) return;
            if (e.key === 'Enter') {
              e.preventDefault();
              handleSubmit();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              onCancel();
            }
          }}
          className={cn('min-w-0 flex-1 bg-surface text-caption', invalid && 'border-err')}
        />
      </div>
      {invalid ? (
        <span role="alert" className="pl-5 text-micro text-err">
          {invalidLabel}
        </span>
      ) : null}
    </div>
  );
}

function LocalEntryContextMenu({
  path,
  kind,
  readOnly,
  hasGitChanges,
  onOpen,
  onOpenInEditor,
  onShowDiff,
  onNewFile,
  onNewFolder,
  onOpenInTerminal,
  onMention,
  onCopyPath,
  onRename,
  onDelete,
  children,
}: {
  readonly path: string;
  readonly name: string;
  readonly kind: 'file' | 'directory';
  readonly readOnly: boolean;
  readonly hasGitChanges: boolean;
  readonly onOpen: () => void;
  readonly onOpenInEditor: () => void;
  readonly onShowDiff: () => void;
  readonly onNewFile: () => void;
  readonly onNewFolder: () => void;
  readonly onOpenInTerminal: () => void;
  readonly onMention: () => void;
  readonly onCopyPath: () => void;
  readonly onRename: () => void;
  readonly onDelete: () => void;
  readonly children: ReactNode;
}) {
  const t = useT();
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent className="w-52" data-testid={`right-panel-context-${path}`}>
        {kind === 'file' ? (
          <>
            <ContextMenuItem onSelect={onOpen}>
              <EyeIcon className="size-3.5" />
              <span>{t('diff.modal.preview')}</span>
            </ContextMenuItem>
            <ContextMenuItem onSelect={onOpenInEditor}>
              <ExternalLinkIcon className="size-3.5" />
              <span>{t('wb.rightPanel.filesOpenInEditor')}</span>
            </ContextMenuItem>
            {hasGitChanges ? (
              <ContextMenuItem onSelect={onShowDiff}>
                <GitCompareIcon className="size-3.5 text-orange" />
                <span>{t('wb.rightPanel.filesShowChanges')}</span>
              </ContextMenuItem>
            ) : null}
            <ContextMenuSeparator />
          </>
        ) : (
          <>
            {!readOnly ? (
              <>
                <ContextMenuItem onSelect={onNewFile}>
                  <FilePlusIcon className="size-3.5" />
                  <span>{t('wb.rightPanel.filesNewFile')}</span>
                </ContextMenuItem>
                <ContextMenuItem onSelect={onNewFolder}>
                  <FolderPlusIcon className="size-3.5" />
                  <span>{t('wb.rightPanel.filesNewFolder')}</span>
                </ContextMenuItem>
                <ContextMenuItem onSelect={onOpenInTerminal}>
                  <TerminalIcon className="size-3.5" />
                  <span>{t('wb.rightPanel.filesOpenInTerminal')}</span>
                </ContextMenuItem>
              </>
            ) : null}
            <ContextMenuSeparator />
          </>
        )}
        <ContextMenuItem onSelect={onMention}>
          <AtSignIcon className="size-3.5" />
          <span>{t('wb.rightPanel.filesMentionChat')}</span>
        </ContextMenuItem>
        <ContextMenuItem onSelect={onCopyPath}>
          <CopyIcon className="size-3.5" />
          <span>{t('wb.rightPanel.filesCopyPath')}</span>
        </ContextMenuItem>
        {!readOnly ? (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem onSelect={onRename}>
              <PencilIcon className="size-3.5" />
              <span>{t('wb.rightPanel.filesRename')}</span>
            </ContextMenuItem>
            <ContextMenuItem variant="destructive" onSelect={onDelete}>
              <TrashIcon className="size-3.5" />
              <span>{t('wb.rightPanel.filesDelete')}</span>
            </ContextMenuItem>
          </>
        ) : null}
      </ContextMenuContent>
    </ContextMenu>
  );
}

function WorkspaceDirEntries({
  dirPath,
  depth,
  dirs,
  expandedDirs,
  activePreviewPath,
  statusByPath,
  dirtyDirSet,
  reviewCountByPath,
  inlineEdit,
  readOnly,
  deleteLabel,
  loadingLabel,
  emptyDirLabel,
  truncatedLabel,
  newFilePlaceholder,
  newFolderPlaceholder,
  invalidNameLabel,
  onToggleDir,
  onPreviewFile,
  onOpenInEditor,
  onShowDiff,
  onOpenInTerminal,
  onMention,
  onCopyPath,
  onStartCreate,
  onStartRename,
  onCommitInline,
  onCancelInline,
  onRequestDelete,
}: {
  readonly dirPath: string;
  readonly depth: number;
  readonly dirs: Readonly<Record<string, PanelDirState>>;
  readonly expandedDirs: Readonly<Record<string, boolean>>;
  readonly activePreviewPath?: string;
  readonly statusByPath: ReadonlyMap<string, SourceControlFileView['status']>;
  readonly dirtyDirSet: ReadonlySet<string>;
  readonly reviewCountByPath: ReadonlyMap<string, number>;
  readonly inlineEdit: InlineEditState | null;
  readonly readOnly: boolean;
  readonly deleteLabel: string;
  readonly loadingLabel: string;
  readonly emptyDirLabel: string;
  readonly truncatedLabel: (count: number) => string;
  readonly newFilePlaceholder: string;
  readonly newFolderPlaceholder: string;
  readonly invalidNameLabel: string;
  readonly onToggleDir: (path: string) => void;
  readonly onPreviewFile: (path: string, pin?: boolean) => void;
  readonly onOpenInEditor: (path: string) => void;
  readonly onShowDiff: (path: string) => void;
  readonly onOpenInTerminal: (dirPath: string) => void;
  readonly onMention: (path: string) => void;
  readonly onCopyPath: (path: string) => void;
  readonly onStartCreate: (kind: 'create-file' | 'create-folder', dirPath: string) => void;
  readonly onStartRename: (path: string, entryKind: 'file' | 'directory') => void;
  readonly onCommitInline: (value: string) => void;
  readonly onCancelInline: () => void;
  readonly onRequestDelete: (target: { readonly path: string; readonly name: string; readonly kind: 'file' | 'directory' }) => void;
}) {
  const dirState = dirs[dirPath];
  const entries = dirState?.items ?? [];

  return (
    <>
      {entries.map((entry) => {
        const normalized = normalizeRelPath(entry.path);
        const name = entryBaseName(normalized);
        const isRenamingThis = inlineEdit?.kind === 'rename' && inlineEdit.path === normalized;

        if (isRenamingThis) {
          return (
            <InlineNameRow
              key={`rename:${normalized}`}
              depth={depth}
              kind={entry.kind}
              initialValue={name}
              placeholder={name}
              invalidLabel={invalidNameLabel}
              onCommit={onCommitInline}
              onCancel={onCancelInline}
            />
          );
        }

        if (entry.kind === 'directory') {
          const expanded = Boolean(expandedDirs[normalized]);
          const childState = dirs[normalized];
          const childLoading = !childState || (childState.loading && !childState.loaded && childState.items.length === 0);
          const hasDirtyChildren = dirtyDirSet.has(normalized);
          const showInlineChildCreate =
            inlineEdit &&
            (inlineEdit.kind === 'create-file' || inlineEdit.kind === 'create-folder') &&
            inlineEdit.dirPath === normalized;

          return (
            <div key={`dir:${normalized}`} className="flex flex-col">
              <LocalEntryContextMenu
                path={normalized}
                name={name}
                kind="directory"
                readOnly={readOnly}
                hasGitChanges={false}
                onOpen={() => onToggleDir(normalized)}
                onOpenInEditor={() => onOpenInEditor(normalized)}
                onShowDiff={() => undefined}
                onNewFile={() => onStartCreate('create-file', normalized)}
                onNewFolder={() => onStartCreate('create-folder', normalized)}
                onOpenInTerminal={() => onOpenInTerminal(normalized)}
                onMention={() => onMention(normalized)}
                onCopyPath={() => onCopyPath(normalized)}
                onRename={() => onStartRename(normalized, 'directory')}
                onDelete={() => onRequestDelete({ path: normalized, name, kind: 'directory' })}
              >
                <div
                  className={cn(
                    'group flex w-full items-center rounded-control pr-1 transition-colors duration-100 hover:bg-hover',
                    entry.ignored && 'opacity-60',
                  )}
                >
                  <button
                    type="button"
                    title={normalized}
                    data-testid={`right-panel-dir-${normalized}`}
                    aria-expanded={expanded}
                    style={{ paddingLeft: `${8 + depth * 14}px` }}
                    className="flex min-w-0 flex-1 items-center gap-1.5 py-1 pr-1 text-left text-body-sm text-ink-2 hover:text-ink"
                    onClick={() => onToggleDir(normalized)}
                    onKeyDown={(e) => {
                      if (e.key === 'F2' && !readOnly) {
                        e.preventDefault();
                        onStartRename(normalized, 'directory');
                      }
                    }}
                  >
                    {expanded ? (
                      <ChevronDownIcon className="size-3 shrink-0 text-ink-3" />
                    ) : (
                      <ChevronRightIcon className="size-3 shrink-0 text-ink-3" />
                    )}
                    <FileTypeIcon path={normalized} folder open={expanded} className="size-4 shrink-0" />
                    <span className="min-w-0 flex-1 truncate">{name}</span>
                    {hasDirtyChildren ? (
                      <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-orange/80" />
                    ) : null}
                  </button>
                  {!readOnly ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={deleteLabel}
                      title={deleteLabel}
                      data-testid={`right-panel-delete-${normalized}`}
                      onClick={() => onRequestDelete({ path: normalized, name, kind: 'directory' })}
                      className="shrink-0 text-ink-3 opacity-0 transition-opacity hover:bg-red-tint hover:text-err group-hover:opacity-100 focus-visible:opacity-100"
                    >
                      <TrashIcon className="size-3" />
                    </Button>
                  ) : null}
                </div>
              </LocalEntryContextMenu>
              {expanded ? (
                <>
                  {showInlineChildCreate ? (
                    <InlineNameRow
                      depth={depth + 1}
                      kind={inlineEdit.kind === 'create-folder' ? 'directory' : 'file'}
                      initialValue=""
                      placeholder={inlineEdit.kind === 'create-folder' ? newFolderPlaceholder : newFilePlaceholder}
                      invalidLabel={invalidNameLabel}
                      onCommit={onCommitInline}
                      onCancel={onCancelInline}
                    />
                  ) : null}
                  {childLoading ? (
                    <div
                      style={{ paddingLeft: `${24 + (depth + 1) * 14}px` }}
                      className="py-1 pr-2 text-caption text-ink-3"
                    >
                      {loadingLabel}
                    </div>
                  ) : childState.error && childState.items.length === 0 ? (
                    <div
                      style={{ paddingLeft: `${24 + (depth + 1) * 14}px` }}
                      className="py-1 pr-2 text-caption text-err"
                    >
                      {childState.error}
                    </div>
                  ) : childState.items.length === 0 && !showInlineChildCreate ? (
                    <div
                      data-testid={`right-panel-dir-empty-${normalized}`}
                      style={{ paddingLeft: `${24 + (depth + 1) * 14}px` }}
                      className="py-1 pr-2 text-caption text-ink-3"
                    >
                      {emptyDirLabel}
                    </div>
                  ) : (
                    <WorkspaceDirEntries
                      dirPath={normalized}
                      depth={depth + 1}
                      dirs={dirs}
                      expandedDirs={expandedDirs}
                      activePreviewPath={activePreviewPath}
                      statusByPath={statusByPath}
                      dirtyDirSet={dirtyDirSet}
                      reviewCountByPath={reviewCountByPath}
                      inlineEdit={inlineEdit}
                      readOnly={readOnly}
                      deleteLabel={deleteLabel}
                      loadingLabel={loadingLabel}
                      emptyDirLabel={emptyDirLabel}
                      truncatedLabel={truncatedLabel}
                      newFilePlaceholder={newFilePlaceholder}
                      newFolderPlaceholder={newFolderPlaceholder}
                      invalidNameLabel={invalidNameLabel}
                      onToggleDir={onToggleDir}
                      onPreviewFile={onPreviewFile}
                      onOpenInEditor={onOpenInEditor}
                      onShowDiff={onShowDiff}
                      onOpenInTerminal={onOpenInTerminal}
                      onMention={onMention}
                      onCopyPath={onCopyPath}
                      onStartCreate={onStartCreate}
                      onStartRename={onStartRename}
                      onCommitInline={onCommitInline}
                      onCancelInline={onCancelInline}
                      onRequestDelete={onRequestDelete}
                    />
                  )}
                </>
              ) : null}
            </div>
          );
        }

        const status = statusByPath.get(normalized);
        const badge = status ? STATUS_BADGE_MAP[status] : undefined;
        const reviewCount = reviewCountByPath.get(normalized) ?? 0;
        const isSelected = activePreviewPath === normalized;
        return (
          <LocalEntryContextMenu
            key={`file:${normalized}`}
            path={normalized}
            name={name}
            kind="file"
            readOnly={readOnly}
            hasGitChanges={Boolean(status)}
            onOpen={() => onPreviewFile(normalized, false)}
            onOpenInEditor={() => onOpenInEditor(normalized)}
            onShowDiff={() => onShowDiff(normalized)}
            onNewFile={() => onStartCreate('create-file', entryParentDir(normalized))}
            onNewFolder={() => onStartCreate('create-folder', entryParentDir(normalized))}
            onOpenInTerminal={() => onOpenInTerminal(entryParentDir(normalized))}
            onMention={() => onMention(normalized)}
            onCopyPath={() => onCopyPath(normalized)}
            onRename={() => onStartRename(normalized, 'file')}
            onDelete={() => onRequestDelete({ path: normalized, name, kind: 'file' })}
          >
            <div
              className={cn(
                'group flex w-full items-center rounded-control pr-1 transition-colors duration-100 hover:bg-hover',
                isSelected && 'bg-hover font-medium',
                entry.ignored && 'opacity-60',
              )}
            >
              <button
                type="button"
                title={normalized}
                data-testid={`right-panel-file-${normalized}`}
                style={{ paddingLeft: `${24 + depth * 14}px` }}
                className="flex min-w-0 flex-1 items-center gap-1.5 py-1 pr-1 text-left text-body-sm text-ink"
                onClick={() => onPreviewFile(normalized, false)}
                onDoubleClick={() => onPreviewFile(normalized, true)}
                onKeyDown={(e) => {
                  if (e.key === 'F2' && !readOnly) {
                    e.preventDefault();
                    onStartRename(normalized, 'file');
                  }
                }}
              >
                <FileTypeIcon path={normalized} className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">{name}</span>
                {reviewCount > 0 ? (
                  <span className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-accent-tint px-1 text-micro font-medium text-accent-ink tabular-nums">
                    {reviewCount}
                  </span>
                ) : null}
                {badge ? (
                  <span className={cn('shrink-0 font-mono text-caption font-semibold', badge.cls)}>{badge.letter}</span>
                ) : null}
              </button>
              {!readOnly ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={deleteLabel}
                  title={deleteLabel}
                  data-testid={`right-panel-delete-${normalized}`}
                  onClick={() => onRequestDelete({ path: normalized, name, kind: 'file' })}
                  className="shrink-0 text-ink-3 opacity-0 transition-opacity hover:bg-red-tint hover:text-err group-hover:opacity-100 focus-visible:opacity-100"
                >
                  <TrashIcon className="size-3" />
                </Button>
              ) : null}
            </div>
          </LocalEntryContextMenu>
        );
      })}
      {dirState?.truncated ? (
        <div
          data-testid="right-panel-files-truncated"
          style={{ paddingLeft: `${24 + depth * 14}px` }}
          className="py-1 pr-2 text-caption text-ink-3"
        >
          {truncatedLabel(entries.length)}
        </div>
      ) : null}
    </>
  );
}
