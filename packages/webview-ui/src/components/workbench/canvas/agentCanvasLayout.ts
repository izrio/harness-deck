/**
 * 智能体编排画布（Agent Orchestration Canvas）纯逻辑布局引擎：
 * - 将多轮派发的子会话按拓扑连通性与派发时间聚类为「波次（Wave）」，横向从左到右分列排布；
 * - 历史已完成波次默认折叠为可展开的汇总胶囊，活跃/最新波次默认展开；
 * - 并行分支超过阈值时启用主干汇流（Bus 路由）消除重复标签，密集模式下按需悬停/选中展示绿色回传弧线；
 * - 同列动态压缩行距，并将 `retryOf` 重试链紧贴原节点下方排布，避免长虚线跨节点穿插。
 */
import type { SubSessionStatus, SubSessionView, WorkflowStepSpec } from '@harness-deck/shared';

export const MAIN_NODE_ID = '__main__';
export const CAPSULE_HEIGHT = 48;
export const MAIN_NODE_WIDTH = 288;
export const SUB_NODE_WIDTH = 304;
export const WAVE_GROUP_WIDTH = 276;
export const WAVE_GROUP_HEIGHT = 54;
export const COLUMN_GAP = 180;
export const WAVE_COLUMN_GAP = 128;
export const ROW_GAP = 116;

/** 相邻派发单元间隔超过此值时切分为新波次（ms）。 */
export const WAVE_GAP_MS = 20_000;
/** 前一波次全部结束后，距前一波最后创建时间超过此值即切分为新波次（ms）。 */
export const WAVE_SETTLED_GAP_MS = 3_000;
/** 同一入口并行派发超过此数量时启用主干汇流（Bus 路由）。 */
export const BUS_THRESHOLD = 3;
/** 总子会话超过此数量或存在多波次时，绿色回传弧线默认隐藏、悬停/选中时高亮展示。 */
export const DENSE_RETURN_THRESHOLD = 4;

export type CanvasNodeTone = 'main' | 'draft' | SubSessionStatus;

export interface CanvasWaveSummary {
  readonly id: string;
  readonly index: number;
  readonly items: readonly SubSessionView[];
  readonly runningCount: number;
  readonly queuedCount: number;
  readonly succeededCount: number;
  readonly failedCount: number;
  readonly cancelledCount: number;
  readonly defaultCollapsed: boolean;
  readonly startedAt?: number;
  readonly endedAt?: number;
}

export interface CanvasWaveHeaderLayout {
  readonly waveId: string;
  readonly wave: CanvasWaveSummary;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly collapsed: boolean;
}

export interface CanvasNodeLayout {
  readonly id: string;
  readonly kind: 'main' | 'sub' | 'draft' | 'wave-group';
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly tone: CanvasNodeTone;
  readonly sub?: SubSessionView;
  readonly draftStep?: WorkflowStepSpec;
  readonly wave?: CanvasWaveSummary;
}

export type CanvasEdgeKind =
  | 'dispatch-prompt'
  | 'dispatch-parallel'
  | 'dispatch-bus'
  | 'dispatch-branch'
  | 'wave-link'
  | 'return'
  | 'after'
  | 'retry';

export interface CanvasEdgeLayout {
  readonly id: string;
  readonly kind: CanvasEdgeKind;
  readonly sourceId: string;
  readonly targetId: string;
  readonly path: string;
  readonly labelX: number;
  readonly labelY: number;
  readonly startX: number;
  readonly startY: number;
  readonly endX: number;
  readonly endY: number;
  readonly active: boolean;
  readonly dashed: boolean;
  readonly tone: 'main' | 'running' | 'succeeded' | 'queued' | 'failed' | 'retry';
  readonly charCount?: number;
  /** 主干汇流聚合的并行分支数。 */
  readonly count?: number;
  /** 省略边上的文字胶囊标签（如汇流分支线、波次串联线）。 */
  readonly hideLabel?: boolean;
  /** 密集模式下默认隐藏，仅在悬停或选中相关节点时浮现高亮（如绿色回传弧线）。 */
  readonly hoverOnly?: boolean;
  /** 悬停/选中这些节点中的任意一个时，该边同步高亮。 */
  readonly relatedNodeIds?: readonly string[];
}

export interface CanvasPoint {
  readonly x: number;
  readonly y: number;
}

export interface CanvasTransform {
  readonly x: number;
  readonly y: number;
  readonly scale: number;
}

export interface CanvasGraphOptions {
  /** 按 waveId 覆盖波次展开态（true=展开，false=折叠；缺省遵循 wave.defaultCollapsed）。 */
  readonly waveExpandOverrides?: Readonly<Record<string, boolean>>;
}

export interface CanvasGraphResult {
  readonly nodes: readonly CanvasNodeLayout[];
  readonly edges: readonly CanvasEdgeLayout[];
  readonly waves: readonly CanvasWaveSummary[];
  readonly waveHeaders: readonly CanvasWaveHeaderLayout[];
  readonly denseMode: boolean;
}

function cubicPoint(
  t: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  x3: number,
  y3: number,
): CanvasPoint {
  const mt = 1 - t;
  const mt2 = mt * mt;
  const t2 = t * t;
  return {
    x: mt2 * mt * x0 + 3 * mt2 * t * x1 + 3 * mt * t2 * x2 + t2 * t * x3,
    y: mt2 * mt * y0 + 3 * mt2 * t * y1 + 3 * mt * t2 * y2 + t2 * t * y3,
  };
}

