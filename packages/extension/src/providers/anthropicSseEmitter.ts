/**
 * Anthropic Messages SSE 事件发射状态机及 OpenAI Chat Completions / Responses API 流式管道。
 */
import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import {
  extractOpenAiErrorMessage,
  extractReasoningText,
  extractTextFromBlocks,
  mapFinishReason,
} from './openaiRequestConverter.ts';

export interface StreamPipeSummary {
  readonly chunkCount: number;
  readonly hasOutput: boolean;
  readonly finishReason: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly streamError?: string;
  readonly headersSent: boolean;
}

type ActiveBlock =
  | { readonly kind: 'thinking'; readonly blockIndex: number }
  | { readonly kind: 'text'; readonly blockIndex: number }
  | { readonly kind: 'tool_use'; readonly blockIndex: number; readonly toolKey: string };

interface ToolStreamState {
  blockIndex?: number;
  id: string;
  name: string;
  bufferedArgs: string[];
  emittedStart: boolean;
  emittedAnyArgs: boolean;
  closed: boolean;
}

const SSE_RESPONSE_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
} as const;

export function writeSseEvent(res: ServerResponse, event: string, data: unknown): void {
  if (res.destroyed || res.writableEnded) return;
  if (!res.headersSent) {
    res.writeHead(200, SSE_RESPONSE_HEADERS);
  }
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/**
 * 将已转换好的非流式 Anthropic Message JSON 响应以 Anthropic SSE 事件流写入响应，
 * 用于兼容在 `stream: true` 时仍直接返回 JSON 的 OpenAI 上游服务商。
 */
export function writeAnthropicResponseAsSse(res: ServerResponse, anthropicResp: Record<string, unknown>): void {
  const id = typeof anthropicResp.id === 'string' ? anthropicResp.id : `msg_${randomUUID().replace(/-/gu, '')}`;
  const model = typeof anthropicResp.model === 'string' ? anthropicResp.model : '';
  const stopReason = typeof anthropicResp.stop_reason === 'string' ? anthropicResp.stop_reason : 'end_turn';
  const usage =
    anthropicResp.usage && typeof anthropicResp.usage === 'object'
      ? (anthropicResp.usage as Record<string, unknown>)
      : {};
  const inputTokens = typeof usage.input_tokens === 'number' ? usage.input_tokens : 0;
  const outputTokens = typeof usage.output_tokens === 'number' ? usage.output_tokens : 0;

  writeSseEvent(res, 'message_start', {
    type: 'message_start',
    message: {
      id,
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: inputTokens, output_tokens: 0 },
    },
  });

  const blocks = Array.isArray(anthropicResp.content) ? anthropicResp.content : [];
  for (let i = 0; i < blocks.length; i++) {
    const raw = blocks[i];
    if (!raw || typeof raw !== 'object') continue;
    const block = raw as Record<string, unknown>;
    if (block.type === 'thinking') {
      const thinking = typeof block.thinking === 'string' ? block.thinking : '';
      const signature = typeof block.signature === 'string' ? block.signature : 'hd-gateway';
      writeSseEvent(res, 'content_block_start', {
        type: 'content_block_start',
        index: i,
        content_block: { type: 'thinking', thinking: '' },
      });
      if (thinking) {
        writeSseEvent(res, 'content_block_delta', {
          type: 'content_block_delta',
          index: i,
          delta: { type: 'thinking_delta', thinking },
        });
      }
      writeSseEvent(res, 'content_block_delta', {
        type: 'content_block_delta',
        index: i,
        delta: { type: 'signature_delta', signature },
      });
      writeSseEvent(res, 'content_block_stop', { type: 'content_block_stop', index: i });
    } else if (block.type === 'tool_use') {
      const tcId = typeof block.id === 'string' ? block.id : `toolu_${i}`;
      const tcName = typeof block.name === 'string' ? block.name : '';
      const partialJson = JSON.stringify(block.input ?? {});
      writeSseEvent(res, 'content_block_start', {
        type: 'content_block_start',
        index: i,
        content_block: { type: 'tool_use', id: tcId, name: tcName, input: {} },
      });
      writeSseEvent(res, 'content_block_delta', {
        type: 'content_block_delta',
        index: i,
        delta: { type: 'input_json_delta', partial_json: partialJson },
      });
      writeSseEvent(res, 'content_block_stop', { type: 'content_block_stop', index: i });
    } else if (block.type === 'text') {
      const text = typeof block.text === 'string' ? block.text : '';
      writeSseEvent(res, 'content_block_start', {
        type: 'content_block_start',
        index: i,
        content_block: { type: 'text', text: '' },
      });
      if (text) {
        writeSseEvent(res, 'content_block_delta', {
          type: 'content_block_delta',
          index: i,
          delta: { type: 'text_delta', text },
        });
      }
      writeSseEvent(res, 'content_block_stop', { type: 'content_block_stop', index: i });
    }
  }

  writeSseEvent(res, 'message_delta', {
    type: 'message_delta',
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: { input_tokens: inputTokens, output_tokens: outputTokens },
  });
  writeSseEvent(res, 'message_stop', { type: 'message_stop' });
}

