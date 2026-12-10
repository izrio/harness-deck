import { describe, expect, it } from 'vitest';
import type { Item, TurnView } from '@harness-deck/shared';
import { buildContextHandoffPrompt } from '../src/vm/handoff.ts';

describe('buildContextHandoffPrompt', () => {
  const items: Item[] = [
    { kind: 'user', id: 'u1', text: 'Plan the auth refactor' },
    { kind: 'assistant', id: 'a1', markdown: 'We should split token storage and OAuth discovery.', streaming: false },
    { kind: 'user', id: 'u2', text: 'Implement step 1' },
    { kind: 'assistant', id: 'a2', markdown: 'Implemented OAuth discovery in mcpOAuth.ts.', streaming: false },
    { kind: 'user', id: 'u3', text: 'Unrelated turn 3' },
  ];

  const turns: TurnView[] = [
    { id: 't1', seq: 1, status: 'completed', authoredPaths: ['docs/plan.md'] },
    { id: 't2', seq: 2, status: 'completed', authoredPaths: ['src/mcpOAuth.ts', 'docs/plan.md'] },
    { id: 't3', seq: 3, status: 'completed', authoredPaths: ['src/other.ts'] },
  ];

  it('builds cross-backend handoff with deduplicated authoredPaths up to cutoff and custom note', () => {
    const res = buildContextHandoffPrompt({
      items,
      turns,
      cutoffTurns: 2,
      sourceBackendName: 'Claude Code',
      targetBackendName: 'DeepSeek',
      workspacePath: '/repo/halo',
      note: 'Review edge cases and write tests.',
      isCrossBackend: true,
    });

    expect(res.includedTurns).toBe(2);
    expect(res.authoredPaths).toEqual(['docs/plan.md', 'src/mcpOAuth.ts']);
    expect(res.prompt).toContain('[Context Handoff · Turns 1–2]');
    expect(res.prompt).toContain('Source Agent: Claude Code → Target Agent: DeepSeek');
    expect(res.prompt).toContain('Workspace: /repo/halo');
    expect(res.prompt).toContain('- src/mcpOAuth.ts');
    expect(res.prompt).not.toContain('src/other.ts');
    expect(res.prompt).not.toContain('Unrelated turn 3');
    expect(res.prompt).toContain('Review edge cases and write tests.');
  });

  it('keeps concise fork header when same-backend without note', () => {
    const res = buildContextHandoffPrompt({
      items,
      turns,
      cutoffTurns: 1,
      isCrossBackend: false,
    });

    expect(res.includedTurns).toBe(1);
    expect(res.prompt).toContain('[Forked conversation context up to turn 1]');
    expect(res.prompt).toContain('acknowledge the forked context');
  });
});
