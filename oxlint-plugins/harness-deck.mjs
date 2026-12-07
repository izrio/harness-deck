/**
 * Halo Oxlint JS 插件（迁移自 eslint-rules/test-discipline.mjs + UI 边界约束）：
 * - `no-sleep-in-tests`：测试里不要用 sleep / 定时器等真实时间
 * - `no-wall-clock-in-tests`：不要用 Date.now() / performance.now() 的差值做断言
 * - `quarantine-needs-issue`：it.skip / describe.skip / it.todo 必须在上方写 `// quarantine: #<issue> <原因>`
 * - `no-uppercase-ui-import`：禁止从 `ui/[A-Z]*` 导入非 shadcn 官方小写组件
 * - `no-iconify-root-import`：禁止整包导入 `@iconify-icons/<set>` 索引，必须按单图标子路径导入
 * - `no-undefined-semantic-color`：禁止使用主题未定义的语义色工具类（如 `bg-danger` / `text-success`）
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const TEST_FILE = /(?:^|\/)test\/.*\.(?:test|spec)\.(?:ts|tsx)$|(?:^|\/)src\/.*\.(?:test|spec)\.(?:ts|tsx)$/u;

function isTestFile(filename) {
  return TEST_FILE.test(filename.replace(/\\/gu, '/'));
}

function calleeName(callee) {
  if (!callee) return undefined;
  if (callee.type === 'Identifier') return callee.name;
  if (callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier') {
    return callee.property.name;
  }
  return undefined;
}

function memberRootName(node) {
  if (!node) return undefined;
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'MemberExpression') return memberRootName(node.object);
  return undefined;
}

const noSleepInTests = {
  meta: {
    type: 'suggestion',
    docs: { description: '测试里不要用真实时间等待，改为等待具体事件或 promise' },
    schema: [],
    messages: {
      sleep: '测试里不要用 setTimeout / sleep 等真实时间等待；改为等待具体事件、promise 或可 drain 的队列（见 AGENTS.md 测试规则）。',
    },
  },
  create(context) {
    if (!isTestFile(context.filename)) return {};
    return {
      CallExpression(node) {
        const name = calleeName(node.callee);
        if (name === 'setTimeout' || name === 'setInterval' || name === 'sleep' || name === 'delay') {
          context.report({ node, messageId: 'sleep' });
        }
      },
    };
  },
};

const noWallClockInTests = {
  meta: {
    type: 'suggestion',
    docs: { description: '不要用墙上时钟的差值做断言' },
    schema: [],
    messages: {
      wallClock: '不要用 Date.now() / performance.now() 的差值做断言；断言事件、次数或持久化状态（见 AGENTS.md 测试规则）。',
    },
  },
  create(context) {
    if (!isTestFile(context.filename)) return {};
    const sourceCode = context.sourceCode;
    return {
      CallExpression(node) {
        const name = calleeName(node.callee);
        const root = memberRootName(node.callee);
        const isClock =
          (name === 'now' && (root === 'Date' || root === 'performance')) ||
          (name === 'now' && node.callee.type === 'Identifier' && node.callee.name === 'now');
        if (!isClock) return;
        const parent = node.parent;
        const inDifference = parent?.type === 'BinaryExpression' && parent.operator === '-';
        if (!inDifference) return;
        const ancestors =
          typeof sourceCode?.getAncestors === 'function'
            ? sourceCode.getAncestors(node)
            : (() => {
                const list = [];
                let cur = node.parent;
                while (cur) {
                  list.push(cur);
                  cur = cur.parent;
                }
                return list;
              })();
        const inExpect = ancestors.some(
          (ancestor) => ancestor.type === 'CallExpression' && calleeName(ancestor.callee) === 'expect',
        );
        if (inExpect) context.report({ node, messageId: 'wallClock' });
      },
    };
  },
};

const QUARANTINE = /\/\/\s*quarantine:\s*#\d+/u;

const quarantineNeedsIssue = {
  meta: {
    type: 'problem',
    docs: { description: '跳过的测试必须带 tracking issue' },
    schema: [],
    messages: {
      missing: '跳过的测试必须在上方写 `// quarantine: #<issue> <原因>`，否则会变成永久遗忘的用例。',
    },
  },
  create(context) {
    if (!isTestFile(context.filename)) return {};
    const sourceCode = context.sourceCode;
    return {
      CallExpression(node) {
        const name = calleeName(node.callee);
        if (name !== 'skip' && name !== 'todo') return;
        const root = memberRootName(node.callee);
        if (root !== 'it' && root !== 'test' && root !== 'describe') return;
        const line = node.loc?.start.line ?? 0;
        const previous = line > 1 ? (sourceCode?.lines?.[line - 2] ?? '') : '';
        if (!QUARANTINE.test(previous)) {
          context.report({ node, messageId: 'missing' });
        }
      },
    };
  },
};

const UPPERCASE_UI_IMPORT = /(?:^|\/)ui\/[A-Z]/u;

const noUppercaseUiImport = {
  meta: {
    type: 'problem',
    docs: { description: 'src/components/ui/ 仅限通过 shadcn CLI 安装的官方小写组件文件' },
    schema: [],
    messages: {
      uppercaseUi: 'src/components/ui/ 仅限通过 shadcn CLI 安装的官方小写组件文件，禁止手写新造基础组件（见 AGENTS.md）。',
    },
  },
  create(context) {
    return {
      ImportDeclaration(node) {
        const value = node.source?.value;
        if (typeof value === 'string' && UPPERCASE_UI_IMPORT.test(value)) {
          context.report({ node, messageId: 'uppercaseUi' });
        }
      },
    };
  },
};

const ICONIFY_ROOT_IMPORT = /^@iconify-icons\/[^/]+$/u;

/**
 * 语义色类名必须能在主题里找到对应 `--color-<name>`，否则 Tailwind 不会生成样式，
 * 颜色会静默回落成继承色 / 透明（例如历史上的 `bg-err`、`text-ok`）。
 */
