/**
 * 本地持久化用量与成本账本（`usage.jsonl`）：
 * - 支持从 Anthropic / OpenAI Chat / OpenAI Responses / Gemini 的 JSON 响应与流式 SSE 增量提取 5 维 token 用量；
 * - 以追加写 JSONL 方式安全持久化，支持内存去重环、损坏行容错、多时间窗口聚合、日/月预算告警与 RFC-4180 CSV 导出。
 */
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type {
  ProviderProtocol,
  UsageBreakdownRow,
  UsageBudgetConfig,
  UsageDailyPoint,
  UsageLedgerRange,
  UsageSummaryView,
} from '@harness-deck/shared';
import { estimateUsageCostUsd } from './modelPricing.ts';

export const USAGE_BUDGET_STORAGE_KEY = 'harnessDeck.usageBudget';

const LEDGER_FILE_NAME = 'usage.jsonl';
const MAX_DEDUPE_RING = 2_048;
const DAY_MS = 24 * 60 * 60 * 1_000;

export interface UsageLedgerRecord {
  readonly id: string;
  readonly timestamp: number;
  readonly source: 'gateway' | 'turn';
  readonly dedupeKey?: string;
  readonly backendId?: string;
  readonly providerId?: string;
  readonly providerName?: string;
  readonly projectPath?: string;
  readonly sessionId?: string;
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens: number;
  readonly costUsd: number;
  readonly durationMs?: number;
  readonly status?: number;
  readonly failoverCount?: number;
  readonly maskedCount?: number;
}

export interface UsageLedgerAppendInput {
  readonly id?: string;
  readonly timestamp?: number;
  readonly source: 'gateway' | 'turn';
  readonly dedupeKey?: string;
  readonly backendId?: string;
  readonly providerId?: string;
  readonly providerName?: string;
  readonly projectPath?: string;
  readonly sessionId?: string;
  readonly model: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly reasoningTokens?: number;
  readonly costUsd?: number;
  readonly durationMs?: number;
  readonly status?: number;
  readonly failoverCount?: number;
  readonly maskedCount?: number;
}

export interface ExtractedUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens: number;
  readonly model?: string;
}

export interface SseUsageAccumulator {
  pushChunk(text: string): void;
  finish(): ExtractedUsage | undefined;
}

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonObject) : undefined;
}

function asNonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function asPositiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function cleanString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function pickNumber(obj: JsonObject | undefined, ...keys: string[]): number | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const val = asNonNegativeNumber(obj[key]);
    if (val !== undefined) return val;
  }
  return undefined;
}

function roundUsd(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  const rounded = Number(value.toFixed(6));
  return rounded === 0 ? 0 : rounded;
}

function roundRate(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  const clamped = Math.min(1, Math.max(0, value));
  const rounded = Number(clamped.toFixed(6));
  return rounded === 0 ? 0 : rounded;
}

// ────────────────────────────────────────────────────────────
// 协议响应与流式 SSE 用量提取
// ────────────────────────────────────────────────────────────

function extractAnthropicUsageObject(
  usageObj: JsonObject | undefined,
  model?: string,
): ExtractedUsage | undefined {
  if (!usageObj) return undefined;
  const input = pickNumber(usageObj, 'input_tokens', 'inputTokens');
  const output = pickNumber(usageObj, 'output_tokens', 'outputTokens');
  const cacheRead = pickNumber(usageObj, 'cache_read_input_tokens', 'cacheReadInputTokens');
  const cacheWrite = pickNumber(usageObj, 'cache_creation_input_tokens', 'cacheCreationInputTokens');
  const reasoning = pickNumber(usageObj, 'reasoning_tokens', 'thinking_tokens', 'reasoningTokens');

  if (
    input === undefined &&
    output === undefined &&
    cacheRead === undefined &&
    cacheWrite === undefined &&
    reasoning === undefined
  ) {
    return undefined;
  }

  return {
    inputTokens: input ?? 0,
    outputTokens: output ?? 0,
    cacheReadTokens: cacheRead ?? 0,
    cacheWriteTokens: cacheWrite ?? 0,
    reasoningTokens: reasoning ?? 0,
    ...(model ? { model } : {}),
  };
}

