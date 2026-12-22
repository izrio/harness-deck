import { useDeferredValue, useState } from 'react';
import { cn } from '../../lib/utils.ts';
import { CollapsibleDrawer } from '../beautifului/index.ts';
import { Markdown } from '../Markdown.tsx';
import { AssistantActions } from '../RunStatus.tsx';
import { BrainIcon, ChevronDownIcon } from '../icons.tsx';
import { useT } from '../../i18n.ts';
import { TimelineNode } from './ActivityRows.tsx';
import type { Of } from './types.ts';

export function AssistantMessage({
  item,
  hideActions,
  timeline = false,
}: {
  item: Of<'assistant'>;
  hideActions?: boolean;
  timeline?: boolean;
}) {
  const markdown = useDeferredValue(item.markdown);
  return (
    <div className={cn('assistant group/assistant relative min-w-0', item.streaming && item.markdown && 'assistant--streaming')}>
      {item.reasoning ? <Reasoning text={item.reasoning} active={item.streaming && !item.markdown} timeline={timeline} /> : null}
      {markdown ? <Markdown text={markdown} /> : null}
      {item.streaming && item.markdown ? <span className="cursor" aria-hidden /> : null}
      {!item.streaming && item.markdown && !hideActions ? <AssistantActions text={item.markdown} /> : null}
    </div>
  );
}

/** 对齐 Beautiful UI ThinkingState：星芒、流光标题、旋转箭头、垂直引导线 + CSS grid 平滑展开；在轨迹内切换为时间轴紫节点。 */
export function Reasoning({ text, active, timeline = false }: { text: string; active: boolean; timeline?: boolean }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <div className={cn('reasoning relative', !timeline && 'mb-1.5')}>
      {timeline ? <TimelineNode kind="reasoning" status={active ? 'running' : 'ok'} /> : null}
      <button
        type="button"
        className={cn(
          'reasoning__toggle flex items-center gap-2 leading-4 font-medium transition-colors duration-100 hover:text-ink',
          timeline
            ? 'h-row w-full rounded-md px-1.5 text-body-sm text-ink-2 hover:bg-hover'
            : 'w-fit py-1 text-body text-ink-2',
        )}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {!timeline ? (
          <BrainIcon
            width={14}
            height={14}
            strokeWidth={1.8}
            className={cn('shrink-0', active ? 'text-accent-ink' : 'text-ink-3')}
          />
        ) : null}
        <span className={cn('leading-4', active && (timeline ? 'text-ink' : 'text-accent-ink'))}>
          {active ? t('reasoning.active') : t('reasoning.done')}
        </span>
        <ChevronDownIcon
          width={12}
          height={12}
          strokeWidth={2}
          className={cn('text-ink-3 transition-transform duration-300', timeline && 'ml-auto')}
          style={{ transform: open ? 'rotate(180deg)' : 'rotate(0)' }}
        />
      </button>
      <CollapsibleDrawer open={open}>
          {open ? (
            <div
              className={cn(
                'reasoning__body mt-1 border-l border-line/65 py-1 pl-3.5 text-body-sm leading-relaxed whitespace-pre-wrap text-ink-2',
                timeline ? 'mb-1.5 ml-1.5' : 'ml-[5px]',
              )}
            >
              {text}
            </div>
          ) : null}
      </CollapsibleDrawer>
    </div>
  );
}
