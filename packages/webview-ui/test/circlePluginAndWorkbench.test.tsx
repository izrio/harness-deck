// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import type { CircleState, HostSnapshot, HostToWebview, InstalledPluginView } from '@harness-deck/shared';
import { App } from '../src/App.tsx';
import {
  buildTimelineBlocks,
  formatBotMeta,
  formatCronReadable,
  splitCircleMentions,
} from '../src/components/workbench/circle/circleFormat.ts';
import { translator } from '../src/i18n.ts';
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
  enabled: false,
  workbenchModule: 'circle',
  contributedMcpName: 'halo-circle',
  highlightsZh: ['双环进化', '反假绿验证'],
  highlightsEn: ['Dual loop', 'Red-to-Green verification'],
};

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
          proof: {
            redGreenStatus: 'passed',
            guardrailTouched: false,
            touchedProtectedPaths: [],
            probeResults: [],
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
        occurrences: [{ id: 'o1', dateKey: '2026-12-01', timestamp: 1, source: 'circle_reject', summary: '第1次' }],
        createdAt: 1,
        lastSeenAt: 3000,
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
    evalSamples: [],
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

beforeAll(() => {
  (globalThis as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => ({
    postMessage: (message: unknown) => posted.push(message),
    getState: () => undefined,
    setState: () => undefined,
  });
  globalThis.requestAnimationFrame = ((callback: FrameRequestCallback) => (callback(0), 0)) as typeof requestAnimationFrame;
  Element.prototype.scrollIntoView ??= () => undefined;
});

afterEach(() => {
  cleanup();
  store.resetStoreForTests();
  posted.length = 0;
});

describe('市场「插件」分类与 Halo Circle 专属图标及工作台交互', () => {
  it('市场发现空间展示插件分类与专属品牌图标瓷砖，一键启用后侧栏动态挂载协作圈入口', async () => {
    render(createElement(App));
    host({ type: 'snapshot', payload: makeSnapshot(false) });

    // 插件未启用时侧边栏不展示协作圈入口
    expect(screen.queryByTestId('workbench-tab-circle')).toBeNull();

    // 进入市场 -> 发现空间可切换到「插件」分类并渲染 HaloCircleLogo 品牌瓷砖
    fireEvent.click(screen.getByTestId('workbench-tab-marketplace'));
    expect(await screen.findByTestId('market-kind-chip-plugins', {}, { timeout: 5000 })).toBeTruthy();
    fireEvent.click(screen.getByTestId('market-kind-chip-plugins'));

    const card = screen.getByTestId('plugin-market-card-halo.circle');
    expect(card).toBeTruthy();
    expect(card.querySelector('[data-tile-kind="plugin-brand"] img')).not.toBeNull();

    // 一键启用插件 -> 向宿主发出 togglePlugin 且侧栏动态出现协作圈标签
    fireEvent.click(screen.getByTestId('plugin-market-action-halo.circle'));
    expect(posted).toContainEqual({
      type: 'togglePlugin',
      payload: { id: 'halo.circle', enabled: true },
    });

    host({ type: 'circle', payload: makeCircleState() });
    expect(screen.getByTestId('workbench-tab-circle')).toBeTruthy();
    expect(screen.getByTestId('circle-sidebar-badge').textContent).toBe('2');
  });

  it('协作圈三栏工作台支持 L2 交付卡反假绿徽章、打回记错题弹窗、三振晋升审批、云端 Bot 触发与进化资产台账', async () => {
    render(createElement(App));
    host({ type: 'snapshot', payload: makeSnapshot(true, makeCircleState()) });

    fireEvent.click(screen.getByTestId('workbench-tab-circle'));
    expect(await screen.findByTestId('circle-workspace')).toBeTruthy();

    // 校验 L2 交付卡片与红->绿验真徽章
    expect(screen.getByTestId('circle-task-card-task-1')).toBeTruthy();
    expect(screen.getByTestId('task-proof-badge-task-1').textContent).toContain('红→绿已验真');

    // 点「打回记错题」打开弹窗并提交
    fireEvent.click(screen.getByTestId('task-reject-task-1'));
    const reasonInput = screen.getByTestId('circle-reject-reason');
    fireEvent.change(reasonInput, { target: { value: '优惠券折扣计算前必须判空' } });
    fireEvent.click(screen.getByTestId('circle-reject-submit'));
    expect(posted).toContainEqual({
      type: 'circleRejectTask',
      payload: {
        taskId: 'task-1',
        reason: '优惠券折扣计算前必须判空',
        recordLesson: true,
        scope: 'order-service',
      },
    });

    // 切到 #夜间进化 频道，检验三振晋升卡片、历史回放 3/3 徽章并批准晋升
    host({
      type: 'circle',
      payload: makeCircleState({ activeChannelId: 'ch-evolution' }),
    });
    expect(screen.getByTestId('circle-promotion-card-LSN-001')).toBeTruthy();
    expect(screen.getByTestId('promo-replay-badge-LSN-001').textContent).toContain('3/3');
    fireEvent.click(screen.getByTestId('promo-approve-LSN-001'));
    expect(posted).toContainEqual({
      type: 'circleApprovePromotion',
      payload: { lessonId: 'LSN-001' },
    });

    // 触发右侧慢环夜间复盘官 Bot 立即运行
    fireEvent.click(screen.getByTestId('circle-trigger-bot-nightly-retro'));
    expect(posted).toContainEqual({
      type: 'circleTriggerBot',
      payload: { botId: 'bot-nightly-retro' },
    });

    // 打开「进化资产」台账并点击执行约束 GC
    fireEvent.click(screen.getByTestId('circle-open-assets-btn'));
    expect(screen.getByTestId('circle-assets-view')).toBeTruthy();
    expect(screen.getByTestId('lesson-row-LSN-001')).toBeTruthy();
    fireEvent.click(screen.getByTestId('circle-run-gc-btn'));
    expect(posted).toContainEqual({ type: 'circleRunGc', payload: {} });
  });

  it('未连接态默认呈现带生图背景的引导首页，点击新建圈子后进入配置流并支持 DiceBear 头像与私有 GitLab 参数', async () => {
    render(createElement(App));
    host({
      type: 'snapshot',
      payload: makeSnapshot(true, makeCircleState({ status: 'disconnected' })),
    });

    fireEvent.click(screen.getByTestId('workbench-tab-circle'));

    // 默认应进入大气引导首页而非直接平铺配置表单，且包含明/暗双主题离线生图背景与顶部本机名片入口
    expect(await screen.findByTestId('circle-onboarding-hero')).toBeTruthy();
    const heroBg = screen.getByTestId('circle-hero-bg') as HTMLImageElement;
    const heroBgDark = screen.getByTestId('circle-hero-bg-dark') as HTMLImageElement;
    expect(heroBg.src).toBeTruthy();
    expect(heroBgDark.src).toBeTruthy();
    expect(screen.getByTestId('circle-hero-identity-pill')).toBeTruthy();
    expect(screen.queryByTestId('circle-setup-panel')).toBeNull();

    // 从引导首页点击「新建团队圈子」直接进入建圈配置页
    fireEvent.click(screen.getByTestId('circle-hero-create-btn'));
    expect(screen.getByTestId('circle-setup-panel')).toBeTruthy();

    fireEvent.change(screen.getByTestId('circle-display-name-input'), { target: { value: '前端小李' } });
    fireEvent.click(screen.getByTestId('circle-avatar-style-notionists'));
    fireEvent.click(screen.getByTestId('circle-avatar-cand-2'));

    fireEvent.change(screen.getByTestId('circle-create-name-input'), { target: { value: '订单核心组' } });
    fireEvent.change(screen.getByTestId('circle-create-invite-input'), { target: { value: 'order-2026' } });
    fireEvent.change(screen.getByTestId('circle-create-gitlab-url'), { target: { value: 'https://gitlab.internal' } });
    fireEvent.click(screen.getByTestId('circle-create-submit-btn'));

    expect(posted).toContainEqual(
      expect.objectContaining({
        type: 'circleSaveConfig',
        payload: expect.objectContaining({
          displayName: '前端小李',
          avatar: 'dicebear:notionists:前端小李-3',
        }),
      }),
    );
    expect(posted).toContainEqual(
      expect.objectContaining({
        type: 'circleCreateRemote',
        payload: expect.objectContaining({
          mode: 'remote',
          circleName: '订单核心组',
          inviteCode: 'order-2026',
          gitlabBaseUrl: 'https://gitlab.internal',
        }),
      }),
    );
  });

  it('视觉改版后的时间线因果连线、分段筛选、Linear 待拍板总入口、悬浮毛玻璃输入框与右栏可读定时和折叠均正常工作', async () => {
    render(createElement(App));
    host({ type: 'snapshot', payload: makeSnapshot(true, makeCircleState()) });

    fireEvent.click(screen.getByTestId('workbench-tab-circle'));

    // 1. Bot 触发消息与队友 AI L2 交付卡聚合成因果连线块，交付卡内含单行内凹 Diff 条（分支 + 行数 + 文件数）
    expect(await screen.findByTestId('circle-causal-block-msg-bot-trigger-1')).toBeTruthy();
    const diffStrip = screen.getByTestId('task-diff-strip-task-1');
    expect(diffStrip.textContent).toContain('halo-circle/task-1');
    expect(diffStrip.textContent).toContain('+14');
    expect(diffStrip.textContent).toContain('-3');
    expect(diffStrip.textContent).toContain('2 个文件');

    // 2. 中栏顶栏「全部 / 待拍板」分段筛选：切到待拍板时过滤普通聊天消息，仅保留待拍板决策卡片
    fireEvent.click(screen.getByTestId('circle-filter-decisions'));
    expect(screen.queryByTestId('circle-chat-msg-msg-bot-trigger-1')).toBeNull();
    expect(screen.getByTestId('circle-task-card-task-1')).toBeTruthy();
    fireEvent.click(screen.getByTestId('circle-filter-all'));
    expect(screen.getByTestId('circle-chat-msg-msg-bot-trigger-1')).toBeTruthy();

    // 3. 右栏云端 Bot 展示人类可读定时文案而非原始 Cron，并支持顶栏折叠/展开右栏
    expect(screen.getByTestId('circle-bot-card-daily-code-scan').textContent).toContain('工作日 08:30 · 内置托管');
    expect(screen.getByTestId('circle-bot-card-nightly-retro').textContent).toContain('每日 02:00 · 慢环进化');
    expect(screen.getByTestId('circle-radar-aside')).toBeTruthy();
    fireEvent.click(screen.getByTestId('circle-toggle-radar-btn'));
    expect(screen.queryByTestId('circle-radar-aside')).toBeNull();
    fireEvent.click(screen.getByTestId('circle-toggle-radar-btn'));
    expect(screen.getByTestId('circle-radar-aside')).toBeTruthy();

    // 4. 底部悬浮毛玻璃输入框：点击快捷 @ 胶囊插入 handle 并发送消息
    const composer = screen.getByTestId('circle-floating-composer');
    expect(composer.className).toContain('surface-glass');
    fireEvent.click(screen.getByRole('button', { name: '@laowang-ai' }));
    const input = screen.getByTestId('circle-composer-input') as HTMLInputElement;
    expect(input.value).toBe('@laowang-ai ');
    fireEvent.change(input, { target: { value: '@laowang-ai 请确认支付回调幂等' } });
    fireEvent.click(screen.getByTestId('circle-composer-send'));
    expect(posted).toContainEqual({
      type: 'circleSendMessage',
      payload: {
        channelId: 'ch-lobby',
        content: '@laowang-ai 请确认支付回调幂等',
      },
    });

    // 5. 左栏顶部 Linear 风格「待拍板」总入口：汇总跨频道所有待拍板事项
    expect(screen.getByTestId('circle-inbox-nav-count').textContent).toBe('2');
    fireEvent.click(screen.getByTestId('circle-nav-inbox'));
    expect(screen.getByTestId('circle-inbox-view')).toBeTruthy();
    expect(screen.getByTestId('circle-task-card-task-1')).toBeTruthy();
    expect(screen.getByTestId('circle-promotion-card-LSN-001')).toBeTruthy();
  });

  it('Cron 可读格式化、因果聚类与 @mention 拆分工具覆盖常见日程与边界', () => {
    const tZh = translator('zh');
    const tEn = translator('en');

    expect(formatCronReadable('30 8 * * 1-5', tZh)).toBe('工作日 08:30');
    expect(formatCronReadable('0 2 * * *', tZh)).toBe('每日 02:00');
    expect(formatCronReadable('0 22 * * 0', tZh)).toBe('每周日 22:00');
    expect(formatCronReadable('*/15 * * * *', tEn)).toBe('Every 15m');
    expect(formatCronReadable('0 */4 * * *', tEn)).toBe('Every 4h');

    const webhookBot = makeCircleState().bots[0]!;
    expect(
      formatBotMeta(
        {
          ...webhookBot,
          cronExpression: undefined,
          triggers: ['gitlab_webhook', 'mention'],
          runtimeMode: 'managed',
        },
        tZh,
      ),
    ).toBe('Webhook 触发 · 内置托管');

    expect(splitCircleMentions('@izrio-ai 检查 order-service 并同步 @laowang-ai')).toEqual([
      { text: '@izrio-ai', isMention: true },
      { text: ' 检查 order-service 并同步 ', isMention: false },
      { text: '@laowang-ai', isMention: true },
    ]);

    const blocks = buildTimelineBlocks(makeCircleState().messages.filter((m) => m.channelId === 'ch-lobby'));
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.root.id).toBe('msg-bot-trigger-1');
    expect(blocks[0]?.linkedTasks.map((m) => m.id)).toEqual(['msg-task-1']);

    // 当 Bot 显式配置了底层和模型时，右栏副标题直观呈现底层与模型名
    expect(
      formatBotMeta(
        {
          ...webhookBot,
          backendKind: 'claude',
          model: 'claude-sonnet-4-6',
        },
        tZh,
      ),
    ).toBe('工作日 08:30 · Claude · claude-sonnet-4-6');
  });

  it('支持点击编辑已有云端 Bot 配置底层/模型/三层 Rules/MCP，并支持在进化资产 Rules & MCP 中新建共享规则与共享 MCP', async () => {
    render(createElement(App));
    host({
      type: 'snapshot',
      payload: {
        ...makeSnapshot(true, makeCircleState()),
        models: {
          options: [
            { provider: 'anthropic', model: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', group: 'Claude', efforts: [] },
          ],
        },
      },
    });

    fireEvent.click(screen.getByTestId('workbench-tab-circle'));

    // 1. 点击右栏已有 Bot 的配置按钮 -> 打开编辑弹窗并填入模型、勾选共享 Skill 与共享 MCP、附加规则
    fireEvent.click(await screen.findByTestId('circle-edit-bot-daily-code-scan'));
    expect(screen.getByTestId('circle-create-bot-dialog')).toBeTruthy();

    fireEvent.change(screen.getByTestId('circle-bot-model-input'), { target: { value: 'claude-sonnet-4-6' } });
    fireEvent.click(screen.getByTestId('circle-bot-skill-csk-sec'));
    fireEvent.click(screen.getByTestId('circle-bot-mcp-cmcp-sentry'));
    fireEvent.change(screen.getByTestId('circle-bot-custom-rules'), { target: { value: '严禁直接调用 .toFixed()' } });
    fireEvent.click(screen.getByTestId('circle-bot-submit'));

    expect(posted).toContainEqual(
      expect.objectContaining({
        type: 'circleUpsertBot',
        payload: expect.objectContaining({
          id: 'bot-daily-code-scan',
          handle: 'daily-code-scan',
          model: 'claude-sonnet-4-6',
          permission: 'read-only',
          useRepoRules: true,
          useCircleLessons: true,
          skillIds: ['csk-sec'],
          customRules: '严禁直接调用 .toFixed()',
          builtinMcpCircle: true,
          builtinMcpGitlab: true,
          mcpServerIds: ['cmcp-sentry'],
        }),
      }),
    );

    // 2. 打开进化资产 -> 切到 Rules & MCP 页签 -> 检验已有共享 Skill/MCP 展示并新建一条共享规则与共享 MCP
    fireEvent.click(screen.getByTestId('circle-open-assets-btn'));
    const rulesMcpTab = screen.getByTestId('circle-assets-tab-rules-mcp');
    fireEvent.mouseDown(rulesMcpTab, { button: 0 });
    fireEvent.click(rulesMcpTab);

    expect(screen.getByTestId('shared-skill-row-csk-sec')).toBeTruthy();
    expect(screen.getByTestId('shared-mcp-row-cmcp-sentry').textContent).toContain('密钥已服务端托管');

    fireEvent.click(screen.getByTestId('circle-add-skill-btn'));
    fireEvent.change(screen.getByTestId('circle-skill-name-input'), { target: { value: 'api-contract-rules' } });
    fireEvent.change(screen.getByTestId('circle-skill-content-input'), { target: { value: '所有分页接口必须返回 total 字段' } });
    fireEvent.click(screen.getByTestId('circle-skill-submit'));
    expect(posted).toContainEqual(
      expect.objectContaining({
        type: 'circleUpsertSharedSkill',
        payload: expect.objectContaining({
          name: 'api-contract-rules',
          content: '所有分页接口必须返回 total 字段',
        }),
      }),
    );

    fireEvent.click(screen.getByTestId('circle-add-mcp-btn'));
    fireEvent.change(screen.getByTestId('circle-mcp-name-input'), { target: { value: 'apifox-ro' } });
    fireEvent.change(screen.getByTestId('circle-mcp-url-input'), { target: { value: 'https://mcp.internal/apifox' } });
    fireEvent.click(screen.getByTestId('circle-mcp-submit'));
    expect(posted).toContainEqual(
      expect.objectContaining({
        type: 'circleUpsertSharedMcp',
        payload: expect.objectContaining({
          name: 'apifox-ro',
          transport: 'http',
          url: 'https://mcp.internal/apifox',
        }),
      }),
    );
  });
});
