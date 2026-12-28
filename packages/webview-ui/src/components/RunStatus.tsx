/**
 * 运行状态（Beautiful UI Loading State Orbit 模式 + 等宽计时器）。
 */
import { memo, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { Item } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Textarea } from '@/components/ui/textarea';
import { copyTextToClipboard } from '../lib/clipboard.ts';
import { requestPrefill, useView } from '../store.ts';
import { formatMobileQuote } from './MobileSelectionBar.tsx';
import { cn } from '../lib/utils.ts';
import { GlideMenu, LoadingState } from './beautifului/index.ts';
import { BackendLogo } from './BackendLogo.tsx';
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CheckIcon,
  CopyIcon,
  GitForkIcon,
  MoreIcon,
  QuoteIcon,
  SendIcon,
  UndoIcon,
} from './icons.tsx';
import { useT, type Translate } from '../i18n.ts';
import { postToHost } from '../vscode.ts';

/** 「12 秒」「1 分 23 秒」「1 小时 2 分」。 */
export function formatDuration(ms: number, t: Translate): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return t('duration.seconds', seconds);
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return t('duration.minutes', minutes, seconds % 60);
  return t('duration.hours', Math.floor(minutes / 60), minutes % 60);
}

/** 正在做的事：从尾部倒序扫描最后一个非排队条目。 */
function activityOf(items: readonly Item[], waiting: boolean, t: Translate): string {
  if (waiting) return t('run.waiting');
  let last: Item | undefined;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]!;
    if (!(item.kind === 'user' && item.pending === 'queued')) {
      last = item;
      break;
    }
  }
  if (last?.kind === 'assistant' && last.streaming) return last.markdown ? t('run.replying') : t('run.thinking');
  if (last?.kind === 'activity' && last.status === 'running') {
    if (last.variant === 'command') return t('run.command');
    if (last.variant === 'edit') return t('run.editing', last.label);
    return t('run.tool', last.label.split('  ', 1)[0] ?? last.tool);
  }
  if (last?.kind === 'explore' && last.status === 'running') return t('run.exploring');
  return t('run.thinking');
}

