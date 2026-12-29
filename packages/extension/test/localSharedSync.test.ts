import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountConfig, ProviderConfig } from '@harness-deck/shared';
import type { HostPlatform, KeyValueStore, SecretStore, SettingsStore } from '../src/host/HostPlatform.ts';
import { createGatewayGovernanceModule } from '../src/host/modules/gatewayGovernanceModule.ts';
import { accountApiKeySecretKey, accountCookieSecretKey, accountSlotSecretKey } from '../src/accounts/AccountStore.ts';
import { providerPoolSecretKey, providerSecretKey } from '../src/providers/ProviderStore.ts';
import { CONFIG_SYNC_STATE_STORAGE_KEY, LOCAL_SHARED_SYNC_STORAGE_ID } from '../src/storage/ConfigSyncService.ts';
import { FileKeyValueStore, FileSettingsStore } from '../src/sidecar/fileStores.ts';
import {
  claimScheduleExecution,
  resolveLocalSharedDir,
  SyncedKeyValueStore,
  SyncedSettingsStore,
} from '../src/storage/localSharedSync.ts';
import { MemoryStore } from '../src/memory/MemoryStore.ts';
import { WorkbenchHub } from '../src/hub/WorkbenchHub.ts';

class InMemoryKvStore implements KeyValueStore {
  readonly data = new Map<string, unknown>();
  get<T>(key: string): T | undefined {
    return this.data.get(key) as T | undefined;
  }
  async update(key: string, value: unknown): Promise<void> {
    if (value === undefined) this.data.delete(key);
    else this.data.set(key, value);
  }
}

class InMemoryVscodeSettingsStore implements SettingsStore {
  readonly values = new Map<string, unknown>();
  private readonly listeners = new Set<(changedKeys: ReadonlySet<string>) => void>();

  get<T>(key: string, defaultValue: T): T {
    return this.values.has(key) ? (this.values.get(key) as T) : defaultValue;
  }

  getExplicit(key: string): unknown {
    return this.values.get(key);
  }

  async update(key: string, value: unknown): Promise<void> {
    if (value === undefined) this.values.delete(key);
    else this.values.set(key, value);
    for (const listener of this.listeners) listener(new Set([key]));
  }

  getHttpProxy(): string | undefined {
    return undefined;
  }

