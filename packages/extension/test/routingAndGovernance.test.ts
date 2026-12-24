import http from 'node:http';
import type net from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ProviderApiKeySlotView,
  ProviderConfig,
  ProviderCooldownStatus,
  RoutingGroupConfig,
} from '@harness-deck/shared';
import {
  buildProvidersState,
  deleteRoutingGroupSetting,
  isRoutingGroupModelId,
  maskApiKeyPreview,
  parseProvidersSetting,
  parseRoutingGroupIdFromModel,
  parseRoutingGroupsSetting,
  PROVIDER_POOL_SECRET_PREFIX,
  providerPoolSecretKey,
  pruneProviderFromRoutingGroups,
  ROUTING_GROUP_MODEL_PREFIX,
  ROUTING_GROUPS_STORAGE_KEY,
  routingGroupModelOptions,
  upsertProviderSetting,
  upsertRoutingGroupSetting,
} from '../src/providers/ProviderStore.ts';
import { RoutingGroupEngine } from '../src/providers/RoutingGroupEngine.ts';
import { ProviderKeyPool } from '../src/providers/ProviderKeyPool.ts';
import { matchModelMapping, resolveMappedProviderModel } from '../src/providers/OpenaiToAnthropicConverter.ts';
import { rewriteModelDetailsInPayload } from '../src/providers/anthropicGatewayHandler.ts';
import { estimateUsageCostUsd } from '../src/providers/modelPricing.ts';
import { createProviderProxyFetch } from '../src/providers/proxyFetch.ts';

function makeProvider(overrides: Partial<ProviderConfig> & { readonly id: string; readonly name: string }): ProviderConfig {
  return {
    models: [],
    boundBackendIds: [],
    ...overrides,
  };
}

function listenServer(server: net.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
}

function closeServer(server: net.Server): Promise<void> {
  if ('closeAllConnections' in server && typeof server.closeAllConnections === 'function') {
    server.closeAllConnections();
  }
  return new Promise((resolve) => server.close(() => resolve()));
}

// ────────────────────────────────────────────────────────────
// 1. ProviderStore: Governance fields & Routing Group CRUD
// ────────────────────────────────────────────────────────────

