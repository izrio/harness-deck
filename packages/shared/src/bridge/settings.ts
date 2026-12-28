/** 底层管理、外观、偏好、项目、云端环境与工作区文件检索消息。 */

import { z } from 'zod';
import { chatCommandSchema, empty } from './primitives.ts';

export const orchestrationFormationSchema = z.enum(['relay', 'pincer', 'race', 'cover']);

export const standingOrdersSchema = z.object({
  maxBudgetUsd: z.number().finite().min(0.5).max(500).optional(),
  maxDurationMinutes: z.number().int().min(1).max(240).optional(),
  isolatedWorktreePerMember: z.boolean(),
  forbidPushToMain: z.boolean(),
  objectives: z.array(z.string().min(1).max(500)).max(32).readonly(),
});

export const workflowStepSpecSchema = z.object({
  id: z.string().min(1).max(64),
  label: z.string().min(1).max(120),
  backendId: z.string().min(1).max(100),
  agentId: z.string().min(1).max(100).optional(),
  model: z.string().min(1).max(200).optional(),
  reasoningEffort: z.string().min(1).max(100).optional(),
  permission: z.enum(['read-only', 'workspace-write', 'danger-full-access']).optional(),
  rolePrompt: z.string().max(8_000).optional(),
  after: z.array(z.string().min(1).max(64)).max(12).readonly().optional(),
  targetPaths: z.array(z.string().min(1).max(1_024)).max(64).readonly().optional(),
});

export const workflowRecipeSchema = z.object({
  id: z.string().min(1).max(100),
  name: z.string().min(1).max(64),
  title: z.string().min(1).max(120),
  description: z.string().max(400).optional(),
  mode: z.enum(['guided', 'direct']),
  steps: z.array(workflowStepSpecSchema).min(1).max(12).readonly(),
  builtin: z.boolean().optional(),
  formation: orchestrationFormationSchema.optional(),
  standingOrders: standingOrdersSchema.optional(),
});

