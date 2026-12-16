/**
 * 内置浏览器 AI 自动化原语（供 BrowserMcpServer 调用，实时同步画面与操作高亮）与元素裁剪截图。
 */
import type { BrowserConsoleEntry, BrowserDomElement } from '@harness-deck/shared';
import type { CdpClient } from './CdpClient.ts';
import type { BrowserDevtools } from './browserDevtools.ts';
import type { BrowserDomInspector, BrowserSelectedElementSummary } from './browserDomInspector.ts';
import type { BrowserKeyInput, BrowserMouseInput } from './browserInput.ts';
import { DOM_INSPECT_SERIALIZER } from './domInspect.ts';

export interface BrowserSnapshotElement {
  readonly ref: string;
  readonly tag: string;
  readonly role?: string;
  readonly name: string;
  readonly type?: string;
  readonly value?: string;
  readonly placeholder?: string;
  readonly href?: string;
  readonly disabled?: boolean;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface BrowserPageSnapshot {
  readonly url: string;
  readonly title: string;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly text: string;
  readonly elements: readonly BrowserSnapshotElement[];
  readonly selectedElement?: BrowserSelectedElementSummary;
}

const SNAPSHOT_SCRIPT = `(() => {
  const maxElements = __MAX_ELEMENTS__;
  const selectors = [
    'a[href]',
    'button',
    'input:not([type="hidden"])',
    'textarea',
    'select',
    '[role="button"]',
    '[role="link"]',
    '[role="textbox"]',
    '[role="checkbox"]',
    '[role="radio"]',
    '[role="tab"]',
    '[role="menuitem"]',
    '[role="combobox"]',
    '[contenteditable="true"]',
  ].join(',');

  document.querySelectorAll('[data-hd-ref]').forEach((el) => el.removeAttribute('data-hd-ref'));

  const nodes = Array.from(document.querySelectorAll(selectors));
  const elements = [];
  let seq = 1;

  for (const el of nodes) {
    if (elements.length >= maxElements) break;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) continue;
    if (rect.bottom < 0 || rect.right < 0 || rect.top > window.innerHeight * 2.5 || rect.left > window.innerWidth * 2) continue;

    const ref = 'e' + seq++;
    el.setAttribute('data-hd-ref', ref);

    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || undefined;
    const ariaLabel = el.getAttribute('aria-label') || '';
    const titleAttr = el.getAttribute('title') || '';
    const placeholder = el.getAttribute('placeholder') || undefined;
    const textContent = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
    const name = (ariaLabel || textContent || placeholder || titleAttr || el.getAttribute('name') || '').slice(0, 120);
    const type = el.getAttribute('type') || undefined;
    const href = tag === 'a' ? (el.getAttribute('href') || '').slice(0, 200) : undefined;
    const isInput = tag === 'input' || tag === 'textarea' || tag === 'select';
    const rawValue = isInput ? String(el.value ?? '') : undefined;
    const value = rawValue !== undefined ? (type === 'password' ? '***' : rawValue.slice(0, 120)) : undefined;
    const disabled = Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true');

    elements.push({
      ref,
      tag,
      ...(role ? { role } : {}),
      name,
      ...(type ? { type } : {}),
      ...(value !== undefined && value !== '' ? { value } : {}),
      ...(placeholder ? { placeholder } : {}),
      ...(href ? { href } : {}),
      ...(disabled ? { disabled: true } : {}),
      x: Math.round(rect.left + rect.width / 2),
      y: Math.round(rect.top + rect.height / 2),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    });
  }

  const rawText = (document.body?.innerText || '').replace(/\\n{3,}/g, '\\n\\n').trim();
  const text = rawText.length > 4000 ? rawText.slice(0, 4000) + '…' : rawText;

  return {
    url: window.location.href,
    title: document.title || '',
    viewport: { width: window.innerWidth, height: window.innerHeight },
    text,
    elements,
  };
})()`;

export interface BrowserAiActionsHost {
  readonly ensureRunning: (url?: string) => Promise<void>;
  readonly requireClient: () => CdpClient;
  readonly getClient: () => CdpClient | undefined;
  readonly isRunning: () => boolean;
  readonly getUrl: () => string;
  readonly getTitle: () => string;
  readonly setPageIdentity: (url: string, title: string) => void;
  readonly getViewport: () => { readonly width: number; readonly height: number };
  readonly navigate: (url: string) => Promise<{ readonly url: string; readonly title: string }>;
  readonly syncNavigationState: () => Promise<void>;
  readonly dispatchMouse: (input: BrowserMouseInput) => Promise<void>;
  readonly dispatchKey: (input: BrowserKeyInput) => Promise<void>;
  readonly recordAiAction: (tool: string, summary: string, x?: number, y?: number) => void;
  readonly domInspector: BrowserDomInspector;
  readonly devtools: BrowserDevtools;
}

export class BrowserAiActions {
  constructor(private readonly host: BrowserAiActionsHost) {}

