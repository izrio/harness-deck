/**
 * 桌面端 Electron 原生 `WebContentsView` 内置浏览器同步 Hook：
 * - 仅当运行在 Halo 桌面客户端（`window.harnessDeckDesktop.browser` 存在）时激活；
 * - 通过 Electron 主进程原生 `WebContentsView` 呈现 100% 原生 DPI / 亚像素抗锯齿 / 60-120fps 网页画面，
 *   同时让宿主 `EmbeddedBrowserManager` 通过本地随机令牌 CDP WebSocket 附着该视图（`disableScreencast: true`），
 *   使 `halo-browser` AI MCP、Console、Network、Elements 与查找功能 100% 共享同一真实页面；
 * - 当出现遮挡视口的浮层（Dialog / Popover / Dropdown / ContextMenu）或进入元素拾取/标注模式时，
 *   自动抓取无损 Retina 静态图垫底并临时隐藏原生视图，避免原生视图压盖前端弹层与拾取高亮框。
 */
import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import type { BrowserState } from '@harness-deck/shared';
import { useView } from '../../../store.ts';
import { postToHost } from '../../../vscode.ts';

export interface DesktopNativeBrowserBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly zoomFactor?: number;
}

export interface DesktopNativeBrowserState {
  readonly active: boolean;
  readonly visible: boolean;
  readonly cdpUrl?: string;
}

export interface DesktopNativeBrowserBridge {
  getState(tabId?: string): Promise<DesktopNativeBrowserState>;
  ensure(bounds?: DesktopNativeBrowserBounds, tabId?: string): Promise<DesktopNativeBrowserState>;
  setBounds(bounds: DesktopNativeBrowserBounds, tabId?: string): void;
  setVisible(visible: boolean, tabId?: string): void;
  captureStill(tabId?: string): Promise<string | undefined>;
  destroy(tabId?: string): Promise<void>;
}

const OVERLAY_SELECTOR = [
  '[data-slot="dialog-content"]',
  '[data-slot="sheet-content"]',
  '[data-slot="popover-content"]',
  '[data-slot="dropdown-menu-content"]',
  '[data-slot="context-menu-content"]',
  '[data-slot="select-content"]',
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
].join(', ');

const MODAL_ROLES = new Set(['dialog', 'alertdialog']);

export function getDesktopNativeBrowser(): DesktopNativeBrowserBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  const host = (window as unknown as { harnessDeckDesktop?: { browser?: DesktopNativeBrowserBridge } })
    .harnessDeckDesktop;
  return host?.browser;
}

/** 计算原生 WebContentsView 在窗口中的精确矩形与缩放倍率（固定视口预设居中并矢量缩放）。 */
export function computeNativeViewportBounds(
  containerRect: Pick<DOMRect, 'left' | 'top' | 'width' | 'height'> | null | undefined,
  browser: Pick<BrowserState, 'viewportPreset' | 'viewportWidth' | 'viewportHeight'>,
): DesktopNativeBrowserBounds {
  if (!containerRect || containerRect.width < 16 || containerRect.height < 16) {
    return { x: 0, y: 0, width: 0, height: 0, zoomFactor: 1 };
  }
  if (browser.viewportPreset === 'responsive') {
    return {
      x: Math.max(0, Math.round(containerRect.left)),
      y: Math.max(0, Math.round(containerRect.top)),
      width: Math.max(1, Math.floor(containerRect.width)),
      height: Math.max(1, Math.floor(containerRect.height)),
      zoomFactor: 1,
    };
  }
  const targetW = Math.max(1, browser.viewportWidth);
  const targetH = Math.max(1, browser.viewportHeight);
  const scale = Math.min(1, containerRect.width / targetW, containerRect.height / targetH);
  const width = Math.max(1, Math.floor(targetW * scale));
  const height = Math.max(1, Math.floor(targetH * scale));
  const x = Math.max(0, Math.round(containerRect.left + (containerRect.width - width) / 2));
  const y = Math.max(0, Math.round(containerRect.top + (containerRect.height - height) / 2));
  const zoomFactor = Math.max(0.25, Math.min(1, Math.round(scale * 1000) / 1000));
  return { x, y, width, height, zoomFactor };
}

