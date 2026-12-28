import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildAccountIsolationSpec,
  codebuddyAuthDir,
  codebuddySnapshotsSameAccount,
  isNotOlderCodebuddySnapshot,
  readCodebuddyDiskAuthSnapshot,
  switchCodebuddyCredentialSlot,
  writeCodebuddyDiskAuthSnapshot,
} from '../src/accounts/AccountIsolation.ts';
import {
  acquireCodebuddyDiskOAuthLease,
  buildCodebuddyHandoverSession,
  codebuddyAccountKey,
  computeCodebuddyMinValidMs,
  inferCodebuddyInternetEnvFromDomain,
  markCodebuddyAccessTokenRejected,
  prepareCodebuddyOAuthLaunch,
  resetCodebuddyHandoverStateForTests,
  supportsCodebuddyAuthSnapshotHandover,
} from '../src/accounts/CodebuddyAuthHandover.ts';
import { accountSlotSecretKey, systemAccountId } from '../src/accounts/AccountStore.ts';
import { CodebuddyController, type CodebuddySpawnSessionParams } from '../src/codebuddy/CodebuddyController.ts';
import type { CodebuddyLink } from '../src/codebuddy/connection.ts';
import type { SecretStore } from '../src/host/HostPlatform.ts';
import { runCodebuddyUnattended } from '../src/hub/unattended/streamJsonUnattended.ts';
import type { UnattendedRunnerHost } from '../src/hub/unattended/shared.ts';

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

function makeCodebuddyInfoFile(opts: {
  readonly accessToken?: unknown;
  readonly refreshToken?: unknown;
  readonly uid?: string;
  readonly domain?: string;
  readonly lastRefreshTime?: number;
  readonly expiresAt?: number;
  readonly refreshExpiresAt?: number;
  readonly nickname?: string;
}): string {
  const expiresAt = opts.expiresAt ?? 1_701_000_000_000;
  const refreshExpiresAt = opts.refreshExpiresAt ?? expiresAt + 86_400_000;
  return JSON.stringify({
    account: {
      uid: opts.uid ?? 'uid-1',
      nickname: opts.nickname ?? 'tester',
      type: 'personal',
      lastLogin: true,
      pluginEnabled: true,
    },
    auth: {
      accessToken: opts.accessToken ?? 'at-v1',
      refreshToken: opts.refreshToken ?? 'rt-v1',
      tokenType: 'Bearer',
      domain: opts.domain ?? 'www.codebuddy.cn',
      lastRefreshTime: opts.lastRefreshTime ?? 1_700_000_000_000,
      expiresAt,
      refreshExpiresAt,
    },
    accounts: [
      {
        uid: opts.uid ?? 'uid-1',
        nickname: opts.nickname ?? 'tester',
        type: 'personal',
        lastLogin: true,
        pluginEnabled: true,
      },
    ],
  });
}

function makeSnapshotEnvelope(infoJson: string, fileName = 'Tencent-Cloud.coding-copilot.info'): string {
  return JSON.stringify({ files: { [fileName]: infoJson } });
}

