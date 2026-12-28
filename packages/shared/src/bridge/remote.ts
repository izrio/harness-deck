/** 手机端远程互通、Tailscale、快速隧道、中继、推送与 IM 机器人消息。 */

import { z } from 'zod';
import { empty } from './primitives.ts';

export const remoteMessages = [
  /** 手机端远程互通（HD-23 / HD-26 / HD-27）。 */
  z.object({ type: z.literal('setRemoteEnabled'), payload: z.object({ enabled: z.boolean() }) }),
  z.object({
    type: z.literal('setRemoteConfig'),
    payload: z.object({
      selectedHost: z.string().max(255).optional(),
      scope: z.enum(['read-only', 'operate', 'owner']).optional(),
      tunnelUrl: z.string().max(2_000).optional(),
    }),
  }),
  z.object({
    type: z.literal('generateRemotePairing'),
    payload: z.object({
      scope: z.enum(['read-only', 'operate', 'owner']).optional(),
      routeKind: z.enum(['lan', 'tailscale', 'quick-tunnel', 'relay', 'tunnel']).optional(),
    }),
  }),
  z.object({ type: z.literal('clearRemotePairing'), payload: empty }),
  z.object({
    type: z.literal('updateRemoteDevice'),
    payload: z.object({
      deviceId: z.string().min(1).max(120),
      name: z.string().min(1).max(80).optional(),
      scope: z.enum(['read-only', 'operate', 'owner']).optional(),
    }),
  }),
  z.object({ type: z.literal('revokeRemoteDevice'), payload: z.object({ deviceId: z.string().min(1).max(120) }) }),
  z.object({ type: z.literal('disconnectAllRemote'), payload: empty }),
  z.object({ type: z.literal('refreshRemoteNetwork'), payload: empty }),
  z.object({ type: z.literal('probeTailscale'), payload: empty }),
  z.object({ type: z.literal('configureTailscaleServe'), payload: z.object({ enabled: z.boolean() }) }),
  z.object({ type: z.literal('probeQuickTunnel'), payload: empty }),
  z.object({ type: z.literal('setQuickTunnelEnabled'), payload: z.object({ enabled: z.boolean() }) }),
  z.object({
    type: z.literal('setRemoteRelayConfig'),
    payload: z.object({
      serverUrl: z.string().max(2_000).optional(),
      tunnelId: z.string().max(64).optional(),
      /** undefined 保留原密钥；空字符串清除密钥；非空字符串写入本机 SecretStorage。 */
      token: z.string().max(2_000).optional(),
    }),
  }),
  z.object({ type: z.literal('setRemoteRelayEnabled'), payload: z.object({ enabled: z.boolean() }) }),
  z.object({
    type: z.literal('setRemotePushConfig'),
    payload: z.object({
      webPushEnabled: z.boolean().optional(),
      suppressWhenFocused: z.boolean().optional(),
      webhook: z
        .object({
          enabled: z.boolean().optional(),
          preset: z
            .enum(['bark', 'ntfy', 'feishu', 'wecom', 'dingtalk', 'telegram', 'slack', 'discord', 'custom'])
            .optional(),
          url: z.string().max(2_000).optional(),
          secret: z.string().max(512).optional(),
          chatId: z.string().max(128).optional(),
          group: z.string().max(128).optional(),
        })
        .optional(),
    }),
  }),
  z.object({
    type: z.literal('registerWebPushSubscription'),
    payload: z.object({
      endpoint: z
        .string()
        .url()
        .max(2_000)
        .refine((u) => /^https:\/\//iu.test(u)),
      keys: z.object({
        p256dh: z.string().min(1).max(512),
        auth: z.string().min(1).max(256),
      }),
    }),
  }),
  z.object({
    type: z.literal('unregisterWebPushSubscription'),
    payload: z.object({ endpoint: z.string().max(2_000).optional() }),
  }),
  z.object({ type: z.literal('testRemotePush'), payload: empty }),
  /** IM 机器人双向聊天（企微 / 飞书 / 钉钉 / Telegram 长连接与长轮询）。 */
  z.object({
    type: z.literal('updateImBotChannel'),
    payload: z.object({
      platform: z.enum(['wecom', 'feishu', 'dingtalk', 'telegram']),
      enabled: z.boolean().optional(),
      appId: z.string().max(256).optional(),
      /** undefined 保留原密钥；空字符串清除密钥；非空字符串写入本机 SecretStorage。 */
      secret: z.string().max(2_000).optional(),
      domain: z.enum(['feishu', 'lark']).optional(),
      apiBase: z.string().max(2_000).optional(),
      allowlist: z.array(z.string().max(256)).max(200).optional(),
      requireMentionInGroup: z.boolean().optional(),
    }),
  }),
  z.object({
    type: z.literal('generateImBotPairing'),
    payload: z.object({
      platform: z.enum(['wecom', 'feishu', 'dingtalk', 'telegram']).optional(),
    }),
  }),
  z.object({ type: z.literal('clearImBotPairing'), payload: empty }),
  z.object({
    type: z.literal('revokeImBotUser'),
    payload: z.object({ id: z.string().min(1).max(300) }),
  }),
  z.object({
    type: z.literal('testImBotChannel'),
    payload: z.object({ platform: z.enum(['wecom', 'feishu', 'dingtalk', 'telegram']) }),
  }),
] as const;
