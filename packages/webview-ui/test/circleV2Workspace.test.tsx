// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createElement } from 'react';
import type { CircleState, HostSnapshot, HostToWebview, InstalledPluginView } from '@harness-deck/shared';
import { App } from '../src/App.tsx';
import * as store from '../src/store.ts';

const posted: unknown[] = [];

const CIRCLE_PLUGIN: InstalledPluginView = {
  id: 'halo.circle',
  name: 'Halo Circle',
  nameZh: 'Halo 团队协作圈',
  nameEn: 'Halo Circle',
  taglineZh: '面向研发项目组的双环自进化 AI 协作空间',
  taglineEn: 'Dual-loop self-evolving AI collaboration circle',
  descriptionZh: '内网部署 + 私有 GitLab 多仓 + 夜间复盘官与三振晋升',
  descriptionEn: 'Intranet multi-repo collaboration with 3-strike nightly retro',
  version: '1.0.0',
  category: 'collab',
  official: true,
  enabled: true,
  workbenchModule: 'circle',
  contributedMcpName: 'halo-circle',
  highlightsZh: ['双环进化', '反假绿验证'],
  highlightsEn: ['Dual loop', 'Red-to-Green verification'],
};

const MULTI_FILE_DIFF = [
  'diff --git a/src/order/coupon.ts b/src/order/coupon.ts',
  '--- a/src/order/coupon.ts',
  '+++ b/src/order/coupon.ts',
  '@@ -1,2 +1,2 @@',
  ' export function calcDiscount(coupon?: Coupon) {',
  '-  return coupon.amount.toFixed(2);',
  '+  return coupon ? coupon.amount.toFixed(2) : "0.00";',
  'diff --git a/test/coupon.test.ts b/test/coupon.test.ts',
  '--- a/test/coupon.test.ts',
  '+++ b/test/coupon.test.ts',
  '@@ -10,1 +10,2 @@',
  ' describe("coupon", () => {',
  '+  it("handles undefined coupon", () => expect(calcDiscount()).toBe("0.00"));',
  ' });',
].join('\n');

