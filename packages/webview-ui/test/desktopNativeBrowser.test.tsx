// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { BrowserState } from '@harness-deck/shared';
import { applyHostMessage, resetStoreForTests } from '../src/store.ts';
import BrowserView from '../src/components/workbench/BrowserView.tsx';
import {
  computeNativeViewportBounds,
  type DesktopNativeBrowserBridge,
} from '../src/components/workbench/browser/useDesktopNativeBrowser.ts';

const posted: unknown[] = [];

function makeBrowserState(overrides: Partial<BrowserState> = {}): BrowserState {
  return {
    status: 'stopped',
    url: 'about:blank',
    title: '',
    loading: false,
    canGoBack: false,
    canGoForward: false,
    viewportWidth: 800,
    viewportHeight: 600,
    viewportPreset: 'responsive',
    aiEnabled: true,
    consoleLogs: [],
    ...overrides,
  };
}

beforeAll(() => {
  (globalThis as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => ({
    postMessage: (message: unknown) => posted.push(message),
    getState: () => undefined,
    setState: () => undefined,
  });
  globalThis.requestAnimationFrame = ((callback: FrameRequestCallback) => (callback(0), 0)) as typeof requestAnimationFrame;
  Element.prototype.scrollIntoView ??= () => undefined;
});

describe('Desktop 原生 WebContentsView 内置浏览器（BrowserView 协同）', () => {
  const originalDesktop = (window as unknown as { harnessDeckDesktop?: unknown }).harnessDeckDesktop;

  beforeEach(() => {
    posted.length = 0;
    resetStoreForTests();
  });

  afterEach(() => {
    cleanup();
    (window as unknown as { harnessDeckDesktop?: unknown }).harnessDeckDesktop = originalDesktop;
  });

  it('computeNativeViewportBounds 在 responsive 满铺、固定预设居中并等比缩放', () => {
    const container = { left: 400, top: 80, width: 640, height: 500 };
    expect(
      computeNativeViewportBounds(container, {
        viewportPreset: 'responsive',
        viewportWidth: 640,
        viewportHeight: 500,
      }),
    ).toEqual({ x: 400, y: 80, width: 640, height: 500, zoomFactor: 1 });

    // desktop 1280x800 放入 640x500 容器：等比缩放 0.5x -> 640x400，垂直居中 y = 80 + 50 = 130
    expect(
      computeNativeViewportBounds(container, {
        viewportPreset: 'desktop',
        viewportWidth: 1280,
        viewportHeight: 800,
      }),
    ).toEqual({ x: 400, y: 130, width: 640, height: 400, zoomFactor: 0.5 });
  });

  it('桌面端提交地址自动调用 native ensure 并以 disableScreencast 附着 CDP，拾取模式切换无损静态图并在退出与卸载时正确显隐', async () => {
    const nativeCdpUrl = 'ws://127.0.0.1:51234/cdp/token123';
    const bridge: DesktopNativeBrowserBridge = {
      getState: vi.fn(async () => ({ active: false, visible: false })),
      ensure: vi.fn(async () => ({ active: true, visible: true, cdpUrl: nativeCdpUrl })),
      setBounds: vi.fn(),
      setVisible: vi.fn(),
      captureStill: vi.fn(async () => 'data:image/png;base64,bmF0aXZlU3RpbGw='),
      destroy: vi.fn(async () => undefined),
    };
    (window as unknown as { harnessDeckDesktop?: { browser: DesktopNativeBrowserBridge } }).harnessDeckDesktop = {
      browser: bridge,
    };

    act(() => {
      applyHostMessage({ type: 'browserState', payload: makeBrowserState() });
    });
    const { unmount } = render(<BrowserView />);

    const viewport = screen.getByTestId('browser-viewport');
    viewport.getBoundingClientRect = () =>
      ({
        left: 420,
        top: 64,
        right: 1120,
        bottom: 664,
        width: 700,
        height: 600,
        x: 420,
        y: 64,
        toJSON: () => ({}),
      }) as DOMRect;

    // 1. 在空启动页输入网址提交：先调用 desktop bridge.ensure，再发送带 cdpUrl + disableScreencast: true 的 browserLaunch
    const homeInput = screen.getByTestId('browser-home-url-input');
    fireEvent.change(homeInput, { target: { value: 'http://localhost:5173' } });
    fireEvent.submit(homeInput.closest('form')!);

    await waitFor(() => {
      expect(bridge.ensure).toHaveBeenCalledTimes(1);
      expect(posted).toContainEqual(
        expect.objectContaining({
          type: 'browserLaunch',
          payload: expect.objectContaining({
            url: 'http://localhost:5173',
            cdpUrl: nativeCdpUrl,
            disableScreencast: true,
          }),
        }),
      );
    });

    // 2. 宿主上报已附着同一 cdpUrl：渲染原生占位面并同步 bounds + visible=true
    act(() => {
      applyHostMessage({
        type: 'browserState',
        payload: makeBrowserState({
          status: 'running',
          url: 'http://localhost:5173/',
          title: 'Local Dev',
          cdpUrl: nativeCdpUrl,
          viewportWidth: 700,
          viewportHeight: 600,
        }),
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('browser-native-surface')).toBeTruthy();
      expect(bridge.setBounds).toHaveBeenCalledWith(
        {
          x: 420,
          y: 64,
          width: 700,
          height: 600,
          zoomFactor: 1,
        },
        'browser',
      );
      expect(bridge.setVisible).toHaveBeenCalledWith(true, 'browser');
    });

    // 3. 点击标注按钮进入拾取态：抓取无损静态图并隐藏原生视图，避免压盖高亮边框
    fireEvent.click(screen.getByTestId('browser-annotate-btn'));
    await waitFor(() => {
      expect(bridge.captureStill).toHaveBeenCalledWith('browser');
      expect(bridge.setVisible).toHaveBeenCalledWith(false, 'browser');
      const stillImg = screen.getByAltText('Local Dev') as HTMLImageElement;
      expect(stillImg.src).toBe('data:image/png;base64,bmF0aXZlU3RpbGw=');
    });

    // 4. 按 Escape 退出拾取态：恢复原生 WebContentsView 显示
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.getByTestId('browser-native-surface')).toBeTruthy();
      expect(bridge.setVisible).toHaveBeenLastCalledWith(true, 'browser');
    });

    // 5. 切换 tab 卸载 BrowserView：仅隐藏不销毁，保留后台页面与登录态
    unmount();
    expect(bridge.setVisible).toHaveBeenLastCalledWith(false, 'browser');
    expect(bridge.destroy).not.toHaveBeenCalled();
  });

  it('原生视图附着失败进入 error 状态时自动销毁残留视图，避免下次重试复用到坏会话', async () => {
    const nativeCdpUrl = 'ws://127.0.0.1:51235/cdp/token456';
    const bridge: DesktopNativeBrowserBridge = {
      getState: vi.fn(async () => ({ active: false, visible: false })),
      ensure: vi.fn(async () => ({ active: true, visible: true, cdpUrl: nativeCdpUrl })),
      setBounds: vi.fn(),
      setVisible: vi.fn(),
      captureStill: vi.fn(async () => undefined),
      destroy: vi.fn(async () => undefined),
    };
    (window as unknown as { harnessDeckDesktop?: { browser: DesktopNativeBrowserBridge } }).harnessDeckDesktop = {
      browser: bridge,
    };

    act(() => {
      applyHostMessage({ type: 'browserState', payload: makeBrowserState() });
    });
    render(<BrowserView />);

    const homeInput = screen.getByTestId('browser-home-url-input');
    fireEvent.change(homeInput, { target: { value: 'baidu.com' } });
    fireEvent.submit(homeInput.closest('form')!);

    await waitFor(() => {
      expect(bridge.ensure).toHaveBeenCalledTimes(1);
    });

    act(() => {
      applyHostMessage({
        type: 'browserState',
        payload: makeBrowserState({
          status: 'error',
          error: 'CDP call timed out (Page.enable)',
        }),
      });
    });

    await waitFor(() => {
      expect(bridge.destroy).toHaveBeenCalledWith('browser');
    });
  });
});
