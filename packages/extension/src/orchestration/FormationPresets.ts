/**
 * 多智能体编排阵型预设与常驻红线规则（FormationPresets）：
 *
 * - 提供 4 种结构化协作阵型：`relay`（串行接力）、`pincer`（分域并行钳击）、
 *   `race`（同题赛马择优）、`cover`（一步一审高保真）；
 * - 提供 `StandingOrders` 常驻红线定义、Prompt 格式化与运行时预算/时长熔断判定；
 * - 所有函数均为纯函数，生成结果直接兼容 `WorkflowStepSpec`。
 */
import type { WorkflowStepSpec } from '@harness-deck/shared';

export type OrchestrationFormation = 'relay' | 'pincer' | 'race' | 'cover';

export interface FormationStepSpec extends WorkflowStepSpec {
  /** 预计触达的文件或目录路径（供战前 Briefing 冲突预检使用）。 */
  readonly targetPaths?: readonly string[];
}

export interface StandingOrders {
  /** 预算上限（美元，默认 10，范围 0.5–500）。 */
  readonly maxBudgetUsd?: number;
  /** 单次行动总时长熔断上限（分钟，默认 30，范围 1–240）。 */
  readonly maxDurationMinutes?: number;
  /** 是否强制每个成员使用独立工作区 / git worktree（默认 true）。 */
  readonly isolatedWorktreePerMember: boolean;
  /** 是否严禁直接 push main / master（默认 true）。 */
  readonly forbidPushToMain: boolean;
  /** 验收命令清单，例如 `['pnpm typecheck', 'pnpm test']`。 */
  readonly objectives: readonly string[];
}

export const STANDING_ORDERS_LIMITS = {
  minBudgetUsd: 0.5,
  maxBudgetUsd: 500,
  defaultBudgetUsd: 10,
  minDurationMinutes: 1,
  maxDurationMinutes: 240,
  defaultDurationMinutes: 30,
} as const;

export const DEFAULT_STANDING_ORDERS: StandingOrders = {
  maxBudgetUsd: STANDING_ORDERS_LIMITS.defaultBudgetUsd,
  maxDurationMinutes: STANDING_ORDERS_LIMITS.defaultDurationMinutes,
  isolatedWorktreePerMember: true,
  forbidPushToMain: true,
  objectives: [],
};

export interface FormationPresetMeta {
  readonly id: OrchestrationFormation;
  readonly label: string;
  readonly summary: string;
  readonly bestFor: string;
  readonly recommendedWorktree: boolean;
}

export const FORMATION_PRESETS: Readonly<Record<OrchestrationFormation, FormationPresetMeta>> = {
  relay: {
    id: 'relay',
    label: '串行接力',
    summary: '侦察规划 → 工程师逐步串行交接 → 终审验证',
    bestFor: '强前后依赖、需要逐步落盘传递上下文的任务',
    recommendedWorktree: false,
  },
  pincer: {
    id: 'pincer',
    label: '分域并行钳击',
    summary: '侦察拆分子域 → 多工程师按模块并行修改 → 统一审查合流',
    bestFor: '边界清晰、可按目录/模块拆分的大型任务',
    recommendedWorktree: true,
  },
  race: {
    id: 'race',
    label: '同题赛马择优',
    summary: '多工程师/底层并行攻关同一难题 → 评审官横向打分择优',
    bestFor: '架构选型、疑难根因定位等无标准答案的任务',
    recommendedWorktree: true,
  },
  cover: {
    id: 'cover',
    label: '一步一审高保真',
    summary: '每个增量实施阶段紧跟独立 Reviewer 核验，环环相扣',
    bestFor: '安全边界、核心协议、高风险重构改动',
    recommendedWorktree: false,
  },
};

export interface BuildFormationStepsOptions {
  /** 可用底层 ID 列表（按顺序分配，不能为空）。 */
  readonly backendIds: readonly string[];
  /** 预计触达的目录或文件路径列表（按阵型语义拆分子任务或共用）。 */
  readonly targetPaths?: readonly string[];
  /** 可选实施/赛马成员数或阶段数（会被限制在安全范围内）。 */
  readonly memberCount?: number;
  /** `race` 阵型是否让选手仅提交只读提案（默认 true；false 为可写并配合独立 worktree）。 */
  readonly raceReadOnly?: boolean;
  /** 按底层 ID 指定默认模型（可选）。 */
  readonly modelByBackend?: Readonly<Record<string, string>>;
  /** 侦察/规划角色偏好的底层 ID（可选）。 */
  readonly scoutBackendId?: string;
  /** 审查/评审角色偏好的底层 ID（可选）。 */
  readonly reviewerBackendId?: string;
  /** 可选任务目标简述（嵌入角色说明）。 */
  readonly goalHint?: string;
}

