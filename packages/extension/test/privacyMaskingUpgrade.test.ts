import { describe, expect, it, vi } from 'vitest';
import type { PrivacyMaskingConfig } from '@harness-deck/shared';
import {
  DEFAULT_MAX_AUDIT_ENTRIES,
  DEFAULT_PRIVACY_MASKING_CONFIG,
  PrivacyAuditBuffer,
  PrivacyMaskingEngine,
  formatPrivacySafeHint,
  parsePrivacyMaskingConfig,
  resolvePrivacyCategoryActions,
} from '../src/providers/privacyMasking.ts';

function makeConfig(overrides: Partial<PrivacyMaskingConfig> = {}): PrivacyMaskingConfig {
  return {
    ...DEFAULT_PRIVACY_MASKING_CONFIG,
    enabled: true,
    ...overrides,
  };
}

describe('resolvePrivacyCategoryActions & parsePrivacyMaskingConfig upgrade', () => {
  it('derives category actions from legacy booleans when actions is omitted', () => {
    const legacy = resolvePrivacyCategoryActions({
      enabled: true,
      maskSecrets: true,
      maskEmails: false,
      maskIps: true,
      customTerms: [],
      neverMask: [],
    });
    expect(legacy).toEqual({
      secrets: 'mask',
      emails: 'off',
      ips: 'mask',
      custom: 'mask',
    });
  });

  it('validates explicit actions and falls back to legacy booleans for invalid entries', () => {
    const resolved = resolvePrivacyCategoryActions({
      enabled: true,
      maskSecrets: true,
      maskEmails: true,
      maskIps: false,
      actions: {
        secrets: 'block',
        emails: 'invalid' as never,
        ips: 'warn',
        custom: 'off',
      },
      customTerms: [],
      neverMask: [],
    });
    expect(resolved).toEqual({
      secrets: 'block',
      emails: 'mask',
      ips: 'warn',
      custom: 'off',
    });
  });

  it('always populates actions in parsePrivacyMaskingConfig and syncs legacy booleans when actions is provided', () => {
    const fromNull = parsePrivacyMaskingConfig(null);
    expect(fromNull.actions).toEqual({
      secrets: 'mask',
      emails: 'off',
      ips: 'off',
      custom: 'mask',
    });

    const fromActions = parsePrivacyMaskingConfig({
      enabled: true,
      maskSecrets: false,
      maskEmails: false,
      maskIps: true,
      actions: {
        secrets: 'block',
        emails: 'warn',
        ips: 'off',
        custom: 'mask',
      },
      customTerms: ['Acme'],
      neverMask: [],
    });

    expect(fromActions.actions).toEqual({
      secrets: 'block',
      emails: 'warn',
      ips: 'off',
      custom: 'mask',
    });
    expect(fromActions.maskSecrets).toBe(true);
    expect(fromActions.maskEmails).toBe(true);
    expect(fromActions.maskIps).toBe(false);
  });
});

describe('formatPrivacySafeHint', () => {
  it('never leaks full plaintext across short, long, PEM, email, IP, and custom values', () => {
    const samples: Array<readonly ['SECRET' | 'EMAIL' | 'IP' | 'TERM', string]> = [
      ['SECRET', 'ab12'],
      ['SECRET', 'secret'],
      ['SECRET', 'pw12345'],
      ['SECRET', 'sk-ant-api03-1234567890abcdef123'],
      [
        'SECRET',
        '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA0Z3VS5JJcds3xfn\n-----END RSA PRIVATE KEY-----',
      ],
      ['EMAIL', 'alice.smith@company.internal'],
      ['EMAIL', 'a@b.co'],
      ['IP', '10.20.30.40'],
      ['TERM', 'Acme'],
      ['TERM', 'ProjectHyperion2026'],
    ];

    for (const [kind, raw] of samples) {
      const hint = formatPrivacySafeHint(kind, raw);
      expect(hint).toContain('***');
      expect(hint).toContain(`(${raw.length} chars)`);
      expect(hint).not.toContain(raw);
    }

    expect(formatPrivacySafeHint('SECRET', 'abc123')).toBe('*** (6 chars)');
    expect(formatPrivacySafeHint('SECRET', 'sk-ant-api03-1234567890abcdef123')).toBe(
      'sk-a*** (32 chars)',
    );
    expect(
      formatPrivacySafeHint(
        'SECRET',
        '-----BEGIN PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END PRIVATE KEY-----',
      ),
    ).toMatch(/^PEM\*\*\* \(\d+ chars\)$/u);
  });
});

