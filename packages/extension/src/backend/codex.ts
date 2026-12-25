/**
 * OpenAI Codex 原生底层生命周期管理：
 * 查找本机 `codex` 命令，准备第三方服务商 `-c` 覆盖参数与统一 MCP 服务器参数，
 * 以 `codex app-server --listen stdio://` 启动长驻子进程，完成 `initialize` / `initialized` 握手
 * 并挂载 `CodexController`。
 */
import type { RuntimeStatus } from '@harness-deck/shared';
import { buildProviderProxyScope } from '../accounts/SessionIsolationStore.ts';
import { buildBrowserSessionScope } from '../browser/BrowserMcpServer.ts';
import { CodexConnection, CodexTimeoutError } from '../codex/connection.ts';
import { CodexController, type CodexPreferredModel } from '../codex/CodexController.ts';
import { locateCodex } from '../codex/locate.ts';
import { t } from '../i18n.ts';
import { prepareCodexProviderRuntime } from '../providers/ProviderRuntime.ts';
import { commandSpecForProfile } from './envCache.ts';
import { isCustomIsolatedAccountTarget, type BackendHost } from './host.ts';
import {
  createBackendStateBindings,
  createBackendTraceLogger,
  createCleanupTracker,
  formatExitDetail,
  prepareBackendExtensions,
  resolveCachedBackendExecutable,
} from './launcherHelpers.ts';
import type { BackendProfile, RunningBackend } from './types.ts';

const STARTUP_PROBE_TIMEOUT_MS = 15_000;

