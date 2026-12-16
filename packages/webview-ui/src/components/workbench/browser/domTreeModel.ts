/**
 * 浏览器 Elements 面板纯数据模型与颜色/样式解析辅助函数。
 */
import type {
  BrowserCssDeclaration,
  BrowserDomElement,
  BrowserDomTreeNode,
} from '@harness-deck/shared';

export const VOID_HTML_TAGS = new Set([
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

export function isCssColorValue(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed === 'transparent') return false;
  return CSS_COLOR_RE.test(trimmed);
}

export function parseInlineStyleDeclarations(raw: string): BrowserCssDeclaration[] {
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
export function buildFallbackDomTree(element: BrowserDomElement): BrowserDomTreeNode {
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

export function patchDomTreeChildren(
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
    const updated = patchDomTreeChildren(child, targetSelector, children, hasMore);
    if (updated !== child) changed = true;
    return updated;
  });
  return changed ? { ...node, children: nextChildren } : node;
}

export function findDomNodeBySelector(
  node: BrowserDomTreeNode | undefined,
  selector: string,
): BrowserDomTreeNode | undefined {
  if (!node) return undefined;
  if (node.selector === selector) return node;
  if (!node.children) return undefined;
  for (const child of node.children) {
    const found = findDomNodeBySelector(child, selector);
    if (found) return found;
  }
  return undefined;
}

/** 刷新选中节点快照时保留先前已懒加载展开的兄弟分支，避免切换选中导致已展开节点突然显示为空。 */
export function mergePreservedDomChildren(
  nextNode: BrowserDomTreeNode,
  prevRoot: BrowserDomTreeNode | undefined,
): BrowserDomTreeNode {
  if (!prevRoot || nextNode.nodeType !== 'element') return nextNode;
  if (nextNode.children && nextNode.children.length > 0) {
    return {
      ...nextNode,
      children: nextNode.children.map((child) => mergePreservedDomChildren(child, prevRoot)),
    };
  }
  if (nextNode.inlineText === undefined && nextNode.childCount > 0) {
    const prevNode = findDomNodeBySelector(prevRoot, nextNode.selector);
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

export interface FlatDomRow {
  readonly key: string;
  readonly node: BrowserDomTreeNode;
  readonly depth: number;
  readonly kind: 'open' | 'close' | 'text' | 'comment' | 'more';
  readonly parentSelector?: string;
}

export function flattenDomTree(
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
    const hasChildren =
      !isVoid &&
      node.inlineText === undefined &&
      (node.childCount > 0 || (node.children?.length ?? 0) > 0);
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

export function formatDomAttrValue(val: string): string {
  return val.length > 96 ? `${val.slice(0, 96)}…` : val;
}
