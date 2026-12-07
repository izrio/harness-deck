// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { applyHostMessage, resetStoreForTests } from '../src/store.ts';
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
  resolveCssColorForXterm,
} = await import('../src/components/workbench/TerminalView.tsx');

const vscode = mockVsCodeApi();

beforeEach(() => {
  vscode.reset();
  resetStoreForTests();
  terminalOptionsCalls.length = 0;
  focusMock.mockClear();
  openMock.mockClear();
  writeMock.mockClear();
  disposeMock.mockClear();
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => (cb(0), 0)) as typeof requestAnimationFrame;
});

afterEach(() => {
  cleanup();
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
