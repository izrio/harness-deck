/**
 * 全 4 协议双向转换引擎（Anthropic Messages ↔ OpenAI Chat Completions ↔ OpenAI Responses ↔ Google Gemini）：
 *
 * - 统一 Canonical IR 承载请求、非流式响应与流式 SSE 事件；
 * - 跨协议完整保留思考/推理块及其加密签名（Anthropic `signature` / `redacted_thinking`、
 *   OpenAI Responses `reasoning.summary` / `encrypted_content`、OpenAI Chat `reasoning_content` / `reasoning_details`、
 *   Gemini `thought: true` / `thoughtSignature`）；
 * - 流式翻译器支持任意字节/行切分的 SSE 分帧，并追踪用量、累积文本、工具调用与终结事件。
 */
import { randomUUID } from 'node:crypto';
import type { ProviderConfig, ProviderProtocol } from '@harness-deck/shared';
import { isResponsesOnlyModelId, isReasoningOpenAiModelId } from './OpenaiToAnthropicConverter.ts';
import {
  extractOpenAiErrorMessage,
  extractReasoningText,
  sanitizeJsonSchemaForOpenAi,
} from './openaiRequestConverter.ts';

// ────────────────────────────────────────────────────────────
// Canonical IR Types
// ────────────────────────────────────────────────────────────

export type CanonicalContentBlock =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'thinking';
      readonly thinking: string;
      readonly signature?: string;
      readonly encryptedContent?: string;
      readonly redacted?: boolean;
    }
  | {
      readonly type: 'tool_use';
      readonly id: string;
      readonly name: string;
      readonly input: Record<string, unknown>;
    }
  | {
      readonly type: 'tool_result';
      readonly toolUseId: string;
      readonly content: string;
      readonly isError?: boolean;
      readonly name?: string;
    }
  | {
      readonly type: 'image';
      readonly mediaType: string;
      readonly data?: string;
      readonly url?: string;
    };

export interface CanonicalMessage {
  readonly role: 'user' | 'assistant';
  readonly content: readonly CanonicalContentBlock[];
}

export interface CanonicalTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: Record<string, unknown>;
}

export type CanonicalToolChoice =
  | { readonly type: 'auto' }
  | { readonly type: 'none' }
  | { readonly type: 'any' }
  | { readonly type: 'tool'; readonly name: string };

export interface CanonicalThinkingConfig {
  readonly enabled: boolean;
  readonly budgetTokens?: number;
  readonly effort?: string;
}

export interface CanonicalRequest {
  readonly model: string;
  readonly system?: string;
  readonly messages: readonly CanonicalMessage[];
  readonly tools?: readonly CanonicalTool[];
  readonly toolChoice?: CanonicalToolChoice;
  readonly maxTokens?: number;
  readonly temperature?: number;
  readonly topP?: number;
  readonly stopSequences?: readonly string[];
  readonly stream: boolean;
  readonly thinking?: CanonicalThinkingConfig;
}

export interface CanonicalUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly reasoningTokens?: number;
}

export type CanonicalStopReason = 'end_turn' | 'tool_use' | 'max_tokens' | 'stop_sequence' | 'error';

export interface CanonicalResponse {
  readonly id: string;
  readonly model: string;
  readonly content: readonly CanonicalContentBlock[];
  readonly stopReason: CanonicalStopReason;
  readonly usage: CanonicalUsage;
}

export type CanonicalStreamEvent =
  | { readonly type: 'message_start'; readonly id: string; readonly model: string; readonly usage?: CanonicalUsage }
  | {
      readonly type: 'thinking_delta';
      readonly text: string;
      readonly signature?: string;
      readonly encryptedContent?: string;
      readonly redacted?: boolean;
    }
  | { readonly type: 'thinking_signature'; readonly signature?: string; readonly encryptedContent?: string }
  | { readonly type: 'text_delta'; readonly text: string }
  | { readonly type: 'tool_call_start'; readonly index: number; readonly id: string; readonly name: string }
  | {
      readonly type: 'tool_call_delta';
      readonly index: number;
      readonly id?: string;
      readonly name?: string;
      readonly argumentsDelta: string;
    }
  | { readonly type: 'tool_call_end'; readonly index: number; readonly id?: string }
  | { readonly type: 'usage'; readonly usage: CanonicalUsage }
  | { readonly type: 'message_end'; readonly stopReason: CanonicalStopReason; readonly usage?: CanonicalUsage }
  | { readonly type: 'error'; readonly message: string };

export interface StreamTranslator {
  pushChunk(text: string): string[];
  flush(): string[];
  getUsage(): CanonicalUsage | undefined;
  sawTerminalEvent(): boolean;
  getAccumulatedText(): string;
  hasToolCalls(): boolean;
}

export interface TranslatedRequestPayload {
  readonly body: Buffer;
  readonly canonical: CanonicalRequest;
  readonly targetSubPath: string;
}

export interface ResolvedUpstreamProtocol {
  readonly protocol: ProviderProtocol;
  readonly baseUrl: string;
  readonly converted: boolean;
}

// ────────────────────────────────────────────────────────────
// Shared Helpers
// ────────────────────────────────────────────────────────────

const DEFAULT_ANTHROPIC_MAX_TOKENS = 8192;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function parseJsonInput(raw: Record<string, unknown> | Buffer | string): Record<string, unknown> {
  if (Buffer.isBuffer(raw)) {
    const parsed = JSON.parse(raw.toString('utf8')) as unknown;
    const obj = asRecord(parsed);
    if (!obj) throw new Error('Expected JSON object payload');
    return obj;
  }
  if (typeof raw === 'string') {
    const parsed = JSON.parse(raw) as unknown;
    const obj = asRecord(parsed);
    if (!obj) throw new Error('Expected JSON object payload');
    return obj;
  }
  const obj = asRecord(raw);
  if (!obj) throw new Error('Expected JSON object payload');
  return obj;
}

function parseToolArgsObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return { value: parsed };
    } catch {
      return {};
    }
  }
  return {};
}

function parseImageUrl(rawUrl: string): CanonicalContentBlock {
  const dataMatch = /^data:([^;,]+);base64,(.+)$/su.exec(rawUrl);
  if (dataMatch) {
    return {
      type: 'image',
      mediaType: dataMatch[1] || 'image/png',
      data: dataMatch[2] || '',
    };
  }
  return {
    type: 'image',
    mediaType: 'image/*',
    url: rawUrl,
  };
}

function imageToUrlString(block: Extract<CanonicalContentBlock, { readonly type: 'image' }>): string | undefined {
  if (block.data) {
    const mediaType = block.mediaType || 'image/png';
    return `data:${mediaType};base64,${block.data}`;
  }
  return block.url;
}

function sanitizeJsonSchemaForGemini(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'object', properties: {} };
  }
  const cleanNode = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(cleanNode);
    const src = asRecord(node);
    if (!src) return node;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(src)) {
      if (
        k === '$schema' ||
        k === '$defs' ||
        k === 'definitions' ||
        k === 'additionalProperties' ||
        k === 'cache_control'
      ) {
        continue;
      }
      if (k === 'format' && v === 'uri') continue;
      if (k === 'properties') {
        const propsObj = asRecord(v);
        if (propsObj) {
          const cleanProps: Record<string, unknown> = {};
          for (const [pk, pv] of Object.entries(propsObj)) {
            cleanProps[pk] = cleanNode(pv);
          }
          out.properties = cleanProps;
        }
        continue;
      }
      out[k] = cleanNode(v);
    }
    if (out.type === 'object' && out.properties === undefined) {
      out.properties = {};
    }
    return out;
  };
  return cleanNode(schema) as Record<string, unknown>;
}

function extractTextOnly(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (!Array.isArray(raw)) return '';
  const parts: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      if (item) parts.push(item);
      continue;
    }
    const obj = asRecord(item);
    if (!obj) continue;
    if (typeof obj.text === 'string' && obj.text) {
      parts.push(obj.text);
    }
  }
  return parts.join('\n');
}

function extractToolResultContent(raw: unknown, isError: boolean): string {
  if (typeof raw === 'string') return raw || (isError ? 'Error' : '');
  if (Array.isArray(raw)) {
    const parts: string[] = [];
    for (const item of raw) {
      if (typeof item === 'string') {
        parts.push(item);
      } else {
        const obj = asRecord(item);
        if (!obj) continue;
        if (obj.type === 'text' && typeof obj.text === 'string') {
          parts.push(obj.text);
        } else if (obj.type === 'image') {
          parts.push('[Image]');
        } else {
          parts.push(JSON.stringify(obj));
        }
      }
    }
    const joined = parts.join('\n');
    return joined || (isError ? 'Error' : '');
  }
  if (raw !== undefined && raw !== null) return JSON.stringify(raw);
  return isError ? 'Error' : '';
}

function mergeUsage(prev: CanonicalUsage | undefined, next: Partial<CanonicalUsage> | undefined): CanonicalUsage | undefined {
  if (!next) return prev;
  const inputTokens = next.inputTokens !== undefined ? next.inputTokens : (prev?.inputTokens ?? 0);
  const outputTokens = next.outputTokens !== undefined ? next.outputTokens : (prev?.outputTokens ?? 0);
  const cacheReadTokens = next.cacheReadTokens !== undefined ? next.cacheReadTokens : prev?.cacheReadTokens;
  const cacheWriteTokens = next.cacheWriteTokens !== undefined ? next.cacheWriteTokens : prev?.cacheWriteTokens;
  const reasoningTokens = next.reasoningTokens !== undefined ? next.reasoningTokens : prev?.reasoningTokens;
  return {
    inputTokens,
    outputTokens,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  };
}

function decodeOpenAiChatReasoningBlocks(obj: Record<string, unknown>): CanonicalContentBlock[] {
  const blocks: CanonicalContentBlock[] = [];
  if (Array.isArray(obj.reasoning_details) && obj.reasoning_details.length > 0) {
    for (const rawItem of obj.reasoning_details) {
      const detail = asRecord(rawItem);
      if (!detail) continue;
      if (detail.type === 'reasoning.encrypted' || (typeof detail.data === 'string' && !detail.text && !detail.summary)) {
        const data = typeof detail.data === 'string' ? detail.data : '';
        if (data) {
          blocks.push({
            type: 'thinking',
            thinking: '',
            encryptedContent: data,
            redacted: true,
          });
        }
        continue;
      }
      const text =
        typeof detail.text === 'string'
          ? detail.text
          : typeof detail.summary === 'string'
            ? detail.summary
            : '';
      const signature =
        typeof detail.signature === 'string' && detail.signature ? detail.signature : undefined;
      const encryptedContent =
        typeof detail.encrypted_content === 'string' && detail.encrypted_content
          ? detail.encrypted_content
          : typeof detail.data === 'string' && detail.data
            ? detail.data
            : undefined;
      if (text || signature || encryptedContent) {
        blocks.push({
          type: 'thinking',
          thinking: text,
          ...(signature ? { signature } : {}),
          ...(encryptedContent ? { encryptedContent } : {}),
        });
      }
    }
    if (blocks.length > 0) return blocks;
  }

  const reasoningText = extractReasoningText(obj);
  const sig =
    typeof obj.reasoning_signature === 'string' && obj.reasoning_signature
      ? obj.reasoning_signature
      : typeof obj.thought_signature === 'string' && obj.thought_signature
        ? obj.thought_signature
        : undefined;
  if (reasoningText || sig) {
    blocks.push({
      type: 'thinking',
      thinking: reasoningText,
      ...(sig ? { signature: sig } : {}),
    });
  }
  return blocks;
}

function encodeOpenAiChatReasoningFields(
  thinkingBlocks: readonly Extract<CanonicalContentBlock, { readonly type: 'thinking' }>[],
): { readonly reasoning_content?: string; readonly reasoning_details?: readonly Record<string, unknown>[] } {
  if (thinkingBlocks.length === 0) return {};
  const textParts: string[] = [];
  let needsDetails = false;
  const details: Record<string, unknown>[] = [];

  for (const block of thinkingBlocks) {
    if (block.thinking) textParts.push(block.thinking);
    if (block.redacted || block.signature || block.encryptedContent) {
      needsDetails = true;
    }
    if (block.redacted && (block.encryptedContent || block.signature)) {
      details.push({
        type: 'reasoning.encrypted',
        data: block.encryptedContent ?? block.signature,
      });
    } else {
      details.push({
        type: 'reasoning.text',
        text: block.thinking,
        ...(block.signature ? { signature: block.signature } : {}),
        ...(block.encryptedContent ? { encrypted_content: block.encryptedContent } : {}),
      });
    }
  }

  const reasoningContent = textParts.join('\n');
  return {
    ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
    ...(needsDetails ? { reasoning_details: details } : {}),
  };
}

function mapCanonicalStopReasonToAnthropic(reason: CanonicalStopReason): string {
  switch (reason) {
    case 'tool_use':
      return 'tool_use';
    case 'max_tokens':
      return 'max_tokens';
    case 'stop_sequence':
      return 'stop_sequence';
    case 'end_turn':
    case 'error':
      return 'end_turn';
  }
}

function mapCanonicalStopReasonToOpenAiChat(reason: CanonicalStopReason): string {
  switch (reason) {
    case 'tool_use':
      return 'tool_calls';
    case 'max_tokens':
      return 'length';
    case 'stop_sequence':
    case 'end_turn':
    case 'error':
      return 'stop';
  }
}

function mapCanonicalStopReasonToGemini(reason: CanonicalStopReason): string {
  switch (reason) {
    case 'max_tokens':
      return 'MAX_TOKENS';
    case 'tool_use':
    case 'stop_sequence':
    case 'end_turn':
    case 'error':
      return 'STOP';
  }
}

function mapAnthropicStopReason(raw: unknown, hasToolCalls: boolean): CanonicalStopReason {
  if (raw === 'tool_use' || hasToolCalls) return 'tool_use';
  if (raw === 'max_tokens') return 'max_tokens';
  if (raw === 'stop_sequence') return 'stop_sequence';
  return 'end_turn';
}

function mapOpenAiFinishReason(raw: unknown, hasToolCalls: boolean): CanonicalStopReason {
  if (raw === 'tool_calls' || raw === 'function_call' || hasToolCalls) return 'tool_use';
  if (raw === 'length' || raw === 'max_output_tokens') return 'max_tokens';
  return 'end_turn';
}

function mapGeminiFinishReason(raw: unknown, hasToolCalls: boolean): CanonicalStopReason {
  if (hasToolCalls) return 'tool_use';
  if (raw === 'MAX_TOKENS') return 'max_tokens';
  return 'end_turn';
}

function pushGroupedMessage(
  messages: CanonicalMessage[],
  role: 'user' | 'assistant',
  blocks: readonly CanonicalContentBlock[],
  mergeSameRole: boolean,
): void {
  if (blocks.length === 0) return;
  const last = messages[messages.length - 1];
  if (mergeSameRole && last && last.role === role) {
    messages[messages.length - 1] = {
      role,
      content: [...last.content, ...blocks],
    };
    return;
  }
  messages.push({ role, content: [...blocks] });
}

// ────────────────────────────────────────────────────────────
// Request Decoders
// ────────────────────────────────────────────────────────────

function decodeAnthropicBlocks(rawContent: unknown): CanonicalContentBlock[] {
  if (typeof rawContent === 'string') {
    return rawContent.length > 0 ? [{ type: 'text', text: rawContent }] : [];
  }
  if (!Array.isArray(rawContent)) return [];
  const blocks: CanonicalContentBlock[] = [];
  for (const item of rawContent) {
    const obj = asRecord(item);
    if (!obj) continue;
    if (obj.type === 'text' && typeof obj.text === 'string') {
      blocks.push({ type: 'text', text: obj.text });
    } else if (obj.type === 'thinking') {
      const thinking = typeof obj.thinking === 'string' ? obj.thinking : '';
      const signature = typeof obj.signature === 'string' && obj.signature ? obj.signature : undefined;
      blocks.push({
        type: 'thinking',
        thinking,
        ...(signature ? { signature } : {}),
      });
    } else if (obj.type === 'redacted_thinking') {
      const data = typeof obj.data === 'string' ? obj.data : '';
      blocks.push({
        type: 'thinking',
        thinking: '',
        ...(data ? { encryptedContent: data } : {}),
        redacted: true,
      });
    } else if (obj.type === 'tool_use') {
      const id = typeof obj.id === 'string' && obj.id ? obj.id : `toolu_${blocks.length + 1}`;
      const name = typeof obj.name === 'string' ? obj.name : '';
      blocks.push({
        type: 'tool_use',
        id,
        name,
        input: parseToolArgsObject(obj.input),
      });
    } else if (obj.type === 'tool_result') {
      const toolUseId = typeof obj.tool_use_id === 'string' ? obj.tool_use_id : '';
      const isError = obj.is_error === true;
      blocks.push({
        type: 'tool_result',
        toolUseId,
        content: extractToolResultContent(obj.content, isError),
        ...(isError ? { isError: true } : {}),
      });
    } else if (obj.type === 'image') {
      const src = asRecord(obj.source);
      if (src?.type === 'base64' && typeof src.data === 'string') {
        blocks.push({
          type: 'image',
          mediaType: typeof src.media_type === 'string' && src.media_type ? src.media_type : 'image/png',
          data: src.data,
        });
      } else if (src?.type === 'url' && typeof src.url === 'string') {
        blocks.push({
          type: 'image',
          mediaType: typeof src.media_type === 'string' && src.media_type ? src.media_type : 'image/*',
          url: src.url,
        });
      }
    } else if (obj.type === 'document') {
      const src = asRecord(obj.source);
      if (src?.type === 'text' && typeof src.data === 'string' && src.data) {
        blocks.push({ type: 'text', text: src.data });
      }
    }
  }
  return blocks;
}

