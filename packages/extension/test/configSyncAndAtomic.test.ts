import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  AccountConfig,
  McpServerConfig,
  ProviderConfig,
  RemoteFileEntry,
} from '@harness-deck/shared';
import type { RemoteListOutput, RemoteReadOutput, RemoteStorageAdapter } from '../src/storage/RemoteStorageClient.ts';
import {
  CONFIG_SYNC_BUNDLE_VERSION,
  CONFIG_SYNC_PASSPHRASE_SECRET_KEY,
  CONFIG_SYNC_STORAGE_KEY,
  DEFAULT_CONFIG_SYNC_CONFIG,
  DEFAULT_CONFIG_SYNC_FILE,
  decryptSyncBundle,
  encryptSyncBundle,
  mergeSyncPayloads,
  parseConfigSyncConfig,
  pullEncryptedConfigSync,
  pushEncryptedConfigSync,
  stripSecretsFromSyncPayload,
  type HaloSyncPayload,
} from '../src/storage/ConfigSyncService.ts';
import {
  surgicalUpdateJsonc,
  surgicalUpdateToml,
  writeFileAtomicWithBackup,
} from '../src/util/atomicConfig.ts';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'halo-atomic-sync-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function makeProvider(id: string, name: string, defaultModel = 'claude-sonnet-4'): ProviderConfig {
  return {
    id,
    name,
    anthropicUrl: `https://${id}.example.com`,
    models: [{ id: defaultModel, name: defaultModel }],
    defaultModel,
    boundBackendIds: ['claude'],
  };
}

function makeAccount(id: string, backendId: string, label: string): AccountConfig {
  return {
    id,
    backendId,
    label,
    createdAt: 1_700_000_000_000,
  };
}

function makeMcp(id: string, name: string): McpServerConfig {
  return {
    id,
    name,
    transport: 'stdio',
    command: 'npx',
    args: ['-y', `@mcp/${name}`],
    enabled: true,
    agents: ['claude'],
  };
}

class MemoryRemoteStorageAdapter implements RemoteStorageAdapter {
  private readonly files = new Map<string, { entry: RemoteFileEntry; bytes: Buffer; mimeType?: string }>();
  private seq = 0;

  async list(dirPath: string): Promise<RemoteListOutput> {
    const items = Array.from(this.files.values()).map((f) => f.entry);
    return {
      dirPath,
      breadcrumbs: [{ id: '', label: 'root' }],
      items,
    };
  }

  async read(entryId: string, _path: string): Promise<RemoteReadOutput> {
    const found = this.files.get(entryId);
    if (!found) {
      throw new Error(`Not found: ${entryId}`);
    }
    return {
      bytes: Buffer.from(found.bytes),
      ...(found.mimeType ? { mimeType: found.mimeType } : {}),
    };
  }

  async upload(dirPath: string, name: string, bytes: Buffer, mimeType?: string): Promise<void> {
    this.seq += 1;
    const id = `file-${this.seq}`;
    const normalizedPath = dirPath ? `${dirPath.replace(/\/+$/u, '')}/${name}` : name;
    this.files.set(id, {
      entry: {
        id,
        name,
        path: normalizedPath,
        kind: 'file',
        size: bytes.byteLength,
        modifiedAt: 1_700_000_000_000 + this.seq * 1_000,
        ...(mimeType ? { mimeType } : {}),
      },
      bytes: Buffer.from(bytes),
      ...(mimeType ? { mimeType } : {}),
    });
  }

  async delete(entryId: string): Promise<void> {
    this.files.delete(entryId);
  }

  async mkdir(): Promise<void> {
    // no-op
  }

  async test(): Promise<void> {
    // no-op
  }

  rawEntries(): readonly { entry: RemoteFileEntry; bytes: Buffer; mimeType?: string }[] {
    return Array.from(this.files.values());
  }
}

