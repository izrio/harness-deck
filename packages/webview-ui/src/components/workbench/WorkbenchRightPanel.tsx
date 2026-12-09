/**
 * 工作台右侧面板（WorkbenchRightPanel）：
 *
 * 包含「文件」与「Git」两个 Tabs 标签页：
 * - 文件：以目录树/搜索列表展示当前工作区文件（默认全部目录收起，按后缀显示对应图标），
 *   点击后在插件内置查看器中只读查看（不联动外部 IDE 编辑器），并叠加 Git 改动标记
 * - Git：复用 ChangesView 展示分支、未提交改动、内置 Diff 审阅、提交、推送与创建 PR
 * - 宽屏桌面（>=768px）：停靠在主内容区右侧；窄屏 / 移动端（<768px）：通过 shadcn/ui Sheet 右侧抽屉展开
 */
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ChangeEvent, type MouseEvent as ReactMouseEvent } from 'react';
import type { RemoteFileEntry, RemoteStorageView, SourceControlFileView } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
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
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useIsMobile } from '../../hooks/use-mobile.ts';
import { usePanelPresence } from '../../hooks/usePanelPresence.ts';
import { useT } from '../../i18n.ts';
import { cn } from '../../lib/utils.ts';
import {
  closeDiffContent,
  requestPanelDir,
  requestPanelFilesSearch,
  requestRemoteFiles,
  resetPanelFiles,
  setRightPanelOpen,
  setRightPanelTab,
  setRightPanelWidth,
  useView,
  type PanelDirState,
  type RightPanelTab,
} from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  DownloadIcon,
  FilesIcon,
  FileTypeIcon,
  FolderPlusIcon,
  GitBranchIcon,
  GlobeIcon,
  HardDriveIcon,
  PencilIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
  TerminalIcon,
  TrashIcon,
  UploadIcon,
  VscodeFolderIcon,
  VscodeFolderOpenIcon,
} from '../icons.tsx';
import { ChangesView } from './ChangesView.tsx';
import { RemoteStorageDialog } from './RemoteStorageDialog.tsx';
import { StorageVendorLogo } from '../StorageVendorLogo.tsx';

const LazyTerminalView = lazy(() => import('./TerminalView.tsx'));
const LazyBrowserView = lazy(() => import('./BrowserView.tsx'));

const MIN_RIGHT_PANEL_WIDTH = 280;
const DEFAULT_RIGHT_PANEL_WIDTH = 360;
const DEFAULT_BROWSER_PANEL_WIDTH = 520;

function clampRightPanelWidth(raw: number): number {
  const viewportMax =
    typeof window !== 'undefined' && window.innerWidth > 0
      ? Math.max(480, Math.floor(window.innerWidth * 0.72))
      : 1_200;
  return Math.max(MIN_RIGHT_PANEL_WIDTH, Math.min(viewportMax, Math.round(raw)));
}

function normalizeRelPath(raw: string): string {
  return raw.replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '');
}

function entryBaseName(normalizedPath: string): string {
  const slash = normalizedPath.lastIndexOf('/');
  return slash >= 0 ? normalizedPath.slice(slash + 1) : normalizedPath;
}

const STATUS_BADGE_MAP: Record<SourceControlFileView['status'], { readonly letter: string; readonly cls: string }> = {
  modified: { letter: 'M', cls: 'text-orange' },
  added: { letter: 'A', cls: 'text-green' },
  deleted: { letter: 'D', cls: 'text-red' },
  renamed: { letter: 'R', cls: 'text-accent-ink' },
  untracked: { letter: 'U', cls: 'text-green' },
  conflicted: { letter: '!', cls: 'text-red' },
};