function decodeAnthropicRequest(req: Record<string, unknown>, fallbackModel?: string, fallbackStream?: boolean): CanonicalRequest {
  const model = (typeof req.model === 'string' && req.model.trim()) || fallbackModel || '';
  const system = extractTextOnly(req.system) || undefined;
  const messages: CanonicalMessage[] = [];

  for (const rawMsg of Array.isArray(req.messages) ? req.messages : []) {
    const msg = asRecord(rawMsg);
    if (!msg) continue;
    const role = msg.role === 'assistant' ? 'assistant' : 'user';
    const content = decodeAnthropicBlocks(msg.content);
    if (content.length > 0 || role === 'assistant') {
      messages.push({ role, content });
    }
  }

  let tools: CanonicalTool[] | undefined;
  if (Array.isArray(req.tools) && req.tools.length > 0) {
    const parsedTools: CanonicalTool[] = [];
    for (const item of req.tools) {
      const tool = asRecord(item);
      if (!tool) continue;
      const name = typeof tool.name === 'string' ? tool.name.trim() : '';
      const schema = asRecord(tool.input_schema);
      if (!name || !schema) continue;
      parsedTools.push({
        name,
        ...(typeof tool.description === 'string' && tool.description ? { description: tool.description } : {}),
        inputSchema: schema,
      });
    }
    if (parsedTools.length > 0) tools = parsedTools;
  }

  let toolChoice: CanonicalToolChoice | undefined;
  const tc = asRecord(req.tool_choice);
  if (tc) {
    if (tc.type === 'auto') toolChoice = { type: 'auto' };
    else if (tc.type === 'none') toolChoice = { type: 'none' };
    else if (tc.type === 'any') toolChoice = { type: 'any' };
    else if (tc.type === 'tool' && typeof tc.name === 'string' && tc.name) {
      toolChoice = { type: 'tool', name: tc.name };
    }
  }

  let thinking: CanonicalThinkingConfig | undefined;
  const rawThinking = asRecord(req.thinking);
  if (rawThinking && (rawThinking.type === 'enabled' || rawThinking.type === 'adaptive')) {
    thinking = {
      enabled: true,
      ...(typeof rawThinking.budget_tokens === 'number' ? { budgetTokens: rawThinking.budget_tokens } : {}),
    };
  }

  const stopSequences = Array.isArray(req.stop_sequences)
    ? req.stop_sequences.filter((s): s is string => typeof s === 'string')
    : undefined;

  return {
    model,
    ...(system ? { system } : {}),
    messages,
    ...(tools ? { tools } : {}),
    ...(toolChoice ? { toolChoice } : {}),
    ...(typeof req.max_tokens === 'number' && Number.isFinite(req.max_tokens) ? { maxTokens: req.max_tokens } : {}),
    ...(typeof req.temperature === 'number' && Number.isFinite(req.temperature) ? { temperature: req.temperature } : {}),
    ...(typeof req.top_p === 'number' && Number.isFinite(req.top_p) ? { topP: req.top_p } : {}),
    ...(stopSequences && stopSequences.length > 0 ? { stopSequences } : {}),
    stream: typeof req.stream === 'boolean' ? req.stream : Boolean(fallbackStream),
    ...(thinking ? { thinking } : {}),
  };
}

function decodeOpenAiChatRequest(req: Record<string, unknown>, fallbackModel?: string, fallbackStream?: boolean): CanonicalRequest {
  const model = (typeof req.model === 'string' && req.model.trim()) || fallbackModel || '';
  const systemParts: string[] = [];
  const messages: CanonicalMessage[] = [];

  for (const rawMsg of Array.isArray(req.messages) ? req.messages : []) {
    const msg = asRecord(rawMsg);
    if (!msg) continue;
    const role = typeof msg.role === 'string' ? msg.role : 'user';

    if (role === 'system' || role === 'developer') {
      const text = extractTextOnly(msg.content);
      if (text) systemParts.push(text);
      continue;
    }

    if (role === 'tool') {
      const toolUseId = typeof msg.tool_call_id === 'string' ? msg.tool_call_id : '';
      const content = extractToolResultContent(msg.content, false);
      pushGroupedMessage(
        messages,
        'user',
        [{ type: 'tool_result', toolUseId, content, ...(typeof msg.name === 'string' ? { name: msg.name } : {}) }],
        true,
      );
      continue;
    }

    if (role === 'assistant') {
      const blocks: CanonicalContentBlock[] = [...decodeOpenAiChatReasoningBlocks(msg)];
      if (typeof msg.content === 'string' && msg.content.length > 0) {
        blocks.push({ type: 'text', text: msg.content });
      } else if (Array.isArray(msg.content)) {
        const text = extractTextOnly(msg.content);
        if (text) blocks.push({ type: 'text', text });
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const rawTc of msg.tool_calls) {
          const tc = asRecord(rawTc);
          if (!tc) continue;
          const fn = asRecord(tc.function);
          const id = typeof tc.id === 'string' && tc.id ? tc.id : `call_${blocks.length + 1}`;
          const name = typeof fn?.name === 'string' ? fn.name : '';
          blocks.push({
            type: 'tool_use',
            id,
            name,
            input: parseToolArgsObject(fn?.arguments),
          });
        }
      }
      messages.push({ role: 'assistant', content: blocks });
      continue;
    }

    // user role
    const userBlocks: CanonicalContentBlock[] = [];
    if (typeof msg.content === 'string') {
      if (msg.content.length > 0) userBlocks.push({ type: 'text', text: msg.content });
    } else if (Array.isArray(msg.content)) {
      for (const rawPart of msg.content) {
        const part = asRecord(rawPart);
        if (!part) continue;
        if (part.type === 'text' && typeof part.text === 'string') {
          userBlocks.push({ type: 'text', text: part.text });
        } else if (part.type === 'image_url') {
          const imgUrlObj = asRecord(part.image_url);
          const url = typeof imgUrlObj?.url === 'string' ? imgUrlObj.url : typeof part.image_url === 'string' ? part.image_url : '';
          if (url) userBlocks.push(parseImageUrl(url));
        }
      }
    }
    const prev = messages[messages.length - 1];
    const mergeWithPrevToolResults =
      prev?.role === 'user' && prev.content.length > 0 && prev.content.every((b) => b.type === 'tool_result');
    pushGroupedMessage(messages, 'user', userBlocks, mergeWithPrevToolResults);
  }

  let tools: CanonicalTool[] | undefined;
  if (Array.isArray(req.tools) && req.tools.length > 0) {
    const parsedTools: CanonicalTool[] = [];
    for (const rawTool of req.tools) {
      const tool = asRecord(rawTool);
      const fn = asRecord(tool?.function);
      const name = typeof fn?.name === 'string' ? fn.name.trim() : '';
      if (!name) continue;
      parsedTools.push({
        name,
        ...(typeof fn?.description === 'string' && fn.description ? { description: fn.description } : {}),
        inputSchema: asRecord(fn?.parameters) ?? { type: 'object', properties: {} },
      });
    }
    if (parsedTools.length > 0) tools = parsedTools;
  }

  let toolChoice: CanonicalToolChoice | undefined;
  if (req.tool_choice === 'auto') toolChoice = { type: 'auto' };
  else if (req.tool_choice === 'none') toolChoice = { type: 'none' };
  else if (req.tool_choice === 'required') toolChoice = { type: 'any' };
  else {
    const tcObj = asRecord(req.tool_choice);
    const tcFn = asRecord(tcObj?.function);
    if (typeof tcFn?.name === 'string' && tcFn.name) {
      toolChoice = { type: 'tool', name: tcFn.name };
    }
  }

  const maxTokens =
    typeof req.max_completion_tokens === 'number' && Number.isFinite(req.max_completion_tokens)
      ? req.max_completion_tokens
      : typeof req.max_tokens === 'number' && Number.isFinite(req.max_tokens)
        ? req.max_tokens
        : undefined;

  let stopSequences: string[] | undefined;
  if (typeof req.stop === 'string' && req.stop) stopSequences = [req.stop];
  else if (Array.isArray(req.stop)) {
    const arr = req.stop.filter((s): s is string => typeof s === 'string');
    if (arr.length > 0) stopSequences = arr;
  }

  const thinking: CanonicalThinkingConfig | undefined =
    typeof req.reasoning_effort === 'string' && req.reasoning_effort
      ? { enabled: true, effort: req.reasoning_effort }
      : undefined;

  const system = systemParts.join('\n') || undefined;
  return {
    model,
    ...(system ? { system } : {}),
    messages,
    ...(tools ? { tools } : {}),
    ...(toolChoice ? { toolChoice } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(typeof req.temperature === 'number' && Number.isFinite(req.temperature) ? { temperature: req.temperature } : {}),
    ...(typeof req.top_p === 'number' && Number.isFinite(req.top_p) ? { topP: req.top_p } : {}),
    ...(stopSequences ? { stopSequences } : {}),
    stream: typeof req.stream === 'boolean' ? req.stream : Boolean(fallbackStream),
    ...(thinking ? { thinking } : {}),
  };
}

function decodeResponsesReasoningItem(item: Record<string, unknown>): CanonicalContentBlock | undefined {
  const parts: string[] = [];
  for (const list of [item.summary, item.content]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      const obj = asRecord(entry);
      if (obj && typeof obj.text === 'string' && obj.text) {
        parts.push(obj.text);
      }
    }
  }
  const thinking = parts.join('\n');
  const encryptedContent =
    typeof item.encrypted_content === 'string' && item.encrypted_content ? item.encrypted_content : undefined;
  if (!thinking && !encryptedContent) return undefined;
  return {
    type: 'thinking',
    thinking,
    ...(encryptedContent ? { encryptedContent } : {}),
    ...(encryptedContent && !thinking ? { redacted: true } : {}),
  };
}

function decodeOpenAiResponsesRequest(req: Record<string, unknown>, fallbackModel?: string, fallbackStream?: boolean): CanonicalRequest {
  const model = (typeof req.model === 'string' && req.model.trim()) || fallbackModel || '';
  const systemParts: string[] = [];
  if (typeof req.instructions === 'string' && req.instructions) {
    systemParts.push(req.instructions);
  }

  const messages: CanonicalMessage[] = [];
  const rawInput = req.input;
  if (typeof rawInput === 'string' && rawInput) {
    messages.push({ role: 'user', content: [{ type: 'text', text: rawInput }] });
  } else if (Array.isArray(rawInput)) {
    for (const rawItem of rawInput) {
      const item = asRecord(rawItem);
      if (!item) continue;

      if (item.type === 'reasoning') {
        const block = decodeResponsesReasoningItem(item);
        if (block) pushGroupedMessage(messages, 'assistant', [block], true);
        continue;
      }

      if (item.type === 'function_call') {
        const id =
          (typeof item.call_id === 'string' && item.call_id) ||
          (typeof item.id === 'string' && item.id) ||
          `call_${messages.length + 1}`;
        const name = typeof item.name === 'string' ? item.name : '';
        pushGroupedMessage(
          messages,
          'assistant',
          [{ type: 'tool_use', id, name, input: parseToolArgsObject(item.arguments) }],
          true,
        );
        continue;
      }

      if (item.type === 'function_call_output') {
        const toolUseId = typeof item.call_id === 'string' ? item.call_id : '';
        const content = extractToolResultContent(item.output, false);
        pushGroupedMessage(messages, 'user', [{ type: 'tool_result', toolUseId, content }], true);
        continue;
      }

      const role = typeof item.role === 'string' ? item.role : '';
      if (role === 'system' || role === 'developer') {
        const text = extractTextOnly(item.content);
        if (text) systemParts.push(text);
        continue;
      }

      if (role === 'assistant' || role === 'user') {
        const blocks: CanonicalContentBlock[] = [];
        if (typeof item.content === 'string') {
          if (item.content) blocks.push({ type: 'text', text: item.content });
        } else if (Array.isArray(item.content)) {
          for (const rawPart of item.content) {
            const part = asRecord(rawPart);
            if (!part) continue;
            if (
              (part.type === 'input_text' || part.type === 'output_text' || part.type === 'text') &&
              typeof part.text === 'string'
            ) {
              blocks.push({ type: 'text', text: part.text });
            } else if (part.type === 'input_image') {
              const url = typeof part.image_url === 'string' ? part.image_url : '';
              if (url) blocks.push(parseImageUrl(url));
            } else if (part.type === 'refusal' && typeof part.refusal === 'string') {
              blocks.push({ type: 'text', text: part.refusal });
            }
          }
        }
        const prev = messages[messages.length - 1];
        const merge =
          role === 'assistant'
            ? true
            : Boolean(prev?.role === 'user' && prev.content.length > 0 && prev.content.every((b) => b.type === 'tool_result'));
        pushGroupedMessage(messages, role, blocks, merge);
      }
    }
  }

  let tools: CanonicalTool[] | undefined;
  if (Array.isArray(req.tools) && req.tools.length > 0) {
    const parsedTools: CanonicalTool[] = [];
    for (const rawTool of req.tools) {
      const tool = asRecord(rawTool);
      if (!tool || tool.type !== 'function') continue;
      const name = typeof tool.name === 'string' ? tool.name.trim() : '';
      if (!name) continue;
      parsedTools.push({
        name,
        ...(typeof tool.description === 'string' && tool.description ? { description: tool.description } : {}),
        inputSchema: asRecord(tool.parameters) ?? { type: 'object', properties: {} },
      });
    }
    if (parsedTools.length > 0) tools = parsedTools;
  }

  let toolChoice: CanonicalToolChoice | undefined;
  if (req.tool_choice === 'auto') toolChoice = { type: 'auto' };
  else if (req.tool_choice === 'none') toolChoice = { type: 'none' };
  else if (req.tool_choice === 'required') toolChoice = { type: 'any' };
  else {
    const tcObj = asRecord(req.tool_choice);
    if (tcObj?.type === 'function' && typeof tcObj.name === 'string' && tcObj.name) {
      toolChoice = { type: 'tool', name: tcObj.name };
    }
  }

  const reasoningObj = asRecord(req.reasoning);
  const thinking: CanonicalThinkingConfig | undefined = reasoningObj
    ? {
        enabled: true,
        ...(typeof reasoningObj.effort === 'string' && reasoningObj.effort ? { effort: reasoningObj.effort } : {}),
      }
    : undefined;

  const system = systemParts.join('\n') || undefined;
  return {
    model,
    ...(system ? { system } : {}),
    messages,
    ...(tools ? { tools } : {}),
    ...(toolChoice ? { toolChoice } : {}),
    ...(typeof req.max_output_tokens === 'number' && Number.isFinite(req.max_output_tokens)
      ? { maxTokens: req.max_output_tokens }
      : {}),
    ...(typeof req.temperature === 'number' && Number.isFinite(req.temperature) ? { temperature: req.temperature } : {}),
    ...(typeof req.top_p === 'number' && Number.isFinite(req.top_p) ? { topP: req.top_p } : {}),
    stream: typeof req.stream === 'boolean' ? req.stream : Boolean(fallbackStream),
    ...(thinking ? { thinking } : {}),
  };
}