  async aiNavigate(url: string): Promise<{ readonly url: string; readonly title: string }> {
    this.host.recordAiAction('browser_navigate', `打开 ${url}`);
    return this.host.navigate(url);
  }

  async aiSnapshot(maxElements = 60): Promise<BrowserPageSnapshot> {
    await this.host.ensureRunning();
    this.host.recordAiAction('browser_snapshot', '读取页面结构与可交互元素');
    const client = this.host.requireClient();
    const clamped = Math.max(10, Math.min(150, Math.round(maxElements)));
    const expression = SNAPSHOT_SCRIPT.replace('__MAX_ELEMENTS__', String(clamped));
    const evalRes = await client.send<{
      result?: { value?: BrowserPageSnapshot };
      exceptionDetails?: { text?: string };
    }>('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: false,
    });
    if (evalRes.exceptionDetails) {
      throw new Error(evalRes.exceptionDetails.text || 'Failed to collect page snapshot');
    }
    const snap = evalRes.result?.value;
    if (!snap) {
      throw new Error('Empty page snapshot');
    }
    this.host.setPageIdentity(snap.url, snap.title);
    const selectedElement = this.host.domInspector.getSelectedElementSummary();
    return selectedElement ? { ...snap, selectedElement } : snap;
  }

  /** 读取用户在内置浏览器中当前选中/高亮的 DOM 区块详情（实时刷新页面状态，断连/移除时回退缓存）。 */
  async aiGetSelectedElement(): Promise<Record<string, unknown>> {
    this.host.recordAiAction('browser_selected_element', '读取当前选中的页面元素');
    const cached = this.host.domInspector.getSelectedElement();
    if (!cached) {
      return {
        selected: false,
        url: this.host.getUrl(),
        title: this.host.getTitle(),
        message: 'No element is currently selected in the Halo built-in browser.',
      };
    }

    let live: BrowserDomElement | undefined;
    let stale = false;
    const client = this.host.getClient();
    const lastSelectedSelector = this.host.domInspector.getSelectedSelector();
    if (client?.connected) {
      try {
        const fallbackLookup = lastSelectedSelector
          ? `document.querySelector(${JSON.stringify(lastSelectedSelector)})`
          : 'null';
        const res = await client.send<{ result?: { value?: BrowserDomElement | null } }>(
          'Runtime.evaluate',
          {
            expression: `(() => {
              ${DOM_INSPECT_SERIALIZER}
              let el = (globalThis.__haloSelectedElement && typeof globalThis.__haloSelectedElement.deref === 'function')
                ? globalThis.__haloSelectedElement.deref()
                : null;
              if (!el || !el.isConnected) el = ${fallbackLookup};
              if (!el || !el.isConnected) return null;
              return serializeElement(el, { includeDetail: true });
            })()`,
            returnByValue: true,
            awaitPromise: false,
          },
          4_000,
        );
        if (res.result?.value) {
          live = await this.host.domInspector.enrichElementWithStyles(
            client,
            res.result.value,
            `(() => { const w = globalThis.__haloSelectedElement?.deref?.(); return (w && w.isConnected) ? w : ${fallbackLookup}; })()`,
          );
          this.host.domInspector.recordSelectedElement(live);
        } else {
          stale = true;
        }
      } catch {
        stale = true;
      }
    } else {
      stale = true;
    }

    const target = live ?? cached;
    const text = target.visibleText || target.textPreview;
    const matchedRules = target.matchedRules
      ?.filter((r) => r.origin !== 'user-agent' && r.declarations.length > 0)
      .slice(0, 6)
      .map((r) => ({
        selector: r.selector,
        ...(r.source ? { source: r.source } : {}),
        origin: r.origin,
        ...(r.inheritedFrom ? { inheritedFrom: r.inheritedFrom } : {}),
        declarations: r.declarations
          .filter((d) => !d.disabled && !d.overridden)
          .slice(0, 12)
          .map((d) => `${d.name}: ${d.value}${d.important ? ' !important' : ''}`),
      }));

    return {
      selected: true,
      ...(stale ? { stale: true } : {}),
      url: this.host.domInspector.getSelectedUrl() || this.host.getUrl(),
      title: this.host.getTitle(),
      viewport: this.host.getViewport(),
      label: target.label,
      tag: target.tag,
      ...(target.id ? { id: target.id } : {}),
      classes: target.classes,
      selector: target.stableSelector || target.selector,
      ...(target.stableSelector && target.stableSelector !== target.selector ? { domPath: target.selector } : {}),
      ...(target.role ? { role: target.role } : {}),
      ...(target.accessibleName ? { accessibleName: target.accessibleName } : {}),
      ...(text ? { text } : {}),
      ...(target.safeAttributes ? { attributes: target.safeAttributes } : {}),
      ...(target.frameUrl ? { frameUrl: target.frameUrl } : {}),
      rect: target.rect,
      computedStyles: target.computedStyles,
      ...(matchedRules && matchedRules.length > 0 ? { matchedRules } : {}),
      outerHtml: target.outerHtml,
    };
  }

