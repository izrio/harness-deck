/**
 * 内置浏览器 DOM / CSS 检查器、元素选中状态（`$0`）与页内查找。
 */
import type {
  BrowserCssRule,
  BrowserDomElement,
  BrowserDomTreeNode,
} from '@harness-deck/shared';
import type { CdpClient } from './CdpClient.ts';
import {
  DOM_INSPECT_SERIALIZER,
  buildGetDomChildrenScript,
  buildSearchDomScript,
  parseCdpMatchedStyles,
  type RawCdpMatchedStyles,
} from './domInspect.ts';

export interface BrowserSelectedElementSummary {
  readonly label: string;
  readonly tag: string;
  readonly id?: string;
  readonly selector: string;
  readonly domPath?: string;
  readonly role?: string;
  readonly accessibleName?: string;
  readonly text?: string;
  readonly attributes?: BrowserDomElement['safeAttributes'];
  readonly frameUrl?: string;
  readonly rect: BrowserDomElement['rect'];
}

export interface BrowserDomInspectorHost {
  readonly getClient: () => CdpClient | undefined;
  readonly getUrl: () => string;
  readonly getViewport: () => { readonly width: number; readonly height: number };
  readonly captureQuickFrame: (format?: 'png' | 'jpeg') => Promise<void>;
}

export class BrowserDomInspector {
  private lastSelectedSelector?: string;
  private lastSelectedElement?: BrowserDomElement;
  private lastSelectedUrl?: string;
  private styleSheetUrls = new Map<string, string>();
  private domCssEnabled = false;
  private domDocumentReady = false;

  constructor(private readonly host: BrowserDomInspectorHost) {}

  wireCdpEvents(client: CdpClient): void {
    client.on('DOM.documentUpdated', () => {
      this.domDocumentReady = false;
    });

    client.on('CSS.styleSheetAdded', (params) => {
      const header = params.header as { styleSheetId?: unknown; sourceURL?: unknown } | undefined;
      if (typeof header?.styleSheetId === 'string' && typeof header.sourceURL === 'string' && header.sourceURL) {
        this.styleSheetUrls.set(header.styleSheetId, header.sourceURL);
      }
    });

    client.on('CSS.styleSheetRemoved', (params) => {
      if (typeof params.styleSheetId === 'string') {
        this.styleSheetUrls.delete(params.styleSheetId);
      }
    });
  }

  resetSession(): void {
    this.styleSheetUrls.clear();
    this.domCssEnabled = false;
    this.domDocumentReady = false;
    this.resetSelectedElementState();
  }

  recordSelectedElement(element: BrowserDomElement): void {
    this.lastSelectedElement = element;
    this.lastSelectedUrl = this.host.getUrl();
    if (element.selector) {
      this.lastSelectedSelector = element.selector;
    }
  }

  resetSelectedElementState(): void {
    this.lastSelectedElement = undefined;
    this.lastSelectedSelector = undefined;
    this.lastSelectedUrl = undefined;
  }

  clearSelectedElement(): void {
    this.resetSelectedElementState();
    const client = this.host.getClient();
    if (client?.connected) {
      void client
        .send(
          'Runtime.evaluate',
          {
            expression: 'try { delete globalThis.__haloSelectedElement; } catch { globalThis.__haloSelectedElement = undefined; }',
            returnByValue: true,
            awaitPromise: false,
          },
          1_500,
        )
        .catch(() => undefined);
    }
  }

  getSelectedElement(): BrowserDomElement | undefined {
    return this.lastSelectedElement;
  }

  getSelectedSelector(): string | undefined {
    return this.lastSelectedSelector;
  }

  getSelectedUrl(): string | undefined {
    return this.lastSelectedUrl;
  }

  getSelectedElementSummary(): BrowserSelectedElementSummary | undefined {
    const el = this.lastSelectedElement;
    if (!el) return undefined;
    const text = el.visibleText || el.textPreview;
    const primarySelector = el.stableSelector || el.selector;
    return {
      label: el.label,
      tag: el.tag,
      ...(el.id ? { id: el.id } : {}),
      selector: primarySelector,
      ...(el.stableSelector && el.stableSelector !== el.selector ? { domPath: el.selector } : {}),
      ...(el.role ? { role: el.role } : {}),
      ...(el.accessibleName ? { accessibleName: el.accessibleName } : {}),
      ...(text ? { text } : {}),
      ...(el.safeAttributes ? { attributes: el.safeAttributes } : {}),
      ...(el.frameUrl ? { frameUrl: el.frameUrl } : {}),
      rect: el.rect,
    };
  }