describe('CodebuddyAuthHandover（防并发 OAuth 轮换吊销）', () => {
  const tempDirs: string[] = [];

  const createTempDir = async (prefix: string): Promise<string> => {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(async () => {
    resetCodebuddyHandoverStateForTests();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('buildCodebuddyHandoverSession 剥离 refreshToken、刷新 lastRefreshTime 并正确识别临期/加密/过期态', () => {
    const now = 1_700_000_100_000;
    const readySnap = makeSnapshotEnvelope(
      makeCodebuddyInfoFile({
        accessToken: 'at-fresh',
        refreshToken: 'rt-secret',
        lastRefreshTime: now - 3_600_000,
        expiresAt: now + 86_400_000,
        refreshExpiresAt: now + 7 * 86_400_000,
      }),
    );
    const ready = buildCodebuddyHandoverSession(readySnap, { now });
    expect(ready.kind).toBe('ready');
    if (ready.kind === 'ready') {
      expect(ready.accessToken).toBe('at-fresh');
      expect(ready.hasRefreshToken).toBe(true);
      const parsed = JSON.parse(ready.payloadJson) as { session: { auth: Record<string, unknown>; account: { uid: string } } };
      expect(parsed.session.auth.accessToken).toBe('at-fresh');
      expect(parsed.session.auth.refreshToken).toBe('');
      expect(parsed.session.auth.lastRefreshTime).toBe(now);
      expect(parsed.session.account.uid).toBe('uid-1');
    }

    // 临期且带有效 refreshToken -> needs-refresh
    const nearExpirySnap = makeSnapshotEnvelope(
      makeCodebuddyInfoFile({
        accessToken: 'at-expiring',
        refreshToken: 'rt-usable',
        expiresAt: now + 5 * 60_000,
        refreshExpiresAt: now + 86_400_000,
      }),
    );
    expect(buildCodebuddyHandoverSession(nearExpirySnap, { now }).kind).toBe('needs-refresh');

    // 长任务 timeoutMs 自动扩大有效期余量
    expect(computeCodebuddyMinValidMs(30 * 60_000)).toBe(35 * 60_000);
    expect(
      buildCodebuddyHandoverSession(
        makeSnapshotEnvelope(makeCodebuddyInfoFile({ expiresAt: now + 20 * 60_000, refreshExpiresAt: now + 86_400_000 })),
        { now, minValidMs: computeCodebuddyMinValidMs(30 * 60_000) },
      ).kind,
    ).toBe('needs-refresh');

    // 系统钥匙串加密凭据对象 -> encrypted
    const encryptedSnap = makeSnapshotEnvelope(
      makeCodebuddyInfoFile({
        accessToken: { ciphertext: 'enc-bytes', version: 1 },
        refreshToken: { ciphertext: 'enc-rt', version: 1 },
      }),
    );
    expect(buildCodebuddyHandoverSession(encryptedSnap, { now })).toEqual({ kind: 'encrypted' });

    // 已过期且 refreshToken 已失效 -> expired
    const expiredSnap = makeSnapshotEnvelope(
      makeCodebuddyInfoFile({
        expiresAt: now - 1_000,
        refreshExpiresAt: now - 1_000,
      }),
    );
    expect(buildCodebuddyHandoverSession(expiredSnap, { now })).toEqual({ kind: 'expired' });

    expect(inferCodebuddyInternetEnvFromDomain('www.codebuddy.ai')).toBe('external');
    expect(inferCodebuddyInternetEnvFromDomain('www.codebuddy.cn')).toBe('internal');
    expect(inferCodebuddyInternetEnvFromDomain('tencent.sso.codebuddy.cn')).toBe('ioa');
    expect(inferCodebuddyInternetEnvFromDomain('corp.sso.codebuddy.cn')).toBeUndefined();
  });

  it('supportsCodebuddyAuthSnapshotHandover 能识别标准 npm 包与 Windows shim，并对旧版二进制安全回退 false', async () => {
    const root = await createTempDir('hd-cb-cap-');
    // 1. 标准 @tencent-ai/codebuddy-code 布局
    const pkgDir = join(root, 'pkg');
    await mkdir(join(pkgDir, 'bin'), { recursive: true });
    await mkdir(join(pkgDir, 'dist'), { recursive: true });
    const binPath = join(pkgDir, 'bin', 'codebuddy');
    await writeFile(binPath, '#!/usr/bin/env node\n', 'utf8');
    await writeFile(join(pkgDir, 'bin', 'branded-env-prefix.cjs'), "const R = new Set(['CODEBUDDY_AUTH_SNAPSHOT_PATH']);\n", 'utf8');
    await writeFile(join(pkgDir, 'dist', 'codebuddy-headless.js'), '// headless\n', 'utf8');
    expect(await supportsCodebuddyAuthSnapshotHandover(binPath, 'linux')).toBe(true);

    // 2. Windows .cmd shim
    const winRoot = join(root, 'win-npm');
    const winPkgBin = join(winRoot, 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin');
    const winPkgDist = join(winRoot, 'node_modules', '@tencent-ai', 'codebuddy-code', 'dist');
    await mkdir(winPkgBin, { recursive: true });
    await mkdir(winPkgDist, { recursive: true });
    const cmdShim = join(winRoot, 'codebuddy.cmd');
    await writeFile(cmdShim, '@ECHO off\nnode "%~dp0\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy" %*\n', 'utf8');
    await writeFile(join(winPkgBin, 'branded-env-prefix.cjs'), "const R = ['CODEBUDDY_AUTH_SNAPSHOT_PATH'];\n", 'utf8');
    await writeFile(join(winPkgDist, 'codebuddy-headless.js'), '// headless\n', 'utf8');
    expect(await supportsCodebuddyAuthSnapshotHandover(cmdShim, 'win32')).toBe(true);

    // 3. 不带快照支持的旧版 CLI
    const oldBin = join(root, 'old-codebuddy');
    await writeFile(oldBin, '#!/bin/sh\necho old\n', 'utf8');
    expect(await supportsCodebuddyAuthSnapshotHandover(oldBin, 'linux')).toBe(false);
  });

  it('3 个并发子会话共享同一 CodeBuddy OAuth 账号时，全部走无 refreshToken 的只读内存快照交接且不触碰磁盘 .info', async () => {
    const root = await createTempDir('hd-cb-parallel-');
    const homeDir = join(root, 'home');
    const storageRoot = join(root, 'storage');
    const authDir = codebuddyAuthDir({ HOME: homeDir }, 'linux');
    await mkdir(authDir, { recursive: true });

    const now = 1_798_332_100_000;
    const diskInfoPath = join(authDir, 'Tencent-Cloud.coding-copilot.info');
    const originalDiskJson = makeCodebuddyInfoFile({
      accessToken: 'at-shared-live',
      refreshToken: 'rt-must-not-leak',
      lastRefreshTime: now - 300_000,
      expiresAt: now + 20 * 86_400_000,
      refreshExpiresAt: now + 25 * 86_400_000,
    });
    await writeFile(diskInfoPath, originalDiskJson, 'utf8');
    const beforeStat = await stat(diskInfoPath);
    const secrets = memorySecrets();

    const launches = await Promise.all(
      ['WP-2b', 'WP-2c', 'WP-3a'].map(() =>
        prepareCodebuddyOAuthLaunch({
          command: '/fake/codebuddy',
          accountId: systemAccountId('codebuddy'),
          storageRoot,
          baseEnv: { HOME: homeDir },
          secrets,
          holdLeaseForRun: true,
          platform: 'linux',
          supportsHandover: async () => true,
          now: () => now,
        }),
      ),
    );

    const snapshotPaths: string[] = [];
    for (const res of launches) {
      expect(res.mode).toBe('handover');
      expect(res.usedCodebuddyDiskSlot).toBe(false);
      expect(res.handoverAccessToken).toBe('at-shared-live');
      expect(res.env.CODEBUDDY_CREDENTIALS_IN_MEMORY).toBe('1');
      expect(res.env.CODEBUDDY_INTERNET_ENVIRONMENT).toBe('internal');
      const snapPath = res.env.CODEBUDDY_AUTH_SNAPSHOT_PATH;
      expect(snapPath).toBeTruthy();
      snapshotPaths.push(snapPath!);

      const snapContent = JSON.parse(await readFile(snapPath!, 'utf8')) as {
        session: { auth: { accessToken: string; refreshToken: string; lastRefreshTime: number } };
      };
      expect(snapContent.session.auth.accessToken).toBe('at-shared-live');
      expect(snapContent.session.auth.refreshToken).toBe('');
      expect(snapContent.session.auth.lastRefreshTime).toBe(now);

      // 启用内存交接后，Landlock/Seatbelt 不再放行宿主 auth 目录写入权限
      const isolation = buildAccountIsolationSpec({
        backendId: 'codebuddy',
        accountId: systemAccountId('codebuddy'),
        storageRoot,
        workspaceDir: join(root, 'ws'),
        baseEnv: res.env,
        platform: 'linux',
      });
      expect(isolation.writablePaths ?? []).not.toContain(authDir);
    }

    // 3 个并发进程各自持有独立快照文件，磁盘原 .info 完全未被改写
    expect(new Set(snapshotPaths).size).toBe(3);
    const afterStat = await stat(diskInfoPath);
    expect(afterStat.ino).toBe(beforeStat.ino);
    expect(await readFile(diskInfoPath, 'utf8')).toBe(originalDiskJson);

    // 清理后临时快照文件全部删除
    await Promise.all(launches.map((l) => l.cleanup?.() ?? Promise.resolve()));
    for (const snapPath of snapshotPaths) {
      await expect(stat(snapPath)).rejects.toThrow();
    }
  });

  it('3 个并发子会话同时遇到临期 accessToken 时，仅触发 1 次单飞 leader 续期并共享新 token', async () => {
    const root = await createTempDir('hd-cb-singleflight-');
    const homeDir = join(root, 'home');
    const storageRoot = join(root, 'storage');
    const authDir = codebuddyAuthDir({ HOME: homeDir }, 'linux');
    await mkdir(authDir, { recursive: true });

    const now = 1_798_332_100_000;
    const diskInfoPath = join(authDir, 'Tencent-Cloud.coding-copilot.info');
    await writeFile(
      diskInfoPath,
      makeCodebuddyInfoFile({
        accessToken: 'at-expiring-1',
        refreshToken: 'rt-1',
        lastRefreshTime: now - 3_600_000,
        expiresAt: now + 60_000, // < 15min 临期阈值
        refreshExpiresAt: now + 86_400_000,
      }),
      'utf8',
    );
    const secrets = memorySecrets();
    let leaderCalls = 0;
    let releaseLeader!: () => void;
    const leaderStarted = new Promise<void>((resolveStarted) => {
      releaseLeader = resolveStarted;
    });
    let resolveGate!: () => void;
    const leaderGate = new Promise<void>((resolveG) => {
      resolveGate = resolveG;
    });

    const runLeaderRefresh = vi.fn(async () => {
      leaderCalls += 1;
      releaseLeader();
      await leaderGate;
      const refreshedJson = makeCodebuddyInfoFile({
        accessToken: 'at-refreshed-2',
        refreshToken: 'rt-2',
        lastRefreshTime: now + 50,
        expiresAt: now + 28 * 86_400_000,
        refreshExpiresAt: now + 30 * 86_400_000,
      });
      await writeFile(diskInfoPath, refreshedJson, 'utf8');
      return makeSnapshotEnvelope(refreshedJson);
    });

    const launchPromises = [1, 2, 3].map(() =>
      prepareCodebuddyOAuthLaunch({
        command: '/fake/codebuddy',
        accountId: systemAccountId('codebuddy'),
        storageRoot,
        baseEnv: { HOME: homeDir },
        secrets,
        holdLeaseForRun: true,
        platform: 'linux',
        supportsHandover: async () => true,
        runLeaderRefresh,
        now: () => now,
      }),
    );
    await leaderStarted;
    resolveGate();
    const launches = await Promise.all(launchPromises);

    expect(leaderCalls).toBe(1);
    expect(runLeaderRefresh).toHaveBeenCalledTimes(1);
    for (const res of launches) {
      expect(res.mode).toBe('handover');
      expect(res.handoverAccessToken).toBe('at-refreshed-2');
      const snap = JSON.parse(await readFile(res.env.CODEBUDDY_AUTH_SNAPSHOT_PATH!, 'utf8')) as {
        session: { auth: { accessToken: string; refreshToken: string } };
      };
      expect(snap.session.auth.accessToken).toBe('at-refreshed-2');
      expect(snap.session.auth.refreshToken).toBe('');
      await res.cleanup?.();
    }
    expect(secrets.map.get(accountSlotSecretKey(systemAccountId('codebuddy')))).toContain('at-refreshed-2');
  });

  it('遇到加密 .info 或旧版 CLI 降级磁盘槽位模式时，按 authDir 严格串行化（并发度=1）且支持排队中止', async () => {
    const root = await createTempDir('hd-cb-fallback-');
    const homeDir = join(root, 'home');
    const storageRoot = join(root, 'storage');
    const authDir = codebuddyAuthDir({ HOME: homeDir }, 'linux');
    await mkdir(authDir, { recursive: true });
    await writeFile(
      join(authDir, 'Tencent-Cloud.coding-copilot.info'),
      makeCodebuddyInfoFile({
        accessToken: { ciphertext: 'keychain-enc' },
        refreshToken: { ciphertext: 'keychain-rt' },
      }),
      'utf8',
    );
    const secrets = memorySecrets();
    const order: string[] = [];

    const first = await prepareCodebuddyOAuthLaunch({
      command: '/fake/codebuddy',
      accountId: systemAccountId('codebuddy'),
      storageRoot,
      baseEnv: { HOME: homeDir },
      secrets,
      holdLeaseForRun: true,
      platform: 'linux',
      supportsHandover: async () => true,
    });
    expect(first.mode).toBe('disk-serialized');
    order.push('first-acquired');

    // 第 2 个在排队期间被中止 -> 立即拒绝且不阻塞第 3 个
    const abort2 = new AbortController();
    const secondPromise = prepareCodebuddyOAuthLaunch({
      command: '/fake/codebuddy',
      accountId: systemAccountId('codebuddy'),
      storageRoot,
      baseEnv: { HOME: homeDir },
      secrets,
      holdLeaseForRun: true,
      signal: abort2.signal,
      platform: 'linux',
      supportsHandover: async () => true,
    });

    const thirdPromise = prepareCodebuddyOAuthLaunch({
      command: '/fake/codebuddy',
      accountId: systemAccountId('codebuddy'),
      storageRoot,
      baseEnv: { HOME: homeDir },
      secrets,
      holdLeaseForRun: true,
      platform: 'linux',
      supportsHandover: async () => true,
    }).then((res) => {
      order.push('third-acquired');
      return res;
    });

    abort2.abort(new Error('Cancelled while queued'));
    await expect(secondPromise).rejects.toThrow('Cancelled while queued');

    // 第 1 个释放前，微任务排空后第 3 个绝不能拿到租约
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(['first-acquired']);

    await first.cleanup?.();
    const third = await thirdPromise;
    expect(third.mode).toBe('disk-serialized');
    expect(order).toEqual(['first-acquired', 'third-acquired']);
    await third.cleanup?.();

    // 验证直接租约也能正常回收
    const release = await acquireCodebuddyDiskOAuthLease(authDir);
    release();
  });

  it('switchCodebuddyCredentialSlot 同账号重激活时绝不用 SecretStorage 旧快照倒灌覆盖磁盘已续期 token', async () => {
    const root = await createTempDir('hd-cb-slot-fresh-');
    const homeDir = join(root, 'home');
    const env = { HOME: homeDir };
    const authDir = codebuddyAuthDir(env, 'linux');
    await mkdir(authDir, { recursive: true });
    const secrets = memorySecrets();

    const staleInfo = makeCodebuddyInfoFile({
      accessToken: 'at-old-revoked',
      refreshToken: 'rt-old-revoked',
      lastRefreshTime: 1_798_331_806_519,
      expiresAt: 1_800_751_006_027,
    });
    const freshInfo = makeCodebuddyInfoFile({
      accessToken: 'at-new-valid',
      refreshToken: 'rt-new-valid',
      lastRefreshTime: 1_798_332_200_000,
      expiresAt: 1_800_751_400_000,
    });
    const staleSnap = makeSnapshotEnvelope(staleInfo);
    const freshSnap = makeSnapshotEnvelope(freshInfo);

    expect(codebuddySnapshotsSameAccount(staleSnap, freshSnap)).toBe(true);
    expect(isNotOlderCodebuddySnapshot(freshSnap, staleSnap)).toBe(true);
    expect(isNotOlderCodebuddySnapshot(staleSnap, freshSnap)).toBe(false);

    // 模拟 SecretStorage 保存了旧快照，磁盘已被 CLI 续期到 freshInfo
    const customId = 'cb-main';
    await secrets.store(accountSlotSecretKey(customId), staleSnap);
    const infoPath = join(authDir, 'Tencent-Cloud.coding-copilot.info');
    await writeFile(infoPath, freshInfo, 'utf8');
    const beforeIno = (await stat(infoPath)).ino;

    const sw = await switchCodebuddyCredentialSlot({
      targetAccountId: customId,
      previousAccountId: customId,
      validAccountIds: new Set([customId]),
      secrets,
      env,
      platform: 'linux',
    });

    expect(sw).toEqual({ activated: true, hasStoredSlot: true });
    // 磁盘未被改写（inode 保持不变且内容仍是 freshInfo），SecretStorage 同步更新为 freshInfo
    expect((await stat(infoPath)).ino).toBe(beforeIno);
    expect(await readFile(infoPath, 'utf8')).toBe(freshInfo);
    expect(secrets.map.get(accountSlotSecretKey(customId))).toBe(freshSnap);

    // writeCodebuddyDiskAuthSnapshot 在内容一致且无 .logged-out 时跳过写入，有 .logged-out 时清除标记
    expect(await writeCodebuddyDiskAuthSnapshot(freshSnap, env, 'linux')).toBe(true);
    expect((await stat(infoPath)).ino).toBe(beforeIno);

    const logoutMarker = `${infoPath}.logged-out`;
    await writeFile(logoutMarker, 'marker', 'utf8');
    expect(await writeCodebuddyDiskAuthSnapshot(freshSnap, env, 'linux')).toBe(true);
    await expect(stat(logoutMarker)).rejects.toThrow();
    expect(await readCodebuddyDiskAuthSnapshot(env, 'linux')).toBe(freshSnap);
  });

  it('markCodebuddyAccessTokenRejected 触发下次启动单飞刷新并清除拒绝标记', async () => {
    const root = await createTempDir('hd-cb-rejected-');
    const homeDir = join(root, 'home');
    const storageRoot = join(root, 'storage');
    const authDir = codebuddyAuthDir({ HOME: homeDir }, 'linux');
    await mkdir(authDir, { recursive: true });
    const now = 1_798_332_500_000;
    const diskInfoPath = join(authDir, 'Tencent-Cloud.coding-copilot.info');
    await writeFile(
      diskInfoPath,
      makeCodebuddyInfoFile({
        accessToken: 'at-revoked-external',
        refreshToken: 'rt-good',
        expiresAt: now + 20 * 86_400_000,
      }),
      'utf8',
    );
    const accId = systemAccountId('codebuddy');
    const accKey = codebuddyAccountKey(accId, { HOME: homeDir }, 'linux');
    markCodebuddyAccessTokenRejected(accKey, 'at-revoked-external', now);

    const refreshedJson = makeCodebuddyInfoFile({
      accessToken: 'at-recovered',
      refreshToken: 'rt-good-2',
      lastRefreshTime: now + 100,
      expiresAt: now + 28 * 86_400_000,
    });
    const runLeaderRefresh = vi.fn(async () => {
      await writeFile(diskInfoPath, refreshedJson, 'utf8');
      return makeSnapshotEnvelope(refreshedJson);
    });

    const launch = await prepareCodebuddyOAuthLaunch({
      command: '/fake/codebuddy',
      accountId: accId,
      storageRoot,
      baseEnv: { HOME: homeDir },
      secrets: memorySecrets(),
      platform: 'linux',
      supportsHandover: async () => true,
      runLeaderRefresh,
      now: () => now,
    });
    expect(runLeaderRefresh).toHaveBeenCalledTimes(1);
    expect(launch.mode).toBe('handover');
    expect(launch.handoverAccessToken).toBe('at-recovered');
    await launch.cleanup?.();
  });

  it('CodebuddyController 收到 401/认证错误 result 时自动释放旧进程并触发 onAuthError 回调', async () => {
    const links: Array<{
      readonly params: CodebuddySpawnSessionParams;
      disposed: boolean;
      link: CodebuddyLink;
    }> = [];
    const onAuthError = vi.fn();

    const controller = new CodebuddyController({
      workspacePath: '/ws',
      post: () => undefined,
      log: () => undefined,
      openExternal: () => undefined,
      showLogs: () => undefined,
      restartRuntime: () => undefined,
      loadActiveSessionId: () => undefined,
      saveActiveSessionId: () => undefined,
      loadSessions: () => [],
      saveSessions: () => undefined,
      codebuddyConfigDir: () => '/nonexistent-cb-dir',
      onAuthError,
      renderDelayMs: 0,
    });

    controller.setSpawner(async (params) => {
      const entry = {
        params,
        disposed: false,
        link: {
          get running() {
            return !entry.disposed;
          },
          sendUserMessage: () => undefined,
          sendControlRequest: async () => ({}) as never,
          dispose: async () => {
            entry.disposed = true;
          },
        } as CodebuddyLink,
      };
      links.push(entry);
      return entry.link;
    });

    await controller.send('first turn');
    expect(links).toHaveLength(1);
    links[0]!.params.onEvent({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      session_id: 'cb-sess-1',
      result: 'API Error: 401 Unauthorized',
    });

    expect(onAuthError).toHaveBeenCalledWith('cb-sess-1', 'API Error: 401 Unauthorized');
    expect(links[0]!.disposed).toBe(true);

    // 下次发送自动重新 spawn 新进程，不会复用已 401 的旧内存快照进程
    await controller.send('second turn');
    expect(links).toHaveLength(2);
    controller.dispose();
  });

  it('runCodebuddyUnattended 首次 401（无副作用/输出前）触发单飞刷新并自动重试一次成功', async () => {
    const root = await createTempDir('hd-cb-unattended-retry-');
    // 构造一个可执行 mock codebuddy CLI：按 CODEBUDDY_MOCK_TOKEN 决定返回 401 还是成功
    const mockCliPath = join(root, 'mock-codebuddy.mjs');
    await writeFile(
      mockCliPath,
      `#!/usr/bin/env node
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'user') {
    if (process.env.MOCK_TOKEN === 'at-stale') {
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: 's-1', result: 'HTTP 401 Unauthorized' }) + '\\n');
    } else {
      process.stdout.write(JSON.stringify({ type: 'assistant', session_id: 's-2', message: { id: 'm1', content: [{ type: 'text', text: 'Recovered OK' }] } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 's-2' }) + '\\n');
    }
    process.exit(0);
  }
});
`,
      'utf8',
    );
    await chmod(mockCliPath, 0o755);

    const prepareCalls: Array<{ readonly forceRefreshRejectedToken?: string }> = [];
    const cleanedTokens: string[] = [];
    const host: UnattendedRunnerHost = {
      getActiveDshClient: () => undefined,
      getDshConfig: () => ({ configuredPath: '', profile: 'web', env: process.env }),
      getCodebuddyConfig: () => ({ configuredPath: mockCliPath, env: process.env }),
      getEnvForProfile: () => process.env,
      prepareLaunchContext: async (_profile, baseEnv, options) => {
        prepareCalls.push({
          ...(options?.forceRefreshRejectedToken
            ? { forceRefreshRejectedToken: options.forceRefreshRejectedToken }
            : {}),
        });
        const token = options?.forceRefreshRejectedToken === 'at-stale' ? 'at-fresh' : 'at-stale';
        return {
          env: { ...baseEnv, MOCK_TOKEN: token },
          codebuddyHandoverAccessToken: token,
          cleanup: async () => {
            cleanedTokens.push(token);
          },
        };
      },
      extensionVersion: '0.0.0-test',
      log: () => undefined,
    };

    const outcome = await runCodebuddyUnattended(
      host,
      { id: 'codebuddy', name: 'CodeBuddy', kind: 'codebuddy' },
      {
        profile: { id: 'codebuddy', name: 'CodeBuddy', kind: 'codebuddy' },
        projectPath: root,
        prompt: 'hello',
        permission: 'read-only',
        onSessionCreated: () => undefined,
      },
    );

    expect(outcome.status).toBe('succeeded');
    expect(outcome.output).toBe('Recovered OK');
    expect(prepareCalls).toEqual([{}, { forceRefreshRejectedToken: 'at-stale' }]);
    expect(cleanedTokens).toEqual(['at-stale', 'at-fresh']);
  });

  it('runCodebuddyUnattended 若已执行工具调用后才遭遇 401，绝不盲目重跑避免重复改写文件', async () => {
    const root = await createTempDir('hd-cb-unattended-no-retry-');
    const mockCliPath = join(root, 'mock-codebuddy-tool-401.mjs');
    await writeFile(
      mockCliPath,
      `#!/usr/bin/env node
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'user') {
    process.stdout.write(JSON.stringify({
      type: 'assistant',
      session_id: 's-side-effect',
      message: {
        id: 'm1',
        content: [{ type: 'tool_use', id: 'tu-1', name: 'Edit', input: { file_path: '${root.replace(/\\/gu, '\\\\')}/a.ts', old_string: 'a', new_string: 'b' } }],
      },
    }) + '\\n');
    process.stdout.write(JSON.stringify({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      session_id: 's-side-effect',
      result: 'HTTP 401 Unauthorized',
    }) + '\\n');
    process.exit(0);
  }
});
`,
      'utf8',
    );
    await chmod(mockCliPath, 0o755);

    const prepareSpy = vi.fn(async (_profile, baseEnv) => ({
      env: baseEnv,
      codebuddyHandoverAccessToken: 'at-1',
    }));

    const outcome = await runCodebuddyUnattended(
      {
        getActiveDshClient: () => undefined,
        getDshConfig: () => ({ configuredPath: '', profile: 'web', env: process.env }),
        getCodebuddyConfig: () => ({ configuredPath: mockCliPath, env: process.env }),
        getEnvForProfile: () => process.env,
        prepareLaunchContext: prepareSpy,
        extensionVersion: '0.0.0-test',
        log: () => undefined,
      },
      { id: 'codebuddy', name: 'CodeBuddy', kind: 'codebuddy' },
      {
        profile: { id: 'codebuddy', name: 'CodeBuddy', kind: 'codebuddy' },
        projectPath: root,
        prompt: 'edit file',
        permission: 'workspace-write',
        onSessionCreated: () => undefined,
      },
    );

    expect(outcome.status).toBe('failed');
    expect(outcome.error).toContain('401');
    expect(prepareSpy).toHaveBeenCalledTimes(1);
  });

  it('端到端 3 路并发 CodeBuddy 子会话进程均接收无 refreshToken 的内存快照且自动回收临时文件', async () => {
    const root = await createTempDir('hd-cb-e2e-3way-');
    const homeDir = join(root, 'home');
    const storageRoot = join(root, 'storage');
    const authDir = codebuddyAuthDir({ HOME: homeDir }, process.platform);
    await mkdir(authDir, { recursive: true });
    const now = Date.now();
    await writeFile(
      join(authDir, 'Tencent-Cloud.coding-copilot.info'),
      makeCodebuddyInfoFile({
        accessToken: 'at-e2e-parallel',
        refreshToken: 'rt-must-stay-on-disk',
        lastRefreshTime: now - 300_000,
        expiresAt: now + 20 * 86_400_000,
        refreshExpiresAt: now + 25 * 86_400_000,
      }),
      'utf8',
    );

    // 构造支持内存交接的 mock CodeBuddy 包结构
    const pkgDir = join(root, 'cb-pkg');
    await mkdir(join(pkgDir, 'bin'), { recursive: true });
    await mkdir(join(pkgDir, 'dist'), { recursive: true });
    await writeFile(join(pkgDir, 'bin', 'branded-env-prefix.cjs'), "const R = ['CODEBUDDY_AUTH_SNAPSHOT_PATH'];\n", 'utf8');
    await writeFile(join(pkgDir, 'dist', 'codebuddy-headless.js'), '// headless\n', 'utf8');
    const mockCli = join(pkgDir, 'bin', 'codebuddy');
    await writeFile(
      mockCli,
      `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
const inMem = process.env.CODEBUDDY_CREDENTIALS_IN_MEMORY;
const snapPath = process.env.CODEBUDDY_AUTH_SNAPSHOT_PATH;
const snap = snapPath ? JSON.parse(fs.readFileSync(snapPath, 'utf8')) : null;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'user') {
    const summary = JSON.stringify({
      inMem,
      accessToken: snap?.session?.auth?.accessToken ?? null,
      refreshToken: snap?.session?.auth?.refreshToken ?? null,
      hasSnapPath: Boolean(snapPath),
    });
    process.stdout.write(JSON.stringify({
      type: 'assistant',
      session_id: 'cb-' + process.pid,
      message: { id: 'm1', content: [{ type: 'text', text: summary }] },
    }) + '\\n');
    process.stdout.write(JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: 'cb-' + process.pid,
    }) + '\\n');
    process.exit(0);
  }
});
`,
      'utf8',
    );
    await chmod(mockCli, 0o755);

    const secrets = memorySecrets();
    const snapPaths: string[] = [];
    const baseEnv = { ...process.env, HOME: homeDir, USERPROFILE: homeDir };
    const host: UnattendedRunnerHost = {
      getActiveDshClient: () => undefined,
      getDshConfig: () => ({ configuredPath: '', profile: 'web', env: baseEnv }),
      getCodebuddyConfig: () => ({ configuredPath: mockCli, env: baseEnv }),
      getEnvForProfile: () => baseEnv,
      prepareLaunchContext: async (_profile, env, options) => {
        const res = await prepareCodebuddyOAuthLaunch({
          command: options?.command ?? mockCli,
          accountId: systemAccountId('codebuddy'),
          storageRoot,
          cwd: root,
          baseEnv: env,
          secrets,
          holdLeaseForRun: true,
        });
        if (res.env.CODEBUDDY_AUTH_SNAPSHOT_PATH) snapPaths.push(res.env.CODEBUDDY_AUTH_SNAPSHOT_PATH);
        return {
          env: res.env,
          ...(res.handoverAccessToken ? { codebuddyHandoverAccessToken: res.handoverAccessToken } : {}),
          ...(res.cleanup ? { cleanup: res.cleanup } : {}),
        };
      },
      extensionVersion: '0.0.0-test',
      log: () => undefined,
    };

    const outcomes = await Promise.all(
      ['WP-2b', 'WP-2c', 'WP-3a'].map((label) =>
        runCodebuddyUnattended(
          host,
          { id: 'codebuddy', name: 'CodeBuddy', kind: 'codebuddy' },
          {
            profile: { id: 'codebuddy', name: 'CodeBuddy', kind: 'codebuddy' },
            projectPath: root,
            prompt: `Run ${label}`,
            permission: 'workspace-write',
            onSessionCreated: () => undefined,
          },
        ),
      ),
    );

    expect(snapPaths).toHaveLength(3);
    for (const outcome of outcomes) {
      expect(outcome.status).toBe('succeeded');
      const parsed = JSON.parse(outcome.output ?? '{}') as {
        inMem: string;
        accessToken: string;
        refreshToken: string;
        hasSnapPath: boolean;
      };
      expect(parsed).toEqual({
        inMem: '1',
        accessToken: 'at-e2e-parallel',
        refreshToken: '',
        hasSnapPath: true,
      });
    }
    // 全部子进程退出后临时快照文件均被清理
    for (const p of snapPaths) {
      await expect(stat(p)).rejects.toThrow();
    }
  });
});