/**
 * 判断纯文本响应体是否实际为 SSE 事件流（兼容首行含 `: comment`、`event:`、`id:`、`retry:` 的服务商，如 OpenRouter）。
 */
export function looksLikeSsePayload(rawText: string): boolean {
  const trimmed = rawText.trimStart();
  if (!trimmed) return false;
  if (trimmed.startsWith('data:')) return true;
  return /^(?:(?::|event:|id:|retry:)[^\n]*\r?\n)+\s*data:/u.test(trimmed);
}

/**
 * 封装 Anthropic Messages SSE 事件流状态机（支持延迟写头、thinking/text/tool_use 块生命周期与缓冲冲刷）。
 */
export class AnthropicSseEmitter {
  private messageStarted = false;
  private messageId = `msg_${randomUUID().replace(/-/gu, '')}`;
  private messageModel: string;
  private nextBlockIndex = 0;
  private activeBlock: ActiveBlock | undefined;
  private anyBlockOpened = false;
  hasRealOutput = false;
  sawToolCall = false;
  finishReason = '';
  inputTokens = 0;
  outputTokens = 0;
  chunkCount = 0;
  streamError: string | undefined;

  private readonly toolStates = new Map<string, ToolStreamState>();
  readonly toolOrder: string[] = [];
  lastToolKey: string | undefined;

  constructor(
    private readonly res: ServerResponse,
    fallbackModel: string,
  ) {
    this.messageModel = fallbackModel;
  }

  updateMeta(chunkId?: unknown, chunkModel?: unknown): void {
    if (!this.messageStarted) {
      if (typeof chunkId === 'string' && chunkId) this.messageId = chunkId;
      if (typeof chunkModel === 'string' && chunkModel) this.messageModel = chunkModel;
    }
  }

