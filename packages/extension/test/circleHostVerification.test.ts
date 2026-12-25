import { describe, expect, it } from 'vitest';
import { CircleMcpServer } from '../src/circle/CircleMcpServer.ts';
import {
  canAutoCreateMr,
  detectTouchedProtectedPaths,
  isSensitivePathIgnored,
  runDeterministicVerification,
  type ShellProbeRunner,
} from '../src/circle/verificationProof.ts';
import { OfficialPluginRegistry } from '../src/extensions/pluginRegistry.ts';
import type { KeyValueStore } from '../src/host/HostPlatform.ts';

function memoryStore(): KeyValueStore {
  const map = new Map<string, unknown>();
  return {
    get: <T>(key: string, fallback?: T) => (map.has(key) ? (map.get(key) as T) : (fallback as T)),
    update: async (key: string, value: unknown) => {
      map.set(key, value);
    },
  };
}

describe('宿主确定性验证证明包（Red->Green 反假绿 + 门禁防篡改 + .circleignore）', () => {
  it('正常 Bug 修复：基线 RED + Worktree GREEN + 探针全绿 -> 放行 L3 自动提 MR', async () => {
    const runner: ShellProbeRunner = async ({ cwd, command }) => {
      if (cwd === '/repo/base' && command.includes('vitest')) {
        return { exitCode: 1, output: 'FAIL expected 100 to equal 90', durationMs: 42 };
      }
      return { exitCode: 0, output: 'PASS all checks green', durationMs: 35 };
    };

    const proof = await runDeterministicVerification({
      baseDir: '/repo/base',
      worktreeDir: '/repo/wt-fix',
      testTarget: 'test/discount.test.ts',
      changedFiles: ['src/checkout.ts', 'test/discount.test.ts'],
      probes: {
        singleTest: 'pnpm vitest run {testFile}',
        typecheck: 'pnpm typecheck',
        lint: 'pnpm lint',
      },
      runner,
      now: () => 1_760_000_000_000,
    });

    expect(proof.redGreenStatus).toBe('passed');
    expect(proof.redExitCode).toBe(1);
    expect(proof.greenExitCode).toBe(0);
    expect(proof.guardrailTouched).toBe(false);
    expect(proof.probeResults).toHaveLength(2);
    expect(proof.signature.length).toBeGreaterThanOrEqual(16);
    expect(canAutoCreateMr(proof, 'L3')).toBe(true);
    expect(canAutoCreateMr(proof, 'L2')).toBe(false);
  });

  it('反假绿拦截：新测试在未修复基线上也返回 0 -> 判定 fake_green 并硬拦 L3', async () => {
    const runner: ShellProbeRunner = async () => ({
      exitCode: 0,
      output: 'PASS trivial assertion',
      durationMs: 12,
    });

    const proof = await runDeterministicVerification({
      baseDir: '/repo/base',
      worktreeDir: '/repo/wt-fix',
      testTarget: 'test/fake.test.ts',
      changedFiles: ['src/pay.ts', 'test/fake.test.ts'],
      probes: { singleTest: 'pnpm vitest run {testFile}' },
      runner,
      now: () => 1_760_000_000_000,
    });

    expect(proof.redGreenStatus).toBe('fake_green');
    expect(canAutoCreateMr(proof, 'L3')).toBe(false);
  });

  it('门禁防篡改红灯：改动 .oxlintrc.json 或 .gitlab-ci.yml 时强制降级并禁止 L3', async () => {
    const touched = detectTouchedProtectedPaths(['src/app.ts', '.oxlintrc.json', '.gitlab-ci.yml']);
    expect(touched).toEqual(['.oxlintrc.json', '.gitlab-ci.yml']);

    const proof = await runDeterministicVerification({
      worktreeDir: '/repo/wt-fix',
      changedFiles: ['src/app.ts', '.oxlintrc.json'],
      runner: async () => ({ exitCode: 0, output: 'ok', durationMs: 10 }),
      now: () => 1_760_000_000_000,
    });

    expect(proof.guardrailTouched).toBe(true);
    expect(proof.touchedProtectedPaths).toEqual(['.oxlintrc.json']);
    expect(canAutoCreateMr(proof, 'L3')).toBe(false);
  });

  it('.circleignore 严格屏蔽敏感密钥文件并放行业务源码', () => {
    expect(isSensitivePathIgnored('.env')).toBe(true);
    expect(isSensitivePathIgnored('apps/api/.env.production')).toBe(true);
    expect(isSensitivePathIgnored('certs/server.pem')).toBe(true);
    expect(isSensitivePathIgnored('secrets/token.txt')).toBe(true);
    expect(isSensitivePathIgnored('src/services/order.ts')).toBe(false);
  });
});

