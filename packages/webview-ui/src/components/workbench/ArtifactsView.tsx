/**
 * 工作台 · 产物模块（对齐 Kettu Artifacts 的页面、交互与功能）：
 * 1. 列表页：
 *    - 顶部 Kettu 风格标题与说明；
 *    - 空态：Kettu `NoArtifacts` 卡片网格（5 种类型卡片 → KindSketch 示意图 + 光晕面板），
 *      底部「或者导入你已有的页面」与导入文件/文件夹菜单；
 *    - 已存在产物时：顶部「让智能体做一份」平衡网格条 + 类型标签 / 项目筛选 / 来源与状态筛选 /
 *      排列分组（最近 / 按项目 / 按类型 / 名称） / 搜索（Ctrl+F + 命中高亮 + 匹配计数）/ 多选 / 导入；
 *    - 支持折叠分组、Shift+Click 范围连选、Ctrl+A 全选、Esc 退出、底部浮动批量操作栏、
 *      方向键网格导航与最近删除（批量多选 / 批量恢复 / 清空回收站）。
 * 2. 查看器：支持 HTML 沙箱实时预览（桌面/移动视口 + 预览/源码切换）、Markdown 阅读/源码与大纲、
 *    CSV/TSV 交互排序与筛选、SVG 画布点阵缩放、上一份/下一份切换、详情弹层与「让智能体修改」。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent,
} from 'react';
import type { ArtifactItem, ArtifactKind, ArtifactOrigin } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useT, type MessageKey } from '../../i18n.ts';
import { copyTextToClipboard } from '../../lib/clipboard.ts';
import { cn } from '../../lib/utils.ts';
import {
  getState,
  pushLocalToast,
  requestPrefill,
  setActiveModule,
  useView,
} from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import {
  CheckIcon,
  ChecklistIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  FilterIcon,
  FolderIcon,
  RefreshIcon,
  RotateCcwIcon,
  SearchIcon,
  SlidersIcon,
  TrashIcon,
} from '../icons.tsx';
import { ArtifactCard } from './artifacts/ArtifactCard.tsx';
import { ConfirmArtifactDialog, RenameArtifactDialog } from './artifacts/ArtifactDialogs.tsx';
import { ArtifactImportMenu } from './artifacts/ArtifactImportMenu.tsx';
import { ArtifactKindGlyph } from './artifacts/ArtifactKindIcon.tsx';
import { ArtifactKindSketch } from './artifacts/ArtifactKindSketch.tsx';
import { ArtifactViewer } from './artifacts/ArtifactViewer.tsx';
import {
  ARTIFACT_ARRANGE_MODES,
  ARTIFACT_KINDS,
  arrangeArtifacts,
  filterArtifacts,
  getGroupSelectionState,
  invertArtifactSelection,
  isArtifactChanged,
  pruneSelection,
  toggleArtifactSelection,
  toggleGroupSelection,
  type ArtifactArrangeMode,
  type ArtifactGroup,
} from './artifacts/artifactModel.ts';
import './artifacts/kettu-card.css';
import './artifacts/kettu-arts.css';
import './artifacts/artifacts.css';

let nextArtifactPreviewRequestId = 0;

type KindFilter = 'all' | ArtifactKind;
type SelectScope = 'live' | 'trash' | null;

const ARRANGE_STORAGE_KEY = 'halo.artifacts.arrange';

function loadSavedArrange(): ArtifactArrangeMode {
  try {
    const raw = window.localStorage.getItem(ARRANGE_STORAGE_KEY);
    if (raw === 'recent' || raw === 'project' || raw === 'kind' || raw === 'name') return raw;
  } catch {
    // 忽略受限存储环境
  }
  return 'recent';
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable;
}

/** 方向键网格导航（对齐 Kettu `ArtifactsPage` 键盘导航）。 */
function handleGridKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
  const target = event.target as HTMLElement | null;
  if (!target?.dataset.artifactCard || event.altKey || event.metaKey || event.ctrlKey) return;
  const cards = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[data-artifact-card]'));
  const idx = cards.indexOf(target);
  if (idx < 0) return;

  let next: HTMLElement | undefined;
  switch (event.key) {
    case 'ArrowLeft':
      next = cards[idx - 1];
      break;
    case 'ArrowRight':
      next = cards[idx + 1];
      break;
    case 'Home':
      next = cards[0];
      break;
    case 'End':
      next = cards.at(-1);
      break;
    case 'ArrowUp':
    case 'ArrowDown': {
      const dir = event.key === 'ArrowUp' ? -1 : 1;
      const rect = target.getBoundingClientRect();
      const centerX = rect.left + rect.width / 2;
      let targetRowTop: number | null = null;
      let best: { el: HTMLElement; dist: number } | undefined;
      for (const candidate of cards) {
        const cr = candidate.getBoundingClientRect();
        if (!(dir < 0 ? cr.top < rect.top - 1 : cr.top > rect.top + 1)) continue;
        if (targetRowTop === null || (dir < 0 ? cr.top > targetRowTop + 1 : cr.top < targetRowTop - 1)) {
          targetRowTop = cr.top;
          best = undefined;
        } else if (Math.abs(cr.top - targetRowTop) > 1) {
          continue;
        }
        const dist = Math.abs(cr.left + cr.width / 2 - centerX);
        if (!best || dist < best.dist) best = { el: candidate, dist };
      }
      next = best?.el;
      break;
    }
    default:
      return;
  }
  if (!next) return;
  event.preventDefault();
  next.focus();
}