describe('ProviderStore governance & routing groups', () => {
  it('generates pool secret keys and safely masks API key previews', () => {
    expect(PROVIDER_POOL_SECRET_PREFIX).toBe('harnessDeck.provider.apiKeyPool.');
    expect(providerPoolSecretKey('openrouter', 'key-1')).toBe(
      'harnessDeck.provider.apiKeyPool.openrouter.key-1',
    );
    expect(maskApiKeyPreview('')).toBe('');
    expect(maskApiKeyPreview('   ')).toBe('');
    expect(maskApiKeyPreview('short')).toBe('***');
    expect(maskApiKeyPreview('12345678')).toBe('***');
    expect(maskApiKeyPreview('sk-ant-api03-abcdef9f4a')).toBe('sk-a...9f4a');
    expect(maskApiKeyPreview('  sk-123456789  ')).toBe('sk-1...6789');
  });

  it('parses and sanitizes proxyMode, proxyUrl, priceRate, modelMapping, keyPool, and keyRotation', () => {
    const oversizedMappings = Array.from({ length: 120 }, (_, i) => ({
      pattern: `model-${i}`,
      target: `target-${i}`,
    }));
    const oversizedKeys = Array.from({ length: 40 }, (_, i) => ({
      id: `Key_${i}`,
      label: `  Slot ${i}  `,
      maskedPreview: `  sk-${i}...abcd  `,
      disabled: i % 2 === 1,
    }));

    const parsed = parseProvidersSetting([
      {
        id: 'gov-provider',
        name: 'Governance Provider',
        proxyMode: 'custom',
        proxyUrl: '  socks5h://127.0.0.1:1080  ',
        priceRate: 0.123456,
        modelMapping: [
          { pattern: ' claude-opus-* ', target: ' anthropic/claude-opus-4.6 ' },
          { pattern: 'claude-opus-*', target: 'duplicate-ignored' },
          { pattern: '', target: 'empty-pattern' },
          { pattern: 'no-target', target: '   ' },
          ...oversizedMappings,
        ],
        keyPool: [
          { id: ' Key_0 ', label: 'Primary', maskedPreview: 'sk-a...1111' },
          { id: 'key_0', label: 'Duplicate ignored' },
          ...oversizedKeys,
        ],
        keyRotation: 'rotate',
        models: [{ id: 'anthropic/claude-opus-4.6' }],
        boundBackendIds: ['claude'],
      },
      {
        id: 'follow-and-bounds',
        name: 'Follow Bounds',
        proxyMode: 'follow',
        proxyUrl: 'ftp://invalid.example:21',
        priceRate: 250,
        keyRotation: 'invalid-mode',
        models: [],
        boundBackendIds: [],
      },
      {
        id: 'direct-and-zero',
        name: 'Direct Zero',
        proxyMode: 'direct',
        proxyUrl: 'http://127.0.0.1:7890',
        priceRate: -5,
        models: [],
        boundBackendIds: [],
      },
      {
        id: 'nan-rate',
        name: 'NaN Rate',
        priceRate: Number.NaN,
        models: [],
        boundBackendIds: [],
      },
    ]);

    expect(parsed).toHaveLength(4);
    const gov = parsed[0]!;
    expect(gov.proxyMode).toBe('custom');
    expect(gov.proxyUrl).toBe('socks5h://127.0.0.1:1080');
    expect(gov.priceRate).toBe(0.1235);
    expect(gov.modelMapping).toHaveLength(100);
    expect(gov.modelMapping?.[0]).toEqual({
      pattern: 'claude-opus-*',
      target: 'anthropic/claude-opus-4.6',
    });
    expect(gov.keyPool).toHaveLength(32);
    expect(gov.keyPool?.[0]).toEqual({
      id: 'key_0',
      label: 'Primary',
      maskedPreview: 'sk-a...1111',
    });
    expect(gov.keyPool?.[1]).toEqual({
      id: 'key_1',
      label: 'Slot 1',
      maskedPreview: 'sk-1...abcd',
      disabled: true,
    });
    expect(gov.keyRotation).toBe('rotate');

    const follow = parsed[1]!;
    expect(follow.proxyMode).toBeUndefined();
    expect(follow.proxyUrl).toBeUndefined();
    expect(follow.priceRate).toBe(100);
    expect(follow.keyRotation).toBeUndefined();

    const direct = parsed[2]!;
    expect(direct.proxyMode).toBe('direct');
    expect(direct.proxyUrl).toBe('http://127.0.0.1:7890');
    expect(direct.priceRate).toBe(0);

    const nanRate = parsed[3]!;
    expect(nanRate.priceRate).toBeUndefined();
  });

  it('preserves governance fields via upsertProviderSetting and builds ProvidersState with keyPoolViews & routing metadata', () => {
    const first = upsertProviderSetting([], {
      name: 'OpenRouter',
      openaiChatUrl: 'https://openrouter.ai/api/v1',
      proxyMode: 'custom',
      proxyUrl: 'https://proxy.example.com:8443',
      priceRate: 0.75,
      modelMapping: [{ pattern: 'claude-sonnet-*', target: 'anthropic/claude-sonnet-4' }],
      keyPool: [
        { id: 'slot-a', label: 'Key A', maskedPreview: 'sk-a...1111' },
        { id: 'slot-b', label: 'Key B', maskedPreview: 'sk-b...2222', disabled: true },
      ],
      keyRotation: 'order',
      models: [{ id: 'anthropic/claude-sonnet-4' }],
      boundBackendIds: [],
    });

    expect(first.provider.proxyMode).toBe('custom');
    expect(first.provider.proxyUrl).toBe('https://proxy.example.com:8443');
    expect(first.provider.priceRate).toBe(0.75);
    expect(first.provider.keyRotation).toBe('order');
    expect(first.provider.keyPool).toHaveLength(2);

    const poolViews = new Map<string, readonly ProviderApiKeySlotView[]>([
      [
        first.provider.id,
        [
          { id: 'slot-a', label: 'Key A', maskedPreview: 'sk-a...1111', hasSecret: true },
          { id: 'slot-b', label: 'Key B', maskedPreview: 'sk-b...2222', disabled: true, hasSecret: true },
        ],
      ],
    ]);

    const state = buildProvidersState(first.providers, new Set(), {
      keyPoolViewsByProvider: poolViews,
      routingGroups: [
        {
          id: 'fast',
          name: 'Fast Coding',
          strategy: 'smart',
          cacheSticky: true,
          members: [],
          virtualModelId: 'group/fast',
        },
      ],
      recentRoutingDecisions: [
        {
          id: 'trace-1',
          timestamp: 1_000,
          groupId: 'fast',
          groupName: 'Fast Coding',
          strategy: 'smart',
          selectedProviderId: first.provider.id,
          selectedModel: 'anthropic/claude-sonnet-4',
          reason: 'smart baseline',
        },
      ],
      privacyAudit: [
        {
          id: 'audit-1',
          timestamp: 1_000,
          action: 'masked',
          categories: ['secrets'],
          matchCount: 1,
        },
      ],
    });

    expect(state.items[0]?.hasApiKey).toBe(true);
    expect(state.items[0]?.activeKeyCount).toBe(1);
    expect(state.items[0]?.keyPoolViews).toHaveLength(2);
    expect(state.routingGroups).toHaveLength(1);
    expect(state.recentRoutingDecisions).toHaveLength(1);
    expect(state.privacyAudit).toHaveLength(1);

    // When all pool keys are disabled or lack secret, hasApiKey remains false
    const disabledState = buildProvidersState(first.providers, new Set(), {
      keyPoolViewsByProvider: new Map([
        [
          first.provider.id,
          [
            { id: 'slot-a', hasSecret: false },
            { id: 'slot-b', disabled: true, hasSecret: true },
          ],
        ],
      ]),
    });
    expect(disabledState.items[0]?.activeKeyCount).toBe(0);
    expect(disabledState.items[0]?.hasApiKey).toBe(false);
  });

  it('supports Routing Group CRUD, virtual model IDs, model options, and provider pruning', () => {
    expect(ROUTING_GROUPS_STORAGE_KEY).toBe('harnessDeck.routingGroups');
    expect(ROUTING_GROUP_MODEL_PREFIX).toBe('group/');
    expect(isRoutingGroupModelId('group/coding-pro')).toBe(true);
    expect(parseRoutingGroupIdFromModel('group/Coding Pro')).toBe('coding-pro');
    expect(isRoutingGroupModelId('group/   ')).toBe(false);
    expect(isRoutingGroupModelId('claude-sonnet-4')).toBe(false);
    expect(parseRoutingGroupIdFromModel(undefined)).toBeUndefined();

    const parsed = parseRoutingGroupsSetting([
      {
        id: 'Default Coding',
        name: 'Default Coding',
        strategy: 'unknown-strategy',
        members: [
          { id: 'm1', providerId: 'OpenRouter', model: 'claude-sonnet-4', weight: 2 },
          { id: 'm1', providerId: 'dup', model: 'ignored' },
          { id: 'm2', providerId: 'deepseek', model: 'deepseek-chat', disabled: true },
        ],
      },
    ]);

    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({
      id: 'default-coding',
      name: 'Default Coding',
      strategy: 'smart',
      cacheSticky: true,
    });
    expect(parsed[0]?.members).toEqual([
      { id: 'm1', providerId: 'openrouter', model: 'claude-sonnet-4', weight: 2 },
      { id: 'm2', providerId: 'deepseek', model: 'deepseek-chat', disabled: true },
    ]);

    const added = upsertRoutingGroupSetting(parsed, {
      name: 'Default Coding',
      strategy: 'pace',
      cacheSticky: false,
      members: [{ id: 'a', providerId: 'openrouter', model: 'gpt-5', weight: 3 }],
    });
    expect(added.group.id).toBe('default-coding-2');
    expect(added.group.cacheSticky).toBe(false);
    expect(added.groups).toHaveLength(2);

    const updated = upsertRoutingGroupSetting(added.groups, {
      id: 'default-coding-2',
      name: 'Default Coding Updated',
      strategy: 'rotate',
      members: [
        { id: 'a', providerId: 'openrouter', model: 'gpt-5' },
        { id: 'b', providerId: 'zhipu', model: 'glm-5' },
      ],
    });
    expect(updated.groups).toHaveLength(2);
    expect(updated.group.name).toBe('Default Coding Updated');

    const options = routingGroupModelOptions(updated.groups, '路由组');
    expect(options).toEqual([
      {
        provider: 'group',
        model: 'group/default-coding',
        name: 'Default Coding',
        group: '路由组',
        efforts: [],
      },
      {
        provider: 'group',
        model: 'group/default-coding-2',
        name: 'Default Coding Updated',
        group: '路由组',
        efforts: [],
      },
    ]);

    const pruned = pruneProviderFromRoutingGroups(updated.groups, 'openrouter');
    expect(pruned[0]?.members.map((m) => m.providerId)).toEqual(['deepseek']);
    expect(pruned[1]?.members.map((m) => m.providerId)).toEqual(['zhipu']);

    const afterDelete = deleteRoutingGroupSetting(pruned, 'default-coding');
    expect(afterDelete.map((g) => g.id)).toEqual(['default-coding-2']);
  });
});

