import { describe, expect, it } from 'vitest';
import type { ProviderConfig, ProviderProtocol } from '@harness-deck/shared';
import {
  createStreamTranslator,
  decodeRequest,
  decodeResponse,
  encodeRequest,
  encodeResponse,
  resolveUpstreamProtocol,
  translateRequestPayload,
  type CanonicalRequest,
  type CanonicalResponse,
} from '../src/providers/protocolTranslation.ts';
import {
  buildContinuationRequestBody,
  canAttemptStreamContinuation,
  stripDuplicateStreamStartEvents,
  supportsAssistantPrefill,
} from '../src/providers/streamContinuation.ts';

function splitIntoChunks(text: string, chunkSize: number): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += chunkSize) {
    chunks.push(text.slice(i, i + chunkSize));
  }
  return chunks;
}

function parseSseFrames(raw: string): Array<{ readonly event?: string; readonly data: string }> {
  const frames: Array<{ readonly event?: string; readonly data: string }> = [];
  for (const block of raw.split(/\r?\n\r?\n/u)) {
    if (!block.trim()) continue;
    let event: string | undefined;
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/u)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) {
        const val = line.slice(5);
        dataLines.push(val.startsWith(' ') ? val.slice(1) : val);
      }
    }
    if (dataLines.length > 0) {
      frames.push({ ...(event ? { event } : {}), data: dataLines.join('\n') });
    }
  }
  return frames;
}

function makeProvider(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id: 'test-provider',
    name: 'Test Provider',
    models: [],
    boundBackendIds: [],
    ...overrides,
  };
}