export const settingsMessages = [
  /** 切换底层（设置里配置的 dsh / ACP 代理）。 */
  z.object({ type: z.literal('selectBackend'), payload: z.object({ id: z.string().min(1).max(100) }) }),
  /** 重新探测系统的 Node.js / npm 以及各底层安装状态。 */
  z.object({ type: z.literal('checkBackendEnv'), payload: empty }),
  /** 获取某个底层的可用 npm 版本列表。 */
  z.object({ type: z.literal('fetchBackendVersions'), payload: z.object({ id: z.string().min(1).max(100) }) }),
  /** 通过 npm 安装或切换某个底层的版本。 */
  z.object({
    type: z.literal('installBackend'),
    payload: z.object({ id: z.string().min(1).max(100), version: z.string().min(1).max(100).optional() }),
  }),
  /** 通过 npm 卸载某个底层。 */
  z.object({ type: z.literal('uninstallBackend'), payload: z.object({ id: z.string().min(1).max(100) }) }),
  /** 清除由 Halo 独立托管的版本覆盖，恢复使用系统/外部安装的底层。 */
  z.object({ type: z.literal('resetBackendManagedVersion'), payload: z.object({ id: z.string().min(1).max(100) }) }),
  /** 新增或更新外部 ACP 智能体配置（写入 harnessDeck.backends）。 */
  z.object({
    type: z.literal('upsertBackendProfile'),
    payload: z.object({
      id: z.string().min(1).max(100),
      name: z.string().min(1).max(100),
      command: z.string().min(1).max(1_000),
      args: z.array(z.string().max(1_000)).max(100),
      env: z.record(z.string().min(1).max(200), z.string().max(4_000)),
      installHint: z.string().max(1_000).optional(),
      singleSession: z.boolean().optional(),
    }),
  }),
  /** 拉取用户配置的 ACP 注册表（只读 HTTPS URL，不会执行安装）。 */
  z.object({
    type: z.literal('fetchAcpRegistry'),
    payload: z.object({
      url: z
        .string()
        .url()
        .max(2_000)
        .refine((value) => value.startsWith('https://'), 'only https:// URLs are allowed'),
    }),
  }),
  /** 删除自定义外部智能体，或移除对内置 ACP 智能体的覆盖。 */
  z.object({ type: z.literal('deleteBackendProfile'), payload: z.object({ id: z.string().min(1).max(100) }) }),
  /** 面板里的外观与排版设置：写入 VS Code 设置 harnessDeck.ui.*；null 表示恢复默认。 */
  z.object({
    type: z.literal('setAppearance'),
    payload: z.object({
      theme: z.enum(['system', 'light', 'dark']).nullable().optional(),
      preset: z.enum(['default', 'grove', 'ocean', 'ember', 'iris']).nullable().optional(),
      highContrast: z.boolean().nullable().optional(),
      motion: z.enum(['system', 'on', 'reduced']).nullable().optional(),
      fontSize: z.number().int().min(8).max(32).nullable().optional(),
      fontFamily: z.string().max(500).nullable().optional(),
      lineHeight: z.number().min(1.2).max(2.4).nullable().optional(),
      paragraphSpacing: z.number().int().min(0).max(32).nullable().optional(),
      contentWidth: z.number().int().min(520).max(1600).nullable().optional(),
      codeFontFamily: z.string().max(500).nullable().optional(),
      terminalFontSize: z.number().int().min(9).max(24).nullable().optional(),
      terminalLineHeight: z.number().min(1.1).max(2.4).nullable().optional(),
    }),
  }),
  /** 右侧「文件」面板：按目录懒加载列出工作区子项，或在工作区内递归搜索文件/目录。 */
  z.object({
    type: z.literal('listWorkspaceFiles'),
    payload: z.object({
      requestId: z.number().int(),
      dirPath: z.string().max(4_096).optional(),
      query: z.string().max(1_000).optional(),
      showHidden: z.boolean().optional(),
    }),
  }),
  /** 右侧「文件」面板：在工作区内按文件内容搜索匹配行（优先 `git grep`，非 Git 仓库自动回退纯 Node 扫描）。 */
  z.object({
    type: z.literal('searchWorkspaceContent'),
    payload: z.object({
      requestId: z.number().int(),
      query: z.string().min(1).max(1_000),
    }),
  }),
  /** 设置页里的通用偏好、定时权限、系统通知与诊断高级设置：写入 VS Code 设置。 */
  z.object({
    type: z.literal('setPreferences'),
    payload: z.object({
      language: z.enum(['auto', 'zh', 'en']).optional(),
      includeActiveEditor: z.boolean().optional(),
      showTurnChanges: z.boolean().optional(),
      fetchQuota: z.boolean().optional(),
      sessionExpirationDays: z.number().int().min(0).max(3650).optional(),
      schedulePermission: z.enum(['danger-full-access', 'workspace-write', 'read-only']).optional(),
      orchestration: z
        .object({
          enabled: z.boolean().optional(),
          permissionPolicy: z.enum(['inherit-capped', 'inherit-full', 'read-only', 'workspace-write']).optional(),
          maxConcurrency: z.number().int().min(1).max(8).optional(),
          recipes: z.array(workflowRecipeSchema).max(60).readonly().optional(),
          defaultStandingOrders: standingOrdersSchema.optional(),
        })
        .optional(),
      notifications: z
        .object({
          enabled: z.boolean().optional(),
          onlyWhenUnfocused: z.boolean().optional(),
          onAttention: z.boolean().optional(),
          onTurnComplete: z.boolean().optional(),
          onUnexpectedExit: z.boolean().optional(),
          onScheduledComplete: z.boolean().optional(),
        })
        .optional(),
      advanced: z
        .object({
          dshPath: z.string().max(1_000).optional(),
          dshProfile: z.string().max(200).optional(),
          zcodePath: z.string().max(1_000).optional(),
          claudePath: z.string().max(1_000).optional(),
          piPath: z.string().max(1_000).optional(),
          codexPath: z.string().max(1_000).optional(),
          codebuddyPath: z.string().max(1_000).optional(),
          backendTrace: z.boolean().optional(),
        })
        .optional(),
      chatCommands: z.array(chatCommandSchema).max(200).readonly().optional(),
      keepAwakeWhileRunning: z.boolean().optional(),
    }),
  }),
  /** 发送测试系统通知。 */
  z.object({ type: z.literal('testNotification'), payload: empty }),
  /** 更新某个项目的 worktree 配置（复制文件、准备命令、验收命令、归档命令与启动策略）。 */
  z.object({
    type: z.literal('setProjectWorktreeConfig'),
    payload: z.object({
      path: z.string().min(1).max(4_096),
      copyFiles: z.array(z.string().max(1_000)).max(200),
      setupCommands: z.array(z.string().max(2_000)).max(50),
      verifyCommands: z.array(z.string().max(2_000)).max(50),
      archiveCommands: z.array(z.string().max(2_000)).max(50).optional(),
      setupAgentStartupPolicy: z.enum(['wait-for-setup', 'parallel']).optional(),
      defaultTabs: z
        .array(
          z.object({
            kind: z.enum(['terminal', 'browser', 'chat']),
            title: z.string().max(120).optional(),
            command: z.string().max(1_000).optional(),
            url: z.string().max(2_000).optional(),
          }),
        )
        .max(20)
        .optional(),
      portOffsetStep: z.number().int().min(1).max(10_000).optional(),
    }),
  }),
  /** `halo` CLI PATH 安装管理（F2）。 */
  z.object({ type: z.literal('getCliStatus'), payload: empty }),
  z.object({ type: z.literal('installHaloCli'), payload: empty }),
  z.object({ type: z.literal('uninstallHaloCli'), payload: empty }),
  /** 选择并添加一个本地项目目录到最近项目列表；传入 `path` 时直接添加（便于移动端/无头宿主输入路径）。 */
  z.object({
    type: z.literal('addRecentProject'),
    payload: z.object({ path: z.string().min(1).max(4_096).optional() }),
  }),
  /** 从最近项目列表中移除（不删除磁盘文件）。 */
  z.object({ type: z.literal('removeRecentProject'), payload: z.object({ path: z.string().min(1).max(4_096) }) }),
  /** 在当前会话或新窗口中打开对应项目目录；`inPlace: true` 表示在当前面板内就地切换工作区。 */
  z.object({
    type: z.literal('openProject'),
    payload: z.object({ path: z.string().min(1).max(4_096), inPlace: z.boolean().optional() }),
  }),
  /** 添加并配对一个云端开发环境（Colab / 远端 Linux / 自定义 Halo Server）。 */
  z.object({
    type: z.literal('addCloudEnvironment'),
    payload: z.object({
      name: z.string().max(120).optional(),
      provider: z.enum(['colab', 'linux', 'ssh', 'custom']).optional(),
      pairingUrlOrEndpoint: z.string().max(2_048).optional(),
      pairingCode: z.string().max(256).optional(),
      ssh: z
        .object({
          host: z.string().min(1).max(255),
          user: z.string().max(120).optional(),
          port: z.number().int().min(1).max(65535).optional(),
          identityFile: z.string().max(1_024).optional(),
          remotePath: z.string().min(1).max(2_048),
          remotePort: z.number().int().min(1).max(65535).optional(),
          sidecarPath: z.string().max(2_048).optional(),
        })
        .optional(),
      connectNow: z.boolean().optional(),
    }),
  }),
  /** 更新已保存云环境的名称、类型或隧道配对链接（如 Colab 重启后刷新隧道地址）。 */
  z.object({
    type: z.literal('updateCloudEnvironment'),
    payload: z.object({
      id: z.string().min(1).max(120),
      name: z.string().max(120).optional(),
      provider: z.enum(['colab', 'linux', 'ssh', 'custom']).optional(),
      pairingUrlOrEndpoint: z.string().min(1).max(2_048).optional(),
      pairingCode: z.string().max(256).optional(),
      ssh: z
        .object({
          host: z.string().min(1).max(255),
          user: z.string().max(120).optional(),
          port: z.number().int().min(1).max(65535).optional(),
          identityFile: z.string().max(1_024).optional(),
          remotePath: z.string().min(1).max(2_048),
          remotePort: z.number().int().min(1).max(65535).optional(),
          sidecarPath: z.string().max(2_048).optional(),
        })
        .optional(),
      reconnect: z.boolean().optional(),
    }),
  }),
  /** 切换到并连接指定云端开发环境。 */
  z.object({
    type: z.literal('connectCloudEnvironment'),
    payload: z.object({ id: z.string().min(1).max(120) }),
  }),
  /** 断开当前云端环境并切回本地工作区。 */
  z.object({
    type: z.literal('disconnectCloudEnvironment'),
    payload: empty,
  }),
  /** 删除一个已保存的云端开发环境及其本地保存的配对凭据。 */
  z.object({
    type: z.literal('removeCloudEnvironment'),
    payload: z.object({ id: z.string().min(1).max(120) }),
  }),
  /** 在当前已连接的云端环境中切换远端工作目录。 */
  z.object({
    type: z.literal('switchCloudProject'),
    payload: z.object({ path: z.string().min(1).max(4_096) }),
  }),
  /** 为项目创建 git worktree 并执行复制文件与准备命令。 */
  z.object({
    type: z.literal('createWorktree'),
    payload: z.object({ path: z.string().min(1).max(4_096), branch: z.string().max(200).optional() }),
  }),
  /** 执行项目的验收命令。 */
  z.object({ type: z.literal('runProjectVerify'), payload: z.object({ path: z.string().min(1).max(4_096) }) }),
] as const;