function decodeGeminiFunctionResponseText(rawResponse: unknown): { readonly content: string; readonly isError: boolean } {
  const obj = asRecord(rawResponse);
  if (!obj) {
    return { content: extractToolResultContent(rawResponse, false), isError: false };
  }
  const keys = Object.keys(obj);
  if (keys.length === 1 && typeof obj.error === 'string') {
    return { content: obj.error, isError: true };
  }
  if (keys.length === 1 && typeof obj.result === 'string') {
    return { content: obj.result, isError: false };
  }
  if (keys.length === 1 && typeof obj.output === 'string') {
    return { content: obj.output, isError: false };
  }
  return { content: JSON.stringify(obj), isError: typeof obj.error === 'string' };
}

function decodeGeminiParts(
  parts: readonly unknown[],
  callIdQueueByName: Map<string, string[]>,
  nextCallSeq: { value: number },
): CanonicalContentBlock[] {
  const blocks: CanonicalContentBlock[] = [];
  for (const rawPart of parts) {
    const part = asRecord(rawPart);
    if (!part) continue;

    const thoughtSig =
      typeof part.thoughtSignature === 'string' && part.thoughtSignature
        ? part.thoughtSignature
        : typeof part.thought_signature === 'string' && part.thought_signature
          ? part.thought_signature
          : undefined;

    if (part.thought === true) {
      const thinkingText = typeof part.text === 'string' ? part.text : '';
      blocks.push({
        type: 'thinking',
        thinking: thinkingText,
        ...(thoughtSig ? { signature: thoughtSig } : {}),
      });
      continue;
    }

    // Gemini 2.5/3 may attach `thoughtSignature` onto a subsequent text or functionCall part.
    if (thoughtSig) {
      blocks.push({
        type: 'thinking',
        thinking: '',
        signature: thoughtSig,
      });
    }

    if (typeof part.text === 'string') {
      blocks.push({ type: 'text', text: part.text });
      continue;
    }

    const fnCall = asRecord(part.functionCall ?? part.function_call);
    if (fnCall) {
      const name = typeof fnCall.name === 'string' ? fnCall.name : '';
      const id =
        typeof fnCall.id === 'string' && fnCall.id ? fnCall.id : `call_${name || 'fn'}_${++nextCallSeq.value}`;
      const queue = callIdQueueByName.get(name) ?? [];
      queue.push(id);
      callIdQueueByName.set(name, queue);
      blocks.push({
        type: 'tool_use',
        id,
        name,
        input: parseToolArgsObject(fnCall.args),
      });
      continue;
    }

    const fnResp = asRecord(part.functionResponse ?? part.function_response);
    if (fnResp) {
      const name = typeof fnResp.name === 'string' ? fnResp.name : '';
      const queue = callIdQueueByName.get(name);
      const matchedId = queue && queue.length > 0 ? queue.shift() : undefined;
      const toolUseId = (typeof fnResp.id === 'string' && fnResp.id) || matchedId || name || `call_${++nextCallSeq.value}`;
      const { content, isError } = decodeGeminiFunctionResponseText(fnResp.response);
      blocks.push({
        type: 'tool_result',
        toolUseId,
        content,
        ...(isError ? { isError: true } : {}),
        ...(name ? { name } : {}),
      });
      continue;
    }

    const inlineData = asRecord(part.inlineData ?? part.inline_data);
    if (inlineData && typeof inlineData.data === 'string') {
      const mediaType =
        (typeof inlineData.mimeType === 'string' && inlineData.mimeType) ||
        (typeof inlineData.mime_type === 'string' && inlineData.mime_type) ||
        'image/png';
      blocks.push({ type: 'image', mediaType, data: inlineData.data });
      continue;
    }

    const fileData = asRecord(part.fileData ?? part.file_data);
    if (fileData) {
      const url =
        (typeof fileData.fileUri === 'string' && fileData.fileUri) ||
        (typeof fileData.file_uri === 'string' && fileData.file_uri) ||
        '';
      if (url) {
        const mediaType =
          (typeof fileData.mimeType === 'string' && fileData.mimeType) ||
          (typeof fileData.mime_type === 'string' && fileData.mime_type) ||
          'image/*';
        blocks.push({ type: 'image', mediaType, url });
      }
    }
  }
  return blocks;
}

function decodeGeminiRequest(req: Record<string, unknown>, fallbackModel?: string, fallbackStream?: boolean): CanonicalRequest {
  const model = (typeof req.model === 'string' && req.model.trim()) || fallbackModel || '';
  const sysObj = asRecord(req.systemInstruction ?? req.system_instruction);
  const system = sysObj && Array.isArray(sysObj.parts) ? extractTextOnly(sysObj.parts) || undefined : undefined;

  const callIdQueueByName = new Map<string, string[]>();
  const nextCallSeq = { value: 0 };
  const messages: CanonicalMessage[] = [];

  for (const rawContent of Array.isArray(req.contents) ? req.contents : []) {
    const contentObj = asRecord(rawContent);
    if (!contentObj) continue;
    const role = contentObj.role === 'model' || contentObj.role === 'assistant' ? 'assistant' : 'user';
    const parts = Array.isArray(contentObj.parts) ? contentObj.parts : [];
    const blocks = decodeGeminiParts(parts, callIdQueueByName, nextCallSeq);
    if (blocks.length > 0) {
      messages.push({ role, content: blocks });
    }
  }

  let tools: CanonicalTool[] | undefined;
  if (Array.isArray(req.tools)) {
    const parsedTools: CanonicalTool[] = [];
    for (const rawToolGroup of req.tools) {
      const group = asRecord(rawToolGroup);
      const decls = group?.functionDeclarations ?? group?.function_declarations;
      if (!Array.isArray(decls)) continue;
      for (const rawDecl of decls) {
        const decl = asRecord(rawDecl);
        if (!decl) continue;
        const name = typeof decl.name === 'string' ? decl.name.trim() : '';
        if (!name) continue;
        parsedTools.push({
          name,
          ...(typeof decl.description === 'string' && decl.description ? { description: decl.description } : {}),
          inputSchema: asRecord(decl.parameters ?? decl.parametersJsonSchema) ?? { type: 'object', properties: {} },
        });
      }
    }
    if (parsedTools.length > 0) tools = parsedTools;
  }

  let toolChoice: CanonicalToolChoice | undefined;
  const toolConfig = asRecord(req.toolConfig ?? req.tool_config);
  const fnCfg = asRecord(toolConfig?.functionCallingConfig ?? toolConfig?.function_calling_config);
  if (fnCfg) {
    const mode = typeof fnCfg.mode === 'string' ? fnCfg.mode.toUpperCase() : '';
    const allowed = Array.isArray(fnCfg.allowedFunctionNames ?? fnCfg.allowed_function_names)
      ? ((fnCfg.allowedFunctionNames ?? fnCfg.allowed_function_names) as unknown[]).filter(
          (n): n is string => typeof n === 'string' && n.length > 0,
        )
      : [];
    if (mode === 'NONE') toolChoice = { type: 'none' };
    else if (mode === 'AUTO') toolChoice = { type: 'auto' };
    else if (mode === 'ANY') {
      toolChoice = allowed.length === 1 ? { type: 'tool', name: allowed[0]! } : { type: 'any' };
    }
  }

  const genCfg = asRecord(req.generationConfig ?? req.generation_config);
  const maxTokensRaw = genCfg?.maxOutputTokens ?? genCfg?.max_output_tokens;
  const topPRaw = genCfg?.topP ?? genCfg?.top_p;
  const stopSeqRaw = genCfg?.stopSequences ?? genCfg?.stop_sequences;
  const stopSequences = Array.isArray(stopSeqRaw)
    ? stopSeqRaw.filter((s): s is string => typeof s === 'string')
    : undefined;

  const thinkingCfg = asRecord(genCfg?.thinkingConfig ?? genCfg?.thinking_config);
  let thinking: CanonicalThinkingConfig | undefined;
  if (thinkingCfg) {
    const budget = thinkingCfg.thinkingBudget ?? thinkingCfg.thinking_budget;
    const level = thinkingCfg.thinkingLevel ?? thinkingCfg.thinking_level;
    const includeThoughts = thinkingCfg.includeThoughts ?? thinkingCfg.include_thoughts;
    if (includeThoughts !== false || typeof budget === 'number' || typeof level === 'string') {
      thinking = {
        enabled: true,
        ...(typeof budget === 'number' ? { budgetTokens: budget } : {}),
        ...(typeof level === 'string' && level ? { effort: level } : {}),
      };
    }
  }

  return {
    model,
    ...(system ? { system } : {}),
    messages,
    ...(tools ? { tools } : {}),
    ...(toolChoice ? { toolChoice } : {}),
    ...(typeof maxTokensRaw === 'number' && Number.isFinite(maxTokensRaw) ? { maxTokens: maxTokensRaw } : {}),
    ...(typeof genCfg?.temperature === 'number' && Number.isFinite(genCfg.temperature)
      ? { temperature: genCfg.temperature }
      : {}),
    ...(typeof topPRaw === 'number' && Number.isFinite(topPRaw) ? { topP: topPRaw } : {}),
    ...(stopSequences && stopSequences.length > 0 ? { stopSequences } : {}),
    stream: typeof req.stream === 'boolean' ? req.stream : Boolean(fallbackStream),
    ...(thinking ? { thinking } : {}),
  };
}

export function decodeRequest(
  protocol: ProviderProtocol,
  body: Record<string, unknown> | Buffer | string,
  opts?: { readonly model?: string; readonly stream?: boolean },
): CanonicalRequest {
  const obj = parseJsonInput(body);
  switch (protocol) {
    case 'anthropic':
      return decodeAnthropicRequest(obj, opts?.model, opts?.stream);
    case 'openai-chat':
      return decodeOpenAiChatRequest(obj, opts?.model, opts?.stream);
    case 'openai-responses':
      return decodeOpenAiResponsesRequest(obj, opts?.model, opts?.stream);
    case 'gemini':
      return decodeGeminiRequest(obj, opts?.model, opts?.stream);
  }
}

// ────────────────────────────────────────────────────────────
// Request Encoders
// ────────────────────────────────────────────────────────────

function encodeAnthropicContentBlocks(
  blocks: readonly CanonicalContentBlock[],
  forResponse: boolean,
): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const block of blocks) {
    switch (block.type) {
      case 'text':
        out.push({ type: 'text', text: block.text });
        break;
      case 'thinking':
        if (block.redacted && (block.encryptedContent || block.signature)) {
          out.push({
            type: 'redacted_thinking',
            data: block.encryptedContent ?? block.signature,
          });
        } else {
          const sig = block.signature ?? block.encryptedContent ?? (forResponse ? 'hd-gateway' : undefined);
          out.push({
            type: 'thinking',
            thinking: block.thinking,
            ...(sig ? { signature: sig } : {}),
          });
        }
        break;
      case 'tool_use':
        out.push({
          type: 'tool_use',
          id: block.id,
          name: block.name,
          input: block.input,
        });
        break;
      case 'tool_result':
        out.push({
          type: 'tool_result',
          tool_use_id: block.toolUseId,
          content: block.content,
          ...(block.isError ? { is_error: true } : {}),
        });
        break;
      case 'image':
        if (block.data) {
          out.push({
            type: 'image',
            source: {
              type: 'base64',
              media_type: block.mediaType || 'image/png',
              data: block.data,
            },
          });
        } else if (block.url) {
          out.push({
            type: 'image',
            source: {
              type: 'url',
              url: block.url,
            },
          });
        }
        break;
    }
  }
  return out;
}

function encodeAnthropicRequest(canonical: CanonicalRequest): Record<string, unknown> {
  const messages = canonical.messages.map((msg) => ({
    role: msg.role,
    content: encodeAnthropicContentBlocks(msg.content, false),
  }));

  const out: Record<string, unknown> = {
    model: canonical.model,
    max_tokens: canonical.maxTokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS,
    messages,
  };

  if (canonical.system) {
    out.system = canonical.system;
  }

  if (canonical.tools && canonical.tools.length > 0) {
    out.tools = canonical.tools.map((t) => ({
      name: t.name,
      ...(t.description ? { description: t.description } : {}),
      input_schema: t.inputSchema,
    }));
  }

  if (canonical.toolChoice && out.tools) {
    switch (canonical.toolChoice.type) {
      case 'auto':
        out.tool_choice = { type: 'auto' };
        break;
      case 'none':
        out.tool_choice = { type: 'none' };
        break;
      case 'any':
        out.tool_choice = { type: 'any' };
        break;
      case 'tool':
        out.tool_choice = { type: 'tool', name: canonical.toolChoice.name };
        break;
    }
  }

  if (canonical.temperature !== undefined) out.temperature = canonical.temperature;
  if (canonical.topP !== undefined) out.top_p = canonical.topP;
  if (canonical.stopSequences && canonical.stopSequences.length > 0) {
    out.stop_sequences = [...canonical.stopSequences];
  }
  if (canonical.thinking?.enabled) {
    out.thinking = {
      type: 'enabled',
      ...(canonical.thinking.budgetTokens !== undefined ? { budget_tokens: canonical.thinking.budgetTokens } : {}),
    };
  }
  if (canonical.stream) {
    out.stream = true;
  }
  return out;
}

function encodeOpenAiChatRequest(canonical: CanonicalRequest): Record<string, unknown> {
  const isReasoning = isReasoningOpenAiModelId(canonical.model);
  const messages: Record<string, unknown>[] = [];

  if (canonical.system) {
    messages.push({ role: 'system', content: canonical.system });
  }

  for (const msg of canonical.messages) {
    if (msg.role === 'user') {
      const userParts: Record<string, unknown>[] = [];
      const textParts: string[] = [];
      let hasImage = false;

      for (const block of msg.content) {
        if (block.type === 'tool_result') {
          messages.push({
            role: 'tool',
            tool_call_id: block.toolUseId,
            content: block.content,
          });
        } else if (block.type === 'text') {
          textParts.push(block.text);
          userParts.push({ type: 'text', text: block.text });
        } else if (block.type === 'image') {
          const url = imageToUrlString(block);
          if (url) {
            hasImage = true;
            userParts.push({ type: 'image_url', image_url: { url } });
          }
        }
      }

      if (hasImage && userParts.length > 0) {
        messages.push({ role: 'user', content: userParts });
      } else if (textParts.length > 0) {
        messages.push({ role: 'user', content: textParts.join('\n') });
      }
      continue;
    }

    // assistant
    const thinkingBlocks: Extract<CanonicalContentBlock, { readonly type: 'thinking' }>[] = [];
    const textParts: string[] = [];
    const toolCalls: Record<string, unknown>[] = [];

    for (const block of msg.content) {
      if (block.type === 'thinking') {
        thinkingBlocks.push(block);
      } else if (block.type === 'text') {
        textParts.push(block.text);
      } else if (block.type === 'tool_use') {
        toolCalls.push({
          id: block.id,
          type: 'function',
          function: {
            name: block.name,
            arguments: JSON.stringify(block.input),
          },
        });
      }
    }

    const text = textParts.join('\n');
    const reasoningFields = encodeOpenAiChatReasoningFields(thinkingBlocks);
    const assistantMsg: Record<string, unknown> = {
      role: 'assistant',
      content: text || (toolCalls.length > 0 ? null : ''),
      ...reasoningFields,
      ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
    };
    messages.push(assistantMsg);
  }

  const out: Record<string, unknown> = {
    model: canonical.model,
    messages,
  };

  if (canonical.tools && canonical.tools.length > 0) {
    out.tools = canonical.tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        ...(t.description ? { description: t.description } : {}),
        parameters: sanitizeJsonSchemaForOpenAi(t.inputSchema),
      },
    }));
  }

  if (canonical.toolChoice && out.tools) {
    switch (canonical.toolChoice.type) {
      case 'auto':
        out.tool_choice = 'auto';
        break;
      case 'none':
        out.tool_choice = 'none';
        break;
      case 'any':
        out.tool_choice = 'required';
        break;
      case 'tool':
        out.tool_choice = { type: 'function', function: { name: canonical.toolChoice.name } };
        break;
    }
  }

  if (canonical.maxTokens !== undefined) {
    if (isReasoning) out.max_completion_tokens = canonical.maxTokens;
    else out.max_tokens = canonical.maxTokens;
  }

  if (!isReasoning) {
    if (canonical.temperature !== undefined) out.temperature = canonical.temperature;
    if (canonical.topP !== undefined) out.top_p = canonical.topP;
  }

  if (canonical.stopSequences && canonical.stopSequences.length > 0) {
    out.stop = [...canonical.stopSequences];
  }

  if (canonical.thinking?.enabled && canonical.thinking.effort) {
    out.reasoning_effort = canonical.thinking.effort;
  }

  if (canonical.stream) {
    out.stream = true;
    out.stream_options = { include_usage: true };
  }

  return out;
}

