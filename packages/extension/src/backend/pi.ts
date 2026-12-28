/**
 * Pi Coding Agent 原生底层生命周期管理：
 * 查找本机 `pi` 命令，准备第三方服务商代理配置（`models.json` + `PI_CODING_AGENT_DIR`）与 `--skill` 挂载参数，
 * 以 `pi --mode rpc` 启动长驻子进程，接管 NDJSON 双向通信并挂载 `PiController`。
 */
import { randomUUID } from 'node:crypto';
import type { RuntimeStatus } from '@harness-deck/shared';
import { buildProviderProxyScope } from '../accounts/SessionIsolationStore.ts';
import { buildBrowserSessionScope } from '../browser/BrowserMcpServer.ts';
import { t } from '../i18n.ts';
import { PiConnection, PiTimeoutError } from '../pi/connection.ts';
import { locatePi } from '../pi/locate.ts';
import { PiController, type PiPreferredModel, type PiRpcState, type PiSessionSpawner } from '../pi/PiController.ts';
import { resolvePiAgentDir } from '../pi/sessions.ts';
import { preparePiProviderRuntime } from '../providers/ProviderRuntime.ts';
import { commandSpecForProfile } from './envCache.ts';
import { isCustomIsolatedAccountTarget, type BackendHost } from './host.ts';
import {
  createBackendStateBindings,
  createBackendTraceLogger,
  createCleanupTracker,
  createOnceCleanup,
  prepareBackendExtensions,
  resolveCachedBackendExecutable,
} from './launcherHelpers.ts';
import type { BackendProfile, RunningBackend } from './types.ts';

const STARTUP_PROBE_TIMEOUT_MS = 15_000;

