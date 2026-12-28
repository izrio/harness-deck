// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App } from '../src/App.tsx';
import { DiffViewerModal } from '../src/components/DiffViewerModal.tsx';
import { MobilePairingGate } from '../src/components/MobilePairingGate.tsx';
import { QrCodeSvg } from '../src/components/QrCodeSvg.tsx';
import { RemoteSettings } from '../src/components/settings/RemoteSettings.tsx';
import { buildUnifiedDiffLines, parseUnifiedPatchLines } from '../src/lib/lineDiff.ts';
import { encodeQrMatrix } from '../src/lib/qr.ts';
import { applyHostMessage, resetStoreForTests } from '../src/store.ts';
import {
  ConnectionSupervisor,
  computeReconnectDelayMs,
  extractHandoffTokenFromHash,
  extractPairCodeFromHash,
  extractSessionIdFromSearch,
  probeFallbackRoute,
  type SocketLike,
  type TransportStatus,
} from '../src/transport.ts';
import { makeSnapshot, mockVsCodeApi } from './setup.ts';

const vscode = mockVsCodeApi();

beforeEach(() => {
  vscode.reset();
  resetStoreForTests();
  window.innerWidth = 1024;
});

describe('HD-22 ConnectionSupervisor 与传输抽象', () => {
  it('支持建连发 ready、15s 心跳、指数抖动退避、切回前台立即重连与 4001 吊销终止', () => {
    const sockets: MockSocket[] = [];
    const statuses: TransportStatus[] = [];
    const hostMessages: unknown[] = [];
    let revoked = false;
    let nextTimerId = 1;
    const timers = new Map<number, { fn: () => void; ms: number }>();

    class MockSocket implements SocketLike {
      readyState = 0;
      sent: unknown[] = [];
      onopen: ((e: unknown) => void) | null = null;
      onmessage: ((e: { data: unknown }) => void) | null = null;
      onclose: ((e: { code?: number; reason?: string }) => void) | null = null;
      onerror: ((e: unknown) => void) | null = null;

      send(data: string): void {
        this.sent.push(JSON.parse(data));
      }

      close(code?: number, reason?: string): void {
        this.readyState = 3;
        this.onclose?.({ code, reason });
      }

      emitOpen(): void {
        this.readyState = 1;
        this.onopen?.({});
      }
    }

    const supervisor = new ConnectionSupervisor({
      wsUrl: () => 'ws://127.0.0.1:9999/ws',
      createSocket: () => {
        const s = new MockSocket();
        sockets.push(s);
        return s;
      },
      onHostMessage: (m) => hostMessages.push(m),
      onStatusChange: (s) => statuses.push(s),
      onRevoked: () => {
        revoked = true;
      },
      random: () => 0.5,
      setTimer: (fn, ms) => {
        const id = nextTimerId++;
        timers.set(id, { fn, ms });
        return id;
      },
      clearTimer: (handle) => {
        timers.delete(handle as number);
      },
    });

    supervisor.start();
    expect(supervisor.getStatus()).toBe('connecting');
    expect(sockets).toHaveLength(1);

    // 建连后发送 visibility + ready 并启动 15s 心跳
    sockets[0]!.emitOpen();
    expect(supervisor.getStatus()).toBe('connected');
    expect(sockets[0]!.sent).toEqual([
      { type: 'visibility', payload: { visible: true } },
      { type: 'ready', payload: {} },
    ]);

    const hbEntry = [...timers.entries()].find(([, v]) => v.ms === 15_000);
    expect(hbEntry).toBeTruthy();
    hbEntry![1].fn();
    expect(sockets[0]!.sent.at(-1)).toEqual({ type: 'ping' });

    // 收到 pong 不转发给业务层，同时清除 pong 超时定时器
    sockets[0]!.onmessage?.({ data: JSON.stringify({ type: 'pong' }) });
    expect(hostMessages).toHaveLength(0);

    // 断线后按指数退避重连
    sockets[0]!.close(1006, 'dropped');
    expect(supervisor.getStatus()).toBe('reconnecting');
    const retryEntry = [...timers.entries()].find(([, v]) => v.ms === computeReconnectDelayMs(0, 0.5));
    expect(retryEntry).toBeTruthy();

    // 切回前台立即重连
    supervisor.notifyVisibility(true);
    expect(sockets).toHaveLength(2);
    sockets[1]!.emitOpen();
    expect(supervisor.getStatus()).toBe('connected');

    // 4001 设备被吊销后进入 unauthenticated 且不再重连
    sockets[1]!.close(4001, 'Device revoked');
    expect(revoked).toBe(true);
    expect(supervisor.getStatus()).toBe('unauthenticated');
    expect(sockets).toHaveLength(2);

    supervisor.dispose();
  });

  it('extractPairCodeFromHash / extractHandoffTokenFromHash / extractSessionIdFromSearch 正确解析 URL 参数', () => {
    expect(extractPairCodeFromHash('#code=abc-123_XYZ')).toBe('abc-123_XYZ');
    expect(extractPairCodeFromHash('')).toBeUndefined();
    expect(extractHandoffTokenFromHash('#handoff=tok-999')).toBe('tok-999');
    expect(extractHandoffTokenFromHash('#code=abc')).toBeUndefined();
    expect(extractSessionIdFromSearch('?session=sess-42&foo=1')).toBe('sess-42');
    expect(extractSessionIdFromSearch('')).toBeUndefined();
  });

  it('ConnectionSupervisor 在断网重连期间缓存幂等操作并在重连成功后按序补发', () => {
    const sockets: Array<{
      readyState: number;
      sent: unknown[];
      onopen: ((e: unknown) => void) | null;
      onmessage: ((e: { data: unknown }) => void) | null;
      onclose: ((e: { code?: number; reason?: string }) => void) | null;
      onerror: ((e: unknown) => void) | null;
      send: (data: string) => void;
      close: (code?: number, reason?: string) => void;
      emitOpen: () => void;
    }> = [];
    const pendingCounts: number[] = [];

    const supervisor = new ConnectionSupervisor({
      wsUrl: () => 'ws://127.0.0.1:9999/ws',
      createSocket: () => {
        const s = {
          readyState: 0,
          sent: [] as unknown[],
          onopen: null as ((e: unknown) => void) | null,
          onmessage: null as ((e: { data: unknown }) => void) | null,
          onclose: null as ((e: { code?: number; reason?: string }) => void) | null,
          onerror: null as ((e: unknown) => void) | null,
          send(data: string) {
            this.sent.push(JSON.parse(data));
          },
          close(code?: number, reason?: string) {
            this.readyState = 3;
            this.onclose?.({ code, reason });
          },
          emitOpen() {
            this.readyState = 1;
            this.onopen?.({});
          },
        };
        sockets.push(s);
        return s as SocketLike;
      },
      onHostMessage: () => undefined,
      onPendingCountChange: (c) => pendingCounts.push(c),
    });

    supervisor.start();
    // 建连前发送两条幂等消息 + 一条重复 commandId，应当进入 outbox 并去重
    expect(
      supervisor.sendMessage({ type: 'sendMessage', commandId: 'cmd-1', payload: { text: 'hello' } }),
    ).toBe(true);
    expect(
      supervisor.sendMessage({ type: 'sendMessage', commandId: 'cmd-1', payload: { text: 'hello' } }),
    ).toBe(true);
    expect(
      supervisor.sendMessage({
        type: 'respondApproval',
        commandId: 'cmd-2',
        payload: { id: 'ap-1', decision: 'allow' },
      }),
    ).toBe(true);
    expect(supervisor.getPendingCount()).toBe(2);

    // 建连成功后先发 visibility + ready，再按序补发缓存的两条操作并清空计数
    sockets[0]!.emitOpen();
    expect(supervisor.getPendingCount()).toBe(0);
    expect(pendingCounts).toEqual([1, 2, 0]);
    expect(sockets[0]!.sent).toEqual([
      { type: 'visibility', payload: { visible: true } },
      { type: 'ready', payload: {} },
      { type: 'sendMessage', commandId: 'cmd-1', payload: { text: 'hello' } },
      { type: 'respondApproval', commandId: 'cmd-2', payload: { id: 'ap-1', decision: 'allow' } },
    ]);

    supervisor.dispose();
  });

  it('probeFallbackRoute 按 LAN -> Tailscale -> Tunnel 优先级跳过当前与不可达路由', async () => {
    const visited: string[] = [];
    const route = await probeFallbackRoute(
      [
        { kind: 'tunnel', url: 'https://deck.example.com' },
        { kind: 'lan', url: 'http://192.168.1.10:37890' },
        { kind: 'tailscale', url: 'https://devbox.tail.ts.net' },
      ],
      'http://192.168.1.10:37890',
      (async (input: RequestInfo | URL) => {
        const url = String(input);
        visited.push(url);
        if (url.startsWith('https://devbox.tail.ts.net')) {
          return new Response('{"ok":true}', { status: 200 });
        }
        throw new Error('offline');
      }) as typeof fetch,
    );
    expect(route).toEqual({ kind: 'tailscale', url: 'https://devbox.tail.ts.net' });
    expect(visited).toEqual(['https://devbox.tail.ts.net/api/health']);
  });

  it('ConnectionSupervisor 串行化异步 decodeIncoming，防止慢首帧被后续快帧反超', async () => {
    const received: string[] = [];
    let sock!: SocketLike;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const supervisor = new ConnectionSupervisor({
      wsUrl: () => 'ws://127.0.0.1:9999/ws',
      createSocket: () => {
        sock = {
          readyState: 1,
          send: () => undefined,
          close: () => undefined,
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
        };
        return sock;
      },
      decodeIncoming: async (raw) => {
        const msg = raw as { seq: number; label: string };
        if (msg.seq === 1) {
          await firstGate;
        }
        return { type: 'toast', payload: { level: 'info', text: msg.label } };
      },
      onHostMessage: (msg) => {
        if (msg.type === 'toast') received.push(msg.payload.text);
      },
    });

    supervisor.start();
    sock.onmessage?.({ data: JSON.stringify({ seq: 1, label: 'first' }) });
    sock.onmessage?.({ data: JSON.stringify({ seq: 2, label: 'second' }) });
    await Promise.resolve();
    await Promise.resolve();
    expect(received).toEqual([]);

    releaseFirst();
    await waitFor(() => {
      expect(received).toEqual(['first', 'second']);
    });
    supervisor.dispose();
  });
});

