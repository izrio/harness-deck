import { createDecipheriv, createECDH, hkdfSync } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import {
  decodeRelayFramePayload,
  isCompressedRelayEnvelope,
  type HostSnapshot,
  type HostToWebview,
  type WebviewToHost,
} from '@harness-deck/shared';
import { ClientHub } from '../src/host/ClientHub.ts';
import type { KeyValueStore } from '../src/host/HostPlatform.ts';
import { DeviceAuthStore, parseCookieHeader } from '../src/remote/DeviceAuthStore.ts';
import {
  buildWslPortProxyCommand,
  hasMatchingPortProxyRule,
  listLanInterfaces,
  mergeLanInterfaces,
  parseWindowsIpconfigOutput,
  parseWindowsPortProxyV4,
} from '../src/remote/NetworkInterfaces.ts';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { PairingManager, HandoffManager } from '../src/remote/PairingManager.ts';
import {
  extractQuickTunnelUrl,
  parseCloudflaredVersion,
  probeCloudflared,
  QuickTunnelManager,
} from '../src/remote/QuickTunnelService.ts';
import {
  buildVapidAuthorizationHeader,
  encryptWebPushPayload,
  formatWebhookRequest,
  generateVapidKeys,
  PushService,
} from '../src/remote/PushService.ts';
import { RemoteBridgeServer } from '../src/remote/RemoteBridgeServer.ts';
import { authorizeRemoteMessage, isAllowedHostHeader, isAllowedOriginHeader } from '../src/remote/ScopeGuard.ts';
import { configureTailscaleServe, normalizeTunnelUrl, parseTailscaleStatusJson, probeTailscaleStatus } from '../src/remote/TailscaleService.ts';
import { buildMobileDiffContent, buildMobileFileContent } from '../src/remote/mobileDiff.ts';
import { readHeadlessServerStatus, runHeadlessServer } from '../src/sidecar/headlessServer.ts';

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

function makeMinimalSnapshot(overrides: Partial<HostSnapshot> = {}): HostSnapshot {
  return {
    runtime: { kind: 'connected', version: '1.0.0', newerThanTested: false },
    connection: 'connected',
    sessions: [],
    tabs: { items: [{ key: 't1', title: 'S1', running: false }], active: 't1' },
    session: { title: 'S1', running: false, hasOlder: false, loadingOlder: false, sync: 'idle' },
    items: [],
    models: { options: [] },
    interactions: [],
    permissions: { options: [] },
    workspace: { dirtyFiles: 0 },
    context: { includeActiveByDefault: true, pinned: [] },
    commands: [],
    locale: 'zh',
    appearance: {},
    backends: { items: [{ id: 'dsh', name: 'DeepSeek', kind: 'dsh' }], active: 'dsh' },
    ...overrides,
  };
}

function waitForOpen(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.OPEN) return Promise.resolve();
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', (err) => reject(err));
  });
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

function waitForClose(ws: WebSocket): Promise<{ readonly code: number; readonly reason: string }> {
  return new Promise((resolve) => {
    ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
  });
}

describe('HD-22 ClientHub 单播与广播隔离', () => {
  it('区分 IDE 与 mobile-web 客户端，单播不干扰其他客户端，仅对 read-only 剥离快照里的配对码', () => {
    const ideMsgs: HostToWebview[] = [];
    const mobileMsgs: HostToWebview[] = [];
    const readOnlyMsgs: HostToWebview[] = [];
    let remoteChanges = 0;

    const hub = new ClientHub({
      hostKind: 'vscode',
      postToIde: (m) => ideMsgs.push(m),
      isIdeVisible: () => false,
      onRemoteClientsChanged: () => {
        remoteChanges += 1;
      },
    });

    const unregister = hub.registerClient({
      id: 'remote:dev1:c1',
      surface: 'mobile-web',
      scope: 'operate',
      deviceId: 'dev1',
      visible: true,
      send: (m) => mobileMsgs.push(m),
    });
    const unregisterRo = hub.registerClient({
      id: 'remote:dev2:c2',
      surface: 'mobile-web',
      scope: 'read-only',
      deviceId: 'dev2',
      visible: false,
      send: (m) => readOnlyMsgs.push(m),
    });

    expect(remoteChanges).toBe(2);
    expect(hub.remoteClientCount()).toBe(2);
    expect(hub.isAnyClientVisible()).toBe(true);

    const snap = makeMinimalSnapshot({
      remote: {
        enabled: true,
        running: true,
        bindHost: '0.0.0.0',
        interfaces: [],
        scope: 'operate',
        connectedClients: 2,
        devices: [],
        pairing: {
          url: 'http://192.168.1.2:8080/pair#code=secret',
          code: 'secret',
          scope: 'operate',
          expiresAt: 9999999,
          routeKind: 'lan',
        },
      },
    });

    hub.sendTo('remote:dev1:c1', { type: 'snapshot', payload: snap });
    hub.sendTo('remote:dev2:c2', { type: 'snapshot', payload: snap });
    expect(ideMsgs).toHaveLength(0);
    expect(mobileMsgs).toHaveLength(1);
    expect(readOnlyMsgs).toHaveLength(1);
    const stamped = mobileMsgs[0]!;
    expect(stamped.type).toBe('snapshot');
    if (stamped.type === 'snapshot') {
      expect(stamped.payload.clientSurface).toBe('mobile-web');
      expect(stamped.payload.clientScope).toBe('operate');
      expect(stamped.payload.remote?.pairing?.code).toBe('secret');
    }
    const stampedRo = readOnlyMsgs[0]!;
    expect(stampedRo.type).toBe('snapshot');
    if (stampedRo.type === 'snapshot') {
      expect(stampedRo.payload.clientSurface).toBe('mobile-web');
      expect(stampedRo.payload.clientScope).toBe('read-only');
      expect(stampedRo.payload.remote?.pairing).toBeUndefined();
    }

    hub.broadcast({ type: 'toast', payload: { level: 'info', text: 'hello' } });
    expect(ideMsgs).toHaveLength(1);
    expect(mobileMsgs).toHaveLength(2);
    expect(readOnlyMsgs).toHaveLength(2);

    unregister();
    unregisterRo();
    expect(hub.remoteClientCount()).toBe(0);
  });
});

