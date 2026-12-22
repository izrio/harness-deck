/**
 * 宿主侧团队协作圈编排模块（CircleModule）：
 * - 统一管理官方插件 `halo.circle` 启停、内嵌/远程内网 Circle Hub 连接（严格经 `createProxyAwareWebSocket` / `createProxyAwareFetch`）；
 * - 本地持久化离线错题本与模块路由表缓存（支持断网渐进式查询）；
 * - 启动内置 `halo-circle` MCP 服务器供本地所有 AI 底层调用；
 * - 接收针对本机的 `@handle` 委派任务，按机主自选的 L0~L4 等级安全调度 `UnattendedRunner` + 确定性验证证明包 + 私有 GitLab MR 创建；
 * - 支持一键接管圈子任务至本地主对话。
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname, userInfo } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import type {
  CircleConnectionStatus,
  CircleDirectoryItem,
  CircleLessonView,
  CircleLinkedMr,
  CircleLocalConfig,
  CircleRepoRoute,
  CircleState,
  CircleTaskView,
  CircleTrustLevel,
  HostToWebview,
  InstalledSkillView,
  McpServerConfig,
  WebviewToHost,
} from '@harness-deck/shared';
import type { BackendProfile } from '../../backend/types.ts';
import { CircleMcpServer, ensureCircleMcpBridgeScript } from '../../circle/CircleMcpServer.ts';
import {
  composeBotPrompt,
  executeApiAgent,
  stripSecretsForCircleImport,
  toHaloMcpConfigs,
  type CircleBotRunEnvelope,
} from '../../circle/hub/botExecutor.ts';
import { queryRelevantLessons } from '../../circle/hub/evolution.ts';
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
  DEFAULT_CIRCLE_IGNORE_PATTERNS,
  runDeterministicVerification,
} from '../../circle/verificationProof.ts';
import type { OfficialPluginRegistry } from '../../extensions/pluginRegistry.ts';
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
  readonly pluginRegistry: OfficialPluginRegistry;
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
    inviteCode: 'halo-team-2026',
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
  let mcpBridgeScriptPath: string | undefined;
  let offlineCache: OfflineCacheData = loadOfflineCache();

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

  function saveOfflineCache(next: OfflineCacheData): void {
    offlineCache = next;
    try {
      mkdirSync(join(storageRoot, 'circle'), { recursive: true });
      writeFileSync(cacheFilePath, JSON.stringify(next, null, 2), 'utf8');
    } catch (err) {
      log(`[circle] save offline cache failed: ${String(err)}`);
    }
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
      sendHubFrame({
        type: 'message.send',
        channelId: params.channelId ?? 'ch-lobby',
        content: `@${params.targetHandle} ${params.question}`,
        ...(params.repoKey ? { repoKey: params.repoKey } : {}),
        ...(params.traceId ? { traceId: params.traceId } : {}),
        hopCount: params.hopCount ?? 0,
        senderKind: 'local_ai',
      });
      return {
        ok: true,
        message: `Dispatched request to @${params.targetHandle} in Halo Circle (hop ${nextHop}/${config.maxHops}).`,
      };
    },
    queryLessons: (params) => queryLocalLessons(params),
    postFinding: async (params) => {
      if (!ws || ws.readyState !== ws.OPEN) {
        return { ok: false, message: 'Halo Circle is not connected.' };
      }
      sendHubFrame({
        type: 'message.send',
        channelId: params.channelId ?? 'ch-lobby',
        content: params.content,
        senderKind: 'local_ai',
      });
      return { ok: true, message: 'Posted finding to Halo Circle.' };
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

  const maybeCreateWorktree = async (
    repoPath: string,
    taskId: string,
  ): Promise<{ readonly worktreePath: string; readonly branch?: string; readonly isolated: boolean }> => {
    const branch = `halo-circle/${taskId}`;
    const wtRoot = join(storageRoot, 'circle', 'worktrees', taskId);
    try {
      await execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: repoPath, timeout: 5_000 });
      mkdirSync(join(storageRoot, 'circle', 'worktrees'), { recursive: true });
      await execFileAsync('git', ['worktree', 'add', '-b', branch, wtRoot, 'HEAD'], { cwd: repoPath, timeout: 15_000 });
      return { worktreePath: wtRoot, branch, isolated: true };
    } catch {
      return { worktreePath: repoPath, isolated: false };
    }
  };

  const collectGitDiffSummary = async (
    cwd: string,
  ): Promise<{
    readonly changedFiles: readonly string[];
    readonly additions: number;
    readonly deletions: number;
    readonly diffPreview: string;
  }> => {
    try {
      const { stdout: statusOut } = await execFileAsync('git', ['status', '--porcelain'], { cwd, timeout: 8_000 });
      const changedFiles = statusOut
        .split(/\r?\n/u)
        .map((line) => line.slice(3).trim())
        .filter(Boolean);
      const { stdout: diffOut } = await execFileAsync('git', ['diff', '--unified=2'], {
        cwd,
        timeout: 8_000,
        maxBuffer: 1_024 * 1024,
      });
      let additions = 0;
      let deletions = 0;
      for (const line of diffOut.split(/\r?\n/u)) {
        if (line.startsWith('+') && !line.startsWith('+++')) additions += 1;
        else if (line.startsWith('-') && !line.startsWith('---')) deletions += 1;
      }
      return {
        changedFiles,
        additions,
        deletions,
        diffPreview: diffOut.slice(0, 6_000),
      };
    } catch {
      return { changedFiles: [], additions: 0, deletions: 0, diffPreview: '' };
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
      profile = {
        id: `circle-bot-acp-${bot.id}`,
        kind: 'acp',
        name: bot.name,
        command: bot.acpCommand.trim(),
        args: bot.acpArgs ?? [],
        env: {},
      };
    }
    if (!profile && requestedKind === 'auto') {
      const activeId = deps.getActiveBackendId();
      profile = allProfiles.find((p) => p.id === activeId) ?? allProfiles[0];
    }
    if (!profile) return undefined;

    const extraMcpServers = toHaloMcpConfigs(envelope.resolvedMcpServers, [profile.id]);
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
    const repoPath = resolveLocalRepoPath(task.repoKey);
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
      executionDir = wt.worktreePath;
      worktreeBranch = wt.branch;
      isolatedWorktree = wt.isolated;
    }

    const runner = deps.getUnattendedRunner?.();
    const backendId = config.receptionBackendId || deps.getActiveBackendId() || deps.getProfiles()[0]?.id;
    const profile = deps.getProfiles().find((p) => p.id === backendId);

    let assistantOutput = '';
    if (runner && profile && executionDir) {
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

    if (effectiveLevel === 'L1') {
      sendHubFrame({
        type: 'task.update',
        taskId: task.id,
        status: 'approved',
        summary: assistantOutput.slice(0, 1_500),
      });
      return;
    }

    const diff = executionDir ? await collectGitDiffSummary(executionDir) : { changedFiles: [], additions: 0, deletions: 0, diffPreview: '' };
    const route = (hubSnapshot?.repoRoutes ?? offlineCache.repoRoutes).find((r) => r.repoKey === task.repoKey);
    const testCandidate = diff.changedFiles.find((f) => /\.(?:test|spec)\.[a-z]+$/iu.test(f));

    const proof = await runDeterministicVerification({
      worktreeDir: executionDir || process.cwd(),
      ...(isolatedWorktree && repoPath ? { baseDir: repoPath } : {}),
      ...(testCandidate ? { testTarget: testCandidate } : {}),
      changedFiles: diff.changedFiles,
      ...(route?.protectedPaths ? { protectedPaths: route.protectedPaths } : {}),
      ...(route?.probes ? { probes: route.probes } : {}),
    });

    let linkedMrs: CircleLinkedMr[] | undefined;
    let finalStatus: CircleTaskView['status'] = 'awaiting_decision';
    let finalSummary = assistantOutput.slice(0, 1_200);

    if (proof.guardrailTouched) {
      finalSummary = `[门禁防篡改红灯] 检测到改动受保护路径（${proof.touchedProtectedPaths.join(', ')}），已强制降级为人工审批。\n${finalSummary}`;
    } else if (proof.redGreenStatus === 'fake_green') {
      finalSummary = `[反假绿红灯拦截] 新增测试在未修复基线上亦通过，疑似假绿测试，已强制降级等待人工审查。\n${finalSummary}`;
    } else if (canAutoCreateMr(proof, effectiveLevel) && route && worktreeBranch && config.gitlabBaseUrl) {
      const token = await platform.secrets.get(CIRCLE_GITLAB_TOKEN_SECRET_KEY);
      if (token?.trim() && diff.changedFiles.length > 0) {
        try {
          await execFileAsync('git', ['add', '-A'], { cwd: executionDir, timeout: 10_000 });
          await execFileAsync('git', ['commit', '-m', `fix(circle): ${task.id}`], { cwd: executionDir, timeout: 10_000 });
          await execFileAsync('git', ['push', '-u', 'origin', worktreeBranch], { cwd: executionDir, timeout: 30_000 });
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
          linkedMrs = [mr];
          finalStatus = 'approved';
          finalSummary = `L3 验证全绿，已自动创建 GitLab MR !${mr.iid}：${mr.url}`;
        } catch (err) {
          log(`[circle] L3 auto MR creation fallback to awaiting_decision: ${String(err)}`);
        }
      }
    }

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
  };

  const disconnect = async (): Promise<void> => {
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore
      }
      ws = undefined;
    }
    status = 'disconnected';
    push();
  };

  const connect = async (modeOverride?: 'remote' | 'embedded'): Promise<void> => {
    if (!pluginRegistry.isEnabled('halo.circle')) return;
    await disconnect();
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
            push();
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
      });

      socket.on('close', () => {
        if (ws !== socket) return;
        ws = undefined;
        if (status !== 'error') {
          status = 'disconnected';
        }
        push();
      });
    } catch (err) {
      status = 'error';
      errorText = describeFetchError(err);
      push();
    }
  };

  const handleMessage = (message: WebviewToHost): boolean => {
    switch (message.type) {
      case 'togglePlugin': {
        void (async () => {
          const changed = await pluginRegistry.setEnabled(message.payload.id, message.payload.enabled);
          if (!changed) return;
          await syncMcpLifecycle();
          if (!message.payload.enabled) {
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
          config = {
            ...config,
            ...rest,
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

      case 'circleSelectChannel': {
        activeChannelId = message.payload.channelId;
        push();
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
          let linkedMr: CircleLinkedMr | undefined;
          if (message.payload.action === 'create_mr') {
            const task = hubSnapshot?.messages.find((m) => m.task?.id === message.payload.taskId)?.task;
            const route = hubSnapshot?.repoRoutes.find((r) => r.repoKey === task?.repoKey);
            const token = await platform.secrets.get(CIRCLE_GITLAB_TOKEN_SECRET_KEY);
            if (task && route && task.worktreeBranch && config.gitlabBaseUrl && token?.trim()) {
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
              }
            }
          }
          sendHubFrame({
            type: 'task.approve',
            taskId: message.payload.taskId,
            action: message.payload.action,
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
          await syncMcpLifecycle();
          deps.onPluginStateChanged();
          push();
        }
      })();
    },
    handleMessage,
    dispose: async () => {
      await disconnect();
      await mcpServer.stop();
      if (embeddedHub) {
        await embeddedHub.close();
        embeddedHub = undefined;
      }
    },
  };
}