export function WorkbenchRightPanel() {
  const t = useT();
  const isMobile = useIsMobile();
  const open = useView((s) => s.rightPanelOpen);
  const panelPresence = usePanelPresence(open);
  const tab = useView((s) => s.rightPanelTab);
  const storedWidth = useView((s) => s.rightPanelWidth);
  const sourceControl = useView((s) => s.workbench.sourceControl);
  const dirtyFiles = useView((s) => s.workspace.dirtyFiles);
  const terminalSessions = useView((s) => s.terminal.sessions);
  const browser = useView((s) => s.browser);

  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const draggingRef = useRef(false);

  const defaultWidth = tab === 'browser' ? DEFAULT_BROWSER_PANEL_WIDTH : DEFAULT_RIGHT_PANEL_WIDTH;
  const effectiveWidth = clampRightPanelWidth(dragWidth ?? storedWidth ?? defaultWidth);
  const isResizing = dragWidth !== null;

  const startResize = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (isMobile || event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const startW = effectiveWidth;
    draggingRef.current = true;
    setDragWidth(startW);
    const prevUserSelect = document.body.style.userSelect;
    document.body.style.userSelect = 'none';

    const onMove = (moveEvent: MouseEvent) => {
      if (!draggingRef.current) return;
      const nextW = clampRightPanelWidth(startW + (startX - moveEvent.clientX));
      setDragWidth(nextW);
    };
    const onEnd = (endEvent: MouseEvent) => {
      if (!draggingRef.current) return;
      draggingRef.current = false;
      document.body.style.userSelect = prevUserSelect;
      const finalW = clampRightPanelWidth(startW + (startX - endEvent.clientX));
      setDragWidth(null);
      setRightPanelWidth(finalW);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onEnd);
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onEnd);
  };

  const changesCount = sourceControl?.available ? sourceControl.files.length : dirtyFiles;
  const runningTerminals = terminalSessions.filter((s) => s.running).length;
  const browserRunning = browser.status === 'running';

  const panelBody = (
    <Tabs
      value={tab}
      onValueChange={(v) => setRightPanelTab(v as RightPanelTab)}
      className="flex min-h-0 flex-1 flex-col gap-0 overflow-hidden"
    >
      <div className="flex shrink-0 items-center justify-between gap-1 border-b border-sidebar-border px-2">
        <TabsList
          variant="line"
          className="tabs h-ctl-default min-w-0 justify-start gap-1 overflow-x-auto overflow-y-hidden p-0"
        >
          <TabsTrigger
            value="files"
            data-testid="right-panel-tab-files"
            className="h-ctl-default flex-none gap-1.5 rounded-none px-2.5 text-body-sm leading-4 after:bg-brand group-data-[orientation=horizontal]/tabs:after:bottom-0"
            onClick={() => setRightPanelTab('files')}
          >
            <FilesIcon className="size-3.5 shrink-0" />
            <span>{t('wb.rightPanel.files')}</span>
          </TabsTrigger>
          <TabsTrigger
            value="git"
            data-testid="right-panel-tab-git"
            className="h-ctl-default flex-none gap-1.5 rounded-none px-2.5 text-body-sm leading-4 after:bg-brand group-data-[orientation=horizontal]/tabs:after:bottom-0"
            onClick={() => setRightPanelTab('git')}
          >
            <GitBranchIcon className="size-3.5 shrink-0" />
            <span>{t('wb.rightPanel.git')}</span>
            {changesCount > 0 ? (
              <span className="inline-flex h-4 items-center rounded-full bg-field px-1.5 text-micro leading-none font-medium text-ink-2 tabular-nums">
                {changesCount}
              </span>
            ) : null}
          </TabsTrigger>
          <TabsTrigger
            value="terminal"
            data-testid="right-panel-tab-terminal"
            className="h-ctl-default flex-none gap-1.5 rounded-none px-2.5 text-body-sm leading-4 after:bg-brand group-data-[orientation=horizontal]/tabs:after:bottom-0"
            onClick={() => setRightPanelTab('terminal')}
          >
            <TerminalIcon className="size-3.5 shrink-0" />
            <span>{t('wb.rightPanel.terminal')}</span>
            {runningTerminals > 0 ? (
              <span className="inline-flex h-4 items-center rounded-full bg-green-tint px-1.5 text-micro leading-none font-medium text-green tabular-nums">
                {runningTerminals}
              </span>
            ) : null}
          </TabsTrigger>
          <TabsTrigger
            value="browser"
            data-testid="right-panel-tab-browser"
            className="h-ctl-default flex-none gap-1.5 rounded-none px-2.5 text-body-sm leading-4 after:bg-brand group-data-[orientation=horizontal]/tabs:after:bottom-0"
            onClick={() => setRightPanelTab('browser')}
          >
            <GlobeIcon className="size-3.5 shrink-0" />
            <span>{t('wb.rightPanel.browser')}</span>
            {browserRunning ? (
              <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-green" />
            ) : null}
          </TabsTrigger>
        </TabsList>

        {!isMobile ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            data-testid="right-panel-close"
            aria-label={t('wb.rightPanel.close')}
            title={t('wb.rightPanel.close')}
            className="shrink-0 text-ink-2 hover:bg-hover hover:text-ink"
            onClick={() => setRightPanelOpen(false)}
          >
            <CloseIcon className="size-3.5" />
          </Button>
        ) : null}
      </div>

      <TabsContent value="files" className="mt-0 flex min-h-0 flex-1 flex-col overflow-hidden data-[state=inactive]:hidden">
        <WorkspaceFilesPane />
      </TabsContent>
      <TabsContent value="git" className="mt-0 flex min-h-0 flex-1 flex-col overflow-hidden data-[state=inactive]:hidden">
        <ChangesView compact />
      </TabsContent>
      <TabsContent value="terminal" className="mt-0 flex min-h-0 flex-1 flex-col overflow-hidden data-[state=inactive]:hidden">
        {tab === 'terminal' ? (
          <Suspense fallback={<div className="p-4 text-body-sm text-ink-3">{t('thread.opening')}</div>}>
            <LazyTerminalView />
          </Suspense>
        ) : null}
      </TabsContent>
      <TabsContent value="browser" className="mt-0 flex min-h-0 flex-1 flex-col overflow-hidden data-[state=inactive]:hidden">
        {tab === 'browser' ? (
          <Suspense fallback={<div className="p-4 text-body-sm text-ink-3">{t('thread.opening')}</div>}>
            <LazyBrowserView />
          </Suspense>
        ) : null}
      </TabsContent>
    </Tabs>
  );

  if (isMobile) {
    return (
      <Sheet open={open} onOpenChange={(next) => setRightPanelOpen(next)}>
        <SheetContent
          side="right"
          className="flex w-[88vw] max-w-96 flex-col gap-0 bg-sidebar p-0"
          data-testid="workbench-right-panel"
        >
          <SheetHeader className="border-b border-sidebar-border px-3.5 py-2.5">
            <SheetTitle className="text-body">{t('wb.rightPanel.title')}</SheetTitle>
            <SheetDescription className="sr-only">{t('wb.rightPanel.title')}</SheetDescription>
          </SheetHeader>
          {panelBody}
        </SheetContent>
      </Sheet>
    );
  }

  if (!panelPresence.mounted) return null;

  return (
    <aside
      aria-label={t('wb.rightPanel.title')}
      data-testid="workbench-right-panel"
      data-state={panelPresence.shown ? 'expanded' : 'collapsed'}
      style={{ width: panelPresence.shown ? `${effectiveWidth}px` : '0px' }}
      className={cn(
        'relative flex h-full shrink-0 flex-col overflow-hidden border-l bg-sidebar will-change-[width]',
        isResizing ? 'transition-none' : 'transition-[width,border-color] duration-[260ms] ease-[var(--ease-drawer)]',
        panelPresence.shown ? 'border-sidebar-border' : 'border-transparent',
      )}
    >
      {/* 左侧拖拽调宽把手 */}
      {panelPresence.shown ? (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={t('wb.rightPanel.resize')}
          title={t('wb.rightPanel.resize')}
          data-testid="right-panel-resize-handle"
          onMouseDown={startResize}
          onDoubleClick={() => setRightPanelWidth(undefined)}
          className={cn(
            'group/resize absolute inset-y-0 left-0 z-20 w-2 cursor-col-resize touch-none',
          )}
        >
          <span
            aria-hidden="true"
            className={cn(
              'pointer-events-none absolute inset-y-0 left-0 w-[2px] transition-colors duration-150',
              isResizing ? 'bg-accent' : 'bg-transparent group-hover/resize:bg-accent/60',
            )}
          />
        </div>
      ) : null}

      {isResizing ? <div className="fixed inset-0 z-50 cursor-col-resize" aria-hidden="true" /> : null}

      <div
        style={{ width: `${effectiveWidth}px` }}
        className={cn(
          'flex h-full min-h-0 flex-col overflow-hidden will-change-transform',
          isResizing ? 'transition-none' : 'transition-[transform,opacity] duration-[260ms] ease-[var(--ease-drawer)]',
          panelPresence.shown ? 'translate-x-0 opacity-100' : 'translate-x-full opacity-0',
        )}
      >
        {panelBody}
      </div>
    </aside>
  );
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

