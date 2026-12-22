import { useEffect, useMemo, useRef, useState } from 'react';
import type { BrowserElementAnnotation } from '@harness-deck/shared';
import {
  formatBrowserAnnotationsPrompt,
  splitBrowserAnnotationsPrompt,
} from '../../lib/browserAnnotations.ts';
import { collectSkillNames, splitMentions } from '../../mentions.ts';
import { requestMarkdownPreview, requestPrefill, useView } from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import { copyTextToClipboard } from '../../lib/clipboard.ts';
import { cn } from '../../lib/utils.ts';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Textarea } from '@/components/ui/textarea';
import { SentBrowserAnnotationChips } from '../BrowserAnnotationChips.tsx';
import { attachmentLabel, openAttachment } from '../ContextChips.tsx';
import { isMarkdownPath } from '../MarkdownPreviewModal.tsx';
import { IconAction } from '../RunStatus.tsx';
import { ImageThumb } from '../Images.tsx';
import { CheckIcon, ChevronDownIcon, CloseIcon, CopyIcon, EyeIcon, FastForwardIcon, FileIcon, GitForkIcon, PencilIcon, RefreshIcon, SelectionIcon, SendIcon, SpinnerIcon, TrashIcon } from '../icons.tsx';
import { useT } from '../../i18n.ts';
import type { Of } from './types.ts';

const USER_COLLAPSE_LINES = 8;
const USER_COLLAPSE_CHARS = 480;

function isLongUserText(text: string): boolean {
  if (text.length > USER_COLLAPSE_CHARS) return true;
  let lines = 1;
  let pos = -1;
  while ((pos = text.indexOf('\n', pos + 1)) !== -1) {
    lines += 1;
    if (lines > USER_COLLAPSE_LINES) return true;
  }
  return false;
}

