/**
 * 浏览器 DOM 元素批注与 Markdown / 计划文档划词批注的纯格式化工具。
 */
import type { BrowserDomElement } from '@harness-deck/shared';

const KEY_STYLE_PROPS = ['display', 'position', 'color', 'background-color', 'font-size', 'font-weight', 'padding', 'margin', 'gap', 'border-radius'] as const;

export interface BrowserElementAnnotationInput {
  readonly element: BrowserDomElement;
  readonly pageUrl?: string;
  readonly note: string;
}

export function formatBrowserElementAnnotation(input: BrowserElementAnnotationInput): string {
  const { element, pageUrl } = input;
  const note = input.note.trim();
  const lines: string[] = [];

  lines.push(`[Browser Element Annotation]`);
  if (pageUrl?.trim()) {
    lines.push(`- Page: ${pageUrl.trim()}`);
  }
  lines.push(`- Element: \`${element.label || element.tag}\``);
  lines.push(`- Selector: \`${element.stableSelector || element.selector}\``);
  lines.push(
    `- Rect: ${Math.round(element.rect.width)}×${Math.round(element.rect.height)} @ (${Math.round(element.rect.x)}, ${Math.round(element.rect.y)})`,
  );

  const text = (element.visibleText || element.textPreview)?.trim();
  if (text) {
    const clipped = text.length > 240 ? `${text.slice(0, 240)}…` : text;
    lines.push(`- Text: "${clipped.replace(/"/gu, '\\"')}"`);
  }

  const topRule = element.matchedRules?.find((r) => r.source && r.source !== 'user agent stylesheet');
  if (topRule?.source) {
    lines.push(`- Source CSS: \`${topRule.source}\` (${topRule.selector})`);
  }

  const styles = element.computedStyles ?? {};
  const styleSummary: string[] = [];
  for (const prop of KEY_STYLE_PROPS) {
    const val = styles[prop]?.trim();
    if (!val || val === 'none' || val === 'normal' || val === '0px' || val === 'rgba(0, 0, 0, 0)') continue;
    styleSummary.push(`${prop}: ${val}`);
    if (styleSummary.length >= 6) break;
  }
  if (styleSummary.length > 0) {
    lines.push(`- Key Styles: ${styleSummary.join('; ')}`);
  }

  if (note) {
    lines.push('');
    lines.push(note);
  }
  return lines.join('\n');
}

export interface MarkdownSelectionAnnotationInput {
  readonly quote: string;
  readonly note: string;
  readonly sourceTitle?: string;
  readonly sourcePath?: string;
}

export function formatMarkdownSelectionAnnotation(input: MarkdownSelectionAnnotationInput): string {
  const cleanedQuote = input.quote
    .replace(/\r\n/gu, '\n')
    .trim()
    .slice(0, 1_200);
  const note = input.note.trim();
  const headerTarget = input.sourcePath?.trim() || input.sourceTitle?.trim();
  const lines: string[] = [];

  if (headerTarget) {
    lines.push(`> [${headerTarget}]`);
  }
  for (const line of cleanedQuote.split('\n')) {
    lines.push(`> ${line}`);
  }
  if (note) {
    lines.push('');
    lines.push(note);
  }
  return lines.join('\n');
}
