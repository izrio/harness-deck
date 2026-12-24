/**
 * 内置编程代理常用模型单价注册表与费用估算（USD / 1,000,000 tokens）。
 * 纯函数，无网络依赖，用于本地持久化用量账本（usage.jsonl）在缺少上游权威账单时的成本估算。
 */

/** 单个模型各 token 维度的单价（美元 / 百万 token）。 */
export interface ModelPriceRates {
  readonly inputPerM: number;
  readonly outputPerM: number;
  readonly cacheReadPerM?: number;
  readonly cacheWritePerM?: number;
  readonly reasoningPerM?: number;
}

/** 费用估算所需的各维度 token 用量（均视为非重叠可计费桶）。 */
export interface ModelUsageTokens {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly reasoningTokens?: number;
}

interface PricingRule {
  readonly patterns: readonly string[];
  readonly rates: ModelPriceRates;
}

const TOKENS_PER_MILLION = 1_000_000;

/**
 * 常见编程代理模型内置价格表。
 * 顺序敏感：更具体的型号（如 `gpt-4.1-mini`、`gpt-4o-mini`、`glm-4.5-air`）排在同系列短前缀之前。
 */
const MODEL_PRICING_RULES: readonly PricingRule[] = [
  // ── Anthropic Claude ───────────────────────────────────────
  {
    patterns: ['claude-opus-4', 'claude-4-opus'],
    rates: { inputPerM: 15, outputPerM: 75, cacheReadPerM: 1.5, cacheWritePerM: 18.75 },
  },
  {
    patterns: [
      'claude-sonnet-4',
      'claude-4-sonnet',
      'claude-3-7-sonnet',
      'claude-3.7-sonnet',
      'claude-3-5-sonnet',
      'claude-3.5-sonnet',
    ],
    rates: { inputPerM: 3, outputPerM: 15, cacheReadPerM: 0.3, cacheWritePerM: 3.75 },
  },
  {
    patterns: ['claude-haiku-4', 'claude-4-haiku', 'claude-3-5-haiku', 'claude-3.5-haiku'],
    rates: { inputPerM: 0.8, outputPerM: 4, cacheReadPerM: 0.08, cacheWritePerM: 1.0 },
  },

  // ── OpenAI ─────────────────────────────────────────────────
  {
    patterns: ['gpt-5-codex', 'gpt-5'],
    rates: { inputPerM: 1.25, outputPerM: 10, cacheReadPerM: 0.125 },
  },
  {
    patterns: ['gpt-4.1-mini'],
    rates: { inputPerM: 0.4, outputPerM: 1.6, cacheReadPerM: 0.1 },
  },
  {
    patterns: ['gpt-4.1'],
    rates: { inputPerM: 2, outputPerM: 8, cacheReadPerM: 0.5 },
  },
  {
    patterns: ['gpt-4o-mini'],
    rates: { inputPerM: 0.15, outputPerM: 0.6 },
  },
  {
    patterns: ['gpt-4o'],
    rates: { inputPerM: 2.5, outputPerM: 10, cacheReadPerM: 1.25 },
  },
  {
    patterns: ['o4-mini'],
    rates: { inputPerM: 1.1, outputPerM: 4.4, cacheReadPerM: 0.275 },
  },
  {
    patterns: ['o3'],
    rates: { inputPerM: 2, outputPerM: 8, cacheReadPerM: 0.5 },
  },
  {
    patterns: ['codex-mini'],
    rates: { inputPerM: 1.5, outputPerM: 6 },
  },

  // ── DeepSeek ───────────────────────────────────────────────
  {
    patterns: ['deepseek-chat', 'deepseek-v3'],
    rates: { inputPerM: 0.27, outputPerM: 1.1, cacheReadPerM: 0.07 },
  },
  {
    patterns: ['deepseek-reasoner', 'deepseek-r1'],
    rates: { inputPerM: 0.55, outputPerM: 2.19, cacheReadPerM: 0.14 },
  },

  // ── Google Gemini ──────────────────────────────────────────
  {
    patterns: ['gemini-2.5-pro', 'gemini-3'],
    rates: { inputPerM: 1.25, outputPerM: 10, cacheReadPerM: 0.31 },
  },
  {
    patterns: ['gemini-2.5-flash', 'gemini-2.0-flash'],
    rates: { inputPerM: 0.15, outputPerM: 0.6, cacheReadPerM: 0.0375 },
  },

  // ── China Coding Plans ─────────────────────────────────────
  {
    patterns: ['glm-4.5-air'],
    rates: { inputPerM: 0.14, outputPerM: 0.5 },
  },
  {
    patterns: ['glm-5', 'glm-4.7'],
    rates: { inputPerM: 0.5, outputPerM: 2.0 },
  },
  {
    patterns: ['qwen3-coder'],
    rates: { inputPerM: 0.3, outputPerM: 1.2 },
  },
  {
    patterns: ['qwen3-max'],
    rates: { inputPerM: 1.0, outputPerM: 4.0 },
  },
  {
    patterns: ['kimi-k2.5', 'k3.1-pro'],
    rates: { inputPerM: 0.6, outputPerM: 2.5, cacheReadPerM: 0.15 },
  },
  {
    patterns: ['minimax-m2.5'],
    rates: { inputPerM: 0.3, outputPerM: 1.2 },
  },
  {
    patterns: ['doubao-seed'],
    rates: { inputPerM: 0.4, outputPerM: 1.6 },
  },
];

