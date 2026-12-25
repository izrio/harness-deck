import { describe, expect, it, vi } from 'vitest';
import type { AccountCheckinStatus, AccountConfig, HostToWebview } from '@harness-deck/shared';
import type { BackendProfile } from '../src/backend/types.ts';
import type { HostPlatform, SecretStore } from '../src/host/HostPlatform.ts';
import { createAccountsMessageHandler } from '../src/host/modules/accountsHandlers.ts';
import { createAccountsProvidersModule } from '../src/host/modules/accountsProvidersModule.ts';
import type { FetchLike } from '../src/providers/proxyFetch.ts';
import { UnifiedTabsModel } from '../src/vm/UnifiedTabs.ts';
import { parseAccountAutomationConfig } from '../src/accounts/AccountAutomation.ts';
import { accountApiKeySecretKey, accountSlotSecretKey } from '../src/accounts/AccountStore.ts';
import {
  CHECKIN_RETRY_FAILED_MS,
  CHECKIN_RETRY_NETWORK_MS,
  CODEBUDDY_CHECKIN_STORAGE_KEY,
  beijingDayString,
  buildCodebuddyCheckinUserAgent,
  nextBeijingMidnightMs,
  parseAccountCheckinRecords,
  performCodebuddyCheckin,
  resolveCodebuddyCheckinEndpoints,
  shouldAutoCheckinAccount,
} from '../src/accounts/CodebuddyCheckin.ts';

function memorySecrets(initial: Record<string, string> = {}): SecretStore {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    get: async (key) => map.get(key),
    store: async (key, value) => {
      map.set(key, value);
    },
    delete: async (key) => {
      map.delete(key);
    },
    onDidChange: () => () => undefined,
  };
}

