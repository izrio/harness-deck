// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { AgentProfile, ProjectSessionGroup, SubSessionView } from '@harness-deck/shared';
import { Composer } from '../src/components/Composer.tsx';
import { StatusDock } from '../src/components/StatusDock.tsx';
import { AgentSettings } from '../src/components/settings/AgentSettings.tsx';
import { SidebarProvider } from '../src/components/ui/sidebar.tsx';
import { WorkbenchSidebar } from '../src/components/workbench/WorkbenchSidebar.tsx';
import { applyHostMessage, resetStoreForTests } from '../src/store.ts';
import { makeSnapshot, mockVsCodeApi } from './setup.ts';

const vscode = mockVsCodeApi();

beforeEach(() => {
  vscode.reset();
  resetStoreForTests();
});

const SAMPLE_AGENTS: readonly AgentProfile[] = [
  {
    id: 'reviewer',
    name: 'Reviewer',
    specialty: 'Security & architecture review',
    instructions: 'Check edge cases.',
    backendId: 'claude',
    tools: {
      permissionPreset: 'read-only',
      readSearch: true,
      editWrite: false,
      bashCommand: false,
      webFetch: false,
      mcpTools: false,
    },
    builtin: false,
    updatedAt: 1,
  },
];

const SAMPLE_SUB_SESSIONS: readonly SubSessionView[] = [
  {
    id: 'sub-1',
    parentKey: 'dsh:sess-1',
    parentBackendId: 'dsh',
    parentSessionId: 'sess-1',
    parentTabKey: 'tab-1',
    backendId: 'claude',
    backendName: 'Claude Code',
    agentId: 'reviewer',
    agentName: 'Reviewer',
    title: 'Inspect auth guards',
    prompt: 'Inspect auth logic',
    projectPath: '/repo/demo',
    permission: 'read-only',
    origin: 'agent-mcp',
    status: 'running',
    createdAt: 1_000,
    startedAt: 1_001,
  },
  {
    id: 'sub-2',
    parentKey: 'dsh:sess-1',
    parentBackendId: 'dsh',
    parentSessionId: 'sess-1',
    parentTabKey: 'tab-1',
    backendId: 'codex',
    backendName: 'Codex',
    title: 'Write unit tests',
    prompt: 'Add Vitest cases',
    projectPath: '/repo/demo',
    permission: 'workspace-write',
    origin: 'user-composer',
    status: 'succeeded',
    output: 'All tests passed.',
    createdAt: 2_000,
    startedAt: 2_001,
    endedAt: 2_500,
  },
];

function applyBaseSnapshot(overrides: Parameters<typeof makeSnapshot>[0] = {}) {
  act(() => {
    applyHostMessage({
      type: 'snapshot',
      payload: makeSnapshot({
        backends: {
          items: [
            { id: 'dsh', name: 'DeepSeek', kind: 'dsh', available: true },
            { id: 'claude', name: 'Claude Code', kind: 'claude', available: true },
            { id: 'codex', name: 'Codex', kind: 'codex', available: true },
          ],
          active: 'dsh',
        },
        session: {
          id: 'sess-1',
          title: 'Main workspace',
          running: false,
          hasOlder: false,
          loadingOlder: false,
          sync: 'live',
        },
        tabs: { items: [{ key: 'tab-1', sessionId: 'sess-1', title: 'Main workspace', running: false }], active: 'tab-1' },
        workbench: {
          overview: { waiting: [], todos: [], running: [], upcoming: [], unread: [] },
          artifacts: [],
          deletedArtifacts: [],
          schedules: [],
          agents: SAMPLE_AGENTS,
          sessionGroups: [],
        },
        subSessions: { items: [] },
        ...overrides,
      }),
    });
  });
}

