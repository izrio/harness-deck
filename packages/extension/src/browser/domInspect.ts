/**
 * 内置浏览器 Elements 面板后端辅助模块（domInspect）：
 * - 提供在目标页面内执行的 DOM 树序列化、懒加载子节点与 DOM 搜索脚本；
 * - 将 CDP `CSS.getMatchedStylesForNode` 原始数据转换为 Chrome DevTools 风格的规则列表
 *   （含 `element.style`、匹配规则、继承规则、来源文件名:行号与被覆盖删除线计算）。
 */
import type { BrowserCssDeclaration, BrowserCssRule } from '@harness-deck/shared';

const INHERITED_CSS_PROPS = new Set([
  'border-collapse',
  'border-spacing',
  'caption-side',
  'color',
  'color-scheme',
  'cursor',
  'direction',
  'empty-cells',
  'font',
  'font-family',
  'font-feature-settings',
  'font-kerning',
  'font-size',
  'font-style',
  'font-variant',
  'font-variation-settings',
  'font-weight',
  'hyphens',
  'letter-spacing',
  'line-height',
  'list-style',
  'list-style-image',
  'list-style-position',
  'list-style-type',
  'overflow-wrap',
  'pointer-events',
  'quotes',
  'tab-size',
  'text-align',
  'text-indent',
  'text-rendering',
  'text-shadow',
  'text-transform',
  'user-select',
  'visibility',
  'white-space',
  'word-break',
  'word-spacing',
  'word-wrap',
  'writing-mode',
  '-webkit-font-smoothing',
  '-webkit-text-fill-color',
  '-webkit-user-select',
]);

export function isInheritedCssProperty(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.startsWith('--') || INHERITED_CSS_PROPS.has(lower);
}

/** 公共 DOM 选择器与单节点序列化片段（供页面内 Runtime.evaluate 复用）。 */
const DOM_HELPERS_SNIPPET = `
  const esc = (s) => (typeof CSS !== 'undefined' && typeof CSS.escape === 'function')
    ? CSS.escape(s)
    : String(s).replace(/([^a-zA-Z0-9_-])/g, '\\\\$1');

  const labelOf = (node) => {
    const tag = node.tagName.toLowerCase();
    const idPart = node.id ? '#' + node.id : '';
    const cls = typeof node.className === 'string'
      ? node.className.trim().split(/\\s+/).filter(Boolean).slice(0, 3)
      : [];
    const clsPart = cls.length ? '.' + cls.join('.') : '';
    return tag + idPart + clsPart;
  };

  const selectorOf = (node) => {
    if (!node || node.nodeType !== 1) return '';
    if (node === document.documentElement) return 'html';
    if (node === document.body) return 'body';
    if (node === document.head) return 'head';
    if (node.id && document.querySelectorAll('#' + esc(node.id)).length === 1) {
      return '#' + esc(node.id);
    }
    const parts = [];
    let cur = node;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 16) {
      if (cur === document.body) {
        parts.unshift('body');
        break;
      }
      if (cur === document.head) {
        parts.unshift('head');
        break;
      }
      if (cur === document.documentElement) {
        parts.unshift('html');
        break;
      }
      if (cur.id && document.querySelectorAll('#' + esc(cur.id)).length === 1) {
        parts.unshift('#' + esc(cur.id));
        break;
      }
      const tag = cur.tagName.toLowerCase();
      let idx = 1;
      let sib = cur.previousElementSibling;
      while (sib) {
        if (sib.tagName === cur.tagName) idx++;
        sib = sib.previousElementSibling;
      }
      let sameTagCount = idx;
      sib = cur.nextElementSibling;
      while (sib) {
        if (sib.tagName === cur.tagName) {
          sameTagCount++;
          break;
        }
        sib = sib.nextElementSibling;
      }
      parts.unshift(sameTagCount > 1 ? tag + ':nth-of-type(' + idx + ')' : tag);
      cur = cur.parentElement;
      depth++;
    }
    return parts.join(' > ');
  };

  const RAW_TEXT_TAGS = { style: 1, script: 1, noscript: 1, template: 1 };

  const meaningfulChildNodes = (el) => {
    const out = [];
    const nodes = el.childNodes || [];
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (n.nodeType === 1) {
        out.push(n);
      } else if (n.nodeType === 3) {
        if (String(n.nodeValue || '').trim().length > 0) out.push(n);
      } else if (n.nodeType === 8) {
        out.push(n);
      }
    }
    return out;
  };

  const directTextOf = (el) => {
    const tag = el.tagName.toLowerCase();
    if (RAW_TEXT_TAGS[tag]) return '';
    let buf = '';
    const nodes = el.childNodes || [];
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (n.nodeType === 3) {
        const t = String(n.nodeValue || '').replace(/\\s+/g, ' ').trim();
        if (t) buf += (buf ? ' ' : '') + t;
      }
    }
    return buf.slice(0, 80);
  };

  const attrsOf = (el, maxAttrs) => Array.from(el.attributes || []).slice(0, maxAttrs).map((a) => ({
    name: a.name,
    value: String(a.value || '').slice(0, 300),
  }));

  const serializeDomChildList = (parentEl, expandSet, maxChildren, parentSelector) => {
    const raw = meaningfulChildNodes(parentEl);
    const limit = maxChildren || 120;
    const slice = raw.slice(0, limit);
    const items = [];
    for (let i = 0; i < slice.length; i++) {
      const child = slice[i];
      if (child.nodeType === 1) {
        items.push(serializeTreeNode(child, expandSet));
      } else if (child.nodeType === 3) {
        const text = String(child.nodeValue || '').replace(/\\s+/g, ' ').trim().slice(0, 240);
        items.push({
          selector: parentSelector + '::__text_' + i,
          nodeType: 'text',
          text,
          childCount: 0,
        });
      } else if (child.nodeType === 8) {
        const text = String(child.nodeValue || '').trim().slice(0, 200);
        items.push({
          selector: parentSelector + '::__comment_' + i,
          nodeType: 'comment',
          text,
          childCount: 0,
        });
      }
    }
    return { items, hasMore: raw.length > limit };
  };

  const serializeTreeNode = (el, expandSet) => {
    const tag = el.tagName.toLowerCase();
    const sel = selectorOf(el);
    const childrenRaw = meaningfulChildNodes(el);
    const childCount = childrenRaw.length;
    let inlineText;
    if (
      !RAW_TEXT_TAGS[tag] &&
      childCount === 1 &&
      childrenRaw[0].nodeType === 3
    ) {
      const t = String(childrenRaw[0].nodeValue || '').replace(/\\s+/g, ' ').trim();
      if (t.length > 0 && t.length <= 80) {
        inlineText = t;
      }
    }
    const base = {
      selector: sel,
      nodeType: 'element',
      tag,
      label: labelOf(el),
      attributes: attrsOf(el, 16),
      ...(inlineText !== undefined ? { inlineText } : {}),
      childCount: inlineText !== undefined ? 0 : childCount,
    };
    if (expandSet && expandSet.has(el) && inlineText === undefined && childCount > 0) {
      const { items, hasMore } = serializeDomChildList(el, expandSet, 120, sel);
      base.children = items;
      if (hasMore) base.hasMoreChildren = true;
    }
    return base;
  };
`;