describe('writeFileAtomicWithBackup', () => {
  it('writes a new file atomically, creates .bak on overwrite, preserves mode, and cleans up .lock', async () => {
    const dir = await makeTempDir();
    const target = join(dir, 'nested', 'settings.json');

    const first = await writeFileAtomicWithBackup(target, '{"version": 1}\n', { mode: 0o600 });
    expect(first.backupPath).toBeUndefined();
    expect(await readFile(target, 'utf8')).toBe('{"version": 1}\n');

    if (process.platform !== 'win32') {
      const st = await stat(target);
      expect(st.mode & 0o777).toBe(0o600);
    }

    const second = await writeFileAtomicWithBackup(target, Buffer.from('{"version": 2}\n', 'utf8'));
    expect(second.backupPath).toBe(`${target}.bak`);
    expect(await readFile(target, 'utf8')).toBe('{"version": 2}\n');
    expect(await readFile(`${target}.bak`, 'utf8')).toBe('{"version": 1}\n');

    if (process.platform !== 'win32') {
      const st = await stat(target);
      expect(st.mode & 0o777).toBe(0o600);
    }

    const filesInDir = await readdir(join(dir, 'nested'));
    expect(filesInDir.sort()).toEqual(['settings.json', 'settings.json.bak']);
  });

  it('skips creating .bak when createBackup is false', async () => {
    const dir = await makeTempDir();
    const target = join(dir, 'config.toml');
    await writeFile(target, 'model = "old"\n', 'utf8');

    const result = await writeFileAtomicWithBackup(target, 'model = "new"\n', { createBackup: false });
    expect(result.backupPath).toBeUndefined();
    expect(await readFile(target, 'utf8')).toBe('model = "new"\n');

    const filesInDir = await readdir(dir);
    expect(filesInDir).toEqual(['config.toml']);
  });

  it('recovers from a stale .lock file and rejects an active fresh .lock file without deleting it', async () => {
    const dir = await makeTempDir();
    const target = join(dir, 'state.json');
    const lockPath = `${target}.lock`;
    await writeFile(target, '{"ok": false}\n', 'utf8');

    // Fresh lock held externally -> should fail cleanly and leave external lock intact
    await writeFile(lockPath, '{"pid": 99999}', 'utf8');
    await expect(
      writeFileAtomicWithBackup(target, '{"ok": true}\n', { lockStaleMs: 60_000 }),
    ).rejects.toThrow(/locked/iu);
    expect(await readFile(target, 'utf8')).toBe('{"ok": false}\n');
    expect(await readFile(lockPath, 'utf8')).toBe('{"pid": 99999}');

    // Backdate lock mtime to simulate stale lock -> should recover and remove lock after write
    const pastSec = Math.floor(Date.now() / 1000) - 120;
    await utimes(lockPath, pastSec, pastSec);

    const res = await writeFileAtomicWithBackup(target, '{"ok": true}\n', { lockStaleMs: 10_000 });
    expect(res.backupPath).toBe(`${target}.bak`);
    expect(await readFile(target, 'utf8')).toBe('{"ok": true}\n');
    const filesInDir = await readdir(dir);
    expect(filesInDir.sort()).toEqual(['state.json', 'state.json.bak']);
  });

  it('serializes concurrent in-process writes cleanly without lock errors or leftover temp files', async () => {
    const dir = await makeTempDir();
    const target = join(dir, 'concurrent.json');

    await Promise.all([
      writeFileAtomicWithBackup(target, '{"step": 1}\n'),
      writeFileAtomicWithBackup(target, '{"step": 2}\n'),
      writeFileAtomicWithBackup(target, '{"step": 3}\n'),
    ]);

    expect(await readFile(target, 'utf8')).toBe('{"step": 3}\n');
    const filesInDir = await readdir(dir);
    expect(filesInDir.sort()).toEqual(['concurrent.json', 'concurrent.json.bak']);
  });
});

