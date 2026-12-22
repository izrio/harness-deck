/**
 * 流式中断自动续传（Mid-Stream Continuation）：
 *
 * 当支持 assistant prefill / prefix 的上游在尚未发送终结事件（如 `message_stop`、`[DONE]`）前意外断流时，
 * 仅在已产生非空文本且未发生工具调用的情况下，安全构造续传请求体并剥离重复流启动帧，
 * 将后续流无缝拼接至既有客户端 SSE 连接。
 */
import type { ProviderProtocol } from '@harness-deck/shared';

export const DEFAULT_MAX_CONTINUATION_ATTEMPTS = 2;

export interface StreamContinuationCheckParams {
  readonly enabled: boolean;
  readonly protocol: ProviderProtocol;
  readonly targetUrl?: string;
  readonly sawTerminalEvent: boolean;
  readonly accumulatedText: string;
  readonly hasToolCalls: boolean;
  readonly attemptCount: number;
  readonly maxAttempts?: number;
}

const OPENAI_CHAT_PREFIX_HOSTS = /(?:^|\.)(?:deepseek\.com|moonshot\.cn|moonshot\.ai|kimi\.com)$/iu;

function extractHostname(targetUrl: string | undefined): string {
  const trimmed = targetUrl?.trim();
  if (!trimmed) return '';
  try {
    return new URL(trimmed).hostname.toLowerCase();
  } catch {
    const match = /^https?:\/\/([^/:?#]+)/iu.exec(trimmed);
    return match?.[1]?.toLowerCase() ?? '';
  }
}

/**
 * 判断指定协议与上游目标地址是否支持 assistant prefill / prefix 续传。
 * - `anthropic`: 原生支持尾部 assistant 预填消息；
 * - `openai-chat`: 仅在 DeepSeek / Kimi / Moonshot 等明确支持 `prefix: true` 的服务商启用，避免向官方 OpenAI 发送非标字段导致 400；
 * - `openai-responses` / `gemini`: 不支持。
 */
export function supportsAssistantPrefill(protocol: ProviderProtocol, targetUrl?: string): boolean {
  if (protocol === 'anthropic') return true;
  if (protocol === 'openai-chat') {
    const host = extractHostname(targetUrl);
    return Boolean(host && OPENAI_CHAT_PREFIX_HOSTS.test(host));
  }
  return false;
}

/**
 * 严格守卫是否允许触发一次流式截断自动续传：
 * 仅在开关启用、未见终结事件、已有非空累积文本、无工具调用（绝不猜测残缺工具 JSON）、
 * 重试次数未达上限且协议/服务商支持 prefill 时返回 `true`。
 */
export function canAttemptStreamContinuation(params: StreamContinuationCheckParams): boolean {
  if (!params.enabled) return false;
  if (params.sawTerminalEvent) return false;
  if (params.accumulatedText.trim().length === 0) return false;
  if (params.hasToolCalls) return false;
  const maxAttempts = params.maxAttempts ?? DEFAULT_MAX_CONTINUATION_ATTEMPTS;
  if (params.attemptCount < 0 || params.attemptCount >= maxAttempts) return false;
  return supportsAssistantPrefill(params.protocol, params.targetUrl);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

/**
 * 基于原始请求体与已输出文本构造续传请求体：
 * - `anthropic`: 追加 `{ role: 'assistant', content: accumulatedText }`（若末尾已是 assistant 消息则原地拼接，保证从最后 token 无缝续写）；
 * - `openai-chat` (DeepSeek / Kimi / Moonshot): 追加 `{ role: 'assistant', content: accumulatedText, prefix: true }`（若末尾已是 assistant 消息则合并并标记 `prefix: true`）。
 */
export function buildContinuationRequestBody(
  protocol: ProviderProtocol,
  originalBody: Buffer,
  accumulatedText: string,
  targetUrl?: string,
): Buffer | undefined {
  if (!accumulatedText || !supportsAssistantPrefill(protocol, targetUrl)) {
    return undefined;
  }

  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = asRecord(JSON.parse(originalBody.toString('utf8')));
  } catch {
    return undefined;
  }
  if (!parsed || !Array.isArray(parsed.messages)) {
    return undefined;
  }

  const messages = [...parsed.messages];
  const lastRaw = messages.length > 0 ? messages[messages.length - 1] : undefined;
  const lastMsg = asRecord(lastRaw);

  if (protocol === 'anthropic') {
    if (lastMsg?.role === 'assistant') {
      if (typeof lastMsg.content === 'string') {
        messages[messages.length - 1] = {
          ...lastMsg,
          content: `${lastMsg.content}${accumulatedText}`,
        };
      } else if (Array.isArray(lastMsg.content)) {
        const blocks = [...lastMsg.content];
        const tailBlock = blocks.length > 0 ? asRecord(blocks[blocks.length - 1]) : undefined;
        if (tailBlock?.type === 'text' && typeof tailBlock.text === 'string') {
          blocks[blocks.length - 1] = { ...tailBlock, text: `${tailBlock.text}${accumulatedText}` };
        } else {
          blocks.push({ type: 'text', text: accumulatedText });
        }
        messages[messages.length - 1] = { ...lastMsg, content: blocks };
      } else {
        messages[messages.length - 1] = { ...lastMsg, content: accumulatedText };
      }
    } else {
      messages.push({ role: 'assistant', content: accumulatedText });
    }
    return Buffer.from(JSON.stringify({ ...parsed, messages }), 'utf8');
  }

  if (protocol === 'openai-chat') {
    if (lastMsg?.role === 'assistant') {
      if (typeof lastMsg.content === 'string') {
        messages[messages.length - 1] = {
          ...lastMsg,
          content: `${lastMsg.content}${accumulatedText}`,
          prefix: true,
        };
      } else if (Array.isArray(lastMsg.content)) {
        messages[messages.length - 1] = {
          ...lastMsg,
          content: [...lastMsg.content, { type: 'text', text: accumulatedText }],
          prefix: true,
        };
      } else {
        messages[messages.length - 1] = {
          ...lastMsg,
          content: accumulatedText,
          prefix: true,
        };
      }
    } else {
      messages.push({ role: 'assistant', content: accumulatedText, prefix: true });
    }
    return Buffer.from(JSON.stringify({ ...parsed, messages }), 'utf8');
  }

  return undefined;
}

interface RawSseSegment {
  readonly block: string;
  readonly separator: string;
}

function splitSseSegments(chunk: string): RawSseSegment[] {
  const segments: RawSseSegment[] = [];
  const regex = /\r?\n\r?\n/gu;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(chunk)) !== null) {
    segments.push({
      block: chunk.slice(lastIndex, match.index),
      separator: match[0],
    });
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < chunk.length) {
    segments.push({
      block: chunk.slice(lastIndex),
      separator: '',
    });
  }
  return segments;
}

