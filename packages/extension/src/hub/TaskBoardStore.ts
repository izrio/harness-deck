/**
 * 任务模块四列看板状态存储（待执行 `todo` / 执行中 `in_progress` / 待验收 `review` / 已完成 `done`）。
 *
 * 支持在待执行列创建任务（绑定项目、harness、模型、可选智能体），调整执行顺序，以及按顺序自动连续执行。
 */
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import {
  TASK_COLUMNS,
  createInitialTaskWorkflowState,
  parseWorkflowYaml,
  type ImageView,
  type KanbanTask,
  type ScheduleFrequency,
  type TaskBoardState,
  type TaskColumn,
  type TaskWorkflowState,
  type TaskWorkflowStepStatus,
  type TaskWorkflowStepView,
} from '@harness-deck/shared';
import { normalizeProjectPath } from '../projects/ProjectService.ts';
import { computeNextRunAt } from './ScheduleEngine.ts';

export const MAX_KANBAN_TASKS = 300;

export interface CreateTaskInput {
  readonly title?: string;
  readonly prompt: string;
  /** 仅保存轻量图片元数据（不含 base64），完整图片数据由 WorkbenchHub 单独存储。 */
  readonly images?: readonly ImageView[];
  readonly projectPath: string;
  readonly backendId: string;
  readonly provider?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly agentId?: string;
  readonly permissionPreset?: string;
  readonly useWorktree?: boolean;
  readonly worktreeBranch?: string;
  readonly schedule?: ScheduleFrequency;
  readonly workflowYaml?: string;
}

export interface UpdateTaskInput {
  readonly id: string;
  readonly title?: string;
  readonly prompt: string;
  /** 最终保存的轻量图片元数据（省略时保留原任务图片，传空数组时清空）。 */
  readonly images?: readonly ImageView[];
  readonly projectPath: string;
  readonly backendId: string;
  readonly provider?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly agentId?: string;
  readonly permissionPreset?: string;
  readonly useWorktree?: boolean;
  readonly worktreeBranch?: string;
  /** 新的定时计划；传 null 或 undefined 表示取消定时并清除 scheduledAt。 */
  readonly schedule?: ScheduleFrequency | null;
  readonly workflowYaml?: string | null;
}

const VALID_WF_STATUSES = new Set<TaskWorkflowStepStatus>([
  'pending',
  'running',
  'waiting_approval',
  'completed',
  'failed',
  'skipped',
]);

