import { request as httpRequest } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { parseRelayFrame, type HostSnapshot, type HostToWebview, type WebviewToHost } from '@harness-deck/shared';
import { createRelayServer, type RelayServerHandle } from '../../relay/src/server.ts';
import { ClientHub } from '../src/host/ClientHub.ts';
import type { KeyValueStore, SecretStore } from '../src/host/HostPlatform.ts';
import { DeviceAuthStore } from '../src/remote/DeviceAuthStore.ts';
import { PushService } from '../src/remote/PushService.ts';
import { RemoteBridgeServer } from '../src/remote/RemoteBridgeServer.ts';
import { authorizeRemoteMessage } from '../src/remote/ScopeGuard.ts';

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

interface SimpleHttpResponse {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

function sendHttp(options: {
  readonly port: number;
  readonly method?: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}): Promise<SimpleHttpResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: options.port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

function extractCookiePair(setCookieHeader: string | string[] | undefined): string {
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : setCookieHeader ? [setCookieHeader] : [];
  for (const raw of list) {
    const first = raw.split(';')[0]?.trim();
    if (first && first.startsWith('hd_device_session=')) return first;
  }
  return '';
}

function nextJsonMessage<T = unknown>(ws: WebSocket): Promise<T> {
  return new Promise((resolve, reject) => {
    const onMsg = (raw: WebSocket.RawData) => {
      cleanup();
      resolve(JSON.parse(raw.toString()) as T);
    };
    const onClose = () => {
      cleanup();
      reject(new Error('WebSocket closed before message'));
    };
    const cleanup = () => {
      ws.off('message', onMsg);
      ws.off('close', onClose);
    };
    ws.on('message', onMsg);
    ws.on('close', onClose);
  });
}

describe('自部署中转服务（Self-hosted Relay）端到端集成', () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn().catch(() => undefined);
    }
  });

  async function createTestBridge(opts: {
    readonly onMessage?: (msg: WebviewToHost, clientId: string) => void;
    readonly locale?: 'zh' | 'en';
  } = {}) {
    const kv = new MemoryKVStore();
    const secrets = new MemorySecretStore();
    const hub = new ClientHub({
      hostKind: 'vscode',
      postToIde: () => undefined,
      isIdeVisible: () => false,
    });
    const deviceAuth = new DeviceAuthStore(kv);
    const pushService = new PushService(kv, deviceAuth, { isWindowFocused: () => false, log: () => undefined });
    const bridge = new RemoteBridgeServer({
      hostKind: 'vscode',
      globalState: kv,
      secrets,
      clientHub: hub,
      deviceAuth,
      pushService,
      port: 0,
      bindHost: '127.0.0.1',
      locale: () => opts.locale ?? 'zh',
      onWebviewMessage: (msg, cid) => opts.onMessage?.(msg, cid),
      onStateChange: () => undefined,
      log: () => undefined,
    });
    cleanups.push(async () => {
      await bridge.stop();
      hub.dispose();
    });
    return { bridge, hub, kv, secrets };
  }

  it('单机根路径直出：鉴权校验 → 反向建连 → 手机端扫码配对、Cookie 校验与 /ws 双向实时通信', async () => {
    const relay: RelayServerHandle = await createRelayServer({
      host: '127.0.0.1',
      port: 0,
      token: 'super-secret-relay-token',
    });
    cleanups.push(() => relay.close());

    // 1. 未连接开发机时：健康检查 200，业务请求返回 503
    const health0 = await sendHttp({ port: relay.port, path: '/_halo/relay/health' });
    expect(health0.status).toBe(200);
    expect(JSON.parse(health0.body)).toMatchObject({ ok: true, mode: 'single', connectedTunnels: 0 });

    const offlineHtml = await sendHttp({ port: relay.port, path: '/' });
    expect(offlineHtml.status).toBe(503);
    expect(offlineHtml.body).toContain('Halo');

    const offlineApi = await sendHttp({ port: relay.port, path: '/api/health' });
    expect(offlineApi.status).toBe(503);

    const receivedFromMobile: { msg: WebviewToHost; clientId: string }[] = [];
    const { bridge, hub } = await createTestBridge({
      onMessage: (msg, clientId) => {
        receivedFromMobile.push({ msg, clientId });
        if (msg.type === 'ready') {
          hub.sendTo(clientId, {
            type: 'toast',
            payload: { level: 'info', text: 'hello-via-relay' },
          });
        }
      },
    });

    const relayUrl = `http://127.0.0.1:${relay.port}`;

    // 2. 错误的接入密钥会被拒绝，状态变为 error
    const badCfg = await bridge.updateRelayConfig({ serverUrl: relayUrl, token: 'wrong-token' });
    expect(badCfg.ok).toBe(true);
    const badView = await bridge.setRelayEnabled(true);
    expect(badView.status).toBe('error');
    expect(badView.error).toContain('401');

    // 3. 正确密钥连接成功，自动上报路由、公网地址与推送深链
    const okCfg = await bridge.updateRelayConfig({ serverUrl: relayUrl, token: 'super-secret-relay-token' });
    expect(okCfg.ok).toBe(true);
    const okView = await bridge.setRelayEnabled(true);
    expect(okView.status).toBe('connected');
    expect(okView.publicUrl).toBe(relayUrl);
    expect(okView.hasToken).toBe(true);
    expect(relay.connectedTunnelIds()).toEqual(['default']);

    expect(bridge.getRoutes()).toContainEqual({ kind: 'relay', url: relayUrl });
    expect(bridge.buildSessionUrl('sess-1')).toBe(`${relayUrl}/?session=sess-1`);

    // 4. 通过 relay 路由生成一次性配对码
    const state = await bridge.generatePairing({ scope: 'operate', routeKind: 'relay' });
    expect(state.pairing?.routeKind).toBe('relay');
    expect(state.pairing?.url.startsWith(`${relayUrl}/pair#code=`)).toBe(true);
    const code = state.pairing!.code;

    // 5. 手机浏览器经中转访问首页与 PWA Manifest
    const htmlRes = await sendHttp({ port: relay.port, path: '/' });
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.body).toContain("window.__HARNESS_DECK_CLIENT_SURFACE__ = 'mobile-web'");

    const manifestRes = await sendHttp({ port: relay.port, path: '/manifest.webmanifest' });
    expect(manifestRes.status).toBe(200);
    expect(JSON.parse(manifestRes.body)).toMatchObject({ short_name: 'Halo' });

    // 6. 手机端经中转提交 /api/pair 换取 HttpOnly Cookie
    const pairRes = await sendHttp({
      port: relay.port,
      method: 'POST',
      path: '/api/pair',
      headers: {
        'Content-Type': 'application/json',
        Origin: relayUrl,
      },
      body: JSON.stringify({ code, deviceName: 'iPhone via Relay' }),
    });
    expect(pairRes.status).toBe(200);
    const pairJson = JSON.parse(pairRes.body) as { ok: boolean; device: { name: string; scope: string } };
    expect(pairJson.ok).toBe(true);
    expect(pairJson.device.name).toBe('iPhone via Relay');

    const cookie = extractCookiePair(pairRes.headers['set-cookie']);
    expect(cookie).toContain('hd_device_session=');

    // 7. 携带 Cookie 校验 /api/auth/session
    const sessRes = await sendHttp({
      port: relay.port,
      path: '/api/auth/session',
      headers: { Cookie: cookie },
    });
    expect(sessRes.status).toBe(200);
    expect(JSON.parse(sessRes.body)).toMatchObject({ authenticated: true });

    // 8. 无 Cookie 建立 /ws 经中转透传准确返回 401
    const unauthStatus = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${relay.port}/ws`, {
        headers: { Origin: relayUrl },
      });
      ws.once('unexpected-response', (_req, res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      ws.once('open', () => {
        ws.close();
        reject(new Error('Expected 401 rejection'));
      });
      ws.once('error', () => undefined);
    });
    expect(unauthStatus).toBe(401);

    // 9. 携带 Cookie 建立 /ws 经中转双向通信
    const mobileWs = new WebSocket(`ws://127.0.0.1:${relay.port}/ws`, {
      headers: { Cookie: cookie, Origin: relayUrl },
    });
    cleanups.push(async () => {
      if (mobileWs.readyState === WebSocket.OPEN || mobileWs.readyState === WebSocket.CONNECTING) {
        mobileWs.close();
      }
    });

    await new Promise<void>((resolve, reject) => {
      mobileWs.once('open', () => resolve());
      mobileWs.once('error', reject);
    });

    const toastPromise = nextJsonMessage<HostToWebview>(mobileWs);
    mobileWs.send(JSON.stringify({ type: 'ready', payload: {} }));
    const receivedToast = await toastPromise;
    expect(receivedToast).toEqual({
      type: 'toast',
      payload: { level: 'info', text: 'hello-via-relay' },
    });
    expect(receivedFromMobile.some((item) => item.msg.type === 'ready')).toBe(true);

    // 10. ScopeGuard 对 operate 放行中转配置，对 read-only 保持拦截
    expect(
      authorizeRemoteMessage('operate', {
        type: 'setRemoteRelayConfig',
        payload: { serverUrl: 'https://relay.example.com' },
      }).ok,
    ).toBe(true);
    expect(
      authorizeRemoteMessage('operate', {
        type: 'setRemoteRelayEnabled',
        payload: { enabled: false },
      }).ok,
    ).toBe(true);
    expect(
      authorizeRemoteMessage('read-only', {
        type: 'setRemoteRelayConfig',
        payload: { serverUrl: 'https://evil.example.com' },
      }).ok,
    ).toBe(false);
    expect(
      authorizeRemoteMessage('read-only', {
        type: 'setRemoteRelayEnabled',
        payload: { enabled: false },
      }).ok,
    ).toBe(false);

    // 11. 关闭自建中转后隧道断开，活跃手机 WS 立即收到断连事件，再访问返回 503
    const mobileClosed = new Promise<number>((resolve) => {
      mobileWs.once('close', (code) => resolve(code));
    });
    const stoppedView = await bridge.setRelayEnabled(false);
    expect(stoppedView.status).toBe('stopped');
    await mobileClosed;
    expect(relay.connectedTunnelIds()).toEqual([]);

    const afterStop = await sendHttp({ port: relay.port, path: '/api/health' });
    expect(afterStop.status).toBe(503);
  });

  it('多开发机子域名路由（RELAY_BASE_DOMAIN）：不同 tunnelId 隔离路由到各自开发机', async () => {
    const relay = await createRelayServer({
      host: '127.0.0.1',
      port: 0,
      token: 'multi-host-token',
      baseDomain: 'halo.test',
    });
    cleanups.push(() => relay.close());

    const alpha = await createTestBridge({ locale: 'zh' });
    const beta = await createTestBridge({ locale: 'en' });

    const relayUrl = `http://127.0.0.1:${relay.port}`;

    await alpha.bridge.updateRelayConfig({ serverUrl: relayUrl, tunnelId: 'alpha', token: 'multi-host-token' });
    const alphaView = await alpha.bridge.setRelayEnabled(true);
    expect(alphaView.status).toBe('connected');
    expect(alphaView.publicUrl).toBe('http://alpha.halo.test');

    await beta.bridge.updateRelayConfig({ serverUrl: relayUrl, tunnelId: 'beta', token: 'multi-host-token' });
    const betaView = await beta.bridge.setRelayEnabled(true);
    expect(betaView.status).toBe('connected');
    expect(betaView.publicUrl).toBe('http://beta.halo.test');

    expect([...relay.connectedTunnelIds()].sort()).toEqual(['alpha', 'beta']);

    const alphaHtml = await sendHttp({
      port: relay.port,
      path: '/',
      headers: { Host: 'alpha.halo.test' },
    });
    expect(alphaHtml.status).toBe(200);
    expect(alphaHtml.body).toContain('<html lang="zh-CN">');

    const betaHtml = await sendHttp({
      port: relay.port,
      path: '/',
      headers: { Host: 'beta.halo.test' },
    });
    expect(betaHtml.status).toBe(200);
    expect(betaHtml.body).toContain('<html lang="en">');

    const unknownSub = await sendHttp({
      port: relay.port,
      path: '/api/health',
      headers: { Host: 'gamma.halo.test' },
    });
    expect(unknownSub.status).toBe(503);
  });

  it('安全校验：parseRelayFrame 拒绝畸形帧、Relay 不因畸形 URL 崩溃、ClientHub 对 mobile-web 剥离 webhook 密钥', async () => {
    expect(parseRelayFrame('{"type":"http.response.head","id":"1","status":999,"headers":{}}')).toBeUndefined();
    expect(parseRelayFrame('{"type":"http.request","id":"1","method":"GET","url":"/ok","headers":"bad"}')).toBeUndefined();
    expect(parseRelayFrame('{"type":"unknown.frame","id":"1"}')).toBeUndefined();
    expect(
      parseRelayFrame('{"type":"http.response.head","id":"1","status":200,"headers":{"content-type":"text/plain"}}'),
    ).toMatchObject({ type: 'http.response.head', status: 200 });

    const relay = await createRelayServer({ host: '127.0.0.1', port: 0, token: 'sec-token' });
    cleanups.push(() => relay.close());

    // 畸形 URL 不得崩溃 Relay，健康检查仍可正常响应
    const badRes = await sendHttp({ port: relay.port, path: '//:80/' }).catch(() => ({ status: 400, headers: {}, body: '' }));
    expect([400, 503]).toContain(badRes.status);
    const health = await sendHttp({ port: relay.port, path: '/_halo/relay/health' });
    expect(health.status).toBe(200);

    // ClientHub 向 mobile-web 投递 snapshot 时剥离 webhook.secret 与 channels[*].secret
    const received: HostToWebview[] = [];
    const hub = new ClientHub({
      hostKind: 'vscode',
      postToIde: () => undefined,
      isIdeVisible: () => false,
    });
    cleanups.push(async () => hub.dispose());
    hub.registerClient({
      id: 'mobile-1',
      surface: 'mobile-web',
      scope: 'operate',
      visible: true,
      send: (msg: HostToWebview) => received.push(msg),
    });
    const fakeSnapshot = {
      remote: {
        push: {
          webPushEnabled: true,
          suppressWhenFocused: false,
          vapidPublicKey: 'pub',
          subscriptionCount: 0,
          webhook: {
            enabled: true,
            preset: 'telegram',
            url: 'https://api.telegram.org/bot',
            secret: 'top-secret-webhook-token',
            channels: {
              telegram: { enabled: true, url: 'https://api.telegram.org/bot', secret: 'channel-secret' },
            },
          },
        },
      },
    } as unknown as HostSnapshot;
    hub.sendTo('mobile-1', { type: 'snapshot', payload: fakeSnapshot });
    expect(received).toHaveLength(1);
    const snap = received[0]!;
    expect(snap.type).toBe('snapshot');
    if (snap.type === 'snapshot') {
      expect(snap.payload.remote?.push?.webhook.secret).toBeUndefined();
      expect(snap.payload.remote?.push?.webhook.channels?.telegram?.secret).toBeUndefined();
      expect(snap.payload.remote?.push?.webhook.url).toBe('https://api.telegram.org/bot');
    }
  });
});