describe('HD-23 PairingManager / DeviceAuthStore / ScopeGuard / NetworkInterfaces', () => {
  it('PairingManager 支持 5 分钟有效期、单次使用作废及 5 次失败自动锁定', () => {
    let now = 10_000;
    const pm = new PairingManager(() => now);
    const view = pm.generate({ scope: 'operate', baseUrl: 'http://192.168.1.10:5000/', routeKind: 'lan' });
    expect(view.url).toBe(`http://192.168.1.10:5000/pair#code=${view.code}`);

    for (let i = 0; i < 4; i += 1) {
      const fail = pm.verify('wrong');
      expect(fail).toEqual({ ok: false, reason: 'invalid', remainingAttempts: 4 - i });
    }
    expect(pm.verify('wrong')).toEqual({ ok: false, reason: 'locked', remainingAttempts: 0 });
    expect(pm.verify(view.code)).toEqual({ ok: false, reason: 'missing' });

    const view2 = pm.generate({ scope: 'read-only', baseUrl: 'http://192.168.1.10:5000', routeKind: 'lan', ttlMs: 1_000 });
    expect(pm.verify(view2.code)).toEqual({ ok: true, scope: 'read-only', routeKind: 'lan' });
    expect(pm.verify(view2.code)).toEqual({ ok: false, reason: 'missing' });

    const view3 = pm.generate({ scope: 'operate', baseUrl: 'http://192.168.1.10:5000', routeKind: 'lan', ttlMs: 100 });
    now += 200;
    expect(pm.verify(view3.code)).toEqual({ ok: false, reason: 'expired' });
  });

  it('DeviceAuthStore 只存哈希并支持 Cookie 校验与设备吊销', async () => {
    const kv = new MemoryKVStore();
    const store = new DeviceAuthStore(kv, () => 1_000);
    const { device, cookieValue } = await store.issueDevice('iPhone', 'operate');

    expect(device.tokenHash).toMatch(/^[a-f0-9]{64}$/u);
    expect(cookieValue).not.toContain(device.tokenHash);
    expect(store.verifyCookie(cookieValue)?.id).toBe(device.id);
    expect(store.verifyCookie(`${device.id}.bad`)).toBeUndefined();

    const parsed = parseCookieHeader(`foo=1; hd_device_session=${encodeURIComponent(cookieValue)}`);
    expect(parsed.hd_device_session).toBe(cookieValue);

    expect(await store.revokeDevice(device.id)).toBe(true);
    expect(store.verifyCookie(cookieValue)).toBeUndefined();
  });

  it('ScopeGuard 校验 Host/Origin 与 read-only / operate 权限边界', () => {
    const hosts = new Set(['192.168.1.5', 'localhost']);
    expect(isAllowedHostHeader('192.168.1.5:8080', hosts)).toBe(true);
    expect(isAllowedHostHeader('evil.example.com:8080', hosts)).toBe(false);
    expect(isAllowedOriginHeader('http://192.168.1.5:8080', hosts)).toBe(true);
    expect(isAllowedOriginHeader('https://evil.example.com', hosts)).toBe(false);

    expect(authorizeRemoteMessage('read-only', { type: 'ready', payload: {} }).ok).toBe(true);
    expect(authorizeRemoteMessage('read-only', { type: 'sendMessage', payload: { text: 'hi' } }).ok).toBe(false);
    expect(authorizeRemoteMessage('read-only', { type: 'openProject', payload: { path: '/repo/beta', inPlace: true } }).ok).toBe(false);
    expect(authorizeRemoteMessage('read-only', { type: 'installBackend', payload: { id: 'pi' } }).ok).toBe(false);
    expect(authorizeRemoteMessage('read-only', { type: 'setPreferences', payload: { advanced: { backendTrace: true } } }).ok).toBe(false);
    expect(authorizeRemoteMessage('operate', { type: 'sendMessage', payload: { text: 'hi' } }).ok).toBe(true);
    expect(authorizeRemoteMessage('operate', { type: 'openProject', payload: { path: '/repo/beta', inPlace: true } }).ok).toBe(true);
    expect(authorizeRemoteMessage('owner', { type: 'openProject', payload: { path: '/repo/beta', inPlace: true } }).ok).toBe(true);
    expect(authorizeRemoteMessage('operate', { type: 'installBackend', payload: { id: 'pi' } }).ok).toBe(true);
    expect(authorizeRemoteMessage('operate', { type: 'setPreferences', payload: { advanced: { backendTrace: true } } }).ok).toBe(true);
  });

  it('NetworkInterfaces 过滤 Docker / WSL 虚拟网卡并优先私有 LAN IP', () => {
    const result = listLanInterfaces({
      docker0: [{ address: '172.17.0.1', netmask: '255.255.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: null }],
      eth0: [{ address: '192.168.1.88', netmask: '255.255.255.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: null }],
    });
    expect(result.preferredAddress).toBe('192.168.1.88');
    expect(result.candidates).toEqual([{ name: 'eth0', address: '192.168.1.88' }]);
  });

  it('WSL 环境下解析 Windows ipconfig（中英文）与 portproxy，并优先使用 Windows 宿主机局域网 IP', () => {
    const zhIpconfig = `
Windows IP 配置

以太网适配器 以太网:

   连接特定的 DNS 后缀 . . . . . . . :
   本地链接 IPv6 地址. . . . . . . . : fe80::59ac:2662:993f:619a%6
   IPv4 地址 . . . . . . . . . . . . : 192.168.100.32
   子网掩码  . . . . . . . . . . . . : 255.255.255.0
   默认网关. . . . . . . . . . . . . : 192.168.100.251

以太网适配器 vEthernet (WSL (Hyper-V firewall)):

   IPv4 地址 . . . . . . . . . . . . : 172.21.144.1
   子网掩码  . . . . . . . . . . . . : 255.255.240.0
   默认网关. . . . . . . . . . . . . :
`;
    const winIfaces = parseWindowsIpconfigOutput(zhIpconfig);
    expect(winIfaces).toEqual([{ name: '以太网', address: '192.168.100.32', hasGateway: true }]);

    const enIpconfig = `
Windows IP Configuration

Ethernet adapter HostOnly:
   IPv4 Address. . . . . . . . . . . : 10.0.50.2
   Subnet Mask . . . . . . . . . . . : 255.255.255.0
   Default Gateway . . . . . . . . . :

Wireless LAN adapter Wi-Fi:
   IPv4 Address. . . . . . . . . . . : 192.168.1.45
   Subnet Mask . . . . . . . . . . . : 255.255.255.0
   Default Gateway . . . . . . . . . : 192.168.1.1
`;
    expect(parseWindowsIpconfigOutput(enIpconfig)[0]).toEqual({
      name: 'Wi-Fi',
      address: '192.168.1.45',
      hasGateway: true,
    });

    // WSL2 NAT 模式：Windows LAN IP 优先于 WSL 内部 eth0
    const natMerged = mergeLanInterfaces(
      {
        eth0: [{ address: '172.21.154.63', netmask: '255.255.240.0', family: 'IPv4', mac: '00:15:5d:28:71:c9', internal: false, cidr: null }],
      },
      winIfaces,
    );
    expect(natMerged.preferredAddress).toBe('192.168.100.32');
    expect(natMerged.candidates).toEqual([
      { name: 'Windows · 以太网', address: '192.168.100.32' },
      { name: 'WSL · eth0', address: '172.21.154.63' },
    ]);
    expect(natMerged.localAddresses.has('192.168.100.32')).toBe(false);
    expect(natMerged.wslAddress).toBe('172.21.154.63');

    // WSL2 Mirrored 模式：Windows LAN IP 已在 Linux 网卡中，自动去重且直接作为本机地址
    const mirroredMerged = mergeLanInterfaces(
      {
        eth0: [{ address: '192.168.100.32', netmask: '255.255.255.0', family: 'IPv4', mac: '00:15:5d:28:71:c9', internal: false, cidr: null }],
      },
      winIfaces,
    );
    expect(mirroredMerged.candidates).toEqual([{ name: '以太网', address: '192.168.100.32' }]);
    expect(mirroredMerged.localAddresses.has('192.168.100.32')).toBe(true);

    // portproxy 规则解析与匹配
    const rules = parseWindowsPortProxyV4(`
Listen on ipv4:             Connect to ipv4:

Address         Port        Address         Port
--------------- ----------  --------------- ----------
0.0.0.0         37890       172.21.154.63   37890
`);
    expect(rules).toEqual([
      { listenAddress: '0.0.0.0', listenPort: 37890, connectAddress: '172.21.154.63', connectPort: 37890 },
    ]);
    expect(hasMatchingPortProxyRule(rules, 37890, '172.21.154.63', '192.168.100.32')).toBe(true);
    expect(hasMatchingPortProxyRule(rules, 37891, '172.21.154.63', '192.168.100.32')).toBe(false);
    expect(buildWslPortProxyCommand(37890, '172.21.154.63')).toContain('connectaddress=172.21.154.63');
  });

  it('RemoteBridgeServer 在 WSL2 NAT 下生成 Windows LAN 配对地址、放行对应 Host 并支持刷新 portproxy 状态', async () => {
    const kv = new MemoryKVStore();
    const hub = new ClientHub({
      hostKind: 'vscode',
      postToIde: () => undefined,
      isIdeVisible: () => false,
    });
    const deviceAuth = new DeviceAuthStore(kv);
    const pushService = new PushService(kv, deviceAuth, { isWindowFocused: () => false, log: () => undefined });

    let portProxyReady = false;
    let listeningPort = 37890;
    const bridge: RemoteBridgeServer = new RemoteBridgeServer({
      hostKind: 'vscode',
      globalState: kv,
      clientHub: hub,
      deviceAuth,
      pushService,
      port: 0,
      bindHost: '0.0.0.0',
      locale: () => 'zh',
      onWebviewMessage: () => undefined,
      onStateChange: () => undefined,
      log: () => undefined,
      wslNetworkProbe: async () => ({
        windowsInterfaces: [{ name: '以太网', address: '192.168.100.32', hasGateway: true }],
        portProxyRules: portProxyReady
          ? [
              {
                listenAddress: '0.0.0.0',
                listenPort: listeningPort,
                connectAddress: '127.0.0.1',
                connectPort: listeningPort,
              },
            ]
          : [],
      }),
    });

    const getHealthStatus = (hostHeader: string, port: number): Promise<number> =>
      new Promise((resolve, reject) => {
        const req = httpRequest(
          { hostname: '127.0.0.1', port, path: '/api/health', method: 'GET', headers: { Host: hostHeader } },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.once('error', reject);
        req.end();
      });

    try {
      const state = await bridge.generatePairing({ routeKind: 'lan', scope: 'operate' });
      listeningPort = state.port ?? 37890;
      expect(state.selectedHost).toBe('192.168.100.32');
      expect(state.pairing?.url).toMatch(/^http:\/\/192\.168\.100\.32:\d+\/pair#code=/u);
      expect(state.wslNat?.active).toBe(true);
      expect(state.wslNat?.windowsAddress).toBe('192.168.100.32');
      expect(state.wslNat?.portProxyConfigured).toBe(false);
      expect(state.wslNat?.setupCommand).toContain(`listenport=${state.port}`);

      // Host 校验必须放行 Windows 宿主机 LAN IP，且仍拒绝伪造 Host
      expect(await getHealthStatus(`192.168.100.32:${listeningPort}`, listeningPort)).toBe(200);
      expect(await getHealthStatus(`evil.example.com:${listeningPort}`, listeningPort)).toBe(403);

      // 配置完 portproxy 后点击刷新，状态转为就绪
      portProxyReady = true;
      const refreshed = await bridge.refreshNetwork(false);
      expect(refreshed.wslNat?.portProxyConfigured).toBe(true);
    } finally {
      await bridge.stop();
    }
  });
});

describe('HD-25 mobileDiff', () => {
  it('构建 pair 与只读文件预览，超出 2000 行时截断', async () => {
    const diff = await buildMobileDiffContent(
      {
        kind: 'contents',
        path: 'src/app.ts',
        before: 'const a = 1;\n',
        after: 'const a = 2;\nconst b = 3;\n',
        created: false,
        scope: 'turn',
      },
      async () => undefined,
    );
    expect(diff.kind).toBe('pair');
    expect(diff.language).toBe('typescript');
    expect(diff.additions).toBe(2);
    expect(diff.deletions).toBe(1);

    const bigText = Array.from({ length: 2_100 }, (_, i) => `line ${i}`).join('\n');
    const fileView = buildMobileFileContent('README.md', bigText);
    expect(fileView.kind).toBe('file');
    expect(fileView.truncated).toBe(true);
    expect(fileView.readonly).toBe(true);
  });
});

describe('HD-26 TailscaleService', () => {
  it('解析 tailscale status --json 并处理 ENOENT / serve 配置失败回退命令', async () => {
    const parsed = parseTailscaleStatusJson(
      JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'devbox.tailnet.ts.net.' } }),
      JSON.stringify({ Web: { 'devbox.tailnet.ts.net:443': {} } }),
    );
    expect(parsed).toEqual({
      installed: true,
      loggedIn: true,
      dnsName: 'devbox.tailnet.ts.net',
      serveUrl: 'https://devbox.tailnet.ts.net',
      serveEnabled: true,
    });

    const missing = await probeTailscaleStatus(async () => {
      const err = new Error('not found') as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    });
    expect(missing).toEqual({ installed: false, loggedIn: false });

    const permDenied = await configureTailscaleServe(8443, true, async () => {
      throw new Error('permission denied');
    });
    expect(permDenied.ok).toBe(false);
    expect(permDenied.manualCommand).toBe('tailscale serve --bg http://127.0.0.1:8443');

    expect(normalizeTunnelUrl('https://deck.example.com/path')).toBe('https://deck.example.com');
    expect(normalizeTunnelUrl('http://insecure.example.com')).toBeUndefined();
  });
});

describe('HD-27 PushService', () => {
  it('生成 VAPID 密钥、RFC 8291/8292 加密推送、Webhook 模板、焦点抑制与 410 清理', async () => {
    const kv = new MemoryKVStore();
    const devices = new DeviceAuthStore(kv);
    const { device } = await devices.issueDevice('Pixel', 'operate');
    // 生成合法 P-256 客户端订阅密钥
    const clientVapid = generateVapidKeys();
    await devices.setPushSubscription(device.id, {
      endpoint: 'https://push.example.test/sub/1',
      keys: {
        p256dh: clientVapid.publicKey,
        auth: Buffer.from('0123456789abcdef').toString('base64url'),
      },
    });

    const calls: { url: string; method?: string; headers?: Record<string, string> }[] = [];
    let webPushCalls = 0;
    let focused = true;
    const push = new PushService(kv, devices, {
      isWindowFocused: () => focused,
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({
          url,
          method: init?.method ?? 'GET',
          headers: (init?.headers as Record<string, string>) ?? {},
        });
        if (url.includes('push.example.test')) {
          webPushCalls += 1;
          return new Response('', { status: webPushCalls === 1 ? 201 : 410 });
        }
        return new Response('', { status: 200 });
      }) as typeof fetch,
    });

    const vapid = await push.ensureVapidKeys();
    expect(buildVapidAuthorizationHeader('https://push.example.test/sub/1', vapid, undefined, 1_700_000_000)).toContain('vapid t=');

    // 真实 RFC 8291（aes128gcm）解密往返校验
    const ua = createECDH('prime256v1');
    ua.generateKeys();
    const authSecret = Buffer.from('0123456789abcdef');
    const plaintext = JSON.stringify({ title: 'Halo', body: 'Approve bash' });
    const encrypted = encryptWebPushPayload(
      {
        endpoint: 'https://push.example.test/sub/roundtrip',
        keys: { p256dh: ua.getPublicKey().toString('base64url'), auth: authSecret.toString('base64url') },
      },
      plaintext,
    );
    const salt = encrypted.subarray(0, 16);
    const idLen = encrypted[20]!;
    expect(idLen).toBe(65);
    const asPublic = encrypted.subarray(21, 21 + idLen);
    const bodyAndTag = encrypted.subarray(21 + idLen);
    const ciphertext = bodyAndTag.subarray(0, bodyAndTag.length - 16);
    const authTag = bodyAndTag.subarray(bodyAndTag.length - 16);
    const shared = ua.computeSecret(asPublic);
    const infoAuth = Buffer.concat([Buffer.from('WebPush: info\0', 'utf8'), ua.getPublicKey(), asPublic]);
    const ikm = Buffer.from(hkdfSync('sha256', shared, authSecret, infoAuth, 32));
    const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16));
    const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12));
    const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    expect(decrypted.at(-1)).toBe(0x02);
    expect(decrypted.subarray(0, decrypted.length - 1).toString('utf8')).toBe(plaintext);

    // 桌面焦点抑制开启且窗口聚焦时不推送
    const suppressed = await push.dispatch({ kind: 'attention', title: 'HD', body: 'Need approval' });
    expect(suppressed).toEqual({ webPushSent: 0, webhookSent: false });
    expect(calls).toHaveLength(0);

    // 切到后台 + 开启 Webhook
    focused = false;
    await push.updateConfig({
      webhook: { enabled: true, preset: 'ntfy', url: 'https://ntfy.example.test/hd' },
    });
    const sent = await push.dispatch({ kind: 'attention', title: 'HD', body: 'Need approval', url: '/?session=s1' });
    expect(sent).toEqual({ webPushSent: 1, webhookSent: true });
    expect(calls).toHaveLength(2);

    // 再次发送触发 410 Gone 自动清理订阅
    await push.dispatch({ kind: 'turnComplete', title: 'HD', body: 'Done' });
    expect(devices.listPushSubscriptions()).toHaveLength(0);

    const bark = formatWebhookRequest(
      { enabled: true, preset: 'bark', url: 'https://api.day.app/key' },
      { kind: 'test', title: 'Halo', body: 'Hello' },
    );
    expect(JSON.parse(bark!.body)).toMatchObject({ title: 'Halo', body: 'Hello', group: 'Halo' });
  });

  it('主流 IM Webhook 预设（飞书 / 企业微信 / 钉钉 / Telegram / Slack / Discord）正确生成请求体、加签与可点击会话链接', () => {
    const payload = {
      kind: 'attention' as const,
      title: 'Halo',
      body: 'Approve bash',
      sessionId: 's-42',
      url: '/?session=s-42',
      externalUrl: 'https://demo.trycloudflare.com/?session=s-42',
    };

    const feishu = formatWebhookRequest(
      { enabled: true, preset: 'feishu', url: 'https://open.feishu.cn/open-apis/bot/v2/hook/tok', secret: 'sec-1' },
      payload,
      1_700_000_000_000,
    );
    const feishuBody = JSON.parse(feishu!.body) as Record<string, unknown>;
    expect(feishuBody.msg_type).toBe('post');
    expect(typeof feishuBody.sign).toBe('string');
    expect(feishu!.body).toContain('https://demo.trycloudflare.com/?session=s-42');

    const wecom = formatWebhookRequest(
      { enabled: true, preset: 'wecom', url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc' },
      payload,
    );
    expect(JSON.parse(wecom!.body)).toMatchObject({ msgtype: 'markdown' });
    expect(wecom!.body).toContain('[打开会话](https://demo.trycloudflare.com/?session=s-42)');

    const dingtalk = formatWebhookRequest(
      { enabled: true, preset: 'dingtalk', url: 'https://oapi.dingtalk.com/robot/send?access_token=abc', secret: 'SEC123' },
      payload,
      1_700_000_000_000,
    );
    expect(dingtalk!.url).toContain('timestamp=1700000000000');
    expect(dingtalk!.url).toContain('sign=');
    expect(JSON.parse(dingtalk!.body)).toMatchObject({ msgtype: 'markdown' });

    const telegram = formatWebhookRequest(
      { enabled: true, preset: 'telegram', url: 'https://api.telegram.org/bot123:abc/sendMessage?chat_id=9988' },
      payload,
    );
    expect(telegram!.url).toBe('https://api.telegram.org/bot123:abc/sendMessage');
    expect(JSON.parse(telegram!.body)).toMatchObject({ chat_id: '9988', parse_mode: 'HTML' });
    expect(telegram!.body).toContain('https://demo.trycloudflare.com/?session=s-42');

    const slack = formatWebhookRequest(
      { enabled: true, preset: 'slack', url: 'https://hooks.slack.com/services/T1/B1/X1' },
      payload,
    );
    expect(slack!.body).toContain('<https://demo.trycloudflare.com/?session=s-42|Open Session>');

    const discord = formatWebhookRequest(
      { enabled: true, preset: 'discord', url: 'https://discord.com/api/webhooks/1/tok' },
      payload,
    );
    expect(JSON.parse(discord!.body)).toMatchObject({
      embeds: [{ title: 'Halo', description: 'Approve bash', url: 'https://demo.trycloudflare.com/?session=s-42' }],
    });

    // 方案 A 渠道专属字段：Bark 纯 Device Key + 自定义分组、ntfy Bearer Token、Telegram 分字段 Token + Chat ID + 代理、Custom Bearer Token
    const barkKeyOnly = formatWebhookRequest(
      { enabled: true, preset: 'bark', url: 'myDeviceKey123', group: 'Work' },
      payload,
    );
    expect(barkKeyOnly!.url).toBe('https://api.day.app/myDeviceKey123/');
    expect(JSON.parse(barkKeyOnly!.body)).toMatchObject({ title: 'Halo', group: 'Work' });

    const ntfyAuth = formatWebhookRequest(
      { enabled: true, preset: 'ntfy', url: 'https://ntfy.sh/halo-secret', secret: 'tk_abc' },
      payload,
    );
    expect(ntfyAuth!.headers.Authorization).toBe('Bearer tk_abc');

    const telegramSplit = formatWebhookRequest(
      { enabled: true, preset: 'telegram', url: 'https://tg-proxy.example.com/', secret: '123456:AAH_tok', chatId: '-100999' },
      payload,
    );
    expect(telegramSplit!.url).toBe('https://tg-proxy.example.com/bot123456:AAH_tok/sendMessage');
    expect(JSON.parse(telegramSplit!.body)).toMatchObject({ chat_id: '-100999', parse_mode: 'HTML' });

    const customAuth = formatWebhookRequest(
      { enabled: true, preset: 'custom', url: 'http://192.168.1.50:8080/hook', secret: 'my-token' },
      payload,
    );
    expect(customAuth!.headers.Authorization).toBe('Bearer my-token');
  });

  it('PushService 按渠道独立保存配置，切换渠道互不覆盖且切回即恢复', async () => {
    const kv = new MemoryKVStore();
    const devices = new DeviceAuthStore(kv);
    const fetched: { url: string; body: string }[] = [];
    const push = new PushService(kv, devices, {
      isWindowFocused: () => false,
      fetchImpl: (async (url, init) => {
        fetched.push({ url: String(url), body: String(init?.body ?? '') });
        return new Response('ok', { status: 200 });
      }) as typeof fetch,
    });

    await push.updateConfig({
      webhook: { enabled: true, preset: 'feishu', url: 'https://open.feishu.cn/open-apis/bot/v2/hook/abc', secret: 'fs-sec' },
    });
    // 切到 Telegram 并使用分字段 Token + Chat ID（不填 url）
    await push.updateConfig({ webhook: { preset: 'telegram' } });
    expect(push.getConfig().webhook.url).toBe('');
    expect(push.getConfig().webhook.secret).toBeUndefined();

    await push.updateConfig({ webhook: { secret: '111:TOKEN', chatId: '222' } });
    const dispatchRes = await push.dispatch({ kind: 'test', title: 'Halo', body: 'Ping' }, { ignoreFocusCheck: true });
    expect(dispatchRes.webhookSent).toBe(true);
    expect(fetched.at(-1)?.url).toBe('https://api.telegram.org/bot111:TOKEN/sendMessage');

    // 切回飞书时完整恢复原飞书配置
    await push.updateConfig({ webhook: { preset: 'feishu' } });
    expect(push.getConfig().webhook.url).toBe('https://open.feishu.cn/open-apis/bot/v2/hook/abc');
    expect(push.getConfig().webhook.secret).toBe('fs-sec');
  });
});

