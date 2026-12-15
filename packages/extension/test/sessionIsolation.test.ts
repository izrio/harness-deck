import { mkdtemp, stat, utimes, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HostToWebview, McpServerConfig, ProviderConfig } from '@harness-deck/shared';
import {
  CLAUDE_PROFILE,
  CODEBUDDY_PROFILE,
  DSH_PROFILE,
  PI_PROFILE,
  ZCODE_PROFILE,
} from '../src/backend/profiles.ts';
import type { ClaudeLink } from '../src/claude/connection.ts';
import { ClaudeController } from '../src/claude/ClaudeController.ts';
import type { CodebuddyLink } from '../src/codebuddy/connection.ts';
import { CodebuddyController } from '../src/codebuddy/CodebuddyController.ts';
import type { CodexLink } from '../src/codex/connection.ts';
import { CodexController } from '../src/codex/CodexController.ts';
import { cleanupStaleLaunchFiles, prepareBackendLaunch } from '../src/extensions/mcpService.ts';
import type { KeyValueStore } from '../src/host/HostPlatform.ts';
import { WorkbenchHub } from '../src/hub/WorkbenchHub.ts';
import type { UnattendedRunner } from '../src/hub/UnattendedRunner.ts';
import type { PiLink } from '../src/pi/connection.ts';
import { PiController } from '../src/pi/PiController.ts';
import { ProviderProxy } from '../src/providers/ProviderProxy.ts';
import { nextGlobalDraftId } from '../src/vm/draftId.ts';
import type { ZcodeLink } from '../src/zcode/connection.ts';
import { ZcodeController } from '../src/zcode/ZcodeController.ts';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

function createMemoryStore(): KeyValueStore {
  const data = new Map<string, unknown>();
  return {
    get: <T>(key: string, fallback?: T) => (data.has(key) ? (data.get(key) as T) : (fallback as T)),
    update: async (key: string, value: unknown) => {
      if (value === undefined) data.delete(key);
      else data.set(key, value);
    },
  };
}

