/**
 * Claude Code 原生底层生命周期管理：
 * 查找本机 `claude` 命令，准备第三方服务商代理环境（`ProviderRuntime`）及 Skills / MCP 挂载配置，
 * 按会话以 `claude -p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --permission-prompt-tool stdio`
 * 启动双向流式进程并挂载 `ClaudeController`。
 */
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { RuntimeStatus } from '@harness-deck/shared';
import { buildProviderProxyScope } from '../accounts/SessionIsolationStore.ts';
import { buildBrowserSessionScope } from '../browser/BrowserMcpServer.ts';
import { ClaudeConnection } from '../claude/connection.ts';
import { ClaudeController, type ClaudePreferredModel } from '../claude/ClaudeController.ts';
import { locateClaude } from '../claude/locate.ts';
import { resolveClaudeConfigDir } from '../claude/sessions.ts';
import { t } from '../i18n.ts';
import { prepareClaudeProviderRuntime, writeClaudeProviderSettingsFile } from '../providers/ProviderRuntime.ts';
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

export function createClaudeBackend(
  profile: Extract<BackendProfile, { kind: 'claude' }>,
  host: BackendHost,
): RunningBackend {
  let status: RuntimeStatus = { kind: 'idle' };
  let generation = 0;
  let currentClaudeConfigDir: string | undefined;

  const controller = new ClaudeController({
    ...host.controllerOptions(),
    ...createBackendStateBindings<ClaudePreferredModel>(host, {
      profileId: profile.id,
      workspacePrefix: 'claude',
      // 兼容旧版 ACP Claude Code 的会话标题缓存键，同时优先使用原生键
      legacyWorkspacePrefix: 'acp.claude',
      includePermissions: true,
      perSessionProvider: true,
      ...(profile.signInHint ? { signInHint: profile.signInHint } : {}),
    }),
    workspacePath: host.workspacePath(),
    restartRuntime: () => void restart(),
    claudeConfigDir: (sessionId) =>
      host.resolveAccountConfigDir?.(profile.id, sessionId) ??
      currentClaudeConfigDir ??
      resolveClaudeConfigDir(host.processEnv()),
  });

  const setStatus = (next: RuntimeStatus): void => {
    status = next;
    controller.setRuntimeStatus(next);
    host.onStatus(next);
  };
  const trace = createBackendTraceLogger(host);

  const start = async (): Promise<void> => {
    if (!host.isWorkspaceTrusted()) {
      setStatus({ kind: 'untrusted' });
      return;
    }
    if (status.kind === 'connected') return;
    const current = ++generation;
    const configuredPath = host.managedExecutable?.(profile.id) || host.settings.get<string>('claude.path', '');
    const baseEnv = host.processEnv();
    const cmdSpec = commandSpecForProfile(profile, '', '', configuredPath);

    const resolved = await resolveCachedBackendExecutable({
      host,
      profileId: profile.id,
      cmdSpec,
      env: baseEnv,
      isCurrent: () => current === generation,
      setStatus,
      locate: () => locateClaude({ configuredPath, env: baseEnv, platform: process.platform }),
      notFoundLog: (invalid) => `找不到 Claude Code 命令${invalid ? `（配置路径无效：${configuredPath}）` : ''}`,
      notFoundDetail: (invalid) => (invalid ? t('claude.invalidPath', configuredPath) : (profile.installHint ?? t('claude.hint'))),
    });
    if (!resolved) return;

    const { command: resolvedCmd, version } = resolved;
    setStatus({ kind: 'starting', ...(version ? { version } : {}) });
    currentClaudeConfigDir = undefined;
    if (!host.boundProvider?.(profile.id) && host.prepareAccountLaunch) {
      try {
        const prePatch = await host.prepareAccountLaunch(profile.id, baseEnv);
        if (current !== generation) return;
        currentClaudeConfigDir = prePatch?.configDir;
      } catch (error) {
        const message = `准备 Claude Code 官方账号环境失败：${error instanceof Error ? error.message : String(error)}`;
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
      const providerExtraArgs: string[] = [];
      let settingsFilePath: string | undefined;
      const sessionId = spawnParams.sessionId;
      const boundProvider = host.boundProvider?.(profile.id, sessionId);
      if (boundProvider && host.ensureProviderProxy) {
        try {
          const proxyScope = buildProviderProxyScope(profile.id, sessionId);
          const proxy = await host.ensureProviderProxy(proxyScope);
          const adapted = prepareClaudeProviderRuntime({
            provider: boundProvider,
            proxyOrigin: proxy.origin,
            proxyToken: proxy.token,
            baseEnv: launchEnv,
            protocolGatewayEnabled: host.isProtocolGatewayEnabled?.() ?? false,
            ...(spawnParams.model ? { selectedModel: spawnParams.model } : {}),
            proxyScope,
          });
          if (adapted) {
            launchEnv = adapted.env;
            try {
              const settingsPath = await writeClaudeProviderSettingsFile(
                join(host.storageRoot, 'runtime'),
                boundProvider.id,
                adapted.settingsJson,
                proxyScope,
              );
              settingsFilePath = settingsPath;
              providerExtraArgs.push('--settings', settingsPath);
            } catch (error) {
              host.log(
                `写入 Claude Code 服务商覆盖配置失败（将仅通过环境变量注入）：${error instanceof Error ? error.message : String(error)}`,
              );
            }
            const chosen = spawnParams.model ?? boundProvider.defaultModel ?? boundProvider.models[0]?.id;
            if (chosen) {
              host.onProviderModelSelected?.(boundProvider.id, chosen, {
                backendId: profile.id,
                ...(sessionId ? { sessionId } : {}),
              });
            }
            host.log(
              `Claude Code 已绑定服务商 ${boundProvider.name}，代理地址：${adapted.env.ANTHROPIC_BASE_URL}${adapted.converted ? '（OpenAI -> Claude 本地协议转换）' : ''}`,
            );
          } else {
            host.log(
              `服务商 ${boundProvider.name} 未满足 Claude Code 协议要求（需配置 Anthropic 地址，或开启「本地协议转换网关」并配置 OpenAI 地址），本次将使用本机默认 Claude 环境启动。`,
            );
          }
        } catch (error) {
          host.log(`准备服务商 ${boundProvider.name} 的 Claude Code 配置失败：${error instanceof Error ? error.message : String(error)}`);
        }
      } else if (host.prepareAccountLaunch) {
        try {
          const accountPatch = await host.prepareAccountLaunch(profile.id, launchEnv, sessionId);
          if (accountPatch) {
            launchEnv = accountPatch.env;
            launchIsolation = accountPatch.isolation;
            if (!sessionId) currentClaudeConfigDir = accountPatch.configDir;
          }
        } catch (error) {
          host.log(`准备 Claude Code 官方账号环境失败：${error instanceof Error ? error.message : String(error)}`);
          if (isCustomIsolatedAccountTarget(host, profile.id, sessionId)) {
            throw error;
          }
        }
      }
      if (spawnParams.effort) {
        launchEnv = { ...launchEnv, CLAUDE_CODE_EFFORT_LEVEL: spawnParams.effort };
      }

      const browserSessionId = buildBrowserSessionScope(profile.id, sessionId);
      const { prepared: launchPrepared } = await prepareBackendExtensions(host, profile, 'Claude Code 的 Skills/MCP 挂载', {
        browserSessionId,
      });
      const extraArgs = [...(launchPrepared?.extraArgs ?? []), ...providerExtraArgs];
      const cleanupLaunch = createOnceCleanup(async () => {
        if (settingsFilePath) {
          await rm(settingsFilePath, { force: true }).catch(() => undefined);
        }
        await launchPrepared?.cleanup?.();
      });

      const conn = new ClaudeConnection({
        command: resolvedCmd,
        ...(spawnParams.resumeSessionId ? { resumeSessionId: spawnParams.resumeSessionId } : {}),
        ...(spawnParams.model ? { model: spawnParams.model } : {}),
        ...(spawnParams.permissionMode ? { permissionMode: spawnParams.permissionMode } : {}),
        extraArgs,
        cwd: spawnParams.cwd,
        env: launchEnv,
        ...(launchIsolation ? { isolation: launchIsolation } : {}),
        log: host.log,
        onStderr: (line) => host.runtimeLog(line, 'stderr'),
        trace,
        onControlRequest: spawnParams.onControlRequest,
        onEvent: spawnParams.onEvent,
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
      host.log(`已启动 Claude Code 会话进程：${resolvedCmd} -p${spawnParams.resumeSessionId ? ` --resume ${spawnParams.resumeSessionId}` : ''}`);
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
  };

  const stopAll = async (): Promise<void> => {
    generation++;
    controller.setSpawner(undefined);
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
