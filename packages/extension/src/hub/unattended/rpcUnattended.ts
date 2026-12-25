/**
 * RPC / 协议直连类底层（ACP / ZCode / Codex / Pi）的无人值守定时任务运行器。
 */
import { ensureZcodeManagedSecretFile } from '../../accounts/AccountIsolation.ts';
import type { AcpInitialize } from '../../acp/AcpController.ts';
import { AcpConnection, AcpError, AcpTimeoutError } from '../../acp/connection.ts';
import {
  AcpSessionProjection,
  inputFilePath,
  type AcpSessionMeta,
  type AcpToolCall,
} from '../../acp/projection.ts';
import type { BackendProfile } from '../../backend/types.ts';
import { CodexConnection, CodexError, CodexTimeoutError } from '../../codex/connection.ts';
import type { PreparedBackendLaunch } from '../../extensions/mcpService.ts';
import { buildCodexUserInput, codexPermissionConfig } from '../../codex/CodexController.ts';
import { locateCodex } from '../../codex/locate.ts';
import { CodexSessionProjection } from '../../codex/projection.ts';
import { toAcpMcpServers, toZcodeMcpServers } from '../../extensions/mcpService.ts';
import { formatSkillsPromptCatalog } from '../../extensions/skillService.ts';
import { PiConnection, PiTimeoutError } from '../../pi/connection.ts';
import { locatePi } from '../../pi/locate.ts';
import { PiSessionProjection } from '../../pi/projection.ts';
import { extraSearchDirsForCommand, locateExecutable } from '../../runtime/locate.ts';
import { parseArguments, toolVariant } from '../../vm/toolRows.ts';
import { ZcodeConnection, ZcodeError, ZcodeTimeoutError } from '../../zcode/connection.ts';
import { defaultRuntimePreferences, extractZcodeSessionId, ZCODE_DELIVERY_KIND } from '../../zcode/interactions.ts';
import { locateZcode } from '../../zcode/locate.ts';
import { ZcodeSessionProjection } from '../../zcode/projection.ts';
import {
  collectAssistantMarkdown,
  createProgressReporter,
  createTurnDeferred,
  createUnattendedAbort,
  describeUnattendedError,
  INITIALIZE_TIMEOUT_MS,
  isPathWithinProject,
  PROTOCOL_VERSION,
  type SchedulePermissionPreset,
  type UnattendedLaunchContext,
  type UnattendedRunOutcome,
  type UnattendedRunnerHost,
  type UnattendedRunRequest,
} from './shared.ts';

async function prepareUnattendedIsolationContext(
  host: UnattendedRunnerHost,
  profile: BackendProfile,
  env: Readonly<Record<string, string | undefined>>,
  projectPath: string,
): Promise<UnattendedLaunchContext | undefined> {
  return host.prepareLaunchContext?.(profile, env, { projectPath });
}

