import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AccountAutomationConfig,
  AccountConfig,
  BackendChannelBinding,
  HostToWebview,
  McpServerConfig,
  ProviderConfig,
  RecentProject,
  WorktreeProjectConfig,
} from '@harness-deck/shared';
import { DEFAULT_ACCOUNT_AUTOMATION } from '../src/accounts/AccountAutomation.ts';
import { accountApiKeySecretKey } from '../src/accounts/AccountStore.ts';
import { encodeClaudeProjectDir } from '../src/claude/sessions.ts';
import type { HostPlatform, KeyValueStore, SecretStore, SettingsStore } from '../src/host/HostPlatform.ts';
import {
  STREAM_CONTINUATION_STORAGE_KEY,
  createGatewayGovernanceModule,
  type GatewayGovernanceModule,
  type GatewayGovernanceModuleDeps,
} from '../src/host/modules/gatewayGovernanceModule.ts';
import { setLocale } from '../src/i18n.ts';
import { PRIVACY_MASKING_SECRET_KEY } from '../src/providers/privacyMasking.ts';
import { providerSecretKey } from '../src/providers/ProviderStore.ts';
import {
  CONFIG_SYNC_PASSPHRASE_SECRET_KEY,
  type HaloSyncPayload,
} from '../src/storage/ConfigSyncService.ts';
import type { RemoteStorageAdapter } from '../src/storage/RemoteStorageClient.ts';
import { noWorkbench } from '../src/vm/workbench.ts';

class MemoryKVStore implements KeyValueStore {
  private readonly map = new Map<string, unknown>();

  get<T>(key: string): T | undefined {
    return this.map.get(key) as T | undefined;
  }

  async update(key: string, value: unknown): Promise<void> {
    if (value === undefined) {
      this.map.delete(key);
      return;
    }
    this.map.set(key, value);
  }
}

class MemorySettingsStore implements SettingsStore {
  private readonly map = new Map<string, unknown>();

  get<T>(key: string, defaultValue: T): T {
    return this.map.has(key) ? (this.map.get(key) as T) : defaultValue;
  }

  async update(key: string, value: unknown): Promise<void> {
    if (value === undefined) this.map.delete(key);
    else this.map.set(key, value);
  }

  getHttpProxy(): string | undefined {
    return undefined;
  }

  onDidChange(): () => void {
    return () => undefined;
  }
}

class MemorySecretStore implements SecretStore {
  private readonly map = new Map<string, string>();

  async get(key: string): Promise<string | undefined> {
    return this.map.get(key);
  }

  async store(key: string, value: string): Promise<void> {
    this.map.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.map.delete(key);
  }

  onDidChange(): () => void {
    return () => undefined;
  }
}

class FakeRemoteStorageAdapter implements RemoteStorageAdapter {
  readonly files = new Map<string, { bytes: Buffer; mimeType?: string; modifiedAt: number }>();

  async list(dirPath: string) {
    const items = [...this.files.entries()].map(([name, meta]) => ({
      id: name,
      name,
      path: dirPath ? `${dirPath}/${name}` : name,
      kind: 'file' as const,
      size: meta.bytes.byteLength,
      modifiedAt: meta.modifiedAt,
    }));
    return { dirPath, breadcrumbs: [], items };
  }

  async read(entryId: string, path: string) {
    const entry = this.files.get(entryId) ?? this.files.get(path);
    if (!entry) throw new Error(`File not found: ${path}`);
    return {
      bytes: entry.bytes,
      ...(entry.mimeType ? { mimeType: entry.mimeType } : {}),
    };
  }

  async upload(_dirPath: string, name: string, bytes: Buffer, mimeType?: string) {
    this.files.set(name, {
      bytes: Buffer.from(bytes),
      ...(mimeType ? { mimeType } : {}),
      modifiedAt: Date.now(),
    });
  }

  async delete(entryId: string) {
    this.files.delete(entryId);
  }

  async mkdir() {
    // no-op
  }

  async test() {
    // no-op
  }
}

