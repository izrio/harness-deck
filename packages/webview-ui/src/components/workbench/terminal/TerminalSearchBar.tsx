import type { RefObject } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useT } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import {
  CaseSensitiveIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CloseIcon,
  RegexIcon,
} from '../../icons.tsx';

export interface TerminalSearchBarProps {
  readonly inputRef: RefObject<HTMLInputElement | null>;
  readonly query: string;
  readonly caseSensitive: boolean;
  readonly useRegex: boolean;
  readonly invalidRegex: boolean;
  readonly matchCount: number;
  readonly activeMatchIdx: number;
  readonly onQueryChange: (value: string) => void;
  readonly onToggleCaseSensitive: () => void;
  readonly onToggleRegex: () => void;
  readonly onPrev: () => void;
  readonly onNext: () => void;
  readonly onClose: () => void;
}

export function TerminalSearchBar({
  inputRef,
  query,
  caseSensitive,
  useRegex,
  invalidRegex,
  matchCount,
  activeMatchIdx,
  onQueryChange,
  onToggleCaseSensitive,
  onToggleRegex,
  onPrev,
  onNext,
  onClose,
}: TerminalSearchBarProps) {
  const t = useT();

  return (
    <div
      className="absolute top-2 right-2 z-20 flex items-center gap-1 rounded-xl border border-line bg-surface/95 px-2 py-1 shadow-raised backdrop-blur-md"
      data-testid="terminal-search-bar"
    >
      <div className="relative flex items-center">
        <Input
          ref={inputRef}
          size="xs"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              onClose();
            } else if (e.key === 'Enter' || e.key === 'F3') {
              e.preventDefault();
              if (matchCount > 0) {
                if (e.shiftKey) {
                  onPrev();
                } else {
                  onNext();
                }
              }
            }
          }}
          placeholder={t('wb.terminal.searchPlaceholder')}
          aria-label={t('wb.terminal.search')}
          data-testid="terminal-search-input"
          className={cn(
            'w-40 bg-field/80 pr-2 text-caption',
            invalidRegex && 'border-err focus-visible:ring-err/40',
          )}
        />
      </div>

      <Button
        type="button"
        variant={caseSensitive ? 'secondary' : 'ghost'}
        size="icon-xs"
        aria-label={t('wb.terminal.searchCaseSensitive')}
        title={t('wb.terminal.searchCaseSensitive')}
        aria-pressed={caseSensitive}
        data-testid="terminal-search-case"
        onClick={onToggleCaseSensitive}
      >
        <CaseSensitiveIcon className="size-3.5" />
      </Button>

      <Button
        type="button"
        variant={useRegex ? 'secondary' : 'ghost'}
        size="icon-xs"
        aria-label={t('wb.terminal.searchRegex')}
        title={t('wb.terminal.searchRegex')}
        aria-pressed={useRegex}
        data-testid="terminal-search-regex"
        onClick={onToggleRegex}
      >
        <RegexIcon className="size-3.5" />
      </Button>

      <span
        className={cn(
          'min-w-12 text-center font-mono text-micro tabular-nums',
          invalidRegex ? 'text-err' : 'text-ink-3',
        )}
        data-testid="terminal-search-count"
      >
        {invalidRegex
          ? t('wb.terminal.searchInvalidRegex')
          : !query
            ? ''
            : matchCount === 0
              ? t('wb.terminal.searchNoMatch')
              : `${activeMatchIdx + 1}/${matchCount}`}
      </span>

      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        disabled={matchCount === 0}
        aria-label={t('wb.terminal.searchPrev')}
        title={t('wb.terminal.searchPrev')}
        onClick={onPrev}
      >
        <ChevronUpIcon className="size-3.5" />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        disabled={matchCount === 0}
        aria-label={t('wb.terminal.searchNext')}
        title={t('wb.terminal.searchNext')}
        onClick={onNext}
      >
        <ChevronDownIcon className="size-3.5" />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label={t('common.close')}
        onClick={onClose}
      >
        <CloseIcon className="size-3" />
      </Button>
    </div>
  );
}
