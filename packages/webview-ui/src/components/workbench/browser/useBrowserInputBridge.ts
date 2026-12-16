/**
 * 浏览器远程画面键鼠/滚轮/剪贴板与拾取交互桥接 Hook：
 * 统一坐标缩放映射、rAF 滚轮节流、`onPaste` 零权限粘贴、快捷键转发与标注/检查模式右键取消逻辑。
 */
import {
  useEffect,
  useRef,
  type ClipboardEvent,
  type KeyboardEvent,
  type MouseEvent,
  type MutableRefObject,
  type WheelEvent,
} from 'react';
import type { BrowserDomElement, BrowserState } from '@harness-deck/shared';
import { postToHost } from '../../../vscode.ts';

function keyModifiers(e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): number {
  return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
}

function mouseButtonFromEvent(button: number): 'left' | 'middle' | 'right' {
  if (button === 1) return 'middle';
  if (button === 2) return 'right';
  return 'left';
}

export interface UseBrowserInputBridgeOptions {
  readonly browser: BrowserState;
  readonly remoteReadOnly: boolean;
  readonly imgRef: MutableRefObject<HTMLImageElement | null>;
  readonly viewportBoxRef: MutableRefObject<HTMLDivElement | null>;
  readonly findInputRef: MutableRefObject<HTMLInputElement | null>;
  readonly pickingMode: boolean;
  readonly inspectMode: boolean;
  readonly annotateMode: boolean;
  readonly hasLockedSelection: boolean;
  readonly findOpen: boolean;
  readonly hasActiveSelection: boolean;
  readonly selectedElement: BrowserDomElement | undefined;
  readonly pendingAnnotateMultiRef: MutableRefObject<boolean>;
  readonly contextCoordsRef: MutableRefObject<{ readonly x: number; readonly y: number } | undefined>;
  readonly onSetInspectMode: (next: boolean) => void;
  readonly onSetHoveredElement: (el: BrowserDomElement | undefined) => void;
  readonly onSetOverlaysStale: (stale: boolean) => void;
  readonly onToggleDevtools: () => void;
  readonly onOpenFindBar: () => void;
  readonly onCloseFindBar: (notifyHost?: boolean) => void;
  readonly onCancelPageSelections: (options?: {
    readonly clearAnnotations?: boolean;
    readonly notifyHost?: boolean;
  }) => void;
}

