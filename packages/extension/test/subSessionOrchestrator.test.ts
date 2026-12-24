import { request as httpRequest } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentProfile, McpServerConfig, OrchestrationPreferences } from '@harness-deck/shared';
import type { BackendProfile } from '../src/backend/types.ts';
import type { UnattendedRunOutcome, UnattendedRunRequest, UnattendedRunner } from '../src/hub/UnattendedRunner.ts';
import { prepareBackendLaunch } from '../src/extensions/mcpService.ts';
import {
  AgentOrchestrationMcpServer,
  BUILTIN_AGENTS_MCP_ID,
  buildBuiltinAgentsMcpConfig,
} from '../src/orchestration/AgentOrchestrationMcpServer.ts';
import { resolveAcpModelValue } from '../src/hub/unattended/rpcUnattended.ts';
import {
  classifyParentPermission,
  resolveSubSessionPermission,
  SubSessionOrchestrator,
} from '../src/orchestration/SubSessionOrchestrator.ts';

function postLoopbackJson(
  url: string,
  body: unknown,
  headers: Readonly<Record<string, string>> = {},
): Promise<{ readonly status: number; readonly json: unknown }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const data = JSON.stringify(body);
    const req = httpRequest(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(data),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            json: text ? JSON.parse(text) : undefined,
          });
        });
      },
    );
    req.on('error', reject);
    req.end(data);
  });
}

const TEST_PROFILES: readonly BackendProfile[] = [
  { id: 'dsh', name: 'DeepSeek', kind: 'dsh' },
  { id: 'claude', name: 'Claude Code', kind: 'claude' },
];

const TEST_AGENTS: readonly AgentProfile[] = [
  {
    id: 'reviewer',
    name: 'Reviewer',
    specialty: 'Security & architecture review',
    instructions: 'Focus on correctness and edge cases.',
    backendId: 'claude',
    tools: {
      permissionPreset: 'danger-full-access',
      readSearch: true,
      editWrite: false,
      bashCommand: false,
      webFetch: false,
      mcpTools: false,
    },
    builtin: false,
    updatedAt: 1,
  },
];

describe('classifyParentPermission & resolveSubSessionPermission', () => {
  it('enforces all 4 orchestration permission policies for agent-mcp and allows explicit composer overrides', () => {
    expect(classifyParentPermission('bypassPermissions')).toBe('danger-full-access');
    expect(classifyParentPermission('plan')).toBe('read-only');
    expect(classifyParentPermission('acceptEdits')).toBe('workspace-write');

    expect(
      resolveSubSessionPermission({
        policy: 'inherit-capped',
        parentPermission: 'danger-full-access',
        requested: 'danger-full-access',
        origin: 'agent-mcp',
      }),
    ).toBe('workspace-write');

    expect(
      resolveSubSessionPermission({
        policy: 'inherit-capped',
        parentPermission: 'read-only',
        requested: 'workspace-write',
        origin: 'agent-mcp',
      }),
    ).toBe('read-only');

    expect(
      resolveSubSessionPermission({
        policy: 'inherit-full',
        parentPermission: 'danger-full-access',
        requested: 'danger-full-access',
        origin: 'agent-mcp',
      }),
    ).toBe('danger-full-access');

    expect(
      resolveSubSessionPermission({
        policy: 'inherit-full',
        parentPermission: 'workspace-write',
        requested: 'danger-full-access',
        origin: 'agent-mcp',
      }),
    ).toBe('workspace-write');

    expect(
      resolveSubSessionPermission({
        policy: 'read-only',
        parentPermission: 'danger-full-access',
        requested: 'danger-full-access',
        origin: 'agent-mcp',
      }),
    ).toBe('read-only');

    expect(
      resolveSubSessionPermission({
        policy: 'workspace-write',
        parentPermission: 'read-only',
        requested: 'danger-full-access',
        origin: 'agent-mcp',
      }),
    ).toBe('workspace-write');

    expect(
      resolveSubSessionPermission({
        policy: 'read-only',
        parentPermission: 'read-only',
        requested: 'danger-full-access',
        origin: 'user-composer',
      }),
    ).toBe('danger-full-access');
  });
});

