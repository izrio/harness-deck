// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Composer } from '../src/components/Composer.tsx';
import { MobileSelectionBar, formatMobileQuote } from '../src/components/MobileSelectionBar.tsx';
import { AssistantActions } from '../src/components/RunStatus.tsx';
import { copyTextToClipboard } from '../src/lib/clipboard.ts';
import { applyHostMessage, resetStoreForTests } from '../src/store.ts';
import { getState } from '../src/store/core.ts';
import { makeSnapshot, mockVsCodeApi } from './setup.ts';

const vscode = mockVsCodeApi();

beforeEach(() => {
  vscode.reset();
  resetStoreForTests();
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => (cb(0), 0)) as typeof requestAnimationFrame;
});

afterEach(() => {
  cleanup();
  window.getSelection()?.removeAllRanges();
  vi.restoreAllMocks();
});

describe('移动端剪贴板兼容与操作增强', () => {
  it('copyTextToClipboard 在非 HTTPS 局域网环境（isSecureContext=false）自动降级 execCommand("copy")', async () => {
    const origIsSecure = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
    const origExecCommand = document.execCommand;
    Object.defineProperty(window, 'isSecureContext', { value: false, configurable: true });
    let capturedCopiedText = '';
    document.execCommand = vi.fn((cmd: string) => {
      if (cmd === 'copy') {
        const active = document.activeElement as HTMLTextAreaElement | null;
        capturedCopiedText = active?.value ?? '';
        return true;
      }
      return false;
    });

    try {
      const ok = await copyTextToClipboard('局域网复制测试 hello');
      expect(ok).toBe(true);
      expect(capturedCopiedText).toBe('局域网复制测试 hello');
    } finally {
      if (origIsSecure) Object.defineProperty(window, 'isSecureContext', origIsSecure);
      else Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
      document.execCommand = origExecCommand;
    }
  });

  it('MobileSelectionBar 在移动端选中消息文本时展示复制与引用回复，点击即可复制或回填输入框', async () => {
    act(() => {
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({ clientSurface: 'mobile-web', clientScope: 'owner' }),
      });
    });

    const origIsSecure = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
    const origExecCommand = document.execCommand;
    Object.defineProperty(window, 'isSecureContext', { value: false, configurable: true });
    let copiedPayload = '';
    document.execCommand = vi.fn((cmd: string) => {
      if (cmd === 'copy') {
        copiedPayload = (document.activeElement as HTMLTextAreaElement | null)?.value ?? '';
        return true;
      }
      return false;
    });

    try {
      render(
        <div>
          <MobileSelectionBar />
          <p data-testid="selectable-reply">这段回复内容可以在手机上选中并复制</p>
        </div>,
      );

      const paragraph = screen.getByTestId('selectable-reply');
      const range = document.createRange();
      range.selectNodeContents(paragraph.firstChild!);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      act(() => {
        document.dispatchEvent(new Event('selectionchange'));
      });

      expect(screen.getByTestId('mobile-selection-bar')).toBeTruthy();

      // 1. 点击「引用回复」-> 将格式化引用写入 store prefill
      fireEvent.click(screen.getByTestId('mobile-selection-quote-btn'));
      expect(getState().prefill?.text).toBe(formatMobileQuote('这段回复内容可以在手机上选中并复制'));

      // 2. 再次选中并点击「复制选中」-> 经由 execCommand 降级复制成功并显示已复制提示
      const range2 = document.createRange();
      range2.selectNodeContents(paragraph.firstChild!);
      sel.removeAllRanges();
      sel.addRange(range2);
      act(() => {
        document.dispatchEvent(new Event('selectionchange'));
      });
      fireEvent.click(screen.getByTestId('mobile-selection-copy-btn'));
      await waitFor(() => {
        expect(copiedPayload).toBe('这段回复内容可以在手机上选中并复制');
        expect(screen.getByTestId('mobile-selection-copied')).toBeTruthy();
      });
    } finally {
      if (origIsSecure) Object.defineProperty(window, 'isSecureContext', origIsSecure);
      else Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
      document.execCommand = origExecCommand;
    }
  });

  it('移动端 Composer 虚拟键盘回车换行而不误发，附件菜单支持快捷插入 @ 文件引用与 / 斜杠命令', () => {
    act(() => {
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({ clientSurface: 'mobile-web', clientScope: 'owner' }),
      });
    });

    render(<Composer />);
    const input = screen.getByRole('textbox') as HTMLTextAreaElement;

    // 1. 移动端按 Enter 不直接触发 sendMessage
    fireEvent.change(input, { target: { value: '第一行内容' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(vscode.posted.filter((m) => m.type === 'sendMessage')).toHaveLength(0);

    // 2. 打开移动端附件菜单，点击「引用文件（@）」自动插入 @ 并触发文件补全
    fireEvent.click(screen.getByTestId('composer-attach-btn'));
    expect(screen.getByTestId('composer-attach-menu-image')).toBeTruthy();
    expect(screen.getByTestId('composer-attach-menu-slash')).toBeTruthy();
    expect(screen.getByTestId('composer-attach-menu-delegate')).toBeTruthy();

    fireEvent.click(screen.getByTestId('composer-attach-menu-mention'));
    expect(input.value).toBe('第一行内容 @');
  });

  it('AssistantActions 支持移动端非 HTTPS 一键复制与一键引用回复', async () => {
    act(() => {
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({ clientSurface: 'mobile-web', clientScope: 'owner' }),
      });
    });

    render(<AssistantActions text="助手给出的建议" />);
    const buttons = screen.getAllByRole('button');
    // 第二个按钮是「引用回复」
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[1]!);
    expect(getState().prefill?.text).toBe('> 助手给出的建议\n\n');
  });
});