describe('PrivacyMaskingEngine action grading & evaluateJsonPayload', () => {
  it('applies per-category mask, warn, and off actions independently', () => {
    const engine = new PrivacyMaskingEngine({
      config: makeConfig({
        actions: {
          secrets: 'mask',
          emails: 'warn',
          ips: 'off',
          custom: 'off',
        },
        customTerms: ['SecretProject'],
      }),
      hmacKey: 'grading-key-1',
    });

    const secret = 'sk-proj-1234567890abcdef';
    const email = 'alice@corp.example.com';
    const ip = '10.20.30.40';
    const payload = {
      model: 'claude-sonnet-4-5',
      messages: [
        {
          role: 'user',
          content: `Key ${secret}, email ${email}, ip ${ip}, term SecretProject`,
        },
      ],
    };

    const raw = Buffer.from(JSON.stringify(payload), 'utf8');
    const result = engine.evaluateJsonPayload(raw);

    expect(result.blocked).toBe(false);
    expect(result.blockedCategories).toEqual([]);
    expect(result.maskedCount).toBe(1);
    expect(result.warnedCount).toBe(1);
    expect(result.categories).toEqual(['secrets', 'emails']);
    expect(result.mappings.size).toBe(1);

    const outStr = result.body.toString('utf8');
    expect(outStr).not.toContain(secret);
    expect(outStr).toContain(email); // warn keeps original intact
    expect(outStr).toContain(ip); // off skips
    expect(outStr).toContain('SecretProject'); // custom: 'off' skips

    // previewHints contain safe redacted hints, never plaintext
    expect(result.previewHints.length).toBe(2);
    for (const hint of result.previewHints) {
      expect(hint).not.toContain(secret);
      expect(hint).not.toContain(email);
    }

    // Restoring JSON payload returns exact original
    const restored = engine.restoreJsonPayload(result.body, result.mappings);
    expect(JSON.parse(restored.toString('utf8'))).toEqual(payload);
  });

  it('blocks requests with zero upstream mutation, zero session LRU pollution, and scans all blocking categories', () => {
    const engine = new PrivacyMaskingEngine({
      config: makeConfig({
        actions: {
          secrets: 'block',
          emails: 'block',
          ips: 'warn',
          custom: 'mask',
        },
        customTerms: ['ProjectApollo'],
      }),
      hmacKey: 'block-key-1',
    });

    const secret = 'sk-proj-9988776655443322';
    const email = 'security@acme.internal';
    const payload = {
      model: 'gpt-5',
      messages: [
        {
          role: 'user',
          content: `Authorization: Bearer ${secret} from ${email} on 10.9.8.7 for ProjectApollo`,
        },
      ],
    };

    const raw = Buffer.from(JSON.stringify(payload), 'utf8');
    const result = engine.evaluateJsonPayload(raw);

    expect(result.blocked).toBe(true);
    expect(result.blockedCategories).toEqual(['secrets', 'emails']);
    expect(result.categories).toEqual(['secrets', 'emails', 'ips', 'custom']);
    expect(result.warnedCount).toBe(1);
    // Zero upstream mutation & zero session pollution
    expect(result.body).toBe(raw);
    expect(result.maskedCount).toBe(0);
    expect(result.mappings.size).toBe(0);
    expect(engine.getMappingCount()).toBe(0);

    // Hints never contain raw secrets or raw email
    for (const hint of result.previewHints) {
      expect(hint).not.toContain(secret);
      expect(hint).not.toContain(email);
      expect(hint).not.toContain('ProjectApollo');
    }
  });

  it('does not double-count Bearer or KV secrets under warn/block and caps previewHints at 6', () => {
    const engine = new PrivacyMaskingEngine({
      config: makeConfig({
        actions: {
          secrets: 'warn',
          emails: 'warn',
          ips: 'off',
          custom: 'off',
        },
      }),
      hmacKey: 'dedupe-key',
    });

    const single = engine.previewText(
      'Authorization: Bearer sk-proj-1234567890abcdef and api_key="sk-proj-9999888877776666"',
    );
    expect(single.warnedCount).toBe(2);
    expect(single.matches).toHaveLength(2);

    const distinctEmails = [
      'alpha@corp.example.com',
      'bravo@corp.example.com',
      'charlie@corp.example.com',
      'delta@corp.example.com',
      'echo@corp.example.com',
      'foxtrot@corp.example.com',
      'golf@corp.example.com',
      'hotel@corp.example.com',
    ].join(' ');
    const raw = Buffer.from(
      JSON.stringify({ messages: [{ role: 'user', content: distinctEmails }] }),
      'utf8',
    );
    const evaluated = engine.evaluateJsonPayload(raw);
    expect(evaluated.warnedCount).toBe(8);
    expect(evaluated.previewHints).toHaveLength(6);
    for (const hint of evaluated.previewHints) {
      expect(hint).not.toContain('@corp');
    }
  });

  it('keeps protected JSON keys untouched even when secrets action is block', () => {
    const engine = new PrivacyMaskingEngine({
      config: makeConfig({
        actions: {
          secrets: 'block',
          emails: 'off',
          ips: 'off',
          custom: 'off',
        },
      }),
      hmacKey: 'protected-key',
    });

    const raw = Buffer.from(
      JSON.stringify({
        model: 'sk-model-1234567890abcdef',
        id: 'sk-id-1234567890abcdef',
        messages: [{ role: 'user', content: 'Hello world' }],
      }),
      'utf8',
    );

    const res = engine.evaluateJsonPayload(raw);
    expect(res.blocked).toBe(false);
    expect(res.categories).toEqual([]);
    expect(res.body).toBe(raw);
  });
});