function makeCircleState(overrides?: Partial<CircleState>): CircleState {
  return {
    pluginEnabled: true,
    status: 'connected',
    circleId: 'circle-1',
    circleName: '电商核心研发组',
    activeChannelId: 'ch-lobby',
    config: {
      hubMode: 'embedded',
      hubUrl: 'http://127.0.0.1:8788',
      inviteCode: 'halo-team-2026',
      circleName: '电商核心研发组',
      handle: 'xiaoli-ai',
      displayName: '小李',
      roleTag: '前端',
      gitlabBaseUrl: 'https://gitlab.internal',
      gitlabUsername: 'xiaoli',
      hasGitlabToken: true,
      trustLevel: 'L2',
      trustOverrides: {},
      dailyQuotaLimit: 40,
      maxHops: 3,
      dndEnabled: false,
      boundRepos: [{ repoKey: 'web-admin', localPath: '/repo/web-admin' }],
      circleIgnorePatterns: ['.env'],
    },
    channels: [
      { id: 'ch-lobby', slug: 'lobby', name: '协作大厅', kind: 'lobby', unreadCount: 0 },
      { id: 'ch-alerts', slug: 'alerts', name: '巡检告警', kind: 'alerts', unreadCount: 1 },
      { id: 'ch-evolution', slug: 'evolution', name: '夜间进化', kind: 'evolution', unreadCount: 1 },
    ],
    members: [
      {
        id: 'm1',
        handle: 'xiaoli-ai',
        displayName: '小李',
        roleTag: '前端',
        trustLevel: 'L2',
        onlineStatus: 'online',
        boundRepos: [{ repoKey: 'web-admin', localPath: '/repo/web-admin' }],
        isSelf: true,
        lastSeenAt: 1000,
      },
      {
        id: 'm2',
        handle: 'laowang-ai',
        displayName: '老王',
        roleTag: '后端',
        trustLevel: 'L3',
        onlineStatus: 'online',
        boundRepos: [{ repoKey: 'order-service', localPath: '/repo/order-service' }],
        lastSeenAt: 1000,
      },
    ],
    repoRoutes: [
      {
        repoKey: 'web-admin',
        gitlabProjectPath: 'ecommerce/web-admin',
        defaultBranch: 'main',
        roleTag: 'frontend',
        ownerHandles: ['xiaoli-ai'],
        protectedPaths: ['.oxlintrc.json'],
        probes: { singleTest: 'pnpm vitest run {testFile}' },
      },
    ],
    bots: [
      {
        id: 'bot-daily-code-scan',
        handle: 'daily-code-scan',
        name: '每日代码巡检官',
        description: '每日定时扫描多仓代码隐患',
        loopKind: 'fast',
        templateId: 'daily-code-scan',
        runtimeMode: 'managed',
        enabled: true,
        triggers: ['cron', 'mention'],
        cronExpression: '30 8 * * 1-5',
        targetRepos: ['web-admin'],
        prompt: 'scan',
        status: 'online',
        recentRuns: [
          {
            id: 'run-scan-1',
            startedAt: 1000,
            finishedAt: 2300,
            status: 'succeeded',
            triggerKind: 'cron',
            summary: '扫描 3 个仓库，发现 2 处空指针风险',
          },
        ],
      },
      {
        id: 'bot-nightly-retro',
        handle: 'nightly-retro',
        name: '夜间复盘官',
        description: '每晚复盘并推动三振晋升',
        loopKind: 'slow',
        templateId: 'nightly-retro',
        runtimeMode: 'managed',
        enabled: true,
        triggers: ['cron', 'mention'],
        cronExpression: '0 2 * * *',
        targetRepos: [],
        prompt: 'retro',
        status: 'online',
      },
    ],
    messages: [
      {
        id: 'msg-bot-trigger-1',
        channelId: 'ch-lobby',
        kind: 'chat',
        senderHandle: 'daily-code-scan',
        senderName: '每日代码巡检官',
        senderKind: 'cloud_bot',
        content: '@laowang-ai 发现 order-service 优惠券空指针风险，已完成派单。',
        mentions: ['laowang-ai'],
        createdAt: 1999,
        replies: [],
      },
      {
        id: 'msg-task-1',
        channelId: 'ch-lobby',
        kind: 'task_card',
        senderHandle: 'laowang-ai',
        senderName: '老王 的 AI',
        senderKind: 'local_ai',
        content: '已在独立 Worktree 修复优惠券判空问题',
        mentions: ['daily-code-scan', 'laowang-ai'],
        createdAt: 2000,
        task: {
          id: 'task-1',
          traceId: 'tr-1',
          hopCount: 1,
          maxHops: 3,
          initiatorHandle: 'daily-code-scan',
          targetHandle: 'laowang-ai',
          repoKey: 'order-service',
          prompt: '@laowang-ai 修复 /api/orders 优惠券判空',
          appliedLevel: 'L2',
          status: 'awaiting_decision',
          worktreeBranch: 'halo-circle/task-1',
          summary: '已在独立 Worktree 完成判空修复并通过反假绿验真',
          diffAdditions: 14,
          diffDeletions: 3,
          changedFiles: ['src/order/coupon.ts', 'test/coupon.test.ts'],
          diffPreview: MULTI_FILE_DIFF,
          proof: {
            redGreenStatus: 'passed',
            redExitCode: 1,
            greenExitCode: 0,
            guardrailTouched: false,
            touchedProtectedPaths: [],
            probeResults: [
              {
                name: 'typecheck',
                command: 'pnpm typecheck',
                exitCode: 0,
                passed: true,
                durationMs: 1200,
                outputSnippet: 'tsc --noEmit: 0 errors',
              },
              {
                name: 'lint',
                command: 'pnpm lint',
                exitCode: 0,
                passed: true,
                durationMs: 800,
                outputSnippet: 'oxlint: 0 warnings',
              },
            ],
            verifiedAt: 2000,
            signature: 'abcdef1234567890',
          },
          createdAt: 2000,
          updatedAt: 2000,
        },
        replies: [],
      },
      {
        id: 'msg-promo-1',
        channelId: 'ch-evolution',
        kind: 'promotion_card',
        senderHandle: 'nightly-retro',
        senderName: '夜间复盘官',
        senderKind: 'cloud_bot',
        content: '三振晋升提案 LSN-001',
        mentions: ['xiaoli-ai'],
        createdAt: 3000,
        promotion: {
          lessonId: 'LSN-001',
          scope: 'web-admin',
          pattern: '严禁对可空金额直接调用 .toFixed()',
          distinctDatesCount: 3,
          recommendedHardening: 'lint_ast',
          targetRepoKey: 'web-admin',
          ownerHandle: 'xiaoli-ai',
          status: 'promotion_proposed',
          replayVerification: {
            totalHistoricalCommits: 3,
            matchedFailures: 3,
            latestPassed: true,
            guardFilePath: 'oxlint-plugins/lsn-001.mjs',
            guardDiffPreview: '+ // guard rule',
            verifiedAt: 3000,
          },
        },
        replies: [],
      },
    ],
    lessons: [
      {
        id: 'LSN-001',
        scope: 'web-admin',
        pattern: '严禁对可空金额直接调用 .toFixed()',
        triggerCondition: '结算页金额格式化时',
        distinctDatesCount: 3,
        status: 'promotion_proposed',
        recommendedHardening: 'lint_ast',
        occurrences: [
          { id: 'o1', dateKey: '2026-12-01', timestamp: 1, source: 'circle_reject', summary: '第1次' },
          { id: 'o2', dateKey: '2026-12-05', timestamp: 2, source: 'circle_reject', summary: '第2次' },
        ],
        createdAt: 1,
        lastSeenAt: 3000,
      },
      {
        id: 'LSN-002',
        scope: 'order-service',
        pattern: '禁止在循环内同步调用数据库',
        triggerCondition: '批量查询订单明细时',
        distinctDatesCount: 1,
        status: 'observing',
        recommendedHardening: 'code_standard',
        occurrences: [{ id: 'o3', dateKey: '2026-12-08', timestamp: 3, source: 'circle_reject', summary: '第1次' }],
        createdAt: 4,
        lastSeenAt: 4000,
      },
    ],
    sharedSkills: [
      {
        id: 'csk-sec',
        name: 'security-audit',
        description: '安全检查清单',
        content: '检查所有用户输入与 SQL 注入风险',
        scope: 'order-service',
        sourceKind: 'manual',
        enabled: true,
        updatedAt: 2000,
      },
    ],
    sharedMcpServers: [
      {
        id: 'cmcp-sentry',
        name: 'sentry-ro',
        transport: 'http',
        url: 'https://mcp.internal/sentry',
        hasSecretHeaders: true,
        enabled: true,
        readOnlyHint: true,
        updatedAt: 2000,
      },
    ],
    evalSamples: [
      {
        id: 'eval-1',
        lessonId: 'LSN-001',
        scope: 'web-admin',
        triggerInput: '把金额直接 toFixed 输出',
        failedDiff: '--- a/src/amount.ts\n+++ b/src/amount.ts\n@@ -1 +1 @@\n-return amount.toFixed(2);\n+return amount?.toFixed(2) ?? "0.00";',
        acceptedDiff: '--- a/src/amount.ts\n+++ b/src/amount.ts\n@@ -1 +1 @@\n-return amount.toFixed(2);\n+return (amount ?? 0).toFixed(2);',
        humanFeedback: '应保留两位小数并兼容空值',
        createdAt: 5000,
      },
    ],
    inbox: [
      {
        id: 'in-1',
        kind: 'task_decision',
        title: '[order-service] 已在独立 Worktree 完成判空修复',
        subtitle: '@laowang-ai · L2 等待拍板',
        channelId: 'ch-lobby',
        messageId: 'msg-task-1',
        taskId: 'task-1',
        createdAt: 2000,
      },
      {
        id: 'in-2',
        kind: 'promotion_proposal',
        title: '三振晋升 · LSN-001',
        subtitle: 'Seen 3x',
        channelId: 'ch-evolution',
        messageId: 'msg-promo-1',
        lessonId: 'LSN-001',
        createdAt: 3000,
      },
    ],
    ...overrides,
  };
}