export function createCodexBackend(
  profile: Extract<BackendProfile, { kind: 'codex' }>,
  host: BackendHost,
): RunningBackend {
  const modelKey = `harnessDeck.${profile.id}.model`;
  let status: RuntimeStatus = { kind: 'idle' };
  let connection: CodexConnection | undefined;
  let generation = 0;
  const cleanups = createCleanupTracker();

  const controller = new CodexController({
    ...host.controllerOptions(),
    ...createBackendStateBindings<CodexPreferredModel>(host, {
      profileId: profile.id,
      workspacePrefix: 'codex',
      modelKey,
      includePermissions: true,
      ...(profile.signInHint ? { signInHint: profile.signInHint } : {}),
    }),
    workspacePath: host.workspacePath(),
    restartRuntime: () => void restart(),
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
    if (connection?.running) return;
    const current = ++generation;
    const configuredPath = host.managedExecutable?.(profile.id) || host.settings.get<string>('codex.path', '');
    const baseEnv = host.processEnv();
    const cmdSpec = commandSpecForProfile(profile, '', '', '', '', configuredPath);

    const resolved = await resolveCachedBackendExecutable({
      host,
      profileId: profile.id,
      cmdSpec,
      env: baseEnv,
      isCurrent: () => current === generation,
      setStatus,
      locate: () => locateCodex({ configuredPath, env: baseEnv, platform: process.platform }),
      notFoundLog: (invalid) => `找不到 Codex 命令${invalid ? `（配置路径无效：${configuredPath}）` : ''}`,
      notFoundDetail: (invalid) => (invalid ? t('codex.invalidPath', configuredPath) : (profile.installHint ?? t('codex.hint'))),
    });
    if (!resolved) return;

    const { command: executablePath, version } = resolved;
    setStatus({ kind: 'starting', ...(version ? { version } : {}) });
    let launchEnv: Record<string, string | undefined> = baseEnv;
    let extraArgs: string[] = [];

    const boundProvider = host.boundProvider?.(profile.id);
    let launchIsolation: import('../daemon/types.ts').SessionIsolationSpec | undefined;
    if (boundProvider && host.ensureProviderProxy) {
      try {
        const proxyScope = buildProviderProxyScope(profile.id);
        const proxy = await host.ensureProviderProxy(proxyScope);
        if (current !== generation) return;
        const adapted = prepareCodexProviderRuntime({
          provider: boundProvider,
          proxyOrigin: proxy.origin,
          proxyToken: proxy.token,
          baseEnv,
          proxyScope,
        });
        if (adapted) {
          launchEnv = adapted.env;
          extraArgs = [...extraArgs, ...adapted.args];
          const savedPref = host.globalState.get<CodexPreferredModel>(modelKey);
          const chosen =
            (savedPref?.provider === boundProvider.id ? savedPref.model : undefined) ??
            boundProvider.defaultModel ??
            boundProvider.models[0]?.id;
          if (chosen) host.onProviderModelSelected?.(boundProvider.id, chosen, { backendId: profile.id });
        }
      } catch (error) {
        host.log(`准备服务商 ${boundProvider.name} 的 Codex 配置失败：${error instanceof Error ? error.message : String(error)}`);
      }
    } else if (host.prepareAccountLaunch) {
      try {
        const accountPatch = await host.prepareAccountLaunch(profile.id, launchEnv);
        if (current !== generation) return;
        if (accountPatch) {
          launchEnv = accountPatch.env;
          launchIsolation = accountPatch.isolation;
        }
      } catch (error) {
        const message = `准备 Codex 官方账号环境失败：${error instanceof Error ? error.message : String(error)}`;
        host.log(message);
        if (isCustomIsolatedAccountTarget(host, profile.id)) {
          if (current === generation) setStatus({ kind: 'failed', message });
          return;
        }
      }
    }

    const ext = await prepareBackendExtensions(host, profile, 'Codex 的扩展配置', {
      tracker: cleanups,
      isCurrent: () => current === generation,
      browserSessionId: buildBrowserSessionScope(profile.id, 'default'),
    });
    if (ext.cancelled) return;
    if (ext.prepared && ext.prepared.extraArgs.length > 0) {
      extraArgs = [...extraArgs, ...ext.prepared.extraArgs];
    }
    const launchCleanup = ext.cleanup;

    const spawnArgs = ['app-server', '--listen', 'stdio://', ...extraArgs];
    const conn = new CodexConnection({
      command: executablePath,
      args: spawnArgs,
      cwd: host.workspacePath(),
      env: launchEnv,
      ...(launchIsolation ? { isolation: launchIsolation } : {}),
      log: host.log,
      onStderr: (line) => host.runtimeLog(line, 'stderr'),
      trace,
      onNotification: (method, params) => controller.onNotification(method, params),
      onRequest: (method, params, requestId) => controller.onAgentRequest(method, params, requestId),
      onExit: (code, signal, stderr) => {
        void cleanups.release(launchCleanup);
        if (current !== generation) return;
        host.log(`Codex 退出（${signal ?? code}）`);
        connection = undefined;
        controller.setLink(undefined);
        setStatus({
          kind: 'failed',
          message: t('acp.exited', profile.name, formatExitDetail(stderr, code, signal)),
        });
      },
    });
    connection = conn;

    try {
      await conn.start();
      host.log(`已启动 Codex：${executablePath} ${spawnArgs.join(' ')}`);
      await conn.initialize(host.extensionVersion, STARTUP_PROBE_TIMEOUT_MS);
      if (current !== generation) {
        await cleanups.release(launchCleanup);
        return;
      }
      setStatus({ kind: 'connected', version, newerThanTested: false });
      controller.setLink(conn);
    } catch (error) {
      await cleanups.release(launchCleanup);
      if (current !== generation) return;
      const message =
        error instanceof CodexTimeoutError
          ? t('codex.initTimeout', STARTUP_PROBE_TIMEOUT_MS / 1000)
          : error instanceof Error
            ? error.message
            : String(error);
      host.log(`启动 Codex 失败：${message}`);
      connection = undefined;
      await conn.dispose();
      setStatus({ kind: 'failed', message });
    }
  };

  const stopConnection = async (): Promise<void> => {
    generation++;
    const conn = connection;
    connection = undefined;
    controller.setLink(undefined);
    await conn?.dispose();
    await cleanups.releaseAll();
  };

  const restart = async (): Promise<void> => {
    await stopConnection();
    await start();
  };

  return {
    profile,
    controller,
    start: () => void start(),
    restart: () => void restart(),
    currentStatus: () => status,
    stop: async () => {
      await stopConnection();
      controller.dispose();
    },
  };
}
