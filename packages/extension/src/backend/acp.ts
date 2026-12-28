/**
 * ACP 底层：按设置里的命令启动代理（例如 `omp acp`），`initialize` 之后交给 AcpController。
 * 代理意外退出时显示失败和最后几行错误输出，可以从横幅里重试。
 */
import type { RuntimeStatus } from '@harness-deck/shared';
import { buildProviderProxyScope } from '../accounts/SessionIsolationStore.ts';
import { AcpController, type AcpInitialize, type AuthMethod, type PreferredModel } from '../acp/AcpController.ts';
import { AcpConnection, AcpTimeoutError } from '../acp/connection.ts';
import {
  detectAcpSkillMode,
  mcpServersForBackend,
  type AcpSkillInjectionMode,
  type PreparedBackendLaunch,
} from '../extensions/mcpService.ts';
import { skillsForBackend } from '../extensions/skillService.ts';
import { t } from '../i18n.ts';
import { prepareAcpProviderRuntime } from '../providers/ProviderRuntime.ts';
import {
  BrowserBridge,
  extractAuthUrlsFromOutput,
  extractUrlsFromPayload,
  formatUrlForLog,
  parseHttpUrl,
  resolveBrowserUrl,
  shouldEnableBrowserBridgeAsync,
} from '../runtime/browserBridge.ts';
import { extraSearchDirsForCommand, locateExecutable } from '../runtime/locate.ts';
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

/** 协议版本：ACP v1。 */
const PROTOCOL_VERSION = 1;
/** 启动握手最多等多久：设置里的命令不是 ACP 代理（不回复 initialize）时，不能一直停在「启动中」。 */
const INITIALIZE_TIMEOUT_MS = 30_000;
const PROCESS_PER_SESSION_FLAG = '--process-per-session';
const UNKNOWN_PROCESS_PER_SESSION_RE =
  /(?:flag provided but not defined|unknown flag|unrecognized option|unexpected argument)[^.\n]*process[-_]per[-_]session|process[-_]per[-_]session[^.\n]*(?:unknown|not defined|unexpected)/iu;

function mergeAcpAccountArgs(base: readonly string[], accountArgs: readonly string[]): string[] {
  const next = [...base];
  for (let i = 0; i < accountArgs.length; i += 1) {
    const arg = accountArgs[i]!;
    if (arg.startsWith('--') && arg !== PROCESS_PER_SESSION_FLAG) {
      const flagPrefix = `${arg}=`;
      const alreadySet = base.some((existing) => existing === arg || existing.startsWith(flagPrefix));
      const hasValue = i + 1 < accountArgs.length && !accountArgs[i + 1]!.startsWith('-');
      if (alreadySet) {
        if (hasValue) i += 1;
        continue;
      }
      next.push(arg);
      if (hasValue) {
        next.push(accountArgs[i + 1]!);
        i += 1;
      }
    } else if (!base.includes(arg)) {
      next.push(arg);
    }
  }
  return next;
}

