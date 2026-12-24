// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { backendCapabilities, type HostSnapshot, type ProviderGatewayLogEntry, type UsageSummaryView } from '@harness-deck/shared';
import { ProviderSettings } from '../src/components/settings/ProviderSettings.tsx';
import { GatewayLogsDialog } from '../src/components/settings/providers/GatewayLogsDialog.tsx';
import { applyHostMessage, resetStoreForTests } from '../src/store.ts';
import { makeSnapshot, mockVsCodeApi } from './setup.ts';

const vscodeMock = mockVsCodeApi();

const FIXED_TS = 1_735_000_000_000;

function clickTab(testId: string): void {
  const el = screen.getByTestId(testId);
  fireEvent.mouseDown(el, { button: 0 });
  fireEvent.click(el);
}

function makeUsageSummary(overrides: Partial<UsageSummaryView> = {}): UsageSummaryView {
  return {
    range: '7d',
    generatedAt: FIXED_TS,
    totalRequests: 42,
    totalInputTokens: 120_000,
    totalOutputTokens: 30_000,
    totalCacheReadTokens: 480_000,
    totalCacheWriteTokens: 10_000,
    totalReasoningTokens: 5_000,
    cacheHitRate: 0.78,
    totalCostUsd: 12.34,
    todayCostUsd: 4.5,
    monthCostUsd: 25.8,
    budget: { dailyUsd: 3, monthlyUsd: 50 },
    budgetAlert: 'daily',
    byModel: [
      {
        key: 'claude-sonnet-4-5',
        label: 'claude-sonnet-4-5',
        requests: 30,
        inputTokens: 100_000,
        outputTokens: 20_000,
        cacheReadTokens: 400_000,
        cacheWriteTokens: 10_000,
        reasoningTokens: 5_000,
        costUsd: 9.8,
      },
    ],
    byProvider: [
      {
        key: 'magpie-main',
        label: 'Magpie Primary',
        requests: 25,
        inputTokens: 80_000,
        outputTokens: 15_000,
        cacheReadTokens: 320_000,
        cacheWriteTokens: 5_000,
        reasoningTokens: 2_000,
        costUsd: 7.25,
      },
    ],
    byBackend: [
      {
        key: 'claude',
        label: 'Claude Code',
        requests: 28,
        inputTokens: 90_000,
        outputTokens: 18_000,
        cacheReadTokens: 360_000,
        cacheWriteTokens: 8_000,
        reasoningTokens: 4_000,
        costUsd: 8.6,
      },
    ],
    byProject: [
      {
        key: '/workspace/halo',
        label: 'halo',
        requests: 42,
        inputTokens: 120_000,
        outputTokens: 30_000,
        cacheReadTokens: 480_000,
        cacheWriteTokens: 10_000,
        reasoningTokens: 5_000,
        costUsd: 12.34,
      },
    ],
    byDay: [
      {
        date: '2026-12-20',
        requests: 12,
        inputTokens: 40_000,
        outputTokens: 10_000,
        cacheReadTokens: 120_000,
        costUsd: 3.1,
      },
      {
        date: '2026-12-21',
        requests: 18,
        inputTokens: 50_000,
        outputTokens: 12_000,
        cacheReadTokens: 200_000,
        costUsd: 4.74,
      },
      {
        date: '2026-12-22',
        requests: 12,
        inputTokens: 30_000,
        outputTokens: 8_000,
        cacheReadTokens: 160_000,
        costUsd: 4.5,
      },
    ],
    ...overrides,
  };
}

