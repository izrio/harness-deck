import type {
  AgentProfile,
  BackendView,
  Locale,
  OrchestrationExecutionMode,
  SubSessionView,
  WorkflowRecipe,
  WorkflowStepSpec,
} from '@harness-deck/shared';

/** 规范化配方斜杠命令名：去除前导 `/`、转小写、空白转 `-`、保留字母/数字/`-`/`_`/中文。 */
export function normalizeRecipeSlug(raw: string): string {
  return raw
    .trim()
    .replace(/^\/+/u, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/gu, '-')
    .replace(/[^a-z0-9_\-\u4e00-\u9fff]/gu, '')
    .replace(/-+/gu, '-')
    .replace(/^-+|-+$/gu, '');
}

/** 按界面语言返回 4 套开箱即用的内置编排配方。 */
export function getBuiltinWorkflowRecipes(locale: Locale = 'zh'): readonly WorkflowRecipe[] {
  const isZh = locale === 'zh';
  return [
    {
      id: 'plan-code-review',
      name: 'plan-code-review',
      title: isZh ? '规划 → 实现 → 评审' : 'Plan → Code → Review',
      description: isZh
        ? 'Claude 负责架构方案，Codex 编码实现，CodeBuddy 独立代码评审'
        : 'Claude designs the plan, Codex implements it, and CodeBuddy reviews',
      mode: 'guided',
      builtin: true,
      steps: [
        {
          id: 'step-1',
          label: isZh ? '架构方案' : 'Architecture plan',
          backendId: 'claude',
          permission: 'read-only',
          rolePrompt: isZh
            ? '分析需求与现有代码，输出可执行的架构设计与改动清单，不修改文件。'
            : 'Analyze requirements and codebase; output an actionable design and edit plan without modifying files.',
        },
        {
          id: 'step-2',
          label: isZh ? '编码实现' : 'Implementation',
          backendId: 'codex',
          permission: 'workspace-write',
          after: ['step-1'],
          rolePrompt: isZh
            ? '严格按照上游架构方案完成代码实现并补充必要测试。'
            : 'Implement the changes according to the upstream plan and add focused tests.',
        },
        {
          id: 'step-3',
          label: isZh ? '代码评审' : 'Code review',
          backendId: 'codebuddy',
          permission: 'read-only',
          after: ['step-2'],
          rolePrompt: isZh
            ? '只读审查上游改动，指出潜在 bug、边界风险与规范问题。'
            : 'Review upstream changes in read-only mode, highlighting bugs, edge cases, and style issues.',
        },
      ],
    },
    {
      id: 'dual-review',
      name: 'dual-review',
      title: isZh ? '双模型并行审查' : 'Dual Parallel Review',
      description: isZh
        ? 'Claude 审查安全与架构，Codex 并行审查边界条件与单测覆盖'
        : 'Claude reviews security & architecture while Codex checks edge cases & tests in parallel',
      mode: 'guided',
      builtin: true,
      steps: [
        {
          id: 'step-1',
          label: isZh ? '安全与架构审查' : 'Security & architecture review',
          backendId: 'claude',
          permission: 'read-only',
          rolePrompt: isZh
            ? '聚焦安全隐患、权限边界、状态一致性与模块架构进行只读审查。'
            : 'Perform a read-only review focusing on security, permissions, state consistency, and architecture.',
        },
        {
          id: 'step-2',
          label: isZh ? '边界与单测审查' : 'Edge cases & tests review',
          backendId: 'codex',
          permission: 'read-only',
          rolePrompt: isZh
            ? '聚焦边界条件、异常路径、类型安全与单元测试覆盖率进行只读审查。'
            : 'Perform a read-only review focusing on edge cases, error paths, type safety, and test coverage.',
        },
      ],
    },
    {
      id: 'deep-explore',
      name: 'deep-explore',
      title: isZh ? '前后端并行调研' : 'Deep Parallel Explore',
      description: isZh
        ? 'CodeBuddy 梳理前端与交互链路，DeepSeek 并行梳理后端与宿主逻辑'
        : 'CodeBuddy maps frontend & UX flows while DeepSeek maps backend & host logic in parallel',
      mode: 'guided',
      builtin: true,
      steps: [
        {
          id: 'step-1',
          label: isZh ? '前端与交互梳理' : 'Frontend & UX exploration',
          backendId: 'codebuddy',
          permission: 'read-only',
          rolePrompt: isZh
            ? '只读梳理相关前端组件、状态管理、交互流程与 i18n 文案。'
            : 'Explore frontend components, state management, UX flows, and i18n keys in read-only mode.',
        },
        {
          id: 'step-2',
          label: isZh ? '后端与宿主梳理' : 'Backend & host exploration',
          backendId: 'dsh',
          permission: 'read-only',
          rolePrompt: isZh
            ? '只读梳理相关宿主逻辑、协议契约、持久化与底层适配实现。'
            : 'Explore host logic, protocol contracts, persistence, and backend adapters in read-only mode.',
        },
      ],
    },
    {
      id: 'fix-and-verify',
      name: 'fix-and-verify',
      title: isZh ? '定位修复 → 复核验收' : 'Fix & Verify',
      description: isZh
        ? 'Codex 定位问题并完成修复，Claude 只读验收与复核'
        : 'Codex locates and fixes the issue, then Claude verifies in read-only mode',
      mode: 'guided',
      builtin: true,
      steps: [
        {
          id: 'step-1',
          label: isZh ? '定位并修复' : 'Diagnose & fix',
          backendId: 'codex',
          permission: 'workspace-write',
          rolePrompt: isZh
            ? '复现或定位根因，做出最小化精准修复并运行相关单测。'
            : 'Locate the root cause, apply a minimal targeted fix, and run relevant unit tests.',
        },
        {
          id: 'step-2',
          label: isZh ? '验收与复核' : 'Verify & review',
          backendId: 'claude',
          permission: 'read-only',
          after: ['step-1'],
          rolePrompt: isZh
            ? '只读核查修复是否完整解决根因、有无回归风险或遗漏场景。'
            : 'Verify in read-only mode that the fix resolves the root cause without regressions or missed cases.',
        },
      ],
    },
  ];
}

