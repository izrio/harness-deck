import { describe, expect, it } from 'vitest';
import type { PrivacyMaskingConfig } from '@harness-deck/shared';
import {
  DEFAULT_PRIVACY_CATEGORY_ACTIONS,
  DEFAULT_PRIVACY_MASKING_CONFIG,
  PRIVACY_MASKING_CONFIG_KEY,
  PRIVACY_MASKING_SECRET_KEY,
  PrivacyMaskingEngine,
  PrivacyMaskingSession,
  StreamingMaskRestorer,
  generatePrivacyHmacKey,
  parsePrivacyMaskingConfig,
} from '../src/providers/privacyMasking.ts';

function makeConfig(overrides: Partial<PrivacyMaskingConfig> = {}): PrivacyMaskingConfig {
  return {
    ...DEFAULT_PRIVACY_MASKING_CONFIG,
    enabled: true,
    ...overrides,
  };
}

describe('privacyMasking config & key helpers', () => {
  it('exports expected storage keys and defaults', () => {
    expect(PRIVACY_MASKING_CONFIG_KEY).toBe('harnessDeck.privacyMasking');
    expect(PRIVACY_MASKING_SECRET_KEY).toBe('harnessDeck.privacyMasking.hmacKey');
    expect(DEFAULT_PRIVACY_MASKING_CONFIG).toEqual({
      enabled: false,
      maskSecrets: true,
      maskEmails: false,
      maskIps: false,
      customTerms: [],
      neverMask: [],
    });
  });

  it('sanitizes booleans, trims, dedupes, and caps customTerms / neverMask at 200 items', () => {
    const manyTerms = Array.from({ length: 250 }, (_, i) => `  term-${i}  `);
    const parsed = parsePrivacyMaskingConfig({
      enabled: true,
      maskSecrets: 'invalid',
      maskEmails: true,
      maskIps: 123,
      customTerms: ['  Acme  ', '', '   ', 42, 'Acme', 'Beta', ...manyTerms],
      neverMask: ['  allow1 ', 'allow1', null, ...manyTerms],
    });

    expect(parsed.enabled).toBe(true);
    expect(parsed.maskSecrets).toBe(true);
    expect(parsed.maskEmails).toBe(true);
    expect(parsed.maskIps).toBe(false);
    expect(parsed.customTerms.length).toBe(200);
    expect(parsed.customTerms[0]).toBe('Acme');
    expect(parsed.customTerms[1]).toBe('Beta');
    expect(parsed.neverMask.length).toBe(200);
    expect(parsed.neverMask[0]).toBe('allow1');
  });

  it('returns clean defaults for null or primitive inputs', () => {
    const expected = {
      ...DEFAULT_PRIVACY_MASKING_CONFIG,
      actions: DEFAULT_PRIVACY_CATEGORY_ACTIONS,
    };
    expect(parsePrivacyMaskingConfig(null)).toEqual(expected);
    expect(parsePrivacyMaskingConfig('bad')).toEqual(expected);
  });

  it('generates 32-byte (64-char hex) random HMAC keys', () => {
    const k1 = generatePrivacyHmacKey();
    const k2 = generatePrivacyHmacKey();
    expect(k1).toMatch(/^[0-9a-f]{64}$/u);
    expect(k2).toMatch(/^[0-9a-f]{64}$/u);
    expect(k1).not.toBe(k2);
  });
});