/** 检测页面中是否存在会与原生浏览器区域重叠的弹层/对话框。 */
export function hasOverlappingOverlay(viewportRect: DOMRect | null): boolean {
  if (typeof document === 'undefined' || !viewportRect || viewportRect.width <= 0 || viewportRect.height <= 0) {
    return false;
  }
  const nodes = document.querySelectorAll<HTMLElement>(OVERLAY_SELECTOR);
  for (const el of nodes) {
    if (el.dataset.state === 'closed') continue;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    const slot = el.dataset.slot;
    const role = el.getAttribute('role') ?? '';
    if (slot === 'dialog-content' || slot === 'sheet-content' || MODAL_ROLES.has(role)) {
      return true;
    }
    const intersects =
      rect.left < viewportRect.right &&
      rect.right > viewportRect.left &&
      rect.top < viewportRect.bottom &&
      rect.bottom > viewportRect.top;
    if (intersects) return true;
  }
  return false;
}

/** 在桌面端自动优先通过原生 WebContentsView 启动浏览器；非桌面端降级回普通 CDP 启动。 */
export async function launchBrowserPreferNative(options: {
  readonly tabId?: string;
  readonly url?: string;
  readonly width?: number;
  readonly height?: number;
  readonly deviceScaleFactor?: number;
  readonly bounds?: DesktopNativeBrowserBounds;
}): Promise<string | undefined> {
  const bridge = getDesktopNativeBrowser();
  if (bridge) {
    try {
      const state = await bridge.ensure(options.bounds, options.tabId);
      if (state.cdpUrl) {
        postToHost({
          type: 'browserLaunch',
          payload: {
            ...(options.tabId ? { tabId: options.tabId } : {}),
            ...(options.url ? { url: options.url } : {}),
            cdpUrl: state.cdpUrl,
            disableScreencast: true,
            ...(options.width ? { width: options.width } : {}),
            ...(options.height ? { height: options.height } : {}),
            ...(options.deviceScaleFactor ? { deviceScaleFactor: options.deviceScaleFactor } : {}),
          },
        });
        return state.cdpUrl;
      }
    } catch {
      // 桌面原生视图不可用时静默回退到常规 headless Chromium 推流
    }
  }
  postToHost({
    type: 'browserLaunch',
    payload: {
      ...(options.tabId ? { tabId: options.tabId } : {}),
      ...(options.url ? { url: options.url } : {}),
      ...(options.width ? { width: options.width } : {}),
      ...(options.height ? { height: options.height } : {}),
      ...(options.deviceScaleFactor ? { deviceScaleFactor: options.deviceScaleFactor } : {}),
    },
  });
  return undefined;
}

export interface UseDesktopNativeBrowserOptions {
  readonly panelTabId: string;
  readonly browser: BrowserState;
  readonly viewportBoxRef: MutableRefObject<HTMLDivElement | null>;
  readonly hasOpenPage: boolean;
  readonly coverRequired: boolean;
}

export interface UseDesktopNativeBrowserResult {
  /** 当前是否处于桌面端原生 WebContentsView 活跃态（且已绑定到同一 CDP 会话）。 */
  readonly isNativeActive: boolean;
  /** 当弹层遮挡或处于拾取标注模式时，隐藏原生视图并展示的无损静态图 Data URL。 */
  readonly stillDataUrl: string | undefined;
  /** 是否正处于静态图覆盖状态（此时隐藏原生 WebContentsView，由前端渲染 <img> 与叠加层）。 */
  readonly isCovered: boolean;
  /** 启动或复用桌面原生 WebContentsView 并通知宿主附着其 CDP 端点。 */
  readonly launchNativeOrFallback: (options: {
    readonly url?: string;
    readonly width: number;
    readonly height: number;
    readonly deviceScaleFactor: number;
  }) => Promise<void>;
}