  async aiClick(args: {
    readonly ref?: string;
    readonly selector?: string;
    readonly x?: number;
    readonly y?: number;
    readonly button?: 'left' | 'middle' | 'right';
    readonly doubleClick?: boolean;
  }): Promise<{ readonly x: number; readonly y: number; readonly label?: string }> {
    await this.host.ensureRunning();
    const coords = await this.resolveTargetCoords(args);
    const button = args.button ?? 'left';
    const label = coords.label || args.ref || args.selector || `(${coords.x}, ${coords.y})`;
    this.host.recordAiAction('browser_click', `点击 ${label}`, coords.x, coords.y);

    await this.host.dispatchMouse({ action: 'move', x: coords.x, y: coords.y, button: 'none' });
    await this.host.dispatchMouse({ action: 'down', x: coords.x, y: coords.y, button, clickCount: 1 });
    await this.host.dispatchMouse({ action: 'up', x: coords.x, y: coords.y, button, clickCount: 1 });
    if (args.doubleClick) {
      await this.host.dispatchMouse({ action: 'down', x: coords.x, y: coords.y, button, clickCount: 2 });
      await this.host.dispatchMouse({ action: 'up', x: coords.x, y: coords.y, button, clickCount: 2 });
    }
    await this.sleep(120);
    await this.host.syncNavigationState();
    return coords;
  }

  async aiType(args: {
    readonly ref?: string;
    readonly selector?: string;
    readonly text: string;
    readonly clear?: boolean;
    readonly submit?: boolean;
  }): Promise<{ readonly typed: number }> {
    await this.host.ensureRunning();
    const client = this.host.requireClient();

    if (args.ref || args.selector) {
      const coords = await this.resolveTargetCoords({ ref: args.ref, selector: args.selector });
      this.host.recordAiAction(
        'browser_type',
        `输入文本到 ${coords.label || args.ref || args.selector}`,
        coords.x,
        coords.y,
      );
      await this.host.dispatchMouse({ action: 'move', x: coords.x, y: coords.y, button: 'none' });
      await this.host.dispatchMouse({ action: 'down', x: coords.x, y: coords.y, button: 'left', clickCount: 1 });
      await this.host.dispatchMouse({ action: 'up', x: coords.x, y: coords.y, button: 'left', clickCount: 1 });
    } else {
      this.host.recordAiAction('browser_type', `输入文本（${args.text.length} 字符）`);
    }

    if (args.clear) {
      await client.send('Runtime.evaluate', {
        expression: `(() => {
          const el = document.activeElement;
          if (!el) return;
          if ('value' in el) {
            const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            if (setter) setter.call(el, '');
            else el.value = '';
            el.dispatchEvent(new Event('input', { bubbles: true }));
          } else if (el.isContentEditable) {
            el.textContent = '';
          }
        })()`,
      });
    }

    if (args.text) {
      await client.send('Input.insertText', { text: args.text });
    }
    if (args.submit) {
      await this.host.dispatchKey({ action: 'down', key: 'Enter' });
      await this.host.dispatchKey({ action: 'up', key: 'Enter' });
    }
    await this.sleep(100);
    await this.host.syncNavigationState();
    return { typed: args.text.length };
  }

