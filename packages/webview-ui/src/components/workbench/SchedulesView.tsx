/**
 * 工作台 · 定时任务模块（参考 Kettu Routines 布局与逻辑）：
 *
 * 1. 列表页（Empty + Populated）：
 *    - 无规则时展示居中空态卡片（7×3 周期点阵图形 +「还没有定时任务」+「+ 新建定时任务」）
 *      与下方「从示例开始」6 个开箱模板 3 列卡片网格（早间整理 / 夜间测试 / 依赖检查 / 更新日志草稿 / 文档链接检查 / 每周回顾），
 *      点击任意示例进入预填的新建页（创建前不会运行）；
 *    - 有规则时按「开启 / 关闭」分组展示卡片列表，行内呈现未读蓝/红点、实时运行九点动画、
 *      一键立即执行 / 停止、复制、更多菜单与启停开关。
 * 2. 详情与新建页（左右两栏）：
 *    - 顶栏：返回列表 + 底层图标 + 行内可编辑名称 + 操作按钮（创建 / 保存 / 立即运行 / 停止 / 复制 / 开关 / 删除）；
 *    - 左栏：macOS 风格无外框浅底分组卡片（任务 / 计划 5 段式 + 接下来三次实时预览 / 权限 3 档 + 联网 / 限制超时）；
 *    - 右栏：运行记录卡片（下次运行提示 + 历史列表 + 展开 Markdown 输出详情 + 标记已读）。
 */
import { useEffect, useMemo, useState } from 'react';
import type { ScheduleRule } from '@harness-deck/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Switch } from '@/components/ui/switch';
import { useT } from '../../i18n.ts';
import {
  formatDurationMs,
  formatRunTimestamp,
  formatScopePill,
  type RoutineExampleTemplate,
} from '../../lib/scheduleFormat.ts';
import { cn } from '../../lib/utils.ts';
import {
  clearInspectScheduleRuleId,
  consumePendingCreateSchedule,
  useView,
} from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import { BackendLogo } from '../BackendLogo.tsx';
import { LoaderGrid } from '../beautifului/LoaderGrid.tsx';
import {
  ArrowLeftIcon,
  BellIcon,
  CheckCheckIcon,
  ClockIcon,
  CopyIcon,
  EyeOffIcon,
  MoreIcon,
  PlayIcon,
  PlusIcon,
  StopIcon,
  TrashIcon,
  ZapIcon,
} from '../icons.tsx';
import { DeleteScheduleDialog } from './schedules/DeleteScheduleDialog.tsx';
import { ExamplesGrid } from './schedules/ExamplesGrid.tsx';
import { ScheduleEditorPage } from './schedules/ScheduleEditorPage.tsx';
import {
  formatNotifyPolicy,
  formatTriggerSummary,
  inferScope,
  mapScopeToPermission,
  normalizeNotifyPolicy,
  normalizeTrigger,
  projectBaseName,
  toMutableFrequency,
  toMutableTrigger,
  type RoutineDraft,
} from './schedules/scheduleHelpers.ts';
import { WeekDotMatrix } from './schedules/WeekDotMatrix.tsx';

type EditorMode =
  | { readonly kind: 'list' }
  | { readonly kind: 'create'; readonly draft: RoutineDraft }
  | { readonly kind: 'detail'; readonly ruleId: string };