function createMockPlatform(
  storageRoot: string,
  stores?: { globalState?: MemoryKVStore; secrets?: MemorySecretStore; settings?: MemorySettingsStore },
): {
  platform: HostPlatform;
  globalState: MemoryKVStore;
  secrets: MemorySecretStore;
  settings: MemorySettingsStore;
} {
  const globalState = stores?.globalState ?? new MemoryKVStore();
  const workspaceState = new MemoryKVStore();
  const secrets = stores?.secrets ?? new MemorySecretStore();
  const settings = stores?.settings ?? new MemorySettingsStore();

  const platform: HostPlatform = {
    hostKind: 'vscode',
    extensionVersion: '0.1.0-test',
    storageRoot,
    globalState,
    workspaceState,
    settings,
    secrets,
    workbench: noWorkbench,
    envLanguage: () => 'en',
    isWorkspaceTrusted: () => true,
    onDidGrantWorkspaceTrust: () => () => undefined,
    isWindowFocused: () => true,
    workspaceFolders: () => [],
    postToWebview: () => undefined,
    isWebviewVisible: () => true,
    focusChatView: async () => undefined,
    openWorkbenchPanel: () => undefined,
    log: () => undefined,
    runtimeLog: () => undefined,
    showLogs: () => undefined,
    openHostSettings: () => undefined,
    onStatusUpdate: () => undefined,
    openExternal: async () => true,
    resolveExternalOrigin: async (origin) => origin,
    writeClipboard: async () => undefined,
    showMessage: async () => undefined,
    pickQuickItem: async () => undefined,
    withCancellableProgress: async (_title, task) => task(() => undefined),
    pickOpenDialog: async () => [],
    openProjectWindow: async () => undefined,
    runInTerminal: async () => undefined,
  };

  return { platform, globalState, secrets, settings };
}

interface TestHarness {
  readonly module: GatewayGovernanceModule;
  readonly posted: HostToWebview[];
  readonly platform: HostPlatform;
  readonly globalState: MemoryKVStore;
  readonly secrets: MemorySecretStore;
  readonly adapter: FakeRemoteStorageAdapter;
  readonly resetProviderCooldown: ReturnType<typeof vi.fn>;
  readonly pushProviders: ReturnType<typeof vi.fn>;
  readonly pushAccounts: ReturnType<typeof vi.fn>;
  readonly pushProjects: ReturnType<typeof vi.fn>;
  readonly applySyncedPayload: ReturnType<typeof vi.fn<(payload: HaloSyncPayload, strategy?: 'merge' | 'overwrite') => Promise<void>>>;
  readonly relocateHaloProjectRefs: ReturnType<typeof vi.fn<(from: string, to: string) => Promise<void>>>;
  state: {
    providers: ProviderConfig[];
    accounts: AccountConfig[];
    backendChannels: Record<string, BackendChannelBinding>;
    accountAutomation: AccountAutomationConfig;
    mcpServers: McpServerConfig[];
    protocolGatewayEnabled: boolean;
    recentProjects: RecentProject[];
    projectConfigs: Record<string, WorktreeProjectConfig>;
    registryProjectPaths: string[];
  };
}

