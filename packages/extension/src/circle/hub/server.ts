/**
 * 多圈子 Circle Hub HTTP + WebSocket 纯服务信令中心（不限内外网，支持内网直连与公网 HTTPS/WSS 反向代理）：
 * - 后端只需零业务环境变量启动纯服务，所有圈子均由用户在 Halo UI 动态新建并配置参数（圈子名、邀请码、GitLab 参数）；
 * - HTTP 端点：
 *   - `GET  /api/health`                     服务健康状态与圈子计数
 *   - `GET  /api/circles`                    脱敏圈子目录列表（不含邀请码与密钥）
 *   - `POST /api/circles`                    动态新建圈子并配置参数
 *   - `GET  /api/snapshot`                   凭 `x-halo-invite-code` 获取对应圈子快照
 *   - `GET  /api/export`                     凭 `x-halo-invite-code` 导出该圈子灾备包与 LESSONS.md
 *   - `POST /api/webhooks/gitlab/:circleId`  按圈子隔离接收私有 GitLab Webhook（亦兼容 `/api/webhooks/gitlab`）
 * - WebSocket 端点：`/ws`（按 `circleId` 房间隔离广播与派单，支持运行期 `circle.updateSettings` 热更新配置）
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import type {
  CircleBotRunTriggerKind,
  CircleBotView,
  CircleHardeningKind,
  CircleLinkedMr,
  CircleMemberView,
  CircleRadarAlertPayload,
  CircleRepoRoute,
  CircleTaskStage,
  CircleTaskStatus,
  CircleTaskView,
  CircleVerificationProof,
} from '@harness-deck/shared';
import type { FetchLike } from '../../providers/proxyFetch.ts';
import {
  composeBotPrompt,
  executeBotEnvelopeInContainer,
  type CircleBotRunEnvelope,
} from './botExecutor.ts';
import type { CandidateLessonInput, GitlabReviewNoteInput } from './evolution.ts';
import { matchesCronAt } from './cron.ts';
import { GitlabApiClient } from './gitlab.ts';
import { CircleHubRegistry, type CreateCircleInput } from './registry.ts';
import type { CircleHubSnapshot, CircleHubStore } from './store.ts';

export interface CircleHubServerOptions {
  readonly host?: string;
  readonly port?: number;
  readonly dbPath: string;
  /** 可选默认引导圈子（内嵌体验或单测便利项；纯服务 Docker 部署可完全省略）。 */
  readonly circleName?: string;
  readonly inviteCode?: string;
  readonly gitlabBaseUrl?: string;
  readonly gitlabToken?: string;
  readonly gitlabWebhookSecret?: string;
  /** 可选：部署在公网服务器时设置建圈口令，防止匿名陌生人随意新建圈子。 */
  readonly createSecret?: string;
  /** 可选：部署在公网服务器时隐藏 `GET /api/circles` 公开目录，仅允许凭邀请码加入。 */
  readonly hideDirectory?: boolean;
  /** 可选：宿主注入的 Bot 执行回调（如内嵌模式复用 Halo 本机全底层 `UnattendedRunner`）。 */
  readonly onExecuteBot?: (envelope: CircleBotRunEnvelope) => Promise<CircleRadarAlertPayload | string | undefined>;
  /** 可选：夜间复盘官收集本机 Git 返工提交候选的回调（按圈子配置的仓库路径扫描）。 */
  readonly onCollectLocalReworks?: () => Promise<readonly CandidateLessonInput[]>;
  /** 是否启用内置 Cron Bot 定时调度器（默认 true）。 */
  readonly enableScheduler?: boolean;
  /** 定时调度器轮询间隔（毫秒，默认 30_000）。 */
  readonly schedulerTickMs?: number;
  readonly fetchImpl?: FetchLike;
  readonly log?: (line: string) => void;
}

export interface CircleHubServerHandle {
  readonly url: string;
  readonly wsUrl: string;
  readonly port: number;
  readonly registry: CircleHubRegistry;
  /** 兼容访问：返回当前首个/默认圈子的 Store（纯服务空库启动时可能为 undefined，直到新建第一个圈子）。 */
  readonly store: CircleHubStore | undefined;
  readonly broadcastSnapshot: (circleId?: string) => void;
  readonly close: () => Promise<void>;
}

interface ConnectedPeer {
  readonly ws: WebSocket;
  readonly circleId: string;
  readonly kind: 'member' | 'bot';
  readonly handle: string;
  readonly botId?: string;
}

