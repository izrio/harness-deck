import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  encodeRelayFramePayload,
  type ChromeRelayState,
  type HostSnapshot,
  type Item,
  type MemoryState,
  type OrchestrationBriefingView,
} from '@harness-deck/shared';
import * as browserI18n from '../src/i18n/browser.ts';
import * as chatI18n from '../src/i18n/chat.ts';
import * as circleI18n from '../src/i18n/circle.ts';
import * as coreI18n from '../src/i18n/core.ts';
import * as gatewayGovernanceI18n from '../src/i18n/gatewayGovernance.ts';
import * as remoteI18n from '../src/i18n/remote.ts';
import * as settingsI18n from '../src/i18n/settings.ts';
import * as settingsIntegrationsI18n from '../src/i18n/settingsIntegrations.ts';
import * as workbenchI18n from '../src/i18n/workbench.ts';
import * as workbenchDevtoolsI18n from '../src/i18n/workbenchDevtools.ts';
import {
  applyHostMessage,
  clearOrchestrationBriefingLocal,
  getLastVanishGuardIds,
  getState,
  getVanishGuardCount,
  getVanishGuardDiagnostics,
  openSettingsPage,
  resetStoreForTests,
  setChromeRelayLocal,
  setMemoryIncognitoLocal,
  setMemoryLocal,
  setOrchestrationBriefingLocal,
} from '../src/store.ts';
import { LinkDropJournal } from '../src/lib/hedgedDial.ts';
import {
  ConnectionSupervisor,
  clearLinkDropJournal,
  getRecentDropsCount,
  getRecentLinkDrops,
  getTransportTelemetrySnapshot,
  raceFallbackRoute,
  type SocketLike,
} from '../src/transport.ts';
import { makeSnapshot, mockVsCodeApi } from './setup.ts';

const vscode = mockVsCodeApi();

beforeEach(() => {
  vscode.reset();
  resetStoreForTests();
  clearLinkDropJournal();
});

afterEach(() => {
  vi.restoreAllMocks();
});

function createMockSocket(): SocketLike {
  return {
    readyState: 1,
    send: () => undefined,
    close: () => undefined,
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
  };
}

function extractPlaceholders(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(/\{(\d+)(?::[^|{}]*\|[^|{}]*)?\}/gu)) {
    found.add(`{${match[1]}}`);
  }
  if (text.includes('{agent}')) {
    found.add('{agent}');
  }
  return [...found].sort();
}