describe('protocolTranslation: bidirectional request conversion across all 4 protocols', () => {
  const richCanonicalRequest: CanonicalRequest = {
    model: 'claude-sonnet-4-5',
    system: 'You are a meticulous coding assistant.',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Inspect this screenshot and read config.json.' },
          { type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=' },
          { type: 'image', mediaType: 'image/jpeg', url: 'https://example.com/diagram.jpg' },
        ],
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'thinking',
            thinking: 'Need to call read_file first.',
            signature: 'sig_anthropic_abc123',
          },
          {
            type: 'thinking',
            thinking: '',
            encryptedContent: 'enc_redacted_blob_999',
            redacted: true,
          },
          { type: 'text', text: 'Reading the file now.' },
          {
            type: 'tool_use',
            id: 'call_read_1',
            name: 'read_file',
            input: { path: 'config.json', encoding: 'utf8' },
          },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            toolUseId: 'call_read_1',
            content: '{"port":8080}',
          },
          { type: 'text', text: 'Summarize it.' },
        ],
      },
    ],
    tools: [
      {
        name: 'read_file',
        description: 'Reads a workspace file',
        inputSchema: {
          $schema: 'http://json-schema.org/draft-07/schema#',
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: 'string', format: 'uri' },
            encoding: { type: 'string' },
          },
          required: ['path'],
        },
      },
    ],
    toolChoice: { type: 'tool', name: 'read_file' },
    maxTokens: 2048,
    temperature: 0.2,
    topP: 0.9,
    stopSequences: ['DONE'],
    stream: true,
    thinking: { enabled: true, budgetTokens: 4096, effort: 'high' },
  };

  it('round-trips Canonical -> Anthropic -> Canonical preserving thinking signature, redacted_thinking, images, and tools', () => {
    const encoded = encodeRequest('anthropic', richCanonicalRequest);
    const decoded = decodeRequest('anthropic', encoded);

    expect(decoded.model).toBe('claude-sonnet-4-5');
    expect(decoded.system).toBe('You are a meticulous coding assistant.');
    expect(decoded.maxTokens).toBe(2048);
    expect(decoded.temperature).toBe(0.2);
    expect(decoded.topP).toBe(0.9);
    expect(decoded.stopSequences).toEqual(['DONE']);
    expect(decoded.stream).toBe(true);
    expect(decoded.toolChoice).toEqual({ type: 'tool', name: 'read_file' });
    expect(decoded.thinking).toEqual({ enabled: true, budgetTokens: 4096 });

    expect(decoded.messages[0]?.content).toEqual([
      { type: 'text', text: 'Inspect this screenshot and read config.json.' },
      { type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=' },
      { type: 'image', mediaType: 'image/*', url: 'https://example.com/diagram.jpg' },
    ]);
    expect(decoded.messages[1]?.content).toEqual([
      { type: 'thinking', thinking: 'Need to call read_file first.', signature: 'sig_anthropic_abc123' },
      { type: 'thinking', thinking: '', encryptedContent: 'enc_redacted_blob_999', redacted: true },
      { type: 'text', text: 'Reading the file now.' },
      { type: 'tool_use', id: 'call_read_1', name: 'read_file', input: { path: 'config.json', encoding: 'utf8' } },
    ]);
    expect(decoded.messages[2]?.content).toEqual([
      { type: 'tool_result', toolUseId: 'call_read_1', content: '{"port":8080}' },
      { type: 'text', text: 'Summarize it.' },
    ]);
  });

  it('converts Anthropic <-> OpenAI Chat preserving reasoning_content, reasoning_details signatures, images, and tools', () => {
    const anthropicReq = encodeRequest('anthropic', richCanonicalRequest);
    const fromAnthropic = decodeRequest('anthropic', anthropicReq);
    const openAiChatReq = encodeRequest('openai-chat', fromAnthropic);

    const msgs = openAiChatReq.messages as Array<Record<string, unknown>>;
    expect(msgs[0]).toEqual({ role: 'system', content: 'You are a meticulous coding assistant.' });
    expect(msgs[2]?.reasoning_content).toBe('Need to call read_file first.');
    expect(msgs[2]?.reasoning_details).toEqual([
      { type: 'reasoning.text', text: 'Need to call read_file first.', signature: 'sig_anthropic_abc123' },
      { type: 'reasoning.encrypted', data: 'enc_redacted_blob_999' },
    ]);
    expect(openAiChatReq.stream_options).toEqual({ include_usage: true });

    const roundTripped = decodeRequest('openai-chat', openAiChatReq);
    expect(roundTripped.system).toBe('You are a meticulous coding assistant.');
    expect(roundTripped.messages[1]?.content).toEqual([
      { type: 'thinking', thinking: 'Need to call read_file first.', signature: 'sig_anthropic_abc123' },
      { type: 'thinking', thinking: '', encryptedContent: 'enc_redacted_blob_999', redacted: true },
      { type: 'text', text: 'Reading the file now.' },
      { type: 'tool_use', id: 'call_read_1', name: 'read_file', input: { path: 'config.json', encoding: 'utf8' } },
    ]);
    expect(roundTripped.messages[2]?.content).toEqual([
      { type: 'tool_result', toolUseId: 'call_read_1', content: '{"port":8080}' },
      { type: 'text', text: 'Summarize it.' },
    ]);
    // OpenAI schema sanitizer strips $schema and format: "uri"
    expect(roundTripped.tools?.[0]?.inputSchema).not.toHaveProperty('$schema');
  });

  it('converts Anthropic <-> OpenAI Responses preserving reasoning summary and encrypted_content', () => {
    const responsesReq = encodeRequest('openai-responses', richCanonicalRequest);
    expect(responsesReq.instructions).toBe('You are a meticulous coding assistant.');
    expect(responsesReq.max_output_tokens).toBe(2048);
    expect(responsesReq.store).toBe(false);
    expect(responsesReq.reasoning).toEqual({ effort: 'high', summary: 'auto' });
    expect(responsesReq.include).toEqual(['reasoning.encrypted_content']);

    const inputItems = responsesReq.input as Array<Record<string, unknown>>;
    expect(inputItems).toContainEqual({
      type: 'reasoning',
      summary: [{ type: 'summary_text', text: 'Need to call read_file first.' }],
      encrypted_content: 'sig_anthropic_abc123',
    });
    expect(inputItems).toContainEqual({
      type: 'reasoning',
      summary: [],
      encrypted_content: 'enc_redacted_blob_999',
    });

    const decoded = decodeRequest('openai-responses', responsesReq);
    expect(decoded.system).toBe('You are a meticulous coding assistant.');
    expect(decoded.messages[1]?.content).toEqual([
      { type: 'thinking', thinking: 'Need to call read_file first.', encryptedContent: 'sig_anthropic_abc123' },
      { type: 'thinking', thinking: '', encryptedContent: 'enc_redacted_blob_999', redacted: true },
      { type: 'text', text: 'Reading the file now.' },
      { type: 'tool_use', id: 'call_read_1', name: 'read_file', input: { path: 'config.json', encoding: 'utf8' } },
    ]);

    // Re-encoding back to Anthropic restores signature + redacted_thinking cleanly
    const backToAnthropic = encodeRequest('anthropic', decoded);
    const assistantMsg = (backToAnthropic.messages as Array<Record<string, unknown>>)[1];
    expect(assistantMsg?.content).toEqual([
      { type: 'thinking', thinking: 'Need to call read_file first.', signature: 'sig_anthropic_abc123' },
      { type: 'redacted_thinking', data: 'enc_redacted_blob_999' },
      { type: 'text', text: 'Reading the file now.' },
      { type: 'tool_use', id: 'call_read_1', name: 'read_file', input: { path: 'config.json', encoding: 'utf8' } },
    ]);
  });

  it('converts across Gemini preserving thought, thoughtSignature, functionCall/functionResponse, images, and schema cleanup', () => {
    const geminiReq = encodeRequest('gemini', richCanonicalRequest);
    expect(geminiReq.systemInstruction).toEqual({
      parts: [{ text: 'You are a meticulous coding assistant.' }],
    });

    const contents = geminiReq.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    expect(contents[0]?.role).toBe('user');
    expect(contents[0]?.parts).toEqual([
      { text: 'Inspect this screenshot and read config.json.' },
      { inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } },
      { fileData: { mimeType: 'image/jpeg', fileUri: 'https://example.com/diagram.jpg' } },
    ]);
    expect(contents[1]?.role).toBe('model');
    expect(contents[1]?.parts[0]).toEqual({
      thought: true,
      text: 'Need to call read_file first.',
      thoughtSignature: 'sig_anthropic_abc123',
    });
    expect(contents[1]?.parts[1]).toEqual({
      thought: true,
      text: '',
      thoughtSignature: 'enc_redacted_blob_999',
    });
    expect(contents[2]?.parts[0]).toEqual({
      functionResponse: {
        id: 'call_read_1',
        name: 'read_file',
        response: { result: '{"port":8080}' },
      },
    });

    const geminiTools = geminiReq.tools as Array<{ functionDeclarations: Array<Record<string, unknown>> }>;
    const params = geminiTools[0]?.functionDeclarations[0]?.parameters as Record<string, unknown>;
    expect(params).not.toHaveProperty('$schema');
    expect(params).not.toHaveProperty('additionalProperties');

    const decoded = decodeRequest('gemini', geminiReq, { model: 'gemini-2.5-pro', stream: true });
    expect(decoded.model).toBe('gemini-2.5-pro');
    expect(decoded.stream).toBe(true);
    expect(decoded.toolChoice).toEqual({ type: 'tool', name: 'read_file' });
    expect(decoded.messages[1]?.content[0]).toEqual({
      type: 'thinking',
      thinking: 'Need to call read_file first.',
      signature: 'sig_anthropic_abc123',
    });
    expect(decoded.messages[2]?.content[0]).toEqual({
      type: 'tool_result',
      toolUseId: 'call_read_1',
      name: 'read_file',
      content: '{"port":8080}',
    });
  });

  it('preserves Gemini thoughtSignature attached directly onto a functionCall part without dropping it', () => {
    const geminiPayload = {
      contents: [
        { role: 'user', parts: [{ text: 'Check weather' }] },
        {
          role: 'model',
          parts: [
            {
              functionCall: { name: 'get_weather', args: { city: 'Paris' } },
              thoughtSignature: 'gem_fc_sig_777',
            },
          ],
        },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'get_weather',
                response: { error: 'timeout' },
              },
            },
          ],
        },
      ],
    };

    const canonical = decodeRequest('gemini', geminiPayload, { model: 'gemini-2.5-flash' });
    expect(canonical.messages[1]?.content).toEqual([
      { type: 'thinking', thinking: '', signature: 'gem_fc_sig_777' },
      { type: 'tool_use', id: 'call_get_weather_1', name: 'get_weather', input: { city: 'Paris' } },
    ]);
    expect(canonical.messages[2]?.content).toEqual([
      {
        type: 'tool_result',
        toolUseId: 'call_get_weather_1',
        name: 'get_weather',
        content: 'timeout',
        isError: true,
      },
    ]);
  });

  it('decodes plain DeepSeek reasoning_content from OpenAI Chat without requiring reasoning_details', () => {
    const deepseekReq = {
      model: 'deepseek-reasoner',
      messages: [
        { role: 'user', content: 'Solve 17 * 23' },
        { role: 'assistant', reasoning_content: '17 * 20 = 340, 17 * 3 = 51, sum = 391', content: '391' },
      ],
    };
    const canonical = decodeRequest('openai-chat', deepseekReq);
    expect(canonical.messages[1]?.content).toEqual([
      { type: 'thinking', thinking: '17 * 20 = 340, 17 * 3 = 51, sum = 391' },
      { type: 'text', text: '391' },
    ]);

    const reEncodedChat = encodeRequest('openai-chat', canonical);
    const assistantMsg = (reEncodedChat.messages as Array<Record<string, unknown>>)[1];
    expect(assistantMsg?.reasoning_content).toBe('17 * 20 = 340, 17 * 3 = 51, sum = 391');
    expect(assistantMsg?.reasoning_details).toBeUndefined();
  });
});