  buildDollarZeroPrelude(selector?: string): string {
    const fallback = selector ? `document.querySelector(${JSON.stringify(selector)})` : 'null';
    return (
      `var $0 = (globalThis.__haloSelectedElement && typeof globalThis.__haloSelectedElement.deref === 'function')` +
      ` ? globalThis.__haloSelectedElement.deref() : null;\n` +
      `if (!$0 || !$0.isConnected) $0 = ${fallback};\n`
    );
  }

  async enrichElementWithStyles(
    client: CdpClient,
    element: BrowserDomElement,
    resolveExpression?: string,
  ): Promise<BrowserDomElement> {
    const ancestorLabels = element.ancestors.map((a) => a.label);
    const matchedRules = await this.collectMatchedRules(client, element.selector, ancestorLabels, resolveExpression);
    return matchedRules ? { ...element, matchedRules } : element;
  }

  async inspectAt(x: number, y: number, includeDetail = true): Promise<BrowserDomElement | undefined> {
    const client = this.host.getClient();
    if (!client?.connected) return undefined;
    const viewport = this.host.getViewport();
    const clampedX = Math.max(0, Math.min(viewport.width, Math.round(x)));
    const clampedY = Math.max(0, Math.min(viewport.height, Math.round(y)));
    const pointLookupExpr = `(() => {
      let curDoc = document;
      let curX = ${clampedX};
      let curY = ${clampedY};
      let offsetX = 0;
      let offsetY = 0;
      let el = curDoc.elementFromPoint(curX, curY);
      for (let guard = 0; guard < 12 && el; guard += 1) {
        if (el.shadowRoot && typeof el.shadowRoot.elementFromPoint === 'function') {
          const inner = el.shadowRoot.elementFromPoint(curX, curY);
          if (inner && inner !== el) {
            el = inner;
            continue;
          }
        }
        if (el.tagName === 'IFRAME') {
          try {
            const frameDoc = el.contentDocument;
            if (frameDoc && typeof frameDoc.elementFromPoint === 'function') {
              const r = el.getBoundingClientRect();
              const nextX = curX - r.left;
              const nextY = curY - r.top;
              const inner = frameDoc.elementFromPoint(nextX, nextY);
              if (inner) {
                offsetX += r.left;
                offsetY += r.top;
                curX = nextX;
                curY = nextY;
                curDoc = frameDoc;
                el = inner;
                continue;
              }
            }
          } catch {}
        }
        break;
      }
      return { el, offsetX, offsetY };
    })()`;
    try {
      const res = await client.send<{ result?: { value?: BrowserDomElement | null } }>(
        'Runtime.evaluate',
        {
          expression: `(() => {
            ${DOM_INSPECT_SERIALIZER}
            const hit = ${pointLookupExpr};
            const el = hit && hit.el;
            if (!el) return null;
            if (${includeDetail ? 'true' : 'false'}) {
              try {
                if (typeof WeakRef === 'function') {
                  Object.defineProperty(globalThis, '__haloSelectedElement', {
                    value: new WeakRef(el),
                    configurable: true,
                    writable: true,
                    enumerable: false,
                  });
                }
              } catch {}
            }
            return serializeElement(el, {
              includeDetail: ${includeDetail ? 'true' : 'false'},
              viewportOffset: { x: hit.offsetX || 0, y: hit.offsetY || 0 },
            });
          })()`,
          returnByValue: true,
          awaitPromise: false,
        },
        4_000,
      );
      const el = res.result?.value ?? undefined;
      if (!el) return undefined;
      if (!includeDetail) return el;
      const enriched = await this.enrichElementWithStyles(client, el, `(${pointLookupExpr}).el`);
      this.recordSelectedElement(enriched);
      return enriched;
    } catch {
      return undefined;
    }
  }