// ────────────────────────────────────────────────────────────
// 2. RoutingGroupEngine: 5 strategies, sticky cache, cooldown failover
// ────────────────────────────────────────────────────────────

describe('RoutingGroupEngine', () => {
  const providerA = makeProvider({ id: 'p-a', name: 'Provider A' });
  const providerB = makeProvider({ id: 'p-b', name: 'Provider B' });
  const providerC = makeProvider({ id: 'p-c', name: 'Provider C' });
  const providers = new Map<string, ProviderConfig>([
    [providerA.id, providerA],
    [providerB.id, providerB],
    [providerC.id, providerC],
  ]);
  const getProvider = (id: string) => providers.get(id);
  const noCooldown = () => undefined;

  it('implements order, rotate, usage, pace, and smart strategies accurately', () => {
    let now = 10_000;
    const engine = new RoutingGroupEngine({ now: () => now });

    // 1. order
    const orderGroup: RoutingGroupConfig = {
      id: 'g-order',
      name: 'Order',
      strategy: 'order',
      cacheSticky: false,
      members: [
        { id: 'm1', providerId: 'p-a', model: 'm-a', disabled: true },
        { id: 'm2', providerId: 'p-b', model: 'm-b' },
        { id: 'm3', providerId: 'p-c', model: 'm-c' },
      ],
    };
    const orderRes = engine.resolveOrderedMembers(orderGroup, { getProvider, isCoolingDown: noCooldown });
    expect(orderRes.candidates.map((c) => c.member.id)).toEqual(['m2', 'm3']);
    expect(orderRes.skipped).toHaveLength(1);
    expect(orderRes.skipped[0]?.reason).toBe('disabled');

    // 2. rotate
    const rotateGroup: RoutingGroupConfig = {
      id: 'g-rotate',
      name: 'Rotate',
      strategy: 'rotate',
      cacheSticky: false,
      members: [
        { id: 'm1', providerId: 'p-a', model: 'm-a' },
        { id: 'm2', providerId: 'p-b', model: 'm-b' },
        { id: 'm3', providerId: 'p-c', model: 'm-c' },
      ],
    };
    const r1 = engine.resolveOrderedMembers(rotateGroup, { getProvider, isCoolingDown: noCooldown });
    const r2 = engine.resolveOrderedMembers(rotateGroup, { getProvider, isCoolingDown: noCooldown });
    const r3 = engine.resolveOrderedMembers(rotateGroup, { getProvider, isCoolingDown: noCooldown });
    const r4 = engine.resolveOrderedMembers(rotateGroup, { getProvider, isCoolingDown: noCooldown });
    expect([r1, r2, r3, r4].map((r) => r.candidates[0]?.member.id)).toEqual(['m1', 'm2', 'm3', 'm1']);

    // 3. usage
    const usageGroup: RoutingGroupConfig = {
      id: 'g-usage',
      name: 'Usage',
      strategy: 'usage',
      cacheSticky: false,
      members: [
        { id: 'm1', providerId: 'p-a', model: 'm-a' },
        { id: 'm2', providerId: 'p-b', model: 'm-b' },
      ],
    };
    const u1 = engine.resolveOrderedMembers(usageGroup, { getProvider, isCoolingDown: noCooldown });
    expect(u1.candidates[0]?.member.id).toBe('m1');
    engine.recordOutcome({
      group: usageGroup,
      member: u1.candidates[0]!.member,
      provider: u1.candidates[0]!.provider,
      reason: u1.candidates[0]!.reason,
      ok: true,
    });
    const u2 = engine.resolveOrderedMembers(usageGroup, { getProvider, isCoolingDown: noCooldown });
    expect(u2.candidates[0]?.member.id).toBe('m2');

    // 4. pace (weighted ratio recentRequests / weight)
    const paceGroup: RoutingGroupConfig = {
      id: 'g-pace',
      name: 'Pace',
      strategy: 'pace',
      cacheSticky: false,
      members: [
        { id: 'heavy', providerId: 'p-a', model: 'm-a', weight: 3 },
        { id: 'light', providerId: 'p-b', model: 'm-b', weight: 1 },
      ],
    };
    const picks: string[] = [];
    for (let i = 0; i < 4; i++) {
      const res = engine.resolveOrderedMembers(paceGroup, { getProvider, isCoolingDown: noCooldown });
      const chosen = res.candidates[0]!;
      picks.push(chosen.member.id);
      engine.recordOutcome({
        group: paceGroup,
        member: chosen.member,
        provider: chosen.provider,
        reason: chosen.reason,
        ok: true,
      });
    }
    expect(picks.filter((id) => id === 'heavy')).toHaveLength(3);
    expect(picks.filter((id) => id === 'light')).toHaveLength(1);

    // 5. smart (EWMA latency + neutral baseline for unmeasured + gentle weight preference)
    const smartGroup: RoutingGroupConfig = {
      id: 'g-smart',
      name: 'Smart',
      strategy: 'smart',
      cacheSticky: false,
      members: [
        { id: 'slow', providerId: 'p-a', model: 'm-a', weight: 1 },
        { id: 'unmeasured', providerId: 'p-b', model: 'm-b', weight: 1 },
        { id: 'fast', providerId: 'p-c', model: 'm-c', weight: 1 },
      ],
    };
    // Record slow latency for 'slow' (2500ms) -> unmeasured (baseline 1000ms) should outrank 'slow'
    engine.recordOutcome({
      group: smartGroup,
      member: smartGroup.members[0]!,
      provider: providerA,
      reason: 'smart baseline',
      latencyMs: 2_500,
      ok: true,
    });
    const s1 = engine.resolveOrderedMembers(smartGroup, { getProvider, isCoolingDown: noCooldown });
    expect(s1.candidates[0]?.member.id).toBe('unmeasured');
    expect(s1.candidates[2]?.member.id).toBe('slow');

    // Record fast latency for 'fast' (220ms) -> 'fast' should win over both unmeasured and slow
    engine.recordOutcome({
      group: smartGroup,
      member: smartGroup.members[2]!,
      provider: providerC,
      reason: 'smart baseline',
      latencyMs: 220,
      ok: true,
    });
    const s2 = engine.resolveOrderedMembers(smartGroup, { getProvider, isCoolingDown: noCooldown });
    expect(s2.candidates.map((c) => c.member.id)).toEqual(['fast', 'unmeasured', 'slow']);

    // Failed fast call (5ms) should NOT corrupt EWMA and make 'slow' appear fast
    engine.recordOutcome({
      group: smartGroup,
      member: smartGroup.members[0]!,
      provider: providerA,
      reason: 'retry',
      latencyMs: 5,
      status: 500,
      ok: false,
    });
    const s3 = engine.resolveOrderedMembers(smartGroup, { getProvider, isCoolingDown: noCooldown });
    expect(s3.candidates[0]?.member.id).toBe('fast');
    expect(s3.candidates[2]?.member.id).toBe('slow');
  });

  it('enforces Prompt Cache stickiness, TTL expiration, failure clearing, and cooldown failover', () => {
    let now = 100_000;
    const onChange = vi.fn();
    const engine = new RoutingGroupEngine({
      now: () => now,
      stickyTtlMs: 60_000,
      maxTraces: 3,
      onChange,
    });

    const group: RoutingGroupConfig = {
      id: 'sticky-group',
      name: 'Sticky Group',
      strategy: 'rotate',
      cacheSticky: true,
      members: [
        { id: 'm1', providerId: 'p-a', model: 'claude-sonnet-4' },
        { id: 'm2', providerId: 'p-b', model: 'claude-sonnet-4' },
      ],
    };

    const cooldowns = new Map<string, ProviderCooldownStatus>();
    const isCoolingDown = (id: string) => cooldowns.get(id);

    // First call picks m1 and records success for session scope
    const first = engine.resolveOrderedMembers(group, { getProvider, isCoolingDown, scope: 'sess-1' });
    expect(first.candidates[0]?.member.id).toBe('m1');
    expect(first.candidates[0]?.cacheStickyHit).toBe(false);
    engine.recordOutcome({
      group,
      member: first.candidates[0]!.member,
      provider: first.candidates[0]!.provider,
      reason: first.candidates[0]!.reason,
      latencyMs: 300,
      status: 200,
      scope: 'sess-1',
      ok: true,
    });

    // Second call within TTL sticks to m1 despite rotate strategy!
    now += 10_000;
    const second = engine.resolveOrderedMembers(group, { getProvider, isCoolingDown, scope: 'sess-1' });
    expect(second.candidates[0]?.member.id).toBe('m1');
    expect(second.candidates[0]?.cacheStickyHit).toBe(true);
    expect(second.candidates[0]?.reason).toBe('sticky prompt cache');
    expect(second.candidates[1]?.member.id).toBe('m2');

    // If m1 enters cooldown, failover moves to m2 cleanly
    cooldowns.set('p-a', {
      providerId: 'p-a',
      until: now + 30_000,
      reason: 'HTTP 429',
      consecutiveFailures: 1,
    });
    const failover = engine.resolveOrderedMembers(group, { getProvider, isCoolingDown, scope: 'sess-1' });
    expect(failover.candidates.map((c) => c.member.id)).toEqual(['m2']);
    expect(failover.candidates[0]?.cacheStickyHit).toBe(false);
    expect(failover.skipped).toHaveLength(1);

    // If all members are cooling down, fall back to earliest-thawing member
    cooldowns.set('p-b', {
      providerId: 'p-b',
      until: now + 10_000,
      reason: 'HTTP 503',
      consecutiveFailures: 1,
    });
    const allCooled = engine.resolveOrderedMembers(group, { getProvider, isCoolingDown, scope: 'sess-1' });
    expect(allCooled.allCoolingDown).toBe(true);
    expect(allCooled.candidates).toHaveLength(1);
    expect(allCooled.candidates[0]?.member.id).toBe('m2');
    expect(allCooled.skipped).toHaveLength(1);

    // Clear cooldowns, verify failure clears sticky entry
    cooldowns.clear();
    engine.recordOutcome({
      group,
      member: group.members[0]!,
      provider: providerA,
      reason: 'sticky prompt cache',
      status: 500,
      scope: 'sess-1',
      ok: false,
    });
    const afterFailure = engine.resolveOrderedMembers(group, { getProvider, isCoolingDown, scope: 'sess-1' });
    expect(afterFailure.candidates[0]?.cacheStickyHit).toBe(false);

    // Re-stick to m1 then expire TTL
    engine.recordOutcome({
      group,
      member: group.members[0]!,
      provider: providerA,
      reason: 'round-robin rotation',
      status: 200,
      scope: 'sess-1',
      ok: true,
    });
    now += 61_000;
    const afterTtl = engine.resolveOrderedMembers(group, { getProvider, isCoolingDown, scope: 'sess-1' });
    expect(afterTtl.candidates[0]?.cacheStickyHit).toBe(false);

    // Traces are bounded to maxTraces (3) and onChange fired on every recordOutcome
    engine.recordOutcome({
      group,
      member: group.members[1]!,
      provider: providerB,
      reason: 'round-robin rotation',
      status: 200,
      ok: true,
    });
    expect(engine.getRecentDecisions()).toHaveLength(3);
    expect(onChange).toHaveBeenCalledTimes(4);
  });

  it('supports testGroup dry-run and buildGroupViews runtime snapshots', () => {
    const now = 50_000;
    const engine = new RoutingGroupEngine({ now: () => now });
    const group: RoutingGroupConfig = {
      id: 'team-code',
      name: 'Team Code',
      strategy: 'rotate',
      cacheSticky: true,
      members: [
        { id: 'm1', providerId: 'p-a', model: 'claude-sonnet-4' },
        { id: 'm2', providerId: 'p-b', model: 'gpt-5' },
      ],
    };

    const cooldowns = new Map<string, ProviderCooldownStatus>([
      [
        'p-b',
        {
          providerId: 'p-b',
          until: now + 20_000,
          reason: 'HTTP 429',
          consecutiveFailures: 1,
        },
      ],
    ]);
    const isCoolingDown = (id: string) => cooldowns.get(id);

    // Dry-run testGroup does not mutate rotate cursor or traces
    const test1 = engine.testGroup(group, getProvider, isCoolingDown);
    const test2 = engine.testGroup(group, getProvider, isCoolingDown);
    expect(test1.ok).toBe(true);
    expect(test1.decision?.selectedProviderId).toBe('p-a');
    expect(test2.decision?.selectedProviderId).toBe('p-a');
    expect(engine.getRecentDecisions()).toHaveLength(0);

    // Empty group returns ok: false
    const emptyTest = engine.testGroup(
      { ...group, members: [] },
      getProvider,
      isCoolingDown,
    );
    expect(emptyTest.ok).toBe(false);
    expect(emptyTest.error).toBeTruthy();

    // Record outcome and inspect buildGroupViews
    engine.recordOutcome({
      group,
      member: group.members[0]!,
      provider: providerA,
      reason: 'round-robin rotation',
      latencyMs: 420,
      status: 200,
      ok: true,
    });
    const views = engine.buildGroupViews([group], getProvider, isCoolingDown);
    expect(views).toHaveLength(1);
    expect(views[0]?.virtualModelId).toBe('group/team-code');
    expect(views[0]?.lastDecision?.selectedProviderId).toBe('p-a');
    expect(views[0]?.memberStats).toEqual([
      {
        memberId: 'm1',
        providerId: 'p-a',
        model: 'claude-sonnet-4',
        healthy: true,
        latencyMs: 420,
        recentRequests: 1,
        active: true,
      },
      {
        memberId: 'm2',
        providerId: 'p-b',
        model: 'gpt-5',
        healthy: false,
        cooldownUntil: now + 20_000,
        recentRequests: 0,
        active: false,
      },
    ]);
  });
});

