/** 跨底层本地记忆与会话无痕模式桥接消息（P1-5）。 */

import { z } from 'zod';
import { empty } from './primitives.ts';

const memoryScopeSchema = z.enum(['global', 'project']);
const memoryDurabilitySchema = z.enum(['permanent', 'temporary']);
const memorySourceSchema = z.enum(['manual', 'chat', 'auto']);

export const memoryMessages = [
  z.object({
    type: z.literal('setSessionIncognito'),
    payload: z.object({ incognito: z.boolean() }),
  }),
  z.object({
    type: z.literal('memoryAdd'),
    payload: z.object({
      content: z.string().min(1).max(4_000),
      scope: memoryScopeSchema.optional(),
      projectPath: z.string().max(4_096).optional(),
      importance: z.number().min(0).max(1).optional(),
      durability: memoryDurabilitySchema.optional(),
      tags: z.array(z.string().max(64)).max(12).readonly().optional(),
      source: memorySourceSchema.optional(),
    }),
  }),
  z.object({
    type: z.literal('memoryUpdate'),
    payload: z.object({
      id: z.string().min(1).max(120),
      content: z.string().min(1).max(4_000).optional(),
      scope: memoryScopeSchema.optional(),
      importance: z.number().min(0).max(1).optional(),
      durability: memoryDurabilitySchema.optional(),
      tags: z.array(z.string().max(64)).max(12).readonly().optional(),
    }),
  }),
  z.object({
    type: z.literal('memoryDelete'),
    payload: z.object({ id: z.string().min(1).max(120) }),
  }),
  z.object({
    type: z.literal('memoryClear'),
    payload: z.object({ scope: memoryScopeSchema.optional() }),
  }),
  z.object({
    type: z.literal('memoryTidy'),
    payload: z.object({ dryRun: z.boolean().optional() }),
  }),
  z.object({
    type: z.literal('memoryUpdateConfig'),
    payload: z.object({
      enabled: z.boolean().optional(),
      autoRetrieve: z.boolean().optional(),
      maxRetrieved: z.number().int().min(1).max(50).optional(),
      minScore: z.number().min(0).max(1).optional(),
    }),
  }),
  z.object({
    type: z.literal('memoryRefresh'),
    payload: z.object({
      query: z.string().max(1_000).optional(),
      scope: memoryScopeSchema.optional(),
    }),
  }),
  z.object({
    type: z.literal('memoryExport'),
    payload: empty,
  }),
] as const;
