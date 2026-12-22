/**
 * 协作圈展示格式化与时间线因果聚类工具：
 * - 将 Cron / Webhook 触发配置转为可读副标题（如 `工作日 08:30 · 内置托管`、`Webhook 触发 · 内置托管`）；
 * - 将云端 Bot / 成员发起的触发消息与其派生的队友 AI 任务交付卡片聚合成上下游因果块；
 * - 统一判断消息是否处于待人类拍板（HOTL）状态。
 */
import type { CircleBotView, CircleMessageView } from '@harness-deck/shared';
import type { Translate } from '../../../i18n.ts';

type DowKey =
  | 'circle.schedule.dow0'
  | 'circle.schedule.dow1'
  | 'circle.schedule.dow2'
  | 'circle.schedule.dow3'
  | 'circle.schedule.dow4'
  | 'circle.schedule.dow5'
  | 'circle.schedule.dow6';

const DOW_KEYS: readonly DowKey[] = [
  'circle.schedule.dow0',
  'circle.schedule.dow1',
  'circle.schedule.dow2',
  'circle.schedule.dow3',
  'circle.schedule.dow4',
  'circle.schedule.dow5',
  'circle.schedule.dow6',
];

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** 将常见 5 段式 Cron 表达式格式化为易读本地化文案；无法解析时原样兜底。 */
export function formatCronReadable(cron: string | undefined, t: Translate): string | undefined {
  const raw = cron?.trim();
  if (!raw) return undefined;
  const parts = raw.split(/\s+/u);
  if (parts.length !== 5) return raw;
  const [minPart, hourPart, domPart, monPart, dowPart] = parts as [string, string, string, string, string];

  const everyMin = /^\*\/(\d+)$/u.exec(minPart);
  if (everyMin && hourPart === '*' && domPart === '*' && monPart === '*' && dowPart === '*') {
    return t('circle.schedule.everyMinutes', Number(everyMin[1]));
  }

  const everyHour = /^\*\/(\d+)$/u.exec(hourPart);
  if (minPart === '0' && everyHour && domPart === '*' && monPart === '*' && dowPart === '*') {
    return t('circle.schedule.everyHours', Number(everyHour[1]));
  }

  const minNum = /^\d{1,2}$/u.test(minPart) ? Number(minPart) : Number.NaN;
  const hourNum = /^\d{1,2}$/u.test(hourPart) ? Number(hourPart) : Number.NaN;
  if (!Number.isInteger(minNum) || !Number.isInteger(hourNum) || minNum > 59 || hourNum > 23) {
    return raw;
  }
  const hhmm = `${pad2(hourNum)}:${pad2(minNum)}`;

  if (domPart === '*' && monPart === '*') {
    if (dowPart === '*') return t('circle.schedule.daily', hhmm);
    if (dowPart === '1-5') return t('circle.schedule.weekdays', hhmm);
    if (/^[0-7]$/u.test(dowPart)) {
      const idx = Number(dowPart) % 7;
      const dowKey = DOW_KEYS[idx];
      if (dowKey) return t('circle.schedule.weekly', t(dowKey), hhmm);
    }
  }

  return raw;
}

const BACKEND_SHORT_LABELS: Readonly<Record<string, string>> = {
  claude: 'Claude',
  codex: 'Codex',
  pi: 'Pi',
  dsh: 'DSH',
  zcode: 'ZCode',
  codebuddy: 'CodeBuddy',
  acp: 'ACP',
  'api-agent': 'API',
};

/** 生成右栏云端 Bot 的可读副标题（如 `工作日 08:30 · 内置托管` 或 `工作日 08:30 · Claude · claude-sonnet-4-6`）。 */
export function formatBotMeta(bot: CircleBotView, t: Translate): string {
  const schedule =
    formatCronReadable(bot.cronExpression, t) ??
    (bot.triggers.includes('gitlab_webhook')
      ? t('circle.schedule.webhook')
      : t('circle.schedule.mention'));

  const backendLabel =
    bot.backendKind && bot.backendKind !== 'auto' ? BACKEND_SHORT_LABELS[bot.backendKind] : undefined;

  if (backendLabel || bot.model?.trim()) {
    return [schedule, backendLabel, bot.model?.trim()].filter(Boolean).join(' · ');
  }

  const modeLabel =
    bot.runtimeMode === 'byo-docker'
      ? t('circle.radar.byoBadge')
      : bot.loopKind === 'slow'
        ? t('circle.radar.slowBadge')
        : t('circle.radar.managedBadge');

  return `${schedule} · ${modeLabel}`;
}

