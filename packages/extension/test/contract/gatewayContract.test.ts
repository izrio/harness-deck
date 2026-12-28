/**
 * Black-box HTTP / SSE contract suite for Halo's local LLM gateway (`ProviderProxy`).
 *
 * Interacts exclusively via loopback HTTP endpoints and a deterministic `mockLlmServer`,
 * verifying protocol passthrough, Anthropic -> OpenAI SSE translation, 429 error/failover
 * semantics, and end-to-end privacy masking placeholder round-trips.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { ProviderConfig } from '@harness-deck/shared';
import { PrivacyMaskingEngine, generatePrivacyHmacKey } from '../../src/providers/privacyMasking.ts';
import { ProviderProxy } from '../../src/providers/ProviderProxy.ts';
import { assertShape, collectSseEvents, httpRequest } from './contractClient.ts';
import { startMockLlmServer } from './mockLlmServer.ts';

describe('Gateway black-box contract suite', () => {
  const disposers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (disposers.length > 0) {
      await disposers.pop()!();
    }
  });

  it('rejects missing or invalid local proxy bearer token with 401', async () => {
    const mock = await startMockLlmServer();
    disposers.push(() => mock.close());

    const providers: Record<string, ProviderConfig> = {
      openai: {
        id: 'openai',
        name: 'OpenAI Mock',
        openaiChatUrl: `${mock.origin}/v1`,
        models: [{ id: 'gpt-4o-mini' }],
        boundBackendIds: [],
      },
    };
    const proxy = new ProviderProxy({
      getProvider: (id) => providers[id],
      getApiKey: async () => 'upstream-secret-key',
    });
    disposers.push(() => proxy.dispose());
    await proxy.ensureStarted();

    const url = `${proxy.endpointFor('openai', 'openai-chat')}/chat/completions`;
    const missing = await httpRequest('POST', url, {
      body: { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'ping' }] },
    });
    expect(missing.status).toBe(401);

    const wrong = await httpRequest('POST', url, {
      headers: { authorization: 'Bearer wrong-token' },
      body: { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'ping' }] },
    });
    expect(wrong.status).toBe(401);
    expect(mock.requests).toHaveLength(0);
  });

  it('passes through OpenAI Chat non-streaming JSON and injects upstream API key', async () => {
    const mock = await startMockLlmServer();
    disposers.push(() => mock.close());
    mock.enqueue({
      kind: 'openai-json',
      id: 'chatcmpl-contract-1',
      model: 'gpt-4o-mini',
      text: 'Contract pong!',
      usage: { promptTokens: 12, completionTokens: 4 },
    });

    const providers: Record<string, ProviderConfig> = {
      openai: {
        id: 'openai',
        name: 'OpenAI Mock',
        openaiChatUrl: `${mock.origin}/v1`,
        models: [{ id: 'gpt-4o-mini' }],
        boundBackendIds: [],
      },
    };
    const proxy = new ProviderProxy({
      getProvider: (id) => providers[id],
      getApiKey: async () => 'sk-upstream-real',
    });
    disposers.push(() => proxy.dispose());
    await proxy.ensureStarted();

    const resp = await httpRequest('POST', `${proxy.endpointFor('openai', 'openai-chat')}/chat/completions`, {
      headers: { authorization: `Bearer ${proxy.token}` },
      body: { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'ping' }] },
    });

    expect(resp.status).toBe(200);
    assertShape(resp.json, {
      id: 'string',
      model: 'string',
      choices: [
        'arrayOf',
        {
          index: 'number',
          message: { role: 'string', content: 'string|null' },
          finish_reason: 'string|null',
        },
      ],
      usage: {
        prompt_tokens: 'number',
        completion_tokens: 'number',
        total_tokens: 'number',
      },
    });
    const body = resp.json as { choices: Array<{ message: { content: string } }> };
    expect(body.choices[0]?.message.content).toBe('Contract pong!');

    expect(mock.requests).toHaveLength(1);
    expect(mock.requests[0]?.path).toBe('/v1/chat/completions');
    expect(mock.requests[0]?.headers.authorization).toBe('Bearer sk-upstream-real');
    expect(mock.requests[0]?.headers.authorization).not.toContain(proxy.token);
  });

  it('passes through OpenAI Chat streaming SSE with reasoning, text, tool_calls, and usage', async () => {
    const mock = await startMockLlmServer();
    disposers.push(() => mock.close());
    mock.enqueue({
      kind: 'openai-sse',
      id: 'chatcmpl-sse-1',
      model: 'gpt-4o-mini',
      reasoningChunks: ['Thinking...'],
      textChunks: ['Hello ', 'world'],
      toolCalls: [{ id: 'call_1', name: 'get_time', argumentsJson: '{"tz":"UTC"}' }],
      usage: { promptTokens: 20, completionTokens: 8, reasoningTokens: 3 },
    });

    const providers: Record<string, ProviderConfig> = {
      openai: {
        id: 'openai',
        name: 'OpenAI Mock',
        openaiChatUrl: `${mock.origin}/v1`,
        models: [{ id: 'gpt-4o-mini' }],
        boundBackendIds: [],
      },
    };
    const proxy = new ProviderProxy({
      getProvider: (id) => providers[id],
      getApiKey: async () => 'sk-upstream-stream',
    });
    disposers.push(() => proxy.dispose());
    await proxy.ensureStarted();

    const sse = await collectSseEvents(`${proxy.endpointFor('openai', 'openai-chat')}/chat/completions`, {
      headers: { authorization: `Bearer ${proxy.token}` },
      body: { model: 'gpt-4o-mini', stream: true, messages: [{ role: 'user', content: 'hi' }] },
    });

    expect(sse.status).toBe(200);
    expect(String(sse.headers['content-type'] ?? '')).toContain('text/event-stream');
    expect(sse.events.some((e) => e.data === '[DONE]')).toBe(true);

    const jsonChunks = sse.events.filter((e) => e.json !== undefined).map((e) => e.json);
    expect(jsonChunks.length).toBeGreaterThanOrEqual(4);
    for (const chunk of jsonChunks) {
      assertShape(chunk, {
        id: 'string',
        choices: 'array',
      });
    }
    expect(sse.raw).toContain('Thinking...');
    expect(sse.raw).toContain('Hello ');
    expect(sse.raw).toContain('world');
    expect(sse.raw).toContain('get_time');
  });

  it('translates Anthropic /v1/messages SSE contract to OpenAI upstream SSE', async () => {
    const mock = await startMockLlmServer();
    disposers.push(() => mock.close());
    mock.enqueue({
      kind: 'openai-sse',
      id: 'chatcmpl-bridge-1',
      model: 'gpt-4o-mini',
      textChunks: ['Translated ', 'response'],
      usage: { promptTokens: 15, completionTokens: 6 },
    });

    const providers: Record<string, ProviderConfig> = {
      bridge: {
        id: 'bridge',
        name: 'Anthropic via OpenAI',
        openaiChatUrl: `${mock.origin}/v1`,
        models: [{ id: 'gpt-4o-mini' }],
        boundBackendIds: [],
      },
    };
    const proxy = new ProviderProxy({
      getProvider: (id) => providers[id],
      getApiKey: async () => 'sk-upstream-bridge',
      isProtocolGatewayEnabled: () => true,
    });
    disposers.push(() => proxy.dispose());
    await proxy.ensureStarted();

    const sse = await collectSseEvents(`${proxy.endpointFor('bridge', 'anthropic')}/v1/messages`, {
      headers: { 'x-api-key': proxy.token },
      body: {
        model: 'gpt-4o-mini',
        max_tokens: 128,
        stream: true,
        messages: [{ role: 'user', content: 'Translate me' }],
      },
    });

    expect(sse.status).toBe(200);
    expect(String(sse.headers['content-type'] ?? '')).toContain('text/event-stream');
    expect(mock.requests).toHaveLength(1);
    expect(mock.requests[0]?.path).toBe('/v1/chat/completions');

    const eventNames = sse.events.map((e) => e.event);
    expect(eventNames).toContain('message_start');
    expect(eventNames).toContain('content_block_start');
    expect(eventNames).toContain('content_block_delta');
    expect(eventNames).toContain('message_delta');
    expect(eventNames).toContain('message_stop');

    const textDeltas = sse.events
      .filter((e) => e.event === 'content_block_delta' && e.json !== undefined)
      .map((e) => {
        assertShape(e.json, {
          type: 'string',
          index: 'number',
          delta: { type: 'string', 'text?': 'string' },
        });
        return (e.json as { delta: { text?: string } }).delta.text ?? '';
      })
      .join('');
    expect(textDeltas).toBe('Translated response');
  });

  it('passes through 429 when no fallback is configured, and fails over to backup on 429 when configured', async () => {
    const primary = await startMockLlmServer();
    const backup = await startMockLlmServer();
    disposers.push(() => primary.close());
    disposers.push(() => backup.close());

    // 1. Standalone provider without fallback passes 429 through cleanly
    primary.enqueue({ kind: 'error', status: 429, message: 'quota exceeded', retryAfter: '12' });
    const soloProviders: Record<string, ProviderConfig> = {
      solo: {
        id: 'solo',
        name: 'Solo',
        openaiChatUrl: `${primary.origin}/v1`,
        models: [{ id: 'gpt-4o-mini' }],
        boundBackendIds: [],
      },
    };
    const soloProxy = new ProviderProxy({
      getProvider: (id) => soloProviders[id],
      getApiKey: async () => 'sk-solo',
    });
    disposers.push(() => soloProxy.dispose());
    await soloProxy.ensureStarted();

    const errResp = await httpRequest('POST', `${soloProxy.endpointFor('solo', 'openai-chat')}/chat/completions`, {
      headers: { authorization: `Bearer ${soloProxy.token}` },
      body: { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(errResp.status).toBe(429);
    expect(errResp.text).toContain('quota exceeded');

    // 2. Provider with fallback transparently recovers on 429
    primary.enqueue({ kind: 'error', status: 429, message: 'rate limited', retryAfter: '30' });
    backup.enqueue({
      kind: 'openai-json',
      id: 'chatcmpl-backup',
      model: 'gpt-4o-mini',
      text: 'served by backup',
      usage: { promptTokens: 5, completionTokens: 3 },
    });

    const poolProviders: Record<string, ProviderConfig> = {
      primary: {
        id: 'primary',
        name: 'Primary',
        openaiChatUrl: `${primary.origin}/v1`,
        fallbackProviderIds: ['backup'],
        cooldownSeconds: 15,
        models: [{ id: 'gpt-4o-mini' }],
        boundBackendIds: [],
      },
      backup: {
        id: 'backup',
        name: 'Backup',
        openaiChatUrl: `${backup.origin}/v1`,
        models: [{ id: 'gpt-4o-mini' }],
        boundBackendIds: [],
      },
    };
    const poolProxy = new ProviderProxy({
      getProvider: (id) => poolProviders[id],
      getApiKey: async (id) => `sk-${id}`,
    });
    disposers.push(() => poolProxy.dispose());
    await poolProxy.ensureStarted();

    const okResp = await httpRequest('POST', `${poolProxy.endpointFor('primary', 'openai-chat')}/chat/completions`, {
      headers: { authorization: `Bearer ${poolProxy.token}` },
      body: { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(okResp.status).toBe(200);
    expect((okResp.json as { choices: Array<{ message: { content: string } }> }).choices[0]?.message.content).toBe(
      'served by backup',
    );
    expect(primary.requests).toHaveLength(2);
    expect(backup.requests).toHaveLength(1);
  });

  it('closes privacy masking loop: upstream sees only placeholders and client receives restored secrets across SSE chunks', async () => {
    const secret = 'sk-proj-ContractSecretToken9876543210XYZ';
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
    const splitAt = Math.floor(placeholder.length / 2);

    const mock = await startMockLlmServer();
    disposers.push(() => mock.close());
    mock.enqueue({
      kind: 'openai-sse',
      id: 'chatcmpl-mask-1',
      model: 'gpt-4o-mini',
      textChunks: [`Token is ${placeholder.slice(0, splitAt)}`, placeholder.slice(splitAt)],
    });

    const providers: Record<string, ProviderConfig> = {
      openai: {
        id: 'openai',
        name: 'OpenAI Masked',
        openaiChatUrl: `${mock.origin}/v1`,
        models: [{ id: 'gpt-4o-mini' }],
        boundBackendIds: [],
      },
    };
    const proxy = new ProviderProxy({
      getProvider: (id) => providers[id],
      getApiKey: async () => 'sk-upstream-masked',
      getPrivacyMasker: () => masker,
    });
    disposers.push(() => proxy.dispose());
    await proxy.ensureStarted();

    const sse = await collectSseEvents(`${proxy.endpointFor('openai', 'openai-chat')}/chat/completions`, {
      headers: { authorization: `Bearer ${proxy.token}` },
      body: {
        model: 'gpt-4o-mini',
        stream: true,
        messages: [{ role: 'user', content: `Please echo ${secret}` }],
      },
    });

    expect(sse.status).toBe(200);
    expect(mock.requests).toHaveLength(1);
    expect(mock.requests[0]?.body).not.toContain(secret);
    expect(mock.requests[0]?.body).toContain(placeholder);

    const assembled = sse.events
      .filter((e) => e.json !== undefined)
      .map((e) => {
        const choices = (e.json as { choices?: Array<{ delta?: { content?: string } }> }).choices ?? [];
        return choices[0]?.delta?.content ?? '';
      })
      .join('');
    expect(assembled).toContain(secret);
    expect(assembled).not.toContain(placeholder);
  });

  it('serves native Anthropic and Gemini mockLlmServer endpoints with valid protocol shapes', async () => {
    const mock = await startMockLlmServer();
    disposers.push(() => mock.close());

    mock.enqueue(
      {
        kind: 'anthropic-sse',
        id: 'msg_native_1',
        model: 'claude-sonnet-4-20250514',
        thinkingChunks: ['reason'],
        textChunks: ['ok'],
        usage: { promptTokens: 7, completionTokens: 2 },
      },
      {
        kind: 'gemini-json',
        text: 'hello gemini',
        functionCalls: [{ id: 'fn-1', name: 'lookup', argumentsJson: '{"q":"halo"}' }],
        usage: { promptTokens: 9, completionTokens: 4 },
      },
    );

    const anth = await collectSseEvents(`${mock.origin}/v1/messages`, {
      body: { model: 'claude-sonnet-4-20250514', stream: true, messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(anth.status).toBe(200);
    expect(anth.events.map((e) => e.event)).toEqual([
      'message_start',
      'content_block_start',
      'content_block_delta',
      'content_block_stop',
      'content_block_start',
      'content_block_delta',
      'content_block_stop',
      'message_delta',
      'message_stop',
    ]);

    const gem = await httpRequest('POST', `${mock.origin}/v1beta/models/gemini-2.5-flash:generateContent`, {
      body: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
    });
    expect(gem.status).toBe(200);
    assertShape(gem.json, {
      candidates: [
        'arrayOf',
        {
          content: {
            role: 'string',
            parts: 'array',
          },
          finishReason: 'string',
        },
      ],
      usageMetadata: {
        promptTokenCount: 'number',
        candidatesTokenCount: 'number',
        totalTokenCount: 'number',
      },
    });
  });
});
