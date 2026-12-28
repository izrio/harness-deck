/**
 * CodeBuddy 原生底层生命周期管理：
 * 查找本机 `codebuddy` / `cbc` 命令，准备第三方服务商代理环境（`ProviderRuntime`）及 Skills / MCP 挂载配置，
 * 按会话以 `codebuddy -p --input-format stream-json --output-format stream-json --verbose --include-partial-messages`
 * 启动独立双向流式进程并挂载 `CodebuddyController`，实现多会话并发运行。
 */
import type { RuntimeStatus } from '@harness-deck/shared';
import { markCodebuddyAccessTokenRejected } from '../accounts/CodebuddyAuthHandover.ts';
import { buildProviderProxyScope } from '../accounts/SessionIsolationStore.ts';
import { buildBrowserSessionScope } from '../browser/BrowserMcpServer.ts';
import { CodebuddyConnection } from '../codebuddy/connection.ts';
import {
  CodebuddyController,
  type CodebuddyAvailableModelsMetadata,
  type CodebuddyInitMetadata,
  type CodebuddyPreferredModel,
} from '../codebuddy/CodebuddyController.ts';
import { locateCodebuddy } from '../codebuddy/locate.ts';
import { resolveCodebuddyConfigDir } from '../codebuddy/sessions.ts';
import { t } from '../i18n.ts';
import { prepareCodebuddyProviderRuntime } from '../providers/ProviderRuntime.ts';
import { commandSpecForProfile } from './envCache.ts';
import { isCustomIsolatedAccountTarget, type BackendHost } from './host.ts';
import {
  createBackendStateBindings,
  createBackendTraceLogger,
  createOnceCleanup,
  prepareBackendExtensions,
  resolveCachedBackendExecutable,
} from './launcherHelpers.ts';
import type { BackendProfile, RunningBackend } from './types.ts';

