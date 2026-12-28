/**
 * 编排战前 Briefing 冲突预检确认框（P1-6）：
 * - 通过轻量挂载权选举确保全应用同一时间最多渲染一个 Dialog 实例；
 * - 展示阵型、执行轮次、预估耗时/费用区间（`tabular-nums`）、告警与分轮次步骤；
 * - 逐行展示并发文件冲突，支持选择消解策略（指定负责方 / 改为串行 / 隔离 Worktree）；
 * - 导出阵型预设重排工具与共享 Standing Orders / 阵型状态 hook，供工具条与画布复用。
 */
import { useEffect, useId, useMemo, useState, useSyncExternalStore } from 'react';
import type {
  BriefingConflict,
  BriefingConflictResolution,
  OrchestrationFormation,
  StandingOrders,
  WorkflowStepSpec,
} from '@harness-deck/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { ScrollArea } from '@/components/ui/scroll-area';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { useT } from '../i18n.ts';
import { cn } from '../lib/utils.ts';
import { clearOrchestrationBriefingLocal, useView } from '../store.ts';
import { postToHost } from '../vscode.ts';
import { AlertTriangleIcon, ClockIcon, CoinsIcon, LayersIcon, PlayIcon, SlidersIcon } from './icons.tsx';

/** 4 种编排阵型一键预设。 */
export const ORCHESTRATION_FORMATIONS: readonly OrchestrationFormation[] = [
  'relay',
  'pincer',
  'race',
  'cover',
];

/** 按所选阵型重排步骤的 `after` 依赖拓扑。 */
export function applyFormationToSteps(
  steps: readonly WorkflowStepSpec[],
  formation: OrchestrationFormation,
): readonly WorkflowStepSpec[] {
  if (steps.length <= 1) return steps.map((s) => ({ ...s, after: [] }));
  switch (formation) {
    case 'relay':
      return steps.map((step, idx) => ({
        ...step,
        after: idx === 0 ? [] : [steps[idx - 1]!.id],
      }));
    case 'race':
      return steps.map((step) => ({ ...step, after: [] }));
    case 'pincer': {
      if (steps.length === 2) {
        return steps.map((step) => ({ ...step, after: [] }));
      }
      const flankIds = steps.slice(0, -1).map((s) => s.id);
      return steps.map((step, idx) => ({
        ...step,
        after: idx === steps.length - 1 ? flankIds : [],
      }));
    }
    case 'cover':
      return steps.map((step, idx) => ({
        ...step,
        after: idx === 0 ? [] : [steps[idx - 1]!.id],
        ...(idx % 2 === 1 && !step.permission ? { permission: 'read-only' as const } : {}),
      }));
  }
}

export const DEFAULT_STANDING_ORDERS: StandingOrders = {
  maxBudgetUsd: 10,
  maxDurationMinutes: 30,
  isolatedWorktreePerMember: true,
  forbidPushToMain: true,
  objectives: [],
};

// ── 轻量共享配置（阵型 + Standing Orders），确保工具条与画布同步 ──
interface DraftOrchestrationConfig {
  readonly formation: OrchestrationFormation | undefined;
  readonly standingOrders: StandingOrders | undefined;
}

let sharedConfig: DraftOrchestrationConfig = {
  formation: undefined,
  standingOrders: undefined,
};
const configListeners = new Set<() => void>();

function notifyConfigListeners() {
  for (const listener of configListeners) listener();
}

export function setDraftFormation(formation: OrchestrationFormation | undefined) {
  if (sharedConfig.formation === formation) return;
  sharedConfig = { ...sharedConfig, formation };
  notifyConfigListeners();
}

export function setDraftStandingOrders(standingOrders: StandingOrders | undefined) {
  sharedConfig = { ...sharedConfig, standingOrders };
  notifyConfigListeners();
}

export function useDraftOrchestrationConfig(): DraftOrchestrationConfig {
  return useSyncExternalStore(
    (listener) => {
      configListeners.add(listener);
      return () => configListeners.delete(listener);
    },
    () => sharedConfig,
    () => sharedConfig,
  );
}

