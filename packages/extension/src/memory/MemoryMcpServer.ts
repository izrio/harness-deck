/**
 * 内置跨底层共享记忆 MCP 服务（`MemoryMcpServer` / `halo-memory`）与零依赖 Stdio 桥接脚本：
 * - 在宿主进程内监听 `127.0.0.1:0`（随机端口 + Bearer Token），对外提供标准 MCP Streamable HTTP 端点 `/mcp`；
 * - 同时在 `storageRoot/runtime/memory-mcp-bridge.cjs` 生成零依赖 Node stdio 桥接脚本，
 *   让所有支持 stdio MCP 的底层代理（Claude / Codex / dsh / Pi / Antigravity / ACP）开箱即用共享长期记忆；
 * - 暴露 4 个简洁工具：`memory_search`、`memory_save`、`memory_list`、`memory_delete`；
 * - 严格尊重无痕模式（`incognito`）：宿主上下文或请求头任一标记无痕时，直接拦截读写且不触碰 `accessCount`。
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import type { McpServerConfig } from '@harness-deck/shared';
import { normalizeProjectPath, type MemoryDurability, type MemoryScope } from './MemorySearch.ts';
import type { MemoryStore } from './MemoryStore.ts';

export const BUILTIN_MEMORY_MCP_ID = '__halo_memory__';
export const BUILTIN_MEMORY_MCP_NAME = 'halo-memory';
export const BUILTIN_MEMORY_MCP_INSTRUCTIONS =
  'Provides cross-backend shared local long-term memory stored transparently in Halo (global user preferences and project-scoped knowledge). ' +
  'Call memory_search before answering questions that may depend on prior preferences, architecture decisions, or conventions; ' +
  'call memory_save to persist durable facts worth reusing across sessions and backends; ' +
  'use memory_list to browse saved memories and memory_delete to remove outdated entries. ' +
  'In incognito sessions, both reading and writing memories are strictly disabled.';

interface JsonRpcRequest {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
}

interface McpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

const MEMORY_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'memory_search',
    description:
      'Search relevant long-term memories across global preferences and the current project scope. Disabled in incognito sessions.',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', description: 'Natural language query or keywords to search.' },
        scope: {
          type: 'string',
          enum: ['all', 'global', 'project'],
          description: 'Search scope (default "all": current project + global).',
        },
        maxResults: { type: 'number', description: 'Maximum results to return.' },
        minScore: { type: 'number', description: 'Minimum relevance score (0–1).' },
      },
    },
  },
  {
    name: 'memory_save',
    description:
      'Save a durable preference, convention, or project fact to Halo local memory. Rejected in incognito sessions.',
    inputSchema: {
      type: 'object',
      required: ['content'],
      properties: {
        content: { type: 'string', description: 'Concise, self-contained memory statement (max 4000 chars).' },
        scope: {
          type: 'string',
          enum: ['global', 'project'],
          description: 'Scope: "global" for personal preferences, "project" for repository-specific knowledge.',
        },
        importance: { type: 'number', description: 'Importance weight from 0 to 1 (default 0.6).' },
        durability: {
          type: 'string',
          enum: ['permanent', 'temporary'],
          description: 'Whether this memory stays permanent (no decay) or decays over time (default "permanent").',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional lowercase tags (max 12).',
        },
      },
    },
  },
  {
    name: 'memory_list',
    description: 'List summaries of stored memories filtered by optional scope or tag.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: {
          type: 'string',
          enum: ['all', 'global', 'project'],
          description: 'Optional scope filter (default "all").',
        },
        tag: { type: 'string', description: 'Optional lowercase tag filter.' },
        limit: { type: 'number', description: 'Maximum entries to return (default 30, max 100).' },
      },
    },
  },
  {
    name: 'memory_delete',
    description: 'Delete a stored memory by its id.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'Memory entry id to delete.' },
      },
    },
  },
];

/** 零依赖 stdio → Streamable HTTP MCP 桥接脚本（写入 storageRoot/runtime/memory-mcp-bridge.cjs）。 */
const STDIO_MEMORY_MCP_BRIDGE_SCRIPT = `'use strict';
const http = require('node:http');
const readline = require('node:readline');

const targetUrl = process.env.HALO_MEMORY_MCP_URL;
const token = process.env.HALO_MEMORY_MCP_TOKEN || '';
const backendId = (process.env.HALO_MEMORY_BACKEND_ID || '').trim();
const sessionId = (process.env.HALO_MEMORY_SESSION_ID || '').trim();
const incognito = (process.env.HALO_MEMORY_INCOGNITO || '').trim();

if (!targetUrl) {
  process.stderr.write('HALO_MEMORY_MCP_URL is not set\\n');
  process.exit(1);
}

const parsed = new URL(targetUrl);

function forward(line) {
  return new Promise((resolve) => {
    const body = Buffer.from(line, 'utf8');
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': String(body.length),
      'Authorization': 'Bearer ' + token,
    };
    if (backendId) headers['X-Halo-Backend-Id'] = backendId;
    if (sessionId) headers['X-Halo-Session-Id'] = sessionId;
    if (incognito) headers['X-Halo-Incognito'] = incognito;
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || 80,
        path: parsed.pathname + parsed.search,
        method: 'POST',
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8').trim();
          if (text) {
            process.stdout.write(text + '\\n');
          }
          resolve();
        });
      },
    );
    req.on('error', (err) => {
      try {
        const parsedReq = JSON.parse(line);
        if (parsedReq && parsedReq.id !== undefined) {
          process.stdout.write(
            JSON.stringify({
              jsonrpc: '2.0',
              id: parsedReq.id,
              error: { code: -32000, message: 'Halo memory MCP bridge error: ' + err.message },
            }) + '\\n',
          );
        }
      } catch {}
      resolve();
    });
    req.end(body);
  });
}

let queue = Promise.resolve();
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  queue = queue.then(() => forward(trimmed));
});
rl.on('close', () => {
  queue.finally(() => process.exit(0));
});
`;

