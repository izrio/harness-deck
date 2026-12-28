/**
 * 战前简报与文件冲突预检器（BriefingPlanner）：
 *
 * - 使用 Kahn 拓扑排序将 DAG 分解为并行执行轮次并检测环路；
 * - 对同一并发可执行窗口（无传递 `after` 依赖）的写入步骤做路径与目录包含冲突预检；
 * - 支持通过 `applyBriefingResolutions` 将冲突按 owner 归属或自动插入串行依赖来消解；
 * - 基于关键路径轮次、步骤数与模型档位给出保守的耗时/成本粗估与红线告警。
 *
 * 所有扫描均严格有界，绝不阻塞事件循环。
 */
import {
  formatStandingOrdersPrompt,
  normalizeStandingOrders,
  type FormationStepSpec,
  type OrchestrationFormation,
  type StandingOrders,
} from './FormationPresets.ts';

const MAX_BRIEFING_STEPS = 128;
const MAX_TEXT_SCAN_CHARS = 8_000;
const MAX_PATHS_PER_STEP = 64;
const MAX_REPO_FILES_SCAN = 2_000;

export type ConflictSeverity = 'high' | 'medium';
export type ConflictSuggestion = 'serialize' | 'isolate-worktree' | 'assign-owner';

export interface BriefingConflict {
  readonly path: string;
  readonly stepIds: readonly string[];
  readonly severity: ConflictSeverity;
  readonly suggestion: ConflictSuggestion;
  readonly resolvedOwnerStepId?: string;
}

export type BriefingConflictResolution =
  | {
      readonly type: 'assign-owner';
      readonly path: string;
      readonly stepIds: readonly string[];
      readonly ownerStepId: string;
    }
  | {
      readonly type: 'serialize';
      readonly path: string;
      readonly stepIds: readonly string[];
      /** 可选显式执行顺序；未提供时按输入 `steps` 中的出现顺序串行化。 */
      readonly orderedStepIds?: readonly string[];
    }
  | {
      readonly type: 'isolate-worktree';
      readonly path: string;
      readonly stepIds: readonly string[];
    };

export interface ExecutionRound {
  /** 1-based 拓扑轮次。 */
  readonly round: number;
  readonly stepIds: readonly string[];
}

export interface MissingDependency {
  readonly stepId: string;
  readonly dependencyId: string;
}

export interface ExecutionRoundsResult {
  readonly cycleDetected: boolean;
  readonly rounds: readonly ExecutionRound[];
  readonly cycleStepIds: readonly string[];
  readonly orderedStepIds: readonly string[];
  readonly missingDependencies: readonly MissingDependency[];
  readonly error?: string;
}

export type BriefingWarningCode =
  | 'dag-cycle'
  | 'missing-dependency'
  | 'path-conflict'
  | 'duration-budget-risk'
  | 'cost-budget-risk'
  | 'shared-worktree-risk';

export interface BriefingWarning {
  readonly code: BriefingWarningCode;
  readonly severity: 'warn' | 'error';
  readonly message: string;
}

export interface BriefingEstimate {
  readonly roundCount: number;
  readonly stepCount: number;
  readonly estimatedMinutes: number;
  readonly estimatedMinutesRange: readonly [number, number];
  readonly estimatedCostRangeUsd: { readonly min: number; readonly max: number };
  readonly warnings: readonly BriefingWarning[];
}

export interface DetectConflictsOptions {
  readonly formation?: OrchestrationFormation;
  readonly standingOrders?: Partial<StandingOrders>;
  readonly repoFiles?: readonly string[];
  readonly keywordPaths?: Readonly<Record<string, readonly string[]>>;
}

export interface BriefingPlanInput {
  readonly goal: string;
  readonly steps: readonly FormationStepSpec[];
  readonly formation?: OrchestrationFormation;
  readonly standingOrders?: Partial<StandingOrders>;
  readonly repoFiles?: readonly string[];
  readonly keywordPaths?: Readonly<Record<string, readonly string[]>>;
  readonly conflictResolutions?: readonly BriefingConflictResolution[];
}

