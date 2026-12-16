/**
 * 控制台可展开结构化值节点（RemoteObject 对象/数组/函数/DOM 节点延迟展开树）。
 */
import { useState } from 'react';
import type { BrowserConsoleArg, BrowserConsoleProperty } from '@harness-deck/shared';
import { useT } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import type { BrowserConsoleObjectEvent } from '../../../store.ts';
import { ChevronDownIcon, ChevronRightIcon } from '../../icons.tsx';

function isExpandableArg(arg: BrowserConsoleArg): boolean {
  return Boolean(arg.objectId || (arg.preview && arg.preview.length > 0));
}

function inlineArgSummary(arg: BrowserConsoleArg): string {
  if (arg.type === 'function') {
    const desc = (arg.description ?? 'ƒ ()').replace(/\s+/gu, ' ').trim();
    return desc.length > 72 ? `${desc.slice(0, 69)}…` : desc;
  }
  if (arg.preview && arg.preview.length > 0) {
    if (arg.subtype === 'array') {
      const head = arg.description && arg.description !== 'Array' ? `${arg.description} ` : '';
      return `${head}[${arg.preview
        .filter((p) => /^\d+$/u.test(p.name))
        .map((p) =>
          p.value.type === 'string'
            ? JSON.stringify(p.value.value ?? '')
            : (p.value.description ?? String(p.value.value ?? p.value.type)),
        )
        .join(', ')}${arg.overflow ? ', …' : ''}]`;
    }
    const pairs = arg.preview.map((p) => {
      const valStr =
        p.value.type === 'string'
          ? JSON.stringify(p.value.value ?? '')
          : (p.value.description ?? String(p.value.value ?? p.value.type));
      return p.name.endsWith('=>') ? `${p.name} ${valStr}` : `${p.name}: ${valStr}`;
    });
    const prefix = arg.className && arg.className !== 'Object' ? `${arg.className} ` : '';
    return `${prefix}{${pairs.join(', ')}${arg.overflow ? ', …' : ''}}`;
  }
  return arg.description || arg.className || arg.subtype || 'Object';
}

export interface ConsoleValueNodeProps {
  readonly arg: BrowserConsoleArg;
  readonly quoted?: boolean;
  readonly consoleObjects: Readonly<Record<string, BrowserConsoleObjectEvent>>;
  readonly onRequestObject: (objectId: string) => void;
  readonly depth?: number;
}

export function ConsoleValueNode({
  arg,
  quoted = false,
  consoleObjects,
  onRequestObject,
  depth = 0,
}: ConsoleValueNodeProps) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);

  if (arg.type === 'undefined') {
    return <span className="text-[var(--console-null)]">undefined</span>;
  }
  if (arg.subtype === 'null' || arg.value === null) {
    return <span className="text-[var(--console-null)]">null</span>;
  }
  if (arg.type === 'string') {
    const str = typeof arg.value === 'string' ? arg.value : (arg.description ?? '');
    if (quoted) {
      return <span className="text-[var(--console-string)]">{JSON.stringify(str)}</span>;
    }
    return <span className="whitespace-pre-wrap">{str}</span>;
  }
  if (arg.type === 'number' || arg.type === 'bigint') {
    return <span className="text-[var(--console-number)]">{arg.description ?? String(arg.value ?? 'NaN')}</span>;
  }
  if (arg.type === 'boolean') {
    return <span className="text-[var(--console-keyword)]">{String(arg.value ?? arg.description ?? false)}</span>;
  }
  if (arg.type === 'symbol') {
    return <span className="text-[var(--console-string)]">{arg.description ?? 'Symbol()'}</span>;
  }

  const expandable = isExpandableArg(arg) && depth < 10;
  const loadedObj = arg.objectId ? consoleObjects[arg.objectId] : undefined;
  const props: readonly BrowserConsoleProperty[] | undefined = loadedObj?.properties ?? arg.preview;
  const loading = expanded && Boolean(arg.objectId) && !loadedObj && !arg.preview;

  const toggleExpand = () => {
    if (!expandable) return;
    const next = !expanded;
    setExpanded(next);
    if (next && arg.objectId && !loadedObj) {
      onRequestObject(arg.objectId);
    }
  };

  if (!expandable) {
    return (
      <span
        className={cn(
          arg.type === 'function'
            ? 'italic text-[var(--console-keyword)]'
            : arg.subtype === 'node'
              ? 'text-[var(--console-node)]'
              : 'text-ink-2',
        )}
      >
        {inlineArgSummary(arg)}
      </span>
    );
  }

  return (
    <span className="inline-flex max-w-full flex-col align-top">
      <button
        type="button"
        data-testid="console-object-toggle"
        aria-expanded={expanded}
        onClick={toggleExpand}
        className="inline-flex items-start gap-0.5 rounded text-left transition-colors hover:bg-hover/70"
      >
        {expanded ? (
          <ChevronDownIcon className="mt-0.5 size-3 shrink-0 text-ink-3" />
        ) : (
          <ChevronRightIcon className="mt-0.5 size-3 shrink-0 text-ink-3" />
        )}
        <span
          className={cn(
            'break-all whitespace-pre-wrap',
            arg.type === 'function'
              ? 'italic text-[var(--console-keyword)]'
              : arg.subtype === 'node'
                ? 'text-[var(--console-node)]'
                : 'text-ink',
          )}
        >
          {inlineArgSummary(arg)}
        </span>
      </button>

      {expanded ? (
        <div className="mt-0.5 ml-3 border-l border-line/60 pl-2">
          {loading ? (
            <div className="text-micro text-ink-3 italic">{t('wb.browser.consoleLoadingProps')}</div>
          ) : loadedObj?.error && !props ? (
            <div className="text-micro text-red">{loadedObj.error}</div>
          ) : props && props.length > 0 ? (
            <div className="flex flex-col gap-0.5">
              {props.map((prop, index) => (
                <div key={`${prop.name}:${index}`} className="flex items-start gap-1 leading-4">
                  <span
                    className={cn(
                      'shrink-0',
                      prop.internal ? 'italic text-ink-3' : 'text-[var(--console-key)]',
                    )}
                  >
                    {prop.name}:
                  </span>
                  <ConsoleValueNode
                    arg={prop.value}
                    quoted
                    consoleObjects={consoleObjects}
                    onRequestObject={onRequestObject}
                    depth={depth + 1}
                  />
                </div>
              ))}
            </div>
          ) : (
            <div className="text-micro text-ink-3 italic">{'{}'}</div>
          )}
        </div>
      ) : null}
    </span>
  );
}
