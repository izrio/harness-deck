// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ContextRing } from '../src/components/ContextRing.tsx';
import { StatusDock } from '../src/components/StatusDock.tsx';
import { canBackendCompact } from '../src/lib/contextCompact.ts';
import { applyHostMessage, resetStoreForTests } from '../src/store.ts';
import { makeSnapshot, mockVsCodeApi } from './setup.ts';

const vscode = mockVsCodeApi();

beforeEach(() => {
  vscode.reset();
  resetStoreForTests();
});

afterEach(() => {
  cleanup();
});

describe('上下文原生压缩 UI 与高水位提醒', () => {
  it('canBackendCompact 仅读取能力描述符与 ACP 动态命令列表', () => {
    expect(canBackendCompact({ id: 'claude', name: 'Claude', kind: 'claude' }, [])).toBe(true);
    expect(canBackendCompact({ id: 'codex', name: 'Codex', kind: 'codex' }, [])).toBe(true);
    expect(canBackendCompact({ id: 'opencode', name: 'OpenCode', kind: 'acp' }, [])).toBe(false);
    expect(
      canBackendCompact(
        { id: 'opencode', name: 'OpenCode', kind: 'acp' },
        [{ name: 'compact', description: 'Compact context', source: 'agent' }],
      ),
    ).toBe(true);
  });

  it('ContextRing 浮层展示压缩按钮与可选保留重点输入框，点击后触发回调', () => {
    const onCompact = vi.fn();
    render(
      <ContextRing
        usage={0.88}
        tokens={{ used: 176_000, window: 200_000 }}
        canCompact
        onCompact={onCompact}
      />,
    );

    fireEvent.click(screen.getByTestId('context-ring'));
    const input = screen.getByTestId('context-compact-focus-input');
    fireEvent.change(input, { target: { value: '保留未修复的报错' } });
    fireEvent.click(screen.getByTestId('context-compact-btn'));

    expect(onCompact).toHaveBeenCalledWith('保留未修复的报错');
  });

  it('StatusDock 在上下文 >= 85% 时弹出高水位提醒，支持一键压缩、收起、降落复位与压缩中态', () => {
    // 1. 低于 85% 不展示高水位提醒
    act(() => {
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          backends: {
            active: 'claude',
            items: [{ id: 'claude', name: 'Claude', kind: 'claude', available: true }],
          },
          session: {
            id: 's1',
            title: 'Test',
            running: false,
            hasOlder: false,
            loadingOlder: false,
            sync: 'live',
            contextUsage: 0.72,
          },
        }),
      });
    });

    render(<StatusDock />);
    expect(screen.queryByTestId('context-high-watermark-banner')).toBeNull();

    // 2. 达到 88% 自动出现高水位提醒，点击一键压缩发送 compactSession
    act(() => {
      applyHostMessage({
        type: 'session',
        payload: {
          id: 's1',
          title: 'Test',
          running: false,
          hasOlder: false,
          loadingOlder: false,
          sync: 'live',
          contextUsage: 0.88,
        },
      });
    });

    expect(screen.getByTestId('context-high-watermark-banner')).toBeTruthy();
    fireEvent.click(screen.getByTestId('context-high-watermark-compact-btn'));
    expect(vscode.posted).toContainEqual({ type: 'compactSession', payload: {} });

    // 3. 点击暂不提醒隐藏横幅；压缩后回落到 30% 再重新升至 90% 会再次提醒
    fireEvent.click(screen.getByTestId('context-high-watermark-dismiss-btn'));
    expect(screen.queryByTestId('context-high-watermark-banner')).toBeNull();

    act(() => {
      applyHostMessage({
        type: 'session',
        payload: {
          id: 's1',
          title: 'Test',
          running: false,
          hasOlder: false,
          loadingOlder: false,
          sync: 'live',
          contextUsage: 0.3,
        },
      });
    });
    act(() => {
      applyHostMessage({
        type: 'session',
        payload: {
          id: 's1',
          title: 'Test',
          running: false,
          hasOlder: false,
          loadingOlder: false,
          sync: 'live',
          contextUsage: 0.91,
        },
      });
    });
    expect(screen.getByTestId('context-high-watermark-banner')).toBeTruthy();

    // 4. 压缩进行中显示 compacting 进度条并隐藏提醒条
    act(() => {
      applyHostMessage({
        type: 'session',
        payload: {
          id: 's1',
          title: 'Test',
          running: false,
          compacting: true,
          hasOlder: false,
          loadingOlder: false,
          sync: 'live',
          contextUsage: 0.91,
        },
      });
    });
    expect(screen.getByTestId('context-compacting-strip')).toBeTruthy();
    expect(screen.queryByTestId('context-high-watermark-banner')).toBeNull();
  });
});
