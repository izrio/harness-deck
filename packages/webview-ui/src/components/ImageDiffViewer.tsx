/**
 * 图片 Diff 对比查看器（F5）：
 * - 同时存在变更前与变更后图片时，提供 shadcn Tabs 切换三种模式：
 *   1. Side-by-Side（并排对比）
 *   2. Swipe（拖拽滑块分割对比，支持指针拖拽与键盘方向键无障碍调节）
 *   3. Onion-Skin（叠层透明对比，使用官方 shadcn Slider 与 0%/50%/100% 快捷预设）
 * - 仅存在新增（after）或删除（before）图片时，渲染单张语义标签卡片并支持缩放。
 */
import { useCallback, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Slider } from '@/components/ui/slider';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useT } from '../i18n.ts';
import { cn } from '../lib/utils.ts';
import { ValuePill } from './beautifului/index.ts';

export type ImageCompareMode = 'side-by-side' | 'swipe' | 'onion-skin';

export interface ImageDiffViewerProps {
  readonly title: string;
  readonly beforeDataUrl?: string;
  readonly afterDataUrl?: string;
  readonly baseLabel?: string;
  readonly afterLabel?: string;
  readonly zoom: number;
  readonly mimeType?: string;
  readonly fileSize?: number;
}

const ONION_PRESETS = [0, 50, 100] as const;

