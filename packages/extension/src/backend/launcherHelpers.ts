/**
 * 底层启动器公共辅助函数：
 * 抽取 `backend/{acp,claude,codebuddy,codex,pi,zcode}.ts` 之间重复的状态键绑定、
 * 可执行文件缓存校验与版本探测、扩展清理跟踪与协议 trace 日志格式化。
 */
import type { ProviderConfig, RuntimeStatus } from '@harness-deck/shared';
import type { StoredSession } from '../acp/AcpController.ts';
import type { PreparedBackendLaunch } from '../extensions/mcpService.ts';
import { verifyExecutableFile, type ExecutableStat } from '../runtime/locate.ts';
import type { BackendHost } from './host.ts';
import { probeCommandVersion } from './npmManager.ts';
import type { BackendProfile } from './types.ts';

/** 排查日志里每条消息最多保留的字符数。 */
export const BACKEND_TRACE_LIMIT = 4_000;

/** 构造统一的底层协议收发日志回调（受 `harnessDeck.backendTrace` 控制）。 */
export function createBackendTraceLogger(
  host: Pick<BackendHost, 'settings' | 'runtimeLog'>,
): (direction: 'in' | 'out', line: string) => void {
  return (direction, line) => {
    if (!host.settings.get<boolean>('backendTrace', false)) return;
    host.runtimeLog(
      `${direction === 'in' ? '←' : '→'} ${line.length > BACKEND_TRACE_LIMIT ? `${line.slice(0, BACKEND_TRACE_LIMIT)}…(${line.length})` : line}`,
      'stdout',
    );
  };
}

/** 格式化子进程退出时的末尾 stderr 或退出码/信号。 */
export function formatExitDetail(
  stderr: string,
  code: number | null,
  signal: NodeJS.Signals | null,
): string {
  return stderr.split('\n').slice(-5).join('\n') || String(signal ?? code);
}

export interface CleanupTracker {
  track(cleanup?: () => Promise<void>): (() => Promise<void>) | undefined;
  release(cleanup?: () => Promise<void>): Promise<void>;
  releaseAll(): Promise<void>;
}

/** 追踪底层启动期间创建的临时挂载/配置清理回调，保证幂等释放与停止时兜底清理。 */
export function createCleanupTracker(): CleanupTracker {
  const pending = new Set<() => Promise<void>>();
  const release = async (cleanup?: () => Promise<void>): Promise<void> => {
    if (!cleanup) return;
    pending.delete(cleanup);
    await cleanup().catch(() => undefined);
  };
  return {
    track(cleanup) {
      if (!cleanup) return undefined;
      pending.add(cleanup);
      return cleanup;
    },
    release,
    async releaseAll() {
      await Promise.all([...pending].map((cleanup) => release(cleanup)));
    },
  };
}

/** 将单个清理函数包装为只执行一次且吞掉异常的安全清理器。 */
export function createOnceCleanup(cleanup?: () => Promise<void>): () => Promise<void> {
  let done = false;
  return async () => {
    if (done) return;
    done = true;
    await cleanup?.().catch(() => undefined);
  };
}

/** 安全调用 `host.prepareBackendLaunch`，自动记录错误并配合 generation/CleanupTracker 释放过期挂载。 */
export async function prepareBackendExtensions(
  host: Pick<BackendHost, 'prepareBackendLaunch' | 'log'>,
  profile: BackendProfile,
  failureLabel: string,
  options?: {
    readonly tracker?: CleanupTracker;
    readonly isCurrent?: () => boolean;
    readonly browserSessionId?: string;
  },
): Promise<{ readonly cancelled: boolean; readonly prepared?: PreparedBackendLaunch; readonly cleanup?: () => Promise<void> }> {
  if (!host.prepareBackendLaunch) return { cancelled: false };
  try {
    const prepared = await host.prepareBackendLaunch(
      profile,
      options?.browserSessionId ? { browserSessionId: options.browserSessionId } : undefined,
    );
    const cleanup = options?.tracker ? options.tracker.track(prepared.cleanup) : prepared.cleanup;
    if (options?.isCurrent && !options.isCurrent()) {
      if (options.tracker) {
        await options.tracker.release(cleanup);
      } else {
        await cleanup?.().catch(() => undefined);
      }
      return { cancelled: true };
    }
    return {
      cancelled: false,
      prepared,
      ...(cleanup ? { cleanup } : {}),
    };
  } catch (error) {
    host.log(`准备 ${failureLabel} 失败：${error instanceof Error ? error.message : String(error)}`);
    return { cancelled: false };
  }
}

