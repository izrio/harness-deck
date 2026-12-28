import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { ScheduleRule } from '@harness-deck/shared';
import {
  AutomationEventBus,
  verifyWebhookSignature,
  type AutomationTriggerEvent,
} from '../src/hub/AutomationEventBus.ts';
import {
  beginScheduleRun,
  findDueRules,
  findMatchingEventRules,
  finishScheduleRun,
  hasActionableFindings,
  parseStoredScheduleData,
  shouldNotifyForRule,
  toggleScheduleRule,
  upsertScheduleRule,
} from '../src/hub/ScheduleEngine.ts';

const NOW = 1_760_000_000_000;

function makeEventRule(overrides: Partial<ScheduleRule> = {}): ScheduleRule {
  return {
    id: 'ev-1',
    name: 'PR Review Bot',
    prompt: 'Review changes',
    frequency: { kind: 'daily', time: '09:00' },
    backendId: 'dsh',
    projectPath: '/repo/alpha',
    enabled: true,
    trigger: { kind: 'event', source: 'webhook' },
    notifyPolicy: 'always',
    createdAt: NOW,
    runs: [],
    ...overrides,
  };
}

describe('ScheduleEngine — 事件驱动与向后兼容', () => {
  it('无缝归一化缺少 trigger 与 notifyPolicy 的旧版规则', () => {
    const legacyRaw = {
      rules: [
        {
          id: 'legacy-1',
          name: '老版本晨报',
          prompt: '总结昨日改动',
          frequency: { kind: 'daily', time: '09:00' },
          backendId: 'dsh',
          projectPath: '/repo/alpha/',
          enabled: true,
          createdAt: NOW - 10_000,
          runs: [],
        },
      ],
      hiddenSessionIds: ['hs-1'],
    };

    const parsed = parseStoredScheduleData(legacyRaw, NOW, 'interrupted');
    expect(parsed.rules).toHaveLength(1);
    const rule = parsed.rules[0]!;
    expect(rule.trigger).toEqual({ kind: 'schedule' });
    expect(rule.notifyPolicy).toBe('always');
    expect(rule.nextRunAt).toBeTypeOf('number');
    expect(rule.projectPath).toBe('/repo/alpha');
    expect(parsed.hiddenSessionIds).toEqual(['hs-1']);
  });

  it('事件驱动规则不设置 nextRunAt、保留 frequency 且不被定时器命中', () => {
    const { rules, rule } = upsertScheduleRule(
      [],
      {
        id: 'ev-once',
        name: 'CI Failure Watcher',
        prompt: 'Analyze CI failure',
        frequency: { kind: 'once', runAt: NOW - 5_000 },
        backendId: 'dsh',
        projectPath: '/repo/alpha',
        enabled: true,
        trigger: { kind: 'event', source: 'ci-failure', branchFilter: 'main' },
        notifyPolicy: 'on-findings',
      },
      NOW,
    );

    expect(rule.enabled).toBe(true);
    expect(rule.nextRunAt).toBeUndefined();
    expect(rule.frequency).toEqual({ kind: 'once', runAt: NOW - 5_000 });
    expect(rule.trigger).toEqual({ kind: 'event', source: 'ci-failure', branchFilter: 'main' });
    expect(rule.notifyPolicy).toBe('on-findings');

    // 即使人工塞入过期 nextRunAt，findDueRules 也会跳过事件规则
    const withStaleNext: ScheduleRule[] = [{ ...rule, nextRunAt: NOW - 1_000 }];
    expect(findDueRules(withStaleNext, NOW, new Set())).toEqual([]);

    // 切换开关后事件规则仍保持 nextRunAt === undefined
    const disabled = toggleScheduleRule(rules, 'ev-once', false, NOW);
    expect(disabled[0]?.enabled).toBe(false);
    expect(disabled[0]?.nextRunAt).toBeUndefined();
    const reEnabled = toggleScheduleRule(disabled, 'ev-once', true, NOW);
    expect(reEnabled[0]?.enabled).toBe(true);
    expect(reEnabled[0]?.nextRunAt).toBeUndefined();

    // parseStoredScheduleData 恢复事件规则时同样清除 nextRunAt 且保留 enabled
    const restored = parseStoredScheduleData({ rules: withStaleNext, hiddenSessionIds: [] }, NOW, 'interrupted');
    expect(restored.rules[0]?.enabled).toBe(true);
    expect(restored.rules[0]?.nextRunAt).toBeUndefined();
  });

  it('beginScheduleRun / finishScheduleRun 支持 event 触发与三种 notifyPolicy', () => {
    const baseRules: ScheduleRule[] = [
      makeEventRule({ id: 'r-always', notifyPolicy: 'always', frequency: { kind: 'once', runAt: NOW - 1 } }),
      makeEventRule({ id: 'r-findings', notifyPolicy: 'on-findings' }),
      makeEventRule({ id: 'r-silent', notifyPolicy: 'silent' }),
    ];

    // 1. always + 无发现仍标未读；event 触发不关闭 once 规则
    let step = beginScheduleRun(baseRules, 'r-always', NOW, 'event', 'Webhook push');
    expect(step.run?.trigger).toBe('event');
    expect(step.run?.eventSummary).toBe('Webhook push');
    expect(step.rules.find((r) => r.id === 'r-always')?.enabled).toBe(true);
    let finished = finishScheduleRun(step.rules, 'r-always', step.run!.id, {
      status: 'succeeded',
      endedAt: NOW + 1_000,
      output: 'NO_FINDINGS',
    });
    expect(finished.find((r) => r.id === 'r-always')?.runs[0]?.hasFindings).toBe(false);
    expect(finished.find((r) => r.id === 'r-always')?.runs[0]?.unread).toBe(true);

    // 2. on-findings + 无发现 -> 不标未读；有发现或失败 -> 标未读
    step = beginScheduleRun(finished, 'r-findings', NOW + 2_000, 'event', 'CI failed');
    finished = finishScheduleRun(step.rules, 'r-findings', step.run!.id, {
      status: 'succeeded',
      endedAt: NOW + 3_000,
      output: '巡检完成：无发现',
    });
    expect(finished.find((r) => r.id === 'r-findings')?.runs[0]?.hasFindings).toBe(false);
    expect(finished.find((r) => r.id === 'r-findings')?.runs[0]?.unread).toBeUndefined();

    step = beginScheduleRun(finished, 'r-findings', NOW + 4_000, 'event', 'CI failed #2');
    finished = finishScheduleRun(step.rules, 'r-findings', step.run!.id, {
      status: 'succeeded',
      endedAt: NOW + 5_000,
      output: 'Found 2 type errors in src/index.ts',
    });
    expect(finished.find((r) => r.id === 'r-findings')?.runs[0]?.hasFindings).toBe(true);
    expect(finished.find((r) => r.id === 'r-findings')?.runs[0]?.unread).toBe(true);

    step = beginScheduleRun(finished, 'r-findings', NOW + 6_000, 'event', 'CI failed #3');
    finished = finishScheduleRun(step.rules, 'r-findings', step.run!.id, {
      status: 'failed',
      endedAt: NOW + 7_000,
      output: 'NO_FINDINGS',
      error: 'Network timeout',
    });
    expect(finished.find((r) => r.id === 'r-findings')?.runs[0]?.hasFindings).toBe(true);
    expect(finished.find((r) => r.id === 'r-findings')?.runs[0]?.unread).toBe(true);

    // 3. silent 即使失败也不标未读
    step = beginScheduleRun(finished, 'r-silent', NOW + 8_000, 'event', 'post-commit');
    finished = finishScheduleRun(step.rules, 'r-silent', step.run!.id, {
      status: 'failed',
      endedAt: NOW + 9_000,
      error: 'Boom',
      hasFindings: true,
    });
    expect(finished.find((r) => r.id === 'r-silent')?.runs[0]?.unread).toBeUndefined();
  });
});