describe('SubSessionOrchestrator', () => {
  const disposers: Array<() => void | Promise<void>> = [];

  afterEach(async () => {
    while (disposers.length > 0) {
      const d = disposers.pop();
      await d?.();
    }
  });

  it('enforces maxConcurrency queueing and passes excludeOrchestrationMcp', async () => {
    const started: UnattendedRunRequest[] = [];
    const resolvers: Array<(res: UnattendedRunOutcome) => void> = [];
    const runner: Pick<UnattendedRunner, 'run'> = {
      run: (req) => {
        started.push(req);
        req.onSessionCreated?.(`child-${started.length}`);
        return new Promise((resolve) => {
          resolvers.push(resolve);
        });
      },
    };
    const childCreated = vi.fn();
    const prefs: OrchestrationPreferences = { enabled: true, permissionPolicy: 'inherit-capped', maxConcurrency: 1 };
    const orch = new SubSessionOrchestrator({
      runner,
      getProfiles: () => TEST_PROFILES,
      getAgentProfiles: () => TEST_AGENTS,
      getPreferences: () => prefs,
      isWorkspaceTrusted: () => true,
      onChange: () => undefined,
      onChildSessionCreated: childCreated,
      log: () => undefined,
    });
    disposers.push(() => orch.dispose());

    const first = await orch.start({
      parentKey: 'dsh:main-1',
      parentBackendId: 'dsh',
      parentSessionId: 'main-1',
      projectPath: '/repo/demo',
      prompt: 'Task one',
      origin: 'user-composer',
    });
    const second = await orch.start({
      parentKey: 'dsh:main-1',
      parentBackendId: 'dsh',
      parentSessionId: 'main-1',
      projectPath: '/repo/demo',
      prompt: 'Task two',
      origin: 'user-composer',
    });

    expect(started).toHaveLength(1);
    expect(started[0]!.excludeOrchestrationMcp).toBe(true);
    expect(orch.get(first.id)?.status).toBe('running');
    expect(orch.get(second.id)?.status).toBe('queued');
    expect(childCreated).toHaveBeenCalledWith('dsh', 'child-1');
    expect(orch.isKnownChildSessionId('child-1')).toBe(true);

    resolvers[0]!({ status: 'succeeded', sessionId: 'child-1', output: 'One done' });
    await vi.waitFor(() => {
      expect(started).toHaveLength(2);
      expect(orch.get(first.id)?.status).toBe('succeeded');
      expect(orch.get(second.id)?.status).toBe('running');
    });

    resolvers[1]!({ status: 'succeeded', sessionId: 'child-2', output: 'Two done' });
    await vi.waitFor(() => {
      expect(orch.get(second.id)?.status).toBe('succeeded');
    });
  });

  it('supports after DAG handoff, upstream failure cancellation, cascade stop, retry, waitFor, and rebindParentKey', async () => {
    const prompts: string[] = [];
    const gates: Map<string, (res: UnattendedRunOutcome) => void> = new Map();
    const runner: Pick<UnattendedRunner, 'run'> = {
      run: (req) => {
        prompts.push(req.prompt);
        return new Promise((resolve, reject) => {
          const id = `run-${prompts.length}`;
          req.signal?.addEventListener('abort', () => {
            reject(new Error('Aborted'));
          });
          gates.set(id, resolve);
        });
      },
    };
    const orch = new SubSessionOrchestrator({
      runner,
      getProfiles: () => TEST_PROFILES,
      getAgentProfiles: () => TEST_AGENTS,
      getPreferences: () => ({ enabled: true, permissionPolicy: 'inherit-capped', maxConcurrency: 4 }),
      isWorkspaceTrusted: () => true,
      onChange: () => undefined,
      log: () => undefined,
    });
    disposers.push(() => orch.dispose());

    const up = await orch.start({
      parentKey: 'tab:t-draft',
      parentBackendId: 'dsh',
      parentTabKey: 't-draft',
      projectPath: '/repo/demo',
      prompt: 'Collect logs',
      origin: 'agent-mcp',
    });
    const down = await orch.start({
      parentKey: 'tab:t-draft',
      parentBackendId: 'dsh',
      parentTabKey: 't-draft',
      projectPath: '/repo/demo',
      after: [up.id],
      prompt: 'Summarize logs',
      origin: 'agent-mcp',
    });

    orch.rebindParentKey('tab:t-draft', 'dsh:sess-bound', 'sess-bound');
    expect(orch.get(up.id)?.parentKey).toBe('dsh:sess-bound');
    expect(orch.get(down.id)?.parentSessionId).toBe('sess-bound');
    expect(prompts).toHaveLength(1);

    const shortTimeout = await orch.waitFor([up.id], { mode: 'all', timeoutMs: 120 });
    expect(shortTimeout.timedOut).toBe(true);

    gates.get('run-1')!({ status: 'succeeded', output: 'Root cause: timeout = 0' });
    await vi.waitFor(() => {
      expect(prompts).toHaveLength(2);
    });
    expect(prompts[1]).toContain('<upstream_sub_sessions>');
    expect(prompts[1]).toContain('Root cause: timeout = 0');

    const anyWait = await orch.waitFor([up.id, down.id], { mode: 'any', timeoutMs: 500 });
    expect(anyWait.timedOut).toBe(false);

    // Cascade stop downstream when stopping upstream
    const stopped = orch.stop(down.id, true);
    expect(stopped).toContain(down.id);
    await vi.waitFor(() => {
      expect(orch.get(down.id)?.status).toBe('cancelled');
    });

    const retried = await orch.retry(down.id);
    expect(retried.retryOf).toBe(down.id);
    expect(prompts).toHaveLength(3);
    gates.get('run-3')!({ status: 'succeeded', output: 'Retried ok' });
    await vi.waitFor(() => {
      expect(orch.get(retried.id)?.status).toBe('succeeded');
    });

    const cleared = orch.clearCompleted('dsh:sess-bound');
    expect(cleared).toBeGreaterThanOrEqual(2);
  });
});

