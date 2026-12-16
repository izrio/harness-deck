// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { installEmptyAreaContextMenuGuard } from '../src/lib/contextMenuGuard.ts';

describe('installEmptyAreaContextMenuGuard', () => {
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    cleanup?.();
    cleanup = undefined;
    document.body.innerHTML = '';
    window.getSelection()?.removeAllRanges();
  });

  it('右键空白区域与普通不可编辑容器时阻止宿主默认菜单', () => {
    cleanup = installEmptyAreaContextMenuGuard();
    const blank = document.createElement('div');
    blank.textContent = '空白背景区域';
    document.body.appendChild(blank);

    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    blank.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  });

  it('在文本输入框、textarea、contenteditable、终端与非空选区上保留原生右键菜单', () => {
    cleanup = installEmptyAreaContextMenuGuard();

    const input = document.createElement('input');
    input.type = 'text';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    const textarea = document.createElement('textarea');
    const editable = document.createElement('div');
    editable.setAttribute('contenteditable', 'true');
    const xterm = document.createElement('div');
    xterm.className = 'xterm';
    const xtermInner = document.createElement('div');
    xterm.appendChild(xtermInner);
    const prose = document.createElement('p');
    prose.textContent = '可复制的对话内容';
    document.body.append(input, checkbox, textarea, editable, xterm, prose);

    for (const allowed of [input, textarea, editable, xtermInner]) {
      const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      allowed.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(false);
    }

    // 非文本型 input（如 checkbox）同样不弹剪切/复制/粘贴菜单
    const checkboxEv = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    checkbox.dispatchEvent(checkboxEv);
    expect(checkboxEv.defaultPrevented).toBe(true);

    // 选中对话文字后，在选区内右键保留原生复制菜单，但右键其他空白区仍阻止默认菜单
    const blankSibling = document.createElement('div');
    document.body.appendChild(blankSibling);
    const range = document.createRange();
    range.selectNodeContents(prose.firstChild!);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    const selectedEv = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    prose.dispatchEvent(selectedEv);
    expect(selectedEv.defaultPrevented).toBe(false);

    const blankWhileSelectedEv = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    blankSibling.dispatchEvent(blankWhileSelectedEv);
    expect(blankWhileSelectedEv.defaultPrevented).toBe(true);
  });

  it('在触屏设备（pointer: coarse 或 pointerType=touch）上始终放行原生系统菜单，保证长按选字复制可用', () => {
    cleanup = installEmptyAreaContextMenuGuard();
    const prose = document.createElement('p');
    prose.textContent = '手机端长按选中的文本';
    document.body.appendChild(prose);

    // 1. 触屏 pointerType='touch' 触发 contextmenu
    const touchEv = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    Object.defineProperty(touchEv, 'pointerType', { value: 'touch' });
    prose.dispatchEvent(touchEv);
    expect(touchEv.defaultPrevented).toBe(false);

    // 2. 粗指针媒体查询 (pointer: coarse) 匹配时放行
    const origMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query === '(pointer: coarse)',
      media: query,
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia;
    try {
      const coarseEv = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      prose.dispatchEvent(coarseEv);
      expect(coarseEv.defaultPrevented).toBe(false);
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });
});
