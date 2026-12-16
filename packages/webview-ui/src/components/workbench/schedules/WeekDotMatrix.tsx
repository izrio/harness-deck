import { cn } from '../../../lib/utils.ts';

/** 7×3 周期点阵装饰图（参考 Kettu WeekDots：工作日晨间 + 周五傍晚亮起，纯 CSS 圆点零内联 SVG）。 */
export function WeekDotMatrix() {
  return (
    <div
      aria-hidden="true"
      data-testid="schedules-week-dots"
      className="grid grid-cols-7 gap-2.5"
    >
      {[0, 1, 2].map((row) =>
        [0, 1, 2, 3, 4, 5, 6].map((col) => {
          const lit = (row === 0 && col < 5) || (row === 2 && col === 4);
          return (
            <span
              key={`${row}-${col}`}
              className={cn(
                'size-2 rounded-full transition-colors',
                lit ? 'bg-ink' : 'bg-ink/15',
              )}
            />
          );
        }),
      )}
    </div>
  );
}