/** 按同列节点数量动态收紧纵向行距，避免节点较多时把画布拉成超长竖柱。 */
function computeDynamicRowGap(columnSize: number): number {
  if (columnSize <= 3) return ROW_GAP;
  if (columnSize <= 6) return 52;
  return 28;
}

function statusSortRank(s: SubSessionStatus): number {
  return s === 'running' ? 0 : s === 'queued' ? 1 : s === 'succeeded' ? 2 : s === 'failed' ? 3 : 4;
}

/**
 * 同列节点排序：按状态优先级 + 创建时间排序，同时将 `retryOf` 重试链条紧贴在原节点正下方，
 * 避免重试虚线跨越多个无关节点竖穿画布。
 */
function orderColumnNodes(list: readonly SubSessionView[]): readonly SubSessionView[] {
  const colIds = new Set(list.map((s) => s.id));
  const retriesByOriginal = new Map<string, SubSessionView[]>();
  const roots: SubSessionView[] = [];

  for (const sub of list) {
    if (sub.retryOf && colIds.has(sub.retryOf) && sub.retryOf !== sub.id) {
      const bucket = retriesByOriginal.get(sub.retryOf);
      if (bucket) bucket.push(sub);
      else retriesByOriginal.set(sub.retryOf, [sub]);
    } else {
      roots.push(sub);
    }
  }

  const compare = (a: SubSessionView, b: SubSessionView): number => {
    const diff = statusSortRank(a.status) - statusSortRank(b.status);
    return diff !== 0 ? diff : a.createdAt - b.createdAt;
  };

  roots.sort(compare);

  const ordered: SubSessionView[] = [];
  const visited = new Set<string>();
  const appendWithRetries = (node: SubSessionView) => {
    if (visited.has(node.id)) return;
    visited.add(node.id);
    ordered.push(node);
    const retries = retriesByOriginal.get(node.id);
    if (!retries) return;
    retries.sort((a, b) => a.createdAt - b.createdAt);
    for (const child of retries) {
      appendWithRetries(child);
    }
  };

  for (const root of roots) {
    appendWithRetries(root);
  }
  // 兜底处理潜在的 retryOf 环
  for (const sub of list) {
    if (!visited.has(sub.id)) {
      appendWithRetries(sub);
    }
  }
  return ordered;
}

/** 计算单个波次内子会话的相对拓扑深度（从 1 开始）。 */
function computeWaveColumns(items: readonly SubSessionView[]): Map<number, SubSessionView[]> {
  const byId = new Map<string, SubSessionView>(items.map((s) => [s.id, s]));
  const depthMemo = new Map<string, number>();
  const visiting = new Set<string>();

  const getDepth = (id: string): number => {
    const cached = depthMemo.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return 1;
    visiting.add(id);
    const sub = byId.get(id);
    if (!sub) {
      visiting.delete(id);
      return 1;
    }
    const validAfter = (sub.after ?? []).filter((dep) => dep !== id && byId.has(dep));
    let depth = 1;
    if (validAfter.length > 0) {
      depth = 1 + Math.max(...validAfter.map((dep) => getDepth(dep)));
    } else if (sub.retryOf && sub.retryOf !== id && byId.has(sub.retryOf)) {
      depth = getDepth(sub.retryOf);
    }
    visiting.delete(id);
    depthMemo.set(id, depth);
    return depth;
  };

  const columns = new Map<number, SubSessionView[]>();
  for (const sub of items) {
    const d = getDepth(sub.id);
    const list = columns.get(d);
    if (list) list.push(sub);
    else columns.set(d, [sub]);
  }
  return columns;
}

/**
 * 将子会话按拓扑连通性（`after` / `retryOf`）和派发时间聚类为多轮波次（Wave）：
 * - 同一 `after` 或 `retryOf` 链条必然归属同一波次；
 * - 相邻逻辑任务单元创建时间间隔 >= WAVE_GAP_MS，或前一波全部结束后且距前一波最后创建时间 >= WAVE_SETTLED_GAP_MS 时，自动切分为新一波；
 * - 存在多波次时，既不活跃（无 running/queued）又非最新一波的历史波次默认标记 `defaultCollapsed: true`。
 */
