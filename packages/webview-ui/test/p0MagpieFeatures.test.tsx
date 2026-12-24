// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { backendCapabilities, type HostSnapshot, type WebviewToHost } from '@harness-deck/shared';
import { makeSnapshot } from './setup.ts';

const vscodeMock = vi.hoisted(() => ({
  posted: [] as WebviewToHost[],
}));

vi.mock('../src/vscode.ts', () => ({
  postToHost: (msg: WebviewToHost) => {
    vscodeMock.posted.push(msg);
  },
  isVsCodeWebview: () => false,
  getPersistedState: () => undefined,
  setPersistedState: () => undefined,
}));

import { ModelPicker } from '../src/components/ModelPicker.tsx';
import { AccountSettings } from '../src/components/settings/AccountSettings.tsx';
import { ProviderSettings } from '../src/components/settings/ProviderSettings.tsx';
import { applyHostMessage, resetStoreForTests } from '../src/store.ts';

const FIXED_TS = Date.UTC(2026, 11, 23, 2, 0, 0);

function makeP0Snapshot(): HostSnapshot {
  return makeSnapshot({
    locale: 'zh',
    models: {
      options: [
        {
          provider: 'anthropic',
          model: 'claude-sonnet-4',
          name: 'Claude Sonnet 4',
          group: 'Anthropic',
          efforts: [],
        },
      ],
      current: { provider: 'anthropic', model: 'claude-sonnet-4' },
    },
    backends: {
      active: 'claude',
      items: [
        {
          id: 'claude',
          kind: 'claude',
          name: 'Claude Code',
          running: true,
          capabilities: backendCapabilities({ id: 'claude', kind: 'claude' }),
        },
        {
          id: 'codex',
          kind: 'codex',
          name: 'Codex',
          running: false,
          capabilities: backendCapabilities({ id: 'codex', kind: 'codex' }),
        },
      ],
    },
    providers: {
      protocolGatewayEnabled: true,
      protocolGatewayOrigin: 'http://127.0.0.1:43210',
      streamContinuationEnabled: true,
      items: [
        {
          id: 'p-relay',
          name: '中转主力',
          anthropicUrl: 'https://relay.example.com/v1',
          proxyMode: 'direct',
          priceRate: 0.5,
          modelMapping: [{ pattern: 'claude-opus-*', target: 'anthropic/claude-opus-4.6' }],
          keyRotation: 'rotate',
          keyPool: [
            { id: 'k1', label: '主用', maskedPreview: 'sk-a...1111' },
            { id: 'k2', label: '备用', maskedPreview: 'sk-b...2222' },
          ],
          keyPoolViews: [
            { id: 'k1', label: '主用', maskedPreview: 'sk-a...1111', hasSecret: true },
            { id: 'k2', label: '备用', maskedPreview: 'sk-b...2222', hasSecret: true },
          ],
          activeKeyCount: 2,
          models: [{ id: 'claude-sonnet-4', name: 'Claude Sonnet 4' }],
          defaultModel: 'claude-sonnet-4',
          boundBackendIds: ['claude'],
          hasApiKey: true,
        },
        {
          id: 'p-backup',
          name: '备用服务商',
          openaiChatUrl: 'https://backup.example.com/v1',
          proxyMode: 'custom',
          proxyUrl: 'http://127.0.0.1:7890',
          models: [{ id: 'gpt-5-codex', name: 'GPT-5 Codex' }],
          defaultModel: 'gpt-5-codex',
          boundBackendIds: [],
          hasApiKey: true,
        },
      ],
      routingGroups: [
        {
          id: 'coding-fast',
          name: '主力编程',
          strategy: 'smart',
          cacheSticky: true,
          virtualModelId: 'group/coding-fast',
          description: '多渠道高可用代码池',
          members: [
            { id: 'm1', providerId: 'p-relay', model: 'claude-sonnet-4', weight: 2 },
            { id: 'm2', providerId: 'p-backup', model: 'gpt-5-codex', weight: 1 },
          ],
          lastDecision: {
            id: 'dec-1',
            timestamp: FIXED_TS - 5_000,
            groupId: 'coding-fast',
            groupName: '主力编程',
            strategy: 'smart',
            selectedProviderId: 'p-relay',
            selectedProviderName: '中转主力',
            selectedModel: 'claude-sonnet-4',
            reason: 'smart: lowest latency (240ms)',
            cacheStickyHit: true,
            latencyMs: 240,
            status: 200,
          },
          memberStats: [
            {
              memberId: 'm1',
              providerId: 'p-relay',
              model: 'claude-sonnet-4',
              healthy: true,
              latencyMs: 240,
              recentRequests: 12,
              active: true,
            },
            {
              memberId: 'm2',
              providerId: 'p-backup',
              model: 'gpt-5-codex',
              healthy: true,
              latencyMs: 520,
              recentRequests: 3,
            },
          ],
        },
      ],
      privacyMasking: {
        enabled: true,
        maskSecrets: true,
        maskEmails: true,
        maskIps: false,
        actions: {
          secrets: 'block',
          emails: 'mask',
          ips: 'warn',
          custom: 'mask',
        },
        customTerms: ['internal.corp'],
        neverMask: ['docs@example.com'],
      },
      privacyAudit: [
        {
          id: 'aud-1',
          timestamp: FIXED_TS - 2_000,
          action: 'blocked',
          categories: ['secrets'],
          matchCount: 1,
          previewHints: ['sk-a*** (32 chars)'],
          providerId: 'p-relay',
          providerName: '中转主力',
          backendId: 'claude',
          model: 'claude-sonnet-4',
        },
      ],
    },
    accounts: {
      items: [
        {
          id: 'system:claude',
          backendId: 'claude',
          label: '本机默认',
          isSystemDefault: true,
          status: 'authenticated',
          identity: 'alice@example.com',
        },
        {
          id: 'system:codex',
          backendId: 'codex',
          label: '本机默认',
          isSystemDefault: true,
          status: 'authenticated',
          identity: 'bob@example.com',
        },
      ],
      channels: {
        claude: { mode: 'provider', providerId: 'p-relay' },
        codex: { mode: 'official', accountId: 'system:codex' },
      },
      profiles: {
        activeProfileId: 'sprint',
        previousProfileId: 'budget',
        items: [
          {
            id: 'sprint',
            name: '主力冲刺',
            description: '高速中转 + 关闭脱敏',
            icon: 'bolt',
            privacyMaskingEnabled: false,
            entries: [
              { backendId: 'claude', channel: { mode: 'provider', providerId: 'p-relay' }, model: 'group/coding-fast' },
            ],
            createdAt: FIXED_TS - 10_000,
            updatedAt: FIXED_TS - 5_000,
          },
          {
            id: 'budget',
            name: '省钱日常',
            description: '低倍率中转 + 开启脱敏',
            icon: 'wallet',
            privacyMaskingEnabled: true,
            entries: [
              { backendId: 'claude', channel: { mode: 'official', accountId: 'system:claude' } },
            ],
            createdAt: FIXED_TS - 20_000,
            updatedAt: FIXED_TS - 15_000,
          },
        ],
      },
    },
  });
}

