// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { SubSessionView } from '@harness-deck/shared';
import AgentCanvasView from '../src/components/workbench/AgentCanvasView.tsx';
import {
  buildCanvasGraph,
  buildDraftCanvasGraph,
  CAPSULE_HEIGHT,
  clusterSubSessionWaves,
  computeAutoLayout,
  computeFitTransform,
  formatCompactChars,
  formatElapsedClock,
  MAIN_NODE_ID,
  ROW_GAP,
} from '../src/components/workbench/canvas/agentCanvasLayout.ts';
import { WorkbenchRightPanel } from '../src/components/workbench/WorkbenchRightPanel.tsx';
import { StatusDock } from '../src/components/StatusDock.tsx';
import { applyHostMessage, getState, resetStoreForTests, setRightPanelOpen } from '../src/store.ts';
import { makeSnapshot, mockVsCodeApi } from './setup.ts';

const vscode = mockVsCodeApi();

beforeEach(() => {
  vscode.reset();
  resetStoreForTests();
});

const TOPOLOGY_SUB_SESSIONS: readonly SubSessionView[] = [
  {
    id: 'sub-run',
    parentKey: 'antigravity:sess-canvas',
    parentBackendId: 'antigravity',
    parentSessionId: 'sess-canvas',
    parentTabKey: 'tab-canvas',
    backendId: 'codebuddy',
    backendName: 'CodeBuddy',
    model: 'hy-4.1-flash',
    title: '解释内置浏览器实现',
    prompt: '请分析 BrowserView 渲染架构与 IPC 桥接细节。',
    projectPath: '/repo/demo',
    permission: 'read-only',
    origin: 'agent-mcp',
    status: 'running',
    createdAt: 10_000,
    startedAt: 10_500,
    currentActivity: '读取 BrowserView.tsx',
    output: '## 1. BrowserView 渲染架构\n\n通过 WebContentsView 挂载独立浏览器会话。',
  },
  {
    id: 'sub-done',
    parentKey: 'antigravity:sess-canvas',
    parentBackendId: 'antigravity',
    parentSessionId: 'sess-canvas',
    parentTabKey: 'tab-canvas',
    backendId: 'claude',
    backendName: 'Claude Code',
    model: 'sonnet-4.5',
    title: '梳理浏览器 MCP 工具链路',
    prompt: '梳理内置浏览器 MCP 工具注册和转发逻辑。',
    projectPath: '/repo/demo',
    permission: 'read-only',
    origin: 'agent-mcp',
    status: 'succeeded',
    reportedToParent: true,
    createdAt: 11_000,
    startedAt: 11_100,
    endedAt: 29_100,
    output: '已完成浏览器 MCP 工具链路梳理。'.repeat(200),
  },
  {
    id: 'sub-queued',
    parentKey: 'antigravity:sess-canvas',
    parentBackendId: 'antigravity',
    parentSessionId: 'sess-canvas',
    parentTabKey: 'tab-canvas',
    backendId: 'codex',
    backendName: 'Codex',
    title: '汇总架构图与优化建议',
    prompt: '基于上游输出汇总架构图与优化建议。',
    projectPath: '/repo/demo',
    permission: 'read-only',
    origin: 'agent-mcp',
    status: 'queued',
    after: ['sub-run'],
    autoReport: true,
    createdAt: 12_000,
  },
];

function applyCanvasSnapshot(subSessions: readonly SubSessionView[] = TOPOLOGY_SUB_SESSIONS) {
  act(() => {
    applyHostMessage({
      type: 'snapshot',
      payload: makeSnapshot({
        backends: {
          items: [
            { id: 'antigravity', name: 'Antigravity', kind: 'acp', available: true },
            { id: 'codebuddy', name: 'CodeBuddy', kind: 'codebuddy', available: true },
            { id: 'claude', name: 'Claude Code', kind: 'claude', available: true },
            { id: 'codex', name: 'Codex', kind: 'codex', available: true },
          ],
          active: 'antigravity',
        },
        session: {
          id: 'sess-canvas',
          title: '内置浏览器实现分析',
          running: false,
          hasOlder: false,
          loadingOlder: false,
          sync: 'live',
        },
        tabs: {
          items: [{ key: 'tab-canvas', sessionId: 'sess-canvas', title: '内置浏览器实现分析', running: false }],
          active: 'tab-canvas',
        },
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
        subSessions: { items: subSessions },
      }),
    });
  });
}

