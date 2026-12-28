import { memo, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { cachedHighlight, highlight, type HighlightedLines } from './highlighter.ts';
import { useMarkdownStreaming } from './markdownContext.ts';
import { copyTextToClipboard } from '../lib/clipboard.ts';
import { cn } from '../lib/utils.ts';
import { CheckIcon, ChevronDownIcon, CornerDownLeftIcon, CopyIcon } from './icons.tsx';
import { useT } from '../i18n.ts';

const COLLAPSE_LINE_THRESHOLD = 28;
const COLLAPSE_PREVIEW_LINES = 20;

/** Beautiful UI CodeBlock：对话内联代码块（card）与全屏文件查看器无边框代码画布（plain）共用 Shiki 高亮。 */
export const CodeBlock = memo(function CodeBlock({
  code,
  lang,
  variant = 'card',
  streaming: streamingProp,
}: {
  code: string;
  lang?: string;
  variant?: 'card' | 'plain';
  streaming?: boolean;
}) {
  const contextStreaming = useMarkdownStreaming();
  const isStreaming = streamingProp ?? contextStreaming;
  const [lines, setLines] = useState<HighlightedLines | undefined>(() =>
    isStreaming ? undefined : cachedHighlight(code, lang),
  );
  const [copied, setCopied] = useState(false);
  const [wrapped, setWrapped] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(copyTimerRef.current), []);

  useEffect(() => {
    if (isStreaming) return;
    const cached = cachedHighlight(code, lang);
    if (cached) {
      setLines(cached);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      highlight(code, lang).then(
        (result) => {
          if (!cancelled) setLines(result);
        },
        () => undefined,
      );
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [code, lang, isStreaming]);

  const t = useT();
  const copy = () => {
    void copyTextToClipboard(code).then((ok) => {
      if (!ok) return;
      setCopied(true);
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1_200);
    });
  };

  const rawLines = useMemo(() => code.split('\n'), [code]);
  const totalLines = lines ? lines.length : rawLines.length;
  const collapsible = variant === 'card' && totalLines > COLLAPSE_LINE_THRESHOLD;
  const isCollapsed = collapsible && !expanded;
  const visibleLimit = isCollapsed ? COLLAPSE_PREVIEW_LINES : totalLines;
  const gutterWidth = Math.max(variant === 'plain' ? 44 : 28, String(totalLines).length * 8 + 16);

  const codeContent = (
    <pre
      className={cn(
        'terminal-surface relative m-0 text-ink-2',
        wrapped ? 'overflow-x-hidden' : 'overflow-x-auto',
        variant === 'plain' && 'min-h-full',
        lines && 'shiki',
      )}
    >
      <code className="relative block bg-transparent py-2.5 font-mono text-inherit">
        <span
          aria-hidden
          className="pointer-events-none absolute inset-y-0 w-px bg-line/40"
          style={{ left: `${gutterWidth}px` }}
        />
        {lines
          ? lines.slice(0, visibleLimit).map((line, i) => (
              <div
                className="line grid items-start"
                style={{ gridTemplateColumns: `${gutterWidth}px minmax(0,1fr)` }}
                key={i}
              >
                <span className="select-none pr-2.5 text-right text-micro text-ink-4 tabular-nums">{i + 1}</span>
                <span className={cn('pr-3 pl-3', wrapped ? 'whitespace-pre-wrap break-all' : 'whitespace-pre')}>
                  {line.length === 0
                    ? '​'
                    : line.map((token, j) => (
                        <span key={j} style={token.style as CSSProperties}>
                          {token.content}
                        </span>
                      ))}
                </span>
              </div>
            ))
          : rawLines.slice(0, visibleLimit).map((line, i) => (
              <div
                className="line grid items-start"
                style={{ gridTemplateColumns: `${gutterWidth}px minmax(0,1fr)` }}
                key={i}
              >
                <span className="select-none pr-2.5 text-right text-micro text-ink-4 tabular-nums">{i + 1}</span>
                <span className={cn('pr-3 pl-3', wrapped ? 'whitespace-pre-wrap break-all' : 'whitespace-pre')}>
                  {line || '​'}
                </span>
              </div>
            ))}
      </code>
    </pre>
  );

  if (variant === 'plain') {
    return (
      <div className="code-block code-block--plain min-h-full w-full bg-canvas" data-lang={lang ?? ''}>
        {codeContent}
      </div>
    );
  }

  return (
    <div
      className="code-block group/code my-2.5 w-full overflow-hidden rounded-xl border border-line/65 bg-inset/80 dark:bg-page/75 dark:inset-shadow-[0_1px_rgb(255_255_255/4%)]"
      data-lang={lang ?? ''}
    >
      <div className="flex h-row items-center gap-1.5 border-b border-line/50 bg-surface/40 px-3 text-micro">
        <span className="min-w-0 truncate font-mono font-medium tracking-wider uppercase text-ink-4">
          {lang ?? t('code.plainLabel')}
        </span>
        {collapsible ? (
          <span className="shrink-0 font-mono text-micro tabular-nums text-ink-4/70">· {totalLines}</span>
        ) : null}
        <div className="-mr-1 ml-auto flex items-center gap-0.5">
          <button
            type="button"
            onClick={() => setWrapped((v) => !v)}
            aria-label={t('code.wrap')}
            aria-pressed={wrapped}
            title={t('code.wrap')}
            data-testid="code-wrap-toggle"
            className={cn(
              'flex size-6 items-center justify-center rounded-md transition-colors duration-100 hover:bg-hover',
              wrapped ? 'bg-hover text-ink' : 'text-ink-4 hover:text-ink-2',
            )}
          >
            <CornerDownLeftIcon className="size-3" />
          </button>
          <button
            type="button"
            onClick={copy}
            aria-label={t('code.copy')}
            title={copied ? t('code.copied') : t('code.copyShort')}
            className={cn(
              'flex h-6 items-center gap-1 rounded-md px-1.5 text-caption font-medium transition-colors duration-100 hover:bg-hover',
              copied ? 'text-green' : 'text-ink-3 hover:text-ink',
            )}
          >
            {copied ? <CheckIcon className="size-3" strokeWidth={2.4} /> : <CopyIcon className="size-3" />}
            <span>{copied ? t('code.copied') : t('code.copyShort')}</span>
          </button>
        </div>
      </div>

      <div className="relative">
        {codeContent}
        {isCollapsed ? (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-14 bg-gradient-to-t from-inset via-inset/80 to-transparent dark:from-page dark:via-page/80" />
        ) : null}
      </div>

      {collapsible ? (
        <button
          type="button"
          data-testid="code-collapse-toggle"
          onClick={() => setExpanded((v) => !v)}
          className="flex h-row w-full items-center justify-center gap-1.5 border-t border-line/50 bg-surface/35 text-caption text-ink-3 transition-colors duration-100 hover:bg-hover/70 hover:text-ink"
        >
          <ChevronDownIcon
            className={cn('size-3 transition-transform duration-200', expanded && 'rotate-180')}
          />
          <span>{expanded ? t('code.collapse') : t('code.expandLines', totalLines)}</span>
        </button>
      ) : null}
    </div>
  );
});
