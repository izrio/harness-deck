import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { computeNextRunAt, isValidCronExpression, matchesCronAt } from '../src/circle/hub/cron.ts';
import { scanLocalGitReworks } from '../src/circle/hub/evolution.ts';
import {
  startCircleHubServer,
  type CircleHubServerHandle,
  type HubClientFrame,
  type HubServerFrame,
} from '../src/circle/hub/server.ts';
import { CircleHubStore, type CircleHubSnapshot } from '../src/circle/hub/store.ts';
import {
  canAutoCreateMr,
  collectWorktreeGitDiff,
  runDeterministicVerification,
} from '../src/circle/verificationProof.ts';

const INVITE_CODE = 'circle-it-2026';
const tempDirs: string[] = [];
const handles: CircleHubServerHandle[] = [];
const sockets: WebSocket[] = [];
const worktrees: { readonly baseDir: string; readonly worktreeDir: string }[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', args, {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'] as const,
    encoding: 'utf8',
    timeout: 30_000,
  });
}

function createBuggyGitRepo(): { readonly baseDir: string; readonly worktreeDir: string } {
  const root = createTempDir('halo-circle-worktree-');
  const baseDir = join(root, 'base');
  const worktreeDir = join(root, 'fix-add');
  mkdirSync(baseDir, { recursive: true });
  git(baseDir, ['-c', 'init.defaultBranch=main', 'init', '-q']);
  git(baseDir, ['config', 'user.name', 'Halo Circle Test']);
  git(baseDir, ['config', 'user.email', 'circle-test@example.com']);
  writeFileSync(join(baseDir, 'math.mjs'), 'export const add = (a, b) => a - b;\n', 'utf8');
  git(baseDir, ['add', 'math.mjs']);
  git(baseDir, ['commit', '-q', '-m', 'chore: initial buggy math']);
  git(baseDir, ['worktree', 'add', '-q', '-b', 'fix-add', worktreeDir]);
  worktrees.push({ baseDir, worktreeDir });
  return { baseDir, worktreeDir };
}

function commitFile(repoDir: string, relPath: string, content: string, message: string): string {
  const fullPath = join(repoDir, relPath);
  mkdirSync(join(fullPath, '..'), { recursive: true });
  writeFileSync(fullPath, content, 'utf8');
  git(repoDir, ['add', relPath]);
  git(repoDir, ['commit', '-q', '-m', message]);
  return git(repoDir, ['rev-parse', 'HEAD']).trim();
}

interface WsPeer {
  readonly send: (frame: HubClientFrame) => void;
  readonly waitFrame: (
    predicate: (frame: HubServerFrame) => boolean,
    timeoutMs?: number,
  ) => Promise<HubServerFrame>;
  readonly waitSnapshot: (
    predicate: (snapshot: CircleHubSnapshot) => boolean,
    timeoutMs?: number,
  ) => Promise<CircleHubSnapshot>;
  readonly latestSnapshot: () => CircleHubSnapshot | undefined;
  readonly close: () => void;
}

