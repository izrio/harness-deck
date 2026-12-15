import { useRef } from 'react';
import { useOffscreenPause } from '../../hooks/useOffscreenPause.ts';

export type LoaderGridVariant = 'Drive' | 'Dots' | 'Orbit' | 'Chase';

const CHEVRON_DELAYS: readonly (number | null)[] = Array.from({ length: 9 }, (_, i) => {
  const r = Math.floor(i / 3);
  const c = i % 3;
  return (c + Math.abs(r - 1)) * 90;
});

const ORBIT_ORDER = [0, 1, 2, 5, 8, 7, 6, 3];
const ORBIT_DELAYS: readonly (number | null)[] = Array.from({ length: 9 }, (_, i) => {
  const k = ORBIT_ORDER.indexOf(i);
  return k === -1 ? null : k * 110;
});

// Kettu 九点运行轨迹：外圈 8 点按顺时针依次点亮（960ms 周期），中心点保持 0.22 静止。
const CHASE_DELAYS: readonly (number | null)[] = Array.from({ length: 9 }, (_, i) => {
  const k = ORBIT_ORDER.indexOf(i);
  return k === -1 ? null : Math.round((k / 8 - 1) * 960);
});

const PATTERNS: Record<
  LoaderGridVariant,
  {
    readonly delays: readonly (number | null)[];
    readonly dur: number;
    readonly round: boolean;
    readonly keyframe: 'pixel-on' | 'pixel-chase';
    readonly timing: string;
    readonly restOpacity: number;
    readonly stillOpacity: number;
  }
> = {
  Drive: {
    delays: CHEVRON_DELAYS,
    dur: 650,
    round: false,
    keyframe: 'pixel-on',
    timing: 'ease-in-out',
    restOpacity: 0.15,
    stillOpacity: 0.07,
  },
  Dots: {
    delays: CHEVRON_DELAYS,
    dur: 650,
    round: true,
    keyframe: 'pixel-on',
    timing: 'ease-in-out',
    restOpacity: 0.15,
    stillOpacity: 0.07,
  },
  Orbit: {
    delays: ORBIT_DELAYS,
    dur: 950,
    round: false,
    keyframe: 'pixel-on',
    timing: 'ease-in-out',
    restOpacity: 0.15,
    stillOpacity: 0.07,
  },
  Chase: {
    delays: CHASE_DELAYS,
    dur: 960,
    round: true,
    keyframe: 'pixel-chase',
    timing: 'linear',
    restOpacity: 0.22,
    stillOpacity: 0.22,
  },
};

/** Beautiful UI Loading State 3×3 像素网格加载指示器（Drive / Dots / Orbit / Chase）。 */
export function LoaderGrid({
  variant,
  round = false,
  size = 'md',
  dotClassName = 'bg-ink',
  className = '',
}: {
  readonly variant?: LoaderGridVariant;
  readonly round?: boolean;
  readonly size?: 'sm' | 'md';
  readonly dotClassName?: string;
  readonly className?: string;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const offscreen = useOffscreenPause(ref);
  const resolvedVariant: LoaderGridVariant = variant ?? (round ? 'Dots' : 'Drive');
  const pattern = PATTERNS[resolvedVariant];
  const gridCls = size === 'sm' ? 'grid-cols-[repeat(3,3px)] gap-[1.5px]' : 'grid-cols-[repeat(3,4px)] gap-[1.5px]';
  const dotSizeCls = size === 'sm' ? 'size-[3px]' : 'size-[4px]';
  return (
    <span
      ref={ref}
      aria-hidden
      data-variant={resolvedVariant}
      data-offscreen={offscreen ? 'true' : undefined}
      className={`grid shrink-0 ${gridCls} ${className}`}
    >
      {pattern.delays.map((delay, index) => (
        <span
          key={index}
          className={`${dotSizeCls} ${dotClassName} ${pattern.round ? 'rounded-full' : 'rounded-[1px]'}`}
          style={{
            opacity: delay === null ? pattern.stillOpacity : pattern.restOpacity,
            animation:
              delay === null
                ? 'none'
                : `${pattern.keyframe} ${pattern.dur}ms ${pattern.timing} ${delay}ms infinite`,
          }}
        />
      ))}
    </span>
  );
}