export function UserBubble({ item, turnSeq }: { item: Of<'user'>; turnSeq?: number }) {
  const t = useT();
  const parsedBrowser = useMemo(() => splitBrowserAnnotationsPrompt(item.text), [item.text]);
  const displayText = parsedBrowser ? parsedBrowser.text : item.text;
  const browserAnnotations = parsedBrowser?.annotations ?? [];
  const [editing, setEditing] = useState(false);
  const [forkEditing, setForkEditing] = useState(false);
  const [forkText, setForkText] = useState(displayText);
  const [rollbackFiles, setRollbackFiles] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const checkpoints = useView((s) => s.session.checkpoints);
  const running = useView((s) => s.session.running);
  const remoteReadOnly = useView((s) => s.clientSurface === 'mobile-web' && s.clientScope === 'read-only');
  if (editing && item.queue) return <QueueEditor item={item} onDone={() => setEditing(false)} />;
  const canRollbackPrev = Boolean(turnSeq && turnSeq > 1 && checkpoints?.includes(turnSeq - 1));
  const collapsible = Boolean(displayText && isLongUserText(displayText));
  const isCollapsed = collapsible && !expanded;
  return (
    <div className={cn('user group/user relative flex flex-col items-end pl-[14%] max-sm:pl-[8%]', item.pending && `user--${item.pending}`)}>
      {forkEditing && turnSeq !== undefined ? (
        <div className="flex w-full max-w-full flex-col gap-2 rounded-2xl border border-line-strong bg-surface p-3 shadow-card" data-testid="user-fork-editor">
          <Textarea
            value={forkText}
            onChange={(e) => setForkText(e.target.value)}
            rows={3}
            className="min-h-16 text-body"
            autoFocus
          />
          {canRollbackPrev ? (
            <label className="flex cursor-pointer items-center gap-1.5 text-caption text-ink-2">
              <Checkbox checked={rollbackFiles} onCheckedChange={(v) => setRollbackFiles(v === true)} />
              <span>{t('user.editForkRollback')}</span>
            </label>
          ) : null}
          <div className="flex items-center justify-end gap-1.5">
            <Button type="button" variant="outline" size="xs" onClick={() => setForkEditing(false)}>
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              size="xs"
              disabled={!forkText.trim() && browserAnnotations.length === 0}
              data-testid="user-fork-submit"
              onClick={() => {
                setForkEditing(false);
                postToHost({
                  type: 'editAndResendTurn',
                  payload: {
                    turnSeq,
                    text: formatBrowserAnnotationsPrompt(forkText.trim(), browserAnnotations),
                    ...(rollbackFiles ? { rollbackFiles: true } : {}),
                  },
                });
              }}
            >
              <GitForkIcon className="size-3" />
              <span>{t('user.editForkSubmit')}</span>
            </Button>
          </div>
        </div>
      ) : displayText ? (
        <div
          className={cn(
            'user__bubble relative max-w-full overflow-hidden rounded-2xl border border-black/[0.04] bg-field px-3.5 py-2.5 font-[family-name:var(--prose-font-family)] text-[length:var(--prose-font-size)] leading-[1.55] text-ink whitespace-pre-wrap [overflow-wrap:anywhere] dark:border-white/[0.05] max-sm:px-3 max-sm:py-2',
            (item.pending === 'sending' || item.pending === 'queued') && 'opacity-75',
            item.pending === 'failed' && 'border-red/60 shadow-[0_0_0_1px_var(--red)]',
          )}
        >
          <div className={cn(isCollapsed && 'max-h-[11em] overflow-hidden')}>
            <UserText text={displayText} />
          </div>
          {isCollapsed ? (
            <div className="pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-field via-field/90 to-transparent" />
          ) : null}
          {collapsible ? (
            <button
              type="button"
              data-testid="user-bubble-expand"
              onClick={() => setExpanded((v) => !v)}
              className={cn(
                'relative z-10 inline-flex items-center gap-1 rounded-full bg-surface/85 px-2 py-0.5 text-micro font-medium text-ink-2 ring-1 ring-inset ring-line/60 transition-colors hover:bg-surface hover:text-ink',
                isCollapsed ? 'absolute right-2.5 bottom-2' : 'mt-1.5',
              )}
            >
              <ChevronDownIcon className={cn('size-3 transition-transform duration-150', expanded && 'rotate-180')} />
              <span>{expanded ? t('user.collapse') : t('user.expandMore')}</span>
            </button>
          ) : null}
        </div>
      ) : null}
      {browserAnnotations.length > 0 ? <SentBrowserAnnotationChips annotations={browserAnnotations} /> : null}
      {item.images?.length ? (
        <div className="user__images mt-1.5 flex max-w-full flex-wrap justify-end gap-1.5">
          {item.images.map((image, index) => (
            <ImageThumb key={image.attachmentId ?? image.localId ?? index} image={image} />
          ))}
        </div>
      ) : null}
      {item.attachments?.length ? (
        <div className="user__attachments mt-1.5 flex max-w-full flex-wrap justify-end gap-1">
          {item.attachments.map((a) => (
            <button
              key={attachmentLabel(a) + a.path}
              type="button"
              className="chip chip--small inline-flex h-6 items-center gap-1 rounded-chip bg-surface px-2 text-caption text-ink-2 shadow-hairline transition-colors duration-100 hover:bg-hover hover:text-ink"
              onClick={() => openAttachment(a)}
              title={t('common.open', a.path)}
            >
              {a.kind === 'selection' ? <SelectionIcon className="size-3 text-ink-3" /> : <FileIcon className="size-3 text-ink-3" />}
              <span className="chip__label font-mono">{attachmentLabel(a)}</span>
            </button>
          ))}
        </div>
      ) : null}
      {item.pending === 'sending' ? (
        <div className="user__meta mt-1 flex items-center gap-1.5 text-caption text-ink-3">
          <SpinnerIcon className="size-3" />
          <span>{t('user.sending')}</span>
        </div>
      ) : null}
      {item.pending === 'queued' ? <QueuedMeta item={item} onEdit={() => setEditing(true)} /> : null}
      {!item.pending && item.text && !forkEditing ? (
        <UserActions
          text={displayText}
          rawText={item.text}
          annotations={browserAnnotations}
          {...(turnSeq !== undefined && !running && !remoteReadOnly
            ? {
                onEditFork: () => {
                  setForkText(displayText);
                  setRollbackFiles(false);
                  setForkEditing(true);
                },
              }
            : {})}
        />
      ) : null}
      {item.pending === 'failed' ? (
        <div className="user__meta user__meta--error mt-1 flex flex-wrap items-center justify-end gap-2 text-body-sm text-red">
          <span>{item.error ? t('user.failedWith', item.error) : t('user.failed')}</span>
          <button
            type="button"
            className="link-button inline-flex items-center gap-1 font-medium text-accent-ink hover:underline"
            onClick={() => item.requestId && postToHost({ type: 'retryPending', payload: { requestId: item.requestId } })}
          >
            <RefreshIcon className="size-3" />
            {t('user.retry')}
          </button>
          <button
            type="button"
            className="link-button inline-flex items-center gap-1 font-medium text-red hover:underline"
            onClick={() => item.requestId && postToHost({ type: 'discardPending', payload: { requestId: item.requestId } })}
          >
            <TrashIcon className="size-3" />
            {t('common.delete')}
          </button>
        </div>
      ) : null}
    </div>
  );
}

