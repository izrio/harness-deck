// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLIPBOARD_HELPER_ATTR } from '../src/lib/clipboard.ts';
import { installSelectionCopyHandler } from '../src/lib/selectionCopy.ts';
import { applyHostMessage, resetStoreForTests } from '../src/store.ts';
import { makeSnapshot, mockVsCodeApi } from './setup.ts';

const vscode = mockVsCodeApi();

function selectNodeText(el: Node): void {
  const range = document.createRange();
  range.selectNodeContents(el);
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
}

describe('installSelectionCopyHandler', () => {
  let cleanup: (() => void) | undefined;

  beforeEach(() => {
    vscode.reset();
    resetStoreForTests();
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
      configurable: true,
    });
  });

  afterEach(() => {
    cleanup?.();
    cleanup = undefined;
    document.body.innerHTML = '';
    window.getSelection()?.removeAllRanges();
    vi.restoreAllMocks();
  });

  it('IDE Webview 中选中回复文本按 Ctrl+C 时拦截默认转发并同步写入宿主与浏览器剪贴板，同时保留选区', () => {
    cleanup = installSelectionCopyHandler(document, window, { isMac: false });

    const prose = document.createElement('p');
    prose.textContent = '这是助手回复里的可复制内容';
    document.body.appendChild(prose);
    selectNodeText(prose.firstChild!);

    const event = new KeyboardEvent('keydown', {
      key: 'c',
      code: 'KeyC',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    prose.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    expect(vscode.posted).toContainEqual({
      type: 'copyToClipboard',
      payload: { text: '这是助手回复里的可复制内容' },
    });
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('这是助手回复里的可复制内容');
    // 视觉选区保持高亮，不强行清除
    expect(window.getSelection()?.toString()).toBe('这是助手回复里的可复制内容');
  });

  it('macOS 下选中文本按 Cmd+C 复制，按 Ctrl+C 不拦截；兼容非拉丁输入法 KeyC', () => {
    cleanup = installSelectionCopyHandler(document, window, { isMac: true });

    const prose = document.createElement('p');
    prose.textContent = 'Mac selection text';
    document.body.appendChild(prose);
    selectNodeText(prose.firstChild!);

    const ctrlEv = new KeyboardEvent('keydown', {
      key: 'c',
      code: 'KeyC',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    prose.dispatchEvent(ctrlEv);
    expect(ctrlEv.defaultPrevented).toBe(false);
    expect(vscode.posted).toHaveLength(0);

    const cmdEv = new KeyboardEvent('keydown', {
      key: 'Process',
      code: 'KeyC',
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    prose.dispatchEvent(cmdEv);
    expect(cmdEv.defaultPrevented).toBe(true);
    expect(vscode.posted).toContainEqual({
      type: 'copyToClipboard',
      payload: { text: 'Mac selection text' },
    });
  });

  it('无选区或焦点在 .xterm / browser-viewport / .cm-editor 内时不拦截 Ctrl+C', () => {
    cleanup = installSelectionCopyHandler(document, window, { isMac: false });

    const plain = document.createElement('div');
    plain.textContent = '未选中的文本';
    const xterm = document.createElement('div');
    xterm.className = 'xterm';
    const xtermText = document.createElement('span');
    xtermText.textContent = 'terminal line';
    xterm.appendChild(xtermText);
    const cm = document.createElement('div');
    cm.className = 'cm-editor';
    const cmText = document.createElement('span');
    cmText.textContent = 'editor line';
    cm.appendChild(cmText);
    document.body.append(plain, xterm, cm);

    // 无选区
    const emptyEv = new KeyboardEvent('keydown', { key: 'c', code: 'KeyC', ctrlKey: true, bubbles: true, cancelable: true });
    plain.dispatchEvent(emptyEv);
    expect(emptyEv.defaultPrevented).toBe(false);

    // 终端内选区交由 terminalKeys 处理
    selectNodeText(xtermText.firstChild!);
    const xtermEv = new KeyboardEvent('keydown', { key: 'c', code: 'KeyC', ctrlKey: true, bubbles: true, cancelable: true });
    xtermText.dispatchEvent(xtermEv);
    expect(xtermEv.defaultPrevented).toBe(false);

    // CodeMirror 编辑器交由其自身处理
    selectNodeText(cmText.firstChild!);
    const cmEv = new KeyboardEvent('keydown', { key: 'c', code: 'KeyC', ctrlKey: true, bubbles: true, cancelable: true });
    cmText.dispatchEvent(cmEv);
    expect(cmEv.defaultPrevented).toBe(false);
    expect(vscode.posted).toHaveLength(0);
  });

  it('焦点停留在空选区 textarea 时，页面中存在文本选区仍可按 Ctrl+C 复制该选区', () => {
    cleanup = installSelectionCopyHandler(document, window, { isMac: false });

    const prose = document.createElement('p');
    prose.textContent = '回复里的目标文本';
    const textarea = document.createElement('textarea');
    textarea.value = '草稿';
    document.body.append(prose, textarea);

    textarea.focus();
    textarea.setSelectionRange(2, 2);
    selectNodeText(prose.firstChild!);

    const ev = new KeyboardEvent('keydown', { key: 'c', code: 'KeyC', ctrlKey: true, bubbles: true, cancelable: true });
    textarea.dispatchEvent(ev);

    expect(ev.defaultPrevented).toBe(true);
    expect(vscode.posted).toContainEqual({
      type: 'copyToClipboard',
      payload: { text: '回复里的目标文本' },
    });
  });

  it('原生 copy 事件（右键复制或 Edit->Copy）在 IDE Webview 中同步写入宿主剪贴板，且忽略内部回退 textarea', () => {
    cleanup = installSelectionCopyHandler(document, window, { isMac: false });

    const prose = document.createElement('p');
    prose.textContent = '右键复制的文本';
    const helper = document.createElement('textarea');
    helper.setAttribute(CLIPBOARD_HELPER_ATTR, 'true');
    helper.value = 'helper text';
    document.body.append(prose, helper);

    selectNodeText(prose.firstChild!);
    const copyEv = new Event('copy', { bubbles: true, cancelable: true });
    prose.dispatchEvent(copyEv);
    expect(vscode.posted).toContainEqual({
      type: 'copyToClipboard',
      payload: { text: '右键复制的文本' },
    });

    vscode.reset();
    helper.focus();
    helper.setSelectionRange(0, helper.value.length);
    helper.dispatchEvent(new Event('copy', { bubbles: true, cancelable: true }));
    expect(vscode.posted).toHaveLength(0);
  });

  it('mobile-web 远程客户端不向桌面宿主发送 copyToClipboard 消息', () => {
    applyHostMessage({
      type: 'snapshot',
      payload: makeSnapshot({ clientSurface: 'mobile-web', clientScope: 'owner' }),
    });
    cleanup = installSelectionCopyHandler(document, window, { isMac: false });

    const prose = document.createElement('p');
    prose.textContent = '移动端文本';
    document.body.appendChild(prose);
    selectNodeText(prose.firstChild!);

    const ev = new KeyboardEvent('keydown', { key: 'c', code: 'KeyC', ctrlKey: true, bubbles: true, cancelable: true });
    prose.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
    expect(vscode.posted).toHaveLength(0);
  });
});
