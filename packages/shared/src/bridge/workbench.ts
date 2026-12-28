/** 工作台消息：总览、产物、定时任务、智能体预设、项目会话与按需拉取模型。 */

import { z } from 'zod';
import {
  agentToolsSchema,
  commandMeta,
  empty,
  filePickKindSchema,
  scheduleFrequencySchema,
  scheduleScopeSchema,
} from './primitives.ts';
import { orchestrationFormationSchema, standingOrdersSchema, workflowStepSpecSchema } from './settings.ts';

const briefingConflictResolutionSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('assign-owner'),
    path: z.string().min(1).max(1_024),
    stepIds: z.array(z.string().min(1).max(64)).min(1).max(12).readonly(),
    ownerStepId: z.string().min(1).max(64),
  }),
  z.object({
    type: z.literal('serialize'),
    path: z.string().min(1).max(1_024),
    stepIds: z.array(z.string().min(1).max(64)).min(1).max(12).readonly(),
    orderedStepIds: z.array(z.string().min(1).max(64)).max(12).readonly().optional(),
  }),
  z.object({
    type: z.literal('isolate-worktree'),
    path: z.string().min(1).max(1_024),
    stepIds: z.array(z.string().min(1).max(64)).min(1).max(12).readonly(),
  }),
]);

export const workbenchMessages = [
  /** 在编辑器标签页中打开全宽工作台面板。 */
  z.object({ type: z.literal('openWorkbenchPanel'), payload: empty }),
  /** 总览未读项已读标记。 */
  z.object({
    type: z.literal('markUnreadRead'),
    payload: z.object({ id: z.string().min(1).max(500).optional(), all: z.boolean().optional() }),
  }),
  /** 产物模块：刷新项目产物、导入文件、重命名、软删除 / 恢复 / 永久删除、已读标记与读取预览。 */
  z.object({ type: z.literal('refreshArtifacts'), payload: empty }),
  z.object({
    type: z.literal('importArtifacts'),
    payload: z.object({ kind: z.enum(['file', 'folder']).optional() }),
  }),
  z.object({
    type: z.literal('renameArtifact'),
    payload: z.object({ id: z.string().min(1).max(100), title: z.string().min(1).max(200) }),
  }),
  z.object({ type: z.literal('deleteArtifact'), payload: z.object({ id: z.string().min(1).max(100) }) }),
  z.object({
    type: z.literal('deleteArtifacts'),
    payload: z.object({ ids: z.array(z.string().min(1).max(100)).min(1).max(600) }),
  }),
  z.object({ type: z.literal('restoreArtifact'), payload: z.object({ id: z.string().min(1).max(100) }) }),
  z.object({
    type: z.literal('restoreArtifacts'),
    payload: z.object({ ids: z.array(z.string().min(1).max(100)).min(1).max(600) }),
  }),
  z.object({ type: z.literal('eraseArtifact'), payload: z.object({ id: z.string().min(1).max(100) }) }),
  z.object({
    type: z.literal('eraseArtifacts'),
    payload: z.object({ ids: z.array(z.string().min(1).max(100)).min(1).max(600) }),
  }),
  z.object({ type: z.literal('emptyArtifactsTrash'), payload: empty }),
  z.object({ type: z.literal('markArtifactSeen'), payload: z.object({ id: z.string().min(1).max(100) }) }),
  z.object({
    type: z.literal('readArtifactPreview'),
    payload: z.object({ id: z.string().min(1).max(100), requestId: z.number().int().nonnegative() }),
  }),
  /** 定时 / 事件驱动自动化模块：新增或编辑规则（F6）。 */
  z.object({
    type: z.literal('upsertSchedule'),
    payload: z.object({
      id: z.string().min(1).max(100).optional(),
      name: z.string().min(1).max(200),
      prompt: z.string().min(1).max(50_000),
      frequency: scheduleFrequencySchema,
      backendId: z.string().min(1).max(100),
      projectPath: z.string().min(1).max(4_096).optional(),
      enabled: z.boolean().optional(),
      trigger: z
        .discriminatedUnion('kind', [
          z.object({ kind: z.literal('schedule') }),
          z.object({
            kind: z.literal('event'),
            source: z.enum(['github-pr-comment', 'ci-failure', 'git-hook', 'webhook']),
            repoFilter: z.string().max(300).optional(),
            branchFilter: z.string().max(200).optional(),
            hookEvent: z.enum(['post-commit', 'post-checkout', 'pre-push', 'post-merge']).optional(),
            pollIntervalMinutes: z.number().int().min(1).max(1_440).optional(),
            webhookPath: z.string().max(200).optional(),
          }),
        ])
        .optional(),
      notifyPolicy: z.enum(['always', 'on-findings', 'silent']).optional(),
      webhookSecret: z.string().max(512).optional(),
      scope: scheduleScopeSchema.optional(),
      permissionPreset: z.enum(['read-only', 'workspace-write', 'danger-full-access']).optional(),
      timeLimitMinutes: z.number().int().min(5).max(720).optional(),
    }),
  }),
  /** 手动模拟触发一条事件自动化规则（F6）。 */
  z.object({
    type: z.literal('testAutomationEvent'),
    payload: z.object({
      id: z.string().min(1).max(100),
      summary: z.string().max(1_000).optional(),
    }),
  }),
  z.object({ type: z.literal('toggleSchedule'), payload: z.object({ id: z.string().min(1).max(100), enabled: z.boolean() }) }),
  z.object({ type: z.literal('deleteSchedule'), payload: z.object({ id: z.string().min(1).max(100) }) }),
  z.object({ type: z.literal('runScheduleNow'), ...commandMeta, payload: z.object({ id: z.string().min(1).max(100) }) }),
  z.object({ type: z.literal('cancelScheduleRun'), payload: z.object({ id: z.string().min(1).max(100) }) }),
  z.object({
    type: z.literal('markScheduleRunRead'),
    payload: z.object({
      ruleId: z.string().min(1).max(100).optional(),
      runId: z.string().min(1).max(100).optional(),
    }),
  }),
  /** 智能体模块：新增或编辑智能体预设、直接开启会话或委派任务。 */
  z.object({
    type: z.literal('upsertAgent'),
    payload: z.object({
      id: z.string().min(1).max(100).optional(),
      name: z.string().min(1).max(120),
      specialty: z.string().min(1).max(400),
      instructions: z.string().max(50_000),
      backendId: z.string().min(1).max(100),
      provider: z.string().max(100).optional(),
      model: z.string().max(200).optional(),
      reasoningEffort: z.string().max(100).optional(),
      tools: agentToolsSchema,
    }),
  }),
  z.object({ type: z.literal('deleteAgent'), payload: z.object({ id: z.string().min(1).max(100) }) }),
  z.object({
    type: z.literal('startAgentSession'),
    payload: z.object({
      agentId: z.string().min(1).max(100),
      projectPath: z.string().min(1).max(4_096).optional(),
      initialPrompt: z.string().max(50_000).optional(),
    }),
  }),
  z.object({
    type: z.literal('delegateToAgent'),
    payload: z.object({
      agentId: z.string().min(1).max(100),
      prompt: z.string().min(1).max(50_000),
      projectPath: z.string().min(1).max(4_096).optional(),
      runImmediately: z.boolean().optional(),
    }),
  }),
  /** 委派智能体弹窗：从指定项目目录选择附加文件或文件夹。 */
  z.object({
    type: z.literal('pickTaskFiles'),
    payload: z.object({
      projectPath: z.string().max(4_096).optional(),
      kind: filePickKindSchema.optional(),
    }),
  }),
  /** 按需拉取指定运行时的可用模型与权限列表（如智能体预设切换运行时时刷新模型列表，不切换当前会话底层）。 */
  z.object({
    type: z.literal('fetchBackendModels'),
    payload: z.object({ requestId: z.number().int(), backendId: z.string().min(1).max(100) }),
  }),
  /** 会话模块：按项目分组新建会话或打开指定项目下的会话。 */
  z.object({
    type: z.literal('startProjectSession'),
    payload: z.object({ projectPath: z.string().min(1).max(4_096), backendId: z.string().min(1).max(100).optional() }),
  }),
  z.object({
    type: z.literal('openProjectSession'),
    payload: z.object({
      projectPath: z.string().min(1).max(4_096),
      sessionId: z.string().min(1).max(500),
      backendId: z.string().min(1).max(100).optional(),
    }),
  }),
  /** 会话模块：从会话列表中删除条目（关闭其标签，不再显示；底层历史文件保留）。 */
  z.object({
    type: z.literal('deleteProjectSession'),
    payload: z.object({
      sessionId: z.string().min(1).max(500),
      backendId: z.string().min(1).max(100).optional(),
    }),
  }),
  /** 单会话多智能体协作：发起、停止、重试、回传或清理子会话。 */
  z.object({
    type: z.literal('startSubSession'),
    payload: z.object({
      backendId: z.string().min(1).max(100).optional(),
      agentId: z.string().min(1).max(100).optional(),
      model: z.string().min(1).max(200).optional(),
      reasoningEffort: z.string().min(1).max(100).optional(),
      prompt: z.string().min(1).max(100_000),
      title: z.string().max(200).optional(),
      permission: z.enum(['read-only', 'workspace-write', 'danger-full-access']).optional(),
      after: z.array(z.string().min(1).max(100)).max(20).optional(),
      retryOf: z.string().min(1).max(100).optional(),
      autoReport: z.boolean().optional(),
      parentSessionId: z.string().min(1).max(500).optional(),
      parentTabKey: z.string().min(1).max(100).optional(),
    }),
  }),
  z.object({
    type: z.literal('startSubSessionWorkflow'),
    payload: z.object({
      goal: z.string().min(1).max(100_000),
      steps: z.array(workflowStepSpecSchema).min(1).max(12),
      parentSessionId: z.string().min(1).max(500).optional(),
      parentTabKey: z.string().min(1).max(100).optional(),
    }),
  }),
  z.object({
    type: z.literal('stopSubSession'),
    payload: z.object({
      id: z.string().min(1).max(100),
      cascade: z.boolean().optional(),
    }),
  }),
  z.object({
    type: z.literal('stopAllSubSessions'),
    payload: z.object({
      parentKey: z.string().min(1).max(600).optional(),
    }),
  }),
  z.object({
    type: z.literal('retrySubSession'),
    payload: z.object({
      id: z.string().min(1).max(100),
    }),
  }),
  z.object({
    type: z.literal('reportSubSessionToParent'),
    payload: z.object({
      id: z.string().min(1).max(100),
    }),
  }),
  z.object({
    type: z.literal('dismissSubSession'),
    payload: z.object({
      id: z.string().min(1).max(100),
    }),
  }),
  z.object({
    type: z.literal('clearCompletedSubSessions'),
    payload: z.object({
      parentKey: z.string().min(1).max(600).optional(),
    }),
  }),
  /** 多智能体编排战前简报（Briefing）准备、确认与关闭（P1-6）。 */
  z.object({
    type: z.literal('prepareOrchestrationBriefing'),
    payload: z.object({
      goal: z.string().min(1).max(100_000),
      formation: orchestrationFormationSchema.optional(),
      steps: z.array(workflowStepSpecSchema).min(1).max(12).readonly(),
      standingOrders: standingOrdersSchema.optional(),
      parentSessionId: z.string().min(1).max(500).optional(),
      parentTabKey: z.string().min(1).max(100).optional(),
    }),
  }),
  z.object({
    type: z.literal('confirmOrchestrationBriefing'),
    payload: z.object({
      briefingId: z.string().min(1).max(120),
      resolutions: z.array(briefingConflictResolutionSchema).max(64).readonly().optional(),
      standingOrders: standingOrdersSchema.optional(),
      executeMode: z.enum(['guided', 'direct']).optional(),
    }),
  }),
  z.object({
    type: z.literal('dismissOrchestrationBriefing'),
    payload: z.object({
      briefingId: z.string().min(1).max(120).optional(),
    }),
  }),
] as const;
