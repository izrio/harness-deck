/**
 * 跨端共享的唯一消息状态账本（ThreadStateLedger）与运行时防消失守卫（VanishGuard）。
 *
 * 核心不变式：
 * 1. 滞后快照绝不能抹掉实时流式写入的消息，也不能让流式文本倒退闪烁。
 * 2. 显式删除/回滚的条目记录为 tombstone，防止旧快照让已删条目复活。
 * 3. 按 `sessionKey` 作用域隔离追踪，所有内部 Map 严格有界（LRU 淘汰）防内存泄漏。
 * 4. 所有对账、增量应用与守卫检测严格保持 O(N) 时间复杂度。
 */

import type { Item } from './viewModel/chat.ts';

export const DEFAULT_MAX_SESSIONS = 64;
export const DEFAULT_MAX_ENTRIES_PER_SESSION = 2000;

export type LedgerReconcileReason = 'reset' | 'sync' | 'switch' | 'snapshot';
export type VanishGuardReason = LedgerReconcileReason | 'patch';

export interface ThreadStateLedgerOptions {
  readonly maxSessions?: number;
  readonly maxEntriesPerSession?: number;
}

export interface ReconcileSnapshotParams {
  readonly sessionKey: string;
  readonly prevSessionKey: string;
  readonly prevItems: readonly Item[];
  readonly incomingItems: readonly Item[];
  readonly reason: LedgerReconcileReason;
  readonly snapshotAt?: number;
  readonly requestedAt?: number;
  readonly now?: number;
}

export interface ReconcileResult {
  readonly items: readonly Item[];
  readonly ignored: boolean;
  readonly preservedLiveIds: readonly string[];
  readonly droppedTombstoneIds: readonly string[];
  readonly authoritativelyDroppedIds: readonly string[];
  readonly downgradedReset?: boolean;
}

export interface ApplyIncrementalPatchParams {
  readonly sessionKey: string;
  readonly prevSessionKey: string;
  readonly prevItems: readonly Item[];
  readonly order: readonly string[];
  readonly upsert: readonly Item[];
  readonly now?: number;
}

export interface VanishGuardParams {
  readonly sessionKey: string;
  readonly prevSessionKey: string;
  readonly prevItems: readonly Item[];
  readonly nextItems: readonly Item[];
  readonly reason: VanishGuardReason;
}

export interface VanishGuardResult {
  readonly triggered: boolean;
  readonly vanishedIds: readonly string[];
  readonly healedItems: readonly Item[];
}

export interface SessionLedgerStats {
  readonly liveWriteCount: number;
  readonly tombstoneCount: number;
  readonly lastAuthoritativeResetAt: number;
  readonly latestLiveWriteAt: number;
}

interface SessionLedgerState {
  readonly liveWrites: Map<string, number>;
  readonly tombstones: Map<string, number>;
  readonly authoritativeDrops: Map<string, number>;
  lastAuthoritativeResetAt: number;
  latestLiveWriteAt: number;
}

function touchMapEntry<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  while (map.size > maxSize) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

function deduplicateItemsById(items: readonly Item[]): Item[] {
  const indexById = new Map<string, number>();
  const result: Item[] = [];
  for (const item of items) {
    const existing = indexById.get(item.id);
    if (existing !== undefined) {
      result[existing] = item;
    } else {
      indexById.set(item.id, result.length);
      result.push(item);
    }
  }
  return result;
}

/**
 * 同一条 id 在本地存在比快照更新的实时写入时，保留更完整的本地版本，避免流式文本或状态倒退闪烁。
 */
