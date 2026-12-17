/**
 * IDE Webview 与跨焦点选区复制协调器：
 * - 在 VS Code / JetBrains 嵌套 Webview iframe 中，选中回复正文（非可编辑区）后按 Ctrl+C / Cmd+C，
 *   VS Code 外层 Webview 壳会将未拦截的 keydown 转发至工作台快捷键或对空外层文档执行 copy，导致复制失效；
 * - 在 `document` 冒泡阶段监听 `keydown`（晚于 `.xterm` / `BrowserView` / `CodeMirror` 与 React 合成事件，
 *   早于 VS Code 在 `window` 上挂载的转发器），检测到非空选区时拦截默认转发并调用 `copyTextToClipboard`
 *   （同步经宿主 `vscode.env.clipboard` / JetBrains `CopyPasteManager` 写入系统剪贴板），同时保留视觉选区；
 * - 同样在 `document` 监听原生 `copy` 事件（右键“复制”或菜单 Edit → Copy），在 IDE Webview 中同步桥接至宿主剪贴板。
 */
import { isMacPlatform } from '../components/workbench/terminal/xtermTheme.ts';
import { getState } from '../store/core.ts';
import { isIdeWebviewEnvironment } from '../transport.ts';
import { CLIPBOARD_HELPER_ATTR, copyTextToClipboard, writeHostClipboardIfIde } from './clipboard.ts';

const EXCLUDED_COPY_CONTAINER_SELECTOR = '.xterm, [data-testid="browser-viewport"], .cm-editor';

export interface ExtractedSelectionCopy {
  readonly text: string;
  readonly source: 'input' | 'selection';
}

function asElement(node: EventTarget | Node | null | undefined): Element | null {
  if (node instanceof Element) return node;
  if (node instanceof Node) return node.parentElement;
  return null;
}

function isTextInputLike(el: Element | null): el is HTMLInputElement | HTMLTextAreaElement {
  if (el instanceof HTMLTextAreaElement) return true;
  if (el instanceof HTMLInputElement) {
    const type = (el.getAttribute('type') ?? 'text').toLowerCase();
    return type !== 'button' && type !== 'checkbox' && type !== 'radio' && type !== 'submit' && type !== 'reset' && type !== 'file' && type !== 'range' && type !== 'color';
  }
  return false;
}

function isInExcludedSurface(target: EventTarget | null, doc: Document): boolean {
  const targetEl = asElement(target);
  if (targetEl?.closest(EXCLUDED_COPY_CONTAINER_SELECTOR)) return true;
  const activeEl = asElement(doc.activeElement);
  if (activeEl?.closest(EXCLUDED_COPY_CONTAINER_SELECTOR)) return true;
  return false;
}

export function isCopyShortcutEvent(
  event: Pick<KeyboardEvent, 'defaultPrevented' | 'isComposing' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' | 'key' | 'code'>,
  isMac: boolean,
): boolean {
  if (event.defaultPrevented || event.isComposing) return false;
  if (event.altKey || event.shiftKey) return false;
  const hasMod = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!hasMod) return false;
  return event.code === 'KeyC' || (event.key ?? '').toLowerCase() === 'c';
}

export function extractSelectedCopyText(
  target: EventTarget | null,
  doc: Document = document,
  win: Window = window,
): ExtractedSelectionCopy | undefined {
  const candidates = [asElement(target), asElement(doc.activeElement)];
  for (const el of candidates) {
    if (!isTextInputLike(el)) continue;
    const start = el.selectionStart;
    const end = el.selectionEnd;
    if (typeof start === 'number' && typeof end === 'number' && end > start) {
      const slice = el.value.slice(start, end);
      if (slice.length > 0) return { text: slice, source: 'input' };
    }
  }

  const sel = win.getSelection?.();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return undefined;
  const text = sel.toString();
  return text.length > 0 ? { text, source: 'selection' } : undefined;
}

function isDesktopIdeWebview(): boolean {
  return isIdeWebviewEnvironment() && getState().clientSurface !== 'mobile-web';
}

/** 在 `document` 冒泡阶段安装选区复制协调器，返回卸载函数。 */
export function installSelectionCopyHandler(
  doc: Document = document,
  win: Window = window,
  options?: { readonly isMac?: boolean },
): () => void {
  const isMac = options?.isMac ?? isMacPlatform();

  const onKeyDown = (event: KeyboardEvent) => {
    if (!isCopyShortcutEvent(event, isMac)) return;
    if (isInExcludedSurface(event.target, doc)) return;

    const extracted = extractSelectedCopyText(event.target, doc, win);
    if (!extracted) return;

    const inIde = isDesktopIdeWebview();
    const activeIsEmptyInput =
      extracted.source === 'selection' && isTextInputLike(asElement(doc.activeElement));

    if (!inIde && !activeIsEmptyInput) return;

    event.preventDefault();
    void copyTextToClipboard(extracted.text, doc);
  };

  const onCopy = (event: ClipboardEvent) => {
    if (event.defaultPrevented) return;
    const targetEl = asElement(event.target);
    if (targetEl?.getAttribute(CLIPBOARD_HELPER_ATTR) === 'true') return;
    if (isInExcludedSurface(event.target, doc)) return;
    if (!isDesktopIdeWebview()) return;

    const extracted = extractSelectedCopyText(event.target, doc, win);
    if (!extracted) return;

    writeHostClipboardIfIde(extracted.text);
  };

  doc.addEventListener('keydown', onKeyDown);
  doc.addEventListener('copy', onCopy);
  return () => {
    doc.removeEventListener('keydown', onKeyDown);
    doc.removeEventListener('copy', onCopy);
  };
}
