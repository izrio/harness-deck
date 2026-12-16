/**
 * 总览 v2 · 全景视角（对齐 Kettu `PanoramaView`，1040px 居中单列）：
 * 1. 顶部 4 张态势脉搏卡（待评审 / 正在并行 / 运行时与工作区 / 额度水位）；
 * 2. 正在进行（扁平列表 + 类型筛选，空闲时折叠为单行安静状态 + 新建会话按钮）；
 * 3. 近期产物与完成（双列，空列自动隐藏）；
 * 4. 即将触发的定时任务（支持立即运行或跳转管理）。
 */
import { useMemo, useRef, useState } from 'react';
import type {
  AccountView,
  ArtifactItem,
  BackendView,
  OverviewRunningItem,
  OverviewUnreadItem,
  OverviewUpcomingItem,
  SourceControlState,
} from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { useT } from '../../../i18n.ts';
import { formatRunTimestamp } from '../../../lib/scheduleFormat.ts';
import { relativeTime } from '../../../lib/time.ts';
import { cn } from '../../../lib/utils.ts';
import {
  openSettingsPage,
  setActiveModule,
  setRightPanelOpen,
  type OverviewDoneEntry,
} from '../../../store.ts';
import { postToHost } from '../../../vscode.ts';
import { BackendLogo } from '../../BackendLogo.tsx';
import { LoaderGrid } from '../../beautifului/LoaderGrid.tsx';
import {
  ChevronRightIcon,
  ClockIcon,
  ExternalLinkIcon,
  GitBranchIcon,
  PlayIcon,
  PlusIcon,
  StopIcon,
} from '../../icons.tsx';
import { ArtifactKindGlyph } from '../artifacts/ArtifactKindIcon.tsx';
import { openSessionTarget } from './overviewTypes.ts';

type LiveFilter = 'all' | 'session' | 'schedule';

export interface OverviewPanoramaViewProps {
  readonly locale: 'zh' | 'en';
  readonly waitingCount: number;
  readonly unreadCount: number;
  readonly running: readonly OverviewRunningItem[];
  readonly upcoming: readonly OverviewUpcomingItem[];
  readonly unread: readonly OverviewUnreadItem[];
  readonly doneItems: readonly OverviewDoneEntry[];
  readonly artifacts: readonly ArtifactItem[];
  readonly backends: readonly BackendView[];
  readonly accounts: readonly AccountView[];
  readonly sourceControl: SourceControlState | undefined;
  readonly remoteReadOnly: boolean;
  readonly onGoToReview: () => void;
}

