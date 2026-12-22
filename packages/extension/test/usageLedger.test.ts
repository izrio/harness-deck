import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { estimateUsageCostUsd, lookupModelPricing, normalizeModelId } from '../src/providers/modelPricing.ts';
import {
  USAGE_BUDGET_STORAGE_KEY,
  UsageLedgerStore,
  createSseUsageAccumulator,
  extractUsageFromJsonResponse,
  formatUsageCsv,
  parseUsageBudgetConfig,
  summarizeUsageRecords,
  type UsageLedgerRecord,
} from '../src/providers/usageLedger.ts';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'hd-usage-ledger-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** 将完整 SSE 字符串按固定小步长切分，模拟任意 TCP/chunk 边界拆分。 */
function pushInChunks(acc: ReturnType<typeof createSseUsageAccumulator>, sse: string, step: number): void {
  for (let i = 0; i < sse.length; i += step) {
    acc.pushChunk(sse.slice(i, i + step));
  }
}

describe('modelPricing 内置模型价格表与费用估算', () => {
  it('覆盖主流编程代理模型并正确剥离厂商前缀、日期版本与上下文后缀', () => {
    expect(normalizeModelId('anthropic/claude-opus-4-20250514[1m]')).toBe('claude-opus-4-20250514');
    expect(normalizeModelId('us.anthropic.claude-sonnet-4-20250514-v1:0')).toBe('claude-sonnet-4-20250514-v1:0');

    // Anthropic
    expect(lookupModelPricing('anthropic/claude-opus-4-20250514')).toEqual({
      inputPerM: 15,
      outputPerM: 75,
      cacheReadPerM: 1.5,
      cacheWritePerM: 18.75,
    });
    expect(lookupModelPricing('claude-sonnet-4[1m]')).toEqual({
      inputPerM: 3,
      outputPerM: 15,
      cacheReadPerM: 0.3,
      cacheWritePerM: 3.75,
    });
    expect(lookupModelPricing('claude-3-7-sonnet-20250219')).toEqual(lookupModelPricing('claude-3-5-sonnet-20241022'));
    expect(lookupModelPricing('claude-haiku-4-5-20251001')).toEqual({
      inputPerM: 0.8,
      outputPerM: 4,
      cacheReadPerM: 0.08,
      cacheWritePerM: 1.0,
    });

    // OpenAI（确认 mini 变体不被同系列主型号吞掉，且 o3 不误伤含 o3 子串的任意名称）
    expect(lookupModelPricing('openai/gpt-5-codex')).toEqual({
      inputPerM: 1.25,
      outputPerM: 10,
      cacheReadPerM: 0.125,
    });
    expect(lookupModelPricing('gpt-4.1-mini-2025-04-14')).toEqual({
      inputPerM: 0.4,
      outputPerM: 1.6,
      cacheReadPerM: 0.1,
    });
    expect(lookupModelPricing('openai/gpt-4.1')).toEqual({
      inputPerM: 2,
      outputPerM: 8,
      cacheReadPerM: 0.5,
    });
    expect(lookupModelPricing('gpt-4o-mini-2024-07-18')).toEqual({
      inputPerM: 0.15,
      outputPerM: 0.6,
    });
    expect(lookupModelPricing('gpt-4o-2024-11-20')).toEqual({
      inputPerM: 2.5,
      outputPerM: 10,
      cacheReadPerM: 1.25,
    });
    expect(lookupModelPricing('openai/o3-2025-04-16')).toEqual({
      inputPerM: 2,
      outputPerM: 8,
      cacheReadPerM: 0.5,
    });
    expect(lookupModelPricing('o4-mini-2025-04-16')).toEqual({
      inputPerM: 1.1,
      outputPerM: 4.4,
      cacheReadPerM: 0.275,
    });
    expect(lookupModelPricing('codex-mini-latest')).toEqual({
      inputPerM: 1.5,
      outputPerM: 6,
    });
    expect(lookupModelPricing('custom-pro3-internal')).toBeUndefined();

    // DeepSeek & Gemini
    expect(lookupModelPricing('deepseek/deepseek-v3.2')).toEqual({
      inputPerM: 0.27,
      outputPerM: 1.1,
      cacheReadPerM: 0.07,
    });
    expect(lookupModelPricing('deepseek/deepseek-reasoner')).toEqual({
      inputPerM: 0.55,
      outputPerM: 2.19,
      cacheReadPerM: 0.14,
    });
    expect(lookupModelPricing('google/gemini-2.5-pro-preview')).toEqual({
      inputPerM: 1.25,
      outputPerM: 10,
      cacheReadPerM: 0.31,
    });
    expect(lookupModelPricing('models/gemini-2.5-flash')).toEqual({
      inputPerM: 0.15,
      outputPerM: 0.6,
      cacheReadPerM: 0.0375,
    });

    // China Coding Plans
    expect(lookupModelPricing('glm-5')).toEqual({ inputPerM: 0.5, outputPerM: 2.0 });
    expect(lookupModelPricing('glm-4.7')).toEqual({ inputPerM: 0.5, outputPerM: 2.0 });
    expect(lookupModelPricing('glm-4.5-air')).toEqual({ inputPerM: 0.14, outputPerM: 0.5 });
    expect(lookupModelPricing('qwen3-coder-plus')).toEqual({ inputPerM: 0.3, outputPerM: 1.2 });
    expect(lookupModelPricing('qwen3-max')).toEqual({ inputPerM: 1.0, outputPerM: 4.0 });
    expect(lookupModelPricing('k3.1-pro-highspeed')).toEqual({ inputPerM: 0.6, outputPerM: 2.5, cacheReadPerM: 0.15 });
    expect(lookupModelPricing('MiniMax-M2.5-highspeed')).toEqual({ inputPerM: 0.3, outputPerM: 1.2 });
    expect(lookupModelPricing('doubao-seed-2.0-code')).toEqual({ inputPerM: 0.4, outputPerM: 1.6 });

    expect(lookupModelPricing(undefined)).toBeUndefined();
    expect(lookupModelPricing('')).toBeUndefined();
    expect(lookupModelPricing('unknown-local-llm')).toBeUndefined();
  });

  it('按 5 维 token（含缓存读/写与推理 token）精确计算费用并保留 6 位小数', () => {
    // Claude Sonnet 4: $3 input / $15 output / $0.3 cacheRead / $3.75 cacheWrite / $15 reasoning
    const claudeCost = estimateUsageCostUsd('anthropic/claude-sonnet-4-20250514', {
      inputTokens: 100_000, // 0.30
      outputTokens: 20_000, // 0.30
      cacheReadTokens: 500_000, // 0.15
      cacheWriteTokens: 40_000, // 0.15
      reasoningTokens: 10_000, // 0.15
    });
    expect(claudeCost).toBe(1.05);

    // OpenAI o3: $2 input / $8 output / $0.5 cacheRead / $8 reasoning
    const o3Cost = estimateUsageCostUsd('o3', {
      inputTokens: 50_000, // 0.10
      outputTokens: 25_000, // 0.20
      cacheReadTokens: 200_000, // 0.10
      reasoningTokens: 75_000, // 0.60
    });
    expect(o3Cost).toBe(1);

    // 未知模型或全 0 用量 / 非法负数返回 0
    expect(estimateUsageCostUsd('nonexistent-model', { inputTokens: 1_000_000 })).toBe(0);
    expect(estimateUsageCostUsd(undefined, { inputTokens: 1_000_000 })).toBe(0);
    expect(estimateUsageCostUsd('claude-opus-4', {})).toBe(0);
    expect(estimateUsageCostUsd('claude-opus-4', { inputTokens: -100, outputTokens: Number.NaN })).toBe(0);
  });
});

