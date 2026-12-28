import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MAX_ENTRIES_PER_SESSION,
  DEFAULT_MAX_SESSIONS,
  ThreadStateLedger,
  createThreadStateLedger,
  mergeMissingItemsInOrder,
  pickMoreCompleteItem,
  runVanishGuard,
} from '../../shared/src/threadStateLedger.ts';
import type { Item } from '../../shared/src/viewModel/chat.ts';

function userItem(id: string, text = `user-${id}`): Item {
  return { kind: 'user', id, text };
}

function assistantItem(id: string, markdown: string, streaming = false, reasoning?: string): Item {
  return {
    kind: 'assistant',
    id,
    markdown,
    streaming,
    ...(reasoning !== undefined ? { reasoning } : {}),
  };
}

function activityItem(id: string, status: 'running' | 'ok' | 'error', output?: string): Item {
  return {
    kind: 'activity',
    id,
    tool: 'bash',
    variant: 'command',
    label: 'bash',
    status,
    ...(output !== undefined ? { output } : {}),
  };
}

function exploreItem(id: string, status: 'running' | 'ok' | 'error', count: number): Item {
  return {
    kind: 'explore',
    id,
    summary: `${count} reads`,
    status,
    entries: Array.from({ length: count }, (_, idx) => ({
      id: `${id}-e${idx}`,
      label: `read file-${idx}.ts`,
      status: 'ok' as const,
      path: `file-${idx}.ts`,
    })),
  };
}

