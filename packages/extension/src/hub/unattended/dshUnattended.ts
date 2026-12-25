/**
 * dsh 原生底层的无人值守定时任务运行器：
 * 优先复用活跃客户端并创建隔离工作区会话；若无活跃连接则按配置临时拉起并在完成后关闭。
 */
import { DshClient } from '../../dsh/DshClient.ts';
import type { WireEvent } from '../../dsh/remote/follow.ts';
import { projectEvents } from '../../dsh/view/projector.ts';
import type { PreparedBackendLaunch } from '../../extensions/mcpService.ts';
import { launchRuntime, probeVersion, stopRuntime, type LaunchedRuntime } from '../../runtime/launch.ts';
import { locateDsh } from '../../runtime/locate.ts';
import { checkVersionSupport, MINIMUM_DSH_VERSION } from '../../runtime/version.ts';
import {
  createProgressReporter,
  createUnattendedAbort,
  describeUnattendedError,
  MAX_OUTPUT_CHARS,
  type UnattendedLaunchContext,
  type UnattendedRunOutcome,
  type UnattendedRunnerHost,
  type UnattendedRunRequest,
} from './shared.ts';

export async function runDshUnattended(
  host: UnattendedRunnerHost,
  req: UnattendedRunRequest,
): Promise<UnattendedRunOutcome> {
  const existingClient = host.getActiveDshClient();
  let tempLaunched: LaunchedRuntime | undefined;
  let tempClient: DshClient | undefined;
  const { runAbort, cleanupAbort } = createUnattendedAbort(req);

  const waterfallDisposers: (() => void)[] = [];
  const progress = createProgressReporter(req.onProgress);
  let sessionId: string | undefined;
  let prepared: PreparedBackendLaunch | undefined;
  let launchCtx: UnattendedLaunchContext | undefined;

  try {
    let client = existingClient;
    if (!client) {
      const cfg = host.getDshConfig();
      const located = await locateDsh({ configuredPath: cfg.configuredPath, env: cfg.env, platform: process.platform });
      if (located.kind === 'notFound') {
        return { status: 'failed', error: 'dsh executable not found in PATH or settings' };
      }
      const version = await probeVersion(located.command, cfg.env, undefined, runAbort.signal);
      const support = checkVersionSupport(version);
      if (support.kind !== 'supported') {
        return { status: 'failed', error: `Unsupported dsh version ${version} (minimum ${MINIMUM_DSH_VERSION})` };
      }
      prepared = await host.prepareBackendLaunch?.(
        req.profile,
        req.excludeOrchestrationMcp ? { excludeOrchestrationMcp: true } : undefined,
      );
      launchCtx = await host.prepareLaunchContext?.(req.profile, cfg.env, { projectPath: req.projectPath });
      const launchIsolation = launchCtx?.isolation;
      const launcherArgs = [
        ...(prepared?.launcherArgs ?? []),
        ...(launchCtx?.launcherArgs ?? []),
      ];
      tempLaunched = await launchRuntime({
        command: located.command,
        profile: cfg.profile,
        ...(launcherArgs.length > 0 ? { launcherArgs } : {}),
        cwd: req.projectPath,
        env: launchCtx?.env ?? cfg.env,
        ...(launchIsolation ? { isolation: launchIsolation } : {}),
        onOutput: host.runtimeLog,
        signal: runAbort.signal,
      });
      tempClient = await DshClient.connect({
        origin: tempLaunched.origin,
        token: tempLaunched.token,
        log: host.log,
      });
      client = tempClient;
    }

    const { workspaceId } = await client.ensureWorkspace(req.projectPath).catch(() => ({ workspaceId: undefined }));
    sessionId = await client.createSession(workspaceId ? { workspaceId } : { cwd: req.projectPath });
    // 在发任何消息前立即登记隐藏会话 id，确保前台会话列表和交互服务都忽略该会话
    req.onSessionCreated(sessionId);
    const targetSessionId = sessionId;

    waterfallDisposers.push(
      client.events.onWaterfall('approval/request', async (wfReq) => {
        if (wfReq.agentId !== targetSessionId) return { kind: 'next' };
        const allow = req.permission === 'danger-full-access';
        return { kind: 'result', value: allow ? 'allowed-once' : 'rejected' };
      }),
      client.events.onWaterfall('user-questions/request', async (wfReq) => {
        if (wfReq.agentId !== targetSessionId) return { kind: 'next' };
        // 无人值守模式不挂起等待人工回答，直接取消提问让智能体自行决策收尾
        return { kind: 'result', value: { cancelled: true } };
      }),
    );

    await client.executeCommand(sessionId, `/permission ${req.permission}`).catch((err: unknown) => {
      host.log(`定时任务设置权限预设 ${req.permission} 提示：${describeUnattendedError(err)}`);
    });
    if (req.model?.trim()) {
      await client.executeCommand(sessionId, `/model ${req.model.trim()}`).catch((err: unknown) => {
        host.log(`定时任务切换模型 ${req.model} 提示：${describeUnattendedError(err)}`);
      });
    }

    const events: WireEvent[] = [];
    const seenSeqs = new Set<number>();
    let sawTurnStart = false;
    let turnEnded = false;

    const followAbort = new AbortController();
    const onRunAbort = () => followAbort.abort(runAbort.signal.reason);
    runAbort.signal.addEventListener('abort', onRunAbort, { once: true });

    const pushEvent = (event: WireEvent) => {
      if (seenSeqs.has(event.seq)) return;
      seenSeqs.add(event.seq);
      events.push(event);
      if (event.type === 'turn/start') sawTurnStart = true;
      if (event.type === 'turn/end' && sawTurnStart) {
        turnEnded = true;
        followAbort.abort();
      } else if (req.onProgress && sawTurnStart) {
        progress.report(projectEvents({ events, workspacePath: req.projectPath }).items);
      }
    };

    const followTask = (async () => {
      try {
        for await (const frame of client.follow(targetSessionId, followAbort.signal, host.log)) {
          if (frame.type === 'snapshot') {
            for (const rec of frame.records) pushEvent(rec.event);
          } else if (frame.type === 'event') {
            pushEvent(frame.event);
          }
          if (turnEnded) break;
        }
      } catch (err) {
        if (!followAbort.signal.aborted) throw err;
      }
    })();

    await client.prompt(sessionId, req.prompt);
    await followTask;

    if (runAbort.signal.aborted && !turnEnded) {
      await client.cancel(sessionId).catch(() => undefined);
      return {
        status: 'failed',
        sessionId,
        error: describeUnattendedError(runAbort.signal.reason ?? 'Scheduled task aborted'),
      };
    }

    const projected = projectEvents({ events, workspacePath: req.projectPath });
    const assistantTexts = projected.items
      .filter((item): item is Extract<typeof item, { kind: 'assistant' }> => item.kind === 'assistant')
      .map((item) => item.markdown.trim())
      .filter(Boolean);
    const errorNotices = projected.items
      .filter((item): item is Extract<typeof item, { kind: 'notice' }> => item.kind === 'notice' && item.level === 'error')
      .map((item) => item.text.trim())
      .filter(Boolean);

    const output = assistantTexts.join('\n\n').slice(0, MAX_OUTPUT_CHARS);
    if (errorNotices.length > 0 && !output) {
      return {
        status: 'failed',
        sessionId,
        error: errorNotices.join('\n'),
      };
    }
    return {
      status: 'succeeded',
      sessionId,
      output: output || (errorNotices.length > 0 ? errorNotices.join('\n') : ''),
    };
  } catch (error) {
    return {
      status: 'failed',
      ...(sessionId ? { sessionId } : {}),
      error: describeUnattendedError(error),
    };
  } finally {
    progress.dispose();
    cleanupAbort();
    for (const dispose of waterfallDisposers) dispose();
    tempClient?.close();
    if (tempLaunched) {
      await stopRuntime(tempLaunched.child).catch(() => undefined);
    }
    await prepared?.cleanup?.().catch(() => undefined);
    await launchCtx?.cleanup?.().catch(() => undefined);
  }
}
