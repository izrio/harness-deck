import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AccountConfig,
  BackendChannelBinding,
  HostToWebview,
  PrivacyAuditEntry,
  ProviderConfig,
  RoutingGroupConfig,
  SceneProfilesState,
  WebviewToHost,
} from '@harness-deck/shared';
import { DEFAULT_ACCOUNT_AUTOMATION } from '../src/accounts/AccountAutomation.ts';
import { ScopedProviderModelRegistry, SessionChannelStore } from '../src/accounts/SessionIsolationStore.ts';
import { computeStreamJsonModelState } from '../src/backend/streamJsonHelpers.ts';
import { UNICAST_HOST_MESSAGE_TYPES } from '../src/host/ClientHub.ts';
import type { HostPlatform, KeyValueStore, SecretStore, SettingsStore } from '../src/host/HostPlatform.ts';
import { createAccountsMessageHandler } from '../src/host/modules/accountsHandlers.ts';
import { createGatewayGovernanceModule } from '../src/host/modules/gatewayGovernanceModule.ts';
import { createHostCommandExecutor } from '../src/host/modules/hostCommandsModule.ts';
import { createProvidersMessageHandler } from '../src/host/modules/providersHandlers.ts';
import { setLocale } from '../src/i18n.ts';
import { PrivacyMaskingEngine } from '../src/providers/privacyMasking.ts';
import { ProviderProxy } from '../src/providers/ProviderProxy.ts';
import { providerPoolSecretKey, providerSecretKey, upsertProviderSetting } from '../src/providers/ProviderStore.ts';
import type { UsageLedgerAppendInput } from '../src/providers/usageLedger.ts';
import { UnifiedTabsModel } from '../src/vm/UnifiedTabs.ts';
import { noWorkbench } from '../src/vm/workbench.ts';

interface CapturedUpstreamRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingMessage['headers'];
  readonly bodyText: string;
  readonly bodyJson?: Record<string, unknown>;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function startMockUpstream(
  handler: (req: CapturedUpstreamRequest, res: ServerResponse) => void | Promise<void>,
): Promise<{
  readonly origin: string;
  readonly requests: CapturedUpstreamRequest[];
  readonly close: () => Promise<void>;
}> {
  const requests: CapturedUpstreamRequest[] = [];
  const srv: Server = createServer(async (req, res) => {
    const bodyText = await readBody(req);
    let bodyJson: Record<string, unknown> | undefined;
    try {
      const parsed = JSON.parse(bodyText) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        bodyJson = parsed as Record<string, unknown>;
      }
    } catch {
      // non-json
    }
    const captured: CapturedUpstreamRequest = {
      method: req.method ?? 'POST',
      url: req.url ?? '/',
      headers: req.headers,
      bodyText,
      ...(bodyJson ? { bodyJson } : {}),
    };
    requests.push(captured);
    await handler(captured, res);
  });

  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = srv.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}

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

class MemorySettingsStore implements SettingsStore {
  private readonly map = new Map<string, unknown>();
  get<T>(key: string, defaultValue: T): T {
    return this.map.has(key) ? (this.map.get(key) as T) : defaultValue;
  }
  async update(key: string, value: unknown): Promise<void> {
    if (value === undefined) this.map.delete(key);
    else this.map.set(key, value);
  }
  getHttpProxy(): string | undefined {
    return undefined;
  }
  onDidChange(): () => void {
    return () => undefined;
  }
}

class MemorySecretStore implements SecretStore {
  readonly map = new Map<string, string>();
  async get(key: string): Promise<string | undefined> {
    return this.map.get(key);
  }
  async store(key: string, value: string): Promise<void> {
    this.map.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.map.delete(key);
  }
  onDidChange(): () => void {
    return () => undefined;
  }
}

function createMockPlatform(storageRoot: string): {
  readonly platform: HostPlatform;
  readonly globalState: MemoryKVStore;
  readonly secrets: MemorySecretStore;
  readonly settings: MemorySettingsStore;
  pickHandler: ReturnType<typeof vi.fn>;
} {
  const globalState = new MemoryKVStore();
  const workspaceState = new MemoryKVStore();
  const secrets = new MemorySecretStore();
  const settings = new MemorySettingsStore();
  const pickHandler = vi.fn();

  const platform: HostPlatform = {
    hostKind: 'vscode',
    extensionVersion: '0.1.0-test',
    storageRoot,
    globalState,
    workspaceState,
    settings,
    secrets,
    workbench: noWorkbench,
    envLanguage: () => 'en',
    isWorkspaceTrusted: () => true,
    onDidGrantWorkspaceTrust: () => () => undefined,
    isWindowFocused: () => true,
    workspaceFolders: () => [],
    postToWebview: () => undefined,
    isWebviewVisible: () => true,
    focusChatView: async () => undefined,
    openWorkbenchPanel: () => undefined,
    log: () => undefined,
    runtimeLog: () => undefined,
    showLogs: () => undefined,
    openHostSettings: () => undefined,
    onStatusUpdate: () => undefined,
    openExternal: async () => true,
    resolveExternalOrigin: async (origin) => origin,
    writeClipboard: async () => undefined,
    showMessage: async () => undefined,
    pickQuickItem: (items, opts) => pickHandler(items, opts),
    withCancellableProgress: async (_title, task) => task(() => undefined),
    pickOpenDialog: async () => [],
    openProjectWindow: async () => undefined,
    runInTerminal: async () => undefined,
  };

  return { platform, globalState, secrets, settings, pickHandler };
}

