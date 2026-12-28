/**
 * 内置单会话多智能体协作 MCP 服务（AgentOrchestrationMcpServer / `halo-agents`）与 Stdio 桥接生成器：
 * - 在宿主进程内监听 `127.0.0.1:0`（随机端口 + 一次性 Bearer Token），提供标准 MCP Streamable HTTP 端点 `/mcp`；
 * - 同时在 `storageRoot/runtime/agents-mcp-bridge.cjs` 生成零依赖 Node stdio 桥接脚本，
 *   透传 `HALO_AGENTS_BACKEND_ID` 到请求头 `X-Halo-Backend-Id`，让任意底层智能体都能精准定位所属父会话与工作区；
 * - 暴露 Kettu 对齐的 5 个核心协作工具：`list_agents`、`start_session`、`get_session`、`wait_session`、`stop_session`。
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import type {
  AgentProfile,
  McpServerConfig,
  ModelState,
  OrchestrationPreferences,
  SubSessionPermissionPreset,
  SubSessionView,
} from '@harness-deck/shared';
import type { BackendProfile } from '../backend/types.ts';
import type { SubSessionOrchestrator } from './SubSessionOrchestrator.ts';

export const BUILTIN_AGENTS_MCP_ID = '__halo_agents__';
export const BUILTIN_AGENTS_MCP_NAME = 'halo-agents';
export const BUILTIN_AGENTS_MCP_INSTRUCTIONS =
  'Orchestrates parallel or sequential sub-sessions across coding agents within the current Halo session. ' +
  'Call list_agents to inspect available runtimes and specialist profiles; ' +
  'use start_session to delegate independent tasks in parallel (wait: false) or sequence dependent steps via after: [subSessionId]; ' +
  'collect outputs using wait_session or get_session, retry failures with retry_of, and cancel unneeded branches with stop_session.';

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

const AGENTS_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'list_agents',
    description:
      'List available coding agent runtimes (e.g. claude, codex, dsh, antigravity, pi, zcode, codebuddy, opencode) with known models, specialist agent profiles, and active orchestration limits.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'start_session',
    description:
      'Delegate a task to a child sub-session under the current parent session and workspace. Runs in parallel when wait=false (default) or blocks until completion when wait=true. Supports optional model/reasoningEffort overrides, DAG chaining via `after`, and retries via `retry_of`.',
    inputSchema: {
      type: 'object',
      required: ['prompt'],
      properties: {
        prompt: { type: 'string', description: 'Task instructions and context for the sub-session.' },
        backendId: {
          type: 'string',
          description: 'Optional target runtime id (defaults to agent profile runtime or current parent runtime).',
        },
        agentId: {
          type: 'string',
          description: 'Optional specialist agent profile id from list_agents (applies role instructions and tool preset).',
        },
        model: {
          type: 'string',
          description:
            'Optional model id for the target backend (e.g. "gemini-helium", "claude-sonnet-4-5"). Defaults to the agent profile model or backend default.',
        },
        reasoningEffort: {
          type: 'string',
          description: 'Optional reasoning effort level supported by the target backend/model (e.g. "low", "medium", "high").',
        },
        title: { type: 'string', description: 'Optional short human-readable title for the sub-session.' },
        permission: {
          type: 'string',
          enum: ['read-only', 'workspace-write', 'danger-full-access'],
          description: 'Requested permission ceiling (clamped by the active orchestration policy).',
        },
        after: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of sibling subSessionIds that must succeed before this sub-session starts; upstream outputs are automatically passed along.',
        },
        retry_of: {
          type: 'string',
          description: 'Optional failed/cancelled subSessionId that this run is retrying.',
        },
        wait: {
          type: 'boolean',
          description: 'When true, wait until this sub-session completes before returning (default false).',
        },
        timeoutMinutes: {
          type: 'number',
          description: 'Optional execution timeout in minutes (default 30, max 120).',
        },
      },
    },
  },
  {
    name: 'get_session',
    description:
      'Inspect status and output of a specific sub-session by subSessionId, or list all sub-sessions started in the current parent session when omitted.',
    inputSchema: {
      type: 'object',
      properties: {
        subSessionId: { type: 'string', description: 'Sub-session ID returned by start_session.' },
      },
    },
  },
  {
    name: 'wait_session',
    description:
      'Wait for one or more sub-sessions to finish (`mode: "all"` or `"any"`) without busy polling.',
    inputSchema: {
      type: 'object',
      required: ['subSessionIds'],
      properties: {
        subSessionIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'One or more subSessionIds to wait on.',
        },
        mode: {
          type: 'string',
          enum: ['all', 'any'],
          description: 'Wait until all finish (`all`, default) or the first finishes (`any`).',
        },
        timeoutSeconds: {
          type: 'number',
          description: 'Maximum seconds to wait (default 300, max 1800).',
        },
      },
    },
  },
  {
    name: 'stop_session',
    description:
      'Stop a running or queued sub-session (cascading by default to downstream dependent sub-sessions).',
    inputSchema: {
      type: 'object',
      required: ['subSessionId'],
      properties: {
        subSessionId: { type: 'string', description: 'Target subSessionId to cancel.' },
        cascade: {
          type: 'boolean',
          description: 'Also cancel queued/running downstream dependents referencing this ID (default true).',
        },
      },
    },
  },
];

/** 零依赖 stdio → Streamable HTTP MCP 桥接脚本（写入 storageRoot/runtime/agents-mcp-bridge.cjs）。 */
const STDIO_AGENTS_MCP_BRIDGE_SCRIPT = `'use strict';
const http = require('node:http');
const readline = require('node:readline');

const targetUrl = process.env.HALO_AGENTS_MCP_URL;
const token = process.env.HALO_AGENTS_MCP_TOKEN || '';
const backendId = process.env.HALO_AGENTS_BACKEND_ID || '';

if (!targetUrl) {
  process.stderr.write('HALO_AGENTS_MCP_URL is not set\\n');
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
    if (backendId) {
      headers['X-Halo-Backend-Id'] = backendId;
    }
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
    req.setTimeout(0);
    req.on('error', (err) => {
      try {
        const parsedReq = JSON.parse(line);
        if (parsedReq && parsedReq.id !== undefined) {
          process.stdout.write(
            JSON.stringify({
              jsonrpc: '2.0',
              id: parsedReq.id,
              error: { code: -32000, message: 'Halo agents MCP bridge error: ' + err.message },
            }) + '\\n',
          );
        }
      } catch {}
      resolve();
    });
    req.end(body);
  });
}

const inFlight = new Set();
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const task = forward(trimmed).finally(() => {
    inFlight.delete(task);
  });
  inFlight.add(task);
});
rl.on('close', () => {
  Promise.allSettled(Array.from(inFlight)).finally(() => process.exit(0));
});
`;

