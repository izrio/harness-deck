/**
 * Black-box HTTP / WebSocket contract suite for Halo's self-hosted relay (`packages/relay`).
 *
 * Exercises the real relay server bound to `127.0.0.1:0` strictly over its wire protocol,
 * verifying health checks, token authentication rejection, host registration and tunnel
 * pairing, E2EE ciphertext passthrough (relay never sees plaintext), multi-host isolation,
 * and deterministic disconnect cleanup.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import {
  RELAY_CONNECT_PATH,
  RELAY_HEALTH_PATH,
  decryptE2eeEnvelope,
  deriveE2eeSessionKey,
  encryptE2eeEnvelope,
  generateE2eeKeyPair,
  isE2eeEnvelope,
  parseRelayFrame,
  type RelayServerFrame,
} from '@harness-deck/shared';
import { createRelayServer } from '../../../relay/src/server.ts';
import { assertShape, httpRequest } from './contractClient.ts';

function nextRawMessage(ws: WebSocket): Promise<string> {
  return new Promise((resolve, reject) => {
    const onMsg = (data: WebSocket.RawData) => {
      cleanup();
      resolve(data.toString());
    };
    const onClose = () => {
      cleanup();
      reject(new Error('WebSocket closed before receiving message'));
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      ws.off('message', onMsg);
      ws.off('close', onClose);
      ws.off('error', onError);
    };
    ws.on('message', onMsg);
    ws.on('close', onClose);
    ws.on('error', onError);
  });
}

function expectUpgradeRejected(url: string, headers?: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, headers ? { headers } : undefined);
    ws.once('unexpected-response', (_req, res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    ws.once('open', () => {
      ws.close();
      reject(new Error(`Expected WebSocket upgrade rejection for ${url}`));
    });
    ws.once('error', () => undefined);
  });
}

function openHostTunnel(
  port: number,
  options: { readonly token?: string; readonly tunnelId?: string } = {},
): Promise<{ ws: WebSocket; registered: Extract<RelayServerFrame, { type: 'registered' }> }> {
  const query = options.tunnelId ? `?tunnelId=${encodeURIComponent(options.tunnelId)}` : '';
  const url = `ws://127.0.0.1:${port}${RELAY_CONNECT_PATH}${query}`;
  const headers = options.token ? { Authorization: `Bearer ${options.token}` } : undefined;
  const ws = new WebSocket(url, headers ? { headers } : undefined);

  return new Promise((resolve, reject) => {
    const registeredPromise = nextRawMessage(ws);
    ws.once('error', reject);
    ws.once('unexpected-response', (_req, res) => {
      res.resume();
      reject(new Error(`Unexpected tunnel HTTP status ${res.statusCode}`));
    });
    ws.once('open', () => {
      void registeredPromise
        .then((raw) => {
          const parsed = parseRelayFrame(raw);
          if (!parsed || parsed.type !== 'registered') {
            reject(new Error(`Expected registered frame, got: ${raw}`));
            return;
          }
          resolve({ ws, registered: parsed });
        })
        .catch(reject);
    });
  });
}

describe('Relay black-box contract suite', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!().catch(() => undefined);
    }
  });

  it('serves health check contract and returns 503 when no host tunnel is connected', async () => {
    const relay = await createRelayServer({
      host: '127.0.0.1',
      port: 0,
      token: 'relay-contract-secret',
    });
    cleanups.push(() => relay.close());

    const health = await httpRequest('GET', `http://127.0.0.1:${relay.port}${RELAY_HEALTH_PATH}`);
    expect(health.status).toBe(200);
    assertShape(health.json, {
      ok: 'boolean',
      protocolVersion: 'number',
      mode: 'string',
      connectedTunnels: 'number',
    });
    expect(health.json).toMatchObject({ ok: true, mode: 'single', connectedTunnels: 0 });

    const head = await httpRequest('HEAD', `http://127.0.0.1:${relay.port}${RELAY_HEALTH_PATH}`);
    expect(head.status).toBe(200);

    const offlineApi = await httpRequest('GET', `http://127.0.0.1:${relay.port}/api/health`);
    expect(offlineApi.status).toBe(503);
    assertShape(offlineApi.json, { ok: 'boolean', error: 'string' });

    const offlineRoot = await httpRequest('GET', `http://127.0.0.1:${relay.port}/`);
    expect(offlineRoot.status).toBe(503);
    expect(String(offlineRoot.headers['content-type'] ?? '')).toContain('text/html');
  });

  it('rejects unauthenticated or invalid-token host tunnel upgrades (401) and invalid tunnelId (400)', async () => {
    const relay = await createRelayServer({
      host: '127.0.0.1',
      port: 0,
      token: 'expected-relay-token',
    });
    cleanups.push(() => relay.close());

    const baseWs = `ws://127.0.0.1:${relay.port}${RELAY_CONNECT_PATH}`;
    expect(await expectUpgradeRejected(baseWs)).toBe(401);
    expect(await expectUpgradeRejected(baseWs, { Authorization: 'Bearer wrong-token' })).toBe(401);
    expect(await expectUpgradeRejected(baseWs, { 'X-Halo-Relay-Token': 'wrong-token' })).toBe(401);
    expect(
      await expectUpgradeRejected(`${baseWs}?tunnelId=INVALID_ID!`, {
        Authorization: 'Bearer expected-relay-token',
      }),
    ).toBe(400);
    expect(relay.connectedTunnelIds()).toEqual([]);
  });

  it('registers host tunnel, multiplexes HTTP & WebSocket traffic, and cleans up on disconnect', async () => {
    const relay = await createRelayServer({
      host: '127.0.0.1',
      port: 0,
      token: 'tunnel-token',
    });
    cleanups.push(() => relay.close());

    const { ws: hostWs, registered } = await openHostTunnel(relay.port, { token: 'tunnel-token' });
    cleanups.push(async () => {
      if (hostWs.readyState === WebSocket.OPEN || hostWs.readyState === WebSocket.CONNECTING) {
        hostWs.close();
      }
    });

    assertShape(registered, {
      type: 'string',
      protocolVersion: 'number',
      tunnelId: 'string',
      publicUrl: 'string',
    });
    expect(registered.tunnelId).toBe('default');
    expect(relay.connectedTunnelIds()).toEqual(['default']);

    // Echo handler inside simulated host tunnel
    hostWs.on('message', (raw) => {
      const frame = parseRelayFrame(raw.toString());
      if (!frame) return;
      if (frame.type === 'http.request') {
        const body = frame.bodyBase64 ? Buffer.from(frame.bodyBase64, 'base64').toString('utf8') : '';
        const responsePayload = JSON.stringify({ echoed: body, method: frame.method, url: frame.url });
        hostWs.send(
          JSON.stringify({
            type: 'http.response.head',
            id: frame.id,
            status: 201,
            headers: { 'content-type': 'application/json' },
          }),
        );
        hostWs.send(
          JSON.stringify({
            type: 'http.response.chunk',
            id: frame.id,
            dataBase64: Buffer.from(responsePayload, 'utf8').toString('base64'),
          }),
        );
        hostWs.send(JSON.stringify({ type: 'http.response.end', id: frame.id }));
      } else if (frame.type === 'ws.open') {
        hostWs.send(JSON.stringify({ type: 'ws.opened', streamId: frame.streamId }));
      } else if (frame.type === 'ws.data') {
        hostWs.send(
          JSON.stringify({
            type: 'ws.data',
            streamId: frame.streamId,
            data: `echo:${frame.data}`,
          }),
        );
      }
    });

    // 1. HTTP tunnel contract
    const httpRes = await httpRequest('POST', `http://127.0.0.1:${relay.port}/api/echo`, {
      body: { ping: true },
    });
    expect(httpRes.status).toBe(201);
    assertShape(httpRes.json, { echoed: 'string', method: 'string', url: 'string' });
    expect(httpRes.json).toMatchObject({ method: 'POST', url: '/api/echo', echoed: '{"ping":true}' });

    // 2. Paired client WebSocket contract
    const clientWs = new WebSocket(`ws://127.0.0.1:${relay.port}/ws`);
    cleanups.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN || clientWs.readyState === WebSocket.CONNECTING) {
        clientWs.close();
      }
    });
    await new Promise<void>((resolve, reject) => {
      clientWs.once('open', () => resolve());
      clientWs.once('error', reject);
    });
    const echoPromise = nextRawMessage(clientWs);
    clientWs.send('hello-tunnel');
    expect(await echoPromise).toBe('echo:hello-tunnel');

    // 3. Disconnect cleanup contract
    const clientClosed = new Promise<number>((resolve) => {
      clientWs.once('close', (code) => resolve(code));
    });
    hostWs.close();
    await clientClosed;

    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(relay.connectedTunnelIds()).toEqual([]);

    const afterDisconnect = await httpRequest('GET', `http://127.0.0.1:${relay.port}/api/health`);
    expect(afterDisconnect.status).toBe(503);
  });

  it('passes E2EE ciphertext verbatim without exposing plaintext to the relay', async () => {
    const relayLogs: string[] = [];
    const relay = await createRelayServer({
      host: '127.0.0.1',
      port: 0,
      token: 'cipher-token',
      log: (line) => relayLogs.push(line),
    });
    cleanups.push(() => relay.close());

    const hostPair = await generateE2eeKeyPair();
    const clientPair = await generateE2eeKeyPair();
    const hostKey = await deriveE2eeSessionKey({
      privateKey: hostPair.privateKey,
      peerPublicKeyB64: clientPair.publicKeyB64,
      salt: 'contract-pair-salt',
    });
    const clientKey = await deriveE2eeSessionKey({
      privateKey: clientPair.privateKey,
      peerPublicKeyB64: hostPair.publicKeyB64,
      salt: 'contract-pair-salt',
    });

    const clientPlaintext = 'TOP-SECRET-CLIENT-PROMPT-42918';
    const hostPlaintext = 'TOP-SECRET-HOST-REPLY-88371';

    const { ws: hostWs } = await openHostTunnel(relay.port, { token: 'cipher-token' });
    cleanups.push(async () => {
      if (hostWs.readyState === WebSocket.OPEN || hostWs.readyState === WebSocket.CONNECTING) {
        hostWs.close();
      }
    });

    const observedRawWireFrames: string[] = [];
    let hostDecrypted: string | undefined;

    hostWs.on('message', (raw) => {
      const text = raw.toString();
      observedRawWireFrames.push(text);
      const frame = parseRelayFrame(text);
      if (!frame) return;
      if (frame.type === 'ws.open') {
        hostWs.send(JSON.stringify({ type: 'ws.opened', streamId: frame.streamId }));
      } else if (frame.type === 'ws.data') {
        void (async () => {
          const parsed = JSON.parse(frame.data) as unknown;
          expect(isE2eeEnvelope(parsed)).toBe(true);
          if (!isE2eeEnvelope(parsed)) return;
          hostDecrypted = await decryptE2eeEnvelope(hostKey.key, parsed, { aad: 'w2h' });
          const replyEnv = await encryptE2eeEnvelope(hostKey.key, hostPlaintext, {
            kid: 'contract-kid',
            aad: 'h2w',
            seq: 1,
          });
          hostWs.send(
            JSON.stringify({
              type: 'ws.data',
              streamId: frame.streamId,
              data: JSON.stringify(replyEnv),
            }),
          );
        })();
      }
    });

    const clientWs = new WebSocket(`ws://127.0.0.1:${relay.port}/ws`);
    cleanups.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN || clientWs.readyState === WebSocket.CONNECTING) {
        clientWs.close();
      }
    });
    await new Promise<void>((resolve, reject) => {
      clientWs.once('open', () => resolve());
      clientWs.once('error', reject);
    });

    const reqEnv = await encryptE2eeEnvelope(clientKey.key, clientPlaintext, {
      kid: 'contract-kid',
      aad: 'w2h',
      seq: 1,
    });
    const replyRawPromise = nextRawMessage(clientWs);
    clientWs.send(JSON.stringify(reqEnv));

    const replyRaw = await replyRawPromise;
    expect(replyRaw).not.toContain(hostPlaintext);
    const replyEnv = JSON.parse(replyRaw) as unknown;
    expect(isE2eeEnvelope(replyEnv)).toBe(true);
    if (isE2eeEnvelope(replyEnv)) {
      expect(await decryptE2eeEnvelope(clientKey.key, replyEnv, { aad: 'h2w' })).toBe(hostPlaintext);
    }

    expect(hostDecrypted).toBe(clientPlaintext);
    for (const wire of observedRawWireFrames) {
      expect(wire).not.toContain(clientPlaintext);
      expect(wire).not.toContain(hostPlaintext);
    }
    const joinedLogs = relayLogs.join('\n');
    expect(joinedLogs).not.toContain(clientPlaintext);
    expect(joinedLogs).not.toContain(hostPlaintext);
  });

  it('isolates multiple host tunnels by subdomain when baseDomain is enabled', async () => {
    const relay = await createRelayServer({
      host: '127.0.0.1',
      port: 0,
      token: 'multi-token',
      baseDomain: 'contract.test',
    });
    cleanups.push(() => relay.close());

    const alpha = await openHostTunnel(relay.port, { token: 'multi-token', tunnelId: 'alpha' });
    const beta = await openHostTunnel(relay.port, { token: 'multi-token', tunnelId: 'beta' });
    cleanups.push(async () => {
      alpha.ws.close();
      beta.ws.close();
    });

    expect([...relay.connectedTunnelIds()].sort()).toEqual(['alpha', 'beta']);

    const respondWith = (ws: WebSocket, name: string) => {
      ws.on('message', (raw) => {
        const frame = parseRelayFrame(raw.toString());
        if (frame?.type !== 'http.request') return;
        const body = JSON.stringify({ host: name });
        ws.send(
          JSON.stringify({
            type: 'http.response.head',
            id: frame.id,
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );
        ws.send(
          JSON.stringify({
            type: 'http.response.chunk',
            id: frame.id,
            dataBase64: Buffer.from(body, 'utf8').toString('base64'),
          }),
        );
        ws.send(JSON.stringify({ type: 'http.response.end', id: frame.id }));
      });
    };
    respondWith(alpha.ws, 'alpha');
    respondWith(beta.ws, 'beta');

    const aRes = await httpRequest('GET', `http://127.0.0.1:${relay.port}/api/whoami`, {
      headers: { Host: 'alpha.contract.test' },
    });
    const bRes = await httpRequest('GET', `http://127.0.0.1:${relay.port}/api/whoami`, {
      headers: { Host: 'beta.contract.test' },
    });
    const cRes = await httpRequest('GET', `http://127.0.0.1:${relay.port}/api/whoami`, {
      headers: { Host: 'gamma.contract.test' },
    });

    expect(aRes.status).toBe(200);
    expect(aRes.json).toEqual({ host: 'alpha' });
    expect(bRes.status).toBe(200);
    expect(bRes.json).toEqual({ host: 'beta' });
    expect(cRes.status).toBe(503);
  });
});
