// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  formatTerminalSelectionQuote,
  searchTerminalBuffer,
  type SearchableTerminalBuffer,
} from '../src/lib/terminalSearch.ts';
import {
  addRightPanelTab,
  applyHostMessage,
  resetStoreForTests,
  selectRightPanelTabId,
} from '../src/store.ts';
import { makeSnapshot, mockVsCodeApi } from './setup.ts';

const terminalOptionsCalls: Record<string, unknown>[] = [];
const focusMock = vi.fn();
const openMock = vi.fn();
const writeMock = vi.fn();
const disposeMock = vi.fn();

vi.mock('@xterm/xterm', () => ({
  Terminal: class FakeTerminal {
    options: Record<string, unknown>;
    cols = 80;
    rows = 24;
    constructor(options: Record<string, unknown>) {
      this.options = options;
      terminalOptionsCalls.push(options);
    }
    loadAddon() {}
    open(el: HTMLElement) {
      openMock(el);
    }
    write(data: string) {
      writeMock(data);
    }
    reset() {}
    focus() {
      focusMock();
    }
    onData() {
      return { dispose() {} };
    }
    dispose() {
      disposeMock();
    }
  },
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class FakeFitAddon {
    fit() {}
  },
}));

const {
  default: TerminalView,
  createNonceDocumentOverride,
  resetXtermRegistryForTests,
  resolveCssColorForXterm,
} = await import('../src/components/workbench/TerminalView.tsx');
const { createTerminalKeyController } = await import('../src/components/workbench/terminal/terminalKeys.ts');

const vscode = mockVsCodeApi();

beforeEach(() => {
  vscode.reset();
  resetStoreForTests();
  resetXtermRegistryForTests();
  terminalOptionsCalls.length = 0;
  focusMock.mockClear();
  openMock.mockClear();
  writeMock.mockClear();
  disposeMock.mockClear();
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => (cb(0), 0)) as typeof requestAnimationFrame;
});

afterEach(() => {
  cleanup();
  resetXtermRegistryForTests();
  document.querySelectorAll('script[nonce]').forEach((el) => el.remove());
});

describe('TerminalView 闪烁竖线光标与严格 CSP 兼容', () => {
  it('使用闪烁竖线光标（bar, width=2）并在挂载与点击时自动聚焦，且为 xterm 动态 style 注入 CSP nonce', () => {
    const script = document.createElement('script');
    script.setAttribute('nonce', 'test-csp-nonce-123');
    document.head.appendChild(script);

    act(() => {
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          terminal: {
            activeId: 'term-1',
            sessions: [
              {
                id: 'term-1',
                title: 'halo #1',
                cwd: '/workspace',
                running: true,
                cols: 80,
                rows: 24,
                createdAt: Date.now(),
              },
            ],
          },
        }),
      });
    });

    render(<TerminalView />);
    expect(terminalOptionsCalls).toHaveLength(1);
    const opts = terminalOptionsCalls[0]!;
    expect(opts.cursorBlink).toBe(true);
    expect(opts.cursorStyle).toBe('bar');
    expect(opts.cursorWidth).toBe(2);
    expect(opts.cursorInactiveStyle).toBe('bar');
    expect(opts.convertEol).toBe(false);
    expect(opts.documentOverride).toBeInstanceOf(Document);

    const styleEl = (opts.documentOverride as Document).createElement('style');
    expect(styleEl.getAttribute('nonce')).toBe('test-csp-nonce-123');

    expect(focusMock).toHaveBeenCalledTimes(1);
    fireEvent.mouseDown(screen.getByTestId('terminal-canvas'));
    expect(focusMock).toHaveBeenCalledTimes(2);
  });

  it('无 script[nonce] 时不返回 documentOverride，且 resolveCssColorForXterm 安全兜底 oklch 等格式', () => {
    expect(createNonceDocumentOverride()).toBeUndefined();
    expect(resolveCssColorForXterm('#346bf1', '#000000')).toBe('#346bf1');
    expect(resolveCssColorForXterm('rgba(52, 107, 241, 0.2)', '#000000')).toBe('rgba(52, 107, 241, 0.2)');
    // jsdom 无完整 canvas 2d 时回退到可读颜色，不透传未解析的 oklch 字符串
    expect(resolveCssColorForXterm('oklch(0.571 0.21 264)', '#346bf1')).toBe('#346bf1');

    // 模拟真实 Canvas 2D（fillStyle 默认 #000000 且非法色值被忽略）时仍应回退到 fallback 而非 #000000
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = (() => {
      let current = '#000000';
      return {
        get fillStyle() {
          return current;
        },
        set fillStyle(v: string) {
          if (v === 'rgba(0, 0, 0, 0)' || v === 'rgb(10, 20, 30)') {
            current = v;
          }
        },
        clearRect() {},
        fillRect() {},
        getImageData() {
          return {
            data: current === 'rgb(10, 20, 30)' ? [10, 20, 30, 255] : current === '#000000' ? [0, 0, 0, 255] : [0, 0, 0, 0],
          };
        },
      };
    }) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    try {
      expect(resolveCssColorForXterm('oklch(invalid)', '#346bf1')).toBe('#346bf1');
      expect(resolveCssColorForXterm('rgb(10, 20, 30)', '#346bf1')).toBe('rgb(10, 20, 30)');
    } finally {
      HTMLCanvasElement.prototype.getContext = origGetContext;
    }
  });
});

