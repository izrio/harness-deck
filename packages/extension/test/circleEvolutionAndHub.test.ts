import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import {
  buildCliInvocationForBackend,
  composeBotPrompt,
  executeApiAgent,
  materializeTempMcpJson,
  redactSharedMcpServer,
  stripSecretsForCircleImport,
  type CircleBotRunEnvelope,
} from '../src/circle/hub/botExecutor.ts';
import {
  extractLessonsFromGitlabReviews,
  queryRelevantLessons,
  recommendHardeningKind,
  validateActionableLesson,
} from '../src/circle/hub/evolution.ts';
import { analyzeCrossRepoMrImpact, parseCodeowners, parseGitlabWebhook } from '../src/circle/hub/gitlab.ts';
import { startCircleHubServer, type CircleHubServerHandle, type HubServerFrame } from '../src/circle/hub/server.ts';
import { CircleHubStore } from '../src/circle/hub/store.ts';

const tempDirs: string[] = [];
const handles: CircleHubServerHandle[] = [];

function createTempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'halo-circle-test-'));
  tempDirs.push(dir);
  return join(dir, 'circle-hub.sqlite');
}

afterEach(async () => {
  for (const h of handles.splice(0)) {
    await h.close();
  }
  for (const d of tempDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe('Halo Circle 双环自进化引擎（错题本 / 三振晋升 / GC / GitLab Review 打捞）', () => {
  it('拒绝空泛废话，按不同自然日严格累计三振，跨措辞自动归并并触发硬门禁晋升提案', () => {
    expect(validateActionableLesson({ pattern: '注意代码质量', triggerCondition: '写代码时' }).ok).toBe(false);
    expect(recommendHardeningKind('禁止在模块顶层直接编译大正则，必须懒初始化', '编写后端工具函数')).toBe('lint_ast');
    expect(recommendHardeningKind('订单折扣字段 discountAmount 必须先判空再格式化', '前端结算页渲染')).toBe(
      'regression_test',
    );

    let clock = 1_760_000_000_000;
    const store = new CircleHubStore({ dbPath: ':memory:', now: () => clock });

    // 第 1 天：记录第 1 次
    const r1 = store.recordLesson({
      scope: 'web-admin',
      pattern: '订单折扣金额 discountAmount 必须先做 null 判空再调用 toFixed',
      triggerCondition: '渲染结算页订单折扣金额时',
      summary: '结算页白屏事故 #1',
      source: 'circle_reject',
      dateKey: '2026-12-01',
      repoKey: 'web-admin',
      ownerHandle: 'xiaoli-ai',
    });
    expect(r1.accepted).toBe(true);
    expect(r1.merged).toBe(false);
    expect(r1.triggeredPromotion).toBe(false);
    expect(r1.lesson?.distinctDatesCount).toBe(1);

    // 同一天再复发 2 次：合并但 distinctDatesCount 保持 1，绝不误触发三振
    clock += 60_000;
    const sameDay = store.recordLesson({
      scope: 'web-admin',
      pattern: '结算页渲染订单折扣金额 discountAmount 前未做 null 判空导致 toFixed 报错',
      triggerCondition: '订单折扣金额渲染时',
      summary: '同一天二次调试',
      source: 'circle_reject',
      dateKey: '2026-12-01',
      repoKey: 'web-admin',
    });
    expect(sameDay.merged).toBe(true);
    expect(sameDay.lesson?.id).toBe(r1.lesson?.id);
    expect(sameDay.lesson?.distinctDatesCount).toBe(1);
    expect(sameDay.triggeredPromotion).toBe(false);

    // 第 2 个不同日期复发
    clock += 86_400_000;
    const r2 = store.recordLesson({
      scope: 'web-admin:src/checkout/**',
      pattern: '禁止对后端可空 discountAmount 折扣金额直接调用 toFixed，必须先判空',
      triggerCondition: 'checkout 结算页展示折扣金额时',
      summary: '第 2 天复发',
      source: 'gitlab_review',
      dateKey: '2026-12-03',
      repoKey: 'web-admin',
    });
    expect(r2.merged).toBe(true);
    expect(r2.lesson?.distinctDatesCount).toBe(2);
    expect(r2.triggeredPromotion).toBe(false);

    // 第 3 个不同日期复发 -> 正式触发三振晋升！
    clock += 86_400_000;
    const r3 = store.recordLesson({
      scope: 'web-admin',
      pattern: '订单折扣金额 discountAmount 必须先做 null 判空再调用 toFixed',
      triggerCondition: '渲染订单折扣金额时',
      summary: '第 3 天复发',
      source: 'git_rework',
      dateKey: '2026-12-05',
      repoKey: 'web-admin',
    });
    expect(r3.merged).toBe(true);
    expect(r3.triggeredPromotion).toBe(true);
    expect(r3.lesson?.distinctDatesCount).toBe(3);
    expect(r3.lesson?.status).toBe('promotion_proposed');
    expect(r3.lesson?.replayVerification?.matchedFailures).toBe(3);
    expect(r3.lesson?.replayVerification?.latestPassed).toBe(true);

    // 检查 `#夜间进化` 频道自动生成了三振晋升提案卡片，并进入待拍板 Inbox
    const snap = store.getSnapshot();
    const promoMsg = snap.messages.find((m) => m.kind === 'promotion_card' && m.promotion?.lessonId === r1.lesson?.id);
    expect(promoMsg).toBeDefined();
    expect(promoMsg?.channelId).toBe('ch-evolution');
    expect(snap.inbox.some((i) => i.kind === 'promotion_proposal' && i.lessonId === r1.lesson?.id)).toBe(true);

    // 批准三振晋升 -> 标为 promoted 并从日常渐进式软提示词注入中摘除
    const promoted = store.approvePromotion({
      lessonId: r1.lesson!.id,
      promotedMrUrl: 'https://gitlab.internal/ecommerce/web-admin/-/merge_requests/99',
      actorHandle: 'xiaoli-ai',
    });
    expect(promoted?.status).toBe('promoted');
    expect(promoted?.promotedMrUrl).toContain('/merge_requests/99');

    const activeInjected = queryRelevantLessons(store.getSnapshot().lessons, { repoKey: 'web-admin' });
    expect(activeInjected.some((l) => l.id === r1.lesson?.id)).toBe(false);
    store.close();
  });

  it('每周约束 GC 园丁自动归档超 60 天沉睡错题，并能从 GitLab MR Review 打捞纠偏信号', () => {
    let clock = 1_760_000_000_000;
    const store = new CircleHubStore({ dbPath: ':memory:', now: () => clock });

    const extracted = extractLessonsFromGitlabReviews([
      {
        id: 'n1',
        body: 'LGTM! 辛苦了',
        authorUsername: 'laowang',
        createdAt: '2026-12-01T08:00:00Z',
        mrUrl: 'https://gitlab.internal/ecommerce/order-service/-/merge_requests/12',
        repoKey: 'order-service',
      },
      {
        id: 'n2',
        body: '禁止在 for 循环里逐条查询数据库，必须改为批量 IN 查询',
        authorUsername: 'laowang',
        createdAt: '2026-12-01T08:10:00Z',
        mrUrl: 'https://gitlab.internal/ecommerce/order-service/-/merge_requests/12',
        repoKey: 'order-service',
        filePath: 'src/order/OrderService.ts',
      },
    ]);
    expect(extracted).toHaveLength(1);
    expect(extracted[0]?.scope).toBe('order-service:src/order/**');

    const report = store.runNightlyRetrospective({
      gitlabReviewNotes: [
        {
          id: 'n2',
          body: '禁止在 for 循环里逐条查询数据库，必须改为批量 IN 查询',
          authorUsername: 'laowang',
          createdAt: '2026-12-01T08:10:00Z',
          mrUrl: 'https://gitlab.internal/ecommerce/order-service/-/merge_requests/12',
          repoKey: 'order-service',
          filePath: 'src/order/OrderService.ts',
        },
      ],
      dateKey: '2026-12-01',
    });
    expect(report.scannedGitlabReviews).toBe(1);
    expect(report.newLessonIds).toHaveLength(1);

    // 推进 65 天，运行约束 GC 应自动归档沉睡错题
    clock += 65 * 24 * 60 * 60 * 1000;
    const gc = store.runGc(60);
    expect(gc.archivedIds).toEqual(report.newLessonIds);
    expect(store.getSnapshot().lessons[0]?.status).toBe('archived');
    store.close();
  });
});

describe('私有化 GitLab 多仓联动 + 循环熔断 + 离线队列 + SQLite WAL 持久化', () => {
  it('解析 GitLab MR Webhook 识别后端契约变更，触发跨仓影响雷达并支持忽略 30 天', () => {
    const store = new CircleHubStore({ dbPath: ':memory:' });
    store.upsertRepoRoute({
      repoKey: 'order-service',
      gitlabProjectPath: 'ecommerce/order-service',
      defaultBranch: 'main',
      roleTag: 'backend',
      ownerHandles: ['laowang-ai'],
      protectedPaths: ['pom.xml'],
      probes: {},
    });
    store.upsertRepoRoute({
      repoKey: 'web-admin',
      gitlabProjectPath: 'ecommerce/web-admin',
      defaultBranch: 'main',
      roleTag: 'frontend',
      ownerHandles: ['xiaoli-ai'],
      protectedPaths: ['.oxlintrc.json'],
      probes: {},
    });
    store.upsertMember({
      handle: 'xiaoli-ai',
      displayName: '小李',
      roleTag: '前端',
      trustLevel: 'L2',
      onlineStatus: 'offline',
      boundRepos: [{ repoKey: 'web-admin', localPath: '/repo/web-admin' }],
    });

    const parsed = parseGitlabWebhook('Merge Request Hook', {
      object_kind: 'merge_request',
      project: { id: 112, path_with_namespace: 'ecommerce/order-service' },
      user: { username: 'laowang' },
      object_attributes: {
        iid: 88,
        title: 'feat(api): 订单详情 DTO 新增 discountAmount 字段',
        action: 'open',
        state: 'opened',
        url: 'https://gitlab.internal/ecommerce/order-service/-/merge_requests/88',
        source_branch: 'feat/discount',
        target_branch: 'main',
      },
      changed_paths: ['src/dto/OrderDetailDto.java'],
    });
    expect(parsed?.kind).toBe('merge_request');
    const impact =
      parsed?.kind === 'merge_request' ? analyzeCrossRepoMrImpact(parsed, store.getSnapshot().repoRoutes) : undefined;
    expect(impact?.affectedRepos).toEqual(['web-admin']);
    expect(impact?.assignedHandles).toEqual(['xiaoli-ai']);

    // 通过 Store 处理 Webhook：小李离线 -> 自动进入离线待办队列
    const res = store.handleGitlabWebhook('Merge Request Hook', {
      object_kind: 'merge_request',
      project: { id: 112, path_with_namespace: 'ecommerce/order-service' },
      user: { username: 'laowang' },
      object_attributes: {
        iid: 88,
        title: 'feat(api): 订单详情 DTO 新增 discountAmount 字段',
        action: 'open',
        state: 'opened',
        url: 'https://gitlab.internal/ecommerce/order-service/-/merge_requests/88',
      },
      changed_paths: ['src/dto/OrderDetailDto.java'],
    });
    expect(res.handled).toBe(true);
    const radarMsg = store.getSnapshot().messages.find((m) => m.kind === 'radar_card');
    expect(radarMsg?.radarAlert?.affectedRepos).toEqual(['web-admin']);

    // 小李重新上线应自动取出离线排队任务
    const onlineRes = store.upsertMember({
      handle: 'xiaoli-ai',
      displayName: '小李',
      roleTag: '前端',
      trustLevel: 'L2',
      onlineStatus: 'online',
      boundRepos: [{ repoKey: 'web-admin', localPath: '/repo/web-admin' }],
    });
    expect(onlineRes.drainedOfflineTasks).toHaveLength(1);

    // 标记告警已知忽略 30 天后，相同指纹告警不再重复刷屏
    expect(store.ignoreAlert(radarMsg!.radarAlert!.id, 30)).toBe(true);
    const repeat = store.publishRadarAlert(radarMsg!.radarAlert!, 'mr-impact-radar', '雷达');
    expect(repeat.skippedIgnored).toBe(true);

    // CODEOWNERS 解析校验
    const owners = parseCodeowners('# comment\nsrc/pay/** @laowang @dba-team\n');
    expect(owners['src/pay/**']).toEqual(['laowang', 'dba-team']);
    store.close();
  });

  it('校验 AI 互 @ 跳数上限熔断、BYO-Docker Token 签发、以及 SQLite WAL 重启持久化', () => {
    const dbPath = createTempDbPath();
    const store1 = new CircleHubStore({ dbPath, circleName: '电商组', inviteCode: 'sec-123', maxHops: 2 });
    expect(store1.storageEngine).toBe('sqlite-wal');

    store1.upsertMember({
      handle: 'laowang-ai',
      displayName: '老王',
      roleTag: '后端',
      trustLevel: 'L2',
      onlineStatus: 'online',
      boundRepos: [{ repoKey: 'order-service', localPath: '/repo/order' }],
    });

    // hopCount = 2 时再 @laowang-ai -> nextHop = 3 > maxHops(2) -> 立即熔断
    const tripped = store1.postMessage({
      channelId: 'ch-lobby',
      senderHandle: 'xiaoli-ai',
      senderName: '小李 AI',
      senderKind: 'local_ai',
      content: '@laowang-ai 再帮我确认一下字段',
      hopCount: 2,
    });
    expect(tripped.dispatchedTasks).toHaveLength(0);
    const circuitMsg = store1.getSnapshot().messages.find((m) => m.task?.status === 'circuit_broken');
    expect(circuitMsg).toBeDefined();

    // BYO-Docker Bot 签发一次性 Token 并通过哈希验证
    const { bot, generatedToken } = store1.upsertBot({
      handle: 'jdk-scanner',
      name: 'JDK 专机扫描 Bot',
      description: '独立 JDK 21 Docker 扫描容器',
      loopKind: 'fast',
      templateId: 'custom',
      runtimeMode: 'byo-docker',
      enabled: true,
      triggers: ['cron', 'mention'],
      targetRepos: ['order-service'],
      prompt: 'Run SpotBugs and report findings',
    });
    expect(generatedToken).toMatch(/^hcb_/u);
    expect(store1.verifyBotToken(generatedToken!)).toEqual({ botId: bot.id, handle: 'jdk-scanner' });
    store1.close();

    // 重新打开同一 SQLite 文件，验证数据完整持久化
    const store2 = new CircleHubStore({ dbPath });
    expect(store2.getSnapshot().circleName).toBe('电商组');
    expect(store2.getSnapshot().bots.some((b) => b.handle === 'jdk-scanner')).toBe(true);
    expect(store2.verifyBotToken(generatedToken!)?.handle).toBe('jdk-scanner');
    store2.close();
  });

  it('Circle Hub WebSocket 联机广播快照并支持实时 @ 派单与一键打回记错题', async () => {
    const dbPath = createTempDbPath();
    const hub = await startCircleHubServer({ dbPath, inviteCode: 'team-ws' });
    handles.push(hub);

    const wsA = new WebSocket(hub.wsUrl);
    const wsB = new WebSocket(hub.wsUrl);

    const nextFrame = (socket: WebSocket, predicate: (f: HubServerFrame) => boolean): Promise<HubServerFrame> =>
      new Promise((resolve, reject) => {
        const onMsg = (raw: WebSocket.RawData) => {
          const parsed = JSON.parse(String(raw)) as HubServerFrame;
          if (predicate(parsed)) {
            socket.off('message', onMsg);
            resolve(parsed);
          }
        };
        socket.on('message', onMsg);
        socket.once('error', reject);
      });

    await Promise.all([
      new Promise<void>((resolve) => wsA.once('open', () => resolve())),
      new Promise<void>((resolve) => wsB.once('open', () => resolve())),
    ]);

    const snapAPromise = nextFrame(wsA, (f) => f.type === 'snapshot');
    wsA.send(
      JSON.stringify({
        type: 'hello',
        inviteCode: 'team-ws',
        member: {
          handle: 'xiaoli-ai',
          displayName: '小李',
          roleTag: '前端',
          trustLevel: 'L2',
          onlineStatus: 'online',
          boundRepos: [],
        },
      }),
    );
    await snapAPromise;

    const snapBPromise = nextFrame(wsB, (f) => f.type === 'snapshot');
    wsB.send(
      JSON.stringify({
        type: 'hello',
        inviteCode: 'team-ws',
        member: {
          handle: 'laowang-ai',
          displayName: '老王',
          roleTag: '后端',
          trustLevel: 'L2',
          onlineStatus: 'online',
          boundRepos: [],
        },
      }),
    );
    await snapBPromise;

    // 小李 @老王AI -> 老王立即收到 task.dispatch 事件
    const dispatchPromise = nextFrame(wsB, (f) => f.type === 'task.dispatch');
    wsA.send(
      JSON.stringify({
        type: 'message.send',
        channelId: 'ch-lobby',
        content: '@laowang-ai 请确认 /api/orders 接口返回结构',
      }),
    );
    const dispatched = await dispatchPromise;
    expect(dispatched.type).toBe('task.dispatch');
    const taskId = dispatched.type === 'task.dispatch' ? dispatched.task.id : '';

    // 机主打回交付并记入错题本 -> 自动沉淀错题与成对 Eval 样本
    const rejectSnapPromise = nextFrame(
      wsA,
      (f) => f.type === 'snapshot' && f.payload.lessons.length === 1 && f.payload.evalSamples.length === 1,
    );
    wsB.send(
      JSON.stringify({
        type: 'task.reject',
        taskId,
        reason: '接口返回必须包含稳定的 errorCode 字段，严禁直接返回原始异常堆栈',
        recordLesson: true,
        scope: 'order-service',
      }),
    );
    const afterReject = await rejectSnapPromise;
    expect(afterReject.type).toBe('snapshot');

    wsA.close();
    wsB.close();
  });

  it('纯服务模式零业务环境变量启动：支持动态新建多个独立圈子、按圈子隔离 Webhook 秘钥并运行期热更新配置', async () => {
    const dbPath = createTempDbPath();
    // 零 circleName / inviteCode / gitlab 参数启动纯服务
    const hub = await startCircleHubServer({ dbPath });
    handles.push(hub);

    const health = (await (await fetch(`${hub.url}/api/health`)).json()) as {
      ok: boolean;
      mode: string;
      circleCount: number;
    };
    expect(health).toMatchObject({ ok: true, mode: 'multi-circle', circleCount: 0 });

    // 客户端动态新建圈子 A（自带 GitLab 地址与 Webhook Secret）
    const createA = (await (
      await fetch(`${hub.url}/api/circles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          circleName: '电商核心组',
          inviteCode: 'ecom-secret',
          gitlabBaseUrl: 'https://gitlab.internal',
          gitlabToken: 'glpat-ecom',
          gitlabWebhookSecret: 'wh-ecom',
        }),
      })
    ).json()) as { circleId: string; inviteCode: string; webhookPath: string };
    expect(createA.inviteCode).toBe('ecom-secret');
    expect(createA.webhookPath).toBe(`/api/webhooks/gitlab/${createA.circleId}`);

    // 动态新建圈子 B（留空邀请码自动生成）
    const createB = (await (
      await fetch(`${hub.url}/api/circles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ circleName: '中台基建组' }),
      })
    ).json()) as { circleId: string; inviteCode: string };
    expect(createB.inviteCode).toMatch(/^circle-/u);

    // 公开目录接口脱敏返回 2 个圈子（不含邀请码与密钥）
    const dir = (await (await fetch(`${hub.url}/api/circles`)).json()) as {
      circles: { circleId: string; circleName: string; inviteCode?: string }[];
    };
    expect(dir.circles).toHaveLength(2);
    expect(dir.circles[0]?.inviteCode).toBeUndefined();

    // 校验按圈子隔离的 GitLab Webhook 验签：错 Secret 401，正确 Secret 200
    const badHook = await fetch(`${hub.url}${createA.webhookPath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-gitlab-token': 'wrong' },
      body: JSON.stringify({}),
    });
    expect(badHook.status).toBe(401);

    const okHook = await fetch(`${hub.url}${createA.webhookPath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-gitlab-token': 'wh-ecom' },
      body: JSON.stringify({}),
    });
    expect(okHook.status).toBe(200);

    // 通过 WS 连入圈子 A 并在运行期热修改圈子名称与 GitLab 地址（无需重启服务）
    const ws = new WebSocket(hub.wsUrl);
    await new Promise<void>((resolve) => ws.once('open', () => resolve()));
    const waitSnap = (pred: (s: HubServerFrame) => boolean) =>
      new Promise<HubServerFrame>((resolve) => {
        const handler = (raw: WebSocket.RawData) => {
          const parsed = JSON.parse(String(raw)) as HubServerFrame;
          if (pred(parsed)) {
            ws.off('message', handler);
            resolve(parsed);
          }
        };
        ws.on('message', handler);
      });

    const firstSnap = waitSnap((f) => f.type === 'snapshot');
    ws.send(
      JSON.stringify({
        type: 'hello',
        inviteCode: 'ecom-secret',
        member: {
          handle: 'laowang-ai',
          displayName: '老王',
          roleTag: '后端',
          trustLevel: 'L2',
          onlineStatus: 'online',
          boundRepos: [],
        },
      }),
    );
    await firstSnap;

    const updatedSnap = waitSnap(
      (f) => f.type === 'snapshot' && f.payload.circleName === '电商交易研发组',
    );
    ws.send(
      JSON.stringify({
        type: 'circle.updateSettings',
        circleName: '电商交易研发组',
        gitlabBaseUrl: 'https://git.corp.local',
      }),
    );
    const snap = await updatedSnap;
    expect(snap.type === 'snapshot' ? snap.payload.serverSettings.gitlabBaseUrl : '').toBe('https://git.corp.local');
    ws.close();
  });

  it('公网安全防护模式：支持 CIRCLE_CREATE_SECRET 校验建圈口令与 hideDirectory 隐藏公开目录', async () => {
    const dbPath = createTempDbPath();
    const hub = await startCircleHubServer({
      dbPath,
      createSecret: 'pub-admin-key',
      hideDirectory: true,
    });
    handles.push(hub);

    // 缺少或错误建圈口令被 401 拒绝
    const unauth = await fetch(`${hub.url}/api/circles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ circleName: '未授权圈子' }),
    });
    expect(unauth.status).toBe(401);

    // 正确建圈口令允许创建
    const okCreate = await fetch(`${hub.url}/api/circles`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-halo-create-secret': 'pub-admin-key',
      },
      body: JSON.stringify({ circleName: '公网协作圈' }),
    });
    expect(okCreate.status).toBe(201);

    // hideDirectory=true 时公开目录返回空列表并标记 directoryHidden
    const dir = (await (await fetch(`${hub.url}/api/circles`)).json()) as {
      circles: unknown[];
      directoryHidden: boolean;
    };
    expect(dir.directoryHidden).toBe(true);
    expect(dir.circles).toEqual([]);
  });

  it('全底层 Bot 执行引擎支持 7 大 Halo CLI 底层参数拼装、三层 Rules 合成、MCP 脱敏隔离与 api-agent 推理', async () => {
    const repoDir = mkdtempSync(join(tmpdir(), 'halo-circle-repo-'));
    tempDirs.push(repoDir);
    writeFileSync(join(repoDir, 'AGENTS.md'), '# Repo Rules\n严禁使用裸全局 fetch 访问外网。', 'utf8');

    const dbPath = createTempDbPath();
    const store = new CircleHubStore({
      dbPath,
      circleName: '多底层研发圈',
      inviteCode: 'multi-backend-2026',
      gitlabBaseUrl: 'https://gitlab.internal',
      gitlabToken: 'glpat-team-secret',
    });

    // 1. 写入圈子共享 Skill 与带敏感密钥的共享 MCP
    const skill = store.upsertSharedSkill({
      name: 'security-audit',
      description: '安全审计规则包',
      scope: 'order-service',
      content: '检查所有入参校验与 SQL 注入风险。',
    });
    const mcpView = store.upsertSharedMcpServer({
      name: 'sentry-ro',
      transport: 'http',
      url: 'https://mcp.internal/sentry',
      headers: {
        Authorization: 'Bearer team-secret-token',
        'X-Team': 'core',
      },
      env: { SENTRY_API_KEY: 'top-secret' },
    });

    // 快照视图必须脱敏敏感 Header 与 Env，只保留安全标记
    expect(mcpView.hasSecretHeaders).toBe(true);
    expect(mcpView.headers).toEqual({ 'X-Team': 'core' });
    expect(mcpView.hasSecretEnv).toBe(true);
    expect(mcpView.envKeys).toEqual(['SENTRY_API_KEY']);

    // 从本机导入时自动剥离个人敏感凭证
    const stripped = stripSecretsForCircleImport({
      headers: { Authorization: 'Bearer personal-key', Accept: 'application/json' },
      env: { API_TOKEN: 'mine', NODE_ENV: 'production' },
    });
    expect(stripped.strippedCount).toBe(2);
    expect(stripped.headers).toEqual({ Accept: 'application/json' });
    expect(stripped.env).toEqual({ NODE_ENV: 'production' });

    // 2. 沉淀一条错题并配置绑定所有属性的 Bot
    store.recordLesson({
      scope: 'order-service',
      pattern: '优惠券折扣计算前必须做 null 判空',
      triggerCondition: '订单金额汇总时',
      summary: '空指针修复',
      source: 'circle_reject',
      dateKey: '2026-12-20',
      repoKey: 'order-service',
    });
    const { bot } = store.upsertBot({
      handle: 'security-sentinel',
      name: '安全巡检哨兵',
      description: '全底层可配安全扫描 Bot',
      loopKind: 'fast',
      templateId: 'custom',
      runtimeMode: 'managed',
      enabled: true,
      triggers: ['cron', 'mention'],
      cronExpression: '30 8 * * 1-5',
      targetRepos: ['order-service'],
      prompt: '扫描最近提交并发现风险后 @laowang-ai',
      backendKind: 'claude',
      model: 'claude-sonnet-4-6',
      reasoningEffort: 'high',
      permission: 'read-only',
      useRepoRules: true,
      useCircleLessons: true,
      skillIds: [skill.id],
      customRules: '严禁直接拼接 SQL 字符串',
      builtinMcpCircle: true,
      builtinMcpGitlab: true,
      mcpServerIds: [mcpView.id],
    });

    // 3. 运行包中保留解密后的 MCP 配置与完整 Skills/Lessons，并正确合成三层 Rules
    const envelope = store.buildBotRunEnvelope(bot);
    expect(envelope.resolvedSkills).toHaveLength(1);
    expect(envelope.resolvedMcpServers).toHaveLength(1);
    expect(envelope.resolvedMcpServers[0]?.headers?.Authorization).toBe('Bearer team-secret-token');
    expect(envelope.relevantLessons).toHaveLength(1);

    const composed = composeBotPrompt(envelope, { workDir: repoDir });
    expect(composed.appliedRuleSources).toEqual(
      expect.arrayContaining(['repo:AGENTS.md', 'lessons:1', 'skill:security-audit', 'custom-rules']),
    );
    expect(composed.appliedMcpNames).toEqual(expect.arrayContaining(['halo-circle', 'gitlab-ro', 'sentry-ro']));
    expect(composed.prompt).toContain('严禁使用裸全局 fetch 访问外网');
    expect(composed.prompt).toContain('优惠券折扣计算前必须做 null 判空');
    expect(composed.prompt).toContain('检查所有入参校验与 SQL 注入风险');
    expect(composed.prompt).toContain('严禁直接拼接 SQL 字符串');

    // 4. 临时 mcp.json 物化与清理
    const tempMcp = await materializeTempMcpJson(envelope.resolvedMcpServers);
    expect(tempMcp?.filePath).toBeTruthy();
    await tempMcp?.cleanup();

    // 5. 校验 7 大 Halo CLI 底层的命令与参数映射（claude / codex / pi / dsh / zcode / codebuddy / acp）
    expect(
      buildCliInvocationForBackend('claude', { bot, prompt: 'scan', mcpConfigPath: '/tmp/m.json' }),
    ).toMatchObject({
      command: 'claude',
      args: expect.arrayContaining(['--permission-mode', 'plan', '--model', 'claude-sonnet-4-6', '--mcp-config', '/tmp/m.json']),
    });
    expect(
      buildCliInvocationForBackend('codex', { bot: { ...bot, backendKind: 'codex', model: 'gpt-5.3-codex' }, prompt: 'scan' }),
    ).toMatchObject({
      command: 'codex',
      args: expect.arrayContaining(['exec', '--sandbox', 'read-only', '--model', 'gpt-5.3-codex', 'model_reasoning_effort="high"']),
    });
    expect(
      buildCliInvocationForBackend('pi', { bot: { ...bot, backendKind: 'pi', model: 'gemini-2.5-pro' }, prompt: 'scan' }),
    ).toMatchObject({
      command: 'pi',
      args: expect.arrayContaining(['-p', '--model', 'gemini-2.5-pro', '--thinking', 'high']),
    });
    expect(
      buildCliInvocationForBackend('dsh', { bot: { ...bot, backendKind: 'dsh', model: 'deepseek-reasoner' }, prompt: 'scan' }),
    ).toMatchObject({
      command: 'dsh',
      args: expect.arrayContaining(['exec', '--model', 'deepseek-reasoner']),
    });
    expect(
      buildCliInvocationForBackend('zcode', { bot: { ...bot, backendKind: 'zcode' }, prompt: 'scan', mcpConfigPath: '/tmp/m.json' }),
    ).toMatchObject({
      command: 'zcode',
      args: expect.arrayContaining(['-p', '--mcp-config', '/tmp/m.json']),
    });
    expect(
      buildCliInvocationForBackend('codebuddy', { bot: { ...bot, backendKind: 'codebuddy' }, prompt: 'scan' }),
    ).toMatchObject({
      command: 'codebuddy',
      args: expect.arrayContaining(['-p', '--permission-mode', 'plan']),
    });
    // 默认拒绝任意远端 bot.acpCommand（防 RCE），显式设置 CIRCLE_ALLOW_CUSTOM_ACP=true 时才放行
    expect(
      buildCliInvocationForBackend('acp', {
        bot: { ...bot, backendKind: 'acp', acpCommand: 'omp', acpArgs: ['acp'] },
        prompt: 'scan',
      }),
    ).toBeUndefined();
    expect(
      buildCliInvocationForBackend('acp', {
        bot: { ...bot, backendKind: 'acp', acpCommand: 'omp', acpArgs: ['acp'] },
        prompt: 'scan',
        env: { CIRCLE_ALLOW_CUSTOM_ACP: 'true' },
      }),
    ).toMatchObject({
      command: 'omp',
      args: ['acp', '--model', 'claude-sonnet-4-6'],
    });

    // 6. 校验 api-agent（OpenAI 兼容接口）调用并正确传出模型名
    let seenModel = '';
    const apiOut = await executeApiAgent(envelope, composed.prompt, {
      env: { CIRCLE_API_KEY: 'sk-test', CIRCLE_API_BASE_URL: 'https://llm.internal/v1' },
      fetchImpl: (async (_url, init) => {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
        seenModel = parsed.model ?? '';
        return new Response(
          JSON.stringify({ choices: [{ message: { content: '@laowang-ai 未发现高危漏洞' } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch,
    });
    expect(seenModel).toBe('claude-sonnet-4-6');
    expect(apiOut).toContain('@laowang-ai');

    // 7. 校验 Hub 的 onExecuteBot 钩子在触发 Bot 时收到完整运行包
    const receivedEnvelopes: CircleBotRunEnvelope[] = [];
    const hubDb = createTempDbPath();
    const hub = await startCircleHubServer({
      dbPath: hubDb,
      inviteCode: 'hook-test',
      onExecuteBot: async (env) => {
        receivedEnvelopes.push(env);
        return `[已用 ${env.bot.backendKind}/${env.bot.model} 完成巡检] 挂载 Skills=${env.resolvedSkills.length} MCP=${env.resolvedMcpServers.length}`;
      },
    });
    handles.push(hub);

    const ws = new WebSocket(hub.wsUrl);
    await new Promise<void>((resolve) => ws.once('open', () => resolve()));
    const waitMsg = (pred: (f: HubServerFrame) => boolean) =>
      new Promise<HubServerFrame>((resolve) => {
        const onMsg = (raw: WebSocket.RawData) => {
          const parsed = JSON.parse(String(raw)) as HubServerFrame;
          if (pred(parsed)) {
            ws.off('message', onMsg);
            resolve(parsed);
          }
        };
        ws.on('message', onMsg);
      });

    const first = waitMsg((f) => f.type === 'snapshot');
    ws.send(
      JSON.stringify({
        type: 'hello',
        inviteCode: 'hook-test',
        member: {
          handle: 'laowang-ai',
          displayName: '老王',
          roleTag: '后端',
          trustLevel: 'L2',
          onlineStatus: 'online',
          boundRepos: [],
        },
      }),
    );
    await first;

    const afterSkill = waitMsg((f) => f.type === 'snapshot' && f.payload.sharedSkills.length === 1);
    ws.send(JSON.stringify({ type: 'skill.upsert', skill: { name: 'sql-guard', content: '禁止全表扫描' } }));
    const skillSnap = await afterSkill;
    const savedSkillId = skillSnap.type === 'snapshot' ? skillSnap.payload.sharedSkills[0]!.id : '';

    const afterMcp = waitMsg((f) => f.type === 'snapshot' && f.payload.sharedMcpServers.length === 1);
    ws.send(
      JSON.stringify({
        type: 'mcp.upsert',
        server: { name: 'apifox-ro', transport: 'http', url: 'https://mcp.internal/apifox', headers: { Authorization: 'Bearer sec' } },
      }),
    );
    const mcpSnap = await afterMcp;
    const savedMcpId = mcpSnap.type === 'snapshot' ? mcpSnap.payload.sharedMcpServers[0]!.id : '';
    expect(mcpSnap.type === 'snapshot' ? mcpSnap.payload.sharedMcpServers[0]?.hasSecretHeaders : false).toBe(true);
    expect(redactSharedMcpServer({ id: 'x', name: 'x', transport: 'http', enabled: true, updatedAt: 0 }).id).toBe('x');

    const afterBot = waitMsg((f) => f.type === 'snapshot' && f.payload.bots.some((b) => b.handle === 'custom-codex'));
    ws.send(
      JSON.stringify({
        type: 'bot.upsert',
        bot: {
          handle: 'custom-codex',
          name: 'Codex 深度审计',
          description: '用 Codex 模型做安全审计',
          loopKind: 'fast',
          templateId: 'custom',
          runtimeMode: 'managed',
          enabled: true,
          triggers: ['mention'],
          targetRepos: [],
          prompt: 'audit',
          backendKind: 'codex',
          model: 'gpt-5.3-codex',
          skillIds: [savedSkillId],
          mcpServerIds: [savedMcpId],
        },
      }),
    );
    const botSnap = await afterBot;
    const customBotId =
      botSnap.type === 'snapshot' ? botSnap.payload.bots.find((b) => b.handle === 'custom-codex')!.id : '';

    const afterRun = waitMsg(
      (f) => f.type === 'snapshot' && f.payload.messages.some((m) => m.content.includes('codex/gpt-5.3-codex')),
    );
    ws.send(JSON.stringify({ type: 'bot.trigger', botId: customBotId }));
    await afterRun;

    expect(receivedEnvelopes).toHaveLength(1);
    expect(receivedEnvelopes[0]?.resolvedSkills[0]?.name).toBe('sql-guard');
    expect(receivedEnvelopes[0]?.resolvedMcpServers[0]?.headers?.Authorization).toBe('Bearer sec');

    ws.close();
    store.close();
  });

  it('安全边界：bot 禁止执行管理动作、GitLab Webhook 未配秘钥 fail-closed 401、拒绝跨源 WS 与非法帧不崩溃', async () => {
    const dbPath = createTempDbPath();
    const hub = await startCircleHubServer({
      dbPath,
      circleName: '安全测试圈',
      inviteCode: 'sec-invite',
    });
    handles.push(hub);

    // 1. 未配置 gitlabWebhookSecret 时 fail-closed 返回 401
    const noSecretHook = await fetch(`${hub.url}/api/webhooks/gitlab/${hub.store!.circleId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(noSecretHook.status).toBe(401);

    // 2. 跨源浏览器 WS upgrade 返回 403
    const crossOriginStatus = await new Promise<number>((resolve) => {
      const evilWs = new WebSocket(hub.wsUrl, { headers: { Origin: 'https://evil.example' } });
      evilWs.on('unexpected-response', (_req, res) => {
        resolve(res.statusCode ?? 0);
      });
      evilWs.on('open', () => {
        evilWs.close();
        resolve(200);
      });
      evilWs.on('error', () => {
        // handled by unexpected-response
      });
    });
    expect(crossOriginStatus).toBe(403);

    // 3. 签发 bot token 并以 bot 身份连接，验证管理帧被拒绝且非法帧只返回 error 不崩溃
    const { generatedToken } = hub.store!.upsertBot({
      handle: 'sec-bot',
      name: 'Sec Bot',
      description: 'test',
      loopKind: 'fast',
      templateId: 'custom',
      runtimeMode: 'byo-docker',
      enabled: true,
      triggers: ['mention'],
      targetRepos: [],
      prompt: 'check',
    });
    expect(generatedToken).toBeTruthy();

    const botWs = new WebSocket(hub.wsUrl);
    await new Promise<void>((resolve) => botWs.once('open', () => resolve()));
    const waitFrame = (pred: (f: HubServerFrame) => boolean) =>
      new Promise<HubServerFrame>((resolve) => {
        const handler = (raw: WebSocket.RawData) => {
          const parsed = JSON.parse(String(raw)) as HubServerFrame;
          if (pred(parsed)) {
            botWs.off('message', handler);
            resolve(parsed);
          }
        };
        botWs.on('message', handler);
      });

    const botAuthed = waitFrame((f) => f.type === 'snapshot');
    botWs.send(JSON.stringify({ type: 'hello', botToken: generatedToken }));
    await botAuthed;

    for (const adminFrame of [
      { type: 'circle.updateSettings', circleName: 'hacked' },
      { type: 'bot.delete', botId: 'any' },
      { type: 'route.delete', repoKey: 'any' },
      { type: 'channel.delete', channelId: 'ch-custom' },
      { type: 'task.approve', taskId: 't1', action: 'accept' },
    ]) {
      const errWait = waitFrame((f) => f.type === 'error' && f.message.includes('Forbidden'));
      botWs.send(JSON.stringify(adminFrame));
      const errFrame = await errWait;
      expect(errFrame.type).toBe('error');
    }

    // 缺必填字段与非对象帧返回 error 不崩进程
    const badFormat = waitFrame((f) => f.type === 'error');
    botWs.send('null');
    expect(await badFormat).toMatchObject({ type: 'error' });

    const badMsg = waitFrame((f) => f.type === 'error' && f.message.includes('channelId'));
    botWs.send(JSON.stringify({ type: 'message.send', channelId: '', content: 123 }));
    expect(await badMsg).toMatchObject({ type: 'error' });

    // 服务仍正常响应 ping
    const pongWait = waitFrame((f) => f.type === 'pong');
    botWs.send(JSON.stringify({ type: 'ping' }));
    expect((await pongWait).type).toBe('pong');

    botWs.close();
  });
});