function makeSlotSnapshot(overrides: {
  accessToken?: unknown;
  uid?: string;
  enterpriseId?: string;
  domain?: string;
} = {}): string {
  return JSON.stringify({
    files: {
      'Tencent-Cloud.coding-copilot.info': JSON.stringify({
        auth: {
          accessToken: 'accessToken' in overrides ? overrides.accessToken : 'cb_test_token_12345678',
          domain: overrides.domain ?? 'www.codebuddy.cn',
        },
        account: {
          uid: overrides.uid ?? 'u-42',
          ...(overrides.enterpriseId ? { enterpriseId: overrides.enterpriseId } : {}),
          email: 'dev@example.com',
        },
      }),
    },
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('CodebuddyCheckin helpers', () => {
  it('computes Beijing day and next midnight across UTC boundary', () => {
    // 2026-12-25 15:59:30 UTC === 2026-12-25 23:59:30 CST
    const beforeMidnight = Date.parse('2026-12-25T15:59:30.000Z');
    expect(beijingDayString(beforeMidnight)).toBe('2026-12-25');
    expect(nextBeijingMidnightMs(beforeMidnight)).toBe(Date.parse('2026-12-25T16:00:00.000Z'));

    // 2026-12-25 16:00:01 UTC === 2026-12-26 00:00:01 CST
    const afterMidnight = Date.parse('2026-12-25T16:00:01.000Z');
    expect(beijingDayString(afterMidnight)).toBe('2026-12-26');
    expect(nextBeijingMidnightMs(afterMidnight)).toBe(Date.parse('2026-12-26T16:00:00.000Z'));
  });

  it('parses and sanitizes persisted check-in records', () => {
    const parsed = parseAccountCheckinRecords({
      'acc-1': { day: '2026-12-25', at: 1000, outcome: 'claimed', credit: 100, streak: 3 },
      'acc-bad-day': { day: 'invalid', at: 1000, outcome: 'done' },
      'acc-bad-outcome': { day: '2026-12-25', at: 1000, outcome: 'bogus' },
    });
    expect(Object.keys(parsed)).toEqual(['acc-1']);
    expect(parsed['acc-1']).toEqual({
      day: '2026-12-25',
      at: 1000,
      outcome: 'claimed',
      credit: 100,
      streak: 3,
    });
  });

  it('evaluates shouldAutoCheckinAccount for each outcome and cooldown', () => {
    const now = Date.parse('2026-12-25T04:00:00.000Z'); // 12:00 CST
    const today = beijingDayString(now);

    expect(shouldAutoCheckinAccount(undefined, now)).toBe(true);
    expect(
      shouldAutoCheckinAccount({ day: '2026-12-24', at: now - 86_400_000, outcome: 'claimed' }, now),
    ).toBe(true);

    for (const outcome of ['claimed', 'done', 'inactive', 'ineligible'] as const) {
      const rec: AccountCheckinStatus = { day: today, at: now - 1000, outcome };
      expect(shouldAutoCheckinAccount(rec, now)).toBe(false);
    }

    // Failed with active cooldown waits; once past retryAfter it is due again
    expect(
      shouldAutoCheckinAccount(
        { day: today, at: now - 1000, outcome: 'failed', retryAfter: now + 60_000 },
        now,
      ),
    ).toBe(false);
    expect(
      shouldAutoCheckinAccount(
        { day: today, at: now - 60_000, outcome: 'failed', retryAfter: now - 1 },
        now,
      ),
    ).toBe(true);
  });

  it('builds Electron check-in user agents for CN and Global builds', () => {
    const cnMac = buildCodebuddyCheckinUserAgent(false, 'darwin');
    expect(cnMac).toContain('Macintosh; Intel Mac OS X 10_15_7');
    expect(cnMac).toContain('WorkBuddy/5.13.2 Chrome/138.0.7204.251 Electron/37.10.3');

    const aiWin = buildCodebuddyCheckinUserAgent(true, 'linux');
    expect(aiWin).toContain('Windows NT 10.0; Win64; x64');
    expect(aiWin).toContain('WorkBuddyAI/5.12.5 workbuddy-ai/5.12.5 Chrome/138.0.7204.251 Electron/37.10.3');
  });

  it('resolves CN, Global, cloud-hosted enterprise, iOA, and explicit endpoints', () => {
    expect(resolveCodebuddyCheckinEndpoints({ domain: 'www.codebuddy.cn' })).toEqual({
      endpoints: ['https://copilot.tencent.com', 'https://www.codebuddy.cn'],
      isOversea: false,
    });
    expect(resolveCodebuddyCheckinEndpoints({ domain: 'www.codebuddy.ai' })).toEqual({
      endpoints: ['https://www.workbuddy.ai', 'https://www.codebuddy.ai'],
      isOversea: true,
    });
    expect(resolveCodebuddyCheckinEndpoints({}, 'ai')).toEqual({
      endpoints: ['https://www.workbuddy.ai', 'https://www.codebuddy.ai'],
      isOversea: true,
    });
    expect(resolveCodebuddyCheckinEndpoints({ domain: 'acme.sso.codebuddy.cn' })).toEqual({
      endpoints: ['https://acme.sso.codebuddy.cn'],
      isOversea: false,
    });
    expect(resolveCodebuddyCheckinEndpoints({ domain: 'tencent.sso.codebuddy.cn' })).toEqual({
      endpoints: ['https://copilot.tencent.com', 'https://www.codebuddy.cn'],
      isOversea: false,
    });
    expect(
      resolveCodebuddyCheckinEndpoints({}, undefined, { CODEBUDDY_BASE_URL: 'https://custom.example.com/' }),
    ).toEqual({
      endpoints: ['https://custom.example.com'],
      isOversea: false,
    });
  });

  it('parses codebuddyAutoCheckin in AccountAutomationConfig', () => {
    expect(parseAccountAutomationConfig({}).codebuddyAutoCheckin).toBe(false);
    expect(parseAccountAutomationConfig({ codebuddyAutoCheckin: true }).codebuddyAutoCheckin).toBe(true);
  });
});

describe('performCodebuddyCheckin', () => {
  const fixedNow = () => Date.parse('2026-12-25T02:00:00.000Z'); // 10:00 CST

  it('claims daily credits when active and unchecked, sending expected headers', async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const fetchImpl: FetchLike = async (input, init) => {
      const url = String(input);
      calls.push({ url, headers: (init?.headers as Record<string, string>) ?? {} });
      if (url.endsWith('/v2/billing/meter/checkin-activity-status')) {
        return jsonResponse({ code: 0, data: { active: true, today_checked_in: false } });
      }
      if (url.endsWith('/v2/billing/meter/daily-checkin')) {
        return jsonResponse({
          code: 0,
          data: { credit: 100, streak_days: 5, message: 'Claimed 100 credits' },
        });
      }
      throw new Error(`unexpected url: ${url}`);
    };

    const secrets = memorySecrets({
      [accountSlotSecretKey('cb-1')]: makeSlotSnapshot({
        uid: 'uid-99',
        enterpriseId: 'ent-7',
        domain: 'www.codebuddy.cn',
      }),
    });

    const result = await performCodebuddyCheckin({
      accountId: 'cb-1',
      env: {},
      secrets,
      fetchImpl,
      now: fixedNow,
      platform: 'darwin',
      retryDelaysMs: [0, 0],
    });

    expect(result.status).toEqual({
      day: '2026-12-25',
      at: fixedNow(),
      outcome: 'claimed',
      credit: 100,
      streak: 5,
      message: 'Claimed 100 credits',
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe('https://copilot.tencent.com/v2/billing/meter/checkin-activity-status');
    expect(calls[1]!.url).toBe('https://copilot.tencent.com/v2/billing/meter/daily-checkin');
    expect(calls[0]!.headers.Authorization).toBe('Bearer cb_test_token_12345678');
    expect(calls[0]!.headers['X-User-Id']).toBe('uid-99');
    expect(calls[0]!.headers['X-Domain']).toBe('www.codebuddy.cn');
    expect(calls[0]!.headers['X-Product']).toBe('SaaS');
    expect(calls[0]!.headers['X-IDE-Type']).toBe('WorkBuddy');
    expect(calls[0]!.headers['X-Enterprise-Id']).toBe('ent-7');
    expect(calls[0]!.headers['X-Tenant-Id']).toBe('ent-7');
    expect(calls[0]!.headers['User-Agent']).toContain('WorkBuddy/5.13.2');
  });

  it('returns done without calling daily-checkin when today_checked_in is true', async () => {
    const fetchSpy = vi.fn<FetchLike>(async (input) => {
      const url = String(input);
      if (url.endsWith('/v2/billing/meter/checkin-activity-status')) {
        return jsonResponse({ code: 0, data: { active: true, today_checked_in: true, today_credit: 60 } });
      }
      throw new Error(`should not call ${url}`);
    });

    const result = await performCodebuddyCheckin({
      accountId: 'cb-1',
      env: {},
      secrets: memorySecrets(),
      rawTokenJson: makeSlotSnapshot(),
      fetchImpl: fetchSpy,
      now: fixedNow,
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(result.status).toMatchObject({ outcome: 'done', credit: 60 });
  });

  it('returns inactive when activity is not active', async () => {
    const fetchImpl: FetchLike = async () => jsonResponse({ code: 0, data: { active: false } });
    const result = await performCodebuddyCheckin({
      accountId: 'cb-1',
      env: {},
      secrets: memorySecrets(),
      rawTokenJson: makeSlotSnapshot(),
      fetchImpl,
      now: fixedNow,
    });
    expect(result.status.outcome).toBe('inactive');
  });

  it('maps API codes 1001, 1002, 1003 on daily-checkin to done, ineligible, inactive', async () => {
    for (const [code, expected] of [
      [1001, 'done'],
      [1002, 'ineligible'],
      [1003, 'inactive'],
    ] as const) {
      const fetchImpl: FetchLike = async (input) => {
        if (String(input).endsWith('/checkin-activity-status')) {
          return jsonResponse({ code: 0, data: { active: true, today_checked_in: false } });
        }
        return jsonResponse({ code, msg: `code ${code}` });
      };
      const result = await performCodebuddyCheckin({
        accountId: 'cb-1',
        env: {},
        secrets: memorySecrets(),
        rawTokenJson: makeSlotSnapshot(),
        fetchImpl,
        now: fixedNow,
        retryDelaysMs: [0, 0],
      });
      expect(result.status.outcome).toBe(expected);
    }
  });

  it('classifies 401 on daily-checkin as ineligible when resource summary succeeds', async () => {
    const fetchImpl: FetchLike = async (input) => {
      const url = String(input);
      if (url.endsWith('/checkin-activity-status')) {
        return jsonResponse({ code: 0, data: { active: true, today_checked_in: false } });
      }
      if (url.endsWith('/daily-checkin')) {
        return jsonResponse({ code: 401, msg: 'unauthorized' }, 401);
      }
      if (url.endsWith('/billing/meter/get-user-resource-summary')) {
        return jsonResponse({ code: 0, data: { total: 100 } }, 200);
      }
      throw new Error(`unexpected url: ${url}`);
    };

    const result = await performCodebuddyCheckin({
      accountId: 'cb-1',
      env: {},
      secrets: memorySecrets(),
      rawTokenJson: makeSlotSnapshot(),
      fetchImpl,
      now: fixedNow,
      retryDelaysMs: [0, 0],
    });
    expect(result.status.outcome).toBe('ineligible');
    expect(result.status.message).toContain('desktop app');
  });

  it('retries transient 5xx failures up to retryDelaysMs length and succeeds', async () => {
    let claimAttempts = 0;
    const fetchImpl: FetchLike = async (input) => {
      const url = String(input);
      if (url.endsWith('/checkin-activity-status')) {
        return jsonResponse({ code: 0, data: { active: true, today_checked_in: false } });
      }
      claimAttempts += 1;
      if (claimAttempts < 3) {
        return jsonResponse({ code: 10000, msg: 'temporary error' }, 502);
      }
      return jsonResponse({ code: 0, data: { credit: 80 } });
    };

    const result = await performCodebuddyCheckin({
      accountId: 'cb-1',
      env: {},
      secrets: memorySecrets(),
      rawTokenJson: makeSlotSnapshot(),
      fetchImpl,
      now: fixedNow,
      retryDelaysMs: [0, 0],
    });
    expect(claimAttempts).toBe(3);
    expect(result.status).toMatchObject({ outcome: 'claimed', credit: 80 });
  });

  it('sets retryAfter to next Beijing midnight when blocked for security reasons without retrying', async () => {
    let claimAttempts = 0;
    const fetchImpl: FetchLike = async (input) => {
      if (String(input).endsWith('/checkin-activity-status')) {
        return jsonResponse({ code: 0, data: { active: true, today_checked_in: false } });
      }
      claimAttempts += 1;
      return jsonResponse(
        { code: 10000, msg: 'This check-in was blocked for security reasons. Please try again later.' },
        500,
      );
    };

    const result = await performCodebuddyCheckin({
      accountId: 'cb-1',
      env: {},
      secrets: memorySecrets(),
      rawTokenJson: makeSlotSnapshot(),
      fetchImpl,
      now: fixedNow,
      retryDelaysMs: [0, 0],
    });
    expect(claimAttempts).toBe(1);
    expect(result.status.outcome).toBe('failed');
    expect(result.status.retryAfter).toBe(nextBeijingMidnightMs(fixedNow()));
  });

  it('falls back to secondary endpoint when primary returns 404 on status check', async () => {
    const urls: string[] = [];
    const fetchImpl: FetchLike = async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.startsWith('https://www.workbuddy.ai/')) {
        return new Response('Not Found', { status: 404 });
      }
      if (url === 'https://www.codebuddy.ai/v2/billing/meter/checkin-activity-status') {
        return jsonResponse({ code: 0, data: { active: true, today_checked_in: false } });
      }
      if (url === 'https://www.codebuddy.ai/v2/billing/meter/daily-checkin') {
        return jsonResponse({ code: 0, data: { credit: 50 } });
      }
      throw new Error(`unexpected url: ${url}`);
    };

    const account: AccountConfig = {
      id: 'cb-ai',
      backendId: 'codebuddy',
      label: 'Global',
      region: 'ai',
      createdAt: 1,
    };
    const result = await performCodebuddyCheckin({
      accountId: account.id,
      account,
      env: {},
      secrets: memorySecrets(),
      rawTokenJson: makeSlotSnapshot({ domain: 'www.codebuddy.ai' }),
      fetchImpl,
      now: fixedNow,
      retryDelaysMs: [0, 0],
    });
    expect(result.status).toMatchObject({ outcome: 'claimed', credit: 50 });
    expect(urls).toEqual([
      'https://www.workbuddy.ai/v2/billing/meter/checkin-activity-status',
      'https://www.codebuddy.ai/v2/billing/meter/checkin-activity-status',
      'https://www.codebuddy.ai/v2/billing/meter/daily-checkin',
    ]);
  });

  it('returns ineligible for API Key accounts and encrypted desktop tokens without network calls', async () => {
    const fetchSpy = vi.fn<FetchLike>();

    const apiKeyResult = await performCodebuddyCheckin({
      accountId: 'cb-key',
      env: {},
      secrets: memorySecrets({ [accountApiKeySecretKey('cb-key')]: 'cb_live_key_123' }),
      fetchImpl: fetchSpy,
      now: fixedNow,
    });
    expect(apiKeyResult.status.outcome).toBe('ineligible');
    expect(fetchSpy).not.toHaveBeenCalled();

    const encryptedResult = await performCodebuddyCheckin({
      accountId: 'cb-enc',
      env: {},
      secrets: memorySecrets(),
      rawTokenJson: makeSlotSnapshot({ accessToken: { iv: 'abc', data: 'xyz' } }),
      fetchImpl: fetchSpy,
      now: fixedNow,
    });
    expect(encryptedResult.status.outcome).toBe('ineligible');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('redacts tokens from error responses and uses network backoff on fetch failures', async () => {
    const secretToken = 'super_secret_token_999999';
    const htmlErrFetch: FetchLike = async () =>
      new Response(`<html><body>Error with ${secretToken} and Bearer abcdefgh123</body></html>`, {
        status: 403,
      });

    const htmlRes = await performCodebuddyCheckin({
      accountId: 'cb-1',
      env: {},
      secrets: memorySecrets(),
      rawTokenJson: makeSlotSnapshot({ accessToken: secretToken }),
      fetchImpl: htmlErrFetch,
      now: fixedNow,
    });
    expect(htmlRes.status.outcome).toBe('failed');
    expect(htmlRes.status.message).not.toContain(secretToken);
    expect(htmlRes.status.message).not.toContain('abcdefgh123');
    expect(htmlRes.status.retryAfter).toBe(fixedNow() + CHECKIN_RETRY_FAILED_MS);

    const netErrFetch: FetchLike = async () => {
      throw new Error('ECONNRESET');
    };
    const netRes = await performCodebuddyCheckin({
      accountId: 'cb-1',
      env: {},
      secrets: memorySecrets(),
      rawTokenJson: makeSlotSnapshot(),
      fetchImpl: netErrFetch,
      now: fixedNow,
    });
    expect(netRes.networkError).toBe(true);
    expect(netRes.status.outcome).toBe('failed');
    expect(netRes.status.retryAfter).toBe(fixedNow() + CHECKIN_RETRY_NETWORK_MS);
  });
});

describe('CodeBuddy check-in host module integration', () => {
  it('runs checkinAccount, exposes checkin in accountsState, toggles auto-checkin, and clears on logout', async () => {
    const settingsMap = new Map<string, unknown>([
      [
        'accounts',
        [
          {
            id: 'cb-custom',
            backendId: 'codebuddy',
            label: 'Work Account',
            region: 'cn',
            createdAt: 1,
          } satisfies AccountConfig,
        ],
      ],
    ]);
    const globalStateMap = new Map<string, unknown>();
    const secrets = memorySecrets({
      [accountSlotSecretKey('cb-custom')]: makeSlotSnapshot({ domain: 'www.codebuddy.cn' }),
    });
    const posted: HostToWebview[] = [];
    const platform = {
      hostKind: 'vscode',
      extensionVersion: '0.32.0',
      storageRoot: '/tmp/halo-checkin-test',
      settings: {
        get: <T,>(k: string, def: T): T => (settingsMap.has(k) ? (settingsMap.get(k) as T) : def),
        update: async (k: string, v: unknown) => {
          if (v === undefined) settingsMap.delete(k);
          else settingsMap.set(k, v);
        },
        getHttpProxy: () => undefined,
        onDidChange: () => () => undefined,
      },
      globalState: {
        get: <T,>(k: string, def?: T): T | undefined =>
          globalStateMap.has(k) ? (globalStateMap.get(k) as T) : def,
        update: async (k: string, v: unknown) => {
          if (v === undefined) globalStateMap.delete(k);
          else globalStateMap.set(k, v);
        },
      },
      secrets,
    } as unknown as HostPlatform;

    let dailyClaims = 0;
    const fetchImpl: FetchLike = async (input) => {
      const url = String(input);
      if (url.endsWith('/v2/billing/meter/checkin-activity-status')) {
        return jsonResponse({ code: 0, data: { active: true, today_checked_in: dailyClaims > 0, today_credit: 100 } });
      }
      if (url.endsWith('/v2/billing/meter/daily-checkin')) {
        dailyClaims += 1;
        return jsonResponse({ code: 0, data: { credit: 100, streak_days: 4 } });
      }
      return jsonResponse({ code: 0, data: {} });
    };

    const profiles: readonly BackendProfile[] = [
      { id: 'codebuddy', name: 'CodeBuddy', kind: 'codebuddy' },
      { id: 'claude', name: 'Claude Code', kind: 'claude' },
    ];
    const unifiedTabs = new UnifiedTabsModel({ load: () => undefined, save: () => undefined });
    const mod = createAccountsProvidersModule({
      platform,
      storageRoot: '/tmp/halo-checkin-test',
      post: (msg) => posted.push(msg),
      log: () => undefined,
      processEnv: (extra) => ({ HOME: '/tmp/nonexistent-home-for-checkin-test', ...extra }),
      getWorkspacePath: () => '/tmp',
      getProfiles: () => profiles,
      getActive: () => undefined,
      getManagedBackend: () => undefined,
      getAllManagedForBackend: () => [],
      getAllLiveManagedBackends: () => [],
      isBackendRunningTurn: () => false,
      unifiedTabs,
      getCachedExecutableCommand: () => undefined,
      isQuotaFetchEnabled: () => false,
      writeSetting: async (_sub, key, value) => {
        await platform.settings.update(key, value);
      },
      pushBackends: () => undefined,
      scheduleHubPush: () => undefined,
      syncManagedBackendsForChannelChange: () => undefined,
      dispatchWebviewMessage: () => undefined,
      checkinFetchImpl: fetchImpl,
    });

    const handle = createAccountsMessageHandler({
      platform,
      storageRoot: '/tmp/halo-checkin-test',
      post: (msg) => posted.push(msg),
      processEnv: (extra) => ({ HOME: '/tmp/nonexistent-home-for-checkin-test', ...extra }),
      writeSetting: async (_sub, key, value) => {
        await platform.settings.update(key, value);
      },
      getProfiles: () => profiles,
      getActive: () => undefined,
      getManagedBackend: () => undefined,
      getAllManagedForBackend: () => [],
      isBackendRunningTurn: () => false,
      isPerSessionProcessBackend: () => true,
      readAccounts: mod.readAccounts,
      readProviders: mod.readProviders,
      readBackendChannels: mod.readBackendChannels,
      readProtocolGatewayEnabled: mod.readProtocolGatewayEnabled,
      readSceneProfiles: mod.readSceneProfiles,
      saveSceneProfiles: mod.saveSceneProfiles,
      readSystemAccountLabels: mod.readSystemAccountLabels,
      saveSystemAccountLabel: mod.saveSystemAccountLabel,
      readHiddenSystemAccounts: mod.readHiddenSystemAccounts,
      setSystemAccountHidden: mod.setSystemAccountHidden,
      nextAutoAccountLabel: mod.nextAutoAccountLabel,
      currentSlotOwner: mod.currentSlotOwner,
      activeSessionRefFor: mod.activeSessionRefFor,
      channelSignatureFor: mod.channelSignatureFor,
      boundProviderSignatureFor: mod.boundProviderSignatureFor,
      captureChannelRollback: () => async () => undefined,
      accountInspections: mod.accountInspections,
      refreshingAccountIds: mod.refreshingAccountIds,
      sessionChannels: mod.sessionChannels,
      accountAuthFlow: mod.accountAuthFlow,
      unifiedTabs,
      getAccountAutomation: mod.getAccountAutomation,
      persistAccountAutomation: mod.persistAccountAutomation,
      syncAccountAutoRefreshTimer: mod.syncAccountAutoRefreshTimer,
      syncCodebuddyCheckinTimer: mod.syncCodebuddyCheckinTimer,
      runAccountCheckin: mod.runAccountCheckin,
      clearAccountCheckinRecord: mod.clearAccountCheckinRecord,
      bumpAccountRevision: mod.bumpAccountRevision,
      inspectOneAccount: mod.inspectOneAccount,
      refreshAccountInspections: mod.refreshAccountInspections,
      evaluateAutoSwitch: mod.evaluateAutoSwitch,
      pushAccounts: mod.pushAccounts,
      pushProviders: mod.pushProviders,
      pushBackends: () => undefined,
      syncManagedBackendsForChannelChange: () => undefined,
      enqueueBackendTransition: async (op) => {
        await op();
      },
      stopAndDeleteManagedBackend: async () => undefined,
      activateBackend: async () => undefined,
      setLastActiveAntigravityAccountId: mod.setLastActiveAntigravityAccountId,
      setLastActiveCodebuddyAccountId: mod.setLastActiveCodebuddyAccountId,
      withUnifiedTabs: (s) => s,
      executeCommand: async () => undefined,
    });

    try {
      // 1. Trigger single-account check-in
      expect(handle({ type: 'checkinAccount', payload: { id: 'cb-custom', backendId: 'codebuddy' } })).toBe(true);
      await vi.waitFor(() => {
        const view = mod.accountsState().items.find((a) => a.id === 'cb-custom');
        expect(view?.checkin?.outcome).toBe('claimed');
      });
      const item = mod.accountsState().items.find((a) => a.id === 'cb-custom');
      expect(item?.checkin).toMatchObject({ outcome: 'claimed', credit: 100, streak: 4 });
      expect(globalStateMap.get(CODEBUDDY_CHECKIN_STORAGE_KEY)).toBeDefined();
      expect(posted.some((m) => m.type === 'toast' && m.payload.level === 'info')).toBe(true);

      // 2. Toggle codebuddyAutoCheckin on
      expect(handle({ type: 'setAccountAutomation', payload: { codebuddyAutoCheckin: true } })).toBe(true);
      await vi.waitFor(() => {
        expect(mod.accountsState().automation?.codebuddyAutoCheckin).toBe(true);
      });

      // 3. Logout clears persisted check-in status for that account
      expect(handle({ type: 'logoutAccount', payload: { id: 'cb-custom' } })).toBe(true);
      await vi.waitFor(() => {
        expect(mod.accountsState().items.find((a) => a.id === 'cb-custom')?.checkin).toBeUndefined();
      });
    } finally {
      await mod.dispose();
    }
  });
});