describe('P0 Gateway & Host End-to-End Integration', () => {
  const cleanups: (() => Promise<void>)[] = [];
  let tempDir = '';

  beforeEach(async () => {
    setLocale('en');
    tempDir = await mkdtemp(join(tmpdir(), 'halo-p0-integration-'));
  });

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
    await rm(tempDir, { recursive: true, force: true });
  });

  describe('P0-1: Named Routing Groups (group/<id>)', () => {
    it('routes via rotate/order/smart, honors cacheSticky per scope, fails over on 429, and records RoutingDecisionTrace', async () => {
      let nowMs = 1_700_000_000_000;
      let failAWith429 = false;
      let latencyA = 10;
      let latencyB = 80;

      const upstreamA = await startMockUpstream((req, res) => {
        nowMs += latencyA;
        if (failAWith429) {
          res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '30' });
          res.end(JSON.stringify({ error: { message: 'rate limited on A' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-a',
            object: 'chat.completion',
            model: req.bodyJson?.model ?? 'unknown',
            choices: [{ index: 0, message: { role: 'assistant', content: 'from-A' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 100, completion_tokens: 20 },
          }),
        );
      });
      cleanups.push(upstreamA.close);

      const upstreamB = await startMockUpstream((req, res) => {
        nowMs += latencyB;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-b',
            object: 'chat.completion',
            model: req.bodyJson?.model ?? 'unknown',
            choices: [{ index: 0, message: { role: 'assistant', content: 'from-B' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 100, completion_tokens: 20 },
          }),
        );
      });
      cleanups.push(upstreamB.close);

      const providers: ProviderConfig[] = [
        {
          id: 'prov-a',
          name: 'Provider A',
          openaiChatUrl: `${upstreamA.origin}/v1`,
          models: [{ id: 'model-a' }],
          defaultModel: 'model-a',
          boundBackendIds: [],
        },
        {
          id: 'prov-b',
          name: 'Provider B',
          openaiChatUrl: `${upstreamB.origin}/v1`,
          models: [{ id: 'model-b' }],
          defaultModel: 'model-b',
          boundBackendIds: [],
        },
      ];

      let groups: RoutingGroupConfig[] = [
        {
          id: 'coding-fast',
          name: 'Coding Fast',
          strategy: 'rotate',
          cacheSticky: false,
          members: [
            { id: 'm-a', providerId: 'prov-a', model: 'model-a' },
            { id: 'm-b', providerId: 'prov-b', model: 'model-b' },
          ],
        },
        {
          id: 'coding-sticky',
          name: 'Coding Sticky',
          strategy: 'rotate',
          cacheSticky: true,
          members: [
            { id: 'ms-a', providerId: 'prov-a', model: 'model-a' },
            { id: 'ms-b', providerId: 'prov-b', model: 'model-b' },
          ],
        },
        {
          id: 'coding-order',
          name: 'Coding Order',
          strategy: 'order',
          cacheSticky: false,
          members: [
            { id: 'mo-a', providerId: 'prov-a', model: 'model-a' },
            { id: 'mo-b', providerId: 'prov-b', model: 'model-b' },
          ],
        },
        {
          id: 'coding-smart',
          name: 'Coding Smart',
          strategy: 'smart',
          cacheSticky: false,
          members: [
            { id: 'sm-a', providerId: 'prov-a', model: 'model-a' },
            { id: 'sm-b', providerId: 'prov-b', model: 'model-b' },
          ],
        },
      ];

      const proxy = new ProviderProxy({
        getProvider: (id) => providers.find((p) => p.id === id),
        getApiKey: async (id) => `sk-key-${id}`,
        getRoutingGroup: (id) => groups.find((g) => g.id === id),
        getRoutingGroups: () => groups,
        now: () => nowMs,
      });
      await proxy.ensureStarted();
      cleanups.push(() => proxy.dispose());

      const sendChat = async (model: string, scope?: string) => {
        const endpoint = proxy.endpointFor('prov-a', 'openai-chat', scope);
        const res = await fetch(`${endpoint}/chat/completions`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${proxy.token}`,
          },
          body: JSON.stringify({
            model,
            messages: [{ role: 'user', content: 'hi' }],
          }),
        });
        expect(res.status).toBe(200);
        return (await res.json()) as { model: string; choices: [{ message: { content: string } }] };
      };

      // 1. Rotate strategy without cacheSticky alternates A -> B -> A and rewrites model to member.model
      const r1 = await sendChat('group/coding-fast');
      const r2 = await sendChat('group/coding-fast');
      const r3 = await sendChat('group/coding-fast');
      expect(r1.choices[0].message.content).toBe('from-A');
      expect(r1.model).toBe('model-a');
      expect(r2.choices[0].message.content).toBe('from-B');
      expect(r2.model).toBe('model-b');
      expect(r3.choices[0].message.content).toBe('from-A');

      // 2. cacheSticky pins subsequent requests in the same scope to the sticky member
      const s1 = await sendChat('group/coding-sticky', 'claude::sess-42');
      const s2 = await sendChat('group/coding-sticky', 'claude::sess-42');
      expect(s1.choices[0].message.content).toBe('from-A');
      expect(s2.choices[0].message.content).toBe('from-A');
      const latestStickyDecision = proxy.getRecentRoutingDecisions()[0]!;
      expect(latestStickyDecision.groupId).toBe('coding-sticky');
      expect(latestStickyDecision.cacheStickyHit).toBe(true);
      expect(latestStickyDecision.backendId).toBe('claude');

      // 3. Order strategy fails over from A (429) to B and records fallbackUsed: true
      failAWith429 = true;
      const fo = await sendChat('group/coding-order', 'codex::sess-99');
      expect(fo.choices[0].message.content).toBe('from-B');
      expect(fo.model).toBe('model-b');
      const latestFailoverDecision = proxy.getRecentRoutingDecisions()[0]!;
      expect(latestFailoverDecision.groupId).toBe('coding-order');
      expect(latestFailoverDecision.selectedProviderId).toBe('prov-b');
      expect(latestFailoverDecision.fallbackUsed).toBe(true);
      expect(latestFailoverDecision.status).toBe(200);

      // 4. Smart strategy after clearing cooldown prefers lower-latency member
      failAWith429 = false;
      proxy.resetCooldown();
      latencyA = 200;
      latencyB = 15;
      // Warm up both members: first request explores A (200ms), now A's EWMA is 200ms (< 1000ms baseline),
      // so let's also warm B by making A slower than 1000ms on first probe
      latencyA = 1_500;
      const sm1 = await sendChat('group/coding-smart');
      expect(sm1.choices[0].message.content).toBe('from-A'); // 1500ms EWMA > 1000ms baseline
      const sm2 = await sendChat('group/coding-smart');
      expect(sm2.choices[0].message.content).toBe('from-B'); // 15ms EWMA < 1500ms
      const sm3 = await sendChat('group/coding-smart');
      expect(sm3.choices[0].message.content).toBe('from-B'); // stays on faster B

      // 5. Dry-run testRoutingGroup & views
      const dryRun = proxy.testRoutingGroup('coding-smart');
      expect(dryRun.ok).toBe(true);
      expect(dryRun.decision?.selectedProviderId).toBe('prov-b');
      const views = proxy.getRoutingGroupViews();
      expect(views.find((v) => v.id === 'coding-smart')?.virtualModelId).toBe('group/coding-smart');
      expect(views.find((v) => v.id === 'coding-smart')?.lastDecision?.selectedProviderId).toBe('prov-b');

      // Ensure groups variable used
      expect(groups.length).toBe(4);
    });
  });

  describe('P0-3: Multi-Key Pool Rotation, Model Mapping, and Custom priceRate', () => {
    it('rotates keys on 429 before failing over to backup provider, applies wildcard modelMapping, and scales costUsd by priceRate', async () => {
      const seenPrimaryAuthHeaders: string[] = [];
      const seenBackupAuthHeaders: string[] = [];
      let failKey1 = true;
      let failKey2 = false;

      const primaryUpstream = await startMockUpstream((req, res) => {
        const auth = String(req.headers.authorization ?? '');
        seenPrimaryAuthHeaders.push(auth);
        if (failKey1 && auth === 'Bearer sk-slot-1') {
          res.writeHead(429, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'slot 1 rate limited' } }));
          return;
        }
        if (failKey2 && auth === 'Bearer sk-slot-2') {
          res.writeHead(429, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'slot 2 rate limited' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-primary',
            object: 'chat.completion',
            model: req.bodyJson?.model ?? 'unknown',
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok-primary' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1_000_000, completion_tokens: 0 },
          }),
        );
      });
      cleanups.push(primaryUpstream.close);

      const backupUpstream = await startMockUpstream((req, res) => {
        seenBackupAuthHeaders.push(String(req.headers.authorization ?? ''));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-backup',
            object: 'chat.completion',
            model: req.bodyJson?.model ?? 'unknown',
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok-backup' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1_000_000, completion_tokens: 0 },
          }),
        );
      });
      cleanups.push(backupUpstream.close);

      const providers: ProviderConfig[] = [
        {
          id: 'primary',
          name: 'Primary Pool',
          openaiChatUrl: `${primaryUpstream.origin}/v1`,
          fallbackProviderIds: ['backup'],
          keyRotation: 'order',
          keyPool: [
            { id: 'k1', label: 'Key 1' },
            { id: 'k2', label: 'Key 2' },
          ],
          priceRate: 0.5,
          modelMapping: [
            { pattern: 'claude-opus-*', target: 'anthropic/claude-opus-4.6' },
            { pattern: 'claude-sonnet-*', target: 'claude-sonnet-4' },
          ],
          models: [{ id: 'anthropic/claude-opus-4.6' }, { id: 'claude-sonnet-4' }],
          defaultModel: 'claude-sonnet-4',
          boundBackendIds: [],
        },
        {
          id: 'backup',
          name: 'Backup Provider',
          openaiChatUrl: `${backupUpstream.origin}/v1`,
          priceRate: 1,
          models: [{ id: 'claude-sonnet-4' }],
          defaultModel: 'claude-sonnet-4',
          boundBackendIds: [],
        },
      ];

      const usageRecords: UsageLedgerAppendInput[] = [];

      const proxy = new ProviderProxy({
        getProvider: (id) => providers.find((p) => p.id === id),
        getApiKey: async (id) => (id === 'backup' ? 'sk-backup-only' : undefined),
        getApiKeysForProvider: async (id) =>
          id === 'primary'
            ? [
                { id: 'k1', apiKey: 'sk-slot-1' },
                { id: 'k2', apiKey: 'sk-slot-2' },
              ]
            : [],
        onUsageRecorded: (entry) => usageRecords.push(entry),
      });
      await proxy.ensureStarted();
      cleanups.push(() => proxy.dispose());

      // 1. Key 1 gets 429 -> rotates to Key 2 on primary WITHOUT hitting backup; wildcard modelMapping rewrites claude-opus-*
      const res1 = await fetch(`${proxy.endpointFor('primary', 'openai-chat')}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${proxy.token}`,
        },
        body: JSON.stringify({
          model: 'claude-opus-4-20250514',
          messages: [{ role: 'user', content: 'hello' }],
        }),
      });
      expect(res1.status).toBe(200);
      const json1 = (await res1.json()) as { model: string; choices: [{ message: { content: string } }] };
      expect(json1.choices[0].message.content).toBe('ok-primary');
      expect(json1.model).toBe('anthropic/claude-opus-4.6');
      expect(seenPrimaryAuthHeaders).toEqual(['Bearer sk-slot-1', 'Bearer sk-slot-2']);
      expect(seenBackupAuthHeaders).toHaveLength(0);
      expect(proxy.getKeySlotCooldown('primary', 'k1')).toBeDefined();
      expect(proxy.getKeySlotCooldown('primary', 'k2')).toBeUndefined();

      // Verify priceRate: 0.5 halved claude-opus-4 input cost ($15/1M -> $7.50)
      expect(usageRecords).toHaveLength(1);
      expect(usageRecords[0]!.costUsd).toBe(7.5);

      // 2. Now Key 2 also gets 429 -> fails over to backup provider (priceRate: 1 -> $3.00 for claude-sonnet-4)
      failKey2 = true;
      const res2 = await fetch(`${proxy.endpointFor('primary', 'openai-chat')}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${proxy.token}`,
        },
        body: JSON.stringify({
          model: 'claude-sonnet-4',
          messages: [{ role: 'user', content: 'hello again' }],
        }),
      });
      expect(res2.status).toBe(200);
      const json2 = (await res2.json()) as { choices: [{ message: { content: string } }] };
      expect(json2.choices[0].message.content).toBe('ok-backup');
      expect(seenBackupAuthHeaders).toEqual(['Bearer sk-backup-only']);
      expect(usageRecords).toHaveLength(2);
      expect(usageRecords[1]!.costUsd).toBe(3);

      // 3. resetCooldown clears both provider cooldown and key slot cooldowns
      expect(proxy.getCooldowns().some((c) => c.providerId === 'primary')).toBe(true);
      expect(proxy.getKeySlotCooldown('primary', 'k2')).toBeDefined();
      proxy.resetCooldown('primary');
      expect(proxy.getCooldowns().some((c) => c.providerId === 'primary')).toBe(false);
      expect(proxy.getKeySlotCooldown('primary', 'k1')).toBeUndefined();
      expect(proxy.getKeySlotCooldown('primary', 'k2')).toBeUndefined();
    });
  });

  describe('P0-4: Privacy Action Grading (block / warn / mask) & Audit Stream', () => {
    it('blocks requests on block action with HTTP 503 without hitting upstream, warns on warn action, and masks+restores on mask action with zero plaintext in audit', async () => {
      const upstream = await startMockUpstream((req, res) => {
        const messages = (req.bodyJson?.messages as { content?: string }[] | undefined) ?? [];
        const userText = messages[0]?.content ?? '';
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-priv',
            object: 'chat.completion',
            model: 'gpt-4.1',
            choices: [{ index: 0, message: { role: 'assistant', content: `Echo: ${userText}` }, finish_reason: 'stop' }],
          }),
        );
      });
      cleanups.push(upstream.close);

      const provider: ProviderConfig = {
        id: 'prov-priv',
        name: 'Privacy Provider',
        openaiChatUrl: `${upstream.origin}/v1`,
        models: [{ id: 'gpt-4.1' }],
        defaultModel: 'gpt-4.1',
        boundBackendIds: [],
      };

      const audits: Omit<PrivacyAuditEntry, 'id' | 'timestamp'>[] = [];
      let currentMasker = new PrivacyMaskingEngine({
        config: {
          enabled: true,
          maskSecrets: true,
          maskEmails: true,
          maskIps: false,
          actions: {
            secrets: 'block',
            emails: 'warn',
            ips: 'off',
            custom: 'mask',
          },
          customTerms: ['TopSecretProject'],
          neverMask: [],
        },
        hmacKey: 'a'.repeat(64),
      });

      const proxy = new ProviderProxy({
        getProvider: (id) => (id === provider.id ? provider : undefined),
        getApiKey: async () => 'sk-upstream-auth',
        getPrivacyMasker: () => currentMasker,
        onPrivacyAudit: (entry) => audits.push(entry),
      });
      await proxy.ensureStarted();
      cleanups.push(() => proxy.dispose());

      const rawSecret = 'sk-supersecret1234567890abcdef';
      const rawEmail = 'alice.secret@example.com';

      // 1. Block action -> HTTP 503, NEVER hits upstream, emits blocked audit with zero plaintext secret
      const blockedRes = await fetch(`${proxy.endpointFor(provider.id, 'openai-chat', 'claude::s1')}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${proxy.token}`,
        },
        body: JSON.stringify({
          model: 'gpt-4.1',
          messages: [{ role: 'user', content: `Use key ${rawSecret}` }],
        }),
      });
      expect(blockedRes.status).toBe(503);
      expect(upstream.requests).toHaveLength(0);
      expect(audits).toHaveLength(1);
      expect(audits[0]!.action).toBe('blocked');
      expect(audits[0]!.categories).toContain('secrets');
      expect(JSON.stringify(audits[0])).not.toContain(rawSecret);
      expect(JSON.stringify(proxy.getLogs())).not.toContain(rawSecret);

      // 2. Warn action -> passes through to upstream, emits warned audit with zero plaintext email
      const warnedRes = await fetch(`${proxy.endpointFor(provider.id, 'openai-chat', 'claude::s1')}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${proxy.token}`,
        },
        body: JSON.stringify({
          model: 'gpt-4.1',
          messages: [{ role: 'user', content: `Contact ${rawEmail}` }],
        }),
      });
      expect(warnedRes.status).toBe(200);
      expect(upstream.requests).toHaveLength(1);
      expect(upstream.requests[0]!.bodyText).toContain(rawEmail);
      expect(audits).toHaveLength(2);
      expect(audits[1]!.action).toBe('warned');
      expect(audits[1]!.categories).toContain('emails');
      expect(JSON.stringify(audits[1])).not.toContain(rawEmail);

      // 3. Mask action -> masks secret before upstream, restores in response, emits masked audit with zero plaintext
      currentMasker = new PrivacyMaskingEngine({
        config: {
          enabled: true,
          maskSecrets: true,
          maskEmails: false,
          maskIps: false,
          actions: {
            secrets: 'mask',
            emails: 'off',
            ips: 'off',
            custom: 'mask',
          },
          customTerms: [],
          neverMask: [],
        },
        hmacKey: 'a'.repeat(64),
      });

      const maskedRes = await fetch(`${proxy.endpointFor(provider.id, 'openai-chat', 'claude::s1')}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${proxy.token}`,
        },
        body: JSON.stringify({
          model: 'gpt-4.1',
          messages: [{ role: 'user', content: `Token is ${rawSecret}` }],
        }),
      });
      expect(maskedRes.status).toBe(200);
      expect(upstream.requests).toHaveLength(2);
      expect(upstream.requests[1]!.bodyText).not.toContain(rawSecret);
      expect(upstream.requests[1]!.bodyText).toMatch(/\{\{SECRET_[0-9a-f]{10}\}\}/u);
      const maskedJson = (await maskedRes.json()) as { choices: [{ message: { content: string } }] };
      expect(maskedJson.choices[0].message.content).toBe(`Echo: Token is ${rawSecret}`);
      expect(audits).toHaveLength(3);
      expect(audits[2]!.action).toBe('masked');
      expect(audits[2]!.categories).toContain('secrets');
      expect(JSON.stringify(audits[2])).not.toContain(rawSecret);
    });

    it('handles previewPrivacyMasking, clearPrivacyAudit, and setPrivacyMaskingEnabled in gatewayGovernanceModule', async () => {
      const { platform } = createMockPlatform(tempDir);
      const posted: HostToWebview[] = [];
      const pushProviders = vi.fn();
      const governance = createGatewayGovernanceModule({
        platform,
        storageRoot: tempDir,
        post: (msg) => posted.push(msg),
        log: () => undefined,
        resetProviderCooldown: () => undefined,
        resolveRemoteStorageAdapter: async () => undefined,
        readProviders: () => [],
        readAccounts: () => [],
        readBackendChannels: () => ({}),
        getAccountAutomation: () => ({ ...DEFAULT_ACCOUNT_AUTOMATION }),
        readMcpServers: () => [],
        readProtocolGatewayEnabled: () => false,
        applySyncedPayload: async () => undefined,
        readRecentProjects: () => [],
        readProjectConfigs: () => ({}),
        readRegistryProjectPaths: () => [],
        relocateHaloProjectRefs: async () => undefined,
        pushProviders,
        pushAccounts: () => undefined,
        pushProjects: () => undefined,
      });
      cleanups.push(async () => governance.dispose());
      await governance.hydrateOnBoot();

      // Preview works even while global privacy masking is disabled and does not persist config
      expect(governance.getPrivacyMaskingConfig().enabled).toBe(false);
      expect(
        governance.handleMessage({
          type: 'previewPrivacyMasking',
          payload: {
            requestId: 501,
            text: 'my key sk-preview1234567890abcdef and mail test@example.com',
            config: {
              enabled: false,
              maskSecrets: true,
              maskEmails: true,
              maskIps: false,
              actions: { secrets: 'block', emails: 'mask', ips: 'off', custom: 'mask' },
              customTerms: [],
              neverMask: [],
            },
          },
        }),
      ).toBe(true);
      await governance.flush();

      const previewMsg = posted.find(
        (m): m is Extract<HostToWebview, { type: 'privacyMaskingPreviewed' }> =>
          m.type === 'privacyMaskingPreviewed' && m.payload.requestId === 501,
      );
      expect(previewMsg).toBeDefined();
      expect(previewMsg!.payload.result.blocked).toBe(true);
      expect(previewMsg!.payload.result.blockedCategories).toEqual(['secrets']);
      expect(previewMsg!.payload.result.maskedCount).toBe(1);
      expect(governance.getPrivacyMaskingConfig().enabled).toBe(false);

      // Record & clear audit
      governance.recordPrivacyAudit({
        action: 'blocked',
        categories: ['secrets'],
        matchCount: 1,
        previewHints: ['sk-p*** (27 chars)'],
      });
      expect(governance.getPrivacyAudit()).toHaveLength(1);
      expect(governance.handleMessage({ type: 'clearPrivacyAudit', payload: {} })).toBe(true);
      expect(governance.getPrivacyAudit()).toHaveLength(0);

      // Toggle privacy masking via setPrivacyMaskingEnabled (used by Scene Profiles)
      await governance.setPrivacyMaskingEnabled(true);
      expect(governance.getPrivacyMaskingConfig().enabled).toBe(true);
      expect(governance.getPrivacyMasker()).toBeDefined();
      await governance.setPrivacyMaskingEnabled(false);
      expect(governance.getPrivacyMaskingConfig().enabled).toBe(false);
      expect(governance.getPrivacyMasker()).toBeUndefined();
    });
  });

  describe('P0-2 & Host Handlers: Scene Profiles, Multi-Key Pool Secrets, Routing Groups & Command Palette', () => {
    it('wires providersHandlers, accountsHandlers, and switchSceneProfile command cleanly', async () => {
      const { platform, secrets, pickHandler } = createMockPlatform(tempDir);
      const posted: HostToWebview[] = [];

      let providers: ProviderConfig[] = [];
      let routingGroups: RoutingGroupConfig[] = [];
      let sceneProfiles: SceneProfilesState = { items: [] };
      let accounts: AccountConfig[] = [];
      const hiddenSystemAccounts = new Set<string>();
      let backendChannels: Record<string, BackendChannelBinding> = {};
      let protocolGatewayEnabled = false;
      let privacyEnabled = false;

      const apiKeyCache = new Map<string, string>();
      const providerHasKey = new Set<string>();
      const providerPoolHasKey = new Map<string, Set<string>>();
      const providerPoolKeyCache = new Map<string, Map<string, string>>();
      const scopedProviderModels = new ScopedProviderModelRegistry();
      const sessionChannels = new SessionChannelStore({
        load: () => undefined,
        save: () => undefined,
      });

      const proxy = new ProviderProxy({
        getProvider: (id) => providers.find((p) => p.id === id),
        getApiKey: async (id) => apiKeyCache.get(id),
        getRoutingGroup: (id) => routingGroups.find((g) => g.id === id),
        getRoutingGroups: () => routingGroups,
      });
      cleanups.push(() => proxy.dispose());

      const writeSetting = async (_section: string | undefined, key: string, value: unknown) => {
        if (key === 'providers') providers = Array.isArray(value) ? (value as ProviderConfig[]) : [];
        if (key === 'accounts') accounts = Array.isArray(value) ? (value as AccountConfig[]) : [];
        if (key === 'protocolGateway') protocolGatewayEnabled = value === true;
        if (key === 'backendChannels') {
          backendChannels = (value && typeof value === 'object' ? value : {}) as Record<string, BackendChannelBinding>;
        }
      };

      const pushProviders = vi.fn();
      const pushAccounts = vi.fn();
      const pushBackends = vi.fn();
      const syncManagedBackendsForChannelChange = vi.fn();

      const handleProviders = createProvidersMessageHandler({
        platform,
        post: (msg) => posted.push(msg),
        log: () => undefined,
        readProviders: () => providers,
        readRoutingGroups: () => routingGroups,
        saveRoutingGroups: async (next) => {
          routingGroups = [...next];
        },
        readSceneProfiles: () => sceneProfiles,
        saveSceneProfiles: async (next) => {
          sceneProfiles = next;
        },
        readBackendChannels: () => backendChannels,
        readProtocolGatewayEnabled: () => protocolGatewayEnabled,
        apiKeyCache,
        providerHasKey,
        providerPoolHasKey,
        providerPoolKeyCache,
        scopedProviderModels,
        sessionChannels,
        providerProxy: proxy,
        writeSetting,
        getHub: () => undefined,
        hasAnyProviderUsingBackend: () => false,
        clearGatewayLogTimer: () => undefined,
        pushProviders,
        pushAccounts,
        syncManagedBackendsForChannelChange,
      });

      const selectModelCalls: unknown[] = [];
      const fakeController = {
        modelState: () => ({
          current: { provider: 'prov-1', model: 'claude-sonnet-4', reasoningEffort: 'high' },
          options: [{ provider: 'prov-1', model: 'claude-sonnet-4', name: 'Claude Sonnet 4', efforts: [] }],
        }),
        handle: async (msg: WebviewToHost) => {
          selectModelCalls.push(msg);
        },
      };

      const handleAccounts = createAccountsMessageHandler({
        platform,
        storageRoot: tempDir,
        post: (msg) => posted.push(msg),
        processEnv: () => ({}),
        writeSetting,
        getProfiles: () => [
          {
            id: 'claude',
            name: 'Claude Code',
            kind: 'claude',
            command: 'claude',
            args: [],
            env: {},
          },
        ],
        getActive: () => undefined,
        getManagedBackend: (bid) =>
          bid === 'claude'
            ? {
                backend: {
                  profile: { id: 'claude', name: 'Claude Code', kind: 'claude', command: 'claude', args: [], env: {} },
                  controller: fakeController as never,
                  currentStatus: () => ({ kind: 'connected', version: '1.0', newerThanTested: false }),
                  start: () => undefined,
                  stop: async () => undefined,
                  restart: () => undefined,
                  dispose: async () => undefined,
                },
                boundProviderSignature: '',
              }
            : undefined,
        getAllManagedForBackend: () => [],
        isBackendRunningTurn: () => false,
        isPerSessionProcessBackend: () => true,
        readAccounts: () => accounts,
        readProviders: () => providers,
        readBackendChannels: () => backendChannels,
        readProtocolGatewayEnabled: () => protocolGatewayEnabled,
        readSceneProfiles: () => sceneProfiles,
        saveSceneProfiles: async (next) => {
          sceneProfiles = next;
        },
        getPrivacyMaskingEnabled: () => privacyEnabled,
        setPrivacyMaskingEnabled: async (enabled) => {
          privacyEnabled = enabled;
        },
        readSystemAccountLabels: () => ({}),
        saveSystemAccountLabel: async () => undefined,
        readHiddenSystemAccounts: () => hiddenSystemAccounts,
        setSystemAccountHidden: async (id, hidden) => {
          if (hidden) hiddenSystemAccounts.add(id);
          else hiddenSystemAccounts.delete(id);
        },
        nextAutoAccountLabel: () => 'Claude #2',
        currentSlotOwner: () => undefined,
        activeSessionRefFor: () => ({}),
        channelSignatureFor: () => '',
        boundProviderSignatureFor: () => '',
        captureChannelRollback: () => async () => undefined,
        accountInspections: new Map(),
        refreshingAccountIds: new Set(),
        sessionChannels,
        accountAuthFlow: {
          cancel: () => undefined,
          submitAuthCode: () => false,
          checkNow: async () => 'inactive',
          startLogin: async () => undefined,
        } as never,
        unifiedTabs: new UnifiedTabsModel({ load: () => undefined, save: () => undefined }),
        getAccountAutomation: () => ({ ...DEFAULT_ACCOUNT_AUTOMATION }),
        persistAccountAutomation: async () => undefined,
        syncAccountAutoRefreshTimer: () => undefined,
        bumpAccountRevision: () => undefined,
        inspectOneAccount: async () => undefined,
        refreshAccountInspections: async () => undefined,
        evaluateAutoSwitch: async () => undefined,
        pushAccounts,
        pushProviders,
        pushBackends,
        syncManagedBackendsForChannelChange,
        enqueueBackendTransition: async (task) => task(),
        stopAndDeleteManagedBackend: async () => undefined,
        activateBackend: async () => undefined,
        setLastActiveAntigravityAccountId: () => undefined,
        setLastActiveCodebuddyAccountId: () => undefined,
        channelFor: (bid) => backendChannels[bid] ?? { mode: 'official' },
        withUnifiedTabs: (snap) => snap,
        executeCommand: async () => undefined,
      });

      // 1. Upsert provider with multi-key pool
      expect(
        handleProviders({
          type: 'upsertProvider',
          payload: {
            id: 'prov-1',
            name: 'Pool Provider',
            openaiChatUrl: 'https://example.com/v1',
            keyRotation: 'rotate',
            keyPool: [
              { id: 'slot-a', label: 'A', apiKey: 'sk-pool-secret-aaaa' },
              { id: 'slot-b', label: 'B', apiKey: 'sk-pool-secret-bbbb' },
            ],
            models: [{ id: 'claude-sonnet-4' }],
            boundBackendIds: ['claude'],
          },
        }),
      ).toBe(true);
      await vi.waitFor(async () => {
        expect(await secrets.get(providerPoolSecretKey('prov-1', 'slot-a'))).toBe('sk-pool-secret-aaaa');
        expect(await secrets.get(providerPoolSecretKey('prov-1', 'slot-b'))).toBe('sk-pool-secret-bbbb');
        expect(backendChannels.claude).toEqual({ mode: 'provider', providerId: 'prov-1' });
      });
      expect(providerPoolHasKey.get('prov-1')?.has('slot-a')).toBe(true);

      // 2. Upsert & test routing group
      expect(
        handleProviders({
          type: 'upsertRoutingGroup',
          payload: {
            id: 'team-fast',
            name: 'Team Fast',
            strategy: 'smart',
            members: [{ providerId: 'prov-1', model: 'claude-sonnet-4' }],
          },
        }),
      ).toBe(true);
      await vi.waitFor(() => {
        expect(routingGroups).toHaveLength(1);
        expect(proxy.origin).toBeDefined();
      });

      expect(
        handleProviders({
          type: 'testRoutingGroup',
          payload: { requestId: 77, id: 'team-fast' },
        }),
      ).toBe(true);
      const testedMsg = posted.find(
        (m): m is Extract<HostToWebview, { type: 'routingGroupTested' }> =>
          m.type === 'routingGroupTested' && m.payload.requestId === 77,
      );
      expect(testedMsg?.payload.ok).toBe(true);
      expect(testedMsg?.payload.decision?.selectedProviderId).toBe('prov-1');

      // 3. Capture Scene Profile -> switches privacy & channels via applySceneProfile & switchSceneProfile command
      privacyEnabled = true;
      expect(
        handleAccounts({
          type: 'captureSceneProfile',
          payload: { name: 'Work Mode', includePrivacyState: true },
        }),
      ).toBe(true);
      await vi.waitFor(() => {
        expect(sceneProfiles.items).toHaveLength(1);
      });

      const capturedProfile = sceneProfiles.items[0]!;
      expect(capturedProfile.privacyMaskingEnabled).toBe(true);
      expect(capturedProfile.entries[0]?.channel).toEqual({ mode: 'provider', providerId: 'prov-1' });
      expect(capturedProfile.entries[0]?.model).toBe('claude-sonnet-4');

      // Mutate state and apply via switchSceneProfile command palette
      backendChannels = { claude: { mode: 'official' } };
      privacyEnabled = false;
      pickHandler.mockResolvedValueOnce({ id: capturedProfile.id, label: capturedProfile.name });

      const executeCommand = createHostCommandExecutor({
        platform,
        post: (msg) => posted.push(msg),
        setPendingModule: () => undefined,
        startIfNeeded: () => undefined,
        focusModule: async () => undefined,
        openNewTabInActive: async () => undefined,
        getCurrentBackend: () => undefined,
        getActiveBackendId: () => 'claude',
        getDefaultBackendId: () => 'claude',
        getProfiles: () => [],
        selectBackendForCurrentTab: async () => undefined,
        getAccountsState: () => ({ items: [], channels: backendChannels, profiles: sceneProfiles }),
        channelFor: () => ({ mode: 'official' }),
        readProtocolGatewayEnabled: () => protocolGatewayEnabled,
        readProviders: () => providers,
        dispatchWebviewMessage: (msg) => {
          handleAccounts(msg);
        },
        selectFolderCommand: async () => undefined,
        getRemoteBridge: () => ({}) as never,
      });

      await executeCommand('switchSceneProfile');
      await vi.waitFor(() => {
        expect(backendChannels.claude).toEqual({ mode: 'provider', providerId: 'prov-1' });
        expect(privacyEnabled).toBe(true);
        expect(selectModelCalls).toHaveLength(1);
        expect(syncManagedBackendsForChannelChange).toHaveBeenCalled();
      });

      // 4. Delete provider prunes its pool secrets, routing group members, and scene profile references
      expect(handleProviders({ type: 'deleteProvider', payload: { id: 'prov-1' } })).toBe(true);
      await vi.waitFor(async () => {
        expect(await secrets.get(providerSecretKey('prov-1'))).toBeUndefined();
        expect(await secrets.get(providerPoolSecretKey('prov-1', 'slot-a'))).toBeUndefined();
        expect(await secrets.get(providerPoolSecretKey('prov-1', 'slot-b'))).toBeUndefined();
        expect(routingGroups[0]!.members).toHaveLength(0);
        expect(sceneProfiles.items[0]!.entries[0]!.channel).toEqual({ mode: 'official' });
      });

      // 5. Deleting system default account hides it and switches channel to remaining custom account
      accounts = [{ id: 'claude-custom', backendId: 'claude', label: 'Work', createdAt: 1 }];
      backendChannels = { claude: { mode: 'official', accountId: 'system:claude' } };
      expect(handleAccounts({ type: 'deleteAccount', payload: { id: 'system:claude' } })).toBe(true);
      await vi.waitFor(() => {
        expect(hiddenSystemAccounts.has('system:claude')).toBe(true);
        expect(backendChannels.claude).toEqual({ mode: 'official', accountId: 'claude-custom' });
      });
    });
  });

  describe('Acceptance Regression Guards', () => {
    it('unicasts privacyMaskingPreviewed and routingGroupTested, preserves keyPool on partial edit, and accepts group/* in streamJson controller state', () => {
      expect(UNICAST_HOST_MESSAGE_TYPES.has('privacyMaskingPreviewed')).toBe(true);
      expect(UNICAST_HOST_MESSAGE_TYPES.has('routingGroupTested')).toBe(true);

      // Partial provider edit without keyPool must preserve existing keyPool
      const initial = upsertProviderSetting([], {
        id: 'p1',
        name: 'Pool P1',
        openaiChatUrl: 'https://api.example.com/v1',
        keyPool: [{ id: 'k1', label: 'Primary', apiKey: 'sk-first-secret-1111' }],
        models: [{ id: 'gpt-5' }],
        boundBackendIds: [],
      });
      expect(initial.provider.keyPool).toHaveLength(1);
      const edited = upsertProviderSetting(initial.providers, {
        id: 'p1',
        name: 'Pool P1 Renamed',
        openaiChatUrl: 'https://api.example.com/v1',
        models: [{ id: 'gpt-5' }],
        boundBackendIds: [],
      });
      expect(edited.provider.keyPool).toHaveLength(1);
      expect(edited.provider.keyPool?.[0]?.id).toBe('k1');

      // Rotating a slot key must refresh maskedPreview instead of keeping stale preview
      const rotated = upsertProviderSetting(edited.providers, {
        id: 'p1',
        name: 'Pool P1 Renamed',
        openaiChatUrl: 'https://api.example.com/v1',
        keyPool: [
          {
            id: 'k1',
            label: 'Primary',
            maskedPreview: edited.provider.keyPool?.[0]?.maskedPreview,
            apiKey: 'sk-brandnew-secret-9999',
          },
        ],
        models: [{ id: 'gpt-5' }],
        boundBackendIds: [],
      });
      expect(rotated.provider.keyPool?.[0]?.maskedPreview).toContain('9999');

      // StreamJson controller retains group/* virtual model selection when bound to a provider
      const selectedCalls: Array<{ providerId: string; model: string }> = [];
      const modelState = computeStreamJsonModelState({
        bound: edited.provider,
        nativeOptions: [],
        picked: { provider: 'group', model: 'group/coding-fast' },
        discoveredDefaultModelId: undefined,
        sessionKey: undefined,
        adapter: {
          nativeProvider: 'anthropic',
          nativeGroup: 'Anthropic',
          efforts: [],
        } as never,
        onProviderModelSelected: (providerId, model) => selectedCalls.push({ providerId, model }),
      });
      expect(modelState.current).toEqual({ provider: 'group', model: 'group/coding-fast' });
      expect(selectedCalls).toEqual([{ providerId: 'p1', model: 'group/coding-fast' }]);
    });

    it('masks DB connection string credentials and /regex/ custom terms, and isolates blocked hints/count', () => {
      const engine = new PrivacyMaskingEngine({
        config: {
          enabled: true,
          maskSecrets: true,
          maskEmails: true,
          maskIps: false,
          actions: { secrets: 'block', emails: 'mask', ips: 'off', custom: 'mask' },
          customTerms: ['/PROJ-[0-9]{4}/i'],
          neverMask: [],
        },
        hmacKey: 'b'.repeat(64),
      });

      // DB connection string secret triggers block and does not get drowned out by many emails
      const payload = Buffer.from(
        JSON.stringify({
          messages: [
            {
              role: 'user',
              content:
                'a1@ex.com a2@ex.com a3@ex.com a4@ex.com a5@ex.com a6@ex.com a7@ex.com postgres://admin:Sup3rDbPass!@db.internal:5432/app',
            },
          ],
        }),
        'utf8',
      );
      const evalRes = engine.evaluateJsonPayload(payload);
      expect(evalRes.blocked).toBe(true);
      expect(evalRes.blockedCount).toBe(1);
      expect(evalRes.blockedCategories).toEqual(['secrets']);
      expect(evalRes.blockedHints).toHaveLength(1);
      expect(evalRes.blockedHints[0]).not.toContain('Sup3rDbPass!');
      expect(evalRes.blockedHints[0]).not.toContain('@ex.com');

      // Custom /regex/ term masks matching pattern
      const regexPreview = engine.previewText('Working on ticket proj-4821 today');
      expect(regexPreview.maskedCount).toBe(1);
      expect(regexPreview.outputText).not.toContain('proj-4821');
      expect(regexPreview.outputText).toMatch(/\{\{TERM_[0-9a-f]{10}\}\}/u);
    });

    it('routes unescaped Gemini models/group/<id>:generateContent paths and preserves cacheSticky across count_tokens', async () => {
      const geminiPaths: string[] = [];
      const geminiUpstream = await startMockUpstream((req, res) => {
        geminiPaths.push(req.url);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'gemini-ok' }], role: 'model' } }],
          }),
        );
      });
      cleanups.push(geminiUpstream.close);

      const openaiUpstream = await startMockUpstream((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-sticky',
            object: 'chat.completion',
            model: req.bodyJson?.model ?? 'gpt-5',
            choices: [{ index: 0, message: { role: 'assistant', content: 'from-openai-a' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
        );
      });
      cleanups.push(openaiUpstream.close);

      const openaiUpstreamB = await startMockUpstream((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-sticky-b',
            object: 'chat.completion',
            model: req.bodyJson?.model ?? 'gpt-5',
            choices: [{ index: 0, message: { role: 'assistant', content: 'from-openai-b' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
        );
      });
      cleanups.push(openaiUpstreamB.close);

      const providers: ProviderConfig[] = [
        {
          id: 'p-gem',
          name: 'Gemini Upstream',
          geminiUrl: `${geminiUpstream.origin}/v1beta`,
          models: [{ id: 'gemini-2.5-pro' }],
          defaultModel: 'gemini-2.5-pro',
          boundBackendIds: [],
        },
        {
          id: 'p-oa-a',
          name: 'OpenAI A',
          openaiChatUrl: `${openaiUpstream.origin}/v1`,
          convertOpenaiToAnthropic: true,
          models: [{ id: 'gpt-5' }],
          defaultModel: 'gpt-5',
          boundBackendIds: [],
        },
        {
          id: 'p-oa-b',
          name: 'OpenAI B',
          openaiChatUrl: `${openaiUpstreamB.origin}/v1`,
          convertOpenaiToAnthropic: true,
          models: [{ id: 'gpt-5-mini' }],
          defaultModel: 'gpt-5-mini',
          boundBackendIds: [],
        },
      ];
      const groups: RoutingGroupConfig[] = [
        {
          id: 'gem-pool',
          name: 'Gem Pool',
          strategy: 'order',
          cacheSticky: false,
          members: [{ id: 'gm1', providerId: 'p-gem', model: 'gemini-2.5-pro' }],
        },
        {
          id: 'sticky-oa',
          name: 'Sticky OA',
          strategy: 'rotate',
          cacheSticky: true,
          members: [
            { id: 'oa1', providerId: 'p-oa-a', model: 'gpt-5' },
            { id: 'oa2', providerId: 'p-oa-b', model: 'gpt-5-mini' },
          ],
        },
      ];

      const proxy = new ProviderProxy({
        getProvider: (id) => providers.find((p) => p.id === id),
        getApiKey: async () => 'sk-test-key',
        getRoutingGroup: (id) => groups.find((g) => g.id === id),
        getRoutingGroups: () => groups,
        isProtocolGatewayEnabled: () => true,
      });
      await proxy.ensureStarted();
      cleanups.push(() => proxy.dispose());

      // 1. Gemini unescaped group/<id> path rewrites cleanly to gemini-2.5-pro
      const gemRes = await fetch(
        `${proxy.endpointFor('p-gem', 'gemini')}/models/group/gem-pool:generateContent`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': proxy.token },
          body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
        },
      );
      expect(gemRes.status).toBe(200);
      expect(geminiPaths[0]).toBe('/v1beta/models/gemini-2.5-pro:generateContent');

      // 2. Anthropic->OpenAI count_tokens synthetic 200 must NOT wipe Prompt Cache stickiness
      const anthEp = proxy.endpointFor('p-oa-a', 'anthropic', 'claude::sess-sticky');
      const turn1 = await fetch(`${anthEp}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': proxy.token },
        body: JSON.stringify({
          model: 'group/sticky-oa',
          max_tokens: 64,
          messages: [{ role: 'user', content: 'turn 1' }],
        }),
      });
      expect(turn1.status).toBe(200);

      const countRes = await fetch(`${anthEp}/v1/messages/count_tokens`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': proxy.token },
        body: JSON.stringify({
          model: 'group/sticky-oa',
          messages: [{ role: 'user', content: 'turn 2' }],
        }),
      });
      expect(countRes.status).toBe(200);

      const turn2 = await fetch(`${anthEp}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': proxy.token },
        body: JSON.stringify({
          model: 'group/sticky-oa',
          max_tokens: 64,
          messages: [{ role: 'user', content: 'turn 2' }],
        }),
      });
      expect(turn2.status).toBe(200);
      const latest = proxy.getRecentRoutingDecisions()[0]!;
      expect(latest.selectedProviderId).toBe('p-oa-a');
      expect(latest.cacheStickyHit).toBe(true);
      expect(openaiUpstreamB.requests).toHaveLength(0);
    });
  });
});
