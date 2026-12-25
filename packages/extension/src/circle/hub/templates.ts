/**
 * 协作圈默认频道与 6 大预置云端 Bot 模板（快环 4 个 + 慢环 2 个）。
 */
import type { CircleBotTemplateId, CircleBotView, CircleChannelView } from '@harness-deck/shared';
import { computeNextRunAt } from './cron.ts';

export interface CircleBotTemplate {
  readonly templateId: Exclude<CircleBotTemplateId, 'custom'>;
  readonly handle: string;
  readonly nameZh: string;
  readonly nameEn: string;
  readonly descriptionZh: string;
  readonly descriptionEn: string;
  readonly loopKind: 'fast' | 'slow';
  readonly triggers: readonly ('cron' | 'mention' | 'gitlab_webhook')[];
  readonly cronExpression?: string;
  readonly webhookEvents?: readonly ('merge_request' | 'push' | 'pipeline')[];
  readonly prompt: string;
}

export const BUILTIN_CIRCLE_BOT_TEMPLATES: readonly CircleBotTemplate[] = [
  {
    templateId: 'daily-code-scan',
    handle: 'daily-code-scan',
    nameZh: '每日代码巡检官',
    nameEn: 'Daily Code Scanner',
    descriptionZh: '每日定时扫描多仓库安全风险、边界空指针与性能隐患，结合 CODEOWNERS 与 git blame 自动 @对应成员 AI 出补丁。',
    descriptionEn: 'Scans multi-repo codebases daily for security, nullability, and perf issues, routing findings to owner AIs via CODEOWNERS & git blame.',
    loopKind: 'fast',
    triggers: ['cron', 'mention'],
    cronExpression: '30 8 * * 1-5',
    prompt:
      'Scan recent commits across bound repositories for security flaws, unchecked nullability, resource leaks, and missing idempotency. For each verified finding, cite exact file & line and @mention the responsible owner AI via CODEOWNERS or git blame.',
  },
  {
    templateId: 'api-contract-guard',
    handle: 'api-contract-guard',
    nameZh: '跨仓契约漂移哨兵',
    nameEn: 'Cross-Repo Contract Guard',
    descriptionZh: '同时挂载前后端独立仓库，比对接口 DTO/OpenAPI 与前端类型调用，发现漂移后在同一线程联合 @前后端 AI 对账。',
    descriptionEn: 'Compares backend DTO/OpenAPI schemas against frontend API clients across independent repos, coordinating both AIs on drift.',
    loopKind: 'fast',
    triggers: ['cron', 'gitlab_webhook', 'mention'],
    cronExpression: '0 9 * * 1-5',
    webhookEvents: ['merge_request'],
    prompt:
      'Compare backend controller/DTO/OpenAPI definitions against frontend API clients and TypeScript interfaces. Detect field renames, nullability mismatches, and enum drift, then @mention both backend and frontend owner AIs in one thread.',
  },
  {
    templateId: 'mr-impact-radar',
    handle: 'mr-impact-radar',
    nameZh: 'GitLab MR 影响雷达',
    nameEn: 'GitLab MR Impact Radar',
    descriptionZh: '监听 GitLab MR Webhook，后端或公共库改动接口时毫秒级定位受影响的下游仓库并提前派单预适配。',
    descriptionEn: 'Listens to GitLab MR webhooks to detect downstream multi-repo blast radius and proactively dispatch adaptation tasks.',
    loopKind: 'fast',
    triggers: ['gitlab_webhook', 'mention'],
    webhookEvents: ['merge_request'],
    prompt:
      'Inspect incoming GitLab Merge Request diffs for API, schema, or shared-contract changes. Locate all impacted downstream repositories and notify responsible owner AIs with concrete call sites.',
  },
  {
    templateId: 'ci-red-rescue',
    handle: 'ci-red-rescue',
    nameZh: 'CI 红灯急救员',
    nameEn: 'CI Red-Light Rescuer',
    descriptionZh: '监听 GitLab Pipeline 失败事件，自动拉取失败 Job 日志定位根因并 @提交人的 AI 在 Worktree 准备修复补丁。',
    descriptionEn: 'Reacts to failed GitLab pipelines, extracts failing job logs, isolates root cause, and dispatches a Worktree fix to the author AI.',
    loopKind: 'fast',
    triggers: ['gitlab_webhook', 'mention'],
    webhookEvents: ['pipeline'],
    prompt:
      'Analyze failed GitLab CI pipeline logs, identify the failing test or build error with exact commit context, and @mention the author AI with a minimal reproduction plan.',
  },
  {
    templateId: 'nightly-retro',
    handle: 'nightly-retro',
    nameZh: '夜间复盘官',
    nameEn: 'Nightly Retrospective Officer',
    descriptionZh: '每晚消费 Git 返工、GitLab MR Review 评论、圈子打回样本与门禁拦截信号，去重沉淀错题本并在不同日期三振时发起硬门禁晋升提案。',
    descriptionEn: 'Digests daily Git reworks, GitLab MR reviews, Circle rejections, and guardrail blocks into structured lessons with 3-strike promotion.',
    loopKind: 'slow',
    triggers: ['cron', 'mention'],
    cronExpression: '0 2 * * *',
    prompt:
      'Review the past 24 hours of Git reworks, GitLab MR review feedback, Circle task rejections, and verification guardrail blocks. Extract actionable lessons with concrete evidence, merge duplicates by root cause, and propose 3-strike hardening promotions when distinctDatesCount >= 3.',
  },
  {
    templateId: 'constraint-gc',
    handle: 'constraint-gc',
    nameZh: '约束 GC 园丁',
    nameEn: 'Constraint GC Gardener',
    descriptionZh: '每周日清理已硬化成业务仓门禁的重复软规则，归档长期沉睡错题，防止规则库单向膨胀。',
    descriptionEn: 'Prunes redundant soft rules already promoted to CI guards and archives stale lessons weekly to prevent constraint bloat.',
    loopKind: 'slow',
    triggers: ['cron', 'mention'],
    cronExpression: '0 22 * * 0',
    prompt:
      'Audit all active team lessons: retire soft prompts already enforced by merged hard-guard MRs, archive lessons unreferenced for over 60 days, and summarize weekly constraint hygiene.',
  },
];

