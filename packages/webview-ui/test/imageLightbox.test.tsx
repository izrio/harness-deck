// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { Item } from '@harness-deck/shared';
import { ImageLightbox } from '../src/components/Images.tsx';
import { ItemView } from '../src/components/Items.tsx';
import { Markdown } from '../src/components/Markdown.tsx';
import {
  clearMermaidCacheForTests,
  normalizeMermaidSvg,
  setMermaidRendererForTests,
} from '../src/components/mermaidRenderer.ts';
import {
  IMAGE_ZOOM_DOUBLE_TAP,
  IMAGE_ZOOM_MAX,
  IMAGE_ZOOM_MIN,
  INITIAL_IMAGE_TRANSFORM,
  clampPan,
  computeActualSizeScale,
  pinchTransform,
  stepZoomScale,
  wheelScaleFactor,
  zoomAtPoint,
} from '../src/lib/imageZoom.ts';
import { applyHostMessage, resetStoreForTests } from '../src/store.ts';
import { makeSnapshot, mockVsCodeApi } from './setup.ts';

const vscode = mockVsCodeApi();
const SAMPLE_IMG_A =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b8AAAAASUVORK5CYII=';
const SAMPLE_IMG_B =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAQAAAD41agJAAAAEElEQVR42mNk+M9QzwAEjAwAIAYBA+7f40cAAAAASUVORK5CYII=';

function dispatchPointerEvent(
  target: EventTarget,
  type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel',
  init: {
    readonly pointerId: number;
    readonly pointerType: 'mouse' | 'touch' | 'pen';
    readonly clientX: number;
    readonly clientY: number;
    readonly button?: number;
  },
): MouseEvent {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: init.clientX,
    clientY: init.clientY,
    button: init.button ?? 0,
  });
  Object.defineProperty(event, 'pointerId', { value: init.pointerId, configurable: true });
  Object.defineProperty(event, 'pointerType', { value: init.pointerType, configurable: true });
  target.dispatchEvent(event);
  return event;
}

function dispatchTouchEvent(
  target: EventTarget,
  type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel',
  touches: ReadonlyArray<{ readonly identifier: number; readonly clientX: number; readonly clientY: number }>,
): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  const touchList = Object.assign(
    touches.map((t) => ({ ...t, pageX: t.clientX, pageY: t.clientY, target })),
    {
      item(idx: number) {
        return touches[idx] ?? null;
      },
    },
  );
  Object.defineProperty(event, 'touches', { value: touchList, configurable: true });
  Object.defineProperty(event, 'changedTouches', { value: touchList, configurable: true });
  target.dispatchEvent(event);
  return event;
}

function readScaleFromTransform(el: HTMLElement): number {
  const match = /scale\(([0-9.]+)\)/u.exec(el.style.transform);
  return match?.[1] ? Number(match[1]) : 1;
}