  onDidChange(listener: (changedKeys: ReadonlySet<string>) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('Local Shared Real-Time Sync (VS Code ↔ Desktop)', () => {
  it('resolveLocalSharedDir 支持默认 ~/.halo/shared、显式覆盖与禁用开关', () => {
    expect(resolveLocalSharedDir({}, '/home/alice')).toBe(join('/home/alice', '.halo', 'shared'));
    expect(resolveLocalSharedDir({ VITEST: 'true' }, '/home/alice')).toBeUndefined();
    expect(
      resolveLocalSharedDir({ VITEST: 'true', HARNESS_DECK_SHARED_DIR: '/tmp/custom-halo-sync' }, '/home/alice'),
    ).toBe('/tmp/custom-halo-sync');
    expect(
      resolveLocalSharedDir(
        { HARNESS_DECK_DISABLE_LOCAL_SYNC: '1', HARNESS_DECK_SHARED_DIR: '/tmp/custom-halo-sync' },
        '/home/alice',
      ),
    ).toBeUndefined();
  });

  it('SyncedSettingsStore 首次接入按 id/key 无损合并老配置，并支持双向实时同步与删除传播', async () => {
    const root = await makeTempDir('halo-sync-settings-');
    const sharedDir = join(root, 'shared');
    const desktopSettingsPath = join(root, 'desktop', 'settings.json');
    const desktopGlobalPath = join(root, 'desktop', 'global-state.json');

    // 1. 模拟 VS Code 已有旧配置（provider-a、project-a、ui.theme=dark）
    const vscodeRawSettings = new InMemoryVscodeSettingsStore();
    const vscodeLocalState = new InMemoryKvStore();
    vscodeRawSettings.values.set('providers', [{ id: 'provider-a', name: 'OpenAI' }]);
    vscodeRawSettings.values.set('projects', { '/repo/a': { setupCommand: 'pnpm i' } });
    vscodeRawSettings.values.set('ui.theme', 'dark');

    // 2. 模拟桌面端也已有独立旧配置（provider-b、project-b）
    const desktopRawSettings = await FileSettingsStore.open(desktopSettingsPath);
    const desktopRawGlobal = await FileKeyValueStore.open(desktopGlobalPath);
    cleanups.push(() => desktopRawSettings.dispose());
    cleanups.push(() => desktopRawGlobal.dispose());
    await desktopRawSettings.update('providers', [{ id: 'provider-b', name: 'Anthropic' }]);
    await desktopRawSettings.update('projects', { '/repo/b': { setupCommand: 'npm i' } });
    await desktopRawSettings.flush();

    let clock = 1_000;
    const vscodeSynced = new SyncedSettingsStore({
      sharedDir,
      now: () => (clock += 10),
      adapter: {
        store: vscodeRawSettings,
        localState: vscodeLocalState,
        getExplicit: (k) => vscodeRawSettings.getExplicit(k),
        applyExternal: (k, v) => vscodeRawSettings.update(k, v),
      },
    });
    cleanups.push(() => vscodeSynced.dispose());
    await vscodeSynced.flush();

    const desktopSynced = new SyncedSettingsStore({
      sharedDir,
      now: () => (clock += 10),
      adapter: {
        store: desktopRawSettings,
        localState: desktopRawGlobal,
        getExplicit: (k) => desktopRawSettings.getExplicit(k),
        applyExternal: (k, v) => desktopRawSettings.applyExternalUpdate(k, v),
      },
    });
    cleanups.push(() => desktopSynced.dispose());
    await desktopSynced.flush();
    await vscodeSynced.reloadFromDisk();

    // 首次同步后两边均保留彼此的服务商与项目配置，且桌面端自动同步了 ui.theme
    const vscodeProviders = vscodeSynced.get<Array<{ id: string }>>('providers', []);
    const desktopProviders = desktopSynced.get<Array<{ id: string }>>('providers', []);
    expect(vscodeProviders.map((p) => p.id).sort()).toEqual(['provider-a', 'provider-b']);
    expect(desktopProviders.map((p) => p.id).sort()).toEqual(['provider-a', 'provider-b']);
    expect(Object.keys(vscodeSynced.get<Record<string, unknown>>('projects', {})).sort()).toEqual([
      '/repo/a',
      '/repo/b',
    ]);
    expect(desktopSynced.get('ui.theme', 'auto')).toBe('dark');

    // 3. 桌面端修改配置 -> VS Code 实时收到变更事件且不触发回环
    const vscodeChanges: string[] = [];
    vscodeSynced.onDidChange((keys) => {
      for (const k of keys) vscodeChanges.push(k);
    });
    await desktopSynced.update('ui.theme', 'light');
    await desktopSynced.flush();

    const reloadedKeys = await vscodeSynced.reloadFromDisk();
    expect(reloadedKeys.has('ui.theme')).toBe(true);
    expect(vscodeSynced.get('ui.theme', 'auto')).toBe('light');
    expect(vscodeChanges).toContain('ui.theme');

    // 4. VS Code 恢复默认（删除配置键）-> 桌面端收到 tombstone 并清除
    await vscodeSynced.update('ui.theme', undefined);
    await vscodeSynced.flush();
    const desktopReloaded = await desktopSynced.reloadFromDisk();
    expect(desktopReloaded.has('ui.theme')).toBe(true);
    expect(desktopRawSettings.getExplicit('ui.theme')).toBeUndefined();
  });

  it('SyncedKeyValueStore 并发合并会话注册表、同步已删除会话，且隔离非白名单键', async () => {
    const root = await makeTempDir('halo-sync-kv-');
    const sharedDir = join(root, 'shared');
    const vscodeLocal = new InMemoryKvStore();
    const desktopLocal = new InMemoryKvStore();

    let clock = 5_000;
    const vscodeKv = new SyncedKeyValueStore({
      localStore: vscodeLocal,
      sharedDir,
      now: () => (clock += 10),
    });
    const desktopKv = new SyncedKeyValueStore({
      localStore: desktopLocal,
      sharedDir,
      now: () => (clock += 10),
    });
    cleanups.push(() => vscodeKv.dispose());
    cleanups.push(() => desktopKv.dispose());

    // 非白名单键仅本地保留，不跨端同步
    await vscodeKv.update('harnessDeck.warmCatalogCache', { localOnly: true });
    await vscodeKv.flush();
    await desktopKv.reloadFromDisk();
    expect(desktopKv.get('harnessDeck.warmCatalogCache')).toBeUndefined();

    // 双端并发新增不同会话 -> Read-Modify-Write 合并保留两条会话
    await vscodeKv.update('harnessDeck.hub.sessionRegistry', [
      { id: 's1', backendId: 'claude', title: 'VS Code Session', projectPath: '/repo', updatedAt: 100, createdAt: 100 },
    ]);
    await desktopKv.update('harnessDeck.hub.sessionRegistry', [
      { id: 's2', backendId: 'claude', title: 'Desktop Session', projectPath: '/repo', updatedAt: 110, createdAt: 110 },
    ]);
    await Promise.all([vscodeKv.flush(), desktopKv.flush()]);

    await vscodeKv.reloadFromDisk();
    await desktopKv.reloadFromDisk();
    const vsList = vscodeKv.get<Array<{ id: string }>>('harnessDeck.hub.sessionRegistry') ?? [];
    const dtList = desktopKv.get<Array<{ id: string }>>('harnessDeck.hub.sessionRegistry') ?? [];
    expect(vsList.map((s) => s.id).sort()).toEqual(['s1', 's2']);
    expect(dtList.map((s) => s.id).sort()).toEqual(['s1', 's2']);

    // VS Code 删除 s1 -> 桌面端同步删除且 deletedSessions 保留记录
    const desktopNotified: string[] = [];
    desktopKv.onDidExternalChange((keys) => {
      for (const k of keys ?? []) desktopNotified.push(k);
    });
    await vscodeKv.update('harnessDeck.hub.deletedSessions', ['claude:s1']);
    await vscodeKv.update('harnessDeck.hub.sessionRegistry', [
      { id: 's2', backendId: 'claude', title: 'Desktop Session', projectPath: '/repo', updatedAt: 110, createdAt: 110 },
    ]);
    await vscodeKv.flush();

    await desktopKv.reloadFromDisk();
    expect(desktopNotified).toContain('harnessDeck.hub.deletedSessions');
    expect(desktopNotified).toContain('harnessDeck.hub.sessionRegistry');
    expect((desktopKv.get<Array<{ id: string }>>('harnessDeck.hub.sessionRegistry') ?? []).map((s) => s.id)).toEqual([
      's2',
    ]);
    expect(desktopKv.get<string[]>('harnessDeck.hub.deletedSessions')).toEqual(['claude:s1']);
  });

  it('MemoryStore 支持旧目录一次性无损迁移、跨进程并发合并落盘与外部变更实时重载', async () => {
    const root = await makeTempDir('halo-sync-memory-');
    const sharedFile = join(root, 'shared', 'memory.json');
    const legacyA = join(root, 'vscode-storage', 'memory.json');
    const markerA = join(root, 'vscode-storage', '.memory-migrated-v1');
    const legacyB = join(root, 'desktop-storage', 'memory.json');
    const markerB = join(root, 'desktop-storage', '.memory-migrated-v1');

    // 预置两个旧端各自独立积累的历史记忆
    const seedA = new MemoryStore({ filePath: legacyA, persistDebounceMs: 0 });
    await seedA.load();
    const mA = seedA.add({ content: 'VS Code 偏好 TypeScript 严格模式', scope: 'global' });
    await seedA.flush();
    seedA.dispose();

    const seedB = new MemoryStore({ filePath: legacyB, persistDebounceMs: 0 });
    await seedB.load();
    const mB = seedB.add({ content: 'Desktop 偏好 pnpm 包管理器', scope: 'global' });
    await seedB.flush();
    seedB.dispose();

    // 两端依次接入共享 memory.json，自动一次性合并旧数据
    const storeA = new MemoryStore({
      filePath: sharedFile,
      legacyFilePath: legacyA,
      migrationMarkerPath: markerA,
      watchExternal: true,
      persistDebounceMs: 0,
    });
    cleanups.push(() => storeA.dispose());
    await storeA.load();
    await storeA.flush();

    const storeB = new MemoryStore({
      filePath: sharedFile,
      legacyFilePath: legacyB,
      migrationMarkerPath: markerB,
      watchExternal: true,
      persistDebounceMs: 0,
    });
    cleanups.push(() => storeB.dispose());
    await storeB.load();
    await storeB.flush();

    await storeA.reloadFromDisk();
    expect(storeA.list().map((e) => e.id).sort()).toEqual([mA.id, mB.id].sort());
    expect(storeB.list().map((e) => e.id).sort()).toEqual([mA.id, mB.id].sort());

    // 在 storeA 删除一条旧迁移记忆后，storeB 重载同步删除且重新创建实例不会从旧文件复活
    const onChangeB = vi.fn();
    storeB.onChange(onChangeB);
    storeA.remove(mA.id);
    await storeA.flush();

    expect(await storeB.reloadFromDisk()).toBe(true);
    expect(onChangeB).toHaveBeenCalled();
    expect(storeB.get(mA.id)).toBeUndefined();

    // 并发在两端分别新增记忆 -> Read-Modify-Write 均保留
    const addedA = storeA.add({ content: '实时同步记忆 A', scope: 'global' });
    const addedB = storeB.add({ content: '实时同步记忆 B', scope: 'global' });
    await Promise.all([storeA.flush(), storeB.flush()]);
    await storeA.reloadFromDisk();
    await storeB.reloadFromDisk();

    expect(storeA.get(addedA.id)?.content).toBe('实时同步记忆 A');
    expect(storeA.get(addedB.id)?.content).toBe('实时同步记忆 B');
    expect(storeB.get(addedA.id)?.content).toBe('实时同步记忆 A');
    expect(storeB.get(addedB.id)?.content).toBe('实时同步记忆 B');

    // 验证重启 storeA 后已删除的 mA 不会复活
    const storeA2 = new MemoryStore({
      filePath: sharedFile,
      legacyFilePath: legacyA,
      migrationMarkerPath: markerA,
      watchExternal: true,
      persistDebounceMs: 0,
    });
    cleanups.push(() => storeA2.dispose());
    await storeA2.load();
    expect(storeA2.get(mA.id)).toBeUndefined();
    expect(storeA2.get(addedB.id)?.content).toBe('实时同步记忆 B');

    // 验证迁移标记文件已落盘
    const markerContent = await readFile(markerA, 'utf8');
    expect(Number(markerContent.trim())).toBeGreaterThan(0);
  });

  it('WorkbenchHub 双端实时同步定时规则与会话元数据，且跨进程抢占锁防止重复执行', async () => {
    const root = await makeTempDir('halo-sync-hub-');
    const sharedDir = join(root, 'shared');
    const projectPath = join(root, 'proj');
    const localA = new InMemoryKvStore();
    const localB = new InMemoryKvStore();

    let clock = 1_700_000_000_000;
    const kvA = new SyncedKeyValueStore({ localStore: localA, sharedDir, now: () => (clock += 10) });
    const kvB = new SyncedKeyValueStore({ localStore: localB, sharedDir, now: () => (clock += 10) });
    cleanups.push(() => kvA.dispose());
    cleanups.push(() => kvB.dispose());

    const runSpy = vi.fn(async () => ({ status: 'succeeded' as const, summary: 'done', sessionId: 'run-sess' }));
    const makeHub = (kv: SyncedKeyValueStore) =>
      new WorkbenchHub({
        globalState: kv,
        sharedSyncRoot: sharedDir,
        runner: { run: runSpy } as unknown as import('../src/hub/UnattendedRunner.ts').UnattendedRunner,
        locale: () => 'zh',
        isWorkspaceTrusted: () => true,
        isWebviewVisible: () => true,
        workspacePath: () => projectPath,
        projects: () => ({ currentPath: projectPath, recent: [{ path: projectPath, name: 'proj', lastOpenedAt: 1 }], configs: {} }),
        profiles: () => [{ id: 'claude', kind: 'claude', name: 'Claude' }],
        schedulePermission: () => 'read-only',
        activeContext: () => undefined,
        switchProjectAndBackend: async () => undefined,
        switchSessionInActive: async () => undefined,
        openNewSessionInActive: async () => undefined,
        startProgrammaticSession: async () => undefined,
        post: () => undefined,
        focusView: async () => undefined,
        openPanel: () => undefined,
        log: () => undefined,
        now: () => 1_700_000_060_000,
        enableTimer: false,
        enableGitWatch: false,
      });

    const hubA = makeHub(kvA);
    const hubB = makeHub(kvB);
    cleanups.push(() => hubA.dispose());
    cleanups.push(() => hubB.dispose());

    // Hub A 创建定时任务 -> Hub B 实时同步可见
    await hubA.handleMessage({
      type: 'upsertSchedule',
      payload: {
        name: '每日巡检',
        prompt: '检查构建状态',
        frequency: { kind: 'daily', time: '09:00' },
        projectPath,
        backendId: 'claude',
        enabled: true,
      },
    });
    await kvA.flush();
    await kvB.reloadFromDisk();

    expect(hubB.state().schedules).toHaveLength(1);
    const ruleId = hubB.state().schedules[0]!.id;
    expect(hubB.state().schedules[0]?.name).toBe('每日巡检');

    // 两端同时触发同一分钟槽位的定时执行 -> 跨进程抢占锁保证只执行一次
    const claim1 = await claimScheduleExecution(sharedDir, ruleId, '28333334');
    const claim2 = await claimScheduleExecution(sharedDir, ruleId, '28333334');
    expect(claim1).toBeDefined();
    expect(claim2).toBeUndefined();
    await claim1?.release();

    // 释放后同一分钟槽位仍不重复抢占；下一分钟槽位可正常抢占
    expect(await claimScheduleExecution(sharedDir, ruleId, '28333334')).toBeUndefined();
    const nextSlotClaim = await claimScheduleExecution(sharedDir, ruleId, '28333335');
    expect(nextSlotClaim).toBeDefined();
    await nextSlotClaim?.release();

    // 通过 Hub A + Hub B 并发调用 executeScheduleRule('schedule') 验证端到端仅执行一次
    await Promise.all([
      hubA.executeScheduleRule(ruleId, 'schedule'),
      hubB.executeScheduleRule(ruleId, 'schedule'),
    ]);
    expect(runSpy).toHaveBeenCalledTimes(1);
  });

  it('ConfigSync 本地共享目录 (__local_shared__) 实现 VS Code ↔ 桌面端零知识双向加密同步（含密钥池与账号凭据）', async () => {
    const root = await makeTempDir('halo-local-enc-sync-');
    const sharedDir = join(root, 'shared');

    const createClient = (name: string) => {
      const kv = new InMemoryKvStore();
      const settings = new InMemoryVscodeSettingsStore();
      const secretMap = new Map<string, string>();
      const secretListeners = new Set<(key: string) => void>();
      const secrets: SecretStore = {
        get: async (k) => secretMap.get(k),
        store: async (k, v) => {
          secretMap.set(k, v);
          for (const fn of secretListeners) fn(k);
        },
        delete: async (k) => {
          secretMap.delete(k);
          for (const fn of secretListeners) fn(k);
        },
        onDidChange: (listener) => {
          secretListeners.add(listener);
          return () => secretListeners.delete(listener);
        },
      };
      let providers: ProviderConfig[] = [];
      let accounts: AccountConfig[] = [];

      const platform = {
        globalState: kv,
        settings,
        secrets,
      } as unknown as HostPlatform;

      const mod = createGatewayGovernanceModule({
        platform,
        storageRoot: join(root, name),
        sharedSyncRoot: sharedDir,
        post: () => undefined,
        log: () => undefined,
        resetProviderCooldown: () => undefined,
        resolveRemoteStorageAdapter: async () => undefined,
        readProviders: () => providers,
        readAccounts: () => accounts,
        readBackendChannels: () => ({}),
        getAccountAutomation: () => ({
          autoSwitchEnabled: false,
          autoSwitchThresholdPercent: 5,
          autoSwitchStrategy: 'highest-quota',
          autoRefreshIntervalMin: 0,
        }),
        readMcpServers: () => [],
        readProtocolGatewayEnabled: () => false,
        applySyncedPayload: async (merged) => {
          if (merged.providers) providers = [...merged.providers];
          if (merged.accounts) accounts = [...merged.accounts];
          if (merged.providerSecrets) {
            for (const [pid, key] of Object.entries(merged.providerSecrets)) {
              await secrets.store(providerSecretKey(pid), key);
            }
          }
          if (merged.providerPoolSecrets) {
            for (const [pid, slots] of Object.entries(merged.providerPoolSecrets)) {
              for (const [sid, key] of Object.entries(slots)) {
                await secrets.store(providerPoolSecretKey(pid, sid), key);
              }
            }
          }
          if (merged.accountSecrets) {
            for (const [aid, sec] of Object.entries(merged.accountSecrets)) {
              if (sec.apiKey) await secrets.store(accountApiKeySecretKey(aid), sec.apiKey);
              if (sec.usageCookie) await secrets.store(accountCookieSecretKey(aid), sec.usageCookie);
              if (sec.slotRaw) await secrets.store(accountSlotSecretKey(aid), sec.slotRaw);
            }
          }
        },
        readRecentProjects: () => [],
        readProjectConfigs: () => ({}),
        readRegistryProjectPaths: () => [],
        relocateHaloProjectRefs: async () => undefined,
        pushProviders: () => undefined,
        pushAccounts: () => undefined,
        pushProjects: () => undefined,
      });
      cleanups.push(() => mod.dispose());
      return {
        mod,
        secrets,
        secretMap,
        getProviders: () => providers,
        setProviders: (next: typeof providers) => {
          providers = next;
        },
        getAccounts: () => accounts,
        setAccounts: (next: typeof accounts) => {
          accounts = next;
        },
      };
    };

    const vsClient = createClient('vscode');
    const desktopClient = createClient('desktop');

    // VS Code 端有服务商 p1（主密钥 + keyPool 槽位密钥）与账号 acc1（apiKey + cookie + slot）
    vsClient.setProviders([
      {
        id: 'p1',
        name: 'Primary Gateway',
        models: [],
        boundBackendIds: ['claude'],
        keyPool: [{ id: 'slot-1', label: 'Backup' }],
      },
    ]);
    vsClient.setAccounts([{ id: 'acc1', backendId: 'codex', label: 'Work', createdAt: 1 }]);
    await vsClient.secrets.store(providerSecretKey('p1'), 'sk-vscode-main-secret');
    await vsClient.secrets.store(providerPoolSecretKey('p1', 'slot-1'), 'sk-vscode-pool-secret');
    await vsClient.secrets.store(accountApiKeySecretKey('acc1'), 'sk-acc1-key');
    await vsClient.secrets.store(accountCookieSecretKey('acc1'), 'session=secret-cookie');
    await vsClient.secrets.store(accountSlotSecretKey('acc1'), '{"token":"oauth-xyz"}');

    // Desktop 端有自己独立的服务商 p2 + 密钥
    desktopClient.setProviders([{ id: 'p2', name: 'Desktop Provider', models: [], boundBackendIds: ['pi'] }]);
    await desktopClient.secrets.store(providerSecretKey('p2'), 'sk-desktop-secret');

    // 两端依次开启 __local_shared__ 并保存相同口令
    vsClient.mod.handleMessage({
      type: 'setConfigSync',
      payload: {
        enabled: true,
        storageId: LOCAL_SHARED_SYNC_STORAGE_ID,
        includeSecrets: true,
        autoSyncIntervalMin: 0,
        passphrase: 'shared-zero-knowledge-pass',
      },
    });
    await vsClient.mod.flush();

    // 校验落盘密文绝不含任何明文密钥
    const diskRaw = await readFile(join(sharedDir, 'halo-sync-bundle.enc.json'), 'utf8');
    expect(diskRaw).toContain('"cipher": "aes-256-gcm"');
    expect(diskRaw).not.toContain('sk-vscode-main-secret');
    expect(diskRaw).not.toContain('sk-vscode-pool-secret');
    expect(diskRaw).not.toContain('sk-acc1-key');
    expect(diskRaw).not.toContain('oauth-xyz');

    desktopClient.mod.handleMessage({
      type: 'setConfigSync',
      payload: {
        enabled: true,
        storageId: LOCAL_SHARED_SYNC_STORAGE_ID,
        includeSecrets: true,
        autoSyncIntervalMin: 0,
        passphrase: 'shared-zero-knowledge-pass',
      },
    });
    await desktopClient.mod.flush();

    // Desktop 端自动拉取合并了 p1（含主密钥与 keyPool 密钥）与 acc1 全部凭据，同时保留自己的 p2
    expect(desktopClient.getProviders().map((p) => p.id).sort()).toEqual(['p1', 'p2']);
    expect(desktopClient.secretMap.get(providerSecretKey('p1'))).toBe('sk-vscode-main-secret');
    expect(desktopClient.secretMap.get(providerPoolSecretKey('p1', 'slot-1'))).toBe('sk-vscode-pool-secret');
    expect(desktopClient.secretMap.get(accountApiKeySecretKey('acc1'))).toBe('sk-acc1-key');
    expect(desktopClient.secretMap.get(accountCookieSecretKey('acc1'))).toBe('session=secret-cookie');
    expect(desktopClient.secretMap.get(accountSlotSecretKey('acc1'))).toBe('{"token":"oauth-xyz"}');
    expect(desktopClient.secretMap.get(providerSecretKey('p2'))).toBe('sk-desktop-secret');

    // VS Code 端同步合并后也拿到 Desktop 的 p2 与密钥
    await vsClient.mod.syncEncryptedNow();
    expect(vsClient.getProviders().map((p) => p.id).sort()).toEqual(['p1', 'p2']);
    expect(vsClient.secretMap.get(providerSecretKey('p2'))).toBe('sk-desktop-secret');
  });

  it('ConfigSync 双向加密同步通过 tombstone 传播服务商/账号/密钥删除且永不复活（含跨重启与重新添加）', async () => {
    const root = await makeTempDir('halo-enc-tombstone-');
    const sharedDir = join(root, 'shared');

    const createClient = (name: string, reused?: { kv: InMemoryKvStore; secretMap: Map<string, string>; providers: ProviderConfig[]; accounts: AccountConfig[] }) => {
      const kv = reused?.kv ?? new InMemoryKvStore();
      const settings = new InMemoryVscodeSettingsStore();
      const secretMap = reused?.secretMap ?? new Map<string, string>();
      const secretListeners = new Set<(key: string) => void>();
      const secrets: SecretStore = {
        get: async (k) => secretMap.get(k),
        store: async (k, v) => {
          secretMap.set(k, v);
          for (const fn of secretListeners) fn(k);
        },
        delete: async (k) => {
          secretMap.delete(k);
          for (const fn of secretListeners) fn(k);
        },
        onDidChange: (listener) => {
          secretListeners.add(listener);
          return () => secretListeners.delete(listener);
        },
      };
      let providers: ProviderConfig[] = reused ? [...reused.providers] : [];
      let accounts: AccountConfig[] = reused ? [...reused.accounts] : [];

      const platform = {
        globalState: kv,
        settings,
        secrets,
      } as unknown as HostPlatform;

      const mod = createGatewayGovernanceModule({
        platform,
        storageRoot: join(root, name),
        sharedSyncRoot: sharedDir,
        post: () => undefined,
        log: () => undefined,
        resetProviderCooldown: () => undefined,
        resolveRemoteStorageAdapter: async () => undefined,
        readProviders: () => providers,
        readAccounts: () => accounts,
        readBackendChannels: () => ({}),
        getAccountAutomation: () => ({
          autoSwitchEnabled: false,
          autoSwitchThresholdPercent: 5,
          autoSwitchStrategy: 'highest-quota',
          autoRefreshIntervalMin: 0,
        }),
        readMcpServers: () => [],
        readProtocolGatewayEnabled: () => false,
        applySyncedPayload: async (merged) => {
          if (merged.providers !== undefined) providers = [...merged.providers];
          if (merged.accounts !== undefined) accounts = [...merged.accounts];
          if (merged.includesSecrets && merged.tombstones?.providerSecrets) {
            for (const pid of Object.keys(merged.tombstones.providerSecrets)) {
              if (!merged.providerSecrets?.[pid]) await secrets.delete(providerSecretKey(pid));
            }
          }
          if (merged.includesSecrets && merged.tombstones?.providerPoolSecrets) {
            for (const [pid, slots] of Object.entries(merged.tombstones.providerPoolSecrets)) {
              for (const sid of Object.keys(slots)) {
                if (!merged.providerPoolSecrets?.[pid]?.[sid]) {
                  await secrets.delete(providerPoolSecretKey(pid, sid));
                }
              }
            }
          }
          if (merged.includesSecrets && merged.tombstones?.accountSecrets) {
            for (const [aid, fields] of Object.entries(merged.tombstones.accountSecrets)) {
              const live = merged.accountSecrets?.[aid];
              if (fields.apiKey !== undefined && !live?.apiKey) await secrets.delete(accountApiKeySecretKey(aid));
              if (fields.usageCookie !== undefined && !live?.usageCookie) await secrets.delete(accountCookieSecretKey(aid));
              if (fields.slotRaw !== undefined && !live?.slotRaw) await secrets.delete(accountSlotSecretKey(aid));
            }
          }
          if (merged.providerSecrets) {
            for (const [pid, key] of Object.entries(merged.providerSecrets)) {
              await secrets.store(providerSecretKey(pid), key);
            }
          }
          if (merged.providerPoolSecrets) {
            for (const [pid, slots] of Object.entries(merged.providerPoolSecrets)) {
              for (const [sid, key] of Object.entries(slots)) {
                await secrets.store(providerPoolSecretKey(pid, sid), key);
              }
            }
          }
          if (merged.accountSecrets) {
            for (const [aid, sec] of Object.entries(merged.accountSecrets)) {
              if (sec.apiKey) await secrets.store(accountApiKeySecretKey(aid), sec.apiKey);
              if (sec.usageCookie) await secrets.store(accountCookieSecretKey(aid), sec.usageCookie);
              if (sec.slotRaw) await secrets.store(accountSlotSecretKey(aid), sec.slotRaw);
            }
          }
        },
        readRecentProjects: () => [],
        readProjectConfigs: () => ({}),
        readRegistryProjectPaths: () => [],
        relocateHaloProjectRefs: async () => undefined,
        pushProviders: () => undefined,
        pushAccounts: () => undefined,
        pushProjects: () => undefined,
      });
      cleanups.push(() => mod.dispose());
      return {
        mod,
        kv,
        secrets,
        secretMap,
        getProviders: () => providers,
        setProviders: (next: ProviderConfig[]) => {
          providers = next;
        },
        getAccounts: () => accounts,
        setAccounts: (next: AccountConfig[]) => {
          accounts = next;
        },
      };
    };

    const vsClient = createClient('vscode');
    const desktopClient = createClient('desktop');

    vsClient.setProviders([
      { id: 'p1', name: 'Keep', models: [], boundBackendIds: ['claude'], keyPool: [{ id: 's1', label: 'Slot1' }] },
      { id: 'p2', name: 'ToDelete', models: [], boundBackendIds: ['codex'] },
    ]);
    vsClient.setAccounts([{ id: 'acc1', backendId: 'codex', label: 'Work', createdAt: 1 }]);
    await vsClient.secrets.store(providerSecretKey('p1'), 'sk-keep');
    await vsClient.secrets.store(providerPoolSecretKey('p1', 's1'), 'sk-pool-s1');
    await vsClient.secrets.store(providerSecretKey('p2'), 'sk-delete-me');
    await vsClient.secrets.store(accountApiKeySecretKey('acc1'), 'sk-acc1');
    await vsClient.secrets.store(accountCookieSecretKey('acc1'), 'cookie-delete-me');

    for (const c of [vsClient, desktopClient]) {
      c.mod.handleMessage({
        type: 'setConfigSync',
        payload: {
          enabled: true,
          storageId: LOCAL_SHARED_SYNC_STORAGE_ID,
          includeSecrets: true,
          autoSyncIntervalMin: 0,
          passphrase: 'tombstone-pass',
        },
      });
      await c.mod.flush();
    }
    expect(desktopClient.getProviders().map((p) => p.id).sort()).toEqual(['p1', 'p2']);
    expect(desktopClient.secretMap.get(providerSecretKey('p2'))).toBe('sk-delete-me');

    // 验证持久化同步基线绝不含任何明文密钥
    const persistedStateJson = JSON.stringify(vsClient.kv.get(CONFIG_SYNC_STATE_STORAGE_KEY));
    expect(persistedStateJson).not.toContain('sk-keep');
    expect(persistedStateJson).not.toContain('sk-delete-me');
    expect(persistedStateJson).not.toContain('cookie-delete-me');

    // 1. VS Code 删除服务商 p2、清除 p1 的 pool secret 与 acc1 的 cookie 并推送
    vsClient.setProviders([
      { id: 'p1', name: 'Keep', models: [], boundBackendIds: ['claude'], keyPool: [{ id: 's1', label: 'Slot1' }] },
    ]);
    await vsClient.secrets.delete(providerSecretKey('p2'));
    await vsClient.secrets.delete(providerPoolSecretKey('p1', 's1'));
    await vsClient.secrets.delete(accountCookieSecretKey('acc1'));
    await vsClient.mod.syncEncryptedNow();

    // 2. Desktop 拉取并双向同步：p2 及对应密钥被删除，且再次双向同步后不会把 p2 推回复活
    await desktopClient.mod.syncEncryptedNow();
    expect(desktopClient.getProviders().map((p) => p.id)).toEqual(['p1']);
    expect(desktopClient.secretMap.get(providerSecretKey('p2'))).toBeUndefined();
    expect(desktopClient.secretMap.get(providerPoolSecretKey('p1', 's1'))).toBeUndefined();
    expect(desktopClient.secretMap.get(accountCookieSecretKey('acc1'))).toBeUndefined();
    expect(desktopClient.secretMap.get(accountApiKeySecretKey('acc1'))).toBe('sk-acc1');

    // 连续双向同步验证 p2 永不复活
    await desktopClient.mod.syncEncryptedNow();
    await vsClient.mod.syncEncryptedNow();
    expect(vsClient.getProviders().map((p) => p.id)).toEqual(['p1']);
    expect(desktopClient.getProviders().map((p) => p.id)).toEqual(['p1']);

    // 3. 重新添加同 ID 服务商 p2 -> 新条目时间戳高于旧 tombstone，可重新同步到对端
    vsClient.setProviders([
      { id: 'p1', name: 'Keep', models: [], boundBackendIds: ['claude'], keyPool: [{ id: 's1', label: 'Slot1' }] },
      { id: 'p2', name: 'Recreated', models: [], boundBackendIds: ['codex'] },
    ]);
    await vsClient.secrets.store(providerSecretKey('p2'), 'sk-recreated');
    await vsClient.mod.syncEncryptedNow();
    await desktopClient.mod.syncEncryptedNow();
    expect(desktopClient.getProviders().map((p) => [p.id, p.name])).toEqual([
      ['p1', 'Keep'],
      ['p2', 'Recreated'],
    ]);
    expect(desktopClient.secretMap.get(providerSecretKey('p2'))).toBe('sk-recreated');

    // 4. 模拟 VS Code 重启后（重启前删掉 p2 尚未推送），借助持久化基线依然能传播删除而不复活
    const vsSnapshotProviders = [{ id: 'p1', name: 'Keep', models: [], boundBackendIds: ['claude'] }];
    await vsClient.secrets.delete(providerSecretKey('p2'));
    vsClient.mod.dispose();
    const vsRestarted = createClient('vscode', {
      kv: vsClient.kv,
      secretMap: vsClient.secretMap,
      providers: vsSnapshotProviders,
      accounts: vsClient.getAccounts(),
    });
    await vsRestarted.mod.hydrateOnBoot();
    await vsRestarted.mod.flush();
    await desktopClient.mod.syncEncryptedNow();
    expect(vsRestarted.getProviders().map((p) => p.id)).toEqual(['p1']);
    expect(desktopClient.getProviders().map((p) => p.id)).toEqual(['p1']);
    expect(desktopClient.secretMap.get(providerSecretKey('p2'))).toBeUndefined();
  });

  it('SyncedSettingsStore 回环抑制不因静默 applyExternalUpdate 或无变化 update 而泄漏', async () => {
    const root = await makeTempDir('halo-sync-suppress-leak-');
    const sharedDir = join(root, 'shared');
    const desktopSettingsPath = join(root, 'desktop', 'settings.json');
    const desktopGlobalPath = join(root, 'desktop', 'global-state.json');

    // 模拟真实 VS Code 行为：写入相同值时不触发 onDidChange
    class SilentOnNoopSettingsStore implements SettingsStore {
      readonly values = new Map<string, unknown>();
      private readonly listeners = new Set<(changedKeys: ReadonlySet<string>) => void>();
      get<T>(key: string, defaultValue: T): T {
        return this.values.has(key) ? (this.values.get(key) as T) : defaultValue;
      }
      getExplicit(key: string): unknown {
        return this.values.get(key);
      }
      async update(key: string, value: unknown): Promise<void> {
        const prev = this.values.get(key);
        if (JSON.stringify(prev) === JSON.stringify(value)) return;
        if (value === undefined) this.values.delete(key);
        else this.values.set(key, value);
        for (const fn of this.listeners) fn(new Set([key]));
      }
      getHttpProxy(): string | undefined {
        return undefined;
      }
      onDidChange(listener: (changedKeys: ReadonlySet<string>) => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
      }
    }

    const vscodeRaw = new SilentOnNoopSettingsStore();
    const vscodeLocalState = new InMemoryKvStore();
    const desktopRaw = await FileSettingsStore.open(desktopSettingsPath);
    const desktopGlobal = await FileKeyValueStore.open(desktopGlobalPath);
    cleanups.push(() => desktopRaw.dispose());
    cleanups.push(() => desktopGlobal.dispose());

    let clock = 2_000;
    const vscodeSynced = new SyncedSettingsStore({
      sharedDir,
      now: () => (clock += 10),
      adapter: {
        store: vscodeRaw,
        localState: vscodeLocalState,
        getExplicit: (k) => vscodeRaw.getExplicit(k),
        applyExternal: (k, v) => vscodeRaw.update(k, v),
      },
    });
    const desktopSynced = new SyncedSettingsStore({
      sharedDir,
      now: () => (clock += 10),
      adapter: {
        store: desktopRaw,
        localState: desktopGlobal,
        getExplicit: (k) => desktopRaw.getExplicit(k),
        applyExternal: (k, v) => desktopRaw.applyExternalUpdate(k, v),
      },
    });
    cleanups.push(() => vscodeSynced.dispose());
    cleanups.push(() => desktopSynced.dispose());
    await Promise.all([vscodeSynced.flush(), desktopSynced.flush()]);

    // 1. VS Code 同步 'light' 到 Desktop（FileSettingsStore.applyExternalUpdate 静默写入，不触发 onDidChange）
    await vscodeSynced.update('ui.theme', 'light');
    await vscodeSynced.flush();
    await desktopSynced.reloadFromDisk();
    expect(desktopRaw.getExplicit('ui.theme')).toBe('light');

    // 紧接着直接手改 Desktop 的 settings.json 为 'dark' -> 不得被残留抑制计数吞掉，必须同步回 VS Code
    await desktopRaw.flush();
    await writeFile(desktopSettingsPath, `${JSON.stringify({ ui: { theme: 'dark' } }, null, 2)}\n`, 'utf8');
    await desktopRaw.reloadFromDisk();
    await desktopSynced.flush();

    await vscodeSynced.reloadFromDisk();
    expect(vscodeSynced.get('ui.theme', 'auto')).toBe('dark');

    // 2. VS Code 写入与原值相同的 'dark'（不会触发 onDidChange），随后外部改动为 'system' 必须正常外发
    await vscodeSynced.update('ui.theme', 'dark');
    await vscodeSynced.flush();
    await vscodeRaw.update('ui.theme', 'system');
    await vscodeSynced.flush();

    await desktopSynced.reloadFromDisk();
    expect(desktopSynced.get('ui.theme', 'auto')).toBe('system');
  });

  it('定时任务跨分钟边界共用 nextRunAt 槽位、保留近期锁文件并遇非 EEXIST 错误时降级放行', async () => {
    const root = await makeTempDir('halo-sync-schedule-edge-');
    const sharedDir = join(root, 'shared');
    const projectPath = join(root, 'proj');
    const kvA = new SyncedKeyValueStore({ localStore: new InMemoryKvStore(), sharedDir });
    const kvB = new SyncedKeyValueStore({ localStore: new InMemoryKvStore(), sharedDir });
    cleanups.push(() => kvA.dispose());
    cleanups.push(() => kvB.dispose());

    const runSpy = vi.fn(async () => ({ status: 'succeeded' as const, summary: 'ok', sessionId: 's' }));
    // 两进程当前时钟刻意跨在分钟边界两侧：10:00:59.900 vs 10:01:00.200
    const minuteBoundaryMs = 1_700_000_040_000;
    expect(Math.floor((minuteBoundaryMs - 100) / 60_000)).not.toBe(Math.floor((minuteBoundaryMs + 200) / 60_000));

    const makeHub = (kv: SyncedKeyValueStore, nowMs: number) =>
      new WorkbenchHub({
        globalState: kv,
        sharedSyncRoot: sharedDir,
        runner: { run: runSpy } as unknown as import('../src/hub/UnattendedRunner.ts').UnattendedRunner,
        locale: () => 'zh',
        isWorkspaceTrusted: () => true,
        isWebviewVisible: () => true,
        workspacePath: () => projectPath,
        projects: () => ({ currentPath: projectPath, recent: [{ path: projectPath, name: 'proj', lastOpenedAt: 1 }], configs: {} }),
        profiles: () => [{ id: 'claude', kind: 'claude', name: 'Claude' }],
        schedulePermission: () => 'read-only',
        activeContext: () => undefined,
        switchProjectAndBackend: async () => undefined,
        switchSessionInActive: async () => undefined,
        openNewSessionInActive: async () => undefined,
        startProgrammaticSession: async () => undefined,
        post: () => undefined,
        focusView: async () => undefined,
        openPanel: () => undefined,
        log: () => undefined,
        now: () => nowMs,
        enableTimer: false,
        enableGitWatch: false,
      });

    const hubA = makeHub(kvA, minuteBoundaryMs - 100);
    const hubB = makeHub(kvB, minuteBoundaryMs + 200);
    cleanups.push(() => hubA.dispose());
    cleanups.push(() => hubB.dispose());

    await hubA.handleMessage({
      type: 'upsertSchedule',
      payload: {
        name: '边界测试任务',
        prompt: 'ping',
        frequency: { kind: 'daily', time: '09:00' },
        projectPath,
        backendId: 'claude',
        enabled: true,
      },
    });
    await kvA.flush();
    await kvB.reloadFromDisk();
    const ruleId = hubB.state().schedules[0]!.id;

    // 跨分钟边界并发执行：两进程共用同一个 rule.nextRunAt 槽位，严格只执行一次
    await Promise.all([
      hubA.executeScheduleRule(ruleId, 'schedule'),
      hubB.executeScheduleRule(ruleId, 'schedule'),
    ]);
    expect(runSpy).toHaveBeenCalledTimes(1);

    // 近期旧槽位锁文件不会被新槽位立刻删除，滞后进程仍无法重跑旧槽位；超保留窗口的陈旧锁才会被清理
    const recentClaim1 = await claimScheduleExecution(sharedDir, 'rule-ret', 'due-1000');
    expect(recentClaim1).toBeDefined();
    await recentClaim1?.release();
    const recentClaim2 = await claimScheduleExecution(sharedDir, 'rule-ret', 'due-2000');
    expect(recentClaim2).toBeDefined();
    await recentClaim2?.release();
    // release() 已等待旧锁清理完成，近期旧槽位依然存在且不可再抢占
    expect(await claimScheduleExecution(sharedDir, 'rule-ret', 'due-1000')).toBeUndefined();

    // 将 due-1000 锁文件回溯到 25 小时前，再次抢占新槽位时旧文件会被清理，但近期的 due-2000 仍保留
    const claimsDir = join(sharedDir, 'schedule-claims');
    const oldLockPath = join(claimsDir, 'rule-ret.due-1000.lock');
    const oldSec = Math.floor(Date.now() / 1000) - 25 * 3600;
    await utimes(oldLockPath, oldSec, oldSec);
    const recentClaim3 = await claimScheduleExecution(sharedDir, 'rule-ret', 'due-3000');
    expect(recentClaim3).toBeDefined();
    await recentClaim3?.release();
    const files = await readdir(claimsDir);
    expect(files).not.toContain('rule-ret.due-1000.lock');
    expect(files).toContain('rule-ret.due-2000.lock');
    expect(files).toContain('rule-ret.due-3000.lock');

    // 非 EEXIST 文件系统错误（例如把普通文件路径当作 sharedDir 导致建目录失败）：记日志并降级放行，不抛异常
    const blockerFile = join(root, 'not-a-dir');
    await writeFile(blockerFile, 'blocker', 'utf8');
    const logs: string[] = [];
    const degraded = await claimScheduleExecution(blockerFile, 'rule-err', 'due-9999', {
      log: (line) => logs.push(line),
    });
    expect(degraded).toBeDefined();
    await expect(degraded!.release()).resolves.toBeUndefined();
    expect(logs.some((line) => line.includes('degraded'))).toBe(true);
  });

  it('MemoryStore 共享模式下容量淘汰会落盘不复活，且并发 flush 能同步清除他端已删除条目', async () => {
    const root = await makeTempDir('halo-sync-memory-cap-');
    const sharedFile = join(root, 'shared', 'memory.json');

    let clock = 10_000;
    const storeA = new MemoryStore({
      filePath: sharedFile,
      watchExternal: true,
      maxMemories: 3,
      persistDebounceMs: 0,
      now: () => (clock += 100),
    });
    const storeB = new MemoryStore({
      filePath: sharedFile,
      watchExternal: true,
      maxMemories: 3,
      persistDebounceMs: 0,
      now: () => (clock += 100),
    });
    cleanups.push(() => storeA.dispose());
    cleanups.push(() => storeB.dispose());

    await storeA.load();
    const m1 = storeA.add({ content: 'temp low priority', scope: 'global', durability: 'temporary', importance: 0.1 });
    const m2 = storeA.add({ content: 'perm keep 1', scope: 'global', durability: 'permanent', importance: 0.9 });
    const m3 = storeA.add({ content: 'perm keep 2', scope: 'global', durability: 'permanent', importance: 0.9 });
    await storeA.flush();
    await storeB.load();
    expect(storeB.list()).toHaveLength(3);

    // 1. 新增第 4 条触发容量淘汰 -> m1 被淘汰且从磁盘删除，重载不会复活
    const m4 = storeA.add({ content: 'perm keep 3', scope: 'global', durability: 'permanent', importance: 0.95 });
    await storeA.flush();

    const diskAfterEvict = JSON.parse(await readFile(sharedFile, 'utf8')) as { memories: Array<{ id: string }> };
    expect(diskAfterEvict.memories.map((e) => e.id).sort()).toEqual([m2.id, m3.id, m4.id].sort());
    expect(await storeA.reloadFromDisk()).toBe(false);
    expect(storeA.get(m1.id)).toBeUndefined();

    await storeB.reloadFromDisk();
    expect(storeB.list().map((e) => e.id).sort()).toEqual([m2.id, m3.id, m4.id].sort());

    // 2. storeB 删除 m2 并落盘，storeA 未 reload 前新增 m5 并 flush -> storeA 内存必须同步移除 m2，且磁盘与内存均受 maxMemories=3 约束
    storeB.remove(m2.id);
    await storeB.flush();

    const m5 = storeA.add({ content: 'perm keep 4', scope: 'global', durability: 'permanent', importance: 0.99 });
    await storeA.flush();

    expect(storeA.get(m2.id)).toBeUndefined();
    expect(storeA.get(m5.id)?.content).toBe('perm keep 4');
    const diskAfterCrossDelete = JSON.parse(await readFile(sharedFile, 'utf8')) as { memories: Array<{ id: string }> };
    expect(diskAfterCrossDelete.memories.length).toBeLessThanOrEqual(3);
    expect(diskAfterCrossDelete.memories.some((e) => e.id === m2.id)).toBe(false);
    expect(diskAfterCrossDelete.memories.map((e) => e.id).sort()).toEqual(
      storeA
        .list()
        .map((e) => e.id)
        .sort(),
    );

    // 3. 两端在满容量下并发各自新增条目 -> 磁盘最终条目数严格不超过 maxMemories
    const m6 = storeA.add({ content: 'concurrent A', scope: 'global', durability: 'permanent', importance: 0.98 });
    const m7 = storeB.add({ content: 'concurrent B', scope: 'global', durability: 'permanent', importance: 0.97 });
    await Promise.all([storeA.flush(), storeB.flush()]);
    const diskAfterConcurrent = JSON.parse(await readFile(sharedFile, 'utf8')) as { memories: Array<{ id: string }> };
    expect(diskAfterConcurrent.memories).toHaveLength(3);
    expect(diskAfterConcurrent.memories.some((e) => e.id === m6.id || e.id === m7.id)).toBe(true);

    // 4. 同进程连续重叠 flush（批次 1 尚未落盘时批次 2 已入队）不得误删批次 2 新增条目
    const overlapFile = join(root, 'shared', 'memory-overlap.json');
    const storeC = new MemoryStore({
      filePath: overlapFile,
      watchExternal: true,
      maxMemories: 10,
      persistDebounceMs: 0,
      now: () => (clock += 100),
    });
    cleanups.push(() => storeC.dispose());
    await storeC.load();
    const o1 = storeC.add({ content: 'seed', scope: 'global' });
    await storeC.flush();
    const o2 = storeC.add({ content: 'batch-1', scope: 'global' });
    const p1 = storeC.flush();
    const o3 = storeC.add({ content: 'batch-2', scope: 'global' });
    const p2 = storeC.flush();
    await Promise.all([p1, p2]);
    expect(storeC.list().map((e) => e.id).sort()).toEqual([o1.id, o2.id, o3.id].sort());
    const diskOverlap = JSON.parse(await readFile(overlapFile, 'utf8')) as { memories: Array<{ id: string }> };
    expect(diskOverlap.memories.map((e) => e.id).sort()).toEqual([o1.id, o2.id, o3.id].sort());
  });

  it('SyncedSettingsStore (settings-sync.json) 与 __local_shared__ 加密同步并存时，删除服务商双方语义一致且不会复活', async () => {
    const root = await makeTempDir('halo-sync-coexist-');
    const sharedDir = join(root, 'shared');
    const desktopSettingsPath = join(root, 'desktop', 'settings.json');
    const desktopGlobalPath = join(root, 'desktop', 'global-state.json');

    const vscodeRawSettings = new InMemoryVscodeSettingsStore();
    const vscodeLocalState = new InMemoryKvStore();
    const desktopRawSettings = await FileSettingsStore.open(desktopSettingsPath);
    const desktopLocalState = await FileKeyValueStore.open(desktopGlobalPath);
    cleanups.push(() => desktopRawSettings.dispose());
    cleanups.push(() => desktopLocalState.dispose());

    let clock = 20_000;
    const vsSettings = new SyncedSettingsStore({
      sharedDir,
      now: () => (clock += 10),
      adapter: {
        store: vscodeRawSettings,
        localState: vscodeLocalState,
        getExplicit: (k) => vscodeRawSettings.getExplicit(k),
        applyExternal: (k, v) => vscodeRawSettings.update(k, v),
      },
    });
    const dtSettings = new SyncedSettingsStore({
      sharedDir,
      now: () => (clock += 10),
      adapter: {
        store: desktopRawSettings,
        localState: desktopLocalState,
        getExplicit: (k) => desktopRawSettings.getExplicit(k),
        applyExternal: (k, v) => desktopRawSettings.applyExternalUpdate(k, v),
      },
    });
    cleanups.push(() => vsSettings.dispose());
    cleanups.push(() => dtSettings.dispose());

    const makeGov = (name: string, kv: KeyValueStore, settings: SyncedSettingsStore) => {
      const secretMap = new Map<string, string>();
      const secrets: SecretStore = {
        get: async (k) => secretMap.get(k),
        store: async (k, v) => void secretMap.set(k, v),
        delete: async (k) => void secretMap.delete(k),
        onDidChange: () => () => undefined,
      };
      const mod = createGatewayGovernanceModule({
        platform: { globalState: kv, settings, secrets } as unknown as HostPlatform,
        storageRoot: join(root, name),
        sharedSyncRoot: sharedDir,
        post: () => undefined,
        log: () => undefined,
        resetProviderCooldown: () => undefined,
        resolveRemoteStorageAdapter: async () => undefined,
        readProviders: () => settings.get<ProviderConfig[]>('providers', []),
        readAccounts: () => [],
        readBackendChannels: () => ({}),
        getAccountAutomation: () => ({
          autoSwitchEnabled: false,
          autoSwitchThresholdPercent: 5,
          autoSwitchStrategy: 'highest-quota',
          autoRefreshIntervalMin: 0,
        }),
        readMcpServers: () => [],
        readProtocolGatewayEnabled: () => false,
        applySyncedPayload: async (merged) => {
          if (merged.providers !== undefined) {
            await settings.update('providers', merged.providers.length > 0 ? merged.providers : undefined);
          }
          if (merged.includesSecrets && merged.tombstones?.providerSecrets) {
            for (const pid of Object.keys(merged.tombstones.providerSecrets)) {
              if (!merged.providerSecrets?.[pid]) await secrets.delete(providerSecretKey(pid));
            }
          }
          if (merged.providerSecrets) {
            for (const [pid, key] of Object.entries(merged.providerSecrets)) {
              await secrets.store(providerSecretKey(pid), key);
            }
          }
        },
        readRecentProjects: () => [],
        readProjectConfigs: () => ({}),
        readRegistryProjectPaths: () => [],
        relocateHaloProjectRefs: async () => undefined,
        pushProviders: () => undefined,
        pushAccounts: () => undefined,
        pushProjects: () => undefined,
      });
      cleanups.push(() => mod.dispose());
      return { mod, secrets, secretMap };
    };

    const vsGov = makeGov('vscode', vscodeLocalState, vsSettings);
    const dtGov = makeGov('desktop', desktopLocalState, dtSettings);

    // 初始双方同步 [p1, p2] 及密钥
    await vsSettings.update('providers', [
      { id: 'p1', name: 'P1', models: [], boundBackendIds: ['claude'] },
      { id: 'p2', name: 'P2', models: [], boundBackendIds: ['codex'] },
    ]);
    await vsSettings.flush();
    await dtSettings.reloadFromDisk();
    await vsGov.secrets.store(providerSecretKey('p1'), 'sk-1');
    await vsGov.secrets.store(providerSecretKey('p2'), 'sk-2');

    for (const g of [vsGov, dtGov]) {
      g.mod.handleMessage({
        type: 'setConfigSync',
        payload: {
          enabled: true,
          storageId: LOCAL_SHARED_SYNC_STORAGE_ID,
          includeSecrets: true,
          autoSyncIntervalMin: 0,
          passphrase: 'coexist-pass',
        },
      });
      await g.mod.flush();
    }
    expect(dtSettings.get<ProviderConfig[]>('providers', []).map((p) => p.id).sort()).toEqual(['p1', 'p2']);
    expect(dtGov.secretMap.get(providerSecretKey('p2'))).toBe('sk-2');

    // VS Code 删除 p2：settings-sync.json 先到达 Desktop，随后双方执行加密双向同步
    await vsSettings.update('providers', [{ id: 'p1', name: 'P1', models: [], boundBackendIds: ['claude'] }]);
    await vsGov.secrets.delete(providerSecretKey('p2'));
    await vsSettings.flush();
    await dtSettings.reloadFromDisk();
    expect(dtSettings.get<ProviderConfig[]>('providers', []).map((p) => p.id)).toEqual(['p1']);

    // 即使 Desktop 先执行加密同步（此时密文里仍有旧 p2），也不能复活 p2，且立即清掉残留密钥
    await dtGov.mod.syncEncryptedNow();
    expect(dtSettings.get<ProviderConfig[]>('providers', []).map((p) => p.id)).toEqual(['p1']);
    expect(dtGov.secretMap.get(providerSecretKey('p2'))).toBeUndefined();
    await vsGov.mod.syncEncryptedNow();
    await dtGov.mod.syncEncryptedNow();
    await Promise.all([vsSettings.flush(), dtSettings.flush()]);
    await Promise.all([vsSettings.reloadFromDisk(), dtSettings.reloadFromDisk()]);

    expect(vsSettings.get<ProviderConfig[]>('providers', []).map((p) => p.id)).toEqual(['p1']);
    expect(dtSettings.get<ProviderConfig[]>('providers', []).map((p) => p.id)).toEqual(['p1']);
    expect(dtGov.secretMap.get(providerSecretKey('p2'))).toBeUndefined();
    expect(dtGov.secretMap.get(providerSecretKey('p1'))).toBe('sk-1');
  });
});