describe('protocolTranslation: non-streaming response conversion across all 4 protocols', () => {
  const canonicalResp: CanonicalResponse = {
    id: 'resp_001',
    model: 'model-x',
    content: [
      { type: 'thinking', thinking: 'Checking parameters.', signature: 'sig_resp_42' },
      { type: 'text', text: 'Calling tool now.' },
      { type: 'tool_use', id: 'toolu_1', name: 'search', input: { query: 'halo' } },
    ],
    stopReason: 'tool_use',
    usage: {
      inputTokens: 120,
      outputTokens: 45,
      cacheReadTokens: 30,
      reasoningTokens: 15,
    },
  };

  const protocols: readonly ProviderProtocol[] = ['anthropic', 'openai-chat', 'openai-responses', 'gemini'];

  for (const proto of protocols) {
    it(`round-trips CanonicalResponse through ${proto}`, () => {
      const encoded = encodeResponse(proto, canonicalResp);
      const decoded = decodeResponse(proto, encoded, { fallbackModel: 'model-x' });

      expect(decoded.id).toBe('resp_001');
      expect(decoded.model).toBe('model-x');
      expect(decoded.stopReason).toBe('tool_use');
      expect(decoded.usage.inputTokens).toBe(120);
      expect(decoded.usage.outputTokens).toBe(45);
      expect(decoded.usage.cacheReadTokens).toBe(30);

      const thinking = decoded.content.find((b) => b.type === 'thinking');
      expect(thinking).toBeDefined();
      expect(thinking?.type === 'thinking' ? thinking.thinking : '').toBe('Checking parameters.');
      expect(
        thinking?.type === 'thinking' ? (thinking.signature ?? thinking.encryptedContent) : undefined,
      ).toBe('sig_resp_42');

      const text = decoded.content.find((b) => b.type === 'text');
      expect(text).toEqual({ type: 'text', text: 'Calling tool now.' });

      const tool = decoded.content.find((b) => b.type === 'tool_use');
      expect(tool).toEqual({
        type: 'tool_use',
        id: 'toolu_1',
        name: 'search',
        input: { query: 'halo' },
      });
    });
  }

  it('preserves max_tokens stop reason across all 4 protocols', () => {
    const truncated: CanonicalResponse = {
      id: 'resp_max',
      model: 'model-max',
      content: [{ type: 'text', text: 'Truncated output...' }],
      stopReason: 'max_tokens',
      usage: { inputTokens: 10, outputTokens: 100 },
    };

    for (const proto of protocols) {
      const encoded = encodeResponse(proto, truncated);
      const decoded = decodeResponse(proto, encoded);
      expect(decoded.stopReason).toBe('max_tokens');
    }
  });
});