function extractOpenAiChatUsageObject(
  usageObj: JsonObject | undefined,
  model?: string,
): ExtractedUsage | undefined {
  if (!usageObj) return undefined;
  const promptDetails = asObject(usageObj.prompt_tokens_details) ?? asObject(usageObj.input_tokens_details);
  const completionDetails = asObject(usageObj.completion_tokens_details) ?? asObject(usageObj.output_tokens_details);

  const rawPrompt = pickNumber(usageObj, 'prompt_tokens', 'input_tokens');
  const rawCompletion = pickNumber(usageObj, 'completion_tokens', 'output_tokens');
  const detailCached = pickNumber(promptDetails, 'cached_tokens', 'cache_read_tokens');
  const detailCacheWrite = pickNumber(promptDetails, 'cache_creation_tokens', 'cache_write_tokens');
  const hitTokens = pickNumber(usageObj, 'prompt_cache_hit_tokens');
  const missTokens = pickNumber(usageObj, 'prompt_cache_miss_tokens');
  const topCacheRead = pickNumber(usageObj, 'cache_read_input_tokens');
  const topCacheWrite = pickNumber(usageObj, 'cache_creation_input_tokens');
  const reasoning =
    pickNumber(completionDetails, 'reasoning_tokens', 'thinking_tokens') ??
    pickNumber(usageObj, 'reasoning_tokens', 'thinking_tokens');

  if (
    rawPrompt === undefined &&
    rawCompletion === undefined &&
    detailCached === undefined &&
    hitTokens === undefined &&
    topCacheRead === undefined &&
    topCacheWrite === undefined &&
    reasoning === undefined
  ) {
    return undefined;
  }

  const cacheReadTokens = detailCached ?? hitTokens ?? topCacheRead ?? 0;
  const cacheWriteTokens = detailCacheWrite ?? topCacheWrite ?? 0;

  let inputTokens = rawPrompt ?? 0;
  if (detailCached !== undefined) {
    inputTokens = Math.max(0, inputTokens - detailCached - (detailCacheWrite ?? 0));
  } else if (hitTokens !== undefined) {
    inputTokens = missTokens ?? Math.max(0, inputTokens - hitTokens);
  }

  const reasoningTokens = reasoning ?? 0;
  const rawOut = rawCompletion ?? 0;
  // OpenAI Chat 的 completion_tokens 包含 reasoning_tokens；拆成不重叠桶以避免费用重复计算
  const outputTokens = rawOut >= reasoningTokens ? rawOut - reasoningTokens : rawOut;

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    ...(model ? { model } : {}),
  };
}

function extractOpenAiResponsesUsageObject(
  usageObj: JsonObject | undefined,
  model?: string,
): ExtractedUsage | undefined {
  if (!usageObj) return undefined;
  const inputDetails = asObject(usageObj.input_tokens_details) ?? asObject(usageObj.prompt_tokens_details);
  const outputDetails = asObject(usageObj.output_tokens_details) ?? asObject(usageObj.completion_tokens_details);

  const rawInput = pickNumber(usageObj, 'input_tokens', 'prompt_tokens');
  const rawOutput = pickNumber(usageObj, 'output_tokens', 'completion_tokens');
  const detailCached = pickNumber(inputDetails, 'cached_tokens', 'cache_read_tokens');
  const detailCacheWrite = pickNumber(inputDetails, 'cache_creation_tokens', 'cache_write_tokens');
  const reasoning =
    pickNumber(outputDetails, 'reasoning_tokens', 'thinking_tokens') ??
    pickNumber(usageObj, 'reasoning_tokens', 'thinking_tokens');

  if (
    rawInput === undefined &&
    rawOutput === undefined &&
    detailCached === undefined &&
    detailCacheWrite === undefined &&
    reasoning === undefined
  ) {
    return undefined;
  }

  const cacheReadTokens = detailCached ?? 0;
  const cacheWriteTokens = detailCacheWrite ?? 0;
  const inputTokens =
    rawInput !== undefined ? Math.max(0, rawInput - cacheReadTokens - cacheWriteTokens) : 0;

  const reasoningTokens = reasoning ?? 0;
  const rawOut = rawOutput ?? 0;
  // OpenAI Responses 的 output_tokens 包含 reasoning_tokens；拆成不重叠桶以避免费用重复计算
  const outputTokens = rawOut >= reasoningTokens ? rawOut - reasoningTokens : rawOut;

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    ...(model ? { model } : {}),
  };
}

function extractGeminiUsageMetadata(
  meta: JsonObject | undefined,
  model?: string,
): ExtractedUsage | undefined {
  if (!meta) return undefined;
  const promptTokenCount = pickNumber(meta, 'promptTokenCount');
  const toolUsePromptTokenCount = pickNumber(meta, 'toolUsePromptTokenCount');
  const candidatesTokenCount = pickNumber(meta, 'candidatesTokenCount');
  const cachedContentTokenCount = pickNumber(meta, 'cachedContentTokenCount');
  const thoughtsTokenCount = pickNumber(meta, 'thoughtsTokenCount');
  const cacheWriteTokenCount = pickNumber(meta, 'cacheCreationTokenCount');

  if (
    promptTokenCount === undefined &&
    toolUsePromptTokenCount === undefined &&
    candidatesTokenCount === undefined &&
    cachedContentTokenCount === undefined &&
    thoughtsTokenCount === undefined
  ) {
    return undefined;
  }

  const cacheReadTokens = cachedContentTokenCount ?? 0;
  const rawPrompt = (promptTokenCount ?? 0) + (toolUsePromptTokenCount ?? 0);
  const inputTokens = Math.max(0, rawPrompt - cacheReadTokens);
  // Gemini 的 candidatesTokenCount 不包含 thoughtsTokenCount，直接独立保留
  const outputTokens = candidatesTokenCount ?? 0;
  const reasoningTokens = thoughtsTokenCount ?? 0;
  const cacheWriteTokens = cacheWriteTokenCount ?? 0;

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    ...(model ? { model } : {}),
  };
}