describe('PrivacyMaskingEngine.previewText sandbox', () => {
  it('evaluates rules purely without mutating engine session LRU mappings, even when global enabled is false', () => {
    const engine = new PrivacyMaskingEngine({
      config: {
        ...DEFAULT_PRIVACY_MASKING_CONFIG,
        enabled: false,
        actions: {
          secrets: 'mask',
          emails: 'warn',
          ips: 'block',
          custom: 'mask',
        },
        customTerms: ['InternalCodename'],
      },
      hmacKey: 'sandbox-key',
    });

    const secret = 'sk-proj-1234567890abcdef';
    const input = `Key ${secret}, mail dev@example.com, host 192.168.10.20, codename InternalCodename`;

    const preview = engine.previewText(input);

    expect(engine.getMappingCount()).toBe(0);
    expect(engine.getMappings().size).toBe(0);

    const expectedSecretPlaceholder = engine.computePlaceholder('SECRET', secret);
    const expectedTermPlaceholder = engine.computePlaceholder('TERM', 'InternalCodename');

    expect(preview.outputText).toContain(expectedSecretPlaceholder);
    expect(preview.outputText).toContain(expectedTermPlaceholder);
    expect(preview.outputText).not.toContain(secret);
    expect(preview.outputText).not.toContain('InternalCodename');
    expect(preview.outputText).toContain('dev@example.com');
    expect(preview.outputText).toContain('192.168.10.20');

    expect(preview.maskedCount).toBe(2);
    expect(preview.warnedCount).toBe(1);
    expect(preview.blocked).toBe(true);
    expect(preview.blockedCategories).toEqual(['ips']);
    expect(preview.matches).toHaveLength(4);

    for (const match of preview.matches) {
      expect(match.hint).not.toContain(secret);
      expect(match.hint).not.toContain('dev@example.com');
      expect(match.hint).not.toContain('192.168.10.20');
      expect(match.hint).not.toContain('InternalCodename');
    }

    // When ignoreGlobalEnabled is explicitly false, respects disabled flag
    const disabledPreview = engine.previewText(input, { ignoreGlobalEnabled: false });
    expect(disabledPreview).toEqual({
      outputText: input,
      maskedCount: 0,
      warnedCount: 0,
      blocked: false,
      blockedCategories: [],
      matches: [],
    });
  });
});

describe('PrivacyAuditBuffer', () => {
  it('maintains bounded newest-first in-memory ring buffer with eviction and clear notifications', () => {
    const onChange = vi.fn();
    const buffer = new PrivacyAuditBuffer(3, onChange);

    expect(DEFAULT_MAX_AUDIT_ENTRIES).toBe(50);
    expect(buffer.list()).toEqual([]);

    // Clearing an empty buffer is a silent no-op
    buffer.clear();
    expect(onChange).toHaveBeenCalledTimes(0);

    const e1 = buffer.record({
      action: 'masked',
      categories: ['secrets', 'secrets'],
      matchCount: 2,
      previewHints: ['sk-a*** (32 chars)'],
      providerId: 'openrouter',
      timestamp: 1000,
    });
    const e2 = buffer.record({
      action: 'warned',
      categories: ['emails'],
      matchCount: 1,
      timestamp: 2000,
    });
    const e3 = buffer.record({
      action: 'blocked',
      categories: ['secrets', 'ips'],
      matchCount: 3,
      timestamp: 3000,
    });
    const e4 = buffer.record({
      action: 'masked',
      categories: ['custom'],
      matchCount: 1,
      previewHints: ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'h7'],
      timestamp: 4000,
    });

    expect(onChange).toHaveBeenCalledTimes(4);
    expect(e1.categories).toEqual(['secrets']);
    expect(e4.previewHints).toHaveLength(6);

    const listed = buffer.list();
    expect(listed.map((e) => e.id)).toEqual([e4.id, e3.id, e2.id]);
    expect(listed.map((e) => e.timestamp)).toEqual([4000, 3000, 2000]);

    // Mutating returned array does not affect internal state
    (listed as unknown[]).pop();
    expect(buffer.list()).toHaveLength(3);

    buffer.clear();
    expect(buffer.list()).toEqual([]);
    expect(onChange).toHaveBeenCalledTimes(5);
  });
});