describe('多协议 JSON 与流式 SSE 用量提取', () => {
  it('从 4 种协议的非流式 JSON 响应中提取统一 5 维 token', () => {
    expect(
      extractUsageFromJsonResponse('anthropic', {
        model: 'claude-sonnet-4-20250514',
        usage: {
          input_tokens: 1_200,
          output_tokens: 350,
          cache_read_input_tokens: 4_800,
          cache_creation_input_tokens: 600,
        },
      }),
    ).toEqual({
      model: 'claude-sonnet-4-20250514',
      inputTokens: 1_200,
      outputTokens: 350,
      cacheReadTokens: 4_800,
      cacheWriteTokens: 600,
      reasoningTokens: 0,
    });

    expect(
      extractUsageFromJsonResponse('openai-chat', {
        model: 'gpt-4.1',
        usage: {
          prompt_tokens: 1_000,
          completion_tokens: 500,
          prompt_tokens_details: { cached_tokens: 600 },
          completion_tokens_details: { reasoning_tokens: 150 },
        },
      }),
    ).toEqual({
      model: 'gpt-4.1',
      inputTokens: 400,
      outputTokens: 350,
      cacheReadTokens: 600,
      cacheWriteTokens: 0,
      reasoningTokens: 150,
    });

    // DeepSeek prompt_cache_hit_tokens / prompt_cache_miss_tokens 兼容
    expect(
      extractUsageFromJsonResponse('openai-chat', {
        model: 'deepseek-chat',
        usage: {
          prompt_tokens: 1_000,
          completion_tokens: 200,
          prompt_cache_hit_tokens: 750,
          prompt_cache_miss_tokens: 250,
        },
      }),
    ).toEqual({
      model: 'deepseek-chat',
      inputTokens: 250,
      outputTokens: 200,
      cacheReadTokens: 750,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
    });

    expect(
      extractUsageFromJsonResponse('openai-responses', {
        type: 'response.completed',
        response: {
          model: 'gpt-5-codex',
          usage: {
            input_tokens: 2_000,
            output_tokens: 900,
            input_tokens_details: { cached_tokens: 1_500 },
            output_tokens_details: { reasoning_tokens: 400 },
          },
        },
      }),
    ).toEqual({
      model: 'gpt-5-codex',
      inputTokens: 500,
      outputTokens: 500,
      cacheReadTokens: 1_500,
      cacheWriteTokens: 0,
      reasoningTokens: 400,
    });

    expect(
      extractUsageFromJsonResponse('gemini', {
        modelVersion: 'gemini-2.5-pro',
        usageMetadata: {
          promptTokenCount: 1_200,
          cachedContentTokenCount: 800,
          candidatesTokenCount: 350,
          thoughtsTokenCount: 150,
        },
      }),
    ).toEqual({
      model: 'gemini-2.5-pro',
      inputTokens: 400,
      outputTokens: 350,
      cacheReadTokens: 800,
      cacheWriteTokens: 0,
      reasoningTokens: 150,
    });

    expect(extractUsageFromJsonResponse('anthropic', null)).toBeUndefined();
    expect(extractUsageFromJsonResponse('openai-chat', { choices: [] })).toBeUndefined();
  });

  it('在任意分片边界下正确解析并合并 4 种协议的 SSE 流式用量', () => {
    // 1. Anthropic: message_start + message_delta 合并（含 CRLF 分片）
    const anthropicAcc = createSseUsageAccumulator('anthropic');
    const anthropicSse = [
      ': ping comment',
      'event: message_start',
      'data: {"type":"message_start","message":{"id":"msg_1","model":"claude-opus-4-20250514","usage":{"input_tokens":1500,"cache_read_input_tokens":3000,"cache_creation_input_tokens":500,"output_tokens":1}}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}',
      '',
      'event: message_delta',
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":420}}',
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
      '',
    ].join('\r\n');
    pushInChunks(anthropicAcc, anthropicSse, 7);
    expect(anthropicAcc.finish()).toEqual({
      model: 'claude-opus-4-20250514',
      inputTokens: 1_500,
      outputTokens: 420,
      cacheReadTokens: 3_000,
      cacheWriteTokens: 500,
      reasoningTokens: 0,
    });

    // 2. OpenAI Chat: 早期分片带 model，末尾分片带完整 usage，后跟 [DONE]
    const chatAcc = createSseUsageAccumulator('openai-chat');
    const chatSse = [
      'data: {"id":"c1","model":"gpt-4.1","choices":[{"delta":{"content":"ok"}}],"usage":null}',
      '',
      'data: {"id":"c1","choices":[],"usage":{"prompt_tokens":900,"completion_tokens":300,"prompt_tokens_details":{"cached_tokens":500},"completion_tokens_details":{"reasoning_tokens":100}}}',
      '',
      'data: [DONE]',
      '',
    ].join('\n');
    pushInChunks(chatAcc, chatSse, 11);
    expect(chatAcc.finish()).toEqual({
      model: 'gpt-4.1',
      inputTokens: 400,
      outputTokens: 200,
      cacheReadTokens: 500,
      cacheWriteTokens: 0,
      reasoningTokens: 100,
    });

    // 3. OpenAI Responses: response.created + response.completed（故意省略结尾空行测试 finish flush）
    const responsesAcc = createSseUsageAccumulator('openai-responses');
    const responsesSse = [
      'event: response.created',
      'data: {"type":"response.created","response":{"id":"r1","model":"gpt-5-codex"}}',
      '',
      'event: response.completed',
      'data: {"type":"response.completed","response":{"id":"r1","usage":{"input_tokens":1600,"output_tokens":700,"input_tokens_details":{"cached_tokens":1000},"output_tokens_details":{"reasoning_tokens":250}}}}',
    ].join('\n');
    pushInChunks(responsesAcc, responsesSse, 9);
    expect(responsesAcc.finish()).toEqual({
      model: 'gpt-5-codex',
      inputTokens: 600,
      outputTokens: 450,
      cacheReadTokens: 1_000,
      cacheWriteTokens: 0,
      reasoningTokens: 250,
    });

    // 4. Gemini: 多个累计 usageMetadata 分片取最后一帧完整值
    const geminiAcc = createSseUsageAccumulator('gemini');
    const geminiSse = [
      'data: {"modelVersion":"gemini-2.5-flash","usageMetadata":{"promptTokenCount":1000,"cachedContentTokenCount":600,"candidatesTokenCount":10,"thoughtsTokenCount":40}}',
      '',
      'data: {"usageMetadata":{"promptTokenCount":1000,"cachedContentTokenCount":600,"candidatesTokenCount":120,"thoughtsTokenCount":80}}',
      '',
    ].join('\n');
    pushInChunks(geminiAcc, geminiSse, 13);
    expect(geminiAcc.finish()).toEqual({
      model: 'gemini-2.5-flash',
      inputTokens: 400,
      outputTokens: 120,
      cacheReadTokens: 600,
      cacheWriteTokens: 0,
      reasoningTokens: 80,
    });

    // 无用量或损坏 SSE 流返回 undefined
    const emptyAcc = createSseUsageAccumulator('openai-chat');
    emptyAcc.pushChunk(': keepalive\n\ndata: {not-json}\n\ndata: [DONE]\n\n');
    expect(emptyAcc.finish()).toBeUndefined();
  });
});

