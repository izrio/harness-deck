/** 设置 -> 扩展消息：技能（Skills）与 MCP 服务器管理、市场及 OAuth。 */

import { z } from 'zod';
import { empty, mcpServerPayloadSchema, mcpTransportSchema } from './primitives.ts';

export const extensionsMessages = [
  /** 设置 -> 扩展 -> 技能（Agent Skills，SKILL.md）。 */
  z.object({
    type: z.literal('scanGitSkills'),
    payload: z.object({
      repoUrl: z.string().min(1).max(2_000),
      ref: z.string().max(200).optional(),
      subpath: z.string().max(1_000).optional(),
    }),
  }),
  z.object({
    type: z.literal('installGitSkills'),
    payload: z.object({
      repoUrl: z.string().min(1).max(2_000),
      ref: z.string().max(200).optional(),
      subpath: z.string().max(1_000).optional(),
      selectedSubpaths: z.array(z.string().max(1_000)).max(200).optional(),
      agents: z.array(z.string().min(1).max(100)).max(100).optional(),
    }),
  }),
  z.object({
    type: z.literal('updateSkill'),
    payload: z.object({
      id: z.string().min(1).max(120),
      enabled: z.boolean().optional(),
      agents: z.array(z.string().min(1).max(100)).max(100).nullable().optional(),
    }),
  }),
  z.object({ type: z.literal('syncSkill'), payload: z.object({ id: z.string().min(1).max(120) }) }),
  z.object({ type: z.literal('deleteSkill'), payload: z.object({ id: z.string().min(1).max(120) }) }),
  z.object({ type: z.literal('scanAgentSkills'), payload: empty }),
  z.object({ type: z.literal('pickLocalSkillDir'), payload: empty }),
  z.object({
    type: z.literal('fetchSkillMarket'),
    payload: z.object({
      query: z.string().max(200).optional(),
      sort: z.enum(['all-time', 'trending', 'hot']).optional(),
      page: z.number().int().min(0).max(50).optional(),
      force: z.boolean().optional(),
    }),
  }),
  z.object({
    type: z.literal('fetchSkillMarketDetail'),
    payload: z.object({
      id: z.string().min(1).max(300),
      name: z.string().min(1).max(200),
      repo: z.string().min(1).max(200),
      ref: z.string().max(120).optional(),
      subpath: z.string().max(300).optional(),
      skillId: z.string().max(200).optional(),
      url: z.string().max(500).optional(),
      installs: z.number().int().nonnegative().optional(),
      isOfficial: z.boolean().optional(),
      description: z.string().max(1000).optional(),
    }),
  }),
  z.object({
    type: z.literal('importLocalSkills'),
    payload: z.object({
      skills: z
        .array(
          z.object({
            sourceDir: z.string().min(1).max(2_000),
            importedFrom: z.string().max(200).optional(),
          }),
        )
        .min(1)
        .max(200),
      agents: z.array(z.string().min(1).max(100)).max(100).optional(),
    }),
  }),
  /** 设置 -> 扩展 -> MCP 服务器统一管理与导入。 */
  z.object({ type: z.literal('upsertMcpServer'), payload: mcpServerPayloadSchema }),
  z.object({
    type: z.literal('toggleMcpServer'),
    payload: z.object({
      id: z.string().min(1).max(120),
      enabled: z.boolean().optional(),
      agents: z.array(z.string().min(1).max(100)).max(100).optional(),
    }),
  }),
  z.object({ type: z.literal('deleteMcpServer'), payload: z.object({ id: z.string().min(1).max(120) }) }),
  z.object({
    type: z.literal('probeMcpServers'),
    payload: z.object({
      id: z.string().min(1).max(120).optional(),
    }),
  }),
  z.object({
    type: z.literal('startMcpOAuth'),
    payload: z.object({
      id: z.string().min(1).max(120),
      clientId: z.string().max(300).optional(),
      scopes: z.array(z.string().min(1).max(120)).max(32).optional(),
    }),
  }),
  z.object({
    type: z.literal('cancelMcpOAuth'),
    payload: z.object({
      id: z.string().min(1).max(120),
    }),
  }),
  z.object({
    type: z.literal('revokeMcpOAuth'),
    payload: z.object({
      id: z.string().min(1).max(120),
    }),
  }),
  z.object({ type: z.literal('scanAgentMcpConfigs'), payload: empty }),
  z.object({ type: z.literal('pickMcpConfigFile'), payload: empty }),
  z.object({
    type: z.literal('fetchMcpMarket'),
    payload: z.object({
      query: z.string().max(200).optional(),
      cursor: z.string().max(300).optional(),
      force: z.boolean().optional(),
    }),
  }),
  z.object({
    type: z.literal('fetchMcpMarketDetail'),
    payload: z.object({
      id: z.string().min(1).max(200),
      name: z.string().min(1).max(200),
      slug: z.string().max(200).optional(),
      marketUrl: z.string().max(500).optional(),
      repositoryUrl: z.string().max(500).optional(),
      npmPackage: z.string().max(200).optional(),
      author: z.string().max(120).optional(),
      brand: z.string().max(80).optional(),
      stars: z.number().int().nonnegative().optional(),
      version: z.string().max(100).optional(),
      transport: mcpTransportSchema,
      command: z.string().max(1_000).optional(),
      args: z.array(z.string().max(1_000)).max(100).optional(),
      envKeys: z.array(z.string().max(200)).max(100).optional(),
      url: z.string().max(2_000).optional(),
      needsConfig: z.boolean().optional(),
      description: z.string().max(1_000).optional(),
    }),
  }),
  z.object({
    type: z.literal('importMcpServers'),
    payload: z.object({
      servers: z
        .array(
          z.object({
            name: z.string().min(1).max(120),
            transport: mcpTransportSchema,
            command: z.string().max(1_000).optional(),
            args: z.array(z.string().max(1_000)).max(100).optional(),
            env: z.record(z.string().min(1).max(200), z.string().max(8_000)).optional(),
            url: z.string().max(2_000).optional(),
            headers: z.record(z.string().min(1).max(200), z.string().max(8_000)).optional(),
            importedFrom: z.string().max(200).optional(),
          }),
        )
        .min(1)
        .max(200),
      agents: z.array(z.string().min(1).max(100)).max(100),
    }),
  }),
] as const;