function RunStatusActive() {
  const since = useView((s) => s.session.runningSince);
  const sessionKey = useView((s) => s.sessionKey);
  const items = useView((s) => s.items);
  const waiting = useView((s) => s.interactions.length > 0);
  const t = useT();
  const [now, setNow] = useState(() => Date.now());
  const [seenAt, setSeenAt] = useState<number>(() => Date.now());

  useEffect(() => {
    const started = Date.now();
    setSeenAt(started);
    setNow(started);
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [sessionKey]);

  const start = since ?? seenAt;
  const label = activityOf(items, waiting, t);
  const elapsed = formatDuration(now - start, t);
  if (waiting) {
    return (
      <div
        className="run-status run-status--waiting animate-fade-up flex w-fit max-w-full items-center gap-2.5 self-start py-0.5 text-body text-orange"
        role="status"
        aria-label={t('thread.busy')}
        data-testid="run-status"
      >
        <span className="run-status__icon inline-flex size-4 shrink-0 items-center justify-center">
          <span className="dot dot--attention inline-block size-2 rounded-full bg-orange" />
        </span>
        <span className="run-status__label min-w-0 truncate leading-5 font-medium">{label}</span>
        <span className="run-status__time shrink-0 text-body-sm leading-5 text-ink-3 tabular-nums">{elapsed}</span>
      </div>
    );
  }
  return (
    <LoadingState
      variant="Orbit"
      label={label}
      elapsed={elapsed}
      className="run-status animate-fade-up self-start py-0.5"
      role="status"
      aria-label={t('thread.busy')}
      data-testid="run-status"
    />
  );
}

export function RunStatus() {
  const running = useView((s) => s.session.running);
  if (!running) return null;
  return <RunStatusActive />;
}

export function IconAction({ label, title, onClick, children }: { label: string; title?: string; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      className="msg-action flex size-6 items-center justify-center rounded-chip text-ink-3 transition-colors duration-100 hover:bg-hover-2 hover:text-ink-2"
      aria-label={label}
      title={title ?? label}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

/** 对齐 Beautiful UI StreamingText 底部操作图标行。 */
export function AssistantActions({ text, inline = false }: { text: string; inline?: boolean }) {
  const t = useT();
  const remoteReadOnly = useView((s) => s.clientSurface === 'mobile-web' && s.clientScope === 'read-only');
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timerRef.current), []);
  return (
    <div className={cn('flex items-center gap-0.5', !inline && 'mt-1.5')}>
      <IconAction
        label={copied ? t('assistant.copied') : t('assistant.copy')}
        onClick={() =>
          void copyTextToClipboard(text).then((ok) => {
            if (!ok) return;
            setCopied(true);
            clearTimeout(timerRef.current);
            timerRef.current = setTimeout(() => setCopied(false), 1_200);
          })
        }
      >
        {copied ? <CheckIcon className="size-3.5 text-green" /> : <CopyIcon className="size-3.5" />}
      </IconAction>
      {!remoteReadOnly ? (
        <IconAction
          label={t('mobile.assistant.quote')}
          onClick={() => {
            const quoted = formatMobileQuote(text);
            if (quoted) requestPrefill(quoted, 'append');
          }}
        >
          <QuoteIcon className="size-3.5" />
        </IconAction>
      ) : null}
    </div>
  );
}

/** 一轮结束时的精简操作行（高频纯图标 + 低频收进 `···` 菜单 + 极简耗时）。 */
export const TurnDone = memo(function TurnDone({
  item,
  copyText,
  turnSeq,
  canRollback = false,
  hasCheckpoint = false,
  canFork = false,
  isLatest = true,
}: {
  item: Extract<Item, { kind: 'turnDone' }>;
  copyText?: string;
  turnSeq?: number;
  canRollback?: boolean;
  hasCheckpoint?: boolean;
  canFork?: boolean;
  isLatest?: boolean;
}) {
  const t = useT();
  const clientSurface = useView((s) => s.clientSurface);
  const remoteReadOnly = useView((s) => s.clientSurface === 'mobile-web' && s.clientScope === 'read-only');
  const backends = useView((s) => s.backends);
  const [rollbackConfirmOpen, setRollbackConfirmOpen] = useState(false);
  const [checkpointConfirmOpen, setCheckpointConfirmOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuView, setMenuView] = useState<'actions' | 'handoff'>('actions');
  const [handoffTarget, setHandoffTarget] = useState<string>(() => {
    const other = backends.items.find((b) => b.id !== backends.active);
    return other?.id ?? backends.active;
  });
  const [handoffNote, setHandoffNote] = useState('');
  const handoffNoteId = useId();
  const hasActions = copyText !== undefined;
  const showRollback = canRollback && !remoteReadOnly;
  const showCheckpoint = hasCheckpoint && turnSeq !== undefined && !remoteReadOnly;
  const showFork = canFork && turnSeq !== undefined && !remoteReadOnly;
  const showHandoff = showFork && backends.items.length > 1;
  const hasMoreMenu = showRollback || showCheckpoint || showFork;

  const durationText = formatDuration(item.durationMs, t);
  const summaryTitle = [
    turnSeq !== undefined ? t('run.turn', turnSeq) : undefined,
    item.completed ? t('run.done', durationText) : t('run.took', durationText),
  ]
    .filter(Boolean)
    .join(' · ');

  const openHandoffView = () => {
    const other = backends.items.find((b) => b.id !== backends.active);
    if (other && (!handoffTarget || handoffTarget === backends.active)) {
      setHandoffTarget(other.id);
    }
    setMenuView('handoff');
  };

  const closeMenu = () => {
    setMenuOpen(false);
    setMenuView('actions');
  };

  const submitHandoff = (mode: 'prefill' | 'send') => {
    if (turnSeq === undefined || !handoffTarget) return;
    postToHost({
      type: 'forkSessionAtTurn',
      payload: {
        turnSeq,
        targetBackendId: handoffTarget,
        mode,
        ...(handoffNote.trim() ? { note: handoffNote.trim() } : {}),
      },
    });
    closeMenu();
    setHandoffNote('');
  };

  return (
    <div
      className={cn(
        'turn-done flex items-center gap-1 text-caption leading-4 text-ink-4 transition-opacity duration-150',
        hasActions ? '-mt-2' : '-mt-1',
        !isLatest && !menuOpen && 'opacity-50 hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100',
      )}
      data-testid="turn-done"
    >
      {hasActions ? <AssistantActions text={copyText} inline /> : null}
      {hasMoreMenu ? (
        <Popover
          open={menuOpen}
          onOpenChange={(next) => {
            setMenuOpen(next);
            if (!next) setMenuView('actions');
          }}
        >
          <PopoverTrigger asChild>
            <button
              type="button"
              data-testid={turnSeq !== undefined ? `turn-more-${turnSeq}` : 'turn-more'}
              aria-label={t('common.moreActions')}
              title={t('common.moreActions')}
              className={cn(
                'msg-action flex size-6 items-center justify-center rounded-chip text-ink-3 transition-colors duration-100 hover:bg-hover-2 hover:text-ink-2',
                menuOpen && 'bg-hover-2 text-ink',
              )}
            >
              <MoreIcon className="size-3.5" />
            </button>
          </PopoverTrigger>
          <PopoverContent
            align="start"
            sideOffset={6}
            collisionPadding={12}
            data-testid={menuView === 'handoff' ? 'turn-handoff-popover' : 'turn-more-popover'}
            className={cn(
              'overflow-hidden rounded-xl p-0 shadow-overlay',
              menuView === 'handoff' ? 'w-[340px] max-w-[calc(100vw-24px)]' : 'w-52 max-w-[calc(100vw-24px)]',
            )}
          >
            {menuView === 'actions' ? (
              <div className="p-1.5" role="menu">
                <div className="mb-1 flex items-center justify-between gap-2 px-2.5 pt-1 pb-0.5 text-micro text-ink-4">
                  <span className="font-medium tracking-wider uppercase">
                    {turnSeq !== undefined ? t('run.turn', turnSeq) : t('common.moreActions')}
                  </span>
                  <span className="font-mono tabular-nums">{durationText}</span>
                </div>
                <GlideMenu className="flex flex-col gap-0.5" highlightClassName="inset-x-0 rounded-lg bg-hover/85">
                  {showFork && turnSeq !== undefined ? (
                    <button
                      type="button"
                      role="menuitem"
                      data-menu-row
                      data-testid={`turn-fork-${turnSeq}`}
                      title={t('turn.forkTitle', turnSeq)}
                      className="relative z-10 flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-body-sm text-ink-2 transition-colors hover:text-ink"
                      onClick={() => {
                        closeMenu();
                        postToHost({ type: 'forkSessionAtTurn', payload: { turnSeq } });
                      }}
                    >
                      <GitForkIcon className="size-3.5 shrink-0 text-ink-3" />
                      <span className="truncate">{t('turn.fork')}</span>
                    </button>
                  ) : null}
                  {showHandoff && turnSeq !== undefined ? (
                    <button
                      type="button"
                      role="menuitem"
                      data-menu-row
                      data-testid={`turn-handoff-${turnSeq}`}
                      title={t('turn.handoffTitle', turnSeq)}
                      className="relative z-10 flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-body-sm text-ink-2 transition-colors hover:text-ink"
                      onClick={openHandoffView}
                    >
                      <ArrowRightIcon className="size-3.5 shrink-0 text-ink-3" />
                      <span className="min-w-0 flex-1 truncate">{t('turn.handoff')}</span>
                    </button>
                  ) : null}
                  {(showCheckpoint || showRollback) && showFork ? (
                    <div className="my-1 border-t border-line/60" role="separator" />
                  ) : null}
                  {showCheckpoint && turnSeq !== undefined ? (
                    <button
                      type="button"
                      role="menuitem"
                      data-menu-row
                      data-testid={`turn-checkpoint-rollback-${turnSeq}`}
                      title={t('turn.rollbackCheckpointTitle', turnSeq)}
                      className="relative z-10 flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-body-sm text-ink-2 transition-colors hover:text-ink"
                      onClick={() => {
                        closeMenu();
                        setCheckpointConfirmOpen(true);
                      }}
                    >
                      <UndoIcon className="size-3.5 shrink-0 text-orange/85" />
                      <span className="truncate">{t('turn.rollbackCheckpoint')}</span>
                    </button>
                  ) : null}
                  {showRollback ? (
                    <button
                      type="button"
                      role="menuitem"
                      data-menu-row
                      className="relative z-10 flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-body-sm text-ink-2 transition-colors hover:text-ink"
                      onClick={() => {
                        closeMenu();
                        if (clientSurface === 'mobile-web') {
                          setRollbackConfirmOpen(true);
                        } else {
                          postToHost({ type: 'rollbackLastTurn', payload: {} });
                        }
                      }}
                    >
                      <UndoIcon className="size-3.5 shrink-0 text-orange/85" />
                      <span className="truncate">{t('run.rollback')}</span>
                    </button>
                  ) : null}
                </GlideMenu>
              </div>
            ) : (
              <>
                <div className="border-b border-line/60 px-3.5 pt-3 pb-2.5">
                  <div className="flex items-center gap-1.5">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t('plan.back')}
                      onClick={() => setMenuView('actions')}
                      className="-ml-1 text-ink-3 hover:text-ink"
                    >
                      <ArrowLeftIcon className="size-3.5" />
                    </Button>
                    <div className="min-w-0 flex-1 truncate text-body font-semibold leading-5 text-ink">
                      {t('turn.handoffDialogTitle')}
                    </div>
                    {turnSeq !== undefined ? (
                      <span className="shrink-0 rounded-full bg-field px-2 py-0.5 text-micro font-medium leading-4 text-ink-3 tabular-nums">
                        {t('run.turn', turnSeq)}
                      </span>
                    ) : null}
                  </div>
                  {turnSeq !== undefined ? (
                    <p className="mt-1 pl-6 text-caption leading-[18px] text-ink-3">{t('turn.handoffDialogDesc', turnSeq)}</p>
                  ) : null}
                </div>

                <div className="flex flex-col gap-3 px-3.5 py-3">
                  <div className="flex flex-col gap-1.5">
                    <span className="text-micro font-medium tracking-wider uppercase text-ink-4">
                      {t('turn.handoffTargetLabel')}
                    </span>
                    <ScrollArea className="max-h-[188px]" viewportClassName="[&>div]:!min-w-0 [&>div]:w-full">
                      <div
                        role="radiogroup"
                        aria-label={t('turn.handoffTargetLabel')}
                        className="grid grid-cols-2 gap-1.5"
                      >
                        {backends.items.map((b) => {
                          const selected = b.id === handoffTarget;
                          const isCurrent = b.id === backends.active;
                          return (
                            <button
                              key={b.id}
                              type="button"
                              role="radio"
                              aria-checked={selected}
                              data-testid={`turn-handoff-target-${b.id}`}
                              className={cn(
                                'flex h-ctl-sm min-w-0 items-center gap-2 rounded-lg border px-2.5 text-left transition-colors duration-100 outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40',
                                selected
                                  ? 'border-line-strong bg-field/85 font-medium text-ink'
                                  : 'border-line/50 bg-field/30 text-ink-2 hover:border-line hover:bg-hover hover:text-ink',
                                isCurrent && !selected && 'opacity-70',
                              )}
                              onClick={() => setHandoffTarget(b.id)}
                            >
                              <BackendLogo backend={b} size="sm" />
                              <span className="min-w-0 flex-1 truncate text-body-sm leading-4">{b.name}</span>
                              {selected ? (
                                <CheckIcon className="size-3.5 shrink-0 text-ink" strokeWidth={2} />
                              ) : isCurrent ? (
                                <span className="shrink-0 text-micro leading-none text-ink-4">
                                  {t('turn.handoffCurrentTag')}
                                </span>
                              ) : null}
                            </button>
                          );
                        })}
                      </div>
                    </ScrollArea>
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <div className="flex items-baseline justify-between gap-2">
                      <label htmlFor={handoffNoteId} className="text-micro font-medium tracking-wider uppercase text-ink-4">
                        {t('turn.handoffNoteLabel')}
                      </label>
                      <span className="text-micro text-ink-4">{t('turn.handoffOptional')}</span>
                    </div>
                    <Textarea
                      id={handoffNoteId}
                      rows={2}
                      value={handoffNote}
                      onChange={(e) => setHandoffNote(e.target.value)}
                      onKeyDown={(e) => {
                        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          submitHandoff('send');
                        }
                      }}
                      placeholder={t('turn.handoffNotePlaceholder')}
                      aria-label={t('turn.handoffNoteLabel')}
                      data-testid="turn-handoff-note"
                      className="min-h-15 resize-none rounded-lg border-line/65 bg-field/40 px-2.5 py-2 text-body-sm leading-5 placeholder:text-ink-3/75 md:text-body-sm"
                    />
                  </div>
                </div>

                <div className="flex items-center justify-end gap-2 border-t border-line/60 bg-field/20 px-3.5 py-2.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={!handoffTarget}
                    data-testid="turn-handoff-prefill"
                    className="text-body-sm"
                    onClick={() => submitHandoff('prefill')}
                  >
                    {t('turn.handoffPrefill')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    disabled={!handoffTarget}
                    data-testid="turn-handoff-send"
                    className="text-body-sm"
                    onClick={() => submitHandoff('send')}
                  >
                    <SendIcon className="size-3.5" />
                    <span>{t('turn.handoffSend')}</span>
                  </Button>
                </div>
              </>
            )}
          </PopoverContent>
        </Popover>
      ) : null}

      <span
        className="ml-1 inline-flex items-center gap-1 font-mono text-micro leading-4 tabular-nums text-ink-4 select-none"
        title={summaryTitle}
      >
        <span>{durationText}</span>
      </span>

      <Dialog open={rollbackConfirmOpen} onOpenChange={setRollbackConfirmOpen}>
        <DialogContent data-testid="mobile-rollback-dialog">
          <DialogHeader>
            <DialogTitle>{t('mobile.confirm.rollbackTitle')}</DialogTitle>
            <DialogDescription>{t('mobile.confirm.rollbackDetail')}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" onClick={() => setRollbackConfirmOpen(false)}>
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              data-testid="mobile-rollback-confirm"
              onClick={() => {
                setRollbackConfirmOpen(false);
                postToHost({ type: 'rollbackLastTurn', payload: { confirmed: true } });
              }}
            >
              {t('mobile.confirm.rollbackAction')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={checkpointConfirmOpen} onOpenChange={setCheckpointConfirmOpen}>
        <DialogContent data-testid="checkpoint-rollback-dialog">
          <DialogHeader>
            <DialogTitle>{t('turn.rollbackCheckpointConfirm', turnSeq ?? 1)}</DialogTitle>
            <DialogDescription>{t('turn.rollbackCheckpointDesc', turnSeq ?? 1)}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" onClick={() => setCheckpointConfirmOpen(false)}>
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              data-testid="checkpoint-rollback-confirm"
              onClick={() => {
                setCheckpointConfirmOpen(false);
                if (turnSeq !== undefined) {
                  postToHost({ type: 'rollbackToTurn', payload: { turnSeq, confirmed: true } });
                }
              }}
            >
              {t('turn.rollbackCheckpoint')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
});
