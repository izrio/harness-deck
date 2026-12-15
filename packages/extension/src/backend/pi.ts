/**
 * Pi Coding Agent 原生底层生命周期管理：
 * 查找本机 `pi` 命令，准备第三方服务商代理配置（`models.json` + `PI_CODING_AGENT_DIR`）与 `--skill` 挂载参数，
 * 以 `pi --mode rpc` 启动长驻子进程，接管 NDJSON 双向通信并挂载 `PiController`。
 */
import type { RuntimeStatus } from '@harness-deck/shared';
import { buildProviderProxyScope } from '../accounts/SessionIsolationStore.ts';
import type { StoredSession } from '../acp/AcpController.ts';
import { t } from '../i18n.ts';
import { PiConnection, PiTimeoutError } from '../pi/connection.ts';
import { locatePi } from '../pi/locate.ts';
import { PiController, type PiPreferredModel, type PiRpcState, type PiSessionSpawner } from '../pi/PiController.ts';
import { resolvePiAgentDir } from '../pi/sessions.ts';
import { preparePiProviderRuntime } from '../providers/ProviderRuntime.ts';
import { verifyExecutableFile } from '../runtime/locate.ts';
import { commandSpecForProfile } from './envCache.ts';
import type { BackendHost } from './host.ts';
import { probeCommandVersion } from './npmManager.ts';
import type { BackendProfile, RunningBackend } from './types.ts';

const TRACE_LIMIT = 4_000;
const STARTUP_PROBE_TIMEOUT_MS = 15_000;

