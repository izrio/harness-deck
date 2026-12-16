/**
 * 浏览器视口叠层高亮组件：
 * 绘制已锁定标注元素框、拾取/DOM 悬停实时高亮框与 AI 自动点击脉冲环。
 */
import type { BrowserDomElement, BrowserState } from '@harness-deck/shared';
import { cn } from '../../../lib/utils.ts';

/** 计算元素高亮框在当前视口内的可见百分比区域，防止超高/跨屏元素溢出容器或裁掉顶部标签。 */
export function computeOverlayBox(
  rect: BrowserDomElement['rect'],
  viewportWidth: number,
  viewportHeight: number,
): {
  readonly leftPct: number;
  readonly topPct: number;
  readonly widthPct: number;
  readonly heightPct: number;
  readonly badgeInside: boolean;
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
  return { leftPct, topPct, widthPct, heightPct, badgeInside: topPct < 5 };
}

export interface BrowserSelectedOverlayItem {
  readonly id: string;
  readonly label: string;
  readonly rect: BrowserDomElement['rect'];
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
  const overlayBox = activeOverlayEl
    ? computeOverlayBox(activeOverlayEl.rect, viewportWidth, viewportHeight)
    : undefined;

  return (
    <>
      {selectedOverlays.map((item) => {
        const box = computeOverlayBox(item.rect, viewportWidth, viewportHeight);
        if (!box) return null;
        return (
          <div
            key={item.id}
            aria-hidden="true"
            data-testid="browser-selected-overlay"
            style={{
              left: `${box.leftPct}%`,
              top: `${box.topPct}%`,
              width: `${box.widthPct}%`,
              height: `${box.heightPct}%`,
            }}
            className="halo-browser-selection-ring pointer-events-none absolute rounded-[3px]"
          >
            <span
              className={cn(
                'absolute left-0 inline-flex max-w-72 items-center gap-1.5 truncate rounded bg-ink px-1.5 py-0.5 font-mono text-micro leading-snug font-medium text-canvas shadow-card',
                box.badgeInside ? 'top-1 left-1' : '-top-6',
              )}
            >
              <span className="truncate">{item.label}</span>
              <span className="shrink-0 font-normal opacity-75 tabular-nums">
                {item.rect.width} × {item.rect.height}
              </span>
            </span>
          </div>
        );
      })}
      {activeOverlayEl && overlayBox ? (
        <div
          aria-hidden="true"
          data-testid="browser-dom-highlight"
          style={{
            left: `${overlayBox.leftPct}%`,
            top: `${overlayBox.topPct}%`,
            width: `${overlayBox.widthPct}%`,
            height: `${overlayBox.heightPct}%`,
          }}
          className="pointer-events-none absolute rounded-[3px] border-2 border-brand bg-brand/12 shadow-[0_0_0_1px_rgb(255_255_255/55%)]"
        >
          <span
            className={cn(
              'absolute left-0 inline-flex max-w-72 items-center gap-1.5 truncate rounded bg-ink px-1.5 py-0.5 font-mono text-micro leading-snug font-medium text-canvas shadow-card',
              overlayBox.badgeInside ? 'top-1 left-1' : '-top-6',
            )}
          >
            <span className="truncate">{activeOverlayEl.stableSelector || activeOverlayEl.label}</span>
            <span className="shrink-0 font-normal opacity-75 tabular-nums">
              {activeOverlayEl.rect.width} × {activeOverlayEl.rect.height}
            </span>
          </span>
        </div>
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
