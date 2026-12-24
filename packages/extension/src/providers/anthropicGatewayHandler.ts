/**
 * 本机服务商代理的 Anthropic -> OpenAI 协议转换网关处理器，以及 URL 拼接、请求头清洗、模型改写与参数重试工具。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ProviderConfig, ProviderGatewayLogEntry } from '@harness-deck/shared';
import type { FetchImpl } from './modelDiscovery.ts';
import {
  convertAnthropicToOpenAiRequest,
  convertAnthropicToOpenAiResponsesRequest,
  convertOpenAiToAnthropicResponse,
  estimateAnthropicTokens,
  extractOpenAiErrorMessage,
  looksLikeSsePayload,
  pipeOpenAiStreamToAnthropicSse,
  resolveMappedProviderModel,
  selectOpenAiUpstreamMode,
  writeAnthropicResponseAsSse,
  writeSseEvent,
  type OpenAiUpstreamMode,
} from './OpenaiToAnthropicConverter.ts';

export const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
  'authorization',
  'x-api-key',
]);

const MAX_PARAM_RETRIES = 3;

export interface AnthropicGatewayContext {
  readonly getApiKey: (id: string) => Promise<string | undefined>;
  readonly getSelectedModel?: (providerId: string, scope?: string) => string | undefined;
  readonly fetchImpl: FetchImpl;
  readonly appendGatewayLog: (
    entry: Omit<ProviderGatewayLogEntry, 'id' | 'timestamp'>,
    opts?: { readonly replaceId?: string; readonly writeOutput?: boolean },
  ) => string;
}

/**
 * 拼接服务商配置的 Base URL 与智能体发来的子路径，自动消除重复斜杠、保留原有查询参数，
 * 并去重 `/v1`、`/v1beta/openai`、`/chat/completions` 或 `/responses` 等完整端点路径。
 */
export function joinUpstreamUrl(baseUrl: string, subPath: string, search = ''): string {
  const trimmedBase = baseUrl.trim();
  const qIdx = trimmedBase.indexOf('?');
  const baseNoQuery = (qIdx >= 0 ? trimmedBase.slice(0, qIdx) : trimmedBase).replace(/\/+$/u, '');
  const baseQuery = qIdx >= 0 ? trimmedBase.slice(qIdx + 1) : '';
  const extraQuery = search.startsWith('?') ? search.slice(1) : search;

  let cleanBase = baseNoQuery;
  let cleanSub = subPath.startsWith('/') ? subPath : `/${subPath}`;
  if (/\/chat\/completions$/iu.test(cleanBase) && /^\/(?:v1\/)?chat\/completions$/iu.test(cleanSub)) {
    cleanSub = '/';
  } else if (/\/responses$/iu.test(cleanBase) && /^\/(?:v1\/)?responses$/iu.test(cleanSub)) {
    cleanSub = '/';
  } else if (/\/chat\/completions$/iu.test(cleanBase) && /^\/(?:v1\/)?responses$/iu.test(cleanSub)) {
    cleanBase = cleanBase.replace(/\/chat\/completions$/iu, '');
    cleanSub = '/responses';
  } else if (/\/responses$/iu.test(cleanBase) && /^\/(?:v1\/)?chat\/completions$/iu.test(cleanSub)) {
    cleanBase = cleanBase.replace(/\/responses$/iu, '');
    cleanSub = '/chat/completions';
  } else if (/(?:\/v\d+(?:(?:alpha|beta)\d*)?|\/openai)$/iu.test(cleanBase) && /^\/v1(\/|$)/iu.test(cleanSub)) {
    // 若 Base URL 已以 /v1、/v3、/v4、/v1beta 或 /openai 结尾，而客户端又拼了 /v1/...，去重 /v1
    cleanSub = cleanSub.slice(3) || '/';
  }

  const joined = cleanSub === '/' ? cleanBase : `${cleanBase}${cleanSub}`;
  const mergedParams = new URLSearchParams(baseQuery);
  if (extraQuery) {
    for (const [k, v] of new URLSearchParams(extraQuery).entries()) {
      mergedParams.set(k, v);
    }
  }
  const finalQuery = mergedParams.toString();
  return finalQuery ? `${joined}?${finalQuery}` : joined;
}