export function createPiBackend(
  profile: Extract<BackendProfile, { kind: 'pi' }>,
  host: BackendHost,
): RunningBackend {
  const state = host.workspaceState;
  const key = (name: string) => host.stateKey(`pi.${name}`);
  const modelKey = `harnessDeck.${profile.id}.model`;
  const sessionModelsKey = `harnessDeck.sessionModels.${profile.id}`;
  let status: RuntimeStatus = { kind: 'idle' };
  let generation = 0;
  let activeExecutable: string | undefined;
  const activeConnections = new Set<PiConnection>();
  const activeCleanups = new Set<() => Promise<void>>();
  const sessionAgentDirs = new Map<string, string>();

  const common = host.controllerOptions();
  const controller = new PiController({
    ...common,
    workspacePath: host.workspacePath(),
    restartRuntime: () => void restart(),
    loadActiveSessionId: () => state.get<string>(key('activeSessionId')),
    saveActiveSessionId: (sessionId) => void state.update(key('activeSessionId'), sessionId),
    loadSessions: () => state.get<StoredSession[]>(key('sessions')),
    saveSessions: (sessions) => void state.update(key('sessions'), [...sessions]),
    loadPreferredModel: () => host.globalState.get<PiPreferredModel>(modelKey),
    savePreferredModel: (preferred) => void host.globalState.update(modelKey, preferred),
    loadSessionModels: () => host.globalState.get<Record<string, PiPreferredModel>>(sessionModelsKey),
    saveSessionModels: (models) => void host.globalState.update(sessionModelsKey, models),
    loadOpenTabs: () => state.get<string[]>(key('openTabs')),
    saveOpenTabs: (ids) => void state.update(key('openTabs'), [...ids]),
    piAgentDir: (sessionId) =>
      (sessionId ? sessionAgentDirs.get(sessionId) : undefined) ??
      host.resolveAccountConfigDir?.(profile.id, sessionId) ??
      resolvePiAgentDir(host.processEnv()),
    ...(profile.signInHint ? { signInHint: profile.signInHint } : {}),
    boundProvider: (sessionId) => host.boundProvider?.(profile.id, sessionId),
    ...(host.onProviderModelSelected
      ? {
          onProviderModelSelected: (providerId: string, model: string, sessionId?: string) =>
            host.onProviderModelSelected?.(providerId, model, {
              backendId: profile.id,
              ...(sessionId ? { sessionId } : {}),
            }),
        }
      : {}),
  });

  const setStatus = (next: RuntimeStatus): void => {
    status = next;
    controller.setRuntimeStatus(next);
    host.onStatus(next);
  };

  const buildLaunchConfig = async (
    sessionId: string | undefined,
    baseEnv: Record<string, string | undefined>,
  ): Promise<{
    readonly env: Record<string, string | undefined>;
    readonly extraArgs: string[];
    readonly agentDir?: string;
    readonly cleanup: () => Promise<void>;
  }> => {
    let launchEnv: Record<string, string | undefined> = baseEnv;
    let extraArgs: string[] = [];
    let agentDir: string | undefined;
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
        }
      } catch (error) {
        host.log(`准备 Pi 官方账号环境失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }

    if (host.prepareBackendLaunch) {
      try {
        const prepared = await host.prepareBackendLaunch(profile);
        if (prepared.extraArgs.length > 0) {
          extraArgs = [...extraArgs, ...prepared.extraArgs];
        }
        if (prepared.cleanup) {
          cleanups.push(prepared.cleanup);
        }
      } catch (error) {
        host.log(`准备 Pi 的 Skills/MCP 挂载失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }

    let cleaned = false;
    const cleanup = async (): Promise<void> => {
      if (cleaned) return;
      cleaned = true;
      await Promise.all(cleanups.map((fn) => fn().catch(() => undefined)));
    };
    return {
      env: launchEnv,
      extraArgs,
      ...(agentDir ? { agentDir } : {}),
      cleanup,
    };
  };

  const spawnSession: PiSessionSpawner = async (params) => {
    const executablePath = activeExecutable;
    if (!executablePath) throw new Error(t('notConnected'));
    const baseEnv = host.processEnv();
    const cfg = await buildLaunchConfig(params.sessionId, baseEnv);
    if (params.sessionId && cfg.agentDir) {
      sessionAgentDirs.set(params.sessionId, cfg.agentDir);
    }
    activeCleanups.add(cfg.cleanup);

    let disposed = false;
    const conn = new PiConnection({
      command: executablePath,
      extraArgs: cfg.extraArgs,
      cwd: params.cwd,
      env: cfg.env,
      log: host.log,
      onStderr: (line) => host.runtimeLog(line, 'stderr'),
      trace: (direction, line) => {
        if (!host.settings.get<boolean>('backendTrace', false)) return;
        host.runtimeLog(
          `${direction === 'in' ? '←' : '→'} ${line.length > TRACE_LIMIT ? `${line.slice(0, TRACE_LIMIT)}…(${line.length})` : line}`,
          'stdout',
        );
      },
      onEvent: params.onEvent,
      onUiRequest: params.onUiRequest,
      onUiNotify: params.onUiNotify,
      onExit: (code, signal, stderr) => {
        activeConnections.delete(conn);
        activeCleanups.delete(cfg.cleanup);
        void cfg.cleanup();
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
      }
      return {
        link: conn,
        initialState,
        dispose: async () => {
          disposed = true;
          activeConnections.delete(conn);
          activeCleanups.delete(cfg.cleanup);
          await conn.dispose();
          await cfg.cleanup();
        },
      };
    } catch (error) {
      disposed = true;
      activeConnections.delete(conn);
      activeCleanups.delete(cfg.cleanup);
      await conn.dispose().catch(() => undefined);
      await cfg.cleanup();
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
    const configuredPath = host.settings.get<string>('pi.path', '');
    const baseEnv = host.processEnv();
    const cmdSpec = commandSpecForProfile(profile, '', '', '', configuredPath);

    const cached = host.getCachedExecutable?.(profile.id, cmdSpec);
    let verifiedStat = cached ? await verifyExecutableFile(cached.command, process.platform) : undefined;
    if (current !== generation) return;

    let executablePath = verifiedStat?.command;
    if (!executablePath) {
      if (cached) host.setCachedExecutable?.(profile.id, cmdSpec, undefined);
      setStatus({ kind: 'locating' });
      const located = await locatePi({
        configuredPath,
        env: baseEnv,
        platform: process.platform,
      });
      if (current !== generation) return;
      if (located.kind === 'notFound') {
        host.log(`找不到 Pi 命令${located.configuredPathInvalid ? `（配置路径无效：${configuredPath}）` : ''}`);
        host.setCachedExecutable?.(profile.id, cmdSpec, undefined);
        const detail = located.configuredPathInvalid
          ? t('pi.invalidPath', configuredPath)
          : (profile.installHint ?? t('pi.hint'));
        setStatus({ kind: 'notInstalled', detail });
        return;
      }
      executablePath = located.command;
      verifiedStat = await verifyExecutableFile(executablePath, process.platform);
      if (current !== generation) return;
    }

    let version = cached?.version ?? '';
    if (!version) {
      version = (await probeCommandVersion(executablePath, baseEnv, process.platform)) ?? '';
    }
    if (current !== generation) return;

    host.setCachedExecutable?.(profile.id, cmdSpec, {
      command: executablePath,
      ...(version ? { version } : {}),
      ...(verifiedStat ? { mtimeMs: verifiedStat.mtimeMs, size: verifiedStat.size } : {}),
    });

    setStatus({ kind: 'starting', ...(version ? { version } : {}) });
    activeExecutable = executablePath;

    // 启动时做一次轻量模型/命令目录探测后立刻释放探测子进程，后续所有会话按需独占各自 pi --mode rpc 子进程
    const probeCfg = await buildLaunchConfig(undefined, baseEnv);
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
    const cleanups = [...activeCleanups];
    activeCleanups.clear();
    await Promise.all(conns.map((c) => c.dispose().catch(() => undefined)));
    await Promise.all(cleanups.map((fn) => fn().catch(() => undefined)));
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