export function clusterSubSessionWaves(
  subSessions: readonly SubSessionView[],
): readonly CanvasWaveSummary[] {
  if (subSessions.length === 0) return [];

  const byId = new Map<string, SubSessionView>(subSessions.map((s) => [s.id, s]));
  const parent = new Map<string, string>(subSessions.map((s) => [s.id, s.id]));

  const find = (id: string): string => {
    let cur = id;
    while (parent.get(cur) !== cur) {
      cur = parent.get(cur)!;
    }
    let walk = id;
    while (parent.get(walk) !== cur) {
      const next = parent.get(walk)!;
      parent.set(walk, cur);
      walk = next;
    }
    return cur;
  };

  const union = (a: string, b: string) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };

  for (const sub of subSessions) {
    for (const dep of sub.after ?? []) {
      if (dep !== sub.id && byId.has(dep)) union(sub.id, dep);
    }
    if (sub.retryOf && sub.retryOf !== sub.id && byId.has(sub.retryOf)) {
      union(sub.id, sub.retryOf);
    }
  }

  const componentMap = new Map<string, SubSessionView[]>();
  for (const sub of subSessions) {
    const root = find(sub.id);
    const bucket = componentMap.get(root);
    if (bucket) bucket.push(sub);
    else componentMap.set(root, [sub]);
  }

  interface LogicalUnit {
    readonly items: readonly SubSessionView[];
    readonly minCreatedAt: number;
    readonly maxCreatedAt: number;
  }

  const units: LogicalUnit[] = [...componentMap.values()]
    .map((items) => {
      const sorted = [...items].sort((a, b) => a.createdAt - b.createdAt);
      let minCreatedAt = Infinity;
      let maxCreatedAt = -Infinity;
      for (const item of sorted) {
        if (item.createdAt < minCreatedAt) minCreatedAt = item.createdAt;
        if (item.createdAt > maxCreatedAt) maxCreatedAt = item.createdAt;
      }
      return { items: sorted, minCreatedAt, maxCreatedAt };
    })
    .sort((a, b) => a.minCreatedAt - b.minCreatedAt);

  const rawWaves: SubSessionView[][] = [];
  for (const unit of units) {
    const prevWave = rawWaves[rawWaves.length - 1];
    if (!prevWave) {
      rawWaves.push([...unit.items]);
      continue;
    }

    let prevLastCreatedAt = -Infinity;
    let prevMaxEndedAt = -Infinity;
    let prevAllSettled = true;
    for (const item of prevWave) {
      if (item.createdAt > prevLastCreatedAt) prevLastCreatedAt = item.createdAt;
      const isSettled = item.status !== 'running' && item.status !== 'queued';
      if (!isSettled || item.endedAt === undefined) {
        prevAllSettled = false;
      } else if (item.endedAt > prevMaxEndedAt) {
        prevMaxEndedAt = item.endedAt;
      }
    }

    const timeGap = unit.minCreatedAt - prevLastCreatedAt;
    const isNewByGap = timeGap >= WAVE_GAP_MS;
    const isNewBySettled =
      prevAllSettled &&
      prevMaxEndedAt > -Infinity &&
      unit.minCreatedAt >= prevMaxEndedAt &&
      timeGap >= WAVE_SETTLED_GAP_MS;

    if (isNewByGap || isNewBySettled) {
      rawWaves.push([...unit.items]);
    } else {
      prevWave.push(...unit.items);
    }
  }

  const waveCount = rawWaves.length;
  return rawWaves.map((items, idx) => {
    let runningCount = 0;
    let queuedCount = 0;
    let succeededCount = 0;
    let failedCount = 0;
    let cancelledCount = 0;
    let minStartedAt = Infinity;
    let maxEndedAt = -Infinity;
    let allHaveEnd = true;

    for (const item of items) {
      if (item.status === 'running') runningCount += 1;
      else if (item.status === 'queued') queuedCount += 1;
      else if (item.status === 'succeeded') succeededCount += 1;
      else if (item.status === 'failed') failedCount += 1;
      else cancelledCount += 1;

      const s = item.startedAt ?? item.createdAt;
      if (s < minStartedAt) minStartedAt = s;
      if (item.endedAt === undefined) allHaveEnd = false;
      else if (item.endedAt > maxEndedAt) maxEndedAt = item.endedAt;
    }

    const isActive = runningCount > 0 || queuedCount > 0;
    const isLatest = idx === waveCount - 1;

    return {
      id: `wave-${idx + 1}`,
      index: idx + 1,
      items,
      runningCount,
      queuedCount,
      succeededCount,
      failedCount,
      cancelledCount,
      defaultCollapsed: waveCount > 1 && !isActive && !isLatest,
      ...(minStartedAt < Infinity ? { startedAt: minStartedAt } : {}),
      ...(allHaveEnd && maxEndedAt > -Infinity ? { endedAt: maxEndedAt } : {}),
    };
  });
}

function resolveWaveTone(wave: CanvasWaveSummary): CanvasNodeTone {
  if (wave.runningCount > 0) return 'running';
  if (wave.failedCount > 0) return 'failed';
  if (wave.queuedCount > 0) return 'queued';
  return 'succeeded';
}

function resolveWaveEdgeTone(wave: CanvasWaveSummary): CanvasEdgeLayout['tone'] {
  if (wave.runningCount > 0) return 'running';
  if (wave.failedCount > 0) return 'failed';
  if (wave.queuedCount > 0) return 'queued';
  return 'main';
}

/** 计算节点默认左→右分层拓扑坐标（所有波次展开态，多波次横向依次分列）。 */
export function computeAutoLayout(
  subSessions: readonly SubSessionView[],
): Readonly<Record<string, CanvasPoint>> {
  const positions: Record<string, CanvasPoint> = {};
  positions[MAIN_NODE_ID] = { x: 0, y: -CAPSULE_HEIGHT / 2 };

  const waves = clusterSubSessionWaves(subSessions);
  let cursorX = MAIN_NODE_WIDTH + COLUMN_GAP;

  for (const wave of waves) {
    const columns = computeWaveColumns(wave.items);
    const sortedCols = [...columns.keys()].sort((a, b) => a - b);

    for (const col of sortedCols) {
      const ordered = orderColumnNodes(columns.get(col)!);
      const colX = cursorX + (col - 1) * (SUB_NODE_WIDTH + COLUMN_GAP);
      const rowGap = computeDynamicRowGap(ordered.length);
      const totalHeight = ordered.length * CAPSULE_HEIGHT + Math.max(0, ordered.length - 1) * rowGap;
      const startY = -totalHeight / 2;

      ordered.forEach((sub, idx) => {
        positions[sub.id] = {
          x: colX,
          y: startY + idx * (CAPSULE_HEIGHT + rowGap),
        };
      });
    }

    const maxCol = sortedCols[sortedCols.length - 1] ?? 1;
    const waveSpan = maxCol * SUB_NODE_WIDTH + Math.max(0, maxCol - 1) * COLUMN_GAP;
    cursorX += waveSpan + WAVE_COLUMN_GAP;
  }

  return positions;
}