export const BUILTIN_WORKFLOW_RECIPES: readonly WorkflowRecipe[] = getBuiltinWorkflowRecipes('zh');

/**
 * 将配方中各节点的 `backendId` 映射到本机可用的底层运行时：
 * - 若目标底层可用则保留；
 * - 否则优先选择尚未被其他节点占用的可用底层，其次 `activeBackendId`，再次首个可用底层。
 */
export function resolveRecipeForBackends(
  recipe: WorkflowRecipe,
  backends: readonly BackendView[],
  activeBackendId?: string,
): WorkflowRecipe {
  if (backends.length === 0) return recipe;

  const usable = backends.filter((b) => b.available !== false);
  const pool = usable.length > 0 ? usable : backends;
  const byLowerId = new Map<string, BackendView>();
  for (const b of pool) {
    byLowerId.set(b.id.toLowerCase(), b);
  }

  const usedIds = new Set<string>();
  const resolvedIds: (string | undefined)[] = recipe.steps.map((step) => {
    const exact = byLowerId.get(step.backendId.toLowerCase());
    if (exact) {
      usedIds.add(exact.id);
      return exact.id;
    }
    return undefined;
  });

  const activeFallback = activeBackendId ? byLowerId.get(activeBackendId.toLowerCase()) : undefined;

  const nextSteps: WorkflowStepSpec[] = recipe.steps.map((step, idx) => {
    const matched = resolvedIds[idx];
    if (matched) {
      return matched === step.backendId ? step : { ...step, backendId: matched };
    }
    const distinct = pool.find((b) => !usedIds.has(b.id));
    const fallback = distinct ?? activeFallback ?? pool[0]!;
    usedIds.add(fallback.id);
    return { ...step, backendId: fallback.id };
  });

  return { ...recipe, steps: nextSteps };
}

/**
 * 对工作流节点执行确定性拓扑排序；若存在环依赖，安全打断并将剩余节点按原序附加，避免死循环。
 */
