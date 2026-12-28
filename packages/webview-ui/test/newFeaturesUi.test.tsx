// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import type {
  ChatCommand,
  ChromeRelayState,
  HostSnapshot,
  HostToWebview,
  MemoryState,
  OrchestrationBriefingView,
  WorkflowStepSpec,
} from '@harness-deck/shared';
import {
  applyFormationToSteps,
  BriefingConfirmDialog,
  DEFAULT_STANDING_ORDERS,
} from '../src/components/BriefingConfirmDialog.tsx';
import { Composer, matchesShortcut } from '../src/components/Composer.tsx';
import { PromptAppRunnerDialog } from '../src/components/PromptAppRunnerDialog.tsx';
import { ChatCommandSettings } from '../src/components/settings/ChatCommandSettings.tsx';
import { MemorySettings } from '../src/components/settings/MemorySettings.tsx';
import { WorkflowPipelineBar } from '../src/components/WorkflowPipelineBar.tsx';
import { ChromeRelayGuideCard } from '../src/components/workbench/ChromeRelayGuideCard.tsx';
import * as store from '../src/store.ts';

const posted: unknown[] = [];

function baseSnapshot(overrides: Partial<HostSnapshot> = {}): HostSnapshot {
  return {
    runtime: { kind: 'connected', version: '0.2.2-alpha.3', newerThanTested: false },
    connection: 'connected',
    sessions: [],
    tabs: { items: [{ key: 't1', title: '新对话', running: false }], active: 't1' },
    session: { title: '新对话', running: false, hasOlder: false, loadingOlder: false, sync: 'idle' },
    items: [],
    models: { options: [] },
    interactions: [],
    permissions: { options: [] },
    workspace: { dirtyFiles: 0 },
    context: { includeActiveByDefault: true, pinned: [] },
    commands: [],
    locale: 'zh',
    appearance: {},
    preferences: {
      language: 'auto',
      includeActiveEditor: true,
      showTurnChanges: false,
      notifications: {
        enabled: true,
        onlyWhenUnfocused: true,
        onAttention: true,
        onTurnComplete: true,
        onUnexpectedExit: true,
        onScheduledComplete: true,
      },
      advanced: {
        dshPath: '',
        dshProfile: 'web',
        backendTrace: false,
      },
      chatCommands: [],
    },
    backends: {
      active: 'dsh',
      workspace: 'repo',
      items: [
        { id: 'dsh', name: 'DeepSeek', kind: 'dsh', builtin: true, available: true },
      ],
    },
    ...overrides,
  };
}

const host = (message: HostToWebview) => act(() => store.applyHostMessage(message));

function sampleMemoryState(overrides: Partial<MemoryState> = {}): MemoryState {
  const items = overrides.items ?? [
    {
      id: 'm1',
      content: 'Prefer pnpm workspace scripts',
      scope: 'global',
      durability: 'permanent',
      importance: 0.8,
      tags: ['tooling', 'pnpm'],
      source: 'manual',
      createdAt: 1000,
      updatedAt: 1000,
      accessCount: 3,
    },
    {
      id: 'm2',
      content: 'Keep API handlers stateless',
      scope: 'project',
      durability: 'temporary',
      importance: 0.6,
      tags: ['architecture'],
      source: 'chat',
      createdAt: 2000,
      updatedAt: 2000,
      accessCount: 0,
    },
  ];
  return {
    enabled: true,
    incognito: false,
    config: {
      enabled: true,
      autoRetrieve: true,
      maxRetrieved: 8,
      minScore: 0.25,
    },
    items,
    stats: {
      total: items.length,
      globalCount: items.filter((item) => item.scope === 'global').length,
      projectCount: items.filter((item) => item.scope === 'project').length,
      permanentCount: items.filter((item) => item.durability === 'permanent').length,
      temporaryCount: items.filter((item) => item.durability === 'temporary').length,
    },
    ...overrides,
  };
}

