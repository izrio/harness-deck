import { useState, type ReactNode } from 'react';
import { splitLabel } from '@harness-deck/shared/labels';
import { requestMarkdownPreview } from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import { cn } from '../../lib/utils.ts';
import { CollapsibleDrawer } from '../beautifului/index.ts';
import { isMarkdownPath } from '../MarkdownPreviewModal.tsx';
import { ChevronDownIcon, ChevronRightIcon, ErrorIcon, EyeIcon, FileEditIcon, GlobeIcon, PlanIcon, QuestionIcon, SearchIcon, SlashIcon, TerminalIcon, ToolIcon } from '../icons.tsx';
import { useT } from '../../i18n.ts';
import type { Of } from './types.ts';
import { FilePath, Stats, openDiff, useDiffOpening } from './ChangesCard.tsx';

export type TimelineNodeKind = 'reasoning' | 'command' | 'edit' | 'explore' | 'tool';

/**
 * 时间轴极简点状态节点（无图标）：
 * - explore 完成：中性灰实心点
 * - command / edit / tool 完成：柔绿实心点
 * - reasoning 完成：空心圆环点
 * - running：品牌蓝实心点 + 柔光脉冲晕圈
 * - error：语义红实心点
 */
export function TimelineNode({
  kind,
  status,
}: {
  readonly kind: TimelineNodeKind;
  readonly status: 'running' | 'ok' | 'error';
}) {
  const isRunning = status === 'running';
  const isError = status === 'error';
  const isHollow = !isRunning && !isError && kind === 'reasoning';
  const isNeutral = !isRunning && !isError && kind === 'explore';

  return (
    <span
      aria-hidden="true"
      data-testid="timeline-node"
      data-node-kind={kind}
      data-node-status={status}
      className="pointer-events-none absolute top-[14px] left-[12.5px] z-[2] flex size-[19px] -translate-x-1/2 -translate-y-1/2 items-center justify-center"
    >
      {isRunning ? <span className="timeline-dot__halo absolute inset-0 rounded-full" /> : null}
      <span
        className={cn(
          'timeline-dot relative block size-[7px] rounded-full transition-[background-color,border-color,box-shadow,transform] duration-200',
          isRunning
            ? 'timeline-dot--running'
            : isError
              ? 'timeline-dot--error'
              : isHollow
                ? 'timeline-dot--hollow'
                : isNeutral
                  ? 'timeline-dot--neutral'
                  : 'timeline-dot--success',
        )}
      />
    </span>
  );
}

export function TimelineEllipsis() {
  return (
    <span
      aria-hidden="true"
      className="timeline-row__ellipsis ml-auto shrink-0 font-mono text-caption leading-none tracking-[0.18em] text-ink-3 select-none"
    >
      ···
    </span>
  );
}

export function StatusIcon({ status, icon, expandable }: { status: 'running' | 'ok' | 'error'; icon: ReactNode; expandable?: boolean }) {
  return (
    <span
      className={cn(
        'activity__icon relative inline-flex size-4 shrink-0 items-center justify-center',
        status === 'error' ? 'text-red' : status === 'running' ? 'text-accent-ink' : 'text-ink-3',
        expandable && 'transition-opacity duration-100 group-hover/row:opacity-0',
      )}
    >
      {status === 'error' ? <ErrorIcon className="size-3.5" /> : icon}
    </span>
  );
}

