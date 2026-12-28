/**
 * MCP 服务器统一管理与 Agent 启动挂载适配：
 * - 解析与持久化 `harnessDeck.mcpServers` 配置（纯函数，便于测试）；
 * - 按每个 MCP 服务器勾选的目标 Agent（backendId）筛选并在启动时注入：
 *   - ACP 代理：转换为标准 ACP `session/new` / `session/load` 的 `mcpServers` 参数；
 *   - DeepSeek (dsh)：连同已启用 Skills 一起生成临时 Cordis `--patch` 文件挂载 `@deepseek-ai/dsh-mcp-client`。
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { InstalledSkillView, McpServerConfig, McpTransport } from '@harness-deck/shared';
import type { BackendProfile } from '../backend/types.ts';
import {
  BUILTIN_BROWSER_MCP_ID,
  BUILTIN_BROWSER_MCP_INSTRUCTIONS,
  BUILTIN_BROWSER_MCP_NAME,
} from '../browser/BrowserMcpServer.ts';
import {
  BUILTIN_AGENTS_MCP_ID,
  BUILTIN_AGENTS_MCP_INSTRUCTIONS,
  BUILTIN_AGENTS_MCP_NAME,
} from '../orchestration/AgentOrchestrationMcpServer.ts';
import {
  BUILTIN_MEMORY_MCP_ID,
  BUILTIN_MEMORY_MCP_INSTRUCTIONS,
  BUILTIN_MEMORY_MCP_NAME,
} from '../memory/MemoryMcpServer.ts';
import { skillsForBackend, stageSkillsForBackend } from './skillService.ts';

/** ZCode 内置浏览器插件 ID；启用 Halo 内置浏览器 MCP 时需抑制，避免其 `control-browser` 技能拦截模型转去调用不可用的 `mcp__node_repl__js`。 */
export const ZCODE_BUILTIN_BROWSER_PLUGIN_ID = 'browser-use@zcode-plugins-official';

export interface RawMcpServerSetting {
  readonly id?: unknown;
  readonly name?: unknown;
  readonly transport?: unknown;
  readonly command?: unknown;
  readonly args?: unknown;
  readonly env?: unknown;
  readonly url?: unknown;
  readonly headers?: unknown;
  readonly enabled?: unknown;
  readonly agents?: unknown;
  readonly importedFrom?: unknown;
}

export interface UpsertMcpServerInput {
  readonly id?: string;
  readonly name: string;
  readonly transport: McpTransport;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly enabled?: boolean;
  readonly agents: readonly string[];
  readonly importedFrom?: string;
}

export interface AcpMcpCapabilities {
  readonly http?: boolean;
  readonly sse?: boolean;
}

export type AcpMcpServerWire =
  | {
      readonly name: string;
      readonly command: string;
      readonly args: readonly string[];
      readonly env: readonly { readonly name: string; readonly value: string }[];
    }
  | {
      readonly type: 'http' | 'sse';
      readonly name: string;
      readonly url: string;
      readonly headers: readonly { readonly name: string; readonly value: string }[];
    };

export type ZcodeMcpServerWire =
  | {
      readonly name: string;
      readonly command: string;
      readonly args: readonly string[];
      readonly env: readonly { readonly name: string; readonly value: string }[];
      readonly alwaysLoad?: boolean;
    }
  | {
      readonly type: 'http' | 'sse';
      readonly name: string;
      readonly url: string;
      readonly headers: readonly { readonly name: string; readonly value: string }[];
      readonly alwaysLoad?: boolean;
    };

/** 规范化 MCP 服务器唯一 id。 */
export function normalizeMcpId(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, '-')
    .replace(/^[._-]+|[._-]+$/gu, '')
    .slice(0, 100);
  return cleaned || 'mcp-server';
}

function cleanStringRecord(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim();
    if (!key || typeof v !== 'string') continue;
    out[key] = v;
  }
  return out;
}

function cleanStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is string => typeof item === 'string')
    .map((s) => s.trim())
    .filter(Boolean);
}

function uniqueStrings(list: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of list) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/** 解析设置 `harnessDeck.mcpServers` 中的配置项。 */
export function parseMcpServersSetting(raw: unknown): McpServerConfig[] {
  if (!Array.isArray(raw)) return [];
  const result: McpServerConfig[] = [];
  const seen = new Set<string>();

  for (const item of raw as RawMcpServerSetting[]) {
    if (!item || typeof item !== 'object') continue;
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!name) continue;
    const id = normalizeMcpId(typeof item.id === 'string' && item.id.trim() ? item.id : name);
    if (seen.has(id)) continue;

    const rawTransport = typeof item.transport === 'string' ? item.transport.trim().toLowerCase() : '';
    const transport: McpTransport =
      rawTransport === 'http' || rawTransport === 'streamable-http'
        ? 'http'
        : rawTransport === 'sse'
          ? 'sse'
          : 'stdio';

    if (transport === 'stdio') {
      const command = typeof item.command === 'string' ? item.command.trim() : '';
      if (!command) continue;
      const args = cleanStringArray(item.args);
      const env = cleanStringRecord(item.env);
      seen.add(id);
      result.push({
        id,
        name,
        transport: 'stdio',
        command,
        ...(args.length > 0 ? { args } : {}),
        ...(Object.keys(env).length > 0 ? { env } : {}),
        enabled: item.enabled !== false,
        agents: uniqueStrings(cleanStringArray(item.agents)),
        ...(typeof item.importedFrom === 'string' && item.importedFrom.trim()
          ? { importedFrom: item.importedFrom.trim() }
          : {}),
      });
    } else {
      const url = typeof item.url === 'string' ? item.url.trim() : '';
      if (!url) continue;
      const headers = cleanStringRecord(item.headers);
      seen.add(id);
      result.push({
        id,
        name,
        transport,
        url,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
        enabled: item.enabled !== false,
        agents: uniqueStrings(cleanStringArray(item.agents)),
        ...(typeof item.importedFrom === 'string' && item.importedFrom.trim()
          ? { importedFrom: item.importedFrom.trim() }
          : {}),
      });
    }
  }

  return result;
}

