/**
 * Stream-JSON 底层（Claude Code / CodeBuddy）无人值守运行器：
 * 统一进程启动、事件投影、回合结束判定、权限校验与清理收尾。
 */
import type { BackendProfile } from '../../backend/types.ts';
import { inputFilePath } from '../../acp/projection.ts';
import { ClaudeConnection } from '../../claude/connection.ts';
import { locateClaude } from '../../claude/locate.ts';
import { ClaudeSessionProjection } from '../../claude/projection.ts';
import { CodebuddyConnection } from '../../codebuddy/connection.ts';
import { locateCodebuddy } from '../../codebuddy/locate.ts';
import { CodebuddySessionProjection } from '../../codebuddy/projection.ts';
import { materializeTempMcpJson, type StoredSharedMcpServer } from '../../circle/hub/botExecutor.ts';
import { canonicalTool } from '../../vm/toolNames.ts';
import { parseArguments, toolVariant } from '../../vm/toolRows.ts';
import {
  collectAssistantMarkdown,
  createTurnDeferred,
  createUnattendedAbort,
  describeUnattendedError,
  isPathWithinProject,
  type SchedulePermissionPreset,
  type UnattendedLaunchContext,
  type UnattendedRunOutcome,
  type UnattendedRunnerHost,
  type UnattendedRunRequest,
} from './shared.ts';
import type { PreparedBackendLaunch } from '../../extensions/mcpService.ts';