/** 结合自动波次拓扑布局、波次折叠态与用户手动拖拽偏移，生成全部画布节点与数据流连线。 */
export function buildCanvasGraph(
  subSessions: readonly SubSessionView[],
  manualOffsets: Readonly<Record<string, CanvasPoint>>,
  options?: CanvasGraphOptions,
): CanvasGraphResult {
  const waves = clusterSubSessionWaves(subSessions);
  const multiWave = waves.length > 1;
  const denseMode = subSessions.length > DENSE_RETURN_THRESHOLD || multiWave;
  const overrides = options?.waveExpandOverrides;

  const isWaveCollapsed = (wave: CanvasWaveSummary): boolean => {
    if (!multiWave) return false;
    const explicit = overrides?.[wave.id];
    return explicit !== undefined ? !explicit : wave.defaultCollapsed;
  };

  const applyOffset = (id: string, base: CanvasPoint): CanvasPoint => {
    const off = manualOffsets[id];
    return off ? { x: base.x + off.x, y: base.y + off.y } : base;
  };

  const mainPos = applyOffset(MAIN_NODE_ID, { x: 0, y: -CAPSULE_HEIGHT / 2 });
  const mainNode: CanvasNodeLayout = {
    id: MAIN_NODE_ID,
    kind: 'main',
    x: mainPos.x,
    y: mainPos.y,
    width: MAIN_NODE_WIDTH,
    height: CAPSULE_HEIGHT,
    tone: 'main',
  };

  const nodes: CanvasNodeLayout[] = [mainNode];
  const waveHeaders: CanvasWaveHeaderLayout[] = [];

  interface WavePlacement {
    readonly wave: CanvasWaveSummary;
    readonly collapsed: boolean;
    readonly groupNode?: CanvasNodeLayout;
    readonly subNodes: readonly CanvasNodeLayout[];
    readonly exitAnchor: CanvasPoint;
    readonly exitSourceId: string;
  }

  const placements: WavePlacement[] = [];
  let cursorX = MAIN_NODE_WIDTH + COLUMN_GAP;

  for (const wave of waves) {
    const collapsed = isWaveCollapsed(wave);
    if (collapsed) {
      const pos = applyOffset(wave.id, { x: cursorX, y: -WAVE_GROUP_HEIGHT / 2 });
      const groupNode: CanvasNodeLayout = {
        id: wave.id,
        kind: 'wave-group',
        x: pos.x,
        y: pos.y,
        width: WAVE_GROUP_WIDTH,
        height: WAVE_GROUP_HEIGHT,
        tone: resolveWaveTone(wave),
        wave,
      };
      nodes.push(groupNode);
      placements.push({
        wave,
        collapsed: true,
        groupNode,
        subNodes: [],
        exitAnchor: { x: groupNode.x + groupNode.width, y: groupNode.y + groupNode.height / 2 },
        exitSourceId: groupNode.id,
      });
      cursorX += WAVE_GROUP_WIDTH + WAVE_COLUMN_GAP;
      continue;
    }

    const columns = computeWaveColumns(wave.items);
    const sortedCols = [...columns.keys()].sort((a, b) => a - b);
    const waveSubNodes: CanvasNodeLayout[] = [];
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let firstColMinX = Infinity;

    for (const col of sortedCols) {
      const ordered = orderColumnNodes(columns.get(col)!);
      const colX = cursorX + (col - 1) * (SUB_NODE_WIDTH + COLUMN_GAP);
      const rowGap = computeDynamicRowGap(ordered.length);
      const totalHeight = ordered.length * CAPSULE_HEIGHT + Math.max(0, ordered.length - 1) * rowGap;
      const startY = -totalHeight / 2;

      ordered.forEach((sub, idx) => {
        const pos = applyOffset(sub.id, {
          x: colX,
          y: startY + idx * (CAPSULE_HEIGHT + rowGap),
        });
        const subNode: CanvasNodeLayout = {
          id: sub.id,
          kind: 'sub',
          x: pos.x,
          y: pos.y,
          width: SUB_NODE_WIDTH,
          height: CAPSULE_HEIGHT,
          tone: sub.status,
          sub,
        };
        nodes.push(subNode);
        waveSubNodes.push(subNode);
        if (subNode.x < minX) minX = subNode.x;
        if (subNode.x + subNode.width > maxX) maxX = subNode.x + subNode.width;
        if (subNode.y < minY) minY = subNode.y;
        if (subNode.y + subNode.height > maxY) maxY = subNode.y + subNode.height;
        if (col === sortedCols[0] && subNode.x < firstColMinX) firstColMinX = subNode.x;
      });
    }

    if (multiWave && waveSubNodes.length > 0) {
      waveHeaders.push({
        waveId: wave.id,
        wave,
        x: firstColMinX < Infinity ? firstColMinX : minX,
        y: minY - 40,
        width: SUB_NODE_WIDTH,
        collapsed: false,
      });
    }

    const maxCol = sortedCols[sortedCols.length - 1] ?? 1;
    const waveSpan = maxCol * SUB_NODE_WIDTH + Math.max(0, maxCol - 1) * COLUMN_GAP;
    const midY = minY < Infinity && maxY > -Infinity ? (minY + maxY) / 2 : 0;

    placements.push({
      wave,
      collapsed: false,
      subNodes: waveSubNodes,
      exitAnchor: { x: maxX > -Infinity ? maxX : cursorX + waveSpan, y: midY },
      exitSourceId: wave.id,
    });
    cursorX += waveSpan + WAVE_COLUMN_GAP;
  }

  const nodeMap = new Map<string, CanvasNodeLayout>(nodes.map((n) => [n.id, n]));
  const edges: CanvasEdgeLayout[] = [];

  // 1. 串联主智能体与各波次，以及波次内的依赖与重试边
  let prevAnchor: CanvasPoint = {
    x: mainNode.x + mainNode.width,
    y: mainNode.y + mainNode.height / 2,
  };
  let prevSourceId = MAIN_NODE_ID;

  for (const placement of placements) {
    const { wave, collapsed, groupNode } = placement;

    if (collapsed && groupNode) {
      const x0 = prevAnchor.x;
      const y0 = prevAnchor.y;
      const x3 = groupNode.x;
      const y3 = groupNode.y + groupNode.height / 2;
      const dx = Math.max(40, Math.abs(x3 - x0) * 0.45);
      const cx1 = x0 + dx;
      const cy1 = y0;
      const cx2 = x3 - dx;
      const cy2 = y3;
      const mid = cubicPoint(0.5, x0, y0, cx1, cy1, cx2, cy2, x3, y3);
      edges.push({
        id: `edge-wave-link-${wave.id}`,
        kind: 'wave-link',
        sourceId: prevSourceId,
        targetId: groupNode.id,
        path: `M ${x0} ${y0} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${x3} ${y3}`,
        labelX: mid.x,
        labelY: mid.y,
        startX: x0,
        startY: y0,
        endX: x3,
        endY: y3,
        active: wave.runningCount > 0,
        dashed: false,
        tone: resolveWaveEdgeTone(wave),
        hideLabel: true,
        relatedNodeIds: [prevSourceId, groupNode.id],
      });
      prevAnchor = placement.exitAnchor;
      prevSourceId = placement.exitSourceId;
      continue;
    }

    const waveById = new Map<string, SubSessionView>(wave.items.map((s) => [s.id, s]));
    const rootSubs = wave.items.filter((sub) => {
      const hasValidAfter = (sub.after ?? []).some((dep) => dep !== sub.id && waveById.has(dep));
      const hasValidRetry = Boolean(sub.retryOf && sub.retryOf !== sub.id && waveById.has(sub.retryOf));
      return !hasValidAfter && !hasValidRetry;
    });

    if (rootSubs.length > BUS_THRESHOLD) {
      // 并行主干汇流（Bus 路由）：一条主干 + 单个「并行派发 · N」标签 + 平滑分叉到各节点
      const targetNodes = rootSubs
        .map((sub) => nodeMap.get(sub.id))
        .filter((n): n is CanvasNodeLayout => Boolean(n));
      const minTargetX = targetNodes.reduce((acc, n) => Math.min(acc, n.x), Infinity);
      const x0 = prevAnchor.x;
      const y0 = prevAnchor.y;
      const busX =
        minTargetX < Infinity
          ? x0 + Math.max(46, Math.min(86, (minTargetX - x0) * 0.46))
          : x0 + 64;
      const busY = y0;
      const anyRunning = rootSubs.some((s) => s.status === 'running');
      const rootIds = rootSubs.map((s) => s.id);

      edges.push({
        id: `edge-bus-${wave.id}`,
        kind: 'dispatch-bus',
        sourceId: prevSourceId,
        targetId: wave.id,
        path: `M ${x0} ${y0} L ${busX} ${busY}`,
        labelX: (x0 + busX) / 2,
        labelY: busY,
        startX: x0,
        startY: y0,
        endX: busX,
        endY: busY,
        active: anyRunning,
        dashed: false,
        tone: anyRunning ? 'running' : 'main',
        count: rootSubs.length,
        relatedNodeIds: [prevSourceId, ...rootIds],
      });

      for (const sub of rootSubs) {
        const target = nodeMap.get(sub.id);
        if (!target) continue;
        const x3 = target.x;
        const y3 = target.y + target.height / 2;
        const dx = Math.max(36, Math.abs(x3 - busX) * 0.52);
        const cx1 = busX + dx;
        const cy1 = busY;
        const cx2 = x3 - dx;
        const cy2 = y3;
        const mid = cubicPoint(0.5, busX, busY, cx1, cy1, cx2, cy2, x3, y3);
        const isRunning = sub.status === 'running';

        edges.push({
          id: `edge-dispatch-${sub.id}`,
          kind: 'dispatch-branch',
          sourceId: prevSourceId,
          targetId: sub.id,
          path: `M ${busX} ${busY} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${x3} ${y3}`,
          labelX: mid.x,
          labelY: mid.y,
          startX: busX,
          startY: busY,
          endX: x3,
          endY: y3,
          active: isRunning,
          dashed: false,
          tone: isRunning ? 'running' : sub.status === 'failed' ? 'failed' : 'main',
          hideLabel: true,
          relatedNodeIds: [prevSourceId, sub.id],
        });
      }
    } else {
      // 小规模（<= 3 根）：保留直连曲线与经典边标签
      const hasMultipleRoots = rootSubs.length > 1;
      const primaryPromptRootId =
        rootSubs.find((s) => s.status === 'running')?.id ?? rootSubs[0]?.id;

      for (const sub of rootSubs) {
        const target = nodeMap.get(sub.id);
        if (!target) continue;
        const x0 = prevAnchor.x;
        const y0 = prevAnchor.y;
        const x3 = target.x;
        const y3 = target.y + target.height / 2;
        const dx = Math.max(52, Math.abs(x3 - x0) * 0.48);
        const cx1 = x0 + dx;
        const cy1 = y0;
        const cx2 = x3 - dx;
        const cy2 = y3;
        const mid = cubicPoint(0.5, x0, y0, cx1, cy1, cx2, cy2, x3, y3);
        const showPromptSize = !hasMultipleRoots || sub.id === primaryPromptRootId;
        const isRunning = sub.status === 'running';

        edges.push({
          id: `edge-dispatch-${sub.id}`,
          kind: showPromptSize ? 'dispatch-prompt' : 'dispatch-parallel',
          sourceId: prevSourceId,
          targetId: sub.id,
          path: `M ${x0} ${y0} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${x3} ${y3}`,
          labelX: mid.x,
          labelY: mid.y,
          startX: x0,
          startY: y0,
          endX: x3,
          endY: y3,
          active: isRunning,
          dashed: false,
          tone: isRunning ? 'running' : sub.status === 'failed' ? 'failed' : 'main',
          ...(showPromptSize ? { charCount: sub.prompt.length } : {}),
          ...(multiWave && wave.index > 1 ? { hideLabel: true } : {}),
          relatedNodeIds: [prevSourceId, sub.id],
        });
      }
    }

    // 2. 波次内 after 依赖接力边
    for (const sub of wave.items) {
      const target = nodeMap.get(sub.id);
      if (!target || !sub.after?.length) continue;
      for (const depId of sub.after) {
        const source = nodeMap.get(depId);
        if (!source) continue;
        const x0 = source.x + source.width;
        const y0 = source.y + source.height / 2;
        const x3 = target.x;
        const y3 = target.y + target.height / 2;
        const dx = Math.max(52, Math.abs(x3 - x0) * 0.5);
        const cx1 = x0 + dx;
        const cy1 = y0;
        const cx2 = x3 - dx;
        const cy2 = y3;
        const mid = cubicPoint(0.5, x0, y0, cx1, cy1, cx2, cy2, x3, y3);
        const depStatus = source.sub?.status;
        const isActive = depStatus === 'running' || sub.status === 'running';

        edges.push({
          id: `edge-after-${depId}-${sub.id}`,
          kind: 'after',
          sourceId: depId,
          targetId: sub.id,
          path: `M ${x0} ${y0} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${x3} ${y3}`,
          labelX: mid.x,
          labelY: mid.y,
          startX: x0,
          startY: y0,
          endX: x3,
          endY: y3,
          active: isActive,
          dashed: true,
          tone: depStatus === 'succeeded' ? 'succeeded' : isActive ? 'running' : 'queued',
          relatedNodeIds: [depId, sub.id],
        });
      }
    }

    // 3. 波次内 retryOf 重试链边
    for (const sub of wave.items) {
      if (!sub.retryOf || !waveById.has(sub.retryOf)) continue;
      const source = nodeMap.get(sub.retryOf);
      const target = nodeMap.get(sub.id);
      if (!source || !target) continue;
      const x0 = source.x + source.width / 2;
      const y0 = source.y + source.height;
      const x3 = target.x + target.width / 2;
      const y3 = target.y;
      const dy = Math.max(16, Math.abs(y3 - y0) * 0.45);
      const cx1 = x0;
      const cy1 = y0 + dy;
      const cx2 = x3;
      const cy2 = y3 - dy;
      const mid = cubicPoint(0.5, x0, y0, cx1, cy1, cx2, cy2, x3, y3);
      edges.push({
        id: `edge-retry-${sub.retryOf}-${sub.id}`,
        kind: 'retry',
        sourceId: sub.retryOf,
        targetId: sub.id,
        path: `M ${x0} ${y0} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${x3} ${y3}`,
        labelX: mid.x,
        labelY: mid.y,
        startX: x0,
        startY: y0,
        endX: x3,
        endY: y3,
        active: sub.status === 'running',
        dashed: true,
        tone: 'retry',
        hideLabel: denseMode,
        relatedNodeIds: [sub.retryOf, sub.id],
      });
    }

    prevAnchor = placement.exitAnchor;
    prevSourceId = placement.exitSourceId;
  }

  // 4. 已完成子智能体 → 主智能体的绿色结果回传弧线（密集模式下标记 hoverOnly，按需浮现高亮）
  let returnIndex = 0;
  for (const placement of placements) {
    if (placement.collapsed) continue;
    for (const sub of placement.wave.items) {
      if (sub.status !== 'succeeded') continue;
      const outputLen = sub.output?.trim().length ?? 0;
      if (outputLen === 0 && !sub.reportedToParent) continue;
      const source = nodeMap.get(sub.id);
      if (!source) continue;

      const hasDownstream = subSessions.some((other) => other.after?.includes(sub.id));
      if (hasDownstream && !sub.reportedToParent) continue;

      const x0 = source.x;
      const y0 = source.y + source.height * 0.62;
      const x3 = mainNode.x + mainNode.width * 0.46;
      const y3 = mainNode.y + mainNode.height;
      const arcDrop = denseMode
        ? Math.max(56, Math.abs(y0 - y3) * 0.25 + 48)
        : Math.max(54, Math.abs(y0 - y3) * 0.35 + 44 + returnIndex * 22);
      const lowestY = Math.max(y0, y3) + arcDrop;
      const cx1 = x0 - Math.max(56, Math.abs(x0 - x3) * 0.35);
      const cy1 = lowestY;
      const cx2 = x3 + 12;
      const cy2 = lowestY;
      const mid = cubicPoint(0.45, x0, y0, cx1, cy1, cx2, cy2, x3, y3);
      returnIndex += 1;

      edges.push({
        id: `edge-return-${sub.id}`,
        kind: 'return',
        sourceId: sub.id,
        targetId: MAIN_NODE_ID,
        path: `M ${x0} ${y0} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${x3} ${y3}`,
        labelX: mid.x,
        labelY: mid.y,
        startX: x0,
        startY: y0,
        endX: x3,
        endY: y3,
        active: false,
        dashed: false,
        tone: 'succeeded',
        ...(outputLen > 0 ? { charCount: outputLen } : {}),
        ...(denseMode ? { hoverOnly: true } : {}),
        relatedNodeIds: [sub.id],
      });
    }
  }

  return { nodes, edges, waves, waveHeaders, denseMode };
}

