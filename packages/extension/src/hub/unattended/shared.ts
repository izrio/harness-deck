/**
 * 定时任务无人值守执行器的公共契约与轻量工具：
 * 统一封装超时中止控制器、异步回合 Deferred、助手 Markdown 提取以及工作区边界路径校验。
 */
import { isAbsolute, relative, resolve } from 'node:path';
import type { McpServerConfig } from '@harness-deck/shared';
import type { BackendProfile } from '../../backend/types.ts';
import type { SessionIsolationSpec } from '../../daemon/types.ts';
import type { DshClient } from '../../dsh/DshClient.ts';
import type { PreparedBackendLaunch } from '../../extensions/mcpService.ts';

export const PROTOCOL_VERSION = 1;
export const INITIALIZE_TIMEOUT_MS = 30_000;
export const DEFAULT_RUN_TIMEOUT_MS = 30 * 60_000;
export const MAX_OUTPUT_CHARS = 60_000;

export type SchedulePermissionPreset = 'danger-full-access' | 'workspace-write' | 'read-only';

export interface UnattendedRunRequest {
  readonly profile: BackendProfile;
  readonly projectPath: string;
  readonly prompt: string;
  readonly permission: SchedulePermissionPreset;
  /** 可选指定本次运行的模型 ID（供协作圈 Bot 或定时任务覆盖默认模型）。 */
  readonly model?: string;
  /** 可选指定推理/思考强度（如 low / medium / high / xhigh / max，视底层运行时而定）。 */
  readonly reasoningEffort?: string;
  /** 可选为本次运行临时附加的 MCP 服务器（如协作圈 Bot 勾选挂载的共享 MCP）。 */
  readonly extraMcpServers?: readonly McpServerConfig[];
  readonly excludeOrchestrationMcp?: boolean;
  readonly onSessionCreated: (sessionId: string) => void;
  /** 运行中节流推送的实时输出与当前工具步骤（供多智能体编排画布实时检视）。 */
  readonly onProgress?: (progress: { readonly output?: string; readonly currentActivity?: string }) => void;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface UnattendedRunOutcome {
  readonly status: 'succeeded' | 'failed';
  readonly sessionId?: string;
  readonly output?: string;
  readonly error?: string;
}

export interface UnattendedLaunchContext {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly extraArgs?: readonly string[];
  readonly launcherArgs?: readonly string[];
  readonly isolation?: SessionIsolationSpec;
  /** CodeBuddy 只读内存快照交接所使用的 accessToken（401 时可用于触发一次单飞续期并安全重试）。 */
  readonly codebuddyHandoverAccessToken?: string;
  readonly cleanup?: () => Promise<void>;
}

export interface UnattendedRunnerHost {
  readonly getActiveDshClient: () => DshClient | undefined;
  readonly getDshConfig: () => {
    readonly configuredPath: string;
    readonly profile: string;
    readonly env: Readonly<Record<string, string | undefined>>;
  };
  readonly getZcodeConfig?: () => {
    readonly configuredPath: string;
    readonly env: Readonly<Record<string, string | undefined>>;
  };
  readonly getClaudeConfig?: () => {
    readonly configuredPath: string;
    readonly env: Readonly<Record<string, string | undefined>>;
  };
  readonly getPiConfig?: () => {
    readonly configuredPath: string;
    readonly env: Readonly<Record<string, string | undefined>>;
  };
  readonly getCodexConfig?: () => {
    readonly configuredPath: string;
    readonly env: Readonly<Record<string, string | undefined>>;
  };
  readonly getCodebuddyConfig?: () => {
    readonly configuredPath: string;
    readonly env: Readonly<Record<string, string | undefined>>;
  };
  readonly getEnvForProfile: (profileEnv?: Readonly<Record<string, string>>) => Readonly<Record<string, string | undefined>>;
  readonly prepareBackendLaunch?: (
    profile: BackendProfile,
    options?: { readonly excludeOrchestrationMcp?: boolean; readonly browserSessionId?: string },
  ) => Promise<PreparedBackendLaunch>;
  /** 按底层隔离渠道（第三方服务商代理作用域令牌 / 独立官方账号目录）准备本次后台运行的隔离环境与清理回调。 */
  readonly prepareLaunchContext?: (
    profile: BackendProfile,
    baseEnv: Readonly<Record<string, string | undefined>>,
    options?: {
      readonly projectPath?: string;
      readonly command?: string;
      readonly signal?: AbortSignal;
      readonly timeoutMs?: number;
      readonly forceRefreshRejectedToken?: string;
    },
  ) => Promise<UnattendedLaunchContext | undefined>;
  readonly extensionVersion: string;
  readonly log: (line: string) => void;
  readonly runtimeLog?: (line: string, stream: 'stdout' | 'stderr') => void;
}

export function describeUnattendedError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isPathWithinProject(projectPath: string, target: string): boolean {
  const abs = isAbsolute(target) ? resolve(target) : resolve(projectPath, target);
  const rel = relative(projectPath, abs);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function createUnattendedAbort(req: UnattendedRunRequest): {
  readonly runAbort: AbortController;
  readonly cleanupAbort: () => void;
} {
  const runAbort = new AbortController();
  const timeout = setTimeout(
    () => runAbort.abort(new Error('Scheduled task timed out')),
    req.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS,
  );
  timeout.unref?.();
  const onExternalAbort = () => runAbort.abort(req.signal?.reason ?? new Error('Aborted'));
  req.signal?.addEventListener('abort', onExternalAbort, { once: true });
  return {
    runAbort,
    cleanupAbort: () => {
      clearTimeout(timeout);
      req.signal?.removeEventListener('abort', onExternalAbort);
    },
  };
}

export function createTurnDeferred(): {
  readonly turnDone: Promise<void>;
  readonly resolveTurnDone: () => void;
  readonly rejectTurnDone: (err: Error) => void;
} {
  let resolveTurnDone: (() => void) | undefined;
  let rejectTurnDone: ((err: Error) => void) | undefined;
  const turnDone = new Promise<void>((resolveP, rejectP) => {
    resolveTurnDone = resolveP;
    rejectTurnDone = rejectP;
  });
  return {
    turnDone,
    resolveTurnDone: () => resolveTurnDone?.(),
    rejectTurnDone: (err: Error) => rejectTurnDone?.(err),
  };
}

export function collectAssistantMarkdown(
  items: readonly { readonly kind: string; readonly markdown?: string }[],
): string {
  return items
    .filter((item) => item.kind === 'assistant')
    .map((item) => (item.markdown ?? '').trim())
    .filter(Boolean)
    .join('\n\n')
    .slice(0, MAX_OUTPUT_CHARS);
}

export function extractLatestActivity(
  items: readonly { readonly kind: string; readonly label?: string; readonly tool?: string; readonly status?: string }[],
): string | undefined {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]!;
    if (item.kind === 'activity') {
      const label = (item.label ?? item.tool ?? '').trim();
      if (label) return label.slice(0, 140);
    }
  }
  return undefined;
}