// ────────────────────────────────────────────────────────────
// 3. ProviderKeyPool: rotation, order, 429 cooldown + Retry-After
// ────────────────────────────────────────────────────────────

describe('ProviderKeyPool', () => {
  it('rotates keys in rotate mode, preserves order in order mode, and filters disabled/empty slots', () => {
    const pool = new ProviderKeyPool();
    const slots = [
      { id: 'k1', apiKey: 'sk-key-111111111' },
      { id: 'k2', apiKey: '   ' },
      { id: 'k3', apiKey: 'sk-key-333333333', disabled: true },
      { id: 'k4', apiKey: 'sk-key-444444444' },
      { id: 'k5', apiKey: 'sk-key-555555555' },
    ];

    const rotProvider = { id: 'p1', keyRotation: 'rotate' as const };
    expect(pool.selectOrderedKeys(rotProvider, slots).map((s) => s.id)).toEqual(['k1', 'k4', 'k5']);
    expect(pool.selectOrderedKeys(rotProvider, slots).map((s) => s.id)).toEqual(['k4', 'k5', 'k1']);
    expect(pool.selectOrderedKeys(rotProvider, slots).map((s) => s.id)).toEqual(['k5', 'k1', 'k4']);

    const orderProvider = { id: 'p2', keyRotation: 'order' as const };
    expect(pool.selectOrderedKeys(orderProvider, slots).map((s) => s.id)).toEqual(['k1', 'k4', 'k5']);
    expect(pool.selectOrderedKeys(orderProvider, slots).map((s) => s.id)).toEqual(['k1', 'k4', 'k5']);
  });

  it('applies exponential backoff + Retry-After, falls back to earliest thaw, and clears on success/manual reset', () => {
    let now = 1_000_000;
    const onChange = vi.fn();
    const pool = new ProviderKeyPool({
      now: () => now,
      defaultCooldownSeconds: 30,
      onChange,
    });
    const provider = { id: 'p1', keyRotation: 'order' as const };
    const slots = [
      { id: 'k1', apiKey: 'sk-111111111' },
      { id: 'k2', apiKey: 'sk-222222222' },
    ];

    // First failure on k1 with Retry-After: 90 (> 30s base)
    const cd1 = pool.recordKeyFailure('p1', 'k1', 'HTTP 429', { retryAfterHeader: '90' });
    expect(cd1.until).toBe(now + 90_000);
    expect(cd1.consecutiveFailures).toBe(1);
    expect(pool.selectOrderedKeys(provider, slots).map((s) => s.id)).toEqual(['k2']);

    // Second failure on k1 -> exponential backoff 60s, still cooling
    const cd1b = pool.recordKeyFailure('p1', 'k1', 'HTTP 429');
    expect(cd1b.until).toBe(now + 60_000);
    expect(cd1b.consecutiveFailures).toBe(2);

    // Failure on k2 with shorter cooldown (30s) -> all cooling down, k2 thaws earliest
    const cd2 = pool.recordKeyFailure('p1', 'k2', 'HTTP 503');
    expect(cd2.until).toBe(now + 30_000);
    expect(pool.selectOrderedKeys(provider, slots).map((s) => s.id)).toEqual(['k2']);

    // buildSlotViews reflects cooldown state
    const views = pool.buildSlotViews(
      'p1',
      [
        { id: 'k1', label: 'Key 1' },
        { id: 'k2', label: 'Key 2' },
      ],
      new Set(['k1', 'k2']),
    );
    expect(views[0]).toMatchObject({ id: 'k1', hasSecret: true, cooldownUntil: now + 60_000 });
    expect(views[1]).toMatchObject({ id: 'k2', hasSecret: true, cooldownUntil: now + 30_000 });

    // Record success on k1 clears its cooldown immediately
    pool.recordKeySuccess('p1', 'k1');
    expect(pool.getCooldown('p1', 'k1')).toBeUndefined();
    expect(pool.selectOrderedKeys(provider, slots).map((s) => s.id)).toEqual(['k1']);

    // Advance time past k2 cooldown -> auto-expires
    now += 31_000;
    expect(pool.getCooldown('p1', 'k2')).toBeUndefined();
    expect(pool.selectOrderedKeys(provider, slots).map((s) => s.id)).toEqual(['k1', 'k2']);

    // clearCooldown clears per-provider and global entries
    pool.recordKeyFailure('p1', 'k1', 'HTTP 429');
    pool.recordKeyFailure('p2', 'k9', 'HTTP 429');
    expect(pool.clearCooldown('p1')).toBe(true);
    expect(pool.getCooldown('p1', 'k1')).toBeUndefined();
    expect(pool.getCooldown('p2', 'k9')).toBeDefined();
    expect(pool.clearCooldown()).toBe(true);
    expect(pool.getCooldown('p2', 'k9')).toBeUndefined();
    expect(onChange).toHaveBeenCalled();
  });
});

