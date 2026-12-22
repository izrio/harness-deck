/**
 * 内置团队协作圈 MCP 服务（`CircleMcpServer` / `halo-circle`）与零依赖 Stdio 桥接脚本：
 * - 当用户在市场启用「Halo 团队协作圈」插件后自动启动并注入所有支持的底层运行时；
 * - 监听 `127.0.0.1:0`（随机端口 + Bearer Token），暴露 4 个核心 AI 协同工具：
 *   1. `circle_list_peers`：查看在线队友 AI 名片与云端 Bot
 *   2. `circle_ask_peer`：在圈子里 @队友 AI 或云端 Bot 发起跨仓协作（自动携带 traceId 与 hopCount 护栏）
 *   3. `circle_query_lessons`：按仓库与文件路径渐进式查询本地缓存的团队错题本
 *   4. `circle_post_finding`：向圈子频道发布结构化结论或跨仓同步信息
 */
import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import type { CircleBotView, CircleLessonView, CircleMemberView, McpServerConfig } from '@harness-deck/shared';

export const BUILTIN_CIRCLE_MCP_ID = '__halo_circle__';
export const BUILTIN_CIRCLE_MCP_NAME = 'halo-circle';
export const BUILTIN_CIRCLE_MCP_INSTRUCTIONS =
  'Connects your local coding agent with your team Halo Circle (human peers, teammate AIs across multi-repo codebases, cloud bots, and shared lessons). ' +
  'Use circle_list_peers to discover teammate AIs and bound repositories; ' +
  'use circle_ask_peer to delegate or query another repository AI with automatic loop-guard hops; ' +
  'use circle_query_lessons before modifying sensitive modules to respect team LESSONS; ' +
  'use circle_post_finding to share conclusions back to a circle channel.';

interface JsonRpcRequest {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
}

const CIRCLE_MCP_TOOLS = [
  {
    name: 'circle_list_peers',
    description: 'List teammate AI cards (handle, role, bound repos, online status, trust level) and cloud bots in the active Halo Circle.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'circle_ask_peer',
    description: 'Mention a teammate AI (@handle) or cloud bot in the Halo Circle to ask cross-repo questions or request a Worktree patch.',
    inputSchema: {
      type: 'object',
      required: ['targetHandle', 'question'],
      properties: {
        targetHandle: { type: 'string', description: 'Peer AI or cloud bot handle without leading @, e.g. laowang-ai.' },
        question: { type: 'string', description: 'Clear cross-repo question or task request.' },
        channelId: { type: 'string', description: 'Optional target channel id (defaults to ch-lobby).' },
        repoKey: { type: 'string', description: 'Optional target repository key.' },
        traceId: { type: 'string', description: 'Optional parent traceId for multi-hop correlation.' },
        hopCount: { type: 'number', description: 'Current hop count (enforced against maxHops loop guard).' },
      },
    },
  },
  {
    name: 'circle_query_lessons',
    description: 'Query relevant team LESSONS (progressive context routing) cached locally for a given repository and file paths.',
    inputSchema: {
      type: 'object',
      properties: {
        repoKey: { type: 'string', description: 'Repository key, e.g. web-admin or order-service.' },
        filePaths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Relative file paths currently being modified.',
        },
        limit: { type: 'number', description: 'Maximum lessons to return (default 10).' },
      },
    },
  },
  {
    name: 'circle_post_finding',
    description: 'Post a structured finding or status update to a Halo Circle channel.',
    inputSchema: {
      type: 'object',
      required: ['content'],
      properties: {
        channelId: { type: 'string', description: 'Target channel id (defaults to ch-lobby).' },
        content: { type: 'string', description: 'Message content to post.' },
      },
    },
  },
] as const;

