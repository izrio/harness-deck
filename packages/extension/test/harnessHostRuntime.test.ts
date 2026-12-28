import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import type { HostSnapshot, HostToWebview, RuntimeStatus } from '@harness-deck/shared';
import { accountSlotSecretKey, systemAccountId } from '../src/accounts/AccountStore.ts';
import { antigravityPrimaryTokenPath } from '../src/accounts/AccountIsolation.ts';
import { clearAntigravityQuotaCache } from '../src/quota/antigravity.ts';
import type { BackendHost } from '../src/backend/host.ts';
import type { BackendProfile, ChatBackendController, RunningBackend } from '../src/backend/types.ts';
import { createHarnessHostRuntime, type HarnessHostRuntime } from '../src/host/HarnessHostRuntime.ts';
import { RemoteBridgeServer } from '../src/remote/RemoteBridgeServer.ts';
import { DeviceAuthStore } from '../src/remote/DeviceAuthStore.ts';
import { PushService } from '../src/remote/PushService.ts';
import { ClientHub } from '../src/host/ClientHub.ts';
import type {
  HostPlatform,
  KeyValueStore,
  QuickPickOption,
  SecretStore,
  SettingsStore,
  StatusBarSnapshot,
} from '../src/host/HostPlatform.ts';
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
  private readonly values = new Map<string, unknown>();
  private readonly listeners = new Set<(changedKeys: ReadonlySet<string>) => void>();

  constructor(initial: Readonly<Record<string, unknown>> = {}) {
    for (const [key, value] of Object.entries(initial)) {
      this.values.set(key, value);
    }
  }

  get<T>(key: string, defaultValue: T): T {
    if (!this.values.has(key)) return defaultValue;
    return this.values.get(key) as T;
  }

  async update(key: string, value: unknown): Promise<void> {
    if (value === undefined) {
      this.values.delete(key);
    } else {
      this.values.set(key, value);
    }
    const changed = new Set([key]);
    for (const listener of this.listeners) {
      listener(changed);
    }
  }

  getHttpProxy(): string | undefined {
    return undefined;
  }

  onDidChange(listener: (changedKeys: ReadonlySet<string>) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

class MemorySecretStore implements SecretStore {
  private readonly map = new Map<string, string>();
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
    return () => {
      this.listeners.delete(listener);
    };
  }
}

function makeSnapshot(profileId: string, overrides: Partial<HostSnapshot> = {}): HostSnapshot {
  return {
    runtime: { kind: 'connected', version: '0.2.2', newerThanTested: false },
    connection: 'connected',
    sessions: [],
    tabs: { items: [{ key: `${profileId}-tab-1`, title: '新对话', running: false }], active: `${profileId}-tab-1` },
    session: { id: `${profileId}-sess-1`, title: '新对话', running: false, hasOlder: false, loadingOlder: false, sync: 'idle' },
    items: [],
    models: { options: [] },
    interactions: [],
    permissions: { options: [] },
    workspace: { dirtyFiles: 0 },
    context: { includeActiveByDefault: true, pinned: [] },
    commands: [],
    locale: 'zh',
    appearance: {},
    backends: { items: [{ id: profileId, name: profileId, kind: profileId === 'dsh' ? 'dsh' : 'acp' }], active: profileId },
    ...overrides,
  };
}

interface FakeBackendInstance {
  readonly profile: BackendProfile;
  readonly host: BackendHost;
  status: RuntimeStatus;
  running: boolean;
  startCount: number;
  restartCount: number;
  stopCount: number;
  disposeCount: number;
  readonly switchedSessions: string[];
  readonly workspacePaths: string[];
  readonly runningSessions: Set<string>;
  emitSnapshot: (patch: Partial<HostSnapshot>) => void;
  postDirect: (msg: HostToWebview) => void;
  observe: (opts: {
    readonly sessionId?: string;
    readonly title: string;
    readonly running: boolean;
    readonly sync?: string;
    readonly interactionIds?: readonly string[];
    readonly hasTurnOutput?: boolean;
  }) => void;
  readonly backend: RunningBackend;
}

function createFakePlatform(opts: {
  initialSettings?: Readonly<Record<string, unknown>>;
  initialGlobalState?: Readonly<Record<string, unknown>>;
  initialWorkspaceState?: Readonly<Record<string, unknown>>;
  storageRoot?: string;
  windowFocused?: boolean;
  webviewVisible?: boolean;
} = {}) {
  const globalState = new MemoryKVStore();
  const workspaceState = new MemoryKVStore();
  const settings = new MemorySettingsStore(opts.initialSettings);
  const secrets = new MemorySecretStore();
  const posted: HostToWebview[] = [];
  const statusUpdates: StatusBarSnapshot[] = [];
  const shownMessages: { level: string; message: string; actions?: readonly string[] }[] = [];

  for (const [k, v] of Object.entries(opts.initialGlobalState ?? {})) {
    void globalState.update(k, v);
  }
  for (const [k, v] of Object.entries(opts.initialWorkspaceState ?? {})) {
    void workspaceState.update(k, v);
  }

  let webviewVisible = opts.webviewVisible ?? true;
  let windowFocused = opts.windowFocused ?? true;

  const platform: HostPlatform = {
    hostKind: 'vscode',
    extensionVersion: '0.3.1',
    storageRoot: opts.storageRoot ?? '/tmp/harness-deck-test',
    globalState,
    workspaceState,
    settings,
    secrets,
    workbench: noWorkbench,
    envLanguage: () => 'zh-cn',
    isWorkspaceTrusted: () => true,
    onDidGrantWorkspaceTrust: () => () => undefined,
    isWindowFocused: () => windowFocused,
    workspaceFolders: () => [{ path: '/repo/alpha', name: 'alpha' }],
    postToWebview: (message) => {
      posted.push(message);
    },
    isWebviewVisible: () => webviewVisible,
    focusChatView: async () => undefined,
    openWorkbenchPanel: () => undefined,
    log: () => undefined,
    runtimeLog: () => undefined,
    showLogs: () => undefined,
    openHostSettings: () => undefined,
    onStatusUpdate: (state) => {
      statusUpdates.push(state);
    },
    openExternal: async () => true,
    resolveExternalOrigin: async (origin) => origin,
    writeClipboard: async () => undefined,
    showMessage: async (level, message, actions) => {
      shownMessages.push({ level, message, actions });
      return undefined;
    },
    pickQuickItem: async <T extends QuickPickOption>(_items: readonly T[]) => undefined,
    withCancellableProgress: async (_title, task) => task(() => undefined),
    pickOpenDialog: async () => [],
    openProjectWindow: async () => undefined,
    runInTerminal: async () => undefined,
  };

  return {
    platform,
    globalState,
    workspaceState,
    settings,
    posted,
    statusUpdates,
    shownMessages,
    setWebviewVisible: (next: boolean) => {
      webviewVisible = next;
    },
    setWindowFocused: (next: boolean) => {
      windowFocused = next;
    },
  };
}

function createFakeBackendFactory() {
  const created: FakeBackendInstance[] = [];
  const byId = new Map<string, FakeBackendInstance[]>();

  const createBackend = (profile: BackendProfile, host: BackendHost): RunningBackend => {
    let currentSnapshot = makeSnapshot(profile.id);
    const instance: FakeBackendInstance = {
      profile,
      host,
      status: { kind: 'idle' },
      running: false,
      startCount: 0,
      restartCount: 0,
      stopCount: 0,
      disposeCount: 0,
      switchedSessions: [],
      workspacePaths: [],
      runningSessions: new Set<string>(),
      emitSnapshot: (patch) => {
        currentSnapshot = {
          ...currentSnapshot,
          ...patch,
          backends: host.controllerOptions().backends?.() ?? currentSnapshot.backends,
        };
      },
      postDirect: (msg) => {
        host.controllerOptions().post(msg);
      },
      observe: (obs) => {
        instance.running = obs.running;
        currentSnapshot = {
          ...currentSnapshot,
          session: {
            ...currentSnapshot.session,
            id: obs.sessionId ?? currentSnapshot.session.id,
            title: obs.title,
            running: obs.running,
          },
          backends: host.controllerOptions().backends?.() ?? currentSnapshot.backends,
        };
        host.controllerOptions().onSessionObserve?.({
          sessionId: obs.sessionId,
          title: obs.title,
          running: obs.running,
          sync: obs.sync ?? 'live',
          interactionIds: obs.interactionIds ?? [],
          hasTurnOutput: obs.hasTurnOutput,
        });
      },
      backend: {
        profile,
        controller: {} as ChatBackendController,
        start: () => {
          instance.startCount += 1;
          instance.status = { kind: 'connected', version: '1.0.0', newerThanTested: false };
          host.onStatus(instance.status);
        },
        restart: () => {
          instance.restartCount += 1;
          instance.status = { kind: 'connected', version: '1.0.0', newerThanTested: false };
          host.onStatus(instance.status);
        },
        currentStatus: () => instance.status,
        stop: async () => {
          instance.stopCount += 1;
          instance.status = { kind: 'idle' };
          controller.dispose();
        },
      },
    };

    const controller: ChatBackendController = {
      handle: async (message) => {
        if (message.type === 'switchSession') {
          instance.switchedSessions.push(message.payload.sessionId);
        } else if (message.type === 'newSession') {
          currentSnapshot = {
            ...currentSnapshot,
            session: { title: '新会话', running: false, hasOlder: false, loadingOlder: false, sync: 'idle' },
          };
        }
      },
      isSessionRunning: (sessionId) => {
        const target = sessionId ?? currentSnapshot.session.id;
        if (!target) return currentSnapshot.session.running === true;
        return instance.runningSessions.has(target) || (currentSnapshot.session.id === target && currentSnapshot.session.running === true);
      },
      hasRunningSession: () => instance.runningSessions.size > 0 || currentSnapshot.session.running === true,
      snapshot: () => ({
        ...currentSnapshot,
        backends: host.controllerOptions().backends?.() ?? currentSnapshot.backends,
        ...(host.controllerOptions().preferences ? { preferences: host.controllerOptions().preferences!() } : {}),
        ...(host.controllerOptions().workbenchState ? { workbench: host.controllerOptions().workbenchState!() } : {}),
      }),
      peekSnapshot: () => ({
        ...currentSnapshot,
        backends: host.controllerOptions().backends?.() ?? currentSnapshot.backends,
      }),
      modelState: () => currentSnapshot.models,
      askAboutSelection: async () => undefined,
      pinActiveEditor: () => undefined,
      workspaceChanged: () => undefined,
      localeChanged: () => undefined,
      appearanceChanged: () => undefined,
      preferencesChanged: () => {
        const next = host.controllerOptions().preferences?.();
        if (next) {
          host.controllerOptions().post({ type: 'preferences', payload: next });
        }
      },
      backendsChanged: () => {
        const next = host.controllerOptions().backends?.();
        if (next) {
          host.controllerOptions().post({ type: 'backends', payload: next });
        }
      },
      providersChanged: () => undefined,
      projectsChanged: () => undefined,
      extensionsChanged: () => undefined,
      setWorkspace: (path) => {
        instance.workspacePaths.push(path);
      },
      renameSession: async () => undefined,
      configureApiKey: async () => undefined,
      setRuntimeStatus: (status) => {
        instance.status = status;
      },
      dispose: () => {
        instance.disposeCount += 1;
      },
    };

    (instance.backend as { controller: ChatBackendController }).controller = controller;
    created.push(instance);
    const list = byId.get(profile.id) ?? [];
    list.push(instance);
    byId.set(profile.id, list);
    return instance.backend;
  };

  return { createBackend, created, byId };
}

async function flushAsync(ms = 25): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function emptyTempHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'hd-host-quota-'));
}