function sampleBriefing(overrides: Partial<OrchestrationBriefingView> = {}): OrchestrationBriefingView {
  return {
    id: 'brief-1',
    goal: 'Refactor auth middleware',
    formation: 'pincer',
    standingOrders: DEFAULT_STANDING_ORDERS,
    steps: [
      { id: 's1', label: 'Wing A', backendId: 'claude', permission: 'workspace-write' },
      { id: 's2', label: 'Wing B', backendId: 'codex', permission: 'workspace-write' },
      { id: 's3', label: 'Review', backendId: 'dsh', permission: 'read-only', after: ['s1', 's2'] },
    ],
    rounds: [
      { round: 1, stepIds: ['s1', 's2'] },
      { round: 2, stepIds: ['s3'] },
    ],
    conflicts: [
      {
        path: 'src/auth/index.ts',
        stepIds: ['s1', 's2'],
        severity: 'high',
        suggestion: 'assign-owner',
        resolvedOwnerStepId: 's1',
      },
    ],
    estimatedMinutesRange: [5, 12],
    estimatedCostRangeUsd: { min: 0.4, max: 1.5 },
    createdAt: 1000,
    ...overrides,
  };
}

beforeAll(() => {
  (globalThis as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => ({
    postMessage: (message: unknown) => posted.push(message),
    getState: () => undefined,
    setState: () => undefined,
  });
  globalThis.requestAnimationFrame = ((callback: FrameRequestCallback) => (callback(0), 0)) as typeof requestAnimationFrame;
  Element.prototype.scrollIntoView ??= () => undefined;
});

afterEach(() => {
  cleanup();
  store.resetStoreForTests();
  posted.length = 0;
});

describe('MemorySettings', () => {
  it('supports switches, accessible stepper labels, search filtering, add dialog, tidy, and clear confirmation', () => {
    host({ type: 'snapshot', payload: baseSnapshot({ memory: sampleMemoryState() }) });
    render(createElement(MemorySettings));

    expect(posted).toContainEqual({ type: 'memoryRefresh', payload: {} });
    expect(screen.getByTestId('memory-item-m1')).toBeTruthy();
    expect(screen.getByTestId('memory-item-m2')).toBeTruthy();

    // Accessible stepper buttons
    fireEvent.click(screen.getByRole('button', { name: '最多注入条数 +' }));
    expect(posted).toContainEqual({ type: 'memoryUpdateConfig', payload: { maxRetrieved: 9 } });
    fireEvent.click(screen.getByRole('button', { name: '最多注入条数 -' }));
    expect(posted).toContainEqual({ type: 'memoryUpdateConfig', payload: { maxRetrieved: 8 } });

    // Toggle switches
    fireEvent.click(screen.getByTestId('memory-auto-retrieve-switch'));
    expect(posted).toContainEqual({ type: 'memoryUpdateConfig', payload: { autoRetrieve: false } });
    fireEvent.click(screen.getByTestId('memory-enabled-switch'));
    expect(posted).toContainEqual({ type: 'memoryUpdateConfig', payload: { enabled: false } });

    // Search filtering (by tag and content)
    const searchInput = screen.getByTestId('memory-search-input');
    fireEvent.change(searchInput, { target: { value: 'pnpm' } });
    expect(screen.getByTestId('memory-item-m1')).toBeTruthy();
    expect(screen.queryByTestId('memory-item-m2')).toBeNull();

    fireEvent.change(searchInput, { target: { value: 'stateless' } });
    expect(screen.queryByTestId('memory-item-m1')).toBeNull();
    expect(screen.getByTestId('memory-item-m2')).toBeTruthy();

    fireEvent.change(searchInput, { target: { value: '' } });

    // Add memory dialog submission
    fireEvent.click(screen.getByTestId('memory-add-btn'));
    expect(screen.getByTestId('memory-form-dialog')).toBeTruthy();
    fireEvent.change(screen.getByTestId('memory-form-content'), {
      target: { value: 'Always run typecheck before commit' },
    });
    fireEvent.change(screen.getByTestId('memory-form-tags'), {
      target: { value: 'git, ci, git' },
    });
    fireEvent.click(screen.getByTestId('memory-form-save'));
    expect(screen.queryByTestId('memory-form-dialog')).toBeNull();
    expect(posted).toContainEqual({
      type: 'memoryAdd',
      payload: {
        content: 'Always run typecheck before commit',
        scope: 'global',
        durability: 'permanent',
        importance: 0.7,
        tags: ['git', 'ci'],
        source: 'manual',
      },
    });

    // Tidy action
    fireEvent.click(screen.getByTestId('memory-tidy-btn'));
    expect(posted).toContainEqual({ type: 'memoryTidy', payload: {} });

    // Clear with secondary confirmation
    fireEvent.click(screen.getByTestId('memory-clear-btn'));
    expect(screen.getByTestId('memory-clear-dialog')).toBeTruthy();
    expect(posted.some((m) => (m as { type: string }).type === 'memoryClear')).toBe(false);
    fireEvent.click(screen.getByTestId('memory-clear-confirm-btn'));
    expect(posted).toContainEqual({ type: 'memoryClear', payload: {} });
    expect(screen.queryByTestId('memory-clear-dialog')).toBeNull();
  });

  it('exports memory markdown even in readOnly mobile mode and disables export when empty', () => {
    host({ type: 'snapshot', payload: baseSnapshot({ memory: sampleMemoryState() }) });
    render(createElement(MemorySettings));

    const exportBtn = screen.getByTestId('memory-export-btn') as HTMLButtonElement;
    expect(exportBtn.disabled).toBe(false);
    fireEvent.click(exportBtn);
    expect(posted).toContainEqual({ type: 'memoryExport', payload: {} });

    cleanup();
    posted.length = 0;

    // readOnly mobile-web: export remains visible and clickable, mutating actions hidden
    host({
      type: 'snapshot',
      payload: baseSnapshot({
        clientSurface: 'mobile-web',
        clientScope: 'read-only',
        memory: sampleMemoryState(),
      }),
    });
    render(createElement(MemorySettings));
    expect(screen.queryByTestId('memory-add-btn')).toBeNull();
    expect(screen.queryByTestId('memory-tidy-btn')).toBeNull();
    expect(screen.queryByTestId('memory-clear-btn')).toBeNull();
    const roExportBtn = screen.getByTestId('memory-export-btn') as HTMLButtonElement;
    expect(roExportBtn.disabled).toBe(false);
    fireEvent.click(roExportBtn);
    expect(posted).toContainEqual({ type: 'memoryExport', payload: {} });

    cleanup();
    posted.length = 0;

    // Empty list disables export button
    host({ type: 'snapshot', payload: baseSnapshot({ memory: sampleMemoryState({ items: [] }) }) });
    render(createElement(MemorySettings));
    expect((screen.getByTestId('memory-export-btn') as HTMLButtonElement).disabled).toBe(true);
  });

  it('uses unified default config when initializing incognito memory state', () => {
    host({ type: 'snapshot', payload: baseSnapshot({ memory: undefined }) });
    act(() => store.setMemoryIncognitoLocal(true));
    expect(store.getState().memory?.incognito).toBe(true);
    expect(store.getState().memory?.config).toEqual({
      enabled: true,
      autoRetrieve: true,
      maxRetrieved: 8,
      minScore: 0.25,
    });
  });
});

describe('ChatCommandSettings & Composer prompt app triggers', () => {
  const paramCommand: ChatCommand = {
    name: 'review-pr',
    description: 'Review PR',
    prompt: 'Review {{target}} focusing on {{focus}}',
    shortcut: 'Mod+Shift+R',
    fields: [
      { key: 'target', label: '目标', type: 'text', required: true },
      { key: 'focus', label: '重点', type: 'text', defaultValue: 'security' },
    ],
  };

  it('triggers pendingPromptApp instead of prefilling raw placeholders when using a parameterized command', () => {
    const prefs = baseSnapshot().preferences!;
    host({
      type: 'snapshot',
      payload: baseSnapshot({
        preferences: {
          ...prefs,
          chatCommands: [
            paramCommand,
            { name: 'plain', description: 'Plain', prompt: 'Just hello' },
          ],
        },
      }),
    });
    act(() => store.openSettingsPage('commands'));
    render(createElement(ChatCommandSettings));

    const prevPrefillN = store.getState().prefill.n;
    fireEvent.keyDown(screen.getByTestId('chat-command-actions-review-pr'), { key: 'Enter' });
    fireEvent.click(screen.getByTestId('use-chat-command-review-pr'));

    expect(store.getState().settingsOpen).toBe(false);
    expect(store.getState().pendingPromptApp).toEqual(paramCommand);
    expect(store.getState().prefill.n).toBe(prevPrefillN);

    // Non-parameterized command still uses requestPrefill
    act(() => {
      store.consumePendingPromptApp();
      store.openSettingsPage('commands');
    });
    fireEvent.keyDown(screen.getByTestId('chat-command-actions-plain'), { key: 'Enter' });
    fireEvent.click(screen.getByTestId('use-chat-command-plain'));
    expect(store.getState().pendingPromptApp).toBeUndefined();
    expect(store.getState().prefill.text).toBe('Just hello');
    expect(store.getState().prefill.n).toBe(prevPrefillN + 1);
  });

  it('matches shortcut chords accurately and requires at least one modifier key', () => {
    expect(
      matchesShortcut({ key: 'R', ctrlKey: true, metaKey: false, altKey: false, shiftKey: true }, 'Mod+Shift+R', false),
    ).toBe(true);
    expect(
      matchesShortcut({ key: 'r', ctrlKey: false, metaKey: true, altKey: false, shiftKey: true }, 'Mod+Shift+R', true),
    ).toBe(true);
    expect(
      matchesShortcut({ key: 'R', ctrlKey: true, metaKey: false, altKey: false, shiftKey: true }, 'Mod+Shift+R', true),
    ).toBe(false);
    // Rejects mismatched extra modifier
    expect(
      matchesShortcut({ key: 'R', ctrlKey: true, metaKey: false, altKey: true, shiftKey: true }, 'Mod+Shift+R', false),
    ).toBe(false);
    // Rejects bare keys without modifiers
    expect(
      matchesShortcut({ key: 'r', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false }, 'r', false),
    ).toBe(false);
  });

  it('opens PromptAppRunnerDialog on Mod+Shift+R in Composer and consumes pendingPromptApp', () => {
    const prefs = baseSnapshot().preferences!;
    host({
      type: 'snapshot',
      payload: baseSnapshot({
        preferences: {
          ...prefs,
          chatCommands: [paramCommand],
        },
      }),
    });
    render(createElement(Composer));

    expect(screen.queryByTestId('prompt-app-runner-dialog')).toBeNull();
    fireEvent.keyDown(window, { key: 'R', ctrlKey: true, shiftKey: true });
    expect(screen.getByTestId('prompt-app-runner-dialog')).toBeTruthy();

    // Closing and triggering via pendingPromptApp from store also opens and consumes it
    fireEvent.keyDown(window, { key: 'Escape' });
    act(() => store.requestOpenPromptApp(paramCommand));
    expect(store.getState().pendingPromptApp).toBeUndefined();
    expect(screen.getByTestId('prompt-app-runner-dialog')).toBeTruthy();
  });
});

describe('WorkflowPipelineBar recipe persistence & targetPaths editing', () => {
  it('saves formation and standingOrders into recipes and supports editing step targetPaths', () => {
    host({
      type: 'snapshot',
      payload: baseSnapshot({
        backends: {
          active: 'claude',
          workspace: 'repo',
          items: [
            { id: 'claude', name: 'Claude', kind: 'claude', builtin: true, available: true },
            { id: 'codex', name: 'Codex', kind: 'acp', builtin: true, available: true },
          ],
        },
      }),
    });
    act(() => {
      store.setWorkflowDraft({
        mode: 'direct',
        steps: [
          { id: 's1', label: 'Backend', backendId: 'claude' },
          { id: 's2', label: 'Frontend', backendId: 'codex' },
        ],
        selectedStepId: 's1',
      });
    });

    render(<WorkflowPipelineBar goalText="Ship closure" />);

    // Select a formation preset
    fireEvent.click(screen.getByTestId('formation-preset-pincer'));

    // Edit targetPaths on step s1
    fireEvent.click(screen.getByTestId('flow-step-chip-s1'));
    const targetInput = screen.getByTestId('flow-step-target-paths-s1');
    fireEvent.change(targetInput, { target: { value: 'packages/shared, packages/extension, packages/shared' } });
    expect(store.getState().workflowDraft?.steps[0]?.targetPaths).toEqual([
      'packages/shared',
      'packages/extension',
    ]);

    // Updating another field on s1 preserves targetPaths
    fireEvent.change(screen.getByTestId('flow-step-label-input-s1'), { target: { value: 'Core Backend' } });
    expect(store.getState().workflowDraft?.steps[0]?.targetPaths).toEqual([
      'packages/shared',
      'packages/extension',
    ]);

    // Save recipe -> persists formation, standingOrders, and targetPaths
    fireEvent.click(screen.getByTestId('flow-save-recipe'));
    fireEvent.change(screen.getByTestId('flow-recipe-name-input'), { target: { value: 'my-pincer' } });
    fireEvent.click(screen.getByTestId('flow-recipe-save-confirm'));

    const savedRecipes = store.getState().preferences.orchestration?.recipes ?? [];
    expect(savedRecipes).toHaveLength(1);
    expect(savedRecipes[0]?.formation).toBe('pincer');
    expect(savedRecipes[0]?.standingOrders).toEqual(DEFAULT_STANDING_ORDERS);
    expect(savedRecipes[0]?.steps[0]?.targetPaths).toEqual(['packages/shared', 'packages/extension']);
  });
});

describe('PromptAppRunnerDialog', () => {
  const createCommand = (overrides: Partial<ChatCommand> = {}): ChatCommand => ({
    name: 'review-pr',
    description: 'Review pull request changes',
    prompt: 'Review {{target}} focusing on {{focus}}.',
    model: 'claude-sonnet-4',
    reasoningEffort: 'high',
    fields: [
      { key: 'target', label: '目标', type: 'text', required: true },
      { key: 'focus', label: '重点', type: 'text', defaultValue: 'security' },
    ],
    ...overrides,
  });

  it('validates required fields, previews rendered prompt, preserves input across new command refs, and handles fill/send', () => {
    const onOpenChange = vi.fn();
    const onFill = vi.fn();
    const onSend = vi.fn();
    const cmd1 = createCommand();

    const { rerender } = render(
      createElement(PromptAppRunnerDialog, {
        open: true,
        command: cmd1,
        onOpenChange,
        onFill,
        onSend,
      }),
    );

    // Submit empty required field -> shows alert, does not call callbacks
    fireEvent.click(screen.getByTestId('prompt-app-submit-btn'));
    expect(screen.getByRole('alert').textContent).toContain('目标');
    expect(onSend).not.toHaveBeenCalled();

    // Fill required field and check preview
    const targetInput = screen.getByLabelText(/目标/) as HTMLInputElement;
    fireEvent.change(targetInput, { target: { value: 'PR #42' } });
    fireEvent.click(screen.getByTestId('prompt-app-preview-toggle'));
    expect(screen.getByTestId('prompt-app-preview-box').textContent).toBe(
      'Review PR #42 focusing on security.',
    );

    // Parent rerenders with a fresh command object reference (same name) -> preserves input
    const cmd1Refreshed = createCommand({ description: 'Refreshed description' });
    rerender(
      createElement(PromptAppRunnerDialog, {
        open: true,
        command: cmd1Refreshed,
        onOpenChange,
        onFill,
        onSend,
      }),
    );
    expect((screen.getByLabelText(/目标/) as HTMLInputElement).value).toBe('PR #42');

    // Fill action
    fireEvent.click(screen.getByTestId('prompt-app-fill-btn'));
    expect(onFill).toHaveBeenCalledWith('Review PR #42 focusing on security.');
    expect(onOpenChange).toHaveBeenCalledWith(false);

    // Send action
    onOpenChange.mockClear();
    fireEvent.click(screen.getByTestId('prompt-app-submit-btn'));
    expect(onSend).toHaveBeenCalledWith('Review PR #42 focusing on security.', cmd1Refreshed);
    expect(onOpenChange).toHaveBeenCalledWith(false);

    // Switching command.name resets values to defaults
    const cmd2 = createCommand({
      name: 'write-docs',
      prompt: 'Document {{target}}',
      fields: [{ key: 'target', label: '目标', type: 'text', defaultValue: 'README.md', required: true }],
    });
    rerender(
      createElement(PromptAppRunnerDialog, {
        open: true,
        command: cmd2,
        onOpenChange,
        onFill,
        onSend,
      }),
    );
    expect((screen.getByLabelText(/目标/) as HTMLInputElement).value).toBe('README.md');
  });
});

describe('BriefingConfirmDialog & formation presets', () => {
  const sampleSteps: readonly WorkflowStepSpec[] = [
    { id: 's1', label: 'Step 1', backendId: 'claude' },
    { id: 's2', label: 'Step 2', backendId: 'codex' },
    { id: 's3', label: 'Step 3', backendId: 'dsh' },
    { id: 's4', label: 'Step 4', backendId: 'pi', permission: 'workspace-write' },
  ];

  it('aligns DEFAULT_STANDING_ORDERS with backend defaults', () => {
    expect(DEFAULT_STANDING_ORDERS).toEqual({
      maxBudgetUsd: 10,
      maxDurationMinutes: 30,
      isolatedWorktreePerMember: true,
      forbidPushToMain: true,
      objectives: [],
    });
  });

  it('applies all 4 formation presets accurately', () => {
    const relay = applyFormationToSteps(sampleSteps, 'relay');
    expect(relay.map((s) => s.after)).toEqual([[], ['s1'], ['s2'], ['s3']]);

    const race = applyFormationToSteps(sampleSteps, 'race');
    expect(race.map((s) => s.after)).toEqual([[], [], [], []]);

    const pincer = applyFormationToSteps(sampleSteps, 'pincer');
    expect(pincer.map((s) => s.after)).toEqual([[], [], [], ['s1', 's2', 's3']]);

    const pincerTwo = applyFormationToSteps(sampleSteps.slice(0, 2), 'pincer');
    expect(pincerTwo.map((s) => s.after)).toEqual([[], []]);

    const cover = applyFormationToSteps(sampleSteps, 'cover');
    expect(cover.map((s) => s.after)).toEqual([[], ['s1'], ['s2'], ['s3']]);
    expect(cover[0]?.permission).toBeUndefined();
    expect(cover[1]?.permission).toBe('read-only');
    expect(cover[2]?.permission).toBeUndefined();
    // Explicit permission on an odd step is preserved
    expect(cover[3]?.permission).toBe('workspace-write');
  });

  it('elects a single dialog when mounted twice, displays rounds/conflicts, and posts cancel/launch messages', () => {
    host({
      type: 'snapshot',
      payload: baseSnapshot({ orchestrationBriefing: sampleBriefing() }),
    });

    const { rerender } = render(
      <div>
        <BriefingConfirmDialog executeMode="direct" />
        <BriefingConfirmDialog executeMode="direct" />
      </div>,
    );

    expect(screen.getAllByTestId('briefing-confirm-dialog')).toHaveLength(1);
    expect(screen.getByText('Refactor auth middleware')).toBeTruthy();
    expect(screen.getByText('第 1 轮')).toBeTruthy();
    expect(screen.getByText('第 2 轮')).toBeTruthy();
    expect(screen.getByTestId('briefing-conflicts-list').textContent).toContain('src/auth/index.ts');

    // Cancel posts dismissOrchestrationBriefing
    fireEvent.click(screen.getByTestId('briefing-cancel-btn'));
    expect(posted).toContainEqual({
      type: 'dismissOrchestrationBriefing',
      payload: { briefingId: 'brief-1' },
    });

    // Re-open and launch posts confirmOrchestrationBriefing with resolution
    host({ type: 'orchestrationBriefing', payload: sampleBriefing({ id: 'brief-2' }) });
    rerender(
      <div>
        <BriefingConfirmDialog executeMode="direct" />
        <BriefingConfirmDialog executeMode="direct" />
      </div>,
    );
    fireEvent.click(screen.getByTestId('briefing-launch-btn'));
    expect(posted).toContainEqual({
      type: 'confirmOrchestrationBriefing',
      payload: {
        briefingId: 'brief-2',
        resolutions: [
          {
            type: 'assign-owner',
            path: 'src/auth/index.ts',
            stepIds: ['s1', 's2'],
            ownerStepId: 's1',
          },
        ],
        standingOrders: DEFAULT_STANDING_ORDERS,
        executeMode: 'direct',
      },
    });
  });
});

describe('ChromeRelayGuideCard', () => {
  it('shows 3 setup steps when disconnected and posts open-dir / reset-token messages', () => {
    const relay: ChromeRelayState = {
      enabled: false,
      running: false,
      connected: false,
      port: 49152,
      token: 'tok-123',
      tabGroups: [],
    };
    render(createElement(ChromeRelayGuideCard, { relay }));

    fireEvent.click(screen.getByTestId('chrome-relay-trigger'));
    const popover = screen.getByTestId('chrome-relay-popover');
    expect(popover.querySelectorAll('ol li')).toHaveLength(3);

    fireEvent.click(screen.getByTestId('chrome-relay-open-dir'));
    expect(posted).toContainEqual({ type: 'openChromeExtensionFolder', payload: {} });

    fireEvent.click(screen.getByTestId('chrome-relay-reset-token'));
    expect(posted).toContainEqual({ type: 'regenerateChromeRelayToken', payload: {} });
  });

  it('uses stepped motion-safe pulse when waiting for extension', () => {
    const relay: ChromeRelayState = {
      enabled: true,
      running: true,
      connected: false,
      port: 49152,
      token: 'tok-123',
      tabGroups: [],
    };
    render(createElement(ChromeRelayGuideCard, { relay }));

    const trigger = screen.getByTestId('chrome-relay-trigger');
    const html = trigger.innerHTML;
    expect(html).toContain('motion-safe:animate-[pulse_1.8s_steps(4,end)_infinite]');
    expect(html).not.toMatch(/(?<!motion-safe:)animate-pulse\b/);
  });

  it('shows active tab groups when connected', () => {
    const relay: ChromeRelayState = {
      enabled: true,
      running: true,
      connected: true,
      port: 49152,
      token: 'tok-123',
      tabGroups: [
        { scopeId: 'session-1', groupId: 7, title: 'Halo Docs', tabCount: 3 },
        { scopeId: 'session-2', groupId: 8, title: 'Local App', tabCount: 1 },
      ],
    };
    render(createElement(ChromeRelayGuideCard, { relay }));

    fireEvent.click(screen.getByTestId('chrome-relay-trigger'));
    const popover = screen.getByTestId('chrome-relay-popover');
    expect(popover.textContent).toContain('Halo Docs');
    expect(popover.textContent).toContain('3');
    expect(popover.textContent).toContain('Local App');
    expect(popover.querySelectorAll('ol li')).toHaveLength(0);
  });
});