describe('surgicalUpdateJsonc', () => {
  it('preserves line comments, block comments, indentation, key ordering, and strings with comment/brace markers', () => {
    const original = [
      '// Top-level header comment',
      '{',
      '    /* Multi-line',
      '       block comment */',
      '    "first": "keep // not a comment /* still string */ {braces: true}",',
      '    "env": {',
      '        // Base URL for Claude',
      '        "ANTHROPIC_BASE_URL": "https://old.example.com/v1", // inline url note',
      '        "KEEP_ME": "value with \\"quotes\\" and // slashes"',
      '    },',
      '    "tail": 42 // keep order at bottom',
      '}',
      '',
    ].join('\n');

    const updated = surgicalUpdateJsonc(original, {
      'env.ANTHROPIC_BASE_URL': 'http://127.0.0.1:8787',
      'env.ANTHROPIC_AUTH_TOKEN': 'sk-test-token',
      'nested.deep.enabled': true,
    });

    expect(updated).toContain('// Top-level header comment');
    expect(updated).toContain('/* Multi-line\n       block comment */');
    expect(updated).toContain('"first": "keep // not a comment /* still string */ {braces: true}"');
    expect(updated).toContain('// Base URL for Claude');
    expect(updated).toContain('"ANTHROPIC_BASE_URL": "http://127.0.0.1:8787", // inline url note');
    expect(updated).toContain('"KEEP_ME": "value with \\"quotes\\" and // slashes",');
    expect(updated).toContain('        "ANTHROPIC_AUTH_TOKEN": "sk-test-token"');
    expect(updated).toContain('"tail": 42, // keep order at bottom');
    expect(updated).toContain('    "nested": {\n        "deep": {\n            "enabled": true\n        }\n    }');

    // Verify original key order is strictly preserved
    expect(updated.indexOf('"first"')).toBeLessThan(updated.indexOf('"env"'));
    expect(updated.indexOf('"env"')).toBeLessThan(updated.indexOf('"tail"'));
    expect(updated.indexOf('"tail"')).toBeLessThan(updated.indexOf('"nested"'));
    expect(updated.indexOf('"ANTHROPIC_BASE_URL"')).toBeLessThan(updated.indexOf('"KEEP_ME"'));
    expect(updated.indexOf('"KEEP_ME"')).toBeLessThan(updated.indexOf('"ANTHROPIC_AUTH_TOKEN"'));
  });

  it('handles trailing commas without double commas and inserts multiple keys into a newly created nested object', () => {
    const original = [
      '{',
      '  "a": 1, // trailing comma style',
      '}',
      '',
    ].join('\n');

    const updated = surgicalUpdateJsonc(original, {
      'env.FOO': 'bar',
      'env.BAZ': 99,
    });

    expect(updated).not.toContain(',,');
    expect(updated).toContain('"a": 1, // trailing comma style');
    expect(updated).toContain('  "env": {\n    "FOO": "bar",\n    "BAZ": 99\n  }');
  });

  it('updates literal dotted top-level keys in place and supports empty/comment-only input', () => {
    const literalDotted = '{\n  "http.proxy": "http://old:8080"\n}\n';
    expect(surgicalUpdateJsonc(literalDotted, { 'http.proxy': 'http://127.0.0.1:7890' })).toBe(
      '{\n  "http.proxy": "http://127.0.0.1:7890"\n}\n',
    );

    const fromCommentOnly = surgicalUpdateJsonc('// created by halo\n', { 'env.TOKEN': 'abc' });
    expect(fromCommentOnly).toContain('// created by halo\n');
    expect(fromCommentOnly).toContain('"TOKEN": "abc"');
  });
});

describe('surgicalUpdateToml', () => {
  it('preserves # comments, inline comments, blank lines, strings with #, and section ordering', () => {
    const original = [
      '# Codex config',
      'model = "gpt-5" # active model',
      'note = "keep # hash inside string" # real inline comment',
      '',
      '[model_providers.magpie]',
      '# Local gateway section',
      'name = "Magpie"',
      'base_url = "http://127.0.0.1:8000/v1" # gateway endpoint',
      'requires_openai_auth = true',
      '',
      '[features]',
      'web_search = false',
      '',
    ].join('\n');

    const updated = surgicalUpdateToml(original, {
      model: 'gpt-5.4',
      reasoning_effort: 'high',
      'model_providers.magpie.base_url': 'http://127.0.0.1:8787/v1',
      'model_providers.magpie.requires_openai_auth': false,
      'model_providers.magpie.wire_api': 'responses',
      'telemetry.enabled': false,
      'telemetry.sample_rate': 0.25,
    });

    expect(updated).toContain('# Codex config');
    expect(updated).toContain('model = "gpt-5.4" # active model');
    expect(updated).toContain('note = "keep # hash inside string" # real inline comment');
    expect(updated).toContain('reasoning_effort = "high"');
    expect(updated).toContain('# Local gateway section');
    expect(updated).toContain('base_url = "http://127.0.0.1:8787/v1" # gateway endpoint');
    expect(updated).toContain('requires_openai_auth = false');
    expect(updated).toContain('wire_api = "responses"');
    expect(updated).toContain('[telemetry]\nenabled = false\nsample_rate = 0.25');

    // New top-level key must remain before the first [section]
    expect(updated.indexOf('reasoning_effort = "high"')).toBeLessThan(updated.indexOf('[model_providers.magpie]'));
    // Existing section order preserved; new section appended at bottom
    expect(updated.indexOf('[model_providers.magpie]')).toBeLessThan(updated.indexOf('[features]'));
    expect(updated.indexOf('[features]')).toBeLessThan(updated.indexOf('[telemetry]'));
  });

  it('ignores fake section headers inside multiline strings and handles single-quoted literal values with #', () => {
    const original = [
      "banner = '''",
      '[features]',
      "'''",
      "literal = 'abc # not a comment' # keep inline",
      '',
      '[features]',
      'enabled = false',
      '',
    ].join('\n');

    const updated = surgicalUpdateToml(original, {
      literal: 'updated',
      'features.enabled': true,
    });

    expect(updated).toContain("banner = '''\n[features]\n'''");
    expect(updated).toContain('literal = "updated" # keep inline');
    expect(updated).toContain('[features]\nenabled = true');
  });
});