export function UserActions({
  text,
  rawText,
  annotations,
  onEditFork,
}: {
  text: string;
  rawText?: string;
  annotations?: readonly BrowserElementAnnotation[];
  onEditFork?: () => void;
}) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timerRef.current), []);
  return (
    <div className="mt-0.5 flex items-center gap-0.5 opacity-70 transition-opacity duration-150 sm:pointer-events-none sm:absolute sm:top-[calc(100%+2px)] sm:right-0 sm:z-10 sm:mt-0 sm:rounded-lg sm:bg-canvas/90 sm:px-0.5 sm:opacity-0 sm:backdrop-blur-xs sm:group-hover/user:pointer-events-auto sm:group-hover/user:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:static [@media(hover:none)]:mt-0.5 [@media(hover:none)]:opacity-65">
      <IconAction
        label={copied ? t('user.copied') : t('user.copy')}
        onClick={() =>
          void copyTextToClipboard(rawText ?? text).then((ok) => {
            if (!ok) return;
            setCopied(true);
            clearTimeout(timerRef.current);
            timerRef.current = setTimeout(() => setCopied(false), 1_200);
          })
        }
      >
        {copied ? <CheckIcon className="size-3.5 text-green" /> : <CopyIcon className="size-3.5" />}
      </IconAction>
      <IconAction
        label={t('user.editResend')}
        title={t('user.editResendTitle')}
        onClick={() => requestPrefill(text, 'replace', annotations)}
      >
        <PencilIcon className="size-3.5" />
      </IconAction>
      {onEditFork ? (
        <IconAction label={t('user.editFork')} title={t('user.editForkTitle')} onClick={onEditFork}>
          <GitForkIcon className="size-3.5" />
        </IconAction>
      ) : null}
    </div>
  );
}

export function QueuedMeta({ item, onEdit }: { item: Of<'user'>; onEdit: () => void }) {
  const t = useT();
  const running = useView((s) => s.session.running);
  const queue = item.queue;
  if (!queue) return <div className="user__meta mt-1 text-caption text-ink-3">{t('queue.waiting')}</div>;
  const act = (action: 'remove' | 'steer' | 'send') => postToHost({ type: 'queueAction', payload: { action, itemId: queue.itemId } });
  if (!running) {
    return (
      <div className="user__meta user__meta--queued mt-1 flex flex-wrap items-center justify-end gap-1.5 text-caption text-ink-2" data-testid="queued-meta">
        <span className="user__status">{t('queue.stopped')}</span>
        <span className="user__tools inline-flex flex-none gap-0.5">
          <IconAction label={t('queue.sendNow')} onClick={() => act('send')}>
            <SendIcon className="size-3.5" />
          </IconAction>
          <IconAction label={t('common.edit')} onClick={onEdit}>
            <PencilIcon className="size-3.5" />
          </IconAction>
          <IconAction label={t('common.delete')} onClick={() => act('remove')}>
            <TrashIcon className="size-3.5" />
          </IconAction>
        </span>
      </div>
    );
  }
  return (
    <div className="user__meta user__meta--queued mt-1 flex flex-wrap items-center justify-end gap-1.5 text-caption text-ink-2" data-testid="queued-meta">
      <span className="user__status">{queue.target === 'next-step' ? t('queue.steered') : t('queue.waiting')}</span>
      <span className="user__tools inline-flex flex-none gap-0.5">
        <IconAction label={t('common.edit')} onClick={onEdit}>
          <PencilIcon className="size-3.5" />
        </IconAction>
        {queue.target === 'next-turn' ? (
          <IconAction label={t('queue.steer')} title={t('queue.steerTitle')} onClick={() => act('steer')}>
            <FastForwardIcon className="size-3.5" />
          </IconAction>
        ) : null}
        <IconAction label={t('common.delete')} onClick={() => act('remove')}>
          <TrashIcon className="size-3.5" />
        </IconAction>
      </span>
    </div>
  );
}

