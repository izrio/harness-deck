/**
 * MCP 服务器实时连通性探测与工具目录发现（支持 Streamable HTTP / Legacy SSE / Stdio 三种传输）：
 * - 对接标准 Model Context Protocol JSON-RPC 2.0 握手（`initialize` → `notifications/initialized` → `tools/list`）；
 * - 所有 HTTP / SSE 请求均通过传入的代理感知 `fetchImpl` 发起，兼容 VS Code / WSL2 / Sidecar 代理环境；
 * - 探测完成后自动释放临时会话与子进程，避免残留连接或孤儿进程。
 */
import { spawn } from 'node:child_process';
import type { McpServerConfig, McpServerStatusView, McpToolInfo } from '@harness-deck/shared';
import { describeFetchError, type FetchLike } from '../providers/proxyFetch.ts';
import { spawnSpec, stopRuntime, trackChild } from '../runtime/launch.ts';

const PROTOCOL_VERSION = '2025-03-26';
const DEFAULT_TIMEOUT_MS = 12_000;
const MAX_TOOL_PAGES = 5;
const MAX_TOOLS = 300;
const MAX_DESC_CHARS = 240;
const MAX_STREAM_BUFFER_CHARS = 2 * 1024 * 1024;

interface JsonRpcResponse {
  readonly id?: unknown;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly code?: unknown; readonly message?: unknown };
}

export interface ProbeMcpServerOptions {
  readonly fetchImpl: FetchLike;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

/** 从 MCP `tools/list` 返回的原始工具数组提取精简展示结构。 */
export function parseMcpTools(raw: unknown): McpToolInfo[] {
  if (!Array.isArray(raw)) return [];
  const tools: McpToolInfo[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const name = typeof rec.name === 'string' ? rec.name.trim() : '';
    if (!name) continue;
    const rawDesc = typeof rec.description === 'string' ? rec.description.replace(/\s+/gu, ' ').trim() : '';
    const description = rawDesc
      ? rawDesc.length > MAX_DESC_CHARS
        ? `${rawDesc.slice(0, MAX_DESC_CHARS)}…`
        : rawDesc
      : undefined;
    const inputParams = extractInputParams(rec.inputSchema);
    tools.push({
      name,
      ...(description ? { description } : {}),
      ...(inputParams.length > 0 ? { inputParams } : {}),
    });
    if (tools.length >= MAX_TOOLS) break;
  }
  return tools;
}

function extractInputParams(schema: unknown): string[] {
  if (!schema || typeof schema !== 'object') return [];
  const rec = schema as Record<string, unknown>;
  const props = rec.properties;
  if (!props || typeof props !== 'object') return [];
  const requiredSet = new Set(
    Array.isArray(rec.required) ? rec.required.filter((item): item is string => typeof item === 'string') : [],
  );
  const names = Object.keys(props as Record<string, unknown>).slice(0, 12);
  return names.map((key) => (requiredSet.has(key) ? `${key}*` : key));
}

function parseServerInfo(raw: unknown): { readonly name?: string; readonly version?: string } | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const rec = raw as Record<string, unknown>;
  const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : undefined;
  const version = typeof rec.version === 'string' && rec.version.trim() ? rec.version.trim() : undefined;
  if (!name && !version) return undefined;
  return { ...(name ? { name } : {}), ...(version ? { version } : {}) };
}

function formatRpcError(err: JsonRpcResponse['error']): string {
  const msg = typeof err?.message === 'string' && err.message.trim() ? err.message.trim() : 'MCP RPC error';
  const code = typeof err?.code === 'number' ? ` (${err.code})` : '';
  return `${msg}${code}`;
}

function buildHeaders(
  custom: Readonly<Record<string, string>> | undefined,
  defaults: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  const lowerKeys = new Set<string>();
  if (custom) {
    for (const [k, v] of Object.entries(custom)) {
      const cleanKey = k.trim();
      if (!cleanKey) continue;
      out[cleanKey] = v;
      lowerKeys.add(cleanKey.toLowerCase());
    }
  }
  for (const [k, v] of Object.entries(defaults)) {
    if (!lowerKeys.has(k.toLowerCase())) {
      out[k] = v;
    }
  }
  return out;
}

