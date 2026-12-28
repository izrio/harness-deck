import { describe, expect, it } from 'vitest';
import {
  FORMATION_PRESETS,
  STANDING_ORDERS_LIMITS,
  buildFormationSteps,
  evaluateStandingOrderGuard,
  formatStandingOrdersPrompt,
  normalizeStandingOrders,
  type FormationStepSpec,
  type OrchestrationFormation,
} from '../src/orchestration/FormationPresets.ts';
import {
  applyBriefingResolutions,
  computeExecutionRounds,
  detectParallelPathConflicts,
  estimateBriefing,
  normalizeRepoPath,
  pathsOverlap,
  planBriefing,
} from '../src/orchestration/BriefingPlanner.ts';
import { topologicalSortWorkflowSteps } from '../src/orchestration/SubSessionOrchestrator.ts';

describe('FormationPresets', () => {
  const formations: OrchestrationFormation[] = ['relay', 'pincer', 'race', 'cover'];

  it('builds valid acyclic DAGs compatible with SubSessionOrchestrator for all 4 formations', () => {
    for (const formation of formations) {
      expect(FORMATION_PRESETS[formation].id).toBe(formation);
      const steps = buildFormationSteps(formation, {
        backendIds: ['claude', 'codex', 'antigravity'],
        targetPaths: ['packages/shared', 'packages/extension', 'packages/webview-ui'],
        goalHint: 'Refactor orchestration planner',
      });

      expect(steps.length).toBeGreaterThanOrEqual(3);
      expect(() => topologicalSortWorkflowSteps(steps)).not.toThrow();

      const rounds = computeExecutionRounds(steps);
      expect(rounds.cycleDetected).toBe(false);
      expect(rounds.missingDependencies).toEqual([]);
      expect(rounds.orderedStepIds.length).toBe(steps.length);
    }
  });

  it('produces expected topologies for relay, pincer, race, and cover', () => {
    const relay = buildFormationSteps('relay', {
      backendIds: ['claude', 'codex'],
      targetPaths: ['packages/shared', 'packages/extension'],
    });
    const relayRounds = computeExecutionRounds(relay);
    // scout -> relay-1 -> relay-2 -> final-review (strictly serial)
    expect(relayRounds.rounds.length).toBe(4);
    expect(relayRounds.rounds.every((r) => r.stepIds.length === 1)).toBe(true);

    const pincer = buildFormationSteps('pincer', {
      backendIds: ['claude', 'codex', 'dsh'],
      targetPaths: ['packages/shared', 'packages/extension', 'packages/webview-ui'],
    });
    const pincerRounds = computeExecutionRounds(pincer);
    // scout -> [wing-1, wing-2, wing-3] -> merge-review
    expect(pincerRounds.rounds.map((r) => r.stepIds.length)).toEqual([1, 3, 1]);
    expect(detectParallelPathConflicts(pincer, { formation: 'pincer' })).toEqual([]);

    const race = buildFormationSteps('race', {
      backendIds: ['claude', 'codex'],
      targetPaths: ['packages/extension/src/orchestration'],
      raceReadOnly: true,
    });
    const raceRounds = computeExecutionRounds(race);
    // [racer-1, racer-2] -> judge
    expect(raceRounds.rounds.map((r) => r.stepIds.length)).toEqual([2, 1]);
    expect(race.filter((s) => s.id.startsWith('racer-')).every((s) => s.permission === 'read-only')).toBe(true);
    expect(detectParallelPathConflicts(race, { formation: 'race' })).toEqual([]);

    const cover = buildFormationSteps('cover', {
      backendIds: ['claude', 'codex'],
      targetPaths: ['packages/shared', 'packages/extension'],
    });
    const coverRounds = computeExecutionRounds(cover);
    // impl-1 -> rev-1 -> impl-2 -> rev-2
    expect(coverRounds.rounds.length).toBe(4);
    expect(cover[0]?.permission).toBe('workspace-write');
    expect(cover[1]?.permission).toBe('read-only');
    expect(cover[2]?.permission).toBe('workspace-write');
    expect(cover[3]?.permission).toBe('read-only');
    // Uses distinct reviewer backend when multiple backends are available
    expect(cover[1]?.backendId).not.toBe(cover[0]?.backendId);
  });

  it('throws when backendIds is empty', () => {
    expect(() => buildFormationSteps('relay', { backendIds: [] })).toThrow(/backendId/i);
  });

  it('clamps standing orders limits and formats prompt block', () => {
    const clampedLow = normalizeStandingOrders({
      maxBudgetUsd: 0.01,
      maxDurationMinutes: 0,
      isolatedWorktreePerMember: false,
      forbidPushToMain: false,
      objectives: [' pnpm test ', 'pnpm test', ''],
    });
    expect(clampedLow.maxBudgetUsd).toBe(STANDING_ORDERS_LIMITS.minBudgetUsd);
    expect(clampedLow.maxDurationMinutes).toBe(STANDING_ORDERS_LIMITS.minDurationMinutes);
    expect(clampedLow.isolatedWorktreePerMember).toBe(false);
    expect(clampedLow.forbidPushToMain).toBe(false);
    expect(clampedLow.objectives).toEqual(['pnpm test']);

    const clampedHigh = normalizeStandingOrders({
      maxBudgetUsd: 9_999,
      maxDurationMinutes: 999,
    });
    expect(clampedHigh.maxBudgetUsd).toBe(STANDING_ORDERS_LIMITS.maxBudgetUsd);
    expect(clampedHigh.maxDurationMinutes).toBe(STANDING_ORDERS_LIMITS.maxDurationMinutes);

    const prompt = formatStandingOrdersPrompt(
      { maxBudgetUsd: 12.5, maxDurationMinutes: 45, isolatedWorktreePerMember: true, forbidPushToMain: true },
      ['pnpm typecheck', 'pnpm test'],
    );
    expect(prompt).toContain('<standing_orders>');
    expect(prompt).toContain('$12.50 USD');
    expect(prompt).toContain('45 minutes');
    expect(prompt).toContain('isolated git worktree');
    expect(prompt).toContain('`main` or `master`');
    expect(prompt).toContain('`pnpm typecheck`');
    expect(prompt).toContain('`pnpm test`');
    expect(prompt).toContain('</standing_orders>');
  });

  it('evaluates standing order budget and duration circuit-breakers', () => {
    const orders = normalizeStandingOrders({ maxBudgetUsd: 10, maxDurationMinutes: 30 });

    expect(evaluateStandingOrderGuard({ elapsedMinutes: 30, spentUsd: 10, orders })).toEqual({
      tripped: false,
    });

    const budgetTrip = evaluateStandingOrderGuard({ elapsedMinutes: 12, spentUsd: 10.5, orders });
    expect(budgetTrip.tripped).toBe(true);
    expect(budgetTrip.reason).toBe('budget-exceeded');
    expect(budgetTrip.limit).toBe(10);
    expect(budgetTrip.actual).toBe(10.5);

    const durationTrip = evaluateStandingOrderGuard({ elapsedMinutes: 31, spentUsd: 4, orders });
    expect(durationTrip.tripped).toBe(true);
    expect(durationTrip.reason).toBe('duration-exceeded');
    expect(durationTrip.limit).toBe(30);
    expect(durationTrip.actual).toBe(31);
  });
});

