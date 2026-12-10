/**
 * Markdown / 计划审阅划词批注容器：
 * 监听容器内文本选区，出现非空选区时在容器底部展示紧凑批注条，
 * 用户可输入修改意见，将「摘录 + 批注」直接追加到对话输入框或计划反馈框。
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useT } from '../i18n.ts';
import { formatMarkdownSelectionAnnotation } from '../lib/annotations.ts';
import { CloseIcon, PencilIcon, SendIcon } from './icons.tsx';

export interface SelectionAnnotationWrapperProps {
  readonly children: ReactNode;
  readonly sourceTitle?: string;
  readonly sourcePath?: string;
  readonly actionLabel?: string;
  readonly disabled?: boolean;
  readonly onAnnotate: (formattedText: string) => void;
}

export function SelectionAnnotationWrapper({
  children,
  sourceTitle,
  sourcePath,
  actionLabel,
  disabled,
  onAnnotate,
}: SelectionAnnotationWrapperProps) {
  const t = useT();
  const containerRef = useRef<HTMLDivElement>(null);
  const [selectedQuote, setSelectedQuote] = useState<string>('');
  const [note, setNote] = useState<string>('');

  const captureSelection = useCallback(() => {
    if (disabled) return;
    const container = containerRef.current;
    if (!container) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
    const anchorNode = sel.anchorNode;
    const focusNode = sel.focusNode;
    if (!anchorNode || !focusNode) return;
    if (!container.contains(anchorNode) || !container.contains(focusNode)) return;
    const text = sel.toString().trim();
    if (text.length < 2) return;
    setSelectedQuote(text.slice(0, 1_200));
  }, [disabled]);

  const dismiss = useCallback(() => {
    setSelectedQuote('');
    setNote('');
  }, []);

  useEffect(() => {
    if (!selectedQuote) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        dismiss();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [selectedQuote, dismiss]);

  const submit = () => {
    if (!selectedQuote) return;
    const formatted = formatMarkdownSelectionAnnotation({
      quote: selectedQuote,
      note,
      sourceTitle,
      sourcePath,
    });
    onAnnotate(formatted);
    window.getSelection()?.removeAllRanges();
    dismiss();
  };

  return (
    <div className="flex flex-col gap-2">
      <div
        ref={containerRef}
        onMouseUp={captureSelection}
        onKeyUp={captureSelection}
        data-testid="selection-annotation-container"
      >
        {children}
      </div>

      {selectedQuote && !disabled ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
          data-testid="selection-annotation-bar"
          className="flex flex-col gap-2 rounded-xl border border-line/85 bg-surface/95 p-2.5 shadow-xs backdrop-blur-md"
        >
          <div className="flex items-start gap-2">
            <PencilIcon className="mt-0.5 size-3.5 shrink-0 text-accent-ink" />
            <p className="min-w-0 flex-1 line-clamp-2 border-l-2 border-accent/60 pl-2 text-caption text-ink-2">
              {selectedQuote}
            </p>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t('common.close')}
              onClick={dismiss}
              className="shrink-0 text-ink-3 hover:text-ink"
            >
              <CloseIcon className="size-3" />
            </Button>
          </div>
          <div className="flex items-center gap-1.5">
            <Input
              size="sm"
              autoFocus
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder={t('annotation.selectionPlaceholder')}
              aria-label={t('annotation.selectionPlaceholder')}
              data-testid="selection-annotation-input"
              className="min-w-0 flex-1"
            />
            <Button type="submit" size="sm" data-testid="selection-annotation-submit">
              <SendIcon className="size-3.5" />
              <span>{actionLabel ?? t('annotation.sendToComposer')}</span>
            </Button>
          </div>
        </form>
      ) : null}
    </div>
  );
}