  async aiPressKey(args: { readonly key: string; readonly modifiers?: number }): Promise<void> {
    await this.host.ensureRunning();
    this.host.recordAiAction('browser_press_key', `按键 ${args.key}`);
    await this.host.dispatchKey({ action: 'down', key: args.key, modifiers: args.modifiers });
    await this.host.dispatchKey({ action: 'up', key: args.key, modifiers: args.modifiers });
    await this.sleep(80);
    await this.host.syncNavigationState();
  }

  async aiScroll(args: {
    readonly deltaY?: number;
    readonly deltaX?: number;
    readonly x?: number;
    readonly y?: number;
    readonly selector?: string;
  }): Promise<void> {
    await this.host.ensureRunning();
    const viewport = this.host.getViewport();
    const deltaX = args.deltaX ?? 0;
    const deltaY = args.deltaY ?? 480;
    let x = args.x ?? Math.round(viewport.width / 2);
    let y = args.y ?? Math.round(viewport.height / 2);
    if (args.selector) {
      const resolved = await this.resolveTargetCoords({ selector: args.selector });
      x = resolved.x;
      y = resolved.y;
    }
    this.host.recordAiAction('browser_scroll', `滚动 (${deltaX}, ${deltaY})`, x, y);
    await this.host.dispatchMouse({ action: 'wheel', x, y, deltaX, deltaY });
    await this.sleep(120);
  }

  async aiScreenshot(args?: { readonly fullPage?: boolean }): Promise<{
    readonly data: string;
    readonly mimeType: 'image/png';
    readonly url: string;
    readonly title: string;
    readonly width: number;
    readonly height: number;
  }> {
    await this.host.ensureRunning();
    this.host.recordAiAction('browser_screenshot', args?.fullPage ? '截取整页画面' : '截取当前视口画面');
    const client = this.host.requireClient();
    const res = await client.send<{ data: string }>('Page.captureScreenshot', {
      format: 'png',
      ...(args?.fullPage ? { captureBeyondViewport: true } : {}),
    });
    const viewport = this.host.getViewport();
    return {
      data: res.data,
      mimeType: 'image/png',
      url: this.host.getUrl(),
      title: this.host.getTitle(),
      width: viewport.width,
      height: viewport.height,
    };
  }

