/**
 * 本机回环服务商代理（ProviderProxy）：
 *
 * - 监听 `127.0.0.1:0`，持有一个仅驻留内存的随机本地令牌（`sk-hd-proxy-...`）；
 * - 底层智能体（dsh、Claude Code、Pi、CodeBuddy 等）只拿到 `http://127.0.0.1:<port>/p/<providerId>/<protocol>` 与本地令牌；
 * - 真实 API Key 只保存在 VS Code 的 SecretStorage 里，由本代理在转发给上游服务商时注入请求头，
 *   绝不写入智能体的配置文件、命令行参数或日志；
 * - 集成故障转移候选池/指数退避冷却/首包超时、全 4 协议双向转换（Anthropic ↔ OpenAI Chat ↔ OpenAI Responses ↔ Gemini）、
 *   流式截断自动续传、端侧可逆隐私脱敏以及统一用量与费用记账。
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type {
  PrivacyAuditEntry,
  ProviderApiKeySlotView,
  ProviderConfig,
  ProviderCooldownStatus,
  ProviderFailoverAttempt,
  ProviderGatewayLogEntry,
  ProviderProtocol,
  RoutingDecisionTrace,
  RoutingGroupConfig,
  RoutingGroupMember,
  RoutingGroupView,
} from '@harness-deck/shared';
import { parseProviderProxyScope } from '../accounts/SessionIsolationStore.ts';
import { redactSecrets } from '../util/redact.ts';
import {
  HOP_BY_HOP_HEADERS,
  buildForwardHeaders,
  extractClientToken,
  extractModelFromBody,
  handleAnthropicViaOpenAi,
  joinUpstreamUrl,
  parseUpstreamErrorText,
  rewriteModelDetailsInPayload,
  writeJson,
} from './anthropicGatewayHandler.ts';
import type { FetchImpl } from './modelDiscovery.ts';
import { estimateUsageCostUsd } from './modelPricing.ts';
import {
  estimateAnthropicTokens,
  looksLikeSsePayload,
  matchModelMapping,
  resolveMappedProviderModel,
  shouldConvertOpenaiToAnthropic,
  writeAnthropicResponseAsSse,
} from './OpenaiToAnthropicConverter.ts';
import { PrivacyMaskingEngine, StreamingMaskRestorer } from './privacyMasking.ts';
import {
  createStreamTranslator,
  decodeResponse,
  encodeResponse,
  resolveUpstreamProtocol,
  translateRequestPayload,
  type CanonicalUsage,
} from './protocolTranslation.ts';
import {
  ProviderFailoverPool,
  createAnswerTimeoutController,
  isRetryableStatus,
} from './ProviderFailoverPool.ts';
import {
  ProviderKeyPool,
  type KeyCooldownStatus,
  type ResolvedApiKeySlot,
} from './ProviderKeyPool.ts';
import { parseRoutingGroupIdFromModel } from './ProviderStore.ts';
import { createProviderProxyFetch } from './proxyFetch.ts';
import { RoutingGroupEngine } from './RoutingGroupEngine.ts';
import {
  buildContinuationRequestBody,
  canAttemptStreamContinuation,
  stripDuplicateStreamStartEvents,
} from './streamContinuation.ts';
import {
  createSseUsageAccumulator,
  extractUsageFromJsonResponse,
  type ExtractedUsage,
  type SseUsageAccumulator,
  type UsageLedgerAppendInput,
} from './usageLedger.ts';

export { joinUpstreamUrl, rewriteModelInPayload } from './anthropicGatewayHandler.ts';
export { fetchRemoteProviderModels, type FetchImpl, type FetchModelsParams } from './modelDiscovery.ts';

const MAX_GATEWAY_LOGS = 100;

const SSE_RESPONSE_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
} as const;

export interface ProviderProxyOptions {
  readonly getProvider: (id: string) => ProviderConfig | undefined;
  readonly getApiKey: (id: string) => Promise<string | undefined>;
  /** 可选：读取单个服务商的多 API Key 槽位池明文密钥。 */
  readonly getApiKeysForProvider?: (
    id: string,
  ) => Promise<readonly { readonly id: string; readonly apiKey: string; readonly disabled?: boolean }[]>;
  /** 可选：按 ID 查询命名路由组配置。 */
  readonly getRoutingGroup?: (id: string) => RoutingGroupConfig | undefined;
  /** 可选：列出全部已配置的命名路由组（用于构造运行态视图）。 */
  readonly getRoutingGroups?: () => readonly RoutingGroupConfig[];
  /** 当前会话/工具为指定服务商选中的模型（按可选 `scope` 隔离不同工具与不同会话，避免模型串用）。 */
  readonly getSelectedModel?: (providerId: string, scope?: string) => string | undefined;
  /** 是否启用本地协议转换网关（支持 Anthropic ↔ OpenAI ↔ Gemini 双向协议转换，默认 false）。 */
  readonly isProtocolGatewayEnabled?: () => boolean;
  /** 是否启用流式截断自动续传（仅对支持 assistant prefill 的上游协议/服务商生效，默认 false）。 */
  readonly isStreamContinuationEnabled?: () => boolean;
  /** 可选端侧可逆隐私脱敏引擎。 */
  readonly getPrivacyMasker?: () => PrivacyMaskingEngine | undefined;
  /** 端侧隐私脱敏触发脱敏/告警/阻断时的审计回调（不含任何原文明文）。 */
  readonly onPrivacyAudit?: (entry: Omit<PrivacyAuditEntry, 'id' | 'timestamp'>) => void;
  /** 命名路由组决策状态更新时回调。 */
  readonly onRoutingChange?: () => void;
  /** 当前工作区项目路径（用于用量账本按项目归集）。 */
  readonly getProjectPath?: () => string | undefined;
  /** 可选 IDE HTTP 代理配置（供纯 Node.js Sidecar 环境访问上游外网接口）。 */
  readonly getHttpProxy?: () => string | undefined;
  readonly log?: (line: string) => void;
  /** 网关请求日志更新时触发。 */
  readonly onLogChange?: () => void;
  /** 网关每次成功响应并解析到非零 token 用量时回调。 */
  readonly onUsageRecorded?: (entry: UsageLedgerAppendInput) => void;
  /** 服务商冷却池状态变化时回调。 */
  readonly onCooldownChange?: () => void;
  /** 可注入时钟（供单测控制冷却计时与时间戳）。 */
  readonly now?: () => number;
  readonly fetchImpl?: FetchImpl;
}

interface RoutingCandidateMeta {
  readonly group: RoutingGroupConfig;
  readonly member: RoutingGroupMember;
  readonly reason: string;
  readonly cacheStickyHit: boolean;
  readonly allCoolingDown: boolean;
}

interface CandidatePlan {
  readonly provider: ProviderConfig;
  readonly routing?: RoutingCandidateMeta;
}

function isKeyRetryableStatus(status: number): boolean {
  return status === 429 || status === 401 || status === 403 || isRetryableStatus(status);
}

function replaceModelInJsonBody(rawBody: Buffer, targetModel: string): Buffer {
  if (rawBody.length === 0 || !targetModel) return rawBody;
  try {
    const parsed = JSON.parse(rawBody.toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return rawBody;
    (parsed as Record<string, unknown>).model = targetModel;
    return Buffer.from(JSON.stringify(parsed), 'utf8');
  } catch {
    return rawBody;
  }
}

class FailoverRequestedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FailoverRequestedError';
  }
}

function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function safeTokenEquals(expected: string, actual: string | undefined): boolean {
  if (!actual) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function parseRoute(pathname: string): {
  readonly providerId: string;
  readonly protocol: ProviderProtocol;
  readonly subPath: string;
  readonly scope?: string;
} | undefined {
  const scopedMatch =
    /^\/s\/([^/]+)\/p\/([^/]+)\/(anthropic|openai-chat|openai-responses|gemini)(\/.*)?$/u.exec(pathname);
  if (scopedMatch) {
    return {
      scope: decodeURIComponent(scopedMatch[1]!),
      providerId: decodeURIComponent(scopedMatch[2]!),
      protocol: scopedMatch[3] as ProviderProtocol,
      subPath: scopedMatch[4] ?? '/',
    };
  }
  const match = /^\/p\/([^/]+)\/(anthropic|openai-chat|openai-responses|gemini)(\/.*)?$/u.exec(pathname);
  if (!match) return undefined;
  return {
    providerId: decodeURIComponent(match[1]!),
    protocol: match[2] as ProviderProtocol,
    subPath: match[3] ?? '/',
  };
}

function baseUrlForProtocol(provider: ProviderConfig, protocol: ProviderProtocol): string | undefined {
  switch (protocol) {
    case 'anthropic':
      return provider.anthropicUrl;
    case 'openai-chat':
      return provider.openaiChatUrl ?? provider.openaiResponsesUrl ?? provider.anthropicUrl;
    case 'openai-responses':
      return provider.openaiResponsesUrl ?? provider.openaiChatUrl ?? provider.anthropicUrl;
    case 'gemini':
      return provider.geminiUrl;
  }
}

function parseGeminiSubPathMeta(subPath: string): { readonly model?: string; readonly stream?: boolean } {
  const match = /(?:^|\/)models\/((?:group\/)?[^/:]+)(?::([a-zA-Z]+))?$/u.exec(subPath);
  if (!match) return {};
  let model: string | undefined;
  try {
    model = decodeURIComponent(match[1]!).trim() || undefined;
  } catch {
    model = match[1]!.trim() || undefined;
  }
  const action = match[2];
  const stream =
    action === 'streamGenerateContent' ? true : action === 'generateContent' ? false : undefined;
  return {
    ...(model ? { model } : {}),
    ...(stream !== undefined ? { stream } : {}),
  };
}

function rewriteGeminiModelInSubPath(subPath: string, mappedModel: string): string {
  return subPath.replace(
    /((?:^|\/)models\/)((?:group\/)?[^/:]+)((?::[a-zA-Z]+)?)$/u,
    `$1${encodeURIComponent(mappedModel)}$3`,
  );
}

function extractStreamFlagFromBody(rawBody: Buffer): boolean | undefined {
  if (rawBody.length === 0) return undefined;
  try {
    const parsed = JSON.parse(rawBody.toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const stream = (parsed as Record<string, unknown>).stream;
    return typeof stream === 'boolean' ? stream : undefined;
  } catch {
    return undefined;
  }
}

function extractProxyAuthToken(
  req: IncomingMessage,
  parsedUrl: URL,
  protocol?: ProviderProtocol,
): string | undefined {
  const stdToken = extractClientToken(req);
  if (stdToken) return stdToken;
  const googKey = req.headers['x-goog-api-key'];
  if (typeof googKey === 'string' && googKey.trim()) {
    return googKey.trim();
  }
  if (protocol === 'gemini') {
    const queryKey = parsedUrl.searchParams.get('key')?.trim();
    if (queryKey) return queryKey;
  }
  return undefined;
}

function buildDirectForwardHeaders(rawHeaders: IncomingMessage['headers']): Record<string, string> {
  const headers = buildForwardHeaders(rawHeaders);
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === 'x-goog-api-key') {
      delete headers[key];
    }
  }
  return headers;
}

function buildTranslatedForwardHeaders(
  rawHeaders: IncomingMessage['headers'],
  upstreamProtocol: ProviderProtocol,
  stream: boolean,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawHeaders)) {
    const lower = key.toLowerCase();
    if (
      HOP_BY_HOP_HEADERS.has(lower) ||
      lower === 'x-goog-api-key' ||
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
  if (upstreamProtocol === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01';
  }
  return headers;
}

function injectUpstreamAuthHeaders(
  headers: Record<string, string>,
  upstreamProtocol: ProviderProtocol,
  targetUrl: string,
  realApiKey: string | undefined,
): void {
  if (!realApiKey) return;
  if (upstreamProtocol === 'anthropic') {
    headers['x-api-key'] = realApiKey;
    try {
      if (new URL(targetUrl).hostname !== 'api.anthropic.com') {
        headers['authorization'] = `Bearer ${realApiKey}`;
      }
    } catch {
      headers['authorization'] = `Bearer ${realApiKey}`;
    }
  } else if (upstreamProtocol === 'gemini') {
    headers['x-goog-api-key'] = realApiKey;
  } else {
    headers['authorization'] = `Bearer ${realApiKey}`;
  }
}

function cleanIncomingSearch(
  search: string,
  incomingProtocol: ProviderProtocol,
  upstreamProtocol: ProviderProtocol,
): string {
  if (!search) return '';
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  if (incomingProtocol === 'gemini') {
    params.delete('key');
    if (upstreamProtocol !== 'gemini') {
      params.delete('alt');
    }
  }
  if (incomingProtocol === 'anthropic' && upstreamProtocol !== 'anthropic') {
    params.delete('beta');
  }
  const next = params.toString();
  return next ? `?${next}` : '';
}

function joinWithSubPathQuery(baseUrl: string, targetSubPath: string, extraSearch: string): string {
  const qIdx = targetSubPath.indexOf('?');
  const pathPart = qIdx >= 0 ? targetSubPath.slice(0, qIdx) : targetSubPath;
  const subQuery = qIdx >= 0 ? targetSubPath.slice(qIdx + 1) : '';
  const merged = new URLSearchParams(extraSearch.startsWith('?') ? extraSearch.slice(1) : extraSearch);
  if (subQuery) {
    for (const [k, v] of new URLSearchParams(subQuery).entries()) {
      merged.set(k, v);
    }
  }
  const finalSearch = merged.toString();
  return joinUpstreamUrl(baseUrl, pathPart, finalSearch ? `?${finalSearch}` : '');
}

function filterResponseHeaders(upstreamHeaders: Headers): Record<string, string> {
  const outHeaders: Record<string, string> = {};
  upstreamHeaders.forEach((val, key) => {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || lower === 'content-encoding') return;
    outHeaders[key] = val;
  });
  return outHeaders;
}