/** 计算编排草稿节点默认左→右分层拓扑坐标。 */
function computeDraftAutoLayout(
  steps: readonly WorkflowStepSpec[],
): Readonly<Record<string, CanvasPoint>> {
  const positions: Record<string, CanvasPoint> = {};
  const byId = new Map<string, WorkflowStepSpec>(steps.map((s) => [s.id, s]));

  const depthMemo = new Map<string, number>();
  const visiting = new Set<string>();
  const getDepth = (id: string): number => {
    const cached = depthMemo.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return 1;
    visiting.add(id);
    const step = byId.get(id);
    if (!step) {
      visiting.delete(id);
      return 1;
    }
    const validAfter = (step.after ?? []).filter((dep) => dep !== id && byId.has(dep));
    const depth = validAfter.length > 0 ? 1 + Math.max(...validAfter.map((dep) => getDepth(dep))) : 1;
    visiting.delete(id);
    depthMemo.set(id, depth);
    return depth;
  };

  const columns = new Map<number, WorkflowStepSpec[]>();
  for (const step of steps) {
    const d = getDepth(step.id);
    const list = columns.get(d);
    if (list) list.push(step);
    else columns.set(d, [step]);
  }

  positions[MAIN_NODE_ID] = { x: 0, y: -CAPSULE_HEIGHT / 2 };

  const sortedCols = [...columns.keys()].sort((a, b) => a - b);
  for (const col of sortedCols) {
    const ordered = columns.get(col)!;
    const colX = MAIN_NODE_WIDTH + COLUMN_GAP + (col - 1) * (SUB_NODE_WIDTH + COLUMN_GAP);
    const rowGap = computeDynamicRowGap(ordered.length);
    const totalHeight = ordered.length * CAPSULE_HEIGHT + Math.max(0, ordered.length - 1) * rowGap;
    const startY = -totalHeight / 2;

    ordered.forEach((step, idx) => {
      positions[step.id] = {
        x: colX,
        y: startY + idx * (CAPSULE_HEIGHT + rowGap),
      };
    });
  }

  return positions;
}