// ────────────────────────────────────────────────────────────
// 4. Model mapping & payload rewrite
// ────────────────────────────────────────────────────────────

describe('matchModelMapping & rewriteModelDetailsInPayload', () => {
  it('prefers exact case-insensitive match over wildcards and longest literal wildcard over shorter', () => {
    const rules = [
      { pattern: '*', target: 'fallback-default' },
      { pattern: 'claude-*', target: 'generic-claude' },
      { pattern: 'claude-opus-4-*', target: 'anthropic/claude-opus-4.6' },
      { pattern: 'CLAUDE-OPUS-4-20250514', target: 'exact-opus-pin' },
      { pattern: '*-mini', target: 'openai/gpt-4.1-mini' },
      { pattern: 'gpt-4.1-*', target: 'openai/gpt-4.1-series' },
    ];

    // Exact match wins over wildcard (case-insensitive)
    expect(matchModelMapping('claude-opus-4-20250514', rules)).toBe('exact-opus-pin');
    // Longer literal wildcard wins (`claude-opus-4-*` len 14 > `claude-*` len 7 > `*` len 0)
    expect(matchModelMapping('claude-opus-4-20260101', rules)).toBe('anthropic/claude-opus-4.6');
    // Regex metacharacter `.` is escaped properly (`gpt-4.1-*` matches `gpt-4.1-nano`, not `gpt-4X1-nano`)
    expect(matchModelMapping('gpt-4.1-nano', rules)).toBe('openai/gpt-4.1-series');
    expect(matchModelMapping('gpt-4X1-nano', rules)).toBe('fallback-default');
    // Suffix wildcard
    expect(matchModelMapping('o4-mini', rules)).toBe('openai/gpt-4.1-mini');
  });

  it('applies modelMapping first in resolveMappedProviderModel and rewriteModelDetailsInPayload even when models is empty', () => {
    const provider = makeProvider({
      id: 'openrouter',
      name: 'OpenRouter',
      models: [],
      modelMapping: [
        { pattern: 'claude-opus-*', target: 'anthropic/claude-opus-4.6' },
        { pattern: 'claude-haiku-*', target: 'anthropic/claude-haiku-4.5' },
      ],
    });

    expect(resolveMappedProviderModel('claude-opus-4-5', provider, 'some-selected')).toBe(
      'anthropic/claude-opus-4.6',
    );

    const rawBody = Buffer.from(
      JSON.stringify({ model: 'claude-haiku-4-5', messages: [{ role: 'user', content: 'hi' }] }),
      'utf8',
    );
    const rewritten = rewriteModelDetailsInPayload(rawBody, provider);
    expect(rewritten.requestModel).toBe('claude-haiku-4-5');
    expect(rewritten.mappedModel).toBe('anthropic/claude-haiku-4.5');
    expect(JSON.parse(rewritten.body.toString('utf8')).model).toBe('anthropic/claude-haiku-4.5');
  });
});