describe('summarizeUsageRecords / parseUsageBudgetConfig / formatUsageCsv', () => {
  const NOW = Date.UTC(2026, 3, 20, 15, 0, 0); // 2026-04-20T15:00:00Z
  const HOUR = 60 * 60 * 1_000;
  const DAY = 24 * HOUR;

  const sampleRecords: UsageLedgerRecord[] = [
    // 当天（24h 内）
    {
      id: 'r1',
      timestamp: NOW - 2 * HOUR,
      source: 'gateway',
      backendId: 'claude',
      providerId: 'p-anthropic',
      providerName: 'Anthropic Direct',
      projectPath: '/work/alpha',
      sessionId: 'sess-1',
      model: 'claude-sonnet-4-20250514',
      inputTokens: 200,
      outputTokens: 100,
      cacheReadTokens: 800,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      costUsd: 6,
      durationMs: 1_200,
      status: 200,
    },
    // 3 天前（7d 内，本月内）
    {
      id: 'r2',
      timestamp: NOW - 3 * DAY,
      source: 'turn',
      backendId: 'codex',
      providerId: 'p-openai',
      providerName: 'OpenAI Relay',
      projectPath: '/work/beta',
      sessionId: 'sess-2',
      model: 'gpt-5-codex',
      inputTokens: 500,
      outputTokens: 300,
      cacheReadTokens: 500,
      cacheWriteTokens: 0,
      reasoningTokens: 200,
      costUsd: 10,
    },
    // 12 天前（30d 内，本月 2026-04-08）
    {
      id: 'r3',
      timestamp: NOW - 12 * DAY,
      source: 'gateway',
      backendId: 'claude',
      providerId: 'p-anthropic',
      providerName: 'Anthropic Direct',
      projectPath: '/work/alpha',
      sessionId: 'sess-3',
      model: 'claude-opus-4',
      inputTokens: 1_000,
      outputTokens: 500,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      costUsd: 20,
    },
    // 45 天前（仅 all 内，上月 2026-03-06）
    {
      id: 'r4',
      timestamp: NOW - 45 * DAY,
      source: 'turn',
      backendId: 'dsh',
      projectPath: '/work/legacy',
      model: 'deepseek-chat',
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      costUsd: 100,
    },
  ];

  it('parseUsageBudgetConfig 过滤无效值并保留合法日/月预算', () => {
    expect(USAGE_BUDGET_STORAGE_KEY).toBe('harnessDeck.usageBudget');
    expect(parseUsageBudgetConfig({ dailyUsd: 12.5, monthlyUsd: 300 })).toEqual({
      dailyUsd: 12.5,
      monthlyUsd: 300,
    });
    expect(parseUsageBudgetConfig({ dailyUsd: 0, monthlyUsd: -10 })).toEqual({});
    expect(parseUsageBudgetConfig({ dailyUsd: null, monthlyUsd: 'bad' })).toEqual({});
    expect(parseUsageBudgetConfig(undefined)).toEqual({});
  });

  it('按 24h / 7d / 30d / all 过滤窗口，准确计算缓存命中率、当日/当月支出与多维明细', () => {
    const s24h = summarizeUsageRecords(sampleRecords, { range: '24h', now: NOW });
    expect(s24h.totalRequests).toBe(1);
    expect(s24h.totalCostUsd).toBe(6);
    expect(s24h.cacheHitRate).toBe(0.8); // 800 / (200 + 800 + 0)
    // 即便查看 24h 窗口，todayCostUsd 与 monthCostUsd 仍反映全量当日/当月支出
    expect(s24h.todayCostUsd).toBe(6);
    expect(s24h.monthCostUsd).toBe(36); // r1(6) + r2(10) + r3(20)

    const s7d = summarizeUsageRecords(sampleRecords, { range: '7d', now: NOW });
    expect(s7d.totalRequests).toBe(2);
    expect(s7d.totalCostUsd).toBe(16);
    expect(s7d.totalReasoningTokens).toBe(200);
    expect(s7d.byModel.map((r) => r.key)).toEqual(['gpt-5-codex', 'claude-sonnet-4-20250514']);
    expect(s7d.byBackend.map((r) => r.key)).toEqual(['codex', 'claude']);
    expect(s7d.byProvider.map((r) => ({ key: r.key, label: r.label }))).toEqual([
      { key: 'p-openai', label: 'OpenAI Relay' },
      { key: 'p-anthropic', label: 'Anthropic Direct' },
    ]);
    expect(s7d.byProject.map((r) => ({ key: r.key, label: r.label }))).toEqual([
      { key: '/work/beta', label: 'beta' },
      { key: '/work/alpha', label: 'alpha' },
    ]);
    expect(s7d.byDay.map((d) => d.date)).toEqual(['2026-04-17', '2026-04-20']);

    const s30d = summarizeUsageRecords(sampleRecords, { range: '30d', now: NOW });
    expect(s30d.totalRequests).toBe(3);
    expect(s30d.totalCostUsd).toBe(36);

    const sAll = summarizeUsageRecords(sampleRecords, { range: 'all', now: NOW });
    expect(sAll.totalRequests).toBe(4);
    expect(sAll.totalCostUsd).toBe(136);
    expect(sAll.monthCostUsd).toBe(36);
  });

  it('日预算与月预算告警优先级正确（日告警优先于月告警）', () => {
    // 均未超标
    expect(
      summarizeUsageRecords(sampleRecords, {
        range: '7d',
        now: NOW,
        budget: { dailyUsd: 10, monthlyUsd: 50 },
      }).budgetAlert,
    ).toBeUndefined();

    // 仅月预算超标（monthCostUsd = 36 >= 30，todayCostUsd = 6 < 10）
    expect(
      summarizeUsageRecords(sampleRecords, {
        range: '24h',
        now: NOW,
        budget: { dailyUsd: 10, monthlyUsd: 30 },
      }).budgetAlert,
    ).toBe('monthly');

    // 日预算与月预算同时超标 -> 返回 daily
    expect(
      summarizeUsageRecords(sampleRecords, {
        range: '7d',
        now: NOW,
        budget: { dailyUsd: 5, monthlyUsd: 30 },
      }).budgetAlert,
    ).toBe('daily');
  });

  it('formatUsageCsv 支持范围筛选、RFC-4180 转义与电子表格公式注入中和', () => {
    const tricky: UsageLedgerRecord[] = [
      {
        id: 'csv-1',
        timestamp: NOW - HOUR,
        source: 'gateway',
        backendId: 'claude',
        providerId: 'p1',
        providerName: '=CMD("calc"), "Quoted"\nLine2',
        projectPath: '/work/+danger',
        sessionId: '@sess',
        model: 'claude-sonnet-4',
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 20,
        cacheWriteTokens: 10,
        reasoningTokens: 5,
        costUsd: 0.001234,
        durationMs: 800,
        status: 200,
        failoverCount: 1,
        maskedCount: 2,
      },
      {
        id: 'csv-old',
        timestamp: NOW - 10 * DAY,
        source: 'turn',
        model: 'gpt-4o',
        inputTokens: 10,
        outputTokens: 10,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        costUsd: 0.000125,
      },
    ];

    const exported = formatUsageCsv(tricky, { range: '24h', now: NOW });
    expect(exported.count).toBe(1);
    expect(exported.csv).toContain('timestamp,iso_time,source,backend_id,provider_id,provider_name');
    // 公式前缀被加上单引号，且逗号/引号/换行按 RFC-4180 双引号包裹并双写内部引号
    expect(exported.csv).toContain(`"'=CMD(""calc""), ""Quoted""\nLine2"`);
    expect(exported.csv).toContain("'@sess");
    expect(exported.csv).toContain(',0.001234,800,200,1,2');
    expect(exported.csv).not.toContain('gpt-4o');

    const empty = formatUsageCsv([], { range: '7d', now: NOW });
    expect(empty.count).toBe(0);
    expect(empty.csv.split('\n')).toHaveLength(1);
  });
});

