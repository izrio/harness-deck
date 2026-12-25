/**
 * 输入框上方的状态栏（Beautiful UI TaskRows 风格）：
 * 待办、本会话改动、未保存文件合在一张紧凑卡片里，待办/改动列表作为浮层向上展开。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { setRightPanelOpen, useView } from '../store.ts';
import { loadState, postToHost, saveState } from '../vscode.ts';
import {
  canBackendCompact,
  HIGH_CONTEXT_RESET_THRESHOLD,
  HIGH_CONTEXT_WARN_THRESHOLD,
} from '../lib/contextCompact.ts';
import { cn } from '../lib/utils.ts';
import { GlideMenu, LoaderGrid, Shimmer, TaskRows, ValuePill } from './beautifului/index.ts';
import { ChangedFileButton, Stats } from './Items.tsx';
import {
  AgentIcon,
  ChecklistIcon,
  ChevronRightIcon,
  CloseIcon,
  CollapseAllIcon,
  DiffIcon,
  SaveIcon,
  TargetIcon,
  WorkflowIcon,
} from './icons.tsx';
import { matchParentSubSessions, SubSessionBoard } from './SubSessionBoard.tsx';
import { PortsPopover } from './PortsPopover.tsx';
import { useT } from '../i18n.ts';

type Panel = 'todos' | 'changes' | 'subSessions';

export function StatusDock() {
  const todos = useView((s) => s.session.todos);
  const goal = useView((s) => s.session.goal);
  const running = useView((s) => s.session.running);
  const compacting = useView((s) => s.session.compacting === true);
  const contextUsage = useView((s) => s.session.contextUsage);
  const changes = useView((s) => s.session.changes);
  const sessionId = useView((s) => s.session.id);
  const sessionKey = useView((s) => s.sessionKey);
  const subagentOf = useView((s) => s.session.subagentOf);
  const activeBackendId = useView((s) => s.backends.active);
  const activeBackend = useView((s) => s.backends.items.find((b) => b.id === s.backends.active));
  const commands = useView((s) => s.commands);
  const clientSurface = useView((s) => s.clientSurface);
  const clientScope = useView((s) => s.clientScope);
  const remoteReadOnly = clientSurface === 'mobile-web' && clientScope === 'read-only';
  const activeTabKey = useView((s) => s.tabs.active);
  const allSubSessions = useView((s) => s.subSessions.items);
  const focusedSubSessionId = useView((s) => s.focusedSubSessionId);
  const dirtyFiles = useView((s) => s.workspace.dirtyFiles);
  const hasPorts = useView((s) => s.ports.items.length > 0);
  const [open, setOpen] = useState<Panel | undefined>(() => loadState().dockOpen ?? (loadState().changesOpen ? 'changes' : undefined));
  const [dismissed, setDismissed] = useState(() => loadState().changesDismissed);
  const [compactDismissedKey, setCompactDismissedKey] = useState<string | undefined>(undefined);
  const dockRef = useRef<HTMLElement>(null);
  const t = useT();

  const canCompact = canBackendCompact(activeBackend, commands);
  const compactReminderKey = `${activeBackendId}:${sessionId ?? sessionKey}`;
  useEffect(() => {
    if (
      compactDismissedKey === compactReminderKey &&
      (contextUsage === undefined || contextUsage < HIGH_CONTEXT_RESET_THRESHOLD)
    ) {
      setCompactDismissedKey(undefined);
    }
  }, [compactDismissedKey, compactReminderKey, contextUsage]);

  const showHighContextBanner =
    canCompact &&
    Boolean(sessionId) &&
    !running &&
    !compacting &&
    !remoteReadOnly &&
    !subagentOf &&
    contextUsage !== undefined &&
    contextUsage >= HIGH_CONTEXT_WARN_THRESHOLD &&
    compactDismissedKey !== compactReminderKey;
  const highContextPercent = contextUsage !== undefined ? Math.round(contextUsage * 100) : 0;

  const signature = changes?.files.length ? `${sessionKey}|${changes.files.length}|${changes.additions}|${changes.deletions}` : undefined;
  const shownChanges = changes && signature && dismissed !== signature ? changes : undefined;
  const done = todos?.filter((todo) => todo.status === 'completed').length ?? 0;
  const allTodosCompleted = Boolean(todos?.length && done === todos.length);
  const shownTodos = todos?.length && !allTodosCompleted ? todos : undefined;
  const hasTodos = Boolean(shownTodos);
  const sessionSubSessions = matchParentSubSessions(allSubSessions, {
    backendId: activeBackendId,
    sessionId,
    tabKey: activeTabKey,
  });
  const activeSubSessions = sessionSubSessions.filter((s) => s.status === 'running' || s.status === 'queued');
  const activeParentKey =
    sessionId && activeBackendId
      ? `${activeBackendId}:${sessionId}`
      : activeTabKey
        ? `tab:${activeTabKey}`
        : sessionSubSessions[0]?.parentKey;
  const hasSubSessions = sessionSubSessions.length > 0;
  const panel =
    open === 'todos' && hasTodos
      ? 'todos'
      : open === 'changes' && shownChanges
        ? 'changes'
        : open === 'subSessions' && hasSubSessions
          ? 'subSessions'
          : undefined;

  const close = useCallback(() => {
    setOpen(undefined);
    saveState({ dockOpen: undefined });
  }, []);

  useEffect(() => {
    if (allTodosCompleted && open === 'todos') {
      close();
    }
  }, [allTodosCompleted, open, close]);

  useEffect(() => {
    if (!focusedSubSessionId) return;
    if (sessionSubSessions.some((s) => s.id === focusedSubSessionId)) {
      setOpen('subSessions');
      saveState({ dockOpen: 'subSessions' });
    }
  }, [focusedSubSessionId, sessionSubSessions]);

  useEffect(() => {
    if (!panel) return;
    const onPointerDown = (event: PointerEvent) => {
      if (dockRef.current && !dockRef.current.contains(event.target as Node)) close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) close();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [panel, close]);

  const hasDockBody =
    hasTodos || Boolean(shownChanges) || hasSubSessions || dirtyFiles > 0 || showHighContextBanner || compacting;
  const hasAnySection = hasDockBody || Boolean(goal);
  if (!hasAnySection && !hasPorts) return null;

  const toggle = (target: Panel) => {
    const next = open === target ? undefined : target;
    setOpen(next);
    saveState({ dockOpen: next });
  };
  const dismissChanges = () => {
    setDismissed(signature);
    saveState({ changesDismissed: signature });
  };
  const current = shownTodos?.find((todo) => todo.status === 'in_progress') ?? shownTodos?.find((todo) => todo.status === 'pending');

  return (
    <section
      ref={dockRef}
      className={cn(
        'dock relative mb-1.5 w-full text-body-sm max-md:mb-1',
        !hasAnySection && hasPorts && 'sm:hidden',
      )}
      aria-label={t('dock.label')}
      data-testid="dock"
    >
      {panel === 'todos' && shownTodos ? (
        <div
          id="dock-panel"
          className="dock__panel dropdown-glass animate-pop-in absolute inset-x-0 bottom-[calc(100%+6px)] z-15 overflow-hidden rounded-xl border p-0 text-ink"
          style={{ transformOrigin: 'bottom center' }}
        >
          <ScrollArea className="max-h-[min(40vh,260px)]">
            <div className="p-1.5">
              <TaskRows
                items={shownTodos}
                active={running}
                labels={{
                  completed: t('todo.completed'),
                  inProgress: t('todo.inProgress'),
                  pending: t('todo.pending'),
                }}
              />
            </div>
          </ScrollArea>
        </div>
      ) : null}

      {panel === 'changes' && shownChanges ? (
        <div
          id="dock-panel"
          className="dock__panel dropdown-glass animate-pop-in absolute inset-x-0 bottom-[calc(100%+6px)] z-15 overflow-hidden rounded-xl border p-0 text-ink"
          style={{ transformOrigin: 'bottom center' }}
        >
          <ScrollArea className="max-h-[min(40vh,260px)]">
            <div className="p-1.5">
              <GlideMenu highlightClassName="inset-x-0 rounded-chip bg-hover">
                <ul className="session-changes__list m-0 flex list-none flex-col gap-0.5 p-0" aria-label={t('sessionChanges.label')}>
                  {shownChanges.files.map((file) => (
                    <li key={file.path}>
                      <ChangedFileButton
                        file={file}
                        className="session-changes__file relative z-10 flex h-ctl-sm w-full items-center gap-2 rounded-chip px-2.5 text-left leading-4 transition-colors duration-100"
                      />
                    </li>
                  ))}
                </ul>
              </GlideMenu>
            </div>
          </ScrollArea>
        </div>
      ) : null}

      {panel === 'subSessions' && hasSubSessions ? (
        <div
          id="dock-panel"
          className="dock__panel dropdown-glass animate-pop-in absolute inset-x-0 bottom-[calc(100%+6px)] z-15 overflow-hidden rounded-xl border p-0 text-ink"
          style={{ transformOrigin: 'bottom center' }}
        >
          <ScrollArea className="max-h-[min(50vh,360px)]">
            <SubSessionBoard items={sessionSubSessions} parentKey={activeParentKey} />
          </ScrollArea>
        </div>
      ) : null}

      <div className="dock__card surface-glass overflow-hidden rounded-xl border border-black/8 shadow-[var(--shadow-composer)] dark:border-white/[0.06]">
        {goal ? (
          <div
            className={cn(
              'status-strip__goal primitive-card-bar flex w-full min-w-0 items-center gap-2 border-b border-line bg-inset/60 text-left text-ink-2',
              `status-strip__goal--${goal.phase}`,
            )}
            title={goal.blockedReason ?? goal.objective}
          >
            <TargetIcon className="size-3.5 shrink-0 text-ink-3" />
            <span className="status-strip__label shrink-0 font-medium text-ink">{t('goal.label')}</span>
            <span className="status-strip__text min-w-0 flex-1 truncate">{goal.objective}</span>
            <ValuePill tone={goal.phase === 'blocked' ? 'red' : 'neutral'} className="status-strip__meta ml-auto shrink-0">
              {goal.maxRounds ? t('goal.round', goal.round, goal.maxRounds) : ''}
              {t(`goal.${goal.phase}`)}
            </ValuePill>
          </div>
        ) : null}

        {hasDockBody ? (
          <div className="dock__bar flex flex-col items-stretch divide-y divide-line">
            {compacting ? (
              <div className="p-1" data-testid="context-compacting-strip">
                <div className="flex h-row w-full min-w-0 items-center gap-2 rounded-control px-2 text-body-sm text-ink-2">
                  <LoaderGrid size="sm" className="shrink-0 text-accent-ink" />
                  <Shimmer className="min-w-0 flex-1 truncate">{t('context.compact.running')}</Shimmer>
                </div>
              </div>
            ) : showHighContextBanner ? (
              <div className="p-1" data-testid="context-high-watermark-banner">
                <div className="flex min-h-row w-full min-w-0 flex-wrap items-center gap-1.5 rounded-control bg-orange-tint/60 px-2 py-1 text-caption">
                  <span
                    aria-hidden="true"
                    className={cn(
                      'size-2 shrink-0 rounded-full',
                      highContextPercent >= 90 ? 'bg-red' : 'bg-orange',
                    )}
                  />
                  <span
                    className={cn(
                      'min-w-0 flex-1 truncate font-medium',
                      highContextPercent >= 90 ? 'text-red' : 'text-orange',
                    )}
                  >
                    {t('context.compact.highBanner', highContextPercent)}
                  </span>
                  <div className="ml-auto flex shrink-0 items-center gap-1">
                    <Button
                      type="button"
                      size="xs"
                      variant="secondary"
                      data-testid="context-high-watermark-compact-btn"
                      className="gap-1"
                      onClick={() => postToHost({ type: 'compactSession', payload: {} })}
                    >
                      <CollapseAllIcon className="size-3" />
                      <span>{t('context.compact.action')}</span>
                    </Button>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      data-testid="context-high-watermark-dismiss-btn"
                      aria-label={t('context.compact.dismiss')}
                      title={t('context.compact.dismiss')}
                      className="text-ink-3 hover:text-ink"
                      onClick={() => setCompactDismissedKey(compactReminderKey)}
                    >
                      <CloseIcon className="size-3" />
                    </Button>
                  </div>
                </div>
              </div>
            ) : null}
            {hasSubSessions ? (
              <div className="p-1">
                <div className="dock__group flex h-row w-full min-w-0 items-center gap-0.5 rounded-control pr-0.5 transition-colors duration-100 hover:bg-hover">
                  <button
                    type="button"
                    className="dock__seg dock__seg--subsessions flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-control px-2 text-left leading-4 text-ink"
                    aria-expanded={panel === 'subSessions'}
                    {...(panel === 'subSessions' ? { 'aria-controls': 'dock-panel' } : {})}
                    onClick={() => toggle('subSessions')}
                    data-testid="subsession-dock-toggle"
                  >
                    <ChevronRightIcon
                      className={cn(
                        'chevron size-3.5 shrink-0 text-ink-3 transition-transform duration-200',
                        panel === 'subSessions' && 'chevron--open rotate-90',
                      )}
                    />
                    {activeSubSessions.length > 0 ? (
                      <LoaderGrid size="sm" className="shrink-0 text-accent-ink" />
                    ) : (
                      <AgentIcon className="size-3.5 shrink-0 text-ink-2" />
                    )}
                    <span className="status-strip__label shrink-0 leading-4 font-medium text-ink">
                      {t('subsession.dockTitle')}
                    </span>
                    {activeSubSessions.length > 0 ? (
                      <span className="dock__seg-text min-w-0 flex-1 truncate leading-4 text-ink-2">
                        <Shimmer className="max-w-full truncate align-bottom">
                          {activeSubSessions[0]!.title}
                        </Shimmer>
                      </span>
                    ) : (
                      <span className="dock__spacer flex-1" />
                    )}
                    <ValuePill
                      tone={activeSubSessions.length > 0 ? 'accent' : 'neutral'}
                      className="text-caption tabular-nums"
                    >
                      {activeSubSessions.length > 0
                        ? t('subsession.dockRunning', activeSubSessions.length)
                        : sessionSubSessions.length}
                    </ValuePill>
                  </button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    data-testid="subsession-dock-open-canvas"
                    title={t('subsession.openCanvas')}
                    aria-label={t('subsession.openCanvas')}
                    className="shrink-0 gap-1 px-1.5 text-ink-2 hover:text-ink"
                    onClick={() => setRightPanelOpen(true, 'canvas')}
                  >
                    <WorkflowIcon className="size-3 text-accent-ink" />
                    <span>{t('subsession.openCanvasShort')}</span>
                  </Button>
                </div>
              </div>
            ) : null}
            {shownTodos ? (
              <div className="p-1">
                <button
                  type="button"
                  className="dock__seg dock__seg--todos todo-card__header flex h-row w-full min-w-0 items-center gap-1.5 rounded-control px-2 text-left leading-4 text-ink transition-colors duration-100 hover:bg-hover"
                  aria-expanded={panel === 'todos'}
                  {...(panel === 'todos' ? { 'aria-controls': 'dock-panel' } : {})}
                  onClick={() => toggle('todos')}
                  data-testid="status-strip"
                >
                  <ChevronRightIcon className={cn('chevron size-3.5 shrink-0 text-ink-3 transition-transform duration-200', panel === 'todos' && 'chevron--open rotate-90')} />
                  <ChecklistIcon className="todo-card__icon size-3.5 shrink-0 text-ink-2" />
                  <span className="status-strip__label shrink-0 leading-4 font-medium text-ink">{t('todo.title')}</span>
                  {panel !== 'todos' && current ? (
                    <span className="dock__seg-text min-w-0 flex-1 truncate leading-4 text-ink-2">
                      {current.status === 'in_progress' && running ? (
                        <Shimmer className="max-w-full truncate align-bottom">{current.content}</Shimmer>
                      ) : (
                        current.content
                      )}
                    </span>
                  ) : (
                    <span className="dock__spacer flex-1" />
                  )}
                  <ValuePill tone="neutral" className="todo-card__count text-caption tabular-nums">
                    {done}/{shownTodos.length}
                  </ValuePill>
                </button>
              </div>
            ) : null}

            {shownChanges ? (
              <div className="p-1">
                <span
                  className="dock__group flex h-row w-full min-w-0 items-center gap-0.5 rounded-control pr-0.5 transition-colors duration-100 hover:bg-hover"
                  data-testid="session-changes"
                >
                  <button
                    type="button"
                    className="dock__seg session-changes__toggle flex h-full min-w-0 flex-1 items-center gap-1.5 px-2 text-left leading-4 text-ink"
                    aria-expanded={panel === 'changes'}
                    {...(panel === 'changes' ? { 'aria-controls': 'dock-panel' } : {})}
                    onClick={() => toggle('changes')}
                    title={panel === 'changes' ? t('sessionChanges.collapse') : t('sessionChanges.expand')}
                  >
                    <ChevronRightIcon className={cn('chevron size-3.5 shrink-0 text-ink-3 transition-transform duration-200', panel === 'changes' && 'chevron--open rotate-90')} />
                    <DiffIcon className="size-3.5 shrink-0 text-ink-3" />
                    <span className="dock__seg-label whitespace-nowrap leading-4 font-medium">{t('dock.changes', shownChanges.files.length)}</span>
                    <Stats stats={shownChanges} />
                  </button>
                  <button
                    type="button"
                    className="inline-flex size-6 shrink-0 items-center justify-center rounded-chip text-ink-3 transition-colors duration-100 hover:text-ink"
                    onClick={dismissChanges}
                    aria-label={t('sessionChanges.hide')}
                    title={t('sessionChanges.hide')}
                  >
                    <CloseIcon className="size-3" />
                  </button>
                </span>
              </div>
            ) : null}

            {dirtyFiles > 0 ? (
              <div className="flex justify-end p-1">
                <span className="dock__group dock__group--dirty inline-flex h-row shrink-0 items-center gap-1.5 rounded-control bg-orange-tint px-2 text-orange" title={t('dock.dirtyTitle', dirtyFiles)} data-testid="dirty-strip">
                  <SaveIcon className="dirty-strip__icon size-3.5 shrink-0" />
                  <span className="dock__seg-label whitespace-nowrap">{t('dock.dirty', dirtyFiles)}</span>
                  <span className="sr-only">{t('dock.dirtyTitle', dirtyFiles)}</span>
                  <button type="button" className="link-button font-medium text-ink hover:underline" onClick={() => postToHost({ type: 'saveAll', payload: {} })}>
                    {t('dirty.saveAll')}
                  </button>
                </span>
              </div>
            ) : null}
          </div>
        ) : null}

        {hasPorts ? (
          <div
            className={cn(
              'flex items-center justify-between gap-2 p-1 sm:hidden',
              hasAnySection && 'border-t border-line',
            )}
            data-testid="dock-ports-row"
          >
            <PortsPopover compact />
          </div>
        ) : null}
      </div>
    </section>
  );
}
