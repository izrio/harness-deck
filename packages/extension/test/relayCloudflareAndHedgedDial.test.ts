import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_RELAY_TUNNEL_ID,
  RELAY_CONNECT_PATH,
  RELAY_HEALTH_PATH,
  RELAY_PROTOCOL_VERSION,
} from '../../shared/src/relayProtocol.ts';
import {
  decodeRelayFramePayload,
  DEFAULT_COMPRESSION_THRESHOLD_BYTES,
  encodeRelayFramePayload,
  isCompressedRelayEnvelope,
  RelayDecompressionLimitError,
} from '../../shared/src/relayCompression.ts';
import {
  DEFAULT_RELAY_TUNNEL_ID as WORKER_DEFAULT_TUNNEL_ID,
  handleRelayWorkerRequest,
  RELAY_CONNECT_PATH as WORKER_CONNECT_PATH,
  RELAY_HEALTH_PATH as WORKER_HEALTH_PATH,
  RELAY_PROTOCOL_VERSION as WORKER_PROTOCOL_VERSION,
  RelayRoomCore,
  resolveTunnelIdFromRequest,
  safeTokenEqual,
  type RelaySocketLike,
  type RelayWorkerEnv,
} from '../../relay/cloudflare/src/worker.ts';
import {
  hedgedDial,
  HedgedDialError,
  LinkDropJournal,
  type DialCandidate,
} from '../../webview-ui/src/lib/hedgedDial.ts';

class MockSocket implements RelaySocketLike {
  readyState = 1;
  accepted = false;
  readonly sent: Array<string | ArrayBuffer | Uint8Array> = [];
  readonly closeEvents: Array<{ code?: number; reason?: string }> = [];
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>();

  accept(): void {
    this.accepted = true;
  }

  send(data: string | ArrayBuffer | Uint8Array): void {
    if (this.readyState !== 1) {
      throw new Error('Socket is not open');
    }
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closeEvents.push({ code, reason });
    this.emit('close', { code, reason });
  }

  addEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void;
  addEventListener(type: 'close', listener: (event: { readonly code?: number; readonly reason?: string }) => void): void;
  addEventListener(type: 'error', listener: (event: unknown) => void): void;
  addEventListener(
    type: string,
    listener: (event: { readonly data: unknown; readonly code?: number; readonly reason?: string }) => void,
  ): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener as (event: unknown) => void);
    this.listeners.set(type, list);
  }

  emitMessage(data: unknown): void {
    this.emit('message', { data });
  }

  private emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