describe('protocolTranslation: streaming SSE translator with split chunks and all protocol pairs', () => {
  it('translates Anthropic SSE -> OpenAI Chat SSE across arbitrary tiny split chunks and CRLF boundaries', () => {
    const anthropicSse = [
      'event: message_start\r\ndata: {"type":"message_start","message":{"id":"msg_1","model":"claude-sonnet-4-5","usage":{"input_tokens":80,"output_tokens":0,"cache_read_input_tokens":20}}}\r\n\r\n',
      'event: content_block_start\r\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\r\n\r\n',
      'event: content_block_delta\r\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Step 1"}}\r\n\r\n',
      'event: content_block_delta\r\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_stream_1"}}\r\n\r\n',
      'event: content_block_stop\r\ndata: {"type":"content_block_stop","index":0}\r\n\r\n',
      'event: content_block_start\r\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\r\n\r\n',
      'event: content_block_delta\r\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Hello "}}\r\n\r\n',
      'event: content_block_delta\r\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"world!"}}\r\n\r\n',
      'event: content_block_stop\r\ndata: {"type":"content_block_stop","index":1}\r\n\r\n',
      'event: message_delta\r\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":12}}\r\n\r\n',
      'event: message_stop\r\ndata: {"type":"message_stop"}\r\n\r\n',
    ].join('');

    const translator = createStreamTranslator('anthropic', 'openai-chat');
    const emitted: string[] = [];
    for (const piece of splitIntoChunks(anthropicSse, 7)) {
      emitted.push(...translator.pushChunk(piece));
    }
    emitted.push(...translator.flush());

    expect(translator.sawTerminalEvent()).toBe(true);
    expect(translator.getAccumulatedText()).toBe('Hello world!');
    expect(translator.hasToolCalls()).toBe(false);
    expect(translator.getUsage()).toEqual({ inputTokens: 80, outputTokens: 12, cacheReadTokens: 20 });

    const outFrames = parseSseFrames(emitted.join(''));
    expect(outFrames[outFrames.length - 1]?.data).toBe('[DONE]');
    const payloads = outFrames
      .filter((f) => f.data !== '[DONE]')
      .map((f) => JSON.parse(f.data) as Record<string, unknown>);
    const deltas = payloads
      .map((p) => ((p.choices as Array<Record<string, unknown>>)?.[0]?.delta as Record<string, unknown>) ?? {})
      .filter(Boolean);
    expect(deltas.some((d) => d.reasoning_content === 'Step 1')).toBe(true);
    expect(
      deltas.some(
        (d) =>
          Array.isArray(d.reasoning_details) &&
          (d.reasoning_details[0] as Record<string, unknown>)?.signature === 'sig_stream_1',
      ),
    ).toBe(true);
    expect(deltas.map((d) => (typeof d.content === 'string' ? d.content : '')).join('')).toBe('Hello world!');
  });

  it('translates OpenAI Chat SSE -> Anthropic SSE with reasoning, text, and split tool call JSON deltas', () => {
    const chatSse = [
      'data: {"id":"chat_1","model":"deepseek-r1","choices":[{"index":0,"delta":{"role":"assistant","reasoning_content":"Thinking..."},"finish_reason":null}]}\n\n',
      'data: {"id":"chat_1","model":"deepseek-r1","choices":[{"index":0,"delta":{"content":"Let me check."},"finish_reason":null}]}\n\n',
      'data: {"id":"chat_1","model":"deepseek-r1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_a","type":"function","function":{"name":"read_file","arguments":"{\\"path\\":"}}]},"finish_reason":null}]}\n\n',
      'data: {"id":"chat_1","model":"deepseek-r1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"a.ts\\"}"}}]},"finish_reason":null}]}\n\n',
      'data: {"id":"chat_1","model":"deepseek-r1","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
      'data: {"id":"chat_1","model":"deepseek-r1","choices":[],"usage":{"prompt_tokens":50,"completion_tokens":30}}\n\n',
      'data: [DONE]\n\n',
    ].join('');

    const translator = createStreamTranslator('openai-chat', 'anthropic');
    const emitted: string[] = [];
    for (const piece of splitIntoChunks(chatSse, 11)) {
      emitted.push(...translator.pushChunk(piece));
    }
    emitted.push(...translator.flush());

    expect(translator.sawTerminalEvent()).toBe(true);
    expect(translator.hasToolCalls()).toBe(true);
    expect(translator.getAccumulatedText()).toBe('Let me check.');
    expect(translator.getUsage()).toEqual({ inputTokens: 50, outputTokens: 30 });

    const frames = parseSseFrames(emitted.join(''));
    expect(frames[0]?.event).toBe('message_start');
    expect(frames[frames.length - 1]?.event).toBe('message_stop');
    const parsedEvents = frames.map((f) => JSON.parse(f.data) as Record<string, unknown>);
    const inputJsonDeltas = parsedEvents
      .filter((e) => e.type === 'content_block_delta' && (e.delta as Record<string, unknown>)?.type === 'input_json_delta')
      .map((e) => (e.delta as Record<string, unknown>).partial_json as string)
      .join('');
    expect(JSON.parse(inputJsonDeltas)).toEqual({ path: 'a.ts' });

    const msgDelta = parsedEvents.find((e) => e.type === 'message_delta');
    expect((msgDelta?.delta as Record<string, unknown>)?.stop_reason).toBe('tool_use');
  });

  it('translates OpenAI Responses SSE <-> Anthropic SSE preserving encrypted_content and signature_delta', () => {
    const responsesSse = [
      'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_9","model":"gpt-5"}}\n\n',
      'event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","delta":"Deep plan"}\n\n',
      'event: response.output_item.done\ndata: {"type":"response.output_item.done","item":{"type":"reasoning","id":"rs_0","summary":[{"type":"summary_text","text":"Deep plan"}],"encrypted_content":"enc_resp_sig"}}\n\n',
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Answer 42"}\n\n',
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_9","model":"gpt-5","usage":{"input_tokens":100,"output_tokens":25,"output_tokens_details":{"reasoning_tokens":10}}}}\n\n',
    ].join('');

    const toAnthropic = createStreamTranslator('openai-responses', 'anthropic');
    const anthropicOut = [...toAnthropic.pushChunk(responsesSse), ...toAnthropic.flush()].join('');
    expect(toAnthropic.sawTerminalEvent()).toBe(true);
    expect(toAnthropic.getAccumulatedText()).toBe('Answer 42');
    expect(toAnthropic.getUsage()).toEqual({ inputTokens: 100, outputTokens: 25, reasoningTokens: 10 });

    const anthropicFrames = parseSseFrames(anthropicOut).map((f) => JSON.parse(f.data) as Record<string, unknown>);
    const sigDelta = anthropicFrames.find(
      (e) => e.type === 'content_block_delta' && (e.delta as Record<string, unknown>)?.type === 'signature_delta',
    );
    expect((sigDelta?.delta as Record<string, unknown>)?.signature).toBe('enc_resp_sig');

    // Now translate Anthropic SSE back to OpenAI Responses SSE
    const backToResponses = createStreamTranslator('anthropic', 'openai-responses');
    const responsesRoundTrip = [...backToResponses.pushChunk(anthropicOut), ...backToResponses.flush()].join('');
    const rtFrames = parseSseFrames(responsesRoundTrip);
    const completedFrame = rtFrames.find((f) => f.event === 'response.completed');
    expect(completedFrame).toBeDefined();
    const completedPayload = JSON.parse(completedFrame!.data) as {
      response: { output: Array<Record<string, unknown>> };
    };
    expect(completedPayload.response.output[0]).toMatchObject({
      type: 'reasoning',
      encrypted_content: 'enc_resp_sig',
    });
    expect(completedPayload.response.output[1]).toMatchObject({
      type: 'message',
      content: [{ type: 'output_text', text: 'Answer 42', annotations: [] }],
    });
  });

  it('translates Gemini SSE <-> Anthropic / OpenAI Chat / OpenAI Responses preserving thoughtSignature and tool calls', () => {
    const geminiSse = [
      'data: {"responseId":"gem_1","modelVersion":"gemini-2.5-pro","candidates":[{"index":0,"content":{"role":"model","parts":[{"thought":true,"text":"Plan steps","thoughtSignature":"gem_sig_xyz"}]}}]}\n\n',
      'data: {"responseId":"gem_1","modelVersion":"gemini-2.5-pro","candidates":[{"index":0,"content":{"role":"model","parts":[{"text":"Checking now"}]}}]}\n\n',
      'data: {"responseId":"gem_1","modelVersion":"gemini-2.5-pro","candidates":[{"index":0,"content":{"role":"model","parts":[{"functionCall":{"id":"call_g1","name":"lookup","args":{"k":"v"}}}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":40,"candidatesTokenCount":18,"thoughtsTokenCount":7}}\n\n',
    ].join('');

    // Gemini -> Anthropic
    const gemToAnth = createStreamTranslator('gemini', 'anthropic');
    const anthOut = [...gemToAnth.pushChunk(geminiSse), ...gemToAnth.flush()].join('');
    expect(gemToAnth.sawTerminalEvent()).toBe(true);
    expect(gemToAnth.hasToolCalls()).toBe(true);
    expect(gemToAnth.getAccumulatedText()).toBe('Checking now');
    expect(gemToAnth.getUsage()).toEqual({ inputTokens: 40, outputTokens: 18, reasoningTokens: 7 });
    expect(anthOut).toContain('"signature":"gem_sig_xyz"');
    expect(anthOut).toContain('"name":"lookup"');
    expect(anthOut).toContain('event: message_stop');

    // Anthropic -> Gemini (reconstructs complete Gemini functionCall from streamed JSON deltas)
    const anthToGem = createStreamTranslator('anthropic', 'gemini');
    const gemOut = [...anthToGem.pushChunk(anthOut), ...anthToGem.flush()].join('');
    const gemPayloads = parseSseFrames(gemOut).map((f) => JSON.parse(f.data) as Record<string, unknown>);
    const allParts = gemPayloads.flatMap(
      (p) =>
        ((p.candidates as Array<{ content?: { parts?: Array<Record<string, unknown>> } }>)?.[0]?.content?.parts ?? []),
    );
    expect(allParts.some((p) => p.thought === true && p.thoughtSignature === 'gem_sig_xyz')).toBe(true);
    expect(allParts.some((p) => (p.functionCall as Record<string, unknown>)?.name === 'lookup')).toBe(true);
    expect(gemPayloads[gemPayloads.length - 1]?.usageMetadata).toMatchObject({
      promptTokenCount: 40,
      candidatesTokenCount: 18,
    });

    // Gemini -> OpenAI Chat
    const gemToChat = createStreamTranslator('gemini', 'openai-chat');
    const chatOut = [...gemToChat.pushChunk(geminiSse), ...gemToChat.flush()].join('');
    expect(chatOut).toContain('"reasoning_content":"Plan steps"');
    expect(chatOut).toContain('data: [DONE]');

    // Gemini -> OpenAI Responses
    const gemToResp = createStreamTranslator('gemini', 'openai-responses');
    const respOut = [...gemToResp.pushChunk(geminiSse), ...gemToResp.flush()].join('');
    expect(respOut).toContain('event: response.completed');
    expect(respOut).toContain('"encrypted_content":"gem_sig_xyz"');
    expect(respOut).toContain('"name":"lookup"');

    // OpenAI Chat -> Gemini and OpenAI Responses -> Gemini
    const chatToGem = createStreamTranslator('openai-chat', 'gemini');
    const gemFromChat = [...chatToGem.pushChunk(chatOut), ...chatToGem.flush()].join('');
    expect(gemFromChat).toContain('"functionCall"');
    expect(chatToGem.sawTerminalEvent()).toBe(true);

    const respToGem = createStreamTranslator('openai-responses', 'gemini');
    const gemFromResp = [...respToGem.pushChunk(respOut), ...respToGem.flush()].join('');
    expect(gemFromResp).toContain('"thoughtSignature":"gem_sig_xyz"');
    expect(respToGem.sawTerminalEvent()).toBe(true);
  });

  it('detects premature mid-stream EOF accurately without fabricating a terminal event', () => {
    const truncatedAnthropicSse = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_cut","model":"claude-sonnet-4-5","usage":{"input_tokens":30,"output_tokens":0}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"hidden thought"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"The answer is "}}\n\n',
    ].join('');

    const translator = createStreamTranslator('anthropic', 'anthropic');
    translator.pushChunk(truncatedAnthropicSse);
    translator.flush();

    expect(translator.sawTerminalEvent()).toBe(false);
    expect(translator.hasToolCalls()).toBe(false);
    // Accumulated text must contain only assistant output text, excluding thinking text
    expect(translator.getAccumulatedText()).toBe('The answer is ');
    expect(translator.getUsage()).toEqual({ inputTokens: 30, outputTokens: 0 });
  });

  it('translates OpenAI Chat <-> OpenAI Responses SSE and handles interleaved parallel tool calls cleanly', () => {
    const parallelChatSse = [
      'data: {"id":"chat_p","model":"gpt-4o","choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"read","arguments":"{\\"a\\":"}}]},"finish_reason":null}]}\n\n',
      'data: {"id":"chat_p","model":"gpt-4o","choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"id":"call_2","type":"function","function":{"name":"stat","arguments":"{\\"b\\":"}}]},"finish_reason":null}]}\n\n',
      'data: {"id":"chat_p","model":"gpt-4o","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"1}"}}]},"finish_reason":null}]}\n\n',
      'data: {"id":"chat_p","model":"gpt-4o","choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"function":{"arguments":"2}"}}]},"finish_reason":null}]}\n\n',
      'data: {"id":"chat_p","model":"gpt-4o","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
    ].join('');

    // Test flush() finalizing when finish_reason arrived without [DONE]
    const chatToAnth = createStreamTranslator('openai-chat', 'anthropic');
    const anthEvents = [...chatToAnth.pushChunk(parallelChatSse), ...chatToAnth.flush()].join('');
    expect(chatToAnth.sawTerminalEvent()).toBe(true);
    expect(chatToAnth.hasToolCalls()).toBe(true);
    const parsedAnth = parseSseFrames(anthEvents).map((f) => JSON.parse(f.data) as Record<string, unknown>);
    const starts = parsedAnth.filter((e) => e.type === 'content_block_start');
    expect(starts).toHaveLength(2);
    expect((starts[0]?.content_block as Record<string, unknown>)?.name).toBe('read');
    expect((starts[1]?.content_block as Record<string, unknown>)?.name).toBe('stat');

    // OpenAI Chat -> OpenAI Responses -> OpenAI Chat
    const chatToResp = createStreamTranslator('openai-chat', 'openai-responses');
    const respSse = [...chatToResp.pushChunk(parallelChatSse), ...chatToResp.flush()].join('');
    expect(respSse).toContain('event: response.completed');
    expect(respSse).toContain('"name":"read"');
    expect(respSse).toContain('"name":"stat"');

    const respToChat = createStreamTranslator('openai-responses', 'openai-chat');
    const roundTrippedChat = [...respToChat.pushChunk(respSse), ...respToChat.flush()].join('');
    expect(respToChat.sawTerminalEvent()).toBe(true);
    expect(respToChat.hasToolCalls()).toBe(true);
    expect(roundTrippedChat).toContain('data: [DONE]');
  });
});