export function createPiBackend(
  profile: Extract<BackendProfile, { kind: 'pi' }>,
  host: BackendHost,
): RunningBackend {
  const modelKey = `harnessDeck.${profile.id}.model`;
  let status: RuntimeStatus = { kind: 'idle' };
  let generation = 0;
  let activeExecutable: string | undefined;
  const activeConnections = new Set<PiConnection>();
  const activeCleanups = createCleanupTracker();
  const sessionAgentDirs = new Map<string, string>();

  const controller = new PiController({
    ...host.controllerOptions(),
    ...createBackendStateBindings<PiPreferredModel>(host, {
      profileId: profile.id,
      workspacePrefix: 'pi',
      modelKey,
      perSessionProvider: true,
      ...(profile.signInHint ? { signInHint: profile.signInHint } : {}),
    }),
    workspacePath: host.workspacePath(),
    restartRuntime: () => void restart(),
    piAgentDir: (sessionId) =>
      (sessionId ? sessionAgentDirs.get(sessionId) : undefined) ??
      host.resolveAccountConfigDir?.(profile.id, sessionId) ??
      resolvePiAgentDir(host.processEnv()),
  });

  const setStatus = (next: RuntimeStatus): void => {
    status = next;
    controller.setRuntimeStatus(next);
    host.onStatus(next);
  };
  const trace = createBackendTraceLogger(host);

  const buildLaunchConfig = async (
    sessionId: string | undefined,
    baseEnv: Record<string, string | undefined>,
  ): Promise<{
    readonly env: Record<string, string | undefined>;
    readonly extraArgs: string[];
    readonly agentDir?: string;
    readonly isolation?: import('../daemon/types.ts').SessionIsolationSpec;
    readonly cleanup: () => Promise<void>;
  }> => {
    let launchEnv: Record<string, string | undefined> = baseEnv;
    let extraArgs: string[] = [];
    let agentDir: string | undefined;
    let launchIsolation: import('../daemon/types.ts').SessionIsolationSpec | undefined;
    const cleanups: (() => Promise<void>)[] = [];

    const boundProvider = host.boundProvider?.(profile.id, sessionId);
    if (boundProvider && host.ensureProviderProxy) {
      try {
        const scope = buildProviderProxyScope(profile.id, sessionId);
        const proxy = await host.ensureProviderProxy(scope);
        const adapted = await preparePiProviderRuntime({
          provider: boundProvider,
          proxyOrigin: proxy.origin,
          proxyToken: proxy.token,
          storageDir: host.storageRoot,
          baseEnv,
          proxyScope: scope,
        });
        if (adapted) {
          launchEnv = adapted.env;
          extraArgs = [...adapted.args];
          agentDir = adapted.env.PI_CODING_AGENT_DIR;
          const savedPref = host.globalState.get<PiPreferredModel>(modelKey);
          const chosen = savedPref?.model ?? boundProvider.defaultModel ?? boundProvider.models[0]?.id;
          if (chosen) {
            host.onProviderModelSelected?.(boundProvider.id, chosen, {
              backendId: profile.id,
              ...(sessionId ? { sessionId } : {}),
            });
          }
        }
      } catch (error) {
        host.log(`准备服务商 ${boundProvider.name} 的 Pi 配置失败：${error instanceof Error ? error.message : String(error)}`);
      }
    } else if (host.prepareAccountLaunch) {
      try {
        const accountPatch = await host.prepareAccountLaunch(profile.id, launchEnv, sessionId);
        if (accountPatch) {
          launchEnv = accountPatch.env;
          agentDir = accountPatch.configDir;
          launchIsolation = accountPatch.isolation;
        }
      } catch (error) {
        host.log(`准备 Pi 官方账号环境失败：${error instanceof Error ? error.message : String(error)}`);
        if (isCustomIsolatedAccountTarget(host, profile.id, sessionId)) {
          throw error;
        }
      }
    }

    const browserSessionId = buildBrowserSessionScope(profile.id, sessionId || `new-${randomUUID().slice(0, 8)}`);
    const { prepared } = await prepareBackendExtensions(host, profile, 'Pi 的 Skills/MCP 挂载', {
      browserSessionId,
    });
    if (prepared?.extraArgs.length) {
      extraArgs = [...extraArgs, ...prepared.extraArgs];
    }
    if (prepared?.cleanup) {
      cleanups.push(prepared.cleanup);
    }

    const cleanup = createOnceCleanup(async () => {
      await Promise.all(cleanups.map((fn) => fn().catch(() => undefined)));
    });
    return {
      env: launchEnv,
      extraArgs,
      ...(agentDir ? { agentDir } : {}),
      ...(launchIsolation ? { isolation: launchIsolation } : {}),
      cleanup,
    };
  };

  const spawnSession: PiSessionSpawner = async (params) => {
    const executablePath = activeExecutable;
    if (!executablePath) throw new Error(t('notConnected'));
    const baseEnv = host.processEnv();
    const cfg = await buildLaunchConfig(params.sessionId, baseEnv);
    const trackedAgentDirKeys = new Set<string>();
    if (params.sessionId && cfg.agentDir) {
      sessionAgentDirs.set(params.sessionId, cfg.agentDir);
      trackedAgentDirKeys.add(params.sessionId);
    }
    const clearSessionAgentDirs = (): void => {
      if (!cfg.agentDir) return;
      for (const key of trackedAgentDirKeys) {
        if (sessionAgentDirs.get(key) === cfg.agentDir) {
          sessionAgentDirs.delete(key);
        }
      }
    };
    activeCleanups.track(cfg.cleanup);

    let disposed = false;
    const conn = new PiConnection({
      command: executablePath,
      extraArgs: cfg.extraArgs,
      cwd: params.cwd,
      env: cfg.env,
      ...(cfg.isolation ? { isolation: cfg.isolation } : {}),
      log: host.log,
      onStderr: (line) => host.runtimeLog(line, 'stderr'),
      trace,
      onEvent: params.onEvent,
      onUiRequest: params.onUiRequest,
      onUiNotify: params.onUiNotify,
      onExit: (code, signal, stderr) => {
        activeConnections.delete(conn);
        clearSessionAgentDirs();
        void activeCleanups.release(cfg.cleanup);
        if (!disposed) {
          params.onExit(code, signal, stderr);
        }
      },
    });
    activeConnections.add(conn);

    try {
      await conn.start();
      host.log(`已为 Pi 会话启动独立进程（cwd=${params.cwd}）：${executablePath} --mode rpc ${cfg.extraArgs.join(' ')}`);
      const initialState = await conn.request<PiRpcState>('get_state', {}, STARTUP_PROBE_TIMEOUT_MS);
      if (initialState?.sessionId && cfg.agentDir) {
        sessionAgentDirs.set(initialState.sessionId, cfg.agentDir);
        trackedAgentDirKeys.add(initialState.sessionId);
      }
      return {
        link: conn,
        initialState,
        dispose: async () => {
          disposed = true;
          activeConnections.delete(conn);
          clearSessionAgentDirs();
          await conn.dispose();
          await activeCleanups.release(cfg.cleanup);
        },
      };
    } catch (error) {
      disposed = true;
      activeConnections.delete(conn);
      clearSessionAgentDirs();
      await conn.dispose().catch(() => undefined);
      await activeCleanups.release(cfg.cleanup);
      throw error;
    }
  };

  const start = async (): Promise<void> => {
    if (!host.isWorkspaceTrusted()) {
      setStatus({ kind: 'untrusted' });
      return;
    }
    if (activeExecutable && status.kind === 'connected') return;
    const current = ++generation;
    const configuredPath = host.managedExecutable?.(profile.id) || host.settings.get<string>('pi.path', '');
    const baseEnv = host.processEnv();
    const cmdSpec = commandSpecForProfile(profile, '', '', '', configuredPath);

    const resolved = await resolveCachedBackendExecutable({
      host,
      profileId: profile.id,
      cmdSpec,
      env: baseEnv,
      isCurrent: () => current === generation,
      setStatus,
      locate: () => locatePi({ configuredPath, env: baseEnv, platform: process.platform }),
      notFoundLog: (invalid) => `找不到 Pi 命令${invalid ? `（配置路径无效：${configuredPath}）` : ''}`,
      notFoundDetail: (invalid) => (invalid ? t('pi.invalidPath', configuredPath) : (profile.installHint ?? t('pi.hint'))),
    });
    if (!resolved) return;

    const { command: executablePath, version } = resolved;
    setStatus({ kind: 'starting', ...(version ? { version } : {}) });
    activeExecutable = executablePath;

    // 启动时做一次轻量模型/命令目录探测后立刻释放探测子进程，后续所有会话按需独占各自 pi --mode rpc 子进程
    let probeCfg: Awaited<ReturnType<typeof buildLaunchConfig>>;
    try {
      probeCfg = await buildLaunchConfig(undefined, baseEnv);
    } catch (error) {
      if (current !== generation) return;
      const message = error instanceof Error ? error.message : String(error);
      host.log(`启动 Pi 失败：${message}`);
      activeExecutable = undefined;
      setStatus({ kind: 'failed', message });
      return;
    }
    if (current !== generation) {
      await probeCfg.cleanup();
      return;
    }
    const probeConn = new PiConnection({
      command: executablePath,
      extraArgs: probeCfg.extraArgs,
      cwd: host.workspacePath(),
      env: probeCfg.env,
      log: host.log,
      onStderr: (line) => host.runtimeLog(line, 'stderr'),
      onEvent: () => undefined,
      onUiRequest: async () => ({ cancelled: true }),
      onUiNotify: () => undefined,
      onExit: () => undefined,
    });
    try {
      await probeConn.start();
      const initialState = await probeConn.request<PiRpcState>('get_state', {}, STARTUP_PROBE_TIMEOUT_MS);
      const [modelsRaw, commandsRaw] = await Promise.all([
        probeConn.request<unknown>('get_available_models', {}, STARTUP_PROBE_TIMEOUT_MS).catch(() => undefined),
        probeConn.request<unknown>('get_commands', {}, STARTUP_PROBE_TIMEOUT_MS).catch(() => undefined),
      ]);
      await probeConn.dispose().catch(() => undefined);
      await probeCfg.cleanup();
      if (current !== generation) return;
      setStatus({ kind: 'connected', version, newerThanTested: false });
      controller.setSpawner(spawnSession, { initialState, modelsRaw, commandsRaw });
    } catch (error) {
      await probeConn.dispose().catch(() => undefined);
      await probeCfg.cleanup();
      if (current !== generation) return;
      const message =
        error instanceof PiTimeoutError
          ? t('pi.initTimeout', STARTUP_PROBE_TIMEOUT_MS / 1000)
          : error instanceof Error
            ? error.message
            : String(error);
      host.log(`启动 Pi 失败：${message}`);
      activeExecutable = undefined;
      setStatus({ kind: 'failed', message });
    }
  };

  const stopConnection = async (): Promise<void> => {
    generation++;
    activeExecutable = undefined;
    controller.setSpawner(undefined);
    const conns = [...activeConnections];
    activeConnections.clear();
    sessionAgentDirs.clear();
    await Promise.all(conns.map((c) => c.dispose().catch(() => undefined)));
    await activeCleanups.releaseAll();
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