function createHarness(
  storageRoot: string,
  options?: {
    globalState?: MemoryKVStore;
    secrets?: MemorySecretStore;
    adapter?: FakeRemoteStorageAdapter;
    claudeConfigDir?: string;
    codebuddyConfigDir?: string;
    initialState?: Partial<TestHarness['state']>;
  },
): TestHarness {
  const { platform, globalState, secrets } = createMockPlatform(storageRoot, {
    ...(options?.globalState ? { globalState: options.globalState } : {}),
    ...(options?.secrets ? { secrets: options.secrets } : {}),
  });
  const posted: HostToWebview[] = [];
  const adapter = options?.adapter ?? new FakeRemoteStorageAdapter();
  const resetProviderCooldown = vi.fn();
  const pushProviders = vi.fn();
  const pushAccounts = vi.fn();
  const pushProjects = vi.fn();

  const state: TestHarness['state'] = {
    providers: [],
    accounts: [],
    backendChannels: {},
    accountAutomation: { ...DEFAULT_ACCOUNT_AUTOMATION },
    mcpServers: [],
    protocolGatewayEnabled: false,
    recentProjects: [],
    projectConfigs: {},
    registryProjectPaths: [],
    ...options?.initialState,
  };

  const applySyncedPayload = vi.fn(async (payload: HaloSyncPayload) => {
    if (payload.providers !== undefined) state.providers = [...payload.providers];
    if (payload.accounts !== undefined) state.accounts = [...payload.accounts];
    if (payload.backendChannels !== undefined) state.backendChannels = { ...payload.backendChannels };
    if (payload.accountAutomation !== undefined) state.accountAutomation = payload.accountAutomation;
    if (payload.mcpServers !== undefined) state.mcpServers = [...payload.mcpServers];
    if (payload.protocolGatewayEnabled !== undefined) {
      state.protocolGatewayEnabled = payload.protocolGatewayEnabled;
    }
    if (payload.providerSecrets) {
      for (const [id, key] of Object.entries(payload.providerSecrets)) {
        await secrets.store(providerSecretKey(id), key);
      }
    }
    if (payload.accountSecrets) {
      for (const [id, sec] of Object.entries(payload.accountSecrets)) {
        if (sec.apiKey) await secrets.store(accountApiKeySecretKey(id), sec.apiKey);
      }
    }
  });

  const relocateHaloProjectRefs = vi.fn(async (_from: string, _to: string) => undefined);

  const deps: GatewayGovernanceModuleDeps = {
    platform,
    storageRoot,
    post: (msg) => posted.push(msg),
    log: () => undefined,
    resetProviderCooldown,
    resolveRemoteStorageAdapter: async (storageId) => (storageId === 'remote-1' ? adapter : undefined),
    readProviders: () => state.providers,
    readAccounts: () => state.accounts,
    readBackendChannels: () => state.backendChannels,
    getAccountAutomation: () => state.accountAutomation,
    readMcpServers: () => state.mcpServers,
    readProtocolGatewayEnabled: () => state.protocolGatewayEnabled,
    applySyncedPayload,
    readRecentProjects: () => state.recentProjects,
    readProjectConfigs: () => state.projectConfigs,
    readRegistryProjectPaths: () => state.registryProjectPaths,
    relocateHaloProjectRefs,
    pushProviders,
    pushAccounts,
    pushProjects,
    ...(options?.claudeConfigDir !== undefined ? { claudeConfigDir: options.claudeConfigDir } : {}),
    ...(options?.codebuddyConfigDir !== undefined ? { codebuddyConfigDir: options.codebuddyConfigDir } : {}),
  };

  const module = createGatewayGovernanceModule(deps);
  return {
    module,
    posted,
    platform,
    globalState,
    secrets,
    adapter,
    resetProviderCooldown,
    pushProviders,
    pushAccounts,
    pushProjects,
    applySyncedPayload,
    relocateHaloProjectRefs,
    state,
  };
}

