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
      convertOpenaiToAnthropic: z.boolean().optional(),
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
      region: z.enum(['cn', 'ai', 'internal']).optional(),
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
      autoSwitchStrategy: z.enum(['highest-quota', 'round-robin']).optional(),
      autoRefreshIntervalMin: z.number().int().min(0).max(1_440).optional(),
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
      /** `'session'` 仅对当前会话/标签生效（隔离其他会话与工具默认渠道）；缺省或 `'default'` 修改该智能体的默认渠道。 */
      scope: z.enum(['session', 'default']).optional(),
      sessionId: z.string().max(200).optional(),
      tabKey: z.string().max(120).optional(),
    }),
  }),
] as const;