function makeGovernanceSnapshot(overrides: Partial<HostSnapshot> = {}): HostSnapshot {
  return makeSnapshot({
    locale: 'zh',
    backends: {
      active: 'claude',
      items: [
        {
          id: 'claude',
          name: 'Claude Code',
          kind: 'claude',
          capabilities: backendCapabilities({ id: 'claude', kind: 'claude' }),
        },
        {
          id: 'dsh',
          name: 'DeepSeek',
          kind: 'dsh',
          capabilities: backendCapabilities({ id: 'dsh', kind: 'dsh' }),
        },
      ],
    },
    providers: {
      protocolGatewayEnabled: true,
      protocolGatewayOrigin: 'http://127.0.0.1:43125',
      streamContinuationEnabled: false,
      items: [
        {
          id: 'p-primary',
          name: '主力网关',
          presetId: 'magpie',
          hasApiKey: true,
          anthropicUrl: 'http://127.0.0.1:3425',
          openaiChatUrl: 'http://127.0.0.1:3425/v1',
          openaiResponsesUrl: 'http://127.0.0.1:3425/v1',
          geminiUrl: 'http://127.0.0.1:3425/v1beta',
          fallbackProviderIds: ['p-backup-1'],
          cooldownSeconds: 90,
          answerTimeoutMs: 25_000,
          models: [{ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }],
          defaultModel: 'gemini-2.5-pro',
          boundBackendIds: ['claude'],
        },
        {
          id: 'p-backup-1',
          name: '备用一号',
          presetId: 'custom',
          hasApiKey: true,
          anthropicUrl: 'https://backup1.example.com',
          models: [{ id: 'claude-sonnet-4-5' }],
          defaultModel: 'claude-sonnet-4-5',
          boundBackendIds: [],
        },
        {
          id: 'p-backup-2',
          name: '备用二号',
          presetId: 'custom',
          hasApiKey: true,
          openaiChatUrl: 'https://backup2.example.com/v1',
          models: [{ id: 'gpt-4.1' }],
          defaultModel: 'gpt-4.1',
          boundBackendIds: [],
        },
      ],
      cooldowns: [
        {
          providerId: 'p-primary',
          until: FIXED_TS + 60_000,
          reason: 'HTTP 429',
          consecutiveFailures: 2,
        },
        {
          providerId: 'p-backup-1',
          until: FIXED_TS + 120_000,
          reason: 'HTTP 503',
          consecutiveFailures: 1,
        },
      ],
      privacyMasking: {
        enabled: false,
        maskSecrets: true,
        maskEmails: true,
        maskIps: false,
        customTerms: ['secret.corp.local'],
        neverMask: ['public@example.com'],
      },
      gatewayLogs: [
        {
          id: 'log-mask-1',
          timestamp: FIXED_TS,
          level: 'info',
          providerId: 'p-primary',
          providerName: '主力网关',
          protocol: 'anthropic',
          method: 'POST',
          path: '/v1/messages',
          status: 200,
          message: 'Masked request',
          maskedCount: 5,
        },
      ],
      usageSummary: makeUsageSummary(),
    },
    ...overrides,
  });
}

