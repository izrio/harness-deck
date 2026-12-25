import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AccountAutomationConfig,
  AccountConfig,
  BackendChannelBinding,
  HostSnapshot,
  HostToWebview,
  ProviderConfig,
  SceneProfilesState,
  WebviewToHost,
} from '@harness-deck/shared';
import { DEFAULT_ACCOUNT_AUTOMATION } from '../src/accounts/AccountAutomation.ts';
import {
  accountIsolationDir,
  codebuddyAuthDir,
} from '../src/accounts/AccountIsolation.ts';
import {
  accountApiKeySecretKey,
  accountCookieSecretKey,
  accountSlotSecretKey,
  systemAccountId,
} from '../src/accounts/AccountStore.ts';
import { SessionChannelStore } from '../src/accounts/SessionIsolationStore.ts';
import type { BackendProfile } from '../src/backend/types.ts';
import { ClientHub, UNICAST_HOST_MESSAGE_TYPES } from '../src/host/ClientHub.ts';
import type { HostPlatform, KeyValueStore, SecretStore, SettingsStore } from '../src/host/HostPlatform.ts';
import {
  createAccountsMessageHandler,
  type AccountManagedEntry,
  type AccountsHandlersDeps,
} from '../src/host/modules/accountsHandlers.ts';
import { createAccountsProvidersModule } from '../src/host/modules/accountsProvidersModule.ts';
import { setLocale } from '../src/i18n.ts';
import { hostCommandSchema } from '../src/sidecar/protocol.ts';
import { UnifiedTabsModel } from '../src/vm/UnifiedTabs.ts';
import { noWorkbench } from '../src/vm/workbench.ts';

class MemoryKVStore implements KeyValueStore {
  private readonly map = new Map<string, unknown>();

  get<T>(key: string): T | undefined {
    return this.map.get(key) as T | undefined;
  }

