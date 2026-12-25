// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { WorkflowRecipe } from '@harness-deck/shared';
import { Composer } from '../src/components/Composer.tsx';
import { applyHostMessage, getState, resetStoreForTests } from '../src/store.ts';
import { makeSnapshot, mockVsCodeApi } from './setup.ts';

const vscode = mockVsCodeApi();

const CUSTOM_RECIPE: WorkflowRecipe = {
  id: 'my-audit',
  name: 'my-audit',
  title: '安全审计流',
  description: 'Claude 审计后 Codex 补单测',
  mode: 'guided',
  builtin: false,
  steps: [
    {
      id: 'step-1',
      label: '安全审计',
      backendId: 'claude',
      permission: 'read-only',
    },
    {
      id: 'step-2',
      label: '补齐单测',
      backendId: 'codex',
      permission: 'workspace-write',
      after: ['step-1'],
    },
  ],
};

function applyBaseSnapshot(overrides: Parameters<typeof makeSnapshot>[0] = {}) {
  act(() => {
    applyHostMessage({
      type: 'snapshot',
      payload: makeSnapshot({
        locale: 'zh',
        backends: {
          items: [
            { id: 'dsh', name: 'DeepSeek', kind: 'dsh', available: true },
            { id: 'claude', name: 'Claude Code', kind: 'claude', available: true },
            { id: 'codex', name: 'Codex', kind: 'codex', available: true },
            { id: 'codebuddy', name: 'CodeBuddy', kind: 'acp', available: true },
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
        tabs: {
          items: [{ key: 'tab-1', sessionId: 'sess-1', title: 'Main workspace', running: false }],
          active: 'tab-1',
        },
        preferences: {
          language: 'zh',
          includeActiveEditor: true,
          showTurnChanges: true,
          orchestration: {
            enabled: true,
            permissionPolicy: 'inherit-capped',
            maxConcurrency: 4,
            recipes: [CUSTOM_RECIPE],
          },
        },
        ...overrides,
      }),
    });
  });
}

beforeEach(() => {
  vscode.reset();
  resetStoreForTests();
});

describe('Composer inline workflow orchestration', () => {
  it('shows builtin and custom workflow recipes on "/" and loads selected recipe into pipeline bar', () => {
    render(<Composer />);
    applyBaseSnapshot();

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '/', selectionStart: 1 } });

    const completion = screen.getByTestId('completion');
    expect(completion.textContent).toContain('/plan-code-review');
    expect(completion.textContent).toContain('/my-audit');
    expect(completion.textContent).toContain('流程');

    const options = screen.getAllByRole('option');
    const customOption = options.find((el) => el.textContent?.includes('/my-audit'));
    expect(customOption).toBeTruthy();

    fireEvent.mouseDown(customOption!);

    expect(textarea.value).toBe('');
    const bar = screen.getByTestId('composer-flow-bar');
    const stepsTrack = screen.getByTestId('composer-flow-steps');
    expect(bar.textContent).toContain('/my-audit');
    expect(stepsTrack.contains(screen.getByTestId('flow-step-chip-step-1'))).toBe(true);
    expect(stepsTrack.contains(screen.getByTestId('flow-step-chip-step-2'))).toBe(true);
    expect(stepsTrack.contains(screen.getByTestId('flow-add-step'))).toBe(true);
    expect(stepsTrack.contains(screen.getByTestId('flow-clear'))).toBe(false);
    expect(screen.getByTestId('flow-step-chip-step-1').textContent).toContain('安全审计');
    expect(screen.getByTestId('flow-step-chip-step-2').textContent).toContain('补齐单测');
    expect(getState().workflowDraft?.steps).toHaveLength(2);
  });

  it('parses "/flow claude > codex" shorthand on Enter into a 2-step workflow draft', () => {
    render(<Composer />);
    applyBaseSnapshot();

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '/flow claude > codex', selectionStart: 20 } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(textarea.value).toBe('');
    expect(screen.getByTestId('composer-flow-bar')).toBeTruthy();
    expect(screen.getByTestId('flow-step-chip-step-1').textContent).toContain('Claude Code');
    expect(screen.getByTestId('flow-step-chip-step-2').textContent).toContain('Codex');

    const draft = getState().workflowDraft;
    expect(draft?.steps).toHaveLength(2);
    expect(draft?.steps[0]?.backendId).toBe('claude');
    expect(draft?.steps[1]?.backendId).toBe('codex');
    expect(draft?.steps[1]?.after).toEqual(['step-1']);
  });

  it('toggles between guided and direct execution modes', () => {
    render(<Composer />);
    applyBaseSnapshot();

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '/flow claude > codex', selectionStart: 20 } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    const modeBtn = screen.getByTestId('flow-mode-toggle');
    expect(modeBtn.textContent).toContain('主控编排');
    expect(getState().workflowDraft?.mode).toBe('guided');

    fireEvent.click(modeBtn);
    expect(modeBtn.textContent).toContain('直跑 DAG');
    expect(getState().workflowDraft?.mode).toBe('direct');
  });

  it('sends guided workflow as sendMessage with <orchestration_plan> XML block', () => {
    render(<Composer />);
    applyBaseSnapshot();

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '/flow claude > codex', selectionStart: 20 } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    fireEvent.change(textarea, { target: { value: '重构认证模块', selectionStart: 6 } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    const msg = vscode.posted.find((m) => m.type === 'sendMessage');
    expect(msg).toBeTruthy();
    const text = (msg as { type: 'sendMessage'; payload: { text: string } }).payload.text;
    expect(text).toContain('<orchestration_plan mode="guided">');
    expect(text).toContain('backendId="claude"');
    expect(text).toContain('backendId="codex"');
    expect(text).toContain('after="step-1"');
    expect(text).toContain('重构认证模块');
    expect(getState().workflowDraft).toBeUndefined();
  });

  it('sends direct workflow as startSubSessionWorkflow and opens canvas right panel', () => {
    render(<Composer />);
    applyBaseSnapshot();

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '/flow claude > codex', selectionStart: 20 } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    fireEvent.click(screen.getByTestId('flow-mode-toggle'));
    fireEvent.change(textarea, { target: { value: '并行修复并验收', selectionStart: 7 } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    const msg = vscode.posted.find((m) => m.type === 'startSubSessionWorkflow');
    expect(msg).toEqual({
      type: 'startSubSessionWorkflow',
      payload: {
        goal: '并行修复并验收',
        steps: [
          { id: 'step-1', label: 'Claude Code', backendId: 'claude' },
          { id: 'step-2', label: 'Codex', backendId: 'codex', after: ['step-1'] },
        ],
        parentSessionId: 'sess-1',
        parentTabKey: 'tab-1',
      },
    });
    expect(getState().rightPanelOpen).toBe(true);
    expect(getState().rightPanelTab).toBe('canvas');
    expect(getState().workflowDraft).toBeUndefined();
  });

  it('seeds workflow draft and opens canvas from attach menu orchestrate item', () => {
    render(<Composer />);
    applyBaseSnapshot();

    fireEvent.click(screen.getByTestId('composer-attach-btn'));
    fireEvent.click(screen.getByTestId('composer-attach-menu-orchestrate'));

    expect(screen.getByTestId('composer-flow-bar')).toBeTruthy();
    expect(getState().workflowDraft?.steps.length).toBeGreaterThanOrEqual(2);
    expect(getState().rightPanelOpen).toBe(true);
    expect(getState().rightPanelTab).toBe('canvas');
  });

  it('saves a workflow recipe from WorkflowPipelineBar and posts setPreferences', () => {
    render(<Composer />);
    applyBaseSnapshot();

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '/flow claude > codex', selectionStart: 20 } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    fireEvent.click(screen.getByTestId('flow-save-recipe'));
    fireEvent.change(screen.getByTestId('flow-recipe-name-input'), {
      target: { value: 'quick-pair' },
    });
    fireEvent.change(screen.getByTestId('flow-recipe-title-input'), {
      target: { value: '快速结对' },
    });
    fireEvent.click(screen.getByTestId('flow-recipe-save-confirm'));

    const prefMsg = vscode.posted.find((m) => m.type === 'setPreferences') as
      | {
          type: 'setPreferences';
          payload: { orchestration?: { recipes?: readonly WorkflowRecipe[] } };
        }
      | undefined;
    expect(prefMsg).toBeTruthy();
    const saved = prefMsg!.payload.orchestration?.recipes?.find((r) => r.name === 'quick-pair');
    expect(saved).toMatchObject({
      name: 'quick-pair',
      title: '快速结对',
      mode: 'guided',
      builtin: false,
    });
    expect(saved?.steps).toHaveLength(2);
  });
});