  async selectElement(
    selector: string,
    scrollIntoView = false,
    implicit = false,
  ): Promise<BrowserDomElement | undefined> {
    const client = this.host.getClient();
    if (!client?.connected) return undefined;
    try {
      const res = await client.send<{ result?: { value?: BrowserDomElement | null } }>(
        'Runtime.evaluate',
        {
          expression: `(() => {
            ${DOM_INSPECT_SERIALIZER}
            const el = document.querySelector(${JSON.stringify(selector)});
            if (!el) return null;
            if (${scrollIntoView ? 'true' : 'false'}) {
              el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
            }
            if (${implicit ? 'false' : 'true'}) {
              try {
                if (typeof WeakRef === 'function') {
                  Object.defineProperty(globalThis, '__haloSelectedElement', {
                    value: new WeakRef(el),
                    configurable: true,
                    writable: true,
                    enumerable: false,
                  });
                }
              } catch {}
            }
            return serializeElement(el, { includeDetail: true });
          })()`,
          returnByValue: true,
          awaitPromise: false,
        },
        4_000,
      );
      if (scrollIntoView) {
        void this.host.captureQuickFrame('png');
      }
      const el = res.result?.value ?? undefined;
      if (!el) return undefined;
      const enriched = await this.enrichElementWithStyles(client, el);
      if (!implicit) {
        this.recordSelectedElement(enriched);
      }
      return enriched;
    } catch {
      return undefined;
    }
  }

  async hoverElement(selector?: string): Promise<BrowserDomElement | undefined> {
    const client = this.host.getClient();
    const trimmed = selector?.trim();
    if (!client?.connected || !trimmed) return undefined;
    try {
      const res = await client.send<{ result?: { value?: BrowserDomElement | null } }>(
        'Runtime.evaluate',
        {
          expression: `(() => {
            ${DOM_INSPECT_SERIALIZER}
            const el = document.querySelector(${JSON.stringify(trimmed)});
            if (!el) return null;
            return serializeElement(el, { includeDetail: false });
          })()`,
          returnByValue: true,
          awaitPromise: false,
        },
        3_000,
      );
      return res.result?.value ?? undefined;
    } catch {
      return undefined;
    }
  }

  async getDomChildren(selector: string): Promise<{ readonly children: readonly BrowserDomTreeNode[]; readonly hasMore: boolean }> {
    const client = this.host.getClient();
    if (!client?.connected) return { children: [], hasMore: false };
    try {
      const res = await client.send<{
        result?: { value?: { children?: readonly BrowserDomTreeNode[]; hasMore?: boolean } };
      }>(
        'Runtime.evaluate',
        {
          expression: buildGetDomChildrenScript(selector),
          returnByValue: true,
          awaitPromise: false,
        },
        4_000,
      );
      return {
        children: res.result?.value?.children ?? [],
        hasMore: Boolean(res.result?.value?.hasMore),
      };
    } catch {
      return { children: [], hasMore: false };
    }
  }

  async deleteElement(selector: string): Promise<BrowserDomElement | undefined> {
    const client = this.host.getClient();
    if (!client?.connected) return undefined;
    try {
      const res = await client.send<{ result?: { value?: BrowserDomElement | null } }>(
        'Runtime.evaluate',
        {
          expression: `(() => {
            ${DOM_INSPECT_SERIALIZER}
            const el = document.querySelector(${JSON.stringify(selector)});
            if (!el || el === document.documentElement || el === document.body) return null;
            const fallback = el.previousElementSibling || el.nextElementSibling || el.parentElement || document.body;
            el.remove();
            return serializeElement(fallback, { includeDetail: true });
          })()`,
          returnByValue: true,
          awaitPromise: false,
        },
        4_000,
      );
      const el = res.result?.value ?? undefined;
      if (!el) return undefined;
      await this.host.captureQuickFrame('png');
      const enriched = await this.enrichElementWithStyles(client, el);
      this.recordSelectedElement(enriched);
      return enriched;
    } catch {
      return undefined;
    }
  }

  async searchDom(query: string): Promise<BrowserDomElement | undefined> {
    const client = this.host.getClient();
    if (!client?.connected || !query.trim()) return undefined;
    try {
      const res = await client.send<{ result?: { value?: string | null } }>(
        'Runtime.evaluate',
        {
          expression: buildSearchDomScript(query),
          returnByValue: true,
          awaitPromise: false,
        },
        4_000,
      );
      const matchedSelector = res.result?.value;
      if (!matchedSelector) return undefined;
      return this.selectElement(matchedSelector, true);
    } catch {
      return undefined;
    }
  }