describe('HD-23 本地 QR 编码与远程互通设置页', () => {
  it('encodeQrMatrix 严格遵循 ISO/IEC 18004（双副本格式位、暗模块、掩码与字节模式载荷可无损解回原 URL）', () => {
    const readFormatCopies = (mods: readonly (readonly boolean[])[]) => {
      const n = mods.length;
      let copy1 = 0;
      for (let i = 0; i < 6; i += 1) copy1 = (copy1 << 1) | (mods[8]![i] ? 1 : 0);
      copy1 = (copy1 << 1) | (mods[8]![7] ? 1 : 0);
      copy1 = (copy1 << 1) | (mods[8]![8] ? 1 : 0);
      copy1 = (copy1 << 1) | (mods[7]![8] ? 1 : 0);
      for (let row = 5; row >= 0; row -= 1) copy1 = (copy1 << 1) | (mods[row]![8] ? 1 : 0);

      let copy2 = 0;
      for (let i = 0; i < 7; i += 1) copy2 = (copy2 << 1) | (mods[n - 1 - i]![8] ? 1 : 0);
      for (let i = 0; i < 8; i += 1) copy2 = (copy2 << 1) | (mods[8]![n - 8 + i] ? 1 : 0);
      return { copy1, copy2 };
    };

    const verifyBch15 = (raw15: number): number => {
      let rem = raw15 ^ 0x5412;
      for (let i = 4; i >= 0; i -= 1) {
        if ((rem >>> (i + 10)) & 1) rem ^= 0x537 << i;
      }
      return rem;
    };

    const decodeBytePayload = (url: string) => {
      const m = encodeQrMatrix(url);
      expect(m.size).toBe(m.version * 4 + 17);
      // 固定暗模块 (size-8, 8)
      expect(m.modules[m.size - 8]![8]).toBe(true);
      const { copy1, copy2 } = readFormatCopies(m.modules);
      expect(copy1).toBe(copy2);
      expect(verifyBch15(copy1)).toBe(0);
      const unmaskedFmt = (copy1 ^ 0x5412) >>> 10;
      const eccBits = unmaskedFmt >>> 3;
      const mask = unmaskedFmt & 0b111;
      expect(eccBits).toBe(0b01); // ECC-L

      // 构造功能区掩码，按之字形读出未交织数据位（单块版本 v1..v5 可直接还原 UTF-8 载荷）
      if (m.version <= 5) {
        const n = m.size;
        const fn = Array.from({ length: n }, () => Array<boolean>(n).fill(false));
        const markRect = (r0: number, c0: number, h: number, w: number) => {
          for (let r = Math.max(0, r0); r < Math.min(n, r0 + h); r += 1) {
            for (let c = Math.max(0, c0); c < Math.min(n, c0 + w); c += 1) fn[r]![c] = true;
          }
        };
        markRect(0, 0, 9, 9);
        markRect(0, n - 8, 9, 8);
        markRect(n - 8, 0, 8, 9);
        for (let i = 0; i < n; i += 1) {
          fn[6]![i] = true;
          fn[i]![6] = true;
        }
        if (m.version >= 2) {
          const c = n - 7;
          markRect(c - 2, c - 2, 5, 5);
        }
        const maskFn = (r: number, c: number): boolean => {
          switch (mask) {
            case 0: return (r + c) % 2 === 0;
            case 1: return r % 2 === 0;
            case 2: return c % 3 === 0;
            case 3: return (r + c) % 3 === 0;
            case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
            case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
            case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
            default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
          }
        };
        const bits: number[] = [];
        let upward = true;
        for (let right = n - 1; right >= 1; right -= 2) {
          if (right === 6) right = 5;
          for (let vert = 0; vert < n; vert += 1) {
            const r = upward ? n - 1 - vert : vert;
            for (let dx = 0; dx < 2; dx += 1) {
              const c = right - dx;
              if (fn[r]![c]) continue;
              const rawBit = m.modules[r]![c] ? 1 : 0;
              bits.push(rawBit ^ (maskFn(r, c) ? 1 : 0));
            }
          }
          upward = !upward;
        }
        const readInt = (offset: number, len: number) => {
          let v = 0;
          for (let i = 0; i < len; i += 1) v = (v << 1) | (bits[offset + i] ?? 0);
          return v;
        };
        expect(readInt(0, 4)).toBe(0b0100); // Byte mode
        const byteLen = readInt(4, 8);
        const bytes = new Uint8Array(byteLen);
        for (let i = 0; i < byteLen; i += 1) {
          bytes[i] = readInt(12 + i * 8, 8);
        }
        expect(new TextDecoder().decode(bytes)).toBe(url);
      }
    };

    const shortUrl = 'http://192.168.1.10:37890/pair#code=AbCdEfGh1234';
    decodeBytePayload(shortUrl);
    // 长 URL（触发 Version 7+ 版本信息区）也校验双副本格式位与 BCH 校验
    decodeBytePayload(`https://my-long-workstation.tailnet-example.ts.net/pair#code=${'A'.repeat(110)}`);

    const { container } = render(<QrCodeSvg value={shortUrl} />);
    const svg = container.querySelector('[data-testid="remote-pairing-qr"]');
    expect(svg).toBeTruthy();
    expect(svg?.querySelector('path')?.getAttribute('d')?.length).toBeGreaterThan(20);
  });

  it('RemoteSettings 渲染并可切换总开关、生成配对码、吊销设备、探测 Tailscale 与发送测试推送', () => {
    act(() =>
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          remote: {
            enabled: true,
            running: true,
            port: 43210,
            bindHost: '0.0.0.0',
            interfaces: [{ name: 'wlan0', address: '192.168.1.42' }],
            selectedHost: '192.168.1.42',
            scope: 'operate',
            connectedClients: 1,
            devices: [
              {
                id: 'dev-1',
                name: 'iPhone Safari',
                scope: 'operate',
                createdAt: 1000,
                lastSeenAt: 2000,
                connected: true,
                pushSubscribed: true,
              },
            ],
            pairing: {
              url: 'http://192.168.1.42:43210/pair#code=oneTimeCode',
              code: 'oneTimeCode',
              scope: 'operate',
              expiresAt: Date.now() + 300_000,
              routeKind: 'lan',
            },
            tailscale: {
              installed: true,
              loggedIn: true,
              dnsName: 'macbook.tail.ts.net',
              serveUrl: 'https://macbook.tail.ts.net',
              serveEnabled: false,
            },
            push: {
              webPushEnabled: true,
              suppressWhenFocused: true,
              webhook: { enabled: false, preset: 'bark', url: '' },
            },
          },
        }),
      }),
    );

    render(<RemoteSettings />);
    expect(screen.getByTestId('remote-tab-web')).toBeTruthy();
    expect(screen.getByTestId('remote-tab-imbot')).toBeTruthy();
    expect(screen.getByTestId('remote-tab-push')).toBeTruthy();
    expect(screen.getByTestId('remote-pairing-qr')).toBeTruthy();
    expect(screen.getByTestId('remote-pairing-code').textContent).toBe('oneTimeCode');
    expect(screen.getByTestId('remote-copy-pairing-code-btn')).toBeTruthy();
    expect(screen.getByTestId('remote-device-dev-1')).toBeTruthy();

    fireEvent.click(screen.getByTestId('remote-generate-pairing-btn'));
    expect(vscode.posted).toContainEqual({
      type: 'generateRemotePairing',
      payload: { scope: 'operate', routeKind: 'lan' },
    });

    fireEvent.keyDown(screen.getByTestId('remote-device-actions-dev-1'), { key: 'Enter' });
    fireEvent.click(screen.getByTestId('remote-revoke-dev-1'));
    expect(vscode.posted).toContainEqual({ type: 'revokeRemoteDevice', payload: { deviceId: 'dev-1' } });

    fireEvent.click(screen.getByTestId('remote-refresh-network-btn'));
    expect(vscode.posted).toContainEqual({ type: 'refreshRemoteNetwork', payload: {} });

    // 设备支持实时切换权限（operate -> read-only）与重命名弹窗
    fireEvent.keyDown(screen.getByTestId('remote-device-actions-dev-1'), { key: 'Enter' });
    fireEvent.click(screen.getByTestId('remote-toggle-scope-dev-1'));
    expect(vscode.posted).toContainEqual({
      type: 'updateRemoteDevice',
      payload: { deviceId: 'dev-1', scope: 'read-only' },
    });

    fireEvent.keyDown(screen.getByTestId('remote-device-actions-dev-1'), { key: 'Enter' });
    fireEvent.click(screen.getByTestId('remote-rename-dev-1'));
    expect(screen.getByTestId('remote-device-rename-dialog')).toBeTruthy();
    fireEvent.change(screen.getByTestId('remote-device-rename-input'), { target: { value: '我的 iPhone' } });
    fireEvent.click(screen.getByTestId('remote-device-rename-confirm'));
    expect(vscode.posted).toContainEqual({
      type: 'updateRemoteDevice',
      payload: { deviceId: 'dev-1', name: '我的 iPhone' },
    });

    // 切换到 Tailscale 入口：未启用 serve 时提示先在步骤 1 开启，并支持探测状态
    fireEvent.click(screen.getByTestId('remote-route-card-tailscale'));
    expect(screen.getByTestId('remote-pairing-route-hint')).toBeTruthy();
    expect((screen.getByTestId('remote-generate-pairing-btn') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId('remote-tailscale-probe-btn'));
    expect(vscode.posted).toContainEqual({ type: 'probeTailscale', payload: {} });

    // 切换到一键公网临时隧道：探测与开关
    fireEvent.click(screen.getByTestId('remote-route-card-quick-tunnel'));
    fireEvent.click(screen.getByTestId('remote-quick-tunnel-probe-btn'));
    expect(vscode.posted).toContainEqual({ type: 'probeQuickTunnel', payload: {} });
    fireEvent.click(screen.getByTestId('remote-quick-tunnel-switch'));
    expect(vscode.posted).toContainEqual({ type: 'setQuickTunnelEnabled', payload: { enabled: true } });

    // 切换到消息推送分栏并发送测试推送
    fireEvent.click(screen.getByTestId('remote-tab-push'));
    fireEvent.click(screen.getByTestId('remote-test-push-btn'));
    expect(vscode.posted).toContainEqual({ type: 'testRemotePush', payload: {} });
  });

  it('RemoteSettings 方案 A 支持 3 列状态总览条快捷跳转、分段权限切换与 3×3 可视化 Webhook 渠道选择', () => {
    act(() =>
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          remote: {
            enabled: true,
            running: true,
            port: 37890,
            bindHost: '0.0.0.0',
            interfaces: [{ name: 'en0', address: '192.168.1.42' }],
            selectedHost: '192.168.1.42',
            scope: 'operate',
            connectedClients: 2,
            devices: [
              {
                id: 'dev-1',
                name: 'iPhone 16 Pro',
                scope: 'operate',
                createdAt: 1000,
                lastSeenAt: 2000,
                connected: true,
                pushSubscribed: true,
              },
            ],
            push: {
              webPushEnabled: true,
              suppressWhenFocused: true,
              webhook: { enabled: true, preset: 'bark', url: 'https://api.day.app/testkey/' },
            },
          },
        }),
      }),
    );

    render(<RemoteSettings />);

    // 3 列状态总览条渲染并支持点击跳转到各子页
    expect(screen.getByTestId('remote-summary-strip')).toBeTruthy();
    expect(screen.getByTestId('remote-summary-web').textContent).toContain('2');
    expect(screen.getByTestId('remote-summary-push').textContent).toContain('Bark');

    // 分段权限切换（operate -> read-only）并按新权限生成配对二维码
    fireEvent.click(screen.getByTestId('remote-scope-read-only'));
    expect(vscode.posted).toContainEqual({
      type: 'setRemoteConfig',
      payload: { scope: 'read-only' },
    });
    fireEvent.click(screen.getByTestId('remote-generate-pairing-btn'));
    expect(vscode.posted).toContainEqual({
      type: 'generateRemotePairing',
      payload: { scope: 'read-only', routeKind: 'lan' },
    });

    // 通过总览条点击跳转到 IM 机器人，再跳转到消息推送，并点击 3×3 渠道格切换至飞书
    fireEvent.click(screen.getByTestId('remote-summary-imbot'));
    expect(screen.getByTestId('remote-panel-imbot')).toBeTruthy();

    fireEvent.click(screen.getByTestId('remote-summary-push'));
    expect(screen.getByTestId('remote-panel-push')).toBeTruthy();

    fireEvent.click(screen.getByTestId('remote-webhook-preset-item-feishu'));
    expect(vscode.posted).toContainEqual({
      type: 'setRemotePushConfig',
      payload: { webhook: { preset: 'feishu' } },
    });
  });

  it('RemoteSettings 开启外网隧道就绪后自动同步步骤 2 配对入口路由', () => {
    act(() =>
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          remote: {
            enabled: true,
            running: true,
            port: 37890,
            bindHost: '0.0.0.0',
            interfaces: [{ name: 'eth0', address: '192.168.1.10' }],
            selectedHost: '192.168.1.10',
            scope: 'operate',
            connectedClients: 0,
            devices: [],
            quickTunnel: { installed: true, status: 'running', url: 'https://fast-owl.trycloudflare.com' },
          },
        }),
      }),
    );

    render(<RemoteSettings />);
    expect(screen.getByTestId('remote-quick-tunnel-block')).toBeTruthy();
    expect(screen.getByTestId('remote-pairing-active-route').textContent).toContain('公网临时隧道');
    fireEvent.click(screen.getByTestId('remote-generate-pairing-btn'));
    expect(vscode.posted).toContainEqual({
      type: 'generateRemotePairing',
      payload: { scope: 'operate', routeKind: 'quick-tunnel' },
    });
  });

  it('IDE 顶栏提供远程快捷入口浮层（开关、生成配对码、直达远程设置）', async () => {
    render(<App />);
    act(() =>
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          remote: {
            enabled: true,
            running: true,
            port: 37890,
            bindHost: '0.0.0.0',
            interfaces: [{ name: 'eth0', address: '192.168.1.10' }],
            selectedHost: '192.168.1.10',
            scope: 'operate',
            connectedClients: 2,
            devices: [],
            quickTunnel: { installed: true, status: 'running', url: 'https://fast-owl.trycloudflare.com' },
          },
        }),
      }),
    );

    const trigger = screen.getByTestId('ide-remote-btn');
    expect(trigger.textContent).toContain('2');
    fireEvent.click(trigger);
    expect(screen.getByTestId('ide-remote-popover')).toBeTruthy();

    // 开启了 Quick Tunnel 时，顶栏一键生成配对码优先选择 quick-tunnel 路由
    fireEvent.click(screen.getByTestId('ide-remote-generate-qr'));
    expect(vscode.posted).toContainEqual({
      type: 'generateRemotePairing',
      payload: { scope: 'operate', routeKind: 'quick-tunnel' },
    });

    fireEvent.click(screen.getByTestId('ide-remote-open-settings'));
    expect(await screen.findByTestId('settings-remote')).toBeTruthy();
  });

  it('RemoteSettings 与顶栏支持自建中转服务配置、开关连接与配对路由同步', () => {
    act(() =>
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          remote: {
            enabled: true,
            running: true,
            port: 37890,
            bindHost: '0.0.0.0',
            interfaces: [{ name: 'eth0', address: '192.168.1.10' }],
            selectedHost: '192.168.1.10',
            scope: 'operate',
            connectedClients: 0,
            devices: [],
            relay: {
              enabled: false,
              status: 'stopped',
              hasToken: false,
            },
          },
        }),
      }),
    );

    render(<RemoteSettings />);
    fireEvent.click(screen.getByTestId('remote-route-card-relay'));
    expect(screen.getByTestId('remote-route-panel-relay')).toBeTruthy();

    fireEvent.change(screen.getByTestId('remote-relay-url-input'), {
      target: { value: 'https://halo.example.com' },
    });
    fireEvent.change(screen.getByTestId('remote-relay-token-input'), {
      target: { value: 'secret-123' },
    });
    fireEvent.change(screen.getByTestId('remote-relay-tunnel-id-input'), {
      target: { value: 'macbook' },
    });
    fireEvent.click(screen.getByTestId('remote-relay-save-btn'));

    expect(vscode.posted).toContainEqual({
      type: 'setRemoteRelayConfig',
      payload: {
        serverUrl: 'https://halo.example.com',
        tunnelId: 'macbook',
        token: 'secret-123',
      },
    });

    fireEvent.click(screen.getByTestId('remote-relay-switch'));
    expect(vscode.posted).toContainEqual({
      type: 'setRemoteRelayEnabled',
      payload: { enabled: true },
    });

    // 中转连接就绪后自动同步步骤 2 配对入口，并可生成 relay 路由配对码
    act(() =>
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          remote: {
            enabled: true,
            running: true,
            port: 37890,
            bindHost: '0.0.0.0',
            interfaces: [{ name: 'eth0', address: '192.168.1.10' }],
            selectedHost: '192.168.1.10',
            scope: 'operate',
            connectedClients: 0,
            devices: [],
            relay: {
              enabled: true,
              status: 'connected',
              serverUrl: 'https://halo.example.com',
              publicUrl: 'https://macbook.halo.example.com',
              tunnelId: 'macbook',
              hasToken: true,
              latencyMs: 18,
            },
          },
        }),
      }),
    );

    expect(screen.getByTestId('remote-relay-public-url').textContent).toBe('https://macbook.halo.example.com');
    expect(screen.getByTestId('remote-pairing-active-route').textContent).toContain('自建中转');

    fireEvent.click(screen.getByTestId('remote-generate-pairing-btn'));
    expect(vscode.posted).toContainEqual({
      type: 'generateRemotePairing',
      payload: { scope: 'operate', routeKind: 'relay' },
    });

    fireEvent.click(screen.getByTestId('remote-relay-clear-token-btn'));
    expect(vscode.posted).toContainEqual({
      type: 'setRemoteRelayConfig',
      payload: { token: '' },
    });
  });

  it('RemoteSettings 在 WSL2 NAT 模式下展示 Windows 端口转发命令与刷新入口', () => {
    act(() =>
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          remote: {
            enabled: true,
            running: true,
            port: 37890,
            bindHost: '0.0.0.0',
            interfaces: [
              { name: 'Windows · 以太网', address: '192.168.100.32' },
              { name: 'WSL · eth0', address: '172.21.154.63' },
            ],
            selectedHost: '192.168.100.32',
            scope: 'operate',
            connectedClients: 0,
            devices: [],
            wslNat: {
              active: true,
              wslAddress: '172.21.154.63',
              windowsAddress: '192.168.100.32',
              portProxyConfigured: false,
              setupCommand:
                'netsh interface portproxy add v4tov4 listenaddress=0.0.0.0 listenport=37890 connectaddress=172.21.154.63 connectport=37890',
            },
          },
        }),
      }),
    );

    render(<RemoteSettings />);
    expect(screen.getByTestId('remote-wsl-nat-card')).toBeTruthy();
    expect(screen.getByTestId('remote-wsl-nat-cmd').textContent).toContain('172.21.154.63');
    expect(screen.getByTestId('remote-copy-wsl-cmd-btn')).toBeTruthy();
  });

  it('MobilePairingGate 可提交配对码并在错误时展示提示', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: false, reason: 'invalid', remainingAttempts: 3 }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    try {
      render(<MobilePairingGate />);
      fireEvent.change(screen.getByTestId('mobile-pair-code-input'), { target: { value: 'bad-code' } });
      fireEvent.click(screen.getByTestId('mobile-pair-submit'));
      await waitFor(() => {
        expect(screen.getByTestId('mobile-pair-error').textContent).toContain('3');
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe('HD-25 内嵌 Diff 审阅与无 IDE 弹窗降级', () => {
  it('lineDiff 正确计算 pair Diff 与解析 unified patch', () => {
    const pair = buildUnifiedDiffLines('a\nb\nc', 'a\nb2\nc');
    expect(pair.some((l) => l.kind === 'del' && l.text === 'b')).toBe(true);
    expect(pair.some((l) => l.kind === 'add' && l.text === 'b2')).toBe(true);

    const unified = parseUnifiedPatchLines('@@ -1,2 +1,2 @@\n-old\n+new\n ctx');
    expect(unified.map((l) => l.kind)).toEqual(['hunk', 'del', 'add', 'context']);
  });

  it('DiffViewerModal 展示 pair Diff、截断提示并支持关闭', () => {
    act(() =>
      applyHostMessage({
        type: 'diffContent',
        payload: {
          path: 'src/index.ts',
          title: 'index.ts',
          kind: 'pair',
          before: 'const x = 1;\n',
          after: 'const x = 2;\n',
          additions: 1,
          deletions: 1,
          truncated: true,
        },
      }),
    );

    render(<DiffViewerModal />);
    expect(screen.getByTestId('diff-viewer-modal')).toBeTruthy();
    expect(screen.getByTestId('diff-truncated-banner')).toBeTruthy();
    expect(screen.getByTestId('diff-lines-view')).toBeTruthy();

    fireEvent.click(screen.getByTestId('diff-viewer-close'));
    expect(screen.queryByTestId('diff-viewer-modal')).toBeNull();
  });

  it('DiffViewerModal 只读文件预览将 language 正确传入 CodeBlock lang 属性', () => {
    act(() =>
      applyHostMessage({
        type: 'diffContent',
        payload: {
          path: 'src/util.ts',
          title: 'util.ts',
          language: 'typescript',
          kind: 'file',
          after: 'export const ok = true;\n',
          readonly: true,
        },
      }),
    );

    render(<DiffViewerModal />);
    expect(screen.getByTestId('diff-file-preview')).toBeTruthy();
    expect(screen.getByText('typescript')).toBeTruthy();
  });

  it('DiffViewerModal 预览 Markdown 文件时支持在渲染预览与源码之间切换', () => {
    act(() =>
      applyHostMessage({
        type: 'diffContent',
        payload: {
          path: 'README.md',
          title: 'README.md',
          language: 'markdown',
          kind: 'file',
          after: '# Hello\n\nBuilt-in preview',
          readonly: true,
        },
      }),
    );

    render(<DiffViewerModal />);
    expect(screen.getByTestId('diff-markdown-preview')).toBeTruthy();
    fireEvent.click(screen.getByTestId('diff-markdown-source-tab'));
    expect(screen.getByTestId('diff-file-preview')).toBeTruthy();
    expect(screen.getByText('markdown')).toBeTruthy();
  });

  it('mobile-web 端：隐藏 IDE 专属按钮，切换危险权限先弹确认框，390px 下使用 Sheet 会话抽屉', () => {
    window.innerWidth = 390;
    render(<App />);
    act(() =>
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          clientSurface: 'mobile-web',
          clientScope: 'operate',
          permissions: {
            current: 'workspace-write',
            options: ['workspace-write', 'danger-full-access'],
          },
          workbench: {
            overview: { waiting: [], todos: [], running: [], upcoming: [], unread: [] },
            artifacts: [],
            deletedArtifacts: [],
            schedules: [],
            agents: [],
            sessionGroups: [
              {
                projectPath: '/repo',
                projectName: 'repo',
                isCurrent: true,
                sessions: [
                  {
                    id: 's1',
                    title: 'Fix mobile layout',
                    backendId: 'dsh',
                    backendName: 'DeepSeek',
                    projectPath: '/repo',
                    updatedAt: Date.now(),
                    running: false,
                  },
                ],
              },
            ],
          },
        }),
      }),
    );

    // 连接状态胶囊存在，IDE 专属 openWorkbenchPanel 按钮隐藏
    expect(screen.getByTestId('mobile-conn-pill')).toBeTruthy();
    expect(screen.queryByTestId('open-workbench-panel-btn')).toBeNull();

    // 移动端底部输入框保留安全区底边距，且上下文状态条紧凑单行展示不双重叠加底部留白
    expect(screen.getByTestId('composer-dock').className).toContain('calc(env(safe-area-inset-bottom,0px)+0.375rem)');
    expect(screen.getByTestId('composer-footer').className).toContain('pb-0.5');

    // 390px 窄屏使用移动端会话抽屉按钮而非堆叠侧栏
    expect(screen.getByTestId('mobile-sessions-drawer-btn')).toBeTruthy();
    fireEvent.click(screen.getByTestId('mobile-sessions-drawer-btn'));
    expect(screen.getByTestId('mobile-sessions-sheet')).toBeTruthy();

    // 切换 danger-full-access 先在 Webview 内弹出确认框而非直接下发
    fireEvent.click(screen.getByTestId('permission-picker'));
    fireEvent.click(screen.getByText('完全访问'));
    expect(screen.getByTestId('mobile-danger-permission-dialog')).toBeTruthy();
    expect(vscode.posted.some((m) => m.type === 'selectPermission')).toBe(false);

    fireEvent.click(screen.getByTestId('mobile-danger-permission-confirm'));
    expect(vscode.posted).toContainEqual({
      type: 'selectPermission',
      payload: { preset: 'danger-full-access', confirmed: true },
    });
  });

  it('mobile-web read-only 设备禁用发送与审批操作并展示只读提示条', () => {
    render(<App />);
    act(() =>
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          clientSurface: 'mobile-web',
          clientScope: 'read-only',
          interactions: [
            {
              kind: 'approval',
              id: 'ap-1',
              toolName: 'bash',
              reason: 'run test',
              subjectKind: 'command',
              subject: 'pnpm test',
              dirtyFiles: [],
              previewable: false,
            },
          ],
        }),
      }),
    );

    expect(screen.getByTestId('mobile-readonly-banner')).toBeTruthy();
    const allowBtn = screen.getByRole('button', { name: '允许本次' }) as HTMLButtonElement;
    expect(allowBtn.disabled).toBe(true);
  });

  it('手机端推送通知展示渠道厂商图标，并为 Web Push、静默策略与各 Webhook 渠道提供问号使用说明浮窗', async () => {
    render(<App />);
    act(() =>
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          remote: {
            enabled: true,
            running: true,
            port: 37888,
            bindHost: '0.0.0.0',
            scope: 'operate',
            selectedHost: '192.168.1.10',
            interfaces: [],
            devices: [],
            connectedClients: 0,
            push: {
              webPushEnabled: true,
              suppressWhenFocused: true,
              webhook: { enabled: true, preset: 'feishu', url: '' },
            },
          },
        }),
      }),
    );

    fireEvent.click(screen.getByTestId('settings-button'));
    fireEvent.click(await screen.findByTestId('settings-tab-remote'));
    fireEvent.click(await screen.findByTestId('remote-tab-push'));

    // 渠道触发器内展示对应厂商矢量图标（飞书）
    const presetTrigger = screen.getByTestId('remote-webhook-preset');
    expect(presetTrigger.querySelector('[data-webhook-channel="feishu"]')).not.toBeNull();

    // 点击 VAPID Web Push 问号打开说明浮窗
    fireEvent.click(screen.getByTestId('remote-webpush-help'));
    expect(screen.getByTestId('remote-webpush-help-popover').textContent).toContain('VAPID Web Push');

    // 点击前台静默问号打开说明浮窗
    fireEvent.click(screen.getByTestId('remote-suppress-focused-help'));
    expect(screen.getByTestId('remote-suppress-focused-help-popover').textContent).toContain('聚焦活跃状态');

    // 点击 Webhook 兜底问号打开说明浮窗
    fireEvent.click(screen.getByTestId('remote-webhook-help'));
    expect(screen.getByTestId('remote-webhook-help-popover').textContent).toContain('局域网 HTTP');

    // 点击当前渠道（飞书）问号打开渠道配置指南浮窗，含厂商图标、步骤与地址示例
    fireEvent.click(screen.getByTestId('remote-webhook-channel-help'));
    const channelGuide = screen.getByTestId('remote-webhook-channel-help-popover');
    expect(channelGuide.querySelector('[data-webhook-channel="feishu"]')).not.toBeNull();
    expect(channelGuide.textContent).toContain('飞书机器人');
    expect(channelGuide.textContent).toContain('open.feishu.cn/open-apis/bot/v2/hook/');

    // 在飞书渠道填入非飞书域名地址时给出实时格式校验提示
    fireEvent.change(screen.getByTestId('remote-webhook-url'), {
      target: { value: 'https://oapi.dingtalk.com/robot/send?access_token=xyz' },
    });
    expect(screen.getByTestId('remote-webhook-validation-warning').textContent).toContain('飞书');
  });

  it('Telegram 渠道展示专属 Bot Token + Chat ID + 可选代理地址表单并支持分字段提交', async () => {
    render(<App />);
    act(() =>
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          remote: {
            enabled: true,
            running: true,
            port: 37888,
            bindHost: '0.0.0.0',
            scope: 'operate',
            selectedHost: '192.168.1.10',
            interfaces: [],
            devices: [],
            connectedClients: 0,
            push: {
              webPushEnabled: true,
              suppressWhenFocused: true,
              webhook: { enabled: true, preset: 'telegram', url: '', secret: '', chatId: '' },
            },
          },
        }),
      }),
    );

    fireEvent.click(screen.getByTestId('settings-button'));
    fireEvent.click(await screen.findByTestId('settings-tab-remote'));
    fireEvent.click(await screen.findByTestId('remote-tab-push'));

    expect(screen.getByTestId('remote-webhook-fields-telegram')).toBeTruthy();
    const tokenInput = screen.getByTestId('remote-webhook-secret');
    const chatIdInput = screen.getByTestId('remote-webhook-chat-id');

    fireEvent.change(tokenInput, { target: { value: '123456:AAH_secret' } });
    // 只填了 Token 未填 Chat ID 时给出友好提示
    expect(screen.getByTestId('remote-webhook-validation-warning').textContent).toContain('Chat ID');

    fireEvent.blur(tokenInput);
    expect(vscode.posted).toContainEqual({
      type: 'setRemotePushConfig',
      payload: { webhook: { secret: '123456:AAH_secret' } },
    });

    fireEvent.change(chatIdInput, { target: { value: '-10012345' } });
    expect(screen.queryByTestId('remote-webhook-validation-warning')).toBeNull();
    fireEvent.blur(chatIdInput);
    expect(vscode.posted).toContainEqual({
      type: 'setRemotePushConfig',
      payload: { webhook: { chatId: '-10012345' } },
    });
  });

  it('移动端远程网页在 operate 权限下支持从底部切换器与「设置 -> 项目」切换项目，read-only 权限下禁用切换', async () => {
    const { unmount } = render(<App />);
    act(() =>
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          locale: 'zh',
          clientSurface: 'mobile-web',
          clientScope: 'operate',
          projects: {
            currentPath: '/repo/alpha',
            recent: [
              { path: '/repo/alpha', name: 'alpha', lastOpenedAt: 200, isCurrent: true },
              { path: '/repo/beta', name: 'beta', lastOpenedAt: 100 },
            ],
            configs: {},
          },
          remote: {
            enabled: true,
            running: true,
            bindHost: '0.0.0.0',
            scope: 'operate',
            interfaces: [],
            devices: [],
            connectedClients: 1,
          },
        }),
      }),
    );

    // 1. 通过对话底部项目切换器切换项目
    const trigger = screen.getByTestId('composer-project-trigger') as HTMLButtonElement;
    expect(trigger.disabled).toBe(false);
    fireEvent.click(trigger);
    fireEvent.click(screen.getByTestId('composer-project-item-beta'));
    expect(vscode.posted).toContainEqual({
      type: 'openProject',
      payload: { path: '/repo/beta', inPlace: true },
    });

    // 2. 通过「设置 -> 项目」切换项目
    vscode.reset();
    fireEvent.click(screen.getByTestId('settings-button'));
    fireEvent.click(await screen.findByTestId('settings-tab-projects'));
    expect(screen.queryByTestId('project-mobile-open-0')).toBeNull();
    fireEvent.click(await screen.findByTestId('project-mobile-open-1'));
    expect(vscode.posted).toContainEqual({
      type: 'openProject',
      payload: { path: '/repo/beta', inPlace: true },
    });

    // 3. 切到 read-only 作用域后禁用项目切换
    act(() =>
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          locale: 'zh',
          clientSurface: 'mobile-web',
          clientScope: 'read-only',
          projects: {
            currentPath: '/repo/alpha',
            recent: [
              { path: '/repo/alpha', name: 'alpha', lastOpenedAt: 200, isCurrent: true },
              { path: '/repo/beta', name: 'beta', lastOpenedAt: 100 },
            ],
            configs: {},
          },
        }),
      }),
    );
    expect(screen.queryByTestId('project-mobile-open-1')).toBeNull();
    fireEvent.click(screen.getByTestId('settings-back'));
    expect((screen.getByTestId('composer-project-trigger') as HTMLButtonElement).disabled).toBe(true);

    unmount();
  });

  it('移动端 operate 权限放开项目配置、远程设置与高级设置，read-only 保持禁用', async () => {
    const { unmount } = render(<App />);
    act(() =>
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          locale: 'zh',
          clientSurface: 'mobile-web',
          clientScope: 'operate',
          projects: {
            currentPath: '/repo/alpha',
            recent: [
              { path: '/repo/alpha', name: 'alpha', lastOpenedAt: 200, isCurrent: true },
              { path: '/repo/beta', name: 'beta', lastOpenedAt: 100 },
            ],
            configs: {},
          },
          remote: {
            enabled: true,
            running: true,
            bindHost: '0.0.0.0',
            scope: 'operate',
            interfaces: [],
            devices: [],
            connectedClients: 1,
          },
        }),
      }),
    );

    // 1. 设置 -> 项目：支持输入路径添加项目、移除最近项目、编辑保存 Worktree 配置与管理云端环境
    fireEvent.click(screen.getByTestId('settings-button'));
    fireEvent.click(await screen.findByTestId('settings-tab-projects'));
    expect(await screen.findByTestId('settings-cloud-add-btn')).toBeTruthy();
    expect((screen.getByTestId('project-copy-files') as HTMLTextAreaElement).disabled).toBe(false);
    expect(screen.getByTestId('project-save-btn')).toBeTruthy();

    fireEvent.click(screen.getByTestId('project-add-btn'));
    fireEvent.change(screen.getByTestId('mobile-add-project-input'), { target: { value: '/repo/gamma' } });
    fireEvent.click(screen.getByTestId('mobile-add-project-confirm'));
    expect(vscode.posted).toContainEqual({
      type: 'addRecentProject',
      payload: { path: '/repo/gamma' },
    });

    fireEvent.click(screen.getByTestId('project-remove-1'));
    expect(vscode.posted).toContainEqual({
      type: 'removeRecentProject',
      payload: { path: '/repo/beta' },
    });

    // 2. 设置 -> 远程访问：保留当前手机卡片的同时展示完整远程管理面板
    fireEvent.click(screen.getByTestId('settings-tab-remote'));
    expect(screen.getByTestId('remote-mobile-self')).toBeTruthy();
    expect(screen.getByTestId('settings-remote')).toBeTruthy();

    // 3. 设置 -> 其他（高级）：后端跟踪开关与 CLI 路径输入在 operate 下可用
    fireEvent.click(screen.getByTestId('settings-tab-other'));
    expect(((await screen.findByTestId('adv-claude-path')) as HTMLInputElement).disabled).toBe(false);

    // 4. 切回 read-only 后禁用高级配置并隐藏完整远程管理面板
    act(() =>
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          locale: 'zh',
          clientSurface: 'mobile-web',
          clientScope: 'read-only',
          remote: {
            enabled: true,
            running: true,
            bindHost: '0.0.0.0',
            scope: 'read-only',
            interfaces: [],
            devices: [],
            connectedClients: 1,
          },
        }),
      }),
    );
    expect((screen.getByTestId('adv-claude-path') as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId('settings-tab-remote'));
    expect(screen.getByTestId('remote-mobile-self')).toBeTruthy();
    expect(screen.queryByTestId('settings-remote')).toBeNull();

    unmount();
  });
});