function writeProtocolError(
  res: ServerResponse,
  protocol: ProviderProtocol,
  status: number,
  message: string,
  errorType = 'api_error',
): void {
  if (protocol === 'anthropic') {
    writeJson(res, status, {
      type: 'error',
      error: { type: errorType, message },
    });
    return;
  }
  writeJson(res, status, {
    error: { message, type: errorType },
  });
}

function findLastSseBoundaryEnd(text: string): number {
  const regex = /\r?\n\r?\n/gu;
  let lastEnd = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    lastEnd = match.index + match[0].length;
  }
  return lastEnd;
}

function hasNonZeroUsage(usage: ExtractedUsage | undefined): usage is ExtractedUsage {
  if (!usage) return false;
  return (
    usage.inputTokens > 0 ||
    usage.outputTokens > 0 ||
    usage.cacheReadTokens > 0 ||
    usage.cacheWriteTokens > 0 ||
    usage.reasoningTokens > 0
  );
}

function canonicalToExtractedUsage(usage: CanonicalUsage | undefined): ExtractedUsage | undefined {
  if (!usage) return undefined;
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens ?? 0,
    cacheWriteTokens: usage.cacheWriteTokens ?? 0,
    reasoningTokens: usage.reasoningTokens ?? 0,
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

/**
 * 面向 SSE 流的双层隐私还原器：
 * 1. 先经 `StreamingMaskRestorer(mappings, { jsonStringSafe: true })` 处理任意 TCP 分片撕裂单帧内占位符的场景；
 * 2. 再对完整 SSE 事件中的文本增量（`text_delta` / `delta.content` / `output_text.delta` / Gemini `parts[].text`）
 *    做跨事件占位符还原，兼容上游模型把单个 `{{SECRET_...}}` 拆成多个 token 分帧发送的场景。
 */
class SsePrivacyRestorer {
  private readonly rawRestorer: StreamingMaskRestorer;
  private readonly textRestorer: StreamingMaskRestorer;
  private readonly protocol: ProviderProtocol;
  private frameBuffer = '';
  private lastDeltaTemplate: {
    readonly event?: string;
    readonly json: Record<string, unknown>;
    readonly separator: string;
  } | undefined;

  constructor(protocol: ProviderProtocol, mappings: ReadonlyMap<string, string>) {
    this.protocol = protocol;
    this.rawRestorer = new StreamingMaskRestorer(mappings, { jsonStringSafe: true });
    this.textRestorer = new StreamingMaskRestorer(mappings, { jsonStringSafe: false });
  }

  private buildSyntheticTextFrame(flushedText: string): string {
    const tpl = this.lastDeltaTemplate;
    if (!tpl || !flushedText) return '';
    const clone = structuredClone(tpl.json);
    if (this.protocol === 'anthropic') {
      const delta = asRecord(clone.delta);
      if (delta) delta.text = flushedText;
    } else if (this.protocol === 'openai-chat') {
      const choices = Array.isArray(clone.choices) ? clone.choices : [];
      const c0 = asRecord(choices[0]);
      const delta = asRecord(c0?.delta);
      if (delta) delta.content = flushedText;
    } else if (this.protocol === 'openai-responses') {
      clone.delta = flushedText;
    } else if (this.protocol === 'gemini') {
      const candidates = Array.isArray(clone.candidates) ? clone.candidates : [];
      const c0 = asRecord(candidates[0]);
      const content = asRecord(c0?.content);
      const parts = Array.isArray(content?.parts) ? content.parts : [];
      const p0 = asRecord(parts[0]);
      if (p0) p0.text = flushedText;
    }
    const prefix = tpl.event ? `event: ${tpl.event}\n` : '';
    return `${prefix}data: ${JSON.stringify(clone)}${tpl.separator || '\n\n'}`;
  }

  private flushPendingText(): string {
    const flushed = this.textRestorer.flush();
    return flushed ? this.buildSyntheticTextFrame(flushed) : '';
  }

  private processSingleBlock(block: string, separator: string): string {
    if (!block.trim()) return block + separator;

    let eventName: string | undefined;
    const dataLines: string[] = [];
    for (const rawLine of block.split(/\r?\n/u)) {
      if (rawLine.startsWith('event:')) {
        eventName = rawLine.slice(6).trim();
      } else if (rawLine.startsWith('data:')) {
        const val = rawLine.slice(5);
        dataLines.push(val.startsWith(' ') ? val.slice(1) : val);
      }
    }
    if (dataLines.length === 0) return block + separator;

    const trimmedData = dataLines.join('\n').trim();
    if (!trimmedData) return block + separator;
    if (trimmedData === '[DONE]') {
      return this.flushPendingText() + block + separator;
    }

    let parsed: Record<string, unknown> | undefined;
    try {
      parsed = asRecord(JSON.parse(trimmedData));
    } catch {
      return block + separator;
    }
    if (!parsed) return block + separator;

    const rebuild = (obj: Record<string, unknown>): string => {
      const prefix = eventName ? `event: ${eventName}\n` : '';
      return `${prefix}data: ${JSON.stringify(obj)}${separator}`;
    };

    if (this.protocol === 'anthropic') {
      const evType = typeof parsed.type === 'string' ? parsed.type : (eventName ?? '');
      if (evType === 'content_block_delta') {
        const delta = asRecord(parsed.delta);
        if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
          this.lastDeltaTemplate = { ...(eventName ? { event: eventName } : {}), json: parsed, separator };
          const restored = this.textRestorer.push(delta.text);
          if (restored === delta.text) return block + separator;
          if (!restored) return '';
          const updated = { ...parsed, delta: { ...delta, text: restored } };
          return rebuild(updated);
        }
      }
      if (evType === 'content_block_stop' || evType === 'message_delta' || evType === 'message_stop') {
        return this.flushPendingText() + block + separator;
      }
      return block + separator;
    }

    if (this.protocol === 'openai-chat') {
      const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
      const c0 = asRecord(choices[0]);
      const delta = asRecord(c0?.delta);
      const hasFinish = typeof c0?.finish_reason === 'string' && c0.finish_reason.length > 0;
      if (delta && typeof delta.content === 'string' && delta.content.length > 0) {
        this.lastDeltaTemplate = { ...(eventName ? { event: eventName } : {}), json: parsed, separator };
        const restored = this.textRestorer.push(delta.content);
        if (restored === delta.content) {
          return hasFinish ? block + separator + this.flushPendingText() : block + separator;
        }
        if (!restored && !hasFinish) return '';
        const nextChoices = choices.map((c, idx) =>
          idx === 0 ? { ...c0, delta: { ...delta, content: restored } } : c,
        );
        const out = rebuild({ ...parsed, choices: nextChoices });
        return hasFinish ? out + this.flushPendingText() : out;
      }
      if (hasFinish) {
        return this.flushPendingText() + block + separator;
      }
      return block + separator;
    }

    if (this.protocol === 'openai-responses') {
      const evType = typeof parsed.type === 'string' ? parsed.type : (eventName ?? '');
      if (evType === 'response.output_text.delta' && typeof parsed.delta === 'string') {
        this.lastDeltaTemplate = { ...(eventName ? { event: eventName } : {}), json: parsed, separator };
        const restored = this.textRestorer.push(parsed.delta);
        if (restored === parsed.delta) return block + separator;
        if (!restored) return '';
        return rebuild({ ...parsed, delta: restored });
      }
      if (evType === 'response.output_text.done' || evType === 'response.completed' || evType === 'response.incomplete') {
        return this.flushPendingText() + block + separator;
      }
      return block + separator;
    }

    if (this.protocol === 'gemini') {
      const candidates = Array.isArray(parsed.candidates) ? parsed.candidates : [];
      const c0 = asRecord(candidates[0]);
      const content = asRecord(c0?.content);
      const parts = Array.isArray(content?.parts) ? content.parts : [];
      const hasFinish = typeof c0?.finishReason === 'string' && c0.finishReason.length > 0;
      if (parts.length === 1) {
        const p0 = asRecord(parts[0]);
        if (p0 && p0.thought !== true && typeof p0.text === 'string' && p0.text.length > 0) {
          this.lastDeltaTemplate = { ...(eventName ? { event: eventName } : {}), json: parsed, separator };
          const restored = this.textRestorer.push(p0.text);
          if (restored === p0.text) {
            return hasFinish ? block + separator + this.flushPendingText() : block + separator;
          }
          if (!restored && !hasFinish) return '';
          const nextCandidates = candidates.map((c, idx) =>
            idx === 0
              ? { ...c0, content: { ...content, parts: [{ ...p0, text: restored }] } }
              : c,
          );
          const out = rebuild({ ...parsed, candidates: nextCandidates });
          return hasFinish ? out + this.flushPendingText() : out;
        }
      }
      if (hasFinish) {
        return this.flushPendingText() + block + separator;
      }
    }

    return block + separator;
  }

  private drainCompleteBlocks(): string {
    const boundaryEnd = findLastSseBoundaryEnd(this.frameBuffer);
    if (boundaryEnd === 0) return '';
    const complete = this.frameBuffer.slice(0, boundaryEnd);
    this.frameBuffer = this.frameBuffer.slice(boundaryEnd);

    const out: string[] = [];
    const regex = /\r?\n\r?\n/gu;
    let lastIdx = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(complete)) !== null) {
      const block = complete.slice(lastIdx, match.index);
      const sep = match[0];
      out.push(this.processSingleBlock(block, sep));
      lastIdx = match.index + sep.length;
    }
    return out.join('');
  }

  push(chunk: string): string {
    if (!chunk) return '';
    const rawOut = this.rawRestorer.push(chunk);
    if (!rawOut) return '';
    this.frameBuffer += rawOut;
    return this.drainCompleteBlocks();
  }

  flush(): string {
    const rawTail = this.rawRestorer.flush();
    if (rawTail) {
      this.frameBuffer += rawTail;
    }
    let out = this.drainCompleteBlocks();
    if (this.frameBuffer) {
      const remaining = this.frameBuffer;
      this.frameBuffer = '';
      out += this.processSingleBlock(remaining, '');
    }
    out += this.flushPendingText();
    return out;
  }
}

/**
 * 代理 `ServerResponse`，用于给 `handleAnthropicViaOpenAi` 透明叠加：
 * 1. 故障转移静音（`shouldSuppress()` 为 true 时不向真实响应写入任何字节）；
 * 2. 端侧隐私脱敏自动还原（SSE 流与非流式 JSON 均支持）。
 */