/** 4 种阵型一键预设按钮条（`size="xs"`）。 */
export function FormationPresetBar({
  value,
  onSelect,
  className,
}: {
  readonly value: OrchestrationFormation | undefined;
  readonly onSelect: (formation: OrchestrationFormation) => void;
  readonly className?: string;
}) {
  const t = useT();
  return (
    <div
      role="group"
      aria-label={t('orchestration.formation.label')}
      className={cn('inline-flex items-center gap-0.5', className)}
      data-testid="formation-preset-bar"
    >
      {ORCHESTRATION_FORMATIONS.map((formation) => {
        const active = value === formation;
        return (
          <Button
            key={formation}
            type="button"
            variant={active ? 'secondary' : 'ghost'}
            size="xs"
            aria-pressed={active}
            data-testid={`formation-preset-${formation}`}
            onClick={() => onSelect(formation)}
            className={cn(
              'px-2',
              active ? 'bg-accent-tint text-accent-ink hover:bg-accent-tint/85' : 'text-ink-2 hover:text-ink',
            )}
          >
            {t(`orchestration.formation.${formation}`)}
          </Button>
        );
      })}
    </div>
  );
}

/** 常驻规则（Standing Orders）轻量配置 Popover。 */
export function StandingOrdersPopover({
  value,
  onChange,
  side = 'top',
  align = 'end',
  triggerClassName,
  labelVisible = false,
}: {
  readonly value: StandingOrders;
  readonly onChange: (next: StandingOrders) => void;
  readonly side?: 'top' | 'bottom' | 'left' | 'right';
  readonly align?: 'start' | 'center' | 'end';
  readonly triggerClassName?: string;
  readonly labelVisible?: boolean;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);

  const budgetValue = value.maxBudgetUsd !== undefined ? String(value.maxBudgetUsd) : '';
  const durationValue = value.maxDurationMinutes !== undefined ? String(value.maxDurationMinutes) : '';
  const objectivesText = value.objectives.join('\n');

  const updateBudget = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) {
      const { maxBudgetUsd: _, ...rest } = value;
      onChange(rest);
      return;
    }
    const num = Number(trimmed);
    if (Number.isFinite(num) && num >= 0) {
      onChange({ ...value, maxBudgetUsd: num });
    }
  };

  const updateDuration = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) {
      const { maxDurationMinutes: _, ...rest } = value;
      onChange(rest);
      return;
    }
    const num = Number(trimmed);
    if (Number.isFinite(num) && num > 0) {
      onChange({ ...value, maxDurationMinutes: num });
    }
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size={labelVisible ? 'xs' : 'icon-xs'}
          data-testid="standing-orders-trigger"
          aria-label={t('orchestration.standingOrders.title')}
          title={t('orchestration.standingOrders.title')}
          className={cn('text-ink-2 hover:text-ink', triggerClassName)}
        >
          <SlidersIcon className="size-3 shrink-0" />
          {labelVisible ? <span>{t('orchestration.standingOrders.title')}</span> : null}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        side={side}
        align={align}
        sideOffset={6}
        data-canvas-interactive="true"
        data-testid="standing-orders-popover"
        className="w-72 max-w-[calc(100vw-24px)] rounded-xl p-3.5 shadow-overlay"
      >
        <div className="flex flex-col gap-3">
          <div className="text-body-sm font-semibold text-ink">
            {t('orchestration.standingOrders.title')}
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <div className="flex flex-col gap-1">
              <Label htmlFor="so-max-budget" className="text-caption text-ink-2">
                {t('orchestration.standingOrders.maxBudget')}
              </Label>
              <Input
                id="so-max-budget"
                size="sm"
                type="number"
                min={0}
                step={0.5}
                value={budgetValue}
                placeholder="5"
                onChange={(e) => updateBudget(e.target.value)}
                className="tabular-nums"
              />
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor="so-max-duration" className="text-caption text-ink-2">
                {t('orchestration.standingOrders.maxDuration')}
              </Label>
              <Input
                id="so-max-duration"
                size="sm"
                type="number"
                min={1}
                step={5}
                value={durationValue}
                placeholder="30"
                onChange={(e) => updateDuration(e.target.value)}
                className="tabular-nums"
              />
            </div>
          </div>

          <div className="flex flex-col divide-y divide-line/55">
            <div className="flex items-center justify-between gap-3 py-2">
              <Label htmlFor="so-isolated-worktree" className="text-caption text-ink">
                {t('orchestration.standingOrders.isolatedWorktree')}
              </Label>
              <Switch
                id="so-isolated-worktree"
                size="sm"
                checked={value.isolatedWorktreePerMember}
                onCheckedChange={(checked) =>
                  onChange({ ...value, isolatedWorktreePerMember: checked })
                }
              />
            </div>
            <div className="flex items-center justify-between gap-3 py-2">
              <Label htmlFor="so-forbid-main" className="text-caption text-ink">
                {t('orchestration.standingOrders.forbidPushToMain')}
              </Label>
              <Switch
                id="so-forbid-main"
                size="sm"
                checked={value.forbidPushToMain}
                onCheckedChange={(checked) =>
                  onChange({ ...value, forbidPushToMain: checked })
                }
              />
            </div>
          </div>

          <div className="flex flex-col gap-1">
            <Label htmlFor="so-objectives" className="text-caption text-ink-2">
              {t('orchestration.standingOrders.objectives')}
            </Label>
            <Textarea
              id="so-objectives"
              rows={2}
              value={objectivesText}
              placeholder={t('orchestration.standingOrders.objectivesPlaceholder')}
              onChange={(e) =>
                onChange({
                  ...value,
                  objectives: e.target.value
                    .split('\n')
                    .map((line) => line.trim())
                    .filter(Boolean),
                })
              }
              className="min-h-14 resize-none text-caption"
            />
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