export function SchedulesView() {
  const t = useT();
  const locale = useView((s) => s.locale);
  const rules = useView((s) => s.workbench.schedules);
  const backends = useView((s) => s.backends);
  const projects = useView((s) => s.projects);
  const inspectScheduleRuleId = useView((s) => s.inspectScheduleRuleId);
  const pendingCreateSchedule = useView((s) => s.pendingCreateSchedule);
  const clientSurface = useView((s) => s.clientSurface);
  const clientScope = useView((s) => s.clientScope);
  const remoteReadOnly = clientSurface === 'mobile-web' && clientScope === 'read-only';

  const defaultBackendId = backends.active || backends.items[0]?.id || 'dsh';
  const defaultProjectPath = projects.currentPath || projects.recent[0]?.path || '';

  const [mode, setMode] = useState<EditorMode>(() =>
    inspectScheduleRuleId ? { kind: 'detail', ruleId: inspectScheduleRuleId } : { kind: 'list' },
  );
  const [deleteTarget, setDeleteTarget] = useState<ScheduleRule | undefined>(undefined);
  const [nowTick, setNowTick] = useState(() => Date.now());

  const hasRunning = rules.some((r) => r.lastStatus === 'running');
  useEffect(() => {
    if (!hasRunning) return;
    const timer = setInterval(() => setNowTick(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [hasRunning]);

  const makeBlankDraft = (template?: RoutineExampleTemplate): RoutineDraft => ({
    name: template ? template.name[locale] : '',
    prompt: template ? template.prompt[locale] : '',
    frequency: template ? template.frequency : { kind: 'daily', time: '09:00' },
    backendId: defaultBackendId,
    projectPath: defaultProjectPath,
    scope: template ? template.scope : { level: 'read', web: false },
    timeLimitMinutes: 60,
    enabled: true,
    trigger: { kind: 'schedule' },
    notifyPolicy: 'always',
  });

  useEffect(() => {
    if (inspectScheduleRuleId) {
      setMode({ kind: 'detail', ruleId: inspectScheduleRuleId });
      clearInspectScheduleRuleId();
    }
  }, [inspectScheduleRuleId]);

  useEffect(() => {
    if (pendingCreateSchedule) {
      setMode({ kind: 'create', draft: makeBlankDraft() });
      consumePendingCreateSchedule();
    }
  }, [pendingCreateSchedule]);

  const onRules = useMemo(() => rules.filter((r) => r.enabled), [rules]);
  const offRules = useMemo(() => rules.filter((r) => !r.enabled), [rules]);
  const totalUnseen = useMemo(
    () => rules.reduce((sum, r) => sum + r.runs.filter((run) => run.unread).length, 0),
    [rules],
  );

  const backendNameOf = (id: string) => backends.items.find((b) => b.id === id)?.name ?? id;

  const projectOptions = useMemo(() => {
    const map = new Map<string, string>();
    if (projects.currentPath) {
      map.set(projects.currentPath, projectBaseName(projects.currentPath));
    }
    for (const item of projects.recent) {
      if (!map.has(item.path)) {
        map.set(item.path, item.name || projectBaseName(item.path));
      }
    }
    for (const rule of rules) {
      if (rule.projectPath && !map.has(rule.projectPath)) {
        map.set(rule.projectPath, projectBaseName(rule.projectPath));
      }
    }
    return [...map.entries()].map(([path, name]) => ({ path, name }));
  }, [projects, rules]);

  const duplicateRule = (rule: ScheduleRule) => {
    if (remoteReadOnly) return;
    setMode({
      kind: 'create',
      draft: {
        name: `${rule.name} (${t('wb.schedules.duplicate')})`,
        prompt: rule.prompt,
        frequency: rule.frequency,
        backendId: rule.backendId,
        projectPath: rule.projectPath || defaultProjectPath,
        scope: inferScope(rule),
        timeLimitMinutes: rule.timeLimitMinutes ?? 60,
        enabled: true,
        trigger: normalizeTrigger(rule.trigger),
        notifyPolicy: normalizeNotifyPolicy(rule.notifyPolicy),
      },
    });
  };

  if (mode.kind === 'create') {
    return (
      <ScheduleEditorPage
        mode="create"
        initialDraft={mode.draft}
        backends={backends.items}
        projectOptions={projectOptions}
        remoteReadOnly={remoteReadOnly}
        onBack={() => setMode({ kind: 'list' })}
        onSaved={(draft) => {
          postToHost({
            type: 'upsertSchedule',
            payload: {
              name: draft.name.trim(),
              prompt: draft.prompt.trim(),
              frequency: toMutableFrequency(draft.frequency),
              backendId: draft.backendId,
              ...(draft.projectPath ? { projectPath: draft.projectPath } : {}),
              enabled: draft.enabled,
              trigger: toMutableTrigger(draft.trigger),
              notifyPolicy: draft.notifyPolicy,
              ...(draft.webhookSecret?.trim() ? { webhookSecret: draft.webhookSecret.trim() } : {}),
              scope: draft.scope,
              permissionPreset: mapScopeToPermission(draft.scope),
              timeLimitMinutes: draft.timeLimitMinutes,
            },
          });
          setMode({ kind: 'list' });
        }}
      />
    );
  }

  if (mode.kind === 'detail') {
    const activeRule = rules.find((r) => r.id === mode.ruleId);
    if (!activeRule) {
      return (
        <div
          className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center"
          data-testid="schedules-view"
        >
          <p className="text-body-sm text-ink-3">{t('wb.schedules.emptyTitle')}</p>
          <Button type="button" variant="outline" size="sm" onClick={() => setMode({ kind: 'list' })}>
            <ArrowLeftIcon className="size-3.5" />
            {t('wb.schedules.backToList')}
          </Button>
        </div>
      );
    }
    return (
      <>
        <ScheduleEditorPage
          key={activeRule.id}
          mode="edit"
          rule={activeRule}
          initialDraft={{
            name: activeRule.name,
            prompt: activeRule.prompt,
            frequency: activeRule.frequency,
            backendId: activeRule.backendId,
            projectPath: activeRule.projectPath,
            scope: inferScope(activeRule),
            timeLimitMinutes: activeRule.timeLimitMinutes ?? 60,
            enabled: activeRule.enabled,
            trigger: normalizeTrigger(activeRule.trigger),
            notifyPolicy: normalizeNotifyPolicy(activeRule.notifyPolicy),
          }}
          backends={backends.items}
          projectOptions={projectOptions}
          remoteReadOnly={remoteReadOnly}
          nowTick={nowTick}
          onBack={() => setMode({ kind: 'list' })}
          onDuplicate={() => duplicateRule(activeRule)}
          onRequestDelete={() => setDeleteTarget(activeRule)}
          onSaved={(draft) => {
            postToHost({
              type: 'upsertSchedule',
              payload: {
                id: activeRule.id,
                name: draft.name.trim(),
                prompt: draft.prompt.trim(),
                frequency: toMutableFrequency(draft.frequency),
                backendId: draft.backendId,
                ...(draft.projectPath ? { projectPath: draft.projectPath } : {}),
                enabled: draft.enabled,
                trigger: toMutableTrigger(draft.trigger),
                notifyPolicy: draft.notifyPolicy,
                ...(draft.webhookSecret?.trim() ? { webhookSecret: draft.webhookSecret.trim() } : {}),
                scope: draft.scope,
                permissionPreset: mapScopeToPermission(draft.scope),
                timeLimitMinutes: draft.timeLimitMinutes,
              },
            });
          }}
        />
        <DeleteScheduleDialog
          target={deleteTarget}
          onClose={() => setDeleteTarget(undefined)}
          onConfirm={(rule) => {
            postToHost({ type: 'deleteSchedule', payload: { id: rule.id } });
            setDeleteTarget(undefined);
            setMode({ kind: 'list' });
          }}
        />
      </>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-canvas" data-testid="schedules-view">
      <ScrollArea className="min-h-0 flex-1">
        <div className="mx-auto flex w-full max-w-[960px] flex-col gap-8 px-6 py-8">
          {/* 顶部页面标题栏 */}
          <header className="flex flex-wrap items-start justify-between gap-4">
            <div className="min-w-0">
              <h1 className="text-[26px] leading-tight font-semibold tracking-tight text-ink">
                {t('wb.schedules.title')}
              </h1>
              <p className="mt-1.5 text-body text-ink-2">{t('wb.schedules.kettuSubtitle')}</p>
            </div>

            {rules.length > 0 ? (
              <div className="flex shrink-0 items-center gap-2">
                {totalUnseen > 0 ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid="schedules-mark-all-read"
                    onClick={() => postToHost({ type: 'markScheduleRunRead', payload: {} })}
                  >
                    <CheckCheckIcon className="size-3.5" />
                    {t('wb.schedules.markAllRead')}
                  </Button>
                ) : null}
                {!remoteReadOnly ? (
                  <Button
                    type="button"
                    size="sm"
                    data-testid="schedules-new-btn"
                    className="bg-brand text-brand-foreground hover:opacity-90"
                    onClick={() => setMode({ kind: 'create', draft: makeBlankDraft() })}
                  >
                    <PlusIcon className="size-3.5" />
                    {t('wb.schedules.new')}
                  </Button>
                ) : null}
              </div>
            ) : null}
          </header>

          {rules.length === 0 ? (
            /* Kettu 空态卡片 + 6 个开箱示例模板网格 */
            <>
              <section
                data-testid="schedules-empty-state"
                className="flex flex-col items-center justify-center rounded-2xl border border-line/70 bg-surface/85 px-6 py-11 text-center"
              >
                <WeekDotMatrix />
                <h2 className="mt-5 text-[15px] font-semibold text-ink">{t('wb.schedules.emptyTitle')}</h2>
                <p className="mt-1.5 max-w-[360px] text-body-sm leading-relaxed text-ink-2">
                  {t('wb.schedules.emptyDesc')}
                </p>
                {!remoteReadOnly ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid="schedules-empty-new-btn"
                    onClick={() => setMode({ kind: 'create', draft: makeBlankDraft() })}
                    className="mt-5 bg-accent-tint text-accent-ink hover:bg-accent-tint/80 hover:text-accent-ink"
                  >
                    <PlusIcon className="size-3.5" />
                    {t('wb.schedules.new')}
                  </Button>
                ) : null}
              </section>

              <ExamplesGrid
                locale={locale}
                disabled={remoteReadOnly}
                onSelect={(tpl) => setMode({ kind: 'create', draft: makeBlankDraft(tpl) })}
              />
            </>
          ) : (
            /* Kettu 已创建定时任务列表：开启 / 关闭 两组 + 底部示例入口 */
            <div className="flex flex-col gap-7">
              {onRules.length > 0 ? (
                <section className="flex flex-col gap-2.5" data-testid="schedules-group-on">
                  <div className="flex items-center gap-2 px-1">
                    <h2 className="text-[13px] font-semibold tracking-tight text-ink">
                      {t('wb.schedules.groupOn')}
                    </h2>
                    <span className="text-caption text-ink-3 tabular-nums">{onRules.length}</span>
                  </div>
                  <div className="flex flex-col divide-y divide-line/55 overflow-hidden rounded-2xl bg-field/55 dark:bg-surface/65">
                    {onRules.map((rule) => (
                      <AutomationListRow
                        key={rule.id}
                        rule={rule}
                        backendName={backendNameOf(rule.backendId)}
                        locale={locale}
                        nowTick={nowTick}
                        remoteReadOnly={remoteReadOnly}
                        onOpen={() => setMode({ kind: 'detail', ruleId: rule.id })}
                        onDuplicate={() => duplicateRule(rule)}
                        onRequestDelete={() => setDeleteTarget(rule)}
                      />
                    ))}
                  </div>
                </section>
              ) : null}

              {offRules.length > 0 ? (
                <section className="flex flex-col gap-2.5" data-testid="schedules-group-off">
                  <div className="flex items-center gap-2 px-1">
                    <h2 className="text-[13px] font-semibold tracking-tight text-ink-2">
                      {t('wb.schedules.groupOff')}
                    </h2>
                    <span className="text-caption text-ink-3 tabular-nums">{offRules.length}</span>
                  </div>
                  <div className="flex flex-col divide-y divide-line/55 overflow-hidden rounded-2xl bg-field/55 dark:bg-surface/65">
                    {offRules.map((rule) => (
                      <AutomationListRow
                        key={rule.id}
                        rule={rule}
                        backendName={backendNameOf(rule.backendId)}
                        locale={locale}
                        nowTick={nowTick}
                        dimmed
                        remoteReadOnly={remoteReadOnly}
                        onOpen={() => setMode({ kind: 'detail', ruleId: rule.id })}
                        onDuplicate={() => duplicateRule(rule)}
                        onRequestDelete={() => setDeleteTarget(rule)}
                      />
                    ))}
                  </div>
                </section>
              ) : null}

              <ExamplesGrid
                locale={locale}
                disabled={remoteReadOnly}
                onSelect={(tpl) => setMode({ kind: 'create', draft: makeBlankDraft(tpl) })}
              />

              <p className="px-1 text-caption text-ink-3">{t('wb.schedules.footnote')}</p>
            </div>
          )}
        </div>
      </ScrollArea>

      <DeleteScheduleDialog
        target={deleteTarget}
        onClose={() => setDeleteTarget(undefined)}
        onConfirm={(rule) => {
          postToHost({ type: 'deleteSchedule', payload: { id: rule.id } });
          setDeleteTarget(undefined);
        }}
      />
    </div>
  );
}

function AutomationListRow({
  rule,
  backendName,
  locale,
  nowTick,
  dimmed = false,
  remoteReadOnly,
  onOpen,
  onDuplicate,
  onRequestDelete,
}: {
  readonly rule: ScheduleRule;
  readonly backendName: string;
  readonly locale: 'zh' | 'en';
  readonly nowTick: number;
  readonly dimmed?: boolean;
  readonly remoteReadOnly: boolean;
  readonly onOpen: () => void;
  readonly onDuplicate: () => void;
  readonly onRequestDelete: () => void;
}) {
  const t = useT();
  const isEvent = rule.trigger?.kind === 'event';
  const running = rule.lastStatus === 'running';
  const activeRun = running ? rule.runs.find((r) => r.status === 'running') : undefined;
  const elapsedSec = activeRun ? Math.max(1, Math.round((nowTick - activeRun.startedAt) / 1000)) : undefined;
  const unseenRuns = rule.runs.filter((r) => r.unread);
  const failedUnseen = unseenRuns.filter((r) => r.status === 'failed');
  const firstPromptLine = rule.prompt.split('\n')[0]?.trim() || projectBaseName(rule.projectPath);
  const scopePill = formatScopePill(rule.scope, rule.permissionPreset, locale);
  const triggerSummary = formatTriggerSummary(rule, t, locale);
  const notifyPolicy = normalizeNotifyPolicy(rule.notifyPolicy);

  const rowNode = (
    <div
      data-testid={`schedule-row-${rule.id}`}
      className={cn(
        'group/row flex items-start justify-between gap-4 px-4 py-3.5 transition-colors hover:bg-hover/65',
        dimmed && 'opacity-65 hover:opacity-95',
      )}
    >
      <button
        type="button"
        onClick={onOpen}
        className="flex min-w-0 flex-1 flex-col gap-1.5 text-left"
      >
        <div className="flex flex-wrap items-center gap-2">
          {failedUnseen.length > 0 ? (
            <span className="size-2 shrink-0 rounded-full bg-err" aria-label={t('wb.schedules.statusFailed')} />
          ) : unseenRuns.length > 0 ? (
            <span className="session-status-dot-unread shrink-0" aria-label={t('wb.sessions.statusUnread')} />
          ) : null}

          <span className="truncate text-[14px] font-medium text-ink">{rule.name}</span>

          <Badge
            variant="secondary"
            data-testid={`schedule-trigger-badge-${rule.id}`}
            className={cn(
              'px-1.5 py-0 text-micro font-medium',
              isEvent ? 'bg-accent-tint text-accent-ink' : 'bg-canvas text-ink-3',
            )}
          >
            {isEvent ? <ZapIcon className="size-2.5 shrink-0" /> : <ClockIcon className="size-2.5 shrink-0" />}
            {isEvent ? t('wb.schedules.badgeEvent') : t('wb.schedules.badgeSchedule')}
          </Badge>

          {notifyPolicy !== 'always' ? (
            <Badge
              variant="outline"
              data-testid={`schedule-notify-badge-${rule.id}`}
              className="border-line/70 px-1.5 py-0 text-micro font-normal text-ink-3"
            >
              {notifyPolicy === 'silent' ? (
                <EyeOffIcon className="size-2.5 shrink-0" />
              ) : (
                <BellIcon className="size-2.5 shrink-0" />
              )}
              {formatNotifyPolicy(notifyPolicy, t)}
            </Badge>
          ) : null}

          {running ? (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-orange-tint px-2 py-0.5 text-caption font-medium text-orange tabular-nums">
              <LoaderGrid variant="Chase" size="sm" dotClassName="bg-orange" />
              <span>
                {t('wb.schedules.statusRunning')}
                {elapsedSec !== undefined ? ` · ${formatDurationMs(elapsedSec * 1000, locale)}` : ''}
              </span>
            </span>
          ) : failedUnseen.length > 0 ? (
            <span className="inline-flex items-center rounded-full bg-err-tint px-2 py-0.5 text-caption font-medium text-err tabular-nums">
              {t('wb.schedules.failedCount', failedUnseen.length)}
            </span>
          ) : unseenRuns.length > 0 ? (
            <span className="inline-flex items-center rounded-full bg-accent-tint px-2 py-0.5 text-caption font-medium text-accent-ink tabular-nums">
              {t('wb.schedules.unseenCount', unseenRuns.length)}
            </span>
          ) : null}
        </div>

        <p className="truncate text-body-sm text-ink-2">{firstPromptLine}</p>

        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-caption text-ink-3">
          <span className="inline-flex items-center gap-1">
            {isEvent ? <ZapIcon className="size-3 shrink-0" /> : <ClockIcon className="size-3 shrink-0" />}
            <span>{triggerSummary}</span>
          </span>
          <span>·</span>
          <span className="inline-flex items-center gap-1">
            <BackendLogo backend={{ id: rule.backendId, name: backendName }} size="sm" />
            <span>{backendName}</span>
          </span>
          {rule.projectPath ? (
            <>
              <span>·</span>
              <span className="truncate">{projectBaseName(rule.projectPath)}</span>
            </>
          ) : null}
          <span>·</span>
          <span>{scopePill}</span>
          {!isEvent && rule.enabled && rule.nextRunAt ? (
            <>
              <span>·</span>
              <span className="tabular-nums">
                {t('wb.schedules.nextRun', formatRunTimestamp(rule.nextRunAt, locale, nowTick))}
              </span>
            </>
          ) : null}
        </div>
      </button>

      <div className="flex shrink-0 items-center gap-1.5 pt-0.5">
        {unseenRuns.length > 0 ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid={`schedule-mark-read-${rule.id}`}
            onClick={() => postToHost({ type: 'markScheduleRunRead', payload: { ruleId: rule.id } })}
          >
            {t('wb.schedules.markRead')}
          </Button>
        ) : null}

        {!remoteReadOnly ? (
          running ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-testid={`schedule-stop-${rule.id}`}
              className="text-err hover:text-err"
              onClick={() => postToHost({ type: 'cancelScheduleRun', payload: { id: rule.id } })}
            >
              <StopIcon className="size-2.5" />
              {t('wb.schedules.stopRun')}
            </Button>
          ) : (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid={`schedule-run-${rule.id}`}
              onClick={() => postToHost({ type: 'runScheduleNow', payload: { id: rule.id } })}
            >
              <PlayIcon className="size-3" />
              {t('wb.schedules.runNow')}
            </Button>
          )
        ) : null}

        {!remoteReadOnly ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t('wb.schedules.edit')}
                data-testid={`schedule-more-${rule.id}`}
              >
                <MoreIcon className="size-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-40">
              <DropdownMenuItem onSelect={onOpen}>{t('wb.schedules.edit')}</DropdownMenuItem>
              <DropdownMenuItem onSelect={onDuplicate}>
                <CopyIcon className="size-3.5" />
                {t('wb.schedules.duplicate')}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" onSelect={onRequestDelete}>
                <TrashIcon className="size-3.5" />
                {t('common.delete')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}

        <Switch
          disabled={remoteReadOnly}
          checked={rule.enabled}
          data-testid={`schedule-toggle-${rule.id}`}
          aria-label={rule.name}
          onCheckedChange={(checked) =>
            postToHost({ type: 'toggleSchedule', payload: { id: rule.id, enabled: checked } })
          }
        />
      </div>
    </div>
  );

  if (remoteReadOnly) return rowNode;

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{rowNode}</ContextMenuTrigger>
      <ContextMenuContent className="w-44">
        <ContextMenuItem onSelect={onOpen}>{t('wb.schedules.edit')}</ContextMenuItem>
        {!running ? (
          <ContextMenuItem onSelect={() => postToHost({ type: 'runScheduleNow', payload: { id: rule.id } })}>
            <PlayIcon className="size-3.5" />
            {t('wb.schedules.runNow')}
          </ContextMenuItem>
        ) : (
          <ContextMenuItem onSelect={() => postToHost({ type: 'cancelScheduleRun', payload: { id: rule.id } })}>
            <StopIcon className="size-3.5" />
            {t('wb.schedules.stopRun')}
          </ContextMenuItem>
        )}
        <ContextMenuItem onSelect={onDuplicate}>
          <CopyIcon className="size-3.5" />
          {t('wb.schedules.duplicate')}
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem variant="destructive" onSelect={onRequestDelete}>
          <TrashIcon className="size-3.5" />
          {t('common.delete')}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}