  async update(key: string, value: unknown): Promise<void> {
    if (value === undefined) this.map.delete(key);
    else this.map.set(key, value);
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
  readonly map = new Map<string, string>();
  private readonly listeners = new Set<(key: string) => void>();

  async get(key: string): Promise<string | undefined> {
    return this.map.get(key);
  }

  async store(key: string, value: string): Promise<void> {
    this.map.set(key, value);
    for (const listener of this.listeners) listener(key);
  }

  async delete(key: string): Promise<void> {
    this.map.delete(key);
    for (const listener of this.listeners) listener(key);
  }

  onDidChange(listener: (key: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

function makeMockPlatform(storageRoot: string): {
  platform: HostPlatform;
  secrets: MemorySecretStore;
  globalState: MemoryKVStore;
  settings: MemorySettingsStore;
} {
  const secrets = new MemorySecretStore();
  const globalState = new MemoryKVStore();
  const workspaceState = new MemoryKVStore();
  const settings = new MemorySettingsStore();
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
  return { platform, secrets, globalState, settings };
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeManagedEntry(
  profile: BackendProfile,
  opts?: {
    readonly running?: boolean;
    readonly sessionId?: string;
    readonly liveSessionIds?: readonly string[];
    readonly runningSessionIds?: readonly string[];
    readonly onIsSessionRunning?: (sid?: string) => void;
    readonly modelCurrent?: { readonly provider?: string; readonly model: string; readonly reasoningEffort?: string };
    readonly modelOptions?: readonly { readonly provider?: string; readonly model: string; readonly name: string; readonly efforts: readonly { readonly id: string; readonly name: string }[] }[];
    readonly onSessionChannelChanged?: (sessionId?: string) => Promise<void> | void;
    readonly onHandle?: (msg: WebviewToHost) => Promise<void>;
    readonly onConfigureApiKey?: () => Promise<void>;
    readonly pinnedChannel?: BackendChannelBinding;
  },
): AccountManagedEntry & { readonly handleCalls: WebviewToHost[] } {
  const handleCalls: WebviewToHost[] = [];
  const snap = {
    session: {
      id: opts?.sessionId,
      title: 'Test',
      running: opts?.running === true,
      hasOlder: false,
      loadingOlder: false,
      sync: 'idle',
      channel: { mode: 'official' as const },
    },
    models: {
      ...(opts?.modelCurrent ? { current: opts.modelCurrent } : {}),
      options: opts?.modelOptions ?? [],
    },
    interactions: [],
    permissions: { options: [] },
    sessions: [],
    tabs: { items: [], active: 't1' },
    items: [],
    runtime: { kind: 'connected' as const },
    connection: 'connected' as const,
    workspace: { dirtyFiles: 0 },
    context: { includeActiveByDefault: true, pinned: [] },
    commands: [],
    locale: 'en' as const,
    appearance: {} as HostSnapshot['appearance'],
    preferences: {} as HostSnapshot['preferences'],
    backends: { items: [], active: profile.id } as unknown as HostSnapshot['backends'],
    providers: { items: [], protocolGatewayEnabled: false } as unknown as HostSnapshot['providers'],
    accounts: { items: [], channels: {}, automation: DEFAULT_ACCOUNT_AUTOMATION } as unknown as HostSnapshot['accounts'],
    projects: { recent: [], configs: {} } as unknown as HostSnapshot['projects'],
    extensions: { skills: [], mcpServers: [] } as unknown as HostSnapshot['extensions'],
  } as unknown as HostSnapshot;

  return {
    handleCalls,
    boundProviderSignature: 'sig-initial',
    ...(opts?.pinnedChannel ? { pinnedChannel: opts.pinnedChannel } : {}),
    backend: {
      profile,
      start: () => undefined,
      restart: () => undefined,
      stop: async () => undefined,
      currentStatus: () => ({ kind: 'connected', version: '1.0.0', newerThanTested: false }),
      controller: {
        handle: async (msg) => {
          handleCalls.push(msg);
          await opts?.onHandle?.(msg);
        },
        snapshot: () => snap,
        peekSnapshot: () => snap,
        modelState: () => snap.models,
        askAboutSelection: async () => undefined,
        pinActiveEditor: () => undefined,
        workspaceChanged: () => undefined,
        localeChanged: () => undefined,
        appearanceChanged: () => undefined,
        preferencesChanged: () => undefined,
        backendsChanged: () => undefined,
        projectsChanged: () => undefined,
        setWorkspace: () => undefined,
        renameSession: async () => undefined,
        configureApiKey: async () => {
          await opts?.onConfigureApiKey?.();
        },
        setRuntimeStatus: () => undefined,
        dispose: () => undefined,
        ...(opts?.onSessionChannelChanged ? { onSessionChannelChanged: opts.onSessionChannelChanged } : {}),
        ...(opts?.liveSessionIds ? { liveSessionIds: () => opts.liveSessionIds! } : {}),
        isSessionRunning: (sid?: string) => {
          opts?.onIsSessionRunning?.(sid);
          if (opts?.runningSessionIds) {
            return sid !== undefined && opts.runningSessionIds.includes(sid);
          }
          return opts?.running === true && (!sid || sid === opts.sessionId);
        },
        hasRunningSession: () => opts?.running === true || Boolean(opts?.runningSessionIds?.length),
      },
    },
  };
}

interface HandlerHarness {
  readonly handle: (msg: WebviewToHost) => boolean;
  readonly posted: HostToWebview[];
  readonly secrets: MemorySecretStore;
  readonly writeSetting: ReturnType<typeof vi.fn>;
  readonly bumpAccountRevision: ReturnType<typeof vi.fn>;
  readonly syncManagedBackendsForChannelChange: ReturnType<typeof vi.fn>;
  readonly switchSessionToChannel: ReturnType<typeof vi.fn>;
  readonly pinManagedEntryChannel: ReturnType<typeof vi.fn>;
  readonly activateBackend: ReturnType<typeof vi.fn>;
  readonly stopAndDeleteManagedBackend: ReturnType<typeof vi.fn>;
  readonly executeCommand: ReturnType<typeof vi.fn>;
  readonly setLastActiveCodebuddyAccountId: ReturnType<typeof vi.fn>;
  readonly setLastActiveAntigravityAccountId: ReturnType<typeof vi.fn>;
  readonly inspectOneAccount: ReturnType<typeof vi.fn>;
  readonly pushAccounts: ReturnType<typeof vi.fn>;
  readonly cancelLogin: ReturnType<typeof vi.fn>;
  readonly sessionChannels: SessionChannelStore;
  readonly unifiedTabs: UnifiedTabsModel;
  readonly accountInspections: AccountsHandlersDeps['accountInspections'];
  state: {
    accounts: AccountConfig[];
    providers: ProviderConfig[];
    backendChannels: Record<string, BackendChannelBinding>;
    sceneProfiles: SceneProfilesState;
    hiddenSystemAccounts: Set<string>;
    automation: AccountAutomationConfig;
    active: AccountManagedEntry | undefined;
    mainManaged: Map<string, AccountManagedEntry>;
    poolManaged: Map<string, AccountManagedEntry[]>;
    slotOwners: Record<string, string | undefined>;
    lastActiveAntigravity: string | undefined;
    lastActiveCodebuddy: string | undefined;
    runningEntries: Set<AccountManagedEntry>;
  };
}

const PROFILES: readonly BackendProfile[] = [
  { id: 'codebuddy', kind: 'codebuddy', name: 'CodeBuddy' },
  { id: 'antigravity', kind: 'acp', name: 'Antigravity', command: 'agy', args: ['acp'], env: {} },
  { id: 'claude', kind: 'claude', name: 'Claude' },
  { id: 'dsh', kind: 'dsh', name: 'DeepSeek' },
];

function createHandlerHarness(
  storageRoot: string,
  homeDir: string,
  overrides?: Partial<HandlerHarness['state']>,
): HandlerHarness {
  const { platform, secrets } = makeMockPlatform(storageRoot);
  const posted: HostToWebview[] = [];
  const state: HandlerHarness['state'] = {
    accounts: [],
    providers: [],
    backendChannels: {},
    sceneProfiles: { items: [] },
    hiddenSystemAccounts: new Set(),
    automation: { ...DEFAULT_ACCOUNT_AUTOMATION },
    active: undefined,
    mainManaged: new Map(),
    poolManaged: new Map(),
    slotOwners: {},
    lastActiveAntigravity: undefined,
    lastActiveCodebuddy: undefined,
    runningEntries: new Set(),
    ...overrides,
  };

  const sessionChannels = new SessionChannelStore({ load: () => undefined, save: () => undefined });
  const unifiedTabs = new UnifiedTabsModel({ load: () => undefined, save: () => undefined });
  const accountInspections: AccountsHandlersDeps['accountInspections'] = new Map();
  const writeSetting = vi.fn(async (_sec: string | undefined, key: string, value: unknown) => {
    if (key === 'accounts') {
      state.accounts = Array.isArray(value) ? (value as AccountConfig[]) : [];
    } else if (key === 'backendChannels') {
      state.backendChannels =
        value && typeof value === 'object' ? { ...(value as Record<string, BackendChannelBinding>) } : {};
    }
  });
  const bumpAccountRevision = vi.fn();
  const syncManagedBackendsForChannelChange = vi.fn();
  const switchSessionToChannel = vi.fn(async () => undefined);
  const pinManagedEntryChannel = vi.fn();
  const activateBackend = vi.fn(async () => undefined);
  const stopAndDeleteManagedBackend = vi.fn(async () => undefined);
  const executeCommand = vi.fn(async () => undefined);
  const setLastActiveCodebuddyAccountId = vi.fn((id: string | undefined) => {
    state.lastActiveCodebuddy = id;
    state.slotOwners.codebuddy = id;
  });
  const setLastActiveAntigravityAccountId = vi.fn((id: string | undefined) => {
    state.lastActiveAntigravity = id;
    state.slotOwners.antigravity = id;
  });
  const inspectOneAccount = vi.fn(async () => undefined);
  const pushAccounts = vi.fn();
  const cancelLogin = vi.fn();

  const deps: AccountsHandlersDeps = {
    platform,
    storageRoot,
    post: (msg) => posted.push(msg),
    log: () => undefined,
    processEnv: () => ({ HOME: homeDir, USERPROFILE: homeDir }),
    writeSetting,
    getProfiles: () => PROFILES,
    getActive: () => state.active,
    getManagedBackend: (bid) => state.mainManaged.get(bid),
    getAllManagedForBackend: (bid) => {
      const out: AccountManagedEntry[] = [];
      const main = state.mainManaged.get(bid);
      if (main) out.push(main);
      for (const entry of state.poolManaged.get(bid) ?? []) out.push(entry);
      return out;
    },
    isBackendRunningTurn: (entry) => state.runningEntries.has(entry),
    isPerSessionProcessBackend: (bid) => bid === 'claude' || bid === 'codebuddy' || bid === 'pi',
    readAccounts: () => state.accounts,
    readProviders: () => state.providers,
    readBackendChannels: () => state.backendChannels,
    readProtocolGatewayEnabled: () => false,
    readSceneProfiles: () => state.sceneProfiles,
    saveSceneProfiles: async (next) => {
      state.sceneProfiles = next;
    },
    readSystemAccountLabels: () => ({}),
    saveSystemAccountLabel: async () => undefined,
    readHiddenSystemAccounts: () => state.hiddenSystemAccounts,
    setSystemAccountHidden: async (id, hidden) => {
      if (hidden) state.hiddenSystemAccounts.add(id);
      else state.hiddenSystemAccounts.delete(id);
    },
    nextAutoAccountLabel: (bid) => `${bid} #2`,
    currentSlotOwner: (bid) => state.slotOwners[bid],
    activeSessionRefFor: () => ({}),
    channelSignatureFor: (bid, binding) => JSON.stringify({ bid, binding }),
    boundProviderSignatureFor: (bid) => JSON.stringify({ bid, ch: state.backendChannels[bid] ?? { mode: 'official' } }),
    captureChannelRollback: () => async () => undefined,
    accountInspections,
    refreshingAccountIds: new Set(),
    sessionChannels,
    accountAuthFlow: {
      cancel: cancelLogin,
      submitAuthCode: () => false,
      checkNow: async () => 'inactive',
      startLogin: async () => undefined,
    } as never,
    unifiedTabs,
    getAccountAutomation: () => state.automation,
    persistAccountAutomation: async (next) => {
      state.automation = next;
    },
    syncAccountAutoRefreshTimer: () => undefined,
    bumpAccountRevision,
    inspectOneAccount,
    refreshAccountInspections: async () => undefined,
    evaluateAutoSwitch: async () => undefined,
    pushAccounts,
    pushProviders: () => undefined,
    pushBackends: () => undefined,
    syncManagedBackendsForChannelChange,
    enqueueBackendTransition: async (task) => task(),
    stopAndDeleteManagedBackend,
    activateBackend,
    getLastActiveAntigravityAccountId: () => state.lastActiveAntigravity,
    setLastActiveAntigravityAccountId,
    setLastActiveCodebuddyAccountId,
    channelFor: (bid) => state.backendChannels[bid] ?? { mode: 'official', accountId: systemAccountId(bid) },
    pinManagedEntryChannel,
    switchSessionToChannel,
    withUnifiedTabs: (snap) => snap,
    executeCommand,
  };

  return {
    handle: createAccountsMessageHandler(deps),
    posted,
    secrets,
    writeSetting,
    bumpAccountRevision,
    syncManagedBackendsForChannelChange,
    switchSessionToChannel,
    pinManagedEntryChannel,
    activateBackend,
    stopAndDeleteManagedBackend,
    executeCommand,
    setLastActiveCodebuddyAccountId,
    setLastActiveAntigravityAccountId,
    inspectOneAccount,
    pushAccounts,
    cancelLogin,
    sessionChannels,
    unifiedTabs,
    accountInspections,
    state,
  };
}

describe('accountsHandlers & runtime integration fixes', () => {
  let tempDir = '';
  let storageRoot = '';
  let homeDir = '';

  beforeEach(async () => {
    setLocale('en');
    tempDir = await mkdtemp(join(tmpdir(), 'halo-accounts-handlers-'));
    storageRoot = join(tempDir, 'storage');
    homeDir = join(tempDir, 'home');
    await mkdir(storageRoot, { recursive: true });
    await mkdir(homeDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('logoutAccount clears CodeBuddy disk auth, resets slot owner, and bumps per-account revision without affecting siblings', async () => {
    const authDir = codebuddyAuthDir({ HOME: homeDir });
    await mkdir(authDir, { recursive: true });
    await writeFile(join(authDir, 'account.info'), '{"token":"secret-cb-1"}', 'utf8');

    const cb1: AccountConfig = { id: 'cb-1', backendId: 'codebuddy', label: 'CB 1', createdAt: 1 };
    const cb2: AccountConfig = { id: 'cb-2', backendId: 'codebuddy', label: 'CB 2', createdAt: 2 };
    const h = createHandlerHarness(storageRoot, homeDir, {
      accounts: [cb1, cb2],
      backendChannels: { codebuddy: { mode: 'official', accountId: 'cb-1' } },
      slotOwners: { codebuddy: 'cb-1' },
      lastActiveCodebuddy: 'cb-1',
    });
    await h.secrets.store(accountSlotSecretKey('cb-1'), JSON.stringify({ files: { 'account.info': '{"token":"secret-cb-1"}' } }));
    await h.secrets.store(accountSlotSecretKey('cb-2'), JSON.stringify({ files: { 'account.info': '{"token":"secret-cb-2"}' } }));
    h.accountInspections.set('cb-1', { status: 'authenticated', checkedAt: 1 });
    h.accountInspections.set('cb-2', { status: 'authenticated', checkedAt: 1 });

    expect(h.handle({ type: 'logoutAccount', payload: { id: 'cb-1' } })).toBe(true);
    await vi.waitFor(() => {
      expect(h.posted.some((m) => m.type === 'toast' && m.payload.level === 'info')).toBe(true);
    });

    await expect(stat(join(authDir, 'account.info'))).rejects.toThrow();
    expect(h.setLastActiveCodebuddyAccountId).toHaveBeenCalledWith(undefined);
    expect(h.state.lastActiveCodebuddy).toBeUndefined();
    expect(await h.secrets.get(accountSlotSecretKey('cb-1'))).toBeUndefined();
    expect(await h.secrets.get(accountSlotSecretKey('cb-2'))).toContain('secret-cb-2');
    expect(h.accountInspections.has('cb-1')).toBe(false);
    expect(h.accountInspections.has('cb-2')).toBe(true);
    expect(h.bumpAccountRevision).toHaveBeenCalledWith('codebuddy', 'cb-1');
    expect(h.cancelLogin).toHaveBeenCalledWith('cb-1');
  });

  it('logoutAccount blocks sign-out while account is running an active turn', async () => {
    const cb1: AccountConfig = { id: 'cb-1', backendId: 'codebuddy', label: 'CB 1', createdAt: 1 };
    const entry = makeManagedEntry(PROFILES[0]!, { running: true, sessionId: 's1' });
    const h = createHandlerHarness(storageRoot, homeDir, {
      accounts: [cb1],
      backendChannels: { codebuddy: { mode: 'official', accountId: 'cb-1' } },
      slotOwners: { codebuddy: 'cb-1' },
      lastActiveCodebuddy: 'cb-1',
      mainManaged: new Map([['codebuddy', entry]]),
      runningEntries: new Set([entry]),
    });
    await h.secrets.store(accountSlotSecretKey('cb-1'), '{"files":{}}');

    h.handle({ type: 'logoutAccount', payload: { id: 'cb-1' } });
    await vi.waitFor(() => {
      expect(h.posted.some((m) => m.type === 'toast' && m.payload.level === 'error')).toBe(true);
    });
    expect(await h.secrets.get(accountSlotSecretKey('cb-1'))).toBe('{"files":{}}');
    expect(h.cancelLogin).not.toHaveBeenCalled();
  });

  it('deleteAccount clears CodeBuddy disk auth without resurrecting deleted slot, removes isolated dir/secrets, prunes profiles, and respects hidden system account fallback', async () => {
    const authDir = codebuddyAuthDir({ HOME: homeDir });
    await mkdir(authDir, { recursive: true });
    await writeFile(join(authDir, 'deleted.info'), '{"token":"deleted-tok"}', 'utf8');

    const cb1: AccountConfig = { id: 'cb-1', backendId: 'codebuddy', label: 'CB 1', createdAt: 1 };
    const cb2: AccountConfig = { id: 'cb-2', backendId: 'codebuddy', label: 'CB 2', createdAt: 2 };
    const isoDir = accountIsolationDir(storageRoot, 'codebuddy', 'cb-1');
    await mkdir(isoDir, { recursive: true });
    await writeFile(join(isoDir, 'marker.txt'), 'temp', 'utf8');

    const h = createHandlerHarness(storageRoot, homeDir, {
      accounts: [cb1, cb2],
      hiddenSystemAccounts: new Set([systemAccountId('codebuddy')]),
      backendChannels: { codebuddy: { mode: 'official', accountId: 'cb-1' } },
      slotOwners: { codebuddy: 'cb-1' },
      lastActiveCodebuddy: 'cb-1',
      sceneProfiles: {
        items: [
          {
            id: 'work',
            name: 'Work',
            entries: [{ backendId: 'codebuddy', channel: { mode: 'official', accountId: 'cb-1' } }],
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      },
      automation: {
        ...DEFAULT_ACCOUNT_AUTOMATION,
        lastAutoSwitch: {
          backendId: 'codebuddy',
          fromAccountId: 'cb-1',
          toAccountId: 'cb-2',
          toLabel: 'CB 2',
          reason: 'quota-low',
          at: 100,
        },
      },
    });
    await h.secrets.store(accountApiKeySecretKey('cb-1'), 'sk-del');
    await h.secrets.store(accountCookieSecretKey('cb-1'), 'ck-del');
    await h.secrets.store(accountSlotSecretKey('cb-1'), JSON.stringify({ files: { 'deleted.info': '{"token":"deleted-tok"}' } }));
    h.sessionChannels.setSessionChannel('codebuddy', 's-cb1', { mode: 'official', accountId: 'cb-1' });

    h.handle({ type: 'deleteAccount', payload: { id: 'cb-1' } });
    await vi.waitFor(() => {
      expect(h.posted.some((m) => m.type === 'toast' && m.payload.text.includes('CB 1'))).toBe(true);
    });

    await expect(stat(join(authDir, 'deleted.info'))).rejects.toThrow();
    await expect(stat(isoDir)).rejects.toThrow();
    expect(await h.secrets.get(accountApiKeySecretKey('cb-1'))).toBeUndefined();
    expect(await h.secrets.get(accountCookieSecretKey('cb-1'))).toBeUndefined();
    expect(await h.secrets.get(accountSlotSecretKey('cb-1'))).toBeUndefined();
    expect(h.setLastActiveCodebuddyAccountId).toHaveBeenCalledWith(undefined);
    expect(h.sessionChannels.getSessionBinding('codebuddy', 's-cb1')).toBeUndefined();
    expect(h.state.sceneProfiles.items[0]!.entries[0]!.channel).toEqual({ mode: 'official' });
    expect(h.state.automation.lastAutoSwitch).toBeUndefined();
    // Hidden system:codebuddy should fall back to cb-2 instead of system:codebuddy
    expect(h.state.backendChannels.codebuddy).toEqual({ mode: 'official', accountId: 'cb-2' });
    expect(h.bumpAccountRevision).toHaveBeenCalledWith('codebuddy', 'cb-1');
  });

  it('deleteAccount clears lastActiveAntigravityAccountId when deleting the matching account', async () => {
    const ag1: AccountConfig = { id: 'ag-1', backendId: 'antigravity', label: 'AG 1', createdAt: 1 };
    const h = createHandlerHarness(storageRoot, homeDir, {
      accounts: [ag1],
      lastActiveAntigravity: 'ag-1',
      slotOwners: { antigravity: 'ag-1' },
    });

    h.handle({ type: 'deleteAccount', payload: { id: 'ag-1' } });
    await vi.waitFor(() => {
      expect(h.posted.some((m) => m.type === 'toast' && m.payload.text.includes('AG 1'))).toBe(true);
    });

    expect(h.setLastActiveAntigravityAccountId).toHaveBeenCalledWith(undefined);
    expect(h.state.lastActiveAntigravity).toBeUndefined();
  });

  it('setBackendChannel with scope: session pins other open tabs, remembers default in backendChannels, and preserves pinned main signature', async () => {
    const ag1: AccountConfig = { id: 'ag-1', backendId: 'antigravity', label: 'AG 1', createdAt: 1 };
    const ag2: AccountConfig = { id: 'ag-2', backendId: 'antigravity', label: 'AG 2', createdAt: 2 };
    const mainEntry = makeManagedEntry(PROFILES[1]!, { sessionId: 'sess-1' });
    const h = createHandlerHarness(storageRoot, homeDir, {
      accounts: [ag1, ag2],
      backendChannels: { antigravity: { mode: 'official', accountId: 'ag-1' } },
      active: mainEntry,
      mainManaged: new Map([['antigravity', mainEntry]]),
    });
    h.unifiedTabs.restore({
      defaultBackendId: 'antigravity',
      validBackendIds: new Set(['antigravity']),
      fallbackTabs: [
        { sessionId: 'sess-1', title: 'S1' },
        { sessionId: 'sess-other', title: 'Other' },
      ],
      fallbackActiveSessionId: 'sess-1',
    });
    const otherBlank = h.unifiedTabs.openNew('antigravity');

    h.handle({
      type: 'setBackendChannel',
      payload: {
        backendId: 'antigravity',
        mode: 'official',
        accountId: 'ag-2',
        scope: 'session',
        sessionId: 'sess-1',
      },
    });
    await vi.waitFor(() => {
      expect(h.switchSessionToChannel).toHaveBeenCalled();
    });

    expect(h.sessionChannels.getSessionBinding('antigravity', 'sess-1')).toEqual({
      mode: 'official',
      accountId: 'ag-2',
    });
    expect(h.sessionChannels.getSessionBinding('antigravity', 'sess-other')).toEqual({
      mode: 'official',
      accountId: 'ag-1',
    });
    expect(h.sessionChannels.getDraftTabBinding(otherBlank.key, 'antigravity')).toEqual({
      mode: 'official',
      accountId: 'ag-1',
    });
    expect(h.state.backendChannels.antigravity).toEqual({ mode: 'official', accountId: 'ag-2' });
    expect(mainEntry.boundProviderSignature).toBe('sig-initial');
    expect(h.pinManagedEntryChannel).toHaveBeenCalledWith('antigravity', { mode: 'official', accountId: 'ag-1' });
  });

  it('perSessionProcess blank tab switch isolates sibling tabs, remembers default, prefers requestedTabKey, and never calls isSessionRunning(undefined)', async () => {
    const cl1: AccountConfig = { id: 'cl-1', backendId: 'claude', label: 'CL 1', createdAt: 1 };
    const cl2: AccountConfig = { id: 'cl-2', backendId: 'claude', label: 'CL 2', createdAt: 2 };
    const isSessionRunningArgs: (string | undefined)[] = [];
    const onCh = vi.fn();
    const clEntry = makeManagedEntry(PROFILES[2]!, {
      running: true,
      sessionId: 'sess-busy',
      liveSessionIds: ['sess-busy'],
      runningSessionIds: ['sess-busy'],
      onIsSessionRunning: (sid) => isSessionRunningArgs.push(sid),
      onSessionChannelChanged: onCh,
    });
    const h = createHandlerHarness(storageRoot, homeDir, {
      accounts: [cl1, cl2],
      backendChannels: { claude: { mode: 'official', accountId: 'cl-1' } },
      active: clEntry,
      mainManaged: new Map([['claude', clEntry]]),
      runningEntries: new Set([clEntry]),
    });
    h.unifiedTabs.restore({
      defaultBackendId: 'claude',
      validBackendIds: new Set(['claude']),
      fallbackTabs: [{ sessionId: 'sess-busy', title: 'Busy' }],
      fallbackActiveSessionId: 'sess-busy',
    });
    const otherBlank = h.unifiedTabs.openNew('claude');
    const targetBlank = h.unifiedTabs.openNew('claude');
    // Keep sess-busy as current tab to ensure explicit requestedTabKey wins over curTab.sessionId
    const busyTab = h.unifiedTabs.items.find((t) => t.sessionId === 'sess-busy')!;
    h.unifiedTabs.setActive(busyTab.key);

    h.handle({
      type: 'setBackendChannel',
      payload: {
        backendId: 'claude',
        mode: 'official',
        accountId: 'cl-2',
        scope: 'session',
        tabKey: targetBlank.key,
      },
    });
    await vi.waitFor(() => {
      expect(onCh).toHaveBeenCalled();
    });

    expect(isSessionRunningArgs).not.toContain(undefined);
    expect(h.sessionChannels.getDraftTabBinding(targetBlank.key, 'claude')).toEqual({
      mode: 'official',
      accountId: 'cl-2',
    });
    expect(h.sessionChannels.getDraftTabBinding(otherBlank.key, 'claude')).toEqual({
      mode: 'official',
      accountId: 'cl-1',
    });
    expect(h.sessionChannels.getSessionBinding('claude', 'sess-busy')).toEqual({
      mode: 'official',
      accountId: 'cl-1',
    });
    expect(h.state.backendChannels.claude).toEqual({ mode: 'official', accountId: 'cl-2' });
  });

  it('isAccountReferencedByRunningBackend avoids blocking idle default accounts and catches concurrent background sessions', async () => {
    const ag1: AccountConfig = { id: 'ag-1', backendId: 'antigravity', label: 'AG 1', createdAt: 1 };
    const ag2: AccountConfig = { id: 'ag-2', backendId: 'antigravity', label: 'AG 2', createdAt: 2 };
    const pooledAg2 = makeManagedEntry(PROFILES[1]!, {
      running: true,
      sessionId: 'sess-ag2',
      pinnedChannel: { mode: 'official', accountId: 'ag-2' },
    });
    const h = createHandlerHarness(storageRoot, homeDir, {
      accounts: [ag1, ag2],
      backendChannels: { antigravity: { mode: 'official', accountId: 'ag-1' } },
      poolManaged: new Map([['antigravity', [pooledAg2]]]),
      runningEntries: new Set([pooledAg2]),
    });

    // Deleting idle default ag-1 must NOT be blocked when the only running pooled entry is pinned to ag-2
    h.handle({ type: 'deleteAccount', payload: { id: 'ag-1' } });
    await vi.waitFor(() => {
      expect(h.posted.some((m) => m.type === 'toast' && m.payload.text.includes('AG 1'))).toBe(true);
    });

    // Deleting ag-2 (actually pinned by running pooled entry) MUST be blocked
    h.posted.length = 0;
    h.handle({ type: 'deleteAccount', payload: { id: 'ag-2' } });
    await vi.waitFor(() => {
      expect(h.posted.some((m) => m.type === 'toast' && m.payload.level === 'error')).toBe(true);
    });

    // Concurrent background session on perSessionProcess Claude MUST block its bound account
    const cl1: AccountConfig = { id: 'cl-1', backendId: 'claude', label: 'CL 1', createdAt: 1 };
    const cl2: AccountConfig = { id: 'cl-2', backendId: 'claude', label: 'CL 2', createdAt: 2 };
    const clEntry = makeManagedEntry(PROFILES[2]!, {
      running: true,
      sessionId: 'sess-cl1-idle',
      liveSessionIds: ['sess-cl1-idle', 'sess-cl2-bg'],
      runningSessionIds: ['sess-cl2-bg'],
    });
    h.state.accounts = [cl1, cl2];
    h.state.backendChannels.claude = { mode: 'official', accountId: 'cl-1' };
    h.state.mainManaged.set('claude', clEntry);
    h.state.runningEntries.add(clEntry);
    h.sessionChannels.setSessionChannel('claude', 'sess-cl2-bg', { mode: 'official', accountId: 'cl-2' });

    h.posted.length = 0;
    h.handle({ type: 'deleteAccount', payload: { id: 'cl-2' } });
    await vi.waitFor(() => {
      expect(h.posted.some((m) => m.type === 'toast' && m.payload.level === 'error')).toBe(true);
    });
    // Idle cl-1 is not running
    h.posted.length = 0;
    h.handle({ type: 'deleteAccount', payload: { id: 'cl-1' } });
    await vi.waitFor(() => {
      expect(h.posted.some((m) => m.type === 'toast' && m.payload.text.includes('CL 1'))).toBe(true);
    });
  });

  it('CodeBuddy API key account does not falsely block slot owner or usurp slot, and logout of system:codebuddy preserves other owner disk auth', async () => {
    const authDir = codebuddyAuthDir({ HOME: homeDir });
    await mkdir(authDir, { recursive: true });
    await writeFile(join(authDir, 'account.info'), '{"token":"cb-owner-token"}', 'utf8');

    const cbOwner: AccountConfig = { id: 'cb-owner', backendId: 'codebuddy', label: 'CB Owner', createdAt: 1 };
    const cbKey: AccountConfig = { id: 'cb-key', backendId: 'codebuddy', label: 'CB Key', createdAt: 2 };
    const cbEntry = makeManagedEntry(PROFILES[0]!, {
      running: true,
      sessionId: 'sess-key',
      liveSessionIds: ['sess-key'],
      runningSessionIds: ['sess-key'],
    });
    const h = createHandlerHarness(storageRoot, homeDir, {
      accounts: [cbOwner, cbKey],
      backendChannels: { codebuddy: { mode: 'official', accountId: 'cb-owner' } },
      slotOwners: { codebuddy: 'cb-owner' },
      lastActiveCodebuddy: 'cb-owner',
      mainManaged: new Map([['codebuddy', cbEntry]]),
    });
    await h.secrets.store(accountApiKeySecretKey('cb-key'), 'cb-sk-live');
    h.sessionChannels.setSessionChannel('codebuddy', 'sess-key', { mode: 'official', accountId: 'cb-key' });

    // Switching to API-key account while idle must not overwrite slot owner
    h.handle({
      type: 'setBackendChannel',
      payload: { backendId: 'codebuddy', mode: 'official', accountId: 'cb-key', scope: 'session', sessionId: 'sess-new' },
    });
    await vi.waitFor(() => {
      expect(h.posted.some((m) => m.type === 'toast' && m.payload.level === 'info')).toBe(true);
    });
    expect(h.state.lastActiveCodebuddy).toBe('cb-owner');

    // Now mark sess-key running (API-key session)
    h.state.runningEntries.add(cbEntry);

    // Logging out system:codebuddy while cb-owner owns disk slot must not delete disk auth
    h.posted.length = 0;
    h.handle({ type: 'logoutAccount', payload: { id: systemAccountId('codebuddy') } });
    await vi.waitFor(() => {
      expect(h.posted.some((m) => m.type === 'toast' && m.payload.level === 'info')).toBe(true);
    });
    await expect(stat(join(authDir, 'account.info'))).resolves.toBeDefined();

    // Deleting cb-owner while only API-key session is running must succeed
    h.posted.length = 0;
    h.handle({ type: 'deleteAccount', payload: { id: 'cb-owner' } });
    await vi.waitFor(() => {
      expect(h.posted.some((m) => m.type === 'toast' && m.payload.text.includes('CB Owner'))).toBe(true);
    });
  });

  it('deleteAccount on hidden system account is idempotent and never falls back to a disabled account', async () => {
    const disabledAcc: AccountConfig = {
      id: 'ag-disabled',
      backendId: 'antigravity',
      label: 'AG Disabled',
      disabled: true,
      createdAt: 1,
    };
    const h = createHandlerHarness(storageRoot, homeDir, {
      accounts: [disabledAcc],
      backendChannels: { antigravity: { mode: 'official', accountId: systemAccountId('antigravity') } },
    });

    h.handle({ type: 'deleteAccount', payload: { id: systemAccountId('antigravity') } });
    await vi.waitFor(() => {
      expect(h.posted.some((m) => m.type === 'toast' && m.payload.level === 'info')).toBe(true);
    });
    expect(h.state.backendChannels.antigravity).toBeUndefined();
    expect(h.state.hiddenSystemAccounts.has(systemAccountId('antigravity'))).toBe(true);

    // Repeating delete on already hidden system account is a no-op
    h.posted.length = 0;
    h.pushAccounts.mockClear();
    h.handle({ type: 'deleteAccount', payload: { id: systemAccountId('antigravity') } });
    await Promise.resolve();
    await Promise.resolve();
    expect(h.pushAccounts).not.toHaveBeenCalled();
    expect(h.posted).toHaveLength(0);
  });

  it('upsertAccount clears CodeBuddy region on empty string and does not bump revision for usageCookie-only updates', async () => {
    const cb1: AccountConfig = {
      id: 'cb-1',
      backendId: 'codebuddy',
      label: 'CB 1',
      region: 'ai',
      createdAt: 1,
    };
    const h = createHandlerHarness(storageRoot, homeDir, {
      accounts: [cb1],
    });

    h.handle({
      type: 'upsertAccount',
      payload: {
        id: 'cb-1',
        backendId: 'codebuddy',
        label: 'CB 1',
        region: '',
        usageCookie: 'session=abc',
      },
    });
    await vi.waitFor(() => {
      expect(h.posted.some((m) => m.type === 'toast' && m.payload.level === 'info')).toBe(true);
    });

    expect(h.state.accounts[0]?.region).toBeUndefined();
    expect(await h.secrets.get(accountCookieSecretKey('cb-1'))).toBe('session=abc');
    expect(h.bumpAccountRevision).not.toHaveBeenCalled();
  });

  it('applySceneProfile skips CodeBuddy official channel when another CodeBuddy session is running', async () => {
    const cbEntry = makeManagedEntry(PROFILES[0]!, {
      running: true,
      sessionId: 'sess-other-cb',
      liveSessionIds: ['sess-other-cb'],
      runningSessionIds: ['sess-other-cb'],
    });
    const { platform } = makeMockPlatform(storageRoot);
    const posted: HostToWebview[] = [];
    const sceneProfiles: SceneProfilesState = {
      items: [
        {
          id: 'sp-cb',
          name: 'CB Focus',
          entries: [
            { backendId: 'codebuddy', channel: { mode: 'official', accountId: 'cb-2' } },
          ],
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    };
    const writeSetting = vi.fn(async () => undefined);
    const deps: AccountsHandlersDeps = {
      platform,
      storageRoot,
      post: (msg) => posted.push(msg),
      processEnv: () => ({ HOME: homeDir }),
      writeSetting,
      getProfiles: () => PROFILES,
      getActive: () => undefined,
      getManagedBackend: (bid) => (bid === 'codebuddy' ? cbEntry : undefined),
      getAllManagedForBackend: (bid) => (bid === 'codebuddy' ? [cbEntry] : []),
      isBackendRunningTurn: (entry) => entry === cbEntry,
      isPerSessionProcessBackend: (bid) => bid === 'codebuddy',
      readAccounts: () => [{ id: 'cb-2', backendId: 'codebuddy', label: 'CB 2', createdAt: 1 }],
      readProviders: () => [],
      readBackendChannels: () => ({}),
      readProtocolGatewayEnabled: () => false,
      readSceneProfiles: () => sceneProfiles,
      saveSceneProfiles: async () => undefined,
      readSystemAccountLabels: () => ({}),
      saveSystemAccountLabel: async () => undefined,
      nextAutoAccountLabel: () => 'x',
      currentSlotOwner: () => 'system:codebuddy',
      activeSessionRefFor: () => ({ sessionId: 'sess-idle-cb' }),
      channelSignatureFor: () => '',
      boundProviderSignatureFor: () => '',
      captureChannelRollback: () => async () => undefined,
      accountInspections: new Map(),
      refreshingAccountIds: new Set(),
      sessionChannels: new SessionChannelStore({ load: () => undefined, save: () => undefined }),
      accountAuthFlow: { cancel: () => undefined } as never,
      unifiedTabs: new UnifiedTabsModel({ load: () => undefined, save: () => undefined }),
      getAccountAutomation: () => ({ ...DEFAULT_ACCOUNT_AUTOMATION }),
      persistAccountAutomation: async () => undefined,
      syncAccountAutoRefreshTimer: () => undefined,
      bumpAccountRevision: () => undefined,
      inspectOneAccount: async () => undefined,
      refreshAccountInspections: async () => undefined,
      evaluateAutoSwitch: async () => undefined,
      pushAccounts: () => undefined,
      pushProviders: () => undefined,
      pushBackends: () => undefined,
      syncManagedBackendsForChannelChange: () => undefined,
      enqueueBackendTransition: async () => undefined,
      stopAndDeleteManagedBackend: async () => undefined,
      activateBackend: async () => undefined,
      setLastActiveAntigravityAccountId: () => undefined,
      setLastActiveCodebuddyAccountId: () => undefined,
      isManagedSessionRunning: (_bid, sid) => sid === 'sess-other-cb',
      withUnifiedTabs: (s) => s,
      executeCommand: async () => undefined,
    };

    const handle = createAccountsMessageHandler(deps);
    handle({ type: 'applySceneProfile', payload: { id: 'sp-cb' } });
    await vi.waitFor(() => {
      expect(posted.some((m) => m.type === 'toast' && m.payload.level === 'error' && m.payload.text.includes('CodeBuddy'))).toBe(true);
    });
    expect(writeSetting).not.toHaveBeenCalled();
  });

  it('setBackendChannel rejects unknown, cross-backend, or disabled official accounts', async () => {
    const disabledAcc: AccountConfig = { id: 'ag-off', backendId: 'antigravity', label: 'Disabled', disabled: true, createdAt: 1 };
    const otherAcc: AccountConfig = { id: 'cl-1', backendId: 'claude', label: 'Claude 1', createdAt: 2 };
    const h = createHandlerHarness(storageRoot, homeDir, {
      accounts: [disabledAcc, otherAcc],
    });

    for (const badId of ['missing-id', 'ag-off', 'cl-1']) {
      h.posted.length = 0;
      h.handle({
        type: 'setBackendChannel',
        payload: { backendId: 'antigravity', mode: 'official', accountId: badId },
      });
      await vi.waitFor(() => {
        expect(h.posted.some((m) => m.type === 'toast' && m.payload.level === 'error')).toBe(true);
      });
      expect(h.writeSetting).not.toHaveBeenCalled();
    }
  });

  it('setBackendChannel switches active pooled entry when global channel changes and main entry is promoted to pool', async () => {
    const ag1: AccountConfig = { id: 'ag-1', backendId: 'antigravity', label: 'AG 1', createdAt: 1 };
    const ag2: AccountConfig = { id: 'ag-2', backendId: 'antigravity', label: 'AG 2', createdAt: 2 };
    const pooledEntry = makeManagedEntry(PROFILES[1]!, {
      sessionId: 'sess-pool',
      pinnedChannel: { mode: 'official', accountId: 'ag-1' },
    });
    const h = createHandlerHarness(storageRoot, homeDir, {
      accounts: [ag1, ag2],
      backendChannels: { antigravity: { mode: 'official', accountId: 'ag-1' } },
      active: pooledEntry,
      poolManaged: new Map([['antigravity', [pooledEntry]]]),
    });

    h.handle({
      type: 'setBackendChannel',
      payload: { backendId: 'antigravity', mode: 'official', accountId: 'ag-2' },
    });
    await vi.waitFor(() => {
      expect(h.switchSessionToChannel).toHaveBeenCalledWith(
        'antigravity',
        { mode: 'official', accountId: 'ag-2' },
        expect.any(Object),
      );
    });
    expect(h.state.backendChannels.antigravity).toEqual({ mode: 'official', accountId: 'ag-2' });
  });

  it('upsertAccount rejects unknown backendId, updates all per-session managed entries on setActive, and preserves running-turn warning', async () => {
    const h = createHandlerHarness(storageRoot, homeDir);
    h.handle({
      type: 'upsertAccount',
      payload: { backendId: 'nonexistent', label: 'Ghost' },
    });
    await vi.waitFor(() => {
      expect(h.posted.some((m) => m.type === 'toast' && m.payload.level === 'error')).toBe(true);
    });
    expect(h.writeSetting).not.toHaveBeenCalled();

    // Multi-entry per-session update
    const onCh1 = vi.fn();
    const onCh2 = vi.fn();
    const clMain = makeManagedEntry(PROFILES[2]!, { onSessionChannelChanged: onCh1 });
    const clPool = makeManagedEntry(PROFILES[2]!, { onSessionChannelChanged: onCh2 });
    h.state.mainManaged.set('claude', clMain);
    h.state.poolManaged.set('claude', [clPool]);
    h.posted.length = 0;

    h.handle({
      type: 'upsertAccount',
      payload: { backendId: 'claude', label: 'Claude Pro', setActive: true },
    });
    await vi.waitFor(() => {
      expect(onCh1).toHaveBeenCalled();
      expect(onCh2).toHaveBeenCalled();
    });

    // Running turn blocks activation on single-process backend without overwriting error toast with saved info toast
    const agEntry = makeManagedEntry(PROFILES[1]!, { running: true });
    h.state.mainManaged.set('antigravity', agEntry);
    h.state.runningEntries.add(agEntry);
    h.posted.length = 0;

    h.handle({
      type: 'upsertAccount',
      payload: { backendId: 'antigravity', label: 'AG Busy', setActive: true },
    });
    await vi.waitFor(() => {
      expect(h.posted.some((m) => m.type === 'toast' && m.payload.level === 'error')).toBe(true);
    });
    const toasts = h.posted.filter((m) => m.type === 'toast');
    expect(toasts).toHaveLength(1);
    expect(toasts[0]!.payload.level).toBe('error');
  });

  it('loginAccount targets dsh controller directly for system:dsh and shows guidance toast for custom dsh account', async () => {
    const configureDshKey = vi.fn(async () => undefined);
    const dshEntry = makeManagedEntry(PROFILES[3]!, { onConfigureApiKey: configureDshKey });
    const claudeEntry = makeManagedEntry(PROFILES[2]!);
    const h = createHandlerHarness(storageRoot, homeDir, {
      active: claudeEntry,
      mainManaged: new Map([
        ['claude', claudeEntry],
        ['dsh', dshEntry],
      ]),
      accounts: [{ id: 'dsh-custom', backendId: 'dsh', label: 'Custom DSH', createdAt: 1 }],
    });

    h.handle({ type: 'loginAccount', payload: { id: 'system:dsh', backendId: 'dsh' } });
    await vi.waitFor(() => {
      expect(configureDshKey).toHaveBeenCalledTimes(1);
    });
    expect(h.executeCommand).not.toHaveBeenCalled();

    h.posted.length = 0;
    h.handle({ type: 'loginAccount', payload: { id: 'dsh-custom', backendId: 'dsh' } });
    await vi.waitFor(() => {
      expect(h.posted.some((m) => m.type === 'toast' && m.payload.text.includes('API key'))).toBe(true);
    });
  });

  it('importAccounts rejects invalid slotRaw JSON without persisting secrets', async () => {
    const h = createHandlerHarness(storageRoot, homeDir);
    h.handle({
      type: 'importAccounts',
      payload: {
        defaultBackendId: 'antigravity',
        rawJson: JSON.stringify([{ backendId: 'antigravity', label: 'Bad Slot', slotRaw: '{not-json' }]),
      },
    });
    await vi.waitFor(() => {
      expect(h.posted.some((m) => m.type === 'toast' && m.payload.level === 'error')).toBe(true);
    });
    expect(h.writeSetting).not.toHaveBeenCalled();
    expect(h.secrets.map.size).toBe(0);
  });

  it('applySceneProfile skips running backends and waits for transitions before issuing selectModel', async () => {
    const order: string[] = [];
    const transitionGate = createDeferred();
    let syncCalled = false;
    const agEntry = makeManagedEntry(PROFILES[1]!, { running: true });
    const clEntry = makeManagedEntry(PROFILES[2]!, {
      modelOptions: [{ provider: 'anthropic', model: 'claude-sonnet-4-5', name: 'Sonnet', efforts: [] }],
      onHandle: async (msg) => {
        if (msg.type === 'selectModel') order.push(`selectModel:${msg.payload.model}`);
      },
    });

    const { platform } = makeMockPlatform(storageRoot);
    const posted: HostToWebview[] = [];
    const sceneProfiles: SceneProfilesState = {
      items: [
        {
          id: 'sp-1',
          name: 'Focus',
          entries: [
            { backendId: 'antigravity', channel: { mode: 'official', accountId: 'system:antigravity' }, model: 'gemini-pro' },
            { backendId: 'claude', channel: { mode: 'official', accountId: 'system:claude' }, model: 'claude-sonnet-4-5' },
          ],
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    };
    const deps: AccountsHandlersDeps = {
      platform,
      storageRoot,
      post: (msg) => posted.push(msg),
      processEnv: () => ({ HOME: homeDir }),
      writeSetting: async () => undefined,
      getProfiles: () => PROFILES,
      getActive: () => clEntry,
      getManagedBackend: (bid) => (bid === 'antigravity' ? agEntry : bid === 'claude' ? clEntry : undefined),
      getAllManagedForBackend: (bid) => (bid === 'antigravity' ? [agEntry] : bid === 'claude' ? [clEntry] : []),
      isBackendRunningTurn: (entry) => entry === agEntry,
      isPerSessionProcessBackend: (bid) => bid === 'claude',
      readAccounts: () => [],
      readProviders: () => [],
      readBackendChannels: () => ({}),
      readProtocolGatewayEnabled: () => false,
      readSceneProfiles: () => sceneProfiles,
      saveSceneProfiles: async () => undefined,
      readSystemAccountLabels: () => ({}),
      saveSystemAccountLabel: async () => undefined,
      nextAutoAccountLabel: () => 'x',
      currentSlotOwner: () => undefined,
      activeSessionRefFor: () => ({}),
      channelSignatureFor: () => '',
      boundProviderSignatureFor: () => '',
      captureChannelRollback: () => async () => undefined,
      accountInspections: new Map(),
      refreshingAccountIds: new Set(),
      sessionChannels: new SessionChannelStore({ load: () => undefined, save: () => undefined }),
      accountAuthFlow: { cancel: () => undefined } as never,
      unifiedTabs: new UnifiedTabsModel({ load: () => undefined, save: () => undefined }),
      getAccountAutomation: () => ({ ...DEFAULT_ACCOUNT_AUTOMATION }),
      persistAccountAutomation: async () => undefined,
      syncAccountAutoRefreshTimer: () => undefined,
      bumpAccountRevision: () => undefined,
      inspectOneAccount: async () => undefined,
      refreshAccountInspections: async () => undefined,
      evaluateAutoSwitch: async () => undefined,
      pushAccounts: () => undefined,
      pushProviders: () => undefined,
      pushBackends: () => undefined,
      syncManagedBackendsForChannelChange: () => {
        order.push('sync');
        syncCalled = true;
      },
      enqueueBackendTransition: async () => {
        await transitionGate.promise;
        order.push('transitionDone');
      },
      stopAndDeleteManagedBackend: async () => undefined,
      activateBackend: async () => undefined,
      setLastActiveAntigravityAccountId: () => undefined,
      setLastActiveCodebuddyAccountId: () => undefined,
      withUnifiedTabs: (s) => s,
      executeCommand: async () => undefined,
    };

    const handle = createAccountsMessageHandler(deps);
    handle({ type: 'applySceneProfile', payload: { id: 'sp-1' } });
    await vi.waitFor(() => {
      expect(syncCalled).toBe(true);
    });
    expect(order).toEqual(['sync']);
    transitionGate.resolve();
    await vi.waitFor(() => {
      expect(order).toContain('selectModel:claude-sonnet-4-5');
    });

    expect(order).toEqual(['sync', 'transitionDone', 'selectModel:claude-sonnet-4-5']);
    expect(agEntry.handleCalls).toHaveLength(0);
    expect(posted.some((m) => m.type === 'toast' && m.payload.level === 'error' && m.payload.text.includes('Antigravity'))).toBe(true);
  });

  it('ClientHub unicasts accountLoginProgress and sidecar hostCommandSchema accepts selectChannel & loginAccount', () => {
    expect(UNICAST_HOST_MESSAGE_TYPES.has('accountLoginProgress')).toBe(true);
    expect(hostCommandSchema.safeParse('selectChannel').success).toBe(true);
    expect(hostCommandSchema.safeParse('loginAccount').success).toBe(true);

    const ideMsgs: HostToWebview[] = [];
    const mobileMsgs: HostToWebview[] = [];
    const hub = new ClientHub({
      hostKind: 'vscode',
      postToIde: (m) => ideMsgs.push(m),
      isIdeVisible: () => true,
    });
    hub.registerClient({
      id: 'mobile-1',
      surface: 'mobile-web',
      scope: 'operate',
      visible: true,
      send: (m) => mobileMsgs.push(m),
    });
    hub.sendTo('ide', {
      type: 'accountLoginProgress',
      payload: { accountId: 'ag-1', backendId: 'antigravity', phase: 'waiting-browser' },
    });
    expect(ideMsgs).toHaveLength(1);
    expect(mobileMsgs).toHaveLength(0);
    hub.dispose();
  });

  it('accountsProvidersModule keeps accountsChecking true across concurrent refreshes and mutexes auto-switch until confirmed', async () => {
    const { platform, settings } = makeMockPlatform(storageRoot);
    await settings.update('accounts', [
      { id: 'ag-1', backendId: 'antigravity', label: 'AG 1', createdAt: 1 },
      { id: 'ag-2', backendId: 'antigravity', label: 'AG 2', createdAt: 2 },
    ]);
    await settings.update('backendChannels', {
      antigravity: { mode: 'official', accountId: 'ag-1' },
    });

    const switchStarted = createDeferred();
    const switchGate = createDeferred();
    let switchCalls = 0;
    const mod = createAccountsProvidersModule({
      platform,
      storageRoot,
      post: () => undefined,
      log: () => undefined,
      processEnv: () => ({ HOME: homeDir }),
      getWorkspacePath: () => tempDir,
      getProfiles: () => [PROFILES[1]!],
      getActive: () => undefined,
      getManagedBackend: () => undefined,
      getAllManagedForBackend: () => [],
      getAllLiveManagedBackends: () => [],
      isBackendRunningTurn: () => false,
      unifiedTabs: new UnifiedTabsModel({ load: () => undefined, save: () => undefined }),
      getCachedExecutableCommand: () => undefined,
      isQuotaFetchEnabled: () => true,
      writeSetting: async (_s, k, v) => settings.update(k, v),
      pushBackends: () => undefined,
      scheduleHubPush: () => undefined,
      syncManagedBackendsForChannelChange: () => undefined,
      dispatchWebviewMessage: () => undefined,
      switchOfficialAccount: async () => {
        switchCalls += 1;
        switchStarted.resolve();
        await switchGate.promise;
        return false; // Simulate blocked/failed switch
      },
    });

    // Per-account revision isolation
    const sig1Before = mod.channelSignatureFor('antigravity', { mode: 'official', accountId: 'ag-1' });
    const sig2Before = mod.channelSignatureFor('antigravity', { mode: 'official', accountId: 'ag-2' });
    mod.bumpAccountRevision('antigravity', 'ag-1');
    expect(mod.channelSignatureFor('antigravity', { mode: 'official', accountId: 'ag-1' })).not.toBe(sig1Before);
    expect(mod.channelSignatureFor('antigravity', { mode: 'official', accountId: 'ag-2' })).toBe(sig2Before);
    expect(mod.getAccountRevision('antigravity', 'ag-1')).toBe(1);
    expect(mod.getAccountRevision('antigravity', 'ag-2')).toBe(0);
    expect(mod.isAccountActiveOrKnown('antigravity', 'ag-1')).toBe(true);
    expect(mod.isAccountActiveOrKnown('antigravity', 'unknown')).toBe(false);

    // Failed switch must not record lastAutoSwitch
    await mod.persistAccountAutomation({ ...DEFAULT_ACCOUNT_AUTOMATION, autoSwitchEnabled: true, autoSwitchThresholdPercent: 10 });
    mod.accountInspections.set('ag-1', {
      status: 'authenticated',
      quota: {
        windows: [{ kind: 'session', label: 'Primary', usedPercent: 98, remainingPercent: 2 }],
        queriedAt: Date.now(),
      },
      checkedAt: Date.now(),
    });
    mod.accountInspections.set('ag-2', {
      status: 'authenticated',
      quota: {
        windows: [{ kind: 'session', label: 'Primary', usedPercent: 10, remainingPercent: 90 }],
        queriedAt: Date.now(),
      },
      checkedAt: Date.now(),
    });
    const evalPromise = Promise.all([mod.evaluateAutoSwitch('antigravity'), mod.evaluateAutoSwitch('antigravity')]);
    await switchStarted.promise;
    switchGate.resolve();
    await evalPromise;
    expect(switchCalls).toBe(1);
    expect(mod.getAccountAutomation().lastAutoSwitch).toBeUndefined();

    // Concurrent refreshAccountInspections keeps checking=true until all finish
    const p1 = mod.refreshAccountInspections({ backendId: 'antigravity', includeQuota: false });
    const p2 = mod.refreshAccountInspections({ backendId: 'antigravity', includeQuota: false });
    expect(mod.accountsState().checking).toBe(true);
    await Promise.all([p1, p2]);
    expect(mod.accountsState().checking).toBeUndefined();

    await mod.dispose();
  });
});