describe('ThreadStateLedger', () => {
  it('reconcileSnapshot: 陈旧快照不会抹掉实时流式写入的消息，也不会让流式文本倒退', () => {
    const ledger = createThreadStateLedger();
    const u1 = userItem('u1', 'hello');
    const a1Live = assistantItem('a1', 'hello world, streaming...', true, 'thinking deeply');
    const a2Live = assistantItem('a2', 'second live message', true);

    ledger.markLiveWrite('s1', ['a1', 'a2'], 200);

    const staleIncoming: Item[] = [u1, assistantItem('a1', 'hello', true, 'thin')];
    const result = ledger.reconcileSnapshot({
      sessionKey: 's1',
      prevSessionKey: 's1',
      prevItems: [u1, a1Live, a2Live],
      incomingItems: staleIncoming,
      reason: 'sync',
      requestedAt: 100,
      snapshotAt: 150,
    });

    expect(result.ignored).toBe(false);
    expect(result.preservedLiveIds).toEqual(['a2']);
    expect(result.items.map((item) => item.id)).toEqual(['u1', 'a1', 'a2']);
    const mergedA1 = result.items[1];
    expect(mergedA1?.kind).toBe('assistant');
    if (mergedA1?.kind === 'assistant') {
      expect(mergedA1.markdown).toBe('hello world, streaming...');
      expect(mergedA1.reasoning).toBe('thinking deeply');
    }
  });

  it('reconcileSnapshot: 权威新快照可以正常更新和移除旧条目', () => {
    const ledger = createThreadStateLedger();
    const u1 = userItem('u1', 'hello');
    const a1Old = assistantItem('a1', 'draft', true);
    const a2Old = assistantItem('a2', 'temp', true);

    ledger.markLiveWrite('s1', ['a1', 'a2'], 100);

    const freshIncoming: Item[] = [u1, assistantItem('a1', 'final answer', false)];
    const result = ledger.reconcileSnapshot({
      sessionKey: 's1',
      prevSessionKey: 's1',
      prevItems: [u1, a1Old, a2Old],
      incomingItems: freshIncoming,
      reason: 'snapshot',
      requestedAt: 300,
      snapshotAt: 320,
    });

    expect(result.preservedLiveIds).toEqual([]);
    expect(result.items).toEqual(freshIncoming);
  });

  it('reconcileSnapshot: 权威 reset 在陈旧重放时降级为合并模式，新 reset 正常生效并清理过期 liveWrites', () => {
    const ledger = createThreadStateLedger();
    const u1 = userItem('u1', 'first');
    const a1 = assistantItem('a1', 'streamed reply', false);
    const a2 = assistantItem('a2', 'after rollback', true);

    ledger.markLiveWrite('s1', ['a1'], 500);

    // 1. 陈旧 reset（snapshotAt=300 < latestLiveWriteAt=500）必须降级
    const staleReset = ledger.reconcileSnapshot({
      sessionKey: 's1',
      prevSessionKey: 's1',
      prevItems: [u1, a1],
      incomingItems: [u1],
      reason: 'reset',
      snapshotAt: 300,
    });
    expect(staleReset.downgradedReset).toBe(true);
    expect(staleReset.preservedLiveIds).toEqual(['a1']);
    expect(staleReset.items.map((item) => item.id)).toEqual(['u1', 'a1']);

    // 2. 权威 reset（snapshotAt=600 >= latestLiveWriteAt=500）正常采用并清理旧 liveWrite
    const authReset = ledger.reconcileSnapshot({
      sessionKey: 's1',
      prevSessionKey: 's1',
      prevItems: [u1, a1],
      incomingItems: [u1],
      reason: 'reset',
      snapshotAt: 600,
    });
    expect(authReset.downgradedReset).toBe(false);
    expect(authReset.items.map((item) => item.id)).toEqual(['u1']);
    expect(ledger.getLiveWriteAt('s1', 'a1')).toBeUndefined();
    expect(ledger.getSessionStats('s1')?.lastAuthoritativeResetAt).toBe(600);

    // 3. reset 后再收到旧 sync（requestedAt=550）不会复活已回滚的 a1，但保留更新的 a2
    ledger.markLiveWrite('s1', ['a2'], 650);
    const postResetSync = ledger.reconcileSnapshot({
      sessionKey: 's1',
      prevSessionKey: 's1',
      prevItems: [u1, a2],
      incomingItems: [u1],
      reason: 'sync',
      requestedAt: 550,
    });
    expect(postResetSync.items.map((item) => item.id)).toEqual(['u1', 'a2']);
  });

  it('tombstone: 显式删除/回滚的条目不会被旧快照、切换快照或增量 patch 复活', () => {
    const ledger = createThreadStateLedger();
    const u1 = userItem('u1');
    const a1 = assistantItem('a1', 'deleted');
    const a2 = assistantItem('a2', 'kept');

    ledger.markLiveWrite('s1', ['a1', 'a2'], 200);
    ledger.addTombstone('s1', ['a1'], 300);

    const syncResult = ledger.reconcileSnapshot({
      sessionKey: 's1',
      prevSessionKey: 's1',
      prevItems: [u1, a1, a2],
      incomingItems: [u1, a1, a2],
      reason: 'sync',
      requestedAt: 100,
      snapshotAt: 120,
    });
    expect(syncResult.droppedTombstoneIds).toEqual(['a1']);
    expect(syncResult.preservedLiveIds).toEqual([]);
    expect(syncResult.items.map((item) => item.id)).toEqual(['u1', 'a2']);

    const switchResult = ledger.reconcileSnapshot({
      sessionKey: 's1',
      prevSessionKey: 'other',
      prevItems: [userItem('x')],
      incomingItems: [u1, a1, a2],
      reason: 'switch',
    });
    expect(switchResult.droppedTombstoneIds).toEqual(['a1']);
    expect(switchResult.items.map((item) => item.id)).toEqual(['u1', 'a2']);

    const patchResult = ledger.applyIncrementalPatch({
      sessionKey: 's1',
      prevSessionKey: 's1',
      prevItems: [u1, a2],
      order: ['u1', 'a1', 'a2'],
      upsert: [a1],
      now: 400,
    });
    expect(patchResult.droppedTombstoneIds).toEqual(['a1']);
    expect(patchResult.items.map((item) => item.id)).toEqual(['u1', 'a2']);

    // 较新的权威 reset（snapshotAt=500 > tombstoneAt=300）可以重新接纳同 id 条目
    const resetResult = ledger.reconcileSnapshot({
      sessionKey: 's1',
      prevSessionKey: 's1',
      prevItems: [u1, a2],
      incomingItems: [u1, a1, a2],
      reason: 'reset',
      snapshotAt: 500,
    });
    expect(resetResult.items.map((item) => item.id)).toEqual(['u1', 'a1', 'a2']);
  });

  it('switch: 切换会话正常替换为目标会话快照，不混入旧会话条目', () => {
    const ledger = createThreadStateLedger();
    ledger.markLiveWrite('s1', ['s1-a1'], 500);

    const s1Items = [userItem('s1-u1'), assistantItem('s1-a1', 'session 1')];
    const s2Items = [userItem('s2-u1'), assistantItem('s2-a1', 'session 2')];

    const switched = ledger.reconcileSnapshot({
      sessionKey: 's2',
      prevSessionKey: 's1',
      prevItems: s1Items,
      incomingItems: s2Items,
      reason: 'switch',
    });
    expect(switched.items).toEqual(s2Items);
    expect(switched.preservedLiveIds).toEqual([]);

    // 即使 reason 为 sync，但 sessionKey !== prevSessionKey，仍按会话切换处理
    const implicitSwitch = ledger.reconcileSnapshot({
      sessionKey: 's2',
      prevSessionKey: 's1',
      prevItems: s1Items,
      incomingItems: s2Items,
      reason: 'sync',
    });
    expect(implicitSwitch.items).toEqual(s2Items);
  });

  it('重连乱序快照合并保序：缺失的多个实时条目按各自相对锚点插回', () => {
    const ledger = createThreadStateLedger();
    const m0 = userItem('m0');
    const m1 = userItem('m1');
    const m2 = assistantItem('m2', 'live-2', true);
    const m3 = userItem('m3');
    const m4 = assistantItem('m4', 'live-4', true);
    const m5 = userItem('m5');
    const m6 = assistantItem('m6', 'live-6', true);

    ledger.markLiveWrite('s1', ['m0', 'm2', 'm4', 'm6'], 250);

    const result = ledger.reconcileSnapshot({
      sessionKey: 's1',
      prevSessionKey: 's1',
      prevItems: [m0, m1, m2, m3, m4, m5, m6],
      incomingItems: [m1, m3, m5],
      reason: 'sync',
      requestedAt: 200,
    });

    expect(result.preservedLiveIds).toEqual(['m0', 'm2', 'm4', 'm6']);
    expect(result.items.map((item) => item.id)).toEqual(['m0', 'm1', 'm2', 'm3', 'm4', 'm5', 'm6']);
  });

  it('applyIncrementalPatch: 跨会话丢弃，同会话自动记录 liveWrite 并按 order 合并', () => {
    const ledger = createThreadStateLedger();
    const u1 = userItem('u1');
    const a1 = assistantItem('a1', 'part 1', true);
    const a1Updated = assistantItem('a1', 'part 1 + part 2', false);
    const a2 = assistantItem('a2', 'bonus', true);

    const ignored = ledger.applyIncrementalPatch({
      sessionKey: 's2',
      prevSessionKey: 's1',
      prevItems: [u1, a1],
      order: ['u1', 'a1'],
      upsert: [a1Updated],
      now: 100,
    });
    expect(ignored.ignored).toBe(true);
    expect(ignored.items).toEqual([u1, a1]);
    expect(ledger.getLiveWriteAt('s2', 'a1')).toBeUndefined();

    const applied = ledger.applyIncrementalPatch({
      sessionKey: 's1',
      prevSessionKey: 's1',
      prevItems: [u1, a1],
      order: ['u1', 'a1'],
      upsert: [a1Updated, a2],
      now: 300,
    });
    expect(applied.ignored).toBe(false);
    expect(applied.items.map((item) => item.id)).toEqual(['u1', 'a1', 'a2']);
    expect(applied.items[1]).toEqual(a1Updated);
    expect(ledger.getLiveWriteAt('s1', 'a1')).toBe(300);
    expect(ledger.getLiveWriteAt('s1', 'a2')).toBe(300);
  });

  it('checkVanishGuard / runVanishGuard: 检测并按原相对位置自愈消失的非 tombstone 条目', () => {
    const ledger = createThreadStateLedger();
    const m1 = userItem('m1');
    const m2 = assistantItem('m2', 'keep me');
    const m3 = assistantItem('m3', 'deleted intentionally');
    const m4 = userItem('m4');
    const m5 = assistantItem('m5', 'tail');

    ledger.addTombstone('s1', ['m3'], 100);

    // 同会话 sync 违例：m2、m5 消失，m3 为 tombstone 不应恢复
    const guarded = ledger.checkVanishGuard({
      sessionKey: 's1',
      prevSessionKey: 's1',
      prevItems: [m1, m2, m3, m4, m5],
      nextItems: [m1, m4],
      reason: 'sync',
    });
    expect(guarded.triggered).toBe(true);
    expect(guarded.vanishedIds).toEqual(['m2', 'm5']);
    expect(guarded.healedItems.map((item) => item.id)).toEqual(['m1', 'm2', 'm4', 'm5']);

    // switch 与合法 reset 不触发守卫
    expect(
      ledger.checkVanishGuard({
        sessionKey: 's2',
        prevSessionKey: 's1',
        prevItems: [m1, m2],
        nextItems: [m4],
        reason: 'switch',
      }).triggered,
    ).toBe(false);
    expect(
      ledger.checkVanishGuard({
        sessionKey: 's1',
        prevSessionKey: 's1',
        prevItems: [m1, m2],
        nextItems: [m1],
        reason: 'reset',
      }).triggered,
    ).toBe(false);

    // 无消失时不触发，直接复用 nextItems 引用
    const clean = runVanishGuard({
      sessionKey: 's1',
      prevSessionKey: 's1',
      prevItems: [m1, m2],
      nextItems: [m1, m2, m4],
      reason: 'patch',
    });
    expect(clean.triggered).toBe(false);
    expect(clean.vanishedIds).toEqual([]);
  });

  it('authoritativeDrops: 带权威时间戳快照移除的条目不误触 VanishGuard 复活', () => {
    const ledger = createThreadStateLedger();
    const u1 = userItem('u1', 'keep');
    const cold = userItem('cold-send-1', 'pending prompt');
    const real = userItem('u2-real', 'server prompt');
    const rolledBack = assistantItem('a-old', 'rolled back reply', false);

    ledger.markLiveWrite('s1', ['cold-send-1', 'a-old'], 100);

    const reconciled = ledger.reconcileSnapshot({
      sessionKey: 's1',
      prevSessionKey: 's1',
      prevItems: [u1, cold, rolledBack],
      incomingItems: [u1, real],
      reason: 'sync',
      snapshotAt: 200,
    });
    expect(reconciled.items).toEqual([u1, real]);
    expect(reconciled.preservedLiveIds).toEqual([]);
    expect(reconciled.authoritativelyDroppedIds).toEqual(['cold-send-1', 'a-old']);

    // 紧跟 VanishGuard 不应将冷启动占位或回滚条目当作异常消失复活
    const guard = ledger.checkVanishGuard({
      sessionKey: 's1',
      prevSessionKey: 's1',
      prevItems: [u1, cold, rolledBack],
      nextItems: reconciled.items,
      reason: 'sync',
    });
    expect(guard.triggered).toBe(false);
    expect(guard.vanishedIds).toEqual([]);
    expect(guard.healedItems).toEqual([u1, real]);

    // 无 liveWrite 记录的旧条目在带 snapshotAt > 0 的权威快照中被移除时，同样豁免 VanishGuard
    const historyItem = assistantItem('hist-1', 'old turn');
    const rollbackRec = ledger.reconcileSnapshot({
      sessionKey: 's1',
      prevSessionKey: 's1',
      prevItems: [u1, historyItem],
      incomingItems: [u1],
      reason: 'sync',
      snapshotAt: 300,
    });
    expect(rollbackRec.authoritativelyDroppedIds).toEqual(['hist-1']);
    expect(
      ledger.checkVanishGuard({
        sessionKey: 's1',
        prevSessionKey: 's1',
        prevItems: [u1, historyItem],
        nextItems: rollbackRec.items,
        reason: 'sync',
      }).triggered,
    ).toBe(false);
  });

  it('authoritativeDrops: 无时间戳快照或跳过 reconcileSnapshot 丢条目时 VanishGuard 仍触发自愈', () => {
    const ledger = createThreadStateLedger();
    const u1 = userItem('u1');
    const a1 = assistantItem('a1', 'must stay');
    const a2 = assistantItem('a2', 'live chunk', true);

    ledger.markLiveWrite('s1', ['a2'], 200);

    // 1. 裸快照（无 snapshotAt 且无 requestedAt）丢条目：不得记入 authoritativeDrops，VanishGuard 必须自愈
    const bare = ledger.reconcileSnapshot({
      sessionKey: 's1',
      prevSessionKey: 's1',
      prevItems: [u1, a1],
      incomingItems: [u1],
      reason: 'sync',
    });
    expect(bare.authoritativelyDroppedIds).toEqual([]);
    const bareGuard = ledger.checkVanishGuard({
      sessionKey: 's1',
      prevSessionKey: 's1',
      prevItems: [u1, a1],
      nextItems: bare.items,
      reason: 'sync',
    });
    expect(bareGuard.triggered).toBe(true);
    expect(bareGuard.vanishedIds).toEqual(['a1']);
    expect(bareGuard.healedItems).toEqual([u1, a1]);

    // 2. 陈旧快照（snapshotAt < liveWriteAt）不会将 a2 记入 authoritativeDrops；若跳过 reconcileSnapshot 直接丢条目，VanishGuard 仍自愈
    const stale = ledger.reconcileSnapshot({
      sessionKey: 's1',
      prevSessionKey: 's1',
      prevItems: [u1, a2],
      incomingItems: [u1],
      reason: 'sync',
      snapshotAt: 100,
    });
    expect(stale.preservedLiveIds).toEqual(['a2']);
    expect(stale.authoritativelyDroppedIds).toEqual([]);
    const bypassedGuard = ledger.checkVanishGuard({
      sessionKey: 's1',
      prevSessionKey: 's1',
      prevItems: [u1, a2],
      nextItems: [u1],
      reason: 'sync',
    });
    expect(bypassedGuard.triggered).toBe(true);
    expect(bypassedGuard.vanishedIds).toEqual(['a2']);
    expect(bypassedGuard.healedItems).toEqual([u1, a2]);
  });

  it('authoritativeDrops: 被权威移除的 id 再次 markLiveWrite 后重新受保护', () => {
    const ledger = createThreadStateLedger();
    const u1 = userItem('u1');
    const a1 = assistantItem('a1', 'first life');

    ledger.markLiveWrite('s1', ['a1'], 100);
    const dropped = ledger.reconcileSnapshot({
      sessionKey: 's1',
      prevSessionKey: 's1',
      prevItems: [u1, a1],
      incomingItems: [u1],
      reason: 'sync',
      snapshotAt: 200,
    });
    expect(dropped.authoritativelyDroppedIds).toEqual(['a1']);
    expect(
      ledger.checkVanishGuard({
        sessionKey: 's1',
        prevSessionKey: 's1',
        prevItems: [u1, a1],
        nextItems: [u1],
        reason: 'sync',
      }).triggered,
    ).toBe(false);

    // 再次实时写入同一 id，应将其移出 authoritativeDrops 并恢复保护
    ledger.markLiveWrite('s1', ['a1'], 300);
    const guarded = ledger.checkVanishGuard({
      sessionKey: 's1',
      prevSessionKey: 's1',
      prevItems: [u1, a1],
      nextItems: [u1],
      reason: 'sync',
    });
    expect(guarded.triggered).toBe(true);
    expect(guarded.vanishedIds).toEqual(['a1']);
    expect(guarded.healedItems).toEqual([u1, a1]);
  });

  it('pickMoreCompleteItem: 覆盖 assistant / activity / explore / 纯前缀延续场景', () => {
    // 本地已完成但快照仍为 running 且更短 -> 保留本地
    expect(pickMoreCompleteItem(activityItem('t1', 'ok', 'done'), activityItem('t1', 'running', 'd'))).toEqual(
      activityItem('t1', 'ok', 'done'),
    );
    // 状态相同且快照输出是本地的纯前缀延续 -> 采纳更长快照
    expect(pickMoreCompleteItem(activityItem('t1', 'running', 'ab'), activityItem('t1', 'running', 'abcd'))).toEqual(
      activityItem('t1', 'running', 'abcd'),
    );
    // explore 保留条目更多且已结束的本地版本
    const exploreDone = pickMoreCompleteItem(exploreItem('e1', 'ok', 3), exploreItem('e1', 'running', 1));
    expect(exploreDone.kind === 'explore' && exploreDone.status).toBe('ok');
    const exploreLonger = pickMoreCompleteItem(exploreItem('e1', 'running', 1), exploreItem('e1', 'running', 3));
    expect(exploreLonger.kind === 'explore' && exploreLonger.entries.length).toBe(3);
    // assistant 流式纯前缀延续可采纳更长文本；已结束状态不被倒退回 streaming
    const extended = pickMoreCompleteItem(
      assistantItem('a1', 'hello', true, 'r1'),
      assistantItem('a1', 'hello world', true, 'r12'),
    );
    expect(extended.kind === 'assistant' && extended.markdown).toBe('hello world');
    const noRegress = pickMoreCompleteItem(
      assistantItem('a1', 'hello', false),
      assistantItem('a1', 'hello world', true),
    );
    expect(noRegress.kind === 'assistant' && noRegress.streaming).toBe(false);
  });

  it('mergeMissingItemsInOrder: 重复 id 仅恢复一次且无缺失时返回原数组引用', () => {
    const m1 = userItem('m1');
    const m2 = assistantItem('m2', 'live');
    const unchanged = mergeMissingItemsInOrder([m1, m2], [m1, m2], () => true);
    expect(unchanged.items).toEqual([m1, m2]);
    expect(unchanged.preservedIds).toEqual([]);

    const dedup = mergeMissingItemsInOrder([m1], [m2, m1, m2], () => true);
    expect(dedup.preservedIds).toEqual(['m2']);
    expect(dedup.items.map((i) => i.id)).toEqual(['m2', 'm1']);
  });

  it('有界 LRU 淘汰与 clearSession：防止长运行内存泄漏', () => {
    expect(DEFAULT_MAX_SESSIONS).toBe(64);
    expect(DEFAULT_MAX_ENTRIES_PER_SESSION).toBe(2000);

    const ledger = new ThreadStateLedger({ maxSessions: 3, maxEntriesPerSession: 4 });
    ledger.markLiveWrite('s1', ['a'], 1);
    ledger.markLiveWrite('s2', ['b'], 2);
    ledger.markLiveWrite('s3', ['c'], 3);
    // 访问 s1 使其成为最新，淘汰目标变为 s2
    ledger.markLiveWrite('s1', ['a'], 4);
    ledger.markLiveWrite('s4', ['d'], 5);

    expect(ledger.getSessionCount()).toBe(3);
    expect(ledger.getSessionKeys()).toEqual(['s3', 's1', 's4']);

    ledger.markLiveWrite('s4', ['i1', 'i2', 'i3', 'i4', 'i5', 'i6'], 10);
    ledger.addTombstone('s4', ['t1', 't2', 't3', 't4', 't5'], 10);
    const stats = ledger.getSessionStats('s4');
    expect(stats?.liveWriteCount).toBe(4);
    expect(stats?.tombstoneCount).toBe(4);
    expect(ledger.getLiveWriteAt('s4', 'i1')).toBeUndefined();
    expect(ledger.getLiveWriteAt('s4', 'i6')).toBe(10);
    expect(ledger.hasTombstone('s4', 't1')).toBe(false);
    expect(ledger.hasTombstone('s4', 't5')).toBe(true);

    ledger.clearSession('s4');
    expect(ledger.getSessionStats('s4')).toBeUndefined();
    expect(ledger.getSessionCount()).toBe(2);
  });

  it('性能基准：2000 items 单次 reconcileSnapshot / applyIncrementalPatch / checkVanishGuard 保持 O(N)', () => {
    const ledger = createThreadStateLedger();
    const count = 2000;
    const prevItems: Item[] = [];
    const incomingItems: Item[] = [];
    const liveIds: string[] = [];

    for (let i = 0; i < count; i++) {
      const id = `item-${i}`;
      const item = i % 2 === 0 ? userItem(id, `prompt ${i}`) : assistantItem(id, `reply ${i}`, false);
      prevItems.push(item);
      if (i % 10 === 0) {
        liveIds.push(id);
      } else {
        incomingItems.push(item);
      }
    }

    ledger.markLiveWrite('bench', liveIds, 200);

    const t0 = performance.now();
    const reconciled = ledger.reconcileSnapshot({
      sessionKey: 'bench',
      prevSessionKey: 'bench',
      prevItems,
      incomingItems,
      reason: 'sync',
      requestedAt: 100,
    });
    const reconcileMs = performance.now() - t0;

    expect(reconciled.items.length).toBe(count);
    expect(reconciled.preservedLiveIds.length).toBe(count / 10);
    expect(reconcileMs).toBeLessThan(150);

    const order = prevItems.map((item) => item.id);
    const t1 = performance.now();
    const patched = ledger.applyIncrementalPatch({
      sessionKey: 'bench',
      prevSessionKey: 'bench',
      prevItems,
      order,
      upsert: [assistantItem('item-1', 'updated reply', false)],
      now: 250,
    });
    const patchMs = performance.now() - t1;

    expect(patched.items.length).toBe(count);
    expect(patchMs).toBeLessThan(150);

    const t2 = performance.now();
    const guarded = ledger.checkVanishGuard({
      sessionKey: 'bench',
      prevSessionKey: 'bench',
      prevItems,
      nextItems: incomingItems,
      reason: 'sync',
    });
    const guardMs = performance.now() - t2;

    expect(guarded.triggered).toBe(true);
    expect(guarded.vanishedIds.length).toBe(count / 10);
    expect(guarded.healedItems.length).toBe(count);
    expect(guardMs).toBeLessThan(150);
  });
});