/** 序列化选中元素（含 DOM 树路径、盒模型、属性与计算样式）。 */
export const DOM_INSPECT_SERIALIZER = `function serializeElement(el, options) {
  if (!el || el.nodeType !== 1) return null;
  const includeDetail = !options || options.includeDetail !== false;
  ${DOM_HELPERS_SNIPPET}
  const rect = el.getBoundingClientRect();
  const cs = window.getComputedStyle(el);
  const px = (v) => Math.round(parseFloat(v) || 0);
  const styleKeys = [
    'display', 'position', 'width', 'height', 'color', 'background-color',
    'font-family', 'font-size', 'font-weight', 'line-height',
    'margin', 'padding', 'border', 'border-radius',
    'flex-direction', 'justify-content', 'align-items', 'gap',
    'z-index', 'opacity', 'overflow'
  ];
  const computedStyles = {};
  for (const k of styleKeys) {
    const val = cs.getPropertyValue(k);
    if (val) computedStyles[k] = val;
  }
  let allComputedStyles;
  if (includeDetail) {
    allComputedStyles = {};
    for (let i = 0; i < cs.length; i++) {
      const prop = cs[i];
      if (!prop || prop.startsWith('-webkit-')) continue;
      const val = cs.getPropertyValue(prop);
      if (val) allComputedStyles[prop] = val;
    }
  }
  const attributes = attrsOf(el, 30);
  const ancestors = [];
  let anc = el.parentElement;
  while (anc && anc.nodeType === 1 && ancestors.length < 16) {
    ancestors.unshift({ label: labelOf(anc), selector: selectorOf(anc) });
    anc = anc.parentElement;
  }
  const children = Array.from(el.children || []).slice(0, 40).map((child) => {
    const txt = directTextOf(child);
    return {
      label: labelOf(child),
      selector: selectorOf(child),
      childCount: child.children ? child.children.length : 0,
      ...(txt ? { textPreview: txt } : {})
    };
  });
  const classes = typeof el.className === 'string'
    ? el.className.trim().split(/\\s+/).filter(Boolean).slice(0, 20)
    : [];
  const textPreview = directTextOf(el);
  const rawHtml = String(el.outerHTML || '');
  const outerHtml = rawHtml.length > 2000 ? rawHtml.slice(0, 2000) + '…' : rawHtml;

  let domTree;
  let doctype;
  if (includeDetail && document.documentElement) {
    const expandSet = new Set();
    let cur = el;
    while (cur && cur.nodeType === 1) {
      expandSet.add(cur);
      cur = cur.parentElement;
    }
    expandSet.add(document.documentElement);
    if (document.body) expandSet.add(document.body);
    domTree = serializeTreeNode(document.documentElement, expandSet);
    if (document.doctype && document.doctype.name) {
      doctype = '<!DOCTYPE ' + document.doctype.name + '>';
    }
  }

  return {
    tag: el.tagName.toLowerCase(),
    ...(el.id ? { id: el.id } : {}),
    classes,
    selector: selectorOf(el),
    label: labelOf(el),
    rect: {
      x: Math.round(rect.left),
      y: Math.round(rect.top),
      width: Math.round(rect.width),
      height: Math.round(rect.height)
    },
    boxModel: {
      margin: [px(cs.marginTop), px(cs.marginRight), px(cs.marginBottom), px(cs.marginLeft)],
      border: [px(cs.borderTopWidth), px(cs.borderRightWidth), px(cs.borderBottomWidth), px(cs.borderLeftWidth)],
      padding: [px(cs.paddingTop), px(cs.paddingRight), px(cs.paddingBottom), px(cs.paddingLeft)]
    },
    attributes,
    inlineStyle: el.getAttribute('style') || '',
    computedStyles,
    ...(allComputedStyles ? { allComputedStyles } : {}),
    ...(textPreview ? { textPreview } : {}),
    outerHtml,
    ancestors,
    children,
    ...(domTree ? { domTree } : {}),
    ...(doctype ? { doctype } : {}),
  };
}`;

