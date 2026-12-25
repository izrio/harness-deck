/**
 * 浏览器视口叠层高亮组件：
 * 绘制已锁定标注元素框、拾取/DOM 悬停实时高亮框（含 margin / border / padding / gap 区分可视化）与 AI 自动点击脉冲环。
 */
import { Fragment } from 'react';
import type {
  BrowserDomBox,
  BrowserDomBoxModel,
  BrowserDomElement,
  BrowserState,
} from '@harness-deck/shared';
import { cn } from '../../../lib/utils.ts';

export interface OverlayPercentBox {
  readonly leftPct: number;
  readonly topPct: number;
  readonly widthPct: number;
  readonly heightPct: number;
  readonly visibleWidth: number;
  readonly visibleHeight: number;
}

/** 将视口像素矩形裁切到当前可见视口内并转为百分比坐标。 */
export function computeClippedRect(
  rect: BrowserDomBox,
  viewportWidth: number,
  viewportHeight: number,
): OverlayPercentBox | undefined {
  const vw = Math.max(1, viewportWidth);
  const vh = Math.max(1, viewportHeight);
  const left = Math.max(0, Math.min(vw, rect.x));
  const top = Math.max(0, Math.min(vh, rect.y));
  const right = Math.max(left, Math.min(vw, rect.x + rect.width));
  const bottom = Math.max(top, Math.min(vh, rect.y + rect.height));
  const visibleWidth = right - left;
  const visibleHeight = bottom - top;
  if (visibleWidth <= 0 || visibleHeight <= 0) return undefined;
  return {
    leftPct: (left / vw) * 100,
    topPct: (top / vh) * 100,
    widthPct: Math.min(100 - (left / vw) * 100, (visibleWidth / vw) * 100),
    heightPct: Math.min(100 - (top / vh) * 100, (visibleHeight / vh) * 100),
    visibleWidth,
    visibleHeight,
  };
}

/** 计算元素高亮框在当前视口内的可见百分比区域，防止超高/跨屏元素溢出容器或裁掉顶部标签。 */
export function computeOverlayBox(
  rect: BrowserDomElement['rect'],
  viewportWidth: number,
  viewportHeight: number,
  options?: { readonly tallBadge?: boolean; readonly marginTop?: number },
): {
  readonly leftPct: number;
  readonly topPct: number;
  readonly widthPct: number;
  readonly heightPct: number;
  readonly badgeInside: boolean;
  readonly badgeAlignRight: boolean;
  readonly badgeBottomOffsetPx: number;
} | undefined {
  const vw = Math.max(1, viewportWidth);
  const vh = Math.max(1, viewportHeight);
  const left = Math.max(0, Math.min(vw, rect.x));
  const top = Math.max(0, Math.min(vh, rect.y));
  const right = Math.max(left, Math.min(vw, rect.x + rect.width));
  const bottom = Math.max(top, Math.min(vh, rect.y + rect.height));
  if (right - left <= 0 || bottom - top <= 0) return undefined;
  const leftPct = (left / vw) * 100;
  const topPct = (top / vh) * 100;
  const widthPct = Math.max(0.5, Math.min(100 - leftPct, ((right - left) / vw) * 100));
  const heightPct = Math.max(0.5, Math.min(100 - topPct, ((bottom - top) / vh) * 100));
  const minTopRoom = options?.tallBadge ? 46 : 28;
  const marginTop = Math.max(0, options?.marginTop ?? 0);
  const badgeBottomOffsetPx = top - marginTop >= minTopRoom ? marginTop + 4 : 4;
  return {
    leftPct,
    topPct,
    widthPct,
    heightPct,
    badgeInside: top < minTopRoom || topPct < 5,
    badgeAlignRight: leftPct > 65,
    badgeBottomOffsetPx,
  };
}