export function OverviewPanoramaView({
  locale,
  waitingCount,
  unreadCount,
  running,
  upcoming,
  unread,
  doneItems,
  artifacts,
  backends,
  accounts,
  sourceControl,
  remoteReadOnly,
  onGoToReview,
}: OverviewPanoramaViewProps) {
  const t = useT();
  const liveSectionRef = useRef<HTMLElement>(null);
  const [liveFilter, setLiveFilter] = useState<LiveFilter>('all');

  const totalReview = waitingCount + unreadCount;
  const sessionRunningCount = running.filter((r) => r.kind === 'session').length;
  const scheduleRunningCount = running.filter((r) => r.kind === 'schedule').length;

  const filteredRunning = useMemo(() => {
    if (liveFilter === 'all') return running;
    return running.filter((item) => item.kind === liveFilter);
  }, [running, liveFilter]);

  const availableBackends = backends.filter((b) => b.available !== false).length;
  const dirtyCount = sourceControl?.files.length ?? 0;

  // 提取当前最紧张的账号额度窗口
  const tightestQuota = useMemo(() => {
    let best:
      | { readonly label: string; readonly windowLabel: string; readonly percent: number; readonly tone: 'ok' | 'warn' | 'bad' }
      | undefined;
    for (const acc of accounts) {
      if (acc.disabled || !acc.quota?.windows) continue;
      for (const w of acc.quota.windows) {
        const pct = Math.max(0, Math.min(100, Math.round(w.usedPercent)));
        if (!best || pct > best.percent) {
          best = {
            label: acc.label,
            windowLabel: w.label || w.kind,
            percent: pct,
            tone: pct >= 90 ? 'bad' : pct >= 70 ? 'warn' : 'ok',
          };
        }
      }
    }
    return best;
  }, [accounts]);

  const recentArtifacts = useMemo(
    () => [...artifacts].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 5),
    [artifacts],
  );

  const recentCompletions = useMemo(() => {
    const merged: Array<{
      readonly key: string;
      readonly title: string;
      readonly summary?: string;
      readonly at: number;
      readonly backendId?: string;
      readonly sessionId?: string;
      readonly projectPath?: string;
      readonly ruleId?: string;
      readonly failed?: boolean;
    }> = [];
    for (const item of unread) {
      merged.push({
        key: `unread:${item.id}`,
        title: item.title,
        summary: item.summary,
        at: item.timestamp,
        ...(item.backendId ? { backendId: item.backendId } : {}),
        ...(item.sessionId ? { sessionId: item.sessionId } : {}),
        ...(item.projectPath ? { projectPath: item.projectPath } : {}),
        ...(item.ruleId ? { ruleId: item.ruleId } : {}),
      });
    }
    for (const item of doneItems) {
      if (merged.some((m) => m.title === item.title && Math.abs(m.at - item.answeredAt) < 60_000)) continue;
      merged.push({
        key: `done:${item.id}`,
        title: item.title,
        ...(item.summary ? { summary: item.summary } : { summary: item.outcome }),
        at: item.answeredAt,
        ...(item.backendId ? { backendId: item.backendId } : {}),
        ...(item.sessionId ? { sessionId: item.sessionId } : {}),
        ...(item.projectPath ? { projectPath: item.projectPath } : {}),
        ...(item.ruleId ? { ruleId: item.ruleId } : {}),
      });
    }
    return merged.sort((a, b) => b.at - a.at).slice(0, 5);
  }, [unread, doneItems]);

  const ringCircumference = 2 * Math.PI * 7;
  const ringDash = tightestQuota ? (tightestQuota.percent / 100) * ringCircumference : 0;

  return (
    <ScrollArea className="min-h-0 flex-1 bg-canvas" data-testid="overview-panorama">
      <div className="mx-auto flex w-full max-w-[1040px] flex-col gap-7 px-6 py-6 pb-14 sm:px-8">
        {/* 1. 顶部 4 张态势脉搏卡 */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4" data-testid="overview-pulse-grid">
          {/* Card 1: 待评审 */}
          <button
            type="button"
            data-testid="overview-pulse-review"
            onClick={onGoToReview}
            className="flex flex-col gap-1.5 rounded-2xl bg-field/55 p-4 text-left transition-colors hover:bg-field/85 dark:bg-surface/65 dark:hover:bg-surface/90"
          >
            <div className="flex items-center justify-between text-caption text-ink-3">
              <span>{t('wb.overview.pano.reviewTitle')}</span>
              <span
                className={cn('size-1.5 rounded-full', waitingCount > 0 ? 'bg-orange' : 'bg-green')}
                aria-hidden="true"
              />
            </div>
            <div className="flex items-baseline gap-1.5 tabular-nums">
              <span className="text-[22px] leading-7 font-semibold text-ink">{totalReview}</span>
              <span className="text-caption text-ink-3">{t('wb.overview.pano.reviewUnit')}</span>
            </div>
            <div className="truncate text-caption text-ink-3">
              {totalReview === 0
                ? t('wb.overview.pano.reviewClear')
                : t('wb.overview.pano.reviewBreakdown', waitingCount, unreadCount)}
            </div>
          </button>

          {/* Card 2: 正在并行 */}
          <button
            type="button"
            data-testid="overview-pulse-live"
            onClick={() => liveSectionRef.current?.scrollIntoView({ behavior: 'smooth' })}
            className="flex flex-col gap-1.5 rounded-2xl bg-field/55 p-4 text-left transition-colors hover:bg-field/85 dark:bg-surface/65 dark:hover:bg-surface/90"
          >
            <div className="flex items-center justify-between text-caption text-ink-3">
              <span>{t('wb.overview.pano.liveTitle')}</span>
              {running.length > 0 ? (
                <LoaderGrid variant="Chase" size="sm" dotClassName="bg-orange" />
              ) : (
                <span className="size-1.5 rounded-full bg-ink-4" aria-hidden="true" />
              )}
            </div>
            <div className="flex items-baseline gap-1.5 tabular-nums">
              <span className="text-[22px] leading-7 font-semibold text-ink">{running.length}</span>
              <span className="text-caption text-ink-3">{t('wb.overview.pano.liveUnit')}</span>
            </div>
            <div className="truncate text-caption text-ink-3">
              {running.length === 0
                ? t('wb.overview.pano.liveIdle')
                : t('wb.overview.pano.liveBreakdown', sessionRunningCount, scheduleRunningCount)}
            </div>
          </button>

          {/* Card 3: 运行时与工作区 */}
          <button
            type="button"
            data-testid="overview-pulse-workspace"
            onClick={() => (dirtyCount > 0 ? setRightPanelOpen(true, 'git') : openSettingsPage('agents'))}
            className="flex flex-col gap-1.5 rounded-2xl bg-field/55 p-4 text-left transition-colors hover:bg-field/85 dark:bg-surface/65 dark:hover:bg-surface/90"
          >
            <div className="flex items-center justify-between text-caption text-ink-3">
              <span>{t('wb.overview.pano.workspaceTitle')}</span>
              <GitBranchIcon className="size-3.5 text-ink-3" />
            </div>
            <div className="flex items-baseline gap-1.5 tabular-nums">
              <span className="text-[22px] leading-7 font-semibold text-ink">
                {availableBackends}/{backends.length || availableBackends}
              </span>
              <span className="text-caption text-ink-3">{t('wb.overview.pano.runtimesOnline')}</span>
            </div>
            <div className="truncate text-caption text-ink-3">
              {sourceControl?.branch ? `${sourceControl.branch} · ` : ''}
              {dirtyCount > 0 ? t('wb.overview.pano.dirtyFiles', dirtyCount) : t('wb.overview.pano.workspaceClean')}
            </div>
          </button>

          {/* Card 4: 额度水位 */}
          <button
            type="button"
            data-testid="overview-pulse-quota"
            onClick={() => openSettingsPage('accounts')}
            className="flex flex-col gap-1.5 rounded-2xl bg-field/55 p-4 text-left transition-colors hover:bg-field/85 dark:bg-surface/65 dark:hover:bg-surface/90"
          >
            <div className="flex items-center justify-between text-caption text-ink-3">
              <span>{t('wb.overview.pano.quotaTitle')}</span>
              {tightestQuota ? (
                <svg viewBox="0 0 18 18" width="16" height="16" aria-hidden="true" className="shrink-0">
                  <circle cx="9" cy="9" r="7" fill="none" stroke="currentColor" strokeWidth="2" className="text-line" />
                  <circle
                    cx="9"
                    cy="9"
                    r="7"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeDasharray={`${ringDash.toFixed(1)} ${ringCircumference.toFixed(1)}`}
                    transform="rotate(-90 9 9)"
                    className={cn(
                      tightestQuota.tone === 'bad'
                        ? 'text-red'
                        : tightestQuota.tone === 'warn'
                          ? 'text-orange'
                          : 'text-green',
                    )}
                  />
                </svg>
              ) : null}
            </div>
            <div className="flex items-baseline gap-1.5 tabular-nums">
              {tightestQuota ? (
                <>
                  <span
                    className={cn(
                      'text-[22px] leading-7 font-semibold',
                      tightestQuota.tone === 'bad'
                        ? 'text-red'
                        : tightestQuota.tone === 'warn'
                          ? 'text-orange'
                          : 'text-ink',
                    )}
                  >
                    {tightestQuota.percent}%
                  </span>
                  <span className="truncate text-caption text-ink-3">{tightestQuota.label}</span>
                </>
              ) : (
                <span className="text-[22px] leading-7 font-semibold text-ink-3">—</span>
              )}
            </div>
            <div className="truncate text-caption text-ink-3">
              {tightestQuota
                ? tightestQuota.percent >= 100
                  ? `${t('wb.overview.pano.quotaReached')} · ${t('wb.overview.pano.quotaGoUsage')}`
                  : `${tightestQuota.windowLabel} · ${t('wb.overview.pano.quotaGoUsage')}`
                : t('wb.overview.pano.quotaClear')}
            </div>
          </button>
        </div>

        {/* 2. 正在进行（扁平列表，空闲时折叠为单行安静状态） */}
        <section ref={liveSectionRef} className="flex flex-col gap-2.5" data-testid="overview-pano-live">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-baseline gap-2">
              <h2 className="m-0 text-[15px] leading-5 font-medium text-ink">{t('wb.overview.pano.liveSection')}</h2>
              <span className="text-caption text-ink-3 tabular-nums">{running.length}</span>
            </div>
            {running.length > 0 ? (
              <div className="flex items-center gap-1" role="tablist">
                {(
                  [
                    ['all', t('wb.overview.pano.liveFilterAll')],
                    ['session', t('wb.overview.pano.liveFilterSession')],
                    ['schedule', t('wb.overview.pano.liveFilterSchedule')],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    aria-selected={liveFilter === key}
                    onClick={() => setLiveFilter(key)}
                    className={cn(
                      'rounded-full px-2.5 py-0.5 text-caption transition-colors',
                      liveFilter === key ? 'bg-ink font-medium text-canvas' : 'text-ink-3 hover:bg-hover hover:text-ink',
                    )}
                  >
                    {label}
                  </button>
                ))}
              </div>
            ) : null}
          </div>

          <div className="flex flex-col divide-y divide-line/55 overflow-hidden rounded-2xl bg-field/55 dark:bg-surface/65">
            {filteredRunning.length === 0 ? (
              <div className="flex items-center justify-between gap-3 px-4 py-3 text-body-sm text-ink-3">
                <span>
                  {running.length === 0 ? t('wb.overview.pano.liveEmpty') : t('wb.overview.pano.liveEmptyFiltered')}
                </span>
                {!remoteReadOnly ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="xs"
                    onClick={() => {
                      setActiveModule('sessions');
                      postToHost({ type: 'newSession', payload: {} });
                    }}
                  >
                    <PlusIcon className="size-3" />
                    <span>{t('wb.overview.pano.newSession')}</span>
                  </Button>
                ) : null}
              </div>
            ) : (
              filteredRunning.map((item) => (
                <div
                  key={item.id}
                  className="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-hover/40"
                >
                  <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg bg-canvas/85 dark:bg-page/60">
                    {item.backendId ? (
                      <BackendLogo
                        backend={{ id: item.backendId, name: item.backendName || item.backendId }}
                        size="sm"
                      />
                    ) : (
                      <LoaderGrid variant="Chase" size="sm" dotClassName="bg-orange" />
                    )}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-[13px] font-medium text-ink">{item.title}</span>
                      <LoaderGrid variant="Chase" size="sm" dotClassName="bg-orange" />
                    </div>
                    <div className="truncate text-caption text-ink-3">
                      {[item.backendName, item.projectName, item.step].filter(Boolean).join(' · ')}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {!remoteReadOnly ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label={t('wb.overview.pauseRun')}
                        title={t('wb.overview.pauseRun')}
                        onClick={() => {
                          if (item.kind === 'schedule' && item.ruleId) {
                            postToHost({ type: 'cancelScheduleRun', payload: { id: item.ruleId } });
                          } else {
                            postToHost({
                              type: 'interrupt',
                              payload: {
                                ...(item.backendId ? { backendId: item.backendId } : {}),
                                ...(item.sessionId ? { sessionId: item.sessionId } : {}),
                              },
                            });
                          }
                        }}
                        className="text-ink-3 hover:text-red"
                      >
                        <StopIcon className="size-3.5" />
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => {
                        if (item.kind === 'schedule' && item.ruleId) {
                          setActiveModule('schedules', item.ruleId);
                        } else {
                          openSessionTarget(item.projectPath, item.sessionId, item.backendId);
                        }
                      }}
                      className="gap-1 text-ink-2 hover:text-ink"
                    >
                      <span>{t('wb.overview.openSession')}</span>
                      <ExternalLinkIcon className="size-3" />
                    </Button>
                  </div>
                </div>
              ))
            )}
          </div>
        </section>

        {/* 3. 近期产物与完成（双列，空列自动隐藏） */}
        {recentArtifacts.length > 0 || recentCompletions.length > 0 ? (
          <section className="flex flex-col gap-3" data-testid="overview-pano-deliveries">
            <h2 className="m-0 text-[15px] leading-5 font-medium text-ink">{t('wb.overview.pano.deliveriesTitle')}</h2>
            <div
              className={cn(
                'grid grid-cols-1 gap-4',
                recentArtifacts.length > 0 && recentCompletions.length > 0 && 'lg:grid-cols-2',
              )}
            >
              {recentArtifacts.length > 0 ? (
                <div className="flex flex-col gap-2">
                  <div className="flex items-center justify-between">
                    <span className="text-caption font-medium text-ink-3">{t('wb.overview.pano.recentArtifacts')}</span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => setActiveModule('artifacts')}
                      className="text-ink-3 hover:text-ink"
                    >
                      <span>{t('wb.overview.pano.viewAllArtifacts')}</span>
                      <ChevronRightIcon className="size-3" />
                    </Button>
                  </div>
                  <div className="flex flex-col divide-y divide-line/55 overflow-hidden rounded-2xl bg-field/55 dark:bg-surface/65">
                    {recentArtifacts.map((art) => (
                      <button
                        key={art.id}
                        type="button"
                        onClick={() => setActiveModule('artifacts')}
                        className="flex items-center gap-3 px-4 py-2.5 text-left transition-colors hover:bg-hover/40"
                      >
                        <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg bg-canvas/85 text-ink-2 dark:bg-page/60">
                          <ArtifactKindGlyph kind={art.kind} className="size-3.5" />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[13px] font-medium text-ink">{art.title}</div>
                          <div className="truncate text-caption text-ink-3">
                            {[art.projectName, relativeTime(art.updatedAt, t)].filter(Boolean).join(' · ')}
                          </div>
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}

              {recentCompletions.length > 0 ? (
                <div className="flex flex-col gap-2">
                  <span className="text-caption font-medium text-ink-3">{t('wb.overview.pano.recentCompleted')}</span>
                  <div className="flex flex-col divide-y divide-line/55 overflow-hidden rounded-2xl bg-field/55 dark:bg-surface/65">
                    {recentCompletions.map((item) => (
                      <button
                        key={item.key}
                        type="button"
                        onClick={() => {
                          if (item.ruleId) {
                            setActiveModule('schedules', item.ruleId);
                          } else {
                            openSessionTarget(item.projectPath, item.sessionId, item.backendId);
                          }
                        }}
                        className="flex items-center gap-3 px-4 py-2.5 text-left transition-colors hover:bg-hover/40"
                      >
                        <span
                          className={cn(
                            'size-1.5 shrink-0 rounded-full',
                            item.failed ? 'bg-red' : 'bg-green',
                          )}
                          aria-hidden="true"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[13px] font-medium text-ink">{item.title}</div>
                          {item.summary ? (
                            <div className="truncate text-caption text-ink-3">{item.summary}</div>
                          ) : null}
                        </div>
                        <span className="shrink-0 text-caption text-ink-3 tabular-nums">
                          {relativeTime(item.at, t)}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          </section>
        ) : null}

        {/* 4. 即将触发的定时任务 */}
        {upcoming.length > 0 ? (
          <section className="flex flex-col gap-2.5" data-testid="overview-pano-upcoming">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-baseline gap-2">
                <h2 className="m-0 text-[15px] leading-5 font-medium text-ink">{t('wb.overview.pano.upcomingTitle')}</h2>
                <span className="text-caption text-ink-3 tabular-nums">{upcoming.length}</span>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => setActiveModule('schedules')}
                className="text-ink-3 hover:text-ink"
              >
                <span>{t('wb.overview.pano.viewAllSchedules')}</span>
                <ChevronRightIcon className="size-3" />
              </Button>
            </div>

            <div className="flex flex-col divide-y divide-line/55 overflow-hidden rounded-2xl bg-field/55 dark:bg-surface/65">
              {upcoming.slice(0, 5).map((item) => {
                const targetRuleId = item.ruleId ?? item.id;
                return (
                  <div
                    key={item.id}
                    className="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-hover/40"
                  >
                    <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg bg-canvas/85 text-ink-2 dark:bg-page/60">
                      <ClockIcon className="size-3.5" />
                    </span>
                    <button
                      type="button"
                      onClick={() => setActiveModule('schedules', targetRuleId)}
                      className="min-w-0 flex-1 text-left"
                    >
                      <div className="truncate text-[13px] font-medium text-ink">{item.title}</div>
                      {item.nextRunAt !== undefined ? (
                        <div className="truncate text-caption text-ink-3 tabular-nums">
                          {t('wb.schedules.nextRun', formatRunTimestamp(item.nextRunAt, locale))}
                        </div>
                      ) : null}
                    </button>
                    {!remoteReadOnly && targetRuleId ? (
                      <Button
                        type="button"
                        variant="secondary"
                        size="xs"
                        onClick={() => postToHost({ type: 'runScheduleNow', payload: { id: targetRuleId } })}
                        className="shrink-0 gap-1"
                      >
                        <PlayIcon className="size-3" />
                        <span>{t('wb.schedules.runNow')}</span>
                      </Button>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </section>
        ) : null}
      </div>
    </ScrollArea>
  );
}
