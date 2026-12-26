/**
 * ZCode 原生底层生命周期管理：
 * 查找本机 `zcode` CLI 运行时（显式配置时也支持 `.cjs`/`.js` 脚本），以 `app-server --stdio` 模式启动进程，
 * 接管 NDJSON 双向通信并挂载 `ZcodeController`。
 */
import type { RuntimeStatus } from '@harness-deck/shared';
import { buildProviderProxyScope } from '../accounts/SessionIsolationStore.ts';
import { buildBrowserSessionScope } from '../browser/BrowserMcpServer.ts';
import type { PreparedBackendLaunch } from '../extensions/mcpService.ts';
import { t } from '../i18n.ts';
import { prepareZcodeProviderRuntime } from '../providers/ProviderRuntime.ts';
import { ZcodeClosedError, ZcodeConnection, ZcodeTimeoutError } from '../zcode/connection.ts';
import { locateZcode, verifyZcodeTarget } from '../zcode/locate.ts';
import { ZcodeController, type ZcodePreferredModel } from '../zcode/ZcodeController.ts';
import { commandSpecForProfile } from './envCache.ts';
import { isCustomIsolatedAccountTarget, type BackendHost } from './host.ts';
import {
  createBackendStateBindings,
  createBackendTraceLogger,
  createCleanupTracker,
  formatExitDetail,
  prepareBackendExtensions,
} from './launcherHelpers.ts';
import { probeCommandVersion } from './npmManager.ts';
import type { BackendProfile, RunningBackend } from './types.ts';

const STARTUP_PROBE_TIMEOUT_MS = 30_000;