export function useDesktopNativeBrowser({
  panelTabId,
  browser,
  viewportBoxRef,
  hasOpenPage,
  coverRequired,
}: UseDesktopNativeBrowserOptions): UseDesktopNativeBrowserResult {
  const bridge = getDesktopNativeBrowser();
  const settingsOpen = useView((s) => s.settingsOpen);
  const [nativeCdpUrl, setNativeCdpUrl] = useState<string | undefined>(undefined);
  const [overlayObscured, setOverlayObscured] = useState(false);
  const [stillDataUrl, setStillDataUrl] = useState<string | undefined>(undefined);

  const lastBoundsKeyRef = useRef('');
  const wasNativeRunningRef = useRef(false);
  const captureSeqRef = useRef(0);

  // 挂载或切换浏览器标签时从主进程恢复该标签对应的原生视图状态
  useEffect(() => {
    if (!bridge) return;
    let cancelled = false;
    setNativeCdpUrl(undefined);
    setStillDataUrl(undefined);
    lastBoundsKeyRef.current = '';
    wasNativeRunningRef.current = false;
    void bridge
      .getState(panelTabId)
      .then((st) => {
        if (!cancelled && st.active && st.cdpUrl) {
          setNativeCdpUrl(st.cdpUrl);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      // 卸载 BrowserView（如切到其他标签或收起右侧栏）时仅隐藏当前标签的原生视图，保留会话与登录态
      bridge.setVisible(false, panelTabId);
    };
  }, [bridge, panelTabId]);

  // 终端等外部入口在 BrowserView 挂载前触发启动时，若宿主回报了本机原生 CDP 地址则立即同步状态
  useEffect(() => {
    if (!bridge || browser.status !== 'running' || !browser.cdpUrl?.startsWith('ws://127.0.0.1:')) return;
    if (nativeCdpUrl === browser.cdpUrl) return;
    let cancelled = false;
    void bridge
      .getState(panelTabId)
      .then((st) => {
        if (!cancelled && st.active && st.cdpUrl) {
          setNativeCdpUrl(st.cdpUrl);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [bridge, panelTabId, browser.status, browser.cdpUrl, nativeCdpUrl]);

  const isNativeActive = Boolean(
    bridge &&
      !settingsOpen &&
      nativeCdpUrl &&
      browser.status === 'running' &&
      browser.cdpUrl === nativeCdpUrl &&
      hasOpenPage,
  );

  // 宿主停止或启动失败时同步销毁当前标签的主进程原生视图，避免异常视图残留阻塞后续重试
  useEffect(() => {
    if (!bridge) return;
    if (isNativeActive) {
      wasNativeRunningRef.current = true;
      return;
    }
    if ((browser.status === 'stopped' && wasNativeRunningRef.current) || (browser.status === 'error' && nativeCdpUrl)) {
      wasNativeRunningRef.current = false;
      setNativeCdpUrl(undefined);
      setStillDataUrl(undefined);
      lastBoundsKeyRef.current = '';
      void bridge.destroy(panelTabId).catch(() => undefined);
    }
  }, [bridge, panelTabId, isNativeActive, browser.status, nativeCdpUrl]);

  const isCovered = isNativeActive && (coverRequired || overlayObscured);

  // 监听页面弹层/弹窗 DOM 变化，避免原生 WebContentsView 压盖前端 Popover / Dialog
  useEffect(() => {
    if (!isNativeActive || typeof MutationObserver === 'undefined') {
      setOverlayObscured(false);
      return;
    }
    let rafId: number | undefined;
    const check = () => {
      rafId = undefined;
      const rect = viewportBoxRef.current?.getBoundingClientRect() ?? null;
      const next = hasOverlappingOverlay(rect);
      setOverlayObscured((prev) => (prev === next ? prev : next));
    };
    const schedule = () => {
      if (rafId !== undefined) return;
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(check);
      } else {
        check();
      }
    };
    check();
    // 仅监听 document.body 直接子节点增删（Radix Portal / Dialog / Popover 挂载与卸载），
    // 并仅对非 #root 的 Portal 顶层子节点观察属性变化，避免流式聊天 DOM 更新触发全局回调。
    const portalObservers = new Map<Element, MutationObserver>();
    const syncPortalObservers = () => {
      const rootEl = document.getElementById('root');
      const liveChildren = new Set<Element>();
      for (const child of Array.from(document.body.children)) {
        if (child === rootEl || child.id === 'root') continue;
        liveChildren.add(child);
        if (!portalObservers.has(child)) {
          const childObserver = new MutationObserver(schedule);
          childObserver.observe(child, {
            attributes: true,
            attributeFilter: ['data-state', 'style', 'class'],
            childList: true,
          });
          portalObservers.set(child, childObserver);
        }
      }
      for (const [el, childObserver] of portalObservers) {
        if (!liveChildren.has(el)) {
          childObserver.disconnect();
          portalObservers.delete(el);
        }
      }
    };
    const bodyMo = new MutationObserver(() => {
      syncPortalObservers();
      schedule();
    });
    syncPortalObservers();
    bodyMo.observe(document.body, { childList: true, subtree: false });
    window.addEventListener('resize', schedule);
    return () => {
      bodyMo.disconnect();
      for (const childObserver of portalObservers.values()) childObserver.disconnect();
      portalObservers.clear();
      window.removeEventListener('resize', schedule);
      if (rafId !== undefined && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
    };
  }, [isNativeActive, viewportBoxRef]);

  // 同步原生 WebContentsView 几何位置与缩放倍率
  const syncBounds = useCallback(() => {
    if (!bridge || !isNativeActive) return;
    const rect = viewportBoxRef.current?.getBoundingClientRect();
    const bounds = computeNativeViewportBounds(rect, browser);
    const key = `${bounds.x},${bounds.y},${bounds.width},${bounds.height},${bounds.zoomFactor ?? 1}`;
    if (key !== lastBoundsKeyRef.current) {
      lastBoundsKeyRef.current = key;
      bridge.setBounds(bounds, panelTabId);
    }
  }, [bridge, panelTabId, isNativeActive, viewportBoxRef, browser.viewportPreset, browser.viewportWidth, browser.viewportHeight]);

  useEffect(() => {
    if (!bridge) return;
    if (!isNativeActive) {
      lastBoundsKeyRef.current = '';
      bridge.setVisible(false, panelTabId);
      return;
    }

    syncBounds();
    const el = viewportBoxRef.current;
    let ro: ResizeObserver | undefined;
    if (el && typeof ResizeObserver === 'function') {
      ro = new ResizeObserver(syncBounds);
      ro.observe(el);
    }
    const scrollAncestors: HTMLElement[] = [];
    let parent = el?.parentElement ?? null;
    while (parent && parent !== document.body && parent !== document.documentElement) {
      const style = window.getComputedStyle(parent);
      const overflowY = style.overflowY;
      const overflowX = style.overflowX;
      if (
        overflowY === 'auto' ||
        overflowY === 'scroll' ||
        overflowX === 'auto' ||
        overflowX === 'scroll'
      ) {
        parent.addEventListener('scroll', syncBounds, { passive: true });
        scrollAncestors.push(parent);
      }
      parent = parent.parentElement;
    }
    window.addEventListener('resize', syncBounds);
    return () => {
      ro?.disconnect();
      for (const ancestor of scrollAncestors) {
        ancestor.removeEventListener('scroll', syncBounds);
      }
      window.removeEventListener('resize', syncBounds);
    };
  }, [bridge, panelTabId, isNativeActive, viewportBoxRef, syncBounds]);

  // 显隐切换：进入遮挡/拾取态时先抓无损静态图再隐藏原生视图；退出时先恢复原生视图再清静态图
  useEffect(() => {
    if (!bridge || !isNativeActive) {
      setStillDataUrl(undefined);
      return;
    }
    const seq = ++captureSeqRef.current;
    if (isCovered) {
      void bridge
        .captureStill(panelTabId)
        .then((dataUrl) => {
          if (seq !== captureSeqRef.current) return;
          if (dataUrl) setStillDataUrl(dataUrl);
          bridge.setVisible(false, panelTabId);
        })
        .catch(() => {
          if (seq !== captureSeqRef.current) return;
          bridge.setVisible(false, panelTabId);
        });
      return;
    }
    syncBounds();
    bridge.setVisible(true, panelTabId);
    setStillDataUrl(undefined);
  }, [bridge, panelTabId, isNativeActive, isCovered, syncBounds]);

  const launchNativeOrFallback = useCallback(
    async (options: {
      readonly url?: string;
      readonly width: number;
      readonly height: number;
      readonly deviceScaleFactor: number;
    }) => {
      const rect = viewportBoxRef.current?.getBoundingClientRect();
      const bounds = computeNativeViewportBounds(rect, {
        viewportPreset: browser.viewportPreset,
        viewportWidth: options.width,
        viewportHeight: options.height,
      });
      const cdpUrl = await launchBrowserPreferNative({
        ...options,
        tabId: panelTabId,
        bounds,
      });
      if (cdpUrl) {
        // 启动完成进入 isNativeActive 前先保持隐藏，避免空白原生视图压盖加载态或错误提示
        bridge?.setVisible(false, panelTabId);
        setNativeCdpUrl(cdpUrl);
      }
    },
    [bridge, panelTabId, viewportBoxRef, browser.viewportPreset],
  );

  return {
    isNativeActive,
    stillDataUrl,
    isCovered,
    launchNativeOrFallback,
  };
}
