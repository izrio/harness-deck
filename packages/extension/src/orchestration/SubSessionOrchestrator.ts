/**
 * 单会话多智能体协作编排器（SubSessionOrchestrator，对标 Kettu）：
 *
 * - 支持在当前会话内并发启动多个子会话（通过 `UnattendedRunner` 复用 Halo 全部 7 类底层运行时与第三方/官方账号隔离）；
 * - 支持 `after` 有向无环依赖编排（前置全部成功才启动，并自动注入前置摘要；任一前置失败/停止时级联取消下游）；
 * - 支持 `retry_of` 重试、级联 `stop(id, cascade)`、`waitFor(ids, mode)` 与草稿标签 `rebindParentKey`；
 * - 严格按设置里的 `OrchestrationPreferences.permissionPolicy` 执行 Kettu 式权限上限保护，防止子代理提权。
 */
import { randomUUID } from 'node:crypto';
import type {
  AgentProfile,
  OrchestrationPreferences,
  SubSessionOrigin,
  SubSessionPermissionPolicy,
  SubSessionPermissionPreset,
  SubSessionsState,
  SubSessionStatus,
  SubSessionView,
} from '@harness-deck/shared';
import type { BackendProfile } from '../backend/types.ts';
import { composeAgentPrompt } from '../hub/AgentStore.ts';
import type { UnattendedRunner } from '../hub/UnattendedRunner.ts';

const MAX_RECORDS = 120;
const MAX_UPSTREAM_OUTPUT_CHARS = 8_000;
const DEFAULT_WAIT_TIMEOUT_MS = 5 * 60_000;

export const DEFAULT_ORCHESTRATION_PREFERENCES: OrchestrationPreferences = {
  enabled: true,
  permissionPolicy: 'inherit-capped',
  maxConcurrency: 4,
};

const PERMISSION_RANK: Readonly<Record<SubSessionPermissionPreset, number>> = {
  'read-only': 0,
  'workspace-write': 1,
  'danger-full-access': 2,
};

const RANK_TO_PERMISSION: readonly SubSessionPermissionPreset[] = [
  'read-only',
  'workspace-write',
  'danger-full-access',
];

function isTerminalStatus(status: SubSessionStatus): boolean {
  return status === 'succeeded' || status === 'failed' || status === 'cancelled';
}

/** 将主会话当前可能各异的权限/模式字符串归一为标准 3 档权限等级。 */
export function classifyParentPermission(rawPreset?: string): SubSessionPermissionPreset {
  const clean = rawPreset?.trim() ?? '';
  if (!clean) return 'workspace-write';
  if (/^(?:danger[-_ ]?full[-_ ]?access|bypass[-_ ]?permissions?|bypass|yolo|dont[-_ ]?ask|full[-_ ]?access|unrestricted|always[-_ ]?allow)$/iu.test(clean)) {
    return 'danger-full-access';
  }
  if (/^(?:read[-_ ]?only|readonly|plan|plan[-_ ]?mode|architect)$/iu.test(clean)) {
    return 'read-only';
  }
  if (/bypass|yolo|full[-_ ]?access|dont[-_ ]?ask|skip[-_ ]?permission|unrestricted/iu.test(clean)) {
    return 'danger-full-access';
  }
  if (/read[-_ ]?only|\bplan\b/iu.test(clean)) {
    return 'read-only';
  }
  return 'workspace-write';
}

/**
 * 解析子会话实际生效的权限预设（严格对齐 Kettu #2727 / #2983）：
 * - 用户在输入框主动委派（`user-composer`）且显式指定档位时尊重用户选择；
 * - 智能体通过 MCP 自动启动（`agent-mcp`）时，严格受 `policy` 与父会话自身权限双上限约束：
 *   - `inherit-capped`：继承父会话，但不高于 `workspace-write`；
 *   - `inherit-full`：仅当父会话本身处于 `danger-full-access` 时才允许子会话继承全放行；
 *   - `read-only` / `workspace-write`：硬性封顶。
 */
