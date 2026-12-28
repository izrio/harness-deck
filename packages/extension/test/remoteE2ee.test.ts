import { request as httpRequest } from 'node:http';
import { describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import {
  decryptE2eeEnvelope,
  deriveE2eeSessionKey,
  encryptE2eeEnvelope,
  generateE2eeKeyPair,
  isE2eeEnvelope,
  type WebviewToHost,
} from '@harness-deck/shared';
import { ClientHub } from '../src/host/ClientHub.ts';
import type { KeyValueStore, SecretStore } from '../src/host/HostPlatform.ts';
import { DeviceAuthStore } from '../src/remote/DeviceAuthStore.ts';
import { PushService } from '../src/remote/PushService.ts';
import { RemoteBridgeServer } from '../src/remote/RemoteBridgeServer.ts';

class MemoryKVStore implements KeyValueStore {
  readonly data = new Map<string, unknown>();
  get<T>(key: string): T | undefined;
  get<T>(key: string, defaultValue: T): T;
  get<T>(key: string, defaultValue?: T): T | undefined {
    return this.data.has(key) ? (this.data.get(key) as T) : defaultValue;
  }
  async update(key: string, value: unknown): Promise<void> {
    if (value === undefined) this.data.delete(key);
    else this.data.set(key, value);
  }
}

function memorySecrets(): { readonly store: SecretStore; readonly map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    store: {
      get: async (k) => map.get(k),
      store: async (k, v) => {
        map.set(k, v);
      },
      delete: async (k) => {
        map.delete(k);
      },
      onDidChange: () => () => {},
    },
  };
}