export function buildGetDomChildrenScript(selector: string): string {
  return `(() => {
    ${DOM_HELPERS_SNIPPET}
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el || el.nodeType !== 1) return { children: [], hasMore: false };
    const { items, hasMore } = serializeDomChildList(el, null, 120, selectorOf(el));
    return { children: items, hasMore };
  })()`;
}

export function buildSearchDomScript(query: string): string {
  return `(() => {
    ${DOM_HELPERS_SNIPPET}
    const q = ${JSON.stringify(query.trim())};
    if (!q) return null;
    try {
      const direct = document.querySelector(q);
      if (direct && direct.nodeType === 1) return selectorOf(direct);
    } catch {}
    const lower = q.toLowerCase();
    const all = document.querySelectorAll('*');
    for (let i = 0; i < all.length && i < 4000; i++) {
      const el = all[i];
      const tag = el.tagName.toLowerCase();
      if (tag === lower) return selectorOf(el);
      if (el.id && el.id.toLowerCase().includes(lower)) return selectorOf(el);
      if (typeof el.className === 'string' && el.className.toLowerCase().includes(lower)) return selectorOf(el);
      const dt = directTextOf(el);
      if (dt && dt.toLowerCase().includes(lower)) return selectorOf(el);
    }
    return null;
  })()`;
}

interface RawCdpCssProperty {
  readonly name?: unknown;
  readonly value?: unknown;
  readonly important?: unknown;
  readonly disabled?: unknown;
  readonly parsedOk?: unknown;
  readonly text?: unknown;
}

interface RawCdpCssStyle {
  readonly cssProperties?: readonly RawCdpCssProperty[];
  readonly range?: { readonly startLine?: unknown };
}

interface RawCdpRuleMatch {
  readonly rule?: {
    readonly styleSheetId?: unknown;
    readonly selectorList?: { readonly text?: unknown };
    readonly origin?: unknown;
    readonly style?: RawCdpCssStyle;
  };
}

interface RawCdpInheritedEntry {
  readonly inlineStyle?: RawCdpCssStyle;
  readonly matchedCSSRules?: readonly RawCdpRuleMatch[];
}

export interface RawCdpMatchedStyles {
  readonly inlineStyle?: RawCdpCssStyle;
  readonly matchedCSSRules?: readonly RawCdpRuleMatch[];
  readonly inherited?: readonly RawCdpInheritedEntry[];
}