export interface BackendStateBindingOptions<TModel> {
  readonly profileId: string;
  readonly workspacePrefix: string;
  readonly legacyWorkspacePrefix?: string;
  readonly modelKey?: string;
  readonly loadLegacyPreferredModel?: () => TModel | undefined;
  readonly includePermissions?: boolean;
  readonly permissionKey?: string;
  readonly perSessionProvider?: boolean;
  readonly signInHint?: string;
}

export interface BackendStateBindings<TModel> {
  readonly loadActiveSessionId: () => string | undefined;
  readonly saveActiveSessionId: (sessionId: string | undefined) => void;
  readonly loadSessions: () => readonly StoredSession[] | undefined;
  readonly saveSessions: (sessions: readonly StoredSession[]) => void;
  readonly loadOpenTabs: () => readonly string[] | undefined;
  readonly saveOpenTabs: (sessionIds: readonly string[]) => void;
  readonly loadPreferredModel: () => TModel | undefined;
  readonly savePreferredModel: (preferred: TModel) => void;
  readonly loadSessionModels: () => Readonly<Record<string, TModel>> | undefined;
  readonly saveSessionModels: (models: Readonly<Record<string, TModel>>) => void;
  readonly loadPreferredPermission?: () => string | undefined;
  readonly savePreferredPermission?: (mode: string) => void;
  readonly loadSessionPermissions?: () => Readonly<Record<string, string>> | undefined;
  readonly saveSessionPermissions?: (modes: Readonly<Record<string, string>>) => void;
  readonly loadModelContextWindows?: () => Readonly<Record<string, number>> | undefined;
  readonly saveModelContextWindows?: (windows: Readonly<Record<string, number>>) => void;
  readonly signInHint?: string;
  readonly boundProvider: (sessionId?: string) => ProviderConfig | undefined;
  readonly providerSignature?: (sessionId?: string) => string;
  readonly onProviderModelSelected?: (providerId: string, model: string, sessionId?: string) => void;
}

/** 构造所有底层控制器共用的持久化状态读写与服务商绑定回调。 */
export function createBackendStateBindings<TModel>(
  host: BackendHost,
  config: BackendStateBindingOptions<TModel>,
): BackendStateBindings<TModel> {
  const state = host.workspaceState;
  const key = (name: string) => host.stateKey(`${config.workspacePrefix}.${name}`);
  const legacyKey = config.legacyWorkspacePrefix
    ? (name: string) => host.stateKey(`${config.legacyWorkspacePrefix}.${name}`)
    : undefined;
  const modelKey = config.modelKey ?? `harnessDeck.${config.profileId}.model`;
  const sessionModelsKey = `harnessDeck.sessionModels.${config.profileId}`;
  const permissionKey = config.permissionKey ?? `harnessDeck.${config.profileId}.permission`;
  const sessionPermissionsKey = `harnessDeck.sessionPermissions.${config.profileId}`;
  const modelContextWindowsKey = `harnessDeck.modelContextWindows.${config.profileId}`;

  return {
    loadActiveSessionId: () =>
      state.get<string>(key('activeSessionId')) ??
      (legacyKey ? state.get<string>(legacyKey('activeSessionId')) : undefined),
    saveActiveSessionId: (sessionId) => void state.update(key('activeSessionId'), sessionId),
    loadSessions: () =>
      state.get<StoredSession[]>(key('sessions')) ??
      (legacyKey ? state.get<StoredSession[]>(legacyKey('sessions')) : undefined),
    saveSessions: (sessions) => void state.update(key('sessions'), [...sessions]),
    loadOpenTabs: () =>
      state.get<string[]>(key('openTabs')) ??
      (legacyKey ? state.get<string[]>(legacyKey('openTabs')) : undefined),
    saveOpenTabs: (ids) => void state.update(key('openTabs'), [...ids]),
    loadPreferredModel: () =>
      host.globalState.get<TModel>(modelKey) ?? config.loadLegacyPreferredModel?.(),
    savePreferredModel: (preferred) => void host.globalState.update(modelKey, preferred),
    loadSessionModels: () => host.globalState.get<Record<string, TModel>>(sessionModelsKey),
    saveSessionModels: (models) => void host.globalState.update(sessionModelsKey, models),
    loadModelContextWindows: () => host.globalState.get<Record<string, number>>(modelContextWindowsKey),
    saveModelContextWindows: (windows) => void host.globalState.update(modelContextWindowsKey, windows),
    ...(config.includePermissions
      ? {
          loadPreferredPermission: () => host.globalState.get<string>(permissionKey),
          savePreferredPermission: (mode: string) => void host.globalState.update(permissionKey, mode),
          loadSessionPermissions: () => host.globalState.get<Record<string, string>>(sessionPermissionsKey),
          saveSessionPermissions: (modes: Readonly<Record<string, string>>) =>
            void host.globalState.update(sessionPermissionsKey, modes),
        }
      : {}),
    ...(config.signInHint ? { signInHint: config.signInHint } : {}),
    boundProvider: config.perSessionProvider
      ? (sessionId?: string) => host.boundProvider?.(config.profileId, sessionId)
      : () => host.boundProvider?.(config.profileId),
    ...(config.perSessionProvider && host.providerSignature
      ? {
          providerSignature: (sessionId?: string) =>
            host.providerSignature!(config.profileId, sessionId),
        }
      : {}),
    ...(host.onProviderModelSelected
      ? {
          onProviderModelSelected: (providerId: string, model: string, sessionId?: string) =>
            host.onProviderModelSelected?.(providerId, model, {
              backendId: config.profileId,
              ...(sessionId ? { sessionId } : {}),
            }),
        }
      : {}),
  };
}