  ensureMessageStart(chunkId?: unknown, chunkModel?: unknown): void {
    this.updateMeta(chunkId, chunkModel);
    if (this.messageStarted) return;
    this.messageStarted = true;
    writeSseEvent(this.res, 'message_start', {
      type: 'message_start',
      message: {
        id: this.messageId,
        type: 'message',
        role: 'assistant',
        model: this.messageModel,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: this.inputTokens,
          output_tokens: 0,
        },
      },
    });
  }

  closeActiveBlock(): void {
    if (!this.activeBlock) return;
    if (this.activeBlock.kind === 'thinking') {
      writeSseEvent(this.res, 'content_block_delta', {
        type: 'content_block_delta',
        index: this.activeBlock.blockIndex,
        delta: { type: 'signature_delta', signature: 'hd-gateway' },
      });
    } else if (this.activeBlock.kind === 'tool_use') {
      const state = this.toolStates.get(this.activeBlock.toolKey);
      if (state) {
        if (!state.emittedAnyArgs) {
          writeSseEvent(this.res, 'content_block_delta', {
            type: 'content_block_delta',
            index: this.activeBlock.blockIndex,
            delta: { type: 'input_json_delta', partial_json: '{}' },
          });
          state.emittedAnyArgs = true;
        }
        state.closed = true;
      }
    }
    writeSseEvent(this.res, 'content_block_stop', {
      type: 'content_block_stop',
      index: this.activeBlock.blockIndex,
    });
    this.activeBlock = undefined;
  }

  openThinkingBlock(): number {
    this.ensureMessageStart();
    if (this.activeBlock?.kind === 'thinking') return this.activeBlock.blockIndex;
    this.closeActiveBlock();
    const blockIndex = this.nextBlockIndex++;
    this.anyBlockOpened = true;
    this.activeBlock = { kind: 'thinking', blockIndex };
    writeSseEvent(this.res, 'content_block_start', {
      type: 'content_block_start',
      index: blockIndex,
      content_block: { type: 'thinking', thinking: '' },
    });
    return blockIndex;
  }

  openTextBlock(): number {
    this.ensureMessageStart();
    if (this.activeBlock?.kind === 'text') return this.activeBlock.blockIndex;
    this.closeActiveBlock();
    const blockIndex = this.nextBlockIndex++;
    this.anyBlockOpened = true;
    this.activeBlock = { kind: 'text', blockIndex };
    writeSseEvent(this.res, 'content_block_start', {
      type: 'content_block_start',
      index: blockIndex,
      content_block: { type: 'text', text: '' },
    });
    return blockIndex;
  }

  emitThinkingDelta(text: string): void {
    if (!text) return;
    this.hasRealOutput = true;
    const idx = this.openThinkingBlock();
    writeSseEvent(this.res, 'content_block_delta', {
      type: 'content_block_delta',
      index: idx,
      delta: { type: 'thinking_delta', thinking: text },
    });
  }

  emitTextDelta(text: string): void {
    if (!text) return;
    this.hasRealOutput = true;
    const idx = this.openTextBlock();
    writeSseEvent(this.res, 'content_block_delta', {
      type: 'content_block_delta',
      index: idx,
      delta: { type: 'text_delta', text },
    });
  }

  getToolState(key: string): ToolStreamState | undefined {
    return this.toolStates.get(key);
  }

  closeToolIfActive(key: string): void {
    if (this.activeBlock?.kind === 'tool_use' && this.activeBlock.toolKey === key) {
      this.closeActiveBlock();
    }
  }

  private activateToolState(key: string, state: ToolStreamState): void {
    if (state.emittedStart || state.closed) return;
    this.ensureMessageStart();
    this.closeActiveBlock();
    const blockIndex = this.nextBlockIndex++;
    state.blockIndex = blockIndex;
    state.emittedStart = true;
    this.anyBlockOpened = true;
    this.hasRealOutput = true;
    this.sawToolCall = true;
    this.activeBlock = { kind: 'tool_use', blockIndex, toolKey: key };
    writeSseEvent(this.res, 'content_block_start', {
      type: 'content_block_start',
      index: blockIndex,
      content_block: { type: 'tool_use', id: state.id, name: state.name, input: {} },
    });
    if (state.bufferedArgs.length > 0) {
      const joined = state.bufferedArgs.join('');
      state.bufferedArgs.length = 0;
      if (joined.length > 0) {
        state.emittedAnyArgs = true;
        writeSseEvent(this.res, 'content_block_delta', {
          type: 'content_block_delta',
          index: blockIndex,
          delta: { type: 'input_json_delta', partial_json: joined },
        });
      }
    }
  }

  recordToolDelta(params: {
    readonly key: string;
    readonly id?: string;
    readonly name?: string;
    readonly argsChunk?: string;
  }): void {
    const { key, id, name, argsChunk } = params;
    let state = this.toolStates.get(key);
    const isNewOnSameKey = Boolean(state && id && state.id !== id);
    if (!state || isNewOnSameKey) {
      const effectiveKey = isNewOnSameKey ? `${key}:${id}` : key;
      state = {
        id: id ?? `toolu_${this.toolOrder.length}_${randomUUID().slice(0, 6)}`,
        name: name ?? '',
        bufferedArgs: [],
        emittedStart: false,
        emittedAnyArgs: false,
        closed: false,
      };
      this.toolStates.set(effectiveKey, state);
      this.toolOrder.push(effectiveKey);
      this.lastToolKey = effectiveKey;
      this.sawToolCall = true;
      this.hasRealOutput = true;
      if (argsChunk) state.bufferedArgs.push(argsChunk);
      // 仅当当前没有其他未关闭的工具块且已拿到工具名时立即实时流式输出，否则暂存待活跃块关闭后顺序冲刷
      const anotherToolActive = this.activeBlock?.kind === 'tool_use' && this.activeBlock.toolKey !== effectiveKey;
      if (!anotherToolActive && state.name) {
        this.activateToolState(effectiveKey, state);
      }
      return;
    }

    this.lastToolKey = key;
    this.sawToolCall = true;
    this.hasRealOutput = true;
    if (id && !state.emittedStart) state.id = id;
    if (name && !state.name) state.name = name;

    if (
      state.emittedStart &&
      !state.closed &&
      this.activeBlock?.kind === 'tool_use' &&
      this.activeBlock.toolKey === key
    ) {
      if (argsChunk) {
        state.emittedAnyArgs = true;
        writeSseEvent(this.res, 'content_block_delta', {
          type: 'content_block_delta',
          index: state.blockIndex!,
          delta: { type: 'input_json_delta', partial_json: argsChunk },
        });
      }
    } else if (!state.closed) {
      if (argsChunk) state.bufferedArgs.push(argsChunk);
      const anotherToolActive = this.activeBlock?.kind === 'tool_use' && this.activeBlock.toolKey !== key;
      if (!anotherToolActive && !state.emittedStart && state.name) {
        this.activateToolState(key, state);
      }
    }
  }

  flushPendingToolCalls(): void {
    this.closeActiveBlock();
    for (const key of this.toolOrder) {
      const state = this.toolStates.get(key);
      if (!state || state.closed) continue;
      if (!state.emittedStart) {
        this.activateToolState(key, state);
      }
      this.closeActiveBlock();
    }
  }

  getSummary(): StreamPipeSummary {
    return {
      chunkCount: this.chunkCount,
      hasOutput: this.hasRealOutput,
      finishReason: this.finishReason,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      ...(this.streamError ? { streamError: this.streamError } : {}),
      headersSent: this.res.headersSent,
    };
  }

  finalize(): StreamPipeSummary {
    if (this.res.destroyed || this.res.writableEnded) return this.getSummary();

    // 若在提交 HTTP 200 SSE 响应头前就出错或未收到任何有效输出与结束原因，
    // 留给上层代理以标准 HTTP 502 JSON 错误返回，避免向 Claude Code 发送空 SSE 导致 [ede_diagnostic]
    if (this.streamError && !this.res.headersSent) {
      return this.getSummary();
    }
    if (!this.hasRealOutput && !this.finishReason && !this.res.headersSent) {
      return this.getSummary();
    }

    if (this.streamError && this.res.headersSent) {
      this.flushPendingToolCalls();
      writeSseEvent(this.res, 'error', {
        type: 'error',
        error: { type: 'api_error', message: this.streamError },
      });
      if (this.messageStarted) {
        writeSseEvent(this.res, 'message_stop', { type: 'message_stop' });
      }
      return this.getSummary();
    }

    this.ensureMessageStart();
    this.flushPendingToolCalls();
    if (!this.anyBlockOpened) {
      this.openTextBlock();
      this.closeActiveBlock();
    }

    writeSseEvent(this.res, 'message_delta', {
      type: 'message_delta',
      delta: {
        stop_reason: mapFinishReason(this.finishReason, this.sawToolCall),
        stop_sequence: null,
      },
      usage: {
        input_tokens: this.inputTokens,
        output_tokens: this.outputTokens,
      },
    });
    writeSseEvent(this.res, 'message_stop', { type: 'message_stop' });
    return this.getSummary();
  }
}