function encodeOpenAiResponsesRequest(canonical: CanonicalRequest): Record<string, unknown> {
  const isReasoning = isReasoningOpenAiModelId(canonical.model);
  const input: Record<string, unknown>[] = [];

  for (const msg of canonical.messages) {
    if (msg.role === 'user') {
      const userParts: Record<string, unknown>[] = [];
      for (const block of msg.content) {
        if (block.type === 'tool_result') {
          input.push({
            type: 'function_call_output',
            call_id: block.toolUseId,
            output: block.content,
          });
        } else if (block.type === 'text') {
          userParts.push({ type: 'input_text', text: block.text });
        } else if (block.type === 'image') {
          const url = imageToUrlString(block);
          if (url) userParts.push({ type: 'input_image', image_url: url });
        }
      }
      if (userParts.length > 0) {
        input.push({ type: 'message', role: 'user', content: userParts });
      }
      continue;
    }

    // assistant
    const pendingTexts: Record<string, unknown>[] = [];
    const flushTexts = (): void => {
      if (pendingTexts.length > 0) {
        input.push({ type: 'message', role: 'assistant', content: [...pendingTexts] });
        pendingTexts.length = 0;
      }
    };

    for (const block of msg.content) {
      if (block.type === 'thinking') {
        flushTexts();
        const encrypted = block.encryptedContent ?? block.signature;
        input.push({
          type: 'reasoning',
          summary: block.thinking ? [{ type: 'summary_text', text: block.thinking }] : [],
          ...(encrypted ? { encrypted_content: encrypted } : {}),
        });
      } else if (block.type === 'text') {
        pendingTexts.push({ type: 'output_text', text: block.text });
      } else if (block.type === 'tool_use') {
        flushTexts();
        input.push({
          type: 'function_call',
          call_id: block.id,
          name: block.name,
          arguments: JSON.stringify(block.input),
        });
      }
    }
    flushTexts();
  }

  const out: Record<string, unknown> = {
    model: canonical.model,
    input,
    store: false,
  };

  if (canonical.system) {
    out.instructions = canonical.system;
  }

  if (canonical.tools && canonical.tools.length > 0) {
    out.tools = canonical.tools.map((t) => ({
      type: 'function',
      name: t.name,
      ...(t.description ? { description: t.description } : {}),
      parameters: sanitizeJsonSchemaForOpenAi(t.inputSchema),
    }));
  }

  if (canonical.toolChoice && out.tools) {
    switch (canonical.toolChoice.type) {
      case 'auto':
        out.tool_choice = 'auto';
        break;
      case 'none':
        out.tool_choice = 'none';
        break;
      case 'any':
        out.tool_choice = 'required';
        break;
      case 'tool':
        out.tool_choice = { type: 'function', name: canonical.toolChoice.name };
        break;
    }
  }

  if (canonical.maxTokens !== undefined) {
    out.max_output_tokens = canonical.maxTokens;
  }

  if (!isReasoning) {
    if (canonical.temperature !== undefined) out.temperature = canonical.temperature;
    if (canonical.topP !== undefined) out.top_p = canonical.topP;
  }

  if (canonical.thinking?.enabled) {
    out.reasoning = {
      ...(canonical.thinking.effort ? { effort: canonical.thinking.effort } : {}),
      summary: 'auto',
    };
    out.include = ['reasoning.encrypted_content'];
  }

  if (canonical.stream) {
    out.stream = true;
  }

  return out;
}

function encodeGeminiParts(
  blocks: readonly CanonicalContentBlock[],
  toolNameById: Map<string, string>,
): Record<string, unknown>[] {
  const parts: Record<string, unknown>[] = [];
  for (const block of blocks) {
    switch (block.type) {
      case 'thinking': {
        const sig = block.signature ?? block.encryptedContent;
        parts.push({
          thought: true,
          text: block.thinking,
          ...(sig ? { thoughtSignature: sig } : {}),
        });
        break;
      }
      case 'text':
        parts.push({ text: block.text });
        break;
      case 'tool_use':
        toolNameById.set(block.id, block.name);
        parts.push({
          functionCall: {
            id: block.id,
            name: block.name,
            args: block.input,
          },
        });
        break;
      case 'tool_result': {
        const name = block.name ?? toolNameById.get(block.toolUseId) ?? block.toolUseId;
        parts.push({
          functionResponse: {
            id: block.toolUseId,
            name,
            response: block.isError ? { error: block.content } : { result: block.content },
          },
        });
        break;
      }
      case 'image':
        if (block.data) {
          parts.push({
            inlineData: {
              mimeType: block.mediaType || 'image/png',
              data: block.data,
            },
          });
        } else if (block.url) {
          parts.push({
            fileData: {
              mimeType: block.mediaType || 'image/*',
              fileUri: block.url,
            },
          });
        }
        break;
    }
  }
  return parts;
}

function encodeGeminiRequest(canonical: CanonicalRequest): Record<string, unknown> {
  const toolNameById = new Map<string, string>();
  const contents: Record<string, unknown>[] = [];

  for (const msg of canonical.messages) {
    const parts = encodeGeminiParts(msg.content, toolNameById);
    if (parts.length > 0) {
      contents.push({
        role: msg.role === 'assistant' ? 'model' : 'user',
        parts,
      });
    }
  }

  const out: Record<string, unknown> = { contents };

  if (canonical.system) {
    out.systemInstruction = { parts: [{ text: canonical.system }] };
  }

  if (canonical.tools && canonical.tools.length > 0) {
    out.tools = [
      {
        functionDeclarations: canonical.tools.map((t) => ({
          name: t.name,
          ...(t.description ? { description: t.description } : {}),
          parameters: sanitizeJsonSchemaForGemini(t.inputSchema),
        })),
      },
    ];
  }

  if (canonical.toolChoice && out.tools) {
    switch (canonical.toolChoice.type) {
      case 'auto':
        out.toolConfig = { functionCallingConfig: { mode: 'AUTO' } };
        break;
      case 'none':
        out.toolConfig = { functionCallingConfig: { mode: 'NONE' } };
        break;
      case 'any':
        out.toolConfig = { functionCallingConfig: { mode: 'ANY' } };
        break;
      case 'tool':
        out.toolConfig = {
          functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [canonical.toolChoice.name] },
        };
        break;
    }
  }

  const generationConfig: Record<string, unknown> = {};
  if (canonical.maxTokens !== undefined) generationConfig.maxOutputTokens = canonical.maxTokens;
  if (canonical.temperature !== undefined) generationConfig.temperature = canonical.temperature;
  if (canonical.topP !== undefined) generationConfig.topP = canonical.topP;
  if (canonical.stopSequences && canonical.stopSequences.length > 0) {
    generationConfig.stopSequences = [...canonical.stopSequences];
  }
  if (canonical.thinking?.enabled) {
    generationConfig.thinkingConfig = {
      includeThoughts: true,
      ...(canonical.thinking.budgetTokens !== undefined ? { thinkingBudget: canonical.thinking.budgetTokens } : {}),
      ...(canonical.thinking.effort ? { thinkingLevel: canonical.thinking.effort } : {}),
    };
  }
  if (Object.keys(generationConfig).length > 0) {
    out.generationConfig = generationConfig;
  }

  return out;
}

export function encodeRequest(protocol: ProviderProtocol, canonical: CanonicalRequest): Record<string, unknown> {
  switch (protocol) {
    case 'anthropic':
      return encodeAnthropicRequest(canonical);
    case 'openai-chat':
      return encodeOpenAiChatRequest(canonical);
    case 'openai-responses':
      return encodeOpenAiResponsesRequest(canonical);
    case 'gemini':
      return encodeGeminiRequest(canonical);
  }
}

// ────────────────────────────────────────────────────────────
// Non-Streaming Response Decoders & Encoders
// ────────────────────────────────────────────────────────────

function decodeAnthropicResponse(resp: Record<string, unknown>, fallbackModel: string): CanonicalResponse {
  const id = typeof resp.id === 'string' && resp.id ? resp.id : `msg_${randomUUID().replace(/-/gu, '')}`;
  const model = typeof resp.model === 'string' && resp.model ? resp.model : fallbackModel;
  const content = decodeAnthropicBlocks(resp.content);
  const hasToolCalls = content.some((b) => b.type === 'tool_use');
  const stopReason = mapAnthropicStopReason(resp.stop_reason, hasToolCalls);
  const u = asRecord(resp.usage);
  const usage: CanonicalUsage = {
    inputTokens: typeof u?.input_tokens === 'number' ? u.input_tokens : 0,
    outputTokens: typeof u?.output_tokens === 'number' ? u.output_tokens : 0,
    ...(typeof u?.cache_read_input_tokens === 'number' ? { cacheReadTokens: u.cache_read_input_tokens } : {}),
    ...(typeof u?.cache_creation_input_tokens === 'number' ? { cacheWriteTokens: u.cache_creation_input_tokens } : {}),
  };
  return { id, model, content, stopReason, usage };
}

function decodeOpenAiChatResponse(resp: Record<string, unknown>, fallbackModel: string): CanonicalResponse {
  const choices = Array.isArray(resp.choices) ? resp.choices : [];
  const errMsg = extractOpenAiErrorMessage(resp.error);
  if (errMsg && choices.length === 0) throw new Error(errMsg);

  const id = typeof resp.id === 'string' && resp.id ? resp.id : `chatcmpl_${randomUUID().replace(/-/gu, '')}`;
  const model = typeof resp.model === 'string' && resp.model ? resp.model : fallbackModel;
  const choice0 = asRecord(choices[0]);
  const msg = asRecord(choice0?.message) ?? {};

  const content: CanonicalContentBlock[] = [...decodeOpenAiChatReasoningBlocks(msg)];
  if (typeof msg.content === 'string' && msg.content.length > 0) {
    content.push({ type: 'text', text: msg.content });
  } else if (Array.isArray(msg.content)) {
    const text = extractTextOnly(msg.content);
    if (text) content.push({ type: 'text', text });
  }

  if (Array.isArray(msg.tool_calls)) {
    for (const rawTc of msg.tool_calls) {
      const tc = asRecord(rawTc);
      if (!tc) continue;
      const fn = asRecord(tc.function);
      const tcId = typeof tc.id === 'string' && tc.id ? tc.id : `call_${randomUUID().slice(0, 12)}`;
      const name = typeof fn?.name === 'string' ? fn.name : '';
      content.push({
        type: 'tool_use',
        id: tcId,
        name,
        input: parseToolArgsObject(fn?.arguments),
      });
    }
  }

  const hasToolCalls = content.some((b) => b.type === 'tool_use');
  const stopReason = mapOpenAiFinishReason(choice0?.finish_reason, hasToolCalls);
  const u = asRecord(resp.usage);
  const promptDetails = asRecord(u?.prompt_tokens_details);
  const completionDetails = asRecord(u?.completion_tokens_details);
  const usage: CanonicalUsage = {
    inputTokens: typeof u?.prompt_tokens === 'number' ? u.prompt_tokens : 0,
    outputTokens: typeof u?.completion_tokens === 'number' ? u.completion_tokens : 0,
    ...(typeof promptDetails?.cached_tokens === 'number' ? { cacheReadTokens: promptDetails.cached_tokens } : {}),
    ...(typeof completionDetails?.reasoning_tokens === 'number'
      ? { reasoningTokens: completionDetails.reasoning_tokens }
      : {}),
  };
  return { id, model, content, stopReason, usage };
}

function decodeOpenAiResponsesResponse(resp: Record<string, unknown>, fallbackModel: string): CanonicalResponse {
  const errMsg = extractOpenAiErrorMessage(resp.error);
  if (errMsg || resp.status === 'failed') {
    throw new Error(errMsg ?? 'Upstream OpenAI Responses request failed');
  }

  const id = typeof resp.id === 'string' && resp.id ? resp.id : `resp_${randomUUID().replace(/-/gu, '')}`;
  const model = typeof resp.model === 'string' && resp.model ? resp.model : fallbackModel;
  const content: CanonicalContentBlock[] = [];

  for (const rawItem of Array.isArray(resp.output) ? resp.output : []) {
    const item = asRecord(rawItem);
    if (!item) continue;
    if (item.type === 'reasoning') {
      const block = decodeResponsesReasoningItem(item);
      if (block) content.push(block);
    } else if (item.type === 'message') {
      const text = extractTextOnly(item.content);
      if (text) content.push({ type: 'text', text });
    } else if (item.type === 'function_call') {
      const callId =
        (typeof item.call_id === 'string' && item.call_id) ||
        (typeof item.id === 'string' && item.id) ||
        `call_${randomUUID().slice(0, 12)}`;
      const name = typeof item.name === 'string' ? item.name : '';
      content.push({
        type: 'tool_use',
        id: callId,
        name,
        input: parseToolArgsObject(item.arguments),
      });
    }
  }

  if (content.length === 0 && typeof resp.output_text === 'string' && resp.output_text) {
    content.push({ type: 'text', text: resp.output_text });
  }

  const hasToolCalls = content.some((b) => b.type === 'tool_use');
  const incomplete = asRecord(resp.incomplete_details);
  const stopReason = mapOpenAiFinishReason(incomplete?.reason, hasToolCalls);
  const u = asRecord(resp.usage);
  const inDetails = asRecord(u?.input_tokens_details);
  const outDetails = asRecord(u?.output_tokens_details);
  const usage: CanonicalUsage = {
    inputTokens: typeof u?.input_tokens === 'number' ? u.input_tokens : 0,
    outputTokens: typeof u?.output_tokens === 'number' ? u.output_tokens : 0,
    ...(typeof inDetails?.cached_tokens === 'number' ? { cacheReadTokens: inDetails.cached_tokens } : {}),
    ...(typeof outDetails?.reasoning_tokens === 'number' ? { reasoningTokens: outDetails.reasoning_tokens } : {}),
  };
  return { id, model, content, stopReason, usage };
}

function decodeGeminiResponse(resp: Record<string, unknown>, fallbackModel: string): CanonicalResponse {
  const errObj = asRecord(resp.error);
  if (errObj) {
    const msg = typeof errObj.message === 'string' ? errObj.message : JSON.stringify(errObj);
    throw new Error(msg);
  }

  const id =
    typeof resp.responseId === 'string' && resp.responseId ? resp.responseId : `gem_${randomUUID().replace(/-/gu, '')}`;
  const model =
    typeof resp.modelVersion === 'string' && resp.modelVersion ? resp.modelVersion : fallbackModel;
  const candidates = Array.isArray(resp.candidates) ? resp.candidates : [];
  const cand0 = asRecord(candidates[0]);
  const candContent = asRecord(cand0?.content);
  const parts = Array.isArray(candContent?.parts) ? candContent.parts : [];
  const content = decodeGeminiParts(parts, new Map(), { value: 0 });
  const hasToolCalls = content.some((b) => b.type === 'tool_use');
  const stopReason = mapGeminiFinishReason(cand0?.finishReason, hasToolCalls);

  const u = asRecord(resp.usageMetadata ?? resp.usage_metadata);
  const usage: CanonicalUsage = {
    inputTokens: typeof u?.promptTokenCount === 'number' ? u.promptTokenCount : 0,
    outputTokens: typeof u?.candidatesTokenCount === 'number' ? u.candidatesTokenCount : 0,
    ...(typeof u?.cachedContentTokenCount === 'number' ? { cacheReadTokens: u.cachedContentTokenCount } : {}),
    ...(typeof u?.thoughtsTokenCount === 'number' ? { reasoningTokens: u.thoughtsTokenCount } : {}),
  };
  return { id, model, content, stopReason, usage };
}

export function decodeResponse(
  protocol: ProviderProtocol,
  payload: Record<string, unknown> | Buffer | string,
  opts?: { readonly fallbackModel?: string },
): CanonicalResponse {
  const obj = parseJsonInput(payload);
  const fallbackModel = opts?.fallbackModel ?? '';
  switch (protocol) {
    case 'anthropic':
      return decodeAnthropicResponse(obj, fallbackModel);
    case 'openai-chat':
      return decodeOpenAiChatResponse(obj, fallbackModel);
    case 'openai-responses':
      return decodeOpenAiResponsesResponse(obj, fallbackModel);
    case 'gemini':
      return decodeGeminiResponse(obj, fallbackModel);
  }
}

