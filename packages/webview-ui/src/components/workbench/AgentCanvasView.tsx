/**
 * 智能体编排画布（Agent Orchestration Canvas）：
 * 停靠在右侧工作区面板（与终端 / 浏览器 / 文件 / Git 同栏）或全屏展开，
 * 以胶囊拓扑节点 + 底层智能体图标 + 实时光导数据流连线展示主/子智能体运行态势，
 * 点击任意节点在底部悬浮检视抽屉中实时查看「输入 Prompt / 实时输出 / 数据流观察」。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type TouchEvent as ReactTouchEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react';
import type {
  AgentProfile,
  ModelOption,
  OrchestrationExecutionMode,
  OrchestrationFormation,
  StandingOrders,
  SubSessionView,
  WorkflowRecipe,
  WorkflowStepSpec,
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
import { ScrollArea } from '@/components/ui/scroll-area';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useT } from '../../i18n.ts';
import { cn } from '../../lib/utils.ts';
import {
  extractDraftFromSubSessions,
  getBuiltinWorkflowRecipes,
  normalizeRecipeSlug,
} from '../../lib/workflowOrchestration.ts';
import {
  addWorkflowDraftStep,
  clearWorkflowDraft,
  loadWorkflowRecipe,
  pushLocalToast,
  removeWorkflowDraftStep,
  resolveWorkflowSessionScope,
  saveWorkflowRecipe,
  selectWorkflowDraftStep,
  setWorkflowDraft,
  setWorkflowDraftMode,
  updateWorkflowDraftStep,
  useView,
} from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import { BackendLogo } from '../BackendLogo.tsx';
import { LoaderGrid, Shimmer } from '../beautifului/index.ts';
import {
  applyFormationToSteps,
  BriefingConfirmDialog,
  DEFAULT_STANDING_ORDERS,
  FormationPresetBar,
  setDraftFormation,
  setDraftStandingOrders,
  StandingOrdersPopover,
  useDraftOrchestrationConfig,
} from '../BriefingConfirmDialog.tsx';
import {
  ChevronRightIcon,
  CloseIcon,
  CollapseAllIcon,
  CopyIcon,
  CornerDownLeftIcon,
  DashboardIcon,
  EyeIcon,
  LayersIcon,
  MaximizeIcon,
  MinimizeIcon,
  PlusIcon,
  RefreshIcon,
  SaveIcon,
  ScanIcon,
  ShieldCheckIcon,
  ShieldIcon,
  StopIcon,
  TrashIcon,
  WorkflowIcon,
} from '../icons.tsx';
import { Markdown } from '../Markdown.tsx';
import { WorkflowStepComposer } from '../Composer.tsx';
import { matchParentSubSessions } from '../SubSessionBoard.tsx';
import {
  buildCanvasGraph,
  buildDraftCanvasGraph,
  computeFitTransform,
  formatCompactChars,
  formatElapsedClock,
  MAIN_NODE_ID,
  type CanvasEdgeLayout,
  type CanvasNodeLayout,
  type CanvasPoint,
  type CanvasTransform,
} from './canvas/agentCanvasLayout.ts';

type InspectorTab = 'prompt' | 'output' | 'dataflow';

const DEFAULT_INSPECTOR_BODY_HEIGHT = 176;
const MIN_INSPECTOR_BODY_HEIGHT = 96;
const MIN_DRAFT_INSPECTOR_BODY_HEIGHT = 124;
const MAX_UI_CACHE_SESSIONS = 16;
let nextDraftModelFetchId = 90_000;

function parseTargetPaths(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,，]/u)) {
    const clean = part.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 64) break;
  }
  return out;
}

/**
 * 统一处理桌面鼠标与移动端触控的检视抽屉垂直拖拽调高（Pointer + Touch + Mouse 兼容）。
 */
function useInspectorVerticalResize({
  getStartHeight,
  clampHeight,
  onCommit,
}: {
  readonly getStartHeight: () => number;
  readonly clampHeight: (raw: number) => number;
  readonly onCommit: (height: number) => void;
}) {
  const [dragHeight, setDragHeight] = useState<number | null>(null);
  const draggingRef = useRef(false);
  const cleanupRef = useRef<(() => void) | null>(null);

  useEffect(
    () => () => {
      cleanupRef.current?.();
      cleanupRef.current = null;
    },
    [],
  );

  const beginDrag = (
    startY: number,
    mode: 'pointer' | 'touch' | 'mouse',
    pointerId?: number,
    captureEl?: HTMLElement | null,
  ) => {
    if (draggingRef.current) return;
    const startH = clampHeight(getStartHeight());
    draggingRef.current = true;
    setDragHeight(startH);
    const prevUserSelect = document.body.style.userSelect;
    document.body.style.userSelect = 'none';

    if (mode === 'pointer' && pointerId !== undefined) {
      try {
        captureEl?.setPointerCapture?.(pointerId);
      } catch {
        // 忽略合成事件无活动指针时的捕获异常
      }
    }

    const updateHeight = (clientY: number) => {
      if (!draggingRef.current) return;
      setDragHeight(clampHeight(startH + (startY - clientY)));
    };

    const finishDrag = (clientY?: number) => {
      if (!draggingRef.current) return;
      draggingRef.current = false;
      if (mode === 'pointer' && pointerId !== undefined) {
        try {
          captureEl?.releasePointerCapture?.(pointerId);
        } catch {
          // 忽略释放异常
        }
      }
      cleanupRef.current?.();
      cleanupRef.current = null;
      const finalH = clampHeight(clientY !== undefined ? startH + (startY - clientY) : startH);
      setDragHeight(null);
      onCommit(finalH);
    };

    if (mode === 'pointer') {
      const onMove = (ev: PointerEvent) => {
        if (pointerId !== undefined && ev.pointerId !== pointerId) return;
        updateHeight(ev.clientY);
      };
      const onUp = (ev: PointerEvent) => {
        if (pointerId !== undefined && ev.pointerId !== pointerId) return;
        finishDrag(ev.clientY);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
      cleanupRef.current = () => {
        document.body.style.userSelect = prevUserSelect;
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
      };
    } else if (mode === 'touch') {
      let lastY = startY;
      const onMove = (ev: TouchEvent) => {
        const touch = ev.touches[0];
        if (!touch) return;
        ev.preventDefault();
        lastY = touch.clientY;
        updateHeight(touch.clientY);
      };
      const onEnd = (ev: TouchEvent) => {
        const touch = ev.changedTouches[0];
        finishDrag(touch ? touch.clientY : lastY);
      };
      window.addEventListener('touchmove', onMove, { passive: false });
      window.addEventListener('touchend', onEnd);
      window.addEventListener('touchcancel', onEnd);
      cleanupRef.current = () => {
        document.body.style.userSelect = prevUserSelect;
        window.removeEventListener('touchmove', onMove);
        window.removeEventListener('touchend', onEnd);
        window.removeEventListener('touchcancel', onEnd);
      };
    } else {
      const onMove = (ev: MouseEvent) => updateHeight(ev.clientY);
      const onUp = (ev: MouseEvent) => finishDrag(ev.clientY);
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
      cleanupRef.current = () => {
        document.body.style.userSelect = prevUserSelect;
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };
    }
  };

  const handleProps = {
    onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      beginDrag(event.clientY, 'pointer', event.pointerId, event.currentTarget);
    },
    onTouchStart: (event: ReactTouchEvent<HTMLDivElement>) => {
      if (draggingRef.current) return;
      const touch = event.touches[0];
      if (!touch) return;
      event.stopPropagation();
      beginDrag(touch.clientY, 'touch');
    },
    onMouseDown: (event: ReactMouseEvent<HTMLDivElement>) => {
      if (draggingRef.current || event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      beginDrag(event.clientY, 'mouse');
    },
  };

  return { dragHeight, isResizing: dragHeight !== null, handleProps };
}

function computeBlockedAfterIds(
  stepId: string,
  steps: readonly WorkflowStepSpec[],
): ReadonlySet<string> {
  const blocked = new Set<string>([stepId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const s of steps) {
      if (blocked.has(s.id)) continue;
      if ((s.after ?? []).some((dep) => blocked.has(dep))) {
        blocked.add(s.id);
        changed = true;
      }
    }
  }
  return blocked;
}

const EDGE_STROKE_VAR: Readonly<Record<CanvasEdgeLayout['tone'], string>> = {
  main: 'var(--agent-canvas-main)',
  running: 'var(--agent-canvas-running)',
  succeeded: 'var(--agent-canvas-succeeded)',
  queued: 'var(--agent-canvas-queued)',
  failed: 'var(--agent-canvas-failed)',
  retry: 'var(--agent-canvas-retry)',
};

/** 独立 1 秒计时组件：只局部刷新 mm:ss 等宽文本，避免整张画布与检视面板 Markdown 随每秒滴答重绘抖动。 */
function ElapsedClock({
  startedAt,
  endedAt,
  running,
}: {
  readonly startedAt?: number;
  readonly endedAt?: number;
  readonly running: boolean;
}) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!running || !startedAt) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [running, startedAt]);

  return (
    <span className="inline-block w-[5ch] text-center font-mono tabular-nums">
      {formatElapsedClock(startedAt, endedAt, nowMs)}
    </span>
  );
}

interface SessionCanvasUiCache {
  readonly viewModeOverride?: 'live' | 'draft' | undefined;
  readonly selectedId?: string | undefined;
  readonly selectedDraftId?: string | undefined;
  readonly inspectorTab: InspectorTab;
  readonly manualOffsets: Readonly<Record<string, CanvasPoint>>;
  readonly waveExpandOverrides: Readonly<Record<string, boolean>>;
  readonly transform?: CanvasTransform | undefined;
}

export default function AgentCanvasView() {
  const activeBackendId = useView((s) => s.backends.active);
  const sessionId = useView((s) => s.session.id);
  const activeTabKey = useView((s) => s.tabs.active);
  const sessionScopeKey = resolveWorkflowSessionScope({
    backendId: activeBackendId,
    sessionId,
    tabKey: activeTabKey,
  });
  const [inspectorBodyHeight, setInspectorBodyHeight] = useState<number>(DEFAULT_INSPECTOR_BODY_HEIGHT);
  const [draftInspectorBodyHeight, setDraftInspectorBodyHeight] = useState<number | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const uiCacheRef = useRef<Map<string, SessionCanvasUiCache>>(new Map());

  return (
    <AgentCanvasSessionPane
      key={sessionScopeKey}
      sessionScopeKey={sessionScopeKey}
      uiCacheRef={uiCacheRef}
      inspectorBodyHeight={inspectorBodyHeight}
      setInspectorBodyHeight={setInspectorBodyHeight}
      draftInspectorBodyHeight={draftInspectorBodyHeight}
      setDraftInspectorBodyHeight={setDraftInspectorBodyHeight}
      fullscreen={fullscreen}
      setFullscreen={setFullscreen}
    />
  );
}