  /** 页内查找（零 DOM 侵入，优先使用 CSS Custom Highlight API 高亮匹配并滚动至当前命中项）。 */
  async findInPage(params: {
    readonly query: string;
    readonly caseSensitive?: boolean;
    readonly direction?: 'next' | 'prev';
    readonly clear?: boolean;
  }): Promise<{ readonly query: string; readonly activeIndex: number; readonly total: number }> {
    const query = params.clear ? '' : params.query;
    const caseSensitive = Boolean(params.caseSensitive);
    const direction = params.direction;
    const client = this.host.getClient();
    if (!client?.connected) {
      return { query, activeIndex: 0, total: 0 };
    }
    try {
      const res = await client.send<{
        result?: { value?: { activeIndex: number; total: number } };
      }>(
        'Runtime.evaluate',
        {
          expression: `(() => {
            const query = ${JSON.stringify(query)};
            const caseSensitive = ${JSON.stringify(caseSensitive)};
            const direction = ${JSON.stringify(direction ?? null)};
            const STYLE_ID = '__halo-find-highlight-style';
            const clearAll = () => {
              try {
                if (typeof CSS !== 'undefined' && CSS.highlights) {
                  CSS.highlights.delete('halo-find');
                  CSS.highlights.delete('halo-find-active');
                }
              } catch {}
              globalThis.__haloFindState = null;
            };
            if (!query) {
              clearAll();
              return { activeIndex: 0, total: 0 };
            }
            const needle = caseSensitive ? query : query.toLowerCase();
            const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA', 'TITLE']);
            const ranges = [];
            const root = document.body || document.documentElement;
            if (root && typeof document.createTreeWalker === 'function') {
              const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
              let node;
              while ((node = walker.nextNode())) {
                if (ranges.length >= 500) break;
                const parent = node.parentElement;
                if (!parent || SKIP.has(parent.tagName)) continue;
                const style = getComputedStyle(parent);
                if (style.display === 'none' || style.visibility === 'hidden') continue;
                const raw = node.nodeValue || '';
                if (!raw) continue;
                const hay = caseSensitive ? raw : raw.toLowerCase();
                let pos = 0;
                while (pos <= hay.length - needle.length) {
                  const idx = hay.indexOf(needle, pos);
                  if (idx < 0) break;
                  const range = document.createRange();
                  range.setStart(node, idx);
                  range.setEnd(node, idx + query.length);
                  const rect = range.getBoundingClientRect();
                  if (rect.width > 0 || rect.height > 0) {
                    ranges.push(range);
                    if (ranges.length >= 500) break;
                  }
                  pos = idx + Math.max(1, needle.length);
                }
              }
            }
            const total = ranges.length;
            if (total === 0) {
              clearAll();
              return { activeIndex: 0, total: 0 };
            }
            const prev = globalThis.__haloFindState;
            let activeIdx = 0;
            if (prev && prev.query === query && prev.caseSensitive === caseSensitive && typeof prev.index === 'number') {
              if (direction === 'next') activeIdx = (prev.index + 1) % total;
              else if (direction === 'prev') activeIdx = (prev.index - 1 + total) % total;
              else activeIdx = Math.max(0, Math.min(total - 1, prev.index));
            }
            globalThis.__haloFindState = { query, caseSensitive, index: activeIdx };
            const activeRange = ranges[activeIdx];
            if (activeRange) {
              const el = activeRange.startContainer.parentElement;
              if (el && typeof el.scrollIntoView === 'function') {
                el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
              }
            }
            try {
              if (typeof CSS !== 'undefined' && CSS.highlights && typeof Highlight === 'function') {
                if (!document.getElementById(STYLE_ID)) {
                  const styleEl = document.createElement('style');
                  styleEl.id = STYLE_ID;
                  styleEl.textContent = '::highlight(halo-find){background-color:rgba(250,204,21,0.45);color:inherit;}::highlight(halo-find-active){background-color:rgba(249,115,22,0.75);color:#fff;}';
                  (document.head || document.documentElement).appendChild(styleEl);
                }
                const otherRanges = ranges.filter((_, i) => i !== activeIdx);
                if (otherRanges.length > 0) CSS.highlights.set('halo-find', new Highlight(...otherRanges));
                else CSS.highlights.delete('halo-find');
                if (activeRange) CSS.highlights.set('halo-find-active', new Highlight(activeRange));
                else CSS.highlights.delete('halo-find-active');
              }
            } catch {}
            return { activeIndex: activeIdx + 1, total };
          })()`,
          returnByValue: true,
          awaitPromise: false,
        },
        4_000,
      );
      await this.host.captureQuickFrame('png');
      const val = res.result?.value;
      return {
        query,
        activeIndex: typeof val?.activeIndex === 'number' ? val.activeIndex : 0,
        total: typeof val?.total === 'number' ? val.total : 0,
      };
    } catch {
      return { query, activeIndex: 0, total: 0 };
    }
  }