function encodeAnthropicResponse(canonical: CanonicalResponse): Record<string, unknown> {
  const content = encodeAnthropicContentBlocks(canonical.content, true);
  if (content.length === 0) content.push({ type: 'text', text: '' });
  return {
    id: canonical.id,
    type: 'message',
    role: 'assistant',
    model: canonical.model,
    content,
    stop_reason: mapCanonicalStopReasonToAnthropic(canonical.stopReason),
    stop_sequence: null,
    usage: {
      input_tokens: canonical.usage.inputTokens,
      output_tokens: canonical.usage.outputTokens,
      ...(canonical.usage.cacheReadTokens !== undefined
        ? { cache_read_input_tokens: canonical.usage.cacheReadTokens }
        : {}),
      ...(canonical.usage.cacheWriteTokens !== undefined
        ? { cache_creation_input_tokens: canonical.usage.cacheWriteTokens }
        : {}),
    },
  };
}

function encodeOpenAiChatResponse(canonical: CanonicalResponse): Record<string, unknown> {
  const thinkingBlocks: Extract<CanonicalContentBlock, { readonly type: 'thinking' }>[] = [];
  const textParts: string[] = [];
  const toolCalls: Record<string, unknown>[] = [];

  for (const block of canonical.content) {
    if (block.type === 'thinking') {
      thinkingBlocks.push(block);
    } else if (block.type === 'text') {
      textParts.push(block.text);
    } else if (block.type === 'tool_use') {
      toolCalls.push({
        id: block.id,
        type: 'function',
        function: {
          name: block.name,
          arguments: JSON.stringify(block.input),
        },
      });
    }
  }

  const text = textParts.join('\n');
  const reasoningFields = encodeOpenAiChatReasoningFields(thinkingBlocks);
  const message: Record<string, unknown> = {
    role: 'assistant',
    content: text || (toolCalls.length > 0 ? null : ''),
    ...reasoningFields,
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
  };

  return {
    id: canonical.id,
    object: 'chat.completion',
    created: 0,
    model: canonical.model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: mapCanonicalStopReasonToOpenAiChat(canonical.stopReason),
      },
    ],
    usage: {
      prompt_tokens: canonical.usage.inputTokens,
      completion_tokens: canonical.usage.outputTokens,
      total_tokens: canonical.usage.inputTokens + canonical.usage.outputTokens,
      ...(canonical.usage.cacheReadTokens !== undefined
        ? { prompt_tokens_details: { cached_tokens: canonical.usage.cacheReadTokens } }
        : {}),
      ...(canonical.usage.reasoningTokens !== undefined
        ? { completion_tokens_details: { reasoning_tokens: canonical.usage.reasoningTokens } }
        : {}),
    },
  };
}

function encodeOpenAiResponsesResponse(canonical: CanonicalResponse): Record<string, unknown> {
  const output: Record<string, unknown>[] = [];
  const textParts: string[] = [];
  let itemSeq = 0;

  for (const block of canonical.content) {
    if (block.type === 'thinking') {
      const enc = block.encryptedContent ?? block.signature;
      output.push({
        type: 'reasoning',
        id: `rs_${++itemSeq}`,
        summary: block.thinking ? [{ type: 'summary_text', text: block.thinking }] : [],
        ...(enc ? { encrypted_content: enc } : {}),
      });
    } else if (block.type === 'text') {
      textParts.push(block.text);
      output.push({
        type: 'message',
        id: `msg_${++itemSeq}`,
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: block.text, annotations: [] }],
      });
    } else if (block.type === 'tool_use') {
      output.push({
        type: 'function_call',
        id: `fc_${++itemSeq}`,
        call_id: block.id,
        name: block.name,
        arguments: JSON.stringify(block.input),
        status: 'completed',
      });
    }
  }

  const isMaxTokens = canonical.stopReason === 'max_tokens';
  return {
    id: canonical.id,
    object: 'response',
    status: isMaxTokens ? 'incomplete' : 'completed',
    ...(isMaxTokens ? { incomplete_details: { reason: 'max_output_tokens' } } : {}),
    model: canonical.model,
    output,
    ...(textParts.length > 0 ? { output_text: textParts.join('\n') } : {}),
    usage: {
      input_tokens: canonical.usage.inputTokens,
      output_tokens: canonical.usage.outputTokens,
      total_tokens: canonical.usage.inputTokens + canonical.usage.outputTokens,
      ...(canonical.usage.cacheReadTokens !== undefined
        ? { input_tokens_details: { cached_tokens: canonical.usage.cacheReadTokens } }
        : {}),
      ...(canonical.usage.reasoningTokens !== undefined
        ? { output_tokens_details: { reasoning_tokens: canonical.usage.reasoningTokens } }
        : {}),
    },
  };
}

function encodeGeminiResponse(canonical: CanonicalResponse): Record<string, unknown> {
  const parts = encodeGeminiParts(canonical.content, new Map());
  return {
    responseId: canonical.id,
    modelVersion: canonical.model,
    candidates: [
      {
        index: 0,
        content: {
          role: 'model',
          parts,
        },
        finishReason: mapCanonicalStopReasonToGemini(canonical.stopReason),
      },
    ],
    usageMetadata: {
      promptTokenCount: canonical.usage.inputTokens,
      candidatesTokenCount: canonical.usage.outputTokens,
      totalTokenCount: canonical.usage.inputTokens + canonical.usage.outputTokens,
      ...(canonical.usage.cacheReadTokens !== undefined
        ? { cachedContentTokenCount: canonical.usage.cacheReadTokens }
        : {}),
      ...(canonical.usage.reasoningTokens !== undefined
        ? { thoughtsTokenCount: canonical.usage.reasoningTokens }
        : {}),
    },
  };
}

export function encodeResponse(protocol: ProviderProtocol, canonical: CanonicalResponse): Record<string, unknown> {
  switch (protocol) {
    case 'anthropic':
      return encodeAnthropicResponse(canonical);
    case 'openai-chat':
      return encodeOpenAiChatResponse(canonical);
    case 'openai-responses':
      return encodeOpenAiResponsesResponse(canonical);
    case 'gemini':
      return encodeGeminiResponse(canonical);
  }
}

// ────────────────────────────────────────────────────────────
// Streaming SSE Decoders & Encoders
// ────────────────────────────────────────────────────────────

interface ParsedSseFrame {
  readonly event?: string;
  readonly data: string;
}

class SseFrameParser {
  private lineBuffer = '';
  private currentEvent: string | undefined;
  private dataLines: string[] = [];

  push(chunk: string): ParsedSseFrame[] {
    const frames: ParsedSseFrame[] = [];
    this.lineBuffer += chunk;
    let nlIdx: number;
    while ((nlIdx = this.lineBuffer.indexOf('\n')) >= 0) {
      const rawLine = this.lineBuffer.slice(0, nlIdx);
      this.lineBuffer = this.lineBuffer.slice(nlIdx + 1);
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      this.consumeLine(line, frames);
    }
    return frames;
  }

  flush(): ParsedSseFrame[] {
    const frames: ParsedSseFrame[] = [];
    if (this.lineBuffer.length > 0) {
      const line = this.lineBuffer.endsWith('\r') ? this.lineBuffer.slice(0, -1) : this.lineBuffer;
      this.lineBuffer = '';
      this.consumeLine(line, frames);
    }
    this.emitFrame(frames);
    return frames;
  }

  private consumeLine(line: string, frames: ParsedSseFrame[]): void {
    if (line === '') {
      this.emitFrame(frames);
      return;
    }
    if (line.startsWith(':')) return;
    if (line.startsWith('event:')) {
      this.currentEvent = line.slice(6).trim();
      return;
    }
    if (line.startsWith('data:')) {
      const val = line.slice(5);
      this.dataLines.push(val.startsWith(' ') ? val.slice(1) : val);
    }
  }

  private emitFrame(frames: ParsedSseFrame[]): void {
    if (this.dataLines.length === 0) {
      this.currentEvent = undefined;
      return;
    }
    const data = this.dataLines.join('\n');
    const event = this.currentEvent;
    this.dataLines = [];
    this.currentEvent = undefined;
    frames.push({ ...(event ? { event } : {}), data });
  }
}

interface StreamDecoder {
  decodeFrame(frame: ParsedSseFrame): CanonicalStreamEvent[];
  flush(): CanonicalStreamEvent[];
}

function createAnthropicStreamDecoder(defaultModel: string, defaultId: string): StreamDecoder {
  const toolByBlockIndex = new Map<number, { readonly toolIndex: number; readonly id: string; readonly name: string }>();
  let nextToolIndex = 0;
  let usage: CanonicalUsage | undefined;
  let stopReason: CanonicalStopReason = 'end_turn';
  let sawToolCalls = false;

  return {
    decodeFrame(frame): CanonicalStreamEvent[] {
      const trimmed = frame.data.trim();
      if (!trimmed || trimmed === '[DONE]') return [];
      let parsed: Record<string, unknown> | undefined;
      try {
        parsed = asRecord(JSON.parse(trimmed));
      } catch {
        return [];
      }
      if (!parsed) return [];
      const evType = typeof parsed.type === 'string' ? parsed.type : (frame.event ?? '');
      const events: CanonicalStreamEvent[] = [];

      if (evType === 'message_start') {
        const msg = asRecord(parsed.message);
        const id = typeof msg?.id === 'string' && msg.id ? msg.id : defaultId;
        const model = typeof msg?.model === 'string' && msg.model ? msg.model : defaultModel;
        const u = asRecord(msg?.usage);
        if (u) {
          usage = mergeUsage(usage, {
            ...(typeof u.input_tokens === 'number' ? { inputTokens: u.input_tokens } : {}),
            ...(typeof u.output_tokens === 'number' ? { outputTokens: u.output_tokens } : {}),
            ...(typeof u.cache_read_input_tokens === 'number' ? { cacheReadTokens: u.cache_read_input_tokens } : {}),
            ...(typeof u.cache_creation_input_tokens === 'number'
              ? { cacheWriteTokens: u.cache_creation_input_tokens }
              : {}),
          });
        }
        events.push({ type: 'message_start', id, model, ...(usage ? { usage } : {}) });
      } else if (evType === 'content_block_start') {
        const idx = typeof parsed.index === 'number' ? parsed.index : 0;
        const block = asRecord(parsed.content_block);
        if (block?.type === 'tool_use') {
          const toolIndex = nextToolIndex++;
          const id = typeof block.id === 'string' && block.id ? block.id : `toolu_${toolIndex}`;
          const name = typeof block.name === 'string' ? block.name : '';
          toolByBlockIndex.set(idx, { toolIndex, id, name });
          sawToolCalls = true;
          events.push({ type: 'tool_call_start', index: toolIndex, id, name });
        } else if (block?.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
          const sig = typeof block.signature === 'string' && block.signature ? block.signature : undefined;
          events.push({ type: 'thinking_delta', text: block.thinking, ...(sig ? { signature: sig } : {}) });
        } else if (block?.type === 'redacted_thinking' && typeof block.data === 'string') {
          events.push({ type: 'thinking_delta', text: '', encryptedContent: block.data, redacted: true });
        } else if (block?.type === 'text' && typeof block.text === 'string' && block.text) {
          events.push({ type: 'text_delta', text: block.text });
        }
      } else if (evType === 'content_block_delta') {
        const idx = typeof parsed.index === 'number' ? parsed.index : 0;
        const delta = asRecord(parsed.delta);
        if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
          events.push({ type: 'text_delta', text: delta.text });
        } else if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string') {
          events.push({ type: 'thinking_delta', text: delta.thinking });
        } else if (delta?.type === 'signature_delta' && typeof delta.signature === 'string') {
          events.push({ type: 'thinking_signature', signature: delta.signature });
        } else if (delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
          const meta = toolByBlockIndex.get(idx);
          if (meta) {
            events.push({
              type: 'tool_call_delta',
              index: meta.toolIndex,
              id: meta.id,
              name: meta.name,
              argumentsDelta: delta.partial_json,
            });
          }
        }
      } else if (evType === 'content_block_stop') {
        const idx = typeof parsed.index === 'number' ? parsed.index : 0;
        const meta = toolByBlockIndex.get(idx);
        if (meta) {
          events.push({ type: 'tool_call_end', index: meta.toolIndex, id: meta.id });
        }
      } else if (evType === 'message_delta') {
        const delta = asRecord(parsed.delta);
        if (typeof delta?.stop_reason === 'string' && delta.stop_reason) {
          stopReason = mapAnthropicStopReason(delta.stop_reason, sawToolCalls);
        }
        const u = asRecord(parsed.usage);
        if (u) {
          usage = mergeUsage(usage, {
            ...(typeof u.input_tokens === 'number' ? { inputTokens: u.input_tokens } : {}),
            ...(typeof u.output_tokens === 'number' ? { outputTokens: u.output_tokens } : {}),
            ...(typeof u.cache_read_input_tokens === 'number' ? { cacheReadTokens: u.cache_read_input_tokens } : {}),
            ...(typeof u.cache_creation_input_tokens === 'number'
              ? { cacheWriteTokens: u.cache_creation_input_tokens }
              : {}),
          });
          if (usage) events.push({ type: 'usage', usage });
        }
      } else if (evType === 'message_stop') {
        events.push({
          type: 'message_end',
          stopReason: sawToolCalls && stopReason === 'end_turn' ? 'tool_use' : stopReason,
          ...(usage ? { usage } : {}),
        });
      } else if (evType === 'error') {
        const err = asRecord(parsed.error);
        const msg = typeof err?.message === 'string' ? err.message : 'Anthropic stream error';
        events.push({ type: 'error', message: msg });
      }
      return events;
    },
    flush(): CanonicalStreamEvent[] {
      return [];
    },
  };
}

function createOpenAiChatStreamDecoder(defaultModel: string, defaultId: string): StreamDecoder {
  let started = false;
  let usage: CanonicalUsage | undefined;
  let finishReason = '';
  let sawFinishReason = false;
  let emittedEnd = false;
  let sawToolCalls = false;
  const openTools = new Map<number, { id: string; name: string; started: boolean }>();

  const emitCloseToolsAndEnd = (): CanonicalStreamEvent[] => {
    if (emittedEnd) return [];
    emittedEnd = true;
    const out: CanonicalStreamEvent[] = [];
    for (const [idx, meta] of openTools.entries()) {
      out.push({ type: 'tool_call_end', index: idx, id: meta.id });
    }
    openTools.clear();
    out.push({
      type: 'message_end',
      stopReason: mapOpenAiFinishReason(finishReason, sawToolCalls),
      ...(usage ? { usage } : {}),
    });
    return out;
  };

  return {
    decodeFrame(frame): CanonicalStreamEvent[] {
      const trimmed = frame.data.trim();
      if (!trimmed) return [];
      if (trimmed === '[DONE]') {
        return emitCloseToolsAndEnd();
      }
      let parsed: Record<string, unknown> | undefined;
      try {
        parsed = asRecord(JSON.parse(trimmed));
      } catch {
        return [];
      }
      if (!parsed) return [];
      const events: CanonicalStreamEvent[] = [];

      if (parsed.error) {
        const msg = extractOpenAiErrorMessage(parsed.error) ?? 'OpenAI Chat stream error';
        events.push({ type: 'error', message: msg });
        return events;
      }

      if (!started) {
        started = true;
        const id = typeof parsed.id === 'string' && parsed.id ? parsed.id : defaultId;
        const model = typeof parsed.model === 'string' && parsed.model ? parsed.model : defaultModel;
        events.push({ type: 'message_start', id, model });
      }

      const u = asRecord(parsed.usage);
      if (u) {
        const promptDetails = asRecord(u.prompt_tokens_details);
        const completionDetails = asRecord(u.completion_tokens_details);
        usage = mergeUsage(usage, {
          ...(typeof u.prompt_tokens === 'number' ? { inputTokens: u.prompt_tokens } : {}),
          ...(typeof u.completion_tokens === 'number' ? { outputTokens: u.completion_tokens } : {}),
          ...(typeof promptDetails?.cached_tokens === 'number' ? { cacheReadTokens: promptDetails.cached_tokens } : {}),
          ...(typeof completionDetails?.reasoning_tokens === 'number'
            ? { reasoningTokens: completionDetails.reasoning_tokens }
            : {}),
        });
        if (usage) events.push({ type: 'usage', usage });
      }

      const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
      const choice0 = asRecord(choices[0]);
      if (!choice0) return events;

      const delta = asRecord(choice0.delta);
      if (delta) {
        const reasoningBlocks = decodeOpenAiChatReasoningBlocks(delta);
        for (const rb of reasoningBlocks) {
          if (rb.type !== 'thinking') continue;
          if (!rb.thinking && (rb.signature || rb.encryptedContent) && !rb.redacted) {
            events.push({
              type: 'thinking_signature',
              ...(rb.signature ? { signature: rb.signature } : {}),
              ...(rb.encryptedContent ? { encryptedContent: rb.encryptedContent } : {}),
            });
          } else {
            events.push({
              type: 'thinking_delta',
              text: rb.thinking,
              ...(rb.signature ? { signature: rb.signature } : {}),
              ...(rb.encryptedContent ? { encryptedContent: rb.encryptedContent } : {}),
              ...(rb.redacted ? { redacted: true } : {}),
            });
          }
        }

        if (typeof delta.content === 'string' && delta.content.length > 0) {
          events.push({ type: 'text_delta', text: delta.content });
        }

        if (Array.isArray(delta.tool_calls)) {
          for (let arrIdx = 0; arrIdx < delta.tool_calls.length; arrIdx++) {
            const tc = asRecord(delta.tool_calls[arrIdx]);
            if (!tc) continue;
            const idx = typeof tc.index === 'number' ? tc.index : arrIdx;
            const fn = asRecord(tc.function);
            const incomingId = typeof tc.id === 'string' && tc.id ? tc.id : undefined;
            const incomingName = typeof fn?.name === 'string' && fn.name ? fn.name : undefined;
            const argsChunk = typeof fn?.arguments === 'string' ? fn.arguments : '';

            let existing = openTools.get(idx);
            if (!existing) {
              existing = {
                id: incomingId ?? `call_${idx}`,
                name: incomingName ?? '',
                started: false,
              };
              openTools.set(idx, existing);
              sawToolCalls = true;
              if (existing.name) {
                existing.started = true;
                events.push({ type: 'tool_call_start', index: idx, id: existing.id, name: existing.name });
              }
            } else {
              if (incomingId && !existing.started) existing.id = incomingId;
              if (incomingName && !existing.name) {
                existing.name = incomingName;
                if (!existing.started) {
                  existing.started = true;
                  events.push({ type: 'tool_call_start', index: idx, id: existing.id, name: existing.name });
                }
              }
            }
            if (argsChunk) {
              events.push({
                type: 'tool_call_delta',
                index: idx,
                id: existing.id,
                name: existing.name,
                argumentsDelta: argsChunk,
              });
            }
          }
        }
      }

      if (typeof choice0.finish_reason === 'string' && choice0.finish_reason) {
        finishReason = choice0.finish_reason;
        sawFinishReason = true;
      }

      return events;
    },
    flush(): CanonicalStreamEvent[] {
      if (sawFinishReason && !emittedEnd) {
        return emitCloseToolsAndEnd();
      }
      return [];
    },
  };
}