/** 结合自动拓扑布局与手动拖拽偏移，生成编排草稿模式的节点与虚线依赖连线。 */
export function buildDraftCanvasGraph(
  steps: readonly WorkflowStepSpec[],
  manualOffsets: Readonly<Record<string, CanvasPoint>>,
): CanvasGraphResult {
  const auto = computeDraftAutoLayout(steps);
  const byId = new Map<string, WorkflowStepSpec>(steps.map((s) => [s.id, s]));

  const resolvePos = (id: string): CanvasPoint => {
    const base = auto[id] ?? { x: 0, y: 0 };
    const off = manualOffsets[id];
    return off ? { x: base.x + off.x, y: base.y + off.y } : base;
  };

  const mainPos = resolvePos(MAIN_NODE_ID);
  const mainNode: CanvasNodeLayout = {
    id: MAIN_NODE_ID,
    kind: 'main',
    x: mainPos.x,
    y: mainPos.y,
    width: MAIN_NODE_WIDTH,
    height: CAPSULE_HEIGHT,
    tone: 'main',
  };

  const draftNodes: CanvasNodeLayout[] = steps.map((step) => {
    const pos = resolvePos(step.id);
    return {
      id: step.id,
      kind: 'draft',
      x: pos.x,
      y: pos.y,
      width: SUB_NODE_WIDTH,
      height: CAPSULE_HEIGHT,
      tone: 'draft',
      draftStep: step,
    };
  });

  const nodes: readonly CanvasNodeLayout[] = [mainNode, ...draftNodes];
  const nodeMap = new Map<string, CanvasNodeLayout>(nodes.map((n) => [n.id, n]));
  const edges: CanvasEdgeLayout[] = [];

  // 1. 识别直接由主智能体派发的根草稿节点（无有效 after 上游）
  const rootSteps = steps.filter(
    (step) => !(step.after ?? []).some((dep) => dep !== step.id && byId.has(dep)),
  );
  const hasMultipleRoots = rootSteps.length > 1;

  for (const step of rootSteps) {
    const target = nodeMap.get(step.id);
    if (!target) continue;
    const x0 = mainNode.x + mainNode.width;
    const y0 = mainNode.y + mainNode.height / 2;
    const x3 = target.x;
    const y3 = target.y + target.height / 2;
    const dx = Math.max(56, Math.abs(x3 - x0) * 0.48);
    const cx1 = x0 + dx;
    const cy1 = y0;
    const cx2 = x3 - dx;
    const cy2 = y3;
    const mid = cubicPoint(0.5, x0, y0, cx1, cy1, cx2, cy2, x3, y3);

    edges.push({
      id: `edge-draft-dispatch-${step.id}`,
      kind: hasMultipleRoots ? 'dispatch-parallel' : 'dispatch-prompt',
      sourceId: MAIN_NODE_ID,
      targetId: step.id,
      path: `M ${x0} ${y0} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${x3} ${y3}`,
      labelX: mid.x,
      labelY: mid.y,
      startX: x0,
      startY: y0,
      endX: x3,
      endY: y3,
      active: false,
      dashed: true,
      tone: 'main',
    });
  }

  // 2. 草稿节点间的 after 依赖接力虚线边
  for (const step of steps) {
    const target = nodeMap.get(step.id);
    if (!target || !step.after?.length) continue;
    const seenDeps = new Set<string>();
    for (const depId of step.after) {
      if (depId === step.id || seenDeps.has(depId)) continue;
      seenDeps.add(depId);
      const source = nodeMap.get(depId);
      if (!source) continue;
      const x0 = source.x + source.width;
      const y0 = source.y + source.height / 2;
      const x3 = target.x;
      const y3 = target.y + target.height / 2;
      const dx = Math.max(52, Math.abs(x3 - x0) * 0.5);
      const cx1 = x0 + dx;
      const cy1 = y0;
      const cx2 = x3 - dx;
      const cy2 = y3;
      const mid = cubicPoint(0.5, x0, y0, cx1, cy1, cx2, cy2, x3, y3);
      edges.push({
        id: `edge-draft-after-${depId}-${step.id}`,
        kind: 'after',
        sourceId: depId,
        targetId: step.id,
        path: `M ${x0} ${y0} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${x3} ${y3}`,
        labelX: mid.x,
        labelY: mid.y,
        startX: x0,
        startY: y0,
        endX: x3,
        endY: y3,
        active: false,
        dashed: true,
        tone: 'queued',
      });
    }
  }

  return { nodes, edges, waves: [], waveHeaders: [], denseMode: false };
}