describe('protocolTranslation: translateRequestPayload & resolveUpstreamProtocol', () => {
  it('computes protocol-specific targetSubPath and overrides targetModel cleanly', () => {
    const rawAnthropic = Buffer.from(
      JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 512,
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }),
      'utf8',
    );

    const toGeminiStream = translateRequestPayload('anthropic', 'gemini', rawAnthropic, {
      targetModel: 'gemini-2.5-pro',
    });
    expect(toGeminiStream.targetSubPath).toBe('/models/gemini-2.5-pro:streamGenerateContent?alt=sse');
    expect(toGeminiStream.canonical.model).toBe('gemini-2.5-pro');

    const rawNonStream = Buffer.from(
      JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 512,
        stream: false,
        messages: [{ role: 'user', content: 'hi' }],
      }),
      'utf8',
    );
    const toGeminiUnary = translateRequestPayload('anthropic', 'gemini', rawNonStream, {
      targetModel: 'models/gemini-2.5-flash',
    });
    expect(toGeminiUnary.targetSubPath).toBe('/models/models%2Fgemini-2.5-flash:generateContent');

    const toChat = translateRequestPayload('anthropic', 'openai-chat', rawAnthropic);
    expect(toChat.targetSubPath).toBe('/chat/completions');

    const toResponses = translateRequestPayload('anthropic', 'openai-responses', rawAnthropic);
    expect(toResponses.targetSubPath).toBe('/responses');

    const toAnthropic = translateRequestPayload('openai-chat', 'anthropic', toChat.body);
    expect(toAnthropic.targetSubPath).toBe('/v1/messages');
  });

  it('resolves native passthrough when available and selects best upstream fallback when gateway is enabled', () => {
    const multiProvider = makeProvider({
      anthropicUrl: 'https://api.anthropic.com',
      openaiChatUrl: 'https://api.openai.com/v1',
      openaiResponsesUrl: 'https://api.openai.com/v1',
      geminiUrl: 'https://generativelanguage.googleapis.com/v1beta',
    });

    expect(resolveUpstreamProtocol(multiProvider, 'anthropic', false)).toEqual({
      protocol: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      converted: false,
    });
    expect(resolveUpstreamProtocol(multiProvider, 'gemini', true)).toEqual({
      protocol: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      converted: false,
    });

    const geminiOnly = makeProvider({
      geminiUrl: 'https://generativelanguage.googleapis.com/v1beta',
    });
    expect(resolveUpstreamProtocol(geminiOnly, 'anthropic', false)).toBeUndefined();
    expect(resolveUpstreamProtocol(geminiOnly, 'anthropic', true)).toEqual({
      protocol: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      converted: true,
    });

    const openAiDual = makeProvider({
      openaiChatUrl: 'https://api.openai.com/v1',
      openaiResponsesUrl: 'https://api.openai.com/v1',
    });
    expect(resolveUpstreamProtocol(openAiDual, 'anthropic', true, 'gpt-4o')).toEqual({
      protocol: 'openai-chat',
      baseUrl: 'https://api.openai.com/v1',
      converted: true,
    });
    expect(resolveUpstreamProtocol(openAiDual, 'anthropic', true, 'gpt-5-pro')).toEqual({
      protocol: 'openai-responses',
      baseUrl: 'https://api.openai.com/v1',
      converted: true,
    });

    const anthropicOnly = makeProvider({ anthropicUrl: 'https://api.anthropic.com' });
    expect(resolveUpstreamProtocol(anthropicOnly, 'gemini', true)).toEqual({
      protocol: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      converted: true,
    });

    const forcedConversion = makeProvider({
      anthropicUrl: 'https://example.com/anthropic',
      openaiChatUrl: 'https://example.com/v1',
      convertOpenaiToAnthropic: true,
    });
    expect(resolveUpstreamProtocol(forcedConversion, 'anthropic', true)).toEqual({
      protocol: 'openai-chat',
      baseUrl: 'https://example.com/v1',
      converted: true,
    });
  });
});