export type HubClientFrame =
  | {
      readonly type: 'hello';
      readonly inviteCode?: string;
      readonly botToken?: string;
      readonly member?: Omit<CircleMemberView, 'id' | 'lastSeenAt'>;
    }
  | { readonly type: 'ping' }
  | {
      readonly type: 'circle.updateSettings';
      readonly circleName?: string;
      readonly inviteCode?: string;
      readonly gitlabBaseUrl?: string;
      readonly gitlabToken?: string;
      readonly gitlabWebhookSecret?: string;
      readonly maxHops?: number;
    }
  | {
      readonly type: 'message.send';
      readonly channelId: string;
      readonly content: string;
      readonly repoKey?: string;
      readonly traceId?: string;
      readonly hopCount?: number;
      readonly senderKind?: 'human' | 'local_ai' | 'cloud_bot';
      readonly clientRequestId?: string;
    }
  | {
      readonly type: 'thread.reply';
      readonly messageId: string;
      readonly content: string;
      readonly clientRequestId?: string;
      readonly senderKind?: 'human' | 'local_ai' | 'cloud_bot';
      readonly repoKey?: string;
      readonly traceId?: string;
      readonly hopCount?: number;
    }
  | {
      readonly type: 'task.update';
      readonly taskId: string;
      readonly status?: CircleTaskStatus;
      readonly summary?: string;
      readonly worktreeBranch?: string;
      readonly worktreePath?: string;
      readonly diffAdditions?: number;
      readonly diffDeletions?: number;
      readonly changedFiles?: readonly string[];
      readonly diffPreview?: string;
      readonly proof?: CircleVerificationProof;
      readonly linkedMrs?: readonly CircleLinkedMr[];
      readonly stage?: CircleTaskStage;
      readonly stageUpdatedAt?: number;
    }
  | {
      readonly type: 'task.approve';
      readonly taskId: string;
      readonly action: 'accept' | 'create_mr' | 'run_now';
      readonly linkedMr?: CircleLinkedMr;
    }
  | {
      readonly type: 'task.reject';
      readonly taskId: string;
      readonly reason: string;
      readonly recordLesson?: boolean;
      readonly scope?: string;
      readonly dateKey?: string;
    }
  | { readonly type: 'task.cancel'; readonly taskId: string }
  | { readonly type: 'task.retry'; readonly taskId: string }
  | { readonly type: 'channel.markRead'; readonly channelId: string }
  | {
      readonly type: 'channel.create';
      readonly name: string;
      readonly slug?: string;
      readonly description?: string;
    }
  | { readonly type: 'channel.delete'; readonly channelId: string }
  | { readonly type: 'alert.ignore'; readonly alertId: string; readonly days?: number }
  | { readonly type: 'alert.publish'; readonly alert: CircleRadarAlertPayload }
  | { readonly type: 'route.upsert'; readonly route: CircleRepoRoute }
  | { readonly type: 'route.delete'; readonly repoKey: string }
  | {
      readonly type: 'bot.upsert';
      readonly bot: Omit<CircleBotView, 'id' | 'status' | 'tokenPrefix'> & { readonly id?: string };
    }
  | { readonly type: 'bot.delete'; readonly botId: string }
  | { readonly type: 'bot.trigger'; readonly botId: string }
  | { readonly type: 'bot.toggle'; readonly botId: string; readonly enabled: boolean }
  | {
      readonly type: 'skill.upsert';
      readonly skill: {
        readonly id?: string;
        readonly name: string;
        readonly description?: string;
        readonly content: string;
        readonly scope?: string;
        readonly sourceKind?: 'manual' | 'imported';
        readonly importedFrom?: string;
        readonly enabled?: boolean;
      };
    }
  | { readonly type: 'skill.delete'; readonly skillId: string }
  | {
      readonly type: 'mcp.upsert';
      readonly server: {
        readonly id?: string;
        readonly name: string;
        readonly description?: string;
        readonly transport: 'http' | 'sse' | 'stdio';
        readonly url?: string;
        readonly headers?: Readonly<Record<string, string>>;
        readonly command?: string;
        readonly args?: readonly string[];
        readonly env?: Readonly<Record<string, string>>;
        readonly enabled?: boolean;
        readonly readOnlyHint?: boolean;
        readonly importedFrom?: string;
      };
    }
  | { readonly type: 'mcp.delete'; readonly serverId: string }
  | { readonly type: 'lesson.record'; readonly lesson: CandidateLessonInput }
  | {
      readonly type: 'lesson.approvePromotion';
      readonly lessonId: string;
      readonly hardeningKind?: CircleHardeningKind;
      readonly promotedMrUrl?: string;
      readonly dispatchGuardTask?: boolean;
    }
  | { readonly type: 'lesson.archive'; readonly lessonId: string }
  | { readonly type: 'gc.run' };

export type HubServerFrame =
  | { readonly type: 'pong'; readonly ts: number }
  | { readonly type: 'snapshot'; readonly payload: CircleHubSnapshot }
  | {
      readonly type: 'message.ack';
      readonly clientRequestId: string;
      readonly messageId: string;
      readonly taskIds: readonly string[];
      readonly traceId: string;
    }
  | { readonly type: 'task.dispatch'; readonly channelId: string; readonly messageId: string; readonly task: CircleTaskView }
  | { readonly type: 'task.cancel'; readonly taskId: string; readonly cancelledBy: string }
  | { readonly type: 'bot.run'; readonly bot: CircleBotView; readonly envelope?: CircleBotRunEnvelope }
  | { readonly type: 'bot.tokenGenerated'; readonly botId: string; readonly handle: string; readonly token: string }
  | { readonly type: 'error'; readonly message: string };

async function readJsonBody(req: IncomingMessage, maxBytes = 1_000_000): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw new Error('Payload too large');
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  return text ? JSON.parse(text) : {};
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}

function sendWs(ws: WebSocket, frame: HubServerFrame): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(frame));
  }
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const hashA = createHash('sha256').update(a, 'utf8').digest();
  const hashB = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(hashA, hashB);
}

const BOT_FORBIDDEN_ADMIN_FRAMES: ReadonlySet<string> = new Set([
  'bot.upsert',
  'bot.delete',
  'mcp.upsert',
  'mcp.delete',
  'route.upsert',
  'route.delete',
  'circle.updateSettings',
  'channel.delete',
  'task.approve',
]);

function isAllowedWsOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  const hostHeader = String(req.headers.host ?? '').trim().toLowerCase();
  if (!hostHeader) return false;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return parsed.host.toLowerCase() === hostHeader;
  } catch {
    return false;
  }
}

function hasNonEmptyString(obj: Record<string, unknown>, key: string): boolean {
  return typeof obj[key] === 'string' && (obj[key] as string).trim().length > 0;
}

