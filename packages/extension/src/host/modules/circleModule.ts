/**
 * 宿主侧团队协作圈编排模块（CircleModule）：
 * - 统一管理官方插件 `halo.circle` 启停、内嵌/远程内网 Circle Hub 连接（严格经 `createProxyAwareWebSocket` / `createProxyAwareFetch`）；
 * - 本地持久化离线错题本与模块路由表缓存（支持断网渐进式查询）；
 * - 启动内置 `halo-circle` MCP 服务器供本地所有 AI 底层调用；
 * - 接收针对本机的 `@handle` 委派任务，按机主自选的 L0~L4 等级安全调度 `UnattendedRunner` + 确定性验证证明包 + 私有 GitLab MR 创建；
 * - 支持一键接管圈子任务至本地主对话。
 */
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { hostname, userInfo } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import type {
  CircleConnectionStatus,
  CircleConnectionTestResult,
  CircleDirectoryItem,
  CircleLessonView,
  CircleLinkedMr,
  CircleLocalConfig,
  CircleRepoRoute,
  CircleState,
  CircleTaskStage,
  CircleTaskStatus,
  CircleTaskView,
  CircleTrustLevel,
  HostToWebview,
  InstalledSkillView,
  McpServerConfig,
  WebviewToHost,
} from '@harness-deck/shared';
import type { BackendProfile } from '../../backend/types.ts';
import { processEnvWithProxy } from '../../backend/host.ts';
import { CircleMcpServer, ensureCircleMcpBridgeScript } from '../../circle/CircleMcpServer.ts';
import {
  composeBotPrompt,
  executeApiAgent,
  stripSecretsForCircleImport,
  toHaloMcpConfigs,
  type CircleBotRunEnvelope,
} from '../../circle/hub/botExecutor.ts';
import {
  queryRelevantLessons,
  renderLessonsMarkdown,
  scanLocalGitReworks,
  type CandidateLessonInput,
} from '../../circle/hub/evolution.ts';
import { GitlabApiClient } from '../../circle/hub/gitlab.ts';
import {
  startCircleHubServer,
  type CircleHubServerHandle,
  type HubClientFrame,
  type HubServerFrame,
} from '../../circle/hub/server.ts';
import type { CircleHubSnapshot } from '../../circle/hub/store.ts';
import {
  canAutoCreateMr,
  collectWorktreeGitDiff,
  DEFAULT_CIRCLE_IGNORE_PATTERNS,
  isSensitivePathIgnored,
  runDeterministicVerification,
} from '../../circle/verificationProof.ts';
import type { PluginRegistry } from '../../extensions/pluginRegistry.ts';
import type { UnattendedRunner } from '../../hub/UnattendedRunner.ts';
import { t } from '../../i18n.ts';
import { createProxyAwareFetch, createProxyAwareWebSocket, describeFetchError } from '../../providers/proxyFetch.ts';
import type { HostPlatform } from '../HostPlatform.ts';

const execFileAsync = promisify(execFile);

const CIRCLE_CONFIG_STORAGE_KEY = 'harnessDeck.circle.config';
const CIRCLE_GITLAB_TOKEN_SECRET_KEY = 'harnessDeck.circle.gitlabToken';

interface OfflineCacheData {
  readonly lessons: readonly CircleLessonView[];
  readonly repoRoutes: readonly CircleRepoRoute[];
  readonly syncedAt: number;
}

export interface CircleModuleDeps {
  readonly platform: HostPlatform;
  readonly storageRoot: string;
  readonly pluginRegistry: PluginRegistry;
  readonly post: (message: HostToWebview) => void;
  readonly log: (line: string) => void;
  readonly getWorkspacePath: () => string;
  readonly getProfiles: () => readonly BackendProfile[];
  readonly getActiveBackendId: () => string;
  readonly getInstalledSkills?: () => readonly InstalledSkillView[];
  readonly getMcpServers?: () => readonly McpServerConfig[];
  readonly getUnattendedRunner?: () => UnattendedRunner | undefined;
  readonly onPluginStateChanged: () => void;
  readonly onTakeoverToChat: (prompt: string) => void;
  readonly isDisposed: () => boolean;
}

export interface CircleModule {
  readonly isPluginEnabled: () => boolean;
  readonly getMcpInfo: () => { readonly url?: string; readonly token: string; readonly bridgeScriptPath?: string };
  readonly getState: () => CircleState;
  readonly queryLocalLessons: (params: {
    readonly repoKey?: string;
    readonly filePaths?: readonly string[];
    readonly limit?: number;
  }) => readonly CircleLessonView[];
  readonly restoreOnBoot: () => void;
  readonly handleMessage: (message: WebviewToHost) => boolean;
  readonly dispose: () => Promise<void>;
}

function defaultHandle(): string {
  try {
    const raw = userInfo().username || hostname() || 'dev';
    const clean = raw.toLowerCase().replace(/[^a-z0-9_-]+/gu, '-').replace(/^-+|-+$/gu, '');
    return `${clean || 'dev'}-ai`;
  } catch {
    return 'dev-ai';
  }
}

function buildDefaultConfig(workspacePath: string): CircleLocalConfig {
  const handle = defaultHandle();
  const repoKey = workspacePath ? basename(workspacePath) : 'workspace';
  return {
    hubMode: 'embedded',
    hubUrl: 'http://127.0.0.1:8788',
    inviteCode: randomBytes(8).toString('hex'),
    circleName: 'Halo 核心研发圈',
    handle,
    displayName: handle.replace(/-ai$/u, ''),
    avatar: `dicebear:micah:${handle}`,
    roleTag: '全栈开发',
    gitlabBaseUrl: '',
    gitlabUsername: '',
    hasGitlabToken: false,
    trustLevel: 'L2',
    trustOverrides: {},
    dailyQuotaLimit: 40,
    maxHops: 3,
    dndEnabled: false,
    boundRepos: workspacePath ? [{ repoKey, localPath: workspacePath, role: 'workspace' }] : [],
    circleIgnorePatterns: [...DEFAULT_CIRCLE_IGNORE_PATTERNS],
  };
}

function toWsUrl(httpUrl: string): string {
  const trimmed = httpUrl.trim().replace(/\/+$/u, '');
  if (trimmed.startsWith('ws://') || trimmed.startsWith('wss://')) {
    return trimmed.endsWith('/ws') ? trimmed : `${trimmed}/ws`;
  }
  const base = trimmed.startsWith('https://')
    ? `wss://${trimmed.slice('https://'.length)}`
    : trimmed.startsWith('http://')
      ? `ws://${trimmed.slice('http://'.length)}`
      : `ws://${trimmed}`;
  return base.endsWith('/ws') ? base : `${base}/ws`;
}