function createMockEnv(overrides: Partial<RelayWorkerEnv> = {}) {
  const routed: Array<{ roomName: string; request: Request }> = [];
  const env: RelayWorkerEnv = {
    HALO_RELAY_AUTH_TOKEN: 'secret-token-12345',
    RELAY_ROOM: {
      idFromName: (name: string) => name,
      get: (id: unknown) => ({
        fetch: async (input: Request | string) => {
          const req = typeof input === 'string' ? new Request(input) : input;
          routed.push({ roomName: String(id), request: req });
          return new Response(
            JSON.stringify({
              ok: true,
              room: String(id),
              tunnelHeader: req.headers.get('x-halo-tunnel-id'),
              publicUrl: req.headers.get('x-halo-public-url'),
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        },
      }),
    },
    ...overrides,
  };
  return { env, routed };
}

function createFakeClock(start = 1_000) {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

describe('Cloudflare Workers Relay', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps protocol constants aligned with shared relayProtocol', () => {
    expect(WORKER_PROTOCOL_VERSION).toBe(RELAY_PROTOCOL_VERSION);
    expect(WORKER_CONNECT_PATH).toBe(RELAY_CONNECT_PATH);
    expect(WORKER_HEALTH_PATH).toBe(RELAY_HEALTH_PATH);
    expect(WORKER_DEFAULT_TUNNEL_ID).toBe(DEFAULT_RELAY_TUNNEL_ID);
  });

  it('serves health checks on /health and /_halo/relay/health', async () => {
    const { env } = createMockEnv({ RELAY_BASE_DOMAIN: 'relay.example.com' });

    const r1 = await handleRelayWorkerRequest(new Request('https://relay.example.com/health'), env);
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual({
      ok: true,
      protocolVersion: 1,
      runtime: 'cloudflare-workers',
      mode: 'subdomain',
    });

    const r2 = await handleRelayWorkerRequest(new Request('https://relay.example.com/_halo/relay/health'), env);
    expect(r2.status).toBe(200);
    expect((await r2.json()).ok).toBe(true);

    const r3 = await handleRelayWorkerRequest(
      new Request('https://relay.example.com/health', { method: 'HEAD' }),
      env,
    );
    expect(r3.status).toBe(200);
    expect(await r3.text()).toBe('');
  });

  it('enforces fail-closed auth and constant-time token comparison', async () => {
    expect(await safeTokenEqual('alpha-token', 'alpha-token')).toBe(true);
    expect(await safeTokenEqual('alpha-token', 'alpha-tokeN')).toBe(false);
    expect(await safeTokenEqual('alpha-token', undefined)).toBe(false);

    const unconfigured = createMockEnv({ HALO_RELAY_AUTH_TOKEN: undefined });
    const res503 = await handleRelayWorkerRequest(
      new Request('https://relay.example.com/_halo/relay/connect'),
      unconfigured.env,
    );
    expect(res503.status).toBe(503);
    expect(unconfigured.routed).toHaveLength(0);

    const configured = createMockEnv({ HALO_RELAY_AUTH_TOKEN: 'top-secret' });
    const resNoAuth = await handleRelayWorkerRequest(
      new Request('https://relay.example.com/_halo/relay/connect'),
      configured.env,
    );
    expect(resNoAuth.status).toBe(401);

    const resWrong = await handleRelayWorkerRequest(
      new Request('https://relay.example.com/_halo/relay/connect', {
        headers: { Authorization: 'Bearer wrong-secret' },
      }),
      configured.env,
    );
    expect(resWrong.status).toBe(401);
    expect(configured.routed).toHaveLength(0);

    const resOk = await handleRelayWorkerRequest(
      new Request('https://relay.example.com/_halo/relay/connect?tunnelId=mac-pro', {
        headers: { Authorization: 'Bearer top-secret' },
      }),
      configured.env,
    );
    expect(resOk.status).toBe(200);
    expect(configured.routed).toHaveLength(1);
    expect(configured.routed[0]?.roomName).toBe('mac-pro');
  });

  it('routes requests by tunnelId query, header, or subdomain and rejects invalid ids', async () => {
    const reqQuery = new Request('https://relay.example.com/_halo/relay/connect?tunnelId=Dev-Box-1');
    expect(resolveTunnelIdFromRequest(reqQuery)).toBe('dev-box-1');

    const reqSub = new Request('https://laptop-1.relay.example.com/ws', {
      headers: { Host: 'laptop-1.relay.example.com' },
    });
    expect(resolveTunnelIdFromRequest(reqSub, 'relay.example.com')).toBe('laptop-1');

    const reqBad = new Request('https://relay.example.com/_halo/relay/connect?tunnelId=../bad');
    expect(resolveTunnelIdFromRequest(reqBad)).toBeNull();

    const { env } = createMockEnv();
    const res400 = await handleRelayWorkerRequest(reqBad, env);
    expect(res400.status).toBe(400);
  });

  it('forwards ciphertext frames, enforces size & client limits, and cleans up stale heartbeats', async () => {
    vi.useFakeTimers();
    const clock = createFakeClock(10_000);
    const room = new RelayRoomCore({
      maxClientFrameBytes: 64,
      maxHostFrameBytes: 1024,
      maxHttpBodyBytes: 16,
      maxClientsPerRoom: 2,
      heartbeatIntervalMs: 1_000,
      heartbeatTimeoutMs: 3_000,
      now: clock.now,
    });

    const offlineClient = new MockSocket();
    expect(room.attachClientSocket(offlineClient, '/ws', {})).toEqual({
      ok: false,
      status: 503,
      error: 'Halo host is offline',
    });

    const hostWs = new MockSocket();
    room.attachHostSocket(hostWs, 'studio', 'https://studio.relay.example.com');
    expect(hostWs.accepted).toBe(true);
    expect(JSON.parse(String(hostWs.sent[0]))).toEqual({
      type: 'registered',
      protocolVersion: 1,
      tunnelId: 'studio',
      publicUrl: 'https://studio.relay.example.com',
    });

    const c1 = new MockSocket();
    const c2 = new MockSocket();
    const c3 = new MockSocket();
    const r1 = room.attachClientSocket(c1, '/ws', { origin: 'https://app.example.com' });
    const r2 = room.attachClientSocket(c2, '/ws', { origin: 'https://app.example.com' });
    const r3 = room.attachClientSocket(c3, '/ws', { origin: 'https://app.example.com' });
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(r3).toEqual({ ok: false, status: 429, error: 'Too many active clients in room' });
    if (!r1.ok || !r2.ok) throw new Error('expected clients to attach');

    // Text ciphertext forwarding client -> host -> client
    const ciphertextEnvelope = JSON.stringify({ type: 'e2ee', v: 1, ct: 'opaque' });
    c1.emitMessage(ciphertextEnvelope);
    const forwardedToHost = JSON.parse(String(hostWs.sent[hostWs.sent.length - 1]));
    expect(forwardedToHost).toEqual({
      type: 'ws.data',
      streamId: r1.streamId,
      data: ciphertextEnvelope,
    });

    hostWs.emitMessage(JSON.stringify({ type: 'ws.opened', streamId: r1.streamId }));
    hostWs.emitMessage(JSON.stringify({ type: 'ws.opened', streamId: r2.streamId }));
    hostWs.emitMessage(JSON.stringify({ type: 'ws.data', streamId: r1.streamId, data: ciphertextEnvelope }));
    expect(c1.sent).toEqual([ciphertextEnvelope]);

    // Oversized client frame gets rejected with close code 1009
    c2.emitMessage('x'.repeat(128));
    expect(c2.closeEvents[0]?.code).toBe(1009);
    expect(room.getSnapshot().activeClients).toBe(1);

    // Oversized HTTP body rejected with 413
    const bigRes = await room.forwardHttpRequest(
      new Request('https://studio.relay.example.com/api/upload', {
        method: 'POST',
        body: '0123456789abcdef-overflow',
      }),
    );
    expect(bigRes.status).toBe(413);

    // Normal HTTP tunnel round-trip
    const httpPromise = room.forwardHttpRequest(
      new Request('https://studio.relay.example.com/api/ping', { method: 'GET' }),
    );
    await Promise.resolve();
    const httpReqFrame = JSON.parse(String(hostWs.sent[hostWs.sent.length - 1]));
    expect(httpReqFrame.type).toBe('http.request');
    hostWs.emitMessage(
      JSON.stringify({
        type: 'http.response.head',
        id: httpReqFrame.id,
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    hostWs.emitMessage(
      JSON.stringify({
        type: 'http.response.chunk',
        id: httpReqFrame.id,
        dataBase64: Buffer.from('{"pong":true}', 'utf8').toString('base64'),
      }),
    );
    hostWs.emitMessage(JSON.stringify({ type: 'http.response.end', id: httpReqFrame.id }));
    const httpRes = await httpPromise;
    expect(httpRes.status).toBe(200);
    expect(await httpRes.json()).toEqual({ pong: true });

    // Heartbeat ping + timeout cleanup
    clock.advance(1_500);
    expect(room.sweepHeartbeat()).toEqual({ hostTimedOut: false, closedClients: 0 });
    const pingFrame = JSON.parse(String(hostWs.sent[hostWs.sent.length - 1]));
    expect(pingFrame.type).toBe('ping');

    clock.advance(4_000);
    expect(room.sweepHeartbeat().hostTimedOut).toBe(true);
    expect(hostWs.closeEvents[0]?.code).toBe(1001);
    expect(room.getSnapshot().hostConnected).toBe(false);
    expect(room.getSnapshot().activeClients).toBe(0);
    room.stopHeartbeat();
  });

  it('returns 503 cleanly without leaking timers if host disconnects while reading HTTP body, and handles malformed base64 ws.data safely', async () => {
    vi.useFakeTimers();
    const clock = createFakeClock(20_000);
    const room = new RelayRoomCore({
      maxClientFrameBytes: 64,
      maxHostFrameBytes: 1024,
      maxHttpBodyBytes: 64,
      maxClientsPerRoom: 2,
      heartbeatIntervalMs: 1_000,
      heartbeatTimeoutMs: 3_000,
      now: clock.now,
    });

    const hostWs = new MockSocket();
    room.attachHostSocket(hostWs, 'studio', 'https://studio.relay.example.com');

    // 1. Host disconnects while readBodyWithLimit is awaiting request body chunks
    let bodyController!: ReadableStreamDefaultController<Uint8Array>;
    const bodyStream = new ReadableStream<Uint8Array>({
      start(controller) {
        bodyController = controller;
      },
    });
    const req = new Request('https://studio.relay.example.com/api/upload', {
      method: 'POST',
      headers: { accept: 'application/json' },
      body: bodyStream,
      duplex: 'half',
    } as RequestInit);

    const httpPromise = room.forwardHttpRequest(req);
    await Promise.resolve();
    hostWs.close(1012, 'host restarting');
    bodyController.enqueue(new TextEncoder().encode('hello'));
    bodyController.close();

    const res = await httpPromise;
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, error: 'Halo host is offline' });
    // Ensure no 30s pending HTTP timeout was registered/leaked
    expect(vi.getTimerCount()).toBe(0);

    // 2. Malformed base64 binary ws.data closes the client cleanly instead of throwing uncaught
    const hostWs2 = new MockSocket();
    room.attachHostSocket(hostWs2, 'studio', 'https://studio.relay.example.com');
    const c1 = new MockSocket();
    const attached = room.attachClientSocket(c1, '/ws', { origin: 'https://app.example.com' });
    expect(attached.ok).toBe(true);
    if (!attached.ok) throw new Error('expected client attach');
    hostWs2.emitMessage(JSON.stringify({ type: 'ws.opened', streamId: attached.streamId }));

    expect(() =>
      hostWs2.emitMessage(
        JSON.stringify({
          type: 'ws.data',
          streamId: attached.streamId,
          data: '!!!not-valid-base64!!!',
          binary: true,
        }),
      ),
    ).not.toThrow();
    expect(c1.closeEvents[0]?.code).toBe(1007);
    expect(room.getSnapshot().activeClients).toBe(0);
    const lastHostMsg = JSON.parse(String(hostWs2.sent[hostWs2.sent.length - 1]));
    expect(lastHostMsg).toMatchObject({
      type: 'ws.close',
      streamId: attached.streamId,
      code: 1007,
    });
    room.stopHeartbeat();
  });
});

describe('relayCompression', () => {
  it('passes small payloads through untouched', async () => {
    const small = JSON.stringify({ type: 'ping', payload: 'hello' });
    expect(small.length).toBeLessThan(DEFAULT_COMPRESSION_THRESHOLD_BYTES);

    const encoded = await encodeRelayFramePayload(small);
    expect(encoded).toBe(small);
    expect(await decodeRelayFramePayload(encoded)).toBe(small);
  });

  it('compresses large repetitive payloads and round-trips losslessly', async () => {
    const large = JSON.stringify({
      type: 'snapshot',
      text: 'halo-relay-compression-test-line-'.repeat(120),
    });

    const encoded = await encodeRelayFramePayload(large);
    expect(encoded.length).toBeLessThan(large.length);
    const parsed = JSON.parse(encoded) as unknown;
    expect(isCompressedRelayEnvelope(parsed)).toBe(true);
    if (isCompressedRelayEnvelope(parsed)) {
      expect(parsed.alg).toBe('deflate-raw');
    }

    const decoded = await decodeRelayFramePayload(encoded);
    expect(decoded).toBe(large);

    const gzipEncoded = await encodeRelayFramePayload(large, { algorithm: 'gzip' });
    const gzipParsed = JSON.parse(gzipEncoded) as unknown;
    expect(isCompressedRelayEnvelope(gzipParsed)).toBe(true);
    expect(await decodeRelayFramePayload(gzipEncoded)).toBe(large);
  });

  it('keeps incompressible payloads and legacy uncompressed frames untouched', async () => {
    const legacyFrame = JSON.stringify({ type: 'legacy', compressed: true, extra: 42 });
    expect(await decodeRelayFramePayload(legacyFrame)).toBe(legacyFrame);

    // Deterministic high-entropy-like non-repeating input
    const incompressible = await encodeRelayFramePayload('a'.repeat(1200), {
      codec: {
        compress: async (bytes) => new Uint8Array(new ArrayBuffer(bytes.byteLength + 100)),
        decompress: async (bytes) => bytes,
      },
    });
    expect(incompressible).toBe('a'.repeat(1200));
  });

  it('blocks zip-bomb decompression beyond maxDecompressedBytes', async () => {
    const bombPlain = 'Z'.repeat(64 * 1024);
    const encoded = await encodeRelayFramePayload(bombPlain);
    expect(isCompressedRelayEnvelope(JSON.parse(encoded))).toBe(true);

    await expect(
      decodeRelayFramePayload(encoded, { maxDecompressedBytes: 4 * 1024 }),
    ).rejects.toBeInstanceOf(RelayDecompressionLimitError);
  });
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('hedgedDial & LinkDropJournal', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('wins fast on LAN without dialing relay', async () => {
    vi.useFakeTimers();
    const clock = createFakeClock(0);
    const candidates: DialCandidate[] = [
      { id: 'lan-1', kind: 'lan', url: 'ws://192.168.1.5:8787/ws' },
      { id: 'relay-1', kind: 'relay', url: 'wss://relay.example.com/ws' },
    ];
    const started: string[] = [];
    const lanDeferred = createDeferred<string>();

    const promise = hedgedDial<string>(candidates, {
      staggerDelayMs: 250,
      now: clock.now,
      dial: (candidate) => {
        started.push(candidate.id);
        return lanDeferred.promise;
      },
    });

    clock.advance(40);
    lanDeferred.resolve('conn:lan-1');
    const result = await promise;

    expect(started).toEqual(['lan-1']);
    expect(result.route).toBe('lan');
    expect(result.handle).toBe('conn:lan-1');
    expect(result.rttMs).toBe(40);
    expect(result.attempts.find((a) => a.id === 'relay-1')?.status).toBe('skipped');
  });

  it('hedges relay after staggerDelayMs and aborts loser when LAN finishes first', async () => {
    vi.useFakeTimers();
    const clock = createFakeClock(0);
    const candidates: DialCandidate[] = [
      { id: 'lan-1', kind: 'lan', url: 'ws://192.168.1.5:8787/ws' },
      { id: 'relay-1', kind: 'relay', url: 'wss://relay.example.com/ws' },
    ];
    const abortedIds: string[] = [];
    const disposedIds: string[] = [];
    const deferreds = new Map<string, ReturnType<typeof createDeferred<string>>>();

    const promise = hedgedDial<string>(candidates, {
      staggerDelayMs: 250,
      now: clock.now,
      dispose: (handle) => {
        disposedIds.push(handle);
      },
      dial: (candidate, signal) => {
        const d = createDeferred<string>();
        deferreds.set(candidate.id, d);
        signal.addEventListener('abort', () => {
          abortedIds.push(candidate.id);
        });
        return d.promise;
      },
    });

    clock.advance(250);
    await vi.advanceTimersByTimeAsync(250);
    expect(deferreds.has('relay-1')).toBe(true);

    clock.advance(50);
    deferreds.get('lan-1')!.resolve('conn:lan-1');
    const result = await promise;

    expect(result.route).toBe('lan');
    expect(abortedIds).toEqual(['relay-1']);

    // If losing probe ignores abort and resolves later, dispose cleans it up
    deferreds.get('relay-1')!.resolve('conn:relay-1');
    await Promise.resolve();
    await Promise.resolve();
    expect(disposedIds).toEqual(['conn:relay-1']);
  });

  it('falls back to relay automatically when LAN hangs or fails', async () => {
    vi.useFakeTimers();
    const clock = createFakeClock(0);
    const journal = new LinkDropJournal();
    const candidates: DialCandidate[] = [
      { id: 'lan-1', kind: 'lan', url: 'ws://192.168.1.5:8787/ws' },
      { id: 'relay-1', kind: 'relay', url: 'wss://relay.example.com/ws' },
    ];
    const relayDeferred = createDeferred<string>();

    const promise = hedgedDial<string>(candidates, {
      staggerDelayMs: 250,
      now: clock.now,
      wallNow: () => 1_700_000_000_000,
      journal,
      dial: (candidate, signal) => {
        if (candidate.kind === 'lan') {
          return new Promise<string>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('aborted')));
          });
        }
        return relayDeferred.promise;
      },
    });

    clock.advance(250);
    await vi.advanceTimersByTimeAsync(250);
    clock.advance(30);
    relayDeferred.resolve('conn:relay-1');
    const result = await promise;

    expect(result.route).toBe('relay');
    expect(result.handle).toBe('conn:relay-1');
    expect(result.attempts.find((a) => a.id === 'lan-1')?.status).toBe('aborted');
  });

  it('aggregates errors when all candidates fail and bounds LinkDropJournal at 50 entries', async () => {
    const journal = new LinkDropJournal();
    const candidates: DialCandidate[] = [
      { id: 'lan-1', kind: 'lan', url: 'ws://192.168.1.5:8787/ws' },
      { id: 'tail-1', kind: 'tailscale', url: 'ws://100.64.0.2:8787/ws' },
      { id: 'relay-1', kind: 'relay', url: 'wss://relay.example.com/ws' },
    ];

    await expect(
      hedgedDial(candidates, {
        staggerDelayMs: 250,
        journal,
        wallNow: () => 1_700_000_000_000,
        dial: async (candidate) => {
          throw new Error(`${candidate.kind} refused`);
        },
      }),
    ).rejects.toThrowError(HedgedDialError);

    expect(journal.size).toBe(3);

    for (let i = 0; i < 60; i += 1) {
      journal.record({
        timestamp: 1_700_000_000_000 + i,
        route: i % 2 === 0 ? 'lan' : 'relay',
        reason: `drop-${i}`,
      });
    }

    expect(journal.size).toBe(50);
    const restored = LinkDropJournal.fromJSON(JSON.parse(JSON.stringify(journal.toJSON())));
    expect(restored.size).toBe(50);
    expect(restored.entries()[0]?.reason).toBe('drop-10');
    expect(restored.latest()?.reason).toBe('drop-59');
  });
});