export async function runAcpUnattended(
  host: UnattendedRunnerHost,
  profile: Extract<BackendProfile, { kind: 'acp' }>,
  req: UnattendedRunRequest,
): Promise<UnattendedRunOutcome> {
  const env = host.getEnvForProfile(profile.env);
  const located = await locateExecutable(profile.command, {
    env,
    platform: process.platform,
    extraDirs: extraSearchDirsForCommand(profile.command, env, process.platform),
  });
  if (located.kind === 'notFound') {
    return { status: 'failed', error: profile.installHint ?? `Command not found: ${profile.command}` };
  }

  const projection = new AcpSessionProjection(req.projectPath);
  const progress = createProgressReporter(req.onProgress);
  let sessionId: string | undefined;
  const { runAbort, cleanupAbort } = createUnattendedAbort(req);

  let prepared: PreparedBackendLaunch | undefined;
  let launchCtx: UnattendedLaunchContext | undefined;
  try {
    prepared = await host.prepareBackendLaunch?.(
      profile,
      req.excludeOrchestrationMcp ? { excludeOrchestrationMcp: true } : undefined,
    );
    launchCtx = await prepareUnattendedIsolationContext(host, profile, env, req.projectPath);
  } catch (error) {
    cleanupAbort();
    await prepared?.cleanup?.().catch(() => undefined);
    await launchCtx?.cleanup?.().catch(() => undefined);
    return { status: 'failed', error: describeUnattendedError(error) };
  }
  const launchIsolation = launchCtx?.isolation;
  const launchArgs = [
    ...profile.args,
    ...(prepared?.extraArgs ?? []),
    ...(launchCtx?.extraArgs ?? []),
  ];

  const conn = new AcpConnection({
    command: located.command,
    args: launchArgs,
    cwd: req.projectPath,
    env: launchCtx?.env ?? env,
    ...(launchIsolation ? { isolation: launchIsolation } : {}),
    log: host.log,
    onStderr: (line) => host.runtimeLog?.(line, 'stderr'),
    onNotification: (method, params) => {
      if (method !== 'session/update') return;
      const { sessionId: sid, update } = (params ?? {}) as { sessionId?: string; update?: Record<string, unknown> };
      if (sid && (!sessionId || sid === sessionId) && update) {
        projection.apply(update);
        progress.report(projection.snapshotItems());
      }
    },
    onRequest: async (method, params) => {
      if (method === 'session/request_permission') {
        return resolveAcpUnattendedPermission(params, req.permission, req.projectPath);
      }
      throw new AcpError(method, -32601, `${method} is not supported by unattended runner`);
    },
    onExit: (code, signal, stderr) => {
      host.log(`定时 ACP 进程 ${profile.name} 退出（${signal ?? code}）${stderr ? `：${stderr}` : ''}`);
    },
  });

  const abortListener = () => {
    if (sessionId && conn.running) {
      conn.notify('session/cancel', { sessionId });
    }
    void conn.dispose();
  };
  runAbort.signal.addEventListener('abort', abortListener, { once: true });

  try {
    await conn.start();
    const init = await conn.request<AcpInitialize>(
      'initialize',
      {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'harness-deck-scheduler', title: 'Halo Scheduler', version: host.extensionVersion },
      },
      INITIALIZE_TIMEOUT_MS,
    );

    const mergedMcp = [...(prepared?.mcpServers ?? []), ...(req.extraMcpServers ?? [])];
    const mcpServers = toAcpMcpServers(mergedMcp, init?.agentCapabilities?.mcpCapabilities);
    const extraSessionParams: Record<string, unknown> = {};
    if (prepared?.skillBundleDir) {
      if (init?.agentCapabilities?.sessionCapabilities?.additionalDirectories) {
        extraSessionParams.additionalDirectories = [prepared.skillBundleDir];
      }
      if (prepared.skillMode === 'claude-meta') {
        extraSessionParams._meta = { claudeCode: { options: { additionalDirectories: [prepared.skillBundleDir] } } };
      }
    }

    const created = await conn.request<{ sessionId: string } & AcpSessionMeta>('session/new', {
      cwd: req.projectPath,
      mcpServers,
      ...extraSessionParams,
    });
    sessionId = created.sessionId;
    req.onSessionCreated(sessionId);
    projection.setSessionMeta(created);

    // 若底层暴露了 mode 选项，尝试切换到与权限预设对应的模式
    const modeOpt = projection.configOptions.find((o) => o.category === 'mode' || o.id === 'mode');
    if (modeOpt?.options?.length) {
      const desiredMode = pickAcpModeValue(modeOpt.options, req.permission);
      if (desiredMode && desiredMode !== modeOpt.currentValue) {
        const setPromise =
          modeOpt.legacyMethod === 'session/set_mode'
            ? conn.request('session/set_mode', { sessionId, modeId: desiredMode })
            : conn.request('session/set_config_option', { sessionId, configId: modeOpt.id, value: desiredMode });
        await setPromise.catch((err: unknown) =>
          host.log(`设置 ACP 模式 ${desiredMode} 跳过：${describeUnattendedError(err)}`),
        );
      }
    }

    // 若请求指定了模型，尝试切换（兼容 configOptions 与 legacy `session/set_model` 协议）
    if (req.model?.trim()) {
      const requestedModel = req.model.trim();
      const modelOpt = projection.configOptions.find((o) => o.category === 'model' || o.id === 'model');
      const desiredModel = resolveAcpModelValue(modelOpt?.options, requestedModel);
      if (modelOpt) {
        if (modelOpt.currentValue !== desiredModel) {
          const setModelPromise =
            modelOpt.legacyMethod === 'session/set_model'
              ? conn.request('session/set_model', { sessionId, modelId: desiredModel })
              : conn.request('session/set_config_option', {
                  sessionId,
                  configId: modelOpt.id,
                  value: desiredModel,
                });
          await setModelPromise.catch((err: unknown) =>
            host.log(`设置 ACP 模型 ${desiredModel} 跳过：${describeUnattendedError(err)}`),
          );
        }
      } else {
        await conn
          .request('session/set_model', { sessionId, modelId: desiredModel })
          .catch((err: unknown) =>
            host.log(`设置 ACP 模型 ${desiredModel} 跳过：${describeUnattendedError(err)}`),
          );
      }
    }

    // 若请求指定了推理强度且底层暴露了 thought_level / reasoning_effort 配置项，尝试切换
    if (req.reasoningEffort?.trim()) {
      const effortOpt = projection.configOptions.find(
        (o) => o.category === 'thought_level' || o.id === 'thought_level' || o.id === 'reasoning_effort',
      );
      if (effortOpt) {
        const desiredEffort = resolveAcpModelValue(effortOpt.options, req.reasoningEffort.trim());
        if (effortOpt.currentValue !== desiredEffort) {
          await conn
            .request('session/set_config_option', {
              sessionId,
              configId: effortOpt.id,
              value: desiredEffort,
            })
            .catch((err: unknown) =>
              host.log(`设置 ACP 推理强度 ${desiredEffort} 跳过：${describeUnattendedError(err)}`),
            );
        }
      }
    }

    const promptText =
      prepared?.skillMode === 'prompt' && prepared.skills.length > 0
        ? `${formatSkillsPromptCatalog(prepared.skills)}\n\n${req.prompt}`
        : req.prompt;
    projection.startTurn(Date.now());
    const res = await conn.request<{ stopReason?: string } | null>('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: promptText }],
    });
    projection.endTurn(Date.now(), res?.stopReason ?? 'end_turn');

    return {
      status: 'succeeded',
      sessionId,
      output: collectAssistantMarkdown(projection.snapshotItems()),
    };
  } catch (error) {
    const msg =
      error instanceof AcpTimeoutError
        ? `ACP handshake timed out (${profile.command})`
        : runAbort.signal.aborted
          ? describeUnattendedError(runAbort.signal.reason ?? error)
          : describeUnattendedError(error);
    return {
      status: 'failed',
      ...(sessionId ? { sessionId } : {}),
      error: msg,
    };
  } finally {
    progress.dispose();
    cleanupAbort();
    runAbort.signal.removeEventListener('abort', abortListener);
    await conn.dispose().catch(() => undefined);
    await prepared?.cleanup?.().catch(() => undefined);
    await launchCtx?.cleanup?.().catch(() => undefined);
  }
}