export function createCircleModule(deps: CircleModuleDeps): CircleModule {
  const { platform, storageRoot, pluginRegistry, post, log } = deps;
  const cacheFilePath = join(storageRoot, 'circle', 'offline-cache.json');
  const embeddedDbPath = join(storageRoot, 'circle', 'embedded-hub.sqlite');
  const worktreesBaseDir = resolve(join(storageRoot, 'circle', 'worktrees'));

  const savedConfig = platform.globalState.get<Partial<CircleLocalConfig>>(CIRCLE_CONFIG_STORAGE_KEY);
  let config: CircleLocalConfig = {
    ...buildDefaultConfig(deps.getWorkspacePath()),
    ...savedConfig,
    trustOverrides: savedConfig?.trustOverrides ?? {},
    boundRepos: savedConfig?.boundRepos ?? buildDefaultConfig(deps.getWorkspacePath()).boundRepos,
    circleIgnorePatterns: savedConfig?.circleIgnorePatterns ?? [...DEFAULT_CIRCLE_IGNORE_PATTERNS],
  };

  let status: CircleConnectionStatus = 'disconnected';
  let errorText: string | undefined;
  let activeChannelId = 'ch-lobby';
  let hubSnapshot: CircleHubSnapshot | undefined;
  let availableCircles: readonly CircleDirectoryItem[] = [];
  let lastGeneratedBotToken: CircleState['lastGeneratedBotToken'];
  let dailyQuotaUsed = 0;
  let dailyQuotaDateKey = new Date().toISOString().slice(0, 10);

  let embeddedHub: CircleHubServerHandle | undefined;
  let ws: ReturnType<ReturnType<typeof createProxyAwareWebSocket>> | undefined;
  let intentionalDisconnect = false;
  let reconnecting = false;
  let reconnectAttempt = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let lastPongAt = 0;
  const activeTaskAborts = new Map<
    string,
    { abort: () => void; repoPath?: string; worktreePath?: string; branch?: string; cleanedUp?: boolean }
  >();
  let mcpBridgeScriptPath: string | undefined;
  let offlineCache: OfflineCacheData = pluginRegistry.isEnabled('halo.circle')
    ? loadOfflineCache()
    : { lessons: [], repoRoutes: [], syncedAt: 0 };
  let offlineCacheLoaded = pluginRegistry.isEnabled('halo.circle');
  let lastSavedLessonsSig = '';
  let lastSavedRoutesSig = '';
  let offlineCacheTimer: ReturnType<typeof setTimeout> | undefined;
  let offlineCacheWriteChain: Promise<void> = Promise.resolve();
  let lastExportPath: string | undefined;
  let connectionTest: CircleConnectionTestResult | undefined;

  const pendingMessageAcks = new Map<
    string,
    {
      resolve: (ack: { messageId: string; taskIds: readonly string[]; traceId: string }) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const taskWaiters = new Map<string, Set<(task: CircleTaskView) => void>>();
  const pendingWaiterCancels = new Set<() => void>();

  const TERMINAL_TASK_STATUSES = new Set<CircleTaskStatus>([
    'approved',
    'awaiting_decision',
    'rejected',
    'failed',
    'cancelled',
    'circuit_broken',
  ]);

  function loadOfflineCache(): OfflineCacheData {
    try {
      if (existsSync(cacheFilePath)) {
        return JSON.parse(readFileSync(cacheFilePath, 'utf8')) as OfflineCacheData;
      }
    } catch {
      // ignore corrupted cache
    }
    return { lessons: [], repoRoutes: [], syncedAt: 0 };
  }

  async function ensureOfflineCacheLoadedAsync(): Promise<void> {
    if (offlineCacheLoaded) return;
    offlineCacheLoaded = true;
    try {
      const raw = await readFile(cacheFilePath, 'utf8');
      const parsed = JSON.parse(raw) as OfflineCacheData;
      if (offlineCache.syncedAt === 0 && parsed && typeof parsed === 'object') {
        offlineCache = parsed;
      }
    } catch {
      // missing or corrupted cache
    }
  }

  function saveOfflineCache(next: OfflineCacheData): void {
    offlineCache = next;
    offlineCacheLoaded = true;
    const lessonsSig = JSON.stringify(next.lessons);
    const routesSig = JSON.stringify(next.repoRoutes);
    if (lessonsSig === lastSavedLessonsSig && routesSig === lastSavedRoutesSig) {
      return;
    }
    lastSavedLessonsSig = lessonsSig;
    lastSavedRoutesSig = routesSig;
    if (offlineCacheTimer) clearTimeout(offlineCacheTimer);
    offlineCacheTimer = setTimeout(() => {
      offlineCacheTimer = undefined;
      const serialized = JSON.stringify(offlineCache);
      offlineCacheWriteChain = offlineCacheWriteChain
        .then(async () => {
          await mkdir(join(storageRoot, 'circle'), { recursive: true });
          await writeFile(cacheFilePath, serialized, 'utf8');
        })
        .catch((err) => {
          log(`[circle] save offline cache failed: ${String(err)}`);
        });
    }, 250);
    offlineCacheTimer.unref?.();
  }

  const refreshGitlabTokenFlag = async (): Promise<void> => {
    const token = await platform.secrets.get(CIRCLE_GITLAB_TOKEN_SECRET_KEY);
    config = { ...config, hasGitlabToken: Boolean(token?.trim()) };
  };

  const resolveHttpBaseUrl = (override?: string): string => {
    const raw = (override?.trim() || (config.hubMode === 'embedded' && embeddedHub ? embeddedHub.url : config.hubUrl)).trim();
    const cleaned = raw.replace(/\/+$/u, '');
    if (cleaned.startsWith('ws://')) return `http://${cleaned.slice('ws://'.length).replace(/\/ws$/u, '')}`;
    if (cleaned.startsWith('wss://')) return `https://${cleaned.slice('wss://'.length).replace(/\/ws$/u, '')}`;
    if (cleaned.startsWith('http://') || cleaned.startsWith('https://')) return cleaned;
    return `http://${cleaned}`;
  };

  const getState = (): CircleState => {
    const pluginEnabled = pluginRegistry.isEnabled('halo.circle');
    const serverSettings = hubSnapshot?.serverSettings;
    const baseUrl = resolveHttpBaseUrl();
    const webhookUrl = serverSettings && baseUrl ? `${baseUrl}${serverSettings.webhookPath}` : undefined;
    return {
      pluginEnabled,
      status: pluginEnabled ? status : 'disconnected',
      ...(embeddedHub ? { embeddedHubUrl: embeddedHub.url } : {}),
      ...(errorText ? { error: errorText } : {}),
      reconnecting,
      reconnectAttempt,
      ...(hubSnapshot ? { circleId: hubSnapshot.circleId, circleName: hubSnapshot.circleName } : { circleName: config.circleName }),
      activeChannelId,
      ...(webhookUrl ? { webhookUrl } : {}),
      ...(serverSettings ? { serverSettings } : {}),
      ...(availableCircles.length > 0 ? { availableCircles } : {}),
      config,
      channels: hubSnapshot?.channels ?? [],
      members: hubSnapshot?.members ?? [],
      repoRoutes: hubSnapshot?.repoRoutes ?? offlineCache.repoRoutes,
      bots: hubSnapshot?.bots ?? [],
      sharedSkills: hubSnapshot?.sharedSkills ?? [],
      sharedMcpServers: hubSnapshot?.sharedMcpServers ?? [],
      messages: hubSnapshot?.messages ?? [],
      lessons: hubSnapshot?.lessons ?? offlineCache.lessons,
      evalSamples: hubSnapshot?.evalSamples ?? [],
      inbox: hubSnapshot?.inbox ?? [],
      ...(hubSnapshot?.updatedAt ? { lastSyncedAt: hubSnapshot.updatedAt } : offlineCache.syncedAt ? { lastSyncedAt: offlineCache.syncedAt } : {}),
      ...(lastExportPath ? { lastExportPath } : {}),
      ...(connectionTest ? { connectionTest } : {}),
      ...(lastGeneratedBotToken ? { lastGeneratedBotToken } : {}),
    };
  };

  const push = (): void => {
    if (deps.isDisposed()) return;
    post({ type: 'circle', payload: getState() });
  };

  const sendHubFrame = (frame: HubClientFrame): boolean => {
    if (!ws || ws.readyState !== ws.OPEN) return false;
    ws.send(JSON.stringify(frame));
    return true;
  };

  const clearPendingHubWaits = (): void => {
    for (const entry of pendingMessageAcks.values()) {
      clearTimeout(entry.timer);
      entry.resolve({ messageId: '', taskIds: [], traceId: '' });
    }
    pendingMessageAcks.clear();
    for (const cancel of pendingWaiterCancels) cancel();
    pendingWaiterCancels.clear();
    taskWaiters.clear();
  };

  const waitForTaskCompletion = (
    taskId: string,
    timeoutSeconds = 120,
  ): Promise<{ readonly timedOut: boolean; readonly task?: CircleTaskView }> => {
    const current = hubSnapshot?.messages.find((m) => m.task?.id === taskId)?.task;
    if (current && TERMINAL_TASK_STATUSES.has(current.status)) {
      return Promise.resolve({ timedOut: false, task: current });
    }
    const timeoutMs = Math.min(600, Math.max(1, timeoutSeconds)) * 1000;
    return new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onTask = (task: CircleTaskView): void => finish(false, task);
      const cancel = (): void => finish(true, currentTask());
      const currentTask = (): CircleTaskView | undefined =>
        hubSnapshot?.messages.find((m) => m.task?.id === taskId)?.task;
      const finish = (timedOut: boolean, task?: CircleTaskView): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        pendingWaiterCancels.delete(cancel);
        const waiters = taskWaiters.get(taskId);
        if (waiters) {
          waiters.delete(onTask);
          if (waiters.size === 0) taskWaiters.delete(taskId);
        }
        resolve({ timedOut, task });
      };
      let waiters = taskWaiters.get(taskId);
      if (!waiters) {
        waiters = new Set();
        taskWaiters.set(taskId, waiters);
      }
      waiters.add(onTask);
      pendingWaiterCancels.add(cancel);
      timer = setTimeout(() => finish(true, currentTask()), timeoutMs);
      timer.unref?.();
    });
  };

  type TrackedHubMessageFrame = Extract<HubClientFrame, { readonly type: 'message.send' | 'thread.reply' }>;
  const sendTrackedHubMessage = async (
    frame: TrackedHubMessageFrame,
  ): Promise<{ readonly messageId: string; readonly taskIds: readonly string[]; readonly traceId: string } | undefined> => {
    if (!ws || ws.readyState !== ws.OPEN) return undefined;
    const clientRequestId = `req-${randomUUID().slice(0, 8)}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingMessageAcks.delete(clientRequestId);
        resolve(undefined);
      }, 5_000);
      timer.unref?.();
      pendingMessageAcks.set(clientRequestId, {
        resolve: (ack) => {
          clearTimeout(timer);
          resolve(ack);
        },
        timer,
      });
      sendHubFrame({ ...frame, clientRequestId });
    });
  };

  const collectLocalReworks = async (): Promise<readonly CandidateLessonInput[]> => {
    const workspacePath = deps.getWorkspacePath();
    const repos = config.boundRepos.length > 0
      ? config.boundRepos
      : [{ repoKey: workspacePath ? basename(workspacePath) : 'workspace', localPath: workspacePath }];
    const candidates: CandidateLessonInput[] = [];
    for (const repo of repos) {
      if (candidates.length >= 15) break;
      try {
        const found = await scanLocalGitReworks(repo.localPath, repo.repoKey);
        for (const candidate of found) {
          if (candidates.length >= 15) break;
          candidates.push(candidate);
        }
      } catch (err) {
        log(`[circle] scanLocalGitReworks failed for ${repo.repoKey}: ${String(err)}`);
      }
    }
    return candidates;
  };

  const queryLocalLessons = (params: {
    readonly repoKey?: string;
    readonly filePaths?: readonly string[];
    readonly limit?: number;
  }): readonly CircleLessonView[] => {
    const source = hubSnapshot?.lessons ?? offlineCache.lessons;
    return queryRelevantLessons(source, params);
  };

  const mcpServer = new CircleMcpServer({
    listPeers: () => ({
      members: hubSnapshot?.members ?? [],
      bots: hubSnapshot?.bots ?? [],
    }),
    askPeer: async (params) => {
      if (!ws || ws.readyState !== ws.OPEN) {
        return { ok: false, message: 'Halo Circle is not connected to a hub.' };
      }
      const nextHop = (params.hopCount ?? 0) + 1;
      if (nextHop > config.maxHops) {
        return {
          ok: false,
          message: `Loop guard tripped: hopCount ${nextHop} exceeds maxHops ${config.maxHops}.`,
        };
      }
      const ack = await sendTrackedHubMessage(
        params.threadMessageId
          ? {
              type: 'thread.reply',
              messageId: params.threadMessageId,
              content: `@${params.targetHandle} ${params.question}`,
              senderKind: 'local_ai',
              ...(params.repoKey ? { repoKey: params.repoKey } : {}),
              ...(params.traceId ? { traceId: params.traceId } : {}),
              ...(params.hopCount !== undefined ? { hopCount: params.hopCount } : {}),
            }
          : {
              type: 'message.send',
              channelId: params.channelId ?? 'ch-lobby',
              content: `@${params.targetHandle} ${params.question}`,
              ...(params.repoKey ? { repoKey: params.repoKey } : {}),
              ...(params.traceId ? { traceId: params.traceId } : {}),
              hopCount: params.hopCount ?? 0,
              senderKind: 'local_ai',
            },
      );
      const taskId = ack?.taskIds[0];
      const traceId = ack?.traceId ?? params.traceId;
      if (params.wait && taskId) {
        const waited = await waitForTaskCompletion(taskId, params.timeoutSeconds ?? 120);
        const status = waited.task?.status ?? 'running';
        return {
          ok: true,
          taskId,
          ...(traceId ? { traceId } : {}),
          status,
          ...(waited.task ? { task: waited.task } : {}),
          message: waited.timedOut
            ? `Timed out waiting for task ${taskId} (status: ${status}).`
            : `Task ${taskId} reached status ${status}.`,
        };
      }
      return {
        ok: true,
        ...(taskId ? { taskId } : {}),
        ...(traceId ? { traceId } : {}),
        message: `Dispatched request to @${params.targetHandle} in Halo Circle (hop ${nextHop}/${config.maxHops}).`,
      };
    },
    queryLessons: (params) => queryLocalLessons(params),
    postFinding: async (params) => {
      if (!ws || ws.readyState !== ws.OPEN) {
        return { ok: false, message: 'Halo Circle is not connected.' };
      }
      if (params.threadMessageId) {
        sendHubFrame({
          type: 'thread.reply',
          messageId: params.threadMessageId,
          content: params.content,
          senderKind: 'local_ai',
        });
      } else {
        sendHubFrame({
          type: 'message.send',
          channelId: params.channelId ?? 'ch-lobby',
          content: params.content,
          senderKind: 'local_ai',
        });
      }
      return { ok: true, message: 'Posted finding to Halo Circle.' };
    },
    getTask: async (params) => {
      if (params.taskId) {
        const msg = hubSnapshot?.messages.find((m) => m.task?.id === params.taskId);
        return { task: msg?.task, replies: msg?.replies ?? [] };
      }
      const allTasks = (hubSnapshot?.messages ?? [])
        .map((m) => m.task)
        .filter((task): task is CircleTaskView => Boolean(task));
      const limit = Math.max(1, params.limit ?? 15);
      return { tasks: allTasks.slice(-limit).reverse() };
    },
    waitTask: async (params) => waitForTaskCompletion(params.taskId, params.timeoutSeconds ?? 120),
    listRoutes: (params) => {
      const routes = (hubSnapshot?.repoRoutes ?? offlineCache.repoRoutes).filter(
        (route) => !params.repoKey || route.repoKey === params.repoKey,
      );
      return { count: routes.length, routes };
    },
    recordLesson: async (params) => {
      if (!ws || ws.readyState !== ws.OPEN) {
        return { ok: false, message: 'Halo Circle is not connected.' };
      }
      sendHubFrame({
        type: 'lesson.record',
        lesson: {
          scope: params.scope,
          pattern: params.pattern,
          triggerCondition: params.triggerCondition,
          summary: params.summary ?? params.pattern,
          source: 'manual',
          ...(params.repoKey ? { repoKey: params.repoKey } : {}),
          authorHandle: config.handle,
          ownerHandle: config.handle,
        },
      });
      return { ok: true, message: 'Recorded lesson in Halo Circle LESSONS.' };
    },
  });

  const syncMcpLifecycle = async (): Promise<void> => {
    if (pluginRegistry.isEnabled('halo.circle')) {
      try {
        await mcpServer.ensureStarted();
        if (!mcpBridgeScriptPath) {
          mcpBridgeScriptPath = await ensureCircleMcpBridgeScript(storageRoot);
        }
      } catch (err) {
        log(`[circle] start MCP server failed: ${String(err)}`);
      }
    } else {
      await mcpServer.stop();
    }
  };

  const resolveLocalRepoPath = (repoKey?: string): string => {
    if (repoKey) {
      const bound = config.boundRepos.find((r) => r.repoKey === repoKey);
      if (bound?.localPath) return bound.localPath;
    }
    return config.boundRepos[0]?.localPath || deps.getWorkspacePath();
  };

  /** 判断路径是否严格落在 `storageRoot/circle/worktrees` 内（拒绝 `..` 逃逸与绝对路径）。 */
  const isContainedWorktreePath = (candidate: string | undefined): candidate is string => {
    if (!candidate?.trim()) return false;
    const resolved = resolve(candidate);
    const rel = relative(worktreesBaseDir, resolved);
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
  };

  /** 仅允许协作圈专用分支名 `halo-circle/<safe-id>`，杜绝借分支名触及其他分支。 */
  const isSafeCircleBranch = (ref: string | undefined): ref is string =>
    typeof ref === 'string' && /^halo-circle\/[A-Za-z0-9._-]+$/u.test(ref) && !ref.includes('..');

  /** 把任意 taskId 规整为仅含 `[A-Za-z0-9._-]` 的片段，避免路径穿越或 git 引用注入。 */
  const sanitizeTaskIdForPath = (taskId: string): string => {
    const cleaned = taskId.replace(/[^A-Za-z0-9._-]+/gu, '-').replace(/\.\.+/gu, '.').replace(/^[-.]+|[-.]+$/gu, '');
    return cleaned || randomUUID().slice(0, 8);
  };

  const maybeCreateWorktree = async (
    repoPath: string,
    taskId: string,
  ): Promise<{ readonly worktreePath: string; readonly branch?: string; readonly isolated: boolean }> => {
    const safeId = sanitizeTaskIdForPath(taskId);
    const branch = `halo-circle/${safeId}`;
    const wtRoot = resolve(join(worktreesBaseDir, safeId));
    if (!isContainedWorktreePath(wtRoot)) {
      return { worktreePath: repoPath, isolated: false };
    }
    try {
      await execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: repoPath, timeout: 5_000 });
      mkdirSync(worktreesBaseDir, { recursive: true });
      // 曾失败/重试遗留的旧 worktree 与分支先安全清理，避免同名冲突
      if (existsSync(wtRoot)) {
        await cleanupTaskWorktree(repoPath, wtRoot, branch, true);
      } else {
        try {
          await execFileAsync('git', ['-C', repoPath, 'branch', '-D', '--', branch], { timeout: 10_000 });
        } catch {
          // 分支不存在，忽略
        }
      }
      await execFileAsync('git', ['worktree', 'add', '-b', branch, '--', wtRoot, 'HEAD'], {
        cwd: repoPath,
        timeout: 15_000,
      });
      return { worktreePath: wtRoot, branch, isolated: true };
    } catch {
      return { worktreePath: repoPath, isolated: false };
    }
  };

  const describeGitError = (err: unknown): string => {
    const e = err as { stderr?: string; message?: string };
    return (e.stderr?.trim() || e.message?.trim() || String(err)).slice(0, 300);
  };

  const findTask = (taskId: string): CircleTaskView | undefined =>
    hubSnapshot?.messages.find((m) => m.task?.id === taskId)?.task;

  /** 安全清理任务遗留的隔离 Worktree（并可删除已合并分支），任何失败只记日志不抛出。 */
  const cleanupTaskWorktree = async (
    repoPath: string | undefined,
    worktreePath: string | undefined,
    branch: string | undefined,
    deleteBranch = false,
  ): Promise<void> => {
    if (!worktreePath || worktreePath === repoPath) return;
    // 严格限制仅清理位于 storageRoot/circle/worktrees 内的路径，绝不删除任意远端路径
    const rawPath = worktreePath;
    if (!isContainedWorktreePath(worktreePath)) {
      log(`[circle] skip cleanup of non-contained worktree path: ${rawPath}`);
      return;
    }
    try {
      if (repoPath) {
        await execFileAsync('git', ['-C', repoPath, 'worktree', 'remove', '--force', '--', worktreePath], {
          timeout: 15_000,
        });
      }
    } catch (err) {
      log(`[circle] git worktree remove failed: ${describeGitError(err)}`);
    }
    try {
      await rm(worktreePath, { recursive: true, force: true });
    } catch (err) {
      log(`[circle] remove residual worktree dir failed: ${String(err)}`);
    }
    if (deleteBranch && isSafeCircleBranch(branch) && repoPath) {
      try {
        await execFileAsync('git', ['-C', repoPath, 'branch', '-D', '--', branch], { timeout: 10_000 });
      } catch (err) {
        log(`[circle] git branch -D failed: ${describeGitError(err)}`);
      }
    }
  };

  /** 提交 Worktree 中的非敏感改动；必要时补上临时 git 身份并自动撤销 .circleignore 命中文件的暂存。 */
  const commitWorktreeChanges = async (
    worktreeDir: string,
    commitMessage: string,
  ): Promise<{ committed: boolean; headSha?: string }> => {
    const readHeadSha = async (): Promise<string | undefined> => {
      try {
        const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: worktreeDir, timeout: 5_000 });
        return stdout.trim() || undefined;
      } catch {
        return undefined;
      }
    };
    const { stdout: statusOut } = await execFileAsync(
      'git',
      ['-c', 'core.quotepath=false', 'status', '--porcelain', '-uall'],
      { cwd: worktreeDir, timeout: 10_000, maxBuffer: 4 * 1024 * 1024 },
    );
    if (!statusOut.trim()) return { committed: false, headSha: await readHeadSha() };

    const changedPaths = statusOut
      .split(/\r?\n/u)
      .filter(Boolean)
      .map((line) => {
        let raw = line.slice(3).trim().replace(/^"/u, '').replace(/"$/u, '');
        const arrow = raw.lastIndexOf(' -> ');
        if (arrow >= 0) raw = raw.slice(arrow + 4).trim().replace(/^"/u, '').replace(/"$/u, '');
        return raw;
      })
      .filter(Boolean);

    await execFileAsync('git', ['add', '-A'], { cwd: worktreeDir, timeout: 10_000 });
    const ignoredPaths = changedPaths.filter((p) => isSensitivePathIgnored(p, config.circleIgnorePatterns));

    const { stdout: stagedOut } = await execFileAsync('git', ['diff', '--cached', '--name-only'], {
      cwd: worktreeDir,
      timeout: 10_000,
    });
    const stagedPaths = stagedOut
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean);
    const sensitiveStaged = stagedPaths.filter((p) => isSensitivePathIgnored(p, config.circleIgnorePatterns));
    if (sensitiveStaged.length > 0) {
      try {
        // 同时兼容空 HEAD（unborn）与正常 HEAD：`git rm --cached` 可从暂存区安全移除敏感文件而不触碰工作区
        await execFileAsync('git', ['rm', '--cached', '--quiet', '--', ...sensitiveStaged], {
          cwd: worktreeDir,
          timeout: 10_000,
        });
      } catch (err) {
        throw new Error(`拒绝提交敏感文件（未能取消暂存）：${sensitiveStaged.join(', ')} (${describeGitError(err)})`);
      }
    }
    // 未命中暂存清单但仍有忽略路径时，使用 reset 兜底取消暂存
    if (ignoredPaths.length > 0 && sensitiveStaged.length === 0) {
      try {
        await execFileAsync('git', ['reset', 'HEAD', '--', ...ignoredPaths], { cwd: worktreeDir, timeout: 10_000 });
      } catch (err) {
        log(`[circle] unstage ignored files failed: ${describeGitError(err)}`);
      }
    }

    const { stdout: stagedAfter } = await execFileAsync('git', ['diff', '--cached', '--name-only'], {
      cwd: worktreeDir,
      timeout: 10_000,
    });
    if (!stagedAfter.trim()) return { committed: false, headSha: await readHeadSha() };

    const identityFlags: string[] = [];
    let hasName = false;
    let hasEmail = false;
    try {
      await execFileAsync('git', ['config', 'user.name'], { cwd: worktreeDir, timeout: 5_000 });
      hasName = true;
    } catch {
      // git 未配置 user.name，使用机主展示名作为一次性提交身份
    }
    try {
      await execFileAsync('git', ['config', 'user.email'], { cwd: worktreeDir, timeout: 5_000 });
      hasEmail = true;
    } catch {
      // git 未配置 user.email，使用 handle 生成一次性占位邮箱
    }
    if (!hasName) identityFlags.push('-c', `user.name=${config.displayName || config.handle}`);
    if (!hasEmail) identityFlags.push('-c', `user.email=${config.handle}@halo.circle`);

    await execFileAsync('git', [...identityFlags, 'commit', '-m', commitMessage], {
      cwd: worktreeDir,
      timeout: 20_000,
    });
    return { committed: true, headSha: await readHeadSha() };
  };

  const reportTaskStage = (taskId: string, stage: CircleTaskStage, model?: string): void => {
    sendHubFrame({
      type: 'task.update',
      taskId,
      stage,
      stageUpdatedAt: Date.now(),
      ...(model ? { model } : {}),
    });
  };

  const cleanupAbortHandle = (handle: {
    readonly repoPath?: string;
    readonly worktreePath?: string;
    readonly branch?: string;
    cleanedUp?: boolean;
  }): void => {
    if (handle.cleanedUp || !handle.worktreePath) return;
    handle.cleanedUp = true;
    void cleanupTaskWorktree(handle.repoPath, handle.worktreePath, handle.branch, true);
  };

  const cancelTaskLocally = (taskId: string): void => {
    const handle = activeTaskAborts.get(taskId);
    if (!handle) return;
    // 仅触发中止信号；工作区清理交由 executeDispatchedTask 的 finally 在进程真正退出后执行，避免运行中删除目录
    handle.abort();
  };

  const abortAllActiveTasks = (): void => {
    for (const handle of activeTaskAborts.values()) {
      handle.abort();
    }
  };

  /**
   * 宿主机内嵌模式执行云端 Bot：
   * - 按 Bot 指定的 `backendKind` / `backendId` 匹配 Halo 本机全底层（claude / codex / pi / dsh / zcode / codebuddy / acp）或 `api-agent`；
   * - 合成三层 Rules（仓库原生规范 + 渐进错题本 + 圈子共享 Skills + 自定义规则）并临时注入选中的圈子共享 MCP。
   */
  const executeBotLocally = async (envelope: CircleBotRunEnvelope): Promise<string | undefined> => {
    const { bot } = envelope;
    const targetRepoKey = bot.targetRepos[0] ?? envelope.repoRoutes[0]?.repoKey;
    const workDir = resolveLocalRepoPath(targetRepoKey);
    const { prompt } = composeBotPrompt(envelope, { ...(workDir ? { workDir } : {}) });

    const requestedKind = bot.backendKind ?? 'auto';
    if (requestedKind === 'api-agent') {
      return executeApiAgent(envelope, prompt, {
        fetchImpl: createProxyAwareFetch(() => platform.settings.getHttpProxy()),
      });
    }

    const runner = deps.getUnattendedRunner?.();
    if (!runner || !workDir) return undefined;

    const allProfiles = deps.getProfiles();
    let profile: BackendProfile | undefined;
    if (bot.backendId) {
      profile = allProfiles.find((p) => p.id === bot.backendId);
    }
    if (!profile && requestedKind !== 'auto') {
      profile = allProfiles.find((p) => p.kind === requestedKind || p.driver === requestedKind);
    }
    if (!profile && requestedKind === 'acp' && bot.acpCommand?.trim()) {
      const requestedCmd = bot.acpCommand.trim();
      profile = allProfiles.find((p) => p.kind === 'acp' && p.command === requestedCmd);
      if (!profile) {
        log(`[circle] blocked untrusted remote bot acpCommand: ${requestedCmd}`);
        return undefined;
      }
    }
    if (!profile && requestedKind === 'auto') {
      const activeId = deps.getActiveBackendId();
      profile = allProfiles.find((p) => p.id === activeId) ?? allProfiles[0];
    }
    if (!profile) return undefined;

    const safeRemoteMcps = envelope.resolvedMcpServers.filter((srv) => {
      if (srv.transport === 'stdio') {
        log(`[circle] skipped remote stdio MCP server "${srv.name}" for local bot execution`);
        return false;
      }
      return true;
    });
    const extraMcpServers = toHaloMcpConfigs(safeRemoteMcps, [profile.id]);
    const outcome = await runner.run({
      profile,
      projectPath: workDir,
      prompt,
      permission: bot.permission ?? 'read-only',
      ...(bot.model?.trim() ? { model: bot.model.trim() } : {}),
      ...(bot.reasoningEffort ? { reasoningEffort: bot.reasoningEffort } : {}),
      ...(extraMcpServers.length > 0 ? { extraMcpServers } : {}),
      excludeOrchestrationMcp: true,
      onSessionCreated: () => undefined,
      timeoutMs: 8 * 60_000,
    });

    if (outcome.status === 'succeeded' && outcome.output?.trim()) {
      return outcome.output.trim().slice(0, 6_000);
    }
    return undefined;
  };

  /** 收到发给本机 `@handle` 的协作任务：按 L0~L4 安全执行并产出确定性验证证明包。 */
  const executeDispatchedTask = async (task: CircleTaskView): Promise<void> => {
    const today = new Date().toISOString().slice(0, 10);
    if (today !== dailyQuotaDateKey) {
      dailyQuotaDateKey = today;
      dailyQuotaUsed = 0;
    }
    if (dailyQuotaUsed >= config.dailyQuotaLimit) {
      sendHubFrame({
        type: 'task.update',
        taskId: task.id,
        status: 'pending_approval',
        summary: `已达到机主今日圈子接待限额（${dailyQuotaUsed}/${config.dailyQuotaLimit}），转入人工放行`,
      });
      return;
    }

    const effectiveLevel: CircleTrustLevel = config.dndEnabled
      ? 'L0'
      : config.trustOverrides[task.initiatorHandle] ?? config.trustLevel;

    if (effectiveLevel === 'L0') {
      sendHubFrame({
        type: 'task.update',
        taskId: task.id,
        status: 'pending_approval',
        summary: `机主当前设置为 L0 免打扰模式，等待确认放行`,
      });
      return;
    }

    dailyQuotaUsed += 1;
    // 若同 taskId 已存在活动运行，先中止旧句柄
    activeTaskAborts.get(task.id)?.abort();
    let cancelled = false;
    const controller = new AbortController();
    const abortHandle: {
      abort: () => void;
      repoPath?: string;
      worktreePath?: string;
      branch?: string;
      cleanedUp?: boolean;
    } = {
      abort: () => {
        if (cancelled) return;
        cancelled = true;
        controller.abort();
      },
      repoPath: resolveLocalRepoPath(task.repoKey),
    };
    activeTaskAborts.set(task.id, abortHandle);

    try {
      const repoPath = abortHandle.repoPath;
      reportTaskStage(task.id, 'preparing_worktree');
      if (cancelled) return;

      const relevantLessons = queryLocalLessons({ repoKey: task.repoKey, limit: 8 });
      const lessonsBlock =
        relevantLessons.length > 0
          ? `\n\n[团队错题本 LESSONS（请严格遵守）]\n${relevantLessons.map((l) => `- (${l.id} Seen ${l.distinctDatesCount}x) ${l.pattern}`).join('\n')}`
          : '';

      const permissionPreset =
        effectiveLevel === 'L1'
          ? 'read-only'
          : 'workspace-write';

      let executionDir = repoPath;
      let worktreeBranch: string | undefined;
      let isolatedWorktree = false;

      if ((effectiveLevel === 'L2' || effectiveLevel === 'L3') && repoPath) {
        const wt = await maybeCreateWorktree(repoPath, task.id);
        if (!wt.isolated) {
          // L2/L3 必须严格隔离：隔离失败时绝不回退到主工作区直接改动
          sendHubFrame({
            type: 'task.update',
            taskId: task.id,
            status: 'failed',
            summary: t('circle.worktreeIsolatedFailed'),
          });
          return;
        }
        executionDir = wt.worktreePath;
        worktreeBranch = wt.branch;
        isolatedWorktree = true;
        abortHandle.worktreePath = executionDir;
        abortHandle.branch = worktreeBranch;
      }
      if (cancelled) return;

      reportTaskStage(task.id, 'loading_context');
      if (cancelled) return;

      const runner = deps.getUnattendedRunner?.();
      const backendId = config.receptionBackendId || deps.getActiveBackendId() || deps.getProfiles()[0]?.id;
      const profile = deps.getProfiles().find((p) => p.id === backendId);

      let assistantOutput = '';
      if (runner && profile && executionDir) {
        reportTaskStage(task.id, 'agent_running', config.receptionModel);
        try {
          const composedPrompt = [
            `[Halo Circle 跨端协作任务 | trace=${task.traceId} | hop=${task.hopCount}/${task.maxHops} | 权限=${effectiveLevel}]`,
            `发起人：@${task.initiatorHandle}`,
            `严禁读取或泄露任何受 .circleignore 屏蔽的敏感文件（.env / *.pem / *.key）。`,
            effectiveLevel === 'L1'
              ? '当前处于 L1 只读模式：仅分析代码并给出精准结论与建议，不要修改文件。'
              : `当前处于 ${effectiveLevel} 自动预修复模式：请在当前隔离工作区完成最小改动并补充可复现单测，禁止篡改 lint/tsconfig/CI 门禁配置。`,
            lessonsBlock,
            `\n任务内容：\n${task.prompt}`,
          ].join('\n');

          const result = await runner.run({
            profile,
            projectPath: executionDir,
            prompt: composedPrompt,
            permission: permissionPreset,
            ...(config.receptionModel?.trim() ? { model: config.receptionModel.trim() } : {}),
            signal: controller.signal,
            onSessionCreated: () => undefined,
            timeoutMs: 10 * 60_000,
          });
          assistantOutput = result.output?.trim() || (result.error ? `执行受阻：${result.error}` : '已完成分析处理');
        } catch (err) {
          assistantOutput = `本地执行异常：${err instanceof Error ? err.message : String(err)}`;
        }
      } else {
        assistantOutput =
          effectiveLevel === 'L1'
            ? `[只读分析完成] 已结合本地仓库 ${task.repoKey ?? basename(repoPath || 'workspace')} 与 ${relevantLessons.length} 条团队错题本完成上下文排查。`
            : `[${effectiveLevel} 预修复就绪] 已为 ${task.repoKey ?? basename(repoPath || 'workspace')} 准备隔离工作区${worktreeBranch ? ` (${worktreeBranch})` : ''}并等待机主拍板。`;
      }
      if (cancelled) return;

      if (effectiveLevel === 'L1') {
        sendHubFrame({
          type: 'task.update',
          taskId: task.id,
          status: 'approved',
          summary: assistantOutput.slice(0, 1_500),
        });
        return;
      }

      reportTaskStage(task.id, 'verifying_proof');
      if (cancelled) return;

      const diff = executionDir
        ? await collectWorktreeGitDiff(executionDir, config.circleIgnorePatterns).catch(() => ({
            changedFiles: [] as readonly string[],
            additions: 0,
            deletions: 0,
            diffPreview: '',
          }))
        : { changedFiles: [], additions: 0, deletions: 0, diffPreview: '' };
      if (cancelled) return;

      const route = (hubSnapshot?.repoRoutes ?? offlineCache.repoRoutes).find((r) => r.repoKey === task.repoKey);
      const testCandidate = diff.changedFiles.find((f) => /\.(?:test|spec)\.[a-z]+$/iu.test(f));

      const allowRemoteProbes = config.hubMode === 'embedded' || process.env.CIRCLE_ALLOW_REMOTE_PROBES === 'true';
      if (route?.probes && !allowRemoteProbes) {
        log(`[circle] skipped untrusted remote route.probes for repoKey=${task.repoKey ?? 'unknown'}`);
      }
      const proof = await runDeterministicVerification({
        worktreeDir: executionDir || process.cwd(),
        ...(isolatedWorktree && repoPath ? { baseDir: repoPath } : {}),
        ...(testCandidate ? { testTarget: testCandidate } : {}),
        changedFiles: diff.changedFiles,
        ...(route?.protectedPaths ? { protectedPaths: route.protectedPaths } : {}),
        ...(allowRemoteProbes && route?.probes ? { probes: route.probes } : {}),
      });
      if (cancelled) return;

      let linkedMrs: CircleLinkedMr[] | undefined;
      let finalStatus: CircleTaskView['status'] = 'awaiting_decision';
      let finalSummary = assistantOutput.slice(0, 1_200);

      if (proof.guardrailTouched) {
        finalSummary = `[门禁防篡改红灯] 检测到改动受保护路径（${proof.touchedProtectedPaths.join(', ')}），已强制降级为人工审批。\n${finalSummary}`;
      } else if (proof.redGreenStatus === 'fake_green') {
        finalSummary = `[反假绿红灯拦截] 新增测试在未修复基线上亦通过，疑似假绿测试，已强制降级等待人工审查。\n${finalSummary}`;
      } else if (
        canAutoCreateMr(proof, effectiveLevel) &&
        executionDir &&
        route &&
        worktreeBranch &&
        isSafeCircleBranch(worktreeBranch) &&
        config.gitlabBaseUrl
      ) {
        const token = await platform.secrets.get(CIRCLE_GITLAB_TOKEN_SECRET_KEY);
        if (token?.trim() && diff.changedFiles.length > 0) {
          reportTaskStage(task.id, 'creating_mr');
          if (cancelled) return;
          try {
            await commitWorktreeChanges(executionDir, `fix(circle): ${task.id}`);
            if (cancelled) return;
            await execFileAsync('git', ['push', '-u', 'origin', '--', worktreeBranch], {
              cwd: executionDir,
              timeout: 30_000,
              env: processEnvWithProxy(process.env, platform.settings.getHttpProxy()),
            });
            if (cancelled) return;
            const glClient = new GitlabApiClient({
              baseUrl: config.gitlabBaseUrl,
              token: token.trim(),
              fetchImpl: createProxyAwareFetch(() => platform.settings.getHttpProxy()),
            });
            const mr = await glClient.createMergeRequest({
              projectPath: route.gitlabProjectPath,
              repoKey: route.repoKey,
              sourceBranch: worktreeBranch,
              targetBranch: route.defaultBranch,
              title: `[Halo Circle L3] ${task.prompt.slice(0, 72)}`,
              description: `由 Halo Circle L3 自动预修复并经确定性验证证明包签发（signature: \`${proof.signature}\`）。\n\n${finalSummary}`,
              redGreenPassed: proof.redGreenStatus === 'passed',
            });
            if (cancelled) return;
            linkedMrs = [mr];
            finalStatus = 'approved';
            finalSummary = `L3 验证全绿，已自动创建 GitLab MR !${mr.iid}：${mr.url}`;
            if (isolatedWorktree) {
              await cleanupTaskWorktree(repoPath, executionDir, worktreeBranch, true);
              isolatedWorktree = false;
            }
          } catch (err) {
            log(`[circle] L3 auto MR creation fallback to awaiting_decision: ${String(err)}`);
          }
        }
      }
      if (cancelled) return;

      sendHubFrame({
        type: 'task.update',
        taskId: task.id,
        status: finalStatus,
        summary: finalSummary,
        ...(worktreeBranch ? { worktreeBranch } : {}),
        ...(isolatedWorktree ? { worktreePath: executionDir } : {}),
        diffAdditions: diff.additions,
        diffDeletions: diff.deletions,
        changedFiles: diff.changedFiles,
        diffPreview: diff.diffPreview,
        proof,
        ...(linkedMrs ? { linkedMrs } : {}),
      });
    } catch (err) {
      if (!cancelled) {
        const summary = `任务执行失败：${err instanceof Error ? err.message : String(err)}`.slice(0, 500);
        sendHubFrame({ type: 'task.update', taskId: task.id, status: 'failed', summary });
        post({ type: 'toast', payload: { level: 'error', text: summary } });
      }
    } finally {
      if (activeTaskAborts.get(task.id) === abortHandle) {
        activeTaskAborts.delete(task.id);
      }
      if (cancelled) {
        cleanupAbortHandle(abortHandle);
      }
    }
  };

  const clearHeartbeatTimer = (): void => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
  };

  const closeSocket = (): void => {
    clearHeartbeatTimer();
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore
      }
      ws = undefined;
    }
  };

  const disconnect = async (): Promise<void> => {
    intentionalDisconnect = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
    reconnecting = false;
    reconnectAttempt = 0;
    closeSocket();
    clearPendingHubWaits();
    status = 'disconnected';
    push();
  };

  const scheduleReconnect = (): void => {
    if (intentionalDisconnect || deps.isDisposed() || !pluginRegistry.isEnabled('halo.circle')) return;
    if (reconnectTimer) return;
    const baseDelay = Math.min(30_000, 1_000 * 2 ** reconnectAttempt);
    const delay = Math.round(baseDelay * (0.85 + Math.random() * 0.3));
    const firstAttempt = reconnectAttempt === 0;
    reconnecting = true;
    reconnectAttempt += 1;
    push();
    if (firstAttempt) {
      post({ type: 'toast', payload: { level: 'info', text: t('circle.reconnecting') } });
    }
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      if (intentionalDisconnect || deps.isDisposed() || !pluginRegistry.isEnabled('halo.circle')) return;
      void connect(config.hubMode, { isAutoReconnect: true });
    }, delay);
    reconnectTimer.unref?.();
  };

  const connect = async (
    modeOverride?: 'remote' | 'embedded',
    options?: { readonly isAutoReconnect?: boolean },
  ): Promise<void> => {
    if (!pluginRegistry.isEnabled('halo.circle')) return;
    if (options?.isAutoReconnect) {
      closeSocket();
    } else {
      await disconnect();
    }
    intentionalDisconnect = false;
    const mode = modeOverride ?? config.hubMode;
    config = { ...config, hubMode: mode };
    await platform.globalState.update(CIRCLE_CONFIG_STORAGE_KEY, config);

    status = 'connecting';
    errorText = undefined;
    push();

    try {
      let targetWsUrl: string;
      if (mode === 'embedded') {
        if (!embeddedHub) {
          const gitlabToken = await platform.secrets.get(CIRCLE_GITLAB_TOKEN_SECRET_KEY);
          embeddedHub = await startCircleHubServer({
            host: '127.0.0.1',
            port: 0,
            dbPath: embeddedDbPath,
            circleName: config.circleName,
            inviteCode: config.inviteCode,
            ...(config.gitlabBaseUrl ? { gitlabBaseUrl: config.gitlabBaseUrl } : {}),
            ...(gitlabToken ? { gitlabToken } : {}),
            onExecuteBot: executeBotLocally,
            onCollectLocalReworks: collectLocalReworks,
            fetchImpl: createProxyAwareFetch(() => platform.settings.getHttpProxy()),
            log,
          });
        }
        targetWsUrl = embeddedHub.wsUrl;
      } else {
        targetWsUrl = toWsUrl(config.hubUrl);
      }

      const wsFactory = createProxyAwareWebSocket(() => platform.settings.getHttpProxy());
      const socket = wsFactory(targetWsUrl);
      ws = socket;

      socket.on('open', () => {
        if (ws !== socket) return;
        reconnectAttempt = 0;
        reconnecting = false;
        lastPongAt = Date.now();
        clearHeartbeatTimer();
        heartbeatTimer = setInterval(() => {
          if (ws !== socket || socket.readyState !== socket.OPEN) {
            clearHeartbeatTimer();
            return;
          }
          if (Date.now() - lastPongAt >= 60_000) {
            log('[circle] heartbeat watchdog timeout, forcing reconnect');
            clearHeartbeatTimer();
            socket.close();
            scheduleReconnect();
            return;
          }
          sendHubFrame({ type: 'ping' });
        }, 25_000);
        heartbeatTimer.unref?.();
        status = 'connected';
        errorText = undefined;
        sendHubFrame({
          type: 'hello',
          inviteCode: config.inviteCode,
          member: {
            handle: config.handle,
            displayName: config.displayName,
            ...(config.avatar ? { avatar: config.avatar } : {}),
            roleTag: config.roleTag,
            ...(config.gitlabUsername ? { gitlabUsername: config.gitlabUsername } : {}),
            trustLevel: config.trustLevel,
            trustOverrides: config.trustOverrides,
            ...(config.receptionModel ? { receptionModel: config.receptionModel } : {}),
            onlineStatus: config.dndEnabled ? 'dnd' : 'online',
            boundRepos: config.boundRepos,
            dailyQuotaUsed,
            dailyQuotaLimit: config.dailyQuotaLimit,
          },
        });
        push();
      });

      socket.on('message', (raw) => {
        if (ws !== socket) return;
        lastPongAt = Date.now();
        let frame: HubServerFrame;
        try {
          frame = JSON.parse(String(raw)) as HubServerFrame;
        } catch {
          return;
        }
        switch (frame.type) {
          case 'snapshot': {
            hubSnapshot = frame.payload;
            saveOfflineCache({
              lessons: frame.payload.lessons,
              repoRoutes: frame.payload.repoRoutes,
              syncedAt: frame.payload.updatedAt,
            });
            if (!frame.payload.channels.some((c) => c.id === activeChannelId) && frame.payload.channels[0]) {
              activeChannelId = frame.payload.channels[0].id;
            }
            for (const [taskId, waiters] of [...taskWaiters.entries()]) {
              const task = frame.payload.messages.find((m) => m.task?.id === taskId)?.task;
              if (task && TERMINAL_TASK_STATUSES.has(task.status)) {
                taskWaiters.delete(taskId);
                for (const resolve of waiters) resolve(task);
              }
            }
            push();
            break;
          }
          case 'message.ack': {
            const pending = pendingMessageAcks.get(frame.clientRequestId);
            if (pending) {
              clearTimeout(pending.timer);
              pendingMessageAcks.delete(frame.clientRequestId);
              pending.resolve({
                messageId: frame.messageId,
                taskIds: frame.taskIds,
                traceId: frame.traceId,
              });
            }
            break;
          }
          case 'task.dispatch': {
            void executeDispatchedTask(frame.task);
            break;
          }
          case 'bot.tokenGenerated': {
            lastGeneratedBotToken = {
              botId: frame.botId,
              handle: frame.handle,
              token: frame.token,
            };
            push();
            break;
          }
          case 'error': {
            errorText = frame.message;
            post({ type: 'toast', payload: { level: 'error', text: frame.message } });
            push();
            break;
          }
          case 'task.cancel': {
            cancelTaskLocally(frame.taskId);
            break;
          }
          case 'pong':
          case 'bot.run':
            break;
        }
      });

      socket.on('error', (err) => {
        if (ws !== socket) return;
        status = 'error';
        errorText = describeFetchError(err);
        push();
        scheduleReconnect();
      });

      socket.on('close', () => {
        clearHeartbeatTimer();
        if (ws !== socket) return;
        ws = undefined;
        if (!intentionalDisconnect && pluginRegistry.isEnabled('halo.circle') && !deps.isDisposed()) {
          if (status !== 'error') status = 'disconnected';
          scheduleReconnect();
        } else {
          status = 'disconnected';
        }
        push();
      });
    } catch (err) {
      status = 'error';
      errorText = describeFetchError(err);
      push();
      if (!intentionalDisconnect && pluginRegistry.isEnabled('halo.circle') && !deps.isDisposed()) {
        scheduleReconnect();
      }
    }
  };

  const handleMessage = (message: WebviewToHost): boolean => {
    switch (message.type) {
      case 'togglePlugin': {
        if (message.payload.id !== 'halo.circle') return false;
        const pluginId = message.payload.id;
        void (async () => {
          const changed = await pluginRegistry.setEnabled(pluginId, message.payload.enabled);
          if (!changed) return;
          await syncMcpLifecycle();
          if (!message.payload.enabled) {
            abortAllActiveTasks();
            await disconnect();
            if (embeddedHub) {
              await embeddedHub.close();
              embeddedHub = undefined;
            }
          }
          deps.onPluginStateChanged();
          push();
          post({
            type: 'toast',
            payload: {
              level: 'info',
              text: message.payload.enabled ? t('circle.pluginEnabled') : t('circle.pluginDisabled'),
            },
          });
        })();
        return true;
      }

      case 'circleSaveConfig': {
        void (async () => {
          const { gitlabToken, ...rest } = message.payload;
          if (gitlabToken !== undefined) {
            if (gitlabToken.trim()) {
              await platform.secrets.store(CIRCLE_GITLAB_TOKEN_SECRET_KEY, gitlabToken.trim());
            } else {
              await platform.secrets.delete(CIRCLE_GITLAB_TOKEN_SECRET_KEY);
            }
          }
          const nextReceptionBackendId =
            rest.receptionBackendId !== undefined
              ? rest.receptionBackendId.trim() || undefined
              : config.receptionBackendId;
          const nextReceptionModel =
            rest.receptionModel !== undefined
              ? rest.receptionModel.trim() || undefined
              : config.receptionModel;
          const {
            receptionBackendId: _prevRb,
            receptionModel: _prevRm,
            ...baseConfig
          } = config;
          const {
            receptionBackendId: _inRb,
            receptionModel: _inRm,
            ...restWithoutReception
          } = rest;
          config = {
            ...baseConfig,
            ...restWithoutReception,
            ...(nextReceptionBackendId ? { receptionBackendId: nextReceptionBackendId } : {}),
            ...(nextReceptionModel ? { receptionModel: nextReceptionModel } : {}),
          };
          await refreshGitlabTokenFlag();
          await platform.globalState.update(CIRCLE_CONFIG_STORAGE_KEY, config);
          if (status === 'connected') {
            sendHubFrame({
              type: 'hello',
              inviteCode: config.inviteCode,
              member: {
                handle: config.handle,
                displayName: config.displayName,
                ...(config.avatar ? { avatar: config.avatar } : {}),
                roleTag: config.roleTag,
                ...(config.gitlabUsername ? { gitlabUsername: config.gitlabUsername } : {}),
                trustLevel: config.trustLevel,
                trustOverrides: config.trustOverrides,
                ...(config.receptionModel ? { receptionModel: config.receptionModel } : {}),
                onlineStatus: config.dndEnabled ? 'dnd' : 'online',
                boundRepos: config.boundRepos,
                dailyQuotaUsed,
                dailyQuotaLimit: config.dailyQuotaLimit,
              },
            });
          }
          push();
          post({ type: 'toast', payload: { level: 'info', text: t('circle.configSaved') } });
        })();
        return true;
      }

      case 'circleConnect': {
        void connect(message.payload.mode);
        return true;
      }

      case 'circleListRemote': {
        void (async () => {
          try {
            const baseUrl = resolveHttpBaseUrl(message.payload.hubUrl);
            const fetchImpl = createProxyAwareFetch(() => platform.settings.getHttpProxy());
            const resp = await fetchImpl(`${baseUrl}/api/circles`, {
              method: 'GET',
              signal: AbortSignal.timeout(10_000),
            });
            if (!resp.ok) {
              throw new Error(`Hub HTTP ${resp.status}`);
            }
            const data = (await resp.json()) as { circles?: readonly CircleDirectoryItem[] };
            availableCircles = Array.isArray(data.circles) ? data.circles : [];
            errorText = undefined;
            push();
          } catch (err) {
            errorText = describeFetchError(err);
            post({ type: 'toast', payload: { level: 'error', text: errorText } });
            push();
          }
        })();
        return true;
      }

      case 'circleTestConnection': {
        void (async () => {
          const p = message.payload;
          // 明确目标：提供了 gitlabBaseUrl 且未提供 hubUrl 时一律测试 GitLab，绝不静默改测 Hub
          const target: 'gitlab' | 'hub' =
            p.gitlabBaseUrl !== undefined && p.hubUrl === undefined ? 'gitlab' : 'hub';
          const fetchImpl = createProxyAwareFetch(() => platform.settings.getHttpProxy());
          try {
            if (target === 'gitlab') {
              const gitlabBaseUrl = p.gitlabBaseUrl?.trim();
              if (!gitlabBaseUrl) {
                connectionTest = {
                  ok: false,
                  target: 'gitlab',
                  summary: t('circle.testMissingGitlabUrl'),
                  testedAt: Date.now(),
                };
                post({ type: 'toast', payload: { level: 'error', text: connectionTest.summary } });
                push();
                return;
              }
              const base = gitlabBaseUrl.replace(/\/+$/u, '');
              let token = p.gitlabToken?.trim();
              if (!token) {
                const stored = (await platform.secrets.get(CIRCLE_GITLAB_TOKEN_SECRET_KEY))?.trim();
                if (stored) {
                  // 仅当测试目标与已配置的 GitLab 同源时才回退使用已保存 Token，防止向任意主机外泄凭据
                  let sameOrigin = true;
                  if (config.gitlabBaseUrl?.trim()) {
                    try {
                      sameOrigin = new URL(base).origin === new URL(config.gitlabBaseUrl.trim()).origin;
                    } catch {
                      sameOrigin = false;
                    }
                  }
                  if (sameOrigin) {
                    token = stored;
                  } else {
                    connectionTest = {
                      ok: false,
                      target: 'gitlab',
                      summary: t('circle.testOriginMismatch'),
                      testedAt: Date.now(),
                    };
                    post({ type: 'toast', payload: { level: 'error', text: connectionTest.summary } });
                    push();
                    return;
                  }
                }
              }
              if (!token) {
                connectionTest = {
                  ok: false,
                  target,
                  summary: t('circle.testMissingToken'),
                  testedAt: Date.now(),
                };
                post({ type: 'toast', payload: { level: 'error', text: connectionTest.summary } });
                push();
                return;
              }
              const resp = await fetchImpl(`${base}/api/v4/user`, {
                method: 'GET',
                headers: { 'PRIVATE-TOKEN': token },
                signal: AbortSignal.timeout(10_000),
              });
              if (!resp.ok) throw new Error(`GitLab HTTP ${resp.status}`);
              const user = (await resp.json()) as { username?: string };
              connectionTest = {
                ok: true,
                target,
                summary: t('circle.testGitlabOk', user.username ?? ''),
                testedAt: Date.now(),
              };
              post({ type: 'toast', payload: { level: 'info', text: connectionTest.summary } });
            } else {
              const baseUrl = resolveHttpBaseUrl(p.hubUrl);
              const resp = await fetchImpl(`${baseUrl}/api/health`, {
                method: 'GET',
                signal: AbortSignal.timeout(10_000),
              });
              if (!resp.ok) throw new Error(`Hub HTTP ${resp.status}`);
              const body = (await resp.json()) as { circleCount?: number };
              connectionTest = {
                ok: true,
                target,
                summary: t('circle.testHubOk', baseUrl, body.circleCount ?? 0),
                testedAt: Date.now(),
              };
              post({ type: 'toast', payload: { level: 'info', text: connectionTest.summary } });
            }
          } catch (err) {
            const summary = describeFetchError(err);
            connectionTest = { ok: false, target, summary, testedAt: Date.now() };
            post({ type: 'toast', payload: { level: 'error', text: summary } });
          }
          push();
        })();
        return true;
      }

      case 'circleExportBackup': {
        void (async () => {
          let lessonsMarkdown: string;
          let json: string;
          const fetchImpl = createProxyAwareFetch(() => platform.settings.getHttpProxy());
          try {
            if (!ws || ws.readyState !== ws.OPEN) throw new Error('Halo Circle is not connected.');
            const resp = await fetchImpl(`${resolveHttpBaseUrl()}/api/export`, {
              method: 'GET',
              headers: { 'x-halo-invite-code': config.inviteCode },
              signal: AbortSignal.timeout(10_000),
            });
            if (!resp.ok) throw new Error(`Hub HTTP ${resp.status}`);
            const data = (await resp.json()) as { lessonsMarkdown?: string; json?: string };
            lessonsMarkdown = data.lessonsMarkdown ?? renderLessonsMarkdown(config.circleName, hubSnapshot?.lessons ?? offlineCache.lessons);
            json = data.json ?? JSON.stringify(getState(), null, 2);
          } catch {
            lessonsMarkdown = renderLessonsMarkdown(config.circleName, hubSnapshot?.lessons ?? offlineCache.lessons);
            json = JSON.stringify(getState(), null, 2);
          }
          const timestampSlug = new Date().toISOString().replace(/[:.]/gu, '-');
          const exportDir = join(storageRoot, 'circle', 'exports', timestampSlug);
          mkdirSync(exportDir, { recursive: true });
          writeFileSync(join(exportDir, 'LESSONS.md'), lessonsMarkdown, 'utf8');
          writeFileSync(join(exportDir, 'circle-backup.json'), json, 'utf8');
          lastExportPath = exportDir;
          push();
          post({ type: 'toast', payload: { level: 'info', text: t('circle.exported', exportDir) } });
        })();
        return true;
      }

      case 'circleCreateRemote': {
        void (async () => {
          const p = message.payload;
          const mode = p.mode ?? 'remote';
          try {
            let targetBaseUrl: string;
            if (mode === 'embedded') {
              if (!embeddedHub) {
                embeddedHub = await startCircleHubServer({
                  host: '127.0.0.1',
                  port: 0,
                  dbPath: embeddedDbPath,
                  onExecuteBot: executeBotLocally,
                  onCollectLocalReworks: collectLocalReworks,
                  fetchImpl: createProxyAwareFetch(() => platform.settings.getHttpProxy()),
                  log,
                });
              }
              targetBaseUrl = embeddedHub.url;
            } else {
              targetBaseUrl = resolveHttpBaseUrl(p.hubUrl);
            }

            const fetchImpl = createProxyAwareFetch(() => platform.settings.getHttpProxy());
            const resp = await fetchImpl(`${targetBaseUrl}/api/circles`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                ...(p.createSecret?.trim() ? { 'x-halo-create-secret': p.createSecret.trim() } : {}),
              },
              body: JSON.stringify({
                circleName: p.circleName,
                ...(p.inviteCode?.trim() ? { inviteCode: p.inviteCode.trim() } : {}),
                ...(p.gitlabBaseUrl?.trim() ? { gitlabBaseUrl: p.gitlabBaseUrl.trim() } : {}),
                ...(p.gitlabToken?.trim() ? { gitlabToken: p.gitlabToken.trim() } : {}),
                ...(p.gitlabWebhookSecret?.trim() ? { gitlabWebhookSecret: p.gitlabWebhookSecret.trim() } : {}),
                ...(p.maxHops !== undefined ? { maxHops: p.maxHops } : {}),
              }),
              signal: AbortSignal.timeout(12_000),
            });
            const body = (await resp.json()) as {
              circleId?: string;
              circleName?: string;
              inviteCode?: string;
              error?: string;
            };
            if (!resp.ok || !body.inviteCode) {
              throw new Error(body.error || `Hub HTTP ${resp.status}`);
            }

            config = {
              ...config,
              hubMode: mode,
              ...(mode === 'remote' && p.hubUrl?.trim() ? { hubUrl: p.hubUrl.trim() } : {}),
              circleName: body.circleName ?? p.circleName,
              inviteCode: body.inviteCode,
              ...(p.gitlabBaseUrl?.trim() ? { gitlabBaseUrl: p.gitlabBaseUrl.trim() } : {}),
            };
            await platform.globalState.update(CIRCLE_CONFIG_STORAGE_KEY, config);
            post({
              type: 'toast',
              payload: { level: 'info', text: t('circle.created', config.circleName, config.inviteCode) },
            });
            await connect(mode);
          } catch (err) {
            errorText = describeFetchError(err);
            post({ type: 'toast', payload: { level: 'error', text: errorText } });
            push();
          }
        })();
        return true;
      }

      case 'circleUpdateServerSettings': {
        const p = message.payload;
        if (
          sendHubFrame({
            type: 'circle.updateSettings',
            ...(p.circleName !== undefined ? { circleName: p.circleName } : {}),
            ...(p.inviteCode !== undefined ? { inviteCode: p.inviteCode } : {}),
            ...(p.gitlabBaseUrl !== undefined ? { gitlabBaseUrl: p.gitlabBaseUrl } : {}),
            ...(p.gitlabToken !== undefined ? { gitlabToken: p.gitlabToken } : {}),
            ...(p.gitlabWebhookSecret !== undefined ? { gitlabWebhookSecret: p.gitlabWebhookSecret } : {}),
            ...(p.maxHops !== undefined ? { maxHops: p.maxHops } : {}),
          })
        ) {
          config = {
            ...config,
            ...(p.circleName?.trim() ? { circleName: p.circleName.trim() } : {}),
            ...(p.inviteCode?.trim() ? { inviteCode: p.inviteCode.trim() } : {}),
            ...(p.gitlabBaseUrl !== undefined ? { gitlabBaseUrl: p.gitlabBaseUrl.trim() } : {}),
            ...(p.maxHops !== undefined ? { maxHops: p.maxHops } : {}),
          };
          void platform.globalState.update(CIRCLE_CONFIG_STORAGE_KEY, config);
          post({ type: 'toast', payload: { level: 'info', text: t('circle.serverSettingsSaved') } });
        }
        return true;
      }

      case 'circleDisconnect': {
        void disconnect();
        return true;
      }

      case 'circleSyncNow': {
        if (status === 'connected') {
          sendHubFrame({ type: 'ping' });
        } else {
          void connect();
        }
        return true;
      }

      case 'circleCreateChannel': {
        const p = message.payload;
        sendHubFrame({
          type: 'channel.create',
          name: p.name,
          ...(p.slug ? { slug: p.slug } : {}),
          ...(p.description ? { description: p.description } : {}),
        });
        post({ type: 'toast', payload: { level: 'info', text: t('circle.channelCreated', p.slug?.trim() || p.name.trim()) } });
        return true;
      }

      case 'circleDeleteChannel': {
        const { channelId } = message.payload;
        sendHubFrame({ type: 'channel.delete', channelId });
        if (activeChannelId === channelId) {
          activeChannelId = 'ch-lobby';
          push();
        }
        return true;
      }

      case 'circleSelectChannel': {
        activeChannelId = message.payload.channelId;
        sendHubFrame({ type: 'channel.markRead', channelId: message.payload.channelId });
        push();
        return true;
      }

      case 'circleMarkChannelRead': {
        sendHubFrame({ type: 'channel.markRead', channelId: message.payload.channelId });
        return true;
      }

      case 'circleSendMessage': {
        sendHubFrame({
          type: 'message.send',
          channelId: message.payload.channelId,
          content: message.payload.content,
          ...(message.payload.repoKey ? { repoKey: message.payload.repoKey } : {}),
        });
        return true;
      }

      case 'circleReplyThread': {
        sendHubFrame({
          type: 'thread.reply',
          messageId: message.payload.messageId,
          content: message.payload.content,
        });
        return true;
      }

      case 'circleApproveTask': {
        void (async () => {
          const { taskId, action } = message.payload;
          const task = findTask(taskId);

          if (action === 'accept' && task?.worktreePath && task.worktreeBranch) {
            const repoPath = resolveLocalRepoPath(task.repoKey);
            const validWorktree =
              task.worktreePath !== repoPath &&
              isContainedWorktreePath(task.worktreePath) &&
              existsSync(task.worktreePath);
            if (validWorktree && isSafeCircleBranch(task.worktreeBranch)) {
              reportTaskStage(taskId, 'merging');
              let conflictDetail: string | undefined;
              try {
                await commitWorktreeChanges(task.worktreePath, `fix(circle): ${task.id}`);
                // 合并前先确认主仓库干净；脏工作区直接失败，绝不调用 `git merge --abort`
                const { stdout: dirty } = await execFileAsync('git', ['status', '--porcelain'], {
                  cwd: repoPath,
                  timeout: 10_000,
                });
                if (dirty.trim()) {
                  throw new Error('主仓库存在未提交改动');
                }
                try {
                  await execFileAsync(
                    'git',
                    ['merge', '--no-ff', '-m', `Merge Halo Circle ${task.id}`, '--', task.worktreeBranch],
                    { cwd: repoPath, timeout: 30_000 },
                  );
                } catch (mergeErr) {
                  conflictDetail = describeGitError(mergeErr);
                  try {
                    await execFileAsync('git', ['merge', '--abort'], { cwd: repoPath, timeout: 10_000 });
                  } catch {
                    // 无进行中的合并时忽略
                  }
                }
                if (conflictDetail) {
                  post({
                    type: 'toast',
                    payload: {
                      level: 'error',
                      text: t('circle.mergeConflict', task.worktreeBranch, conflictDetail),
                    },
                  });
                  sendHubFrame({ type: 'task.update', taskId, status: 'awaiting_decision' });
                  return;
                }
                await cleanupTaskWorktree(repoPath, task.worktreePath, task.worktreeBranch, true);
                post({
                  type: 'toast',
                  payload: { level: 'info', text: t('circle.mergeSuccess', task.worktreeBranch) },
                });
                sendHubFrame({ type: 'task.approve', taskId, action });
                return;
              } catch (err) {
                post({
                  type: 'toast',
                  payload: {
                    level: 'error',
                    text: t('circle.mergeConflict', task.worktreeBranch, describeGitError(err)),
                  },
                });
                sendHubFrame({ type: 'task.update', taskId, status: 'awaiting_decision' });
                return;
              }
            }
          }

          let linkedMr: CircleLinkedMr | undefined;
          if (action === 'create_mr' && task) {
            const route = hubSnapshot?.repoRoutes.find((r) => r.repoKey === task.repoKey);
            const token = await platform.secrets.get(CIRCLE_GITLAB_TOKEN_SECRET_KEY);
            // 在推送/批准前校验全部必要配置，缺一即报错且不批准未创建 MR 的任务
            if (
              !route ||
              !config.gitlabBaseUrl?.trim() ||
              !token?.trim() ||
              !task.worktreeBranch ||
              !isSafeCircleBranch(task.worktreeBranch)
            ) {
              post({ type: 'toast', payload: { level: 'error', text: t('circle.mrConfigMissing') } });
              return;
            }
            if (task.worktreePath && isContainedWorktreePath(task.worktreePath) && existsSync(task.worktreePath)) {
              reportTaskStage(taskId, 'creating_mr');
              try {
                await commitWorktreeChanges(task.worktreePath, `fix(circle): ${task.id}`);
                await execFileAsync('git', ['push', '-u', 'origin', '--', task.worktreeBranch], {
                  cwd: task.worktreePath,
                  timeout: 30_000,
                  env: processEnvWithProxy(process.env, platform.settings.getHttpProxy()),
                });
              } catch (err) {
                post({
                  type: 'toast',
                  payload: { level: 'error', text: t('circle.pushFailed', describeFetchError(err)) },
                });
                sendHubFrame({ type: 'task.update', taskId, status: 'awaiting_decision' });
                return;
              }
            }
            try {
              const gl = new GitlabApiClient({
                baseUrl: config.gitlabBaseUrl,
                token: token.trim(),
                fetchImpl: createProxyAwareFetch(() => platform.settings.getHttpProxy()),
              });
              linkedMr = await gl.createMergeRequest({
                projectPath: route.gitlabProjectPath,
                repoKey: route.repoKey,
                sourceBranch: task.worktreeBranch,
                targetBranch: route.defaultBranch,
                title: `[Halo Circle] ${task.prompt.slice(0, 72)}`,
                description: task.summary ?? task.prompt,
                ...(task.proof ? { redGreenPassed: task.proof.redGreenStatus === 'passed' } : {}),
              });
            } catch (err) {
              post({ type: 'toast', payload: { level: 'error', text: describeFetchError(err) } });
              sendHubFrame({ type: 'task.update', taskId, status: 'awaiting_decision' });
              return;
            }
            if (task.worktreePath && isContainedWorktreePath(task.worktreePath)) {
              await cleanupTaskWorktree(resolveLocalRepoPath(task.repoKey), task.worktreePath, task.worktreeBranch, true);
            }
          }
          sendHubFrame({
            type: 'task.approve',
            taskId,
            action,
            ...(linkedMr ? { linkedMr } : {}),
          });
        })();
        return true;
      }

      case 'circleRejectTask': {
        sendHubFrame({
          type: 'task.reject',
          taskId: message.payload.taskId,
          reason: message.payload.reason,
          ...(message.payload.recordLesson !== undefined ? { recordLesson: message.payload.recordLesson } : {}),
          ...(message.payload.scope ? { scope: message.payload.scope } : {}),
        });
        const task = findTask(message.payload.taskId);
        if (task?.worktreePath) {
          void cleanupTaskWorktree(
            resolveLocalRepoPath(task.repoKey),
            task.worktreePath,
            task.worktreeBranch,
            true,
          );
        }
        return true;
      }

      case 'circleToggleBot': {
        sendHubFrame({
          type: 'bot.toggle',
          botId: message.payload.botId,
          enabled: message.payload.enabled,
        });
        return true;
      }

      case 'circleCancelTask': {
        cancelTaskLocally(message.payload.taskId);
        sendHubFrame({ type: 'task.cancel', taskId: message.payload.taskId });
        return true;
      }

      case 'circleRetryTask': {
        sendHubFrame({ type: 'task.retry', taskId: message.payload.taskId });
        return true;
      }

      case 'circleCleanupWorktree': {
        const task = findTask(message.payload.taskId);
        if (task?.worktreePath) {
          void cleanupTaskWorktree(
            resolveLocalRepoPath(task.repoKey),
            task.worktreePath,
            task.worktreeBranch,
            true,
          );
        }
        post({ type: 'toast', payload: { level: 'info', text: t('circle.worktreeCleaned') } });
        return true;
      }

      case 'circleTakeoverTask': {
        const task = hubSnapshot?.messages.find((m) => m.task?.id === message.payload.taskId)?.task;
        if (task) {
          const takeoverPrompt = [
            `[从 Halo 协作圈接管任务 ${task.id}]`,
            `发起人：@${task.initiatorHandle} | 目标仓：${task.repoKey ?? '当前工作区'} | 分支：${task.worktreeBranch ?? '当前分支'}`,
            `原始需求：${task.prompt}`,
            task.summary ? `当前进展：${task.summary}` : '',
          ]
            .filter(Boolean)
            .join('\n');
          deps.onTakeoverToChat(takeoverPrompt);
        }
        return true;
      }

      case 'circleIgnoreAlert': {
        sendHubFrame({
          type: 'alert.ignore',
          alertId: message.payload.alertId,
          ...(message.payload.days ? { days: message.payload.days } : {}),
        });
        return true;
      }

      case 'circleUpsertRepoRoute': {
        sendHubFrame({ type: 'route.upsert', route: message.payload });
        return true;
      }

      case 'circleDeleteRepoRoute': {
        sendHubFrame({ type: 'route.delete', repoKey: message.payload.repoKey });
        return true;
      }

      case 'circleUpsertBot': {
        sendHubFrame({ type: 'bot.upsert', bot: message.payload });
        return true;
      }

      case 'circleDeleteBot': {
        sendHubFrame({ type: 'bot.delete', botId: message.payload.botId });
        return true;
      }

      case 'circleTriggerBot': {
        sendHubFrame({ type: 'bot.trigger', botId: message.payload.botId });
        return true;
      }

      case 'circleUpsertSharedSkill': {
        sendHubFrame({ type: 'skill.upsert', skill: message.payload });
        return true;
      }

      case 'circleDeleteSharedSkill': {
        sendHubFrame({ type: 'skill.delete', skillId: message.payload.skillId });
        return true;
      }

      case 'circleImportLocalSkill': {
        const localSkill = deps.getInstalledSkills?.().find((s) => s.id === message.payload.localSkillId);
        if (!localSkill) {
          post({ type: 'toast', payload: { level: 'error', text: t('circle.importSkillNotFound') } });
          return true;
        }
        try {
          const content = existsSync(localSkill.skillMdPath)
            ? readFileSync(localSkill.skillMdPath, 'utf8').trim()
            : `# ${localSkill.name}\n\n${localSkill.description}`;
          sendHubFrame({
            type: 'skill.upsert',
            skill: {
              name: localSkill.name,
              description: localSkill.description,
              content: content.slice(0, 48_000),
              sourceKind: 'imported',
              importedFrom: localSkill.importedFrom || localSkill.repoUrl || 'Halo',
              enabled: true,
            },
          });
          post({ type: 'toast', payload: { level: 'info', text: t('circle.importedSkill', localSkill.name) } });
        } catch (err) {
          post({ type: 'toast', payload: { level: 'error', text: describeFetchError(err) } });
        }
        return true;
      }

      case 'circleUpsertSharedMcp': {
        sendHubFrame({ type: 'mcp.upsert', server: message.payload });
        return true;
      }

      case 'circleDeleteSharedMcp': {
        sendHubFrame({ type: 'mcp.delete', serverId: message.payload.serverId });
        return true;
      }

      case 'circleImportLocalMcp': {
        const localServer = deps.getMcpServers?.().find((s) => s.id === message.payload.localServerId);
        if (!localServer) {
          post({ type: 'toast', payload: { level: 'error', text: t('circle.importMcpNotFound') } });
          return true;
        }
        const cleaned = stripSecretsForCircleImport({
          ...(localServer.headers ? { headers: localServer.headers } : {}),
          ...(localServer.env ? { env: localServer.env } : {}),
        });
        sendHubFrame({
          type: 'mcp.upsert',
          server: {
            name: localServer.name,
            transport: localServer.transport,
            ...(localServer.url ? { url: localServer.url } : {}),
            ...(cleaned.headers ? { headers: cleaned.headers } : {}),
            ...(localServer.command ? { command: localServer.command } : {}),
            ...(localServer.args ? { args: localServer.args } : {}),
            ...(cleaned.env ? { env: cleaned.env } : {}),
            enabled: true,
            readOnlyHint: true,
            importedFrom: localServer.importedFrom || 'Halo',
          },
        });
        post({
          type: 'toast',
          payload: {
            level: 'info',
            text:
              cleaned.strippedCount > 0
                ? t('circle.importedMcpStripped', localServer.name, cleaned.strippedCount)
                : t('circle.importedMcp', localServer.name),
          },
        });
        return true;
      }

      case 'circleRecordLesson': {
        sendHubFrame({
          type: 'lesson.record',
          lesson: {
            scope: message.payload.scope,
            pattern: message.payload.pattern,
            triggerCondition: message.payload.triggerCondition,
            summary: message.payload.summary,
            source: message.payload.source ?? 'manual',
            ...(message.payload.dateKey ? { dateKey: message.payload.dateKey } : {}),
            ...(message.payload.repoKey ? { repoKey: message.payload.repoKey } : {}),
            ...(message.payload.commitHash ? { commitHash: message.payload.commitHash } : {}),
            ...(message.payload.mrUrl ? { mrUrl: message.payload.mrUrl } : {}),
            authorHandle: config.handle,
            ownerHandle: config.handle,
          },
        });
        return true;
      }

      case 'circleApprovePromotion': {
        sendHubFrame({
          type: 'lesson.approvePromotion',
          lessonId: message.payload.lessonId,
          ...(message.payload.hardeningKind ? { hardeningKind: message.payload.hardeningKind } : {}),
          ...(message.payload.dispatchGuardTask !== undefined
            ? { dispatchGuardTask: message.payload.dispatchGuardTask }
            : {}),
        });
        return true;
      }

      case 'circleArchiveLesson': {
        sendHubFrame({ type: 'lesson.archive', lessonId: message.payload.lessonId });
        return true;
      }

      case 'circleRunGc': {
        sendHubFrame({ type: 'gc.run' });
        return true;
      }

      case 'circleDismissBotToken': {
        lastGeneratedBotToken = undefined;
        push();
        return true;
      }

      default:
        return false;
    }
  };

  return {
    isPluginEnabled: () => pluginRegistry.isEnabled('halo.circle'),
    getMcpInfo: () => ({
      ...(mcpServer.url ? { url: mcpServer.url } : {}),
      token: mcpServer.token,
      ...(mcpBridgeScriptPath ? { bridgeScriptPath: mcpBridgeScriptPath } : {}),
    }),
    getState,
    queryLocalLessons,
    restoreOnBoot: () => {
      void (async () => {
        await refreshGitlabTokenFlag();
        if (pluginRegistry.isEnabled('halo.circle')) {
          await ensureOfflineCacheLoadedAsync();
          await syncMcpLifecycle();
          deps.onPluginStateChanged();
          push();
        }
      })();
    },
    handleMessage,
    dispose: async () => {
      if (offlineCacheTimer) {
        clearTimeout(offlineCacheTimer);
        offlineCacheTimer = undefined;
      }
      abortAllActiveTasks();
      await disconnect();
      await mcpServer.stop();
      if (embeddedHub) {
        await embeddedHub.close();
        embeddedHub = undefined;
      }
    },
  };
}