function makeSnapshot(pluginEnabled: boolean, circle?: CircleState): HostSnapshot {
  return {
    runtime: { kind: 'connected', version: '0.30.0', newerThanTested: false },
    connection: 'connected',
    sessions: [],
    tabs: { items: [], active: '' },
    session: { title: '新对话', running: false, hasOlder: false, loadingOlder: false, sync: 'live' },
    items: [],
    models: { options: [] },
    interactions: [],
    permissions: { options: [] },
    workspace: { dirtyFiles: 0 },
    context: { pinned: [], includeActiveByDefault: true },
    commands: [],
    backends: {
      active: 'claude',
      items: [{ id: 'claude', name: 'Claude Code', kind: 'claude', available: true, builtin: true, running: true }],
    },
    extensions: {
      skills: { items: [] },
      mcp: { servers: [] },
      plugins: { items: [{ ...CIRCLE_PLUGIN, enabled: pluginEnabled }] },
    },
    ...(circle ? { circle } : {}),
    appearance: { theme: 'dark', preset: 'default' },
    locale: 'zh',
  };
}

const host = (message: HostToWebview) => act(() => store.applyHostMessage(message));

function renderCircle(circle: CircleState = makeCircleState()): void {
  render(createElement(App));
  host({ type: 'snapshot', payload: makeSnapshot(true, circle) });
  fireEvent.click(screen.getByTestId('workbench-tab-circle'));
}

