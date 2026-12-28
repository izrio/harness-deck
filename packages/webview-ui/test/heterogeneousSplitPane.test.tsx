// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  dockToSplitPane,
  setSplitSlotKind,
} from '../src/store/actions/chat.ts';
import {
  applyHostMessage,
  closeSplitPane,
  getState,
  resetStoreForTests,
  setSplitLayout,
  setSplitSlotTab,
} from '../src/store.ts';
import { makeSnapshot, mockVsCodeApi } from './setup.ts';

vi.mock('../src/components/DiffViewerModal.tsx', () => ({
  DiffViewerModal: ({ embedded }: { readonly embedded?: boolean }) => (
    <div data-testid="mock-diff-viewer" data-embedded={embedded ? 'true' : 'false'}>
      Mock DiffViewer
    </div>
  ),
}));

vi.mock('../src/components/workbench/TerminalView.tsx', () => ({
  default: ({
    embedded,
    embeddedTerminalId,
  }: {
    readonly embedded?: boolean;
    readonly embeddedTerminalId?: string;
  }) => (
    <div
      data-testid="mock-terminal-view"
      data-embedded={embedded ? 'true' : 'false'}
      data-terminal-id={embeddedTerminalId ?? ''}
    >
      Mock TerminalView
    </div>
  ),
}));

vi.mock('../src/components/workbench/BrowserView.tsx', () => ({
  default: ({
    embedded,
    panelTabId,
  }: {
    readonly embedded?: boolean;
    readonly panelTabId?: string;
  }) => (
    <div
      data-testid="mock-browser-view"
      data-embedded={embedded ? 'true' : 'false'}
      data-panel-tab-id={panelTabId ?? ''}
    >
      Mock BrowserView
    </div>
  ),
}));

import { SplitPaneWorkspace } from '../src/components/SplitPaneWorkspace.tsx';

const vscode = mockVsCodeApi();

function lastSetSplitTabs(): readonly string[] | undefined {
  const calls = vscode.posted.filter(
    (msg): msg is { type: 'setSplitTabs'; payload: { tabKeys: string[] } } =>
      typeof msg === 'object' &&
      msg !== null &&
      (msg as { type?: string }).type === 'setSplitTabs',
  );
  return calls.at(-1)?.payload.tabKeys;
}