function createWrappedServerResponse(
  realRes: ServerResponse,
  opts: {
    readonly shouldSuppress: () => boolean;
    readonly masker?: PrivacyMaskingEngine;
    readonly maskMappings?: ReadonlyMap<string, string>;
  },
): ServerResponse {
  const hasMask = Boolean(opts.masker && opts.maskMappings && opts.maskMappings.size > 0);
  let isSse = false;
  let isJson = false;
  let sseRestorer: SsePrivacyRestorer | undefined;
  const jsonChunks: Buffer[] = [];
  let suppressedHeadersSent = false;

  const toBuffer = (chunk: unknown, encoding?: BufferEncoding): Buffer => {
    if (Buffer.isBuffer(chunk)) return chunk;
    if (chunk instanceof Uint8Array) return Buffer.from(chunk);
    return Buffer.from(String(chunk), encoding ?? 'utf8');
  };

  return new Proxy(realRes, {
    get(target, prop, receiver) {
      if (prop === 'headersSent') {
        return opts.shouldSuppress() ? suppressedHeadersSent : target.headersSent;
      }
      if (prop === 'writeHead') {
        return (statusCode: number, ...args: unknown[]) => {
          if (opts.shouldSuppress()) {
            suppressedHeadersSent = true;
            return receiver;
          }
          if (hasMask) {
            const hdrArg = typeof args[0] === 'string' ? args[1] : args[0];
            if (hdrArg && typeof hdrArg === 'object') {
              for (const [k, v] of Object.entries(hdrArg as Record<string, unknown>)) {
                if (k.toLowerCase() === 'content-type') {
                  const ct = String(v).toLowerCase();
                  isSse = ct.includes('text/event-stream');
                  isJson = ct.includes('json');
                }
              }
            }
            if (isSse && !sseRestorer) {
              sseRestorer = new SsePrivacyRestorer('anthropic', opts.maskMappings!);
            }
          }
          return (target.writeHead as (...a: unknown[]) => unknown).apply(target, [statusCode, ...args]);
        };
      }
      if (prop === 'write') {
        return (chunk: unknown, ...args: unknown[]) => {
          if (opts.shouldSuppress()) return true;
          if (hasMask && chunk !== undefined && chunk !== null) {
            const encoding = typeof args[0] === 'string' ? (args[0] as BufferEncoding) : undefined;
            const buf = toBuffer(chunk, encoding);
            if (isSse && sseRestorer) {
              const restored = sseRestorer.push(buf.toString('utf8'));
              if (restored) {
                return target.write(restored);
              }
              return true;
            }
            if (isJson) {
              jsonChunks.push(buf);
              return true;
            }
          }
          return (target.write as (...a: unknown[]) => unknown).apply(target, [chunk, ...args]);
        };
      }
      if (prop === 'end') {
        return (chunk?: unknown, ...args: unknown[]) => {
          if (opts.shouldSuppress()) return receiver;
          if (hasMask) {
            const hasChunk = chunk !== undefined && chunk !== null && typeof chunk !== 'function';
            const encoding = typeof args[0] === 'string' ? (args[0] as BufferEncoding) : undefined;
            if (isSse && sseRestorer) {
              let out = '';
              if (hasChunk) {
                out += sseRestorer.push(toBuffer(chunk, encoding).toString('utf8'));
              }
              out += sseRestorer.flush();
              if (out) {
                target.write(out);
              }
              return target.end();
            }
            if (isJson) {
              if (hasChunk) {
                jsonChunks.push(toBuffer(chunk, encoding));
              }
              const fullBuf = Buffer.concat(jsonChunks);
              const restored = opts.masker!.restoreJsonPayload(fullBuf, opts.maskMappings);
              return target.end(restored);
            }
          }
          return (target.end as (...a: unknown[]) => unknown).apply(
            target,
            chunk !== undefined ? [chunk, ...args] : [],
          );
        };
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}

async function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks);
}

export class ProviderProxy {
  readonly token = `sk-hd-proxy-${randomBytes(24).toString('hex')}`;
  /** 按作用域颁发的独立令牌（SHA-256 哈希 -> scope），跨会话/跨底层复用将被严格 403 拒绝。 */
  private readonly scopeTokens = new Map<string, string>();
  /** 同一作用域复用同一令牌，避免每次拉起子进程都无限累积有效令牌。 */
  private readonly tokenByScope = new Map<string, string>();
  private server: Server | undefined;
  private starting: Promise<string> | undefined;
  private boundOrigin: string | undefined;
  private readonly openResponses = new Set<ServerResponse>();
  private readonly providerFetchCache = new Map<string, FetchImpl>();
  private readonly failoverPool: ProviderFailoverPool;
  private readonly routingEngine: RoutingGroupEngine;
  private readonly keyPool: ProviderKeyPool;
  private logs: ProviderGatewayLogEntry[] = [];

  constructor(private readonly options: ProviderProxyOptions) {
    this.failoverPool = new ProviderFailoverPool({
      ...(options.now ? { now: options.now } : {}),
      onChange: () => {
        this.options.onCooldownChange?.();
        this.options.onLogChange?.();
      },
    });
    this.routingEngine = new RoutingGroupEngine({
      ...(options.now ? { now: options.now } : {}),
      ...(options.onRoutingChange ? { onChange: options.onRoutingChange } : {}),
    });
    this.keyPool = new ProviderKeyPool({
      ...(options.now ? { now: options.now } : {}),
      onChange: () => {
        this.options.onCooldownChange?.();
        this.options.onLogChange?.();
      },
    });
  }

  private nowMs(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private fetchForCandidate(candidate: ProviderConfig): FetchImpl {
    if (this.options.fetchImpl) {
      return this.options.fetchImpl;
    }
    const mode = candidate.proxyMode ?? 'follow';
    const url = candidate.proxyUrl?.trim() ?? '';
    const cacheKey = `${mode}::${url}`;
    const cached = this.providerFetchCache.get(cacheKey);
    if (cached) return cached;
    if (this.providerFetchCache.size >= 64) {
      this.providerFetchCache.clear();
    }
    const created = createProviderProxyFetch(candidate, this.options.getHttpProxy);
    this.providerFetchCache.set(cacheKey, created);
    return created;
  }

  private async resolveKeyAttemptsForCandidate(
    candidate: ProviderConfig,
  ): Promise<readonly (ResolvedApiKeySlot | undefined)[]> {
    const poolSlots = (await this.options.getApiKeysForProvider?.(candidate.id)) ?? [];
    const primaryKey = (await this.options.getApiKey(candidate.id))?.trim();
    const combined: ResolvedApiKeySlot[] = [...poolSlots];
    if (primaryKey && !combined.some((slot) => slot.id === '__primary__')) {
      combined.push({ id: '__primary__', apiKey: primaryKey });
    }
    const ordered = this.keyPool.selectOrderedKeys(candidate, combined);
    return ordered.length > 0 ? ordered : [undefined];
  }

  get origin(): string | undefined {
    return this.boundOrigin;
  }

  /** 是否存在尚未结束的本地代理转发请求（避免在途请求被误销毁）。 */
  hasActiveRequests(): boolean {
    return this.openResponses.size > 0;
  }

  getLogs(): readonly ProviderGatewayLogEntry[] {
    return this.logs;
  }

  clearLogs(): void {
    if (this.logs.length === 0) return;
    this.logs = [];
    this.options.onLogChange?.();
  }

  getCooldowns(): readonly ProviderCooldownStatus[] {
    return this.failoverPool.listCooldowns();
  }

  getRoutingGroupViews(): readonly RoutingGroupView[] {
    const groups = this.options.getRoutingGroups?.() ?? [];
    return this.routingEngine.buildGroupViews(
      groups,
      this.options.getProvider,
      (pid) => this.failoverPool.isCoolingDown(pid),
    );
  }

  getRecentRoutingDecisions(): readonly RoutingDecisionTrace[] {
    return this.routingEngine.getRecentDecisions();
  }

  testRoutingGroup(
    groupId: string,
  ): { readonly ok: boolean; readonly decision?: RoutingDecisionTrace; readonly error?: string } {
    const group = this.options.getRoutingGroup?.(groupId);
    if (!group) {
      return { ok: false, error: `Routing group "${groupId}" not found` };
    }
    return this.routingEngine.testGroup(
      group,
      this.options.getProvider,
      (pid) => this.failoverPool.isCoolingDown(pid),
    );
  }

  getKeySlotCooldown(providerId: string, keyId: string): KeyCooldownStatus | undefined {
    return this.keyPool.getCooldown(providerId, keyId);
  }

  buildKeyPoolViews(
    provider: ProviderConfig,
    secretIds: ReadonlySet<string>,
  ): readonly ProviderApiKeySlotView[] {
    return this.keyPool.buildSlotViews(provider.id, provider.keyPool, secretIds);
  }

  resetCooldown(providerId?: string): void {
    this.failoverPool.clearCooldown(providerId);
    this.keyPool.clearCooldown(providerId);
  }

  private recordUsageIfPresent(params: {
    readonly usage: ExtractedUsage | undefined;
    readonly fallbackModel: string | undefined;
    readonly candidate: ProviderConfig;
    readonly durationMs: number;
    readonly status: number;
    readonly failoverCount: number;
    readonly maskedCount: number;
    readonly scope?: string;
  }): ProviderGatewayLogEntry['usage'] {
    if (!hasNonZeroUsage(params.usage)) return undefined;
    const effectiveModel = params.usage.model || params.fallbackModel || 'unknown';
    const costUsd = estimateUsageCostUsd(effectiveModel, params.usage, params.candidate.priceRate);
    const projectPath = this.options.getProjectPath?.();
    const scopeRef = parseProviderProxyScope(params.scope);

    this.options.onUsageRecorded?.({
      source: 'gateway',
      ...(scopeRef?.backendId ? { backendId: scopeRef.backendId } : {}),
      ...(scopeRef?.sessionId ? { sessionId: scopeRef.sessionId } : {}),
      providerId: params.candidate.id,
      providerName: params.candidate.name,
      ...(projectPath ? { projectPath } : {}),
      model: effectiveModel,
      inputTokens: params.usage.inputTokens,
      outputTokens: params.usage.outputTokens,
      cacheReadTokens: params.usage.cacheReadTokens,
      cacheWriteTokens: params.usage.cacheWriteTokens,
      reasoningTokens: params.usage.reasoningTokens,
      costUsd,
      durationMs: params.durationMs,
      status: params.status,
      ...(params.failoverCount > 0 ? { failoverCount: params.failoverCount } : {}),
      ...(params.maskedCount > 0 ? { maskedCount: params.maskedCount } : {}),
    });

    return {
      inputTokens: params.usage.inputTokens,
      outputTokens: params.usage.outputTokens,
      ...(params.usage.cacheReadTokens > 0 ? { cacheReadTokens: params.usage.cacheReadTokens } : {}),
      ...(params.usage.cacheWriteTokens > 0 ? { cacheWriteTokens: params.usage.cacheWriteTokens } : {}),
      ...(params.usage.reasoningTokens > 0 ? { reasoningTokens: params.usage.reasoningTokens } : {}),
      costUsd,
    };
  }

  private appendGatewayLog(
    entry: Omit<ProviderGatewayLogEntry, 'id' | 'timestamp'>,
    opts?: { readonly replaceId?: string; readonly writeOutput?: boolean },
  ): string {
    const existingIdx = opts?.replaceId ? this.logs.findIndex((item) => item.id === opts.replaceId) : -1;
    const id = opts?.replaceId ?? randomUUID();
    const timestamp = existingIdx >= 0 ? this.logs[existingIdx]!.timestamp : this.nowMs();
    const full: ProviderGatewayLogEntry = {
      id,
      timestamp,
      ...entry,
      ...(entry.targetUrl ? { targetUrl: redactSecrets(entry.targetUrl) } : {}),
      message: redactSecrets(entry.message),
      ...(entry.detail ? { detail: redactSecrets(entry.detail) } : {}),
    };
    if (existingIdx >= 0) {
      this.logs = this.logs.map((item, idx) => (idx === existingIdx ? full : item));
    } else {
      this.logs = [full, ...this.logs].slice(0, MAX_GATEWAY_LOGS);
    }
    if (opts?.writeOutput !== false) {
      const tag = full.converted ? '协议转换' : full.protocol;
      const modelInfo =
        full.mappedModel && full.requestModel && full.mappedModel !== full.requestModel
          ? ` [${full.requestModel} -> ${full.mappedModel}]`
          : full.mappedModel || full.requestModel
            ? ` [${full.mappedModel ?? full.requestModel}]`
            : '';
      const statusInfo = full.status !== undefined ? ` HTTP ${full.status}` : '';
      const durInfo = full.durationMs !== undefined ? ` (${full.durationMs}ms)` : '';
      this.options.log?.(
        `[网关][${full.level.toUpperCase()}][${full.providerName ?? full.providerId}][${tag}] ${full.method} ${full.path}${modelInfo}${statusInfo}${durInfo} - ${full.message}${full.detail ? ` | ${full.detail}` : ''}`,
      );
    }
    this.options.onLogChange?.();
    return id;
  }

  /** 为指定作用域（如 `claude::sess-1`）颁发独立代理令牌，仅允许访问 `/s/<scope>/...` 路由。 */
  issueScopeToken(scopeKey: string): string {
    const cleanScope = scopeKey.trim();
    if (!cleanScope) return this.token;
    const existing = this.tokenByScope.get(cleanScope);
    if (existing && this.scopeTokens.has(hashToken(existing))) {
      return existing;
    }
    const scopedToken = `sk-hd-scope-${randomBytes(24).toString('hex')}`;
    this.scopeTokens.set(hashToken(scopedToken), cleanScope);
    this.tokenByScope.set(cleanScope, scopedToken);
    return scopedToken;
  }

  /** 吊销已颁发的作用域令牌。 */
  revokeScopeToken(token: string): void {
    const hash = hashToken(token);
    const scope = this.scopeTokens.get(hash);
    this.scopeTokens.delete(hash);
    if (scope && this.tokenByScope.get(scope) === token) {
      this.tokenByScope.delete(scope);
    }
  }

  private authorizeRequest(
    req: IncomingMessage,
    parsedUrl: URL,
    route: { readonly protocol: ProviderProtocol; readonly scope?: string } | undefined,
  ): { readonly ok: true } | { readonly ok: false; readonly status: 401 | 403; readonly message: string } {
    const raw = extractProxyAuthToken(req, parsedUrl, route?.protocol);
    if (!raw) {
      return { ok: false, status: 401, message: 'Unauthorized local proxy token' };
    }
    if (safeTokenEquals(this.token, raw)) {
      return { ok: true };
    }
    const boundScope = this.scopeTokens.get(hashToken(raw));
    if (boundScope) {
      if (route?.scope && boundScope === route.scope) {
        return { ok: true };
      }
      return {
        ok: false,
        status: 403,
        message: 'Proxy token scope mismatch',
      };
    }
    return { ok: false, status: 401, message: 'Unauthorized local proxy token' };
  }

  endpointFor(providerId: string, protocol: ProviderProtocol, scope?: string): string {
    if (!this.boundOrigin) throw new Error('ProviderProxy has not started yet');
    const cleanScope = scope?.trim();
    if (cleanScope) {
      return `${this.boundOrigin}/s/${encodeURIComponent(cleanScope)}/p/${encodeURIComponent(providerId)}/${protocol}`;
    }
    return `${this.boundOrigin}/p/${encodeURIComponent(providerId)}/${protocol}`;
  }

  async ensureStarted(): Promise<string> {
    if (this.boundOrigin) return this.boundOrigin;
    if (this.starting) return this.starting;
    this.starting = this.doStart().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private async doStart(): Promise<string> {
    const srv = createServer((req, res) => {
      this.openResponses.add(res);
      res.once('close', () => this.openResponses.delete(res));
      void this.handleRequest(req, res).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.options.log?.(`服务商代理转发异常：${msg}`);
        if (!res.headersSent) {
          res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: { message: msg, type: 'proxy_error' } }));
        } else if (!res.writableEnded) {
          res.end();
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = srv.address() as AddressInfo | string | null;
    if (!addr || typeof addr === 'string') {
      srv.close();
      throw new Error('Failed to bind local provider proxy');
    }
    this.server = srv;
    this.boundOrigin = `http://127.0.0.1:${addr.port}`;
    this.options.log?.(`服务商本机代理已就绪：${this.boundOrigin}`);
    return this.boundOrigin;
  }

  async dispose(): Promise<void> {
    const srv = this.server;
    this.server = undefined;
    this.boundOrigin = undefined;
    for (const res of this.openResponses) {
      res.destroy();
    }
    this.openResponses.clear();
    this.scopeTokens.clear();
    this.tokenByScope.clear();
    if (!srv) return;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  private async runAnthropicViaOpenAiCandidate(params: {
    readonly req: IncomingMessage;
    readonly res: ServerResponse;
    readonly candidate: ProviderConfig;
    readonly subPath: string;
    readonly search: string;
    readonly bodyBuf: Buffer;
    readonly scope: string | undefined;
    readonly routingModelOverride?: string;
    readonly keyAttempts: readonly (ResolvedApiKeySlot | undefined)[];
    readonly fetchImpl: FetchImpl;
    readonly hasNextCandidate: boolean;
    readonly attempts: ProviderFailoverAttempt[];
    readonly hadFailoverTopology: boolean;
    readonly startedAt: number;
    readonly masker: PrivacyMaskingEngine | undefined;
    readonly maskMappings: ReadonlyMap<string, string>;
    readonly maskedCount: number;
    readonly sharedPendingLogId: string | undefined;
    readonly abort: AbortController;
  }): Promise<{
    readonly completed: boolean;
    readonly pendingLogId: string | undefined;
    readonly succeeded: boolean;
    readonly localSynthetic?: boolean;
    readonly status?: number;
  }> {
    const {
      req,
      res,
      candidate,
      subPath,
      search,
      bodyBuf,
      scope,
      routingModelOverride,
      keyAttempts,
      fetchImpl: candidateFetchImpl,
      hasNextCandidate,
      attempts,
      hadFailoverTopology,
      startedAt,
      masker,
      maskMappings,
      maskedCount,
      abort,
    } = params;
    const candidateStartedAt = this.nowMs();
    let currentPendingLogId = params.sharedPendingLogId;
    let failoverTriggered = false;
    let fastPathSseUsage: SseUsageAccumulator | undefined;
    let fastPathJsonUsage: ExtractedUsage | undefined;
    let candidateSucceeded = false;
    let upstreamAttempted = false;
    let lastStatus: number | undefined;

    // 路由组目标模型已在调度层应用过一次 modelMapping，此处剥离 candidate.modelMapping 防止二次链式重写
    const effectiveCandidate: ProviderConfig = routingModelOverride
      ? {
          ...candidate,
          modelMapping: [],
          models: candidate.models.some((m) => m.id === routingModelOverride)
            ? candidate.models
            : [...candidate.models, { id: routingModelOverride }],
        }
      : candidate;

    for (let keyIdx = 0; keyIdx < keyAttempts.length; keyIdx++) {
      const currentKeySlot = keyAttempts[keyIdx];
      const hasNextKey = keyIdx < keyAttempts.length - 1;
      let keyRetryTriggered = false;
      failoverTriggered = false;
      fastPathSseUsage = undefined;
      fastPathJsonUsage = undefined;
      candidateSucceeded = false;
      upstreamAttempted = false;
      let recordedSuccessAttempt = false;

      const wrappedRes = createWrappedServerResponse(res, {
        shouldSuppress: () => failoverTriggered || keyRetryTriggered,
        ...(masker ? { masker } : {}),
        maskMappings,
      });

      const wrappedFetch: FetchImpl = async (input, init) => {
        upstreamAttempted = true;
        const urlStr = String(input);
        const openAiProtocol: ProviderProtocol = /\/responses(?:\?|$)/iu.test(urlStr)
          ? 'openai-responses'
          : 'openai-chat';
        const parentSignal = init?.signal ?? abort.signal;
        const useTimeout = candidate.answerTimeoutMs !== undefined || hasNextCandidate;
        const timeoutCtrl = useTimeout
          ? createAnswerTimeoutController(parentSignal, candidate.answerTimeoutMs)
          : undefined;
        let keepTimeoutAlive = false;

        try {
          const upstreamRes = await candidateFetchImpl(input, {
            ...init,
            ...(timeoutCtrl ? { signal: timeoutCtrl.signal } : {}),
          });
          lastStatus = upstreamRes.status;

          if (!upstreamRes.ok) {
            if (currentKeySlot && hasNextKey && isKeyRetryableStatus(upstreamRes.status)) {
              const errText = await upstreamRes.text().catch(() => '');
              const parsedErr = parseUpstreamErrorText(errText, upstreamRes.status);
              this.keyPool.recordKeyFailure(candidate.id, currentKeySlot.id, `HTTP ${upstreamRes.status}: ${parsedErr}`, {
                ...(candidate.cooldownSeconds !== undefined ? { baseCooldownSeconds: candidate.cooldownSeconds } : {}),
                retryAfterHeader: upstreamRes.headers.get('retry-after'),
              });
              attempts.push({
                providerId: candidate.id,
                providerName: candidate.name,
                status: upstreamRes.status,
                durationMs: Math.max(0, this.nowMs() - candidateStartedAt),
                error: parsedErr,
              });
              keyRetryTriggered = true;
              throw new FailoverRequestedError(parsedErr);
            }

            if (isRetryableStatus(upstreamRes.status)) {
              const errText = await upstreamRes.text().catch(() => '');
              const parsedErr = parseUpstreamErrorText(errText, upstreamRes.status);
              if (currentKeySlot) {
                this.keyPool.recordKeyFailure(candidate.id, currentKeySlot.id, `HTTP ${upstreamRes.status}: ${parsedErr}`, {
                  ...(candidate.cooldownSeconds !== undefined ? { baseCooldownSeconds: candidate.cooldownSeconds } : {}),
                  retryAfterHeader: upstreamRes.headers.get('retry-after'),
                });
              }
              this.failoverPool.recordFailure(candidate.id, `HTTP ${upstreamRes.status}: ${parsedErr}`, {
                ...(candidate.cooldownSeconds !== undefined ? { baseCooldownSeconds: candidate.cooldownSeconds } : {}),
                retryAfterHeader: upstreamRes.headers.get('retry-after'),
              });
              attempts.push({
                providerId: candidate.id,
                providerName: candidate.name,
                status: upstreamRes.status,
                durationMs: Math.max(0, this.nowMs() - candidateStartedAt),
                error: parsedErr,
              });
              if (hasNextCandidate) {
                failoverTriggered = true;
                throw new FailoverRequestedError(parsedErr);
              }
              return new Response(errText, {
                status: upstreamRes.status,
                headers: upstreamRes.headers,
              });
            }

            if (currentKeySlot && isKeyRetryableStatus(upstreamRes.status)) {
              this.keyPool.recordKeyFailure(candidate.id, currentKeySlot.id, `HTTP ${upstreamRes.status}`, {
                ...(candidate.cooldownSeconds !== undefined ? { baseCooldownSeconds: candidate.cooldownSeconds } : {}),
                retryAfterHeader: upstreamRes.headers.get('retry-after'),
              });
            }
            return upstreamRes;
          }

          const respCt = (upstreamRes.headers.get('content-type') ?? '').toLowerCase();
          if (upstreamRes.body && respCt.includes('text/event-stream')) {
            const reader = upstreamRes.body.getReader();
            let firstRead: ReadableStreamReadResult<Uint8Array>;
            try {
              firstRead = await reader.read();
            } catch (readErr) {
              reader.releaseLock();
              throw readErr;
            }
            timeoutCtrl?.markFirstToken();
            this.failoverPool.recordSuccess(candidate.id);
            if (currentKeySlot) {
              this.keyPool.recordKeySuccess(candidate.id, currentKeySlot.id);
            }
            candidateSucceeded = true;

            const sseAcc = createSseUsageAccumulator(openAiProtocol);
            fastPathSseUsage = sseAcc;
            fastPathJsonUsage = undefined;
            const tapDecoder = new TextDecoder();
            let firstPending = !firstRead.done;
            keepTimeoutAlive = true;

            const tappedStream = new ReadableStream<Uint8Array>({
              async pull(controller) {
                if (firstPending) {
                  firstPending = false;
                  if (firstRead.value && firstRead.value.byteLength > 0) {
                    sseAcc.pushChunk(tapDecoder.decode(firstRead.value, { stream: true }));
                    controller.enqueue(firstRead.value);
                    return;
                  }
                }
                if (firstRead.done) {
                  const tail = tapDecoder.decode();
                  if (tail) sseAcc.pushChunk(tail);
                  reader.releaseLock();
                  timeoutCtrl?.dispose();
                  controller.close();
                  return;
                }
                try {
                  const { done, value } = await reader.read();
                  if (done) {
                    const tail = tapDecoder.decode();
                    if (tail) sseAcc.pushChunk(tail);
                    reader.releaseLock();
                    timeoutCtrl?.dispose();
                    controller.close();
                    return;
                  }
                  if (value && value.byteLength > 0) {
                    sseAcc.pushChunk(tapDecoder.decode(value, { stream: true }));
                    controller.enqueue(value);
                  }
                } catch (streamErr) {
                  reader.releaseLock();
                  timeoutCtrl?.dispose();
                  controller.error(streamErr);
                }
              },
              cancel() {
                reader.releaseLock();
                timeoutCtrl?.dispose();
              },
            });

            return new Response(tappedStream, {
              status: upstreamRes.status,
              headers: upstreamRes.headers,
            });
          }

          const rawText = await upstreamRes.text();
          timeoutCtrl?.markFirstToken();
          this.failoverPool.recordSuccess(candidate.id);
          if (currentKeySlot) {
            this.keyPool.recordKeySuccess(candidate.id, currentKeySlot.id);
          }
          candidateSucceeded = true;
          fastPathSseUsage = undefined;

          if (looksLikeSsePayload(rawText)) {
            const acc = createSseUsageAccumulator(openAiProtocol);
            acc.pushChunk(rawText);
            fastPathJsonUsage = acc.finish();
          } else {
            try {
              const parsed: unknown = JSON.parse(rawText);
              fastPathJsonUsage = extractUsageFromJsonResponse(openAiProtocol, parsed);
            } catch {
              fastPathJsonUsage = undefined;
            }
          }

          return new Response(rawText, {
            status: upstreamRes.status,
            headers: upstreamRes.headers,
          });
        } catch (err) {
          if (err instanceof FailoverRequestedError) {
            throw err;
          }
          if (abort.signal.aborted) {
            throw err;
          }
          const reason = timeoutCtrl?.didTimeout()
            ? `Answer timeout after ${candidate.answerTimeoutMs}ms`
            : err instanceof Error
              ? err.message
              : String(err);
          this.failoverPool.recordFailure(candidate.id, reason, {
            ...(candidate.cooldownSeconds !== undefined ? { baseCooldownSeconds: candidate.cooldownSeconds } : {}),
          });
          attempts.push({
            providerId: candidate.id,
            providerName: candidate.name,
            durationMs: Math.max(0, this.nowMs() - candidateStartedAt),
            error: reason,
          });
          if (hasNextCandidate) {
            failoverTriggered = true;
            throw new FailoverRequestedError(reason);
          }
          throw err;
        } finally {
          if (!keepTimeoutAlive) {
            timeoutCtrl?.dispose();
          }
        }
      };

      const wrappedAppendLog = (
        entry: Omit<ProviderGatewayLogEntry, 'id' | 'timestamp'>,
        logOpts?: { readonly replaceId?: string; readonly writeOutput?: boolean },
      ): string => {
        if (failoverTriggered || keyRetryTriggered) {
          return currentPendingLogId ?? randomUUID();
        }
        if (logOpts?.writeOutput === false && !logOpts.replaceId) {
          const id = this.appendGatewayLog(entry, {
            ...(currentPendingLogId ? { replaceId: currentPendingLogId } : {}),
            writeOutput: false,
          });
          currentPendingLogId = id;
          return id;
        }
        const isFinalReplace = Boolean(logOpts?.replaceId);
        if (isFinalReplace) {
          if (candidateSucceeded && !recordedSuccessAttempt) {
            recordedSuccessAttempt = true;
            attempts.push({
              providerId: candidate.id,
              providerName: candidate.name,
              status: entry.status ?? 200,
              durationMs: Math.max(0, this.nowMs() - candidateStartedAt),
            });
          }
          const finalUsage = fastPathSseUsage ? fastPathSseUsage.finish() : fastPathJsonUsage;
          const durationMs = entry.durationMs ?? Math.max(0, this.nowMs() - startedAt);
          const failoverCount = Math.max(0, attempts.length - 1);
          const logUsage = this.recordUsageIfPresent({
            usage: finalUsage,
            fallbackModel: entry.mappedModel ?? entry.requestModel,
            candidate,
            durationMs,
            status: entry.status ?? 200,
            failoverCount,
            maskedCount,
            scope,
          });
          const includeAttempts =
            attempts.length > 1 || (entry.level === 'error' && hadFailoverTopology && attempts.length > 0);
          const enriched: Omit<ProviderGatewayLogEntry, 'id' | 'timestamp'> = {
            ...entry,
            ...(maskedCount > 0 ? { maskedCount } : {}),
            ...(logUsage ? { usage: logUsage } : {}),
            ...(includeAttempts ? { attempts: [...attempts] } : {}),
          };
          return this.appendGatewayLog(enriched, {
            ...logOpts,
            replaceId: currentPendingLogId ?? logOpts?.replaceId,
          });
        }
        return this.appendGatewayLog(
          {
            ...entry,
            ...(maskedCount > 0 ? { maskedCount } : {}),
          },
          logOpts,
        );
      };

      try {
        await handleAnthropicViaOpenAi(
          {
            getApiKey: async () => currentKeySlot?.apiKey,
            ...(routingModelOverride
              ? { getSelectedModel: () => routingModelOverride }
              : this.options.getSelectedModel
                ? { getSelectedModel: this.options.getSelectedModel }
                : {}),
            fetchImpl: wrappedFetch,
            appendGatewayLog: wrappedAppendLog,
          },
          req,
          wrappedRes,
          effectiveCandidate,
          subPath,
          search,
          bodyBuf,
          scope,
        );
      } catch (err) {
        if (err instanceof FailoverRequestedError) {
          if (keyRetryTriggered) {
            continue;
          }
          return {
            completed: false,
            pendingLogId: currentPendingLogId,
            succeeded: false,
            ...(lastStatus !== undefined ? { status: lastStatus } : {}),
          };
        }
        throw err;
      }

      if (keyRetryTriggered) {
        continue;
      }
      if (failoverTriggered) {
        return {
          completed: false,
          pendingLogId: currentPendingLogId,
          succeeded: false,
          ...(lastStatus !== undefined ? { status: lastStatus } : {}),
        };
      }
      return {
        completed: true,
        pendingLogId: currentPendingLogId,
        succeeded: candidateSucceeded,
        localSynthetic: !upstreamAttempted,
        ...(lastStatus !== undefined ? { status: lastStatus } : {}),
      };
    }

    return {
      completed: false,
      pendingLogId: currentPendingLogId,
      succeeded: false,
      ...(lastStatus !== undefined ? { status: lastStatus } : {}),
    };
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const route = parseRoute(parsedUrl.pathname);

    const auth = this.authorizeRequest(req, parsedUrl, route);
    if (!auth.ok) {
      if (route) {
        const provider = this.options.getProvider(route.providerId);
        this.appendGatewayLog({
          level: 'warn',
          providerId: route.providerId,
          ...(provider?.name ? { providerName: provider.name } : {}),
          protocol: route.protocol,
          converted: false,
          method: req.method ?? 'POST',
          path: route.subPath,
          status: auth.status,
          message: auth.message,
        });
      }
      writeJson(res, auth.status, {
        type: 'error',
        error: {
          message: auth.message,
          type: auth.status === 403 ? 'permission_error' : 'authentication_error',
        },
      });
      return;
    }

    if (!route) {
      writeJson(res, 404, {
        type: 'error',
        error: { message: 'Unknown provider proxy route', type: 'not_found_error' },
      });
      return;
    }

    const method = req.method ?? 'POST';
    // 拦截 Claude Code 等客户端发往 ANTHROPIC_BASE_URL 的非对话遥测接口，避免阻塞或误发给第三方网关
    if (route.protocol === 'anthropic' && /^\/api\/event_logging\b/u.test(route.subPath)) {
      await readRequestBody(req).catch(() => undefined);
      writeJson(res, 200, {});
      return;
    }

    const rawBodyBuf = await readRequestBody(req);
    const contentType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : '';
    const isJsonBody =
      method === 'POST' &&
      rawBodyBuf.length > 0 &&
      (contentType.includes('json') ||
        (!contentType && rawBodyBuf.subarray(0, 32).toString('utf8').trimStart().startsWith('{')));

    const scopeRef = parseProviderProxyScope(route.scope);
    const geminiMeta = route.protocol === 'gemini' ? parseGeminiSubPathMeta(route.subPath) : {};
    const rawBodyModelHint = isJsonBody ? extractModelFromBody(rawBodyBuf) : undefined;
    const reqModelHint = rawBodyModelHint ?? geminiMeta.model;
    const routeSelectedModel = this.options.getSelectedModel?.(route.providerId, route.scope);
    const routingGroupId =
      parseRoutingGroupIdFromModel(reqModelHint) ?? parseRoutingGroupIdFromModel(routeSelectedModel);
    const routingGroup = routingGroupId ? this.options.getRoutingGroup?.(routingGroupId) : undefined;
    const primaryProvider = this.options.getProvider(route.providerId);

    if (!primaryProvider && !routingGroup) {
      writeJson(res, 404, {
        type: 'error',
        error: { message: `Provider "${route.providerId}" not found`, type: 'not_found_error' },
      });
      return;
    }

    const auditProvider =
      primaryProvider ??
      (routingGroup
        ? routingGroup.members
            .map((m) => this.options.getProvider(m.providerId))
            .find((p): p is ProviderConfig => Boolean(p))
        : undefined);

    // 端侧可逆隐私脱敏与分级动作演算（mask / warn / block）：所有候选服务商共用同一脱敏载荷，确保 Prompt Cache 占位符一致
    const masker = this.options.getPrivacyMasker?.();
    let workingBodyBuf = rawBodyBuf;
    let maskedCount = 0;
    let maskMappings: ReadonlyMap<string, string> = new Map();
    if (masker && masker.getConfig().enabled && isJsonBody) {
      const evalRes = masker.evaluateJsonPayload(rawBodyBuf);
      if (evalRes.blocked) {
        const blockedHints = evalRes.blockedHints.length > 0 ? evalRes.blockedHints : evalRes.previewHints;
        this.options.onPrivacyAudit?.({
          action: 'blocked',
          categories: evalRes.blockedCategories,
          matchCount: evalRes.blockedCount || evalRes.blockedCategories.length,
          ...(blockedHints.length > 0 ? { previewHints: blockedHints } : {}),
          ...(auditProvider
            ? { providerId: auditProvider.id, providerName: auditProvider.name }
            : { providerId: route.providerId }),
          ...(scopeRef?.backendId ? { backendId: scopeRef.backendId } : {}),
          ...(reqModelHint ? { model: reqModelHint } : {}),
        });
        this.appendGatewayLog({
          level: 'error',
          providerId: auditProvider?.id ?? route.providerId,
          ...(auditProvider?.name ? { providerName: auditProvider.name } : {}),
          protocol: route.protocol,
          converted: false,
          method,
          path: route.subPath,
          ...(reqModelHint ? { requestModel: reqModelHint } : {}),
          status: 503,
          durationMs: 0,
          message: `Request blocked by local privacy masking policy (${evalRes.blockedCategories.join(', ')})`,
        });
        writeProtocolError(
          res,
          route.protocol,
          503,
          'Request blocked by local privacy masking policy',
          'privacy_blocked',
        );
        return;
      }

      workingBodyBuf = evalRes.body;
      maskedCount = evalRes.maskedCount;
      maskMappings = evalRes.mappings;

      if (evalRes.maskedCount > 0 || evalRes.warnedCount > 0) {
        this.options.onPrivacyAudit?.({
          action: evalRes.maskedCount > 0 ? 'masked' : 'warned',
          categories: evalRes.categories,
          matchCount: evalRes.maskedCount + evalRes.warnedCount,
          ...(evalRes.previewHints.length > 0 ? { previewHints: evalRes.previewHints } : {}),
          ...(auditProvider
            ? { providerId: auditProvider.id, providerName: auditProvider.name }
            : { providerId: route.providerId }),
          ...(scopeRef?.backendId ? { backendId: scopeRef.backendId } : {}),
          ...(reqModelHint ? { model: reqModelHint } : {}),
        });
      }
    }
    const hasMaskMappings = maskMappings.size > 0;

    const gatewayEnabled = this.options.isProtocolGatewayEnabled?.() ?? false;
    const continuationEnabled = this.options.isStreamContinuationEnabled?.() ?? false;
    const startedAt = this.nowMs();

    const candidatePlans: CandidatePlan[] = [];
    const attempts: ProviderFailoverAttempt[] = [];
    let hadFailoverTopology = false;

    if (routingGroup) {
      const groupResolution = this.routingEngine.resolveOrderedMembers(routingGroup, {
        getProvider: this.options.getProvider,
        isCoolingDown: (pid) => this.failoverPool.isCoolingDown(pid),
        ...(route.scope ? { scope: route.scope } : {}),
      });
      for (const skipped of groupResolution.skipped) {
        if (skipped.cooldownUntil !== undefined) {
          attempts.push({
            providerId: skipped.member.providerId,
            ...(skipped.provider?.name ? { providerName: skipped.provider.name } : {}),
            error: skipped.reason,
            skippedCooldown: true,
          });
        }
      }
      for (const item of groupResolution.candidates) {
        candidatePlans.push({
          provider: item.provider,
          routing: {
            group: routingGroup,
            member: item.member,
            reason: item.reason,
            cacheStickyHit: item.cacheStickyHit,
            allCoolingDown: groupResolution.allCoolingDown,
          },
        });
      }
      hadFailoverTopology = candidatePlans.length > 1 || attempts.length > 0;
      if (candidatePlans.length === 0) {
        const msg = `No healthy or enabled provider available in routing group "${routingGroup.name}"`;
        this.appendGatewayLog({
          level: 'error',
          providerId: route.providerId,
          ...(auditProvider?.name ? { providerName: auditProvider.name } : {}),
          protocol: route.protocol,
          converted: false,
          method,
          path: route.subPath,
          ...(reqModelHint ? { requestModel: reqModelHint } : {}),
          status: 503,
          durationMs: Math.max(0, this.nowMs() - startedAt),
          message: msg,
        });
        writeProtocolError(res, route.protocol, 503, msg, 'routing_unavailable');
        return;
      }
    } else if (primaryProvider) {
      const resolution = this.failoverPool.resolveCandidateOrder(route.providerId, this.options.getProvider);
      const resolvedProviders = resolution.candidates.length > 0 ? resolution.candidates : [primaryProvider];
      for (const provider of resolvedProviders) {
        candidatePlans.push({ provider });
      }
      attempts.push(...resolution.skippedAttempts);
      hadFailoverTopology = candidatePlans.length > 1 || resolution.skippedAttempts.length > 0;
    }

    const recordRoutingOutcome = (
      routing: RoutingCandidateMeta | undefined,
      provider: ProviderConfig,
      opts: { readonly ok: boolean; readonly latencyMs?: number; readonly status?: number; readonly fallbackUsed: boolean },
    ): void => {
      if (!routing) return;
      this.routingEngine.recordOutcome({
        group: routing.group,
        member: routing.member,
        provider,
        reason: routing.reason,
        ...(routing.cacheStickyHit ? { cacheStickyHit: true } : {}),
        ...(opts.latencyMs !== undefined ? { latencyMs: opts.latencyMs } : {}),
        ...(opts.status !== undefined ? { status: opts.status } : {}),
        ...(opts.fallbackUsed ? { fallbackUsed: true } : {}),
        ...(scopeRef?.backendId ? { backendId: scopeRef.backendId } : {}),
        ...(route.scope ? { scope: route.scope } : {}),
        ok: opts.ok,
      });
    };

    const abort = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) abort.abort();
    };
    res.once('close', onClose);

    let sharedPendingLogId: string | undefined;

    try {
      for (let candidateIdx = 0; candidateIdx < candidatePlans.length; candidateIdx++) {
        const plan = candidatePlans[candidateIdx]!;
        const candidate = plan.provider;
        const routing = plan.routing;
        const hasNextCandidate = candidateIdx < candidatePlans.length - 1;
        const candidateStartedAt = this.nowMs();
        const candidateFetchImpl = this.fetchForCandidate(candidate);
        const keyAttempts = await this.resolveKeyAttemptsForCandidate(candidate);
        const routingFallbackUsed = candidateIdx > 0 || Boolean(routing?.allCoolingDown);

        const routingTargetModel = routing
          ? (matchModelMapping(routing.member.model, candidate.modelMapping) ?? routing.member.model)
          : undefined;
        const candidateSelectedModel =
          routingTargetModel ?? this.options.getSelectedModel?.(candidate.id, route.scope);
        const effectiveReqModelHint = routingTargetModel ?? reqModelHint;
        const candidateBodyBuf =
          routingTargetModel && isJsonBody
            ? replaceModelInJsonBody(workingBodyBuf, routingTargetModel)
            : workingBodyBuf;

        // 快速路径：Anthropic -> OpenAI Chat / Responses 沿用现有高兼容处理器（含参数降级重试与 Responses 回退）
        if (
          route.protocol === 'anthropic' &&
          shouldConvertOpenaiToAnthropic(candidate, gatewayEnabled, effectiveReqModelHint, candidateSelectedModel)
        ) {
          const fastResult = await this.runAnthropicViaOpenAiCandidate({
            req,
            res,
            candidate,
            subPath: route.subPath,
            search: parsedUrl.search,
            bodyBuf: candidateBodyBuf,
            scope: route.scope,
            ...(routingTargetModel ? { routingModelOverride: routingTargetModel } : {}),
            keyAttempts,
            fetchImpl: candidateFetchImpl,
            hasNextCandidate,
            attempts,
            hadFailoverTopology,
            startedAt,
            masker,
            maskMappings,
            maskedCount,
            sharedPendingLogId,
            abort,
          });
          sharedPendingLogId = fastResult.pendingLogId;
          if (!fastResult.localSynthetic) {
            recordRoutingOutcome(routing, candidate, {
              ok: fastResult.succeeded,
              latencyMs: Math.max(0, this.nowMs() - candidateStartedAt),
              ...(fastResult.status !== undefined ? { status: fastResult.status } : {}),
              fallbackUsed: routingFallbackUsed,
            });
          }
          if (fastResult.completed) {
            return;
          }
          continue;
        }

        const previewMappedModel =
          routingTargetModel ??
          (effectiveReqModelHint
            ? resolveMappedProviderModel(effectiveReqModelHint, candidate, candidateSelectedModel)
            : undefined) ??
          effectiveReqModelHint ??
          candidateSelectedModel ??
          candidate.defaultModel ??
          candidate.models[0]?.id;

        let resolved = resolveUpstreamProtocol(candidate, route.protocol, gatewayEnabled, previewMappedModel);
        if (!resolved && !gatewayEnabled) {
          const legacyBase = baseUrlForProtocol(candidate, route.protocol);
          if (legacyBase) {
            resolved = { protocol: route.protocol, baseUrl: legacyBase, converted: false };
          }
        }

        if (!resolved) {
          const msg =
            route.protocol === 'anthropic' &&
            (candidate.openaiChatUrl?.trim() || candidate.openaiResponsesUrl?.trim() || candidate.geminiUrl?.trim())
              ? `Provider "${candidate.name}" has no Anthropic URL configured (enable Local Protocol Gateway to convert OpenAI/Gemini endpoint)`
              : `Provider "${candidate.name}" has no endpoint URL configured`;
          attempts.push({
            providerId: candidate.id,
            providerName: candidate.name,
            status: 400,
            durationMs: Math.max(0, this.nowMs() - candidateStartedAt),
            error: msg,
          });
          recordRoutingOutcome(routing, candidate, {
            ok: false,
            latencyMs: Math.max(0, this.nowMs() - candidateStartedAt),
            status: 400,
            fallbackUsed: routingFallbackUsed,
          });
          if (hasNextCandidate) {
            continue;
          }
          const includeAttempts = attempts.length > 1 || (hadFailoverTopology && attempts.length > 0);
          this.appendGatewayLog(
            {
              level: 'error',
              providerId: candidate.id,
              providerName: candidate.name,
              protocol: route.protocol,
              converted: false,
              method,
              path: route.subPath,
              ...(reqModelHint ? { requestModel: reqModelHint } : {}),
              status: 400,
              durationMs: Math.max(0, this.nowMs() - startedAt),
              message: msg,
              ...(maskedCount > 0 ? { maskedCount } : {}),
              ...(includeAttempts ? { attempts: [...attempts] } : {}),
            },
            ...(sharedPendingLogId ? [{ replaceId: sharedPendingLogId }] : []),
          );
          writeJson(res, 400, {
            error: { message: msg, type: 'invalid_request_error' },
          });
          return;
        }

        const upstreamProtocol = resolved.protocol;
        const converted = resolved.converted;

        // 跨协议转换时的本地辅助端点（count_tokens / models 列表）
        if (converted) {
          if (route.protocol === 'anthropic' && method === 'POST' && /\/(?:messages\/)?count_tokens$/u.test(route.subPath)) {
            const estimate = estimateAnthropicTokens(candidateBodyBuf);
            this.appendGatewayLog(
              {
                level: 'info',
                providerId: candidate.id,
                providerName: candidate.name,
                protocol: route.protocol,
                converted: true,
                method,
                path: route.subPath,
                ...(reqModelHint ? { requestModel: reqModelHint } : {}),
                status: 200,
                durationMs: Math.max(0, this.nowMs() - startedAt),
                message: `Local count_tokens estimate (${estimate.input_tokens} tokens)`,
              },
              ...(sharedPendingLogId ? [{ replaceId: sharedPendingLogId }] : []),
            );
            writeJson(res, 200, estimate);
            return;
          }
          if (method === 'GET' && /^\/(?:v1\/|v1beta\/)?models$/u.test(route.subPath)) {
            if (route.protocol === 'gemini') {
              writeJson(res, 200, {
                models: candidate.models.map((m) => ({
                  name: `models/${m.id}`,
                  displayName: m.name || m.id,
                })),
              });
            } else if (route.protocol === 'anthropic') {
              writeJson(res, 200, {
                data: candidate.models.map((m) => ({
                  id: m.id,
                  display_name: m.name || m.id,
                  type: 'model',
                })),
              });
            } else {
              writeJson(res, 200, {
                object: 'list',
                data: candidate.models.map((m) => ({
                  id: m.id,
                  object: 'model',
                })),
              });
            }
            return;
          }
        }

        let upstreamBodyBuf = candidateBodyBuf;
        let requestModel = reqModelHint;
        let mappedModel = routingTargetModel ?? reqModelHint;
        let isStreamingRequest = false;
        let targetUrl: string;
        let headers: Record<string, string>;

        if (converted) {
          if (method !== 'POST') {
            writeProtocolError(
              res,
              route.protocol,
              404,
              `Unsupported converted gateway endpoint: ${method} ${route.subPath}`,
              'not_found_error',
            );
            return;
          }
          let translated: ReturnType<typeof translateRequestPayload>;
          try {
            translated = translateRequestPayload(route.protocol, upstreamProtocol, candidateBodyBuf, {
              ...(effectiveReqModelHint ? { sourceModel: effectiveReqModelHint } : {}),
              ...(previewMappedModel ? { targetModel: previewMappedModel } : {}),
              ...(geminiMeta.stream !== undefined ? { stream: geminiMeta.stream } : {}),
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.appendGatewayLog(
              {
                level: 'error',
                providerId: candidate.id,
                providerName: candidate.name,
                protocol: route.protocol,
                converted: true,
                method,
                path: route.subPath,
                ...(reqModelHint ? { requestModel: reqModelHint } : {}),
                status: 400,
                durationMs: Math.max(0, this.nowMs() - startedAt),
                message: `Request conversion failed: ${msg}`,
              },
              ...(sharedPendingLogId ? [{ replaceId: sharedPendingLogId }] : []),
            );
            writeProtocolError(res, route.protocol, 400, msg, 'invalid_request_error');
            return;
          }

          upstreamBodyBuf = translated.body;
          isStreamingRequest = translated.canonical.stream;
          requestModel = reqModelHint ?? (translated.canonical.model || undefined);
          mappedModel = translated.canonical.model || previewMappedModel || requestModel;
          const cleanedSearch = cleanIncomingSearch(parsedUrl.search, route.protocol, upstreamProtocol);
          targetUrl = joinWithSubPathQuery(resolved.baseUrl, translated.targetSubPath, cleanedSearch);
          headers = buildTranslatedForwardHeaders(req.headers, upstreamProtocol, isStreamingRequest);
        } else {
          let effectiveSubPath = route.subPath;
          if (routingTargetModel) {
            upstreamBodyBuf = candidateBodyBuf;
            mappedModel = routingTargetModel;
            if (route.protocol === 'gemini' && geminiMeta.model && routingTargetModel !== geminiMeta.model) {
              effectiveSubPath = rewriteGeminiModelInSubPath(effectiveSubPath, routingTargetModel);
            }
          } else {
            if (isJsonBody) {
              const rewritten = rewriteModelDetailsInPayload(workingBodyBuf, candidate, candidateSelectedModel);
              upstreamBodyBuf = rewritten.body;
              requestModel = rewritten.requestModel ?? requestModel;
              mappedModel = rewritten.mappedModel ?? mappedModel;
            }
            if (route.protocol === 'gemini' && geminiMeta.model) {
              const geminiMapped =
                resolveMappedProviderModel(geminiMeta.model, candidate, candidateSelectedModel) ?? geminiMeta.model;
              mappedModel = geminiMapped;
              if (geminiMapped !== geminiMeta.model) {
                effectiveSubPath = rewriteGeminiModelInSubPath(effectiveSubPath, geminiMapped);
              }
            }
          }
          isStreamingRequest =
            route.protocol === 'gemini'
              ? geminiMeta.stream === true || parsedUrl.searchParams.get('alt') === 'sse'
              : extractStreamFlagFromBody(upstreamBodyBuf) === true;
          const cleanedSearch = cleanIncomingSearch(parsedUrl.search, route.protocol, upstreamProtocol);
          targetUrl = joinUpstreamUrl(resolved.baseUrl, effectiveSubPath, cleanedSearch);
          headers = buildDirectForwardHeaders(req.headers);
        }

        sharedPendingLogId = this.appendGatewayLog(
          {
            level: 'info',
            providerId: candidate.id,
            providerName: candidate.name,
            protocol: route.protocol,
            converted,
            method,
            path: route.subPath,
            targetUrl,
            ...(requestModel ? { requestModel } : {}),
            ...(mappedModel ? { mappedModel } : {}),
            ...(maskedCount > 0 ? { maskedCount } : {}),
            message: converted
              ? `Converting (${route.protocol} -> ${upstreamProtocol}) and forwarding request to upstream...`
              : 'Forwarding request to upstream...',
          },
          {
            ...(sharedPendingLogId ? { replaceId: sharedPendingLogId } : {}),
            writeOutput: false,
          },
        );

        let shouldFailoverCandidate = false;
        for (let keyIdx = 0; keyIdx < keyAttempts.length; keyIdx++) {
          const currentKeySlot = keyAttempts[keyIdx];
          const hasNextKey = keyIdx < keyAttempts.length - 1;
          const attemptHeaders: Record<string, string> = { ...headers };
          injectUpstreamAuthHeaders(attemptHeaders, upstreamProtocol, targetUrl, currentKeySlot?.apiKey);

          const useTimeout = candidate.answerTimeoutMs !== undefined || hasNextCandidate;
          const timeoutCtrl = useTimeout
            ? createAnswerTimeoutController(abort.signal, candidate.answerTimeoutMs)
            : undefined;

          try {
            const hasBody = method !== 'GET' && method !== 'HEAD' && upstreamBodyBuf.length > 0;
            const upstreamRes = await candidateFetchImpl(targetUrl, {
              method,
              headers: attemptHeaders,
              ...(hasBody ? { body: new Uint8Array(upstreamBodyBuf) } : {}),
              signal: timeoutCtrl ? timeoutCtrl.signal : abort.signal,
            });

            const outHeaders = filterResponseHeaders(upstreamRes.headers);

            if (!upstreamRes.ok) {
              const errText = await upstreamRes.text().catch(() => '');
              const parsedErrMsg = parseUpstreamErrorText(errText, upstreamRes.status);

              if (currentKeySlot && hasNextKey && isKeyRetryableStatus(upstreamRes.status)) {
                this.keyPool.recordKeyFailure(
                  candidate.id,
                  currentKeySlot.id,
                  `HTTP ${upstreamRes.status}: ${parsedErrMsg}`,
                  {
                    ...(candidate.cooldownSeconds !== undefined ? { baseCooldownSeconds: candidate.cooldownSeconds } : {}),
                    retryAfterHeader: upstreamRes.headers.get('retry-after'),
                  },
                );
                attempts.push({
                  providerId: candidate.id,
                  providerName: candidate.name,
                  status: upstreamRes.status,
                  durationMs: Math.max(0, this.nowMs() - candidateStartedAt),
                  error: parsedErrMsg,
                });
                continue;
              }

              if (currentKeySlot && isKeyRetryableStatus(upstreamRes.status)) {
                this.keyPool.recordKeyFailure(
                  candidate.id,
                  currentKeySlot.id,
                  `HTTP ${upstreamRes.status}: ${parsedErrMsg}`,
                  {
                    ...(candidate.cooldownSeconds !== undefined ? { baseCooldownSeconds: candidate.cooldownSeconds } : {}),
                    retryAfterHeader: upstreamRes.headers.get('retry-after'),
                  },
                );
              }

              if (isRetryableStatus(upstreamRes.status)) {
                this.failoverPool.recordFailure(candidate.id, `HTTP ${upstreamRes.status}: ${parsedErrMsg}`, {
                  ...(candidate.cooldownSeconds !== undefined ? { baseCooldownSeconds: candidate.cooldownSeconds } : {}),
                  retryAfterHeader: upstreamRes.headers.get('retry-after'),
                });
                attempts.push({
                  providerId: candidate.id,
                  providerName: candidate.name,
                  status: upstreamRes.status,
                  durationMs: Math.max(0, this.nowMs() - candidateStartedAt),
                  error: parsedErrMsg,
                });
                recordRoutingOutcome(routing, candidate, {
                  ok: false,
                  latencyMs: Math.max(0, this.nowMs() - candidateStartedAt),
                  status: upstreamRes.status,
                  fallbackUsed: routingFallbackUsed,
                });
                if (hasNextCandidate) {
                  shouldFailoverCandidate = true;
                  break;
                }
              } else {
                attempts.push({
                  providerId: candidate.id,
                  providerName: candidate.name,
                  status: upstreamRes.status,
                  durationMs: Math.max(0, this.nowMs() - candidateStartedAt),
                  error: parsedErrMsg,
                });
                recordRoutingOutcome(routing, candidate, {
                  ok: false,
                  latencyMs: Math.max(0, this.nowMs() - candidateStartedAt),
                  status: upstreamRes.status,
                  fallbackUsed: routingFallbackUsed,
                });
              }

              const includeAttempts = attempts.length > 1 || (hadFailoverTopology && attempts.length > 0);
              this.appendGatewayLog(
                {
                  level: 'error',
                  providerId: candidate.id,
                  providerName: candidate.name,
                  protocol: route.protocol,
                  converted,
                  method,
                  path: route.subPath,
                  targetUrl,
                  ...(requestModel ? { requestModel } : {}),
                  ...(mappedModel ? { mappedModel } : {}),
                  status: upstreamRes.status,
                  durationMs: Math.max(0, this.nowMs() - startedAt),
                  message: parsedErrMsg,
                  ...(errText ? { detail: errText.slice(0, 500) } : {}),
                  ...(maskedCount > 0 ? { maskedCount } : {}),
                  ...(includeAttempts ? { attempts: [...attempts] } : {}),
                },
                { replaceId: sharedPendingLogId },
              );
              if (converted) {
                writeProtocolError(res, route.protocol, upstreamRes.status, parsedErrMsg);
              } else {
                res.writeHead(upstreamRes.status, outHeaders);
                res.end(errText);
              }
              return;
            }

            const respContentType = (upstreamRes.headers.get('content-type') ?? '').toLowerCase();
            const isSseResponse = Boolean(upstreamRes.body) && respContentType.includes('text/event-stream');

            if (isSseResponse && upstreamRes.body) {
              // 首字节预读：确保在触发首包超时或断连前尚未向客户端提交响应头，以便无感故障转移
              const reader = upstreamRes.body.getReader();
              let firstRead: ReadableStreamReadResult<Uint8Array>;
              try {
                firstRead = await reader.read();
              } catch (readErr) {
                reader.releaseLock();
                throw readErr;
              }
              timeoutCtrl?.markFirstToken();
              this.failoverPool.recordSuccess(candidate.id);
              if (currentKeySlot) {
                this.keyPool.recordKeySuccess(candidate.id, currentKeySlot.id);
              }

              if (converted) {
                res.writeHead(200, SSE_RESPONSE_HEADERS);
              } else {
                res.writeHead(upstreamRes.status, outHeaders);
              }

              const effectiveModel = mappedModel ?? requestModel ?? '';
              const textDecoder = new TextDecoder();
              const sseUsage = createSseUsageAccumulator(upstreamProtocol);
              const sseRestorer = hasMaskMappings
                ? new SsePrivacyRestorer(route.protocol, maskMappings)
                : undefined;
              const translator = converted
                ? createStreamTranslator(upstreamProtocol, route.protocol, { model: effectiveModel })
                : continuationEnabled
                  ? createStreamTranslator(upstreamProtocol, upstreamProtocol, { model: effectiveModel })
                  : undefined;

              const writeClientText = (text: string): void => {
                if (!text || res.destroyed || res.writableEnded) return;
                if (sseRestorer) {
                  const restored = sseRestorer.push(text);
                  if (restored) res.write(restored);
                } else {
                  res.write(text);
                }
              };

              const processUpstreamChunk = (chunkBytes: Uint8Array): void => {
                const decoded = textDecoder.decode(chunkBytes, { stream: true });
                if (!decoded) return;
                sseUsage.pushChunk(decoded);
                if (converted) {
                  for (const ev of translator!.pushChunk(decoded)) {
                    writeClientText(ev);
                  }
                } else {
                  translator?.pushChunk(decoded);
                  if (sseRestorer) {
                    writeClientText(decoded);
                  } else if (!res.destroyed && !res.writableEnded) {
                    res.write(Buffer.from(chunkBytes));
                  }
                }
              };

              let streamError: unknown;
              try {
                if (!firstRead.done && firstRead.value && firstRead.value.byteLength > 0) {
                  processUpstreamChunk(firstRead.value);
                }
                if (!firstRead.done) {
                  while (!res.destroyed) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    if (value && value.byteLength > 0) {
                      processUpstreamChunk(value);
                    }
                  }
                }
              } catch (err) {
                if (abort.signal.aborted || res.destroyed) {
                  throw err;
                }
                if (!continuationEnabled) {
                  throw err;
                }
                streamError = err;
              } finally {
                reader.releaseLock();
              }

              const tailText = textDecoder.decode();
              if (tailText) {
                sseUsage.pushChunk(tailText);
                if (converted) {
                  for (const ev of translator!.pushChunk(tailText)) {
                    writeClientText(ev);
                  }
                } else {
                  translator?.pushChunk(tailText);
                  writeClientText(tailText);
                }
              }
              if (translator) {
                const flushedEvents = translator.flush();
                if (converted) {
                  for (const ev of flushedEvents) {
                    writeClientText(ev);
                  }
                }
              }

              // 流式截断自动续传（Mid-Stream Continuation）
              let continuedCount = 0;
              if (continuationEnabled && translator && !res.destroyed && !res.writableEnded && !abort.signal.aborted) {
                let sawTerminal = translator.sawTerminalEvent();
                let accumulatedText = translator.getAccumulatedText();
                let hasTools = translator.hasToolCalls();
                let continuationAttempts = 0;

                while (
                  !res.destroyed &&
                  !res.writableEnded &&
                  !abort.signal.aborted &&
                  canAttemptStreamContinuation({
                    enabled: true,
                    protocol: upstreamProtocol,
                    targetUrl,
                    sawTerminalEvent: sawTerminal,
                    accumulatedText,
                    hasToolCalls: hasTools,
                    attemptCount: continuationAttempts,
                  })
                ) {
                  const contBody = buildContinuationRequestBody(
                    upstreamProtocol,
                    upstreamBodyBuf,
                    accumulatedText,
                    targetUrl,
                  );
                  if (!contBody) break;
                  continuationAttempts += 1;

                  let contRes: Response;
                  try {
                    contRes = await candidateFetchImpl(targetUrl, {
                      method: 'POST',
                      headers: attemptHeaders,
                      body: new Uint8Array(contBody),
                      signal: abort.signal,
                    });
                  } catch {
                    break;
                  }
                  if (!contRes.ok || !contRes.body) break;

                  continuedCount += 1;
                  streamError = undefined;
                  const contDecoder = new TextDecoder();
                  const contInspector = converted
                    ? undefined
                    : createStreamTranslator(upstreamProtocol, upstreamProtocol, { model: effectiveModel });
                  let contPending = '';
                  let strippingStartEvents = true;

                  const emitContBlocks = (completeChunk: string): void => {
                    if (!completeChunk) return;
                    sseUsage.pushChunk(completeChunk);
                    const cleaned = strippingStartEvents
                      ? stripDuplicateStreamStartEvents(upstreamProtocol, completeChunk)
                      : completeChunk;
                    if (cleaned.trim().length > 0) {
                      strippingStartEvents = false;
                    }
                    if (converted) {
                      for (const ev of translator.pushChunk(cleaned)) {
                        writeClientText(ev);
                      }
                    } else {
                      contInspector!.pushChunk(completeChunk);
                      if (cleaned) {
                        writeClientText(cleaned);
                      }
                    }
                  };

                  const pushContText = (chunkText: string): void => {
                    if (!chunkText) return;
                    contPending += chunkText;
                    const boundaryEnd = findLastSseBoundaryEnd(contPending);
                    if (boundaryEnd > 0) {
                      const complete = contPending.slice(0, boundaryEnd);
                      contPending = contPending.slice(boundaryEnd);
                      emitContBlocks(complete);
                    }
                  };

                  const contReader = contRes.body.getReader();
                  try {
                    while (!res.destroyed) {
                      const { done, value } = await contReader.read();
                      if (done) break;
                      if (value && value.byteLength > 0) {
                        pushContText(contDecoder.decode(value, { stream: true }));
                      }
                    }
                  } catch {
                    // 续传流自身意外中断时保留已发送增量并交由外层循环判断是否还能重试
                  } finally {
                    contReader.releaseLock();
                  }

                  const contTail = contDecoder.decode();
                  if (contTail) contPending += contTail;
                  if (contPending) {
                    emitContBlocks(contPending);
                    contPending = '';
                  }

                  if (converted) {
                    for (const ev of translator.flush()) {
                      writeClientText(ev);
                    }
                    sawTerminal = translator.sawTerminalEvent();
                    accumulatedText = translator.getAccumulatedText();
                    hasTools = translator.hasToolCalls();
                  } else {
                    contInspector!.flush();
                    sawTerminal = contInspector!.sawTerminalEvent();
                    accumulatedText += contInspector!.getAccumulatedText();
                    hasTools = hasTools || contInspector!.hasToolCalls();
                  }
                }
              }

              if (sseRestorer && !res.destroyed && !res.writableEnded) {
                const remaining = sseRestorer.flush();
                if (remaining) res.write(remaining);
              }
              if (!res.destroyed && !res.writableEnded) res.end();

              if (streamError !== undefined && continuedCount === 0) {
                throw streamError;
              }

              const candidateLatencyMs = Math.max(0, this.nowMs() - candidateStartedAt);
              attempts.push({
                providerId: candidate.id,
                providerName: candidate.name,
                status: upstreamRes.status,
                durationMs: candidateLatencyMs,
              });
              recordRoutingOutcome(routing, candidate, {
                ok: true,
                latencyMs: candidateLatencyMs,
                status: upstreamRes.status,
                fallbackUsed: routingFallbackUsed,
              });
              const totalDurationMs = Math.max(0, this.nowMs() - startedAt);
              const failoverCount = Math.max(0, attempts.length - 1);
              const finalUsage = sseUsage.finish() ?? canonicalToExtractedUsage(translator?.getUsage());
              const logUsage = this.recordUsageIfPresent({
                usage: finalUsage,
                fallbackModel: mappedModel ?? requestModel,
                candidate,
                durationMs: totalDurationMs,
                status: upstreamRes.status,
                failoverCount,
                maskedCount,
                scope: route.scope,
              });
              const includeAttempts = attempts.length > 1;
              this.appendGatewayLog(
                {
                  level: 'info',
                  providerId: candidate.id,
                  providerName: candidate.name,
                  protocol: route.protocol,
                  converted,
                  method,
                  path: route.subPath,
                  targetUrl,
                  ...(requestModel ? { requestModel } : {}),
                  ...(mappedModel ? { mappedModel } : {}),
                  status: upstreamRes.status,
                  durationMs: totalDurationMs,
                  message: converted
                    ? `Streamed response converted (${upstreamProtocol} -> ${route.protocol})`
                    : continuedCount > 0
                      ? `Direct proxy stream completed (continued ${continuedCount}x)`
                      : 'Direct proxy response completed',
                  ...(maskedCount > 0 ? { maskedCount } : {}),
                  ...(continuedCount > 0 ? { continuedCount } : {}),
                  ...(logUsage ? { usage: logUsage } : {}),
                  ...(includeAttempts ? { attempts: [...attempts] } : {}),
                },
                { replaceId: sharedPendingLogId },
              );
              return;
            }

            // 非 SSE 响应（JSON、空体、或误标 text/plain 的 SSE 文本）
            const respBuf = upstreamRes.body ? Buffer.from(await upstreamRes.arrayBuffer()) : Buffer.alloc(0);
            timeoutCtrl?.markFirstToken();
            this.failoverPool.recordSuccess(candidate.id);
            if (currentKeySlot) {
              this.keyPool.recordKeySuccess(candidate.id, currentKeySlot.id);
            }

            let extractedUsage: ExtractedUsage | undefined;

            if (converted) {
              const rawRespText = respBuf.toString('utf8');
              if (isStreamingRequest && looksLikeSsePayload(rawRespText)) {
                const effectiveModel = mappedModel ?? requestModel ?? '';
                const translator = createStreamTranslator(upstreamProtocol, route.protocol, {
                  model: effectiveModel,
                });
                const sseUsage = createSseUsageAccumulator(upstreamProtocol);
                const sseRestorer = hasMaskMappings
                  ? new SsePrivacyRestorer(route.protocol, maskMappings)
                  : undefined;

                sseUsage.pushChunk(rawRespText);
                const events = [...translator.pushChunk(rawRespText), ...translator.flush()];
                res.writeHead(200, SSE_RESPONSE_HEADERS);
                for (const ev of events) {
                  if (sseRestorer) {
                    const restored = sseRestorer.push(ev);
                    if (restored) res.write(restored);
                  } else {
                    res.write(ev);
                  }
                }
                if (sseRestorer) {
                  const remaining = sseRestorer.flush();
                  if (remaining) res.write(remaining);
                }
                if (!res.destroyed && !res.writableEnded) res.end();
                extractedUsage = sseUsage.finish() ?? canonicalToExtractedUsage(translator.getUsage());
              } else {
                let upstreamJson: unknown;
                try {
                  upstreamJson = JSON.parse(rawRespText);
                } catch (parseErr) {
                  const msg = parseErr instanceof Error ? parseErr.message : String(parseErr);
                  recordRoutingOutcome(routing, candidate, {
                    ok: false,
                    latencyMs: Math.max(0, this.nowMs() - candidateStartedAt),
                    status: 502,
                    fallbackUsed: routingFallbackUsed,
                  });
                  this.appendGatewayLog(
                    {
                      level: 'error',
                      providerId: candidate.id,
                      providerName: candidate.name,
                      protocol: route.protocol,
                      converted: true,
                      method,
                      path: route.subPath,
                      targetUrl,
                      ...(requestModel ? { requestModel } : {}),
                      ...(mappedModel ? { mappedModel } : {}),
                      status: 502,
                      durationMs: Math.max(0, this.nowMs() - startedAt),
                      message: `Invalid upstream JSON response: ${msg}`,
                      ...(rawRespText ? { detail: rawRespText.slice(0, 400) } : {}),
                    },
                    { replaceId: sharedPendingLogId },
                  );
                  writeProtocolError(res, route.protocol, 502, msg);
                  return;
                }

                extractedUsage = extractUsageFromJsonResponse(upstreamProtocol, upstreamJson);
                const canonicalResp = decodeResponse(
                  upstreamProtocol,
                  upstreamJson as Record<string, unknown>,
                  { fallbackModel: mappedModel ?? requestModel ?? '' },
                );
                const encodedObj = encodeResponse(route.protocol, canonicalResp);
                let outBuf: Buffer = Buffer.from(JSON.stringify(encodedObj), 'utf8');
                if (hasMaskMappings && masker) {
                  outBuf = masker.restoreJsonPayload(outBuf, maskMappings);
                }

                if (isStreamingRequest && route.protocol === 'anthropic') {
                  const restoredObj = JSON.parse(outBuf.toString('utf8')) as Record<string, unknown>;
                  writeAnthropicResponseAsSse(res, restoredObj);
                  if (!res.destroyed && !res.writableEnded) res.end();
                } else {
                  res.writeHead(upstreamRes.status, { 'content-type': 'application/json; charset=utf-8' });
                  res.end(outBuf);
                }
              }
            } else {
              let finalBuf: Buffer = respBuf;
              if (respContentType.includes('json') && respBuf.length > 0) {
                try {
                  const parsed: unknown = JSON.parse(respBuf.toString('utf8'));
                  extractedUsage = extractUsageFromJsonResponse(upstreamProtocol, parsed);
                } catch {
                  // 非法 JSON 不阻断透传
                }
                if (hasMaskMappings && masker) {
                  finalBuf = masker.restoreJsonPayload(respBuf, maskMappings);
                }
              } else if (hasMaskMappings && masker && respBuf.length > 0 && respContentType.startsWith('text/')) {
                finalBuf = Buffer.from(masker.restoreText(respBuf.toString('utf8'), maskMappings), 'utf8');
              }
              res.writeHead(upstreamRes.status, outHeaders);
              res.end(finalBuf);
            }

            const candidateLatencyMs = Math.max(0, this.nowMs() - candidateStartedAt);
            attempts.push({
              providerId: candidate.id,
              providerName: candidate.name,
              status: upstreamRes.status,
              durationMs: candidateLatencyMs,
            });
            recordRoutingOutcome(routing, candidate, {
              ok: true,
              latencyMs: candidateLatencyMs,
              status: upstreamRes.status,
              fallbackUsed: routingFallbackUsed,
            });
            const totalDurationMs = Math.max(0, this.nowMs() - startedAt);
            const failoverCount = Math.max(0, attempts.length - 1);
            const logUsage = this.recordUsageIfPresent({
              usage: extractedUsage,
              fallbackModel: mappedModel ?? requestModel,
              candidate,
              durationMs: totalDurationMs,
              status: upstreamRes.status,
              failoverCount,
              maskedCount,
              scope: route.scope,
            });
            const includeAttempts = attempts.length > 1;
            this.appendGatewayLog(
              {
                level: 'info',
                providerId: candidate.id,
                providerName: candidate.name,
                protocol: route.protocol,
                converted,
                method,
                path: route.subPath,
                targetUrl,
                ...(requestModel ? { requestModel } : {}),
                ...(mappedModel ? { mappedModel } : {}),
                status: upstreamRes.status,
                durationMs: totalDurationMs,
                message: converted
                  ? `Non-stream response converted (${upstreamProtocol} -> ${route.protocol})`
                  : 'Direct proxy response completed',
                ...(maskedCount > 0 ? { maskedCount } : {}),
                ...(logUsage ? { usage: logUsage } : {}),
                ...(includeAttempts ? { attempts: [...attempts] } : {}),
              },
              { replaceId: sharedPendingLogId },
            );
            return;
          } catch (err) {
            if (abort.signal.aborted) {
              this.appendGatewayLog(
                {
                  level: 'warn',
                  providerId: candidate.id,
                  providerName: candidate.name,
                  protocol: route.protocol,
                  converted,
                  method,
                  path: route.subPath,
                  targetUrl,
                  ...(requestModel ? { requestModel } : {}),
                  ...(mappedModel ? { mappedModel } : {}),
                  status: 502,
                  durationMs: Math.max(0, this.nowMs() - startedAt),
                  message: 'Client closed connection',
                },
                { replaceId: sharedPendingLogId },
              );
              return;
            }

            const reason = timeoutCtrl?.didTimeout()
              ? `Answer timeout after ${candidate.answerTimeoutMs}ms`
              : err instanceof Error
                ? err.message
                : String(err);

            if (!res.headersSent) {
              this.failoverPool.recordFailure(candidate.id, reason, {
                ...(candidate.cooldownSeconds !== undefined ? { baseCooldownSeconds: candidate.cooldownSeconds } : {}),
              });
              attempts.push({
                providerId: candidate.id,
                providerName: candidate.name,
                durationMs: Math.max(0, this.nowMs() - candidateStartedAt),
                error: reason,
              });
              recordRoutingOutcome(routing, candidate, {
                ok: false,
                latencyMs: Math.max(0, this.nowMs() - candidateStartedAt),
                status: 502,
                fallbackUsed: routingFallbackUsed,
              });
              if (hasNextCandidate) {
                shouldFailoverCandidate = true;
                break;
              }
            }

            const includeAttempts = attempts.length > 1 || (hadFailoverTopology && attempts.length > 0);
            this.appendGatewayLog(
              {
                level: 'error',
                providerId: candidate.id,
                providerName: candidate.name,
                protocol: route.protocol,
                converted,
                method,
                path: route.subPath,
                targetUrl,
                ...(requestModel ? { requestModel } : {}),
                ...(mappedModel ? { mappedModel } : {}),
                status: 502,
                durationMs: Math.max(0, this.nowMs() - startedAt),
                message: reason,
                ...(maskedCount > 0 ? { maskedCount } : {}),
                ...(includeAttempts ? { attempts: [...attempts] } : {}),
              },
              { replaceId: sharedPendingLogId },
            );
            if (!res.headersSent) {
              writeProtocolError(res, route.protocol, 502, reason, 'proxy_error');
            } else if (!res.destroyed && !res.writableEnded) {
              res.end();
            }
            return;
          } finally {
            timeoutCtrl?.dispose();
          }
        }
        if (shouldFailoverCandidate) {
          continue;
        }
      }
    } finally {
      res.removeListener('close', onClose);
    }
  }
}
