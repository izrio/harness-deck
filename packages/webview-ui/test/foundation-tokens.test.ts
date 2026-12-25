import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { cn } from '../src/lib/utils.ts';

const css = readFileSync(resolve(import.meta.dirname, '../src/styles/beautifului-foundation.css'), 'utf8');

/** 取出第一个以 `selector {` 开头的顶层块内容。 */
function block(selector: string): string {
  const start = css.indexOf(`${selector} {`);
  expect(start, `未找到 ${selector} 块`).toBeGreaterThanOrEqual(0);
  let depth = 0;
  for (let i = css.indexOf('{', start); i < css.length; i++) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}' && --depth === 0) return css.slice(start, i + 1);
  }
  throw new Error(`${selector} 块未闭合`);
}

describe('beautifului-foundation 设计令牌', () => {
  const root = block(':root');
  const dark = block('.dark');
  const theme = block('@theme inline');

  it('--ink-4 在亮色、暗色与 @theme inline 中均已定义', () => {
    expect(root).toMatch(/--ink-4:/);
    expect(dark).toMatch(/--ink-4:/);
    expect(theme).toContain('--color-ink-4: var(--ink-4);');
  });

  it('shadcn 的 --color-accent 指向中性 hover 面，前景色不再是写死的白色', () => {
    expect(theme).toContain('--color-accent: var(--shadcn-accent);');
    expect(root).toContain('--shadcn-accent: var(--hover);');
    expect(dark).toContain('--shadcn-accent: var(--hover);');
    expect(root).toContain('--accent-foreground: var(--ink);');
    expect(dark).toContain('--accent-foreground: var(--ink);');
  });

  it('品牌色通过 --color-brand / --color-brand-foreground 暴露，accent-ink 与 accent-tint 保持不变', () => {
    expect(theme).toContain('--color-brand: var(--accent);');
    expect(theme).toContain('--color-brand-foreground: var(--brand-foreground);');
    expect(theme).toContain('--color-accent-ink: var(--accent-ink);');
    expect(theme).toContain('--color-accent-tint: var(--accent-tint);');
  });

  it('暗色主题保留偏灰的层级底色，不使用纯黑 #000000 / #0a0a0a', () => {
    expect(dark).not.toContain('#000000');
    expect(dark).not.toContain('#0a0a0a');
    expect(dark).toContain('--canvas: oklch(0.222 0.008 264);');
    expect(dark).toContain('--surface: oklch(0.258 0.01 266);');
  });

  it('全局 :focus-visible 声明位于 @layer base 内，避免覆盖 Tailwind 工具类造成双蓝框', () => {
    expect(css).toMatch(/@layer base\s*\{\s*:focus-visible\s*\{/u);
  });

  it('prefers-reduced-motion 覆盖所有入场与额度跳动动画类名，并支持 data-motion 覆盖', () => {
    const reduced = block('@media (prefers-reduced-motion: reduce)');
    const forcedReduced = block(":root[data-motion='reduced']");
    expect(reduced).toContain(":root:not([data-motion='on'])");
    for (const cls of [
      '.animate-fade-up',
      '.animate-fade-up-lg',
      '.animate-fade-up-strong',
      '.animate-fade-in',
      '.animate-fade-in-slow',
      '.animate-pop-in',
      '.animate-pop-in-slow',
      '.animate-to-bottom-in',
      '.animate-quota-tick-down',
      '.animate-quota-tick-up',
    ]) {
      expect(reduced).toContain(cls);
      expect(forcedReduced).toContain(cls);
    }
  });

  it('cn() 正确识别自定义字阶、圆角、控件高度与阴影，不与文字颜色互相覆盖', () => {
    const fontSizes = [
      'text-3xs',
      'text-2xs',
      'text-label',
      'text-micro',
      'text-caption',
      'text-body-sm',
      'text-body',
      'text-heading-sm',
      'text-heading',
      'text-title',
      'text-display',
    ];
    for (const sizeCls of fontSizes) {
      expect(cn(sizeCls, 'text-ink')).toBe(`${sizeCls} text-ink`);
      expect(cn('text-ink', sizeCls)).toBe(`text-ink ${sizeCls}`);
    }
    expect(cn('text-heading text-ink', 'text-heading-sm')).toBe('text-ink text-heading-sm');
    expect(cn('text-sm', 'text-body')).toBe('text-body');
    expect(cn('text-body', 'text-sm')).toBe('text-sm');
    expect(cn('rounded-md', 'rounded-tight')).toBe('rounded-tight');
    expect(cn('rounded-t-md', 'rounded-t-card')).toBe('rounded-t-card');
    expect(cn('rounded-xl', 'rounded-card')).toBe('rounded-card');
    expect(cn('h-9', 'h-ctl-sm')).toBe('h-ctl-sm');
    expect(cn('h-ctl-sm', 'h-6')).toBe('h-6');
    expect(cn('h-ctl-sm', 'size-ctl-xs')).toBe('size-ctl-xs');
    expect(cn('min-h-row', 'min-h-8')).toBe('min-h-8');
    expect(cn('shadow-xs', 'shadow-card')).toBe('shadow-card');
  });

  it('oxlint no-undefined-semantic-color 能识别变体前缀、感叹号与任意透明度且不重复报错', async () => {
    const pluginUrl = pathToFileURL(resolve(import.meta.dirname, '../../../oxlint-plugins/harness-deck.mjs')).href;
    const mod = (await import(/* @vite-ignore */ pluginUrl)) as {
      default: {
        rules: Record<
          string,
          {
            create: (ctx: {
              filename: string;
              report: (info: { node: unknown; messageId: string; data?: Record<string, string> }) => void;
            }) => Record<string, (node: unknown) => void>;
          }
        >;
      };
    };
    const rule = mod.default.rules['no-undefined-semantic-color']!;
    const reported: Array<{ cls?: string; name?: string }> = [];
    const visitors = rule.create({
      filename: '/repo/packages/webview-ui/src/components/Demo.tsx',
      report: ({ data }) => reported.push({ cls: data?.cls, name: data?.name }),
    });
    const lit = {
      type: 'Literal',
      value:
        'text-ok hover:text-err bg-warn-tint hover:bg-danger dark:text-success/50 [@media(hover:none)]:border-error !bg-warning text-info/[0.5] bg-subtle!',
    };
    const call = {
      type: 'CallExpression',
      callee: { type: 'Identifier', name: 'cn' },
      arguments: [lit],
    };
    const attr = {
      type: 'JSXAttribute',
      name: { type: 'JSXIdentifier', name: 'className' },
      value: { type: 'JSXExpressionContainer', expression: call },
    };
    visitors.JSXAttribute?.(attr);
    visitors.CallExpression?.(call);
    expect(reported).toEqual([
      { cls: 'hover:bg-danger', name: 'danger' },
      { cls: 'dark:text-success/50', name: 'success' },
      { cls: '[@media(hover:none)]:border-error', name: 'error' },
      { cls: '!bg-warning', name: 'warning' },
      { cls: 'text-info/[0.5]', name: 'info' },
      { cls: 'bg-subtle!', name: 'subtle' },
    ]);
  });
});