describe('BriefingPlanner', () => {
  it('normalizes paths and detects exact and directory containment overlaps', () => {
    expect(normalizeRepoPath('./packages\\shared//src/bridge.ts')).toBe('packages/shared/src/bridge.ts');
    expect(pathsOverlap('packages/shared', 'packages/shared/src/bridge.ts')).toBe(true);
    expect(pathsOverlap('packages/shared/src/bridge.ts', 'packages/shared')).toBe(true);
    expect(pathsOverlap('packages/shared', 'packages/shared-utils')).toBe(false);
    expect(pathsOverlap('packages/extension', 'packages/webview-ui')).toBe(false);
  });

  it('computes Kahn execution rounds and detects cycles accurately', () => {
    const cyclic: FormationStepSpec[] = [
      { id: 'a', label: 'A', backendId: 'claude', after: ['c'] },
      { id: 'b', label: 'B', backendId: 'codex', after: ['a'] },
      { id: 'c', label: 'C', backendId: 'dsh', after: ['b'] },
    ];
    const result = computeExecutionRounds(cyclic);
    expect(result.cycleDetected).toBe(true);
    expect(result.cycleStepIds).toEqual(['a', 'b', 'c']);
    expect(result.error).toMatch(/cyclic/i);

    const selfLoop = computeExecutionRounds([
      { id: 'self', label: 'Self', backendId: 'claude', after: ['self'] },
    ]);
    expect(selfLoop.cycleDetected).toBe(true);
    expect(selfLoop.cycleStepIds).toEqual(['self']);

    const missingDep = computeExecutionRounds([
      { id: 'x', label: 'X', backendId: 'claude', after: ['ghost'] },
    ]);
    expect(missingDep.cycleDetected).toBe(false);
    expect(missingDep.missingDependencies).toEqual([{ stepId: 'x', dependencyId: 'ghost' }]);
  });

  it('detects parallel explicit and containment conflicts without false positives on serial steps', () => {
    const steps: FormationStepSpec[] = [
      {
        id: 'shared-dir',
        label: 'Update shared package',
        backendId: 'claude',
        permission: 'workspace-write',
        targetPaths: ['packages/shared'],
      },
      {
        id: 'bridge-file',
        label: 'Edit bridge contract',
        backendId: 'codex',
        permission: 'workspace-write',
        targetPaths: ['packages/shared/src/bridge.ts'],
      },
      {
        id: 'serial-follow-up',
        label: 'Follow-up update',
        backendId: 'dsh',
        permission: 'workspace-write',
        after: ['shared-dir', 'bridge-file', 'hint-step'],
        targetPaths: ['packages/shared/src/bridge.ts'],
      },
      {
        id: 'hint-step',
        label: 'Touch webview store',
        backendId: 'antigravity',
        permission: 'workspace-write',
        rolePrompt: 'Update packages/shared/src/bridge.ts consumers in packages/webview-ui/src/App.tsx',
      },
    ];

    const conflicts = detectParallelPathConflicts(steps);
    const bridgeConflict = conflicts.find((c) => c.path === 'packages/shared/src/bridge.ts');
    expect(bridgeConflict).toBeDefined();
    expect(bridgeConflict!.severity).toBe('high');
    expect(bridgeConflict!.stepIds).toEqual(['bridge-file', 'hint-step', 'shared-dir']);
    // Serial follow-up depending on all prior steps must NOT be reported
    expect(conflicts.some((c) => c.stepIds.includes('serial-follow-up'))).toBe(false);

    // Partial dependency: still concurrent with hint-step, must NOT be lumped with shared-dir/bridge-file
    const partialSteps = steps.map((step) =>
      step.id === 'serial-follow-up' ? { ...step, after: ['shared-dir', 'bridge-file'] } : step,
    );
    const partialConflicts = detectParallelPathConflicts(partialSteps);
    expect(partialConflicts.map((c) => c.stepIds)).toContainEqual([
      'bridge-file',
      'hint-step',
      'shared-dir',
    ]);
    expect(partialConflicts.map((c) => c.stepIds)).toContainEqual(['hint-step', 'serial-follow-up']);
  });

  it('flags writable race racers with isolate-worktree suggestion', () => {
    const writableRace = buildFormationSteps('race', {
      backendIds: ['claude', 'codex'],
      targetPaths: ['packages/extension/src/orchestration/BriefingPlanner.ts'],
      raceReadOnly: false,
    });
    const conflicts = detectParallelPathConflicts(writableRace, { formation: 'race' });
    expect(conflicts.length).toBe(1);
    expect(conflicts[0]?.suggestion).toBe('isolate-worktree');
    expect(conflicts[0]?.severity).toBe('high');
  });

  it('does not flag false conflicts for read-only parallel steps', () => {
    const readers: FormationStepSpec[] = [
      {
        id: 'r1',
        label: 'Reader 1',
        backendId: 'claude',
        permission: 'read-only',
        targetPaths: ['packages/shared/src/bridge.ts'],
      },
      {
        id: 'r2',
        label: 'Reader 2',
        backendId: 'codex',
        permission: 'read-only',
        targetPaths: ['packages/shared/src/bridge.ts'],
      },
    ];
    expect(detectParallelPathConflicts(readers)).toEqual([]);
  });

  it('resolves conflicts by assigning an owner or automatically serializing steps', () => {
    const steps: FormationStepSpec[] = [
      {
        id: 'a',
        label: 'Step A',
        backendId: 'claude',
        permission: 'workspace-write',
        targetPaths: ['packages/shared/src/bridge.ts', 'packages/extension'],
      },
      {
        id: 'b',
        label: 'Step B',
        backendId: 'codex',
        permission: 'workspace-write',
        targetPaths: ['packages/shared/src/bridge.ts', 'packages/webview-ui'],
      },
    ];

    const ownerResolved = applyBriefingResolutions(steps, [
      {
        type: 'assign-owner',
        path: 'packages/shared/src/bridge.ts',
        stepIds: ['a', 'b'],
        ownerStepId: 'a',
      },
    ]);
    expect(ownerResolved[0]?.targetPaths).toContain('packages/shared/src/bridge.ts');
    expect(ownerResolved[1]?.targetPaths).not.toContain('packages/shared/src/bridge.ts');
    expect(ownerResolved[1]?.targetPaths).toEqual(['packages/webview-ui']);
    expect(detectParallelPathConflicts(ownerResolved)).toEqual([]);

    const serialized = applyBriefingResolutions(steps, [
      {
        type: 'serialize',
        path: 'packages/shared/src/bridge.ts',
        stepIds: ['a', 'b'],
        orderedStepIds: ['b', 'a'],
      },
    ]);
    const serializedA = serialized.find((s) => s.id === 'a');
    expect(serializedA?.after).toEqual(['b']);
    expect(computeExecutionRounds(serialized).rounds.map((r) => r.stepIds)).toEqual([['b'], ['a']]);
    expect(detectParallelPathConflicts(serialized)).toEqual([]);
  });

  it('estimates duration/cost and emits warnings when exceeding standing orders', () => {
    const heavySteps: FormationStepSpec[] = Array.from({ length: 5 }, (_, i) => ({
      id: `s-${i + 1}`,
      label: `Stage ${i + 1}`,
      backendId: 'claude',
      model: 'claude-opus-4',
      permission: 'workspace-write' as const,
      ...(i > 0 ? { after: [`s-${i}`] } : {}),
    }));

    const estimate = estimateBriefing({
      steps: heavySteps,
      standingOrders: {
        maxBudgetUsd: 5,
        maxDurationMinutes: 20,
      },
    });
    expect(estimate.roundCount).toBe(5);
    expect(estimate.stepCount).toBe(5);
    expect(estimate.estimatedMinutesRange).toEqual([20, 40]);
    expect(estimate.estimatedCostRangeUsd.max).toBeGreaterThan(5);
    expect(estimate.warnings.some((w) => w.code === 'duration-budget-risk')).toBe(true);
    expect(estimate.warnings.some((w) => w.code === 'cost-budget-risk')).toBe(true);
  });

  it('builds a full briefing plan with annotated conflicts and resolved steps', () => {
    const steps: FormationStepSpec[] = [
      {
        id: 'w1',
        label: 'Wing 1',
        backendId: 'claude',
        permission: 'workspace-write',
        targetPaths: ['packages/shared/src/bridge.ts'],
      },
      {
        id: 'w2',
        label: 'Wing 2',
        backendId: 'codex',
        permission: 'workspace-write',
        targetPaths: ['packages/shared'],
      },
    ];

    const plan = planBriefing({
      goal: 'Update bridge types',
      formation: 'pincer',
      steps,
      standingOrders: {
        maxBudgetUsd: 15,
        maxDurationMinutes: 45,
        objectives: ['pnpm typecheck', 'pnpm test'],
      },
      conflictResolutions: [
        {
          type: 'assign-owner',
          path: 'packages/shared/src/bridge.ts',
          stepIds: ['w1', 'w2'],
          ownerStepId: 'w1',
        },
      ],
    });

    expect(plan.cycleDetected).toBe(false);
    expect(plan.conflicts[0]?.resolvedOwnerStepId).toBe('w1');
    expect(plan.unresolvedConflicts).toEqual([]);
    expect(plan.standingOrdersPrompt).toContain('`pnpm typecheck`');
    expect(plan.estimate.warnings.filter((w) => w.code === 'path-conflict')).toEqual([]);
  });
});