function extractSseBlockMeta(block: string): { readonly event?: string; readonly data: string } {
  let event: string | undefined;
  const dataLines: string[] = [];
  for (const rawLine of block.split(/\r?\n/u)) {
    if (rawLine.startsWith('event:')) {
      event = rawLine.slice(6).trim();
    } else if (rawLine.startsWith('data:')) {
      const val = rawLine.slice(5);
      dataLines.push(val.startsWith(' ') ? val.slice(1) : val);
    }
  }
  return { ...(event ? { event } : {}), data: dataLines.join('\n') };
}

function isEmptyOpenAiInitialRoleDelta(delta: Record<string, unknown>): boolean {
  if (delta.role !== 'assistant') return false;
  const hasContent = typeof delta.content === 'string' && delta.content.length > 0;
  const hasReasoning =
    (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) ||
    (typeof delta.reasoning === 'string' && delta.reasoning.length > 0) ||
    (Array.isArray(delta.reasoning_details) && delta.reasoning_details.length > 0);
  const hasTools = Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0;
  return !hasContent && !hasReasoning && !hasTools;
}

/**
 * 在将续传上游 SSE 流拼接到已打开的客户端 SSE 响应时，剥离重复的流起始帧：
 * - `anthropic`: 剥离重复的 `message_start` 以及初始空文本块的 `content_block_start`（index 0, empty text）；
 * - `openai-chat`: 剥离仅含 `delta: { role: 'assistant' }`（无内容/推理/工具调用/finish_reason）的初始空角色帧，
 *   若首帧同时携带 `role` 与非空 `content` 则仅移除 `role` 字段并保留增量文本；
 * - `openai-responses`: 剥离重复的 `response.created` / `response.in_progress`；
 * - `gemini`: 原样透传。
 */
export function stripDuplicateStreamStartEvents(protocol: ProviderProtocol, sseChunk: string): string {
  if (!sseChunk || protocol === 'gemini') return sseChunk;

  const segments = splitSseSegments(sseChunk);
  const kept: string[] = [];

  for (const { block, separator } of segments) {
    if (!block.trim()) {
      kept.push(block + separator);
      continue;
    }

    const meta = extractSseBlockMeta(block);
    const trimmedData = meta.data.trim();
    if (!trimmedData || trimmedData === '[DONE]') {
      kept.push(block + separator);
      continue;
    }

    let parsed: Record<string, unknown> | undefined;
    try {
      parsed = asRecord(JSON.parse(trimmedData));
    } catch {
      kept.push(block + separator);
      continue;
    }
    if (!parsed) {
      kept.push(block + separator);
      continue;
    }

    if (protocol === 'anthropic') {
      const evType = typeof parsed.type === 'string' ? parsed.type : (meta.event ?? '');
      if (evType === 'message_start') {
        continue;
      }
      if (evType === 'content_block_start') {
        const cb = asRecord(parsed.content_block);
        const idx = typeof parsed.index === 'number' ? parsed.index : -1;
        const emptyText = cb?.type === 'text' && (cb.text === '' || cb.text === undefined);
        if (idx === 0 && emptyText) {
          continue;
        }
      }
      kept.push(block + separator);
      continue;
    }

    if (protocol === 'openai-chat') {
      const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
      const choice0 = asRecord(choices[0]);
      const delta = asRecord(choice0?.delta);
      const hasFinish = typeof choice0?.finish_reason === 'string' && choice0.finish_reason.length > 0;
      if (delta && !hasFinish && isEmptyOpenAiInitialRoleDelta(delta)) {
        continue;
      }
      if (delta && delta.role === 'assistant') {
        const { role: _ignored, ...restDelta } = delta;
        const nextChoices = choices.map((c, idx) => (idx === 0 ? { ...choice0, delta: restDelta } : c));
        const rebuilt = `data: ${JSON.stringify({ ...parsed, choices: nextChoices })}`;
        kept.push(rebuilt + separator);
        continue;
      }
      kept.push(block + separator);
      continue;
    }

    if (protocol === 'openai-responses') {
      const evType = typeof parsed.type === 'string' ? parsed.type : (meta.event ?? '');
      if (evType === 'response.created' || evType === 'response.in_progress') {
        continue;
      }
      kept.push(block + separator);
      continue;
    }

    kept.push(block + separator);
  }

  return kept.join('');
}