function serializeMcpServer(server: McpServerConfig): Record<string, unknown> {
  return {
    id: server.id,
    name: server.name,
    transport: server.transport,
    ...(server.transport === 'stdio'
      ? {
          command: server.command ?? '',
          ...(server.args && server.args.length > 0 ? { args: [...server.args] } : {}),
          ...(server.env && Object.keys(server.env).length > 0 ? { env: { ...server.env } } : {}),
        }
      : {
          url: server.url ?? '',
          ...(server.headers && Object.keys(server.headers).length > 0 ? { headers: { ...server.headers } } : {}),
        }),
    enabled: server.enabled,
    agents: [...server.agents],
    ...(server.importedFrom ? { importedFrom: server.importedFrom } : {}),
  };
}

/** 新增或编辑一台 MCP 服务器并生成写回设置的数组。 */
export function upsertMcpServerSetting(raw: unknown, input: UpsertMcpServerInput): Record<string, unknown>[] {
  const current = parseMcpServersSetting(raw);
  const name = input.name.trim();
  const nextId = normalizeMcpId(input.id?.trim() || name);
  const prev = current.find((s) => s.id === nextId);

  const entry: McpServerConfig =
    input.transport === 'stdio'
      ? {
          id: nextId,
          name,
          transport: 'stdio',
          command: (input.command ?? '').trim(),
          ...(input.args && input.args.filter((a) => a.trim()).length > 0
            ? { args: input.args.map((a) => a.trim()).filter(Boolean) }
            : {}),
          ...(input.env && Object.keys(cleanStringRecord(input.env)).length > 0
            ? { env: cleanStringRecord(input.env) }
            : {}),
          enabled: input.enabled ?? prev?.enabled ?? true,
          agents: uniqueStrings(input.agents),
          ...(input.importedFrom?.trim()
            ? { importedFrom: input.importedFrom.trim() }
            : prev?.importedFrom
              ? { importedFrom: prev.importedFrom }
              : {}),
        }
      : {
          id: nextId,
          name,
          transport: input.transport,
          url: (input.url ?? '').trim(),
          ...(input.headers && Object.keys(cleanStringRecord(input.headers)).length > 0
            ? { headers: cleanStringRecord(input.headers) }
            : {}),
          enabled: input.enabled ?? prev?.enabled ?? true,
          agents: uniqueStrings(input.agents),
          ...(input.importedFrom?.trim()
            ? { importedFrom: input.importedFrom.trim() }
            : prev?.importedFrom
              ? { importedFrom: prev.importedFrom }
              : {}),
        };

  let replaced = false;
  const next = current.map((item) => {
    if (item.id === nextId) {
      replaced = true;
      return entry;
    }
    return item;
  });
  const finalList = replaced ? next : [...next, entry];
  return finalList.map(serializeMcpServer);
}

/** 快捷切换某台 MCP 服务器的启用状态或目标 Agent 列表。 */
export function toggleMcpServerSetting(
  raw: unknown,
  patch: { readonly id: string; readonly enabled?: boolean; readonly agents?: readonly string[] },
): Record<string, unknown>[] {
  const targetId = normalizeMcpId(patch.id);
  const current = parseMcpServersSetting(raw);
  const updated = current.map((item) => {
    if (item.id !== targetId) return item;
    return {
      ...item,
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.agents !== undefined ? { agents: uniqueStrings(patch.agents) } : {}),
    };
  });
  return updated.map(serializeMcpServer);
}

/** 删除指定 id 的 MCP 服务器。 */
export function deleteMcpServerSetting(raw: unknown, id: string): Record<string, unknown>[] {
  const targetId = normalizeMcpId(id);
  return parseMcpServersSetting(raw)
    .filter((item) => item.id !== targetId)
    .map(serializeMcpServer);
}

/** 批量导入 MCP 服务器（同名项更新连接参数并合并目标 Agent）。 */
export function importMcpServersSetting(
  raw: unknown,
  incoming: readonly Omit<UpsertMcpServerInput, 'agents'>[],
  agents: readonly string[],
): Record<string, unknown>[] {
  let state: unknown = raw;
  const targetAgents = uniqueStrings(agents);
  for (const item of incoming) {
    const existing = parseMcpServersSetting(state).find((s) => s.id === normalizeMcpId(item.name));
    const mergedAgents =
      targetAgents.length === 0 ? [] : existing ? uniqueStrings([...existing.agents, ...targetAgents]) : targetAgents;
    state = upsertMcpServerSetting(state, {
      ...item,
      id: existing?.id ?? normalizeMcpId(item.name),
      enabled: existing?.enabled ?? true,
      agents: mergedAgents,
    });
  }
  return Array.isArray(state) ? (state as Record<string, unknown>[]) : [];
}

