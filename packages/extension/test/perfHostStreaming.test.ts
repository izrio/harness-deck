import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HostSnapshot, HostToWebview, Item, PendingInteraction, WorkbenchState } from '@harness-deck/shared';
import { AsyncQueue } from '../src/dsh/remote/asyncQueue.ts';
import { applyStreamChunk, type LiveBlock } from '../src/dsh/remote/follow.ts';
import { SessionJournal } from '../src/dsh/session/journal.ts';
import { ClientHub } from '../src/host/ClientHub.ts';
import { createHarnessHostRuntime } from '../src/host/HarnessHostRuntime.ts';
import type { HostPlatform } from '../src/host/HostPlatform.ts';
import { createBackendHostForProfile, type HostManagedEntry } from '../src/host/modules/backendHostFactory.ts';
import type { BackendHost } from '../src/backend/host.ts';
import type { BackendProfile, ChatBackendController, RunningBackend } from '../src/backend/types.ts';
import { buildOverview } from '../src/hub/overviewBuilder.ts';
import { WorkbenchHub, type ActiveControllerContext } from '../src/hub/WorkbenchHub.ts';
import { ImTurnTracker } from '../src/remote/bots/imTurnTracker.ts';
import { EditorContext, type WorkbenchWithSummary } from '../src/vm/EditorContext.ts';
import { UnifiedTabsModel } from '../src/vm/UnifiedTabs.ts';
import { ViewPublisher, type ControllerView } from '../src/vm/ViewPublisher.ts';
import { noWorkbench } from '../src/vm/workbench.ts';

vi.mock('vscode', () => import('./fakes/vscode.ts'));

const { Uri } = await import('./fakes/vscode.ts');
const { ChatViewProvider } = await import('../src/webview/ChatViewProvider.ts');

function makeSnapshot(overrides: Partial<HostSnapshot> = {}): HostSnapshot {
  return {
    runtime: { kind: 'connected', version: '1.0.0', newerThanTested: false },
    connection: 'connected',
    sessions: [],
    tabs: { items: [], active: '' },
    session: {
      id: 's1',
      title: 'Session 1',
      running: false,
      hasOlder: false,
      loadingOlder: false,
      sync: 'live',
    },
    items: [],
    models: { options: [] },
    interactions: [],
    permissions: { options: [] },
    workspace: { dirtyFiles: 0 },
    context: { includeActiveByDefault: true, pinned: [] },
    commands: [],
    locale: 'zh',
    appearance: {},
    backends: { items: [], active: 'dsh' },
    ...overrides,
  };
}

function makeControllerView(overrides: Partial<ControllerView> = {}): ControllerView {
  return {
    sessionKey: 's1',
    sessions: [],
    tabs: { items: [], active: '' },
    session: {
      id: 's1',
      title: 'Session 1',
      running: false,
      hasOlder: false,
      loadingOlder: false,
      sync: 'live',
    },
    items: [{ kind: 'user', id: 'u1', text: 'hello' }],
    models: { options: [] },
    interactions: [],
    permissions: { options: [] },
    workspace: { dirtyFiles: 0 },
    context: { includeActiveByDefault: true, pinned: [] },
    commands: [],
    ...overrides,
  };
}

const sampleApproval: PendingInteraction = {
  kind: 'approval',
  id: 'ap-1',
  toolName: 'bash',
  subject: 'ls -la',
  subjectKind: 'command',
  reason: 'inspect',
  previewable: false,
  dirtyFiles: [],
};

