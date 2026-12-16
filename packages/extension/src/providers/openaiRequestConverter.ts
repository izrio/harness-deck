/**
 * OpenAI Chat Completions / Responses API 请求与非流式响应转换，以及内容块与 JSON Schema 清洗工具。
 */
import { randomUUID } from 'node:crypto';
import { parseTokenLimit, type ProviderConfig } from '@harness-deck/shared';

export type OpenAiUpstreamMode = 'chat' | 'responses';

export interface ConvertedOpenAiRequest {
  readonly mode: OpenAiUpstreamMode;
  readonly body: Buffer;
  readonly requestModel: string;
  readonly model: string;
  readonly stream: boolean;
}

export interface ResolvedModelInfo {
  readonly requestModel: string;
  readonly model: string;
  readonly isReasoning: boolean;
}

export function extractTextFromBlocks(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (!Array.isArray(raw)) return '';
  const parts: string[] = [];
  for (const block of raw) {
    if (typeof block === 'string') {
      if (block) parts.push(block);
      continue;
    }
    if (!block || typeof block !== 'object') continue;
    const obj = block as Record<string, unknown>;
    if (
      (obj.type === 'text' || obj.type === 'output_text' || obj.type === 'input_text') &&
      typeof obj.text === 'string' &&
      obj.text
    ) {
      parts.push(obj.text);
    }
  }
  return parts.join('\n');
}

export function extractReasoningText(obj: Record<string, unknown>): string {
  if (typeof obj.reasoning_content === 'string' && obj.reasoning_content) return obj.reasoning_content;
  if (typeof obj.reasoning === 'string' && obj.reasoning) return obj.reasoning;
  if (typeof obj.reasoning_text === 'string' && obj.reasoning_text) return obj.reasoning_text;
  if (typeof obj.thinking === 'string' && obj.thinking) return obj.thinking;
  if (Array.isArray(obj.reasoning_details)) {
    const parts: string[] = [];
    for (const item of obj.reasoning_details) {
      if (!item || typeof item !== 'object') continue;
      const detail = item as Record<string, unknown>;
      if (typeof detail.text === 'string' && detail.text) parts.push(detail.text);
      else if (typeof detail.summary === 'string' && detail.summary) parts.push(detail.summary);
    }
    return parts.join('');
  }
  return '';
}

function extractToolResultText(content: unknown, isError: boolean): string {
  if (typeof content === 'string') {
    return content || (isError ? 'Error' : '');
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === 'string') {
        parts.push(item);
      } else if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>;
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
  if (content !== undefined && content !== null) {
    return JSON.stringify(content);
  }
  return isError ? 'Error' : '';
}

/**
 * 清理 Anthropic JSON Schema 中部分 OpenAI 兼容网关拒绝的扩展字段（如 `$schema`、`cache_control`、`format: "uri"`），
 * 并补齐无 `properties` 的 `type: "object"` 定义。
 */
