/**
 * 右侧栏「浏览器」标签页（BrowserView）：
 * - 基于宿主 CDP 真实 Chromium 实例渲染实时交互画面，零 X-Frame-Options / 跨域限制；
 * - 完整支持地址栏导航、前进/后退/刷新、鼠标点击/拖拽/滚轮、键盘输入、自适应/桌面/移动视口切换、控制台日志面板；
 * - 内置 AI MCP 连接控制面板：实时显示 `halo-browser` MCP 注入状态、CDP/MCP 端点、自定义路径或远程 CDP 附着，
 *   并在 AI 自动点击或操作页面时显示操作摘要与视口点击高亮环。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
  type WheelEvent,
} from 'react';
import type {
  BrowserDomElement,
  BrowserElementAnnotation,
  BrowserViewportPreset,
} from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { useT } from '../../i18n.ts';
import {
  browserAnnotationKey,
  browserElementToAnnotation,
  canonicalBrowserUrl,
  isAnnotatableBrowserUrl,
  MAX_BROWSER_ANNOTATIONS,
} from '../../lib/browserAnnotations.ts';
import { cn } from '../../lib/utils.ts';
import {
  addBrowserAnnotation,
  clearActiveBrowserSelection,
  clearBrowserAnnotationsForUrl,
  getLastBrowserFrame,
  pushLocalToast,
  setActiveBrowserSelection,
  subscribeBrowserClipboard,
  subscribeBrowserConsoleObject,
  subscribeBrowserFindInPage,
  subscribeBrowserFrame,
  subscribeBrowserInspect,
  subscribeBrowserNetworkBody,
  useView,
  type BrowserConsoleObjectEvent,
  type BrowserFindInPageEvent,
  type BrowserFrameEvent,
  type BrowserNetworkBodyEvent,
} from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import {
  AnnotateElementIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CloseIcon,
  ExternalLinkIcon,
  GlobeIcon,
  MonitorIcon,
  PlusIcon,
  RefreshIcon,
  ScalingIcon,
  SearchIcon,
  SmartphoneIcon,
  SparklesIcon,
  SquareCodeIcon,
  TabletIcon,
} from '../icons.tsx';
import {
  BrowserDevTools,
  type BrowserDevToolsDock,
  type BrowserDevToolsTab,
} from './BrowserDevTools.tsx';
import { ElementAnnotatePopover } from './ElementAnnotatePopover.tsx';

const EMPTY_ANNOTATIONS: readonly BrowserElementAnnotation[] = [];

function currentDeviceScaleFactor(): number {
  if (typeof window === 'undefined' || !Number.isFinite(window.devicePixelRatio)) return 1;
  return Math.round(Math.max(1, Math.min(2, window.devicePixelRatio)) * 100) / 100;
}

function keyModifiers(e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): number {
  return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
}

function mouseButtonFromEvent(button: number): 'left' | 'middle' | 'right' {
  if (button === 1) return 'middle';
  if (button === 2) return 'right';
  return 'left';
}

function frameToDataUri(frame: BrowserFrameEvent): string {
  return `data:image/${frame.format === 'png' ? 'png' : 'jpeg'};base64,${frame.data}`;
}

/** 计算元素高亮框在当前视口内的可见百分比区域，防止超高/跨屏元素溢出容器或裁掉顶部标签。 */
function computeOverlayBox(
  rect: BrowserDomElement['rect'],
  viewportWidth: number,
  viewportHeight: number,
): {
  readonly leftPct: number;
  readonly topPct: number;
  readonly widthPct: number;
  readonly heightPct: number;
  readonly badgeInside: boolean;
} | undefined {
  const vw = Math.max(1, viewportWidth);
  const vh = Math.max(1, viewportHeight);
  const left = Math.max(0, Math.min(vw, rect.x));
  const top = Math.max(0, Math.min(vh, rect.y));
  const right = Math.max(left, Math.min(vw, rect.x + rect.width));
  const bottom = Math.max(top, Math.min(vh, rect.y + rect.height));
  if (right - left <= 0 || bottom - top <= 0) return undefined;
  const leftPct = (left / vw) * 100;
  const topPct = (top / vh) * 100;
  const widthPct = Math.max(0.5, Math.min(100 - leftPct, ((right - left) / vw) * 100));
  const heightPct = Math.max(0.5, Math.min(100 - topPct, ((bottom - top) / vh) * 100));
  return { leftPct, topPct, widthPct, heightPct, badgeInside: topPct < 5 };
}

