/**
 * Halo 团队协作圈（Halo Circle）三栏主工作台：
 * - 左栏：Linear 风格「待拍板」总入口 + 频道空间主导航（含进化资产）+ 底部紧凑「最近待拍板」分组卡
 * - 中栏：单行顶栏（含全部/待拍板分段筛选与右栏折叠）+ Bot→AI 因果连线时间线与四大决策卡片 + 悬浮毛玻璃输入框
 * - 右栏：macOS 风格分组列表（成员与个人 AI / 快环云端 Bot / 慢环进化 Bot，可读定时文案 + 极简圆形运行按钮），窄屏自动折叠为侧滑抽屉
 */
import { useMemo, useRef, useState } from 'react';
import type { CircleBotView, CircleMemberView, CircleTaskView } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { useT } from '../../i18n.ts';
import { cn } from '../../lib/utils.ts';
import { useView } from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import { HaloCircleLogo } from '../HaloCircleLogo.tsx';
import {
  AlertTriangleIcon,
  BellIcon,
  BookIcon,
  CloseIcon,
  CopyIcon,
  MoonIcon,
  PanelRightIcon,
  PlayIcon,
  PlusIcon,
  SendIcon,
  SettingsIcon,
} from '../icons.tsx';
import { CircleAssetsView } from './circle/CircleAssetsView.tsx';
import { CircleAvatar } from './circle/CircleAvatar.tsx';
import {
  CreateBotDialog,
  RecordLessonDialog,
  RejectLessonDialog,
  RepoRouteDialog,
  SharedMcpDialog,
  SharedSkillDialog,
} from './circle/CircleDialogs.tsx';
import { CircleMessageCard, CircleTimelineBlockView } from './circle/CircleMessageCards.tsx';
import { CircleSetupPanel } from './circle/CircleSetupPanel.tsx';
import { buildTimelineBlocks, formatBotMeta, isDecisionMessage } from './circle/circleFormat.ts';

type CircleSpaceMode = 'channel' | 'inbox' | 'assets' | 'setup';
type ChannelFilterMode = 'all' | 'decisions';

function CircleRadarPanel({
  members,
  fastBots,
  slowBots,
  onMention,
  onOpenCreateBot,
  onEditBot,
  onTriggerBot,
}: {
  readonly members: readonly CircleMemberView[];
  readonly fastBots: readonly CircleBotView[];
  readonly slowBots: readonly CircleBotView[];
  readonly onMention: (handle: string) => void;
  readonly onOpenCreateBot: () => void;
  readonly onEditBot: (bot: CircleBotView) => void;
  readonly onTriggerBot: (botId: string) => void;
}) {
  const t = useT();

  const renderBotRows = (bots: readonly CircleBotView[]) => (
    <div className="flex flex-col divide-y divide-line/50 overflow-hidden rounded-2xl bg-field/55 ring-1 ring-inset ring-line/45 dark:bg-surface/60">
      {bots.map((bot) => (
        <div
          key={bot.id}
          data-testid={`circle-bot-card-${bot.handle}`}
          className="group flex items-center justify-between gap-2 px-3 py-2.5 transition-colors hover:bg-hover/55"
        >
          <button
            type="button"
            onClick={() => onMention(bot.handle)}
            title={`@${bot.handle}${bot.description ? ` — ${bot.description}` : ''}`}
            className="min-w-0 flex-1 text-left outline-none"
          >
            <div className="flex items-center gap-1.5">
              <span className="truncate text-body-sm font-medium text-ink">{bot.name}</span>
              {bot.status === 'running' ? (
                <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-brand" aria-hidden="true" />
              ) : null}
            </div>
            <div className="mt-0.5 truncate text-micro text-ink-3">{formatBotMeta(bot, t)}</div>
          </button>
          <div className="flex shrink-0 items-center gap-1">
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              data-testid={`circle-edit-bot-${bot.handle}`}
              aria-label={`${t('circle.radar.editBot')} ${bot.name}`}
              title={t('circle.radar.editBot')}
              onClick={() => onEditBot(bot)}
              className="text-ink-3 opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 hover:text-ink"
            >
              <SettingsIcon className="size-3" />
            </Button>
            <Button
              type="button"
              variant="outline"
              size="icon-xs"
              data-testid={`circle-trigger-bot-${bot.handle}`}
              aria-label={`${t('circle.radar.runNow')} ${bot.name}`}
              title={t('circle.radar.runNow')}
              onClick={() => onTriggerBot(bot.id)}
              className="rounded-full text-ink-2 hover:border-brand/50 hover:text-ink"
            >
              <PlayIcon className="size-2.5 translate-x-[0.5px]" />
            </Button>
          </div>
        </div>
      ))}
    </div>
  );

  return (
    <div className="flex flex-col gap-5 p-3.5">
      {/* 分组 1：成员与个人 AI（macOS 分组卡片） */}
      <section className="flex flex-col gap-2" data-testid="circle-members-radar">
        <div className="px-1 text-caption font-medium text-ink-3">
          {t('circle.radar.members')} ({members.length})
        </div>
        <div className="flex flex-col divide-y divide-line/50 overflow-hidden rounded-2xl bg-field/55 ring-1 ring-inset ring-line/45 dark:bg-surface/60">
          {members.map((m) => (
            <button
              key={m.id}
              type="button"
              onClick={() => onMention(m.handle)}
              className="flex w-full items-center justify-between gap-2.5 px-3 py-2.5 text-left transition-colors hover:bg-hover/70"
            >
              <div className="flex min-w-0 items-center gap-2.5">
                <div className="relative shrink-0">
                  <CircleAvatar
                    name={m.displayName}
                    handle={m.handle}
                    {...(m.avatar ? { avatar: m.avatar } : {})}
                    size="sm"
                  />
                  <span
                    title={t(`circle.member.${m.onlineStatus}`)}
                    aria-label={t(`circle.member.${m.onlineStatus}`)}
                    className={cn(
                      'absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full ring-2 ring-surface',
                      m.onlineStatus === 'online'
                        ? 'bg-green'
                        : m.onlineStatus === 'dnd'
                          ? 'bg-orange'
                          : 'bg-ink-3/45',
                    )}
                  />
                </div>
                <div className="min-w-0">
                  <div className="truncate text-body-sm font-medium text-ink">
                    {m.displayName}
                    {m.isSelf ? ` (${t('circle.member.self')})` : ''}
                  </div>
                  <div className="truncate text-micro text-ink-3">
                    @{m.handle} · {m.roleTag}
                  </div>
                </div>
              </div>
              <span className="shrink-0 rounded-md bg-canvas/85 px-1.5 py-0.5 text-micro font-medium text-ink-2 ring-1 ring-inset ring-line/55 tabular-nums dark:bg-inset/90">
                {m.trustLevel}
              </span>
            </button>
          ))}
        </div>
      </section>

      {/* 分组 2：快环云端 Bot */}
      {fastBots.length > 0 ? (
        <section className="flex flex-col gap-2" data-testid="circle-fast-bots">
          <div className="flex items-center justify-between px-1">
            <span className="text-caption font-medium text-ink-3">{t('circle.radar.fastBots')}</span>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              data-testid="circle-radar-add-bot"
              aria-label={t('circle.radar.newBot')}
              onClick={onOpenCreateBot}
            >
              <PlusIcon className="size-3.5 text-ink-3" />
            </Button>
          </div>
          {renderBotRows(fastBots)}
        </section>
      ) : null}

      {/* 分组 3：慢环进化 Bot */}
      {slowBots.length > 0 ? (
        <section className="flex flex-col gap-2" data-testid="circle-slow-bots">
          <div className="px-1 text-caption font-medium text-ink-3">{t('circle.radar.slowBots')}</div>
          {renderBotRows(slowBots)}
        </section>
      ) : null}
    </div>
  );
}