describe('Single-session multi-agent collaboration UI', () => {
  it('delegates sub-session via Composer delegate picker even while main session is running', () => {
    render(<Composer />);
    applyBaseSnapshot({
      session: {
        id: 'sess-1',
        title: 'Main workspace',
        running: true,
        hasOlder: false,
        loadingOlder: false,
        sync: 'live',
      },
    });

    // 委派入口收进 `+` 附件菜单，不占用工具栏常驻宽度
    expect(screen.queryByTestId('composer-delegate-btn')).toBeNull();
    fireEvent.click(screen.getByTestId('composer-attach-btn'));
    fireEvent.click(screen.getByTestId('composer-attach-menu-delegate'));
    // 模拟前置 Popover 关闭退场动画结束后焦点回到 `+` 按钮，委派浮层不得一闪而过被误关闭
    act(() => {
      screen.getByTestId('composer-attach-btn').focus();
    });
    expect(screen.getByTestId('composer-delegate-popover')).toBeTruthy();
    const searchInput = screen.getByTestId('composer-delegate-search');
    fireEvent.change(searchInput, { target: { value: 'Reviewer' } });
    fireEvent.click(screen.getByTestId('delegate-agent-reviewer'));

    expect(screen.getByTestId('composer-delegate-bar')).toBeTruthy();

    // Reviewer profile defaults to read-only; cycling once moves to workspace-write
    fireEvent.click(screen.getByTestId('composer-delegate-permission'));
    // Toggle autoReport off
    fireEvent.click(screen.getByTestId('composer-delegate-autoreport'));

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '请检查权限边界' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    const startMsg = vscode.posted.find((m) => m.type === 'startSubSession');
    expect(startMsg).toEqual({
      type: 'startSubSession',
      payload: {
        backendId: 'claude',
        agentId: 'reviewer',
        prompt: '请检查权限边界',
        permission: 'workspace-write',
        autoReport: false,
        parentSessionId: 'sess-1',
        parentTabKey: 'tab-1',
      },
    });
    expect(screen.queryByTestId('composer-delegate-bar')).toBeNull();
  });

  it('renders StatusDock SubSessionBoard controls and posts lifecycle actions', () => {
    render(<StatusDock />);
    applyBaseSnapshot({
      subSessions: { items: SAMPLE_SUB_SESSIONS },
    });

    const toggle = screen.getByTestId('subsession-dock-toggle');
    expect(toggle.textContent).toContain('1 运行中');

    fireEvent.click(toggle);
    expect(screen.getByTestId('subsession-board')).toBeTruthy();
    expect(screen.getByTestId('subsession-card-sub-1')).toBeTruthy();
    expect(screen.getByTestId('subsession-card-sub-2')).toBeTruthy();

    fireEvent.click(screen.getByTestId('subsession-toggle-output-sub-2'));
    expect(screen.getByTestId('subsession-card-sub-2').textContent).toContain('All tests passed.');

    fireEvent.click(screen.getByTestId('subsession-stop-sub-1'));
    fireEvent.click(screen.getByTestId('subsession-report-sub-2'));
    fireEvent.click(screen.getByTestId('subsession-retry-sub-2'));
    fireEvent.click(screen.getByTestId('subsession-dismiss-sub-2'));

    expect(vscode.posted).toEqual(
      expect.arrayContaining([
        { type: 'stopSubSession', payload: { id: 'sub-1', cascade: true } },
        { type: 'reportSubSessionToParent', payload: { id: 'sub-2' } },
        { type: 'retrySubSession', payload: { id: 'sub-2' } },
        { type: 'dismissSubSession', payload: { id: 'sub-2' } },
      ]),
    );
  });

  it('collapses child sub-session rows by default in WorkbenchSidebar and toggles expand/collapse', () => {
    const groups: readonly ProjectSessionGroup[] = [
      {
        projectPath: '/repo/demo',
        projectName: 'demo',
        isCurrent: true,
        sessions: [
          {
            id: 'sess-1',
            title: 'Main workspace',
            projectPath: '/repo/demo',
            backendId: 'dsh',
            backendName: 'DeepSeek',
            updatedAt: Date.now(),
            running: false,
          },
        ],
      },
    ];

    render(
      <SidebarProvider keyboardShortcut={false} persistCookie={false}>
        <WorkbenchSidebar />
      </SidebarProvider>,
    );
    applyBaseSnapshot({
      workbench: {
        overview: { waiting: [], todos: [], running: [], upcoming: [], unread: [] },
        artifacts: [],
        deletedArtifacts: [],
        schedules: [],
        agents: SAMPLE_AGENTS,
        sessionGroups: groups,
      },
      subSessions: { items: SAMPLE_SUB_SESSIONS },
    });

    fireEvent.click(screen.getByTestId('sidebar-projects-toggle'));

    // 默认收起，不渲染子会话列表，只展示折叠开关行
    const toggle = screen.getByTestId('sidebar-subsessions-toggle-sess-1');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toContain('2');
    expect(screen.queryByTestId('sidebar-subsession-sub-1')).toBeNull();

    // 点击展开后可见子会话，点击子会话可跳转到父会话并聚焦该子会话
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const childRow = screen.getByTestId('sidebar-subsession-sub-1');
    expect(childRow.textContent).toContain('Inspect auth guards');
    fireEvent.click(childRow);

    expect(vscode.posted).toEqual(
      expect.arrayContaining([
        {
          type: 'openProjectSession',
          payload: { projectPath: '/repo/demo', sessionId: 'sess-1', backendId: 'dsh' },
        },
      ]),
    );

    // 再次点击收起
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('sidebar-subsession-sub-1')).toBeNull();
  });

  it('shows bottom collapse button when expanding more than 5 child sub-sessions in WorkbenchSidebar', () => {
    const manySubSessions: readonly SubSessionView[] = Array.from({ length: 6 }, (_, i) => ({
      id: `sub-many-${i + 1}`,
      parentKey: 'dsh:sess-1',
      parentBackendId: 'dsh',
      parentSessionId: 'sess-1',
      parentTabKey: 'tab-1',
      backendId: 'claude',
      backendName: 'Claude Code',
      title: `Iter ${i + 1}`,
      prompt: `Task ${i + 1}`,
      projectPath: '/repo/demo',
      permission: 'workspace-write',
      origin: 'agent-mcp',
      status: 'succeeded',
      createdAt: 1_000 + i,
    }));
    const groups: readonly ProjectSessionGroup[] = [
      {
        projectPath: '/repo/demo',
        projectName: 'demo',
        isCurrent: true,
        sessions: [
          {
            id: 'sess-1',
            title: 'Main workspace',
            projectPath: '/repo/demo',
            backendId: 'dsh',
            backendName: 'DeepSeek',
            updatedAt: Date.now(),
            running: false,
          },
        ],
      },
    ];

    render(
      <SidebarProvider keyboardShortcut={false} persistCookie={false}>
        <WorkbenchSidebar />
      </SidebarProvider>,
    );
    applyBaseSnapshot({
      workbench: {
        overview: { waiting: [], todos: [], running: [], upcoming: [], unread: [] },
        artifacts: [],
        deletedArtifacts: [],
        schedules: [],
        agents: SAMPLE_AGENTS,
        sessionGroups: groups,
      },
      subSessions: { items: manySubSessions },
    });

    fireEvent.click(screen.getByTestId('sidebar-projects-toggle'));
    expect(screen.queryByTestId('sidebar-subsession-sub-many-1')).toBeNull();

    fireEvent.click(screen.getByTestId('sidebar-subsessions-toggle-sess-1'));
    expect(screen.getByTestId('sidebar-subsession-sub-many-6')).toBeTruthy();

    const bottomCollapse = screen.getByTestId('sidebar-subsessions-collapse-sess-1');
    fireEvent.click(bottomCollapse);
    expect(screen.queryByTestId('sidebar-subsession-sub-many-1')).toBeNull();
  });

  it('renders AgentSettings orchestration controls and persists setPreferences updates', () => {
    render(<AgentSettings />);
    applyBaseSnapshot({
      preferences: {
        language: 'zh',
        includeActiveEditor: true,
        showTurnChanges: false,
        fetchQuota: true,
        sessionExpirationDays: 7,
        schedulePermission: 'danger-full-access',
        orchestration: {
          enabled: true,
          permissionPolicy: 'inherit-capped',
          maxConcurrency: 4,
        },
      },
    });

    expect(screen.getByTestId('settings-orchestration')).toBeTruthy();

    fireEvent.click(screen.getByTestId('orchestration-permission-policy'));
    fireEvent.click(screen.getByTestId('orchestration-policy-inherit-full'));

    const section = screen.getByTestId('settings-orchestration');
    const incBtn = section.querySelector('button[aria-label="+"]') as HTMLButtonElement;
    fireEvent.click(incBtn);

    fireEvent.click(screen.getByTestId('orchestration-enabled'));

    expect(vscode.posted).toEqual(
      expect.arrayContaining([
        {
          type: 'setPreferences',
          payload: {
            orchestration: { enabled: true, permissionPolicy: 'inherit-full', maxConcurrency: 4 },
          },
        },
        {
          type: 'setPreferences',
          payload: {
            orchestration: { enabled: true, permissionPolicy: 'inherit-capped', maxConcurrency: 5 },
          },
        },
        {
          type: 'setPreferences',
          payload: {
            orchestration: { enabled: false, permissionPolicy: 'inherit-capped', maxConcurrency: 4 },
          },
        },
      ]),
    );
  });

  it('allows selecting a model for a delegated runtime in Composer and displays model on SubSessionBoard', () => {
    render(<Composer />);
    applyBaseSnapshot({
      backends: {
        items: [
          { id: 'dsh', name: 'DeepSeek', kind: 'dsh', available: true },
          { id: 'antigravity', name: 'Antigravity', kind: 'acp', available: true },
        ],
        active: 'dsh',
      },
    });

    fireEvent.click(screen.getByTestId('composer-attach-btn'));
    fireEvent.click(screen.getByTestId('composer-attach-menu-delegate'));
    fireEvent.click(screen.getByTestId('delegate-backend-antigravity'));

    const fetchMsg = vscode.posted.find((m) => m.type === 'fetchBackendModels') as
      | { type: 'fetchBackendModels'; payload: { requestId: number; backendId: string } }
      | undefined;
    expect(fetchMsg?.payload.backendId).toBe('antigravity');

    act(() => {
      applyHostMessage({
        type: 'backendModelsFetched',
        payload: {
          requestId: fetchMsg!.payload.requestId,
          backendId: 'antigravity',
          models: {
            current: { provider: 'antigravity', model: 'gemini-4-neon' },
            options: [
              { provider: 'antigravity', model: 'gemini-4-neon', name: 'Gemini 4 Neon', group: 'Gemini', efforts: [] },
              { provider: 'antigravity', model: 'gemini-helium', name: 'Gemini Helium', group: 'Gemini', efforts: [] },
            ],
          },
        },
      });
    });

    fireEvent.click(screen.getByTestId('composer-delegate-model'));
    fireEvent.click(screen.getByText('Gemini Helium'));

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '分析渲染性能瓶颈' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    const startMsg = vscode.posted.find((m) => m.type === 'startSubSession');
    expect(startMsg).toEqual({
      type: 'startSubSession',
      payload: {
        backendId: 'antigravity',
        model: 'gemini-helium',
        prompt: '分析渲染性能瓶颈',
        permission: 'workspace-write',
        autoReport: true,
        parentSessionId: 'sess-1',
        parentTabKey: 'tab-1',
      },
    });
  });

  it('displays selected model on SubSessionBoard cards when present', () => {
    render(<StatusDock />);
    applyBaseSnapshot({
      subSessions: {
        items: [
          {
            ...SAMPLE_SUB_SESSIONS[0]!,
            backendId: 'antigravity',
            backendName: 'Antigravity',
            model: 'gemini-helium',
            reasoningEffort: 'high',
          },
        ],
      },
    });

    fireEvent.click(screen.getByTestId('subsession-dock-toggle'));
    expect(screen.getByTestId('subsession-model-sub-1').textContent).toBe('gemini-helium · high');
  });
});