  /** 按视口元素包围盒裁剪 PNG 截图（用于用户批注元素回传对话），不记录为 AI 操作。 */
  async captureElementScreenshot(rect: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  }): Promise<{ readonly data: string; readonly mediaType: 'image/png' } | undefined> {
    const client = this.host.getClient();
    if (!this.host.isRunning() || !client) return undefined;
    const viewport = this.host.getViewport();
    const pad = 8;
    const maxW = Math.max(1, viewport.width);
    const maxH = Math.max(1, viewport.height);
    const vx = Math.max(0, Math.floor(rect.x - pad));
    const vy = Math.max(0, Math.floor(rect.y - pad));
    const right = Math.min(maxW, Math.ceil(rect.x + rect.width + pad));
    const bottom = Math.min(maxH, Math.ceil(rect.y + rect.height + pad));
    const width = Math.max(1, right - vx);
    const height = Math.max(1, bottom - vy);
    // getBoundingClientRect() 返回视口相对坐标，而 CDP Page.captureScreenshot clip 使用页面文档坐标，需叠加当前滚动偏移
    let scrollX = 0;
    let scrollY = 0;
    try {
      const metrics = await client.send<{
        cssVisualViewport?: { pageX?: number; pageY?: number };
        cssLayoutViewport?: { pageX?: number; pageY?: number };
        visualViewport?: { pageX?: number; pageY?: number };
      }>('Page.getLayoutMetrics');
      scrollX =
        metrics?.cssVisualViewport?.pageX ??
        metrics?.cssLayoutViewport?.pageX ??
        metrics?.visualViewport?.pageX ??
        0;
      scrollY =
        metrics?.cssVisualViewport?.pageY ??
        metrics?.cssLayoutViewport?.pageY ??
        metrics?.visualViewport?.pageY ??
        0;
    } catch {
      // 忽略布局指标查询失败，回退为 0 滚动偏移
    }
    const x = Math.max(0, Math.floor(scrollX + vx));
    const y = Math.max(0, Math.floor(scrollY + vy));
    try {
      const res = await client.send<{ data: string }>('Page.captureScreenshot', {
        format: 'png',
        clip: { x, y, width, height, scale: 1 },
      });
      if (!res?.data) return undefined;
      return { data: res.data, mediaType: 'image/png' };
    } catch {
      return undefined;
    }
  }

  async aiEvaluate(expression: string): Promise<{ readonly value?: unknown; readonly error?: string }> {
    await this.host.ensureRunning();
    this.host.recordAiAction('browser_evaluate', '执行页面脚本');
    const client = this.host.requireClient();
    const usesDollarZero = /(?:^|[^.\w$])\$0(?![\w$])/u.test(expression);
    const selectedSelector = this.host.domInspector.getSelectedSelector();
    const evalExpression =
      usesDollarZero && (selectedSelector || this.host.domInspector.getSelectedElement())
        ? `${this.host.domInspector.buildDollarZeroPrelude(selectedSelector)}${expression}`
        : expression;
    const res = await client.send<{
      result?: { value?: unknown; description?: string; type?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>('Runtime.evaluate', {
      expression: evalExpression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      return { error: res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Evaluation failed' };
    }
    return { value: res.result?.value !== undefined ? res.result.value : res.result?.description };
  }

  aiConsole(args?: { readonly limit?: number; readonly level?: string }): readonly BrowserConsoleEntry[] {
    return this.host.devtools.getFilteredConsoleLogs(args);
  }

  async aiWait(args: {
    readonly ms?: number;
    readonly selector?: string;
    readonly text?: string;
    readonly timeoutMs?: number;
  }): Promise<{ readonly matched: boolean }> {
    await this.host.ensureRunning();
    const timeoutMs = Math.max(100, Math.min(30_000, args.timeoutMs ?? 8_000));
    if (!args.selector && !args.text) {
      const waitMs = Math.max(50, Math.min(15_000, args.ms ?? 1_000));
      this.host.recordAiAction('browser_wait', `等待 ${waitMs}ms`);
      await this.sleep(waitMs);
      return { matched: true };
    }
    this.host.recordAiAction('browser_wait', `等待 ${args.selector || args.text}`);
    const client = this.host.requireClient();
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const checkExpr = args.selector
        ? `Boolean(document.querySelector(${JSON.stringify(args.selector)}))`
        : `Boolean(document.body && document.body.innerText && document.body.innerText.includes(${JSON.stringify(args.text ?? '')}))`;
      const res = await client.send<{ result?: { value?: boolean } }>('Runtime.evaluate', {
        expression: checkExpr,
        returnByValue: true,
      });
      if (res.result?.value) {
        return { matched: true };
      }
      await this.sleep(200);
    }
    return { matched: false };
  }

  private async resolveTargetCoords(args: {
    readonly ref?: string;
    readonly selector?: string;
    readonly x?: number;
    readonly y?: number;
  }): Promise<{ readonly x: number; readonly y: number; readonly label?: string }> {
    if (args.x !== undefined && args.y !== undefined) {
      return { x: Math.round(args.x), y: Math.round(args.y) };
    }
    const selector = args.ref
      ? `[data-hd-ref=${JSON.stringify(args.ref.replace(/^@/u, ''))}]`
      : args.selector?.trim();
    if (!selector) {
      throw new Error('Please provide ref, selector, or (x, y) coordinates');
    }
    const client = this.host.requireClient();
    const res = await client.send<{
      result?: { value?: { found: boolean; x?: number; y?: number; label?: string } };
    }>('Runtime.evaluate', {
      expression: `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return { found: false };
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        const rect = el.getBoundingClientRect();
        const label = (el.getAttribute('aria-label') || el.innerText || el.getAttribute('placeholder') || el.tagName).replace(/\\s+/g, ' ').trim().slice(0, 60);
        return {
          found: true,
          x: Math.round(rect.left + rect.width / 2),
          y: Math.round(rect.top + rect.height / 2),
          label,
        };
      })()`,
      returnByValue: true,
    });
    const value = res.result?.value;
    if (!value?.found || value.x === undefined || value.y === undefined) {
      throw new Error(`Element not found: ${args.ref || selector}`);
    }
    return { x: value.x, y: value.y, ...(value.label ? { label: value.label } : {}) };
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