function formatCssSource(
  origin: string,
  styleSheetId: string | undefined,
  startLine: number | undefined,
  styleSheetUrls: ReadonlyMap<string, string>,
): string {
  if (origin === 'user-agent') return 'user agent stylesheet';
  const rawUrl = styleSheetId ? styleSheetUrls.get(styleSheetId) : undefined;
  const line = typeof startLine === 'number' && Number.isFinite(startLine) ? startLine + 1 : undefined;
  if (!rawUrl) {
    return line ? `<style>:${line}` : '<style>';
  }
  let short = rawUrl;
  try {
    const parsed = new URL(rawUrl);
    const segs = parsed.pathname.split('/').filter(Boolean);
    short = segs.at(-1) || parsed.hostname || rawUrl;
  } catch {
    short = rawUrl.split(/[\\/]/u).pop() || rawUrl;
  }
  return line ? `${short}:${line}` : short;
}

function extractDeclarations(
  style: RawCdpCssStyle | undefined,
  options?: { readonly inheritedOnly?: boolean },
): BrowserCssDeclaration[] {
  if (!style || !Array.isArray(style.cssProperties)) return [];
  const out: BrowserCssDeclaration[] = [];
  const seen = new Set<string>();
  for (const prop of style.cssProperties) {
    if (!prop || typeof prop.name !== 'string' || typeof prop.value !== 'string') continue;
    // 跳过 CDP 返回的冗余拆分/无文本占位属性，仅保留真实声明（带 text 或非空有效声明）
    if (prop.parsedOk === false) continue;
    const name = prop.name.trim();
    const value = prop.value.trim();
    if (!name || !value) continue;
    // 跳过非显式声明的内部展开长属性（没有 source text 且非 inline/user-agent 原始声明）
    if (prop.text === undefined && style.range !== undefined) continue;
    if (options?.inheritedOnly && !isInheritedCssProperty(name)) continue;
    const key = `${name}:${value}:${prop.disabled ? '1' : '0'}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      name,
      value,
      ...(prop.important ? { important: true } : {}),
      ...(prop.disabled ? { disabled: true } : {}),
    });
  }
  return out;
}

/**
 * 将 CDP `CSS.getMatchedStylesForNode` 转换为按 Chrome DevTools 优先级排列的规则列表，
 * 并自动标记被更高优先级声明覆盖（`overridden: true`）的属性。
 */
export function parseCdpMatchedStyles(
  raw: RawCdpMatchedStyles | undefined,
  styleSheetUrls: ReadonlyMap<string, string>,
  ancestorLabels: readonly string[] = [],
): readonly BrowserCssRule[] {
  if (!raw) return [];
  const rules: {
    selector: string;
    source?: string;
    origin: BrowserCssRule['origin'];
    inheritedFrom?: string;
    declarations: BrowserCssDeclaration[];
  }[] = [];

  // 1. element.style（最高优先级）
  const inlineDecls = extractDeclarations(raw.inlineStyle);
  rules.push({
    selector: 'element.style',
    origin: 'inline',
    declarations: inlineDecls,
  });

  // 2. 当前元素匹配的 CSS 规则（CDP 返回顺序由低到高，反转后与 Chrome DevTools 一致：高优先级在上）
  const matched = Array.isArray(raw.matchedCSSRules) ? [...raw.matchedCSSRules].reverse() : [];
  for (const item of matched) {
    const rule = item?.rule;
    if (!rule) continue;
    const originRaw = typeof rule.origin === 'string' ? rule.origin : 'regular';
    const origin: BrowserCssRule['origin'] = originRaw === 'user-agent' ? 'user-agent' : 'regular';
    const selector = typeof rule.selectorList?.text === 'string' ? rule.selectorList.text.trim() : '';
    if (!selector) continue;
    const declarations = extractDeclarations(rule.style);
    if (declarations.length === 0) continue;
    const styleSheetId = typeof rule.styleSheetId === 'string' ? rule.styleSheetId : undefined;
    const startLine = typeof rule.style?.range?.startLine === 'number' ? rule.style.range.startLine : undefined;
    rules.push({
      selector,
      source: formatCssSource(originRaw, styleSheetId, startLine, styleSheetUrls),
      origin,
      declarations,
    });
  }

  // 3. 继承自祖先的规则（仅保留可继承属性，最多向上 4 层避免信息过载）
  const inheritedList = Array.isArray(raw.inherited) ? raw.inherited.slice(0, 4) : [];
  for (let depth = 0; depth < inheritedList.length; depth++) {
    const entry = inheritedList[depth];
    if (!entry) continue;
    // ancestorLabels 从外到内排列（html, body, ...parent），inherited[0] 对应直接父元素
    const fromLabel = ancestorLabels[ancestorLabels.length - 1 - depth] || `parent #${depth + 1}`;

    const inhInline = extractDeclarations(entry.inlineStyle, { inheritedOnly: true });
    if (inhInline.length > 0) {
      rules.push({
        selector: 'style attribute',
        origin: 'inherited',
        inheritedFrom: fromLabel,
        declarations: inhInline,
      });
    }

    const inhMatches = Array.isArray(entry.matchedCSSRules) ? [...entry.matchedCSSRules].reverse() : [];
    for (const item of inhMatches) {
      const rule = item?.rule;
      if (!rule) continue;
      const originRaw = typeof rule.origin === 'string' ? rule.origin : 'regular';
      if (originRaw === 'user-agent') continue;
      const selector = typeof rule.selectorList?.text === 'string' ? rule.selectorList.text.trim() : '';
      if (!selector) continue;
      const declarations = extractDeclarations(rule.style, { inheritedOnly: true });
      if (declarations.length === 0) continue;
      const styleSheetId = typeof rule.styleSheetId === 'string' ? rule.styleSheetId : undefined;
      const startLine = typeof rule.style?.range?.startLine === 'number' ? rule.style.range.startLine : undefined;
      rules.push({
        selector,
        source: formatCssSource(originRaw, styleSheetId, startLine, styleSheetUrls),
        origin: 'inherited',
        inheritedFrom: fromLabel,
        declarations,
      });
    }
  }

  // 4. 按 CSS 级联与继承规则计算覆盖（overridden）：
  //    - 元素自身声明（无论是否 !important）始终高于任何祖先继承声明（含祖先 !important）；
  //    - 元素自身内部：!important 赢家优先于普通声明；
  //    - 继承层级内部：更近的祖先优先于更远的祖先，同一祖先内 !important 优先于普通声明。
  const directRules = rules.filter((r) => r.origin !== 'inherited');
  const directImportantWinners = new Set<string>();
  for (const rule of directRules) {
    // 同一规则内后面的声明覆盖前面的声明，因此倒序扫描确定最终生效项
    for (let i = rule.declarations.length - 1; i >= 0; i--) {
      const decl = rule.declarations[i]!;
      if (decl.disabled || !decl.important) continue;
      const key = decl.name.toLowerCase();
      if (directImportantWinners.has(key)) {
        rule.declarations[i] = { ...decl, overridden: true };
      } else {
        directImportantWinners.add(key);
      }
    }
  }

  const directNormalWinners = new Set<string>();
  for (const rule of directRules) {
    for (let i = rule.declarations.length - 1; i >= 0; i--) {
      const decl = rule.declarations[i]!;
      if (decl.disabled || decl.important) continue;
      const key = decl.name.toLowerCase();
      if (directImportantWinners.has(key) || directNormalWinners.has(key)) {
        rule.declarations[i] = { ...decl, overridden: true };
      } else {
        directNormalWinners.add(key);
      }
    }
  }

  const resolvedProps = new Set<string>([...directImportantWinners, ...directNormalWinners]);
  const inheritedRules = rules.filter((r) => r.origin === 'inherited');
  let groupStart = 0;
  while (groupStart < inheritedRules.length) {
    const ancestor = inheritedRules[groupStart]!.inheritedFrom;
    let groupEnd = groupStart + 1;
    while (groupEnd < inheritedRules.length && inheritedRules[groupEnd]!.inheritedFrom === ancestor) {
      groupEnd += 1;
    }
    const group = inheritedRules.slice(groupStart, groupEnd);
    const levelImportant = new Set<string>();
    for (const rule of group) {
      for (let i = rule.declarations.length - 1; i >= 0; i--) {
        const decl = rule.declarations[i]!;
        if (decl.disabled || !decl.important) continue;
        const key = decl.name.toLowerCase();
        if (resolvedProps.has(key) || levelImportant.has(key)) {
          rule.declarations[i] = { ...decl, overridden: true };
        } else {
          levelImportant.add(key);
        }
      }
    }
    const levelNormal = new Set<string>();
    for (const rule of group) {
      for (let i = rule.declarations.length - 1; i >= 0; i--) {
        const decl = rule.declarations[i]!;
        if (decl.disabled || decl.important) continue;
        const key = decl.name.toLowerCase();
        if (resolvedProps.has(key) || levelImportant.has(key) || levelNormal.has(key)) {
          rule.declarations[i] = { ...decl, overridden: true };
        } else {
          levelNormal.add(key);
        }
      }
    }
    for (const k of levelImportant) resolvedProps.add(k);
    for (const k of levelNormal) resolvedProps.add(k);
    groupStart = groupEnd;
  }

  return rules;
}