describe('PrivacyMaskingEngine', () => {
  it('produces deterministic placeholders across turns and restarts with same HMAC key', () => {
    const hmacKey = 'test-key-01';
    const secret = 'sk-proj-1234567890abcdef';
    const engine1 = new PrivacyMaskingEngine({ config: makeConfig(), hmacKey });
    const engine2 = new PrivacyMaskingSession({ config: makeConfig(), hmacKey });

    const r1 = engine1.maskText(`Use ${secret} now`);
    const r2 = engine2.maskText(`Again ${secret} here`);

    // 跨语言（TS / Rust）HMAC-SHA256 确定性对齐校验向量
    expect(r1.text).toBe('Use {{SECRET_9a09dc4228}} now');
    expect(r2.text).toBe('Again {{SECRET_9a09dc4228}} here');
    expect(r1.maskedCount).toBe(1);
    expect(engine1.restoreText(r1.text)).toBe(`Use ${secret} now`);

    // 幂等性：对已脱敏文本再次脱敏不会产生二次替换
    const secondPass = engine1.maskText(r1.text);
    expect(secondPass.text).toBe(r1.text);
    expect(secondPass.maskedCount).toBe(0);
  });

  it('does nothing when disabled', () => {
    const engine = new PrivacyMaskingEngine({
      config: makeConfig({ enabled: false }),
      hmacKey: 'k',
    });
    const text = 'sk-proj-1234567890abcdef alice@example.com 10.0.0.5';
    expect(engine.maskText(text)).toEqual({ text, maskedCount: 0 });
    const raw = Buffer.from(JSON.stringify({ messages: [{ role: 'user', content: text }] }));
    const jsonRes = engine.maskJsonPayload(raw);
    expect(jsonRes.body).toBe(raw);
    expect(jsonRes.maskedCount).toBe(0);
    expect(jsonRes.mappings.size).toBe(0);
  });

  it('detects all high-precision secret classes and restores exact originals', () => {
    const engine = new PrivacyMaskingEngine({
      config: makeConfig({ maskSecrets: true }),
      hmacKey: 'secret-detector-key',
    });

    const pemKey = [
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB7M',
      '-----END RSA PRIVATE KEY-----',
    ].join('\n');
    const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    const openaiKey = 'sk-ant-api03-abcdef1234567890XYZ';
    const githubTok = 'ghp_1234567890abcdefghij1234567890abcd';
    const awsKey = 'AKIAIOSFODNN7EXAMPLE';
    const googleKey = 'AIzaSyD-1234567890abcdefGHIJKLMN';
    const slackTok = 'xoxb-1234567890-abcdef123456';
    const bearerTok = 'opaque_bearer_token_987654';

    const input = [
      `PEM:\n${pemKey}`,
      `JWT: ${jwt}`,
      `OpenAI: ${openaiKey}`,
      `GitHub: ${githubTok}`,
      `AWS: ${awsKey}`,
      `Google: ${googleKey}`,
      `Slack: ${slackTok}`,
      `Auth: Bearer ${bearerTok}`,
      `KV1: password=mySuperSecret123`,
      `KV2: api_key="quoted_secret_val_99"`,
      `KV3: client_secret: topSecretValue42`,
      `Safe1: password = true`,
      `Safe2: api_key = process.env.API_KEY`,
      `Safe3: PWD=/home/izrio/project`,
    ].join('\n');

    const { text: masked, maskedCount } = engine.maskText(input);
    expect(maskedCount).toBe(11);
    expect(masked).not.toContain('MIIEowIBAAKCAQEA');
    expect(masked).not.toContain(jwt);
    expect(masked).not.toContain(openaiKey);
    expect(masked).not.toContain(githubTok);
    expect(masked).not.toContain(awsKey);
    expect(masked).not.toContain(googleKey);
    expect(masked).not.toContain(slackTok);
    expect(masked).not.toContain(bearerTok);
    expect(masked).not.toContain('mySuperSecret123');
    expect(masked).not.toContain('quoted_secret_val_99');
    expect(masked).not.toContain('topSecretValue42');

    // 前缀与非敏感代码语句必须保留
    expect(masked).toMatch(/Auth: Bearer \{\{SECRET_[0-9a-f]{10}\}\}/u);
    expect(masked).toMatch(/KV1: password=\{\{SECRET_[0-9a-f]{10}\}\}/u);
    expect(masked).toMatch(/KV2: api_key="\{\{SECRET_[0-9a-f]{10}\}\}"/u);
    expect(masked).toMatch(/KV3: client_secret: \{\{SECRET_[0-9a-f]{10}\}\}/u);
    expect(masked).toContain('Safe1: password = true');
    expect(masked).toContain('Safe2: api_key = process.env.API_KEY');
    expect(masked).toContain('Safe3: PWD=/home/izrio/project');

    expect(engine.restoreText(masked)).toBe(input);
  });

  it('masks emails, non-loopback IPv4 addresses, and longest-first case-sensitive custom terms', () => {
    const engine = new PrivacyMaskingEngine({
      config: makeConfig({
        maskSecrets: false,
        maskEmails: true,
        maskIps: true,
        customTerms: ['Acme', 'Acme Corp', '机密项目'],
      }),
      hmacKey: 'pii-key',
    });

    const input =
      'Mail alice.bob+1@corp.example.co.uk. Local 127.0.0.1 & 0.0.0.0 stay, prod 10.20.30.40:8080 & 192.168.1.99 masked. Acme Corp vs Acme vs acme and 机密项目.';
    const { text: masked, maskedCount } = engine.maskText(input);

    expect(maskedCount).toBe(6);
    expect(masked).not.toContain('alice.bob+1@corp.example.co.uk');
    expect(masked).toContain('127.0.0.1');
    expect(masked).toContain('0.0.0.0');
    expect(masked).not.toContain('10.20.30.40');
    expect(masked).toContain(':8080');
    expect(masked).not.toContain('192.168.1.99');
    // 最长匹配优先：Acme Corp 应作为单个占位符，而不是 `{{TERM_...}} Corp`
    expect(masked).not.toContain('Corp');
    // 大小写敏感：小写 `acme` 不被脱敏
    expect(masked).toContain(' vs acme ');
    expect(masked).not.toContain('机密项目');
    expect(masked).toMatch(/\{\{EMAIL_[0-9a-f]{10}\}\}\./u);
    expect(engine.restoreText(masked)).toBe(input);
  });

  it('respects neverMask case-insensitively and protects placeholders from customTerms', () => {
    const engine = new PrivacyMaskingEngine({
      config: makeConfig({
        maskSecrets: true,
        maskEmails: true,
        maskIps: true,
        customTerms: ['SECRET', 'ProjectX'],
        neverMask: ['ALICE@example.com', '10.0.0.1', 'sk-allowed-1234567890abcdef', 'projectx'],
      }),
      hmacKey: 'allowlist-key',
    });

    const input =
      'Keep alice@example.com, 10.0.0.1, sk-allowed-1234567890abcdef, ProjectX; mask sk-realkey-1234567890abcdef and bob@example.com.';
    const { text: masked, maskedCount } = engine.maskText(input);

    expect(maskedCount).toBe(2);
    expect(masked).toContain('alice@example.com');
    expect(masked).toContain('10.0.0.1');
    expect(masked).toContain('sk-allowed-1234567890abcdef');
    expect(masked).toContain('ProjectX');
    expect(masked).not.toContain('sk-realkey-1234567890abcdef');
    expect(masked).not.toContain('bob@example.com');
    // 自定义词 `SECRET` 不得破坏占位符内部的 `{{SECRET_...}}`
    expect(masked).toMatch(/\{\{SECRET_[0-9a-f]{10}\}\}/u);
    expect(engine.restoreText(masked)).toBe(input);
  });

  it('safely walks JSON request payloads without mutating structural keys and restores JSON responses', () => {
    const engine = new PrivacyMaskingEngine({
      config: makeConfig({
        maskSecrets: true,
        maskEmails: true,
        maskIps: true,
        customTerms: ['AcmeCorp'],
      }),
      hmacKey: 'json-key',
    });

    const payload = {
      model: 'sk-model-1234567890abcdef',
      role: 'user',
      type: 'message',
      id: 'sk-id-1234567890abcdef',
      stop_reason: 'AcmeCorp',
      system: 'Company AcmeCorp owner alice@acme.com',
      instructions: 'Connect to 10.9.8.7',
      prompt: 'Token AKIAIOSFODNN7EXAMPLE',
      messages: [
        {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'toolu_sk-1234567890abcdef',
              name: 'AcmeCorp_tool',
              input: { cmd: 'curl -H "Authorization: Bearer super_secret_tok_99"' },
            },
            {
              type: 'thinking',
              thinking: 'Key is sk-proj-9988776655443322',
              signature: 'sk-signature-1234567890abcdef',
            },
          ],
        },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_sk-1234567890abcdef',
              content: 'Result from 192.168.50.10',
            },
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: 'image/png',
                data: 'sk-base64-not-a-secret-1234567890',
              },
            },
          ],
        },
      ],
      input: [
        {
          type: 'function_call_output',
          call_id: 'call_sk-1234567890abcdef',
          output: 'Leaked ghp_1234567890abcdefghij1234567890abcd',
        },
      ],
      contents: [
        {
          role: 'user',
          parts: [
            { text: 'Slack xoxb-1234567890-abcdef123456' },
            { inlineData: { mimeType: 'image/jpeg', data: 'sk-inline-data-1234567890abcdef' } },
          ],
        },
      ],
    };

    const raw = Buffer.from(JSON.stringify(payload), 'utf8');
    const maskedRes = engine.maskJsonPayload(raw);
    expect(maskedRes.maskedCount).toBe(9);
    expect(maskedRes.mappings.size).toBe(9);

    const maskedObj = JSON.parse(maskedRes.body.toString('utf8')) as {
      model: string;
      role: string;
      type: string;
      id: string;
      stop_reason: string;
      messages: Array<{
        role: string;
        content: Array<{
          type: string;
          id?: string;
          name?: string;
          signature?: string;
          tool_use_id?: string;
          source?: { media_type?: string; data?: string };
        }>;
      }>;
      input: Array<{ call_id?: string }>;
      contents: Array<{ parts: Array<{ inlineData?: { data?: string } }> }>;
    };
    // 结构字段必须原样保留
    expect(maskedObj.model).toBe('sk-model-1234567890abcdef');
    expect(maskedObj.role).toBe('user');
    expect(maskedObj.type).toBe('message');
    expect(maskedObj.id).toBe('sk-id-1234567890abcdef');
    expect(maskedObj.stop_reason).toBe('AcmeCorp');
    expect(maskedObj.messages[0]?.content[0]?.id).toBe('toolu_sk-1234567890abcdef');
    expect(maskedObj.messages[0]?.content[0]?.name).toBe('AcmeCorp_tool');
    expect(maskedObj.messages[0]?.content[1]?.signature).toBe('sk-signature-1234567890abcdef');
    expect(maskedObj.messages[1]?.content[0]?.tool_use_id).toBe('toolu_sk-1234567890abcdef');
    expect(maskedObj.messages[1]?.content[1]?.source?.media_type).toBe('image/png');
    expect(maskedObj.messages[1]?.content[1]?.source?.data).toBe('sk-base64-not-a-secret-1234567890');
    expect(maskedObj.input[0]?.call_id).toBe('call_sk-1234567890abcdef');
    expect(maskedObj.contents[0]?.parts[1]?.inlineData?.data).toBe('sk-inline-data-1234567890abcdef');

    // 内容字段已被脱敏
    const bodyText = maskedRes.body.toString('utf8');
    expect(bodyText).not.toContain('alice@acme.com');
    expect(bodyText).not.toContain('10.9.8.7');
    expect(bodyText).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(bodyText).not.toContain('super_secret_tok_99');
    expect(bodyText).not.toContain('sk-proj-9988776655443322');
    expect(bodyText).not.toContain('192.168.50.10');
    expect(bodyText).not.toContain('ghp_1234567890abcdefghij1234567890abcd');
    expect(bodyText).not.toContain('xoxb-1234567890-abcdef123456');

    // 还原整个 JSON 响应体回到原始值
    const restoredBuf = engine.restoreJsonPayload(maskedRes.body, maskedRes.mappings);
    expect(JSON.parse(restoredBuf.toString('utf8'))).toEqual(payload);
  });

  it('enforces bounded LRU eviction at maxEntries', () => {
    const engine = new PrivacyMaskingEngine({
      config: makeConfig({ maskSecrets: true }),
      hmacKey: 'lru-key',
      maxEntries: 3,
    });

    const s1 = 'sk-lru-item-one-1111111111';
    const s2 = 'sk-lru-item-two-2222222222';
    const s3 = 'sk-lru-item-three-3333333333';
    const s4 = 'sk-lru-item-four-4444444444';

    const p1 = engine.maskText(s1).text;
    const p2 = engine.maskText(s2).text;
    const p3 = engine.maskText(s3).text;
    // 访问 p1 刷新其热度，使 p2 成为最旧条目
    expect(engine.restoreText(p1)).toBe(s1);
    const p4 = engine.maskText(s4).text;

    expect(engine.getMappingCount()).toBe(3);
    expect(engine.restoreText(p1)).toBe(s1);
    expect(engine.restoreText(p2)).toBe(p2); // p2 已被淘汰
    expect(engine.restoreText(p3)).toBe(s3);
    expect(engine.restoreText(p4)).toBe(s4);
  });
});