/** 按标准 CSS 简写格式压缩四边间距（全为 0 时返回 undefined）。 */
export function formatBoxSides(
  sides: readonly [number, number, number, number],
): string | undefined {
  const [t, r, b, l] = sides;
  if (t === 0 && r === 0 && b === 0 && l === 0) return undefined;
  if (t === r && r === b && b === l) return `${t}`;
  if (t === b && r === l) return `${t} ${r}`;
  if (r === l) return `${t} ${r} ${b}`;
  return `${t} ${r} ${b} ${l}`;
}

/** 格式化 Flex/Grid 的 row-gap / column-gap 展示文案。 */
export function formatGapValue(rowGap?: number, columnGap?: number): string | undefined {
  const rg = typeof rowGap === 'number' && Number.isFinite(rowGap) && rowGap > 0 ? Math.round(rowGap) : 0;
  const cg =
    typeof columnGap === 'number' && Number.isFinite(columnGap) && columnGap > 0 ? Math.round(columnGap) : 0;
  if (rg === 0 && cg === 0) return undefined;
  if (rg > 0 && cg > 0) return rg === cg ? `${rg}` : `${rg} ${cg}`;
  return rg > 0 ? `row ${rg}` : `col ${cg}`;
}

export interface OverlaySpacingStrip {
  readonly key: string;
  readonly box: OverlayPercentBox;
  readonly value: number;
  readonly showLabel: boolean;
}

export interface OverlayGapStrip extends OverlaySpacingStrip {
  readonly axis: 'row' | 'column';
}

export interface ComputedSpacingOverlay {
  readonly marginStrips: readonly OverlaySpacingStrip[];
  readonly borderStrips: readonly OverlaySpacingStrip[];
  readonly paddingStrips: readonly OverlaySpacingStrip[];
  readonly contentBox?: OverlayPercentBox;
  readonly gapStrips: readonly OverlayGapStrip[];
  readonly marginText?: string;
  readonly paddingText?: string;
  readonly gapText?: string;
  readonly hasVisualSpacing: boolean;
  readonly hasSummary: boolean;
}