function sanitizeWorkflowState(raw: unknown): TaskWorkflowState | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const wf = raw as Partial<TaskWorkflowState>;
  if (typeof wf.yaml !== 'string' || !Array.isArray(wf.steps) || wf.steps.length === 0) return undefined;
  const steps: TaskWorkflowStepView[] = [];
  for (const s of wf.steps) {
    if (!s || typeof s !== 'object') continue;
    const step = s as Partial<TaskWorkflowStepView>;
    if (typeof step.id !== 'string' || typeof step.name !== 'string') continue;
    const kind = step.kind === 'gate' ? 'gate' : 'agent';
    const rawStepStatus = typeof step.status === 'string' && VALID_WF_STATUSES.has(step.status as TaskWorkflowStepStatus)
      ? (step.status as TaskWorkflowStepStatus)
      : 'pending';
    // 宿主重启后原运行步骤不再处于 running，回退为 pending 以便续跑；waiting_approval 原样保留
    const status: TaskWorkflowStepStatus = rawStepStatus === 'running' ? 'pending' : rawStepStatus;
    steps.push({
      id: step.id,
      name: step.name,
      kind,
      status,
      ...(typeof step.backendId === 'string' && step.backendId ? { backendId: step.backendId } : {}),
      ...(typeof step.model === 'string' && step.model ? { model: step.model } : {}),
      ...(typeof step.agentId === 'string' && step.agentId ? { agentId: step.agentId } : {}),
      ...(typeof step.permissionPreset === 'string' && step.permissionPreset ? { permissionPreset: step.permissionPreset } : {}),
      ...(typeof step.prompt === 'string' && step.prompt ? { prompt: step.prompt } : {}),
      ...(typeof step.gatePrompt === 'string' && step.gatePrompt ? { gatePrompt: step.gatePrompt } : {}),
      ...(typeof step.sessionId === 'string' && step.sessionId ? { sessionId: step.sessionId } : {}),
      ...(typeof step.output === 'string' && step.output ? { output: step.output } : {}),
      ...(typeof step.feedback === 'string' && step.feedback ? { feedback: step.feedback } : {}),
      ...(typeof step.startedAt === 'number' ? { startedAt: step.startedAt } : {}),
      ...(typeof step.completedAt === 'number' ? { completedAt: step.completedAt } : {}),
    });
  }
  if (steps.length === 0) return undefined;
  const currentStepIndex =
    typeof wf.currentStepIndex === 'number' && Number.isInteger(wf.currentStepIndex)
      ? Math.max(0, Math.min(steps.length - 1, wf.currentStepIndex))
      : 0;
  const gate = wf.awaitingGate;
  const validGate =
    gate &&
    typeof gate === 'object' &&
    typeof gate.stepIndex === 'number' &&
    typeof gate.stepId === 'string' &&
    typeof gate.stepName === 'string'
      ? {
          stepIndex: gate.stepIndex,
          stepId: gate.stepId,
          stepName: gate.stepName,
          ...(typeof gate.prompt === 'string' && gate.prompt ? { prompt: gate.prompt } : {}),
          ...(typeof gate.previousOutput === 'string' && gate.previousOutput ? { previousOutput: gate.previousOutput } : {}),
          requestedAt: typeof gate.requestedAt === 'number' ? gate.requestedAt : Date.now(),
        }
      : undefined;
  return {
    yaml: wf.yaml,
    ...(typeof wf.name === 'string' && wf.name ? { name: wf.name } : {}),
    currentStepIndex,
    steps,
    ...(validGate ? { awaitingGate: validGate } : {}),
  };
}

function sanitizeImageViews(raw: unknown): readonly ImageView[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const list: ImageView[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Partial<ImageView>;
    if (typeof item.mediaType !== 'string' || !item.mediaType) continue;
    const view: ImageView = {
      mediaType: item.mediaType,
      ...(typeof item.localId === 'string' && item.localId ? { localId: item.localId } : {}),
      ...(typeof item.attachmentId === 'string' && item.attachmentId ? { attachmentId: item.attachmentId } : {}),
      ...(typeof item.name === 'string' && item.name ? { name: item.name } : {}),
    };
    list.push(view);
  }
  return list.length > 0 ? list : undefined;
}

function isScheduleFrequency(value: unknown): value is ScheduleFrequency {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  if (v.kind === 'daily') return typeof v.time === 'string';
  if (v.kind === 'weekly') return Array.isArray(v.days) && typeof v.time === 'string';
  if (v.kind === 'interval') return typeof v.minutes === 'number' && Number.isFinite(v.minutes);
  if (v.kind === 'once') return typeof v.runAt === 'number' && Number.isFinite(v.runAt);
  return false;
}

function isTaskColumn(value: unknown): value is TaskColumn {
  return typeof value === 'string' && (TASK_COLUMNS as readonly string[]).includes(value);
}