/** 从非流式 JSON 响应体（或单帧 SSE JSON 对象）中提取统一 5 维 token 用量。 */
export function extractUsageFromJsonResponse(
  protocol: ProviderProtocol,
  payload: unknown,
): ExtractedUsage | undefined {
  const root = asObject(payload);
  if (!root) return undefined;

  switch (protocol) {
    case 'anthropic': {
      const message = asObject(root.message);
      const model = cleanString(root.model) ?? cleanString(message?.model);
      const usageObj = asObject(root.usage) ?? asObject(message?.usage);
      return extractAnthropicUsageObject(usageObj, model);
    }
    case 'openai-chat': {
      const model = cleanString(root.model);
      return extractOpenAiChatUsageObject(asObject(root.usage), model);
    }
    case 'openai-responses': {
      const response = asObject(root.response);
      const model = cleanString(response?.model) ?? cleanString(root.model);
      const usageObj = asObject(response?.usage) ?? asObject(root.usage);
      return extractOpenAiResponsesUsageObject(usageObj, model);
    }
    case 'gemini': {
      const response = asObject(root.response);
      const model =
        cleanString(root.modelVersion) ??
        cleanString(response?.modelVersion) ??
        cleanString(root.model) ??
        cleanString(response?.model);
      const meta = asObject(root.usageMetadata) ?? asObject(response?.usageMetadata);
      return extractGeminiUsageMetadata(meta, model);
    }
  }
}

/** 创建跨任意分片边界的流式 SSE 用量累加器，适配 4 种协议的流式用量帧语义。 */
export function createSseUsageAccumulator(protocol: ProviderProtocol): SseUsageAccumulator {
  let lineBuffer = '';
  let dataLines: string[] = [];
  let capturedModel: string | undefined;

  // Anthropic 会把 input/cache 放在 message_start，把最终 output_tokens 放在 message_delta
  let hasAnthropicUsage = false;
  let anthropicInput = 0;
  let anthropicOutput = 0;
  let anthropicCacheRead = 0;
  let anthropicCacheWrite = 0;
  let anthropicReasoning = 0;

  // 其他协议取最新一帧携带完整累计用量的对象
  let latestUsage: ExtractedUsage | undefined;

  function handleJsonFrame(frame: JsonObject): void {
    switch (protocol) {
      case 'anthropic': {
        const message = asObject(frame.message);
        const frameModel = cleanString(frame.model) ?? cleanString(message?.model);
        if (frameModel) capturedModel = frameModel;

        const eventType = cleanString(frame.type);
        if (eventType === 'message_start') {
          const usage = asObject(message?.usage) ?? asObject(frame.usage);
          const extracted = extractAnthropicUsageObject(usage);
          if (extracted) {
            hasAnthropicUsage = true;
            anthropicInput = extracted.inputTokens;
            anthropicOutput = extracted.outputTokens;
            anthropicCacheRead = extracted.cacheReadTokens;
            anthropicCacheWrite = extracted.cacheWriteTokens;
            anthropicReasoning = extracted.reasoningTokens;
          }
          return;
        }

        if (eventType === 'message_delta') {
          const usage = asObject(frame.usage);
          if (!usage) return;
          const input = pickNumber(usage, 'input_tokens', 'inputTokens');
          const output = pickNumber(usage, 'output_tokens', 'outputTokens');
          const cacheRead = pickNumber(usage, 'cache_read_input_tokens', 'cacheReadInputTokens');
          const cacheWrite = pickNumber(usage, 'cache_creation_input_tokens', 'cacheCreationInputTokens');
          const reasoning = pickNumber(usage, 'reasoning_tokens', 'thinking_tokens', 'reasoningTokens');
          if (
            input === undefined &&
            output === undefined &&
            cacheRead === undefined &&
            cacheWrite === undefined &&
            reasoning === undefined
          ) {
            return;
          }
          hasAnthropicUsage = true;
          if (input !== undefined && (input > 0 || anthropicInput === 0)) anthropicInput = input;
          if (output !== undefined) anthropicOutput = output;
          if (cacheRead !== undefined && (cacheRead > 0 || anthropicCacheRead === 0)) {
            anthropicCacheRead = cacheRead;
          }
          if (cacheWrite !== undefined && (cacheWrite > 0 || anthropicCacheWrite === 0)) {
            anthropicCacheWrite = cacheWrite;
          }
          if (reasoning !== undefined && (reasoning > 0 || anthropicReasoning === 0)) {
            anthropicReasoning = reasoning;
          }
          return;
        }

        // 兜底：若某些兼容网关直接在单帧里携带 usage
        const fallback = extractAnthropicUsageObject(asObject(frame.usage));
        if (fallback) {
          hasAnthropicUsage = true;
          if (fallback.inputTokens > 0 || anthropicInput === 0) anthropicInput = fallback.inputTokens;
          if (fallback.outputTokens > 0 || anthropicOutput === 0) anthropicOutput = fallback.outputTokens;
          if (fallback.cacheReadTokens > 0 || anthropicCacheRead === 0) {
            anthropicCacheRead = fallback.cacheReadTokens;
          }
          if (fallback.cacheWriteTokens > 0 || anthropicCacheWrite === 0) {
            anthropicCacheWrite = fallback.cacheWriteTokens;
          }
          if (fallback.reasoningTokens > 0 || anthropicReasoning === 0) {
            anthropicReasoning = fallback.reasoningTokens;
          }
        }
        return;
      }

      case 'openai-chat': {
        const frameModel = cleanString(frame.model);
        if (frameModel) capturedModel = frameModel;
        const extracted = extractUsageFromJsonResponse('openai-chat', frame);
        if (extracted) {
          latestUsage = {
            ...extracted,
            ...(extracted.model ?? capturedModel ? { model: extracted.model ?? capturedModel } : {}),
          };
        }
        return;
      }

      case 'openai-responses': {
        const response = asObject(frame.response);
        const frameModel = cleanString(response?.model) ?? cleanString(frame.model);
        if (frameModel) capturedModel = frameModel;
        const extracted = extractUsageFromJsonResponse('openai-responses', frame);
        if (extracted) {
          latestUsage = {
            ...extracted,
            ...(extracted.model ?? capturedModel ? { model: extracted.model ?? capturedModel } : {}),
          };
        }
        return;
      }

      case 'gemini': {
        const response = asObject(frame.response);
        const frameModel =
          cleanString(frame.modelVersion) ??
          cleanString(response?.modelVersion) ??
          cleanString(frame.model) ??
          cleanString(response?.model);
        if (frameModel) capturedModel = frameModel;
        const extracted = extractUsageFromJsonResponse('gemini', frame);
        if (extracted) {
          latestUsage = {
            ...extracted,
            ...(extracted.model ?? capturedModel ? { model: extracted.model ?? capturedModel } : {}),
          };
        }
        return;
      }
    }
  }

  function flushEvent(): void {
    if (dataLines.length === 0) return;
    const rawData = dataLines.join('\n').trim();
    dataLines = [];
    if (!rawData || rawData === '[DONE]') return;
    try {
      const parsed: unknown = JSON.parse(rawData);
      const frame = asObject(parsed);
      if (frame) handleJsonFrame(frame);
    } catch {
      // 忽略无法解析的 SSE 帧（如心跳文本或被截断的非 JSON 行）
    }
  }

  function processLine(rawLine: string): void {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') {
      flushEvent();
      return;
    }
    if (line.startsWith(':')) return;
    if (line.startsWith('data:')) {
      const rest = line.slice(5);
      dataLines.push(rest.startsWith(' ') ? rest.slice(1) : rest);
    }
  }

  return {
    pushChunk(text: string): void {
      if (!text) return;
      lineBuffer += text;
      let nlIdx = lineBuffer.indexOf('\n');
      while (nlIdx >= 0) {
        const line = lineBuffer.slice(0, nlIdx);
        lineBuffer = lineBuffer.slice(nlIdx + 1);
        processLine(line);
        nlIdx = lineBuffer.indexOf('\n');
      }
    },

    finish(): ExtractedUsage | undefined {
      if (lineBuffer.length > 0) {
        const remaining = lineBuffer;
        lineBuffer = '';
        processLine(remaining);
      }
      flushEvent();

      if (protocol === 'anthropic') {
        if (!hasAnthropicUsage) return undefined;
        return {
          inputTokens: anthropicInput,
          outputTokens: anthropicOutput,
          cacheReadTokens: anthropicCacheRead,
          cacheWriteTokens: anthropicCacheWrite,
          reasoningTokens: anthropicReasoning,
          ...(capturedModel ? { model: capturedModel } : {}),
        };
      }
      return latestUsage;
    },
  };
}