function readTranslateFromTransform(el: HTMLElement): { x: number; y: number } {
  const match = /translate3d\(([-\d.]+)px,\s*([-\d.]+)px/u.exec(el.style.transform);
  return {
    x: match?.[1] ? Number(match[1]) : 0,
    y: match?.[2] ? Number(match[2]) : 0,
  };
}

function readRotateFromTransform(el: HTMLElement): number {
  const match = /rotate\(([-\d.]+)deg\)/u.exec(el.style.transform);
  return match?.[1] ? Number(match[1]) : 0;
}

beforeEach(() => {
  vscode.reset();
  resetStoreForTests();
  clearMermaidCacheForTests();
  act(() => {
    applyHostMessage({ type: 'snapshot', payload: makeSnapshot({ locale: 'zh' }) });
  });
});

afterEach(() => {
  cleanup();
  setMermaidRendererForTests(undefined);
  vi.restoreAllMocks();
  document.body.style.overflow = '';
});

describe('imageZoom 纯数学计算', () => {
  it('zoomAtPoint 保持焦点像素锚定，且在 scale <= 1 时自动居中回零', () => {
    const stage = { width: 800, height: 600 };
    const content = { width: 800, height: 600 };
    const zoomed = zoomAtPoint(INITIAL_IMAGE_TRANSFORM, 2, { x: 100, y: -50 }, stage, content);
    expect(zoomed.scale).toBe(2);
    expect(zoomed.x).toBe(-100);
    expect(zoomed.y).toBe(50);

    const zoomedOut = zoomAtPoint(zoomed, 0.75, { x: 100, y: -50 }, stage, content);
    expect(zoomedOut.scale).toBe(0.75);
    expect(zoomedOut.x).toBe(0);
    expect(zoomedOut.y).toBe(0);
  });

  it('pinchTransform 同时处理双指缩放与中点平移且受范围限制', () => {
    const stage = { width: 400, height: 600 };
    const content = { width: 400, height: 400 };
    const result = pinchTransform(
      INITIAL_IMAGE_TRANSFORM,
      { x: 0, y: 0 },
      { x: 30, y: -20 },
      100,
      200,
      stage,
      content,
    );
    expect(result.scale).toBe(2);
    expect(result.x).toBe(30);
    expect(result.y).toBe(-20);

    const maxClamped = pinchTransform(
      INITIAL_IMAGE_TRANSFORM,
      { x: 0, y: 0 },
      { x: 0, y: 0 },
      10,
      5000,
      stage,
      content,
    );
    expect(maxClamped.scale).toBe(IMAGE_ZOOM_MAX);
  });

  it('clampPan 考虑 90° 旋转后的包围盒，并在零尺寸测试环境下保留偏移', () => {
    // 宽图 800×200 旋转 90° 后等效为 200×800，放大 2 倍后等效 400×1600
    const rotatedPan = clampPan(
      { x: 500, y: 600 },
      2,
      { width: 400, height: 600 },
      { width: 800, height: 200 },
      90,
    );
    expect(rotatedPan.x).toBe(0);
    expect(rotatedPan.y).toBe(500);

    const jsdomPan = clampPan({ x: 42, y: -18 }, 2, { width: 0, height: 0 }, { width: 0, height: 0 }, 0);
    expect(jsdomPan).toEqual({ x: 42, y: -18 });
  });

  it('wheelScaleFactor 区分滚轮方向、行模式与触控板 ctrlKey 捏合', () => {
    expect(wheelScaleFactor(-120, 0, false)).toBeGreaterThan(1);
    expect(wheelScaleFactor(120, 0, false)).toBeLessThan(1);
    expect(wheelScaleFactor(-10, 0, true)).toBeGreaterThan(wheelScaleFactor(-10, 0, false));
    expect(wheelScaleFactor(-3, 1, false)).toBeGreaterThan(wheelScaleFactor(-3, 0, false));
  });

  it('stepZoomScale 与 computeActualSizeScale 返回正确档位与 1:1 倍率', () => {
    expect(stepZoomScale(1, 'in')).toBe(1.25);
    expect(stepZoomScale(1, 'out')).toBe(0.75);
    expect(stepZoomScale(IMAGE_ZOOM_MIN, 'out')).toBe(IMAGE_ZOOM_MIN);
    expect(stepZoomScale(IMAGE_ZOOM_MAX, 'in')).toBe(IMAGE_ZOOM_MAX);

    expect(computeActualSizeScale({ width: 1600, height: 1200 }, { width: 800, height: 600 })).toBe(2);
    expect(computeActualSizeScale({ width: 400, height: 300 }, { width: 400, height: 300 })).toBeUndefined();
  });
});

describe('ImageLightbox 桌面端交互（滚轮缩放、拖拽平移、双击、快捷键与工具栏）', () => {
  it('支持桌面端鼠标滚轮上下滚动放大缩小，且阻止默认页面滚动', () => {
    const onClose = vi.fn();
    render(<ImageLightbox src={SAMPLE_IMG_A} label="demo.png" onClose={onClose} />);

    const stage = screen.getByTestId('lightbox-stage');
    const img = screen.getByTestId('lightbox-image');
    expect(screen.getByTestId('lightbox-zoom-reset').textContent).toBe('100%');

    // 向上滚动（deltaY < 0）放大
    const wheelIn = new WheelEvent('wheel', {
      deltaY: -120,
      clientX: 300,
      clientY: 200,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      stage.dispatchEvent(wheelIn);
    });
    expect(wheelIn.defaultPrevented).toBe(true);
    const scaleAfterIn = readScaleFromTransform(img);
    expect(scaleAfterIn).toBeGreaterThan(1.2);

    // 向下滚动（deltaY > 0）缩小
    const wheelOut = new WheelEvent('wheel', {
      deltaY: 240,
      clientX: 300,
      clientY: 200,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      stage.dispatchEvent(wheelOut);
    });
    expect(wheelOut.defaultPrevented).toBe(true);
    expect(readScaleFromTransform(img)).toBeLessThan(scaleAfterIn);

    // 触控板捏合（ctrlKey: true）
    const trackpadPinch = new WheelEvent('wheel', {
      deltaY: -40,
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    const beforeTrackpad = readScaleFromTransform(img);
    act(() => {
      stage.dispatchEvent(trackpadPinch);
    });
    expect(trackpadPinch.defaultPrevented).toBe(true);
    expect(readScaleFromTransform(img)).toBeGreaterThan(beforeTrackpad);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('放大后支持鼠标拖拽平移，松开拖拽不会误关灯箱；双击图片在 100% 与 250% 间切换', () => {
    const onClose = vi.fn();
    render(<ImageLightbox src={SAMPLE_IMG_A} label="screenshot.png" onClose={onClose} />);

    const stage = screen.getByTestId('lightbox-stage');
    const img = screen.getByTestId('lightbox-image');

    // 双击图片放大至 250%
    fireEvent.doubleClick(img, { clientX: 200, clientY: 150 });
    expect(readScaleFromTransform(img)).toBeCloseTo(IMAGE_ZOOM_DOUBLE_TAP, 2);
    expect(screen.getByTestId('lightbox-zoom-reset').textContent).toBe('250%');

    // 鼠标拖拽平移
    act(() => {
      dispatchPointerEvent(stage, 'pointerdown', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 200, clientY: 150 });
      dispatchPointerEvent(stage, 'pointermove', { pointerId: 1, pointerType: 'mouse', clientX: 260, clientY: 190 });
      dispatchPointerEvent(stage, 'pointerup', { pointerId: 1, pointerType: 'mouse', clientX: 260, clientY: 190 });
    });
    expect(readTranslateFromTransform(img)).toEqual({ x: 60, y: 40 });

    // 紧随拖拽结束的背景 click 不应关闭灯箱
    fireEvent.click(stage);
    expect(onClose).not.toHaveBeenCalled();

    // 再次双击恢复 100% 且归零平移
    fireEvent.doubleClick(img, { clientX: 200, clientY: 150 });
    expect(readScaleFromTransform(img)).toBe(1);
    expect(readTranslateFromTransform(img)).toEqual({ x: 0, y: 0 });

    // 正常点击暗色背景可关闭灯箱
    fireEvent.click(stage);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('支持工具栏按钮（缩放/旋转/重置/打开文件）与键盘快捷键（+/- / 0 / R / Esc）', () => {
    const onClose = vi.fn();
    const onOpenFile = vi.fn();
    render(<ImageLightbox src={SAMPLE_IMG_A} label="arch.png" onClose={onClose} onOpenFile={onOpenFile} />);

    const img = screen.getByTestId('lightbox-image');

    fireEvent.click(screen.getByTestId('lightbox-zoom-in'));
    expect(screen.getByTestId('lightbox-zoom-reset').textContent).toBe('125%');

    fireEvent.keyDown(window, { key: '+' });
    expect(screen.getByTestId('lightbox-zoom-reset').textContent).toBe('150%');

    fireEvent.keyDown(window, { key: '-' });
    expect(screen.getByTestId('lightbox-zoom-reset').textContent).toBe('125%');

    fireEvent.keyDown(window, { key: 'r' });
    expect(readRotateFromTransform(img)).toBe(90);

    fireEvent.click(screen.getByTestId('lightbox-rotate'));
    expect(readRotateFromTransform(img)).toBe(180);

    fireEvent.keyDown(window, { key: '0' });
    expect(screen.getByTestId('lightbox-zoom-reset').textContent).toBe('100%');
    expect(readRotateFromTransform(img)).toBe(0);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('lightbox-open-file'));
    expect(onOpenFile).toHaveBeenCalledTimes(1);
  });
});

describe('ImageLightbox 移动端触控交互（双指缩放、拖拽平移、双击放大与多图滑动）', () => {
  it('支持移动端 TouchEvent 双指捏合放大与缩小，并阻止浏览器原生缩放', () => {
    act(() => {
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({ locale: 'zh', clientSurface: 'mobile-web', clientScope: 'owner' }),
      });
    });

    const onClose = vi.fn();
    render(<ImageLightbox src={SAMPLE_IMG_A} label="mobile-photo.png" onClose={onClose} />);
    const stage = screen.getByTestId('lightbox-stage');
    const img = screen.getByTestId('lightbox-image');

    // 双指初始间距 100px
    let startEv!: Event;
    act(() => {
      startEv = dispatchTouchEvent(stage, 'touchstart', [
        { identifier: 1, clientX: 100, clientY: 200 },
        { identifier: 2, clientX: 200, clientY: 200 },
      ]);
    });
    expect(startEv.defaultPrevented).toBe(true);

    // 双指张开至 250px -> 缩放至 250%
    let moveInEv!: Event;
    act(() => {
      moveInEv = dispatchTouchEvent(stage, 'touchmove', [
        { identifier: 1, clientX: 25, clientY: 200 },
        { identifier: 2, clientX: 275, clientY: 200 },
      ]);
    });
    expect(moveInEv.defaultPrevented).toBe(true);
    expect(readScaleFromTransform(img)).toBeCloseTo(2.5, 2);
    expect(screen.getByTestId('lightbox-zoom-reset').textContent).toBe('250%');

    // 双指收拢至 60px -> 缩放至 60%
    act(() => {
      dispatchTouchEvent(stage, 'touchmove', [
        { identifier: 1, clientX: 120, clientY: 200 },
        { identifier: 2, clientX: 180, clientY: 200 },
      ]);
    });
    expect(readScaleFromTransform(img)).toBeCloseTo(0.6, 2);
    expect(screen.getByTestId('lightbox-zoom-reset').textContent).toBe('60%');

    // 再次张开至 200px，然后抬起一根手指平滑过渡为单指拖拽
    act(() => {
      dispatchTouchEvent(stage, 'touchmove', [
        { identifier: 1, clientX: 50, clientY: 200 },
        { identifier: 2, clientX: 250, clientY: 200 },
      ]);
    });
    expect(readScaleFromTransform(img)).toBeCloseTo(2, 2);

    act(() => {
      dispatchTouchEvent(stage, 'touchend', [{ identifier: 1, clientX: 50, clientY: 200 }]);
    });
    act(() => {
      dispatchTouchEvent(stage, 'touchmove', [{ identifier: 1, clientX: 90, clientY: 230 }]);
    });
    expect(readTranslateFromTransform(img)).toEqual({ x: 40, y: 30 });

    act(() => {
      dispatchTouchEvent(stage, 'touchend', []);
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('支持纯 PointerEvent 多指触控捏合兜底与移动端双击图片放大还原', () => {
    render(<ImageLightbox src={SAMPLE_IMG_A} label="touch-pointer.png" onClose={() => undefined} />);
    const stage = screen.getByTestId('lightbox-stage');
    const img = screen.getByTestId('lightbox-image');

    // 纯 PointerEvent 双指捏合（初始间距 100 -> 200）
    act(() => {
      dispatchPointerEvent(stage, 'pointerdown', { pointerId: 11, pointerType: 'touch', clientX: 100, clientY: 100 });
      dispatchPointerEvent(stage, 'pointerdown', { pointerId: 12, pointerType: 'touch', clientX: 200, clientY: 100 });
      dispatchPointerEvent(stage, 'pointermove', { pointerId: 11, pointerType: 'touch', clientX: 50, clientY: 100 });
      dispatchPointerEvent(stage, 'pointermove', { pointerId: 12, pointerType: 'touch', clientX: 250, clientY: 100 });
    });
    expect(readScaleFromTransform(img)).toBeCloseTo(2, 2);

    act(() => {
      dispatchPointerEvent(stage, 'pointerup', { pointerId: 11, pointerType: 'touch', clientX: 50, clientY: 100 });
      dispatchPointerEvent(stage, 'pointerup', { pointerId: 12, pointerType: 'touch', clientX: 250, clientY: 100 });
    });

    // 重置后通过两次快速单指点击图片触发移动端双击放大
    fireEvent.click(screen.getByTestId('lightbox-zoom-reset'));
    expect(readScaleFromTransform(img)).toBe(1);

    act(() => {
      dispatchTouchEvent(img, 'touchstart', [{ identifier: 1, clientX: 150, clientY: 150 }]);
      dispatchTouchEvent(img, 'touchend', []);
      dispatchTouchEvent(img, 'touchstart', [{ identifier: 2, clientX: 152, clientY: 151 }]);
      dispatchTouchEvent(img, 'touchend', []);
    });
    expect(readScaleFromTransform(img)).toBeCloseTo(IMAGE_ZOOM_DOUBLE_TAP, 2);
  });

  it('多图会话消息点击任意缩略图打开画廊，支持左右按钮、方向键与移动端左右滑动切图', () => {
    act(() => {
      applyHostMessage({ type: 'imageData', payload: { attachmentId: 'att-1', dataUrl: SAMPLE_IMG_A } });
      applyHostMessage({ type: 'imageData', payload: { attachmentId: 'att-2', dataUrl: SAMPLE_IMG_B } });
    });

    const userItem: Extract<Item, { kind: 'user' }> = {
      kind: 'user',
      id: 'u-gallery',
      text: '看看这两张图',
      images: [
        { attachmentId: 'att-1', name: 'first.png', mediaType: 'image/png' },
        { attachmentId: 'att-2', name: 'second.png', mediaType: 'image/png' },
      ],
    };

    render(<ItemView item={userItem} />);

    fireEvent.click(screen.getByRole('button', { name: '查看 first.png' }));
    expect(screen.getByTestId('lightbox-counter').textContent).toBe('1 / 2');
    expect((screen.getByTestId('lightbox-image') as HTMLImageElement).getAttribute('src')).toBe(SAMPLE_IMG_A);

    // 放大第一张后切到第二张应自动重置缩放
    fireEvent.click(screen.getByTestId('lightbox-zoom-in'));
    expect(screen.getByTestId('lightbox-zoom-reset').textContent).toBe('125%');

    fireEvent.click(screen.getByTestId('lightbox-next'));
    expect(screen.getByTestId('lightbox-counter').textContent).toBe('2 / 2');
    expect((screen.getByTestId('lightbox-image') as HTMLImageElement).getAttribute('src')).toBe(SAMPLE_IMG_B);
    expect(screen.getByTestId('lightbox-zoom-reset').textContent).toBe('100%');

    // 移动端向右滑切回上一张
    const stage = screen.getByTestId('lightbox-stage');
    act(() => {
      dispatchTouchEvent(stage, 'touchstart', [{ identifier: 1, clientX: 80, clientY: 200 }]);
      dispatchTouchEvent(stage, 'touchmove', [{ identifier: 1, clientX: 180, clientY: 205 }]);
      dispatchTouchEvent(stage, 'touchend', []);
    });
    expect(screen.getByTestId('lightbox-counter').textContent).toBe('1 / 2');

    // 键盘右键切到下一张
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(screen.getByTestId('lightbox-counter').textContent).toBe('2 / 2');
  });
});

describe('Mermaid 放大预览弹窗支持滚轮与双指缩放', () => {
  it('桌面端滚轮与移动端双指捏合均可缩放 Mermaid 预览图', async () => {
    vi.useFakeTimers();
    try {
      setMermaidRendererForTests(async () =>
        normalizeMermaidSvg('<svg viewBox="0 0 600 300"><rect width="600" height="300"/></svg>'),
      );

      render(<Markdown text={'```mermaid\nflowchart LR\n  A --> B\n```'} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(260);
      });

      fireEvent.click(screen.getByTestId('mermaid-expand'));
      const viewport = screen.getByTestId('mermaid-preview-viewport');
      expect(screen.getByTestId('mermaid-zoom-reset').textContent).toBe('100%');

      // 滚轮向上放大
      const wheelIn = new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true });
      act(() => {
        viewport.dispatchEvent(wheelIn);
      });
      expect(wheelIn.defaultPrevented).toBe(true);
      expect(parseInt(screen.getByTestId('mermaid-zoom-reset').textContent ?? '100', 10)).toBeGreaterThan(100);

      // 重置后双指张开放大至 200%
      fireEvent.click(screen.getByTestId('mermaid-zoom-reset'));
      expect(screen.getByTestId('mermaid-zoom-reset').textContent).toBe('100%');

      act(() => {
        dispatchTouchEvent(viewport, 'touchstart', [
          { identifier: 1, clientX: 100, clientY: 100 },
          { identifier: 2, clientX: 200, clientY: 100 },
        ]);
        dispatchTouchEvent(viewport, 'touchmove', [
          { identifier: 1, clientX: 50, clientY: 100 },
          { identifier: 2, clientX: 250, clientY: 100 },
        ]);
        dispatchTouchEvent(viewport, 'touchend', []);
      });
      expect(screen.getByTestId('mermaid-zoom-reset').textContent).toBe('200%');
    } finally {
      vi.useRealTimers();
    }
  });
});
