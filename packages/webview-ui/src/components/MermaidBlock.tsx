import { memo, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { copyTextToClipboard } from '../lib/clipboard.ts';
import { clampScale, touchDistance, wheelScaleFactor } from '../lib/imageZoom.ts';
import { cn } from '../lib/utils.ts';
import { useT } from '../i18n.ts';
import { CodeBlock } from './CodeBlock.tsx';
import { useMarkdownStreaming } from './markdownContext.ts';
import {
  CheckIcon,
  CodeIcon,
  CopyIcon,
  ErrorIcon,
  ExpandPanelIcon,
  EyeIcon,
  MinusIcon,
  NetworkIcon,
  PlusIcon,
  RotateCcwIcon,
  SpinnerIcon,
} from './icons.tsx';
import {
  cachedMermaid,
  renderMermaid,
  type MermaidTheme,
  type RenderedMermaid,
} from './mermaidRenderer.ts';

const RENDER_DEBOUNCE_MS = 220;
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 4;
const ZOOM_STEP = 0.25;
/** 超宽图（如三区横向 flowchart LR）在窄面板里不压扁到看不清字：保底最小显示高度并允许横向滚动。 */
const WIDE_DIAGRAM_ASPECT = 2.4;
const WIDE_DIAGRAM_MIN_HEIGHT = 176;

function computeStageMinWidth(rendered: RenderedMermaid): number | undefined {
  if (!rendered.width || !rendered.height) return undefined;
  if (rendered.width <= 720 || rendered.width / rendered.height <= WIDE_DIAGRAM_ASPECT) return undefined;
  const targetHeight = Math.min(rendered.height, WIDE_DIAGRAM_MIN_HEIGHT);
  const scaledWidth = Math.round((rendered.width * targetHeight) / rendered.height);
  return Math.min(rendered.width, Math.max(640, scaledWidth));
}

const mermaidThemeListeners = new Set<(theme: MermaidTheme) => void>();
let mermaidThemeObserver: MutationObserver | undefined;
let currentMermaidTheme: MermaidTheme | undefined;

function readDocumentTheme(): MermaidTheme {
  if (typeof document === 'undefined') return 'dark';
  return document.documentElement.classList.contains('dark') ? 'dark' : 'light';
}

function subscribeMermaidTheme(listener: (theme: MermaidTheme) => void): () => void {
  if (typeof document === 'undefined') return () => undefined;
  mermaidThemeListeners.add(listener);
  if (!mermaidThemeObserver) {
    currentMermaidTheme = readDocumentTheme();
    const observer = new MutationObserver(() => {
      const next = readDocumentTheme();
      if (next === currentMermaidTheme) return;
      currentMermaidTheme = next;
      for (const fn of mermaidThemeListeners) fn(next);
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    mermaidThemeObserver = observer;
  }
  return () => {
    mermaidThemeListeners.delete(listener);
    if (mermaidThemeListeners.size === 0 && mermaidThemeObserver) {
      mermaidThemeObserver.disconnect();
      mermaidThemeObserver = undefined;
      currentMermaidTheme = undefined;
    }
  };
}

/** 响应 `html.dark` 主题变化（模块级共享单个 MutationObserver），让 Mermaid 图表与当前浅/深色主题保持一致。 */
function useMermaidTheme(): MermaidTheme {
  const [theme, setTheme] = useState<MermaidTheme>(readDocumentTheme);

  useEffect(() => {
    setTheme(readDocumentTheme());
    return subscribeMermaidTheme(setTheme);
  }, []);

  return theme;
}

function summarizeMermaidError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  const firstLine = raw
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return '';
  return firstLine.length > 160 ? `${firstLine.slice(0, 157)}…` : firstLine;
}

/** Beautiful UI MermaidBlock：将 ```mermaid 代码块渲染为离线 SVG 图表，支持源码切换、复制与缩放预览。 */
export const MermaidBlock = memo(function MermaidBlock({
  code,
  streaming: streamingProp,
}: {
  code: string;
  streaming?: boolean;
}) {
  const t = useT();
  const contextStreaming = useMarkdownStreaming();
  const isStreaming = streamingProp ?? contextStreaming;
  const theme = useMermaidTheme();
  const trimmed = code.trim();

  const [mode, setMode] = useState<'diagram' | 'source'>('diagram');
  const [rendered, setRendered] = useState<RenderedMermaid | undefined>(() =>
    trimmed && !isStreaming ? cachedMermaid(trimmed, theme) : undefined,
  );
  const [loading, setLoading] = useState<boolean>(() =>
    Boolean(trimmed && (isStreaming || !cachedMermaid(trimmed, theme))),
  );
  /** `undefined` 表示无错；字符串表示本次渲染失败的简短错误原因（空串表示仅展示默认文案）。 */
  const [errorDetail, setErrorDetail] = useState<string | undefined>(undefined);
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [viewportEl, setViewportEl] = useState<HTMLDivElement | null>(null);
  const zoomRef = useRef(1);
  zoomRef.current = zoom;

  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(copyTimerRef.current), []);

  // Mermaid 放大弹窗：支持桌面端滚轮缩放与移动端双指捏合缩放
  useEffect(() => {
    if (!expanded || !viewportEl) return;

    let pinchStartDist = 0;
    let pinchStartZoom = 1;

    const handleWheel = (event: WheelEvent) => {
      if (event.deltaY === 0) return;
      event.preventDefault();
      event.stopPropagation();
      const factor = wheelScaleFactor(event.deltaY, event.deltaMode, event.ctrlKey);
      const next = clampScale(zoomRef.current * factor, MIN_ZOOM, MAX_ZOOM);
      zoomRef.current = next;
      setZoom(next);
    };

    const handleTouchStart = (event: TouchEvent) => {
      if (event.touches.length < 2) return;
      event.preventDefault();
      pinchStartDist = Math.max(
        touchDistance(
          { x: event.touches[0]!.clientX, y: event.touches[0]!.clientY },
          { x: event.touches[1]!.clientX, y: event.touches[1]!.clientY },
        ),
        1,
      );
      pinchStartZoom = zoomRef.current;
    };

    const handleTouchMove = (event: TouchEvent) => {
      if (event.touches.length < 2) return;
      event.preventDefault();
      const dist = touchDistance(
        { x: event.touches[0]!.clientX, y: event.touches[0]!.clientY },
        { x: event.touches[1]!.clientX, y: event.touches[1]!.clientY },
      );
      if (pinchStartDist <= 0) {
        pinchStartDist = Math.max(dist, 1);
        pinchStartZoom = zoomRef.current;
        return;
      }
      const next = clampScale(pinchStartZoom * (dist / pinchStartDist), MIN_ZOOM, MAX_ZOOM);
      zoomRef.current = next;
      setZoom(next);
    };

    const handleTouchEnd = (event: TouchEvent) => {
      if (event.touches.length < 2) {
        pinchStartDist = 0;
      }
    };

    const preventGesture = (event: Event) => event.preventDefault();

    viewportEl.addEventListener('wheel', handleWheel, { passive: false });
    viewportEl.addEventListener('touchstart', handleTouchStart, { passive: false });
    viewportEl.addEventListener('touchmove', handleTouchMove, { passive: false });
    viewportEl.addEventListener('touchend', handleTouchEnd, { passive: false });
    viewportEl.addEventListener('touchcancel', handleTouchEnd, { passive: false });
    viewportEl.addEventListener('gesturestart', preventGesture, { passive: false });
    viewportEl.addEventListener('gesturechange', preventGesture, { passive: false });

    return () => {
      viewportEl.removeEventListener('wheel', handleWheel);
      viewportEl.removeEventListener('touchstart', handleTouchStart);
      viewportEl.removeEventListener('touchmove', handleTouchMove);
      viewportEl.removeEventListener('touchend', handleTouchEnd);
      viewportEl.removeEventListener('touchcancel', handleTouchEnd);
      viewportEl.removeEventListener('gesturestart', preventGesture);
      viewportEl.removeEventListener('gesturechange', preventGesture);
    };
  }, [expanded, viewportEl]);

  useEffect(() => {
    if (!trimmed) {
      setRendered(undefined);
      setErrorDetail(undefined);
      setLoading(false);
      return;
    }

    if (isStreaming) {
      setLoading(true);
      setErrorDetail(undefined);
      return;
    }

    const hit = cachedMermaid(trimmed, theme);
    if (hit) {
      setRendered(hit);
      setErrorDetail(undefined);
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);

    const timer = setTimeout(() => {
      renderMermaid(trimmed, theme).then(
        (result) => {
          if (cancelled) return;
          setRendered(result);
          setErrorDetail(undefined);
          setLoading(false);
        },
        (err: unknown) => {
          if (cancelled) return;
          setErrorDetail(summarizeMermaidError(err));
          setLoading(false);
        },
      );
    }, RENDER_DEBOUNCE_MS);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [trimmed, theme, isStreaming]);

  const copySource = () => {
    void copyTextToClipboard(code).then((ok) => {
      if (!ok) return;
      setCopied(true);
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1_200);
    });
  };

  const openExpanded = () => {
    setZoom(1);
    setExpanded(true);
  };

  const zoomOut = () => setZoom((z) => Math.max(MIN_ZOOM, Math.round((z - ZOOM_STEP) * 100) / 100));
  const zoomIn = () => setZoom((z) => Math.min(MAX_ZOOM, Math.round((z + ZOOM_STEP) * 100) / 100));
  const resetZoom = () => setZoom(1);

  const hasError = errorDetail !== undefined;
  const showFallbackSource = mode === 'source' || (hasError && !rendered);
  const stageMinWidth = rendered ? computeStageMinWidth(rendered) : undefined;

  return (
    <div
      className="mermaid-block code-block my-2.5 w-full overflow-hidden rounded-xl border border-line bg-inset/70 dark:bg-surface"
      data-testid="mermaid-block"
    >
      <div className="flex h-ctl-sm items-center gap-1.5 border-b border-line/70 px-3 text-body-sm">
        <span className="inline-flex min-w-0 items-center gap-2 text-ink">
          <NetworkIcon className="size-3.5 shrink-0 text-ink-3" strokeWidth={1.8} />
          <span className="truncate font-mono leading-none text-ink-2">mermaid</span>
        </span>

        <div className="-mr-1 ml-auto flex items-center gap-1">
          <div
            className="inline-flex items-center gap-0.5 rounded-chip bg-field/80 p-0.5 dark:bg-page/55"
            role="group"
            aria-label={t('mermaid.viewMode')}
          >
            <Button
              type="button"
              size="xs"
              variant={mode === 'diagram' ? 'secondary' : 'ghost'}
              className={cn(
                'px-2 font-medium',
                mode === 'diagram' ? 'bg-surface text-ink shadow-xs' : 'text-ink-3 hover:text-ink',
              )}
              aria-pressed={mode === 'diagram'}
              data-testid="mermaid-tab-diagram"
              onClick={() => setMode('diagram')}
            >
              <EyeIcon className="size-3" />
              <span>{t('mermaid.diagram')}</span>
            </Button>
            <Button
              type="button"
              size="xs"
              variant={mode === 'source' ? 'secondary' : 'ghost'}
              className={cn(
                'px-2 font-medium',
                mode === 'source' ? 'bg-surface text-ink shadow-xs' : 'text-ink-3 hover:text-ink',
              )}
              aria-pressed={mode === 'source'}
              data-testid="mermaid-tab-source"
              onClick={() => setMode('source')}
            >
              <CodeIcon className="size-3" />
              <span>{t('mermaid.source')}</span>
            </Button>
          </div>

          {rendered && mode === 'diagram' ? (
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label={t('mermaid.expand')}
              title={t('mermaid.expand')}
              data-testid="mermaid-expand"
              className="text-ink-3 hover:text-ink"
              onClick={openExpanded}
            >
              <ExpandPanelIcon className="size-3" />
            </Button>
          ) : null}

          <Button
            type="button"
            size="xs"
            variant="ghost"
            aria-label={t('code.copy')}
            title={copied ? t('code.copied') : t('code.copyShort')}
            data-testid="mermaid-copy"
            className={cn('px-1.5 font-medium', copied ? 'text-green' : 'text-ink-3 hover:text-ink')}
            onClick={copySource}
          >
            {copied ? <CheckIcon className="size-3" strokeWidth={2.5} /> : <CopyIcon className="size-3" />}
            <span>{copied ? t('code.copied') : t('code.copyShort')}</span>
          </Button>
        </div>
      </div>

      {hasError && mode === 'diagram' ? (
        <div
          className="flex items-center gap-2 border-b border-line/70 bg-red-tint/70 px-3 py-1.5 text-body-sm text-red"
          role="status"
          data-testid="mermaid-error"
        >
          <ErrorIcon className="size-3.5 shrink-0" />
          <span className="min-w-0 truncate">
            {t('mermaid.renderFailed')}
            {errorDetail ? `：${errorDetail}` : ''}
          </span>
        </div>
      ) : null}

      {showFallbackSource ? (
        <CodeBlock code={code} lang="mermaid" variant="plain" />
      ) : rendered ? (
        <div className="mermaid-stage overflow-x-auto bg-canvas/80 px-4 py-4 dark:bg-canvas/60">
          <button
            type="button"
            onClick={openExpanded}
            aria-label={t('mermaid.expand')}
            title={t('mermaid.expandHint')}
            data-testid="mermaid-diagram-trigger"
            className={cn(
              'mx-auto block cursor-zoom-in rounded-lg focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
              !stageMinWidth && 'max-w-full',
            )}
            style={stageMinWidth ? { minWidth: `${stageMinWidth}px` } : undefined}
          >
            <img
              src={rendered.dataUrl}
              alt={t('mermaid.diagramAlt')}
              width={rendered.width}
              height={rendered.height}
              draggable={false}
              data-testid="mermaid-diagram-img"
              className={cn('mx-auto block h-auto select-none', !stageMinWidth && 'max-w-full')}
              style={stageMinWidth ? { width: `${stageMinWidth}px` } : undefined}
            />
          </button>
        </div>
      ) : (
        <div
          className="flex items-center gap-2 bg-canvas/70 px-4 py-5 text-body-sm text-ink-3"
          data-testid="mermaid-loading"
        >
          {loading ? <SpinnerIcon className="size-3.5 shrink-0" /> : null}
          <span>{t('mermaid.rendering')}</span>
        </div>
      )}

      {rendered ? (
        <Dialog open={expanded} onOpenChange={setExpanded}>
          <DialogContent
            className="flex max-h-[90vh] w-[min(94vw,1120px)] flex-col gap-3 overflow-hidden p-4 sm:max-w-none"
            data-testid="mermaid-preview-dialog"
          >
            <DialogHeader className="flex-row items-center justify-between gap-3 space-y-0 pr-8">
              <div className="flex min-w-0 items-center gap-2">
                <NetworkIcon className="size-4 shrink-0 text-ink-3" />
                <DialogTitle className="truncate">{t('mermaid.previewTitle')}</DialogTitle>
              </div>
              <DialogDescription className="sr-only">{t('mermaid.previewDesc')}</DialogDescription>

              <div className="flex shrink-0 items-center gap-1">
                <Button
                  type="button"
                  size="icon-xs"
                  variant="outline"
                  aria-label={t('mermaid.zoomOut')}
                  title={t('mermaid.zoomOut')}
                  disabled={zoom <= MIN_ZOOM}
                  data-testid="mermaid-zoom-out"
                  onClick={zoomOut}
                >
                  <MinusIcon className="size-3" />
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  aria-label={t('mermaid.zoomReset')}
                  title={t('mermaid.zoomReset')}
                  data-testid="mermaid-zoom-reset"
                  className="min-w-[52px] tabular-nums"
                  onClick={resetZoom}
                >
                  {Math.round(zoom * 100)}%
                </Button>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="outline"
                  aria-label={t('mermaid.zoomIn')}
                  title={t('mermaid.zoomIn')}
                  disabled={zoom >= MAX_ZOOM}
                  data-testid="mermaid-zoom-in"
                  onClick={zoomIn}
                >
                  <PlusIcon className="size-3" />
                </Button>
                {zoom !== 1 ? (
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label={t('mermaid.zoomReset')}
                    title={t('mermaid.zoomReset')}
                    onClick={resetZoom}
                  >
                    <RotateCcwIcon className="size-3" />
                  </Button>
                ) : null}
              </div>
            </DialogHeader>

            <div
              ref={setViewportEl}
              data-testid="mermaid-preview-viewport"
              className="min-h-0 flex-1 overflow-auto rounded-xl border border-line bg-canvas p-5 touch-pan-x touch-pan-y"
              onDoubleClick={() => setZoom((z) => (Math.abs(z - 1) > 0.05 ? 1 : 2))}
            >
              <div className="flex min-h-full w-max min-w-full items-center">
                <img
                  src={rendered.dataUrl}
                  alt={t('mermaid.diagramAlt')}
                  width={rendered.width}
                  height={rendered.height}
                  draggable={false}
                  data-testid="mermaid-dialog-img"
                  className="mx-auto block max-w-none select-none"
                  style={
                    rendered.width
                      ? { width: `${Math.round(rendered.width * zoom)}px`, height: 'auto' }
                      : { transform: `scale(${zoom})`, transformOrigin: 'center center' }
                  }
                />
              </div>
            </div>
          </DialogContent>
        </Dialog>
      ) : null}
    </div>
  );
});
