import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'vitest';
import type { ProviderConfig } from '@harness-deck/shared';
import {
  MAX_ACCOUNT_ID_LENGTH,
  accountApiKeySecretKey,
  accountSlotSecretKey,
  activeOfficialAccountId,
  deleteAccountSetting,
  effectiveProviderForBackend,
  maskSecretValue,
  normalizeAccountId,
  parseAccountsSetting,
  parseBackendChannelsSetting,
  resolveBackendChannel,
  setBackendChannelSetting,
  systemAccountId,
  upsertAccountSetting,
} from '../src/accounts/AccountStore.ts';
import {
  accountIsolationDir,
  accountStripEnvKeys,
  antigravityAccountIsolationPaths,
  antigravityFallbackTokenPath,
  antigravityPrimaryTokenPath,
  antigravityQuotaEnvForAccount,
  antigravityTokensSameAccount,
  buildAccountIsolationSpec,
  clearAccountCredentials,
  clearCodebuddyDiskAuth,
  codebuddyAuthDir,
  codebuddyInternetEnvForRegion,
  ensureZcodeManagedSecretFile,
  isHeadlessLinuxCredentialEnv,
  prepareAccountLaunchPatch,
  removeIsolatedAccountData,
  resolveZcodeCredentialsPath,
  safeSegment,
  switchAntigravityCredentialSlot,
  switchCodebuddyCredentialSlot,
  syncActiveAntigravitySlotFromDisk,
  SYSTEM_ANTIGRAVITY_LOGGED_OUT_SECRET_KEY,
} from '../src/accounts/AccountIsolation.ts';
import { parseImportedAccountsJson } from '../src/accounts/AccountPortability.ts';
import { pruneDeletedReferencesFromProfiles, upsertSceneProfile } from '../src/accounts/SceneProfileStore.ts';
import { SessionChannelStore } from '../src/accounts/SessionIsolationStore.ts';
import { isCustomIsolatedAccountTarget, processEnvWithProxy } from '../src/backend/host.ts';
import { decodeJwtPayloadUnsafe, inspectOfficialAccount } from '../src/accounts/AccountInspector.ts';
import type { SecretStore } from '../src/host/HostPlatform.ts';