function createOpenAiResponsesStreamDecoder(defaultModel: string, defaultId: string): StreamDecoder {
  let started = false;
  let usage: CanonicalUsage | undefined;
  let sawToolCalls = false;
  let sawReasoningDelta = false;
  let nextToolIndex = 0;
  const toolByItemId = new Map<
    string,
    { readonly toolIndex: number; readonly id: string; readonly name: string; emittedArgs: boolean; closed: boolean }
  >();

  return {
    decodeFrame(frame): CanonicalStreamEvent[] {
      const trimmed = frame.data.trim();
      if (!trimmed || trimmed === '[DONE]') return [];
      let parsed: Record<string, unknown> | undefined;
      try {
        parsed = asRecord(JSON.parse(trimmed));
      } catch {
        return [];
      }
      if (!parsed) return [];

      const evType = typeof parsed.type === 'string' ? parsed.type : (frame.event ?? '');
      const events: CanonicalStreamEvent[] = [];
      const respObj = asRecord(parsed.response);

      if (evType === 'error' || evType === 'response.failed') {
        const msg = extractOpenAiErrorMessage(respObj?.error ?? parsed.error) ?? 'OpenAI Responses stream error';
        events.push({ type: 'error', message: msg });
        return events;
      }

      if (evType === 'response.created' || evType === 'response.in_progress') {
        if (!started) {
          started = true;
          const id = typeof respObj?.id === 'string' && respObj.id ? respObj.id : defaultId;
          const model = typeof respObj?.model === 'string' && respObj.model ? respObj.model : defaultModel;
          events.push({ type: 'message_start', id, model });
        }
        return events;
      }

      if (!started) {
        started = true;
        const id = typeof respObj?.id === 'string' && respObj.id ? respObj.id : defaultId;
        const model = typeof respObj?.model === 'string' && respObj.model ? respObj.model : defaultModel;
        events.push({ type: 'message_start', id, model });
      }

      if (
        evType === 'response.reasoning_summary_text.delta' ||
        evType === 'response.reasoning_text.delta' ||
        evType === 'response.reasoning.delta'
      ) {
        if (typeof parsed.delta === 'string' && parsed.delta) {
          sawReasoningDelta = true;
          events.push({ type: 'thinking_delta', text: parsed.delta });
        }
      } else if (evType === 'response.output_text.delta') {
        if (typeof parsed.delta === 'string' && parsed.delta) {
          events.push({ type: 'text_delta', text: parsed.delta });
        }
      } else if (evType === 'response.output_item.added') {
        const item = asRecord(parsed.item);
        if (item?.type === 'function_call') {
          const itemId = typeof item.id === 'string' && item.id ? item.id : undefined;
          const callId = (typeof item.call_id === 'string' && item.call_id) || itemId || `call_${nextToolIndex}`;
          const name = typeof item.name === 'string' ? item.name : '';
          const toolIndex = nextToolIndex++;
          const state = { toolIndex, id: callId, name, emittedArgs: false, closed: false };
          if (itemId) toolByItemId.set(itemId, state);
          toolByItemId.set(callId, state);
          sawToolCalls = true;
          events.push({ type: 'tool_call_start', index: toolIndex, id: callId, name });
          if (typeof item.arguments === 'string' && item.arguments) {
            state.emittedArgs = true;
            events.push({
              type: 'tool_call_delta',
              index: toolIndex,
              id: callId,
              name,
              argumentsDelta: item.arguments,
            });
          }
        }
      } else if (evType === 'response.function_call_arguments.delta') {
        const itemId = typeof parsed.item_id === 'string' ? parsed.item_id : '';
        const state = toolByItemId.get(itemId);
        if (state && typeof parsed.delta === 'string' && parsed.delta) {
          state.emittedArgs = true;
          events.push({
            type: 'tool_call_delta',
            index: state.toolIndex,
            id: state.id,
            name: state.name,
            argumentsDelta: parsed.delta,
          });
        }
      } else if (evType === 'response.function_call_arguments.done') {
        const itemId = typeof parsed.item_id === 'string' ? parsed.item_id : '';
        const state = toolByItemId.get(itemId);
        if (state && !state.closed) {
          if (!state.emittedArgs && typeof parsed.arguments === 'string' && parsed.arguments) {
            state.emittedArgs = true;
            events.push({
              type: 'tool_call_delta',
              index: state.toolIndex,
              id: state.id,
              name: state.name,
              argumentsDelta: parsed.arguments,
            });
          }
          state.closed = true;
          events.push({ type: 'tool_call_end', index: state.toolIndex, id: state.id });
        }
      } else if (evType === 'response.output_item.done') {
        const item = asRecord(parsed.item);
        if (item?.type === 'reasoning') {
          const decodedReasoning = decodeResponsesReasoningItem(item);
          if (!sawReasoningDelta && decodedReasoning?.type === 'thinking') {
            events.push({
              type: 'thinking_delta',
              text: decodedReasoning.thinking,
              ...(decodedReasoning.encryptedContent ? { encryptedContent: decodedReasoning.encryptedContent } : {}),
              ...(decodedReasoning.redacted ? { redacted: true } : {}),
            });
          } else if (typeof item.encrypted_content === 'string' && item.encrypted_content) {
            events.push({ type: 'thinking_signature', encryptedContent: item.encrypted_content });
          }
          sawReasoningDelta = false;
        } else if (item?.type === 'function_call') {
          const itemId = typeof item.id === 'string' && item.id ? item.id : undefined;
          const callId = (typeof item.call_id === 'string' && item.call_id) || itemId || '';
          const state = (itemId ? toolByItemId.get(itemId) : undefined) ?? toolByItemId.get(callId);
          if (state && !state.closed) {
            if (!state.emittedArgs && typeof item.arguments === 'string' && item.arguments) {
              state.emittedArgs = true;
              events.push({
                type: 'tool_call_delta',
                index: state.toolIndex,
                id: state.id,
                name: state.name,
                argumentsDelta: item.arguments,
              });
            }
            state.closed = true;
            events.push({ type: 'tool_call_end', index: state.toolIndex, id: state.id });
          }
        }
      } else if (evType === 'response.completed' || evType === 'response.incomplete') {
        const u = asRecord(respObj?.usage);
        if (u) {
          const inDetails = asRecord(u.input_tokens_details);
          const outDetails = asRecord(u.output_tokens_details);
          usage = mergeUsage(usage, {
            ...(typeof u.input_tokens === 'number' ? { inputTokens: u.input_tokens } : {}),
            ...(typeof u.output_tokens === 'number' ? { outputTokens: u.output_tokens } : {}),
            ...(typeof inDetails?.cached_tokens === 'number' ? { cacheReadTokens: inDetails.cached_tokens } : {}),
            ...(typeof outDetails?.reasoning_tokens === 'number'
              ? { reasoningTokens: outDetails.reasoning_tokens }
              : {}),
          });
          if (usage) events.push({ type: 'usage', usage });
        }
        const incomplete = asRecord(respObj?.incomplete_details);
        const stopReason = mapOpenAiFinishReason(incomplete?.reason, sawToolCalls);
        events.push({ type: 'message_end', stopReason, ...(usage ? { usage } : {}) });
      }

      return events;
    },
    flush(): CanonicalStreamEvent[] {
      return [];
    },
  };
}

function createGeminiStreamDecoder(defaultModel: string, defaultId: string): StreamDecoder {
  let started = false;
  let usage: CanonicalUsage | undefined;
  let sawToolCalls = false;
  let nextToolIndex = 0;

  return {
    decodeFrame(frame): CanonicalStreamEvent[] {
      const trimmed = frame.data.trim();
      if (!trimmed || trimmed === '[DONE]') return [];
      let parsed: Record<string, unknown> | undefined;
      try {
        parsed = asRecord(JSON.parse(trimmed));
      } catch {
        return [];
      }
      if (!parsed) return [];
      const events: CanonicalStreamEvent[] = [];

      const errObj = asRecord(parsed.error);
      if (errObj) {
        const msg = typeof errObj.message === 'string' ? errObj.message : 'Gemini stream error';
        events.push({ type: 'error', message: msg });
        return events;
      }

      if (!started) {
        started = true;
        const id = typeof parsed.responseId === 'string' && parsed.responseId ? parsed.responseId : defaultId;
        const model =
          typeof parsed.modelVersion === 'string' && parsed.modelVersion ? parsed.modelVersion : defaultModel;
        events.push({ type: 'message_start', id, model });
      }

      const u = asRecord(parsed.usageMetadata ?? parsed.usage_metadata);
      if (u) {
        usage = mergeUsage(usage, {
          ...(typeof u.promptTokenCount === 'number' ? { inputTokens: u.promptTokenCount } : {}),
          ...(typeof u.candidatesTokenCount === 'number' ? { outputTokens: u.candidatesTokenCount } : {}),
          ...(typeof u.cachedContentTokenCount === 'number' ? { cacheReadTokens: u.cachedContentTokenCount } : {}),
          ...(typeof u.thoughtsTokenCount === 'number' ? { reasoningTokens: u.thoughtsTokenCount } : {}),
        });
        if (usage) events.push({ type: 'usage', usage });
      }

      const candidates = Array.isArray(parsed.candidates) ? parsed.candidates : [];
      const cand0 = asRecord(candidates[0]);
      const content = asRecord(cand0?.content);
      const parts = Array.isArray(content?.parts) ? content.parts : [];

      for (const rawPart of parts) {
        const part = asRecord(rawPart);
        if (!part) continue;
        const thoughtSig =
          typeof part.thoughtSignature === 'string' && part.thoughtSignature
            ? part.thoughtSignature
            : typeof part.thought_signature === 'string' && part.thought_signature
              ? part.thought_signature
              : undefined;

        if (part.thought === true) {
          const text = typeof part.text === 'string' ? part.text : '';
          if (text) {
            events.push({
              type: 'thinking_delta',
              text,
              ...(thoughtSig ? { signature: thoughtSig } : {}),
            });
          } else if (thoughtSig) {
            events.push({ type: 'thinking_signature', signature: thoughtSig });
          }
          continue;
        }

        if (thoughtSig) {
          events.push({ type: 'thinking_signature', signature: thoughtSig });
        }

        if (typeof part.text === 'string' && part.text.length > 0) {
          events.push({ type: 'text_delta', text: part.text });
        }

        const fnCall = asRecord(part.functionCall ?? part.function_call);
        if (fnCall) {
          const toolIndex = nextToolIndex++;
          const name = typeof fnCall.name === 'string' ? fnCall.name : '';
          const id = typeof fnCall.id === 'string' && fnCall.id ? fnCall.id : `call_${name || 'fn'}_${toolIndex}`;
          const args = JSON.stringify(parseToolArgsObject(fnCall.args));
          sawToolCalls = true;
          events.push({ type: 'tool_call_start', index: toolIndex, id, name });
          events.push({ type: 'tool_call_delta', index: toolIndex, id, name, argumentsDelta: args });
          events.push({ type: 'tool_call_end', index: toolIndex, id });
        }
      }

      if (typeof cand0?.finishReason === 'string' && cand0.finishReason) {
        events.push({
          type: 'message_end',
          stopReason: mapGeminiFinishReason(cand0.finishReason, sawToolCalls),
          ...(usage ? { usage } : {}),
        });
      }

      return events;
    },
    flush(): CanonicalStreamEvent[] {
      return [];
    },
  };
}

function createStreamDecoder(protocol: ProviderProtocol, defaultModel: string, defaultId: string): StreamDecoder {
  switch (protocol) {
    case 'anthropic':
      return createAnthropicStreamDecoder(defaultModel, defaultId);
    case 'openai-chat':
      return createOpenAiChatStreamDecoder(defaultModel, defaultId);
    case 'openai-responses':
      return createOpenAiResponsesStreamDecoder(defaultModel, defaultId);
    case 'gemini':
      return createGeminiStreamDecoder(defaultModel, defaultId);
  }
}

interface StreamEncoder {
  encodeEvent(event: CanonicalStreamEvent): string[];
}

function formatNamedSse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function formatDataSse(data: unknown): string {
  return `data: ${JSON.stringify(data)}\n\n`;
}