// ── 单例挂载权选举：防止 WorkflowPipelineBar 与 AgentCanvasView 同时渲染重复 Dialog ──
const mountedHosts: string[] = [];
const hostListeners = new Set<() => void>();

function notifyHostListeners() {
  for (const listener of hostListeners) listener();
}

function subscribeHostOwnership(hostId: string, onChange: () => void): () => void {
  if (!mountedHosts.includes(hostId)) {
    mountedHosts.push(hostId);
    notifyHostListeners();
  }
  hostListeners.add(onChange);
  return () => {
    hostListeners.delete(onChange);
    const idx = mountedHosts.indexOf(hostId);
    if (idx !== -1) {
      mountedHosts.splice(idx, 1);
      notifyHostListeners();
    }
  };
}

type ResolutionStrategy = 'assign-owner' | 'serialize' | 'isolate-worktree';

function formatMinuteRange(minRange: readonly [number, number] | undefined, minutes: number | undefined): string {
  if (minRange && minRange.length === 2) {
    return minRange[0] === minRange[1] ? `${minRange[0]}m` : `${minRange[0]}–${minRange[1]}m`;
  }
  if (minutes !== undefined) return `${minutes}m`;
  return '—';
}

function formatCostRange(cost: { readonly min: number; readonly max: number } | undefined): string {
  if (!cost) return '—';
  const fmt = (v: number) => `$${v.toFixed(v < 1 ? 2 : 1)}`;
  return cost.min === cost.max ? fmt(cost.min) : `${fmt(cost.min)}–${fmt(cost.max)}`;
}

function buildResolution(
  conflict: BriefingConflict,
  strategy: ResolutionStrategy,
  ownerStepId: string,
): BriefingConflictResolution {
  if (strategy === 'assign-owner') {
    return {
      type: 'assign-owner',
      path: conflict.path,
      stepIds: conflict.stepIds,
      ownerStepId: ownerStepId || conflict.stepIds[0] || '',
    };
  }
  if (strategy === 'serialize') {
    return {
      type: 'serialize',
      path: conflict.path,
      stepIds: conflict.stepIds,
      orderedStepIds: conflict.stepIds,
    };
  }
  return {
    type: 'isolate-worktree',
    path: conflict.path,
    stepIds: conflict.stepIds,
  };
}