describe('agentCanvasLayout pure DAG engine', () => {
  it('layers main agent, parallel root sub-agents, and after-dependent downstream nodes cleanly', () => {
    const positions = computeAutoLayout(TOPOLOGY_SUB_SESSIONS);
    expect(positions[MAIN_NODE_ID]!.x).toBe(0);
    expect(positions['sub-run']!.x).toBeGreaterThan(positions[MAIN_NODE_ID]!.x);
    expect(positions['sub-done']!.x).toBe(positions['sub-run']!.x);
    expect(positions['sub-queued']!.x).toBeGreaterThan(positions['sub-run']!.x);
    expect(positions['sub-run']!.y).toBeLessThan(positions['sub-done']!.y);

    const { nodes, edges } = buildCanvasGraph(TOPOLOGY_SUB_SESSIONS, {});
    expect(nodes).toHaveLength(4);
    expect(edges.map((e) => e.kind)).toEqual(
      expect.arrayContaining(['dispatch-prompt', 'dispatch-parallel', 'after', 'return']),
    );

    const fit = computeFitTransform(nodes, 900, 600, 180);
    expect(fit.scale).toBeGreaterThan(0.4);
    expect(fit.scale).toBeLessThanOrEqual(1.05);
  });

  it('formats compact character counts and elapsed mm:ss clocks', () => {
    expect(formatCompactChars(213, 'zh')).toBe('213 字');
    expect(formatCompactChars(3200, 'zh')).toBe('3.2k 字');
    expect(formatCompactChars(3200, 'en')).toBe('3.2k chars');
    expect(formatElapsedClock(1_000, 71_000, 71_000)).toBe('01:10');
    expect(formatElapsedClock(undefined, undefined, 10_000)).toBe('00:00');
  });
});