export function CircleView() {
  const t = useT();
  const circle = useView((s) => s.circle);
  const workspaceRef = useRef<HTMLDivElement>(null);
  const [spaceMode, setSpaceMode] = useState<CircleSpaceMode>('channel');
  const [channelFilter, setChannelFilter] = useState<ChannelFilterMode>('all');
  const [radarOpen, setRadarOpen] = useState(true);
  const [mobileRadarOpen, setMobileRadarOpen] = useState(false);
  const [composerText, setComposerText] = useState('');
  const [threadMessageId, setThreadMessageId] = useState<string | undefined>();
  const [threadReplyText, setThreadReplyText] = useState('');
  const [rejectingTask, setRejectingTask] = useState<CircleTaskView | undefined>();
  const [createBotOpen, setCreateBotOpen] = useState(false);
  const [editingBot, setEditingBot] = useState<CircleBotView | undefined>();
  const [recordLessonOpen, setRecordLessonOpen] = useState(false);
  const [addRouteOpen, setAddRouteOpen] = useState(false);
  const [addSkillOpen, setAddSkillOpen] = useState(false);
  const [addMcpOpen, setAddMcpOpen] = useState(false);

  const connected = circle?.status === 'connected';
  const connecting = circle?.status === 'connecting';
  const activeChannelId = circle?.activeChannelId ?? circle?.channels[0]?.id ?? 'ch-lobby';

  const activeChannel = useMemo(
    () => circle?.channels.find((ch) => ch.id === activeChannelId) ?? circle?.channels[0],
    [circle?.channels, activeChannelId],
  );

  const channelNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const ch of circle?.channels ?? []) map.set(ch.id, ch.name);
    return map;
  }, [circle?.channels]);

  const channelDecisionCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const msg of circle?.messages ?? []) {
      if (!isDecisionMessage(msg)) continue;
      counts.set(msg.channelId, (counts.get(msg.channelId) ?? 0) + 1);
    }
    return counts;
  }, [circle?.messages]);

  const channelMessages = useMemo(
    () => (circle?.messages ?? []).filter((m) => m.channelId === activeChannelId),
    [circle?.messages, activeChannelId],
  );

  const activeChannelDecisionCount = channelDecisionCounts.get(activeChannelId) ?? 0;

  const visibleChannelMessages = useMemo(
    () => (channelFilter === 'decisions' ? channelMessages.filter(isDecisionMessage) : channelMessages),
    [channelMessages, channelFilter],
  );

  const timelineBlocks = useMemo(
    () => buildTimelineBlocks(visibleChannelMessages),
    [visibleChannelMessages],
  );

  const allDecisionMessages = useMemo(
    () =>
      (circle?.messages ?? [])
        .filter(isDecisionMessage)
        .slice()
        .sort((a, b) => b.createdAt - a.createdAt),
    [circle?.messages],
  );

  const activeThreadMessage = useMemo(
    () => (threadMessageId ? (circle?.messages ?? []).find((m) => m.id === threadMessageId) : undefined),
    [circle?.messages, threadMessageId],
  );

  const fastBots = useMemo(() => (circle?.bots ?? []).filter((b) => b.loopKind === 'fast'), [circle?.bots]);
  const slowBots = useMemo(() => (circle?.bots ?? []).filter((b) => b.loopKind === 'slow'), [circle?.bots]);

  const quickMentionHandles = useMemo(() => {
    const seen = new Set<string>();
    const handles: string[] = [];
    const push = (handle: string) => {
      if (!seen.has(handle) && handles.length < 4) {
        seen.add(handle);
        handles.push(handle);
      }
    };
    for (const m of circle?.members ?? []) push(m.handle);
    const enabledBots = (circle?.bots ?? []).filter((b) => b.enabled);
    const firstFast = enabledBots.find((b) => b.loopKind === 'fast');
    const firstSlow = enabledBots.find((b) => b.loopKind === 'slow');
    if (firstFast) push(firstFast.handle);
    if (firstSlow) push(firstSlow.handle);
    for (const b of enabledBots) push(b.handle);
    return handles;
  }, [circle?.members, circle?.bots]);

  if (!circle) {
    return null;
  }

  if (!connected || spaceMode === 'setup') {
    return (
      <CircleSetupPanel
        config={circle.config}
        connected={connected}
        connecting={connecting}
        {...(circle.error ? { error: circle.error } : {})}
        {...(circle.webhookUrl ? { webhookUrl: circle.webhookUrl } : {})}
        {...(circle.serverSettings ? { serverSettings: circle.serverSettings } : {})}
        {...(circle.availableCircles ? { availableCircles: circle.availableCircles } : {})}
        {...(connected ? { onBack: () => setSpaceMode('channel') } : {})}
      />
    );
  }

  const sendChannelMessage = () => {
    const clean = composerText.trim();
    if (!clean) return;
    postToHost({
      type: 'circleSendMessage',
      payload: {
        channelId: activeChannelId,
        content: clean,
      },
    });
    setComposerText('');
  };

  const insertMention = (handle: string) => {
    setComposerText((prev) => {
      const prefix = prev && !prev.endsWith(' ') ? `${prev} ` : prev;
      return `${prefix}@${handle} `;
    });
    if (spaceMode !== 'channel') {
      setSpaceMode('channel');
    }
    setMobileRadarOpen(false);
  };

  const toggleRadar = () => {
    const width = workspaceRef.current?.clientWidth ?? 0;
    const isWide = width > 0 ? width >= 900 : true;
    if (isWide) {
      setRadarOpen((prev) => !prev);
    } else {
      setMobileRadarOpen((prev) => !prev);
    }
  };

  const sendThreadReply = () => {
    const clean = threadReplyText.trim();
    if (!clean || !activeThreadMessage) return;
    postToHost({
      type: 'circleReplyThread',
      payload: {
        messageId: activeThreadMessage.id,
        content: clean,
      },
    });
    setThreadReplyText('');
  };

  const renderChannelIcon = (kind: string) => {
    if (kind === 'alerts') return <AlertTriangleIcon className="size-3.5 shrink-0 text-orange" />;
    if (kind === 'evolution') return <MoonIcon className="size-3.5 shrink-0 text-accent-ink" />;
    return (
      <span
        aria-hidden="true"
        className="inline-flex w-3.5 shrink-0 items-center justify-center text-body-sm font-medium text-ink-3"
      >
        #
      </span>
    );
  };

  const cardActionHandlers = {
    onOpenThread: (m: { readonly id: string }) => setThreadMessageId(m.id),
    onApproveTask: (task: CircleTaskView, action: 'accept' | 'create_mr' | 'run_now') =>
      postToHost({ type: 'circleApproveTask', payload: { taskId: task.id, action } }),
    onOpenRejectTask: (task: CircleTaskView) => setRejectingTask(task),
    onTakeoverTask: (task: CircleTaskView) =>
      postToHost({ type: 'circleTakeoverTask', payload: { taskId: task.id } }),
    onIgnoreAlert: (alertId: string) =>
      postToHost({ type: 'circleIgnoreAlert', payload: { alertId, days: 30 } }),
    onApprovePromotion: (lessonId: string) =>
      postToHost({ type: 'circleApprovePromotion', payload: { lessonId } }),
    onOpenExternal: (url: string) => postToHost({ type: 'openExternal', payload: { url } }),
  };

  return (
    <div
      ref={workspaceRef}
      className="@container/circle flex h-full min-h-0 flex-1 overflow-hidden bg-canvas"
      data-testid="circle-workspace"
    >
      {/* 左栏：Linear 风格待拍板总入口 + 频道空间主导航 + 底部紧凑最近待拍板卡 */}
      <aside className="flex w-56 shrink-0 flex-col border-r border-line/55 bg-inset/75">
        <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-line/55 px-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <HaloCircleLogo className="size-7 shrink-0 rounded-lg ring-1 ring-inset ring-line/45" />
            <div className="min-w-0">
              <div className="truncate text-body font-semibold text-ink">{circle.circleName || t('circle.title')}</div>
              <div className="flex items-center gap-1.5 text-micro text-ink-3">
                <span className="size-1.5 rounded-full bg-green" />
                <span>{t('circle.status.connected')}</span>
              </div>
            </div>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            data-testid="circle-open-settings-btn"
            aria-label={t('circle.settings')}
            onClick={() => setSpaceMode('setup')}
          >
            <SettingsIcon className="size-3.5 text-ink-2" />
          </Button>
        </div>

        <ScrollArea className="min-h-0 flex-1">
          <div className="flex flex-col gap-5 p-2.5">
            {/* 顶部 Linear 风格「待拍板」总入口 + 计数胶囊 */}
            <button
              type="button"
              data-testid="circle-nav-inbox"
              onClick={() => setSpaceMode('inbox')}
              className={cn(
                'flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left transition-colors',
                spaceMode === 'inbox'
                  ? 'bg-surface font-medium text-ink shadow-xs ring-1 ring-inset ring-line/70 dark:bg-surface/90'
                  : 'bg-field/60 text-ink ring-1 ring-inset ring-line/45 hover:bg-hover/85 dark:bg-surface/55',
              )}
            >
              <span className="inline-flex min-w-0 items-center gap-2">
                <BellIcon
                  className={cn(
                    'size-3.5 shrink-0',
                    circle.inbox.length > 0 ? 'text-orange' : 'text-ink-3',
                  )}
                />
                <span className="truncate text-body-sm font-medium">{t('circle.inbox.nav')}</span>
              </span>
              {circle.inbox.length > 0 ? (
                <span
                  data-testid="circle-inbox-nav-count"
                  className="inline-flex min-w-5 items-center justify-center rounded-full bg-orange-tint px-1.5 py-0.5 text-micro font-semibold text-orange tabular-nums"
                >
                  {circle.inbox.length}
                </span>
              ) : (
                <span className="text-micro text-ink-3 tabular-nums">0</span>
              )}
            </button>

            {/* 频道空间主导航（含进化资产） */}
            <section className="flex flex-col gap-0.5">
              <div className="px-2 pb-1 text-micro font-medium text-ink-3">{t('circle.channels.title')}</div>
              {circle.channels.map((ch) => {
                const active = spaceMode === 'channel' && ch.id === activeChannelId;
                const badgeCount = Math.max(channelDecisionCounts.get(ch.id) ?? 0, ch.unreadCount);
                return (
                  <button
                    key={ch.id}
                    type="button"
                    data-testid={`circle-channel-${ch.slug}`}
                    onClick={() => {
                      setSpaceMode('channel');
                      setChannelFilter('all');
                      postToHost({ type: 'circleSelectChannel', payload: { channelId: ch.id } });
                    }}
                    className={cn(
                      'flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-body-sm transition-colors',
                      active
                        ? 'bg-surface font-medium text-ink shadow-xs ring-1 ring-inset ring-line/60 dark:bg-surface/90'
                        : 'text-ink-2 hover:bg-hover/75 hover:text-ink',
                    )}
                  >
                    <span className="inline-flex min-w-0 items-center gap-2">
                      {renderChannelIcon(ch.kind)}
                      <span className="truncate">{ch.name}</span>
                    </span>
                    {badgeCount > 0 ? (
                      <span className="inline-flex min-w-4.5 items-center justify-center rounded-full bg-field px-1.5 py-0.5 text-micro font-medium text-ink-2 tabular-nums dark:bg-hover/85">
                        {badgeCount}
                      </span>
                    ) : null}
                  </button>
                );
              })}

              {/* 进化资产入口 */}
              <button
                type="button"
                data-testid="circle-open-assets-btn"
                onClick={() => setSpaceMode('assets')}
                className={cn(
                  'mt-0.5 flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-body-sm transition-colors',
                  spaceMode === 'assets'
                    ? 'bg-surface font-medium text-ink shadow-xs ring-1 ring-inset ring-line/60 dark:bg-surface/90'
                    : 'text-ink-2 hover:bg-hover/75 hover:text-ink',
                )}
              >
                <span className="inline-flex min-w-0 items-center gap-2">
                  <BookIcon className="size-3.5 shrink-0 text-ink-3" />
                  <span className="truncate">{t('circle.assets.tab')}</span>
                </span>
                <span className="text-micro text-ink-3 tabular-nums">{circle.lessons.length}</span>
              </button>
            </section>

            {/* 底部「最近待拍板」收拢为单张圆角分组卡 + 极细内缩分割线 + 状态小圆点 */}
            <section className="flex flex-col gap-1.5" data-testid="circle-inbox-section">
              <div className="px-2 text-micro font-medium text-ink-3">{t('circle.inbox.recent')}</div>
              {circle.inbox.length === 0 ? (
                <div className="rounded-xl bg-field/45 px-3 py-2.5 text-micro text-ink-3 dark:bg-surface/45">
                  {t('circle.inbox.empty')}
                </div>
              ) : (
                <div className="flex flex-col divide-y divide-line/50 overflow-hidden rounded-xl bg-field/55 ring-1 ring-inset ring-line/45 dark:bg-surface/55">
                  {circle.inbox.slice(0, 4).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      data-testid={`circle-inbox-item-${item.id}`}
                      title={`${item.title} — ${item.subtitle}`}
                      onClick={() => {
                        setSpaceMode('channel');
                        setChannelFilter('all');
                        postToHost({ type: 'circleSelectChannel', payload: { channelId: item.channelId } });
                        setThreadMessageId(item.messageId);
                      }}
                      className="group flex w-full items-center gap-2 px-2.5 py-2 text-left transition-colors hover:bg-hover/70"
                    >
                      <span
                        aria-hidden="true"
                        className={cn(
                          'size-1.5 shrink-0 rounded-full',
                          item.kind === 'task_decision' || item.kind === 'promotion_proposal'
                            ? 'bg-orange'
                            : item.kind === 'task_approval'
                              ? 'bg-accent-ink'
                              : 'bg-ink-3/60',
                        )}
                      />
                      <span className="truncate text-caption text-ink-2 group-hover:text-ink">{item.title}</span>
                    </button>
                  ))}
                </div>
              )}
            </section>
          </div>
        </ScrollArea>
      </aside>

      {/* 中栏：频道聊天流 / 统一待拍板视图 / 进化资产视图 */}
      <section className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-canvas">
        {/* BYO-Docker 一次性 Token 提示横幅 */}
        {circle.lastGeneratedBotToken ? (
          <div
            data-testid="circle-bot-token-banner"
            className="flex shrink-0 items-center justify-between gap-3 border-b border-line/55 bg-accent-tint px-5 py-2.5 text-caption"
          >
            <div className="min-w-0 flex-1">
              <div className="font-semibold text-ink">
                {t('circle.botToken.title')} (@{circle.lastGeneratedBotToken.handle})
              </div>
              <div className="text-micro text-ink-3">{t('circle.botToken.desc')}</div>
              <div className="truncate font-mono text-micro text-ink-2">{circle.lastGeneratedBotToken.token}</div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                type="button"
                variant="secondary"
                size="xs"
                onClick={() =>
                  postToHost({
                    type: 'copyToClipboard',
                    payload: { text: circle.lastGeneratedBotToken!.token },
                  })
                }
              >
                <CopyIcon className="size-3" />
                <span>{t('circle.copy')}</span>
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t('common.close')}
                onClick={() => postToHost({ type: 'circleDismissBotToken', payload: {} })}
              >
                <CloseIcon className="size-3.5" />
              </Button>
            </div>
          </div>
        ) : null}

        {spaceMode === 'assets' ? (
          <CircleAssetsView
            lessons={circle.lessons}
            repoRoutes={circle.repoRoutes}
            evalSamples={circle.evalSamples}
            sharedSkills={circle.sharedSkills ?? []}
            sharedMcpServers={circle.sharedMcpServers ?? []}
            radarOpen={radarOpen}
            onToggleRadar={toggleRadar}
            onOpenAddLesson={() => setRecordLessonOpen(true)}
            onOpenAddRoute={() => setAddRouteOpen(true)}
            onOpenAddSkill={() => setAddSkillOpen(true)}
            onOpenAddMcp={() => setAddMcpOpen(true)}
            onImportLocalSkill={(localSkillId) =>
              postToHost({ type: 'circleImportLocalSkill', payload: { localSkillId } })
            }
            onDeleteSharedSkill={(skillId) =>
              postToHost({ type: 'circleDeleteSharedSkill', payload: { skillId } })
            }
            onImportLocalMcp={(localServerId) =>
              postToHost({ type: 'circleImportLocalMcp', payload: { localServerId } })
            }
            onDeleteSharedMcp={(serverId) =>
              postToHost({ type: 'circleDeleteSharedMcp', payload: { serverId } })
            }
            onApprovePromotion={(lessonId) =>
              postToHost({ type: 'circleApprovePromotion', payload: { lessonId } })
            }
            onArchiveLesson={(lessonId) =>
              postToHost({ type: 'circleArchiveLesson', payload: { lessonId } })
            }
            onDeleteRoute={(repoKey) =>
              postToHost({ type: 'circleDeleteRepoRoute', payload: { repoKey } })
            }
            onRunGc={() => postToHost({ type: 'circleRunGc', payload: {} })}
          />
        ) : spaceMode === 'inbox' ? (
          <>
            <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-line/55 bg-canvas/85 px-5">
              <div className="flex min-w-0 items-center gap-2.5">
                <BellIcon className="size-4 shrink-0 text-orange" />
                <h2 className="m-0 truncate text-heading-sm font-semibold tracking-tight text-ink">
                  {t('circle.inbox.nav')}
                </h2>
                <span className="inline-flex min-w-5 items-center justify-center rounded-full bg-orange-tint px-1.5 py-0.5 text-micro font-semibold text-orange tabular-nums">
                  {allDecisionMessages.length}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <Button
                  type="button"
                  variant="default"
                  size="xs"
                  data-testid="circle-header-new-bot"
                  onClick={() => {
                    setEditingBot(undefined);
                    setCreateBotOpen(true);
                  }}
                  className="gap-1"
                >
                  <PlusIcon className="size-3" />
                  <span>{t('circle.header.newBotShort')}</span>
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  data-testid="circle-toggle-radar-btn"
                  aria-label={t('circle.header.toggleRadar')}
                  aria-pressed={radarOpen}
                  onClick={toggleRadar}
                >
                  <PanelRightIcon className="size-3.5 text-ink-2" />
                </Button>
              </div>
            </header>

            <ScrollArea className="topbar-scroll-fade min-h-0 flex-1 px-5" data-testid="circle-inbox-view">
              <div className="mx-auto flex w-full max-w-3xl flex-col gap-3.5 pt-4 pb-8">
                <p className="m-0 text-caption text-ink-3">{t('circle.inbox.subtitle')}</p>
                {allDecisionMessages.length === 0 ? (
                  <div className="rounded-2xl bg-field/45 px-5 py-12 text-center text-body-sm text-ink-3 dark:bg-surface/45">
                    {t('circle.inbox.empty')}
                  </div>
                ) : (
                  allDecisionMessages.map((msg) => (
                    <CircleMessageCard
                      key={msg.id}
                      message={msg}
                      {...(channelNameMap.get(msg.channelId) ? { channelLabel: channelNameMap.get(msg.channelId)! } : {})}
                      {...cardActionHandlers}
                    />
                  ))
                )}
              </div>
            </ScrollArea>
          </>
        ) : (
          <>
            {/* 精简单行频道顶栏：标题 + 「全部 / 待拍板」分段胶囊 + 托管等级 + 主操作 + 折叠右栏 */}
            <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-line/55 bg-canvas/85 px-5">
              <div className="flex min-w-0 items-center gap-3">
                <h2
                  title={activeChannel?.description}
                  className="m-0 flex min-w-0 items-center gap-1.5 text-heading-sm font-semibold tracking-tight text-ink"
                >
                  {activeChannel ? renderChannelIcon(activeChannel.kind) : null}
                  <span className="truncate">
                    {activeChannel?.kind === 'alerts' || activeChannel?.kind === 'evolution'
                      ? `# ${activeChannel.name}`
                      : (activeChannel?.name ?? '协作大厅')}
                  </span>
                </h2>

                <div
                  role="group"
                  aria-label={t('circle.filter.all')}
                  className="inline-flex shrink-0 items-center gap-0.5 rounded-lg bg-field/80 p-0.5 ring-1 ring-inset ring-line/55 dark:bg-inset/90"
                >
                  <button
                    type="button"
                    data-testid="circle-filter-all"
                    aria-pressed={channelFilter === 'all'}
                    onClick={() => setChannelFilter('all')}
                    className={cn(
                      'rounded-md px-2.5 py-0.5 text-caption transition-colors',
                      channelFilter === 'all'
                        ? 'bg-surface font-medium text-ink shadow-xs'
                        : 'text-ink-3 hover:text-ink-2',
                    )}
                  >
                    {t('circle.filter.all')}
                  </button>
                  <button
                    type="button"
                    data-testid="circle-filter-decisions"
                    aria-pressed={channelFilter === 'decisions'}
                    onClick={() => setChannelFilter('decisions')}
                    className={cn(
                      'inline-flex items-center gap-1.5 rounded-md px-2.5 py-0.5 text-caption transition-colors',
                      channelFilter === 'decisions'
                        ? 'bg-surface font-medium text-ink shadow-xs'
                        : 'text-ink-3 hover:text-ink-2',
                    )}
                  >
                    <span>{t('circle.filter.decisions')}</span>
                    {activeChannelDecisionCount > 0 ? (
                      <span className="inline-flex min-w-4 items-center justify-center rounded-full bg-orange-tint px-1 text-micro font-semibold text-orange tabular-nums">
                        {activeChannelDecisionCount}
                      </span>
                    ) : null}
                  </button>
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  onClick={() => setSpaceMode('setup')}
                  title={t('circle.config.trustLevel')}
                  className="hidden items-center rounded-md bg-field/75 px-2 py-1 text-caption font-medium text-ink-2 ring-1 ring-inset ring-line/55 transition-colors hover:bg-hover hover:text-ink tabular-nums sm:inline-flex dark:bg-surface/70"
                >
                  {t('circle.header.trustManaged', circle.config.trustLevel)}
                </button>
                <Button
                  type="button"
                  variant="default"
                  size="xs"
                  data-testid="circle-header-new-bot"
                  onClick={() => {
                    setEditingBot(undefined);
                    setCreateBotOpen(true);
                  }}
                  className="gap-1"
                >
                  <PlusIcon className="size-3" />
                  <span>{t('circle.header.newBotShort')}</span>
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  data-testid="circle-toggle-radar-btn"
                  aria-label={t('circle.header.toggleRadar')}
                  aria-pressed={radarOpen}
                  onClick={toggleRadar}
                >
                  <PanelRightIcon className="size-3.5 text-ink-2" />
                </Button>
              </div>
            </header>

            {/* 时间线与 Bot → AI 因果块流（顶部柔和渐隐 + 底部留白避让悬浮毛玻璃输入框） */}
            <ScrollArea className="topbar-scroll-fade min-h-0 flex-1 px-5" data-testid="circle-message-list">
              <div className="mx-auto flex w-full max-w-3xl flex-col gap-5 pt-4 pb-32">
                {timelineBlocks.length === 0 ? (
                  <div className="rounded-2xl bg-field/45 px-5 py-12 text-center text-body-sm text-ink-3 dark:bg-surface/45">
                    {channelFilter === 'decisions' ? t('circle.filter.emptyDecisions') : t('circle.composer.empty')}
                  </div>
                ) : (
                  timelineBlocks.map((block) => (
                    <CircleTimelineBlockView key={block.id} block={block} {...cardActionHandlers} />
                  ))
                )}
              </div>
            </ScrollArea>

            {/* 底部悬浮毛玻璃输入框（对齐 Halo ComposerSurface 规范） */}
            <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 bg-gradient-to-t from-canvas via-canvas/90 to-transparent px-5 pt-6 pb-3.5">
              <div className="pointer-events-auto mx-auto w-full max-w-3xl">
                <div
                  data-testid="circle-floating-composer"
                  className="composer surface-glass relative flex flex-col gap-1.5 rounded-2xl border border-black/8 px-3 py-2 shadow-[var(--shadow-composer)] transition-[border-color,box-shadow] duration-150 dark:border-white/[0.08] dark:inset-shadow-[0_1px_rgb(255_255_255/4%)]"
                >
                  {quickMentionHandles.length > 0 ? (
                    <div
                      data-testid="circle-quick-mentions"
                      className="flex flex-nowrap items-center gap-1.5 overflow-x-auto pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
                    >
                      {quickMentionHandles.map((handle) => (
                        <Button
                          key={handle}
                          type="button"
                          variant="secondary"
                          size="xs"
                          onClick={() => insertMention(handle)}
                          className="shrink-0 rounded-lg bg-field/85 px-2 text-micro font-normal text-ink-2 ring-1 ring-inset ring-line/50 hover:bg-hover hover:text-ink dark:bg-inset/85"
                        >
                          @{handle}
                        </Button>
                      ))}
                    </div>
                  ) : null}

                  <div className="flex items-center gap-2">
                    <Input
                      size="sm"
                      data-testid="circle-composer-input"
                      value={composerText}
                      onChange={(e) => setComposerText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.shiftKey) {
                          e.preventDefault();
                          sendChannelMessage();
                        }
                      }}
                      placeholder={t('circle.composer.placeholder')}
                      className="border-0 bg-transparent px-1 shadow-none focus-visible:border-transparent focus-visible:ring-0 dark:bg-transparent"
                    />
                    <Button
                      type="button"
                      variant="default"
                      size="icon-sm"
                      disabled={!composerText.trim()}
                      data-testid="circle-composer-send"
                      aria-label={t('circle.composer.send')}
                      title={t('circle.composer.send')}
                      onClick={sendChannelMessage}
                      className="shrink-0 rounded-xl"
                    >
                      <SendIcon className="size-3.5" />
                    </Button>
                  </div>
                </div>
              </div>
            </div>
          </>
        )}
      </section>

      {/* 右栏（容器宽 >= 900px 时内联显示且可折叠）：macOS 风格分组列表 */}
      {radarOpen ? (
        <aside
          data-testid="circle-radar-aside"
          className="hidden w-64 shrink-0 flex-col border-l border-line/55 bg-inset/65 @[900px]/circle:flex"
        >
          <ScrollArea className="min-h-0 flex-1">
            <CircleRadarPanel
              members={circle.members}
              fastBots={fastBots}
              slowBots={slowBots}
              onMention={insertMention}
              onOpenCreateBot={() => {
                setEditingBot(undefined);
                setCreateBotOpen(true);
              }}
              onEditBot={(b) => {
                setEditingBot(b);
                setCreateBotOpen(true);
              }}
              onTriggerBot={(botId) => postToHost({ type: 'circleTriggerBot', payload: { botId } })}
            />
          </ScrollArea>
        </aside>
      ) : null}

      {/* 窄面板右栏抽屉（容器 < 900px 点击顶栏 PanelRightIcon 展开，确保成员与云端 Bot 始终触手可及） */}
      <Sheet open={mobileRadarOpen} onOpenChange={setMobileRadarOpen}>
        <SheetContent side="right" className="flex w-80 max-w-full flex-col p-0" data-testid="circle-radar-sheet">
          <SheetHeader className="border-b border-line/55 px-4 py-3">
            <SheetTitle>{t('circle.radar.drawerTitle')}</SheetTitle>
            <SheetDescription>{t('circle.subtitle')}</SheetDescription>
          </SheetHeader>
          <ScrollArea className="min-h-0 flex-1">
            <CircleRadarPanel
              members={circle.members}
              fastBots={fastBots}
              slowBots={slowBots}
              onMention={insertMention}
              onOpenCreateBot={() => {
                setMobileRadarOpen(false);
                setEditingBot(undefined);
                setCreateBotOpen(true);
              }}
              onEditBot={(b) => {
                setMobileRadarOpen(false);
                setEditingBot(b);
                setCreateBotOpen(true);
              }}
              onTriggerBot={(botId) => postToHost({ type: 'circleTriggerBot', payload: { botId } })}
            />
          </ScrollArea>
        </SheetContent>
      </Sheet>

      {/* Thread 详情侧滑抽屉 */}
      <Sheet open={Boolean(activeThreadMessage)} onOpenChange={(open) => !open && setThreadMessageId(undefined)}>
        <SheetContent side="right" className="flex w-full flex-col sm:max-w-md" data-testid="circle-thread-sheet">
          <SheetHeader>
            <SheetTitle>{t('circle.thread.title')}</SheetTitle>
            <SheetDescription className="truncate">
              {activeThreadMessage ? `${activeThreadMessage.senderName} · @${activeThreadMessage.senderHandle}` : ''}
            </SheetDescription>
          </SheetHeader>
          {activeThreadMessage ? (
            <div className="flex min-h-0 flex-1 flex-col gap-3 pt-2">
              <div className="rounded-xl bg-field/55 p-3 text-body leading-relaxed text-ink ring-1 ring-inset ring-line/45 dark:bg-surface/65">
                {activeThreadMessage.content}
              </div>
              {activeThreadMessage.task?.diffPreview ? (
                <pre className="m-0 max-h-44 overflow-auto rounded-xl bg-page p-2.5 font-mono text-micro leading-4.5 text-ink-2 ring-1 ring-inset ring-line/45">
                  {activeThreadMessage.task.diffPreview}
                </pre>
              ) : null}
              <ScrollArea className="min-h-0 flex-1">
                {activeThreadMessage.replies.length > 0 ? (
                  <div className="flex flex-col divide-y divide-line/50 overflow-hidden rounded-xl bg-field/45 ring-1 ring-inset ring-line/45 dark:bg-surface/45">
                    {activeThreadMessage.replies.map((rep) => (
                      <div key={rep.id} className="flex items-start gap-2.5 px-3 py-2.5">
                        <CircleAvatar
                          name={rep.senderName}
                          handle={rep.senderHandle}
                          {...(rep.senderAvatar ? { avatar: rep.senderAvatar } : {})}
                          kind={rep.senderKind}
                          size="xs"
                          className="mt-0.5"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="text-caption font-medium text-ink">
                            {rep.senderName} <span className="font-normal text-ink-3">@{rep.senderHandle}</span>
                          </div>
                          <div className="mt-0.5 text-body-sm text-ink-2">{rep.content}</div>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : null}
              </ScrollArea>
              <div className="flex items-center gap-2 border-t border-line/55 pt-3">
                <Input
                  size="sm"
                  data-testid="circle-thread-reply-input"
                  value={threadReplyText}
                  onChange={(e) => setThreadReplyText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      sendThreadReply();
                    }
                  }}
                  placeholder={t('circle.thread.replyPlaceholder')}
                />
                <Button
                  type="button"
                  variant="default"
                  size="sm"
                  disabled={!threadReplyText.trim()}
                  onClick={sendThreadReply}
                >
                  {t('circle.thread.sendReply')}
                </Button>
              </div>
            </div>
          ) : null}
        </SheetContent>
      </Sheet>

      {/* 业务弹窗 */}
      <RejectLessonDialog task={rejectingTask} onClose={() => setRejectingTask(undefined)} />
      <CreateBotDialog
        open={createBotOpen}
        {...(editingBot ? { bot: editingBot } : {})}
        sharedSkills={circle.sharedSkills ?? []}
        sharedMcpServers={circle.sharedMcpServers ?? []}
        onClose={() => {
          setCreateBotOpen(false);
          setEditingBot(undefined);
        }}
      />
      <RecordLessonDialog open={recordLessonOpen} onClose={() => setRecordLessonOpen(false)} />
      <RepoRouteDialog open={addRouteOpen} onClose={() => setAddRouteOpen(false)} />
      <SharedSkillDialog open={addSkillOpen} onClose={() => setAddSkillOpen(false)} />
      <SharedMcpDialog open={addMcpOpen} onClose={() => setAddMcpOpen(false)} />
    </div>
  );
}