function makeMemoryStateStore() {
  const map = new Map<string, unknown>();
  return {
    get: <T>(key: string) => map.get(key) as T | undefined,
    update: (key: string, value: unknown) => {
      map.set(key, value);
      return Promise.resolve();
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('perfHostStreaming', () => {
  it('onSessionObserve deduplicates identical observations and bounds sessionBoundWorkspace', () => {
    const pushUnifiedTabs = vi.fn();
    const observeSession = vi.fn();
    const notifierObserve = vi.fn();
    const sessionBoundWorkspace = new Map<string, string>();
    const checkpointsBySession = new Map<string, readonly number[]>();
    const lastBackendRunning = new Map<string, boolean>();
    const runningSessionKeys = new Set<string>();
    const unifiedTabs = new UnifiedTabsModel({
      load: () => undefined,
      save: () => undefined,
    });
    const entry = {
      workspacePath: '/repo',
      backend: {
        profile: { id: 'dsh', kind: 'dsh', name: 'DSH', command: 'dsh' },
        controller: {
          peekSnapshot: () => makeSnapshot({ session: { id: 's1', title: 'T1', running: true, hasOlder: false, loadingOlder: false, sync: 'live' } }),
          snapshot: () => makeSnapshot(),
        },
      },
    } as unknown as HostManagedEntry;

    const host = createBackendHostForProfile(
      {
        platform: {
          hostKind: 'vscode',
          extensionVersion: '0.0.0',
          globalState: makeMemoryStateStore(),
          workspaceState: makeMemoryStateStore(),
          secrets: { get: async () => undefined, store: async () => undefined, delete: async () => undefined },
          settings: { get: (_k: string, d?: unknown) => d, getHttpProxy: () => undefined },
          isWorkspaceTrusted: () => true,
          openExternal: async () => true,
          resolveExternalOrigin: async (o: string) => o,
          writeClipboard: async () => undefined,
          showMessage: async () => undefined,
          pickQuickItem: async () => undefined,
          pickOpenDialog: async () => [],
          withCancellableProgress: async (_t: string, fn: (p: { report: () => void }, s: AbortSignal) => Promise<unknown>) =>
            fn({ report: () => undefined }, new AbortController().signal),
          openHostSettings: async () => undefined,
          showLogs: () => undefined,
        } as never,
        storageRoot: '/tmp/halo-test',
        inWsl: false,
        processEnv: () => ({}),
        log: () => undefined,
        runtimeLog: () => undefined,
        getWorkspacePath: () => '/repo',
        defaultWorkspacePath: () => '/repo',
        getWorkspaceFolders: () => [{ path: '/repo', name: 'repo' }],
        getActive: () => entry,
        getManagedBackend: () => entry,
        getAllManagedForBackend: () => [entry],
        isBackendRunningTurn: () => false,
        mobileAwareWorkbench: noWorkbench,
        isAnyClientVisible: () => true,
        postForBackend: () => undefined,
        selectFolderCommand: async () => undefined,
        openExternalVoid: () => undefined,
        updateStatusBar: () => undefined,
        notifierFor: () => ({ observeSession: notifierObserve, observeRuntimeExit: () => undefined }) as never,
        readAppearance: () => ({}),
        readPreferences: () => ({ language: 'zh', includeActiveEditor: true, showTurnChanges: false }),
        backendsState: () => ({ items: [], active: 'dsh' }),
        projectsState: () => ({ currentPath: '/repo', recent: [], configs: {} }),
        extensionsState: () => ({ mcp: { items: [] }, skills: { items: [] }, plugins: { items: [] } }) as never,
        readEffectiveMcpServers: () => [],
        getInstalledSkills: () => [],
        resolveMcpServersForLaunch: async () => [],
        ensureBrowserMcpReady: async () => undefined,
        applyAppearancePatch: async () => undefined,
        applyPreferencesPatch: async () => undefined,
        pushBackends: () => undefined,
        pushUnifiedTabs,
        isSuppressTabSync: () => false,
        isUnifiedTabsRestored: () => true,
        unifiedTabs,
        lastBackendRunning,
        runningSessionKeys,
        checkpointKey: (b, s) => `${b}\u0000${s}`,
        sessionBoundWorkspace,
        checkpointsBySession,
        refreshSessionCheckpoints: async () => [],
        getHub: () => ({ observeSession, pushNow: () => undefined, checkGitStateNow: () => undefined }) as never,
        readWorkbenchStateSafe: () => ({
          overview: { waiting: [], todos: [], running: [], upcoming: [], unread: [] },
          artifacts: [],
          deletedArtifacts: [],
          schedules: [],
          agents: [],
          sessionGroups: [],
        }),
        availability: new Map(),
        installedVersions: new Map(),
        cachedExecutables: new Map(),
        persistEnvCache: () => undefined,
        accountsProviders: {
          sessionChannels: { commitDraftToSession: () => undefined, rekeySession: () => undefined },
          scopedProviderModels: { rekeySession: () => undefined, set: () => undefined, setBackendActive: () => undefined },
          channelFor: () => ({ mode: 'official' }),
          readProviders: () => [],
          readAccounts: () => [],
          providersState: () => ({ items: [], routingGroups: [] }),
          accountsState: () => ({ items: [], active: {} }),
          effectiveProviderFor: () => undefined,
          effectiveChannelFor: () => ({ mode: 'official' }),
          boundProviderSignatureFor: () => 'sig',
          channelSignatureFor: () => 'sig',
          currentSlotOwner: () => undefined,
          setLastActiveAntigravityAccountId: () => undefined,
          setLastActiveCodebuddyAccountId: () => undefined,
          readProtocolGatewayEnabled: () => false,
          isPerSessionProcessBackend: () => false,
          providerProxy: { origin: undefined, token: '', ensureStarted: async () => '', issueScopeToken: () => '' },
          pushProviders: () => undefined,
        } as never,
      },
      { id: 'dsh', kind: 'dsh', name: 'DSH', command: 'dsh' } as never,
      () => entry,
    );

    const onSessionObserve = host.controllerOptions!().onSessionObserve!;
    const obs = {
      sessionId: 's1',
      title: 'Session 1',
      running: true,
      sync: 'live',
      goalPhase: 'active' as const,
      interactionIds: ['i1'],
    };

    onSessionObserve(obs);
    expect(observeSession).toHaveBeenCalledTimes(1);
    expect(notifierObserve).toHaveBeenCalledTimes(1);
    expect(pushUnifiedTabs).toHaveBeenCalledTimes(1);

    // 相同观测字段重复到达（流式 33Hz 场景）：跳过 observeSession / notifier / pushUnifiedTabs
    onSessionObserve({ ...obs, interactionIds: ['i1'] });
    expect(observeSession).toHaveBeenCalledTimes(1);
    expect(notifierObserve).toHaveBeenCalledTimes(1);
    expect(pushUnifiedTabs).toHaveBeenCalledTimes(1);

    // 仅 goalPhase 变更：通知 hub 与 notifier，但不无谓推送 unifiedTabs
    onSessionObserve({ ...obs, goalPhase: 'paused' });
    expect(observeSession).toHaveBeenCalledTimes(2);
    expect(pushUnifiedTabs).toHaveBeenCalledTimes(1);

    // interactionIds 变更：触发 observeSession 与 pushUnifiedTabs
    onSessionObserve({ ...obs, goalPhase: 'paused', interactionIds: ['i1', 'i2'] });
    expect(observeSession).toHaveBeenCalledTimes(3);
    expect(pushUnifiedTabs).toHaveBeenCalledTimes(2);

    // 验证 sessionBoundWorkspace 上限为 128
    for (let i = 0; i < 140; i++) {
      onSessionObserve({
        sessionId: `sess-${i}`,
        title: `Title ${i}`,
        running: false,
        sync: 'live',
        interactionIds: [],
      });
    }
    expect(sessionBoundWorkspace.size).toBeLessThanOrEqual(128);
  });

  it('overviewBuilder only calls latestAssistantText when interactions.length > 0', () => {
    const latestAssistantText = vi.fn(() => 'latest markdown reply');
    const idleCtx: ActiveControllerContext = {
      backendId: 'dsh',
      backendName: 'DSH',
      workspacePath: '/repo',
      snapshot: makeSnapshot({ interactions: [] }),
      crossProjectSessions: [],
      latestAssistantText,
    };

    const emptyOverview = buildOverview({
      locale: 'zh',
      now: 1000,
      profiles: [],
      activeCtx: idleCtx,
      contexts: [idleCtx],
      sessionGroups: [],
      scheduleRules: [],
      runningRuleIds: new Set(),
      registryEntries: [],
      knownProjectPaths: ['/repo'],
      isHiddenSession: () => false,
      isDeletedSession: () => false,
    });
    expect(emptyOverview.waiting).toHaveLength(0);
    expect(latestAssistantText).not.toHaveBeenCalled();

    const waitingCtx: ActiveControllerContext = {
      ...idleCtx,
      snapshot: makeSnapshot({ interactions: [sampleApproval] }),
    };
    const waitingOverview = buildOverview({
      locale: 'zh',
      now: 1000,
      profiles: [],
      activeCtx: waitingCtx,
      contexts: [waitingCtx],
      sessionGroups: [],
      scheduleRules: [],
      runningRuleIds: new Set(),
      registryEntries: [],
      knownProjectPaths: ['/repo'],
      isHiddenSession: () => false,
      isDeletedSession: () => false,
    });
    expect(waitingOverview.waiting).toHaveLength(1);
    expect(waitingOverview.waiting[0]?.lastAssistantText).toBe('latest markdown reply');
    expect(latestAssistantText).toHaveBeenCalledTimes(1);
  });

  it('ViewPublisher skips JSON.stringify for unchanged slice references and caches deriveTurns', () => {
    const posted: HostToWebview[] = [];
    const pub = new ViewPublisher((msg) => posted.push(msg));
    const baseView = makeControllerView();

    pub.reset(baseView);
    const stringifySpy = vi.spyOn(JSON, 'stringify');

    // 所有切片引用均未变：零次 JSON.stringify，零次 post
    pub.publish(baseView);
    expect(stringifySpy).not.toHaveBeenCalled();
    expect(posted).toHaveLength(0);

    // 仅 workspace 引用变化：只序列化 workspace 一个切片
    const nextWorkspace = { dirtyFiles: 2 };
    pub.publish({ ...baseView, workspace: nextWorkspace });
    expect(stringifySpy).toHaveBeenCalledTimes(1);
    expect(stringifySpy).toHaveBeenCalledWith(nextWorkspace);
    expect(posted).toEqual([{ type: 'workspace', payload: nextWorkspace, sessionKey: 's1' }]);
  });

  it('EditorContext.state() uses activeEditorSummary() without invoking activeEditor()', () => {
    const activeEditor = vi.fn(() => ({
      path: '/repo/a.ts',
      languageId: 'typescript',
      selection: { startLine: 2, endLine: 5, text: 'secret', diagnostics: ['2: error: boom'] },
    }));
    const activeEditorSummary = vi.fn(() => ({
      kind: 'selection' as const,
      path: '/repo/a.ts',
      startLine: 2,
      endLine: 5,
    }));

    const wb: WorkbenchWithSummary = { ...noWorkbench, activeEditor, activeEditorSummary };
    const ctx = new EditorContext(
      () => wb,
      () => true,
      () => '/repo',
    );

    const state = ctx.state();
    expect(activeEditorSummary).toHaveBeenCalledTimes(1);
    expect(activeEditor).not.toHaveBeenCalled();
    expect(state.active).toEqual({
      kind: 'selection',
      path: 'a.ts',
      startLine: 2,
      endLine: 5,
      key: 's:/repo/a.ts:2-5',
    });

    // 无活动编辑器时返回 undefined 也不回退到 activeEditor()
    activeEditorSummary.mockReturnValueOnce(undefined as never);
    expect(ctx.state().active).toBeUndefined();
    expect(activeEditor).not.toHaveBeenCalled();

    // 未实现 activeEditorSummary 时兼容回退 activeEditor()
    const fallbackCtx = new EditorContext(
      () => ({ ...noWorkbench, activeEditor }),
      () => true,
      () => '/repo',
    );
    expect(fallbackCtx.state().active?.path).toBe('a.ts');
    expect(activeEditor).toHaveBeenCalledTimes(1);
  });

  it('AsyncQueue preserves FIFO order across compaction and handles undefined items', async () => {
    const q = new AsyncQueue<number | undefined>();
    const expected: Array<number | undefined> = [];
    const actual: Array<number | undefined> = [];
    const iter = q[Symbol.asyncIterator]();

    for (let i = 0; i < 150; i++) {
      const val = i % 10 === 0 ? undefined : i;
      q.push(val);
      expected.push(val);
      if (i % 3 === 0) {
        const res = await iter.next();
        expect(res.done).toBe(false);
        actual.push(res.value);
      }
    }
    q.end();
    while (true) {
      const res = await iter.next();
      if (res.done) break;
      actual.push(res.value);
    }
    expect(actual).toEqual(expected);
  });

  it('applyStreamChunk avoids cloning Map for unrecognized chunk types', () => {
    const blocks = new Map<number, LiveBlock>([[0, { kind: 'text', text: 'hi' }]]);
    expect(applyStreamChunk(blocks, { type: 'block-start', index: 0 })).toBe(blocks);
    expect(applyStreamChunk(blocks, { type: 'usage', index: 0 })).toBe(blocks);
    expect(applyStreamChunk(blocks, { type: 'finish', index: 0 })).toBe(blocks);
    const updated = applyStreamChunk(blocks, { type: 'text-delta', index: 0, text: '!' });
    expect(updated).not.toBe(blocks);
    expect(updated.get(0)?.text).toBe('hi!');
  });

  it('SessionJournal caches events snapshot lazily across burst writes without mutating prior snapshots', () => {
    const journal = new SessionJournal();
    journal.accept({
      type: 'snapshot',
      header: { id: 's1', version: 4, createdAt: 0 },
      cursor: 0,
      records: [],
      hasMore: false,
      projections: {},
      assistantStream: { revision: 0 },
    });
    const empty1 = journal.events;
    const empty2 = journal.events;
    expect(empty1).toBe(empty2);

    journal.accept({ type: 'event', event: { type: 'step/start', seq: 1, time: 1, data: {} } });
    journal.accept({ type: 'event', event: { type: 'step/end', seq: 2, time: 2, data: {} } });
    expect(empty1).toHaveLength(0);

    const after1 = journal.events;
    const after2 = journal.events;
    expect(after1).toBe(after2);
    expect(after1).not.toBe(empty1);
    expect(after1.map((e) => e.seq)).toEqual([1, 2]);
  });

  it('ImTurnTracker prunes removed items on non-reset patch and skips observation when disabled', async () => {
    const finish = vi.fn(async () => undefined);
    const update = vi.fn(async () => undefined);
    let enabled = true;
    const tracker = new ImTurnTracker({
      locale: () => 'en',
      isWindowFocused: () => true,
      getSnapshot: () => undefined,
      ensureBackendStarted: () => undefined,
      dispatchMessage: () => undefined,
      getAdapters: () => new Map(),
      getLastActiveCtx: () => undefined,
      getBoundUsers: () => [],
      log: () => undefined,
      now: () => 1000,
      isEnabled: () => enabled,
    });

    const adapter = {
      beginReply: async () => ({ update, finish }),
      sendMessage: async () => undefined,
      getStatus: () => ({ status: 'connected' as const }),
    };

    await tracker.handleChatPrompt(
      adapter as never,
      {
        platform: 'telegram',
        chatId: 'c1',
        userId: 'u1',
        text: 'go',
        replyContext: { chatId: 'c1' },
      } as never,
      'go',
    );

    tracker.observeHostMessage({
      type: 'items',
      payload: {
        sessionKey: 's1',
        reset: false,
        order: ['old', 'new'],
        upsert: [
          { kind: 'assistant', id: 'old', markdown: 'old text', streaming: true },
          { kind: 'assistant', id: 'new', markdown: 'new text', streaming: true },
        ],
      },
    });
    // 移除 old 后仅保留 new
    tracker.observeHostMessage({
      type: 'items',
      payload: {
        sessionKey: 's1',
        reset: false,
        order: ['new'],
        upsert: [],
      },
    });
    const mirrored = (tracker as unknown as { mirroredItems: Map<string, Item> }).mirroredItems;
    expect(mirrored.has('old')).toBe(false);
    expect(mirrored.has('new')).toBe(true);

    tracker.finalizeActiveReplySilently();
    enabled = false;
    tracker.observeHostMessage({
      type: 'items',
      payload: {
        sessionKey: 's1',
        reset: true,
        order: ['should-ignore'],
        upsert: [{ kind: 'assistant', id: 'should-ignore', markdown: 'ignored', streaming: false }],
      },
    });
    expect(mirrored.has('should-ignore')).toBe(false);
    tracker.dispose();
  });

  it('ClientHub gates high-frequency broadcasts to hidden mobile clients and marks them dirty', () => {
    const mobileReceived: HostToWebview[] = [];
    const onClientVisible = vi.fn();
    const hub = new ClientHub({
      hostKind: 'vscode',
      postToIde: () => undefined,
      isIdeVisible: () => true,
      onClientVisible,
    });
    hub.registerClient({
      id: 'm1',
      surface: 'mobile-web',
      scope: 'operate',
      visible: false,
      send: (msg) => mobileReceived.push(msg),
    });

    hub.broadcast({ type: 'items', payload: { sessionKey: 's1', reset: false, order: [], upsert: [] } });
    hub.broadcast({
      type: 'workbench',
      payload: {
        overview: { waiting: [], todos: [], running: [], upcoming: [], unread: [] },
        artifacts: [],
        deletedArtifacts: [],
        schedules: [],
        agents: [],
        sessionGroups: [],
      },
    });
    hub.broadcast({ type: 'toast', payload: { level: 'info', text: 'still delivered' } });

    expect(mobileReceived.map((m) => m.type)).toEqual(['toast']);

    hub.setClientVisible('m1', true);
    expect(onClientVisible).toHaveBeenCalledWith('m1');
  });

  it('ChatViewProvider gates high-frequency posts while hidden and requests ready on reveal', () => {
    const posted: HostToWebview[] = [];
    let visibilityListener: (() => void) | undefined;
    const view = {
      visible: false,
      webview: {
        options: {} as unknown,
        html: '',
        cspSource: 'vscode-webview://csp',
        asWebviewUri: (uri: unknown) => uri,
        postMessage: (m: HostToWebview) => {
          posted.push(m);
          return Promise.resolve(true);
        },
        onDidReceiveMessage: () => ({ dispose() {} }),
      },
      onDidDispose: () => ({ dispose() {} }),
      onDidChangeVisibility: (fn: () => void) => {
        visibilityListener = fn;
        return { dispose() {} };
      },
    };
    const host = { onMessage: vi.fn(), onViewVisible: vi.fn(), log: vi.fn() };
    const provider = new ChatViewProvider(Uri.file('/ext') as never, host);
    provider.resolveWebviewView(view as never);

    provider.post({ type: 'items', payload: { sessionKey: 's1', reset: false, order: [], upsert: [] } });
    provider.post({ type: 'toast', payload: { level: 'info', text: 'hi' } });
    expect(posted.map((m) => m.type)).toEqual(['toast']);

    view.visible = true;
    visibilityListener?.();
    expect(host.onMessage).toHaveBeenCalledWith({ type: 'ready', payload: {} });
  });

  it('WorkbenchHub reuses activeCtx, debounces schedulePush at 150ms, and deduplicates identical state', () => {
    vi.useFakeTimers();
    const posted: WorkbenchState[] = [];
    const activeCtx: ActiveControllerContext = {
      backendId: 'dsh',
      backendName: 'DSH',
      workspacePath: '/repo',
      snapshot: makeSnapshot(),
      crossProjectSessions: [],
      latestAssistantText: () => undefined,
    };
    const backendContext = vi.fn(() => activeCtx);
    const liveContexts = vi.fn((reuseActive?: ActiveControllerContext) => (reuseActive ? [reuseActive] : [activeCtx]));
    const hub = new WorkbenchHub({
      globalState: makeMemoryStateStore(),
      runner: { run: async () => ({ status: 'succeeded' as const }) } as never,
      locale: () => 'zh',
      isWorkspaceTrusted: () => true,
      isWebviewVisible: () => true,
      workspacePath: () => '/repo',
      projects: () => ({ currentPath: '/repo', recent: [], configs: {} }),
      profiles: () => [],
      schedulePermission: () => 'read-only',
      activeContext: () => activeCtx,
      liveContexts,
      backendContext,
      switchProjectAndBackend: async () => undefined,
      startProgrammaticSession: async () => undefined,
      switchSessionInActive: async () => undefined,
      openNewSessionInActive: async () => undefined,
      post: (m) => {
        if (m.type === 'workbench') posted.push(m.payload);
      },
      focusView: () => Promise.resolve(),
      openPanel: () => undefined,
      log: () => undefined,
      enableTimer: false,
      enableGitWatch: false,
    });

    hub.observeSession({ sessionId: 's1', title: 'S1', running: true, sync: 'live', interactionIds: [] }, 'dsh');
    expect(backendContext).not.toHaveBeenCalled();

    vi.advanceTimersByTime(100);
    expect(posted).toHaveLength(0);
    vi.advanceTimersByTime(50);
    expect(posted).toHaveLength(1);
    expect(liveContexts).toHaveBeenCalledWith(activeCtx);

    // 相同状态不重复广播
    hub.pushNow();
    expect(posted).toHaveLength(1);
    hub.dispose();
  });

  it('onSessionObserve propagates turnAborted, goalObjective, and identical titles across session switches', () => {
    const observeSession = vi.fn();
    const unifiedTabs = new UnifiedTabsModel({
      load: () => undefined,
      save: () => undefined,
    });
    const updateCachedTitle = vi.spyOn(unifiedTabs, 'updateCachedTitle');
    const entry = {
      workspacePath: '/repo',
      backend: {
        profile: { id: 'dsh', kind: 'dsh', name: 'DSH', command: 'dsh' },
        controller: {
          peekSnapshot: () => makeSnapshot({ session: { id: 's1', title: 'Same Title', running: false, hasOlder: false, loadingOlder: false, sync: 'live' } }),
          snapshot: () => makeSnapshot(),
        },
      },
    } as unknown as HostManagedEntry;

    const host = createBackendHostForProfile(
      {
        platform: {
          hostKind: 'vscode',
          extensionVersion: '0.0.0',
          globalState: makeMemoryStateStore(),
          workspaceState: makeMemoryStateStore(),
          secrets: { get: async () => undefined, store: async () => undefined, delete: async () => undefined },
          settings: { get: (_k: string, d?: unknown) => d, getHttpProxy: () => undefined },
          isWorkspaceTrusted: () => true,
          openExternal: async () => true,
          resolveExternalOrigin: async (o: string) => o,
          writeClipboard: async () => undefined,
          showMessage: async () => undefined,
          pickQuickItem: async () => undefined,
          pickOpenDialog: async () => [],
          withCancellableProgress: async (_t: string, fn: (p: { report: () => void }, s: AbortSignal) => Promise<unknown>) =>
            fn({ report: () => undefined }, new AbortController().signal),
          openHostSettings: async () => undefined,
          showLogs: () => undefined,
        } as never,
        storageRoot: '/tmp/halo-test',
        inWsl: false,
        processEnv: () => ({}),
        log: () => undefined,
        runtimeLog: () => undefined,
        getWorkspacePath: () => '/repo',
        defaultWorkspacePath: () => '/repo',
        getWorkspaceFolders: () => [{ path: '/repo', name: 'repo' }],
        getActive: () => entry,
        getManagedBackend: () => entry,
        getAllManagedForBackend: () => [entry],
        isBackendRunningTurn: () => false,
        mobileAwareWorkbench: noWorkbench,
        isAnyClientVisible: () => true,
        postForBackend: () => undefined,
        selectFolderCommand: async () => undefined,
        openExternalVoid: () => undefined,
        updateStatusBar: () => undefined,
        notifierFor: () => ({ observeSession: () => undefined, observeRuntimeExit: () => undefined }) as never,
        readAppearance: () => ({}),
        readPreferences: () => ({ language: 'zh', includeActiveEditor: true, showTurnChanges: false }),
        backendsState: () => ({ items: [], active: 'dsh' }),
        projectsState: () => ({ currentPath: '/repo', recent: [], configs: {} }),
        extensionsState: () => ({ mcp: { items: [] }, skills: { items: [] }, plugins: { items: [] } }) as never,
        readEffectiveMcpServers: () => [],
        getInstalledSkills: () => [],
        resolveMcpServersForLaunch: async () => [],
        ensureBrowserMcpReady: async () => undefined,
        applyAppearancePatch: async () => undefined,
        applyPreferencesPatch: async () => undefined,
        pushBackends: () => undefined,
        pushUnifiedTabs: () => undefined,
        isSuppressTabSync: () => false,
        isUnifiedTabsRestored: () => true,
        unifiedTabs,
        lastBackendRunning: new Map(),
        runningSessionKeys: new Set(),
        checkpointKey: (b, s) => `${b}\u0000${s}`,
        sessionBoundWorkspace: new Map(),
        checkpointsBySession: new Map(),
        refreshSessionCheckpoints: async () => [],
        getHub: () => ({ observeSession, pushNow: () => undefined, checkGitStateNow: () => undefined }) as never,
        readWorkbenchStateSafe: () => ({
          overview: { waiting: [], todos: [], running: [], upcoming: [], unread: [] },
          artifacts: [],
          deletedArtifacts: [],
          schedules: [],
          agents: [],
          sessionGroups: [],
        }),
        availability: new Map(),
        installedVersions: new Map(),
        cachedExecutables: new Map(),
        persistEnvCache: () => undefined,
        accountsProviders: {
          sessionChannels: { commitDraftToSession: () => undefined, rekeySession: () => undefined },
          scopedProviderModels: { rekeySession: () => undefined, set: () => undefined, setBackendActive: () => undefined },
          channelFor: () => ({ mode: 'official' }),
          readProviders: () => [],
          readAccounts: () => [],
          providersState: () => ({ items: [], routingGroups: [] }),
          accountsState: () => ({ items: [], active: {} }),
          effectiveProviderFor: () => undefined,
          effectiveChannelFor: () => ({ mode: 'official' }),
          boundProviderSignatureFor: () => 'sig',
          channelSignatureFor: () => 'sig',
          currentSlotOwner: () => undefined,
          setLastActiveAntigravityAccountId: () => undefined,
          setLastActiveCodebuddyAccountId: () => undefined,
          readProtocolGatewayEnabled: () => false,
          isPerSessionProcessBackend: () => false,
          providerProxy: { origin: undefined, token: '', ensureStarted: async () => '', issueScopeToken: () => '' },
          pushProviders: () => undefined,
        } as never,
      },
      { id: 'dsh', kind: 'dsh', name: 'DSH', command: 'dsh' } as never,
      () => entry,
    );

    const onSessionObserve = host.controllerOptions!().onSessionObserve!;
    onSessionObserve({
      sessionId: 's1',
      title: 'Same Title',
      running: false,
      sync: 'live',
      turnAborted: false,
      goalPhase: 'active',
      goalObjective: 'Goal A',
      interactionIds: [],
    });
    expect(observeSession).toHaveBeenCalledTimes(1);
    expect(updateCachedTitle).toHaveBeenLastCalledWith('dsh', 's1', 'Same Title');

    // 仅 turnAborted 变更必须穿透去重
    onSessionObserve({
      sessionId: 's1',
      title: 'Same Title',
      running: false,
      sync: 'live',
      turnAborted: true,
      goalPhase: 'active',
      goalObjective: 'Goal A',
      interactionIds: [],
    });
    expect(observeSession).toHaveBeenCalledTimes(2);

    // 仅 goalObjective 变更必须穿透去重
    onSessionObserve({
      sessionId: 's1',
      title: 'Same Title',
      running: false,
      sync: 'live',
      turnAborted: true,
      goalPhase: 'active',
      goalObjective: 'Goal B',
      interactionIds: [],
    });
    expect(observeSession).toHaveBeenCalledTimes(3);

    // 切换至标题完全相同的新会话仍须更新缓存标题
    onSessionObserve({
      sessionId: 's2',
      title: 'Same Title',
      running: false,
      sync: 'live',
      turnAborted: true,
      goalPhase: 'active',
      goalObjective: 'Goal B',
      interactionIds: [],
    });
    expect(updateCachedTitle).toHaveBeenLastCalledWith('dsh', 's2', 'Same Title');
  });

  it('HarnessHostRuntime unicast ready uses peekSnapshot() without resetting publisher and resyncs split paneUpdate + sessionRev', async () => {
    const ideMessages: HostToWebview[] = [];
    const settingsMap = new Map<string, unknown>([['defaultBackend', 'dsh']]);
    const platform: HostPlatform = {
      hostKind: 'vscode',
      extensionVersion: '0.0.0',
      storageRoot: '/tmp/halo-host-test',
      globalState: makeMemoryStateStore(),
      workspaceState: makeMemoryStateStore(),
      secrets: {
        get: async () => undefined,
        store: async () => undefined,
        delete: async () => undefined,
        onDidChange: () => () => undefined,
      },
      settings: {
        get: <T>(key: string, defaultValue: T) =>
          (settingsMap.has(key) ? settingsMap.get(key) : defaultValue) as T,
        update: async (key: string, value: unknown) => {
          if (value === undefined) settingsMap.delete(key);
          else settingsMap.set(key, value);
        },
        getHttpProxy: () => undefined,
        onDidChange: () => () => undefined,
      },
      workbench: noWorkbench,
      envLanguage: () => 'zh-cn',
      workspaceFolders: () => [{ path: '/repo', name: 'repo' }],
      isWorkspaceTrusted: () => true,
      onDidGrantWorkspaceTrust: () => () => undefined,
      isWindowFocused: () => true,
      isWebviewVisible: () => true,
      postToWebview: (msg) => ideMessages.push(msg),
      focusChatView: async () => undefined,
      openWorkbenchPanel: () => undefined,
      onStatusUpdate: () => undefined,
      openExternal: async () => true,
      resolveExternalOrigin: async (o) => o,
      writeClipboard: async () => undefined,
      showMessage: async () => undefined,
      pickQuickItem: async () => undefined,
      pickOpenDialog: async () => [],
      withCancellableProgress: async (_t, fn) => fn(() => undefined),
      openHostSettings: () => undefined,
      runInTerminal: async () => undefined,
      openProjectWindow: async () => undefined,
      showLogs: () => undefined,
      log: () => undefined,
      runtimeLog: () => undefined,
    };

    const sessionsByBackend = new Map<string, HostSnapshot['session']>();
    const postsByBackend = new Map<string, (msg: HostToWebview) => void>();
    const observeByBackend = new Map<string, NonNullable<ReturnType<NonNullable<BackendHost['controllerOptions']>>['onSessionObserve']>>();
    const sharedItems: Item[] = [{ id: 'u1', kind: 'user', text: 'hello' }];
    const sharedInteractions: PendingInteraction[] = [];
    const snapshotCalls = vi.fn();
    const peekCalls = vi.fn();
    const handleCalls = vi.fn();

    const makeBackend = (profile: BackendProfile, host: BackendHost): RunningBackend => {
      const opts = host.controllerOptions!();
      postsByBackend.set(profile.id, opts.post);
      if (opts.onSessionObserve) observeByBackend.set(profile.id, opts.onSessionObserve as never);
      const getSession = (): HostSnapshot['session'] =>
        sessionsByBackend.get(profile.id) ?? {
          id: `${profile.id}-s1`,
          title: `Session ${profile.id}`,
          running: false,
          hasOlder: false,
          loadingOlder: false,
          sync: 'live',
        };
      const controller: ChatBackendController = {
        handle: async (msg) => {
          handleCalls(profile.id, msg);
          if (msg.type === 'ready') {
            opts.post({ type: 'snapshot', payload: controller.snapshot() });
          }
        },
        snapshot: () => {
          snapshotCalls(profile.id);
          const session = getSession();
          return makeSnapshot({
            session,
            items: sharedItems,
            interactions: sharedInteractions,
            tabs: { items: [{ key: `${profile.id}:s1`, sessionId: session.id, title: session.title, running: false }], active: `${profile.id}:s1` },
          });
        },
        peekSnapshot: () => {
          peekCalls(profile.id);
          const session = getSession();
          return makeSnapshot({
            session,
            items: sharedItems,
            interactions: sharedInteractions,
            tabs: { items: [{ key: `${profile.id}:s1`, sessionId: session.id, title: session.title, running: false }], active: `${profile.id}:s1` },
          });
        },
        modelState: () => ({ options: [] }),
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
        configureApiKey: async () => undefined,
        setRuntimeStatus: () => undefined,
        dispose: () => undefined,
      };
      return {
        profile,
        controller,
        currentStatus: () => ({ kind: 'connected', version: '1.0.0', newerThanTested: false }),
        start: async () => undefined,
        stop: async () => undefined,
        restart: async () => undefined,
      } as unknown as RunningBackend;
    };

    const runtime = createHarnessHostRuntime(platform, { createBackend: makeBackend });
    try {
      await new Promise((r) => setTimeout(r, 30));

      // 首次 ready 建立初始状态
      runtime.handleWebviewMessage({ type: 'ready', payload: {} });
      await new Promise((r) => setTimeout(r, 20));
      snapshotCalls.mockClear();
      peekCalls.mockClear();
      handleCalls.mockClear();

      // 再次 ready（unicast）：走 peekSnapshot()，绝不调用 controller.snapshot() / handle('ready')
      ideMessages.length = 0;
      runtime.handleWebviewMessage({ type: 'ready', payload: {} });
      await new Promise((r) => setTimeout(r, 10));
      expect(peekCalls).toHaveBeenCalled();
      expect(snapshotCalls).not.toHaveBeenCalled();
      expect(handleCalls).not.toHaveBeenCalled();
      expect(ideMessages.filter((m) => m.type === 'snapshot')).toHaveLength(1);

      // 切换 active 到 claude，保留 dsh 标签在后台作为非活动 split pane
      const firstTabsSnap = [...ideMessages].reverse().find((m) => m.type === 'snapshot');
      const dshTabKey =
        firstTabsSnap?.type === 'snapshot' ? firstTabsSnap.payload.tabs.items[0]?.key : undefined;
      expect(dshTabKey).toBeTruthy();

      // 绑定 dsh 会话后新建第二个标签并切到 claude，使 dshTabKey 作为非活动后台 split tab 保留
      observeByBackend.get('dsh')?.({
        sessionId: 'dsh-s1',
        title: 'Session dsh',
        running: false,
        sync: 'live',
        interactionIds: [],
      });
      await new Promise((r) => setTimeout(r, 10));
      runtime.handleWebviewMessage({ type: 'newSession', payload: {} });
      await new Promise((r) => setTimeout(r, 20));
      runtime.handleWebviewMessage({ type: 'selectBackend', payload: { id: 'claude' } });
      await new Promise((r) => setTimeout(r, 30));
      const tabsAfterSelect = [...ideMessages].reverse().find((m) => m.type === 'tabs');
      expect(tabsAfterSelect?.type === 'tabs' ? tabsAfterSelect.payload.active : undefined).not.toBe(dshTabKey);
      expect(postsByBackend.has('claude')).toBe(true);

      // 注册 dsh split tab
      ideMessages.length = 0;
      runtime.handleWebviewMessage({ type: 'setSplitTabs', payload: { tabKeys: [dshTabKey!] } });
      expect(ideMessages.filter((m) => m.type === 'paneUpdate')).toHaveLength(1);

      // 关闭后再重开同一 split tab：force=true 必须再次发出 paneUpdate
      ideMessages.length = 0;
      runtime.handleWebviewMessage({ type: 'setSplitTabs', payload: { tabKeys: [] } });
      runtime.handleWebviewMessage({ type: 'setSplitTabs', payload: { tabKeys: [dshTabKey!] } });
      expect(ideMessages.filter((m) => m.type === 'paneUpdate')).toHaveLength(1);

      // ready resync 时重发活跃 split tab 的 paneUpdate
      ideMessages.length = 0;
      runtime.handleWebviewMessage({ type: 'ready', payload: {} });
      await new Promise((r) => setTimeout(r, 10));
      expect(ideMessages.filter((m) => m.type === 'paneUpdate')).toHaveLength(1);

      // 仅 dsh session.failure 变更（items / running / title / sync 全不变）：sessionRev 自增必须穿透缓存发出 paneUpdate
      const nextDshSession: HostSnapshot['session'] = {
        id: 'dsh-s1',
        title: 'Session dsh',
        running: false,
        hasOlder: false,
        loadingOlder: false,
        sync: 'live',
        failure: 'boom',
      };
      sessionsByBackend.set('dsh', nextDshSession);
      ideMessages.length = 0;
      postsByBackend.get('dsh')?.({ type: 'session', sessionKey: 'dsh-s1', payload: nextDshSession });
      const afterSessionPanes = ideMessages.filter((m) => m.type === 'paneUpdate');
      expect(afterSessionPanes).toHaveLength(1);
      if (afterSessionPanes[0]?.type === 'paneUpdate') {
        expect(afterSessionPanes[0].payload.session.failure).toBe('boom');
      }
    } finally {
      await runtime.dispose();
    }
  });
});