export function deriveTaskTitle(
  prompt: string,
  explicitTitle?: string,
  images?: readonly ImageView[],
): string {
  const cleanExplicit = explicitTitle?.replace(/\s+/gu, ' ').trim();
  if (cleanExplicit) return cleanExplicit.slice(0, 120);
  const firstLine = prompt
    .split(/\r?\n/u)
    .map((line) => line.replace(/^#+\s*/u, '').trim())
    .find((line) => line.length > 0);
  const fallback = firstLine ?? prompt.replace(/\s+/gu, ' ').trim();
  if (fallback) return fallback.length > 72 ? `${fallback.slice(0, 72)}…` : fallback;
  const firstImageName = images?.find((img) => img.name)?.name?.trim();
  if (firstImageName) return firstImageName.slice(0, 72);
  if (images && images.length > 0) return images.length === 1 ? 'Image Task' : `Image Task (${images.length})`;
  return 'Untitled Task';
}

/** 是否为周期定时计划任务（daily / weekly / interval；不包含单次 once 与派生执行记录）。 */
export function isRecurringScheduledTask(
  task: Pick<KanbanTask, 'schedule' | 'sourceTaskId'>,
): boolean {
  return Boolean(task.schedule && task.schedule.kind !== 'once' && !task.sourceTaskId);
}

/** 超过上限时优先保留周期定时计划与进行中任务，先裁剪最老的已完成/普通条目。 */
function trimKanbanItems(items: readonly KanbanTask[]): KanbanTask[] {
  if (items.length <= MAX_KANBAN_TASKS) return [...items];
  const protectedIndices = new Set<number>();
  items.forEach((item, index) => {
    if (item.status === 'in_progress' || isRecurringScheduledTask(item)) {
      protectedIndices.add(index);
    }
  });
  let overflow = items.length - MAX_KANBAN_TASKS;
  const drop = new Set<number>();
  for (let i = 0; i < items.length && overflow > 0; i += 1) {
    if (!protectedIndices.has(i) && items[i]!.status === 'done') {
      drop.add(i);
      overflow -= 1;
    }
  }
  for (let i = 0; i < items.length && overflow > 0; i += 1) {
    if (!protectedIndices.has(i) && !drop.has(i)) {
      drop.add(i);
      overflow -= 1;
    }
  }
  for (let i = 0; i < items.length && overflow > 0; i += 1) {
    if (!drop.has(i)) {
      drop.add(i);
      overflow -= 1;
    }
  }
  return items.filter((_, index) => !drop.has(index));
}

/** 解析持久化的看板数据；宿主重启时把中断的 `in_progress` 任务退回 `todo`，并将旧版留在 `review`/`done` 的周期定时任务拆分为待执行计划与历史执行记录。 */
export function parseTaskBoardState(raw: unknown): TaskBoardState {
  if (!raw || typeof raw !== 'object') {
    return { items: [], autoRun: true };
  }
  const obj = raw as { items?: unknown; autoRun?: unknown };
  const autoRun = typeof obj.autoRun === 'boolean' ? obj.autoRun : true;
  const items: KanbanTask[] = [];
  if (Array.isArray(obj.items)) {
    for (const entry of obj.items) {
      if (!entry || typeof entry !== 'object') continue;
      const t = entry as Partial<KanbanTask>;
      if (typeof t.id !== 'string' || typeof t.prompt !== 'string' || typeof t.projectPath !== 'string' || typeof t.backendId !== 'string') {
        continue;
      }
      const workflow = sanitizeWorkflowState(t.workflow);
      const rawStatus = isTaskColumn(t.status) ? t.status : 'todo';
      // 宿主重启后原进程已不在跑，若之前停在 in_progress 则回到 todo 等待重新调度（停在人工门禁的 review 状态原样保留）
      const status: TaskColumn = rawStatus === 'in_progress' ? 'todo' : rawStatus;
      const projectPath = normalizeProjectPath(t.projectPath) || t.projectPath;
      const images = sanitizeImageViews(t.images);
      const parsed: KanbanTask = {
        id: t.id,
        title: typeof t.title === 'string' && t.title.trim() ? t.title : deriveTaskTitle(t.prompt, workflow?.name, images),
        prompt: t.prompt,
        ...(workflow ? { workflow } : {}),
        ...(images ? { images } : {}),
        status,
        projectPath,
        projectName: typeof t.projectName === 'string' && t.projectName ? t.projectName : basename(projectPath) || projectPath,
        backendId: t.backendId,
        ...(typeof t.provider === 'string' && t.provider ? { provider: t.provider } : {}),
        ...(typeof t.model === 'string' && t.model ? { model: t.model } : {}),
        ...(typeof t.reasoningEffort === 'string' && t.reasoningEffort ? { reasoningEffort: t.reasoningEffort } : {}),
        ...(typeof t.agentId === 'string' && t.agentId ? { agentId: t.agentId } : {}),
        ...(typeof t.permissionPreset === 'string' && t.permissionPreset ? { permissionPreset: t.permissionPreset } : {}),
        ...(t.useWorktree === true ? { useWorktree: true } : {}),
        ...(typeof t.worktreeBranch === 'string' && t.worktreeBranch.trim() ? { worktreeBranch: t.worktreeBranch.trim() } : {}),
        ...(typeof t.worktreePath === 'string' && t.worktreePath.trim()
          ? { worktreePath: normalizeProjectPath(t.worktreePath) || t.worktreePath }
          : {}),
        ...(isScheduleFrequency(t.schedule) ? { schedule: t.schedule } : {}),
        ...(typeof t.scheduledAt === 'number' && Number.isFinite(t.scheduledAt) ? { scheduledAt: t.scheduledAt } : {}),
        ...(typeof t.lastRunAt === 'number' && Number.isFinite(t.lastRunAt) ? { lastRunAt: t.lastRunAt } : {}),
        ...(typeof t.sourceTaskId === 'string' && t.sourceTaskId ? { sourceTaskId: t.sourceTaskId } : {}),
        ...(typeof t.sessionId === 'string' && t.sessionId ? { sessionId: t.sessionId } : {}),
        createdAt: typeof t.createdAt === 'number' ? t.createdAt : Date.now(),
        ...(typeof t.startedAt === 'number' ? { startedAt: t.startedAt } : {}),
        ...(typeof t.completedAt === 'number' ? { completedAt: t.completedAt } : {}),
        ...(typeof t.summary === 'string' && t.summary ? { summary: t.summary } : {}),
        ...(typeof t.error === 'string' && t.error ? { error: t.error } : {}),
        ...(t.unread ? { unread: true } : {}),
      };

      // 兼容旧版单卡片持久化数据：已在 review/done 的周期定时任务自动拆分为「留在待执行的定时计划」+「保留在原列的执行记录」
      if (isRecurringScheduledTask(parsed) && (parsed.status === 'review' || parsed.status === 'done')) {
        const {
          sessionId,
          summary,
          startedAt,
          completedAt,
          unread,
          worktreePath,
          error: _err,
          ...templateBase
        } = parsed;
        items.push({
          ...templateBase,
          status: 'todo',
        });
        if (sessionId || summary) {
          const {
            schedule: _sched,
            scheduledAt: _schedAt,
            lastRunAt: _lastRun,
            ...runBase
          } = parsed;
          items.push({
            ...runBase,
            id: `${parsed.id}-run`,
            sourceTaskId: parsed.id,
            ...(sessionId ? { sessionId } : {}),
            ...(summary ? { summary } : {}),
            ...(startedAt !== undefined ? { startedAt } : {}),
            ...(completedAt !== undefined ? { completedAt } : {}),
            ...(unread ? { unread: true } : {}),
            ...(worktreePath ? { worktreePath } : {}),
          });
        }
      } else {
        items.push(parsed);
      }
    }
  }
  return { items: trimKanbanItems(items), autoRun };
}

export function createKanbanTask(
  board: TaskBoardState,
  input: CreateTaskInput,
  nowMs: number,
): { readonly board: TaskBoardState; readonly task: KanbanTask } {
  const prompt = input.prompt.trim();
  const images = sanitizeImageViews(input.images);
  const projectPath = normalizeProjectPath(input.projectPath) || input.projectPath;
  const scheduledAt = input.schedule ? computeNextRunAt(input.schedule, nowMs) : undefined;
  const parsedWf = input.workflowYaml?.trim() ? parseWorkflowYaml(input.workflowYaml) : undefined;
  const workflow = parsedWf?.ok ? createInitialTaskWorkflowState(input.workflowYaml!, parsedWf.workflow) : undefined;
  const effectiveUseWorktree = input.useWorktree === true || parsedWf?.ok && parsedWf.workflow.useWorktree === true;
  const task: KanbanTask = {
    id: `task-${randomUUID().slice(0, 8)}`,
    title: deriveTaskTitle(prompt, input.title?.trim() || workflow?.name, images),
    prompt,
    ...(workflow ? { workflow } : {}),
    ...(images ? { images } : {}),
    status: 'todo',
    projectPath,
    projectName: basename(projectPath) || projectPath,
    backendId: input.backendId,
    ...(input.provider?.trim() ? { provider: input.provider.trim() } : {}),
    ...(input.model?.trim() ? { model: input.model.trim() } : {}),
    ...(input.reasoningEffort?.trim() ? { reasoningEffort: input.reasoningEffort.trim() } : {}),
    ...(input.agentId?.trim() ? { agentId: input.agentId.trim() } : {}),
    ...(input.permissionPreset?.trim() ? { permissionPreset: input.permissionPreset.trim() } : {}),
    ...(effectiveUseWorktree ? { useWorktree: true } : {}),
    ...(effectiveUseWorktree && input.worktreeBranch?.trim() ? { worktreeBranch: input.worktreeBranch.trim() } : {}),
    ...(input.schedule ? { schedule: input.schedule } : {}),
    ...(scheduledAt !== undefined ? { scheduledAt } : {}),
    createdAt: nowMs,
  };
  // 新建的待执行任务排在待执行队列末尾，保证按顺序 FIFO 执行
  return {
    board: { ...board, items: trimKanbanItems([...board.items, task]) },
    task,
  };
}

/** 更新已有任务的内容、运行配置或定时计划（执行中的任务不允许编辑）。 */
export function updateKanbanTask(
  board: TaskBoardState,
  input: UpdateTaskInput,
  nowMs: number,
): { readonly board: TaskBoardState; readonly task: KanbanTask | undefined } {
  const existing = board.items.find((item) => item.id === input.id);
  if (!existing || existing.status === 'in_progress') {
    return { board, task: undefined };
  }
  const prompt = input.prompt.trim();
  const images = input.images === undefined ? existing.images : sanitizeImageViews(input.images);
  const projectPath = normalizeProjectPath(input.projectPath) || input.projectPath;
  const schedule = input.schedule ?? undefined;
  const scheduledAt = schedule ? computeNextRunAt(schedule, nowMs) : undefined;
  let nextWorkflow = existing.workflow;
  let yamlRequestsWorktree = false;
  if (input.workflowYaml === null) {
    nextWorkflow = undefined;
  } else if (typeof input.workflowYaml === 'string') {
    const trimmedYaml = input.workflowYaml.trim();
    if (!trimmedYaml) {
      nextWorkflow = undefined;
    } else {
      const parsedWf = parseWorkflowYaml(trimmedYaml);
      if (parsedWf.ok) {
        yamlRequestsWorktree = parsedWf.workflow.useWorktree === true;
        if (trimmedYaml !== existing.workflow?.yaml) {
          nextWorkflow = createInitialTaskWorkflowState(trimmedYaml, parsedWf.workflow);
        }
      }
    }
  }
  const useWorktree = input.useWorktree === true || yamlRequestsWorktree;
  const keepWorktreePath =
    useWorktree && existing.projectPath === projectPath && existing.worktreePath ? existing.worktreePath : undefined;

  const updated: KanbanTask = {
    id: existing.id,
    title: deriveTaskTitle(prompt, input.title?.trim() || nextWorkflow?.name, images),
    prompt,
    ...(nextWorkflow ? { workflow: nextWorkflow } : {}),
    ...(images ? { images } : {}),
    status: existing.status,
    projectPath,
    projectName: basename(projectPath) || projectPath,
    backendId: input.backendId,
    ...(input.provider?.trim() ? { provider: input.provider.trim() } : {}),
    ...(input.model?.trim() ? { model: input.model.trim() } : {}),
    ...(input.reasoningEffort?.trim() ? { reasoningEffort: input.reasoningEffort.trim() } : {}),
    ...(input.agentId?.trim() ? { agentId: input.agentId.trim() } : {}),
    ...(input.permissionPreset?.trim() ? { permissionPreset: input.permissionPreset.trim() } : {}),
    ...(useWorktree ? { useWorktree: true } : {}),
    ...(useWorktree && input.worktreeBranch?.trim() ? { worktreeBranch: input.worktreeBranch.trim() } : {}),
    ...(keepWorktreePath ? { worktreePath: keepWorktreePath } : {}),
    ...(schedule ? { schedule } : {}),
    ...(scheduledAt !== undefined ? { scheduledAt } : {}),
    ...(existing.lastRunAt !== undefined ? { lastRunAt: existing.lastRunAt } : {}),
    ...(existing.sourceTaskId && !schedule ? { sourceTaskId: existing.sourceTaskId } : {}),
    ...(existing.sessionId ? { sessionId: existing.sessionId } : {}),
    createdAt: existing.createdAt,
    ...(existing.startedAt !== undefined ? { startedAt: existing.startedAt } : {}),
    ...(existing.completedAt !== undefined ? { completedAt: existing.completedAt } : {}),
    ...(existing.summary ? { summary: existing.summary } : {}),
    ...(existing.error ? { error: existing.error } : {}),
    ...(existing.unread ? { unread: true } : {}),
  };

  return {
    board: {
      ...board,
      items: board.items.map((item) => (item.id === updated.id ? updated : item)),
    },
    task: updated,
  };
}

export function updateKanbanTaskStatus(
  board: TaskBoardState,
  id: string,
  status: TaskColumn,
  nowMs: number,
  extra?: {
    readonly sessionId?: string;
    readonly summary?: string;
    readonly error?: string;
    readonly unread?: boolean;
    readonly worktreePath?: string;
    readonly worktreeBranch?: string;
    readonly workflow?: TaskWorkflowState;
  },
): TaskBoardState {
  return {
    ...board,
    items: board.items.map((item) => {
      if (item.id !== id) return item;
      const { unread: _prevUnread, error: _prevError, ...rest } = item;
      const keepError = status === 'todo' && extra?.error ? { error: extra.error } : {};
      return {
        ...rest,
        status,
        ...(status === 'in_progress' ? { startedAt: nowMs } : {}),
        ...(status === 'review' || status === 'done' ? { completedAt: nowMs } : {}),
        ...(extra?.sessionId ? { sessionId: extra.sessionId } : {}),
        ...(extra?.summary !== undefined ? (extra.summary ? { summary: extra.summary } : {}) : {}),
        ...(extra?.worktreePath ? { worktreePath: normalizeProjectPath(extra.worktreePath) || extra.worktreePath } : {}),
        ...(extra?.worktreeBranch ? { worktreeBranch: extra.worktreeBranch } : {}),
        ...(extra?.workflow !== undefined ? { workflow: extra.workflow } : {}),
        ...keepError,
        ...(extra?.unread ? { unread: true } : {}),
      };
    }),
  };
}

/** 在同一状态列（主要为 `todo` 待执行队列）内上移或下移任务顺序。 */
export function reorderKanbanTask(
  board: TaskBoardState,
  id: string,
  direction: 'up' | 'down',
): TaskBoardState {
  const target = board.items.find((item) => item.id === id);
  if (!target) return board;
  const sameColIndices: number[] = [];
  board.items.forEach((item, index) => {
    if (item.status === target.status) sameColIndices.push(index);
  });
  const posInCol = sameColIndices.findIndex((idx) => board.items[idx]?.id === id);
  if (posInCol < 0) return board;
  const swapPosInCol = direction === 'up' ? posInCol - 1 : posInCol + 1;
  if (swapPosInCol < 0 || swapPosInCol >= sameColIndices.length) return board;
  const idxA = sameColIndices[posInCol]!;
  const idxB = sameColIndices[swapPosInCol]!;
  const next = [...board.items];
  const temp = next[idxA]!;
  next[idxA] = next[idxB]!;
  next[idxB] = temp;
  return { ...board, items: next };
}

export function deleteKanbanTask(board: TaskBoardState, id: string): TaskBoardState {
  return { ...board, items: board.items.filter((item) => item.id !== id) };
}

export function clearDoneKanbanTasks(board: TaskBoardState): TaskBoardState {
  return {
    ...board,
    items: board.items.filter((item) => item.status !== 'done' || isRecurringScheduledTask(item)),
  };
}

export function setKanbanAutoRun(board: TaskBoardState, autoRun: boolean): TaskBoardState {
  return { ...board, autoRun };
}

export function markKanbanTaskRead(board: TaskBoardState, id?: string): TaskBoardState {
  const changed = board.items.some((item) => (!id || item.id === id) && item.unread);
  if (!changed) return board;
  return {
    ...board,
    items: board.items.map((item) => {
      if (id && item.id !== id) return item;
      const { unread: _omit, ...rest } = item;
      return rest;
    }),
  };
}

/** 当前正在执行的任务（同一时刻最多 1 个）。 */
export function activeRunningTask(board: TaskBoardState): KanbanTask | undefined {
  return board.items.find((item) => item.status === 'in_progress');
}

/** 队列中下一个待执行的任务（按列表顺序 FIFO；跳过尚未到点的定时任务）。 */
export function nextQueuedTask(board: TaskBoardState, nowMs = Date.now()): KanbanTask | undefined {
  return board.items.find(
    (item) => item.status === 'todo' && (item.scheduledAt === undefined || item.scheduledAt <= nowMs),
  );
}

/** 找出已到触发时间且当前未在运行中的定时任务（周期任务若已有派生实例正在运行中则跳过）。 */
export function findDueScheduledTasks(board: TaskBoardState, nowMs: number): KanbanTask[] {
  const runningSourceIds = new Set(
    board.items
      .filter((item) => item.status === 'in_progress' && item.sourceTaskId)
      .map((item) => item.sourceTaskId!),
  );
  return board.items.filter(
    (item) =>
      item.status !== 'in_progress' &&
      !runningSourceIds.has(item.id) &&
      item.scheduledAt !== undefined &&
      item.scheduledAt <= nowMs,
  );
}

/** 标记定时任务已被触发：记录 lastRunAt，周期任务推进下一次 scheduledAt，单次任务清除 scheduledAt。 */
export function markScheduledTaskTriggered(board: TaskBoardState, id: string, nowMs: number): TaskBoardState {
  return {
    ...board,
    items: board.items.map((item) => {
      if (item.id !== id || !item.schedule) return item;
      const nextAt = item.schedule.kind === 'once' ? undefined : computeNextRunAt(item.schedule, nowMs);
      const { scheduledAt: _prevAt, ...rest } = item;
      return {
        ...rest,
        lastRunAt: nowMs,
        ...(nextAt !== undefined ? { scheduledAt: nextAt } : {}),
      };
    }),
  };
}

/**
 * 为周期定时任务派生一条独立的执行记录卡片：
 * - 原定时计划卡片留在 `todo`（待执行），记录 `lastRunAt` 并推进下一次 `scheduledAt`；
 * - 新派生的执行记录卡片进入 `in_progress`（无 `schedule` / `scheduledAt`，带 `sourceTaskId`），
 *   流转至 `review` / `done` 供查看会话与验收，点「清空已完成」不会影响原定时计划。
 */
export function spawnScheduledTaskRun(
  board: TaskBoardState,
  templateId: string,
  nowMs: number,
): {
  readonly board: TaskBoardState;
  readonly template?: KanbanTask;
  readonly run?: KanbanTask;
} {
  const template = board.items.find((item) => item.id === templateId);
  if (!template || !isRecurringScheduledTask(template) || !template.schedule) {
    return { board };
  }
  const nextAt = computeNextRunAt(template.schedule, nowMs);
  const { scheduledAt: _prevAt, error: _prevErr, unread: _prevUnread, ...templateRest } = template;
  const updatedTemplate: KanbanTask = {
    ...templateRest,
    status: 'todo',
    lastRunAt: nowMs,
    ...(nextAt !== undefined ? { scheduledAt: nextAt } : {}),
  };
  const run: KanbanTask = {
    id: `task-${randomUUID().slice(0, 8)}`,
    title: template.title,
    prompt: template.prompt,
    ...(template.images ? { images: template.images } : {}),
    status: 'in_progress',
    projectPath: template.projectPath,
    projectName: template.projectName,
    backendId: template.backendId,
    ...(template.provider ? { provider: template.provider } : {}),
    ...(template.model ? { model: template.model } : {}),
    ...(template.reasoningEffort ? { reasoningEffort: template.reasoningEffort } : {}),
    ...(template.agentId ? { agentId: template.agentId } : {}),
    ...(template.permissionPreset ? { permissionPreset: template.permissionPreset } : {}),
    ...(template.useWorktree === true ? { useWorktree: true } : {}),
    ...(template.useWorktree === true && template.worktreeBranch ? { worktreeBranch: template.worktreeBranch } : {}),
    sourceTaskId: template.id,
    createdAt: nowMs,
    startedAt: nowMs,
  };
  const nextItems = trimKanbanItems([
    ...board.items.map((item) => (item.id === template.id ? updatedTemplate : item)),
    run,
  ]);
  return {
    board: { ...board, items: nextItems },
    template: updatedTemplate,
    run,
  };
}
