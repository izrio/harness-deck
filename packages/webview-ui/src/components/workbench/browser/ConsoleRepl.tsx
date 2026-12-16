/**
 * 控制台多行求值输入框（REPL）：
 * 支持 Enter 执行、Shift+Enter 换行、历史上下键回溯、无副作用属性补全浮层以及 `$0` 选中元素插入。
 */
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import type { BrowserDomElement } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { useT } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import { subscribeBrowserConsoleCompletions } from '../../../store.ts';
import { postToHost } from '../../../vscode.ts';
import { ChevronRightIcon, SendIcon } from '../../icons.tsx';

const COMPLETION_DEBOUNCE_MS = 80;

export interface ConsoleReplProps {
  readonly running: boolean;
  readonly readOnly: boolean;
  readonly selectedElement?: BrowserDomElement;
  readonly onClearConsole: () => void;
  readonly onEvaluated: () => void;
}

export function ConsoleRepl({
  running,
  readOnly,
  selectedElement,
  onClearConsole,
  onEvaluated,
}: ConsoleReplProps) {
  const t = useT();
  const [expr, setExpr] = useState('');
  const [completions, setCompletions] = useState<{ readonly prefix: string; readonly items: readonly string[] }>({
    prefix: '',
    items: [],
  });
  const [completionIdx, setCompletionIdx] = useState(0);

  const historyRef = useRef<string[]>([]);
  const historyIdxRef = useRef(-1);
  const draftRef = useRef('');
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const completionReqSeqRef = useRef(0);
  const activeCompletionReqIdRef = useRef('');
  const suppressCompletionRef = useRef(false);

  // 订阅异步补全响应
  useEffect(() => {
    return subscribeBrowserConsoleCompletions((event) => {
      if (event.requestId !== activeCompletionReqIdRef.current) return;
      setCompletions({ prefix: event.prefix, items: event.items });
      setCompletionIdx(0);
    });
  }, []);

  // 输入变更时请求无副作用补全
  useEffect(() => {
    if (suppressCompletionRef.current) {
      suppressCompletionRef.current = false;
      return;
    }
    if (!running || readOnly || !expr.trim()) {
      activeCompletionReqIdRef.current = '';
      setCompletions({ prefix: '', items: [] });
      return;
    }
    const el = textareaRef.current;
    if (el && el.selectionStart !== expr.length) {
      return;
    }
    const timer = setTimeout(() => {
      const requestId = `cmp-${++completionReqSeqRef.current}`;
      activeCompletionReqIdRef.current = requestId;
      postToHost({
        type: 'browserConsoleComplete',
        payload: selectedElement?.selector
          ? { requestId, expression: expr, selectedSelector: selectedElement.selector }
          : { requestId, expression: expr },
      });
    }, COMPLETION_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [expr, running, readOnly, selectedElement?.selector]);

  // 自动调整 REPL 多行输入框高度
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(120, Math.max(20, el.scrollHeight))}px`;
  }, [expr]);

  const submitExpr = (event?: FormEvent) => {
    event?.preventDefault();
    if (!running || readOnly) return;
    const trimmed = expr.trim();
    if (!trimmed) return;
    historyRef.current = [...historyRef.current.slice(-49), trimmed];
    historyIdxRef.current = -1;
    draftRef.current = '';
    suppressCompletionRef.current = true;
    activeCompletionReqIdRef.current = '';
    setCompletions({ prefix: '', items: [] });
    setExpr('');
    onEvaluated();
    postToHost({
      type: 'browserEvalConsole',
      payload: selectedElement?.selector
        ? { expression: trimmed, selectedSelector: selectedElement.selector }
        : { expression: trimmed },
    });
  };

  const acceptCompletion = (item: string) => {
    const prefix = completions.prefix;
    const next = prefix && expr.endsWith(prefix) ? `${expr.slice(0, expr.length - prefix.length)}${item}` : `${expr}${item}`;
    suppressCompletionRef.current = true;
    activeCompletionReqIdRef.current = '';
    setCompletions({ prefix: '', items: [] });
    setExpr(next);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(next.length, next.length);
      }
    });
  };

  const handleExprKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const accel = event.ctrlKey || event.metaKey;
    if ((event.ctrlKey && !event.metaKey && event.key.toLowerCase() === 'l') || (event.metaKey && event.key.toLowerCase() === 'k')) {
      event.preventDefault();
      onClearConsole();
      return;
    }

    if (completions.items.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setCompletionIdx((prev) => (prev + 1) % completions.items.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setCompletionIdx((prev) => (prev - 1 + completions.items.length) % completions.items.length);
        return;
      }
      if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing)) {
        event.preventDefault();
        const chosen = completions.items[completionIdx] ?? completions.items[0];
        if (chosen) acceptCompletion(chosen);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        activeCompletionReqIdRef.current = '';
        setCompletions({ prefix: '', items: [] });
        return;
      }
    }

    if (event.key === 'Enter' && !event.shiftKey && !accel && !event.nativeEvent.isComposing) {
      event.preventDefault();
      submitExpr();
      return;
    }

    const el = event.currentTarget;
    const selStart = el.selectionStart ?? 0;
    const selEnd = el.selectionEnd ?? 0;
    const onFirstLine = !expr.slice(0, selStart).includes('\n');
    const onLastLine = !expr.slice(selEnd).includes('\n');

    if (event.key === 'ArrowUp' && onFirstLine && historyRef.current.length > 0) {
      event.preventDefault();
      if (historyIdxRef.current < 0) {
        draftRef.current = expr;
      }
      const nextIdx = historyIdxRef.current < 0 ? historyRef.current.length - 1 : Math.max(0, historyIdxRef.current - 1);
      historyIdxRef.current = nextIdx;
      suppressCompletionRef.current = true;
      setExpr(historyRef.current[nextIdx] ?? '');
      return;
    }

    if (event.key === 'ArrowDown' && onLastLine && historyIdxRef.current >= 0) {
      event.preventDefault();
      const nextIdx = historyIdxRef.current + 1;
      suppressCompletionRef.current = true;
      if (nextIdx >= historyRef.current.length) {
        historyIdxRef.current = -1;
        setExpr(draftRef.current);
      } else {
        historyIdxRef.current = nextIdx;
        setExpr(historyRef.current[nextIdx] ?? '');
      }
    }
  };

  const toggleDollarZero = () => {
    if (!running || readOnly) return;
    const el = textareaRef.current;
    const next = expr ? `${expr}${expr.endsWith(' ') || expr.endsWith('.') ? '' : ' '}$0` : '$0';
    setExpr(next);
    el?.focus();
  };

  return (
    <div className="relative shrink-0 border-t border-line/70 bg-surface/75">
      {completions.items.length > 0 ? (
        <div
          data-testid="console-completions"
          className="dropdown-glass absolute right-2 bottom-full left-2 z-20 mb-1 max-h-40 overflow-y-auto rounded-lg border border-line bg-popover p-1 shadow-overlay"
        >
          {completions.items.map((item, idx) => (
            <button
              key={item}
              type="button"
              data-testid={`console-completion-item-${item}`}
              onMouseDown={(e) => {
                e.preventDefault();
                acceptCompletion(item);
              }}
              className={cn(
                'flex w-full items-center rounded px-2 py-0.5 text-left font-mono text-caption transition-colors',
                idx === completionIdx ? 'bg-accent-tint font-medium text-accent-ink' : 'text-ink-2 hover:bg-hover hover:text-ink',
              )}
            >
              {item}
            </button>
          ))}
        </div>
      ) : null}

      <form onSubmit={submitExpr} className="flex items-start gap-1.5 px-2 py-1">
        <ChevronRightIcon className="mt-1 size-3.5 shrink-0 text-accent-ink" />
        <textarea
          ref={textareaRef}
          rows={1}
          data-testid="browser-console-input"
          value={expr}
          onChange={(e) => setExpr(e.target.value)}
          onKeyDown={handleExprKeyDown}
          placeholder={t('wb.browser.consoleInputPlaceholder')}
          title={t('wb.browser.consoleEvalHint')}
          disabled={!running || readOnly}
          className="min-w-0 flex-1 resize-none border-0 bg-transparent py-0.5 font-mono text-caption leading-[18px] text-ink outline-none placeholder:text-ink-3 disabled:cursor-not-allowed disabled:opacity-50"
        />
        {selectedElement ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="console-dollar-zero"
            title={selectedElement.selector}
            disabled={!running || readOnly}
            onClick={toggleDollarZero}
            className="shrink-0 bg-accent-tint/60 px-1.5 font-mono text-micro text-accent-ink hover:bg-accent-tint"
          >
            $0 = &lt;{selectedElement.label}&gt;
          </Button>
        ) : null}
        <Button
          type="submit"
          variant="ghost"
          size="icon-xs"
          aria-label={t('wb.browser.consoleInputPlaceholder')}
          disabled={!running || readOnly || !expr.trim()}
          className="shrink-0 text-ink-3 hover:text-ink"
        >
          <SendIcon className="size-3" />
        </Button>
      </form>
    </div>
  );
}