export function createZcodeBackend(
  profile: Extract<BackendProfile, { kind: 'zcode' }>,
  host: BackendHost,
): RunningBackend {
  let status: RuntimeStatus = { kind: 'idle' };
  let connection: ZcodeConnection | undefined;
  let latestPrepared: PreparedBackendLaunch | undefined;
  let generation = 0;
  const cleanups = createCleanupTracker();

  const common = host.controllerOptions();
  const controller = new ZcodeController({
    ...common,
    ...createBackendStateBindings<ZcodePreferredModel>(host, {
      profileId: profile.id,
      workspacePrefix: 'zcode',
      ...(profile.signInHint ? { signInHint: profile.signInHint } : {}),
    }),
    runtimeMcpServers: () =>
      common.runtimeMcpServers?.() ?? latestPrepared?.mcpServers ?? common.extensions?.().mcp.servers ?? [],
    isZcodeSettingsManaged: () => Boolean(latestPrepared?.zcodeSettingsPath),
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
    const configuredPath = host.managedExecutable?.(profile.id) || host.settings.get<string>('zcode.path', '');
    const baseEnv = host.processEnv();
    const cmdSpec = commandSpecForProfile(profile, '', configuredPath);

    setStatus({ kind: 'locating' });
    const located = await locateZcode({
      configuredPath,
      env: baseEnv,
      platform: process.platform,
      fallbackNodePath: process.execPath,
    });
    if (current !== generation) return;

    if (located.kind === 'notFound') {
      host.log(`找不到 ZCode 运行时${located.configuredPathInvalid ? `（配置路径无效：${configuredPath}）` : ''}`);
      host.setCachedExecutable?.(profile.id, cmdSpec, undefined);
      const detail = located.configuredPathInvalid
        ? t('zcode.invalidPath', configuredPath)
        : (profile.installHint ?? t('zcode.hint'));
      setStatus({ kind: 'notInstalled', detail });
      return;
    }

    const statMeta = await verifyZcodeTarget(located.targetPath, process.platform);
    if (current !== generation) return;

    const cached = host.getCachedExecutable?.(profile.id, cmdSpec);
    let version = cached?.version ?? '';
    if (!version && located.scriptArgs.length === 0) {
      version = (await probeCommandVersion(located.command, baseEnv, process.platform)) ?? '';
    }
    if (current !== generation) return;

    host.setCachedExecutable?.(profile.id, cmdSpec, {
      command: located.targetPath,
      ...(version ? { version } : {}),
      ...(statMeta ? { mtimeMs: statMeta.mtimeMs, size: statMeta.size } : {}),
    });

    setStatus({ kind: 'starting', ...(version ? { version } : {}) });
    let spawnEnv: Record<string, string | undefined> = { ...baseEnv, ...located.extraEnv };
    const boundProvider = host.boundProvider?.(profile.id);
    let launchIsolation: import('../daemon/types.ts').SessionIsolationSpec | undefined;
    if (boundProvider && host.ensureProviderProxy) {
      try {
        const proxyScope = buildProviderProxyScope(profile.id);
        const proxy = await host.ensureProviderProxy(proxyScope);
        if (current !== generation) return;
        const adapted = await prepareZcodeProviderRuntime({
          provider: boundProvider,
          proxyOrigin: proxy.origin,
          proxyToken: proxy.token,
          storageDir: host.storageRoot,
          baseEnv: spawnEnv,
          proxyScope,
        });
        if (current !== generation) return;
        if (adapted) spawnEnv = adapted.env;
      } catch (error) {
        host.log(`准备服务商 ${boundProvider.name} 的 ZCode 配置失败：${error instanceof Error ? error.message : String(error)}`);
      }
    } else if (host.prepareAccountLaunch) {
      try {
        const accountPatch = await host.prepareAccountLaunch(profile.id, spawnEnv);
        if (current !== generation) return;
        if (accountPatch) {
          spawnEnv = accountPatch.env;
          launchIsolation = accountPatch.isolation;
        }
      } catch (error) {
        const message = `准备 ZCode 官方账号环境失败：${error instanceof Error ? error.message : String(error)}`;
        host.log(message);
        if (isCustomIsolatedAccountTarget(host, profile.id)) {
          if (current === generation) setStatus({ kind: 'failed', message });
          return;
        }
      }
    }

    latestPrepared = undefined;
    const ext = await prepareBackendExtensions(host, profile, 'ZCode 扩展/MCP 配置', {
      tracker: cleanups,
      isCurrent: () => current === generation,
      browserSessionId: buildBrowserSessionScope(profile.id, 'default'),
    });
    if (ext.cancelled) return;
    latestPrepared = ext.prepared;
    const launchCleanup = ext.cleanup;
    if (latestPrepared?.zcodeSettingsPath) {
      spawnEnv = { ...spawnEnv, ZCODE_CLI_SETTINGS_FILE: latestPrepared.zcodeSettingsPath };
    }

    const spawnArgs = [...located.scriptArgs, 'app-server', '--stdio'];
    const conn = new ZcodeConnection({
      command: located.command,
      args: spawnArgs,
      cwd: host.workspacePath(),
      env: spawnEnv,
      ...(launchIsolation ? { isolation: launchIsolation } : {}),
      log: host.log,
      onStderr: (line) => host.runtimeLog(line, 'stderr'),
      trace,
      onNotification: (method, params) => controller.onNotification(method, params),
      onRequest: (method, params) => controller.onAgentRequest(method, params),
      onExit: (code, signal, stderr) => {
        void cleanups.release(launchCleanup);
        if (current !== generation) return;
        host.log(`ZCode 退出（${signal ?? code}）`);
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
      host.log(`已启动 ZCode：${located.command} ${spawnArgs.join(' ')}`);
      // 探测进程已可处理控制面消息（即使返回方法不存在等业务错误也说明 NDJSON 通道就绪）
      await conn.request('session/list', { limit: 1 }, STARTUP_PROBE_TIMEOUT_MS).catch((err: unknown) => {
        if (err instanceof ZcodeTimeoutError || !conn.running) throw err;
      });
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
        error instanceof ZcodeTimeoutError
          ? t('zcode.initTimeout', STARTUP_PROBE_TIMEOUT_MS / 1000)
          : error instanceof ZcodeClosedError && (error.code !== undefined || error.signal !== undefined)
            ? t('acp.exited', profile.name, formatExitDetail(error.stderr ?? '', error.code ?? null, error.signal ?? null))
            : error instanceof Error
              ? error.message
              : String(error);
      host.log(`启动 ZCode 失败：${message}`);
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