describe('远程增强：QuickTunnelService / HandoffManager / 实时权限切换', () => {
  it('QuickTunnelService 探测 cloudflared 版本并解析 trycloudflare 隧道地址', async () => {
    expect(parseCloudflaredVersion('cloudflared version 2025.4.0 (built 2025-04-01)')).toBe('2025.4.0');
    expect(extractQuickTunnelUrl('INF |  https://bright-fox-123.trycloudflare.com  |')).toBe(
      'https://bright-fox-123.trycloudflare.com',
    );

    const probed = await probeCloudflared(async () => ({
      stdout: 'cloudflared version 2025.4.0',
      stderr: '',
    }));
    expect(probed).toEqual({ installed: true, version: '2025.4.0' });

    const missing = await probeCloudflared(async () => {
      const err = new Error('ENOENT') as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    });
    expect(missing).toEqual({ installed: false });

    let killed = false;
    const manager = new QuickTunnelManager({
      exec: async () => ({ stdout: 'cloudflared version 2025.4.0', stderr: '' }),
      spawn: () => {
        const proc = new EventEmitter() as unknown as ChildProcess & {
          stdout: EventEmitter;
          stderr: EventEmitter;
        };
        (proc as unknown as { stdout: EventEmitter }).stdout = new EventEmitter();
        (proc as unknown as { stderr: EventEmitter }).stderr = new EventEmitter();
        proc.kill = (() => {
          killed = true;
          return true;
        }) as ChildProcess['kill'];
        queueMicrotask(() => {
          proc.stderr.emit('data', Buffer.from('INF | https://halo-demo.trycloudflare.com |\n'));
        });
        return proc;
      },
      onStateChange: () => undefined,
    });

    const started = await manager.start(37890);
    expect(started.status).toBe('running');
    expect(started.url).toBe('https://halo-demo.trycloudflare.com');
    expect(manager.getUrl()).toBe('https://halo-demo.trycloudflare.com');

    await manager.stop();
    expect(killed).toBe(true);
    expect(manager.getUrl()).toBeUndefined();
  });

  it('HandoffManager 签发一次性跨入口票据，ScopeGuard 放行 operate 远程管理操作并拦截 read-only，设备重命名与权限切换实时生效', async () => {
    let now = 1_000;
    const hm = new HandoffManager(() => now);
    const { token } = hm.issue('dev-1', 5_000);
    expect(hm.redeem(token)).toEqual({ ok: true, deviceId: 'dev-1' });
    expect(hm.redeem(token)).toEqual({ ok: false });

    const { token: expToken } = hm.issue('dev-2', 100);
    now += 200;
    expect(hm.redeem(expToken)).toEqual({ ok: false });

    expect(authorizeRemoteMessage('operate', { type: 'updateRemoteDevice', payload: { deviceId: 'd1', name: 'x' } }).ok).toBe(true);
    expect(authorizeRemoteMessage('operate', { type: 'setQuickTunnelEnabled', payload: { enabled: true } }).ok).toBe(true);
    expect(authorizeRemoteMessage('operate', { type: 'probeQuickTunnel', payload: {} }).ok).toBe(true);
    expect(authorizeRemoteMessage('read-only', { type: 'updateRemoteDevice', payload: { deviceId: 'd1', name: 'x' } }).ok).toBe(false);
    expect(authorizeRemoteMessage('read-only', { type: 'setQuickTunnelEnabled', payload: { enabled: true } }).ok).toBe(false);
    expect(authorizeRemoteMessage('read-only', { type: 'probeQuickTunnel', payload: {} }).ok).toBe(false);

    const kv = new MemoryKVStore();
    const deviceAuth = new DeviceAuthStore(kv);
    const pushService = new PushService(kv, deviceAuth, { isWindowFocused: () => false });
    const hub = new ClientHub({
      hostKind: 'vscode',
      postToIde: () => undefined,
      isIdeVisible: () => true,
    });
    const received: WebviewToHost[] = [];
    const bridge = new RemoteBridgeServer({
      hostKind: 'vscode',
      globalState: kv,
      clientHub: hub,
      deviceAuth,
      pushService,
      bindHost: '127.0.0.1',
      port: 0,
      locale: () => 'zh',
      onWebviewMessage: (msg) => received.push(msg),
      onStateChange: () => undefined,
      log: () => undefined,
    });

    try {
      const state = await bridge.generatePairing({ scope: 'operate', routeKind: 'lan' });
      const baseUrl = `http://127.0.0.1:${state.port!}`;
      const pairRes = await fetch(`${baseUrl}/api/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: state.pairing!.code, deviceName: 'My Phone' }),
      });
      const cookie1 = (pairRes.headers.get('set-cookie') ?? '').split(';')[0]!;
      const pairJson = (await pairRes.json()) as { device: { id: string } };

      // 跨入口 Handoff：签发票据并兑换第二枚同设备 Cookie（不新增重复设备）
      const handoffRes = await fetch(`${baseUrl}/api/auth/handoff`, {
        method: 'POST',
        headers: { Cookie: cookie1 },
      });
      const handoffJson = (await handoffRes.json()) as { ok: boolean; token: string };
      expect(handoffJson.ok).toBe(true);

      const redeemRes = await fetch(`${baseUrl}/api/auth/handoff/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: handoffJson.token }),
      });
      expect(redeemRes.status).toBe(200);
      const cookie2 = (redeemRes.headers.get('set-cookie') ?? '').split(';')[0]!;
      expect(cookie2).not.toBe(cookie1);
      expect(bridge.getState().devices).toHaveLength(1);

      // 重命名 + 实时切换为 read-only，活跃 WS 立即生效
      const ws = new WebSocket(`ws://127.0.0.1:${state.port!}/ws`, { headers: { Cookie: cookie2 } });
      await waitForOpen(ws);
      try {
        const updated = await bridge.updateDevice(pairJson.device.id, { name: 'Work iPhone', scope: 'read-only' });
        expect(updated.affectedClientIds).toHaveLength(1);
        expect(updated.state.devices[0]?.name).toBe('Work iPhone');
        expect(updated.state.devices[0]?.scope).toBe('read-only');

        const blockedToastPromise = nextJsonMessage<HostToWebview>(ws);
        ws.send(JSON.stringify({ type: 'sendMessage', payload: { text: 'blocked after downgrade' } }));
        const toast = await blockedToastPromise;
        expect(toast.type).toBe('toast');
        expect(received).toHaveLength(0);
      } finally {
        ws.terminate();
      }
    } finally {
      await bridge.stop();
    }
  });
});