export function resolveSubSessionPermission(params: {
  readonly policy: SubSessionPermissionPolicy;
  readonly parentPermission?: string;
  readonly requested?: SubSessionPermissionPreset;
  readonly profileDefault?: SubSessionPermissionPreset;
  readonly origin: SubSessionOrigin;
}): SubSessionPermissionPreset {
  const parentLevel = classifyParentPermission(params.parentPermission);
  const parentRank = PERMISSION_RANK[parentLevel];

  let ceilingRank: number;
  switch (params.policy) {
    case 'read-only':
      ceilingRank = 0;
      break;
    case 'workspace-write':
      ceilingRank = 1;
      break;
    case 'inherit-full':
      ceilingRank = parentRank;
      break;
    case 'inherit-capped':
    default:
      ceilingRank = Math.min(parentRank, 1);
      break;
  }

  if (params.origin === 'user-composer') {
    if (params.requested) return params.requested;
    const desired = params.profileDefault ?? parentLevel;
    return RANK_TO_PERMISSION[Math.min(PERMISSION_RANK[desired], ceilingRank)]!;
  }

  const target = params.requested ?? params.profileDefault ?? parentLevel;
  const clampedRank = Math.min(PERMISSION_RANK[target], ceilingRank);
  return RANK_TO_PERMISSION[clampedRank]!;
}

export function deriveSubSessionTitle(explicitTitle: string | undefined, prompt: string): string {
  const cleanExplicit = explicitTitle?.trim();
  if (cleanExplicit) return cleanExplicit.slice(0, 80);
  const firstLine = prompt
    .replace(/\r/gu, '')
    .split('\n')
    .map((l) => l.trim())
    .find((l) => Boolean(l) && !l.startsWith('<'));
  const base = (firstLine ?? prompt.trim()).replace(/\s+/gu, ' ');
  if (!base) return 'Sub-session';
  return base.length > 60 ? `${base.slice(0, 60)}…` : base;
}