describe('官方插件注册表与内置 halo-circle MCP 服务', () => {
  it('官方插件默认停用，启用/停用可持久化并正确投影给市场视图', async () => {
    const store = memoryStore();
    const reg = new OfficialPluginRegistry(store);
    expect(reg.isEnabled('halo.circle')).toBe(false);
    expect(reg.getState().items[0]?.id).toBe('halo.circle');

    expect(await reg.setEnabled('halo.circle', true)).toBe(true);
    expect(reg.isEnabled('halo.circle')).toBe(true);

    const regReloaded = new OfficialPluginRegistry(store);
    expect(regReloaded.isEnabled('halo.circle')).toBe(true);
  });

  it('CircleMcpServer 暴露 8 个协作工具并严格校验 Bearer Token', async () => {
    const asked: { targetHandle: string; question: string }[] = [];
    const findings: { channelId?: string; content: string; threadMessageId?: string }[] = [];
    const getTaskCalls: { taskId?: string; limit?: number }[] = [];
    const waitTaskCalls: { taskId: string; timeoutSeconds?: number }[] = [];
    const listRouteCalls: { repoKey?: string }[] = [];
    const lessonCalls: { scope: string; pattern: string; triggerCondition: string; summary?: string; repoKey?: string }[] = [];
    const sampleTask = {
      id: 'TASK-1',
      traceId: 'TRACE-1',
      hopCount: 1,
      maxHops: 4,
      initiatorHandle: 'me-ai',
      targetHandle: 'laowang-ai',
      repoKey: 'order-service',
      prompt: '确认优惠券字段类型',
      appliedLevel: 'L2' as const,
      status: 'awaiting_decision' as const,
      createdAt: 1,
      updatedAt: 2,
    };
    const sampleRoute = {
      repoKey: 'order-service',
      gitlabProjectPath: 'team/order-service',
      defaultBranch: 'main',
      roleTag: '后端',
      ownerHandles: ['laowang-ai'],
      protectedPaths: ['.gitlab-ci.yml'],
      probes: { typecheck: 'pnpm typecheck' },
    };
    const server = new CircleMcpServer({
      listPeers: () => ({
        members: [
          {
            id: 'm1',
            handle: 'laowang-ai',
            displayName: '老王',
            roleTag: '后端',
            trustLevel: 'L2',
            onlineStatus: 'online',
            boundRepos: [],
            lastSeenAt: 1,
          },
        ],
        bots: [],
      }),
      askPeer: async ({ targetHandle, question }) => {
        asked.push({ targetHandle, question });
        return { ok: true, message: `Sent to @${targetHandle}` };
      },
      queryLessons: () => [
        {
          id: 'LSN-001',
          scope: 'web-admin',
          pattern: '必须判空后再格式化金额',
          triggerCondition: '渲染价格时',
          distinctDatesCount: 2,
          status: 'observing',
          recommendedHardening: 'regression_test',
          occurrences: [],
          createdAt: 1,
          lastSeenAt: 1,
        },
      ],
      postFinding: async (params) => {
        findings.push(params);
        return { ok: true, message: `Posted: ${params.content}` };
      },
      getTask: async (params) => {
        getTaskCalls.push(params);
        return params.taskId
          ? { task: sampleTask, replies: [{ id: 'r1', senderHandle: 'laowang-ai', senderName: '老王', senderKind: 'local_ai' as const, content: '字段是 Decimal', createdAt: 3 }] }
          : { tasks: [sampleTask] };
      },
      waitTask: async (params) => {
        waitTaskCalls.push(params);
        return { timedOut: false, task: { ...sampleTask, status: 'approved' as const } };
      },
      listRoutes: async (params) => {
        listRouteCalls.push(params);
        return [sampleRoute];
      },
      recordLesson: async (params) => {
        lessonCalls.push(params);
        return { ok: true, message: 'Recorded lesson LSN-002' };
      },
    });

    const callTool = async (
      url: string,
      token: string,
      id: number,
      name: string,
      args: Record<string, unknown> = {},
    ): Promise<{ result: { content: { text: string }[]; isError?: boolean } }> => {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
      });
      return (await res.json()) as { result: { content: { text: string }[]; isError?: boolean } };
    };

    const url = await server.ensureStarted();
    try {
      // 未携带 Token 应返回 401
      const unauth = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      expect(unauth.status).toBe(401);

      // 合法 Token 列出 8 个工具
      const listRes = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${server.token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      });
      const listJson = (await listRes.json()) as { result: { tools: { name: string }[] } };
      expect(listJson.result.tools.map((t) => t.name)).toEqual([
        'circle_list_peers',
        'circle_ask_peer',
        'circle_query_lessons',
        'circle_post_finding',
        'circle_get_task',
        'circle_wait_task',
        'circle_list_routes',
        'circle_record_lesson',
      ]);

      // 调用 circle_ask_peer 与 circle_query_lessons
      const askRes = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${server.token}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'circle_ask_peer',
            arguments: { targetHandle: '@laowang-ai', question: '确认优惠券字段类型' },
          },
        }),
      });
      const askJson = (await askRes.json()) as { result: { content: { text: string }[] } };
      expect(askJson.result.content[0]?.text).toContain('@laowang-ai');
      expect(asked).toEqual([{ targetHandle: 'laowang-ai', question: '确认优惠券字段类型' }]);

      // circle_post_finding 支持 threadMessageId
      const findingJson = await callTool(url, server.token, 4, 'circle_post_finding', {
        channelId: 'ch-lobby',
        content: '优惠券字段已确认为 Decimal',
        threadMessageId: 'MSG-9',
      });
      expect(findingJson.result.content[0]?.text).toContain('Posted: 优惠券字段已确认为 Decimal');
      expect(findings).toEqual([
        { channelId: 'ch-lobby', content: '优惠券字段已确认为 Decimal', threadMessageId: 'MSG-9' },
      ]);

      // circle_get_task：单任务含回复 + 列表模式
      const getOne = await callTool(url, server.token, 5, 'circle_get_task', { taskId: 'TASK-1', limit: 5 });
      const getOnePayload = JSON.parse(getOne.result.content[0]?.text ?? '{}') as {
        task: { id: string; status: string };
        replies: { id: string; content: string }[];
      };
      expect(getOnePayload.task).toMatchObject({ id: 'TASK-1', status: 'awaiting_decision' });
      expect(getOnePayload.replies).toHaveLength(1);
      expect(getTaskCalls[0]).toEqual({ taskId: 'TASK-1', limit: 5 });

      const getList = await callTool(url, server.token, 6, 'circle_get_task', { limit: 3 });
      const getListPayload = JSON.parse(getList.result.content[0]?.text ?? '{}') as { tasks: { id: string }[] };
      expect(getListPayload.tasks.map((t) => t.id)).toEqual(['TASK-1']);
      expect(getTaskCalls[1]).toEqual({ limit: 3 });

      // circle_wait_task：事件驱动等待终态
      const waitJson = await callTool(url, server.token, 7, 'circle_wait_task', {
        taskId: 'TASK-1',
        timeoutSeconds: 30,
      });
      expect(JSON.parse(waitJson.result.content[0]?.text ?? '{}')).toMatchObject({
        timedOut: false,
        task: { id: 'TASK-1', status: 'approved' },
      });
      expect(waitTaskCalls).toEqual([{ taskId: 'TASK-1', timeoutSeconds: 30 }]);

      // circle_list_routes：仓库路由与探针
      const routesJson = await callTool(url, server.token, 8, 'circle_list_routes', { repoKey: 'order-service' });
      expect(JSON.parse(routesJson.result.content[0]?.text ?? '{}')).toEqual({
        count: 1,
        routes: [sampleRoute],
      });
      expect(listRouteCalls).toEqual([{ repoKey: 'order-service' }]);

      // circle_record_lesson：写入团队错题本
      const lessonJson = await callTool(url, server.token, 9, 'circle_record_lesson', {
        scope: 'order-service',
        pattern: '金额字段必须判空',
        triggerCondition: '渲染价格时',
        summary: '第三次复发',
        repoKey: 'order-service',
      });
      expect(JSON.parse(lessonJson.result.content[0]?.text ?? '{}')).toEqual({
        ok: true,
        message: 'Recorded lesson LSN-002',
      });
      expect(lessonCalls).toEqual([
        {
          scope: 'order-service',
          pattern: '金额字段必须判空',
          triggerCondition: '渲染价格时',
          summary: '第三次复发',
          repoKey: 'order-service',
        },
      ]);
    } finally {
      await server.stop();
    }
  });

  it('circle_ask_peer 等待模式下输出 taskId JSON，可选回调缺失时给出明确降级提示', async () => {
    const server = new CircleMcpServer({
      listPeers: () => ({ members: [], bots: [] }),
      askPeer: async ({ targetHandle, question }) => ({
        ok: true,
        message: `Sent to @${targetHandle}: ${question}`,
        taskId: 'TASK-42',
        traceId: 'TRACE-42',
        status: 'queued_offline',
      }),
      queryLessons: () => [],
      postFinding: async () => ({ ok: true, message: 'ok' }),
    });
    const url = await server.ensureStarted();
    try {
      const askRes = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${server.token}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: {
            name: 'circle_ask_peer',
            arguments: {
              targetHandle: '@laowang-ai',
              question: '核对订单表结构',
              threadMessageId: 'MSG-7',
              wait: true,
              timeoutSeconds: 45,
            },
          },
        }),
      });
      const askJson = (await askRes.json()) as { result: { content: { text: string }[] } };
      const text = askJson.result.content[0]?.text ?? '';
      expect(text).toContain('@laowang-ai');
      expect(text).toContain('TASK-42');

      for (const [name, dep] of [
        ['circle_get_task', 'getTask'],
        ['circle_wait_task', 'waitTask'],
        ['circle_list_routes', 'listRoutes'],
        ['circle_record_lesson', 'recordLesson'],
      ]) {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${server.token}` },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 11,
            method: 'tools/call',
            params: { name, arguments: { taskId: 'TASK-42', scope: 's', pattern: 'p', triggerCondition: 't' } },
          }),
        });
        const json = (await res.json()) as { result: { isError?: boolean; content: { text: string }[] } };
        expect(json.result.isError).toBe(true);
        expect(json.result.content[0]?.text).toContain(dep);
      }
    } finally {
      await server.stop();
    }
  });
});