function openWebSocket(wsUrl: string): Promise<WebSocket> {
  const ws = new WebSocket(wsUrl);
  sockets.push(ws);
  return new Promise<WebSocket>((resolve, reject) => {
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function createWsPeer(ws: WebSocket): WsPeer {
  let latest: CircleHubSnapshot | undefined;
  ws.on('message', (raw: WebSocket.RawData) => {
    const frame = JSON.parse(String(raw)) as HubServerFrame;
    if (frame.type === 'snapshot') latest = frame.payload;
  });

  const waitFrame = (
    predicate: (frame: HubServerFrame) => boolean,
  ): Promise<HubServerFrame> =>
    new Promise<HubServerFrame>((resolve, reject) => {
      const onMsg = (raw: WebSocket.RawData) => {
        const frame = JSON.parse(String(raw)) as HubServerFrame;
        if (!predicate(frame)) return;
        ws.off('message', onMsg);
        ws.off('error', onErr);
        resolve(frame);
      };
      const onErr = (err: Error) => {
        ws.off('message', onMsg);
        reject(err);
      };
      ws.on('message', onMsg);
      ws.once('error', onErr);
    });

  return {
    send: (frame: HubClientFrame) => ws.send(JSON.stringify(frame)),
    waitFrame,
    waitSnapshot: (predicate) =>
      waitFrame((f) => f.type === 'snapshot' && predicate(f.payload)).then(
        (f) => (f as Extract<HubServerFrame, { type: 'snapshot' }>).payload,
      ),
    latestSnapshot: () => latest,
    close: () => ws.close(),
  };
}

function memberHello(handle: string): HubClientFrame {
  return {
    type: 'hello',
    inviteCode: INVITE_CODE,
    member: {
      handle,
      displayName: handle,
      roleTag: '研发',
      trustLevel: 'L2',
      onlineStatus: 'online',
      boundRepos: [],
    },
  };
}

async function connectMember(wsUrl: string, handle: string): Promise<WsPeer> {
  const peer = createWsPeer(await openWebSocket(wsUrl));
  const firstSnap = peer.waitSnapshot(() => true);
  peer.send(memberHello(handle));
  await firstSnap;
  return peer;
}

afterEach(async () => {
  for (const h of handles.splice(0)) {
    await h.close();
  }
  for (const ws of sockets.splice(0)) {
    ws.terminate();
  }
  for (const wt of worktrees.splice(0)) {
    try {
      git(wt.baseDir, ['worktree', 'remove', '--force', wt.worktreeDir]);
    } catch {
      // 临时目录随后整体清理，忽略已移除的 worktree。
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Circle Cron 引擎（5 字段解析 / UTC 匹配 / 下一次触发）', () => {
  it('isValidCronExpression 接受合法 5 字段表达式并拒绝非法语法与越界值', () => {
    for (const expr of ['30 8 * * 1-5', '*/15 * * * *', '0 0 1,15 * 7', '0-30/10 9-17 * * 1-5']) {
      expect(isValidCronExpression(expr)).toBe(true);
    }
    for (const expr of ['* * *', '60 * * * *', '*/0 * * * *', 'abc * * * *']) {
      expect(isValidCronExpression(expr)).toBe(false);
    }
  });

  it('matchesCronAt 按 UTC 精确匹配分钟、工作日 1-5、周日 7->0 归一化与 Vixie OR 语义', () => {
    const utc = { utc: true } as const;
    // 2026-12-25 为周五
    expect(matchesCronAt('30 8 * * 1-5', new Date('2026-12-25T08:30:00Z'), utc)).toBe(true);
    expect(matchesCronAt('30 8 * * 1-5', new Date('2026-12-25T08:31:00Z'), utc)).toBe(false);
    expect(matchesCronAt('30 8 * * 1-5', new Date('2026-12-28T08:30:00Z'), utc)).toBe(true); // 周一
    expect(matchesCronAt('30 8 * * 1-5', new Date('2026-12-26T08:30:00Z'), utc)).toBe(false); // 周六
    expect(matchesCronAt('30 8 * * 1-5', new Date('2026-12-27T08:30:00Z'), utc)).toBe(false); // 周日

    // 周日 `7` 归一化为 `0`
    expect(matchesCronAt('0 22 * * 7', new Date('2026-12-27T22:00:00Z'), utc)).toBe(true);
    expect(matchesCronAt('0 22 * * 0', new Date('2026-12-27T22:00:00Z'), utc)).toBe(true);
    expect(matchesCronAt('0 22 * * 7', new Date('2026-12-26T22:00:00Z'), utc)).toBe(false);

    // dom 与 dow 同时受限时遵循 Vixie OR 语义
    expect(matchesCronAt('0 0 1,15 * 7', new Date('2026-12-27T00:00:00Z'), utc)).toBe(true); // 周日命中 dow
    expect(matchesCronAt('0 0 1,15 * 7', new Date('2026-12-15T00:00:00Z'), utc)).toBe(true); // 15 日命中 dom
    expect(matchesCronAt('0 0 1,15 * 7', new Date('2026-12-16T00:00:00Z'), utc)).toBe(false);
  });

  it('computeNextRunAt 跨小时/日/周/月/年返回严格未来的整分钟时刻，不可能日期返回 undefined', () => {
    const utc = { utc: true } as const;
    const cases: readonly (readonly [string, string, string])[] = [
      ['30 8 * * 1-5', '2026-12-25T09:00:00Z', '2026-12-28T08:30:00Z'], // 周五 09:00 -> 周一 08:30
      ['0 9 * * *', '2026-12-25T08:30:00Z', '2026-12-25T09:00:00Z'], // 跨小时
      ['30 8 * * *', '2026-12-25T09:00:00Z', '2026-12-26T08:30:00Z'], // 跨日
      ['0 0 1,15 * 7', '2026-12-28T00:00:00Z', '2027-01-01T00:00:00Z'], // 跨月
      ['0 0 1 1 *', '2026-12-25T00:00:00Z', '2027-01-01T00:00:00Z'], // 跨年
    ];
    for (const [expr, fromIso, expectedIso] of cases) {
      const fromMs = Date.parse(fromIso);
      const next = computeNextRunAt(expr, fromMs, utc);
      expect(next).toBe(Date.parse(expectedIso));
      expect(next!).toBeGreaterThan(fromMs);
      expect(next! % 60_000).toBe(0);
      expect(matchesCronAt(expr, new Date(next!), utc)).toBe(true);
    }
    expect(computeNextRunAt('0 0 30 2 *', Date.parse('2026-12-25T00:00:00Z'), utc)).toBeUndefined();
  });
});

describe('真实磁盘 Git Worktree Diff 与 Red→Green 反假绿覆盖验证', () => {
  it('采集真实 diff（含未跟踪新测试、屏蔽 .env）并用默认执行器跑通 Red→Green', async () => {
    const { baseDir, worktreeDir } = createBuggyGitRepo();
    writeFileSync(join(worktreeDir, 'math.mjs'), 'export const add = (a, b) => a + b;\n', 'utf8');
    mkdirSync(join(worktreeDir, 'test'), { recursive: true });
    writeFileSync(
      join(worktreeDir, 'test', 'add.test.mjs'),
      [
        "import { add } from '../math.mjs';",
        'if (add(2, 3) !== 5) {',
        "  console.error('FAIL: expected add(2, 3) === 5');",
        '  process.exit(1);',
        '}',
        "console.log('PASS: add(2, 3) === 5');",
        '',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(join(worktreeDir, '.env'), 'SECRET=123\n', 'utf8');

    const diff = await collectWorktreeGitDiff(worktreeDir);
    expect(diff.changedFiles).toContain('math.mjs');
    expect(diff.changedFiles).toContain('test/add.test.mjs');
    expect(diff.changedFiles).not.toContain('.env');
    expect(diff.additions).toBeGreaterThan(0);
    expect(diff.diffPreview).toContain('math.mjs');
    expect(diff.diffPreview).toContain('test/add.test.mjs');
    expect(diff.diffPreview).not.toContain('SECRET=123');

    const proof = await runDeterministicVerification({
      baseDir,
      worktreeDir,
      testTarget: 'test/add.test.mjs',
      changedFiles: diff.changedFiles,
      probes: { singleTest: 'node {testFile}' },
    });
    expect(proof.redGreenStatus).toBe('passed');
    expect(proof.redExitCode).not.toBe(0);
    expect(proof.greenExitCode).toBe(0);
    expect(canAutoCreateMr(proof, 'L3')).toBe(true);
  });

  it('真实覆盖验证拦截恒通过的新测试，判定 fake_green 并禁止 L3 自动提 MR', async () => {
    const { baseDir, worktreeDir } = createBuggyGitRepo();
    writeFileSync(join(worktreeDir, 'math.mjs'), 'export const add = (a, b) => a + b;\n', 'utf8');
    mkdirSync(join(worktreeDir, 'test'), { recursive: true });
    writeFileSync(join(worktreeDir, 'test', 'fake.test.mjs'), 'process.exit(0);\n', 'utf8');

    const proof = await runDeterministicVerification({
      baseDir,
      worktreeDir,
      testTarget: 'test/fake.test.mjs',
      changedFiles: ['math.mjs', 'test/fake.test.mjs'],
      probes: { singleTest: 'node {testFile}' },
    });
    expect(proof.redGreenStatus).toBe('fake_green');
    expect(proof.redExitCode).toBe(0);
    expect(proof.greenExitCode).toBe(0);
    expect(canAutoCreateMr(proof, 'L3')).toBe(false);
  });
});

describe('Circle Hub Bot 运行历史、按成员未读游标与任务生命周期', () => {
  it('bot.toggle 停用/启用同步状态与 nextRunAt，bot.trigger 记录 manual 成功运行历史', async () => {
    const hub = await startCircleHubServer({
      dbPath: join(createTempDir('halo-circle-bot-'), 'circle.sqlite'),
      inviteCode: INVITE_CODE,
      enableScheduler: false,
      onExecuteBot: async () => '[巡检完成] 未发现高风险契约漂移',
    });
    handles.push(hub);
    const alice = await connectMember(hub.wsUrl, 'alice-ai');
    const botId = 'bot-daily-code-scan';

    const paused = alice.waitSnapshot((s) => s.bots.find((b) => b.id === botId)?.enabled === false);
    alice.send({ type: 'bot.toggle', botId, enabled: false });
    const offBot = (await paused).bots.find((b) => b.id === botId)!;
    expect(offBot).toMatchObject({ enabled: false, status: 'idle' });
    expect(offBot.nextRunAt).toBeUndefined();

    const resumed = alice.waitSnapshot((s) => s.bots.find((b) => b.id === botId)?.enabled === true);
    alice.send({ type: 'bot.toggle', botId, enabled: true });
    const onBot = (await resumed).bots.find((b) => b.id === botId)!;
    expect(onBot).toMatchObject({ enabled: true, status: 'online' });
    expect(typeof onBot.nextRunAt).toBe('number');
    expect(onBot.nextRunAt!).toBeGreaterThan(Date.now());

    const finished = alice.waitSnapshot(
      (s) => s.bots.find((b) => b.id === botId)?.recentRuns?.[0]?.status === 'succeeded',
    );
    alice.send({ type: 'bot.trigger', botId });
    const run = (await finished).bots.find((b) => b.id === botId)!.recentRuns![0]!;
    expect(run.status).toBe('succeeded');
    expect(run.triggerKind).toBe('manual');
    expect(run.finishedAt).toBeGreaterThanOrEqual(run.startedAt);
  });

  it('按成员独立维护频道未读游标：发帖人 0，队友 >=1，markRead 后归零', async () => {
    const hub = await startCircleHubServer({
      dbPath: join(createTempDir('halo-circle-unread-'), 'circle.sqlite'),
      inviteCode: INVITE_CODE,
      enableScheduler: false,
    });
    handles.push(hub);
    const alice = await connectMember(hub.wsUrl, 'alice-ai');
    const bob = await connectMember(hub.wsUrl, 'bob-ai');

    const alertText = '告警：检测到接口契约漂移，请负责人复核';
    const bobUnread = bob.waitSnapshot(
      (s) => (s.channels.find((c) => c.id === 'ch-alerts')?.unreadCount ?? 0) >= 1,
    );
    const aliceReceived = alice.waitSnapshot((s) => s.messages.some((m) => m.content === alertText));
    alice.send({ type: 'message.send', channelId: 'ch-alerts', content: alertText });
    await Promise.all([bobUnread, aliceReceived]);

    expect(alice.latestSnapshot()!.channels.find((c) => c.id === 'ch-alerts')?.unreadCount).toBe(0);

    const bobRead = bob.waitSnapshot(
      (s) =>
        (s.channels.find((c) => c.id === 'ch-alerts')?.unreadCount ?? 0) === 0 &&
        s.messages.some((m) => m.content === alertText),
    );
    bob.send({ type: 'channel.markRead', channelId: 'ch-alerts' });
    const readSnap = await bobRead;
    expect(readSnap.channels.find((c) => c.id === 'ch-alerts')?.unreadCount).toBe(0);
  });

  it('@ 派单支持 task.cancel 广播取消并由 task.retry 重新派发为 running', async () => {
    const hub = await startCircleHubServer({
      dbPath: join(createTempDir('halo-circle-cancel-'), 'circle.sqlite'),
      inviteCode: INVITE_CODE,
      enableScheduler: false,
    });
    handles.push(hub);
    const alice = await connectMember(hub.wsUrl, 'alice-ai');
    const bob = await connectMember(hub.wsUrl, 'bob-ai');

    const dispatch = bob.waitFrame((f) => f.type === 'task.dispatch');
    alice.send({
      type: 'message.send',
      channelId: 'ch-lobby',
      content: '@bob-ai 请复核订单接口返回结构',
    });
    const first = await dispatch;
    expect(first.type).toBe('task.dispatch');
    const taskId = first.type === 'task.dispatch' ? first.task.id : '';
    expect(taskId).toBeTruthy();

    const cancelFrame = bob.waitFrame((f) => f.type === 'task.cancel' && f.taskId === taskId);
    const cancelSnap = bob.waitSnapshot(
      (s) => s.messages.find((m) => m.task?.id === taskId)?.task?.status === 'cancelled',
    );
    alice.send({ type: 'task.cancel', taskId });
    const cancelledFrame = await cancelFrame;
    expect(cancelledFrame).toMatchObject({ type: 'task.cancel', taskId, cancelledBy: 'alice-ai' });
    const cancelledSnap = await cancelSnap;
    expect(cancelledSnap.messages.find((m) => m.task?.id === taskId)!.task).toMatchObject({
      status: 'cancelled',
      cancelledBy: 'alice-ai',
    });

    const retryDispatch = bob.waitFrame(
      (f) => f.type === 'task.dispatch' && f.task.id === taskId && f.task.status === 'running',
    );
    const retrySnap = bob.waitSnapshot(
      (s) => s.messages.find((m) => m.task?.id === taskId)?.task?.status === 'running',
    );
    alice.send({ type: 'task.retry', taskId });
    const fresh = await retryDispatch;
    expect(fresh.type === 'task.dispatch' && fresh.task.id).toBe(taskId);
    const runningSnap = await retrySnap;
    expect(runningSnap.messages.find((m) => m.task?.id === taskId)!.task).toMatchObject({
      status: 'running',
    });
  });

  it('成员离线时 @ 任务进入 queued_offline，重新 hello 上线自动派发为 running', async () => {
    const hub = await startCircleHubServer({
      dbPath: join(createTempDir('halo-circle-offline-'), 'circle.sqlite'),
      inviteCode: INVITE_CODE,
      enableScheduler: false,
    });
    handles.push(hub);
    const alice = await connectMember(hub.wsUrl, 'alice-ai');
    const bob = await connectMember(hub.wsUrl, 'bob-ai');

    const bobOffline = alice.waitSnapshot(
      (s) => s.members.find((m) => m.handle === 'bob-ai')?.onlineStatus === 'offline',
    );
    bob.close();
    await bobOffline;

    const queued = alice.waitSnapshot((s) =>
      s.messages.some((m) => m.task?.targetHandle === 'bob-ai' && m.task.status === 'queued_offline'),
    );
    alice.send({
      type: 'message.send',
      channelId: 'ch-lobby',
      content: '@bob-ai 离线排队：请核对接口字段',
    });
    const queuedSnap = await queued;
    const queuedTask = queuedSnap.messages.find(
      (m) => m.task?.targetHandle === 'bob-ai' && m.task.status === 'queued_offline',
    )!.task!;
    expect(queuedTask.status).toBe('queued_offline');

    const newBob = createWsPeer(await openWebSocket(hub.wsUrl));
    const autoDispatch = newBob.waitFrame(
      (f) => f.type === 'task.dispatch' && f.task.id === queuedTask.id,
    );
    const runningSnap = newBob.waitSnapshot((s) =>
      s.messages.find((m) => m.task?.id === queuedTask.id)?.task?.status === 'running',
    );
    newBob.send(memberHello('bob-ai'));
    const dispatched = await autoDispatch;
    expect(dispatched.type === 'task.dispatch' && dispatched.task.status).toBe('running');
    const snap = await runningSnap;
    expect(snap.messages.find((m) => m.task?.id === queuedTask.id)!.task!.status).toBe('running');
  });
});

describe('Iteration 2: 双向 Thread ChatOps + 自定义频道 + Git 返工打捞 + 三振真晋升派单', () => {
  it('channel.create 创建自定义频道并广播快照，重复 slug 返回 error；默认频道受保护、自定义频道可删除', async () => {
    const hub = await startCircleHubServer({
      dbPath: join(createTempDir('halo-circle-channels-'), 'circle.sqlite'),
      inviteCode: INVITE_CODE,
      enableScheduler: false,
    });
    handles.push(hub);
    const alice = await connectMember(hub.wsUrl, 'alice-ai');

    const createdSnap = alice.waitSnapshot((s) => s.channels.some((c) => c.id === 'ch-pay-v2'));
    alice.send({
      type: 'channel.create',
      name: '支付重构',
      slug: 'pay-v2',
      description: '支付模块重构协同',
    });
    const custom = (await createdSnap).channels.find((c) => c.id === 'ch-pay-v2')!;
    expect(custom).toMatchObject({
      id: 'ch-pay-v2',
      slug: 'pay-v2',
      name: '支付重构',
      kind: 'custom',
      description: '支付模块重构协同',
    });

    const errorWait = alice.waitFrame((f) => f.type === 'error');
    alice.send({ type: 'channel.create', name: '支付重构', slug: 'pay-v2', description: '重复 slug' });
    const err = await errorWait;
    expect(err.type === 'error' && err.message).toContain('pay-v2');
    expect(alice.latestSnapshot()!.channels.filter((c) => c.id === 'ch-pay-v2')).toHaveLength(1);

    const protectedSnap = alice.waitSnapshot(() => true);
    alice.send({ type: 'channel.delete', channelId: 'ch-lobby' });
    expect((await protectedSnap).channels.some((c) => c.id === 'ch-lobby')).toBe(true);

    const deletedSnap = alice.waitSnapshot((s) => !s.channels.some((c) => c.id === 'ch-pay-v2'));
    alice.send({ type: 'channel.delete', channelId: 'ch-pay-v2' });
    const afterDelete = await deletedSnap;
    expect(afterDelete.channels.some((c) => c.id === 'ch-lobby')).toBe(true);
    expect(afterDelete.channels.some((c) => c.id === 'ch-pay-v2')).toBe(false);
  });

  it('双向 Thread ChatOps：message.ack 回执 + thread.reply 跟进派单携带上下文 + 任务结论回写原消息 Thread', async () => {
    const hub = await startCircleHubServer({
      dbPath: join(createTempDir('halo-circle-chatops-'), 'circle.sqlite'),
      inviteCode: INVITE_CODE,
      enableScheduler: false,
    });
    handles.push(hub);
    const alice = await connectMember(hub.wsUrl, 'alice-ai');
    const bob = await connectMember(hub.wsUrl, 'bob-ai');

    const ack1Wait = alice.waitFrame((f) => f.type === 'message.ack' && f.clientRequestId === 'req-1');
    const dispatch1Wait = bob.waitFrame((f) => f.type === 'task.dispatch');
    alice.send({
      type: 'message.send',
      channelId: 'ch-lobby',
      content: '@bob-ai 请复核支付回调幂等性',
      clientRequestId: 'req-1',
    });
    const ack1 = (await ack1Wait) as Extract<HubServerFrame, { type: 'message.ack' }>;
    const dispatch1 = (await dispatch1Wait) as Extract<HubServerFrame, { type: 'task.dispatch' }>;
    expect(ack1.clientRequestId).toBe('req-1');
    expect(ack1.taskIds.length).toBeGreaterThan(0);
    expect(ack1.traceId).toBeTruthy();
    expect(dispatch1.task.id).toBe(ack1.taskIds[0]);
    expect(dispatch1.task.traceId).toBe(ack1.traceId);
    const rootMessageId = ack1.messageId;

    const ack2Wait = alice.waitFrame((f) => f.type === 'message.ack' && f.clientRequestId === 'req-2');
    const dispatch2Wait = bob.waitFrame(
      (f) => f.type === 'task.dispatch' && f.task.id !== dispatch1.task.id,
    );
    alice.send({
      type: 'thread.reply',
      messageId: rootMessageId,
      content: '@bob-ai 请补充 null 边界单测',
      clientRequestId: 'req-2',
      traceId: ack1.traceId,
    });
    const ack2 = (await ack2Wait) as Extract<HubServerFrame, { type: 'message.ack' }>;
    const dispatch2 = (await dispatch2Wait) as Extract<HubServerFrame, { type: 'task.dispatch' }>;
    expect(ack2.clientRequestId).toBe('req-2');
    expect(ack2.messageId).toBe(rootMessageId);
    expect(ack2.traceId).toBe(ack1.traceId);
    expect(ack2.taskIds).toHaveLength(1);
    expect(ack2.taskIds[0]).not.toBe(ack1.taskIds[0]);
    expect(dispatch2.task.id).toBe(ack2.taskIds[0]);
    expect(dispatch2.task.parentMessageId).toBe(rootMessageId);
    expect(dispatch2.task.traceId).toBe(ack1.traceId);
    expect(dispatch2.task.prompt).toContain(`[Thread 跟进 · ${rootMessageId}]`);
    expect(dispatch2.task.prompt).toContain('原议题：@bob-ai 请复核支付回调幂等性');
    expect(dispatch2.task.prompt).toContain('新指令：@bob-ai 请补充 null 边界单测');

    const echoWait = alice.waitSnapshot((s) =>
      s.messages.some(
        (m) =>
          m.id === rootMessageId &&
          m.replies.some(
            (r) => r.senderHandle === 'bob-ai' && r.content.includes('已补充 null 边界单测并通过'),
          ),
      ),
    );
    bob.send({
      type: 'task.update',
      taskId: dispatch2.task.id,
      status: 'awaiting_decision',
      summary: '已补充 null 边界单测并通过',
    });
    const root = (await echoWait).messages.find((m) => m.id === rootMessageId)!;
    expect(root.replies.some((r) => r.content === '@bob-ai 请补充 null 边界单测')).toBe(true);
    const echo = root.replies.find((r) => r.senderHandle === 'bob-ai')!;
    expect(echo).toMatchObject({ senderHandle: 'bob-ai', senderKind: 'local_ai' });
    expect(echo.content).toContain(`[${dispatch2.task.id}] 已补充 null 边界单测并通过`);
  });

  it('scanLocalGitReworks 从真实 Git 历史打捞返工提交，并经 onCollectLocalReworks 注入夜间复盘官', async () => {
    const repoDir = createTempDir('halo-circle-git-rework-');
    git(repoDir, ['-c', 'init.defaultBranch=main', 'init', '-q']);
    git(repoDir, ['config', 'user.name', 'Halo Circle Test']);
    git(repoDir, ['config', 'user.email', 'circle-test@example.com']);
    const c1 = commitFile(
      repoDir,
      'src/checkout.ts',
      'export const discount = (amount: number) => amount * 0.9;\n',
      'feat: add checkout discount',
    );
    const c2 = commitFile(
      repoDir,
      'src/checkout.ts',
      'export const discount = (amount: number | null) => (amount ?? 0) * 0.9;\n',
      'fix: handle null discountAmount in checkout',
    );
    const c3 = commitFile(
      repoDir,
      'src/cache.ts',
      'export const cacheTtl = 60;\n',
      'revert: rollback risky cache change',
    );
    expect(c1).not.toBe(c2);
    expect(c2).not.toBe(c3);

    const candidates = await scanLocalGitReworks(repoDir, 'web-admin', { sinceHours: 48 });
    expect(candidates).toHaveLength(2);
    expect(candidates.map((c) => c.commitHash)).toEqual([c2, c3]);
    for (const candidate of candidates) {
      expect(candidate.source).toBe('git_rework');
      expect(candidate.repoKey).toBe('web-admin');
      expect(candidate.commitHash).toMatch(/^[0-9a-f]{40}$/u);
    }
    expect(candidates[0]?.summary).toContain('fix: handle null discountAmount in checkout');
    expect(candidates[1]?.summary).toContain('revert: rollback risky cache change');

    const hub = await startCircleHubServer({
      dbPath: join(createTempDir('halo-circle-retro-rework-'), 'circle.sqlite'),
      inviteCode: INVITE_CODE,
      enableScheduler: false,
      onCollectLocalReworks: () => scanLocalGitReworks(repoDir, 'web-admin', { sinceHours: 48 }),
    });
    handles.push(hub);
    const alice = await connectMember(hub.wsUrl, 'alice-ai');

    const retroSnap = alice.waitSnapshot((s) =>
      s.messages.some((m) => m.kind === 'retro_report' && m.retroReport?.scannedGitReworks === 2),
    );
    alice.send({ type: 'bot.trigger', botId: 'bot-nightly-retro' });
    const snap = await retroSnap;
    const report = snap.messages.find(
      (m) => m.kind === 'retro_report' && m.retroReport?.scannedGitReworks === 2,
    )!.retroReport!;
    expect(report.newLessonIds.length + report.updatedLessonIds.length).toBeGreaterThan(0);
    const gitLessons = snap.lessons.filter((l) => l.occurrences.some((o) => o.source === 'git_rework'));
    expect(gitLessons.length).toBeGreaterThan(0);
    expect(gitLessons.every((l) => l.targetRepoKey === 'web-admin')).toBe(true);
    expect(
      gitLessons.flatMap((l) => l.occurrences.map((o) => o.commitHash)).sort(),
    ).toEqual([c2, c3].sort());
  });

  it('三振 approvePromotion 使用真实 gitlabBaseUrl 生成 MR 链接并向负责人派发门禁落地任务', async () => {
    const hub = await startCircleHubServer({
      dbPath: join(createTempDir('halo-circle-promotion-'), 'circle.sqlite'),
      inviteCode: INVITE_CODE,
      gitlabBaseUrl: 'https://git.corp.example',
      enableScheduler: false,
    });
    handles.push(hub);
    const alice = await connectMember(hub.wsUrl, 'alice-ai');
    const bob = await connectMember(hub.wsUrl, 'bob-ai');

    const routeSnap = alice.waitSnapshot((s) => s.repoRoutes.some((r) => r.repoKey === 'web-admin'));
    alice.send({
      type: 'route.upsert',
      route: {
        repoKey: 'web-admin',
        gitlabProjectPath: 'ecommerce/web-admin',
        defaultBranch: 'main',
        roleTag: '研发',
        ownerHandles: ['bob-ai'],
        protectedPaths: ['oxlint-plugins/**'],
        probes: {},
      },
    });
    await routeSnap;

    const lessonInput = {
      scope: 'web-admin',
      pattern: '禁止对可空 discountAmount 直接调用 toFixed，必须前置判空校验',
      triggerCondition: '结算页渲染折扣金额时',
      summary: '折扣金额判空缺失复发',
      source: 'git_rework' as const,
      repoKey: 'web-admin',
      ownerHandle: 'bob-ai',
    };
    const promoSnap = alice.waitSnapshot((s) =>
      s.lessons.some((l) => l.status === 'promotion_proposed' && l.targetRepoKey === 'web-admin'),
    );
    for (const dateKey of ['2026-12-01', '2026-12-02', '2026-12-03']) {
      alice.send({ type: 'lesson.record', lesson: { ...lessonInput, dateKey } });
    }
    const beforeApprove = await promoSnap;
    const lesson = beforeApprove.lessons.find((l) => l.status === 'promotion_proposed')!;
    expect(lesson.distinctDatesCount).toBe(3);
    expect(lesson.recommendedHardening).toBe('lint_ast');
    expect(
      beforeApprove.messages.some(
        (m) => m.kind === 'promotion_card' && m.promotion?.lessonId === lesson.id,
      ),
    ).toBe(true);

    const guardDispatch = bob.waitFrame((f) => f.type === 'task.dispatch');
    const promotedSnap = alice.waitSnapshot(
      (s) => s.lessons.find((l) => l.id === lesson.id)?.status === 'promoted',
    );
    alice.send({ type: 'lesson.approvePromotion', lessonId: lesson.id, dispatchGuardTask: true });
    const promoted = (await promotedSnap).lessons.find((l) => l.id === lesson.id)!;
    expect(promoted.promotedMrUrl?.startsWith('https://git.corp.example/')).toBe(true);
    expect(promoted.promotedMrUrl).toContain('ecommerce/web-admin/-/merge_requests/new');
    expect(promoted.promotedMrUrl).not.toContain('gitlab.internal');

    const dispatch = (await guardDispatch) as Extract<HubServerFrame, { type: 'task.dispatch' }>;
    expect(dispatch.task.targetHandle).toBe('bob-ai');
    expect(dispatch.task.repoKey).toBe('web-admin');
    expect(dispatch.task.prompt).toContain(`oxlint-plugins/${lesson.id.toLowerCase()}.mjs`);
    expect(dispatch.task.prompt).toContain('回放历史事故提交');
  });
});

describe('Iteration 4: 安全护栏与并发防泄漏回归测试', () => {
  it('collectWorktreeGitDiff 对已跟踪的 .env 改动做整段屏蔽，不泄漏密钥也不计入 changedFiles', async () => {
    const repoDir = createTempDir('halo-circle-tracked-env-');
    git(repoDir, ['-c', 'init.defaultBranch=main', 'init', '-q']);
    git(repoDir, ['config', 'user.name', 'Halo Circle Test']);
    git(repoDir, ['config', 'user.email', 'circle-test@example.com']);
    mkdirSync(join(repoDir, 'src'), { recursive: true });
    writeFileSync(join(repoDir, '.env'), 'SECRET=old\n', 'utf8');
    writeFileSync(join(repoDir, 'src', 'app.ts'), 'export const x = 1;\n', 'utf8');
    git(repoDir, ['add', '.env', 'src/app.ts']);
    git(repoDir, ['commit', '-q', '-m', 'chore: initial files']);

    writeFileSync(join(repoDir, '.env'), 'SECRET=super-secret-leaked\n', 'utf8');
    writeFileSync(join(repoDir, 'src', 'app.ts'), 'export const x = 2;\n', 'utf8');

    const diff = await collectWorktreeGitDiff(repoDir);
    expect(diff.changedFiles).toContain('src/app.ts');
    expect(diff.changedFiles).not.toContain('.env');
    expect(diff.diffPreview).not.toContain('super-secret-leaked');
    expect(diff.diffPreview).toContain('src/app.ts');
  });

  it('Hub 拒绝非目标负责人伪造 task.update，且同 socket 重复 hello 不泄漏重复 peer 连接', async () => {
    const hub = await startCircleHubServer({
      dbPath: join(createTempDir('halo-circle-guard-'), 'circle.sqlite'),
      inviteCode: INVITE_CODE,
      enableScheduler: false,
    });
    handles.push(hub);
    const alice = await connectMember(hub.wsUrl, 'alice-ai');
    const bob = await connectMember(hub.wsUrl, 'bob-ai');

    // 模拟保存配置时同一 socket 再次 hello：旧 peer 必须被移除，否则重复条目会阻止离线置位。
    const aliceReHello = alice.waitSnapshot(
      (s) => s.members.find((m) => m.handle === 'alice-ai')?.onlineStatus === 'online',
    );
    alice.send(memberHello('alice-ai'));
    await aliceReHello;

    const dispatchWait = bob.waitFrame((f) => f.type === 'task.dispatch');
    alice.send({
      type: 'message.send',
      channelId: 'ch-lobby',
      content: '@bob-ai 请核对配额接口返回',
    });
    const dispatch = (await dispatchWait) as Extract<HubServerFrame, { type: 'task.dispatch' }>;
    const taskId = dispatch.task.id;

    const errWait = alice.waitFrame((f) => f.type === 'error');
    const errSnap = alice.waitSnapshot((s) => s.messages.some((m) => m.task?.id === taskId));
    alice.send({ type: 'task.update', taskId, worktreePath: '/etc' });
    const err = await errWait;
    expect(err.type).toBe('error');
    const afterErr = await errSnap;
    const untouched = afterErr.messages.find((m) => m.task?.id === taskId)!.task!;
    expect(untouched.worktreePath).toBeUndefined();
    expect(untouched.status).not.toBe('failed');

    const bobReHello = alice.waitSnapshot(
      (s) => s.members.find((m) => m.handle === 'bob-ai')?.onlineStatus === 'online',
    );
    bob.send(memberHello('bob-ai'));
    await bobReHello;

    const bobOffline = alice.waitSnapshot(
      (s) => s.members.find((m) => m.handle === 'bob-ai')?.onlineStatus === 'offline',
    );
    bob.close();
    const offlineSnap = await bobOffline;
    expect(offlineSnap.members.find((m) => m.handle === 'bob-ai')?.onlineStatus).toBe('offline');
  });

  it('共享 MCP 编辑保留敏感 Header 并替换普通 Header；L0 晋升不派单，重复审批严格幂等', () => {
    const store = new CircleHubStore({
      dbPath: join(createTempDir('halo-circle-mcp-'), 'circle.sqlite'),
      inviteCode: INVITE_CODE,
    });

    const created = store.upsertSharedMcpServer({
      name: 'team-mcp',
      transport: 'http',
      url: 'https://mcp.example.test',
      headers: { Authorization: 'Bearer secret-123', 'X-Team': 'core' },
    });
    expect(created.headers?.Authorization).toBeUndefined();

    const updated = store.upsertSharedMcpServer({
      id: created.id,
      name: 'team-mcp',
      transport: 'http',
      headers: { 'X-Team': 'platform' },
    });
    expect(updated.id).toBe(created.id);

    const bot = {
      ...store.getSnapshot().bots[0]!,
      mcpServerIds: [created.id],
    };
    const envelope = store.buildBotRunEnvelope(bot);
    const mcp = envelope.resolvedMcpServers.find((s) => s.id === created.id)!;
    expect(mcp.headers?.Authorization).toBe('Bearer secret-123');
    expect(mcp.headers?.['X-Team']).toBe('platform');

    store.upsertMember({
      handle: 'low-ai',
      displayName: 'low-ai',
      roleTag: '研发',
      trustLevel: 'L0',
      onlineStatus: 'online',
      boundRepos: [],
    });
    store.upsertMember({
      handle: 'alice-ai',
      displayName: 'alice-ai',
      roleTag: '研发',
      trustLevel: 'L2',
      onlineStatus: 'online',
      boundRepos: [],
    });

    const lessonInput = {
      scope: 'web-admin',
      pattern: '禁止对可空 discountAmount 直接调用 toFixed，必须前置判空校验',
      triggerCondition: '结算页渲染折扣金额时',
      summary: '折扣金额判空缺失复发',
      source: 'git_rework' as const,
      repoKey: 'web-admin',
      ownerHandle: 'low-ai',
    };
    for (const dateKey of ['2026-12-01', '2026-12-02', '2026-12-03']) {
      store.recordLesson({ ...lessonInput, dateKey });
    }
    const lesson = store.getSnapshot().lessons.find((l) => l.status === 'promotion_proposed')!;
    expect(lesson).toBeTruthy();

    const promoted = store.approvePromotion({ lessonId: lesson.id, actorHandle: 'alice-ai' })!;
    expect(promoted.status).toBe('promoted');

    const guardTasks = store.dispatchPromotionGuardTask(lesson.id, 'alice-ai');
    expect(guardTasks).toEqual([]);

    const first = store.approvePromotion({ lessonId: lesson.id, actorHandle: 'alice-ai' });
    const second = store.approvePromotion({ lessonId: lesson.id, actorHandle: 'alice-ai' });
    expect(first).toEqual(second);
    expect(store.getSnapshot().lessons.find((l) => l.id === lesson.id)?.status).toBe('promoted');

    const archived = store.archiveLesson(lesson.id)!;
    expect(archived.status).toBe('archived');
    const afterArchive = store.approvePromotion({ lessonId: lesson.id, actorHandle: 'alice-ai' });
    expect(afterArchive?.status).toBe('archived');
  });
});