/** 对齐 Beautiful UI ToolChips：独立行带微图标；进入轨迹时间轴后切换为极简点状态行。 */
export function ActivityRow({ item, timeline = false }: { item: Of<'activity'>; timeline?: boolean }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const { name, detail } = splitLabel(item.label);
  const expandable = Boolean(item.output);
  const command = item.variant === 'command';
  const running = item.status === 'running';
  const commandVerb = running ? t('command.running') : item.status === 'error' ? t('command.failed') : t('command.done');
  const chipText = command ? detail || name : detail;
  return (
    <div className={cn('activity relative text-body-sm', !timeline && '-my-1.5', `activity--${item.status}`, command && 'activity--command')}>
      <button
        type="button"
        className={cn(
          'activity__row group/row relative flex h-row min-w-0 items-center text-left transition-colors duration-100 disabled:cursor-default disabled:hover:bg-transparent',
          timeline
            ? cn(
                'timeline-row w-full gap-2.5 rounded-lg pl-[30px] pr-2.5 hover:bg-hover/65',
                running && 'timeline-row--active',
              )
            : '-mx-1 w-[calc(100%+0.5rem)] gap-2 rounded-md px-1 hover:bg-hover/60',
        )}
        aria-expanded={expandable ? open : undefined}
        disabled={!expandable}
        onClick={() => setOpen(!open)}
        title={item.label}
      >
        {timeline ? (
          <TimelineNode kind={command ? 'command' : 'tool'} status={item.status} />
        ) : (
          <span className="relative flex size-4 shrink-0 items-center justify-center">
            <StatusIcon status={item.status} icon={command ? <TerminalIcon className="size-3.5" /> : <GenericToolIcon tool={item.tool} />} expandable={expandable} />
            {expandable ? (
              <ChevronDownIcon
                width={12}
                height={12}
                strokeWidth={2}
                className={cn(
                  'chevron absolute text-ink-3 transition-[opacity,transform] duration-150 group-hover/row:opacity-100',
                  open ? 'chevron--open opacity-100' : 'opacity-0',
                )}
                style={{ transform: open ? 'rotate(0deg)' : 'rotate(-90deg)' }}
              />
            ) : null}
          </span>
        )}
        <span
          className={cn(
            'activity__name shrink-0 leading-4',
            item.status === 'error'
              ? 'font-medium text-red'
              : running
                ? 'font-medium text-ink'
                : timeline
                  ? 'text-ink-3'
                  : 'font-medium text-ink-2',
          )}
        >
          {command ? commandVerb : name}
        </span>
        {chipText ? (
          <span
            className={cn(
              'activity__detail inline-flex min-w-0 max-w-full items-center rounded-md font-mono text-caption leading-none',
              timeline
                ? 'h-[22px] border border-line/75 bg-field/65 px-2 text-ink/90 dark:bg-surface/75'
                : 'h-5 border border-line/65 bg-field/60 px-1.5 text-ink-2',
            )}
          >
            <span className="min-w-0 truncate">{chipText}</span>
          </span>
        ) : null}
        {timeline && running ? (
          <TimelineEllipsis />
        ) : timeline && expandable ? (
          <ChevronRightIcon
            width={13}
            height={13}
            strokeWidth={1.75}
            className={cn(
              'chevron ml-auto shrink-0 text-ink-3 transition-[opacity,transform] duration-150',
              open ? 'chevron--open rotate-90 opacity-100' : 'opacity-0 group-hover/row:opacity-100 [@media(hover:none)]:opacity-60',
            )}
          />
        ) : null}
      </button>
      <CollapsibleDrawer open={Boolean(open && item.output)}>
        {open && item.output ? (
          <pre
            className={cn(
              'activity__output terminal-surface m-0 mt-1 mb-1.5 max-h-60 overflow-auto rounded-lg bg-inset/90 px-3 py-2 whitespace-pre-wrap text-ink-2 ring-1 ring-inset ring-line/55 [overflow-wrap:anywhere]',
              timeline ? 'ml-[30px] mr-2' : 'ml-2',
            )}
          >
            {item.output}
          </pre>
        ) : null}
      </CollapsibleDrawer>
    </div>
  );
}

export function GenericToolIcon({ tool }: { tool: string }) {
  if (tool === 'slash') return <SlashIcon className="size-3.5" />;
  if (tool === 'ask_user_question') return <QuestionIcon className="size-3.5" />;
  if (tool === 'exit_plan_mode') return <PlanIcon className="size-3.5" />;
  if (tool.startsWith('web_')) return <GlobeIcon className="size-3.5" />;
  return <ToolIcon className="size-3.5" />;
}