function memorySecrets(): SecretStore & { readonly map: Map<string, string> } {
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

function makeFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.signature`;
}

describe('AccountStore', () => {
  const sampleProvider: ProviderConfig = {
    id: 'volc',
    name: 'Volcengine',
    anthropicUrl: 'https://ark.example.com/anthropic',
    openaiChatUrl: 'https://ark.example.com/v3',
    models: [{ id: 'model-a', name: 'Model A' }],
    boundBackendIds: ['claude'],
  };

  it('supports adding, updating, deduplicating, and deleting official accounts', () => {
    const first = upsertAccountSetting([], { backendId: 'claude', label: 'Work Max' }, () => 1000);
    assert.equal(first.accounts.length, 1);
    assert.equal(first.account.id, 'claude-work-max');

    // 同名新增自动加后缀避免冲突
    const second = upsertAccountSetting(first.accounts, { backendId: 'claude', label: 'Work Max' }, () => 2000);
    assert.equal(second.accounts.length, 2);
    assert.equal(second.account.id, 'claude-work-max-2');

    // 更新已有账号保留 createdAt 与 id
    const updated = upsertAccountSetting(
      second.accounts,
      { id: first.account.id, backendId: 'claude', label: 'Work Max Pro', isolateSessions: true },
      () => 3000,
    );
    assert.equal(updated.accounts.length, 2);
    assert.equal(updated.account.createdAt, 1000);
    assert.equal(updated.account.isolateSessions, true);

    // 删除正被激活路由引用的账号时自动回退到本机默认官方账号
    const channels = setBackendChannelSetting({}, 'claude', { mode: 'official', accountId: first.account.id });
    const removed = deleteAccountSetting(updated.accounts, channels, first.account.id);
    assert.equal(removed.accounts.length, 1);
    assert.deepEqual(removed.channels.claude, { mode: 'official', accountId: systemAccountId('claude') });
  });

  it('keeps backward compatibility with legacy provider boundBackendIds while allowing official switching', () => {
    const { accounts, account } = upsertAccountSetting([], { backendId: 'claude', label: 'Personal' }, () => 1000);

    // 未显式设置 backendChannels 时，自动兼容旧配置里绑定的服务商
    const legacyBinding = resolveBackendChannel('claude', {}, [sampleProvider], accounts);
    assert.deepEqual(legacyBinding, { mode: 'provider', providerId: 'volc' });
    assert.equal(effectiveProviderForBackend('claude', {}, [sampleProvider], accounts)?.id, 'volc');

    // 显式切到官方账号后，即使服务商配置仍保留 boundBackendIds，也不再走服务商代理
    const switchedToOfficial = setBackendChannelSetting({}, 'claude', { mode: 'official', accountId: account.id });
    assert.deepEqual(resolveBackendChannel('claude', switchedToOfficial, [sampleProvider], accounts), {
      mode: 'official',
      accountId: account.id,
    });
    assert.equal(effectiveProviderForBackend('claude', switchedToOfficial, [sampleProvider], accounts), undefined);
    assert.equal(activeOfficialAccountId('claude', switchedToOfficial, [sampleProvider], accounts), account.id);

    // 随时可再切回服务商
    const switchedBack = setBackendChannelSetting(switchedToOfficial, 'claude', { mode: 'provider', providerId: 'volc' });
    assert.equal(effectiveProviderForBackend('claude', switchedBack, [sampleProvider], accounts)?.id, 'volc');
    assert.equal(activeOfficialAccountId('claude', switchedBack, [sampleProvider], accounts), undefined);
  });

  it('parses settings safely and masks secrets', () => {
    const parsedAccounts = parseAccountsSetting([
      { id: 'system:claude', backendId: 'claude', label: 'Bad System Override' },
      { id: 'acc-1', backendId: 'codex', label: 'Team', region: 'invalid', createdAt: 1234 },
      { id: 'acc-2', backendId: 'codebuddy', label: 'Intl', region: 'ai', isolateSessions: true },
    ]);
    assert.equal(parsedAccounts.length, 2);
    assert.equal(parsedAccounts[0]?.region, undefined);
    assert.equal(parsedAccounts[1]?.region, 'ai');

    const parsedChannels = parseBackendChannelsSetting({
      claude: { mode: 'official', accountId: 'acc-1' },
      codex: { mode: 'provider', providerId: 'volc' },
      bad: { mode: 'provider' },
    });
    assert.deepEqual(parsedChannels, {
      claude: { mode: 'official', accountId: 'acc-1' },
      codex: { mode: 'provider', providerId: 'volc' },
    });

    assert.equal(maskSecretValue('sk-1234567890abcdef'), 'sk-123…cdef');
    assert.equal(maskSecretValue('short'), '••••••••');
  });
});

describe('AccountIsolation & AccountInspector', () => {
  it('isolates L1 config directories without overriding HOME and supports shared vs isolated sessions', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hd-accounts-test-'));
    try {
      const fakeHome = join(root, 'home');
      const storageRoot = join(root, 'storage');
      const secrets = memorySecrets();

      // 准备本机 ~/.claude/projects 以便验证软链共享
      await mkdir(join(fakeHome, '.claude', 'projects'), { recursive: true });
      await writeFile(join(fakeHome, '.claude', 'projects', 'marker.txt'), 'shared', 'utf8');

      const sharedPatch = await prepareAccountLaunchPatch({
        backendId: 'claude',
        accountId: 'claude-work',
        account: { id: 'claude-work', backendId: 'claude', label: 'Work', createdAt: 1 },
        storageRoot,
        baseEnv: { HOME: fakeHome },
        secrets,
      });
      assert.equal(sharedPatch.env.HOME, fakeHome);
      assert.ok(sharedPatch.configDir);
      assert.equal(sharedPatch.env.CLAUDE_CONFIG_DIR, sharedPatch.configDir);
      const sharedMarker = await readFile(join(sharedPatch.configDir, 'projects', 'marker.txt'), 'utf8');
      assert.equal(sharedMarker, 'shared');

      // 开启 isolateSessions 时不软链 projects
      const isolatedPatch = await prepareAccountLaunchPatch({
        backendId: 'claude',
        accountId: 'claude-isolated',
        account: { id: 'claude-isolated', backendId: 'claude', label: 'Iso', isolateSessions: true, createdAt: 1 },
        storageRoot,
        baseEnv: { HOME: fakeHome },
        secrets,
      });
      assert.ok(isolatedPatch.configDir);
      const hasProjects = await stat(join(isolatedPatch.configDir, 'projects'))
        .then(() => true)
        .catch(() => false);
      assert.equal(hasProjects, false);

      // 写入隔离账号的 Claude 凭据并验证只读状态探测（含脱敏身份和套餐）
      await writeFile(
        join(sharedPatch.configDir, '.credentials.json'),
        JSON.stringify({
          claudeAiOauth: {
            accessToken: 'secret-token-never-exposed',
            subscriptionType: 'max',
            expiresAt: Date.now() + 3600_000,
          },
        }),
        'utf8',
      );
      await writeFile(
        join(sharedPatch.configDir, '.claude.json'),
        JSON.stringify({ oauthAccount: { emailAddress: 'work@example.com' } }),
        'utf8',
      );
      const inspected = await inspectOfficialAccount({
        backendId: 'claude',
        accountId: 'claude-work',
        storageRoot,
        baseEnv: { HOME: fakeHome },
        secrets,
      });
      assert.equal(inspected.status, 'authenticated');
      assert.equal(inspected.identity, 'work@example.com');
      assert.equal(inspected.plan, 'Max');
      assert.equal(JSON.stringify(inspected).includes('secret-token-never-exposed'), false);

      // 登出仅删除凭据文件，保留账号目录与共享项目文件
      await clearAccountCredentials({
        backendId: 'claude',
        accountId: 'claude-work',
        storageRoot,
        baseEnv: { HOME: fakeHome },
        secrets,
      });
      const afterLogout = await inspectOfficialAccount({
        backendId: 'claude',
        accountId: 'claude-work',
        storageRoot,
        baseEnv: { HOME: fakeHome },
        secrets,
      });
      assert.equal(afterLogout.status, 'unauthenticated');
      assert.equal(await readFile(join(fakeHome, '.claude', 'projects', 'marker.txt'), 'utf8'), 'shared');

      // 删除独立账号不触碰本机 ~/.claude
      await removeIsolatedAccountData({
        backendId: 'claude',
        accountId: 'claude-work',
        storageRoot,
        secrets,
      });
      assert.equal(await readFile(join(fakeHome, '.claude', 'projects', 'marker.txt'), 'utf8'), 'shared');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('switches Antigravity L2 credential slots atomically and inspects Codex JWT & dsh API key', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hd-accounts-slot-'));
    try {
      const fakeHome = join(root, 'home');
      const storageRoot = join(root, 'storage');
      const secrets = memorySecrets();
      const env = { HOME: fakeHome };

      // 模拟本机已有默认 Antigravity 凭据
      const tokenPath = antigravityPrimaryTokenPath(env);
      await mkdir(join(fakeHome, '.gemini', 'antigravity-cli'), { recursive: true });
      const sysToken = JSON.stringify({
        email: 'sys@gmail.com',
        token: { access_token: 'sys-tok', expiry: new Date(Date.now() + 3600_000).toISOString() },
      });
      const workToken = JSON.stringify({
        email: 'work@gmail.com',
        token: { access_token: 'work-tok', expiry: new Date(Date.now() + 7200_000).toISOString() },
      });
      await writeFile(tokenPath, sysToken, 'utf8');
      await secrets.store(accountSlotSecretKey('agy-work'), workToken);

      // 从默认号切到工作号：自动备份系统号并写入工作号到磁盘
      const sw = await switchAntigravityCredentialSlot({
        targetAccountId: 'agy-work',
        previousAccountId: systemAccountId('antigravity'),
        secrets,
        env,
      });
      assert.equal(sw.activated, true);
      assert.equal(await readFile(tokenPath, 'utf8'), workToken);
      assert.equal(secrets.map.get(accountSlotSecretKey(systemAccountId('antigravity'))), sysToken);

      const agyInsp = await inspectOfficialAccount({
        backendId: 'antigravity',
        accountId: 'agy-work',
        storageRoot,
        baseEnv: env,
        secrets,
      });
      assert.equal(agyInsp.status, 'authenticated');
      assert.equal(agyInsp.identity, 'work@gmail.com');

      // 验证 Codex auth.json JWT payload 提取（不泄露 token）
      const codexPatch = await prepareAccountLaunchPatch({
        backendId: 'codex',
        accountId: 'codex-pro',
        account: { id: 'codex-pro', backendId: 'codex', label: 'Pro', createdAt: 1 },
        storageRoot,
        baseEnv: env,
        secrets,
      });
      const jwt = makeFakeJwt({
        email: 'dev@openai.test',
        exp: Math.floor(Date.now() / 1000) + 3600,
        'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' },
      });
      assert.equal(decodeJwtPayloadUnsafe(jwt)?.email, 'dev@openai.test');
      await writeFile(
        join(codexPatch.configDir!, 'auth.json'),
        JSON.stringify({ tokens: { access_token: 'access-secret', id_token: jwt } }),
        'utf8',
      );
      const codexInsp = await inspectOfficialAccount({
        backendId: 'codex',
        accountId: 'codex-pro',
        storageRoot,
        baseEnv: env,
        secrets,
      });
      assert.equal(codexInsp.status, 'authenticated');
      assert.equal(codexInsp.identity, 'dev@openai.test');
      assert.equal(codexInsp.plan, 'Plus');

      // 验证 dsh 官方 API Key 账号注入与掩码探测
      await secrets.store(accountApiKeySecretKey('dsh-team'), 'sk-team-secret-key-9876');
      const dshPatch = await prepareAccountLaunchPatch({
        backendId: 'dsh',
        accountId: 'dsh-team',
        account: { id: 'dsh-team', backendId: 'dsh', label: 'Team Key', createdAt: 1 },
        storageRoot,
        baseEnv: env,
        secrets,
      });
      assert.equal(dshPatch.env.DEEPSEEK_API_KEY, 'sk-team-secret-key-9876');
      const dshInsp = await inspectOfficialAccount({
        backendId: 'dsh',
        accountId: 'dsh-team',
        storageRoot,
        baseEnv: env,
        secrets,
      });
      assert.equal(dshInsp.status, 'authenticated');
      assert.equal(dshInsp.identity, 'sk-tea…9876');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('treats expired OAuth access_token with refresh_token as authenticated and refreshes active Antigravity slot from disk', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hd-accounts-refresh-'));
    try {
      const fakeHome = join(root, 'home');
      const storageRoot = join(root, 'storage');
      const secrets = memorySecrets();
      const env = { HOME: fakeHome };
      const nowMs = 1_800_000_000_000;

      // 1. Antigravity：access_token 已过期但存在 refresh_token → 仍为 authenticated
      const refreshableToken = JSON.stringify({
        email: 'user@gmail.com',
        token: {
          access_token: 'old-access',
          refresh_token: 'valid-refresh-token',
          expiry: new Date(nowMs - 3600_000).toISOString(),
        },
      });
      await secrets.store(accountSlotSecretKey('agy-refreshable'), refreshableToken);
      const agyRefreshable = await inspectOfficialAccount({
        backendId: 'antigravity',
        accountId: 'agy-refreshable',
        storageRoot,
        baseEnv: env,
        secrets,
        now: () => nowMs,
      });
      assert.equal(agyRefreshable.status, 'authenticated');
      assert.equal(agyRefreshable.identity, 'user@gmail.com');

      // 2. Antigravity：无 refresh_token 且 access_token 已过期 → expired
      const trulyExpiredToken = JSON.stringify({
        email: 'expired@gmail.com',
        token: {
          access_token: 'dead-access',
          expiry: new Date(nowMs - 3600_000).toISOString(),
        },
      });
      await secrets.store(accountSlotSecretKey('agy-expired'), trulyExpiredToken);
      const agyExpired = await inspectOfficialAccount({
        backendId: 'antigravity',
        accountId: 'agy-expired',
        storageRoot,
        baseEnv: env,
        secrets,
        now: () => nowMs,
      });
      assert.equal(agyExpired.status, 'expired');

      // 3. Antigravity 非系统账号优先读取各自 L1 隔离目录中已被 CLI 刷新的最新 token，并同步回 SecretStorage
      const { tokenPath } = antigravityAccountIsolationPaths(storageRoot, 'antigravity', 'agy-refreshable');
      await mkdir(join(tokenPath, '..'), { recursive: true });
      const freshDiskToken = JSON.stringify({
        email: 'user@gmail.com',
        token: {
          access_token: 'fresh-access',
          refresh_token: 'valid-refresh-token',
          expiry: new Date(nowMs + 3600_000).toISOString(),
        },
      });
      await writeFile(tokenPath, freshDiskToken, 'utf8');
      const agyActive = await inspectOfficialAccount({
        backendId: 'antigravity',
        accountId: 'agy-refreshable',
        isActiveSlot: true,
        storageRoot,
        baseEnv: env,
        secrets,
        now: () => nowMs,
      });
      assert.equal(agyActive.status, 'authenticated');
      assert.equal(agyActive.expiresAt, nowMs + 3600_000);
      assert.equal(secrets.map.get(accountSlotSecretKey('agy-refreshable')), freshDiskToken);

      // 4. Claude：accessToken 已过期但有 refreshToken → authenticated
      await mkdir(join(fakeHome, '.claude'), { recursive: true });
      await writeFile(
        join(fakeHome, '.claude', '.credentials.json'),
        JSON.stringify({
          claudeAiOauth: {
            accessToken: 'old-claude-access',
            refreshToken: 'valid-claude-refresh',
            subscriptionType: 'pro',
            expiresAt: nowMs - 60_000,
          },
        }),
        'utf8',
      );
      const claudeRefreshable = await inspectOfficialAccount({
        backendId: 'claude',
        accountId: systemAccountId('claude'),
        storageRoot,
        baseEnv: env,
        secrets,
        now: () => nowMs,
      });
      assert.equal(claudeRefreshable.status, 'authenticated');
      assert.equal(claudeRefreshable.plan, 'Pro');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('supports CodeBuddy region mapping, API Key isolation, and OAuth credential slot detection & switching', async () => {
    assert.equal(codebuddyInternetEnvForRegion('cn'), 'internal');
    assert.equal(codebuddyInternetEnvForRegion('ai'), 'external');
    assert.equal(codebuddyInternetEnvForRegion('internal'), 'ioa');
    assert.equal(codebuddyInternetEnvForRegion(undefined), undefined);

    const root = await mkdtemp(join(tmpdir(), 'hd-accounts-cb-'));
    try {
      const fakeHome = join(root, 'home');
      const storageRoot = join(root, 'storage');
      const secrets = memorySecrets();
      const env = { HOME: fakeHome };

      // 1. 独立账号配置 CODEBUDDY_API_KEY + cn 区域：注入正确环境变量且直接识别为已登录
      await secrets.store(accountApiKeySecretKey('cb-team'), 'cb-secret-api-key-9999');
      const cbAcc = { id: 'cb-team', backendId: 'codebuddy', label: '团队号', region: 'cn' as const, createdAt: 1 };
      const patch = await prepareAccountLaunchPatch({
        backendId: 'codebuddy',
        accountId: 'cb-team',
        account: cbAcc,
        storageRoot,
        baseEnv: env,
        secrets,
      });
      assert.equal(patch.env.CODEBUDDY_API_KEY, 'cb-secret-api-key-9999');
      assert.equal(patch.env.CODEBUDDY_INTERNET_ENVIRONMENT, 'internal');
      assert.ok(patch.configDir);

      const apiKeyInsp = await inspectOfficialAccount({
        backendId: 'codebuddy',
        accountId: 'cb-team',
        account: cbAcc,
        storageRoot,
        baseEnv: env,
        secrets,
      });
      assert.equal(apiKeyInsp.status, 'authenticated');
      assert.equal(apiKeyInsp.identity, 'cb-sec…9999');
      assert.equal(apiKeyInsp.plan, 'CN · API Key');
      assert.equal(apiKeyInsp.hasSecret, true);

      // 2. OAuth 凭据槽位（CodeBuddyExtension/Data/Public/auth/*.info）识别与原子切换
      const authDir = codebuddyAuthDir(env);
      await mkdir(authDir, { recursive: true });
      await writeFile(join(authDir, 'abc123.info'), 'encrypted-sys-session', 'utf8');
      const sysInsp = await inspectOfficialAccount({
        backendId: 'codebuddy',
        accountId: systemAccountId('codebuddy'),
        isActiveSlot: true,
        storageRoot,
        baseEnv: env,
        secrets,
      });
      assert.equal(sysInsp.status, 'authenticated');

      const altSnapshot = JSON.stringify({ files: { 'abc123.info': 'encrypted-alt-session' } });
      await secrets.store(accountSlotSecretKey('cb-alt'), altSnapshot);
      const sw = await switchCodebuddyCredentialSlot({
        targetAccountId: 'cb-alt',
        previousAccountId: systemAccountId('codebuddy'),
        secrets,
        env,
      });
      assert.equal(sw.activated, true);
      assert.equal(await readFile(join(authDir, 'abc123.info'), 'utf8'), 'encrypted-alt-session');
      assert.ok(secrets.map.get(accountSlotSecretKey(systemAccountId('codebuddy')))?.includes('encrypted-sys-session'));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('isolates Antigravity slot inspection so inactive system slot and new unlogged accounts never read another account disk token', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hd-accounts-agy-iso-'));
    try {
      const fakeHome = join(root, 'home');
      const storageRoot = join(root, 'storage');
      const secrets = memorySecrets();
      const env = { HOME: fakeHome };
      const nowMs = 1_800_000_000_000;

      // 系统全局目录是系统账号 sys@gmail.com；账号 B 位于各自独立目录
      const sysTokenPath = antigravityPrimaryTokenPath(env);
      await mkdir(join(fakeHome, '.gemini', 'antigravity-cli'), { recursive: true });
      const sysToken = JSON.stringify({
        email: 'sys@gmail.com',
        token: {
          access_token: 'access-sys',
          refresh_token: 'refresh-sys',
          expiry: new Date(nowMs + 3600_000).toISOString(),
        },
      });
      await writeFile(sysTokenPath, sysToken, 'utf8');

      const accountBToken = JSON.stringify({
        email: 'b@gmail.com',
        token: {
          access_token: 'access-b',
          refresh_token: 'refresh-b',
          expiry: new Date(nowMs + 3600_000).toISOString(),
        },
      });
      const bPaths = antigravityAccountIsolationPaths(storageRoot, 'antigravity', 'agy-b');
      await mkdir(bPaths.appDataDir, { recursive: true });
      await writeFile(bPaths.tokenPath, accountBToken, 'utf8');
      await secrets.store(accountSlotSecretKey('agy-b'), accountBToken);

      // 1. 本机系统默认账号仅读 ~/.gemini 中的系统账号凭据，绝不会读取 agy-b 的目录凭据
      const inactiveSys = await inspectOfficialAccount({
        backendId: 'antigravity',
        accountId: systemAccountId('antigravity'),
        isActiveSlot: false,
        storageRoot,
        baseEnv: env,
        secrets,
        now: () => nowMs,
      });
      assert.equal(inactiveSys.status, 'authenticated');
      assert.equal(inactiveSys.identity, 'sys@gmail.com');

      // 2. 尚未登录过的新增独立账号即使设为激活态，也绝不能窃取 ~/.gemini 或其他账号的 token
      const brandNew = await inspectOfficialAccount({
        backendId: 'antigravity',
        accountId: 'agy-brand-new',
        isActiveSlot: true,
        storageRoot,
        baseEnv: env,
        secrets,
        now: () => nowMs,
      });
      assert.equal(brandNew.status, 'unauthenticated');
      assert.equal(secrets.map.get(accountSlotSecretKey('agy-brand-new')), undefined);

      // 3. 已登录账号 A 拥有独立目录与 SecretStorage，不被 ~/.gemini 或 agy-b 串号覆盖
      const accountAToken = JSON.stringify({
        email: 'a@gmail.com',
        token: {
          access_token: 'access-a',
          refresh_token: 'refresh-a',
          expiry: new Date(nowMs + 1800_000).toISOString(),
        },
      });
      await secrets.store(accountSlotSecretKey('agy-a'), accountAToken);
      const slotA = await inspectOfficialAccount({
        backendId: 'antigravity',
        accountId: 'agy-a',
        isActiveSlot: true,
        storageRoot,
        baseEnv: env,
        secrets,
        now: () => nowMs,
      });
      assert.equal(slotA.status, 'authenticated');
      assert.equal(slotA.identity, 'a@gmail.com');
      assert.equal(secrets.map.get(accountSlotSecretKey('agy-a')), accountAToken);

      // 4. 当 token 文件不含 email / id_token 时，自动通过 Google UserInfo 接口读取邮箱作为 identity
      const tokenWithoutEmail = JSON.stringify({
        token: {
          access_token: 'access-no-email',
          refresh_token: 'refresh-no-email',
          expiry: new Date(nowMs + 3600_000).toISOString(),
        },
      });
      await secrets.store(accountSlotSecretKey('agy-userinfo'), tokenWithoutEmail);
      const fetchedUrls: string[] = [];
      const userInfoInsp = await inspectOfficialAccount({
        backendId: 'antigravity',
        accountId: 'agy-userinfo',
        isActiveSlot: false,
        storageRoot,
        baseEnv: env,
        secrets,
        now: () => nowMs,
        fetchImpl: async (input) => {
          fetchedUrls.push(String(input));
          return new Response(JSON.stringify({ email: 'auto@gmail.com', name: 'Auto User' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      });
      assert.equal(userInfoInsp.status, 'authenticated');
      assert.equal(userInfoInsp.identity, 'auto@gmail.com');
      assert.equal(fetchedUrls.length, 1);
      assert.ok(fetchedUrls[0]?.includes('googleapis.com/oauth2/v2/userinfo'));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('preserves fresher CLI-refreshed disk token on same-slot re-activation and never leaks disk token into unlogged slots', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hd-accounts-agy-fresher-'));
    try {
      const fakeHome = join(root, 'home');
      const secrets = memorySecrets();
      const env = { HOME: fakeHome };
      const nowMs = 1_800_000_000_000;
      const tokenPath = antigravityPrimaryTokenPath(env);
      await mkdir(join(fakeHome, '.gemini', 'antigravity-cli'), { recursive: true });

      const staleSlot = JSON.stringify({
        email: 'a@gmail.com',
        token: {
          access_token: 'expired-access-a',
          refresh_token: 'refresh-a',
          expiry: new Date(nowMs - 1800_000).toISOString(),
        },
      });
      const freshDisk = JSON.stringify({
        email: 'a@gmail.com',
        token: {
          access_token: 'fresh-access-a',
          refresh_token: 'refresh-a',
          expiry: new Date(nowMs + 3600_000).toISOString(),
        },
      });
      await secrets.store(accountSlotSecretKey(systemAccountId('antigravity')), staleSlot);
      await writeFile(tokenPath, freshDisk, 'utf8');

      // 1. 同一槽位重新激活（如进程重启 prepareAccountLaunch）：不能用旧快照覆盖磁盘新 token，且需回写同步
      const sameRes = await switchAntigravityCredentialSlot({
        targetAccountId: systemAccountId('antigravity'),
        previousAccountId: systemAccountId('antigravity'),
        secrets,
        env,
      });
      assert.equal(sameRes.activated, true);
      assert.equal(await readFile(tokenPath, 'utf8'), freshDisk);
      assert.equal(secrets.map.get(accountSlotSecretKey(systemAccountId('antigravity'))), freshDisk);

      // 2. 从未登录的新槽位切回系统号时，不能把磁盘上原账号 token 错写进未登录槽位
      const unloggedSwitch = await switchAntigravityCredentialSlot({
        targetAccountId: systemAccountId('antigravity'),
        previousAccountId: 'agy-unlogged',
        secrets,
        env,
      });
      assert.equal(unloggedSwitch.activated, true);
      assert.equal(secrets.map.get(accountSlotSecretKey('agy-unlogged')), undefined);

      // 3. syncActiveAntigravitySlotFromDisk 仅同步同账号且更新的磁盘 token
      const newerDisk = JSON.stringify({
        email: 'a@gmail.com',
        token: {
          access_token: 'newer-access-a',
          refresh_token: 'refresh-a',
          expiry: new Date(nowMs + 7200_000).toISOString(),
        },
      });
      await writeFile(tokenPath, newerDisk, 'utf8');
      await syncActiveAntigravitySlotFromDisk({
        accountId: systemAccountId('antigravity'),
        secrets,
        env,
      });
      assert.equal(secrets.map.get(accountSlotSecretKey(systemAccountId('antigravity'))), newerDisk);

      // 4. Antigravity CLI 1.5+ 的 id_token_email 顶层字段能被识别为账号邮箱并用于同账号比对
      const agyWithIdTokenEmail = JSON.stringify({
        auth_method: 'oauth',
        id_token_email: 'cli-user@gmail.com',
        token: {
          access_token: 'access-cli',
          refresh_token: 'refresh-cli',
          expiry: new Date(nowMs + 3600_000).toISOString(),
        },
      });
      await secrets.store(accountSlotSecretKey('agy-cli-email'), agyWithIdTokenEmail);
      const inspected = await inspectOfficialAccount({
        backendId: 'antigravity',
        accountId: 'agy-cli-email',
        storageRoot: join(root, 'storage'),
        baseEnv: env,
        secrets,
        now: () => nowMs,
      });
      assert.equal(inspected.status, 'authenticated');
      assert.equal(inspected.identity, 'cli-user@gmail.com');

      // 5. 从已登录的自定义账号切回尚未备份槽位的系统默认号时，绝不把自定义账号的磁盘 token 错拷给系统默认号
      const sysKey = accountSlotSecretKey(systemAccountId('antigravity'));
      await secrets.delete(sysKey);
      await writeFile(tokenPath, agyWithIdTokenEmail, 'utf8');
      const backToEmptySys = await switchAntigravityCredentialSlot({
        targetAccountId: systemAccountId('antigravity'),
        previousAccountId: 'agy-cli-email',
        secrets,
        env,
      });
      assert.equal(backToEmptySys.activated, false);
      assert.equal(secrets.map.get(sysKey), undefined);

      // 6. CodeBuddy 独立隔离账号绝不继承宿主环境变量里的 CODEBUDDY_COOKIE / CODEBUDDY_API_KEY
      const cbPatch = await prepareAccountLaunchPatch({
        backendId: 'codebuddy',
        accountId: 'cb-isolated',
        account: { id: 'cb-isolated', backendId: 'codebuddy', label: 'Work CB', createdAt: 1 },
        storageRoot: join(root, 'storage'),
        baseEnv: { HOME: fakeHome, CODEBUDDY_COOKIE: 'session=other-account', CODEBUDDY_API_KEY: 'sk-other' },
        secrets,
      });
      assert.equal(cbPatch.env.CODEBUDDY_COOKIE, undefined);
      assert.equal(cbPatch.env.CODEBUDDY_API_KEY, undefined);

      // 7. 同邮箱用户重新登录后即使 refresh_token 改变仍应判为同账号；不同邮箱严格隔离返回 false
      const reauthedSameEmail = JSON.stringify({
        id_token_email: 'a@gmail.com',
        token: {
          access_token: 'reauthed-access-a',
          refresh_token: 'refresh-a-v2',
          expiry: new Date(nowMs + 9000_000).toISOString(),
        },
      });
      const otherEmail = JSON.stringify({
        id_token_email: 'b@gmail.com',
        token: {
          access_token: 'access-b',
          refresh_token: 'refresh-a',
          expiry: new Date(nowMs + 9000_000).toISOString(),
        },
      });
      assert.equal(antigravityTokensSameAccount(staleSlot, reauthedSameEmail), true);
      assert.equal(antigravityTokensSameAccount(staleSlot, otherEmail), false);

      await secrets.store(accountSlotSecretKey(systemAccountId('antigravity')), staleSlot);
      await writeFile(tokenPath, reauthedSameEmail, 'utf8');
      const reauthSw = await switchAntigravityCredentialSlot({
        targetAccountId: systemAccountId('antigravity'),
        previousAccountId: systemAccountId('antigravity'),
        secrets,
        env,
      });
      assert.equal(reauthSw.activated, true);
      assert.equal(await readFile(tokenPath, 'utf8'), reauthedSameEmail);
      assert.equal(secrets.map.get(accountSlotSecretKey(systemAccountId('antigravity'))), reauthedSameEmail);

      // 8. Keyring 迁移后磁盘仅保留元数据（无 access_token / refresh_token）时：
      //    不误判为 unauthenticated；带 cliCommand 且 includeQuota=true 时可通过 CLI 识别为 authenticated 并带回额度
      await secrets.delete(accountSlotSecretKey(systemAccountId('antigravity')));
      await writeFile(
        tokenPath,
        JSON.stringify({ id_token_email: 'keyring@gmail.com', project_id: 'demo-proj' }),
        'utf8',
      );
      const metaOnly = await inspectOfficialAccount({
        backendId: 'antigravity',
        accountId: systemAccountId('antigravity'),
        isActiveSlot: true,
        storageRoot: join(root, 'storage'),
        baseEnv: env,
        secrets,
        includeQuota: false,
        now: () => nowMs,
      });
      assert.equal(metaOnly.status, 'unknown');
      assert.equal(metaOnly.identity, 'keyring@gmail.com');

      const keyringQuota = await inspectOfficialAccount({
        backendId: 'antigravity',
        accountId: systemAccountId('antigravity'),
        isActiveSlot: true,
        storageRoot: join(root, 'storage'),
        baseEnv: env,
        secrets,
        includeQuota: true,
        cliCommand: '/fake/agy',
        runAntigravityUsageCli: async () =>
          JSON.stringify({
            status: 'SUCCESS',
            command: {
              name: 'usage',
              data: {
                groups: [
                  {
                    name: 'Gemini Models',
                    buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: 0.42 }],
                  },
                ],
              },
            },
          }),
        now: () => nowMs,
      });
      assert.equal(keyringQuota.status, 'authenticated');
      assert.equal(keyringQuota.identity, 'keyring@gmail.com');
      assert.equal(keyringQuota.quota?.windows[0]?.remainingPercent, 42);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('auto-provisions ZCode managed credential secret on headless Linux, inspects v2 credentials, and respects existing sources', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hd-accounts-zcode-'));
    try {
      const fakeHome = join(root, 'home');
      const storageRoot = join(root, 'storage');
      const secrets = memorySecrets();

      // 1. 环境判定：仅无头 Linux（缺 DBUS / 无图形界面 / SSH / 容器 / WSL）触发
      assert.equal(
        isHeadlessLinuxCredentialEnv(
          { DISPLAY: ':0', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' },
          'linux',
          'Linux 6.8.0-generic',
        ),
        false,
      );
      assert.equal(isHeadlessLinuxCredentialEnv({ DISPLAY: ':0' }, 'linux', 'Linux 6.8.0-generic'), true);
      assert.equal(
        isHeadlessLinuxCredentialEnv(
          { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' },
          'linux',
          'Linux 6.8.0-generic',
        ),
        true,
      );
      assert.equal(
        isHeadlessLinuxCredentialEnv(
          { DISPLAY: ':0', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus', SSH_CONNECTION: '1 2 3 4' },
          'linux',
          'Linux 6.8.0-generic',
        ),
        true,
      );
      assert.equal(isHeadlessLinuxCredentialEnv({}, 'darwin'), false);
      assert.equal(isHeadlessLinuxCredentialEnv({}, 'win32'), false);

      // 2. Linux 桌面环境不自动创建密钥文件
      const desktopPatch = await prepareAccountLaunchPatch({
        backendId: 'zcode',
        accountId: systemAccountId('zcode'),
        storageRoot,
        baseEnv: {
          HOME: fakeHome,
          DISPLAY: ':0',
          DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
        },
        secrets,
        platform: 'linux',
        procVersion: 'Linux 6.8.0-generic',
      });
      assert.equal(desktopPatch.env.ZCODE_CREDENTIAL_SECRET_FILE, undefined);

      // 3. 无头 Linux 自动创建 0600 密钥文件，并保持幂等不覆写
      const headlessEnv = { HOME: fakeHome };
      const firstPatch = await prepareAccountLaunchPatch({
        backendId: 'zcode',
        accountId: systemAccountId('zcode'),
        storageRoot,
        baseEnv: headlessEnv,
        secrets,
        platform: 'linux',
        procVersion: 'Linux 6.8.0-generic',
      });
      const secretPath = firstPatch.env.ZCODE_CREDENTIAL_SECRET_FILE;
      assert.equal(secretPath, join(fakeHome, '.zcode', 'v2', 'credential-secret'));
      const firstSecret = await readFile(secretPath!, 'utf8');
      assert.ok(Buffer.byteLength(firstSecret, 'utf8') >= 32 && Buffer.byteLength(firstSecret, 'utf8') <= 4096);
      if (process.platform !== 'win32') {
        const info = await stat(secretPath!);
        assert.equal(info.mode & 0o077, 0);
      }

      const secondPatch = await prepareAccountLaunchPatch({
        backendId: 'zcode',
        accountId: systemAccountId('zcode'),
        storageRoot,
        baseEnv: headlessEnv,
        secrets,
        platform: 'linux',
        procVersion: 'Linux 6.8.0-generic',
      });
      assert.equal(secondPatch.env.ZCODE_CREDENTIAL_SECRET_FILE, secretPath);
      assert.equal(await readFile(secretPath!, 'utf8'), firstSecret);

      // 4. 用户已显式配置 ZCODE_CREDENTIAL_SECRET 时绝不同时注入 ZCODE_CREDENTIAL_SECRET_FILE
      const explicitSecretPatch = await prepareAccountLaunchPatch({
        backendId: 'zcode',
        accountId: systemAccountId('zcode'),
        storageRoot,
        baseEnv: { HOME: fakeHome, ZCODE_CREDENTIAL_SECRET: 'user-managed-secret-at-least-32-bytes-long' },
        secrets,
        platform: 'linux',
        procVersion: 'Linux 6.8.0-generic',
      });
      assert.equal(explicitSecretPatch.env.ZCODE_CREDENTIAL_SECRET_FILE, undefined);

      // 5. 已有系统钥匙串凭据（credential-source=os 或 enc:v2:os:）时不切换为受管密钥文件
      const osHome = join(root, 'os-home');
      await mkdir(join(osHome, '.zcode', 'v2'), { recursive: true });
      await writeFile(join(osHome, '.zcode', 'v2', 'credential-source'), 'os\n', 'utf8');
      assert.equal(
        await ensureZcodeManagedSecretFile({
          env: { HOME: osHome },
          platform: 'linux',
          procVersion: 'Linux 6.8.0-generic',
        }),
        undefined,
      );

      // 6. ZCode v2 凭据状态探测与退出清理（保留 credential-secret）
      const unauth = await inspectOfficialAccount({
        backendId: 'zcode',
        accountId: systemAccountId('zcode'),
        storageRoot,
        baseEnv: headlessEnv,
        secrets,
      });
      assert.equal(unauth.status, 'unauthenticated');

      const credsPath = await resolveZcodeCredentialsPath(headlessEnv);
      await writeFile(
        credsPath,
        JSON.stringify({
          'oauth:bigmodel:access_token': 'enc:v2:env:0123456789abcdef01234567:cipher',
          zcodejwttoken: 'enc:v2:env:0123456789abcdef01234567:jwt',
        }),
        'utf8',
      );
      const authed = await inspectOfficialAccount({
        backendId: 'zcode',
        accountId: systemAccountId('zcode'),
        storageRoot,
        baseEnv: headlessEnv,
        secrets,
      });
      assert.equal(authed.status, 'authenticated');
      assert.equal(authed.plan, 'BigModel');
      assert.equal(authed.hasSecret, true);

      await clearAccountCredentials({
        backendId: 'zcode',
        accountId: systemAccountId('zcode'),
        storageRoot,
        baseEnv: headlessEnv,
        secrets,
      });
      const afterLogout = await inspectOfficialAccount({
        backendId: 'zcode',
        accountId: systemAccountId('zcode'),
        storageRoot,
        baseEnv: headlessEnv,
        secrets,
      });
      assert.equal(afterLogout.status, 'unauthenticated');
      assert.equal(await readFile(secretPath!, 'utf8'), firstSecret);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('isolates Antigravity via L1 --gemini-dir and --app-data-dir without overriding HOME, hydrates SecretStorage, and clears only isolated tokens', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hd-accounts-agy-l1-'));
    try {
      const fakeHome = join(root, 'home');
      const storageRoot = join(root, 'storage');
      const secrets = memorySecrets();
      const env = { HOME: fakeHome, USERPROFILE: fakeHome };

      // 构造全局 ~/.gemini 下的系统凭据与共享配置目录
      const sysGemini = join(fakeHome, '.gemini');
      const sysAppData = join(sysGemini, 'antigravity-cli');
      await mkdir(join(sysAppData, 'conversations'), { recursive: true });
      await mkdir(join(sysAppData, 'brain'), { recursive: true });
      await mkdir(join(sysAppData, 'skills'), { recursive: true });
      await writeFile(join(sysAppData, 'settings.json'), '{"theme":"dark"}', 'utf8');
      await writeFile(antigravityPrimaryTokenPath(env), '{"email":"sys@gmail.com","token":{"access_token":"sys"}}', 'utf8');

      // 预存历史 L2 SecretStorage token：启用 L1 后应自动回水到独立 appDataDir
      const legacyToken = JSON.stringify({
        email: 'shared@gmail.com',
        token: { access_token: 'shared-tok', refresh_token: 'r-shared' },
      });
      await secrets.store(accountSlotSecretKey('agy-shared'), legacyToken);

      const sharedPatch = await prepareAccountLaunchPatch({
        backendId: 'antigravity',
        accountId: 'agy-shared',
        account: { id: 'agy-shared', backendId: 'antigravity', label: '共享会话号', createdAt: 1 },
        storageRoot,
        baseEnv: env,
        secrets,
      });
      const sharedPaths = antigravityAccountIsolationPaths(storageRoot, 'antigravity', 'agy-shared');
      assert.deepEqual(sharedPatch.extraArgs, ['--gemini-dir', sharedPaths.geminiDir, '--app-data-dir', 'antigravity-cli']);
      assert.equal(sharedPatch.env.HOME, fakeHome);
      assert.equal(sharedPatch.env.USERPROFILE, fakeHome);
      assert.notEqual(sharedPatch.env.HOME, sharedPaths.accountHome);
      assert.equal(await readFile(sharedPaths.tokenPath, 'utf8'), legacyToken);
      assert.equal((await lstat(join(sharedPaths.appDataDir, 'settings.json'))).isSymbolicLink(), true);
      assert.equal((await lstat(join(sharedPaths.appDataDir, 'skills'))).isSymbolicLink(), true);
      assert.equal((await lstat(join(sharedPaths.appDataDir, 'conversations'))).isSymbolicLink(), true);
      assert.equal(await readlink(join(sharedPaths.appDataDir, 'conversations')), join(sysAppData, 'conversations'));

      // isolateSessions: true 时仅共享 settings.json / skills，不共享 conversations / brain
      const isolatedPatch = await prepareAccountLaunchPatch({
        backendId: 'antigravity',
        accountId: 'agy-isolated',
        account: {
          id: 'agy-isolated',
          backendId: 'antigravity',
          label: '隔离会话号',
          isolateSessions: true,
          createdAt: 2,
        },
        storageRoot,
        baseEnv: env,
        secrets,
      });
      const isolatedPaths = antigravityAccountIsolationPaths(storageRoot, 'antigravity', 'agy-isolated');
      assert.deepEqual(isolatedPatch.extraArgs, ['--gemini-dir', isolatedPaths.geminiDir, '--app-data-dir', 'antigravity-cli']);
      assert.equal((await lstat(join(isolatedPaths.appDataDir, 'settings.json'))).isSymbolicLink(), true);
      await assert.rejects(() => lstat(join(isolatedPaths.appDataDir, 'conversations')));
      await assert.rejects(() => lstat(join(isolatedPaths.appDataDir, 'brain')));

      // antigravityQuotaEnvForAccount 为短生命周期 /usage 额度查询注入独立 HOME
      const quotaEnv = antigravityQuotaEnvForAccount(env, storageRoot, 'antigravity', 'agy-shared');
      assert.equal(quotaEnv.HOME, sharedPaths.accountHome);
      assert.equal(quotaEnv.USERPROFILE, sharedPaths.accountHome);

      // clearAccountCredentials 只清理该独立账号的目录 token，不影响全局系统凭据
      await clearAccountCredentials({
        backendId: 'antigravity',
        accountId: 'agy-shared',
        storageRoot,
        baseEnv: env,
        secrets,
      });
      await assert.rejects(() => stat(sharedPaths.tokenPath));
      assert.equal(
        await readFile(antigravityPrimaryTokenPath(env), 'utf8'),
        '{"email":"sys@gmail.com","token":{"access_token":"sys"}}',
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('migrates legacy real isolated session dirs into shared host dirs and exposes shared session targets in Landlock writablePaths', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hd-accounts-shared-migrate-'));
    try {
      const fakeHome = join(root, 'home');
      const storageRoot = join(root, 'storage');
      const secrets = memorySecrets();
      const env = { HOME: fakeHome, USERPROFILE: fakeHome };

      // 模拟旧版本遗留：系统目录与独立账号目录各自建了真实 conversations / brain 目录
      const sysAppData = join(fakeHome, '.gemini', 'antigravity-cli');
      await mkdir(join(sysAppData, 'conversations'), { recursive: true });
      await writeFile(join(sysAppData, 'conversations', 'sys-session.db'), 'sys-data', 'utf8');

      const accPaths = antigravityAccountIsolationPaths(storageRoot, 'antigravity', 'agy-legacy');
      await mkdir(join(accPaths.appDataDir, 'conversations'), { recursive: true });
      await mkdir(join(accPaths.appDataDir, 'brain', 'acc-session'), { recursive: true });
      await writeFile(join(accPaths.appDataDir, 'conversations', 'acc-session.db'), 'acc-data', 'utf8');
      await writeFile(join(accPaths.appDataDir, 'brain', 'acc-session', 'plan.md'), '# plan', 'utf8');

      await prepareAccountLaunchPatch({
        backendId: 'antigravity',
        accountId: 'agy-legacy',
        account: { id: 'agy-legacy', backendId: 'antigravity', label: 'Legacy Shared', createdAt: 1 },
        storageRoot,
        baseEnv: env,
        secrets,
      });

      // 迁移后：独立目录里的 conversations / brain / annotations / media_cas 全部转为指向共享目录的软链，且两边会话完整保留
      for (const sub of ['conversations', 'brain', 'annotations', 'media_cas']) {
        assert.equal((await lstat(join(accPaths.appDataDir, sub))).isSymbolicLink(), true);
        assert.equal(await readlink(join(accPaths.appDataDir, sub)), join(sysAppData, sub));
      }
      assert.equal(await readFile(join(sysAppData, 'conversations', 'sys-session.db'), 'utf8'), 'sys-data');
      assert.equal(await readFile(join(sysAppData, 'conversations', 'acc-session.db'), 'utf8'), 'acc-data');
      assert.equal(await readFile(join(sysAppData, 'brain', 'acc-session', 'plan.md'), 'utf8'), '# plan');

      // Landlock writablePaths：共享会话模式放行宿主机共享会话目标目录；勾选 isolateSessions 时不放行
      const claudeSharedSpec = buildAccountIsolationSpec({
        backendId: 'claude',
        accountId: 'claude-work',
        storageRoot,
        workspaceDir: join(root, 'repo'),
        baseEnv: env,
      });
      assert.equal(claudeSharedSpec.writablePaths?.includes(join(fakeHome, '.claude', 'projects')), true);
      assert.equal(claudeSharedSpec.writablePaths?.includes(join(fakeHome, '.claude')), false);

      const claudeIsolatedSpec = buildAccountIsolationSpec({
        backendId: 'claude',
        accountId: 'claude-work',
        storageRoot,
        workspaceDir: join(root, 'repo'),
        isolateSessions: true,
        baseEnv: env,
      });
      assert.equal(claudeIsolatedSpec.writablePaths?.includes(join(fakeHome, '.claude', 'projects')) ?? false, false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects dot/traversal ids, preserves isolateSessions/region on partial upsert, and skips hidden system account on delete', async () => {
    assert.equal(normalizeAccountId('.'), '');
    assert.equal(normalizeAccountId('..'), '');
    assert.equal(normalizeAccountId('...'), '');
    assert.equal(normalizeAccountId(' -..- '), '');
    assert.equal(normalizeAccountId('a'.repeat(200)).length, MAX_ACCOUNT_ID_LENGTH);

    assert.equal(safeSegment(''), 'default');
    assert.equal(safeSegment('.'), 'default');
    assert.equal(safeSegment('..'), 'default');
    assert.equal(safeSegment('...'), 'default');
    assert.equal(accountIsolationDir('/data', 'Claude', 'acct-1'), accountIsolationDir('/data', 'claude', 'acct-1'));

    const created = upsertAccountSetting([], {
      backendId: 'codebuddy',
      label: 'CN Work',
      isolateSessions: true,
      region: 'cn',
    });
    const renamed = upsertAccountSetting(created.accounts, {
      id: created.account.id,
      backendId: 'codebuddy',
      label: 'CN Work Renamed',
    });
    assert.equal(renamed.account.isolateSessions, true);
    assert.equal(renamed.account.region, 'cn');

    assert.throws(() =>
      upsertAccountSetting(renamed.accounts, {
        id: created.account.id,
        backendId: 'claude',
        label: 'Conflict',
      }),
    );

    const explicitCleared = upsertAccountSetting(renamed.accounts, {
      id: created.account.id,
      backendId: 'codebuddy',
      label: 'CN Work Shared',
      isolateSessions: false,
    });
    assert.equal(explicitCleared.account.isolateSessions, undefined);
    assert.equal(explicitCleared.account.region, 'cn');

    const withSecond = upsertAccountSetting(explicitCleared.accounts, {
      backendId: 'codebuddy',
      label: 'Disabled Backup',
      disabled: true,
    });
    const withThird = upsertAccountSetting(withSecond.accounts, {
      backendId: 'codebuddy',
      label: 'Active Backup',
    });
    const hiddenSys = new Set([systemAccountId('codebuddy')]);
    const channels = setBackendChannelSetting({}, 'codebuddy', {
      mode: 'official',
      accountId: created.account.id,
    });
    const delWithFallback = deleteAccountSetting(withThird.accounts, channels, created.account.id, hiddenSys);
    assert.deepEqual(delWithFallback.channels.codebuddy, {
      mode: 'official',
      accountId: withThird.account.id,
    });

    const delWithoutFallback = deleteAccountSetting(
      withSecond.accounts,
      channels,
      created.account.id,
      hiddenSys,
    );
    assert.equal(delWithoutFallback.channels.codebuddy, undefined);

    // removeIsolatedAccountData refuses traversal/dot/system ids and symlink targets
    const root = await mkdtemp(join(tmpdir(), 'hd-rm-safe-'));
    try {
      const storageRoot = join(root, 'storage');
      const outside = join(root, 'outside');
      const secrets = memorySecrets();
      await mkdir(outside, { recursive: true });
      await writeFile(join(outside, 'keep.txt'), 'safe', 'utf8');
      await mkdir(join(storageRoot, 'accounts', 'claude'), { recursive: true });
      await symlink(outside, join(storageRoot, 'accounts', 'claude', 'symlink-acct'));

      await removeIsolatedAccountData({
        backendId: 'claude',
        accountId: '..',
        storageRoot,
        secrets,
      });
      await removeIsolatedAccountData({
        backendId: 'claude',
        accountId: 'symlink-acct',
        storageRoot,
        secrets,
      });
      await removeIsolatedAccountData({
        backendId: 'claude',
        accountId: systemAccountId('claude'),
        storageRoot,
        secrets,
      });
      assert.equal(await readFile(join(outside, 'keep.txt'), 'utf8'), 'safe');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('strips conflicting host env vars across backends, isolates ZCode accounts, cleans Claude oauthAccount & CodeBuddy disk auth, and unlinks shared symlinks when isolateSessions=true', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hd-accounts-hardening-'));
    try {
      const fakeHome = join(root, 'home');
      const storageRoot = join(root, 'storage');
      const secrets = memorySecrets();
      const baseEnv = {
        HOME: fakeHome,
        ANTHROPIC_API_KEY: 'host-anth',
        ANTHROPIC_AUTH_TOKEN: 'host-auth',
        ANTHROPIC_BASE_URL: 'https://host-anth',
        CLAUDE_CODE_OAUTH_TOKEN: 'host-oauth',
        CLAUDE_CODE_USE_BEDROCK: '1',
        CLAUDE_CODE_USE_VERTEX: '1',
        CLAUDE_CODE_USE_FOUNDRY: '1',
        OPENAI_API_KEY: 'host-openai',
        OPENAI_BASE_URL: 'https://host-openai',
        OPENAI_ORG_ID: 'org-host',
        OPENAI_ORGANIZATION: 'org-host-2',
        CODEX_API_KEY: 'host-codex',
        GEMINI_API_KEY: 'host-gemini',
        GOOGLE_API_KEY: 'host-google',
        GOOGLE_APPLICATION_CREDENTIALS: '/tmp/host-creds.json',
        GEMINI_CLI_HOME: '/tmp/host-gemini-home',
        DEEPSEEK_API_KEY: 'host-ds',
        CODEBUDDY_COOKIE: 'session=host-cb',
        CODEBUDDY_API_KEY: 'host-cb-key',
      };

      assert.deepEqual(accountStripEnvKeys('claude', systemAccountId('claude')), []);
      assert.ok(accountStripEnvKeys('pi', 'pi-1').includes('DEEPSEEK_API_KEY'));
      assert.ok(accountStripEnvKeys('oh-my-pi', 'omp-1').includes('OPENAI_API_KEY'));
      assert.ok(accountStripEnvKeys('opencode', 'oc-1').includes('GEMINI_API_KEY'));

      // dsh non-system account without API key MUST strip host DEEPSEEK_API_KEY
      const dshEmpty = await prepareAccountLaunchPatch({
        backendId: 'dsh',
        accountId: 'dsh-empty',
        storageRoot,
        baseEnv,
        secrets,
      });
      assert.equal(dshEmpty.env.DEEPSEEK_API_KEY, undefined);
      assert.deepEqual(dshEmpty.stripEnvKeys, ['DEEPSEEK_API_KEY']);

      // claude non-system account strips all Anthropic/Cloud env vars
      const claudePatch = await prepareAccountLaunchPatch({
        backendId: 'claude',
        accountId: 'claude-iso',
        storageRoot,
        baseEnv,
        secrets,
      });
      for (const k of accountStripEnvKeys('claude', 'claude-iso')) {
        assert.equal(claudePatch.env[k], undefined);
        assert.ok(claudePatch.stripEnvKeys?.includes(k));
      }

      // codex, pi, opencode, antigravity all strip their conflicting host vars
      const codexPatch = await prepareAccountLaunchPatch({
        backendId: 'codex',
        accountId: 'codex-iso',
        storageRoot,
        baseEnv,
        secrets,
      });
      assert.equal(codexPatch.env.OPENAI_API_KEY, undefined);
      assert.equal(codexPatch.env.CODEX_API_KEY, undefined);

      const agyPatch = await prepareAccountLaunchPatch({
        backendId: 'antigravity',
        accountId: 'agy-iso',
        storageRoot,
        baseEnv,
        secrets,
      });
      assert.equal(agyPatch.env.GEMINI_API_KEY, undefined);
      assert.equal(agyPatch.env.GOOGLE_APPLICATION_CREDENTIALS, undefined);
      assert.equal(agyPatch.env.GEMINI_CLI_HOME, undefined);

      // ZCode non-system account uses isolated credentials.json and logout never deletes host credentials
      const hostZcodeCreds = join(fakeHome, '.zcode', 'v2', 'credentials.json');
      const hostZcodeAuth = join(fakeHome, '.zcode', 'auth.json');
      await mkdir(join(fakeHome, '.zcode', 'v2'), { recursive: true });
      await writeFile(hostZcodeCreds, '{"host":true}', 'utf8');
      await writeFile(hostZcodeAuth, '{"host":true}', 'utf8');

      const zcodePatch = await prepareAccountLaunchPatch({
        backendId: 'zcode',
        accountId: 'zcode-alt',
        storageRoot,
        baseEnv: { HOME: fakeHome },
        secrets,
        platform: 'linux',
        procVersion: 'Linux 6.8.0-generic',
      });
      assert.equal(
        zcodePatch.env.ZCODE_CLI_CREDENTIALS_FILE,
        join(accountIsolationDir(storageRoot, 'zcode', 'zcode-alt'), 'credentials.json'),
      );
      await writeFile(zcodePatch.env.ZCODE_CLI_CREDENTIALS_FILE!, '{"alt":true}', 'utf8');
      await clearAccountCredentials({
        backendId: 'zcode',
        accountId: 'zcode-alt',
        storageRoot,
        baseEnv: { HOME: fakeHome },
        secrets,
      });
      await assert.rejects(() => stat(zcodePatch.env.ZCODE_CLI_CREDENTIALS_FILE!));
      assert.equal(await readFile(hostZcodeCreds, 'utf8'), '{"host":true}');
      assert.equal(await readFile(hostZcodeAuth, 'utf8'), '{"host":true}');

      // Claude clearAccountCredentials removes oauthAccount from .claude.json and preserves other fields
      const claudeJsonPath = join(claudePatch.configDir!, '.claude.json');
      await writeFile(
        claudeJsonPath,
        JSON.stringify({ oauthAccount: { emailAddress: 'x@example.com' }, theme: 'dark' }),
        'utf8',
      );
      await clearAccountCredentials({
        backendId: 'claude',
        accountId: 'claude-iso',
        storageRoot,
        baseEnv: { HOME: fakeHome },
        secrets,
      });
      const updatedClaudeJson = JSON.parse(await readFile(claudeJsonPath, 'utf8')) as Record<string, unknown>;
      assert.equal('oauthAccount' in updatedClaudeJson, false);
      assert.equal(updatedClaudeJson.theme, 'dark');

      // Invalid .claude.json is left untouched
      await writeFile(claudeJsonPath, '{broken-json', 'utf8');
      await clearAccountCredentials({
        backendId: 'claude',
        accountId: 'claude-iso',
        storageRoot,
        baseEnv: { HOME: fakeHome },
        secrets,
      });
      assert.equal(await readFile(claudeJsonPath, 'utf8'), '{broken-json');

      // CodeBuddy clearDiskAuth + Linux ~/.config auth cleanup + validAccountIds anti-resurrection
      const primaryCbAuth = codebuddyAuthDir({ HOME: fakeHome }, 'linux');
      const configCbAuth = join(fakeHome, '.config', 'CodeBuddyExtension', 'Data', 'Public', 'auth');
      await mkdir(primaryCbAuth, { recursive: true });
      await mkdir(configCbAuth, { recursive: true });
      await writeFile(join(primaryCbAuth, 'a.info'), 'p-data', 'utf8');
      await writeFile(join(configCbAuth, 'b.info'), 'c-data', 'utf8');
      await clearCodebuddyDiskAuth({ HOME: fakeHome }, 'linux');
      await assert.rejects(() => stat(join(primaryCbAuth, 'a.info')));
      await assert.rejects(() => stat(join(configCbAuth, 'b.info')));

      const hostCbAuth = codebuddyAuthDir({ HOME: fakeHome });
      await mkdir(hostCbAuth, { recursive: true });
      await writeFile(join(hostCbAuth, 'live.info'), 'live-data', 'utf8');
      await clearAccountCredentials({
        backendId: 'codebuddy',
        accountId: 'cb-non-sys',
        storageRoot,
        baseEnv: { HOME: fakeHome },
        secrets,
        clearDiskAuth: true,
      });
      await assert.rejects(() => stat(join(hostCbAuth, 'live.info')));

      await writeFile(join(primaryCbAuth, 'owner.info'), 'owner-data', 'utf8');
      await switchCodebuddyCredentialSlot({
        targetAccountId: systemAccountId('codebuddy'),
        previousAccountId: 'deleted-cb-account',
        validAccountIds: new Set(['still-alive']),
        secrets,
        env: { HOME: fakeHome },
        platform: 'linux',
      });
      assert.equal(secrets.map.get(accountSlotSecretKey('deleted-cb-account')), undefined);

      // isolateSessions: true unlinks existing shared symlinks without deleting host directory
      await mkdir(join(fakeHome, '.claude', 'projects'), { recursive: true });
      await writeFile(join(fakeHome, '.claude', 'projects', 'keep.jsonl'), '{}', 'utf8');
      const claudeRelink = await prepareAccountLaunchPatch({
        backendId: 'claude',
        accountId: 'claude-toggle',
        account: { id: 'claude-toggle', backendId: 'claude', label: 'Toggle', isolateSessions: false, createdAt: 1 },
        storageRoot,
        baseEnv: { HOME: fakeHome },
        secrets,
      });
      assert.equal((await lstat(join(claudeRelink.configDir!, 'projects'))).isSymbolicLink(), true);

      await prepareAccountLaunchPatch({
        backendId: 'claude',
        accountId: 'claude-toggle',
        account: { id: 'claude-toggle', backendId: 'claude', label: 'Toggle', isolateSessions: true, createdAt: 1 },
        storageRoot,
        baseEnv: { HOME: fakeHome },
        secrets,
      });
      await assert.rejects(() => lstat(join(claudeRelink.configDir!, 'projects')));
      assert.equal(await readFile(join(fakeHome, '.claude', 'projects', 'keep.jsonl'), 'utf8'), '{}');

      // buildAccountIsolationSpec merges otherAccountDirs & stripEnvKeys cleanly (deduped, excludes self & overridden keys)
      const selfDir = accountIsolationDir(storageRoot, 'dsh', 'dsh-team');
      const crossDir = accountIsolationDir(storageRoot, 'claude', 'claude-other');
      const spec = buildAccountIsolationSpec({
        backendId: 'dsh',
        accountId: 'dsh-team',
        otherAccountDirs: [crossDir, crossDir, selfDir],
        storageRoot,
        workspaceDir: join(root, 'repo'),
        baseEnv: { HOME: fakeHome, DEEPSEEK_API_KEY: 'sk-account-override' },
        stripEnvKeys: ['CUSTOM_STRIP', 'CUSTOM_STRIP'],
      });
      assert.deepEqual(spec.denyReadPaths, [crossDir]);
      assert.deepEqual(spec.stripEnvKeys, ['CUSTOM_STRIP']);

      const specUnset = buildAccountIsolationSpec({
        backendId: 'dsh',
        accountId: 'dsh-empty',
        storageRoot,
        workspaceDir: join(root, 'repo'),
        baseEnv: { HOME: fakeHome },
      });
      assert.deepEqual(specUnset.stripEnvKeys, ['DEEPSEEK_API_KEY']);

      // AccountPortability ignores invalid JSON slotRaw with warning
      const badSlotImport = parseImportedAccountsJson(
        JSON.stringify([
          { platform: 'antigravity', label: 'Bad AGY', slotRaw: '{not-json' },
          { platform: 'codebuddy', label: 'Bad CB', slotRaw: '["not-an-object"]' },
        ]),
      );
      assert.equal(badSlotImport.entries[0]?.antigravitySlotRaw, undefined);
      assert.equal(badSlotImport.entries[1]?.codebuddySlotRaw, undefined);
      assert.equal(badSlotImport.warnings.length, 2);

      // SceneProfileStore & SessionChannelStore prune system:<backendId> matching bare { mode: 'official' }
      const { state: profileState } = upsertSceneProfile(
        { items: [] },
        {
          name: 'Sys',
          entries: [
            { backendId: 'claude', channel: { mode: 'official' } },
            { backendId: 'codex', channel: { mode: 'official', accountId: 'system:codex' } },
          ],
        },
      );
      const prunedProfiles = pruneDeletedReferencesFromProfiles(profileState, {
        deletedAccountId: 'system:claude',
      });
      assert.equal(prunedProfiles.items[0]?.entries.length, 1);
      assert.equal(prunedProfiles.items[0]?.entries[0]?.backendId, 'codex');

      const sessionStore = new SessionChannelStore({
        load: () => ({
          'claude::s1': { binding: { mode: 'official' }, updatedAt: 10 },
          'claude::s2': { binding: { mode: 'official', accountId: 'claude-alt' }, updatedAt: 20 },
        }),
        save: () => undefined,
      });
      assert.equal(sessionStore.pruneAccount('claude', 'system:claude'), true);
      assert.equal(sessionStore.getSessionBinding('claude', 's1'), undefined);
      assert.deepEqual(sessionStore.getSessionBinding('claude', 's2'), {
        mode: 'official',
        accountId: 'claude-alt',
      });

      // processEnvWithProxy overrides empty string proxy vars and syncs case
      const proxiedEnv = processEnvWithProxy(
        { HTTPS_PROXY: '', https_proxy: '', HTTP_PROXY: '  ', http_proxy: '' },
        'http://127.0.0.1:7890',
      );
      assert.equal(proxiedEnv.HTTPS_PROXY, 'http://127.0.0.1:7890');
      assert.equal(proxiedEnv.https_proxy, 'http://127.0.0.1:7890');
      assert.equal(proxiedEnv.HTTP_PROXY, 'http://127.0.0.1:7890');
      assert.equal(proxiedEnv.http_proxy, 'http://127.0.0.1:7890');

      // isCustomIsolatedAccountTarget detects custom accounts even for dsh/zcode via providerSignature
      assert.equal(
        isCustomIsolatedAccountTarget(
          {
            providerSignature: () => JSON.stringify({ channel: { mode: 'official', accountId: 'dsh-team' } }),
          },
          'dsh',
        ),
        true,
      );
      assert.equal(
        isCustomIsolatedAccountTarget(
          {
            providerSignature: () => JSON.stringify({ channel: { mode: 'official', accountId: 'system:dsh' } }),
          },
          'dsh',
        ),
        false,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('handles Round 2 isolation, slot ownership, logout marker, writablePaths, stripEnvKeys, and draft prune fixes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hd-accounts-r2-'));
    try {
      const fakeHome = join(root, 'home');
      const storageRoot = join(root, 'storage');
      const secrets = memorySecrets();
      const baseEnv = { HOME: fakeHome };

      // 1. CodeBuddy API-Key 账号不占用磁盘 OAuth 槽位，仍先备份前一个 OAuth 账号（且遵守 validAccountIds）
      const cbAuthDir = codebuddyAuthDir(baseEnv, 'linux');
      await mkdir(cbAuthDir, { recursive: true });
      await writeFile(join(cbAuthDir, 'prev.info'), 'prev-oauth-snapshot', 'utf8');
      await secrets.store(accountApiKeySecretKey('cb-apikey'), 'cb-live-key-1234');
      const apiKeySw = await switchCodebuddyCredentialSlot({
        targetAccountId: 'cb-apikey',
        previousAccountId: systemAccountId('codebuddy'),
        validAccountIds: new Set(['cb-apikey']),
        secrets,
        env: baseEnv,
        platform: 'linux',
      });
      assert.deepEqual(apiKeySw, { activated: false, hasStoredSlot: true, usedApiKey: true });
      assert.ok(secrets.map.get(accountSlotSecretKey(systemAccountId('codebuddy')))?.includes('prev-oauth-snapshot'));

      // 已删除的前置账号不会被复活回写
      await switchCodebuddyCredentialSlot({
        targetAccountId: 'cb-apikey',
        previousAccountId: 'deleted-prev-cb',
        validAccountIds: new Set(['cb-apikey']),
        secrets,
        env: baseEnv,
        platform: 'linux',
      });
      assert.equal(secrets.map.get(accountSlotSecretKey('deleted-prev-cb')), undefined);

      // prepareAccountLaunchPatch：API Key 账号不标记 usedCodebuddyDiskSlot；OAuth 槽位激活时标记为 true
      const cbApiPatch = await prepareAccountLaunchPatch({
        backendId: 'codebuddy',
        accountId: 'cb-apikey',
        storageRoot,
        baseEnv,
        secrets,
        activateSlot: true,
        previousAccountId: systemAccountId('codebuddy'),
        validAccountIds: new Set(['cb-apikey']),
      });
      assert.equal(cbApiPatch.usedCodebuddyDiskSlot, undefined);

      await secrets.store(
        accountSlotSecretKey('cb-oauth-2'),
        JSON.stringify({ files: { 'alt.info': 'alt-oauth-snapshot' } }),
      );
      const cbOauthPatch = await prepareAccountLaunchPatch({
        backendId: 'codebuddy',
        accountId: 'cb-oauth-2',
        storageRoot,
        baseEnv,
        secrets,
        activateSlot: true,
        previousAccountId: systemAccountId('codebuddy'),
        validAccountIds: new Set(['cb-oauth-2']),
      });
      assert.equal(cbOauthPatch.usedCodebuddyDiskSlot, true);

      // 2. buildAccountIsolationSpec 显式 stripEnvKeys 不被 baseEnv 反向过滤；显式 [] 不回退
      const explicitStripSpec = buildAccountIsolationSpec({
        backendId: 'claude',
        accountId: 'claude-2',
        storageRoot,
        workspaceDir: join(root, 'repo'),
        baseEnv: { HOME: fakeHome, ANTHROPIC_API_KEY: 'host-key-to-strip' },
        stripEnvKeys: ['ANTHROPIC_API_KEY', 'ANTHROPIC_API_KEY'],
      });
      assert.deepEqual(explicitStripSpec.stripEnvKeys, ['ANTHROPIC_API_KEY']);

      const emptyStripSpec = buildAccountIsolationSpec({
        backendId: 'claude',
        accountId: 'claude-2',
        storageRoot,
        workspaceDir: join(root, 'repo'),
        baseEnv: { HOME: fakeHome },
        stripEnvKeys: [],
      });
      assert.equal(emptyStripSpec.stripEnvKeys, undefined);

      // 3. Linux 非系统 Antigravity：未登录无 tokenPath 时不加 ENOENT bindMount，改为 denyReadPaths；存在时才挂载
      const hostPrimaryToken = antigravityPrimaryTokenPath(baseEnv);
      const hostFallbackToken = antigravityFallbackTokenPath(baseEnv);
      const unloggedAgySpec = buildAccountIsolationSpec({
        backendId: 'antigravity',
        accountId: 'agy-unlogged-linux',
        storageRoot,
        workspaceDir: join(root, 'repo'),
        baseEnv,
        platform: 'linux',
      });
      assert.equal(unloggedAgySpec.bindMounts, undefined);
      assert.ok(unloggedAgySpec.denyReadPaths?.includes(hostPrimaryToken));
      assert.ok(unloggedAgySpec.denyReadPaths?.includes(hostFallbackToken));

      const loggedPaths = antigravityAccountIsolationPaths(storageRoot, 'antigravity', 'agy-logged-linux');
      await mkdir(loggedPaths.appDataDir, { recursive: true });
      await writeFile(loggedPaths.tokenPath, '{"token":{"access_token":"tok"}}', 'utf8');
      const loggedAgySpec = buildAccountIsolationSpec({
        backendId: 'antigravity',
        accountId: 'agy-logged-linux',
        storageRoot,
        workspaceDir: join(root, 'repo'),
        baseEnv,
        platform: 'linux',
      });
      assert.deepEqual(loggedAgySpec.bindMounts, [
        { source: loggedPaths.tokenPath, target: hostPrimaryToken, readOnly: false },
      ]);
      assert.equal(loggedAgySpec.denyReadPaths?.includes(hostPrimaryToken) ?? false, false);
      assert.ok(loggedAgySpec.denyReadPaths?.includes(hostFallbackToken));

      // 显式 hasAntigravityToken 覆盖探测（即使 token 文件存在/不存在）
      const forcedFalseSpec = buildAccountIsolationSpec({
        backendId: 'antigravity',
        accountId: 'agy-logged-linux',
        storageRoot,
        workspaceDir: join(root, 'repo'),
        baseEnv,
        hasAntigravityToken: false,
        platform: 'linux',
      });
      assert.equal(forcedFalseSpec.bindMounts, undefined);
      assert.ok(forcedFalseSpec.denyReadPaths?.includes(hostPrimaryToken));

      const forcedTrueSpec = buildAccountIsolationSpec({
        backendId: 'antigravity',
        accountId: 'agy-unlogged-linux',
        storageRoot,
        workspaceDir: join(root, 'repo'),
        baseEnv,
        hasAntigravityToken: true,
        platform: 'linux',
      });
      assert.equal(forcedTrueSpec.bindMounts?.length, 1);
      assert.equal(forcedTrueSpec.denyReadPaths?.includes(hostPrimaryToken) ?? false, false);

      // 4. writablePaths 细节（CodeBuddy API Key / OpenCode system / ZCode system 自定义目录）
      const cbApiSpec = buildAccountIsolationSpec({
        backendId: 'codebuddy',
        accountId: 'cb-apikey',
        storageRoot,
        workspaceDir: join(root, 'repo'),
        baseEnv: { HOME: fakeHome, CODEBUDDY_API_KEY: 'cb-key' },
        platform: 'linux',
      });
      assert.equal(cbApiSpec.writablePaths?.includes(cbAuthDir) ?? false, false);

      const opencodeSysSpec = buildAccountIsolationSpec({
        backendId: 'opencode',
        accountId: systemAccountId('opencode'),
        storageRoot,
        workspaceDir: join(root, 'repo'),
        baseEnv: {
          HOME: fakeHome,
          XDG_DATA_HOME: join(root, 'xdg-data'),
          XDG_CONFIG_HOME: join(root, 'xdg-config'),
        },
        platform: 'linux',
      });
      assert.deepEqual(opencodeSysSpec.writablePaths, [
        join(root, 'xdg-data', 'opencode'),
        join(root, 'xdg-config', 'opencode'),
      ]);

      const zcodeSysSpec = buildAccountIsolationSpec({
        backendId: 'zcode',
        accountId: systemAccountId('zcode'),
        storageRoot,
        workspaceDir: join(root, 'repo'),
        baseEnv: {
          HOME: fakeHome,
          ZCODE_DATA_BASE_DIR: join(root, 'zcode-base'),
          ZCODE_CLI_CREDENTIALS_FILE: join(root, 'zcode-creds', 'credentials.json'),
        },
        platform: 'linux',
      });
      assert.deepEqual(zcodeSysSpec.writablePaths, [
        join(fakeHome, '.zcode'),
        join(root, 'zcode-base'),
        join(root, 'zcode-creds'),
      ]);

      // 5. system:antigravity 退出后不被 IDE fallback token 判回已登录；主 token 重现后自动清除标记
      await mkdir(join(fakeHome, '.gemini', 'antigravity-cli'), { recursive: true });
      const nowMs = 1_800_000_000_000;
      const ideFallback = JSON.stringify({
        email: 'ide@gmail.com',
        token: { access_token: 'ide-tok', refresh_token: 'ide-ref', expiry: new Date(nowMs + 3600_000).toISOString() },
      });
      const cliPrimary = JSON.stringify({
        email: 'cli@gmail.com',
        token: { access_token: 'cli-tok', refresh_token: 'cli-ref', expiry: new Date(nowMs + 3600_000).toISOString() },
      });
      await writeFile(hostFallbackToken, ideFallback, 'utf8');
      await writeFile(hostPrimaryToken, cliPrimary, 'utf8');

      await clearAccountCredentials({
        backendId: 'antigravity',
        accountId: systemAccountId('antigravity'),
        storageRoot,
        baseEnv,
        secrets,
      });
      assert.equal(secrets.map.get(SYSTEM_ANTIGRAVITY_LOGGED_OUT_SECRET_KEY), '1');
      assert.equal(await readFile(hostFallbackToken, 'utf8'), ideFallback);

      const afterSysLogout = await inspectOfficialAccount({
        backendId: 'antigravity',
        accountId: systemAccountId('antigravity'),
        storageRoot,
        baseEnv,
        secrets,
        now: () => nowMs,
      });
      assert.equal(afterSysLogout.status, 'unauthenticated');
      assert.equal(secrets.map.get(accountSlotSecretKey(systemAccountId('antigravity'))), undefined);

      // 主 CLI token 重新落地后自动清除登出标记并恢复识别
      await writeFile(hostPrimaryToken, cliPrimary, 'utf8');
      const afterRelogin = await inspectOfficialAccount({
        backendId: 'antigravity',
        accountId: systemAccountId('antigravity'),
        storageRoot,
        baseEnv,
        secrets,
        now: () => nowMs,
      });
      assert.equal(afterRelogin.status, 'authenticated');
      assert.equal(afterRelogin.identity, 'cli@gmail.com');
      assert.equal(secrets.map.get(SYSTEM_ANTIGRAVITY_LOGGED_OUT_SECRET_KEY), undefined);

      // 6. SessionChannelStore.pruneAccount 删除 draftTabBindings 时返回 true
      const draftStore = new SessionChannelStore({
        load: () => ({}),
        save: () => undefined,
      });
      draftStore.setDraftTabChannel('tab-1', 'claude', { mode: 'official', accountId: 'claude-draft' });
      assert.equal(draftStore.pruneAccount('claude', 'claude-draft'), true);
      assert.equal(draftStore.getDraftTabBinding('tab-1', 'claude'), undefined);
      assert.equal(draftStore.pruneAccount('claude', 'claude-draft'), false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
