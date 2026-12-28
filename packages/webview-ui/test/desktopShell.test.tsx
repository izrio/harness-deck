// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { App } from '../src/App.tsx';
import { resetStoreForTests } from '../src/store.ts';
import { applyThemeMode } from '../src/theme.ts';
import { makeSnapshot } from './setup.ts';

describe('Windows 独立桌面端直连与方案二沉浸式窗口', () => {
  let postedMessages: unknown[] = [];
  let hostListeners: Array<(msg: unknown) => void> = [];
  const toggleMaximize = vi.fn();
  const setThemeOverlay = vi.fn();
  const setVisible = vi.fn();

  beforeEach(() => {
    postedMessages = [];
    hostListeners = [];
    toggleMaximize.mockReset();
    setThemeOverlay.mockReset();
    setVisible.mockReset();
    resetStoreForTests();
    window.innerWidth = 1280;

    // 模拟纯独立 Electron 桌面环境（无 acquireVsCodeApi，仅注入 harnessDeckDesktop）
    delete (globalThis as { acquireVsCodeApi?: unknown }).acquireVsCodeApi;
    (globalThis as unknown as { harnessDeckDesktop?: unknown }).harnessDeckDesktop = {
      platform: 'win32',
      hostBridge: {
        postMessage: (msg: unknown) => postedMessages.push(msg),
        onMessage: (listener: (msg: unknown) => void) => {
          hostListeners.push(listener);
          return () => {
            hostListeners = hostListeners.filter((fn) => fn !== listener);
          };
        },
        setVisible,
      },
      window: {
        isMaximized: async () => false,
        minimize: vi.fn(),
        toggleMaximize,
        close: vi.fn(),
        onMaximizedChange: () => () => undefined,
        setThemeOverlay,
      },
    };
  });

  afterEach(() => {
    delete (globalThis as unknown as { harnessDeckDesktop?: unknown }).harnessDeckDesktop;
  });

  const emitHost = (msg: unknown) => {
    act(() => {
      for (const listener of hostListeners) listener(msg);
    });
  };

  it('免配对直连内置 Sidecar 并渲染方案二通顶侧栏与圆角悬浮画布', async () => {
    render(<App />);

    // 独立桌面端直接发送 ready，绝不出现手机配对拦截页或远程连接胶囊
    expect(postedMessages).toContainEqual({ type: 'ready', payload: {} });
    expect(setVisible).toHaveBeenCalledWith(true);
    expect(screen.queryByTestId('mobile-pairing-gate')).toBeNull();
    expect(screen.queryByTestId('mobile-conn-pill')).toBeNull();

    emitHost({
      type: 'snapshot',
      payload: makeSnapshot({
        locale: 'zh',
        clientSurface: 'ide',
        projects: {
          currentPath: 'C:/work/halo',
          recent: [
            { path: 'C:/work/halo', name: 'halo', lastOpenedAt: 200, isCurrent: true },
            { path: 'C:/work/demo', name: 'demo', lastOpenedAt: 100 },
          ],
          configs: {},
        },
        workbench: {
          overview: { waiting: [], todos: [], running: [], upcoming: [], unread: [] },
          artifacts: [],
          deletedArtifacts: [],
          schedules: [],
          agents: [],
          sessionGroups: [],
          sourceControl: {
            available: true,
            branch: 'feat/win-immersive',
            ahead: 0,
            behind: 0,
            files: [],
            additions: 0,
            deletions: 0,
            updatedAt: Date.now(),
          },
        },
      }),
    });

    // 方案二核心骨架：通顶侧栏品牌头 + 项目切换胶囊 + 本地就绪状态 + 圆角悬浮主画布 + 沉浸顶栏
    expect(screen.getByTestId('desktop-sidebar-topbar')).toBeTruthy();
    expect(screen.getByTestId('desktop-project-switcher').textContent).toContain('halo');
    expect(screen.getByTestId('desktop-local-ready-indicator')).toBeTruthy();
    expect(screen.getByTestId('desktop-floating-canvas')).toBeTruthy();

    const header = screen.getByTestId('desktop-immersive-header');
    expect(header.className).toContain('desktop-drag-region');
    // Windows 平台顶栏为 titleBarOverlay 控制按钮预留安全区，并隐藏 IDE 专用的全宽工作台按钮
    expect(header.firstElementChild?.className).toContain('pr-[138px]');
    expect(screen.queryByTestId('open-workbench-panel-btn')).toBeNull();
    expect(screen.getByTestId('desktop-header-branch').textContent).toContain('feat/win-immersive');

    // 双击沉浸顶栏空白处切换窗口最大化
    fireEvent.doubleClick(header);
    expect(toggleMaximize).toHaveBeenCalledTimes(1);

    // 切换深/浅主题时实时同步 Windows 11 titleBarOverlay 配色
    applyThemeMode('light');
    expect(setThemeOverlay).toHaveBeenLastCalledWith(
      expect.objectContaining({ isDark: false }),
    );
    applyThemeMode('dark');
    expect(setThemeOverlay).toHaveBeenLastCalledWith(
      expect.objectContaining({ isDark: true }),
    );

    // 打开设置页同样渲染桌面端可拖拽悬浮顶栏
    fireEvent.click(screen.getByTestId('settings-button'));
    expect(await screen.findByTestId('settings-page')).toBeTruthy();
    expect(screen.getByTestId('desktop-settings-dragbar')).toBeTruthy();
  });
});