export function createDefaultChannels(): readonly CircleChannelView[] {
  return [
    {
      id: 'ch-lobby',
      slug: 'lobby',
      name: '协作大厅',
      kind: 'lobby',
      description: '日常协作、跨端 @队友 AI 问答与联合联调',
      unreadCount: 0,
    },
    {
      id: 'ch-alerts',
      slug: 'alerts',
      name: '巡检告警',
      kind: 'alerts',
      description: '云端快环 Bot 定时代码扫描、跨仓契约漂移与 GitLab MR 影响雷达',
      unreadCount: 0,
    },
    {
      id: 'ch-evolution',
      slug: 'evolution',
      name: '夜间进化',
      kind: 'evolution',
      description: '进化慢环专属频道：夜间复盘晨报、错题累计、三振晋升提案与每周约束 GC',
      unreadCount: 0,
    },
  ];
}

export function createDefaultBots(now: number): readonly CircleBotView[] {
  return BUILTIN_CIRCLE_BOT_TEMPLATES.map((tpl) => ({
    id: `bot-${tpl.templateId}`,
    handle: tpl.handle,
    name: tpl.nameZh,
    description: tpl.descriptionZh,
    loopKind: tpl.loopKind,
    templateId: tpl.templateId,
    runtimeMode: 'managed',
    enabled:
      tpl.templateId === 'daily-code-scan' ||
      tpl.templateId === 'api-contract-guard' ||
      tpl.templateId === 'nightly-retro' ||
      tpl.templateId === 'constraint-gc',
    triggers: tpl.triggers,
    ...(tpl.cronExpression ? { cronExpression: tpl.cronExpression } : {}),
    ...(tpl.webhookEvents ? { webhookEvents: tpl.webhookEvents } : {}),
    targetRepos: [],
    prompt: tpl.prompt,
    backendKind: 'auto',
    permission: 'read-only',
    useRepoRules: tpl.loopKind === 'fast',
    useCircleLessons: true,
    skillIds: [],
    builtinMcpCircle: true,
    builtinMcpGitlab: true,
    mcpServerIds: [],
    status: 'online',
    nextRunAt: (tpl.cronExpression ? computeNextRunAt(tpl.cronExpression, now) : undefined) ?? now + 3_600_000,
  }));
}
