/**
 * 脱离 IDE 的独立守护进程模式（HD-28）：
 * - 通过 `--headless-server <configRoot> <projectPath>` 启动常驻无头宿主与 HTTP/WS 远程桥接
 * - 使用单实例锁 + 运行状态文件（`headless-server.json`）支持 `status` / `stop` 查看与启停
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import type { RemoteRouteKind, RemoteScope, RemoteState } from '@harness-deck/shared';
import { renderAsciiQrHint } from '../cli/serviceTemplates.ts';
import { createHarnessHostRuntime, type HarnessHostRuntime } from '../host/HarnessHostRuntime.ts';
import type { HostPlatform } from '../host/HostPlatform.ts';
import { noWorkbench, type Workbench } from '../vm/workbench.ts';
import { searchWorkspaceFiles } from '../workbench/workspaceFiles.ts';
import { FileKeyValueStore, FileSettingsStore, workspaceStateFilePath } from './fileStores.ts';
import {
  resolveLocalSharedDir,
  SyncedKeyValueStore,
  SyncedSettingsStore,
} from '../storage/localSharedSync.ts';
import { acquireSchedulerLock } from './schedulerLock.ts';

export type HeadlessTunnelMode = 'none' | 'quick' | 'tailscale' | 'relay';

export interface HeadlessServerOptions {
  readonly configRoot: string;
  readonly projectPath: string;
  readonly port?: number;
  readonly bindHost?: string;
  readonly webviewDistRoot?: string;
  readonly generatePairingOnStart?: boolean;
  /** 配对默认作用域：普通模式为 `operate`，云端无头宿主（`--cloud` / `--scope owner`）使用 `owner`。 */
  readonly scope?: RemoteScope;
  /** 启动时自动开启的公网入口类型。 */
  readonly tunnel?: HeadlessTunnelMode;
  /** 自定义公网入口 URL（如 Named Cloudflare Tunnel / frp / 反代域名）。 */
  readonly publicUrl?: string;
  /** 自建中转服务地址（如 https://halo.example.com）。 */
  readonly relayUrl?: string;
  /** 自建中转服务接入密钥（也可通过环境变量 `HALO_RELAY_TOKEN` 提供）。 */
  readonly relayToken?: string;
  /** 自建中转可选隧道 ID（多机子域名模式）。 */
  readonly relayTunnelId?: string;
  /** 可选静态 Bearer Token（供 CLI/API 认证；缺省回退环境变量 `HALO_SERVER_TOKEN`）。 */
  readonly token?: string;
  /** 以单行 JSON 格式输出启动连接摘要（适合脚本与 CI 集成）。 */
  readonly json?: boolean;
  readonly log?: (line: string) => void;
}

export interface HeadlessServerConnectionSummary {
  readonly pid: number;
  readonly configRoot: string;
  readonly projectPath: string;
  readonly localUrl: string;
  readonly port?: number;
  readonly bindHost: string;
  readonly routeKind: RemoteRouteKind;
  readonly scope: RemoteScope;
  readonly publicUrl?: string;
  readonly pairingUrl?: string;
  readonly pairingCode?: string;
  readonly tokenConfigured: boolean;
}

export interface HeadlessServerStatus {
  readonly running: boolean;
  readonly pid?: number;
  readonly port?: number;
  readonly projectPath?: string;
  readonly startedAt?: number;
  readonly pairingUrl?: string;
}

export interface HeadlessServerHandle {
  readonly runtime: HarnessHostRuntime;
  readonly summary: HeadlessServerConnectionSummary;
  readonly getState: () => RemoteState | undefined;
  readonly stop: () => Promise<void>;
}

function serverLockDir(configRoot: string): string {
  return join(configRoot, 'headless-server-lock');
}

function serverInfoPath(configRoot: string): string {
  return join(configRoot, 'headless-server.json');
}

function resolveDefaultWebviewRoot(): string | undefined {
  if (typeof __dirname === 'string') return join(__dirname, 'webview');
  if (process.argv[1]) return join(dirname(process.argv[1]), 'webview');
  return undefined;
}