describe('Provider Governance UI (Wave 2A)', () => {
  beforeEach(() => {
    resetStoreForTests();
    vscodeMock.reset();
    applyHostMessage({ type: 'snapshot', payload: makeGovernanceSnapshot() });
  });

  it('renders Magpie preset icon, Gemini URL, failover fallback picker, and saves failover policy', () => {
    render(<ProviderSettings />);

    // 列表页不展示底部快捷预设条，已保存卡片展示离线 Magpie 品牌图标
    expect(screen.queryByTestId('provider-quick-presets')).toBeNull();
    expect(screen.getByTestId('provider-card-p-primary').querySelector('[data-provider-icon="magpie"]')).toBeTruthy();

    // 支持在列表页按关键字搜索与筛选已绑定/协议转换服务商
    fireEvent.change(screen.getByTestId('provider-search-input'), { target: { value: '备用二号' } });
    expect(screen.getByTestId('provider-card-p-backup-2')).toBeTruthy();
    expect(screen.queryByTestId('provider-card-p-primary')).toBeNull();
    fireEvent.change(screen.getByTestId('provider-search-input'), { target: { value: '' } });

    fireEvent.click(screen.getByTestId('provider-filter-bound'));
    expect(screen.getByTestId('provider-card-p-primary')).toBeTruthy();
    expect(screen.queryByTestId('provider-card-p-backup-2')).toBeNull();
    fireEvent.click(screen.getByTestId('provider-filter-all'));

    // 点击「添加服务商」并在弹窗内选择 Magpie 预设，自动预填 Gemini 地址，并支持密钥显示切换与预设搜索
    fireEvent.click(screen.getByTestId('provider-add-btn'));
    expect(screen.getByTestId('provider-editor')).toBeTruthy();
    const presetMagpie = screen.getByTestId('provider-preset-magpie');
    expect(presetMagpie.querySelector('[data-provider-icon="magpie"]')).toBeTruthy();
    fireEvent.click(presetMagpie);
    expect((screen.getByTestId('provider-form-gemini-url') as HTMLInputElement).value).toBe(
      'http://127.0.0.1:3425/v1beta',
    );
    const keyInput = screen.getByTestId('provider-form-apikey') as HTMLInputElement;
    expect(keyInput.type).toBe('password');
    fireEvent.click(screen.getByTestId('provider-toggle-apikey-visibility'));
    expect(keyInput.type).toBe('text');
    fireEvent.change(screen.getByTestId('provider-preset-search'), { target: { value: 'magpie' } });
    expect(screen.getByTestId('provider-preset-magpie')).toBeTruthy();
    // 搜索未内置名称时，仍保留自定义兼容服务商卡片作为兜底
    fireEvent.change(screen.getByTestId('provider-preset-search'), { target: { value: 'unlisted-vendor-xyz' } });
    expect(screen.getByTestId('provider-preset-custom')).toBeTruthy();
    fireEvent.change(screen.getByTestId('provider-preset-search'), { target: { value: '' } });

    // 顺序勾选备用服务商池并填写熔断冷却与首包超时
    fireEvent.click(screen.getByTestId('provider-fallback-p-backup-2'));
    fireEvent.click(screen.getByTestId('provider-fallback-p-backup-1'));
    const fallbackList = screen.getByTestId('provider-fallback-list');
    expect(fallbackList.textContent).toContain('#1');
    expect(fallbackList.textContent).toContain('#2');

    fireEvent.change(screen.getByTestId('provider-form-cooldown-sec'), { target: { value: '120' } });
    fireEvent.change(screen.getByTestId('provider-form-answer-timeout'), { target: { value: '18000' } });
    fireEvent.click(screen.getByTestId('provider-save-btn'));

    expect(vscodeMock.posted).toContainEqual(
      expect.objectContaining({
        type: 'upsertProvider',
        payload: expect.objectContaining({
          presetId: 'magpie',
          geminiUrl: 'http://127.0.0.1:3425/v1beta',
          fallbackProviderIds: ['p-backup-2', 'p-backup-1'],
          cooldownSeconds: 120,
          answerTimeoutMs: 18_000,
        }),
      }),
    );

    // 编辑已有服务商时，隐藏新增预设网格避免误覆盖配置，且备用池排除其自身
    fireEvent.click(screen.getByTestId('provider-bind-cta-p-backup-1'));
    expect(screen.queryByTestId('provider-presets')).toBeNull();
    expect(screen.queryByTestId('provider-fallback-p-backup-1')).toBeNull();
    expect(screen.getByTestId('provider-fallback-p-primary')).toBeTruthy();
    expect(screen.getByTestId('provider-fallback-p-backup-2')).toBeTruthy();
    fireEvent.click(screen.getByTestId('provider-cancel-btn'));
  });

  it('toggles stream continuation and resets individual or all provider cooldowns', () => {
    render(<ProviderSettings />);

    // 流式截断自动续传开关
    const streamToggle = screen.getByTestId('provider-stream-continuation-toggle');
    expect(streamToggle.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(streamToggle);
    expect(vscodeMock.posted).toContainEqual({
      type: 'setStreamContinuation',
      payload: { enabled: true },
    });

    // 冷却期横幅展示被冷却服务商并支持单个恢复与全部恢复
    const banner = screen.getByTestId('provider-cooldown-banner');
    expect(banner.textContent).toContain('2 个服务商处于冷却中');
    expect(screen.getByTestId('provider-cooldown-item-p-primary').textContent).toContain('主力网关');
    expect(screen.getByTestId('provider-cooldown-item-p-primary').textContent).toContain('HTTP 429');

    fireEvent.click(screen.getByTestId('provider-cooldown-reset-p-primary'));
    expect(vscodeMock.posted).toContainEqual({
      type: 'resetProviderCooldown',
      payload: { providerId: 'p-primary' },
    });

    fireEvent.click(screen.getByTestId('provider-cooldown-reset-all'));
    expect(vscodeMock.posted).toContainEqual({
      type: 'resetProviderCooldown',
      payload: {},
    });
  });

  it('configures and saves PrivacyMaskingSection rules via privacy subtab', () => {
    render(<ProviderSettings />);

    fireEvent.click(screen.getByTestId('provider-subtab-privacy'));
    const privacySection = screen.getByTestId('settings-privacy-masking');
    expect(privacySection).toBeTruthy();
    expect(privacySection.textContent).toContain('5');
    expect(screen.getByTestId('privacy-masking-sparkline')).toBeTruthy();
    expect(screen.getByTestId('privacy-masking-flow')).toBeTruthy();
    expect(screen.getByTestId('privacy-masking-enable').getAttribute('aria-checked')).toBe('false');
    expect(screen.getByTestId('privacy-masking-secrets').getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('privacy-masking-ips').getAttribute('aria-checked')).toBe('false');

    fireEvent.click(screen.getByTestId('privacy-masking-enable'));
    fireEvent.click(screen.getByTestId('privacy-masking-emails'));
    fireEvent.click(screen.getByTestId('privacy-masking-ips'));

    fireEvent.change(screen.getByTestId('privacy-masking-custom'), {
      target: { value: 'internal.corp.example\nProjectApollo\ninternal.corp.example\n' },
    });
    fireEvent.change(screen.getByTestId('privacy-masking-never'), {
      target: { value: 'docs@example.com\n' },
    });

    // 后台收到新的 providers 快照（例如新增一条网关日志，但脱敏配置未变）不得覆盖未保存的表单草稿
    act(() => {
      applyHostMessage({
        type: 'providers',
        payload: {
          ...makeGovernanceSnapshot().providers!,
          gatewayLogs: [
            ...(makeGovernanceSnapshot().providers?.gatewayLogs ?? []),
            {
              id: 'log-mask-2',
              timestamp: FIXED_TS + 1_000,
              level: 'info',
              providerId: 'p-primary',
              providerName: '主力网关',
              protocol: 'anthropic',
              method: 'POST',
              path: '/v1/messages',
              status: 200,
              message: 'Masked request 2',
              maskedCount: 2,
            },
          ],
        },
      });
    });
    expect((screen.getByTestId('privacy-masking-custom') as HTMLTextAreaElement).value).toContain('ProjectApollo');
    expect(screen.getByTestId('privacy-masking-enable').getAttribute('aria-checked')).toBe('true');

    fireEvent.click(screen.getByTestId('privacy-masking-save'));
    expect(vscodeMock.posted).toContainEqual({
      type: 'setPrivacyMasking',
      payload: {
        enabled: true,
        maskSecrets: true,
        maskEmails: false,
        maskIps: true,
        actions: {
          secrets: 'mask',
          emails: 'off',
          ips: 'mask',
          custom: 'mask',
        },
        customTerms: ['internal.corp.example', 'ProjectApollo'],
        neverMask: ['docs@example.com'],
      },
    });
    expect(screen.getByTestId('privacy-masking-saved')).toBeTruthy();
  });

  it('renders UsageLedgerSection metrics, daily chart, switches ranges/tabs, saves budget, exports CSV, and clears ledger via usage subtab', () => {
    render(<ProviderSettings />);

    fireEvent.click(screen.getByTestId('provider-subtab-usage'));
    expect(screen.getByTestId('settings-usage-ledger')).toBeTruthy();
    expect(screen.getByTestId('usage-daily-chart')).toBeTruthy();
    expect(screen.getByTestId('usage-daily-chart').textContent).toContain('2026-12-20');
    expect(screen.getByTestId('usage-metric-requests').textContent).toContain('42');
    expect(screen.getByTestId('usage-metric-cost').textContent).toContain('$12.34');
    expect(screen.getByTestId('usage-metric-cost').textContent).toContain('今日 $4.50');
    expect(screen.getByTestId('usage-metric-cache-hit').textContent).toContain('78%');
    expect(screen.getByTestId('usage-metric-tokens').textContent).toContain('645k');
    expect(screen.getByTestId('usage-budget-alert').textContent).toContain('日预算上限');

    // 切换统计时间范围发送 fetchUsageSummary
    clickTab('usage-range-30d');
    expect(vscodeMock.posted).toContainEqual(
      expect.objectContaining({
        type: 'fetchUsageSummary',
        payload: expect.objectContaining({ range: '30d' }),
      }),
    );

    // 刷新按钮发送当前范围 fetchUsageSummary
    vscodeMock.reset();
    fireEvent.click(screen.getByTestId('usage-refresh-btn'));
    expect(vscodeMock.posted).toContainEqual(
      expect.objectContaining({
        type: 'fetchUsageSummary',
        payload: expect.objectContaining({ range: '30d' }),
      }),
    );

    // 切换明细分组标签页（按模型 / 按服务商 / 按智能体 / 按项目）
    expect(screen.getByTestId('usage-row-byModel-claude-sonnet-4-5')).toBeTruthy();
    clickTab('usage-tab-provider');
    expect(screen.getByTestId('usage-row-byProvider-magpie-main').textContent).toContain('Magpie Primary');
    clickTab('usage-tab-backend');
    expect(screen.getByTestId('usage-row-byBackend-claude').textContent).toContain('Claude Code');
    clickTab('usage-tab-project');
    expect(screen.getByTestId('usage-row-byProject-/workspace/halo').textContent).toContain('halo');

    // 保存日/月费用预算
    fireEvent.change(screen.getByTestId('usage-budget-daily'), { target: { value: '15' } });
    fireEvent.change(screen.getByTestId('usage-budget-monthly'), { target: { value: '' } });
    fireEvent.click(screen.getByTestId('usage-budget-save'));
    expect(vscodeMock.posted).toContainEqual({
      type: 'setUsageBudget',
      payload: { dailyUsd: 15, monthlyUsd: null },
    });

    // 导出 CSV：发送 exportUsageCsv，并在收到 usageCsvExported 时触发下载
    vscodeMock.reset();
    const createObjectUrlSpy = vi.fn(() => 'blob:halo-usage-test');
    const revokeObjectUrlSpy = vi.fn();
    const anchorClickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = createObjectUrlSpy;
    URL.revokeObjectURL = revokeObjectUrlSpy;
    try {
      fireEvent.click(screen.getByTestId('usage-export-csv-btn'));
      const exportMsg = vscodeMock.posted.find((m) => m.type === 'exportUsageCsv');
      expect(exportMsg).toBeTruthy();
      const requestId = exportMsg?.type === 'exportUsageCsv' ? exportMsg.payload.requestId : -1;

      act(() => {
        applyHostMessage({
          type: 'usageCsvExported',
          payload: {
            requestId,
            csv: 'model,requests,costUsd\nclaude-sonnet-4-5,30,9.8',
            count: 1,
          },
        });
      });

      expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
      expect(anchorClickSpy).toHaveBeenCalledTimes(1);
      expect(revokeObjectUrlSpy).toHaveBeenCalledWith('blob:halo-usage-test');
    } finally {
      anchorClickSpy.mockRestore();
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }

    // 清空账本
    fireEvent.click(screen.getByTestId('usage-clear-btn'));
    expect(vscodeMock.posted).toContainEqual({
      type: 'clearUsageLedger',
      payload: {},
    });
  });

  it('displays failover attempt chain, privacy masked badge, continuation badge, and cost in GatewayLogsDialog', () => {
    const logs: readonly ProviderGatewayLogEntry[] = [
      {
        id: 'log-failover-1',
        timestamp: FIXED_TS,
        level: 'info',
        providerId: 'p-backup-1',
        providerName: '备用一号',
        protocol: 'gemini',
        converted: true,
        method: 'POST',
        path: '/v1/messages',
        requestModel: 'claude-sonnet-4-5',
        mappedModel: 'gemini-2.5-pro',
        status: 200,
        durationMs: 1_420,
        message: 'Succeeded after failover',
        maskedCount: 3,
        continuedCount: 2,
        usage: {
          inputTokens: 1_200,
          outputTokens: 450,
          costUsd: 0.0123,
        },
        attempts: [
          {
            providerId: 'p-primary',
            providerName: '主力网关',
            status: 429,
            durationMs: 310,
            error: 'Rate limited',
          },
          {
            providerId: 'p-skipped',
            providerName: '冷却节点',
            skippedCooldown: true,
          },
          {
            providerId: 'p-backup-1',
            providerName: '备用一号',
            status: 200,
            durationMs: 1_110,
          },
        ],
      },
    ];

    render(<GatewayLogsDialog open logs={logs} onOpenChange={() => undefined} />);

    expect(screen.getByTestId('provider-gateway-log-masked-log-failover-1').textContent).toContain('已脱敏 3 处');
    expect(screen.getByTestId('provider-gateway-log-continued-log-failover-1').textContent).toContain('已自动续传 2 次');
    expect(screen.getByTestId('provider-gateway-log-cost-log-failover-1').textContent).toContain('估算 $0.0123');

    const chain = screen.getByTestId('provider-gateway-log-attempts-log-failover-1');
    expect(chain.textContent).toContain('故障转移尝试链（3 次）');
    expect(chain.textContent).toContain('主力网关');
    expect(chain.textContent).toContain('HTTP 429');
    expect(chain.textContent).toContain('Rate limited');
    expect(chain.textContent).toContain('310ms');
    expect(chain.textContent).toContain('冷却节点');
    expect(chain.textContent).toContain('COOLDOWN');
    expect(chain.textContent).toContain('备用一号');
    expect(chain.textContent).toContain('HTTP 200');
    expect(chain.textContent).toContain('1110ms');
  });
});