function processResponsesApiEvent(
  emitter: AnthropicSseEmitter,
  chunk: Record<string, unknown>,
  responseItemKeyById: Map<string, string>,
): boolean {
  const evType = typeof chunk.type === 'string' ? chunk.type : '';
  if (!evType.startsWith('response.') && evType !== 'error') return false;

  if (evType === 'error') {
    const errMsg = extractOpenAiErrorMessage(chunk.error ?? chunk);
    if (errMsg) emitter.streamError = errMsg;
    return true;
  }

  const respObj =
    chunk.response && typeof chunk.response === 'object' ? (chunk.response as Record<string, unknown>) : undefined;
  if (respObj) {
    emitter.updateMeta(respObj.id, respObj.model);
    if (respObj.usage && typeof respObj.usage === 'object') {
      const u = respObj.usage as Record<string, unknown>;
      if (typeof u.input_tokens === 'number') emitter.inputTokens = u.input_tokens;
      if (typeof u.output_tokens === 'number') emitter.outputTokens = u.output_tokens;
    }
  }

  if (evType === 'response.failed') {
    const errMsg = extractOpenAiErrorMessage(respObj?.error ?? chunk.error ?? 'Upstream Responses stream failed');
    if (errMsg) emitter.streamError = errMsg;
    return true;
  }

  if (evType === 'response.completed' || evType === 'response.incomplete') {
    const incomplete =
      respObj?.incomplete_details && typeof respObj.incomplete_details === 'object'
        ? (respObj.incomplete_details as Record<string, unknown>)
        : undefined;
    if (typeof incomplete?.reason === 'string' && incomplete.reason) {
      emitter.finishReason = incomplete.reason;
    } else if (!emitter.finishReason) {
      emitter.finishReason = emitter.sawToolCall ? 'tool_calls' : 'stop';
    }
    return true;
  }

  if (
    evType === 'response.reasoning_summary_text.delta' ||
    evType === 'response.reasoning_text.delta' ||
    evType === 'response.reasoning.delta'
  ) {
    if (typeof chunk.delta === 'string' && chunk.delta) {
      emitter.emitThinkingDelta(chunk.delta);
    }
    return true;
  }

  if (evType === 'response.output_text.delta') {
    if (typeof chunk.delta === 'string' && chunk.delta) {
      emitter.emitTextDelta(chunk.delta);
    }
    return true;
  }

  if (evType === 'response.output_item.added') {
    const item = chunk.item && typeof chunk.item === 'object' ? (chunk.item as Record<string, unknown>) : undefined;
    if (item?.type === 'function_call') {
      const itemId = typeof item.id === 'string' && item.id ? item.id : undefined;
      const callId = (typeof item.call_id === 'string' && item.call_id) || itemId;
      const key = `resp:${callId ?? itemId ?? emitter.toolOrder.length}`;
      if (itemId) responseItemKeyById.set(itemId, key);
      if (callId) responseItemKeyById.set(callId, key);
      const name = typeof item.name === 'string' && item.name ? item.name : undefined;
      const args = typeof item.arguments === 'string' && item.arguments ? item.arguments : undefined;
      emitter.recordToolDelta({
        key,
        ...(callId ? { id: callId } : {}),
        ...(name ? { name } : {}),
        ...(args ? { argsChunk: args } : {}),
      });
    }
    return true;
  }

  if (evType === 'response.function_call_arguments.delta') {
    const itemId = typeof chunk.item_id === 'string' ? chunk.item_id : '';
    const key = responseItemKeyById.get(itemId) ?? emitter.lastToolKey ?? `resp:${itemId || emitter.toolOrder.length}`;
    const args = typeof chunk.delta === 'string' ? chunk.delta : '';
    if (args) {
      emitter.recordToolDelta({ key, argsChunk: args });
    }
    return true;
  }

  if (evType === 'response.function_call_arguments.done') {
    const itemId = typeof chunk.item_id === 'string' ? chunk.item_id : '';
    const key = responseItemKeyById.get(itemId) ?? emitter.lastToolKey;
    const state = key ? emitter.getToolState(key) : undefined;
    if (key && state && !state.emittedAnyArgs && state.bufferedArgs.length === 0) {
      const fullArgs = typeof chunk.arguments === 'string' ? chunk.arguments : '';
      if (fullArgs) emitter.recordToolDelta({ key, argsChunk: fullArgs });
    }
    if (key) {
      emitter.closeToolIfActive(key);
    }
    return true;
  }

  if (evType === 'response.output_item.done') {
    const item = chunk.item && typeof chunk.item === 'object' ? (chunk.item as Record<string, unknown>) : undefined;
    if (item?.type === 'function_call') {
      const itemId = typeof item.id === 'string' && item.id ? item.id : undefined;
      const callId = (typeof item.call_id === 'string' && item.call_id) || itemId;
      const key =
        (itemId && responseItemKeyById.get(itemId)) ||
        (callId && responseItemKeyById.get(callId)) ||
        `resp:${callId ?? emitter.toolOrder.length}`;
      const existing = emitter.getToolState(key);
      if (!existing) {
        const name = typeof item.name === 'string' && item.name ? item.name : undefined;
        const args = typeof item.arguments === 'string' && item.arguments ? item.arguments : undefined;
        emitter.recordToolDelta({
          key,
          ...(callId ? { id: callId } : {}),
          ...(name ? { name } : {}),
          ...(args ? { argsChunk: args } : {}),
        });
      } else if (
        !existing.emittedAnyArgs &&
        existing.bufferedArgs.length === 0 &&
        typeof item.arguments === 'string' &&
        item.arguments
      ) {
        emitter.recordToolDelta({ key, argsChunk: item.arguments });
      }
      emitter.closeToolIfActive(key);
    } else if (item?.type === 'message' && !emitter.hasRealOutput) {
      const text = extractTextFromBlocks(item.content);
      if (text) emitter.emitTextDelta(text);
    }
    return true;
  }

  return true;
}

