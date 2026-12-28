/**
 * Deterministic, zero-dependency local fake LLM HTTP server for black-box contract tests.
 *
 * Binds to `127.0.0.1:0` and serves scripted FIFO responses across:
 * - OpenAI Chat Completions (`POST /v1/chat/completions`, `POST /chat/completions`)
 * - Anthropic Messages (`POST /v1/messages`, `POST /messages`)
 * - Google Gemini (`POST /v1beta/models/*:generateContent` & `:streamGenerateContent`)
 *
 * Every incoming request is recorded for protocol assertion, and `close()` invokes
 * `server.closeAllConnections?.()` to prevent dangling keep-alive handles.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface RecordedMockRequest {
  readonly method: string;
  readonly path: string;
  readonly rawUrl: string;
  readonly headers: Record<string, string | undefined>;
  readonly body: string;
  readonly json: unknown;
}

export interface MockToolCall {
  readonly id: string;
  readonly name: string;
  readonly argumentsJson: string;
}

export interface MockUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cachedTokens?: number;
  readonly reasoningTokens?: number;
}

export type MockLlmResponse =
  | {
      readonly kind: 'openai-json';
      readonly id?: string;
      readonly model?: string;
      readonly text?: string;
      readonly reasoningContent?: string;
      readonly toolCalls?: readonly MockToolCall[];
      readonly finishReason?: string;
      readonly usage?: MockUsage;
      readonly status?: number;
      readonly headers?: Readonly<Record<string, string>>;
    }
  | {
      readonly kind: 'openai-sse';
      readonly id?: string;
      readonly model?: string;
      readonly textChunks?: readonly string[];
      readonly reasoningChunks?: readonly string[];
      readonly toolCalls?: readonly MockToolCall[];
      readonly finishReason?: string;
      readonly usage?: MockUsage;
      readonly midStreamError?: string;
      readonly omitDone?: boolean;
      readonly status?: number;
      readonly headers?: Readonly<Record<string, string>>;
    }
  | {
      readonly kind: 'anthropic-json';
      readonly id?: string;
      readonly model?: string;
      readonly text?: string;
      readonly thinking?: string;
      readonly toolUses?: readonly MockToolCall[];
      readonly stopReason?: string;
      readonly usage?: MockUsage;
      readonly status?: number;
      readonly headers?: Readonly<Record<string, string>>;
    }
  | {
      readonly kind: 'anthropic-sse';
      readonly id?: string;
      readonly model?: string;
      readonly textChunks?: readonly string[];
      readonly thinkingChunks?: readonly string[];
      readonly toolUses?: readonly MockToolCall[];
      readonly stopReason?: string;
      readonly usage?: MockUsage;
      readonly midStreamError?: string;
      readonly omitMessageStop?: boolean;
      readonly status?: number;
      readonly headers?: Readonly<Record<string, string>>;
    }
  | {
      readonly kind: 'gemini-json';
      readonly text?: string;
      readonly functionCalls?: readonly MockToolCall[];
      readonly finishReason?: string;
      readonly usage?: MockUsage;
      readonly status?: number;
      readonly headers?: Readonly<Record<string, string>>;
    }
  | {
      readonly kind: 'gemini-sse';
      readonly textChunks?: readonly string[];
      readonly functionCalls?: readonly MockToolCall[];
      readonly finishReason?: string;
      readonly usage?: MockUsage;
      readonly midStreamError?: string;
      readonly status?: number;
      readonly headers?: Readonly<Record<string, string>>;
    }
  | {
      readonly kind: 'error';
      readonly status: number;
      readonly message?: string;
      readonly errorType?: string;
      readonly retryAfter?: string;
      readonly body?: string;
      readonly headers?: Readonly<Record<string, string>>;
    }
  | {
      readonly kind: 'raw';
      readonly status: number;
      readonly headers?: Readonly<Record<string, string>>;
      readonly chunks: readonly string[];
    };

export interface MockLlmServerHandle {
  readonly origin: string;
  readonly port: number;
  readonly requests: RecordedMockRequest[];
  readonly enqueue: (...responses: MockLlmResponse[]) => void;
  readonly reset: () => void;
  readonly close: () => Promise<void>;
}

const SSE_HEADERS: Readonly<Record<string, string>> = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache',
  connection: 'close',
};

async function readRequestBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function flattenHeaders(headers: IncomingMessage['headers']): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === 'string') {
      out[key.toLowerCase()] = value;
    } else if (Array.isArray(value)) {
      out[key.toLowerCase()] = value.join(', ');
    }
  }
  return out;
}

function safeParseJson(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

function parseJsonObjectOrEmpty(raw: string): Record<string, unknown> {
  const parsed = safeParseJson(raw);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

function writeJsonResponse(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(body, 'utf8')),
    connection: 'close',
    ...extraHeaders,
  });
  res.end(body);
}

function detectEndpointKind(
  method: string,
  pathname: string,
): 'openai' | 'anthropic' | 'gemini-sync' | 'gemini-stream' | undefined {
  if (method !== 'POST') return undefined;
  if (pathname === '/v1/chat/completions' || pathname === '/chat/completions') return 'openai';
  if (pathname === '/v1/messages' || pathname === '/messages') return 'anthropic';
  if (/^\/v1beta\/models\/[^/:]+:streamGenerateContent$/u.test(pathname)) return 'gemini-stream';
  if (/^\/v1beta\/models\/[^/:]+:generateContent$/u.test(pathname)) return 'gemini-sync';
  return undefined;
}

function writeOpenAiJson(
  res: ServerResponse,
  spec: Extract<MockLlmResponse, { kind: 'openai-json' }>,
): void {
  const message: Record<string, unknown> = {
    role: 'assistant',
    content: spec.text ?? null,
  };
  if (spec.reasoningContent !== undefined) {
    message.reasoning_content = spec.reasoningContent;
  }
  if (spec.toolCalls && spec.toolCalls.length > 0) {
    message.tool_calls = spec.toolCalls.map((tc) => ({
      id: tc.id,
      type: 'function',
      function: { name: tc.name, arguments: tc.argumentsJson },
    }));
  }
  const usage = spec.usage
    ? {
        prompt_tokens: spec.usage.promptTokens,
        completion_tokens: spec.usage.completionTokens,
        total_tokens: spec.usage.promptTokens + spec.usage.completionTokens,
        ...(spec.usage.cachedTokens !== undefined
          ? { prompt_tokens_details: { cached_tokens: spec.usage.cachedTokens } }
          : {}),
        ...(spec.usage.reasoningTokens !== undefined
          ? { completion_tokens_details: { reasoning_tokens: spec.usage.reasoningTokens } }
          : {}),
      }
    : undefined;
  writeJsonResponse(
    res,
    spec.status ?? 200,
    {
      id: spec.id ?? 'chatcmpl-mock-1',
      object: 'chat.completion',
      created: 1_700_000_000,
      model: spec.model ?? 'gpt-4o-mini',
      choices: [
        {
          index: 0,
          message,
          finish_reason: spec.finishReason ?? (spec.toolCalls?.length ? 'tool_calls' : 'stop'),
        },
      ],
      ...(usage ? { usage } : {}),
    },
    spec.headers,
  );
}

function writeOpenAiSse(
  res: ServerResponse,
  spec: Extract<MockLlmResponse, { kind: 'openai-sse' }>,
): void {
  const id = spec.id ?? 'chatcmpl-mock-stream-1';
  const model = spec.model ?? 'gpt-4o-mini';
  res.writeHead(spec.status ?? 200, { ...SSE_HEADERS, ...spec.headers });

  const emitChunk = (delta: Record<string, unknown>, finishReason: string | null = null) => {
    res.write(
      `data: ${JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        created: 1_700_000_000,
        model,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      })}\n\n`,
    );
  };

  emitChunk({ role: 'assistant' });

  for (const chunk of spec.reasoningChunks ?? []) {
    emitChunk({ reasoning_content: chunk });
  }
  for (const chunk of spec.textChunks ?? []) {
    emitChunk({ content: chunk });
  }
  if (spec.toolCalls && spec.toolCalls.length > 0) {
    spec.toolCalls.forEach((tc, index) => {
      emitChunk({
        tool_calls: [
          {
            index,
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: tc.argumentsJson },
          },
        ],
      });
    });
  }

  if (spec.midStreamError) {
    res.write(
      `data: ${JSON.stringify({
        error: { message: spec.midStreamError, type: 'server_error' },
      })}\n\n`,
    );
    res.end();
    return;
  }

  emitChunk({}, spec.finishReason ?? (spec.toolCalls?.length ? 'tool_calls' : 'stop'));

  if (spec.usage) {
    res.write(
      `data: ${JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        created: 1_700_000_000,
        model,
        choices: [],
        usage: {
          prompt_tokens: spec.usage.promptTokens,
          completion_tokens: spec.usage.completionTokens,
          total_tokens: spec.usage.promptTokens + spec.usage.completionTokens,
          ...(spec.usage.cachedTokens !== undefined
            ? { prompt_tokens_details: { cached_tokens: spec.usage.cachedTokens } }
            : {}),
          ...(spec.usage.reasoningTokens !== undefined
            ? { completion_tokens_details: { reasoning_tokens: spec.usage.reasoningTokens } }
            : {}),
        },
      })}\n\n`,
    );
  }

  if (!spec.omitDone) {
    res.write('data: [DONE]\n\n');
  }
  res.end();
}

function writeAnthropicJson(
  res: ServerResponse,
  spec: Extract<MockLlmResponse, { kind: 'anthropic-json' }>,
): void {
  const content: Array<Record<string, unknown>> = [];
  if (spec.thinking !== undefined) {
    content.push({ type: 'thinking', thinking: spec.thinking });
  }
  if (spec.text !== undefined) {
    content.push({ type: 'text', text: spec.text });
  }
  for (const tc of spec.toolUses ?? []) {
    content.push({
      type: 'tool_use',
      id: tc.id,
      name: tc.name,
      input: parseJsonObjectOrEmpty(tc.argumentsJson),
    });
  }
  writeJsonResponse(
    res,
    spec.status ?? 200,
    {
      id: spec.id ?? 'msg_mock_1',
      type: 'message',
      role: 'assistant',
      model: spec.model ?? 'claude-sonnet-4-20250514',
      content,
      stop_reason: spec.stopReason ?? (spec.toolUses?.length ? 'tool_use' : 'end_turn'),
      stop_sequence: null,
      usage: {
        input_tokens: spec.usage?.promptTokens ?? 10,
        output_tokens: spec.usage?.completionTokens ?? 5,
        ...(spec.usage?.cachedTokens !== undefined
          ? { cache_read_input_tokens: spec.usage.cachedTokens }
          : {}),
      },
    },
    spec.headers,
  );
}

function writeAnthropicSse(
  res: ServerResponse,
  spec: Extract<MockLlmResponse, { kind: 'anthropic-sse' }>,
): void {
  const id = spec.id ?? 'msg_mock_stream_1';
  const model = spec.model ?? 'claude-sonnet-4-20250514';
  res.writeHead(spec.status ?? 200, { ...SSE_HEADERS, ...spec.headers });

  const emit = (event: string, data: Record<string, unknown>) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  emit('message_start', {
    type: 'message_start',
    message: {
      id,
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: {
        input_tokens: spec.usage?.promptTokens ?? 10,
        output_tokens: 0,
        ...(spec.usage?.cachedTokens !== undefined
          ? { cache_read_input_tokens: spec.usage.cachedTokens }
          : {}),
      },
    },
  });

  let blockIndex = 0;

  if (spec.thinkingChunks && spec.thinkingChunks.length > 0) {
    emit('content_block_start', {
      type: 'content_block_start',
      index: blockIndex,
      content_block: { type: 'thinking', thinking: '' },
    });
    for (const chunk of spec.thinkingChunks) {
      emit('content_block_delta', {
        type: 'content_block_delta',
        index: blockIndex,
        delta: { type: 'thinking_delta', thinking: chunk },
      });
    }
    emit('content_block_stop', { type: 'content_block_stop', index: blockIndex });
    blockIndex += 1;
  }

  if (spec.textChunks && spec.textChunks.length > 0) {
    emit('content_block_start', {
      type: 'content_block_start',
      index: blockIndex,
      content_block: { type: 'text', text: '' },
    });
    for (const chunk of spec.textChunks) {
      emit('content_block_delta', {
        type: 'content_block_delta',
        index: blockIndex,
        delta: { type: 'text_delta', text: chunk },
      });
    }
    emit('content_block_stop', { type: 'content_block_stop', index: blockIndex });
    blockIndex += 1;
  }

  for (const tc of spec.toolUses ?? []) {
    emit('content_block_start', {
      type: 'content_block_start',
      index: blockIndex,
      content_block: { type: 'tool_use', id: tc.id, name: tc.name, input: {} },
    });
    emit('content_block_delta', {
      type: 'content_block_delta',
      index: blockIndex,
      delta: { type: 'input_json_delta', partial_json: tc.argumentsJson },
    });
    emit('content_block_stop', { type: 'content_block_stop', index: blockIndex });
    blockIndex += 1;
  }

  if (spec.midStreamError) {
    emit('error', {
      type: 'error',
      error: { type: 'api_error', message: spec.midStreamError },
    });
    res.end();
    return;
  }

  emit('message_delta', {
    type: 'message_delta',
    delta: {
      stop_reason: spec.stopReason ?? (spec.toolUses?.length ? 'tool_use' : 'end_turn'),
      stop_sequence: null,
    },
    usage: { output_tokens: spec.usage?.completionTokens ?? 5 },
  });

  if (!spec.omitMessageStop) {
    emit('message_stop', { type: 'message_stop' });
  }
  res.end();
}

function buildGeminiUsage(usage: MockUsage | undefined): Record<string, number> | undefined {
  if (!usage) return undefined;
  return {
    promptTokenCount: usage.promptTokens,
    candidatesTokenCount: usage.completionTokens,
    totalTokenCount: usage.promptTokens + usage.completionTokens,
    ...(usage.cachedTokens !== undefined ? { cachedContentTokenCount: usage.cachedTokens } : {}),
    ...(usage.reasoningTokens !== undefined ? { thoughtsTokenCount: usage.reasoningTokens } : {}),
  };
}

function writeGeminiJson(
  res: ServerResponse,
  spec: Extract<MockLlmResponse, { kind: 'gemini-json' }>,
): void {
  const parts: Array<Record<string, unknown>> = [];
  if (spec.text !== undefined) {
    parts.push({ text: spec.text });
  }
  for (const fc of spec.functionCalls ?? []) {
    parts.push({
      functionCall: {
        name: fc.name,
        args: parseJsonObjectOrEmpty(fc.argumentsJson),
      },
    });
  }
  const usageMetadata = buildGeminiUsage(spec.usage);
  writeJsonResponse(
    res,
    spec.status ?? 200,
    {
      candidates: [
        {
          content: { role: 'model', parts },
          finishReason: spec.finishReason ?? 'STOP',
        },
      ],
      ...(usageMetadata ? { usageMetadata } : {}),
    },
    spec.headers,
  );
}

function writeGeminiSse(
  res: ServerResponse,
  spec: Extract<MockLlmResponse, { kind: 'gemini-sse' }>,
): void {
  res.writeHead(spec.status ?? 200, { ...SSE_HEADERS, ...spec.headers });

  for (const chunk of spec.textChunks ?? []) {
    res.write(
      `data: ${JSON.stringify({
        candidates: [{ content: { role: 'model', parts: [{ text: chunk }] } }],
      })}\n\n`,
    );
  }

  for (const fc of spec.functionCalls ?? []) {
    res.write(
      `data: ${JSON.stringify({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    name: fc.name,
                    args: parseJsonObjectOrEmpty(fc.argumentsJson),
                  },
                },
              ],
            },
          },
        ],
      })}\n\n`,
    );
  }

  if (spec.midStreamError) {
    res.write(
      `data: ${JSON.stringify({
        error: { code: 500, message: spec.midStreamError, status: 'INTERNAL' },
      })}\n\n`,
    );
    res.end();
    return;
  }

  const usageMetadata = buildGeminiUsage(spec.usage);
  res.write(
    `data: ${JSON.stringify({
      candidates: [{ content: { role: 'model', parts: [] }, finishReason: spec.finishReason ?? 'STOP' }],
      ...(usageMetadata ? { usageMetadata } : {}),
    })}\n\n`,
  );
  res.end();
}

export async function startMockLlmServer(): Promise<MockLlmServerHandle> {
  const queue: MockLlmResponse[] = [];
  const requests: RecordedMockRequest[] = [];

  const server: Server = createServer((req, res) => {
    void (async () => {
      const rawUrl = req.url ?? '/';
      const parsedUrl = new URL(rawUrl, 'http://127.0.0.1');
      const method = (req.method ?? 'GET').toUpperCase();
      const body = await readRequestBody(req);

      requests.push({
        method,
        path: parsedUrl.pathname,
        rawUrl,
        headers: flattenHeaders(req.headers),
        body,
        json: safeParseJson(body),
      });

      const endpoint = detectEndpointKind(method, parsedUrl.pathname);
      if (!endpoint) {
        writeJsonResponse(res, 404, {
          error: { message: `MockLlmServer: unsupported endpoint ${method} ${parsedUrl.pathname}` },
        });
        return;
      }

      const next = queue.shift();
      if (!next) {
        writeJsonResponse(res, 500, {
          error: { message: `MockLlmServer: response queue exhausted for ${method} ${parsedUrl.pathname}` },
        });
        return;
      }

      switch (next.kind) {
        case 'openai-json':
          writeOpenAiJson(res, next);
          return;
        case 'openai-sse':
          writeOpenAiSse(res, next);
          return;
        case 'anthropic-json':
          writeAnthropicJson(res, next);
          return;
        case 'anthropic-sse':
          writeAnthropicSse(res, next);
          return;
        case 'gemini-json':
          writeGeminiJson(res, next);
          return;
        case 'gemini-sse':
          writeGeminiSse(res, next);
          return;
        case 'error': {
          const headers: Record<string, string> = {
            ...(next.retryAfter ? { 'retry-after': next.retryAfter } : {}),
            ...next.headers,
          };
          if (next.body !== undefined) {
            res.writeHead(next.status, {
              'content-type': 'application/json; charset=utf-8',
              connection: 'close',
              ...headers,
            });
            res.end(next.body);
            return;
          }
          writeJsonResponse(
            res,
            next.status,
            {
              error: {
                message: next.message ?? `Scripted error ${next.status}`,
                type: next.errorType ?? (next.status === 429 ? 'rate_limit_error' : 'api_error'),
              },
            },
            headers,
          );
          return;
        }
        case 'raw': {
          res.writeHead(next.status, { connection: 'close', ...next.headers });
          for (const chunk of next.chunks) {
            res.write(chunk);
          }
          res.end();
          return;
        }
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const port = addr.port;
  let closed = false;

  return {
    origin: `http://127.0.0.1:${port}`,
    port,
    requests,
    enqueue: (...responses: MockLlmResponse[]) => {
      queue.push(...responses);
    },
    reset: () => {
      queue.length = 0;
      requests.length = 0;
    },
    close: async () => {
      if (closed) return;
      closed = true;
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}