export default function BrowserView() {
  const t = useT();
  const browser = useView((s) => s.browser);
  const activeBrowserSelection = useView((s) => s.activeBrowserSelection);
  const activeBrowserSelectionExcludedKey = useView((s) => s.activeBrowserSelectionExcludedKey);
  const currentTabAnnotations = useView(
    (s) => s.browserAnnotationsByTab[s.tabs.active || '__default__'] ?? EMPTY_ANNOTATIONS,
  );
  const remoteReadOnly = useView((s) => s.clientSurface === 'mobile-web' && s.clientScope === 'read-only');
  const prevActiveBrowserSelectionRef = useRef(activeBrowserSelection);

  const [urlInput, setUrlInput] = useState(browser.url === 'about:blank' ? '' : browser.url);
  const latestFrameRef = useRef<BrowserFrameEvent | undefined>(getLastBrowserFrame());
  const [hasFrame, setHasFrame] = useState<boolean>(() => Boolean(latestFrameRef.current));
  const lastAppliedSrcRef = useRef<string>('');
  const frameDecodeSeqRef = useRef(0);
  const [devtoolsOpen, setDevtoolsOpen] = useState(false);
  const [devtoolsTab, setDevtoolsTab] = useState<BrowserDevToolsTab>('console');
  const [devtoolsDock, setDevtoolsDock] = useState<BrowserDevToolsDock>('bottom');
  const [devtoolsBottomHeight, setDevtoolsBottomHeight] = useState(300);
  const [devtoolsSideWidth, setDevtoolsSideWidth] = useState(340);
  const [inspectMode, setInspectMode] = useState(false);
  const [annotateMode, setAnnotateMode] = useState(false);
  const [hoveredElement, setHoveredElement] = useState<BrowserDomElement | undefined>();
  const [selectedElement, setSelectedElement] = useState<BrowserDomElement | undefined>();
  const [highlightSelected, setHighlightSelected] = useState(true);
  const [overlaysStale, setOverlaysStale] = useState(false);
  const [viewportPopoverOpen, setViewportPopoverOpen] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findCaseSensitive, setFindCaseSensitive] = useState(false);
  const [findResult, setFindResult] = useState<BrowserFindInPageEvent>({ query: '', activeIndex: 0, total: 0 });
  const browserRef = useRef(browser);
  browserRef.current = browser;
  const tRef = useRef(t);
  tRef.current = t;
  const [networkBodies, setNetworkBodies] = useState<Record<string, BrowserNetworkBodyEvent>>({});
  const [consoleObjects, setConsoleObjects] = useState<Record<string, BrowserConsoleObjectEvent>>({});
  const consoleObjectReqSeqRef = useRef(0);
  const requestedConsoleObjectsRef = useRef<Set<string>>(new Set());
  const [pulseVisible, setPulseVisible] = useState(false);

  const errorCount = browser.consoleLogs.filter((entry) => entry.level === 'error').length;
  const isRunning = browser.status === 'running';
  const isStarting = browser.status === 'starting';
  const hasRealUrl = Boolean(browser.url) && browser.url !== 'about:blank';
  const hasOpenPage = isStarting || (isRunning && hasRealUrl);

  const currentPageAnnotations = useMemo(() => {
    if (!isRunning || !hasRealUrl) return EMPTY_ANNOTATIONS;
    const currentCanon = canonicalBrowserUrl(browser.url);
    return currentTabAnnotations.filter((ann) => canonicalBrowserUrl(ann.url) === currentCanon);
  }, [isRunning, hasRealUrl, browser.url, currentTabAnnotations]);

  const lockedAnnotation = currentPageAnnotations[0];
  const hasLockedSelection = Boolean(lockedAnnotation);
  const hasLockedSelectionRef = useRef(hasLockedSelection);
  hasLockedSelectionRef.current = hasLockedSelection;

  const viewportBoxRef = useRef<HTMLDivElement>(null);
  const bodyContainerRef = useRef<HTMLDivElement>(null);
  const urlInputRef = useRef<HTMLInputElement>(null);
  const homeUrlInputRef = useRef<HTMLInputElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const contextCoordsRef = useRef<{ readonly x: number; readonly y: number } | undefined>(undefined);
  const lastMoveSentRef = useRef(0);
  const lastInspectSentRef = useRef(0);
  const wheelPendingRef = useRef<
    { x: number; y: number; deltaX: number; deltaY: number; modifiers: number } | undefined
  >(undefined);
  const wheelRafRef = useRef<number | undefined>(undefined);
  const resizeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const urlFocusedRef = useRef(false);
  const lastDprRef = useRef(currentDeviceScaleFactor());
  const prevPageGenerationRef = useRef(browser.pageGeneration);
  const prevCanonicalUrlRef = useRef(browser.url && browser.url !== 'about:blank' ? canonicalBrowserUrl(browser.url) : '');
  const prevViewportDimRef = useRef(`${browser.viewportWidth}x${browser.viewportHeight}:${browser.viewportPreset}`);
  const prevOverlayCountRef = useRef(0);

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

  const prevSyncedBrowserUrlRef = useRef(browser.url);
  useEffect(() => {
    if (prevSyncedBrowserUrlRef.current === browser.url) return;
    prevSyncedBrowserUrlRef.current = browser.url;
    if (!urlFocusedRef.current) {
      setUrlInput(browser.url === 'about:blank' ? '' : browser.url);
    }
  }, [browser.url]);

  useEffect(() => {
    postToHost({ type: 'browserRequestFrame', payload: {} });
    const unsubFrame = subscribeBrowserFrame((nextFrame) => {
      latestFrameRef.current = nextFrame;
      const el = imgRef.current;
      if (el) {
        // 直接更新 DOM 图像源，绕过 React 整树重渲染以消除高帧率下的主线程卡顿
        applyFrameToImg(el, nextFrame);
      } else {
        setHasFrame(true);
      }
    });
    const unsubInspect = subscribeBrowserInspect((event) => {
      if (event.mode === 'hover') {
        setHoveredElement(event.element);
        return;
      }
      const curBrowser = browserRef.current;
      if (event.mode === 'annotate') {
        setHoveredElement(undefined);
        // 已选中元素期间锁定，不允许继续选中其他元素，必须先退出当前选中
        if (hasLockedSelectionRef.current) {
          setAnnotateMode(false);
          return;
        }
        if (event.element) {
          const annotation = browserElementToAnnotation({
            element: event.element,
            pageUrl: curBrowser.url,
            pageTitle: curBrowser.title,
            viewport: { width: curBrowser.viewportWidth, height: curBrowser.viewportHeight },
          });
          const res = addBrowserAnnotation(annotation, {
            focusComposer: true,
            switchToSessions: true,
          });
          if (res.limitReached) {
            pushLocalToast('info', tRef.current('browserAnnotations.limit', MAX_BROWSER_ANNOTATIONS));
          } else {
            setOverlaysStale(false);
            setAnnotateMode(false);
          }
        }
        return;
      }
      setSelectedElement(event.element);
      setHoveredElement(undefined);
      if (event.element) {
        setHighlightSelected(true);
        setOverlaysStale(false);
        setDevtoolsOpen(true);
        setDevtoolsTab('elements');
        if (!event.implicit) {
          setActiveBrowserSelection(
            browserElementToAnnotation({
              element: event.element,
              pageUrl: curBrowser.url,
              pageTitle: curBrowser.title,
              viewport: { width: curBrowser.viewportWidth, height: curBrowser.viewportHeight },
            }),
          );
        }
      }
    });
    const unsubNetBody = subscribeBrowserNetworkBody((event) => {
      setNetworkBodies((prev) => ({ ...prev, [event.requestId]: event }));
    });
    const unsubConsoleObj = subscribeBrowserConsoleObject((event) => {
      setConsoleObjects((prev) => ({ ...prev, [event.objectId]: event }));
    });
    const unsubClipboard = subscribeBrowserClipboard((text) => {
      if (text) {
        void navigator.clipboard?.writeText(text).catch(() => undefined);
      }
    });
    const unsubFind = subscribeBrowserFindInPage((event) => {
      setFindResult(event);
    });
    return () => {
      unsubFrame();
      unsubInspect();
      unsubNetBody();
      unsubConsoleObj();
      unsubClipboard();
      unsubFind();
      if (wheelRafRef.current !== undefined && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(wheelRafRef.current);
        wheelRafRef.current = undefined;
      }
      wheelPendingRef.current = undefined;
    };
  }, [applyFrameToImg]);

  const closeFindBar = useCallback((notifyHost = true) => {
    setFindOpen(false);
    setFindQuery('');
    setFindResult({ query: '', activeIndex: 0, total: 0 });
    if (notifyHost && browserRef.current.status === 'running') {
      postToHost({ type: 'browserFindInPage', payload: { query: '', clear: true } });
    }
  }, []);

  const cancelPageSelections = useCallback(
    (options?: { readonly clearAnnotations?: boolean; readonly notifyHost?: boolean }) => {
      setAnnotateMode(false);
      setInspectMode(false);
      setHoveredElement(undefined);
      setSelectedElement(undefined);
      setHighlightSelected(false);
      setOverlaysStale(false);
      if (options?.clearAnnotations) {
        clearBrowserAnnotationsForUrl(browserRef.current.url);
      }
      clearActiveBrowserSelection(Boolean(options?.notifyHost));
    },
    [],
  );

  // 浏览器停止或异常时退出拾取/查找并清空所有选中动效边框
  useEffect(() => {
    if (browser.status !== 'running') {
      setInspectMode(false);
      setAnnotateMode(false);
      setHoveredElement(undefined);
      setSelectedElement(undefined);
      setOverlaysStale(false);
      setFindOpen(false);
      setFindQuery('');
      setFindResult({ query: '', activeIndex: 0, total: 0 });
      setConsoleObjects({});
      requestedConsoleObjectsRef.current.clear();
      if (browser.status === 'stopped' || browser.status === 'error') {
        latestFrameRef.current = undefined;
        lastAppliedSrcRef.current = '';
        setHasFrame(false);
      }
    }
  }, [browser.status]);

  // 页面刷新（pageGeneration 变更）或 URL 跳转时自动取消选中、退出标注模式并移除所有动效边框
  useEffect(() => {
    const nextGen = browser.pageGeneration;
    const nextCanonical =
      browser.url && browser.url !== 'about:blank' ? canonicalBrowserUrl(browser.url) : '';
    const prevGen = prevPageGenerationRef.current ?? 0;
    const genChanged = nextGen !== undefined && nextGen !== prevGen;
    const urlChanged =
      Boolean(prevCanonicalUrlRef.current) &&
      Boolean(nextCanonical) &&
      nextCanonical !== prevCanonicalUrlRef.current;
    prevPageGenerationRef.current = nextGen;
    prevCanonicalUrlRef.current = nextCanonical;
    if (genChanged || urlChanged) {
      setAnnotateMode(false);
      setInspectMode(false);
      setHoveredElement(undefined);
      setSelectedElement(undefined);
      setHighlightSelected(false);
      setOverlaysStale(false);
      setFindOpen(false);
      setFindQuery('');
      setFindResult({ query: '', activeIndex: 0, total: 0 });
    }
  }, [browser.pageGeneration, browser.url]);

  // 视口尺寸或预设变化后清理过期坐标的选中边框，防止错位漂移
  useEffect(() => {
    const key = `${browser.viewportWidth}x${browser.viewportHeight}:${browser.viewportPreset}`;
    if (key !== prevViewportDimRef.current) {
      prevViewportDimRef.current = key;
      setHoveredElement(undefined);
      setOverlaysStale(true);
    }
  }, [browser.viewportWidth, browser.viewportHeight, browser.viewportPreset]);

  useEffect(() => {
    if (browser.consoleLogs.length === 0) {
      setConsoleObjects({});
      requestedConsoleObjectsRef.current.clear();
    }
  }, [browser.consoleLogs.length]);

  // 切换到 Elements 标签（非拾取态）且尚无选中元素时自动拉取 body DOM 树
  useEffect(() => {
    if (
      browser.status === 'running' &&
      !browser.loading &&
      !remoteReadOnly &&
      devtoolsOpen &&
      devtoolsTab === 'elements' &&
      !inspectMode &&
      !annotateMode &&
      !selectedElement
    ) {
      postToHost({ type: 'browserSelectElement', payload: { selector: 'body', implicit: true } });
    }
  }, [
    browser.status,
    browser.loading,
    remoteReadOnly,
    devtoolsOpen,
    devtoolsTab,
    inspectMode,
    annotateMode,
    selectedElement,
  ]);

  // 用户在输入框主动清除当前浏览器选中区块芯片时，同步收起视口高亮
  useEffect(() => {
    if (prevActiveBrowserSelectionRef.current !== undefined && activeBrowserSelection === undefined) {
      setHighlightSelected(false);
    }
    prevActiveBrowserSelectionRef.current = activeBrowserSelection;
  }, [activeBrowserSelection]);

  // 浏览器停止或异常退出时清空旧元素快照
  useEffect(() => {
    if (browser.status === 'stopped' || browser.status === 'error') {
      setSelectedElement(undefined);
    }
  }, [browser.status]);

  const requestConsoleObject = (objectId: string) => {
    if (consoleObjects[objectId] || requestedConsoleObjectsRef.current.has(objectId)) return;
    requestedConsoleObjectsRef.current.add(objectId);
    const requestId = `obj-${++consoleObjectReqSeqRef.current}`;
    postToHost({ type: 'browserGetConsoleObject', payload: { requestId, objectId } });
  };

  const pickingMode = (inspectMode || annotateMode) && !hasLockedSelection;

  // 拾取模式或已锁定选中态按 Escape 立即退出/取消选中（不触发会话中断或其他全局 Esc 行为）
  useEffect(() => {
    if (!pickingMode && !hasLockedSelection) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || findOpen || event.isComposing || event.defaultPrevented) return;
      if (
        document.querySelector(
          '[data-slot="dialog-content"], [role="menu"], [data-slot="popover-content"], [role="listbox"]',
        )
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (pickingMode) {
        setInspectMode(false);
        setAnnotateMode(false);
        setHoveredElement(undefined);
      } else if (hasLockedSelection) {
        cancelPageSelections({ clearAnnotations: true, notifyHost: true });
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [pickingMode, hasLockedSelection, findOpen, cancelPageSelections]);

  const toggleInspectMode = () => {
    if (remoteReadOnly || browser.status !== 'running' || hasLockedSelection) return;
    setAnnotateMode(false);
    setInspectMode((prev) => {
      const next = !prev;
      if (next) {
        setDevtoolsOpen(true);
        setDevtoolsTab('elements');
      } else {
        setHoveredElement(undefined);
      }
      return next;
    });
  };

  const canAnnotate =
    !remoteReadOnly && browser.status === 'running' && isAnnotatableBrowserUrl(browser.url);

  const toggleAnnotateMode = () => {
    if (hasLockedSelection) {
      cancelPageSelections({ clearAnnotations: true, notifyHost: true });
      return;
    }
    if (!canAnnotate && !annotateMode) return;
    setInspectMode(false);
    setAnnotateMode((prev) => {
      const next = !prev;
      if (!next) {
        setHoveredElement(undefined);
      }
      return next;
    });
  };

  const pinSelectedElementToComposer = () => {
    if (!selectedElement || remoteReadOnly || hasLockedSelection) return;
    const annotation = browserElementToAnnotation({
      element: selectedElement,
      pageUrl: browser.url,
      pageTitle: browser.title,
      viewport: { width: browser.viewportWidth, height: browser.viewportHeight },
    });
    const res = addBrowserAnnotation(annotation, {
      focusComposer: true,
      switchToSessions: true,
    });
    if (res.limitReached) {
      pushLocalToast('info', t('browserAnnotations.limit', MAX_BROWSER_ANNOTATIONS));
    }
  };

  const startDevtoolsResize = (event: MouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const startY = event.clientY;
    const isSide = devtoolsDock === 'left' || devtoolsDock === 'right';
    const startSize = isSide ? devtoolsSideWidth : devtoolsBottomHeight;
    const containerRect = bodyContainerRef.current?.getBoundingClientRect();
    const maxSize = isSide
      ? Math.max(220, Math.floor((containerRect?.width ?? 600) * 0.65))
      : Math.max(160, Math.floor((containerRect?.height ?? 600) * 0.65));

    const onMove = (moveEvent: globalThis.MouseEvent) => {
      if (devtoolsDock === 'bottom') {
        const next = Math.max(140, Math.min(maxSize, Math.round(startSize + (startY - moveEvent.clientY))));
        setDevtoolsBottomHeight(next);
      } else if (devtoolsDock === 'right') {
        const next = Math.max(200, Math.min(maxSize, Math.round(startSize + (startX - moveEvent.clientX))));
        setDevtoolsSideWidth(next);
      } else {
        const next = Math.max(200, Math.min(maxSize, Math.round(startSize + (moveEvent.clientX - startX))));
        setDevtoolsSideWidth(next);
      }
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  // AI 点击动作在视口上展示短暂脉冲环
  useEffect(() => {
    if (!browser.lastAiAction || browser.lastAiAction.x === undefined || browser.lastAiAction.y === undefined) {
      return;
    }
    setPulseVisible(true);
    const timer = setTimeout(() => setPulseVisible(false), 1_800);
    return () => clearTimeout(timer);
  }, [browser.lastAiAction?.at]);

  // 自适应模式下跟随容器宽度、高度与屏幕 DPR 精确同步 Chromium 视口，消除非整数倍模糊缩放
  useEffect(() => {
    if (browser.status !== 'running' || browser.viewportPreset !== 'responsive') return;
    const el = viewportBoxRef.current;
    if (!el || typeof ResizeObserver !== 'function') return;

    const scheduleResize = () => {
      const rect = el.getBoundingClientRect();
      const w = Math.max(360, Math.min(2_560, Math.round(rect.width)));
      const h = Math.max(280, Math.min(2_000, Math.round(rect.height)));
      const dpr = currentDeviceScaleFactor();
      if (Math.abs(w - browser.viewportWidth) < 1 && Math.abs(h - browser.viewportHeight) < 1 && dpr === lastDprRef.current) {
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

    const ro = new ResizeObserver(scheduleResize);
    ro.observe(el);
    scheduleResize();
    return () => {
      ro.disconnect();
      if (resizeTimerRef.current) clearTimeout(resizeTimerRef.current);
    };
  }, [browser.status, browser.viewportPreset, browser.viewportWidth, browser.viewportHeight]);

  const computeInitialViewport = (): { readonly width: number; readonly height: number } => {
    const rect = viewportBoxRef.current?.getBoundingClientRect();
    if (rect && rect.width >= 320 && rect.height >= 240) {
      return { width: Math.round(rect.width), height: Math.round(rect.height) };
    }
    return { width: 1024, height: 720 };
  };

  const launchBrowser = (overrideUrl?: string) => {
    if (remoteReadOnly) return;
    const size = computeInitialViewport();
    const dpr = currentDeviceScaleFactor();
    lastDprRef.current = dpr;
    const target = (overrideUrl ?? urlInput).trim();
    postToHost({
      type: 'browserLaunch',
      payload: {
        ...(target ? { url: target } : {}),
        width: size.width,
        height: size.height,
        deviceScaleFactor: dpr,
      },
    });
  };

  const submitUrl = (overrideUrl?: string) => {
    if (remoteReadOnly) return;
    const trimmed = (overrideUrl ?? urlInput).trim();
    if (!trimmed) return;
    urlFocusedRef.current = false;
    urlInputRef.current?.blur();
    homeUrlInputRef.current?.blur();
    cancelPageSelections({ clearAnnotations: true, notifyHost: true });
    closeFindBar(false);
    if (browser.status === 'running' || browser.status === 'starting') {
      postToHost({ type: 'browserNavigate', payload: { url: trimmed } });
      return;
    }
    launchBrowser(trimmed);
  };

  const handleSubmitUrl = (event: FormEvent) => {
    event.preventDefault();
    submitUrl();
  };

  const selectViewportPreset = (preset: BrowserViewportPreset) => {
    setViewportPopoverOpen(false);
    cancelPageSelections({ clearAnnotations: true, notifyHost: true });
    const dpr = currentDeviceScaleFactor();
    lastDprRef.current = dpr;
    if (preset === 'desktop') {
      postToHost({ type: 'browserResize', payload: { width: 1280, height: 800, preset: 'desktop', deviceScaleFactor: dpr } });
    } else if (preset === 'tablet') {
      postToHost({ type: 'browserResize', payload: { width: 768, height: 1024, preset: 'tablet', deviceScaleFactor: dpr } });
    } else if (preset === 'mobile') {
      postToHost({ type: 'browserResize', payload: { width: 390, height: 844, preset: 'mobile', deviceScaleFactor: dpr } });
    } else {
      const size = computeInitialViewport();
      postToHost({
        type: 'browserResize',
        payload: { width: size.width, height: size.height, preset: 'responsive', deviceScaleFactor: dpr },
      });
    }
  };

  const runFindInPage = (query: string, caseSensitive: boolean, direction?: 'next' | 'prev') => {
    if (remoteReadOnly || browser.status !== 'running') return;
    if (!query) {
      setFindResult({ query: '', activeIndex: 0, total: 0 });
      postToHost({ type: 'browserFindInPage', payload: { query: '', clear: true } });
      return;
    }
    postToHost({
      type: 'browserFindInPage',
      payload: {
        query,
        caseSensitive,
        ...(direction ? { direction } : {}),
      },
    });
  };

  const toggleFindBar = () => {
    if (findOpen) {
      closeFindBar(true);
      return;
    }
    if (!isRunning || remoteReadOnly) return;
    setFindOpen(true);
    queueMicrotask(() => {
      findInputRef.current?.focus();
      findInputRef.current?.select();
    });
  };

  const mapPointerCoords = (clientX: number, clientY: number): { readonly x: number; readonly y: number } | undefined => {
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
      // 右键留给内置 ContextMenu（复制/剪切/粘贴/全选/检查元素），不破坏当前文字选区
      contextCoordsRef.current = mapPointerCoords(event.clientX, event.clientY);
      return;
    }
    event.preventDefault();
    const coords = mapPointerCoords(event.clientX, event.clientY);
    if (!coords) return;
    if (annotateMode) {
      if (hasLockedSelection) return;
      postToHost({
        type: 'browserInspectAt',
        payload: { x: coords.x, y: coords.y, select: true, intent: 'annotate' },
      });
      return;
    }
    if (inspectMode) {
      if (hasLockedSelection) return;
      setInspectMode(false);
      setHoveredElement(undefined);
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
    setOverlaysStale(true);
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
      setDevtoolsOpen((v) => !v);
      return;
    }
    if (event.key === 'Escape') {
      if (findOpen) {
        event.preventDefault();
        closeFindBar(true);
        return;
      }
      if (!pickingMode && (selectedOverlays.length > 0 || selectedElement)) {
        event.preventDefault();
        cancelPageSelections({ clearAnnotations: true, notifyHost: true });
        return;
      }
    }
    if (isAccel && !event.shiftKey) {
      if (lowerKey === 'f') {
        event.preventDefault();
        setFindOpen(true);
        queueMicrotask(() => {
          findInputRef.current?.focus();
          findInputRef.current?.select();
        });
        return;
      }
      if (lowerKey === 'r') {
        cancelPageSelections({ clearAnnotations: true, notifyHost: true });
        closeFindBar(false);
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

  // 当前页面持续生效的选中动效边框列表（与输入框引用芯片严格同步，单元素锁定）
  const selectedOverlays = useMemo(() => {
    if (!isRunning || !hasRealUrl || overlaysStale) return [];
    const currentCanon = canonicalBrowserUrl(browser.url);
    const list: {
      readonly id: string;
      readonly label: string;
      readonly rect: BrowserDomElement['rect'];
    }[] = [];
    const seenKeys = new Set<string>();
    for (const ann of currentPageAnnotations) {
      const key = browserAnnotationKey(ann);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      list.push({
        id: ann.id,
        label: ann.selector || ann.label || ann.tag,
        rect: ann.rect,
      });
    }
    if (
      activeBrowserSelection &&
      highlightSelected &&
      canonicalBrowserUrl(activeBrowserSelection.url) === currentCanon
    ) {
      const activeKey = browserAnnotationKey(activeBrowserSelection);
      if (activeKey !== activeBrowserSelectionExcludedKey && !seenKeys.has(activeKey)) {
        seenKeys.add(activeKey);
        list.push({
          id: activeBrowserSelection.id,
          label: activeBrowserSelection.selector || activeBrowserSelection.label || activeBrowserSelection.tag,
          rect: activeBrowserSelection.rect,
        });
      }
    }
    return list;
  }, [
    isRunning,
    hasRealUrl,
    overlaysStale,
    browser.url,
    currentPageAnnotations,
    activeBrowserSelection,
    activeBrowserSelectionExcludedKey,
    highlightSelected,
  ]);

  // 当输入框里把所有当前页标注芯片都移除（或发送消息清空）时，同步通知宿主清空选中元素
  useEffect(() => {
    const prevCount = prevOverlayCountRef.current;
    prevOverlayCountRef.current = selectedOverlays.length;
    if (prevCount > 0 && selectedOverlays.length === 0 && !overlaysStale && isRunning) {
      setSelectedElement(undefined);
      postToHost({ type: 'browserClearSelection', payload: {} });
    }
  }, [selectedOverlays.length, overlaysStale, isRunning]);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-canvas" data-testid="right-panel-browser">
      {/* 顶部地址栏与工具条：首次空白页不展示，仅打开网页后展示（严格统一 size="xs" / "icon-xs"，右侧仅保留 5 个核心操作） */}
      {hasOpenPage ? (
      <div
        className="flex h-ctl-lg shrink-0 items-center gap-1 border-b border-sidebar-border bg-sidebar/60 px-2"
        data-testid="browser-toolbar"
      >
        <div className="flex shrink-0 items-center gap-0.5">
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            data-testid="browser-back-btn"
            aria-label={t('wb.browser.back')}
            title={t('wb.browser.back')}
            disabled={!isRunning || !browser.canGoBack || remoteReadOnly}
            onClick={() => {
              cancelPageSelections({ clearAnnotations: true, notifyHost: true });
              closeFindBar(false);
              postToHost({ type: 'browserBack', payload: {} });
            }}
            className="text-ink-2 hover:bg-hover hover:text-ink"
          >
            <ArrowLeftIcon className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            data-testid="browser-forward-btn"
            aria-label={t('wb.browser.forward')}
            title={t('wb.browser.forward')}
            disabled={!isRunning || !browser.canGoForward || remoteReadOnly}
            onClick={() => {
              cancelPageSelections({ clearAnnotations: true, notifyHost: true });
              closeFindBar(false);
              postToHost({ type: 'browserForward', payload: {} });
            }}
            className="text-ink-2 hover:bg-hover hover:text-ink"
          >
            <ArrowRightIcon className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            data-testid="browser-reload-btn"
            aria-label={t('wb.browser.reload')}
            title={t('wb.browser.reload')}
            disabled={!isRunning || remoteReadOnly}
            onClick={() => {
              cancelPageSelections({ clearAnnotations: true, notifyHost: true });
              closeFindBar(false);
              postToHost({ type: 'browserReload', payload: {} });
            }}
            className="text-ink-2 hover:bg-hover hover:text-ink"
          >
            <RefreshIcon className={cn('size-3.5', (browser.loading || isStarting) && 'spin')} />
          </Button>
        </div>

        <form onSubmit={handleSubmitUrl} className="min-w-0 flex-1">
          <Input
            ref={urlInputRef}
            size="xs"
            data-testid="browser-url-input"
            value={urlInput}
            onFocus={() => {
              urlFocusedRef.current = true;
            }}
            onBlur={() => {
              urlFocusedRef.current = false;
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault();
                submitUrl();
              } else if (e.key === 'Escape') {
                urlFocusedRef.current = false;
                setUrlInput(browser.url === 'about:blank' ? '' : browser.url);
                urlInputRef.current?.blur();
              }
            }}
            onChange={(e) => setUrlInput(e.target.value)}
            placeholder={t('wb.browser.urlPlaceholder')}
            aria-label={t('wb.browser.urlPlaceholder')}
            disabled={remoteReadOnly}
            className="bg-surface/90 font-mono text-caption"
          />
        </form>

        {/* 右侧 5 个核心操作：1.标注页面元素 2.页面尺寸 3.在页面中查找 4.打开 DevTools 5.在浏览器中打开 */}
        <div className="flex shrink-0 items-center gap-0.5" data-testid="browser-toolbar-actions">
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            data-testid="browser-annotate-btn"
            aria-label={
              hasLockedSelection
                ? t('wb.browser.annotateClearSelection')
                : annotateMode
                  ? t('wb.browser.annotateExit')
                  : t('wb.browser.annotateMode')
            }
            title={
              hasLockedSelection
                ? t('wb.browser.annotateClearSelection')
                : annotateMode
                  ? t('wb.browser.annotateExit')
                  : t('wb.browser.annotateMode')
            }
            aria-pressed={annotateMode || hasLockedSelection}
            disabled={!canAnnotate && !annotateMode && !hasLockedSelection}
            onClick={toggleAnnotateMode}
            className={cn(
              'text-ink-2 hover:bg-hover hover:text-ink',
              (annotateMode || hasLockedSelection) &&
                'bg-accent-tint text-accent-ink ring-1 ring-brand/35 hover:bg-accent-tint',
            )}
          >
            <AnnotateElementIcon className="size-3.5" />
          </Button>

          <Popover open={viewportPopoverOpen} onOpenChange={setViewportPopoverOpen}>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                data-testid="browser-viewport-btn"
                aria-label={t('wb.browser.pageSize')}
                title={t('wb.browser.pageSize')}
                disabled={!isRunning || remoteReadOnly}
                className={cn(
                  'text-ink-2 hover:bg-hover hover:text-ink',
                  viewportPopoverOpen && 'bg-hover text-ink',
                )}
              >
                <ScalingIcon className="size-3.5" />
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" sideOffset={6} className="w-56 p-1.5" data-testid="browser-viewport-popover">
              <div className="px-2 py-1 text-caption font-medium text-ink-3">{t('wb.browser.pageSize')}</div>
              <div className="flex flex-col gap-0.5">
                {(
                  [
                    {
                      preset: 'responsive' as const,
                      label: t('wb.browser.viewport.fit'),
                      meta: t('wb.browser.viewport.fitMeta'),
                      icon: <ScalingIcon className="size-3.5 shrink-0 text-ink-2" />,
                    },
                    {
                      preset: 'desktop' as const,
                      label: t('wb.browser.viewport.desktopLabel'),
                      meta: t('wb.browser.viewport.desktopMeta'),
                      icon: <MonitorIcon className="size-3.5 shrink-0 text-ink-2" />,
                    },
                    {
                      preset: 'tablet' as const,
                      label: t('wb.browser.viewport.tabletLabel'),
                      meta: t('wb.browser.viewport.tabletMeta'),
                      icon: <TabletIcon className="size-3.5 shrink-0 text-ink-2" />,
                    },
                    {
                      preset: 'mobile' as const,
                      label: t('wb.browser.viewport.mobileLabel'),
                      meta: t('wb.browser.viewport.mobileMeta'),
                      icon: <SmartphoneIcon className="size-3.5 shrink-0 text-ink-2" />,
                    },
                  ] as const
                ).map((item) => {
                  const active = browser.viewportPreset === item.preset;
                  return (
                    <Button
                      key={item.preset}
                      type="button"
                      variant="ghost"
                      size="sm"
                      data-testid={`browser-viewport-option-${item.preset}`}
                      onClick={() => selectViewportPreset(item.preset)}
                      className={cn(
                        'w-full justify-between px-2 font-normal text-ink hover:bg-hover',
                        active && 'bg-hover/70 font-medium',
                      )}
                    >
                      <span className="flex items-center gap-2">
                        {item.icon}
                        <span className="text-body-sm">{item.label}</span>
                      </span>
                      <span className="flex items-center gap-1.5 text-caption text-ink-3 tabular-nums">
                        <span>{item.meta}</span>
                        <CheckIcon className={cn('size-3.5 text-ink', !active && 'opacity-0')} />
                      </span>
                    </Button>
                  );
                })}
              </div>
            </PopoverContent>
          </Popover>

          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            data-testid="browser-find-btn"
            aria-label={t('wb.browser.find')}
            title={t('wb.browser.find')}
            aria-pressed={findOpen}
            disabled={!isRunning || !hasRealUrl || remoteReadOnly}
            onClick={toggleFindBar}
            className={cn(
              'text-ink-2 hover:bg-hover hover:text-ink',
              findOpen && 'bg-accent-tint text-accent-ink ring-1 ring-brand/35 hover:bg-accent-tint',
            )}
          >
            <SearchIcon className="size-3.5" />
          </Button>

          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            data-testid="browser-console-toggle"
            aria-label={t('wb.browser.openDevtools')}
            title={`${t('wb.browser.openDevtools')} (Ctrl+Shift+I)`}
            aria-pressed={devtoolsOpen}
            onClick={() => setDevtoolsOpen((v) => !v)}
            className={cn(
              'relative text-ink-2 hover:bg-hover hover:text-ink',
              devtoolsOpen && 'bg-accent-tint text-accent-ink ring-1 ring-brand/35 hover:bg-accent-tint',
            )}
          >
            <SquareCodeIcon className="size-3.5" />
            {errorCount > 0 ? (
              <span className="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-red" aria-hidden="true" />
            ) : null}
          </Button>

          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            data-testid="browser-open-external-btn"
            aria-label={t('wb.browser.openInBrowser')}
            title={t('wb.browser.openInBrowser')}
            disabled={!hasRealUrl}
            onClick={() => {
              if (hasRealUrl) {
                postToHost({ type: 'openExternal', payload: { url: browser.url } });
              }
            }}
            className="text-ink-2 hover:bg-hover hover:text-ink"
          >
            <ExternalLinkIcon className="size-3.5" />
          </Button>
        </div>
      </div>
      ) : null}

      {/* 页面导航错误提示条（浏览器保持运行，不阻断重新输入地址或重试） */}
      {isRunning && browser.error ? (
        <div
          className="flex shrink-0 items-center justify-between gap-2 border-b border-red/25 bg-red-tint/70 px-2.5 py-1 text-caption text-red"
          data-testid="browser-nav-error-banner"
        >
          <span className="min-w-0 flex-1 truncate font-mono" title={browser.error}>
            {browser.error}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={remoteReadOnly}
            onClick={() => postToHost({ type: 'browserReload', payload: {} })}
            className="shrink-0 text-red hover:bg-red/10 hover:text-red"
          >
            <RefreshIcon className="size-3" />
            <span>{t('wb.browser.reload')}</span>
          </Button>
        </div>
      ) : null}

      {/* 标注引用模式 / 已锁定选中状态提示条 */}
      {isRunning && (hasLockedSelection || annotateMode) ? (
        <div
          className="flex shrink-0 items-center justify-between gap-2 border-b border-brand/25 bg-accent-tint/55 px-2.5 py-1 text-caption text-accent-ink"
          data-testid="browser-annotate-banner"
          data-locked={hasLockedSelection ? 'true' : undefined}
        >
          <span className="flex min-w-0 items-center gap-1.5 truncate">
            <AnnotateElementIcon className="size-3.5 shrink-0 text-brand" />
            <span className="truncate">
              {hasLockedSelection && lockedAnnotation
                ? t(
                    'wb.browser.annotateLockedHint',
                    lockedAnnotation.selector || lockedAnnotation.label || lockedAnnotation.tag,
                  )
                : t('wb.browser.annotateActiveHint')}
            </span>
          </span>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="browser-annotate-done-btn"
            onClick={() => {
              if (hasLockedSelection) {
                cancelPageSelections({ clearAnnotations: true, notifyHost: true });
              } else {
                setAnnotateMode(false);
                setHoveredElement(undefined);
              }
            }}
            className="shrink-0 text-accent-ink hover:bg-accent/15 hover:text-accent-ink"
          >
            <span>
              {hasLockedSelection ? t('wb.browser.annotateClearSelection') : t('wb.browser.annotateDone')}
            </span>
          </Button>
        </div>
      ) : null}

      {/* AI 操作实时反馈条 */}
      {isRunning && browser.lastAiAction ? (
        <div
          className="flex shrink-0 items-center justify-between gap-2 border-b border-sidebar-border/80 bg-accent-tint/45 px-2.5 py-1 text-caption text-accent-ink"
          data-testid="browser-ai-banner"
        >
          <span className="flex min-w-0 items-center gap-1.5 truncate">
            <SparklesIcon className="size-3 shrink-0" />
            <span className="truncate">{t('wb.browser.aiActive', browser.lastAiAction.summary)}</span>
          </span>
          <span className="shrink-0 font-mono text-micro opacity-75 tabular-nums">
            {browser.viewportWidth}×{browser.viewportHeight}
          </span>
        </div>
      ) : null}

      {/* 主内容区：浏览器视口 + 可停靠在左/底/右的开发者工具（Elements / Console / Network） */}
      {(() => {
        const activeOverlayEl = pickingMode
          ? hoveredElement
          : devtoolsOpen && devtoolsTab === 'elements'
            ? hoveredElement
            : undefined;
        const overlayBox = activeOverlayEl
          ? computeOverlayBox(activeOverlayEl.rect, browser.viewportWidth, browser.viewportHeight)
          : undefined;
        const isSideDock = devtoolsDock === 'left' || devtoolsDock === 'right';
        const devtoolsNode = devtoolsOpen ? (
          <BrowserDevTools
            tab={devtoolsTab}
            onTabChange={setDevtoolsTab}
            dock={devtoolsDock}
            onDockChange={setDevtoolsDock}
            onClose={() => {
              setDevtoolsOpen(false);
              setInspectMode(false);
              setHoveredElement(undefined);
            }}
            size={isSideDock ? devtoolsSideWidth : devtoolsBottomHeight}
            running={isRunning}
            readOnly={remoteReadOnly}
            inspectMode={inspectMode}
            onToggleInspect={toggleInspectMode}
            selectedElement={selectedElement}
            pageUrl={browser.url}
            pageTitle={browser.title}
            viewport={{ width: browser.viewportWidth, height: browser.viewportHeight }}
            highlightVisible={highlightSelected}
            onToggleHighlight={() => setHighlightSelected((v) => !v)}
            consoleLogs={browser.consoleLogs}
            preserveConsoleLog={browser.preserveConsoleLog === true}
            consoleObjects={consoleObjects}
            onRequestConsoleObject={requestConsoleObject}
            networkRequests={browser.networkRequests ?? []}
            networkBodies={networkBodies}
          />
        ) : null;

        const splitterNode = devtoolsOpen ? (
          <div
            role="separator"
            aria-orientation={isSideDock ? 'vertical' : 'horizontal'}
            data-testid="browser-devtools-splitter"
            onMouseDown={startDevtoolsResize}
            className={cn(
              'shrink-0 bg-transparent transition-colors hover:bg-accent/50',
              isSideDock ? 'w-1 cursor-col-resize' : 'h-1 cursor-row-resize',
            )}
          />
        ) : null;

        const viewportNode = (
          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {/* 悬浮页内查找条（点击查找图标或 Ctrl/Cmd+F 打开） */}
          {findOpen && isRunning && hasRealUrl ? (
            <div
              data-testid="browser-find-bar"
              className="absolute top-2 right-2 z-20 flex items-center gap-1 rounded-full border border-line/80 bg-surface/95 px-2.5 py-1 shadow-card backdrop-blur-md"
            >
              <SearchIcon className="size-3.5 shrink-0 text-ink-3" aria-hidden="true" />
              <Input
                ref={findInputRef}
                type="text"
                size="xs"
                data-testid="browser-find-input"
                value={findQuery}
                onChange={(e) => {
                  const next = e.target.value;
                  setFindQuery(next);
                  runFindInPage(next, findCaseSensitive);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    runFindInPage(findQuery, findCaseSensitive, e.shiftKey ? 'prev' : 'next');
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    closeFindBar(true);
                  }
                }}
                placeholder={t('wb.browser.findPlaceholder')}
                aria-label={t('wb.browser.findPlaceholder')}
                className="w-36 border-0 bg-transparent px-1 text-caption text-ink shadow-none focus-visible:border-transparent focus-visible:ring-0"
              />
              {findQuery.trim() ? (
                <span
                  data-testid="browser-find-count"
                  className="shrink-0 px-1 font-mono text-micro text-ink-3 tabular-nums"
                >
                  {findResult.total > 0 ? `${findResult.activeIndex}/${findResult.total}` : '0/0'}
                </span>
              ) : null}
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-testid="browser-find-case-btn"
                aria-label={t('wb.browser.findCaseSensitive')}
                title={t('wb.browser.findCaseSensitive')}
                aria-pressed={findCaseSensitive}
                onClick={() => {
                  const next = !findCaseSensitive;
                  setFindCaseSensitive(next);
                  if (findQuery) runFindInPage(findQuery, next);
                }}
                className={cn(
                  'px-1.5 font-mono text-caption text-ink-2 hover:bg-hover hover:text-ink',
                  findCaseSensitive && 'bg-accent-tint text-accent-ink hover:bg-accent-tint',
                )}
              >
                Aa
              </Button>
              <span aria-hidden="true" className="mx-0.5 h-3.5 w-px shrink-0 bg-line/70" />
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                data-testid="browser-find-prev-btn"
                aria-label={t('wb.browser.findPrev')}
                title={t('wb.browser.findPrev')}
                disabled={!findQuery}
                onClick={() => runFindInPage(findQuery, findCaseSensitive, 'prev')}
                className="text-ink-2 hover:bg-hover hover:text-ink"
              >
                <ChevronUpIcon className="size-3.5" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                data-testid="browser-find-next-btn"
                aria-label={t('wb.browser.findNext')}
                title={t('wb.browser.findNext')}
                disabled={!findQuery}
                onClick={() => runFindInPage(findQuery, findCaseSensitive, 'next')}
                className="text-ink-2 hover:bg-hover hover:text-ink"
              >
                <ChevronDownIcon className="size-3.5" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                data-testid="browser-find-close-btn"
                aria-label={t('common.close')}
                title={t('common.close')}
                onClick={() => closeFindBar(true)}
                className="text-ink-2 hover:bg-hover hover:text-ink"
              >
                <CloseIcon className="size-3.5" />
              </Button>
            </div>
          ) : null}
          <div
            ref={viewportBoxRef}
            tabIndex={isRunning ? 0 : -1}
            data-testid="browser-viewport"
            onKeyDown={handleKeyDown}
            onKeyUp={handleKeyUp}
            onPaste={handlePaste}
            onCopy={handleCopy}
            onCut={handleCut}
            className={cn(
              'relative flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center overflow-auto outline-none focus-visible:ring-1 focus-visible:ring-ring/40',
              hasOpenPage ? 'bg-inset/60' : 'bg-canvas',
            )}
          >
            {hasOpenPage ? (
              hasFrame ? (
                <ContextMenu>
                  <ContextMenuTrigger asChild>
                    <div className="relative flex max-h-full max-w-full items-center justify-center">
                      <img
                        ref={setImgElement}
                        decoding="async"
                        alt={browser.title || browser.url}
                        draggable={false}
                        onMouseMove={handleMouseMove}
                        onMouseLeave={() => {
                          if (pickingMode) setHoveredElement(undefined);
                        }}
                        onMouseDown={handleMouseDown}
                        onMouseUp={handleMouseUp}
                        onWheel={handleWheel}
                        onContextMenu={(e) => {
                          contextCoordsRef.current = mapPointerCoords(e.clientX, e.clientY);
                        }}
                        style={{
                          maxWidth: `min(100%, ${browser.viewportWidth}px)`,
                          maxHeight: `min(100%, ${browser.viewportHeight}px)`,
                        }}
                        className={cn(
                          'block h-auto w-auto select-none bg-surface shadow-card',
                          pickingMode && 'cursor-crosshair',
                        )}
                      />
                      {selectedOverlays.map((item) => {
                        const box = computeOverlayBox(item.rect, browser.viewportWidth, browser.viewportHeight);
                        if (!box) return null;
                        return (
                          <div
                            key={item.id}
                            aria-hidden="true"
                            data-testid="browser-selected-overlay"
                            style={{
                              left: `${box.leftPct}%`,
                              top: `${box.topPct}%`,
                              width: `${box.widthPct}%`,
                              height: `${box.heightPct}%`,
                            }}
                            className="halo-browser-selection-ring pointer-events-none absolute rounded-[3px]"
                          >
                            <span
                              className={cn(
                                'absolute left-0 inline-flex max-w-72 items-center gap-1.5 truncate rounded bg-ink px-1.5 py-0.5 font-mono text-micro leading-snug font-medium text-canvas shadow-card',
                                box.badgeInside ? 'top-1 left-1' : '-top-6',
                              )}
                            >
                              <span className="truncate">{item.label}</span>
                              <span className="shrink-0 font-normal opacity-75 tabular-nums">
                                {item.rect.width} × {item.rect.height}
                              </span>
                            </span>
                          </div>
                        );
                      })}
                      {activeOverlayEl && overlayBox ? (
                        <div
                          aria-hidden="true"
                          data-testid="browser-dom-highlight"
                          style={{
                            left: `${overlayBox.leftPct}%`,
                            top: `${overlayBox.topPct}%`,
                            width: `${overlayBox.widthPct}%`,
                            height: `${overlayBox.heightPct}%`,
                          }}
                          className="pointer-events-none absolute rounded-[3px] border-2 border-brand bg-brand/12 shadow-[0_0_0_1px_rgb(255_255_255/55%)]"
                        >
                          <span
                            className={cn(
                              'absolute left-0 inline-flex max-w-72 items-center gap-1.5 truncate rounded bg-ink px-1.5 py-0.5 font-mono text-micro leading-snug font-medium text-canvas shadow-card',
                              overlayBox.badgeInside ? 'top-1 left-1' : '-top-6',
                            )}
                          >
                            <span className="truncate">{activeOverlayEl.stableSelector || activeOverlayEl.label}</span>
                            <span className="shrink-0 font-normal opacity-75 tabular-nums">
                              {activeOverlayEl.rect.width} × {activeOverlayEl.rect.height}
                            </span>
                          </span>
                        </div>
                      ) : null}
                      {pulseVisible && browser.lastAiAction?.x !== undefined && browser.lastAiAction?.y !== undefined ? (
                        <span
                          aria-hidden="true"
                          style={{
                            left: `${(browser.lastAiAction.x / Math.max(1, browser.viewportWidth)) * 100}%`,
                            top: `${(browser.lastAiAction.y / Math.max(1, browser.viewportHeight)) * 100}%`,
                          }}
                          className="pointer-events-none absolute size-6 -translate-x-1/2 -translate-y-1/2 animate-ping rounded-full border-2 border-accent bg-accent/25"
                        />
                      ) : null}
                    </div>
                  </ContextMenuTrigger>
                  <ContextMenuContent className="min-w-40">
                    <ContextMenuItem
                      disabled={remoteReadOnly || !isRunning}
                      onSelect={() => postToHost({ type: 'browserClipboard', payload: { action: 'copy' } })}
                    >
                      {t('wb.browser.ctx.copy')}
                    </ContextMenuItem>
                    <ContextMenuItem
                      disabled={remoteReadOnly || !isRunning}
                      onSelect={() => postToHost({ type: 'browserClipboard', payload: { action: 'cut' } })}
                    >
                      {t('wb.browser.ctx.cut')}
                    </ContextMenuItem>
                    <ContextMenuItem disabled={remoteReadOnly || !isRunning} onSelect={triggerPasteFromMenu}>
                      {t('wb.browser.ctx.paste')}
                    </ContextMenuItem>
                    <ContextMenuItem
                      disabled={remoteReadOnly || !isRunning}
                      onSelect={() => postToHost({ type: 'browserClipboard', payload: { action: 'selectAll' } })}
                    >
                      {t('wb.browser.ctx.selectAll')}
                    </ContextMenuItem>
                    <ContextMenuSeparator />
                    <ContextMenuItem
                      disabled={remoteReadOnly || !isRunning || !canAnnotate || hasLockedSelection}
                      onSelect={() => {
                        if (hasLockedSelection) return;
                        const coords = contextCoordsRef.current ?? {
                          x: Math.round(browser.viewportWidth / 2),
                          y: Math.round(browser.viewportHeight / 2),
                        };
                        postToHost({
                          type: 'browserInspectAt',
                          payload: { x: coords.x, y: coords.y, select: true, intent: 'annotate' },
                        });
                      }}
                    >
                      {t('wb.browser.ctx.annotate')}
                    </ContextMenuItem>
                    <ContextMenuItem
                      disabled={remoteReadOnly || !isRunning || hasLockedSelection}
                      onSelect={() => {
                        if (hasLockedSelection) return;
                        const coords = contextCoordsRef.current ?? {
                          x: Math.round(browser.viewportWidth / 2),
                          y: Math.round(browser.viewportHeight / 2),
                        };
                        setInspectMode(false);
                        setAnnotateMode(false);
                        postToHost({ type: 'browserInspectAt', payload: { x: coords.x, y: coords.y, select: true } });
                      }}
                    >
                      {t('wb.browser.ctx.inspect')}
                    </ContextMenuItem>
                    <ContextMenuItem
                      disabled={remoteReadOnly || !isRunning}
                      onSelect={() => postToHost({ type: 'browserReload', payload: {} })}
                    >
                      {t('wb.browser.reload')}
                    </ContextMenuItem>
                  </ContextMenuContent>
                </ContextMenu>
              ) : (
                <div className="flex flex-col items-center gap-2 px-4 text-center text-body-sm text-ink-3">
                  <RefreshIcon className="size-5 spin text-accent-ink" />
                  <span>{t('wb.browser.starting')}</span>
                </div>
              )
            ) : (
              <div
                className="flex w-full max-w-sm flex-col items-center gap-2 px-6 py-10 text-center"
                data-testid="browser-empty-home"
              >
                <GlobeIcon className="mb-1 size-7 text-ink-3/75" strokeWidth={1.6} aria-hidden="true" />

                <h3 className="m-0 text-body font-medium text-ink">{t('wb.browser.emptyTitle')}</h3>

                <p className="m-0 max-w-72 text-body-sm leading-relaxed text-ink-3">
                  {t('wb.browser.emptyDesc')}
                </p>

                <form onSubmit={handleSubmitUrl} className="relative mt-3 w-full">
                  <GlobeIcon
                    className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-ink-3/80"
                    strokeWidth={1.75}
                    aria-hidden="true"
                  />
                  <Input
                    ref={homeUrlInputRef}
                    size="default"
                    data-testid="browser-home-url-input"
                    value={urlInput}
                    onFocus={() => {
                      urlFocusedRef.current = true;
                    }}
                    onBlur={() => {
                      urlFocusedRef.current = false;
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        submitUrl();
                      }
                    }}
                    onChange={(e) => setUrlInput(e.target.value)}
                    placeholder={t('wb.browser.homeUrlPlaceholder')}
                    aria-label={t('wb.browser.homeUrlPlaceholder')}
                    disabled={remoteReadOnly || isStarting}
                    className="rounded-xl border-line/80 bg-surface pl-9 text-body-sm shadow-xs"
                  />
                </form>

                {browser.error ? (
                  <div
                    className="mt-2 max-h-40 w-full overflow-y-auto rounded-lg border border-red/25 bg-red-tint/70 px-3 py-2 text-left text-caption leading-relaxed break-all whitespace-pre-wrap text-red"
                    data-testid="browser-error"
                  >
                    {browser.error}
                  </div>
                ) : null}

                {remoteReadOnly ? (
                  <p className="m-0 mt-1 text-caption text-ink-3">{t('wb.browser.readOnly')}</p>
                ) : !browser.detectedExecutable ? (
                  <p className="m-0 mt-1 text-caption text-ink-3">{t('wb.browser.notDetected')}</p>
                ) : null}
              </div>
            )}
          </div>
          {isRunning && hasFrame && selectedElement && !pickingMode && !hasLockedSelection && !remoteReadOnly ? (
            <div className="absolute right-2 bottom-2 z-10 flex items-center gap-1">
              <Button
                type="button"
                size="xs"
                variant="secondary"
                data-testid="browser-viewport-pin-btn"
                onClick={pinSelectedElementToComposer}
                className="border border-line/80 bg-surface/90 shadow-xs backdrop-blur-md"
              >
                <PlusIcon className="size-3" />
                <span className="max-w-36 truncate">{t('wb.browser.referenceElement')}</span>
              </Button>
              <ElementAnnotatePopover
                element={selectedElement}
                pageUrl={browser.url}
                pageTitle={browser.title}
                viewport={{ width: browser.viewportWidth, height: browser.viewportHeight }}
                running={isRunning}
                trigger={
                  <Button
                    type="button"
                    size="xs"
                    variant="secondary"
                    data-testid="browser-viewport-annotate-btn"
                    className="border border-line/80 bg-surface/90 shadow-xs backdrop-blur-md"
                  >
                    <span className="max-w-44 truncate">{t('wb.browser.annotateElement')}</span>
                  </Button>
                }
              />
            </div>
          ) : null}
          </div>
        );

        return (
          <div
            ref={bodyContainerRef}
            data-testid="browser-body"
            className={cn(
              'flex min-h-0 flex-1 overflow-hidden',
              devtoolsDock === 'left'
                ? 'flex-row-reverse'
                : devtoolsDock === 'right'
                  ? 'flex-row'
                  : 'flex-col',
            )}
          >
            {viewportNode}
            {splitterNode}
            {devtoolsNode}
          </div>
        );
      })()}
    </div>
  );
}