export function QueueEditor({ item, onDone }: { item: Of<'user'>; onDone: () => void }) {
  const t = useT();
  const [text, setText] = useState(item.text);
  const save = () => {
    if (item.queue && text.trim() && text.trim() !== item.text) {
      postToHost({ type: 'queueAction', payload: { action: 'edit', itemId: item.queue.itemId, text: text.trim() } });
    }
    onDone();
  };
  return (
    <div className="user user--queued flex flex-col items-end pl-[14%] max-sm:pl-[8%]">
      <Textarea
        className="queue-editor min-h-0 resize-y rounded-card bg-surface text-body shadow-card"
        value={text}
        autoFocus
        rows={Math.max(2, cappedLineCount(text, 8))}
        aria-label={t('queue.editLabel')}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            save();
          } else if (event.key === 'Escape') {
            onDone();
          }
        }}
      />
      <div className="user__meta mt-1.5 flex items-center gap-1.5">
        <Button type="button" size="xs" onClick={save}>
          <CheckIcon className="size-3" />
          {t('common.save')}
        </Button>
        <Button type="button" variant="ghost" size="xs" onClick={onDone}>
          <CloseIcon className="size-3" />
          {t('common.cancel')}
        </Button>
      </div>
    </div>
  );
}

function cappedLineCount(text: string, limit: number): number {
  let lines = 1;
  let pos = -1;
  while (lines < limit && (pos = text.indexOf('\n', pos + 1)) !== -1) {
    lines++;
  }
  return lines;
}

export function UserText({ text }: { text: string }) {
  const t = useT();
  const commands = useView((s) => s.commands);
  const installedSkills = useView((s) => s.extensions.skills.items);
  const skillNames = useMemo(() => collectSkillNames(commands, installedSkills), [commands, installedSkills]);
  const parts = useMemo(() => splitMentions(text, skillNames), [text, skillNames]);
  return (
    <>
      {parts.map((part, index) => {
        if (part.kind === 'text') return part.text;
        if (part.kind === 'skill') {
          return (
            <span
              key={index}
              data-token="skill"
              className="skill-mention mx-0.5 inline-flex items-center rounded-tight bg-accent-tint px-1.5 py-px font-medium text-accent-ink shadow-[inset_0_0_0_1px_color-mix(in_oklch,var(--accent)_24%,transparent)] align-baseline"
            >
              {part.text}
            </span>
          );
        }
        return (
          <span key={index} className="inline">
            <button
              type="button"
              data-token="mention"
              className="mention inline rounded-tight bg-inset px-1.5 py-px text-left align-baseline font-mono text-[0.9em] text-accent-ink shadow-hairline [box-decoration-break:clone] [overflow-wrap:anywhere] hover:bg-hover"
              onClick={() => postToHost({ type: 'openFile', payload: { path: part.path } })}
              title={t('common.open', part.path)}
            >
              {part.text}
            </button>
            {isMarkdownPath(part.path) ? (
              <button
                type="button"
                className="ml-0.5 inline-flex size-4.5 align-middle items-center justify-center rounded-tight text-ink-3 transition-colors duration-100 hover:bg-hover-2 hover:text-accent-ink"
                title={t('markdown.preview', part.path)}
                aria-label={t('markdown.preview', part.path)}
                onClick={() => requestMarkdownPreview(part.path)}
              >
                <EyeIcon className="size-3" />
              </button>
            ) : null}
          </span>
        );
      })}
    </>
  );
}
