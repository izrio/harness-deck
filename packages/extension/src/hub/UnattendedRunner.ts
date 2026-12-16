/**
 * 定时任务无人值守执行器（UnattendedRunner）。
 *
 * 到点新开一个隔离会话，按设置里的权限预设（默认 `danger-full-access`「全部放行」）无人值守跑完，
 * 收集完整 Markdown 输出写回规则历史，并通过 `onSessionCreated` 立即隐藏后台会话 id，不进入左侧会话列表。
 */
import { runDshUnattended } from './unattended/dshUnattended.ts';
import {
  runAcpUnattended,
  runCodexUnattended,
  runPiUnattended,
  runZcodeUnattended,
} from './unattended/rpcUnattended.ts';
import type {
  UnattendedRunOutcome,
  UnattendedRunnerHost,
  UnattendedRunRequest,
} from './unattended/shared.ts';
import { runClaudeUnattended, runCodebuddyUnattended } from './unattended/streamJsonUnattended.ts';

export type {
  SchedulePermissionPreset,
  UnattendedLaunchContext,
  UnattendedRunOutcome,
  UnattendedRunnerHost,
  UnattendedRunRequest,
} from './unattended/shared.ts';

export class UnattendedRunner {
  constructor(private readonly host: UnattendedRunnerHost) {}

  async run(req: UnattendedRunRequest): Promise<UnattendedRunOutcome> {
    if (req.profile.kind === 'dsh') {
      return runDshUnattended(this.host, req);
    }
    if (req.profile.kind === 'zcode') {
      return runZcodeUnattended(this.host, req.profile, req);
    }
    if (req.profile.kind === 'claude') {
      return runClaudeUnattended(this.host, req.profile, req);
    }
    if (req.profile.kind === 'pi') {
      return runPiUnattended(this.host, req.profile, req);
    }
    if (req.profile.kind === 'codex') {
      return runCodexUnattended(this.host, req.profile, req);
    }
    if (req.profile.kind === 'codebuddy') {
      return runCodebuddyUnattended(this.host, req.profile, req);
    }
    return runAcpUnattended(this.host, req.profile, req);
  }
}