export interface BriefingPlan {
  readonly goal: string;
  readonly formation?: OrchestrationFormation;
  readonly standingOrders: StandingOrders;
  readonly standingOrdersPrompt: string;
  readonly rounds: readonly ExecutionRound[];
  readonly cycleDetected: boolean;
  readonly cycleStepIds: readonly string[];
  readonly missingDependencies: readonly MissingDependency[];
  readonly conflicts: readonly BriefingConflict[];
  readonly unresolvedConflicts: readonly BriefingConflict[];
  readonly resolvedSteps: readonly FormationStepSpec[];
  readonly estimate: BriefingEstimate;
  readonly error?: string;
}

/** 归一化仓库相对路径（统一 POSIX 分隔符，去除首尾 `./`、`/` 与重复斜杠）。 */
export function normalizeRepoPath(raw: string): string {
  const clean = raw
    .trim()
    .replace(/\\/gu, '/')
    .replace(/^[a-zA-Z]:\//u, '')
    .replace(/^\.\//u, '')
    .replace(/^\/+/u, '')
    .replace(/\/+$/u, '')
    .replace(/\/+/gu, '/');
  if (!clean) return '';

  const segments: string[] = [];
  for (const part of clean.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (segments.length > 0) segments.pop();
      continue;
    }
    segments.push(part);
  }
  return segments.join('/');
}

/**
 * 判断两个归一化路径是否重叠（完全相等或存在目录包含关系）。
 * 例如 `packages/shared` 与 `packages/shared/src/bridge.ts` 视为重叠。
 */
export function pathsOverlap(pathA: string, pathB: string): boolean {
  const a = normalizeRepoPath(pathA);
  const b = normalizeRepoPath(pathB);
  if (!a || !b) return false;
  if (a === b) return true;
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function moreSpecificPath(pathA: string, pathB: string): string {
  const a = normalizeRepoPath(pathA);
  const b = normalizeRepoPath(pathB);
  if (!a) return b;
  if (!b) return a;
  if (a === b) return a;
  if (a.startsWith(`${b}/`)) return a;
  if (b.startsWith(`${a}/`)) return b;
  return a.length >= b.length ? a : b;
}

const PATH_TOKEN_REGEX =
  /(?:^|[\s`"'(,;:])((?:\.?\.?\/)?[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+\/?|[A-Za-z0-9._-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|css|html|yml|yaml|kt|kts|java|py|go|rs|sh))/gu;

interface ExtractedPathHint {
  readonly path: string;
  readonly explicit: boolean;
}

function extractPathHints(
  step: FormationStepSpec,
  repoFiles?: readonly string[],
  keywordPaths?: Readonly<Record<string, readonly string[]>>,
): ExtractedPathHint[] {
  const hints = new Map<string, boolean>();
  const record = (raw: string, explicit: boolean) => {
    const normalized = normalizeRepoPath(raw);
    if (!normalized) return;
    if (hints.size >= MAX_PATHS_PER_STEP && !hints.has(normalized)) return;
    const prev = hints.get(normalized);
    hints.set(normalized, Boolean(prev || explicit));
  };

  for (const explicitPath of step.targetPaths ?? []) {
    record(explicitPath, true);
  }

  const combinedText = `${step.label}\n${step.rolePrompt ?? ''}`.slice(0, MAX_TEXT_SCAN_CHARS);

  PATH_TOKEN_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PATH_TOKEN_REGEX.exec(combinedText)) !== null) {
    const rawToken = match[1];
    if (!rawToken) continue;
    // 排除 URL 片段与常见无意义版本/缩写
    const preceding = combinedText.slice(Math.max(0, match.index - 8), match.index + 1);
    if (/https?:\/?$/iu.test(preceding)) continue;
    if (/^\d+\.\d+/u.test(rawToken)) continue;
    record(rawToken, false);
    if (hints.size >= MAX_PATHS_PER_STEP) break;
  }

  if (keywordPaths) {
    const lowerText = combinedText.toLowerCase();
    for (const [keyword, mappedPaths] of Object.entries(keywordPaths)) {
      const cleanKw = keyword.trim().toLowerCase();
      if (!cleanKw || !lowerText.includes(cleanKw)) continue;
      for (const mapped of mappedPaths) {
        record(mapped, false);
        if (hints.size >= MAX_PATHS_PER_STEP) break;
      }
      if (hints.size >= MAX_PATHS_PER_STEP) break;
    }
  }

  if (repoFiles && repoFiles.length > 0 && hints.size < MAX_PATHS_PER_STEP) {
    const lowerText = combinedText.toLowerCase();
    const limit = Math.min(repoFiles.length, MAX_REPO_FILES_SCAN);
    for (let i = 0; i < limit; i += 1) {
      const normalizedFile = normalizeRepoPath(repoFiles[i]!);
      if (!normalizedFile) continue;
      const lastSlash = normalizedFile.lastIndexOf('/');
      const basename = lastSlash >= 0 ? normalizedFile.slice(lastSlash + 1) : normalizedFile;
      if (basename.length >= 6 && basename.includes('.') && lowerText.includes(basename.toLowerCase())) {
        record(normalizedFile, false);
      }
      if (hints.size >= MAX_PATHS_PER_STEP) break;
    }
  }

  return [...hints.entries()].map(([path, explicit]) => ({ path, explicit }));
}

function buildStepGraph(steps: readonly FormationStepSpec[]): {
  byId: Map<string, FormationStepSpec>;
  validDeps: Map<string, string[]>;
  dependents: Map<string, string[]>;
  missingDependencies: MissingDependency[];
  duplicateId?: string;
  emptyId?: boolean;
  selfLoopId?: string;
} {
  const byId = new Map<string, FormationStepSpec>();
  let duplicateId: string | undefined;
  let emptyId = false;

  for (const step of steps) {
    const id = step.id.trim();
    if (!id) {
      emptyId = true;
      continue;
    }
    if (byId.has(id)) {
      duplicateId = id;
      continue;
    }
    byId.set(id, step);
  }

  const validDeps = new Map<string, string[]>();
  const dependents = new Map<string, string[]>();
  const missingDependencies: MissingDependency[] = [];
  let selfLoopId: string | undefined;

  for (const id of byId.keys()) {
    validDeps.set(id, []);
    dependents.set(id, []);
  }

  for (const [id, step] of byId.entries()) {
    const seen = new Set<string>();
    for (const rawDep of step.after ?? []) {
      const depId = rawDep.trim();
      if (!depId || seen.has(depId)) continue;
      seen.add(depId);
      if (depId === id) {
        selfLoopId = id;
        continue;
      }
      if (!byId.has(depId)) {
        missingDependencies.push({ stepId: id, dependencyId: depId });
        continue;
      }
      validDeps.get(id)!.push(depId);
      dependents.get(depId)!.push(id);
    }
  }

  return {
    byId,
    validDeps,
    dependents,
    missingDependencies,
    ...(duplicateId !== undefined ? { duplicateId } : {}),
    ...(emptyId ? { emptyId } : {}),
    ...(selfLoopId !== undefined ? { selfLoopId } : {}),
  };
}

/**
 * 使用 Kahn 算法检测 DAG 环路并按并发可执行轮次分组（Round 1, Round 2, ...）。
 * 时间复杂度：O(V + E)。
 */
export function computeExecutionRounds(steps: readonly FormationStepSpec[]): ExecutionRoundsResult {
  if (steps.length === 0) {
    return {
      cycleDetected: false,
      rounds: [],
      cycleStepIds: [],
      orderedStepIds: [],
      missingDependencies: [],
    };
  }

  if (steps.length > MAX_BRIEFING_STEPS) {
    return {
      cycleDetected: false,
      rounds: [],
      cycleStepIds: [],
      orderedStepIds: [],
      missingDependencies: [],
      error: `Too many workflow steps (${steps.length} > max ${MAX_BRIEFING_STEPS})`,
    };
  }

  const graph = buildStepGraph(steps);
  if (graph.emptyId) {
    return {
      cycleDetected: false,
      rounds: [],
      cycleStepIds: [],
      orderedStepIds: [],
      missingDependencies: graph.missingDependencies,
      error: 'Workflow step id cannot be empty',
    };
  }
  if (graph.duplicateId !== undefined) {
    return {
      cycleDetected: false,
      rounds: [],
      cycleStepIds: [],
      orderedStepIds: [],
      missingDependencies: graph.missingDependencies,
      error: `Duplicate workflow step id: ${graph.duplicateId}`,
    };
  }
  if (graph.selfLoopId !== undefined) {
    return {
      cycleDetected: true,
      rounds: [],
      cycleStepIds: [graph.selfLoopId],
      orderedStepIds: [],
      missingDependencies: graph.missingDependencies,
      error: `Workflow step "${graph.selfLoopId}" cannot depend on itself`,
    };
  }

  const inDegree = new Map<string, number>();
  for (const [id, deps] of graph.validDeps.entries()) {
    inDegree.set(id, deps.length);
  }

  let currentWave: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) currentWave.push(id);
  }

  const rounds: ExecutionRound[] = [];
  const orderedStepIds: string[] = [];
  const visited = new Set<string>();

  while (currentWave.length > 0) {
    const roundNumber = rounds.length + 1;
    rounds.push({ round: roundNumber, stepIds: currentWave });
    const nextWave: string[] = [];

    for (const id of currentWave) {
      visited.add(id);
      orderedStepIds.push(id);
      for (const nextId of graph.dependents.get(id) ?? []) {
        const nextDeg = (inDegree.get(nextId) ?? 0) - 1;
        inDegree.set(nextId, nextDeg);
        if (nextDeg === 0) nextWave.push(nextId);
      }
    }

    currentWave = nextWave;
  }

  if (visited.size !== graph.byId.size) {
    const cycleStepIds = [...graph.byId.keys()].filter((id) => !visited.has(id));
    return {
      cycleDetected: true,
      rounds,
      cycleStepIds,
      orderedStepIds,
      missingDependencies: graph.missingDependencies,
      error: `Cyclic dependency detected in workflow steps: ${cycleStepIds.join(', ')}`,
    };
  }

  return {
    cycleDetected: false,
    rounds,
    cycleStepIds: [],
    orderedStepIds,
    missingDependencies: graph.missingDependencies,
  };
}

function computeAncestors(
  orderedStepIds: readonly string[],
  validDeps: ReadonlyMap<string, readonly string[]>,
): Map<string, Set<string>> {
  const ancestors = new Map<string, Set<string>>();
  for (const id of orderedStepIds) {
    const set = new Set<string>();
    for (const depId of validDeps.get(id) ?? []) {
      set.add(depId);
      const depAnc = ancestors.get(depId);
      if (depAnc) {
        for (const anc of depAnc) set.add(anc);
      }
    }
    ancestors.set(id, set);
  }
  return ancestors;
}

function isWritableStep(step: FormationStepSpec): boolean {
  return step.permission !== 'read-only';
}

function chooseConflictSuggestion(params: {
  readonly formation?: OrchestrationFormation;
  readonly bothWritable: boolean;
  readonly exactMatch: boolean;
  readonly participantCount: number;
}): ConflictSuggestion {
  if (params.formation === 'race') {
    return 'isolate-worktree';
  }
  if (!params.bothWritable) {
    return 'serialize';
  }
  if (!params.exactMatch || params.participantCount > 2) {
    return 'assign-owner';
  }
  return 'serialize';
}

/**
 * 检出处于同一并发可执行窗口（无传递 `after` 依赖关系）步骤之间的文件/目录重叠冲突。
 * - 若双方均为 `read-only` 则不会产生写冲突；
 * - 显式 `targetPaths` 与从 `rolePrompt`/`label` 提取的路径提示都会参与包含关系比对。
 */
export function detectParallelPathConflicts(
  steps: readonly FormationStepSpec[],
  options?: DetectConflictsOptions,
): BriefingConflict[] {
  if (steps.length < 2) return [];
  const roundsResult = computeExecutionRounds(steps);
  if (roundsResult.cycleDetected || roundsResult.error) return [];

  const graph = buildStepGraph(steps);
  const ancestors = computeAncestors(roundsResult.orderedStepIds, graph.validDeps);
  const hintsByStep = new Map<string, ExtractedPathHint[]>();

  for (const step of steps) {
    const id = step.id.trim();
    hintsByStep.set(id, extractPathHints(step, options?.repoFiles, options?.keywordPaths));
  }

  interface ConflictBucket {
    readonly path: string;
    readonly stepIds: Set<string>;
    bothWritable: boolean;
    hasExplicitOverlap: boolean;
    exactMatch: boolean;
  }

  const buckets = new Map<string, ConflictBucket[]>();
  const orderedIds = roundsResult.orderedStepIds;

  const areConcurrent = (a: string, b: string): boolean =>
    !ancestors.get(b)?.has(a) && !ancestors.get(a)?.has(b);

  for (let i = 0; i < orderedIds.length; i += 1) {
    const idA = orderedIds[i]!;
    const stepA = graph.byId.get(idA)!;
    const hintsA = hintsByStep.get(idA) ?? [];
    if (hintsA.length === 0) continue;

    for (let j = i + 1; j < orderedIds.length; j += 1) {
      const idB = orderedIds[j]!;
      const stepB = graph.byId.get(idB)!;

      // 有传递依赖关系的步骤属于串行先后执行，不会并发写入冲突
      if (!areConcurrent(idA, idB)) continue;

      const writableA = isWritableStep(stepA);
      const writableB = isWritableStep(stepB);
      if (!writableA && !writableB) continue;

      const hintsB = hintsByStep.get(idB) ?? [];
      if (hintsB.length === 0) continue;

      for (const hA of hintsA) {
        for (const hB of hintsB) {
          if (!pathsOverlap(hA.path, hB.path)) continue;
          const contestedPath = moreSpecificPath(hA.path, hB.path);
          const isExact = hA.path === hB.path;
          const explicitOverlap = hA.explicit && hB.explicit;
          const bothWritable = writableA && writableB;

          const pathBuckets = buckets.get(contestedPath) ?? [];
          // 仅合并到「两两之间均无传递依赖」的并发冲突组，避免把串行步骤误归入同一组
          let target = pathBuckets.find((bucket) => {
            for (const member of bucket.stepIds) {
              if (member !== idA && !areConcurrent(member, idA)) return false;
              if (member !== idB && !areConcurrent(member, idB)) return false;
            }
            return true;
          });

          if (target) {
            target.stepIds.add(idA);
            target.stepIds.add(idB);
            target.bothWritable = target.bothWritable || bothWritable;
            target.hasExplicitOverlap = target.hasExplicitOverlap || explicitOverlap;
            target.exactMatch = target.exactMatch && isExact;
          } else {
            target = {
              path: contestedPath,
              stepIds: new Set([idA, idB]),
              bothWritable,
              hasExplicitOverlap: explicitOverlap,
              exactMatch: isExact,
            };
            pathBuckets.push(target);
            buckets.set(contestedPath, pathBuckets);
          }
        }
      }
    }
  }

  const conflicts: BriefingConflict[] = [];
  for (const pathBuckets of buckets.values()) {
    for (const bucket of pathBuckets) {
      const stepIds = [...bucket.stepIds].sort();
      const severity: ConflictSeverity =
        bucket.bothWritable && bucket.hasExplicitOverlap ? 'high' : 'medium';
      const suggestion = chooseConflictSuggestion({
        ...(options?.formation ? { formation: options.formation } : {}),
        bothWritable: bucket.bothWritable,
        exactMatch: bucket.exactMatch,
        participantCount: stepIds.length,
      });
      conflicts.push({
        path: bucket.path,
        stepIds,
        severity,
        suggestion,
      });
    }
  }

  conflicts.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === 'high' ? -1 : 1;
    return a.path.localeCompare(b.path);
  });

  return conflicts;
}

function wouldCreateCycle(
  fromId: string,
  toId: string,
  depsMap: ReadonlyMap<string, Set<string>>,
): boolean {
  // Adding edge toId -> fromId (i.e. `toId` waits `after` `fromId`) creates a cycle
  // iff `toId` is already an ancestor of `fromId`.
  if (fromId === toId) return true;
  const visited = new Set<string>();
  const stack = [fromId];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur === toId) return true;
    if (visited.has(cur)) continue;
    visited.add(cur);
    const deps = depsMap.get(cur);
    if (!deps) continue;
    for (const dep of deps) stack.push(dep);
  }
  return false;
}

/**
 * 将用户指定的冲突解决策略应用到步骤列表（纯函数，返回新数组）：
 * - `assign-owner`：从非 owner 步骤的 `targetPaths` 中剔除重叠路径；
 * - `serialize`：按指定顺序（或原顺序）安全插入 `after` 依赖（自动防止环路）；
 * - `isolate-worktree`：保留并发拓扑与路径声明，交由隔离 worktree 运行。
 */
export function applyBriefingResolutions(
  steps: readonly FormationStepSpec[],
  resolutions: readonly BriefingConflictResolution[],
): FormationStepSpec[] {
  if (resolutions.length === 0) {
    return steps.map((step) => ({
      ...step,
      ...(step.after ? { after: [...step.after] } : {}),
      ...(step.targetPaths ? { targetPaths: [...step.targetPaths] } : {}),
    }));
  }

  const indexById = new Map<string, number>();
  const mutableSteps: Array<{
    base: FormationStepSpec;
    after: Set<string>;
    targetPaths: string[];
    hadTargetPaths: boolean;
  }> = [];

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i]!;
    const id = step.id.trim();
    indexById.set(id, i);
    mutableSteps.push({
      base: step,
      after: new Set((step.after ?? []).map((d) => d.trim()).filter(Boolean)),
      targetPaths: (step.targetPaths ?? []).map((p) => normalizeRepoPath(p)).filter(Boolean),
      hadTargetPaths: step.targetPaths !== undefined,
    });
  }

  const depsView = new Map<string, Set<string>>();
  for (const entry of mutableSteps) {
    depsView.set(entry.base.id.trim(), entry.after);
  }

  for (const resolution of resolutions) {
    const targetPath = normalizeRepoPath(resolution.path);
    const validIds = [...new Set(resolution.stepIds.map((id) => id.trim()).filter((id) => indexById.has(id)))];
    if (validIds.length < 2) continue;

    if (resolution.type === 'isolate-worktree') {
      continue;
    }

    if (resolution.type === 'assign-owner') {
      const ownerId = resolution.ownerStepId.trim();
      if (!indexById.has(ownerId) || !validIds.includes(ownerId)) continue;

      const ownerEntry = mutableSteps[indexById.get(ownerId)!]!;
      if (targetPath && !ownerEntry.targetPaths.some((p) => pathsOverlap(p, targetPath))) {
        ownerEntry.targetPaths.push(targetPath);
        ownerEntry.hadTargetPaths = true;
      }

      for (const id of validIds) {
        if (id === ownerId) continue;
        const entry = mutableSteps[indexById.get(id)!]!;
        if (targetPath) {
          entry.targetPaths = entry.targetPaths.filter((p) => !pathsOverlap(p, targetPath));
        }
      }
      continue;
    }

    if (resolution.type === 'serialize') {
      const rawOrder =
        resolution.orderedStepIds && resolution.orderedStepIds.length > 0
          ? resolution.orderedStepIds.map((id) => id.trim()).filter((id) => validIds.includes(id))
          : [];
      const orderSet = new Set(rawOrder);
      const remaining = validIds
        .filter((id) => !orderSet.has(id))
        .sort((a, b) => (indexById.get(a) ?? 0) - (indexById.get(b) ?? 0));
      const chain = [...rawOrder, ...remaining];

      for (let i = 1; i < chain.length; i += 1) {
        const prevId = chain[i - 1]!;
        const currId = chain[i]!;
        if (wouldCreateCycle(prevId, currId, depsView)) continue;
        mutableSteps[indexById.get(currId)!]!.after.add(prevId);
      }
    }
  }

  return mutableSteps.map(({ base, after, targetPaths, hadTargetPaths }) => {
    const afterList = [...after];
    const next: FormationStepSpec = {
      ...base,
      ...(afterList.length > 0 ? { after: afterList } : {}),
      ...(hadTargetPaths ? { targetPaths } : {}),
    };
    if (afterList.length === 0) {
      const { after: _removed, ...rest } = next;
      return rest;
    }
    return next;
  });
}

function stepDurationRange(step: FormationStepSpec): readonly [number, number] {
  if (step.permission === 'read-only') return [2, 4];
  return [4, 8];
}

function stepCostRangeUsd(step: FormationStepSpec): readonly [number, number] {
  const model = (step.model ?? '').toLowerCase();
  const isLight = /(?:haiku|flash|mini|nano|lite)/u.test(model);
  const isHeavy = /(?:opus|pro|max|reason|thinking|o1|o3)/u.test(model);
  const base: readonly [number, number] = isLight
    ? [0.05, 0.25]
    : isHeavy
      ? [0.6, 2.5]
      : [0.2, 0.9];
  const factor = step.permission === 'read-only' ? 0.65 : 1.0;
  return [
    Math.round(base[0] * factor * 100) / 100,
    Math.round(base[1] * factor * 100) / 100,
  ];
}

function roundUsd(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * 基于关键路径轮次数、步骤数与每步模型/权限档位给出保守的耗时与成本粗估，
 * 并在超出 `StandingOrders` 红线或存在结构风险时生成告警。
 */
export function estimateBriefing(input: {
  readonly steps: readonly FormationStepSpec[];
  readonly standingOrders?: Partial<StandingOrders>;
  readonly roundsResult?: ExecutionRoundsResult;
  readonly conflicts?: readonly BriefingConflict[];
}): BriefingEstimate {
  const orders = normalizeStandingOrders(input.standingOrders);
  const roundsResult = input.roundsResult ?? computeExecutionRounds(input.steps);
  const byId = new Map<string, FormationStepSpec>();
  for (const step of input.steps) {
    byId.set(step.id.trim(), step);
  }

  const warnings: BriefingWarning[] = [];

  if (roundsResult.cycleDetected) {
    warnings.push({
      code: 'dag-cycle',
      severity: 'error',
      message: roundsResult.error ?? 'Cyclic dependency detected in workflow steps.',
    });
  } else if (roundsResult.error) {
    warnings.push({
      code: 'dag-cycle',
      severity: 'error',
      message: roundsResult.error,
    });
  }

  if (roundsResult.missingDependencies.length > 0) {
    const desc = roundsResult.missingDependencies
      .map((m) => `${m.stepId} -> ${m.dependencyId}`)
      .join(', ');
    warnings.push({
      code: 'missing-dependency',
      severity: 'error',
      message: `Missing upstream dependencies: ${desc}`,
    });
  }

  let minMinutes = 0;
  let maxMinutes = 0;
  let hasParallelWritable = false;

  for (const round of roundsResult.rounds) {
    let roundMin = 0;
    let roundMax = 0;
    let writableInRound = 0;
    for (const id of round.stepIds) {
      const step = byId.get(id);
      if (!step) continue;
      if (isWritableStep(step)) writableInRound += 1;
      const [sMin, sMax] = stepDurationRange(step);
      roundMin = Math.max(roundMin, sMin);
      roundMax = Math.max(roundMax, sMax);
    }
    if (writableInRound > 1) hasParallelWritable = true;
    minMinutes += roundMin;
    maxMinutes += roundMax;
  }

  let minCost = 0;
  let maxCost = 0;
  for (const step of input.steps) {
    const [cMin, cMax] = stepCostRangeUsd(step);
    minCost += cMin;
    maxCost += cMax;
  }

  const estimatedMinutes = Math.ceil((minMinutes + maxMinutes) / 2);
  const roundedMinCost = roundUsd(minCost);
  const roundedMaxCost = roundUsd(maxCost);

  if (maxMinutes > orders.maxDurationMinutes!) {
    warnings.push({
      code: 'duration-budget-risk',
      severity: 'warn',
      message: `Conservative duration estimate (${minMinutes}-${maxMinutes}m) may exceed standing order ceiling (${orders.maxDurationMinutes}m).`,
    });
  }

  if (roundedMaxCost > orders.maxBudgetUsd!) {
    warnings.push({
      code: 'cost-budget-risk',
      severity: 'warn',
      message: `Conservative cost estimate ($${roundedMinCost.toFixed(2)}-$${roundedMaxCost.toFixed(2)}) may exceed standing order ceiling ($${orders.maxBudgetUsd!.toFixed(2)}).`,
    });
  }

  const unresolvedConflicts = input.conflicts ?? [];
  const highConflicts = unresolvedConflicts.filter((c) => c.severity === 'high');
  if (highConflicts.length > 0) {
    warnings.push({
      code: 'path-conflict',
      severity: 'warn',
      message: `${highConflicts.length} high-severity parallel path conflict(s) detected: ${highConflicts.map((c) => c.path).join(', ')}.`,
    });
  }

  if (!orders.isolatedWorktreePerMember && hasParallelWritable) {
    warnings.push({
      code: 'shared-worktree-risk',
      severity: 'warn',
      message: 'Multiple writable steps run in parallel while isolatedWorktreePerMember is disabled.',
    });
  }

  return {
    roundCount: roundsResult.rounds.length,
    stepCount: input.steps.length,
    estimatedMinutes,
    estimatedMinutesRange: [minMinutes, maxMinutes],
    estimatedCostRangeUsd: { min: roundedMinCost, max: roundedMaxCost },
    warnings,
  };
}

/** 生成完整的战前 Briefing 规划报告（拓扑轮次、冲突预检、消解后步骤与估算告警）。 */
export function planBriefing(input: BriefingPlanInput): BriefingPlan {
  const standingOrders = normalizeStandingOrders(input.standingOrders);
  const standingOrdersPrompt = formatStandingOrdersPrompt(standingOrders);
  const initialConflicts = detectParallelPathConflicts(input.steps, {
    ...(input.formation ? { formation: input.formation } : {}),
    standingOrders,
    ...(input.repoFiles ? { repoFiles: input.repoFiles } : {}),
    ...(input.keywordPaths ? { keywordPaths: input.keywordPaths } : {}),
  });

  const resolutions = input.conflictResolutions ?? [];
  const ownerByConflictPath = new Map<string, string>();
  const isolatedPaths = new Set<string>();

  for (const res of resolutions) {
    const key = normalizeRepoPath(res.path);
    if (!key) continue;
    if (res.type === 'assign-owner') {
      ownerByConflictPath.set(key, res.ownerStepId.trim());
    } else if (res.type === 'isolate-worktree') {
      isolatedPaths.add(key);
    }
  }

  const annotatedConflicts: BriefingConflict[] = initialConflicts.map((conflict) => {
    const owner = ownerByConflictPath.get(normalizeRepoPath(conflict.path));
    if (owner && conflict.stepIds.includes(owner)) {
      return { ...conflict, resolvedOwnerStepId: owner };
    }
    return conflict;
  });

  const resolvedSteps = applyBriefingResolutions(input.steps, resolutions);
  const roundsResult = computeExecutionRounds(resolvedSteps);

  const postResolutionConflicts =
    resolutions.length > 0
      ? detectParallelPathConflicts(resolvedSteps, {
          ...(input.formation ? { formation: input.formation } : {}),
          standingOrders,
          ...(input.repoFiles ? { repoFiles: input.repoFiles } : {}),
          ...(input.keywordPaths ? { keywordPaths: input.keywordPaths } : {}),
        }).filter((conflict) => !isolatedPaths.has(normalizeRepoPath(conflict.path)))
      : annotatedConflicts;

  const estimate = estimateBriefing({
    steps: resolvedSteps,
    standingOrders,
    roundsResult,
    conflicts: postResolutionConflicts,
  });

  return {
    goal: input.goal.trim(),
    ...(input.formation ? { formation: input.formation } : {}),
    standingOrders,
    standingOrdersPrompt,
    rounds: roundsResult.rounds,
    cycleDetected: roundsResult.cycleDetected,
    cycleStepIds: roundsResult.cycleStepIds,
    missingDependencies: roundsResult.missingDependencies,
    conflicts: annotatedConflicts,
    unresolvedConflicts: postResolutionConflicts,
    resolvedSteps,
    estimate,
    ...(roundsResult.error ? { error: roundsResult.error } : {}),
  };
}