export function buildUpstreamContextPrompt(upstreams: readonly SubSessionView[], rawPrompt: string): string {
  if (upstreams.length === 0) return rawPrompt;
  const sections = upstreams.map((up) => {
    const body = (up.output?.trim() || up.error?.trim() || '(no output)').slice(0, MAX_UPSTREAM_OUTPUT_CHARS);
    const agentLabel = (up.agentName ?? up.backendName).replace(/"/gu, "'");
    const safeTitle = up.title.replace(/"/gu, "'");
    return [
      `<sub_session id="${up.id}" title="${safeTitle}" agent="${agentLabel}" status="${up.status}">`,
      body,
      '</sub_session>',
    ].join('\n');
  });
  return `<upstream_sub_sessions>\n${sections.join('\n')}\n</upstream_sub_sessions>\n\n${rawPrompt}`;
}

export interface StartSubSessionInput {
  readonly parentKey: string;
  readonly parentBackendId: string;
  readonly parentSessionId?: string;
  readonly parentTabKey?: string;
  readonly parentPermission?: string;
  readonly projectPath: string;
  readonly backendId?: string;
  readonly agentId?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly title?: string;
  readonly prompt: string;
  readonly permission?: SubSessionPermissionPreset;
  readonly after?: readonly string[];
  readonly retryOf?: string;
  readonly origin: SubSessionOrigin;
  readonly autoReport?: boolean;
  readonly wait?: boolean;
  readonly timeoutMs?: number;
}

export interface WaitSubSessionsResult {
  readonly timedOut: boolean;
  readonly sessions: readonly SubSessionView[];
}

export interface SubSessionOrchestratorDeps {
  readonly runner: Pick<UnattendedRunner, 'run'>;
  readonly getProfiles: () => readonly BackendProfile[];
  readonly getBackendAvailability?: (backendId: string) => boolean | undefined;
  readonly getAgentProfiles: () => readonly AgentProfile[];
  readonly getPreferences: () => OrchestrationPreferences;
  readonly isWorkspaceTrusted: () => boolean;
  readonly onChange: (state: SubSessionsState) => void;
  readonly onChildSessionCreated?: (backendId: string, sessionId: string) => void;
  readonly onAutoReport?: (subSession: SubSessionView) => Promise<boolean>;
  readonly log: (line: string) => void;
  readonly now?: () => number;
}

interface SubSessionRecord {
  view: SubSessionView;
  readonly rawPrompt: string;
  readonly timeoutMs?: number;
}

interface Waiter {
  readonly ids: ReadonlySet<string>;
  readonly mode: 'all' | 'any';
  readonly check: () => void;
}

export class SubSessionOrchestrator {
  private readonly records = new Map<string, SubSessionRecord>();
  private readonly aborts = new Map<string, AbortController>();
  private readonly waiters = new Set<Waiter>();
  private disposed = false;

  constructor(private readonly deps: SubSessionOrchestratorDeps) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  getState(): SubSessionsState {
    return {
      items: [...this.records.values()].map((r) => r.view),
    };
  }

  list(parentKey?: string): readonly SubSessionView[] {
    const items = [...this.records.values()].map((r) => r.view);
    if (!parentKey) return items;
    return items.filter((item) => item.parentKey === parentKey);
  }

  get(id: string): SubSessionView | undefined {
    return this.records.get(id)?.view;
  }

  isKnownChildSessionId(sessionId: string | undefined): boolean {
    const clean = sessionId?.trim();
    if (!clean) return false;
    for (const record of this.records.values()) {
      if (record.view.childSessionId === clean) return true;
    }
    return false;
  }

  async start(input: StartSubSessionInput): Promise<SubSessionView> {
    if (this.disposed) {
      throw new Error('Orchestrator is disposed');
    }
    if (!this.deps.isWorkspaceTrusted()) {
      throw new Error('Workspace is untrusted; cannot start sub-sessions');
    }
    const rawPrompt = input.prompt.trim();
    if (!rawPrompt) {
      throw new Error('Sub-session prompt cannot be empty');
    }

    const profiles = this.deps.getProfiles();
    const agents = this.deps.getAgentProfiles();
    const agentProfile = input.agentId ? agents.find((a) => a.id === input.agentId) : undefined;
    if (input.agentId && !agentProfile) {
      throw new Error(`Unknown agent profile: ${input.agentId}`);
    }

    const resolvedBackendId = input.backendId?.trim() || agentProfile?.backendId || input.parentBackendId;
    const profile = profiles.find((p) => p.id === resolvedBackendId);
    if (!profile) {
      throw new Error(`Unknown runtime backend: ${resolvedBackendId}`);
    }

    if (this.deps.getBackendAvailability?.(profile.id) === false) {
      throw new Error(`Runtime backend "${profile.name}" (${profile.id}) is not available`);
    }

    const prefs = this.deps.getPreferences();
    const permission = resolveSubSessionPermission({
      policy: prefs.permissionPolicy,
      ...(input.parentPermission ? { parentPermission: input.parentPermission } : {}),
      ...(input.permission ? { requested: input.permission } : {}),
      ...(agentProfile ? { profileDefault: agentProfile.tools.permissionPreset } : {}),
      origin: input.origin,
    });

    const afterIds = input.after?.map((id) => id.trim()).filter(Boolean) ?? [];
    for (const depId of afterIds) {
      if (!this.records.has(depId)) {
        throw new Error(`Unknown upstream sub-session dependency: ${depId}`);
      }
    }

    const id = `sub-${randomUUID().slice(0, 8)}`;
    const afterSet = new Set(afterIds);
    if (afterSet.has(id) || this.detectCycle(id, afterIds)) {
      throw new Error('Cyclic dependency detected in sub-session `after` graph');
    }

    const createdAt = this.now();
    const failedDep = afterIds
      .map((depId) => this.records.get(depId)?.view)
      .find((dep) => dep && (dep.status === 'failed' || dep.status === 'cancelled'));

    const inheritAgentModel = Boolean(agentProfile && agentProfile.backendId === profile.id);
    const resolvedModel =
      input.model?.trim() || (inheritAgentModel ? agentProfile?.model?.trim() : undefined) || undefined;
    const resolvedReasoningEffort =
      input.reasoningEffort?.trim() ||
      (inheritAgentModel ? agentProfile?.reasoningEffort?.trim() : undefined) ||
      undefined;

    const initialStatus: SubSessionStatus = failedDep ? 'failed' : 'queued';
    const view: SubSessionView = {
      id,
      parentKey: input.parentKey,
      parentBackendId: input.parentBackendId,
      ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
      ...(input.parentTabKey ? { parentTabKey: input.parentTabKey } : {}),
      backendId: profile.id,
      backendName: profile.name,
      ...(agentProfile ? { agentId: agentProfile.id, agentName: agentProfile.name } : {}),
      ...(resolvedModel ? { model: resolvedModel } : {}),
      ...(resolvedReasoningEffort ? { reasoningEffort: resolvedReasoningEffort } : {}),
      title: deriveSubSessionTitle(input.title, rawPrompt),
      prompt: rawPrompt,
      projectPath: input.projectPath,
      permission,
      origin: input.origin,
      status: initialStatus,
      ...(afterIds.length > 0 ? { after: afterIds } : {}),
      ...(input.retryOf ? { retryOf: input.retryOf } : {}),
      createdAt,
      ...(failedDep
        ? {
            endedAt: createdAt,
            error: `Upstream dependency ${failedDep.id} (${failedDep.title}) ${failedDep.status}`,
          }
        : {}),
      ...(input.autoReport !== undefined ? { autoReport: input.autoReport } : {}),
    };

    this.records.set(id, {
      view,
      rawPrompt,
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    });
    this.pruneOldTerminalRecords();
    this.emitChange();
    this.pumpQueue();

    if (input.wait && !isTerminalStatus(this.records.get(id)?.view.status ?? initialStatus)) {
      await this.waitFor([id], {
        mode: 'all',
        timeoutMs: input.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS,
      });
    }

    return this.records.get(id)?.view ?? view;
  }

  stop(id: string, cascade = true): readonly string[] {
    const initial = this.records.get(id);
    if (!initial) return [];

    const toStop = new Set<string>([id]);
    const stoppedChildSessionIds = new Set<string>();
    if (initial.view.childSessionId) stoppedChildSessionIds.add(initial.view.childSessionId);

    if (cascade) {
      let expanded = true;
      while (expanded) {
        expanded = false;
        for (const rec of this.records.values()) {
          if (toStop.has(rec.view.id) || isTerminalStatus(rec.view.status)) continue;
          const dependsOnStopped = rec.view.after?.some((depId) => toStop.has(depId)) ?? false;
          const childOfStopped =
            rec.view.parentSessionId !== undefined && stoppedChildSessionIds.has(rec.view.parentSessionId);
          if (dependsOnStopped || childOfStopped) {
            toStop.add(rec.view.id);
            if (rec.view.childSessionId) stoppedChildSessionIds.add(rec.view.childSessionId);
            expanded = true;
          }
        }
      }
    }

    const stoppedIds: string[] = [];
    const now = this.now();
    for (const targetId of toStop) {
      const rec = this.records.get(targetId);
      if (!rec || isTerminalStatus(rec.view.status)) continue;
      rec.view = {
        ...rec.view,
        status: 'cancelled',
        endedAt: now,
        error: targetId === id ? 'Stopped' : `Cascade stopped after ${id}`,
      };
      const controller = this.aborts.get(targetId);
      if (controller) {
        this.aborts.delete(targetId);
        controller.abort(new Error(rec.view.error));
      }
      stoppedIds.push(targetId);
    }

    if (stoppedIds.length > 0) {
      this.notifyWaiters();
      this.emitChange();
      this.pumpQueue();
    }
    return stoppedIds;
  }

  stopAll(parentKey?: string): readonly string[] {
    const stopped: string[] = [];
    for (const rec of [...this.records.values()]) {
      if (parentKey && rec.view.parentKey !== parentKey) continue;
      if (isTerminalStatus(rec.view.status)) continue;
      for (const sid of this.stop(rec.view.id, true)) {
        if (!stopped.includes(sid)) stopped.push(sid);
      }
    }
    return stopped;
  }

  async retry(id: string): Promise<SubSessionView> {
    const existing = this.records.get(id);
    if (!existing) {
      throw new Error(`Sub-session not found: ${id}`);
    }
    const v = existing.view;
    const validAfter = v.after?.filter((depId) => this.records.has(depId));
    return this.start({
      parentKey: v.parentKey,
      parentBackendId: v.parentBackendId,
      ...(v.parentSessionId ? { parentSessionId: v.parentSessionId } : {}),
      ...(v.parentTabKey ? { parentTabKey: v.parentTabKey } : {}),
      parentPermission: v.permission,
      projectPath: v.projectPath,
      backendId: v.backendId,
      ...(v.agentId ? { agentId: v.agentId } : {}),
      ...(v.model ? { model: v.model } : {}),
      ...(v.reasoningEffort ? { reasoningEffort: v.reasoningEffort } : {}),
      title: v.title,
      prompt: existing.rawPrompt,
      permission: v.permission,
      ...(validAfter && validAfter.length > 0 ? { after: validAfter } : {}),
      retryOf: v.id,
      origin: v.origin,
      ...(v.autoReport !== undefined ? { autoReport: v.autoReport } : {}),
      ...(existing.timeoutMs !== undefined ? { timeoutMs: existing.timeoutMs } : {}),
    });
  }

  waitFor(
    ids: readonly string[],
    opts?: { readonly mode?: 'all' | 'any'; readonly timeoutMs?: number },
  ): Promise<WaitSubSessionsResult> {
    const targetIds = ids.map((id) => id.trim()).filter(Boolean);
    const mode = opts?.mode ?? 'all';
    const timeoutMs = Math.max(100, Math.min(opts?.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS, 30 * 60_000));

    const snapshotSessions = () =>
      targetIds
        .map((id) => this.records.get(id)?.view)
        .filter((v): v is SubSessionView => v !== undefined);

    const isSatisfied = (): boolean => {
      if (targetIds.length === 0) return true;
      const views = targetIds.map((id) => this.records.get(id)?.view);
      if (mode === 'any') {
        return views.some((v) => v === undefined || isTerminalStatus(v.status));
      }
      return views.every((v) => v === undefined || isTerminalStatus(v.status));
    };

    if (isSatisfied()) {
      return Promise.resolve({ timedOut: false, sessions: snapshotSessions() });
    }

    return new Promise<WaitSubSessionsResult>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waiter: Waiter = {
        ids: new Set(targetIds),
        mode,
        check: () => {
          if (isSatisfied()) {
            cleanup();
            resolve({ timedOut: false, sessions: snapshotSessions() });
          }
        },
      };
      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        this.waiters.delete(waiter);
      };
      timer = setTimeout(() => {
        cleanup();
        resolve({ timedOut: true, sessions: snapshotSessions() });
      }, timeoutMs);
      timer.unref?.();
      this.waiters.add(waiter);
    });
  }

  rebindParentKey(oldKey: string, newKey: string, newSessionId?: string): void {
    if (!oldKey || !newKey || oldKey === newKey) return;
    let changed = false;
    for (const rec of this.records.values()) {
      if (rec.view.parentKey !== oldKey) continue;
      rec.view = {
        ...rec.view,
        parentKey: newKey,
        ...(newSessionId ? { parentSessionId: newSessionId } : {}),
      };
      changed = true;
    }
    if (changed) this.emitChange();
  }

  markReported(id: string): void {
    const rec = this.records.get(id);
    if (!rec || rec.view.reportedToParent) return;
    rec.view = { ...rec.view, reportedToParent: true };
    this.emitChange();
  }

  dismiss(id: string): boolean {
    const rec = this.records.get(id);
    if (!rec) return false;
    if (!isTerminalStatus(rec.view.status)) {
      this.stop(id, true);
    }
    const deleted = this.records.delete(id);
    if (deleted) this.emitChange();
    return deleted;
  }

  clearCompleted(parentKey?: string): number {
    let removed = 0;
    for (const [id, rec] of [...this.records.entries()]) {
      if (parentKey && rec.view.parentKey !== parentKey) continue;
      if (isTerminalStatus(rec.view.status)) {
        this.records.delete(id);
        removed += 1;
      }
    }
    if (removed > 0) this.emitChange();
    return removed;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const [id, controller] of this.aborts.entries()) {
      const rec = this.records.get(id);
      if (rec && !isTerminalStatus(rec.view.status)) {
        rec.view = {
          ...rec.view,
          status: 'cancelled',
          endedAt: this.now(),
          error: 'Host disposed',
        };
      }
      controller.abort(new Error('Host disposed'));
    }
    this.aborts.clear();
    this.notifyWaiters();
  }

  private detectCycle(rootId: string, immediateDeps: readonly string[]): boolean {
    const visiting = new Set<string>();
    const queue = [...immediateDeps];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (cur === rootId) return true;
      if (visiting.has(cur)) continue;
      visiting.add(cur);
      const nextDeps = this.records.get(cur)?.view.after;
      if (nextDeps) {
        for (const dep of nextDeps) {
          queue.push(dep);
        }
      }
    }
    return false;
  }

  private pumpQueue(): void {
    if (this.disposed) return;
    const maxConcurrency = Math.max(1, Math.min(8, this.deps.getPreferences().maxConcurrency || 4));
    let runningCount = 0;
    for (const rec of this.records.values()) {
      if (rec.view.status === 'running') runningCount += 1;
    }

    let stateChanged = false;
    let progress = true;
    while (progress) {
      progress = false;
      for (const rec of this.records.values()) {
        if (rec.view.status !== 'queued') continue;
        const afterIds = rec.view.after ?? [];
        const failedDep = afterIds
          .map((depId) => ({ depId, dep: this.records.get(depId)?.view }))
          .find(({ dep }) => !dep || dep.status === 'failed' || dep.status === 'cancelled');

        if (failedDep) {
          rec.view = {
            ...rec.view,
            status: 'cancelled',
            endedAt: this.now(),
            error: `Upstream dependency ${failedDep.depId} ${failedDep.dep?.status ?? 'missing'}`,
          };
          stateChanged = true;
          progress = true;
          continue;
        }

        const allDepsSucceeded = afterIds.every((depId) => this.records.get(depId)?.view.status === 'succeeded');
        if (!allDepsSucceeded) continue;
        if (runningCount >= maxConcurrency) continue;

        const profile = this.deps.getProfiles().find((p) => p.id === rec.view.backendId);
        if (!profile) {
          rec.view = {
            ...rec.view,
            status: 'failed',
            endedAt: this.now(),
            error: `Runtime backend not found: ${rec.view.backendId}`,
          };
          stateChanged = true;
          progress = true;
          continue;
        }

        const controller = new AbortController();
        this.aborts.set(rec.view.id, controller);
        rec.view = {
          ...rec.view,
          status: 'running',
          startedAt: this.now(),
        };
        runningCount += 1;
        stateChanged = true;
        this.launchRecord(rec, profile, controller);
      }
    }

    if (stateChanged) {
      this.notifyWaiters();
      this.emitChange();
    }
  }

  private launchRecord(rec: SubSessionRecord, profile: BackendProfile, controller: AbortController): void {
    const upstreams = (rec.view.after ?? [])
      .map((depId) => this.records.get(depId)?.view)
      .filter((v): v is SubSessionView => v !== undefined);
    const taskPrompt = buildUpstreamContextPrompt(upstreams, rec.rawPrompt);
    const agentProfile = rec.view.agentId
      ? this.deps.getAgentProfiles().find((a) => a.id === rec.view.agentId)
      : undefined;
    const effectivePrompt = agentProfile ? composeAgentPrompt(agentProfile, taskPrompt) : taskPrompt;

    const id = rec.view.id;
    void (async () => {
      let outcome: { status: 'succeeded' | 'failed'; sessionId?: string; output?: string; error?: string };
      try {
        outcome = await this.deps.runner.run({
          profile,
          projectPath: rec.view.projectPath,
          prompt: effectivePrompt,
          permission: rec.view.permission,
          ...(rec.view.model ? { model: rec.view.model } : {}),
          ...(rec.view.reasoningEffort ? { reasoningEffort: rec.view.reasoningEffort } : {}),
          excludeOrchestrationMcp: true,
          signal: controller.signal,
          ...(rec.timeoutMs !== undefined ? { timeoutMs: rec.timeoutMs } : {}),
          onSessionCreated: (sessionId) => {
            this.deps.onChildSessionCreated?.(profile.id, sessionId);
            const current = this.records.get(id);
            if (current && current.view.childSessionId !== sessionId) {
              current.view = { ...current.view, childSessionId: sessionId };
              this.emitChange();
            }
          },
        });
      } catch (error) {
        outcome = {
          status: 'failed',
          error: error instanceof Error ? error.message : String(error),
        };
      }

      this.aborts.delete(id);
      const current = this.records.get(id);
      if (!current) {
        this.pumpQueue();
        return;
      }

      const wasCancelled = current.view.status === 'cancelled' || (controller.signal.aborted && !this.disposed);
      const endedAt = this.now();
      if (wasCancelled) {
        current.view = {
          ...current.view,
          status: 'cancelled',
          endedAt: current.view.endedAt ?? endedAt,
          ...(outcome.sessionId && !current.view.childSessionId ? { childSessionId: outcome.sessionId } : {}),
          ...(outcome.output ? { output: outcome.output } : {}),
          ...(current.view.error ? {} : { error: 'Stopped' }),
        };
      } else {
        current.view = {
          ...current.view,
          status: outcome.status,
          endedAt,
          ...(outcome.sessionId && !current.view.childSessionId ? { childSessionId: outcome.sessionId } : {}),
          ...(outcome.output ? { output: outcome.output } : {}),
          ...(outcome.error ? { error: outcome.error } : {}),
        };
      }

      this.notifyWaiters();
      this.emitChange();
      this.pumpQueue();

      if (current.view.autoReport && current.view.status !== 'cancelled' && this.deps.onAutoReport) {
        try {
          const reported = await this.deps.onAutoReport(current.view);
          if (reported) this.markReported(id);
        } catch (error) {
          this.deps.log(`自动回传子会话结果失败（${id}）：${error instanceof Error ? error.message : String(error)}`);
        }
      }
    })();
  }

  private notifyWaiters(): void {
    for (const waiter of [...this.waiters]) {
      waiter.check();
    }
  }

  private pruneOldTerminalRecords(): void {
    if (this.records.size <= MAX_RECORDS) return;
    const terminals = [...this.records.values()]
      .filter((r) => isTerminalStatus(r.view.status))
      .sort((a, b) => (a.view.endedAt ?? a.view.createdAt) - (b.view.endedAt ?? b.view.createdAt));
    const excess = this.records.size - MAX_RECORDS;
    for (let i = 0; i < excess && i < terminals.length; i += 1) {
      this.records.delete(terminals[i]!.view.id);
    }
  }

  private emitChange(): void {
    this.deps.onChange(this.getState());
  }
}