/** 剥离仅适用于 Anthropic 接口的查询参数（例如 Claude Code 固定附加的 `?beta=true`），避免 OpenAI 网关拒收。 */
function stripAnthropicSearchParams(search: string): string {
  if (!search) return '';
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  params.delete('beta');
  const next = params.toString();
  return next ? `?${next}` : '';
}

/**
 * 当智能体发来的请求体 `model` 不在服务商的模型列表里（例如 Claude Code 发 `claude-haiku-...` 生成标题、或发 `default`）时，
 * 按规则替换为服务商的 `smallModel` 或当前选中的模型 / `defaultModel`。
 */
export function rewriteModelInPayload(
  rawBody: Buffer,
  provider: ProviderConfig,
  selectedModel?: string,
): Buffer {
  return rewriteModelDetailsInPayload(rawBody, provider, selectedModel).body;
}

export function rewriteModelDetailsInPayload(
  rawBody: Buffer,
  provider: ProviderConfig,
  selectedModel?: string,
): { readonly body: Buffer; readonly requestModel?: string; readonly mappedModel?: string } {
  if (rawBody.length === 0) return { body: rawBody };
  let parsed: Record<string, unknown>;
  try {
    const val = JSON.parse(rawBody.toString('utf8')) as unknown;
    if (!val || typeof val !== 'object' || Array.isArray(val)) return { body: rawBody };
    parsed = val as Record<string, unknown>;
  } catch {
    return { body: rawBody };
  }

  const reqModel = typeof parsed.model === 'string' ? parsed.model.trim() : '';
  if (provider.models.length === 0 && !provider.modelMapping?.length) {
    return {
      body: rawBody,
      ...(reqModel ? { requestModel: reqModel, mappedModel: reqModel } : {}),
    };
  }
  const fallbackModel = resolveMappedProviderModel(reqModel, provider, selectedModel);
  if (!fallbackModel) {
    return {
      body: rawBody,
      ...(reqModel ? { requestModel: reqModel, mappedModel: reqModel } : {}),
    };
  }
  parsed.model = fallbackModel;
  return {
    body: Buffer.from(JSON.stringify(parsed), 'utf8'),
    ...(reqModel ? { requestModel: reqModel } : {}),
    mappedModel: fallbackModel,
  };
}

export function extractModelFromBody(rawBody: Buffer): string | undefined {
  if (rawBody.length === 0) return undefined;
  try {
    const parsed = JSON.parse(rawBody.toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const model = (parsed as Record<string, unknown>).model;
    return typeof model === 'string' && model.trim() ? model.trim() : undefined;
  } catch {
    return undefined;
  }
}

export function extractClientToken(req: IncomingMessage): string | undefined {
  const xApiKey = req.headers['x-api-key'];
  if (typeof xApiKey === 'string' && xApiKey.trim()) {
    return xApiKey.trim();
  }
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    const match = /^Bearer\s+(.+)$/iu.exec(auth.trim());
    if (match?.[1]?.trim()) {
      return match[1].trim();
    }
  }
  return undefined;
}

export function buildForwardHeaders(rawHeaders: IncomingMessage['headers']): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawHeaders)) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || value === undefined) continue;
    // 跳过压缩编码头，让 fetch 自动解码并以干净字节流回传客户端
    if (lower === 'accept-encoding') continue;
    headers[key] = Array.isArray(value) ? value.join(', ') : value;
  }
  return headers;
}