export async function runZcodeUnattended(
  host: UnattendedRunnerHost,
  profile: Extract<BackendProfile, { kind: 'zcode' }>,
  req: UnattendedRunRequest,
): Promise<UnattendedRunOutcome> {
  const zcodeCfg = host.getZcodeConfig?.() ?? { configuredPath: '', env: host.getEnvForProfile() };
  const located = await locateZcode({
    configuredPath: zcodeCfg.configuredPath,
    env: zcodeCfg.env,
    platform: process.platform,
    fallbackNodePath: process.execPath,
  });
  if (located.kind === 'notFound') {
    return { status: 'failed', error: profile.installHint ?? 'zcode executable not found in PATH or settings' };
  }

  const projection = new ZcodeSessionProjection(req.projectPath);
  const progress = createProgressReporter(req.onProgress);
  let sessionId: string | undefined;
  const { turnDone, resolveTurnDone, rejectTurnDone } = createTurnDeferred();
  const { runAbort, cleanupAbort } = createUnattendedAbort(req);

  const baseZcodeEnv: Record<string, string | undefined> = { ...zcodeCfg.env, ...located.extraEnv };
  let prepared: PreparedBackendLaunch | undefined;
  let launchCtx: UnattendedLaunchContext | undefined;
  try {
    prepared = await host
      .prepareBackendLaunch?.(profile, req.excludeOrchestrationMcp ? { excludeOrchestrationMcp: true } : undefined)
      .catch(() => undefined);
    launchCtx = await prepareUnattendedIsolationContext(host, profile, baseZcodeEnv, req.projectPath);
  } catch (error) {
    cleanupAbort();
    await prepared?.cleanup?.().catch(() => undefined);
    await launchCtx?.cleanup?.().catch(() => undefined);
    return { status: 'failed', error: describeUnattendedError(error) };
  }
  const launchIsolation = launchCtx?.isolation;
  const zcodeEnv: Record<string, string | undefined> = { ...(launchCtx?.env ?? baseZcodeEnv) };
  const zcodeSecretFile = await ensureZcodeManagedSecretFile({ env: zcodeEnv }).catch(() => undefined);
  if (zcodeSecretFile) {
    zcodeEnv.ZCODE_CREDENTIAL_SECRET_FILE = zcodeSecretFile;
  }
  if (prepared?.zcodeSettingsPath) {
    zcodeEnv.ZCODE_CLI_SETTINGS_FILE = prepared.zcodeSettingsPath;
  }

  const conn = new ZcodeConnection({
    command: located.command,
    args: [...located.scriptArgs, 'app-server', '--stdio'],
    cwd: req.projectPath,
    env: zcodeEnv,
    ...(launchIsolation ? { isolation: launchIsolation } : {}),
    log: host.log,
    onStderr: (line) => host.runtimeLog?.(line, 'stderr'),
    onNotification: (method, params) => {
      const obj = params && typeof params === 'object' ? (params as Record<string, unknown>) : {};
      const inner = obj.event && typeof obj.event === 'object' ? (obj.event as Record<string, unknown>) : undefined;
      const sid = typeof obj.sessionId === 'string' ? obj.sessionId : typeof inner?.sessionId === 'string' ? inner.sessionId : sessionId;
      if (sessionId && sid && sid !== sessionId) return;
      const eventPayload = method === 'session/event' ? obj : { type: method, payload: obj };
      projection.applyEvent(eventPayload);
      progress.report(projection.snapshotItems());
      const evType = typeof inner?.type === 'string' ? inner.type : typeof obj.type === 'string' ? obj.type : method;
      if (evType === 'turn.completed' || evType === 'turn/end') {
        resolveTurnDone();
      } else if (evType === 'turn.failed') {
        const last = projection.snapshotItems().at(-1);
        const errText = last?.kind === 'notice' ? last.text : 'ZCode turn failed';
        rejectTurnDone(new Error(errText));
      }
    },
    onRequest: async (method, params) => {
      if (method === 'session/requestRuntimePreferences') {
        return defaultRuntimePreferences(true);
      }
      if (method === 'interaction/requestPermission' || method === 'session/requestPermission' || method === 'permission/request') {
        return resolveZcodeUnattendedPermission(params, req.permission, req.projectPath);
      }
      if (method === 'interaction/requestUserInput' || method === 'session/requestUserInput' || method === 'askUserQuestion') {
        return { action: 'cancel' };
      }
      if (method === 'provider/updateAccountConfig') {
        return { ok: true };
      }
      throw new ZcodeError(method, -32601, `${method} is not supported by unattended runner`);
    },
    onExit: (code, signal, stderr) => {
      host.log(`定时 ZCode 进程退出（${signal ?? code}）${stderr ? `：${stderr}` : ''}`);
      rejectTurnDone(new Error(stderr || `ZCode exited (${signal ?? code})`));
    },
  });

  const abortListener = () => {
    if (sessionId && conn.running) {
      void conn.request('session/stop', { sessionId }).catch(() => undefined);
    }
    rejectTurnDone(new Error(describeUnattendedError(runAbort.signal.reason ?? 'Scheduled task aborted')));
    void conn.dispose();
  };
  runAbort.signal.addEventListener('abort', abortListener, { once: true });

  try {
    await conn.start();
    const mergedZcodeMcp = [...(prepared?.mcpServers ?? []), ...(req.extraMcpServers ?? [])];
    const expectedMcp = mergedZcodeMcp.length ? toZcodeMcpServers(mergedZcodeMcp) : [];
    let sessionMcpServers = expectedMcp;
    if (prepared?.zcodeSettingsPath && expectedMcp.length > 0) {
      const listed = await conn
        .request<{ statuses?: Record<string, unknown> }>(
          'mcp/list',
          { workspace: { workspacePath: req.projectPath, workspaceKey: req.projectPath }, mode: 'status' },
          5_000,
        )
        .catch(() => undefined);
      const loaded = listed?.statuses && typeof listed.statuses === 'object' ? Object.keys(listed.statuses) : undefined;
      if (loaded && expectedMcp.every((srv) => loaded.includes(srv.name))) {
        sessionMcpServers = [];
      }
    }
    const created = await conn.request<Record<string, unknown> | null>(
      'session/create',
      {
        workspace: { workspacePath: req.projectPath, workspaceKey: req.projectPath },
        ...(sessionMcpServers.length > 0 ? { mcpServers: sessionMcpServers } : {}),
      },
      INITIALIZE_TIMEOUT_MS,
    );
    sessionId = extractZcodeSessionId(created);
    if (!sessionId) throw new Error('missing sessionId in session/create');
    req.onSessionCreated(sessionId);
    await conn.request('session/subscribe', { sessionId, deliveryKind: ZCODE_DELIVERY_KIND });

    const desiredMode =
      req.permission === 'danger-full-access'
        ? 'yolo'
        : req.permission === 'read-only'
          ? 'plan'
          : 'auto';
    await conn.request('session/setMode', { sessionId, mode: desiredMode }).catch(() => undefined);
    if (req.model?.trim()) {
      await conn.request('session/setModel', { sessionId, model: req.model.trim() }).catch(() => undefined);
    }

    projection.startTurn(Date.now());
    await conn.request('session/send', { sessionId, content: req.prompt });
    await turnDone;

    return {
      status: 'succeeded',
      sessionId,
      output: collectAssistantMarkdown(projection.snapshotItems()),
    };
  } catch (error) {
    const msg =
      error instanceof ZcodeTimeoutError
        ? 'ZCode handshake timed out'
        : runAbort.signal.aborted
          ? describeUnattendedError(runAbort.signal.reason ?? error)
          : describeUnattendedError(error);
    return {
      status: 'failed',
      ...(sessionId ? { sessionId } : {}),
      error: msg,
    };
  } finally {
    progress.dispose();
    cleanupAbort();
    runAbort.signal.removeEventListener('abort', abortListener);
    await conn.dispose().catch(() => undefined);
    await prepared?.cleanup?.().catch(() => undefined);
    await launchCtx?.cleanup?.().catch(() => undefined);
  }
}

