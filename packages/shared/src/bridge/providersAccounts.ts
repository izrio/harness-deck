/** 服务商、协议转换网关、订阅额度、官方账号与渠道路由消息。 */

import { z } from 'zod';
import { empty } from './primitives.ts';

export const providersAccountsMessages = [
  /** 设置 -> Agent -> 服务商：管理第三方编程套餐与自定义模型接口，并绑定到智能体。 */
  z.object({
    type: z.literal('upsertProvider'),
    payload: z.object({
      id: z.string().max(100).optional(),
      name: z.string().min(1).max(120),
      presetId: z.string().max(100).optional(),
      /** undefined 表示保留已有密钥；空字符串表示清除密钥；非空字符串写入本机 SecretStorage。 */
      apiKey: z.string().max(4_000).optional(),
      anthropicUrl: z.string().max(2_000).optional(),
      openaiChatUrl: z.string().max(2_000).optional(),
      openaiResponsesUrl: z.string().max(2_000).optional(),
      geminiUrl: z.string().max(2_000).optional(),
      convertOpenaiToAnthropic: z.boolean().optional(),
      fallbackProviderIds: z.array(z.string().min(1).max(100)).max(20).optional(),
      cooldownSeconds: z.number().int().min(5).max(3_600).optional(),
      answerTimeoutMs: z.number().int().min(1_000).max(300_000).optional(),
      proxyMode: z.enum(['follow', 'direct', 'custom']).optional(),
      proxyUrl: z.string().max(2_000).optional(),
      priceRate: z.number().min(0).max(100).optional(),
      modelMapping: z
        .array(
          z.object({
            pattern: z.string().min(1).max(200),
            target: z.string().min(1).max(200),
          }),
        )
        .max(100)
        .optional(),
      keyRotation: z.enum(['rotate', 'order']).optional(),
      keyPool: z
        .array(
          z.object({
            id: z.string().max(100).optional(),
            label: z.string().max(80).optional(),
            /** undefined 保留原密钥；空串清除；非空写入 SecretStorage。 */
            apiKey: z.string().max(4_000).optional(),
            disabled: z.boolean().optional(),
            remove: z.boolean().optional(),
          }),
        )
        .max(32)
        .optional(),
      models: z
        .array(
          z.object({
            id: z.string().min(1).max(200),
            name: z.string().max(200).optional(),
            contextWindow: z.string().max(50).optional(),
            maxOutputTokens: z.string().max(50).optional(),
            efforts: z.array(z.string().max(60)).max(20).readonly().optional(),
            vision: z.boolean().optional(),
          }),
        )
        .max(200),
      defaultModel: z.string().max(200).optional(),
      smallModel: z.string().max(200).optional(),
      boundBackendIds: z.array(z.string().min(1).max(100)).max(100),
      boundAgentIds: z.array(z.string().min(1).max(100)).max(100).optional(),
    }),
  }),
  z.object({ type: z.literal('deleteProvider'), payload: z.object({ id: z.string().min(1).max(100) }) }),
  /** 设置 -> Agent -> 服务商：启停本地协议转换网关（OpenAI 兼容 -> Claude Anthropic，默认关闭）。 */
  z.object({
    type: z.literal('setProtocolGateway'),
    payload: z.object({ enabled: z.boolean() }),
  }),
  z.object({ type: z.literal('clearProtocolGatewayLogs'), payload: empty }),
  z.object({
    type: z.literal('bindProviderAgents'),
    payload: z.object({
      id: z.string().min(1).max(100),
      boundBackendIds: z.array(z.string().min(1).max(100)).max(100),
      boundAgentIds: z.array(z.string().min(1).max(100)).max(100).optional(),
    }),
  }),
  z.object({
    type: z.literal('fetchProviderModels'),
    payload: z.object({
      requestId: z.number().int(),
      providerId: z.string().max(100).optional(),
      apiKey: z.string().max(4_000).optional(),
      anthropicUrl: z.string().max(2_000).optional(),
      openaiChatUrl: z.string().max(2_000).optional(),
      openaiResponsesUrl: z.string().max(2_000).optional(),
    }),
  }),
  /** 悬浮上下文旁的用量标识或回合结束时查询官方订阅额度；force=true 时跳过宿主缓存实时刷新；可显式指定目标底层/账号，避免切标签并发期间查错账号。 */
  z.object({
    type: z.literal('fetchQuota'),
    payload: z.object({
      requestId: z.number().int(),
      force: z.boolean().optional(),
      backendId: z.string().min(1).max(100).optional(),
      accountId: z.string().min(1).max(120).optional(),
    }),
  }),
  /** 设置 -> Agent -> 账号：官方渠道多账号管理与智能体渠道路由切换（官方 ↔ 服务商）。 */
  z.object({
    type: z.literal('upsertAccount'),
    payload: z.object({
      id: z.string().max(120).optional(),
      backendId: z.string().min(1).max(100),
      label: z.string().max(120),
      isolateSessions: z.boolean().optional(),
      region: z.enum(['cn', 'ai', 'internal', '']).optional(),
      /** 仅 dsh 官方 API Key 账号使用：undefined 保留原密钥，空串清除，非空写入 SecretStorage。 */
      apiKey: z.string().max(4_000).optional(),
      /** 仅 CodeBuddy 官方额度查询 Cookie 使用：undefined 保留，空串清除，非空写入 SecretStorage。 */
      usageCookie: z.string().max(8_000).optional(),
      /** 自定义标签（如 主力 / 备用 / 团队）。 */
      tags: z.array(z.string().max(40)).max(12).optional(),
      /** 可选账号备注。 */
      notes: z.string().max(300).optional(),
      /** 是否临时禁用（禁用后不参与低配额自动切号）。 */
      disabled: z.boolean().optional(),
      /** 保存后是否立即设为该智能体的激活官方账号。 */
      setActive: z.boolean().optional(),
    }),
  }),
  z.object({ type: z.literal('deleteAccount'), payload: z.object({ id: z.string().min(1).max(120) }) }),
  z.object({
    type: z.literal('toggleAccountDisabled'),
    payload: z.object({ id: z.string().min(1).max(120), disabled: z.boolean() }),
  }),
  z.object({
    type: z.literal('refreshAccount'),
    payload: z.object({
      id: z.string().min(1).max(120),
      backendId: z.string().min(1).max(100),
      includeQuota: z.boolean().optional(),
    }),
  }),
  z.object({
    type: z.literal('setAccountAutomation'),
    payload: z.object({
      autoSwitchEnabled: z.boolean().optional(),
      autoSwitchThresholdPercent: z.number().int().min(0).max(50).optional(),
      autoSwitchStrategy: z.enum(['highest-quota', 'round-robin', 'expiring-soon']).optional(),
      cacheStickySession: z.boolean().optional(),
      autoRefreshIntervalMin: z.number().int().min(0).max(1_440).optional(),
      codebuddyAutoCheckin: z.boolean().optional(),
    }),
  }),
  /** 触发指定账号或支持签到的全部官方账号（如 CodeBuddy）的每日签到。 */
  z.object({
    type: z.literal('checkinAccount'),
    payload: z.object({
      id: z.string().min(1).max(120).optional(),
      backendId: z.string().min(1).max(100).optional(),
    }),
  }),
  z.object({
    type: z.literal('importAccounts'),
    payload: z.object({
      rawJson: z.string().min(1).max(500_000),
      defaultBackendId: z.string().max(100).optional(),
    }),
  }),
  z.object({
    type: z.literal('exportAccounts'),
    payload: z.object({
      requestId: z.number().int(),
      includeSecrets: z.boolean().optional(),
      backendId: z.string().max(100).optional(),
    }),
  }),
  z.object({
    type: z.literal('loginAccount'),
    payload: z.object({
      id: z.string().min(1).max(120),
      backendId: z.string().min(1).max(100).optional(),
    }),
  }),
  z.object({
    type: z.literal('cancelAccountLogin'),
    payload: z.object({
      id: z.string().max(120).optional(),
      /** 为 true 时同时清除登录进度（关闭弹窗），否则仅取消进行中的登录并保留「已取消」提示。 */
      dismiss: z.boolean().optional(),
    }),
  }),
  z.object({
    type: z.literal('submitAccountLoginCode'),
    payload: z.object({
      id: z.string().max(120).optional(),
      code: z.string().trim().min(1).max(8192),
    }),
  }),
  z.object({
    type: z.literal('checkAccountLogin'),
    payload: z.object({
      id: z.string().max(120).optional(),
    }),
  }),
  z.object({ type: z.literal('logoutAccount'), payload: z.object({ id: z.string().min(1).max(120) }) }),
  z.object({
    type: z.literal('refreshAccounts'),
    payload: z.object({
      backendId: z.string().max(100).optional(),
      includeQuota: z.boolean().optional(),
    }),
  }),
  z.object({
    type: z.literal('setBackendChannel'),
    payload: z.object({
      backendId: z.string().min(1).max(100),
      mode: z.enum(['official', 'provider']),
      accountId: z.string().max(120).optional(),
      providerId: z.string().max(100).optional(),
      /** `'session'` 隔离其他已打开标签与已提交历史会话，同时记住本次选择作为后续新建会话的默认渠道；缺省或 `'default'` 修改该智能体的默认渠道并同步当前空闲活动会话。 */
      scope: z.enum(['session', 'default']).optional(),
      sessionId: z.string().max(200).optional(),
      tabKey: z.string().max(120).optional(),
    }),
  }),
  /** 流式截断自动续传开关（针对支持 prefill 的协议/上游）。 */
  z.object({
    type: z.literal('setStreamContinuation'),
    payload: z.object({ enabled: z.boolean() }),
  }),
  /** 端侧可逆隐私脱敏网关配置（支持按敏感类别分级动作）。 */
  z.object({
    type: z.literal('setPrivacyMasking'),
    payload: z.object({
      enabled: z.boolean(),
      maskSecrets: z.boolean(),
      maskEmails: z.boolean(),
      maskIps: z.boolean(),
      actions: z
        .object({
          secrets: z.enum(['mask', 'warn', 'block', 'off']),
          emails: z.enum(['mask', 'warn', 'block', 'off']),
          ips: z.enum(['mask', 'warn', 'block', 'off']),
          custom: z.enum(['mask', 'warn', 'block', 'off']),
        })
        .optional(),
      customTerms: z.array(z.string().max(200)).max(200),
      neverMask: z.array(z.string().max(200)).max(200),
    }),
  }),
  /** 端侧隐私脱敏实时沙盒预览（纯内存演算，不落盘、不污染会话映射表）。 */
  z.object({
    type: z.literal('previewPrivacyMasking'),
    payload: z.object({
      requestId: z.number().int(),
      text: z.string().max(20_000),
      config: z
        .object({
          enabled: z.boolean(),
          maskSecrets: z.boolean(),
          maskEmails: z.boolean(),
          maskIps: z.boolean(),
          actions: z
            .object({
              secrets: z.enum(['mask', 'warn', 'block', 'off']),
              emails: z.enum(['mask', 'warn', 'block', 'off']),
              ips: z.enum(['mask', 'warn', 'block', 'off']),
              custom: z.enum(['mask', 'warn', 'block', 'off']),
            })
            .optional(),
          customTerms: z.array(z.string().max(200)).max(200),
          neverMask: z.array(z.string().max(200)).max(200),
        })
        .optional(),
    }),
  }),
  /** 清空内存中的近期隐私脱敏审计记录。 */
  z.object({ type: z.literal('clearPrivacyAudit'), payload: empty }),
  /** 新增或更新命名路由组（虚拟模型 `group/<id>`）。 */
  z.object({
    type: z.literal('upsertRoutingGroup'),
    payload: z.object({
      id: z.string().max(100).optional(),
      name: z.string().min(1).max(120),
      strategy: z.enum(['smart', 'order', 'rotate', 'usage', 'pace']),
      cacheSticky: z.boolean().optional(),
      description: z.string().max(300).optional(),
      members: z
        .array(
          z.object({
            id: z.string().max(100).optional(),
            providerId: z.string().min(1).max(100),
            model: z.string().min(1).max(200),
            weight: z.number().int().min(1).max(100).optional(),
            disabled: z.boolean().optional(),
          }),
        )
        .max(32),
    }),
  }),
  /** 删除命名路由组。 */
  z.object({
    type: z.literal('deleteRoutingGroup'),
    payload: z.object({ id: z.string().min(1).max(100) }),
  }),
  /** 测试命名路由组当前策略决策（只读模拟或轻量探测）。 */
  z.object({
    type: z.literal('testRoutingGroup'),
    payload: z.object({
      requestId: z.number().int(),
      id: z.string().min(1).max(100),
    }),
  }),
  /** 保存或编辑一键场景方案（Profile）。 */
  z.object({
    type: z.literal('upsertSceneProfile'),
    payload: z.object({
      id: z.string().max(100).optional(),
      name: z.string().min(1).max(80),
      description: z.string().max(240).optional(),
      icon: z.enum(['bolt', 'wallet', 'layers', 'shield', 'sparkles']).optional(),
      privacyMaskingEnabled: z.boolean().nullable().optional(),
      entries: z
        .array(
          z.object({
            backendId: z.string().min(1).max(100),
            channel: z.union([
              z.object({ mode: z.literal('official'), accountId: z.string().max(120).optional() }),
              z.object({ mode: z.literal('provider'), providerId: z.string().min(1).max(100) }),
            ]),
            model: z.string().max(200).optional(),
            reasoningEffort: z.string().max(60).optional(),
          }),
        )
        .max(64),
    }),
  }),
  /** 一键捕获当前所有智能体的渠道/模型/推理强度配置为新场景方案。 */
  z.object({
    type: z.literal('captureSceneProfile'),
    payload: z.object({
      name: z.string().min(1).max(80),
      description: z.string().max(240).optional(),
      icon: z.enum(['bolt', 'wallet', 'layers', 'shield', 'sparkles']).optional(),
      includePrivacyState: z.boolean().optional(),
      privacyMaskingEnabled: z.boolean().nullable().optional(),
    }),
  }),
  /** 一键原子应用指定场景方案。 */
  z.object({
    type: z.literal('applySceneProfile'),
    payload: z.object({ id: z.string().min(1).max(100) }),
  }),
  /** 删除场景方案。 */
  z.object({
    type: z.literal('deleteSceneProfile'),
    payload: z.object({ id: z.string().min(1).max(100) }),
  }),
  /** 手动清除单个或全部服务商的 429/5xx 熔断冷却状态。 */
  z.object({
    type: z.literal('resetProviderCooldown'),
    payload: z.object({ providerId: z.string().min(1).max(100).optional() }),
  }),
  /** 查询本地持久化用量与费用账本汇总。 */
  z.object({
    type: z.literal('fetchUsageSummary'),
    payload: z.object({
      requestId: z.number().int(),
      range: z.enum(['24h', '7d', '30d', 'all']),
    }),
  }),
  /** 导出本地用量与费用账本为 CSV。 */
  z.object({
    type: z.literal('exportUsageCsv'),
    payload: z.object({
      requestId: z.number().int(),
      range: z.enum(['24h', '7d', '30d', 'all']),
    }),
  }),
  /** 设置日/月费用预算告警阈值（null 表示清除）。 */
  z.object({
    type: z.literal('setUsageBudget'),
    payload: z.object({
      dailyUsd: z.number().min(0).max(100_000).nullable().optional(),
      monthlyUsd: z.number().min(0).max(1_000_000).nullable().optional(),
    }),
  }),
  /** 清空本地用量与费用账本。 */
  z.object({ type: z.literal('clearUsageLedger'), payload: empty }),
  /** 配置跨设备零知识加密配置同步。 */
  z.object({
    type: z.literal('setConfigSync'),
    payload: z.object({
      enabled: z.boolean().optional(),
      storageId: z.string().max(120).optional(),
      remoteFileName: z.string().max(200).optional(),
      includeSecrets: z.boolean().optional(),
      autoSyncIntervalMin: z.number().int().min(0).max(1_440).optional(),
      /** undefined 保留原口令，空串清除，非空写入 SecretStorage。 */
      passphrase: z.string().max(1_000).optional(),
    }),
  }),
  /** 立即执行一次加密配置推送或拉取同步。 */
  z.object({
    type: z.literal('runConfigSync'),
    payload: z.object({
      requestId: z.number().int(),
      direction: z.enum(['push', 'pull']),
      strategy: z.enum(['merge', 'overwrite']).optional(),
      passphrase: z.string().max(1_000).optional(),
    }),
  }),
  /** 预览项目目录重命名/移动时的会话搬迁影响范围（只读，不修改磁盘）。 */
  z.object({
    type: z.literal('previewSessionRelocation'),
    payload: z.object({
      requestId: z.number().int(),
      oldPath: z.string().min(1).max(4_096),
      newPath: z.string().min(1).max(4_096),
    }),
  }),
  /** 执行项目会话路径搬迁（执行前自动创建完整备份，可一键回滚）。 */
  z.object({
    type: z.literal('executeSessionRelocation'),
    payload: z.object({
      requestId: z.number().int(),
      oldPath: z.string().min(1).max(4_096),
      newPath: z.string().min(1).max(4_096),
      overwrite: z.boolean().optional(),
    }),
  }),
  /** 回滚一次已执行的项目会话路径搬迁。 */
  z.object({
    type: z.literal('rollbackSessionRelocation'),
    payload: z.object({
      requestId: z.number().int(),
      relocationId: z.string().min(1).max(120),
    }),
  }),
] as const;
