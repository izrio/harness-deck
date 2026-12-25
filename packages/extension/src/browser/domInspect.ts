/**
 * 内置浏览器 Elements 面板与元素标注后端辅助模块（domInspect）：
 * - 参考 Kettu `annotate.ts` 实现稳定语义 CSS 选择器、敏感输入脱敏、可见渲染文本与 ARIA 角色提取；
 * - 提供在目标页面内执行的 DOM 树序列化、懒加载子节点与 DOM 搜索脚本（兼容 Shadow DOM 与同源 iframe）；
 * - 将 CDP `CSS.getMatchedStylesForNode` 原始数据转换为 Chrome DevTools 风格的规则列表
 *   （含 `element.style`、匹配规则、继承规则、来源文件名:行号与被覆盖删除线计算）。
 */
import type { BrowserCssDeclaration, BrowserCssRule, BrowserDomGapRect } from '@harness-deck/shared';

const BLOCKED_INPUT_TYPES = new Set(['password', 'hidden', 'file']);

const SENSITIVE_AUTOCOMPLETE = new Set([
  'current-password',
  'new-password',
  'one-time-code',
  'cc-number',
  'cc-csc',
  'cc-exp',
  'cc-exp-month',
  'cc-exp-year',
]);

const SENSITIVE_FIELD_PATTERN =
  /\b(pass(word|wd|code|phrase)?|pwd|secret|token|api\s*key|access\s*key|private\s*key|auth\s*code|otp|totp|2fa|mfa|pin|cvv|cvc|ssn|social\s*security|credit\s*card|card\s*number)\b/iu;

const TEST_ATTRIBUTES = ['data-testid', 'data-test', 'data-test-id', 'data-cy', 'data-qa'] as const;
const UNIQUE_ATTRIBUTES = ['name', 'aria-label', 'placeholder', 'title'] as const;

export function truncateVisibleText(text: string | null | undefined, maxChars: number): string | undefined {
  if (typeof text !== 'string') return undefined;
  const normalized = text.replace(/\s+/gu, ' ').trim();
  if (!normalized) return undefined;
  if (normalized.length <= maxChars) return normalized;
  if (maxChars <= 1) return normalized.slice(0, Math.max(0, maxChars));
  return `${normalized.slice(0, maxChars - 1).trimEnd()}…`;
}

export function isSensitiveFieldHint(hint: string | null | undefined): boolean {
  if (typeof hint !== 'string' || !hint.trim()) return false;
  const lower = hint.toLowerCase();
  for (const token of lower.split(/\s+/u)) {
    if (SENSITIVE_AUTOCOMPLETE.has(token)) return true;
  }
  const normalized = hint.replace(/([a-z0-9])([A-Z])/gu, '$1 $2').replace(/[_-]+/gu, ' ');
  return SENSITIVE_FIELD_PATTERN.test(normalized);
}

export interface SensitiveInputDescriptor {
  readonly tag: string;
  readonly type?: string | null;
  readonly autocomplete?: string | null;
  readonly name?: string | null;
  readonly id?: string | null;
  readonly ariaLabel?: string | null;
  readonly placeholder?: string | null;
  readonly hidden?: boolean;
  readonly ariaHidden?: string | null;
}

export function isSensitiveInputDescriptor(desc: SensitiveInputDescriptor): boolean {
  const tag = desc.tag.toLowerCase();
  if (desc.hidden || desc.ariaHidden === 'true') return true;
  const inputType = (desc.type ?? '').trim().toLowerCase();
  if (tag === 'input' && BLOCKED_INPUT_TYPES.has(inputType)) return true;
  if (tag !== 'input' && tag !== 'textarea' && tag !== 'select') return false;
  return (
    isSensitiveFieldHint(desc.autocomplete) ||
    isSensitiveFieldHint(desc.name) ||
    isSensitiveFieldHint(desc.id) ||
    isSensitiveFieldHint(desc.ariaLabel) ||
    isSensitiveFieldHint(desc.placeholder)
  );
}

export function isStableClassName(name: string): boolean {
  if (!name || name.length > 48) return false;
  if (!/^[A-Za-z_-][A-Za-z0-9_-]*$/u.test(name)) return false;
  if (/^(css|sc|emotion|styled|jss|mui)-[a-z0-9]{4,}$/iu.test(name)) return false;
  const dunderIdx = name.lastIndexOf('__');
  if (dunderIdx > 0) {
    const suffix = name.slice(dunderIdx + 2);
    if (/^[a-z0-9]{5,}$/iu.test(suffix) && /[0-9]/u.test(suffix) && /[a-z]/iu.test(suffix)) return false;
  }
  if (/[0-9]{4,}/u.test(name)) return false;
  return true;
}

