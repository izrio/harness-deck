import { describe, expect, it } from 'vitest';
import {
  BUILTIN_WORKFLOW_TEMPLATES,
  createInitialTaskWorkflowState,
  interpolateWorkflowPrompt,
  parseWorkflowYaml,
} from '../src/workflow.ts';

describe('workflow YAML parser & interpolation', () => {
  it('parses all built-in templates cleanly', () => {
    for (const tpl of BUILTIN_WORKFLOW_TEMPLATES) {
      const parsed = parseWorkflowYaml(tpl.yaml);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) {
        expect(parsed.workflow.steps.length).toBeGreaterThanOrEqual(3);
        expect(parsed.workflow.steps.some((s) => s.kind === 'gate')).toBe(true);
      }
    }
  });

  it('expands gateAfter: true into a follow-up manual gate step and parses multiline block prompts', () => {
    const yaml = `
name: Custom Pipeline
useWorktree: true
steps:
  - id: research
    name: Research
    backend: claude
    prompt: |
      Inspect {{task.prompt}}
      Produce a design doc.
    gateAfter: true
    gatePrompt: Approve the design doc?
  - id: code
    name: Code
    backend: dsh
    model: deepseek-reasoner
    prompt: "Implement based on {{steps.research.output}} and {{gate.feedback}}"
`;
    const res = parseWorkflowYaml(yaml);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.workflow.name).toBe('Custom Pipeline');
    expect(res.workflow.useWorktree).toBe(true);
    expect(res.workflow.steps).toHaveLength(3);
    expect(res.workflow.steps[0]).toMatchObject({
      id: 'research',
      kind: 'agent',
      backendId: 'claude',
    });
    expect(res.workflow.steps[0]?.prompt).toBe('Inspect {{task.prompt}}\nProduce a design doc.');
    expect(res.workflow.steps[1]).toMatchObject({
      id: 'research_gate',
      kind: 'gate',
      gatePrompt: 'Approve the design doc?',
    });
    expect(res.workflow.steps[2]).toMatchObject({
      id: 'code',
      kind: 'agent',
      backendId: 'dsh',
      model: 'deepseek-reasoner',
    });

    const state = createInitialTaskWorkflowState(yaml, res.workflow);
    expect(state.currentStepIndex).toBe(0);
    expect(state.steps.every((s) => s.status === 'pending')).toBe(true);
  });

  it('rejects agent steps without prompt', () => {
    const res = parseWorkflowYaml(`
steps:
  - id: broken
    name: Broken Step
    kind: agent
`);
    expect(res.ok).toBe(false);
  });

  it('interpolates task.prompt, prev.output, steps.<id>.output, and gate.feedback', () => {
    const rendered = interpolateWorkflowPrompt(
      'Task={{task.prompt}} | Prev={{prev.output}} | Plan={{steps.plan.output}} | Note={{gate.feedback}}',
      {
        taskPrompt: 'Add OAuth',
        prevOutput: 'Done step 1',
        stepOutputs: { plan: 'Step 1 plan' },
        gateFeedback: 'Also add PKCE',
      },
    );
    expect(rendered).toBe('Task=Add OAuth | Prev=Done step 1 | Plan=Step 1 plan | Note=Also add PKCE');
  });
});