export function BriefingConfirmDialog({ executeMode }: { readonly executeMode?: 'guided' | 'direct' } = {}) {
  const hostId = useId();
  const ownerId = useSyncExternalStore(
    (onChange) => subscribeHostOwnership(hostId, onChange),
    () => mountedHosts[0],
    () => mountedHosts[0],
  );
  const isOwner = ownerId === hostId;

  const t = useT();
  const briefing = useView((s) => s.orchestrationBriefing);
  const workflowDraftMode = useView((s) => s.workflowDraft?.mode);

  const [strategies, setStrategies] = useState<Record<string, ResolutionStrategy>>({});
  const [owners, setOwners] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!briefing) return;
    const nextStrategies: Record<string, ResolutionStrategy> = {};
    const nextOwners: Record<string, string> = {};
    for (const conflict of briefing.conflicts) {
      nextStrategies[conflict.path] = conflict.suggestion;
      nextOwners[conflict.path] = conflict.resolvedOwnerStepId ?? conflict.stepIds[0] ?? '';
    }
    setStrategies(nextStrategies);
    setOwners(nextOwners);
  }, [briefing?.id, briefing]);

  const stepLabelMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const step of briefing?.steps ?? []) {
      map.set(step.id, step.label || step.id);
    }
    return map;
  }, [briefing?.steps]);

  if (!isOwner || !briefing) return null;

  const effectiveMode = executeMode ?? workflowDraftMode ?? 'direct';
  const formationLabel = briefing.formation
    ? t(`orchestration.formation.${briefing.formation}`)
    : undefined;
  const warnings = briefing.warnings ?? [];
  const unresolvedCount = briefing.unresolvedConflicts?.length ?? 0;
  const hasCycle = Boolean(briefing.cycleDetected);

  const handleDismiss = () => {
    clearOrchestrationBriefingLocal();
    postToHost({ type: 'dismissOrchestrationBriefing', payload: { briefingId: briefing.id } });
  };

  const handleLaunch = () => {
    const resolutions: BriefingConflictResolution[] = briefing.conflicts.map((conflict) =>
      buildResolution(
        conflict,
        strategies[conflict.path] ?? conflict.suggestion,
        owners[conflict.path] ?? conflict.stepIds[0] ?? '',
      ),
    );
    clearOrchestrationBriefingLocal();
    postToHost({
      type: 'confirmOrchestrationBriefing',
      payload: {
        briefingId: briefing.id,
        resolutions,
        standingOrders: briefing.standingOrders,
        executeMode: effectiveMode,
      },
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) handleDismiss();
      }}
    >
      <DialogContent
        className="flex max-h-[85dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-xl"
        data-testid="briefing-confirm-dialog"
      >
        <DialogHeader className="border-b border-line/60 px-5 pt-4 pb-3">
          <div className="flex flex-wrap items-center gap-2 pr-6">
            <DialogTitle className="text-body font-semibold text-ink">
              {t('orchestration.briefing.title')}
            </DialogTitle>
            {formationLabel ? (
              <Badge variant="secondary" className="text-micro">
                {formationLabel}
              </Badge>
            ) : null}
          </div>
          <DialogDescription className="truncate text-caption text-ink-3">
            {briefing.goal}
          </DialogDescription>
        </DialogHeader>

        <ScrollArea className="max-h-[58dvh] min-h-0 flex-1">
          <div className="flex flex-col gap-4 px-5 py-4">
            {/* 摘要指标 */}
            <div className="flex flex-wrap items-center gap-2 text-caption text-ink-2">
              <span className="inline-flex items-center gap-1.5 rounded-lg bg-canvas/70 px-2.5 py-1 tabular-nums ring-1 ring-inset ring-line/55 dark:bg-page/50">
                <LayersIcon className="size-3.5 text-ink-3" />
                <span>{t('orchestration.briefing.rounds', briefing.rounds.length)}</span>
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-lg bg-canvas/70 px-2.5 py-1 tabular-nums ring-1 ring-inset ring-line/55 dark:bg-page/50">
                <ClockIcon className="size-3.5 text-ink-3" />
                <span>
                  {t(
                    'orchestration.briefing.estimatedTime',
                    formatMinuteRange(briefing.estimatedMinutesRange, briefing.estimatedMinutes),
                  )}
                </span>
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-lg bg-canvas/70 px-2.5 py-1 tabular-nums ring-1 ring-inset ring-line/55 dark:bg-page/50">
                <CoinsIcon className="size-3.5 text-ink-3" />
                <span>
                  {t(
                    'orchestration.briefing.estimatedCost',
                    formatCostRange(briefing.estimatedCostRangeUsd),
                  )}
                </span>
              </span>
            </div>

            {/* 告警区（柔底语义卡片，无左侧竖条） */}
            {hasCycle || warnings.length > 0 || briefing.error ? (
              <div className="flex flex-col gap-1.5" data-testid="briefing-warnings">
                {hasCycle ? (
                  <div className="flex items-center gap-2 rounded-xl bg-red-tint/70 px-3 py-2 text-caption font-medium text-red">
                    <AlertTriangleIcon className="size-3.5 shrink-0" />
                    <span>{t('orchestration.briefing.cycleDetected')}</span>
                  </div>
                ) : null}
                {briefing.error ? (
                  <div className="flex items-center gap-2 rounded-xl bg-red-tint/70 px-3 py-2 text-caption text-red">
                    <AlertTriangleIcon className="size-3.5 shrink-0" />
                    <span className="min-w-0 break-words">{briefing.error}</span>
                  </div>
                ) : null}
                {warnings.map((warning, idx) => (
                  <div
                    key={`${warning.code}-${idx}`}
                    className={cn(
                      'flex items-center gap-2 rounded-xl px-3 py-2 text-caption',
                      warning.severity === 'error'
                        ? 'bg-red-tint/70 text-red'
                        : 'bg-orange-tint/70 text-orange',
                    )}
                  >
                    <AlertTriangleIcon className="size-3.5 shrink-0" />
                    <span className="min-w-0 break-words">{warning.message}</span>
                  </div>
                ))}
              </div>
            ) : null}

            {/* 分轮次预览 */}
            <div className="flex flex-col gap-2">
              <span className="text-caption font-medium text-ink-2">
                {t('orchestration.briefing.rounds', briefing.rounds.length)}
              </span>
              <div className="flex flex-col gap-1.5 rounded-xl bg-canvas/70 p-2.5 ring-1 ring-inset ring-line/55 dark:bg-page/50">
                {briefing.rounds.map((round) => (
                  <div key={round.round} className="flex flex-wrap items-center gap-1.5">
                    <span className="min-w-14 shrink-0 text-caption font-medium text-ink-3 tabular-nums">
                      {t('orchestration.briefing.roundLabel', round.round)}
                    </span>
                    {round.stepIds.map((stepId) => (
                      <Badge key={stepId} variant="secondary" className="text-caption font-normal">
                        {stepLabelMap.get(stepId) ?? stepId}
                      </Badge>
                    ))}
                  </div>
                ))}
              </div>
            </div>

            {/* 文件冲突预检区 */}
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-caption font-medium text-ink-2">
                  {t('orchestration.briefing.conflicts', briefing.conflicts.length)}
                </span>
                {unresolvedCount > 0 ? (
                  <span className="text-caption text-orange tabular-nums">
                    {t('orchestration.briefing.unresolved', unresolvedCount)}
                  </span>
                ) : null}
              </div>

              {briefing.conflicts.length === 0 ? (
                <div className="rounded-xl bg-canvas/70 px-3 py-2 text-caption text-ink-3 ring-1 ring-inset ring-line/55 dark:bg-page/50">
                  {t('orchestration.briefing.noConflicts')}
                </div>
              ) : (
                <div className="flex flex-col gap-2" data-testid="briefing-conflicts-list">
                  {briefing.conflicts.map((conflict) => {
                    const strategy = strategies[conflict.path] ?? conflict.suggestion;
                    const ownerStepId = owners[conflict.path] ?? conflict.stepIds[0] ?? '';
                    return (
                      <div
                        key={conflict.path}
                        className="flex flex-col gap-2 rounded-xl bg-canvas/70 p-3 ring-1 ring-inset ring-line/55 dark:bg-page/50"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="min-w-0 flex-1 truncate font-mono text-caption text-ink" title={conflict.path}>
                            {conflict.path}
                          </span>
                          <Badge
                            variant={conflict.severity === 'high' ? 'destructive' : 'secondary'}
                            className="shrink-0 text-micro"
                          >
                            {conflict.severity}
                          </Badge>
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 flex-wrap items-center gap-1">
                            {conflict.stepIds.map((stepId) => (
                              <Badge key={stepId} variant="outline" className="text-micro font-normal">
                                {stepLabelMap.get(stepId) ?? stepId}
                              </Badge>
                            ))}
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <Select
                              value={strategy}
                              onValueChange={(value) =>
                                setStrategies((prev) => ({
                                  ...prev,
                                  [conflict.path]: value as ResolutionStrategy,
                                }))
                              }
                            >
                              <SelectTrigger size="sm" aria-label={conflict.path}>
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value="assign-owner">
                                  {t('orchestration.briefing.resolve.assignOwner')}
                                </SelectItem>
                                <SelectItem value="serialize">
                                  {t('orchestration.briefing.resolve.serialize')}
                                </SelectItem>
                                <SelectItem value="isolate-worktree">
                                  {t('orchestration.briefing.resolve.isolateWorktree')}
                                </SelectItem>
                              </SelectContent>
                            </Select>
                            {strategy === 'assign-owner' && conflict.stepIds.length > 0 ? (
                              <Select
                                value={ownerStepId}
                                onValueChange={(value) =>
                                  setOwners((prev) => ({ ...prev, [conflict.path]: value }))
                                }
                              >
                                <SelectTrigger size="sm">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  {conflict.stepIds.map((stepId) => (
                                    <SelectItem key={stepId} value={stepId}>
                                      {stepLabelMap.get(stepId) ?? stepId}
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                            ) : null}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </ScrollArea>

        <DialogFooter className="border-t border-line/60 px-5 py-3">
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="briefing-cancel-btn"
            onClick={handleDismiss}
          >
            {t('orchestration.briefing.cancel')}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={hasCycle}
            data-testid="briefing-launch-btn"
            onClick={handleLaunch}
          >
            <PlayIcon className="size-3" />
            <span>{t('orchestration.briefing.launch')}</span>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
