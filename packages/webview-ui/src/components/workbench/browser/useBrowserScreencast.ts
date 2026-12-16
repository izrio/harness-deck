/**
 * 浏览器视口帧渲染与 DPR 自适应同步 Hook：
 * - 绕过 React 整树重渲染，直接向 `<img>` 注入最新帧并发送帧确认（backpressure ack）；
 * - 在 responsive 模式下通过 `ResizeObserver` 同步宿主 Chromium 视口宽高与 `devicePixelRatio`；
 * - 管理 AI 点击操作脉冲动效指示器。
 */
import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import type { BrowserState } from '@harness-deck/shared';
import { getLastBrowserFrame, subscribeBrowserFrame, type BrowserFrameEvent } from '../../../store.ts';
import { postToHost } from '../../../vscode.ts';

export function currentDeviceScaleFactor(): number {
  if (typeof window === 'undefined' || !Number.isFinite(window.devicePixelRatio)) return 1;
  return Math.round(Math.max(1, Math.min(3, window.devicePixelRatio)) * 100) / 100;
}

function frameToDataUri(frame: BrowserFrameEvent): string {
  return `data:image/${frame.format === 'png' ? 'png' : 'jpeg'};base64,${frame.data}`;
}

export interface UseBrowserScreencastOptions {
  readonly panelTabId: string;
  readonly browser: BrowserState;
  readonly viewportBoxRef: MutableRefObject<HTMLDivElement | null>;
}

export interface UseBrowserScreencastResult {
  readonly imgRef: MutableRefObject<HTMLImageElement | null>;
  readonly hasFrame: boolean;
  readonly pulseVisible: boolean;
  readonly setImgElement: (el: HTMLImageElement | null) => void;
  readonly computeInitialViewport: () => { readonly width: number; readonly height: number };
  readonly lastDprRef: MutableRefObject<number>;
}