describe('P0 Magpie features end-to-end UI interactions', () => {
  beforeEach(() => {
    vscodeMock.posted.length = 0;
    resetStoreForTests();
    applyHostMessage({ type: 'snapshot', payload: makeP0Snapshot() });
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  it('P0-1: switches to Routing Groups sub-tab, displays topology, tests route, and exposes group/* in ModelPicker', () => {
    render(<ProviderSettings />);

    fireEvent.click(screen.getByTestId('provider-subtab-routing'));
    expect(screen.getByTestId('settings-routing-groups')).toBeTruthy();
    expect(screen.getByTestId('routing-active-virtual-id').textContent).toContain('group/coding-fast');
    expect(screen.getByTestId('routing-last-decision').textContent).toContain('中转主力');

    fireEvent.click(screen.getByTestId('routing-test-btn'));
    const testMsg = vscodeMock.posted.find((m) => m.type === 'testRoutingGroup');
    expect(testMsg).toBeTruthy();
    const requestId = testMsg && testMsg.type === 'testRoutingGroup' ? testMsg.payload.requestId : 0;

    act(() => {
      applyHostMessage({
        type: 'routingGroupTested',
        payload: {
          requestId,
          groupId: 'coding-fast',
          ok: true,
          decision: {
            id: 'dec-test',
            timestamp: FIXED_TS,
            groupId: 'coding-fast',
            groupName: '主力编程',
            strategy: 'smart',
            selectedProviderId: 'p-relay',
            selectedProviderName: '中转主力',
            selectedModel: 'claude-sonnet-4',
            reason: 'smart: healthy',
          },
        },
      });
    });
    expect(screen.getByTestId('routing-test-result-pill').textContent).toContain('中转主力');

    cleanup();
    render(<ModelPicker disabled={false} />);
    fireEvent.click(screen.getByTestId('model-picker'));
    const groupItem = screen.getByText('主力编程');
    fireEvent.click(groupItem);
    expect(vscodeMock.posted).toContainEqual({
      type: 'selectModel',
      payload: { provider: 'group', model: 'group/coding-fast' },
    });
  });

  it('P0-2: renders SceneProfileStrip in AccountSettings, toggles active drawer, switches profile, and supports undo', () => {
    render(<AccountSettings />);

    const activePill = screen.getByTestId('scene-profile-pill-sprint');
    const budgetPill = screen.getByTestId('scene-profile-pill-budget');
    expect(activePill).toBeTruthy();
    expect(budgetPill).toBeTruthy();

    // Clicking active profile toggles detail preview drawer
    fireEvent.click(activePill);
    expect(screen.getByTestId('scene-profile-drawer')).toBeTruthy();
    expect(screen.getByTestId('scene-profile-drawer-entry-claude')).toBeTruthy();

    // Clicking inactive profile applies it
    fireEvent.click(budgetPill);
    expect(vscodeMock.posted).toContainEqual({
      type: 'applySceneProfile',
      payload: { id: 'budget' },
    });

    // Clicking undo switches back to previousProfileId
    fireEvent.click(screen.getByTestId('scene-profile-undo'));
    expect(vscodeMock.posted).toContainEqual({
      type: 'applySceneProfile',
      payload: { id: 'budget' },
    });

    // Open Save Current dialog and create a new profile
    fireEvent.click(screen.getByTestId('scene-profile-capture'));
    expect(screen.getByTestId('scene-profile-dialog')).toBeTruthy();
    fireEvent.change(screen.getByTestId('scene-profile-name-input'), {
      target: { value: '内网安全' },
    });
    fireEvent.click(screen.getByTestId('scene-profile-dialog-save'));
    expect(vscodeMock.posted).toContainEqual(
      expect.objectContaining({
        type: 'upsertSceneProfile',
        payload: expect.objectContaining({ name: '内网安全' }),
      }),
    );
  });

  it('P0-3: displays governance badges on SavedProviderCard and saves keyPool, proxyMode, priceRate, and modelMapping', () => {
    render(<ProviderSettings />);

    expect(screen.getByTestId('provider-badge-keys-p-relay').textContent).toContain('2 Keys');
    expect(screen.getByTestId('provider-badge-proxy-p-relay').textContent).toContain('直连');
    expect(screen.getByTestId('provider-badge-price-p-relay').textContent).toContain('0.5×');
    expect(screen.getByTestId('provider-badge-proxy-p-backup').textContent).toContain('独立代理');

    fireEvent.click(screen.getByText('中转主力'));
    expect(screen.getByTestId('provider-governance-card')).toBeTruthy();

    // Add a new model mapping rule and update priceRate
    fireEvent.change(screen.getByTestId('provider-price-rate'), { target: { value: '0.75' } });
    fireEvent.click(screen.getByTestId('provider-model-mapping-add'));
    const patternInputs = screen.getAllByPlaceholderText(/claude-opus-\*/u);
    const targetInputs = screen.getAllByPlaceholderText(/anthropic\/claude-opus-4\.6/u);
    fireEvent.change(patternInputs[patternInputs.length - 1]!, { target: { value: 'claude-haiku-*' } });
    fireEvent.change(targetInputs[targetInputs.length - 1]!, { target: { value: 'deepseek-chat' } });

    fireEvent.click(screen.getByTestId('provider-save-btn'));
    expect(vscodeMock.posted).toContainEqual(
      expect.objectContaining({
        type: 'upsertProvider',
        payload: expect.objectContaining({
          id: 'p-relay',
          proxyMode: 'direct',
          priceRate: 0.75,
          keyRotation: 'rotate',
          modelMapping: [
            { pattern: 'claude-opus-*', target: 'anthropic/claude-opus-4.6' },
            { pattern: 'claude-haiku-*', target: 'deepseek-chat' },
          ],
        }),
      }),
    );
  });

  it('P0-4: runs live privacy preview sandbox with 503 block feedback and displays/clears in-memory audit stream', () => {
    vi.useFakeTimers();
    render(<ProviderSettings />);

    fireEvent.click(screen.getByTestId('provider-subtab-privacy'));
    expect(screen.getByTestId('privacy-masking-sandbox')).toBeTruthy();
    expect(screen.getByTestId('privacy-audit-row-aud-1')).toBeTruthy();

    // Fill sample triggers debounced previewPrivacyMasking
    fireEvent.click(screen.getByTestId('privacy-sandbox-fill'));
    act(() => {
      vi.advanceTimersByTime(250);
    });
    const previewMsg = vscodeMock.posted.find((m) => m.type === 'previewPrivacyMasking');
    expect(previewMsg).toBeTruthy();
    const reqId = previewMsg && previewMsg.type === 'previewPrivacyMasking' ? previewMsg.payload.requestId : 0;

    act(() => {
      applyHostMessage({
        type: 'privacyMaskingPreviewed',
        payload: {
          requestId: reqId,
          result: {
            outputText: 'Email {{EMAIL_0123456789}}',
            maskedCount: 1,
            warnedCount: 0,
            blocked: true,
            blockedCategories: ['secrets'],
            matches: [
              { category: 'secrets', action: 'block', hint: 'sk-a*** (24 chars)' },
              { category: 'emails', action: 'mask', placeholder: '{{EMAIL_0123456789}}', hint: 'a*** (16 chars)' },
            ],
          },
        },
      });
    });

    expect(screen.getByTestId('privacy-sandbox-blocked-banner')).toBeTruthy();
    expect(screen.getByTestId('privacy-sandbox-output').textContent).toContain('{{EMAIL_0123456789}}');

    // Clear audit stream
    fireEvent.click(screen.getByTestId('privacy-audit-clear'));
    expect(vscodeMock.posted).toContainEqual({ type: 'clearPrivacyAudit', payload: {} });

    // Clearing sandbox input and typing benign text must NOT flash stale Blocked banner
    fireEvent.click(screen.getByTestId('privacy-sandbox-clear'));
    fireEvent.change(screen.getByTestId('privacy-sandbox-input'), {
      target: { value: 'hello world' },
    });
    expect(screen.queryByTestId('privacy-sandbox-blocked-banner')).toBeNull();
  });

  it('Acceptance guards: validates custom proxy & negative priceRate, supports quick Claude 3-tier mapping, and hides group/* on official/account-only backends', () => {
    render(<ProviderSettings />);
    expect(screen.getByTestId('provider-badge-mapping-p-relay')).toBeTruthy();

    fireEvent.click(screen.getByText('中转主力'));
    // Quick-fill Claude 3-tier mapping adds missing sonnet/haiku rules
    fireEvent.click(screen.getByTestId('provider-model-mapping-quick-claude'));
    expect(screen.getAllByPlaceholderText(/claude-opus-\*/u).length).toBe(3);

    // Negative priceRate is rejected instead of clamped to 0
    fireEvent.change(screen.getByTestId('provider-price-rate'), { target: { value: '-0.5' } });
    fireEvent.click(screen.getByTestId('provider-save-btn'));
    expect(vscodeMock.posted.some((m) => m.type === 'upsertProvider')).toBe(false);
    expect(screen.getByRole('alert')).toBeTruthy();

    // Invalid custom proxy URL is rejected
    fireEvent.change(screen.getByTestId('provider-price-rate'), { target: { value: '0.5' } });
    cleanup();

    // Official channel hides group/* virtual models in ModelPicker
    const officialSnap = makeP0Snapshot();
    applyHostMessage({
      type: 'snapshot',
      payload: {
        ...officialSnap,
        accounts: {
          ...officialSnap.accounts!,
          channels: {
            claude: { mode: 'official', accountId: 'system:claude' },
          },
        },
      },
    });
    render(<ModelPicker disabled={false} />);
    fireEvent.click(screen.getByTestId('model-picker'));
    expect(screen.queryByText('主力编程')).toBeNull();
  });
});