export function pickMoreCompleteItem(local: Item, incoming: Item): Item {
  if (local.kind !== incoming.kind) {
    return local;
  }

  switch (local.kind) {
    case 'assistant': {
      const inc = incoming as Extract<Item, { readonly kind: 'assistant' }>;
      const localTextLen = local.markdown.length + (local.reasoning?.length ?? 0);
      const incTextLen = inc.markdown.length + (inc.reasoning?.length ?? 0);
      if (localTextLen >= incTextLen) {
        return local;
      }
      // 仅当快照正文是对本地内容的纯前缀延续且未将已结束状态倒退回流式态时，才采纳更长内容。
      const isPrefixExtension = inc.markdown.startsWith(local.markdown);
      const reasoningCompatible =
        !local.reasoning || (inc.reasoning !== undefined && inc.reasoning.startsWith(local.reasoning));
      const statusCompatible = local.streaming || !inc.streaming;
      if (isPrefixExtension && reasoningCompatible && statusCompatible) {
        return inc;
      }
      return local;
    }
    case 'activity': {
      const inc = incoming as Extract<Item, { readonly kind: 'activity' }>;
      const localFinished = local.status !== 'running';
      const incRunning = inc.status === 'running';
      if (localFinished && incRunning) {
        return local;
      }
      const localOut = local.output ?? '';
      const incOut = inc.output ?? '';
      if (inc.status === local.status && incOut.length > localOut.length && incOut.startsWith(localOut)) {
        return inc;
      }
      return local;
    }
    case 'explore': {
      const inc = incoming as Extract<Item, { readonly kind: 'explore' }>;
      if (local.status !== 'running' && inc.status === 'running') {
        return local;
      }
      if (inc.status === local.status && inc.entries.length > local.entries.length) {
        return inc;
      }
      return local;
    }
    case 'changes': {
      const inc = incoming as Extract<Item, { readonly kind: 'changes' }>;
      return inc.files.length > local.files.length ? inc : local;
    }
    case 'user':
    case 'turnDone':
    case 'notice':
      return local;
  }
}

/**
 * 纯函数 O(N) 保序合并：将 `prevItems` 中缺失于 `baseItems` 且满足 `shouldPreserve` 的条目
 * 按原相对锚点位置合并回结果列表。
 */
export function mergeMissingItemsInOrder(
  baseItems: readonly Item[],
  prevItems: readonly Item[],
  shouldPreserve: (item: Item) => boolean,
): { readonly items: readonly Item[]; readonly preservedIds: readonly string[] } {
  const baseIndexById = new Map<string, number>();
  let idx = 0;
  for (const item of baseItems) {
    baseIndexById.set(item.id, idx);
    idx += 1;
  }

  const head: Item[] = [];
  const afterBucket = new Map<number, Item[]>();
  const preservedIds: string[] = [];
  const preservedSeen = new Set<string>();
  let anchorIndex = -1;

  for (const prev of prevItems) {
    const existingIdx = baseIndexById.get(prev.id);
    if (existingIdx !== undefined) {
      anchorIndex = existingIdx;
      continue;
    }
    if (preservedSeen.has(prev.id) || !shouldPreserve(prev)) {
      continue;
    }
    preservedSeen.add(prev.id);
    preservedIds.push(prev.id);
    if (anchorIndex === -1) {
      head.push(prev);
    } else {
      let bucket = afterBucket.get(anchorIndex);
      if (!bucket) {
        bucket = [];
        afterBucket.set(anchorIndex, bucket);
      }
      bucket.push(prev);
    }
  }

  if (preservedIds.length === 0) {
    return { items: baseItems, preservedIds };
  }

  const merged: Item[] = [];
  for (const item of head) {
    merged.push(item);
  }
  let baseIdx = 0;
  for (const item of baseItems) {
    merged.push(item);
    const bucket = afterBucket.get(baseIdx);
    if (bucket) {
      for (const preserved of bucket) {
        merged.push(preserved);
      }
    }
    baseIdx += 1;
  }
  return { items: merged, preservedIds };
}

/**
 * 纯函数 O(N) VanishGuard 检测与自愈：
 * 在同会话非 `switch` / 非合法 `reset` 场景下，检查是否有非 tombstone 且非豁免的条目从 `prevItems` 突然消失，
 * 并将其按原相对位置自愈恢复回 `healedItems`。
 */