describe('streamContinuation: eligibility guards, prefill payloads, and SSE start stripping', () => {
  it('enforces strict continuation eligibility guards', () => {
    const validBase = {
      enabled: true,
      protocol: 'anthropic' as const,
      sawTerminalEvent: false,
      accumulatedText: 'Partial answer so far',
      hasToolCalls: false,
      attemptCount: 0,
    };

    expect(canAttemptStreamContinuation(validBase)).toBe(true);
    expect(canAttemptStreamContinuation({ ...validBase, attemptCount: 1 })).toBe(true);
    // Rejects when disabled
    expect(canAttemptStreamContinuation({ ...validBase, enabled: false })).toBe(false);
    // Rejects when terminal event already seen
    expect(canAttemptStreamContinuation({ ...validBase, sawTerminalEvent: true })).toBe(false);
    // Rejects when accumulated text is empty/whitespace
    expect(canAttemptStreamContinuation({ ...validBase, accumulatedText: '   \n\t ' })).toBe(false);
    // Rejects when tool calls are present (never guess partial tool JSON)
    expect(canAttemptStreamContinuation({ ...validBase, hasToolCalls: true })).toBe(false);
    // Rejects when maxAttempts reached (default 2)
    expect(canAttemptStreamContinuation({ ...validBase, attemptCount: 2 })).toBe(false);
    expect(canAttemptStreamContinuation({ ...validBase, attemptCount: 1, maxAttempts: 1 })).toBe(false);

    // Protocol & provider prefill support matrix
    expect(supportsAssistantPrefill('anthropic')).toBe(true);
    expect(supportsAssistantPrefill('openai-chat', 'https://api.deepseek.com/beta/chat/completions')).toBe(true);
    expect(supportsAssistantPrefill('openai-chat', 'https://api.kimi.com/coding/v1/chat/completions')).toBe(true);
    expect(supportsAssistantPrefill('openai-chat', 'https://api.moonshot.cn/v1/chat/completions')).toBe(true);
    expect(supportsAssistantPrefill('openai-chat', 'https://api.moonshot.ai/v1/chat/completions')).toBe(true);
    expect(supportsAssistantPrefill('openai-chat', 'https://api.openai.com/v1/chat/completions')).toBe(false);
    expect(supportsAssistantPrefill('openai-chat')).toBe(false);
    expect(supportsAssistantPrefill('openai-responses', 'https://api.openai.com/v1/responses')).toBe(false);
    expect(supportsAssistantPrefill('gemini', 'https://generativelanguage.googleapis.com/v1beta')).toBe(false);

    expect(
      canAttemptStreamContinuation({
        ...validBase,
        protocol: 'openai-chat',
        targetUrl: 'https://api.deepseek.com/beta/chat/completions',
      }),
    ).toBe(true);
    expect(
      canAttemptStreamContinuation({
        ...validBase,
        protocol: 'openai-chat',
        targetUrl: 'https://api.openai.com/v1/chat/completions',
      }),
    ).toBe(false);
  });

  it('builds Anthropic assistant prefill payloads (appending or merging trailing assistant message)', () => {
    const baseBody = Buffer.from(
      JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 1024,
        stream: true,
        messages: [{ role: 'user', content: 'Write a haiku.' }],
      }),
      'utf8',
    );
    const cont1 = buildContinuationRequestBody('anthropic', baseBody, 'Autumn moonlight—');
    expect(cont1).toBeDefined();
    const parsed1 = JSON.parse(cont1!.toString('utf8')) as { messages: Array<Record<string, unknown>> };
    expect(parsed1.messages).toEqual([
      { role: 'user', content: 'Write a haiku.' },
      { role: 'assistant', content: 'Autumn moonlight—' },
    ]);

    // Merging onto an existing trailing assistant string message
    const cont2 = buildContinuationRequestBody('anthropic', cont1!, '\na worm digs silently');
    const parsed2 = JSON.parse(cont2!.toString('utf8')) as { messages: Array<Record<string, unknown>> };
    expect(parsed2.messages).toEqual([
      { role: 'user', content: 'Write a haiku.' },
      { role: 'assistant', content: 'Autumn moonlight—\na worm digs silently' },
    ]);

    // Merging onto a trailing assistant content block array
    const blockBody = Buffer.from(
      JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 1024,
        messages: [
          { role: 'user', content: 'Start JSON' },
          { role: 'assistant', content: [{ type: 'text', text: '{"ok":' }] },
        ],
      }),
      'utf8',
    );
    const contBlock = buildContinuationRequestBody('anthropic', blockBody, ' true');
    const parsedBlock = JSON.parse(contBlock!.toString('utf8')) as { messages: Array<Record<string, unknown>> };
    expect(parsedBlock.messages[1]).toEqual({
      role: 'assistant',
      content: [{ type: 'text', text: '{"ok": true' }],
    });
  });

  it('builds OpenAI Chat prefix continuation payloads for DeepSeek / Kimi / Moonshot and rejects unsupported hosts', () => {
    const baseBody = Buffer.from(
      JSON.stringify({
        model: 'deepseek-chat',
        stream: true,
        messages: [{ role: 'user', content: 'Explain streams.' }],
      }),
      'utf8',
    );

    const deepseekCont = buildContinuationRequestBody(
      'openai-chat',
      baseBody,
      'Streams process data ',
      'https://api.deepseek.com/beta/chat/completions',
    );
    expect(deepseekCont).toBeDefined();
    const parsed = JSON.parse(deepseekCont!.toString('utf8')) as { messages: Array<Record<string, unknown>> };
    expect(parsed.messages).toEqual([
      { role: 'user', content: 'Explain streams.' },
      { role: 'assistant', content: 'Streams process data ', prefix: true },
    ]);

    // Rejects standard OpenAI host and unsupported protocols
    expect(
      buildContinuationRequestBody('openai-chat', baseBody, 'Streams ', 'https://api.openai.com/v1/chat/completions'),
    ).toBeUndefined();
    expect(buildContinuationRequestBody('gemini', baseBody, 'Streams ')).toBeUndefined();
    expect(buildContinuationRequestBody('anthropic', Buffer.from('not-json', 'utf8'), 'hi')).toBeUndefined();
  });

  it('strips duplicate SSE start events when stitching Anthropic and OpenAI Chat continuation streams', () => {
    const continuationAnthropicSse = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_cont","model":"claude-sonnet-4-5","content":[],"usage":{"input_tokens":50,"output_tokens":0}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"42."}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');

    const strippedAnth = stripDuplicateStreamStartEvents('anthropic', continuationAnthropicSse);
    const anthFrames = parseSseFrames(strippedAnth);
    expect(anthFrames.map((f) => f.event)).toEqual([
      'content_block_delta',
      'content_block_stop',
      'message_delta',
      'message_stop',
    ]);

    // Full end-to-end stitching with truncated first stream parses as one continuous Anthropic stream
    const part1 = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_orig","model":"claude-sonnet-4-5","usage":{"input_tokens":30,"output_tokens":0}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"The answer is "}}\n\n',
    ].join('');
    const stitched = part1 + strippedAnth;
    const verifyTranslator = createStreamTranslator('anthropic', 'anthropic');
    verifyTranslator.pushChunk(stitched);
    verifyTranslator.flush();
    expect(verifyTranslator.getAccumulatedText()).toBe('The answer is 42.');
    expect(verifyTranslator.sawTerminalEvent()).toBe(true);

    // OpenAI Chat: strips initial empty role chunk and removes duplicate role on combined role+content chunk
    const continuationChatSse = [
      'data: {"id":"c2","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}\n\n',
      'data: {"id":"c2","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"incrementally."},"finish_reason":null}]}\n\n',
      'data: {"id":"c2","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ].join('');

    const strippedChat = stripDuplicateStreamStartEvents('openai-chat', continuationChatSse);
    const chatFrames = parseSseFrames(strippedChat);
    expect(chatFrames).toHaveLength(3);
    const firstKept = JSON.parse(chatFrames[0]!.data) as { choices: Array<{ delta: Record<string, unknown> }> };
    expect(firstKept.choices[0]?.delta).toEqual({ content: 'incrementally.' });
    expect(chatFrames[2]?.data).toBe('[DONE]');
  });
});
