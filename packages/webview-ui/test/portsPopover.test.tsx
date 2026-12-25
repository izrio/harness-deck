// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ActivePortEntry } from '@harness-deck/shared';
import { PortsPopover } from '../src/components/PortsPopover.tsx';
import { Header } from '../src/components/Header.tsx';
import { StatusDock } from '../src/components/StatusDock.tsx';
import { applyHostMessage, getState, resetStoreForTests } from '../src/store.ts';
import { makeSnapshot, mockVsCodeApi } from './setup.ts';

const vscode = mockVsCodeApi();

const SAMPLE_PORTS: readonly ActivePortEntry[] = [
  {
    port: 5173,
    url: 'http://127.0.0.1:5173',
    protocol: 'http',
    host: '127.0.0.1',
    worktreePath: '/repo/wt-feature-a',
    worktreeName: 'wt-feature-a',
    branch: 'feat/ports',
    terminalId: 'term-1',
    terminalTitle: 'vite dev',
    source: 'terminal-scan',
    detectedAt: 1_760_000_000_000,
  },
  {
    port: 4000,
    url: 'http://127.0.0.1:4000',
    protocol: 'http',
    host: '127.0.0.1',
    worktreePath: '/repo/wt-feature-a',
    worktreeName: 'wt-feature-a',
    branch: 'feat/ports',
    processName: 'node api',
    source: 'listener-probe',
    detectedAt: 1_760_000_000_100,
  },
  {
    port: 3001,
    url: 'http://localhost:3001',
    protocol: 'http',
    host: 'localhost',
    worktreePath: '/repo/wt-main',
    worktreeName: 'wt-main',
    branch: 'main',
    source: 'offset',
    portOffset: 100,
    detectedAt: 1_760_000_000_200,
  },
];

function seedPorts(items: readonly ActivePortEntry[], locale: 'en' | 'zh' = 'en') {
  act(() => {
    applyHostMessage({
      type: 'snapshot',
      payload: makeSnapshot({
        locale,
        ports: { items, updatedAt: Date.now() },
      }),
    });
  });
}

beforeEach(() => {
  vscode.reset();
  resetStoreForTests();
});

afterEach(() => {
  cleanup();
});

describe('PortsPopover（多 Worktree 活跃开发端口聚合浮层）', () => {
  it('端口列表为空时不渲染触发器（Header 与 StatusDock 均保持安静）', () => {
    seedPorts([]);

    const { container: popContainer } = render(<PortsPopover />);
    expect(popContainer.firstChild).toBeNull();

    render(<Header />);
    expect(screen.queryByTestId('ports-popover-trigger')).toBeNull();

    const { container: dockContainer } = render(<StatusDock />);
    expect(dockContainer.firstChild).toBeNull();
  });

  it('有端口时显示端口计数徽章，按 worktree 分组并展示分支与标签', () => {
    seedPorts(SAMPLE_PORTS, 'en');
    render(<PortsPopover />);

    const trigger = screen.getByTestId('ports-popover-trigger');
    expect(trigger.textContent).toContain('Ports (3)');

    fireEvent.click(trigger);
    expect(screen.getByTestId('ports-popover-content')).toBeTruthy();

    const groups = screen.getAllByTestId('ports-worktree-group');
    expect(groups).toHaveLength(2);
    // 按 worktreeName 字母序排列：wt-feature-a 在 wt-main 前
    expect(groups[0]!.getAttribute('data-worktree-path')).toBe('/repo/wt-feature-a');
    expect(groups[0]!.textContent).toContain('feat/ports');
    expect(groups[0]!.textContent).toContain(':4000');
    expect(groups[0]!.textContent).toContain('node api');
    expect(groups[0]!.textContent).toContain(':5173');
    expect(groups[0]!.textContent).toContain('vite dev');
    // 同组内按端口号升序
    expect(groups[0]!.textContent!.indexOf(':4000')).toBeLessThan(groups[0]!.textContent!.indexOf(':5173'));

    expect(groups[1]!.getAttribute('data-worktree-path')).toBe('/repo/wt-main');
    expect(groups[1]!.textContent).toContain('main');
    expect(groups[1]!.textContent).toContain(':3001');
    expect(groups[1]!.textContent).toContain('Port offset');
  });

  it('支持中文文案显示', () => {
    seedPorts(SAMPLE_PORTS, 'zh');
    render(<PortsPopover />);

    const trigger = screen.getByTestId('ports-popover-trigger');
    expect(trigger.textContent).toContain('端口 (3)');
    fireEvent.click(trigger);
    expect(screen.getByTestId('ports-popover-content').textContent).toContain('活跃开发端口');
    expect(screen.getByTestId('ports-popover-content').textContent).toContain('工作区偏移');
  });

  it('点击刷新按钮发送 refreshPorts 消息', () => {
    seedPorts(SAMPLE_PORTS, 'en');
    render(<PortsPopover />);

    fireEvent.click(screen.getByTestId('ports-popover-trigger'));
    fireEvent.click(screen.getByTestId('ports-refresh-btn'));

    expect(vscode.posted).toContainEqual({ type: 'refreshPorts', payload: {} });
  });

  it('点击在内置浏览器打开会切到 browser 右侧面板并发送 browserLaunch', () => {
    seedPorts(SAMPLE_PORTS, 'en');
    render(<PortsPopover />);

    fireEvent.click(screen.getByTestId('ports-popover-trigger'));
    fireEvent.click(screen.getByTestId('ports-open-browser-5173'));

    expect(getState().rightPanelOpen).toBe(true);
    expect(getState().rightPanelTab).toBe('browser');
    expect(vscode.posted).toContainEqual({
      type: 'browserLaunch',
      payload: { url: 'http://127.0.0.1:5173' },
    });
    expect(screen.queryByTestId('ports-popover-content')).toBeNull();
  });

  it('点击在外部浏览器打开会发送 openExternal 消息', () => {
    seedPorts(SAMPLE_PORTS, 'en');
    render(<PortsPopover />);

    fireEvent.click(screen.getByTestId('ports-popover-trigger'));
    fireEvent.click(screen.getByTestId('ports-open-external-4000'));

    expect(vscode.posted).toContainEqual({
      type: 'openExternal',
      payload: { url: 'http://127.0.0.1:4000' },
    });
  });

  it('点击复制链接会写入剪贴板并切换已复制反馈状态', async () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    try {
      seedPorts(SAMPLE_PORTS, 'en');
      render(<PortsPopover />);

      fireEvent.click(screen.getByTestId('ports-popover-trigger'));
      fireEvent.click(screen.getByTestId('ports-copy-5173'));

      await waitFor(() => {
        expect(writeText).toHaveBeenCalledWith('http://127.0.0.1:5173');
      });
      await waitFor(() => {
        expect(screen.getByTestId('ports-copy-5173').getAttribute('aria-label')).toBe('URL copied');
      });
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(navigator, 'clipboard', originalDescriptor);
      }
    }
  });

  it('Header 与 StatusDock 在存在端口时均挂载 PortsPopover 入口', () => {
    seedPorts([SAMPLE_PORTS[0]!], 'en');

    const { unmount } = render(<Header />);
    expect(screen.getByTestId('ports-popover-trigger').textContent).toContain('Ports (1)');
    unmount();

    render(<StatusDock />);
    expect(screen.getByTestId('dock-ports-row')).toBeTruthy();
    expect(screen.getByTestId('ports-popover-trigger').textContent).toContain('Ports (1)');
  });
});