function processChatCompletionsChunk(emitter: AnthropicSseEmitter, chunk: Record<string, unknown>): void {
  if (chunk.error) {
    const errMsg = extractOpenAiErrorMessage(chunk.error);
    if (errMsg) emitter.streamError = errMsg;
  }

  if (chunk.usage && typeof chunk.usage === 'object') {
    const usage = chunk.usage as Record<string, unknown>;
    if (typeof usage.prompt_tokens === 'number') emitter.inputTokens = usage.prompt_tokens;
    if (typeof usage.completion_tokens === 'number') emitter.outputTokens = usage.completion_tokens;
    if (typeof usage.input_tokens === 'number') emitter.inputTokens = usage.input_tokens;
    if (typeof usage.output_tokens === 'number') emitter.outputTokens = usage.output_tokens;
  }

  const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
  const choice0 =
    choices[0] && typeof choices[0] === 'object' ? (choices[0] as Record<string, unknown>) : undefined;
  if (chunk.error && !choice0) return;

  emitter.updateMeta(chunk.id, chunk.model);
  if (!choice0) return;

  if (typeof choice0.finish_reason === 'string' && choice0.finish_reason) {
    emitter.finishReason = choice0.finish_reason;
  }

  const delta =
    choice0.delta && typeof choice0.delta === 'object'
      ? (choice0.delta as Record<string, unknown>)
      : choice0.message && typeof choice0.message === 'object'
        ? (choice0.message as Record<string, unknown>)
        : undefined;
  if (!delta) {
    if (typeof choice0.text === 'string' && choice0.text.length > 0) {
      emitter.emitTextDelta(choice0.text);
    }
    return;
  }

  const reasoning = extractReasoningText(delta);
  if (reasoning) {
    emitter.emitThinkingDelta(reasoning);
  }

  const deltaText =
    typeof delta.content === 'string'
      ? delta.content
      : Array.isArray(delta.content)
        ? extractTextFromBlocks(delta.content)
        : '';
  if (deltaText.length > 0) {
    emitter.emitTextDelta(deltaText);
  }

  if (Array.isArray(delta.tool_calls)) {
    for (let arrIdx = 0; arrIdx < delta.tool_calls.length; arrIdx++) {
      const rawTc = delta.tool_calls[arrIdx];
      if (!rawTc || typeof rawTc !== 'object') continue;
      const tc = rawTc as Record<string, unknown>;
      const fn = tc.function && typeof tc.function === 'object' ? (tc.function as Record<string, unknown>) : {};
      const incomingId = typeof tc.id === 'string' && tc.id ? tc.id : undefined;
      const incomingName = typeof fn.name === 'string' && fn.name ? fn.name : undefined;
      const argsChunk =
        typeof fn.arguments === 'string'
          ? fn.arguments
          : fn.arguments && typeof fn.arguments === 'object'
            ? JSON.stringify(fn.arguments)
            : '';
      const key =
        typeof tc.index === 'number'
          ? `tc:${tc.index}`
          : incomingId
            ? `tc:${arrIdx}`
            : (emitter.lastToolKey ?? `tc:${arrIdx}`);
      emitter.recordToolDelta({
        key,
        ...(incomingId ? { id: incomingId } : {}),
        ...(incomingName ? { name: incomingName } : {}),
        ...(argsChunk ? { argsChunk } : {}),
      });
    }
  } else if (delta.function_call && typeof delta.function_call === 'object') {
    const fc = delta.function_call as Record<string, unknown>;
    const incomingName = typeof fc.name === 'string' && fc.name ? fc.name : undefined;
    const argsChunk =
      typeof fc.arguments === 'string'
        ? fc.arguments
        : fc.arguments && typeof fc.arguments === 'object'
          ? JSON.stringify(fc.arguments)
          : '';
    emitter.recordToolDelta({
      key: 'fc:0',
      ...(incomingName ? { name: incomingName } : {}),
      ...(argsChunk ? { argsChunk } : {}),
    });
  }
}