/** 计算元素的 margin / border / padding / content / gap 可视化条带及摘要文本。 */
export function computeSpacingOverlay(
  rect: BrowserDomBox,
  boxModel: BrowserDomBoxModel | undefined,
  viewportWidth: number,
  viewportHeight: number,
): ComputedSpacingOverlay | undefined {
  if (!boxModel) return undefined;

  const mTop = Math.max(0, boxModel.margin[0]);
  const mRight = Math.max(0, boxModel.margin[1]);
  const mBottom = Math.max(0, boxModel.margin[2]);
  const mLeft = Math.max(0, boxModel.margin[3]);

  const rawBTop = Math.max(0, boxModel.border[0]);
  const rawBRight = Math.max(0, boxModel.border[1]);
  const rawBBottom = Math.max(0, boxModel.border[2]);
  const rawBLeft = Math.max(0, boxModel.border[3]);
  const bScaleV = rawBTop + rawBBottom > rect.height && rawBTop + rawBBottom > 0 ? rect.height / (rawBTop + rawBBottom) : 1;
  const bScaleH = rawBLeft + rawBRight > rect.width && rawBLeft + rawBRight > 0 ? rect.width / (rawBLeft + rawBRight) : 1;
  const bTop = rawBTop * bScaleV;
  const bBottom = rawBBottom * bScaleV;
  const bLeft = rawBLeft * bScaleH;
  const bRight = rawBRight * bScaleH;

  const innerX = rect.x + bLeft;
  const innerY = rect.y + bTop;
  const innerW = Math.max(0, rect.width - bLeft - bRight);
  const innerH = Math.max(0, rect.height - bTop - bBottom);

  const rawPTop = Math.max(0, boxModel.padding[0]);
  const rawPRight = Math.max(0, boxModel.padding[1]);
  const rawPBottom = Math.max(0, boxModel.padding[2]);
  const rawPLeft = Math.max(0, boxModel.padding[3]);
  const pScaleV = rawPTop + rawPBottom > innerH && rawPTop + rawPBottom > 0 ? innerH / (rawPTop + rawPBottom) : 1;
  const pScaleH = rawPLeft + rawPRight > innerW && rawPLeft + rawPRight > 0 ? innerW / (rawPLeft + rawPRight) : 1;
  const pTop = rawPTop * pScaleV;
  const pBottom = rawPBottom * pScaleV;
  const pLeft = rawPLeft * pScaleH;
  const pRight = rawPRight * pScaleH;

  const pushStrip = (
    target: OverlaySpacingStrip[],
    key: string,
    area: BrowserDomBox,
    value: number,
    orientation: 'horizontal' | 'vertical',
  ) => {
    if (area.width <= 0 || area.height <= 0) return;
    const clipped = computeClippedRect(area, viewportWidth, viewportHeight);
    if (!clipped) return;
    const showLabel =
      value > 0 &&
      (orientation === 'horizontal'
        ? clipped.visibleHeight >= 14 && clipped.visibleWidth >= 22
        : clipped.visibleWidth >= 18 && clipped.visibleHeight >= 14);
    target.push({ key, box: clipped, value, showLabel });
  };

  const marginStrips: OverlaySpacingStrip[] = [];
  if (mTop > 0) {
    pushStrip(
      marginStrips,
      'mt',
      { x: rect.x - mLeft, y: rect.y - mTop, width: rect.width + mLeft + mRight, height: mTop },
      mTop,
      'horizontal',
    );
  }
  if (mBottom > 0) {
    pushStrip(
      marginStrips,
      'mb',
      { x: rect.x - mLeft, y: rect.y + rect.height, width: rect.width + mLeft + mRight, height: mBottom },
      mBottom,
      'horizontal',
    );
  }
  if (mLeft > 0) {
    pushStrip(
      marginStrips,
      'ml',
      { x: rect.x - mLeft, y: rect.y, width: mLeft, height: rect.height },
      mLeft,
      'vertical',
    );
  }
  if (mRight > 0) {
    pushStrip(
      marginStrips,
      'mr',
      { x: rect.x + rect.width, y: rect.y, width: mRight, height: rect.height },
      mRight,
      'vertical',
    );
  }

  const borderStrips: OverlaySpacingStrip[] = [];
  if (bTop > 0) {
    pushStrip(borderStrips, 'bt', { x: rect.x, y: rect.y, width: rect.width, height: bTop }, rawBTop, 'horizontal');
  }
  if (bBottom > 0) {
    pushStrip(
      borderStrips,
      'bb',
      { x: rect.x, y: rect.y + rect.height - bBottom, width: rect.width, height: bBottom },
      rawBBottom,
      'horizontal',
    );
  }
  if (bLeft > 0) {
    pushStrip(
      borderStrips,
      'bl',
      { x: rect.x, y: rect.y + bTop, width: bLeft, height: Math.max(0, rect.height - bTop - bBottom) },
      rawBLeft,
      'vertical',
    );
  }
  if (bRight > 0) {
    pushStrip(
      borderStrips,
      'br',
      { x: rect.x + rect.width - bRight, y: rect.y + bTop, width: bRight, height: Math.max(0, rect.height - bTop - bBottom) },
      rawBRight,
      'vertical',
    );
  }

  const paddingStrips: OverlaySpacingStrip[] = [];
  if (pTop > 0) {
    pushStrip(paddingStrips, 'pt', { x: innerX, y: innerY, width: innerW, height: pTop }, rawPTop, 'horizontal');
  }
  if (pBottom > 0) {
    pushStrip(
      paddingStrips,
      'pb',
      { x: innerX, y: innerY + innerH - pBottom, width: innerW, height: pBottom },
      rawPBottom,
      'horizontal',
    );
  }
  if (pLeft > 0) {
    pushStrip(
      paddingStrips,
      'pl',
      { x: innerX, y: innerY + pTop, width: pLeft, height: Math.max(0, innerH - pTop - pBottom) },
      rawPLeft,
      'vertical',
    );
  }
  if (pRight > 0) {
    pushStrip(
      paddingStrips,
      'pr',
      { x: innerX + innerW - pRight, y: innerY + pTop, width: pRight, height: Math.max(0, innerH - pTop - pBottom) },
      rawPRight,
      'vertical',
    );
  }

  const contentW = Math.max(0, innerW - pLeft - pRight);
  const contentH = Math.max(0, innerH - pTop - pBottom);
  const contentBox =
    contentW > 0 && contentH > 0
      ? computeClippedRect(
          { x: innerX + pLeft, y: innerY + pTop, width: contentW, height: contentH },
          viewportWidth,
          viewportHeight,
        )
      : undefined;

  const gapStrips: OverlayGapStrip[] = [];
  if (boxModel.gapRects && boxModel.gapRects.length > 0) {
    boxModel.gapRects.forEach((gr, idx) => {
      const clipped = computeClippedRect(gr, viewportWidth, viewportHeight);
      if (!clipped) return;
      const value =
        gr.axis === 'row'
          ? (boxModel.rowGap ?? gr.height)
          : (boxModel.columnGap ?? gr.width);
      const showLabel =
        value > 0 &&
        (gr.axis === 'row'
          ? clipped.visibleHeight >= 12 && clipped.visibleWidth >= 22
          : clipped.visibleWidth >= 16 && clipped.visibleHeight >= 14);
      gapStrips.push({
        key: `gap-${idx}`,
        axis: gr.axis,
        box: clipped,
        value,
        showLabel,
      });
    });
  }

  const marginText = formatBoxSides(boxModel.margin);
  const paddingText = formatBoxSides(boxModel.padding);
  const gapText = formatGapValue(boxModel.rowGap, boxModel.columnGap);
  const hasVisualSpacing =
    marginStrips.length > 0 || borderStrips.length > 0 || paddingStrips.length > 0 || gapStrips.length > 0;
  const hasSummary = Boolean(marginText || paddingText || gapText);

  return {
    marginStrips,
    borderStrips,
    paddingStrips,
    contentBox,
    gapStrips,
    marginText,
    paddingText,
    gapText,
    hasVisualSpacing,
    hasSummary,
  };
}