export function useBrowserScreencast({
  panelTabId,
  browser,
  viewportBoxRef,
}: UseBrowserScreencastOptions): UseBrowserScreencastResult {
  const latestFrameRef = useRef<BrowserFrameEvent | undefined>(getLastBrowserFrame(panelTabId));
  const [hasFrame, setHasFrame] = useState<boolean>(() => Boolean(latestFrameRef.current));
  const [pulseVisible, setPulseVisible] = useState(false);

  const imgRef = useRef<HTMLImageElement | null>(null);
  const lastAppliedSrcRef = useRef<string>('');
  const frameDecodeSeqRef = useRef(0);
  const resizeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lastDprRef = useRef(currentDeviceScaleFactor());

  const applyFrameToImg = useCallback((el: HTMLImageElement, nextFrame: BrowserFrameEvent) => {
    const uri = frameToDataUri(nextFrame);
    const seq = ++frameDecodeSeqRef.current;
    const sendAck = () => {
      if (seq !== frameDecodeSeqRef.current) return;
      postToHost({ type: 'browserFrameAck', payload: { timestamp: nextFrame.timestamp } });
    };
    if (lastAppliedSrcRef.current !== uri) {
      lastAppliedSrcRef.current = uri;
      el.src = uri;
    }
    if (typeof el.decode === 'function') {
      void el.decode().then(sendAck, sendAck);
    } else {
      sendAck();
    }
  }, []);

  const setImgElement = useCallback(
    (el: HTMLImageElement | null) => {
      imgRef.current = el;
      if (!el) {
        lastAppliedSrcRef.current = '';
        return;
      }
      const cur = latestFrameRef.current;
      if (cur) {
        applyFrameToImg(el, cur);
      }
    },
    [applyFrameToImg],
  );

  useEffect(() => {
    const cached = getLastBrowserFrame(panelTabId);
    latestFrameRef.current = cached;
    lastAppliedSrcRef.current = '';
    setHasFrame(Boolean(cached));
    if (cached && imgRef.current) {
      applyFrameToImg(imgRef.current, cached);
    }
    postToHost({ type: 'browserRequestFrame', payload: { tabId: panelTabId } });
    return subscribeBrowserFrame((nextFrame) => {
      if (nextFrame.tabId && nextFrame.tabId !== panelTabId) return;
      latestFrameRef.current = nextFrame;
      const el = imgRef.current;
      if (el) {
        // 直接更新 DOM 图像源，绕过 React 整树重渲染以消除高帧率下的主线程卡顿
        applyFrameToImg(el, nextFrame);
      } else {
        setHasFrame(true);
      }
    });
  }, [panelTabId, applyFrameToImg]);

  useEffect(() => {
    if (browser.status === 'stopped' || browser.status === 'error') {
      latestFrameRef.current = undefined;
      lastAppliedSrcRef.current = '';
      setHasFrame(false);
    }
  }, [browser.status]);

  // AI 点击动作在视口上展示短暂脉冲环
  useEffect(() => {
    if (!browser.lastAiAction || browser.lastAiAction.x === undefined || browser.lastAiAction.y === undefined) {
      return;
    }
    setPulseVisible(true);
    const timer = setTimeout(() => setPulseVisible(false), 1_800);
    return () => clearTimeout(timer);
  }, [browser.lastAiAction?.at]);

  // 自适应模式下跟随容器宽度、高度与屏幕 DPR 精确同步 Chromium 视口，向下取整消除非整数倍模糊缩放
  useEffect(() => {
    if (browser.status !== 'running') return;
    const el = viewportBoxRef.current;

    const scheduleResize = () => {
      const dpr = currentDeviceScaleFactor();
      if (browser.viewportPreset !== 'responsive') {
        if (dpr === lastDprRef.current) return;
        if (resizeTimerRef.current) clearTimeout(resizeTimerRef.current);
        resizeTimerRef.current = setTimeout(() => {
          lastDprRef.current = dpr;
          postToHost({
            type: 'browserResize',
            payload: {
              width: browser.viewportWidth,
              height: browser.viewportHeight,
              preset: browser.viewportPreset,
              deviceScaleFactor: dpr,
            },
          });
        }, 180);
        return;
      }
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const w = Math.max(360, Math.min(2_560, Math.floor(rect.width)));
      const h = Math.max(280, Math.min(2_000, Math.floor(rect.height)));
      if (
        Math.abs(w - browser.viewportWidth) < 1 &&
        Math.abs(h - browser.viewportHeight) < 1 &&
        dpr === lastDprRef.current
      ) {
        return;
      }
      if (resizeTimerRef.current) clearTimeout(resizeTimerRef.current);
      resizeTimerRef.current = setTimeout(() => {
        lastDprRef.current = dpr;
        postToHost({
          type: 'browserResize',
          payload: { width: w, height: h, preset: 'responsive', deviceScaleFactor: dpr },
        });
      }, 180);
    };

    let ro: ResizeObserver | undefined;
    if (browser.viewportPreset === 'responsive' && el && typeof ResizeObserver === 'function') {
      ro = new ResizeObserver(scheduleResize);
      ro.observe(el);
    }

    // 监听跨屏拖动或 IDE 缩放导致的 devicePixelRatio 变化，及时同步 Chromium 高分屏倍率
    let activeMediaQuery: MediaQueryList | undefined;
    let onDprChange: (() => void) | undefined;
    const watchDpr = () => {
      if (activeMediaQuery && onDprChange) {
        activeMediaQuery.removeEventListener?.('change', onDprChange);
      }
      if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
      const mq = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      activeMediaQuery = mq;
      onDprChange = () => {
        scheduleResize();
        watchDpr();
      };
      mq.addEventListener?.('change', onDprChange);
    };
    watchDpr();
    scheduleResize();
    return () => {
      ro?.disconnect();
      if (activeMediaQuery && onDprChange) {
        activeMediaQuery.removeEventListener?.('change', onDprChange);
      }
      if (resizeTimerRef.current) clearTimeout(resizeTimerRef.current);
    };
  }, [browser.status, browser.viewportPreset, browser.viewportWidth, browser.viewportHeight, viewportBoxRef]);

  const computeInitialViewport = useCallback((): { readonly width: number; readonly height: number } => {
    const rect = viewportBoxRef.current?.getBoundingClientRect();
    if (rect && rect.width >= 320 && rect.height >= 240) {
      return { width: Math.floor(rect.width), height: Math.floor(rect.height) };
    }
    return { width: 1024, height: 720 };
  }, [viewportBoxRef]);

  return {
    imgRef,
    hasFrame,
    pulseVisible,
    setImgElement,
    computeInitialViewport,
    lastDprRef,
  };
}