export function sanitizeJsonSchemaForOpenAi(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'object', properties: {} };
  }
  const cleanNode = (node: unknown): unknown => {
    if (Array.isArray(node)) {
      return node.map(cleanNode);
    }
    if (!node || typeof node !== 'object') return node;
    const src = node as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(src)) {
      if (k === '$schema' || k === 'cache_control') continue;
      if (k === 'format' && v === 'uri') continue;
      if (k === 'properties' && v && typeof v === 'object' && !Array.isArray(v)) {
        const cleanProps: Record<string, unknown> = {};
        for (const [pk, pv] of Object.entries(v as Record<string, unknown>)) {
          cleanProps[pk] = cleanNode(pv);
        }
        out.properties = cleanProps;
        continue;
      }
      if ((k === '$defs' || k === 'definitions') && v && typeof v === 'object' && !Array.isArray(v)) {
        const cleanDefs: Record<string, unknown> = {};
        for (const [dk, dv] of Object.entries(v as Record<string, unknown>)) {
          cleanDefs[dk] = cleanNode(dv);
        }
        out[k] = cleanDefs;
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

function convertAnthropicUserBlocks(
  blocks: readonly unknown[],
  outMessages: Record<string, unknown>[],
): void {
  const userParts: Record<string, unknown>[] = [];
  let hasImage = false;
  const textParts: string[] = [];

  for (const item of blocks) {
    if (!item || typeof item !== 'object') continue;
    const block = item as Record<string, unknown>;
    if (block.type === 'tool_result') {
      const toolCallId = typeof block.tool_use_id === 'string' ? block.tool_use_id : '';
      const content = extractToolResultText(block.content, block.is_error === true);
      outMessages.push({
        role: 'tool',
        tool_call_id: toolCallId,
        content,
      });
      continue;
    }
    if (block.type === 'text' && typeof block.text === 'string') {
      textParts.push(block.text);
      userParts.push({ type: 'text', text: block.text });
      continue;
    }
    if (block.type === 'document' && block.source && typeof block.source === 'object') {
      const src = block.source as Record<string, unknown>;
      if (src.type === 'text' && typeof src.data === 'string' && src.data) {
        textParts.push(src.data);
        userParts.push({ type: 'text', text: src.data });
      }
      continue;
    }
    if (block.type === 'image' && block.source && typeof block.source === 'object') {
      const src = block.source as Record<string, unknown>;
      if (src.type === 'base64' && typeof src.data === 'string') {
        const mediaType = typeof src.media_type === 'string' && src.media_type ? src.media_type : 'image/png';
        hasImage = true;
        userParts.push({
          type: 'image_url',
          image_url: { url: `data:${mediaType};base64,${src.data}` },
        });
      } else if (src.type === 'url' && typeof src.url === 'string') {
        hasImage = true;
        userParts.push({
          type: 'image_url',
          image_url: { url: src.url },
        });
      }
    }
  }

  if (hasImage && userParts.length > 0) {
    outMessages.push({ role: 'user', content: userParts });
  } else if (textParts.length > 0) {
    const joined = textParts.join('\n');
    if (joined.length > 0) {
      outMessages.push({ role: 'user', content: joined });
    }
  }
}

function convertAnthropicAssistantBlocks(
  blocks: readonly unknown[],
  outMessages: Record<string, unknown>[],
): void {
  const textParts: string[] = [];
  const thinkingParts: string[] = [];
  const toolCalls: Record<string, unknown>[] = [];

  for (const item of blocks) {
    if (!item || typeof item !== 'object') continue;
    const block = item as Record<string, unknown>;
    if (block.type === 'text' && typeof block.text === 'string') {
      textParts.push(block.text);
    } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
      thinkingParts.push(block.thinking);
    } else if (block.type === 'tool_use') {
      const id = typeof block.id === 'string' && block.id ? block.id : `call_${toolCalls.length + 1}`;
      const name = typeof block.name === 'string' ? block.name : '';
      const args = block.input !== undefined ? JSON.stringify(block.input) : '{}';
      toolCalls.push({
        id,
        type: 'function',
        function: { name, arguments: args },
      });
    }
  }

  const text = textParts.join('\n');
  const thinking = thinkingParts.join('\n');
  const msg: Record<string, unknown> = {
    role: 'assistant',
    content: text || (toolCalls.length > 0 ? null : ''),
  };
  if (thinking) {
    msg.reasoning_content = thinking;
  }
  if (toolCalls.length > 0) {
    msg.tool_calls = toolCalls;
  }
  outMessages.push(msg);
}

function clampMaxTokens(reqMax: unknown, provider: ProviderConfig, model: string): number | undefined {
  if (typeof reqMax !== 'number' || !Number.isFinite(reqMax) || reqMax <= 0) return undefined;
  const modelCfg = provider.models.find((m) => m.id === model);
  const maxCap = parseTokenLimit(modelCfg?.maxOutputTokens);
  const requestedMax = Math.round(reqMax);
  const effectiveCap = maxCap ?? 16_384;
  return requestedMax > effectiveCap ? effectiveCap : requestedMax;
}

export function parseAnthropicRequestObject(rawBody: Buffer): Record<string, unknown> {
  const parsedRaw = JSON.parse(rawBody.toString('utf8')) as unknown;
  if (!parsedRaw || typeof parsedRaw !== 'object' || Array.isArray(parsedRaw)) {
    throw new Error('Invalid Anthropic messages request JSON');
  }
  return parsedRaw as Record<string, unknown>;
}

/**
 * 将解析后的 Anthropic `/v1/messages` 请求对象转换为 OpenAI `/v1/chat/completions` 请求体。
 */
export function buildOpenAiChatRequest(
  req: Record<string, unknown>,
  provider: ProviderConfig,
  resolved: ResolvedModelInfo,
): ConvertedOpenAiRequest {
  const { requestModel, model, isReasoning } = resolved;

  const messages: Record<string, unknown>[] = [];
  const systemText = extractTextFromBlocks(req.system);
  if (systemText) {
    messages.push({ role: 'system', content: systemText });
  }

  for (const item of Array.isArray(req.messages) ? req.messages : []) {
    if (!item || typeof item !== 'object') continue;
    const msg = item as Record<string, unknown>;
    const role = msg.role === 'assistant' ? 'assistant' : 'user';
    if (typeof msg.content === 'string') {
      if (msg.content.length > 0 || role === 'assistant') {
        messages.push({ role, content: msg.content });
      }
      continue;
    }
    if (!Array.isArray(msg.content)) continue;
    if (role === 'user') {
      convertAnthropicUserBlocks(msg.content, messages);
    } else {
      convertAnthropicAssistantBlocks(msg.content, messages);
    }
  }

  const out: Record<string, unknown> = {
    model,
    messages,
  };

  if (Array.isArray(req.tools) && req.tools.length > 0) {
    const tools: Record<string, unknown>[] = [];
    for (const item of req.tools) {
      if (!item || typeof item !== 'object') continue;
      const tool = item as Record<string, unknown>;
      const name = typeof tool.name === 'string' ? tool.name.trim() : '';
      if (!name) continue;
      // 过滤 Anthropic 服务端内置工具（无 input_schema，如 web_search_20250305）
      if (!tool.input_schema || typeof tool.input_schema !== 'object' || Array.isArray(tool.input_schema)) {
        continue;
      }
      const description = typeof tool.description === 'string' && tool.description ? tool.description : undefined;
      tools.push({
        type: 'function',
        function: {
          name,
          ...(description ? { description } : {}),
          parameters: sanitizeJsonSchemaForOpenAi(tool.input_schema),
        },
      });
    }
    if (tools.length > 0) out.tools = tools;
  }

  if (out.tools && req.tool_choice && typeof req.tool_choice === 'object' && !Array.isArray(req.tool_choice)) {
    const tc = req.tool_choice as Record<string, unknown>;
    if (tc.type === 'auto') out.tool_choice = 'auto';
    else if (tc.type === 'none') out.tool_choice = 'none';
    else if (tc.type === 'any') out.tool_choice = 'required';
    else if (tc.type === 'tool' && typeof tc.name === 'string' && tc.name) {
      out.tool_choice = { type: 'function', function: { name: tc.name } };
    }
  }

  const clampedMax = clampMaxTokens(req.max_tokens, provider, model);
  if (clampedMax !== undefined) {
    if (isReasoning) {
      out.max_completion_tokens = clampedMax;
    } else {
      out.max_tokens = clampedMax;
    }
  }

  if (!isReasoning) {
    if (typeof req.temperature === 'number' && Number.isFinite(req.temperature)) {
      out.temperature = req.temperature;
    }
    if (typeof req.top_p === 'number' && Number.isFinite(req.top_p)) {
      out.top_p = req.top_p;
    }
  }
  if (Array.isArray(req.stop_sequences)) {
    const stops = req.stop_sequences.filter((s): s is string => typeof s === 'string');
    if (stops.length > 0) out.stop = stops;
  }

  const stream = req.stream === true;
  if (stream) {
    out.stream = true;
    out.stream_options = { include_usage: true };
  }

  return {
    mode: 'chat',
    body: Buffer.from(JSON.stringify(out), 'utf8'),
    requestModel,
    model,
    stream,
  };
}

/**
 * 将解析后的 Anthropic `/v1/messages` 请求对象转换为 OpenAI `/v1/responses` 请求体。
 */
export function buildOpenAiResponsesRequest(
  req: Record<string, unknown>,
  provider: ProviderConfig,
  resolved: ResolvedModelInfo,
): ConvertedOpenAiRequest {
  const { requestModel, model, isReasoning } = resolved;

  const input: Record<string, unknown>[] = [];
  for (const item of Array.isArray(req.messages) ? req.messages : []) {
    if (!item || typeof item !== 'object') continue;
    const msg = item as Record<string, unknown>;
    const role = msg.role === 'assistant' ? 'assistant' : 'user';
    if (typeof msg.content === 'string') {
      if (msg.content.length > 0) {
        input.push({
          role,
          content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text: msg.content }],
        });
      }
      continue;
    }
    if (!Array.isArray(msg.content)) continue;
    if (role === 'user') {
      const userContent: Record<string, unknown>[] = [];
      for (const rawBlock of msg.content) {
        if (!rawBlock || typeof rawBlock !== 'object') continue;
        const block = rawBlock as Record<string, unknown>;
        if (block.type === 'tool_result') {
          const callId = typeof block.tool_use_id === 'string' ? block.tool_use_id : '';
          input.push({
            type: 'function_call_output',
            call_id: callId,
            output: extractToolResultText(block.content, block.is_error === true),
          });
        } else if (block.type === 'text' && typeof block.text === 'string' && block.text) {
          userContent.push({ type: 'input_text', text: block.text });
        } else if (block.type === 'document' && block.source && typeof block.source === 'object') {
          const src = block.source as Record<string, unknown>;
          if (src.type === 'text' && typeof src.data === 'string' && src.data) {
            userContent.push({ type: 'input_text', text: src.data });
          }
        } else if (block.type === 'image' && block.source && typeof block.source === 'object') {
          const src = block.source as Record<string, unknown>;
          if (src.type === 'base64' && typeof src.data === 'string') {
            const mediaType = typeof src.media_type === 'string' && src.media_type ? src.media_type : 'image/png';
            userContent.push({ type: 'input_image', image_url: `data:${mediaType};base64,${src.data}` });
          } else if (src.type === 'url' && typeof src.url === 'string') {
            userContent.push({ type: 'input_image', image_url: src.url });
          }
        }
      }
      if (userContent.length > 0) {
        input.push({ role: 'user', content: userContent });
      }
    } else {
      const assistantTexts: Record<string, unknown>[] = [];
      for (const rawBlock of msg.content) {
        if (!rawBlock || typeof rawBlock !== 'object') continue;
        const block = rawBlock as Record<string, unknown>;
        if (block.type === 'text' && typeof block.text === 'string' && block.text) {
          assistantTexts.push({ type: 'output_text', text: block.text });
        } else if (block.type === 'tool_use') {
          if (assistantTexts.length > 0) {
            input.push({ role: 'assistant', content: [...assistantTexts] });
            assistantTexts.length = 0;
          }
          const callId = typeof block.id === 'string' && block.id ? block.id : `call_${randomUUID().slice(0, 12)}`;
          const name = typeof block.name === 'string' ? block.name : '';
          const args = block.input !== undefined ? JSON.stringify(block.input) : '{}';
          input.push({
            type: 'function_call',
            call_id: callId,
            name,
            arguments: args,
          });
        }
      }
      if (assistantTexts.length > 0) {
        input.push({ role: 'assistant', content: assistantTexts });
      }
    }
  }

  const out: Record<string, unknown> = {
    model,
    input,
    store: false,
  };

  const systemText = extractTextFromBlocks(req.system);
  if (systemText) {
    out.instructions = systemText;
  }

  if (Array.isArray(req.tools) && req.tools.length > 0) {
    const tools: Record<string, unknown>[] = [];
    for (const item of req.tools) {
      if (!item || typeof item !== 'object') continue;
      const tool = item as Record<string, unknown>;
      const name = typeof tool.name === 'string' ? tool.name.trim() : '';
      if (!name) continue;
      if (!tool.input_schema || typeof tool.input_schema !== 'object' || Array.isArray(tool.input_schema)) {
        continue;
      }
      const description = typeof tool.description === 'string' && tool.description ? tool.description : undefined;
      tools.push({
        type: 'function',
        name,
        ...(description ? { description } : {}),
        parameters: sanitizeJsonSchemaForOpenAi(tool.input_schema),
      });
    }
    if (tools.length > 0) out.tools = tools;
  }

  if (out.tools && req.tool_choice && typeof req.tool_choice === 'object' && !Array.isArray(req.tool_choice)) {
    const tc = req.tool_choice as Record<string, unknown>;
    if (tc.type === 'auto') out.tool_choice = 'auto';
    else if (tc.type === 'none') out.tool_choice = 'none';
    else if (tc.type === 'any') out.tool_choice = 'required';
    else if (tc.type === 'tool' && typeof tc.name === 'string' && tc.name) {
      out.tool_choice = { type: 'function', name: tc.name };
    }
  }

  const clampedMax = clampMaxTokens(req.max_tokens, provider, model);
  if (clampedMax !== undefined) {
    out.max_output_tokens = clampedMax;
  }

  if (!isReasoning) {
    if (typeof req.temperature === 'number' && Number.isFinite(req.temperature)) {
      out.temperature = req.temperature;
    }
    if (typeof req.top_p === 'number' && Number.isFinite(req.top_p)) {
      out.top_p = req.top_p;
    }
  }

  const stream = req.stream === true;
  if (stream) {
    out.stream = true;
  }

  return {
    mode: 'responses',
    body: Buffer.from(JSON.stringify(out), 'utf8'),
    requestModel,
    model,
    stream,
  };
}