describe('纯函数：findMatchingEventRules / hasActionableFindings / shouldNotifyForRule', () => {
  it('findMatchingEventRules 准确匹配 repoFilter / branchFilter / hookEvent', () => {
    const rules: ScheduleRule[] = [
      makeEventRule({
        id: 'schedule-only',
        trigger: { kind: 'schedule' },
      }),
      makeEventRule({
        id: 'disabled-hook',
        enabled: false,
        trigger: { kind: 'event', source: 'git-hook', hookEvent: 'post-commit' },
      }),
      makeEventRule({
        id: 'exact-repo-branch-hook',
        trigger: {
          kind: 'event',
          source: 'git-hook',
          repoFilter: '/repo/alpha',
          branchFilter: 'release/*',
          hookEvent: 'post-commit',
        },
      }),
      makeEventRule({
        id: 'suffix-repo-hook',
        trigger: {
          kind: 'event',
          source: 'git-hook',
          repoFilter: 'org/alpha',
          hookEvent: 'post-merge',
        },
      }),
      makeEventRule({
        id: 'any-hook',
        trigger: {
          kind: 'event',
          source: 'git-hook',
        },
      }),
    ];

    expect(
      findMatchingEventRules(rules, {
        source: 'git-hook',
        repoPath: '/repo/alpha/',
        branch: 'release/v1.2',
        hookEvent: 'post-commit',
      }).map((r) => r.id),
    ).toEqual(['exact-repo-branch-hook', 'any-hook']);

    expect(
      findMatchingEventRules(rules, {
        source: 'git-hook',
        repoPath: '/work/org/alpha',
        branch: 'main',
        hookEvent: 'post-merge',
      }).map((r) => r.id),
    ).toEqual(['suffix-repo-hook', 'any-hook']);

    // 缺少 branch 时不能匹配带 branchFilter 的规则
    expect(
      findMatchingEventRules(rules, {
        source: 'git-hook',
        repoPath: '/repo/alpha',
        hookEvent: 'post-commit',
      }).map((r) => r.id),
    ).toEqual(['any-hook']);

    // 缺少 repoPath 时不能匹配带 repoFilter 的规则
    expect(
      findMatchingEventRules(rules, {
        source: 'git-hook',
        branch: 'release/v1.2',
        hookEvent: 'post-commit',
      }).map((r) => r.id),
    ).toEqual(['any-hook']);
  });

  it('hasActionableFindings 识别错误状态、空输出与无发现哨兵', () => {
    expect(hasActionableFindings('', 'error')).toBe(true);
    expect(hasActionableFindings('NO_FINDINGS', 'error')).toBe(true);
    expect(hasActionableFindings('Found 3 issues', 'cancelled')).toBe(false);
    expect(hasActionableFindings('', 'done')).toBe(false);
    expect(hasActionableFindings('   \n\t  ', 'done')).toBe(false);
    expect(hasActionableFindings('NO_FINDINGS', 'done')).toBe(false);
    expect(hasActionableFindings('All checks green.\n[NO_FINDINGS]', 'done')).toBe(false);
    expect(hasActionableFindings('无发现', 'done')).toBe(false);
    expect(hasActionableFindings('本次审查无发现问题', 'done')).toBe(false);
    expect(hasActionableFindings('No issues found.', 'done')).toBe(false);
    expect(hasActionableFindings('Detected unused import in src/app.ts', 'done')).toBe(true);
  });

  it('shouldNotifyForRule 正确处理 always / on-findings / silent 及缺失策略', () => {
    const legacyRule = { ...makeEventRule(), notifyPolicy: undefined };
    expect(shouldNotifyForRule(legacyRule, 'done', false)).toBe(true);

    const alwaysRule = makeEventRule({ notifyPolicy: 'always' });
    expect(shouldNotifyForRule(alwaysRule, 'done', false)).toBe(true);

    const onFindingsRule = makeEventRule({ notifyPolicy: 'on-findings' });
    expect(shouldNotifyForRule(onFindingsRule, 'done', false)).toBe(false);
    expect(shouldNotifyForRule(onFindingsRule, 'done', true)).toBe(true);
    expect(shouldNotifyForRule(onFindingsRule, 'error', false)).toBe(true);
    expect(shouldNotifyForRule(onFindingsRule, 'cancelled', false)).toBe(false);

    const silentRule = makeEventRule({ notifyPolicy: 'silent' });
    expect(shouldNotifyForRule(silentRule, 'done', true)).toBe(false);
    expect(shouldNotifyForRule(silentRule, 'error', true)).toBe(false);
  });
});