export function runVanishGuard(
  params: VanishGuardParams & {
    readonly tombstones?: ReadonlyMap<string, number>;
    readonly exemptIds?: ReadonlyMap<string, number> | ReadonlySet<string>;
  },
): VanishGuardResult {
  const { sessionKey, prevSessionKey, prevItems, nextItems, reason, tombstones, exemptIds } = params;

  if (sessionKey !== prevSessionKey || reason === 'switch' || reason === 'reset' || prevItems.length === 0) {
    return { triggered: false, vanishedIds: [], healedItems: nextItems };
  }

  const { items: healedItems, preservedIds: vanishedIds } = mergeMissingItemsInOrder(
    nextItems,
    prevItems,
    (item) => !tombstones?.has(item.id) && !exemptIds?.has(item.id),
  );

  if (vanishedIds.length === 0) {
    return { triggered: false, vanishedIds: [], healedItems: nextItems };
  }

  return {
    triggered: true,
    vanishedIds,
    healedItems,
  };
}

/**
 * 跨端共享的唯一消息状态账本，按 `sessionKey` 维护有界的实时写入时间戳与 tombstone 集合。
 */
export class ThreadStateLedger {
  private readonly maxSessions: number;
  private readonly maxEntriesPerSession: number;
  private readonly sessions = new Map<string, SessionLedgerState>();

  constructor(options?: ThreadStateLedgerOptions) {
    this.maxSessions = Math.max(1, options?.maxSessions ?? DEFAULT_MAX_SESSIONS);
    this.maxEntriesPerSession = Math.max(1, options?.maxEntriesPerSession ?? DEFAULT_MAX_ENTRIES_PER_SESSION);
  }

  private getOrCreateSession(sessionKey: string): SessionLedgerState {
    let state = this.sessions.get(sessionKey);
    if (state) {
      // 刷新会话 LRU 顺序
      this.sessions.delete(sessionKey);
      this.sessions.set(sessionKey, state);
      return state;
    }
    state = {
      liveWrites: new Map<string, number>(),
      tombstones: new Map<string, number>(),
      authoritativeDrops: new Map<string, number>(),
      lastAuthoritativeResetAt: 0,
      latestLiveWriteAt: 0,
    };
    touchMapEntry(this.sessions, sessionKey, state, this.maxSessions);
    return state;
  }

  markLiveWrite(sessionKey: string, itemIds: readonly string[], now: number = Date.now()): void {
    if (itemIds.length === 0) return;
    const state = this.getOrCreateSession(sessionKey);
    for (const id of itemIds) {
      state.authoritativeDrops.delete(id);
      const prevAt = state.liveWrites.get(id);
      const nextAt = prevAt !== undefined && prevAt > now ? prevAt : now;
      touchMapEntry(state.liveWrites, id, nextAt, this.maxEntriesPerSession);
      if (nextAt > state.latestLiveWriteAt) {
        state.latestLiveWriteAt = nextAt;
      }
    }
  }

  addTombstone(sessionKey: string, itemIds: readonly string[], now: number = Date.now()): void {
    if (itemIds.length === 0) return;
    const state = this.getOrCreateSession(sessionKey);
    for (const id of itemIds) {
      const prevAt = state.tombstones.get(id);
      const nextAt = prevAt !== undefined && prevAt > now ? prevAt : now;
      touchMapEntry(state.tombstones, id, nextAt, this.maxEntriesPerSession);
    }
  }

  clearSession(sessionKey: string): void {
    this.sessions.delete(sessionKey);
  }

  hasTombstone(sessionKey: string, itemId: string): boolean {
    return this.sessions.get(sessionKey)?.tombstones.has(itemId) ?? false;
  }

  getLiveWriteAt(sessionKey: string, itemId: string): number | undefined {
    return this.sessions.get(sessionKey)?.liveWrites.get(itemId);
  }