function parseToolArguments(raw: unknown): Record<string, unknown> {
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

export function mapFinishReason(finishReason: string, hasToolCalls: boolean): 'tool_use' | 'max_tokens' | 'end_turn' {
  if (finishReason === 'tool_calls' || finishReason === 'function_call' || hasToolCalls) {
    return 'tool_use';
  }
  if (finishReason === 'length' || finishReason === 'max_output_tokens') {
    return 'max_tokens';
  }
  return 'end_turn';
}

export function extractOpenAiErrorMessage(rawError: unknown): string | undefined {
  if (!rawError) return undefined;
  if (typeof rawError === 'string') return rawError.trim() || undefined;
  if (typeof rawError === 'object' && !Array.isArray(rawError)) {
    const obj = rawError as Record<string, unknown>;
    if (typeof obj.message === 'string' && obj.message.trim()) return obj.message.trim();
    if (obj.error && typeof obj.error === 'object' && !Array.isArray(obj.error)) {
      const inner = obj.error as Record<string, unknown>;
      if (typeof inner.message === 'string' && inner.message.trim()) return inner.message.trim();
    }
    try {
      return JSON.stringify(obj);
    } catch {
      return undefined;
    }
  }
  return String(rawError);
}

/**
 * 将 OpenAI `/v1/responses` 非流式 JSON 响应转换为 Anthropic Message JSON 响应。
 */
export function convertOpenAiResponsesToAnthropicResponse(
  resp: Record<string, unknown>,
  fallbackModel: string,
): Record<string, unknown> {
  const respError = extractOpenAiErrorMessage(resp.error);
  if (respError || resp.status === 'failed') {
    throw new Error(respError ?? 'Upstream OpenAI Responses request failed');
  }

  const id =
    typeof resp.id === 'string' && resp.id ? resp.id : `msg_${randomUUID().replace(/-/gu, '')}`;
  const model = typeof resp.model === 'string' && resp.model ? resp.model : fallbackModel;

  const contentBlocks: Record<string, unknown>[] = [];
  let hasToolCalls = false;
  const outputs = Array.isArray(resp.output) ? resp.output : [];

  for (const rawItem of outputs) {
    if (!rawItem || typeof rawItem !== 'object') continue;
    const item = rawItem as Record<string, unknown>;
    if (item.type === 'reasoning') {
      const parts: string[] = [];
      for (const list of [item.summary, item.content]) {
        if (!Array.isArray(list)) continue;
        for (const entry of list) {
          if (entry && typeof entry === 'object' && typeof (entry as Record<string, unknown>).text === 'string') {
            const text = (entry as Record<string, unknown>).text as string;
            if (text) parts.push(text);
          }
        }
      }
      const thinking = parts.join('\n');
      if (thinking) {
        contentBlocks.push({ type: 'thinking', thinking, signature: 'hd-gateway' });
      }
    } else if (item.type === 'message') {
      const text = extractTextFromBlocks(item.content);
      if (text) {
        contentBlocks.push({ type: 'text', text });
      }
    } else if (item.type === 'function_call') {
      hasToolCalls = true;
      const callId =
        (typeof item.call_id === 'string' && item.call_id) ||
        (typeof item.id === 'string' && item.id) ||
        `toolu_${randomUUID().slice(0, 12)}`;
      const name = typeof item.name === 'string' ? item.name : '';
      contentBlocks.push({
        type: 'tool_use',
        id: callId,
        name,
        input: parseToolArguments(item.arguments),
      });
    }
  }

  if (contentBlocks.length === 0 && typeof resp.output_text === 'string' && resp.output_text) {
    contentBlocks.push({ type: 'text', text: resp.output_text });
  }
  if (contentBlocks.length === 0) {
    contentBlocks.push({ type: 'text', text: '' });
  }

  const incomplete =
    resp.incomplete_details && typeof resp.incomplete_details === 'object'
      ? (resp.incomplete_details as Record<string, unknown>)
      : undefined;
  const finishReason =
    typeof incomplete?.reason === 'string' && incomplete.reason
      ? incomplete.reason
      : hasToolCalls
        ? 'tool_calls'
        : 'stop';

  const usage =
    resp.usage && typeof resp.usage === 'object' ? (resp.usage as Record<string, unknown>) : {};

  return {
    id,
    type: 'message',
    role: 'assistant',
    model,
    content: contentBlocks,
    stop_reason: mapFinishReason(finishReason, hasToolCalls),
    stop_sequence: null,
    usage: {
      input_tokens: typeof usage.input_tokens === 'number' ? usage.input_tokens : 0,
      output_tokens: typeof usage.output_tokens === 'number' ? usage.output_tokens : 0,
    },
  };
}

/**
 * 将 OpenAI `/v1/chat/completions`（或 `/v1/responses`）非流式 JSON 响应转换为 Anthropic Message JSON 响应。
 */
export function convertOpenAiToAnthropicResponse(
  openAiResp: Record<string, unknown>,
  fallbackModel: string,
): Record<string, unknown> {
  if (openAiResp.object === 'response' || Array.isArray(openAiResp.output)) {
    return convertOpenAiResponsesToAnthropicResponse(openAiResp, fallbackModel);
  }

  const choices = Array.isArray(openAiResp.choices) ? openAiResp.choices : [];
  const respError = extractOpenAiErrorMessage(openAiResp.error);
  if (respError && choices.length === 0) {
    throw new Error(respError);
  }

  const id =
    typeof openAiResp.id === 'string' && openAiResp.id
      ? openAiResp.id
      : `msg_${randomUUID().replace(/-/gu, '')}`;
  const model =
    typeof openAiResp.model === 'string' && openAiResp.model ? openAiResp.model : fallbackModel;

  const choice0 =
    choices[0] && typeof choices[0] === 'object' ? (choices[0] as Record<string, unknown>) : undefined;
  const message =
    choice0?.message && typeof choice0.message === 'object'
      ? (choice0.message as Record<string, unknown>)
      : {};

  const contentBlocks: Record<string, unknown>[] = [];
  const reasoning = extractReasoningText(message);
  if (reasoning) {
    contentBlocks.push({
      type: 'thinking',
      thinking: reasoning,
      signature: 'hd-gateway',
    });
  }

  if (typeof message.content === 'string' && message.content.length > 0) {
    contentBlocks.push({ type: 'text', text: message.content });
  } else if (Array.isArray(message.content)) {
    const text = extractTextFromBlocks(message.content);
    if (text) contentBlocks.push({ type: 'text', text });
  } else if (typeof choice0?.text === 'string' && choice0.text.length > 0) {
    contentBlocks.push({ type: 'text', text: choice0.text });
  }

  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  for (const rawTc of toolCalls) {
    if (!rawTc || typeof rawTc !== 'object') continue;
    const tc = rawTc as Record<string, unknown>;
    const fn = tc.function && typeof tc.function === 'object' ? (tc.function as Record<string, unknown>) : {};
    const tcId = typeof tc.id === 'string' && tc.id ? tc.id : `toolu_${randomUUID().slice(0, 12)}`;
    const tcName = typeof fn.name === 'string' ? fn.name : '';
    contentBlocks.push({
      type: 'tool_use',
      id: tcId,
      name: tcName,
      input: parseToolArguments(fn.arguments),
    });
  }

  if (toolCalls.length === 0 && message.function_call && typeof message.function_call === 'object') {
    const fc = message.function_call as Record<string, unknown>;
    const fcName = typeof fc.name === 'string' ? fc.name : '';
    if (fcName) {
      contentBlocks.push({
        type: 'tool_use',
        id: `toolu_${randomUUID().slice(0, 12)}`,
        name: fcName,
        input: parseToolArguments(fc.arguments),
      });
    }
  }

  if (contentBlocks.length === 0) {
    if (respError) throw new Error(respError);
    contentBlocks.push({ type: 'text', text: '' });
  }

  const hasToolCalls = contentBlocks.some((b) => b.type === 'tool_use');
  const finishReason = typeof choice0?.finish_reason === 'string' ? choice0.finish_reason : '';
  const usage =
    openAiResp.usage && typeof openAiResp.usage === 'object'
      ? (openAiResp.usage as Record<string, unknown>)
      : {};

  return {
    id,
    type: 'message',
    role: 'assistant',
    model,
    content: contentBlocks,
    stop_reason: mapFinishReason(finishReason, hasToolCalls),
    stop_sequence: null,
    usage: {
      input_tokens: typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : 0,
      output_tokens: typeof usage.completion_tokens === 'number' ? usage.completion_tokens : 0,
    },
  };
}
