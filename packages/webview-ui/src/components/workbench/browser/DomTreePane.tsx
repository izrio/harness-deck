/**
 * 浏览器 Elements 面板左侧/上方 Chrome 风格 DOM 树与精简工具条（搜索 / 标注 / 复制 / 定位 / 高亮）。
 */
import type { FormEvent, KeyboardEvent, MutableRefObject } from 'react';
import type { BrowserDomElement, BrowserDomTreeNode } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import { useT } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  EyeIcon,
  SearchIcon,
  TargetIcon,
  TrashIcon,
} from '../../icons.tsx';
import { ElementAnnotatePopover } from '../ElementAnnotatePopover.tsx';
import { formatDomAttrValue, VOID_HTML_TAGS, type FlatDomRow } from './domTreeModel.ts';

export interface DomTreePaneProps {
  readonly element: BrowserDomElement;
  readonly pageUrl?: string;
  readonly pageTitle?: string;
  readonly viewport?: { readonly width: number; readonly height: number };
  readonly isWide: boolean;
  readonly running: boolean;
  readonly readOnly: boolean;
  readonly highlightVisible: boolean;
  readonly domSearch: string;
  readonly onDomSearchChange: (value: string) => void;
  readonly onDomSearchSubmit: (event: FormEvent) => void;
  readonly domSearchInputRef: MutableRefObject<HTMLInputElement | null>;
  readonly rows: readonly FlatDomRow[];
  readonly expanded: ReadonlySet<string>;
  readonly loadingSelectors: ReadonlySet<string>;
  readonly copiedKey: 'selector' | 'html' | null;
  readonly selectedRowRef: MutableRefObject<HTMLDivElement | null>;
  readonly onToggleHighlight: () => void;
  readonly onCopy: (key: 'selector' | 'html', value: string) => void;
  readonly onSelectNode: (selector: string, scrollIntoView?: boolean) => void;
  readonly onToggleExpand: (node: BrowserDomTreeNode) => void;
  readonly onDeleteNode: (selector: string) => void;
  readonly onHover: (selector: string | undefined) => void;
  readonly onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
}