const SEMANTIC_COLOR_NAMES = [
  'ok',
  'warn',
  'err',
  'info',
  'success',
  'warning',
  'danger',
  'error',
  'subtle',
  'elevated',
  'overlay',
];
const COLOR_UTILITY = new RegExp(
  `^(?:bg|text|border|ring|fill|stroke|outline|divide|accent|caret|decoration)-((?:${SEMANTIC_COLOR_NAMES.join('|')})(?:-tint)?)(?:\\/(?:\\d{1,3}|\\[[^\\]]+\\]))?$`,
  'u',
);
const THEME_CSS = fileURLToPath(new URL('../packages/webview-ui/src/styles/beautifului-foundation.css', import.meta.url));

let definedSemanticColors;

/** 剥离 Tailwind 变体前缀（支持含冒号的任意变体，如 `[@media(hover:none)]:`）与前后 `!`。 */
function stripTailwindVariants(cls) {
  let depth = 0;
  let lastColon = -1;
  for (let i = 0; i < cls.length; i++) {
    const ch = cls[i];
    if (ch === '[' || ch === '(') depth++;
    else if ((ch === ']' || ch === ')') && depth > 0) depth--;
    else if (ch === ':' && depth === 0) lastColon = i;
  }
  const base = lastColon >= 0 ? cls.slice(lastColon + 1) : cls;
  return base.replace(/^!/u, '').replace(/!$/u, '');
}

