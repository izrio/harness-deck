import { describe, expect, it, beforeEach } from 'vitest';
import {
  applyHostMessage,
  closeSplitPane,
  dockToSplitPane,
  getState,
  resetStoreForTests,
  setSplitLayout,
  setSplitSlotTab,
} from '../src/store.ts';

describe('split pane store state', () => {
  beforeEach(() => {
    resetStoreForTests();
    applyHostMessage({
      type: 'tabs',
      payload: {
        active: 't1',
        items: [
          { key: 't1', backendId: 'claude', title: 'Main', running: false, needsAttention: false },
          { key: 't2', backendId: 'dsh', title: 'Worktree A', running: true, needsAttention: false },
          { key: 't3', backendId: 'codex', title: 'Worktree B', running: false, needsAttention: false },
        ],
      },
    });
  });

  it('auto-populates secondary slots when switching to cols-2 and grid-3', () => {
    setSplitLayout('cols-2');
    expect(getState().splitLayout).toBe('cols-2');
    expect(getState().splitSlotKeys).toEqual(['t2']);

    setSplitLayout('grid-3');
    expect(getState().splitSlotKeys).toEqual(['t2', 't3']);
  });

  it('updates slot assignment, caches paneUpdate snapshots, and collapses cleanly on close', () => {
    setSplitLayout('cols-2');
    setSplitSlotTab(0, 't3');
    expect(getState().splitSlotKeys).toEqual(['t3']);

    applyHostMessage({
      type: 'paneUpdate',
      payload: {
        tabKey: 't3',
        backendId: 'codex',
        session: { title: 'Worktree B', running: true, hasOlder: false, loadingOlder: false, sync: 'live' },
        items: [{ kind: 'user', id: 'u1', text: 'Run tests' }],
        interactions: [],
      },
    });
    expect(getState().paneSnapshots.t3?.items).toHaveLength(1);
    expect(getState().paneSnapshots.t3?.session.running).toBe(true);

    closeSplitPane(0);
    expect(getState().splitLayout).toBe('single');
    expect(getState().splitSlotKeys).toEqual([]);
  });

  it('reconciles splitSlotKeys and prunes stale paneSnapshots when active tab changes or a tab closes', () => {
    setSplitLayout('cols-2');
    expect(getState().splitSlotKeys).toEqual(['t2']);

    applyHostMessage({
      type: 'paneUpdate',
      payload: {
        tabKey: 't2',
        backendId: 'dsh',
        session: { title: 'Worktree A', running: false, hasOlder: false, loadingOlder: false, sync: 'live' },
        items: [],
        interactions: [],
      },
    });
    expect(getState().paneSnapshots.t2).toBeDefined();

    // Activating t2 as the primary pane must remove t2 from secondary slots and backfill with t3 or t1
    applyHostMessage({
      type: 'tabs',
      payload: {
        active: 't2',
        items: [
          { key: 't1', backendId: 'claude', title: 'Main', running: false, needsAttention: false },
          { key: 't2', backendId: 'dsh', title: 'Worktree A', running: true, needsAttention: false },
          { key: 't3', backendId: 'codex', title: 'Worktree B', running: false, needsAttention: false },
        ],
      },
    });
    expect(getState().splitSlotKeys).not.toContain('t2');
    expect(getState().splitSlotKeys).toEqual(['t1']);

    // Closing t2 must prune its cached paneSnapshot
    applyHostMessage({
      type: 'tabs',
      payload: {
        active: 't1',
        items: [
          { key: 't1', backendId: 'claude', title: 'Main', running: false, needsAttention: false },
          { key: 't3', backendId: 'codex', title: 'Worktree B', running: false, needsAttention: false },
        ],
      },
    });
    expect(getState().paneSnapshots.t2).toBeUndefined();
    expect(getState().splitSlotKeys).toEqual(['t3']);
  });

  it('preserves non-chat splitSlots while reconciling sibling chat slots on tabs update', () => {
    dockToSplitPane({ kind: 'diff', path: 'src/app.ts' });
    setSplitLayout('grid-3');
    expect(getState().splitSlots).toEqual([
      { kind: 'diff', path: 'src/app.ts' },
      { kind: 'chat', tabKey: 't2' },
    ]);
    expect(getState().splitSlotKeys).toEqual(['', 't2']);

    applyHostMessage({
      type: 'tabs',
      payload: {
        active: 't2',
        items: [
          { key: 't1', backendId: 'claude', title: 'Main', running: false, needsAttention: false },
          { key: 't2', backendId: 'dsh', title: 'Worktree A', running: true, needsAttention: false },
          { key: 't3', backendId: 'codex', title: 'Worktree B', running: false, needsAttention: false },
        ],
      },
    });

    expect(getState().splitSlots).toEqual([
      { kind: 'diff', path: 'src/app.ts' },
      { kind: 'chat', tabKey: 't1' },
    ]);
    expect(getState().splitSlotKeys).toEqual(['', 't1']);
  });
});
