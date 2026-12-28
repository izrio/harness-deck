/**
 * 工作台总览聚合器（overviewBuilder）：纯函数聚合「等我、待办、在跑、接下来、未读」五块实时状态。
 */
import { basename } from 'node:path';
import type {
  OverviewRunningItem,
  OverviewTodoItem,
  OverviewUnreadItem,
  OverviewUpcomingItem,
  OverviewWaitingItem,
  ProjectSessionGroup,
  SubSessionView,
  WorkbenchOverview,
} from '@harness-deck/shared';
import type { BackendProfile } from '../backend/types.ts';
import { resolveEnclosingProjectPath } from '../projects/ProjectService.ts';
import type { StoredScheduleData } from './ScheduleEngine.ts';
import type { StoredRegistrySession } from './sessionRegistry.ts';
import type { ActiveControllerContext } from './WorkbenchHub.ts';

export interface BuildOverviewInput {
  readonly locale: 'zh' | 'en';
  readonly now: number;
  readonly profiles: readonly BackendProfile[];
  readonly activeCtx: ActiveControllerContext | undefined;
  readonly contexts: readonly ActiveControllerContext[];
  readonly sessionGroups: readonly ProjectSessionGroup[];
  readonly scheduleRules: StoredScheduleData['rules'];
  readonly runningRuleIds: ReadonlySet<string>;
  readonly subSessions?: readonly SubSessionView[];
  readonly registryEntries: Iterable<[string, StoredRegistrySession]>;
  readonly knownProjectPaths: readonly string[];
  readonly isHiddenSession: (sessionId: string, backendId?: string) => boolean;
  readonly isDeletedSession: (backendId: string, sessionId: string) => boolean;
}