/** 提取 CSS 中所有 `@theme ... { ... }` 块内容（已移除注释）。 */
function extractThemeBlocks(rawCss) {
  const css = rawCss.replace(/\/\*[\s\S]*?\*\//gu, '');
  const blocks = [];
  for (const match of css.matchAll(/@theme\b[^{]*\{/gu)) {
    const openIdx = match.index + match[0].length - 1;
    let depth = 0;
    for (let i = openIdx; i < css.length; i++) {
      if (css[i] === '{') depth++;
      else if (css[i] === '}' && --depth === 0) {
        blocks.push(css.slice(openIdx + 1, i));
        break;
      }
    }
  }
  return blocks;
}

/** 读取主题 CSS 的 `@theme` 块里实际声明的 `--color-<name>`，作为唯一可信来源。 */
function semanticColorsFromTheme() {
  if (definedSemanticColors) return definedSemanticColors;
  let css = '';
  try {
    css = readFileSync(THEME_CSS, 'utf8');
  } catch {
    definedSemanticColors = new Set(SEMANTIC_COLOR_NAMES.flatMap((base) => [base, `${base}-tint`]));
    return definedSemanticColors;
  }
  const found = new Set();
  for (const block of extractThemeBlocks(css)) {
    for (const match of block.matchAll(/--color-([a-z0-9-]+)\s*:/gu)) {
      const name = match[1];
      if (SEMANTIC_COLOR_NAMES.includes(name) || SEMANTIC_COLOR_NAMES.some((base) => name === `${base}-tint`)) {
        found.add(name);
      }
    }
  }
  definedSemanticColors = found;
  return definedSemanticColors;
}

function collectStringNodes(node, out) {
  if (!node || typeof node !== 'object') return out;
  if (node.type === 'Literal' && typeof node.value === 'string') {
    out.push({ node, text: node.value });
    return out;
  }
  if (node.type === 'TemplateElement') {
    out.push({ node, text: node.value?.raw ?? '' });
    return out;
  }
  for (const key of Object.keys(node)) {
    if (key === 'parent' || key === 'loc' || key === 'range') continue;
    const value = node[key];
    if (Array.isArray(value)) {
      for (const item of value) collectStringNodes(item, out);
    } else if (value && typeof value === 'object' && typeof value.type === 'string') {
      collectStringNodes(value, out);
    }
  }
  return out;
}

const noUndefinedSemanticColor = {
  meta: {
    type: 'problem',
    docs: { description: '禁止使用主题未定义的语义色工具类' },
    schema: [],
    messages: {
      undefinedColor:
        '语义色类 `{{cls}}` 在 beautifului-foundation.css 的 @theme 中没有对应的 --color-{{name}}，Tailwind 不会生成样式，颜色会静默回落成继承色或透明。请在主题补齐该变量，或改用已定义的语义色（见 AGENTS.md）。',
    },
  },
  create(context) {
    if (!/packages[\\/]webview-ui[\\/]src[\\/]/u.test(context.filename.replace(/\\/gu, '/'))) return {};
    const defined = semanticColorsFromTheme();
    const visitedNodes = new WeakSet();
    const check = (entries) => {
      for (const { node, text } of entries) {
        if (visitedNodes.has(node)) continue;
        visitedNodes.add(node);
        for (const cls of text.split(/\s+/u)) {
          if (!cls) continue;
          const utility = stripTailwindVariants(cls);
          const match = COLOR_UTILITY.exec(utility);
          if (!match) continue;
          const name = match[1];
          if (defined.has(name)) continue;
          context.report({ node, messageId: 'undefinedColor', data: { cls, name } });
        }
      }
    };
    return {
      JSXAttribute(node) {
        const attrName = node.name?.type === 'JSXIdentifier' ? node.name.name : undefined;
        if (attrName !== 'className' && attrName !== 'class') return;
        if (!node.value) return;
        check(collectStringNodes(node.value, []));
      },
      CallExpression(node) {
        const name = calleeName(node.callee);
        if (name !== 'cn' && name !== 'clsx' && name !== 'classNames' && name !== 'cva') return;
        check(node.arguments.flatMap((arg) => collectStringNodes(arg, [])));
      },
    };
  },
};

const noIconifyRootImport = {
  meta: {
    type: 'problem',
    docs: { description: '禁止整包导入 @iconify-icons/<set> 索引，必须按单图标子路径导入' },
    schema: [],
    messages: {
      rootImport: '请按单图标子路径导入（如 @iconify-icons/lucide/check），禁止引入整包图标索引（见 AGENTS.md）。',
    },
  },
  create(context) {
    return {
      ImportDeclaration(node) {
        const value = node.source?.value;
        if (typeof value === 'string' && ICONIFY_ROOT_IMPORT.test(value)) {
          context.report({ node, messageId: 'rootImport' });
        }
      },
    };
  },
};

export default {
  meta: { name: 'harness-deck' },
  rules: {
    'no-sleep-in-tests': noSleepInTests,
    'no-wall-clock-in-tests': noWallClockInTests,
    'quarantine-needs-issue': quarantineNeedsIssue,
    'no-uppercase-ui-import': noUppercaseUiImport,
    'no-iconify-root-import': noIconifyRootImport,
    'no-undefined-semantic-color': noUndefinedSemanticColor,
  },
};
