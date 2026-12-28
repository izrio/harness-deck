import type {
  OrchestrationExecutionMode,
  OrchestrationFormation,
  OrchestrationPreferences,
  StandingOrders,
  SubSessionPermissionPreset,
  WorkflowRecipe,
  WorkflowStepSpec,
} from '@harness-deck/shared';
import {
  normalizeRecipeSlug,
  resolveRecipeForBackends,
} from '../../lib/workflowOrchestration.ts';
import { postToHost } from '../../vscode.ts';
import { getState, set } from '../core.ts';
import type { WorkflowDraftState } from '../types.ts';

const DEFAULT_ORCHESTRATION_PREFS: OrchestrationPreferences = {
  enabled: true,
  permissionPolicy: 'inherit-capped',
  maxConcurrency: 4,
};

function allocateStepId(steps: readonly WorkflowStepSpec[]): string {
  const used = new Set(steps.map((s) => s.id));
  let seq = 1;
  while (used.has(`step-${seq}`)) seq += 1;
  return `step-${seq}`;
}

function dedupeIds(ids: readonly string[] | undefined, allowed?: ReadonlySet<string>, exclude?: string): string[] {
  if (!ids || ids.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (!id || id === exclude || seen.has(id)) continue;
    if (allowed && !allowed.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function resolveWorkflowSessionScope(ctx: {
  readonly backendId?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly tabKey?: string | undefined;
}): string {
  if (ctx.sessionId && ctx.backendId) return `${ctx.backendId}:${ctx.sessionId}`;
  if (ctx.tabKey) return `tab:${ctx.tabKey}`;
  return `draft:${ctx.backendId || 'default'}`;
}

export function activeWorkflowSessionScope(state = getState()): string {
  return resolveWorkflowSessionScope({
    backendId: state.backends.active,
    sessionId: state.session.id,
    tabKey: state.tabs.active,
  });
}

function writeActiveWorkflowDraft(draft: WorkflowDraftState | undefined): void {
  const state = getState();
  const scope = activeWorkflowSessionScope(state);
  const nextByScope = { ...state.workflowDraftsByScope };
  if (draft && draft.steps.length > 0) {
    nextByScope[scope] = draft;
  } else {
    delete nextByScope[scope];
  }
  set({
    workflowDraft: draft && draft.steps.length > 0 ? draft : undefined,
    workflowDraftsByScope: nextByScope,
  });
}

/**
 * 切换会话/标签/底层时，把 `workflowDraft` 同步为目标会话作用域自己的草稿；
 * 若草稿标签（`tab:${tabKey}`）首次绑定了真实 `sessionId`，自动将其草稿迁移到 `${backendId}:${sessionId}`。
 */
export function computeWorkflowDraftScopePatch(
  state: {
    readonly backends: { readonly active: string };
    readonly session: { readonly id?: string };
    readonly tabs: { readonly active: string };
    readonly workflowDraft?: WorkflowDraftState;
    readonly workflowDraftsByScope: Readonly<Record<string, WorkflowDraftState>>;
  },
  nextCtx: {
    readonly backendId?: string | undefined;
    readonly sessionId?: string | undefined;
    readonly tabKey?: string | undefined;
  },
): {
  readonly workflowDraft: WorkflowDraftState | undefined;
  readonly workflowDraftsByScope: Readonly<Record<string, WorkflowDraftState>>;
} {
  const nextScope = resolveWorkflowSessionScope(nextCtx);
  const nextByScope = { ...state.workflowDraftsByScope };

  // 同一个标签页从无 sessionId 过渡到拿到真实 sessionId 时，迁移原草稿标签下的草稿
  if (
    nextCtx.sessionId &&
    nextCtx.backendId &&
    nextCtx.tabKey &&
    !nextByScope[nextScope] &&
    nextByScope[`tab:${nextCtx.tabKey}`]
  ) {
    nextByScope[nextScope] = nextByScope[`tab:${nextCtx.tabKey}`]!;
    delete nextByScope[`tab:${nextCtx.tabKey}`];
  }

  return {
    workflowDraft: nextByScope[nextScope],
    workflowDraftsByScope: nextByScope,
  };
}

export function setWorkflowDraft(draft: WorkflowDraftState | undefined): void {
  writeActiveWorkflowDraft(draft);
}

export function loadWorkflowRecipe(recipe: WorkflowRecipe): void {
  const state = getState();
  const resolved = resolveRecipeForBackends(recipe, state.backends.items, state.backends.active);
  writeActiveWorkflowDraft({
    steps: resolved.steps,
    mode: resolved.mode,
    recipeName: resolved.name,
    ...(resolved.steps[0] ? { selectedStepId: resolved.steps[0].id } : {}),
  });
}

export function setWorkflowDraftMode(mode: OrchestrationExecutionMode): void {
  const current = getState().workflowDraft;
  if (!current) return;
  writeActiveWorkflowDraft({ ...current, mode });
}

export function addWorkflowDraftStep(input: {
  readonly backendId?: string;
  readonly agentId?: string;
  readonly label?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly permission?: SubSessionPermissionPreset;
  readonly rolePrompt?: string;
  readonly after?: readonly string[];
}): WorkflowStepSpec {
  const state = getState();
  const current = state.workflowDraft;
  const existingSteps = current?.steps ?? [];
  const existingIds = new Set(existingSteps.map((s) => s.id));

  const agent = input.agentId ? state.workbench.agents.find((a) => a.id === input.agentId) : undefined;
  const backendId =
    input.backendId?.trim() ||
    agent?.backendId ||
    state.backends.active ||
    state.backends.items[0]?.id ||
    'claude';
  const backend = state.backends.items.find((b) => b.id === backendId);
  const id = allocateStepId(existingSteps);
  const cleanLabel = input.label?.trim() || agent?.name || backend?.name || backendId;
  const after = dedupeIds(input.after, existingIds);
  const model = input.model?.trim() || agent?.model;
  const reasoningEffort = input.reasoningEffort?.trim() || agent?.reasoningEffort;
  const permission = input.permission ?? agent?.tools.permissionPreset;
  const rolePrompt = input.rolePrompt?.trim();

  const step: WorkflowStepSpec = {
    id,
    label: cleanLabel,
    backendId,
    ...(input.agentId?.trim() ? { agentId: input.agentId.trim() } : {}),
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(permission ? { permission } : {}),
    ...(rolePrompt ? { rolePrompt } : {}),
    ...(after.length > 0 ? { after } : {}),
  };

  writeActiveWorkflowDraft({
    steps: [...existingSteps, step],
    mode: current?.mode ?? 'guided',
    ...(current?.recipeName ? { recipeName: current.recipeName } : {}),
    selectedStepId: id,
  });

  return step;
}

export function updateWorkflowDraftStep(
  id: string,
  patch: Partial<Omit<WorkflowStepSpec, 'id'>>,
): void {
  const current = getState().workflowDraft;
  if (!current) return;

  const validIds = new Set(current.steps.map((s) => s.id));
  let changed = false;
  const nextSteps = current.steps.map((step) => {
    if (step.id !== id) return step;
    changed = true;

    const label = patch.label !== undefined ? patch.label : step.label;
    const backendId = patch.backendId !== undefined ? patch.backendId : step.backendId;
    const agentId = patch.agentId !== undefined ? patch.agentId : step.agentId;
    const model = patch.model !== undefined ? patch.model : step.model;
    const reasoningEffort = patch.reasoningEffort !== undefined ? patch.reasoningEffort : step.reasoningEffort;
    const permission = patch.permission !== undefined ? patch.permission : step.permission;
    const rolePrompt = patch.rolePrompt !== undefined ? patch.rolePrompt : step.rolePrompt;
    const rawAfter = patch.after !== undefined ? patch.after : step.after;
    const after = dedupeIds(rawAfter, validIds, id);
    const rawTargetPaths = patch.targetPaths !== undefined ? patch.targetPaths : step.targetPaths;
    const targetPaths = rawTargetPaths
      ? [...new Set(rawTargetPaths.map((p) => p.trim()).filter((p) => p.length > 0))]
      : undefined;

    return {
      id: step.id,
      label,
      backendId,
      ...(agentId ? { agentId } : {}),
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(permission ? { permission } : {}),
      ...(rolePrompt ? { rolePrompt } : {}),
      ...(after.length > 0 ? { after } : {}),
      ...(targetPaths && targetPaths.length > 0 ? { targetPaths } : {}),
    };
  });

  if (!changed) return;
  writeActiveWorkflowDraft({
    ...current,
    steps: nextSteps,
  });
}

export function removeWorkflowDraftStep(id: string): void {
  const current = getState().workflowDraft;
  if (!current) return;

  const remaining = current.steps.filter((s) => s.id !== id);
  if (remaining.length === current.steps.length) return;
  if (remaining.length === 0) {
    writeActiveWorkflowDraft(undefined);
    return;
  }

  const nextSteps = remaining.map((step) => {
    if (!step.after || !step.after.includes(id)) return step;
    const filtered = step.after.filter((dep) => dep !== id);
    if (filtered.length > 0) return { ...step, after: filtered };
    const { after: _removed, ...rest } = step;
    return rest;
  });

  const selectedStepId =
    current.selectedStepId === id ? nextSteps[0]?.id : current.selectedStepId;

  writeActiveWorkflowDraft({
    ...current,
    steps: nextSteps,
    ...(selectedStepId ? { selectedStepId } : {}),
  });
}

export function selectWorkflowDraftStep(id: string | undefined): void {
  const current = getState().workflowDraft;
  if (!current) return;
  const { selectedStepId: _prev, ...rest } = current;
  writeActiveWorkflowDraft({
    ...rest,
    ...(id ? { selectedStepId: id } : {}),
  });
}

export function clearWorkflowDraft(): void {
  writeActiveWorkflowDraft(undefined);
}

export function saveWorkflowRecipe(input: {
  readonly id?: string;
  readonly name: string;
  readonly title: string;
  readonly description?: string;
  readonly mode: OrchestrationExecutionMode;
  readonly steps: readonly WorkflowStepSpec[];
  readonly formation?: OrchestrationFormation;
  readonly standingOrders?: StandingOrders;
}): WorkflowRecipe | undefined {
  const slug = normalizeRecipeSlug(input.name);
  if (!slug || input.steps.length === 0) return undefined;

  const recipeId = input.id?.trim() || slug;
  const cleanTitle = input.title.trim() || slug;
  const cleanDesc = input.description?.trim();

  const recipe: WorkflowRecipe = {
    id: recipeId,
    name: slug,
    title: cleanTitle,
    ...(cleanDesc ? { description: cleanDesc } : {}),
    mode: input.mode,
    steps: input.steps.map((s) => {
      const targetPaths = s.targetPaths?.filter((p) => p.trim().length > 0);
      return {
        ...s,
        label: s.label.trim() || s.backendId,
        ...(targetPaths && targetPaths.length > 0 ? { targetPaths: [...targetPaths] } : {}),
      };
    }),
    ...(input.formation ? { formation: input.formation } : {}),
    ...(input.standingOrders ? { standingOrders: input.standingOrders } : {}),
    builtin: false,
  };

  const state = getState();
  const baseOrch = state.preferences.orchestration ?? DEFAULT_ORCHESTRATION_PREFS;
  const existing = baseOrch.recipes ?? [];
  const exists = existing.some((r) => r.id === recipeId || r.name === slug);
  const nextRecipes = exists
    ? existing.map((r) => (r.id === recipeId || r.name === slug ? recipe : r))
    : [...existing, recipe];

  const nextOrchestration: OrchestrationPreferences = {
    ...baseOrch,
    recipes: nextRecipes,
  };

  set({
    preferences: {
      ...state.preferences,
      orchestration: nextOrchestration,
    },
  });

  postToHost({
    type: 'setPreferences',
    payload: {
      orchestration: nextOrchestration,
    },
  });

  return recipe;
}

export function deleteWorkflowRecipe(recipeId: string): void {
  const state = getState();
  const baseOrch = state.preferences.orchestration ?? DEFAULT_ORCHESTRATION_PREFS;
  const existing = baseOrch.recipes ?? [];
  const nextRecipes = existing.filter((r) => r.id !== recipeId);
  if (nextRecipes.length === existing.length) return;

  const nextOrchestration: OrchestrationPreferences = {
    ...baseOrch,
    recipes: nextRecipes,
  };

  set({
    preferences: {
      ...state.preferences,
      orchestration: nextOrchestration,
    },
  });

  postToHost({
    type: 'setPreferences',
    payload: {
      orchestration: nextOrchestration,
    },
  });
}