function AgentCanvasSessionPane({
  sessionScopeKey,
  uiCacheRef,
  inspectorBodyHeight,
  setInspectorBodyHeight,
  draftInspectorBodyHeight,
  setDraftInspectorBodyHeight,
  fullscreen,
  setFullscreen,
}: {
  readonly sessionScopeKey: string;
  readonly uiCacheRef: { readonly current: Map<string, SessionCanvasUiCache> };
  readonly inspectorBodyHeight: number;
  readonly setInspectorBodyHeight: (next: number) => void;
  readonly draftInspectorBodyHeight: number | null;
  readonly setDraftInspectorBodyHeight: (next: number | null) => void;
  readonly fullscreen: boolean;
  readonly setFullscreen: (next: boolean | ((prev: boolean) => boolean)) => void;
}) {
  const cachedUi = uiCacheRef.current.get(sessionScopeKey);
  const t = useT();
  const locale = useView((s) => s.locale);
  const allSubSessions = useView((s) => s.subSessions.items);
  const backends = useView((s) => s.backends.items);
  const activeBackendId = useView((s) => s.backends.active);
  const activeBackend = useView((s) => s.backends.items.find((b) => b.id === s.backends.active));
  const session = useView((s) => s.session);
  const activeTabKey = useView((s) => s.tabs.active);
  const focusedSubSessionId = useView((s) => s.focusedSubSessionId);
  const maxConcurrency = useView((s) => s.preferences.orchestration?.maxConcurrency ?? 4);
  const savedRecipes = useView((s) => s.preferences.orchestration?.recipes);
  const defaultStandingOrders = useView((s) => s.preferences.orchestration?.defaultStandingOrders);
  const workflowDraft = useView((s) => s.workflowDraft);
  const draftConfig = useDraftOrchestrationConfig();
  const effectiveStandingOrders =
    draftConfig.standingOrders ?? defaultStandingOrders ?? DEFAULT_STANDING_ORDERS;

  const subSessions = useMemo(
    () =>
      matchParentSubSessions(allSubSessions, {
        backendId: activeBackendId,
        sessionId: session.id,
        tabKey: activeTabKey,
      }),
    [allSubSessions, activeBackendId, session.id, activeTabKey],
  );

  const runningCount = subSessions.filter((s) => s.status === 'running').length;
  const succeededCount = subSessions.filter((s) => s.status === 'succeeded').length;
  const queuedCount = subSessions.filter((s) => s.status === 'queued').length;
  const failedCount = subSessions.filter((s) => s.status === 'failed').length;

  const hasDraft = Boolean(workflowDraft && workflowDraft.steps.length > 0);
  const hasLive = subSessions.length > 0;
  const [viewModeOverride, setViewModeOverride] = useState<'live' | 'draft' | undefined>(
    () => cachedUi?.viewModeOverride,
  );
  const isDraftMode = hasDraft && (!hasLive || viewModeOverride !== 'live');

  const builtinRecipes = useMemo(() => getBuiltinWorkflowRecipes(locale), [locale]);
  const quickRecipes = useMemo<readonly WorkflowRecipe[]>(
    () => [...builtinRecipes, ...(savedRecipes ?? [])],
    [builtinRecipes, savedRecipes],
  );

  // 选中节点与底部检视面板状态（按 sessionScopeKey 独立隔离与记忆；默认不选中任何节点，仅选中节点后显示详情框）
  const [selectedId, setSelectedId] = useState<string | undefined>(() => cachedUi?.selectedId);
  const [selectedDraftId, setSelectedDraftId] = useState<string | undefined>(
    () => cachedUi?.selectedDraftId,
  );
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>(() => cachedUi?.inspectorTab ?? 'output');
  const [manualOffsets, setManualOffsets] = useState<Readonly<Record<string, CanvasPoint>>>(
    () => cachedUi?.manualOffsets ?? {},
  );
  const [waveExpandOverrides, setWaveExpandOverrides] = useState<Readonly<Record<string, boolean>>>(
    () => cachedUi?.waveExpandOverrides ?? {},
  );
  const [hoveredNodeId, setHoveredNodeId] = useState<string | undefined>(undefined);
  const rootRef = useRef<HTMLElement>(null);

  const graph = useMemo(
    () =>
      isDraftMode && workflowDraft
        ? buildDraftCanvasGraph(workflowDraft.steps, manualOffsets)
        : buildCanvasGraph(subSessions, manualOffsets, { waveExpandOverrides }),
    [isDraftMode, workflowDraft, subSessions, manualOffsets, waveExpandOverrides],
  );

  // 监听来自侧边栏/底栏的聚焦子会话：若归属历史折叠波次则自动展开该波次
  useEffect(() => {
    if (!focusedSubSessionId) return;
    if (subSessions.some((s) => s.id === focusedSubSessionId)) {
      const ownerWave = graph.waves.find((w) => w.items.some((item) => item.id === focusedSubSessionId));
      if (ownerWave) {
        const isCurrentlyCollapsed = graph.nodes.some(
          (n) => n.kind === 'wave-group' && n.id === ownerWave.id,
        );
        if (isCurrentlyCollapsed) {
          setWaveExpandOverrides((prev) => ({ ...prev, [ownerWave.id]: true }));
        }
      }
      setSelectedId(focusedSubSessionId);
      setViewModeOverride('live');
    }
  }, [focusedSubSessionId, subSessions, graph.waves, graph.nodes]);

  // 仅当用户显式选中有效节点时才显示底部详情抽屉
  const effectiveSelectedId = useMemo(() => {
    if (selectedId === MAIN_NODE_ID) return MAIN_NODE_ID;
    if (selectedId && subSessions.some((s) => s.id === selectedId)) return selectedId;
    return undefined;
  }, [selectedId, subSessions]);

  const selectedDraftStep = useMemo(() => {
    if (!workflowDraft || workflowDraft.steps.length === 0 || !selectedDraftId) return undefined;
    return workflowDraft.steps.find((s) => s.id === selectedDraftId);
  }, [workflowDraft, selectedDraftId]);

  const showLiveInspector = !isDraftMode && Boolean(effectiveSelectedId);
  const showDraftInspector = isDraftMode && Boolean(workflowDraft && selectedDraftStep);

  // 全屏模式支持 Escape 退出
  useEffect(() => {
    if (!fullscreen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setFullscreen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [fullscreen]);

  // 视口尺寸与平移/缩放
  const stageRef = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState<{ width: number; height: number }>({ width: 640, height: 420 });
  const [transform, setTransform] = useState<CanvasTransform>(
    () => cachedUi?.transform ?? { x: 56, y: 200, scale: 1 },
  );
  const hasAutoFittedRef = useRef(Boolean(cachedUi?.transform));

  // 同步当前会话画布 UI 状态到缓存（LRU 上限 16），切换会话再切回时保留本会话画布
  useEffect(() => {
    const cache = uiCacheRef.current;
    cache.delete(sessionScopeKey);
    cache.set(sessionScopeKey, {
      viewModeOverride,
      selectedId,
      selectedDraftId,
      inspectorTab,
      manualOffsets,
      waveExpandOverrides,
      transform,
    });
    while (cache.size > MAX_UI_CACHE_SESSIONS) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }
  }, [
    uiCacheRef,
    sessionScopeKey,
    viewModeOverride,
    selectedId,
    selectedDraftId,
    inspectorTab,
    manualOffsets,
    waveExpandOverrides,
    transform,
  ]);

  const fitView = useCallback(
    (nodesToFit: readonly CanvasNodeLayout[] = graph.nodes) => {
      const rect = stageRef.current?.getBoundingClientRect();
      const w = rect && rect.width > 0 ? rect.width : viewport.width;
      const h = rect && rect.height > 0 ? rect.height : viewport.height;
      setTransform(computeFitTransform(nodesToFit, w, h, 0));
    },
    [graph.nodes, viewport.width, viewport.height],
  );

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const syncSize = () => {
      const rect = el.getBoundingClientRect();
      const nextW = Math.round(rect.width);
      const nextH = Math.round(rect.height);
      if (nextW <= 0 || nextH <= 0) return;
      setViewport((prev) =>
        Math.abs(prev.width - nextW) < 2 && Math.abs(prev.height - nextH) < 2
          ? prev
          : { width: nextW, height: nextH },
      );
    };
    syncSize();
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(syncSize);
      observer.observe(el);
      return () => observer.disconnect();
    }
    return undefined;
  }, [fullscreen]);

  const graphNodesRef = useRef(graph.nodes);
  graphNodesRef.current = graph.nodes;
  const hasManualOffsets = Object.keys(manualOffsets).length > 0;

  const hasCollapsedWaves = useMemo(
    () => !isDraftMode && graph.nodes.some((n) => n.kind === 'wave-group'),
    [isDraftMode, graph.nodes],
  );
  const waveLayoutKey = useMemo(
    () =>
      graph.nodes
        .filter((n) => n.kind === 'wave-group')
        .map((n) => n.id)
        .join(','),
    [graph.nodes],
  );

  // 首次加载、模式/节点数量/波次折叠态或视口/全屏尺寸变化时自动适配画布（忽略内容流式增长）
  const graphSignature = `${isDraftMode ? 'draft' : 'live'}:${graph.nodes.length}:${waveLayoutKey}:${fullscreen ? 'fs' : 'dock'}:${viewport.width}:${viewport.height}`;
  useEffect(() => {
    if (!hasAutoFittedRef.current || !hasManualOffsets) {
      hasAutoFittedRef.current = true;
      setTransform(computeFitTransform(graphNodesRef.current, viewport.width, viewport.height, 0));
    }
  }, [graphSignature, hasManualOffsets, viewport.width, viewport.height]);

  const handleToggleWave = useCallback(
    (waveId: string, nextExpanded: boolean) => {
      setWaveExpandOverrides((prev) => ({ ...prev, [waveId]: nextExpanded }));
      if (!nextExpanded && effectiveSelectedId) {
        const collapsingWave = graph.waves.find((w) => w.id === waveId);
        if (collapsingWave?.items.some((item) => item.id === effectiveSelectedId)) {
          setSelectedId(undefined);
        }
      }
      setHoveredNodeId(undefined);
    },
    [effectiveSelectedId, graph.waves],
  );

  const handleToggleAllWaves = useCallback(() => {
    if (hasCollapsedWaves) {
      const next: Record<string, boolean> = {};
      for (const w of graph.waves) {
        next[w.id] = true;
      }
      setWaveExpandOverrides(next);
    } else {
      setWaveExpandOverrides({});
      if (effectiveSelectedId && effectiveSelectedId !== MAIN_NODE_ID) {
        const owner = graph.waves.find((w) => w.items.some((item) => item.id === effectiveSelectedId));
        if (owner?.defaultCollapsed) {
          setSelectedId(undefined);
        }
      }
    }
    setHoveredNodeId(undefined);
  }, [hasCollapsedWaves, graph.waves, effectiveSelectedId]);

  const handleAutoLayout = useCallback(() => {
    setManualOffsets({});
    const fresh =
      isDraftMode && workflowDraft
        ? buildDraftCanvasGraph(workflowDraft.steps, {})
        : buildCanvasGraph(subSessions, {}, { waveExpandOverrides });
    fitView(fresh.nodes);
  }, [isDraftMode, workflowDraft, subSessions, waveExpandOverrides, fitView]);

  // 画布平移拖拽（轻点空白区域取消节点选中并收起详情框）
  const panStateRef = useRef<{
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    moved: boolean;
  } | null>(null);
  const [isPanning, setIsPanning] = useState(false);

  const onStagePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== undefined && event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    // 忽略来自 React Portal（如右键菜单 ContextMenu、Popover）的冒泡事件，防止 setPointerCapture 劫持菜单点击
    if (!target || !event.currentTarget.contains(target)) return;
    if (target.closest('[data-canvas-interactive="true"], [role="menu"], [role="menuitem"]')) return;
    panStateRef.current = {
      startX: event.clientX,
      startY: event.clientY,
      origX: transform.x,
      origY: transform.y,
      moved: false,
    };
    setIsPanning(true);
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const onStagePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const pan = panStateRef.current;
    if (!pan) return;
    if (!pan.moved && Math.hypot(event.clientX - pan.startX, event.clientY - pan.startY) > 4) {
      pan.moved = true;
    }
    setTransform((prev) => ({
      ...prev,
      x: Math.round(pan.origX + (event.clientX - pan.startX)),
      y: Math.round(pan.origY + (event.clientY - pan.startY)),
    }));
  };

  const onStagePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const pan = panStateRef.current;
    if (!pan) return;
    panStateRef.current = null;
    setIsPanning(false);
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    if (!pan.moved) {
      if (isDraftMode) {
        setSelectedDraftId(undefined);
        selectWorkflowDraftStep(undefined);
      } else {
        setSelectedId(undefined);
      }
    }
  };

  // 滚轮缩放（以指针位置为中心）
  const onStageWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    if (!target || !event.currentTarget.contains(target)) return;
    if (target.closest('[data-canvas-inspector="true"]')) return;
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect) return;
    const step = event.deltaY < 0 ? 0.1 : -0.1;
    const pointerX = event.clientX - rect.left;
    const pointerY = event.clientY - rect.top;
    setTransform((prev) => {
      const nextScale = Math.max(0.5, Math.min(1.5, Math.round((prev.scale + step) * 20) / 20));
      if (nextScale === prev.scale) return prev;
      const ratio = nextScale / prev.scale;
      return {
        scale: nextScale,
        x: Math.round(pointerX - (pointerX - prev.x) * ratio),
        y: Math.round(pointerY - (pointerY - prev.y) * ratio),
      };
    });
  };

  // 胶囊节点拖拽与点击选中
  const dragNodeRef = useRef<{
    id: string;
    startX: number;
    startY: number;
    origOffset: CanvasPoint;
    moved: boolean;
  } | null>(null);
  const lastDraggedNodeIdRef = useRef<string | null>(null);

  const onNodePointerDown = (node: CanvasNodeLayout, event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== undefined && event.button !== 0) return;
    event.stopPropagation();
    lastDraggedNodeIdRef.current = null;
    dragNodeRef.current = {
      id: node.id,
      startX: event.clientX,
      startY: event.clientY,
      origOffset: manualOffsets[node.id] ?? { x: 0, y: 0 },
      moved: false,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const onNodePointerMove = (node: CanvasNodeLayout, event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragNodeRef.current;
    if (!drag || drag.id !== node.id) return;
    const dx = (event.clientX - drag.startX) / transform.scale;
    const dy = (event.clientY - drag.startY) / transform.scale;
    if (!drag.moved && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) > 4) {
      drag.moved = true;
    }
    if (!drag.moved) return;
    setManualOffsets((prev) => ({
      ...prev,
      [node.id]: {
        x: drag.origOffset.x + dx,
        y: drag.origOffset.y + dy,
      },
    }));
  };

  const onNodePointerUp = (node: CanvasNodeLayout, event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragNodeRef.current;
    if (!drag || drag.id !== node.id) return;
    if (drag.moved) {
      lastDraggedNodeIdRef.current = node.id;
    }
    dragNodeRef.current = null;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
  };

  const onNodeClick = (node: CanvasNodeLayout, event: ReactMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (dragNodeRef.current?.moved || lastDraggedNodeIdRef.current === node.id) {
      lastDraggedNodeIdRef.current = null;
      return;
    }
    if (node.kind === 'wave-group' && node.wave) {
      handleToggleWave(node.wave.id, true);
      return;
    }
    if (node.kind === 'draft' && node.draftStep) {
      setSelectedDraftId(node.draftStep.id);
      selectWorkflowDraftStep(node.draftStep.id);
      return;
    }
    if (!isDraftMode) {
      setSelectedId(node.id);
    }
  };

  const handleStartOrchestrate = () => {
    if (hasDraft) {
      setViewModeOverride('draft');
      return;
    }
    addWorkflowDraftStep({ after: [] });
    setSelectedDraftId(undefined);
    setViewModeOverride('draft');
  };

  const handleAddDraftRootStep = () => {
    addWorkflowDraftStep({ after: [] });
  };

  const handleAddDraftAfterStep = (afterId: string) => {
    addWorkflowDraftStep({ after: [afterId] });
  };

  const handleDeleteDraftStep = (stepId: string) => {
    if (selectedDraftId === stepId) {
      setSelectedDraftId(undefined);
    }
    removeWorkflowDraftStep(stepId);
  };

  const handleClearDraft = () => {
    clearWorkflowDraft();
    setSelectedDraftId(undefined);
    setViewModeOverride(undefined);
  };

  const handleSelectFormation = (formation: OrchestrationFormation) => {
    if (!workflowDraft) return;
    setDraftFormation(formation);
    setWorkflowDraft({
      ...workflowDraft,
      steps: applyFormationToSteps(workflowDraft.steps, formation),
    });
  };

  const handlePrepareBriefing = () => {
    if (!workflowDraft || workflowDraft.steps.length === 0) return;
    const goal =
      workflowDraft.recipeName ||
      session.title ||
      workflowDraft.steps.map((s) => s.label).join(' → ') ||
      t('orchestration.briefing.title');
    postToHost({
      type: 'prepareOrchestrationBriefing',
      payload: {
        goal,
        ...(draftConfig.formation ? { formation: draftConfig.formation } : {}),
        steps: workflowDraft.steps.slice(0, 12).map((s) => ({
          ...s,
          label: s.label.trim() || s.backendId,
          ...(s.after ? { after: [...s.after] } : {}),
        })),
        standingOrders: effectiveStandingOrders,
        ...(session.id ? { parentSessionId: session.id } : {}),
        ...(activeTabKey ? { parentTabKey: activeTabKey } : {}),
      },
    });
  };

  const mainBackendId = activeBackend?.id ?? activeBackendId ?? 'dsh';
  const mainBackendName = activeBackend?.name ?? mainBackendId;
  const mainStatusLabel = isDraftMode
    ? t('wb.canvas.draftBadge')
    : runningCount > 0 || queuedCount > 0
      ? t('wb.canvas.mainWaiting')
      : session.running
        ? t('wb.canvas.mainRunning')
        : succeededCount > 0
          ? t('wb.canvas.mainAggregated')
          : t('wb.canvas.mainIdle');

  const selectedSub =
    effectiveSelectedId && effectiveSelectedId !== MAIN_NODE_ID
      ? subSessions.find((s) => s.id === effectiveSelectedId)
      : undefined;

  const formatEdgeLabel = (edge: CanvasEdgeLayout): string => {
    switch (edge.kind) {
      case 'dispatch-prompt':
        return edge.charCount !== undefined
          ? t('wb.canvas.edgePrompt', formatCompactChars(edge.charCount, locale))
          : t('wb.canvas.draftBadge');
      case 'dispatch-parallel':
        return t('wb.canvas.edgeParallel');
      case 'dispatch-bus':
        return t('wb.canvas.edgeParallelCount', edge.count ?? 0);
      case 'dispatch-branch':
      case 'wave-link':
        return '';
      case 'return':
        return edge.charCount
          ? t('wb.canvas.edgeReturn', formatCompactChars(edge.charCount, locale))
          : t('wb.canvas.edgeReturnDone');
      case 'after':
        return t('wb.canvas.edgeAfter');
      case 'retry':
        return t('wb.canvas.edgeRetry');
    }
  };

  const activeFocusId = !isDraftMode ? (hoveredNodeId ?? effectiveSelectedId) : undefined;
  const visibleEdges = useMemo(
    () =>
      graph.edges.filter((edge) => {
        if (!edge.hoverOnly) return true;
        if (!activeFocusId) return false;
        return (
          edge.sourceId === activeFocusId ||
          Boolean(edge.relatedNodeIds?.includes(activeFocusId))
        );
      }),
    [graph.edges, activeFocusId],
  );
  const isEdgeRelatedToFocus = (edge: CanvasEdgeLayout): boolean => {
    if (!activeFocusId) return false;
    return (
      edge.sourceId === activeFocusId ||
      edge.targetId === activeFocusId ||
      Boolean(edge.relatedNodeIds?.includes(activeFocusId))
    );
  };

  const summaryText =
    t('wb.canvas.summary', runningCount, succeededCount, queuedCount) +
    (failedCount > 0 ? t('wb.canvas.summaryFailed', failedCount) : '');

  const clampInspectorHeight = useCallback((raw: number): number => {
    const containerHeight = rootRef.current?.getBoundingClientRect().height ?? 0;
    const maxHeight =
      containerHeight > 0 ? Math.max(220, Math.floor(containerHeight * 0.65)) : 520;
    return Math.max(MIN_INSPECTOR_BODY_HEIGHT, Math.min(maxHeight, Math.round(raw)));
  }, []);

  const clampDraftInspectorHeight = useCallback((raw: number): number => {
    const containerHeight = rootRef.current?.getBoundingClientRect().height ?? 0;
    const maxHeight =
      containerHeight > 0 ? Math.max(220, Math.floor(containerHeight * 0.68)) : 520;
    return Math.max(MIN_DRAFT_INSPECTOR_BODY_HEIGHT, Math.min(maxHeight, Math.round(raw)));
  }, []);

  const autoDraftEditorMaxHeight = useMemo(() => {
    const maxByViewport = Math.floor(viewport.height * 0.36);
    return Math.max(96, Math.min(220, maxByViewport > 0 ? maxByViewport : 160));
  }, [viewport.height]);

  const showModeToggle = hasDraft && hasLive;
  const backendNameById = useMemo(
    () => new Map<string, string>(backends.map((b) => [b.id, b.name])),
    [backends],
  );

  return (
    <section
      ref={rootRef}
      data-testid="agent-canvas-view"
      data-session-scope={sessionScopeKey}
      data-fullscreen={fullscreen ? 'true' : 'false'}
      data-canvas-mode={isDraftMode ? 'draft' : 'live'}
      aria-label={t('wb.canvas.title')}
      className={cn(
        'agent-canvas-surface relative flex min-h-0 flex-1 flex-col overflow-hidden select-none',
        fullscreen && 'fixed inset-0 z-50 h-dvh w-screen',
      )}
    >
      {/* 顶部悬浮 HUD：模式切换 + 摘要/草稿工具 | 配方/清空/编排 + 自动排版 / 适应画布 / 全屏 */}
      <div
        data-canvas-interactive="true"
        className="pointer-events-none absolute inset-x-0 top-0 z-20 flex flex-wrap items-center justify-between gap-2 p-3"
      >
        <div className="pointer-events-auto flex flex-wrap items-center gap-1.5">
          {showModeToggle ? (
            <div className="surface-glass inline-flex items-center gap-0.5 rounded-control border border-line/75 p-0.5 shadow-2xs">
              <Button
                type="button"
                variant={isDraftMode ? 'ghost' : 'secondary'}
                size="xs"
                data-testid="agent-canvas-mode-live"
                aria-pressed={!isDraftMode}
                onClick={() => setViewModeOverride('live')}
              >
                {t('wb.canvas.modeLive')}
              </Button>
              <Button
                type="button"
                variant={isDraftMode ? 'secondary' : 'ghost'}
                size="xs"
                data-testid="agent-canvas-mode-draft"
                aria-pressed={isDraftMode}
                onClick={() => setViewModeOverride('draft')}
              >
                {t('wb.canvas.modeDraft')}
              </Button>
            </div>
          ) : null}

          {isDraftMode && workflowDraft ? (
            <>
              <Button
                type="button"
                variant="outline"
                size="xs"
                data-testid="canvas-draft-mode-toggle"
                className="surface-glass gap-1 border-line/75 text-ink-2 hover:text-ink"
                onClick={() =>
                  setWorkflowDraftMode(workflowDraft.mode === 'guided' ? 'direct' : 'guided')
                }
              >
                <WorkflowIcon className="size-3" />
                <span>
                  {workflowDraft.mode === 'guided'
                    ? t('composer.flowModeGuided')
                    : t('composer.flowModeDirect')}
                </span>
              </Button>
              <Button
                type="button"
                variant="outline"
                size="xs"
                data-testid="canvas-draft-add-step"
                className="surface-glass gap-1 border-line/75 text-ink-2 hover:text-ink"
                onClick={handleAddDraftRootStep}
              >
                <PlusIcon className="size-3" />
                <span>{t('wb.canvas.draftAddStep')}</span>
              </Button>
              <div className="surface-glass inline-flex items-center rounded-control border border-line/75 p-0.5 shadow-2xs">
                <FormationPresetBar
                  value={draftConfig.formation}
                  onSelect={handleSelectFormation}
                />
              </div>
              <StandingOrdersPopover
                value={effectiveStandingOrders}
                onChange={setDraftStandingOrders}
                side="bottom"
                align="start"
                triggerClassName="surface-glass border border-line/75 shadow-2xs"
              />
              <Button
                type="button"
                variant="default"
                size="xs"
                data-testid="canvas-draft-briefing"
                className="gap-1 shadow-2xs"
                onClick={handlePrepareBriefing}
              >
                <ShieldCheckIcon className="size-3" />
                <span>{t('orchestration.briefing.title')}</span>
              </Button>
            </>
          ) : (
            <>
              <div
                data-testid="agent-canvas-summary"
                className="surface-glass inline-flex h-ctl-xs items-center rounded-control border border-line/75 px-2.5 text-caption text-ink-2 tabular-nums shadow-2xs"
              >
                {summaryText}
              </div>
              <div
                data-testid="agent-canvas-concurrency"
                className="surface-glass inline-flex h-ctl-xs items-center rounded-control border border-line/75 px-2.5 text-caption text-ink-2 tabular-nums shadow-2xs"
              >
                {t('wb.canvas.concurrency', runningCount, maxConcurrency)}
              </div>
            </>
          )}
        </div>

        <div className="pointer-events-auto flex flex-wrap items-center gap-1.5">
          {isDraftMode && workflowDraft ? (
            <>
              <SaveRecipePopover
                defaultName={workflowDraft.recipeName || session.title || 'my-workflow'}
                defaultTitle={
                  quickRecipes.find((r) => r.name === workflowDraft.recipeName)?.title ||
                  session.title ||
                  workflowDraft.recipeName ||
                  ''
                }
                mode={workflowDraft.mode}
                getSteps={() => workflowDraft.steps}
                {...(draftConfig.formation ? { formation: draftConfig.formation } : {})}
                standingOrders={effectiveStandingOrders}
              />
              <Button
                type="button"
                variant="outline"
                size="xs"
                data-testid="canvas-draft-clear"
                className="surface-glass gap-1 border-line/75 text-ink-2 hover:text-ink"
                onClick={handleClearDraft}
              >
                <TrashIcon className="size-3" />
                <span>{t('wb.canvas.draftClear')}</span>
              </Button>
            </>
          ) : (
            <>
              <Button
                type="button"
                variant="outline"
                size="xs"
                data-testid="canvas-start-orchestrate"
                className="surface-glass gap-1 border-line/75 text-ink-2 hover:text-ink"
                onClick={handleStartOrchestrate}
              >
                <PlusIcon className="size-3" />
                <span>{t('wb.canvas.draftStartOrchestrate')}</span>
              </Button>
              {hasLive ? (
                <SaveRecipePopover
                  defaultName={session.title || 'live-workflow'}
                  defaultTitle={session.title || ''}
                  mode="guided"
                  getSteps={() => extractDraftFromSubSessions(subSessions)}
                  {...(draftConfig.formation ? { formation: draftConfig.formation } : {})}
                  standingOrders={effectiveStandingOrders}
                />
              ) : null}
            </>
          )}

          {!isDraftMode && graph.waves.length > 1 ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-testid="agent-canvas-toggle-waves"
              className="surface-glass gap-1 border-line/75 text-ink-2 hover:text-ink"
              onClick={handleToggleAllWaves}
            >
              {hasCollapsedWaves ? (
                <LayersIcon className="size-3" />
              ) : (
                <CollapseAllIcon className="size-3" />
              )}
              <span>
                {hasCollapsedWaves
                  ? t('wb.canvas.waveExpandAll', graph.waves.length)
                  : t('wb.canvas.waveCollapseHistory')}
              </span>
            </Button>
          ) : null}

          <Button
            type="button"
            variant="outline"
            size="xs"
            data-testid="agent-canvas-auto-layout"
            className="surface-glass gap-1 border-line/75 text-ink-2 hover:text-ink"
            onClick={handleAutoLayout}
          >
            <DashboardIcon className="size-3" />
            <span>{t('wb.canvas.autoLayout')}</span>
          </Button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-testid="agent-canvas-fit-view"
            className="surface-glass gap-1 border-line/75 text-ink-2 hover:text-ink"
            onClick={() => fitView()}
          >
            <ScanIcon className="size-3" />
            <span>{t('wb.canvas.fitView')}</span>
          </Button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-testid="agent-canvas-fullscreen"
            className="surface-glass gap-1 border-line/75 text-ink-2 hover:text-ink"
            onClick={() => setFullscreen((prev) => !prev)}
          >
            {fullscreen ? <MinimizeIcon className="size-3" /> : <MaximizeIcon className="size-3" />}
            <span>{fullscreen ? t('wb.canvas.exitFullscreen') : t('wb.canvas.fullscreen')}</span>
          </Button>
        </div>
      </div>

      {/* 交互式拓扑舞台（平移 + 滚轮缩放 + SVG 光导连线 + 胶囊节点） */}
      <div
        ref={stageRef}
        data-testid="agent-canvas-stage"
        onPointerDown={onStagePointerDown}
        onPointerMove={onStagePointerMove}
        onPointerUp={onStagePointerUp}
        onPointerCancel={onStagePointerUp}
        onWheel={onStageWheel}
        className={cn(
          'relative min-h-0 flex-1 overflow-hidden touch-none',
          isPanning ? 'cursor-grabbing' : 'cursor-grab',
        )}
      >
        <div
          className="absolute top-0 left-0 origin-top-left"
          style={{
            // 仅在非 1:1 缩放时叠加 scale，并使用整数 2D translate 避免 Chromium 3D 纹理重采样导致文字发虚
            transform:
              Math.abs(transform.scale - 1) < 0.001
                ? `translate(${Math.round(transform.x)}px, ${Math.round(transform.y)}px)`
                : `translate(${Math.round(transform.x)}px, ${Math.round(transform.y)}px) scale(${transform.scale})`,
          }}
        >
          {/* SVG 有向光导连线层 */}
          <svg
            aria-hidden="true"
            className="pointer-events-none absolute top-0 left-0 overflow-visible"
            width={1}
            height={1}
          >
            <defs>
              {(['main', 'running', 'succeeded', 'queued', 'failed', 'retry'] as const).map((tone) => (
                <marker
                  key={tone}
                  id={`agent-canvas-arrow-${tone}`}
                  viewBox="0 0 10 10"
                  refX="8.5"
                  refY="5"
                  markerWidth="6.5"
                  markerHeight="6.5"
                  orient="auto-start-reverse"
                >
                  <path
                    d="M 1.5 1.5 L 8.5 5 L 1.5 8.5"
                    fill="none"
                    stroke={EDGE_STROKE_VAR[tone]}
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </marker>
              ))}
            </defs>

            {visibleEdges.map((edge) => {
              const stroke = EDGE_STROKE_VAR[edge.tone];
              const isRelated = isEdgeRelatedToFocus(edge);
              const isDimmed = activeFocusId !== undefined && !isRelated;
              const isBus = edge.kind === 'dispatch-bus';
              const isBranch = edge.kind === 'dispatch-branch';
              return (
                <g
                  key={edge.id}
                  data-testid={`canvas-edge-${edge.id}`}
                  data-edge-kind={edge.kind}
                  data-focused={isRelated ? 'true' : 'false'}
                  style={{ opacity: isDimmed ? 0.16 : 1, transition: 'opacity 150ms ease' }}
                >
                  {/* 底轨曲线 */}
                  <path
                    d={edge.path}
                    fill="none"
                    stroke={stroke}
                    strokeOpacity={isRelated ? 0.92 : edge.active ? 0.58 : edge.dashed ? 0.45 : 0.62}
                    strokeWidth={isRelated ? 2.25 : edge.active ? 2 : 1.5}
                    strokeDasharray={edge.dashed ? '5 5' : undefined}
                    markerEnd={isBus ? undefined : `url(#agent-canvas-arrow-${edge.tone})`}
                  />
                  {/* 运行中数据流光脉冲叠加层 */}
                  {edge.active ? (
                    <path
                      d={edge.path}
                      fill="none"
                      stroke={stroke}
                      strokeWidth={2.25}
                      strokeLinecap="round"
                      strokeDasharray="6 22"
                      className="agent-canvas-edge-flow"
                    />
                  ) : null}
                  {/* 起点接口微光点（汇流分叉共用汇流点，不重复叠画） */}
                  {!isBranch ? (
                    <circle cx={edge.startX} cy={edge.startY} r={2.8} fill={stroke} fillOpacity={0.85} />
                  ) : null}
                  {isBus ? (
                    <circle cx={edge.endX} cy={edge.endY} r={3.4} fill={stroke} fillOpacity={0.9} />
                  ) : null}
                  {edge.active && !isBranch ? (
                    <circle cx={edge.labelX} cy={edge.labelY} r={3.2} fill={stroke} />
                  ) : null}
                </g>
              );
            })}
          </svg>

          {/* 连线数据流胶囊标签（过滤汇流分叉等 hideLabel 边，聚焦节点时淡化非关联标签） */}
          {visibleEdges.map((edge) => {
            if (edge.hideLabel) return null;
            const label = formatEdgeLabel(edge);
            if (!label) return null;
            const isDimmed = activeFocusId !== undefined && !isEdgeRelatedToFocus(edge);
            return (
              <div
                key={`label-${edge.id}`}
                data-testid={`canvas-edge-label-${edge.id}`}
                className={cn(
                  'agent-canvas-edge-pill pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 rounded-full px-2.5 py-0.5 text-micro leading-4 font-medium whitespace-nowrap text-ink-2 tabular-nums shadow-2xs transition-opacity duration-150',
                  isDimmed && 'opacity-20',
                )}
                style={{ left: `${Math.round(edge.labelX)}px`, top: `${Math.round(edge.labelY)}px` }}
              >
                {label}
              </div>
            );
          })}

          {/* 展开波次顶部标题与收起控制条 */}
          {!isDraftMode
            ? graph.waveHeaders.map((header) => (
                <div
                  key={`wave-header-${header.waveId}`}
                  data-canvas-interactive="true"
                  data-testid={`canvas-wave-header-${header.waveId}`}
                  style={{
                    left: `${header.x}px`,
                    top: `${header.y}px`,
                    width: `${header.width}px`,
                  }}
                  className="absolute flex items-center justify-between gap-2 px-1"
                >
                  <span className="inline-flex min-w-0 items-center gap-1.5 text-micro font-medium text-ink-3 tabular-nums">
                    <LayersIcon className="size-3 shrink-0 text-ink-4" aria-hidden="true" />
                    <span className="truncate">
                      {t('wb.canvas.waveLabel', header.wave.index, header.wave.items.length)}
                    </span>
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    data-canvas-interactive="true"
                    data-testid={`canvas-wave-collapse-${header.waveId}`}
                    className="shrink-0 px-1.5 text-micro text-ink-3 hover:text-ink"
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleToggleWave(header.waveId, false);
                    }}
                  >
                    {t('wb.canvas.waveCollapse')}
                  </Button>
                </div>
              ))
            : null}

          {/* 胶囊节点层：全部内置底层智能体 BackendLogo 图标，支持右键上下文菜单 */}
          {graph.nodes.map((node) => {
            if (node.kind === 'main') {
              const isSelected = !isDraftMode && effectiveSelectedId === node.id;
              const activeParentKey =
                session.id && activeBackendId
                  ? `${activeBackendId}:${session.id}`
                  : activeTabKey
                    ? `tab:${activeTabKey}`
                    : subSessions[0]?.parentKey;
              const activeSubCount = subSessions.filter((s) => s.status === 'running' || s.status === 'queued').length;
              const terminalSubCount = subSessions.length - activeSubCount;
              return (
                <div
                  key={node.id}
                  style={{
                    left: `${node.x}px`,
                    top: `${node.y}px`,
                    width: `${node.width}px`,
                    height: `${node.height}px`,
                  }}
                  className="absolute"
                >
                  <ContextMenu>
                    <ContextMenuTrigger asChild>
                      <button
                        type="button"
                        data-canvas-interactive="true"
                        data-testid="canvas-node-main"
                        data-node-tone="main"
                        data-selected={isSelected ? 'true' : 'false'}
                        onPointerDown={(e) => onNodePointerDown(node, e)}
                        onPointerMove={(e) => onNodePointerMove(node, e)}
                        onPointerUp={(e) => onNodePointerUp(node, e)}
                        onMouseEnter={() => setHoveredNodeId(MAIN_NODE_ID)}
                        onMouseLeave={() => setHoveredNodeId((cur) => (cur === MAIN_NODE_ID ? undefined : cur))}
                        onClick={(e) => onNodeClick(node, e)}
                        title={`${t('wb.canvas.mainAgent')} · ${mainBackendName}`}
                        className={cn(
                          'agent-canvas-node agent-canvas-node--main flex h-full w-full items-center gap-2.5 px-3 text-left text-ink',
                          isSelected && 'agent-canvas-node--selected',
                        )}
                      >
                        <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-full bg-surface/65 ring-1 ring-white/10">
                          <BackendLogo backend={{ id: mainBackendId, name: mainBackendName }} size="sm" />
                        </span>
                        <span className="min-w-0 flex-1 truncate text-body-sm font-medium text-ink">
                          {t('wb.canvas.mainAgent')} · {mainBackendName}
                        </span>
                        <span className="agent-canvas-badge agent-canvas-badge--main shrink-0 px-2 py-0.5 text-micro leading-4 font-medium whitespace-nowrap">
                          {mainStatusLabel}
                        </span>
                      </button>
                    </ContextMenuTrigger>
                    <ContextMenuContent
                      className="w-48"
                      data-canvas-interactive="true"
                      data-testid="canvas-context-menu-main"
                      onPointerDown={(e) => e.stopPropagation()}
                    >
                      {isDraftMode ? (
                        <>
                          <ContextMenuItem
                            data-testid="canvas-ctx-add-parallel"
                            onSelect={handleAddDraftRootStep}
                          >
                            <PlusIcon className="size-3.5" />
                            <span>{t('wb.canvas.draftAddParallel')}</span>
                          </ContextMenuItem>
                          <ContextMenuSeparator />
                          <ContextMenuItem
                            variant="destructive"
                            data-testid="canvas-ctx-clear-draft"
                            onSelect={handleClearDraft}
                          >
                            <TrashIcon className="size-3.5" />
                            <span>{t('wb.canvas.draftClear')}</span>
                          </ContextMenuItem>
                        </>
                      ) : (
                        <>
                          <ContextMenuItem
                            onSelect={() => {
                              setSelectedId(MAIN_NODE_ID);
                            }}
                          >
                            <EyeIcon className="size-3.5" />
                            <span>{t('wb.canvas.context.inspect')}</span>
                          </ContextMenuItem>
                          <ContextMenuItem onSelect={handleStartOrchestrate}>
                            <WorkflowIcon className="size-3.5" />
                            <span>{t('wb.canvas.draftStartOrchestrate')}</span>
                          </ContextMenuItem>
                          {activeSubCount > 0 || terminalSubCount > 0 ? <ContextMenuSeparator /> : null}
                          {activeSubCount > 0 ? (
                            <ContextMenuItem
                              variant="destructive"
                              onSelect={() =>
                                postToHost({
                                  type: 'stopAllSubSessions',
                                  payload: activeParentKey ? { parentKey: activeParentKey } : {},
                                })
                              }
                            >
                              <StopIcon className="size-3.5" />
                              <span>{t('subsession.stopAll')}</span>
                            </ContextMenuItem>
                          ) : null}
                          {terminalSubCount > 0 ? (
                            <ContextMenuItem
                              onSelect={() =>
                                postToHost({
                                  type: 'clearCompletedSubSessions',
                                  payload: activeParentKey ? { parentKey: activeParentKey } : {},
                                })
                              }
                            >
                              <TrashIcon className="size-3.5" />
                              <span>{t('subsession.clearCompleted')}</span>
                            </ContextMenuItem>
                          ) : null}
                        </>
                      )}
                    </ContextMenuContent>
                  </ContextMenu>
                  {isDraftMode ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="icon-xs"
                      data-canvas-interactive="true"
                      data-testid="canvas-port-add-root"
                      aria-label={t('wb.canvas.draftAddParallel')}
                      title={t('wb.canvas.draftAddParallel')}
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleAddDraftRootStep();
                      }}
                      className="absolute top-1/2 -right-3.5 z-10 -translate-y-1/2 rounded-full border-line-strong bg-surface text-ink-2 shadow-2xs hover:border-brand hover:bg-accent-tint hover:text-accent-ink"
                    >
                      <PlusIcon className="size-3" />
                    </Button>
                  ) : null}
                </div>
              );
            }

            if (node.kind === 'draft' && node.draftStep) {
              const step = node.draftStep;
              const isSelected = selectedDraftStep?.id === step.id;
              const backendName = backendNameById.get(step.backendId) ?? step.backendId;
              const tooltip = [step.label, backendName, step.model, step.permission]
                .filter(Boolean)
                .join(' · ');

              return (
                <div
                  key={node.id}
                  style={{
                    left: `${node.x}px`,
                    top: `${node.y}px`,
                    width: `${node.width}px`,
                    height: `${node.height}px`,
                  }}
                  className="group/node absolute"
                >
                  <ContextMenu>
                    <ContextMenuTrigger asChild>
                      <button
                        type="button"
                        data-canvas-interactive="true"
                        data-testid={`canvas-node-${step.id}`}
                        data-node-tone="draft"
                        data-backend-id={step.backendId}
                        data-selected={isSelected ? 'true' : 'false'}
                        onPointerDown={(e) => onNodePointerDown(node, e)}
                        onPointerMove={(e) => onNodePointerMove(node, e)}
                        onPointerUp={(e) => onNodePointerUp(node, e)}
                        onClick={(e) => onNodeClick(node, e)}
                        title={tooltip}
                        className={cn(
                          'agent-canvas-node agent-canvas-node--draft flex h-full w-full items-center gap-2.5 pl-3 pr-4 text-left text-ink',
                          isSelected && 'agent-canvas-node--selected',
                        )}
                      >
                        <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-full bg-surface/65 ring-1 ring-line/45">
                          <BackendLogo backend={{ id: step.backendId, name: backendName }} size="sm" />
                        </span>
                        <span className="min-w-0 flex-1 truncate text-body-sm font-medium text-ink">
                          {step.label}
                        </span>
                        <span className="agent-canvas-badge agent-canvas-badge--draft max-w-28 shrink-0 truncate px-2 py-0.5 text-micro leading-4 font-medium whitespace-nowrap">
                          {step.model || t('wb.canvas.draftBadge')}
                        </span>
                      </button>
                    </ContextMenuTrigger>
                    <ContextMenuContent
                      className="w-48"
                      data-canvas-interactive="true"
                      data-testid={`canvas-context-menu-${step.id}`}
                      onPointerDown={(e) => e.stopPropagation()}
                    >
                      <ContextMenuItem
                        data-testid={`canvas-ctx-config-${step.id}`}
                        onSelect={() => {
                          setSelectedDraftId(step.id);
                          selectWorkflowDraftStep(step.id);
                        }}
                      >
                        <EyeIcon className="size-3.5" />
                        <span>{t('wb.canvas.draftStepConfig')}</span>
                      </ContextMenuItem>
                      <ContextMenuItem
                        data-testid={`canvas-ctx-add-after-${step.id}`}
                        onSelect={() => handleAddDraftAfterStep(step.id)}
                      >
                        <PlusIcon className="size-3.5" />
                        <span>{t('composer.flowAddDownstream')}</span>
                      </ContextMenuItem>
                      <ContextMenuItem
                        data-testid={`canvas-ctx-duplicate-${step.id}`}
                        onSelect={() => {
                          addWorkflowDraftStep({
                            backendId: step.backendId,
                            ...(step.agentId ? { agentId: step.agentId } : {}),
                            label: step.label,
                            ...(step.model ? { model: step.model } : {}),
                            ...(step.reasoningEffort ? { reasoningEffort: step.reasoningEffort } : {}),
                            ...(step.permission ? { permission: step.permission } : {}),
                            ...(step.rolePrompt ? { rolePrompt: step.rolePrompt } : {}),
                            ...(step.after?.length ? { after: step.after } : {}),
                          });
                        }}
                      >
                        <CopyIcon className="size-3.5" />
                        <span>{t('wb.canvas.context.duplicate')}</span>
                      </ContextMenuItem>
                      <ContextMenuSeparator />
                      <ContextMenuItem
                        variant="destructive"
                        data-testid={`canvas-ctx-delete-${step.id}`}
                        onSelect={() => handleDeleteDraftStep(step.id)}
                      >
                        <TrashIcon className="size-3.5" />
                        <span>{t('composer.flowStepDelete')}</span>
                      </ContextMenuItem>
                    </ContextMenuContent>
                  </ContextMenu>
                  <Button
                    type="button"
                    variant="outline"
                    size="icon-xs"
                    data-canvas-interactive="true"
                    data-testid={`canvas-port-delete-${step.id}`}
                    aria-label={t('composer.flowStepDelete')}
                    title={t('composer.flowStepDelete')}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleDeleteDraftStep(step.id);
                    }}
                    className={cn(
                      'absolute -top-2.5 right-3 z-10 rounded-full border-line-strong bg-surface text-ink-3 shadow-2xs transition-opacity duration-150 hover:border-red/60 hover:bg-red-tint hover:text-red focus-visible:pointer-events-auto focus-visible:opacity-100 group-hover/node:pointer-events-auto group-hover/node:opacity-100',
                      isSelected ? 'pointer-events-auto opacity-100' : 'pointer-events-none opacity-0',
                    )}
                  >
                    <TrashIcon className="size-3" />
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="icon-xs"
                    data-canvas-interactive="true"
                    data-testid={`canvas-port-add-after-${step.id}`}
                    aria-label={t('wb.canvas.draftAddAfter')}
                    title={t('wb.canvas.draftAddAfter')}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleAddDraftAfterStep(step.id);
                    }}
                    className="absolute top-1/2 -right-3.5 z-10 -translate-y-1/2 rounded-full border-line-strong bg-surface text-ink-2 shadow-2xs hover:border-brand hover:bg-accent-tint hover:text-accent-ink"
                  >
                    <PlusIcon className="size-3" />
                  </Button>
                </div>
              );
            }

            if (node.kind === 'wave-group' && node.wave) {
              const wave = node.wave;
              const statsParts: string[] = [];
              if (wave.runningCount > 0) statsParts.push(`${wave.runningCount}…`);
              if (wave.succeededCount > 0) statsParts.push(`${wave.succeededCount}✓`);
              if (wave.failedCount > 0) statsParts.push(`${wave.failedCount}✗`);
              if (wave.queuedCount > 0) statsParts.push(`${wave.queuedCount}⏱`);
              const statsLabel = statsParts.join(' ');
              return (
                <button
                  key={node.id}
                  type="button"
                  data-canvas-interactive="true"
                  data-testid={`canvas-wave-${wave.id}`}
                  data-node-tone={node.tone}
                  aria-expanded={false}
                  onPointerDown={(e) => onNodePointerDown(node, e)}
                  onPointerMove={(e) => onNodePointerMove(node, e)}
                  onPointerUp={(e) => onNodePointerUp(node, e)}
                  onMouseEnter={() => setHoveredNodeId(wave.id)}
                  onMouseLeave={() => setHoveredNodeId((cur) => (cur === wave.id ? undefined : cur))}
                  onClick={(e) => onNodeClick(node, e)}
                  style={{
                    left: `${node.x}px`,
                    top: `${node.y}px`,
                    width: `${node.width}px`,
                    height: `${node.height}px`,
                  }}
                  title={t('wb.canvas.waveExpandHint', wave.index, wave.items.length)}
                  className={cn(
                    'agent-canvas-node agent-canvas-wave-group absolute flex cursor-pointer items-center gap-2.5 px-3 text-left text-ink',
                    `agent-canvas-node--${node.tone}`,
                  )}
                >
                  <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-full bg-surface/65 text-ink-2 ring-1 ring-line/45">
                    <LayersIcon className="size-3.5" aria-hidden="true" />
                  </span>
                  <span className="min-w-0 flex-1 truncate text-body-sm font-medium text-ink tabular-nums">
                    {t('wb.canvas.waveLabel', wave.index, wave.items.length)}
                  </span>
                  {statsLabel ? (
                    <span
                      className={cn(
                        'agent-canvas-badge inline-flex shrink-0 items-center px-2 py-0.5 text-micro leading-4 font-medium whitespace-nowrap',
                        `agent-canvas-badge--${node.tone}`,
                      )}
                    >
                      {statsLabel}
                    </span>
                  ) : null}
                  <ChevronRightIcon className="size-3.5 shrink-0 text-ink-3" aria-hidden="true" />
                </button>
              );
            }

            const isSelected = effectiveSelectedId === node.id;
            const sub = node.sub!;
            const isSubActive = sub.status === 'running' || sub.status === 'queued';
            const canSubReport = sub.status === 'succeeded' || sub.status === 'failed';
            const nodeTooltip = [
              sub.title,
              sub.agentName ? `${sub.agentName} · ${sub.backendName}` : sub.backendName,
              sub.model,
              sub.permission,
            ]
              .filter(Boolean)
              .join(' · ');

            return (
              <ContextMenu key={node.id}>
                <ContextMenuTrigger asChild>
                  <button
                    type="button"
                    data-canvas-interactive="true"
                    data-testid={`canvas-node-${sub.id}`}
                    data-node-tone={sub.status}
                    data-backend-id={sub.backendId}
                    data-selected={isSelected ? 'true' : 'false'}
                    onPointerDown={(e) => onNodePointerDown(node, e)}
                    onPointerMove={(e) => onNodePointerMove(node, e)}
                    onPointerUp={(e) => onNodePointerUp(node, e)}
                    onMouseEnter={() => setHoveredNodeId(sub.id)}
                    onMouseLeave={() => setHoveredNodeId((cur) => (cur === sub.id ? undefined : cur))}
                    onClick={(e) => onNodeClick(node, e)}
                    style={{
                      left: `${node.x}px`,
                      top: `${node.y}px`,
                      width: `${node.width}px`,
                      height: `${node.height}px`,
                    }}
                    title={nodeTooltip}
                    className={cn(
                      'agent-canvas-node absolute flex items-center gap-2.5 px-3 text-left text-ink',
                      `agent-canvas-node--${sub.status}`,
                      isSelected && 'agent-canvas-node--selected',
                    )}
                  >
                    <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-full bg-surface/65 ring-1 ring-white/10">
                      <BackendLogo backend={{ id: sub.backendId, name: sub.backendName }} size="sm" />
                    </span>
                    <span className="min-w-0 flex-1 truncate text-body-sm font-medium text-ink">
                      {sub.title}
                    </span>
                    <span
                      className={cn(
                        'agent-canvas-badge inline-flex shrink-0 items-center gap-1 px-2 py-0.5 text-micro leading-4 font-medium whitespace-nowrap',
                        `agent-canvas-badge--${sub.status}`,
                      )}
                    >
                      {sub.status === 'running' ? (
                        <>
                          <span>{t('subsession.status.running')}</span>
                          <ElapsedClock startedAt={sub.startedAt} endedAt={sub.endedAt} running />
                        </>
                      ) : (
                        t(`subsession.status.${sub.status}`)
                      )}
                    </span>
                  </button>
                </ContextMenuTrigger>
                <ContextMenuContent
                  className="w-48"
                  data-canvas-interactive="true"
                  data-testid={`canvas-context-menu-${sub.id}`}
                  onPointerDown={(e) => e.stopPropagation()}
                >
                  <ContextMenuItem
                    data-testid={`canvas-ctx-inspect-${sub.id}`}
                    onSelect={() => {
                      setSelectedId(sub.id);
                    }}
                  >
                    <EyeIcon className="size-3.5" />
                    <span>{t('wb.canvas.context.inspect')}</span>
                  </ContextMenuItem>
                  {isSubActive ? (
                    <ContextMenuItem
                      data-testid={`canvas-ctx-stop-${sub.id}`}
                      onSelect={() =>
                        postToHost({ type: 'stopSubSession', payload: { id: sub.id, cascade: true } })
                      }
                    >
                      <StopIcon className="size-3.5 text-red" />
                      <span>{t('subsession.action.stop')}</span>
                    </ContextMenuItem>
                  ) : (
                    <ContextMenuItem
                      data-testid={`canvas-ctx-retry-${sub.id}`}
                      onSelect={() => postToHost({ type: 'retrySubSession', payload: { id: sub.id } })}
                    >
                      <RefreshIcon className="size-3.5" />
                      <span>{t('subsession.action.retry')}</span>
                    </ContextMenuItem>
                  )}
                  {canSubReport ? (
                    <ContextMenuItem
                      disabled={Boolean(sub.reportedToParent)}
                      data-testid={`canvas-ctx-report-${sub.id}`}
                      onSelect={() =>
                        postToHost({ type: 'reportSubSessionToParent', payload: { id: sub.id } })
                      }
                    >
                      <CornerDownLeftIcon className="size-3.5" />
                      <span>
                        {sub.reportedToParent ? t('subsession.action.reported') : t('subsession.action.report')}
                      </span>
                    </ContextMenuItem>
                  ) : null}
                  <ContextMenuSeparator />
                  <ContextMenuItem
                    variant="destructive"
                    data-testid={`canvas-ctx-delete-${sub.id}`}
                    onSelect={() => postToHost({ type: 'dismissSubSession', payload: { id: sub.id } })}
                  >
                    <TrashIcon className="size-3.5" />
                    <span>{t('composer.flowStepDelete')}</span>
                  </ContextMenuItem>
                </ContextMenuContent>
              </ContextMenu>
            );
          })}
        </div>

        {/* 尚无子会话且无草稿时的柔和引导卡片 + 快捷配方入口 */}
        {!hasLive && !hasDraft ? (
          <div
            data-testid="agent-canvas-empty-hint"
            className="pointer-events-none absolute inset-x-0 bottom-8 z-10 flex justify-center px-4"
          >
            <div
              data-canvas-interactive="true"
              className="surface-glass pointer-events-auto max-w-xl rounded-xl border border-line/75 px-4 py-3 text-center shadow-card"
            >
              <div className="text-body-sm font-medium text-ink">{t('wb.canvas.emptyTitle')}</div>
              <p className="mt-1 mb-0 text-caption leading-relaxed text-ink-3">{t('wb.canvas.emptyDesc')}</p>
              <div className="mt-3 flex flex-wrap items-center justify-center gap-1.5">
                <span className="mr-0.5 text-micro font-medium text-ink-4">
                  {t('wb.canvas.draftRecipes')}
                </span>
                {quickRecipes.map((recipe) => (
                  <Button
                    key={recipe.id}
                    type="button"
                    variant="outline"
                    size="xs"
                    data-testid={`canvas-quick-recipe-${recipe.name}`}
                    onClick={() => {
                      loadWorkflowRecipe(recipe);
                      setSelectedDraftId(undefined);
                      setViewModeOverride('draft');
                    }}
                  >
                    <WorkflowIcon className="size-3" />
                    <span>{recipe.title}</span>
                  </Button>
                ))}
                <Button
                  type="button"
                  variant="secondary"
                  size="xs"
                  data-testid="canvas-empty-start-orchestrate"
                  onClick={handleStartOrchestrate}
                >
                  <PlusIcon className="size-3" />
                  <span>{t('wb.canvas.draftStartOrchestrate')}</span>
                </Button>
              </div>
            </div>
          </div>
        ) : null}

        {/* 草稿模式底部收起检视器时的轻量提示 */}
        {isDraftMode && !showDraftInspector ? (
          <div className="pointer-events-none absolute inset-x-0 bottom-6 z-10 flex justify-center px-4">
            <div className="surface-glass max-w-lg rounded-xl border border-line/75 px-3.5 py-2 text-center text-caption text-ink-3 shadow-2xs">
              {t('wb.canvas.draftHint')}
            </div>
          </div>
        ) : null}
      </div>

      {/* 底部悬浮检视面板：仅选中节点后显示 */}
      {showLiveInspector ? (
        <CanvasInspectorDrawer
          selectedSub={selectedSub}
          allSubSessions={subSessions}
          mainBackend={{ id: mainBackendId, name: mainBackendName }}
          sessionTitle={session.title}
          activeTab={inspectorTab}
          bodyHeight={inspectorBodyHeight}
          clampBodyHeight={clampInspectorHeight}
          onBodyHeightChange={setInspectorBodyHeight}
          onTabChange={setInspectorTab}
          onClose={() => setSelectedId(undefined)}
        />
      ) : null}

      {showDraftInspector && workflowDraft && selectedDraftStep ? (
        <DraftInspectorDrawer
          step={selectedDraftStep}
          allSteps={workflowDraft.steps}
          bodyHeight={draftInspectorBodyHeight}
          autoEditorMaxHeight={autoDraftEditorMaxHeight}
          clampBodyHeight={clampDraftInspectorHeight}
          onBodyHeightChange={setDraftInspectorBodyHeight}
          onClose={() => {
            setSelectedDraftId(undefined);
            selectWorkflowDraftStep(undefined);
          }}
        />
      ) : null}

      <BriefingConfirmDialog executeMode={workflowDraft?.mode ?? 'direct'} />
    </section>
  );
}