describe('gatewayGovernanceModule', () => {
  let tempDir = '';
  const modulesToDispose: GatewayGovernanceModule[] = [];

  beforeEach(async () => {
    setLocale('en');
    tempDir = await mkdtemp(join(tmpdir(), 'halo-governance-test-'));
  });

  afterEach(async () => {
    while (modulesToDispose.length > 0) {
      modulesToDispose.pop()?.dispose();
    }
    await rm(tempDir, { recursive: true, force: true });
  });

  it('persists stream continuation and handles cooldown reset', async () => {
    const h1 = createHarness(tempDir);
    modulesToDispose.push(h1.module);
    await h1.module.hydrateOnBoot();

    expect(h1.module.isStreamContinuationEnabled()).toBe(false);

    expect(
      h1.module.handleMessage({ type: 'setStreamContinuation', payload: { enabled: true } }),
    ).toBe(true);
    await h1.module.flush();

    expect(h1.module.isStreamContinuationEnabled()).toBe(true);
    expect(h1.globalState.get(STREAM_CONTINUATION_STORAGE_KEY)).toBe(true);

    expect(
      h1.module.handleMessage({ type: 'resetProviderCooldown', payload: { providerId: 'prov-1' } }),
    ).toBe(true);
    expect(h1.resetProviderCooldown).toHaveBeenCalledWith('prov-1');
    expect(h1.posted.some((m) => m.type === 'toast' && m.payload.text.includes('cooldown'))).toBe(true);

    // Reload with same stores and verify persistence
    const h2 = createHarness(tempDir, { globalState: h1.globalState, secrets: h1.secrets });
    modulesToDispose.push(h2.module);
    await h2.module.hydrateOnBoot();
    expect(h2.module.isStreamContinuationEnabled()).toBe(true);
  });

  it('persists privacy masking HMAC key in secrets and keeps deterministic placeholders across reloads', async () => {
    const h1 = createHarness(tempDir);
    modulesToDispose.push(h1.module);
    await h1.module.hydrateOnBoot();

    expect(h1.module.getPrivacyMasker()).toBeUndefined();
    expect(await h1.secrets.get(PRIVACY_MASKING_SECRET_KEY)).toBeUndefined();

    expect(
      h1.module.handleMessage({
        type: 'setPrivacyMasking',
        payload: {
          enabled: true,
          maskSecrets: true,
          maskEmails: true,
          maskIps: false,
          customTerms: ['ProjectOrion'],
          neverMask: [],
        },
      }),
    ).toBe(true);
    await h1.module.flush();

    const storedKey = await h1.secrets.get(PRIVACY_MASKING_SECRET_KEY);
    expect(storedKey).toMatch(/^[0-9a-f]{64}$/u);

    const engine1 = h1.module.getPrivacyMasker();
    expect(engine1).toBeDefined();
    const secretText = 'token sk-abc1234567890abcdef1234 and alice@example.com for ProjectOrion';
    const masked1 = engine1!.maskText(secretText);
    expect(masked1.maskedCount).toBe(3);
    expect(masked1.text).not.toContain('sk-abc1234567890abcdef1234');
    expect(masked1.text).not.toContain('alice@example.com');
    expect(masked1.text).not.toContain('ProjectOrion');
    expect(engine1!.restoreText(masked1.text)).toBe(secretText);

    // Simulate process restart with same globalState + secrets
    const h2 = createHarness(tempDir, { globalState: h1.globalState, secrets: h1.secrets });
    modulesToDispose.push(h2.module);
    await h2.module.hydrateOnBoot();

    expect(await h2.secrets.get(PRIVACY_MASKING_SECRET_KEY)).toBe(storedKey);
    const engine2 = h2.module.getPrivacyMasker();
    expect(engine2).toBeDefined();
    const masked2 = engine2!.maskText(secretText);
    expect(masked2.text).toBe(masked1.text);
  });

  it('records usage, summarizes, exports CSV, triggers budget alert once per day, and clears ledger', async () => {
    const h = createHarness(tempDir);
    modulesToDispose.push(h.module);
    await h.module.hydrateOnBoot();

    h.module.recordUsage({
      source: 'gateway',
      backendId: 'claude',
      providerId: 'prov-a',
      providerName: 'Provider A',
      projectPath: '/workspace/demo',
      model: 'claude-sonnet-4-5',
      inputTokens: 10_000,
      outputTokens: 2_000,
      cacheReadTokens: 30_000,
      cacheWriteTokens: 5_000,
      costUsd: 2.5,
    });
    h.module.recordUsage({
      source: 'turn',
      backendId: 'dsh',
      projectPath: '/workspace/demo',
      model: 'deepseek-chat',
      inputTokens: 4_000,
      outputTokens: 1_000,
      costUsd: 1.5,
    });
    await h.module.flush();

    expect(
      h.module.handleMessage({ type: 'fetchUsageSummary', payload: { requestId: 11, range: '7d' } }),
    ).toBe(true);
    await h.module.flush();

    const summaryMsg = h.posted.find(
      (m): m is Extract<HostToWebview, { type: 'usageSummaryFetched' }> =>
        m.type === 'usageSummaryFetched' && m.payload.requestId === 11,
    );
    expect(summaryMsg).toBeDefined();
    expect(summaryMsg!.payload.summary.totalRequests).toBe(2);
    expect(summaryMsg!.payload.summary.totalCostUsd).toBe(4);
    expect(summaryMsg!.payload.summary.todayCostUsd).toBe(4);
    expect(summaryMsg!.payload.summary.budgetAlert).toBeUndefined();

    // Export CSV
    expect(
      h.module.handleMessage({ type: 'exportUsageCsv', payload: { requestId: 12, range: '7d' } }),
    ).toBe(true);
    await h.module.flush();

    const csvMsg = h.posted.find(
      (m): m is Extract<HostToWebview, { type: 'usageCsvExported' }> =>
        m.type === 'usageCsvExported' && m.payload.requestId === 12,
    );
    expect(csvMsg).toBeDefined();
    expect(csvMsg!.payload.count).toBe(2);
    expect(csvMsg!.payload.csv).toContain('claude-sonnet-4-5');
    expect(csvMsg!.payload.csv).toContain('deepseek-chat');

    // Set daily budget below current $4.00 spend -> should trigger daily budget alert toast
    expect(
      h.module.handleMessage({
        type: 'setUsageBudget',
        payload: { dailyUsd: 3.0, monthlyUsd: 50.0 },
      }),
    ).toBe(true);
    await h.module.flush();

    expect(h.module.getUsageSummary()?.budgetAlert).toBe('daily');
    const dailyAlerts = () =>
      h.posted.filter((m) => m.type === 'toast' && m.payload.text.includes('daily budget limit'));
    expect(dailyAlerts()).toHaveLength(1);

    // Querying again on the same day must NOT emit a duplicate daily budget toast
    expect(
      h.module.handleMessage({ type: 'fetchUsageSummary', payload: { requestId: 13, range: '7d' } }),
    ).toBe(true);
    await h.module.flush();
    expect(dailyAlerts()).toHaveLength(1);

    // Clear daily budget & set monthly budget below $4.00 -> triggers monthly alert once
    expect(
      h.module.handleMessage({
        type: 'setUsageBudget',
        payload: { dailyUsd: null, monthlyUsd: 2.0 },
      }),
    ).toBe(true);
    await h.module.flush();

    expect(h.module.getUsageBudget().dailyUsd).toBeUndefined();
    expect(h.module.getUsageBudget().monthlyUsd).toBe(2);
    expect(h.module.getUsageSummary()?.budgetAlert).toBe('monthly');
    expect(
      h.posted.filter((m) => m.type === 'toast' && m.payload.text.includes('monthly budget limit')),
    ).toHaveLength(1);

    // Clear ledger
    expect(h.module.handleMessage({ type: 'clearUsageLedger', payload: {} })).toBe(true);
    await h.module.flush();

    expect(h.module.getUsageSummary()?.totalRequests).toBe(0);
    expect(h.module.getUsageSummary()?.totalCostUsd).toBe(0);
    expect(h.module.getUsageSummary()?.budgetAlert).toBeUndefined();
  });

  it('pushes and pulls encrypted config sync with merge, overwrite, and wrong-passphrase error handling', async () => {
    const sharedAdapter = new FakeRemoteStorageAdapter();

    // Device A: configure providers + secret + privacy masking and push
    const devA = createHarness(join(tempDir, 'devA'), {
      adapter: sharedAdapter,
      initialState: {
        providers: [
          {
            id: 'prov-remote',
            name: 'Remote Provider',
            anthropicUrl: 'https://remote.example/v1',
            models: [{ id: 'claude-sonnet-4-5' }],
            boundBackendIds: ['claude'],
          },
        ],
        accounts: [
          {
            id: 'acc-remote',
            backendId: 'dsh',
            label: 'Remote DSH',
            createdAt: 1000,
          },
        ],
        backendChannels: { claude: { mode: 'provider', providerId: 'prov-remote' } },
        protocolGatewayEnabled: true,
      },
    });
    modulesToDispose.push(devA.module);
    await devA.secrets.store(providerSecretKey('prov-remote'), 'sk-remote-secret-value');
    await devA.secrets.store(accountApiKeySecretKey('acc-remote'), 'sk-dsh-remote-key');
    await devA.module.hydrateOnBoot();

    devA.module.handleMessage({ type: 'setStreamContinuation', payload: { enabled: true } });
    devA.module.handleMessage({
      type: 'setConfigSync',
      payload: {
        enabled: true,
        storageId: 'remote-1',
        remoteFileName: 'team-sync.enc.json',
        includeSecrets: true,
        autoSyncIntervalMin: 0,
        passphrase: 'correct-horse-battery-staple',
      },
    });
    await devA.module.flush();

    expect(devA.module.getConfigSyncConfig().hasPassphrase).toBe(true);
    expect(await devA.secrets.get(CONFIG_SYNC_PASSPHRASE_SECRET_KEY)).toBe('correct-horse-battery-staple');

    devA.module.handleMessage({
      type: 'runConfigSync',
      payload: { requestId: 101, direction: 'push' },
    });
    await devA.module.flush();

    const pushDone = devA.posted.find(
      (m): m is Extract<HostToWebview, { type: 'configSyncDone' }> =>
        m.type === 'configSyncDone' && m.payload.requestId === 101,
    );
    expect(pushDone?.payload.ok).toBe(true);
    expect(sharedAdapter.files.has('team-sync.enc.json')).toBe(true);
    // Remote payload is encrypted (no plaintext secret leaked)
    const uploadedText = sharedAdapter.files.get('team-sync.enc.json')!.bytes.toString('utf8');
    expect(uploadedText).not.toContain('sk-remote-secret-value');

    // Device B: has its own local provider; first tries wrong passphrase, then pull+merge, then pull+overwrite
    const devB = createHarness(join(tempDir, 'devB'), {
      adapter: sharedAdapter,
      initialState: {
        providers: [
          {
            id: 'prov-local',
            name: 'Local Only Provider',
            openaiChatUrl: 'https://local.example/v1',
            models: [{ id: 'gpt-4.1' }],
            boundBackendIds: [],
          },
        ],
      },
    });
    modulesToDispose.push(devB.module);
    await devB.module.hydrateOnBoot();

    devB.module.handleMessage({
      type: 'setConfigSync',
      payload: {
        enabled: true,
        storageId: 'remote-1',
        remoteFileName: 'team-sync.enc.json',
        includeSecrets: true,
        passphrase: 'wrong-passphrase',
      },
    });
    await devB.module.flush();

    // 1. Wrong passphrase fails cleanly
    devB.module.handleMessage({
      type: 'runConfigSync',
      payload: { requestId: 201, direction: 'pull', strategy: 'merge' },
    });
    await devB.module.flush();

    const badPull = devB.posted.find(
      (m): m is Extract<HostToWebview, { type: 'configSyncDone' }> =>
        m.type === 'configSyncDone' && m.payload.requestId === 201,
    );
    expect(badPull?.payload.ok).toBe(false);
    expect(badPull?.payload.message).toContain('Incorrect sync passphrase');
    expect(devB.applySyncedPayload).not.toHaveBeenCalled();

    // 2. Pull with explicit correct passphrase + merge strategy preserves local provider AND adds remote provider + secrets
    devB.module.handleMessage({
      type: 'runConfigSync',
      payload: {
        requestId: 202,
        direction: 'pull',
        strategy: 'merge',
        passphrase: 'correct-horse-battery-staple',
      },
    });
    await devB.module.flush();

    const mergePull = devB.posted.find(
      (m): m is Extract<HostToWebview, { type: 'configSyncDone' }> =>
        m.type === 'configSyncDone' && m.payload.requestId === 202,
    );
    expect(mergePull?.payload.ok).toBe(true);
    expect(devB.state.providers.map((p) => p.id).sort()).toEqual(['prov-local', 'prov-remote']);
    expect(await devB.secrets.get(providerSecretKey('prov-remote'))).toBe('sk-remote-secret-value');
    expect(await devB.secrets.get(accountApiKeySecretKey('acc-remote'))).toBe('sk-dsh-remote-key');
    expect(devB.module.isStreamContinuationEnabled()).toBe(true);
    expect(devB.pushAccounts).toHaveBeenCalled();

    // 3. Pull with overwrite strategy replaces provider list with remote's providers
    devB.module.handleMessage({
      type: 'runConfigSync',
      payload: {
        requestId: 203,
        direction: 'pull',
        strategy: 'overwrite',
        passphrase: 'correct-horse-battery-staple',
      },
    });
    await devB.module.flush();

    const overwritePull = devB.posted.find(
      (m): m is Extract<HostToWebview, { type: 'configSyncDone' }> =>
        m.type === 'configSyncDone' && m.payload.requestId === 203,
    );
    expect(overwritePull?.payload.ok).toBe(true);
    expect(devB.state.providers.map((p) => p.id)).toEqual(['prov-remote']);
    expect(devB.applySyncedPayload).toHaveBeenLastCalledWith(expect.any(Object), 'overwrite');
  });

  it('rejects concurrent runConfigSync calls while another sync is in flight', async () => {
    let releaseUpload!: () => void;
    const uploadGate = new Promise<void>((resolve) => {
      releaseUpload = resolve;
    });
    const blockingAdapter = new FakeRemoteStorageAdapter();
    blockingAdapter.upload = async () => {
      await uploadGate;
    };
    const h = createHarness(join(tempDir, 'sync-mutex'), { adapter: blockingAdapter });
    modulesToDispose.push(h.module);
    await h.module.hydrateOnBoot();
    h.module.handleMessage({
      type: 'setConfigSync',
      payload: {
        enabled: true,
        storageId: 'remote-1',
        remoteFileName: 'mutex.enc.json',
        includeSecrets: false,
        passphrase: 'mutex-passphrase',
      },
    });
    await h.module.flush();

    h.module.handleMessage({
      type: 'runConfigSync',
      payload: { requestId: 501, direction: 'push' },
    });
    h.module.handleMessage({
      type: 'runConfigSync',
      payload: { requestId: 502, direction: 'push' },
    });

    await vi.waitFor(() => {
      expect(
        h.posted.some(
          (m) => m.type === 'configSyncDone' && m.payload.requestId === 502 && !m.payload.ok,
        ),
      ).toBe(true);
    });
    const rejected = h.posted.find(
      (m): m is Extract<HostToWebview, { type: 'configSyncDone' }> =>
        m.type === 'configSyncDone' && m.payload.requestId === 502,
    );
    expect(rejected?.payload.message).toContain('in progress');

    releaseUpload();
    await h.module.flush();
    const firstDone = h.posted.find(
      (m): m is Extract<HostToWebview, { type: 'configSyncDone' }> =>
        m.type === 'configSyncDone' && m.payload.requestId === 501,
    );
    expect(firstDone?.payload.ok).toBe(true);
  });

  it('previews, executes, and rolls back session relocation while updating history and Halo project refs', async () => {
    const claudeDir = join(tempDir, 'claude-config');
    const codebuddyDir = join(tempDir, 'codebuddy-config');
    const oldProject = join(tempDir, 'projects', 'old-app');
    const newProject = join(tempDir, 'projects', 'new-app');
    await mkdir(newProject, { recursive: true });

    const oldClaudeStore = join(claudeDir, 'projects', encodeClaudeProjectDir(oldProject));
    const newClaudeStore = join(claudeDir, 'projects', encodeClaudeProjectDir(newProject));
    await mkdir(oldClaudeStore, { recursive: true });
    await writeFile(
      join(oldClaudeStore, 'sess-1.jsonl'),
      `${JSON.stringify({ type: 'user', cwd: oldProject, message: { content: 'hello' } })}\n`,
      'utf8',
    );

    const h = createHarness(join(tempDir, 'storage'), {
      claudeConfigDir: claudeDir,
      codebuddyConfigDir: codebuddyDir,
      initialState: {
        recentProjects: [{ path: oldProject, name: 'old-app', lastOpenedAt: 1000 }],
        projectConfigs: {
          [oldProject]: { copyFiles: ['.env'], setupCommands: [], verifyCommands: [] },
        },
        registryProjectPaths: [oldProject],
      },
    });
    modulesToDispose.push(h.module);
    await h.module.hydrateOnBoot();

    // 1. Preview (dry-run)
    h.module.handleMessage({
      type: 'previewSessionRelocation',
      payload: { requestId: 301, oldPath: oldProject, newPath: newProject },
    });
    await h.module.flush();

    const previewMsg = h.posted.find(
      (m): m is Extract<HostToWebview, { type: 'sessionRelocationPreviewed' }> =>
        m.type === 'sessionRelocationPreviewed' && m.payload.requestId === 301,
    );
    expect(previewMsg?.payload.error).toBeUndefined();
    expect(previewMsg?.payload.plan?.totalSessions).toBe(2); // 1 claude + 1 halo-registry
    expect(previewMsg?.payload.plan?.items.some((i) => i.store === 'claude')).toBe(true);
    expect(previewMsg?.payload.plan?.items.some((i) => i.store === 'halo-projects')).toBe(true);

    // 2. Execute relocation
    h.module.handleMessage({
      type: 'executeSessionRelocation',
      payload: { requestId: 302, oldPath: oldProject, newPath: newProject },
    });
    await h.module.flush();

    const execMsg = h.posted.find(
      (m): m is Extract<HostToWebview, { type: 'sessionRelocationDone' }> =>
        m.type === 'sessionRelocationDone' && m.payload.requestId === 302,
    );
    expect(execMsg?.payload.ok).toBe(true);
    expect(execMsg?.payload.action).toBe('execute');
    const recordId = execMsg!.payload.record!.id;

    expect(h.relocateHaloProjectRefs).toHaveBeenCalledWith(oldProject, newProject);
    expect(h.pushProjects).toHaveBeenCalled();
    expect(h.module.getRelocationHistory()).toHaveLength(1);
    expect(h.module.getRelocationHistory()[0]!.id).toBe(recordId);
    expect(h.module.getRelocationHistory()[0]!.rolledBack).toBeUndefined();

    // Verify rewritten session file exists in new directory
    const relocatedContent = await readFile(join(newClaudeStore, 'sess-1.jsonl'), 'utf8');
    expect(relocatedContent).toContain(newProject);
    expect(relocatedContent).not.toContain(oldProject);

    // 3. Rollback relocation
    h.module.handleMessage({
      type: 'rollbackSessionRelocation',
      payload: { requestId: 303, relocationId: recordId },
    });
    await h.module.flush();

    const rollbackMsg = h.posted.find(
      (m): m is Extract<HostToWebview, { type: 'sessionRelocationDone' }> =>
        m.type === 'sessionRelocationDone' && m.payload.requestId === 303,
    );
    expect(rollbackMsg?.payload.ok).toBe(true);
    expect(rollbackMsg?.payload.action).toBe('rollback');
    expect(rollbackMsg?.payload.record?.rolledBack).toBe(true);

    expect(h.relocateHaloProjectRefs).toHaveBeenLastCalledWith(newProject, oldProject);
    expect(h.module.getRelocationHistory()[0]!.rolledBack).toBe(true);

    // Verify original session file restored on disk
    const restoredContent = await readFile(join(oldClaudeStore, 'sess-1.jsonl'), 'utf8');
    expect(restoredContent).toContain(oldProject);
  });

  it('guards auto-push concurrency before async secret lookup and respects dispose', async () => {
    vi.useFakeTimers();
    try {
      let secretGetCalls = 0;
      let releaseSecret!: (val: string) => void;
      const h = createHarness(join(tempDir, 'auto-push-guard'));
      modulesToDispose.push(h.module);
      let blockSecrets = false;
      const originalGet = h.secrets.get.bind(h.secrets);
      h.secrets.get = async (key: string) => {
        if (key === CONFIG_SYNC_PASSPHRASE_SECRET_KEY && blockSecrets) {
          secretGetCalls += 1;
          return new Promise<string>((resolve) => {
            releaseSecret = resolve;
          });
        }
        return originalGet(key);
      };
      await h.secrets.store(CONFIG_SYNC_PASSPHRASE_SECRET_KEY, 'pass');
      h.module.handleMessage({
        type: 'setConfigSync',
        payload: {
          enabled: true,
          storageId: 'remote-1',
          remoteFileName: 'auto.enc.json',
          includeSecrets: false,
          autoSyncIntervalMin: 1,
        },
      });
      await h.module.flush();
      await h.module.hydrateOnBoot();
      blockSecrets = true;
      secretGetCalls = 0;

      // Two timer ticks fire while first secrets.get() is still pending -> second must NOT enter
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(secretGetCalls).toBe(1);

      h.module.dispose();
      releaseSecret?.('pass');
      await h.module.flush();
      expect(h.adapter.files.has('auto.enc.json')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
