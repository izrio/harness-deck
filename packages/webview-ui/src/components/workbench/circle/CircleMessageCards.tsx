/**
 * 协作圈四大「王牌决策卡片」、普通聊天消息与 Bot → AI 因果连线块渲染：
 * 1. L0–L4 任务交付卡片（单行清爽信息头 + 实时阶段/状态徽章 + 柔和翡翠绿红→绿验真徽章 + 内凹 Worktree Diff 条（支持展开彩色 Diff 预览）+ 探针证据条 + 1px 底栏分割 + 克制幽灵态打回/取消/重试/清理 Worktree）
 * 2. 跨仓巡检 / GitLab MR 影响雷达卡片（支持标记已知并忽略 30 天）
 * 3. 夜间复盘官每日晨报卡片（4 路信号采集统计）
 * 4. 三振晋升提案卡片（不同日复发证据 + 历史 3/3 回放命中标 + 一键批准提业务仓 MR / 批准并派单生成门禁）
 * 5. Bot / 成员触发消息 → 队友 AI 交付卡片的极细竖向因果连线容器
 * 富文本支持行内代码、围栏代码块、加粗、列表行与 `@mention` 高亮（零 raw HTML，轻量确定性解析）
 */
import { useState, type ReactNode } from 'react';
import type { CircleMessageView, CircleTaskStatus, CircleTaskView } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { useT, type Translate } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import {
  AlertTriangleIcon,
  BanIcon,
  CheckCircleIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ExternalLinkIcon,
  GitBranchIcon,
  GitMergeIcon,
  GitPullRequestIcon,
  MoonIcon,
  PlayIcon,
  ReplyIcon,
  RotateCcwIcon,
  ShieldAlertIcon,
  SparklesIcon,
  TrashIcon,
} from '../../icons.tsx';
import { CircleAvatar } from './CircleAvatar.tsx';
import { CircleDiffPreview, CircleProbeResultsBar } from './CircleDiffPreview.tsx';
import type { CircleTimelineBlock } from './circleFormat.ts';

export interface CircleMessageCardProps {
  readonly message: CircleMessageView;
  readonly channelLabel?: string;
  readonly onOpenThread: (message: CircleMessageView) => void;
  readonly onApproveTask: (task: CircleTaskView, action: 'accept' | 'create_mr' | 'run_now') => void;
  readonly onOpenRejectTask: (task: CircleTaskView) => void;
  readonly onTakeoverTask: (task: CircleTaskView) => void;
  readonly onIgnoreAlert: (alertId: string) => void;
  readonly onApprovePromotion: (lessonId: string, dispatchGuardTask?: boolean) => void;
  readonly onOpenExternal: (url: string) => void;
  readonly onCancelTask?: (task: CircleTaskView) => void;
  readonly onRetryTask?: (task: CircleTaskView) => void;
  readonly onCleanupWorktree?: (task: CircleTaskView) => void;
  readonly onCopyText?: (text: string) => void;
}

export interface CircleTimelineBlockViewProps extends Omit<CircleMessageCardProps, 'message'> {
  readonly block: CircleTimelineBlock;
}