/** 筛选出已启用且分配给指定 Agent 的 MCP 服务器列表（agents 为空表示全部智能体均可使用，兼容旧配置中指定的 `oh-my-pi`）。 */
export function mcpServersForBackend(servers: readonly McpServerConfig[], backendId: string): McpServerConfig[] {
  return servers.filter(
    (s) =>
      s.enabled &&
      (s.agents.length === 0 || s.agents.includes(backendId) || (backendId === 'pi' && s.agents.includes('oh-my-pi'))),
  );
}

/** 为原生 Claude Code / CodeBuddy (`--mcp-config`) 生成标准 `.mcp.json` 内容。 */
export function buildClaudeMcpConfigJson(
  servers: readonly McpServerConfig[],
  options?: { readonly disableDeferForBuiltinBrowser?: boolean },
): string | undefined {
  const mcpServers: Record<string, unknown> = {};
  for (const server of servers) {
    if (!server.enabled) continue;
    const deferPatch =
      options?.disableDeferForBuiltinBrowser && isBuiltinHaloMcp(server) ? { defer_loading: false } : {};
    if (server.transport === 'stdio') {
      if (!server.command) continue;
      mcpServers[server.name] = {
        type: 'stdio',
        command: server.command,
        ...(server.args && server.args.length > 0 ? { args: [...server.args] } : {}),
        ...(server.env && Object.keys(server.env).length > 0 ? { env: { ...server.env } } : {}),
        ...deferPatch,
      };
    } else if (server.url) {
      mcpServers[server.name] = {
        type: server.transport,
        url: server.url,
        ...(server.headers && Object.keys(server.headers).length > 0 ? { headers: { ...server.headers } } : {}),
        ...deferPatch,
      };
    }
  }
  if (Object.keys(mcpServers).length === 0) return undefined;
  return `${JSON.stringify({ mcpServers }, null, 2)}\n`;
}

/**
 * 为原生 Pi (`pi --mode rpc --extension <file>`) 生成会话级 MCP 注册扩展脚本：
 * - 通过 Pi 官方 `pi.registerMcpServer(name, config)` 挂载 Halo 分配给 Pi 的 MCP（含内置 `halo-browser`），
 *   不修改用户的 `~/.pi/agent/mcp.json`；
 * - 设置 `exposure: 'direct'`，让工具直接出现在模型工具列表（避免默认 `codemode` 隐藏工具）；
 * - 跳过 Pi 明确拒绝的旧版 `sse` 传输，并对单台服务器注册加 `try/catch` 隔离。
 */
export function buildPiMcpExtensionJs(servers: readonly McpServerConfig[]): string | undefined {
  const entries: { readonly name: string; readonly config: Record<string, unknown> }[] = [];
  const usedNames = new Set<string>();
  for (const server of servers) {
    if (!server.enabled) continue;
    const cleanedName = server.name.replace(/[^A-Za-z0-9_-]+/gu, '_').replace(/^_+|_+$/gu, '');
    const fallbackId = server.id.replace(/[^A-Za-z0-9_-]+/gu, '_').replace(/^_+|_+$/gu, '');
    let safeName = cleanedName || fallbackId || 'mcp';
    while (usedNames.has(safeName)) safeName = `${safeName}_1`;

    const builtinBrowser = isBuiltinBrowserMcp(server);
    const builtinAgents = isBuiltinAgentsMcp(server);
    const builtinMemory = isBuiltinMemoryMcp(server);
    const descriptionPatch = builtinBrowser
      ? { description: BUILTIN_BROWSER_MCP_INSTRUCTIONS }
      : builtinAgents
        ? { description: BUILTIN_AGENTS_MCP_INSTRUCTIONS }
        : builtinMemory
          ? { description: BUILTIN_MEMORY_MCP_INSTRUCTIONS }
          : {};
    if (server.transport === 'stdio') {
      if (!server.command) continue;
      usedNames.add(safeName);
      entries.push({
        name: safeName,
        config: {
          command: server.command,
          ...(server.args && server.args.length > 0 ? { args: [...server.args] } : {}),
          ...(server.env && Object.keys(server.env).length > 0 ? { env: { ...server.env } } : {}),
          exposure: 'direct',
          ...descriptionPatch,
        },
      });
    } else if (server.transport === 'http' && server.url) {
      usedNames.add(safeName);
      entries.push({
        name: safeName,
        config: {
          url: server.url,
          ...(server.headers && Object.keys(server.headers).length > 0 ? { headers: { ...server.headers } } : {}),
          exposure: 'direct',
          ...descriptionPatch,
        },
      });
    }
  }
  if (entries.length === 0) return undefined;
  return [
    '// Auto-generated by Halo for Pi MCP server injection (session-scoped, never touches ~/.pi/agent/mcp.json).',
    'export default function registerHaloMcpServers(pi) {',
    "  if (typeof pi?.registerMcpServer !== 'function') return;",
    `  const servers = ${JSON.stringify(entries, null, 2)};`,
    '  for (const entry of servers) {',
    '    try {',
    '      pi.registerMcpServer(entry.name, entry.config);',
    '    } catch {',
    '      // 忽略单台异常 MCP，确保内置 halo-browser 与其余有效 MCP 正常注册',
    '    }',
    '  }',
    '}',
    '',
  ].join('\n');
}

/**
 * 将统一 MCP 配置转换为 ACP 协议 `session/new` 与 `session/load` 所需的 `mcpServers` 结构。
 */