export function createCodebuddyBackend(
  profile: Extract<BackendProfile, { kind: 'codebuddy' }>,
  host: BackendHost,
): RunningBackend {
  let status: RuntimeStatus = { kind: 'idle' };
  let generation = 0;
  let currentCodebuddyConfigDir: string | undefined;
  const sessionHandoverInfo = new Map<string, { readonly accountKey: string; readonly token: string }>();
  let latestHandoverInfo: { readonly accountKey: string; readonly token: string } | undefined;

  const controller = new CodebuddyController({
    ...host.controllerOptions(),
    ...createBackendStateBindings<CodebuddyPreferredModel>(host, {
      profileId: profile.id,
      workspacePrefix: 'codebuddy',
      // 兼容旧版 ACP CodeBuddy 的会话与标签缓存键，同时优先使用原生键
      legacyWorkspacePrefix: 'acp.codebuddy',
      loadLegacyPreferredModel: () => {
        if (profile.id !== 'codebuddy') return undefined;
        const legacy = host.globalState.get<{ readonly model: string; readonly effort?: string }>('harnessDeck.acp.codebuddy.model');
        return legacy?.model
          ? { provider: 'codebuddy', model: legacy.model, ...(legacy.effort ? { effort: legacy.effort } : {}) }
          : undefined;
      },
      includePermissions: true,
      perSessionProvider: true,
      ...(profile.signInHint ? { signInHint: profile.signInHint } : {}),
    }),
    workspacePath: host.workspacePath(),
    restartRuntime: () => void restart(),
    codebuddyConfigDir: (sessionId) =>
      host.resolveAccountConfigDir?.(profile.id, sessionId) ??
      currentCodebuddyConfigDir ??
      resolveCodebuddyConfigDir(host.processEnv()),
    onAuthError: (sessionKey) => {
      const info = sessionHandoverInfo.get(sessionKey) ?? latestHandoverInfo;
      if (info) {
        markCodebuddyAccessTokenRejected(info.accountKey, info.token);
      }
    },
  });

  const setStatus = (next: RuntimeStatus): void => {
    status = next;
    controller.setRuntimeStatus(next);
    host.onStatus(next);
  };
  const trace = createBackendTraceLogger(host);

  /** 轻量探测一次 `initialize`，提前填充模型列表和斜杠命令后立即退出。 */
  const probeInitMetadata = async (
    command: string,
    cwd: string,
    env: Readonly<Record<string, string | undefined>>,
    currentGen: number,
    cleanup?: () => Promise<void>,
  ): Promise<void> => {
    const probe = new CodebuddyConnection({
      command,
      cwd,
      env,
      onControlRequest: async () => ({ allowed: false, message: 'Probe connection' }),
      onEvent: () => undefined,
      onExit: () => undefined,
    });
    try {
      await probe.start();
      const meta = await probe.sendControlRequest<CodebuddyInitMetadata>({ subtype: 'initialize' }, 10_000);
      if (currentGen === generation && meta) controller.applyInitMetadata(meta);
      const available = await probe
        .sendControlRequest<CodebuddyAvailableModelsMetadata>({ subtype: 'get_available_models' }, 5_000)
        .catch(() => undefined);
      if (currentGen === generation && available) controller.applyAvailableModels(available);
    } catch {
      // 探测失败不影响使用，降级为内置默认模型列表并在首次发消息时再获取
    } finally {
      await probe.dispose().catch(() => undefined);
      await cleanup?.().catch(() => undefined);
    }
  };

  const start = async (): Promise<void> => {
    if (!host.isWorkspaceTrusted()) {
      setStatus({ kind: 'untrusted' });
      return;
    }
    if (status.kind === 'connected') return;
    const current = ++generation;
    const configuredPath = host.managedExecutable?.(profile.id) || host.settings.get<string>('codebuddy.path', '');
    const baseEnv = host.processEnv();
    const cmdSpec = commandSpecForProfile(profile, '', '', '', '', '', configuredPath);

    const resolved = await resolveCachedBackendExecutable({
      host,
      profileId: profile.id,
      cmdSpec,
      env: baseEnv,
      isCurrent: () => current === generation,
      setStatus,
      locate: () => locateCodebuddy({ configuredPath, env: baseEnv, platform: process.platform }),
      notFoundLog: (invalid) => `找不到 CodeBuddy 命令${invalid ? `（配置路径无效：${configuredPath}）` : ''}`,
      notFoundDetail: (invalid) => (invalid ? t('codebuddy.invalidPath', configuredPath) : (profile.installHint ?? t('codebuddy.hint'))),
    });
    if (!resolved) return;

    const { command: resolvedCmd, version } = resolved;
    setStatus({ kind: 'starting', ...(version ? { version } : {}) });
    let probeEnv: Record<string, string | undefined> = baseEnv;
    let probeCleanup: (() => Promise<void>) | undefined;
    currentCodebuddyConfigDir = undefined;
    if (!host.boundProvider?.(profile.id) && host.prepareAccountLaunch) {
      try {
        const prePatch = await host.prepareAccountLaunch(profile.id, baseEnv, undefined, {
          command: resolvedCmd,
          purpose: 'probe',
        });
        if (current !== generation) {
          await prePatch?.cleanup?.().catch(() => undefined);
          return;
        }
        if (prePatch) {
          probeEnv = prePatch.env;
          probeCleanup = prePatch.cleanup;
          currentCodebuddyConfigDir = prePatch.configDir;
        }
      } catch (error) {
        const message = `准备 CodeBuddy 官方账号环境失败：${error instanceof Error ? error.message : String(error)}`;
        host.log(message);
        if (isCustomIsolatedAccountTarget(host, profile.id)) {
          if (current === generation) setStatus({ kind: 'failed', message });
          return;
        }
      }
    }

    controller.setSpawner(async (spawnParams) => {
      let launchEnv: Record<string, string | undefined> = host.processEnv();
      let launchIsolation: import('../daemon/types.ts').SessionIsolationSpec | undefined;
      let accountPatchCleanup: (() => Promise<void>) | undefined;
      let handoverInfo: { readonly accountKey: string; readonly token: string } | undefined;
      const trackedHandoverKeys = new Set<string>();
      const sessionId = spawnParams.sessionId;
      const boundProvider = host.boundProvider?.(profile.id, sessionId);
      if (boundProvider && host.ensureProviderProxy) {
        try {
          const proxyScope = buildProviderProxyScope(profile.id, sessionId);
          const proxy = await host.ensureProviderProxy(proxyScope);
          const adapted = prepareCodebuddyProviderRuntime({
            provider: boundProvider,
            proxyOrigin: proxy.origin,
            proxyToken: proxy.token,
            baseEnv: launchEnv,
            proxyScope,
          });
          if (adapted) {
            launchEnv = adapted.env;
            const chosen = spawnParams.model ?? boundProvider.defaultModel ?? boundProvider.models[0]?.id;
            if (chosen) {
              host.onProviderModelSelected?.(boundProvider.id, chosen, {
                backendId: profile.id,
                ...(sessionId ? { sessionId } : {}),
              });
            }
            host.log(`CodeBuddy 已绑定服务商 ${boundProvider.name}，代理地址：${adapted.env.CODEBUDDY_BASE_URL}`);
          } else {
            host.log(
              `服务商 ${boundProvider.name} 未满足 CodeBuddy 协议要求（需配置 OpenAI Chat 地址），本次将使用本机默认 CodeBuddy 环境启动。`,
            );
          }
        } catch (error) {
          host.log(`准备服务商 ${boundProvider.name} 的 CodeBuddy 配置失败：${error instanceof Error ? error.message : String(error)}`);
        }
      } else if (host.prepareAccountLaunch) {
        try {
          const accountPatch = await host.prepareAccountLaunch(profile.id, launchEnv, sessionId, {
            command: resolvedCmd,
            purpose: 'interactive',
          });
          if (accountPatch) {
            launchEnv = accountPatch.env;
            launchIsolation = accountPatch.isolation;
            accountPatchCleanup = accountPatch.cleanup;
            if (accountPatch.codebuddyHandoverAccessToken && accountPatch.codebuddyHandoverAccountKey) {
              handoverInfo = {
                accountKey: accountPatch.codebuddyHandoverAccountKey,
                token: accountPatch.codebuddyHandoverAccessToken,
              };
              latestHandoverInfo = handoverInfo;
              if (sessionId) {
                sessionHandoverInfo.set(sessionId, handoverInfo);
                trackedHandoverKeys.add(sessionId);
              }
            }
            if (!sessionId) currentCodebuddyConfigDir = accountPatch.configDir;
          }
        } catch (error) {
          host.log(`准备 CodeBuddy 官方账号环境失败：${error instanceof Error ? error.message : String(error)}`);
          if (isCustomIsolatedAccountTarget(host, profile.id, sessionId)) {
            throw error;
          }
        }
      }

      const browserSessionId = buildBrowserSessionScope(profile.id, sessionId);
      let launchPrepared: Awaited<ReturnType<typeof prepareBackendExtensions>>['prepared'];
      try {
        ({ prepared: launchPrepared } = await prepareBackendExtensions(host, profile, 'CodeBuddy 的 Skills/MCP 挂载', {
          browserSessionId,
        }));
      } catch (error) {
        await accountPatchCleanup?.().catch(() => undefined);
        throw error;
      }
      const extraArgs = [...(launchPrepared?.extraArgs ?? [])];
      const cleanupLaunch = createOnceCleanup(async () => {
        if (handoverInfo) {
          for (const key of trackedHandoverKeys) {
            if (sessionHandoverInfo.get(key) === handoverInfo) {
              sessionHandoverInfo.delete(key);
            }
          }
          if (latestHandoverInfo === handoverInfo) {
            latestHandoverInfo = undefined;
          }
        }
        await Promise.all([
          launchPrepared?.cleanup?.().catch(() => undefined),
          accountPatchCleanup?.().catch(() => undefined),
        ]);
      });

      const conn = new CodebuddyConnection({
        command: resolvedCmd,
        ...(spawnParams.resumeSessionId ? { resumeSessionId: spawnParams.resumeSessionId } : {}),
        ...(spawnParams.model ? { model: spawnParams.model } : {}),
        ...(spawnParams.effort ? { effort: spawnParams.effort } : {}),
        ...(spawnParams.permissionMode ? { permissionMode: spawnParams.permissionMode } : {}),
        extraArgs,
        cwd: spawnParams.cwd,
        env: launchEnv,
        ...(launchIsolation ? { isolation: launchIsolation } : {}),
        log: host.log,
        onStderr: (line) => host.runtimeLog(line, 'stderr'),
        trace,
        onControlRequest: spawnParams.onControlRequest,
        onEvent: (event) => {
          if (handoverInfo) {
            const emittedId =
              typeof event.session_id === 'string' && event.session_id
                ? event.session_id
                : typeof event.sessionId === 'string' && event.sessionId
                  ? event.sessionId
                  : undefined;
            if (emittedId) {
              sessionHandoverInfo.set(emittedId, handoverInfo);
              trackedHandoverKeys.add(emittedId);
            }
          }
          spawnParams.onEvent(event);
        },
        onExit: (code, signal, stderr) => {
          void cleanupLaunch();
          spawnParams.onExit(code, signal, stderr);
        },
      });
      try {
        await conn.start();
      } catch (error) {
        await cleanupLaunch();
        throw error;
      }
      host.log(`已启动 CodeBuddy 会话进程：${resolvedCmd} -p${spawnParams.resumeSessionId ? ` --resume ${spawnParams.resumeSessionId}` : ''}`);
      return {
        get running() {
          return conn.running;
        },
        sendUserMessage: (content, sessionId) => conn.sendUserMessage(content, sessionId),
        sendControlRequest: <T = unknown>(request: Record<string, unknown>, timeoutMs?: number) =>
          conn.sendControlRequest<T>(request, timeoutMs),
        dispose: async () => {
          await conn.dispose();
          await cleanupLaunch();
        },
      };
    });

    setStatus({ kind: 'connected', version, newerThanTested: false });
    void probeInitMetadata(resolvedCmd, host.workspacePath(), probeEnv, current, probeCleanup);
  };

  const stopAll = async (): Promise<void> => {
    generation++;
    controller.setSpawner(undefined);
    sessionHandoverInfo.clear();
    latestHandoverInfo = undefined;
    status = { kind: 'idle' };
  };

  const restart = async (): Promise<void> => {
    await stopAll();
    await start();
  };

  return {
    profile,
    controller,
    start: () => void start(),
    restart: () => void restart(),
    currentStatus: () => status,
    stop: async () => {
      await stopAll();
      controller.dispose();
    },
  };
}