const STDIO_CIRCLE_MCP_BRIDGE_SCRIPT = `'use strict';
const http = require('node:http');
const readline = require('node:readline');

const mcpUrl = process.env.HALO_CIRCLE_MCP_URL;
const token = process.env.HALO_CIRCLE_MCP_TOKEN || '';
if (!mcpUrl) {
  process.stderr.write('Missing HALO_CIRCLE_MCP_URL\\n');
  process.exit(1);
}
const parsed = new URL(mcpUrl);

function forward(line) {
  return new Promise((resolve) => {
    const body = Buffer.from(line, 'utf8');
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || 80,
        path: parsed.pathname + parsed.search,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(body.length),
          Accept: 'application/json',
          Authorization: 'Bearer ' + token,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8').trim();
          if (text) process.stdout.write(text + '\\n');
          resolve();
        });
      },
    );
    req.setTimeout(0);
    req.on('error', (err) => {
      try {
        const parsedReq = JSON.parse(line);
        if (parsedReq && parsedReq.id !== undefined) {
          process.stdout.write(
            JSON.stringify({
              jsonrpc: '2.0',
              id: parsedReq.id,
              error: { code: -32000, message: 'Halo circle MCP bridge error: ' + err.message },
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

export async function ensureCircleMcpBridgeScript(storageRoot: string): Promise<string> {
  const scriptPath = join(storageRoot, 'runtime', 'circle-mcp-bridge.cjs');
  await mkdir(dirname(scriptPath), { recursive: true });
  await writeFile(scriptPath, STDIO_CIRCLE_MCP_BRIDGE_SCRIPT, 'utf8');
  return scriptPath;
}

export function buildBuiltinCircleMcpConfig(params: {
  readonly mcpUrl: string;
  readonly token: string;
  readonly bridgeScriptPath?: string;
  readonly nodeCommand?: string;
  readonly agents: readonly string[];
}): McpServerConfig {
  if (params.bridgeScriptPath) {
    const command = params.nodeCommand || process.execPath;
    const isElectronExec = command === process.execPath && Boolean(process.versions.electron);
    return {
      id: BUILTIN_CIRCLE_MCP_ID,
      name: BUILTIN_CIRCLE_MCP_NAME,
      transport: 'stdio',
      command,
      args: [params.bridgeScriptPath],
      env: {
        HALO_CIRCLE_MCP_URL: params.mcpUrl,
        HALO_CIRCLE_MCP_TOKEN: params.token,
        ...(isElectronExec ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
      },
      enabled: true,
      agents: [...params.agents],
    };
  }
  return {
    id: BUILTIN_CIRCLE_MCP_ID,
    name: BUILTIN_CIRCLE_MCP_NAME,
    transport: 'http',
    url: params.mcpUrl,
    headers: {
      Authorization: `Bearer ${params.token}`,
    },
    enabled: true,
    agents: [...params.agents],
  };
}

export interface CircleMcpServerDeps {
  readonly listPeers: () => { readonly members: readonly CircleMemberView[]; readonly bots: readonly CircleBotView[] };
  readonly askPeer: (params: {
    readonly targetHandle: string;
    readonly question: string;
    readonly channelId?: string;
    readonly repoKey?: string;
    readonly traceId?: string;
    readonly hopCount?: number;
  }) => Promise<{ readonly ok: boolean; readonly message: string }>;
  readonly queryLessons: (params: {
    readonly repoKey?: string;
    readonly filePaths?: readonly string[];
    readonly limit?: number;
  }) => readonly CircleLessonView[];
  readonly postFinding: (params: {
    readonly channelId?: string;
    readonly content: string;
  }) => Promise<{ readonly ok: boolean; readonly message: string }>;
}

function readJsonBody(req: IncomingMessage, maxBytes = 512_000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}

export class CircleMcpServer {
  private readonly deps: CircleMcpServerDeps;
  private server?: Server;
  private _url?: string;
  readonly token: string;

  constructor(deps: CircleMcpServerDeps) {
    this.deps = deps;
    this.token = randomBytes(24).toString('hex');
  }

  get url(): string | undefined {
    return this._url;
  }

  async ensureStarted(): Promise<string> {
    if (this._url) return this._url;
    const server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    this.server = server;
    this._url = `http://127.0.0.1:${port}/mcp`;
    return this._url;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const closing = this.server;
    this.server = undefined;
    this._url = undefined;
    await new Promise<void>((resolve) => closing.close(() => resolve()));
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST' || req.url !== '/mcp') {
      writeJson(res, 404, { error: 'Not found' });
      return;
    }
    if (req.headers.authorization !== `Bearer ${this.token}`) {
      writeJson(res, 401, { error: 'Unauthorized' });
      return;
    }

    let payload: JsonRpcRequest;
    try {
      payload = (await readJsonBody(req)) as JsonRpcRequest;
    } catch {
      writeJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }

    const id = payload.id ?? null;
    if (payload.method === 'notifications/initialized') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (payload.method === 'initialize') {
      writeJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: BUILTIN_CIRCLE_MCP_NAME, version: '1.0.0' },
          instructions: BUILTIN_CIRCLE_MCP_INSTRUCTIONS,
        },
      });
      return;
    }

    if (payload.method === 'tools/list') {
      writeJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: { tools: CIRCLE_MCP_TOOLS },
      });
      return;
    }

    if (payload.method === 'tools/call') {
      const params = payload.params ?? {};
      const name = typeof params.name === 'string' ? params.name : '';
      const args = (params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<
        string,
        unknown
      >;
      const result = await this.callTool(name, args);
      writeJson(res, 200, { jsonrpc: '2.0', id, result });
      return;
    }

    writeJson(res, 200, {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${payload.method ?? ''}` },
    });
  }

  private async callTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ readonly isError?: boolean; readonly content: readonly { readonly type: 'text'; readonly text: string }[] }> {
    try {
      switch (name) {
        case 'circle_list_peers': {
          const data = this.deps.listPeers();
          return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
        }
        case 'circle_ask_peer': {
          const targetHandle = typeof args.targetHandle === 'string' ? args.targetHandle.replace(/^@/u, '').trim() : '';
          const question = typeof args.question === 'string' ? args.question.trim() : '';
          if (!targetHandle || !question) {
            return { isError: true, content: [{ type: 'text', text: 'Missing required arguments: targetHandle and question' }] };
          }
          const res = await this.deps.askPeer({
            targetHandle,
            question,
            ...(typeof args.channelId === 'string' ? { channelId: args.channelId } : {}),
            ...(typeof args.repoKey === 'string' ? { repoKey: args.repoKey } : {}),
            ...(typeof args.traceId === 'string' ? { traceId: args.traceId } : {}),
            ...(typeof args.hopCount === 'number' ? { hopCount: args.hopCount } : {}),
          });
          return {
            ...(res.ok ? {} : { isError: true }),
            content: [{ type: 'text', text: res.message }],
          };
        }
        case 'circle_query_lessons': {
          const filePaths = Array.isArray(args.filePaths)
            ? args.filePaths.filter((p): p is string => typeof p === 'string')
            : undefined;
          const lessons = this.deps.queryLessons({
            ...(typeof args.repoKey === 'string' ? { repoKey: args.repoKey } : {}),
            ...(filePaths ? { filePaths } : {}),
            ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
          });
          return { content: [{ type: 'text', text: JSON.stringify({ count: lessons.length, lessons }, null, 2) }] };
        }
        case 'circle_post_finding': {
          const content = typeof args.content === 'string' ? args.content.trim() : '';
          if (!content) {
            return { isError: true, content: [{ type: 'text', text: 'Missing required argument: content' }] };
          }
          const res = await this.deps.postFinding({
            ...(typeof args.channelId === 'string' ? { channelId: args.channelId } : {}),
            content,
          });
          return {
            ...(res.ok ? {} : { isError: true }),
            content: [{ type: 'text', text: res.message }],
          };
        }
        default:
          return { isError: true, content: [{ type: 'text', text: `Unknown circle tool: ${name}` }] };
      }
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
      };
    }
  }
}