function postJson(port: number, path: string, body: unknown): Promise<{ status: number; cookie: string; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: {
          Host: `127.0.0.1:${port}`,
          Origin: `http://127.0.0.1:${port}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(data),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const setCookie = res.headers['set-cookie']?.[0] ?? '';
          const cookie = setCookie.split(';')[0] ?? '';
          resolve({
            status: res.statusCode ?? 0,
            cookie,
            json: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
          });
        });
      },
    );
    req.once('error', reject);
    req.end(data);
  });
}

describe('RemoteBridgeServer E2EE integration', () => {
  it('pins host pubkey in #ek= fragment, keeps raw key in SecretStore only, blocks plaintext downgrade, and exchanges E2EE WS frames', async () => {
    const kv = new MemoryKVStore();
    const secrets = memorySecrets();
    const hub = new ClientHub({
      hostKind: 'vscode',
      postToIde: () => undefined,
      isIdeVisible: () => false,
    });
    const deviceAuth = new DeviceAuthStore(kv, undefined, secrets.store);
    const pushService = new PushService(kv, deviceAuth, { isWindowFocused: () => false, log: () => undefined });
    const receivedMessages: WebviewToHost[] = [];

    const bridge = new RemoteBridgeServer({
      hostKind: 'vscode',
      locale: () => 'en',
      globalState: kv,
      clientHub: hub,
      deviceAuth,
      pushService,
      bindHost: '127.0.0.1',
      onWebviewMessage: (msg, clientId) => {
        receivedMessages.push(msg);
        if (msg.type === 'ready') {
          hub.sendTo(clientId, { type: 'toast', payload: { level: 'info', text: 'secret-hello' } });
        }
      },
      onStateChange: () => undefined,
      log: () => undefined,
    });

    try {
      const state = await bridge.generatePairing({ routeKind: 'lan', scope: 'operate' });
      const port = state.port!;
      const pairingUrl = state.pairing!.url;
      const hashParams = new URLSearchParams(pairingUrl.split('#')[1] ?? '');
      const code = hashParams.get('code')!;
      const pinnedEk = hashParams.get('ek')!;
      expect(code.length).toBeGreaterThan(8);
      expect(pinnedEk.length).toBeGreaterThan(20);

      const clientPair = await generateE2eeKeyPair();
      const paired = await postJson(port, '/api/pair', {
        code,
        deviceName: 'Test Phone',
        clientPublicKey: clientPair.publicKeyB64,
      });
      expect(paired.status).toBe(200);
      const e2eeResp = paired.json.e2ee as { hostPublicKey: string; fingerprint: string };
      expect(e2eeResp.hostPublicKey).toBe(pinnedEk);

      const dev = paired.json.device as { id: string };
      // 原始 AES 密钥仅存在 SecretStore，不出现在明文 globalState 中
      expect(secrets.map.has(`harnessDeck.remote.e2ee.${dev.id}`)).toBe(true);
      expect(JSON.stringify([...kv.data.values()])).not.toContain(secrets.map.get(`harnessDeck.remote.e2ee.${dev.id}`)!);

      const clientDerived = await deriveE2eeSessionKey({
        privateKey: clientPair.privateKey,
        peerPublicKeyB64: e2eeResp.hostPublicKey,
        salt: code,
      });
      expect(clientDerived.fingerprint).toBe(e2eeResp.fingerprint);

      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
        headers: {
          Host: `127.0.0.1:${port}`,
          Origin: `http://127.0.0.1:${port}`,
          Cookie: paired.cookie,
        },
      });
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });

      // 尝试明文降级攻击：发送未加密 ready 必须被忽略
      ws.send(JSON.stringify({ type: 'ready', payload: {} }));

      // 紧接着发送合法加密 ready（seq: 1），宿主只应收到这一次加密 ready，并回发 E2EE 密文信封（seq: 1）
      const encryptedReady = await encryptE2eeEnvelope(
        clientDerived.key,
        JSON.stringify({ type: 'ready', payload: {} }),
        { kid: dev.id, aad: 'w2h', seq: 1 },
      );

      const incomingEnvelope = new Promise<string>((resolve, reject) => {
        ws.once('message', (data) => resolve(typeof data === 'string' ? data : data.toString('utf8')));
        ws.once('error', reject);
      });
      ws.send(JSON.stringify(encryptedReady));

      const rawReply = await incomingEnvelope;
      expect(rawReply).not.toContain('secret-hello');
      const parsedReply = JSON.parse(rawReply) as unknown;
      expect(isE2eeEnvelope(parsedReply)).toBe(true);
      if (!isE2eeEnvelope(parsedReply)) throw new Error('Expected E2EE envelope');
      expect(parsedReply.seq).toBe(1);

      const decrypted = JSON.parse(await decryptE2eeEnvelope(clientDerived.key, parsedReply, { aad: 'h2w' })) as {
        type: string;
        payload: { text: string };
      };
      expect(decrypted).toEqual({ type: 'toast', payload: { level: 'info', text: 'secret-hello' } });
      expect(receivedMessages).toHaveLength(1);
      expect(receivedMessages[0]?.type).toBe('ready');

      // 重放已捕获的加密 ready（seq: 1）与省略 seq / 回退 seq: 0 / 明文注入都必须被拒绝
      ws.send(JSON.stringify(encryptedReady));
      ws.send(JSON.stringify({ type: 'ready', payload: {} }));
      const noSeqFrame = await encryptE2eeEnvelope(
        clientDerived.key,
        JSON.stringify({ type: 'ready', payload: {} }),
        { kid: dev.id, aad: 'w2h' },
      );
      ws.send(JSON.stringify(noSeqFrame));
      const zeroSeqFrame = await encryptE2eeEnvelope(
        clientDerived.key,
        JSON.stringify({ type: 'ready', payload: {} }),
        { kid: dev.id, aad: 'w2h', seq: 0 },
      );
      ws.send(JSON.stringify(zeroSeqFrame));

      // 发送递增的 seq: 2 应正常被宿主接收并收到 seq: 2 回复
      const secondReplyPromise = new Promise<string>((resolve, reject) => {
        ws.once('message', (data) => resolve(typeof data === 'string' ? data : data.toString('utf8')));
        ws.once('error', reject);
      });
      const encryptedReady2 = await encryptE2eeEnvelope(
        clientDerived.key,
        JSON.stringify({ type: 'ready', payload: {} }),
        { kid: dev.id, aad: 'w2h', seq: 2 },
      );
      ws.send(JSON.stringify(encryptedReady2));
      const rawReply2 = await secondReplyPromise;
      const parsedReply2 = JSON.parse(rawReply2) as unknown;
      expect(isE2eeEnvelope(parsedReply2)).toBe(true);
      if (!isE2eeEnvelope(parsedReply2)) throw new Error('Expected E2EE envelope');
      expect(parsedReply2.seq).toBe(2);
      expect(receivedMessages).toHaveLength(2);

      ws.close();
    } finally {
      await bridge.stop();
    }
  });

  it('binds envelope seq into AES-GCM AAD and rejects invalid seq values', async () => {
    const a = await generateE2eeKeyPair();
    const b = await generateE2eeKeyPair();
    const derivedA = await deriveE2eeSessionKey({
      privateKey: a.privateKey,
      peerPublicKeyB64: b.publicKeyB64,
      salt: 'salt-1',
    });
    const env = await encryptE2eeEnvelope(derivedA.key, '{"ok":true}', { kid: 'dev-1', aad: 'w2h', seq: 7 });
    expect(isE2eeEnvelope(env)).toBe(true);
    expect(isE2eeEnvelope({ ...env, seq: -1 })).toBe(false);
    expect(isE2eeEnvelope({ ...env, seq: 1.5 })).toBe(false);
    await expect(decryptE2eeEnvelope(derivedA.key, { ...env, seq: 8 }, { aad: 'w2h' })).rejects.toThrow();
    await expect(decryptE2eeEnvelope(derivedA.key, { ...env, seq: undefined }, { aad: 'w2h' })).rejects.toThrow();
  });
});
