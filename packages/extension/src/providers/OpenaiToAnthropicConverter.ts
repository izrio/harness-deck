/**
 * OpenAI Chat Completions / Responses ↔ Claude (Anthropic Messages) 本地协议转换器：
 *
 * 当用户在设置中开启「本地协议转换网关（默认关闭）」且服务商配置了 OpenAI 兼容地址时，
 * 代理层将 Claude Code 发出的 Anthropic `/v1/messages`（及 `/v1/messages/count_tokens`）请求
 * 转换为 OpenAI `/v1/chat/completions` 或 `/v1/responses` 请求发往上游，再将非流式 JSON 或流式 SSE 响应
 * 实时转换回 Anthropic Messages 协议格式。
 */
import type { ProviderConfig, ProviderModelMappingRule } from '@harness-deck/shared';
import {
  buildOpenAiChatRequest,
  buildOpenAiResponsesRequest,
  parseAnthropicRequestObject,
  type ConvertedOpenAiRequest,
  type OpenAiUpstreamMode,
} from './openaiRequestConverter.ts';

export {
  convertOpenAiResponsesToAnthropicResponse,
  convertOpenAiToAnthropicResponse,
  extractOpenAiErrorMessage,
  sanitizeJsonSchemaForOpenAi,
  type ConvertedOpenAiRequest,
  type OpenAiUpstreamMode,
} from './openaiRequestConverter.ts';
export {
  AnthropicSseEmitter,
  looksLikeSsePayload,
  pipeChatCompletionsStream,
  pipeOpenAiStreamToAnthropicSse,
  pipeResponsesApiStream,
  writeAnthropicResponseAsSse,
  writeSseEvent,
  type StreamPipeSummary,
} from './anthropicSseEmitter.ts';

