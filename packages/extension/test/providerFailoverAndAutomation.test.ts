import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountView, ProviderConfig } from '@harness-deck/shared';
import {
  accountEarliestUpcomingResetMs,
  accountMinRemainingPercent,
  DEFAULT_ACCOUNT_AUTOMATION,
  parseAccountAutomationConfig,
  pickBestAutoSwitchTarget,
} from '../src/accounts/AccountAutomation.ts';
import {
  createAnswerTimeoutController,
  isRetryableStatus,
  parseRetryAfterMs,
  ProviderFailoverPool,
} from '../src/providers/ProviderFailoverPool.ts';

function makeProvider(id: string, overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id,
    name: `Provider ${id}`,
    models: [{ id: 'model-a' }],
    boundBackendIds: [],
    ...overrides,
  };
}

function makeAccount(id: string, overrides: Partial<AccountView> = {}): AccountView {
  return {
    id,
    backendId: 'claude',
    label: id,
    status: 'authenticated',
    ...overrides,
  };
}

describe('ProviderFailoverPool', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('classifies retryable HTTP statuses accurately', () => {
    for (const status of [408, 429, 500, 502, 503, 504, 529]) {
      expect(isRetryableStatus(status)).toBe(true);
    }
    for (const status of [200, 201, 400, 401, 403, 404, 422]) {
      expect(isRetryableStatus(status)).toBe(false);
    }
  });

  it('parses Retry-After header in both delta-seconds and HTTP-date forms', () => {
    const now = Date.UTC(2026, 9, 21, 7, 28, 0);
    expect(parseRetryAfterMs('120', now)).toBe(120_000);
    expect(parseRetryAfterMs(' 1.5 ', now)).toBe(1_500);
    expect(parseRetryAfterMs('0', now)).toBe(0);
    expect(parseRetryAfterMs('Wed, 21 Oct 2026 07:30:00 GMT', now)).toBe(120_000);
    // 过去的 HTTP-date 归零而不返回负数
    expect(parseRetryAfterMs('Wed, 21 Oct 2026 07:20:00 GMT', now)).toBe(0);
    expect(parseRetryAfterMs('', now)).toBeUndefined();
    expect(parseRetryAfterMs('not-a-valid-header', now)).toBeUndefined();
    expect(parseRetryAfterMs('-10', now)).toBeUndefined();
    expect(parseRetryAfterMs(null, now)).toBeUndefined();
    expect(parseRetryAfterMs(undefined, now)).toBeUndefined();
  });

  it('applies exponential backoff capped at 3600s, honors larger Retry-After, and resets on success or clear', () => {
    let clock = 1_800_000_000_000;
    const pool = new ProviderFailoverPool({ now: () => clock });

    // base = 60s -> 60, 120, 240, 480, 960, 960 (exponent capped at 4)
    const expectedSecs = [60, 120, 240, 480, 960, 960];
    for (let i = 0; i < expectedSecs.length; i++) {
      const status = pool.recordFailure('p1', 'HTTP 429', { baseCooldownSeconds: 60 });
      expect(status.consecutiveFailures).toBe(i + 1);
      expect(status.until).toBe(clock + expectedSecs[i]! * 1_000);
      // 推进时钟使冷却自然过期，但没有成功调用，下次失败应继续按指数退避升级
      clock = status.until + 1;
      expect(pool.isCoolingDown('p1')).toBeUndefined();
      expect(pool.listCooldowns()).toEqual([]);
    }

    // 成功后归零连续失败次数与冷却状态
    pool.recordSuccess('p1');
    const afterReset = pool.recordFailure('p1', 'HTTP 503', { baseCooldownSeconds: 60 });
    expect(afterReset.consecutiveFailures).toBe(1);
    expect(afterReset.until).toBe(clock + 60_000);

    // 3600s 上限校验
    const cap1 = pool.recordFailure('p-cap', 'HTTP 502', { baseCooldownSeconds: 1_200 });
    expect(cap1.until).toBe(clock + 1_200_000);
    const cap2 = pool.recordFailure('p-cap', 'HTTP 502', { baseCooldownSeconds: 1_200 });
    expect(cap2.until).toBe(clock + 2_400_000);
    const cap3 = pool.recordFailure('p-cap', 'HTTP 502', { baseCooldownSeconds: 1_200 });
    expect(cap3.until).toBe(clock + 3_600_000);

    // Retry-After 大于计算退避时采纳 Retry-After（支持秒数与 HTTP-date），小于时沿用退避
    const raBigger = pool.recordFailure('p-ra-1', 'HTTP 429', {
      baseCooldownSeconds: 30,
      retryAfterHeader: '180',
    });
    expect(raBigger.until).toBe(clock + 180_000);

    // HTTP-date 精确到秒，将时钟对齐到整秒后再校验解析后的目标截止时间
    clock = Math.ceil(clock / 1_000) * 1_000;
    const futureHttpDate = new Date(clock + 300_000).toUTCString();
    const raDate = pool.recordFailure('p-ra-2', 'HTTP 429', {
      baseCooldownSeconds: 30,
      retryAfterHeader: futureHttpDate,
    });
    expect(raDate.until).toBe(clock + 300_000);

    const raSmaller = pool.recordFailure('p-ra-3', 'HTTP 429', {
      baseCooldownSeconds: 60,
      retryAfterHeader: '10',
    });
    expect(raSmaller.until).toBe(clock + 60_000);

    // 单个清除与全部清除
    expect(pool.listCooldowns().map((c) => c.providerId)).toContain('p1');
    expect(pool.clearCooldown('p1')).toBe(true);
    expect(pool.isCoolingDown('p1')).toBeUndefined();
    expect(pool.clearCooldown()).toBe(true);
    expect(pool.listCooldowns()).toEqual([]);
  });

  it('resolves candidate order with deduplication, cycle prevention, cooldown skipping, and earliest-expiry last resort', () => {
    let clock = 2_000_000_000_000;
    const pool = new ProviderFailoverPool({ now: () => clock });

    const providers = new Map<string, ProviderConfig>([
      ['a', makeProvider('a', { fallbackProviderIds: ['a', 'b', 'c', 'missing-id', 'b'] })],
      ['b', makeProvider('b', { fallbackProviderIds: ['a', 'd'] })],
      ['c', makeProvider('c', { fallbackProviderIds: ['b'] })],
      ['d', makeProvider('d', { fallbackProviderIds: ['a'] })],
    ]);
    const getProvider = (id: string) => providers.get(id);

    // 无冷却时：广度优先去重防环 [a, b, c, d]
    const allReady = pool.resolveCandidateOrder('a', getProvider);
    expect(allReady.candidates.map((p) => p.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(allReady.skippedAttempts).toEqual([]);
    expect(allReady.allCoolingDown).toBe(false);

    // 部分冷却：a 与 c 冷却中，优先返回未冷却的 [b, d]，并记录跳过项
    pool.recordFailure('a', 'HTTP 429', { baseCooldownSeconds: 120 });
    pool.recordFailure('c', 'HTTP 503', { baseCooldownSeconds: 60 });
    const partial = pool.resolveCandidateOrder('a', getProvider);
    expect(partial.candidates.map((p) => p.id)).toEqual(['b', 'd']);
    expect(partial.allCoolingDown).toBe(false);
    expect(partial.skippedAttempts).toEqual([
      {
        providerId: 'a',
        providerName: 'Provider a',
        error: 'Cooling down (HTTP 429)',
        skippedCooldown: true,
      },
      {
        providerId: 'c',
        providerName: 'Provider c',
        error: 'Cooling down (HTTP 503)',
        skippedCooldown: true,
      },
    ]);

    // 全部冷却：b(90s)、d(30s) 也冷却后，返回最早解冻的 d 作为兜底，其余均标记为 skippedCooldown
    pool.recordFailure('b', 'HTTP 502', { baseCooldownSeconds: 90 });
    pool.recordFailure('d', 'Answer timeout', { baseCooldownSeconds: 30 });
    const allCooled = pool.resolveCandidateOrder('a', getProvider);
    expect(allCooled.allCoolingDown).toBe(true);
    expect(allCooled.candidates.map((p) => p.id)).toEqual(['d']);
    expect(allCooled.skippedAttempts.map((s) => s.providerId)).toEqual(['a', 'b', 'c']);
    expect(allCooled.skippedAttempts.every((s) => s.skippedCooldown === true)).toBe(true);

    // 时钟推进 30s 后 d 自动解冻恢复就绪
    clock += 30_000;
    const recovered = pool.resolveCandidateOrder('a', getProvider);
    expect(recovered.allCoolingDown).toBe(false);
    expect(recovered.candidates.map((p) => p.id)).toEqual(['d']);
    expect(recovered.skippedAttempts.map((s) => s.providerId)).toEqual(['a', 'b', 'c']);

    // 单节点全冷却仍提供兜底尝试且不产生多余 skippedAttempts
    const soloMap = new Map<string, ProviderConfig>([['solo', makeProvider('solo')]]);
    pool.recordFailure('solo', 'HTTP 529', { baseCooldownSeconds: 60 });
    const soloRes = pool.resolveCandidateOrder('solo', (id) => soloMap.get(id));
    expect(soloRes.allCoolingDown).toBe(true);
    expect(soloRes.candidates.map((p) => p.id)).toEqual(['solo']);
    expect(soloRes.skippedAttempts).toEqual([]);
  });

  it('aborts stalled pre-first-byte requests via createAnswerTimeoutController and cancels timer on first token or parent abort', () => {
    vi.useFakeTimers();

    // 1. 超过 timeoutMs 未收到首字节 -> 超时中止且 didTimeout() === true
    const ctrl1 = createAnswerTimeoutController(undefined, 5_000);
    expect(ctrl1.signal.aborted).toBe(false);
    expect(ctrl1.didTimeout()).toBe(false);
    vi.advanceTimersByTime(4_999);
    expect(ctrl1.signal.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(ctrl1.signal.aborted).toBe(true);
    expect(ctrl1.didTimeout()).toBe(true);
    ctrl1.dispose();

    // 2. 收到首字节调用 markFirstToken() 后不再超时，但仍响应父级信号中止
    const parent2 = new AbortController();
    const ctrl2 = createAnswerTimeoutController(parent2.signal, 5_000);
    vi.advanceTimersByTime(2_000);
    ctrl2.markFirstToken();
    vi.advanceTimersByTime(60_000);
    expect(ctrl2.signal.aborted).toBe(false);
    expect(ctrl2.didTimeout()).toBe(false);
    parent2.abort('user-stop');
    expect(ctrl2.signal.aborted).toBe(true);
    expect(ctrl2.didTimeout()).toBe(false);
    ctrl2.dispose();

    // 3. 父级信号已提前中止时立即中止且 didTimeout() === false
    const parent3 = new AbortController();
    parent3.abort('already-cancelled');
    const ctrl3 = createAnswerTimeoutController(parent3.signal, 5_000);
    expect(ctrl3.signal.aborted).toBe(true);
    expect(ctrl3.didTimeout()).toBe(false);
    ctrl3.dispose();

    // 4. dispose() 清理计时器且阻止超时触发
    const ctrl4 = createAnswerTimeoutController(undefined, 1_000);
    ctrl4.dispose();
    ctrl4.dispose();
    vi.advanceTimersByTime(5_000);
    expect(ctrl4.signal.aborted).toBe(false);
    expect(ctrl4.didTimeout()).toBe(false);
  });
});

describe('AccountAutomation (expiring-soon strategy & cacheStickySession)', () => {
  it('parses expiring-soon strategy and cacheStickySession with safe defaults', () => {
    expect(DEFAULT_ACCOUNT_AUTOMATION.cacheStickySession).toBe(true);
    expect(parseAccountAutomationConfig(undefined)).toEqual(DEFAULT_ACCOUNT_AUTOMATION);

    const parsedExpiring = parseAccountAutomationConfig({
      autoSwitchEnabled: true,
      autoSwitchThresholdPercent: 10,
      autoSwitchStrategy: 'expiring-soon',
    });
    expect(parsedExpiring.autoSwitchStrategy).toBe('expiring-soon');
    expect(parsedExpiring.cacheStickySession).toBe(true);

    const parsedNonSticky = parseAccountAutomationConfig({
      autoSwitchEnabled: true,
      autoSwitchStrategy: 'round-robin',
      cacheStickySession: false,
    });
    expect(parsedNonSticky.autoSwitchStrategy).toBe('round-robin');
    expect(parsedNonSticky.cacheStickySession).toBe(false);

    const parsedUnknown = parseAccountAutomationConfig({
      autoSwitchStrategy: 'unknown-mode',
    });
    expect(parsedUnknown.autoSwitchStrategy).toBe('highest-quota');
  });

  it('protects Prompt Cache during running or warm-cache sessions on soft low quota, but still switches on 0% or expiry', () => {
    const softLowActive = makeAccount('acc-active', {
      quota: {
        queriedAt: 1_000,
        windows: [{ kind: 'session', label: '5h', usedPercent: 97, remainingPercent: 3 }],
      },
    });
    const hardZeroActive = makeAccount('acc-active', {
      quota: {
        queriedAt: 1_000,
        windows: [{ kind: 'session', label: '5h', usedPercent: 100, remainingPercent: 0 }],
      },
    });
    const expiredActive = makeAccount('acc-active', {
      status: 'expired',
      quota: {
        queriedAt: 1_000,
        windows: [{ kind: 'session', label: '5h', usedPercent: 40, remainingPercent: 60 }],
      },
    });
    const healthyBackup = makeAccount('acc-backup', {
      quota: {
        queriedAt: 1_000,
        windows: [{ kind: 'session', label: '5h', usedPercent: 10, remainingPercent: 90 }],
      },
    });

    const stickyConfig = parseAccountAutomationConfig({
      autoSwitchEnabled: true,
      autoSwitchThresholdPercent: 5,
      autoSwitchStrategy: 'highest-quota',
      cacheStickySession: true,
    });

    // 运行中或热缓存 + 软低配额（3% > 0%）-> 不切号保护 Prompt Cache
    expect(
      pickBestAutoSwitchTarget([softLowActive, healthyBackup], 'acc-active', stickyConfig, {
        isSessionRunning: true,
      }),
    ).toBeUndefined();
    expect(
      pickBestAutoSwitchTarget([softLowActive, healthyBackup], 'acc-active', stickyConfig, {
        hasWarmCache: true,
      }),
    ).toBeUndefined();

    // 硬耗尽（0%）-> 即使运行中/热缓存也立即切号
    expect(
      pickBestAutoSwitchTarget([hardZeroActive, healthyBackup], 'acc-active', stickyConfig, {
        isSessionRunning: true,
        hasWarmCache: true,
      }),
    ).toEqual({ target: healthyBackup, reason: 'quota-low' });

    // 凭据过期 -> 即使热缓存也立即切号
    expect(
      pickBestAutoSwitchTarget([expiredActive, healthyBackup], 'acc-active', stickyConfig, {
        hasWarmCache: true,
      }),
    ).toEqual({ target: healthyBackup, reason: 'expired' });

    // 空闲冷会话 -> 正常触发软低配额切号
    expect(
      pickBestAutoSwitchTarget([softLowActive, healthyBackup], 'acc-active', stickyConfig, {
        isSessionRunning: false,
        hasWarmCache: false,
      }),
    ).toEqual({ target: healthyBackup, reason: 'quota-low' });

    // 关闭 cacheStickySession -> 运行中也允许软低配额切号
    expect(
      pickBestAutoSwitchTarget(
        [softLowActive, healthyBackup],
        'acc-active',
        { ...stickyConfig, cacheStickySession: false },
        { isSessionRunning: true },
      ),
    ).toEqual({ target: healthyBackup, reason: 'quota-low' });
  });

  it('picks earliest upcoming reset window for expiring-soon strategy and falls back to highest quota when resetsAt is missing', () => {
    const now = Date.UTC(2026, 9, 21, 10, 0, 0);
    const active = makeAccount('acc-active', {
      quota: {
        queriedAt: now,
        windows: [{ kind: 'session', label: '5h', usedPercent: 98, remainingPercent: 2 }],
      },
    });
    const soonestNumeric = makeAccount('acc-soonest', {
      quota: {
        queriedAt: now,
        windows: [
          // 3p 内部池即使更早重置也应被忽略
          { kind: 'session', label: '3p', usedPercent: 0, remainingPercent: 100, resetsAt: now + 60_000 },
          { kind: 'session', label: '5h', usedPercent: 40, remainingPercent: 60, resetsAt: now + 30 * 60_000 },
        ],
      },
    });
    const isoResetAccount = makeAccount('acc-iso', {
      quota: {
        queriedAt: now,
        windows: [
          {
            kind: 'session',
            label: '5h',
            usedPercent: 30,
            remainingPercent: 70,
            // 兼容外部传入 ISO 字符串形式 resetAt
            resetAt: new Date(now + 15 * 60_000).toISOString(),
          } as unknown as NonNullable<AccountView['quota']>['windows'][number],
        ],
      },
    });
    const laterHigher = makeAccount('acc-later', {
      quota: {
        queriedAt: now,
        windows: [
          { kind: 'session', label: '5h', usedPercent: 5, remainingPercent: 95, resetsAt: now + 4 * 3_600_000 },
        ],
      },
    });
    const pastResetOnly = makeAccount('acc-past', {
      quota: {
        queriedAt: now,
        windows: [
          { kind: 'session', label: '5h', usedPercent: 10, remainingPercent: 90, resetsAt: now - 60_000 },
        ],
      },
    });
    const noResetMid = makeAccount('acc-no-reset-mid', {
      quota: {
        queriedAt: now,
        windows: [{ kind: 'session', label: '5h', usedPercent: 35, remainingPercent: 65 }],
      },
    });
    const noResetHigh = makeAccount('acc-no-reset-high', {
      quota: {
        queriedAt: now,
        windows: [{ kind: 'session', label: '5h', usedPercent: 15, remainingPercent: 85 }],
      },
    });

    expect(accountEarliestUpcomingResetMs(soonestNumeric, now)).toBe(now + 30 * 60_000);
    expect(accountEarliestUpcomingResetMs(isoResetAccount, now)).toBe(now + 15 * 60_000);
    expect(accountEarliestUpcomingResetMs(pastResetOnly, now)).toBeUndefined();

    const expiringCfg = parseAccountAutomationConfig({
      autoSwitchEnabled: true,
      autoSwitchThresholdPercent: 5,
      autoSwitchStrategy: 'expiring-soon',
    });

    // 1. 有多个未来重置窗口时，选最早重置的（15m 的 ISO 账号优先于 30m 与 4h）
    const d1 = pickBestAutoSwitchTarget(
      [active, laterHigher, soonestNumeric, isoResetAccount, noResetHigh],
      'acc-active',
      expiringCfg,
      { now },
    );
    expect(d1).toEqual({ target: isoResetAccount, reason: 'quota-low' });

    // 2. 相同重置时间时，按剩余额度更高者打破平局
    const sameResetHigher = makeAccount('acc-soonest-higher', {
      quota: {
        queriedAt: now,
        windows: [
          { kind: 'session', label: '5h', usedPercent: 15, remainingPercent: 85, resetsAt: now + 30 * 60_000 },
        ],
      },
    });
    const d2 = pickBestAutoSwitchTarget(
      [active, soonestNumeric, sameResetHigher],
      'acc-active',
      expiringCfg,
      { now },
    );
    expect(d2).toEqual({ target: sameResetHigher, reason: 'quota-low' });

    // 3. 当所有候选均无未来重置时间（缺失或已过期）时，回退到最高剩余额度
    const d3 = pickBestAutoSwitchTarget(
      [active, noResetMid, noResetHigh, pastResetOnly],
      'acc-active',
      expiringCfg,
      { now },
    );
    expect(d3).toEqual({ target: pastResetOnly, reason: 'quota-low' });
  });

  it('returns undefined from accountMinRemainingPercent when all quota windows are non-finite', () => {
    const nonFinite = makeAccount('acc-nan', {
      quota: {
        queriedAt: 1_000,
        windows: [
          { kind: 'session', label: '5h', usedPercent: Number.NaN, remainingPercent: Number.NaN },
          { kind: 'weekly', label: '7d', usedPercent: 0, remainingPercent: Number.POSITIVE_INFINITY },
          { kind: 'session', label: 'alt', usedPercent: 0, remainingPercent: Number.NEGATIVE_INFINITY },
        ],
      },
    });
    expect(accountMinRemainingPercent(nonFinite)).toBeUndefined();

    const mixed = makeAccount('acc-mixed', {
      quota: {
        queriedAt: 1_000,
        windows: [
          { kind: 'session', label: '5h', usedPercent: Number.NaN, remainingPercent: Number.NaN },
          { kind: 'weekly', label: '7d', usedPercent: 60, remainingPercent: 40 },
        ],
      },
    });
    expect(accountMinRemainingPercent(mixed)).toBe(40);
  });
});