export function createProgressReporter(
  onProgress: UnattendedRunRequest['onProgress'],
  minIntervalMs = 400,
): {
  readonly report: (
    items: readonly { readonly kind: string; readonly markdown?: string; readonly label?: string; readonly tool?: string; readonly status?: string }[],
  ) => void;
  readonly dispose: () => void;
} {
  if (!onProgress) {
    return { report: () => undefined, dispose: () => undefined };
  }
  let lastEmitAt = 0;
  let lastOutput = '';
  let lastActivity: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: { readonly output?: string; readonly currentActivity?: string } | undefined;

  const flush = () => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (!pending) return;
    const payload = pending;
    pending = undefined;
    lastEmitAt = Date.now();
    onProgress(payload);
  };

  return {
    report(items) {
      const output = collectAssistantMarkdown(items);
      const currentActivity = extractLatestActivity(items);
      if (output === lastOutput && currentActivity === lastActivity) return;
      lastOutput = output;
      lastActivity = currentActivity;
      pending = {
        ...(output ? { output } : {}),
        ...(currentActivity ? { currentActivity } : {}),
      };
      const elapsed = Date.now() - lastEmitAt;
      if (elapsed >= minIntervalMs) {
        flush();
      } else if (!timer) {
        timer = setTimeout(flush, minIntervalMs - elapsed);
        timer.unref?.();
      }
    },
    dispose() {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      pending = undefined;
    },
  };
}
