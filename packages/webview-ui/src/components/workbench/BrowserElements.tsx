/**
 * 对标 Chrome DevTools 的内置浏览器元素面板（BrowserElements）：
 * - 经典双栏布局（底部停靠时左右分栏、侧边停靠时上下分栏）+ 底部祖先路径面包屑栏；
 * - 主区实时可折叠 DOM 树：语法高亮 HTML 标签与属性、单行短文本内联展示、按需懒加载子节点、
 *   悬停联动页面高亮、键盘上下左右遍历/删节点、右键上下文菜单与 DOM 搜索；
 * - 侧栏 Styles / Computed 双标签：Styles 展示 `element.style`（支持复选框启停与实时增改）及
 *   CDP 匹配 CSS 规则/继承规则/来源定位/覆盖删除线；Computed 展示标准 4 层盒模型与完整计算样式过滤。
 */
import { copyTextToClipboard } from '../../lib/clipboard.ts';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import type { BrowserDomElement, BrowserDomTreeNode } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useT } from '../../i18n.ts';
import { cn } from '../../lib/utils.ts';
import { subscribeBrowserDomChildren } from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import { ChevronRightIcon, InspectIcon, RefreshIcon } from '../icons.tsx';
import type { BrowserDevToolsDock } from './BrowserDevTools.tsx';
import { ComputedStylesPane } from './browser/ComputedStylesPane.tsx';
import {
  buildFallbackDomTree,
  findDomNodeBySelector,
  flattenDomTree,
  mergePreservedDomChildren,
  patchDomTreeChildren,
  VOID_HTML_TAGS,
} from './browser/domTreeModel.ts';
import { DomTreePane } from './browser/DomTreePane.tsx';
import { StylesInspectorPane } from './browser/StylesInspectorPane.tsx';

export interface BrowserElementsProps {
  readonly element?: BrowserDomElement;
  readonly pageUrl?: string;
  readonly pageTitle?: string;
  readonly viewport?: { readonly width: number; readonly height: number };
  readonly dock: BrowserDevToolsDock;
  readonly running: boolean;
  readonly readOnly: boolean;
  readonly inspectMode: boolean;
  readonly highlightVisible: boolean;
  readonly onToggleInspect: () => void;
  readonly onToggleHighlight: () => void;
}