function formatByteSize(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

export function ImageDiffViewer({
  title,
  beforeDataUrl,
  afterDataUrl,
  baseLabel,
  afterLabel,
  zoom,
  mimeType,
  fileSize,
}: ImageDiffViewerProps) {
  const t = useT();
  const [mode, setMode] = useState<ImageCompareMode>('side-by-side');
  const [swipePos, setSwipePos] = useState(50);
  const [onionOpacity, setOnionOpacity] = useState(50);
  const draggingRef = useRef(false);
  const swipeStageRef = useRef<HTMLDivElement | null>(null);

  const resolvedBeforeLabel = baseLabel || t('diff.image.before');
  const resolvedAfterLabel = afterLabel || t('diff.image.after');
  const hasBefore = Boolean(beforeDataUrl);
  const hasAfter = Boolean(afterDataUrl);
  const hasBoth = hasBefore && hasAfter;

  const updateSwipeFromClientX = useCallback((clientX: number) => {
    const el = swipeStageRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    const pct = ((clientX - rect.left) / rect.width) * 100;
    setSwipePos(clampPercent(pct));
  }, []);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    draggingRef.current = true;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    updateSwipeFromClientX(e.clientX);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    updateSwipeFromClientX(e.clientX);
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
  };

  const handleSliderKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 15 : 5;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
      e.preventDefault();
      setSwipePos((p) => clampPercent(p - step));
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
      e.preventDefault();
      setSwipePos((p) => clampPercent(p + step));
    } else if (e.key === 'Home') {
      e.preventDefault();
      setSwipePos(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      setSwipePos(100);
    }
  };

  const metaFooter =
    mimeType || fileSize !== undefined ? (
      <div className="flex items-center justify-center gap-2 font-mono text-caption text-ink-3 tabular-nums">
        {mimeType ? <span>{mimeType}</span> : null}
        {fileSize !== undefined ? <span>{mimeType ? `· ${formatByteSize(fileSize)}` : formatByteSize(fileSize)}</span> : null}
      </div>
    ) : null;

  if (!hasBefore && !hasAfter) {
    return (
      <div
        className="flex flex-col items-center justify-center gap-2 p-6 text-body-sm text-ink-3"
        data-testid="image-diff-empty"
      >
        {t('diff.image.empty')}
      </div>
    );
  }

  // 单图场景：新增图片 / 已删除图片
  if (!hasBoth) {
    const isAdded = hasAfter;
    const src = isAdded ? afterDataUrl : beforeDataUrl;
    return (
      <div className="flex w-full flex-col items-center gap-3" data-testid="image-diff-viewer">
        <div className="flex flex-col items-center gap-2">
          <ValuePill tone={isAdded ? 'green' : 'red'} data-testid={isAdded ? 'image-diff-badge-added' : 'image-diff-badge-deleted'}>
            {isAdded ? t('diff.image.added') : t('diff.image.deleted')}
          </ValuePill>
          <div className="overflow-auto rounded-xl border border-line/70 bg-field/40 p-4 shadow-hairline">
            <img
              src={src}
              alt={title}
              style={{ width: `${zoom}%`, maxWidth: 'none' }}
              className="mx-auto block max-h-[68vh] object-contain"
            />
          </div>
        </div>
        {metaFooter}
      </div>
    );
  }

  return (
    <div className="flex w-full flex-col items-center gap-4" data-testid="image-diff-viewer">
      <div className="flex flex-wrap items-center justify-center gap-2">
        <Tabs value={mode} onValueChange={(v) => setMode(v as ImageCompareMode)}>
          <TabsList className="h-6 p-0.5" data-testid="image-diff-mode-tabs">
            <TabsTrigger
              value="side-by-side"
              className="px-2 py-0 text-xs"
              data-testid="image-diff-tab-side-by-side"
            >
              {t('diff.image.modeSideBySide')}
            </TabsTrigger>
            <TabsTrigger
              value="swipe"
              className="px-2 py-0 text-xs"
              data-testid="image-diff-tab-swipe"
            >
              {t('diff.image.modeSwipe')}
            </TabsTrigger>
            <TabsTrigger
              value="onion-skin"
              className="px-2 py-0 text-xs"
              data-testid="image-diff-tab-onion-skin"
            >
              {t('diff.image.modeOnionSkin')}
            </TabsTrigger>
          </TabsList>
        </Tabs>
      </div>

      {mode === 'side-by-side' ? (
        <div
          className="grid w-full max-w-6xl grid-cols-1 gap-4 md:grid-cols-2"
          data-testid="image-diff-side-by-side"
        >
          <div className="flex min-w-0 flex-col gap-2 rounded-xl border border-line/70 bg-field/40 p-3 shadow-hairline">
            <div className="flex items-center justify-between gap-2">
              <ValuePill tone="red">{resolvedBeforeLabel}</ValuePill>
            </div>
            <div className="flex flex-1 items-center justify-center overflow-auto rounded-lg bg-canvas/70 p-2">
              <img
                src={beforeDataUrl}
                alt={`${title} (${resolvedBeforeLabel})`}
                style={{ width: `${zoom}%`, maxWidth: 'none' }}
                className="mx-auto block max-h-[60vh] object-contain"
              />
            </div>
          </div>

          <div className="flex min-w-0 flex-col gap-2 rounded-xl border border-line/70 bg-field/40 p-3 shadow-hairline">
            <div className="flex items-center justify-between gap-2">
              <ValuePill tone="green">{resolvedAfterLabel}</ValuePill>
            </div>
            <div className="flex flex-1 items-center justify-center overflow-auto rounded-lg bg-canvas/70 p-2">
              <img
                src={afterDataUrl}
                alt={`${title} (${resolvedAfterLabel})`}
                style={{ width: `${zoom}%`, maxWidth: 'none' }}
                className="mx-auto block max-h-[60vh] object-contain"
              />
            </div>
          </div>
        </div>
      ) : null}

      {mode === 'swipe' ? (
        <div className="flex w-full flex-col items-center gap-2" data-testid="image-diff-swipe">
          <div className="flex items-center gap-2 text-caption text-ink-3">
            <ValuePill tone="red">{resolvedBeforeLabel}</ValuePill>
            <span className="font-mono text-micro tabular-nums">{swipePos}%</span>
            <ValuePill tone="green">{resolvedAfterLabel}</ValuePill>
          </div>
          <div className="max-w-full overflow-auto rounded-xl border border-line/70 bg-field/40 p-4 shadow-hairline">
            <div
              ref={swipeStageRef}
              className="relative mx-auto inline-block touch-none select-none overflow-hidden rounded-lg bg-canvas/70"
              style={{ width: `${zoom}%`, minWidth: '160px', maxWidth: 'none' }}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
              data-testid="image-diff-swipe-stage"
            >
              {/* 底层：变更后 */}
              <img
                src={afterDataUrl}
                alt={`${title} (${resolvedAfterLabel})`}
                draggable={false}
                className="block max-h-[65vh] w-full object-contain"
              />
              {/* 顶层：变更前（按 clipPath 从右侧裁剪） */}
              <div
                className="pointer-events-none absolute inset-0"
                style={{ clipPath: `inset(0 ${100 - swipePos}% 0 0)` }}
                data-testid="image-diff-swipe-overlay"
              >
                <img
                  src={beforeDataUrl}
                  alt={`${title} (${resolvedBeforeLabel})`}
                  draggable={false}
                  className="block max-h-[65vh] w-full object-contain"
                />
              </div>
              {/* 可拖拽垂直分割线与无障碍滑块手柄 */}
              <div
                role="slider"
                tabIndex={0}
                aria-label={t('diff.image.swipeLabel')}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={swipePos}
                onKeyDown={handleSliderKeyDown}
                data-testid="image-diff-swipe-handle"
                style={{ left: `${swipePos}%` }}
                className="absolute inset-y-0 z-10 w-0.5 -translate-x-1/2 cursor-ew-resize bg-primary shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="absolute top-1/2 left-1/2 flex size-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border border-primary bg-surface text-micro font-semibold text-ink shadow-hairline">
                  ⇄
                </span>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {mode === 'onion-skin' ? (
        <div className="flex w-full max-w-4xl flex-col items-center gap-3" data-testid="image-diff-onion-skin">
          <div className="flex w-full max-w-md flex-wrap items-center gap-3 rounded-xl border border-line/70 bg-surface px-3 py-2 shadow-hairline">
            <span className="shrink-0 font-mono text-caption text-ink-2 tabular-nums" data-testid="image-diff-onion-value">
              {t('diff.image.opacity', onionOpacity)}
            </span>
            <Slider
              value={[onionOpacity]}
              min={0}
              max={100}
              step={1}
              onValueChange={(vals) => setOnionOpacity(clampPercent(vals[0] ?? 50))}
              aria-label={t('diff.image.modeOnionSkin')}
              className="min-w-28 flex-1"
              data-testid="image-diff-onion-slider"
            />
            <div className="flex shrink-0 items-center gap-1">
              {ONION_PRESETS.map((preset) => (
                <Button
                  key={preset}
                  type="button"
                  size="xs"
                  variant={onionOpacity === preset ? 'secondary' : 'ghost'}
                  onClick={() => setOnionOpacity(preset)}
                  data-testid={`image-diff-onion-preset-${preset}`}
                  className={cn('font-mono tabular-nums')}
                >
                  {preset}%
                </Button>
              ))}
            </div>
          </div>

          <div className="max-w-full overflow-auto rounded-xl border border-line/70 bg-field/40 p-4 shadow-hairline">
            <div
              className="relative mx-auto inline-block overflow-hidden rounded-lg bg-canvas/70"
              style={{ width: `${zoom}%`, minWidth: '160px', maxWidth: 'none' }}
            >
              <img
                src={beforeDataUrl}
                alt={`${title} (${resolvedBeforeLabel})`}
                className="block max-h-[65vh] w-full object-contain"
              />
              <img
                src={afterDataUrl}
                alt={`${title} (${resolvedAfterLabel})`}
                style={{ opacity: onionOpacity / 100 }}
                data-testid="image-diff-onion-after-img"
                className="pointer-events-none absolute inset-0 block max-h-[65vh] w-full object-contain"
              />
            </div>
          </div>
        </div>
      ) : null}

      {metaFooter}
    </div>
  );
}