describe('生产级多智能体会话底层隔离（对标 Kettu）', () => {
  it('进程级草稿 ID 生成器跨控制器全局唯一，杜绝 pending:1 键冲突', () => {
    const ids = new Set([nextGlobalDraftId(), nextGlobalDraftId(), nextGlobalDraftId()]);
    expect(ids.size).toBe(3);
    for (const id of ids) {
      expect(id.startsWith('pending:')).toBe(true);
    }
  });

  it('prepareBackendLaunch 按次写入独立 0600 MCP 配置文件，互不覆盖，cleanup 与过期清扫精确回收', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hd-iso-mcp-'));
    tempDirs.push(dir);

    const mcpServers: McpServerConfig[] = [
      {
        id: 'demo-mcp',
        name: 'demo-mcp',
        transport: 'stdio',
        command: 'node',
        args: ['-e', '0'],
        enabled: true,
        agents: ['claude', 'codebuddy', 'pi', 'dsh', 'zcode'],
      },
    ];

    const [c1, c2, p1, d1, z1] = await Promise.all([
      prepareBackendLaunch({ storageRoot: dir, profile: CLAUDE_PROFILE, skills: [], mcpServers }),
      prepareBackendLaunch({ storageRoot: dir, profile: CLAUDE_PROFILE, skills: [], mcpServers }),
      prepareBackendLaunch({ storageRoot: dir, profile: PI_PROFILE, skills: [], mcpServers }),
      prepareBackendLaunch({ storageRoot: dir, profile: DSH_PROFILE, skills: [], mcpServers }),
      prepareBackendLaunch({ storageRoot: dir, profile: ZCODE_PROFILE, skills: [], mcpServers }),
    ]);

    const claudePath1 = c1.extraArgs[c1.extraArgs.indexOf('--mcp-config') + 1]!;
    const claudePath2 = c2.extraArgs[c2.extraArgs.indexOf('--mcp-config') + 1]!;
    expect(claudePath1).not.toBe(claudePath2);
    expect(claudePath1.endsWith('claude.mcp.json')).toBe(true);
    expect(claudePath2.endsWith('claude.mcp.json')).toBe(true);
    expect(p1.extraArgs[p1.extraArgs.indexOf('--extension') + 1]!.endsWith('pi.mcp.extension.mjs')).toBe(true);
    expect(d1.launcherArgs[d1.launcherArgs.indexOf('--patch') + 1]!.endsWith('dsh.patch.yml')).toBe(true);
    expect(z1.zcodeSettingsPath?.endsWith('zcode.setting.json')).toBe(true);

    // 清理第一个启动配置绝不影响并行中的第二个配置
    await c1.cleanup?.();
    await expect(stat(claudePath1)).rejects.toThrow();
    await expect(stat(claudePath2)).resolves.toBeTruthy();

    // 将第二个启动目录时间戳回拨为 48 小时前，验证启动清扫会回收过期目录但保留新鲜目录
    const staleDir = join(claudePath2, '..');
    const oldTime = new Date(Date.now() - 48 * 3600 * 1000);
    await utimes(staleDir, oldTime, oldTime);
    await cleanupStaleLaunchFiles(dir, 24 * 3600 * 1000);
    await expect(stat(claudePath2)).rejects.toThrow();
    await expect(stat(z1.zcodeSettingsPath!)).resolves.toBeTruthy();

    await Promise.all([p1.cleanup?.(), d1.cleanup?.(), z1.cleanup?.()]);
  });

  it('ProviderProxy 按作用域颁发独立加密令牌：同作用域放行、跨作用域 403、吊销后 401', async () => {
    const provider: ProviderConfig = {
      id: 'demo-prov',
      name: 'Demo Provider',
      openaiChatUrl: 'https://upstream.example.test/v1',
      models: [{ id: 'demo-model', name: 'Demo' }],
      defaultModel: 'demo-model',
      boundBackendIds: ['claude'],
    };

    const proxy = new ProviderProxy({
      getProvider: (id) => (id === provider.id ? provider : undefined),
      getApiKey: async () => 'sk-real-secret-key',
      fetchImpl: async () =>
        new Response(JSON.stringify({ id: 'ok', choices: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });

    try {
      const origin = await proxy.ensureStarted();
      const tokenA = proxy.issueScopeToken('claude::sess-a');
      const tokenB = proxy.issueScopeToken('claude::sess-b');

      // 1. 合法作用域令牌访问自己作用域 -> 200
      const okRes = await fetch(
        `${origin}/s/${encodeURIComponent('claude::sess-a')}/p/demo-prov/openai-chat/chat/completions`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${tokenA}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'demo-model', messages: [] }),
        },
      );
      expect(okRes.status).toBe(200);

      // 2. 令牌 A 尝试访问会话 B 的作用域 -> 403 Forbidden
      const crossScopeRes = await fetch(
        `${origin}/s/${encodeURIComponent('claude::sess-b')}/p/demo-prov/openai-chat/chat/completions`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${tokenA}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'demo-model', messages: [] }),
        },
      );
      expect(crossScopeRes.status).toBe(403);

      // 3. 作用域令牌访问无作用域路由 /p/... -> 403 Forbidden
      const unscopedRes = await fetch(`${origin}/p/demo-prov/openai-chat/chat/completions`, {
        method: 'POST',
        headers: { 'x-api-key': tokenB, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'demo-model', messages: [] }),
      });
      expect(unscopedRes.status).toBe(403);

      // 4. 吊销令牌后 -> 401 Unauthorized
      proxy.revokeScopeToken(tokenA);
      const revokedRes = await fetch(
        `${origin}/s/${encodeURIComponent('claude::sess-a')}/p/demo-prov/openai-chat/chat/completions`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${tokenA}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'demo-model', messages: [] }),
        },
      );
      expect(revokedRes.status).toBe(401);
    } finally {
      await proxy.dispose();
    }
  });

  it('CodexController：排队消息坚守原会话 CWD，且多会话无 threadId 审批严格 fail-closed', async () => {
    const turnStarts: Array<Record<string, unknown>> = [];
    const link: CodexLink = {
      request: async <T = unknown>(method: string, params?: unknown): Promise<T> => {
        if (method === 'thread/start') {
          const idx = turnStarts.length + 1;
          return { thread: { id: `th-${idx}` } } as T;
        }
        if (method === 'turn/start') {
          turnStarts.push((params ?? {}) as Record<string, unknown>);
          return { turn: { id: `turn-${turnStarts.length}` } } as T;
        }
        return {} as T;
      },
      notify: () => undefined,
    };

    const controller = new CodexController({
      workspacePath: '/repo/alpha',
      restartRuntime: () => undefined,
      loadActiveSessionId: () => undefined,
      saveActiveSessionId: () => undefined,
      loadSessions: () => [],
      saveSessions: () => undefined,
      post: () => undefined,
      isVisible: () => true,
      log: () => undefined,
      openExternal: () => undefined,
      showLogs: () => undefined,
    });
    controller.setLink(link);

    // 在 /repo/alpha 创建会话 th-1 并排队第二条消息
    await controller.send('first turn in alpha');
    await controller.send('queued second turn in alpha');
    expect(turnStarts).toHaveLength(1);
    expect(turnStarts[0]?.cwd).toBe('/repo/alpha');

    // 切工作区到 /repo/beta 并创建第二个会话，触发 th-1 结束排空队列
    controller.setWorkspace('/repo/beta', { skipAutoOpen: true });
    await controller.send('turn in beta');
    expect(turnStarts[1]?.cwd).toBe('/repo/beta');

    // th-1 结束回合，drainQueue 派发的第二条消息必须仍使用 /repo/alpha 而非 /repo/beta
    controller.onNotification('turn/completed', { threadId: 'th-1', turn: { id: 'turn-1', status: 'completed' } });
    await Promise.resolve();
    await Promise.resolve();
    expect(turnStarts).toHaveLength(3);
    expect(turnStarts[2]?.threadId).toBe('th-1');
    expect(turnStarts[2]?.cwd).toBe('/repo/alpha');

    // 此时存在两个并行运行/投影的线程：缺少 threadId 的审批必须直接 decline（fail-closed）
    const res = await controller.onAgentRequest('item/commandExecution/requestApproval', { command: 'rm -rf /' }, 99);
    expect(res).toEqual({ decision: 'decline' });
    controller.dispose();
  });

  it('ZcodeController：多会话并行时缺少 sessionId 的权限请求严格 fail-closed 拒绝', async () => {
    let createdSeq = 0;
    const link: ZcodeLink = {
      request: async <T = unknown>(method: string): Promise<T> => {
        if (method === 'session/create') return { sessionId: `zc-${++createdSeq}` } as T;
        return {} as T;
      },
      notify: () => undefined,
    };

    const controller = new ZcodeController({
      workspacePath: '/repo/a',
      restartRuntime: () => undefined,
      loadActiveSessionId: () => undefined,
      saveActiveSessionId: () => undefined,
      loadSessions: () => [],
      saveSessions: () => undefined,
      post: () => undefined,
      isVisible: () => true,
      log: () => undefined,
      openExternal: () => undefined,
      showLogs: () => undefined,
    });
    controller.setLink(link);

    await controller.send('task 1');
    await controller.handle({ type: 'newSession', payload: {} });
    await controller.send('task 2');

    // 两个会话都在运行：缺少 sessionId 的权限审批不能落到 activeId，必须直接 deny
    const decision = await controller.onAgentRequest('interaction/requestPermission', { toolName: 'Bash' });
    expect(decision).toEqual({ decision: 'deny' });
    controller.dispose();
  });

  it('ClaudeController & CodebuddyController：重连已绑定会话时坚守原 sessionCwds，不被新工作区覆盖', async () => {
    const claudeCwds: string[] = [];
    let claudeOnExit: ((code: number | null, signal: NodeJS.Signals | null, stderr: string) => void) | undefined;
    const claudeCtrl = new ClaudeController({
      workspacePath: '/repo/one',
      restartRuntime: () => undefined,
      loadActiveSessionId: () => undefined,
      saveActiveSessionId: () => undefined,
      loadSessions: () => [],
      saveSessions: () => undefined,
      post: () => undefined,
      isVisible: () => true,
      log: () => undefined,
      openExternal: () => undefined,
      showLogs: () => undefined,
    });
    claudeCtrl.setSpawner(async (params) => {
      claudeCwds.push(params.cwd);
      claudeOnExit = params.onExit;
      const fakeLink: ClaudeLink = {
        running: true,
        sendUserMessage: () => {
          params.onEvent({ type: 'system', subtype: 'init', session_id: 'cl-sess-1' });
          params.onEvent({ type: 'result', subtype: 'success', session_id: 'cl-sess-1' });
        },
        sendControlRequest: async <T = unknown>(): Promise<T> => ({}) as T,
        dispose: async () => undefined,
      };
      return fakeLink;
    });
    await claudeCtrl.send('hello claude');
    // 模拟进程退出后切换工作区再向原会话发消息
    claudeOnExit?.(0, null, '');
    claudeCtrl.setWorkspace('/repo/two', { skipAutoOpen: true });
    await claudeCtrl.handle({ type: 'switchSession', payload: { sessionId: 'cl-sess-1' } });
    await claudeCtrl.send('follow up in original repo');
    expect(claudeCwds).toEqual(['/repo/one', '/repo/one']);
    claudeCtrl.dispose();

    const cbCwds: string[] = [];
    let cbOnExit: ((code: number | null, signal: NodeJS.Signals | null, stderr: string) => void) | undefined;
    const cbCtrl = new CodebuddyController({
      workspacePath: '/repo/cb-one',
      restartRuntime: () => undefined,
      loadActiveSessionId: () => undefined,
      saveActiveSessionId: () => undefined,
      loadSessions: () => [],
      saveSessions: () => undefined,
      post: () => undefined,
      isVisible: () => true,
      log: () => undefined,
      openExternal: () => undefined,
      showLogs: () => undefined,
    });
    cbCtrl.setSpawner(async (params) => {
      cbCwds.push(params.cwd);
      cbOnExit = params.onExit;
      const fakeLink: CodebuddyLink = {
        running: true,
        sendUserMessage: () => {
          params.onEvent({ type: 'system', subtype: 'init', session_id: 'cb-sess-1' });
          params.onEvent({ type: 'result', subtype: 'success', session_id: 'cb-sess-1' });
        },
        sendControlRequest: async <T = unknown>(): Promise<T> => ({}) as T,
        dispose: async () => undefined,
      };
      return fakeLink;
    });
    await cbCtrl.send('hello codebuddy');
    cbOnExit?.(0, null, '');
    cbCtrl.setWorkspace('/repo/cb-two', { skipAutoOpen: true });
    await cbCtrl.handle({ type: 'switchSession', payload: { sessionId: 'cb-sess-1' } });
    await cbCtrl.send('follow up codebuddy');
    expect(cbCwds).toEqual(['/repo/cb-one', '/repo/cb-one']);
    cbCtrl.dispose();
  });

  it('PiController：按会话独占进程支持双工作区真正并行流式输出与定向中断', async () => {
    const spawned: Array<{
      cwd: string;
      sessionId: string;
      onEvent: (event: Record<string, unknown>) => void;
      aborted: boolean;
      disposed: boolean;
    }> = [];
    let seq = 0;

    const controller = new PiController({
      workspacePath: '/repo/pi-a',
      restartRuntime: () => undefined,
      loadActiveSessionId: () => undefined,
      saveActiveSessionId: () => undefined,
      loadSessions: () => [],
      saveSessions: () => undefined,
      post: () => undefined,
      isVisible: () => true,
      log: () => undefined,
      openExternal: () => undefined,
      showLogs: () => undefined,
    });

    controller.setSpawner(async (params) => {
      const sid = params.sessionId ?? `pi-sess-${++seq}`;
      const record = { cwd: params.cwd, sessionId: sid, onEvent: params.onEvent, aborted: false, disposed: false };
      spawned.push(record);
      const link: PiLink = {
        running: true,
        request: async <T = unknown>(type: string): Promise<T> => {
          if (type === 'abort') record.aborted = true;
          if (type === 'get_state') return { sessionId: sid } as T;
          return {} as T;
        },
        sendUiResponse: () => undefined,
        dispose: async () => {
          record.disposed = true;
        },
      };
      return {
        link,
        initialState: { sessionId: sid },
        dispose: async () => {
          record.disposed = true;
        },
      };
    });

    // 会话 1 在 /repo/pi-a 启动流式回复
    await controller.send('build feature A');
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.cwd).toBe('/repo/pi-a');
    spawned[0]!.onEvent({ type: 'agent_start' });
    spawned[0]!.onEvent({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Alpha output' } });

    // 切工作区到 /repo/pi-b 开新标签并发送消息 -> 独立拉起第二个进程，绝不重启/打断会话 1
    controller.setWorkspace('/repo/pi-b', { skipAutoOpen: true });
    await controller.handle({ type: 'newSession', payload: {} });
    await controller.send('build feature B');
    expect(spawned).toHaveLength(2);
    expect(spawned[1]!.cwd).toBe('/repo/pi-b');
    spawned[1]!.onEvent({ type: 'agent_start' });
    spawned[1]!.onEvent({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Beta output' } });

    // 两个会话同时运行且内容严格隔离
    expect(controller.isSessionRunning('pi-sess-1')).toBe(true);
    expect(controller.isSessionRunning('pi-sess-2')).toBe(true);
    expect(controller.latestAssistantText('pi-sess-1')).toBe('Alpha output');
    expect(controller.latestAssistantText('pi-sess-2')).toBe('Beta output');

    // 中断当前激活的会话 2，仅会话 2 收到 abort，会话 1 不受影响
    await controller.handle({ type: 'interrupt', payload: {} });
    expect(spawned[1]!.aborted).toBe(true);
    expect(spawned[0]!.aborted).toBe(false);
    expect(controller.isSessionRunning('pi-sess-1')).toBe(true);
    expect(controller.isSessionRunning('pi-sess-2')).toBe(false);

    controller.dispose();
  });

  it('WorkbenchHub：定时看板任务绝不抢占前台繁忙会话，且隐藏会话按 backendId 作用域隔离', async () => {
    const store = createMemoryStore();
    let resolveStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    const startProgrammaticSession = vi.fn(async () => {
      resolveStarted();
      return 'task-sess-1';
    });
    const switchProjectAndBackend = vi.fn(async () => undefined);
    let foregroundRunning = true;

    const fakeRunner = {
      run: vi.fn(async (req) => {
        req.onSessionCreated('shared-sid-1');
        return { status: 'succeeded' as const, sessionId: 'shared-sid-1', output: 'done' };
      }),
    } as unknown as UnattendedRunner;

    let fakeNow = 1_700_000_000_000;
    const hub = new WorkbenchHub({
      globalState: store,
      runner: fakeRunner,
      now: () => fakeNow,
      locale: () => 'zh',
      isWorkspaceTrusted: () => true,
      isWebviewVisible: () => true,
      openFile: async () => undefined,
      openDiff: async () => undefined,
      confirm: async () => true,
      workspacePath: () => '/repo/main',
      projects: () => ({ currentPath: '/repo/main', recent: [], configs: {} }),
      profiles: () => [CLAUDE_PROFILE, CODEBUDDY_PROFILE],
      schedulePermission: () => 'read-only',
      activeContext: () => ({
        backendId: 'claude',
        backendName: 'Claude',
        workspacePath: '/repo/main',
        snapshot: {
          runtime: { kind: 'connected', version: '1.0.0', newerThanTested: false },
          connection: 'connected',
          sessions: [],
          tabs: { items: [], active: '' },
          session: { id: 'fg-1', title: 'FG', running: foregroundRunning, hasOlder: false, loadingOlder: false, sync: 'live' },
          items: [],
          models: { options: [] },
          interactions: [],
          permissions: { options: [] },
          workspace: { dirtyFiles: 0 },
          context: { includeActiveByDefault: true, pinned: [] },
          commands: [],
          locale: 'zh',
          appearance: {},
          backends: { items: [], active: 'claude' },
        },
        crossProjectSessions: [],
        latestAssistantText: () => undefined,
      }),
      liveContexts: () => [],
      backendContext: () => undefined,
      switchProjectAndBackend,
      startProgrammaticSession,
      switchSessionInActive: async () => undefined,
      openNewSessionInActive: async () => undefined,
      post: (_m: HostToWebview) => undefined,
      focusView: async () => undefined,
      openPanel: () => undefined,
      log: () => undefined,
    });

    // 1. 创建定时看板任务（立刻到期）
    await hub.handleMessage({
      type: 'createTask',
      payload: {
        title: 'Scheduled Kanban',
        prompt: 'run check',
        projectPath: '/repo/main',
        backendId: 'claude',
        autoStart: false,
        schedule: { kind: 'once', runAt: fakeNow + 1_000 },
      },
    });

    // 推进时钟至任务到期：前台会话运行中时，tickSchedules 不得抢占前台
    fakeNow += 2_000;
    await hub.tickSchedules();
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    expect(startProgrammaticSession).not.toHaveBeenCalled();

    // 前台空闲后，tickSchedules 正常派发任务
    foregroundRunning = false;
    await hub.tickSchedules();
    await startedPromise;
    expect(startProgrammaticSession).toHaveBeenCalledTimes(1);

    // 2. 创建并执行定时规则（backendId = claude），验证隐藏标记仅隔离 claude:shared-sid-1，不误伤 codebuddy:shared-sid-1
    await hub.handleMessage({
      type: 'upsertSchedule',
      payload: {
        name: 'Daily Audit',
        prompt: 'audit',
        backendId: 'claude',
        projectPath: '/repo/main',
        frequency: { kind: 'daily', time: '09:00' },
        enabled: true,
      },
    });
    const ruleId = hub.state().schedules[0]!.id;
    await hub.executeScheduleRule(ruleId, 'manual');
    expect(hub.isHiddenSession('shared-sid-1', 'claude')).toBe(true);
    expect(hub.isHiddenSession('shared-sid-1', 'codebuddy')).toBe(false);

    hub.dispose();
  });
});
