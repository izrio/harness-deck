/**
 * 对标 Chrome DevTools 的内置浏览器元素面板（BrowserElements）：
 * - 经典双栏布局（底部停靠时左右分栏、侧边停靠时上下分栏）+ 底部祖先路径面包屑栏；
 * - 主区实时可折叠 DOM 树：语法高亮 HTML 标签与属性、单行短文本内联展示、按需懒加载子节点、
 *   悬停联动页面高亮、键盘上下左右遍历/删节点、右键上下文菜单与 DOM 搜索；
 * - 侧栏 Styles / Computed 双标签：Styles 展示 `element.style`（支持复选框启停与实时增改）及
 *   CDP 匹配 CSS 规则/继承规则/来源定位/覆盖删除线；Computed 展示标准 4 层盒模型与完整计算样式过滤。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import type {
  BrowserCssDeclaration,
  BrowserCssRule,
  BrowserDomElement,
  BrowserDomTreeNode,
} from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import { ElementAnnotatePopover } from './ElementAnnotatePopover.tsx';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useT } from '../../i18n.ts';
import { cn } from '../../lib/utils.ts';
import { subscribeBrowserDomChildren } from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  EyeIcon,
  InspectIcon,
  RefreshIcon,
  SearchIcon,
  TargetIcon,
  TrashIcon,
} from '../icons.tsx';
import type { BrowserDevToolsDock } from './BrowserDevTools.tsx';

const VOID_HTML_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

const CSS_COLOR_RE =
  /^(?:#[0-9a-f]{3,8}|(?:rgba?|hsla?|oklch|oklab|lab|lch|color)\([^)]+\))$/iu;

function isColorValue(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed === 'transparent') return false;
  return CSS_COLOR_RE.test(trimmed);
}

function parseInlineStyleDeclarations(raw: string): BrowserCssDeclaration[] {
  if (!raw.trim()) return [];
  const out: BrowserCssDeclaration[] = [];
  for (const part of raw.split(';')) {
    const idx = part.indexOf(':');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    let value = part.slice(idx + 1).trim();
    if (!name || !value) continue;
    let important = false;
    if (/!\s*important$/iu.test(value)) {
      important = true;
      value = value.replace(/!\s*important$/iu, '').trim();
    }
    out.push({ name, value, ...(important ? { important: true } : {}) });
  }
  return out;
}

/** 当测试或旧数据未携带 `domTree` 时，根据 `ancestors` 与 `children` 合成兜底 DOM 树。 */
function buildFallbackDomTree(element: BrowserDomElement): BrowserDomTreeNode {
  const childNodes: BrowserDomTreeNode[] = element.children.map((child) => {
    const tag = child.label.split(/[#.]/u)[0] || 'div';
    return {
      selector: child.selector,
      nodeType: 'element',
      tag,
      label: child.label,
      ...(child.textPreview && child.childCount === 0 ? { inlineText: child.textPreview } : {}),
      childCount: child.childCount,
    };
  });

  let current: BrowserDomTreeNode = {
    selector: element.selector,
    nodeType: 'element',
    tag: element.tag,
    label: element.label,
    attributes: element.attributes,
    ...(element.textPreview && childNodes.length === 0 ? { inlineText: element.textPreview } : {}),
    childCount: childNodes.length,
    ...(childNodes.length > 0 ? { children: childNodes } : {}),
  };

  for (let i = element.ancestors.length - 1; i >= 0; i--) {
    const anc = element.ancestors[i]!;
    const tag = anc.label.split(/[#.]/u)[0] || 'div';
    current = {
      selector: anc.selector,
      nodeType: 'element',
      tag,
      label: anc.label,
      childCount: 1,
      children: [current],
    };
  }
  return current;
}

function patchTreeChildren(
  node: BrowserDomTreeNode,
  targetSelector: string,
  children: readonly BrowserDomTreeNode[],
  hasMore: boolean,
): BrowserDomTreeNode {
  if (node.selector === targetSelector) {
    return {
      ...node,
      children,
      childCount: Math.max(node.childCount, children.length),
      ...(hasMore ? { hasMoreChildren: true } : {}),
    };
  }
  if (!node.children || node.children.length === 0) return node;
  let changed = false;
  const nextChildren = node.children.map((child) => {
    const updated = patchTreeChildren(child, targetSelector, children, hasMore);
    if (updated !== child) changed = true;
    return updated;
  });
  return changed ? { ...node, children: nextChildren } : node;
}

function findNodeBySelector(node: BrowserDomTreeNode | undefined, selector: string): BrowserDomTreeNode | undefined {
  if (!node) return undefined;
  if (node.selector === selector) return node;
  if (!node.children) return undefined;
  for (const child of node.children) {
    const found = findNodeBySelector(child, selector);
    if (found) return found;
  }
  return undefined;
}

/** 刷新选中节点快照时保留先前已懒加载展开的兄弟分支，避免切换选中导致已展开节点突然显示为空。 */
function mergePreservedChildren(
  nextNode: BrowserDomTreeNode,
  prevRoot: BrowserDomTreeNode | undefined,
): BrowserDomTreeNode {
  if (!prevRoot || nextNode.nodeType !== 'element') return nextNode;
  if (nextNode.children && nextNode.children.length > 0) {
    return {
      ...nextNode,
      children: nextNode.children.map((child) => mergePreservedChildren(child, prevRoot)),
    };
  }
  if (nextNode.inlineText === undefined && nextNode.childCount > 0) {
    const prevNode = findNodeBySelector(prevRoot, nextNode.selector);
    if (prevNode?.children && prevNode.children.length > 0) {
      return {
        ...nextNode,
        children: prevNode.children,
        ...(prevNode.hasMoreChildren ? { hasMoreChildren: true } : {}),
      };
    }
  }
  return nextNode;
}

interface FlatDomRow {
  readonly key: string;
  readonly node: BrowserDomTreeNode;
  readonly depth: number;
  readonly kind: 'open' | 'close' | 'text' | 'comment' | 'more';
  readonly parentSelector?: string;
}

function flattenDomTree(
  root: BrowserDomTreeNode | undefined,
  expanded: ReadonlySet<string>,
): FlatDomRow[] {
  if (!root) return [];
  const rows: FlatDomRow[] = [];

  const visit = (node: BrowserDomTreeNode, depth: number, parentSelector?: string) => {
    if (node.nodeType === 'text') {
      rows.push({ key: node.selector, node, depth, kind: 'text', parentSelector });
      return;
    }
    if (node.nodeType === 'comment') {
      rows.push({ key: node.selector, node, depth, kind: 'comment', parentSelector });
      return;
    }
    if (node.nodeType !== 'element') return;

    const tag = node.tag || 'div';
    const isVoid = VOID_HTML_TAGS.has(tag);
    const hasChildren = !isVoid && node.inlineText === undefined && (node.childCount > 0 || (node.children?.length ?? 0) > 0);
    const isExpanded = hasChildren && expanded.has(node.selector);

    rows.push({ key: node.selector, node, depth, kind: 'open', parentSelector });

    if (isExpanded) {
      const children = node.children ?? [];
      for (const child of children) {
        visit(child, depth + 1, node.selector);
      }
      if (node.hasMoreChildren) {
        rows.push({
          key: `${node.selector}::__more`,
          node,
          depth: depth + 1,
          kind: 'more',
          parentSelector: node.selector,
        });
      }
      rows.push({
        key: `${node.selector}::__close`,
        node,
        depth,
        kind: 'close',
        parentSelector,
      });
    }
  };

  visit(root, 0);
  return rows;
}

function formatAttrValue(val: string): string {
  return val.length > 96 ? `${val.slice(0, 96)}…` : val;
}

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
  const [styleFilter, setStyleFilter] = useState('');
  const [computedFilter, setComputedFilter] = useState('');
  const [showAllComputed, setShowAllComputed] = useState(false);
  const [styleProp, setStyleProp] = useState('');
  const [styleVal, setStyleVal] = useState('');
  const [disabledInline, setDisabledInline] = useState<
    Record<string, Record<string, { readonly value: string; readonly important?: boolean }>>
  >({});
  const [copiedKey, setCopiedKey] = useState<'selector' | 'html' | null>(null);

  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lastHoverSentRef = useRef<string | undefined>(undefined);
  const selectedRowRef = useRef<HTMLDivElement | null>(null);
  const domSearchInputRef = useRef<HTMLInputElement | null>(null);

  // 当选中元素更新时，刷新 DOM 树（保留已懒加载的兄弟分支）并自动展开从 html 到目标节点的路径
  useEffect(() => {
    if (!element) {
      setTreeRoot(undefined);
      return;
    }
    const nextTree = element.domTree ?? buildFallbackDomTree(element);
    setTreeRoot((prev) => mergePreservedChildren(nextTree, prev));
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
        prev ? patchTreeChildren(prev, event.selector, event.children, Boolean(event.hasMore)) : prev,
      );
      setExpanded((prev) => {
        if (prev.has(event.selector)) return prev;
        const next = new Set(prev);
        next.add(event.selector);
        return next;
      });
    });
  }, []);

  // 选中节点变化时自动滚动到视野内
  useEffect(() => {
    if (selectedRowRef.current && typeof selectedRowRef.current.scrollIntoView === 'function') {
      selectedRowRef.current.scrollIntoView({ block: 'nearest' });
    }
  }, [element?.selector]);

  useEffect(() => {
    return () => {
      if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    };
  }, []);

  const copy = useCallback((key: 'selector' | 'html', value: string) => {
    void navigator.clipboard?.writeText(value).catch(() => undefined);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1_500);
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
    (selector: string, scrollIntoView = false) => {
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

  const rows = useMemo(() => flattenDomTree(treeRoot, expanded), [treeRoot, expanded]);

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

  const applyStyle = (event: FormEvent) => {
    event.preventDefault();
    if (readOnly || !running) return;
    const prop = styleProp.trim();
    if (!prop) return;
    const val = styleVal.trim();
    setDisabledInline((prev) => {
      const cur = prev[element.selector];
      if (!cur || !(prop in cur)) return prev;
      const nextMap = { ...cur };
      delete nextMap[prop];
      return { ...prev, [element.selector]: nextMap };
    });
    postToHost({
      type: 'browserEditElementStyle',
      payload: { selector: element.selector, property: prop, value: val },
    });
    setStyleProp('');
    setStyleVal('');
  };

  const toggleInlineDeclaration = (
    propName: string,
    currentValue: string,
    important: boolean,
    currentlyDisabled: boolean,
  ) => {
    if (readOnly || !running) return;
    if (currentlyDisabled) {
      const saved = disabledInline[element.selector]?.[propName];
      const restoreImportant = saved?.important ?? important;
      const restoreVal = restoreImportant ? `${currentValue} !important` : currentValue;
      setDisabledInline((prev) => {
        const cur = prev[element.selector];
        if (!cur) return prev;
        const nextMap = { ...cur };
        delete nextMap[propName];
        return { ...prev, [element.selector]: nextMap };
      });
      postToHost({
        type: 'browserEditElementStyle',
        payload: { selector: element.selector, property: propName, value: restoreVal },
      });
    } else {
      setDisabledInline((prev) => ({
        ...prev,
        [element.selector]: {
          ...(prev[element.selector] ?? {}),
          [propName]: { value: currentValue, ...(important ? { important: true } : {}) },
        },
      }));
      postToHost({
        type: 'browserEditElementStyle',
        payload: { selector: element.selector, property: propName, value: '' },
      });
    }
  };

  // 构建 Styles 面板的 element.style 声明列表（合并当前生效 + 本地临时勾选禁用的项）
  const cdpInlineRule = element.matchedRules?.find((r) => r.origin === 'inline');
  const activeInlineDecls = cdpInlineRule
    ? cdpInlineRule.declarations
    : parseInlineStyleDeclarations(element.inlineStyle);
  const disabledForEl = disabledInline[element.selector] ?? {};
  const mergedInlineDecls: BrowserCssDeclaration[] = [
    ...activeInlineDecls,
    ...Object.entries(disabledForEl)
      .filter(([name]) => !activeInlineDecls.some((d) => d.name.toLowerCase() === name.toLowerCase()))
      .map(([name, saved]): BrowserCssDeclaration => ({
        name,
        value: saved.value,
        ...(saved.important ? { important: true } : {}),
        disabled: true,
      })),
  ];

  const nonInlineRules: readonly BrowserCssRule[] = (element.matchedRules ?? []).filter(
    (rule) => rule.origin !== 'inline',
  );

  const styleQuery = styleFilter.trim().toLowerCase();
  const filteredInlineDecls = styleQuery
    ? mergedInlineDecls.filter(
        (d) => d.name.toLowerCase().includes(styleQuery) || d.value.toLowerCase().includes(styleQuery),
      )
    : mergedInlineDecls;

  const filteredMatchedRules = styleQuery
    ? nonInlineRules
        .map((rule) => {
          const selHit = rule.selector.toLowerCase().includes(styleQuery);
          const decls = selHit
            ? rule.declarations
            : rule.declarations.filter(
                (d) => d.name.toLowerCase().includes(styleQuery) || d.value.toLowerCase().includes(styleQuery),
              );
          return decls.length > 0 ? { ...rule, declarations: decls } : undefined;
        })
        .filter((r): r is BrowserCssRule => Boolean(r))
    : nonInlineRules;

  const computedSource =
    (showAllComputed || computedFilter.trim().length > 0) && element.allComputedStyles
      ? element.allComputedStyles
      : element.computedStyles;
  const computedQuery = computedFilter.trim().toLowerCase();
  const computedEntries = Object.entries(computedSource)
    .filter(([k, v]) => {
      if (!computedQuery) return true;
      return k.toLowerCase().includes(computedQuery) || v.toLowerCase().includes(computedQuery);
    })
    .sort(([a], [b]) => a.localeCompare(b));

  const selectedNodeFromTree = findNodeBySelector(treeRoot, element.selector);

  return (
    <div
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
      data-testid="devtools-elements-pane"
    >
      {/* 主分栏：底部停靠时左右分栏（DOM 树 | Styles/Computed）；左右停靠时上下分栏 */}
      <div
        className={cn(
          'flex min-h-0 flex-1 overflow-hidden',
          isWide ? 'flex-row' : 'flex-col',
        )}
      >
        {/* 左侧/顶部：Chrome 风格 DOM 树 */}
        <div
          className={cn(
            'flex min-h-0 min-w-0 flex-col overflow-hidden',
            isWide ? 'flex-[1.35] border-r border-line/70' : 'flex-[1.15] border-b border-line/70',
          )}
        >
          {/* 精简工具条：DOM 搜索 + 刷新 + 复制选择器/HTML + 滚动到元素 + 高亮开关 */}
          <div className="flex shrink-0 items-center gap-1 border-b border-line/50 bg-inset/40 px-1.5 py-1">
            <form onSubmit={handleDomSearch} className="relative min-w-0 flex-1">
              <SearchIcon className="pointer-events-none absolute top-1/2 left-1.5 size-3 -translate-y-1/2 text-ink-3" />
              <Input
                ref={domSearchInputRef}
                size="xs"
                data-testid="devtools-dom-search"
                value={domSearch}
                onChange={(e) => setDomSearch(e.target.value)}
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
                onClick={() => copy('selector', element.selector)}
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
                onClick={() => selectNode(element.selector, true)}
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
              onKeyDown={handleTreeKeyDown}
              onMouseLeave={() => sendHover(undefined)}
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
                      onClick={() => selectNode(row.node.selector)}
                      onMouseEnter={() => sendHover(row.node.selector)}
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
                        onClick={() => selectNode(node.selector)}
                        onDoubleClick={() => {
                          if (hasChildren) toggleExpand(node);
                        }}
                        onMouseEnter={() => sendHover(node.selector)}
                        className={cn(
                          'group flex cursor-default items-center pr-2 whitespace-nowrap',
                          isSelected
                            ? 'bg-accent-tint/85 text-ink'
                            : 'hover:bg-hover/75',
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
                              toggleExpand(node);
                            }}
                            className="mr-0.5 inline-flex size-3.5 shrink-0 items-center justify-center rounded text-ink-3 hover:bg-hover-2 hover:text-ink"
                          >
                            {isExpanded ? (
                              <ChevronDownIcon className="size-2.5" />
                            ) : (
                              <ChevronRightIcon className="size-2.5" />
                            )}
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
                                  {formatAttrValue(attr.value)}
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
                        {isSelected ? (
                          <span className="ml-2 text-micro text-ink-3">== $0</span>
                        ) : null}
                      </div>
                    </ContextMenuTrigger>
                    <ContextMenuContent className="w-44">
                      <ContextMenuItem onSelect={() => copy('selector', node.selector)}>
                        <CopyIcon className="size-3.5" />
                        <span>{t('wb.browser.inspectCopySelector')}</span>
                      </ContextMenuItem>
                      <ContextMenuItem
                        disabled={!isSelected}
                        onSelect={() => copy('html', element.outerHtml)}
                      >
                        <CopyIcon className="size-3.5" />
                        <span>{t('wb.browser.inspectCopyHtml')}</span>
                      </ContextMenuItem>
                      <ContextMenuItem
                        disabled={!running || readOnly}
                        onSelect={() => selectNode(node.selector, true)}
                      >
                        <TargetIcon className="size-3.5" />
                        <span>{t('wb.browser.inspectScroll')}</span>
                      </ContextMenuItem>
                      <ContextMenuSeparator />
                      <ContextMenuItem
                        disabled={!running || readOnly || node.selector === 'html' || node.selector === 'body'}
                        onSelect={() => deleteNode(node.selector)}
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

            {/* Styles 标签页：element.style + 匹配 CSS 规则 + 继承规则 */}
            <TabsContent
              value="styles"
              className="mt-0 flex min-h-0 flex-1 flex-col overflow-hidden data-[state=inactive]:hidden"
            >
              <div className="flex shrink-0 items-center gap-1 border-b border-line/50 bg-inset/35 px-1.5 py-1">
                <Input
                  size="xs"
                  value={styleFilter}
                  onChange={(e) => setStyleFilter(e.target.value)}
                  placeholder={t('wb.browser.elements.filterStyles')}
                  aria-label={t('wb.browser.elements.filterStyles')}
                  className="min-w-0 flex-1 bg-surface/80 font-mono text-micro"
                />
              </div>

              <ScrollArea className="min-h-0 flex-1">
                <div className="divide-y divide-line/50 font-mono text-caption" data-testid="devtools-styles-list">
                  {/* 1. element.style 实时编辑区块 */}
                  <div className="px-2 py-1.5">
                    <div className="text-ink-2">
                      <span className="text-ink">element.style</span>
                      <span className="text-ink-3"> {'{'}</span>
                    </div>

                    {filteredInlineDecls.map((decl) => {
                      const isDisabled = Boolean(decl.disabled);
                      return (
                        <div
                          key={`${decl.name}:${decl.value}`}
                          className={cn(
                            'group flex items-center gap-1.5 pl-3 leading-[18px]',
                            isDisabled && 'opacity-50',
                          )}
                        >
                          <Checkbox
                            checked={!isDisabled}
                            disabled={!running || readOnly}
                            aria-label={`Toggle ${decl.name}`}
                            onCheckedChange={() =>
                              toggleInlineDeclaration(decl.name, decl.value, Boolean(decl.important), isDisabled)
                            }
                            className="size-3 shrink-0"
                          />
                          <button
                            type="button"
                            onClick={() => {
                              setStyleProp(decl.name);
                              setStyleVal(decl.important ? `${decl.value} !important` : decl.value);
                            }}
                            className={cn(
                              'min-w-0 flex-1 truncate text-left hover:underline',
                              (isDisabled || decl.overridden) && 'line-through',
                            )}
                          >
                            <span className="text-dom-attr-name">{decl.name}</span>
                            <span className="text-ink-3">: </span>
                            <CssValueWithSwatch value={decl.value} />
                            {decl.important ? <span className="text-orange"> !important</span> : null}
                            <span className="text-ink-3">;</span>
                          </button>
                        </div>
                      );
                    })}

                    {/* 行内样式快速新增/修改表单 */}
                    <form
                      onSubmit={applyStyle}
                      className="mt-1 flex items-center gap-1 pl-3"
                      data-testid="devtools-style-form"
                    >
                      <Input
                        size="xs"
                        data-testid="devtools-style-prop"
                        value={styleProp}
                        onChange={(e) => setStyleProp(e.target.value)}
                        placeholder={t('wb.browser.inspectAddStyleProp')}
                        disabled={!running || readOnly}
                        className="min-w-0 flex-1 bg-surface/90 font-mono text-micro"
                      />
                      <Input
                        size="xs"
                        data-testid="devtools-style-val"
                        value={styleVal}
                        onChange={(e) => setStyleVal(e.target.value)}
                        placeholder={t('wb.browser.inspectAddStyleVal')}
                        disabled={!running || readOnly}
                        className="min-w-0 flex-1 bg-surface/90 font-mono text-micro"
                      />
                      <Button
                        type="submit"
                        size="xs"
                        variant="secondary"
                        disabled={!running || readOnly || !styleProp.trim()}
                      >
                        {t('wb.browser.inspectApplyStyle')}
                      </Button>
                    </form>

                    <div className="text-ink-3">{'}'}</div>
                  </div>

                  {/* 2. CDP 匹配的 CSS 规则与继承规则 */}
                  {filteredMatchedRules.map((rule, ruleIdx) => {
                    const prevRule = ruleIdx > 0 ? filteredMatchedRules[ruleIdx - 1] : undefined;
                    const showInheritedHeader =
                      rule.origin === 'inherited' &&
                      (prevRule?.origin !== 'inherited' || prevRule.inheritedFrom !== rule.inheritedFrom);
                    const isUa = rule.origin === 'user-agent';
                    return (
                      <div key={`${rule.selector}-${rule.source ?? ruleIdx}-${ruleIdx}`}>
                        {showInheritedHeader ? (
                          <div className="border-b border-line/40 bg-inset/75 px-2 py-0.5 font-sans text-micro text-ink-2">
                            {t('wb.browser.elements.inheritedFrom', rule.inheritedFrom ?? '')}
                          </div>
                        ) : null}
                        <div className={cn('px-2 py-1.5', isUa && 'bg-inset/25')}>
                          <div className="flex items-baseline justify-between gap-2">
                            <span
                              className={cn(
                                'min-w-0 break-all',
                                isUa ? 'text-ink-3' : 'text-ink',
                              )}
                            >
                              {rule.selector}
                              <span className="text-ink-3"> {'{'}</span>
                            </span>
                            {rule.source ? (
                              <span
                                className="shrink-0 text-micro text-ink-3 underline decoration-line"
                                title={rule.source}
                              >
                                {rule.source}
                              </span>
                            ) : null}
                          </div>
                          <div className="pl-3">
                            {rule.declarations.map((decl, declIdx) => (
                              <div
                                key={`${decl.name}-${declIdx}`}
                                className={cn(
                                  'leading-[18px] break-all',
                                  (decl.overridden || decl.disabled) && 'line-through opacity-55',
                                )}
                              >
                                <span className="text-dom-attr-name">{decl.name}</span>
                                <span className="text-ink-3">: </span>
                                <CssValueWithSwatch value={decl.value} />
                                {decl.important ? <span className="text-orange"> !important</span> : null}
                                <span className="text-ink-3">;</span>
                              </div>
                            ))}
                          </div>
                          <div className="text-ink-3">{'}'}</div>
                        </div>
                      </div>
                    );
                  })}

                  {/* 3. 如果没有 CDP 匹配规则（如纯前端单测 mock），底部平滑展示关键计算样式 */}
                  {nonInlineRules.length === 0 && Object.keys(element.computedStyles).length > 0 ? (
                    <div className="px-2 py-1.5">
                      <div className="mb-0.5 font-sans text-micro text-ink-3">
                        {t('wb.browser.elements.computed')}
                      </div>
                      {Object.entries(element.computedStyles)
                        .filter(([k, v]) => !styleQuery || k.toLowerCase().includes(styleQuery) || v.toLowerCase().includes(styleQuery))
                        .map(([prop, val]) => (
                          <button
                            key={prop}
                            type="button"
                            onClick={() => {
                              setStyleProp(prop);
                              setStyleVal(val);
                            }}
                            className="flex w-full items-center justify-between gap-2 rounded px-1 py-0.5 text-left hover:bg-hover"
                          >
                            <span className="shrink-0 text-dom-attr-name">{prop}</span>
                            <span className="min-w-0 truncate text-ink">
                              <CssValueWithSwatch value={val} />
                            </span>
                          </button>
                        ))}
                    </div>
                  ) : null}
                </div>
              </ScrollArea>
            </TabsContent>

            {/* Computed 标签页：标准 Chrome 4 层盒模型 + 完整可过滤计算样式 */}
            <TabsContent
              value="computed"
              className="mt-0 flex min-h-0 flex-1 flex-col overflow-hidden data-[state=inactive]:hidden"
            >
              <ScrollArea className="min-h-0 flex-1">
                <div className="space-y-2 p-2">
                  {/* 4 层盒模型：margin -> border -> padding -> content */}
                  {element.boxModel ? (
                    <ChromeBoxModel
                      margin={element.boxModel.margin}
                      border={element.boxModel.border}
                      padding={element.boxModel.padding}
                      width={element.rect.width}
                      height={element.rect.height}
                    />
                  ) : null}

                  {/* 计算样式过滤栏 + Show all */}
                  <div className="flex items-center gap-2">
                    <Input
                      size="xs"
                      data-testid="devtools-computed-filter"
                      value={computedFilter}
                      onChange={(e) => setComputedFilter(e.target.value)}
                      placeholder={t('wb.browser.elements.filterStyles')}
                      aria-label={t('wb.browser.elements.filterStyles')}
                      className="min-w-0 flex-1 bg-surface/80 font-mono text-micro"
                    />
                    {element.allComputedStyles ? (
                      <label className="flex shrink-0 cursor-pointer items-center gap-1 text-micro text-ink-2 select-none">
                        <Checkbox
                          checked={showAllComputed}
                          onCheckedChange={(v) => setShowAllComputed(Boolean(v))}
                          className="size-3.5"
                        />
                        <span>{t('wb.browser.elements.showAll')}</span>
                      </label>
                    ) : null}
                  </div>

                  {/* 计算样式列表 */}
                  <div
                    className="divide-y divide-line/40 overflow-hidden rounded-md border border-line/60 bg-surface/60 font-mono text-micro"
                    data-testid="devtools-computed-list"
                  >
                    {computedEntries.map(([prop, val]) => (
                      <button
                        key={prop}
                        type="button"
                        onClick={() => {
                          setStyleProp(prop);
                          setStyleVal(val);
                          setInspectorTab('styles');
                        }}
                        className="flex w-full items-center justify-between gap-2 px-2 py-0.5 text-left transition-colors hover:bg-hover"
                      >
                        <span className="shrink-0 text-dom-attr-name">{prop}</span>
                        <span className="min-w-0 truncate text-ink">
                          <CssValueWithSwatch value={val} />
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              </ScrollArea>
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

function CssValueWithSwatch({ value }: { readonly value: string }): ReactNode {
  const showSwatch = isColorValue(value);
  return (
    <span className="inline-flex items-center gap-1 align-baseline text-ink">
      {showSwatch ? (
        <span
          aria-hidden="true"
          className="inline-block size-2.5 shrink-0 translate-y-[1px] rounded-xs border border-line-strong"
          style={{ backgroundColor: value }}
        />
      ) : null}
      <span>{value}</span>
    </span>
  );
}

function boxNum(n: number): string {
  return n === 0 ? '‒' : String(n);
}

function ChromeBoxModel({
  margin,
  border,
  padding,
  width,
  height,
}: {
  readonly margin: readonly [number, number, number, number];
  readonly border: readonly [number, number, number, number];
  readonly padding: readonly [number, number, number, number];
  readonly width: number;
  readonly height: number;
}) {
  return (
    <div
      data-testid="devtools-box-model"
      className="mx-auto max-w-[280px] rounded border border-dashed border-orange/55 bg-orange-tint/35 px-1.5 py-1 text-center font-mono text-micro leading-tight text-ink-2 tabular-nums select-none"
    >
      <div className="grid grid-cols-[34px_1fr_34px] items-center">
        <span className="text-left text-label text-ink-3">margin</span>
        <span>{boxNum(margin[0])}</span>
        <span />
      </div>
      <div className="my-0.5 grid grid-cols-[20px_1fr_20px] items-center gap-0.5">
        <span>{boxNum(margin[3])}</span>
        <div className="rounded border border-dom-box-border/65 bg-dom-box-border-tint/80 px-1.5 py-1">
          <div className="grid grid-cols-[34px_1fr_34px] items-center">
            <span className="text-left text-label text-ink-3">border</span>
            <span>{boxNum(border[0])}</span>
            <span />
          </div>
          <div className="my-0.5 grid grid-cols-[18px_1fr_18px] items-center gap-0.5">
            <span>{boxNum(border[3])}</span>
            <div className="rounded border border-green/55 bg-green-tint/35 px-1.5 py-1">
              <div className="grid grid-cols-[38px_1fr_38px] items-center">
                <span className="text-left text-label text-ink-3">padding</span>
                <span>{boxNum(padding[0])}</span>
                <span />
              </div>
              <div className="my-0.5 grid grid-cols-[18px_1fr_18px] items-center gap-0.5">
                <span>{boxNum(padding[3])}</span>
                <div className="rounded border border-accent/55 bg-accent-tint/65 px-2 py-1 font-medium text-accent-ink">
                  {width} × {height}
                </div>
                <span>{boxNum(padding[1])}</span>
              </div>
              <div>{boxNum(padding[2])}</div>
            </div>
            <span>{boxNum(border[1])}</span>
          </div>
          <div>{boxNum(border[2])}</div>
        </div>
        <span>{boxNum(margin[1])}</span>
      </div>
      <div>{boxNum(margin[2])}</div>
    </div>
  );
}