export function createAcpBackend(profile: Extract<BackendProfile, { kind: 'acp' }>, host: BackendHost): RunningBackend {
  const modelKey = `harnessDeck.acp.${profile.id}.model`;
  let status: RuntimeStatus = { kind: 'idle' };
  let connection: AcpConnection | undefined;
  let browserBridge: BrowserBridge | undefined;
  let generation = 0;
  let disableProcessPerSession = false;
  let latestPrepared: PreparedBackendLaunch | undefined;
  const cleanups = createCleanupTracker();
  const opener = createAcpBrowserOpener(profile.name, host);
  const fallbackSkillMode: AcpSkillInjectionMode = (() => {
    const kind = detectAcpSkillMode(profile);
    return kind === 'claude' ? 'claude-meta' : kind === 'generic' ? 'prompt' : 'cli';
  })();

  const common = host.controllerOptions();
  const controller = new AcpController({
    ...common,
    ...createBackendStateBindings<PreferredModel>(host, {
      profileId: profile.id,
      workspacePrefix: `acp.${profile.id}`,
      // 模型选择按用户记（不分工作区）：换个项目打开，新对话也是上次选的模型；已有会话各自独立持久化
      modelKey,
      includePermissions: true,
      permissionKey: `harnessDeck.acp.${profile.id}.permission`,
      ...(profile.signInHint ? { signInHint: profile.signInHint } : {}),
    }),
    workspacePath: host.workspacePath(),
    backendId: profile.id,
    backendName: profile.name,
    restartRuntime: () => void restart(),
    authenticate: (methods, run) =>
      signIn(profile.name, methods, run, host, {
        onStart: () => opener.beginSignIn(),
        onEnd: () => opener.endSignIn(),
      }),
    singleSession: profile.singleSession === true,
    mcpServers: () =>
      mcpServersForBackend(
        common.runtimeMcpServers?.() ?? common.extensions?.().mcp.servers ?? latestPrepared?.mcpServers ?? [],
        profile.id,
      ),
    skillsContext: () => ({
      skills: skillsForBackend(common.extensions?.().skills.items ?? latestPrepared?.skills ?? [], profile.id),
      ...(latestPrepared?.skillBundleDir ? { bundleDir: latestPrepared.skillBundleDir } : {}),
      mode: latestPrepared?.skillMode ?? fallbackSkillMode,
    }),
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
    const env = host.processEnv(profile.env);
    const effectiveCommand = host.managedExecutable?.(profile.id) || profile.command;
    const cmdSpec = commandSpecForProfile({ ...profile, command: effectiveCommand });

    const resolved = await resolveCachedBackendExecutable({
      host,
      profileId: profile.id,
      cmdSpec,
      env,
      isCurrent: () => current === generation,
      setStatus,
      locate: () =>
        locateExecutable(effectiveCommand, {
          env,
          platform: process.platform,
          extraDirs: extraSearchDirsForCommand(effectiveCommand, env, process.platform),
        }),
      notFoundLog: () => `找不到 ${profile.name} 的命令 ${effectiveCommand}`,
      notFoundDetail: () => profile.installHint ?? t('acp.notFound', effectiveCommand),
      probeVersion: false,
      onCacheHit: (cmd) => host.log(`使用缓存的 ${profile.name} 命令路径：${cmd}`),
    });
    if (!resolved) return;

    const { command: executablePath, verifiedStat } = resolved;
    setStatus({ kind: 'starting' });
    let launchArgs: readonly string[] = profile.args;
    let launchEnv: Record<string, string | undefined> = env;
    const boundProvider = host.boundProvider?.(profile.id);
    let launchIsolation: import('../daemon/types.ts').SessionIsolationSpec | undefined;
    if (boundProvider && host.ensureProviderProxy) {
      try {
        const proxyScope = buildProviderProxyScope(profile.id);
        const proxy = await host.ensureProviderProxy(proxyScope);
        if (current !== generation) return;
        const adapted = await prepareAcpProviderRuntime({
          profile,
          provider: boundProvider,
          proxyOrigin: proxy.origin,
          proxyToken: proxy.token,
          storageDir: host.storageRoot,
          baseEnv: env,
          protocolGatewayEnabled: host.isProtocolGatewayEnabled?.() ?? false,
          proxyScope,
        });
        if (current !== generation) return;
        if (adapted) {
          launchArgs = adapted.args;
          launchEnv = adapted.env;
          const savedPref = host.globalState.get<PreferredModel>(modelKey);
          const chosen = savedPref?.model ?? boundProvider.defaultModel ?? boundProvider.models[0]?.id;
          if (chosen) host.onProviderModelSelected?.(boundProvider.id, chosen, { backendId: profile.id });
        }
      } catch (error) {
        host.log(`准备服务商 ${boundProvider.name} 的 ${profile.name} 配置失败：${error instanceof Error ? error.message : String(error)}`);
      }
    } else if (host.prepareAccountLaunch) {
      try {
        const accountPatch = await host.prepareAccountLaunch(profile.id, launchEnv);
        if (current !== generation) return;
        if (accountPatch) {
          launchEnv = accountPatch.env;
          launchIsolation = accountPatch.isolation;
          if (accountPatch.extraArgs?.length) {
            launchArgs = mergeAcpAccountArgs(launchArgs, accountPatch.extraArgs);
          }
        }
      } catch (error) {
        const message = `准备 ${profile.name} 官方账号环境失败：${error instanceof Error ? error.message : String(error)}`;
        host.log(message);
        if (isCustomIsolatedAccountTarget(host, profile.id)) {
          if (current === generation) setStatus({ kind: 'failed', message });
          return;
        }
      }
    }
    if (disableProcessPerSession) {
      launchArgs = launchArgs.filter((arg) => arg !== PROCESS_PER_SESSION_FLAG);
    }

    const ext = await prepareBackendExtensions(host, profile, `${profile.name} 的 Skills/MCP 挂载`, {
      tracker: cleanups,
      isCurrent: () => current === generation,
    });
    if (ext.cancelled) return;
    if (ext.prepared) {
      latestPrepared = ext.prepared;
      if (ext.prepared.extraArgs.length > 0) {
        launchArgs = [...launchArgs, ...ext.prepared.extraArgs];
      }
    }
    const launchCleanup = ext.cleanup;

    if (await shouldEnableBrowserBridgeAsync(launchEnv, process.platform)) {
      if (current !== generation) return;
      try {
        if (!browserBridge) {
          browserBridge = new BrowserBridge({
            storageRoot: host.storageRoot,
            onOpenUrl: (url) => {
              void opener.openUrl(url, 'bridge');
            },
            log: host.log,
          });
        }
        await browserBridge.start();
        if (current !== generation) return;
        if (browserBridge.running) {
          launchEnv = browserBridge.patchEnv(launchEnv, {
            preserveBrowser: Boolean(profile.env.BROWSER?.trim()),
          });
          host.log(`已为 ${profile.name} 启用宿主浏览器桥接`);
        }
      } catch (error) {
        host.log(`启动 ${profile.name} 宿主浏览器桥接失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }

    const hasProcessPerSession = launchArgs.includes(PROCESS_PER_SESSION_FLAG);
    let handshaking = true;
    let retryingWithoutProcessPerSession = false;
    const maybeRetryWithoutProcessPerSession = (detail: string): boolean => {
      if (!handshaking || !hasProcessPerSession || disableProcessPerSession || !UNKNOWN_PROCESS_PER_SESSION_RE.test(detail)) {
        return false;
      }
      disableProcessPerSession = true;
      retryingWithoutProcessPerSession = true;
      host.log(`${profile.name} CLI 不支持 ${PROCESS_PER_SESSION_FLAG}，自动回退为标准 ACP 启动模式`);
      return true;
    };

    const conn = new AcpConnection({
      command: executablePath,
      args: launchArgs,
      cwd: host.workspacePath(),
      env: launchEnv,
      ...(launchIsolation ? { isolation: launchIsolation } : {}),
      log: host.log,
      onStderr: (line) => {
        host.runtimeLog(line, 'stderr');
        opener.observeOutput(line);
      },
      onRawStdout: (line) => {
        opener.observeOutput(line);
      },
      trace,
      onNotification: (method, params) => {
        if (method === 'session/update') controller.onSessionUpdate(params);
        else opener.observeNotification(method, params);
      },
      onRequest: (method, params) => controller.onAgentRequest(method, params),
      onExit: (code, signal, stderr) => {
        void cleanups.release(launchCleanup);
        if (current !== generation) return;
        if (maybeRetryWithoutProcessPerSession(stderr)) {
          connection = undefined;
          controller.setLink(undefined);
          void start();
          return;
        }
        host.log(`${profile.name} 退出（${signal ?? code}）`);
        connection = undefined;
        controller.setLink(undefined);
        setStatus({ kind: 'failed', message: t('acp.exited', profile.name, formatExitDetail(stderr, code, signal)) });
      },
    });
    connection = conn;
    try {
      await conn.start();
      host.log(`已启动 ${profile.name}：${executablePath} ${launchArgs.join(' ')}`);
      const init = await conn.request<AcpInitialize>('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        // 文件和终端由代理自己处理（不通过编辑器）
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'harness-deck', title: 'Halo', version: host.extensionVersion },
      }, INITIALIZE_TIMEOUT_MS);
      handshaking = false;
      if (current !== generation) {
        await cleanups.release(launchCleanup);
        return;
      }
      const agent = init.agentInfo;
      host.log(`${profile.name} 就绪：${agent?.title ?? agent?.name ?? ''} ${agent?.version ?? ''}（ACP v${init.protocolVersion ?? '?'}）`);
      if (agent?.version) {
        host.setCachedExecutable?.(profile.id, cmdSpec, {
          command: executablePath,
          version: agent.version,
          ...(verifiedStat ? { mtimeMs: verifiedStat.mtimeMs, size: verifiedStat.size } : {}),
        });
      }
      setStatus({ kind: 'connected', version: agent?.version ?? '', newerThanTested: false });
      controller.setLink(conn, init);
    } catch (error) {
      const message = error instanceof AcpTimeoutError ? t('acp.initTimeout', profile.command, INITIALIZE_TIMEOUT_MS / 1000) : error instanceof Error ? error.message : String(error);
      const wasRetrying = retryingWithoutProcessPerSession;
      const triggered = maybeRetryWithoutProcessPerSession(message);
      handshaking = false;
      await cleanups.release(launchCleanup);
      if (current !== generation) return;
      if (triggered || wasRetrying) {
        connection = undefined;
        await conn.dispose();
        if (triggered && !wasRetrying) {
          void start();
        }
        return;
      }
      host.log(`启动 ${profile.name} 失败：${message}`);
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
      const bridge = browserBridge;
      browserBridge = undefined;
      await bridge?.dispose();
      controller.dispose();
    },
  };
}

const OPEN_DEDUP_MS = 10_000;

export interface AcpBrowserOpener {
  readonly beginSignIn: () => void;
  readonly endSignIn: () => void;
  readonly openUrl: (rawUrl: string, source: 'bridge' | 'notification' | 'output') => Promise<boolean>;
  readonly observeOutput: (line: string) => void;
  readonly observeNotification: (method: string, params: unknown) => void;
}

/**
 * 统一处理 ACP 代理（例如 CodeBuddy）的浏览器登录链接打开：
 * - 来自宿主浏览器桥接（$BROWSER / xdg-open / wslview）、ACP 通知与登录期 stderr/stdout 的链接按 URL 去重；
 * - 回环地址先由宿主转发端口再打开，外部 OAuth 链接原样交给宿主 `openExternal`；
 * - 若宿主未能打开或浏览器未自动聚焦，提供「在浏览器打开」/「复制链接」兜底操作。
 */
export function createAcpBrowserOpener(
  agent: string,
  host: Pick<BackendHost, 'openExternal' | 'resolveExternalOrigin' | 'writeClipboard' | 'showMessage' | 'log'>,
): AcpBrowserOpener {
  let signingIn = false;
  let signInOpenedNotified = false;
  const recentOpened = new Map<string, number>();

  const pruneRecent = (now: number): void => {
    if (recentOpened.size <= 32) return;
    for (const [key, ts] of recentOpened) {
      if (now - ts > OPEN_DEDUP_MS) recentOpened.delete(key);
    }
  };

  const openUrl = async (rawUrl: string, source: 'bridge' | 'notification' | 'output'): Promise<boolean> => {
    const trimmed = rawUrl.trim();
    if (!parseHttpUrl(trimmed)) return false;
    const now = Date.now();
    const prev = recentOpened.get(trimmed);
    if (prev !== undefined && now - prev < OPEN_DEDUP_MS) return true;
    recentOpened.set(trimmed, now);
    pruneRecent(now);

    const targetUrl = await resolveBrowserUrl(trimmed, host.resolveExternalOrigin, host.log);
    host.log(`通过宿主浏览器打开 ${agent} 链接（${source}）：${formatUrlForLog(targetUrl)}`);
    let opened = false;
    try {
      opened = await host.openExternal(targetUrl);
    } catch (error) {
      host.log(`宿主打开 ${agent} 链接失败：${error instanceof Error ? error.message : String(error)}`);
      opened = false;
    }

    const copyBtn = t('ext.copyLink');
    if (!opened) {
      const openBtn = t('acp.signInOpenBrowser');
      void host.showMessage('warning', t('acp.signInOpenFailed', agent), [openBtn, copyBtn]).then((choice) => {
        if (choice === openBtn) void host.openExternal(targetUrl);
        else if (choice === copyBtn) void host.writeClipboard(targetUrl);
      });
    } else if (signingIn && !signInOpenedNotified) {
      signInOpenedNotified = true;
      void host.showMessage('info', t('acp.signInBrowserOpened', agent), [copyBtn]).then((choice) => {
        if (choice === copyBtn) void host.writeClipboard(targetUrl);
      });
    }
    return opened;
  };

  return {
    beginSignIn: () => {
      signingIn = true;
      signInOpenedNotified = false;
      recentOpened.clear();
    },
    endSignIn: () => {
      signingIn = false;
    },
    openUrl,
    observeOutput: (line: string) => {
      if (!signingIn) return;
      for (const url of extractAuthUrlsFromOutput(line)) {
        void openUrl(url, 'output');
      }
    },
    observeNotification: (method: string, params: unknown) => {
      if (!signingIn || method === 'session/update') return;
      for (const url of extractUrlsFromPayload(params)) {
        void openUrl(url, 'notification');
      }
    },
  };
}

interface SignInHooks {
  readonly onStart?: () => void;
  readonly onEnd?: () => void;
}

/**
 * 代理要求登录：只有一种方式时直接用，多种时让用户选（CodeBuddy：iOA、Google/GitHub、微信、企业域名）。
 * 登录请求要等用户在浏览器里完成，期间显示可以取消的进度；取消只是不再等待，代理那边的登录页仍然有效。
 */
async function signIn(
  agent: string,
  methods: readonly AuthMethod[],
  run: (methodId: string) => Promise<unknown>,
  host: BackendHost,
  hooks?: SignInHooks,
): Promise<boolean> {
  let method = methods[0];
  if (methods.length > 1) {
    const picked = await host.pickQuickItem(
      methods.map((m) => ({ label: m.name || m.id, ...(m.description ? { detail: m.description } : {}), id: m.id })),
      { placeHolder: t('acp.signInPick', agent), ignoreFocusOut: true },
    );
    method = picked ? methods.find((m) => m.id === picked.id) : undefined;
  }
  if (!method) return false;
  const chosen = method;
  host.log(`登录 ${agent}：${chosen.id}`);
  hooks?.onStart?.();
  try {
    return await host.withCancellableProgress(t('acp.signingIn', agent), (onCancel) =>
      new Promise<boolean>((resolve, reject) => {
        onCancel(() => resolve(false));
        run(chosen.id).then(
          () => resolve(true),
          (error: unknown) => reject(error instanceof Error ? error : new Error(String(error))),
        );
      }),
    );
  } finally {
    hooks?.onEnd?.();
  }
}
