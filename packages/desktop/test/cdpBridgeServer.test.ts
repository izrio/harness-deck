import { EventEmitter } from 'node:events';
import { request as httpRequest } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CdpBridgeServer, type CdpDebuggerLike } from '../src/cdpBridgeServer.ts';

class FakeDebugger extends EventEmitter implements CdpDebuggerLike {
  attached = false;
  attachCount = 0;
  detachCount = 0;
  readonly commands: Array<{ method: string; params?: Record<string, unknown> }> = [];
  handler: (method: string, params?: Record<string, unknown>) => Promise<unknown> = async () => ({});

  attach(): void {
    this.attached = true;
    this.attachCount += 1;
  }

  detach(): void {
    this.attached = false;
    this.detachCount += 1;
  }

  isAttached(): boolean {
    return this.attached;
  }

  async sendCommand(method: string, commandParams?: Record<string, unknown>): Promise<unknown> {
    this.commands.push({ method, ...(commandParams ? { params: commandParams } : {}) });
    return this.handler(method, commandParams);
  }
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

describe('Desktop CdpBridgeServer (Native WebContentsView CDP WebSocket Bridge)', () => {
  it('拒绝非法令牌路径升级，并通过合法令牌端到端转发 CDP 命令、大负载与事件', async () => {
    const dbg = new FakeDebugger();
    const bigData = 'A'.repeat(120_000);
    dbg.handler = async (method, params) => {
      if (method === 'Page.captureScreenshot') {
        return { data: bigData };
      }
      if (method === 'Runtime.evaluate') {
        if (params?.expression === 'throw') throw new Error('boom');
        return { result: { value: 'ok' } };
      }
      return { echo: method };
    };

    const bridge = new CdpBridgeServer(dbg);
    cleanups.push(() => bridge.close());

    const wsUrl = await bridge.start();
    expect(wsUrl).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/cdp\/[a-f0-9]{48}$/u);
    expect(dbg.isAttached()).toBe(true);

    // 1. 非法路径必须返回 403 拒绝握手
    const parsedUrl = new URL(wsUrl);
    const forbiddenStatus = await new Promise<number>((resolve, reject) => {
      const req = httpRequest({
        hostname: '127.0.0.1',
        port: Number(parsedUrl.port),
        path: '/cdp/wrong-token',
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version': '13',
        },
      });
      req.on('response', (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });
    expect(forbiddenStatus).toBe(403);

    // 1b. 携带非空 Origin 头的跨站 WS 升级必须返回 403 拒绝
    const crossOriginStatus = await new Promise<number>((resolve, reject) => {
      const req = httpRequest({
        hostname: '127.0.0.1',
        port: Number(parsedUrl.port),
        path: parsedUrl.pathname,
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          Origin: 'https://evil.example',
          'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version': '13',
        },
      });
      req.on('response', (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });
    expect(crossOriginStatus).toBe(403);

    // 1c. 普通 HTTP 请求返回 426 并附带 Connection: close
    const upgradeReqRes = await new Promise<{ status: number; connection: string | undefined }>((resolve, reject) => {
      const req = httpRequest({
        hostname: '127.0.0.1',
        port: Number(parsedUrl.port),
        path: parsedUrl.pathname,
        method: 'GET',
      });
      req.on('response', (res) => {
        res.resume();
        resolve({ status: res.statusCode ?? 0, connection: res.headers.connection });
      });
      req.on('error', reject);
      req.end();
    });
    expect(upgradeReqRes.status).toBe(426);
    expect(upgradeReqRes.connection?.toLowerCase()).toBe('close');

    // 2. 使用 Node 原生 WebSocket 通过合法令牌直连，验证双向 CDP JSON-RPC 与大帧收发
    const ws = new WebSocket(wsUrl);
    cleanups.push(() => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    });

    const received: Record<string, unknown>[] = [];
    const waiters: Array<() => void> = [];
    const waitForMessage = (predicate: (msg: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> =>
      new Promise((resolve) => {
        const existing = received.find(predicate);
        if (existing) return resolve(existing);
        const check = () => {
          const hit = received.find(predicate);
          if (hit) resolve(hit);
        };
        waiters.push(check);
      });

    ws.addEventListener('message', (ev) => {
      received.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
      for (const fn of [...waiters]) fn();
    });

    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true });
      ws.addEventListener('error', (err) => reject(err), { once: true });
    });

    // 普通命令
    ws.send(JSON.stringify({ id: 1, method: 'Page.enable' }));
    const r1 = await waitForMessage((m) => m.id === 1);
    expect(r1).toEqual({ id: 1, result: { echo: 'Page.enable' } });

    // 超过 64KB 的大负载（验证 64-bit WebSocket 帧长度编码）
    ws.send(JSON.stringify({ id: 2, method: 'Page.captureScreenshot', params: { format: 'png' } }));
    const r2 = await waitForMessage((m) => m.id === 2);
    expect((r2.result as { data: string }).data).toBe(bigData);

    // 异常命令返回标准 JSON-RPC error
    ws.send(JSON.stringify({ id: 3, method: 'Runtime.evaluate', params: { expression: 'throw' } }));
    const r3 = await waitForMessage((m) => m.id === 3);
    expect(r3).toMatchObject({ id: 3, error: { message: 'boom' } });

    // Debugger 异步事件广播给已连接客户端
    dbg.emit('message', {}, 'Page.loadEventFired', { timestamp: 42 });
    const evt = await waitForMessage((m) => m.method === 'Page.loadEventFired');
    expect(evt).toEqual({ method: 'Page.loadEventFired', params: { timestamp: 42 } });

    // 关闭桥接后自动 detach debugger
    await bridge.close();
    expect(dbg.isAttached()).toBe(false);
    expect(dbg.detachCount).toBe(1);
  });

