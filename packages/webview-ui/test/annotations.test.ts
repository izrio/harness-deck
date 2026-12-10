import { describe, expect, it } from 'vitest';
import type { BrowserDomElement } from '@harness-deck/shared';
import { formatBrowserElementAnnotation, formatMarkdownSelectionAnnotation } from '../src/lib/annotations.ts';

describe('annotations formatting', () => {
  const sampleElement: BrowserDomElement = {
    tag: 'button',
    id: 'submit-btn',
    classes: ['btn', 'btn-primary'],
    selector: '#submit-btn',
    label: 'button#submit-btn.btn',
    rect: { x: 120.4, y: 240.6, width: 108.2, height: 36.1 },
    attributes: [{ name: 'type', value: 'submit' }],
    computedStyles: {
      display: 'inline-flex',
      color: 'rgb(255, 255, 255)',
      'background-color': 'rgb(27, 78, 216)',
      'font-size': '14px',
      margin: '0px',
    },
    textPreview: 'Save Changes',
    inlineStyle: '',
    outerHtml: '<button id="submit-btn" class="btn btn-primary">Save Changes</button>',
    ancestors: [],
    children: [],
    matchedRules: [
      {
        selector: '.btn-primary',
        origin: 'regular',
        source: 'Button.css:18',
        declarations: [{ name: 'background-color', value: '#1b4ed8' }],
      },
    ],
  };

  it('formats browser element annotation with selector, CSS source, styles, and note', () => {
    const out = formatBrowserElementAnnotation({
      element: sampleElement,
      pageUrl: 'http://localhost:5173/settings',
      note: '把按钮圆角改小一点并加一个图标',
    });

    expect(out).toContain('[Browser Element Annotation]');
    expect(out).toContain('http://localhost:5173/settings');
    expect(out).toContain('`#submit-btn`');
    expect(out).toContain('108×36 @ (120, 241)');
    expect(out).toContain('Save Changes');
    expect(out).toContain('Button.css:18');
    expect(out).toContain('display: inline-flex');
    expect(out).not.toContain('margin: 0px');
    expect(out).toContain('把按钮圆角改小一点并加一个图标');
  });

  it('formats markdown selection annotation with source path and multi-line blockquote', () => {
    const out = formatMarkdownSelectionAnnotation({
      quote: 'First line\nSecond line',
      note: '这里改为异步实现',
      sourceTitle: 'plan.md',
      sourcePath: 'docs/plan.md',
    });

    expect(out).toBe('> [docs/plan.md]\n> First line\n> Second line\n\n这里改为异步实现');
  });
});
