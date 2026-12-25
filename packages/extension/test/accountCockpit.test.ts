import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AccountConfig, AccountView, HostToWebview } from '@harness-deck/shared';
import {
  accountMinRemainingPercent,
  DEFAULT_ACCOUNT_AUTOMATION,
  parseAccountAutomationConfig,
  pickBestAutoSwitchTarget,
} from '../src/accounts/AccountAutomation.ts';
import { inspectOfficialAccount } from '../src/accounts/AccountInspector.ts';
import {
  accountIsolationDir,
  antigravityFallbackTokenPath,
  codebuddyAuthDir,
  SYSTEM_ANTIGRAVITY_LOGGED_OUT_SECRET_KEY,
} from '../src/accounts/AccountIsolation.ts';
import {
  buildAccountsExportJson,
  parseImportedAccountsJson,
} from '../src/accounts/AccountPortability.ts';
import {
  accountSlotSecretKey,
  parseAccountsSetting,
  toggleAccountDisabledSetting,
  upsertAccountSetting,
} from '../src/accounts/AccountStore.ts';
import type { HostPlatform, SecretStore } from '../src/host/HostPlatform.ts';
import { createQuotaHandler } from '../src/host/modules/quotaModule.ts';
import { clearAntigravityQuotaCache, queryAntigravityQuota } from '../src/quota/antigravity.ts';
import { clearCodebuddyQuotaCache } from '../src/quota/codebuddy.ts';
import { authorizeRemoteMessage } from '../src/remote/ScopeGuard.ts';

function makeAccount(id: string, overrides: Partial<AccountView> = {}): AccountView {
  return {
    id,
    backendId: 'antigravity',
    label: id,
    status: 'authenticated',
    ...overrides,
  };
}

describe('AccountStore tags, notes, and disabled state', () => {
  it('persists tags, notes, and disabled flags cleanly and toggles disabled state', () => {
    const { accounts } = upsertAccountSetting([], {
      backendId: 'claude',
      label: '主力号',
      tags: ['主力', 'Team', '主力', '  '],
      notes: '  每月 1 号重置  ',
    });
    expect(accounts).toHaveLength(1);
    expect(accounts[0]!.tags).toEqual(['主力', 'Team']);
    expect(accounts[0]!.notes).toBe('每月 1 号重置');
    expect(accounts[0]!.disabled).toBeUndefined();

    const parsed = parseAccountsSetting(accounts);
    expect(parsed[0]!.tags).toEqual(['主力', 'Team']);
    expect(parsed[0]!.notes).toBe('每月 1 号重置');

    const { accounts: disabledList, target } = toggleAccountDisabledSetting(parsed, parsed[0]!.id, true);
    expect(target?.disabled).toBe(true);
    expect(disabledList[0]!.disabled).toBe(true);

    const { accounts: reEnabled } = toggleAccountDisabledSetting(disabledList, parsed[0]!.id, false);
    expect(reEnabled[0]!.disabled).toBeUndefined();
  });
});