describe('UsageLedgerStore JSONL 持久化、损坏容错、去重与清空', () => {
  const NOW = Date.UTC(2026, 3, 20, 10, 0, 0);

  it('自动创建目录、估算缺省费用、按 dedupeKey 去重并支持跨实例重载', async () => {
    const dir = await makeTempDir();
    const nestedRoot = join(dir, 'nested', 'ledger');
    const store = new UsageLedgerStore(nestedRoot);

    const first = await store.append({
      timestamp: NOW - 3_600_000,
      source: 'gateway',
      dedupeKey: 'req-abc',
      backendId: 'claude',
      providerId: 'p1',
      providerName: 'Relay A',
      projectPath: '/repo/halo',
      model: 'claude-sonnet-4-20250514',
      inputTokens: 1_000_000,
      outputTokens: 100_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
    });
    expect(first.costUsd).toBe(4.5); // $3 + $1.5

    // 相同 dedupeKey 不会重复写入，返回已有记录
    const duplicate = await store.append({
      timestamp: NOW,
      source: 'gateway',
      dedupeKey: 'req-abc',
      model: 'claude-sonnet-4-20250514',
      inputTokens: 9_999,
      outputTokens: 9_999,
    });
    expect(duplicate.id).toBe(first.id);

    // 并发写入多条无 dedupeKey 记录，均安全串行落盘
    await Promise.all([
      store.append({
        timestamp: NOW - 1_800_000,
        source: 'turn',
        backendId: 'codex',
        model: 'gpt-5-codex',
        inputTokens: 100_000,
        outputTokens: 50_000,
        costUsd: 0.75, // 显式费用优先于自动估算
      }),
      store.append({
        timestamp: NOW - 900_000,
        source: 'turn',
        backendId: 'dsh',
        model: 'deepseek-chat',
        inputTokens: 1_000_000,
        outputTokens: 0,
      }),
    ]);

    const rawLines = (await readFile(store.filePath, 'utf8')).trim().split('\n');
    expect(rawLines).toHaveLength(3);

    // 人为注入损坏行、空行与不完整 JSON 对象，验证重载容错
    await appendFile(
      store.filePath,
      '\n{truncated-json\n{"id":"bad","model":"x"}\n',
      'utf8',
    );

    const reloaded = new UsageLedgerStore(nestedRoot);
    const records = await reloaded.readAll();
    expect(records).toHaveLength(3);
    expect(records[0]?.id).toBe(first.id);
    expect(records[1]?.costUsd).toBe(0.75);
    expect(records[2]?.costUsd).toBe(0.27);

    // 重载后去重环已恢复，同 dedupeKey 仍会去重
    const dupAfterReload = await reloaded.append({
      timestamp: NOW,
      source: 'gateway',
      dedupeKey: 'req-abc',
      model: 'claude-sonnet-4-20250514',
      inputTokens: 10,
      outputTokens: 10,
    });
    expect(dupAfterReload.id).toBe(first.id);
    expect(await reloaded.readAll()).toHaveLength(3);

    // summarize 与 exportCsv 端到端校验
    const summary = await reloaded.summarize('24h', { dailyUsd: 5 }, NOW);
    expect(summary.totalRequests).toBe(3);
    expect(summary.totalCostUsd).toBe(5.52);
    expect(summary.budgetAlert).toBe('daily');

    const csvResult = await reloaded.exportCsv('24h', NOW);
    expect(csvResult.count).toBe(3);
    expect(csvResult.csv.split('\n')).toHaveLength(4);

    // clear 删除文件并重置内存缓存与去重环
    await reloaded.clear();
    expect(await reloaded.readAll()).toEqual([]);

    const afterClear = await reloaded.append({
      timestamp: NOW,
      source: 'gateway',
      dedupeKey: 'req-abc',
      model: 'gpt-4o-mini',
      inputTokens: 1_000_000,
      outputTokens: 0,
    });
    expect(afterClear.id).not.toBe(first.id);
    expect(afterClear.costUsd).toBe(0.15);
    expect(await reloaded.readAll()).toHaveLength(1);
  });
});