export async function runCodexUnattended(
  host: UnattendedRunnerHost,
  profile: Extract<BackendProfile, { kind: 'codex' }>,
  req: UnattendedRunRequest,
): Promise<UnattendedRunOutcome> {
  const codexCfg = host.getCodexConfig?.() ?? { configuredPath: '', env: host.getEnvForProfile() };
  const located = await locateCodex({
    configuredPath: codexCfg.configuredPath,
    env: codexCfg.env,
    platform: process.platform,
  });
  if (located.kind === 'notFound') {
    return { status: 'failed', error: profile.installHint ?? 'codex executable not found in PATH or settings' };
  }

  const { runAbort, cleanupAbort } = createUnattendedAbort(req);
  let prepared: PreparedBackendLaunch | undefined;
  let launchCtx: UnattendedLaunchContext | undefined;
  try {
    prepared = await host
      .prepareBackendLaunch?.(profile, req.excludeOrchestrationMcp ? { excludeOrchestrationMcp: true } : undefined)
      .catch(() => undefined);
    launchCtx = await prepareUnattendedIsolationContext(host, profile, codexCfg.env, req.projectPath);
  } catch (error) {
    cleanupAbort();
    await prepared?.cleanup?.().catch(() => undefined);
    await launchCtx?.cleanup?.().catch(() => undefined);
    return { status: 'failed', error: describeUnattendedError(error) };
  }
  const launchIsolation = launchCtx?.isolation;
  const projection = new CodexSessionProjection(req.projectPath);
  const progress = createProgressReporter(req.onProgress);
  let threadId: string | undefined;
  let activeTurnId: string | undefined;
  const { turnDone, resolveTurnDone, rejectTurnDone } = createTurnDeferred();

  const permMode =
    req.permission === 'danger-full-access'
      ? 'danger-full-access'
      : req.permission === 'read-only'
        ? 'read-only'
        : 'full-auto';
  const permCfg = codexPermissionConfig(permMode);

  const codexModelArgs: string[] = [];
  if (req.model?.trim()) codexModelArgs.push('-c', `model="${req.model.trim()}"`);
  if (req.reasoningEffort) codexModelArgs.push('-c', `model_reasoning_effort="${req.reasoningEffort}"`);

  const conn = new CodexConnection({
    command: located.command,
    args: [
      'app-server',
      '--listen',
      'stdio://',
      ...(prepared?.extraArgs ?? []),
      ...(launchCtx?.extraArgs ?? []),
      ...codexModelArgs,
    ],
    cwd: req.projectPath,
    env: launchCtx?.env ?? codexCfg.env,
    ...(launchIsolation ? { isolation: launchIsolation } : {}),
    log: host.log,
    onStderr: (line) => host.runtimeLog?.(line, 'stderr'),
    onNotification: (method, params) => {
      const obj = params && typeof params === 'object' ? (params as Record<string, unknown>) : {};
      const tid = typeof obj.threadId === 'string' ? obj.threadId : threadId;
      if (threadId && tid && tid !== threadId) return;
      const outcome = projection.applyNotification(method, obj);
      if (projection.activeTurnId) activeTurnId = projection.activeTurnId;
      progress.report(projection.snapshotItems());
      if (outcome.turnEnded) {
        const turn = obj.turn as { status?: unknown; error?: { message?: unknown } } | undefined;
        if (turn?.status === 'failed') {
          rejectTurnDone(
            new Error(typeof turn.error?.message === 'string' ? turn.error.message : 'Codex turn failed'),
          );
        } else {
          resolveTurnDone();
        }
      }
    },
    onRequest: async (method, params) => {
      if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
        return { decision: req.permission === 'danger-full-access' ? 'acceptForSession' : 'decline' };
      }
      if (method === 'item/permissions/requestApproval') {
        const requested =
          params && typeof params === 'object' ? (params as { permissions?: unknown }).permissions : {};
        return {
          permissions: req.permission === 'danger-full-access' ? (requested ?? {}) : {},
          scope: req.permission === 'danger-full-access' ? 'session' : 'turn',
        };
      }
      if (method === 'item/tool/requestUserInput') {
        return { answers: {} };
      }
      if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
        return { decision: req.permission === 'danger-full-access' ? 'approved_for_session' : 'denied' };
      }
      if (method === 'mcpServer/elicitation/request') {
        return { action: 'cancel' };
      }
      throw new CodexError(method, -32601, `${method} is not supported by unattended runner`);
    },
    onExit: (code, signal, stderr) => {
      host.log(`定时 Codex 进程退出（${signal ?? code}）${stderr ? `：${stderr}` : ''}`);
      rejectTurnDone(new Error(stderr || `Codex exited (${signal ?? code})`));
    },
  });

  const abortListener = () => {
    if (threadId && activeTurnId && conn.running) {
      void conn.request('turn/interrupt', { threadId, turnId: activeTurnId }).catch(() => undefined);
    }
    rejectTurnDone(new Error(describeUnattendedError(runAbort.signal.reason ?? 'Scheduled task aborted')));
    void conn.dispose();
  };
  runAbort.signal.addEventListener('abort', abortListener, { once: true });

  try {
    await conn.start();
    await conn.initialize(host.extensionVersion, INITIALIZE_TIMEOUT_MS);
    const started = await conn.request<{ thread?: { id?: string } }>(
      'thread/start',
      {
        cwd: req.projectPath,
        ...(req.model?.trim() ? { model: req.model.trim() } : {}),
        approvalPolicy: permCfg.approvalPolicy,
        sandbox: permCfg.sandbox,
        experimentalRawEvents: false,
        persistExtendedHistory: true,
      },
      INITIALIZE_TIMEOUT_MS,
    );
    threadId = started?.thread?.id;
    if (!threadId) throw new Error('missing thread.id in thread/start');
    req.onSessionCreated(threadId);

    const skillCatalog =
      prepared?.skillMode === 'prompt' && prepared.skills.length > 0
        ? formatSkillsPromptCatalog(prepared.skills)
        : undefined;
    const finalPrompt = skillCatalog ? `${skillCatalog}\n\n${req.prompt}` : req.prompt;

    projection.startTurn(Date.now());
    const turnRes = await conn.request<{ turn?: { id?: string } }>('turn/start', {
      threadId,
      input: buildCodexUserInput(finalPrompt),
      cwd: req.projectPath,
      approvalPolicy: permCfg.approvalPolicy,
      sandboxPolicy: permCfg.sandboxPolicy,
    });
    if (typeof turnRes?.turn?.id === 'string') {
      activeTurnId = turnRes.turn.id;
      projection.activeTurnId = turnRes.turn.id;
    }
    await turnDone;

    return {
      status: 'succeeded',
      sessionId: threadId,
      output: collectAssistantMarkdown(projection.snapshotItems()),
    };
  } catch (error) {
    const msg =
      error instanceof CodexTimeoutError
        ? 'Codex handshake timed out'
        : runAbort.signal.aborted
          ? describeUnattendedError(runAbort.signal.reason ?? error)
          : describeUnattendedError(error);
    return {
      status: 'failed',
      ...(threadId ? { sessionId: threadId } : {}),
      error: msg,
    };
  } finally {
    progress.dispose();
    cleanupAbort();
    runAbort.signal.removeEventListener('abort', abortListener);
    await conn.dispose().catch(() => undefined);
    await prepared?.cleanup?.().catch(() => undefined);
    await launchCtx?.cleanup?.().catch(() => undefined);
  }
}

