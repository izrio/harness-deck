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

  it('CircleMcpServer 暴露 4 个协作工具并严格校验 Bearer Token', async () => {
    const asked: { targetHandle: string; question: string }[] = [];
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
      postFinding: async ({ content }) => ({ ok: true, message: `Posted: ${content}` }),
    });

    const url = await server.ensureStarted();
    try {
      // 未携带 Token 应返回 401
      const unauth = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      expect(unauth.status).toBe(401);

      // 合法 Token 列出 4 个工具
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
    } finally {
      await server.stop();
    }
  });
});
