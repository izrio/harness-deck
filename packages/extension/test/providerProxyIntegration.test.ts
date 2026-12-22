import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { ProviderConfig } from '@harness-deck/shared';
import { PrivacyMaskingEngine, generatePrivacyHmacKey } from '../src/providers/privacyMasking.ts';
import { ProviderProxy } from '../src/providers/ProviderProxy.ts';
import type { UsageLedgerAppendInput } from '../src/providers/usageLedger.ts';

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function startMockServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void | Promise<void>,
): Promise<{ readonly origin: string; readonly close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    void (async () => {
      const body = await readBody(req);
      await handler(req, res, body);
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('ProviderProxy 集成（故障转移池 / 隐私脱敏 / 四协议转换 / 断流续传 / 用量记账）', () => {
  const disposers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (disposers.length > 0) {
      const fn = disposers.pop()!;
      await fn();
    }
  });

  it('主服务商返回 429（Retry-After: 30）时自动故障转移到备用服务商，记录尝试链与冷却状态，并支持手动重置', async () => {
    let primaryHits = 0;
    let fallbackHits = 0;

    const primarySrv = await startMockServer((_req, res) => {
      primaryHits += 1;
      res.writeHead(429, {
        'content-type': 'application/json',
        'retry-after': '30',
      });
      res.end(JSON.stringify({ error: { message: 'rate limited' } }));
    });
    disposers.push(primarySrv.close);

    const fallbackSrv = await startMockServer((_req, res) => {
      fallbackHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-fb',
          model: 'gpt-4o-mini',
          choices: [{ index: 0, message: { role: 'assistant', content: 'from fallback' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 100, completion_tokens: 20 },
        }),
      );
    });
    disposers.push(fallbackSrv.close);

    const providers: Record<string, ProviderConfig> = {
      primary: {
        id: 'primary',
        name: 'Primary',
        openaiChatUrl: `${primarySrv.origin}/v1`,
        fallbackProviderIds: ['fallback'],
        cooldownSeconds: 15,
        models: [{ id: 'gpt-4o-mini' }],
        boundBackendIds: [],
      },
      fallback: {
        id: 'fallback',
        name: 'Fallback',
        openaiChatUrl: `${fallbackSrv.origin}/v1`,
        models: [{ id: 'gpt-4o-mini' }],
        boundBackendIds: [],
      },
    };

    const clock = 1_700_000_000_000;
    const recorded: UsageLedgerAppendInput[] = [];
    const proxy = new ProviderProxy({
      getProvider: (id) => providers[id],
      getApiKey: async (id) => `key-${id}`,
      now: () => clock,
      onUsageRecorded: (entry) => recorded.push(entry),
    });
    disposers.push(() => proxy.dispose());
    await proxy.ensureStarted();

    const resp = await fetch(`${proxy.endpointFor('primary', 'openai-chat')}/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${proxy.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });

    expect(resp.status).toBe(200);
    const json = (await resp.json()) as { choices: Array<{ message: { content: string } }> };
    expect(json.choices[0]?.message.content).toBe('from fallback');
    expect(primaryHits).toBe(1);
    expect(fallbackHits).toBe(1);

    const cooldowns = proxy.getCooldowns();
    expect(cooldowns).toHaveLength(1);
    expect(cooldowns[0]?.providerId).toBe('primary');
    expect(cooldowns[0]?.until).toBe(clock + 30_000);

    const logs = proxy.getLogs();
    expect(logs[0]?.providerId).toBe('fallback');
    expect(logs[0]?.attempts).toHaveLength(2);
    expect(logs[0]?.attempts?.[0]?.providerId).toBe('primary');
    expect(logs[0]?.attempts?.[0]?.status).toBe(429);
    expect(logs[0]?.attempts?.[1]?.providerId).toBe('fallback');
    expect(logs[0]?.attempts?.[1]?.status).toBe(200);

    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.providerId).toBe('fallback');
    expect(recorded[0]?.failoverCount).toBe(1);

    proxy.resetCooldown('primary');
    expect(proxy.getCooldowns()).toHaveLength(0);
  });

  it('开启端侧隐私脱敏时，上游只收到占位符，客户端跨 SSE 分片流式收到还原后的真实密钥', async () => {
    const secret = 'sk-proj-superSecretKey1234567890ABCDEF';
    let seenUpstreamBody = '';

    const masker = new PrivacyMaskingEngine({
      config: {
        enabled: true,
        maskSecrets: true,
        maskEmails: false,
        maskIps: false,
        customTerms: [],
        neverMask: [],
      },
      hmacKey: generatePrivacyHmacKey(),
    });
    const placeholder = masker.computePlaceholder('SECRET', secret);

    const upstream = await startMockServer((_req, res, body) => {
      seenUpstreamBody = body;
      const mid = Math.floor(placeholder.length / 2);
      const part1 = placeholder.slice(0, mid);
      const part2 = placeholder.slice(mid);
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write(
        `data: ${JSON.stringify({ id: 'c1', model: 'gpt-4o-mini', choices: [{ index: 0, delta: { content: `Key: ${part1}` }, finish_reason: null }] })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({ id: 'c1', model: 'gpt-4o-mini', choices: [{ index: 0, delta: { content: part2 }, finish_reason: 'stop' }] })}\n\n`,
      );
      res.end('data: [DONE]\n\n');
    });
    disposers.push(upstream.close);

    const provider: ProviderConfig = {
      id: 'openai',
      name: 'OpenAI',
      openaiChatUrl: `${upstream.origin}/v1`,
      models: [{ id: 'gpt-4o-mini' }],
      boundBackendIds: [],
    };

    const proxy = new ProviderProxy({
      getProvider: (id) => (id === 'openai' ? provider : undefined),
      getApiKey: async () => 'upstream-real-key',
      getPrivacyMasker: () => masker,
    });
    disposers.push(() => proxy.dispose());
    await proxy.ensureStarted();

    const resp = await fetch(`${proxy.endpointFor('openai', 'openai-chat')}/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${proxy.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        stream: true,
        messages: [{ role: 'user', content: `Use ${secret}` }],
      }),
    });

    expect(resp.status).toBe(200);
    const sseText = await resp.text();
    expect(seenUpstreamBody).not.toContain(secret);
    expect(seenUpstreamBody).toContain(placeholder);
    expect(sseText).toContain(secret);
    expect(sseText).not.toContain(placeholder);
    expect(proxy.getLogs()[0]?.maskedCount).toBe(1);
  });

  it('开启协议网关时可将 OpenAI Chat 流式请求双向转换为 Gemini 上游并记录用量账本', async () => {
    let upstreamPath = '';
    let upstreamKey = '';

    const geminiUpstream = await startMockServer((req, res) => {
      upstreamPath = req.url ?? '';
      upstreamKey = String(req.headers['x-goog-api-key'] ?? '');
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write(
        `data: ${JSON.stringify({
          candidates: [{ content: { role: 'model', parts: [{ text: 'Hello from Gemini!' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 10, cachedContentTokenCount: 5 },
        })}\n\n`,
      );
      res.end();
    });
    disposers.push(geminiUpstream.close);

    const provider: ProviderConfig = {
      id: 'gem',
      name: 'Gemini',
      geminiUrl: `${geminiUpstream.origin}/v1beta`,
      models: [{ id: 'gemini-2.5-flash' }],
      boundBackendIds: [],
    };

    const recorded: UsageLedgerAppendInput[] = [];
    const proxy = new ProviderProxy({
      getProvider: (id) => (id === 'gem' ? provider : undefined),
      getApiKey: async () => 'goog-secret',
      isProtocolGatewayEnabled: () => true,
      onUsageRecorded: (entry) => recorded.push(entry),
    });
    disposers.push(() => proxy.dispose());
    await proxy.ensureStarted();

    const resp = await fetch(`${proxy.endpointFor('gem', 'openai-chat')}/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${proxy.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gemini-2.5-flash',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });

    expect(resp.status).toBe(200);
    const sse = await resp.text();
    expect(upstreamPath).toContain('/models/gemini-2.5-flash:streamGenerateContent');
    expect(upstreamKey).toBe('goog-secret');
    expect(sse).toContain('Hello from Gemini!');
    expect(sse).toContain('[DONE]');

    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.model).toBe('gemini-2.5-flash');
    expect(recorded[0]?.inputTokens).toBe(35);
    expect(recorded[0]?.cacheReadTokens).toBe(5);
    expect(recorded[0]?.outputTokens).toBe(10);
    expect(proxy.getLogs()[0]?.converted).toBe(true);
  });

  it('Anthropic 直转 SSE 中途意外断流时自动触发 prefill 续传并拼接流输出', async () => {
    let callCount = 0;
    const bodies: string[] = [];

    const anthropicSrv = await startMockServer((_req, res, body) => {
      callCount += 1;
      bodies.push(body);
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      if (callCount === 1) {
        res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"claude-sonnet-4","usage":{"input_tokens":50}}}\n\n');
        res.write('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n');
        res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"First half "}}\n\n');
        res.end();
      } else {
        res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_2","model":"claude-sonnet-4","usage":{"input_tokens":60}}}\n\n');
        res.write('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n');
        res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"second half"}}\n\n');
        res.write('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":12}}\n\n');
        res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
      }
    });
    disposers.push(anthropicSrv.close);

    const provider: ProviderConfig = {
      id: 'anth',
      name: 'Anthropic',
      anthropicUrl: anthropicSrv.origin,
      models: [{ id: 'claude-sonnet-4' }],
      boundBackendIds: [],
    };

    const proxy = new ProviderProxy({
      getProvider: (id) => (id === 'anth' ? provider : undefined),
      getApiKey: async () => 'anth-key',
      isStreamContinuationEnabled: () => true,
    });
    disposers.push(() => proxy.dispose());
    await proxy.ensureStarted();

    const resp = await fetch(`${proxy.endpointFor('anth', 'anthropic')}/v1/messages`, {
      method: 'POST',
      headers: {
        'x-api-key': proxy.token,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4',
        stream: true,
        messages: [{ role: 'user', content: 'write two halves' }],
      }),
    });

    expect(resp.status).toBe(200);
    const sse = await resp.text();
    expect(callCount).toBe(2);
    expect(sse).toContain('First half ');
    expect(sse).toContain('second half');
    expect(sse).toContain('message_stop');
    const secondReq = JSON.parse(bodies[1]!) as { messages: Array<{ role: string; content: string }> };
    expect(secondReq.messages[secondReq.messages.length - 1]).toEqual({
      role: 'assistant',
      content: 'First half ',
    });
    // 重复的 message_start 已被剥离
    expect(sse.match(/event: message_start/gu)?.length).toBe(1);
    expect(proxy.getLogs()[0]?.continuedCount).toBe(1);
  });
});