export async function ensureMemoryMcpBridgeScript(storageRoot: string): Promise<string> {
  const scriptPath = join(storageRoot, 'runtime', 'memory-mcp-bridge.cjs');
  await mkdir(dirname(scriptPath), { recursive: true });
  await writeFile(scriptPath, STDIO_MEMORY_MCP_BRIDGE_SCRIPT, 'utf8');
  return scriptPath;
}

export function buildBuiltinMemoryMcpConfig(params: {
  readonly mcpUrl: string;
  readonly token: string;
  readonly bridgeScriptPath?: string;
  readonly nodeCommand?: string;
  readonly agents: readonly string[];
  readonly callerBackendId?: string;
  readonly sessionId?: string;
  readonly incognito?: boolean;
}): McpServerConfig {
  if (params.bridgeScriptPath) {
    const command = params.nodeCommand || process.execPath;
    const isElectronExec = command === process.execPath && Boolean(process.versions.electron);
    return {
      id: BUILTIN_MEMORY_MCP_ID,
      name: BUILTIN_MEMORY_MCP_NAME,
      transport: 'stdio',
      command,
      args: [params.bridgeScriptPath],
      env: {
        HALO_MEMORY_MCP_URL: params.mcpUrl,
        HALO_MEMORY_MCP_TOKEN: params.token,
        ...(params.callerBackendId ? { HALO_MEMORY_BACKEND_ID: params.callerBackendId } : {}),
        ...(params.sessionId ? { HALO_MEMORY_SESSION_ID: params.sessionId } : {}),
        ...(params.incognito ? { HALO_MEMORY_INCOGNITO: '1' } : {}),
        ...(isElectronExec ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
      },
      enabled: true,
      agents: [...params.agents],
    };
  }
  return {
    id: BUILTIN_MEMORY_MCP_ID,
    name: BUILTIN_MEMORY_MCP_NAME,
    transport: 'http',
    url: params.mcpUrl,
    headers: {
      Authorization: `Bearer ${params.token}`,
      ...(params.callerBackendId ? { 'X-Halo-Backend-Id': params.callerBackendId } : {}),
      ...(params.sessionId ? { 'X-Halo-Session-Id': params.sessionId } : {}),
      ...(params.incognito ? { 'X-Halo-Incognito': '1' } : {}),
    },
    enabled: true,
    agents: [...params.agents],
  };
}

export interface MemoryMcpRequestContext {
  readonly projectPath?: string;
  readonly incognito?: boolean;
}

export interface MemoryMcpServerDeps {
  readonly store: MemoryStore;
  readonly resolveContext?: (callerBackendId?: string, sessionId?: string) => MemoryMcpRequestContext;
  readonly version?: string;
  readonly log?: (line: string) => void;
}

function readJsonBody(req: IncomingMessage, maxBytes = 1_048_576): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function isAuthorizedBearer(authHeader: string | undefined, expectedToken: string): boolean {
  const actual = authHeader ?? '';
  const expectedHash = createHash('sha256').update(`Bearer ${expectedToken}`).digest();
  const actualHash = createHash('sha256').update(actual).digest();
  return timingSafeEqual(expectedHash, actualHash);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(payload)),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function getHeaderString(req: IncomingMessage, name: string): string | undefined {
  const val = req.headers[name];
  const raw = typeof val === 'string' ? val : Array.isArray(val) ? val[0] : undefined;
  return raw?.trim() || undefined;
}

export class MemoryMcpServer {
  readonly token: string;
  private server?: Server;
  private _url?: string;
  private starting?: Promise<string>;

  constructor(private readonly deps: MemoryMcpServerDeps) {
    this.token = randomBytes(24).toString('hex');
  }

  get url(): string | undefined {
    return this._url;
  }

  async ensureStarted(): Promise<string> {
    if (this._url) return this._url;
    if (this.starting) return this.starting;
    this.starting = new Promise<string>((resolve, reject) => {
      const server = createServer((req, res) => {
        void this.handleRequest(req, res);
      });
      server.once('error', (err) => {
        this.starting = undefined;
        reject(err);
      });
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (!addr || typeof addr === 'string') {
          server.close();
          this.starting = undefined;
          reject(new Error('Failed to bind MemoryMcpServer'));
          return;
        }
        this.server = server;
        this._url = `http://127.0.0.1:${addr.port}/mcp`;
        this.deps.log?.(`MemoryMcpServer listening at ${this._url}`);
        resolve(this._url);
      });
    });
    return this.starting;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this._url = undefined;
    this.starting = undefined;
    if (!server) return;
    server.closeIdleConnections?.();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const urlPath = parsedUrl.pathname;

    if (req.method === 'GET' && urlPath === '/health') {
      const stats = this.deps.store.getStats();
      sendJson(res, 200, { ok: true, count: stats.total, enabled: this.deps.store.getConfig().enabled });
      return;
    }

    if (req.method !== 'POST' || urlPath !== '/mcp') {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }

    if (!isAuthorizedBearer(req.headers.authorization, this.token)) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }

    let body: JsonRpcRequest;
    try {
      body = (await readJsonBody(req)) as JsonRpcRequest;
    } catch {
      sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }

    const { id, method, params } = body;
    if (!method) {
      sendJson(res, 400, { jsonrpc: '2.0', id: id ?? null, error: { code: -32600, message: 'Invalid request' } });
      return;
    }

    if (method === 'notifications/initialized' || id === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }

    const callerBackendId = getHeaderString(req, 'x-halo-backend-id') ?? parsedUrl.searchParams.get('backend')?.trim() ?? undefined;
    const sessionId = getHeaderString(req, 'x-halo-session-id') ?? parsedUrl.searchParams.get('session')?.trim() ?? undefined;
    const rawIncognito = getHeaderString(req, 'x-halo-incognito');
    const headerIncognito = rawIncognito === '1' || rawIncognito?.toLowerCase() === 'true';

    try {
      if (method === 'initialize') {
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: {
              name: BUILTIN_MEMORY_MCP_NAME,
              version: this.deps.version ?? '1.0.0',
            },
            instructions: BUILTIN_MEMORY_MCP_INSTRUCTIONS,
          },
        });
        return;
      }

      if (method === 'ping') {
        sendJson(res, 200, { jsonrpc: '2.0', id, result: {} });
        return;
      }

      if (method === 'tools/list') {
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: { tools: MEMORY_MCP_TOOLS },
        });
        return;
      }

      if (method === 'tools/call') {
        const toolName = typeof params?.name === 'string' ? params.name : '';
        const toolArgs = (params?.arguments as Record<string, unknown> | undefined) ?? {};
        const result = this.callTool(toolName, toolArgs, { callerBackendId, sessionId, headerIncognito });
        sendJson(res, 200, { jsonrpc: '2.0', id, result });
        return;
      }

      sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: msg },
      });
    }
  }

  private callTool(
    name: string,
    args: Record<string, unknown>,
    meta: { readonly callerBackendId?: string; readonly sessionId?: string; readonly headerIncognito: boolean },
  ): { readonly content: readonly Record<string, unknown>[]; readonly isError?: boolean } {
    const hostCtx = this.deps.resolveContext?.(meta.callerBackendId, meta.sessionId) ?? {};
    const incognito = Boolean(hostCtx.incognito || meta.headerIncognito);
    const projectPath = normalizeProjectPath(hostCtx.projectPath);
    const config = this.deps.store.getConfig();

    try {
      switch (name) {
        case 'memory_search': {
          if (incognito) {
            return {
              content: [
                {
                  type: 'text',
                  text: 'Incognito mode is active for this session; local memory search is skipped.',
                },
              ],
            };
          }
          if (!config.enabled) {
            return {
              content: [{ type: 'text', text: 'Local memory is currently disabled in Halo settings.' }],
            };
          }
          const query = typeof args.query === 'string' ? args.query : '';
          if (!query.trim()) {
            return { isError: true, content: [{ type: 'text', text: 'Missing required argument: query' }] };
          }
          const scope: MemoryScope | 'all' =
            args.scope === 'global' || args.scope === 'project' ? args.scope : 'all';
          const maxResults =
            typeof args.maxResults === 'number' && Number.isFinite(args.maxResults)
              ? Math.max(1, Math.min(50, Math.floor(args.maxResults)))
              : undefined;
          const minScore =
            typeof args.minScore === 'number' && Number.isFinite(args.minScore) ? args.minScore : undefined;

          const hits = this.deps.store.search(query, {
            projectPath,
            scope,
            ...(maxResults !== undefined ? { maxResults } : {}),
            ...(minScore !== undefined ? { minScore } : {}),
            incognito: false,
          });
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify(
                  {
                    count: hits.length,
                    results: hits.map((h) => ({
                      id: h.entry.id,
                      content: h.entry.content,
                      scope: h.entry.scope,
                      ...(h.entry.projectPath ? { projectPath: h.entry.projectPath } : {}),
                      importance: h.entry.importance,
                      durability: h.entry.durability,
                      tags: h.entry.tags,
                      score: h.score,
                    })),
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }

        case 'memory_save': {
          if (incognito) {
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: 'Incognito mode is active for this session; saving to local memory is rejected.',
                },
              ],
            };
          }
          if (!config.enabled) {
            return {
              isError: true,
              content: [{ type: 'text', text: 'Local memory is currently disabled in Halo settings.' }],
            };
          }
          const content = typeof args.content === 'string' ? args.content : '';
          if (!content.trim()) {
            return { isError: true, content: [{ type: 'text', text: 'Missing required argument: content' }] };
          }
          const requestedScope =
            args.scope === 'global' || args.scope === 'project' ? args.scope : projectPath ? 'project' : 'global';
          if (requestedScope === 'project' && !projectPath) {
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: 'No active project path is bound to this session; use scope "global" instead.',
                },
              ],
            };
          }
          const importance =
            typeof args.importance === 'number' && Number.isFinite(args.importance) ? args.importance : undefined;
          const durability: MemoryDurability | undefined =
            args.durability === 'temporary' || args.durability === 'permanent' ? args.durability : undefined;
          const tags = Array.isArray(args.tags)
            ? args.tags.filter((t): t is string => typeof t === 'string')
            : undefined;

          const saved = this.deps.store.add({
            content,
            scope: requestedScope,
            ...(requestedScope === 'project' ? { projectPath } : {}),
            ...(importance !== undefined ? { importance } : {}),
            ...(durability ? { durability } : {}),
            ...(tags ? { tags } : {}),
            source: 'chat',
            incognito: false,
          });
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify(
                  {
                    saved: true,
                    id: saved.id,
                    scope: saved.scope,
                    ...(saved.projectPath ? { projectPath: saved.projectPath } : {}),
                    importance: saved.importance,
                    durability: saved.durability,
                    tags: saved.tags,
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }

        case 'memory_list': {
          if (incognito) {
            return {
              content: [
                {
                  type: 'text',
                  text: 'Incognito mode is active for this session; listing local memories is skipped.',
                },
              ],
            };
          }
          const scope: MemoryScope | 'all' =
            args.scope === 'global' || args.scope === 'project' ? args.scope : 'all';
          const tag = typeof args.tag === 'string' && args.tag.trim() ? args.tag.trim() : undefined;
          const limit =
            typeof args.limit === 'number' && Number.isFinite(args.limit)
              ? Math.max(1, Math.min(100, Math.floor(args.limit)))
              : 30;

          const rawItems = this.deps.store.list({
            scope,
            ...(projectPath ? { projectPath } : {}),
            ...(tag ? { tag } : {}),
            limit,
          });
          // 未绑定项目路径时，仅展示全局记忆避免跨项目泄露
          const items = projectPath ? rawItems : rawItems.filter((e) => e.scope === 'global');

          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify(
                  {
                    count: items.length,
                    memories: items.map((e) => ({
                      id: e.id,
                      scope: e.scope,
                      ...(e.projectPath ? { projectPath: e.projectPath } : {}),
                      preview: e.content.length > 240 ? `${e.content.slice(0, 240)}...` : e.content,
                      importance: e.importance,
                      durability: e.durability,
                      tags: e.tags,
                      source: e.source,
                      accessCount: e.accessCount,
                      updatedAt: e.updatedAt,
                    })),
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }

        case 'memory_delete': {
          if (incognito) {
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: 'Incognito mode is active for this session; deleting local memory is rejected.',
                },
              ],
            };
          }
          if (!config.enabled) {
            return {
              isError: true,
              content: [{ type: 'text', text: 'Local memory is currently disabled in Halo settings.' }],
            };
          }
          const id = typeof args.id === 'string' ? args.id.trim() : '';
          if (!id) {
            return { isError: true, content: [{ type: 'text', text: 'Missing required argument: id' }] };
          }
          const existing = this.deps.store.get(id);
          if (!existing) {
            return { isError: true, content: [{ type: 'text', text: `Memory not found: ${id}` }] };
          }
          if (existing.scope === 'project' && existing.projectPath !== projectPath) {
            return { isError: true, content: [{ type: 'text', text: `Memory not found in current project: ${id}` }] };
          }
          this.deps.store.remove(id);
          return {
            content: [{ type: 'text', text: JSON.stringify({ deleted: true, id }) }],
          };
        }

        default:
          return { isError: true, content: [{ type: 'text', text: `Unknown memory tool: ${name}` }] };
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        isError: true,
        content: [{ type: 'text', text: msg }],
      };
    }
  }
}