describe('ConfigSyncService config parsing and zero-knowledge encryption', () => {
  it('exports expected storage keys and parses/sanitizes ConfigSyncConfig safely', () => {
    expect(CONFIG_SYNC_STORAGE_KEY).toBe('harnessDeck.configSync');
    expect(CONFIG_SYNC_PASSPHRASE_SECRET_KEY).toBe('harnessDeck.configSync.passphrase');
    expect(DEFAULT_CONFIG_SYNC_FILE).toBe('halo-sync-bundle.enc.json');
    expect(CONFIG_SYNC_BUNDLE_VERSION).toBe(1);

    expect(parseConfigSyncConfig(null)).toEqual(DEFAULT_CONFIG_SYNC_CONFIG);

    const parsed = parseConfigSyncConfig({
      enabled: true,
      storageId: '  storage-1  ',
      remoteFileName: '../../evil/my-backup.enc.json',
      includeSecrets: true,
      autoSyncIntervalMin: 30.4,
      hasPassphrase: true,
      lastSyncAt: 1_700_000_000_000,
      lastSyncAction: 'push',
      lastSyncOk: true,
      lastSyncMessage: 'ok',
    });

    expect(parsed).toEqual({
      enabled: true,
      storageId: 'storage-1',
      remoteFileName: 'my-backup.enc.json',
      includeSecrets: true,
      autoSyncIntervalMin: 30,
      hasPassphrase: true,
      lastSyncAt: 1_700_000_000_000,
      lastSyncAction: 'push',
      lastSyncOk: true,
      lastSyncMessage: 'ok',
    });

    expect(parseConfigSyncConfig({ remoteFileName: '..' }).remoteFileName).toBe(DEFAULT_CONFIG_SYNC_FILE);
  });

  it('encrypts and decrypts a full payload with secrets roundtrip without exposing plaintext', () => {
    const payload: HaloSyncPayload = {
      version: 1,
      exportedAt: 1_700_000_123_000,
      includesSecrets: true,
      providers: [makeProvider('p1', 'Primary')],
      providerSecrets: { p1: 'sk-super-secret-provider-key' },
      accounts: [makeAccount('a1', 'claude', 'Work')],
      accountSecrets: { a1: { apiKey: 'ak-secret', usageCookie: 'sid=xyz', slotRaw: '{"refresh":"tok"}' } },
      backendChannels: { claude: { mode: 'provider', providerId: 'p1' } },
      accountAutomation: {
        autoSwitchEnabled: true,
        autoSwitchThresholdPercent: 10,
        autoSwitchStrategy: 'highest-quota',
        cacheStickySession: true,
        autoRefreshIntervalMin: 15,
      },
      privacyMasking: {
        enabled: true,
        maskSecrets: true,
        maskEmails: true,
        maskIps: false,
        customTerms: ['AcmeCorp'],
        neverMask: ['localhost'],
      },
      privacyHmacKey: 'hmac-secret-key-hex',
      usageBudget: { dailyUsd: 10, monthlyUsd: 200 },
      mcpServers: [makeMcp('m1', 'context7')],
      streamContinuationEnabled: true,
      protocolGatewayEnabled: true,
    };

    const env1 = encryptSyncBundle(payload, 'correct-horse-battery-staple');
    const env2 = encryptSyncBundle(payload, 'correct-horse-battery-staple');

    expect(env1.format).toBe('halo-config-sync');
    expect(env1.version).toBe(1);
    expect(env1.kdf).toBe('scrypt');
    expect(env1.cipher).toBe('aes-256-gcm');
    expect(env1.includesSecrets).toBe(true);
    // Random salt and IV guarantee semantic security across encryptions
    expect(env1.salt).not.toBe(env2.salt);
    expect(env1.iv).not.toBe(env2.iv);
    expect(env1.ciphertext).not.toBe(env2.ciphertext);

    const serialized = JSON.stringify(env1);
    expect(serialized).not.toContain('sk-super-secret-provider-key');
    expect(serialized).not.toContain('hmac-secret-key-hex');
    expect(serialized).not.toContain('AcmeCorp');

    const decoded = decryptSyncBundle(serialized, 'correct-horse-battery-staple');
    expect(decoded).toEqual(payload);
  });

  it('strips secrets automatically when includesSecrets is false', () => {
    const payloadWithSecrets: HaloSyncPayload = {
      version: 1,
      exportedAt: 1_700_000_200_000,
      includesSecrets: false,
      providers: [makeProvider('p1', 'Primary')],
      providerSecrets: { p1: 'should-be-stripped' },
      accounts: [makeAccount('a1', 'claude', 'Work')],
      accountSecrets: { a1: { apiKey: 'should-be-stripped', slotRaw: 'secret-slot' } },
      privacyHmacKey: 'should-be-stripped-hmac',
    };

    const stripped = stripSecretsFromSyncPayload(payloadWithSecrets);
    expect(stripped.providerSecrets).toBeUndefined();
    expect(stripped.accountSecrets).toBeUndefined();
    expect(stripped.privacyHmacKey).toBeUndefined();

    const envelope = encryptSyncBundle(payloadWithSecrets, 'passphrase-123');
    expect(envelope.includesSecrets).toBe(false);

    const decoded = decryptSyncBundle(JSON.stringify(envelope), 'passphrase-123');
    expect(decoded.includesSecrets).toBe(false);
    expect(decoded.providers).toHaveLength(1);
    expect(decoded.providerSecrets).toBeUndefined();
    expect(decoded.accountSecrets).toBeUndefined();
    expect(decoded.privacyHmacKey).toBeUndefined();
  });

  it('rejects wrong passphrase, tampered ciphertext, tampered auth tag, and empty passphrase cleanly', () => {
    const payload: HaloSyncPayload = {
      version: 1,
      exportedAt: 1_700_000_300_000,
      includesSecrets: false,
      providers: [makeProvider('p1', 'Primary')],
    };

    expect(() => encryptSyncBundle(payload, '   ')).toThrow(/passphrase/iu);

    const envelope = encryptSyncBundle(payload, 'my-secret-passphrase');
    const serialized = JSON.stringify(envelope);

    // Wrong passphrase
    expect(() => decryptSyncBundle(serialized, 'wrong-passphrase')).toThrow(
      'Incorrect sync passphrase or corrupted backup',
    );

    // Tampered ciphertext (triggers sha256 check)
    const ctBuf = Buffer.from(envelope.ciphertext, 'base64');
    ctBuf[0] = (ctBuf[0]! ^ 0xff) & 0xff;
    const tamperedCiphertext = ctBuf.toString('base64');
    expect(() =>
      decryptSyncBundle(JSON.stringify({ ...envelope, ciphertext: tamperedCiphertext }), 'my-secret-passphrase'),
    ).toThrow('Incorrect sync passphrase or corrupted backup');

    // Tampered ciphertext with recomputed sha256 (triggers AES-256-GCM authTag verification)
    const recomputedSha = createHash('sha256').update(ctBuf).digest('hex');
    expect(() =>
      decryptSyncBundle(
        JSON.stringify({ ...envelope, ciphertext: tamperedCiphertext, sha256: recomputedSha }),
        'my-secret-passphrase',
      ),
    ).toThrow('Incorrect sync passphrase or corrupted backup');

    // Tampered authTag directly
    const tagBuf = Buffer.from(envelope.authTag, 'base64');
    tagBuf[0] = (tagBuf[0]! ^ 0x01) & 0xff;
    expect(() =>
      decryptSyncBundle(JSON.stringify({ ...envelope, authTag: tagBuf.toString('base64') }), 'my-secret-passphrase'),
    ).toThrow('Incorrect sync passphrase or corrupted backup');
  });
});