function MakeArtifactsRow({
  disabled,
  onPick,
}: {
  readonly disabled: boolean;
  readonly onPick: (kind: ArtifactKind) => void;
}) {
  const t = useT();
  return (
    <div className="k-arts__make" data-testid="artifacts-make-row">
      <span className="k-arts__make-label">{t('wb.artifacts.emptyAskTitle')}</span>
      <div className="k-arts__make-row">
        {ARTIFACT_KINDS.map((kind) => (
          <button
            key={kind}
            type="button"
            className="k-arts__make-tile"
            data-kind={kind}
            disabled={disabled}
            data-testid={`artifact-make-${kind}`}
            onClick={() => onPick(kind)}
          >
            <span className="k-arts__make-mark">
              <ArtifactKindGlyph kind={kind} className="size-[15px]" />
            </span>
            <span className="k-arts__make-text">
              <b>{t(`wb.artifacts.ask.${kind}.name` as MessageKey)}</b>
              <small>{t(`wb.artifacts.ask.${kind}.line` as MessageKey)}</small>
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}

export function ArtifactsView() {
  const t = useT();
  const artifacts = useView((s) => s.workbench.artifacts);
  const deletedArtifacts = useView((s) => s.workbench.deletedArtifacts);
  const preview = useView((s) => s.artifactPreview);
  const locale = useView((s) => s.locale);
  const clientSurface = useView((s) => s.clientSurface);
  const clientScope = useView((s) => s.clientScope);
  const remoteReadOnly = clientSurface === 'mobile-web' && clientScope === 'read-only';

  const [selectedId, setSelectedId] = useState<string | undefined>();
  const [kindFilter, setKindFilter] = useState<KindFilter>('all');
  const [projectFilter, setProjectFilter] = useState<string>('all');
  const [originFilters, setOriginFilters] = useState<readonly ArtifactOrigin[]>([]);
  const [query, setQuery] = useState('');
  const [onlyChanged, setOnlyChanged] = useState(false);
  const [arrange, setArrange] = useState<ArtifactArrangeMode>(loadSavedArrange);
  const [foldedGroups, setFoldedGroups] = useState<ReadonlySet<string>>(() => new Set());
  const [trashOpen, setTrashOpen] = useState(false);

  // Kettu 多选模式状态
  const [selectScope, setSelectScope] = useState<SelectScope>(null);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [anchorId, setAnchorId] = useState<string | null>(null);

  const [renameTarget, setRenameTarget] = useState<ArtifactItem | undefined>();
  const [renameTitle, setRenameTitle] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<ArtifactItem | undefined>();
  const [eraseTarget, setEraseTarget] = useState<ArtifactItem | undefined>();
  const [batchEraseTargets, setBatchEraseTargets] = useState<readonly ArtifactItem[] | undefined>();
  const [emptyTrashConfirm, setEmptyTrashConfirm] = useState(false);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    postToHost({ type: 'refreshArtifacts', payload: {} });
  }, []);

  const updateArrange = (next: ArtifactArrangeMode) => {
    setArrange(next);
    try {
      window.localStorage.setItem(ARRANGE_STORAGE_KEY, next);
    } catch {
      // 忽略
    }
  };

  const selectedArtifact = artifacts.find((artifact) => artifact.id === selectedId);

  useEffect(() => {
    if (selectedId && !selectedArtifact) setSelectedId(undefined);
  }, [selectedId, selectedArtifact]);

  const collator = useMemo(
    () => new Intl.Collator(locale === 'zh' ? 'zh-CN' : 'en', { numeric: true, sensitivity: 'base' }),
    [locale],
  );

  const projectOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const artifact of [...artifacts, ...deletedArtifacts]) {
      if (!artifact.projectPath || map.has(artifact.projectPath)) continue;
      map.set(artifact.projectPath, artifact.projectName || artifact.projectPath);
    }
    return [...map.entries()]
      .map(([path, name]) => ({ path, name }))
      .sort((a, b) => collator.compare(a.name, b.name));
  }, [artifacts, deletedArtifacts, collator]);

  const changedCount = useMemo(() => artifacts.filter(isArtifactChanged).length, [artifacts]);

  useEffect(() => {
    if (onlyChanged && changedCount === 0) setOnlyChanged(false);
  }, [onlyChanged, changedCount]);

  // 搜索前的过滤集合（用于 Kettu 匹配计数提示“N 个产物里有 M 个匹配”）
  const preQueryFiltered = useMemo(
    () =>
      filterArtifacts(artifacts, {
        query: '',
        kind: kindFilter,
        projectPath: projectFilter,
        origins: originFilters,
        onlyChanged,
      }),
    [artifacts, kindFilter, projectFilter, originFilters, onlyChanged],
  );

  const filtered = useMemo(
    () =>
      query.trim()
        ? filterArtifacts(preQueryFiltered, {
            query,
            kind: 'all',
            projectPath: 'all',
            onlyChanged: false,
          })
        : preQueryFiltered,
    [preQueryFiltered, query],
  );

  const groups = useMemo(
    () => arrangeArtifacts(filtered, arrange, collator),
    [filtered, arrange, collator],
  );

  const allLiveIds = useMemo(() => groups.flatMap((g) => g.artifacts.map((a) => a.id)), [groups]);
  const visibleLiveIds = useMemo(
    () => groups.flatMap((g) => (foldedGroups.has(g.key) ? [] : g.artifacts.map((a) => a.id))),
    [groups, foldedGroups],
  );
  const allTrashIds = useMemo(() => deletedArtifacts.map((a) => a.id), [deletedArtifacts]);

  const liveSelecting = !remoteReadOnly && selectScope === 'live' && allLiveIds.length > 0;
  const trashSelecting = !remoteReadOnly && selectScope === 'trash' && trashOpen && allTrashIds.length > 0;
  const liveSelected = useMemo(
    () => (liveSelecting ? pruneSelection(selectedIds, allLiveIds) : new Set<string>()),
    [liveSelecting, selectedIds, allLiveIds],
  );
  const trashSelected = useMemo(
    () => (trashSelecting ? pruneSelection(selectedIds, allTrashIds) : new Set<string>()),
    [trashSelecting, selectedIds, allTrashIds],
  );

  const exitSelectMode = useCallback(() => {
    setSelectScope(null);
    setSelectedIds(new Set());
    setAnchorId(null);
  }, []);

  const toggleLiveSelectMode = () => {
    if (remoteReadOnly) return;
    if (liveSelecting) {
      exitSelectMode();
    } else if (allLiveIds.length > 0) {
      setSelectScope('live');
      setSelectedIds(new Set());
      setAnchorId(null);
    }
  };

  const toggleTrashSelectMode = () => {
    if (remoteReadOnly) return;
    if (trashSelecting) {
      exitSelectMode();
    } else if (allTrashIds.length > 0) {
      setTrashOpen(true);
      setSelectScope('trash');
      setSelectedIds(new Set());
      setAnchorId(null);
    }
  };

  const handleToggleCardSelection = (
    scope: 'live' | 'trash',
    id: string,
    event: MouseEvent<HTMLButtonElement>,
  ) => {
    const ordered = scope === 'live' ? visibleLiveIds : allTrashIds;
    const current = scope === 'live' ? liveSelected : trashSelected;
    const res = toggleArtifactSelection(current, ordered, id, selectScope === scope ? anchorId : null, event.shiftKey);
    if (scope === 'trash') setTrashOpen(true);
    setSelectScope(scope);
    setSelectedIds(res.selected);
    setAnchorId(res.anchorId);
  };

  const selectAllLive = useCallback(() => {
    setSelectedIds(new Set(allLiveIds));
    setAnchorId(allLiveIds.at(-1) ?? null);
  }, [allLiveIds]);

  const invertLive = () => {
    setSelectedIds(invertArtifactSelection(allLiveIds, liveSelected));
    setAnchorId(null);
  };

  const selectAllTrash = useCallback(() => {
    setSelectedIds(new Set(allTrashIds));
    setAnchorId(allTrashIds.at(-1) ?? null);
  }, [allTrashIds]);

  const invertTrash = () => {
    setSelectedIds(invertArtifactSelection(allTrashIds, trashSelected));
    setAnchorId(null);
  };

  // Kettu 快捷键：Ctrl/Cmd+F 聚焦搜索，Ctrl/Cmd+A 多选全选，Esc 退出多选或清空搜索
  useEffect(() => {
    if (selectedArtifact) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const inView = event.target === document.body || rootRef.current?.contains(event.target as Node);
      const mod = event.metaKey || event.ctrlKey;
      if (mod && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'f') {
        if (!searchInputRef.current) return;
        event.preventDefault();
        searchInputRef.current.focus();
        searchInputRef.current.select();
        return;
      }
      if (mod && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'a') {
        if ((liveSelecting || trashSelecting) && inView && !isEditableElement(event.target)) {
          event.preventDefault();
          if (liveSelecting) selectAllLive();
          else if (trashSelecting) selectAllTrash();
        }
        return;
      }
      if (event.key === 'Escape' && inView) {
        if (document.querySelector('[role="dialog"]')) return;
        if (liveSelecting || trashSelecting) {
          event.preventDefault();
          exitSelectMode();
        } else if (query && !isEditableElement(event.target)) {
          event.preventDefault();
          setQuery('');
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedArtifact, liveSelecting, trashSelecting, query, exitSelectMode, selectAllLive, selectAllTrash]);

  const clearFilters = () => {
    setKindFilter('all');
    setProjectFilter('all');
    setOriginFilters([]);
    setQuery('');
    setOnlyChanged(false);
  };

  const openViewer = useCallback((artifact: ArtifactItem) => {
    setSelectedId(artifact.id);
    postToHost({ type: 'markArtifactSeen', payload: { id: artifact.id } });
    nextArtifactPreviewRequestId += 1;
    postToHost({
      type: 'readArtifactPreview',
      payload: { id: artifact.id, requestId: nextArtifactPreviewRequestId },
    });
  }, []);

  const openInEditor = (artifact: ArtifactItem) => {
    postToHost({ type: 'openFile', payload: { path: artifact.path } });
  };

  const askAgentEdit = (artifact: ArtifactItem) => {
    setActiveModule('sessions');
    requestPrefill(t('wb.artifacts.askEditPrompt', artifact.relativePath || artifact.title));
  };

  const copyPath = (artifact: ArtifactItem) => {
    void copyTextToClipboard(artifact.path).then((ok) => {
      if (ok) pushLocalToast('info', t('wb.artifacts.copiedToast'));
    });
  };

  const startRename = (artifact: ArtifactItem) => {
    setRenameTarget(artifact);
    setRenameTitle(artifact.title);
  };

  const submitRename = () => {
    if (!renameTarget) return;
    const title = renameTitle.trim();
    if (!title) return;
    postToHost({ type: 'renameArtifact', payload: { id: renameTarget.id, title } });
    setRenameTarget(undefined);
  };

  const confirmDelete = () => {
    if (!deleteTarget) return;
    postToHost({ type: 'deleteArtifact', payload: { id: deleteTarget.id } });
    if (selectedId === deleteTarget.id) setSelectedId(undefined);
    setDeleteTarget(undefined);
  };

  const confirmErase = () => {
    if (!eraseTarget) return;
    postToHost({ type: 'eraseArtifact', payload: { id: eraseTarget.id } });
    setEraseTarget(undefined);
  };

  const confirmBatchErase = () => {
    if (!batchEraseTargets || batchEraseTargets.length === 0) return;
    const ids = batchEraseTargets.map((item) => item.id);
    postToHost({ type: 'eraseArtifacts', payload: { ids } });
    pushLocalToast('info', t('wb.artifacts.batch.erasedToast', ids.length));
    setBatchEraseTargets(undefined);
    exitSelectMode();
  };

  const handleBatchSoftDelete = () => {
    const ids = [...liveSelected];
    if (ids.length === 0) return;
    postToHost({ type: 'deleteArtifacts', payload: { ids } });
    pushLocalToast('info', t('wb.artifacts.batch.movedToast', ids.length));
    exitSelectMode();
  };

  const handleBatchRestore = (items: readonly ArtifactItem[]) => {
    if (items.length === 0) return;
    const ids = items.map((item) => item.id);
    if (ids.length === 1) {
      postToHost({ type: 'restoreArtifact', payload: { id: ids[0]! } });
    } else {
      postToHost({ type: 'restoreArtifacts', payload: { ids } });
    }
    pushLocalToast('info', t('wb.artifacts.batch.restoredToast', ids.length));
    if (trashSelecting) exitSelectMode();
  };

  const confirmEmptyTrash = () => {
    postToHost({ type: 'emptyArtifactsTrash', payload: {} });
    setEmptyTrashConfirm(false);
    if (trashSelecting) exitSelectMode();
  };

  const askKind = (kind: ArtifactKind) => {
    const currentTabKey = getState().tabs.active;
    setActiveModule('sessions');
    requestPrefill(
      t(`wb.artifacts.askPrompt.${kind}` as MessageKey),
      'replace',
      undefined,
      currentTabKey ? { afterTabChange: currentTabKey } : undefined,
    );
    postToHost({ type: 'newSession', payload: {} });
  };

  const toggleOriginFilter = (origin: ArtifactOrigin) => {
    setOriginFilters((prev) =>
      prev.includes(origin) ? prev.filter((item) => item !== origin) : [...prev, origin],
    );
  };

  const toggleFoldGroup = (key: string) => {
    setFoldedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const dialogs = (
    <>
      <RenameArtifactDialog
        open={renameTarget !== undefined}
        value={renameTitle}
        onValueChange={setRenameTitle}
        onClose={() => setRenameTarget(undefined)}
        onSubmit={submitRename}
      />
      <ConfirmArtifactDialog
        open={deleteTarget !== undefined}
        title={t('wb.artifacts.deleteTitle')}
        description={t('wb.artifacts.deleteDesc', deleteTarget?.title ?? '')}
        confirmLabel={t('wb.artifacts.card.delete')}
        destructive
        testId="artifact-delete-dialog"
        confirmTestId="artifact-delete-confirm"
        onClose={() => setDeleteTarget(undefined)}
        onConfirm={confirmDelete}
      />
      <ConfirmArtifactDialog
        open={eraseTarget !== undefined}
        title={t('wb.artifacts.eraseTitle')}
        description={t('wb.artifacts.eraseDesc', eraseTarget?.title ?? '')}
        confirmLabel={t('wb.artifacts.erase')}
        destructive
        testId="artifact-erase-dialog"
        confirmTestId="artifact-erase-confirm"
        onClose={() => setEraseTarget(undefined)}
        onConfirm={confirmErase}
      />
      <ConfirmArtifactDialog
        open={batchEraseTargets !== undefined}
        title={t('wb.artifacts.batch.eraseTitle')}
        description={t('wb.artifacts.batch.eraseDesc', batchEraseTargets?.length ?? 0)}
        confirmLabel={t('wb.artifacts.batch.erase', batchEraseTargets?.length ?? 0)}
        destructive
        testId="artifact-batch-erase-dialog"
        confirmTestId="artifact-batch-erase-confirm"
        onClose={() => setBatchEraseTargets(undefined)}
        onConfirm={confirmBatchErase}
      />
      <ConfirmArtifactDialog
        open={emptyTrashConfirm}
        title={t('wb.artifacts.emptyTrashTitle')}
        description={t('wb.artifacts.emptyTrashDesc', deletedArtifacts.length)}
        confirmLabel={t('wb.artifacts.emptyTrash')}
        destructive
        testId="artifact-empty-trash-dialog"
        confirmTestId="artifact-empty-trash-confirm"
        onClose={() => setEmptyTrashConfirm(false)}
        onConfirm={confirmEmptyTrash}
      />
    </>
  );

  // 查看器模式（支持上一份 / 下一份切换）
  if (selectedArtifact) {
    const orderedArtifacts = groups.flatMap((g) => g.artifacts);
    const currentIndex = orderedArtifacts.findIndex((a) => a.id === selectedArtifact.id);
    const prevArtifact = currentIndex > 0 ? orderedArtifacts[currentIndex - 1] : undefined;
    const nextArtifact =
      currentIndex >= 0 && currentIndex + 1 < orderedArtifacts.length
        ? orderedArtifacts[currentIndex + 1]
        : undefined;
    return (
      <>
        <div className="k-arts-shell" data-testid="artifacts-viewer-shell">
          <ArtifactViewer
            artifact={selectedArtifact}
            artifacts={orderedArtifacts}
            preview={preview}
            remoteReadOnly={remoteReadOnly}
            hasPrev={prevArtifact !== undefined}
            hasNext={nextArtifact !== undefined}
            onPrev={prevArtifact ? () => openViewer(prevArtifact) : undefined}
            onNext={nextArtifact ? () => openViewer(nextArtifact) : undefined}
            onSelectArtifact={openViewer}
            onBack={() => setSelectedId(undefined)}
            onAskAgent={() => askAgentEdit(selectedArtifact)}
            onCopyPath={() => copyPath(selectedArtifact)}
            onOpenEditor={() => openInEditor(selectedArtifact)}
            onRename={() => startRename(selectedArtifact)}
            onDelete={() => setDeleteTarget(selectedArtifact)}
          />
        </div>
        {dialogs}
      </>
    );
  }

  const kindTabs: readonly KindFilter[] = ['all', ...ARTIFACT_KINDS];
  const kindLabel = (kind: KindFilter): string =>
    kind === 'all' ? t('wb.artifacts.allKinds') : t(`wb.artifacts.kind.${kind}` as MessageKey);

  // Kettu 筛选标签（项目 / 来源 / 状态），支持逐个点击 × 移除或全部清除
  const activeFilterChips: {
    readonly key: string;
    readonly group: string;
    readonly label: string;
    readonly onRemove: () => void;
  }[] = [];
  if (projectFilter !== 'all') {
    const projName = projectOptions.find((p) => p.path === projectFilter)?.name ?? projectFilter;
    activeFilterChips.push({
      key: `project:${projectFilter}`,
      group: t('wb.artifacts.metaProject'),
      label: projName,
      onRemove: () => setProjectFilter('all'),
    });
  }
  for (const origin of originFilters) {
    activeFilterChips.push({
      key: `origin:${origin}`,
      group: t('wb.artifacts.filterOrigin'),
      label: origin === 'imported' ? t('wb.artifacts.originImported') : t('wb.artifacts.originWorkspace'),
      onRemove: () => toggleOriginFilter(origin),
    });
  }
  if (onlyChanged) {
    activeFilterChips.push({
      key: 'status:updated',
      group: t('wb.artifacts.filterStatus'),
      label: t('wb.artifacts.statusUpdated'),
      onRemove: () => setOnlyChanged(false),
    });
  }

  const extraFilterCount = originFilters.length + (onlyChanged ? 1 : 0);
  const showProjectOnCard = arrange !== 'project' && projectFilter === 'all' && projectOptions.length > 1;
  const trimmedQuery = query.trim();
  const showLiveBulkBar = liveSelecting && liveSelected.size > 0;
  const showTrashBulkBar = trashSelecting && trashSelected.size > 0;
  const bulkBarVisible = showLiveBulkBar || showTrashBulkBar;
  const selectedTrashItems = deletedArtifacts.filter((a) => trashSelected.has(a.id));

  const renderGroupHeader = (group: ArtifactGroup) => {
    if (group.of.kind === 'all') return null;
    const folded = foldedGroups.has(group.key);
    const groupIds = group.artifacts.map((a) => a.id);
    const selState = liveSelecting ? getGroupSelectionState(groupIds, liveSelected) : null;

    let icon: React.ReactNode = null;
    let label = '';
    if (group.of.kind === 'project') {
      icon = <FolderIcon className="size-4 shrink-0 text-ink-2" />;
      label = group.of.name;
    } else if (group.of.kind === 'no-project') {
      icon = <FolderIcon className="size-4 shrink-0 text-ink-3" />;
      label = t('wb.artifacts.card.noProject');
    } else if (group.of.kind === 'kind') {
      icon = (
        <span className="k-art__kmark" data-kind={group.of.artifactKind}>
          <ArtifactKindGlyph kind={group.of.artifactKind} className="size-[11px]" />
        </span>
      );
      label = t(`wb.artifacts.kind.${group.of.artifactKind}` as MessageKey);
    }

    return (
      <div className="k-arts__group-row" role="heading" aria-level={2}>
        {selState ? (
          <Checkbox
            className="k-arts__group-check"
            checked={selState.state === 'on' ? true : selState.state === 'mixed' ? 'indeterminate' : false}
            aria-label={t('wb.artifacts.selectGroup', label)}
            data-testid={`artifact-group-check-${group.key}`}
            onCheckedChange={() => setSelectedIds(toggleGroupSelection(liveSelected, groupIds))}
          />
        ) : null}
        <button
          type="button"
          className="k-arts__group-head"
          aria-expanded={!folded}
          data-testid={`artifact-group-${group.key}`}
          onClick={() => toggleFoldGroup(group.key)}
        >
          {icon}
          <span className="k-arts__group-name">{label}</span>
          <small className="k-num">
            {selState && selState.selectedCount > 0
              ? t('wb.artifacts.groupSelected', selState.selectedCount, group.artifacts.length)
              : group.artifacts.length}
          </small>
          <span className="k-arts__group-fold">
            <ChevronDownIcon className="size-3.5" />
          </span>
        </button>
      </div>
    );
  };

  const trashSection =
    deletedArtifacts.length > 0 ? (
      <div className="k-arts__bin-box" data-open={trashOpen || undefined} data-testid="artifacts-trash">
        <div className="k-arts__bin-strip">
          <button
            type="button"
            className="k-arts__bin"
            data-testid="artifacts-trash-toggle"
            aria-expanded={trashOpen}
            onClick={() => {
              const nextOpen = !trashOpen;
              setTrashOpen(nextOpen);
              if (!nextOpen && selectScope === 'trash') exitSelectMode();
            }}
          >
            <TrashIcon className="size-3.5" />
            <span className="k-arts__bin-title">{t('wb.artifacts.recentlyDeleted')}</span>
            <span className="k-arts__bin-meta k-num">({t('wb.artifacts.trashSummary', deletedArtifacts.length)})</span>
            <span className="k-arts__bin-chevron">
              <ChevronRightIcon className="size-3.5" />
            </span>
          </button>
          <div className="k-arts__bin-actions">
            {!remoteReadOnly ? (
              <>
                <button
                  type="button"
                  className="k-arts__bin-action"
                  aria-pressed={trashSelecting}
                  data-active={trashSelecting || undefined}
                  data-testid="artifacts-trash-select-btn"
                  onClick={toggleTrashSelectMode}
                >
                  <ChecklistIcon className="size-3.5" />
                  <span>
                    {trashSelecting && trashSelected.size > 0
                      ? t('wb.artifacts.trashSelectCount', trashSelected.size)
                      : t('wb.artifacts.trashSelect')}
                  </span>
                </button>
                <button
                  type="button"
                  className="k-arts__bin-action k-arts__bin-action--accent"
                  data-testid="artifacts-trash-restore-all-btn"
                  onClick={() =>
                    handleBatchRestore(trashSelecting && trashSelected.size > 0 ? selectedTrashItems : deletedArtifacts)
                  }
                >
                  <RotateCcwIcon className="size-3.5" />
                  <span>
                    {trashSelecting && trashSelected.size > 0
                      ? t('wb.artifacts.batch.restore', trashSelected.size)
                      : t('wb.artifacts.trashRestoreAll')}
                  </span>
                </button>
                <button
                  type="button"
                  className="k-arts__bin-action k-arts__bin-action--danger"
                  data-testid="artifacts-empty-trash-btn"
                  onClick={() => setEmptyTrashConfirm(true)}
                >
                  {t('wb.artifacts.emptyTrash')}
                </button>
              </>
            ) : null}
          </div>
        </div>
        {trashOpen ? (
          <div className="k-arts__bin-body">
            <p className="k-arts__bin-note">
              {trashSelecting && trashSelected.size === 0 ? (
                <>
                  <span>{t('wb.artifacts.trashSelectHint')}</span>
                  <button type="button" className="k-arts__link" onClick={selectAllTrash}>
                    {t('wb.artifacts.trashSelectAll', allTrashIds.length)}
                  </button>
                  <button type="button" className="k-arts__link k-arts__link--muted" onClick={exitSelectMode}>
                    {t('common.cancel')}
                  </button>
                </>
              ) : (
                t('wb.artifacts.deletedDesc')
              )}
            </p>
            <div className="k-arts__grid" onKeyDown={handleGridKeyDown}>
              {deletedArtifacts.map((artifact, index) => (
                <div
                  key={artifact.id}
                  className="k-arts__cell"
                  data-testid={`artifact-trash-row-${artifact.id}`}
                  data-enter={index < 9 ? '' : undefined}
                  style={index < 9 ? ({ '--i': index } as CSSProperties) : undefined}
                >
                  <ArtifactCard
                    artifact={artifact}
                    deleted
                    remoteReadOnly={remoteReadOnly}
                    selecting={trashSelecting}
                    selected={trashSelected.has(artifact.id)}
                    onToggleSelection={(event) => handleToggleCardSelection('trash', artifact.id, event)}
                    onOpen={() => openViewer(artifact)}
                    onOpenEditor={() => openInEditor(artifact)}
                    onRename={() => startRename(artifact)}
                    onCopyPath={() => copyPath(artifact)}
                    onDelete={() => setEraseTarget(artifact)}
                    onRestore={() => postToHost({ type: 'restoreArtifact', payload: { id: artifact.id } })}
                  />
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </div>
    ) : null;

  return (
    <div ref={rootRef} className="k-arts-shell" data-testid="artifacts-view">
      <div className="k-arts-scroll">
        <div className="k-arts" data-bulk-bar={bulkBarVisible || undefined}>
          <h1 className="k-arts__title">{t('wb.artifacts.title')}</h1>
          <p className="k-arts__sub">{t('wb.artifacts.subtitle')}</p>

          {artifacts.length === 0 ? (
            <>
              <div className="k-arts__empty" data-testid="artifacts-empty-state">
                <h2>{t('wb.artifacts.emptyAskTitle')}</h2>
                <p>{t('wb.artifacts.emptyAskDesc')}</p>
                <div className="k-arts__empty-grid" data-testid="artifacts-ask">
                  {ARTIFACT_KINDS.map((kind, index) => {
                    const name = t(`wb.artifacts.ask.${kind}.name` as MessageKey);
                    return (
                      <div
                        key={kind}
                        className="k-art k-arts__cell"
                        data-kind={kind}
                        data-form="tile"
                        data-enter=""
                        style={{ '--i': index } as CSSProperties}
                      >
                        <button
                          type="button"
                          className="k-art__open"
                          disabled={remoteReadOnly}
                          data-testid={`artifact-ask-${kind}`}
                          onClick={() => askKind(kind)}
                        >
                          <span className="k-art__head">
                            <b className="k-art__name k-arts__empty-name">
                              <span className="k-arts__make-mark" data-kind={kind}>
                                <ArtifactKindGlyph kind={kind} className="size-[13px]" />
                              </span>
                              {name}
                            </b>
                            <span className="ui-as-meta k-art__meta">
                              <span>{t(`wb.artifacts.ask.${kind}.line` as MessageKey)}</span>
                            </span>
                          </span>
                          <span className="k-art__panel">
                            <span aria-hidden="true" className="k-art__glow">
                              <i />
                              <i />
                              <i />
                            </span>
                            <span className="k-art__page">
                              <ArtifactKindSketch kind={kind} title={name} />
                            </span>
                          </span>
                        </button>
                      </div>
                    );
                  })}
                </div>
                <div className="k-arts__empty-import" data-testid="artifacts-empty-import">
                  <span>{t('wb.artifacts.emptyImportLine')}</span>
                  <ArtifactImportMenu
                    triggerTestId="artifacts-import-btn"
                    disabled={remoteReadOnly}
                    label={t('wb.artifacts.importFilesOrFolder')}
                    align="start"
                  />
                </div>
              </div>
              {trashSection}
            </>
          ) : (
            <>
              <MakeArtifactsRow disabled={remoteReadOnly} onPick={askKind} />

              <div className="k-arts__section-head">
                <div className="k-arts__section-left">
                  <span className="k-arts__section-title">
                    {t('wb.artifacts.title')}
                    <small>{filtered.length}</small>
                  </span>
                  <Tabs
                    value={kindFilter}
                    onValueChange={(value) => setKindFilter(value as KindFilter)}
                    className="k-arts__tabs"
                  >
                    <TabsList variant="line" className="tabs w-fit overflow-x-auto overflow-y-hidden">
                      {kindTabs.map((kind) => (
                        <TabsTrigger
                          key={kind}
                          value={kind}
                          data-testid={`artifacts-kind-${kind}`}
                        >
                          {kindLabel(kind)}
                        </TabsTrigger>
                      ))}
                    </TabsList>
                  </Tabs>
                </div>
                <div className="k-arts__section-right">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    data-testid="artifacts-refresh-btn"
                    aria-label={t('wb.artifacts.refresh')}
                    title={t('wb.artifacts.refresh')}
                    onClick={() => postToHost({ type: 'refreshArtifacts', payload: {} })}
                  >
                    <RefreshIcon className="size-3.5" />
                  </Button>

                  <Select value={projectFilter} onValueChange={setProjectFilter}>
                    <SelectTrigger
                      size="sm"
                      aria-label={t('wb.artifacts.metaProject')}
                      data-testid="artifacts-project-filter"
                      className="k-arts__filter-trigger min-w-[126px]"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">{t('wb.artifacts.allProjects')}</SelectItem>
                      {projectOptions.map((option) => (
                        <SelectItem key={option.path} value={option.path}>
                          {option.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>

                  <Popover>
                    <PopoverTrigger asChild>
                      <Button
                        type="button"
                        variant={extraFilterCount > 0 ? 'secondary' : 'outline'}
                        size="sm"
                        data-testid="artifacts-filter-btn"
                        className="k-arts__filter-trigger"
                      >
                        <FilterIcon className="size-3.5" />
                        <span>{t('wb.artifacts.filterLabel')}</span>
                        {extraFilterCount > 0 ? (
                          <span className="k-num rounded-full bg-brand/15 px-1.5 text-caption font-semibold text-brand">
                            {extraFilterCount}
                          </span>
                        ) : null}
                      </Button>
                    </PopoverTrigger>
                    <PopoverContent align="end" className="w-56 p-3" data-testid="artifacts-filter-popover">
                      <div className="flex flex-col gap-3">
                        <div className="flex flex-col gap-1.5">
                          <span className="text-caption font-semibold text-ink-3">
                            {t('wb.artifacts.filterOrigin')}
                          </span>
                          {(['workspace', 'imported'] as const).map((origin) => {
                            const checked = originFilters.includes(origin);
                            const label =
                              origin === 'imported'
                                ? t('wb.artifacts.originImported')
                                : t('wb.artifacts.originWorkspace');
                            return (
                              <label
                                key={origin}
                                className="flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-body-sm text-ink hover:bg-hover"
                              >
                                <Checkbox
                                  checked={checked}
                                  data-testid={`artifacts-filter-origin-${origin}`}
                                  onCheckedChange={() => toggleOriginFilter(origin)}
                                />
                                <span>{label}</span>
                              </label>
                            );
                          })}
                        </div>
                        {changedCount > 0 ? (
                          <div className="flex flex-col gap-1.5 border-t border-line/60 pt-2.5">
                            <span className="text-caption font-semibold text-ink-3">
                              {t('wb.artifacts.filterStatus')}
                            </span>
                            <label className="flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-body-sm text-ink hover:bg-hover">
                              <Checkbox
                                checked={onlyChanged}
                                data-testid="artifacts-filter-status-updated"
                                onCheckedChange={(checked) => setOnlyChanged(checked === true)}
                              />
                              <span>{t('wb.artifacts.statusUpdated')}</span>
                              <span className="k-num ml-auto text-caption text-ink-3">{changedCount}</span>
                            </label>
                          </div>
                        ) : null}
                      </div>
                    </PopoverContent>
                  </Popover>

                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        type="button"
                        variant={arrange !== 'recent' ? 'secondary' : 'outline'}
                        size="sm"
                        data-testid="artifacts-arrange-btn"
                        aria-label={t('wb.artifacts.arrangeMenu', t(`wb.artifacts.arrange.${arrange}` as MessageKey))}
                        className="k-arts__filter-trigger"
                      >
                        <SlidersIcon className="size-3.5" />
                        <span>{t(`wb.artifacts.arrange.${arrange}` as MessageKey)}</span>
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="min-w-40">
                      <DropdownMenuLabel className="text-caption text-ink-3">
                        {t('wb.artifacts.arrange')}
                      </DropdownMenuLabel>
                      <DropdownMenuSeparator />
                      {ARTIFACT_ARRANGE_MODES.map((mode) => (
                        <DropdownMenuItem
                          key={mode}
                          data-testid={`artifacts-arrange-${mode}`}
                          className="justify-between gap-2 text-body-sm"
                          onSelect={() => updateArrange(mode)}
                        >
                          <span>{t(`wb.artifacts.arrange.${mode}` as MessageKey)}</span>
                          {arrange === mode ? <CheckIcon className="size-3.5 text-brand" /> : null}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>

                  <div className="k-arts__search relative">
                    <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-3" />
                    <Input
                      ref={searchInputRef}
                      size="sm"
                      value={query}
                      onChange={(event) => setQuery(event.target.value)}
                      placeholder={t('wb.artifacts.searchPlaceholder')}
                      aria-label={t('wb.artifacts.searchPlaceholder')}
                      data-testid="artifacts-search"
                      className={cn('pl-8', query ? 'pr-7' : '')}
                    />
                    {query ? (
                      <button
                        type="button"
                        aria-label={t('wb.artifacts.clearFilters')}
                        data-testid="artifacts-search-clear"
                        onClick={() => setQuery('')}
                        className="absolute top-1/2 right-1.5 inline-flex size-5 -translate-y-1/2 items-center justify-center rounded-sm text-ink-3 hover:bg-hover hover:text-ink"
                      >
                        <CloseIcon className="size-3" />
                      </button>
                    ) : null}
                  </div>

                  {!remoteReadOnly ? (
                    <Button
                      type="button"
                      variant={liveSelecting ? 'secondary' : 'outline'}
                      size="sm"
                      aria-pressed={liveSelecting}
                      disabled={allLiveIds.length === 0}
                      data-selecting={liveSelecting || undefined}
                      data-testid="artifacts-select-btn"
                      onClick={toggleLiveSelectMode}
                      className="k-arts__select-btn"
                    >
                      <ChecklistIcon className="size-3.5" />
                      <span>
                        {liveSelecting && liveSelected.size > 0
                          ? t('wb.artifacts.selectCount', liveSelected.size)
                          : t('wb.artifacts.select')}
                      </span>
                    </Button>
                  ) : null}

                  <ArtifactImportMenu
                    triggerTestId="artifacts-header-import-btn"
                    disabled={remoteReadOnly}
                    label={t('wb.artifacts.import')}
                  />
                </div>
              </div>

              {activeFilterChips.length > 0 ? (
                <div className="k-arts__chips" data-testid="artifacts-filter-chips">
                  {activeFilterChips.map((chip) => (
                    <span key={chip.key} className="k-arts__chip">
                      <span className="k-arts__chip-group">{chip.group}</span>
                      <span>{chip.label}</span>
                      <button
                        type="button"
                        aria-label={t('wb.artifacts.removeFilter', chip.label)}
                        onClick={chip.onRemove}
                      >
                        <CloseIcon className="size-3" />
                      </button>
                    </span>
                  ))}
                  <button
                    type="button"
                    className="k-arts__link"
                    data-testid="artifacts-chips-clear-all"
                    onClick={() => {
                      setProjectFilter('all');
                      setOriginFilters([]);
                      setOnlyChanged(false);
                    }}
                  >
                    {t('wb.artifacts.clearAll')}
                  </button>
                </div>
              ) : null}

              {trimmedQuery ? (
                <p className="k-arts__line" aria-live="polite" data-testid="artifacts-match-line">
                  {t('wb.artifacts.matchCount', preQueryFiltered.length, filtered.length, trimmedQuery)}
                </p>
              ) : null}

              {liveSelecting && liveSelected.size === 0 ? (
                <p className="k-arts__line k-arts__select-hint" aria-live="polite" data-testid="artifacts-select-hint">
                  <span>{t('wb.artifacts.selectHint')}</span>
                  <button type="button" className="k-arts__link" onClick={selectAllLive}>
                    {t('wb.artifacts.selectAllInView', allLiveIds.length)}
                  </button>
                  <button type="button" className="k-arts__link k-arts__link--muted" onClick={exitSelectMode}>
                    {t('common.cancel')}
                  </button>
                </p>
              ) : null}

              {changedCount > 0 && !trimmedQuery ? (
                <p className="k-arts__line" data-testid="artifacts-changed-banner">
                  <i className="k-art__dot" aria-hidden="true" />
                  {onlyChanged
                    ? t('wb.artifacts.showingChanged', changedCount)
                    : t('wb.artifacts.changedLine', changedCount)}
                  <button
                    type="button"
                    className="k-arts__link"
                    data-testid="artifacts-changed-toggle"
                    onClick={() => setOnlyChanged((prev) => !prev)}
                  >
                    {onlyChanged ? t('wb.artifacts.showAll') : t('wb.artifacts.onlyChanged')}
                  </button>
                </p>
              ) : null}

              {filtered.length === 0 ? (
                <div data-testid="artifacts-no-match" className="k-arts__none">
                  <div className="flex w-full flex-col items-center justify-center gap-2 rounded-2xl bg-field/55 px-6 py-12 text-center dark:bg-surface/65">
                    <SearchIcon className="size-5 text-ink-3" />
                    <p className="text-[14px] font-medium text-ink">{t('wb.artifacts.noMatch')}</p>
                    <p className="text-body-sm text-ink-2">{t('wb.artifacts.noMatchDesc')}</p>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      data-testid="artifacts-clear-filters"
                      className="mt-2"
                      onClick={clearFilters}
                    >
                      {t('wb.artifacts.clearFilters')}
                    </Button>
                  </div>
                </div>
              ) : groups.length === 1 && groups[0]?.of.kind === 'all' ? (
                <div className="k-arts__grid" data-testid="artifacts-grid" onKeyDown={handleGridKeyDown}>
                  {groups[0].artifacts.map((artifact, index) => (
                    <div
                      key={artifact.id}
                      className="k-arts__cell"
                      data-enter={index < 9 ? '' : undefined}
                      style={index < 9 ? ({ '--i': index } as CSSProperties) : undefined}
                    >
                      <ArtifactCard
                        artifact={artifact}
                        remoteReadOnly={remoteReadOnly}
                        query={trimmedQuery}
                        showProject={showProjectOnCard}
                        selecting={liveSelecting}
                        selected={liveSelected.has(artifact.id)}
                        onToggleSelection={(event) => handleToggleCardSelection('live', artifact.id, event)}
                        onOpen={() => openViewer(artifact)}
                        onAskAgent={() => askAgentEdit(artifact)}
                        onOpenEditor={() => openInEditor(artifact)}
                        onRename={() => startRename(artifact)}
                        onCopyPath={() => copyPath(artifact)}
                        onDelete={() => setDeleteTarget(artifact)}
                      />
                    </div>
                  ))}
                </div>
              ) : (
                <div data-testid="artifacts-grid" onKeyDown={handleGridKeyDown}>
                  {groups.map((group) => {
                    const folded = foldedGroups.has(group.key);
                    return (
                      <section
                        key={group.key}
                        className="k-arts__group"
                        data-folded={folded || undefined}
                        data-testid={`artifacts-group-section-${group.key}`}
                      >
                        {renderGroupHeader(group)}
                        {!folded ? (
                          <div className="k-arts__grid">
                            {group.artifacts.map((artifact, index) => (
                              <div
                                key={artifact.id}
                                className="k-arts__cell"
                                data-enter={index < 9 ? '' : undefined}
                                style={index < 9 ? ({ '--i': index } as CSSProperties) : undefined}
                              >
                                <ArtifactCard
                                  artifact={artifact}
                                  remoteReadOnly={remoteReadOnly}
                                  query={trimmedQuery}
                                  showProject={showProjectOnCard}
                                  selecting={liveSelecting}
                                  selected={liveSelected.has(artifact.id)}
                                  onToggleSelection={(event) => handleToggleCardSelection('live', artifact.id, event)}
                                  onOpen={() => openViewer(artifact)}
                                  onAskAgent={() => askAgentEdit(artifact)}
                                  onOpenEditor={() => openInEditor(artifact)}
                                  onRename={() => startRename(artifact)}
                                  onCopyPath={() => copyPath(artifact)}
                                  onDelete={() => setDeleteTarget(artifact)}
                                />
                              </div>
                            ))}
                          </div>
                        ) : null}
                      </section>
                    );
                  })}
                </div>
              )}

              {trashSection}
            </>
          )}
        </div>
      </div>

      {bulkBarVisible ? (
        <div
          className="k-arts__bulk-bar"
          role="toolbar"
          aria-label={t('wb.artifacts.batch.toolbar')}
          data-testid="artifacts-bulk-bar"
        >
          {showLiveBulkBar ? (
            <>
              <span className="k-arts__bulk-count k-num" data-testid="artifacts-bulk-count">
                {t('wb.artifacts.batch.selectedCount', liveSelected.size)}
              </span>
              <button
                type="button"
                className="k-arts__bulk-btn"
                disabled={liveSelected.size === allLiveIds.length}
                data-testid="artifacts-bulk-select-all"
                onClick={selectAllLive}
              >
                {t('wb.artifacts.selectAllInView', allLiveIds.length)}
              </button>
              <button
                type="button"
                className="k-arts__bulk-btn"
                data-testid="artifacts-bulk-invert"
                onClick={invertLive}
              >
                {t('wb.artifacts.batch.invert')}
              </button>
              <button
                type="button"
                className="k-arts__bulk-btn k-arts__bulk-btn--danger"
                data-testid="artifacts-bulk-delete"
                onClick={handleBatchSoftDelete}
              >
                <TrashIcon className="size-3.5" />
                <span>{t('wb.artifacts.batch.moveToTrash', liveSelected.size)}</span>
              </button>
              <button
                type="button"
                className="k-arts__bulk-btn k-arts__bulk-btn--ghost"
                data-testid="artifacts-bulk-cancel"
                onClick={exitSelectMode}
              >
                <span>{t('common.cancel')}</span>
                <kbd className="k-arts__bulk-kbd">Esc</kbd>
              </button>
            </>
          ) : (
            <>
              <span className="k-arts__bulk-count k-num" data-testid="artifacts-bulk-count">
                {t('wb.artifacts.batch.selectedCount', trashSelected.size)}
              </span>
              <button
                type="button"
                className="k-arts__bulk-btn"
                disabled={trashSelected.size === allTrashIds.length}
                data-testid="artifacts-bulk-select-all"
                onClick={selectAllTrash}
              >
                {t('wb.artifacts.trashSelectAll', allTrashIds.length)}
              </button>
              <button
                type="button"
                className="k-arts__bulk-btn"
                data-testid="artifacts-bulk-invert"
                onClick={invertTrash}
              >
                {t('wb.artifacts.batch.invert')}
              </button>
              <button
                type="button"
                className="k-arts__bulk-btn k-arts__bulk-btn--accent"
                data-testid="artifacts-bulk-restore"
                onClick={() => handleBatchRestore(selectedTrashItems)}
              >
                <RotateCcwIcon className="size-3.5" />
                <span>{t('wb.artifacts.batch.restore', trashSelected.size)}</span>
              </button>
              <button
                type="button"
                className="k-arts__bulk-btn k-arts__bulk-btn--danger"
                data-testid="artifacts-bulk-erase"
                onClick={() => setBatchEraseTargets(selectedTrashItems)}
              >
                <TrashIcon className="size-3.5" />
                <span>{t('wb.artifacts.batch.erase', trashSelected.size)}</span>
              </button>
              <button
                type="button"
                className="k-arts__bulk-btn k-arts__bulk-btn--ghost"
                data-testid="artifacts-bulk-cancel"
                onClick={exitSelectMode}
              >
                <span>{t('common.cancel')}</span>
                <kbd className="k-arts__bulk-kbd">Esc</kbd>
              </button>
            </>
          )}
        </div>
      ) : null}

      {dialogs}
    </div>
  );
}