function formatTime(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

/** 将普通行内文本拆分为 `@mention`、行内代码与加粗片段，零 raw HTML。 */
function renderInline(line: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let last = 0;
  let tokenIndex = 0;
  const pattern = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|@[a-zA-Z0-9._-]+/gu;
  for (const match of line.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index > last) {
      nodes.push(<span key={`${keyPrefix}-t-${tokenIndex++}`}>{line.slice(last, index)}</span>);
    }
    const token = match[0];
    if (token.startsWith('`')) {
      nodes.push(
        <code
          key={`${keyPrefix}-c-${tokenIndex++}`}
          className="rounded bg-field/85 px-1 py-0.5 font-mono text-[0.92em] text-ink ring-1 ring-inset ring-line/55 dark:bg-inset/90"
        >
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith('**')) {
      nodes.push(
        <strong key={`${keyPrefix}-b-${tokenIndex++}`} className="font-semibold text-ink">
          {token.slice(2, -2)}
        </strong>,
      );
    } else {
      nodes.push(
        <span key={`${keyPrefix}-m-${tokenIndex++}`} className="font-medium text-accent-ink">
          {token}
        </span>,
      );
    }
    last = index + token.length;
  }
  if (last < line.length) {
    nodes.push(<span key={`${keyPrefix}-t-${tokenIndex++}`}>{line.slice(last)}</span>);
  }
  return nodes;
}

/** Markdown 友好富文本：围栏代码块、列表行、行内代码、加粗与 `@mention` 高亮。 */
function RichText({ content, className }: { readonly content: string; readonly className?: string }) {
  if (!content) return null;
  const blocks: ReactNode[] = [];
  const fenceRe = /```[^\n]*\n?([\s\S]*?)```/gu;
  let cursor = 0;
  let blockIndex = 0;

  const pushPlain = (text: string) => {
    if (!text) return;
    const lines = text.split(/\r?\n/u);
    const rendered: ReactNode[] = [];
    lines.forEach((line, i) => {
      const trimmed = line.trim();
      if (trimmed === '') {
        rendered.push(<span key={`sp-${i}`} className="block h-2" aria-hidden="true" />);
        return;
      }
      const bullet = /^\s*[-*]\s+(.*)$/u.exec(line);
      if (bullet) {
        rendered.push(
          <span key={`li-${i}`} className="flex items-start gap-1.5">
            <span className="mt-[0.55em] size-1 shrink-0 rounded-full bg-ink-3" aria-hidden="true" />
            <span className="min-w-0">{renderInline(bullet[1] ?? '', `${blockIndex}-${i}`)}</span>
          </span>,
        );
        return;
      }
      rendered.push(
        <span key={`ln-${i}`} className="block">
          {renderInline(line, `${blockIndex}-${i}`)}
        </span>,
      );
    });
    blocks.push(
      <span key={`p-${blockIndex++}`} className="block">
        {rendered}
      </span>,
    );
  };

  for (const match of content.matchAll(fenceRe)) {
    const index = match.index ?? 0;
    if (index > cursor) pushPlain(content.slice(cursor, index));
    blocks.push(
      <pre
        key={`f-${blockIndex++}`}
        className="m-0 overflow-x-auto rounded-xl bg-canvas/85 px-3 py-2 font-mono text-caption leading-5 whitespace-pre text-ink-2 ring-1 ring-inset ring-line/55 dark:bg-page/65"
      >
        {(match[1] ?? '').replace(/\n$/u, '')}
      </pre>,
    );
    cursor = index + match[0].length;
  }
  if (cursor < content.length) pushPlain(content.slice(cursor));

  return <div className={cn('flex flex-col gap-1.5 text-body leading-relaxed text-ink', className)}>{blocks}</div>;
}

const CARD_SURFACE_CLASS =
  'flex flex-col gap-3 rounded-2xl bg-surface/95 p-4 ring-1 ring-inset ring-line/65 shadow-xs dark:bg-surface/80 dark:ring-white/[0.07]';

const META_CHIP_CLASS =
  'inline-flex items-center gap-1 rounded-md bg-field/85 px-1.5 py-0.5 text-micro font-medium text-ink-2 ring-1 ring-inset ring-line/55 dark:bg-inset/90';

function statusLabelKey(status: CircleTaskStatus): Parameters<Translate>[0] | undefined {
  switch (status) {
    case 'running':
      return 'circle.card.runningBadge';
    case 'approved':
      return 'circle.card.approvedBadge';
    case 'rejected':
      return 'circle.card.rejectedBadge';
    case 'cancelled':
      return 'circle.card.cancelledBadge';
    case 'failed':
      return 'circle.card.failedBadge';
    case 'circuit_broken':
      return 'circle.card.circuitBrokenBadge';
    default:
      return undefined;
  }
}

/** 渲染任务状态徽章（running 带脉冲点与实时阶段文案）。 */
export function TaskStatusBadge({ task, t }: { readonly task: CircleTaskView; readonly t: Translate }) {
  const { status, stage } = task;
  if (status === 'running') {
    const stageText = stage ? t(`circle.stage.${stage}`) : t('circle.card.runningBadge');
    return (
      <span
        data-testid={`task-status-badge-${task.id}`}
        className="inline-flex items-center gap-1.5 rounded-md bg-brand/12 px-2 py-0.5 text-micro font-medium text-brand ring-1 ring-inset ring-brand/25"
      >
        <span className="size-1.5 animate-pulse rounded-full bg-brand" aria-hidden="true" />
        <span>{stageText}</span>
      </span>
    );
  }
  const labelKey = statusLabelKey(status);
  if (!labelKey) return null;
  const tone =
    status === 'approved'
      ? 'bg-green-tint text-green ring-green/20'
      : status === 'rejected' || status === 'failed' || status === 'circuit_broken'
        ? 'bg-red-tint text-red ring-red/20'
        : 'bg-field/85 text-ink-2 ring-line/55';
  return (
    <span
      data-testid={`task-status-badge-${task.id}`}
      className={cn(
        'inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-micro font-medium ring-1 ring-inset',
        tone,
      )}
    >
      {status === 'approved' ? <CheckIcon className="size-3" /> : null}
      {status === 'cancelled' ? <BanIcon className="size-3" /> : null}
      {status === 'failed' || status === 'circuit_broken' || status === 'rejected' ? (
        <AlertTriangleIcon className="size-3" />
      ) : null}
      <span>{t(labelKey)}</span>
    </span>
  );
}

/** 任务卡片内的富摘要（含 Markdown 友好与 @mention 高亮）。 */
export function TaskSummaryRichText({ task }: { readonly task: CircleTaskView }) {
  const content = task.summary || task.prompt;
  if (!content) return null;
  return <RichText content={content} />;
}

const CANCELABLE_STATUSES: readonly CircleTaskStatus[] = ['running', 'pending_approval', 'queued_offline'];
const RETRYABLE_STATUSES: readonly CircleTaskStatus[] = ['failed', 'cancelled', 'circuit_broken', 'rejected'];
const CLEANABLE_STATUSES: readonly CircleTaskStatus[] = ['approved', 'rejected', 'cancelled', 'failed'];

export function CircleMessageCard({
  message,
  channelLabel,
  onOpenThread,
  onApproveTask,
  onOpenRejectTask,
  onTakeoverTask,
  onIgnoreAlert,
  onApprovePromotion,
  onOpenExternal,
  onCancelTask,
  onRetryTask,
  onCleanupWorktree,
  onCopyText,
}: CircleMessageCardProps) {
  const t = useT();
  const [diffOpen, setDiffOpen] = useState(false);

  const senderRoleChip =
    message.senderKind === 'cloud_bot' ? (
      <span className="inline-flex items-center rounded-md bg-field/85 px-1.5 py-0.5 text-micro font-medium text-ink-2 ring-1 ring-inset ring-line/55 dark:bg-surface/90">
        Bot
      </span>
    ) : message.senderKind === 'local_ai' ? (
      <span className="inline-flex items-center rounded-md bg-accent-tint/70 px-1.5 py-0.5 text-micro font-medium text-accent-ink">
        AI
      </span>
    ) : null;

  const threadButton = (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      data-testid={`circle-open-thread-${message.id}`}
      onClick={() => onOpenThread(message)}
      className="ml-auto gap-1 px-1.5 text-ink-3 hover:text-ink"
    >
      <ReplyIcon className="size-3" />
      <span className="tabular-nums">
        {message.replies.length > 0 ? t('circle.thread.replies', message.replies.length) : t('circle.thread.sendReply')}
      </span>
    </Button>
  );

  // ---- 卡片 1：L0~L4 任务交付卡片 ----
  if (message.kind === 'task_card' && message.task) {
    const task = message.task;
    const proof = task.proof;
    const isAwaitingDecision = task.status === 'awaiting_decision';
    const isPendingApproval = task.status === 'pending_approval' || task.status === 'queued_offline';
    const blockedByGuard = Boolean(proof?.guardrailTouched || proof?.redGreenStatus === 'fake_green');
    const hasDiffStrip = Boolean(
      task.worktreeBranch ||
        typeof task.diffAdditions === 'number' ||
        typeof task.diffDeletions === 'number' ||
        (task.changedFiles && task.changedFiles.length > 0),
    );
    const hasDiffPreview = Boolean(task.diffPreview && task.diffPreview.trim());
    const showProbeBar = Boolean(
      proof &&
        ((proof.probeResults?.length ?? 0) > 0 ||
          proof.redExitCode !== undefined ||
          (proof.touchedProtectedPaths?.length ?? 0) > 0),
    );
    const canCancel = onCancelTask && CANCELABLE_STATUSES.includes(task.status);
    const canRetry = onRetryTask && RETRYABLE_STATUSES.includes(task.status);
    const canCleanup = onCleanupWorktree && Boolean(task.worktreePath) && CLEANABLE_STATUSES.includes(task.status);

    return (
      <article data-testid={`circle-task-card-${task.id}`} className={CARD_SURFACE_CLASS}>
        {/* 单行清爽信息头：DiceBear 头像 + @handle + L2 + 仓库 + 状态/验真徽章 */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <CircleAvatar
              name={message.senderName}
              handle={task.targetHandle}
              {...(message.senderAvatar ? { avatar: message.senderAvatar } : {})}
              kind="local_ai"
              size="xs"
            />
            <span className="truncate text-body font-semibold text-ink">@{task.targetHandle}</span>
            <span className={cn(META_CHIP_CLASS, 'tabular-nums')}>{task.appliedLevel}</span>
            {task.repoKey ? (
              <span className={META_CHIP_CLASS}>
                <GitBranchIcon className="size-2.5 text-ink-3" />
                <span>{task.repoKey}</span>
              </span>
            ) : null}
            {task.hopCount > 1 ? (
              <span className={cn(META_CHIP_CLASS, 'text-ink-3 tabular-nums')}>
                {t('circle.card.hop', task.hopCount, task.maxHops)}
              </span>
            ) : null}
            <TaskStatusBadge task={task} t={t} />
            {proof?.redGreenStatus === 'passed' ? (
              <span
                data-testid={`task-proof-badge-${task.id}`}
                className="inline-flex items-center gap-1 rounded-md bg-green-tint px-2 py-0.5 text-micro font-medium text-green ring-1 ring-inset ring-green/20"
              >
                <CheckIcon className="size-3" />
                <span>{t('circle.card.proofPassed')}</span>
              </span>
            ) : proof?.redGreenStatus === 'fake_green' ? (
              <span
                data-testid={`task-proof-badge-${task.id}`}
                className="inline-flex items-center gap-1 rounded-md bg-red-tint px-2 py-0.5 text-micro font-medium text-red ring-1 ring-inset ring-red/20"
              >
                <ShieldAlertIcon className="size-3" />
                <span>{t('circle.card.proofFakeGreen')}</span>
              </span>
            ) : proof?.redGreenStatus === 'failed' ? (
              <span
                data-testid={`task-proof-badge-${task.id}`}
                className="inline-flex items-center gap-1 rounded-md bg-red-tint px-2 py-0.5 text-micro font-medium text-red ring-1 ring-inset ring-red/20"
              >
                <AlertTriangleIcon className="size-3" />
                <span>{t('circle.card.proofFailed')}</span>
              </span>
            ) : null}
            {proof?.guardrailTouched ? (
              <span
                data-testid={`task-guardrail-badge-${task.id}`}
                className="inline-flex items-center gap-1 rounded-md bg-red-tint px-2 py-0.5 text-micro font-medium text-red ring-1 ring-inset ring-red/20"
              >
                <ShieldAlertIcon className="size-3" />
                <span>{t('circle.card.guardrailTouched')}</span>
              </span>
            ) : null}
            {channelLabel ? (
              <span className="rounded-md bg-field/60 px-1.5 py-0.5 text-micro text-ink-3"># {channelLabel}</span>
            ) : null}
          </div>
          <span className="shrink-0 text-caption text-ink-3 tabular-nums">{formatTime(task.updatedAt)}</span>
        </div>

        {/* 交付正文摘要（富文本 + @mention） */}
        <TaskSummaryRichText task={task} />

        {/* 单行内凹 Worktree Diff 条 + 可展开彩色 Diff 预览 */}
        {hasDiffStrip ? (
          <div
            data-testid={`task-diff-strip-${task.id}`}
            className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl bg-canvas/85 px-3 py-2 ring-1 ring-inset ring-line/55 dark:bg-page/65"
          >
            {task.worktreeBranch ? (
              <span className="inline-flex min-w-0 items-center gap-1.5 font-mono text-caption text-ink-2">
                <GitBranchIcon className="size-3.5 shrink-0 text-ink-3" />
                <span className="truncate">{task.worktreeBranch}</span>
              </span>
            ) : null}
            {typeof task.diffAdditions === 'number' || typeof task.diffDeletions === 'number' ? (
              <span className="inline-flex items-center gap-1.5 font-mono text-caption font-medium tabular-nums">
                <span className="text-green">+{task.diffAdditions ?? 0}</span>
                <span className="text-red">-{task.diffDeletions ?? 0}</span>
              </span>
            ) : null}
            {task.changedFiles && task.changedFiles.length > 0 ? (
              <span className="text-caption text-ink-3 tabular-nums">
                {t('circle.card.changedFiles', task.changedFiles.length)}
              </span>
            ) : null}
            {hasDiffPreview ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-testid={`task-diff-toggle-${task.id}`}
                aria-expanded={diffOpen}
                onClick={() => setDiffOpen((prev) => !prev)}
                className="ml-auto gap-1 text-ink-2"
              >
                {diffOpen ? <ChevronUpIcon className="size-3" /> : <ChevronDownIcon className="size-3" />}
                <span>{diffOpen ? t('circle.card.hideDiff') : t('circle.card.viewDiff')}</span>
              </Button>
            ) : null}
          </div>
        ) : null}

        {/* 展开的彩色 Diff 预览 */}
        {hasDiffPreview && diffOpen ? (
          <div data-testid={`task-diff-preview-${task.id}`}>
            <CircleDiffPreview
              diffPreview={task.diffPreview!}
              changedFiles={task.changedFiles}
              {...(onCopyText ? { onCopy: () => onCopyText(task.diffPreview!) } : {})}
            />
          </div>
        ) : null}

        {/* 红→绿探针证据条 */}
        {proof && showProbeBar ? <CircleProbeResultsBar proof={proof} /> : null}

        {/* 跨仓联动 MR 列表 */}
        {task.linkedMrs && task.linkedMrs.length > 0 ? (
          <div className="flex flex-col divide-y divide-line/50 overflow-hidden rounded-xl bg-canvas/80 ring-1 ring-inset ring-line/55 dark:bg-page/60">
            <div className="px-3 py-1.5 text-micro font-medium text-ink-3">{t('circle.card.linkedMrs')}</div>
            {task.linkedMrs.map((mr) => (
              <div
                key={`${mr.repoKey}-${mr.iid}`}
                className="flex items-center justify-between gap-2 px-3 py-2 text-caption"
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  <GitPullRequestIcon className="size-3.5 shrink-0 text-accent-ink" />
                  <span className="truncate font-medium text-ink">
                    {mr.repoKey} !{mr.iid}
                  </span>
                  <span className="truncate text-ink-3">{mr.title}</span>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => onOpenExternal(mr.url)}
                  className="shrink-0 gap-1"
                >
                  <ExternalLinkIcon className="size-3" />
                  <span>GitLab</span>
                </Button>
              </div>
            ))}
          </div>
        ) : null}

        {/* 1px 分割线隔开的底部 HOTL 操作栏 */}
        <div className="flex flex-wrap items-center justify-between gap-1.5 border-t border-line/55 pt-3">
          <div className="flex flex-wrap items-center gap-1">
            {isPendingApproval ? (
              <Button
                type="button"
                variant="default"
                size="xs"
                data-testid={`task-run-now-${task.id}`}
                onClick={() => onApproveTask(task, 'run_now')}
                className="gap-1"
              >
                <PlayIcon className="size-2.5" />
                <span>{t('circle.card.runNow')}</span>
              </Button>
            ) : null}
            {isAwaitingDecision ? (
              <>
                <Button
                  type="button"
                  variant="default"
                  size="xs"
                  data-testid={`task-accept-${task.id}`}
                  onClick={() => onApproveTask(task, 'accept')}
                  className="gap-1"
                >
                  <CheckIcon className="size-3" />
                  <span>{t('circle.card.accept')}</span>
                </Button>
                {!blockedByGuard ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    data-testid={`task-create-mr-${task.id}`}
                    onClick={() => onApproveTask(task, 'create_mr')}
                    className="gap-1"
                  >
                    <GitMergeIcon className="size-3" />
                    <span>{t('circle.card.createMr')}</span>
                  </Button>
                ) : null}
              </>
            ) : null}
            {canCancel ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-testid={`task-cancel-${task.id}`}
                onClick={() => onCancelTask?.(task)}
                className="gap-1 px-1.5 text-orange hover:bg-orange-tint hover:text-orange"
              >
                <BanIcon className="size-3" />
                <span>{t('circle.card.cancel')}</span>
              </Button>
            ) : null}
            {canRetry ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-testid={`task-retry-${task.id}`}
                onClick={() => onRetryTask?.(task)}
                className="gap-1 px-1.5 text-ink-2 hover:text-ink"
              >
                <RotateCcwIcon className="size-3" />
                <span>{t('circle.card.retry')}</span>
              </Button>
            ) : null}
            {canCleanup ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-testid={`task-cleanup-worktree-${task.id}`}
                onClick={() => onCleanupWorktree?.(task)}
                className="gap-1 px-1.5 text-ink-3 hover:text-ink"
              >
                <TrashIcon className="size-3" />
                <span>{t('circle.card.cleanupWorktree')}</span>
              </Button>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid={`task-takeover-${task.id}`}
              onClick={() => onTakeoverTask(task)}
              className="px-1.5 text-ink-2 hover:text-ink"
            >
              {t('circle.card.takeover')}
            </Button>
            {isAwaitingDecision ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-testid={`task-reject-${task.id}`}
                onClick={() => onOpenRejectTask(task)}
                className="px-1.5 text-ink-3 hover:bg-red-tint hover:text-red"
              >
                <span>{t('circle.card.reject')}</span>
              </Button>
            ) : null}
          </div>
          {threadButton}
        </div>
      </article>
    );
  }

  // ---- 卡片 2：跨仓巡检 / MR 影响雷达卡片 ----
  if (message.kind === 'radar_card' && message.radarAlert) {
    const alert = message.radarAlert;
    const isIgnored = Boolean(alert.ignoredUntil && alert.ignoredUntil > Date.now());
    return (
      <article data-testid={`circle-radar-card-${alert.id}`} className={CARD_SURFACE_CLASS}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <AlertTriangleIcon
              className={cn(
                'size-4 shrink-0',
                alert.severity === 'critical' || alert.severity === 'high' ? 'text-orange' : 'text-accent-ink',
              )}
            />
            <span className="truncate text-body font-semibold text-ink">{alert.title}</span>
            {isIgnored ? (
              <span className="rounded-md bg-field/80 px-1.5 py-0.5 text-micro text-ink-3">
                {t('circle.card.ignoredBadge')}
              </span>
            ) : null}
            {channelLabel ? (
              <span className="rounded-md bg-field/60 px-1.5 py-0.5 text-micro text-ink-3"># {channelLabel}</span>
            ) : null}
          </div>
          <span className="shrink-0 text-caption text-ink-3 tabular-nums">{formatTime(message.createdAt)}</span>
        </div>
        <RichText content={alert.summary} className="text-ink-2" />
        <div className="flex flex-wrap items-center gap-1.5">
          {alert.affectedRepos.map((repo) => (
            <span key={repo} className={META_CHIP_CLASS}>
              <GitBranchIcon className="size-2.5 text-ink-3" />
              <span>{repo}</span>
            </span>
          ))}
          {alert.assignedHandles.map((h) => (
            <span
              key={h}
              className="rounded-md bg-accent-tint/65 px-1.5 py-0.5 text-micro font-medium text-accent-ink"
            >
              @{h}
            </span>
          ))}
        </div>
        <div className="flex items-center justify-between gap-2 border-t border-line/55 pt-3">
          <div className="flex items-center gap-1.5">
            {!isIgnored ? (
              <Button
                type="button"
                variant="outline"
                size="xs"
                data-testid={`radar-ignore-${alert.id}`}
                onClick={() => onIgnoreAlert(alert.id)}
              >
                {t('circle.card.ignore30d')}
              </Button>
            ) : null}
            {alert.gitlabMrUrl ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => onOpenExternal(alert.gitlabMrUrl!)}
                className="gap-1 text-ink-2 hover:text-ink"
              >
                <ExternalLinkIcon className="size-3" />
                <span>GitLab</span>
              </Button>
            ) : null}
          </div>
          {threadButton}
        </div>
      </article>
    );
  }

  // ---- 卡片 3：夜间复盘官每日晨报卡片 ----
  if (message.kind === 'retro_report' && message.retroReport) {
    const r = message.retroReport;
    return (
      <article data-testid={`circle-retro-card-${r.id}`} className={CARD_SURFACE_CLASS}>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <MoonIcon className="size-4 shrink-0 text-accent-ink" />
            <span className="text-body font-semibold text-ink">{t('circle.card.retroTitle', r.dateKey)}</span>
          </div>
          <span className="shrink-0 text-caption text-ink-3 tabular-nums">{formatTime(r.generatedAt)}</span>
        </div>
        <RichText content={r.summary} className="text-ink-2" />
        <div className="flex flex-wrap items-center gap-1.5">
          <span className={cn(META_CHIP_CLASS, 'tabular-nums')}>
            {t('circle.card.retroGitReworks', r.scannedGitReworks)}
          </span>
          <span className={cn(META_CHIP_CLASS, 'tabular-nums')}>
            {t('circle.card.retroGitlabReviews', r.scannedGitlabReviews)}
          </span>
          <span className={cn(META_CHIP_CLASS, 'tabular-nums')}>
            {t('circle.card.retroRejects', r.scannedCircleRejects)}
          </span>
          <span className={cn(META_CHIP_CLASS, 'tabular-nums')}>
            {t('circle.card.retroGuardrails', r.scannedGuardrailBlocks)}
          </span>
        </div>
        <div className="flex justify-end border-t border-line/55 pt-3">{threadButton}</div>
      </article>
    );
  }

  // ---- 卡片 4：三振晋升提案卡片 ----
  if (message.kind === 'promotion_card' && message.promotion) {
    const p = message.promotion;
    const hardeningLabelKey = `circle.card.hardening.${p.recommendedHardening}` as const;
    return (
      <article
        data-testid={`circle-promotion-card-${p.lessonId}`}
        className={cn(CARD_SURFACE_CLASS, 'ring-accent-ink/25 dark:ring-accent-ink/30')}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <SparklesIcon className="size-4 shrink-0 text-accent-ink" />
            <span className="text-body font-semibold text-ink">{t('circle.card.promoTitle', p.lessonId)}</span>
            <span className="inline-flex items-center rounded-md bg-orange-tint px-1.5 py-0.5 text-micro font-semibold text-orange ring-1 ring-inset ring-orange/20 tabular-nums">
              {t('circle.card.promoSeen', p.distinctDatesCount)}
            </span>
            {p.replayVerification ? (
              <span
                data-testid={`promo-replay-badge-${p.lessonId}`}
                className="inline-flex items-center gap-1 rounded-md bg-green-tint px-2 py-0.5 text-micro font-medium text-green ring-1 ring-inset ring-green/20 tabular-nums"
              >
                <CheckIcon className="size-3" />
                <span>
                  {t(
                    'circle.card.promoReplay',
                    p.replayVerification.matchedFailures,
                    p.replayVerification.totalHistoricalCommits,
                  )}
                </span>
              </span>
            ) : null}
            {channelLabel ? (
              <span className="rounded-md bg-field/60 px-1.5 py-0.5 text-micro text-ink-3"># {channelLabel}</span>
            ) : null}
          </div>
          <span className="shrink-0 text-caption text-ink-3 tabular-nums">{formatTime(message.createdAt)}</span>
        </div>

        <p className="m-0 text-body leading-relaxed font-medium text-ink">{p.pattern}</p>

        <div className="flex flex-wrap items-center gap-1.5">
          <span className={META_CHIP_CLASS}>{p.scope}</span>
          <span className={META_CHIP_CLASS}>{t(hardeningLabelKey)}</span>
        </div>

        {p.replayVerification?.guardDiffPreview ? (
          <pre className="m-0 overflow-x-auto rounded-xl bg-canvas/85 px-3 py-2 font-mono text-caption leading-5 text-ink-2 ring-1 ring-inset ring-line/55 dark:bg-page/65">
            {p.replayVerification.guardDiffPreview}
          </pre>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line/55 pt-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {p.status === 'promoted' ? (
              <span className="inline-flex items-center gap-1 rounded-md bg-green-tint px-2 py-1 text-caption font-medium text-green">
                <CheckCircleIcon className="size-3" />
                <span>{t('circle.card.promoPromoted')}</span>
              </span>
            ) : (
              <>
                <Button
                  type="button"
                  variant="default"
                  size="xs"
                  data-testid={`promo-approve-${p.lessonId}`}
                  onClick={() => onApprovePromotion(p.lessonId)}
                  className="gap-1"
                >
                  <GitMergeIcon className="size-3" />
                  <span>{t('circle.card.promoApprove')}</span>
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  data-testid={`promo-dispatch-guard-${p.lessonId}`}
                  onClick={() => onApprovePromotion(p.lessonId, true)}
                  className="gap-1"
                >
                  <PlayIcon className="size-2.5" />
                  <span>{t('circle.card.promoDispatchGuard')}</span>
                </Button>
              </>
            )}
            {p.promotedMrUrl ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => onOpenExternal(p.promotedMrUrl!)}
                className="gap-1 text-ink-2 hover:text-ink"
              >
                <ExternalLinkIcon className="size-3" />
                <span>GitLab MR</span>
              </Button>
            ) : null}
          </div>
          {threadButton}
        </div>
      </article>
    );
  }

  // ---- 普通聊天消息（无边框安静排版，贴合 Halo 极简时间线） ----
  return (
    <article
      data-testid={`circle-chat-msg-${message.id}`}
      className="group flex items-start gap-3 rounded-xl px-1.5 py-1.5 transition-colors hover:bg-hover/45"
    >
      <CircleAvatar
        name={message.senderName}
        handle={message.senderHandle}
        {...(message.senderAvatar ? { avatar: message.senderAvatar } : {})}
        kind={message.senderKind}
        size="sm"
        className="mt-0.5"
      />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="truncate text-body font-semibold text-ink">{message.senderName}</span>
            {senderRoleChip ?? <span className="text-caption text-ink-3">@{message.senderHandle}</span>}
            <span className="text-caption text-ink-3 tabular-nums">{formatTime(message.createdAt)}</span>
          </div>
          <div className="opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
            {threadButton}
          </div>
        </div>
        <RichText content={message.content} className="text-ink-2" />
        {message.replies.length > 0 ? <div className="pt-0.5">{threadButton}</div> : null}
      </div>
    </article>
  );
}