export function topologicalOrderSteps(steps: readonly WorkflowStepSpec[]): readonly WorkflowStepSpec[] {
  if (steps.length <= 1) return steps;

  const indexById = new Map<string, number>();
  const stepById = new Map<string, WorkflowStepSpec>();
  for (let i = 0; i < steps.length; i += 1) {
    const s = steps[i]!;
    indexById.set(s.id, i);
    stepById.set(s.id, s);
  }

  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const s of steps) {
    inDegree.set(s.id, 0);
    dependents.set(s.id, []);
  }

  for (const s of steps) {
    const seenDeps = new Set<string>();
    for (const depId of s.after ?? []) {
      if (depId === s.id || !stepById.has(depId) || seenDeps.has(depId)) continue;
      seenDeps.add(depId);
      inDegree.set(s.id, (inDegree.get(s.id) ?? 0) + 1);
      dependents.get(depId)!.push(s.id);
    }
  }

  const result: WorkflowStepSpec[] = [];
  const emitted = new Set<string>();
  const ready: WorkflowStepSpec[] = steps.filter((s) => (inDegree.get(s.id) ?? 0) === 0);

  while (result.length < steps.length) {
    if (ready.length === 0) {
      // 存在环：按原顺序选取首个未输出且入度最小的节点破环
      let candidate: WorkflowStepSpec | undefined;
      let bestDeg = Number.POSITIVE_INFINITY;
      for (const s of steps) {
        if (emitted.has(s.id)) continue;
        const deg = inDegree.get(s.id) ?? 0;
        if (deg < bestDeg) {
          bestDeg = deg;
          candidate = s;
        }
      }
      if (!candidate) break;
      ready.push(candidate);
    }

    ready.sort((a, b) => (indexById.get(a.id) ?? 0) - (indexById.get(b.id) ?? 0));
    const current = ready.shift()!;
    if (emitted.has(current.id)) continue;
    emitted.add(current.id);
    result.push(current);

    for (const nextId of dependents.get(current.id) ?? []) {
      if (emitted.has(nextId)) continue;
      const nextDeg = (inDegree.get(nextId) ?? 1) - 1;
      inDegree.set(nextId, nextDeg);
      if (nextDeg <= 0) {
        ready.push(stepById.get(nextId)!);
      }
    }
  }

  return result;
}

function splitTopLevel(input: string, separators: ReadonlySet<string>): string[] | undefined {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth < 0) return undefined;
    } else if (depth === 0 && separators.has(ch)) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }

  if (depth !== 0) return undefined;
  parts.push(input.slice(start));
  return parts;
}