function percentStyle(box: OverlayPercentBox) {
  return {
    left: `${box.leftPct}%`,
    top: `${box.topPct}%`,
    width: `${box.widthPct}%`,
    height: `${box.heightPct}%`,
  };
}

function SpacingLayers({
  idPrefix,
  spacing,
}: {
  readonly idPrefix: string;
  readonly spacing: ComputedSpacingOverlay;
}) {
  if (!spacing.hasVisualSpacing) return null;
  return (
    <>
      {spacing.marginStrips.map((strip) => (
        <div
          key={`${idPrefix}-${strip.key}`}
          aria-hidden="true"
          data-testid="browser-box-margin"
          style={percentStyle(strip.box)}
          className="halo-browser-box-margin pointer-events-none absolute flex items-center justify-center"
        >
          {strip.showLabel ? (
            <span className="halo-browser-box-label halo-browser-box-label--margin">{strip.value}</span>
          ) : null}
        </div>
      ))}
      {spacing.borderStrips.map((strip) => (
        <div
          key={`${idPrefix}-${strip.key}`}
          aria-hidden="true"
          data-testid="browser-box-border"
          style={percentStyle(strip.box)}
          className="halo-browser-box-border pointer-events-none absolute"
        />
      ))}
      {spacing.contentBox ? (
        <div
          aria-hidden="true"
          data-testid="browser-box-content"
          style={percentStyle(spacing.contentBox)}
          className="halo-browser-box-content pointer-events-none absolute"
        />
      ) : null}
      {spacing.paddingStrips.map((strip) => (
        <div
          key={`${idPrefix}-${strip.key}`}
          aria-hidden="true"
          data-testid="browser-box-padding"
          style={percentStyle(strip.box)}
          className="halo-browser-box-padding pointer-events-none absolute flex items-center justify-center"
        >
          {strip.showLabel ? (
            <span className="halo-browser-box-label halo-browser-box-label--padding">{strip.value}</span>
          ) : null}
        </div>
      ))}
      {spacing.gapStrips.map((strip) => (
        <div
          key={`${idPrefix}-${strip.key}`}
          aria-hidden="true"
          data-testid="browser-box-gap"
          data-axis={strip.axis}
          style={percentStyle(strip.box)}
          className="halo-browser-box-gap pointer-events-none absolute flex items-center justify-center"
        >
          {strip.showLabel ? (
            <span className="halo-browser-box-label halo-browser-box-label--gap">{strip.value}</span>
          ) : null}
        </div>
      ))}
    </>
  );
}

