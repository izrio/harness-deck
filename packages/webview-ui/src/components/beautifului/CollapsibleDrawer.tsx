import type { ReactNode } from 'react';
import { cn } from '../../lib/utils.ts';

/** 平滑折叠面板：用 `grid-template-rows` 0fr ↔ 1fr 做高度动画，内容只在展开时渲染（由调用方决定）。 */
export function CollapsibleDrawer({
  open,
  children,
  className,
}: {
  open: boolean;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn('grid transition-[grid-template-rows,opacity] duration-300', className)}
      style={{
        gridTemplateRows: open ? '1fr' : '0fr',
        opacity: open ? 1 : 0,
        transitionTimingFunction: 'var(--ease-out-strong)',
      }}
    >
      <div className="min-h-0 overflow-hidden">{children}</div>
    </div>
  );
}