describe('HarnessHostRuntime 多智能体常驻保活与默认启动持久化', () => {
  const runtimes: HarnessHostRuntime[] = [];

  afterEach(async () => {
    while (runtimes.length > 0) {
      const rt = runtimes.pop();
      if (rt) await rt.dispose();
    }
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('启动时默认启动设置中的 defaultBackend，未配置时回退到已保存的默认智能体，首次启动默认 claude', async () => {
    const { platform: p0 } = createFakePlatform();
    const f0 = createFakeBackendFactory();
    const rt0 = createHarnessHostRuntime(p0, { createBackend: f0.createBackend });
    runtimes.push(rt0);
    await vi.waitFor(() => {
      expect(f0.created.map((b) => b.profile.id)).toEqual(['claude']);
    });
    const backends0 = f0.created[0]?.host.controllerOptions().backends?.();
    expect(backends0?.active).toBe('claude');
    expect(backends0?.defaultBackend).toBe('claude');

    const { platform: p1 } = createFakePlatform({
      initialSettings: { defaultBackend: 'claude' },
      initialGlobalState: { 'harnessDeck.backend': 'zcode' },
    });
    const f1 = createFakeBackendFactory();
    const rt1 = createHarnessHostRuntime(p1, { createBackend: f1.createBackend });
    runtimes.push(rt1);
    await vi.waitFor(() => {
      expect(f1.created.map((b) => b.profile.id)).toEqual(['claude']);
    });
    expect(f1.created[0]?.startCount).toBe(1);

    const backends1 = f1.created[0]?.host.controllerOptions().backends?.();
    expect(backends1?.active).toBe('claude');
    expect(backends1?.defaultBackend).toBe('claude');

    const { platform: p2 } = createFakePlatform({
      initialGlobalState: { 'harnessDeck.backend': 'zcode' },
    });
    const f2 = createFakeBackendFactory();
    const rt2 = createHarnessHostRuntime(p2, { createBackend: f2.createBackend });
    runtimes.push(rt2);
    await vi.waitFor(() => {
      expect(f2.created.map((b) => b.profile.id)).toEqual(['zcode']);
    });
    const backends2 = f2.created[0]?.host.controllerOptions().backends?.();
    expect(backends2?.active).toBe('zcode');
    expect(backends2?.defaultBackend).toBe('zcode');
  });

  it('切换智能体时保留已有进程不停止、切回直接复用，且后台任务状态不污染前台并持续上报 WorkbenchHub', async () => {
    const env = createFakePlatform({
      initialSettings: { defaultBackend: 'dsh' },
    });
    const factory = createFakeBackendFactory();
    const runtime = createHarnessHostRuntime(env.platform, { createBackend: factory.createBackend });
    runtimes.push(runtime);
    await flushAsync();

    const dsh = factory.byId.get('dsh')?.[0];
    expect(dsh).toBeDefined();
    expect(dsh?.startCount).toBe(1);

    // 模拟 dsh 正在运行一个会话
    dsh?.observe({ sessionId: 'dsh-s1', title: 'DSH 重构任务', running: true, hasTurnOutput: true });
    await flushAsync();

    // 在设置中切换并选中 claude：不仅启动 claude，同时把默认智能体持久化为 claude
    runtime.handleWebviewMessage({ type: 'selectBackend', payload: { id: 'claude' } });
    await flushAsync();

    expect(dsh?.stopCount).toBe(0);
    expect(dsh?.disposeCount).toBe(0);
    const claude = factory.byId.get('claude')?.[0];
    expect(claude).toBeDefined();
    expect(claude?.startCount).toBe(1);
    expect(factory.created).toHaveLength(2);

    // 设置持久化为 claude
    expect(env.settings.get('defaultBackend', '')).toBe('claude');
    expect(env.globalState.get('harnessDeck.backend')).toBe('claude');
    expect(env.workspaceState.get('harnessDeck.backend')).toBe('claude');

    // BackendsState 反映 dsh 处于 alive + running（后台保活且执行中），claude 为 active + defaultBackend
    const latestBackendsMsg = [...env.posted].reverse().find((m) => m.type === 'backends');
    expect(latestBackendsMsg?.type).toBe('backends');
    if (latestBackendsMsg?.type === 'backends') {
      expect(latestBackendsMsg.payload.active).toBe('claude');
      expect(latestBackendsMsg.payload.defaultBackend).toBe('claude');
      const dshView = latestBackendsMsg.payload.items.find((i) => i.id === 'dsh');
      const claudeView = latestBackendsMsg.payload.items.find((i) => i.id === 'claude');
      expect(dshView?.alive).toBe(true);
      expect(dshView?.running).toBe(true);
      expect(claudeView?.alive).toBe(true);
      expect(Boolean(claudeView?.running)).toBe(false);
    }

    // 后台中的 dsh 直接发出的对话流消息不应推给前台 Webview；Workbench 状态仍会同步更新
    const postedBeforeBg = env.posted.length;
    dsh?.postDirect({
      type: 'items',
      payload: { sessionKey: 'dsh-s1', reset: false, order: [], upsert: [] },
    });
    const postedSlice = env.posted.slice(postedBeforeBg);
    expect(postedSlice.some((m) => m.type === 'items')).toBe(false);

    // 后台中的 dsh 更新运行态并完成任务，Workbench 总览仍能收到它并更新 running=false
    dsh?.observe({ sessionId: 'dsh-s1', title: 'DSH 重构任务', running: false, hasTurnOutput: true });
    await flushAsync();
    const latestWorkbench = [...env.posted].reverse().find((m) => m.type === 'workbench');
    expect(latestWorkbench?.type).toBe('workbench');
    if (latestWorkbench?.type === 'workbench') {
      expect(latestWorkbench.payload.overview.running.some((r) => r.sessionId === 'dsh-s1' || r.id === 'run-sess:dsh:dsh-s1')).toBe(false);
    }

    // 通过工作台会话切换回 dsh（临时跳转），不会重建 dsh，也不会覆盖默认启动智能体 claude
    runtime.handleWebviewMessage({
      type: 'openProjectSession',
      payload: { projectPath: '/repo/alpha', backendId: 'dsh', sessionId: 'dsh-s1' },
    });
    await flushAsync();

    expect(factory.byId.get('dsh')).toHaveLength(1);
    expect(dsh?.startCount).toBe(1);
    expect(dsh?.stopCount).toBe(0);
    expect(claude?.stopCount).toBe(0);
    expect(dsh?.switchedSessions).toContain('dsh-s1');
    expect(env.settings.get('defaultBackend', '')).toBe('claude');
    expect(env.globalState.get('harnessDeck.backend')).toBe('claude');

    const backendsAfterJump = dsh?.host.controllerOptions().backends?.();
    expect(backendsAfterJump?.active).toBe('dsh');
    expect(backendsAfterJump?.defaultBackend).toBe('claude');

    // 销毁运行时会统一停止所有保活中的后端实例
    await runtime.dispose();
    expect(dsh?.stopCount).toBe(1);
    expect(claude?.stopCount).toBe(1);
  });

  it('新建会话并切换智能体时不清空顶部标签，支持 DeepSeek 与 Claude 标签共存、图标元信息及跨标签切换', async () => {
    const env = createFakePlatform({
      initialSettings: { defaultBackend: 'dsh' },
    });
    const factory = createFakeBackendFactory();
    const runtime = createHarnessHostRuntime(env.platform, { createBackend: factory.createBackend });
    runtimes.push(runtime);
    await flushAsync();

    const latestTabs = () => {
      for (let i = env.posted.length - 1; i >= 0; i--) {
        const msg = env.posted[i]!;
        if (msg.type === 'tabs') return msg.payload;
        if (msg.type === 'snapshot') return msg.payload.tabs;
      }
      return undefined;
    };

    const dsh = factory.byId.get('dsh')?.[0];
    expect(dsh).toBeDefined();

    // 1. DeepSeek 已有会话
    dsh?.observe({ sessionId: 'dsh-s1', title: 'DSH 架构评审', running: false, hasTurnOutput: true });
    await flushAsync();

    // 2. 点击「新建对话」并切换到 Claude：顶部标签应保留第一个 DeepSeek 会话，第二个为 Claude 会话
    runtime.handleWebviewMessage({ type: 'newSession', payload: {} });
    await flushAsync();
    runtime.handleWebviewMessage({ type: 'selectBackend', payload: { id: 'claude' } });
    await flushAsync();

    const afterSwitch = latestTabs();
    expect(afterSwitch?.items).toHaveLength(2);
    expect(afterSwitch?.items[0]).toMatchObject({
      backendId: 'dsh',
      backendName: 'DeepSeek',
      sessionId: 'dsh-s1',
      title: 'DSH 架构评审',
    });
    expect(afterSwitch?.items[1]).toMatchObject({
      backendId: 'claude',
      backendName: 'Claude Code',
    });
    expect(afterSwitch?.items[1]?.sessionId).toBeUndefined();
    expect(afterSwitch?.active).toBe(afterSwitch?.items[1]?.key);

    // 3. Claude 发出首条消息产生会话后，第二个标签绑定到该 Claude 会话
    const claude = factory.byId.get('claude')?.[0];
    expect(claude).toBeDefined();
    claude?.observe({ sessionId: 'claude-c1', title: 'Claude 单元测试', running: true, hasTurnOutput: true });
    await flushAsync();

    const afterClaudeStart = latestTabs();
    expect(afterClaudeStart?.items).toHaveLength(2);
    expect(afterClaudeStart?.items[0]).toMatchObject({ backendId: 'dsh', sessionId: 'dsh-s1', title: 'DSH 架构评审' });
    expect(afterClaudeStart?.items[1]).toMatchObject({
      backendId: 'claude',
      sessionId: 'claude-c1',
      title: 'Claude 单元测试',
      running: true,
    });

    // 4. 点击第一个 DeepSeek 标签：切回 dsh 而不覆盖默认智能体 claude，两个标签都保留
    const dshTabKey = afterClaudeStart!.items[0]!.key;
    const claudeTabKey = afterClaudeStart!.items[1]!.key;
    runtime.handleWebviewMessage({ type: 'activateTab', payload: { key: dshTabKey } });
    await flushAsync();

    expect(dsh?.switchedSessions).toContain('dsh-s1');
    expect(env.settings.get('defaultBackend', '')).toBe('claude');
    const afterActivateDsh = latestTabs();
    expect(afterActivateDsh?.active).toBe(dshTabKey);
    expect(afterActivateDsh?.items).toHaveLength(2);

    // 5. 后台的 Claude 会话结束运行：顶部第二个标签状态实时刷新为 running=false
    claude?.observe({ sessionId: 'claude-c1', title: 'Claude 单元测试', running: false, hasTurnOutput: true });
    await flushAsync();
    const afterBgFinish = latestTabs();
    expect(afterBgFinish?.items[1]).toMatchObject({ key: claudeTabKey, running: false });

    // 6. 拖动第一个标签到末尾：顺序变化并写入持久化数据
    runtime.handleWebviewMessage({ type: 'moveTab', payload: { key: dshTabKey, toIndex: 1 } });
    await flushAsync();
    const afterMove = latestTabs();
    expect(afterMove?.items.map((t) => t.key)).toEqual([claudeTabKey, dshTabKey]);
    expect(afterMove?.active).toBe(dshTabKey);
    const persistedTabs = env.workspaceState.get('harnessDeck.unifiedTabs') as
      | { items: { backendId: string; sessionId: string }[] }
      | undefined;
    expect(persistedTabs?.items.map((t) => `${t.backendId}:${t.sessionId}`)).toEqual(['claude:claude-c1', 'dsh:dsh-s1']);

    // 7. 右键「关闭其他标签」：保留 Claude 标签并切到它，DeepSeek 标签被移除
    runtime.handleWebviewMessage({ type: 'closeTabs', payload: { key: claudeTabKey, scope: 'others' } });
    await flushAsync();
    const afterClose = latestTabs();
    expect(afterClose?.items).toHaveLength(1);
    expect(afterClose?.items[0]).toMatchObject({ key: claudeTabKey, backendId: 'claude', sessionId: 'claude-c1' });
    expect(afterClose?.active).toBe(claudeTabKey);
  });

  it('切换项目时不重置顶部会话标签，支持 A/B 项目标签并存隔离与跨项目标签切换', async () => {
    const env = createFakePlatform({
      initialSettings: { defaultBackend: 'dsh' },
    });
    const factory = createFakeBackendFactory();
    const runtime = createHarnessHostRuntime(env.platform, { createBackend: factory.createBackend });
    runtimes.push(runtime);
    await flushAsync();

    const latestTabs = () => {
      for (let i = env.posted.length - 1; i >= 0; i--) {
        const msg = env.posted[i]!;
        if (msg.type === 'tabs') return msg.payload;
        if (msg.type === 'snapshot') return msg.payload.tabs;
      }
      return undefined;
    };
    const latestProjects = () => {
      for (let i = env.posted.length - 1; i >= 0; i--) {
        const msg = env.posted[i]!;
        if (msg.type === 'projects') return msg.payload;
        if (msg.type === 'snapshot' && msg.payload.projects) return msg.payload.projects;
      }
      return undefined;
    };

    const dsh = factory.byId.get('dsh')?.[0];
    expect(dsh).toBeDefined();

    // 1. A 项目（/repo/alpha）已有会话 dsh-a1
    dsh?.observe({ sessionId: 'dsh-a1', title: 'Alpha 会话', running: false, hasTurnOutput: true });
    await flushAsync();

    // 2. 在底部切换项目到 B 项目（/repo/beta）：保留 A 项目标签，新开 B 项目空标签
    runtime.handleWebviewMessage({
      type: 'openProject',
      payload: { path: '/repo/beta', inPlace: true },
    });
    await flushAsync();

    const afterSwitchToBeta = latestTabs();
    expect(afterSwitchToBeta?.items).toHaveLength(2);
    expect(afterSwitchToBeta?.items[0]).toMatchObject({
      backendId: 'dsh',
      sessionId: 'dsh-a1',
      projectPath: '/repo/alpha',
      projectName: 'alpha',
      title: 'Alpha 会话',
    });
    expect(afterSwitchToBeta?.items[1]).toMatchObject({
      backendId: 'dsh',
      projectPath: '/repo/beta',
      projectName: 'beta',
    });
    expect(afterSwitchToBeta?.items[1]?.sessionId).toBeUndefined();
    expect(afterSwitchToBeta?.active).toBe(afterSwitchToBeta?.items[1]?.key);
    expect(latestProjects()?.currentPath).toBe('/repo/beta');

    // 3. B 项目发出首条消息绑定 dsh-b1
    dsh?.observe({ sessionId: 'dsh-b1', title: 'Beta 会话', running: false, hasTurnOutput: true });
    await flushAsync();

    const afterBetaBind = latestTabs();
    expect(afterBetaBind?.items).toHaveLength(2);
    expect(afterBetaBind?.items[1]).toMatchObject({
      sessionId: 'dsh-b1',
      projectPath: '/repo/beta',
      title: 'Beta 会话',
    });

    // 4. 点击第一个标签切回 A 项目：工作区切回 /repo/alpha 并加载 dsh-a1，B 项目标签继续保留
    const alphaKey = afterBetaBind!.items[0]!.key;
    const betaKey = afterBetaBind!.items[1]!.key;
    runtime.handleWebviewMessage({ type: 'activateTab', payload: { key: alphaKey } });
    await flushAsync();

    expect(latestProjects()?.currentPath).toBe('/repo/alpha');
    expect(dsh?.switchedSessions).toContain('dsh-a1');
    const afterBackToAlpha = latestTabs();
    expect(afterBackToAlpha?.active).toBe(alphaKey);
    expect(afterBackToAlpha?.items).toHaveLength(2);
    expect(afterBackToAlpha?.items[1]).toMatchObject({
      key: betaKey,
      sessionId: 'dsh-b1',
      projectPath: '/repo/beta',
      title: 'Beta 会话',
    });

    // 5. 新建空标签后在空标签上切到 C 项目（/repo/gamma）：就地更新该空标签，A/B 均保留
    runtime.handleWebviewMessage({ type: 'newSession', payload: {} });
    await flushAsync();
    runtime.handleWebviewMessage({
      type: 'openProject',
      payload: { path: '/repo/gamma', inPlace: true },
    });
    await flushAsync();

    const afterGamma = latestTabs();
    expect(afterGamma?.items).toHaveLength(3);
    expect(afterGamma?.items[2]).toMatchObject({
      projectPath: '/repo/gamma',
      projectName: 'gamma',
    });
    expect(afterGamma?.active).toBe(afterGamma?.items[2]?.key);
    expect(latestProjects()?.currentPath).toBe('/repo/gamma');

    // 6. 关闭当前 C 项目空标签后自动切回 B 项目并同步当前工作区为 /repo/beta
    runtime.handleWebviewMessage({ type: 'closeTab', payload: { key: afterGamma!.items[2]!.key } });
    await flushAsync();
    expect(latestTabs()?.active).toBe(betaKey);
    expect(latestProjects()?.currentPath).toBe('/repo/beta');
  });

  it('冷启动恢复跨智能体标签时不提前启动非激活智能体，点击对应标签后按需启动并加载会话', async () => {
    const env = createFakePlatform({
      initialSettings: { defaultBackend: 'claude' },
      initialWorkspaceState: {
        'harnessDeck.unifiedTabs': {
          items: [
            { backendId: 'dsh', sessionId: 'dsh-old', title: '历史 DSH 会话' },
            { backendId: 'claude', sessionId: 'claude-old', title: '历史 Claude 会话' },
          ],
          active: { backendId: 'claude', sessionId: 'claude-old' },
        },
      },
    });
    const factory = createFakeBackendFactory();
    const runtime = createHarnessHostRuntime(env.platform, { createBackend: factory.createBackend });
    runtimes.push(runtime);
    await flushAsync();

    // 启动时仅启动默认智能体 claude，不提前启动 dsh
    expect(factory.created.map((b) => b.profile.id)).toEqual(['claude']);
    const snapMsg = [...env.posted].reverse().find((m) => m.type === 'snapshot');
    expect(snapMsg?.type).toBe('snapshot');
    if (snapMsg?.type === 'snapshot') {
      expect(snapMsg.payload.tabs.items).toHaveLength(2);
      expect(snapMsg.payload.tabs.items[0]).toMatchObject({
        backendId: 'dsh',
        backendName: 'DeepSeek',
        sessionId: 'dsh-old',
        title: '历史 DSH 会话',
      });
      expect(snapMsg.payload.tabs.items[1]).toMatchObject({
        backendId: 'claude',
        backendName: 'Claude Code',
        sessionId: 'claude-old',
      });

      // 点击第一个 DeepSeek 标签：按需启动 dsh 并切换到 dsh-old
      runtime.handleWebviewMessage({
        type: 'activateTab',
        payload: { key: snapMsg.payload.tabs.items[0]!.key },
      });
      await flushAsync();
    }

    expect(factory.created.map((b) => b.profile.id)).toEqual(['claude', 'dsh']);
    expect(factory.byId.get('dsh')?.[0]?.switchedSessions).toContain('dsh-old');
  });

  it('非 Claude 底层请求订阅额度时只回复 unavailable，不查询本机凭据', async () => {
    const env = createFakePlatform({ initialSettings: { defaultBackend: 'dsh' } });
    const factory = createFakeBackendFactory();
    const runtime = createHarnessHostRuntime(env.platform, { createBackend: factory.createBackend });
    runtimes.push(runtime);
    await flushAsync();

    env.posted.length = 0;
    runtime.handleWebviewMessage({ type: 'fetchQuota', payload: { requestId: 11 } });
    await flushAsync();

    const reply = env.posted.find((m) => m.type === 'quotaFetched');
    expect(reply).toMatchObject({ type: 'quotaFetched', payload: { requestId: 11 } });
    if (reply?.type === 'quotaFetched') {
      expect(reply.payload.quota).toBeUndefined();
      expect(reply.payload.error).toBeTruthy();
    }
  });

  it('Antigravity 后端没有本机 token 时不发请求，回复 unavailable', async () => {
    const home = await emptyTempHome();
    vi.stubEnv('HOME', home);
    const env = createFakePlatform({ initialSettings: { defaultBackend: 'antigravity' } });
    const factory = createFakeBackendFactory();
    const runtime = createHarnessHostRuntime(env.platform, { createBackend: factory.createBackend });
    runtimes.push(runtime);
    await flushAsync();

    env.posted.length = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    runtime.handleWebviewMessage({ type: 'fetchQuota', payload: { requestId: 21 } });
    await flushAsync();

    const reply = env.posted.find((m) => m.type === 'quotaFetched');
    expect(reply).toMatchObject({ type: 'quotaFetched', payload: { requestId: 21 } });
    if (reply?.type === 'quotaFetched') {
      expect(reply.payload.quota).toBeUndefined();
      expect(reply.payload.error).toBeTruthy();
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    await rm(home, { recursive: true, force: true });
  });

  it('CodeBuddy 绑定第三方服务商时不读本机 Cookie，回复 unavailable', async () => {
    const home = await emptyTempHome();
    vi.stubEnv('HOME', home);
    vi.stubEnv('CODEBUDDY_COOKIE', 'session=should-not-be-used');
    const env = createFakePlatform({
      initialSettings: {
        defaultBackend: 'codebuddy',
        providers: [
          {
            name: '智谱 GLM',
            anthropicUrl: 'https://open.bigmodel.cn/api/anthropic',
            boundBackendIds: ['codebuddy'],
          },
        ],
      },
    });
    const factory = createFakeBackendFactory();
    const runtime = createHarnessHostRuntime(env.platform, { createBackend: factory.createBackend });
    runtimes.push(runtime);
    await flushAsync();

    env.posted.length = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    runtime.handleWebviewMessage({ type: 'fetchQuota', payload: { requestId: 22 } });
    await flushAsync();

    const reply = env.posted.find((m) => m.type === 'quotaFetched');
    expect(reply).toMatchObject({ type: 'quotaFetched', payload: { requestId: 22 } });
    if (reply?.type === 'quotaFetched') {
      expect(reply.payload.quota).toBeUndefined();
      expect(reply.payload.error).toBeTruthy();
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    await rm(home, { recursive: true, force: true });
  });

  it('非默认后端切换官方账号导致旧进程停止期间，fetchQuota 等待槽位切换后通过官方 CLI 查询目标账号额度且不直连 HTTP', async () => {
    clearAntigravityQuotaCache();
    const home = await emptyTempHome();
    vi.stubEnv('HOME', home);
    const fakeBinDir = join(home, 'bin');
    await mkdir(fakeBinDir, { recursive: true });
    const fakeAgy = join(fakeBinDir, process.platform === 'win32' ? 'agy.cmd' : 'agy');
    await writeFile(fakeAgy, '#!/bin/sh\necho "{}"\n', { mode: 0o755 });
    vi.stubEnv('PATH', `${fakeBinDir}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH ?? ''}`);

    const futureExpiry = new Date(Date.now() + 3600_000).toISOString();
    const tokenA = JSON.stringify({
      email: 'a@gmail.com',
      token: { access_token: 'token-a', refresh_token: 'refresh-a', expiry: futureExpiry },
    });
    const tokenB = JSON.stringify({
      email: 'b@gmail.com',
      token: { access_token: 'token-b', refresh_token: 'refresh-b', expiry: futureExpiry },
    });
    await mkdir(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
    await writeFile(antigravityPrimaryTokenPath({ HOME: home }), tokenA, 'utf8');

    const env = createFakePlatform({
      initialSettings: {
        defaultBackend: 'dsh',
        accounts: [{ id: 'agy-b', backendId: 'antigravity', label: 'b@gmail.com', createdAt: 1 }],
        backendChannels: { antigravity: { mode: 'official', accountId: systemAccountId('antigravity') } },
      },
    });
    await env.platform.secrets.store(accountSlotSecretKey(systemAccountId('antigravity')), tokenA);
    await env.platform.secrets.store(accountSlotSecretKey('agy-b'), tokenB);

    let releaseStop: (() => void) | undefined;
    let gatedFirstStop = false;
    let cliCalls = 0;
    const baseFactory = createFakeBackendFactory();
    const runtime = createHarnessHostRuntime(env.platform, {
      createBackend: (profile, host) => {
        const running = baseFactory.createBackend(profile, host);
        if (profile.id === 'antigravity' && !gatedFirstStop) {
          gatedFirstStop = true;
          const origStop = running.stop;
          return {
            ...running,
            stop: async () => {
              await new Promise<void>((resolve) => {
                releaseStop = resolve;
              });
              await origStop();
            },
          };
        }
        return running;
      },
      runAntigravityUsageCli: async ({ env: cliEnv }) => {
        cliCalls += 1;
        const diskToken = await readFile(antigravityPrimaryTokenPath(cliEnv), 'utf8').catch(() => '');
        const fraction = diskToken.includes('token-b') ? 0.77 : 0.11;
        return JSON.stringify({
          status: 'SUCCESS',
          command: {
            name: 'usage',
            data: {
              groups: [
                {
                  name: 'Gemini Models',
                  buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: fraction }],
                },
              ],
            },
          },
        });
      },
    });
    runtimes.push(runtime);
    await flushAsync();

    // 切到非默认后端 antigravity
    runtime.handleWebviewMessage({ type: 'selectBackend', payload: { id: 'antigravity' } });
    await flushAsync();

    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    env.posted.length = 0;
    // 切换到 agy-b：旧 antigravity 进程 stop() 尚未结束，active 暂时为 undefined
    runtime.handleWebviewMessage({
      type: 'setBackendChannel',
      payload: { backendId: 'antigravity', mode: 'official', accountId: 'agy-b' },
    });
    await flushAsync();
    expect(releaseStop).toBeDefined();

    // 模拟 Webview 在收到 pushAccounts 后立即发出的 fetchQuota
    runtime.handleWebviewMessage({ type: 'fetchQuota', payload: { requestId: 99 } });
    await flushAsync();

    releaseStop?.();

    const reply = await vi.waitFor(() => {
      const found = env.posted.find((m) => m.type === 'quotaFetched' && m.payload.requestId === 99);
      expect(found).toBeTruthy();
      return found!;
    });
    if (reply.type === 'quotaFetched') {
      expect(reply.payload.quota?.windows[0]?.remainingPercent).toBe(77);
    }
    expect(cliCalls).toBe(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    clearAntigravityQuotaCache();
    await rm(home, { recursive: true, force: true });
  });

  it('侧边栏与工作台面板分别注册 IDE 客户端后，quotaFetched 仅单播给发起方不互相覆盖', async () => {
    const env = createFakePlatform({ initialSettings: { defaultBackend: 'dsh' } });
    const factory = createFakeBackendFactory();
    const runtime = createHarnessHostRuntime(env.platform, { createBackend: factory.createBackend });
    runtimes.push(runtime);
    await flushAsync();

    const panelPosted: HostToWebview[] = [];
    const unregisterPanel = runtime.registerIdeClient?.('ide-panel', (msg) => panelPosted.push(msg));
    expect(unregisterPanel).toBeDefined();

    env.posted.length = 0;
    panelPosted.length = 0;

    runtime.handleWebviewMessage({ type: 'fetchQuota', payload: { requestId: 5 } }, 'ide');
    runtime.handleWebviewMessage({ type: 'fetchQuota', payload: { requestId: 2 } }, 'ide-panel');
    await flushAsync();

    const sidebarQuotas = env.posted.filter((m) => m.type === 'quotaFetched');
    const panelQuotas = panelPosted.filter((m) => m.type === 'quotaFetched');
    expect(sidebarQuotas).toHaveLength(1);
    expect(sidebarQuotas[0]?.type === 'quotaFetched' ? sidebarQuotas[0].payload.requestId : -1).toBe(5);
    expect(panelQuotas).toHaveLength(1);
    expect(panelQuotas[0]?.type === 'quotaFetched' ? panelQuotas[0].payload.requestId : -1).toBe(2);

    unregisterPanel?.();
  });

  it('L1 隔离下系统默认账号槽位过期且本机 ~/.gemini 凭据有效时通过官方 CLI 自动自愈并回写槽位（即使同邮箱也存在于 L1 自定义账号）', async () => {
    clearAntigravityQuotaCache();
    const home = await emptyTempHome();
    vi.stubEnv('HOME', home);
    const fakeBinDir = join(home, 'bin');
    await mkdir(fakeBinDir, { recursive: true });
    const fakeAgy = join(fakeBinDir, process.platform === 'win32' ? 'agy.cmd' : 'agy');
    await writeFile(fakeAgy, '#!/bin/sh\necho "{}"\n', { mode: 0o755 });
    vi.stubEnv('PATH', `${fakeBinDir}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH ?? ''}`);

    const pastExpiry = new Date(Date.now() - 3600_000).toISOString();
    const futureExpiry = new Date(Date.now() + 3600_000).toISOString();
    const staleSysToken = JSON.stringify({
      id_token_email: 'old-sys@gmail.com',
      token: { access_token: 'stale-sys-access', refresh_token: 'stale-sys-refresh', expiry: pastExpiry },
    });
    const freshDiskSysToken = JSON.stringify({
      id_token_email: 'new-sys@gmail.com',
      token: { access_token: 'fresh-disk-sys-access', refresh_token: 'new-sys-refresh', expiry: futureExpiry },
    });
    const customAccountToken = JSON.stringify({
      id_token_email: 'custom@gmail.com',
      token: { access_token: 'custom-access', refresh_token: 'custom-refresh', expiry: futureExpiry },
    });

    await mkdir(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
    await writeFile(antigravityPrimaryTokenPath({ HOME: home }), freshDiskSysToken, 'utf8');

    const env = createFakePlatform({
      initialSettings: {
        defaultBackend: 'antigravity',
        accounts: [{ id: 'agy-custom', backendId: 'antigravity', label: 'custom@gmail.com', createdAt: 1 }],
        backendChannels: { antigravity: { mode: 'official', accountId: systemAccountId('antigravity') } },
      },
    });
    await env.platform.secrets.store(accountSlotSecretKey(systemAccountId('antigravity')), staleSysToken);
    await env.platform.secrets.store(accountSlotSecretKey('agy-custom'), customAccountToken);

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    let cliCalls = 0;

    const factory = createFakeBackendFactory();
    const runtime = createHarnessHostRuntime(env.platform, {
      createBackend: factory.createBackend,
      runAntigravityUsageCli: async () => {
        cliCalls += 1;
        return JSON.stringify({
          status: 'SUCCESS',
          command: {
            name: 'usage',
            data: {
              groups: [
                {
                  name: 'Gemini Models',
                  buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: 0.91 }],
                },
              ],
            },
          },
        });
      },
    });
    runtimes.push(runtime);
    await flushAsync();

    // 1. 磁盘主凭据有效且不属于任何自定义账号：通过官方 CLI 自动自愈查询并回写系统默认槽位
    env.posted.length = 0;
    runtime.handleWebviewMessage({ type: 'fetchQuota', payload: { requestId: 101 } });
    await flushAsync();

    const recovered = env.posted.find((m) => m.type === 'quotaFetched' && m.payload.requestId === 101);
    expect(recovered).toBeTruthy();
    if (recovered?.type === 'quotaFetched') {
      expect(recovered.payload.quota?.windows[0]?.remainingPercent).toBe(91);
    }
    expect(cliCalls).toBe(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await env.platform.secrets.get(accountSlotSecretKey(systemAccountId('antigravity')))).toBe(freshDiskSysToken);

    // 2. L1 目录隔离后自定义账号有独立 .gemini 目录；若系统槽位过期且用户本机 ~/.gemini 登录了与自定义账号同邮箱的有效凭据，
    //    `system:antigravity` 仍以 `~/.gemini` 为准正常调用官方 CLI 查询并自愈槽位，不再误判 cli-unavailable
    clearAntigravityQuotaCache();
    await env.platform.secrets.store(accountSlotSecretKey(systemAccountId('antigravity')), staleSysToken);
    await writeFile(antigravityPrimaryTokenPath({ HOME: home }), customAccountToken, 'utf8');
    env.posted.length = 0;
    runtime.handleWebviewMessage({ type: 'fetchQuota', payload: { requestId: 102, force: true } });
    await flushAsync();

    const healed = env.posted.find((m) => m.type === 'quotaFetched' && m.payload.requestId === 102);
    expect(healed).toBeTruthy();
    if (healed?.type === 'quotaFetched') {
      expect(healed.payload.quota?.windows[0]?.remainingPercent).toBe(91);
      expect(healed.payload.error).toBeUndefined();
    }
    expect(cliCalls).toBe(2);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await env.platform.secrets.get(accountSlotSecretKey(systemAccountId('antigravity')))).toBe(customAccountToken);

    clearAntigravityQuotaCache();
    await rm(home, { recursive: true, force: true });
  });

  it('Antigravity 凭据位于系统 Keyring（无磁盘 token 文件）时通过官方 CLI 查到额度，并同步认证态不被后续仅磁盘巡检覆盖', async () => {
    clearAntigravityQuotaCache();
    const home = await emptyTempHome();
    vi.stubEnv('HOME', home);
    await mkdir(join(home, '.gemini', 'antigravity-cli'), { recursive: true });

    const env = createFakePlatform({
      initialSettings: {
        defaultBackend: 'antigravity',
        backendChannels: { antigravity: { mode: 'official', accountId: systemAccountId('antigravity') } },
      },
    });

    let cliCalls = 0;
    const cliStdout = JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.75, reset_time: '2026-12-02T07:15:22Z' },
                { id: 'gemini-5h', window: '5h', remaining_fraction: 0.01, reset_time: '2026-11-25T12:15:22Z' },
              ],
            },
          ],
        },
      },
    });

    const factory = createFakeBackendFactory();
    const runtime = createHarnessHostRuntime(env.platform, {
      createBackend: factory.createBackend,
      runAntigravityUsageCli: async () => {
        cliCalls += 1;
        return cliStdout;
      },
    });
    runtimes.push(runtime);
    await flushAsync();

    // 预置一个假的缓存可执行路径以覆盖 CI/无 agy 机器
    env.posted.length = 0;
    runtime.handleWebviewMessage({ type: 'refreshAccounts', payload: { backendId: 'antigravity', includeQuota: false } });
    await flushAsync();

    // 即使本机磁盘无 token 文件导致首次巡检为 unauthenticated，若 CLI 路径存在，fetchQuota 仍能查出实时额度并升级为 authenticated
    const fakeBinDir = join(home, 'bin');
    await mkdir(fakeBinDir, { recursive: true });
    const fakeAgy = join(fakeBinDir, process.platform === 'win32' ? 'agy.cmd' : 'agy');
    await writeFile(fakeAgy, '#!/bin/sh\necho "{}"\n', { mode: 0o755 });
    vi.stubEnv('PATH', `${fakeBinDir}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH ?? ''}`);

    env.posted.length = 0;
    runtime.handleWebviewMessage({ type: 'fetchQuota', payload: { requestId: 201 } });
    await flushAsync();

    const fetched = env.posted.find((m) => m.type === 'quotaFetched' && m.payload.requestId === 201);
    expect(fetched).toBeTruthy();
    if (fetched?.type === 'quotaFetched') {
      expect(fetched.payload.quota?.windows.map((w) => [w.kind, w.remainingPercent])).toEqual([
        ['weekly', 75],
        ['session', 1],
      ]);
    }
    expect(cliCalls).toBe(1);

    const accountsMsg = [...env.posted].reverse().find((m) => m.type === 'accounts');
    expect(accountsMsg?.type).toBe('accounts');
    if (accountsMsg?.type === 'accounts') {
      const sysAcc = accountsMsg.payload.items.find((a) => a.id === systemAccountId('antigravity'));
      expect(sysAcc?.status).toBe('authenticated');
      expect(sysAcc?.quota?.windows).toHaveLength(2);
    }

    // 后续仅检查磁盘的 refreshAccounts(includeQuota=false) 不得把已认证的 Keyring 账号降级回 unauthenticated
    env.posted.length = 0;
    runtime.handleWebviewMessage({ type: 'refreshAccounts', payload: { backendId: 'antigravity', includeQuota: false } });
    await flushAsync();
    const afterDiskInspect = [...env.posted].reverse().find((m) => m.type === 'accounts');
    if (afterDiskInspect?.type === 'accounts') {
      const sysAcc = afterDiskInspect.payload.items.find((a) => a.id === systemAccountId('antigravity'));
      expect(sysAcc?.status).toBe('authenticated');
      expect(sysAcc?.quota?.windows).toHaveLength(2);
    }

    clearAntigravityQuotaCache();
    await rm(home, { recursive: true, force: true });
  });

  it('关闭 quota.enabled 开关时彻底跳过 fetchQuota 与 refreshAccounts 的用量探测（不发 HTTP 也不调 CLI）', async () => {
    clearAntigravityQuotaCache();
    const home = await emptyTempHome();
    vi.stubEnv('HOME', home);
    const fakeBinDir = join(home, 'bin');
    await mkdir(fakeBinDir, { recursive: true });
    const fakeAgy = join(fakeBinDir, process.platform === 'win32' ? 'agy.cmd' : 'agy');
    await writeFile(fakeAgy, '#!/bin/sh\necho "{}"\n', { mode: 0o755 });
    vi.stubEnv('PATH', `${fakeBinDir}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH ?? ''}`);

    const futureExpiry = new Date(Date.now() + 3600_000).toISOString();
    const validToken = JSON.stringify({
      id_token_email: 'user@gmail.com',
      token: { access_token: 'valid-access', refresh_token: 'valid-refresh', expiry: futureExpiry },
    });
    await mkdir(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
    await writeFile(antigravityPrimaryTokenPath({ HOME: home }), validToken, 'utf8');

    const env = createFakePlatform({
      initialSettings: {
        defaultBackend: 'antigravity',
        'quota.enabled': false,
        backendChannels: { antigravity: { mode: 'official', accountId: systemAccountId('antigravity') } },
      },
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    let cliCalls = 0;

    const factory = createFakeBackendFactory();
    const runtime = createHarnessHostRuntime(env.platform, {
      createBackend: factory.createBackend,
      runAntigravityUsageCli: async () => {
        cliCalls += 1;
        return JSON.stringify({
          status: 'SUCCESS',
          command: {
            name: 'usage',
            data: {
              groups: [{ name: 'Gemini Models', buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: 0.64 }] }],
            },
          },
        });
      },
    });
    runtimes.push(runtime);
    await flushAsync();

    // 1. fetchQuota 直接返回 unavailable，不发 HTTP 也不调 CLI
    env.posted.length = 0;
    runtime.handleWebviewMessage({ type: 'fetchQuota', payload: { requestId: 301, force: true } });
    await flushAsync();

    const reply = env.posted.find((m) => m.type === 'quotaFetched' && m.payload.requestId === 301);
    expect(reply).toBeTruthy();
    if (reply?.type === 'quotaFetched') {
      expect(reply.payload.quota).toBeUndefined();
      expect(reply.payload.error).toBeTruthy();
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(cliCalls).toBe(0);

    // 2. refreshAccounts(includeQuota: true) 同样被强制降级为不探测额度
    env.posted.length = 0;
    runtime.handleWebviewMessage({ type: 'refreshAccounts', payload: { backendId: 'antigravity', includeQuota: true } });
    await flushAsync();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(cliCalls).toBe(0);

    // 3. 通过 setPreferences 重新开启后通过官方 CLI 正常拉取（仍不发 HTTP）；再次关闭则清除 accounts 里的 quota 广播
    runtime.handleWebviewMessage({ type: 'setPreferences', payload: { fetchQuota: true } });
    await flushAsync();
    env.posted.length = 0;
    runtime.handleWebviewMessage({ type: 'fetchQuota', payload: { requestId: 302 } });
    await flushAsync();
    const enabledReply = env.posted.find((m) => m.type === 'quotaFetched' && m.payload.requestId === 302);
    expect(enabledReply?.type).toBe('quotaFetched');
    if (enabledReply?.type === 'quotaFetched') {
      expect(enabledReply.payload.quota?.windows[0]?.remainingPercent).toBe(64);
    }
    expect(cliCalls).toBe(1);
    expect(fetchSpy).not.toHaveBeenCalled();

    env.posted.length = 0;
    runtime.handleWebviewMessage({ type: 'setPreferences', payload: { fetchQuota: false } });
    await flushAsync();
    const afterOff = [...env.posted].reverse().find((m) => m.type === 'accounts');
    expect(afterOff?.type).toBe('accounts');
    if (afterOff?.type === 'accounts') {
      const sysAcc = afterOff.payload.items.find((a) => a.id === systemAccountId('antigravity'));
      expect(sysAcc?.quota).toBeUndefined();
    }

    clearAntigravityQuotaCache();
    await rm(home, { recursive: true, force: true });
  });

  it('默认应用 7 天会话过期策略过滤 sessions 与 sessionGroups，并在设置修改后实时更新与恢复', async () => {
    const DAY = 86_400_000;
    const now = Date.now();
    const env = createFakePlatform();
    const factory = createFakeBackendFactory();

    const runtime = createHarnessHostRuntime(env.platform, {
      createBackend: factory.createBackend,
    });
    runtimes.push(runtime);
    await flushAsync();

    const activeInst = factory.created[0]!;
    env.posted.length = 0;
    activeInst.emitSnapshot({
      sessions: [
        { id: 'sess-recent', title: '近期会话', updatedAt: now - 2 * DAY, running: false },
        { id: 'sess-expired', title: '12天前会话', updatedAt: now - 12 * DAY, running: false },
        { id: 'sess-active-old', title: '12天前但正在查看', updatedAt: now - 12 * DAY, running: false },
      ],
      session: {
        id: 'sess-active-old',
        title: '12天前但正在查看',
        running: false,
        hasOlder: false,
        loadingOlder: false,
        sync: 'idle',
      },
    });
    activeInst.postDirect({ type: 'snapshot', payload: activeInst.backend.controller.snapshot() });
    await flushAsync();

    // 1. 首次快照：默认 sessionExpirationDays=7，sess-expired 被过滤，近期和正在查看的保留
    const initSnap = [...env.posted].reverse().find((m) => m.type === 'snapshot');
    expect(initSnap?.type).toBe('snapshot');
    if (initSnap?.type === 'snapshot') {
      expect(initSnap.payload.preferences?.sessionExpirationDays).toBe(7);
      expect(initSnap.payload.sessions.map((s) => s.id)).toEqual(['sess-recent', 'sess-active-old']);
      const groupIds = (initSnap.payload.workbench?.sessionGroups ?? []).flatMap((g) => g.sessions.map((s) => s.id));
      expect(groupIds).toContain('sess-recent');
      expect(groupIds).toContain('sess-active-old');
      expect(groupIds).not.toContain('sess-expired');
    }

    // 2. 通过 setPreferences 设为 30 天：立刻推送更新后的 preferences、sessions 与 workbench（恢复展示 sess-expired）
    env.posted.length = 0;
    runtime.handleWebviewMessage({ type: 'setPreferences', payload: { sessionExpirationDays: 30 } });
    await flushAsync();

    expect(env.settings.get<number>('sessions.expirationDays', 7)).toBe(30);
    const prefsMsg = [...env.posted].reverse().find((m) => m.type === 'preferences');
    expect(prefsMsg?.type === 'preferences' && prefsMsg.payload.sessionExpirationDays).toBe(30);

    const sessionsMsg = [...env.posted].reverse().find((m) => m.type === 'sessions');
    expect(sessionsMsg?.type).toBe('sessions');
    if (sessionsMsg?.type === 'sessions') {
      expect(sessionsMsg.payload.map((s) => s.id)).toEqual(['sess-recent', 'sess-expired', 'sess-active-old']);
    }
    const wbMsg = [...env.posted].reverse().find((m) => m.type === 'workbench');
    expect(wbMsg?.type).toBe('workbench');
    if (wbMsg?.type === 'workbench') {
      const groupIds = wbMsg.payload.sessionGroups.flatMap((g) => g.sessions.map((s) => s.id));
      expect(groupIds).toContain('sess-expired');
    }

    // 3. 改回默认 7 天：设置恢复默认（undefined）且 sess-expired 再次从列表隐藏
    env.posted.length = 0;
    runtime.handleWebviewMessage({ type: 'setPreferences', payload: { sessionExpirationDays: 7 } });
    await flushAsync();

    expect(env.settings.get<number>('sessions.expirationDays', 7)).toBe(7);
    const sessionsAfterReset = [...env.posted].reverse().find((m) => m.type === 'sessions');
    expect(sessionsAfterReset?.type).toBe('sessions');
    if (sessionsAfterReset?.type === 'sessions') {
      expect(sessionsAfterReset.payload.map((s) => s.id)).toEqual(['sess-recent', 'sess-active-old']);
    }

    // 4. 增量 sessions 消息同样应用过期过滤
    env.posted.length = 0;
    activeInst.postDirect({
      type: 'sessions',
      payload: [
        { id: 'sess-recent', title: '近期会话', updatedAt: now - 2 * DAY, running: false },
        { id: 'sess-expired', title: '12天前会话', updatedAt: now - 12 * DAY, running: false },
      ],
    });
    await flushAsync();
    const filteredPush = [...env.posted].reverse().find((m) => m.type === 'sessions');
    expect(filteredPush?.type).toBe('sessions');
    if (filteredPush?.type === 'sessions') {
      expect(filteredPush.payload.map((s) => s.id)).toEqual(['sess-recent']);
    }
  });

  it('移动端远程 operate 客户端支持就地切换宿主机任意项目且不拉起桌面新窗口', async () => {
    const openWindowCalls: string[] = [];
    const env = createFakePlatform({
      initialGlobalState: {
        'harnessDeck.recentProjects': [
          { path: '/repo/alpha', name: 'alpha', lastOpenedAt: 200 },
          { path: '/repo/beta', name: 'beta', lastOpenedAt: 100 },
        ],
      },
    });
    env.platform.openProjectWindow = async (path: string) => {
      openWindowCalls.push(path);
    };
    const factory = createFakeBackendFactory();

    const runtime = createHarnessHostRuntime(env.platform, {
      createBackend: factory.createBackend,
      remoteBindHost: '127.0.0.1',
      remotePort: 0,
    });
    runtimes.push(runtime);
    await flushAsync();

    // 开启远程桥接并签发 operate 一次性配对码
    const paired = await runtime.generateRemotePairing!({ routeKind: 'lan', scope: 'operate' });
    expect(paired.running).toBe(true);
    expect(paired.port).toBeTruthy();
    const pairCode = new URLSearchParams((paired.pairing?.url.split('#')[1] ?? '')).get('code') ?? undefined;
    expect(pairCode).toBeTruthy();

    // 换取设备 Cookie 并建立移动端 WebSocket
    const pairRes = await fetch(`http://127.0.0.1:${paired.port}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: pairCode, deviceName: 'Test Phone' }),
    });
    expect(pairRes.status).toBe(200);
    const cookie = pairRes.headers.get('set-cookie')?.split(';')[0] ?? '';
    expect(cookie).toContain('hd_device_session=');

    const wsMessages: HostToWebview[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${paired.port}/ws`, {
      headers: { Cookie: cookie, Origin: `http://127.0.0.1:${paired.port}` },
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    ws.on('message', (data) => {
      wsMessages.push(JSON.parse(String(data)) as HostToWebview);
    });

    try {
      // 1. 切换到已知最近项目 /repo/beta（即使未显式传 inPlace，移动端也强制就地切换）
      ws.send(JSON.stringify({ type: 'openProject', payload: { path: '/repo/beta' } }));
      await flushAsync(80);

      expect(openWindowCalls).toEqual([]);
      const switchedProjects = [...wsMessages].reverse().find((m) => m.type === 'projects');
      expect(switchedProjects?.type).toBe('projects');
      if (switchedProjects?.type === 'projects') {
        expect(switchedProjects.payload.currentPath).toBe('/repo/beta');
      }

      // 2. 移动端 operate 也允许切换到宿主机其他路径（同样强制就地切换，不拉起桌面新窗口）
      wsMessages.length = 0;
      ws.send(JSON.stringify({ type: 'openProject', payload: { path: '/repo/gamma', inPlace: true } }));
      await flushAsync(80);

      expect(openWindowCalls).toEqual([]);
      const switchedGamma = [...wsMessages].reverse().find((m) => m.type === 'projects');
      expect(switchedGamma?.type).toBe('projects');
      if (switchedGamma?.type === 'projects') {
        expect(switchedGamma.payload.currentPath).toBe('/repo/gamma');
      }
    } finally {
      ws.close();
    }
  });

  it('在项目 A 会话运行中新建会话并切换项目 B 时，项目 A 标签在顶部标签栏持续保持 running 状态而不被中断', async () => {
    const env = createFakePlatform({
      initialGlobalState: {
        'harnessDeck.recentProjects': [
          { path: '/repo/alpha', name: 'alpha', lastOpenedAt: 200 },
          { path: '/repo/beta', name: 'beta', lastOpenedAt: 100 },
        ],
      },
    });
    const factory = createFakeBackendFactory();
    const runtime = createHarnessHostRuntime(env.platform, {
      createBackend: factory.createBackend,
    });
    runtimes.push(runtime);
    await flushAsync();

    const inst = factory.created[0]!;
    // 覆写 allWorkspaceSessions 模拟多项目后台运行中会话
    inst.backend.controller.allWorkspaceSessions = () => [
      {
        id: 'sess-alpha-run',
        title: 'Alpha 运行中任务',
        cwd: '/repo/alpha',
        updatedAt: Date.now(),
        running: true,
      },
    ];
    inst.observe({ sessionId: 'sess-alpha-run', title: 'Alpha 运行中任务', running: true });
    await flushAsync();

    // 新建空会话标签并切换到项目 beta
    runtime.handleWebviewMessage({ type: 'newSession', payload: {} });
    await flushAsync();
    env.posted.length = 0;
    runtime.handleWebviewMessage({ type: 'openProject', payload: { path: '/repo/beta', inPlace: true } });
    await flushAsync();

    const tabsPush = [...env.posted].reverse().find((m) => m.type === 'tabs');
    expect(tabsPush?.type).toBe('tabs');
    if (tabsPush?.type === 'tabs') {
      const alphaTab = tabsPush.payload.items.find((t) => t.sessionId === 'sess-alpha-run');
      const activeTab = tabsPush.payload.items.find((t) => t.key === tabsPush.payload.active);
      expect(alphaTab?.projectPath).toBe('/repo/alpha');
      expect(alphaTab?.running).toBe(true);
      expect(activeTab?.sessionId).toBeUndefined();
      expect(activeTab?.projectPath).toBe('/repo/beta');
    }
  });

  it('在对话输入框切换账号（scope=session）后退出重进，默认选中上次使用的账号且不影响已提交的历史会话', async () => {
    const env = createFakePlatform({
      initialSettings: {
        defaultBackend: 'claude',
        accounts: [{ id: 'claude-acc-2', backendId: 'claude', label: '账号 2', createdAt: 2 }],
        backendChannels: { claude: { mode: 'official', accountId: systemAccountId('claude') } },
      },
    });
    const factory1 = createFakeBackendFactory();
    const runtime1 = createHarnessHostRuntime(env.platform, { createBackend: factory1.createBackend });
    runtimes.push(runtime1);
    await flushAsync();

    // 历史会话 sess-1 在账号 1 下提交
    const inst1 = factory1.created[0]!;
    inst1.observe({ sessionId: 'sess-1', title: '旧会话', running: false });
    await flushAsync();

    // 新建空标签并在输入框切换到账号 2（scope: 'session'）
    runtime1.handleWebviewMessage({ type: 'newSession', payload: {} });
    await flushAsync();
    const blankTabsMsg = [...env.posted].reverse().find((m) => m.type === 'tabs');
    const blankTabKey = blankTabsMsg?.type === 'tabs' ? blankTabsMsg.payload.active : undefined;
    expect(blankTabKey).toBeTruthy();

    runtime1.handleWebviewMessage({
      type: 'setBackendChannel',
      payload: {
        backendId: 'claude',
        mode: 'official',
        accountId: 'claude-acc-2',
        scope: 'session',
        ...(blankTabKey ? { tabKey: blankTabKey } : {}),
      },
    });
    await flushAsync();

    // 退出并重新进入宿主运行时
    await runtime1.dispose();
    env.posted.length = 0;

    const factory2 = createFakeBackendFactory();
    const runtime2 = createHarnessHostRuntime(env.platform, { createBackend: factory2.createBackend });
    runtimes.push(runtime2);
    await flushAsync();
    runtime2.handleWebviewMessage({ type: 'ready', payload: {} });
    await flushAsync();

    const snap = [...env.posted].reverse().find((m) => m.type === 'snapshot');
    expect(snap?.type).toBe('snapshot');
    if (snap?.type === 'snapshot') {
      expect(snap.payload.session.channel).toEqual({ mode: 'official', accountId: 'claude-acc-2' });
      expect(snap.payload.backends.items.find((b) => b.id === 'claude')?.activeChannel).toEqual({
        mode: 'official',
        accountId: 'claude-acc-2',
      });
    }
    const accountsMsg = [...env.posted].reverse().find((m) => m.type === 'accounts');
    expect(accountsMsg?.type).toBe('accounts');
    if (accountsMsg?.type === 'accounts') {
      expect(accountsMsg.payload.channels.claude).toEqual({ mode: 'official', accountId: 'claude-acc-2' });
    }

    // 切回历史会话 sess-1 仍保留其独立绑定的账号 1
    const inst2 = factory2.created[0]!;
    env.posted.length = 0;
    runtime2.handleWebviewMessage({ type: 'switchSession', payload: { sessionId: 'sess-1' } });
    await flushAsync();
    inst2.postDirect({
      type: 'session',
      payload: { id: 'sess-1', title: '旧会话', running: false, hasOlder: false, loadingOlder: false, sync: 'idle' },
    });
    await flushAsync();
    const oldSessionPush = [...env.posted].reverse().find((m) => m.type === 'session');
    expect(oldSessionPush?.type).toBe('session');
    if (oldSessionPush?.type === 'session') {
      expect(oldSessionPush.payload.channel).toEqual({ mode: 'official', accountId: systemAccountId('claude') });
    }

    // 再新建空会话时依然默认选中上次使用的账号 2
    env.posted.length = 0;
    runtime2.handleWebviewMessage({ type: 'newSession', payload: {} });
    await flushAsync();
    inst2.postDirect({
      type: 'session',
      payload: { title: '新会话', running: false, hasOlder: false, loadingOlder: false, sync: 'idle' },
    });
    await flushAsync();
    const newSessionPush = [...env.posted].reverse().find((m) => m.type === 'session');
    expect(newSessionPush?.type).toBe('session');
    if (newSessionPush?.type === 'session') {
      expect(newSessionPush.payload.channel).toEqual({ mode: 'official', accountId: 'claude-acc-2' });
    }
  });

  it('在设置页切换账号后，当前空闲活动会话立即生效且退出重进后依然保持选中该账号', async () => {
    const env = createFakePlatform({
      initialSettings: {
        defaultBackend: 'claude',
        accounts: [{ id: 'claude-acc-2', backendId: 'claude', label: '账号 2', createdAt: 2 }],
        backendChannels: { claude: { mode: 'official', accountId: systemAccountId('claude') } },
      },
    });
    const factory1 = createFakeBackendFactory();
    const runtime1 = createHarnessHostRuntime(env.platform, { createBackend: factory1.createBackend });
    runtimes.push(runtime1);
    await flushAsync();

    // 当前活动会话 sess-active 最初在账号 1 下自动固化了会话绑定
    const inst1 = factory1.created[0]!;
    inst1.observe({ sessionId: 'sess-active', title: '活动会话', running: false });
    await flushAsync();

    // 用户到设置页点击使用账号 2（全局 setBackendChannel，不带 scope）
    env.posted.length = 0;
    runtime1.handleWebviewMessage({
      type: 'setBackendChannel',
      payload: { backendId: 'claude', mode: 'official', accountId: 'claude-acc-2' },
    });
    await flushAsync();

    const liveSessionPush = [...env.posted].reverse().find((m) => m.type === 'session');
    expect(liveSessionPush?.type).toBe('session');
    if (liveSessionPush?.type === 'session') {
      expect(liveSessionPush.payload.channel).toEqual({ mode: 'official', accountId: 'claude-acc-2' });
    }

    // 退出并重新进入：恢复该活动会话时依然保持账号 2
    await runtime1.dispose();
    env.posted.length = 0;

    const factory2 = createFakeBackendFactory();
    const runtime2 = createHarnessHostRuntime(env.platform, { createBackend: factory2.createBackend });
    runtimes.push(runtime2);
    await flushAsync();
    runtime2.handleWebviewMessage({ type: 'ready', payload: {} });
    await flushAsync();

    const snap = [...env.posted].reverse().find((m) => m.type === 'snapshot');
    expect(snap?.type).toBe('snapshot');
    if (snap?.type === 'snapshot') {
      expect(snap.payload.session.channel).toEqual({ mode: 'official', accountId: 'claude-acc-2' });
    }
    const accountsMsg = [...env.posted].reverse().find((m) => m.type === 'accounts');
    expect(accountsMsg?.type).toBe('accounts');
    if (accountsMsg?.type === 'accounts') {
      expect(accountsMsg.payload.channels.claude).toEqual({ mode: 'official', accountId: 'claude-acc-2' });
    }
  });

  it('pickFiles 与 pickTaskFiles 按 kind 分别打开仅文件或仅文件夹对话框，避免 Windows/Linux 退化为仅选目录', async () => {
    const dialogCalls: Array<{
      readonly canSelectFiles: boolean;
      readonly canSelectFolders: boolean;
      readonly canSelectMany: boolean;
      readonly title: string;
    }> = [];
    const env = createFakePlatform();
    const platformWithSpy: HostPlatform = {
      ...env.platform,
      pickOpenDialog: async (options) => {
        dialogCalls.push({
          canSelectFiles: options.canSelectFiles,
          canSelectFolders: options.canSelectFolders,
          canSelectMany: options.canSelectMany,
          title: options.title,
        });
        return options.canSelectFolders ? ['/repo/alpha/src'] : ['/repo/alpha/README.md'];
      },
    };
    const factory = createFakeBackendFactory();
    const runtime = createHarnessHostRuntime(platformWithSpy, { createBackend: factory.createBackend });
    runtimes.push(runtime);
    await flushAsync();

    const inst = factory.created[0]!;
    const controllerOpts = inst.host.controllerOptions();
    await controllerOpts.pickFiles?.();
    await controllerOpts.pickFiles?.('files');
    await controllerOpts.pickFiles?.('folders');

    env.posted.length = 0;
    runtime.handleWebviewMessage({ type: 'pickTaskFiles', payload: { projectPath: '/repo/alpha', kind: 'files' } });
    runtime.handleWebviewMessage({ type: 'pickTaskFiles', payload: { projectPath: '/repo/alpha', kind: 'folders' } });
    await flushAsync();

    expect(dialogCalls).toHaveLength(5);
    // 默认 / files：仅允许选择文件，不允许同时开启 canSelectFolders
    expect(dialogCalls[0]).toMatchObject({ canSelectFiles: true, canSelectFolders: false, canSelectMany: true });
    expect(dialogCalls[1]).toMatchObject({ canSelectFiles: true, canSelectFolders: false, canSelectMany: true });
    expect(dialogCalls[3]).toMatchObject({ canSelectFiles: true, canSelectFolders: false, canSelectMany: true });
    // folders：仅允许选择文件夹
    expect(dialogCalls[2]).toMatchObject({ canSelectFiles: false, canSelectFolders: true, canSelectMany: true });
    expect(dialogCalls[4]).toMatchObject({ canSelectFiles: false, canSelectFolders: true, canSelectMany: true });
    // 任何情况下都不应同时把 canSelectFiles 与 canSelectFolders 置为 true
    expect(dialogCalls.every((c) => !(c.canSelectFiles && c.canSelectFolders))).toBe(true);

    const taskPicked = env.posted.filter((m) => m.type === 'taskFilesPicked');
    expect(taskPicked).toEqual([
      { type: 'taskFilesPicked', payload: { paths: ['README.md'] } },
      { type: 'taskFilesPicked', payload: { paths: ['src'] } },
    ]);
  });

  it('Antigravity（ACP）窗口 1 用账号 A 运行时，新增窗口 2 切换账号 B 隔离拉起热池进程而不停止窗口 1；切回与关闭分别复用和回收', async () => {
    const env = createFakePlatform({
      initialSettings: {
        defaultBackend: 'antigravity',
        accounts: [
          { id: 'agy-a', backendId: 'antigravity', label: '账号 A', createdAt: 1 },
          { id: 'agy-b', backendId: 'antigravity', label: '账号 B', createdAt: 2 },
        ],
        backendChannels: { antigravity: { mode: 'official', accountId: 'agy-a' } },
      },
    });
    const factory = createFakeBackendFactory();
    const runtime = createHarnessHostRuntime(env.platform, { createBackend: factory.createBackend });
    runtimes.push(runtime);
    await flushAsync();
    runtime.handleWebviewMessage({ type: 'ready', payload: {} });
    await flushAsync();

    // 窗口 1 在账号 A 下开始运行会话 sess-1
    const inst1 = factory.byId.get('antigravity')![0]!;
    inst1.runningSessions.add('sess-1');
    inst1.observe({ sessionId: 'sess-1', title: '窗口 1', running: true });
    await flushAsync();
    const tab1Msg = [...env.posted].reverse().find((m) => m.type === 'tabs');
    const tab1Key = tab1Msg?.type === 'tabs' ? tab1Msg.payload.active : '';
    expect(tab1Key).toBeTruthy();

    // 新增窗口 2（空白新对话，此时活动标签的 peekSnapshot().session.running 为 false，但窗口 1 仍在运行）
    runtime.handleWebviewMessage({ type: 'newSession', payload: {} });
    await flushAsync();
    expect(inst1.backend.controller.peekSnapshot?.().session.running).toBe(false);
    expect(inst1.backend.controller.hasRunningSession?.()).toBe(true);
    expect(inst1.stopCount).toBe(0);

    const blankTabsMsg = [...env.posted].reverse().find((m) => m.type === 'tabs');
    const blankTabKey = blankTabsMsg?.type === 'tabs' ? blankTabsMsg.payload.active : undefined;

    // 在窗口 2 切换账号 B（scope: 'session'）：L1 目录隔离 + --process-per-session 下不阻断也不停止窗口 1，直接拉起隔离并行热进程
    env.posted.length = 0;
    runtime.handleWebviewMessage({
      type: 'setBackendChannel',
      payload: {
        backendId: 'antigravity',
        mode: 'official',
        accountId: 'agy-b',
        scope: 'session',
        ...(blankTabKey ? { tabKey: blankTabKey } : {}),
      },
    });
    await flushAsync();

    expect(inst1.stopCount).toBe(0);
    expect(env.posted.some((m) => m.type === 'toast' && m.payload.level === 'error')).toBe(false);
    expect(factory.byId.get('antigravity')).toHaveLength(2);
    const inst2 = factory.byId.get('antigravity')![1]!;
    expect(inst2.stopCount).toBe(0);

    // 窗口 2 开始新会话 sess-2 后在两个账号标签间反复切换：两个进程均常驻保活、零重启
    inst2.observe({ sessionId: 'sess-2', title: '窗口 2', running: false });
    await flushAsync();
    runtime.handleWebviewMessage({ type: 'activateTab', payload: { key: tab1Key } });
    await flushAsync();
    if (blankTabKey) {
      runtime.handleWebviewMessage({ type: 'activateTab', payload: { key: blankTabKey } });
      await flushAsync();
    }
    expect(factory.byId.get('antigravity')).toHaveLength(2);
    expect(inst1.stopCount).toBe(0);
    expect(inst2.stopCount).toBe(0);

    // 即使外部配置变更（例如另一 IDE 窗口修改 backendChannels），也不得打断仍在后台运行的窗口 1
    env.posted.length = 0;
    await env.settings.update('backendChannels', { antigravity: { mode: 'official', accountId: 'agy-b' } });
    await flushAsync();
    expect(inst1.stopCount).toBe(0);
    expect(factory.byId.get('antigravity')).toHaveLength(2);

    // 窗口 1 运行结束并切回窗口 1 后关闭窗口 2：空闲的并行池进程 inst2 应被回收，窗口 1 继续保持常驻
    inst1.runningSessions.delete('sess-1');
    inst1.observe({ sessionId: 'sess-1', title: '窗口 1', running: false });
    await flushAsync();
    runtime.handleWebviewMessage({ type: 'activateTab', payload: { key: tab1Key } });
    await flushAsync();
    if (blankTabKey) {
      runtime.handleWebviewMessage({ type: 'closeTab', payload: { key: blankTabKey } });
      await flushAsync();
    }

    expect(inst1.stopCount).toBe(0);
    expect(inst2.stopCount).toBe(1);
    expect(factory.byId.get('antigravity')).toHaveLength(2);
  });

  it('Antigravity 标签 A 用账号 A、标签 B 用账号 B 并发切换并显式按账号查询额度时，双方进程与额度完全隔离不串号', async () => {
    clearAntigravityQuotaCache();
    const fakeHome = await emptyTempHome();
    const fakeBinDir = join(fakeHome, 'bin');
    await mkdir(fakeBinDir, { recursive: true });
    const fakeAgy = join(fakeBinDir, process.platform === 'win32' ? 'agy.cmd' : 'agy');
    await writeFile(fakeAgy, '#!/bin/sh\necho "{}"\n', { mode: 0o755 });
    vi.stubEnv('PATH', `${fakeBinDir}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH ?? ''}`);

    try {
    const env = createFakePlatform({
      initialSettings: {
        defaultBackend: 'antigravity',
        accounts: [
          { id: 'agy-a', backendId: 'antigravity', label: '账号 A', createdAt: 1 },
          { id: 'agy-b', backendId: 'antigravity', label: '账号 B', createdAt: 2 },
        ],
        backendChannels: { antigravity: { mode: 'official', accountId: 'agy-a' } },
      },
    });
    const tokenA = JSON.stringify({
      email: 'a@example.com',
      token: { access_token: 'tok-a', refresh_token: 'ref-a', expiry: '2099-01-01T00:00:00Z' },
    });
    const tokenB = JSON.stringify({
      email: 'b@example.com',
      token: { access_token: 'tok-b', refresh_token: 'ref-b', expiry: '2099-01-01T00:00:00Z' },
    });
    await env.platform.secrets.store(accountSlotSecretKey('agy-a'), tokenA);
    await env.platform.secrets.store(accountSlotSecretKey('agy-b'), tokenB);

    const quotaCalls: string[] = [];
    const factory = createFakeBackendFactory();
    const runtime = createHarnessHostRuntime(env.platform, {
      createBackend: factory.createBackend,
      runAntigravityUsageCli: async ({ env: cliEnv }) => {
        const home = cliEnv.HOME ?? '';
        quotaCalls.push(home);
        const remaining = home.includes('agy-b') ? 0.9 : 0.4;
        return JSON.stringify({
          groups: [{ displayName: 'Gemini', buckets: [{ bucketId: 'gemini-5h', window: '5h', remainingFraction: remaining }] }],
        });
      },
    });
    runtimes.push(runtime);
    await flushAsync();
    runtime.handleWebviewMessage({ type: 'ready', payload: {} });
    await flushAsync();

    // 标签 A 绑定账号 A（冷启动 snapshot 中包含初始空白标签）
    const initSnap = [...env.posted].reverse().find((m) => m.type === 'snapshot');
    const tabAKey = initSnap?.type === 'snapshot' ? initSnap.payload.tabs.active : '';
    expect(tabAKey).toBeTruthy();

    // 新建标签 B 并在输入框切到账号 B
    runtime.handleWebviewMessage({ type: 'newSession', payload: {} });
    await flushAsync();
    const tabBMsg = [...env.posted].reverse().find((m) => m.type === 'tabs');
    const tabBKey = tabBMsg?.type === 'tabs' ? tabBMsg.payload.active : '';
    expect(tabBKey).toBeTruthy();
    expect(tabBKey).not.toBe(tabAKey);

    runtime.handleWebviewMessage({
      type: 'setBackendChannel',
      payload: {
        backendId: 'antigravity',
        mode: 'official',
        accountId: 'agy-b',
        scope: 'session',
        tabKey: tabBKey,
      },
    });
    await flushAsync();

    // 两个独立进程均被保留，且主 entry（账号 A）没有被销毁或覆写签名
    expect(factory.byId.get('antigravity')).toHaveLength(2);
    const [instA, instB] = factory.byId.get('antigravity')!;
    expect(instA!.stopCount).toBe(0);
    expect(instB!.stopCount).toBe(0);

    // 标签 B 发消息产生 sess-b，再切回标签 A 应精确回到账号 A 进程（instA）与账号 A channel
    instB!.observe({ sessionId: 'sess-b', title: 'B 会话', running: false });
    await flushAsync();
    env.posted.length = 0;
    runtime.handleWebviewMessage({ type: 'activateTab', payload: { key: tabAKey } });
    await flushAsync();
    const snapA = [...env.posted].reverse().find((m) => m.type === 'snapshot');
    expect(snapA?.type).toBe('snapshot');
    if (snapA?.type === 'snapshot') {
      expect(snapA.payload.session.channel).toEqual({ mode: 'official', accountId: 'agy-a' });
    }

    // 切回标签 A 后显式按账号 A 与账号 B 并发查询额度，各自命中专属隔离 HOME 与额度且不互相覆盖
    env.posted.length = 0;
    runtime.handleWebviewMessage({
      type: 'fetchQuota',
      payload: { requestId: 101, backendId: 'antigravity', accountId: 'agy-a' },
    });
    runtime.handleWebviewMessage({
      type: 'fetchQuota',
      payload: { requestId: 102, backendId: 'antigravity', accountId: 'agy-b' },
    });

    await vi.waitFor(() => {
      const qA = env.posted.find((m) => m.type === 'quotaFetched' && m.payload.requestId === 101);
      const qB = env.posted.find((m) => m.type === 'quotaFetched' && m.payload.requestId === 102);
      expect(qA?.type === 'quotaFetched' ? qA.payload.quota?.windows[0]?.remainingPercent : undefined).toBe(40);
      expect(qB?.type === 'quotaFetched' ? qB.payload.quota?.windows[0]?.remainingPercent : undefined).toBe(90);
    });
    expect(quotaCalls.some((h) => h.includes('agy-a'))).toBe(true);
    expect(quotaCalls.some((h) => h.includes('agy-b'))).toBe(true);
    } finally {
      await rm(fakeHome, { recursive: true, force: true });
    }
  });

  it('同账号下切换多个 Antigravity 会话时直接复用单个常驻底层进程而零重启', async () => {
    const env = createFakePlatform({
      initialSettings: {
        defaultBackend: 'antigravity',
        accounts: [{ id: 'agy-a', backendId: 'antigravity', label: '账号 A', createdAt: 1 }],
        backendChannels: { antigravity: { mode: 'official', accountId: 'agy-a' } },
      },
    });
    const factory = createFakeBackendFactory();
    const runtime = createHarnessHostRuntime(env.platform, { createBackend: factory.createBackend });
    runtimes.push(runtime);
    await flushAsync();
    runtime.handleWebviewMessage({ type: 'ready', payload: {} });
    await flushAsync();

    const inst1 = factory.byId.get('antigravity')![0]!;
    inst1.observe({ sessionId: 'same-acc-1', title: '会话 1', running: false });
    await flushAsync();
    const t1 = [...env.posted].reverse().find((m) => m.type === 'tabs');
    const tab1Key = t1?.type === 'tabs' ? t1.payload.active : '';

    runtime.handleWebviewMessage({ type: 'newSession', payload: {} });
    await flushAsync();
    inst1.observe({ sessionId: 'same-acc-2', title: '会话 2', running: false });
    await flushAsync();
    const t2 = [...env.posted].reverse().find((m) => m.type === 'tabs');
    const tab2Key = t2?.type === 'tabs' ? t2.payload.active : '';

    runtime.handleWebviewMessage({ type: 'activateTab', payload: { key: tab1Key } });
    await flushAsync();
    runtime.handleWebviewMessage({ type: 'activateTab', payload: { key: tab2Key } });
    await flushAsync();
    runtime.handleWebviewMessage({ type: 'switchSession', payload: { sessionId: 'same-acc-1' } });
    await flushAsync();

    expect(factory.byId.get('antigravity')).toHaveLength(1);
    expect(inst1.stopCount).toBe(0);
  });

  it('后台会话结束后即使当前停留在空闲标签，也必须推送 running: false 解除运行中指示', async () => {
    const env = createFakePlatform({
      initialSettings: { defaultBackend: 'antigravity' },
    });
    const factory = createFakeBackendFactory();
    const runtime = createHarnessHostRuntime(env.platform, { createBackend: factory.createBackend });
    runtimes.push(runtime);
    await flushAsync();

    const inst = factory.byId.get('antigravity')![0]!;
    inst.runningSessions.add('sess-1');
    inst.observe({ sessionId: 'sess-1', title: '窗口 1', running: true });
    await flushAsync();

    // 切到空白空闲标签，底层因 sess-1 仍在运行，running 仍为 true
    runtime.handleWebviewMessage({ type: 'newSession', payload: {} });
    inst.observe({ sessionId: 'sess-2', title: '新会话', running: false });
    await flushAsync();

    // 后台 sess-1 结束：必须推送 backends 且 running 回到 false
    env.posted.length = 0;
    inst.runningSessions.delete('sess-1');
    inst.observe({ sessionId: 'sess-1', title: '窗口 1', running: false });
    await flushAsync();

    const backendsMsgs = env.posted.filter((m) => m.type === 'backends');
    expect(backendsMsgs.length).toBeGreaterThan(0);
    const latest = backendsMsgs[backendsMsgs.length - 1]!;
    expect(latest.type === 'backends' ? Boolean(latest.payload.items.find((b) => b.id === 'antigravity')?.running) : true).toBe(false);
  });

  it('setBackendChannel 写入配置期间若启动了新回合，排队校验拦截时必须回滚 backendChannels 与 UI 状态', async () => {
    const env = createFakePlatform({
      initialSettings: {
        defaultBackend: 'antigravity',
        accounts: [
          { id: 'agy-a', backendId: 'antigravity', label: '账号 A', createdAt: 1 },
          { id: 'agy-b', backendId: 'antigravity', label: '账号 B', createdAt: 2 },
        ],
        backendChannels: { antigravity: { mode: 'official', accountId: 'agy-a' } },
      },
    });
    const factory = createFakeBackendFactory();
    const runtime = createHarnessHostRuntime(env.platform, { createBackend: factory.createBackend });
    runtimes.push(runtime);
    await flushAsync();

    const inst = factory.byId.get('antigravity')![0]!;
    const origUpdate = env.settings.update.bind(env.settings);
    let injected = false;
    env.settings.update = async (key, value) => {
      await origUpdate(key, value);
      // 模拟在 writeSetting('backendChannels', ...) 刚完成、queued transition 执行前，会话开始生成回复
      if (key === 'backendChannels' && !injected) {
        injected = true;
        inst.runningSessions.add('sess-race');
      }
    };

    env.posted.length = 0;
    runtime.handleWebviewMessage({
      type: 'setBackendChannel',
      payload: { backendId: 'antigravity', mode: 'official', accountId: 'agy-b', scope: 'default' },
    });
    await flushAsync();

    expect(inst.stopCount).toBe(0);
    expect(factory.byId.get('antigravity')).toHaveLength(1);
    expect(env.settings.get<Record<string, unknown>>('backendChannels', {})).toEqual({
      antigravity: { mode: 'official', accountId: 'agy-a' },
    });
    expect(env.posted.some((m) => m.type === 'toast' && m.payload.level === 'error')).toBe(true);
  });

  it('upsertAccount(setActive: true) 在 Claude 活动会话运行中不会篡改该会话的渠道绑定', async () => {
    const env = createFakePlatform({
      initialSettings: {
        defaultBackend: 'claude',
        accounts: [{ id: 'claude-a', backendId: 'claude', label: 'A', createdAt: 1 }],
        backendChannels: { claude: { mode: 'official', accountId: 'claude-a' } },
      },
    });
    const factory = createFakeBackendFactory();
    const runtime = createHarnessHostRuntime(env.platform, { createBackend: factory.createBackend });
    runtimes.push(runtime);
    await flushAsync();

    const inst = factory.byId.get('claude')![0]!;
    inst.runningSessions.add('claude-sess-1');
    inst.observe({ sessionId: 'claude-sess-1', title: '运行中', running: true });
    await flushAsync();

    runtime.handleWebviewMessage({
      type: 'upsertAccount',
      payload: { id: 'claude-b', backendId: 'claude', label: 'B', setActive: true },
    });
    await flushAsync();

    // 全局默认已更新为 claude-b，但运行中会话 claude-sess-1 仍保持 claude-a，未被覆写
    expect(env.settings.get<Record<string, unknown>>('backendChannels', {})).toEqual({
      claude: { mode: 'official', accountId: 'claude-b' },
    });
    const persistedSessions = env.platform.globalState.get<Record<string, { binding?: { accountId?: string } }>>(
      'harnessDeck.sessionChannels',
    );
    expect(persistedSessions?.['claude::claude-sess-1']?.binding?.accountId).toBe('claude-a');
  });

  it('启动时等待已安装技能加载完成后再激活默认底层，避免 ZCode 刚启动即被热重载打断会话恢复；后续热重载也保留当前标签会话', async () => {
    const storageDir = await mkdtemp(join(tmpdir(), 'hd-host-zcode-skills-'));
    try {
      const skillDir = join(storageDir, 'skills', 'installed', 'demo-skill');
      await mkdir(skillDir, { recursive: true });
      await writeFile(join(skillDir, 'SKILL.md'), '---\nname: demo-skill\ndescription: Demo\n---\nBody\n', 'utf8');
      await writeFile(
        join(storageDir, 'skills', 'registry.json'),
        JSON.stringify([
          {
            id: 'demo-skill',
            name: 'demo-skill',
            description: 'Demo',
            repoUrl: 'https://example.com/demo.git',
            enabled: true,
            agents: ['zcode'],
            installedAt: 1,
            updatedAt: 1,
          },
        ]),
        'utf8',
      );

      const env = createFakePlatform({
        storageRoot: storageDir,
        initialSettings: { defaultBackend: 'zcode' },
        initialWorkspaceState: {
          'harnessDeck.unifiedTabs': {
            items: [{ backendId: 'zcode', sessionId: 'sess_zcode_keep', title: '重启前 ZCode 会话' }],
            active: { backendId: 'zcode', sessionId: 'sess_zcode_keep' },
          },
        },
      });
      const factory = createFakeBackendFactory();
      const runtime = createHarnessHostRuntime(env.platform, { createBackend: factory.createBackend });
      runtimes.push(runtime);
      await flushAsync(60);

      // 只创建并启动一次 ZCode，不会在 loadInstalledSkills 完成后立刻被杀掉重建
      const zcodeInstances = factory.byId.get('zcode') ?? [];
      expect(zcodeInstances).toHaveLength(1);
      expect(zcodeInstances[0]?.stopCount).toBe(0);
      expect(zcodeInstances[0]?.switchedSessions).toContain('sess_zcode_keep');

      // 后续运行时 MCP 配置变化触发热重载：新 ZCode 实例仍自动恢复当前统一标签的会话 sess_zcode_keep
      await env.settings.update('mcpServers', [
        {
          id: 'srv-1',
          name: 'srv-1',
          transport: 'stdio',
          command: 'node',
          args: ['mcp.js'],
          enabled: true,
          agents: ['zcode'],
        },
      ]);
      await flushAsync(60);

      const reloadedInstances = factory.byId.get('zcode') ?? [];
      expect(reloadedInstances).toHaveLength(2);
      expect(reloadedInstances[1]?.switchedSessions).toContain('sess_zcode_keep');
    } finally {
      await rm(storageDir, { recursive: true, force: true });
    }
  });

  it('sendPaneMessage 校验工作区信任且拒绝劫持共享主控制器，并向独立底层次级窗格推送 paneUpdate', async () => {
    const env = createFakePlatform({
      initialSettings: { defaultBackend: 'claude' },
      initialWorkspaceState: {
        'harnessDeck.unifiedTabs': {
          items: [
            { backendId: 'claude', sessionId: 'sess-c1', title: 'Claude Primary' },
            { backendId: 'claude', sessionId: 'sess-c2', title: 'Claude Secondary' },
            { backendId: 'dsh', sessionId: 'sess-d1', title: 'DSH Parallel' },
          ],
          active: { backendId: 'claude', sessionId: 'sess-c1' },
        },
      },
    });
    const sentByBackend: Array<{ backendId: string; text: string }> = [];
    const factory = createFakeBackendFactory();
    const wrappedFactory = (profile: BackendProfile, host: BackendHost): RunningBackend => {
      const rb = factory.createBackend(profile, host);
      const inst = factory.byId.get(profile.id)?.at(-1);
      const origHandle = rb.controller.handle.bind(rb.controller);
      rb.controller.handle = async (msg) => {
        if (msg.type === 'switchSession' && inst) {
          inst.emitSnapshot({
            session: {
              ...rb.controller.snapshot().session,
              id: msg.payload.sessionId,
            },
          });
        }
        if (msg.type === 'sendMessage') {
          sentByBackend.push({ backendId: profile.id, text: msg.payload.text });
        }
        return origHandle(msg);
      };
      return rb;
    };
    const runtime = createHarnessHostRuntime(env.platform, { createBackend: wrappedFactory });
    runtimes.push(runtime);
    await flushAsync(60);

    // 切到 dsh 再切回 claude，确保 dsh 控制器已常驻运行
    const tabsMsg = [...env.posted].reverse().find((m) => m.type === 'snapshot' || m.type === 'tabs');
    const tabs =
      tabsMsg?.type === 'snapshot' ? tabsMsg.payload.tabs : tabsMsg?.type === 'tabs' ? tabsMsg.payload : undefined;
    const c1Key = tabs?.items.find((t) => t.sessionId === 'sess-c1')?.key ?? '';
    const c2Key = tabs?.items.find((t) => t.sessionId === 'sess-c2')?.key ?? '';
    const d1Key = tabs?.items.find((t) => t.sessionId === 'sess-d1')?.key ?? '';
    expect(c1Key && c2Key && d1Key).toBeTruthy();

    runtime.handleWebviewMessage({ type: 'activateTab', payload: { key: d1Key } });
    await flushAsync(40);
    runtime.handleWebviewMessage({ type: 'activateTab', payload: { key: c1Key } });
    await flushAsync(40);

    env.posted.length = 0;
    // 1. 同底层非独立 worktree 的次级标签（共享主控制器）不得静默切换主窗格会话
    runtime.handleWebviewMessage({ type: 'sendPaneMessage', payload: { tabKey: c2Key, text: 'Do not hijack' } });
    await flushAsync(40);
    expect(sentByBackend).toHaveLength(0);
    expect(env.posted.some((m) => m.type === 'toast')).toBe(true);

    // 2. 独立底层次级窗格直接发送并收到 paneUpdate
    env.posted.length = 0;
    runtime.handleWebviewMessage({ type: 'setSplitTabs', payload: { tabKeys: [d1Key] } });
    runtime.handleWebviewMessage({ type: 'sendPaneMessage', payload: { tabKey: d1Key, text: 'Run in parallel pane' } });
    await flushAsync(40);
    expect(sentByBackend).toEqual([{ backendId: 'dsh', text: 'Run in parallel pane' }]);
    expect(env.posted.some((m) => m.type === 'paneUpdate' && m.payload.tabKey === d1Key)).toBe(true);

    // 3. 非信任工作区下拦截 sendPaneMessage
    env.platform.isWorkspaceTrusted = () => false;
    env.posted.length = 0;
    runtime.handleWebviewMessage({ type: 'sendPaneMessage', payload: { tabKey: d1Key, text: 'Untrusted send' } });
    await flushAsync(40);
    expect(sentByBackend).toHaveLength(1);
    expect(env.posted.some((m) => m.type === 'toast' && m.payload.level === 'error')).toBe(true);
  });

  it('连续点击新建会话持续在右侧新增空标签，并在空标签间切换时刷新对应草稿渠道', async () => {
    const env = createFakePlatform({
      initialSettings: {
        defaultBackend: 'claude',
        accounts: [{ id: 'claude-acc-2', backendId: 'claude', label: '账号 2', createdAt: 2 }],
        backendChannels: { claude: { mode: 'official', accountId: systemAccountId('claude') } },
      },
    });
    const factory = createFakeBackendFactory();
    const runtime = createHarnessHostRuntime(env.platform, { createBackend: factory.createBackend });
    runtimes.push(runtime);
    await flushAsync();
    runtime.handleWebviewMessage({ type: 'ready', payload: {} });
    await flushAsync();

    const latestTabs = () => {
      const msg = [...env.posted].reverse().find((m) => m.type === 'tabs');
      return msg?.type === 'tabs' ? msg.payload : undefined;
    };

    const inst = factory.created[0]!;
    inst.observe({ sessionId: 'sess-1', title: '已有会话', running: false });
    await flushAsync();

    // 连续点击三次新建会话：应当新增三个独立空标签，每次都激活最新标签
    runtime.handleWebviewMessage({ type: 'newSession', payload: {} });
    await flushAsync();
    const blank1Key = latestTabs()!.active;
    expect(latestTabs()?.items).toHaveLength(2);

    // 给第一个空标签单独绑定账号 2（同时更新默认渠道为账号 2，再切回系统账号验证按 tabKey 隔离）
    runtime.handleWebviewMessage({
      type: 'setBackendChannel',
      payload: { backendId: 'claude', mode: 'official', accountId: 'claude-acc-2', scope: 'session', tabKey: blank1Key },
    });
    await flushAsync();

    runtime.handleWebviewMessage({ type: 'newSession', payload: {} });
    await flushAsync();
    const blank2Key = latestTabs()!.active;
    expect(blank2Key).not.toBe(blank1Key);
    expect(latestTabs()?.items).toHaveLength(3);

    runtime.handleWebviewMessage({
      type: 'setBackendChannel',
      payload: {
        backendId: 'claude',
        mode: 'official',
        accountId: systemAccountId('claude'),
        scope: 'session',
        tabKey: blank2Key,
      },
    });
    await flushAsync();

    runtime.handleWebviewMessage({ type: 'newSession', payload: {} });
    await flushAsync();
    const blank3Key = latestTabs()!.active;
    expect(blank3Key).not.toBe(blank2Key);
    expect(latestTabs()?.items).toHaveLength(4);
    expect(latestTabs()?.items.map((t) => t.sessionId)).toEqual(['sess-1', undefined, undefined, undefined]);

    // 从空标签 blank3 切回空标签 blank1：应推送 session 更新，显示 blank1 独立的草稿渠道（账号 2）
    env.posted.length = 0;
    runtime.handleWebviewMessage({ type: 'activateTab', payload: { key: blank1Key } });
    await flushAsync();
    expect(latestTabs()?.active).toBe(blank1Key);
    const blank1Session = [...env.posted].reverse().find((m) => m.type === 'session');
    expect(blank1Session?.type).toBe('session');
    if (blank1Session?.type === 'session') {
      expect(blank1Session.payload.channel).toEqual({ mode: 'official', accountId: 'claude-acc-2' });
    }

    // 切回空标签 blank2：应刷新为 blank2 的系统账号渠道
    env.posted.length = 0;
    runtime.handleWebviewMessage({ type: 'activateTab', payload: { key: blank2Key } });
    await flushAsync();
    const blank2Session = [...env.posted].reverse().find((m) => m.type === 'session');
    expect(blank2Session?.type).toBe('session');
    if (blank2Session?.type === 'session') {
      expect(blank2Session.payload.channel).toEqual({ mode: 'official', accountId: systemAccountId('claude') });
    }

    // 关闭空标签 blank2：切到右侧 blank3，剩余 3 个标签
    runtime.handleWebviewMessage({ type: 'closeTab', payload: { key: blank2Key } });
    await flushAsync();
    expect(latestTabs()?.items).toHaveLength(3);
    expect(latestTabs()?.active).toBe(blank3Key);
  });

  it('VS Code 打开项目时底部项目始终跟随当前 VS Code 工作区，且监听 onDidChangeWorkspaceFolders 实时切换', async () => {
    let currentFolders = [{ name: 'current', path: '/repo/current' }];
    const folderListeners = new Set<() => void>();
    const env = createFakePlatform({
      initialSettings: { defaultBackend: 'dsh' },
      initialGlobalState: {
        'harnessDeck.recentProjects': [
          { path: '/repo/stale', name: 'stale', lastOpenedAt: 10 },
          { path: '/repo/current', name: 'current', lastOpenedAt: 20 },
        ],
      },
      initialWorkspaceState: {
        'harnessDeck.activeFolder': '/repo/stale',
        'harnessDeck.unifiedTabs': {
          items: [{ backendId: 'dsh', sessionId: 'stale-s1', projectPath: '/repo/stale', title: '旧项目会话' }],
          active: { backendId: 'dsh', sessionId: 'stale-s1', projectPath: '/repo/stale' },
        },
      },
    });
    env.platform.workspaceFolders = () => currentFolders;
    env.platform.onDidChangeWorkspaceFolders = (listener) => {
      folderListeners.add(listener);
      return () => folderListeners.delete(listener);
    };

    const factory = createFakeBackendFactory();
    const runtime = createHarnessHostRuntime(env.platform, { createBackend: factory.createBackend });
    runtimes.push(runtime);
    await flushAsync();
    runtime.handleWebviewMessage({ type: 'ready', payload: {} });
    await flushAsync();

    const latestProjects = () => {
      for (let i = env.posted.length - 1; i >= 0; i--) {
        const msg = env.posted[i]!;
        if (msg.type === 'projects') return msg.payload;
        if (msg.type === 'snapshot' && msg.payload.projects) return msg.payload.projects;
      }
      return undefined;
    };
    const latestTabs = () => {
      for (let i = env.posted.length - 1; i >= 0; i--) {
        const msg = env.posted[i]!;
        if (msg.type === 'tabs') return msg.payload;
        if (msg.type === 'snapshot') return msg.payload.tabs;
      }
      return undefined;
    };

    // 1. 启动时即便 workspaceState 残留了旧项目 /repo/stale，仍必须跟随当前 VS Code 打开的 /repo/current
    expect(latestProjects()?.currentPath).toBe('/repo/current');
    const activeTabAfterStart = latestTabs()?.items.find((t) => t.key === latestTabs()?.active);
    expect(activeTabAfterStart?.projectPath).toBe('/repo/current');
    // 旧项目标签仍保留在标签栏中，不丢历史
    expect(latestTabs()?.items.some((t) => t.sessionId === 'stale-s1' && t.projectPath === '/repo/stale')).toBe(true);

    // 2. VS Code 切换工作区目录到 /repo/next：立即跟随更新底部项目与活动标签
    currentFolders = [{ name: 'next', path: '/repo/next' }];
    for (const fn of folderListeners) fn();
    await flushAsync();

    expect(latestProjects()?.currentPath).toBe('/repo/next');
    const activeTabAfterSwitch = latestTabs()?.items.find((t) => t.key === latestTabs()?.active);
    expect(activeTabAfterSwitch?.projectPath).toBe('/repo/next');
  });

  it('底层尚在启动（connection=idle/starting）时直接发消息，立即乐观渲染并排队，待连接就绪后自动 flush', async () => {
    const env = createFakePlatform({ initialSettings: { defaultBackend: 'antigravity' } });
    const receivedMessages: string[] = [];
    const selectedModels: string[] = [];
    let backendHost!: BackendHost;
    let connected = false;
    let runtimeStatus: RuntimeStatus = { kind: 'idle' };
    let currentModels: HostSnapshot['models'] = { options: [] };
    let currentPermissions: HostSnapshot['permissions'] = { options: [] };
    let startCalls = 0;

    const runtime = createHarnessHostRuntime(env.platform, {
      createBackend: (profile, host) => {
        backendHost = host;
        const makeSnap = (includeBackends = true): HostSnapshot => ({
          ...makeSnapshot(profile.id),
          runtime: runtimeStatus,
          connection: connected ? 'connected' : 'idle',
          models: currentModels,
          permissions: currentPermissions,
          backends: includeBackends
            ? (host.controllerOptions().backends?.() ?? { items: [], active: profile.id })
            : { items: [], active: profile.id },
        });
        const makeController = (
          onHandle: (msg: Parameters<ChatBackendController['handle']>[0]) => Promise<void>,
        ): ChatBackendController => ({
          handle: onHandle,
          snapshot: () => makeSnap(true),
          peekSnapshot: () => makeSnap(false),
          modelState: () => currentModels,
          askAboutSelection: async () => undefined,
          pinActiveEditor: () => undefined,
          renameSession: async () => undefined,
          configureApiKey: async () => undefined,
          setRuntimeStatus: (status) => {
            runtimeStatus = status;
          },
          workspaceChanged: () => undefined,
          setWorkspace: () => undefined,
          localeChanged: () => undefined,
          appearanceChanged: () => undefined,
          preferencesChanged: () => undefined,
          backendsChanged: () => undefined,
          providersChanged: () => undefined,
          accountsChanged: () => undefined,
          projectsChanged: () => undefined,
          extensionsChanged: () => undefined,
          dispose: () => undefined,
        });
        return {
          profile,
          controller: makeController(async (msg) => {
            if (msg.type === 'ready') {
              host.controllerOptions().post({ type: 'snapshot', payload: makeSnap() });
            } else if (msg.type === 'sendMessage') {
              receivedMessages.push(msg.payload.text);
            } else if (msg.type === 'selectModel') {
              selectedModels.push(msg.payload.model);
            }
          }),
          start: () => {
            startCalls += 1;
            runtimeStatus = { kind: 'starting' };
            host.onStatus(runtimeStatus);
          },
          restart: () => undefined,
          currentStatus: () => runtimeStatus,
          stop: async () => undefined,
        };
      },
    });
    runtimes.push(runtime);
    await flushAsync();
    // 宿主激活在受信任工作区下已后台预热默认底层，无需等 Webview 打开
    expect(startCalls).toBe(1);

    // Webview ready 拿到尚未 connected 的快照，用户立刻发出消息与模型选择
    runtime.handleWebviewMessage({ type: 'ready', payload: {} });
    await flushAsync();
    env.posted.length = 0;
    runtime.handleWebviewMessage({
      type: 'selectModel',
      payload: { provider: 'antigravity', model: 'gemini-helium' },
    });
    runtime.handleWebviewMessage({
      type: 'sendMessage',
      payload: { text: '打开即发的第一条消息' },
    });
    await flushAsync();

    // 尚未连上底层，控制器不应过早收到 sendMessage，但前端立即收到乐观用户气泡与 running=true
    expect(receivedMessages).toEqual([]);
    const optimisticSnap = [...env.posted].reverse().find((m) => m.type === 'snapshot');
    expect(optimisticSnap?.type).toBe('snapshot');
    if (optimisticSnap?.type === 'snapshot') {
      expect(optimisticSnap.payload.session.running).toBe(true);
      expect(optimisticSnap.payload.items.some((i) => i.kind === 'user' && i.text === '打开即发的第一条消息')).toBe(true);
    }

    // 底层启动完成并广播 connected：自动按序 flush 模型选择与排队消息，并写入热缓存供下次冷启动复用
    connected = true;
    runtimeStatus = { kind: 'connected', version: '1.6.1', newerThanTested: false };
    currentModels = {
      current: { provider: 'antigravity', model: 'gemini-helium' },
      options: [{ provider: 'antigravity', model: 'gemini-helium', name: 'Gemini Helium', group: 'Gemini', efforts: [] }],
    };
    currentPermissions = {
      current: 'default',
      options: ['default'],
    };
    backendHost.onStatus(runtimeStatus);
    backendHost.controllerOptions().post({ type: 'models', payload: currentModels });
    backendHost.controllerOptions().post({ type: 'permissions', payload: currentPermissions });
    backendHost.controllerOptions().post({ type: 'connection', payload: 'connected' });
    await flushAsync();

    expect(selectedModels).toEqual(['gemini-helium']);
    expect(receivedMessages).toEqual(['打开即发的第一条消息']);
    const warmCache = env.platform.globalState.get<Record<string, { models?: HostSnapshot['models'] }>>(
      'harnessDeck.warmCatalogCache',
    );
    expect(warmCache?.antigravity?.models?.options[0]?.model).toBe('gemini-helium');
  });

  it('冷启动排队发消息期间若底层启动失败，自动回填草稿并不卡死 running 状态', async () => {
    const env = createFakePlatform({ initialSettings: { defaultBackend: 'antigravity' } });
    let backendHost!: BackendHost;
    let runtimeStatus: RuntimeStatus = { kind: 'starting' };

    const runtime = createHarnessHostRuntime(env.platform, {
      createBackend: (profile, host) => {
        backendHost = host;
        const makeSnap = (includeBackends = true): HostSnapshot => ({
          ...makeSnapshot(profile.id),
          runtime: runtimeStatus,
          connection: 'idle',
          backends: includeBackends
            ? (host.controllerOptions().backends?.() ?? { items: [], active: profile.id })
            : { items: [], active: profile.id },
        });
        return {
          profile,
          controller: {
            handle: async () => undefined,
            snapshot: () => makeSnap(true),
            peekSnapshot: () => makeSnap(false),
            modelState: () => ({ options: [] }),
            askAboutSelection: async () => undefined,
            pinActiveEditor: () => undefined,
            renameSession: async () => undefined,
            configureApiKey: async () => undefined,
            setRuntimeStatus: (status) => {
              runtimeStatus = status;
            },
            workspaceChanged: () => undefined,
            setWorkspace: () => undefined,
            localeChanged: () => undefined,
            appearanceChanged: () => undefined,
            preferencesChanged: () => undefined,
            backendsChanged: () => undefined,
            providersChanged: () => undefined,
            accountsChanged: () => undefined,
            projectsChanged: () => undefined,
            extensionsChanged: () => undefined,
            dispose: () => undefined,
          },
          start: () => {
            runtimeStatus = { kind: 'starting' };
            host.onStatus(runtimeStatus);
          },
          restart: () => undefined,
          currentStatus: () => runtimeStatus,
          stop: async () => undefined,
        };
      },
    });
    runtimes.push(runtime);
    await flushAsync();
    runtime.handleWebviewMessage({ type: 'ready', payload: {} });
    await flushAsync();

    env.posted.length = 0;
    runtime.handleWebviewMessage({ type: 'sendMessage', payload: { text: '失败时需回填的草稿' } });
    await flushAsync();

    runtimeStatus = { kind: 'failed', message: 'boom' };
    backendHost.controllerOptions().post({ type: 'runtimeStatus', payload: runtimeStatus });
    await flushAsync();

    const restored = env.posted.find((m) => m.type === 'restoreDraft');
    expect(restored?.type === 'restoreDraft' ? restored.payload.text : undefined).toBe('失败时需回填的草稿');
    const latestSnap = [...env.posted].reverse().find((m) => m.type === 'snapshot');
    expect(latestSnap?.type === 'snapshot' ? latestSnap.payload.session.running : true).toBe(false);
  });

  it('includes ports and cliStatus on HostSnapshot and handles getCliStatus', async () => {
    const env = createFakePlatform();
    const factory = createFakeBackendFactory();
    const runtime = createHarnessHostRuntime(env.platform, { createBackend: factory.createBackend });
    runtimes.push(runtime);

    runtime.handleWebviewMessage({ type: 'ready', payload: {} });
    await flushAsync();

    const snap = [...env.posted].reverse().find((m) => m.type === 'snapshot');
    expect(snap?.type).toBe('snapshot');
    if (snap?.type === 'snapshot') {
      expect(snap.payload.ports).toBeDefined();
      expect(Array.isArray(snap.payload.ports?.items)).toBe(true);
    }

    env.posted.length = 0;
    runtime.handleWebviewMessage({ type: 'getCliStatus', payload: {} });
    await vi.waitFor(() => {
      expect(env.posted.some((m) => m.type === 'cliStatus')).toBe(true);
    });
    const cliMsg = env.posted.find((m) => m.type === 'cliStatus');
    expect(cliMsg?.type === 'cliStatus' ? cliMsg.payload.platform : undefined).toBeDefined();
  });

  it('merges enabled workspace plugin commands into HostSnapshot.commands and broadcasts updates', async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), 'halo-w4-ws-'));
    try {
      const pluginDir = join(workspaceDir, '.halo', 'plugins', 'acme.review');
      await mkdir(pluginDir, { recursive: true });
      await writeFile(
        join(pluginDir, 'halo-plugin.json'),
        JSON.stringify({
          id: 'acme.review',
          name: 'Acme Review',
          version: '1.0.0',
          description: 'Review plugin',
          category: 'quality',
          permissions: ['commands'],
          commands: [
            {
              name: 'acme-review',
              description: 'Run Acme review',
              prompt: 'Review the latest changes.',
              hint: '[scope]',
            },
          ],
        }),
        'utf8',
      );

      const env = createFakePlatform({
        initialGlobalState: {
          'harnessDeck.plugins.enabled': { 'acme.review': true },
        },
        initialWorkspaceState: {
          'harnessDeck.folder': workspaceDir,
        },
      });
      const platformWithWorkspace: HostPlatform = {
        ...env.platform,
        workspaceFolders: () => [{ path: workspaceDir, name: 'ws' }],
      };
      const factory = createFakeBackendFactory();
      const runtime = createHarnessHostRuntime(platformWithWorkspace, {
        createBackend: factory.createBackend,
      });
      runtimes.push(runtime);

      await vi.waitFor(() => {
        expect(
          env.posted.some(
            (m) => m.type === 'commands' && m.payload.some((c) => c.name === 'acme-review' && c.source === 'plugin'),
          ),
        ).toBe(true);
      });

      const backend = factory.created[0];
      expect(backend).toBeDefined();
      backend!.postDirect({
        type: 'snapshot',
        payload: makeSnapshot(backend!.profile.id, {
          commands: [{ name: 'agent-cmd', description: 'Built-in agent command', source: 'agent' }],
        }),
      });
      await flushAsync();
      const snap = [...env.posted].reverse().find((m) => m.type === 'snapshot');
      expect(snap?.type).toBe('snapshot');
      if (snap?.type === 'snapshot') {
        expect(snap.payload.commands).toEqual([
          { name: 'agent-cmd', description: 'Built-in agent command', source: 'agent' },
          {
            name: 'acme-review',
            description: 'Run Acme review',
            hint: '[scope]',
            source: 'plugin',
          },
        ]);
      }
    } finally {
      await rm(workspaceDir, { recursive: true, force: true });
    }
  });

  it('routes new sourceControl and automation messages through WORKBENCH_MESSAGE_TYPES', async () => {
    const env = createFakePlatform();
    const factory = createFakeBackendFactory();
    const runtime = createHarnessHostRuntime(env.platform, { createBackend: factory.createBackend });
    runtimes.push(runtime);

    runtime.handleWebviewMessage({ type: 'ready', payload: {} });
    await flushAsync();

    // Ensure these new messages are accepted cleanly by hub routing without throwing or unknown-dropping
    runtime.handleWebviewMessage({ type: 'sourceControlSetDiffMode', payload: { mode: 'branch' } });
    runtime.handleWebviewMessage({ type: 'sourceControlSetDiffBaseRef', payload: { baseRef: 'origin/main' } });
    runtime.handleWebviewMessage({ type: 'sourceControlFetchCiLogs', payload: { requestId: 1 } });
    runtime.handleWebviewMessage({ type: 'sourceControlFetchPrReviews', payload: { requestId: 2 } });
    runtime.handleWebviewMessage({ type: 'testAutomationEvent', payload: { id: 'missing-rule' } });
    await flushAsync();

    // testAutomationEvent for a missing rule should emit an error toast from WorkbenchHub
    await vi.waitFor(() => {
      const toasts = env.posted.filter((m) => m.type === 'toast');
      expect(toasts.length).toBeGreaterThan(0);
    });
  });

  it('forwards POST /api/webhooks/:ruleId on RemoteBridgeServer before host auth and enforces body limit', async () => {
    const kv = new MemoryKVStore();
    const secrets = new MemorySecretStore();
    const deviceAuth = new DeviceAuthStore(kv, undefined, secrets);
    const pushService = new PushService(kv, deviceAuth, {
      isWindowFocused: () => true,
      log: () => undefined,
    });
    const clientHub = new ClientHub({
      hostKind: 'vscode',
      postToIde: () => undefined,
      isIdeVisible: () => true,
    });
    const calls: { ruleId: string; rawBody: string; headers: Readonly<Record<string, string | undefined>> }[] = [];
    const bridge = new RemoteBridgeServer({
      hostKind: 'vscode',
      globalState: kv,
      secrets,
      clientHub,
      deviceAuth,
      pushService,
      port: 0,
      bindHost: '127.0.0.1',
      staticAuthToken: 'serve-static-secret-token',
      staticAuthScope: 'owner',
      locale: () => 'en',
      onWebviewMessage: () => undefined,
      onStateChange: () => undefined,
      onWebhook: async (params) => {
        calls.push(params);
        return { ok: true, statusCode: 200, triggered: true };
      },
      log: () => undefined,
    });

    await bridge.start();
    try {
      const port = bridge.port!;
      // Static bearer token authenticates /api/auth/session (200 authenticated) and rejects wrong token
      const authOkRes = await fetch(`http://127.0.0.1:${port}/api/auth/session`, {
        headers: { Authorization: 'Bearer serve-static-secret-token' },
      });
      expect(authOkRes.status).toBe(200);
      expect(await authOkRes.json()).toMatchObject({ authenticated: true, scope: 'owner' });

      const authBadRes = await fetch(`http://127.0.0.1:${port}/api/auth/session`, {
        headers: { Authorization: 'Bearer wrong-token' },
      });
      expect(authBadRes.status).toBe(200);
      expect(await authBadRes.json()).toMatchObject({ authenticated: false });

      const body = JSON.stringify({ event: 'push' });
      const res = await fetch(`http://127.0.0.1:${port}/api/webhooks/rule-1`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Halo-Webhook-Secret': 'test-secret',
        },
        body,
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, statusCode: 200, triggered: true });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.ruleId).toBe('rule-1');
      expect(calls[0]!.rawBody).toBe(body);
      expect(calls[0]!.headers['x-halo-webhook-secret']).toBe('test-secret');

      // Oversized body (> 256KB) should be rejected with 413
      const huge = 'x'.repeat(260 * 1024);
      const resHuge = await fetch(`http://127.0.0.1:${port}/api/webhooks/rule-1`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: huge,
      }).catch(() => undefined);
      if (resHuge) {
        expect(resHuge.status).toBe(413);
      }
    } finally {
      await bridge.stop();
      clientHub.dispose();
    }
  });

  it('expands enabled plugin slash command prompts (with and without $ARGUMENTS) before backend dispatch', async () => {
    const tmpRoot = await mkdtemp(join(tmpdir(), 'halo-plugin-cmd-expand-'));
    try {
      const pluginDir = join(tmpRoot, '.halo', 'plugins', 'demo.linear');
      await mkdir(pluginDir, { recursive: true });
      await writeFile(
        join(pluginDir, 'halo-plugin.json'),
        JSON.stringify({
          id: 'demo.linear',
          name: 'Linear Helper',
          version: '1.0.0',
          description: 'Linear triage commands',
          category: 'workflow',
          permissions: ['commands'],
          commands: [
            {
              name: 'linear-triage',
              description: 'Triage issue',
              prompt: 'Triage this Linear issue and summarize root cause:',
            },
            {
              name: 'linear-find',
              description: 'Find issue',
              prompt: 'Search Linear for [$ARGUMENTS] and list matches.',
            },
          ],
        }),
        'utf8',
      );
      const env = createFakePlatform({
        initialGlobalState: {
          'harnessDeck.plugins.enabled': { 'demo.linear': true },
        },
        initialWorkspaceState: {
          'harnessDeck.folder': tmpRoot,
        },
      });
      const platformWithWorkspace: HostPlatform = {
        ...env.platform,
        workspaceFolders: () => [{ path: tmpRoot, name: 'ws' }],
      };
      const factory = createFakeBackendFactory();
      const sentTexts: string[] = [];
      const runtime = createHarnessHostRuntime(platformWithWorkspace, {
        createBackend: (profile, host) => {
          const running = factory.createBackend(profile, host);
          const origHandle = running.controller.handle.bind(running.controller);
          return {
            ...running,
            controller: {
              ...running.controller,
              handle: async (msg) => {
                if (msg.type === 'sendMessage') sentTexts.push(msg.payload.text);
                return origHandle(msg);
              },
            },
          };
        },
      });
      runtimes.push(runtime);

      runtime.handleWebviewMessage({ type: 'ready', payload: {} });
      await vi.waitFor(
        () => {
          const cmdMsg = env.posted.find(
            (m) => m.type === 'commands' && m.payload.some((c) => c.name === 'linear-triage'),
          );
          expect(cmdMsg).toBeTruthy();
        },
        { timeout: 5_000 },
      );

      const inst = factory.created[0]!;
      inst.status = { kind: 'connected', version: '1.0.0', newerThanTested: false };
      inst.emitSnapshot({ connection: 'connected', runtime: inst.status });
      await flushAsync();

      runtime.handleWebviewMessage({ type: 'sendMessage', payload: { text: '/linear-triage LIN-42 crash' } });
      runtime.handleWebviewMessage({ type: 'sendMessage', payload: { text: '/linear-find auth timeout' } });
      await flushAsync();

      expect(sentTexts).toEqual([
        'Triage this Linear issue and summarize root cause:\n\nLIN-42 crash',
        'Search Linear for [auth timeout] and list matches.',
      ]);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