const BOUNDARY_CHARS = new Set(['-', '_', '.', ':', '@', '/']);
const DOT_VENDOR_PREFIX =
  /^(?:(?:us|eu|ap|global)\.)?(?:anthropic|openai|google|deepseek|zhipu|moonshot|alibaba|qwen|minimax|volcengine|bytedance)\./u;

/** 归一化模型 ID：转小写、剥离上下文后缀（如 `[1m]`）以及厂商前缀（如 `anthropic/`、`openai/`、`us.anthropic.`）。 */
export function normalizeModelId(modelId: string | undefined): string {
  if (typeof modelId !== 'string') return '';
  let normalized = modelId.trim().toLowerCase();
  if (!normalized) return '';
  // 剥离 Halo 上下文窗口后缀，例如 `claude-sonnet-4[1m]`
  normalized = normalized.replace(/\[[^\]]+\]$/u, '').trim();
  // 剥离 `vendor/model`、`openrouter/anthropic/model`、`models/gemini-...` 形式的前缀
  const lastSlash = normalized.lastIndexOf('/');
  if (lastSlash >= 0 && lastSlash < normalized.length - 1) {
    normalized = normalized.slice(lastSlash + 1);
  }
  // 剥离 Bedrock / 区域前缀，例如 `us.anthropic.claude-sonnet-4-20250514-v1:0`
  normalized = normalized.replace(DOT_VENDOR_PREFIX, '');
  return normalized.trim();
}

function matchesPrefixBoundary(model: string, pattern: string): boolean {
  if (model === pattern) return true;
  if (!model.startsWith(pattern)) return false;
  const nextChar = model[pattern.length];
  return nextChar !== undefined && BOUNDARY_CHARS.has(nextChar);
}

function matchesSubstringBoundary(model: string, pattern: string): boolean {
  let startIndex = 0;
  while (startIndex <= model.length - pattern.length) {
    const idx = model.indexOf(pattern, startIndex);
    if (idx < 0) return false;
    const before = idx === 0 ? undefined : model[idx - 1];
    const after = idx + pattern.length === model.length ? undefined : model[idx + pattern.length];
    const leftOk = before === undefined || BOUNDARY_CHARS.has(before);
    const rightOk = after === undefined || BOUNDARY_CHARS.has(after);
    if (leftOk && rightOk) return true;
    startIndex = idx + 1;
  }
  return false;
}

/** 根据模型 ID 查找内置价格；未命中返回 `undefined`。 */
export function lookupModelPricing(modelId: string | undefined): ModelPriceRates | undefined {
  const normalized = normalizeModelId(modelId);
  if (!normalized) return undefined;

  for (const rule of MODEL_PRICING_RULES) {
    if (rule.patterns.some((pattern) => matchesPrefixBoundary(normalized, pattern))) {
      return rule.rates;
    }
  }

  for (const rule of MODEL_PRICING_RULES) {
    if (rule.patterns.some((pattern) => matchesSubstringBoundary(normalized, pattern))) {
      return rule.rates;
    }
  }

  return undefined;
}

function nonNegativeTokens(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return value;
}

/** 按内置价格表估算单次调用费用（美元，保留 6 位小数，支持可选自定义计费倍率）；未知模型或用量为 0 时返回 0。 */
export function estimateUsageCostUsd(
  modelId: string | undefined,
  usage: ModelUsageTokens,
  priceRate?: number,
): number {
  const effectiveRate =
    typeof priceRate === 'number' && Number.isFinite(priceRate) && priceRate >= 0 ? priceRate : 1;
  if (effectiveRate === 0) return 0;

  const rates = lookupModelPricing(modelId);
  if (!rates) return 0;

  const inputTokens = nonNegativeTokens(usage.inputTokens);
  const outputTokens = nonNegativeTokens(usage.outputTokens);
  const cacheReadTokens = nonNegativeTokens(usage.cacheReadTokens);
  const cacheWriteTokens = nonNegativeTokens(usage.cacheWriteTokens);
  const reasoningTokens = nonNegativeTokens(usage.reasoningTokens);

  if (
    inputTokens === 0 &&
    outputTokens === 0 &&
    cacheReadTokens === 0 &&
    cacheWriteTokens === 0 &&
    reasoningTokens === 0
  ) {
    return 0;
  }

  const cacheReadRate = rates.cacheReadPerM ?? rates.inputPerM;
  const cacheWriteRate = rates.cacheWritePerM ?? rates.inputPerM;
  const reasoningRate = rates.reasoningPerM ?? rates.outputPerM;

  const rawUsd =
    (inputTokens * rates.inputPerM +
      outputTokens * rates.outputPerM +
      cacheReadTokens * cacheReadRate +
      cacheWriteTokens * cacheWriteRate +
      reasoningTokens * reasoningRate) /
    TOKENS_PER_MILLION;

  const rounded = Number((rawUsd * effectiveRate).toFixed(6));
  return rounded === 0 ? 0 : rounded;
}