function createAnthropicStreamEncoder(defaultModel: string, defaultId: string): StreamEncoder {
  let messageId = defaultId;
  let model = defaultModel;
  let started = false;
  let nextBlockIndex = 0;
  let activeBlock:
    | { readonly kind: 'thinking'; readonly blockIndex: number; signature?: string }
    | { readonly kind: 'text'; readonly blockIndex: number }
    | { readonly kind: 'tool_use'; readonly blockIndex: number; readonly toolIndex: number }
    | undefined;
  let latestUsage: CanonicalUsage | undefined;
  const tools = new Map<
    number,
    { blockIndex?: number; id: string; name: string; buffered: string[]; started: boolean; emittedArgs: boolean; closed: boolean }
  >();
  const toolOrder: number[] = [];

  const ensureStart = (out: string[]): void => {
    if (started) return;
    started = true;
    out.push(
      formatNamedSse('message_start', {
        type: 'message_start',
        message: {
          id: messageId,
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: {
            input_tokens: latestUsage?.inputTokens ?? 0,
            output_tokens: 0,
          },
        },
      }),
    );
  };

  const closeActive = (out: string[]): void => {
    if (!activeBlock) return;
    if (activeBlock.kind === 'thinking') {
      out.push(
        formatNamedSse('content_block_delta', {
          type: 'content_block_delta',
          index: activeBlock.blockIndex,
          delta: { type: 'signature_delta', signature: activeBlock.signature ?? 'hd-gateway' },
        }),
      );
    } else if (activeBlock.kind === 'tool_use') {
      const state = tools.get(activeBlock.toolIndex);
      if (state) {
        if (!state.emittedArgs) {
          out.push(
            formatNamedSse('content_block_delta', {
              type: 'content_block_delta',
              index: activeBlock.blockIndex,
              delta: { type: 'input_json_delta', partial_json: '{}' },
            }),
          );
          state.emittedArgs = true;
        }
        state.closed = true;
      }
    }
    out.push(formatNamedSse('content_block_stop', { type: 'content_block_stop', index: activeBlock.blockIndex }));
    activeBlock = undefined;
  };

  const activateTool = (toolIndex: number, out: string[]): void => {
    const state = tools.get(toolIndex);
    if (!state || state.started || state.closed) return;
    ensureStart(out);
    closeActive(out);
    const blockIndex = nextBlockIndex++;
    state.blockIndex = blockIndex;
    state.started = true;
    activeBlock = { kind: 'tool_use', blockIndex, toolIndex };
    out.push(
      formatNamedSse('content_block_start', {
        type: 'content_block_start',
        index: blockIndex,
        content_block: { type: 'tool_use', id: state.id, name: state.name, input: {} },
      }),
    );
    if (state.buffered.length > 0) {
      const joined = state.buffered.join('');
      state.buffered.length = 0;
      if (joined) {
        state.emittedArgs = true;
        out.push(
          formatNamedSse('content_block_delta', {
            type: 'content_block_delta',
            index: blockIndex,
            delta: { type: 'input_json_delta', partial_json: joined },
          }),
        );
      }
    }
  };

  return {
    encodeEvent(ev): string[] {
      const out: string[] = [];
      switch (ev.type) {
        case 'message_start':
          if (!started) {
            messageId = ev.id || messageId;
            model = ev.model || model;
          }
          if (ev.usage) latestUsage = mergeUsage(latestUsage, ev.usage);
          ensureStart(out);
          break;
        case 'thinking_delta':
          ensureStart(out);
          if (ev.redacted && (ev.encryptedContent || ev.signature)) {
            closeActive(out);
            const blockIndex = nextBlockIndex++;
            out.push(
              formatNamedSse('content_block_start', {
                type: 'content_block_start',
                index: blockIndex,
                content_block: { type: 'redacted_thinking', data: ev.encryptedContent ?? ev.signature },
              }),
            );
            out.push(formatNamedSse('content_block_stop', { type: 'content_block_stop', index: blockIndex }));
            break;
          }
          if (activeBlock?.kind !== 'thinking') {
            closeActive(out);
            const blockIndex = nextBlockIndex++;
            activeBlock = {
              kind: 'thinking',
              blockIndex,
              ...(ev.signature || ev.encryptedContent ? { signature: ev.signature ?? ev.encryptedContent } : {}),
            };
            out.push(
              formatNamedSse('content_block_start', {
                type: 'content_block_start',
                index: blockIndex,
                content_block: { type: 'thinking', thinking: '' },
              }),
            );
          } else if (ev.signature || ev.encryptedContent) {
            activeBlock.signature = ev.signature ?? ev.encryptedContent;
          }
          if (ev.text) {
            out.push(
              formatNamedSse('content_block_delta', {
                type: 'content_block_delta',
                index: activeBlock.blockIndex,
                delta: { type: 'thinking_delta', thinking: ev.text },
              }),
            );
          }
          break;
        case 'thinking_signature': {
          const sig = ev.signature ?? ev.encryptedContent;
          if (!sig) break;
          if (activeBlock?.kind === 'thinking') {
            activeBlock.signature = sig;
          } else {
            ensureStart(out);
            closeActive(out);
            const blockIndex = nextBlockIndex++;
            out.push(
              formatNamedSse('content_block_start', {
                type: 'content_block_start',
                index: blockIndex,
                content_block: { type: 'thinking', thinking: '' },
              }),
            );
            out.push(
              formatNamedSse('content_block_delta', {
                type: 'content_block_delta',
                index: blockIndex,
                delta: { type: 'signature_delta', signature: sig },
              }),
            );
            out.push(formatNamedSse('content_block_stop', { type: 'content_block_stop', index: blockIndex }));
          }
          break;
        }
        case 'text_delta':
          ensureStart(out);
          if (activeBlock?.kind !== 'text') {
            closeActive(out);
            const blockIndex = nextBlockIndex++;
            activeBlock = { kind: 'text', blockIndex };
            out.push(
              formatNamedSse('content_block_start', {
                type: 'content_block_start',
                index: blockIndex,
                content_block: { type: 'text', text: '' },
              }),
            );
          }
          out.push(
            formatNamedSse('content_block_delta', {
              type: 'content_block_delta',
              index: activeBlock.blockIndex,
              delta: { type: 'text_delta', text: ev.text },
            }),
          );
          break;
        case 'tool_call_start': {
          let state = tools.get(ev.index);
          if (!state) {
            state = { id: ev.id, name: ev.name, buffered: [], started: false, emittedArgs: false, closed: false };
            tools.set(ev.index, state);
            toolOrder.push(ev.index);
          } else {
            if (ev.id && !state.started) state.id = ev.id;
            if (ev.name && !state.name) state.name = ev.name;
          }
          const anotherToolActive = activeBlock?.kind === 'tool_use' && activeBlock.toolIndex !== ev.index;
          if (!anotherToolActive && state.name) activateTool(ev.index, out);
          break;
        }
        case 'tool_call_delta': {
          let state = tools.get(ev.index);
          if (!state) {
            state = {
              id: ev.id ?? `toolu_${ev.index}`,
              name: ev.name ?? '',
              buffered: [],
              started: false,
              emittedArgs: false,
              closed: false,
            };
            tools.set(ev.index, state);
            toolOrder.push(ev.index);
          } else {
            if (ev.id && !state.started) state.id = ev.id;
            if (ev.name && !state.name) state.name = ev.name;
          }
          if (activeBlock?.kind === 'tool_use' && activeBlock.toolIndex === ev.index && !state.closed) {
            if (ev.argumentsDelta) {
              state.emittedArgs = true;
              out.push(
                formatNamedSse('content_block_delta', {
                  type: 'content_block_delta',
                  index: activeBlock.blockIndex,
                  delta: { type: 'input_json_delta', partial_json: ev.argumentsDelta },
                }),
              );
            }
          } else if (!state.closed) {
            if (ev.argumentsDelta) state.buffered.push(ev.argumentsDelta);
            const anotherToolActive = activeBlock?.kind === 'tool_use' && activeBlock.toolIndex !== ev.index;
            if (!anotherToolActive && !state.started && state.name) activateTool(ev.index, out);
          }
          break;
        }
        case 'tool_call_end':
          if (activeBlock?.kind === 'tool_use' && activeBlock.toolIndex === ev.index) {
            closeActive(out);
          }
          break;
        case 'usage':
          latestUsage = mergeUsage(latestUsage, ev.usage);
          break;
        case 'message_end':
          if (ev.usage) latestUsage = mergeUsage(latestUsage, ev.usage);
          ensureStart(out);
          closeActive(out);
          for (const idx of toolOrder) {
            const st = tools.get(idx);
            if (!st || st.closed) continue;
            if (!st.started) activateTool(idx, out);
            closeActive(out);
          }
          out.push(
            formatNamedSse('message_delta', {
              type: 'message_delta',
              delta: {
                stop_reason: mapCanonicalStopReasonToAnthropic(ev.stopReason),
                stop_sequence: null,
              },
              usage: {
                input_tokens: latestUsage?.inputTokens ?? 0,
                output_tokens: latestUsage?.outputTokens ?? 0,
                ...(latestUsage?.cacheReadTokens !== undefined
                  ? { cache_read_input_tokens: latestUsage.cacheReadTokens }
                  : {}),
                ...(latestUsage?.cacheWriteTokens !== undefined
                  ? { cache_creation_input_tokens: latestUsage.cacheWriteTokens }
                  : {}),
              },
            }),
          );
          out.push(formatNamedSse('message_stop', { type: 'message_stop' }));
          break;
        case 'error':
          out.push(
            formatNamedSse('error', {
              type: 'error',
              error: { type: 'api_error', message: ev.message },
            }),
          );
          break;
      }
      return out;
    },
  };
}

function createOpenAiChatStreamEncoder(defaultModel: string, defaultId: string): StreamEncoder {
  let id = defaultId;
  let model = defaultModel;
  let started = false;
  let latestUsage: CanonicalUsage | undefined;

  const makeChunk = (delta: Record<string, unknown>, finishReason: string | null = null): string =>
    formatDataSse({
      id,
      object: 'chat.completion.chunk',
      created: 0,
      model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    });

  const ensureStart = (out: string[]): void => {
    if (started) return;
    started = true;
    out.push(makeChunk({ role: 'assistant' }, null));
  };

  return {
    encodeEvent(ev): string[] {
      const out: string[] = [];
      switch (ev.type) {
        case 'message_start':
          if (!started) {
            id = ev.id || id;
            model = ev.model || model;
          }
          if (ev.usage) latestUsage = mergeUsage(latestUsage, ev.usage);
          ensureStart(out);
          break;
        case 'thinking_delta': {
          ensureStart(out);
          const delta: Record<string, unknown> = {};
          if (ev.text) delta.reasoning_content = ev.text;
          if (ev.redacted && (ev.encryptedContent || ev.signature)) {
            delta.reasoning_details = [
              { type: 'reasoning.encrypted', data: ev.encryptedContent ?? ev.signature },
            ];
          } else if (ev.signature || ev.encryptedContent) {
            delta.reasoning_details = [
              {
                type: 'reasoning.text',
                text: ev.text,
                ...(ev.signature ? { signature: ev.signature } : {}),
                ...(ev.encryptedContent ? { encrypted_content: ev.encryptedContent } : {}),
              },
            ];
          }
          if (Object.keys(delta).length > 0) out.push(makeChunk(delta));
          break;
        }
        case 'thinking_signature':
          if (ev.signature || ev.encryptedContent) {
            ensureStart(out);
            out.push(
              makeChunk({
                reasoning_details: [
                  {
                    type: 'reasoning.text',
                    text: '',
                    ...(ev.signature ? { signature: ev.signature } : {}),
                    ...(ev.encryptedContent ? { encrypted_content: ev.encryptedContent } : {}),
                  },
                ],
              }),
            );
          }
          break;
        case 'text_delta':
          ensureStart(out);
          out.push(makeChunk({ content: ev.text }));
          break;
        case 'tool_call_start':
          ensureStart(out);
          out.push(
            makeChunk({
              tool_calls: [
                {
                  index: ev.index,
                  id: ev.id,
                  type: 'function',
                  function: { name: ev.name, arguments: '' },
                },
              ],
            }),
          );
          break;
        case 'tool_call_delta':
          ensureStart(out);
          out.push(
            makeChunk({
              tool_calls: [
                {
                  index: ev.index,
                  function: { arguments: ev.argumentsDelta },
                },
              ],
            }),
          );
          break;
        case 'tool_call_end':
          break;
        case 'usage':
          latestUsage = mergeUsage(latestUsage, ev.usage);
          break;
        case 'message_end':
          if (ev.usage) latestUsage = mergeUsage(latestUsage, ev.usage);
          ensureStart(out);
          out.push(makeChunk({}, mapCanonicalStopReasonToOpenAiChat(ev.stopReason)));
          if (latestUsage) {
            out.push(
              formatDataSse({
                id,
                object: 'chat.completion.chunk',
                created: 0,
                model,
                choices: [],
                usage: {
                  prompt_tokens: latestUsage.inputTokens,
                  completion_tokens: latestUsage.outputTokens,
                  total_tokens: latestUsage.inputTokens + latestUsage.outputTokens,
                  ...(latestUsage.cacheReadTokens !== undefined
                    ? { prompt_tokens_details: { cached_tokens: latestUsage.cacheReadTokens } }
                    : {}),
                  ...(latestUsage.reasoningTokens !== undefined
                    ? { completion_tokens_details: { reasoning_tokens: latestUsage.reasoningTokens } }
                    : {}),
                },
              }),
            );
          }
          out.push('data: [DONE]\n\n');
          break;
        case 'error':
          out.push(formatDataSse({ error: { message: ev.message, type: 'api_error' } }));
          break;
      }
      return out;
    },
  };
}