// ────────────────────────────────────────────────────────────
// 预算配置解析、窗口过滤与多维汇总
// ────────────────────────────────────────────────────────────

/** 解析并校验持久化存储的日/月费用预算告警配置（非正数或非法值视为未设置）。 */
export function parseUsageBudgetConfig(raw: unknown): UsageBudgetConfig {
  const obj = asObject(raw);
  if (!obj) return {};
  const dailyUsd = asPositiveNumber(obj.dailyUsd);
  const monthlyUsd = asPositiveNumber(obj.monthlyUsd);
  return {
    ...(dailyUsd !== undefined ? { dailyUsd: roundUsd(dailyUsd) } : {}),
    ...(monthlyUsd !== undefined ? { monthlyUsd: roundUsd(monthlyUsd) } : {}),
  };
}

function rangeCutoffMs(range: UsageLedgerRange, now: number): number {
  switch (range) {
    case '24h':
      return now - DAY_MS;
    case '7d':
      return now - 7 * DAY_MS;
    case '30d':
      return now - 30 * DAY_MS;
    case 'all':
      return Number.NEGATIVE_INFINITY;
  }
}

function utcDateKey(timestamp: number): string {
  const d = new Date(timestamp);
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function utcMonthKey(timestamp: number): string {
  const d = new Date(timestamp);
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

function projectLabel(projectPath: string): string {
  if (projectPath === 'unknown') return 'unknown';
  const trimmed = projectPath.replace(/[\\/]+$/u, '');
  if (!trimmed) return projectPath;
  const parts = trimmed.split(/[\\/]/u);
  return parts[parts.length - 1] || trimmed;
}

interface MutableBreakdownRow {
  readonly key: string;
  label: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  costUsd: number;
}

function accumulateBreakdown(
  map: Map<string, MutableBreakdownRow>,
  key: string,
  label: string,
  record: UsageLedgerRecord,
): void {
  const existing = map.get(key);
  if (existing) {
    if (existing.label === existing.key && label !== key) {
      existing.label = label;
    }
    existing.requests += 1;
    existing.inputTokens += record.inputTokens;
    existing.outputTokens += record.outputTokens;
    existing.cacheReadTokens += record.cacheReadTokens;
    existing.cacheWriteTokens += record.cacheWriteTokens;
    existing.reasoningTokens += record.reasoningTokens;
    existing.costUsd += record.costUsd;
    return;
  }
  map.set(key, {
    key,
    label,
    requests: 1,
    inputTokens: record.inputTokens,
    outputTokens: record.outputTokens,
    cacheReadTokens: record.cacheReadTokens,
    cacheWriteTokens: record.cacheWriteTokens,
    reasoningTokens: record.reasoningTokens,
    costUsd: record.costUsd,
  });
}

function finalizeBreakdowns(map: Map<string, MutableBreakdownRow>): UsageBreakdownRow[] {
  return [...map.values()]
    .map((row) => ({
      ...row,
      costUsd: roundUsd(row.costUsd),
    }))
    .sort((a, b) => {
      if (b.costUsd !== a.costUsd) return b.costUsd - a.costUsd;
      const tokensA = a.inputTokens + a.outputTokens + a.cacheReadTokens + a.cacheWriteTokens + a.reasoningTokens;
      const tokensB = b.inputTokens + b.outputTokens + b.cacheReadTokens + b.cacheWriteTokens + b.reasoningTokens;
      if (tokensB !== tokensA) return tokensB - tokensA;
      if (b.requests !== a.requests) return b.requests - a.requests;
      return a.key.localeCompare(b.key);
    });
}

interface MutableDailyPoint {
  readonly date: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsd: number;
}

/** 按时间窗口汇总账本记录，输出多维明细、缓存命中率、当日/当月支出与预算告警状态。 */
export function summarizeUsageRecords(
  records: readonly UsageLedgerRecord[],
  opts: { readonly range: UsageLedgerRange; readonly now?: number; readonly budget?: UsageBudgetConfig },
): UsageSummaryView {
  const now = opts.now ?? Date.now();
  const cutoff = rangeCutoffMs(opts.range, now);
  const todayKey = utcDateKey(now);
  const currentMonthKey = utcMonthKey(now);

  let totalRequests = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalCacheWriteTokens = 0;
  let totalReasoningTokens = 0;
  let totalCostUsd = 0;
  let todayCostUsd = 0;
  let monthCostUsd = 0;

  const byModelMap = new Map<string, MutableBreakdownRow>();
  const byBackendMap = new Map<string, MutableBreakdownRow>();
  const byProviderMap = new Map<string, MutableBreakdownRow>();
  const byProjectMap = new Map<string, MutableBreakdownRow>();
  const byDayMap = new Map<string, MutableDailyPoint>();

  for (const record of records) {
    const recDateKey = utcDateKey(record.timestamp);
    if (recDateKey === todayKey) {
      todayCostUsd += record.costUsd;
    }
    if (recDateKey.slice(0, 7) === currentMonthKey) {
      monthCostUsd += record.costUsd;
    }

    if (record.timestamp < cutoff) continue;

    totalRequests += 1;
    totalInputTokens += record.inputTokens;
    totalOutputTokens += record.outputTokens;
    totalCacheReadTokens += record.cacheReadTokens;
    totalCacheWriteTokens += record.cacheWriteTokens;
    totalReasoningTokens += record.reasoningTokens;
    totalCostUsd += record.costUsd;

    const modelKey = cleanString(record.model) ?? 'unknown';
    accumulateBreakdown(byModelMap, modelKey, modelKey, record);

    const backendKey = cleanString(record.backendId) ?? 'unknown';
    accumulateBreakdown(byBackendMap, backendKey, backendKey, record);

    const providerKey = cleanString(record.providerId) ?? cleanString(record.providerName) ?? 'unknown';
    const providerDisplay = cleanString(record.providerName) ?? providerKey;
    accumulateBreakdown(byProviderMap, providerKey, providerDisplay, record);

    const projectKey = cleanString(record.projectPath) ?? 'unknown';
    accumulateBreakdown(byProjectMap, projectKey, projectLabel(projectKey), record);

    const dayPoint = byDayMap.get(recDateKey);
    if (dayPoint) {
      dayPoint.requests += 1;
      dayPoint.inputTokens += record.inputTokens;
      dayPoint.outputTokens += record.outputTokens;
      dayPoint.cacheReadTokens += record.cacheReadTokens;
      dayPoint.costUsd += record.costUsd;
    } else {
      byDayMap.set(recDateKey, {
        date: recDateKey,
        requests: 1,
        inputTokens: record.inputTokens,
        outputTokens: record.outputTokens,
        cacheReadTokens: record.cacheReadTokens,
        costUsd: record.costUsd,
      });
    }
  }

  const cacheDenominator = Math.max(1, totalInputTokens + totalCacheReadTokens + totalCacheWriteTokens);
  const cacheHitRate = roundRate(totalCacheReadTokens / cacheDenominator);

  const roundedTotalCost = roundUsd(totalCostUsd);
  const roundedTodayCost = roundUsd(todayCostUsd);
  const roundedMonthCost = roundUsd(monthCostUsd);

  const normalizedBudget = opts.budget ? parseUsageBudgetConfig(opts.budget) : {};
  const hasBudget = normalizedBudget.dailyUsd !== undefined || normalizedBudget.monthlyUsd !== undefined;

  let budgetAlert: 'daily' | 'monthly' | undefined;
  if (normalizedBudget.dailyUsd !== undefined && roundedTodayCost >= normalizedBudget.dailyUsd) {
    budgetAlert = 'daily';
  } else if (normalizedBudget.monthlyUsd !== undefined && roundedMonthCost >= normalizedBudget.monthlyUsd) {
    budgetAlert = 'monthly';
  }

  const byDay: UsageDailyPoint[] = [...byDayMap.values()]
    .map((point) => ({
      ...point,
      costUsd: roundUsd(point.costUsd),
    }))
    .sort((a, b) => a.date.localeCompare(b.date));

  return {
    range: opts.range,
    generatedAt: now,
    totalRequests,
    totalInputTokens,
    totalOutputTokens,
    totalCacheReadTokens,
    totalCacheWriteTokens,
    totalReasoningTokens,
    cacheHitRate,
    totalCostUsd: roundedTotalCost,
    todayCostUsd: roundedTodayCost,
    monthCostUsd: roundedMonthCost,
    ...(hasBudget ? { budget: normalizedBudget } : {}),
    ...(budgetAlert ? { budgetAlert } : {}),
    byModel: finalizeBreakdowns(byModelMap),
    byBackend: finalizeBreakdowns(byBackendMap),
    byProvider: finalizeBreakdowns(byProviderMap),
    byProject: finalizeBreakdowns(byProjectMap),
    byDay,
  };
}

// ────────────────────────────────────────────────────────────
// RFC-4180 CSV 导出（含电子表格公式注入防护）
// ────────────────────────────────────────────────────────────

const CSV_HEADERS = [
  'timestamp',
  'iso_time',
  'source',
  'backend_id',
  'provider_id',
  'provider_name',
  'project_path',
  'session_id',
  'model',
  'input_tokens',
  'output_tokens',
  'cache_read_tokens',
  'cache_write_tokens',
  'reasoning_tokens',
  'cost_usd',
  'duration_ms',
  'status',
  'failover_count',
  'masked_count',
] as const;

const FORMULA_PREFIX = /^[=+\-@\t\r]/u;

function escapeCsvCell(value: string | number | undefined, neutralizeFormula = true): string {
  if (value === undefined) return '';
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : '';
  }
  const safe = neutralizeFormula && FORMULA_PREFIX.test(value) ? `'${value}` : value;
  if (/[",\r\n]/u.test(safe)) {
    return `"${safe.replace(/"/gu, '""')}"`;
  }
  return safe;
}

/** 将指定时间范围内的账本记录导出为 RFC-4180 CSV 文本（按时间正序排列）。 */
export function formatUsageCsv(
  records: readonly UsageLedgerRecord[],
  opts: { readonly range: UsageLedgerRange; readonly now?: number },
): { readonly csv: string; readonly count: number } {
  const now = opts.now ?? Date.now();
  const cutoff = rangeCutoffMs(opts.range, now);
  const filtered = records
    .filter((record) => record.timestamp >= cutoff)
    .sort((a, b) => a.timestamp - b.timestamp);

  const lines: string[] = [CSV_HEADERS.join(',')];
  for (const r of filtered) {
    const row = [
      escapeCsvCell(r.timestamp, false),
      escapeCsvCell(new Date(r.timestamp).toISOString(), false),
      escapeCsvCell(r.source, false),
      escapeCsvCell(r.backendId),
      escapeCsvCell(r.providerId),
      escapeCsvCell(r.providerName),
      escapeCsvCell(r.projectPath),
      escapeCsvCell(r.sessionId),
      escapeCsvCell(r.model),
      escapeCsvCell(r.inputTokens, false),
      escapeCsvCell(r.outputTokens, false),
      escapeCsvCell(r.cacheReadTokens, false),
      escapeCsvCell(r.cacheWriteTokens, false),
      escapeCsvCell(r.reasoningTokens, false),
      escapeCsvCell(roundUsd(r.costUsd), false),
      escapeCsvCell(r.durationMs, false),
      escapeCsvCell(r.status, false),
      escapeCsvCell(r.failoverCount, false),
      escapeCsvCell(r.maskedCount, false),
    ];
    lines.push(row.join(','));
  }

  return {
    csv: lines.join('\n'),
    count: filtered.length,
  };
}

// ────────────────────────────────────────────────────────────
// 持久化账本存储（append-only JSONL）
// ────────────────────────────────────────────────────────────

function parseLedgerRecord(raw: unknown): UsageLedgerRecord | undefined {
  const obj = asObject(raw);
  if (!obj) return undefined;

  const id = cleanString(obj.id);
  const timestamp = asNonNegativeNumber(obj.timestamp);
  const source = obj.source === 'gateway' || obj.source === 'turn' ? obj.source : undefined;
  const model = typeof obj.model === 'string' ? obj.model.trim() : undefined;
  const inputTokens = asNonNegativeNumber(obj.inputTokens);
  const outputTokens = asNonNegativeNumber(obj.outputTokens);

  if (!id || timestamp === undefined || !source || model === undefined || inputTokens === undefined || outputTokens === undefined) {
    return undefined;
  }

  const cacheReadTokens = asNonNegativeNumber(obj.cacheReadTokens) ?? 0;
  const cacheWriteTokens = asNonNegativeNumber(obj.cacheWriteTokens) ?? 0;
  const reasoningTokens = asNonNegativeNumber(obj.reasoningTokens) ?? 0;
  const rawCost = asNonNegativeNumber(obj.costUsd);
  const costUsd =
    rawCost !== undefined
      ? roundUsd(rawCost)
      : estimateUsageCostUsd(model, {
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          reasoningTokens,
        });

  const dedupeKey = cleanString(obj.dedupeKey);
  const backendId = cleanString(obj.backendId);
  const providerId = cleanString(obj.providerId);
  const providerName = cleanString(obj.providerName);
  const projectPath = cleanString(obj.projectPath);
  const sessionId = cleanString(obj.sessionId);
  const durationMs = asNonNegativeNumber(obj.durationMs);
  const status = asNonNegativeNumber(obj.status);
  const failoverCount = asNonNegativeNumber(obj.failoverCount);
  const maskedCount = asNonNegativeNumber(obj.maskedCount);

  return {
    id,
    timestamp,
    source,
    ...(dedupeKey ? { dedupeKey } : {}),
    ...(backendId ? { backendId } : {}),
    ...(providerId ? { providerId } : {}),
    ...(providerName ? { providerName } : {}),
    ...(projectPath ? { projectPath } : {}),
    ...(sessionId ? { sessionId } : {}),
    model: model || 'unknown',
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    costUsd,
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(failoverCount !== undefined ? { failoverCount } : {}),
    ...(maskedCount !== undefined ? { maskedCount } : {}),
  };
}

function normalizeAppendInput(input: UsageLedgerAppendInput): UsageLedgerRecord {
  const id = cleanString(input.id) ?? randomUUID();
  const timestamp = asNonNegativeNumber(input.timestamp) ?? Date.now();
  const model = cleanString(input.model) ?? 'unknown';
  const inputTokens = asNonNegativeNumber(input.inputTokens) ?? 0;
  const outputTokens = asNonNegativeNumber(input.outputTokens) ?? 0;
  const cacheReadTokens = asNonNegativeNumber(input.cacheReadTokens) ?? 0;
  const cacheWriteTokens = asNonNegativeNumber(input.cacheWriteTokens) ?? 0;
  const reasoningTokens = asNonNegativeNumber(input.reasoningTokens) ?? 0;

  const explicitCost = asNonNegativeNumber(input.costUsd);
  const costUsd =
    explicitCost !== undefined
      ? roundUsd(explicitCost)
      : estimateUsageCostUsd(model, {
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          reasoningTokens,
        });

  const dedupeKey = cleanString(input.dedupeKey);
  const backendId = cleanString(input.backendId);
  const providerId = cleanString(input.providerId);
  const providerName = cleanString(input.providerName);
  const projectPath = cleanString(input.projectPath);
  const sessionId = cleanString(input.sessionId);
  const durationMs = asNonNegativeNumber(input.durationMs);
  const status = asNonNegativeNumber(input.status);
  const failoverCount = asNonNegativeNumber(input.failoverCount);
  const maskedCount = asNonNegativeNumber(input.maskedCount);

  return {
    id,
    timestamp,
    source: input.source,
    ...(dedupeKey ? { dedupeKey } : {}),
    ...(backendId ? { backendId } : {}),
    ...(providerId ? { providerId } : {}),
    ...(providerName ? { providerName } : {}),
    ...(projectPath ? { projectPath } : {}),
    ...(sessionId ? { sessionId } : {}),
    model,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    costUsd,
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(failoverCount !== undefined ? { failoverCount } : {}),
    ...(maskedCount !== undefined ? { maskedCount } : {}),
  };
}

/** 本地持久化用量账本存储（append-only JSONL，带串行写队列、内存缓存、汇总缓存与去重环）。 */
export class UsageLedgerStore {
  readonly filePath: string;
  private cache: UsageLedgerRecord[] | undefined;
  private loading: Promise<UsageLedgerRecord[]> | undefined;
  private writeChain: Promise<void> = Promise.resolve();
  private readonly recentDedupe = new Map<string, UsageLedgerRecord>();
  private ledgerVersion = 0;
  private readonly summaryCache = new Map<
    string,
    {
      readonly version: number;
      readonly dayKey: string;
      readonly cachedAt: number;
      readonly summary: UsageSummaryView;
    }
  >();

  constructor(storageRoot: string) {
    this.filePath = join(storageRoot, LEDGER_FILE_NAME);
  }

  private rememberDedupe(record: UsageLedgerRecord): void {
    if (!record.dedupeKey) return;
    if (this.recentDedupe.has(record.dedupeKey)) {
      this.recentDedupe.delete(record.dedupeKey);
    }
    this.recentDedupe.set(record.dedupeKey, record);
    while (this.recentDedupe.size > MAX_DEDUPE_RING) {
      const oldest = this.recentDedupe.keys().next().value;
      if (oldest === undefined) break;
      this.recentDedupe.delete(oldest);
    }
  }

  private async ensureLoaded(): Promise<UsageLedgerRecord[]> {
    if (this.cache) return this.cache;
    if (!this.loading) {
      this.loading = this.loadFromDisk();
    }
    try {
      return await this.loading;
    } finally {
      this.loading = undefined;
    }
  }

  private async loadFromDisk(): Promise<UsageLedgerRecord[]> {
    let rawText = '';
    try {
      rawText = await readFile(this.filePath, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') {
        this.cache = [];
        return this.cache;
      }
      throw err;
    }

    const records: UsageLedgerRecord[] = [];
    for (const rawLine of rawText.split(/\r?\n/u)) {
      const line = rawLine.trim();
      if (!line) continue;
      try {
        const parsed: unknown = JSON.parse(line);
        const record = parseLedgerRecord(parsed);
        if (!record) continue;
        records.push(record);
        this.rememberDedupe(record);
      } catch {
        // 容错跳过被截断或损坏的 JSONL 行
      }
    }

    this.cache = records;
    return this.cache;
  }

  private enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
    const result = this.writeChain.then(task);
    this.writeChain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /** 追加一条用量记录（自动按 dedupeKey 去重、缺省自动估算费用并串行安全落盘）。 */
  append(input: UsageLedgerAppendInput): Promise<UsageLedgerRecord> {
    return this.enqueueWrite(async () => {
      const records = await this.ensureLoaded();
      const dedupeKey = cleanString(input.dedupeKey);
      if (dedupeKey) {
        const existing = this.recentDedupe.get(dedupeKey);
        if (existing) return existing;
      }

      const record = normalizeAppendInput(input);
      await mkdir(dirname(this.filePath), { recursive: true });
      await appendFile(this.filePath, `${JSON.stringify(record)}\n`, 'utf8');
      records.push(record);
      this.rememberDedupe(record);
      this.ledgerVersion += 1;
      this.summaryCache.clear();
      return record;
    });
  }

  /** 读取全部有效记录（首次从磁盘加载并跳过损坏行，后续命中内存缓存）。 */
  async readAll(): Promise<UsageLedgerRecord[]> {
    await this.writeChain;
    const records = await this.ensureLoaded();
    return [...records];
  }

  /** 生成指定时间窗口的汇总快照（含日/月支出、预算告警与各维度明细）；带版本与日期桶缓存避免重复全量扫描。 */
  async summarize(
    range: UsageLedgerRange,
    budget?: UsageBudgetConfig,
    now?: number,
  ): Promise<UsageSummaryView> {
    await this.writeChain;
    const records = await this.ensureLoaded();
    const effectiveNow = now ?? Date.now();
    const dayKey = utcDateKey(effectiveNow);
    const budgetKey = budget ? `${budget.dailyUsd ?? ''}:${budget.monthlyUsd ?? ''}` : '';
    const cacheable = now === undefined;
    const cacheKey = `${range}\0${dayKey}\0${budgetKey}`;
    if (cacheable) {
      const hit = this.summaryCache.get(cacheKey);
      if (
        hit &&
        hit.version === this.ledgerVersion &&
        hit.dayKey === dayKey &&
        (range === 'all' || effectiveNow - hit.cachedAt < 5_000)
      ) {
        return hit.summary;
      }
    }
    const summary = summarizeUsageRecords(records, {
      range,
      ...(budget ? { budget } : {}),
      now: effectiveNow,
    });
    if (cacheable) {
      this.summaryCache.set(cacheKey, {
        version: this.ledgerVersion,
        dayKey,
        cachedAt: effectiveNow,
        summary,
      });
    }
    return summary;
  }

  /** 导出指定时间窗口的 CSV 文本与记录条数。 */
  async exportCsv(
    range: UsageLedgerRange,
    now?: number,
  ): Promise<{ readonly csv: string; readonly count: number }> {
    await this.writeChain;
    const records = await this.ensureLoaded();
    return formatUsageCsv(records, {
      range,
      ...(now !== undefined ? { now } : {}),
    });
  }

  /** 清空持久化账本与内存缓存。 */
  clear(): Promise<void> {
    return this.enqueueWrite(async () => {
      await rm(this.filePath, { force: true });
      this.cache = [];
      this.loading = undefined;
      this.recentDedupe.clear();
      this.ledgerVersion += 1;
      this.summaryCache.clear();
    });
  }
}
