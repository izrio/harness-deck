/** Bridge 消息共享基础 Zod Schema 与元信息原语。 */

import { z } from 'zod';
import { IMAGE_MEDIA_TYPES, MAX_IMAGE_BASE64 } from '../limits.ts';

export const empty = z.object({});

/** 幂等回执：Webview 为发送/审批/回答/手动触发定时任务生成一次性 id；宿主短期内忽略重复 id。 */
export const commandMeta = { commandId: z.string().min(1).max(100).optional() };

export const imageSchema = z.object({
  /** Webview 生成的标识：发送中的本地回显用它找到图片。 */
  localId: z.string().min(1).max(100),
  mediaType: z.enum(IMAGE_MEDIA_TYPES),
  data: z.string().min(1).max(MAX_IMAGE_BASE64),
  name: z.string().max(255).optional(),
});

export type PromptImage = z.infer<typeof imageSchema>;

/** 附件选择器目标类型：Windows/Linux 原生对话框不支持同时选择文件与文件夹，需显式区分。 */
export const filePickKindSchema = z.enum(['files', 'folders']);
export type FilePickKind = z.infer<typeof filePickKindSchema>;

export const diffRefSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('tool'), callId: z.string().min(1) }),
  z.object({ kind: z.literal('turn'), seq: z.number().int().nonnegative(), index: z.number().int().nonnegative() }),
  z.object({ kind: z.literal('session'), path: z.string().min(1).max(4_096) }),
]);

export const scheduleFrequencySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('daily'), time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u) }),
  z.object({
    kind: z.literal('weekly'),
    days: z.array(z.number().int().min(1).max(7)).min(1).max(7),
    time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u),
  }),
  z.object({ kind: z.literal('interval'), minutes: z.number().int().min(5).max(10_080) }),
  z.object({ kind: z.literal('once'), runAt: z.number().int().positive() }),
  z.object({ kind: z.literal('cron'), expression: z.string().min(5).max(120) }),
]);

export const scheduleScopeSchema = z.object({
  level: z.enum(['read', 'edit', 'commands']),
  web: z.boolean(),
});

export const agentToolsSchema = z.object({
  permissionPreset: z.enum(['read-only', 'workspace-write', 'danger-full-access']),
  readSearch: z.boolean(),
  editWrite: z.boolean(),
  bashCommand: z.boolean(),
  webFetch: z.boolean(),
  mcpTools: z.boolean(),
});

export const chatCommandFieldSchema = z.object({
  key: z.string().min(1).max(80),
  label: z.string().min(1).max(120),
  type: z.enum(['text', 'textarea', 'select', 'checkbox', 'number', 'date', 'file', 'image']),
  placeholder: z.string().max(300).optional(),
  description: z.string().max(500).optional(),
  required: z.boolean().optional(),
  defaultValue: z.union([z.string().max(4_000), z.number().finite(), z.boolean()]).optional(),
  options: z
    .array(z.object({ label: z.string().min(1).max(120), value: z.string().max(300) }))
    .max(100)
    .readonly()
    .optional(),
  min: z.number().finite().optional(),
  max: z.number().finite().optional(),
  step: z.number().finite().positive().optional(),
  accept: z.string().max(200).optional(),
  multiple: z.boolean().optional(),
});

export const chatCommandSchema = z.object({
  name: z.string().min(1).max(80),
  prompt: z.string().min(1).max(50_000),
  description: z.string().max(300).optional(),
  fields: z.array(chatCommandFieldSchema).max(40).readonly().optional(),
  model: z.string().max(200).optional(),
  reasoningEffort: z.string().max(100).optional(),
  shortcut: z.string().max(80).optional(),
});

export const mcpTransportSchema = z.enum(['stdio', 'http', 'sse']);

export const mcpServerPayloadSchema = z.object({
  id: z.string().min(1).max(120).optional(),
  name: z.string().min(1).max(120),
  transport: mcpTransportSchema,
  command: z.string().max(1_000).optional(),
  args: z.array(z.string().max(1_000)).max(100).optional(),
  env: z.record(z.string().min(1).max(200), z.string().max(8_000)).optional(),
  url: z.string().max(2_000).optional(),
  headers: z.record(z.string().min(1).max(200), z.string().max(8_000)).optional(),
  enabled: z.boolean().optional(),
  agents: z.array(z.string().min(1).max(100)).max(100),
  importedFrom: z.string().max(200).optional(),
});