export async function ensureAgentsMcpBridgeScript(storageRoot: string): Promise<string> {
  const scriptPath = join(storageRoot, 'runtime', 'agents-mcp-bridge.cjs');
  await mkdir(dirname(scriptPath), { recursive: true });
  await writeFile(scriptPath, STDIO_AGENTS_MCP_BRIDGE_SCRIPT, 'utf8');
  return scriptPath;
}

export function buildBuiltinAgentsMcpConfig(params: {
  readonly mcpUrl: string;
  readonly token: string;
  readonly bridgeScriptPath?: string;
  readonly nodeCommand?: string;
  readonly agents: readonly string[];
  readonly callerBackendId?: string;
}): McpServerConfig {
  if (params.bridgeScriptPath) {
    const command = params.nodeCommand || process.execPath;
    const isElectronExec = command === process.execPath && Boolean(process.versions.electron);
    return {
      id: BUILTIN_AGENTS_MCP_ID,
      name: BUILTIN_AGENTS_MCP_NAME,
      transport: 'stdio',
      command,
      args: [params.bridgeScriptPath],
      env: {
        HALO_AGENTS_MCP_URL: params.mcpUrl,
        HALO_AGENTS_MCP_TOKEN: params.token,
        ...(params.callerBackendId ? { HALO_AGENTS_BACKEND_ID: params.callerBackendId } : {}),
        ...(isElectronExec ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
      },
      enabled: true,
      agents: [...params.agents],
    };
  }
  return {
    id: BUILTIN_AGENTS_MCP_ID,
    name: BUILTIN_AGENTS_MCP_NAME,
    transport: 'http',
    url: params.mcpUrl,
    headers: {
      Authorization: `Bearer ${params.token}`,
      ...(params.callerBackendId ? { 'X-Halo-Backend-Id': params.callerBackendId } : {}),
    },
    enabled: true,
    agents: [...params.agents],
  };
}

export interface AgentOrchestrationParentContext {
  readonly parentKey: string;
  readonly parentBackendId: string;
  readonly parentSessionId?: string;
  readonly parentTabKey?: string;
  readonly projectPath: string;
  readonly parentPermission?: string;
}

export interface AgentOrchestrationMcpServerDeps {
  readonly orchestrator: SubSessionOrchestrator;
  readonly getProfiles: () => readonly BackendProfile[];
  readonly getBackendAvailability?: (backendId: string) => boolean | undefined;
  readonly getBackendVersion?: (backendId: string) => string | undefined;
  readonly getBackendModels?: (backendId: string) => ModelState | undefined;
  readonly getAgentProfiles: () => readonly AgentProfile[];
  readonly getPreferences: () => OrchestrationPreferences;
  readonly isWorkspaceTrusted: () => boolean;
  readonly resolveParentContext: (callerBackendId?: string) => AgentOrchestrationParentContext;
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
  if (!authHeader) return false;
  const expected = Buffer.from(`Bearer ${expectedToken}`, 'utf8');
  const actual = Buffer.from(authHeader, 'utf8');
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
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

function summarizeSubSession(v: SubSessionView, includeFullOutput: boolean): Record<string, unknown> {
  return {
    subSessionId: v.id,
    status: v.status,
    title: v.title,
    backendId: v.backendId,
    backendName: v.backendName,
    ...(v.agentId ? { agentId: v.agentId } : {}),
    ...(v.agentName ? { agentName: v.agentName } : {}),
    ...(v.model ? { model: v.model } : {}),
    ...(v.reasoningEffort ? { reasoningEffort: v.reasoningEffort } : {}),
    permission: v.permission,
    ...(v.after?.length ? { after: v.after } : {}),
    ...(v.retryOf ? { retryOf: v.retryOf } : {}),
    createdAt: v.createdAt,
    ...(v.startedAt !== undefined ? { startedAt: v.startedAt } : {}),
    ...(v.endedAt !== undefined ? { endedAt: v.endedAt } : {}),
    ...(v.output !== undefined
      ? includeFullOutput
        ? { output: v.output }
        : {
            outputPreview: v.output.slice(0, 1_500),
            ...(v.output.length > 1_500 ? { hasMoreOutput: true } : {}),
          }
      : {}),
    ...(v.error !== undefined ? { error: v.error } : {}),
  };
}

export class AgentOrchestrationMcpServer {
  readonly token: string;
  private server?: Server;
  private _url?: string;
  private starting?: Promise<string>;

  constructor(private readonly deps: AgentOrchestrationMcpServerDeps) {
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
      // `wait_session` / `start_session({ wait: true })` 可长等 5-30 分钟，禁用 Node 默认 5 分钟请求超时
      server.requestTimeout = 0;
      server.once('error', (err) => {
        this.starting = undefined;
        reject(err);
      });
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (!addr || typeof addr === 'string') {
          server.close();
          this.starting = undefined;
          reject(new Error('Failed to bind AgentOrchestrationMcpServer'));
          return;
        }
        this.server = server;
        this._url = `http://127.0.0.1:${addr.port}/mcp`;
        this.deps.log?.(`AgentOrchestrationMcpServer listening at ${this._url}`);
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
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const urlPath = parsedUrl.pathname;
    if (req.method === 'GET' && urlPath === '/health') {
      sendJson(res, 200, { ok: true, count: this.deps.orchestrator.getState().items.length });
      return;
    }

    if (req.method !== 'POST' || urlPath !== '/mcp') {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }

    const auth = req.headers.authorization;
    if (!isAuthorizedBearer(auth, this.token)) {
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

    const rawHeader = req.headers['x-halo-backend-id'];
    const callerBackendId =
      (typeof rawHeader === 'string' ? rawHeader.trim() : Array.isArray(rawHeader) ? rawHeader[0]?.trim() : '') ||
      parsedUrl.searchParams.get('backend')?.trim() ||
      undefined;

    try {
      if (method === 'initialize') {
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: {
              name: BUILTIN_AGENTS_MCP_NAME,
              version: this.deps.version ?? '1.0.0',
            },
            instructions: BUILTIN_AGENTS_MCP_INSTRUCTIONS,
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
          result: { tools: AGENTS_MCP_TOOLS },
        });
        return;
      }

      if (method === 'tools/call') {
        const toolName = typeof params?.name === 'string' ? params.name : '';
        const toolArgs = (params?.arguments as Record<string, unknown> | undefined) ?? {};
        const abortController = new AbortController();
        const onResClose = () => {
          if (!res.writableEnded) {
            abortController.abort();
          }
        };
        res.once('close', onResClose);
        try {
          const result = await this.callTool(toolName, toolArgs, callerBackendId, abortController.signal);
          sendJson(res, 200, { jsonrpc: '2.0', id, result });
        } finally {
          res.off('close', onResClose);
        }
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

  private async callTool(
    name: string,
    args: Record<string, unknown>,
    callerBackendId?: string,
    signal?: AbortSignal,
  ): Promise<{ readonly content: readonly Record<string, unknown>[]; readonly isError?: boolean }> {
    const prefs = this.deps.getPreferences();
    if (!prefs.enabled) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'Multi-agent sub-session orchestration is currently disabled in Halo settings.' }],
      };
    }
    if (!this.deps.isWorkspaceTrusted()) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'Workspace is untrusted; sub-session orchestration is blocked.' }],
      };
    }

    try {
      switch (name) {
        case 'list_agents': {
          const runtimes = this.deps.getProfiles().map((p) => {
            const available = this.deps.getBackendAvailability?.(p.id);
            const version = this.deps.getBackendVersion?.(p.id);
            const modelState = this.deps.getBackendModels?.(p.id);
            const seenModelIds = new Set<string>();
            const models =
              modelState?.options
                .filter((m) => {
                  const id = m.model.trim();
                  if (!id || seenModelIds.has(id)) return false;
                  seenModelIds.add(id);
                  return true;
                })
                .map((m) => ({
                  id: m.model,
                  name: m.name || m.model,
                  ...(m.provider ? { provider: m.provider } : {}),
                })) ?? [];
            const defaultModel = modelState?.current?.model?.trim() || undefined;
            return {
              id: p.id,
              name: p.name,
              kind: p.kind,
              ...(available !== undefined ? { available } : {}),
              ...(version ? { version } : {}),
              ...(defaultModel ? { defaultModel } : {}),
              ...(models.length > 0 ? { models } : {}),
            };
          });
          const profiles = this.deps.getAgentProfiles().map((a) => ({
            id: a.id,
            name: a.name,
            specialty: a.specialty,
            backendId: a.backendId,
            ...(a.model?.trim() ? { model: a.model.trim() } : {}),
            ...(a.reasoningEffort?.trim() ? { reasoningEffort: a.reasoningEffort.trim() } : {}),
            permissionPreset: a.tools.permissionPreset,
          }));
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify(
                  {
                    runtimes,
                    profiles,
                    orchestration: {
                      permissionPolicy: prefs.permissionPolicy,
                      maxConcurrency: prefs.maxConcurrency,
                    },
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }

        case 'start_session': {
          const prompt = typeof args.prompt === 'string' ? args.prompt : '';
          if (!prompt.trim()) {
            return { isError: true, content: [{ type: 'text', text: 'Missing required argument: prompt' }] };
          }
          const parentCtx = this.deps.resolveParentContext(callerBackendId);
          if (this.deps.orchestrator.isKnownChildSessionId(parentCtx.parentSessionId)) {
            return {
              isError: true,
              content: [{ type: 'text', text: 'Nested sub-session spawning from a child session is not allowed.' }],
            };
          }

          const rawPerm = typeof args.permission === 'string' ? args.permission.trim() : undefined;
          const permission: SubSessionPermissionPreset | undefined =
            rawPerm === 'read-only' || rawPerm === 'workspace-write' || rawPerm === 'danger-full-access'
              ? rawPerm
              : undefined;
          const after = Array.isArray(args.after)
            ? args.after.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            : undefined;
          const retryOf = typeof args.retry_of === 'string' && args.retry_of.trim() ? args.retry_of.trim() : undefined;
          const rawMinutes = typeof args.timeoutMinutes === 'number' && Number.isFinite(args.timeoutMinutes)
            ? Math.max(1, Math.min(120, args.timeoutMinutes))
            : undefined;

          const created = await this.deps.orchestrator.start({
            parentKey: parentCtx.parentKey,
            parentBackendId: parentCtx.parentBackendId,
            ...(parentCtx.parentSessionId ? { parentSessionId: parentCtx.parentSessionId } : {}),
            ...(parentCtx.parentTabKey ? { parentTabKey: parentCtx.parentTabKey } : {}),
            ...(parentCtx.parentPermission ? { parentPermission: parentCtx.parentPermission } : {}),
            projectPath: parentCtx.projectPath,
            ...(typeof args.backendId === 'string' && args.backendId.trim() ? { backendId: args.backendId.trim() } : {}),
            ...(typeof args.agentId === 'string' && args.agentId.trim() ? { agentId: args.agentId.trim() } : {}),
            ...(typeof args.model === 'string' && args.model.trim() ? { model: args.model.trim() } : {}),
            ...(typeof args.reasoningEffort === 'string' && args.reasoningEffort.trim()
              ? { reasoningEffort: args.reasoningEffort.trim() }
              : {}),
            ...(typeof args.title === 'string' && args.title.trim() ? { title: args.title.trim() } : {}),
            prompt,
            ...(permission ? { permission } : {}),
            ...(after && after.length > 0 ? { after } : {}),
            ...(retryOf ? { retryOf } : {}),
            origin: 'agent-mcp',
            wait: args.wait === true,
            ...(signal ? { waitSignal: signal } : {}),
            ...(rawMinutes !== undefined ? { timeoutMs: Math.round(rawMinutes * 60_000) } : {}),
          });

          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify(summarizeSubSession(created, args.wait === true), null, 2),
              },
            ],
          };
        }

        case 'get_session': {
          const parentCtx = this.deps.resolveParentContext(callerBackendId);
          const subId = typeof args.subSessionId === 'string' ? args.subSessionId.trim() : '';
          if (subId) {
            const found = this.deps.orchestrator.get(subId);
            if (!found || found.parentKey !== parentCtx.parentKey) {
              return { isError: true, content: [{ type: 'text', text: `Sub-session not found: ${subId}` }] };
            }
            return {
              content: [{ type: 'text', text: JSON.stringify(summarizeSubSession(found, true), null, 2) }],
            };
          }
          const list = this.deps.orchestrator.list(parentCtx.parentKey).map((v) => summarizeSubSession(v, false));
          return {
            content: [{ type: 'text', text: JSON.stringify({ parentKey: parentCtx.parentKey, sessions: list }, null, 2) }],
          };
        }

        case 'wait_session': {
          const ids = Array.isArray(args.subSessionIds)
            ? args.subSessionIds.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
            : [];
          if (ids.length === 0) {
            return { isError: true, content: [{ type: 'text', text: 'Missing required non-empty array: subSessionIds' }] };
          }
          const parentCtx = this.deps.resolveParentContext(callerBackendId);
          for (const id of ids) {
            const found = this.deps.orchestrator.get(id.trim());
            if (found && found.parentKey !== parentCtx.parentKey) {
              return { isError: true, content: [{ type: 'text', text: `Sub-session not found: ${id.trim()}` }] };
            }
          }
          const mode = args.mode === 'any' ? 'any' : 'all';
          const timeoutSeconds =
            typeof args.timeoutSeconds === 'number' && Number.isFinite(args.timeoutSeconds)
              ? Math.max(1, Math.min(1800, args.timeoutSeconds))
              : 300;
          const result = await this.deps.orchestrator.waitFor(ids, {
            mode,
            timeoutMs: Math.round(timeoutSeconds * 1_000),
            ...(signal ? { signal } : {}),
          });
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify(
                  {
                    timedOut: result.timedOut,
                    sessions: result.sessions
                      .filter((s) => s.parentKey === parentCtx.parentKey)
                      .map((s) => summarizeSubSession(s, true)),
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }

        case 'stop_session': {
          const parentCtx = this.deps.resolveParentContext(callerBackendId);
          const subId = typeof args.subSessionId === 'string' ? args.subSessionId.trim() : '';
          if (!subId) {
            return { isError: true, content: [{ type: 'text', text: 'Missing required argument: subSessionId' }] };
          }
          const found = this.deps.orchestrator.get(subId);
          if (!found || found.parentKey !== parentCtx.parentKey) {
            return { isError: true, content: [{ type: 'text', text: `Sub-session not found: ${subId}` }] };
          }
          const cascade = args.cascade !== false;
          const stoppedIds = this.deps.orchestrator.stop(subId, cascade);
          return {
            content: [{ type: 'text', text: JSON.stringify({ subSessionId: subId, stoppedIds }, null, 2) }],
          };
        }

        default:
          return { isError: true, content: [{ type: 'text', text: `Unknown agents tool: ${name}` }] };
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