export async function readHeadlessServerStatus(configRoot: string): Promise<HeadlessServerStatus> {
  try {
    const raw = await readFile(serverInfoPath(configRoot), 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const pid = typeof parsed.pid === 'number' ? parsed.pid : undefined;
    if (!pid) return { running: false };
    try {
      process.kill(pid, 0);
    } catch {
      return { running: false };
    }
    return {
      running: true,
      pid,
      ...(typeof parsed.port === 'number' ? { port: parsed.port } : {}),
      ...(typeof parsed.projectPath === 'string' ? { projectPath: parsed.projectPath } : {}),
      ...(typeof parsed.startedAt === 'number' ? { startedAt: parsed.startedAt } : {}),
      ...(typeof parsed.pairingUrl === 'string' ? { pairingUrl: parsed.pairingUrl } : {}),
    };
  } catch {
    return { running: false };
  }
}

export async function stopHeadlessServer(configRoot: string): Promise<boolean> {
  const status = await readHeadlessServerStatus(configRoot);
  if (!status.running || !status.pid) return false;
  try {
    process.kill(status.pid, 'SIGTERM');
    return true;
  } catch {
    return false;
  }
}

export async function runHeadlessServer(options: HeadlessServerOptions): Promise<HeadlessServerHandle | undefined> {
  const { configRoot, projectPath } = options;
  const log = options.log ?? (() => undefined);
  await mkdir(join(configRoot, 'storage'), { recursive: true });
  await mkdir(serverLockDir(configRoot), { recursive: true });

  const lock = await acquireSchedulerLock(serverLockDir(configRoot));
  if (!lock) {
    log('another headless server is already running');
    return undefined;
  }

  const pairingScope: RemoteScope = options.scope ?? 'operate';
  const effectiveToken = options.token?.trim() || process.env.HALO_SERVER_TOKEN?.trim() || undefined;
  let activeRouteKind: RemoteRouteKind = 'lan';
  let activePublicUrl: string | undefined;

  let globalState: FileKeyValueStore | undefined;
  let workspaceState: FileKeyValueStore | undefined;
  let settings: FileSettingsStore | undefined;
  let syncedGlobalState: SyncedKeyValueStore | undefined;
  let syncedSettings: SyncedSettingsStore | undefined;
  let runtime: ReturnType<typeof createHarnessHostRuntime> | undefined;

  const writeServerInfo = async (): Promise<void> => {
    const curState = runtime?.getRemoteState?.();
    await writeFile(
      serverInfoPath(configRoot),
      JSON.stringify(
        {
          pid: process.pid,
          projectPath,
          startedAt: Date.now(),
          ...(curState?.port !== undefined ? { port: curState.port } : {}),
          ...(curState?.pairing?.url ? { pairingUrl: curState.pairing.url } : {}),
        },
        null,
        2,
      ),
      { encoding: 'utf8', mode: 0o600 },
    );
  };

  try {
  globalState = await FileKeyValueStore.open(join(configRoot, 'global-state.json'), { watchExternal: true });
  workspaceState = await FileKeyValueStore.open(workspaceStateFilePath(configRoot, projectPath));
  settings = await FileSettingsStore.open(join(configRoot, 'settings.json'));
  const sharedSyncRoot = resolveLocalSharedDir();
  if (sharedSyncRoot) {
    syncedGlobalState = new SyncedKeyValueStore({ localStore: globalState, sharedDir: sharedSyncRoot, log });
    syncedSettings = new SyncedSettingsStore({
      sharedDir: sharedSyncRoot,
      log,
      adapter: {
        store: settings,
        localState: globalState,
        getExplicit: (key) => settings!.getExplicit(key),
        applyExternal: (key, value) => settings!.applyExternalUpdate(key, value),
      },
    });
  }
  const secrets = new Map<string, string>();

  // 独立守护进程复用 FileKeyValueStore，但提供显式环境变量兜底密钥读取（HD-28）
  const secretKeyFallback = (key: string): string | undefined => {
    const digest = createHash('sha256').update(key).digest('hex').slice(0, 8).toUpperCase();
    return process.env[`HARNESS_DECK_SECRET_${digest}`] ?? secrets.get(key);
  };

  const headlessWorkbench: Workbench = {
    ...noWorkbench,
    readFile: async (path) => {
      try {
        return await readFile(path, 'utf8');
      } catch {
        return undefined;
      }
    },
    writeFile: async (path, content) => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content, 'utf8');
    },
    deleteFile: async (path) => {
      await rm(path, { force: true });
    },
    findFiles: async (query) => {
      try {
        const res = await searchWorkspaceFiles(projectPath, query, { maxResults: 50 });
        return [...res.items];
      } catch {
        return [];
      }
    },
  };

  const webviewDistRoot = options.webviewDistRoot ?? resolveDefaultWebviewRoot();
  const platform: HostPlatform = {
    hostKind: 'jetbrains',
    extensionVersion: 'headless-server',
    storageRoot: join(configRoot, 'storage'),
    ...(sharedSyncRoot ? { sharedSyncRoot } : {}),
    ...(webviewDistRoot ? { webviewDistRoot } : {}),
    schedulerLockDir: sharedSyncRoot ?? configRoot,
    globalState: syncedGlobalState ?? globalState,
    workspaceState,
    settings: syncedSettings ?? settings,
    secrets: {
      get: async (key) => secretKeyFallback(key),
      store: async (key, value) => void secrets.set(key, value),
      delete: async (key) => void secrets.delete(key),
      onDidChange: () => () => undefined,
    },
    workbench: headlessWorkbench,
    envLanguage: () => 'en',
    isWorkspaceTrusted: () => true,
    onDidGrantWorkspaceTrust: () => () => undefined,
    isWindowFocused: () => false,
    workspaceFolders: () => [{ name: projectPath.split(/[\\/]/u).pop() ?? projectPath, path: projectPath }],
    postToWebview: () => undefined,
    isWebviewVisible: () => false,
    focusChatView: async () => undefined,
    openWorkbenchPanel: () => undefined,
    log,
    runtimeLog: (line, stream) => log(`[${stream}] ${line}`),
    showLogs: () => undefined,
    openHostSettings: () => undefined,
    onStatusUpdate: () => undefined,
    openExternal: async () => false,
    resolveExternalOrigin: async (origin) => origin,
    writeClipboard: async () => undefined,
    showMessage: async () => undefined,
    pickQuickItem: async () => undefined,
    withCancellableProgress: async (_title, task) => task(() => undefined),
    pickOpenDialog: async () => [],
    openProjectWindow: async () => undefined,
    runInTerminal: async () => undefined,
  };

  runtime = createHarnessHostRuntime(platform, {
    ...(options.port !== undefined ? { remotePort: options.port } : {}),
    ...(options.bindHost ? { remoteBindHost: options.bindHost } : {}),
    ...(effectiveToken
      ? {
          controlPlaneToken: effectiveToken,
          remoteStaticToken: effectiveToken,
          remoteStaticScope: pairingScope,
        }
      : {}),
  });

  if (options.publicUrl?.trim()) {
    activePublicUrl = options.publicUrl.trim();
    await runtime.updateRemoteConfig?.({ tunnelUrl: activePublicUrl, scope: pairingScope });
    activeRouteKind = 'tunnel';
  } else if (pairingScope !== 'operate') {
    await runtime.updateRemoteConfig?.({ scope: pairingScope });
  }

  if (options.tunnel === 'quick') {
    const qt = await runtime.setQuickTunnelEnabled?.(true);
    if (qt?.status === 'running' && qt.url) {
      activeRouteKind = 'quick-tunnel';
      activePublicUrl = qt.url;
      if (!options.json) log(`quick tunnel ready: ${qt.url}`);
    } else if (!options.json) {
      log(`quick tunnel unavailable (${qt?.error ?? 'not installed'}), falling back to ${activeRouteKind}`);
    }
  } else if (options.tunnel === 'tailscale') {
    const ts = await runtime.configureTailscaleServe?.(true);
    if (ts?.ok) {
      activeRouteKind = 'tailscale';
      activePublicUrl = runtime.getRemoteState?.().tailscale?.serveUrl ?? activePublicUrl;
    } else if (!options.json) {
      log(`tailscale serve unavailable (${ts?.error ?? 'failed'}), falling back to ${activeRouteKind}`);
    }
  } else if (options.tunnel === 'relay' || options.relayUrl?.trim()) {
    const relayUrl = options.relayUrl?.trim();
    const relayToken = options.relayToken?.trim() ?? process.env.HALO_RELAY_TOKEN?.trim();
    const relayTunnelId = options.relayTunnelId?.trim();
    if (relayUrl || relayToken !== undefined || relayTunnelId !== undefined) {
      await runtime.updateRemoteRelayConfig?.({
        ...(relayUrl ? { serverUrl: relayUrl } : {}),
        ...(relayToken !== undefined ? { token: relayToken } : {}),
        ...(relayTunnelId !== undefined ? { tunnelId: relayTunnelId } : {}),
      });
    }
    const relayView = await runtime.setRemoteRelayEnabled?.(true);
    if (relayView?.status === 'connected' && relayView.publicUrl) {
      activeRouteKind = 'relay';
      activePublicUrl = relayView.publicUrl;
      if (!options.json) log(`self-hosted relay connected: ${relayView.publicUrl}`);
    } else if (!options.json) {
      log(`self-hosted relay unavailable (${relayView?.error ?? 'failed'}), falling back to ${activeRouteKind}`);
    }
  }

  if (options.generatePairingOnStart !== false) {
    await runtime.generateRemotePairing?.({ scope: pairingScope, routeKind: activeRouteKind });
  } else {
    runtime.handleWebviewMessage({ type: 'setRemoteEnabled', payload: { enabled: true } });
  }

  await writeServerInfo();
  } catch (err) {
    if (runtime) await runtime.dispose().catch(() => undefined);
    syncedSettings?.dispose();
    syncedGlobalState?.dispose();
    settings?.dispose();
    globalState?.dispose();
    workspaceState?.dispose();
    await rm(serverInfoPath(configRoot), { force: true }).catch(() => undefined);
    await lock.release().catch(() => undefined);
    throw err;
  }
  const activeRuntime = runtime!;
  const activeSettings = settings!;
  const activeGlobalState = globalState!;
  const activeWorkspaceState = workspaceState!;
  const state = activeRuntime.getRemoteState?.();
  const bindHost = options.bindHost?.trim() || state?.bindHost || '127.0.0.1';
  const displayHost = bindHost === '0.0.0.0' || bindHost === '::' ? '127.0.0.1' : bindHost;
  const formattedHost = displayHost.includes(':') ? `[${displayHost}]` : displayHost;
  const resolvedPort = state?.port ?? options.port;
  const localUrl = resolvedPort !== undefined ? `http://${formattedHost}:${resolvedPort}` : `http://${formattedHost}`;
  const summaryPublicUrl =
    activePublicUrl ??
    state?.relay?.publicUrl ??
    state?.quickTunnel?.url ??
    state?.tailscale?.serveUrl ??
    state?.tunnelUrl;

  const summary: HeadlessServerConnectionSummary = {
    pid: process.pid,
    configRoot,
    projectPath,
    localUrl,
    ...(resolvedPort !== undefined ? { port: resolvedPort } : {}),
    bindHost,
    routeKind: activeRouteKind,
    scope: pairingScope,
    ...(summaryPublicUrl ? { publicUrl: summaryPublicUrl } : {}),
    ...(state?.pairing?.url ? { pairingUrl: state.pairing.url } : {}),
    ...(state?.pairing?.code ? { pairingCode: state.pairing.code } : {}),
    tokenConfigured: Boolean(effectiveToken),
  };

  if (options.json) {
    log(JSON.stringify(summary));
  } else {
    log(`headless server listening on port ${String(resolvedPort ?? 'unknown')}`);
    log(`local URL: ${localUrl}`);
    if (summaryPublicUrl) {
      log(`public URL (${activeRouteKind}): ${summaryPublicUrl}`);
    }
    if (effectiveToken) {
      log('static auth token: configured');
    }
    if (state?.pairing?.url) {
      log(`pairing URL: ${state.pairing.url}`);
      if (state.pairing.code) {
        log(`pairing code: ${state.pairing.code}`);
      }
      const qrHint = renderAsciiQrHint(state.pairing.url);
      if (qrHint) {
        log(qrHint);
      }
    }
  }

  const onRefreshPairing = (): void => {
    void activeRuntime.generateRemotePairing?.({ scope: pairingScope, routeKind: activeRouteKind }).then(async (next) => {
      await writeServerInfo();
      if (next.pairing?.url && !options.json) {
        log(`refreshed pairing URL: ${next.pairing.url}`);
      }
    });
  };
  if (process.platform !== 'win32') {
    process.on('SIGUSR1', onRefreshPairing);
  }

  let stopped = false;
  const keepAlive = setInterval(() => undefined, 60_000);
  keepAlive.unref?.();

  return {
    runtime: activeRuntime,
    summary,
    getState: () => activeRuntime.getRemoteState?.(),
    stop: async () => {
      if (stopped) return;
      stopped = true;
      clearInterval(keepAlive);
      if (process.platform !== 'win32') {
        process.off('SIGUSR1', onRefreshPairing);
      }
      await activeRuntime.dispose();
      await Promise.allSettled([syncedSettings?.flush(), syncedGlobalState?.flush()]);
      syncedSettings?.dispose();
      syncedGlobalState?.dispose();
      activeSettings.dispose();
      activeGlobalState.dispose();
      activeWorkspaceState.dispose();
      await rm(serverInfoPath(configRoot), { force: true }).catch(() => undefined);
      await lock.release();
      log('headless server stopped');
    },
  };
}