function stripOuterParens(raw: string): string | undefined {
  let s = raw.trim();
  while (s.startsWith('(') && s.endsWith(')')) {
    let depth = 0;
    let wrapsAll = true;
    for (let i = 0; i < s.length; i += 1) {
      const ch = s[i]!;
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
      if (depth === 0 && i < s.length - 1) {
        wrapsAll = false;
        break;
      }
    }
    if (depth !== 0) return undefined;
    if (!wrapsAll) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

function resolveFlowToken(
  tokenRaw: string,
  backends: readonly BackendView[],
  agents: readonly AgentProfile[],
): { readonly backendId: string; readonly agentId?: string; readonly label: string; readonly model?: string; readonly reasoningEffort?: string; readonly permission?: WorkflowStepSpec['permission'] } | undefined {
  const trimmed = tokenRaw.trim();
  if (!trimmed) return undefined;

  const match = /^@?([^()]+?)(?:\(([^()]+)\))?$/u.exec(trimmed);
  if (!match) return undefined;

  const needle = match[1]!.trim().toLowerCase();
  const explicitModel = match[2]?.trim() || undefined;
  if (!needle) return undefined;

  // 1. 精确匹配 backend.id
  const backendById = backends.find((b) => b.id.toLowerCase() === needle);
  if (backendById) {
    return {
      backendId: backendById.id,
      label: backendById.name,
      ...(explicitModel ? { model: explicitModel } : {}),
    };
  }

  // 2. 精确匹配 agent.id
  const agentById = agents.find((a) => a.id.toLowerCase() === needle);
  if (agentById) {
    const model = explicitModel ?? agentById.model;
    return {
      backendId: agentById.backendId,
      agentId: agentById.id,
      label: agentById.name,
      ...(model ? { model } : {}),
      ...(agentById.reasoningEffort ? { reasoningEffort: agentById.reasoningEffort } : {}),
      permission: agentById.tools.permissionPreset,
    };
  }

  // 3. 精确匹配 backend.name
  const backendByName = backends.find((b) => b.name.toLowerCase() === needle);
  if (backendByName) {
    return {
      backendId: backendByName.id,
      label: backendByName.name,
      ...(explicitModel ? { model: explicitModel } : {}),
    };
  }

  // 4. 精确匹配 agent.name
  const agentByName = agents.find((a) => a.name.toLowerCase() === needle);
  if (agentByName) {
    const model = explicitModel ?? agentByName.model;
    return {
      backendId: agentByName.backendId,
      agentId: agentByName.id,
      label: agentByName.name,
      ...(model ? { model } : {}),
      ...(agentByName.reasoningEffort ? { reasoningEffort: agentByName.reasoningEffort } : {}),
      permission: agentByName.tools.permissionPreset,
    };
  }

  // 5. backend.name 首词匹配（例如 `claude` 命中 `Claude Code`）
  if (needle.length >= 2) {
    const firstWordMatches = backends.filter((b) => {
      const firstWord = b.name.trim().toLowerCase().split(/\s+/u)[0];
      return firstWord === needle;
    });
    if (firstWordMatches.length === 1) {
      const b = firstWordMatches[0]!;
      return {
        backendId: b.id,
        label: b.name,
        ...(explicitModel ? { model: explicitModel } : {}),
      };
    }

    const agentFirstWord = agents.filter((a) => {
      const firstWord = a.name.trim().toLowerCase().split(/\s+/u)[0];
      return firstWord === needle;
    });
    if (agentFirstWord.length === 1) {
      const a = agentFirstWord[0]!;
      const model = explicitModel ?? a.model;
      return {
        backendId: a.backendId,
        agentId: a.id,
        label: a.name,
        ...(model ? { model } : {}),
        ...(a.reasoningEffort ? { reasoningEffort: a.reasoningEffort } : {}),
        permission: a.tools.permissionPreset,
      };
    }
  }

  return undefined;
}

const STAGE_SEPARATORS = new Set(['>', '→']);
const PARALLEL_SEPARATORS = new Set(['+', '|']);

/**
 * 解析快捷编排链式表达式，例如：
 * - `claude > codex`
 * - `claude(sonnet-4-5) > codex > antigravity`
 * - `(claude + codebuddy) > codex`
 * - `claude + codex`
 */
export function parseFlowShorthand(
  raw: string,
  backends: readonly BackendView[],
  agents: readonly AgentProfile[],
): readonly WorkflowStepSpec[] | undefined {
  const cleaned = raw.trim().replace(/^\/(?:flow|workflow)\s+/iu, '').replace(/->/gu, '>');
  if (!cleaned) return undefined;

  const rawStages = splitTopLevel(cleaned, STAGE_SEPARATORS);
  if (!rawStages || rawStages.length === 0) return undefined;

  const steps: WorkflowStepSpec[] = [];
  let prevStageIds: string[] = [];
  let stepSeq = 0;

  for (const rawStage of rawStages) {
    const stageText = stripOuterParens(rawStage);
    if (!stageText) return undefined;

    const rawNodes = splitTopLevel(stageText, PARALLEL_SEPARATORS);
    if (!rawNodes || rawNodes.length === 0) return undefined;

    const currentStageIds: string[] = [];
    for (const rawNode of rawNodes) {
      const nodeText = stripOuterParens(rawNode);
      if (!nodeText) return undefined;

      const resolved = resolveFlowToken(nodeText, backends, agents);
      if (!resolved) return undefined;

      const id = `step-${++stepSeq}`;
      currentStageIds.push(id);
      steps.push({
        id,
        label: resolved.label,
        backendId: resolved.backendId,
        ...(resolved.agentId ? { agentId: resolved.agentId } : {}),
        ...(resolved.model ? { model: resolved.model } : {}),
        ...(resolved.reasoningEffort ? { reasoningEffort: resolved.reasoningEffort } : {}),
        ...(resolved.permission ? { permission: resolved.permission } : {}),
        ...(prevStageIds.length > 0 ? { after: [...prevStageIds] } : {}),
      });
    }

    prevStageIds = currentStageIds;
  }

  return steps.length > 0 ? steps : undefined;
}

/**
 * 将用户目标与编排草稿编译为结构化 `<orchestration_plan>` 提示词，指导主智能体严格按拓扑调度 `halo-agents`。
 */
export function compileGuidedOrchestrationPrompt(
  goal: string,
  draft: {
    readonly mode: OrchestrationExecutionMode;
    readonly steps: readonly WorkflowStepSpec[];
    readonly recipeName?: string;
  },
  backends: readonly BackendView[],
): string {
  const backendNameMap = new Map<string, string>();
  for (const b of backends) {
    backendNameMap.set(b.id, b.name);
  }

  const ordered = topologicalOrderSteps(draft.steps);
  const stepLines = ordered.map((step) => {
    const backendName = backendNameMap.get(step.backendId) ?? step.backendId;
    const attrs: string[] = [
      `id="${step.id}"`,
      `backendId="${step.backendId}"`,
      `backendName="${backendName}"`,
    ];
    if (step.agentId) attrs.push(`agentId="${step.agentId}"`);
    if (step.model) attrs.push(`model="${step.model}"`);
    if (step.reasoningEffort) attrs.push(`reasoningEffort="${step.reasoningEffort}"`);
    if (step.permission) attrs.push(`permission="${step.permission}"`);
    if (step.after && step.after.length > 0) attrs.push(`after="${step.after.join(',')}"`);

    const parts = [`- <step ${attrs.join(' ')}>`, `  label: ${step.label}`];
    if (step.rolePrompt?.trim()) {
      parts.push(`  rolePrompt: ${step.rolePrompt.trim()}`);
    }
    parts.push('  </step>');
    return parts.join('\n');
  });

  const recipeAttr = draft.recipeName?.trim() ? ` recipe="${draft.recipeName.trim()}"` : '';
  const cleanGoal = goal.trim();

  return [
    `<orchestration_plan mode="${draft.mode}"${recipeAttr}>`,
    ...stepLines,
    '</orchestration_plan>',
    '',
    '请严格按照上方 `<orchestration_plan>` 拓扑执行任务：',
    '1. 使用 `halo-agents` MCP 的 `start_session` 逐项启动子会话，严格保留每个节点的 `backendId`、可选的 `agentId` / `model` / `reasoningEffort` 与 `permission`。',
    '2. 没有任何 `after` 依赖的节点请尽量并行启动；存在 `after` 依赖的节点必须通过 `after` 参数关联前置子会话 ID，并在 prompt 中衔接上游输出。',
    '3. 调用 `wait_session` 等待相关子会话完成后，汇总并核验全部结果，再向用户给出最终结论。',
    ...(cleanGoal ? ['', '用户目标：', cleanGoal] : []),
  ].join('\n');
}

/**
 * 从现有运行/已完成的子会话列表提取可复用的编排步骤，自动将 `after` 从真实子会话 ID 重映射为本地 `step-N`。
 */
export function extractDraftFromSubSessions(
  subSessions: readonly SubSessionView[],
): readonly WorkflowStepSpec[] {
  if (subSessions.length === 0) return [];

  const idMap = new Map<string, string>();
  subSessions.forEach((sub, idx) => {
    idMap.set(sub.id, `step-${idx + 1}`);
  });

  return subSessions.map((sub, idx) => {
    const mappedAfter: string[] = [];
    const seen = new Set<string>();
    for (const dep of sub.after ?? []) {
      const localId = idMap.get(dep);
      if (localId && localId !== `step-${idx + 1}` && !seen.has(localId)) {
        seen.add(localId);
        mappedAfter.push(localId);
      }
    }

    return {
      id: `step-${idx + 1}`,
      label: sub.title || sub.agentName || sub.backendName || sub.backendId,
      backendId: sub.backendId,
      ...(sub.agentId ? { agentId: sub.agentId } : {}),
      ...(sub.model ? { model: sub.model } : {}),
      ...(sub.reasoningEffort ? { reasoningEffort: sub.reasoningEffort } : {}),
      permission: sub.permission,
      ...(mappedAfter.length > 0 ? { after: mappedAfter } : {}),
    };
  });
}
