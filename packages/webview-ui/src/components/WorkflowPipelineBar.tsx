/**
 * Composer 上方的紧凑多智能体编排流条（Inline Pipeline Bar）：
 * - 顶部栏：左侧展示「编排流」与当前配方斜杠名，右侧提供模式切换（主控编排 / 直跑 DAG）、画布、存为配方与清空；
 * - 底部节点轨：全宽按拓扑层级渲染串行（→）与并行（‖）节点胶囊，尾部附带「添加节点 / 载入配方」入口；
 * - 点击任意节点打开 Popover 调整名称、底层运行时、模型、权限、上游依赖（after）与角色说明。
 */
import { useEffect, useMemo, useState } from 'react';
import type {
  ModelOption,
  OrchestrationFormation,
  SubSessionPermissionPreset,
  WorkflowRecipe,
  WorkflowStepSpec,
} from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { ScrollArea } from '@/components/ui/scroll-area';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { useT } from '../i18n.ts';
import { cn } from '../lib/utils.ts';
import {
  getBuiltinWorkflowRecipes,
  normalizeRecipeSlug,
  topologicalOrderSteps,
} from '../lib/workflowOrchestration.ts';
import {
  addWorkflowDraftStep,
  clearWorkflowDraft,
  deleteWorkflowRecipe,
  loadWorkflowRecipe,
  removeWorkflowDraftStep,
  saveWorkflowRecipe,
  selectWorkflowDraftStep,
  setRightPanelOpen,
  setWorkflowDraft,
  setWorkflowDraftMode,
  showToast,
  updateWorkflowDraftStep,
  useView,
} from '../store.ts';
import { postToHost } from '../vscode.ts';
import { ValuePill } from './beautifului/index.ts';
import { BackendLogo } from './BackendLogo.tsx';
import {
  applyFormationToSteps,
  BriefingConfirmDialog,
  DEFAULT_STANDING_ORDERS,
  FormationPresetBar,
  setDraftFormation,
  setDraftStandingOrders,
  StandingOrdersPopover,
  useDraftOrchestrationConfig,
} from './BriefingConfirmDialog.tsx';
import {
  ArrowRightIcon,
  CloseIcon,
  GitBranchIcon,
  LayersIcon,
  NetworkIcon,
  PlusIcon,
  SaveIcon,
  ShieldCheckIcon,
  TrashIcon,
  WorkflowIcon,
  ZapIcon,
} from './icons.tsx';
import { ModelPicker } from './ModelPicker.tsx';

let nextFlowModelFetchId = 400_000;

function parseTargetPaths(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,，]/u)) {
    const clean = part.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 64) break;
  }
  return out;
}

/** 按拓扑深度将节点分组，便于在紧凑单行中直观呈现并行（‖）与串行（→）关系。 */
function buildStepLayers(steps: readonly WorkflowStepSpec[]): readonly (readonly WorkflowStepSpec[])[] {
  const ordered = topologicalOrderSteps(steps);
  if (ordered.length === 0) return [];
  const stepIds = new Set(ordered.map((s) => s.id));
  const depthMap = new Map<string, number>();
  const layers: WorkflowStepSpec[][] = [];

  for (const step of ordered) {
    let depth = 0;
    for (const depId of step.after ?? []) {
      if (!stepIds.has(depId) || depId === step.id) continue;
      const depDepth = depthMap.get(depId);
      if (depDepth !== undefined) {
        depth = Math.max(depth, depDepth + 1);
      }
    }
    depthMap.set(step.id, depth);
    while (layers.length <= depth) layers.push([]);
    layers[depth]!.push(step);
  }

  return layers.filter((layer) => layer.length > 0);
}

