/**
 * Beautiful UI Thinking：极简点状态可折叠思考与操作轨迹。
 *
 * 折叠时为纯文字触发器（无前缀图标）：「执行中 · N 项操作 / 已执行 N 项操作」+ 展开箭头；
 * 展开后以 1px 分段竖轨 + 几何状态圆点串联各条步骤行，不叠加卡片边框。
 * 加载动效与总耗时统一由底部 RunStatus 承担，避免同一画面出现多个 loading 与冲突计时。
 */
import { memo, useId, type ReactNode } from 'react';
import { cn } from '../../lib/utils.ts';
import { ChevronDownIcon } from '../icons.tsx';
import { CollapsibleDrawer } from './CollapsibleDrawer.tsx';

export const ThinkingTrace = memo(function ThinkingTrace({
  label,
  active = false,
  open,
  onToggle,
  children,
  className,
}: {
  readonly label: string;
  /** 运行中：高亮标题提示当前处于活动轨迹，不重复渲染加载动效或独立计时。 */
  readonly active?: boolean;
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly children: ReactNode;
  readonly className?: string;
}) {
  const bodyId = useId();

  return (
    <div
      className={cn('thinking flex min-w-0 flex-col', active && 'thinking--active', className)}
      data-testid="thinking-trace"
      data-active={active ? 'true' : undefined}
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? bodyId : undefined}
        data-testid="thinking-toggle"
        onClick={onToggle}
        className={cn(
          'thinking__toggle flex w-fit max-w-full min-w-0 items-center gap-1.5 py-1 text-body-sm font-medium transition-colors duration-100 hover:text-ink',
          active ? 'text-ink' : 'text-ink-2',
        )}
      >
        <span className="min-w-0 truncate">{label}</span>
        <ChevronDownIcon
          width={13}
          height={13}
          strokeWidth={1.75}
          className="shrink-0 text-ink-3 transition-transform duration-200"
          style={{ transform: open ? 'rotate(180deg)' : 'rotate(0)' }}
        />
      </button>
      <CollapsibleDrawer open={open} className="-mx-3">
        {open ? (
          <div
            id={bodyId}
            role="group"
            aria-label={label}
            data-testid="thinking-timeline"
            className="thinking__body relative mt-0.5 flex min-w-0 flex-col px-1 py-0.5"
          >
            {children}
          </div>
        ) : null}
      </CollapsibleDrawer>
    </div>
  );
});