  getSessionStats(sessionKey: string): SessionLedgerStats | undefined {
    const state = this.sessions.get(sessionKey);
    if (!state) return undefined;
    return {
      liveWriteCount: state.liveWrites.size,
      tombstoneCount: state.tombstones.size,
      lastAuthoritativeResetAt: state.lastAuthoritativeResetAt,
      latestLiveWriteAt: state.latestLiveWriteAt,
    };
  }

  getSessionCount(): number {
    return this.sessions.size;
  }

  getSessionKeys(): readonly string[] {
    return [...this.sessions.keys()];
  }

  reconcileSnapshot(params: ReconcileSnapshotParams): ReconcileResult {
    const {
      sessionKey,
      prevSessionKey,
      prevItems,
      incomingItems,
      reason,
      snapshotAt,
      requestedAt,
      now = Date.now(),
    } = params;

    const state = this.getOrCreateSession(sessionKey);
    const droppedTombstoneIds: string[] = [];

    // 切换会话：直接采用新会话快照，仅过滤新会话已 tombstone 的条目。
    if (sessionKey !== prevSessionKey || reason === 'switch') {
      const filtered: Item[] = [];
      for (const item of incomingItems) {
        if (state.tombstones.has(item.id)) {
          droppedTombstoneIds.push(item.id);
          continue;
        }
        state.authoritativeDrops.delete(item.id);
        filtered.push(item);
      }
      return {
        items: deduplicateItemsById(filtered),
        ignored: false,
        preservedLiveIds: [],
        droppedTombstoneIds,
        authoritativelyDroppedIds: [],
      };
    }

    // 同会话权威重置：若 snapshotAt 明确早于本地最新 liveWrite，视为陈旧重放并降级为合并模式。
    let downgradedReset = false;
    if (reason === 'reset') {
      const isStaleReset =
        snapshotAt !== undefined && state.latestLiveWriteAt > 0 && snapshotAt < state.latestLiveWriteAt;
      if (!isStaleReset) {
        const resetAt = snapshotAt ?? now;
        if (resetAt > state.lastAuthoritativeResetAt) {
          state.lastAuthoritativeResetAt = resetAt;
        }
        // 清理已被本次权威重置覆盖的历史 liveWrite，避免后续 sync 误将已回滚条目复活。
        let remainingMax = 0;
        for (const [id, writeAt] of state.liveWrites) {
          if (writeAt <= resetAt) {
            state.liveWrites.delete(id);
          } else if (writeAt > remainingMax) {
            remainingMax = writeAt;
          }
        }
        state.latestLiveWriteAt = remainingMax;

        const filtered: Item[] = [];
        for (const item of incomingItems) {
          const tombstoneAt = state.tombstones.get(item.id);
          if (tombstoneAt !== undefined && (snapshotAt === undefined || tombstoneAt >= snapshotAt)) {
            droppedTombstoneIds.push(item.id);
            continue;
          }
          state.authoritativeDrops.delete(item.id);
          filtered.push(item);
        }
        return {
          items: deduplicateItemsById(filtered),
          ignored: false,
          preservedLiveIds: [],
          droppedTombstoneIds,
          authoritativelyDroppedIds: [],
          downgradedReset: false,
        };
      }
      downgradedReset = true;
    }

    // sync / snapshot（或被降级的 reset）：严格保护更新的实时写入并过滤 tombstone。
    const prevById = new Map<string, Item>();
    for (const item of prevItems) {
      prevById.set(item.id, item);
    }

    const itemSnapshotTime = snapshotAt ?? requestedAt ?? 0;
    const missingBaseline = requestedAt ?? snapshotAt ?? 0;

    const dedupedIncoming = deduplicateItemsById(incomingItems);
    const baseItems: Item[] = [];
    for (const incoming of dedupedIncoming) {
      if (state.tombstones.has(incoming.id)) {
        droppedTombstoneIds.push(incoming.id);
        continue;
      }
      state.authoritativeDrops.delete(incoming.id);
      const local = prevById.get(incoming.id);
      const liveWriteAt = state.liveWrites.get(incoming.id);
      if (local && liveWriteAt !== undefined && itemSnapshotTime < liveWriteAt) {
        baseItems.push(pickMoreCompleteItem(local, incoming));
      } else {
        baseItems.push(incoming);
      }
    }

    const authoritativelyDroppedIds: string[] = [];
    const authoritativelyDroppedSeen = new Set<string>();
    const { items, preservedIds: preservedLiveIds } = mergeMissingItemsInOrder(
      baseItems,
      prevItems,
      (prev) => {
        if (state.tombstones.has(prev.id)) {
          return false;
        }
        const liveWriteAt = state.liveWrites.get(prev.id);
        if (liveWriteAt !== undefined && liveWriteAt > missingBaseline) {
          return true;
        }
        // 仅在快照携带明确时间戳（missingBaseline > 0）时，才将其对缺失条目的移除记为权威删减并豁免 VanishGuard；
        // 无时间戳证明的裸快照不得免检，以免意外丢消息绕过守卫自愈。
        if (missingBaseline > 0 && !authoritativelyDroppedSeen.has(prev.id)) {
          authoritativelyDroppedSeen.add(prev.id);
          authoritativelyDroppedIds.push(prev.id);
          touchMapEntry(state.authoritativeDrops, prev.id, missingBaseline, this.maxEntriesPerSession);
        }
        return false;
      },
    );

    return {
      items,
      ignored: false,
      preservedLiveIds,
      droppedTombstoneIds,
      authoritativelyDroppedIds,
      ...(downgradedReset ? { downgradedReset: true } : {}),
    };
  }