describe('AccountAutomation (cockpit-tools low-quota & expiry auto-switch)', () => {
  it('picks highest-quota healthy backup while skipping disabled, expired, and 3p windows', () => {
    const active = makeAccount('system:antigravity', {
      quota: {
        queriedAt: 1000,
        windows: [
          { kind: 'session', label: 'gemini', usedPercent: 97, remainingPercent: 3 },
          // 3p 窗口应被忽略
          { kind: 'session', label: '3p', usedPercent: 0, remainingPercent: 100 },
        ],
      },
    });
    const disabledHigh = makeAccount('agy-disabled', {
      disabled: true,
      quota: {
        queriedAt: 1000,
        windows: [{ kind: 'session', label: 'gemini', usedPercent: 5, remainingPercent: 95 }],
      },
    });
    const backupMid = makeAccount('agy-mid', {
      quota: {
        queriedAt: 1000,
        windows: [{ kind: 'session', label: 'gemini', usedPercent: 50, remainingPercent: 50 }],
      },
    });
    const backupBest = makeAccount('agy-best', {
      quota: {
        queriedAt: 1000,
        windows: [{ kind: 'session', label: 'gemini', usedPercent: 15, remainingPercent: 85 }],
      },
    });

    expect(accountMinRemainingPercent(active)).toBe(3);

    const cfg = parseAccountAutomationConfig({
      autoSwitchEnabled: true,
      autoSwitchThresholdPercent: 5,
      autoSwitchStrategy: 'highest-quota',
    });

    const decision = pickBestAutoSwitchTarget(
      [active, disabledHigh, backupMid, backupBest],
      'system:antigravity',
      cfg,
    );
    expect(decision).toEqual({ target: backupBest, reason: 'quota-low' });

    // 轮换策略按列表顺序选下一个可用号
    const rrDecision = pickBestAutoSwitchTarget(
      [active, disabledHigh, backupMid, backupBest],
      'system:antigravity',
      { ...cfg, autoSwitchStrategy: 'round-robin' },
    );
    expect(rrDecision).toEqual({ target: backupMid, reason: 'quota-low' });
  });

  it('triggers on expired active account and respects disabled auto-switch config', () => {
    const expired = makeAccount('acc-1', { status: 'expired' });
    const backup = makeAccount('acc-2', { status: 'authenticated' });

    expect(pickBestAutoSwitchTarget([expired, backup], 'acc-1', DEFAULT_ACCOUNT_AUTOMATION)).toBeUndefined();

    const enabled = { ...DEFAULT_ACCOUNT_AUTOMATION, autoSwitchEnabled: true };
    const decision = pickBestAutoSwitchTarget([expired, backup], 'acc-1', enabled);
    expect(decision).toEqual({ target: backup, reason: 'expired' });
  });
});

describe('AccountPortability (Halo JSON & cockpit-tools compatible import/export)', () => {
  it('parses cockpit-tools style JSON with email, refresh_token, group, and platform aliases', () => {
    const raw = JSON.stringify([
      {
        platform: 'agy',
        email: 'pool1@gmail.com',
        refresh_token: '1//0g_refresh_abc',
        access_token: 'ya29.access_xyz',
        group: '主力池',
        note: 'Pro 订阅',
      },
      {
        platform: 'codebuddy-ai',
        name: '国际版账号',
        api_key: 'cb_live_key',
        tags: '团队, 备用',
      },
    ]);

    const { entries, warnings } = parseImportedAccountsJson(raw);
    expect(warnings).toEqual([]);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      backendId: 'antigravity',
      label: 'pool1@gmail.com',
      tags: ['主力池'],
      notes: 'Pro 订阅',
    });
    const slotObj = JSON.parse(entries[0]!.antigravitySlotRaw!) as {
      token: { refresh_token: string; access_token: string };
      email: string;
    };
    expect(slotObj.email).toBe('pool1@gmail.com');
    expect(slotObj.token.refresh_token).toBe('1//0g_refresh_abc');
    expect(slotObj.token.access_token).toBe('ya29.access_xyz');

    expect(entries[1]).toMatchObject({
      backendId: 'codebuddy',
      region: 'ai',
      label: '国际版账号',
      apiKey: 'cb_live_key',
      tags: ['团队', '备用'],
    });

    // 兼容 accounts 为对象字典的导出结构
    const dictParsed = parseImportedAccountsJson(
      JSON.stringify({
        accounts: {
          a1: { email: 'dict@example.com', refresh_token: 'rt_dict' },
        },
      }),
      'antigravity',
    );
    expect(dictParsed.entries).toHaveLength(1);
    expect(dictParsed.entries[0]!.label).toBe('dict@example.com');
  });

  it('exports accounts without secrets by default and includes secrets only when requested', () => {
    const acc: AccountConfig & { identity: string } = {
      id: 'dsh-main',
      backendId: 'dsh',
      label: 'DeepSeek 主号',
      identity: 'sk-12…abcd',
      tags: ['主力'],
      notes: '办公',
      createdAt: 1000,
    };
    const secrets = new Map([['dsh-main', { apiKey: 'sk-secret-value-1234' }]]);

    const safeJson = buildAccountsExportJson([acc], secrets, { includeSecrets: false });
    expect(safeJson).not.toContain('sk-secret-value-1234');

    const fullJson = buildAccountsExportJson([acc], secrets, { includeSecrets: true });
    expect(fullJson).toContain('sk-secret-value-1234');
    const roundtrip = parseImportedAccountsJson(fullJson);
    expect(roundtrip.entries[0]).toMatchObject({
      backendId: 'dsh',
      label: 'DeepSeek 主号',
      apiKey: 'sk-secret-value-1234',
      tags: ['主力'],
      notes: '办公',
    });
  });

  it('allows account import/export/automation messages for operate mobile clients and blocks read-only', () => {
    expect(
      authorizeRemoteMessage('operate', {
        type: 'exportAccounts',
        payload: { requestId: 1, includeSecrets: true },
      }).ok,
    ).toBe(true);
    expect(
      authorizeRemoteMessage('operate', {
        type: 'importAccounts',
        payload: { rawJson: '[]' },
      }).ok,
    ).toBe(true);
    expect(
      authorizeRemoteMessage('operate', {
        type: 'setAccountAutomation',
        payload: { autoSwitchEnabled: true },
      }).ok,
    ).toBe(true);
    expect(
      authorizeRemoteMessage('read-only', {
        type: 'exportAccounts',
        payload: { requestId: 1, includeSecrets: true },
      }).ok,
    ).toBe(false);
    expect(
      authorizeRemoteMessage('read-only', {
        type: 'importAccounts',
        payload: { rawJson: '[]' },
      }).ok,
    ).toBe(false);
    expect(
      authorizeRemoteMessage('read-only', {
        type: 'setAccountAutomation',
        payload: { autoSwitchEnabled: true },
      }).ok,
    ).toBe(false);
  });
});