  async editElementStyle(selector: string, property: string, value: string): Promise<BrowserDomElement | undefined> {
    const client = this.host.getClient();
    if (!client?.connected) return undefined;
    const rawVal = value.trim();
    const isImportant = /!\s*important$/iu.test(rawVal);
    const cleanVal = isImportant ? rawVal.replace(/\s*!\s*important$/iu, '').trim() : rawVal;
    try {
      const res = await client.send<{ result?: { value?: BrowserDomElement | null } }>(
        'Runtime.evaluate',
        {
          expression: `(() => {
            ${DOM_INSPECT_SERIALIZER}
            const el = document.querySelector(${JSON.stringify(selector)});
            if (!el) return null;
            const prop = ${JSON.stringify(property.trim())};
            const val = ${JSON.stringify(cleanVal)};
            if (val === '') {
              el.style.removeProperty(prop);
            } else {
              el.style.setProperty(prop, val, ${isImportant ? "'important'" : "''"});
            }
            return serializeElement(el, { includeDetail: true });
          })()`,
          returnByValue: true,
          awaitPromise: false,
        },
        4_000,
      );
      const el = res.result?.value ?? undefined;
      if (!el) return undefined;
      await this.host.captureQuickFrame('png');
      const enriched = await this.enrichElementWithStyles(client, el);
      this.recordSelectedElement(enriched);
      return enriched;
    } catch {
      return undefined;
    }
  }

  private async ensureDomCssEnabled(client: CdpClient): Promise<boolean> {
    try {
      if (!this.domCssEnabled) {
        await client.send('DOM.enable', undefined, 3_000);
        await client.send('CSS.enable', undefined, 3_000);
        this.domCssEnabled = true;
      }
      if (!this.domDocumentReady) {
        // Chromium CDP 要求在 DOM.requestNode 前至少先请求一次文档根节点（导航触发 DOM.documentUpdated 后需重新拉取）
        await client.send('DOM.getDocument', { depth: 0 }, 3_000);
        this.domDocumentReady = true;
      }
      return true;
    } catch {
      return false;
    }
  }

  private async collectMatchedRules(
    client: CdpClient,
    selector: string,
    ancestorLabels: readonly string[],
    resolveExpression?: string,
  ): Promise<readonly BrowserCssRule[] | undefined> {
    if (!selector && !resolveExpression) return undefined;
    const ready = await this.ensureDomCssEnabled(client);
    if (!ready) return undefined;
    let objectId: string | undefined;
    try {
      const evalRes = await client.send<{ result?: { objectId?: string } }>(
        'Runtime.evaluate',
        {
          expression: resolveExpression ?? `document.querySelector(${JSON.stringify(selector)})`,
          returnByValue: false,
          awaitPromise: false,
        },
        3_000,
      );
      objectId = evalRes.result?.objectId;
      if (!objectId) return undefined;
      const nodeRes = await client.send<{ nodeId?: number }>('DOM.requestNode', { objectId }, 3_000);
      if (!nodeRes.nodeId) return undefined;
      const matched = await client.send<RawCdpMatchedStyles>(
        'CSS.getMatchedStylesForNode',
        { nodeId: nodeRes.nodeId },
        4_000,
      );
      return parseCdpMatchedStyles(matched, this.styleSheetUrls, ancestorLabels);
    } catch {
      return undefined;
    } finally {
      if (objectId) {
        void client.send('Runtime.releaseObject', { objectId }, 1_000).catch(() => undefined);
      }
    }
  }
}