// ────────────────────────────────────────────────────────────
// 5. modelPricing with priceRate
// ────────────────────────────────────────────────────────────

describe('estimateUsageCostUsd with priceRate', () => {
  it('scales estimated USD cost by priceRate (0, 0.5, 1.5) and ignores invalid rates', () => {
    const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
    // claude-sonnet-4: $3/M input + $15/M output = $18.00
    expect(estimateUsageCostUsd('claude-sonnet-4', usage)).toBe(18);
    expect(estimateUsageCostUsd('claude-sonnet-4', usage, 0)).toBe(0);
    expect(estimateUsageCostUsd('claude-sonnet-4', usage, 0.5)).toBe(9);
    expect(estimateUsageCostUsd('claude-sonnet-4', usage, 1.5)).toBe(27);
    expect(estimateUsageCostUsd('claude-sonnet-4', usage, Number.NaN)).toBe(18);
    expect(estimateUsageCostUsd('claude-sonnet-4', usage, -1)).toBe(18);
  });
});

// ────────────────────────────────────────────────────────────
// 6. proxyFetch: createProviderProxyFetch (direct / custom / follow)
// ────────────────────────────────────────────────────────────

describe('createProviderProxyFetch', () => {
  const servers: net.Server[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop();
      if (s) await closeServer(s);
    }
  });

  it('bypasses global and WSL proxies completely in direct mode', async () => {
    let globalProxyHits = 0;
    const globalProxy = http.createServer((_req, res) => {
      globalProxyHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ via: 'global-proxy' }));
    });
    servers.push(globalProxy);
    const globalProxyPort = await listenServer(globalProxy);

    const upstream = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ via: 'direct-upstream' }));
    });
    servers.push(upstream);
    const upstreamPort = await listenServer(upstream);

    const detectWslProxy = vi.fn(async () => new URL(`http://127.0.0.1:${globalProxyPort}`));
    const directFetch = createProviderProxyFetch(
      { proxyMode: 'direct', proxyUrl: `http://127.0.0.1:${globalProxyPort}` },
      () => `http://127.0.0.1:${globalProxyPort}`,
      {
        isElectron: false,
        isWsl: true,
        detectWslProxy,
        bypassLoopback: false,
      },
    );

    const res = await directFetch(`http://127.0.0.1:${upstreamPort}/v1/models`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ via: 'direct-upstream' });
    expect(globalProxyHits).toBe(0);
    expect(detectWslProxy).not.toHaveBeenCalled();
  });

  it('uses per-provider custom proxy in custom mode and global proxy in follow mode', async () => {
    let customProxyHits = 0;
    const customProxy = http.createServer((_req, res) => {
      customProxyHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ via: 'custom-proxy' }));
    });
    servers.push(customProxy);
    const customProxyPort = await listenServer(customProxy);

    let globalProxyHits = 0;
    const globalProxy = http.createServer((_req, res) => {
      globalProxyHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ via: 'global-proxy' }));
    });
    servers.push(globalProxy);
    const globalProxyPort = await listenServer(globalProxy);

    const customFetch = createProviderProxyFetch(
      { proxyMode: 'custom', proxyUrl: `http://127.0.0.1:${customProxyPort}` },
      () => `http://127.0.0.1:${globalProxyPort}`,
      { isElectron: true, isWsl: false },
    );
    const customRes = await customFetch('http://provider.example.test/v1/messages');
    expect(customRes.status).toBe(200);
    expect(await customRes.json()).toEqual({ via: 'custom-proxy' });
    expect(customProxyHits).toBe(1);
    expect(globalProxyHits).toBe(0);

    const followFetch = createProviderProxyFetch(
      { proxyMode: 'follow' },
      () => `http://127.0.0.1:${globalProxyPort}`,
      { isElectron: false, isWsl: false },
    );
    const followRes = await followFetch('http://provider.example.test/v1/messages');
    expect(followRes.status).toBe(200);
    expect(await followRes.json()).toEqual({ via: 'global-proxy' });
    expect(globalProxyHits).toBe(1);
  });
});