function createMemorySecrets(): SecretStore & { readonly map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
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

describe('AccountInspector isolation & CodeBuddy false-positive guards', () => {
  it('never falls back to host API key env vars or host ~/.zcode for non-system accounts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hd-insp-iso-'));
    try {
      const storageRoot = join(root, 'storage');
      const secrets = createMemorySecrets();
      const baseEnv = {
        HOME: root,
        ANTHROPIC_API_KEY: 'sk-ant-host-secret',
        OPENAI_API_KEY: 'sk-openai-host-secret',
      };

      // Write host ~/.zcode credentials & legacy auth.json
      await mkdir(join(root, '.zcode', 'v2'), { recursive: true });
      await writeFile(
        join(root, '.zcode', 'v2', 'credentials.json'),
        JSON.stringify({ 'oauth:zai:access_token': 'host-zcode-token' }),
        'utf8',
      );
      await writeFile(
        join(root, '.zcode', 'auth.json'),
        JSON.stringify({ email: 'host@zcode.test' }),
        'utf8',
      );

      // Non-system accounts must stay unauthenticated
      const claudeIso = await inspectOfficialAccount({
        backendId: 'claude',
        accountId: 'claude-2',
        storageRoot,
        baseEnv,
        secrets,
      });
      expect(claudeIso.status).toBe('unauthenticated');

      const codexIso = await inspectOfficialAccount({
        backendId: 'codex',
        accountId: 'codex-2',
        storageRoot,
        baseEnv,
        secrets,
      });
      expect(codexIso.status).toBe('unauthenticated');

      const zcodeIso = await inspectOfficialAccount({
        backendId: 'zcode',
        accountId: 'zcode-2',
        storageRoot,
        baseEnv,
        secrets,
      });
      expect(zcodeIso.status).toBe('unauthenticated');

      // Writing isolated credentials.json makes isolated zcode authenticated
      const isoZcodeDir = accountIsolationDir(storageRoot, 'zcode', 'zcode-2');
      await mkdir(isoZcodeDir, { recursive: true });
      await writeFile(
        join(isoZcodeDir, 'credentials.json'),
        JSON.stringify({ 'oauth:bigmodel:access_token': 'iso-zcode-token' }),
        'utf8',
      );
      const zcodeIsoAuth = await inspectOfficialAccount({
        backendId: 'zcode',
        accountId: 'zcode-2',
        storageRoot,
        baseEnv,
        secrets,
      });
      expect(zcodeIsoAuth.status).toBe('authenticated');
      expect(zcodeIsoAuth.plan).toBe('BigModel');

      // System accounts still recognize host env/files
      const claudeSys = await inspectOfficialAccount({
        backendId: 'claude',
        accountId: 'system:claude',
        storageRoot,
        baseEnv,
        secrets,
      });
      expect(claudeSys.status).toBe('authenticated');
      const codexSys = await inspectOfficialAccount({
        backendId: 'codex',
        accountId: 'system:codex',
        storageRoot,
        baseEnv,
        secrets,
      });
      expect(codexSys.status).toBe('authenticated');
      const zcodeSys = await inspectOfficialAccount({
        backendId: 'zcode',
        accountId: 'system:zcode',
        storageRoot,
        baseEnv,
        secrets,
      });
      expect(zcodeSys.status).toBe('authenticated');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('does not treat arbitrary name field in CodeBuddy settings.json as authenticated', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hd-insp-cb-settings-'));
    try {
      const storageRoot = join(root, 'storage');
      const secrets = createMemorySecrets();
      const isoDir = accountIsolationDir(storageRoot, 'codebuddy', 'cb-2');
      await mkdir(isoDir, { recursive: true });
      await writeFile(join(isoDir, 'settings.json'), JSON.stringify({ name: 'workspace-profile' }), 'utf8');

      const res = await inspectOfficialAccount({
        backendId: 'codebuddy',
        accountId: 'cb-2',
        storageRoot,
        baseEnv: { HOME: root },
        secrets,
      });
      expect(res.status).toBe('unauthenticated');
      expect(res.identity).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('quotaModule CodeBuddy login guard, revision guard, and Antigravity force refresh', () => {
  it('skips CodeBuddy disk auth read/write while a CodeBuddy login is active', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hd-quota-cb-login-'));
    try {
      clearCodebuddyQuotaCache();
      const env = { HOME: root };
      const authDir = codebuddyAuthDir(env);
      await mkdir(authDir, { recursive: true });
      await writeFile(
        join(authDir, 'Tencent-Cloud.coding-copilot.info'),
        JSON.stringify({ auth: { accessToken: 'tok-new-login' }, account: { email: 'new@example.com' } }),
        'utf8',
      );

      const secrets = createMemorySecrets();
      const posted: HostToWebview[] = [];
      let resolvePosted!: () => void;
      const postedDone = new Promise<void>((resolve) => {
        resolvePosted = resolve;
      });
      const inspections = new Map();
      const handler = createQuotaHandler({
        platform: {
          secrets,
          settings: {
            get: <T>(_key: string, def: T) => def,
            getHttpProxy: () => undefined,
          },
        } as unknown as HostPlatform,
        storageRoot: join(root, 'storage'),
        post: (msg) => {
          posted.push(msg);
          if (msg.type === 'quotaFetched') resolvePosted();
        },
        log: () => undefined,
        isQuotaFetchEnabled: () => true,
        getActiveProfile: () => ({ id: 'codebuddy', kind: 'acp', name: 'CodeBuddy' }) as never,
        getTargetBackendId: () => 'codebuddy',
        getProfiles: () => [{ id: 'codebuddy', kind: 'acp', name: 'CodeBuddy' }] as never,
        effectiveProviderFor: () => undefined,
        waitForSwitching: async () => undefined,
        activeOfficialAccountIdForSession: () => 'system:codebuddy',
        readBackendChannels: () => ({}),
        readProviders: () => [],
        readAccounts: () => [],
        processEnv: () => env,
        getLastActiveAntigravityAccountId: () => undefined,
        getLastActiveCodebuddyAccountId: () => 'system:codebuddy',
        getActiveCodebuddyLoginAccountId: () => 'cb-new-2',
        resolveAntigravityCliCommand: async () => undefined,
        accountInspections: inspections,
        lastQuotaFailureLog: new Map(),
        pushAccounts: () => undefined,
        getAccountAutomation: () => DEFAULT_ACCOUNT_AUTOMATION,
        evaluateAutoSwitch: async () => undefined,
        fetchImpl: async () => new Response(null, { status: 401 }),
      });

      handler({ type: 'fetchQuota', payload: { requestId: 1, backendId: 'codebuddy', accountId: 'system:codebuddy' } });
      await postedDone;

      expect(secrets.map.get(accountSlotSecretKey('system:codebuddy'))).toBeUndefined();
      expect(posted[0]?.type).toBe('quotaFetched');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('does not resurrect deleted or superseded account inspections when quota query finishes late', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hd-quota-rev-'));
    try {
      clearAntigravityQuotaCache();
      await mkdir(join(root, '.gemini'), { recursive: true });
      const secrets = createMemorySecrets();
      const inspections = new Map();
      let revision = 1;
      let known = true;
      let releaseQuery!: () => void;
      const queryGate = new Promise<void>((resolve) => {
        releaseQuery = resolve;
      });
      let notifyQueryStarted!: () => void;
      const queryStarted = new Promise<void>((resolve) => {
        notifyQueryStarted = resolve;
      });
      let resolvePosted!: () => void;
      const postedDone = new Promise<void>((resolve) => {
        resolvePosted = resolve;
      });
      const posted: HostToWebview[] = [];
      let pushed = 0;

      const handler = createQuotaHandler({
        platform: {
          secrets,
          settings: {
            get: <T>(_key: string, def: T) => def,
            getHttpProxy: () => undefined,
          },
        } as unknown as HostPlatform,
        storageRoot: join(root, 'storage'),
        post: (msg) => {
          posted.push(msg);
          if (msg.type === 'quotaFetched') resolvePosted();
        },
        log: () => undefined,
        isQuotaFetchEnabled: () => true,
        getActiveProfile: () => ({ id: 'antigravity', kind: 'acp', name: 'Antigravity' }) as never,
        getTargetBackendId: () => 'antigravity',
        getProfiles: () => [{ id: 'antigravity', kind: 'acp', name: 'Antigravity' }] as never,
        effectiveProviderFor: () => undefined,
        waitForSwitching: async () => undefined,
        activeOfficialAccountIdForSession: () => 'system:antigravity',
        readBackendChannels: () => ({}),
        readProviders: () => [],
        readAccounts: () => [],
        processEnv: () => ({ HOME: root }),
        getLastActiveAntigravityAccountId: () => 'system:antigravity',
        getLastActiveCodebuddyAccountId: () => undefined,
        getAccountRevision: () => revision,
        isAccountActiveOrKnown: () => known,
        resolveAntigravityCliCommand: async () => '/fake/agy',
        accountInspections: inspections,
        lastQuotaFailureLog: new Map(),
        pushAccounts: () => {
          pushed += 1;
        },
        getAccountAutomation: () => DEFAULT_ACCOUNT_AUTOMATION,
        evaluateAutoSwitch: async () => undefined,
        runAntigravityUsageCli: async () => {
          notifyQueryStarted();
          await queryGate;
          return JSON.stringify({
            groups: [
              {
                name: 'Gemini',
                buckets: [{ bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.7 }],
              },
            ],
          });
        },
      });

      handler({ type: 'fetchQuota', payload: { requestId: 9, backendId: 'antigravity', accountId: 'system:antigravity' } });
      await queryStarted;
      // Simulate account switch / delete while query is in flight
      revision = 2;
      known = false;
      releaseQuery();
      await postedDone;
      // 让 post() 后的微任务完成以确认未写入 inspection
      await Promise.resolve();
      await Promise.resolve();

      expect(inspections.has('system:antigravity')).toBe(false);
      expect(pushed).toBe(0);
      expect(posted[0]?.type).toBe('quotaFetched');
    } finally {
      clearAntigravityQuotaCache();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('bypasses stale in-flight request when queryAntigravityQuota is called with force: true', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hd-quota-agy-force-'));
    try {
      clearAntigravityQuotaCache();
      await mkdir(join(root, '.gemini'), { recursive: true });
      let call = 0;
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let notifyFirstStarted!: () => void;
      const firstStarted = new Promise<void>((resolve) => {
        notifyFirstStarted = resolve;
      });

      const runCliUsage = async () => {
        call += 1;
        const currentCall = call;
        if (currentCall === 1) {
          notifyFirstStarted();
          await firstGate;
          return JSON.stringify({
            groups: [{ name: 'Gemini', buckets: [{ bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.1 }] }],
          });
        }
        return JSON.stringify({
          groups: [{ name: 'Gemini', buckets: [{ bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.9 }] }],
        });
      };

      const p1 = queryAntigravityQuota({ env: { HOME: root }, cliCommand: '/fake/agy', runCliUsage });
      await firstStarted;
      const p2 = queryAntigravityQuota({ env: { HOME: root }, cliCommand: '/fake/agy', runCliUsage, force: true });
      const r2 = await p2;
      releaseFirst();
      const r1 = await p1;

      expect(call).toBe(2);
      expect(r1?.windows[0]?.remainingPercent).toBe(10);
      expect(r2?.windows[0]?.remainingPercent).toBe(90);

      // Subsequent cached read must retain the forced 90% result, not the late 10% result
      const r3 = await queryAntigravityQuota({ env: { HOME: root }, cliCommand: '/fake/agy', runCliUsage });
      expect(call).toBe(2);
      expect(r3?.windows[0]?.remainingPercent).toBe(90);
    } finally {
      clearAntigravityQuotaCache();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('skips CodeBuddy disk slot write-back when account revision changes or account is no longer valid', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hd-quota-cb-rev-'));
    try {
      clearCodebuddyQuotaCache();
      const env = { HOME: root };
      const authDir = codebuddyAuthDir(env);
      await mkdir(authDir, { recursive: true });
      await writeFile(
        join(authDir, 'Tencent-Cloud.coding-copilot.info'),
        JSON.stringify({ auth: { accessToken: 'tok-stale' }, account: { email: 'stale@example.com' } }),
        'utf8',
      );

      const secrets = createMemorySecrets();
      let rev = 1;
      let calls = 0;
      const posted: HostToWebview[] = [];
      let resolvePosted!: () => void;
      const postedDone = new Promise<void>((resolve) => {
        resolvePosted = resolve;
      });

      const handler = createQuotaHandler({
        platform: {
          secrets,
          settings: {
            get: <T>(_key: string, def: T) => def,
            getHttpProxy: () => undefined,
          },
        } as unknown as HostPlatform,
        storageRoot: join(root, 'storage'),
        post: (msg) => {
          posted.push(msg);
          if (msg.type === 'quotaFetched') resolvePosted();
        },
        log: () => undefined,
        isQuotaFetchEnabled: () => true,
        getActiveProfile: () => ({ id: 'codebuddy', kind: 'acp', name: 'CodeBuddy' }) as never,
        getTargetBackendId: () => 'codebuddy',
        getProfiles: () => [{ id: 'codebuddy', kind: 'acp', name: 'CodeBuddy' }] as never,
        effectiveProviderFor: () => undefined,
        waitForSwitching: async () => undefined,
        activeOfficialAccountIdForSession: () => 'system:codebuddy',
        readBackendChannels: () => ({}),
        readProviders: () => [],
        readAccounts: () => [],
        processEnv: () => env,
        getLastActiveAntigravityAccountId: () => undefined,
        getLastActiveCodebuddyAccountId: () => 'system:codebuddy',
        getAccountRevision: () => {
          calls += 1;
          // 第一次取 revisionBefore 返回 1；之后模拟并发登出/删号变成 2
          if (calls >= 2) rev = 2;
          return rev;
        },
        isAccountActiveOrKnown: () => false,
        resolveAntigravityCliCommand: async () => undefined,
        accountInspections: new Map(),
        lastQuotaFailureLog: new Map(),
        pushAccounts: () => undefined,
        getAccountAutomation: () => DEFAULT_ACCOUNT_AUTOMATION,
        evaluateAutoSwitch: async () => undefined,
        fetchImpl: async () => new Response(null, { status: 401 }),
      });

      handler({ type: 'fetchQuota', payload: { requestId: 2, backendId: 'codebuddy', accountId: 'system:codebuddy' } });
      await postedDone;

      expect(secrets.map.get(accountSlotSecretKey('system:codebuddy'))).toBeUndefined();
      expect(posted[0]?.type).toBe('quotaFetched');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('does not fall back to IDE Antigravity token in quotaModule while system:antigravity is logged out', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hd-quota-agy-logout-'));
    try {
      clearAntigravityQuotaCache();
      const env = { HOME: root };
      const fallbackPath = antigravityFallbackTokenPath(env);
      await mkdir(join(root, '.gemini'), { recursive: true });
      await writeFile(
        fallbackPath,
        JSON.stringify({
          email: 'ide@gmail.com',
          token: { access_token: 'ide-tok', refresh_token: 'ide-ref', expiry: new Date(Date.now() + 3600_000).toISOString() },
        }),
        'utf8',
      );
      const secrets = createMemorySecrets();
      await secrets.store(SYSTEM_ANTIGRAVITY_LOGGED_OUT_SECRET_KEY, '1');
      let cliCalled = false;
      const posted: HostToWebview[] = [];
      let resolvePosted!: () => void;
      const postedDone = new Promise<void>((resolve) => {
        resolvePosted = resolve;
      });

      const handler = createQuotaHandler({
        platform: {
          secrets,
          settings: {
            get: <T>(_key: string, def: T) => def,
            getHttpProxy: () => undefined,
          },
        } as unknown as HostPlatform,
        storageRoot: join(root, 'storage'),
        post: (msg) => {
          posted.push(msg);
          if (msg.type === 'quotaFetched') resolvePosted();
        },
        log: () => undefined,
        isQuotaFetchEnabled: () => true,
        getActiveProfile: () => ({ id: 'antigravity', kind: 'acp', name: 'Antigravity' }) as never,
        getTargetBackendId: () => 'antigravity',
        getProfiles: () => [{ id: 'antigravity', kind: 'acp', name: 'Antigravity' }] as never,
        effectiveProviderFor: () => undefined,
        waitForSwitching: async () => undefined,
        activeOfficialAccountIdForSession: () => 'system:antigravity',
        readBackendChannels: () => ({}),
        readProviders: () => [],
        readAccounts: () => [],
        processEnv: () => env,
        getLastActiveAntigravityAccountId: () => 'system:antigravity',
        getLastActiveCodebuddyAccountId: () => undefined,
        resolveAntigravityCliCommand: async () => '/fake/agy',
        accountInspections: new Map(),
        lastQuotaFailureLog: new Map(),
        pushAccounts: () => undefined,
        getAccountAutomation: () => DEFAULT_ACCOUNT_AUTOMATION,
        evaluateAutoSwitch: async () => undefined,
        runAntigravityUsageCli: async () => {
          cliCalled = true;
          return '{}';
        },
      });

      handler({ type: 'fetchQuota', payload: { requestId: 3, backendId: 'antigravity', accountId: 'system:antigravity' } });
      await postedDone;

      expect(cliCalled).toBe(false);
      expect(secrets.map.get(accountSlotSecretKey('system:antigravity'))).toBeUndefined();
      expect(posted[0]?.type).toBe('quotaFetched');
      if (posted[0]?.type === 'quotaFetched') {
        expect(posted[0].payload.quota).toBeUndefined();
      }
    } finally {
      clearAntigravityQuotaCache();
      await rm(root, { recursive: true, force: true });
    }
  });
});