describe('TerminalView Kettu 风格增强（查找、分屏、重命名、URL 探测、忙态确认与选区引用）', () => {
  it('searchTerminalBuffer 跨折行匹配、支持大小写敏感与正则校验，formatTerminalSelectionQuote 动态计算围栏', () => {
    const lines = [
      { isWrapped: false, text: 'hello world foo' },
      { isWrapped: true, text: 'bar baz' },
      { isWrapped: false, text: 'ERROR: build failed' },
    ];
    const buf: SearchableTerminalBuffer = {
      length: lines.length,
      getLine: (y) => {
        const l = lines[y];
        return l ? { isWrapped: l.isWrapped, translateToString: () => l.text } : undefined;
      },
    };
    const wrappedRes = searchTerminalBuffer(buf, 'foobar');
    expect(wrappedRes.matches).toEqual([{ row: 0, col: 12, length: 6 }]);

    const caseRes = searchTerminalBuffer(buf, 'error', { caseSensitive: true });
    expect(caseRes.matches).toHaveLength(0);
    const insensitiveRes = searchTerminalBuffer(buf, 'error', { caseSensitive: false });
    expect(insensitiveRes.matches).toHaveLength(1);
    expect(insensitiveRes.matches[0]?.row).toBe(2);

    const invalid = searchTerminalBuffer(buf, '[unclosed', { regex: true });
    expect(invalid.invalidRegex).toBe(true);

    const quote = formatTerminalSelectionQuote('output ```code``` end', { title: 'dev', cwd: '/repo' });
    expect(quote).toContain('````text');
    expect(quote).toContain('[Terminal: dev (/repo)]');
  });

  it('支持打开搜索栏、双击内联重命名、分屏切换、本地 URL 一键浏览器打开与忙终端关闭确认', () => {
    act(() => {
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          terminal: {
            activeId: 'term-1',
            sessions: [
              {
                id: 'term-1',
                title: 'pnpm dev',
                cwd: '/workspace',
                running: true,
                busy: true,
                detectedUrl: 'http://localhost:5173',
                cols: 80,
                rows: 24,
                createdAt: Date.now(),
              },
              {
                id: 'term-2',
                title: 'shell #2',
                cwd: '/workspace',
                running: false,
                exitCode: 0,
                cols: 80,
                rows: 24,
                createdAt: Date.now(),
              },
            ],
          },
        }),
      });
    });

    render(<TerminalView />);

    // 1. 搜索栏切换
    fireEvent.click(screen.getByTestId('terminal-search-toggle'));
    expect(screen.getByTestId('terminal-search-bar')).toBeTruthy();

    // 2. 探测到本地 URL 一键打开内置浏览器
    fireEvent.click(screen.getByTestId('terminal-open-detected-url'));
    expect(vscode.posted.some((m) => m.type === 'browserLaunch' && m.payload.url === 'http://localhost:5173')).toBe(true);

    // 3. 水平分屏切换，展示第二终端窗格与退出横幅
    fireEvent.click(screen.getByTestId('terminal-split-toggle'));
    expect(screen.getByTestId('terminal-canvas-secondary')).toBeTruthy();
    expect(screen.getByTestId('terminal-exited-banner')).toBeTruthy();

    // 4. 双击标签内联重命名并回车提交
    const tab1 = screen.getByTestId('terminal-tab-term-1');
    const titleBtn = tab1.querySelector('button')!;
    fireEvent.doubleClick(titleBtn);
    const renameInput = screen.getByTestId('terminal-rename-input-term-1');
    fireEvent.change(renameInput, { target: { value: 'web-dev' } });
    fireEvent.keyDown(renameInput, { key: 'Enter' });
    expect(vscode.posted.some((m) => m.type === 'terminalRename' && m.payload.id === 'term-1' && m.payload.title === 'web-dev')).toBe(true);

    // 5. 关闭忙碌终端弹出二次确认框，确认后发送 terminalClose
    const closeBtns = tab1.querySelectorAll('button');
    fireEvent.click(closeBtns[closeBtns.length - 1]!);
    expect(screen.getByTestId('terminal-close-busy-dialog')).toBeTruthy();
    fireEvent.click(screen.getByTestId('terminal-close-busy-confirm'));
    expect(vscode.posted.some((m) => m.type === 'terminalClose' && m.payload.id === 'term-1')).toBe(true);
  });

  it('新开终端标签直接自动启动终端，不展示手动启动按钮，且支持多开终端标签独立切换', () => {
    // 1. 直接通过右侧栏新增终端标签 -> 立刻派发 terminalCreate，渲染启动中态而非手动「启动终端」按钮
    let tab1Id = '';
    act(() => {
      tab1Id = addRightPanelTab('terminal').id;
    });
    expect(vscode.posted.filter((m) => m.type === 'terminalCreate')).toHaveLength(1);

    render(<TerminalView panelTabId={tab1Id} />);
    expect(screen.getByTestId('terminal-starting')).toBeTruthy();
    expect(screen.queryByTestId('terminal-start-btn')).toBeNull();
    // 挂载不会重复派发第二次 terminalCreate
    expect(vscode.posted.filter((m) => m.type === 'terminalCreate')).toHaveLength(1);

    act(() => {
      applyHostMessage({
        type: 'terminalState',
        payload: {
          activeId: 'term-1',
          sessions: [{ id: 'term-1', title: 'shell #1', cwd: '/workspace', running: true, cols: 80, rows: 24, createdAt: 1 }],
        },
      });
    });
    expect(screen.getByTestId('terminal-view')).toBeTruthy();

    // 2. 再多开第二个终端标签 -> 立刻启动第二个终端并绑定到 terminal-2，切回 tab1 自动选中 term-1
    let tab2Id = '';
    act(() => {
      tab2Id = addRightPanelTab('terminal').id;
    });
    expect(tab2Id).toBe('terminal-2');
    expect(vscode.posted.filter((m) => m.type === 'terminalCreate')).toHaveLength(2);

    act(() => {
      applyHostMessage({
        type: 'terminalState',
        payload: {
          activeId: 'term-2',
          sessions: [
            { id: 'term-1', title: 'shell #1', cwd: '/workspace', running: true, cols: 80, rows: 24, createdAt: 1 },
            { id: 'term-2', title: 'shell #2', cwd: '/workspace', running: true, cols: 80, rows: 24, createdAt: 2 },
          ],
        },
      });
    });

    vscode.posted.length = 0;
    act(() => {
      selectRightPanelTabId(tab1Id);
    });
    expect(vscode.posted).toContainEqual({ type: 'terminalSelect', payload: { id: 'term-1' } });
  });

  it('createTerminalKeyController 完整放行 Backspace/Delete/shell 控制键并处理选区智能复制与重复粘贴防抖', () => {
    let nowMs = 1_000;
    let selection = '';
    const copied = vi.fn();
    const pasted = vi.fn();
    const sent: string[] = [];
    const cleared = vi.fn();
    const openedSearch = vi.fn();

    const winKeys = createTerminalKeyController({
      isMac: false,
      readOnly: () => false,
      hasSelection: () => selection.length > 0,
      getSelection: () => selection,
      clearSelection: cleared,
      copy: copied,
      paste: pasted,
      sendInput: (d) => sent.push(d),
      askSelection: vi.fn(),
      openSearch: openedSearch,
      now: () => nowMs,
    });

    const mkKey = (overrides: Partial<Parameters<typeof winKeys.handleKey>[0]> = {}) => ({
      type: 'keydown',
      key: 'Backspace',
      code: 'Backspace',
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      repeat: false,
      preventDefault: vi.fn(),
      ...overrides,
    });

    // Backspace / Delete / Ctrl+W / Ctrl+U / Ctrl+K 必须全部放行给 xterm
    expect(winKeys.handleKey(mkKey())).toBe(true);
    expect(winKeys.handleKey(mkKey({ key: 'Delete', code: 'Delete' }))).toBe(true);
    expect(winKeys.handleKey(mkKey({ key: 'w', code: 'KeyW', ctrlKey: true }))).toBe(true);
    expect(winKeys.handleKey(mkKey({ key: 'u', code: 'KeyU', ctrlKey: true }))).toBe(true);
    expect(winKeys.handleKey(mkKey({ key: 'k', code: 'KeyK', ctrlKey: true }))).toBe(true);

    // 无选区时 Ctrl+C 放行（SIGINT），有选区时复制并清除选区
    expect(winKeys.handleKey(mkKey({ key: 'c', code: 'KeyC', ctrlKey: true }))).toBe(true);
    selection = 'hello';
    expect(winKeys.handleKey(mkKey({ key: 'c', code: 'KeyC', ctrlKey: true }))).toBe(false);
    expect(copied).toHaveBeenCalledTimes(1);
    expect(cleared).toHaveBeenCalledTimes(1);

    // Ctrl+Shift+V 触发粘贴并在 100ms 窗口内抑制紧随其后的原生 DOM paste 事件
    expect(winKeys.handleKey(mkKey({ key: 'v', code: 'KeyV', ctrlKey: true, shiftKey: true }))).toBe(false);
    expect(pasted).toHaveBeenCalledTimes(1);
    const pasteEv = { preventDefault: vi.fn(), stopImmediatePropagation: vi.fn() };
    expect(winKeys.handlePaste(pasteEv)).toBe(true);
    expect(pasteEv.preventDefault).toHaveBeenCalledTimes(1);

    // macOS Cmd+Backspace 发送 \x15（删至行首）
    const macKeys = createTerminalKeyController({
      isMac: true,
      readOnly: () => false,
      hasSelection: () => false,
      getSelection: () => '',
      clearSelection: vi.fn(),
      copy: vi.fn(),
      paste: vi.fn(),
      sendInput: (d) => sent.push(d),
      askSelection: vi.fn(),
      openSearch: vi.fn(),
      now: () => nowMs,
    });
    expect(macKeys.handleKey(mkKey({ key: 'Backspace', metaKey: true }))).toBe(false);
    expect(sent).toEqual(['\x15']);
    nowMs += 200;
    expect(macKeys.handlePaste({ preventDefault: vi.fn(), stopImmediatePropagation: vi.fn() })).toBe(false);
  });

  it('切走再切回终端视图时复用活体 xterm 实例而非销毁重建', () => {
    act(() => {
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          terminal: {
            activeId: 'term-1',
            sessions: [
              { id: 'term-1', title: 'shell #1', cwd: '/workspace', running: true, cols: 80, rows: 24, createdAt: 1 },
            ],
          },
        }),
      });
    });

    const first = render(<TerminalView />);
    expect(terminalOptionsCalls).toHaveLength(1);
    expect(openMock).toHaveBeenCalledTimes(1);
    first.unmount();
    expect(disposeMock).toHaveBeenCalledTimes(0);

    render(<TerminalView />);
    expect(terminalOptionsCalls).toHaveLength(1);
    expect(openMock).toHaveBeenCalledTimes(1);
  });
});