export function toAcpMcpServers(
  servers: readonly McpServerConfig[],
  capabilities?: AcpMcpCapabilities,
): AcpMcpServerWire[] {
  const wire: AcpMcpServerWire[] = [];
  for (const server of servers) {
    if (!server.enabled) continue;
    if (server.transport === 'stdio') {
      if (!server.command) continue;
      wire.push({
        name: server.name,
        command: server.command,
        args: [...(server.args ?? [])],
        env: Object.entries(server.env ?? {}).map(([name, value]) => ({ name, value })),
      });
      continue;
    }
    if (!server.url) continue;
    if (server.transport === 'http') {
      if (capabilities?.http === false) continue;
      wire.push({
        type: 'http',
        name: server.name,
        url: server.url,
        headers: Object.entries(server.headers ?? {}).map(([name, value]) => ({ name, value })),
      });
      continue;
    }
    // sse
    if (capabilities?.sse === false) {
      if (capabilities.http === true) {
        wire.push({
          type: 'http',
          name: server.name,
          url: server.url,
          headers: Object.entries(server.headers ?? {}).map(([name, value]) => ({ name, value })),
        });
      }
      continue;
    }
    wire.push({
      type: 'sse',
      name: server.name,
      url: server.url,
      headers: Object.entries(server.headers ?? {}).map(([name, value]) => ({ name, value })),
    });
  }
  return wire;
}

function isBuiltinBrowserMcp(server: McpServerConfig): boolean {
  return server.id === BUILTIN_BROWSER_MCP_ID || server.name === BUILTIN_BROWSER_MCP_NAME;
}

function isBuiltinAgentsMcp(server: McpServerConfig): boolean {
  return server.id === BUILTIN_AGENTS_MCP_ID || server.name === BUILTIN_AGENTS_MCP_NAME;
}

function isBuiltinMemoryMcp(server: McpServerConfig): boolean {
  return server.id === BUILTIN_MEMORY_MCP_ID || server.name === BUILTIN_MEMORY_MCP_NAME;
}

function isBuiltinHaloMcp(server: McpServerConfig): boolean {
  return isBuiltinBrowserMcp(server) || isBuiltinAgentsMcp(server) || isBuiltinMemoryMcp(server);
}

function withMemoryCallerBackend(server: McpServerConfig, backendId: string): McpServerConfig {
  if (!isBuiltinMemoryMcp(server)) return server;
  if (server.transport === 'stdio') {
    return {
      ...server,
      env: { ...(server.env ?? {}), HALO_MEMORY_BACKEND_ID: backendId },
    };
  }
  return {
    ...server,
    headers: { ...(server.headers ?? {}), 'X-Halo-Backend-Id': backendId },
  };
}

function withAgentsCallerBackend(server: McpServerConfig, backendId: string): McpServerConfig {
  if (!isBuiltinAgentsMcp(server)) return server;
  if (server.transport === 'stdio') {
    return {
      ...server,
      env: { ...(server.env ?? {}), HALO_AGENTS_BACKEND_ID: backendId },
    };
  }
  return {
    ...server,
    headers: { ...(server.headers ?? {}), 'X-Halo-Backend-Id': backendId },
  };
}