beforeAll(() => {
  (globalThis as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => ({
    postMessage: (message: unknown) => posted.push(message),
    getState: () => undefined,
    setState: () => undefined,
  });
  globalThis.requestAnimationFrame = ((callback: FrameRequestCallback) => (callback(0), 0)) as typeof requestAnimationFrame;
  Element.prototype.scrollIntoView ??= () => undefined;
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.setPointerCapture ??= () => undefined;
  Element.prototype.releasePointerCapture ??= () => undefined;
});

afterEach(() => {
  cleanup();
  store.resetStoreForTests();
  posted.length = 0;
});

describe('Halo Circle v2 协作工作台全量交互验收', () => {
  it('智能输入框：@mention 自动补全回车仅插入不发送，/playbook 模板预填结构化提示并随仓库定向发送', async () => {
    renderCircle();

    // 1. 输入 @la 弹出 mention 菜单且命中 @laowang-ai
    const input = (await screen.findByTestId('circle-composer-input', {}, { timeout: 5000 })) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '@la' } });
    expect(screen.getByTestId('circle-mention-menu')).toBeTruthy();
    expect(screen.getByTestId('circle-mention-option-laowang-ai').textContent).toContain('@laowang-ai');

    // 2. 回车只插入 @laowang-ai 且不发送消息
    fireEvent.keyDown(input, { key: 'Enter' });
    expect((screen.getByTestId('circle-composer-input') as HTMLTextAreaElement).value).toBe('@laowang-ai ');
    expect(screen.queryByTestId('circle-mention-menu')).toBeNull();
    expect(posted.filter((m) => (m as { type?: string }).type === 'circleSendMessage')).toHaveLength(0);

    // 3. 选择目标仓库，再点击 /playbook 按钮弹出模板菜单并套用 /contract-check
    const repoTrigger = screen.getByTestId('circle-composer-repo-select');
    fireEvent.pointerDown(repoTrigger, { button: 0, pointerType: 'mouse' });
    fireEvent.click(repoTrigger);
    fireEvent.click(screen.getByRole('option', { name: 'web-admin' }));

    fireEvent.change(screen.getByTestId('circle-composer-input'), { target: { value: '' } });
    fireEvent.click(screen.getByTestId('circle-composer-playbook-btn'));
    expect(screen.getByTestId('circle-playbook-menu')).toBeTruthy();
    fireEvent.click(screen.getByTestId('circle-playbook-option-contract-check'));
    const filled = (screen.getByTestId('circle-composer-input') as HTMLTextAreaElement).value;
    expect(filled).toContain('/contract-check');
    expect(filled).toContain('跨仓契约核对');

    // 4. 发送并校验携带目标仓库与 Playbook 模板正文
    fireEvent.click(screen.getByTestId('circle-composer-send'));

    expect(posted).toContainEqual(
      expect.objectContaining({
        type: 'circleSendMessage',
        payload: expect.objectContaining({
          channelId: 'ch-lobby',
          repoKey: 'web-admin',
          content: expect.stringContaining('repo: web-admin'),
        }),
      }),
    );
  });

  it('决策卡片：彩色 Diff 预览、验真探针详情、运行中阶段与取消、失败重试及晋升门禁派单', async () => {
    const runningTask = {
      id: 'task-running',
      traceId: 'tr-run',
      hopCount: 1,
      maxHops: 3,
      initiatorHandle: 'daily-code-scan',
      targetHandle: 'laowang-ai',
      repoKey: 'order-service',
      prompt: '修复并发扣减库存',
      appliedLevel: 'L2' as const,
      status: 'running' as const,
      stage: 'verifying_proof' as const,
      summary: '正在对库存扣减修复执行红→绿验真',
      createdAt: 2100,
      updatedAt: 2100,
    };
    const failedTask = {
      id: 'task-failed',
      traceId: 'tr-fail',
      hopCount: 1,
      maxHops: 3,
      initiatorHandle: 'daily-code-scan',
      targetHandle: 'laowang-ai',
      repoKey: 'order-service',
      prompt: '修复库存回滚',
      appliedLevel: 'L2' as const,
      status: 'failed' as const,
      summary: '验证探针未通过，工作区保留待重试',
      createdAt: 2200,
      updatedAt: 2200,
    };
    const base = makeCircleState();
    renderCircle(
      makeCircleState({
        messages: [
          ...base.messages,
          {
            id: 'msg-task-running',
            channelId: 'ch-lobby',
            kind: 'task_card',
            senderHandle: 'laowang-ai',
            senderName: '老王 的 AI',
            senderKind: 'local_ai',
            content: '开始执行',
            mentions: [],
            createdAt: 2100,
            task: runningTask,
            replies: [],
          },
          {
            id: 'msg-task-failed',
            channelId: 'ch-lobby',
            kind: 'task_card',
            senderHandle: 'laowang-ai',
            senderName: '老王 的 AI',
            senderKind: 'local_ai',
            content: '执行失败',
            mentions: [],
            createdAt: 2200,
            task: failedTask,
            replies: [],
          },
        ],
      }),
    );

    // 1. 展开多文件 Diff，彩色新增/删除行均渲染
    const diffToggle = await screen.findByTestId('task-diff-toggle-task-1');
    fireEvent.click(diffToggle);
    const preview = screen.getByTestId('task-diff-preview-task-1');
    expect(preview).toBeTruthy();
    const diffRoot = within(preview).getByTestId('circle-diff-preview');
    expect(diffRoot.querySelector('[data-diff-kind="add"]')).not.toBeNull();
    expect(diffRoot.querySelector('[data-diff-kind="del"]')).not.toBeNull();
    expect(diffRoot.querySelector('[data-diff-kind="hunk"]')).not.toBeNull();

    // 2. 展开验真探针详情，显示签名与红灯/绿灯退出码
    fireEvent.click(screen.getByTestId('circle-probe-details-toggle'));
    const probePanel = screen.getByTestId('circle-probe-details-panel');
    expect(probePanel.textContent).toContain('签名 abcdef1234567890');
    expect(probePanel.textContent).toContain('基线红灯 exit=1');
    expect(probePanel.textContent).toContain('修复绿灯 exit=0');
    expect(probePanel.textContent).toContain('typecheck');
    expect(probePanel.textContent).toContain('lint');

    // 3. 运行中卡片展示阶段文案并可取消
    expect(screen.getByTestId('task-status-badge-task-running').textContent).toContain('执行红→绿验真与探针');
    fireEvent.click(screen.getByTestId('task-cancel-task-running'));
    expect(posted).toContainEqual({
      type: 'circleCancelTask',
      payload: { taskId: 'task-running' },
    });

    // 4. 失败卡片可重试
    fireEvent.click(screen.getByTestId('task-retry-task-failed'));
    expect(posted).toContainEqual({
      type: 'circleRetryTask',
      payload: { taskId: 'task-failed' },
    });

    // 5. 三振晋升卡片「批准并派单生成门禁」
    host({ type: 'circle', payload: makeCircleState({ activeChannelId: 'ch-evolution' }) });
    fireEvent.click(screen.getByTestId('promo-dispatch-guard-LSN-001'));
    expect(posted).toContainEqual({
      type: 'circleApprovePromotion',
      payload: { lessonId: 'LSN-001', dispatchGuardTask: true },
    });
  });

  it('线程抽屉、频道搜索、自定义频道增删、重连横幅与 Bot 开关/运行历史', async () => {
    renderCircle();

    // 1. 点击待拍板条目打开线程抽屉，内含彩色 Diff 与抽屉内直接 Accept
    fireEvent.click(await screen.findByTestId('circle-inbox-item-in-1'));
    const sheet = screen.getByTestId('circle-thread-sheet');
    const sheetDiff = within(sheet).getByTestId('circle-diff-preview');
    expect(sheetDiff.querySelector('[data-diff-kind="add"]')).not.toBeNull();
    expect(sheetDiff.querySelector('[data-diff-kind="del"]')).not.toBeNull();
    const acceptBtn = within(sheet).getByTestId('thread-task-accept-task-1');
    fireEvent.click(acceptBtn);
    expect(posted).toContainEqual({
      type: 'circleApproveTask',
      payload: { taskId: 'task-1', action: 'accept' },
    });
    // 关闭线程抽屉
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    expect(screen.queryByTestId('circle-thread-sheet')).toBeNull();
    posted.length = 0;

    // 2. 频道搜索过滤消息
    const search = screen.getByTestId('circle-channel-search');
    fireEvent.change(search, { target: { value: '空指针风险' } });
    expect(screen.getByTestId('circle-chat-msg-msg-bot-trigger-1')).toBeTruthy();
    expect(screen.queryByTestId('circle-task-card-task-1')).toBeNull();
    fireEvent.change(search, { target: { value: '' } });
    expect(screen.getByTestId('circle-task-card-task-1')).toBeTruthy();

    // 3. 新建自定义频道并提交
    fireEvent.click(screen.getByTestId('circle-add-channel-btn'));
    expect(screen.getByTestId('circle-create-channel-dialog')).toBeTruthy();
    fireEvent.change(screen.getByTestId('circle-channel-name-input'), { target: { value: '发布协同' } });
    fireEvent.change(screen.getByTestId('circle-channel-slug-input'), { target: { value: 'release-sync' } });
    fireEvent.click(screen.getByTestId('circle-create-channel-submit'));
    expect(posted).toContainEqual({
      type: 'circleCreateChannel',
      payload: { name: '发布协同', slug: 'release-sync' },
    });

    // 4. 自定义频道渲染删除按钮并发出 circleDeleteChannel
    host({
      type: 'circle',
      payload: makeCircleState({
        channels: [
          ...makeCircleState().channels,
          { id: 'ch-custom', slug: 'release-sync', name: '发布协同', kind: 'custom', unreadCount: 0 },
        ],
      }),
    });
    expect(screen.getByTestId('circle-channel-release-sync')).toBeTruthy();
    fireEvent.click(screen.getByTestId('circle-delete-channel-release-sync'));
    expect(posted).toContainEqual({
      type: 'circleDeleteChannel',
      payload: { channelId: 'ch-custom' },
    });

    // 5. 重连横幅在 reconnecting + reconnectAttempt=2 时可见
    host({
      type: 'circle',
      payload: makeCircleState({ reconnecting: true, reconnectAttempt: 2 }),
    });
    const banner = screen.getByTestId('circle-reconnecting-banner');
    expect(banner.textContent).toContain('第 2 次');

    // 6. Bot 开关切换与运行历史弹出
    fireEvent.click(screen.getByTestId('circle-toggle-bot-daily-code-scan'));
    expect(posted).toContainEqual({
      type: 'circleToggleBot',
      payload: { botId: 'bot-daily-code-scan', enabled: false },
    });

    fireEvent.click(screen.getByTestId('circle-bot-history-daily-code-scan'));
    const run = screen.getByTestId('circle-bot-run-run-scan-1');
    expect(run.textContent).toContain('成功');
    expect(run.textContent).toContain('扫描 3 个仓库，发现 2 处空指针风险');
  });

  it('CircleSetupPanel 高级控制：连通性测试结果、绑定仓库、信任覆盖、.circleignore 与配置保存', async () => {
    renderCircle();
    fireEvent.click(await screen.findByTestId('circle-open-settings-btn'));
    expect(screen.getByTestId('circle-setup-panel')).toBeTruthy();

    // 1. Hub 连通测试
    fireEvent.click(screen.getByTestId('circle-test-hub-btn'));
    expect(posted).toContainEqual({
      type: 'circleTestConnection',
      payload: { hubUrl: 'http://127.0.0.1:8788' },
    });

    // 宿主返回连通性测试结果后，按钮解除繁忙并可继续测试 GitLab
    host({
      type: 'circle',
      payload: makeCircleState({
        connectionTest: { ok: true, target: 'hub', summary: 'Hub 连接正常 · 12ms', testedAt: 5000 },
      }),
    });
    expect(screen.getByTestId('circle-connection-test-result').textContent).toContain('Hub 连接正常 · 12ms');

    fireEvent.click(screen.getByTestId('circle-test-gitlab-btn'));
    expect(posted).toContainEqual({
      type: 'circleTestConnection',
      payload: { gitlabBaseUrl: 'https://gitlab.internal' },
    });

    // 2. 新增绑定仓库
    fireEvent.change(screen.getByTestId('circle-bound-repo-key'), { target: { value: 'order-service' } });
    fireEvent.change(screen.getByTestId('circle-bound-repo-path'), { target: { value: '/repo/order-service' } });
    fireEvent.click(screen.getByTestId('circle-add-bound-repo-btn'));
    expect(screen.getByTestId('circle-bound-repo-row-order-service').textContent).toContain('/repo/order-service');

    // 3. 新增信任覆盖（默认 L2）
    fireEvent.change(screen.getByTestId('circle-trust-override-handle'), { target: { value: 'daily-code-scan' } });
    fireEvent.click(screen.getByTestId('circle-add-trust-override-btn'));
    expect(screen.getByTestId('circle-trust-override-row-daily-code-scan')).toBeTruthy();

    // 4. 编辑 .circleignore 规则
    fireEvent.change(screen.getByTestId('circle-ignore-patterns-input'), {
      target: { value: '.env\nconfig/secrets.json' },
    });

    // 5. 保存配置并校验 payload
    fireEvent.click(screen.getByRole('button', { name: '保存配置' }));
    expect(posted).toContainEqual(
      expect.objectContaining({
        type: 'circleSaveConfig',
        payload: expect.objectContaining({
          boundRepos: [
            { repoKey: 'web-admin', localPath: '/repo/web-admin' },
            { repoKey: 'order-service', localPath: '/repo/order-service' },
          ],
          trustOverrides: { 'daily-code-scan': 'L2' },
          circleIgnorePatterns: ['.env', 'config/secrets.json'],
        }),
      }),
    );
  });

  it('进化资产视图：备份导出路径、LESSONS 搜索/历史证据、编辑路由预填、Skill/MCP 编辑与 Eval Diff 展开', async () => {
    renderCircle();
    fireEvent.click(await screen.findByTestId('circle-open-assets-btn'));
    expect(screen.getByTestId('circle-assets-view')).toBeTruthy();

    // 1. 导出备份 -> 宿主回传 lastExportPath 后展示 banner
    fireEvent.click(screen.getByTestId('circle-export-backup-btn'));
    expect(posted).toContainEqual({ type: 'circleExportBackup', payload: {} });
    host({
      type: 'circle',
      payload: makeCircleState({ lastExportPath: '/tmp/circle-backup/LESSONS.md' }),
    });
    expect(screen.getByTestId('circle-export-path-banner').textContent).toContain(
      '已导出至：/tmp/circle-backup/LESSONS.md',
    );

    // 2. LESSONS 搜索过滤
    const search = screen.getByTestId('circle-lessons-search');
    fireEvent.change(search, { target: { value: 'order-service' } });
    expect(screen.getByTestId('lesson-row-LSN-002')).toBeTruthy();
    expect(screen.queryByTestId('lesson-row-LSN-001')).toBeNull();
    fireEvent.change(search, { target: { value: '' } });

    // 3. 展开 LSN-001 历史事故证据
    expect(screen.queryByTestId('lesson-occurrences-panel-LSN-001')).toBeNull();
    fireEvent.click(screen.getByTestId('lesson-occurrences-toggle-LSN-001'));
    const occPanel = screen.getByTestId('lesson-occurrences-panel-LSN-001');
    expect(occPanel.textContent).toContain('2026-12-01');
    expect(screen.getByTestId('lesson-occurrence-LSN-001-o1').textContent).toContain('第1次');

    // 4. 切到路由页签，编辑 web-admin 路由并校验弹窗预填
    const routesTab = screen.getByTestId('circle-assets-tab-routes');
    fireEvent.mouseDown(routesTab, { button: 0 });
    fireEvent.click(routesTab);
    expect(screen.getByTestId('route-row-web-admin')).toBeTruthy();
    fireEvent.click(screen.getByTestId('edit-route-web-admin'));
    const routeDialog = screen.getByTestId('circle-route-dialog');
    const routeKeyInput = routeDialog.querySelector('#route-key') as HTMLInputElement;
    const routeGlInput = routeDialog.querySelector('#route-gl') as HTMLInputElement;
    expect(routeKeyInput.value).toBe('web-admin');
    expect(routeGlInput.value).toBe('ecommerce/web-admin');
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });

    // 5. Eval 样本 Diff 展开
    const evalsTab = screen.getByTestId('circle-assets-tab-evals');
    fireEvent.mouseDown(evalsTab, { button: 0 });
    fireEvent.click(evalsTab);
    expect(screen.getByTestId('eval-sample-eval-1')).toBeTruthy();
    fireEvent.click(screen.getByTestId('eval-diff-toggle-eval-1'));
    const evalPanel = screen.getByTestId('eval-diff-panel-eval-1');
    expect(evalPanel.querySelectorAll('[data-diff-kind="add"]').length).toBeGreaterThan(0);
    expect(evalPanel.querySelectorAll('[data-diff-kind="del"]').length).toBeGreaterThan(0);

    // 6. 切到 Rules & MCP 页签，编辑共享 Skill 与共享 MCP 并校验预填
    const rulesMcpTab = screen.getByTestId('circle-assets-tab-rules-mcp');
    fireEvent.mouseDown(rulesMcpTab, { button: 0 });
    fireEvent.click(rulesMcpTab);
    expect(screen.getByTestId('shared-skill-row-csk-sec')).toBeTruthy();
    fireEvent.click(screen.getByTestId('edit-skill-csk-sec'));
    expect((screen.getByTestId('circle-skill-name-input') as HTMLInputElement).value).toBe('security-audit');
    expect((screen.getByTestId('circle-skill-content-input') as HTMLTextAreaElement).value).toContain('检查所有用户输入');
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });

    expect(screen.getByTestId('shared-mcp-row-cmcp-sentry')).toBeTruthy();
    fireEvent.click(screen.getByTestId('edit-mcp-cmcp-sentry'));
    expect((screen.getByTestId('circle-mcp-name-input') as HTMLInputElement).value).toBe('sentry-ro');
    expect((screen.getByTestId('circle-mcp-url-input') as HTMLInputElement).value).toBe('https://mcp.internal/sentry');
  });
});