async function consumeSseJsonStream(
  upstreamBody: ReadableStream<Uint8Array>,
  res: ServerResponse,
  emitter: AnthropicSseEmitter,
  onChunk: (chunk: Record<string, unknown>) => void,
): Promise<StreamPipeSummary> {
  const processDataPayload = (payloadText: string): void => {
    const trimmed = payloadText.trim();
    if (!trimmed || trimmed === '[DONE]') return;
    let chunk: Record<string, unknown>;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      chunk = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    emitter.chunkCount++;
    onChunk(chunk);
  };

  const reader = upstreamBody.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let dataLines: string[] = [];
  const rawNonSseLines: string[] = [];

  const flushEventLines = (): void => {
    if (dataLines.length === 0) return;
    const joined = dataLines.join('\n');
    dataLines = [];
    processDataPayload(joined);
  };

  const pushDataLine = (lineContent: string): void => {
    if (dataLines.length > 0) {
      const prev = dataLines.join('\n').trim();
      if (prev === '[DONE]') {
        flushEventLines();
      } else {
        try {
          JSON.parse(prev);
          flushEventLines();
        } catch {
          // 多行 JSON 尚未完整，继续拼接下一条 data 行
        }
      }
    }
    dataLines.push(lineContent);
  };

  const consumeLine = (line: string): void => {
    if (line === '') {
      flushEventLines();
      return;
    }
    if (line.startsWith('data:')) {
      pushDataLine(line.slice(5).trimStart());
    } else if (
      !line.startsWith(':') &&
      !line.startsWith('event:') &&
      !line.startsWith('id:') &&
      !line.startsWith('retry:')
    ) {
      rawNonSseLines.push(line);
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done || res.destroyed) break;
      buffer += decoder.decode(value, { stream: true });

      let nlIdx: number;
      while ((nlIdx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nlIdx).replace(/\r$/u, '');
        buffer = buffer.slice(nlIdx + 1);
        consumeLine(line);
      }
    }

    buffer += decoder.decode();
    if (buffer.trim()) {
      for (const rawLine of buffer.split(/\r?\n/u)) {
        consumeLine(rawLine.replace(/\r$/u, ''));
      }
    }
    flushEventLines();
    if (emitter.chunkCount === 0 && rawNonSseLines.length > 0) {
      processDataPayload(rawNonSseLines.join('\n'));
    }
  } finally {
    reader.releaseLock();
  }

  return emitter.finalize();
}