/** 文件编辑行：独立行带文件编辑图标；进入轨迹时间轴后切换为极简点状态行。 */
export function EditRow({ item, timeline = false }: { item: Of<'activity'>; timeline?: boolean }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const running = item.status === 'running';
  const verb = running ? t('edit.running') : item.status === 'error' ? t('edit.failed') : item.created ? t('edit.created') : t('edit.done');
  const diff = item.diff;
  const expandable = !diff && Boolean(item.output);
  const opening = useDiffOpening(diff);
  const active = opening || running;
  const onClick = () => (diff ? openDiff(diff) : item.output ? setOpen(!open) : undefined);
  return (
    <div className={cn('activity activity--edit relative text-body-sm', !timeline && '-my-1.5', `activity--${item.status}`)}>
      <button
        type="button"
        className={cn(
          'activity__row group/row relative flex h-row min-w-0 items-center text-left transition-colors duration-100 disabled:cursor-default disabled:hover:bg-transparent',
          timeline
            ? cn(
                'timeline-row w-full gap-2.5 rounded-lg pl-[30px] pr-2.5 hover:bg-hover/65',
                active && 'timeline-row--active',
              )
            : '-mx-1 w-[calc(100%+0.5rem)] gap-2 rounded-md px-1 hover:bg-hover/60',
        )}
        disabled={!diff && !item.output}
        aria-expanded={expandable ? open : undefined}
        onClick={onClick}
        title={diff ? t('edit.view', item.label) : item.label}
      >
        {timeline ? (
          <TimelineNode kind="edit" status={opening ? 'running' : item.status} />
        ) : (
          <span className="relative flex size-4 shrink-0 items-center justify-center">
            <StatusIcon status={opening ? 'running' : item.status} icon={<FileEditIcon className="size-3.5" />} expandable={expandable} />
            {expandable ? (
              <ChevronDownIcon
                width={12}
                height={12}
                strokeWidth={2}
                className={cn(
                  'chevron absolute text-ink-3 transition-[opacity,transform] duration-150 group-hover/row:opacity-100',
                  open ? 'chevron--open opacity-100' : 'opacity-0',
                )}
                style={{ transform: open ? 'rotate(0deg)' : 'rotate(-90deg)' }}
              />
            ) : null}
          </span>
        )}
        <span
          className={cn(
            'activity__name shrink-0 leading-4',
            item.status === 'error'
              ? 'font-medium text-red'
              : active
                ? 'font-medium text-ink'
                : timeline
                  ? 'text-ink-3'
                  : 'font-medium text-ink-2',
          )}
        >
          {verb}
        </span>
        <FilePath
          path={item.label}
          className={cn(
            'activity__detail activity__file inline-flex min-w-0 items-center rounded-md font-mono text-caption leading-none transition-colors',
            timeline
              ? cn(
                  'h-[22px] border border-line/75 bg-field/65 px-2 dark:bg-surface/75',
                  diff ? 'activity__file--link text-ink group-hover/row:border-line-strong group-hover/row:bg-hover' : 'text-ink/90',
                )
              : cn(
                  'h-5 border border-line/65 bg-field/60 px-1.5',
                  diff ? 'activity__file--link text-ink group-hover/row:bg-hover' : 'text-ink-2',
                ),
          )}
        />
        {item.stats ? <Stats stats={item.stats} /> : null}
        {timeline && active ? (
          <TimelineEllipsis />
        ) : timeline && expandable ? (
          <ChevronRightIcon
            width={13}
            height={13}
            strokeWidth={1.75}
            className={cn(
              'chevron ml-auto shrink-0 text-ink-3 transition-[opacity,transform] duration-150',
              open ? 'chevron--open rotate-90 opacity-100' : 'opacity-0 group-hover/row:opacity-100 [@media(hover:none)]:opacity-60',
            )}
          />
        ) : null}
      </button>
      <CollapsibleDrawer open={Boolean(open && item.output)}>
        {open && item.output ? (
          <pre
            className={cn(
              'activity__output terminal-surface m-0 mt-1 mb-1.5 max-h-60 overflow-auto rounded-lg bg-inset/90 px-3 py-2 whitespace-pre-wrap text-ink-2 ring-1 ring-inset ring-line/55 [overflow-wrap:anywhere]',
              timeline ? 'ml-[30px] mr-2' : 'ml-2',
            )}
          >
            {item.output}
          </pre>
        ) : null}
      </CollapsibleDrawer>
    </div>
  );
}