/** 找出所有从 `stepId` 出发可达的下游节点 ID，避免在 `after` 依赖中成环。 */
function collectDescendants(stepId: string, steps: readonly WorkflowStepSpec[]): ReadonlySet<string> {
  const children = new Map<string, string[]>();
  for (const s of steps) {
    for (const dep of s.after ?? []) {
      const list = children.get(dep);
      if (list) list.push(s.id);
      else children.set(dep, [s.id]);
    }
  }
  const visited = new Set<string>();
  const queue: string[] = [...(children.get(stepId) ?? [])];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (visited.has(cur) || cur === stepId) continue;
    visited.add(cur);
    for (const next of children.get(cur) ?? []) {
      if (!visited.has(next)) queue.push(next);
    }
  }
  return visited;
}

/** 返回当前没有被其他节点依赖的叶子节点 ID。 */
function collectLeafIds(steps: readonly WorkflowStepSpec[]): string[] {
  const hasDependents = new Set<string>();
  for (const s of steps) {
    for (const dep of s.after ?? []) {
      hasDependents.add(dep);
    }
  }
  const leaves = steps.filter((s) => !hasDependents.has(s.id)).map((s) => s.id);
  return leaves.length > 0 ? leaves : steps.length > 0 ? [steps[steps.length - 1]!.id] : [];
}

