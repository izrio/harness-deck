import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Input } from '@/components/ui/input';
import { cn } from '../../../lib/utils.ts';
import { FileTypeIcon } from '../../materialFileIcons.tsx';
import { isValidEntryName } from './filesHelpers.tsx';

export interface InlineNameRowProps {
  readonly depth: number;
  readonly kind: 'file' | 'directory';
  readonly initialValue: string;
  readonly placeholder: string;
  readonly invalidLabel: string;
  readonly onCommit: (value: string) => void;
  readonly onCancel: () => void;
}

export function InlineNameRow({
  depth,
  kind,
  initialValue,
  placeholder,
  invalidLabel,
  onCommit,
  onCancel,
}: InlineNameRowProps) {
  const [value, setValue] = useState(initialValue);
  const inputRef = useRef<HTMLInputElement>(null);
  const composingRef = useRef(false);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    if (initialValue && kind === 'file') {
      const dot = initialValue.lastIndexOf('.');
      if (dot > 0) {
        el.setSelectionRange(0, dot);
        return;
      }
    }
    el.select();
  }, [initialValue, kind]);

  const invalid = value.trim().length > 0 && !isValidEntryName(value);

  const handleSubmit = () => {
    if (!value.trim()) {
      onCancel();
      return;
    }
    if (!isValidEntryName(value)) return;
    onCommit(value);
  };

  return (
    <div
      className="flex flex-col gap-0.5 py-0.5"
      style={{ paddingLeft: `${(kind === 'directory' ? 8 : 24) + depth * 14}px` }}
    >
      <div className="flex items-center gap-1.5 pr-1">
        <FileTypeIcon
          path={value || (kind === 'directory' ? 'folder' : 'file.txt')}
          folder={kind === 'directory'}
          className="size-4 shrink-0"
        />
        <Input
          ref={inputRef}
          size="xs"
          value={value}
          placeholder={placeholder}
          data-testid="right-panel-inline-name-input"
          onChange={(e) => setValue(e.target.value)}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
          onBlur={handleSubmit}
          onKeyDown={(e: ReactKeyboardEvent<HTMLInputElement>) => {
            if (composingRef.current || e.nativeEvent.isComposing) return;
            if (e.key === 'Enter') {
              e.preventDefault();
              handleSubmit();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              onCancel();
            }
          }}
          className={cn('min-w-0 flex-1 bg-surface text-caption', invalid && 'border-err')}
        />
      </div>
      {invalid ? (
        <span role="alert" className="pl-5 text-micro text-err">
          {invalidLabel}
        </span>
      ) : null}
    </div>
  );
}