function findRpcById(payload: unknown, expectedId: number): JsonRpcResponse | undefined {
  if (Array.isArray(payload)) {
    for (const item of payload) {
      const found = findRpcById(item, expectedId);
      if (found) return found;
    }
    return undefined;
  }
  if (!payload || typeof payload !== 'object') return undefined;
  const rec = payload as JsonRpcResponse;
  if (rec.id === expectedId || String(rec.id) === String(expectedId)) {
    return rec;
  }
  return undefined;
}

/** 从 SSE 响应流中读取并提取匹配指定 JSON-RPC id 的消息，命中后立即关闭流。 */
async function readJsonRpcFromSseResponse(res: Response, expectedId: number): Promise<JsonRpcResponse | undefined> {
  const body = res.body;
  if (!body) {
    const text = await res.text();
    return extractJsonRpcFromSseText(text, expectedId);
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let dataLines: string[] = [];

  const flushEvent = (): JsonRpcResponse | undefined => {
    if (dataLines.length === 0) return undefined;
    const raw = dataLines.join('\n').trim();
    dataLines = [];
    if (!raw || raw === '[DONE]') return undefined;
    try {
      const parsed = JSON.parse(raw) as unknown;
      return findRpcById(parsed, expectedId);
    } catch {
      return undefined;
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (value) {
        buffer += decoder.decode(value, { stream: true });
        if (buffer.length > MAX_STREAM_BUFFER_CHARS) {
          throw new Error('SSE stream buffer exceeded limit');
        }
      }
      let nlIdx: number;
      while ((nlIdx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nlIdx).replace(/\r$/u, '');
        buffer = buffer.slice(nlIdx + 1);
        if (line === '') {
          const hit = flushEvent();
          if (hit) return hit;
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (done) {
        if (buffer.startsWith('data:')) {
          dataLines.push(buffer.slice(5).trimStart());
        }
        return flushEvent();
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

export function extractJsonRpcFromSseText(text: string, expectedId: number): JsonRpcResponse | undefined {
  let dataLines: string[] = [];
  const tryFlush = (): JsonRpcResponse | undefined => {
    if (dataLines.length === 0) return undefined;
    const raw = dataLines.join('\n').trim();
    dataLines = [];
    if (!raw || raw === '[DONE]') return undefined;
    try {
      return findRpcById(JSON.parse(raw) as unknown, expectedId);
    } catch {
      return undefined;
    }
  };

  for (const rawLine of text.split(/\r?\n/u)) {
    if (rawLine === '') {
      const hit = tryFlush();
      if (hit) return hit;
    } else if (rawLine.startsWith('data:')) {
      dataLines.push(rawLine.slice(5).trimStart());
    }
  }
  return tryFlush();
}

async function postStreamableHttpRpc(
  url: string,
  bodyObj: Record<string, unknown>,
  expectedId: number | undefined,
  headers: Record<string, string>,
  fetchImpl: FetchLike,
  signal: AbortSignal,
): Promise<{
  readonly status: number;
  readonly sessionId?: string;
  readonly wwwAuthenticate?: string;
  readonly rpc?: JsonRpcResponse;
  readonly textError?: string;
}> {
  const res = await fetchImpl(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(bodyObj),
    signal,
  });
  const sessionId = res.headers.get('mcp-session-id')?.trim() || undefined;
  const wwwAuthenticate = res.headers.get('www-authenticate')?.trim() || undefined;
  if (!res.ok) {
    const snippet = (await res.text().catch(() => '')).replace(/\s+/gu, ' ').trim().slice(0, 180);
    return {
      status: res.status,
      ...(sessionId ? { sessionId } : {}),
      ...(wwwAuthenticate ? { wwwAuthenticate } : {}),
      textError: snippet ? `HTTP ${res.status}: ${snippet}` : `HTTP ${res.status}`,
    };
  }
  if (expectedId === undefined || res.status === 202 || res.status === 204) {
    await res.body?.cancel().catch(() => undefined);
    return { status: res.status, ...(sessionId ? { sessionId } : {}) };
  }
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('text/event-stream')) {
    const rpc = await readJsonRpcFromSseResponse(res, expectedId);
    return { status: res.status, ...(sessionId ? { sessionId } : {}), ...(rpc ? { rpc } : {}) };
  }
  const text = await res.text();
  if (!text.trim()) {
    return { status: res.status, ...(sessionId ? { sessionId } : {}) };
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    const rpc = findRpcById(parsed, expectedId) ?? (parsed && typeof parsed === 'object' ? (parsed as JsonRpcResponse) : undefined);
    return { status: res.status, ...(sessionId ? { sessionId } : {}), ...(rpc ? { rpc } : {}) };
  } catch {
    const sseFallback = extractJsonRpcFromSseText(text, expectedId);
    if (sseFallback) {
      return { status: res.status, ...(sessionId ? { sessionId } : {}), rpc: sseFallback };
    }
    return {
      status: res.status,
      ...(sessionId ? { sessionId } : {}),
      textError: `Invalid JSON response (${text.trim().slice(0, 120)})`,
    };
  }
}

async function probeStreamableHttp(
  server: McpServerConfig,
  fetchImpl: FetchLike,
  timeoutMs: number,
): Promise<Omit<McpServerStatusView, 'checkedAt' | 'latencyMs'>> {
  const url = server.url?.trim();
  if (!url) {
    return { status: 'error', error: 'Missing MCP server URL' };
  }
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Timed out after ${timeoutMs}ms`)), timeoutMs);
  timer.unref?.();

  let sessionId: string | undefined;
  const makeHeaders = (): Record<string, string> =>
    buildHeaders(server.headers, {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
    });

  try {
    // 1. initialize 握手
    const initRes = await postStreamableHttpRpc(
      url,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'halo', version: '1.0.0' },
        },
      },
      1,
      makeHeaders(),
      fetchImpl,
      controller.signal,
    );

    // 部分旧式 SSE 端点被用户配为 http：遇到 405 Method Not Allowed 时自动回退 legacy SSE 探测（沿用剩余超时预算）
    if (initRes.status === 405) {
      clearTimeout(timer);
      const remainingMs = Math.max(1_000, timeoutMs - (Date.now() - startedAt));
      return await probeLegacySse(server, fetchImpl, remainingMs);
    }

    if (initRes.status === 401 && initRes.wwwAuthenticate) {
      return {
        status: 'auth_required',
        authChallenge: initRes.wwwAuthenticate,
        error: initRes.textError || 'HTTP 401: Unauthorized',
      };
    }

    if (initRes.sessionId) sessionId = initRes.sessionId;
    if (initRes.textError) {
      return { status: 'error', error: initRes.textError };
    }
    if (initRes.rpc?.error) {
      return { status: 'error', error: formatRpcError(initRes.rpc.error) };
    }
    if (!initRes.rpc || typeof initRes.rpc.result !== 'object' || initRes.rpc.result === null) {
      return { status: 'error', error: 'Invalid MCP initialize response' };
    }

    const serverInfo = parseServerInfo(initRes.rpc.result.serverInfo);

    // 2. notifications/initialized（忽略不支持或 202/204/405）
    await postStreamableHttpRpc(
      url,
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      undefined,
      makeHeaders(),
      fetchImpl,
      controller.signal,
    ).catch(() => undefined);

    // 3. tools/list（支持分页游标）
    const tools: McpToolInfo[] = [];
    let cursor: string | undefined;
    let reqId = 2;
    for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
      const listRes = await postStreamableHttpRpc(
        url,
        {
          jsonrpc: '2.0',
          id: reqId,
          method: 'tools/list',
          params: cursor ? { cursor } : {},
        },
        reqId,
        makeHeaders(),
        fetchImpl,
        controller.signal,
      );
      reqId += 1;
      if (listRes.textError) {
        return { status: 'error', error: listRes.textError };
      }
      if (listRes.rpc?.error) {
        // 某些服务器不暴露 tools 能力（Method not found -32601），仍视为连接成功但 0 个工具
        if (listRes.rpc.error.code === -32601) break;
        return { status: 'error', error: formatRpcError(listRes.rpc.error) };
      }
      if (!listRes.rpc || typeof listRes.rpc.result !== 'object' || listRes.rpc.result === null) {
        return { status: 'error', error: 'Invalid MCP tools/list response' };
      }
      const pageTools = parseMcpTools(listRes.rpc.result.tools);
      tools.push(...pageTools);
      const nextCursor =
        typeof listRes.rpc?.result?.nextCursor === 'string' && listRes.rpc.result.nextCursor.trim()
          ? listRes.rpc.result.nextCursor.trim()
          : undefined;
      if (!nextCursor || tools.length >= MAX_TOOLS) break;
      cursor = nextCursor;
    }

    return {
      status: 'connected',
      tools: tools.slice(0, MAX_TOOLS),
      ...(serverInfo ? { serverInfo } : {}),
    };
  } catch (err) {
    return { status: 'error', error: describeFetchError(err) };
  } finally {
    clearTimeout(timer);
    if (sessionId) {
      // 尽量通知远端关闭本次探测会话
      void fetchImpl(url, {
        method: 'DELETE',
        headers: buildHeaders(server.headers, { 'Mcp-Session-Id': sessionId }),
        signal: AbortSignal.timeout(2_000),
      }).catch(() => undefined);
    }
  }
}

async function probeLegacySse(
  server: McpServerConfig,
  fetchImpl: FetchLike,
  timeoutMs: number,
): Promise<Omit<McpServerStatusView, 'checkedAt' | 'latencyMs'>> {
  const url = server.url?.trim();
  if (!url) {
    return { status: 'error', error: 'Missing MCP server URL' };
  }
  let baseOrigin: string;
  try {
    const parsedUrl = new URL(url);
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      return { status: 'error', error: `Unsupported MCP URL protocol: ${parsedUrl.protocol}` };
    }
    baseOrigin = parsedUrl.origin;
  } catch {
    return { status: 'error', error: `Invalid MCP server URL: ${url}` };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Timed out after ${timeoutMs}ms`)), timeoutMs);
  timer.unref?.();

  let resolveEndpoint!: (endpoint: string) => void;
  let rejectEndpoint!: (err: Error) => void;
  let endpointSettled = false;
  const endpointPromise = new Promise<string>((resolve, reject) => {
    resolveEndpoint = resolve;
    rejectEndpoint = reject;
  });

  const pendingRpc = new Map<
    number,
    { resolve: (rpc: JsonRpcResponse) => void; reject: (err: Error) => void }
  >();

  const rejectAll = (err: Error): void => {
    if (!endpointSettled) {
      endpointSettled = true;
      rejectEndpoint(err);
    }
    for (const waiter of pendingRpc.values()) {
      waiter.reject(err);
    }
    pendingRpc.clear();
  };

  try {
    const sseRes = await fetchImpl(url, {
      method: 'GET',
      headers: buildHeaders(server.headers, {
        Accept: 'text/event-stream',
        'Cache-Control': 'no-cache',
      }),
      signal: controller.signal,
    });
    if (!sseRes.ok) {
      const snippet = (await sseRes.text().catch(() => '')).replace(/\s+/gu, ' ').trim().slice(0, 180);
      const errText = snippet ? `HTTP ${sseRes.status}: ${snippet}` : `HTTP ${sseRes.status}`;
      if (sseRes.status === 401) {
        const wwwAuth = sseRes.headers.get('www-authenticate')?.trim() || undefined;
        if (wwwAuth) {
          return {
            status: 'auth_required',
            authChallenge: wwwAuth,
            error: errText,
          };
        }
      }
      return { status: 'error', error: errText };
    }
    const body = sseRes.body;
    if (!body) {
      return { status: 'error', error: 'Empty SSE response stream' };
    }

    // 后台读取 SSE 事件流：先拿 endpoint，再接收 JSON-RPC message 响应
    const reader = body.getReader();
    const pumpPromise = (async () => {
      const decoder = new TextDecoder();
      let buffer = '';
      let eventName = 'message';
      let dataLines: string[] = [];

      const flush = () => {
        if (dataLines.length === 0) {
          eventName = 'message';
          return;
        }
        const data = dataLines.join('\n').trim();
        const curEvent = eventName;
        dataLines = [];
        eventName = 'message';
        if (!data) return;

        if (curEvent === 'endpoint' || (!endpointSettled && !data.startsWith('{') && !data.startsWith('['))) {
          if (!endpointSettled) {
            endpointSettled = true;
            try {
              const resolved = new URL(data, url);
              if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
                rejectEndpoint(new Error(`Unsupported SSE endpoint protocol: ${resolved.protocol}`));
              } else if (resolved.origin !== baseOrigin) {
                rejectEndpoint(new Error(`SSE endpoint origin mismatch: ${resolved.origin}`));
              } else {
                resolveEndpoint(resolved.toString());
              }
            } catch {
              rejectEndpoint(new Error(`Invalid SSE endpoint: ${data}`));
            }
          }
          return;
        }
        try {
          const parsed = JSON.parse(data) as unknown;
          for (const [id, waiter] of [...pendingRpc.entries()]) {
            const hit = findRpcById(parsed, id);
            if (hit) {
              pendingRpc.delete(id);
              waiter.resolve(hit);
            }
          }
        } catch {
          // 忽略非 JSON 心跳事件
        }
      };

      try {
        while (true) {
          const { value, done } = await reader.read();
          if (value) {
            buffer += decoder.decode(value, { stream: true });
            if (buffer.length > MAX_STREAM_BUFFER_CHARS) {
              rejectAll(new Error('SSE stream buffer exceeded limit'));
              return;
            }
          }
          let nlIdx: number;
          while ((nlIdx = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, nlIdx).replace(/\r$/u, '');
            buffer = buffer.slice(nlIdx + 1);
            if (line === '') {
              flush();
            } else if (line.startsWith('event:')) {
              eventName = line.slice(6).trim() || 'message';
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trimStart());
            }
          }
          if (done) {
            flush();
            rejectAll(new Error('SSE stream closed before completing MCP handshake'));
            return;
          }
        }
      } catch (err) {
        rejectAll(err instanceof Error ? err : new Error(describeFetchError(err)));
      } finally {
        await reader.cancel().catch(() => undefined);
      }
    })();

    const postEndpoint = await endpointPromise;
    const postHeaders = buildHeaders(server.headers, {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    });

    const callSseRpc = async (id: number, method: string, params: Record<string, unknown>): Promise<JsonRpcResponse> => {
      const responsePromise = new Promise<JsonRpcResponse>((resolve, reject) => {
        pendingRpc.set(id, { resolve, reject });
      });
      // 防止 fetchImpl 尚未返回前 SSE 提前关闭/超时导致未处理的 Promise 拒绝
      responsePromise.catch(() => undefined);
      let res: Response;
      try {
        res = await fetchImpl(postEndpoint, {
          method: 'POST',
          headers: postHeaders,
          body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
          signal: controller.signal,
        });
      } catch (err) {
        pendingRpc.delete(id);
        throw err;
      }
      if (!res.ok) {
        pendingRpc.delete(id);
        const snippet = (await res.text().catch(() => '')).replace(/\s+/gu, ' ').trim().slice(0, 180);
        throw new Error(snippet ? `HTTP ${res.status}: ${snippet}` : `HTTP ${res.status}`);
      }
      // 某些 SSE 服务在 POST 响应里直接返回 JSON；否则等待 SSE 流推送
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (res.status === 200 && ct.includes('application/json')) {
        const text = await res.text().catch(() => '');
        if (text.trim()) {
          try {
            const inline = findRpcById(JSON.parse(text) as unknown, id);
            if (inline) {
              pendingRpc.delete(id);
              return inline;
            }
          } catch {
            // fallback to SSE stream
          }
        }
      } else {
        await res.body?.cancel().catch(() => undefined);
      }
      return await responsePromise;
    };

    const initRpc = await callSseRpc(1, 'initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'halo', version: '1.0.0' },
    });
    if (initRpc.error) {
      return { status: 'error', error: formatRpcError(initRpc.error) };
    }
    const serverInfo = parseServerInfo(initRpc.result?.serverInfo);

    await fetchImpl(postEndpoint, {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      signal: controller.signal,
    })
      .then((r) => r.body?.cancel().catch(() => undefined))
      .catch(() => undefined);

    const tools: McpToolInfo[] = [];
    let cursor: string | undefined;
    let reqId = 2;
    for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
      const listRpc = await callSseRpc(reqId, 'tools/list', cursor ? { cursor } : {});
      reqId += 1;
      if (listRpc.error) {
        if (listRpc.error.code === -32601) break;
        return { status: 'error', error: formatRpcError(listRpc.error) };
      }
      tools.push(...parseMcpTools(listRpc.result?.tools));
      const nextCursor =
        typeof listRpc.result?.nextCursor === 'string' && listRpc.result.nextCursor.trim()
          ? listRpc.result.nextCursor.trim()
          : undefined;
      if (!nextCursor || tools.length >= MAX_TOOLS) break;
      cursor = nextCursor;
    }

    controller.abort();
    void reader.cancel().catch(() => undefined);
    void pumpPromise.catch(() => undefined);

    return {
      status: 'connected',
      tools: tools.slice(0, MAX_TOOLS),
      ...(serverInfo ? { serverInfo } : {}),
    };
  } catch (err) {
    return { status: 'error', error: describeFetchError(err) };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

async function probeStdio(
  server: McpServerConfig,
  options: ProbeMcpServerOptions,
  timeoutMs: number,
): Promise<Omit<McpServerStatusView, 'checkedAt' | 'latencyMs'>> {
  const command = server.command?.trim();
  if (!command) {
    return { status: 'error', error: 'Missing stdio command' };
  }

  const mergedEnv: NodeJS.ProcessEnv = {
    ...(options.env ?? process.env),
    ...(server.env ?? {}),
  };
  const spec = spawnSpec(command, [...(server.args ?? [])], process.platform, mergedEnv);
  const child = spawn(spec.file, spec.args, {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    env: mergedEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: true,
    ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
  trackChild(child);
  // 子进程提前关闭管道时吞掉 stdin 的 EPIPE 错误，避免未捕获 error 事件导致宿主崩溃
  child.stdin?.on('error', () => undefined);

  let stderrBuf = '';
  const pending = new Map<number, { resolve: (rpc: JsonRpcResponse) => void; reject: (err: Error) => void }>();
  let closed = false;

  const failAll = (err: Error): void => {
    if (closed) return;
    closed = true;
    for (const waiter of pending.values()) {
      waiter.reject(err);
    }
    pending.clear();
  };

  const cleanup = (): void => {
    try {
      child.stdin?.end();
    } catch {
      // ignore
    }
    void stopRuntime(child, 800);
  };

  const timer = setTimeout(() => {
    const tail = stderrBuf.trim().slice(-240);
    failAll(new Error(tail ? `Timed out after ${timeoutMs}ms (${tail})` : `Timed out after ${timeoutMs}ms`));
    cleanup();
  }, timeoutMs);
  timer.unref?.();

  child.stderr?.on('data', (chunk: Buffer) => {
    stderrBuf += chunk.toString('utf8');
    if (stderrBuf.length > 4_096) stderrBuf = stderrBuf.slice(-4_096);
  });

  let stdoutBuf = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    stdoutBuf += chunk.toString('utf8');
    if (stdoutBuf.length > MAX_STREAM_BUFFER_CHARS) {
      failAll(new Error('MCP stdio output buffer exceeded limit'));
      cleanup();
      return;
    }
    let nlIdx: number;
    while ((nlIdx = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stdoutBuf.slice(0, nlIdx).trim();
      stdoutBuf = stdoutBuf.slice(nlIdx + 1);
      if (!line || (!line.startsWith('{') && !line.startsWith('['))) continue;
      try {
        const parsed = JSON.parse(line) as unknown;
        for (const [id, waiter] of [...pending.entries()]) {
          const hit = findRpcById(parsed, id);
          if (hit) {
            pending.delete(id);
            waiter.resolve(hit);
          }
        }
      } catch {
        // 忽略非 JSON 日志行
      }
    }
  });

  child.once('error', (err) => {
    failAll(err);
  });
  child.once('exit', (code, signal) => {
    const tail = stderrBuf.trim().slice(-240);
    const reason = signal ? `signal ${signal}` : `exit code ${String(code)}`;
    failAll(new Error(tail ? `Process exited (${reason}): ${tail}` : `Process exited (${reason})`));
  });

  const sendRpc = (id: number, method: string, params: Record<string, unknown>): Promise<JsonRpcResponse> => {
    return new Promise<JsonRpcResponse>((resolve, reject) => {
      if (closed || !child.stdin?.writable) {
        reject(new Error('MCP stdio process is not writable'));
        return;
      }
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  };

  try {
    const initRpc = await sendRpc(1, 'initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'halo', version: '1.0.0' },
    });
    if (initRpc.error) {
      return { status: 'error', error: formatRpcError(initRpc.error) };
    }
    const serverInfo = parseServerInfo(initRpc.result?.serverInfo);

    if (child.stdin?.writable) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    }

    const tools: McpToolInfo[] = [];
    let cursor: string | undefined;
    let reqId = 2;
    for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
      const listRpc = await sendRpc(reqId, 'tools/list', cursor ? { cursor } : {});
      reqId += 1;
      if (listRpc.error) {
        if (listRpc.error.code === -32601) break;
        return { status: 'error', error: formatRpcError(listRpc.error) };
      }
      tools.push(...parseMcpTools(listRpc.result?.tools));
      const nextCursor =
        typeof listRpc.result?.nextCursor === 'string' && listRpc.result.nextCursor.trim()
          ? listRpc.result.nextCursor.trim()
          : undefined;
      if (!nextCursor || tools.length >= MAX_TOOLS) break;
      cursor = nextCursor;
    }
    return {
      status: 'connected',
      tools: tools.slice(0, MAX_TOOLS),
      ...(serverInfo ? { serverInfo } : {}),
    };
  } catch (err) {
    return { status: 'error', error: describeFetchError(err) };
  } finally {
    clearTimeout(timer);
    closed = true;
    cleanup();
  }
}

/** 探测单台 MCP 服务器的连接状态与可用工具列表。 */
export async function probeMcpServer(
  server: McpServerConfig,
  options: ProbeMcpServerOptions,
): Promise<McpServerStatusView> {
  const startedAt = Date.now();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const result =
    server.transport === 'stdio'
      ? await probeStdio(server, options, timeoutMs)
      : server.transport === 'sse'
        ? await probeLegacySse(server, options.fetchImpl, timeoutMs)
        : await probeStreamableHttp(server, options.fetchImpl, timeoutMs);

  return {
    ...result,
    latencyMs: Math.max(0, Date.now() - startedAt),
    checkedAt: Date.now(),
  };
}