function StepEditorContent({
  step,
  allSteps,
  onClose,
}: {
  readonly step: WorkflowStepSpec;
  readonly allSteps: readonly WorkflowStepSpec[];
  readonly onClose: () => void;
}) {
  const t = useT();
  const backends = useView((s) => s.backends);
  const storeModels = useView((s) => s.models);
  const providers = useView((s) => s.providers.items);
  const backendModelsCache = useView((s) => s.backendModelsCache);
  const agents = useView((s) => s.workbench.agents);
  const [modelFetch, setModelFetch] = useState<
    { readonly requestId: number; readonly backendId: string } | undefined
  >();
  const [targetPathsDraft, setTargetPathsDraft] = useState(() => (step.targetPaths ?? []).join(', '));

  useEffect(() => {
    setTargetPathsDraft((step.targetPaths ?? []).join(', '));
  }, [step.id]);

  const patchStep = (patch: Partial<Omit<WorkflowStepSpec, 'id'>>) => {
    updateWorkflowDraftStep(step.id, patch);
  };

  const requestModelsForBackend = (targetBackendId: string) => {
    if (targetBackendId === backends.active) {
      setModelFetch(undefined);
      return;
    }
    const cached = backendModelsCache[targetBackendId];
    if (!cached || cached.models.options.length === 0) {
      const requestId = ++nextFlowModelFetchId;
      setModelFetch({ requestId, backendId: targetBackendId });
      postToHost({
        type: 'fetchBackendModels',
        payload: { requestId, backendId: targetBackendId },
      });
    } else {
      setModelFetch(undefined);
    }
  };

  useEffect(() => {
    requestModelsForBackend(step.backendId);
    // 仅在切换目标底层时触发模型列表拉取
  }, [step.backendId]);

  const cachedModels =
    step.backendId !== backends.active ? backendModelsCache[step.backendId] : undefined;
  const modelsLoading = Boolean(
    modelFetch &&
      modelFetch.backendId === step.backendId &&
      (!cachedModels || cachedModels.requestId < modelFetch.requestId),
  );

  useEffect(() => {
    if (!modelFetch || modelFetch.backendId !== step.backendId) return;
    if (!cachedModels || cachedModels.requestId < modelFetch.requestId) return;
    setModelFetch(undefined);
  }, [modelFetch, step.backendId, cachedModels]);

  const modelOptions = useMemo<readonly ModelOption[]>(() => {
    const targetBackendId = step.backendId;
    const seen = new Set<string>();
    const list: ModelOption[] = [];
    for (const p of providers.filter((item) => item.boundBackendIds.includes(targetBackendId))) {
      for (const m of p.models) {
        const key = `${p.id}::${m.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        list.push({
          provider: p.id,
          model: m.id,
          name: m.name || m.id,
          group: p.name,
          efforts: (m.efforts ?? []).map((id) => ({ id, name: id })),
        });
      }
    }
    const runtimeOptions =
      targetBackendId === backends.active
        ? storeModels.options
        : (cachedModels?.models.options ?? []);
    for (const m of runtimeOptions) {
      const key = `${m.provider}::${m.model}`;
      if (seen.has(key)) continue;
      seen.add(key);
      list.push(m);
    }
    return list;
  }, [step.backendId, backends.active, providers, storeModels.options, cachedModels]);

  const descendants = useMemo(
    () => collectDescendants(step.id, allSteps),
    [step.id, allSteps],
  );
  const candidateDeps = useMemo(
    () => allSteps.filter((other) => other.id !== step.id && !descendants.has(other.id)),
    [allSteps, step.id, descendants],
  );

  const selectValue = step.agentId ? `agent:${step.agentId}` : `backend:${step.backendId}`;
  const selectedDeps = new Set(step.after ?? []);

  const handleTargetChange = (raw: string) => {
    if (raw.startsWith('agent:')) {
      const agentId = raw.slice('agent:'.length);
      const agent = agents.find((a) => a.id === agentId);
      if (!agent) return;
      patchStep({
        backendId: agent.backendId,
        agentId: agent.id,
        label: agent.name,
        ...(agent.model ? { model: agent.model } : { model: '' }),
        ...(agent.reasoningEffort ? { reasoningEffort: agent.reasoningEffort } : { reasoningEffort: '' }),
        permission: agent.tools.permissionPreset,
      });
      requestModelsForBackend(agent.backendId);
      return;
    }
    const backendId = raw.startsWith('backend:') ? raw.slice('backend:'.length) : raw;
    patchStep({
      backendId,
      agentId: '',
      model: '',
      reasoningEffort: '',
    });
    requestModelsForBackend(backendId);
  };

  const toggleDependency = (depId: string) => {
    const next = selectedDeps.has(depId)
      ? (step.after ?? []).filter((id) => id !== depId)
      : [...(step.after ?? []), depId];
    patchStep({ after: next });
  };

  const handleAddDownstream = () => {
    const defaultBackend = backends.active || backends.items[0]?.id || step.backendId;
    addWorkflowDraftStep({
      backendId: defaultBackend,
      after: [step.id],
    });
    onClose();
  };

  const handleDelete = () => {
    removeWorkflowDraftStep(step.id);
    onClose();
  };

  return (
    <div className="flex flex-col gap-3" data-testid={`flow-step-editor-${step.id}`}>
      <div className="flex flex-col gap-1">
        <label className="text-caption font-medium text-ink-2">{t('composer.flowStepLabel')}</label>
        <Input
          size="sm"
          value={step.label}
          data-testid={`flow-step-label-input-${step.id}`}
          onChange={(e) => patchStep({ label: e.target.value })}
        />
      </div>

      <div className="flex flex-col gap-1">
        <label className="text-caption font-medium text-ink-2">{t('composer.flowStepRuntime')}</label>
        <Select value={selectValue} onValueChange={handleTargetChange}>
          <SelectTrigger size="sm" className="w-full" data-testid={`flow-step-runtime-${step.id}`}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {backends.items.map((b) => (
              <SelectItem key={`backend:${b.id}`} value={`backend:${b.id}`}>
                <span className="inline-flex items-center gap-1.5">
                  <BackendLogo backend={b} size="sm" />
                  <span>{b.name}</span>
                </span>
              </SelectItem>
            ))}
            {agents.map((a) => (
              <SelectItem key={`agent:${a.id}`} value={`agent:${a.id}`}>
                <span className="inline-flex items-center gap-1.5">
                  <BackendLogo backend={{ id: a.backendId, name: a.name }} size="sm" />
                  <span>{a.name}</span>
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <ModelPicker
            disabled={false}
            value={
              step.model
                ? {
                    model: step.model,
                    ...(step.reasoningEffort ? { reasoningEffort: step.reasoningEffort } : {}),
                  }
                : undefined
            }
            options={modelOptions}
            loading={modelsLoading}
            hideChannelSwitcher
            placeholder={t('composer.delegateDefaultModel')}
            testId={`flow-step-model-${step.id}`}
            onSelect={(next) =>
              patchStep({
                model: next.model,
                ...(next.reasoningEffort ? { reasoningEffort: next.reasoningEffort } : { reasoningEffort: '' }),
              })
            }
          />
        </div>
        <Select
          value={step.permission ?? 'workspace-write'}
          onValueChange={(value) =>
            patchStep({ permission: value as SubSessionPermissionPreset })
          }
        >
          <SelectTrigger size="sm" className="w-32 shrink-0" data-testid={`flow-step-permission-${step.id}`}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="read-only">{t('composer.delegatePermReadOnly')}</SelectItem>
            <SelectItem value="workspace-write">{t('composer.delegatePermWrite')}</SelectItem>
            <SelectItem value="danger-full-access">{t('composer.delegatePermFull')}</SelectItem>
          </SelectContent>
        </Select>
      </div>

      {candidateDeps.length > 0 ? (
        <div className="flex flex-col gap-1">
          <span className="text-caption font-medium text-ink-2">{t('composer.flowStepAfter')}</span>
          <div className="flex flex-wrap gap-1">
            {candidateDeps.map((dep) => {
              const active = selectedDeps.has(dep.id);
              return (
                <Button
                  key={dep.id}
                  type="button"
                  size="xs"
                  variant={active ? 'secondary' : 'outline'}
                  aria-pressed={active}
                  data-testid={`flow-step-after-${step.id}-${dep.id}`}
                  onClick={() => toggleDependency(dep.id)}
                >
                  {dep.label}
                </Button>
              );
            })}
          </div>
        </div>
      ) : null}

      <div className="flex flex-col gap-1">
        <label className="text-caption font-medium text-ink-2">
          {t('orchestration.step.targetPaths')}
        </label>
        <Input
          size="sm"
          className="font-mono"
          placeholder={t('orchestration.step.targetPathsPlaceholder')}
          value={targetPathsDraft}
          data-testid={`flow-step-target-paths-${step.id}`}
          onChange={(e) => {
            const raw = e.target.value;
            setTargetPathsDraft(raw);
            patchStep({ targetPaths: parseTargetPaths(raw) });
          }}
          onBlur={() => {
            const parsed = parseTargetPaths(targetPathsDraft);
            setTargetPathsDraft(parsed.join(', '));
            patchStep({ targetPaths: parsed });
          }}
        />
      </div>

      <div className="flex flex-col gap-1">
        <label className="text-caption font-medium text-ink-2">{t('composer.flowStepRole')}</label>
        <Textarea
          rows={2}
          className="min-h-14 resize-none text-caption"
          placeholder={t('composer.flowStepRolePlaceholder')}
          value={step.rolePrompt ?? ''}
          data-testid={`flow-step-role-${step.id}`}
          onChange={(e) => patchStep({ rolePrompt: e.target.value })}
        />
      </div>

      <div className="flex items-center justify-between gap-2 border-t border-line/60 pt-2">
        <Button
          type="button"
          size="xs"
          variant="secondary"
          data-testid={`flow-step-add-downstream-${step.id}`}
          onClick={handleAddDownstream}
        >
          <PlusIcon className="size-3" />
          <span>{t('composer.flowAddDownstream')}</span>
        </Button>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          className="text-red hover:bg-red-tint hover:text-red"
          data-testid={`flow-step-delete-${step.id}`}
          onClick={handleDelete}
        >
          <TrashIcon className="size-3" />
          <span>{t('composer.flowStepDelete')}</span>
        </Button>
      </div>
    </div>
  );
}

export function WorkflowPipelineBar({
  goalText,
  onClearDelegate,
}: {
  readonly goalText?: string;
  readonly onClearDelegate?: () => void;
} = {}) {
  const t = useT();
  const draft = useView((s) => s.workflowDraft);
  const session = useView((s) => s.session);
  const tabKey = useView((s) => s.tabs.active);
  const backends = useView((s) => s.backends);
  const locale = useView((s) => s.locale);
  const savedRecipes = useView((s) => s.preferences.orchestration?.recipes);
  const defaultStandingOrders = useView((s) => s.preferences.orchestration?.defaultStandingOrders);
  const draftConfig = useDraftOrchestrationConfig();
  const effectiveStandingOrders =
    draftConfig.standingOrders ?? defaultStandingOrders ?? DEFAULT_STANDING_ORDERS;

  const [editingStepId, setEditingStepId] = useState<string | undefined>();
  const [addOpen, setAddOpen] = useState(false);
  const [saveOpen, setSaveOpen] = useState(false);
  const [recipeName, setRecipeName] = useState('');
  const [recipeTitle, setRecipeTitle] = useState('');

  const allRecipes = useMemo<readonly WorkflowRecipe[]>(() => {
    const saved = savedRecipes ?? [];
    const savedNames = new Set(saved.map((r) => r.name.toLowerCase()));
    const builtins = getBuiltinWorkflowRecipes(locale).filter(
      (b) => !savedNames.has(b.name.toLowerCase()),
    );
    return [...saved, ...builtins];
  }, [savedRecipes, locale]);

  const backendNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const b of backends.items) map.set(b.id, b.name);
    return map;
  }, [backends.items]);

  const layers = useMemo(() => (draft ? buildStepLayers(draft.steps) : []), [draft]);

  if (!draft || draft.steps.length === 0) return null;

  const isDirect = draft.mode === 'direct';

  const openSavePopover = (open: boolean) => {
    setSaveOpen(open);
    if (open) {
      setRecipeName(draft.recipeName ?? '');
      setRecipeTitle(draft.recipeName ? draft.recipeName : draft.steps.map((s) => s.label).join(' → '));
    }
  };

  const handleSaveRecipe = () => {
    const saved = saveWorkflowRecipe({
      name: recipeName,
      title: recipeTitle,
      mode: draft.mode,
      steps: draft.steps,
      ...(draftConfig.formation ? { formation: draftConfig.formation } : {}),
      standingOrders: effectiveStandingOrders,
    });
    if (!saved) return;
    showToast('info', t('composer.flowRecipeSaved', saved.name));
    setSaveOpen(false);
  };

  const handleAddParallel = () => {
    const defaultBackend = backends.active || backends.items[0]?.id || 'claude';
    addWorkflowDraftStep({ backendId: defaultBackend, after: [] });
    setAddOpen(false);
  };

  const handleAddDownstream = () => {
    const defaultBackend = backends.active || backends.items[0]?.id || 'claude';
    addWorkflowDraftStep({ backendId: defaultBackend, after: collectLeafIds(draft.steps) });
    setAddOpen(false);
  };

  const handleApplyRecipe = (recipe: WorkflowRecipe) => {
    onClearDelegate?.();
    loadWorkflowRecipe(recipe);
    if (recipe.formation) setDraftFormation(recipe.formation);
    if (recipe.standingOrders) setDraftStandingOrders(recipe.standingOrders);
    setAddOpen(false);
  };

  const handleSelectFormation = (formation: OrchestrationFormation) => {
    setDraftFormation(formation);
    setWorkflowDraft({
      ...draft,
      steps: applyFormationToSteps(draft.steps, formation),
    });
  };

  const handlePrepareBriefing = () => {
    const resolvedGoal =
      goalText?.trim() ||
      draft.recipeName ||
      session.title ||
      draft.steps.map((s) => s.label).join(' → ') ||
      t('orchestration.briefing.title');
    postToHost({
      type: 'prepareOrchestrationBriefing',
      payload: {
        goal: resolvedGoal,
        ...(draftConfig.formation ? { formation: draftConfig.formation } : {}),
        steps: draft.steps.slice(0, 12).map((s) => ({
          ...s,
          label: s.label.trim() || s.backendId,
          ...(s.after ? { after: [...s.after] } : {}),
          ...(s.targetPaths && s.targetPaths.length > 0 ? { targetPaths: [...s.targetPaths] } : {}),
        })),
        standingOrders: effectiveStandingOrders,
        ...(session.id ? { parentSessionId: session.id } : {}),
        ...(tabKey ? { parentTabKey: tabKey } : {}),
      },
    });
  };

  return (
    <div
      data-testid="composer-flow-bar"
      className="mx-0.5 mb-1.5 flex flex-col overflow-hidden rounded-xl border border-brand/20 bg-accent-tint/35 text-caption dark:border-brand/25 dark:bg-accent-tint/30"
    >
      {/* 顶部栏：左侧标识 + 配方名，右侧模式切换 / 画布 / 存为配方 / 清空 */}
      <div className="flex min-w-0 items-center justify-between gap-2 px-2.5 py-1.5">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 text-accent-ink">
          <WorkflowIcon className="size-3.5 shrink-0" />
          <span
            className={cn(
              'shrink-0 font-medium leading-none',
              draft.recipeName && '@max-[420px]/composer:hidden',
            )}
          >
            {t('composer.flowBarTitle')}
          </span>
          {draft.recipeName ? (
            <ValuePill
              tone="neutral"
              className="min-w-0 max-w-full font-mono text-micro"
              title={`/${draft.recipeName}`}
            >
              <span className="truncate">/{draft.recipeName}</span>
            </ValuePill>
          ) : null}
        </div>

        {/* 右侧操作簇（统一 size="xs" / "icon-xs"） */}
        <div className="flex shrink-0 items-center gap-0.5">
          <Button
            type="button"
            variant={isDirect ? 'secondary' : 'ghost'}
            size="xs"
            className={cn(!isDirect && 'text-ink-2 hover:text-ink')}
            data-testid="flow-mode-toggle"
            aria-pressed={isDirect}
            title={isDirect ? t('composer.flowModeDirectHint') : t('composer.flowModeGuidedHint')}
            onClick={() => setWorkflowDraftMode(isDirect ? 'guided' : 'direct')}
          >
            {isDirect ? <ZapIcon className="size-3 shrink-0" /> : <WorkflowIcon className="size-3 shrink-0" />}
            <span>{isDirect ? t('composer.flowModeDirect') : t('composer.flowModeGuided')}</span>
          </Button>

          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="text-ink-2 hover:text-ink @max-[480px]/composer:w-6 @max-[480px]/composer:gap-0 @max-[480px]/composer:px-0 @max-[480px]/composer:has-[>svg]:px-0"
            data-testid="flow-open-briefing"
            aria-label={t('orchestration.briefing.title')}
            title={t('orchestration.briefing.title')}
            onClick={handlePrepareBriefing}
          >
            <ShieldCheckIcon className="size-3 shrink-0" />
            <span className="@max-[480px]/composer:hidden">{t('orchestration.briefing.title')}</span>
          </Button>

          <StandingOrdersPopover
            value={effectiveStandingOrders}
            onChange={setDraftStandingOrders}
          />

          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="text-ink-2 hover:text-ink @max-[480px]/composer:w-6 @max-[480px]/composer:gap-0 @max-[480px]/composer:px-0 @max-[480px]/composer:has-[>svg]:px-0"
            data-testid="flow-open-canvas"
            aria-label={t('composer.flowOpenCanvas')}
            title={t('composer.flowOpenCanvas')}
            onClick={() => setRightPanelOpen(true, 'canvas')}
          >
            <NetworkIcon className="size-3 shrink-0" />
            <span className="@max-[480px]/composer:hidden">{t('composer.flowOpenCanvas')}</span>
          </Button>

          <Popover open={saveOpen} onOpenChange={openSavePopover}>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="text-ink-2 hover:text-ink @max-[480px]/composer:w-6 @max-[480px]/composer:gap-0 @max-[480px]/composer:px-0 @max-[480px]/composer:has-[>svg]:px-0"
                data-testid="flow-save-recipe"
                aria-label={t('composer.flowSaveRecipe')}
                title={t('composer.flowSaveRecipe')}
              >
                <SaveIcon className="size-3 shrink-0" />
                <span className="@max-[480px]/composer:hidden">{t('composer.flowSaveRecipe')}</span>
              </Button>
            </PopoverTrigger>
            <PopoverContent
              side="top"
              align="end"
              sideOffset={6}
              className="w-64 max-w-[calc(100vw-24px)] rounded-xl p-3 shadow-overlay"
            >
              <div className="flex flex-col gap-2.5" data-testid="flow-save-recipe-popover">
                <div className="flex flex-col gap-1">
                  <label className="text-caption font-medium text-ink-2">
                    {t('composer.flowRecipeName')}
                  </label>
                  <Input
                    size="sm"
                    placeholder="plan-code-review"
                    value={recipeName}
                    data-testid="flow-recipe-name-input"
                    onChange={(e) => setRecipeName(e.target.value)}
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label className="text-caption font-medium text-ink-2">
                    {t('composer.flowRecipeTitle')}
                  </label>
                  <Input
                    size="sm"
                    value={recipeTitle}
                    data-testid="flow-recipe-title-input"
                    onChange={(e) => setRecipeTitle(e.target.value)}
                  />
                </div>
                <Button
                  type="button"
                  size="sm"
                  disabled={!normalizeRecipeSlug(recipeName)}
                  data-testid="flow-recipe-save-confirm"
                  onClick={handleSaveRecipe}
                >
                  {t('composer.flowRecipeSaveConfirm')}
                </Button>
              </div>
            </PopoverContent>
          </Popover>

          <span aria-hidden="true" className="mx-0.5 h-3.5 w-px shrink-0 bg-line/60" />

          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="text-ink-2 hover:text-ink"
            aria-label={t('composer.flowClear')}
            title={t('composer.flowClear')}
            data-testid="flow-clear"
            onClick={() => clearWorkflowDraft()}
          >
            <CloseIcon className="size-3" />
          </Button>
        </div>
      </div>

      {/* 底部节点轨：全宽展示拓扑节点链（串行 → / 并行 ‖）+ 尾部添加节点/配方按钮 */}
      <div
        data-testid="composer-flow-steps"
        className="flex flex-wrap items-center gap-1.5 border-t border-line/50 bg-canvas/35 px-2.5 py-2 dark:border-white/[0.06] dark:bg-page/25"
      >
        {layers.map((layer, layerIndex) => (
          <div key={layerIndex} className="inline-flex max-w-full flex-wrap items-center gap-1.5">
            {layerIndex > 0 ? (
              <ArrowRightIcon className="size-3 shrink-0 text-ink-3" aria-hidden="true" />
            ) : null}
            <div
              className={cn(
                'inline-flex max-w-full flex-wrap items-center gap-1',
                layer.length > 1 && 'rounded-lg bg-surface/60 p-0.5 ring-1 ring-inset ring-line/65',
              )}
            >
              {layer.map((step, stepIndex) => {
                const backendName = backendNameMap.get(step.backendId) ?? step.backendId;
                const isSelected = draft.selectedStepId === step.id;
                return (
                  <div key={step.id} className="inline-flex min-w-0 items-center gap-1">
                    {stepIndex > 0 ? (
                      <span aria-hidden="true" className="px-0.5 text-micro font-medium text-ink-3">
                        ‖
                      </span>
                    ) : null}
                    <Popover
                      open={editingStepId === step.id}
                      onOpenChange={(open) => {
                        setEditingStepId(open ? step.id : undefined);
                        if (open) selectWorkflowDraftStep(step.id);
                      }}
                    >
                      <PopoverTrigger asChild>
                        <button
                          type="button"
                          data-testid={`flow-step-chip-${step.id}`}
                          className={cn(
                            'inline-flex h-6 max-w-44 min-w-0 items-center gap-1.5 rounded-chip bg-surface px-2 text-caption leading-none text-ink shadow-hairline transition-[background-color,box-shadow,transform] duration-100 hover:bg-hover active:scale-[0.98]',
                            isSelected && 'ring-1 ring-brand/70',
                          )}
                        >
                          <BackendLogo backend={{ id: step.backendId, name: backendName }} size="sm" />
                          <span className="truncate font-medium">{step.label}</span>
                          {step.model ? (
                            <span className="max-w-20 truncate font-mono text-micro text-ink-3">
                              {step.model}
                            </span>
                          ) : null}
                        </button>
                      </PopoverTrigger>
                      <PopoverContent
                        side="top"
                        align="start"
                        sideOffset={8}
                        className="w-72 max-w-[calc(100vw-24px)] rounded-xl p-3 shadow-overlay"
                      >
                        <StepEditorContent
                          step={step}
                          allSteps={draft.steps}
                          onClose={() => setEditingStepId(undefined)}
                        />
                      </PopoverContent>
                    </Popover>
                  </div>
                );
              })}
            </div>
          </div>
        ))}

        {/* 尾部添加节点 / 载入配方入口 */}
        <Popover open={addOpen} onOpenChange={setAddOpen}>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="rounded-chip border border-dashed border-line-strong/80 text-ink-3 hover:border-brand/50 hover:bg-surface/80 hover:text-ink"
              data-testid="flow-add-step"
              aria-label={t('composer.flowAddStep')}
              title={t('composer.flowAddStep')}
            >
              <PlusIcon className="size-3" />
            </Button>
          </PopoverTrigger>
          <PopoverContent
            side="top"
            align="start"
            sideOffset={6}
            className="w-60 max-w-[calc(100vw-24px)] rounded-xl p-1.5 shadow-overlay"
          >
            <div className="flex flex-col gap-0.5">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="w-full justify-start"
                data-testid="flow-add-parallel"
                onClick={handleAddParallel}
              >
                <LayersIcon className="size-3.5 text-ink-3" />
                <span>{t('composer.flowAddParallel')}</span>
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="w-full justify-start"
                data-testid="flow-add-downstream"
                onClick={handleAddDownstream}
              >
                <GitBranchIcon className="size-3.5 text-ink-3" />
                <span>{t('composer.flowAddDownstream')}</span>
              </Button>
              {allRecipes.length > 0 ? (
                <>
                  <div className="my-1 border-t border-line/60" />
                  <ScrollArea className="max-h-44">
                    <div className="flex flex-col gap-0.5">
                      {allRecipes.map((recipe) => (
                        <div key={recipe.id} className="flex items-center gap-0.5">
                          <Button
                            type="button"
                            variant="ghost"
                            size="xs"
                            className="min-w-0 flex-1 justify-start"
                            data-testid={`flow-recipe-item-${recipe.name}`}
                            onClick={() => handleApplyRecipe(recipe)}
                          >
                            <span className="truncate font-mono text-ink-3">/{recipe.name}</span>
                            <span className="truncate text-ink">{recipe.title}</span>
                          </Button>
                          {!recipe.builtin ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              aria-label={t('composer.flowRecipeDelete')}
                              title={t('composer.flowRecipeDelete')}
                              onClick={() => deleteWorkflowRecipe(recipe.id)}
                            >
                              <TrashIcon className="size-3 text-ink-3" />
                            </Button>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  </ScrollArea>
                </>
              ) : null}
            </div>
          </PopoverContent>
        </Popover>

        <span aria-hidden="true" className="mx-0.5 h-3.5 w-px shrink-0 bg-line/55" />
        <FormationPresetBar
          value={draftConfig.formation}
          onSelect={handleSelectFormation}
        />
      </div>
      <BriefingConfirmDialog executeMode={draft.mode} />
    </div>
  );
}