/** 判断消息是否当前需要人类拍板（用于「全部 / 待拍板」筛选与顶部待拍板计数）。 */
export function isDecisionMessage(message: CircleMessageView): boolean {
  if (message.task) {
    return (
      message.task.status === 'awaiting_decision' ||
      message.task.status === 'pending_approval' ||
      message.task.status === 'queued_offline'
    );
  }
  if (message.promotion) {
    return message.promotion.status === 'promotion_proposed';
  }
  return false;
}

export interface CircleTimelineBlock {
  readonly id: string;
  readonly root: CircleMessageView;
  readonly linkedTasks: readonly CircleMessageView[];
}

function isTaskTriggeredBy(trigger: CircleMessageView, candidate: CircleMessageView): boolean {
  if (candidate.kind !== 'task_card' || !candidate.task) return false;
  if (trigger.kind !== 'chat' && trigger.kind !== 'radar_card') return false;
  if (candidate.channelId !== trigger.channelId) return false;

  const task = candidate.task;
  if (task.initiatorHandle !== trigger.senderHandle) return false;

  // 允许最多 2 分钟内的派单时间窗，并校验目标确实被触发消息提及或指派
  const delta = candidate.createdAt - trigger.createdAt;
  if (delta < -5_000 || delta > 120_000) return false;

  if (trigger.kind === 'radar_card' && trigger.radarAlert) {
    return trigger.radarAlert.assignedHandles.includes(task.targetHandle);
  }
  return trigger.mentions.includes(task.targetHandle) || delta <= 5_000;
}

/**
 * 将同频道内紧邻的「触发消息（Bot 告警/发言 或 成员 @ 发言） → 队友 AI 任务交付卡片」聚类成因果块，
 * 渲染时以极细竖向连线串起上下游关系；独立任务卡片仍单独展示不产生悬空连线。
 */
export function buildTimelineBlocks(messages: readonly CircleMessageView[]): readonly CircleTimelineBlock[] {
  const blocks: CircleTimelineBlock[] = [];
  let i = 0;
  while (i < messages.length) {
    const current = messages[i]!;
    if (current.kind === 'chat' || current.kind === 'radar_card') {
      const linked: CircleMessageView[] = [];
      let j = i + 1;
      while (j < messages.length && isTaskTriggeredBy(current, messages[j]!)) {
        linked.push(messages[j]!);
        j++;
      }
      blocks.push({ id: current.id, root: current, linkedTasks: linked });
      i = j;
      continue;
    }
    blocks.push({ id: current.id, root: current, linkedTasks: [] });
    i++;
  }
  return blocks;
}

export interface MentionSegment {
  readonly text: string;
  readonly isMention: boolean;
}

const MENTION_SPLIT_RE = /(@[a-zA-Z0-9._-]+)/gu;

/** 拆分消息正文中的 `@handle` 提及片段，用于柔和蓝紫高亮。 */
export function splitCircleMentions(content: string): readonly MentionSegment[] {
  if (!content) return [];
  const segments: MentionSegment[] = [];
  let lastIndex = 0;
  for (const match of content.matchAll(MENTION_SPLIT_RE)) {
    const index = match.index ?? 0;
    const token = match[0];
    if (index > lastIndex) {
      segments.push({ text: content.slice(lastIndex, index), isMention: false });
    }
    segments.push({ text: token, isMention: true });
    lastIndex = index + token.length;
  }
  if (lastIndex < content.length) {
    segments.push({ text: content.slice(lastIndex), isMention: false });
  }
  return segments;
}