type PendingDeleteTarget =
  | { readonly source: 'local'; readonly path: string; readonly name: string; readonly kind: 'file' | 'directory' }
  | { readonly source: 'remote'; readonly storageId: string; readonly entry: RemoteFileEntry };

function WorkspaceFilesPane() {
  const t = useT();
  const isMobile = useIsMobile();
  const ready = useView((s) => s.ready);
  const clientSurface = useView((s) => s.clientSurface);
  const clientScope = useView((s) => s.clientScope);
  const projects = useView((s) => s.projects);
  const sessionFolder = useView((s) => s.session.folder);
  const panelFiles = useView((s) => s.panelFiles);
  const remoteStorages = useView((s) => s.remoteStorages.items);
  const remoteFiles = useView((s) => s.remoteFiles);
  const lastFileAction = useView((s) => s.lastFileAction);
  const sourceControl = useView((s) => s.workbench.sourceControl);
  const activePreviewPath = useView((s) => (s.diffContent?.kind === 'file' ? s.diffContent.path.replace(/\\/gu, '/') : undefined));

  const isMobileRemote = clientSurface === 'mobile-web';
  const readOnly = isMobileRemote && clientScope === 'read-only';
  const canManageStorages = !isMobileRemote || clientScope === 'owner';

  const [selectedSource, setSelectedSource] = useState<string>('local');
  const [remoteDirPath, setRemoteDirPath] = useState<string>('');
  const [query, setQuery] = useState('');
  /** 目录默认全部收起，仅记录用户手动展开的目录路径。 */
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const expandedDirsRef = useRef<Record<string, boolean>>({});
  expandedDirsRef.current = expandedDirs;
  const [storageDialogOpen, setStorageDialogOpen] = useState(false);
  const [editingStorage, setEditingStorage] = useState<RemoteStorageView | null>(null);
  const [mkdirOpen, setMkdirOpen] = useState(false);
  const [mkdirName, setMkdirName] = useState('');
  const [pendingDelete, setPendingDelete] = useState<PendingDeleteTarget | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const lastActionSeqRef = useRef<number>(0);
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

  useEffect(() => {
    if (selectedSource !== 'local' && !activeStorage) {
      setSelectedSource('local');
      setRemoteDirPath('');
    }
  }, [selectedSource, activeStorage]);

  const activeStorageConfigKey = activeStorage
    ? `${activeStorage.kind}:${activeStorage.endpoint ?? ''}:${activeStorage.bucket ?? ''}:${activeStorage.rootPath ?? ''}:${activeStorage.username ?? ''}:${String(activeStorage.hasSecret)}`
    : '';

  const refreshLocalTree = () => {
    requestPanelDir('');
    for (const [dirPath, isExpanded] of Object.entries(expandedDirsRef.current)) {
      if (isExpanded && dirPath) {
        requestPanelDir(dirPath);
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
        resetPanelFiles();
      }
      if (!trimmed) {
        requestPanelDir('');
        if (!scopeChanged) {
          for (const [dirPath, isExpanded] of Object.entries(expandedDirsRef.current)) {
            if (isExpanded && dirPath) {
              requestPanelDir(dirPath);
            }
          }
        }
        return;
      }
      const timer = setTimeout(() => requestPanelFilesSearch(trimmed), 150);
      return () => clearTimeout(timer);
    }
    if (!trimmed) {
      requestRemoteFiles(effectiveSource, remoteDirPath, '');
      return;
    }
    const timer = setTimeout(() => requestRemoteFiles(effectiveSource, remoteDirPath, trimmed), 200);
    return () => clearTimeout(timer);
  }, [ready, effectiveSource, activeStorageConfigKey, remoteDirPath, query, workspaceScopeKey]);

  // 写操作完成后自动刷新当前视图
  useEffect(() => {
    if (!lastFileAction || lastFileAction.n === lastActionSeqRef.current) return;
    lastActionSeqRef.current = lastFileAction.n;
    if (!lastFileAction.ok || lastFileAction.action === 'download' || lastFileAction.action === 'test') return;
    const trimmed = query.trim();
    if (lastFileAction.storageId === 'local' && effectiveSource === 'local') {
      if (trimmed) {
        requestPanelFilesSearch(trimmed);
      } else {
        refreshLocalTree();
      }
    } else if (lastFileAction.storageId === effectiveSource) {
      requestRemoteFiles(effectiveSource, remoteDirPath, trimmed);
    }
  }, [lastFileAction, effectiveSource, remoteDirPath, query]);

  const statusByPath = useMemo(() => {
    const map = new Map<string, SourceControlFileView['status']>();
    for (const file of sourceControl?.files ?? []) {
      map.set(file.path.replace(/\\/gu, '/'), file.status);
    }
    return map;
  }, [sourceControl?.files]);

  const toggleDir = (dirPath: string) => {
    const normalized = normalizeRelPath(dirPath);
    const willExpand = !expandedDirs[normalized];
    setExpandedDirs((prev) => ({ ...prev, [normalized]: willExpand }));
    if (willExpand) {
      const cached = panelFiles.dirs[normalized];
      if (!cached || (!cached.loaded && !cached.loading)) {
        requestPanelDir(normalized);
      }
    }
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

  const previewLocalFile = (path: string) => {
    postToHost({ type: 'previewFile', payload: { path } });
    if (isMobile) setRightPanelOpen(false);
  };

  const previewRemoteEntry = (storageId: string, entry: RemoteFileEntry) => {
    postToHost({
      type: 'previewRemoteFile',
      payload: { storageId, entryId: entry.id, path: entry.path, name: entry.name },
    });
    if (isMobile) setRightPanelOpen(false);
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

  const handleCreateFolder = (event: React.FormEvent) => {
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
      if (activePreviewPath && (activePreviewPath === pendingDelete.path || activePreviewPath.startsWith(`${pendingDelete.path}/`))) {
        closeDiffContent();
      }
      if (pendingDelete.kind === 'directory') {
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
      if (activePreviewPath && (activePreviewPath === pendingDelete.entry.path || activePreviewPath.startsWith(`${pendingDelete.entry.path}/`))) {
        closeDiffContent();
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
        requestPanelFilesSearch(trimmed);
      } else {
        refreshLocalTree();
      }
    } else {
      requestRemoteFiles(effectiveSource, remoteDirPath, trimmed);
    }
  };

  const trimmedQuery = query.trim();
  const rootDirState = panelFiles.dirs[''];
  const searchState = panelFiles.search;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="right-panel-files">
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => void handleBrowserFilePicked(e)}
      />

      {/* 来源切换栏：本地工作区 / Google Cloud Storage / Google Drive / WebDAV */}
      <div className="flex shrink-0 items-center gap-1.5 border-b border-sidebar-border px-2.5 py-2">
        <Select
          value={effectiveSource}
          onValueChange={(next) => {
            setSelectedSource(next);
            setRemoteDirPath('');
            setQuery('');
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

      {/* 搜索与上传 / 新建文件夹 / 刷新工具栏 */}
      <div className="flex shrink-0 items-center gap-1.5 border-b border-sidebar-border px-2.5 py-2">
        <div className="relative min-w-0 flex-1">
          <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-3" />
          <Input
            size="sm"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('wb.rightPanel.filesSearch')}
            aria-label={t('wb.rightPanel.filesSearch')}
            data-testid="right-panel-files-search"
            className="bg-surface/90 pr-7 pl-8 text-body-sm"
          />
          {query ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t('common.close')}
              onClick={() => setQuery('')}
              className="absolute top-1/2 right-1 -translate-y-1/2 text-ink-3 hover:bg-hover hover:text-ink"
            >
              <CloseIcon className="size-3" />
            </Button>
          ) : null}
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
            trimmedQuery ? (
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
                    const slash = normalized.lastIndexOf('/');
                    const name = slash >= 0 ? normalized.slice(slash + 1) : normalized;
                    const dir = slash >= 0 ? normalized.slice(0, slash) : '';
                    const status = statusByPath.get(normalized);
                    const badge = status ? STATUS_BADGE_MAP[status] : undefined;
                    const isSelected = item.kind === 'file' && activePreviewPath === normalized;
                    return (
                      <div
                        key={`${item.kind}:${normalized}`}
                        className={cn(
                          'group flex w-full items-center gap-1 rounded-control pr-1 transition-colors duration-100 hover:bg-hover',
                          isSelected && 'bg-hover font-medium',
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
                        >
                          {item.kind === 'directory' ? (
                            <VscodeFolderIcon className="size-4 shrink-0" />
                          ) : (
                            <FileTypeIcon path={normalized} className="size-4 shrink-0" />
                          )}
                          <span className="min-w-0 flex-1 truncate text-body-sm text-ink">{name}</span>
                          {dir ? (
                            <span className="max-w-28 shrink-0 truncate font-mono text-caption text-ink-3">{dir}</span>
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
            ) : !rootDirState || (rootDirState.loading && !rootDirState.loaded && rootDirState.items.length === 0) ? (
              <div className="px-2 py-6 text-center text-body-sm text-ink-3">{t('wb.rightPanel.filesLoading')}</div>
            ) : rootDirState.error && rootDirState.items.length === 0 ? (
              <div className="px-3 py-6 text-center text-body-sm text-err" data-testid="right-panel-files-error">
                {rootDirState.error}
              </div>
            ) : rootDirState.items.length === 0 ? (
              <div className="px-2 py-6 text-center text-body-sm text-ink-3">{t('wb.rightPanel.filesEmpty')}</div>
            ) : (
              <div className="flex flex-col gap-0.5" data-testid="right-panel-files-tree">
                <WorkspaceDirEntries
                  dirPath=""
                  depth={0}
                  dirs={panelFiles.dirs}
                  expandedDirs={expandedDirs}
                  activePreviewPath={activePreviewPath}
                  statusByPath={statusByPath}
                  readOnly={readOnly}
                  deleteLabel={t('wb.rightPanel.filesDelete')}
                  loadingLabel={t('wb.rightPanel.filesLoading')}
                  emptyDirLabel={t('wb.rightPanel.filesEmptyDir')}
                  truncatedLabel={(count) => t('wb.rightPanel.filesTruncated', count)}
                  onToggleDir={toggleDir}
                  onPreviewFile={previewLocalFile}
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
                const isSelected = entry.kind === 'file' && activePreviewPath === entry.path;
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
                      {entry.kind === 'directory' ? (
                        <VscodeFolderIcon className="size-4 shrink-0" />
                      ) : (
                        <FileTypeIcon path={entry.name} className="size-4 shrink-0" />
                      )}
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

function WorkspaceDirEntries({
  dirPath,
  depth,
  dirs,
  expandedDirs,
  activePreviewPath,
  statusByPath,
  readOnly,
  deleteLabel,
  loadingLabel,
  emptyDirLabel,
  truncatedLabel,
  onToggleDir,
  onPreviewFile,
  onRequestDelete,
}: {
  readonly dirPath: string;
  readonly depth: number;
  readonly dirs: Readonly<Record<string, PanelDirState>>;
  readonly expandedDirs: Readonly<Record<string, boolean>>;
  readonly activePreviewPath?: string;
  readonly statusByPath: ReadonlyMap<string, SourceControlFileView['status']>;
  readonly readOnly: boolean;
  readonly deleteLabel: string;
  readonly loadingLabel: string;
  readonly emptyDirLabel: string;
  readonly truncatedLabel: (count: number) => string;
  readonly onToggleDir: (path: string) => void;
  readonly onPreviewFile: (path: string) => void;
  readonly onRequestDelete: (target: { readonly path: string; readonly name: string; readonly kind: 'file' | 'directory' }) => void;
}) {
  const dirState = dirs[dirPath];
  const entries = dirState?.items ?? [];

  return (
    <>
      {entries.map((entry) => {
        const normalized = normalizeRelPath(entry.path);
        const name = entryBaseName(normalized);
        if (entry.kind === 'directory') {
          const expanded = Boolean(expandedDirs[normalized]);
          const childState = dirs[normalized];
          const childLoading = !childState || (childState.loading && !childState.loaded && childState.items.length === 0);
          return (
            <div key={`dir:${normalized}`} className="flex flex-col">
              <div className="group flex w-full items-center rounded-control pr-1 transition-colors duration-100 hover:bg-hover">
                <button
                  type="button"
                  title={normalized}
                  data-testid={`right-panel-dir-${normalized}`}
                  aria-expanded={expanded}
                  style={{ paddingLeft: `${8 + depth * 14}px` }}
                  className="flex min-w-0 flex-1 items-center gap-1.5 py-1 pr-1 text-left text-body-sm text-ink-2 hover:text-ink"
                  onClick={() => onToggleDir(normalized)}
                >
                  {expanded ? (
                    <ChevronDownIcon className="size-3 shrink-0 text-ink-3" />
                  ) : (
                    <ChevronRightIcon className="size-3 shrink-0 text-ink-3" />
                  )}
                  {expanded ? (
                    <VscodeFolderOpenIcon className="size-4 shrink-0" />
                  ) : (
                    <VscodeFolderIcon className="size-4 shrink-0" />
                  )}
                  <span className="min-w-0 flex-1 truncate">{name}</span>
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
              {expanded ? (
                childLoading ? (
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
                ) : childState.items.length === 0 ? (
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
                    readOnly={readOnly}
                    deleteLabel={deleteLabel}
                    loadingLabel={loadingLabel}
                    emptyDirLabel={emptyDirLabel}
                    truncatedLabel={truncatedLabel}
                    onToggleDir={onToggleDir}
                    onPreviewFile={onPreviewFile}
                    onRequestDelete={onRequestDelete}
                  />
                )
              ) : null}
            </div>
          );
        }

        const status = statusByPath.get(normalized);
        const badge = status ? STATUS_BADGE_MAP[status] : undefined;
        const isSelected = activePreviewPath === normalized;
        return (
          <div
            key={`file:${normalized}`}
            className={cn(
              'group flex w-full items-center rounded-control pr-1 transition-colors duration-100 hover:bg-hover',
              isSelected && 'bg-hover font-medium',
            )}
          >
            <button
              type="button"
              title={normalized}
              data-testid={`right-panel-file-${normalized}`}
              style={{ paddingLeft: `${24 + depth * 14}px` }}
              className="flex min-w-0 flex-1 items-center gap-1.5 py-1 pr-1 text-left text-body-sm text-ink"
              onClick={() => onPreviewFile(normalized)}
            >
              <FileTypeIcon path={normalized} className="size-4 shrink-0" />
              <span className="min-w-0 flex-1 truncate">{name}</span>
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
