/**
 * 对话流虚拟滚动纯计算模块：高度估算、前缀和布局、二分查找可见窗口与向前追加锚点检测。
 */
import type { Item } from '@harness-deck/shared';
import type { ThreadRow } from '../threadRows.ts';

export const THREAD_GAP = 14;
export const DEFAULT_VIEWPORT_HEIGHT = 720;
export const OVERSCAN_PX = 600;
export const MIN_OVERSCAN_COUNT = 3;
export const STICK_THRESHOLD = 48;
export const BUTTON_THRESHOLD = 240;
export const LOAD_OLDER_THRESHOLD = 320;
/** 折叠后的思考轨迹卡片高度（头部一行）。 */
export const GROUP_COLLAPSED_HEIGHT = 38;
const GROUP_BODY_ITEM_GAP = 4;

export interface VirtualLayout {
  readonly offsets: Float64Array;
  readonly sizes: Float64Array;
  readonly totalHeight: number;
}

export interface VisibleRange {
  readonly startIndex: number;
  readonly endIndex: number;
}

export interface PrependAnchor {
  readonly anchorId: string;
  readonly prevIndex: number;
  readonly nextIndex: number;
}

const itemHeightCache = new WeakMap<Item, number>();

function countWrappedLines(text: string, charsPerLine: number): number {
  let wrappedLines = 0;
  let start = 0;
  while (true) {
    const nl = text.indexOf('\n', start);
    const len = nl === -1 ? text.length - start : nl - start;
    wrappedLines += Math.max(1, Math.ceil(len / charsPerLine));
    if (nl === -1) break;
    start = nl + 1;
  }
  return wrappedLines;
}

function countCodeFences(text: string): number {
  let fences = 0;
  let pos = 0;
  while ((pos = text.indexOf('```', pos)) !== -1) {
    fences += 1;
    pos += 3;
  }
  return Math.floor(fences / 2);
}

/** 根据条目类型和内容长度给出初始高度估算，降低未测量条目滚入时的高度修正幅度。 */
export function estimateItemHeight(item: Item): number {
  const cached = itemHeightCache.get(item);
  if (cached !== undefined) return cached;

  let estimate: number;
  switch (item.kind) {
    case 'turnDone':
      estimate = 24;
      break;
    case 'activity':
      estimate = item.variant === 'subagent' ? 92 : 20;
      break;
    case 'explore':
      estimate = 20;
      break;
    case 'notice':
      estimate = 44;
      break;
    case 'changes':
      estimate = 64 + Math.min(item.files.length, 8) * 28;
      break;
    case 'user': {
      const wrappedLines = countWrappedLines(item.text, 56);
      const textHeight = Math.min(640, 28 + wrappedLines * 22);
      const imageHeight = item.images?.length ? 88 : 0;
      const attachHeight = item.attachments?.length ? 30 : 0;
      estimate = textHeight + imageHeight + attachHeight;
      break;
    }
    case 'assistant': {
      const md = item.markdown;
      const reasoningHeight = item.reasoning ? 34 : 0;
      if (!md) {
        estimate = Math.max(36, reasoningHeight);
      } else {
        const wrappedLines = countWrappedLines(md, 76);
        const codeBlocks = countCodeFences(md);
        estimate = Math.min(3600, reasoningHeight + 24 + wrappedLines * 22 + codeBlocks * 48);
      }
      break;
    }
  }

  itemHeightCache.set(item, estimate);
  return estimate;
}

/** 行的初始高度估算：单行沿用条目估算，思考轨迹按折叠/展开分别估算。 */
export function estimateRowHeight(row: ThreadRow, expanded = false): number {
  if (!row.grouped) return estimateItemHeight(row.items[0]!);
  if (!expanded) return GROUP_COLLAPSED_HEIGHT;
  const body = row.items.reduce((sum, item) => sum + estimateItemHeight(item) + GROUP_BODY_ITEM_GAP, 0);
  return GROUP_COLLAPSED_HEIGHT + body;
}

/** 计算每个条目的高度与顶部偏移（前缀和）。 */
export function computeVirtualLayout(
  rows: readonly ThreadRow[],
  measured: ReadonlyMap<string, number>,
  gap = THREAD_GAP,
  expandedRowIds?: ReadonlySet<string>,
): VirtualLayout {
  const count = rows.length;
  const offsets = new Float64Array(count);
  const sizes = new Float64Array(count);
  if (count === 0) {
    return { offsets, sizes, totalHeight: 0 };
  }

  let cursor = 0;
  for (let i = 0; i < count; i++) {
    const row = rows[i]!;
    const cached = measured.get(row.id);
    const size =
      cached !== undefined && cached > 0
        ? cached
        : estimateRowHeight(row, expandedRowIds?.has(row.id) ?? false);
    offsets[i] = cursor;
    sizes[i] = size;
    cursor += size + gap;
  }

  return {
    offsets,
    sizes,
    totalHeight: Math.max(0, cursor - gap),
  };
}

/** 二分查找给定滚动位置与视口高度对应的渲染区间（含上下 overscan）。 */
export function computeVisibleRange(
  layout: VirtualLayout,
  scrollOffset: number,
  viewportHeight: number,
  overscanPx = OVERSCAN_PX,
  minOverscanCount = MIN_OVERSCAN_COUNT,
): VisibleRange {
  const count = layout.offsets.length;
  if (count === 0) {
    return { startIndex: 0, endIndex: -1 };
  }

  const effectiveViewport = viewportHeight > 0 ? viewportHeight : DEFAULT_VIEWPORT_HEIGHT;
  const clampedScroll = Math.max(0, scrollOffset);
  const windowStart = Math.max(0, clampedScroll - overscanPx);
  const windowEnd = clampedScroll + effectiveViewport + overscanPx;

  // 寻找第一个底部 >= windowStart 的条目
  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (layout.offsets[mid]! + layout.sizes[mid]! < windowStart) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const rawStart = lo;

  // 寻找最后一个顶部 <= windowEnd 的条目
  lo = rawStart;
  hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (layout.offsets[mid]! <= windowEnd) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  const rawEnd = lo;

  const startIndex = Math.max(0, rawStart - minOverscanCount);
  const endIndex = Math.min(count - 1, Math.max(rawStart, rawEnd) + minOverscanCount);
  return { startIndex, endIndex };
}

/**
 * 检测同一会话中是否在前部插入了更早的历史条目，返回用于保持滚动位置的锚点。
 * 检查前若干条以兼容分页边界处少量条目合并的情况。
 */
export function detectPrependAnchor(
  prevRows: readonly ThreadRow[],
  nextRows: readonly ThreadRow[],
): PrependAnchor | undefined {
  if (prevRows.length === 0 || nextRows.length <= prevRows.length) return undefined;
  const probeLimit = Math.min(4, prevRows.length);
  for (let prevIndex = 0; prevIndex < probeLimit; prevIndex++) {
    const anchorId = prevRows[prevIndex]!.id;
    // 先按行 id 找；分页边界可能与新条目合并进同一个思考轨迹，再按组内条目 id 兜底
    let nextIndex = nextRows.findIndex((row) => row.id === anchorId);
    if (nextIndex < 0) {
      nextIndex = nextRows.findIndex((row) => row.items.some((item) => item.id === anchorId));
    }
    if (nextIndex > prevIndex) {
      return { anchorId, prevIndex, nextIndex };
    }
  }
  return undefined;
}
