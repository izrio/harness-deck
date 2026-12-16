/**
 * 浏览器视口内悬浮页内查找栏：支持匹配计数、大小写敏感切换及上/下匹配跳转。
 */
import type { MutableRefObject } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useT } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import type { BrowserFindInPageEvent } from '../../../store.ts';
import { ChevronDownIcon, ChevronUpIcon, CloseIcon, SearchIcon } from '../../icons.tsx';

export interface BrowserFindBarProps {
  readonly findInputRef: MutableRefObject<HTMLInputElement | null>;
  readonly findQuery: string;
  readonly findCaseSensitive: boolean;
  readonly findResult: BrowserFindInPageEvent;
  readonly onQueryChange: (value: string) => void;
  readonly onToggleCaseSensitive: () => void;
  readonly onFindStep: (direction?: 'next' | 'prev') => void;
  readonly onClose: () => void;
}

export function BrowserFindBar({
  findInputRef,
  findQuery,
  findCaseSensitive,
  findResult,
  onQueryChange,
  onToggleCaseSensitive,
  onFindStep,
  onClose,
}: BrowserFindBarProps) {
  const t = useT();

  return (
    <div
      data-testid="browser-find-bar"
      className="absolute top-2 right-2 z-20 flex items-center gap-1 rounded-full border border-line/80 bg-surface/95 px-2.5 py-1 shadow-card backdrop-blur-md"
    >
      <SearchIcon className="size-3.5 shrink-0 text-ink-3" aria-hidden="true" />
      <Input
        ref={findInputRef}
        type="text"
        size="xs"
        data-testid="browser-find-input"
        value={findQuery}
        onChange={(e) => onQueryChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
            e.preventDefault();
            onFindStep(e.shiftKey ? 'prev' : 'next');
          } else if (e.key === 'Escape') {
            e.preventDefault();
            onClose();
          }
        }}
        placeholder={t('wb.browser.findPlaceholder')}
        aria-label={t('wb.browser.findPlaceholder')}
        className="w-36 border-0 bg-transparent px-1 text-caption text-ink shadow-none focus-visible:border-transparent focus-visible:ring-0"
      />
      {findQuery.trim() ? (
        <span
          data-testid="browser-find-count"
          className="shrink-0 px-1 font-mono text-micro text-ink-3 tabular-nums"
        >
          {findResult.total > 0 ? `${findResult.activeIndex}/${findResult.total}` : '0/0'}
        </span>
      ) : null}
      <Button
        type="button"
        variant="ghost"
        size="xs"
        data-testid="browser-find-case-btn"
        aria-label={t('wb.browser.findCaseSensitive')}
        title={t('wb.browser.findCaseSensitive')}
        aria-pressed={findCaseSensitive}
        onClick={onToggleCaseSensitive}
        className={cn(
          'px-1.5 font-mono text-caption text-ink-2 hover:bg-hover hover:text-ink',
          findCaseSensitive && 'bg-accent-tint text-accent-ink hover:bg-accent-tint',
        )}
      >
        Aa
      </Button>
      <span aria-hidden="true" className="mx-0.5 h-3.5 w-px shrink-0 bg-line/70" />
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        data-testid="browser-find-prev-btn"
        aria-label={t('wb.browser.findPrev')}
        title={t('wb.browser.findPrev')}
        disabled={!findQuery}
        onClick={() => onFindStep('prev')}
        className="text-ink-2 hover:bg-hover hover:text-ink"
      >
        <ChevronUpIcon className="size-3.5" />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        data-testid="browser-find-next-btn"
        aria-label={t('wb.browser.findNext')}
        title={t('wb.browser.findNext')}
        disabled={!findQuery}
        onClick={() => onFindStep('next')}
        className="text-ink-2 hover:bg-hover hover:text-ink"
      >
        <ChevronDownIcon className="size-3.5" />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        data-testid="browser-find-close-btn"
        aria-label={t('common.close')}
        title={t('common.close')}
        onClick={onClose}
        className="text-ink-2 hover:bg-hover hover:text-ink"
      >
        <CloseIcon className="size-3.5" />
      </Button>
    </div>
  );
}