export async function runPiUnattended(
  host: UnattendedRunnerHost,
  profile: Extract<BackendProfile, { kind: 'pi' }>,
  req: UnattendedRunRequest,
): Promise<UnattendedRunOutcome> {
  const cfg = host.getPiConfig?.() ?? { configuredPath: '', env: host.getEnvForProfile() };
  const located = await locatePi({
    configuredPath: cfg.configuredPath,
    env: cfg.env,
    platform: process.platform,
  });
  if (located.kind === 'notFound') {
    return { status: 'failed', error: profile.installHint ?? 'pi executable not found in PATH or settings' };
  }

  const { runAbort, cleanupAbort } = createUnattendedAbort(req);
  let prepared: PreparedBackendLaunch | undefined;
  let launchCtx: UnattendedLaunchContext | undefined;
  try {
    prepared = await host.prepareBackendLaunch?.(
      profile,
      req.excludeOrchestrationMcp ? { excludeOrchestrationMcp: true } : undefined,
    );
    launchCtx = await prepareUnattendedIsolationContext(host, profile, cfg.env, req.projectPath);
  } catch (error) {
    cleanupAbort();
    await prepared?.cleanup?.().catch(() => undefined);
    await launchCtx?.cleanup?.().catch(() => undefined);
    return { status: 'failed', error: describeUnattendedError(error) };
  }
  const launchIsolation = launchCtx?.isolation;
  const projection = new PiSessionProjection(req.projectPath);
  const progress = createProgressReporter(req.onProgress);
  let sessionId: string | undefined;
  const { turnDone, resolveTurnDone, rejectTurnDone } = createTurnDeferred();

  const piModelArgs: string[] = [];
  if (req.model?.trim()) piModelArgs.push('--model', req.model.trim());
  if (req.reasoningEffort) piModelArgs.push('--thinking', req.reasoningEffort);

  const conn = new PiConnection({
    command: located.command,
    extraArgs: [...(prepared?.extraArgs ?? []), ...(launchCtx?.extraArgs ?? []), ...piModelArgs],
    cwd: req.projectPath,
    env: launchCtx?.env ?? cfg.env,
    ...(launchIsolation ? { isolation: launchIsolation } : {}),
    log: host.log,
    onStderr: (line) => host.runtimeLog?.(line, 'stderr'),
    onEvent: (event) => {
      projection.applyEvent(event);
      progress.report(projection.snapshotItems());
      if (event.type === 'agent_end') {
        const last = projection.snapshotItems().at(-1);
        if (last?.kind === 'notice' && last.level === 'error') {
          rejectTurnDone(new Error(last.text));
        } else {
          resolveTurnDone();
        }
      }
    },
    onUiRequest: async (uiReq) => {
      if (uiReq.method === 'confirm') {
        return { confirmed: req.permission === 'danger-full-access' };
      }
      return { cancelled: true };
    },
    onExit: (code, signal, stderr) => {
      host.log(`定时 Pi 进程退出（${signal ?? code}）${stderr ? `：${stderr}` : ''}`);
      rejectTurnDone(new Error(stderr || `Pi exited (${signal ?? code})`));
    },
  });

  const abortListener = () => {
    if (conn.running) {
      void conn.request('abort').catch(() => undefined);
    }
    rejectTurnDone(new Error(describeUnattendedError(runAbort.signal.reason ?? 'Scheduled task aborted')));
    void conn.dispose();
  };
  runAbort.signal.addEventListener('abort', abortListener, { once: true });

  try {
    await conn.start();
    const state = await conn.request<{ sessionId?: string }>('get_state', {}, INITIALIZE_TIMEOUT_MS);
    sessionId = state?.sessionId;
    if (sessionId) req.onSessionCreated(sessionId);

    const promptBody =
      req.permission === 'read-only'
        ? `[Read-only Scheduled Run: Do not modify files or execute destructive commands.]\n\n${req.prompt}`
        : req.prompt;

    projection.startTurn(Date.now());
    await conn.request('prompt', { message: promptBody });
    await turnDone;

    return {
      status: 'succeeded',
      ...(sessionId ? { sessionId } : {}),
      output: collectAssistantMarkdown(projection.snapshotItems()),
    };
  } catch (error) {
    const msg =
      error instanceof PiTimeoutError
        ? 'Pi RPC handshake timed out'
        : runAbort.signal.aborted
          ? describeUnattendedError(runAbort.signal.reason ?? error)
          : describeUnattendedError(error);
    return {
      status: 'failed',
      ...(sessionId ? { sessionId } : {}),
      error: msg,
    };
  } finally {
    progress.dispose();
    cleanupAbort();
    runAbort.signal.removeEventListener('abort', abortListener);
    await conn.dispose().catch(() => undefined);
    await prepared?.cleanup?.().catch(() => undefined);
    await launchCtx?.cleanup?.().catch(() => undefined);
  }
}