/** 将 OpenAI Chat Completions SSE 字节流转换为 Anthropic Messages SSE 流。 */
export function pipeChatCompletionsStream(
  upstreamBody: ReadableStream<Uint8Array>,
  res: ServerResponse,
  fallbackModel: string,
): Promise<StreamPipeSummary> {
  const emitter = new AnthropicSseEmitter(res, fallbackModel);
  return consumeSseJsonStream(upstreamBody, res, emitter, (chunk) => {
    processChatCompletionsChunk(emitter, chunk);
  });
}

/** 将 OpenAI Responses API SSE 字节流转换为 Anthropic Messages SSE 流。 */
export function pipeResponsesApiStream(
  upstreamBody: ReadableStream<Uint8Array>,
  res: ServerResponse,
  fallbackModel: string,
): Promise<StreamPipeSummary> {
  const emitter = new AnthropicSseEmitter(res, fallbackModel);
  const responseItemKeyById = new Map<string, string>();
  return consumeSseJsonStream(upstreamBody, res, emitter, (chunk) => {
    processResponsesApiEvent(emitter, chunk, responseItemKeyById);
  });
}

/**
 * 将上游 OpenAI Chat Completions 或 Responses API SSE 字节流实时转换为 Anthropic Messages SSE 事件流写入响应。
 *
 * 采用延迟写头策略：仅在真正收到可输出内容（或明确的 finish_reason）时才提交 HTTP 200 SSE 响应头；
 * 若上游在首个有效输出前报错或返回空流，则保留 `res.headersSent === false`，便于代理层以标准 HTTP 502 JSON 错误返回给 Claude Code。
 */
export function pipeOpenAiStreamToAnthropicSse(
  upstreamBody: ReadableStream<Uint8Array>,
  res: ServerResponse,
  fallbackModel: string,
): Promise<StreamPipeSummary> {
  const emitter = new AnthropicSseEmitter(res, fallbackModel);
  const responseItemKeyById = new Map<string, string>();
  return consumeSseJsonStream(upstreamBody, res, emitter, (chunk) => {
    if (processResponsesApiEvent(emitter, chunk, responseItemKeyById)) return;
    processChatCompletionsChunk(emitter, chunk);
  });
}
