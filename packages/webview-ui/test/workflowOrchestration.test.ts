import { beforeEach, describe, expect, it } from 'vitest';
import type { AgentProfile, BackendView, SubSessionView, WorkflowStepSpec } from '@harness-deck/shared';
import {
  BUILTIN_WORKFLOW_RECIPES,
  compileGuidedOrchestrationPrompt,
  extractDraftFromSubSessions,
  getBuiltinWorkflowRecipes,
  normalizeRecipeSlug,
  parseFlowShorthand,
  resolveRecipeForBackends,
  topologicalOrderSteps,
} from '../src/lib/workflowOrchestration.ts';
import {
  addWorkflowDraftStep,
  applyHostMessage,
  clearWorkflowDraft,
  deleteWorkflowRecipe,
  getState,
  loadWorkflowRecipe,
  removeWorkflowDraftStep,
  resetStoreForTests,
  saveWorkflowRecipe,
  selectWorkflowDraftStep,
  setWorkflowDraft,
  setWorkflowDraftMode,
  updateWorkflowDraftStep,
} from '../src/store.ts';
import { makeSnapshot, mockVsCodeApi } from './setup.ts';

const vscode = mockVsCodeApi();

const SAMPLE_BACKENDS: readonly BackendView[] = [
  { id: 'dsh', name: 'DeepSeek', kind: 'dsh', available: true },
  { id: 'claude', name: 'Claude Code', kind: 'claude', available: true },
  { id: 'codex', name: 'Codex', kind: 'codex', available: true },
  { id: 'codebuddy', name: 'CodeBuddy', kind: 'acp', available: true },
  { id: 'antigravity', name: 'Antigravity', kind: 'acp', available: true },
];

