import { useDeferredValue, useState } from 'react';
import bookmarkIcon from '@iconify-icons/lucide/bookmark';
import bookmarkCheckIcon from '@iconify-icons/lucide/bookmark-check';
import { Button } from '@/components/ui/button';
import { cn } from '../../lib/utils.ts';
import { useView } from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import { CollapsibleDrawer } from '../beautifului/index.ts';
import { Markdown } from '../Markdown.tsx';
import { AssistantActions } from '../RunStatus.tsx';
import { AppIcon, BrainIcon, ChevronDownIcon, ChevronRightIcon } from '../icons.tsx';
import { useT } from '../../i18n.ts';
import { TimelineEllipsis, TimelineNode } from './ActivityRows.tsx';
import type { Of } from './types.ts';

function RememberMessageButton({
  text,
  className,
}: {
  readonly text: string;
  readonly className?: string;
}) {
  const t = useT();
  const incognito = useView((s) => s.session.incognito ?? s.memory?.incognito ?? false);
  const remoteReadOnly = useView((s) => s.clientSurface === 'mobile-web' && s.clientScope === 'read-only');
  const [remembered, setRemembered] = useState(false);

  const trimmed = text.trim();
  if (!trimmed || incognito || remoteReadOnly) return null;

  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      disabled={remembered}
      data-testid="assistant-remember-btn"
      aria-label={remembered ? t('message.remembered') : t('message.rememberThis')}
      title={remembered ? t('message.remembered') : t('message.rememberThis')}
      onClick={() => {
        if (remembered) return;
        postToHost({
          type: 'memoryAdd',
          payload: {
            content: trimmed.slice(0, 4_000),
            scope: 'project',
            source: 'chat',
          },
        });
        setRemembered(true);
      }}
      className={cn(
        'text-ink-3 hover:bg-hover-2 hover:text-ink-2 disabled:opacity-100',
        remembered && 'text-green',
        className,
      )}
    >
      <AppIcon icon={remembered ? bookmarkCheckIcon : bookmarkIcon} className="size-3.5" />
    </Button>
  );
}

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
  const canShowActions = !item.streaming && Boolean(item.markdown);
  return (
    <div className={cn('assistant group/assistant relative min-w-0', item.streaming && item.markdown && 'assistant--streaming')}>
      {item.reasoning ? <Reasoning text={item.reasoning} active={item.streaming && !item.markdown} timeline={timeline} /> : null}
      {markdown ? <Markdown text={markdown} streaming={Boolean(item.streaming)} /> : null}
      {item.streaming && item.markdown ? <span className="cursor" aria-hidden /> : null}
      {canShowActions && !hideActions ? (
        <div className="mt-1.5 flex items-center gap-0.5">
          <AssistantActions text={item.markdown} inline />
          <RememberMessageButton text={item.markdown} />
        </div>
      ) : null}
      {canShowActions && hideActions ? (
        <div className="absolute right-0 -bottom-6 z-10 flex items-center">
          <RememberMessageButton
            text={item.markdown}
            className="opacity-45 transition-opacity duration-150 group-hover/assistant:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
          />
        </div>
      ) : null}
    </div>
  );
}

/** 对齐 Beautiful UI ThinkingState：独立行保留脑图标与下拉箭头；进入轨迹时间轴后切换为空心圆点行。 */
export function Reasoning({ text, active, timeline = false }: { text: string; active: boolean; timeline?: boolean }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <div className={cn('reasoning relative', !timeline && 'mb-1.5')}>
      <button
        type="button"
        className={cn(
          'reasoning__toggle group/row relative flex items-center gap-2 leading-4 transition-colors duration-100 hover:text-ink',
          timeline
            ? cn(
                'timeline-row h-row w-full rounded-lg pl-[30px] pr-2.5 text-left text-body-sm text-ink-2 hover:bg-hover/65',
                active && 'timeline-row--active text-ink',
              )
            : 'w-fit py-1 text-body font-medium text-ink-2',
        )}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {timeline ? (
          <TimelineNode kind="reasoning" status={active ? 'running' : 'ok'} />
        ) : (
          <BrainIcon
            width={14}
            height={14}
            strokeWidth={1.8}
            className={cn('shrink-0', active ? 'text-accent-ink' : 'text-ink-3')}
          />
        )}
        <span
          className={cn(
            'leading-4',
            active
              ? timeline
                ? 'font-medium text-ink'
                : 'font-medium text-accent-ink'
              : timeline
                ? 'text-ink-2 group-hover/row:text-ink'
                : 'font-medium',
          )}
        >
          {active ? t('reasoning.active') : t('reasoning.done')}
        </span>
        {timeline && active ? (
          <TimelineEllipsis />
        ) : timeline ? (
          <ChevronRightIcon
            width={13}
            height={13}
            strokeWidth={1.75}
            className={cn(
              'chevron ml-auto shrink-0 text-ink-3 transition-[opacity,transform] duration-150',
              open ? 'chevron--open rotate-90 opacity-100' : 'opacity-45 group-hover/row:opacity-100',
            )}
          />
        ) : (
          <ChevronDownIcon
            width={12}
            height={12}
            strokeWidth={2}
            className="text-ink-3 transition-transform duration-200"
            style={{ transform: open ? 'rotate(180deg)' : 'rotate(0)' }}
          />
        )}
      </button>
      <CollapsibleDrawer open={open}>
        {open ? (
          <div
            className={cn(
              'reasoning__body mt-1 border-l border-line/60 py-1 pl-3 text-body-sm leading-relaxed whitespace-pre-wrap text-ink-2',
              timeline ? 'mb-1.5 ml-[30px] mr-2' : 'ml-[5px]',
            )}
          >
            {text}
          </div>
        ) : null}
      </CollapsibleDrawer>
    </div>
  );
}