describe('AgentOrchestrationMcpServer & MCP config filtering', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      await fn?.();
    }
  });

  it('serves authenticated MCP tools, injects caller backend, guards nested child spawn, and excludes child MCP', async () => {
    const runCalls: UnattendedRunRequest[] = [];
    const runner: Pick<UnattendedRunner, 'run'> = {
      run: async (req) => {
        runCalls.push(req);
        req.onSessionCreated?.(`child-sess-${runCalls.length}`);
        return { status: 'succeeded', sessionId: `child-sess-${runCalls.length}`, output: 'Review clean' };
      },
    };
    const orch = new SubSessionOrchestrator({
      runner,
      getProfiles: () => TEST_PROFILES,
      getAgentProfiles: () => TEST_AGENTS,
      getPreferences: () => ({ enabled: true, permissionPolicy: 'inherit-capped', maxConcurrency: 4 }),
      isWorkspaceTrusted: () => true,
      onChange: () => undefined,
      log: () => undefined,
    });
    cleanups.push(() => orch.dispose());

    let parentSessionId = 'parent-main-99';
    const mcpServer = new AgentOrchestrationMcpServer({
      orchestrator: orch,
      getProfiles: () => TEST_PROFILES,
      getBackendAvailability: () => true,
      getAgentProfiles: () => TEST_AGENTS,
      getPreferences: () => ({ enabled: true, permissionPolicy: 'inherit-capped', maxConcurrency: 4 }),
      isWorkspaceTrusted: () => true,
      resolveParentContext: (callerBackendId) => ({
        parentKey: `${callerBackendId ?? 'dsh'}:${parentSessionId}`,
        parentBackendId: callerBackendId ?? 'dsh',
        parentSessionId,
        projectPath: '/repo/demo',
        parentPermission: 'danger-full-access',
      }),
      version: '1.0.0',
    });
    const url = await mcpServer.ensureStarted();
    cleanups.push(() => mcpServer.stop());

    const unauthorized = await postLoopbackJson(url, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(unauthorized.status).toBe(401);

    const authHeader = { Authorization: `Bearer ${mcpServer.token}`, 'X-Halo-Backend-Id': 'claude' };
    const init = (await postLoopbackJson(url, { jsonrpc: '2.0', id: 1, method: 'initialize' }, authHeader)) as {
      status: number;
      json: { result: { serverInfo: { name: string } } };
    };
    expect(init.status).toBe(200);
    expect(init.json.result.serverInfo.name).toBe('halo-agents');

    const listedTools = (await postLoopbackJson(
      url,
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      authHeader,
    )) as { json: { result: { tools: Array<{ name: string }> } } };
    expect(listedTools.json.result.tools.map((t) => t.name)).toEqual([
      'list_agents',
      'start_session',
      'get_session',
      'wait_session',
      'stop_session',
    ]);

    const started = (await postLoopbackJson(
      url,
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'start_session',
          arguments: {
            agentId: 'reviewer',
            prompt: 'Inspect auth logic',
            permission: 'danger-full-access',
            wait: true,
          },
        },
      },
      authHeader,
    )) as { json: { result: { isError?: boolean; content: Array<{ text: string }> } } };
    expect(started.json.result.isError).toBeUndefined();
    const payload = JSON.parse(started.json.result.content[0]!.text) as {
      subSessionId: string;
      backendId: string;
      permission: string;
      status: string;
      output?: string;
    };
    const stored = orch.get(payload.subSessionId);
    expect(stored?.parentBackendId).toBe('claude');
    expect(payload.backendId).toBe('claude');
    expect(payload.permission).toBe('workspace-write');
    expect(payload.status).toBe('succeeded');
    expect(payload.output).toBe('Review clean');
    expect(runCalls[0]?.excludeOrchestrationMcp).toBe(true);

    // Check list_agents, get_session & wait_session tools
    const listAgentsRes = (await postLoopbackJson(
      url,
      { jsonrpc: '2.0', id: 31, method: 'tools/call', params: { name: 'list_agents', arguments: {} } },
      authHeader,
    )) as { json: { result: { content: Array<{ text: string }> } } };
    expect(listAgentsRes.json.result.content[0]!.text).toContain('"reviewer"');

    const getRes = (await postLoopbackJson(
      url,
      {
        jsonrpc: '2.0',
        id: 32,
        method: 'tools/call',
        params: { name: 'get_session', arguments: { subSessionId: payload.subSessionId } },
      },
      authHeader,
    )) as { json: { result: { content: Array<{ text: string }> } } };
    expect(getRes.json.result.content[0]!.text).toContain('Review clean');

    const waitRes = (await postLoopbackJson(
      url,
      {
        jsonrpc: '2.0',
        id: 33,
        method: 'tools/call',
        params: { name: 'wait_session', arguments: { subSessionIds: [payload.subSessionId], timeoutSeconds: 5 } },
      },
      authHeader,
    )) as { json: { result: { content: Array<{ text: string }> } } };
    expect(JSON.parse(waitRes.json.result.content[0]!.text)).toMatchObject({ timedOut: false });

    const stopRes = (await postLoopbackJson(
      url,
      {
        jsonrpc: '2.0',
        id: 34,
        method: 'tools/call',
        params: { name: 'stop_session', arguments: { subSessionId: payload.subSessionId, cascade: true } },
      },
      authHeader,
    )) as { json: { result: { content: Array<{ text: string }> } } };
    expect(JSON.parse(stopRes.json.result.content[0]!.text)).toMatchObject({
      subSessionId: payload.subSessionId,
      stoppedIds: [],
    });

    // Recursion guard: reject spawning when caller resolves to a known child session id
    parentSessionId = stored!.childSessionId!;
    const nested = (await postLoopbackJson(
      url,
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'start_session', arguments: { prompt: 'Should fail' } },
      },
      authHeader,
    )) as { json: { result: { isError?: boolean; content: Array<{ text: string }> } } };
    expect(nested.json.result.isError).toBe(true);
    expect(nested.json.result.content[0]!.text).toContain('Nested sub-session spawning');

    // Verify prepareBackendLaunch omits halo-agents when excludeMcpIds is passed, and adds caller env/headers otherwise
    const tmpRoot = await mkdtemp(join(tmpdir(), 'halo-agents-mcp-'));
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }));
    const mcpList: readonly McpServerConfig[] = [
      buildBuiltinAgentsMcpConfig({ mcpUrl: url, token: mcpServer.token, agents: ['claude', 'dsh'] }),
    ];
    const parentLaunch = await prepareBackendLaunch({
      storageRoot: tmpRoot,
      profile: TEST_PROFILES[1]!,
      skills: [],
      mcpServers: mcpList,
    });
    expect(parentLaunch.mcpServers).toHaveLength(1);
    expect(parentLaunch.mcpServers[0]!.headers?.['X-Halo-Backend-Id']).toBe('claude');

    const childLaunch = await prepareBackendLaunch({
      storageRoot: tmpRoot,
      profile: TEST_PROFILES[1]!,
      skills: [],
      mcpServers: mcpList,
      excludeMcpIds: [BUILTIN_AGENTS_MCP_ID],
    });
    expect(childLaunch.mcpServers).toHaveLength(0);
  });

  it('forwards model and reasoningEffort through MCP start_session, list_agents, agent profiles, and retry', async () => {
    const runCalls: UnattendedRunRequest[] = [];
    const runner: Pick<UnattendedRunner, 'run'> = {
      run: async (req) => {
        runCalls.push(req);
        return { status: 'succeeded', sessionId: `child-${runCalls.length}`, output: `Ran on ${req.model ?? 'default'}` };
      },
    };
    const profiles: readonly BackendProfile[] = [
      ...TEST_PROFILES,
      { id: 'antigravity', name: 'Antigravity', kind: 'acp', command: 'agy', args: ['acp'], env: {} },
    ];
    const agentsWithModel: readonly AgentProfile[] = [
      {
        ...TEST_AGENTS[0]!,
        id: 'gemini-reviewer',
        name: 'Gemini Reviewer',
        backendId: 'antigravity',
        model: 'gemini-4-neon',
        reasoningEffort: 'medium',
      },
    ];
    const orch = new SubSessionOrchestrator({
      runner,
      getProfiles: () => profiles,
      getAgentProfiles: () => agentsWithModel,
      getPreferences: () => ({ enabled: true, permissionPolicy: 'inherit-capped', maxConcurrency: 4 }),
      isWorkspaceTrusted: () => true,
      onChange: () => {},
      log: () => {},
    });
    const mcpServer = new AgentOrchestrationMcpServer({
      orchestrator: orch,
      getProfiles: () => profiles,
      getBackendAvailability: () => true,
      getBackendModels: (backendId) =>
        backendId === 'antigravity'
          ? {
              current: { provider: 'antigravity', model: 'gemini-4-neon' },
              options: [
                { provider: 'antigravity', model: 'gemini-4-neon', name: 'Gemini 4 Neon', group: 'Gemini', efforts: [] },
                { provider: 'antigravity', model: 'gemini-helium', name: 'Gemini Helium', group: 'Gemini', efforts: [] },
              ],
            }
          : undefined,
      getAgentProfiles: () => agentsWithModel,
      getPreferences: () => ({ enabled: true, permissionPolicy: 'inherit-capped', maxConcurrency: 4 }),
      isWorkspaceTrusted: () => true,
      resolveParentContext: (callerBackendId) => ({
        parentKey: `${callerBackendId ?? 'claude'}:parent-1`,
        parentBackendId: callerBackendId ?? 'claude',
        parentSessionId: 'parent-1',
        projectPath: '/repo/demo',
        parentPermission: 'workspace-write',
      }),
      version: '1.0.0',
    });
    const url = await mcpServer.ensureStarted();
    cleanups.push(() => mcpServer.stop());
    const authHeader = { Authorization: `Bearer ${mcpServer.token}`, 'X-Halo-Backend-Id': 'claude' };

    const toolsRes = (await postLoopbackJson(url, { jsonrpc: '2.0', id: 10, method: 'tools/list' }, authHeader)) as {
      json: { result: { tools: Array<{ name: string; inputSchema: { properties?: Record<string, unknown> } }> } };
    };
    const startTool = toolsRes.json.result.tools.find((t) => t.name === 'start_session');
    expect(startTool?.inputSchema.properties).toHaveProperty('model');
    expect(startTool?.inputSchema.properties).toHaveProperty('reasoningEffort');

    const listRes = (await postLoopbackJson(
      url,
      { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'list_agents', arguments: {} } },
      authHeader,
    )) as { json: { result: { content: Array<{ text: string }> } } };
    const listed = JSON.parse(listRes.json.result.content[0]!.text) as {
      runtimes: Array<{ id: string; defaultModel?: string; models?: Array<{ id: string; name: string }> }>;
      profiles: Array<{ id: string; model?: string; reasoningEffort?: string }>;
    };
    const agyRuntime = listed.runtimes.find((r) => r.id === 'antigravity');
    expect(agyRuntime?.defaultModel).toBe('gemini-4-neon');
    expect(agyRuntime?.models?.map((m) => m.id)).toEqual(['gemini-4-neon', 'gemini-helium']);
    expect(listed.profiles[0]).toMatchObject({ id: 'gemini-reviewer', model: 'gemini-4-neon', reasoningEffort: 'medium' });

    // Explicit model overrides backend default
    const started = (await postLoopbackJson(
      url,
      {
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: {
          name: 'start_session',
          arguments: {
            backendId: 'antigravity',
            model: 'gemini-helium',
            reasoningEffort: 'high',
            prompt: 'Analyze performance',
            wait: true,
          },
        },
      },
      authHeader,
    )) as { json: { result: { content: Array<{ text: string }> } } };
    const summary = JSON.parse(started.json.result.content[0]!.text) as {
      subSessionId: string;
      model?: string;
      reasoningEffort?: string;
      output?: string;
    };
    expect(summary.model).toBe('gemini-helium');
    expect(summary.reasoningEffort).toBe('high');
    expect(summary.output).toBe('Ran on gemini-helium');
    expect(runCalls[0]?.model).toBe('gemini-helium');
    expect(runCalls[0]?.reasoningEffort).toBe('high');

    // Retry preserves model & reasoningEffort
    const retried = await orch.retry(summary.subSessionId);
    await orch.waitFor([retried.id], { mode: 'all', timeoutMs: 2_000 });
    expect(retried.model).toBe('gemini-helium');
    expect(retried.reasoningEffort).toBe('high');
    expect(runCalls[1]?.model).toBe('gemini-helium');
    expect(runCalls[1]?.reasoningEffort).toBe('high');

    // Inheriting agent profile model on same backend, but not leaking across different backend overrides
    const inherited = await orch.start({
      parentKey: 'claude:parent-1',
      parentBackendId: 'claude',
      projectPath: '/repo/demo',
      agentId: 'gemini-reviewer',
      prompt: 'Use agent default model',
      origin: 'agent-mcp',
      wait: true,
    });
    expect(inherited.model).toBe('gemini-4-neon');
    expect(inherited.reasoningEffort).toBe('medium');
    expect(runCalls[2]?.model).toBe('gemini-4-neon');

    const crossBackend = await orch.start({
      parentKey: 'claude:parent-1',
      parentBackendId: 'claude',
      projectPath: '/repo/demo',
      agentId: 'gemini-reviewer',
      backendId: 'claude',
      prompt: 'Override backend without leaking antigravity model',
      origin: 'agent-mcp',
      wait: true,
    });
    expect(crossBackend.model).toBeUndefined();
    expect(runCalls[3]?.model).toBeUndefined();
  });
});

describe('resolveAcpModelValue', () => {
  it('matches exact value, display name, provider-prefixed tail, and falls back to raw input', () => {
    const options = [
      { value: 'antigravity/gemini-helium', name: 'Gemini Helium' },
      { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
    ];
    expect(resolveAcpModelValue(options, 'gemini-4-neon')).toBe('gemini-4-neon');
    expect(resolveAcpModelValue(options, 'Gemini Helium')).toBe('antigravity/gemini-helium');
    expect(resolveAcpModelValue(options, 'gemini-helium')).toBe('antigravity/gemini-helium');
    expect(resolveAcpModelValue(options, 'custom-model-v1')).toBe('custom-model-v1');
    expect(resolveAcpModelValue(undefined, '  gemini-helium  ')).toBe('gemini-helium');
  });
});