/**
 * 时间线因果块容器：
 * - 当云端 Bot 或成员发起的触发消息紧跟由它派生的队友 AI 任务交付卡片时，
 *   用一条极细竖向连线将触发者与下游交付卡片自然串成同一上下游因果块；
 * - 独立卡片直接平铺，避免悬空线条。
 */
export function CircleTimelineBlockView({
  block,
  channelLabel,
  onOpenThread,
  onApproveTask,
  onOpenRejectTask,
  onTakeoverTask,
  onIgnoreAlert,
  onApprovePromotion,
  onOpenExternal,
  onCancelTask,
  onRetryTask,
  onCleanupWorktree,
  onCopyText,
}: CircleTimelineBlockViewProps) {
  const t = useT();
  const { root, linkedTasks } = block;
  const richHandlers = {
    onCancelTask,
    onRetryTask,
    onCleanupWorktree,
    onCopyText,
  };

  if (linkedTasks.length === 0) {
    return (
      <CircleMessageCard
        message={root}
        {...(channelLabel ? { channelLabel } : {})}
        onOpenThread={onOpenThread}
        onApproveTask={onApproveTask}
        onOpenRejectTask={onOpenRejectTask}
        onTakeoverTask={onTakeoverTask}
        onIgnoreAlert={onIgnoreAlert}
        onApprovePromotion={onApprovePromotion}
        onOpenExternal={onOpenExternal}
        onCancelTask={richHandlers.onCancelTask}
        onRetryTask={richHandlers.onRetryTask}
        onCleanupWorktree={richHandlers.onCleanupWorktree}
        onCopyText={richHandlers.onCopyText}
      />
    );
  }

  // Bot/成员文字触发消息 -> 左侧极细竖向因果连线 -> 缩进的队友 AI L2/L3 交付卡片
  if (root.kind === 'chat') {
    const senderRoleChip =
      root.senderKind === 'cloud_bot' ? (
        <span className="inline-flex items-center rounded-md bg-field/85 px-1.5 py-0.5 text-micro font-medium text-ink-2 ring-1 ring-inset ring-line/55 dark:bg-surface/90">
          Bot
        </span>
      ) : root.senderKind === 'local_ai' ? (
        <span className="inline-flex items-center rounded-md bg-accent-tint/70 px-1.5 py-0.5 text-micro font-medium text-accent-ink">
          AI
        </span>
      ) : null;

    return (
      <div data-testid={`circle-causal-block-${root.id}`} className="group flex items-stretch gap-3">
        {/* 左侧头像 + 极细竖向因果连线 */}
        <div className="flex w-7 shrink-0 flex-col items-center">
          <CircleAvatar
            name={root.senderName}
            handle={root.senderHandle}
            {...(root.senderAvatar ? { avatar: root.senderAvatar } : {})}
            kind={root.senderKind}
            size="sm"
            className="mt-0.5"
          />
          <span aria-hidden="true" className="mt-2 mb-2 w-px flex-1 bg-line/75" />
        </div>

        {/* 右侧：触发说明正文 + 缩进交付卡片 */}
        <div className="flex min-w-0 flex-1 flex-col gap-3">
          <div data-testid={`circle-chat-msg-${root.id}`} className="flex flex-col gap-1">
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="truncate text-body font-semibold text-ink">{root.senderName}</span>
                {senderRoleChip ?? <span className="text-caption text-ink-3">@{root.senderHandle}</span>}
                <span className="text-caption text-ink-3 tabular-nums">{formatTime(root.createdAt)}</span>
              </div>
              <div className="opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-testid={`circle-open-thread-${root.id}`}
                  onClick={() => onOpenThread(root)}
                  className="gap-1 text-ink-3 hover:text-ink"
                >
                  <ReplyIcon className="size-3" />
                  <span className="tabular-nums">
                    {root.replies.length > 0 ? t('circle.thread.replies', root.replies.length) : t('circle.thread.sendReply')}
                  </span>
                </Button>
              </div>
            </div>
            <RichText content={root.content} className="text-ink-2" />
          </div>

          <div className="flex flex-col gap-2.5">
            {linkedTasks.map((taskMsg) => (
              <CircleMessageCard
                key={taskMsg.id}
                message={taskMsg}
                onOpenThread={onOpenThread}
                onApproveTask={onApproveTask}
                onOpenRejectTask={onOpenRejectTask}
                onTakeoverTask={onTakeoverTask}
                onIgnoreAlert={onIgnoreAlert}
                onApprovePromotion={onApprovePromotion}
                onOpenExternal={onOpenExternal}
                onCancelTask={richHandlers.onCancelTask}
                onRetryTask={richHandlers.onRetryTask}
                onCleanupWorktree={richHandlers.onCleanupWorktree}
                onCopyText={richHandlers.onCopyText}
              />
            ))}
          </div>
        </div>
      </div>
    );
  }

  // 雷达告警卡片 -> 竖向连线 -> 缩进的下游任务卡片
  return (
    <div data-testid={`circle-causal-block-${root.id}`} className="flex flex-col">
      <CircleMessageCard
        message={root}
        {...(channelLabel ? { channelLabel } : {})}
        onOpenThread={onOpenThread}
        onApproveTask={onApproveTask}
        onOpenRejectTask={onOpenRejectTask}
        onTakeoverTask={onTakeoverTask}
        onIgnoreAlert={onIgnoreAlert}
        onApprovePromotion={onApprovePromotion}
        onOpenExternal={onOpenExternal}
        onCancelTask={richHandlers.onCancelTask}
        onRetryTask={richHandlers.onRetryTask}
        onCleanupWorktree={richHandlers.onCleanupWorktree}
        onCopyText={richHandlers.onCopyText}
      />
      <div className="ml-4 flex flex-col gap-2.5 border-l border-line/75 pt-2.5 pl-4">
        {linkedTasks.map((taskMsg) => (
          <CircleMessageCard
            key={taskMsg.id}
            message={taskMsg}
            onOpenThread={onOpenThread}
            onApproveTask={onApproveTask}
            onOpenRejectTask={onOpenRejectTask}
            onTakeoverTask={onTakeoverTask}
            onIgnoreAlert={onIgnoreAlert}
            onApprovePromotion={onApprovePromotion}
            onOpenExternal={onOpenExternal}
            onCancelTask={richHandlers.onCancelTask}
            onRetryTask={richHandlers.onRetryTask}
            onCleanupWorktree={richHandlers.onCleanupWorktree}
            onCopyText={richHandlers.onCopyText}
          />
        ))}
      </div>
    </div>
  );
}