function createOpenAiResponsesStreamEncoder(defaultModel: string, defaultId: string): StreamEncoder {
  let responseId = defaultId;
  let model = defaultModel;
  let started = false;
  let nextOutputIndex = 0;
  let latestUsage: CanonicalUsage | undefined;
  const completedOutput: Record<string, unknown>[] = [];

  let activeReasoning:
    | { readonly outputIndex: number; readonly itemId: string; text: string; encryptedContent?: string }
    | undefined;
  let activeMessage: { readonly outputIndex: number; readonly itemId: string; text: string } | undefined;
  const activeTools = new Map<
    number,
    { readonly outputIndex: number; readonly itemId: string; readonly callId: string; readonly name: string; args: string; closed: boolean }
  >();

  const ensureStart = (out: string[]): void => {
    if (started) return;
    started = true;
    const skeleton = { id: responseId, object: 'response', status: 'in_progress', model, output: [] };
    out.push(formatNamedSse('response.created', { type: 'response.created', response: skeleton }));
    out.push(formatNamedSse('response.in_progress', { type: 'response.in_progress', response: skeleton }));
  };

  const closeReasoning = (out: string[]): void => {
    if (!activeReasoning) return;
    const r = activeReasoning;
    activeReasoning = undefined;
    if (r.text) {
      out.push(
        formatNamedSse('response.reasoning_summary_text.done', {
          type: 'response.reasoning_summary_text.done',
          item_id: r.itemId,
          output_index: r.outputIndex,
          summary_index: 0,
          text: r.text,
        }),
      );
    }
    const item: Record<string, unknown> = {
      type: 'reasoning',
      id: r.itemId,
      summary: r.text ? [{ type: 'summary_text', text: r.text }] : [],
      ...(r.encryptedContent ? { encrypted_content: r.encryptedContent } : {}),
    };
    completedOutput.push(item);
    out.push(
      formatNamedSse('response.output_item.done', {
        type: 'response.output_item.done',
        output_index: r.outputIndex,
        item,
      }),
    );
  };

  const closeMessage = (out: string[]): void => {
    if (!activeMessage) return;
    const m = activeMessage;
    activeMessage = undefined;
    out.push(
      formatNamedSse('response.output_text.done', {
        type: 'response.output_text.done',
        item_id: m.itemId,
        output_index: m.outputIndex,
        content_index: 0,
        text: m.text,
      }),
    );
    const item: Record<string, unknown> = {
      type: 'message',
      id: m.itemId,
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: m.text, annotations: [] }],
    };
    completedOutput.push(item);
    out.push(
      formatNamedSse('response.output_item.done', {
        type: 'response.output_item.done',
        output_index: m.outputIndex,
        item,
      }),
    );
  };

  const closeTool = (toolIndex: number, out: string[]): void => {
    const t = activeTools.get(toolIndex);
    if (!t || t.closed) return;
    t.closed = true;
    const finalArgs = t.args || '{}';
    out.push(
      formatNamedSse('response.function_call_arguments.done', {
        type: 'response.function_call_arguments.done',
        item_id: t.itemId,
        output_index: t.outputIndex,
        arguments: finalArgs,
      }),
    );
    const item: Record<string, unknown> = {
      type: 'function_call',
      id: t.itemId,
      call_id: t.callId,
      name: t.name,
      arguments: finalArgs,
      status: 'completed',
    };
    completedOutput.push(item);
    out.push(
      formatNamedSse('response.output_item.done', {
        type: 'response.output_item.done',
        output_index: t.outputIndex,
        item,
      }),
    );
  };

  return {
    encodeEvent(ev): string[] {
      const out: string[] = [];
      switch (ev.type) {
        case 'message_start':
          if (!started) {
            responseId = ev.id || responseId;
            model = ev.model || model;
          }
          if (ev.usage) latestUsage = mergeUsage(latestUsage, ev.usage);
          ensureStart(out);
          break;
        case 'thinking_delta': {
          ensureStart(out);
          closeMessage(out);
          if (!activeReasoning) {
            const outputIndex = nextOutputIndex++;
            const itemId = `rs_${outputIndex}`;
            activeReasoning = {
              outputIndex,
              itemId,
              text: '',
              ...(ev.encryptedContent || ev.signature ? { encryptedContent: ev.encryptedContent ?? ev.signature } : {}),
            };
            out.push(
              formatNamedSse('response.output_item.added', {
                type: 'response.output_item.added',
                output_index: outputIndex,
                item: { type: 'reasoning', id: itemId, summary: [] },
              }),
            );
          } else if (ev.encryptedContent || ev.signature) {
            activeReasoning.encryptedContent = ev.encryptedContent ?? ev.signature;
          }
          if (ev.text) {
            activeReasoning.text += ev.text;
            out.push(
              formatNamedSse('response.reasoning_summary_text.delta', {
                type: 'response.reasoning_summary_text.delta',
                item_id: activeReasoning.itemId,
                output_index: activeReasoning.outputIndex,
                summary_index: 0,
                delta: ev.text,
              }),
            );
          }
          break;
        }
        case 'thinking_signature': {
          const enc = ev.encryptedContent ?? ev.signature;
          if (!enc) break;
          if (activeReasoning) {
            activeReasoning.encryptedContent = enc;
          } else {
            ensureStart(out);
            const outputIndex = nextOutputIndex++;
            const itemId = `rs_${outputIndex}`;
            const item = { type: 'reasoning', id: itemId, summary: [], encrypted_content: enc };
            completedOutput.push(item);
            out.push(
              formatNamedSse('response.output_item.added', {
                type: 'response.output_item.added',
                output_index: outputIndex,
                item,
              }),
            );
            out.push(
              formatNamedSse('response.output_item.done', {
                type: 'response.output_item.done',
                output_index: outputIndex,
                item,
              }),
            );
          }
          break;
        }
        case 'text_delta':
          ensureStart(out);
          closeReasoning(out);
          if (!activeMessage) {
            const outputIndex = nextOutputIndex++;
            const itemId = `msg_${outputIndex}`;
            activeMessage = { outputIndex, itemId, text: '' };
            out.push(
              formatNamedSse('response.output_item.added', {
                type: 'response.output_item.added',
                output_index: outputIndex,
                item: { type: 'message', id: itemId, role: 'assistant', status: 'in_progress', content: [] },
              }),
            );
          }
          activeMessage.text += ev.text;
          out.push(
            formatNamedSse('response.output_text.delta', {
              type: 'response.output_text.delta',
              item_id: activeMessage.itemId,
              output_index: activeMessage.outputIndex,
              content_index: 0,
              delta: ev.text,
            }),
          );
          break;
        case 'tool_call_start': {
          ensureStart(out);
          closeReasoning(out);
          closeMessage(out);
          const outputIndex = nextOutputIndex++;
          const itemId = `fc_${outputIndex}`;
          activeTools.set(ev.index, {
            outputIndex,
            itemId,
            callId: ev.id,
            name: ev.name,
            args: '',
            closed: false,
          });
          out.push(
            formatNamedSse('response.output_item.added', {
              type: 'response.output_item.added',
              output_index: outputIndex,
              item: {
                type: 'function_call',
                id: itemId,
                call_id: ev.id,
                name: ev.name,
                arguments: '',
                status: 'in_progress',
              },
            }),
          );
          break;
        }
        case 'tool_call_delta': {
          const t = activeTools.get(ev.index);
          if (t && !t.closed && ev.argumentsDelta) {
            t.args += ev.argumentsDelta;
            out.push(
              formatNamedSse('response.function_call_arguments.delta', {
                type: 'response.function_call_arguments.delta',
                item_id: t.itemId,
                output_index: t.outputIndex,
                delta: ev.argumentsDelta,
              }),
            );
          }
          break;
        }
        case 'tool_call_end':
          closeTool(ev.index, out);
          break;
        case 'usage':
          latestUsage = mergeUsage(latestUsage, ev.usage);
          break;
        case 'message_end': {
          if (ev.usage) latestUsage = mergeUsage(latestUsage, ev.usage);
          ensureStart(out);
          closeReasoning(out);
          closeMessage(out);
          for (const idx of activeTools.keys()) {
            closeTool(idx, out);
          }
          const isMaxTokens = ev.stopReason === 'max_tokens';
          const evName = isMaxTokens ? 'response.incomplete' : 'response.completed';
          out.push(
            formatNamedSse(evName, {
              type: evName,
              response: {
                id: responseId,
                object: 'response',
                status: isMaxTokens ? 'incomplete' : 'completed',
                ...(isMaxTokens ? { incomplete_details: { reason: 'max_output_tokens' } } : {}),
                model,
                output: completedOutput,
                ...(latestUsage
                  ? {
                      usage: {
                        input_tokens: latestUsage.inputTokens,
                        output_tokens: latestUsage.outputTokens,
                        total_tokens: latestUsage.inputTokens + latestUsage.outputTokens,
                        ...(latestUsage.cacheReadTokens !== undefined
                          ? { input_tokens_details: { cached_tokens: latestUsage.cacheReadTokens } }
                          : {}),
                        ...(latestUsage.reasoningTokens !== undefined
                          ? { output_tokens_details: { reasoning_tokens: latestUsage.reasoningTokens } }
                          : {}),
                      },
                    }
                  : {}),
              },
            }),
          );
          break;
        }
        case 'error':
          out.push(formatNamedSse('error', { type: 'error', error: { message: ev.message } }));
          break;
      }
      return out;
    },
  };
}

function createGeminiStreamEncoder(defaultModel: string, defaultId: string): StreamEncoder {
  let responseId = defaultId;
  let model = defaultModel;
  let latestUsage: CanonicalUsage | undefined;
  const bufferedTools = new Map<number, { readonly id: string; readonly name: string; args: string; emitted: boolean }>();

  const emitChunk = (parts: readonly Record<string, unknown>[], finishReason?: string, includeUsage = false): string =>
    formatDataSse({
      responseId,
      modelVersion: model,
      candidates: [
        {
          index: 0,
          content: { role: 'model', parts },
          ...(finishReason ? { finishReason } : {}),
        },
      ],
      ...(includeUsage && latestUsage
        ? {
            usageMetadata: {
              promptTokenCount: latestUsage.inputTokens,
              candidatesTokenCount: latestUsage.outputTokens,
              totalTokenCount: latestUsage.inputTokens + latestUsage.outputTokens,
              ...(latestUsage.cacheReadTokens !== undefined
                ? { cachedContentTokenCount: latestUsage.cacheReadTokens }
                : {}),
              ...(latestUsage.reasoningTokens !== undefined
                ? { thoughtsTokenCount: latestUsage.reasoningTokens }
                : {}),
            },
          }
        : {}),
    });

  const flushTool = (toolIndex: number, out: string[]): void => {
    const t = bufferedTools.get(toolIndex);
    if (!t || t.emitted) return;
    t.emitted = true;
    out.push(
      emitChunk([
        {
          functionCall: {
            id: t.id,
            name: t.name,
            args: parseToolArgsObject(t.args),
          },
        },
      ]),
    );
  };

  return {
    encodeEvent(ev): string[] {
      const out: string[] = [];
      switch (ev.type) {
        case 'message_start':
          responseId = ev.id || responseId;
          model = ev.model || model;
          if (ev.usage) latestUsage = mergeUsage(latestUsage, ev.usage);
          break;
        case 'thinking_delta': {
          const sig = ev.signature ?? ev.encryptedContent;
          out.push(
            emitChunk([
              {
                thought: true,
                text: ev.text,
                ...(sig ? { thoughtSignature: sig } : {}),
              },
            ]),
          );
          break;
        }
        case 'thinking_signature': {
          const sig = ev.signature ?? ev.encryptedContent;
          if (sig) {
            out.push(emitChunk([{ thought: true, text: '', thoughtSignature: sig }]));
          }
          break;
        }
        case 'text_delta':
          out.push(emitChunk([{ text: ev.text }]));
          break;
        case 'tool_call_start':
          bufferedTools.set(ev.index, { id: ev.id, name: ev.name, args: '', emitted: false });
          break;
        case 'tool_call_delta': {
          let t = bufferedTools.get(ev.index);
          if (!t) {
            t = { id: ev.id ?? `call_${ev.index}`, name: ev.name ?? '', args: '', emitted: false };
            bufferedTools.set(ev.index, t);
          }
          t.args += ev.argumentsDelta;
          break;
        }
        case 'tool_call_end':
          flushTool(ev.index, out);
          break;
        case 'usage':
          latestUsage = mergeUsage(latestUsage, ev.usage);
          break;
        case 'message_end':
          if (ev.usage) latestUsage = mergeUsage(latestUsage, ev.usage);
          for (const idx of bufferedTools.keys()) {
            flushTool(idx, out);
          }
          out.push(emitChunk([], mapCanonicalStopReasonToGemini(ev.stopReason), true));
          break;
        case 'error':
          out.push(formatDataSse({ error: { message: ev.message } }));
          break;
      }
      return out;
    },
  };
}

function createStreamEncoder(protocol: ProviderProtocol, defaultModel: string, defaultId: string): StreamEncoder {
  switch (protocol) {
    case 'anthropic':
      return createAnthropicStreamEncoder(defaultModel, defaultId);
    case 'openai-chat':
      return createOpenAiChatStreamEncoder(defaultModel, defaultId);
    case 'openai-responses':
      return createOpenAiResponsesStreamEncoder(defaultModel, defaultId);
    case 'gemini':
      return createGeminiStreamEncoder(defaultModel, defaultId);
  }
}

export function createStreamTranslator(
  fromProtocol: ProviderProtocol,
  toProtocol: ProviderProtocol,
  opts?: { readonly model?: string; readonly responseId?: string },
): StreamTranslator {
  const defaultModel = opts?.model ?? '';
  const defaultId = opts?.responseId ?? `msg_${randomUUID().replace(/-/gu, '')}`;
  const frameParser = new SseFrameParser();
  const decoder = createStreamDecoder(fromProtocol, defaultModel, defaultId);
  const encoder = createStreamEncoder(toProtocol, defaultModel, defaultId);

  let usage: CanonicalUsage | undefined;
  let terminalSeen = false;
  let accumulatedText = '';
  let sawToolCalls = false;

  const processEvents = (events: readonly CanonicalStreamEvent[], output: string[]): void => {
    for (const ev of events) {
      if (ev.type === 'message_start' && ev.usage) {
        usage = mergeUsage(usage, ev.usage);
      } else if (ev.type === 'usage') {
        usage = mergeUsage(usage, ev.usage);
      } else if (ev.type === 'text_delta') {
        accumulatedText += ev.text;
      } else if (ev.type === 'tool_call_start' || ev.type === 'tool_call_delta') {
        sawToolCalls = true;
      } else if (ev.type === 'message_end') {
        if (ev.usage) usage = mergeUsage(usage, ev.usage);
        terminalSeen = true;
      } else if (ev.type === 'error') {
        terminalSeen = true;
      }
      if (fromProtocol !== toProtocol) {
        output.push(...encoder.encodeEvent(ev));
      }
    }
  };

  const formatPassthroughFrame = (frame: ParsedSseFrame): string =>
    frame.event ? `event: ${frame.event}\ndata: ${frame.data}\n\n` : `data: ${frame.data}\n\n`;

  return {
    pushChunk(text: string): string[] {
      const output: string[] = [];
      const frames = frameParser.push(text);
      for (const frame of frames) {
        const events = decoder.decodeFrame(frame);
        processEvents(events, output);
        if (fromProtocol === toProtocol) {
          output.push(formatPassthroughFrame(frame));
        }
      }
      return output;
    },
    flush(): string[] {
      const output: string[] = [];
      const frames = frameParser.flush();
      for (const frame of frames) {
        const events = decoder.decodeFrame(frame);
        processEvents(events, output);
        if (fromProtocol === toProtocol) {
          output.push(formatPassthroughFrame(frame));
        }
      }
      const trailingEvents = decoder.flush();
      processEvents(trailingEvents, output);
      return output;
    },
    getUsage(): CanonicalUsage | undefined {
      return usage;
    },
    sawTerminalEvent(): boolean {
      return terminalSeen;
    },
    getAccumulatedText(): string {
      return accumulatedText;
    },
    hasToolCalls(): boolean {
      return sawToolCalls;
    },
  };
}

// ────────────────────────────────────────────────────────────
// Request Payload Translation & Upstream Protocol Resolution
// ────────────────────────────────────────────────────────────

export function targetSubPathForProtocol(protocol: ProviderProtocol, model: string, stream: boolean): string {
  switch (protocol) {
    case 'anthropic':
      return '/v1/messages';
    case 'openai-chat':
      return '/chat/completions';
    case 'openai-responses':
      return '/responses';
    case 'gemini':
      return `/models/${encodeURIComponent(model)}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`;
  }
}

export function translateRequestPayload(
  fromProtocol: ProviderProtocol,
  toProtocol: ProviderProtocol,
  rawBody: Buffer,
  opts?: { readonly targetModel?: string; readonly sourceModel?: string; readonly stream?: boolean },
): TranslatedRequestPayload {
  const decoded = decodeRequest(fromProtocol, rawBody, {
    ...(opts?.sourceModel ? { model: opts.sourceModel } : {}),
    ...(opts?.stream !== undefined ? { stream: opts.stream } : {}),
  });
  const effectiveModel = opts?.targetModel?.trim() || decoded.model;
  const canonical: CanonicalRequest =
    effectiveModel !== decoded.model ? { ...decoded, model: effectiveModel } : decoded;
  const encoded = encodeRequest(toProtocol, canonical);
  const body = Buffer.from(JSON.stringify(encoded), 'utf8');
  const targetSubPath = targetSubPathForProtocol(toProtocol, effectiveModel, canonical.stream);
  return { body, canonical, targetSubPath };
}

function nativeUrlForProtocol(provider: ProviderConfig, protocol: ProviderProtocol): string | undefined {
  switch (protocol) {
    case 'anthropic':
      return provider.anthropicUrl?.trim() || undefined;
    case 'openai-chat':
      return provider.openaiChatUrl?.trim() || undefined;
    case 'openai-responses':
      return provider.openaiResponsesUrl?.trim() || undefined;
    case 'gemini':
      return provider.geminiUrl?.trim() || undefined;
  }
}

export function resolveUpstreamProtocol(
  provider: ProviderConfig,
  incomingProtocol: ProviderProtocol,
  gatewayEnabled: boolean,
  targetModel?: string,
): ResolvedUpstreamProtocol | undefined {
  const forceOpenAiConversion =
    incomingProtocol === 'anthropic' &&
    gatewayEnabled &&
    provider.convertOpenaiToAnthropic === true &&
    Boolean(provider.openaiChatUrl?.trim() || provider.openaiResponsesUrl?.trim());

  const nativeUrl = nativeUrlForProtocol(provider, incomingProtocol);
  if (nativeUrl && !forceOpenAiConversion) {
    return { protocol: incomingProtocol, baseUrl: nativeUrl, converted: false };
  }

  if (!gatewayEnabled) {
    return undefined;
  }

  const chatUrl = provider.openaiChatUrl?.trim() || undefined;
  const responsesUrl = provider.openaiResponsesUrl?.trim() || undefined;
  const anthropicUrl = provider.anthropicUrl?.trim() || undefined;
  const geminiUrl = provider.geminiUrl?.trim() || undefined;

  // 若 openaiChatUrl 本身已直接指向 /responses，识别为 openai-responses
  const effectiveChatIsResponses = Boolean(chatUrl && /\/responses(?:\?.*)?$/iu.test(chatUrl));

  const tryPick = (candidate: ProviderProtocol): ResolvedUpstreamProtocol | undefined => {
    switch (candidate) {
      case 'anthropic':
        return anthropicUrl ? { protocol: 'anthropic', baseUrl: anthropicUrl, converted: true } : undefined;
      case 'openai-responses':
        if (responsesUrl) return { protocol: 'openai-responses', baseUrl: responsesUrl, converted: true };
        if (effectiveChatIsResponses && chatUrl) {
          return { protocol: 'openai-responses', baseUrl: chatUrl, converted: true };
        }
        return undefined;
      case 'openai-chat':
        if (chatUrl && !effectiveChatIsResponses) {
          return { protocol: 'openai-chat', baseUrl: chatUrl, converted: true };
        }
        return undefined;
      case 'gemini':
        return geminiUrl ? { protocol: 'gemini', baseUrl: geminiUrl, converted: true } : undefined;
    }
  };

  let priority: readonly ProviderProtocol[];
  switch (incomingProtocol) {
    case 'anthropic':
      priority = isResponsesOnlyModelId(targetModel)
        ? ['openai-responses', 'openai-chat', 'gemini']
        : ['openai-chat', 'openai-responses', 'gemini'];
      break;
    case 'openai-chat':
      priority = ['openai-responses', 'anthropic', 'gemini'];
      break;
    case 'openai-responses':
      priority = ['openai-chat', 'anthropic', 'gemini'];
      break;
    case 'gemini':
      priority = ['anthropic', 'openai-chat', 'openai-responses'];
      break;
  }

  for (const candidate of priority) {
    const resolved = tryPick(candidate);
    if (resolved) return resolved;
  }
  return undefined;
}