  applyIncrementalPatch(params: ApplyIncrementalPatchParams): ReconcileResult {
    const { sessionKey, prevSessionKey, prevItems, order, upsert, now = Date.now() } = params;

    if (sessionKey !== prevSessionKey) {
      return {
        items: prevItems,
        ignored: true,
        preservedLiveIds: [],
        droppedTombstoneIds: [],
        authoritativelyDroppedIds: [],
      };
    }

    const state = this.getOrCreateSession(sessionKey);
    const droppedTombstoneIds: string[] = [];
    const byId = new Map<string, Item>();

    for (const item of prevItems) {
      if (state.tombstones.has(item.id)) {
        droppedTombstoneIds.push(item.id);
        continue;
      }
      byId.set(item.id, item);
    }

    const acceptedUpsertIds: string[] = [];
    for (const item of upsert) {
      if (state.tombstones.has(item.id)) {
        droppedTombstoneIds.push(item.id);
        continue;
      }
      byId.set(item.id, item);
      acceptedUpsertIds.push(item.id);
    }

    if (acceptedUpsertIds.length > 0) {
      this.markLiveWrite(sessionKey, acceptedUpsertIds, now);
    }

    const seen = new Set<string>();
    const items: Item[] = [];
    for (const id of order) {
      if (seen.has(id) || state.tombstones.has(id)) {
        continue;
      }
      const item = byId.get(id);
      if (item) {
        seen.add(id);
        items.push(item);
      }
    }

    // 防止已接受的 upsert 条目因 order 遗漏而静默丢失。
    for (const id of acceptedUpsertIds) {
      if (seen.has(id)) continue;
      const item = byId.get(id);
      if (item) {
        seen.add(id);
        items.push(item);
      }
    }

    return {
      items,
      ignored: false,
      preservedLiveIds: [],
      droppedTombstoneIds,
      authoritativelyDroppedIds: [],
    };
  }

  checkVanishGuard(params: VanishGuardParams): VanishGuardResult {
    const state = this.sessions.get(params.sessionKey);
    return runVanishGuard({
      ...params,
      tombstones: state?.tombstones,
      exemptIds: state?.authoritativeDrops,
    });
  }
}

export function createThreadStateLedger(options?: ThreadStateLedgerOptions): ThreadStateLedger {
  return new ThreadStateLedger(options);
}