function buildOpenAiForwardHeaders(rawHeaders: IncomingMessage['headers'], stream: boolean): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawHeaders)) {
    const lower = key.toLowerCase();
    if (
      HOP_BY_HOP_HEADERS.has(lower) ||
      lower === 'accept-encoding' ||
      lower === 'content-encoding' ||
      lower === 'accept' ||
      lower.startsWith('anthropic-') ||
      lower.startsWith('x-stainless-') ||
      lower.startsWith('x-claude-') ||
      lower === 'x-app' ||
      lower === 'user-agent' ||
      value === undefined
    ) {
      continue;
    }
    headers[key] = Array.isArray(value) ? value.join(', ') : value;
  }
  headers['content-type'] = 'application/json';
  headers['accept'] = stream ? 'text/event-stream, application/json' : 'application/json';
  return headers;
}

function shouldFallbackToResponsesApi(status: number, errText: string, mode: OpenAiUpstreamMode): boolean {
  if (mode !== 'chat') return false;
  if (status !== 400 && status !== 404 && status !== 422) return false;
  return /\/v1\/responses|\/responses\b|not a chat model|only supported in.*responses|does not support chat completions|use the responses api/iu.test(
    errText,
  );
}

export function buildRetryOpenAiPayload(
  payloadBuf: Buffer,
  status: number,
  errText: string,
  mode: OpenAiUpstreamMode,
): { readonly body: Buffer; readonly reason: string } | undefined {
  if (status !== 400 && status !== 422) return undefined;
  let parsed: Record<string, unknown>;
  try {
    const val = JSON.parse(payloadBuf.toString('utf8')) as unknown;
    if (!val || typeof val !== 'object' || Array.isArray(val)) return undefined;
    parsed = val as Record<string, unknown>;
  } catch {
    return undefined;
  }

  let changed = false;
  const reasons: string[] = [];

  if (mode === 'chat') {
    if (
      /max_completion_tokens/iu.test(errText) &&
      'max_tokens' in parsed &&
      !/unsupported|unknown|unrecognized|not allowed|extra/iu.test(errText.replace(/max_tokens/giu, ''))
    ) {
      parsed.max_completion_tokens = parsed.max_tokens;
      delete parsed.max_tokens;
      changed = true;
      reasons.push('max_tokens -> max_completion_tokens');
    } else if (/max_completion_tokens/iu.test(errText) && 'max_completion_tokens' in parsed) {
      parsed.max_tokens = parsed.max_completion_tokens;
      delete parsed.max_completion_tokens;
      changed = true;
      reasons.push('max_completion_tokens -> max_tokens');
    }
  }

  if (
    !changed &&
    /max_tokens|max_output_tokens|max_completion_tokens|context_length|range of \[1,\s*\d+\]|less than or equal to \d+/iu.test(
      errText,
    )
  ) {
    const curKey =
      typeof parsed.max_output_tokens === 'number'
        ? 'max_output_tokens'
        : typeof parsed.max_tokens === 'number'
          ? 'max_tokens'
          : typeof parsed.max_completion_tokens === 'number'
            ? 'max_completion_tokens'
            : undefined;
    if (curKey) {
      const curLimit = parsed[curKey] as number;
      const capMatch =
        /(?:<=|less than or equal to|max(?:imum)?(?: allowed)?(?: is|:)?|range of \[1,\s*|up to )\s*(\d{3,6})/iu.exec(
          errText,
        ) ?? /\[1,\s*(\d{3,6})\]/iu.exec(errText);
      const parsedCap = capMatch?.[1] ? Number(capMatch[1]) : undefined;
      let nextLimit: number | undefined;
      if (parsedCap && Number.isFinite(parsedCap) && parsedCap > 0 && parsedCap < curLimit) {
        nextLimit = parsedCap;
      } else if (curLimit > 8_192) {
        nextLimit = 8_192;
      } else if (curLimit > 4_096) {
        nextLimit = 4_096;
      }
      if (nextLimit !== undefined && nextLimit < curLimit) {
        parsed[curKey] = nextLimit;
        changed = true;
        reasons.push(`${curKey} -> ${nextLimit}`);
      }
    }
  }

  if (/stream_options/iu.test(errText) && 'stream_options' in parsed) {
    delete parsed.stream_options;
    changed = true;
    reasons.push('strip stream_options');
  }

  const isUnknownFieldErr =
    /extra inputs are not permitted|unrecognized|unknown (?:field|parameter|property)|additional properties/iu.test(
      errText,
    );

  if ((/reasoning_content/iu.test(errText) || isUnknownFieldErr) && Array.isArray(parsed.messages)) {
    let stripped = false;
    for (const msg of parsed.messages) {
      if (msg && typeof msg === 'object' && !Array.isArray(msg) && 'reasoning_content' in msg) {
        delete (msg as Record<string, unknown>).reasoning_content;
        stripped = true;
      }
    }
    if (stripped) {
      changed = true;
      reasons.push('strip reasoning_content');
    }
  }

  if (/temperature/iu.test(errText) && 'temperature' in parsed) {
    delete parsed.temperature;
    changed = true;
    reasons.push('strip temperature');
  }

  if (/top_p/iu.test(errText) && 'top_p' in parsed) {
    delete parsed.top_p;
    changed = true;
    reasons.push('strip top_p');
  }

  if (/\bstop\b/iu.test(errText) && 'stop' in parsed) {
    delete parsed.stop;
    changed = true;
    reasons.push('strip stop');
  }

  if (/tool_choice/iu.test(errText) && 'tool_choice' in parsed) {
    delete parsed.tool_choice;
    changed = true;
    reasons.push('strip tool_choice');
  }

  if (mode === 'responses' && /\bstore\b/iu.test(errText) && 'store' in parsed) {
    delete parsed.store;
    changed = true;
    reasons.push('strip store');
  }

  // 部分 OpenAI 兼容网关不支持 stream_options 但只返回笼统的参数错误，兜底剥离一次重试
  if (
    !changed &&
    'stream_options' in parsed &&
    (isUnknownFieldErr || /invalid|unsupported|parameter|参数/iu.test(errText))
  ) {
    delete parsed.stream_options;
    changed = true;
    reasons.push('strip stream_options');
  }

  if (!changed) return undefined;
  return {
    body: Buffer.from(JSON.stringify(parsed), 'utf8'),
    reason: reasons.join(', '),
  };
}

export function parseUpstreamErrorText(errText: string, status: number): string {
  let message = errText || `Upstream HTTP ${status}`;
  if (errText) {
    try {
      const errJson = JSON.parse(errText) as { error?: unknown; message?: unknown };
      const extracted = extractOpenAiErrorMessage(errJson.error ?? errJson);
      if (extracted) {
        message = extracted;
      } else if (typeof errJson.message === 'string' && errJson.message) {
        message = errJson.message;
      }
    } catch {
      // 保留原始文本错误
    }
  }
  return message;
}

export function writeJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

export async function handleAnthropicViaOpenAi(
  ctx: AnthropicGatewayContext,
  req: IncomingMessage,
  res: ServerResponse,
  provider: ProviderConfig,
  subPath: string,
  search: string,
  bodyBuf: Buffer,
  scope?: string,
): Promise<void> {
  const startedAt = Date.now();
  const method = req.method ?? 'POST';

  if (/\/(?:messages\/)?count_tokens$/u.test(subPath)) {
    const estimate = estimateAnthropicTokens(bodyBuf);
    const reqModel = extractModelFromBody(bodyBuf);
    ctx.appendGatewayLog({
      level: 'info',
      providerId: provider.id,
      providerName: provider.name,
      protocol: 'anthropic',
      converted: true,
      method,
      path: subPath,
      ...(reqModel ? { requestModel: reqModel } : {}),
      status: 200,
      durationMs: Date.now() - startedAt,
      message: `Local count_tokens estimate (${estimate.input_tokens} tokens)`,
    });
    writeJson(res, 200, estimate);
    return;
  }

  if (method === 'GET' && /^\/(?:v1\/)?models$/u.test(subPath)) {
    writeJson(res, 200, {
      data: provider.models.map((m) => ({
        id: m.id,
        display_name: m.name || m.id,
        type: 'model',
      })),
    });
    return;
  }

  const singleModelMatch = method === 'GET' ? /^\/(?:v1\/)?models\/([^/]+)$/u.exec(subPath) : null;
  if (singleModelMatch) {
    const wantedId = decodeURIComponent(singleModelMatch[1]!);
    const found = provider.models.find((m) => m.id === wantedId);
    writeJson(res, 200, {
      id: found?.id ?? wantedId,
      display_name: found?.name || found?.id || wantedId,
      type: 'model',
    });
    return;
  }

  if (method !== 'POST') {
    writeJson(res, 404, {
      type: 'error',
      error: { message: `Unsupported Anthropic gateway endpoint: ${method} ${subPath}`, type: 'not_found_error' },
    });
    return;
  }

  const selectedModel = ctx.getSelectedModel?.(provider.id, scope);
  const reqModelHint = extractModelFromBody(bodyBuf);
  const previewModel =
    (reqModelHint ? resolveMappedProviderModel(reqModelHint, provider, selectedModel) : undefined) ??
    reqModelHint ??
    selectedModel ??
    provider.defaultModel;

  const initialUpstream = selectOpenAiUpstreamMode(provider, previewModel);
  if (!initialUpstream) {
    const msg = `Provider "${provider.name}" has no OpenAI URL configured`;
    ctx.appendGatewayLog({
      level: 'error',
      providerId: provider.id,
      providerName: provider.name,
      protocol: 'anthropic',
      converted: true,
      method,
      path: subPath,
      status: 400,
      durationMs: Date.now() - startedAt,
      message: msg,
    });
    writeJson(res, 400, {
      type: 'error',
      error: { message: msg, type: 'invalid_request_error' },
    });
    return;
  }

  let currentMode: OpenAiUpstreamMode = initialUpstream.mode;
  let currentBaseUrl = initialUpstream.baseUrl;
  let converted: ReturnType<typeof convertAnthropicToOpenAiRequest>;
  try {
    converted =
      currentMode === 'responses'
        ? convertAnthropicToOpenAiResponsesRequest(bodyBuf, provider, selectedModel)
        : convertAnthropicToOpenAiRequest(bodyBuf, provider, selectedModel);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    ctx.appendGatewayLog({
      level: 'error',
      providerId: provider.id,
      providerName: provider.name,
      protocol: 'anthropic',
      converted: true,
      method,
      path: subPath,
      status: 400,
      durationMs: Date.now() - startedAt,
      message: `Request conversion failed: ${msg}`,
    });
    writeJson(res, 400, {
      type: 'error',
      error: { message: msg, type: 'invalid_request_error' },
    });
    return;
  }

  const cleanSearch = stripAnthropicSearchParams(search);
  const buildTargetUrl = (base: string, mode: OpenAiUpstreamMode): string =>
    joinUpstreamUrl(base, mode === 'responses' ? '/v1/responses' : '/v1/chat/completions', cleanSearch);

  let targetUrl = buildTargetUrl(currentBaseUrl, currentMode);
  const realApiKey = (await ctx.getApiKey(provider.id))?.trim();
  const headers = buildOpenAiForwardHeaders(req.headers, converted.stream);
  if (realApiKey) {
    headers['authorization'] = `Bearer ${realApiKey}`;
  } else {
    ctx.appendGatewayLog({
      level: 'warn',
      providerId: provider.id,
      providerName: provider.name,
      protocol: 'anthropic',
      converted: true,
      method,
      path: subPath,
      targetUrl,
      ...(converted.requestModel ? { requestModel: converted.requestModel } : {}),
      mappedModel: converted.model,
      message: 'No API Key saved for this provider; forwarding without Authorization header',
    });
  }

  const abort = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) abort.abort();
  };
  res.once('close', onClose);

  const pendingLogId = ctx.appendGatewayLog(
    {
      level: 'info',
      providerId: provider.id,
      providerName: provider.name,
      protocol: 'anthropic',
      converted: true,
      method,
      path: subPath,
      targetUrl,
      ...(converted.requestModel ? { requestModel: converted.requestModel } : {}),
      mappedModel: converted.model,
      message: 'Converting and forwarding request to upstream...',
    },
    { writeOutput: false },
  );

  const finalizeStreamSummary = (
    summary: Awaited<ReturnType<typeof pipeOpenAiStreamToAnthropicSse>>,
    retryDetail: string | undefined,
    sourceLabel: string,
  ): void => {
    if (!res.headersSent) {
      const errMessage = summary.streamError
        ? `Upstream stream error: ${summary.streamError}`
        : 'Upstream SSE stream completed with empty output';
      ctx.appendGatewayLog(
        {
          level: 'error',
          providerId: provider.id,
          providerName: provider.name,
          protocol: 'anthropic',
          converted: true,
          method,
          path: subPath,
          targetUrl,
          ...(converted.requestModel ? { requestModel: converted.requestModel } : {}),
          mappedModel: converted.model,
          status: 502,
          durationMs: Date.now() - startedAt,
          message: errMessage,
          detail: [
            `mode=${currentMode}`,
            `chunks=${summary.chunkCount}`,
            `finish=${summary.finishReason || 'none'}`,
            ...(retryDetail ? [`retry=${retryDetail}`] : []),
          ].join(', '),
        },
        { replaceId: pendingLogId },
      );
      writeJson(res, 502, {
        type: 'error',
        error: { type: 'api_error', message: errMessage },
      });
      return;
    }

    if (!res.destroyed && !res.writableEnded) res.end();
    const streamDetail = [
      `mode=${currentMode}`,
      `chunks=${summary.chunkCount}`,
      `finish=${summary.finishReason || 'stop'}`,
      `in=${summary.inputTokens}`,
      `out=${summary.outputTokens}`,
      ...(retryDetail ? [`retry=${retryDetail}`] : []),
    ].join(', ');
    ctx.appendGatewayLog(
      {
        level: summary.streamError ? 'error' : summary.hasOutput ? 'info' : 'warn',
        providerId: provider.id,
        providerName: provider.name,
        protocol: 'anthropic',
        converted: true,
        method,
        path: subPath,
        targetUrl,
        ...(converted.requestModel ? { requestModel: converted.requestModel } : {}),
        mappedModel: converted.model,
        status: 200,
        durationMs: Date.now() - startedAt,
        message: summary.streamError
          ? `Upstream stream error: ${summary.streamError}`
          : summary.hasOutput
            ? sourceLabel
            : 'Upstream SSE stream completed with empty output',
        detail: streamDetail,
      },
      { replaceId: pendingLogId },
    );
  };

  try {
    let currentPayload = converted.body;
    const retryReasons: string[] = [];
    let upstreamRes = await ctx.fetchImpl(targetUrl, {
      method: 'POST',
      headers,
      body: new Uint8Array(currentPayload),
      signal: abort.signal,
    });

    let lastErrText: string | undefined;
    for (let attempt = 0; attempt < MAX_PARAM_RETRIES && !upstreamRes.ok; attempt++) {
      if (upstreamRes.status !== 400 && upstreamRes.status !== 404 && upstreamRes.status !== 422) {
        break;
      }
      const errText = await upstreamRes.text().catch(() => '');
      lastErrText = errText;

      if (shouldFallbackToResponsesApi(upstreamRes.status, errText, currentMode)) {
        const fallbackBase = provider.openaiResponsesUrl?.trim() || provider.openaiChatUrl?.trim();
        if (fallbackBase) {
          currentMode = 'responses';
          currentBaseUrl = fallbackBase;
          targetUrl = buildTargetUrl(currentBaseUrl, currentMode);
          converted = convertAnthropicToOpenAiResponsesRequest(bodyBuf, provider, selectedModel);
          currentPayload = converted.body;
          retryReasons.push('fallback -> /v1/responses');
          ctx.appendGatewayLog({
            level: 'warn',
            providerId: provider.id,
            providerName: provider.name,
            protocol: 'anthropic',
            converted: true,
            method,
            path: subPath,
            targetUrl,
            ...(converted.requestModel ? { requestModel: converted.requestModel } : {}),
            mappedModel: converted.model,
            status: upstreamRes.status,
            durationMs: Date.now() - startedAt,
            message: 'Upstream requires Responses API; retrying via /v1/responses',
            ...(errText ? { detail: errText.slice(0, 400) } : {}),
          });
          lastErrText = undefined;
          upstreamRes = await ctx.fetchImpl(targetUrl, {
            method: 'POST',
            headers,
            body: new Uint8Array(currentPayload),
            signal: abort.signal,
          });
          continue;
        }
      }

      const retryPlan = buildRetryOpenAiPayload(currentPayload, upstreamRes.status, errText, currentMode);
      if (!retryPlan) break;

      retryReasons.push(retryPlan.reason);
      ctx.appendGatewayLog({
        level: 'warn',
        providerId: provider.id,
        providerName: provider.name,
        protocol: 'anthropic',
        converted: true,
        method,
        path: subPath,
        targetUrl,
        ...(converted.requestModel ? { requestModel: converted.requestModel } : {}),
        mappedModel: converted.model,
        status: upstreamRes.status,
        durationMs: Date.now() - startedAt,
        message: `Upstream rejected parameters; retrying (${retryPlan.reason})`,
        ...(errText ? { detail: errText.slice(0, 400) } : {}),
      });
      currentPayload = retryPlan.body;
      lastErrText = undefined;
      upstreamRes = await ctx.fetchImpl(targetUrl, {
        method: 'POST',
        headers,
        body: new Uint8Array(currentPayload),
        signal: abort.signal,
      });
    }

    const retryDetail = retryReasons.length > 0 ? retryReasons.join('; ') : undefined;

    if (!upstreamRes.ok) {
      const errText = lastErrText ?? (await upstreamRes.text().catch(() => ''));
      const message = parseUpstreamErrorText(errText, upstreamRes.status);
      ctx.appendGatewayLog(
        {
          level: 'error',
          providerId: provider.id,
          providerName: provider.name,
          protocol: 'anthropic',
          converted: true,
          method,
          path: subPath,
          targetUrl,
          ...(converted.requestModel ? { requestModel: converted.requestModel } : {}),
          mappedModel: converted.model,
          status: upstreamRes.status,
          durationMs: Date.now() - startedAt,
          message,
          ...(errText ? { detail: errText.slice(0, 500) } : {}),
        },
        { replaceId: pendingLogId },
      );
      writeJson(res, upstreamRes.status, {
        type: 'error',
        error: { type: 'api_error', message },
      });
      return;
    }

    const respContentType = (upstreamRes.headers.get('content-type') ?? '').toLowerCase();
    if (converted.stream && upstreamRes.body && respContentType.includes('text/event-stream')) {
      const summary = await pipeOpenAiStreamToAnthropicSse(upstreamRes.body, res, converted.model);
      finalizeStreamSummary(
        summary,
        retryDetail,
        currentMode === 'responses'
          ? 'Streamed response converted (OpenAI Responses SSE -> Anthropic SSE)'
          : 'Streamed response converted (OpenAI SSE -> Anthropic SSE)',
      );
      return;
    }

    const rawRespText = await upstreamRes.text();
    if (converted.stream && looksLikeSsePayload(rawRespText)) {
      const encoded = new TextEncoder().encode(rawRespText);
      const fallbackStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoded);
          controller.close();
        },
      });
      const summary = await pipeOpenAiStreamToAnthropicSse(fallbackStream, res, converted.model);
      finalizeStreamSummary(
        summary,
        retryDetail,
        'Streamed response converted (OpenAI SSE payload -> Anthropic SSE)',
      );
      return;
    }

    let openAiJson: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawRespText) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Upstream OpenAI response is not a JSON object');
      }
      openAiJson = parsed as Record<string, unknown>;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      ctx.appendGatewayLog(
        {
          level: 'error',
          providerId: provider.id,
          providerName: provider.name,
          protocol: 'anthropic',
          converted: true,
          method,
          path: subPath,
          targetUrl,
          ...(converted.requestModel ? { requestModel: converted.requestModel } : {}),
          mappedModel: converted.model,
          status: 502,
          durationMs: Date.now() - startedAt,
          message: msg,
          ...(rawRespText ? { detail: rawRespText.slice(0, 400) } : {}),
        },
        { replaceId: pendingLogId },
      );
      writeJson(res, 502, {
        type: 'error',
        error: { message: msg, type: 'api_error' },
      });
      return;
    }

    let anthropicResp: Record<string, unknown>;
    try {
      anthropicResp = convertOpenAiToAnthropicResponse(openAiJson, converted.model);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      ctx.appendGatewayLog(
        {
          level: 'error',
          providerId: provider.id,
          providerName: provider.name,
          protocol: 'anthropic',
          converted: true,
          method,
          path: subPath,
          targetUrl,
          ...(converted.requestModel ? { requestModel: converted.requestModel } : {}),
          mappedModel: converted.model,
          status: 502,
          durationMs: Date.now() - startedAt,
          message: `Upstream error in response: ${msg}`,
          ...(rawRespText ? { detail: rawRespText.slice(0, 400) } : {}),
        },
        { replaceId: pendingLogId },
      );
      writeJson(res, 502, {
        type: 'error',
        error: { message: msg, type: 'api_error' },
      });
      return;
    }

    if (converted.stream) {
      writeAnthropicResponseAsSse(res, anthropicResp);
      if (!res.destroyed && !res.writableEnded) res.end();
      ctx.appendGatewayLog(
        {
          level: 'info',
          providerId: provider.id,
          providerName: provider.name,
          protocol: 'anthropic',
          converted: true,
          method,
          path: subPath,
          targetUrl,
          ...(converted.requestModel ? { requestModel: converted.requestModel } : {}),
          mappedModel: converted.model,
          status: 200,
          durationMs: Date.now() - startedAt,
          message: 'Non-stream upstream JSON wrapped as Anthropic SSE',
          ...(retryDetail ? { detail: `retry=${retryDetail}` } : {}),
        },
        { replaceId: pendingLogId },
      );
      return;
    }

    writeJson(res, 200, anthropicResp);
    ctx.appendGatewayLog(
      {
        level: 'info',
        providerId: provider.id,
        providerName: provider.name,
        protocol: 'anthropic',
        converted: true,
        method,
        path: subPath,
        targetUrl,
        ...(converted.requestModel ? { requestModel: converted.requestModel } : {}),
        mappedModel: converted.model,
        status: 200,
        durationMs: Date.now() - startedAt,
        message:
          currentMode === 'responses'
            ? 'Non-stream response converted (OpenAI Responses -> Anthropic)'
            : 'Non-stream response converted (OpenAI -> Anthropic)',
        ...(retryDetail ? { detail: `retry=${retryDetail}` } : {}),
      },
      { replaceId: pendingLogId },
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    ctx.appendGatewayLog(
      {
        level: abort.signal.aborted ? 'warn' : 'error',
        providerId: provider.id,
        providerName: provider.name,
        protocol: 'anthropic',
        converted: true,
        method,
        path: subPath,
        targetUrl,
        ...(converted.requestModel ? { requestModel: converted.requestModel } : {}),
        mappedModel: converted.model,
        status: 502,
        durationMs: Date.now() - startedAt,
        message: abort.signal.aborted ? 'Client closed connection' : msg,
      },
      { replaceId: pendingLogId },
    );
    if (!res.headersSent) {
      writeJson(res, 502, {
        type: 'error',
        error: { message: msg, type: 'api_error' },
      });
    } else if (!res.destroyed && !res.writableEnded) {
      writeSseEvent(res, 'error', {
        type: 'error',
        error: { type: 'api_error', message: msg },
      });
      res.end();
    }
  } finally {
    res.removeListener('close', onClose);
  }
}