/** 为 Halo 内置浏览器 MCP 注入会话隔离作用域，使每个会话独立拥有专属浏览器实例。 */
export function withBrowserSessionScope(
  server: McpServerConfig,
  browserSessionId?: string,
): McpServerConfig {
  const scope = browserSessionId?.trim();
  if (!scope || !isBuiltinBrowserMcp(server)) return server;
  if (server.transport === 'stdio') {
    return {
      ...server,
      env: { ...(server.env ?? {}), HALO_BROWSER_SESSION_ID: scope },
    };
  }
  const baseUrl = server.url;
  let scopedUrl = baseUrl;
  if (baseUrl) {
    try {
      const parsed = new URL(baseUrl);
      parsed.searchParams.set('session', scope);
      scopedUrl = parsed.toString();
    } catch {
      scopedUrl = `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}session=${encodeURIComponent(scope)}`;
    }
  }
  return {
    ...server,
    ...(scopedUrl ? { url: scopedUrl } : {}),
    headers: { ...(server.headers ?? {}), 'X-Halo-Browser-Session': scope },
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 将统一 MCP 配置转换为 ZCode `session/create` / `session/resume` 所需的 `mcpServers` 结构：
 * 为 Halo 内置浏览器及协作 MCP 标记 `alwaysLoad: true`，防止 ZCode 的工具延迟加载将其隐藏在工具搜索之后。
 */
export function toZcodeMcpServers(servers: readonly McpServerConfig[]): ZcodeMcpServerWire[] {
  const wire: ZcodeMcpServerWire[] = [];
  for (const server of servers) {
    if (!server.enabled) continue;
    const alwaysLoad = isBuiltinHaloMcp(server) ? { alwaysLoad: true } : {};
    if (server.transport === 'stdio') {
      if (!server.command) continue;
      wire.push({
        name: server.name,
        command: server.command,
        args: [...(server.args ?? [])],
        env: Object.entries(server.env ?? {}).map(([name, value]) => ({ name, value })),
        ...alwaysLoad,
      });
      continue;
    }
    if (!server.url) continue;
    wire.push({
      type: server.transport,
      name: server.name,
      url: server.url,
      headers: Object.entries(server.headers ?? {}).map(([name, value]) => ({ name, value })),
      ...alwaysLoad,
    });
  }
  return wire;
}

/**
 * 基于用户原有 ZCode `setting.json` 构造隔离运行时配置（不修改用户原文件）：
 * - 将分配给 ZCode 的 Halo MCP 服务器合并到 `mcp.servers`（保留用户已配置的 MCP 服务器）；
 * - 启用 Halo 内置浏览器 MCP 时为其开启 `alwaysLoad: true`，并抑制 ZCode 自带的 `browser-use@zcode-plugins-official`
 *   内置插件（避免其 `control-browser` 技能引导模型走无头 app-server 下不可用的 `mcp__node_repl__js`）。
 */
export function buildZcodeRuntimeSettings(
  baseSettings: Readonly<Record<string, unknown>>,
  activeMcp: readonly McpServerConfig[],
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...baseSettings };
  const validMcp = activeMcp.filter(
    (s) => s.enabled && (s.transport === 'stdio' ? Boolean(s.command) : Boolean(s.url)),
  );
  if (validMcp.length === 0) return next;

  const baseFeatures = isPlainRecord(baseSettings.features) ? baseSettings.features : {};
  next.features = { ...baseFeatures, mcp: true };

  const baseMcp = isPlainRecord(baseSettings.mcp) ? baseSettings.mcp : {};
  const baseServers = isPlainRecord(baseMcp.servers) ? baseMcp.servers : {};
  const mergedServers: Record<string, unknown> = { ...baseServers };

  let hasBuiltinBrowser = false;
  for (const server of validMcp) {
    const builtinBrowser = isBuiltinBrowserMcp(server);
    if (builtinBrowser) hasBuiltinBrowser = true;
    const alwaysLoad = isBuiltinHaloMcp(server) ? { alwaysLoad: true } : {};
    if (server.transport === 'stdio') {
      mergedServers[server.name] = {
        type: 'stdio',
        command: server.command ?? '',
        args: [...(server.args ?? [])],
        ...(server.env && Object.keys(server.env).length > 0 ? { env: { ...server.env } } : {}),
        ...alwaysLoad,
      };
    } else {
      mergedServers[server.name] = {
        type: server.transport,
        url: server.url ?? '',
        ...(server.headers && Object.keys(server.headers).length > 0 ? { headers: { ...server.headers } } : {}),
        ...alwaysLoad,
      };
    }
  }
  next.mcp = { ...baseMcp, servers: mergedServers };

  if (hasBuiltinBrowser) {
    const basePlugins = isPlainRecord(baseSettings.plugins) ? baseSettings.plugins : {};
    const baseEnabledPlugins = isPlainRecord(basePlugins.enabledPlugins) ? basePlugins.enabledPlugins : {};
    const baseSuppressed = Array.isArray(basePlugins.suppressedBuiltins)
      ? basePlugins.suppressedBuiltins.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : [];
    next.plugins = {
      ...basePlugins,
      enabledPlugins: {
        ...baseEnabledPlugins,
        [ZCODE_BUILTIN_BROWSER_PLUGIN_ID]: false,
      },
      suppressedBuiltins: uniqueStrings([...baseSuppressed, ZCODE_BUILTIN_BROWSER_PLUGIN_ID]),
    };
  }

  return next;
}

function resolveUserZcodeSettingsPath(
  env: Readonly<Record<string, string | undefined>> | undefined,
  platform: NodeJS.Platform,
  targetSettingsPath: string,
): string {
  const explicit = env?.ZCODE_CLI_SETTINGS_FILE?.trim();
  if (explicit) {
    const resolvedExplicit = resolve(explicit);
    if (resolvedExplicit !== resolve(targetSettingsPath)) {
      return resolvedExplicit;
    }
  }
  const home =
    (platform === 'win32' ? (env?.USERPROFILE ?? env?.HOME) : env?.HOME)?.trim() || homedir();
  return join(home, '.zcode', 'cli', 'setting.json');
}

/**
 * 为 ZCode CLI (`zcode app-server --stdio`) 生成隔离的 `ZCODE_CLI_SETTINGS_FILE` 文件；
 * 无需要注入的 Halo MCP 服务器时清理旧临时文件并返回 `undefined`。
 */
export async function writeZcodeRuntimeSettingsFile(params: {
  readonly storageRoot: string;
  readonly mcpServers: readonly McpServerConfig[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly launchId?: string;
}): Promise<string | undefined> {
  const validMcp = params.mcpServers.filter(
    (s) => s.enabled && (s.transport === 'stdio' ? Boolean(s.command) : Boolean(s.url)),
  );
  const settingsPath = params.launchId
    ? join(params.storageRoot, 'runtime', 'launches', params.launchId, 'zcode.setting.json')
    : join(params.storageRoot, 'runtime', 'zcode-cli', 'setting.json');
  if (validMcp.length === 0) {
    if (!params.launchId) {
      await rm(settingsPath, { force: true }).catch(() => undefined);
    }
    return undefined;
  }

  const userSettingsPath = resolveUserZcodeSettingsPath(
    params.env,
    params.platform ?? process.platform,
    settingsPath,
  );
  let baseSettings: Record<string, unknown> = {};
  try {
    const raw = await readFile(userSettingsPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (isPlainRecord(parsed)) {
      baseSettings = parsed;
    }
  } catch {
    // 用户尚未生成 ~/.zcode/cli/setting.json 或内容无法解析时，从空对象起步让 ZCode 走默认配置
  }

  const merged = buildZcodeRuntimeSettings(baseSettings, validMcp);
  await mkdir(dirname(settingsPath), { recursive: true, mode: 0o700 });
  await writeFile(settingsPath, `${JSON.stringify(merged, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  return settingsPath;
}

/** 清理超过 maxAgeMs 的遗留按次启动临时配置目录（进程崩溃兜底）。 */
export async function cleanupStaleLaunchFiles(
  storageRoot: string,
  maxAgeMs = 24 * 60 * 60 * 1000,
): Promise<void> {
  const launchesRoot = join(storageRoot, 'runtime', 'launches');
  let entries: string[];
  try {
    entries = await readdir(launchesRoot);
  } catch {
    return;
  }
  const cutoff = Date.now() - maxAgeMs;
  await Promise.all(
    entries.map(async (name) => {
      const target = join(launchesRoot, name);
      try {
        const info = await stat(target);
        if (info.mtimeMs < cutoff) {
          await rm(target, { recursive: true, force: true });
        }
      } catch {
        // 已被并发清理时静默忽略
      }
    }),
  );
}

/**
 * 为 DeepSeek Harness (dsh) 生成启动时 `--patch` 使用的 Cordis YAML。
 * 使用 JSON 字符串字面量转义（YAML 1.2 完全兼容 JSON 标量），安全处理路径反斜杠、引号和特殊字符。
 */
export function buildDshRuntimePatchYaml(params: {
  readonly skillsDir?: string;
  readonly skillCount: number;
  readonly mcpServers: readonly McpServerConfig[];
}): string | undefined {
  const lines: string[] = [];
  const activeMcp = params.mcpServers.filter(
    (s) => s.enabled && (s.transport === 'stdio' ? Boolean(s.command) : Boolean(s.url)),
  );
  const hasSkills = Boolean(params.skillsDir && params.skillCount > 0);
  if (!hasSkills && activeMcp.length === 0) return undefined;

  lines.push('- insert:');

  if (hasSkills && params.skillsDir) {
    lines.push('    - id: hd-skills');
    lines.push("      name: '@deepseek-ai/dsh-skill-filesystem'");
    lines.push('      config:');
    lines.push('        providerName: harness-deck');
    lines.push('        includeDefaultRoots: false');
    lines.push('        watch: true');
    lines.push('        customSkillDirs:');
    lines.push(`          - ${JSON.stringify(params.skillsDir)}`);
  }

  const usedIds = new Set<string>();
  for (const server of activeMcp) {
    let safeServerName = server.name.replace(/[^A-Za-z0-9_-]+/gu, '_').replace(/^_+|_+$/gu, '') || 'mcp';
    while (usedIds.has(safeServerName)) safeServerName = `${safeServerName}_1`;
    usedIds.add(safeServerName);

    lines.push(`    - id: ${JSON.stringify(`hd-mcp-${safeServerName}`)}`);
    lines.push("      name: '@deepseek-ai/dsh-mcp-client'");
    lines.push('      config:');
    lines.push(`        serverName: ${JSON.stringify(safeServerName)}`);
    lines.push('        enabled: true');
    if (server.transport === 'stdio') {
      lines.push('        transport: stdio');
      lines.push(`        command: ${JSON.stringify(server.command ?? '')}`);
      if (server.args && server.args.length > 0) {
        lines.push('        args:');
        for (const arg of server.args) {
          lines.push(`          - ${JSON.stringify(arg)}`);
        }
      }
      const envEntries = Object.entries(server.env ?? {});
      if (envEntries.length > 0) {
        lines.push('        env:');
        for (const [k, v] of envEntries) {
          lines.push(`          ${JSON.stringify(k)}: ${JSON.stringify(v)}`);
        }
      }
    } else {
      lines.push('        transport: streamable-http');
      lines.push(`        url: ${JSON.stringify(server.url ?? '')}`);
      const headerEntries = Object.entries(server.headers ?? {});
      if (headerEntries.length > 0) {
        lines.push('        headers:');
        for (const [k, v] of headerEntries) {
          lines.push(`          ${JSON.stringify(k)}: ${JSON.stringify(v)}`);
        }
      }
    }
  }

  return `${lines.join('\n')}\n`;
}

export type AcpSkillInjectionMode = 'cli' | 'claude-meta' | 'prompt';

export interface PreparedBackendLaunch {
  /** dsh 启动器级参数（如 `['--patch', patchFile]`）。 */
  readonly launcherArgs: readonly string[];
  /** ACP 代理进程附加的命令行参数（如 Pi 的 `--skill`、CodeBuddy 的 `--add-dir`）。 */
  readonly extraArgs: readonly string[];
  /** 已挂载技能的运行时目录（供 Claude / ACP `additionalDirectories` 使用）。 */
  readonly skillBundleDir?: string;
  /** ZCode 隔离运行时设置文件路径（注入 `ZCODE_CLI_SETTINGS_FILE`）。 */
  readonly zcodeSettingsPath?: string;
  /** ACP 代理加载技能的方式。 */
  readonly skillMode: AcpSkillInjectionMode;
  /** 当前对该 Agent 生效的技能列表。 */
  readonly skills: readonly InstalledSkillView[];
  /** 当前分配给该 Agent 的 MCP 服务器列表。 */
  readonly mcpServers: readonly McpServerConfig[];
  /** 进程退出后清理本次启动独占的临时配置文件目录（原子隔离，互不覆盖）。 */
  readonly cleanup?: () => Promise<void>;
}

function commandStem(cmd: string): string {
  return basename(cmd)
    .toLowerCase()
    .replace(/\.(cmd|exe|bat|ps1|cjs|mjs|js)$/iu, '');
}

/** 判断 ACP 配置对应的原生技能注入模式。 */
export function detectAcpSkillMode(
  profile: Extract<BackendProfile, { kind: 'acp' }>,
): 'omp' | 'codebuddy' | 'claude' | 'antigravity' | 'generic' {
  const stem = commandStem(profile.command);
  if (profile.id === 'oh-my-pi' || stem === 'omp' || stem === 'pi') return 'omp';
  if (profile.id === 'codebuddy' || stem === 'codebuddy') return 'codebuddy';
  if (profile.id === 'claude' || stem.includes('claude')) return 'claude';
  if (profile.id === 'antigravity' || stem === 'agy') return 'antigravity';
  return 'generic';
}

/**
 * 在 Agent 进程启动前准备技能目录、dsh patch 文件与 ACP 启动参数。
 */
export async function prepareBackendLaunch(params: {
  readonly storageRoot: string;
  readonly profile: BackendProfile;
  readonly skills: readonly InstalledSkillView[];
  readonly mcpServers: readonly McpServerConfig[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly excludeMcpIds?: readonly string[];
  readonly browserSessionId?: string;
}): Promise<PreparedBackendLaunch> {
  const launchId = `${params.profile.kind}-${randomUUID().slice(0, 12)}`;
  const launchDir = join(params.storageRoot, 'runtime', 'launches', launchId);
  const staged = await stageSkillsForBackend(params.storageRoot, params.profile.id, params.skills, { launchDir });
  const excludeSet = params.excludeMcpIds?.length ? new Set(params.excludeMcpIds) : undefined;
  const activeMcp = mcpServersForBackend(params.mcpServers, params.profile.id)
    .filter((s) => !excludeSet?.has(s.id))
    .map((s) => withAgentsCallerBackend(s, params.profile.id))
    .map((s) => withMemoryCallerBackend(s, params.profile.id))
    .map((s) => withBrowserSessionScope(s, params.browserSessionId));
  const makeCleanup = (dir: string) => async (): Promise<void> => {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  };
  const cleanupLaunch = makeCleanup(launchDir);

  if (params.profile.kind === 'dsh') {
    const yaml = buildDshRuntimePatchYaml({
      skillsDir: staged.skillsDir,
      skillCount: staged.skillDirs.length,
      mcpServers: activeMcp,
    });
    if (yaml) {
      const patchPath = join(launchDir, 'dsh.patch.yml');
      await mkdir(launchDir, { recursive: true, mode: 0o700 });
      await writeFile(patchPath, yaml, { encoding: 'utf8', mode: 0o600 });
      return {
        launcherArgs: ['--patch', patchPath],
        extraArgs: [],
        ...(staged.skillDirs.length > 0 ? { skillBundleDir: staged.bundleDir } : {}),
        skillMode: 'cli',
        skills: staged.skills,
        mcpServers: activeMcp,
        cleanup: cleanupLaunch,
      };
    }
    return {
      launcherArgs: [],
      extraArgs: [],
      skillMode: 'cli',
      skills: [],
      mcpServers: [],
    };
  }

  if (params.profile.kind === 'claude' || params.profile.kind === 'codebuddy') {
    const mcpJson = buildClaudeMcpConfigJson(activeMcp, {
      disableDeferForBuiltinBrowser: params.profile.kind === 'codebuddy',
    });
    const extraArgs: string[] = [];
    if (staged.skillDirs.length > 0) {
      extraArgs.push('--add-dir', staged.bundleDir);
    }
    let cleanup: (() => Promise<void>) | undefined = staged.skillDirs.length > 0 ? cleanupLaunch : undefined;
    if (mcpJson) {
      const mcpPath = join(launchDir, `${params.profile.kind}.mcp.json`);
      await mkdir(launchDir, { recursive: true, mode: 0o700 });
      await writeFile(mcpPath, mcpJson, { encoding: 'utf8', mode: 0o600 });
      extraArgs.push('--mcp-config', mcpPath);
      cleanup = cleanupLaunch;
    }
    return {
      launcherArgs: [],
      extraArgs,
      ...(staged.skillDirs.length > 0 ? { skillBundleDir: staged.bundleDir } : {}),
      skillMode: 'cli',
      skills: staged.skills,
      mcpServers: activeMcp,
      ...(cleanup ? { cleanup } : {}),
    };
  }

  if (params.profile.kind === 'pi') {
    const extraArgs: string[] = staged.skillDirs.flatMap((dir) => ['--skill', dir]);
    const mcpExtensionJs = buildPiMcpExtensionJs(activeMcp);
    let cleanup: (() => Promise<void>) | undefined = staged.skillDirs.length > 0 ? cleanupLaunch : undefined;
    if (mcpExtensionJs) {
      const mcpExtPath = join(launchDir, 'pi.mcp.extension.mjs');
      await mkdir(launchDir, { recursive: true, mode: 0o700 });
      await writeFile(mcpExtPath, mcpExtensionJs, { encoding: 'utf8', mode: 0o600 });
      extraArgs.push('--extension', mcpExtPath);
      cleanup = cleanupLaunch;
    }
    return {
      launcherArgs: [],
      extraArgs,
      ...(staged.skillDirs.length > 0 ? { skillBundleDir: staged.bundleDir } : {}),
      skillMode: 'cli',
      skills: staged.skills,
      mcpServers: activeMcp,
      ...(cleanup ? { cleanup } : {}),
    };
  }

  if (params.profile.kind === 'zcode') {
    const zcodeSettingsPath = await writeZcodeRuntimeSettingsFile({
      storageRoot: params.storageRoot,
      mcpServers: activeMcp,
      ...(params.env ? { env: params.env } : {}),
      launchId,
    });
    return {
      launcherArgs: [],
      extraArgs: [],
      ...(staged.skillDirs.length > 0 ? { skillBundleDir: staged.bundleDir } : {}),
      ...(zcodeSettingsPath ? { zcodeSettingsPath } : {}),
      ...(zcodeSettingsPath || staged.skillDirs.length > 0 ? { cleanup: cleanupLaunch } : {}),
      skillMode: 'prompt',
      skills: staged.skills,
      mcpServers: activeMcp,
    };
  }

  if (params.profile.kind === 'codex') {
    const extraArgs = buildCodexMcpCliArgs(activeMcp);
    return {
      launcherArgs: [],
      extraArgs,
      ...(staged.skillDirs.length > 0 ? { skillBundleDir: staged.bundleDir, cleanup: cleanupLaunch } : {}),
      skillMode: 'prompt',
      skills: staged.skills,
      mcpServers: activeMcp,
    };
  }

  const kind = detectAcpSkillMode(params.profile);
  if (kind === 'omp') {
    return {
      launcherArgs: [],
      extraArgs: staged.skillDirs.flatMap((dir) => ['--skill', dir]),
      ...(staged.skillDirs.length > 0 ? { skillBundleDir: staged.bundleDir, cleanup: cleanupLaunch } : {}),
      skillMode: 'cli',
      skills: staged.skills,
      mcpServers: activeMcp,
    };
  }
  if (kind === 'codebuddy' || kind === 'antigravity') {
    return {
      launcherArgs: [],
      extraArgs: staged.skillDirs.length > 0 ? ['--add-dir', staged.bundleDir] : [],
      ...(staged.skillDirs.length > 0 ? { skillBundleDir: staged.bundleDir, cleanup: cleanupLaunch } : {}),
      skillMode: 'cli',
      skills: staged.skills,
      mcpServers: activeMcp,
    };
  }
  if (kind === 'claude') {
    return {
      launcherArgs: [],
      extraArgs: [],
      ...(staged.skillDirs.length > 0 ? { skillBundleDir: staged.bundleDir, cleanup: cleanupLaunch } : {}),
      skillMode: 'claude-meta',
      skills: staged.skills,
      mcpServers: activeMcp,
    };
  }
  return {
    launcherArgs: [],
    extraArgs: [],
    ...(staged.skillDirs.length > 0 ? { skillBundleDir: staged.bundleDir, cleanup: cleanupLaunch } : {}),
    skillMode: 'prompt',
    skills: staged.skills,
    mcpServers: activeMcp,
  };
}

/** 为 Codex `app-server` 构造 `-c mcp_servers.<name>.*` 参数列表（TOML 字面量值，绝不修改用户 `~/.codex/config.toml`）。 */
export function buildCodexMcpCliArgs(servers: readonly McpServerConfig[]): string[] {
  const args: string[] = [];
  for (const srv of servers) {
    if (!srv.enabled) continue;
    const cleanedName = srv.name.replace(/[^a-zA-Z0-9_-]+/gu, '_').replace(/^_+|_+$/gu, '');
    const fallbackId = srv.id.replace(/[^a-zA-Z0-9_-]+/gu, '_').replace(/^_+|_+$/gu, '');
    const safeName = cleanedName || fallbackId;
    if (!safeName) continue;
    if (srv.transport === 'stdio' && srv.command) {
      args.push('-c', `mcp_servers.${safeName}.enabled=true`);
      args.push('-c', `mcp_servers.${safeName}.command=${JSON.stringify(srv.command)}`);
      if (srv.args && srv.args.length > 0) {
        args.push('-c', `mcp_servers.${safeName}.args=${JSON.stringify([...srv.args])}`);
      }
      if (srv.env && Object.keys(srv.env).length > 0) {
        for (const [k, v] of Object.entries(srv.env)) {
          const safeKey = k.replace(/[^a-zA-Z0-9_-]+/gu, '_');
          if (safeKey) {
            args.push('-c', `mcp_servers.${safeName}.env.${safeKey}=${JSON.stringify(v)}`);
          }
        }
      }
    } else if ((srv.transport === 'http' || srv.transport === 'sse') && srv.url) {
      args.push('-c', `mcp_servers.${safeName}.enabled=true`);
      args.push('-c', `mcp_servers.${safeName}.url=${JSON.stringify(srv.url)}`);
      if (srv.headers && Object.keys(srv.headers).length > 0) {
        for (const [k, v] of Object.entries(srv.headers)) {
          args.push('-c', `mcp_servers.${safeName}.http_headers.${JSON.stringify(k)}=${JSON.stringify(v)}`);
        }
      }
    }
  }
  return args;
}

/** 计算指定 Agent 当前生效的技能与 MCP 签名（用于判断是否需要热重载当前运行的 Agent）。 */
export function backendExtensionsSignature(
  backendId: string,
  skills: readonly InstalledSkillView[],
  mcpServers: readonly McpServerConfig[],
): string {
  const effectiveSkills = skillsForBackend(skills, backendId).map((s) => ({
    id: s.id,
    updatedAt: s.updatedAt,
  }));
  const effectiveMcp = mcpServersForBackend(mcpServers, backendId);
  return JSON.stringify({ skills: effectiveSkills, mcp: effectiveMcp });
}
