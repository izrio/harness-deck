// ────────────────────────────────────────────────────────────
// 单会话多智能体协作（Sub-Session Orchestration，对标 Kettu）
// ────────────────────────────────────────────────────────────

export type SubSessionPermissionPreset = 'read-only' | 'workspace-write' | 'danger-full-access';

/** 智能体自动派生子会话时的权限上限策略（对应设置「智能体启动的子会话」）。 */
export type SubSessionPermissionPolicy =
  | 'inherit-capped'
  | 'inherit-full'
  | 'read-only'
  | 'workspace-write';

export type OrchestrationExecutionMode = 'guided' | 'direct';

export type OrchestrationFormation = 'relay' | 'pincer' | 'race' | 'cover';

export interface StandingOrders {
  readonly maxBudgetUsd?: number;
  readonly maxDurationMinutes?: number;
  readonly isolatedWorktreePerMember: boolean;
  readonly forbidPushToMain: boolean;
  readonly objectives: readonly string[];
}

export interface BriefingConflict {
  readonly path: string;
  readonly stepIds: readonly string[];
  readonly severity: 'high' | 'medium';
  readonly suggestion: 'serialize' | 'isolate-worktree' | 'assign-owner';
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
      readonly orderedStepIds?: readonly string[];
    }
  | {
      readonly type: 'isolate-worktree';
      readonly path: string;
      readonly stepIds: readonly string[];
    };

export interface BriefingRoundView {
  readonly round: number;
  readonly stepIds: readonly string[];
}

export interface WorkflowStepSpec {
  readonly id: string;
  readonly label: string;
  readonly backendId: string;
  readonly agentId?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly permission?: SubSessionPermissionPreset;
  readonly rolePrompt?: string;
  readonly after?: readonly string[];
  readonly targetPaths?: readonly string[];
}

export interface OrchestrationBriefingView {
  readonly id: string;
  readonly goal: string;
  readonly formation?: OrchestrationFormation;
  readonly standingOrders: StandingOrders;
  readonly steps: readonly WorkflowStepSpec[];
  readonly rounds: readonly BriefingRoundView[];
  readonly conflicts: readonly BriefingConflict[];
  readonly unresolvedConflicts?: readonly BriefingConflict[];
  readonly cycleDetected?: boolean;
  readonly cycleStepIds?: readonly string[];
  readonly estimatedMinutes?: number;
  readonly estimatedMinutesRange?: readonly [number, number];
  readonly estimatedCostRangeUsd?: { readonly min: number; readonly max: number };
  readonly warnings?: readonly {
    readonly code: string;
    readonly severity: 'warn' | 'error';
    readonly message: string;
  }[];
  readonly parentSessionId?: string;
  readonly parentTabKey?: string;
  readonly createdAt: number;
  readonly error?: string;
}

export interface WorkflowRecipe {
  readonly id: string;
  readonly name: string;
  readonly title: string;
  readonly description?: string;
  readonly mode: OrchestrationExecutionMode;
  readonly steps: readonly WorkflowStepSpec[];
  readonly builtin?: boolean;
  readonly formation?: OrchestrationFormation;
  readonly standingOrders?: StandingOrders;
}

export interface OrchestrationPreferences {
  /** 是否自动注入内置 `halo-agents` MCP，让主会话智能体可调度子会话协作（默认 true）。 */
  readonly enabled: boolean;
  /** 智能体派生子会话的权限策略（默认 `inherit-capped`，不高于 workspace-write）。 */
  readonly permissionPolicy: SubSessionPermissionPolicy;
  /** 单宿主允许的最大并行子会话数（1–8，默认 4）。 */
  readonly maxConcurrency: number;
  /** 用户保存的可复用多智能体编排配方列表（支持 /配方名 唤起与画布一键保存）。 */
  readonly recipes?: readonly WorkflowRecipe[];
  /** 新编排任务默认的常驻红线规则（Standing Orders）。 */
  readonly defaultStandingOrders?: StandingOrders;
}

export type SubSessionStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export type SubSessionOrigin = 'agent-mcp' | 'user-composer';

export interface SubSessionView {
  readonly id: string;
  /** 归属父会话的作用域键：`${backendId}:${sessionId}` 或草稿标签 `tab:${tabKey}`。 */
  readonly parentKey: string;
  readonly parentBackendId: string;
  readonly parentSessionId?: string;
  readonly parentTabKey?: string;
  /** 目标运行时底层 id（如 `claude`、`codex`、`antigravity`、`dsh`）。 */
  readonly backendId: string;
  readonly backendName: string;
  /** 若委派自工作台「智能体」预设，记录其 id 与显示名。 */
  readonly agentId?: string;
  readonly agentName?: string;
  /** 指定给该子会话运行的模型 ID 与推理强度（可选，不填则使用目标运行时默认模型）。 */
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly title: string;
  readonly prompt: string;
  readonly projectPath: string;
  readonly permission: SubSessionPermissionPreset;
  readonly origin: SubSessionOrigin;
  readonly status: SubSessionStatus;
  /** 须等待这些前置子会话全部成功后再启动（对应 Kettu `after`）。 */
  readonly after?: readonly string[];
  /** 若本次为重试某次子会话，记录原 ID（对应 Kettu `retry_of`）。 */
  readonly retryOf?: string;
  /** 底层运行时为该子会话分配的真实 sessionId（创建后回填）。 */
  readonly childSessionId?: string;
  readonly createdAt: number;
  readonly startedAt?: number;
  readonly endedAt?: number;
  readonly output?: string;
  /** 运行中当前正在执行的工具/步骤摘要（供编排画布实时展示）。 */
  readonly currentActivity?: string;
  readonly error?: string;
  /** 是否已把结果摘要回传给父会话。 */
  readonly reportedToParent?: boolean;
  /** 结束后是否自动把结果摘要回传给父会话。 */
  readonly autoReport?: boolean;
}

export interface SubSessionsState {
  readonly items: readonly SubSessionView[];
}