describe('StreamingMaskRestorer', () => {
  it('restores placeholders split across arbitrary chunk boundaries (including 1-char chunks)', () => {
    const engine = new PrivacyMaskingEngine({
      config: makeConfig({ maskSecrets: true, maskEmails: true }),
      hmacKey: 'stream-key',
    });
    const secret = 'sk-proj-streamsecret123456';
    const email = 'dev@halo.internal';
    const masked = engine.maskText(`Key=${secret}, Mail=${email}, Tail={{{${secret}}}}`).text;
    const mappings = engine.getMappings();

    // 1. 显式切在占位符中间（`{{SEC` + `RET_...}}`）
    const pSecret = engine.computePlaceholder('SECRET', secret);
    const restorerSplit = new StreamingMaskRestorer(mappings);
    const part1 = restorerSplit.push(`prefix ${pSecret.slice(0, 5)}`);
    expect(part1).toBe('prefix ');
    const part2 = restorerSplit.push(`${pSecret.slice(5)} suffix`);
    const part3 = restorerSplit.flush();
    expect(part1 + part2 + part3).toBe(`prefix ${secret} suffix`);

    // 2. 逐字符（1 char/chunk）流式推送完整文本
    const restorerChar = new StreamingMaskRestorer(mappings);
    let rebuilt = '';
    for (const ch of masked) {
      rebuilt += restorerChar.push(ch);
    }
    rebuilt += restorerChar.flush();
    expect(rebuilt).toBe(`Key=${secret}, Mail=${email}, Tail={{{${secret}}}}`);
  });

  it('flushes incomplete trailing placeholder prefixes cleanly without data loss', () => {
    const mappings = new Map([['{{SECRET_0123456789}}', 'real-val']]);
    const restorer = new StreamingMaskRestorer(mappings);

    const a = restorer.push('hello {{SEC');
    expect(a).toBe('hello ');
    const b = restorer.push('TION}} and {{EM');
    expect(b).toBe('{{SECTION}} and ');
    const c = restorer.flush();
    expect(c).toBe('{{EM');
  });

  it('does not re-buffer when restored original ends with braces', () => {
    const mappings = new Map([['{{SECRET_0123456789}}', 'val_ending_with_{{']]);
    const restorer = new StreamingMaskRestorer(mappings);
    const out1 = restorer.push('{{SECRET_0123456789}}');
    const out2 = restorer.push('SECRET_0123456789}}');
    const out3 = restorer.flush();
    expect(out1 + out2 + out3).toBe('val_ending_with_{{SECRET_0123456789}}');
  });

  it('escapes multi-line PEM private keys, quotes, and backslashes safely in jsonStringSafe SSE mode', () => {
    const pemKey = [
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEowIBAAKCAQEA "quoted" \\backslash\\',
      '-----END RSA PRIVATE KEY-----',
    ].join('\n');

    const engine = new PrivacyMaskingEngine({
      config: makeConfig({ maskSecrets: true }),
      hmacKey: 'sse-pem-key',
    });
    const placeholder = engine.maskText(pemKey).text;
    expect(placeholder).toMatch(/^\{\{SECRET_[0-9a-f]{10}\}\}$/u);

    const ssePayload = `data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Key:\\n${placeholder}"}}\n\n`;
    const restorer = new StreamingMaskRestorer(engine.getMappings(), { jsonStringSafe: true });

    // 按固定 7 字节窗口切分（必然把占位符撕裂在 chunk 边界上）
    let restoredSse = '';
    for (let i = 0; i < ssePayload.length; i += 7) {
      restoredSse += restorer.push(ssePayload.slice(i, i + 7));
    }
    restoredSse += restorer.flush();

    expect(restoredSse.startsWith('data: ')).toBe(true);
    const jsonLine = restoredSse.slice('data: '.length).trim();
    const parsedFrame = JSON.parse(jsonLine) as {
      type: string;
      delta: { type: string; text: string };
    };
    expect(parsedFrame.delta.text).toBe(`Key:\n${pemKey}`);
  });
});