export async function startCircleHubServer(options: CircleHubServerOptions): Promise<CircleHubServerHandle> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 0;
  const log = options.log ?? (() => undefined);

  const shouldBootstrap = Boolean(options.circleName?.trim() || options.inviteCode?.trim());
  const bootstrapCircle: CreateCircleInput | undefined = shouldBootstrap
    ? {
        circleName: options.circleName?.trim() || 'Halo 核心研发圈',
        ...(options.inviteCode?.trim() ? { inviteCode: options.inviteCode.trim() } : {}),
        ...(options.gitlabBaseUrl?.trim() ? { gitlabBaseUrl: options.gitlabBaseUrl.trim() } : {}),
        ...(options.gitlabToken?.trim() ? { gitlabToken: options.gitlabToken.trim() } : {}),
        ...(options.gitlabWebhookSecret?.trim() ? { gitlabWebhookSecret: options.gitlabWebhookSecret.trim() } : {}),
      }
    : undefined;

  const registry = new CircleHubRegistry({
    dbPath: options.dbPath,
    ...(bootstrapCircle ? { bootstrapCircle } : {}),
  });

  const peers = new Set<ConnectedPeer>();

  const broadcastSnapshot = (circleId?: string) => {
    for (const peer of peers) {
      if (circleId && peer.circleId !== circleId) continue;
      const store = registry.findById(peer.circleId);
      if (!store) continue;
      sendWs(peer.ws, {
        type: 'snapshot',
        payload: store.getSnapshot(peer.kind === 'member' ? peer.handle : undefined),
      });
    }
  };

  const dispatchTasksToOnlinePeers = (
    circleId: string,
    tasks: readonly { readonly message: { readonly id: string; readonly channelId: string }; readonly task: CircleTaskView }[],
  ) => {
    for (const entry of tasks) {
      for (const peer of peers) {
        if (peer.circleId === circleId && peer.kind === 'member' && peer.handle === entry.task.targetHandle) {
          sendWs(peer.ws, {
            type: 'task.dispatch',
            channelId: entry.message.channelId,
            messageId: entry.message.id,
            task: entry.task,
          });
        }
      }
    }
  };

  const runningBotKeys = new Set<string>();
  const lastTriggeredMinute = new Map<string, number>();

  const executeManagedBot = async (
    store: CircleHubStore,
    bot: CircleBotView,
    triggerKind: CircleBotRunTriggerKind = 'manual',
  ) => {
    const circleId = store.circleId;
    const botKey = `${circleId}:${bot.id}`;
    if (runningBotKeys.has(botKey)) return;
    runningBotKeys.add(botKey);
    let run: ReturnType<CircleHubStore['recordBotRunStart']> | undefined;
    let outcome: {
      readonly status: 'succeeded' | 'failed';
      readonly executedBackend?: string;
      readonly model?: string;
      readonly appliedRuleSources?: readonly string[];
      readonly appliedMcpNames?: readonly string[];
      readonly summary?: string;
      readonly error?: string;
    } = {
      status: 'succeeded',
      ...(bot.model ? { model: bot.model } : {}),
    };
    try {
      run = store.recordBotRunStart(bot.id, triggerKind);
      broadcastSnapshot(circleId);
      const envelope = store.buildBotRunEnvelope(bot);
      const composed = composeBotPrompt(envelope);
      outcome = {
        ...outcome,
        appliedRuleSources: composed.appliedRuleSources,
        appliedMcpNames: composed.appliedMcpNames,
      };
      // 1. 若有已连入的外部 BYO-Docker Bot 容器，下发含三层 Rules 与解密 MCP 的完整运行包
      let delegatedToExternal = false;
      for (const peer of peers) {
        if (peer.circleId === circleId && peer.kind === 'bot' && peer.botId === bot.id) {
          sendWs(peer.ws, { type: 'bot.run', bot, envelope });
          delegatedToExternal = true;
        }
      }
      if (delegatedToExternal) {
        outcome = { ...outcome, summary: '已下发运行包至外部 BYO-Docker 容器执行' };
        return;
      }

      if (bot.templateId === 'nightly-retro') {
        const gitlabNotes: GitlabReviewNoteInput[] = [];
        const circleGl = store.getRuntimeGitlabConfig();
        const glBase = circleGl.gitlabBaseUrl || options.gitlabBaseUrl;
        const glToken = circleGl.gitlabToken || options.gitlabToken;

        if (glBase && glToken && options.fetchImpl) {
          const client = new GitlabApiClient({
            baseUrl: glBase,
            token: glToken,
            fetchImpl: options.fetchImpl,
          });
          const sinceIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
          for (const route of store.getSnapshot().repoRoutes) {
            try {
              const notes = await client.listRecentMrReviewNotes({
                projectPath: route.gitlabProjectPath,
                repoKey: route.repoKey,
                updatedAfterIso: sinceIso,
              });
              gitlabNotes.push(...notes);
            } catch (err) {
              log(`[circle-hub] fetch GitLab reviews failed for ${route.repoKey}: ${String(err)}`);
            }
          }
        }
        const gitReworkCandidates = options.onCollectLocalReworks
          ? await options.onCollectLocalReworks().catch(() => [])
          : [];
        const report = store.runNightlyRetrospective({ gitlabReviewNotes: gitlabNotes, gitReworkCandidates });
        outcome = { ...outcome, summary: report.summary };
        broadcastSnapshot(circleId);
        return;
      }

      if (bot.templateId === 'constraint-gc') {
        const gc = store.runGc();
        const summary = `约束 GC 体检完成：归档沉睡错题 ${gc.archivedIds.length} 条，已硬化摘除软提示 ${gc.promotedRetiredIds.length} 条，当前保持规则库轻量无膨胀。`;
        outcome = { ...outcome, summary };
        broadcastSnapshot(circleId);
        return;
      }

      // 2. 若宿主提供了执行钩子（例如内嵌模式复用 Halo 本机全底层 UnattendedRunner），优先调用真实底层
      if (options.onExecuteBot) {
        const hostOutcome = await options.onExecuteBot(envelope).catch((err) => {
          log(`[circle-hub] host bot execution failed for @${bot.handle}: ${String(err)}`);
          return undefined;
        });
        if (hostOutcome) {
          if (typeof hostOutcome === 'string') {
            const post = store.postMessage({
              channelId: bot.loopKind === 'slow' ? 'ch-evolution' : 'ch-alerts',
              senderHandle: bot.handle,
              senderName: bot.name,
              senderKind: 'cloud_bot',
              content: hostOutcome,
              ...(envelope.repoRoutes[0]?.repoKey ? { repoKey: envelope.repoRoutes[0].repoKey } : {}),
            });
            dispatchTasksToOnlinePeers(circleId, post.dispatchedTasks);
          } else {
            const res = store.publishRadarAlert(hostOutcome, bot.handle, bot.name);
            dispatchTasksToOnlinePeers(circleId, res.dispatchedTasks);
          }
          const summary = `已完成执行（${bot.backendKind ?? 'auto'}${bot.model ? ` / ${bot.model}` : ''}）`;
          store.setBotStatus(bot.id, 'online', summary);
          outcome = {
            ...outcome,
            ...(bot.backendKind && bot.backendKind !== 'auto' ? { executedBackend: bot.backendKind } : {}),
            summary,
          };
          broadcastSnapshot(circleId);
          return;
        }
      }

      // 3. 仅在显式开启 CIRCLE_ENABLE_HUB_CLI=true 时允许 Hub 进程内执行推理/CLI（禁止仅凭 API Key 环境变量自动解锁 CLI 进程启动）
      const hasExplicitRuntime = process.env.CIRCLE_ENABLE_HUB_CLI === 'true';
      if (hasExplicitRuntime) {
        const containerResult = await executeBotEnvelopeInContainer(envelope, {
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
          log,
        }).catch(() => undefined);
        if (containerResult) {
          const post = store.postMessage({
            channelId: bot.loopKind === 'slow' ? 'ch-evolution' : 'ch-alerts',
            senderHandle: bot.handle,
            senderName: bot.name,
            senderKind: 'cloud_bot',
            content: containerResult.output,
            ...(envelope.repoRoutes[0]?.repoKey ? { repoKey: envelope.repoRoutes[0].repoKey } : {}),
          });
          dispatchTasksToOnlinePeers(circleId, post.dispatchedTasks);
          const summary = `已完成云端执行（${containerResult.executedBackend}${bot.model ? ` / ${bot.model}` : ''}）`;
          store.setBotStatus(bot.id, 'online', summary);
          outcome = {
            ...outcome,
            executedBackend: containerResult.executedBackend,
            appliedRuleSources: containerResult.appliedRuleSources,
            appliedMcpNames: containerResult.appliedMcpNames,
            summary,
          };
          broadcastSnapshot(circleId);
          return;
        }
      }

      // 4. 零外部密钥/离线兜底：合成规则与 MCP 上下文并产出结构化巡检报告
      const targetRoutes = envelope.repoRoutes;
      const fallbackOwners = envelope.ownerHandles;
      const { appliedRuleSources, appliedMcpNames } = composed;

      if (bot.templateId === 'api-contract-guard' && targetRoutes.length >= 2) {
        const alert: CircleRadarAlertPayload = {
          id: `radar-${Date.now().toString(36)}`,
          fingerprint: `contract-check:${new Date().toISOString().slice(0, 10)}:${targetRoutes.map((r) => r.repoKey).join('+')}`,
          severity: 'medium',
          sourceKind: 'contract_drift',
          title: `跨仓契约巡检 · ${targetRoutes.map((r) => r.repoKey).join(' ↔ ')}`,
          summary: `已完成 ${targetRoutes.length} 个独立仓库的接口契约联合比对，请相关负责人 AI 复核最近新增字段的可空性与错误码映射。`,
          sourceRepo: targetRoutes[0]!.repoKey,
          affectedRepos: targetRoutes.map((r) => r.repoKey),
          assignedHandles: fallbackOwners,
        };
        const res = store.publishRadarAlert(alert, bot.handle, bot.name);
        dispatchTasksToOnlinePeers(circleId, res.dispatchedTasks);
      } else {
        const repoLabel = targetRoutes.length > 0 ? targetRoutes.map((r) => r.repoKey).join(', ') : '当前圈子绑定仓库';
        const mentionLine = fallbackOwners.length > 0 ? `${fallbackOwners.map((h) => `@${h}`).join(' ')} ` : '';
        const metaParts = [
          bot.backendKind && bot.backendKind !== 'auto' ? `底层 ${bot.backendKind}` : undefined,
          bot.model ? `模型 ${bot.model}` : undefined,
          appliedRuleSources.length > 0 ? `Rules ${appliedRuleSources.length}` : undefined,
          appliedMcpNames.length > 0 ? `MCP ${appliedMcpNames.join('/')}` : undefined,
        ].filter(Boolean);
        const metaSuffix = metaParts.length > 0 ? `（${metaParts.join(' · ')}）` : '';
        const post = store.postMessage({
          channelId: bot.loopKind === 'slow' ? 'ch-evolution' : 'ch-alerts',
          senderHandle: bot.handle,
          senderName: bot.name,
          senderKind: 'cloud_bot',
          content: `${mentionLine}[${bot.name}] 已完成对「${repoLabel}」的定时巡检${metaSuffix}：${bot.prompt.slice(0, 140)}`,
          ...(targetRoutes[0]?.repoKey ? { repoKey: targetRoutes[0].repoKey } : {}),
        });
        dispatchTasksToOnlinePeers(circleId, post.dispatchedTasks);
      }

      const summary = `已完成一次云端执行（${new Date().toISOString().slice(11, 16)} UTC）`;
      store.setBotStatus(bot.id, 'online', summary);
      outcome = { ...outcome, summary };
      broadcastSnapshot(circleId);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      store.setBotStatus(bot.id, 'online', `执行异常：${error}`);
      outcome = { ...outcome, status: 'failed', error };
      broadcastSnapshot(circleId);
    } finally {
      runningBotKeys.delete(botKey);
      try {
        if (run) store.recordBotRunFinish(bot.id, run.id, outcome);
        broadcastSnapshot(circleId);
      } catch (err) {
        log(`[circle-hub] finalize bot run failed for @${bot.handle}: ${String(err)}`);
      }
    }
  };

  const httpServer: Server = createServer(async (req, res) => {
    const urlPath = (req.url ?? '/').split('?')[0] ?? '/';
    try {
      if (req.method === 'GET' && urlPath === '/api/health') {
        sendJson(res, 200, {
          ok: true,
          mode: 'multi-circle',
          storageEngine: registry.storageEngine,
          circleCount: registry.size,
          peers: peers.size,
          requiresCreateSecret: Boolean(options.createSecret?.trim()),
          directoryHidden: Boolean(options.hideDirectory),
        });
        return;
      }

      if (req.method === 'GET' && urlPath === '/api/circles') {
        if (options.hideDirectory) {
          sendJson(res, 200, { circles: [], directoryHidden: true });
          return;
        }
        sendJson(res, 200, { circles: registry.listDirectory(), directoryHidden: false });
        return;
      }

      if (req.method === 'POST' && urlPath === '/api/circles') {
        if (options.createSecret?.trim()) {
          const provided = String(req.headers['x-halo-create-secret'] ?? '').trim();
          if (!timingSafeStringEqual(provided, options.createSecret.trim())) {
            sendJson(res, 401, { error: '需要正确的服务端建圈口令（CIRCLE_CREATE_SECRET）' });
            return;
          }
        }
        const raw = (await readJsonBody(req)) as Partial<CreateCircleInput>;
        if (!raw.circleName?.trim()) {
          sendJson(res, 400, { error: '圈子名称不能为空' });
          return;
        }
        try {
          const created = registry.createCircle({
            circleName: raw.circleName.trim(),
            ...(raw.inviteCode?.trim() ? { inviteCode: raw.inviteCode.trim() } : {}),
            ...(raw.gitlabBaseUrl?.trim() ? { gitlabBaseUrl: raw.gitlabBaseUrl.trim() } : {}),
            ...(raw.gitlabToken?.trim() ? { gitlabToken: raw.gitlabToken.trim() } : {}),
            ...(raw.gitlabWebhookSecret?.trim() ? { gitlabWebhookSecret: raw.gitlabWebhookSecret.trim() } : {}),
            ...(typeof raw.maxHops === 'number' ? { maxHops: raw.maxHops } : {}),
          });
          const settings = created.getServerSettings();
          sendJson(res, 201, {
            circleId: created.circleId,
            circleName: created.circleName,
            inviteCode: created.inviteCode,
            webhookPath: settings.webhookPath,
            serverSettings: settings,
          });
        } catch (err) {
          sendJson(res, 409, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (req.method === 'GET' && urlPath === '/api/snapshot') {
        const invite = String(req.headers['x-halo-invite-code'] ?? '');
        const store = registry.findByInviteCode(invite);
        if (!store) {
          sendJson(res, 401, { error: 'Invalid invite code' });
          return;
        }
        sendJson(res, 200, store.getSnapshot());
        return;
      }

      if (req.method === 'GET' && urlPath === '/api/export') {
        const invite = String(req.headers['x-halo-invite-code'] ?? '');
        const store = registry.findByInviteCode(invite);
        if (!store) {
          sendJson(res, 401, { error: 'Invalid invite code' });
          return;
        }
        sendJson(res, 200, store.exportBackup());
        return;
      }

      if (req.method === 'POST' && (urlPath === '/api/webhooks/gitlab' || urlPath.startsWith('/api/webhooks/gitlab/'))) {
        const targetCircleId = urlPath.startsWith('/api/webhooks/gitlab/')
          ? urlPath.slice('/api/webhooks/gitlab/'.length).trim()
          : undefined;
        const store = targetCircleId ? registry.findById(targetCircleId) : registry.getDefaultStore();
        if (!store) {
          sendJson(res, 404, { error: 'Circle not found for webhook' });
          return;
        }
        const expectedSecret = (
          store.getRuntimeGitlabConfig().gitlabWebhookSecret ||
          options.gitlabWebhookSecret ||
          ''
        ).trim();
        if (!expectedSecret) {
          sendJson(res, 401, { error: 'GitLab webhook secret is not configured' });
          return;
        }
        const token = String(req.headers['x-gitlab-token'] ?? '');
        if (!timingSafeStringEqual(token, expectedSecret)) {
          sendJson(res, 401, { error: 'Invalid GitLab webhook token' });
          return;
        }
        const body = await readJsonBody(req);
        const eventHeader = typeof req.headers['x-gitlab-event'] === 'string' ? req.headers['x-gitlab-event'] : undefined;
        const result = store.handleGitlabWebhook(eventHeader, body);
        dispatchTasksToOnlinePeers(store.circleId, result.dispatchedTasks);
        broadcastSnapshot(store.circleId);
        sendJson(res, 200, {
          ok: true,
          circleId: store.circleId,
          handled: result.handled,
          dispatched: result.dispatchedTasks.length,
        });
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  const wss = new WebSocketServer({
    server: httpServer,
    path: '/ws',
    maxPayload: 2 * 1024 * 1024,
    verifyClient: ({ req }, done) => {
      if (!isAllowedWsOrigin(req)) {
        done(false, 403, 'Forbidden origin');
        return;
      }
      done(true);
    },
  });

  wss.on('connection', (ws) => {
    let authedPeer: ConnectedPeer | undefined;

    ws.on('message', async (raw) => {
      try {
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(raw));
      } catch {
        sendWs(ws, { type: 'error', message: 'Invalid JSON frame' });
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof (parsed as Record<string, unknown>).type !== 'string') {
        sendWs(ws, { type: 'error', message: 'Invalid frame format' });
        return;
      }
      const frameObj = parsed as Record<string, unknown>;
      const frame = parsed as HubClientFrame;

      if (frame.type === 'ping') {
        sendWs(ws, { type: 'pong', ts: Date.now() });
        return;
      }

      if (frame.type === 'hello') {
        if (frame.botToken) {
          const verified = registry.findByBotToken(frame.botToken);
          if (!verified) {
            sendWs(ws, { type: 'error', message: 'Invalid BOT_TOKEN' });
            ws.close(4001, 'Invalid BOT_TOKEN');
            return;
          }
          if (authedPeer) {
            // 同 socket 重复 hello 时先移除旧 peer 记录，防止 peers 泄漏重复条目。
            for (const existing of peers) {
              if (existing.ws === ws) peers.delete(existing);
            }
          }
          authedPeer = {
            ws,
            circleId: verified.store.circleId,
            kind: 'bot',
            handle: verified.handle,
            botId: verified.botId,
          };
          peers.add(authedPeer);
          verified.store.setBotStatus(verified.botId, 'online');
          broadcastSnapshot(verified.store.circleId);
          return;
        }

        if (!frame.inviteCode || !frame.member) {
          sendWs(ws, { type: 'error', message: '请填写邀请码与成员信息' });
          ws.close(4001, 'Unauthorized');
          return;
        }

        const targetStore = registry.findByInviteCode(frame.inviteCode);
        if (!targetStore) {
          sendWs(ws, { type: 'error', message: '邀请码无效或对应圈子尚未创建（可先点「新建圈子」）' });
          ws.close(4001, 'Circle not found');
          return;
        }

        const { member, drainedOfflineTasks } = targetStore.upsertMember(frame.member);
        if (authedPeer) {
          // 同 socket 重复 hello 时先移除旧 peer 记录，防止 peers 泄漏重复条目。
          for (const existing of peers) {
            if (existing.ws === ws) peers.delete(existing);
          }
        }
        authedPeer = { ws, circleId: targetStore.circleId, kind: 'member', handle: member.handle };
        peers.add(authedPeer);
        broadcastSnapshot(targetStore.circleId);
        if (drainedOfflineTasks.length > 0) {
          log(`[circle-hub] @${member.handle} joined ${targetStore.circleId} with ${drainedOfflineTasks.length} queued tasks`);
          const toDispatch = drainedOfflineTasks
            .map((task) => targetStore.findTask(task.id))
            .filter(
              (found): found is NonNullable<typeof found> =>
                Boolean(found && found.task.status === 'running'),
            );
          dispatchTasksToOnlinePeers(targetStore.circleId, toDispatch);
        }
        return;
      }

      if (!authedPeer) {
        sendWs(ws, { type: 'error', message: 'Not authenticated' });
        return;
      }

      const store = registry.findById(authedPeer.circleId);
      if (!store) {
        sendWs(ws, { type: 'error', message: 'Circle no longer exists' });
        return;
      }

      if (authedPeer.kind === 'bot' && BOT_FORBIDDEN_ADMIN_FRAMES.has(frame.type)) {
        sendWs(ws, { type: 'error', message: `Forbidden: bot peer cannot execute ${frame.type}` });
        return;
      }

      switch (frame.type) {
        case 'circle.updateSettings': {
          if (frame.inviteCode?.trim() && registry.isInviteCodeTakenByOther(store.circleId, frame.inviteCode)) {
            sendWs(ws, { type: 'error', message: '新邀请码已被其他圈子占用，请更换' });
            break;
          }
          store.updateServerSettings({
            ...(frame.circleName !== undefined ? { circleName: frame.circleName } : {}),
            ...(frame.inviteCode !== undefined ? { inviteCode: frame.inviteCode } : {}),
            ...(frame.gitlabBaseUrl !== undefined ? { gitlabBaseUrl: frame.gitlabBaseUrl } : {}),
            ...(frame.gitlabToken !== undefined ? { gitlabToken: frame.gitlabToken } : {}),
            ...(frame.gitlabWebhookSecret !== undefined ? { gitlabWebhookSecret: frame.gitlabWebhookSecret } : {}),
            ...(frame.maxHops !== undefined ? { maxHops: frame.maxHops } : {}),
          });
          broadcastSnapshot(store.circleId);
          break;
        }
        case 'message.send': {
          if (!hasNonEmptyString(frameObj, 'channelId') || typeof frameObj.content !== 'string') {
            sendWs(ws, { type: 'error', message: 'Invalid message.send frame: channelId and content are required strings' });
            break;
          }
          const snap = store.getSnapshot();
          const senderMember = snap.members.find((m) => m.handle === authedPeer!.handle);
          const senderBot = snap.bots.find((b) => b.handle === authedPeer!.handle);
          const result = store.postMessage({
            channelId: frame.channelId,
            senderHandle: authedPeer.handle,
            senderName: senderMember?.displayName ?? senderBot?.name ?? authedPeer.handle,
            ...(senderMember?.avatar ? { senderAvatar: senderMember.avatar } : {}),
            senderKind: frame.senderKind ?? (authedPeer.kind === 'bot' ? 'cloud_bot' : 'human'),
            content: frame.content,
            ...(frame.repoKey ? { repoKey: frame.repoKey } : {}),
            ...(frame.traceId ? { traceId: frame.traceId } : {}),
            ...(frame.hopCount !== undefined ? { hopCount: frame.hopCount } : {}),
          });
          if (frame.clientRequestId) {
            sendWs(ws, {
              type: 'message.ack',
              clientRequestId: frame.clientRequestId,
              messageId: result.message.id,
              taskIds: result.createdTasks.map((d) => d.task.id),
              traceId: result.traceId,
            });
          }
          dispatchTasksToOnlinePeers(store.circleId, result.dispatchedTasks);
          broadcastSnapshot(store.circleId);
          for (const bot of result.triggeredBots) {
            void executeManagedBot(store, bot, 'mention');
          }
          break;
        }
        case 'thread.reply': {
          if (!hasNonEmptyString(frameObj, 'messageId') || typeof frameObj.content !== 'string') {
            sendWs(ws, { type: 'error', message: 'Invalid thread.reply frame: messageId and content are required strings' });
            break;
          }
          const snap = store.getSnapshot();
          const senderMember = snap.members.find((m) => m.handle === authedPeer!.handle);
          const senderBot = snap.bots.find((b) => b.handle === authedPeer!.handle);
          const result = store.replyThread({
            messageId: frame.messageId,
            senderHandle: authedPeer.handle,
            senderName: senderMember?.displayName ?? senderBot?.name ?? authedPeer.handle,
            ...(senderMember?.avatar ? { senderAvatar: senderMember.avatar } : {}),
            senderKind: frame.senderKind ?? (authedPeer.kind === 'bot' ? 'cloud_bot' : 'human'),
            content: frame.content,
            ...(frame.repoKey ? { repoKey: frame.repoKey } : {}),
            ...(frame.traceId ? { traceId: frame.traceId } : {}),
            ...(frame.hopCount !== undefined ? { hopCount: frame.hopCount } : {}),
          });
          if (frame.clientRequestId) {
            sendWs(ws, {
              type: 'message.ack',
              clientRequestId: frame.clientRequestId,
              messageId: result.message?.id ?? frame.messageId,
              taskIds: result.createdTasks.map((d) => d.task.id),
              traceId: result.traceId,
            });
          }
          dispatchTasksToOnlinePeers(store.circleId, result.dispatchedTasks);
          broadcastSnapshot(store.circleId);
          for (const bot of result.triggeredBots) {
            void executeManagedBot(store, bot, 'mention');
          }
          break;
        }
        case 'task.update': {
          const found = store.findTask(frame.taskId);
          if (!found) break;
          if (authedPeer.kind !== 'member' || authedPeer.handle !== found.task.targetHandle) {
            sendWs(ws, { type: 'error', message: '只有任务目标负责人才能更新该任务状态' });
            break;
          }
          store.updateTask(frame.taskId, {
            ...(frame.status ? { status: frame.status } : {}),
            ...(frame.summary !== undefined ? { summary: frame.summary } : {}),
            ...(frame.worktreeBranch !== undefined ? { worktreeBranch: frame.worktreeBranch } : {}),
            ...(frame.worktreePath !== undefined ? { worktreePath: frame.worktreePath } : {}),
            ...(frame.diffAdditions !== undefined ? { diffAdditions: frame.diffAdditions } : {}),
            ...(frame.diffDeletions !== undefined ? { diffDeletions: frame.diffDeletions } : {}),
            ...(frame.changedFiles !== undefined ? { changedFiles: frame.changedFiles } : {}),
            ...(frame.diffPreview !== undefined ? { diffPreview: frame.diffPreview } : {}),
            ...(frame.proof !== undefined ? { proof: frame.proof } : {}),
            ...(frame.linkedMrs !== undefined ? { linkedMrs: frame.linkedMrs } : {}),
            ...(frame.stage !== undefined ? { stage: frame.stage } : {}),
            ...(frame.stageUpdatedAt !== undefined ? { stageUpdatedAt: frame.stageUpdatedAt } : {}),
          });
          broadcastSnapshot(store.circleId);
          break;
        }
        case 'task.approve': {
          const found = store.findTask(frame.taskId);
          if (!found) break;
          if (frame.action === 'run_now') {
            const running = store.updateTask(frame.taskId, {
              status: 'running',
              summary: `已由 @${authedPeer.handle} 放行，后台执行中…`,
            });
            broadcastSnapshot(store.circleId);
            if (running) {
              dispatchTasksToOnlinePeers(store.circleId, [{ message: found.message, task: running }]);
            }
          } else {
            const nextMrs = frame.linkedMr
              ? [...(found.task.linkedMrs ?? []), frame.linkedMr]
              : found.task.linkedMrs;
            store.updateTask(frame.taskId, {
              status: 'approved',
              summary:
                frame.action === 'create_mr'
                  ? `已批准并创建 GitLab MR${frame.linkedMr ? ` !${frame.linkedMr.iid}` : ''}`
                  : `已由 @${authedPeer.handle} 拍板采纳`,
              ...(nextMrs ? { linkedMrs: nextMrs } : {}),
            });
            broadcastSnapshot(store.circleId);
          }
          break;
        }
        case 'task.reject': {
          store.rejectTaskAndRecordLesson({
            taskId: frame.taskId,
            reason: frame.reason,
            actorHandle: authedPeer.handle,
            ...(frame.recordLesson !== undefined ? { recordLesson: frame.recordLesson } : {}),
            ...(frame.scope ? { scope: frame.scope } : {}),
            ...(frame.dateKey ? { dateKey: frame.dateKey } : {}),
          });
          broadcastSnapshot(store.circleId);
          break;
        }
        case 'task.cancel': {
          const cancelled = store.cancelTask(frame.taskId, authedPeer.handle);
          if (cancelled) {
            for (const peer of peers) {
              if (
                peer.circleId === store.circleId &&
                peer.kind === 'member' &&
                peer.handle === cancelled.targetHandle
              ) {
                sendWs(peer.ws, {
                  type: 'task.cancel',
                  taskId: cancelled.id,
                  cancelledBy: authedPeer.handle,
                });
              }
            }
            broadcastSnapshot(store.circleId);
          }
          break;
        }
        case 'task.retry': {
          const retried = store.retryTask(frame.taskId, authedPeer.handle);
          if (retried?.shouldDispatch) {
            dispatchTasksToOnlinePeers(store.circleId, [{ message: retried.message, task: retried.task }]);
          }
          broadcastSnapshot(store.circleId);
          break;
        }
        case 'channel.markRead': {
          store.markChannelRead(authedPeer.handle, frame.channelId);
          broadcastSnapshot(store.circleId);
          break;
        }
        case 'channel.create': {
          try {
            store.createChannel({
              name: frame.name,
              ...(frame.slug ? { slug: frame.slug } : {}),
              ...(frame.description ? { description: frame.description } : {}),
            });
          } catch (err) {
            sendWs(ws, { type: 'error', message: err instanceof Error ? err.message : String(err) });
            break;
          }
          broadcastSnapshot(store.circleId);
          break;
        }
        case 'channel.delete': {
          store.deleteChannel(frame.channelId);
          broadcastSnapshot(store.circleId);
          break;
        }
        case 'alert.ignore': {
          store.ignoreAlert(frame.alertId, frame.days ?? 30);
          broadcastSnapshot(store.circleId);
          break;
        }
        case 'alert.publish': {
          const snap = store.getSnapshot();
          const bot = snap.bots.find((b) => b.handle === authedPeer!.handle);
          const res = store.publishRadarAlert(frame.alert, authedPeer.handle, bot?.name ?? authedPeer.handle);
          dispatchTasksToOnlinePeers(store.circleId, res.dispatchedTasks);
          broadcastSnapshot(store.circleId);
          break;
        }
        case 'route.upsert': {
          store.upsertRepoRoute(frame.route);
          broadcastSnapshot(store.circleId);
          break;
        }
        case 'route.delete': {
          store.deleteRepoRoute(frame.repoKey);
          broadcastSnapshot(store.circleId);
          break;
        }
        case 'bot.upsert': {
          const { bot, generatedToken } = store.upsertBot(frame.bot);
          if (generatedToken) {
            sendWs(ws, { type: 'bot.tokenGenerated', botId: bot.id, handle: bot.handle, token: generatedToken });
          }
          broadcastSnapshot(store.circleId);
          break;
        }
        case 'bot.delete': {
          store.deleteBot(frame.botId);
          broadcastSnapshot(store.circleId);
          break;
        }
        case 'bot.trigger': {
          const bot = store.getSnapshot().bots.find((b) => b.id === frame.botId);
          if (bot) {
            void executeManagedBot(store, bot, 'manual');
          }
          break;
        }
        case 'bot.toggle': {
          store.toggleBot(frame.botId, frame.enabled);
          broadcastSnapshot(store.circleId);
          break;
        }
        case 'skill.upsert': {
          store.upsertSharedSkill(frame.skill);
          broadcastSnapshot(store.circleId);
          break;
        }
        case 'skill.delete': {
          store.deleteSharedSkill(frame.skillId);
          broadcastSnapshot(store.circleId);
          break;
        }
        case 'mcp.upsert': {
          store.upsertSharedMcpServer(frame.server);
          broadcastSnapshot(store.circleId);
          break;
        }
        case 'mcp.delete': {
          store.deleteSharedMcpServer(frame.serverId);
          broadcastSnapshot(store.circleId);
          break;
        }
        case 'lesson.record': {
          store.recordLesson(frame.lesson);
          broadcastSnapshot(store.circleId);
          break;
        }
        case 'lesson.approvePromotion': {
          const existingLesson = store.getSnapshot().lessons.find((lesson) => lesson.id === frame.lessonId);
          const wasAlreadyPromotedOrArchived =
            existingLesson?.status === 'promoted' || existingLesson?.status === 'archived';
          store.approvePromotion({
            lessonId: frame.lessonId,
            actorHandle: authedPeer.handle,
            ...(frame.hardeningKind ? { hardeningKind: frame.hardeningKind } : {}),
            ...(frame.promotedMrUrl ? { promotedMrUrl: frame.promotedMrUrl } : {}),
            ...(frame.dispatchGuardTask !== undefined ? { dispatchGuardTask: frame.dispatchGuardTask } : {}),
          });
          if (frame.dispatchGuardTask && !wasAlreadyPromotedOrArchived) {
            const guardTasks = store.dispatchPromotionGuardTask(frame.lessonId, authedPeer.handle);
            dispatchTasksToOnlinePeers(store.circleId, guardTasks);
          }
          broadcastSnapshot(store.circleId);
          break;
        }
        case 'lesson.archive': {
          store.archiveLesson(frame.lessonId);
          broadcastSnapshot(store.circleId);
          break;
        }
        case 'gc.run': {
          store.runGc();
          broadcastSnapshot(store.circleId);
          break;
        }
      }
      } catch (err) {
        sendWs(ws, { type: 'error', message: err instanceof Error ? err.message : String(err) });
      }
    });

    ws.on('close', () => {
      if (!authedPeer) return;
      peers.delete(authedPeer);
      const circleStore = registry.findById(authedPeer.circleId);
      if (!circleStore) return;
      const stillConnected = [...peers].some(
        (p) => p.circleId === authedPeer!.circleId && p.kind === authedPeer!.kind && p.handle === authedPeer!.handle,
      );
      if (!stillConnected) {
        if (authedPeer.kind === 'member') {
          circleStore.setMemberOnlineStatus(authedPeer.handle, 'offline');
        } else if (authedPeer.botId) {
          circleStore.setBotStatus(authedPeer.botId, 'offline');
        }
        broadcastSnapshot(circleStore.circleId);
      }
    });
  });

  const schedulerTickMs = Math.max(1_000, options.schedulerTickMs ?? 30_000);
  const schedulerTimer =
    options.enableScheduler === false
      ? undefined
      : setInterval(() => {
          const now = Date.now();
          const nowDate = new Date(now);
          const minuteKey = Math.floor(now / 60_000);
          for (const store of registry.listStores()) {
            for (const bot of store.getSnapshot().bots) {
              if (!bot.enabled || !bot.triggers.includes('cron') || !bot.cronExpression) continue;
              if (!matchesCronAt(bot.cronExpression, nowDate)) continue;
              const botKey = `${store.circleId}:${bot.id}`;
              if (lastTriggeredMinute.get(botKey) === minuteKey || runningBotKeys.has(botKey)) continue;
              lastTriggeredMinute.set(botKey, minuteKey);
              void executeManagedBot(store, bot, 'cron');
            }
          }
        }, schedulerTickMs);
  schedulerTimer?.unref?.();

  await new Promise<void>((resolveReady, rejectReady) => {
    httpServer.once('error', rejectReady);
    httpServer.listen(port, host, () => {
      httpServer.off('error', rejectReady);
      resolveReady();
    });
  });

  const addr = httpServer.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const baseHost = host === '0.0.0.0' ? '127.0.0.1' : host;
  const url = `http://${baseHost}:${actualPort}`;
  const wsUrl = `ws://${baseHost}:${actualPort}/ws`;

  return {
    url,
    wsUrl,
    port: actualPort,
    registry,
    get store() {
      return registry.getDefaultStore();
    },
    broadcastSnapshot,
    close: async () => {
      if (schedulerTimer) clearInterval(schedulerTimer);
      for (const peer of peers) {
        peer.ws.close(1001, 'Hub shutting down');
      }
      peers.clear();
      await new Promise<void>((resolveClose) => wss.close(() => resolveClose()));
      await new Promise<void>((resolveClose) => httpServer.close(() => resolveClose()));
      registry.close();
    },
  };
}
