/**
 * 各种底层共用的、由宿主运行时（HarnessHostRuntime）提供的能力。
 * 不依赖 `vscode` 模块，供 VS Code Extension Host 与 JetBrains Node Sidecar 共同复用。
 */
import type { ProviderConfig, RuntimeStatus } from '@harness-deck/shared';
import type { AccountLaunchPatch } from '../accounts/AccountIsolation.ts';
import type { PreparedBackendLaunch } from '../extensions/mcpService.ts';
import type { KeyValueStore, QuickPickOption, SettingsStore } from '../host/HostPlatform.ts';
import { envWithExtraPath } from './npmManager.ts';
import type { BackendProfile, ControllerHostOptions } from './types.ts';

let extraBinDir: string | undefined;

/** 补充 npm 全局可执行目录，确保通过设置页安装的命令在 PATH 未包含时也能找到。 */
export function setNpmGlobalBin(dir: string | undefined): void {
  extraBinDir = dir?.trim() || undefined;
}

export interface CachedExecutableInfo {
  readonly command: string;
  readonly version?: string;
  readonly mtimeMs?: number;
  readonly size?: number;
}

export interface BackendHost {
  readonly globalState: KeyValueStore;
  readonly workspaceState: KeyValueStore;
  readonly storageRoot: string;
  readonly extensionVersion: string;
  readonly settings: SettingsStore;
  readonly isWorkspaceTrusted: () => boolean;
  readonly processEnv: (extra?: Readonly<Record<string, string | undefined>>) => Record<string, string | undefined>;
  readonly openExternal: (url: string) => Promise<boolean>;
  readonly resolveExternalOrigin: (origin: string) => Promise<string>;
  readonly writeClipboard: (text: string) => Promise<void>;
  readonly showMessage: (
    level: 'info' | 'warning' | 'error',
    message: string,
    actions?: readonly string[],
  ) => Promise<string | undefined>;
  readonly pickQuickItem: <T extends QuickPickOption>(
    items: readonly T[],
    options: { readonly placeHolder: string; readonly ignoreFocusOut?: boolean },
  ) => Promise<T | undefined>;
  readonly withCancellableProgress: <T>(
    title: string,
    task: (onCancel: (cb: () => void) => void) => Promise<T>,
  ) => Promise<T>;
  readonly log: (line: string) => void;
  /** 底层进程的输出（已脱敏），写到日志面板。 */
  readonly runtimeLog: (line: string, stream: 'stdout' | 'stderr') => void;
  readonly workspacePath: () => string;
  /** 每种底层各自的 workspaceState 键（会话、标签不在底层之间混用）。 */
  readonly stateKey: (name: string) => string;
  /** 控制器的公共选项：Webview 推送、编辑器能力、外观、底层列表等。 */
  readonly controllerOptions: () => ControllerHostOptions & { readonly showTurnChanges?: () => boolean };
  readonly onStatus: (status: RuntimeStatus) => void;
  /** 读取已缓存的可执行文件路径（配置变更时自动失效）。 */
  readonly getCachedExecutable?: (profileId: string, commandSpec: string) => CachedExecutableInfo | undefined;
  /** 更新或清除某个底层的可执行文件路径缓存。 */
  readonly setCachedExecutable?: (
    profileId: string,
    commandSpec: string,
    resolved: CachedExecutableInfo | undefined,
  ) => void;
  /** 若某底层正在使用由 Halo 独立托管的版本覆盖，返回其可执行文件绝对路径。 */
  readonly managedExecutable?: (backendId: string) => string | undefined;
  /** 在底层进程启动前准备该 Agent 需要携带的 Skills 挂载目录、dsh patch 与 MCP 服务器列表。 */
  readonly prepareBackendLaunch?: (
    profile: BackendProfile,
    options?: { readonly browserSessionId?: string },
  ) => Promise<PreparedBackendLaunch>;
  /** 读取某个底层智能体（或指定会话）当前绑定的第三方服务商配置（切回官方渠道时返回 undefined）。 */
  readonly boundProvider?: (backendId: string, sessionId?: string) => ProviderConfig | undefined;
  /** 读取某个底层（或指定会话）的完整渠道签名（含服务商配置、协议转换开关与本机代理 origin）。 */
  readonly providerSignature?: (backendId: string, sessionId?: string) => string;
  /** 当智能体（或指定会话）使用官方渠道时，返回对应官方账号的隔离环境变量与配置目录补丁。 */
  readonly prepareAccountLaunch?: (
    backendId: string,
    baseEnv: Readonly<Record<string, string | undefined>>,
    sessionId?: string,
    options?: {
      readonly command?: string;
      readonly purpose?: 'interactive' | 'probe';
    },
  ) => Promise<AccountLaunchPatch | undefined>;
  /** 同步解析指定会话对应官方账号的隔离配置目录（未隔离时返回 undefined）。 */
  readonly resolveAccountConfigDir?: (backendId: string, sessionId?: string) => string | undefined;
  /** 启动或复用本机回环服务商代理，返回代理 origin 与一次性（或按作用域隔离的）本地令牌。 */
  readonly ensureProviderProxy?: (scope?: string) => Promise<{ readonly origin: string; readonly token: string }>;
  /** 是否启用本地协议转换网关（将 OpenAI 兼容接口转换为 Claude Anthropic 协议，默认关闭）。 */
  readonly isProtocolGatewayEnabled?: () => boolean;
  /** 记录某个服务商在指定工具/会话作用域下选中的模型（供代理按工具与会话隔离映射模型）。 */
  readonly onProviderModelSelected?: (
    providerId: string,
    model: string,
    scope?: { readonly backendId?: string; readonly sessionId?: string },
  ) => void;
}