export function cssEscapeIdent(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    const ch = value[i]!;
    if (code === 0) {
      out += '\uFFFD';
    } else if (
      (code >= 0x0001 && code <= 0x001f) ||
      code === 0x007f ||
      (i === 0 && code >= 0x0030 && code <= 0x0039) ||
      (i === 1 && code >= 0x0030 && code <= 0x0039 && value.charCodeAt(0) === 0x002d)
    ) {
      out += `\\${code.toString(16)} `;
    } else if ((i === 0 && value.length === 1 && ch === '-') || !/[A-Za-z0-9_-]/u.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return out;
}

export function cssEscapeAttrValue(value: string): string {
  return value.replace(/\\/gu, '\\\\').replace(/"/gu, '\\"').replace(/\n/gu, '\\a ');
}

export interface StableSelectorElementLike {
  readonly tagName: string;
  readonly id?: string;
  readonly classList?: Iterable<string> | ArrayLike<string>;
  readonly parentElement: StableSelectorElementLike | null;
  readonly children?: ArrayLike<StableSelectorElementLike>;
  getAttribute(name: string): string | null;
}

export interface StableSelectorDocumentLike {
  querySelectorAll(selector: string): ArrayLike<unknown>;
}

function isUniqueInRoot(root: StableSelectorDocumentLike, selector: string): boolean {
  try {
    return root.querySelectorAll(selector).length === 1;
  } catch {
    return false;
  }
}

function stableClassesOf(el: StableSelectorElementLike): string[] {
  if (!el.classList) return [];
  const raw: string[] = [];
  if (Symbol.iterator in el.classList) {
    for (const cls of el.classList as Iterable<string>) raw.push(cls);
  } else {
    const list = el.classList as ArrayLike<string>;
    for (let i = 0; i < list.length; i++) {
      const cls = list[i];
      if (typeof cls === 'string') raw.push(cls);
    }
  }
  return raw.filter(isStableClassName).slice(0, 2);
}

/** 生成优先采用唯一 ID / data-testid / 语义属性 / 稳定非哈希类名的可读 CSS 选择器。 */
export function buildStableSelector(
  element: StableSelectorElementLike,
  root: StableSelectorDocumentLike,
): string {
  const tag = element.tagName.toLowerCase();
  const id = (element.id || element.getAttribute('id') || '').trim();
  if (id) {
    const byId = `#${cssEscapeIdent(id)}`;
    if (isUniqueInRoot(root, byId)) return byId;
  }

  for (const attr of TEST_ATTRIBUTES) {
    const val = element.getAttribute(attr)?.trim();
    if (!val || val.length > 80) continue;
    const byTest = `[${attr}="${cssEscapeAttrValue(val)}"]`;
    if (isUniqueInRoot(root, byTest)) return byTest;
  }

  for (const attr of UNIQUE_ATTRIBUTES) {
    const val = element.getAttribute(attr)?.trim();
    if (!val || val.length > 80) continue;
    const byAttr = `${tag}[${attr}="${cssEscapeAttrValue(val)}"]`;
    if (isUniqueInRoot(root, byAttr)) return byAttr;
  }

  const href = element.getAttribute('href')?.trim();
  if (tag === 'a' && href && href.length <= 80 && !/^javascript:/iu.test(href)) {
    const byHref = `a[href="${cssEscapeAttrValue(href)}"]`;
    if (isUniqueInRoot(root, byHref)) return byHref;
  }

  const segments: string[] = [];
  let current: StableSelectorElementLike | null = element;
  let depth = 0;
  while (current && depth < 6) {
    const curTag = current.tagName.toLowerCase();
    if (curTag === 'html') break;

    const curId = (current.id || current.getAttribute('id') || '').trim();
    if (curId && current !== element) {
      const anchor = `#${cssEscapeIdent(curId)}`;
      if (isUniqueInRoot(root, anchor)) {
        segments.unshift(anchor);
        const cand = segments.join(' > ');
        if (isUniqueInRoot(root, cand)) return cand;
      }
    }

    if (current !== element) {
      let anchoredByTest = false;
      for (const attr of TEST_ATTRIBUTES) {
        const val = current.getAttribute(attr)?.trim();
        if (!val || val.length > 80) continue;
        const anchor = `[${attr}="${cssEscapeAttrValue(val)}"]`;
        if (isUniqueInRoot(root, anchor)) {
          segments.unshift(anchor);
          anchoredByTest = true;
          break;
        }
      }
      if (anchoredByTest) {
        const cand = segments.join(' > ');
        if (isUniqueInRoot(root, cand)) return cand;
      }
    }

    if (curTag === 'body') {
      segments.unshift('body');
      break;
    }

    const classes = stableClassesOf(current);
    let segment = classes.length > 0 ? `${curTag}${classes.map((c) => `.${cssEscapeIdent(c)}`).join('')}` : curTag;
    const parent: StableSelectorElementLike | null = current.parentElement;
    if (parent?.children) {
      let idx = 0;
      let total = 0;
      for (let i = 0; i < parent.children.length; i++) {
        const sib: StableSelectorElementLike | undefined = parent.children[i];
        if (!sib || sib.tagName.toLowerCase() !== curTag) continue;
        total += 1;
        if (sib === current) idx = total;
      }
      if (total > 1 && !isUniqueInRoot(root, [segment, ...segments].join(' > '))) {
        segment = `${curTag}:nth-of-type(${idx || 1})`;
      }
    }

    segments.unshift(segment);
    const cand = segments.join(' > ');
    if (isUniqueInRoot(root, cand)) return cand;

    current = current.parentElement;
    depth += 1;
  }

  return segments.join(' > ') || tag;
}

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

/** 公共 DOM 选择器与单节点序列化片段（供页面内 Runtime.evaluate 复用，兼容 Shadow DOM 与同源 iframe）。 */
const DOM_HELPERS_SNIPPET = `
  const esc = (s) => (typeof CSS !== 'undefined' && typeof CSS.escape === 'function')
    ? CSS.escape(s)
    : String(s).replace(/([^a-zA-Z0-9_-])/g, '\\\\$1');

  const escAttr = (s) => String(s).replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"').replace(/\\n/g, '\\\\a ');

  const classListOf = (node) => {
    if (!node) return [];
    if (node.classList && typeof node.classList.length === 'number') {
      return Array.from(node.classList).filter(Boolean);
    }
    const raw = typeof node.className === 'string'
      ? node.className
      : (node.getAttribute ? (node.getAttribute('class') || '') : '');
    return raw.trim().split(/\\s+/).filter(Boolean);
  };

  const labelOf = (node) => {
    const tag = node.tagName.toLowerCase();
    const idPart = node.id ? '#' + node.id : '';
    const cls = classListOf(node).slice(0, 3);
    const clsPart = cls.length ? '.' + cls.join('.') : '';
    return tag + idPart + clsPart;
  };

  const rootOf = (node) => {
    if (node && typeof node.getRootNode === 'function') {
      const root = node.getRootNode();
      if (root && typeof root.querySelectorAll === 'function') return root;
    }
    return (node && node.ownerDocument) || document;
  };

  const selectorOf = (node) => {
    if (!node || node.nodeType !== 1) return '';
    const doc = node.ownerDocument || document;
    const queryRoot = rootOf(node);
    if (node === doc.documentElement) return 'html';
    if (node === doc.body) return 'body';
    if (node === doc.head) return 'head';
    if (node.id) {
      try {
        if (queryRoot.querySelectorAll('#' + esc(node.id)).length === 1) {
          return '#' + esc(node.id);
        }
      } catch {}
    }
    const parts = [];
    let cur = node;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 16) {
      if (cur === doc.body) {
        parts.unshift('body');
        break;
      }
      if (cur === doc.head) {
        parts.unshift('head');
        break;
      }
      if (cur === doc.documentElement) {
        parts.unshift('html');
        break;
      }
      if (cur.id) {
        try {
          if (queryRoot.querySelectorAll('#' + esc(cur.id)).length === 1) {
            parts.unshift('#' + esc(cur.id));
            break;
          }
        } catch {}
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

  const TEST_ATTRS = ['data-testid', 'data-test', 'data-test-id', 'data-cy', 'data-qa'];
  const UNIQUE_ATTRS = ['name', 'aria-label', 'placeholder', 'title'];
  const BLOCKED_INPUT_TYPES = { password: 1, hidden: 1, file: 1 };
  const SENSITIVE_AUTOCOMPLETE = {
    'current-password': 1, 'new-password': 1, 'one-time-code': 1,
    'cc-number': 1, 'cc-csc': 1, 'cc-exp': 1, 'cc-exp-month': 1, 'cc-exp-year': 1,
  };
  const SENSITIVE_FIELD_RE = /\\b(pass(word|wd|code|phrase)?|pwd|secret|token|api\\s*key|access\\s*key|private\\s*key|auth\\s*code|otp|totp|2fa|mfa|pin|cvv|cvc|ssn|social\\s*security|credit\\s*card|card\\s*number)\\b/i;

  const isStableClass = (name) => {
    if (!name || name.length > 48) return false;
    if (!/^[A-Za-z_-][A-Za-z0-9_-]*$/.test(name)) return false;
    if (/^(css|sc|emotion|styled|jss|mui)-[a-z0-9]{4,}$/i.test(name)) return false;
    const dunder = name.lastIndexOf('__');
    if (dunder > 0) {
      const suffix = name.slice(dunder + 2);
      if (/^[a-z0-9]{5,}$/i.test(suffix) && /[0-9]/.test(suffix) && /[a-z]/i.test(suffix)) return false;
    }
    if (/[0-9]{4,}/.test(name)) return false;
    return true;
  };

  const truncateText = (raw, max) => {
    if (typeof raw !== 'string') return undefined;
    const norm = raw.replace(/\\s+/g, ' ').trim();
    if (!norm) return undefined;
    if (norm.length <= max) return norm;
    return norm.slice(0, max - 1).trimEnd() + '…';
  };

  const isSensitiveHint = (val) => {
    if (typeof val !== 'string' || !val.trim()) return false;
    const lower = val.toLowerCase();
    for (const tok of lower.split(/\\s+/)) {
      if (SENSITIVE_AUTOCOMPLETE[tok]) return true;
    }
    const norm = val.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ');
    return SENSITIVE_FIELD_RE.test(norm);
  };

  const isSensitiveInput = (el) => {
    const tag = el.tagName.toLowerCase();
    if (el.hidden || (el.hasAttribute && el.hasAttribute('hidden')) || el.getAttribute('aria-hidden') === 'true') return true;
    const type = (el.getAttribute('type') || el.type || '').trim().toLowerCase();
    if (tag === 'input' && BLOCKED_INPUT_TYPES[type]) return true;
    if (tag !== 'input' && tag !== 'textarea' && tag !== 'select') return false;
    return (
      isSensitiveHint(el.getAttribute('autocomplete')) ||
      isSensitiveHint(el.getAttribute('name')) ||
      isSensitiveHint(el.id || el.getAttribute('id')) ||
      isSensitiveHint(el.getAttribute('aria-label')) ||
      isSensitiveHint(el.getAttribute('placeholder'))
    );
  };

  const stableSelectorOf = (node) => {
    if (!node || node.nodeType !== 1) return '';
    const doc = node.ownerDocument || document;
    const queryRoot = rootOf(node);
    const isUnique = (sel) => {
      try { return queryRoot.querySelectorAll(sel).length === 1; } catch { return false; }
    };
    const tag = node.tagName.toLowerCase();
    if (node === doc.documentElement) return 'html';
    if (node === doc.body) return 'body';
    if (node === doc.head) return 'head';
    const id = (node.id || node.getAttribute('id') || '').trim();
    if (id) {
      const byId = '#' + esc(id);
      if (isUnique(byId)) return byId;
    }
    for (const attr of TEST_ATTRS) {
      const val = (node.getAttribute(attr) || '').trim();
      if (val && val.length <= 80) {
        const sel = '[' + attr + '="' + escAttr(val) + '"]';
        if (isUnique(sel)) return sel;
      }
    }
    for (const attr of UNIQUE_ATTRS) {
      const val = (node.getAttribute(attr) || '').trim();
      if (val && val.length <= 80) {
        const sel = tag + '[' + attr + '="' + escAttr(val) + '"]';
        if (isUnique(sel)) return sel;
      }
    }
    const href = (node.getAttribute('href') || '').trim();
    if (tag === 'a' && href && href.length <= 80 && !/^javascript:/i.test(href)) {
      const sel = 'a[href="' + escAttr(href) + '"]';
      if (isUnique(sel)) return sel;
    }
    const segs = [];
    let cur = node;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 6) {
      const curTag = cur.tagName.toLowerCase();
      if (curTag === 'html') break;
      const curId = (cur.id || cur.getAttribute('id') || '').trim();
      if (curId && cur !== node) {
        const anchor = '#' + esc(curId);
        if (isUnique(anchor)) {
          segs.unshift(anchor);
          if (isUnique(segs.join(' > '))) return segs.join(' > ');
        }
      }
      if (cur !== node) {
        let matched = false;
        for (const attr of TEST_ATTRS) {
          const val = (cur.getAttribute(attr) || '').trim();
          if (val && val.length <= 80) {
            const anchor = '[' + attr + '="' + escAttr(val) + '"]';
            if (isUnique(anchor)) {
              segs.unshift(anchor);
              matched = true;
              break;
            }
          }
        }
        if (matched && isUnique(segs.join(' > '))) return segs.join(' > ');
      }
      if (curTag === 'body') {
        segs.unshift('body');
        break;
      }
      const stableCls = classListOf(cur).filter(isStableClass).slice(0, 2);
      let seg = curTag + (stableCls.length ? stableCls.map((c) => '.' + esc(c)).join('') : '');
      const parent = cur.parentElement;
      if (parent && parent.children) {
        let idx = 0;
        let total = 0;
        for (let i = 0; i < parent.children.length; i++) {
          if (parent.children[i].tagName.toLowerCase() !== curTag) continue;
          total += 1;
          if (parent.children[i] === cur) idx = total;
        }
        if (total > 1 && !isUnique([seg, ...segs].join(' > '))) {
          seg = curTag + ':nth-of-type(' + (idx || 1) + ')';
        }
      }
      segs.unshift(seg);
      const cand = segs.join(' > ');
      if (isUnique(cand)) return cand;
      cur = cur.parentElement;
      depth += 1;
    }
    return segs.join(' > ') || selectorOf(node) || tag;
  };

  const implicitRoleOf = (el) => {
    const tag = el.tagName.toLowerCase();
    if (tag === 'button') return 'button';
    if (tag === 'a') return el.getAttribute('href') ? 'link' : undefined;
    if (tag === 'img') return 'img';
    if (tag === 'nav') return 'navigation';
    if (tag === 'main') return 'main';
    if (tag === 'header') return 'banner';
    if (tag === 'footer') return 'contentinfo';
    if (tag === 'aside') return 'complementary';
    if (tag === 'form') return 'form';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'select') return 'combobox';
    if (/^h[1-6]$/.test(tag)) return 'heading';
    if (tag === 'input') {
      const t = (el.getAttribute('type') || el.type || 'text').toLowerCase();
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (t === 'button' || t === 'submit' || t === 'reset') return 'button';
      if (t === 'search') return 'searchbox';
      if (t === 'range') return 'slider';
      if (t === 'number') return 'spinbutton';
      if (t === 'hidden') return undefined;
      return 'textbox';
    }
    return undefined;
  };

  const accessibleNameOf = (el) => {
    const doc = el.ownerDocument || document;
    const aria = truncateText(el.getAttribute('aria-label'), 120);
    if (aria) return aria;
    const labelledBy = (el.getAttribute('aria-labelledby') || '').trim();
    if (labelledBy) {
      const parts = labelledBy.split(/\\s+/).map((id) => {
        const node = doc.getElementById ? doc.getElementById(id) : null;
        return node ? (node.innerText || node.textContent || '') : '';
      }).filter(Boolean);
      const joined = truncateText(parts.join(' '), 120);
      if (joined) return joined;
    }
    const tag = el.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      const id = (el.id || el.getAttribute('id') || '').trim();
      if (id) {
        try {
          const label = doc.querySelector('label[for="' + escAttr(id) + '"]');
          if (label) {
            const txt = truncateText(label.innerText || label.textContent, 120);
            if (txt) return txt;
          }
        } catch {}
      }
      const parentLabel = typeof el.closest === 'function' ? el.closest('label') : null;
      if (parentLabel) {
        const txt = truncateText(parentLabel.innerText || parentLabel.textContent, 120);
        if (txt) return txt;
      }
    }
    if (tag === 'img') {
      const alt = truncateText(el.getAttribute('alt'), 120);
      if (alt) return alt;
    }
    return truncateText(el.getAttribute('title'), 120);
  };

  const extractVisibleText = (el) => {
    if (isSensitiveInput(el)) return undefined;
    const tag = el.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return undefined;
    try {
      const hasPasswordDescendant = typeof el.querySelector === 'function' && el.querySelector('input[type="password"]');
      if (hasPasswordDescendant) {
        const clone = el.cloneNode(true);
        for (const node of Array.from(clone.querySelectorAll('input, textarea, script, style'))) {
          node.remove();
        }
        return truncateText(clone.textContent, 400);
      }
    } catch {}
    return truncateText(typeof el.innerText === 'string' ? el.innerText : el.textContent, 400);
  };

  const extractSafeAttributes = (el) => {
    const tag = el.tagName.toLowerCase();
    const sensitive = isSensitiveInput(el);
    const out = {};
    let hasAny = false;
    const href = (el.getAttribute('href') || '').trim();
    if (href && !/^javascript:/i.test(href)) {
      const v = truncateText(href, 200);
      if (v) { out.href = v; hasAny = true; }
    }
    const alt = truncateText(el.getAttribute('alt'), 200);
    if (alt) { out.alt = alt; hasAny = true; }
    const placeholder = truncateText(el.getAttribute('placeholder'), 200);
    if (placeholder) { out.placeholder = placeholder; hasAny = true; }
    const title = truncateText(el.getAttribute('title'), 200);
    if (title) { out.title = title; hasAny = true; }
    const rawType = el.getAttribute('type') || el.type || '';
    if ((tag === 'input' || tag === 'button') && rawType) {
      const v = truncateText(String(rawType).toLowerCase(), 32);
      if (v) { out.type = v; hasAny = true; }
    }
    if (!sensitive && (tag === 'input' || tag === 'textarea' || tag === 'select')) {
      let rawVal = '';
      if (tag === 'select' && el.selectedOptions && el.selectedOptions.length) {
        rawVal = Array.from(el.selectedOptions).map((o) => o.text || '').filter(Boolean).join(', ');
      } else if (typeof el.value === 'string') {
        rawVal = el.value;
      }
      const v = truncateText(rawVal, 160);
      if (v) { out.value = v; hasAny = true; }
    }
    return hasAny ? out : undefined;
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

export interface LayoutBoxEdges {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

export interface LayoutGapGeometryInput {
  readonly display: string;
  readonly flexDirection?: string;
  readonly direction?: string;
  readonly justifyContent?: string;
  readonly alignContent?: string;
  readonly rowGap: number;
  readonly columnGap: number;
  readonly gridTemplateColumns?: string;
  readonly gridTemplateRows?: string;
  readonly contentBox: LayoutBoxEdges;
  readonly children: readonly LayoutBoxEdges[];
}

const MAX_GAP_RECTS = 40;

function parseGridPxTracks(raw: string | undefined): number[] {
  if (!raw) return [];
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'none') return [];
  const tokens = trimmed.split(/\s+/u).filter((t) => !t.startsWith('[') && !t.endsWith(']'));
  const tracks: number[] = [];
  for (const token of tokens) {
    if (!/^-?\d+(?:\.\d+)?px$/iu.test(token)) return [];
    const n = parseFloat(token);
    if (!Number.isFinite(n) || n < 0) return [];
    tracks.push(n);
  }
  return tracks;
}

function computeGridAxisGapBands(
  tracks: readonly number[],
  gap: number,
  start: number,
  totalSize: number,
  alignMode: string | undefined,
  rtl: boolean,
): readonly (readonly [number, number])[] {
  if (tracks.length < 2 || gap <= 0) return [];
  const ordered = rtl ? [...tracks].reverse() : tracks;
  let trackSum = 0;
  for (const t of ordered) trackSum += t;
  const used = trackSum + gap * (ordered.length - 1);
  const extra = Math.max(0, totalSize - used);
  const mode = (alignMode ?? '').trim().toLowerCase();
  let pos = start;
  let effectiveGap = gap;
  if (mode === 'center' || mode === 'safe center' || mode === 'unsafe center') {
    pos = start + extra / 2;
  } else if (
    mode === 'end' ||
    mode === 'flex-end' ||
    mode === 'right' ||
    mode === 'safe end' ||
    mode === 'unsafe end'
  ) {
    pos = start + extra;
  } else if (mode === 'space-between') {
    effectiveGap = gap + extra / (ordered.length - 1);
  } else if (mode === 'space-around') {
    const step = extra / ordered.length;
    pos = start + step / 2;
    effectiveGap = gap + step;
  } else if (mode === 'space-evenly') {
    const step = extra / (ordered.length + 1);
    pos = start + step;
    effectiveGap = gap + step;
  }
  const bands: (readonly [number, number])[] = [];
  for (let i = 0; i < ordered.length - 1; i++) {
    pos += ordered[i]!;
    bands.push([pos + (effectiveGap - gap) / 2, gap]);
    pos += effectiveGap;
  }
  return bands;
}

/** 计算 Flex / Grid 容器内各子项之间的 gap 区域（视口坐标系），供浏览器选区叠层渲染。 */
export function computeLayoutGapRects(input: LayoutGapGeometryInput): readonly BrowserDomGapRect[] {
  const display = input.display.trim().toLowerCase();
  const isFlex = display === 'flex' || display === 'inline-flex';
  const isGrid = display === 'grid' || display === 'inline-grid';
  const rowGap = Number.isFinite(input.rowGap) && input.rowGap > 0 ? input.rowGap : 0;
  const columnGap = Number.isFinite(input.columnGap) && input.columnGap > 0 ? input.columnGap : 0;
  if ((!isFlex && !isGrid) || (rowGap <= 0 && columnGap <= 0)) return [];

  const out: BrowserDomGapRect[] = [];
  const pushGap = (x: number, y: number, width: number, height: number, axis: 'row' | 'column') => {
    if (out.length >= MAX_GAP_RECTS) return;
    const clippedLeft = Math.max(input.contentBox.left, x);
    const clippedTop = Math.max(input.contentBox.top, y);
    const clippedRight = Math.min(input.contentBox.right, x + width);
    const clippedBottom = Math.min(input.contentBox.bottom, y + height);
    const cw = clippedRight - clippedLeft;
    const ch = clippedBottom - clippedTop;
    if (cw < 0.5 || ch < 0.5) return;
    out.push({
      x: Math.round(clippedLeft),
      y: Math.round(clippedTop),
      width: Math.max(1, Math.round(cw)),
      height: Math.max(1, Math.round(ch)),
      axis,
    });
  };

  const contentWidth = Math.max(0, input.contentBox.right - input.contentBox.left);
  const contentHeight = Math.max(0, input.contentBox.bottom - input.contentBox.top);

  if (isGrid) {
    const cols = parseGridPxTracks(input.gridTemplateColumns);
    const rows = parseGridPxTracks(input.gridTemplateRows);
    const rtl = (input.direction ?? '').trim().toLowerCase() === 'rtl';
    if (cols.length >= 2 && columnGap > 0 && contentHeight > 0) {
      for (const [gx, gw] of computeGridAxisGapBands(
        cols,
        columnGap,
        input.contentBox.left,
        contentWidth,
        input.justifyContent,
        rtl,
      )) {
        pushGap(gx, input.contentBox.top, gw, contentHeight, 'column');
      }
    }
    if (rows.length >= 2 && rowGap > 0 && contentWidth > 0) {
      for (const [gy, gh] of computeGridAxisGapBands(
        rows,
        rowGap,
        input.contentBox.top,
        contentHeight,
        input.alignContent,
        false,
      )) {
        pushGap(input.contentBox.left, gy, contentWidth, gh, 'row');
      }
    }
    if (out.length > 0 || input.children.length < 2) return out;
  }

  const children = input.children;
  if (children.length < 2) return out;
  const flexDir = (input.flexDirection ?? 'row').trim().toLowerCase();
  const isColumn = isFlex && (flexDir === 'column' || flexDir === 'column-reverse');

  if (!isColumn) {
    const sorted = [...children].sort((a, b) => a.top - b.top || a.left - b.left);
    const lines: { top: number; bottom: number; left: number; right: number; items: LayoutBoxEdges[] }[] = [];
    for (const item of sorted) {
      let target = lines.find((line) => item.top < line.bottom - 1 && item.bottom > line.top + 1);
      if (!target) {
        target = { top: item.top, bottom: item.bottom, left: item.left, right: item.right, items: [] };
        lines.push(target);
      } else {
        target.top = Math.min(target.top, item.top);
        target.bottom = Math.max(target.bottom, item.bottom);
        target.left = Math.min(target.left, item.left);
        target.right = Math.max(target.right, item.right);
      }
      target.items.push(item);
    }
    lines.sort((a, b) => a.top - b.top);
    if (columnGap > 0) {
      for (const line of lines) {
        line.items.sort((a, b) => a.left - b.left);
        for (let i = 0; i < line.items.length - 1; i++) {
          const prev = line.items[i]!;
          const next = line.items[i + 1]!;
          const space = next.left - prev.right;
          if (space >= 0.5) {
            const gw = Math.min(space, columnGap);
            const gx = prev.right + (space - gw) / 2;
            pushGap(gx, line.top, gw, line.bottom - line.top, 'column');
          }
        }
      }
    }
    if (rowGap > 0) {
      for (let i = 0; i < lines.length - 1; i++) {
        const prev = lines[i]!;
        const next = lines[i + 1]!;
        const space = next.top - prev.bottom;
        if (space >= 0.5) {
          const gh = Math.min(space, rowGap);
          const gy = prev.bottom + (space - gh) / 2;
          const spanLeft = Math.min(prev.left, next.left);
          const spanRight = Math.max(prev.right, next.right);
          pushGap(spanLeft, gy, spanRight - spanLeft, gh, 'row');
        }
      }
    }
  } else {
    const sorted = [...children].sort((a, b) => a.left - b.left || a.top - b.top);
    const cols: { top: number; bottom: number; left: number; right: number; items: LayoutBoxEdges[] }[] = [];
    for (const item of sorted) {
      let target = cols.find((col) => item.left < col.right - 1 && item.right > col.left + 1);
      if (!target) {
        target = { top: item.top, bottom: item.bottom, left: item.left, right: item.right, items: [] };
        cols.push(target);
      } else {
        target.top = Math.min(target.top, item.top);
        target.bottom = Math.max(target.bottom, item.bottom);
        target.left = Math.min(target.left, item.left);
        target.right = Math.max(target.right, item.right);
      }
      target.items.push(item);
    }
    cols.sort((a, b) => a.left - b.left);
    if (rowGap > 0) {
      for (const col of cols) {
        col.items.sort((a, b) => a.top - b.top);
        for (let i = 0; i < col.items.length - 1; i++) {
          const prev = col.items[i]!;
          const next = col.items[i + 1]!;
          const space = next.top - prev.bottom;
          if (space >= 0.5) {
            const gh = Math.min(space, rowGap);
            const gy = prev.bottom + (space - gh) / 2;
            pushGap(col.left, gy, col.right - col.left, gh, 'row');
          }
        }
      }
    }
    if (columnGap > 0) {
      for (let i = 0; i < cols.length - 1; i++) {
        const prev = cols[i]!;
        const next = cols[i + 1]!;
        const space = next.left - prev.right;
        if (space >= 0.5) {
          const gw = Math.min(space, columnGap);
          const gx = prev.right + (space - gw) / 2;
          const spanTop = Math.min(prev.top, next.top);
          const spanBottom = Math.max(prev.bottom, next.bottom);
          pushGap(gx, spanTop, gw, spanBottom - spanTop, 'column');
        }
      }
    }
  }

  return out;
}

/** 序列化选中元素（含稳定选择器、脱敏可见文本、ARIA 角色、DOM 树路径、盒模型、属性与计算样式）。 */
export const DOM_INSPECT_SERIALIZER = `function serializeElement(el, options) {
  if (!el || el.nodeType !== 1) return null;
  const includeDetail = !options || options.includeDetail !== false;
  const offsetX = options && options.viewportOffset ? Number(options.viewportOffset.x) || 0 : 0;
  const offsetY = options && options.viewportOffset ? Number(options.viewportOffset.y) || 0 : 0;
  const doc = el.ownerDocument || document;
  const win = doc.defaultView || window;
  ${DOM_HELPERS_SNIPPET}
  const rect = el.getBoundingClientRect();
  const cs = win.getComputedStyle(el);
  const px = (v) => Math.round(parseFloat(v) || 0);
  const posPx = (v) => {
    const n = parseFloat(v);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
  };
  const displayLower = String(cs.display || '').trim().toLowerCase();
  const isFlex = displayLower === 'flex' || displayLower === 'inline-flex';
  const isGrid = displayLower === 'grid' || displayLower === 'inline-grid';
  const rawRowGap = (isFlex || isGrid) ? (parseFloat(cs.rowGap) || 0) : 0;
  const rawColGap = (isFlex || isGrid) ? (parseFloat(cs.columnGap) || 0) : 0;
  const rowGapVal = rawRowGap > 0 ? posPx(cs.rowGap) : 0;
  const colGapVal = rawColGap > 0 ? posPx(cs.columnGap) : 0;
  const computeGapRects = () => {
    if ((!isFlex && !isGrid) || (rawRowGap <= 0 && rawColGap <= 0)) return [];
    const out = [];
    const bTop = parseFloat(cs.borderTopWidth) || 0;
    const bRight = parseFloat(cs.borderRightWidth) || 0;
    const bBottom = parseFloat(cs.borderBottomWidth) || 0;
    const bLeft = parseFloat(cs.borderLeftWidth) || 0;
    const pTop = parseFloat(cs.paddingTop) || 0;
    const pRight = parseFloat(cs.paddingRight) || 0;
    const pBottom = parseFloat(cs.paddingBottom) || 0;
    const pLeft = parseFloat(cs.paddingLeft) || 0;
    const contentLeft = rect.left + offsetX + bLeft + pLeft;
    const contentTop = rect.top + offsetY + bTop + pTop;
    const contentRight = rect.right + offsetX - bRight - pRight;
    const contentBottom = rect.bottom + offsetY - bBottom - pBottom;
    const contentWidth = Math.max(0, contentRight - contentLeft);
    const contentHeight = Math.max(0, contentBottom - contentTop);
    const pushGap = (x, y, width, height, axis) => {
      if (out.length >= 40) return;
      const cl = Math.max(contentLeft, x);
      const ct = Math.max(contentTop, y);
      const cr = Math.min(contentRight, x + width);
      const cb = Math.min(contentBottom, y + height);
      const cw = cr - cl;
      const ch = cb - ct;
      if (cw < 0.5 || ch < 0.5) return;
      out.push({
        x: Math.round(cl),
        y: Math.round(ct),
        width: Math.max(1, Math.round(cw)),
        height: Math.max(1, Math.round(ch)),
        axis,
      });
    };

    const parseTracks = (raw) => {
      if (!raw || raw === 'none') return [];
      const toks = String(raw).trim().split(/\\s+/).filter((t) => !t.startsWith('[') && !t.endsWith(']'));
      const res = [];
      for (const tok of toks) {
        if (!/^-?\\d+(?:\\.\\d+)?px$/i.test(tok)) return [];
        const n = parseFloat(tok);
        if (!Number.isFinite(n) || n < 0) return [];
        res.push(n);
      }
      return res;
    };
    const gridBands = (tracks, gap, start, totalSize, alignMode, rtl) => {
      if (tracks.length < 2 || gap <= 0) return [];
      const ordered = rtl ? tracks.slice().reverse() : tracks;
      let sum = 0;
      for (let i = 0; i < ordered.length; i++) sum += ordered[i];
      const extra = Math.max(0, totalSize - (sum + gap * (ordered.length - 1)));
      const mode = String(alignMode || '').trim().toLowerCase();
      let pos = start;
      let eff = gap;
      if (mode === 'center' || mode === 'safe center' || mode === 'unsafe center') pos = start + extra / 2;
      else if (mode === 'end' || mode === 'flex-end' || mode === 'right' || mode === 'safe end' || mode === 'unsafe end') pos = start + extra;
      else if (mode === 'space-between') eff = gap + extra / (ordered.length - 1);
      else if (mode === 'space-around') { const s = extra / ordered.length; pos = start + s / 2; eff = gap + s; }
      else if (mode === 'space-evenly') { const s = extra / (ordered.length + 1); pos = start + s; eff = gap + s; }
      const bands = [];
      for (let i = 0; i < ordered.length - 1; i++) {
        pos += ordered[i];
        bands.push([pos + (eff - gap) / 2, gap]);
        pos += eff;
      }
      return bands;
    };

    if (isGrid) {
      const cols = parseTracks(cs.gridTemplateColumns);
      const rows = parseTracks(cs.gridTemplateRows);
      const rtl = String(cs.direction || '').toLowerCase() === 'rtl';
      if (cols.length >= 2 && rawColGap > 0 && contentHeight > 0) {
        for (const b of gridBands(cols, rawColGap, contentLeft, contentWidth, cs.justifyContent, rtl)) {
          pushGap(b[0], contentTop, b[1], contentHeight, 'column');
        }
      }
      if (rows.length >= 2 && rawRowGap > 0 && contentWidth > 0) {
        for (const b of gridBands(rows, rawRowGap, contentTop, contentHeight, cs.alignContent, false)) {
          pushGap(contentLeft, b[0], contentWidth, b[1], 'row');
        }
      }
      if (out.length > 0) return out;
    }

    const flowChildren = [];
    const queue = Array.from(el.children || []);
    for (let i = 0; i < queue.length && flowChildren.length < 120; i++) {
      const ch = queue[i];
      if (!ch || ch.nodeType !== 1) continue;
      const ccs = win.getComputedStyle(ch);
      if (ccs.display === 'none' || ccs.position === 'absolute' || ccs.position === 'fixed') continue;
      if (ccs.display === 'contents') {
        const sub = Array.from(ch.children || []);
        for (let j = sub.length - 1; j >= 0 && queue.length < 240; j--) queue.splice(i + 1, 0, sub[j]);
        continue;
      }
      const cr = ch.getBoundingClientRect();
      if (cr.width <= 0 && cr.height <= 0) continue;
      flowChildren.push({
        left: cr.left + offsetX - (parseFloat(ccs.marginLeft) || 0),
        right: cr.right + offsetX + (parseFloat(ccs.marginRight) || 0),
        top: cr.top + offsetY - (parseFloat(ccs.marginTop) || 0),
        bottom: cr.bottom + offsetY + (parseFloat(ccs.marginBottom) || 0),
      });
    }
    if (flowChildren.length < 2) return out;
    const flexDir = String(cs.flexDirection || 'row').toLowerCase();
    const isCol = isFlex && (flexDir === 'column' || flexDir === 'column-reverse');
    if (!isCol) {
      flowChildren.sort((a, b) => a.top - b.top || a.left - b.left);
      const lines = [];
      for (const item of flowChildren) {
        let target = lines.find((l) => item.top < l.bottom - 1 && item.bottom > l.top + 1);
        if (!target) {
          target = { top: item.top, bottom: item.bottom, left: item.left, right: item.right, items: [] };
          lines.push(target);
        } else {
          target.top = Math.min(target.top, item.top);
          target.bottom = Math.max(target.bottom, item.bottom);
          target.left = Math.min(target.left, item.left);
          target.right = Math.max(target.right, item.right);
        }
        target.items.push(item);
      }
      lines.sort((a, b) => a.top - b.top);
      if (rawColGap > 0) {
        for (const line of lines) {
          line.items.sort((a, b) => a.left - b.left);
          for (let i = 0; i < line.items.length - 1; i++) {
            const space = line.items[i + 1].left - line.items[i].right;
            if (space >= 0.5) {
              const gw = Math.min(space, rawColGap);
              pushGap(line.items[i].right + (space - gw) / 2, line.top, gw, line.bottom - line.top, 'column');
            }
          }
        }
      }
      if (rawRowGap > 0) {
        for (let i = 0; i < lines.length - 1; i++) {
          const space = lines[i + 1].top - lines[i].bottom;
          if (space >= 0.5) {
            const gh = Math.min(space, rawRowGap);
            const spanLeft = Math.min(lines[i].left, lines[i + 1].left);
            const spanRight = Math.max(lines[i].right, lines[i + 1].right);
            pushGap(spanLeft, lines[i].bottom + (space - gh) / 2, spanRight - spanLeft, gh, 'row');
          }
        }
      }
    } else {
      flowChildren.sort((a, b) => a.left - b.left || a.top - b.top);
      const cols = [];
      for (const item of flowChildren) {
        let target = cols.find((c) => item.left < c.right - 1 && item.right > c.left + 1);
        if (!target) {
          target = { top: item.top, bottom: item.bottom, left: item.left, right: item.right, items: [] };
          cols.push(target);
        } else {
          target.top = Math.min(target.top, item.top);
          target.bottom = Math.max(target.bottom, item.bottom);
          target.left = Math.min(target.left, item.left);
          target.right = Math.max(target.right, item.right);
        }
        target.items.push(item);
      }
      cols.sort((a, b) => a.left - b.left);
      if (rawRowGap > 0) {
        for (const col of cols) {
          col.items.sort((a, b) => a.top - b.top);
          for (let i = 0; i < col.items.length - 1; i++) {
            const space = col.items[i + 1].top - col.items[i].bottom;
            if (space >= 0.5) {
              const gh = Math.min(space, rawRowGap);
              pushGap(col.left, col.items[i].bottom + (space - gh) / 2, col.right - col.left, gh, 'row');
            }
          }
        }
      }
      if (rawColGap > 0) {
        for (let i = 0; i < cols.length - 1; i++) {
          const space = cols[i + 1].left - cols[i].right;
          if (space >= 0.5) {
            const gw = Math.min(space, rawColGap);
            const spanTop = Math.min(cols[i].top, cols[i + 1].top);
            const spanBottom = Math.max(cols[i].bottom, cols[i + 1].bottom);
            pushGap(cols[i].right + (space - gw) / 2, spanTop, gw, spanBottom - spanTop, 'column');
          }
        }
      }
    }
    return out;
  };
  const gapRects = computeGapRects();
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
  const classes = classListOf(el).slice(0, 20);
  const textPreview = directTextOf(el);
  const visibleText = includeDetail ? extractVisibleText(el) : undefined;
  const role = truncateText(el.getAttribute('role') || implicitRoleOf(el), 40);
  const accessibleName = includeDetail ? accessibleNameOf(el) : undefined;
  const safeAttributes = includeDetail ? extractSafeAttributes(el) : undefined;
  const selector = selectorOf(el);
  const stableSelector = truncateText(stableSelectorOf(el), 512) || selector;
  const frameUrl = doc !== document && doc.location && doc.location.href ? String(doc.location.href) : undefined;
  const rawHtml = String(el.outerHTML || '');
  const outerHtml = rawHtml.length > 2000 ? rawHtml.slice(0, 2000) + '…' : rawHtml;

  let domTree;
  let doctype;
  if (includeDetail && doc.documentElement) {
    const expandSet = new Set();
    let cur = el;
    while (cur && cur.nodeType === 1) {
      expandSet.add(cur);
      cur = cur.parentElement;
    }
    expandSet.add(doc.documentElement);
    if (doc.body) expandSet.add(doc.body);
    domTree = serializeTreeNode(doc.documentElement, expandSet);
    if (doc.doctype && doc.doctype.name) {
      doctype = '<!DOCTYPE ' + doc.doctype.name + '>';
    }
  }

  return {
    tag: el.tagName.toLowerCase(),
    ...(el.id ? { id: el.id } : {}),
    classes,
    selector,
    ...(stableSelector ? { stableSelector } : {}),
    label: labelOf(el),
    ...(role ? { role } : {}),
    ...(accessibleName ? { accessibleName } : {}),
    rect: {
      x: Math.round(rect.left + offsetX),
      y: Math.round(rect.top + offsetY),
      width: Math.round(rect.width),
      height: Math.round(rect.height)
    },
    boxModel: {
      margin: [px(cs.marginTop), px(cs.marginRight), px(cs.marginBottom), px(cs.marginLeft)],
      border: [px(cs.borderTopWidth), px(cs.borderRightWidth), px(cs.borderBottomWidth), px(cs.borderLeftWidth)],
      padding: [px(cs.paddingTop), px(cs.paddingRight), px(cs.paddingBottom), px(cs.paddingLeft)],
      ...(rowGapVal > 0 ? { rowGap: rowGapVal } : {}),
      ...(colGapVal > 0 ? { columnGap: colGapVal } : {}),
      ...(gapRects.length > 0 ? { gapRects } : {}),
    },
    attributes,
    ...(safeAttributes ? { safeAttributes } : {}),
    inlineStyle: el.getAttribute('style') || '',
    computedStyles,
    ...(allComputedStyles ? { allComputedStyles } : {}),
    ...(textPreview ? { textPreview } : {}),
    ...(visibleText ? { visibleText } : {}),
    outerHtml,
    ...(frameUrl ? { frameUrl } : {}),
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
