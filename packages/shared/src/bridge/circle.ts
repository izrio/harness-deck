/** 市场官方插件启停与团队协作圈（Halo Circle）消息协议。 */

import { z } from 'zod';
import { empty } from './primitives.ts';

const trustLevelSchema = z.enum(['L0', 'L1', 'L2', 'L3', 'L4']);

const boundRepoSchema = z.object({
  repoKey: z.string().min(1).max(120),
  localPath: z.string().min(1).max(4_096),
  role: z.string().max(120).optional(),
});

const repoProbesSchema = z.object({
  typecheck: z.string().max(500).optional(),
  lint: z.string().max(500).optional(),
  build: z.string().max(500).optional(),
  singleTest: z.string().max(500).optional(),
  fullTest: z.string().max(500).optional(),
});

export const circleMessages = [
  /** 市场 -> 插件：启用或停用官方预置模块化插件。 */
  z.object({
    type: z.literal('togglePlugin'),
    payload: z.object({
      id: z.literal('halo.circle'),
      enabled: z.boolean(),
    }),
  }),
  /** 保存本地协作圈连接与接待配置。 */
  z.object({
    type: z.literal('circleSaveConfig'),
    payload: z.object({
      hubMode: z.enum(['remote', 'embedded']).optional(),
      hubUrl: z.string().max(1_000).optional(),
      inviteCode: z.string().max(200).optional(),
      circleName: z.string().max(120).optional(),
      handle: z.string().min(1).max(80).optional(),
      displayName: z.string().min(1).max(120).optional(),
      avatar: z.string().max(120_000).optional(),
      roleTag: z.string().max(80).optional(),
      gitlabBaseUrl: z.string().max(1_000).optional(),
      gitlabUsername: z.string().max(120).optional(),
      gitlabToken: z.string().max(1_000).optional(),
      trustLevel: trustLevelSchema.optional(),
      trustOverrides: z.record(z.string().min(1).max(80), trustLevelSchema).optional(),
      receptionBackendId: z.string().max(100).optional(),
      receptionModel: z.string().max(200).optional(),
      dailyQuotaLimit: z.number().int().min(1).max(1_000).optional(),
      maxHops: z.number().int().min(1).max(8).optional(),
      dndEnabled: z.boolean().optional(),
      boundRepos: z.array(boundRepoSchema).max(50).optional(),
      circleIgnorePatterns: z.array(z.string().min(1).max(200)).max(100).optional(),
    }),
  }),
  /** 连接远程内网 circle-hub 或一键启动本机内嵌 Hub。 */
  z.object({
    type: z.literal('circleConnect'),
    payload: z.object({
      mode: z.enum(['remote', 'embedded']).optional(),
    }),
  }),
  /** 在已部署的 circle-hub 服务上动态新建一个圈子（支持配置圈子名、邀请码与该圈子专属 GitLab 参数），创建后自动连入。 */
  z.object({
    type: z.literal('circleCreateRemote'),
    payload: z.object({
      mode: z.enum(['remote', 'embedded']).optional(),
      hubUrl: z.string().max(1_000).optional(),
      circleName: z.string().min(1).max(120),
      inviteCode: z.string().max(200).optional(),
      gitlabBaseUrl: z.string().max(1_000).optional(),
      gitlabToken: z.string().max(1_000).optional(),
      gitlabWebhookSecret: z.string().max(500).optional(),
      createSecret: z.string().max(500).optional(),
      maxHops: z.number().int().min(1).max(8).optional(),
    }),
  }),
  /** 查询指定 Hub 服务上已存在的圈子目录（脱敏列表，方便选择加入）。 */
  z.object({
    type: z.literal('circleListRemote'),
    payload: z.object({
      hubUrl: z.string().max(1_000).optional(),
    }),
  }),
  /** 运行期动态修改当前圈子在 Hub 端的配置参数（圈子名、邀请码、GitLab 参数，免重启 Docker 立即生效）。 */
  z.object({
    type: z.literal('circleUpdateServerSettings'),
    payload: z.object({
      circleName: z.string().min(1).max(120).optional(),
      inviteCode: z.string().min(1).max(200).optional(),
      gitlabBaseUrl: z.string().max(1_000).optional(),
      gitlabToken: z.string().max(1_000).optional(),
      gitlabWebhookSecret: z.string().max(500).optional(),
      maxHops: z.number().int().min(1).max(8).optional(),
    }),
  }),
  z.object({ type: z.literal('circleDisconnect'), payload: empty }),
  z.object({ type: z.literal('circleSyncNow'), payload: empty }),
  z.object({
    type: z.literal('circleSelectChannel'),
    payload: z.object({ channelId: z.string().min(1).max(120) }),
  }),
  /** 在频道内发言（自动解析 `@handle` 触发对应队友 AI 或云端 Bot）。 */
  z.object({
    type: z.literal('circleSendMessage'),
    payload: z.object({
      channelId: z.string().min(1).max(120),
      content: z.string().min(1).max(20_000),
      repoKey: z.string().max(120).optional(),
    }),
  }),
  /** 在某条消息的 Thread 中回复。 */
  z.object({
    type: z.literal('circleReplyThread'),
    payload: z.object({
      messageId: z.string().min(1).max(120),
      content: z.string().min(1).max(20_000),
    }),
  }),
  /** 审批/采纳 L2/L3 任务交付（合并到分支或创建 GitLab MR）。 */
  z.object({
    type: z.literal('circleApproveTask'),
    payload: z.object({
      taskId: z.string().min(1).max(120),
      action: z.enum(['accept', 'create_mr', 'run_now']),
    }),
  }),
  /** 一键打回交付并记入错题本 + 采集 Eval 成对样本。 */
  z.object({
    type: z.literal('circleRejectTask'),
    payload: z.object({
      taskId: z.string().min(1).max(120),
      reason: z.string().min(1).max(2_000),
      recordLesson: z.boolean().optional(),
      scope: z.string().max(200).optional(),
    }),
  }),
  /** 将圈子任务一键接管到当前 Halo 本地主对话继续处理。 */
  z.object({
    type: z.literal('circleTakeoverTask'),
    payload: z.object({
      taskId: z.string().min(1).max(120),
    }),
  }),
  /** 标记跨仓巡检/雷达告警为已知并忽略 N 天。 */
  z.object({
    type: z.literal('circleIgnoreAlert'),
    payload: z.object({
      alertId: z.string().min(1).max(120),
      days: z.number().int().min(1).max(365).optional(),
    }),
  }),
  /** 跨仓模块路由与验证探针管理。 */
  z.object({
    type: z.literal('circleUpsertRepoRoute'),
    payload: z.object({
      repoKey: z.string().min(1).max(120),
      gitlabProjectPath: z.string().min(1).max(300),
      gitlabProjectId: z.number().int().positive().optional(),
      defaultBranch: z.string().min(1).max(120),
      roleTag: z.string().min(1).max(80),
      ownerHandles: z.array(z.string().min(1).max(80)).max(20),
      directoryOwners: z.record(z.string().min(1).max(200), z.array(z.string().min(1).max(80)).max(10)).optional(),
      protectedPaths: z.array(z.string().min(1).max(300)).max(100),
      probes: repoProbesSchema,
      contractPath: z.string().max(500).optional(),
    }),
  }),
  z.object({
    type: z.literal('circleDeleteRepoRoute'),
    payload: z.object({ repoKey: z.string().min(1).max(120) }),
  }),
  /** 新建或更新云端 Docker Bot（支持内置托管与 BYO-Docker、全底层、模型、三层 Rules 与 MCP 挂载）。 */
  z.object({
    type: z.literal('circleUpsertBot'),
    payload: z.object({
      id: z.string().min(1).max(120).optional(),
      handle: z.string().min(1).max(80),
      name: z.string().min(1).max(120),
      description: z.string().max(1_000),
      loopKind: z.enum(['fast', 'slow']),
      templateId: z.enum([
        'daily-code-scan',
        'api-contract-guard',
        'mr-impact-radar',
        'ci-red-rescue',
        'nightly-retro',
        'constraint-gc',
        'custom',
      ]),
      runtimeMode: z.enum(['managed', 'byo-docker']),
      enabled: z.boolean(),
      triggers: z.array(z.enum(['cron', 'mention', 'gitlab_webhook'])).min(1).max(3),
      cronExpression: z.string().max(120).optional(),
      webhookEvents: z.array(z.enum(['merge_request', 'push', 'pipeline'])).max(3).optional(),
      targetRepos: z.array(z.string().min(1).max(120)).max(50),
      prompt: z.string().min(1).max(20_000),
      backendKind: z
        .enum(['auto', 'claude', 'codex', 'pi', 'dsh', 'zcode', 'codebuddy', 'acp', 'api-agent'])
        .optional(),
      backendId: z.string().max(120).optional(),
      acpCommand: z.string().max(300).optional(),
      acpArgs: z.array(z.string().max(300)).max(32).optional(),
      model: z.string().max(200).optional(),
      reasoningEffort: z.enum(['low', 'medium', 'high', 'max']).optional(),
      permission: z.enum(['read-only', 'workspace-write', 'danger-full-access']).optional(),
      useRepoRules: z.boolean().optional(),
      useCircleLessons: z.boolean().optional(),
      skillIds: z.array(z.string().min(1).max(120)).max(50).optional(),
      customRules: z.string().max(20_000).optional(),
      builtinMcpCircle: z.boolean().optional(),
      builtinMcpGitlab: z.boolean().optional(),
      mcpServerIds: z.array(z.string().min(1).max(120)).max(50).optional(),
    }),
  }),
  z.object({
    type: z.literal('circleDeleteBot'),
    payload: z.object({ botId: z.string().min(1).max(120) }),
  }),
  /** 新建或更新圈子共享 Skill / 规则包。 */
  z.object({
    type: z.literal('circleUpsertSharedSkill'),
    payload: z.object({
      id: z.string().min(1).max(120).optional(),
      name: z.string().min(1).max(120),
      description: z.string().max(500).optional(),
      content: z.string().min(1).max(50_000),
      scope: z.string().max(200).optional(),
      sourceKind: z.enum(['manual', 'imported']).optional(),
      importedFrom: z.string().max(200).optional(),
      enabled: z.boolean().optional(),
    }),
  }),
  z.object({
    type: z.literal('circleDeleteSharedSkill'),
    payload: z.object({ skillId: z.string().min(1).max(120) }),
  }),
  /** 从本机 Halo 已安装 Skills 一键导入一条 Skill（读取 SKILL.md 正文）同步到圈子共享库。 */
  z.object({
    type: z.literal('circleImportLocalSkill'),
    payload: z.object({ localSkillId: z.string().min(1).max(160) }),
  }),
  /** 新建或更新圈子共享 MCP 服务器（敏感 Header/Env 仅存 Hub 服务端）。 */
  z.object({
    type: z.literal('circleUpsertSharedMcp'),
    payload: z.object({
      id: z.string().min(1).max(120).optional(),
      name: z.string().min(1).max(120),
      description: z.string().max(500).optional(),
      transport: z.enum(['http', 'sse', 'stdio']),
      url: z.string().max(1_000).optional(),
      headers: z.record(z.string().min(1).max(120), z.string().max(2_000)).optional(),
      command: z.string().max(300).optional(),
      args: z.array(z.string().max(500)).max(40).optional(),
      env: z.record(z.string().min(1).max(120), z.string().max(2_000)).optional(),
      enabled: z.boolean().optional(),
      readOnlyHint: z.boolean().optional(),
      importedFrom: z.string().max(200).optional(),
    }),
  }),
  z.object({
    type: z.literal('circleDeleteSharedMcp'),
    payload: z.object({ serverId: z.string().min(1).max(120) }),
  }),
  /** 从本机 Halo 已配置 MCP 一键导入到圈子共享 MCP 池（自动剔除个人敏感凭证）。 */
  z.object({
    type: z.literal('circleImportLocalMcp'),
    payload: z.object({ localServerId: z.string().min(1).max(160) }),
  }),
  /** 立即手动触发一次云端 Bot（快环巡检 / 夜间复盘 / 约束 GC）。 */
  z.object({
    type: z.literal('circleTriggerBot'),
    payload: z.object({ botId: z.string().min(1).max(120) }),
  }),
  /** 手动录错题或记录一次复发（支持指定 dateKey 用于验证/补录）。 */
  z.object({
    type: z.literal('circleRecordLesson'),
    payload: z.object({
      scope: z.string().min(1).max(200),
      pattern: z.string().min(1).max(1_000),
      triggerCondition: z.string().min(1).max(1_000),
      summary: z.string().min(1).max(2_000),
      source: z
        .enum(['git_rework', 'gitlab_review', 'circle_reject', 'guardrail_block', 'cross_repo_friction', 'manual'])
        .optional(),
      dateKey: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u).optional(),
      repoKey: z.string().max(120).optional(),
      commitHash: z.string().max(64).optional(),
      mrUrl: z.string().max(500).optional(),
    }),
  }),
  /** 批准三振晋升提案并生成业务仓硬门禁 MR（或标记已晋升）。 */
  z.object({
    type: z.literal('circleApprovePromotion'),
    payload: z.object({
      lessonId: z.string().min(1).max(120),
      hardeningKind: z.enum(['lint_ast', 'regression_test', 'code_standard']).optional(),
    }),
  }),
  z.object({
    type: z.literal('circleArchiveLesson'),
    payload: z.object({ lessonId: z.string().min(1).max(120) }),
  }),
  z.object({ type: z.literal('circleRunGc'), payload: empty }),
  z.object({ type: z.literal('circleDismissBotToken'), payload: empty }),
] as const;