/** 判断目标会话/底层当前是否绑定了非 `system:` 的自定义隔离账号（无法判定时返回 false）。 */
export function isCustomIsolatedAccountTarget(
  host: Pick<BackendHost, 'resolveAccountConfigDir' | 'providerSignature'>,
  backendId: string,
  sessionId?: string,
): boolean {
  if (host.resolveAccountConfigDir?.(backendId, sessionId)) return true;
  const sig = host.providerSignature?.(backendId, sessionId);
  if (!sig) return false;
  try {
    const parsed = JSON.parse(sig) as {
      readonly channel?: { readonly mode?: unknown; readonly accountId?: unknown };
      readonly account?: unknown;
    };
    if (parsed?.account && typeof parsed.account === 'object') return true;
    const ch = parsed?.channel;
    if (ch?.mode === 'official' && typeof ch.accountId === 'string') {
      const aid = ch.accountId.trim();
      return Boolean(aid) && !aid.startsWith('system:');
    }
  } catch {
    return false;
  }
  return false;
}

/** 进程环境变量，加上 npm 全局可执行目录及宿主 IDE 的代理设置（模型请求由底层自己发出）。 */
export function processEnvWithProxy(
  extra: Readonly<Record<string, string | undefined>> = {},
  httpProxy?: string,
): Record<string, string | undefined> {
  const merged: Record<string, string | undefined> = { ...process.env };
  // 桌面端 Electron Sidecar 自身以 ELECTRON_RUN_AS_NODE=1 启动，默认不透传给子进程，仅在 extra 显式指定时保留。
  delete merged.ELECTRON_RUN_AS_NODE;
  for (const [k, v] of Object.entries(extra)) {
    merged[k] = v;
  }
  const env = envWithExtraPath(merged, extraBinDir, process.platform);
  const proxy = httpProxy?.trim();
  // npm 等 CLI 只认 HTTP(S) 代理；socks:// 会让请求一直挂到超时，这里直接跳过。
  if (proxy && /^https?:\/\//iu.test(proxy)) {
    const httpsVal = env.HTTPS_PROXY?.trim() || env.https_proxy?.trim() || proxy;
    const httpVal = env.HTTP_PROXY?.trim() || env.http_proxy?.trim() || proxy;
    env.HTTPS_PROXY = httpsVal;
    env.https_proxy = httpsVal;
    env.HTTP_PROXY = httpVal;
    env.http_proxy = httpVal;
  }
  return env;
}