function OverlayBadge({
  label,
  width,
  height,
  badgeInside,
  badgeAlignRight,
  badgeBottomOffsetPx,
  spacing,
}: {
  readonly label: string;
  readonly width: number;
  readonly height: number;
  readonly badgeInside: boolean;
  readonly badgeAlignRight: boolean;
  readonly badgeBottomOffsetPx: number;
  readonly spacing?: ComputedSpacingOverlay;
}) {
  return (
    <span
      style={badgeInside ? undefined : { marginBottom: `${badgeBottomOffsetPx}px` }}
      className={cn(
        'absolute z-10 inline-flex max-w-[340px] flex-col gap-0.5 rounded bg-ink px-1.5 py-0.5 font-mono text-micro leading-snug font-medium text-canvas shadow-card',
        badgeAlignRight ? 'right-0' : 'left-0',
        badgeInside ? (badgeAlignRight ? 'top-1 right-1' : 'top-1 left-1') : 'bottom-full',
      )}
    >
      <span className="inline-flex min-w-0 items-center gap-1.5">
        <span className="truncate">{label}</span>
        <span className="shrink-0 font-normal opacity-75 tabular-nums">
          {width} × {height}
        </span>
      </span>
      {spacing?.hasSummary ? (
        <span
          data-testid="browser-box-spacing-legend"
          className="inline-flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] leading-tight font-normal tabular-nums opacity-95"
        >
          {spacing.marginText ? (
            <span className="inline-flex items-center gap-1 whitespace-nowrap">
              <span className="size-1.5 shrink-0 rounded-[2px] bg-orange" />
              <span>margin {spacing.marginText}</span>
            </span>
          ) : null}
          {spacing.paddingText ? (
            <span className="inline-flex items-center gap-1 whitespace-nowrap">
              <span className="size-1.5 shrink-0 rounded-[2px] bg-green" />
              <span>padding {spacing.paddingText}</span>
            </span>
          ) : null}
          {spacing.gapText ? (
            <span className="inline-flex items-center gap-1 whitespace-nowrap">
              <span className="size-1.5 shrink-0 rounded-[2px] bg-dom-box-gap" />
              <span>gap {spacing.gapText}</span>
            </span>
          ) : null}
        </span>
      ) : null}
    </span>
  );
}

export interface BrowserSelectedOverlayItem {
  readonly id: string;
  readonly label: string;
  readonly rect: BrowserDomElement['rect'];
  readonly boxModel?: BrowserDomBoxModel;
}

export interface BrowserViewportOverlayProps {
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly selectedOverlays: readonly BrowserSelectedOverlayItem[];
  readonly activeOverlayEl: BrowserDomElement | undefined;
  readonly pulseVisible: boolean;
  readonly lastAiAction: BrowserState['lastAiAction'];
}

