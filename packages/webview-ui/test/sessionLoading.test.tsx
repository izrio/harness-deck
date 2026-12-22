// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { App } from '../src/App.tsx';
import { SessionLoading } from '../src/components/SessionLoading.tsx';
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

describe('会话加载展示效果（SessionLoading）', () => {
  it('展示状态胶囊与多轮对话骨架，并在有效标题时附带当前会话标题', () => {
    const { container, rerender } = render(<SessionLoading title="重构鉴权中间件" />);
    const root = screen.getByTestId('session-loading');
    expect(root.getAttribute('role')).toBe('status');
    expect(screen.getByTestId('session-loading-title').textContent).toBe('重构鉴权中间件');
    expect(container.querySelectorAll('[data-slot="skeleton"]').length).toBeGreaterThanOrEqual(8);

    // 通用占位标题不重复展示
    rerender(<SessionLoading title="新对话" />);
    expect(screen.queryByTestId('session-loading-title')).toBeNull();
  });

  it('compact 模式适配分屏次级窗格，渲染轻量对话骨架', () => {
    const { container } = render(<SessionLoading compact title="后台构建任务" />);
    expect(screen.getByTestId('session-loading')).toBeTruthy();
    expect(screen.queryByTestId('session-loading-title')).toBeNull();
    expect(container.querySelectorAll('[data-slot="skeleton"]').length).toBeGreaterThanOrEqual(4);
  });

  it('会话处于 opening 且尚无消息时展示 SessionLoading，消息到达后切换至对话流', () => {
    render(<App />);
    act(() => {
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          session: {
            id: 's-loading',
            title: '修复上下文统计',
            running: false,
            hasOlder: false,
            loadingOlder: false,
            sync: 'opening',
          },
          items: [],
        }),
      });
    });

    expect(screen.getByTestId('session-loading')).toBeTruthy();
    expect(screen.getByTestId('session-loading-title').textContent).toBe('修复上下文统计');
    expect(screen.queryByTestId('home-hero-layout')).toBeNull();

    act(() => {
      applyHostMessage({
        type: 'session',
        payload: {
          id: 's-loading',
          title: '修复上下文统计',
          running: false,
          hasOlder: false,
          loadingOlder: false,
          sync: 'live',
        },
      });
      applyHostMessage({
        type: 'items',
        payload: {
          sessionKey: 's-loading',
          reset: true,
          order: ['u1'],
          upsert: [{ kind: 'user', id: 'u1', text: '继续排查' }],
        },
      });
    });

    expect(screen.queryByTestId('session-loading')).toBeNull();
    expect(screen.getByTestId('thread-virtual-list')).toBeTruthy();
  });
});