export function DomTreePane({
  element,
  pageUrl,
  pageTitle,
  viewport,
  isWide,
  running,
  readOnly,
  highlightVisible,
  domSearch,
  onDomSearchChange,
  onDomSearchSubmit,
  domSearchInputRef,
  rows,
  expanded,
  loadingSelectors,
  copiedKey,
  selectedRowRef,
  onToggleHighlight,
  onCopy,
  onSelectNode,
  onToggleExpand,
  onDeleteNode,
  onHover,
  onKeyDown,
}: DomTreePaneProps) {
  const t = useT();

  return (
    <div
      className={cn(
        'flex min-h-0 min-w-0 flex-col overflow-hidden',
        isWide ? 'flex-[1.35] border-r border-line/70' : 'flex-[1.15] border-b border-line/70',
      )}
    >
      {/* 精简工具条：DOM 搜索 + 刷新 + 复制选择器/HTML + 滚动到元素 + 高亮开关 */}
      <div className="flex shrink-0 items-center gap-1 border-b border-line/50 bg-inset/40 px-1.5 py-1">
        <form onSubmit={onDomSearchSubmit} className="relative min-w-0 flex-1">
          <SearchIcon className="pointer-events-none absolute top-1/2 left-1.5 size-3 -translate-y-1/2 text-ink-3" />
          <Input
            ref={domSearchInputRef}
            size="xs"
            data-testid="devtools-dom-search"
            value={domSearch}
            onChange={(e) => onDomSearchChange(e.target.value)}
            placeholder={t('wb.browser.elements.searchPlaceholder')}
            aria-label={t('wb.browser.elements.searchPlaceholder')}
            disabled={!running || readOnly}
            className="bg-surface/80 pl-6 font-mono text-micro"
          />
        </form>
        <div className="flex shrink-0 items-center gap-0.5">
          <ElementAnnotatePopover
            element={element}
            pageUrl={pageUrl}
            pageTitle={pageTitle}
            viewport={viewport}
            running={running}
            disabled={readOnly}
          />
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t('wb.browser.inspectCopySelector')}
            title={t('wb.browser.inspectCopySelector')}
            onClick={() => onCopy('selector', element.selector)}
            className="text-ink-3 hover:text-ink"
          >
            {copiedKey === 'selector' ? <CheckIcon className="size-3 text-green" /> : <CopyIcon className="size-3" />}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t('wb.browser.inspectScroll')}
            title={t('wb.browser.inspectScroll')}
            disabled={!running || readOnly}
            onClick={() => onSelectNode(element.selector, true)}
            className="text-ink-3 hover:text-ink"
          >
            <TargetIcon className="size-3" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t('wb.browser.elements.toggleHighlight')}
            title={t('wb.browser.elements.toggleHighlight')}
            aria-pressed={highlightVisible}
            onClick={onToggleHighlight}
            className={cn(
              'text-ink-3 hover:text-ink',
              highlightVisible && 'bg-accent-tint/70 text-accent-ink',
            )}
          >
            <EyeIcon className="size-3" />
          </Button>
        </div>
      </div>

      {/* DOM 树主体 */}
      <ScrollArea className="min-h-0 flex-1 bg-canvas/55">
        <div
          role="tree"
          tabIndex={0}
          data-testid="devtools-dom-tree"
          onKeyDown={onKeyDown}
          onMouseLeave={() => onHover(undefined)}
          className="min-w-max py-1 font-mono text-caption leading-[18px] outline-none select-none"
        >
          {element.doctype ? (
            <div className="px-2 text-ink-3">{element.doctype}</div>
          ) : null}

          {rows.map((row) => {
            const indentPx = 6 + row.depth * 12;

            if (row.kind === 'more') {
              return (
                <div
                  key={row.key}
                  style={{ paddingLeft: `${indentPx + 14}px` }}
                  className="pr-2 text-micro italic text-ink-3"
                >
                  … ({t('wb.browser.elements.moreChildren', row.node.children?.length ?? 0)})
                </div>
              );
            }

            if (row.kind === 'text') {
              return (
                <div
                  key={row.key}
                  style={{ paddingLeft: `${indentPx + 14}px` }}
                  className="pr-2 whitespace-pre text-ink-2"
                >
                  &ldquo;{row.node.text}&rdquo;
                </div>
              );
            }

            if (row.kind === 'comment') {
              return (
                <div
                  key={row.key}
                  style={{ paddingLeft: `${indentPx + 14}px` }}
                  className="pr-2 whitespace-pre text-dom-comment"
                >
                  &lt;!-- {row.node.text} --&gt;
                </div>
              );
            }

            if (row.kind === 'close') {
              const isSelected = row.node.selector === element.selector;
              return (
                <div
                  key={row.key}
                  style={{ paddingLeft: `${indentPx + 14}px` }}
                  onClick={() => onSelectNode(row.node.selector)}
                  onMouseEnter={() => onHover(row.node.selector)}
                  className={cn(
                    'cursor-default pr-2 whitespace-nowrap',
                    isSelected ? 'bg-accent-tint/40' : 'hover:bg-hover/70',
                  )}
                >
                  <span className="text-ink-3">&lt;/</span>
                  <span className="text-dom-tag">{row.node.tag}</span>
                  <span className="text-ink-3">&gt;</span>
                </div>
              );
            }

            // kind === 'open' (HTML element row)
            const node = row.node;
            const tag = node.tag || 'div';
            const isVoid = VOID_HTML_TAGS.has(tag);
            const isSelected = node.selector === element.selector;
            const hasChildren =
              !isVoid &&
              node.inlineText === undefined &&
              (node.childCount > 0 || (node.children?.length ?? 0) > 0);
            const isExpanded = hasChildren && expanded.has(node.selector);
            const isLoading = loadingSelectors.has(node.selector);

            return (
              <ContextMenu key={row.key}>
                <ContextMenuTrigger asChild>
                  <div
                    ref={isSelected ? selectedRowRef : undefined}
                    role="treeitem"
                    aria-selected={isSelected}
                    aria-expanded={hasChildren ? isExpanded : undefined}
                    data-testid={isSelected ? 'devtools-dom-selected-row' : undefined}
                    data-selector={node.selector}
                    style={{ paddingLeft: `${indentPx}px` }}
                    onClick={() => onSelectNode(node.selector)}
                    onDoubleClick={() => {
                      if (hasChildren) onToggleExpand(node);
                    }}
                    onMouseEnter={() => onHover(node.selector)}
                    className={cn(
                      'group flex cursor-default items-center pr-2 whitespace-nowrap',
                      isSelected ? 'bg-accent-tint/85 text-ink' : 'hover:bg-hover/75',
                    )}
                  >
                    {/* 展开/折叠小三角 */}
                    {hasChildren ? (
                      <button
                        type="button"
                        data-testid={`devtools-dom-toggle-${node.selector}`}
                        aria-label={isExpanded ? 'Collapse' : 'Expand'}
                        onClick={(e) => {
                          e.stopPropagation();
                          onToggleExpand(node);
                        }}
                        className="mr-0.5 inline-flex size-3.5 shrink-0 items-center justify-center rounded text-ink-3 hover:bg-hover-2 hover:text-ink"
                      >
                        {isExpanded ? <ChevronDownIcon className="size-2.5" /> : <ChevronRightIcon className="size-2.5" />}
                      </button>
                    ) : (
                      <span className="mr-0.5 inline-block size-3.5 shrink-0" />
                    )}

                    {/* 开始标签与属性 */}
                    <span className="text-ink-3">&lt;</span>
                    <span className="text-dom-tag">{tag}</span>
                    {node.attributes?.map((attr) => (
                      <span key={attr.name} className="ml-1">
                        <span className="text-dom-attr-name">{attr.name}</span>
                        {attr.value !== '' ? (
                          <>
                            <span className="text-ink-3">=&quot;</span>
                            <span className="text-dom-attr-value" title={attr.value}>
                              {formatDomAttrValue(attr.value)}
                            </span>
                            <span className="text-ink-3">&quot;</span>
                          </>
                        ) : null}
                      </span>
                    ))}
                    <span className="text-ink-3">&gt;</span>

                    {/* 单行内联文本 / 折叠态省略号+闭合标签 / 空元素闭合标签 */}
                    {isVoid ? null : node.inlineText !== undefined ? (
                      <>
                        <span className="text-ink">{node.inlineText}</span>
                        <span className="text-ink-3">&lt;/</span>
                        <span className="text-dom-tag">{tag}</span>
                        <span className="text-ink-3">&gt;</span>
                      </>
                    ) : !hasChildren ? (
                      <>
                        <span className="text-ink-3">&lt;/</span>
                        <span className="text-dom-tag">{tag}</span>
                        <span className="text-ink-3">&gt;</span>
                      </>
                    ) : !isExpanded ? (
                      <>
                        <span className="mx-0.5 rounded bg-field/80 px-1 text-micro text-ink-3">…</span>
                        <span className="text-ink-3">&lt;/</span>
                        <span className="text-dom-tag">{tag}</span>
                        <span className="text-ink-3">&gt;</span>
                      </>
                    ) : isLoading ? (
                      <span className="ml-1.5 text-micro text-ink-3">…</span>
                    ) : null}

                    {/* Chrome 风格 == $0 选中标记 */}
                    {isSelected ? <span className="ml-2 text-micro text-ink-3">== $0</span> : null}
                  </div>
                </ContextMenuTrigger>
                <ContextMenuContent className="w-44">
                  <ContextMenuItem onSelect={() => onCopy('selector', node.selector)}>
                    <CopyIcon className="size-3.5" />
                    <span>{t('wb.browser.inspectCopySelector')}</span>
                  </ContextMenuItem>
                  <ContextMenuItem disabled={!isSelected} onSelect={() => onCopy('html', element.outerHtml)}>
                    <CopyIcon className="size-3.5" />
                    <span>{t('wb.browser.inspectCopyHtml')}</span>
                  </ContextMenuItem>
                  <ContextMenuItem disabled={!running || readOnly} onSelect={() => onSelectNode(node.selector, true)}>
                    <TargetIcon className="size-3.5" />
                    <span>{t('wb.browser.inspectScroll')}</span>
                  </ContextMenuItem>
                  <ContextMenuSeparator />
                  <ContextMenuItem
                    disabled={!running || readOnly || node.selector === 'html' || node.selector === 'body'}
                    onSelect={() => onDeleteNode(node.selector)}
                    className="text-red focus:text-red"
                  >
                    <TrashIcon className="size-3.5" />
                    <span>{t('wb.browser.elements.deleteElement')}</span>
                  </ContextMenuItem>
                </ContextMenuContent>
              </ContextMenu>
            );
          })}
        </div>
      </ScrollArea>
    </div>
  );
}