interface CanvasInspectorDrawerProps {
  readonly selectedSub: SubSessionView | undefined;
  readonly allSubSessions: readonly SubSessionView[];
  readonly mainBackend: { readonly id: string; readonly name: string };
  readonly sessionTitle: string;
  readonly activeTab: InspectorTab;
  readonly bodyHeight: number;
  readonly clampBodyHeight: (raw: number) => number;
  readonly onBodyHeightChange: (height: number) => void;
  readonly onTabChange: (tab: InspectorTab) => void;
  readonly onClose: () => void;
}

function CanvasInspectorDrawer({
  selectedSub,
  allSubSessions,
  mainBackend,
  sessionTitle,
  activeTab,
  bodyHeight,
  clampBodyHeight,
  onBodyHeightChange,
  onTabChange,
  onClose,
}: CanvasInspectorDrawerProps) {
  const t = useT();
  const locale = useView((s) => s.locale);
  const { dragHeight, isResizing, handleProps } = useInspectorVerticalResize({
    getStartHeight: () => bodyHeight,
    clampHeight: clampBodyHeight,
    onCommit: onBodyHeightChange,
  });

  const effectiveBodyHeight = clampBodyHeight(dragHeight ?? bodyHeight);

  const isMain = !selectedSub;
  const headerBackend = selectedSub
    ? { id: selectedSub.backendId, name: selectedSub.backendName }
    : mainBackend;
  const headerTitle = selectedSub
    ? `${selectedSub.backendName} · ${selectedSub.title}`
    : `${mainBackend.name} · ${t('wb.canvas.mainAgent')}`;

  const isActive = selectedSub ? selectedSub.status === 'running' || selectedSub.status === 'queued' : false;
  const canReport = selectedSub ? selectedSub.status === 'succeeded' || selectedSub.status === 'failed' : false;

  const upstreamNames = selectedSub?.after?.length
    ? selectedSub.after.map((depId) => allSubSessions.find((s) => s.id === depId)?.title ?? depId)
    : [];
  const downstreamNames = selectedSub
    ? allSubSessions.filter((s) => s.after?.includes(selectedSub.id)).map((s) => s.title)
    : allSubSessions.map((s) => s.title);

  const runningCount = allSubSessions.filter((s) => s.status === 'running').length;
  const succeededCount = allSubSessions.filter((s) => s.status === 'succeeded').length;
  const queuedCount = allSubSessions.filter((s) => s.status === 'queued').length;

  return (
    <div
      data-canvas-interactive="true"
      data-canvas-inspector="true"
      data-testid="agent-canvas-inspector"
      className="surface-glass relative z-20 mx-3 mb-3 flex shrink-0 flex-col overflow-hidden rounded-xl border border-line/80 shadow-overlay select-text"
    >
      {/* 顶部上下拖动调高把手（支持触控与鼠标，双击恢复默认高度） */}
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label={t('wb.canvas.inspector.resize')}
        title={t('wb.canvas.inspector.resize')}
        data-testid="canvas-inspector-resize-handle"
        {...handleProps}
        onDoubleClick={() => onBodyHeightChange(DEFAULT_INSPECTOR_BODY_HEIGHT)}
        className="group/resize relative flex h-5 shrink-0 cursor-row-resize touch-none items-center justify-center before:absolute before:inset-x-0 before:-top-3 before:bottom-0"
      >
        <span
          aria-hidden="true"
          className={cn(
            'h-1 w-10 rounded-full transition-colors duration-150',
            isResizing ? 'bg-brand' : 'bg-line-strong/80 group-hover/resize:bg-brand/70',
          )}
        />
      </div>
      {isResizing ? <div className="fixed inset-0 z-50 cursor-row-resize" aria-hidden="true" /> : null}

      {/* 头部：底层智能体图标 + 标题 + 快捷生命周期按钮 + 关闭 */}
      <div className="flex items-center justify-between gap-2 border-b border-line/65 px-3 pt-0.5 pb-2">
        <div className="flex min-w-0 items-center gap-2">
          <BackendLogo backend={headerBackend} size="sm" />
          <span className="truncate text-body-sm font-medium text-ink" title={headerTitle}>
            {headerTitle}
          </span>
          {selectedSub?.model ? (
            <span className="hidden shrink-0 rounded-chip bg-field/80 px-1.5 py-0.5 font-mono text-micro text-ink-3 sm:inline-flex">
              {selectedSub.reasoningEffort ? `${selectedSub.model} · ${selectedSub.reasoningEffort}` : selectedSub.model}
            </span>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {selectedSub && isActive ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid="canvas-inspector-stop"
              onClick={() =>
                postToHost({ type: 'stopSubSession', payload: { id: selectedSub.id, cascade: true } })
              }
            >
              <StopIcon className="size-3 text-red" />
              <span>{t('subsession.action.stop')}</span>
            </Button>
          ) : null}
          {selectedSub && !isActive ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid="canvas-inspector-retry"
              onClick={() => postToHost({ type: 'retrySubSession', payload: { id: selectedSub.id } })}
            >
              <RefreshIcon className="size-3" />
              <span>{t('subsession.action.retry')}</span>
            </Button>
          ) : null}
          {selectedSub && canReport ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={Boolean(selectedSub.reportedToParent)}
              data-testid="canvas-inspector-report"
              onClick={() =>
                postToHost({ type: 'reportSubSessionToParent', payload: { id: selectedSub.id } })
              }
            >
              <CornerDownLeftIcon className="size-3" />
              <span>
                {selectedSub.reportedToParent ? t('subsession.action.reported') : t('subsession.action.report')}
              </span>
            </Button>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            data-testid="canvas-inspector-close"
            aria-label={t('wb.canvas.inspector.close')}
            title={t('wb.canvas.inspector.close')}
            className="text-ink-3 hover:text-ink"
            onClick={onClose}
          >
            <CloseIcon className="size-3.5" />
          </Button>
        </div>
      </div>

      {/* 下划线页签：输入 Prompt / 实时输出 / 数据流观察 */}
      <Tabs
        value={activeTab}
        onValueChange={(v) => onTabChange(v as InspectorTab)}
        className="flex min-h-0 flex-col gap-0"
      >
        <div className="border-b border-line/60 px-3">
          <TabsList variant="line" className="h-ctl-sm justify-start gap-3 p-0">
            <TabsTrigger
              value="prompt"
              data-testid="canvas-inspector-tab-prompt"
              className="h-ctl-sm flex-none rounded-none px-1 text-caption after:bg-brand group-data-[orientation=horizontal]/tabs:after:bottom-0"
              onClick={() => onTabChange('prompt')}
            >
              {t('wb.canvas.inspector.prompt')}
            </TabsTrigger>
            <TabsTrigger
              value="output"
              data-testid="canvas-inspector-tab-output"
              className="h-ctl-sm flex-none rounded-none px-1 text-caption after:bg-brand group-data-[orientation=horizontal]/tabs:after:bottom-0"
              onClick={() => onTabChange('output')}
            >
              {t('wb.canvas.inspector.output')}
            </TabsTrigger>
            <TabsTrigger
              value="dataflow"
              data-testid="canvas-inspector-tab-dataflow"
              className="h-ctl-sm flex-none rounded-none px-1 text-caption after:bg-brand group-data-[orientation=horizontal]/tabs:after:bottom-0"
              onClick={() => onTabChange('dataflow')}
            >
              {t('wb.canvas.inspector.dataflow')}
            </TabsTrigger>
          </TabsList>
        </div>

        <ScrollArea
          data-testid="canvas-inspector-scroll"
          style={{ height: `${effectiveBodyHeight}px`, maxHeight: `${effectiveBodyHeight}px` }}
          className="shrink-0"
          viewportClassName="h-full max-h-[inherit]"
        >
          <TabsContent value="prompt" className="mt-0 min-w-0 px-3.5 py-2.5 text-body-sm">
            {isMain ? (
              <div className="flex flex-col gap-1.5 text-ink-2">
                <div className="font-medium text-ink">{sessionTitle || t('wb.canvas.mainAgent')}</div>
                <p className="m-0 text-caption leading-relaxed text-ink-3">
                  {t('wb.canvas.inspector.mainPromptDesc')}
                </p>
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-ink-3">
                  <span>{selectedSub.agentName ? `${selectedSub.agentName} · ${selectedSub.backendName}` : selectedSub.backendName}</span>
                  <span className="inline-flex items-center gap-1">
                    <ShieldIcon className="size-3" />
                    <span>{selectedSub.permission}</span>
                  </span>
                  <span>
                    {selectedSub.origin === 'agent-mcp' ? t('subsession.origin.agent') : t('subsession.origin.user')}
                  </span>
                </div>
                {selectedSub.prompt ? (
                  <pre className="m-0 font-sans text-body-sm leading-relaxed whitespace-pre-wrap text-ink-2">
                    {selectedSub.prompt}
                  </pre>
                ) : (
                  <span className="text-caption text-ink-3">{t('wb.canvas.inspector.noPrompt')}</span>
                )}
              </div>
            )}
          </TabsContent>

          <TabsContent value="output" className="mt-0 min-w-0 px-3.5 py-2.5 text-body-sm">
            {isMain ? (
              <div className="flex flex-col gap-2 text-body-sm text-ink-2">
                <div>{t('wb.canvas.inspector.mainOutputSummary', allSubSessions.length, runningCount, succeededCount, queuedCount)}</div>
                {allSubSessions.length > 0 ? (
                  <div className="flex flex-col gap-1">
                    {allSubSessions.map((sub) => (
                      <div key={sub.id} className="flex items-center gap-2 text-caption text-ink-3">
                        <BackendLogo backend={{ id: sub.backendId, name: sub.backendName }} size="sm" />
                        <span className="min-w-0 flex-1 truncate text-ink-2">{sub.title}</span>
                        <span className="shrink-0 tabular-nums">{t(`subsession.status.${sub.status}`)}</span>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                {selectedSub.status === 'running' && selectedSub.currentActivity ? (
                  <div className="flex items-center gap-1.5 text-caption text-accent-ink">
                    <LoaderGrid size="sm" className="shrink-0" />
                    <span className="truncate">{t('wb.canvas.inspector.currentStep', selectedSub.currentActivity)}</span>
                  </div>
                ) : null}
                {selectedSub.error ? (
                  <div className="rounded-control bg-red-tint px-2.5 py-1.5 text-caption text-red">
                    {selectedSub.error}
                  </div>
                ) : null}
                {selectedSub.output ? (
                  <div className="min-w-0 break-words text-body-sm text-ink [overflow-wrap:anywhere]">
                    <Markdown text={selectedSub.output} />
                  </div>
                ) : selectedSub.status === 'running' ? (
                  <div className="flex items-center gap-2 py-2 text-caption text-ink-3">
                    <LoaderGrid size="sm" className="shrink-0 text-accent-ink" />
                    <Shimmer>{t('wb.canvas.inspector.waitingOutput')}</Shimmer>
                  </div>
                ) : (
                  <span className="text-caption text-ink-3">{t('wb.canvas.inspector.noOutput')}</span>
                )}
              </div>
            )}
          </TabsContent>

          <TabsContent value="dataflow" className="mt-0 px-3.5 py-2.5 text-caption">
            <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5">
              <dt className="text-ink-3">{t('wb.canvas.inspector.runtime')}</dt>
              <dd className="m-0 flex items-center gap-1.5 font-medium text-ink">
                <BackendLogo backend={headerBackend} size="sm" />
                <span>{headerBackend.name}</span>
                {selectedSub?.model ? <span className="font-mono text-ink-3">({selectedSub.model})</span> : null}
              </dd>

              <dt className="text-ink-3">{t('wb.canvas.inspector.upstream')}</dt>
              <dd className="m-0 text-ink-2">
                {isMain
                  ? t('wb.canvas.inspector.none')
                  : upstreamNames.length > 0
                    ? upstreamNames.join(' · ')
                    : `${t('wb.canvas.mainAgent')} · ${mainBackend.name}`}
              </dd>

              <dt className="text-ink-3">{t('wb.canvas.inspector.downstream')}</dt>
              <dd className="m-0 text-ink-2">
                {downstreamNames.length > 0 ? downstreamNames.join(' · ') : t('wb.canvas.inspector.none')}
              </dd>

              {selectedSub ? (
                <>
                  <dt className="text-ink-3">{t('wb.canvas.inspector.payloadIn')}</dt>
                  <dd className="m-0 font-mono text-ink-2 tabular-nums">
                    {formatCompactChars(selectedSub.prompt.length, locale)}
                  </dd>

                  <dt className="text-ink-3">{t('wb.canvas.inspector.payloadOut')}</dt>
                  <dd className="m-0 font-mono text-ink-2 tabular-nums">
                    {selectedSub.output ? formatCompactChars(selectedSub.output.length, locale) : '0'}
                  </dd>

                  <dt className="text-ink-3">{t('wb.canvas.inspector.duration')}</dt>
                  <dd className="m-0 font-mono text-ink-2 tabular-nums">
                    <ElapsedClock
                      startedAt={selectedSub.startedAt}
                      endedAt={selectedSub.endedAt}
                      running={selectedSub.status === 'running'}
                    />
                  </dd>

                  <dt className="text-ink-3">{t('wb.canvas.inspector.permission')}</dt>
                  <dd className="m-0 font-mono text-ink-2">{selectedSub.permission}</dd>

                  <dt className="text-ink-3">{t('wb.canvas.inspector.returnStatus')}</dt>
                  <dd className="m-0 text-ink-2">
                    {selectedSub.reportedToParent
                      ? t('wb.canvas.inspector.returned')
                      : selectedSub.autoReport
                        ? t('wb.canvas.inspector.autoReturn')
                        : t('wb.canvas.inspector.manualReturn')}
                  </dd>
                </>
              ) : null}
            </dl>
          </TabsContent>
        </ScrollArea>
      </Tabs>
    </div>
  );
}

interface SaveRecipePopoverProps {
  readonly defaultName: string;
  readonly defaultTitle: string;
  readonly mode: OrchestrationExecutionMode;
  readonly getSteps: () => readonly WorkflowStepSpec[];
  readonly formation?: OrchestrationFormation;
  readonly standingOrders?: StandingOrders;
}

function SaveRecipePopover({
  defaultName,
  defaultTitle,
  mode,
  getSteps,
  formation,
  standingOrders,
}: SaveRecipePopoverProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [title, setTitle] = useState('');

  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen) {
      const slug = normalizeRecipeSlug(defaultName) || 'my-workflow';
      setName(slug);
      setTitle(defaultTitle.trim() || slug);
    }
    setOpen(nextOpen);
  };

  const normalizedSlug = normalizeRecipeSlug(name);

  const handleConfirm = () => {
    const steps = getSteps();
    if (!normalizedSlug || steps.length === 0) return;
    const saved = saveWorkflowRecipe({
      name: normalizedSlug,
      title: title.trim() || normalizedSlug,
      mode,
      steps,
      ...(formation ? { formation } : {}),
      ...(standingOrders ? { standingOrders } : {}),
    });
    if (saved) {
      pushLocalToast('info', t('composer.flowRecipeSaved', saved.name));
      setOpen(false);
    }
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="xs"
          data-testid="canvas-save-recipe-btn"
          className="surface-glass gap-1 border-line/75 text-ink-2 hover:text-ink"
        >
          <SaveIcon className="size-3" />
          <span>{t('wb.canvas.draftSaveRecipe')}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={6}
        data-canvas-interactive="true"
        className="w-72 p-3"
      >
        <div className="flex flex-col gap-2.5">
          <div className="text-body-sm font-medium text-ink">
            {t('wb.canvas.draftSaveRecipe')}
          </div>
          <label className="flex flex-col gap-1">
            <span className="text-caption text-ink-3">{t('composer.flowRecipeName')}</span>
            <Input
              size="sm"
              data-testid="canvas-recipe-name-input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="plan-code-review"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-caption text-ink-3">{t('composer.flowRecipeTitle')}</span>
            <Input
              size="sm"
              data-testid="canvas-recipe-title-input"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={t('wb.canvas.draftSaveRecipe')}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  handleConfirm();
                }
              }}
            />
          </label>
          <div className="flex justify-end gap-1.5 pt-0.5">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setOpen(false)}
            >
              {t('wb.changes.cancel')}
            </Button>
            <Button
              type="button"
              variant="default"
              size="sm"
              disabled={!normalizedSlug}
              data-testid="canvas-recipe-save-confirm"
              onClick={handleConfirm}
            >
              {t('composer.flowRecipeSaveConfirm')}
            </Button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

interface DraftInspectorDrawerProps {
  readonly step: WorkflowStepSpec;
  readonly allSteps: readonly WorkflowStepSpec[];
  readonly bodyHeight: number | null;
  readonly autoEditorMaxHeight: number;
  readonly clampBodyHeight: (raw: number) => number;
  readonly onBodyHeightChange: (height: number | null) => void;
  readonly onClose: () => void;
}

function DraftInspectorDrawer({
  step,
  allSteps,
  bodyHeight,
  autoEditorMaxHeight,
  clampBodyHeight,
  onBodyHeightChange,
  onClose,
}: DraftInspectorDrawerProps) {
  const t = useT();
  const backends = useView((s) => s.backends.items);
  const activeBackendId = useView((s) => s.backends.active);
  const storeModels = useView((s) => s.models);
  const providers = useView((s) => s.providers.items);
  const backendModelsCache = useView((s) => s.backendModelsCache);

  const bodyRef = useRef<HTMLDivElement>(null);
  const [pendingFetch, setPendingFetch] = useState<
    { readonly requestId: number; readonly backendId: string } | undefined
  >(undefined);
  const [targetPathsDraft, setTargetPathsDraft] = useState(() => (step.targetPaths ?? []).join(', '));
  const attemptedFetchBackendsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    setTargetPathsDraft((step.targetPaths ?? []).join(', '));
  }, [step.id]);

  const { dragHeight, isResizing, handleProps } = useInspectorVerticalResize({
    getStartHeight: () => {
      if (bodyHeight !== null) return bodyHeight;
      const measured = bodyRef.current?.getBoundingClientRect().height ?? 0;
      return measured > 0 ? measured : DEFAULT_INSPECTOR_BODY_HEIGHT;
    },
    clampHeight: clampBodyHeight,
    onCommit: onBodyHeightChange,
  });

  const effectiveBodyHeight =
    dragHeight !== null
      ? clampBodyHeight(dragHeight)
      : bodyHeight !== null
        ? clampBodyHeight(bodyHeight)
        : null;

  const cachedForBackend = backendModelsCache[step.backendId];
  const requestModelsForBackend = useCallback(
    (targetBackendId: string, force = false) => {
      if (targetBackendId === activeBackendId && storeModels.options.length > 0 && !force) {
        setPendingFetch(undefined);
        return;
      }
      const cached = backendModelsCache[targetBackendId];
      if (!force && cached && cached.models.options.length > 0) {
        setPendingFetch(undefined);
        return;
      }
      const requestId = ++nextDraftModelFetchId;
      attemptedFetchBackendsRef.current.add(targetBackendId);
      setPendingFetch({ requestId, backendId: targetBackendId });
      postToHost({ type: 'fetchBackendModels', payload: { requestId, backendId: targetBackendId } });
    },
    [activeBackendId, storeModels.options.length, backendModelsCache],
  );

  // 挂载或切换选中节点/底层时自动拉取目标底层模型列表，避免模型下拉框因尚未拉取而置灰不可选
  useEffect(() => {
    const isActiveWithModels = step.backendId === activeBackendId && storeModels.options.length > 0;
    const hasCachedModels = Boolean(cachedForBackend && cachedForBackend.models.options.length > 0);
    if (isActiveWithModels || hasCachedModels) {
      setPendingFetch((prev) => (prev?.backendId === step.backendId ? undefined : prev));
      return;
    }
    if (attemptedFetchBackendsRef.current.has(step.backendId)) return;
    requestModelsForBackend(step.backendId);
  }, [step.backendId, activeBackendId, storeModels.options.length, cachedForBackend, requestModelsForBackend]);

  const loadingModels = Boolean(
    pendingFetch &&
      pendingFetch.backendId === step.backendId &&
      (!cachedForBackend || cachedForBackend.requestId < pendingFetch.requestId),
  );

  useEffect(() => {
    if (!pendingFetch || pendingFetch.backendId !== step.backendId) return;
    if (!cachedForBackend || cachedForBackend.requestId < pendingFetch.requestId) return;
    setPendingFetch(undefined);
  }, [pendingFetch, step.backendId, cachedForBackend]);

  const modelOptions = useMemo<readonly ModelOption[]>(() => {
    const seen = new Set<string>();
    const list: ModelOption[] = [];
    for (const p of providers.filter((item) => item.boundBackendIds.includes(step.backendId))) {
      for (const m of p.models) {
        const key = `${p.id}::${m.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        list.push({
          provider: p.id,
          model: m.id,
          name: m.name || m.id,
          group: p.name,
          efforts: (m.efforts ?? []).map((id) => ({ id, name: id })),
        });
      }
    }
    const runtimeOptions =
      step.backendId === activeBackendId && storeModels.options.length > 0
        ? storeModels.options
        : (cachedForBackend?.models.options ?? storeModels.options.filter(() => step.backendId === activeBackendId));
    for (const m of runtimeOptions) {
      const key = `${m.provider}::${m.model}`;
      if (seen.has(key)) continue;
      seen.add(key);
      list.push(m);
    }
    return list;
  }, [providers, step.backendId, activeBackendId, storeModels.options, cachedForBackend]);

  const backendNameById = useMemo(
    () => new Map<string, string>(backends.map((b) => [b.id, b.name])),
    [backends],
  );
  const currentBackendName = backendNameById.get(step.backendId) ?? step.backendId;

  const blockedAfterIds = useMemo(
    () => computeBlockedAfterIds(step.id, allSteps),
    [step.id, allSteps],
  );
  const eligibleUpstreamSteps = useMemo(
    () => allSteps.filter((s) => !blockedAfterIds.has(s.id)),
    [allSteps, blockedAfterIds],
  );

  const handleSelectBackend = (nextBackendId: string) => {
    if (nextBackendId === step.backendId && !step.agentId) return;
    updateWorkflowDraftStep(step.id, {
      backendId: nextBackendId,
      agentId: '',
      model: '',
      reasoningEffort: '',
    });
    requestModelsForBackend(nextBackendId);
  };

  const handleSelectAgent = (agent: AgentProfile) => {
    updateWorkflowDraftStep(step.id, {
      backendId: agent.backendId,
      agentId: agent.id,
      label: agent.name,
      model: agent.model ?? '',
      reasoningEffort: agent.reasoningEffort ?? '',
      permission: agent.tools.permissionPreset,
    });
    requestModelsForBackend(agent.backendId);
  };

  const toggleAfterDep = (depId: string) => {
    const current = step.after ?? [];
    const exists = current.includes(depId);
    const next = exists ? current.filter((id) => id !== depId) : [...current, depId];
    updateWorkflowDraftStep(step.id, { after: next });
  };

  // 未显式覆盖模型时回显目标底层的默认模型，确保工具栏像主对话 Composer 一样直观展示当前模型与厂商图标
  const fallbackBackendModel =
    step.backendId === activeBackendId ? storeModels.current : cachedForBackend?.models.current;
  const currentModelValue = step.model
    ? {
        model: step.model,
        ...(step.reasoningEffort ? { reasoningEffort: step.reasoningEffort } : {}),
      }
    : fallbackBackendModel
      ? {
          provider: fallbackBackendModel.provider,
          model: fallbackBackendModel.model,
          ...(fallbackBackendModel.reasoningEffort
            ? { reasoningEffort: fallbackBackendModel.reasoningEffort }
            : {}),
        }
      : undefined;

  return (
    <div
      data-canvas-interactive="true"
      data-canvas-inspector="true"
      data-testid="agent-canvas-draft-inspector"
      className="surface-glass relative z-20 mx-3 mb-3 flex shrink-0 flex-col rounded-xl border border-line/80 shadow-overlay select-text"
    >
      {/* 顶部上下拖动调高把手（支持触控与鼠标，双击恢复内容自适应高度） */}
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label={t('wb.canvas.inspector.resize')}
        title={t('wb.canvas.inspector.resize')}
        data-testid="canvas-inspector-resize-handle"
        {...handleProps}
        onDoubleClick={() => onBodyHeightChange(null)}
        className="group/resize relative flex h-5 shrink-0 cursor-row-resize touch-none items-center justify-center before:absolute before:inset-x-0 before:-top-3 before:bottom-0"
      >
        <span
          aria-hidden="true"
          className={cn(
            'h-1 w-10 rounded-full transition-colors duration-150',
            isResizing ? 'bg-brand' : 'bg-line-strong/80 group-hover/resize:bg-brand/70',
          )}
        />
      </div>
      {isResizing ? <div className="fixed inset-0 z-50 cursor-row-resize" aria-hidden="true" /> : null}

      {/* 头部：底层智能体图标 + 内联节点标题编辑 + 关闭 */}
      <div className="flex items-center justify-between gap-2 border-b border-line/65 px-3 pt-0.5 pb-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <BackendLogo
            backend={{ id: step.backendId, name: currentBackendName }}
            size="sm"
          />
          <Input
            size="xs"
            data-testid="canvas-draft-step-label"
            aria-label={t('composer.flowStepLabel')}
            value={step.label}
            onChange={(e) => updateWorkflowDraftStep(step.id, { label: e.target.value })}
            className="max-w-52 border-transparent bg-transparent px-1.5 font-medium text-ink shadow-none hover:border-line/70 focus-visible:border-brand/60 focus-visible:bg-surface/60"
          />
          <span className="agent-canvas-badge agent-canvas-badge--draft hidden shrink-0 px-1.5 py-0.5 text-micro leading-4 font-medium sm:inline-flex">
            {t('wb.canvas.draftStepConfig')}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            data-testid="canvas-draft-inspector-close"
            aria-label={t('wb.canvas.inspector.close')}
            title={t('wb.canvas.inspector.close')}
            className="text-ink-3 hover:text-ink"
            onClick={onClose}
          >
            <CloseIcon className="size-3.5" />
          </Button>
        </div>
      </div>

      {/* 直接复用主对话 Composer（含流光边框、@ 文件补全、/ 命令补全、底层智能体/模型/权限工具栏；无发送按钮） */}
      <div
        ref={bodyRef}
        data-testid="canvas-draft-inspector-body"
        style={
          effectiveBodyHeight !== null
            ? { height: `${effectiveBodyHeight}px`, maxHeight: `${effectiveBodyHeight}px` }
            : undefined
        }
        className="flex min-h-0 flex-col gap-2 px-3 py-2.5"
      >
        <WorkflowStepComposer
          value={step.rolePrompt ?? ''}
          onChange={(next) => updateWorkflowDraftStep(step.id, { rolePrompt: next })}
          placeholder={t('composer.flowStepRolePlaceholder')}
          ariaLabel={t('composer.flowStepRole')}
          backendId={step.backendId}
          {...(step.agentId ? { agentId: step.agentId } : {})}
          modelValue={currentModelValue}
          modelOptions={modelOptions}
          loadingModels={loadingModels}
          onRefreshModels={() => requestModelsForBackend(step.backendId, true)}
          permission={step.permission ?? 'workspace-write'}
          onSelectBackend={handleSelectBackend}
          onSelectAgent={handleSelectAgent}
          onSelectModel={(sel) =>
            updateWorkflowDraftStep(step.id, {
              model: sel.model,
              reasoningEffort: sel.reasoningEffort ?? '',
            })
          }
          onSelectPermission={(preset) =>
            updateWorkflowDraftStep(step.id, {
              permission: preset,
            })
          }
          fillHeight={effectiveBodyHeight !== null}
          minEditorHeight={56}
          maxEditorHeight={autoEditorMaxHeight}
        />

        {/* 前置依赖 (after) 多选切换芯片 */}
        <div className="flex max-h-16 shrink-0 flex-wrap items-center gap-1.5 overflow-y-auto px-0.5">
          <span className="text-caption text-ink-3">{t('composer.flowStepAfter')}</span>
          {eligibleUpstreamSteps.length > 0 ? (
            eligibleUpstreamSteps.map((other) => {
              const isDep = (step.after ?? []).includes(other.id);
              const otherBackendName =
                backendNameById.get(other.backendId) ?? other.backendId;
              return (
                <Button
                  key={other.id}
                  type="button"
                  variant={isDep ? 'secondary' : 'outline'}
                  size="xs"
                  data-testid={`canvas-draft-after-${other.id}`}
                  aria-pressed={isDep}
                  onClick={() => toggleAfterDep(other.id)}
                  className={cn(
                    'gap-1.5',
                    isDep && 'border-brand/50 bg-accent-tint text-accent-ink',
                  )}
                >
                  <BackendLogo
                    backend={{ id: other.backendId, name: otherBackendName }}
                    size="sm"
                  />
                  <span className="max-w-40 truncate">{other.label}</span>
                </Button>
              );
            })
          ) : (
            <span className="text-caption text-ink-4">{t('wb.canvas.inspector.none')}</span>
          )}
        </div>

        {/* 目标路径（可选） */}
        <div className="flex shrink-0 items-center gap-2 px-0.5">
          <label
            htmlFor={`canvas-draft-target-paths-${step.id}`}
            className="shrink-0 text-caption text-ink-3"
          >
            {t('orchestration.step.targetPaths')}
          </label>
          <Input
            id={`canvas-draft-target-paths-${step.id}`}
            size="sm"
            className="min-w-0 flex-1 font-mono"
            placeholder={t('orchestration.step.targetPathsPlaceholder')}
            value={targetPathsDraft}
            data-testid={`canvas-draft-target-paths-${step.id}`}
            onChange={(e) => {
              const raw = e.target.value;
              setTargetPathsDraft(raw);
              updateWorkflowDraftStep(step.id, { targetPaths: parseTargetPaths(raw) });
            }}
            onBlur={() => {
              const parsed = parseTargetPaths(targetPathsDraft);
              setTargetPathsDraft(parsed.join(', '));
              updateWorkflowDraftStep(step.id, { targetPaths: parsed });
            }}
          />
        </div>
      </div>
    </div>
  );
}