/** 计算使全部节点与弧线舒适居中显示的视口平移和缩放值。 */
export function computeFitTransform(
  nodes: readonly CanvasNodeLayout[],
  viewportWidth: number,
  viewportHeight: number,
  bottomInset = 0,
): CanvasTransform {
  if (nodes.length === 0 || viewportWidth <= 0 || viewportHeight <= 0) {
    return { x: viewportWidth / 2, y: viewportHeight / 2, scale: 1 };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const n of nodes) {
    minX = Math.min(minX, n.x);
    minY = Math.min(minY, n.y);
    maxX = Math.max(maxX, n.x + n.width);
    maxY = Math.max(maxY, n.y + n.height);
  }
  // 给下方回传弧线与顶部 HUD / 波次标题留出舒适内边距
  const padX = 56;
  const padTop = 88;
  const padBottom = 84 + bottomInset;
  const availW = Math.max(120, viewportWidth - padX * 2);
  const availH = Math.max(120, viewportHeight - padTop - padBottom);
  const contentW = Math.max(1, maxX - minX);
  const contentH = Math.max(1, maxY - minY);
  // 绝不放大超过 1.0（避免缩放模糊），并把非 1.0 缩放吸附到清晰步进
  const rawScale = Math.min(1, availW / contentW, availH / contentH);
  const scale = rawScale >= 0.96 ? 1 : Math.max(0.5, Math.floor(rawScale * 20) / 20);
  const centerX = (minX + maxX) / 2;
  const centerY = (minY + maxY) / 2;
  const targetCenterX = viewportWidth / 2;
  const targetCenterY = padTop + availH / 2;

  return {
    x: Math.round(targetCenterX - centerX * scale),
    y: Math.round(targetCenterY - centerY * scale),
    scale,
  };
}

export function formatCompactChars(count: number, locale: 'zh' | 'en'): string {
  const value = count >= 1_000 ? `${(count / 1_000).toFixed(1).replace(/\.0$/u, '')}k` : String(count);
  return locale === 'zh' ? `${value} 字` : `${value} chars`;
}

export function formatElapsedClock(startedAt: number | undefined, endedAt: number | undefined, nowMs: number): string {
  if (!startedAt) return '00:00';
  const totalSec = Math.max(0, Math.floor(((endedAt ?? nowMs) - startedAt) / 1_000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}