describe('mergeSyncPayloads and remote adapter push/pull', () => {
  const localPayload: HaloSyncPayload = {
    version: 1,
    exportedAt: 1_700_000_100_000,
    includesSecrets: true,
    providers: [makeProvider('local-only', 'Local Provider'), makeProvider('shared', 'Old Shared', 'old-model')],
    providerSecrets: { 'local-only': 'sk-local', shared: 'sk-old' },
    accounts: [makeAccount('acc-local', 'claude', 'Local Account'), makeAccount('acc-shared', 'codex', 'Old Label')],
    accountSecrets: {
      'acc-local': { apiKey: 'local-ak' },
      'acc-shared': { apiKey: 'old-ak', usageCookie: 'local-cookie' },
    },
    backendChannels: {
      claude: { mode: 'official', accountId: 'acc-local' },
      codex: { mode: 'official', accountId: 'acc-shared' },
    },
    mcpServers: [makeMcp('mcp-local', 'local-tool'), makeMcp('mcp-shared', 'old-shared-tool')],
    privacyMasking: {
      enabled: true,
      maskSecrets: true,
      maskEmails: false,
      maskIps: false,
      customTerms: ['LocalSecret'],
      neverMask: ['local.dev'],
    },
    usageBudget: { dailyUsd: 5 },
    protocolGatewayEnabled: false,
  };

  const remotePayload: HaloSyncPayload = {
    version: 1,
    exportedAt: 1_700_000_500_000,
    includesSecrets: true,
    providers: [makeProvider('shared', 'New Shared', 'new-model'), makeProvider('remote-only', 'Remote Provider')],
    providerSecrets: { shared: 'sk-new', 'remote-only': 'sk-remote' },
    accounts: [makeAccount('acc-shared', 'codex', 'Updated Label'), makeAccount('acc-remote', 'dsh', 'Remote Account')],
    accountSecrets: {
      'acc-shared': { apiKey: 'new-ak' },
      'acc-remote': { slotRaw: '{"token":"remote"}' },
    },
    backendChannels: {
      codex: { mode: 'provider', providerId: 'remote-only' },
      dsh: { mode: 'official', accountId: 'acc-remote' },
    },
    mcpServers: [makeMcp('mcp-shared', 'new-shared-tool'), makeMcp('mcp-remote', 'remote-tool')],
    privacyMasking: {
      enabled: true,
      maskSecrets: true,
      maskEmails: true,
      maskIps: true,
      customTerms: ['RemoteSecret', 'LocalSecret'],
      neverMask: ['remote.dev'],
    },
    streamContinuationEnabled: true,
  };

  it('merges by id without wiping local-only entries in merge strategy', () => {
    const merged = mergeSyncPayloads(localPayload, remotePayload, 'merge');

    expect(merged.exportedAt).toBe(1_700_000_500_000);
    expect(merged.providers?.map((p) => [p.id, p.name])).toEqual([
      ['local-only', 'Local Provider'],
      ['shared', 'New Shared'],
      ['remote-only', 'Remote Provider'],
    ]);
    expect(merged.providerSecrets).toEqual({
      'local-only': 'sk-local',
      shared: 'sk-new',
      'remote-only': 'sk-remote',
    });
    expect(merged.accounts?.map((a) => [a.id, a.label])).toEqual([
      ['acc-local', 'Local Account'],
      ['acc-shared', 'Updated Label'],
      ['acc-remote', 'Remote Account'],
    ]);
    // Local usageCookie on acc-shared is preserved while remote updates apiKey
    expect(merged.accountSecrets).toEqual({
      'acc-local': { apiKey: 'local-ak' },
      'acc-shared': { apiKey: 'new-ak', usageCookie: 'local-cookie' },
      'acc-remote': { slotRaw: '{"token":"remote"}' },
    });
    expect(merged.backendChannels).toEqual({
      claude: { mode: 'official', accountId: 'acc-local' },
      codex: { mode: 'provider', providerId: 'remote-only' },
      dsh: { mode: 'official', accountId: 'acc-remote' },
    });
    expect(merged.mcpServers?.map((m) => [m.id, m.name])).toEqual([
      ['mcp-local', 'local-tool'],
      ['mcp-shared', 'new-shared-tool'],
      ['mcp-remote', 'remote-tool'],
    ]);
    expect(merged.privacyMasking?.customTerms).toEqual(['LocalSecret', 'RemoteSecret']);
    expect(merged.privacyMasking?.neverMask).toEqual(['local.dev', 'remote.dev']);
    expect(merged.usageBudget).toEqual({ dailyUsd: 5 });
    expect(merged.streamContinuationEnabled).toBe(true);
    expect(merged.protocolGatewayEnabled).toBe(false);
  });

  it('replaces present sections with remote values in overwrite strategy', () => {
    const overwritten = mergeSyncPayloads(localPayload, remotePayload, 'overwrite');

    expect(overwritten.providers?.map((p) => p.id)).toEqual(['shared', 'remote-only']);
    expect(overwritten.providerSecrets).toEqual({ shared: 'sk-new', 'remote-only': 'sk-remote' });
    expect(overwritten.accounts?.map((a) => a.id)).toEqual(['acc-shared', 'acc-remote']);
    expect(overwritten.accountSecrets).toEqual({
      'acc-shared': { apiKey: 'new-ak' },
      'acc-remote': { slotRaw: '{"token":"remote"}' },
    });
    expect(overwritten.backendChannels).toEqual({
      codex: { mode: 'provider', providerId: 'remote-only' },
      dsh: { mode: 'official', accountId: 'acc-remote' },
    });
    expect(overwritten.mcpServers?.map((m) => m.id)).toEqual(['mcp-shared', 'mcp-remote']);
    // Sections absent from remote remain intact from local
    expect(overwritten.usageBudget).toEqual({ dailyUsd: 5 });
    expect(overwritten.protocolGatewayEnabled).toBe(false);
    expect(overwritten.streamContinuationEnabled).toBe(true);
  });

  it('pushes and pulls encrypted config bundles through RemoteStorageAdapter', async () => {
    const adapter = new MemoryRemoteStorageAdapter();

    await expect(pullEncryptedConfigSync(adapter, 'vault-pass')).rejects.toThrow(/not found/iu);

    const push1 = await pushEncryptedConfigSync(adapter, localPayload, 'vault-pass');
    expect(push1.fileName).toBe(DEFAULT_CONFIG_SYNC_FILE);
    expect(push1.bytes).toBeGreaterThan(0);
    expect(push1.syncedAt).toBeGreaterThan(0);

    const stored = adapter.rawEntries();
    expect(stored).toHaveLength(1);
    expect(stored[0]!.mimeType).toBe('application/json');
    expect(stored[0]!.bytes.toString('utf8')).not.toContain('sk-local');

    // Push a second newer revision (simulating Google Drive multi-version list) and verify pull picks latest
    await pushEncryptedConfigSync(adapter, remotePayload, 'vault-pass');
    const pulled = await pullEncryptedConfigSync(adapter, 'vault-pass');
    expect(pulled.syncedAt).toBeGreaterThan(0);
    expect(pulled.payload).toEqual(remotePayload);

    // Custom file name isolation
    await pushEncryptedConfigSync(adapter, localPayload, 'other-pass', { remoteFileName: 'team-sync.enc.json' });
    const pulledCustom = await pullEncryptedConfigSync(adapter, 'other-pass', {
      remoteFileName: 'team-sync.enc.json',
    });
    expect(pulledCustom.payload).toEqual(localPayload);
  });

  it('propagates deletions via tombstones in merge strategy while allowing newer recreations to win', () => {
    const localWithTs: HaloSyncPayload = {
      version: 1,
      exportedAt: 2_000,
      includesSecrets: true,
      providers: [makeProvider('p1', 'Keep'), makeProvider('p2', 'Stale'), makeProvider('p3', 'Recreated')],
      providerSecrets: { p1: 'sk-1', p2: 'sk-2', p3: 'sk-3-new' },
      providerPoolSecrets: { p1: { s1: 'pool-1', s2: 'pool-2' } },
      accounts: [makeAccount('a1', 'claude', 'Keep'), makeAccount('a2', 'codex', 'Deleted')],
      accountSecrets: {
        a1: { apiKey: 'ak-1', usageCookie: 'cookie-1' },
        a2: { apiKey: 'ak-2' },
      },
      backendChannels: {
        claude: { mode: 'provider', providerId: 'p1' },
        codex: { mode: 'official', accountId: 'a2' },
      },
      mcpServers: [makeMcp('m1', 'keep'), makeMcp('m2', 'deleted')],
      privacyMasking: {
        enabled: true,
        maskSecrets: true,
        maskEmails: false,
        maskIps: false,
        customTerms: ['KeepTerm', 'DeletedTerm'],
        neverMask: ['keep.dev', 'deleted.dev'],
      },
      usageBudget: { dailyUsd: 10, monthlyUsd: 50 },
      itemTimestamps: {
        providers: { p1: 1_000, p2: 1_000, p3: 3_000 },
        providerSecrets: { p1: 1_000, p2: 1_000, p3: 3_000 },
        providerPoolSecrets: { p1: { s1: 1_000, s2: 1_000 } },
        accounts: { a1: 1_000, a2: 1_000 },
        accountSecrets: { a1: { apiKey: 1_000, usageCookie: 1_000 }, a2: { apiKey: 1_000 } },
        backendChannels: { claude: 1_000, codex: 1_000 },
        mcpServers: { m1: 1_000, m2: 1_000 },
        privacyCustomTerms: { KeepTerm: 1_000, DeletedTerm: 1_000 },
        privacyNeverMask: { 'keep.dev': 1_000, 'deleted.dev': 1_000 },
        scalars: { usageBudget: 1_000 },
      },
    };

    const remoteWithTombstones: HaloSyncPayload = {
      version: 1,
      exportedAt: 2_500,
      includesSecrets: true,
      providers: [makeProvider('p1', 'Keep')],
      providerSecrets: { p1: 'sk-1' },
      providerPoolSecrets: { p1: { s1: 'pool-1' } },
      accounts: [makeAccount('a1', 'claude', 'Keep')],
      accountSecrets: { a1: { apiKey: 'ak-1' } },
      backendChannels: { claude: { mode: 'provider', providerId: 'p1' } },
      mcpServers: [makeMcp('m1', 'keep')],
      privacyMasking: {
        enabled: true,
        maskSecrets: true,
        maskEmails: false,
        maskIps: false,
        customTerms: ['KeepTerm'],
        neverMask: ['keep.dev'],
      },
      usageBudget: { monthlyUsd: 50 },
      itemTimestamps: {
        providers: { p1: 1_000 },
        providerSecrets: { p1: 1_000 },
        providerPoolSecrets: { p1: { s1: 1_000 } },
        accounts: { a1: 1_000 },
        accountSecrets: { a1: { apiKey: 1_000 } },
        backendChannels: { claude: 1_000 },
        mcpServers: { m1: 1_000 },
        privacyCustomTerms: { KeepTerm: 1_000 },
        privacyNeverMask: { 'keep.dev': 1_000 },
        scalars: { usageBudget: 2_000 },
      },
      tombstones: {
        providers: { p2: 2_000, p3: 2_000 },
        providerSecrets: { p2: 2_000, p3: 2_000 },
        providerPoolSecrets: { p1: { s2: 2_000 } },
        accounts: { a2: 2_000 },
        accountSecrets: { a1: { usageCookie: 2_000 }, a2: { apiKey: 2_000 } },
        backendChannels: { codex: 2_000 },
        mcpServers: { m2: 2_000 },
        privacyCustomTerms: { DeletedTerm: 2_000 },
        privacyNeverMask: { 'deleted.dev': 2_000 },
      },
    };

    const merged = mergeSyncPayloads(localWithTs, remoteWithTombstones, 'merge');
    expect(merged.providers?.map((p) => p.id)).toEqual(['p1', 'p3']);
    expect(merged.providerSecrets).toEqual({ p1: 'sk-1', p3: 'sk-3-new' });
    expect(merged.providerPoolSecrets).toEqual({ p1: { s1: 'pool-1' } });
    expect(merged.accounts?.map((a) => a.id)).toEqual(['a1']);
    expect(merged.accountSecrets).toEqual({ a1: { apiKey: 'ak-1' } });
    expect(merged.backendChannels).toEqual({ claude: { mode: 'provider', providerId: 'p1' } });
    expect(merged.mcpServers?.map((m) => m.id)).toEqual(['m1']);
    expect(merged.privacyMasking?.customTerms).toEqual(['KeepTerm']);
    expect(merged.privacyMasking?.neverMask).toEqual(['keep.dev']);
    expect(merged.usageBudget).toEqual({ monthlyUsd: 50 });
    // Stale tombstone for recreated p3 is cleared; active tombstone for p2 stays
    expect(merged.tombstones?.providers).toEqual({ p2: 2_000 });
    expect(merged.tombstones?.providerSecrets).toEqual({ p2: 2_000 });

    // Stripping secrets also strips secret tombstones and timestamps
    const stripped = stripSecretsFromSyncPayload(merged);
    expect(stripped.tombstones?.providerSecrets).toBeUndefined();
    expect(stripped.tombstones?.providerPoolSecrets).toBeUndefined();
    expect(stripped.tombstones?.accountSecrets).toBeUndefined();
    expect(stripped.tombstones?.providers).toEqual({ p2: 2_000 });
  });
});