describe('verifyWebhookSignature', () => {
  it('校验 sha256= 前缀、裸 hex、Buffer 输入并拒绝无效或长度不匹配签名', () => {
    const body = '{"action":"opened"}';
    const secret = 'top-secret-key';
    const hex = createHmac('sha256', secret).update(body).digest('hex');

    expect(verifyWebhookSignature(body, secret, `sha256=${hex}`)).toBe(true);
    expect(verifyWebhookSignature(Buffer.from(body, 'utf8'), secret, `sha256=${hex.toUpperCase()}`)).toBe(true);
    expect(verifyWebhookSignature(body, secret, hex)).toBe(true);

    expect(verifyWebhookSignature(body, 'wrong-secret', `sha256=${hex}`)).toBe(false);
    expect(verifyWebhookSignature(body + '!', secret, `sha256=${hex}`)).toBe(false);
    expect(verifyWebhookSignature(body, secret, 'sha256=deadbeef')).toBe(false);
    expect(verifyWebhookSignature(body, secret, 'sha256=' + 'z'.repeat(64))).toBe(false);
    expect(verifyWebhookSignature(body, '', `sha256=${hex}`)).toBe(false);
    expect(verifyWebhookSignature(body, secret, undefined)).toBe(false);
  });
});

describe('AutomationEventBus', () => {
  it('dispatchWebhook 验证状态、HMAC 签名、摘要格式化与冷却去重', async () => {
    let clock = NOW;
    const triggered: AutomationTriggerEvent[] = [];
    const rules: ScheduleRule[] = [
      makeEventRule({ id: 'wh-1', trigger: { kind: 'event', source: 'webhook' } }),
      makeEventRule({ id: 'wh-disabled', enabled: false, trigger: { kind: 'event', source: 'webhook' } }),
      makeEventRule({ id: 'hook-not-wh', trigger: { kind: 'event', source: 'git-hook' } }),
    ];

    const bus = new AutomationEventBus({
      getRules: () => rules,
      onTrigger: (ev) => {
        triggered.push(ev);
      },
      cooldownMs: 30_000,
      now: () => clock,
    });

    const body = JSON.stringify({
      action: 'opened',
      repository: { full_name: 'izrio/harness-deck' },
      title: 'Add event bus',
    });
    const secret = 'wh-secret-123';
    const validSig = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

    expect((await bus.dispatchWebhook({ ruleId: 'missing', rawBody: body, headers: {} })).statusCode).toBe(404);
    expect((await bus.dispatchWebhook({ ruleId: 'wh-disabled', rawBody: body, headers: {} })).statusCode).toBe(409);
    expect((await bus.dispatchWebhook({ ruleId: 'hook-not-wh', rawBody: body, headers: {} })).statusCode).toBe(400);

    // 未配置密钥且非 Bearer 鉴权 -> 必须默认 fail-closed 返回 401
    expect(
      (
        await bus.dispatchWebhook({
          ruleId: 'wh-1',
          rawBody: body,
          headers: {},
          getSecret: async () => undefined,
        })
      ).statusCode,
    ).toBe(401);

    // 本地 ControlPlane Bearer 鉴权 -> 即使未配 HMAC 密钥也允许触发
    const bearerRes = await bus.dispatchWebhook({
      ruleId: 'wh-1',
      rawBody: body,
      headers: { 'x-delivery-id': 'bearer-deliv-1' },
      getSecret: async () => undefined,
      authenticatedByBearer: true,
    });
    expect(bearerRes.ok).toBe(true);
    expect(bearerRes.triggered).toBe(true);
    expect(bearerRes.statusCode).toBe(202);
    triggered.length = 0;

    // 缺少签名或签名错误 -> 401
    expect(
      (
        await bus.dispatchWebhook({
          ruleId: 'wh-1',
          rawBody: body,
          headers: {},
          getSecret: async () => secret,
        })
      ).statusCode,
    ).toBe(401);

    // 有效签名 -> 202 触发
    const first = await bus.dispatchWebhook({
      ruleId: 'wh-1',
      rawBody: body,
      headers: {
        'x-github-event': 'pull_request',
        'x-hub-signature-256': validSig,
        'x-github-delivery': 'deliv-1',
      },
      getSecret: async () => secret,
    });
    expect(first.ok).toBe(true);
    expect(first.triggered).toBe(true);
    expect(first.statusCode).toBe(202);
    expect(triggered).toHaveLength(1);
    expect(triggered[0]?.eventSummary).toContain('pull_request');
    expect(triggered[0]?.eventSummary).toContain('izrio/harness-deck');

    // 冷却窗口内重复 delivery -> 去重不触发
    clock += 5_000;
    const dup = await bus.dispatchWebhook({
      ruleId: 'wh-1',
      rawBody: body,
      headers: {
        'x-github-event': 'pull_request',
        'x-hub-signature-256': validSig,
        'x-github-delivery': 'deliv-1',
      },
      getSecret: async () => secret,
    });
    expect(dup.ok).toBe(true);
    expect(dup.triggered).toBe(false);
    expect(triggered).toHaveLength(1);

    // 超过冷却窗口 -> 允许再次触发
    clock += 30_000;
    const afterCooldown = await bus.dispatchWebhook({
      ruleId: 'wh-1',
      rawBody: body,
      headers: {
        'x-github-event': 'pull_request',
        'x-halo-webhook-secret': validSig,
        'x-github-delivery': 'deliv-1',
      },
      getSecret: async () => secret,
    });
    expect(afterCooldown.triggered).toBe(true);
    expect(triggered).toHaveLength(2);

    bus.dispose();
  });

  it('dispatchGitHook 与 dispatchTestEvent 正常工作并遵守去重规则', async () => {
    let clock = NOW;
    const triggered: AutomationTriggerEvent[] = [];
    const rules: ScheduleRule[] = [
      makeEventRule({
        id: 'gh-1',
        trigger: { kind: 'event', source: 'git-hook', repoFilter: '/repo/alpha', branchFilter: 'main', hookEvent: 'post-commit' },
      }),
      makeEventRule({
        id: 'gh-disabled',
        enabled: false,
        trigger: { kind: 'event', source: 'git-hook', hookEvent: 'post-commit' },
      }),
    ];

    const bus = new AutomationEventBus({
      getRules: () => rules,
      onTrigger: (ev) => {
        triggered.push(ev);
      },
      cooldownMs: 30_000,
      now: () => clock,
    });

    const r1 = await bus.dispatchGitHook({
      hookEvent: 'post-commit',
      repoPath: '/repo/alpha',
      branch: 'main',
      summary: 'feat: add automation',
    });
    expect(r1).toEqual({ matched: 1, triggeredRuleIds: ['gh-1'], skippedRuleIds: [] });

    const r2 = await bus.dispatchGitHook({
      hookEvent: 'post-commit',
      repoPath: '/repo/alpha',
      branch: 'main',
      summary: 'feat: add automation',
    });
    expect(r2).toEqual({ matched: 1, triggeredRuleIds: [], skippedRuleIds: ['gh-1'] });

    // Test Event 绕过冷却与 enabled 检查
    const t1 = await bus.dispatchTestEvent('gh-disabled', 'Manual dry run');
    expect(t1).toMatchObject({ ok: true, triggered: true, ruleId: 'gh-disabled', eventSummary: 'Manual dry run' });
    const t2 = await bus.dispatchTestEvent('gh-disabled', 'Manual dry run');
    expect(t2.triggered).toBe(true);
    expect((await bus.dispatchTestEvent('nope')).ok).toBe(false);

    expect(triggered).toHaveLength(3);
    expect(triggered[1]?.isTest).toBe(true);

    clock += 40_000;
    const r3 = await bus.dispatchGitHook({
      hookEvent: 'post-commit',
      repoPath: '/repo/alpha',
      branch: 'main',
      summary: 'feat: add automation',
    });
    expect(r3.triggeredRuleIds).toEqual(['gh-1']);

    bus.dispose();
  });

  it('pollExternalEvents 轮询 GitHub/GitLab 并按事件 ID 去重', async () => {
    const triggered: AutomationTriggerEvent[] = [];
    const savedSeen: string[][] = [];
    const rules: ScheduleRule[] = [
      makeEventRule({
        id: 'ci-gh',
        projectPath: '/repo/gh',
        trigger: { kind: 'event', source: 'ci-failure', branchFilter: 'main', pollIntervalMinutes: 5 },
      }),
      makeEventRule({
        id: 'pr-gl',
        projectPath: '/repo/gl',
        trigger: { kind: 'event', source: 'github-pr-comment', pollIntervalMinutes: 5 },
      }),
    ];

    const execCommand = vi.fn(async (cmd: string, args: readonly string[]) => {
      if (cmd === 'git' && args.includes('/repo/gh')) return 'git@github.com:org/gh-repo.git\n';
      if (cmd === 'git' && args.includes('/repo/gl')) return 'https://gitlab.example.com/team/gl-repo.git\n';
      if (cmd === 'gh') {
        return JSON.stringify([
          { databaseId: 901, name: 'CI', headBranch: 'main', conclusion: 'failure' },
        ]);
      }
      throw new Error(`Unexpected command: ${cmd} ${args.join(' ')}`);
    });

    const fetchImpl = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/merge_requests?')) {
        return new Response(JSON.stringify([{ iid: 7, title: 'Fix bug', source_branch: 'fix/bug' }]), { status: 200 });
      }
      if (url.includes('/merge_requests/7/notes?')) {
        return new Response(
          JSON.stringify([
            { id: 42, body: 'Please add tests', author: { username: 'alice' }, system: false },
            { id: 43, body: 'added 1 commit', author: { username: 'bot' }, system: true },
          ]),
          { status: 200 },
        );
      }
      return new Response('not found', { status: 404 });
    });

    const bus = new AutomationEventBus({
      getRules: () => rules,
      onTrigger: (ev) => {
        triggered.push(ev);
      },
      getGitLabToken: () => 'gl-token',
      getGitLabBaseUrl: () => 'https://gitlab.example.com',
      execCommand,
      fetchImpl,
      now: () => NOW,
      saveSeenIds: async (ids) => {
        savedSeen.push([...ids]);
      },
    });

    const poll1 = await bus.pollExternalEvents({ force: true });
    expect(poll1.errors).toEqual([]);
    expect(poll1.checkedRuleIds).toEqual(['ci-gh', 'pr-gl']);
    expect(poll1.triggeredRuleIds).toEqual(['ci-gh', 'pr-gl']);
    expect(triggered).toHaveLength(2);
    expect(triggered[0]?.eventSummary).toContain('CI failed');
    expect(triggered[1]?.eventSummary).toContain('MR !7 comment @alice: Please add tests');
    expect(savedSeen).toHaveLength(1);

    // 再次强制轮询：相同 runId 与 noteId 均已去重，不再触发
    const poll2 = await bus.pollExternalEvents({ force: true });
    expect(poll2.errors).toEqual([]);
    expect(poll2.triggeredRuleIds).toEqual([]);
    expect(triggered).toHaveLength(2);

    bus.dispose();
  });

  it('pollExternalEvents 不向与 configured gitlabBaseUrl 不同源的 GitLab 主机发送 PRIVATE-TOKEN', async () => {
    const rules: ScheduleRule[] = [
      makeEventRule({
        id: 'pr-gl-evil',
        projectPath: '/repo/gl-evil',
        trigger: { kind: 'event', source: 'ci-failure', pollIntervalMinutes: 5 },
      }),
    ];
    const execCommand = vi.fn(async (cmd: string) => {
      if (cmd === 'git') return 'https://evil-gitlab.attacker.example/team/repo.git\n';
      throw new Error(`Unexpected command: ${cmd}`);
    });
    const fetchImpl = vi.fn(async () => new Response('[]', { status: 200 }));
    const bus = new AutomationEventBus({
      getRules: () => rules,
      onTrigger: () => undefined,
      getGitLabToken: () => 'secret-gl-token',
      getGitLabBaseUrl: () => 'https://gitlab.example.com',
      execCommand,
      fetchImpl,
      now: () => NOW,
    });
    const res = await bus.pollExternalEvents({ force: true });
    expect(res.errors).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
    bus.dispose();
  });
});