  it('当 Page.screencastFrame 因背压被丢弃时自动发送 Page.screencastFrameAck，成功投递时不自动 ack', async () => {
    const dbg = new FakeDebugger();
    const bridge = new CdpBridgeServer(dbg);
    cleanups.push(() => bridge.close());

    const wsUrl = await bridge.start();
    const ws = new WebSocket(wsUrl);
    cleanups.push(() => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    });

    const received: Record<string, unknown>[] = [];
    ws.addEventListener('message', (ev) => {
      received.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
    });
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true });
      ws.addEventListener('error', (err) => reject(err), { once: true });
    });

    // 正常可写时帧会投递给客户端，不应自动 ack
    dbg.emit('message', {}, 'Page.screencastFrame', { sessionId: 11, data: 'ok' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(received.some((m) => m.method === 'Page.screencastFrame' && (m.params as { sessionId?: number })?.sessionId === 11)).toBe(true);
    expect(dbg.commands.filter((c) => c.method === 'Page.screencastFrameAck')).toHaveLength(0);

    // 模拟背压导致 writableLength 超过阈值时，帧被丢弃且必须自动发送 ack 避免 Chromium 停推
    const clients = (bridge as unknown as { clients: Set<{ socket: Record<string, unknown> }> }).clients;
    expect(clients.size).toBe(1);
    const [client] = [...clients];
    const origWritableLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(client!.socket), 'writableLength');
    Object.defineProperty(client!.socket, 'writableLength', {
      configurable: true,
      get: () => 5 * 1024 * 1024,
    });
    try {
      dbg.emit('message', {}, 'Page.screencastFrame', { sessionId: 77, data: 'dropped' });
    } finally {
      if (origWritableLength) {
        delete client!.socket.writableLength;
      }
    }
    await Promise.resolve();
    expect(dbg.commands).toEqual([{ method: 'Page.screencastFrameAck', params: { sessionId: 77 } }]);
    expect(received.some((m) => m.method === 'Page.screencastFrame' && (m.params as { sessionId?: number })?.sessionId === 77)).toBe(false);
  });

  it('NativeBrowserController 正确创建、定位、显隐、截静态图并销毁 Electron WebContentsView', async () => {
    const mockDebugger = new FakeDebugger();
    const lifecycleOrder: string[] = [];
    const origAttach = mockDebugger.attach.bind(mockDebugger);
    mockDebugger.attach = () => {
      lifecycleOrder.push('debugger.attach');
      origAttach();
    };
    const viewInstances: Array<{
      bounds: { x: number; y: number; width: number; height: number };
      visible: boolean;
      zoomFactor: number;
      destroyed: boolean;
      loadedUrls: string[];
    }> = [];

    const childViews: unknown[] = [];
    const fakeWindow = {
      isDestroyed: () => false,
      contentView: {
        addChildView: (v: unknown) => {
          lifecycleOrder.push('addChildView');
          childViews.push(v);
        },
        removeChildView: (v: unknown) => {
          const idx = childViews.indexOf(v);
          if (idx >= 0) childViews.splice(idx, 1);
        },
      },
    };

    vi.doMock('electron', () => ({
      WebContentsView: class MockWebContentsView {
        bounds = { x: 0, y: 0, width: 0, height: 0 };
        visible = false;
        zoomFactor = 1;
        destroyed = false;
        loadedUrls: string[] = [];
        webContents = {
          debugger: mockDebugger,
          isDestroyed: () => this.destroyed,
          close: () => {
            this.destroyed = true;
          },
          setZoomFactor: (f: number) => {
            this.zoomFactor = f;
          },
          getZoomFactor: () => this.zoomFactor,
          capturePage: async () => ({
            isEmpty: () => false,
            toDataURL: () => 'data:image/png;base64,c3RpbGw=',
            toJPEG: () => Buffer.from('still'),
          }),
          setWindowOpenHandler: () => undefined,
          loadURL: async (url: string) => {
            lifecycleOrder.push(`loadURL:${url}`);
            this.loadedUrls.push(url);
          },
          on: () => undefined,
        };
        constructor() {
          viewInstances.push(this);
        }
        setBounds(b: { x: number; y: number; width: number; height: number }) {
          this.bounds = b;
        }
        setVisible(v: boolean) {
          this.visible = v;
        }
        setBackgroundColor() {
          // noop
        }
      },
    }));

    const { NativeBrowserController, sanitizeNativeBrowserBounds } = await import('../src/nativeBrowser.ts');
    cleanups.push(() => vi.doUnmock('electron'));

    expect(sanitizeNativeBrowserBounds({ x: -5, y: 12.6, width: 640.4, height: 480.8, zoomFactor: 0.75 })).toEqual({
      x: 0,
      y: 13,
      width: 640,
      height: 481,
      zoomFactor: 0.75,
    });

    const ctrl = new NativeBrowserController(() => fakeWindow as never);
    cleanups.push(() => ctrl.destroy());

    const ensured = await ctrl.ensure({ x: 300, y: 60, width: 700, height: 500, zoomFactor: 1 });
    expect(ensured.active).toBe(true);
    expect(ensured.visible).toBe(true);
    expect(ensured.cdpUrl).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/cdp\//u);
    expect(childViews).toHaveLength(1);
    expect(viewInstances[0]?.bounds).toEqual({ x: 300, y: 60, width: 700, height: 500 });
    expect(viewInstances[0]?.loadedUrls).toEqual(['about:blank']);
    // 必须先 addChildView 并完成 about:blank 导航，再 attach debugger，防止 Electron Page.enable 挂起超时
    expect(lifecycleOrder).toEqual(['addChildView', 'loadURL:about:blank', 'debugger.attach']);

    ctrl.setBounds({ x: 320, y: 80, width: 640, height: 400, zoomFactor: 0.5 });
    expect(viewInstances[0]?.bounds).toEqual({ x: 320, y: 80, width: 640, height: 400 });
    expect(viewInstances[0]?.zoomFactor).toBe(0.5);

    const still = await ctrl.captureStill();
    expect(still).toBe('data:image/jpeg;base64,c3RpbGw=');

    ctrl.setVisible(false);
    expect(viewInstances[0]?.visible).toBe(false);
    expect(ctrl.getState().visible).toBe(false);

    await ctrl.destroy();
    expect(ctrl.getState()).toEqual({ active: false, visible: false });
    expect(childViews).toHaveLength(0);
    expect(viewInstances[0]?.destroyed).toBe(true);
  });

  it('debugger 意外 detach 时主动断开客户端并在新连接时自动重新 attach', async () => {
    const dbg = new FakeDebugger();
    const bridge = new CdpBridgeServer(dbg);
    cleanups.push(() => bridge.close());

    const wsUrl = await bridge.start();
    const ws1 = new WebSocket(wsUrl);
    cleanups.push(() => {
      if (ws1.readyState === WebSocket.OPEN || ws1.readyState === WebSocket.CONNECTING) ws1.close();
    });

    await new Promise<void>((resolve, reject) => {
      ws1.addEventListener('open', () => resolve(), { once: true });
      ws1.addEventListener('error', (err) => reject(err), { once: true });
    });

    const closedPromise = new Promise<void>((resolve) => {
      ws1.addEventListener('close', () => resolve(), { once: true });
    });
    dbg.attached = false;
    dbg.emit('detach', {}, 'target closed');
    await closedPromise;

    // 下次重新连接时自动重新 attach debugger
    const ws2 = new WebSocket(wsUrl);
    cleanups.push(() => {
      if (ws2.readyState === WebSocket.OPEN || ws2.readyState === WebSocket.CONNECTING) ws2.close();
    });
    await new Promise<void>((resolve, reject) => {
      ws2.addEventListener('open', () => resolve(), { once: true });
      ws2.addEventListener('error', (err) => reject(err), { once: true });
    });
    expect(dbg.isAttached()).toBe(true);
    expect(dbg.attachCount).toBe(2);
  });
});