export function resolveAcpUnattendedPermission(
  params: unknown,
  permission: SchedulePermissionPreset,
  projectPath: string,
): { outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } } {
  const { toolCall, options } = (params ?? {}) as {
    toolCall?: AcpToolCall;
    options?: readonly { readonly optionId: string; readonly kind?: string }[];
  };
  if (!options?.length) return { outcome: { outcome: 'cancelled' } };

  // 无人值守权限上限（对标 Kettu）：仅单次放行（allow_once），严禁把 allow_always 持久化写入全局 CLI 权限配置
  const pickAllow = () =>
    options.find((o) => o.kind === 'allow_once') ??
    options.find((o) => o.kind?.startsWith('allow') && o.kind !== 'allow_always') ??
    options.find((o) => o.kind?.startsWith('allow'));
  const pickReject = () =>
    options.find((o) => o.kind === 'reject_once') ??
    options.find((o) => o.kind?.startsWith('reject'));

  let shouldAllow = false;
  if (permission === 'danger-full-access') {
    shouldAllow = true;
  } else if (permission === 'read-only') {
    const kind = toolCall?.kind ?? '';
    shouldAllow = kind === 'read' || kind === 'search';
  } else {
    // workspace-write：允许只读操作与工作区目录内的文件编辑，拒绝任意终端命令或越界写入
    const kind = toolCall?.kind ?? '';
    if (kind === 'read' || kind === 'search') {
      shouldAllow = true;
    } else if (kind === 'edit') {
      const target = toolCall?.locations?.[0]?.path ?? inputFilePath(toolCall?.rawInput);
      if (target && isPathWithinProject(projectPath, target)) {
        shouldAllow = true;
      }
    }
  }

  const chosen = shouldAllow ? pickAllow() : pickReject();
  return chosen
    ? { outcome: { outcome: 'selected', optionId: chosen.optionId } }
    : { outcome: { outcome: 'cancelled' } };
}