export function BrowserViewportOverlay({
  viewportWidth,
  viewportHeight,
  selectedOverlays,
  activeOverlayEl,
  pulseVisible,
  lastAiAction,
}: BrowserViewportOverlayProps) {
  const activeSpacing = activeOverlayEl
    ? computeSpacingOverlay(activeOverlayEl.rect, activeOverlayEl.boxModel, viewportWidth, viewportHeight)
    : undefined;
  const overlayBox = activeOverlayEl
    ? computeOverlayBox(activeOverlayEl.rect, viewportWidth, viewportHeight, {
        tallBadge: Boolean(activeSpacing?.hasSummary),
        marginTop: activeOverlayEl.boxModel?.margin[0],
      })
    : undefined;

  return (
    <>
      {selectedOverlays.map((item) => {
        const spacing = computeSpacingOverlay(item.rect, item.boxModel, viewportWidth, viewportHeight);
        const box = computeOverlayBox(item.rect, viewportWidth, viewportHeight, {
          tallBadge: Boolean(spacing?.hasSummary),
          marginTop: item.boxModel?.margin[0],
        });
        if (!box) return null;
        return (
          <Fragment key={item.id}>
            {spacing ? <SpacingLayers idPrefix={`sel-${item.id}`} spacing={spacing} /> : null}
            <div
              aria-hidden="true"
              data-testid="browser-selected-overlay"
              style={{
                left: `${box.leftPct}%`,
                top: `${box.topPct}%`,
                width: `${box.widthPct}%`,
                height: `${box.heightPct}%`,
              }}
              className={cn(
                'halo-browser-selection-ring pointer-events-none absolute rounded-[3px]',
                spacing?.hasVisualSpacing && 'halo-browser-selection-ring--outlined',
              )}
            >
              <OverlayBadge
                label={item.label}
                width={item.rect.width}
                height={item.rect.height}
                badgeInside={box.badgeInside}
                badgeAlignRight={box.badgeAlignRight}
                badgeBottomOffsetPx={box.badgeBottomOffsetPx}
                spacing={spacing}
              />
            </div>
          </Fragment>
        );
      })}
      {activeOverlayEl && overlayBox ? (
        <>
          {activeSpacing ? <SpacingLayers idPrefix="hover" spacing={activeSpacing} /> : null}
          <div
            aria-hidden="true"
            data-testid="browser-dom-highlight"
            style={{
              left: `${overlayBox.leftPct}%`,
              top: `${overlayBox.topPct}%`,
              width: `${overlayBox.widthPct}%`,
              height: `${overlayBox.heightPct}%`,
            }}
            className={cn(
              'pointer-events-none absolute rounded-[3px] border-2 border-brand shadow-[0_0_0_1px_rgb(255_255_255/55%)]',
              activeSpacing?.hasVisualSpacing ? 'bg-transparent' : 'bg-brand/12',
            )}
          >
            <OverlayBadge
              label={activeOverlayEl.stableSelector || activeOverlayEl.label}
              width={activeOverlayEl.rect.width}
              height={activeOverlayEl.rect.height}
              badgeInside={overlayBox.badgeInside}
              badgeAlignRight={overlayBox.badgeAlignRight}
              badgeBottomOffsetPx={overlayBox.badgeBottomOffsetPx}
              spacing={activeSpacing}
            />
          </div>
        </>
      ) : null}
      {pulseVisible && lastAiAction?.x !== undefined && lastAiAction?.y !== undefined ? (
        <span
          aria-hidden="true"
          style={{
            left: `${(lastAiAction.x / Math.max(1, viewportWidth)) * 100}%`,
            top: `${(lastAiAction.y / Math.max(1, viewportHeight)) * 100}%`,
          }}
          className="pointer-events-none absolute size-6 -translate-x-1/2 -translate-y-1/2 animate-ping rounded-full border-2 border-accent bg-accent/25"
        />
      ) : null}
    </>
  );
}