function stripOpenAiModelPrefix(model: string | undefined): string {
  return (model?.trim() ?? '').replace(/^openai\//iu, '');
}

export function isTypicalOpenAiModelId(model: string | undefined): boolean {
  const clean = stripOpenAiModelPrefix(model);
  if (!clean) return false;
  return /^(gpt-|chatgpt-|o[134](?:-|$)|codex-)/iu.test(clean);
}

export function isReasoningOpenAiModelId(model: string | undefined): boolean {
  const clean = stripOpenAiModelPrefix(model);
  if (!clean) return false;
  return /^(o[134](?:-|$)|gpt-5)/iu.test(clean);
}

export function isResponsesOnlyModelId(model: string | undefined): boolean {
  const clean = stripOpenAiModelPrefix(model);
  if (!clean) return false;
  return /(?:^codex-|-codex(?:$|-)|^(?:gpt-5(?:\.\d+)?-pro|o[134]-pro)(?:$|-))/iu.test(clean);
}

export function selectOpenAiUpstreamMode(
  provider: ProviderConfig,
  targetModel?: string,
): { readonly mode: OpenAiUpstreamMode; readonly baseUrl: string } | undefined {
  const chatUrl = provider.openaiChatUrl?.trim();
  const responsesUrl = provider.openaiResponsesUrl?.trim();
  if (!chatUrl && !responsesUrl) return undefined;
  if (!chatUrl && responsesUrl) {
    return { mode: 'responses', baseUrl: responsesUrl };
  }
  if (chatUrl && /\/responses(?:\?.*)?$/iu.test(chatUrl)) {
    return { mode: 'responses', baseUrl: chatUrl };
  }
  if (responsesUrl && isResponsesOnlyModelId(targetModel)) {
    return { mode: 'responses', baseUrl: responsesUrl };
  }
  return { mode: 'chat', baseUrl: chatUrl! };
}

/**
 * 判断指定服务商的 Anthropic 请求是否应由本地网关转换为 OpenAI 协议。
 * 全局网关未开启时始终返回 false。
 */
export function shouldConvertOpenaiToAnthropic(
  provider: ProviderConfig,
  protocolGatewayEnabled: boolean,
  reqModel?: string,
  selectedModel?: string,
): boolean {
  if (!protocolGatewayEnabled) return false;
  if (!provider.openaiChatUrl?.trim() && !provider.openaiResponsesUrl?.trim()) return false;
  if (!provider.anthropicUrl?.trim() || provider.convertOpenaiToAnthropic === true) return true;
  return isTypicalOpenAiModelId(reqModel) || isTypicalOpenAiModelId(selectedModel);
}

/**
 * 根据服务商的灵活模型映射规则表匹配请求模型：
 * 1. 优先精确匹配（忽略大小写）；
 * 2. 其次匹配含 `*` 通配符的规则，命中多条时优先非通配符字面量最长的规则（更具体优先）。
 */
export function matchModelMapping(
  reqModel: string,
  rules: readonly ProviderModelMappingRule[] | undefined,
): string | undefined {
  const trimmedReq = reqModel.trim();
  if (!trimmedReq || !rules?.length) return undefined;
  const lowerReq = trimmedReq.toLowerCase();

  // Pass 1: 精确匹配（忽略大小写）
  for (const rule of rules) {
    const pattern = rule.pattern.trim();
    const target = rule.target.trim();
    if (!pattern || !target || pattern.includes('*')) continue;
    if (pattern.toLowerCase() === lowerReq) {
      return target;
    }
  }

  // Pass 2: 通配符匹配（按非通配符字面长度降序选最具体规则）
  let bestTarget: string | undefined;
  let bestLiteralLen = -1;
  for (const rule of rules) {
    const pattern = rule.pattern.trim();
    const target = rule.target.trim();
    if (!pattern || !target || !pattern.includes('*')) continue;
    const regexBody = pattern
      .split('*')
      .map((chunk) => chunk.replace(/[.+?^${}()|[\]\\]/gu, '\\$&'))
      .join('.*');
    const regex = new RegExp(`^${regexBody}$`, 'iu');
    if (!regex.test(trimmedReq)) continue;
    const literalLen = pattern.replace(/\*/gu, '').length;
    if (literalLen > bestLiteralLen) {
      bestLiteralLen = literalLen;
      bestTarget = target;
    }
  }

  return bestTarget;
}

/**
 * 根据服务商配置与当前选定模型，把代理/智能体发来的模型别名映射为服务商侧真实模型 id。
 * 若无需替换则返回 undefined。
 */
export function resolveMappedProviderModel(
  reqModel: string,
  provider: ProviderConfig,
  selectedModel?: string,
): string | undefined {
  if (!reqModel) return undefined;

  const customMapped = matchModelMapping(reqModel, provider.modelMapping);
  if (customMapped) {
    return customMapped !== reqModel ? customMapped : undefined;
  }

  const validSelected =
    selectedModel && (provider.models.length === 0 || provider.models.some((m) => m.id === selectedModel))
      ? selectedModel
      : undefined;
  if (validSelected && reqModel === validSelected) return undefined;

  const isKnownModel = provider.models.some((m) => m.id === reqModel);
  const hasSeparateSmall = Boolean(provider.smallModel && provider.smallModel !== provider.defaultModel);
  const isSmallTask =
    Boolean(hasSeparateSmall && reqModel === provider.smallModel) ||
    (!isKnownModel && /haiku|small|fast|flash|mini|turbo|air/iu.test(reqModel));

  if (validSelected) {
    if (isSmallTask) {
      const smallTarget = hasSeparateSmall ? provider.smallModel : validSelected;
      if (smallTarget && smallTarget !== reqModel) return smallTarget;
      return undefined;
    }
    return validSelected;
  }

  if (provider.models.some((m) => m.id === reqModel)) return undefined;
  if (provider.models.length === 0 && !provider.defaultModel) return undefined;

  const primaryTarget = provider.defaultModel ?? provider.models[0]?.id;
  const fallbackModel = isSmallTask ? (provider.smallModel ?? primaryTarget) : primaryTarget;
  if (!fallbackModel || fallbackModel === reqModel) return undefined;
  return fallbackModel;
}

/**
 * 本地估算 Anthropic `/v1/messages/count_tokens` 请求的输入 token 数，
 * 避免上游仅支持 OpenAI 协议时返回 404 导致 Claude Code 报错。
 */
export function estimateAnthropicTokens(rawBody: Buffer): { readonly input_tokens: number } {
  if (rawBody.length === 0) return { input_tokens: 1 };
  let charCount = rawBody.length;
  try {
    const parsed = JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object') {
      const relevant = {
        ...(parsed.system !== undefined ? { system: parsed.system } : {}),
        ...(parsed.messages !== undefined ? { messages: parsed.messages } : {}),
        ...(parsed.tools !== undefined ? { tools: parsed.tools } : {}),
      };
      charCount = JSON.stringify(relevant).length;
    }
  } catch {
    // 非法 JSON 时退回按原始字节长度估算
  }
  return { input_tokens: Math.max(1, Math.ceil(charCount / 3.5)) };
}

function resolveRequestModelInfo(
  req: Record<string, unknown>,
  provider: ProviderConfig,
  selectedModel?: string,
): { readonly requestModel: string; readonly model: string; readonly isReasoning: boolean } {
  const requestModel = typeof req.model === 'string' ? req.model.trim() : '';
  const mappedModel = resolveMappedProviderModel(requestModel, provider, selectedModel);
  const model = mappedModel ?? requestModel;
  return {
    requestModel,
    model,
    isReasoning: isReasoningOpenAiModelId(model),
  };
}

/**
 * 将 Anthropic `/v1/messages` 请求体转换为 OpenAI `/v1/chat/completions` 请求体。
 */
export function convertAnthropicToOpenAiRequest(
  rawBody: Buffer,
  provider: ProviderConfig,
  selectedModel?: string,
): ConvertedOpenAiRequest {
  const req = parseAnthropicRequestObject(rawBody);
  return buildOpenAiChatRequest(req, provider, resolveRequestModelInfo(req, provider, selectedModel));
}

/**
 * 将 Anthropic `/v1/messages` 请求体转换为 OpenAI `/v1/responses` 请求体。
 */
export function convertAnthropicToOpenAiResponsesRequest(
  rawBody: Buffer,
  provider: ProviderConfig,
  selectedModel?: string,
): ConvertedOpenAiRequest {
  const req = parseAnthropicRequestObject(rawBody);
  return buildOpenAiResponsesRequest(req, provider, resolveRequestModelInfo(req, provider, selectedModel));
}
