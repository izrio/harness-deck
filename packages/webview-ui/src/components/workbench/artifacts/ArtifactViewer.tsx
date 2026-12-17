import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react';
import type { ArtifactItem, ArtifactPreviewData } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { useT } from '../../../i18n.ts';
import { copyTextToClipboard } from '../../../lib/clipboard.ts';
import { relativeTime } from '../../../lib/time.ts';
import { pushLocalToast } from '../../../store.ts';
import { formatFileSize } from '../files/filesHelpers.tsx';
import { CodeBlock } from '../../CodeBlock.tsx';
import { Markdown } from '../../Markdown.tsx';
import {
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowUpIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CloseIcon,
  CodeIcon,
  CopyIcon,
  ExternalLinkIcon,
  EyeIcon,
  InfoIcon,
  ListIcon,
  MinusIcon,
  MonitorIcon,
  MoreIcon,
  PencilIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
  SmartphoneIcon,
  SparklesIcon,
  SpinnerIcon,
  TabletIcon,
  TrashIcon,
} from '../../icons.tsx';
import { ArtifactKindGlyph } from './ArtifactKindIcon.tsx';
import { extractMarkdownHeadings, parseDelimitedPreview } from './artifactModel.ts';

function DelimitedPreview({ content }: { readonly content: string }) {
  const t = useT();
  const [filter, setFilter] = useState('');
  const [sortCol, setSortCol] = useState<number | null>(null);
  const [sortAsc, setSortAsc] = useState(true);

  const { rows } = useMemo(() => parseDelimitedPreview(content), [content]);
  const header = rows[0] ?? [];
  const rawBody = useMemo(() => rows.slice(1), [rows]);

  const filteredAndSorted = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const list = q
      ? rawBody.filter((row) => row.some((cell) => cell.toLowerCase().includes(q)))
      : rawBody;
    if (sortCol === null) return list;
    const col = sortCol;
    return [...list].sort((a, b) => {
      const av = (a[col] ?? '').trim();
      const bv = (b[col] ?? '').trim();
      const an = Number(av);
      const bn = Number(bv);
      if (av !== '' && bv !== '' && Number.isFinite(an) && Number.isFinite(bn)) {
        return sortAsc ? an - bn : bn - an;
      }
      return sortAsc ? av.localeCompare(bv) : bv.localeCompare(av);
    });
  }, [rawBody, filter, sortCol, sortAsc]);

  if (rows.length === 0) {
    return (
      <div className="k-viewer__empty">
        <p className="text-body-sm text-ink-3">{content.slice(0, 200)}</p>
      </div>
    );
  }

  const toggleSort = (colIndex: number) => {
    if (sortCol === colIndex) {
      if (sortAsc) setSortAsc(false);
      else setSortCol(null);
    } else {
      setSortCol(colIndex);
      setSortAsc(true);
    }
  };

  return (
    <div className="k-viewer__sheet" data-testid="artifact-preview-csv">
      <div className="k-viewer__sheet-bar">
        <span className="text-caption text-ink-3 tabular-nums">
          {t('wb.artifacts.viewer.sheetStats', rawBody.length, header.length)}
        </span>
        <div className="relative w-56 max-w-full">
          <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-3" />
          <Input
            size="xs"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder={t('wb.artifacts.viewer.sheetFilter')}
            aria-label={t('wb.artifacts.viewer.sheetFilter')}
            data-testid="artifact-sheet-filter"
            className="bg-surface pl-7"
          />
        </div>
      </div>
      <div className="k-viewer__sheet-grid">
        <Table className="min-w-max border-collapse text-body-sm">
          <TableHeader className="sticky top-0 z-10 bg-field/95 backdrop-blur-sm">
            <TableRow className="border-b border-line/70 hover:bg-transparent">
              <TableHead className="h-9 w-11 border-r border-line/50 px-2 text-center font-mono text-caption text-ink-4">
                #
              </TableHead>
              {header.map((cell, index) => {
                const active = sortCol === index;
                return (
                  <TableHead
                    key={index}
                    className="h-9 border-r border-line/50 px-3 text-body-sm font-semibold text-ink last:border-r-0"
                  >
                    <button
                      type="button"
                      onClick={() => toggleSort(index)}
                      className="inline-flex items-center gap-1 text-left transition-colors hover:text-brand"
                    >
                      <span>{cell}</span>
                      {active ? (
                        sortAsc ? (
                          <ArrowUpIcon className="size-3 text-brand" />
                        ) : (
                          <ArrowDownIcon className="size-3 text-brand" />
                        )
                      ) : null}
                    </button>
                  </TableHead>
                );
              })}
            </TableRow>
          </TableHeader>
          <TableBody>
            {filteredAndSorted.length === 0 ? (
              <TableRow>
                <TableCell colSpan={Math.max(2, header.length + 1)} className="py-12 text-center text-body-sm text-ink-3">
                  {t('wb.artifacts.viewer.sheetEmptyFilter')}
                </TableCell>
              </TableRow>
            ) : (
              filteredAndSorted.map((row, rowIndex) => (
                <TableRow key={rowIndex} className="border-b border-line/45">
                  <TableCell className="border-r border-line/45 px-2 py-2 text-center font-mono text-caption text-ink-4 tabular-nums">
                    {rowIndex + 1}
                  </TableCell>
                  {header.map((_, cellIndex) => (
                    <TableCell
                      key={cellIndex}
                      className="border-r border-line/45 px-3 py-2 text-ink-2 whitespace-pre-wrap last:border-r-0"
                    >
                      {row[cellIndex] ?? ''}
                    </TableCell>
                  ))}
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}

const MIN_ZOOM = 25;
const MAX_ZOOM = 400;
const MIN_DOC_SCALE = 85;
const MAX_DOC_SCALE = 130;

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable;
}

export function ArtifactViewer({
  artifact,
  artifacts,
  preview,
  remoteReadOnly,
  hasPrev = false,
  hasNext = false,
  onPrev,
  onNext,
  onSelectArtifact,
  onBack,
  onAskAgent,
  onCopyPath,
  onOpenEditor,
  onRename,
  onDelete,
}: {
  readonly artifact: ArtifactItem;
  readonly artifacts?: readonly ArtifactItem[];
  readonly preview: ArtifactPreviewData | undefined;
  readonly remoteReadOnly: boolean;
  readonly hasPrev?: boolean;
  readonly hasNext?: boolean;
  readonly onPrev?: () => void;
  readonly onNext?: () => void;
  readonly onSelectArtifact?: (artifact: ArtifactItem) => void;
  readonly onBack: () => void;
  readonly onAskAgent?: () => void;
  readonly onCopyPath?: () => void;
  readonly onOpenEditor: () => void;
  readonly onRename: () => void;
  readonly onDelete: () => void;
}) {
  const t = useT();
  const [viewMode, setViewMode] = useState<'preview' | 'source'>('preview');
  const [viewport, setViewport] = useState<'desktop' | 'tablet' | 'mobile'>('desktop');
  const [reloadKey, setReloadKey] = useState(0);
  const [zoom, setZoom] = useState(100);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [docScale, setDocScale] = useState(100);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [activeHeadingIdx, setActiveHeadingIdx] = useState<number | null>(null);
  const [copiedContent, setCopiedContent] = useState(false);

  const dragOriginRef = useRef<{
    pointerId: number;
    clientX: number;
    clientY: number;
    panX: number;
    panY: number;
  } | null>(null);
  const docContentRef = useRef<HTMLDivElement>(null);

  // 切换产物时重置视图态
  useEffect(() => {
    setViewMode('preview');
    setViewport('desktop');
    setReloadKey(0);
    setZoom(100);
    setPan({ x: 0, y: 0 });
    setDragging(false);
    dragOriginRef.current = null;
    setDocScale(100);
    setOutlineOpen(false);
    setActiveHeadingIdx(null);
    setCopiedContent(false);
  }, [artifact.id]);

  const matchedPreview = preview && preview.artifactId === artifact.id ? preview : undefined;
  const previewKind = matchedPreview && !matchedPreview.error ? matchedPreview.previewKind : undefined;

  const headings = useMemo(
    () =>
      previewKind === 'markdown' && matchedPreview?.content
        ? extractMarkdownHeadings(matchedPreview.content)
        : [],
    [previewKind, matchedPreview],
  );

  const resetCanvasView = useCallback(() => {
    setZoom(100);
    setPan({ x: 0, y: 0 });
  }, []);

  // 键盘快捷键（对齐 Kettu：Esc 收起大纲或返回，+/- / 0 缩放，Alt+←/→ 切换上下份）
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isEditableTarget(event.target)) return;
      if (document.querySelector('[role="dialog"], [role="menu"]')) return;

      if (event.key === 'Escape') {
        event.preventDefault();
        if (outlineOpen) setOutlineOpen(false);
        else onBack();
        return;
      }

      if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
        if (event.key === 'ArrowLeft' && hasPrev && onPrev) {
          event.preventDefault();
          onPrev();
          return;
        }
        if (event.key === 'ArrowRight' && hasNext && onNext) {
          event.preventDefault();
          onNext();
          return;
        }
      }

      if (event.ctrlKey || event.metaKey || event.altKey) return;

      if (previewKind === 'image') {
        if (event.key === '+' || event.key === '=') {
          event.preventDefault();
          setZoom((z) => Math.min(MAX_ZOOM, z + 25));
        } else if (event.key === '-') {
          event.preventDefault();
          setZoom((z) => Math.max(MIN_ZOOM, z - 25));
        } else if (event.key === '0') {
          event.preventDefault();
          resetCanvasView();
        }
      } else if (previewKind === 'markdown' && viewMode === 'preview') {
        if (event.key === '+' || event.key === '=') {
          event.preventDefault();
          setDocScale((s) => Math.min(MAX_DOC_SCALE, s + 10));
        } else if (event.key === '-') {
          event.preventDefault();
          setDocScale((s) => Math.max(MIN_DOC_SCALE, s - 10));
        } else if (event.key === '0') {
          event.preventDefault();
          setDocScale(100);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [outlineOpen, onBack, hasPrev, hasNext, onPrev, onNext, previewKind, viewMode, resetCanvasView]);

  const handleCanvasPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    dragOriginRef.current = {
      pointerId: event.pointerId,
      clientX: event.clientX,
      clientY: event.clientY,
      panX: pan.x,
      panY: pan.y,
    };
    setDragging(true);
  };

  const handleCanvasPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const origin = dragOriginRef.current;
    if (!origin || origin.pointerId !== event.pointerId) return;
    setPan({
      x: origin.panX + (event.clientX - origin.clientX),
      y: origin.panY + (event.clientY - origin.clientY),
    });
  };

  const handleCanvasPointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragOriginRef.current?.pointerId !== event.pointerId) return;
    dragOriginRef.current = null;
    setDragging(false);
  };

  const handleCanvasWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    if (event.deltaY === 0) return;
    const step = event.deltaY < 0 ? 15 : -15;
    setZoom((z) => Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, z + step)));
  };

  const handleCanvasDoubleClick = () => {
    if (zoom !== 100 || pan.x !== 0 || pan.y !== 0) {
      resetCanvasView();
    } else {
      setZoom(200);
    }
  };

  const scrollToHeading = (index: number, text: string) => {
    setActiveHeadingIdx(index);
    const container = docContentRef.current;
    if (!container) return;
    const elements = Array.from(container.querySelectorAll<HTMLElement>('h1, h2, h3'));
    const normalized = text.trim().toLowerCase();
    const target =
      elements[index] ??
      elements.find((el) => (el.textContent ?? '').trim().toLowerCase() === normalized);
    target?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  };

  const metaItems = [
    { label: t('wb.artifacts.viewer.metaFormat'), value: artifact.format.toUpperCase() },
    { label: t('wb.artifacts.metaProject'), value: artifact.projectName || t('wb.artifacts.card.noProject') },
    { label: t('wb.artifacts.metaUpdated'), value: relativeTime(artifact.updatedAt, t) },
    { label: t('wb.artifacts.metaSize'), value: formatFileSize(artifact.size) || '—' },
    { label: t('wb.artifacts.metaVersion'), value: t('wb.artifacts.card.version', artifact.version) },
    { label: t('wb.artifacts.metaPath'), value: artifact.relativePath },
    {
      label: t('wb.artifacts.metaOrigin'),
      value:
        artifact.origin === 'imported'
          ? t('wb.artifacts.originImported')
          : t('wb.artifacts.originWorkspace'),
    },
  ];

  const canToggleSource = previewKind === 'html' || previewKind === 'markdown';
  const canCopyContent =
    matchedPreview !== undefined && !matchedPreview.error && typeof matchedPreview.content === 'string';
  const canAskAgent = !remoteReadOnly && Boolean(onAskAgent);
  const canSwitchArtifacts = Boolean(artifacts && artifacts.length > 1 && onSelectArtifact);

  const handleCopyContent = () => {
    if (!matchedPreview?.content) return;
    void copyTextToClipboard(matchedPreview.content).then((ok) => {
      if (!ok) return;
      setCopiedContent(true);
      pushLocalToast('info', t('wb.artifacts.copiedContentToast'));
      setTimeout(() => setCopiedContent(false), 1_500);
    });
  };

  const canvasTransformed = zoom !== 100 || pan.x !== 0 || pan.y !== 0;

  let stage: React.ReactNode;
  if (!matchedPreview) {
    stage = (
      <div className="k-viewer__empty" data-testid="artifact-preview-loading">
        <div className="flex items-center gap-2 text-body text-ink-3">
          <SpinnerIcon className="size-4" />
          <span>{t('wb.artifacts.previewLoading')}</span>
        </div>
      </div>
    );
  } else if (matchedPreview.error) {
    stage = (
      <div className="k-viewer__empty text-body text-err" data-testid="artifact-preview-error">
        {t('wb.artifacts.previewError', matchedPreview.error)}
      </div>
    );
  } else if (matchedPreview.previewKind === 'unsupported') {
    stage = (
      <div className="k-viewer__empty" data-testid="artifact-preview-unsupported">
        <span className="inline-flex size-11 items-center justify-center rounded-2xl bg-field text-ink-3">
          <InfoIcon className="size-5" />
        </span>
        <p className="text-[14px] font-medium text-ink">{t('wb.artifacts.previewUnsupportedTitle')}</p>
        <p className="max-w-[360px] text-body-sm leading-relaxed text-ink-2">
          {t('wb.artifacts.previewUnsupportedDesc', artifact.format.toUpperCase())}
        </p>
        <Button type="button" variant="outline" size="sm" className="mt-1" onClick={onOpenEditor}>
          <ExternalLinkIcon className="size-3.5" />
          <span>{t('wb.artifacts.openInEditor')}</span>
        </Button>
      </div>
    );
  } else if (matchedPreview.previewKind === 'image') {
    stage = (
      <div
        className="k-viewer__canvas k-viewer__ground--dots"
        data-dragging={dragging || undefined}
        onPointerDown={handleCanvasPointerDown}
        onPointerMove={handleCanvasPointerMove}
        onPointerUp={handleCanvasPointerEnd}
        onPointerCancel={handleCanvasPointerEnd}
        onWheel={handleCanvasWheel}
        onDoubleClick={handleCanvasDoubleClick}
      >
        <img
          src={matchedPreview.dataUrl}
          alt={artifact.title}
          draggable={false}
          data-testid="artifact-preview-image"
          className="k-viewer__canvas-img"
          style={{
            transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom / 100})`,
            transformOrigin: 'center center',
          }}
        />
      </div>
    );
  } else if (matchedPreview.previewKind === 'markdown') {
    stage =
      viewMode === 'source' ? (
        <div className="k-viewer__code-scroll" data-testid="artifact-preview-markdown-source">
          <div className="k-viewer__code-col">
            <CodeBlock code={matchedPreview.content ?? ''} lang="markdown" />
          </div>
        </div>
      ) : (
        <div className="k-viewer__doc-room">
          {outlineOpen && headings.length >= 2 ? (
            <aside className="k-viewer__outline" aria-label={t('wb.artifacts.viewer.outline')} data-testid="artifact-viewer-outline-card">
              <div className="k-viewer__outline-head">
                <span className="k-viewer__outline-title">{t('wb.artifacts.viewer.outline')}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t('common.close')}
                  onClick={() => setOutlineOpen(false)}
                >
                  <CloseIcon className="size-3.5" />
                </Button>
              </div>
              <ul className="k-viewer__outline-list">
                {headings.map((h, index) => (
                  <li key={`${h.line}-${h.text}`}>
                    <button
                      type="button"
                      className="k-viewer__outline-item"
                      data-active={activeHeadingIdx === index || undefined}
                      style={{ paddingLeft: `${(h.level - 1) * 12 + 8}px` }}
                      title={h.text}
                      onClick={() => scrollToHeading(index, h.text)}
                    >
                      {h.text}
                    </button>
                  </li>
                ))}
              </ul>
            </aside>
          ) : null}
          <div
            className="k-viewer__doc-scroll"
            data-outline-open={(outlineOpen && headings.length >= 2) || undefined}
          >
            <div
              ref={docContentRef}
              className="k-viewer__doc-col"
              style={{ '--doc-scale': docScale / 100 } as CSSProperties}
              data-testid="artifact-preview-markdown"
            >
              <Markdown text={matchedPreview.content ?? ''} />
            </div>
          </div>
        </div>
      );
  } else if (matchedPreview.previewKind === 'csv') {
    stage = <DelimitedPreview content={matchedPreview.content ?? ''} />;
  } else if (matchedPreview.previewKind === 'html') {
    stage =
      viewMode === 'source' ? (
        <div className="k-viewer__code-scroll" data-testid="artifact-preview-html">
          <div className="k-viewer__code-col">
            <CodeBlock code={matchedPreview.content ?? ''} lang="html" />
          </div>
        </div>
      ) : (
        <div className="k-viewer__web-room k-viewer__ground--dots" data-testid="artifact-preview-html">
          <div className="k-viewer__web-sheet" data-viewport={viewport}>
            <iframe
              key={`${artifact.id}:${reloadKey}`}
              title={artifact.title}
              data-testid="artifact-preview-html-frame"
              sandbox="allow-scripts"
              srcDoc={matchedPreview.content ?? ''}
              className="block h-full w-full border-0 bg-white"
            />
          </div>
        </div>
      );
  } else {
    stage = (
      <div className="k-viewer__code-scroll" data-testid="artifact-preview-text">
        <div className="k-viewer__code-col">
          <CodeBlock code={matchedPreview.content ?? ''} variant="plain" />
        </div>
      </div>
    );
  }

  // 底部悬浮胶囊工具栏（对齐 Kettu .avs-dock）
  const dockControls: React.ReactNode[] = [];
  if (previewKind === 'image') {
    dockControls.push(
      <button
        key="zoom-out"
        type="button"
        className="k-viewer__dock-btn"
        data-testid="artifact-zoom-out"
        aria-label={t('wb.artifacts.viewer.zoomOut')}
        title={t('wb.artifacts.viewer.zoomOut')}
        disabled={zoom <= MIN_ZOOM}
        onClick={() => setZoom((z) => Math.max(MIN_ZOOM, z - 25))}
      >
        <MinusIcon className="size-3.5" />
      </button>,
      <button
        key="zoom-reset"
        type="button"
        className="k-viewer__dock-btn"
        data-text=""
        data-testid="artifact-zoom-reset"
        aria-label={t('wb.artifacts.viewer.zoomReset')}
        title={t('wb.artifacts.viewer.zoomReset')}
        onClick={resetCanvasView}
      >
        <span className="k-viewer__dock-pct">{zoom}%</span>
      </button>,
      <button
        key="zoom-in"
        type="button"
        className="k-viewer__dock-btn"
        data-testid="artifact-zoom-in"
        aria-label={t('wb.artifacts.viewer.zoomIn')}
        title={t('wb.artifacts.viewer.zoomIn')}
        disabled={zoom >= MAX_ZOOM}
        onClick={() => setZoom((z) => Math.min(MAX_ZOOM, z + 25))}
      >
        <PlusIcon className="size-3.5" />
      </button>,
    );
    if (canvasTransformed) {
      dockControls.push(
        <button
          key="fit"
          type="button"
          className="k-viewer__dock-btn"
          data-text=""
          data-testid="artifact-zoom-fit"
          onClick={resetCanvasView}
        >
          {t('wb.artifacts.viewer.fit')}
        </button>,
      );
    }
  } else if (previewKind === 'markdown' && viewMode === 'preview') {
    if (headings.length >= 2) {
      dockControls.push(
        <button
          key="outline"
          type="button"
          className="k-viewer__dock-btn"
          aria-pressed={outlineOpen}
          data-testid="artifact-viewer-outline-btn"
          aria-label={t('wb.artifacts.viewer.outline')}
          title={t('wb.artifacts.viewer.outline')}
          onClick={() => setOutlineOpen((open) => !open)}
        >
          <ListIcon className="size-3.5" />
        </button>,
        <span key="outline-rule" aria-hidden="true" className="k-viewer__dock-rule" />,
      );
    }
    dockControls.push(
      <button
        key="text-smaller"
        type="button"
        className="k-viewer__dock-btn"
        aria-label={t('wb.artifacts.viewer.textSmaller')}
        title={t('wb.artifacts.viewer.textSmaller')}
        disabled={docScale <= MIN_DOC_SCALE}
        onClick={() => setDocScale((s) => Math.max(MIN_DOC_SCALE, s - 10))}
      >
        <MinusIcon className="size-3.5" />
      </button>,
      <button
        key="text-reset"
        type="button"
        className="k-viewer__dock-btn"
        data-text=""
        aria-label={t('wb.artifacts.viewer.textReset')}
        title={t('wb.artifacts.viewer.textReset')}
        onClick={() => setDocScale(100)}
      >
        <span className="k-viewer__dock-pct">{docScale}%</span>
      </button>,
      <button
        key="text-larger"
        type="button"
        className="k-viewer__dock-btn"
        aria-label={t('wb.artifacts.viewer.textLarger')}
        title={t('wb.artifacts.viewer.textLarger')}
        disabled={docScale >= MAX_DOC_SCALE}
        onClick={() => setDocScale((s) => Math.min(MAX_DOC_SCALE, s + 10))}
      >
        <PlusIcon className="size-3.5" />
      </button>,
    );
  } else if (previewKind === 'html' && viewMode === 'preview') {
    dockControls.push(
      <button
        key="vp-desktop"
        type="button"
        className="k-viewer__dock-btn"
        aria-pressed={viewport === 'desktop'}
        data-testid="artifact-viewport-desktop"
        aria-label={t('wb.artifacts.viewer.viewportDesktop')}
        title={t('wb.artifacts.viewer.viewportDesktop')}
        onClick={() => setViewport('desktop')}
      >
        <MonitorIcon className="size-3.5" />
      </button>,
      <button
        key="vp-tablet"
        type="button"
        className="k-viewer__dock-btn"
        aria-pressed={viewport === 'tablet'}
        data-testid="artifact-viewport-tablet"
        aria-label={t('wb.artifacts.viewer.viewportTablet')}
        title={t('wb.artifacts.viewer.viewportTablet')}
        onClick={() => setViewport('tablet')}
      >
        <TabletIcon className="size-3.5" />
      </button>,
      <button
        key="vp-mobile"
        type="button"
        className="k-viewer__dock-btn"
        aria-pressed={viewport === 'mobile'}
        data-testid="artifact-viewport-mobile"
        aria-label={t('wb.artifacts.viewer.viewportMobile')}
        title={t('wb.artifacts.viewer.viewportMobile')}
        onClick={() => setViewport('mobile')}
      >
        <SmartphoneIcon className="size-3.5" />
      </button>,
      <span key="vp-rule" aria-hidden="true" className="k-viewer__dock-rule" />,
      <button
        key="web-reload"
        type="button"
        className="k-viewer__dock-btn"
        data-testid="artifact-viewer-reload"
        aria-label={t('wb.artifacts.viewer.reload')}
        title={t('wb.artifacts.viewer.reload')}
        onClick={() => setReloadKey((k) => k + 1)}
      >
        <RefreshIcon className="size-3.5" />
      </button>,
    );
  }

  if (canAskAgent) {
    if (dockControls.length > 0) {
      dockControls.push(<span key="ask-rule" aria-hidden="true" className="k-viewer__dock-rule" />);
    }
    dockControls.push(
      <button
        key="ask-agent"
        type="button"
        className="k-viewer__dock-btn"
        data-text=""
        data-testid="artifact-viewer-ask-agent"
        onClick={onAskAgent}
      >
        <SparklesIcon className="size-3.5 text-brand" />
        <span>{t('wb.artifacts.card.askAgent')}</span>
      </button>,
    );
  }

  return (
    <div className="k-viewer" data-testid="artifacts-viewer">
      <header className="k-viewer__bar">
        <div className="k-viewer__lead">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid="artifact-viewer-back"
            aria-label={t('wb.artifacts.backToList')}
            title={t('wb.artifacts.backToList')}
            onClick={onBack}
          >
            <ArrowLeftIcon className="size-4" />
          </Button>

          {canSwitchArtifacts ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className="k-viewer__switcher"
                  data-testid="artifact-viewer-switcher"
                  aria-label={t('wb.artifacts.viewer.switchArtifact')}
                >
                  <span className="k-viewer__mark" data-kind={artifact.kind}>
                    <ArtifactKindGlyph kind={artifact.kind} className="size-[13px]" />
                  </span>
                  <span className="k-viewer__title">{artifact.title}</span>
                  <ChevronDownIcon className="size-3.5 shrink-0 text-ink-3" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="max-h-80 w-72 overflow-y-auto">
                {artifacts!.map((item) => {
                  const active = item.id === artifact.id;
                  return (
                    <DropdownMenuItem
                      key={item.id}
                      data-testid={`artifact-switcher-item-${item.id}`}
                      className="gap-2 text-body-sm"
                      onSelect={() => {
                        if (!active) onSelectArtifact!(item);
                      }}
                    >
                      <span className="k-viewer__mark" data-kind={item.kind}>
                        <ArtifactKindGlyph kind={item.kind} className="size-[12px]" />
                      </span>
                      <span className="min-w-0 flex-1 truncate">{item.title}</span>
                      {active ? <CheckIcon className="size-3.5 shrink-0 text-brand" /> : null}
                    </DropdownMenuItem>
                  );
                })}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <div className="k-viewer__switcher">
              <span className="k-viewer__mark" data-kind={artifact.kind}>
                <ArtifactKindGlyph kind={artifact.kind} className="size-[13px]" />
              </span>
              <span className="k-viewer__title">{artifact.title}</span>
            </div>
          )}

          <Popover>
            <PopoverTrigger asChild>
              <button
                type="button"
                className="k-viewer__ver"
                data-testid="artifact-viewer-info-btn"
                aria-label={t('wb.artifacts.viewer.info')}
                title={t('wb.artifacts.viewer.info')}
              >
                <span>{t('wb.artifacts.card.version', artifact.version)}</span>
                <span className="hidden sm:inline">· {relativeTime(artifact.updatedAt, t)}</span>
              </button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-80 p-3.5">
              <dl className="flex flex-col gap-2 text-body-sm" data-testid="artifact-viewer-meta">
                {metaItems.map((item) => (
                  <div key={item.label} className="flex min-w-0 items-center gap-2">
                    <dt className="w-14 shrink-0 text-caption text-ink-3">{item.label}</dt>
                    <dd className="min-w-0 flex-1 truncate font-mono text-caption text-ink-2" title={item.value}>
                      {item.value}
                    </dd>
                  </div>
                ))}
              </dl>
            </PopoverContent>
          </Popover>
        </div>

        <div className="k-viewer__tools">
          {canToggleSource ? (
            <div className="k-viewer__mode" data-testid="artifact-viewer-mode-toggle">
              <button
                type="button"
                className="k-viewer__mode-btn"
                data-active={viewMode === 'preview' || undefined}
                data-testid="artifact-viewer-mode-preview"
                onClick={() => setViewMode('preview')}
              >
                <EyeIcon className="size-3" />
                <span>
                  {previewKind === 'markdown'
                    ? t('wb.artifacts.viewer.read')
                    : t('wb.artifacts.viewer.preview')}
                </span>
              </button>
              <button
                type="button"
                className="k-viewer__mode-btn"
                data-active={viewMode === 'source' || undefined}
                data-testid="artifact-viewer-mode-source"
                onClick={() => setViewMode('source')}
              >
                <CodeIcon className="size-3" />
                <span>{t('wb.artifacts.viewer.source')}</span>
              </button>
            </div>
          ) : null}

          {canCopyContent ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              data-testid="artifact-viewer-copy-content"
              aria-label={t('wb.artifacts.viewer.copyContent')}
              title={t('wb.artifacts.viewer.copyContent')}
              onClick={handleCopyContent}
            >
              {copiedContent ? <CheckIcon className="size-3.5 text-green" /> : <CopyIcon className="size-3.5" />}
            </Button>
          ) : null}

          {(hasPrev || hasNext) && (onPrev || onNext) ? (
            <div className="flex shrink-0 items-center">
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                disabled={!hasPrev}
                data-testid="artifact-viewer-prev"
                aria-label={t('wb.artifacts.viewer.prev')}
                title={t('wb.artifacts.viewer.prev')}
                onClick={onPrev}
              >
                <ChevronLeftIcon className="size-4" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                disabled={!hasNext}
                data-testid="artifact-viewer-next"
                aria-label={t('wb.artifacts.viewer.next')}
                title={t('wb.artifacts.viewer.next')}
                onClick={onNext}
              >
                <ChevronRightIcon className="size-4" />
              </Button>
            </div>
          ) : null}

          <span aria-hidden="true" className="k-viewer__bar-rule" />

          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="artifact-viewer-open-editor"
            onClick={onOpenEditor}
          >
            <ExternalLinkIcon className="size-3.5" />
            <span className="hidden sm:inline">{t('wb.artifacts.openInEditor')}</span>
          </Button>

          {!remoteReadOnly ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  data-testid="artifact-viewer-menu"
                  aria-label={t('wb.artifacts.renameTitle')}
                  title={t('wb.artifacts.renameTitle')}
                >
                  <MoreIcon className="size-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-44">
                {onCopyPath ? (
                  <DropdownMenuItem className="gap-2 text-body-sm" onSelect={onCopyPath}>
                    <CopyIcon className="size-3.5 text-ink-2" />
                    <span>{t('wb.artifacts.card.copyPath')}</span>
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuItem className="gap-2 text-body-sm" onSelect={onRename}>
                  <PencilIcon className="size-3.5 text-ink-2" />
                  <span>{t('wb.artifacts.card.rename')}</span>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" className="gap-2 text-body-sm" onSelect={onDelete}>
                  <TrashIcon className="size-3.5" />
                  <span>{t('wb.artifacts.card.delete')}</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </div>
      </header>

      <div className="k-viewer__body" data-testid="artifact-viewer-preview">
        {matchedPreview?.truncated ? (
          <div className="k-viewer__pill" role="status">
            <span className="k-viewer__pill-dot" aria-hidden="true" />
            <span>{t('wb.artifacts.previewTruncated')}</span>
          </div>
        ) : null}

        {stage}

        {dockControls.length > 0 ? (
          <div className="k-viewer__dock" role="toolbar" data-testid="artifact-viewer-dock">
            {dockControls}
          </div>
        ) : null}
      </div>
    </div>
  );
}
