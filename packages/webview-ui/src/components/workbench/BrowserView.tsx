/**
 * 右侧栏「浏览器」标签页（BrowserView）：
 * - 基于宿主 CDP 真实 Chromium 实例渲染实时交互画面，零 X-Frame-Options / 跨域限制；
 * - 完整支持地址栏导航、前进/后退/刷新、鼠标点击/拖拽/滚轮、键盘输入、自适应/桌面/移动视口切换、控制台日志面板；
 * - 内置 AI MCP 连接控制面板：实时显示 `halo-browser` MCP 注入状态、CDP/MCP 端点、自定义路径或远程 CDP 附着，
 *   并在 AI 自动点击或操作页面时显示操作摘要与视口点击高亮环。
 */
import { copyTextToClipboard } from '../../lib/clipboard.ts';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent,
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
import { useT } from '../../i18n.ts';
import {
  browserAnnotationKey,
  browserElementToAnnotation,
  canonicalBrowserUrl,
  isAnnotatableBrowserUrl,
  MAX_BROWSER_ANNOTATIONS,
} from '../../lib/browserAnnotations.ts';
import { cn } from '../../lib/utils.ts';
import { dockToSplitPane } from '../../store/actions/chat.ts';
import {
  addBrowserAnnotation,
  clearActiveBrowserSelection,
  clearBrowserAnnotationsForTabUrl,
  clearBrowserAnnotationsForUrl,
  pushLocalToast,
  subscribeBrowserClipboard,
  subscribeBrowserConsoleObject,
  subscribeBrowserFindInPage,
  subscribeBrowserInspect,
  subscribeBrowserNetworkBody,
  useView,
  type BrowserConsoleObjectEvent,
  type BrowserFindInPageEvent,
  type BrowserNetworkBodyEvent,
} from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import {
  AnnotateElementIcon,
  ColumnsIcon,
  GlobeIcon,
  PlusIcon,
  RefreshIcon,
  SparklesIcon,
} from '../icons.tsx';
import {
  BrowserDevTools,
  type BrowserDevToolsDock,
  type BrowserDevToolsTab,
} from './BrowserDevTools.tsx';
import { ElementAnnotatePopover } from './ElementAnnotatePopover.tsx';
import { ChromeRelayGuideCard } from './ChromeRelayGuideCard.tsx';
import { BrowserFindBar } from './browser/BrowserFindBar.tsx';
import { BrowserToolbar } from './browser/BrowserToolbar.tsx';
import {
  BrowserViewportOverlay,
  type BrowserSelectedOverlayItem,
} from './browser/BrowserViewportOverlay.tsx';
import { useBrowserInputBridge } from './browser/useBrowserInputBridge.ts';
import {
  currentDeviceScaleFactor,
  useBrowserScreencast,
} from './browser/useBrowserScreencast.ts';
import {
  getDesktopNativeBrowser,
  useDesktopNativeBrowser,
} from './browser/useDesktopNativeBrowser.ts';

const EMPTY_ANNOTATIONS: readonly BrowserElementAnnotation[] = [];
const MAX_NETWORK_BODIES = 100;

export interface BrowserViewProps {
  readonly panelTabId?: string;
  readonly embedded?: boolean;
}