export type LocateExecutableOutcome =
  | { readonly kind: 'found'; readonly command: string }
  | { readonly kind: 'notFound'; readonly configuredPathInvalid?: boolean };

export interface ResolvedBackendExecutable {
  readonly command: string;
  readonly version: string;
  readonly verifiedStat?: ExecutableStat;
}

/**
 * 统一处理底层可执行文件的缓存校验、PATH/配置查找、版本号探测与 `notInstalled` 状态上报。
 * 被取消（generation 变更）或找不到命令时返回 `undefined`。
 */
export async function resolveCachedBackendExecutable(options: {
  readonly host: BackendHost;
  readonly profileId: string;
  readonly cmdSpec: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly isCurrent: () => boolean;
  readonly setStatus: (status: RuntimeStatus) => void;
  readonly locate: () => Promise<LocateExecutableOutcome>;
  readonly notFoundLog: (configuredPathInvalid?: boolean) => string;
  readonly notFoundDetail: (configuredPathInvalid?: boolean) => string;
  readonly probeVersion?: boolean;
  readonly onCacheHit?: (command: string) => void;
}): Promise<ResolvedBackendExecutable | undefined> {
  const { host, profileId, cmdSpec, env, isCurrent, setStatus } = options;
  const shouldProbeVersion = options.probeVersion !== false;

  const cached = host.getCachedExecutable?.(profileId, cmdSpec);
  let verifiedStat = cached ? await verifyExecutableFile(cached.command, process.platform) : undefined;
  if (!isCurrent()) return undefined;

  let executablePath = verifiedStat?.command;
  const cacheHit = Boolean(executablePath);
  if (!executablePath) {
    if (cached) host.setCachedExecutable?.(profileId, cmdSpec, undefined);
    setStatus({ kind: 'locating' });
    const located = await options.locate();
    if (!isCurrent()) return undefined;
    if (located.kind === 'notFound') {
      host.log(options.notFoundLog(located.configuredPathInvalid));
      host.setCachedExecutable?.(profileId, cmdSpec, undefined);
      setStatus({ kind: 'notInstalled', detail: options.notFoundDetail(located.configuredPathInvalid) });
      return undefined;
    }
    executablePath = located.command;
    verifiedStat = await verifyExecutableFile(executablePath, process.platform);
    if (!isCurrent()) return undefined;
  } else {
    options.onCacheHit?.(executablePath);
  }

  let version = cached?.version ?? '';
  if (shouldProbeVersion && !version) {
    version = (await probeCommandVersion(executablePath, env, process.platform)) ?? '';
    if (!isCurrent()) return undefined;
  }

  if (shouldProbeVersion || !cacheHit) {
    host.setCachedExecutable?.(profileId, cmdSpec, {
      command: executablePath,
      ...(version ? { version } : {}),
      ...(verifiedStat ? { mtimeMs: verifiedStat.mtimeMs, size: verifiedStat.size } : {}),
    });
  }

  return {
    command: executablePath,
    version,
    ...(verifiedStat ? { verifiedStat } : {}),
  };
}
