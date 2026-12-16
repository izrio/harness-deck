/**
 * 工作台 · 产物模块（对齐 Kettu Artifacts 的界面与元素素材）：
 * 1. 列表页：
 *    - 顶部 Kettu 风格标题与说明；
 *    - 空态：Kettu `NoArtifacts` 同款 4 列卡片网格（5 种类型卡片 → KindSketch 示意图 + 光晕面板），
 *      底部「或者导入你已有的页面」与导入文件/文件夹菜单；
 *    - 已存在产物时：顶部「让智能体做一份」紧凑类型条 + 类型标签 / 项目筛选 / 搜索 / 导入，
 *      Kettu 同款 `.k-art` 卡片网格（标题+未读点+类型色块/版本/时间 + 光晕示意页）与最近删除抽屉。
 * 2. 查看器：保留面板内 Markdown / CSV / HTML / 文本 / SVG 预览、在编辑器中打开、重命名与删除。
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { copyTextToClipboard } from '../../lib/clipboard.ts';
import type { ArtifactItem, ArtifactKind } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useT, type MessageKey } from '../../i18n.ts';
import {
  pushLocalToast,
  requestPrefill,
  setActiveModule,
  useView,
} from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import {
  ChevronRightIcon,
  RefreshIcon,
  SearchIcon,
  TrashIcon,
} from '../icons.tsx';
import { ArtifactCard } from './artifacts/ArtifactCard.tsx';
import { ConfirmArtifactDialog, RenameArtifactDialog } from './artifacts/ArtifactDialogs.tsx';
import { ArtifactImportMenu } from './artifacts/ArtifactImportMenu.tsx';
import { ArtifactKindGlyph } from './artifacts/ArtifactKindIcon.tsx';
import { ArtifactKindSketch } from './artifacts/ArtifactKindSketch.tsx';
import { ArtifactViewer } from './artifacts/ArtifactViewer.tsx';
import {
  ARTIFACT_KINDS,
  filterArtifacts,
  isArtifactChanged,
} from './artifacts/artifactModel.ts';
import './artifacts/kettu-card.css';
import './artifacts/kettu-arts.css';
import './artifacts/artifacts.css';

type KindFilter = 'all' | ArtifactKind;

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
  const clientSurface = useView((s) => s.clientSurface);
  const clientScope = useView((s) => s.clientScope);
  const remoteReadOnly = clientSurface === 'mobile-web' && clientScope === 'read-only';

  const [selectedId, setSelectedId] = useState<string | undefined>();
  const [kindFilter, setKindFilter] = useState<KindFilter>('all');
  const [projectFilter, setProjectFilter] = useState<string>('all');
  const [query, setQuery] = useState('');
  const [onlyChanged, setOnlyChanged] = useState(false);
  const [trashOpen, setTrashOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<ArtifactItem | undefined>();
  const [renameTitle, setRenameTitle] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<ArtifactItem | undefined>();
  const [eraseTarget, setEraseTarget] = useState<ArtifactItem | undefined>();
  const [emptyTrashConfirm, setEmptyTrashConfirm] = useState(false);
  const previewRequestRef = useRef(0);

  useEffect(() => {
    postToHost({ type: 'refreshArtifacts', payload: {} });
  }, []);

  const selectedArtifact = artifacts.find((artifact) => artifact.id === selectedId);

  useEffect(() => {
    if (selectedId && !selectedArtifact) setSelectedId(undefined);
  }, [selectedId, selectedArtifact]);

  const projectOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const artifact of [...artifacts, ...deletedArtifacts]) {
      if (!artifact.projectPath || map.has(artifact.projectPath)) continue;
      map.set(artifact.projectPath, artifact.projectName || artifact.projectPath);
    }
    return [...map.entries()]
      .map(([path, name]) => ({ path, name }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [artifacts, deletedArtifacts]);

  const changedCount = useMemo(() => artifacts.filter(isArtifactChanged).length, [artifacts]);

  useEffect(() => {
    if (onlyChanged && changedCount === 0) setOnlyChanged(false);
  }, [onlyChanged, changedCount]);

  const filtered = useMemo(
    () =>
      filterArtifacts(artifacts, {
        query,
        kind: kindFilter,
        projectPath: projectFilter,
        onlyChanged,
      }),
    [artifacts, query, kindFilter, projectFilter, onlyChanged],
  );

  const clearFilters = () => {
    setKindFilter('all');
    setProjectFilter('all');
    setQuery('');
    setOnlyChanged(false);
  };

  const openViewer = (artifact: ArtifactItem) => {
    setSelectedId(artifact.id);
    postToHost({ type: 'markArtifactSeen', payload: { id: artifact.id } });
    previewRequestRef.current += 1;
    postToHost({
      type: 'readArtifactPreview',
      payload: { id: artifact.id, requestId: previewRequestRef.current },
    });
  };

  const openInEditor = (artifact: ArtifactItem) => {
    postToHost({ type: 'openFile', payload: { path: artifact.path } });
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

  const confirmEmptyTrash = () => {
    postToHost({ type: 'emptyArtifactsTrash', payload: {} });
    setEmptyTrashConfirm(false);
  };

  const askKind = (kind: ArtifactKind) => {
    setActiveModule('sessions');
    requestPrefill(t(`wb.artifacts.askPrompt.${kind}` as MessageKey));
    postToHost({ type: 'newSession', payload: {} });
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

  if (selectedArtifact) {
    return (
      <>
        <div className="k-arts-shell" data-testid="artifacts-viewer-shell">
          <ArtifactViewer
            artifact={selectedArtifact}
            preview={preview}
            remoteReadOnly={remoteReadOnly}
            onBack={() => setSelectedId(undefined)}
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

  const trashSection =
    deletedArtifacts.length > 0 ? (
      <div className="k-arts__bin-box" data-open={trashOpen || undefined} data-testid="artifacts-trash">
        <div className="k-arts__bin-strip">
          <button
            type="button"
            className="k-arts__bin"
            data-testid="artifacts-trash-toggle"
            aria-expanded={trashOpen}
            onClick={() => setTrashOpen((prev) => !prev)}
          >
            <TrashIcon className="size-3.5" />
            <span className="k-arts__bin-title">{t('wb.artifacts.recentlyDeleted')}</span>
            <span className="k-arts__bin-meta k-num">{t('wb.artifacts.trashSummary', deletedArtifacts.length)}</span>
            <span className="k-arts__bin-chevron">
              <ChevronRightIcon className="size-3.5" />
            </span>
          </button>
          <div className="k-arts__bin-actions">
            {!remoteReadOnly ? (
              <button
                type="button"
                className="k-arts__bin-action k-arts__bin-action--danger"
                data-testid="artifacts-empty-trash-btn"
                onClick={() => setEmptyTrashConfirm(true)}
              >
                {t('wb.artifacts.emptyTrash')}
              </button>
            ) : null}
          </div>
        </div>
        {trashOpen ? (
          <div className="k-arts__bin-body">
            <p className="k-arts__bin-note">{t('wb.artifacts.deletedDesc')}</p>
            <div className="k-arts__grid">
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
    <div className="k-arts-shell" data-testid="artifacts-view">
      <div className="k-arts-scroll">
        <div className="k-arts">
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
                    <TabsList variant="line" className="w-fit">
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
                      className="k-arts__filter-trigger min-w-[132px]"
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
                  <div className="k-arts__search relative">
                    <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-3" />
                    <Input
                      size="sm"
                      value={query}
                      onChange={(event) => setQuery(event.target.value)}
                      placeholder={t('wb.artifacts.searchPlaceholder')}
                      aria-label={t('wb.artifacts.searchPlaceholder')}
                      data-testid="artifacts-search"
                      className="pl-8"
                    />
                  </div>
                  <ArtifactImportMenu
                    triggerTestId="artifacts-header-import-btn"
                    disabled={remoteReadOnly}
                    label={t('wb.artifacts.import')}
                  />
                </div>
              </div>

              {changedCount > 0 ? (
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
                <div
                  data-testid="artifacts-no-match"
                  className="k-arts__none"
                >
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
              ) : (
                <div className="k-arts__grid" data-testid="artifacts-grid">
                  {filtered.map((artifact, index) => (
                    <div
                      key={artifact.id}
                      className="k-arts__cell"
                      data-enter={index < 9 ? '' : undefined}
                      style={index < 9 ? ({ '--i': index } as CSSProperties) : undefined}
                    >
                      <ArtifactCard
                        artifact={artifact}
                        remoteReadOnly={remoteReadOnly}
                        onOpen={() => openViewer(artifact)}
                        onOpenEditor={() => openInEditor(artifact)}
                        onRename={() => startRename(artifact)}
                        onCopyPath={() => copyPath(artifact)}
                        onDelete={() => setDeleteTarget(artifact)}
                      />
                    </div>
                  ))}
                </div>
              )}

              {trashSection}
            </>
          )}
        </div>
      </div>
      {dialogs}
    </div>
  );
}