export function useBrowserInputBridge(options: UseBrowserInputBridgeOptions) {
  const {
    browser,
    remoteReadOnly,
    imgRef,
    viewportBoxRef,
    findInputRef,
    pickingMode,
    inspectMode,
    annotateMode,
    hasLockedSelection,
    findOpen,
    hasActiveSelection,
    selectedElement,
    pendingAnnotateMultiRef,
    contextCoordsRef,
    onSetInspectMode,
    onSetHoveredElement,
    onSetOverlaysStale,
    onToggleDevtools,
    onOpenFindBar,
    onCloseFindBar,
    onCancelPageSelections,
  } = options;

  const suppressContextMenuRef = useRef(false);
  const lastMoveSentRef = useRef(0);
  const lastInspectSentRef = useRef(0);
  const wheelPendingRef = useRef<
    { x: number; y: number; deltaX: number; deltaY: number; modifiers: number } | undefined
  >(undefined);
  const wheelRafRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    return () => {
      if (wheelRafRef.current !== undefined && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(wheelRafRef.current);
        wheelRafRef.current = undefined;
      }
      wheelPendingRef.current = undefined;
    };
  }, []);

  const mapPointerCoords = (
    clientX: number,
    clientY: number,
  ): { readonly x: number; readonly y: number } | undefined => {
    const img = imgRef.current;
    if (!img) return undefined;
    const rect = img.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return undefined;
    const scaleX = browser.viewportWidth / rect.width;
    const scaleY = browser.viewportHeight / rect.height;
    return {
      x: Math.max(0, Math.min(browser.viewportWidth, Math.round((clientX - rect.left) * scaleX))),
      y: Math.max(0, Math.min(browser.viewportHeight, Math.round((clientY - rect.top) * scaleY))),
    };
  };

  const handleMouseMove = (event: MouseEvent<HTMLImageElement>) => {
    if (remoteReadOnly || browser.status !== 'running') return;
    const coords = mapPointerCoords(event.clientX, event.clientY);
    if (!coords) return;
    const now = Date.now();
    if (pickingMode) {
      if (now - lastInspectSentRef.current < 55) return;
      lastInspectSentRef.current = now;
      postToHost({
        type: 'browserInspectAt',
        payload: { x: coords.x, y: coords.y, select: false },
      });
      return;
    }
    const minMoveInterval = (event.buttons & 1) !== 0 ? 16 : 24;
    if (now - lastMoveSentRef.current < minMoveInterval) return;
    lastMoveSentRef.current = now;
    postToHost({
      type: 'browserMouse',
      payload: {
        action: 'move',
        x: coords.x,
        y: coords.y,
        button: (event.buttons & 1) !== 0 ? 'left' : 'none',
        ...(event.buttons ? { buttons: event.buttons } : {}),
        modifiers: keyModifiers(event),
      },
    });
  };

  const handleMouseDown = (event: MouseEvent<HTMLImageElement>) => {
    if (remoteReadOnly || browser.status !== 'running') return;
    if (event.button === 2) {
      if (annotateMode || hasLockedSelection) {
        // 选中元素模式下右键：取消勾选并退出选中模式，同时抑制本次右键触发原生上下文菜单
        event.preventDefault();
        suppressContextMenuRef.current = true;
        pendingAnnotateMultiRef.current = false;
        onCancelPageSelections({ clearAnnotations: true, notifyHost: true });
        return;
      }
      // 普通浏览时右键留给内置 ContextMenu（复制/剪切/粘贴/全选/检查元素），不破坏当前文字选区
      contextCoordsRef.current = mapPointerCoords(event.clientX, event.clientY);
      return;
    }
    event.preventDefault();
    suppressContextMenuRef.current = false;
    const coords = mapPointerCoords(event.clientX, event.clientY);
    if (!coords) return;
    if (annotateMode) {
      pendingAnnotateMultiRef.current = event.ctrlKey || event.metaKey;
      postToHost({
        type: 'browserInspectAt',
        payload: { x: coords.x, y: coords.y, select: true, intent: 'annotate' },
      });
      return;
    }
    if (inspectMode) {
      if (hasLockedSelection) return;
      onSetInspectMode(false);
      onSetHoveredElement(undefined);
      postToHost({
        type: 'browserInspectAt',
        payload: { x: coords.x, y: coords.y, select: true },
      });
      return;
    }
    viewportBoxRef.current?.focus();
    postToHost({
      type: 'browserMouse',
      payload: {
        action: 'down',
        x: coords.x,
        y: coords.y,
        button: mouseButtonFromEvent(event.button),
        ...(event.buttons ? { buttons: event.buttons } : {}),
        clickCount: Math.max(1, Math.min(3, event.detail || 1)),
        modifiers: keyModifiers(event),
      },
    });
  };

  const handleMouseUp = (event: MouseEvent<HTMLImageElement>) => {
    if (remoteReadOnly || browser.status !== 'running' || pickingMode) return;
    if (event.button === 2) return;
    event.preventDefault();
    const coords = mapPointerCoords(event.clientX, event.clientY);
    if (!coords) return;
    postToHost({
      type: 'browserMouse',
      payload: {
        action: 'up',
        x: coords.x,
        y: coords.y,
        button: mouseButtonFromEvent(event.button),
        ...(event.buttons ? { buttons: event.buttons } : {}),
        clickCount: Math.max(1, Math.min(3, event.detail || 1)),
        modifiers: keyModifiers(event),
      },
    });
  };

  const flushWheel = () => {
    wheelRafRef.current = undefined;
    const pending = wheelPendingRef.current;
    wheelPendingRef.current = undefined;
    if (!pending) return;
    postToHost({
      type: 'browserMouse',
      payload: {
        action: 'wheel',
        x: pending.x,
        y: pending.y,
        deltaX: Math.max(-5_000, Math.min(5_000, Math.round(pending.deltaX))),
        deltaY: Math.max(-5_000, Math.min(5_000, Math.round(pending.deltaY))),
        modifiers: pending.modifiers,
      },
    });
  };

  const handleWheel = (event: WheelEvent<HTMLImageElement>) => {
    if (remoteReadOnly || browser.status !== 'running') return;
    const coords = mapPointerCoords(event.clientX, event.clientY);
    if (!coords) return;
    onSetOverlaysStale(true);
    const modifiers = keyModifiers(event);
    const pending = wheelPendingRef.current;
    if (pending) {
      pending.x = coords.x;
      pending.y = coords.y;
      pending.deltaX += event.deltaX;
      pending.deltaY += event.deltaY;
      pending.modifiers = modifiers;
    } else {
      wheelPendingRef.current = {
        x: coords.x,
        y: coords.y,
        deltaX: event.deltaX,
        deltaY: event.deltaY,
        modifiers,
      };
    }
    if (wheelRafRef.current === undefined) {
      if (typeof requestAnimationFrame === 'function') {
        wheelRafRef.current = requestAnimationFrame(flushWheel);
      } else {
        flushWheel();
      }
    }
  };

  const handleContextMenu = (event: MouseEvent<HTMLImageElement>) => {
    if (suppressContextMenuRef.current || annotateMode || hasLockedSelection) {
      event.preventDefault();
      suppressContextMenuRef.current = false;
      if (annotateMode || hasLockedSelection) {
        pendingAnnotateMultiRef.current = false;
        onCancelPageSelections({ clearAnnotations: true, notifyHost: true });
      }
      return;
    }
    contextCoordsRef.current = mapPointerCoords(event.clientX, event.clientY);
  };

  const triggerPasteFromMenu = () => {
    if (remoteReadOnly || browser.status !== 'running') return;
    const reader = navigator.clipboard?.readText;
    if (typeof reader === 'function') {
      void reader
        .call(navigator.clipboard)
        .then((text) => {
          postToHost({ type: 'browserClipboard', payload: text ? { action: 'paste', text } : { action: 'paste' } });
        })
        .catch(() => {
          postToHost({ type: 'browserClipboard', payload: { action: 'paste' } });
        });
      return;
    }
    postToHost({ type: 'browserClipboard', payload: { action: 'paste' } });
  };

  const handlePaste = (event: ClipboardEvent<HTMLDivElement>) => {
    if (remoteReadOnly || browser.status !== 'running') return;
    event.preventDefault();
    const text = event.clipboardData?.getData('text/plain') ?? '';
    postToHost({
      type: 'browserClipboard',
      payload: text ? { action: 'paste', text } : { action: 'paste' },
    });
  };

  const handleCopy = (event: ClipboardEvent<HTMLDivElement>) => {
    if (remoteReadOnly || browser.status !== 'running') return;
    event.preventDefault();
    postToHost({ type: 'browserClipboard', payload: { action: 'copy' } });
  };

  const handleCut = (event: ClipboardEvent<HTMLDivElement>) => {
    if (remoteReadOnly || browser.status !== 'running') return;
    event.preventDefault();
    postToHost({ type: 'browserClipboard', payload: { action: 'cut' } });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (remoteReadOnly || browser.status !== 'running') return;
    if (event.key === 'Shift' || event.key === 'Control' || event.key === 'Alt' || event.key === 'Meta') return;
    const isAccel = (event.ctrlKey || event.metaKey) && !event.altKey;
    const lowerKey = event.key.toLowerCase();
    if (
      event.key === 'F12' ||
      (lowerKey === 'i' && ((event.metaKey && event.altKey) || (event.ctrlKey && event.shiftKey)))
    ) {
      event.preventDefault();
      onToggleDevtools();
      return;
    }
    if (event.key === 'Escape') {
      if (findOpen) {
        event.preventDefault();
        onCloseFindBar(true);
        return;
      }
      if (!pickingMode && (hasActiveSelection || selectedElement)) {
        event.preventDefault();
        onCancelPageSelections({ clearAnnotations: true, notifyHost: true });
        return;
      }
    }
    if (isAccel && !event.shiftKey) {
      if (lowerKey === 'f') {
        event.preventDefault();
        onOpenFindBar();
        queueMicrotask(() => {
          findInputRef.current?.focus();
          findInputRef.current?.select();
        });
        return;
      }
      if (lowerKey === 'r') {
        onCancelPageSelections({ clearAnnotations: true, notifyHost: true });
        onCloseFindBar(false);
      }
      if (lowerKey === 'c') {
        event.preventDefault();
        postToHost({ type: 'browserClipboard', payload: { action: 'copy' } });
        return;
      }
      if (lowerKey === 'x') {
        event.preventDefault();
        postToHost({ type: 'browserClipboard', payload: { action: 'cut' } });
        return;
      }
      if (lowerKey === 'a') {
        event.preventDefault();
        postToHost({ type: 'browserClipboard', payload: { action: 'selectAll' } });
        return;
      }
      if (lowerKey === 'v') {
        // 不拦截默认行为，让浏览器触发原生 onPaste 以零权限读取 clipboardData
        return;
      }
    }
    event.preventDefault();
    postToHost({
      type: 'browserKey',
      payload: {
        action: 'down',
        key: event.key,
        code: event.code,
        modifiers: keyModifiers(event),
      },
    });
  };

  const handleKeyUp = (event: KeyboardEvent<HTMLDivElement>) => {
    if (remoteReadOnly || browser.status !== 'running') return;
    if (event.key === 'Shift' || event.key === 'Control' || event.key === 'Alt' || event.key === 'Meta') return;
    const isAccel = (event.ctrlKey || event.metaKey) && !event.altKey;
    const lowerKey = event.key.toLowerCase();
    if (isAccel && !event.shiftKey && (lowerKey === 'c' || lowerKey === 'x' || lowerKey === 'v' || lowerKey === 'a')) {
      return;
    }
    event.preventDefault();
    postToHost({
      type: 'browserKey',
      payload: {
        action: 'up',
        key: event.key,
        code: event.code,
        modifiers: keyModifiers(event),
      },
    });
  };

  return {
    handleMouseMove,
    handleMouseDown,
    handleMouseUp,
    handleWheel,
    handleContextMenu,
    triggerPasteFromMenu,
    handlePaste,
    handleCopy,
    handleCut,
    handleKeyDown,
    handleKeyUp,
  };
}