const SAMPLE_AGENTS: readonly AgentProfile[] = [
  {
    id: 'reviewer',
    name: 'Security Reviewer',
    specialty: 'Security & architecture review',
    instructions: 'Check auth boundaries.',
    backendId: 'claude',
    model: 'sonnet-4-5',
    reasoningEffort: 'high',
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

beforeEach(() => {
  vscode.reset();
  resetStoreForTests();
  applyHostMessage({
    type: 'snapshot',
    payload: makeSnapshot({
      backends: { items: [...SAMPLE_BACKENDS], active: 'dsh' },
      workbench: {
        overview: { waiting: [], todos: [], running: [], upcoming: [], unread: [] },
        artifacts: [],
        deletedArtifacts: [],
        schedules: [],
        agents: [...SAMPLE_AGENTS],
        sessionGroups: [],
      },
    }),
  });
});

describe('workflowOrchestration utilities', () => {
  it('provides 4 built-in recipes for both zh and en locales', () => {
    expect(BUILTIN_WORKFLOW_RECIPES).toHaveLength(4);
    expect(BUILTIN_WORKFLOW_RECIPES.map((r) => r.id)).toEqual([
      'plan-code-review',
      'dual-review',
      'deep-explore',
      'fix-and-verify',
    ]);
    expect(getBuiltinWorkflowRecipes('en')[0]?.title).toBe('Plan → Code → Review');
    expect(getBuiltinWorkflowRecipes('zh')[0]?.title).toBe('规划 → 实现 → 评审');
  });

  it('normalizes recipe slugs', () => {
    expect(normalizeRecipeSlug('/My Plan Flow!')).toBe('my-plan-flow');
    expect(normalizeRecipeSlug('///代码_审查 流程')).toBe('代码_审查-流程');
    expect(normalizeRecipeSlug('   ---  ')).toBe('');
  });

  it('parses serial, parallel, grouped, @-prefixed, and model-override shorthands', () => {
    const serial = parseFlowShorthand('claude > codex', SAMPLE_BACKENDS, SAMPLE_AGENTS);
    expect(serial).toEqual([
      { id: 'step-1', label: 'Claude Code', backendId: 'claude' },
      { id: 'step-2', label: 'Codex', backendId: 'codex', after: ['step-1'] },
    ]);

    const withModel = parseFlowShorthand('claude(sonnet-4-5) > codex > antigravity', SAMPLE_BACKENDS, SAMPLE_AGENTS);
    expect(withModel).toEqual([
      { id: 'step-1', label: 'Claude Code', backendId: 'claude', model: 'sonnet-4-5' },
      { id: 'step-2', label: 'Codex', backendId: 'codex', after: ['step-1'] },
      { id: 'step-3', label: 'Antigravity', backendId: 'antigravity', after: ['step-2'] },
    ]);

    const grouped = parseFlowShorthand('(@claude + codebuddy) > codex', SAMPLE_BACKENDS, SAMPLE_AGENTS);
    expect(grouped).toEqual([
      { id: 'step-1', label: 'Claude Code', backendId: 'claude' },
      { id: 'step-2', label: 'CodeBuddy', backendId: 'codebuddy' },
      { id: 'step-3', label: 'Codex', backendId: 'codex', after: ['step-1', 'step-2'] },
    ]);

    const parallelRoots = parseFlowShorthand('claude + codex', SAMPLE_BACKENDS, SAMPLE_AGENTS);
    expect(parallelRoots).toEqual([
      { id: 'step-1', label: 'Claude Code', backendId: 'claude' },
      { id: 'step-2', label: 'Codex', backendId: 'codex' },
    ]);

    const withAgent = parseFlowShorthand('/flow @reviewer > codex', SAMPLE_BACKENDS, SAMPLE_AGENTS);
    expect(withAgent).toEqual([
      {
        id: 'step-1',
        label: 'Security Reviewer',
        backendId: 'claude',
        agentId: 'reviewer',
        model: 'sonnet-4-5',
        reasoningEffort: 'high',
        permission: 'read-only',
      },
      { id: 'step-2', label: 'Codex', backendId: 'codex', after: ['step-1'] },
    ]);

    // Invalid expressions return undefined
    expect(parseFlowShorthand('', SAMPLE_BACKENDS, SAMPLE_AGENTS)).toBeUndefined();
    expect(parseFlowShorthand('claude > unknown-agent', SAMPLE_BACKENDS, SAMPLE_AGENTS)).toBeUndefined();
    expect(parseFlowShorthand('(claude + codex > dsh', SAMPLE_BACKENDS, SAMPLE_AGENTS)).toBeUndefined();
    expect(parseFlowShorthand('claude > ', SAMPLE_BACKENDS, SAMPLE_AGENTS)).toBeUndefined();
  });

  it('resolves unavailable recipe backends gracefully preferring distinct available ones', () => {
    const partialBackends: readonly BackendView[] = [
      { id: 'claude', name: 'Claude Code', kind: 'claude', available: true },
      { id: 'dsh', name: 'DeepSeek', kind: 'dsh', available: true },
      { id: 'codex', name: 'Codex', kind: 'codex', available: false },
    ];
    const planRecipe = BUILTIN_WORKFLOW_RECIPES.find((r) => r.id === 'plan-code-review')!;
    const resolved = resolveRecipeForBackends(planRecipe, partialBackends, 'claude');

    // claude is available -> kept
    expect(resolved.steps[0]?.backendId).toBe('claude');
    // codex is unavailable -> prefers distinct available 'dsh'
    expect(resolved.steps[1]?.backendId).toBe('dsh');
    // codebuddy is unavailable & all distinct backends are used -> falls back to activeBackendId ('claude')
    expect(resolved.steps[2]?.backendId).toBe('claude');
  });

  it('topologically orders steps and safely breaks cycles', () => {
    const unsorted: readonly WorkflowStepSpec[] = [
      { id: 'step-3', label: 'Review', backendId: 'codebuddy', after: ['step-2'] },
      { id: 'step-2', label: 'Implement', backendId: 'codex', after: ['step-1'] },
      { id: 'step-1', label: 'Plan', backendId: 'claude' },
    ];
    expect(topologicalOrderSteps(unsorted).map((s) => s.id)).toEqual(['step-1', 'step-2', 'step-3']);

    const cyclic: readonly WorkflowStepSpec[] = [
      { id: 'a', label: 'A', backendId: 'claude', after: ['b'] },
      { id: 'b', label: 'B', backendId: 'codex', after: ['a'] },
    ];
    const orderedCyclic = topologicalOrderSteps(cyclic);
    expect(orderedCyclic).toHaveLength(2);
    expect(new Set(orderedCyclic.map((s) => s.id))).toEqual(new Set(['a', 'b']));
  });

  it('compiles structured <orchestration_plan> prompt in topological order', () => {
    const prompt = compileGuidedOrchestrationPrompt(
      'Refactor authentication middleware',
      {
        mode: 'guided',
        recipeName: 'plan-code-review',
        steps: [
          {
            id: 'step-2',
            label: 'Implement',
            backendId: 'codex',
            permission: 'workspace-write',
            after: ['step-1'],
            rolePrompt: 'Apply minimal changes',
          },
          {
            id: 'step-1',
            label: 'Design',
            backendId: 'claude',
            agentId: 'reviewer',
            model: 'sonnet-4-5',
            reasoningEffort: 'high',
            permission: 'read-only',
          },
        ],
      },
      SAMPLE_BACKENDS,
    );

    expect(prompt).toContain('<orchestration_plan mode="guided" recipe="plan-code-review">');
    expect(prompt.indexOf('id="step-1"')).toBeLessThan(prompt.indexOf('id="step-2"'));
    expect(prompt).toContain('backendId="claude"');
    expect(prompt).toContain('agentId="reviewer"');
    expect(prompt).toContain('model="sonnet-4-5"');
    expect(prompt).toContain('reasoningEffort="high"');
    expect(prompt).toContain('permission="read-only"');
    expect(prompt).toContain('after="step-1"');
    expect(prompt).toContain('rolePrompt: Apply minimal changes');
    expect(prompt).toContain('halo-agents');
    expect(prompt).toContain('start_session');
    expect(prompt).toContain('wait_session');
    expect(prompt).toContain('Refactor authentication middleware');
  });

  it('extracts reusable draft steps from SubSessionView[] and remaps after IDs', () => {
    const subs: readonly SubSessionView[] = [
      {
        id: 'real-sub-a',
        parentKey: 'dsh:s1',
        parentBackendId: 'dsh',
        backendId: 'claude',
        backendName: 'Claude Code',
        title: 'Plan',
        prompt: 'Plan it',
        projectPath: '/repo',
        permission: 'read-only',
        origin: 'agent-mcp',
        status: 'succeeded',
        createdAt: 1,
      },
      {
        id: 'real-sub-b',
        parentKey: 'dsh:s1',
        parentBackendId: 'dsh',
        backendId: 'codex',
        backendName: 'Codex',
        model: 'gpt-5-codex',
        title: 'Implement',
        prompt: 'Code it',
        projectPath: '/repo',
        permission: 'workspace-write',
        origin: 'agent-mcp',
        status: 'running',
        after: ['real-sub-a', 'external-missing'],
        createdAt: 2,
      },
    ];

    expect(extractDraftFromSubSessions(subs)).toEqual([
      { id: 'step-1', label: 'Plan', backendId: 'claude', permission: 'read-only' },
      {
        id: 'step-2',
        label: 'Implement',
        backendId: 'codex',
        model: 'gpt-5-codex',
        permission: 'workspace-write',
        after: ['step-1'],
      },
    ]);
  });
});

describe('workflowDraft store actions', () => {
  it('supports load, mode switch, select, add, update, cascading remove, and clear', () => {
    loadWorkflowRecipe(BUILTIN_WORKFLOW_RECIPES[0]!);
    expect(getState().workflowDraft?.recipeName).toBe('plan-code-review');
    expect(getState().workflowDraft?.steps).toHaveLength(3);
    expect(getState().workflowDraft?.selectedStepId).toBe('step-1');

    setWorkflowDraftMode('direct');
    expect(getState().workflowDraft?.mode).toBe('direct');

    const added = addWorkflowDraftStep({
      backendId: 'antigravity',
      label: 'Final QA',
      permission: 'read-only',
      after: ['step-3'],
    });
    expect(added.id).toBe('step-4');
    expect(getState().workflowDraft?.selectedStepId).toBe('step-4');

    updateWorkflowDraftStep('step-4', { label: 'QA Verification', model: 'gemini-2.5-pro' });
    expect(getState().workflowDraft?.steps.find((s) => s.id === 'step-4')).toMatchObject({
      label: 'QA Verification',
      model: 'gemini-2.5-pro',
      after: ['step-3'],
    });

    selectWorkflowDraftStep('step-2');
    expect(getState().workflowDraft?.selectedStepId).toBe('step-2');

    // Removing step-2 cascades out of step-3.after
    removeWorkflowDraftStep('step-2');
    const step3 = getState().workflowDraft?.steps.find((s) => s.id === 'step-3');
    expect(step3?.after).toBeUndefined();
    expect(getState().workflowDraft?.selectedStepId).toBe('step-1');

    // Removing all remaining steps clears workflowDraft to undefined
    removeWorkflowDraftStep('step-1');
    removeWorkflowDraftStep('step-3');
    removeWorkflowDraftStep('step-4');
    expect(getState().workflowDraft).toBeUndefined();

    // setWorkflowDraft & clearWorkflowDraft
    setWorkflowDraft({
      mode: 'guided',
      steps: [{ id: 'step-1', label: 'Solo', backendId: 'claude' }],
    });
    expect(getState().workflowDraft?.steps).toHaveLength(1);
    clearWorkflowDraft();
    expect(getState().workflowDraft).toBeUndefined();
  });

  it('saves and deletes custom workflow recipes and posts setPreferences to host', () => {
    const saved = saveWorkflowRecipe({
      name: '/Fast Review',
      title: 'Fast Review',
      description: 'Quick check',
      mode: 'direct',
      steps: [
        { id: 'step-1', label: 'Claude Check', backendId: 'claude', permission: 'read-only' },
        { id: 'step-2', label: 'Codex Check', backendId: 'codex', permission: 'read-only' },
      ],
    });

    expect(saved).toBeDefined();
    expect(saved?.name).toBe('fast-review');
    expect(getState().preferences.orchestration?.recipes).toHaveLength(1);
    expect(vscode.posted.at(-1)).toMatchObject({
      type: 'setPreferences',
      payload: {
        orchestration: {
          recipes: [{ id: 'fast-review', name: 'fast-review', title: 'Fast Review', mode: 'direct' }],
        },
      },
    });

    deleteWorkflowRecipe('fast-review');
    expect(getState().preferences.orchestration?.recipes).toEqual([]);
    expect(vscode.posted.at(-1)).toMatchObject({
      type: 'setPreferences',
      payload: {
        orchestration: {
          recipes: [],
        },
      },
    });

    // Empty slug or empty steps rejected
    expect(
      saveWorkflowRecipe({
        name: '///',
        title: 'Bad',
        mode: 'guided',
        steps: [{ id: 'step-1', label: 'X', backendId: 'claude' }],
      }),
    ).toBeUndefined();
    expect(
      saveWorkflowRecipe({
        name: 'empty',
        title: 'Empty',
        mode: 'guided',
        steps: [],
      }),
    ).toBeUndefined();
  });
});