describe('HD-23/25 RemoteBridgeServer 端到端集成', () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('完整链路：未鉴权 WS 拒连 -> 一次码换 Cookie -> 重放失败 -> WS 单播快照 -> Scope 守卫 -> 吊销踢断', async () => {
    const kv = new MemoryKVStore();
    const deviceAuth = new DeviceAuthStore(kv);
    const pushService = new PushService(kv, deviceAuth, { isWindowFocused: () => false });
    const ideMessages: HostToWebview[] = [];
    const receivedByHost: { msg: WebviewToHost; clientId: string }[] = [];

    const hub = new ClientHub({
      hostKind: 'vscode',
      postToIde: (m) => ideMessages.push(m),
      isIdeVisible: () => true,
    });

    const bridge = new RemoteBridgeServer({
      hostKind: 'vscode',
      globalState: kv,
      clientHub: hub,
      deviceAuth,
      pushService,
      bindHost: '127.0.0.1',
      port: 0,
      locale: () => 'zh',
      onWebviewMessage: (msg, clientId) => {
        receivedByHost.push({ msg, clientId });
        if (msg.type === 'ready') {
          hub.sendTo(clientId, { type: 'snapshot', payload: makeMinimalSnapshot() });
        }
      },
      onStateChange: () => undefined,
      log: () => undefined,
    });
    cleanups.push(() => bridge.stop());

    await bridge.setEnabled(true);
    const state = await bridge.generatePairing({ scope: 'read-only', routeKind: 'lan' });
    const port = state.port!;
    const baseUrl = `http://127.0.0.1:${port}`;
    const code = state.pairing!.code;

    // 1. 未鉴权 WS 拒连
    await expect(
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
        ws.once('open', () => reject(new Error('unexpected open')));
        ws.once('unexpected-response', (_req, res) => {
          expect(res.statusCode).toBe(401);
          ws.close();
          resolve();
        });
        ws.once('error', () => resolve());
      }),
    ).resolves.toBeUndefined();

    // 2. 一次性配对码换 Cookie
    const pairRes = await fetch(`${baseUrl}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, deviceName: 'Test Phone' }),
    });
    expect(pairRes.status).toBe(200);
    const setCookie = pairRes.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('HttpOnly');
    const cookiePair = setCookie.split(';')[0]!;
    const pairJson = (await pairRes.json()) as { device: { id: string } };

    // 3. 二次复用配对码失败
    const replayRes = await fetch(`${baseUrl}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, deviceName: 'Replay' }),
    });
    expect(replayRes.status).toBe(401);

    // 4. 携带 Cookie 建连 WS 并发送 ready，仅当前客户端拿到单播 snapshot
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: cookiePair } });
    cleanups.push(async () => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.terminate();
      }
    });
    await waitForOpen(ws);

    const snapPromise = nextJsonMessage<HostToWebview>(ws);
    ws.send(JSON.stringify({ type: 'ready', payload: {} }));
    const snap = await snapPromise;
    expect(snap.type).toBe('snapshot');
    if (snap.type === 'snapshot') {
      expect(snap.payload.clientSurface).toBe('mobile-web');
      expect(snap.payload.clientScope).toBe('read-only');
    }
    expect(ideMessages).toHaveLength(0);

    // 5. read-only 设备发 sendMessage 被 ScopeGuard 拦截并回传 toast
    const blockedToastPromise = nextJsonMessage<HostToWebview>(ws);
    ws.send(JSON.stringify({ type: 'sendMessage', payload: { text: 'should be blocked' } }));
    const blockedToast = await blockedToastPromise;
    expect(blockedToast.type).toBe('toast');
    expect(receivedByHost.some((item) => item.msg.type === 'sendMessage')).toBe(false);

    // 6. 吊销设备后 WS 立刻以 4001 关闭
    const closePromise = waitForClose(ws);
    await bridge.revokeDevice(pairJson.device.id);
    const closed = await closePromise;
    expect(closed.code).toBe(4001);
  });

  it('operate 作用域放行宿主机配置操作（如 installBackend），read-only 作用域拦截', async () => {
    const kv = new MemoryKVStore();
    const deviceAuth = new DeviceAuthStore(kv);
    const pushService = new PushService(kv, deviceAuth, { isWindowFocused: () => false });
    const hub = new ClientHub({
      hostKind: 'vscode',
      postToIde: () => undefined,
      isIdeVisible: () => true,
    });
    const received: WebviewToHost[] = [];
    let resolveReceived: ((msg: WebviewToHost) => void) | undefined;
    const receivedPromise = new Promise<WebviewToHost>((resolve) => {
      resolveReceived = resolve;
    });

    const bridge = new RemoteBridgeServer({
      hostKind: 'vscode',
      globalState: kv,
      clientHub: hub,
      deviceAuth,
      pushService,
      bindHost: '127.0.0.1',
      port: 0,
      locale: () => 'en',
      onWebviewMessage: (msg) => {
        received.push(msg);
        resolveReceived?.(msg);
      },
      onStateChange: () => undefined,
      log: () => undefined,
    });
    cleanups.push(() => bridge.stop());

    const state = await bridge.generatePairing({ scope: 'operate', routeKind: 'lan' });
    const baseUrl = `http://127.0.0.1:${state.port!}`;
    const pairRes = await fetch(`${baseUrl}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: state.pairing!.code, deviceName: 'Operator' }),
    });
    const cookiePair = (pairRes.headers.get('set-cookie') ?? '').split(';')[0]!;

    const ws = new WebSocket(`ws://127.0.0.1:${state.port!}/ws`, { headers: { Cookie: cookiePair } });
    cleanups.push(async () => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.terminate();
    });
    await waitForOpen(ws);

    ws.send(JSON.stringify({ type: 'installBackend', payload: { id: 'pi' } }));
    const forwarded = await receivedPromise;
    expect(forwarded).toEqual({ type: 'installBackend', payload: { id: 'pi' } });
    expect(received).toHaveLength(1);

    // 切换为只读权限后，installBackend 必须被拦截并推送错误提示
    const pairJson = (await pairRes.json()) as { device: { id: string } };
    await bridge.updateDevice(pairJson.device.id, { scope: 'read-only' });
    const toastPromise = nextJsonMessage<HostToWebview>(ws);
    ws.send(JSON.stringify({ type: 'installBackend', payload: { id: 'pi' } }));
    const toast = await toastPromise;
    expect(toast.type).toBe('toast');
    expect(received).toHaveLength(1);
  });

  it('重启桥接后持久化的 Tailscale 域名仍在 Host/Origin 白名单中，且 /api/health 仅对白名单 Origin 返回 CORS', async () => {
    const kv = new MemoryKVStore();
    const deviceAuth = new DeviceAuthStore(kv);
    const pushService = new PushService(kv, deviceAuth, { isWindowFocused: () => false });
    const hub = new ClientHub({
      hostKind: 'vscode',
      postToIde: () => undefined,
      isIdeVisible: () => true,
    });

    const bridge1 = new RemoteBridgeServer({
      hostKind: 'vscode',
      globalState: kv,
      clientHub: hub,
      deviceAuth,
      pushService,
      bindHost: '127.0.0.1',
      port: 0,
      locale: () => 'zh',
      onWebviewMessage: () => undefined,
      onStateChange: () => undefined,
      log: () => undefined,
      tailscaleExec: async (args) => {
        if (args[0] === 'status') {
          return { stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'devbox.tail.ts.net.' } }), stderr: '' };
        }
        return { stdout: JSON.stringify({ Web: { 'devbox.tail.ts.net:443': {} } }), stderr: '' };
      },
    });
    await bridge1.setEnabled(true);
    await bridge1.probeTailscale();
    await bridge1.stop();

    // 模拟重启：新建实例不重新调用 probeTailscale()
    const bridge2 = new RemoteBridgeServer({
      hostKind: 'vscode',
      globalState: kv,
      clientHub: hub,
      deviceAuth,
      pushService,
      bindHost: '127.0.0.1',
      port: 0,
      locale: () => 'zh',
      onWebviewMessage: () => undefined,
      onStateChange: () => undefined,
      log: () => undefined,
    });
    cleanups.push(() => bridge2.stop());
    await bridge2.restoreIfEnabled();
    const port = bridge2.port!;

    const okRes = await fetch(`http://127.0.0.1:${port}/api/health`, {
      headers: { Origin: 'https://devbox.tail.ts.net' },
    });
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('access-control-allow-origin')).toBe('https://devbox.tail.ts.net');

    const evilRes = await fetch(`http://127.0.0.1:${port}/api/health`, {
      headers: { Origin: 'https://evil.example.com' },
    });
    expect(evilRes.status).toBe(403);
  });

  it('发送大体积 snapshot 自动启用帧内压缩、严格保持小消息 FIFO 顺序并更新 telemetry.compressionRatio', async () => {
    const kv = new MemoryKVStore();
    const deviceAuth = new DeviceAuthStore(kv);
    const pushService = new PushService(kv, deviceAuth, { isWindowFocused: () => false });
    const hub = new ClientHub({
      hostKind: 'vscode',
      postToIde: () => undefined,
      isIdeVisible: () => true,
    });

    const largeItems = Array.from({ length: 40 }, (_, i) => ({
      id: `item-${i}`,
      kind: 'assistant' as const,
      markdown: `Repeated assistant payload block ${i} for compression verification. `.repeat(4),
      streaming: false,
    }));
    const largeSnapshot = makeMinimalSnapshot({ items: largeItems });

    const bridge = new RemoteBridgeServer({
      hostKind: 'vscode',
      globalState: kv,
      clientHub: hub,
      deviceAuth,
      pushService,
      bindHost: '127.0.0.1',
      port: 0,
      locale: () => 'zh',
      onWebviewMessage: (msg, clientId) => {
        if (msg.type === 'ready') {
          hub.sendTo(clientId, { type: 'snapshot', payload: largeSnapshot });
          hub.sendTo(clientId, { type: 'toast', payload: { level: 'info', text: 'after-snapshot' } });
        }
      },
      onStateChange: () => undefined,
      log: () => undefined,
    });
    cleanups.push(() => bridge.stop());

    const state = await bridge.generatePairing({ scope: 'operate', routeKind: 'lan' });
    // 未发送压缩帧前 telemetry 保持 undefined，不影响旧断言
    expect(state.telemetry).toBeUndefined();

    const baseUrl = `http://127.0.0.1:${state.port!}`;
    const pairRes = await fetch(`${baseUrl}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: state.pairing!.code, deviceName: 'Compression Client' }),
    });
    const cookiePair = (pairRes.headers.get('set-cookie') ?? '').split(';')[0]!;

    const ws = new WebSocket(`ws://127.0.0.1:${state.port!}/ws`, { headers: { Cookie: cookiePair } });
    cleanups.push(async () => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.terminate();
    });
    await waitForOpen(ws);

    const rawFrames: string[] = [];
    const receivedTwo = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for compressed snapshot + toast')), 5_000);
      ws.on('message', (data) => {
        rawFrames.push(data.toString());
        if (rawFrames.length >= 2) {
          clearTimeout(timer);
          resolve();
        }
      });
    });

    ws.send(JSON.stringify({ type: 'ready', payload: {} }));
    await receivedTwo;

    expect(rawFrames).toHaveLength(2);
    const firstParsed = JSON.parse(rawFrames[0]!) as unknown;
    const secondParsed = JSON.parse(rawFrames[1]!) as HostToWebview;

    // 1. 大体积 snapshot 必须被压缩为信封格式，且小消息不得超车
    expect(isCompressedRelayEnvelope(firstParsed)).toBe(true);
    expect(secondParsed).toEqual({ type: 'toast', payload: { level: 'info', text: 'after-snapshot' } });

    // 2. 客户端用 decodeRelayFramePayload 可无损还原完整 snapshot
    const restored = JSON.parse(await decodeRelayFramePayload(rawFrames[0]!)) as HostToWebview;
    expect(restored.type).toBe('snapshot');
    if (restored.type === 'snapshot') {
      expect(restored.payload.items).toHaveLength(40);
      expect(restored.payload.items[0]).toEqual(largeItems[0]);
      expect(restored.payload.items[39]).toEqual(largeItems[39]);
    }

    // 3. 遥测更新：compressionRatio 严格落在 (0, 1)
    const afterState = bridge.getState();
    expect(afterState.telemetry?.compressionRatio).toBeTypeOf('number');
    expect(afterState.telemetry!.compressionRatio!).toBeGreaterThan(0);
    expect(afterState.telemetry!.compressionRatio!).toBeLessThan(1);
    expect(afterState.telemetry?.reconnectCount).toBe(0);
  });

  it('严格保持 items/workbench 合并槽位与 snapshot/session 的 FIFO 顺序，并在背压超限时断开慢消费者', async () => {
    const kv = new MemoryKVStore();
    const deviceAuth = new DeviceAuthStore(kv);
    const pushService = new PushService(kv, deviceAuth, { isWindowFocused: () => false });
    const hub = new ClientHub({
      hostKind: 'vscode',
      postToIde: () => undefined,
      isIdeVisible: () => true,
    });

    const emptyWb = {
      overview: { waiting: [], todos: [], running: [], upcoming: [], unread: [] },
      artifacts: [],
      deletedArtifacts: [],
      schedules: [],
      agents: [],
      sessionGroups: [],
    };
    const bigPad = 'x'.repeat(1200);
    let scenario = '';
    const bridge = new RemoteBridgeServer({
      hostKind: 'vscode',
      globalState: kv,
      clientHub: hub,
      deviceAuth,
      pushService,
      bindHost: '127.0.0.1',
      port: 0,
      locale: () => 'zh',
      onWebviewMessage: (msg, clientId) => {
        if (msg.type !== 'ready') return;
        if (scenario === 'items-snapshot-items') {
          // 先入队一帧大消息让 drainLoop 异步进入压缩，确保后续 frames 在同一队列窗口内交互
          hub.sendTo(clientId, { type: 'toast', payload: { level: 'info', text: `gate:${bigPad}` } });
          hub.sendTo(clientId, {
            type: 'items',
            payload: {
              sessionKey: 's1',
              reset: false,
              order: ['i1'],
              upsert: [{ id: 'i1', kind: 'user', text: 'stale-1' }],
              revision: 1,
            },
          });
          hub.sendTo(clientId, {
            type: 'snapshot',
            payload: makeMinimalSnapshot({ items: [{ id: 'snap-1', kind: 'user', text: 'from-snap' }] }),
          });
          hub.sendTo(clientId, {
            type: 'items',
            payload: {
              sessionKey: 's1',
              reset: false,
              order: ['i2'],
              upsert: [{ id: 'i2', kind: 'user', text: 'fresh-2' }],
              revision: 2,
            },
          });
        } else if (scenario === 'wb-snapshot-wb') {
          hub.sendTo(clientId, { type: 'toast', payload: { level: 'info', text: `gate:${bigPad}` } });
          hub.sendTo(clientId, {
            type: 'workbench',
            payload: { ...emptyWb, artifacts: [{ id: 'w1' } as never] },
          });
          hub.sendTo(clientId, {
            type: 'snapshot',
            payload: makeMinimalSnapshot({ workbench: { ...emptyWb, artifacts: [{ id: 'w2' } as never] } }),
          });
          hub.sendTo(clientId, {
            type: 'workbench',
            payload: { ...emptyWb, artifacts: [{ id: 'w3' } as never] },
          });
        } else if (scenario === 'items-session-reset') {
          hub.sendTo(clientId, { type: 'toast', payload: { level: 'info', text: `gate:${bigPad}` } });
          hub.sendTo(clientId, {
            type: 'items',
            payload: {
              sessionKey: 's1',
              reset: false,
              order: ['old-s1'],
              upsert: [{ id: 'old-s1', kind: 'user', text: 's1-msg' }],
              revision: 1,
            },
          });
          hub.sendTo(clientId, {
            type: 'session',
            sessionKey: 's2',
            payload: { id: 's2', title: 'S2', running: false, hasOlder: false, loadingOlder: false, sync: 'live' },
          });
          hub.sendTo(clientId, {
            type: 'items',
            payload: {
              sessionKey: 's2',
              reset: true,
              order: ['new-s2'],
              upsert: [{ id: 'new-s2', kind: 'user', text: 's2-reset' }],
              revision: 1,
            },
          });
        } else if (scenario === 'backpressure-droppable') {
          // 塞满 droppable 帧 + 一帧 toast；因为 droppable 被压缩丢弃，连接不会断开
          for (let i = 0; i < 600; i += 1) {
            hub.sendTo(clientId, {
              type: 'browserFrame',
              payload: { data: 'a', format: 'jpeg', metadata: { offsetTop: 0, pageScaleFactor: 1, deviceWidth: 1, deviceHeight: 1, scrollOffsetX: 0, scrollOffsetY: 0 } },
            } as unknown as HostToWebview);
          }
          hub.sendTo(clientId, { type: 'toast', payload: { level: 'info', text: 'survived-drop' } });
        } else if (scenario === 'backpressure-close') {
          for (let i = 0; i < 600; i += 1) {
            hub.sendTo(clientId, { type: 'toast', payload: { level: 'info', text: `msg-${i}-${bigPad}` } });
          }
        }
      },
      onStateChange: () => undefined,
      log: () => undefined,
    });
    cleanups.push(() => bridge.stop());

    const connectClient = async () => {
      const state = await bridge.generatePairing({ scope: 'operate', routeKind: 'lan' });
      const baseUrl = `http://127.0.0.1:${state.port!}`;
      const pairRes = await fetch(`${baseUrl}/api/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: state.pairing!.code, deviceName: 'Order Client' }),
      });
      const cookiePair = (pairRes.headers.get('set-cookie') ?? '').split(';')[0]!;
      const ws = new WebSocket(`ws://127.0.0.1:${state.port!}/ws`, { headers: { Cookie: cookiePair } });
      cleanups.push(async () => {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.terminate();
      });
      await waitForOpen(ws);
      return ws;
    };

    const collectDecoded = (ws: WebSocket, count: number): Promise<HostToWebview[]> =>
      new Promise((resolve, reject) => {
        const out: HostToWebview[] = [];
        let chain: Promise<void> = Promise.resolve();
        const timer = setTimeout(() => reject(new Error(`Timed out after ${out.length}/${count} frames`)), 5_000);
        ws.on('message', (data) => {
          const text = data.toString();
          chain = chain
            .then(() => decodeRelayFramePayload(text))
            .then((json) => {
              out.push(JSON.parse(json) as HostToWebview);
              if (out.length >= count) {
                clearTimeout(timer);
                resolve(out);
              }
            })
            .catch((err) => {
              clearTimeout(timer);
              reject(err);
            });
        });
      });

    // 1. items(1) -> snapshot -> items(2)
    scenario = 'items-snapshot-items';
    const ws1 = await connectClient();
    const p1 = collectDecoded(ws1, 3);
    ws1.send(JSON.stringify({ type: 'ready', payload: {} }));
    const frames1 = await p1;
    expect(frames1.map((f) => f.type)).toEqual(['toast', 'snapshot', 'items']);
    if (frames1[2]!.type === 'items') {
      expect(frames1[2]!.payload.order).toEqual(['i2']);
    }

    // 2. workbench(W1) -> snapshot(W2) -> workbench(W3)
    scenario = 'wb-snapshot-wb';
    const ws2 = await connectClient();
    const p2 = collectDecoded(ws2, 3);
    ws2.send(JSON.stringify({ type: 'ready', payload: {} }));
    const frames2 = await p2;
    expect(frames2.map((f) => f.type)).toEqual(['toast', 'snapshot', 'workbench']);
    if (frames2[1]!.type === 'snapshot') {
      expect(frames2[1]!.payload.workbench?.artifacts.map((a) => a.id)).toEqual(['w2']);
    }
    if (frames2[2]!.type === 'workbench') {
      expect(frames2[2]!.payload.artifacts.map((a) => a.id)).toEqual(['w3']);
    }

    // 3. items(S1) -> session(S2) -> items(S2, reset: true)
    scenario = 'items-session-reset';
    const ws3 = await connectClient();
    const p3 = collectDecoded(ws3, 4);
    ws3.send(JSON.stringify({ type: 'ready', payload: {} }));
    const frames3 = await p3;
    expect(frames3.map((f) => f.type)).toEqual(['toast', 'items', 'session', 'items']);
    if (frames3[1]!.type === 'items' && frames3[3]!.type === 'items') {
      expect(frames3[1]!.payload.sessionKey).toBe('s1');
      expect(frames3[1]!.payload.order).toEqual(['old-s1']);
      expect(frames3[3]!.payload.sessionKey).toBe('s2');
      expect(frames3[3]!.payload.reset).toBe(true);
      expect(frames3[3]!.payload.order).toEqual(['new-s2']);
    }

    // 4. 背压下超限关闭慢消费者（1008）且 clearOutbound 唤醒 drainWait
    const origBufferedDesc = Object.getOwnPropertyDescriptor(WebSocket.prototype, 'bufferedAmount')!;
    let forceHighWater = false;
    Object.defineProperty(WebSocket.prototype, 'bufferedAmount', {
      configurable: true,
      get(this: WebSocket) {
        return forceHighWater ? 3 * 1024 * 1024 : (origBufferedDesc.get!.call(this) as number);
      },
    });
    try {
      scenario = 'backpressure-droppable';
      forceHighWater = true;
      const ws4 = await connectClient();
      ws4.send(JSON.stringify({ type: 'ready', payload: {} }));
      await new Promise((r) => setTimeout(r, 80));
      expect(ws4.readyState).toBe(WebSocket.OPEN);
      forceHighWater = false;
      const survivedMsg = await new Promise<HostToWebview>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for survived-drop toast')), 5_000);
        const onMsg = (raw: WebSocket.RawData) => {
          const parsed = JSON.parse(raw.toString()) as HostToWebview;
          if (parsed.type === 'toast') {
            clearTimeout(timer);
            ws4.off('message', onMsg);
            resolve(parsed);
          }
        };
        ws4.on('message', onMsg);
      });
      expect(survivedMsg).toEqual({ type: 'toast', payload: { level: 'info', text: 'survived-drop' } });

      scenario = 'backpressure-close';
      forceHighWater = true;
      const ws5 = await connectClient();
      const closedPromise = waitForClose(ws5);
      ws5.send(JSON.stringify({ type: 'ready', payload: {} }));
      const closed = await closedPromise;
      expect(closed.code).toBe(1008);
    } finally {
      forceHighWater = false;
      Object.defineProperty(WebSocket.prototype, 'bufferedAmount', origBufferedDesc);
    }
  });
});

describe('HD-28 headlessServer', () => {
  it('在无 IDE 宿主下启动远程桥接，写运行状态并在 stop 后清理', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hd-headless-srv-'));
    const project = await mkdtemp(join(tmpdir(), 'hd-headless-proj-'));
    // 探测空闲端口后释放，供 headlessServer 绑定
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const handle = await runHeadlessServer({
      configRoot: root,
      projectPath: project,
      bindHost: '127.0.0.1',
      port,
    });
    expect(handle).toBeTruthy();

    try {
      const status = await readHeadlessServerStatus(root);
      expect(status.running).toBe(true);
      expect(status.port).toBe(port);
      expect(status.pairingUrl).toContain(`http://127.0.0.1:${port}/pair#code=`);
    } finally {
      await handle?.stop();
      const after = await readHeadlessServerStatus(root);
      expect(after.running).toBe(false);
      await rm(root, { recursive: true, force: true });
      await rm(project, { recursive: true, force: true });
    }
  });
});