export function BrowserElements({
  element,
  pageUrl,
  pageTitle,
  viewport,
  dock,
  running,
  readOnly,
  inspectMode,
  highlightVisible,
  onToggleInspect,
  onToggleHighlight,
}: BrowserElementsProps) {
  const t = useT();
  const isWide = dock === 'bottom';

  const [treeRoot, setTreeRoot] = useState<BrowserDomTreeNode | undefined>();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(['html', 'body']));
  const [loadingSelectors, setLoadingSelectors] = useState<ReadonlySet<string>>(() => new Set());
  const [inspectorTab, setInspectorTab] = useState<'styles' | 'computed'>('styles');
  const [domSearch, setDomSearch] = useState('');
  const [styleProp, setStyleProp] = useState('');
  const [styleVal, setStyleVal] = useState('');
  const [copiedKey, setCopiedKey] = useState<'selector' | 'html' | null>(null);

  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lastHoverSentRef = useRef<string | undefined>(undefined);
  const selectedRowRef = useRef<HTMLDivElement | null>(null);
  const lastAutoScrolledElementRef = useRef<BrowserDomElement | undefined>(undefined);
  const domSearchInputRef = useRef<HTMLInputElement | null>(null);

  const rows = useMemo(() => flattenDomTree(treeRoot, expanded), [treeRoot, expanded]);

  // 当选中元素更新时，刷新 DOM 树（保留已懒加载的兄弟分支）并自动展开从 html 到目标节点的路径
  useEffect(() => {
    if (!element) {
      setTreeRoot(undefined);
      return;
    }
    const nextTree = element.domTree ?? buildFallbackDomTree(element);
    setTreeRoot((prev) => mergePreservedDomChildren(nextTree, prev));
    setExpanded((prev) => {
      const next = new Set(prev);
      next.add('html');
      next.add('body');
      for (const anc of element.ancestors) {
        next.add(anc.selector);
      }
      if (element.selector === 'body' || element.selector === 'html') {
        next.add(element.selector);
      }
      return next;
    });
  }, [element]);

  // 订阅懒加载子节点事件，增量合入当前 DOM 树
  useEffect(() => {
    return subscribeBrowserDomChildren((event) => {
      setLoadingSelectors((prev) => {
        if (!prev.has(event.selector)) return prev;
        const next = new Set(prev);
        next.delete(event.selector);
        return next;
      });
      setTreeRoot((prev) =>
        prev ? patchDomTreeChildren(prev, event.selector, event.children, Boolean(event.hasMore)) : prev,
      );
      setExpanded((prev) => {
        if (prev.has(event.selector)) return prev;
        const next = new Set(prev);
        next.add(event.selector);
        return next;
      });
    });
  }, []);

  // 选中节点变化时自动滚动到视野内：等待祖先路径展开、选中行真正渲染后再定位
  useEffect(() => {
    if (!element) {
      lastAutoScrolledElementRef.current = undefined;
      return;
    }
    if (lastAutoScrolledElementRef.current === element) return;
    const rowRendered = rows.some((row) => row.kind === 'open' && row.node.selector === element.selector);
    if (!rowRendered) return;
    lastAutoScrolledElementRef.current = element;
    selectedRowRef.current?.scrollIntoView({ block: 'center', inline: 'nearest' });
  }, [element, rows]);

  useEffect(() => {
    return () => {
      if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    };
  }, []);

  const copy = useCallback((key: 'selector' | 'html', value: string) => {
    void copyTextToClipboard(value).then((ok) => {
      if (!ok) return;
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1_500);
    });
  }, []);

  const sendHover = useCallback(
    (selector: string | undefined) => {
      if (!running || readOnly) return;
      if (lastHoverSentRef.current === selector) return;
      if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = setTimeout(() => {
        lastHoverSentRef.current = selector;
        postToHost({ type: 'browserHoverElement', payload: selector ? { selector } : {} });
      }, selector ? 45 : 0);
    },
    [running, readOnly],
  );

  const toggleExpand = useCallback(
    (node: BrowserDomTreeNode) => {
      if (node.nodeType !== 'element') return;
      const sel = node.selector;
      if (expanded.has(sel)) {
        setExpanded((prev) => {
          const next = new Set(prev);
          next.delete(sel);
          return next;
        });
        return;
      }
      if (node.children !== undefined) {
        setExpanded((prev) => {
          const next = new Set(prev);
          next.add(sel);
          return next;
        });
        return;
      }
      if (!running || readOnly) return;
      setExpanded((prev) => {
        const next = new Set(prev);
        next.add(sel);
        return next;
      });
      setLoadingSelectors((prev) => {
        const next = new Set(prev);
        next.add(sel);
        return next;
      });
      postToHost({ type: 'browserGetDomChildren', payload: { selector: sel } });
    },
    [expanded, running, readOnly],
  );

  const selectNode = useCallback(
    (selector: string, scrollIntoView = true) => {
      if (!running || readOnly || !selector) return;
      postToHost({
        type: 'browserSelectElement',
        payload: { selector, ...(scrollIntoView ? { scrollIntoView: true } : {}) },
      });
    },
    [running, readOnly],
  );

  const deleteNode = useCallback(
    (selector: string) => {
      if (!running || readOnly || !selector || selector === 'html' || selector === 'body') return;
      postToHost({ type: 'browserDeleteElement', payload: { selector } });
    },
    [running, readOnly],
  );

  const elementRows = useMemo(() => rows.filter((r) => r.kind === 'open'), [rows]);

  const handleTreeKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      domSearchInputRef.current?.focus();
      domSearchInputRef.current?.select();
      return;
    }
    if (!element || elementRows.length === 0) return;
    const idx = elementRows.findIndex((r) => r.node.selector === element.selector);
    if (idx < 0) return;
    const current = elementRows[idx]!;

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      const next = elementRows[idx + 1];
      if (next) selectNode(next.node.selector);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      const prev = elementRows[idx - 1];
      if (prev) selectNode(prev.node.selector);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      const hasChildren =
        current.node.inlineText === undefined &&
        !VOID_HTML_TAGS.has(current.node.tag || '') &&
        (current.node.childCount > 0 || (current.node.children?.length ?? 0) > 0);
      if (hasChildren && !expanded.has(current.node.selector)) {
        toggleExpand(current.node);
      } else if (elementRows[idx + 1] && elementRows[idx + 1]!.depth > current.depth) {
        selectNode(elementRows[idx + 1]!.node.selector);
      }
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      if (expanded.has(current.node.selector)) {
        toggleExpand(current.node);
      } else if (current.parentSelector) {
        selectNode(current.parentSelector);
      }
    } else if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      deleteNode(current.node.selector);
    }
  };

  const handleDomSearch = (event: FormEvent) => {
    event.preventDefault();
    const q = domSearch.trim();
    if (!q || !running || readOnly) return;
    postToHost({ type: 'browserSearchDom', payload: { query: q } });
  };

  if (!element) {
    return (
      <div
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 px-4 py-6 text-center"
        data-testid="devtools-elements-empty"
      >
        {running ? (
          <>
            <p className="m-0 max-w-60 text-caption leading-relaxed text-ink-3">{t('wb.browser.inspectHint')}</p>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                variant={inspectMode ? 'secondary' : 'outline'}
                disabled={readOnly}
                onClick={onToggleInspect}
              >
                <InspectIcon className="size-3" />
                <span>{t('wb.browser.inspectStart')}</span>
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={readOnly}
                onClick={() => selectNode('body')}
              >
                <RefreshIcon className="size-3" />
                <span>DOM</span>
              </Button>
            </div>
          </>
        ) : (
          <p className="m-0 max-w-60 text-caption leading-relaxed text-ink-3">{t('wb.browser.inspectHint')}</p>
        )}
      </div>
    );
  }

  const selectedNodeFromTree = findDomNodeBySelector(treeRoot, element.selector);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="devtools-elements-pane">
      {/* 主分栏：底部停靠时左右分栏（DOM 树 | Styles/Computed）；左右停靠时上下分栏 */}
      <div className={cn('flex min-h-0 flex-1 overflow-hidden', isWide ? 'flex-row' : 'flex-col')}>
        <DomTreePane
          element={element}
          {...(pageUrl ? { pageUrl } : {})}
          {...(pageTitle ? { pageTitle } : {})}
          {...(viewport ? { viewport } : {})}
          isWide={isWide}
          running={running}
          readOnly={readOnly}
          highlightVisible={highlightVisible}
          domSearch={domSearch}
          onDomSearchChange={setDomSearch}
          onDomSearchSubmit={handleDomSearch}
          domSearchInputRef={domSearchInputRef}
          rows={rows}
          expanded={expanded}
          loadingSelectors={loadingSelectors}
          copiedKey={copiedKey}
          selectedRowRef={selectedRowRef}
          onToggleHighlight={onToggleHighlight}
          onCopy={copy}
          onSelectNode={selectNode}
          onToggleExpand={toggleExpand}
          onDeleteNode={deleteNode}
          onHover={sendHover}
          onKeyDown={handleTreeKeyDown}
        />

        {/* 右侧/底部：Chrome 风格 Styles / Computed 检查器 */}
        <div
          className={cn(
            'flex min-h-0 min-w-0 flex-col overflow-hidden bg-sidebar',
            isWide ? 'flex-1 min-w-[230px] max-w-[480px]' : 'flex-1',
          )}
        >
          <Tabs
            value={inspectorTab}
            onValueChange={(v) => setInspectorTab(v as 'styles' | 'computed')}
            className="flex min-h-0 flex-1 flex-col gap-0 overflow-hidden"
          >
            <div className="flex shrink-0 items-center justify-between gap-1 border-b border-line/60 px-1.5">
              <TabsList variant="line" className="tabs h-6 min-w-0 justify-start gap-1 p-0">
                <TabsTrigger
                  value="styles"
                  data-testid="devtools-elements-tab-styles"
                  className="h-6 flex-none rounded-none px-1.5 text-caption after:bg-brand group-data-[orientation=horizontal]/tabs:after:bottom-0"
                >
                  {t('wb.browser.elements.styles')}
                </TabsTrigger>
                <TabsTrigger
                  value="computed"
                  data-testid="devtools-elements-tab-computed"
                  className="h-6 flex-none rounded-none px-1.5 text-caption after:bg-brand group-data-[orientation=horizontal]/tabs:after:bottom-0"
                >
                  {t('wb.browser.elements.computed')}
                </TabsTrigger>
              </TabsList>
              <span
                className="truncate font-mono text-micro text-ink-3 tabular-nums"
                title={selectedNodeFromTree?.selector ?? element.selector}
              >
                {element.rect.width} × {element.rect.height}
              </span>
            </div>

            <TabsContent
              value="styles"
              className="mt-0 flex min-h-0 flex-1 flex-col overflow-hidden data-[state=inactive]:hidden"
            >
              <StylesInspectorPane
                element={element}
                running={running}
                readOnly={readOnly}
                styleProp={styleProp}
                styleVal={styleVal}
                onStylePropChange={setStyleProp}
                onStyleValChange={setStyleVal}
              />
            </TabsContent>

            <TabsContent
              value="computed"
              className="mt-0 flex min-h-0 flex-1 flex-col overflow-hidden data-[state=inactive]:hidden"
            >
              <ComputedStylesPane
                element={element}
                onPickPropertyForEdit={(prop, val) => {
                  setStyleProp(prop);
                  setStyleVal(val);
                  setInspectorTab('styles');
                }}
              />
            </TabsContent>
          </Tabs>
        </div>
      </div>

      {/* 底部 Chrome 风格祖先路径面包屑栏 */}
      <div
        data-testid="devtools-dom-breadcrumbs"
        className="flex shrink-0 items-center gap-0.5 overflow-x-auto border-t border-line/60 bg-inset/60 px-2 py-0.5 font-mono text-micro whitespace-nowrap"
      >
        {element.ancestors.map((anc) => (
          <span key={anc.selector} className="inline-flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              onClick={() => selectNode(anc.selector)}
              onMouseEnter={() => sendHover(anc.selector)}
              onMouseLeave={() => sendHover(undefined)}
              className="rounded px-1 py-0.5 text-ink-3 transition-colors hover:bg-hover hover:text-ink"
            >
              {anc.label}
            </button>
            <ChevronRightIcon className="size-2.5 text-ink-4" />
          </span>
        ))}
        <span className="shrink-0 rounded bg-accent-tint/75 px-1.5 py-0.5 font-medium text-accent-ink">
          {element.label}
        </span>
      </div>
    </div>
  );
}