export default function BrowserView({
  panelTabId = 'browser',
  embedded = false,
}: BrowserViewProps = {}) {
  const t = useT();
  const browser = useView((s) => s.browsersByTab[panelTabId] ?? s.browser);
  const activeBrowserTabId = useView((s) =>
    s.rightPanelTab === 'browser' && s.rightPanelActiveTabId ? s.rightPanelActiveTabId : 'browser',
  );
  const rightPanelBrowserVisible = useView((s) => s.rightPanelOpen && s.rightPanelTab === 'browser');
  const currentTabAnnotations = useView(
    (s) => s.browserAnnotationsByTab[s.tabs.active || '__default__'] ?? EMPTY_ANNOTATIONS,
  );
  const remoteReadOnly = useView((s) => s.clientSurface === 'mobile-web' && s.clientScope === 'read-only');

  const [urlInput, setUrlInput] = useState(browser.url === 'about:blank' ? '' : browser.url);
  const [devtoolsOpen, setDevtoolsOpen] = useState(false);
  const [devtoolsTab, setDevtoolsTab] = useState<BrowserDevToolsTab>('console');
  const [devtoolsDock, setDevtoolsDock] = useState<BrowserDevToolsDock>('bottom');
  const [devtoolsBottomHeight, setDevtoolsBottomHeight] = useState(300);
  const [devtoolsSideWidth, setDevtoolsSideWidth] = useState(340);
  const [inspectMode, setInspectMode] = useState(false);
  const [annotateMode, setAnnotateMode] = useState(false);
  const [hoveredElement, setHoveredElement] = useState<BrowserDomElement | undefined>();
  const [selectedElement, setSelectedElement] = useState<BrowserDomElement | undefined>();
  const [selectedElementExplicit, setSelectedElementExplicit] = useState(false);
  const [highlightSelected, setHighlightSelected] = useState(true);
  const [overlaysStale, setOverlaysStale] = useState(false);
  const [viewportPopoverOpen, setViewportPopoverOpen] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findCaseSensitive, setFindCaseSensitive] = useState(false);
  const [findResult, setFindResult] = useState<BrowserFindInPageEvent>({ query: '', activeIndex: 0, total: 0 });
  const browserRef = useRef(browser);
  browserRef.current = browser;
  const activeBrowserTabIdRef = useRef(activeBrowserTabId);
  activeBrowserTabIdRef.current = activeBrowserTabId;
  const rightPanelBrowserVisibleRef = useRef(rightPanelBrowserVisible);
  rightPanelBrowserVisibleRef.current = rightPanelBrowserVisible;
  const devtoolsDragCleanupRef = useRef<(() => void) | null>(null);
  const tRef = useRef(t);
  tRef.current = t;

  useEffect(() => () => devtoolsDragCleanupRef.current?.(), []);
  const [networkBodies, setNetworkBodies] = useState<Record<string, BrowserNetworkBodyEvent>>({});
  const [consoleObjects, setConsoleObjects] = useState<Record<string, BrowserConsoleObjectEvent>>({});
  const consoleObjectReqSeqRef = useRef(0);
  const requestedConsoleObjectsRef = useRef<Set<string>>(new Set());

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

  const hasLockedSelection = currentPageAnnotations.length > 0;
  const pendingAnnotateMultiRef = useRef(false);

  const viewportBoxRef = useRef<HTMLDivElement>(null);
  const bodyContainerRef = useRef<HTMLDivElement>(null);
  const urlInputRef = useRef<HTMLInputElement>(null);
  const homeUrlInputRef = useRef<HTMLInputElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const contextCoordsRef = useRef<{ readonly x: number; readonly y: number } | undefined>(undefined);
  const urlFocusedRef = useRef(false);
  const prevPageGenerationRef = useRef(browser.pageGeneration);
  const prevCanonicalUrlRef = useRef(browser.url && browser.url !== 'about:blank' ? canonicalBrowserUrl(browser.url) : '');
  const prevViewportDimRef = useRef(`${browser.viewportWidth}x${browser.viewportHeight}:${browser.viewportPreset}`);
  const prevOverlayCountRef = useRef(0);

  const {
    imgRef,
    hasFrame,
    pulseVisible,
    setImgElement,
    computeInitialViewport,
    lastDprRef,
  } = useBrowserScreencast({ panelTabId, browser, viewportBoxRef });

  const pickingMode = inspectMode || annotateMode;
  const desktopNative = useDesktopNativeBrowser({
    panelTabId,
    browser,
    viewportBoxRef,
    hasOpenPage,
    coverRequired: pickingMode || hasLockedSelection || pulseVisible,
  });

  const prevSyncedBrowserUrlRef = useRef(browser.url);
  useEffect(() => {
    if (prevSyncedBrowserUrlRef.current === browser.url) return;
    prevSyncedBrowserUrlRef.current = browser.url;
    if (!urlFocusedRef.current) {
      setUrlInput(browser.url === 'about:blank' ? '' : browser.url);
    }
  }, [browser.url]);

  useEffect(() => {
    const handlesTabEvent = () => embedded || panelTabId === activeBrowserTabIdRef.current;
    const handlesClipboardEvent = () => {
      if (embedded) {
        return !(rightPanelBrowserVisibleRef.current && panelTabId === activeBrowserTabIdRef.current);
      }
      return panelTabId === activeBrowserTabIdRef.current;
    };
    const unsubInspect = subscribeBrowserInspect((event) => {
      if (!handlesTabEvent()) return;
      if (event.mode === 'hover') {
        setHoveredElement(event.element);
        return;
      }
      const curBrowser = browserRef.current;
      if (event.mode === 'annotate') {
        setHoveredElement(undefined);
        const multi = pendingAnnotateMultiRef.current;
        pendingAnnotateMultiRef.current = false;
        if (event.element) {
          const annotation = browserElementToAnnotation({
            element: event.element,
            pageUrl: curBrowser.url,
            pageTitle: curBrowser.title,
            viewport: { width: curBrowser.viewportWidth, height: curBrowser.viewportHeight },
          });
          // 普通点击替换当前页面选中项，Ctrl/Cmd+点击追加多选
          if (!multi) {
            clearBrowserAnnotationsForTabUrl(curBrowser.url);
          }
          const res = addBrowserAnnotation(annotation, {
            focusComposer: true,
            switchToSessions: true,
          });
          if (res.limitReached) {
            pushLocalToast('info', tRef.current('browserAnnotations.limit', MAX_BROWSER_ANNOTATIONS));
          } else {
            setOverlaysStale(false);
            setAnnotateMode(true);
          }
        }
        return;
      }
      setSelectedElement(event.element);
      setSelectedElementExplicit(Boolean(event.element) && !event.implicit);
      setHoveredElement(undefined);
      if (event.element) {
        setHighlightSelected(true);
        setOverlaysStale(false);
        setDevtoolsOpen(true);
        setDevtoolsTab('elements');
      }
    });
    const unsubNetBody = subscribeBrowserNetworkBody((event) => {
      if (!handlesTabEvent()) return;
      setNetworkBodies((prev) => {
        const next = { ...prev, [event.requestId]: event };
        const keys = Object.keys(next);
        if (keys.length <= MAX_NETWORK_BODIES) return next;
        const trimmed: Record<string, BrowserNetworkBodyEvent> = {};
        for (const key of keys.slice(keys.length - MAX_NETWORK_BODIES)) {
          trimmed[key] = next[key]!;
        }
        return trimmed;
      });
    });
    const unsubConsoleObj = subscribeBrowserConsoleObject((event) => {
      if (!handlesTabEvent()) return;
      setConsoleObjects((prev) => ({ ...prev, [event.objectId]: event }));
    });
    const unsubClipboard = subscribeBrowserClipboard((text) => {
      if (text && handlesClipboardEvent()) {
        void copyTextToClipboard(text);
      }
    });
    const unsubFind = subscribeBrowserFindInPage((event) => {
      if (!handlesTabEvent()) return;
      setFindResult(event);
    });
    return () => {
      unsubInspect();
      unsubNetBody();
      unsubConsoleObj();
      unsubClipboard();
      unsubFind();
    };
  }, [embedded, panelTabId]);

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
      setSelectedElementExplicit(false);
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
      setSelectedElementExplicit(false);
      setOverlaysStale(false);
      setFindOpen(false);
      setFindQuery('');
      setFindResult({ query: '', activeIndex: 0, total: 0 });
      setNetworkBodies({});
      setConsoleObjects({});
      requestedConsoleObjectsRef.current.clear();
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
      setSelectedElementExplicit(false);
      setHighlightSelected(false);
      setOverlaysStale(false);
      setFindOpen(false);
      setFindQuery('');
      setFindResult({ query: '', activeIndex: 0, total: 0 });
      setNetworkBodies({});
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

  const requestConsoleObject = (objectId: string) => {
    if (consoleObjects[objectId] || requestedConsoleObjectsRef.current.has(objectId)) return;
    requestedConsoleObjectsRef.current.add(objectId);
    const requestId = `obj-${++consoleObjectReqSeqRef.current}`;
    postToHost({ type: 'browserGetConsoleObject', payload: { requestId, objectId } });
  };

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
      if (hasLockedSelection) {
        cancelPageSelections({ clearAnnotations: true, notifyHost: true });
      } else if (pickingMode) {
        setInspectMode(false);
        setAnnotateMode(false);
        setHoveredElement(undefined);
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
    devtoolsDragCleanupRef.current?.();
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
    const cleanup = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', cleanup);
      if (devtoolsDragCleanupRef.current === cleanup) {
        devtoolsDragCleanupRef.current = null;
      }
    };
    devtoolsDragCleanupRef.current = cleanup;
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', cleanup);
  };

  const launchBrowser = (overrideUrl?: string) => {
    if (remoteReadOnly) return;
    const size = computeInitialViewport();
    const dpr = currentDeviceScaleFactor();
    lastDprRef.current = dpr;
    const target = (overrideUrl ?? urlInput).trim();
    if (getDesktopNativeBrowser()) {
      void desktopNative.launchNativeOrFallback({
        ...(target ? { url: target } : {}),
        width: size.width,
        height: size.height,
        deviceScaleFactor: dpr,
      });
      return;
    }
    postToHost({
      type: 'browserLaunch',
      payload: {
        tabId: panelTabId,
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
      postToHost({ type: 'browserNavigate', payload: { tabId: panelTabId, url: trimmed } });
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

  // 当前页面持续生效的选中动效边框列表（与输入框引用芯片严格同步，单元素锁定）
  const selectedOverlays = useMemo<readonly BrowserSelectedOverlayItem[]>(() => {
    if (!isRunning || !hasRealUrl || overlaysStale) return [];
    const list: BrowserSelectedOverlayItem[] = [];
    const seenKeys = new Set<string>();
    for (const ann of currentPageAnnotations) {
      const key = browserAnnotationKey(ann);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      list.push({
        id: ann.id,
        label: ann.selector || ann.label || ann.tag,
        rect: ann.rect,
        ...(ann.boxModel ? { boxModel: ann.boxModel } : {}),
      });
    }
    if (highlightSelected && selectedElementExplicit && selectedElement && !pickingMode) {
      const label = selectedElement.stableSelector || selectedElement.selector || selectedElement.label;
      const key = `devtools:${label}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        list.push({
          id: 'devtools-selected-element',
          label,
          rect: selectedElement.rect,
          ...(selectedElement.boxModel ? { boxModel: selectedElement.boxModel } : {}),
        });
      }
    }
    return list;
  }, [
    isRunning,
    hasRealUrl,
    overlaysStale,
    currentPageAnnotations,
    selectedElement,
    selectedElementExplicit,
    highlightSelected,
    pickingMode,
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

  const inputBridge = useBrowserInputBridge({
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
    hasActiveSelection: selectedOverlays.length > 0,
    selectedElement,
    pendingAnnotateMultiRef,
    contextCoordsRef,
    onSetInspectMode: setInspectMode,
    onSetHoveredElement: setHoveredElement,
    onSetOverlaysStale: setOverlaysStale,
    onToggleDevtools: () => setDevtoolsOpen((v) => !v),
    onOpenFindBar: () => setFindOpen(true),
    onCloseFindBar: closeFindBar,
    onCancelPageSelections: cancelPageSelections,
  });

  const activeOverlayEl = pickingMode
    ? hoveredElement
    : devtoolsOpen && devtoolsTab === 'elements'
      ? hoveredElement
      : undefined;
  const isSideDock = devtoolsDock === 'left' || devtoolsDock === 'right';

  const toolbar = (
    <BrowserToolbar
      browser={browser}
      isRunning={isRunning}
      isStarting={isStarting}
      hasRealUrl={hasRealUrl}
      remoteReadOnly={remoteReadOnly}
      urlInput={urlInput}
      urlInputRef={urlInputRef}
      urlFocusedRef={urlFocusedRef}
      annotateMode={annotateMode}
      canAnnotate={canAnnotate}
      hasLockedSelection={hasLockedSelection}
      viewportPopoverOpen={viewportPopoverOpen}
      findOpen={findOpen}
      devtoolsOpen={devtoolsOpen}
      errorCount={errorCount}
      onUrlInputChange={setUrlInput}
      onSubmitUrl={handleSubmitUrl}
      onTriggerSubmitUrl={() => submitUrl()}
      onToggleAnnotateMode={toggleAnnotateMode}
      onViewportPopoverOpenChange={setViewportPopoverOpen}
      onSelectViewportPreset={selectViewportPreset}
      onToggleFindBar={toggleFindBar}
      onToggleDevtools={() => setDevtoolsOpen((v) => !v)}
      onCloseFindBar={closeFindBar}
      onCancelPageSelections={cancelPageSelections}
    />
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-canvas" data-testid="right-panel-browser">
      {/* 顶部地址栏与工具条：首次空白页不展示，仅打开网页后展示（严格统一 size="xs" / "icon-xs"，右侧仅保留 5 个核心操作） */}
      {hasOpenPage ? (
        <div className="flex h-ctl-lg shrink-0 items-center gap-0.5 border-b border-sidebar-border bg-sidebar/60 pr-1.5 [&>*:first-child]:min-w-0 [&>*:first-child]:flex-1 [&>*:first-child]:border-b-0 [&>*:first-child]:bg-transparent">
          {toolbar}
          <ChromeRelayGuideCard relay={browser.chromeRelay} disabled={remoteReadOnly} />
          {!embedded ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              data-testid="browser-dock-split-btn"
              aria-label={t('split.dockToSplit')}
              title={t('split.dockToSplit')}
              className="shrink-0 text-ink-2 hover:bg-hover hover:text-ink"
              onClick={() => dockToSplitPane({ kind: 'browser', tabId: panelTabId })}
            >
              <ColumnsIcon className="size-3.5" />
            </Button>
          ) : null}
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
              {hasLockedSelection
                ? t('wb.browser.annotateLockedHint', currentPageAnnotations.length)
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
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {findOpen && isRunning && hasRealUrl ? (
            <BrowserFindBar
              findInputRef={findInputRef}
              findQuery={findQuery}
              findCaseSensitive={findCaseSensitive}
              findResult={findResult}
              onQueryChange={(next) => {
                setFindQuery(next);
                runFindInPage(next, findCaseSensitive);
              }}
              onToggleCaseSensitive={() => {
                const next = !findCaseSensitive;
                setFindCaseSensitive(next);
                if (findQuery) runFindInPage(findQuery, next);
              }}
              onFindStep={(direction) => runFindInPage(findQuery, findCaseSensitive, direction)}
              onClose={() => closeFindBar(true)}
            />
          ) : null}
          <div
            ref={viewportBoxRef}
            tabIndex={isRunning ? 0 : -1}
            data-testid="browser-viewport"
            onKeyDown={inputBridge.handleKeyDown}
            onKeyUp={inputBridge.handleKeyUp}
            onPaste={inputBridge.handlePaste}
            onCopy={inputBridge.handleCopy}
            onCut={inputBridge.handleCut}
            className={cn(
              'relative flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center outline-none focus-visible:ring-1 focus-visible:ring-ring/40',
              browser.viewportPreset === 'responsive' ? 'overflow-hidden' : 'overflow-auto',
              hasOpenPage ? 'bg-inset/60' : 'bg-canvas',
            )}
          >
            {!hasOpenPage ? (
              <div className="absolute top-2 right-2 z-10 flex items-center gap-1">
                <ChromeRelayGuideCard relay={browser.chromeRelay} disabled={remoteReadOnly} />
                {!embedded ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    data-testid="browser-dock-split-btn"
                    aria-label={t('split.dockToSplit')}
                    title={t('split.dockToSplit')}
                    className="text-ink-3 hover:text-ink"
                    onClick={() => dockToSplitPane({ kind: 'browser', tabId: panelTabId })}
                  >
                    <ColumnsIcon className="size-3.5" />
                  </Button>
                ) : null}
              </div>
            ) : null}
            {hasOpenPage ? (
              desktopNative.isNativeActive && !desktopNative.isCovered ? (
                <div
                  data-testid="browser-native-surface"
                  aria-label={browser.title || browser.url}
                  className="h-full w-full select-none bg-transparent"
                />
              ) : desktopNative.isNativeActive && desktopNative.isCovered ? (
                <div className="relative flex max-h-full max-w-full items-center justify-center">
                  <img
                    ref={(el) => {
                      imgRef.current = el;
                    }}
                    src={desktopNative.stillDataUrl}
                    decoding="async"
                    alt={browser.title || browser.url}
                    draggable={false}
                    onMouseMove={inputBridge.handleMouseMove}
                    onMouseLeave={() => {
                      if (pickingMode) setHoveredElement(undefined);
                    }}
                    onMouseDown={inputBridge.handleMouseDown}
                    onMouseUp={inputBridge.handleMouseUp}
                    onWheel={inputBridge.handleWheel}
                    onContextMenu={inputBridge.handleContextMenu}
                    style={{
                      maxWidth: `min(100%, ${browser.viewportWidth}px)`,
                      maxHeight: `min(100%, ${browser.viewportHeight}px)`,
                    }}
                    className={cn(
                      'block h-auto w-auto select-none bg-surface shadow-card',
                      pickingMode && 'cursor-crosshair',
                    )}
                  />
                  <BrowserViewportOverlay
                    viewportWidth={browser.viewportWidth}
                    viewportHeight={browser.viewportHeight}
                    selectedOverlays={selectedOverlays}
                    activeOverlayEl={activeOverlayEl}
                    pulseVisible={pulseVisible}
                    lastAiAction={browser.lastAiAction}
                  />
                </div>
              ) : hasFrame ? (
                <ContextMenu>
                  <ContextMenuTrigger asChild>
                    <div className="relative flex max-h-full max-w-full items-center justify-center">
                      <img
                        ref={setImgElement}
                        decoding="async"
                        alt={browser.title || browser.url}
                        draggable={false}
                        onMouseMove={inputBridge.handleMouseMove}
                        onMouseLeave={() => {
                          if (pickingMode) setHoveredElement(undefined);
                        }}
                        onMouseDown={inputBridge.handleMouseDown}
                        onMouseUp={inputBridge.handleMouseUp}
                        onWheel={inputBridge.handleWheel}
                        onContextMenu={inputBridge.handleContextMenu}
                        style={{
                          maxWidth: `min(100%, ${browser.viewportWidth}px)`,
                          maxHeight: `min(100%, ${browser.viewportHeight}px)`,
                        }}
                        className={cn(
                          'block h-auto w-auto select-none bg-surface shadow-card',
                          pickingMode && 'cursor-crosshair',
                        )}
                      />
                      <BrowserViewportOverlay
                        viewportWidth={browser.viewportWidth}
                        viewportHeight={browser.viewportHeight}
                        selectedOverlays={selectedOverlays}
                        activeOverlayEl={activeOverlayEl}
                        pulseVisible={pulseVisible}
                        lastAiAction={browser.lastAiAction}
                      />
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
                    <ContextMenuItem disabled={remoteReadOnly || !isRunning} onSelect={inputBridge.triggerPasteFromMenu}>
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
                        pendingAnnotateMultiRef.current = false;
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

        {devtoolsOpen ? (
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
        ) : null}

        {devtoolsOpen ? (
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
        ) : null}
      </div>
    </div>
  );
}