describe('AgentCanvasView UI & right-panel integration', () => {
  it('renders capsule nodes with underlying agent BackendLogo icons, HUD summary, edges, and live inspector', () => {
    render(<AgentCanvasView />);
    applyCanvasSnapshot();

    expect(screen.getByTestId('agent-canvas-summary').textContent).toBe('运行中 1 · 已完成 1 · 排队 1');
    expect(screen.getByTestId('agent-canvas-concurrency').textContent).toBe('并发 1/4');

    // 主节点与子智能体胶囊必须渲染对应底层智能体的 BackendLogo（data-logo）
    const mainNode = screen.getByTestId('canvas-node-main');
    expect(mainNode.textContent).toContain('主智能体 · Antigravity');
    expect(mainNode.textContent).toContain('等待子会话');
    expect(mainNode.querySelector('[data-logo="antigravity"]')).toBeTruthy();

    const runNode = screen.getByTestId('canvas-node-sub-run');
    expect(runNode.textContent).toContain('解释内置浏览器实现');
    expect(runNode.querySelector('[data-logo="codebuddy"]')).toBeTruthy();

    const doneNode = screen.getByTestId('canvas-node-sub-done');
    expect(doneNode.textContent).toContain('梳理浏览器 MCP 工具链路');
    expect(doneNode.textContent).toContain('已完成');
    expect(doneNode.querySelector('[data-logo="claude"]')).toBeTruthy();

    const queuedNode = screen.getByTestId('canvas-node-sub-queued');
    expect(queuedNode.textContent).toContain('汇总架构图与优化建议');
    expect(queuedNode.textContent).toContain('排队中');
    expect(queuedNode.querySelector('[data-logo="codex"]')).toBeTruthy();

    // 边标签
    expect(screen.getByTestId('canvas-edge-label-edge-dispatch-sub-run').textContent).toContain('派发 Prompt');
    expect(screen.getByTestId('canvas-edge-label-edge-dispatch-sub-done').textContent).toBe('并行派发');
    expect(screen.getByTestId('canvas-edge-label-edge-after-sub-run-sub-queued').textContent).toBe('after 依赖接力');
    expect(screen.getByTestId('canvas-edge-label-edge-return-sub-done').textContent).toContain('结果回传');

    // 默认未选中节点时不展示底部详情抽屉；点击节点后才展示
    expect(screen.queryByTestId('agent-canvas-inspector')).toBeNull();
    fireEvent.click(runNode);

    const inspector = screen.getByTestId('agent-canvas-inspector');
    expect(inspector.textContent).toContain('CodeBuddy · 解释内置浏览器实现');
    expect(inspector.textContent).toContain('BrowserView 渲染架构');
    expect(inspector.textContent).toContain('读取 BrowserView.tsx');

    // 切换底部检视面板至「输入 Prompt」和「数据流观察」
    fireEvent.click(screen.getByTestId('canvas-inspector-tab-prompt'));
    expect(inspector.textContent).toContain('请分析 BrowserView 渲染架构与 IPC 桥接细节。');

    fireEvent.click(screen.getByTestId('canvas-inspector-tab-dataflow'));
    expect(inspector.textContent).toContain('汇总架构图与优化建议');
    expect(inspector.textContent).toContain('read-only');

    // 在底部检视面板触发停止操作
    fireEvent.click(screen.getByTestId('canvas-inspector-stop'));
    expect(vscode.posted).toEqual(
      expect.arrayContaining([{ type: 'stopSubSession', payload: { id: 'sub-run', cascade: true } }]),
    );

    // 选中已完成节点并触发重试
    fireEvent.click(doneNode);
    expect(screen.getByTestId('agent-canvas-inspector').textContent).toContain('Claude Code · 梳理浏览器 MCP 工具链路');
    fireEvent.click(screen.getByTestId('canvas-inspector-retry'));
    expect(vscode.posted).toEqual(
      expect.arrayContaining([{ type: 'retrySubSession', payload: { id: 'sub-done' } }]),
    );

    // 全屏切换与 Escape 退出
    fireEvent.click(screen.getByTestId('agent-canvas-fullscreen'));
    expect(screen.getByTestId('agent-canvas-view').getAttribute('data-fullscreen')).toBe('true');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByTestId('agent-canvas-view').getAttribute('data-fullscreen')).toBe('false');

    // 顶部把手上下拖动调整检视面板高度（支持鼠标与触控），双击恢复默认
    const resizeHandle = screen.getByTestId('canvas-inspector-resize-handle');
    const scrollArea = screen.getByTestId('canvas-inspector-scroll');
    expect(scrollArea.style.height).toBe('176px');

    fireEvent.mouseDown(resizeHandle, { button: 0, clientY: 400 });
    fireEvent.mouseMove(window, { clientY: 300 });
    fireEvent.mouseUp(window, { clientY: 300 });
    expect(scrollArea.style.height).toBe('276px');

    fireEvent.touchStart(resizeHandle, { touches: [{ clientY: 300 }] });
    fireEvent.touchMove(window, { touches: [{ clientY: 340 }] });
    fireEvent.touchEnd(window, { changedTouches: [{ clientY: 340 }] });
    expect(scrollArea.style.height).toBe('236px');

    fireEvent.doubleClick(resizeHandle);
    expect(scrollArea.style.height).toBe('176px');

    // 关闭检视抽屉后取消选中
    fireEvent.click(screen.getByTestId('canvas-inspector-close'));
    expect(screen.queryByTestId('agent-canvas-inspector')).toBeNull();
    expect(doneNode.getAttribute('data-selected')).toBe('false');
  });

  it('shows main node and gentle empty hint when session has no sub-sessions', () => {
    render(<AgentCanvasView />);
    applyCanvasSnapshot([]);

    expect(screen.getByTestId('canvas-node-main')).toBeTruthy();
    expect(screen.getByTestId('agent-canvas-empty-hint')).toBeTruthy();
  });

  it('opens Orchestration Canvas tab in WorkbenchRightPanel from StatusDock quick button', async () => {
    render(
      <>
        <StatusDock />
        <WorkbenchRightPanel />
      </>,
    );
    applyCanvasSnapshot();

    // 从底栏「子会话」行一键打开右侧「编排画布」标签页
    fireEvent.click(screen.getByTestId('subsession-dock-open-canvas'));
    expect(screen.getByTestId('right-panel-tab-canvas')).toBeTruthy();
    expect(await screen.findByTestId('agent-canvas-view')).toBeTruthy();

    // 也可直接通过 store 打开并收起
    act(() => {
      setRightPanelOpen(false);
    });
  });

  it('builds draft DAG nodes and dashed after edges with buildDraftCanvasGraph', () => {
    const { nodes, edges } = buildDraftCanvasGraph(
      [
        { id: 'step-1', label: 'Plan', backendId: 'claude', permission: 'read-only' },
        { id: 'step-2', label: 'Build', backendId: 'codex', permission: 'workspace-write', after: ['step-1'] },
      ],
      {},
    );
    expect(nodes.map((n) => n.kind)).toEqual(['main', 'draft', 'draft']);
    expect(nodes[1]!.x).toBeGreaterThan(nodes[0]!.x);
    expect(nodes[2]!.x).toBeGreaterThan(nodes[1]!.x);
    expect(edges).toHaveLength(2);
    expect(edges.every((e) => e.dashed)).toBe(true);
    expect(edges.map((e) => e.kind)).toEqual(['dispatch-prompt', 'after']);
  });

  it('enters Draft Mode from empty canvas quick recipe and adds parallel & downstream steps via + ports', () => {
    render(<AgentCanvasView />);
    applyCanvasSnapshot([]);

    // 空画布展示快捷配方按钮
    const recipeBtn = screen.getByTestId('canvas-quick-recipe-dual-review');
    expect(recipeBtn).toBeTruthy();

    fireEvent.click(recipeBtn);
    expect(screen.getByTestId('agent-canvas-view').getAttribute('data-canvas-mode')).toBe('draft');
    expect(getState().workflowDraft?.recipeName).toBe('dual-review');
    expect(getState().workflowDraft?.steps).toHaveLength(2);
    // 刚进入草稿模式未选中节点时不显示底部详情框
    expect(screen.queryByTestId('agent-canvas-draft-inspector')).toBeNull();

    // 草稿节点使用虚线样式并渲染 BackendLogo
    const step1Node = screen.getByTestId('canvas-node-step-1');
    expect(step1Node.className).toContain('agent-canvas-node--draft');
    expect(step1Node.getAttribute('data-node-tone')).toBe('draft');
    expect(step1Node.querySelector('[data-logo]')).toBeTruthy();

    // 主节点右侧 + 端口添加并行根节点（不自动弹出详情框）
    fireEvent.click(screen.getByTestId('canvas-port-add-root'));
    expect(getState().workflowDraft?.steps).toHaveLength(3);
    expect(getState().workflowDraft?.steps[2]?.after ?? []).toEqual([]);
    expect(screen.queryByTestId('agent-canvas-draft-inspector')).toBeNull();

    // 草稿节点右侧 + 端口添加 after 下游节点并实时渲染虚线 after 边
    fireEvent.click(screen.getByTestId('canvas-port-add-after-step-1'));
    expect(getState().workflowDraft?.steps).toHaveLength(4);
    expect(getState().workflowDraft?.steps[3]?.after).toEqual(['step-1']);
    expect(screen.getByTestId('canvas-edge-edge-draft-after-step-1-step-4')).toBeTruthy();

    // 可直接在画布节点上的删除按钮删除节点
    fireEvent.click(screen.getByTestId('canvas-port-delete-step-4'));
    expect(getState().workflowDraft?.steps).toHaveLength(3);
    expect(screen.queryByTestId('canvas-node-step-4')).toBeNull();

    // 切换主控编排 / 直跑 DAG
    fireEvent.click(screen.getByTestId('canvas-draft-mode-toggle'));
    expect(getState().workflowDraft?.mode).toBe('direct');
  });

  it('edits draft step title, backend, permission, role, and after dependencies inside DraftInspectorDrawer', () => {
    render(<AgentCanvasView />);
    applyCanvasSnapshot([]);

    fireEvent.click(screen.getByTestId('canvas-quick-recipe-dual-review'));
    // 未选中节点前不显示详情框
    expect(screen.queryByTestId('agent-canvas-draft-inspector')).toBeNull();

    // 选中 step-2 后才显示详情框，且不含发送、删除、添加下游按钮
    fireEvent.click(screen.getByTestId('canvas-node-step-2'));
    expect(screen.getByTestId('agent-canvas-draft-inspector')).toBeTruthy();
    expect(screen.queryByTestId('canvas-draft-run')).toBeNull();
    expect(screen.queryByTestId('canvas-draft-inspector-add-after')).toBeNull();
    expect(screen.queryByTestId('canvas-draft-inspector-delete')).toBeNull();

    // 修改名称
    const labelInput = screen.getByTestId('canvas-draft-step-label') as HTMLInputElement;
    fireEvent.change(labelInput, { target: { value: '集成验收' } });
    expect(getState().workflowDraft?.steps.find((s) => s.id === 'step-2')?.label).toBe('集成验收');

    // 修改分工说明
    const roleInput = screen.getByTestId('canvas-draft-step-role') as HTMLInputElement;
    fireEvent.change(roleInput, { target: { value: '核对边界场景与测试' } });
    expect(getState().workflowDraft?.steps.find((s) => s.id === 'step-2')?.rolePrompt).toBe('核对边界场景与测试');

    // 切换底层智能体（复用主会话框 ComposerBackendPicker GlideMenu 浮层）
    fireEvent.click(screen.getByTestId('canvas-draft-step-backend'));
    fireEvent.click(screen.getByTestId('canvas-draft-step-backend-codebuddy'));
    expect(getState().workflowDraft?.steps.find((s) => s.id === 'step-2')?.backendId).toBe('codebuddy');

    // 切换权限等级（复用主会话框 PermissionPicker GlideMenu 浮层）
    fireEvent.click(screen.getByTestId('canvas-draft-step-permission'));
    const writeOption = screen.getByRole('menuitem', { name: /工作区可写/i });
    fireEvent.click(writeOption);
    expect(getState().workflowDraft?.steps.find((s) => s.id === 'step-2')?.permission).toBe('workspace-write');

    // 勾选 step-1 作为 step-2 的 after 依赖并验证实时出现虚线边
    fireEvent.click(screen.getByTestId('canvas-draft-after-step-1'));
    expect(getState().workflowDraft?.steps.find((s) => s.id === 'step-2')?.after).toEqual(['step-1']);
    expect(screen.getByTestId('canvas-edge-edge-draft-after-step-1-step-2')).toBeTruthy();

    // 再次点击取消依赖
    fireEvent.click(screen.getByTestId('canvas-draft-after-step-1'));
    expect(getState().workflowDraft?.steps.find((s) => s.id === 'step-2')?.after).toBeUndefined();
    expect(screen.queryByTestId('canvas-edge-edge-draft-after-step-1-step-2')).toBeNull();

    // 移动端触控拖动草稿详情框把手可调高/调低，双击恢复自适应高度
    const resizeHandle = screen.getByTestId('canvas-inspector-resize-handle');
    const draftBody = screen.getByTestId('canvas-draft-inspector-body');
    expect(draftBody.style.height).toBe('');

    fireEvent.touchStart(resizeHandle, { touches: [{ clientY: 400 }] });
    fireEvent.touchMove(window, { touches: [{ clientY: 280 }] });
    fireEvent.touchEnd(window, { changedTouches: [{ clientY: 280 }] });
    expect(draftBody.style.height).toBe('296px');

    fireEvent.doubleClick(resizeHandle);
    expect(draftBody.style.height).toBe('');

    // 轻点画布空白区域取消选中并收起详情框
    const stage = screen.getByTestId('agent-canvas-stage');
    fireEvent.pointerDown(stage, { button: 0, pointerId: 1, clientX: 20, clientY: 20 });
    fireEvent.pointerUp(stage, { button: 0, pointerId: 1, clientX: 20, clientY: 20 });
    expect(screen.queryByTestId('agent-canvas-draft-inspector')).toBeNull();
  });

  it('saves workflow recipes via setPreferences from both Draft Mode and Live Mode', () => {
    render(<AgentCanvasView />);
    applyCanvasSnapshot(TOPOLOGY_SUB_SESSIONS);

    // Live Mode 保存当前拓扑为配方
    fireEvent.click(screen.getByTestId('canvas-save-recipe-btn'));
    fireEvent.change(screen.getByTestId('canvas-recipe-name-input'), {
      target: { value: 'live-topology' },
    });
    fireEvent.change(screen.getByTestId('canvas-recipe-title-input'), {
      target: { value: '运行拓扑配方' },
    });
    fireEvent.click(screen.getByTestId('canvas-recipe-save-confirm'));

    const liveSavedMsg = vscode.posted.find((m) => m.type === 'setPreferences');
    expect(liveSavedMsg?.payload.orchestration?.recipes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'live-topology',
          title: '运行拓扑配方',
          steps: expect.arrayContaining([
            expect.objectContaining({ backendId: 'codebuddy' }),
            expect.objectContaining({ backendId: 'claude' }),
            expect.objectContaining({ backendId: 'codex', after: ['step-1'] }),
          ]),
        }),
      ]),
    );

    // 进入 Draft Mode（同时存在运行态与草稿态时展示模式切换器）
    fireEvent.click(screen.getByTestId('canvas-start-orchestrate'));
    expect(screen.getByTestId('agent-canvas-mode-live')).toBeTruthy();
    expect(screen.getByTestId('agent-canvas-mode-draft')).toBeTruthy();
    expect(screen.getByTestId('agent-canvas-view').getAttribute('data-canvas-mode')).toBe('draft');

    fireEvent.click(screen.getByTestId('canvas-save-recipe-btn'));
    fireEvent.change(screen.getByTestId('canvas-recipe-name-input'), {
      target: { value: 'draft-recipe' },
    });
    fireEvent.change(screen.getByTestId('canvas-recipe-title-input'), {
      target: { value: '草稿配方' },
    });
    fireEvent.click(screen.getByTestId('canvas-recipe-save-confirm'));

    expect(getState().preferences.orchestration?.recipes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'live-topology' }),
        expect.objectContaining({ name: 'draft-recipe', title: '草稿配方' }),
      ]),
    );

    // 清空草稿后自动回到 Live Mode
    fireEvent.click(screen.getByTestId('canvas-draft-clear'));
    expect(getState().workflowDraft).toBeUndefined();
    expect(screen.getByTestId('agent-canvas-view').getAttribute('data-canvas-mode')).toBe('live');
  });

  it('reuses main Composer inside DraftInspectorDrawer without send button and auto-fetches models', () => {
    render(<AgentCanvasView />);
    applyCanvasSnapshot([]);

    fireEvent.click(screen.getByTestId('canvas-quick-recipe-dual-review'));
    fireEvent.click(screen.getByTestId('canvas-node-step-1'));
    const reusedComposer = screen.getByTestId('canvas-draft-mini-composer');
    expect(reusedComposer.querySelector('.composer')).toBeTruthy();
    expect(screen.getByTestId('canvas-draft-attach-btn')).toBeTruthy();
    expect(screen.queryByTestId('canvas-draft-run')).toBeNull();

    // step-1 默认为 claude（非当前激活的 antigravity），挂载后应自动触发 fetchBackendModels
    const fetchMsg = vscode.posted.find(
      (m) => m.type === 'fetchBackendModels' && m.payload.backendId === 'claude',
    ) as { type: 'fetchBackendModels'; payload: { requestId: number; backendId: string } } | undefined;
    expect(fetchMsg).toBeTruthy();

    act(() => {
      applyHostMessage({
        type: 'backendModelsFetched',
        payload: {
          requestId: fetchMsg!.payload.requestId,
          backendId: 'claude',
          models: {
            current: { provider: 'claude', model: 'claude-sonnet-4-5' },
            options: [
              { provider: 'claude', model: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', group: 'Claude', efforts: [] },
              { provider: 'claude', model: 'claude-opus-4-6', name: 'Claude Opus 4.6', group: 'Claude', efforts: [] },
            ],
          },
        },
      });
    });

    const modelBtn = screen.getByTestId('canvas-draft-step-model') as HTMLButtonElement;
    expect(modelBtn.disabled).toBe(false);
    // 自动回显目标底层的当前默认模型
    expect(modelBtn.textContent).toContain('Claude Sonnet 4.5');
    fireEvent.click(modelBtn);
    fireEvent.click(screen.getByText('Claude Opus 4.6'));
    expect(getState().workflowDraft?.steps.find((s) => s.id === 'step-1')?.model).toBe('claude-opus-4-6');
  });

  it('opens context menu on right-clicking draft and live nodes and supports deleting nodes', () => {
    render(<AgentCanvasView />);
    applyCanvasSnapshot([]);

    // Draft Mode 右键菜单删除节点（验证点击 Portal 菜单项不会触发画布 stage 的 setPointerCapture 劫持）
    const stage = screen.getByTestId('agent-canvas-stage');
    let stageCapturedPointer = false;
    stage.setPointerCapture = () => {
      stageCapturedPointer = true;
    };

    fireEvent.click(screen.getByTestId('canvas-quick-recipe-dual-review'));
    expect(getState().workflowDraft?.steps).toHaveLength(2);

    fireEvent.contextMenu(screen.getByTestId('canvas-node-step-2'));
    expect(screen.getByTestId('canvas-context-menu-step-2')).toBeTruthy();
    const deleteDraftItem = screen.getByTestId('canvas-ctx-delete-step-2');
    fireEvent.pointerDown(deleteDraftItem, { button: 0, pointerId: 1 });
    expect(stageCapturedPointer).toBe(false);
    fireEvent.pointerUp(deleteDraftItem, { button: 0, pointerId: 1 });
    fireEvent.click(deleteDraftItem);
    expect(getState().workflowDraft?.steps.map((s) => s.id)).toEqual(['step-1']);

    // Live Mode 右键菜单删除子会话节点 -> 派发 dismissSubSession
    fireEvent.click(screen.getByTestId('canvas-draft-clear'));
    applyCanvasSnapshot(TOPOLOGY_SUB_SESSIONS);

    fireEvent.contextMenu(screen.getByTestId('canvas-node-sub-done'));
    expect(screen.getByTestId('canvas-context-menu-sub-done')).toBeTruthy();
    fireEvent.click(screen.getByTestId('canvas-ctx-delete-sub-done'));
    expect(vscode.posted).toEqual(
      expect.arrayContaining([{ type: 'dismissSubSession', payload: { id: 'sub-done' } }]),
    );
  });

  it('isolates canvas drafts, live sub-sessions, and UI state independently per session', () => {
    render(<AgentCanvasView />);
    applyCanvasSnapshot([]);

    // 会话 A：载入双模型审查草稿并重命名节点
    expect(screen.getByTestId('agent-canvas-view').getAttribute('data-session-scope')).toBe('antigravity:sess-canvas');
    fireEvent.click(screen.getByTestId('canvas-quick-recipe-dual-review'));
    fireEvent.click(screen.getByTestId('canvas-node-step-1'));
    fireEvent.change(screen.getByTestId('canvas-draft-step-label'), { target: { value: '会话A专属节点' } });
    expect(screen.getByTestId('canvas-node-step-1').textContent).toContain('会话A专属节点');

    // 切换到会话 B：画布应立即清空为会话 B 自己的空画布，不携带会话 A 的草稿
    act(() => {
      applyHostMessage({
        type: 'tabs',
        payload: {
          items: [
            { key: 'tab-canvas', sessionId: 'sess-canvas', backendId: 'antigravity', title: '会话 A', running: false },
            { key: 'tab-b', sessionId: 'sess-b', backendId: 'antigravity', title: '会话 B', running: false },
          ],
          active: 'tab-b',
        },
      });
      applyHostMessage({
        type: 'session',
        backendId: 'antigravity',
        payload: {
          id: 'sess-b',
          title: '会话 B',
          running: false,
          hasOlder: false,
          loadingOlder: false,
          sync: 'live',
        },
      });
    });

    expect(screen.getByTestId('agent-canvas-view').getAttribute('data-session-scope')).toBe('antigravity:sess-b');
    expect(getState().workflowDraft).toBeUndefined();
    expect(screen.getByTestId('agent-canvas-empty-hint')).toBeTruthy();

    // 在会话 B 单独创建自己的草稿
    fireEvent.click(screen.getByTestId('canvas-quick-recipe-fix-and-verify'));
    fireEvent.click(screen.getByTestId('canvas-node-step-1'));
    fireEvent.change(screen.getByTestId('canvas-draft-step-label'), { target: { value: '会话B专属节点' } });
    expect(screen.getByTestId('canvas-node-step-1').textContent).toContain('会话B专属节点');

    // 切回会话 A：完整恢复会话 A 的草稿与节点名，不受会话 B 影响
    act(() => {
      applyHostMessage({
        type: 'tabs',
        payload: {
          items: [
            { key: 'tab-canvas', sessionId: 'sess-canvas', backendId: 'antigravity', title: '会话 A', running: false },
            { key: 'tab-b', sessionId: 'sess-b', backendId: 'antigravity', title: '会话 B', running: false },
          ],
          active: 'tab-canvas',
        },
      });
      applyHostMessage({
        type: 'session',
        backendId: 'antigravity',
        payload: {
          id: 'sess-canvas',
          title: '会话 A',
          running: false,
          hasOlder: false,
          loadingOlder: false,
          sync: 'live',
        },
      });
    });

    expect(screen.getByTestId('agent-canvas-view').getAttribute('data-session-scope')).toBe('antigravity:sess-canvas');
    expect(screen.getByTestId('canvas-node-step-1').textContent).toContain('会话A专属节点');
  });

  it('clusters multi-wave sub-sessions horizontally, collapses history waves by default, routes parallel bus edges, and reveals return edges on hover', () => {
    const makeWaveItem = (
      id: string,
      title: string,
      createdAt: number,
      endedAt: number | undefined,
      status: SubSessionView['status'],
      extra: Partial<SubSessionView> = {},
    ): SubSessionView => ({
      id,
      parentKey: 'antigravity:sess-canvas',
      parentBackendId: 'antigravity',
      parentSessionId: 'sess-canvas',
      parentTabKey: 'tab-canvas',
      backendId: 'codebuddy',
      backendName: 'CodeBuddy',
      title,
      prompt: `Execute ${title}`,
      projectPath: '/repo/demo',
      permission: 'workspace-write',
      origin: 'agent-mcp',
      status,
      createdAt,
      startedAt: createdAt + 100,
      ...(endedAt !== undefined ? { endedAt } : {}),
      ...(status === 'succeeded' ? { output: `Done ${title}`, reportedToParent: true } : {}),
      ...extra,
    });

    // 3 轮迭代：第 1 轮 4 个全部完成，第 2 轮含失败与重试，第 3 轮最新（2 个已完成）
    const multiWaveSubSessions: readonly SubSessionView[] = [
      // Wave 1 (t=1_000..1_300, ended by 10_000)
      makeWaveItem('w1-a', 'Iter 1A', 1_000, 9_000, 'succeeded'),
      makeWaveItem('w1-b', 'Iter 1B', 1_100, 9_500, 'succeeded'),
      makeWaveItem('w1-c', 'Iter 1C', 1_200, 9_800, 'succeeded'),
      makeWaveItem('w1-d', 'Iter 1D', 1_300, 10_000, 'succeeded'),
      // Wave 2 (t=30_000..30_200, 含失败及其重试链)
      makeWaveItem('w2-a', 'Iter 2A', 30_000, 42_000, 'succeeded'),
      makeWaveItem('w2-b', 'Iter 2B failed', 30_100, 40_000, 'failed'),
      makeWaveItem('w2-b-retry', 'Iter 2B retry', 41_000, 45_000, 'succeeded', { retryOf: 'w2-b' }),
      // Wave 3 (最新一波, t=70_000..70_100)
      makeWaveItem('w3-a', 'Iter 3A', 70_000, 82_000, 'succeeded'),
      makeWaveItem('w3-b', 'Iter 3B', 70_100, 85_000, 'succeeded'),
    ];

    // 1. 纯布局引擎断言：波次聚类、横向递进、默认折叠、retryOf 紧邻排布与主干汇流
    const waves = clusterSubSessionWaves(multiWaveSubSessions);
    expect(waves).toHaveLength(3);
    expect(waves[0]!.defaultCollapsed).toBe(true);
    expect(waves[1]!.defaultCollapsed).toBe(true);
    expect(waves[2]!.defaultCollapsed).toBe(false);

    const defaultGraph = buildCanvasGraph(multiWaveSubSessions, {});
    expect(defaultGraph.denseMode).toBe(true);
    const wave1Node = defaultGraph.nodes.find((n) => n.id === 'wave-1');
    const wave2Node = defaultGraph.nodes.find((n) => n.id === 'wave-2');
    const w3Node = defaultGraph.nodes.find((n) => n.id === 'w3-a');
    expect(wave1Node?.kind).toBe('wave-group');
    expect(wave2Node?.kind).toBe('wave-group');
    expect(w3Node?.kind).toBe('sub');
    // 横向依次推进：主节点 < 第 1 轮 < 第 2 轮 < 第 3 轮
    expect(wave1Node!.x).toBeGreaterThan(0);
    expect(wave2Node!.x).toBeGreaterThan(wave1Node!.x);
    expect(w3Node!.x).toBeGreaterThan(wave2Node!.x);

    // 全部展开时：第 1 轮（4 并行根）启用 Bus 主干汇流 + 紧凑行距；第 2 轮 retryOf 紧贴原节点下方
    const expandedGraph = buildCanvasGraph(multiWaveSubSessions, {}, {
      waveExpandOverrides: { 'wave-1': true, 'wave-2': true, 'wave-3': true },
    });
    const busEdge = expandedGraph.edges.find((e) => e.id === 'edge-bus-wave-1');
    expect(busEdge?.kind).toBe('dispatch-bus');
    expect(busEdge?.count).toBe(4);
    const branchEdges = expandedGraph.edges.filter((e) => e.kind === 'dispatch-branch');
    expect(branchEdges).toHaveLength(4);
    expect(branchEdges.every((e) => e.hideLabel)).toBe(true);

    const w1a = expandedGraph.nodes.find((n) => n.id === 'w1-a')!;
    const w1b = expandedGraph.nodes.find((n) => n.id === 'w1-b')!;
    expect(w1b.y - (w1a.y + CAPSULE_HEIGHT)).toBeLessThan(ROW_GAP);

    const w2Fail = expandedGraph.nodes.find((n) => n.id === 'w2-b')!;
    const w2Retry = expandedGraph.nodes.find((n) => n.id === 'w2-b-retry')!;
    expect(w2Retry.x).toBe(w2Fail.x);
    expect(w2Retry.y).toBeGreaterThan(w2Fail.y);
    // retryOf 紧跟原节点正下方，中间不夹杂其他节点
    const betweenFailAndRetry = expandedGraph.nodes.filter(
      (n) => n.kind === 'sub' && n.x === w2Fail.x && n.y > w2Fail.y && n.y < w2Retry.y,
    );
    expect(betweenFailAndRetry).toHaveLength(0);

    // 2. UI 集成断言：默认仅展开最新一波，悬停按需显示绿色回传弧线，支持单击展开/收起与一键切换
    render(<AgentCanvasView />);
    applyCanvasSnapshot(multiWaveSubSessions);

    expect(screen.getByTestId('canvas-wave-wave-1')).toBeTruthy();
    expect(screen.getByTestId('canvas-wave-wave-2')).toBeTruthy();
    expect(screen.queryByTestId('canvas-node-w1-a')).toBeNull();
    expect(screen.getByTestId('canvas-node-w3-a')).toBeTruthy();
    expect(screen.getByTestId('canvas-wave-header-wave-3')).toBeTruthy();

    // 密集模式下绿色回传弧线默认隐藏；悬停对应节点时浮现
    expect(screen.queryByTestId('canvas-edge-edge-return-w3-a')).toBeNull();
    fireEvent.mouseEnter(screen.getByTestId('canvas-node-w3-a'));
    expect(screen.getByTestId('canvas-edge-edge-return-w3-a')).toBeTruthy();
    expect(screen.getByTestId('canvas-edge-label-edge-return-w3-a')).toBeTruthy();
    fireEvent.mouseLeave(screen.getByTestId('canvas-node-w3-a'));
    expect(screen.queryByTestId('canvas-edge-edge-return-w3-a')).toBeNull();

    // 点击折叠波次胶囊原地展开 Wave 1，展示单个 Bus 主干汇流标签
    fireEvent.click(screen.getByTestId('canvas-wave-wave-1'));
    expect(screen.queryByTestId('canvas-wave-wave-1')).toBeNull();
    expect(screen.getByTestId('canvas-node-w1-a')).toBeTruthy();
    expect(screen.getByTestId('canvas-edge-label-edge-bus-wave-1').textContent).toContain('4');

    // 点击 Wave 1 顶部收起按钮恢复折叠
    fireEvent.click(screen.getByTestId('canvas-wave-collapse-wave-1'));
    expect(screen.getByTestId('canvas-wave-wave-1')).toBeTruthy();
    expect(screen.queryByTestId('canvas-node-w1-a')).toBeNull();

    // 顶部 HUD 一键展开全部波次 & 一键收起历史轮次
    const toggleAllBtn = screen.getByTestId('agent-canvas-toggle-waves');
    fireEvent.click(toggleAllBtn);
    expect(screen.getByTestId('canvas-node-w1-a')).toBeTruthy();
    expect(screen.getByTestId('canvas-node-w2-b')).toBeTruthy();

    fireEvent.click(toggleAllBtn);
    expect(screen.getByTestId('canvas-wave-wave-1')).toBeTruthy();
    expect(screen.getByTestId('canvas-wave-wave-2')).toBeTruthy();
    expect(screen.getByTestId('canvas-node-w3-a')).toBeTruthy();
  });
});