export function ExploreRow({ item, timeline = false }: { item: Of<'explore'>; timeline?: boolean }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const running = item.status === 'running';
  return (
    <div className={cn('activity relative text-body-sm', !timeline && '-my-1.5', `activity--${item.status}`)}>
      <button
        type="button"
        className={cn(
          'activity__row group/row relative flex h-row min-w-0 items-center text-left transition-colors duration-100',
          timeline
            ? cn(
                'timeline-row w-full gap-2.5 rounded-lg pl-[30px] pr-2.5 hover:bg-hover/65',
                running && 'timeline-row--active',
              )
            : '-mx-1 w-[calc(100%+0.5rem)] gap-2 rounded-md px-1 hover:bg-hover/60',
        )}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {timeline ? (
          <TimelineNode kind="explore" status={item.status} />
        ) : (
          <span className="relative flex size-4 shrink-0 items-center justify-center">
            <StatusIcon status={item.status} icon={<SearchIcon className="size-3.5" />} expandable />
            <ChevronDownIcon
              width={12}
              height={12}
              strokeWidth={2}
              className={cn(
                'chevron absolute text-ink-3 transition-[opacity,transform] duration-150 group-hover/row:opacity-100',
                open ? 'chevron--open opacity-100' : 'opacity-0',
              )}
              style={{ transform: open ? 'rotate(0deg)' : 'rotate(-90deg)' }}
            />
          </span>
        )}
        <span
          className={cn(
            'activity__name shrink-0 leading-4',
            item.status === 'error'
              ? 'font-medium text-red'
              : running
                ? 'font-medium text-ink'
                : timeline
                  ? 'text-ink-3'
                  : 'font-medium text-ink-2',
          )}
        >
          {running ? t('explore.running') : t('explore.done')}
        </span>
        <span
          className={cn(
            'activity__detail activity__detail--plain min-w-0 truncate',
            timeline ? 'text-ink' : 'text-ink-2',
          )}
        >
          {item.summary}
        </span>
        {timeline && running ? (
          <TimelineEllipsis />
        ) : timeline ? (
          <ChevronRightIcon
            width={13}
            height={13}
            strokeWidth={1.75}
            className={cn(
              'chevron ml-auto shrink-0 text-ink-3 transition-[opacity,transform] duration-150',
              open ? 'chevron--open rotate-90 opacity-100' : 'opacity-0 group-hover/row:opacity-100 [@media(hover:none)]:opacity-60',
            )}
          />
        ) : null}
      </button>
      <CollapsibleDrawer open={open}>
        {open ? (
          <ul
            className={cn(
              'mt-0.5 mb-1.5 flex list-none flex-col gap-0.5 border-l border-line/60 py-0.5 pl-3 text-body-sm text-ink-2',
              timeline ? 'ml-[30px] mr-2' : 'ml-2',
            )}
          >
            {item.entries.map((entry) => {
              const { name, detail } = splitLabel(entry.label);
              const path = entry.path;
              return (
                <li key={entry.id} className={cn('explore__entry flex min-w-0 items-center gap-1.5 leading-[1.6]', `explore__entry--${entry.status}`)}>
                  <span className={cn('shrink-0 font-medium', entry.status === 'error' ? 'text-red' : 'text-ink')}>{name}</span>
                  {path ? (
                    <span className="inline-flex min-w-0 items-center gap-1">
                      <button
                        type="button"
                        className="min-w-0 truncate font-mono text-caption text-accent-ink hover:underline"
                        title={t('file.open', path)}
                        onClick={() => postToHost({ type: 'openFile', payload: { path } })}
                      >
                        {detail || path}
                      </button>
                      {isMarkdownPath(path) ? (
                        <button
                          type="button"
                          className="inline-flex size-4 shrink-0 items-center justify-center rounded-tight text-ink-3 transition-colors duration-100 hover:bg-hover-2 hover:text-accent-ink"
                          title={t('markdown.preview', path)}
                          aria-label={t('markdown.preview', path)}
                          onClick={() => requestMarkdownPreview(path)}
                        >
                          <EyeIcon className="size-3" />
                        </button>
                      ) : null}
                    </span>
                  ) : (
                    <span className="min-w-0 truncate font-mono text-caption text-ink-2">{detail}</span>
                  )}
                  {entry.status === 'error' ? <ErrorIcon className="size-3.5 shrink-0 text-red" /> : null}
                </li>
              );
            })}
          </ul>
        ) : null}
      </CollapsibleDrawer>
    </div>
  );
}