interface StreamJsonConnectionLike {
  readonly running: boolean;
  start(): Promise<void>;
  sendUserMessage(content: string): void;
  sendControlRequest(request: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  dispose(): Promise<void>;
}

interface StreamJsonProjectionLike {
  applyEvent(event: Record<string, unknown>): void;
  startTurn(now: number): void;
  snapshotItems(): readonly { readonly kind: string; readonly markdown?: string }[];
}

interface StreamJsonRunnerSpec<TProfile extends BackendProfile> {
  readonly label: string;
  readonly notFoundError: (profile: TProfile) => string;
  readonly turnFailedFallback: string;
  readonly swallowPrepareError: boolean;
  readonly replyFormat: 'claude' | 'codebuddy';
  readonly getConfig: () => { readonly configuredPath: string; readonly env: Readonly<Record<string, string | undefined>> };
  readonly locate: (opts: {
    readonly configuredPath: string;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly platform: NodeJS.Platform;
  }) => Promise<{ readonly kind: 'found'; readonly command: string } | { readonly kind: 'notFound' }>;
  readonly createProjection: (projectPath: string) => StreamJsonProjectionLike;
  readonly createConnection: (opts: {
    readonly command: string;
    readonly permissionMode: 'plan' | 'default';
    readonly extraArgs: string[];
    readonly cwd: string;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly log: (line: string) => void;
    readonly onStderr: (line: string) => void;
    readonly onEvent: (event: Record<string, unknown>) => void;
    readonly onControlRequest: (reqId: string, request: Record<string, unknown>) => Promise<Record<string, unknown>>;
    readonly onExit: (code: number | null, signal: NodeJS.Signals | null, stderr: string) => void;
  }) => StreamJsonConnectionLike;
}

export function resolveStreamJsonUnattendedPermission(
  request: Record<string, unknown>,
  permission: SchedulePermissionPreset,
  projectPath: string,
  replyFormat: 'claude' | 'codebuddy',
): Record<string, unknown> {
  const allowReply = (input: unknown) =>
    replyFormat === 'claude' ? { behavior: 'allow', updatedInput: input } : { allowed: true, updatedInput: input };
  const denyReply = (message: string) =>
    replyFormat === 'claude' ? { behavior: 'deny', message } : { allowed: false, message };

  const toolName =
    typeof request.tool_name === 'string'
      ? request.tool_name
      : typeof request.toolName === 'string'
        ? request.toolName
        : 'tool';
  const canon = canonicalTool(toolName);
  if (canon === 'ask_user_question' || canon === 'exit_plan_mode') {
    return denyReply('Unattended scheduled run cannot answer interactive questions.');
  }
  const input = parseArguments(request.input);
  if (permission === 'danger-full-access') {
    return allowReply(input);
  }
  const variant = toolVariant(toolName);
  if (variant === 'explore') {
    return allowReply(input);
  }
  if (permission === 'workspace-write' && variant === 'edit') {
    const target = inputFilePath(input);
    if (target && isPathWithinProject(projectPath, target)) {
      return allowReply(input);
    }
  }
  return denyReply(`Denied by unattended schedule permission (${permission}).`);
}

async function runStreamJsonUnattended<TProfile extends BackendProfile>(
  host: UnattendedRunnerHost,
  profile: TProfile,
  req: UnattendedRunRequest,
  spec: StreamJsonRunnerSpec<TProfile>,
): Promise<UnattendedRunOutcome> {
  const cfg = spec.getConfig();
  const located = await spec.locate({
    configuredPath: cfg.configuredPath,
    env: cfg.env,
    platform: process.platform,
  });
  if (located.kind === 'notFound') {
    return { status: 'failed', error: spec.notFoundError(profile) };
  }

  const preparePromise = host.prepareBackendLaunch?.(
    profile,
    req.excludeOrchestrationMcp ? { excludeOrchestrationMcp: true } : undefined,
  );
  const prepared: PreparedBackendLaunch | undefined = spec.swallowPrepareError
    ? await preparePromise?.catch(() => undefined)
    : await preparePromise;
  const launchPromise = host.prepareLaunchContext?.(profile, cfg.env);
  const launchCtx: UnattendedLaunchContext | undefined = spec.swallowPrepareError
    ? await launchPromise?.catch(() => undefined)
    : await launchPromise;

  const projection = spec.createProjection(req.projectPath);
  let sessionId: string | undefined;
  let notifiedHidden = false;
  const { turnDone, resolveTurnDone, rejectTurnDone } = createTurnDeferred();
  const { runAbort, cleanupAbort } = createUnattendedAbort(req);

  const extraMcpFile =
    req.extraMcpServers && req.extraMcpServers.length > 0
      ? await materializeTempMcpJson(
          req.extraMcpServers.map(
            (s): StoredSharedMcpServer => ({
              id: s.id,
              name: s.name,
              transport: s.transport,
              ...(s.url ? { url: s.url } : {}),
              ...(s.headers ? { headers: s.headers } : {}),
              ...(s.command ? { command: s.command } : {}),
              ...(s.args ? { args: s.args } : {}),
              ...(s.env ? { env: s.env } : {}),
              enabled: s.enabled,
              updatedAt: 0,
            }),
          ),
        ).catch(() => undefined)
      : undefined;

  const modelArgs = req.model?.trim() ? ['--model', req.model.trim()] : [];
  const mcpArgs = extraMcpFile ? ['--mcp-config', extraMcpFile.filePath] : [];

  const conn = spec.createConnection({
    command: located.command,
    permissionMode: req.permission === 'read-only' ? 'plan' : 'default',
    extraArgs: [...(prepared?.extraArgs ?? []), ...(launchCtx?.extraArgs ?? []), ...modelArgs, ...mcpArgs],
    cwd: req.projectPath,
    env: launchCtx?.env ?? cfg.env,
    log: host.log,
    onStderr: (line) => host.runtimeLog?.(line, 'stderr'),
    onEvent: (event) => {
      const sid =
        typeof event.session_id === 'string' && event.session_id
          ? event.session_id
          : typeof event.sessionId === 'string' && event.sessionId
            ? event.sessionId
            : undefined;
      if (sid && !notifiedHidden) {
        sessionId = sid;
        notifiedHidden = true;
        req.onSessionCreated(sid);
      }
      projection.applyEvent(event);
      if (event.type === 'result') {
        if (event.is_error === true || (typeof event.subtype === 'string' && event.subtype.startsWith('error'))) {
          const errText =
            typeof event.result === 'string' && event.result.trim() ? event.result.trim() : spec.turnFailedFallback;
          rejectTurnDone(new Error(errText));
        } else {
          resolveTurnDone();
        }
      }
    },
    onControlRequest: async (_reqId, request) => {
      if (request.subtype !== 'can_use_tool') return {};
      return resolveStreamJsonUnattendedPermission(request, req.permission, req.projectPath, spec.replyFormat);
    },
    onExit: (code, signal, stderr) => {
      host.log(`定时 ${spec.label} 进程退出（${signal ?? code}）${stderr ? `：${stderr}` : ''}`);
      rejectTurnDone(new Error(stderr || `${spec.label} exited (${signal ?? code})`));
    },
  });

  const abortListener = () => {
    if (conn.running) {
      void conn.sendControlRequest({ subtype: 'interrupt' }, 3_000).catch(() => undefined);
    }
    rejectTurnDone(new Error(describeUnattendedError(runAbort.signal.reason ?? 'Scheduled task aborted')));
    void conn.dispose();
  };
  runAbort.signal.addEventListener('abort', abortListener, { once: true });

  try {
    await conn.start();
    projection.startTurn(Date.now());
    conn.sendUserMessage(req.prompt);
    await turnDone;

    return {
      status: 'succeeded',
      ...(sessionId ? { sessionId } : {}),
      output: collectAssistantMarkdown(projection.snapshotItems()),
    };
  } catch (error) {
    return {
      status: 'failed',
      ...(sessionId ? { sessionId } : {}),
      error: runAbort.signal.aborted
        ? describeUnattendedError(runAbort.signal.reason ?? error)
        : describeUnattendedError(error),
    };
  } finally {
    cleanupAbort();
    runAbort.signal.removeEventListener('abort', abortListener);
    await conn.dispose().catch(() => undefined);
    await prepared?.cleanup?.().catch(() => undefined);
    await launchCtx?.cleanup?.().catch(() => undefined);
    await extraMcpFile?.cleanup().catch(() => undefined);
  }
}

export async function runClaudeUnattended(
  host: UnattendedRunnerHost,
  profile: Extract<BackendProfile, { kind: 'claude' }>,
  req: UnattendedRunRequest,
): Promise<UnattendedRunOutcome> {
  return runStreamJsonUnattended(host, profile, req, {
    label: 'Claude Code',
    notFoundError: (p) => p.installHint ?? 'claude executable not found in PATH or settings',
    turnFailedFallback: 'Claude Code turn failed',
    swallowPrepareError: false,
    replyFormat: 'claude',
    getConfig: () => host.getClaudeConfig?.() ?? { configuredPath: '', env: host.getEnvForProfile() },
    locate: locateClaude,
    createProjection: (projectPath) => new ClaudeSessionProjection(projectPath),
    createConnection: (opts) => new ClaudeConnection(opts),
  });
}

export async function runCodebuddyUnattended(
  host: UnattendedRunnerHost,
  profile: Extract<BackendProfile, { kind: 'codebuddy' }>,
  req: UnattendedRunRequest,
): Promise<UnattendedRunOutcome> {
  return runStreamJsonUnattended(host, profile, req, {
    label: 'CodeBuddy',
    notFoundError: (p) => p.installHint ?? 'codebuddy executable not found in PATH or settings',
    turnFailedFallback: 'CodeBuddy turn failed',
    swallowPrepareError: true,
    replyFormat: 'codebuddy',
    getConfig: () => host.getCodebuddyConfig?.() ?? { configuredPath: '', env: host.getEnvForProfile() },
    locate: locateCodebuddy,
    createProjection: (projectPath) => new CodebuddySessionProjection(projectPath),
    createConnection: (opts) => new CodebuddyConnection(opts),
  });
}