describe('heterogeneous split panes (F4 "Split Anything")', () => {
  beforeEach(() => {
    vscode.reset();
    resetStoreForTests();
    applyHostMessage({
      type: 'snapshot',
      payload: makeSnapshot({
        locale: 'en',
        tabs: {
          active: 't1',
          items: [
            { key: 't1', backendId: 'claude', title: 'Main', running: false, needsAttention: false },
            { key: 't2', backendId: 'dsh', title: 'Worker A', running: false, needsAttention: false },
            { key: 't3', backendId: 'codex', title: 'Worker B', running: false, needsAttention: false },
          ],
        },
        terminal: {
          activeId: 'term-1',
          sessions: [
            { id: 'term-1', title: 'bash', cwd: '/repo', running: true, busy: false, cols: 80, rows: 24, createdAt: 1000 },
            { id: 'term-2', title: 'vitest', cwd: '/repo', running: true, busy: true, cols: 80, rows: 24, createdAt: 1001 },
          ],
        },
      }),
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('dockToSplitPane auto-expands single -> cols-2 and keeps splitSlotKeys empty for non-chat slots', () => {
    expect(getState().splitLayout).toBe('single');

    dockToSplitPane({ kind: 'terminal', terminalId: 'term-2' });
    expect(getState().splitLayout).toBe('cols-2');
    expect(getState().splitSlots).toEqual([{ kind: 'terminal', terminalId: 'term-2' }]);
    expect(getState().splitSlotKeys).toEqual(['']);
    expect(lastSetSplitTabs()).toEqual([]);

    dockToSplitPane({ kind: 'browser', tabId: 'browser-2' });
    expect(getState().splitLayout).toBe('cols-2');
    expect(getState().splitSlots).toEqual([{ kind: 'browser', tabId: 'browser-2' }]);
    expect(getState().splitSlotKeys).toEqual(['']);
    expect(lastSetSplitTabs()).toEqual([]);

    dockToSplitPane({ kind: 'diff', path: 'src/app.ts' });
    expect(getState().splitSlots).toEqual([{ kind: 'diff', path: 'src/app.ts' }]);
    expect(getState().splitSlotKeys).toEqual(['']);
    expect(lastSetSplitTabs()).toEqual([]);

    dockToSplitPane({ kind: 'chat', tabKey: 't3' });
    expect(getState().splitSlots).toEqual([{ kind: 'chat', tabKey: 't3' }]);
    expect(getState().splitSlotKeys).toEqual(['t3']);
    expect(lastSetSplitTabs()).toEqual(['t3']);
  });

  it('setSplitSlotKind switches between chat / diff / terminal / browser and syncs only chat keys to host', () => {
    setSplitLayout('grid-3');
    expect(getState().splitSlotKeys).toEqual(['t2', 't3']);
    expect(getState().splitSlots).toEqual([
      { kind: 'chat', tabKey: 't2' },
      { kind: 'chat', tabKey: 't3' },
    ]);
    expect(lastSetSplitTabs()).toEqual(['t2', 't3']);

    // Switch first secondary slot to terminal -> host setSplitTabs only syncs t3
    setSplitSlotKind(0, 'terminal');
    expect(getState().splitSlots).toEqual([
      { kind: 'terminal', terminalId: 'term-1' },
      { kind: 'chat', tabKey: 't3' },
    ]);
    expect(getState().splitSlotKeys).toEqual(['', 't3']);
    expect(lastSetSplitTabs()).toEqual(['t3']);

    // Switch first secondary slot to diff
    setSplitSlotKind(0, 'diff', 'README.md');
    expect(getState().splitSlots[0]).toEqual({ kind: 'diff', path: 'README.md' });
    expect(getState().splitSlotKeys).toEqual(['', 't3']);
    expect(lastSetSplitTabs()).toEqual(['t3']);

    // Switch first secondary slot to browser
    setSplitSlotKind(0, 'browser');
    expect(getState().splitSlots[0]).toEqual({ kind: 'browser', tabId: 'browser' });
    expect(getState().splitSlotKeys).toEqual(['', 't3']);
    expect(lastSetSplitTabs()).toEqual(['t3']);

    // Keep non-chat slot intact when updating sibling chat slot
    setSplitSlotTab(1, 't2');
    expect(getState().splitSlots).toEqual([
      { kind: 'browser', tabId: 'browser' },
      { kind: 'chat', tabKey: 't2' },
    ]);
    expect(getState().splitSlotKeys).toEqual(['', 't2']);
    expect(lastSetSplitTabs()).toEqual(['t2']);

    // Switch back to chat -> picks unused other tab (t3)
    setSplitSlotKind(0, 'chat');
    expect(getState().splitSlots[0]).toEqual({ kind: 'chat', tabKey: 't3' });
    expect(getState().splitSlotKeys).toEqual(['t3', 't2']);
    expect(lastSetSplitTabs()).toEqual(['t3', 't2']);
  });

  it('closes a docked pane back to single and preserves non-chat slots during layout expansion', () => {
    dockToSplitPane({ kind: 'diff', path: 'package.json' });
    expect(getState().splitLayout).toBe('cols-2');

    // Expand cols-2 -> grid-3 keeps diff in slot 0 and backfills chat slot 1
    setSplitLayout('grid-3');
    expect(getState().splitSlots).toEqual([
      { kind: 'diff', path: 'package.json' },
      { kind: 'chat', tabKey: 't2' },
    ]);
    expect(getState().splitSlotKeys).toEqual(['', 't2']);
    expect(lastSetSplitTabs()).toEqual(['t2']);

    // Closing slot 1 leaves only diff in cols-2
    closeSplitPane(1);
    expect(getState().splitLayout).toBe('cols-2');
    expect(getState().splitSlots).toEqual([{ kind: 'diff', path: 'package.json' }]);
    expect(getState().splitSlotKeys).toEqual(['']);
    expect(lastSetSplitTabs()).toEqual([]);

    // Closing slot 0 collapses back to single
    closeSplitPane(0);
    expect(getState().splitLayout).toBe('single');
    expect(getState().splitSlots).toEqual([]);
    expect(getState().splitSlotKeys).toEqual([]);
    expect(lastSetSplitTabs()).toEqual([]);
  });

  it('renders chat, diff (empty + embedded), terminal, and browser panes inside SplitPaneWorkspace', async () => {
    render(
      <SplitPaneWorkspace>
        <div data-testid="primary-pane">Primary Chat</div>
      </SplitPaneWorkspace>,
    );

    // Initially single -> no secondary pane
    expect(screen.queryByTestId('split-secondary-pane-0')).toBeNull();

    // 1. Diff without diffContent -> empty state with Open Changes button
    act(() => {
      dockToSplitPane({ kind: 'diff' });
    });
    expect(screen.getByTestId('split-pane-kind-0')).toBeTruthy();
    expect(screen.getByTestId('split-secondary-pane-0').getAttribute('data-kind')).toBe('diff');
    expect(screen.getByTestId('split-pane-diff-empty-0')).toBeTruthy();
    fireEvent.click(screen.getByTestId('split-pane-open-changes-0'));
    expect(getState().rightPanelOpen).toBe(true);
    expect(getState().rightPanelTab).toBe('git');

    // 2. Diff with diffContent -> embedded DiffViewerModal
    act(() => {
      applyHostMessage({
        type: 'diffContent',
        payload: { kind: 'pair', path: 'src/index.ts', title: 'index.ts', before: 'a', after: 'b' },
      });
    });
    expect(screen.getByTestId('split-pane-diff-0')).toBeTruthy();
    expect((await screen.findByTestId('mock-diff-viewer')).getAttribute('data-embedded')).toBe('true');

    // 3. Terminal -> lazy embedded TerminalView with terminalId
    act(() => {
      setSplitSlotKind(0, 'terminal', 'term-2');
    });
    await waitFor(() => {
      expect(screen.getByTestId('mock-terminal-view')).toBeTruthy();
    });
    expect(screen.getByTestId('mock-terminal-view').getAttribute('data-embedded')).toBe('true');
    expect(screen.getByTestId('mock-terminal-view').getAttribute('data-terminal-id')).toBe('term-2');

    // 4. Browser -> lazy embedded BrowserView with panelTabId
    act(() => {
      setSplitSlotKind(0, 'browser', 'browser-aux');
    });
    await waitFor(() => {
      expect(screen.getByTestId('mock-browser-view')).toBeTruthy();
    });
    expect(screen.getByTestId('mock-browser-view').getAttribute('data-embedded')).toBe('true');
    expect(screen.getByTestId('mock-browser-view').getAttribute('data-panel-tab-id')).toBe('browser-aux');

    // 5. Chat -> renders chat selector and inline input
    act(() => {
      setSplitSlotKind(0, 'chat', 't2');
    });
    expect(screen.getByTestId('split-pane-select-0')).toBeTruthy();
    expect(screen.getByTestId('split-pane-input-0')).toBeTruthy();

    // 6. Close pane -> collapses back to single
    fireEvent.click(screen.getByTestId('split-pane-close-0'));
    expect(getState().splitLayout).toBe('single');
    expect(screen.queryByTestId('split-secondary-pane-0')).toBeNull();
  });

  it('keeps chat slot aligned when host reconciles splitSlotKeys after activating a docked tab', () => {
    setSplitLayout('cols-2');
    expect(getState().splitSlots).toEqual([{ kind: 'chat', tabKey: 't2' }]);
    expect(getState().splitSlotKeys).toEqual(['t2']);

    render(
      <SplitPaneWorkspace>
        <div data-testid="primary-pane">Primary Chat</div>
      </SplitPaneWorkspace>,
    );

    // Host activates t2 -> snapshot handler reconciles splitSlotKeys to ['t1']
    act(() => {
      applyHostMessage({
        type: 'tabs',
        payload: {
          active: 't2',
          items: [
            { key: 't1', backendId: 'claude', title: 'Main', running: false, needsAttention: false },
            { key: 't2', backendId: 'dsh', title: 'Worker A', running: false, needsAttention: false },
            { key: 't3', backendId: 'codex', title: 'Worker B', running: false, needsAttention: false },
          ],
        },
      });
    });

    expect(getState().splitSlotKeys).toEqual(['t1']);
    const input = screen.getByTestId('split-pane-input-0') as HTMLInputElement;
    expect(input.placeholder).toContain('Main');
  });
});