export function resolveZcodeUnattendedPermission(
  params: unknown,
  permission: SchedulePermissionPreset,
  projectPath: string,
): { readonly decision: 'allow' | 'deny' } {
  if (permission === 'danger-full-access') return { decision: 'allow' };
  const raw = params && typeof params === 'object' ? (params as Record<string, unknown>) : {};
  const toolName = typeof raw.toolName === 'string' ? raw.toolName : typeof raw.tool === 'string' ? raw.tool : '';
  const variant = toolVariant(toolName);
  if (variant === 'explore') return { decision: 'allow' };
  if (permission === 'workspace-write' && variant === 'edit') {
    const input = parseArguments(raw.input ?? raw.arguments ?? raw.args);
    const target = inputFilePath(input);
    if (target && isPathWithinProject(projectPath, target)) {
      return { decision: 'allow' };
    }
  }
  return { decision: 'deny' };
}

export function pickAcpModeValue(
  options: readonly { readonly value: string; readonly name?: string }[],
  permission: SchedulePermissionPreset,
): string | undefined {
  if (permission === 'danger-full-access') {
    return options.find((o) => /bypass|full[-_]?access|yolo|unrestricted|auto/iu.test(o.value))?.value;
  }
  if (permission === 'read-only') {
    return (
      options.find((o) => /read[-_]?only/iu.test(o.value))?.value ??
      options.find((o) => /plan/iu.test(o.value))?.value
    );
  }
  return undefined;
}

/** 将调用方传入的模型 ID 或显示名匹配到 ACP 选项的规范值；未命中列表时保留原值交由底层校验。 */
export function resolveAcpModelValue(
  options: readonly { readonly value: string; readonly name?: string }[] | undefined,
  requested: string,
): string {
  const clean = requested.trim();
  if (!clean || !options?.length) return clean;
  const exact = options.find((o) => o.value === clean);
  if (exact) return exact.value;
  const lower = clean.toLowerCase();
  const byValueOrName = options.find(
    (o) => o.value.toLowerCase() === lower || o.name?.trim().toLowerCase() === lower,
  );
  if (byValueOrName) return byValueOrName.value;
  const requestedTail = lower.includes('/') ? lower.slice(lower.lastIndexOf('/') + 1) : lower;
  const byTail = options.find((o) => {
    const val = o.value.toLowerCase();
    const tail = val.includes('/') ? val.slice(val.lastIndexOf('/') + 1) : val;
    return tail === requestedTail;
  });
  return byTail ? byTail.value : clean;
}