describe('Store ThreadStateLedger & VanishGuard (P0-3)', () => {
  it('陈旧 snapshot（snapshotAt 早于 liveWrite）不会抹掉实时 items 增量', () => {
    const baseAt = 10_000;
    const u1: Item = { kind: 'user', id: 'u1', text: 'first' };
    const a1: Item = { kind: 'assistant', id: 'a1', markdown: 'streaming reply', streaming: true };

    applyHostMessage({
      type: 'snapshot',
      payload: makeSnapshot({
        session: { id: 'sess-1', title: 'S1', running: true, hasOlder: false, loadingOlder: false, sync: 'live' },
        items: [u1],
        snapshotAt: baseAt,
      }),
    });
    expect(getState().items).toEqual([u1]);

    // 实时增量写入 a1（liveWriteAt = Date.now() >> baseAt）
    applyHostMessage({
      type: 'items',
      payload: {
        sessionKey: 'sess-1',
        reset: false,
        order: ['u1', 'a1'],
        upsert: [a1],
      },
    });
    expect(getState().items).toEqual([u1, a1]);

    // 陈旧 snapshot 仅携带 [u1]
    applyHostMessage({
      type: 'snapshot',
      payload: makeSnapshot({
        session: { id: 'sess-1', title: 'S1', running: true, hasOlder: false, loadingOlder: false, sync: 'live' },
        items: [u1],
        snapshotAt: baseAt + 1,
      }),
    });
    expect(getState().items).toEqual([u1, a1]);
    expect(getVanishGuardCount()).toBe(0);
  });

  it('陈旧 reset 补丁降级合并，保留实时写入条目', () => {
    const u1: Item = { kind: 'user', id: 'u1', text: 'prompt' };
    const a1: Item = { kind: 'assistant', id: 'a1', markdown: 'live chunk', streaming: true };

    applyHostMessage({
      type: 'snapshot',
      payload: makeSnapshot({
        session: { id: 'sess-1', title: 'S1', running: true, hasOlder: false, loadingOlder: false, sync: 'live' },
        items: [u1],
        snapshotAt: 1_000,
      }),
    });
    applyHostMessage({
      type: 'items',
      payload: { sessionKey: 'sess-1', reset: false, order: ['u1', 'a1'], upsert: [a1] },
    });

    // 早于 liveWriteAt 的 reset 被降级保护
    applyHostMessage({
      type: 'items',
      payload: {
        sessionKey: 'sess-1',
        reset: true,
        order: ['u1'],
        upsert: [u1],
        reason: 'reset',
        snapshotAt: 2_000,
      },
    });
    expect(getState().items).toEqual([u1, a1]);
  });

  it('合法 switch 切换会话正常替换列表且不触发 VanishGuard', () => {
    const u1: Item = { kind: 'user', id: 'u1', text: 'session 1' };
    const u2: Item = { kind: 'user', id: 'u2', text: 'session 2' };
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    applyHostMessage({
      type: 'snapshot',
      payload: makeSnapshot({
        session: { id: 'sess-1', title: 'S1', running: false, hasOlder: false, loadingOlder: false, sync: 'live' },
        items: [u1],
      }),
    });
    applyHostMessage({
      type: 'snapshot',
      payload: makeSnapshot({
        session: { id: 'sess-2', title: 'S2', running: false, hasOlder: false, loadingOlder: false, sync: 'live' },
        items: [u2],
      }),
    });

    expect(getState().sessionKey).toBe('sess-2');
    expect(getState().items).toEqual([u2]);
    expect(getVanishGuardCount()).toBe(0);
    expect(getLastVanishGuardIds()).toEqual([]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('同会话 sync 快照意外丢失条目时触发 VanishGuard 自愈、告警并递增诊断计数', () => {
    const u1: Item = { kind: 'user', id: 'u1', text: 'keep me' };
    const a1: Item = { kind: 'assistant', id: 'a1', markdown: 'must not vanish', streaming: false };
    const u2: Item = { kind: 'user', id: 'u2', text: 'tail' };
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    applyHostMessage({
      type: 'snapshot',
      payload: makeSnapshot({
        session: { id: 'sess-1', title: 'S1', running: false, hasOlder: false, loadingOlder: false, sync: 'live' },
        items: [u1, a1, u2],
        snapshotAt: 100,
      }),
    });
    expect(getState().items).toEqual([u1, a1, u2]);

    // 无时间戳证明的裸 sync 快照意外缺失 a1（不得绕过 VanishGuard）
    applyHostMessage({
      type: 'snapshot',
      payload: makeSnapshot({
        session: { id: 'sess-1', title: 'S1', running: false, hasOlder: false, loadingOlder: false, sync: 'live' },
        items: [u1, u2],
      }),
    });

    expect(getState().items).toEqual([u1, a1, u2]);
    expect(getState().vanishGuardHits).toBe(1);
    expect(getVanishGuardCount()).toBe(1);
    expect(getLastVanishGuardIds()).toEqual(['a1']);
    expect(getVanishGuardDiagnostics()).toEqual({ count: 1, lastIds: ['a1'] });
    expect(warnSpy).toHaveBeenCalledWith(
      '[Halo VanishGuard]',
      expect.objectContaining({
        source: 'snapshot',
        sessionKey: 'sess-1',
        reason: 'sync',
        vanishedIds: ['a1'],
        totalHits: 1,
      }),
    );

    resetStoreForTests();
    expect(getVanishGuardCount()).toBe(0);
    expect(getLastVanishGuardIds()).toEqual([]);
    expect(getState().vanishGuardHits).toBe(0);
  });

  it('同会话冷启动占位 cold-send-1 被带较新 snapshotAt 的 snapshot 替换后，不触发 VanishGuard 且无重复幽灵消息', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const coldPlaceholder: Item = { kind: 'user', id: 'cold-send-1', text: 'hello world' };
    const realUserMsg: Item = { kind: 'user', id: 'real-u1', text: 'hello world' };
    const assistantReply: Item = { kind: 'assistant', id: 'real-a1', markdown: 'hi!', streaming: false };

    // 1. 冷启动时先展示带 cold-send-1 占位的快照
    applyHostMessage({
      type: 'snapshot',
      payload: makeSnapshot({
        session: { id: 'sess-cold', title: 'Cold', running: true, hasOlder: false, loadingOlder: false, sync: 'live' },
        items: [coldPlaceholder],
        snapshotAt: 1_000,
      }),
    });
    expect(getState().items).toEqual([coldPlaceholder]);

    // 2. 后端连接后推送带较新 snapshotAt 的权威快照，用真实消息替换冷启动占位
    applyHostMessage({
      type: 'snapshot',
      payload: makeSnapshot({
        session: { id: 'sess-cold', title: 'Cold', running: false, hasOlder: false, loadingOlder: false, sync: 'live' },
        items: [realUserMsg, assistantReply],
        snapshotAt: 2_000,
      }),
    });

    expect(getState().items).toEqual([realUserMsg, assistantReply]);
    expect(getState().items.some((item) => item.id === 'cold-send-1')).toBe(false);
    expect(getVanishGuardCount()).toBe(0);
    expect(getState().vanishGuardHits).toBe(0);
    expect(getLastVanishGuardIds()).toEqual([]);
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

describe('Store 新状态消息路由与本地 action (P1-4 / P1-5 / P1-6)', () => {
  const sampleMemory: MemoryState = {
    enabled: true,
    incognito: false,
    config: { enabled: true, autoRetrieve: true, maxRetrieved: 6, minScore: 0.25 },
    items: [
      {
        id: 'mem-1',
        content: 'Use pnpm instead of npm',
        scope: 'global',
        importance: 5,
        durability: 'permanent',
        tags: ['tooling'],
        source: 'manual',
        createdAt: 1000,
        updatedAt: 1000,
        accessCount: 2,
      },
    ],
    stats: { total: 1, globalCount: 1, projectCount: 0, permanentCount: 1, temporaryCount: 0 },
  };

  const sampleBriefing: OrchestrationBriefingView = {
    id: 'brief-1',
    goal: 'Implement Wave 4',
    formation: 'pincer',
    standingOrders: {
      isolatedWorktreePerMember: true,
      forbidPushToMain: true,
      objectives: ['pass tests'],
    },
    steps: [{ id: 's1', label: 'Store', backendId: 'claude' }],
    rounds: [{ round: 1, stepIds: ['s1'] }],
    conflicts: [],
    createdAt: 2000,
  };

  const sampleRelay: ChromeRelayState = {
    enabled: true,
    running: true,
    connected: true,
    port: 37912,
    token: 'tok-abc',
    extensionPath: '/path/to/ext',
    browserName: 'Chrome',
    tabGroups: [{ scopeId: 'g1', groupId: 1, title: 'Halo', tabCount: 3 }],
  };

  it('snapshot 同步 memory 与 orchestrationBriefing，且支持独立消息更新', () => {
    const snap: HostSnapshot = makeSnapshot({
      memory: sampleMemory,
      orchestrationBriefing: sampleBriefing,
    });
    applyHostMessage({ type: 'snapshot', payload: snap });
    expect(getState().memory).toEqual(sampleMemory);
    expect(getState().orchestrationBriefing).toEqual(sampleBriefing);

    const updatedMemory: MemoryState = { ...sampleMemory, incognito: true };
    applyHostMessage({ type: 'memory', payload: updatedMemory });
    expect(getState().memory?.incognito).toBe(true);

    applyHostMessage({ type: 'orchestrationBriefing', payload: undefined });
    expect(getState().orchestrationBriefing).toBeUndefined();
  });

  it('chromeRelay 消息更新 browser.chromeRelay，且后续未带该字段的 browserState 不抹掉它', () => {
    applyHostMessage({ type: 'chromeRelay', payload: sampleRelay });
    expect(getState().browser.chromeRelay).toEqual(sampleRelay);
    expect(getState().browsersByTab.browser?.chromeRelay).toEqual(sampleRelay);

    applyHostMessage({
      type: 'browserState',
      payload: {
        ...getState().browser,
        chromeRelay: undefined,
        title: 'Updated Page',
      },
    });
    expect(getState().browser.title).toBe('Updated Page');
    expect(getState().browser.chromeRelay).toEqual(sampleRelay);
  });

  it('本地 action 与 memory 设置页签正常切换', () => {
    openSettingsPage('memory');
    expect(getState().settingsOpen).toBe(true);
    expect(getState().settingsTab).toBe('memory');

    setMemoryIncognitoLocal(true);
    expect(getState().memory?.incognito).toBe(true);

    setMemoryLocal(sampleMemory);
    expect(getState().memory).toEqual(sampleMemory);

    setOrchestrationBriefingLocal(sampleBriefing);
    expect(getState().orchestrationBriefing).toEqual(sampleBriefing);

    clearOrchestrationBriefingLocal();
    expect(getState().orchestrationBriefing).toBeUndefined();

    setChromeRelayLocal(sampleRelay);
    expect(getState().browser.chromeRelay).toEqual(sampleRelay);
  });
});

describe('Transport hedgedDial 竞速路由、LinkDropJournal 与帧内压缩 (P2-7)', () => {
  it('ConnectionSupervisor 透明解压压缩信封帧，普通 JSON 帧同步直通', async () => {
    const received: string[] = [];
    const sock = createMockSocket();
    const supervisor = new ConnectionSupervisor({
      wsUrl: () => 'ws://127.0.0.1:9999/ws',
      createSocket: () => sock,
      onHostMessage: (msg) => {
        if (msg.type === 'toast') received.push(msg.payload.text);
      },
    });
    supervisor.start();

    // 1. 普通 JSON 帧同步直通（零 Promise 等待）
    sock.onmessage?.({
      data: JSON.stringify({ type: 'toast', payload: { level: 'info', text: 'plain-sync' } }),
    });
    expect(received).toEqual(['plain-sync']);

    // 2. 大文本触发压缩信封帧，透明解压后交付
    const longText = 'Halo compressed relay payload '.repeat(120);
    const plainFrame = JSON.stringify({ type: 'toast', payload: { level: 'info', text: longText } });
    const wire = await encodeRelayFramePayload(plainFrame);
    expect(wire.includes('"compressed":true')).toBe(true);

    sock.onmessage?.({ data: wire });
    await vi.waitFor(() => {
      expect(received).toEqual(['plain-sync', longText]);
    });

    supervisor.dispose();
  });

  it('非 E2EE 连接下大体积压缩 snapshot 与紧随其后的小体积未压缩 toast 严格保序（不发生超车）', async () => {
    const order: string[] = [];
    const sock = createMockSocket();
    const supervisor = new ConnectionSupervisor({
      wsUrl: () => 'ws://127.0.0.1:9999/ws',
      createSocket: () => sock,
      onHostMessage: (msg) => {
        order.push(msg.type);
      },
    });
    supervisor.start();

    const largeSnapshot = makeSnapshot({
      session: { id: 'sess-seq', title: 'Seq', running: false, hasOlder: false, loadingOlder: false, sync: 'live' },
      items: Array.from({ length: 40 }, (_, i) => ({
        kind: 'assistant' as const,
        id: `a-${i}`,
        markdown: 'Compressed snapshot payload block '.repeat(20),
        streaming: false,
      })),
    });
    const compressedWire = await encodeRelayFramePayload(
      JSON.stringify({ type: 'snapshot', payload: largeSnapshot }),
    );
    expect(compressedWire.includes('"compressed":true')).toBe(true);

    const plainToastWire = JSON.stringify({
      type: 'toast',
      payload: { level: 'info', text: 'follow-up-toast' },
    });

    // 连续投递压缩大帧 + 未压缩小帧
    sock.onmessage?.({ data: compressedWire });
    sock.onmessage?.({ data: plainToastWire });

    // 同步时刻 Frame 2 绝不能超车 Frame 1
    expect(order).toEqual([]);

    await vi.waitFor(() => {
      expect(order).toEqual(['snapshot', 'toast']);
    });

    supervisor.dispose();
  });

  it('ConnectionSupervisor 在非主动断连时写入 LinkDropJournal 并回调 onDrop', () => {
    const sock = createMockSocket();
    const onDrop = vi.fn();
    const supervisor = new ConnectionSupervisor({
      wsUrl: () => 'ws://127.0.0.1:9999/ws',
      createSocket: () => sock,
      routeKind: 'lan',
      onDrop,
      onHostMessage: () => undefined,
      setTimer: () => 1,
      clearTimer: () => undefined,
    });
    supervisor.start();
    sock.onclose?.({ code: 1006, reason: 'network lost' });

    expect(getRecentDropsCount()).toBe(1);
    expect(getRecentLinkDrops()[0]).toMatchObject({
      route: 'lan',
      code: 1006,
      reason: 'network lost',
    });
    expect(onDrop).toHaveBeenCalledTimes(1);
    supervisor.dispose();
  });

  it('raceFallbackRoute 通过 hedgedDial 竞速选出低延迟直连路由并记录遥测与失败日志', async () => {
    const journal = new LinkDropJournal();
    let resolveTailscale!: () => void;
    const tailscaleGate = new Promise<void>((resolve) => {
      resolveTailscale = resolve;
    });
    const racePromise = raceFallbackRoute(
      [
        { kind: 'relay', url: 'https://relay.example.com' },
        { kind: 'lan', url: 'http://192.168.1.20:37890' },
        { kind: 'tailscale', url: 'https://devbox.tail.ts.net' },
      ],
      'https://current.example.com',
      (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith('http://192.168.1.20:37890')) {
          throw new Error('lan unreachable');
        }
        if (url.startsWith('https://devbox.tail.ts.net')) {
          await new Promise<void>((resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
            void tailscaleGate.then(resolve);
          });
          return new Response('{"ok":true}', { status: 200 });
        }
        return new Response('{"ok":true}', { status: 200 });
      }) as typeof fetch,
      { journal, staggerDelayMs: 200 },
    );

    resolveTailscale();
    const raced = await racePromise;

    expect(raced).toBeDefined();
    expect(raced?.route).toEqual({ kind: 'tailscale', url: 'https://devbox.tail.ts.net' });
    expect(raced?.rttMs).toBeGreaterThanOrEqual(0);
    expect(journal.size).toBe(1);
    expect(journal.latest()).toMatchObject({ route: 'lan', reason: 'lan unreachable' });
    expect(getTransportTelemetrySnapshot()).toMatchObject({
      activeRouteKind: 'tailscale',
    });
  });
});

describe('i18n 中英文键集合与占位符一致性', () => {
  const modules = [
    { name: 'browser', mod: browserI18n },
    { name: 'chat', mod: chatI18n },
    { name: 'circle', mod: circleI18n },
    { name: 'core', mod: coreI18n },
    { name: 'gatewayGovernance', mod: gatewayGovernanceI18n },
    { name: 'remote', mod: remoteI18n },
    { name: 'settings', mod: settingsI18n },
    { name: 'settingsIntegrations', mod: settingsIntegrationsI18n },
    { name: 'workbench', mod: workbenchI18n },
    { name: 'workbenchDevtools', mod: workbenchDevtoolsI18n },
  ] as const;

  it('所有领域模块 zh 与 en 的 key 集合及占位符 100% 一致', () => {
    for (const { name, mod } of modules) {
      const zhKeys = Object.keys(mod.zh).sort();
      const enKeys = Object.keys(mod.en).sort();
      expect(enKeys, `${name} key mismatch`).toEqual(zhKeys);

      const zhRecord = mod.zh as Record<string, string>;
      const enRecord = mod.en as Record<string, string>;
      for (const key of zhKeys) {
        expect(extractPlaceholders(enRecord[key]!), `${name}.${key} placeholders`).toEqual(
          extractPlaceholders(zhRecord[key]!),
        );
      }
    }
  });

  it('Wave 4 新增 6 个模块的必备词条齐全', () => {
    const allZh = {
      ...browserI18n.zh,
      ...chatI18n.zh,
      ...settingsI18n.zh,
      ...remoteI18n.zh,
    } as Record<string, string>;

    const requiredKeys = [
      'settings.other.keepAwake',
      'settings.nav.memory',
      'settings.memory.title',
      'composer.incognito.label',
      'message.rememberThis',
      'browser.chromeRelay.title',
      'browser.chromeRelay.openDir',
      'browser.chromeRelay.resetToken',
      'orchestration.formation.label',
      'orchestration.standingOrders.title',
      'orchestration.briefing.title',
      'settings.commands.fields.title',
      'promptApp.runner.title',
      'settings.remote.cloudflare.title',
      'settings.remote.telemetry.title',
    ];
    for (const key of requiredKeys) {
      expect(allZh[key], `missing i18n key: ${key}`).toBeTruthy();
    }
  });
});