export function buildOverview(input: BuildOverviewInput): WorkbenchOverview {
  const {
    locale,
    now,
    profiles,
    activeCtx,
    contexts,
    sessionGroups,
    scheduleRules,
    runningRuleIds,
    subSessions,
    registryEntries,
    knownProjectPaths,
    isHiddenSession,
    isDeletedSession,
  } = input;
  const zh = locale === 'zh';
  const backendNameOf = (id: string) => profiles.find((p) => p.id === id)?.name ?? id;

  // 1. 等我（waiting）：所有保活底层当前会话的审批/提问/计划确认 + 其他会话里的待处理请求
  const waiting: OverviewWaitingItem[] = [];
  const seenAttentionSessions = new Set<string>();
  const seenInteractionIds = new Set<string>();
  const orderedContexts = activeCtx
    ? [activeCtx, ...contexts.filter((c) => c.backendId !== activeCtx.backendId)]
    : contexts;
  for (const ctx of orderedContexts) {
    if (ctx.snapshot.interactions.length === 0) continue;
    const currentSessionId = ctx.snapshot.session.id;
    const projectName = basename(ctx.workspacePath) || ctx.workspacePath;
    const lastAssistantText = currentSessionId ? ctx.latestAssistantText(currentSessionId)?.slice(0, 600) : undefined;
    const askedAt = ctx.snapshot.session.runningSince ?? now;
    for (const inter of ctx.snapshot.interactions) {
      const dedupeKey = `${ctx.backendId}:${inter.id}`;
      if (seenInteractionIds.has(dedupeKey)) continue;
      seenInteractionIds.add(dedupeKey);
      if (currentSessionId) seenAttentionSessions.add(`${ctx.backendId}:${currentSessionId}`);
      if (inter.kind === 'approval') {
        const subjectLower = (inter.subject ?? '').toLowerCase();
        const toolLower = inter.toolName.toLowerCase();
        const isDestructive =
          /\b(?:rm\s+-rf|git\s+reset\s+--hard|git\s+push\s+(?:-f|--force)|drop\s+table|truncate\s+table|mkfs|dd\s+if=)\b/u.test(
            subjectLower,
          );
        const isSafe =
          !isDestructive &&
          (inter.subjectKind === 'file' ||
            /\b(?:read|view|list|glob|grep|search|find|ls|cat|stat|inspect)\b/u.test(toolLower));
        const risk: 'safe' | 'risky' | 'destructive' = isDestructive ? 'destructive' : isSafe ? 'safe' : 'risky';
        waiting.push({
          id: `inter:${ctx.backendId}:${inter.id}`,
          kind: 'interaction',
          title: `${inter.toolName}${inter.subject ? ` · ${inter.subject}` : ''}`,
          subtitle: inter.reason,
          projectName,
          backendName: ctx.backendName,
          ...(currentSessionId ? { sessionId: currentSessionId } : {}),
          projectPath: ctx.workspacePath,
          backendId: ctx.backendId,
          askedAt,
          interaction: inter,
          ...(lastAssistantText ? { lastAssistantText } : {}),
          risk,
        });
      } else {
        const firstQ = inter.questions[0];
        const isPlan = firstQ?.intent?.kind === 'plan-review';
        waiting.push({
          id: `inter:${ctx.backendId}:${inter.id}`,
          kind: 'interaction',
          title: isPlan ? (zh ? '计划待审阅确认' : 'Plan ready for review') : (firstQ?.header || (zh ? '智能体提问' : 'Agent question')),
          subtitle: firstQ?.question ?? '',
          projectName,
          backendName: ctx.backendName,
          ...(currentSessionId ? { sessionId: currentSessionId } : {}),
          projectPath: ctx.workspacePath,
          backendId: ctx.backendId,
          askedAt,
          interaction: inter,
          ...(lastAssistantText ? { lastAssistantText } : {}),
        });
      }
    }
  }

  for (const group of sessionGroups) {
    for (const s of group.sessions) {
      if (s.needsAttention && !seenAttentionSessions.has(`${s.backendId}:${s.id}`)) {
        waiting.push({
          id: `attn:${s.backendId}:${s.id}`,
          kind: 'interaction',
          title: s.title,
          subtitle: zh ? '有等待处理的审批或提问' : 'Pending approval or question',
          projectName: group.projectName,
          backendName: s.backendName,
          sessionId: s.id,
          projectPath: s.projectPath,
          backendId: s.backendId,
          askedAt: s.updatedAt,
        });
      }
    }
  }

  // 2. 待办（todos）：当前/后台保活会话 todo_write 未完成项
  const todos: OverviewTodoItem[] = [];
  for (const ctx of orderedContexts) {
    if (!ctx.snapshot.session.todos) continue;
    ctx.snapshot.session.todos.forEach((todo, idx) => {
      if (todo.status === 'pending' || todo.status === 'in_progress') {
        todos.push({
          id: `agent-todo:${ctx.backendId}:${ctx.snapshot.session.id ?? 'draft'}:${idx}`,
          kind: 'agent-todo',
          content: todo.content,
          status: todo.status,
          contextLabel: ctx.snapshot.session.title,
          ...(ctx.snapshot.session.id ? { sessionId: ctx.snapshot.session.id } : {}),
          projectPath: ctx.workspacePath,
          backendId: ctx.backendId,
        });
      }
    });
  }
  // 3. 在跑（running）：执行中的定时规则 + 其他运行中会话
  const running: OverviewRunningItem[] = [];

  for (const rule of scheduleRules) {
    if (rule.lastStatus === 'running' || runningRuleIds.has(rule.id)) {
      const activeRun = rule.runs.find((r) => r.status === 'running');
      running.push({
        id: `run-sched:${rule.id}`,
        kind: 'schedule',
        title: rule.name,
        backendName: backendNameOf(rule.backendId),
        projectName: basename(rule.projectPath) || rule.projectPath,
        ...(activeRun?.startedAt ? { startedAt: activeRun.startedAt } : {}),
        projectPath: rule.projectPath,
        backendId: rule.backendId,
        ruleId: rule.id,
      });
    }
  }

  const runningSinceMap = new Map<string, number>();
  const runningTodosMap = new Map<string, { readonly step?: string; readonly done: number; readonly total: number }>();
  for (const ctx of orderedContexts) {
    const sid = ctx.snapshot.session.id;
    if (!sid) continue;
    const key = `${ctx.backendId}:${sid}`;
    if (ctx.snapshot.session.runningSince) {
      runningSinceMap.set(key, ctx.snapshot.session.runningSince);
    }
    const list = ctx.snapshot.session.todos;
    if (list && list.length > 0) {
      const done = list.filter((td) => td.status === 'completed').length;
      const activeTodo = list.find((td) => td.status === 'in_progress')?.content;
      runningTodosMap.set(key, {
        ...(activeTodo ? { step: activeTodo } : {}),
        done,
        total: list.length,
      });
    }
  }

  for (const group of sessionGroups) {
    for (const s of group.sessions) {
      if (s.running) {
        const key = `${s.backendId}:${s.id}`;
        const startedAt = runningSinceMap.get(key);
        const progress = runningTodosMap.get(key);
        running.push({
          id: `run-sess:${s.backendId}:${s.id}`,
          kind: 'session',
          title: s.title,
          backendName: s.backendName,
          projectName: group.projectName,
          ...(startedAt !== undefined ? { startedAt } : {}),
          sessionId: s.id,
          projectPath: s.projectPath,
          backendId: s.backendId,
          ...(progress?.step ? { step: progress.step } : {}),
          ...(progress ? { doneSteps: progress.done, totalSteps: progress.total } : {}),
        });
      }
    }
  }

  for (const sub of subSessions ?? []) {
    if (sub.status === 'running') {
      const agentLabel = sub.agentName ? `${sub.backendName} · ${sub.agentName}` : sub.backendName;
      running.push({
        id: `run-sub:${sub.id}`,
        kind: 'session',
        title: sub.title,
        backendName: agentLabel,
        projectName: basename(sub.projectPath) || sub.projectPath,
        ...(sub.startedAt !== undefined ? { startedAt: sub.startedAt } : {}),
        ...(sub.parentSessionId ? { sessionId: sub.parentSessionId } : {}),
        projectPath: sub.projectPath,
        backendId: sub.parentBackendId,
        step: zh ? `协同子会话 · ${agentLabel}` : `Collaborative sub-session · ${agentLabel}`,
      });
    }
  }

  // 4. 接下来（upcoming）：已启用的定时规则
  const upcoming: OverviewUpcomingItem[] = [];

  const upcomingRules = scheduleRules
    .filter((r) => r.enabled && r.nextRunAt !== undefined && !runningRuleIds.has(r.id))
    .sort((a, b) => (a.nextRunAt ?? 0) - (b.nextRunAt ?? 0));
  for (const rule of upcomingRules) {
    upcoming.push({
      id: `up-sched:${rule.id}`,
      kind: 'schedule',
      title: rule.name,
      backendName: backendNameOf(rule.backendId),
      projectName: basename(rule.projectPath) || rule.projectPath,
      ...(rule.nextRunAt !== undefined ? { nextRunAt: rule.nextRunAt } : {}),
      ruleId: rule.id,
    });
  }

  // 5. 未读（unread）：未读定时运行结果 + 未读后台完成会话（按时间倒序）
  const unread: OverviewUnreadItem[] = [];
  for (const rule of scheduleRules) {
    for (const run of rule.runs) {
      if (!run.unread) continue;
      const summaryText =
        run.status === 'failed'
          ? run.error || (zh ? '定时任务执行失败' : 'Scheduled run failed')
          : firstLineText(run.output || (zh ? '已完成执行' : 'Run completed'));
      unread.push({
        id: `sched-run:${rule.id}:${run.id}`,
        kind: 'schedule-run',
        title: rule.name,
        summary: summaryText,
        timestamp: run.endedAt ?? run.startedAt,
        projectPath: rule.projectPath,
        backendId: rule.backendId,
        ruleId: rule.id,
        runId: run.id,
      });
    }
  }

  const visibleSessionKeys = new Set<string>();
  for (const group of sessionGroups) {
    for (const s of group.sessions) {
      visibleSessionKeys.add(`${s.backendId}:${s.id}`);
    }
  }
  for (const [key, rec] of registryEntries) {
    if (
      !rec.unread ||
      !visibleSessionKeys.has(key) ||
      isHiddenSession(rec.id, rec.backendId) ||
      isDeletedSession(rec.backendId, rec.id)
    ) {
      continue;
    }
    const targetProject = resolveEnclosingProjectPath(rec.projectPath, knownProjectPaths);
    if (!targetProject) continue;
    unread.push({
      id: `session:${key}`,
      kind: 'session',
      title: rec.title,
      summary: firstLineText(rec.unreadSummary || (zh ? '会话回复已完成' : 'Session reply finished')),
      timestamp: rec.updatedAt,
      sessionId: rec.id,
      projectPath: targetProject,
      backendId: rec.backendId,
    });
  }
  unread.sort((a, b) => b.timestamp - a.timestamp);

  return { waiting, todos, running, upcoming, unread };
}

export function firstLineText(markdown: string): string {
  const clean = markdown
    .split(/\r?\n/u)
    .map((l) => l.replace(/^[#*>\-\s`]+/u, '').trim())
    .find((l) => l.length > 0);
  const text = clean ?? markdown.replace(/\s+/gu, ' ').trim();
  return text.length > 100 ? `${text.slice(0, 100)}…` : text;
}