export interface StandingOrderGuardInput {
  readonly elapsedMinutes: number;
  readonly spentUsd: number;
  readonly orders: StandingOrders;
}

export type StandingOrderTripReason = 'budget-exceeded' | 'duration-exceeded';

export interface StandingOrderGuardResult {
  readonly tripped: boolean;
  readonly reason?: StandingOrderTripReason;
  readonly limit?: number;
  readonly actual?: number;
  readonly message?: string;
}

const MAX_RELAY_STAGES = 6;
const MAX_PINCER_WINGS = 6;
const MAX_RACE_RACERS = 6;
const MAX_COVER_STAGES = 4;

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function normalizeStringList(items: readonly string[] | undefined): string[] {
  if (!items || items.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const clean = raw.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function normalizeBackendIds(backendIds: readonly string[]): string[] {
  const cleaned = normalizeStringList(backendIds);
  if (cleaned.length === 0) {
    throw new Error('At least one backendId is required to build formation steps');
  }
  return cleaned;
}

function pickBackend(backendIds: readonly string[], index: number, preferred?: string): string {
  const cleanPreferred = preferred?.trim();
  if (cleanPreferred) return cleanPreferred;
  return backendIds[index % backendIds.length]!;
}

function modelField(
  backendId: string,
  modelByBackend?: Readonly<Record<string, string>>,
): { readonly model?: string } {
  const model = modelByBackend?.[backendId]?.trim();
  return model ? { model } : {};
}

function targetPathsField(paths: readonly string[]): { readonly targetPaths?: readonly string[] } {
  return paths.length > 0 ? { targetPaths: paths } : {};
}

function goalSuffix(goalHint?: string): string {
  const clean = goalHint?.trim();
  return clean ? ` Focus on: ${clean}` : '';
}

function normalizeTargetPaths(paths: readonly string[] | undefined): string[] {
  if (!paths || paths.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of paths) {
    const clean = raw
      .trim()
      .replace(/\\/gu, '/')
      .replace(/^\.\//u, '')
      .replace(/^\/+/u, '')
      .replace(/\/+$/u, '')
      .replace(/\/+/gu, '/');
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function buildRelaySteps(
  backendIds: readonly string[],
  targetPaths: readonly string[],
  options: BuildFormationStepsOptions,
): FormationStepSpec[] {
  const stageCount = clampNumber(
    options.memberCount ?? (targetPaths.length > 0 ? targetPaths.length : Math.max(2, Math.min(3, backendIds.length))),
    1,
    MAX_RELAY_STAGES,
  );
  const scoutBackend = pickBackend(backendIds, 0, options.scoutBackendId);
  const steps: FormationStepSpec[] = [
    {
      id: 'scout',
      label: 'Scout & Plan',
      backendId: scoutBackend,
      ...modelField(scoutBackend, options.modelByBackend),
      permission: 'read-only',
      rolePrompt: `Analyze the task, map exact file boundaries, and hand off an ordered implementation plan.${goalSuffix(options.goalHint)}`,
      ...targetPathsField(targetPaths),
    },
  ];

  let prevId = 'scout';
  for (let i = 0; i < stageCount; i += 1) {
    const stepId = `relay-${i + 1}`;
    const backendId = pickBackend(backendIds, i);
    const assignedPath = targetPaths[i];
    const scopePaths = assignedPath ? [assignedPath] : targetPaths;
    const scopeNote = assignedPath
      ? `Primary scope: ${assignedPath}.`
      : `Continue stage ${i + 1}/${stageCount} from the previous handoff.`;
    steps.push({
      id: stepId,
      label: assignedPath ? `Relay ${i + 1}: ${assignedPath}` : `Relay Engineer ${i + 1}`,
      backendId,
      ...modelField(backendId, options.modelByBackend),
      permission: 'workspace-write',
      after: [prevId],
      rolePrompt: `Implement stage ${i + 1} cleanly based on upstream handoff notes. ${scopeNote} Leave concrete diff notes for the next step.${goalSuffix(options.goalHint)}`,
      ...targetPathsField(scopePaths),
    });
    prevId = stepId;
  }

  const reviewBackend = pickBackend(
    backendIds,
    backendIds.length > 1 ? backendIds.length - 1 : 0,
    options.reviewerBackendId,
  );
  steps.push({
    id: 'final-review',
    label: 'Final Review',
    backendId: reviewBackend,
    ...modelField(reviewBackend, options.modelByBackend),
    permission: 'read-only',
    after: [prevId],
    rolePrompt: `Audit the full relay diff, verify edge cases and acceptance objectives, and report remaining risks.${goalSuffix(options.goalHint)}`,
    ...targetPathsField(targetPaths),
  });

  return steps;
}

function buildPincerSteps(
  backendIds: readonly string[],
  targetPaths: readonly string[],
  options: BuildFormationStepsOptions,
): FormationStepSpec[] {
  const defaultWings =
    targetPaths.length >= 2 ? targetPaths.length : Math.max(2, Math.min(4, backendIds.length));
  const wingCount = clampNumber(options.memberCount ?? defaultWings, 2, MAX_PINCER_WINGS);
  const scoutBackend = pickBackend(backendIds, 0, options.scoutBackendId);

  const steps: FormationStepSpec[] = [
    {
      id: 'scout',
      label: 'Scout & Partition',
      backendId: scoutBackend,
      ...modelField(scoutBackend, options.modelByBackend),
      permission: 'read-only',
      rolePrompt: `Identify non-overlapping module boundaries, shared contracts, and handoff interfaces for parallel wings.${goalSuffix(options.goalHint)}`,
      ...targetPathsField(targetPaths),
    },
  ];

  const wingIds: string[] = [];
  for (let i = 0; i < wingCount; i += 1) {
    const stepId = `wing-${i + 1}`;
    wingIds.push(stepId);
    const backendId = pickBackend(backendIds, i);
    const assignedPath = targetPaths[i];
    const scopePaths = assignedPath ? [assignedPath] : [];
    const scopeNote = assignedPath
      ? `Own only ${assignedPath}; do not edit sibling wing directories.`
      : `Stay strictly within the shard assigned by the scout plan (wing ${i + 1}/${wingCount}).`;
    steps.push({
      id: stepId,
      label: assignedPath ? `Wing ${i + 1}: ${assignedPath}` : `Wing Engineer ${i + 1}`,
      backendId,
      ...modelField(backendId, options.modelByBackend),
      permission: 'workspace-write',
      after: ['scout'],
      rolePrompt: `Execute parallel wing ${i + 1}. ${scopeNote} Report changed files and contract assumptions.${goalSuffix(options.goalHint)}`,
      ...targetPathsField(scopePaths),
    });
  }

  const reviewBackend = pickBackend(
    backendIds,
    backendIds.length > 1 ? backendIds.length - 1 : 0,
    options.reviewerBackendId,
  );
  steps.push({
    id: 'merge-review',
    label: 'Merge & Review',
    backendId: reviewBackend,
    ...modelField(reviewBackend, options.modelByBackend),
    permission: 'read-only',
    after: wingIds,
    rolePrompt: `Inspect outputs from all parallel wings, check cross-module contract consistency, flag merge conflicts, and verify objectives.${goalSuffix(options.goalHint)}`,
    ...targetPathsField(targetPaths),
  });

  return steps;
}

function buildRaceSteps(
  backendIds: readonly string[],
  targetPaths: readonly string[],
  options: BuildFormationStepsOptions,
): FormationStepSpec[] {
  const defaultRacers = Math.max(2, Math.min(4, backendIds.length));
  const racerCount = clampNumber(options.memberCount ?? defaultRacers, 2, MAX_RACE_RACERS);
  const readOnly = options.raceReadOnly !== false;
  const steps: FormationStepSpec[] = [];
  const racerIds: string[] = [];

  for (let i = 0; i < racerCount; i += 1) {
    const stepId = `racer-${i + 1}`;
    racerIds.push(stepId);
    const backendId = pickBackend(backendIds, i);
    const modeNote = readOnly
      ? 'Produce a concrete read-only proposal with exact patch plan, trade-offs, and test strategy.'
      : 'Implement your candidate solution inside an isolated worktree without affecting other racers.';
    steps.push({
      id: stepId,
      label: `Racer ${i + 1} (${backendId})`,
      backendId,
      ...modelField(backendId, options.modelByBackend),
      permission: readOnly ? 'read-only' : 'workspace-write',
      rolePrompt: `Independently solve the same problem as candidate ${i + 1}/${racerCount}. ${modeNote}${goalSuffix(options.goalHint)}`,
      ...targetPathsField(targetPaths),
    });
  }

  const judgeBackend = pickBackend(
    backendIds,
    backendIds.length > 1 ? backendIds.length - 1 : 0,
    options.reviewerBackendId,
  );
  steps.push({
    id: 'judge',
    label: 'Judge & Select Winner',
    backendId: judgeBackend,
    ...modelField(judgeBackend, options.modelByBackend),
    permission: 'read-only',
    after: racerIds,
    rolePrompt: `Compare all candidate solutions side-by-side. Score correctness, minimality, risk, and testability, then recommend the winning approach.${goalSuffix(options.goalHint)}`,
    ...targetPathsField(targetPaths),
  });

  return steps;
}

function buildCoverSteps(
  backendIds: readonly string[],
  targetPaths: readonly string[],
  options: BuildFormationStepsOptions,
): FormationStepSpec[] {
  const defaultStages = targetPaths.length > 0 ? targetPaths.length : 2;
  const stageCount = clampNumber(options.memberCount ?? defaultStages, 1, MAX_COVER_STAGES);
  const steps: FormationStepSpec[] = [];
  let prevId: string | undefined;

  for (let i = 0; i < stageCount; i += 1) {
    const implId = `stage-${i + 1}-impl`;
    const reviewId = `stage-${i + 1}-review`;
    const implBackend = pickBackend(backendIds, i);
    const reviewBackend = pickBackend(
      backendIds,
      backendIds.length > 1 ? (i + 1) % backendIds.length : i,
      options.reviewerBackendId,
    );
    const assignedPath = targetPaths[i];
    const scopePaths = assignedPath ? [assignedPath] : targetPaths;
    const scopeNote = assignedPath
      ? `Target scope for stage ${i + 1}: ${assignedPath}.`
      : `Deliver incremental stage ${i + 1}/${stageCount} with minimal blast radius.`;

    steps.push({
      id: implId,
      label: assignedPath ? `Stage ${i + 1} Implement: ${assignedPath}` : `Stage ${i + 1} Implement`,
      backendId: implBackend,
      ...modelField(implBackend, options.modelByBackend),
      permission: 'workspace-write',
      ...(prevId ? { after: [prevId] } : {}),
      rolePrompt: `Implement only stage ${i + 1}. ${scopeNote} Keep changes small and verifiable before handing to the stage reviewer.${goalSuffix(options.goalHint)}`,
      ...targetPathsField(scopePaths),
    });

    steps.push({
      id: reviewId,
      label: assignedPath ? `Stage ${i + 1} Review: ${assignedPath}` : `Stage ${i + 1} Review`,
      backendId: reviewBackend,
      ...modelField(reviewBackend, options.modelByBackend),
      permission: 'read-only',
      after: [implId],
      rolePrompt: `Independently verify stage ${i + 1} against regressions, boundary conditions, and acceptance objectives before the next stage proceeds.${goalSuffix(options.goalHint)}`,
      ...targetPathsField(scopePaths),
    });

    prevId = reviewId;
  }

  return steps;
}

/** 根据阵型与可用底层/目标路径生成标准 `WorkflowStepSpec[]`（无环 DAG）。 */
export function buildFormationSteps(
  formation: OrchestrationFormation,
  options: BuildFormationStepsOptions,
): FormationStepSpec[] {
  const backendIds = normalizeBackendIds(options.backendIds);
  const targetPaths = normalizeTargetPaths(options.targetPaths);

  switch (formation) {
    case 'relay':
      return buildRelaySteps(backendIds, targetPaths, options);
    case 'pincer':
      return buildPincerSteps(backendIds, targetPaths, options);
    case 'race':
      return buildRaceSteps(backendIds, targetPaths, options);
    case 'cover':
      return buildCoverSteps(backendIds, targetPaths, options);
  }
}

/** 归一化并夹紧 Standing Orders 数值范围。 */
export function normalizeStandingOrders(input?: Partial<StandingOrders>): StandingOrders {
  const rawBudget = input?.maxBudgetUsd;
  const maxBudgetUsd =
    typeof rawBudget === 'number' && Number.isFinite(rawBudget)
      ? clampNumber(rawBudget, STANDING_ORDERS_LIMITS.minBudgetUsd, STANDING_ORDERS_LIMITS.maxBudgetUsd)
      : STANDING_ORDERS_LIMITS.defaultBudgetUsd;

  const rawDuration = input?.maxDurationMinutes;
  const maxDurationMinutes =
    typeof rawDuration === 'number' && Number.isFinite(rawDuration)
      ? clampNumber(
          rawDuration,
          STANDING_ORDERS_LIMITS.minDurationMinutes,
          STANDING_ORDERS_LIMITS.maxDurationMinutes,
        )
      : STANDING_ORDERS_LIMITS.defaultDurationMinutes;

  return {
    maxBudgetUsd,
    maxDurationMinutes,
    isolatedWorktreePerMember: input?.isolatedWorktreePerMember ?? true,
    forbidPushToMain: input?.forbidPushToMain ?? true,
    objectives: normalizeStringList(input?.objectives),
  };
}

/** 将 Standing Orders 与验收命令格式化为可直接注入成员/主控 Prompt 的约束块。 */
export function formatStandingOrdersPrompt(
  orders: Partial<StandingOrders>,
  objectives?: readonly string[],
): string {
  const normalized = normalizeStandingOrders(orders);
  const mergedObjectives = normalizeStringList([...normalized.objectives, ...(objectives ?? [])]);

  const lines: string[] = [
    '<standing_orders>',
    `- Budget ceiling: $${normalized.maxBudgetUsd!.toFixed(2)} USD`,
    `- Duration circuit-breaker: ${normalized.maxDurationMinutes} minutes`,
    normalized.isolatedWorktreePerMember
      ? '- Workspace isolation: REQUIRED — each writing member must stay in its own isolated git worktree.'
      : '- Workspace isolation: disabled — strictly avoid editing overlapping paths concurrently.',
    normalized.forbidPushToMain
      ? '- Git guard: FORBIDDEN — never push directly to `main` or `master`.'
      : '- Git guard: direct push policy delegated to the caller.',
  ];

  if (mergedObjectives.length > 0) {
    lines.push('- Acceptance objectives:');
    for (const cmd of mergedObjectives) {
      lines.push(`  - \`${cmd}\``);
    }
  } else {
    lines.push('- Acceptance objectives: none specified.');
  }

  lines.push('</standing_orders>');
  return lines.join('\n');
}

/**
 * 运行时常驻红线熔断判定：
 * - 任一预算或时长严格超出上限（`>`）时返回 `tripped: true` 及对应原因/阈值/当前值。
 */
export function evaluateStandingOrderGuard(input: StandingOrderGuardInput): StandingOrderGuardResult {
  const orders = normalizeStandingOrders(input.orders);
  const spentUsd = Number.isFinite(input.spentUsd) ? Math.max(0, input.spentUsd) : 0;
  const elapsedMinutes = Number.isFinite(input.elapsedMinutes) ? Math.max(0, input.elapsedMinutes) : 0;
  const budgetLimit = orders.maxBudgetUsd!;
  const durationLimit = orders.maxDurationMinutes!;

  if (spentUsd > budgetLimit) {
    return {
      tripped: true,
      reason: 'budget-exceeded',
      limit: budgetLimit,
      actual: spentUsd,
      message: `Standing order tripped: spent $${spentUsd.toFixed(2)} exceeds budget ceiling $${budgetLimit.toFixed(2)}.`,
    };
  }

  if (elapsedMinutes > durationLimit) {
    return {
      tripped: true,
      reason: 'duration-exceeded',
      limit: durationLimit,
      actual: elapsedMinutes,
      message: `Standing order tripped: elapsed ${elapsedMinutes.toFixed(1)}m exceeds duration ceiling ${durationLimit}m.`,
    };
  }

  return { tripped: false };
}
