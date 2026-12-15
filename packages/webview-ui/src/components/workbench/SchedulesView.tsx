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
import type { ScheduleFrequency, ScheduleRule, ScheduleRunRecord, ScheduleScope } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { useT, type MessageKey } from '../../i18n.ts';
import {
  formatDurationMs,
  formatRunTimestamp,
  formatScheduleWords,
  formatScopePill,
  INTERVAL_MINUTE_OPTIONS,
  isValidCronExpression,
  previewNextRuns,
  ROUTINE_EXAMPLE_TEMPLATES,
  TIME_LIMIT_MINUTE_OPTIONS,
  type RoutineExampleTemplate,
} from '../../lib/scheduleFormat.ts';
import { relativeTime } from '../../lib/time.ts';
import { cn } from '../../lib/utils.ts';
import {
  clearInspectScheduleRuleId,
  consumePendingCreateSchedule,
  useView,
} from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import { BackendLogo } from '../BackendLogo.tsx';
import { LoaderGrid } from '../beautifului/LoaderGrid.tsx';
import { Markdown } from '../Markdown.tsx';
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CalendarIcon,
  CheckCheckIcon,
  CheckCircleIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleXIcon,
  ClockIcon,
  CopyIcon,
  MoreIcon,
  PlayIcon,
  PlusIcon,
  StopIcon,
  TrashIcon,
} from '../icons.tsx';

type EditorMode =
  | { readonly kind: 'list' }
  | { readonly kind: 'create'; readonly draft: RoutineDraft }
  | { readonly kind: 'detail'; readonly ruleId: string };

interface RoutineDraft {
  readonly name: string;
  readonly prompt: string;
  readonly frequency: ScheduleFrequency;
  readonly backendId: string;
  readonly projectPath: string;
  readonly scope: ScheduleScope;
  readonly timeLimitMinutes: number;
  readonly enabled: boolean;
}

function projectBaseName(p: string): string {
  const clean = p.replace(/\\/gu, '/').replace(/\/+$/u, '');
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

function inferScope(rule: ScheduleRule): ScheduleScope {
  if (rule.scope) return rule.scope;
  if (rule.permissionPreset === 'read-only') return { level: 'read', web: false };
  if (rule.permissionPreset === 'workspace-write') return { level: 'edit', web: false };
  return { level: 'commands', web: false };
}

function mapScopeToPermission(scope: ScheduleScope): 'read-only' | 'workspace-write' | 'danger-full-access' {
  if (scope.level === 'read') return 'read-only';
  if (scope.level === 'edit') return 'workspace-write';
  return 'danger-full-access';
}

function toMutableFrequency(freq: ScheduleFrequency) {
  return freq.kind === 'weekly'
    ? { kind: 'weekly' as const, days: [...freq.days], time: freq.time }
    : freq;
}

function defaultOnceDateParts(runAt?: number): { readonly date: string; readonly time: string } {
  const d = new Date(runAt && runAt > Date.now() ? runAt : Date.now() + 60 * 60_000);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return { date: `${yyyy}-${mm}-${dd}`, time: `${hh}:${mi}` };
}

function parseOnceDateParts(date: string, time: string): number {
  const parsed = Date.parse(`${date}T${time}:00`);
  return Number.isFinite(parsed) ? parsed : Date.now() + 60 * 60_000;
}

/** 7×3 周期点阵装饰图（参考 Kettu WeekDots：工作日晨间 + 周五傍晚亮起，纯 CSS 圆点零内联 SVG）。 */
function WeekDotMatrix() {
  return (
    <div
      aria-hidden="true"
      data-testid="schedules-week-dots"
      className="grid grid-cols-7 gap-2.5"
    >
      {[0, 1, 2].map((row) =>
        [0, 1, 2, 3, 4, 5, 6].map((col) => {
          const lit = (row === 0 && col < 5) || (row === 2 && col === 4);
          return (
            <span
              key={`${row}-${col}`}
              className={cn(
                'size-2 rounded-full transition-colors',
                lit ? 'bg-ink' : 'bg-ink/15',
              )}
            />
          );
        }),
      )}
    </div>
  );
}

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
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center" data-testid="schedules-view">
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
                      <ScheduleListRow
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
                      <ScheduleListRow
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

function ExamplesGrid({
  locale,
  disabled,
  onSelect,
}: {
  readonly locale: 'zh' | 'en';
  readonly disabled: boolean;
  readonly onSelect: (template: RoutineExampleTemplate) => void;
}) {
  const t = useT();
  return (
    <section className="flex flex-col gap-3" data-testid="schedules-examples">
      <div className="flex flex-col gap-0.5 px-0.5">
        <h2 className="text-caption font-medium text-ink-3">{t('wb.schedules.examplesTitle')}</h2>
        <p className="text-body-sm text-ink-3">{t('wb.schedules.examplesHint')}</p>
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {ROUTINE_EXAMPLE_TEMPLATES.map((tpl) => (
          <button
            key={tpl.id}
            type="button"
            disabled={disabled}
            data-testid={`schedule-example-${tpl.id}`}
            onClick={() => onSelect(tpl)}
            className="group flex flex-col justify-between gap-4 rounded-2xl border border-line/75 bg-surface/90 p-4 text-left transition-colors hover:border-line-strong hover:bg-surface disabled:pointer-events-none disabled:opacity-50"
          >
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="truncate text-[14px] font-medium text-ink">{tpl.name[locale]}</span>
                <span className="inline-flex shrink-0 items-center gap-0.5 text-caption font-medium text-accent-ink opacity-0 transition-opacity group-hover:opacity-100">
                  {t('wb.schedules.useExample')}
                  <ArrowRightIcon className="size-3" />
                </span>
              </div>
              <p className="line-clamp-2 text-body-sm leading-relaxed text-ink-2">{tpl.prompt[locale]}</p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="inline-flex items-center gap-1 rounded-full bg-field px-2.5 py-0.5 text-caption text-ink-2">
                <CalendarIcon className="size-3 shrink-0 text-ink-3" />
                <span>{formatScheduleWords(tpl.frequency, locale)}</span>
              </span>
              <span className="inline-flex items-center rounded-full bg-field px-2.5 py-0.5 text-caption text-ink-2">
                {formatScopePill(tpl.scope, undefined, locale)}
              </span>
            </div>
          </button>
        ))}
      </div>
    </section>
  );
}

function ScheduleListRow({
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
  const running = rule.lastStatus === 'running';
  const activeRun = running ? rule.runs.find((r) => r.status === 'running') : undefined;
  const elapsedSec = activeRun ? Math.max(1, Math.round((nowTick - activeRun.startedAt) / 1000)) : undefined;
  const unseenRuns = rule.runs.filter((r) => r.unread);
  const failedUnseen = unseenRuns.filter((r) => r.status === 'failed');
  const firstPromptLine = rule.prompt.split('\n')[0]?.trim() || projectBaseName(rule.projectPath);
  const scopePill = formatScopePill(rule.scope, rule.permissionPreset, locale);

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
            <CalendarIcon className="size-3 shrink-0" />
            <span>{formatScheduleWords(rule.frequency, locale)}</span>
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
          {rule.enabled && rule.nextRunAt ? (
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
            <StopIcon className="size-3" />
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

function ScheduleEditorPage({
  mode,
  rule,
  initialDraft,
  backends,
  projectOptions,
  remoteReadOnly,
  nowTick = Date.now(),
  onBack,
  onDuplicate,
  onRequestDelete,
  onSaved,
}: {
  readonly mode: 'create' | 'edit';
  readonly rule?: ScheduleRule;
  readonly initialDraft: RoutineDraft;
  readonly backends: readonly { readonly id: string; readonly name: string }[];
  readonly projectOptions: readonly { readonly path: string; readonly name: string }[];
  readonly remoteReadOnly: boolean;
  readonly nowTick?: number;
  readonly onBack: () => void;
  readonly onDuplicate?: () => void;
  readonly onRequestDelete?: () => void;
  readonly onSaved: (draft: RoutineDraft) => void;
}) {
  const t = useT();
  const locale = useView((s) => s.locale);
  const [draft, setDraft] = useState<RoutineDraft>(initialDraft);
  const [expandedRunId, setExpandedRunId] = useState<string | undefined>(undefined);
  const [onceParts, setOnceParts] = useState(() =>
    defaultOnceDateParts(initialDraft.frequency.kind === 'once' ? initialDraft.frequency.runAt : undefined),
  );

  const running = rule?.lastStatus === 'running';
  const cronValid = draft.frequency.kind !== 'cron' || isValidCronExpression(draft.frequency.expression);
  const nextThreeRuns = useMemo(
    () => (cronValid ? previewNextRuns(draft.frequency, Date.now(), 3) : []),
    [draft.frequency, cronValid],
  );

  const validationError = !draft.name.trim()
    ? t('wb.schedules.missingName')
    : !draft.prompt.trim()
      ? t('wb.schedules.missingPrompt')
      : !cronValid
        ? t('wb.schedules.cronInvalid')
        : undefined;

  const isDirty = useMemo(() => {
    if (mode === 'create') return true;
    return JSON.stringify(draft) !== JSON.stringify(initialDraft);
  }, [mode, draft, initialDraft]);

  const backendName = backends.find((b) => b.id === draft.backendId)?.name ?? draft.backendId;

  const switchFreqKind = (kind: ScheduleFrequency['kind']) => {
    if (kind === draft.frequency.kind) return;
    if (kind === 'daily') {
      setDraft((prev) => ({ ...prev, frequency: { kind: 'daily', time: '09:00' } }));
    } else if (kind === 'weekly') {
      setDraft((prev) => ({ ...prev, frequency: { kind: 'weekly', days: [1, 2, 3, 4, 5], time: '09:00' } }));
    } else if (kind === 'interval') {
      setDraft((prev) => ({ ...prev, frequency: { kind: 'interval', minutes: 60 } }));
    } else if (kind === 'once') {
      const parts = defaultOnceDateParts();
      setOnceParts(parts);
      setDraft((prev) => ({ ...prev, frequency: { kind: 'once', runAt: parseOnceDateParts(parts.date, parts.time) } }));
    } else {
      setDraft((prev) => ({ ...prev, frequency: { kind: 'cron', expression: '0 9 * * 1-5' } }));
    }
  };

  const toggleWeekday = (day: number) => {
    if (draft.frequency.kind !== 'weekly') return;
    const current = draft.frequency.days;
    const exists = current.includes(day);
    if (exists && current.length <= 1) return;
    const nextDays = exists ? current.filter((d) => d !== day) : [...current, day].sort((a, b) => a - b);
    setDraft((prev) => ({
      ...prev,
      frequency: { kind: 'weekly', days: nextDays, time: prev.frequency.kind === 'weekly' ? prev.frequency.time : '09:00' },
    }));
  };

  const weekdayKeys: readonly { readonly day: number; readonly key: MessageKey }[] = [
    { day: 1, key: 'wb.schedules.day1' },
    { day: 2, key: 'wb.schedules.day2' },
    { day: 3, key: 'wb.schedules.day3' },
    { day: 4, key: 'wb.schedules.day4' },
    { day: 5, key: 'wb.schedules.day5' },
    { day: 6, key: 'wb.schedules.day6' },
    { day: 7, key: 'wb.schedules.day7' },
  ];

  const freqTabs: readonly { readonly kind: ScheduleFrequency['kind']; readonly label: string }[] = [
    { kind: 'once', label: t('wb.schedules.freqOnce') },
    { kind: 'interval', label: t('wb.schedules.freqEvery') },
    { kind: 'daily', label: t('wb.schedules.freqDaily') },
    { kind: 'weekly', label: t('wb.schedules.freqWeekly') },
    { kind: 'cron', label: t('wb.schedules.freqCron') },
  ];

  const scopeLevels: readonly {
    readonly level: ScheduleScope['level'];
    readonly title: string;
    readonly desc: string;
  }[] = [
    { level: 'read', title: t('wb.schedules.scopeRead'), desc: t('wb.schedules.scopeReadDesc') },
    { level: 'edit', title: t('wb.schedules.scopeEdit'), desc: t('wb.schedules.scopeEditDesc') },
    { level: 'commands', title: t('wb.schedules.scopeCommands'), desc: t('wb.schedules.scopeCommandsDesc') },
  ];

  const unseenInRule = rule ? rule.runs.filter((r) => r.unread).length : 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-canvas" data-testid="schedules-editor">
      {/* 顶部粘性操作栏 */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-line/70 bg-canvas/90 px-5 py-2.5 backdrop-blur-sm">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="schedule-editor-back"
            onClick={onBack}
            className="shrink-0 text-ink-2 hover:text-ink"
          >
            <ArrowLeftIcon className="size-3.5" />
            <span>{t('wb.schedules.backToList')}</span>
          </Button>
          <span className="h-4 w-px shrink-0 bg-line" />
          <BackendLogo backend={{ id: draft.backendId, name: backendName }} size="sm" />
          <Input
            size="sm"
            disabled={remoteReadOnly}
            value={draft.name}
            data-testid="schedule-name-input"
            placeholder={t('wb.schedules.fieldNamePlaceholder')}
            aria-label={t('wb.schedules.fieldName')}
            onChange={(e) => setDraft((prev) => ({ ...prev, name: e.target.value }))}
            className="max-w-72 border-transparent bg-transparent font-medium text-ink shadow-none hover:border-line/70 focus-visible:border-line focus-visible:bg-surface"
          />
          {running ? (
            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-orange-tint px-2 py-0.5 text-caption font-medium text-orange">
              <LoaderGrid variant="Chase" size="sm" dotClassName="bg-orange" />
              {t('wb.schedules.statusRunning')}
            </span>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {mode === 'create' ? (
            <>
              <Button type="button" variant="ghost" size="sm" onClick={onBack}>
                {t('common.cancel')}
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={Boolean(validationError) || remoteReadOnly}
                title={validationError}
                data-testid="schedule-save-btn"
                className="bg-brand text-brand-foreground hover:opacity-90"
                onClick={() => onSaved(draft)}
              >
                {t('wb.schedules.createAction')}
              </Button>
            </>
          ) : rule ? (
            <>
              {!remoteReadOnly ? (
                running ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="schedule-editor-stop"
                    className="text-err hover:text-err"
                    onClick={() => postToHost({ type: 'cancelScheduleRun', payload: { id: rule.id } })}
                  >
                    <StopIcon className="size-3" />
                    {t('wb.schedules.stopRun')}
                  </Button>
                ) : (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="schedule-editor-run-now"
                    onClick={() => postToHost({ type: 'runScheduleNow', payload: { id: rule.id } })}
                  >
                    <PlayIcon className="size-3" />
                    {t('wb.schedules.runNow')}
                  </Button>
                )
              ) : null}

              {isDirty && !remoteReadOnly ? (
                <Button
                  type="button"
                  size="sm"
                  disabled={Boolean(validationError)}
                  title={validationError}
                  data-testid="schedule-save-btn"
                  className="bg-brand text-brand-foreground hover:opacity-90"
                  onClick={() => onSaved(draft)}
                >
                  {t('wb.schedules.saveAction')}
                </Button>
              ) : null}

              <Switch
                disabled={remoteReadOnly}
                checked={rule.enabled}
                data-testid="schedule-editor-toggle"
                aria-label={rule.name}
                onCheckedChange={(checked) => {
                  setDraft((prev) => ({ ...prev, enabled: checked }));
                  postToHost({ type: 'toggleSchedule', payload: { id: rule.id, enabled: checked } });
                }}
              />

              {!remoteReadOnly ? (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button type="button" variant="ghost" size="icon-sm" aria-label={t('wb.schedules.edit')}>
                      <MoreIcon className="size-4" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-40">
                    {onDuplicate ? (
                      <DropdownMenuItem onSelect={onDuplicate}>
                        <CopyIcon className="size-3.5" />
                        {t('wb.schedules.duplicate')}
                      </DropdownMenuItem>
                    ) : null}
                    <DropdownMenuSeparator />
                    {onRequestDelete ? (
                      <DropdownMenuItem variant="destructive" onSelect={onRequestDelete}>
                        <TrashIcon className="size-3.5" />
                        {t('common.delete')}
                      </DropdownMenuItem>
                    ) : null}
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
            </>
          ) : null}
        </div>
      </header>

      {/* 两栏主体：左配置卡片 + 右运行记录 */}
      <ScrollArea className="min-h-0 flex-1">
        <div
          className={cn(
            'mx-auto grid w-full max-w-[1040px] gap-6 px-6 py-6',
            mode === 'edit' ? 'grid-cols-1 xl:grid-cols-[minmax(0,1fr)_340px]' : 'max-w-[720px] grid-cols-1',
          )}
        >
          {/* 左栏：任务 / 计划 / 权限 / 限制 */}
          <div className="flex min-w-0 flex-col gap-6">
            {/* 1. 任务 */}
            <section className="flex flex-col gap-2.5">
              <h2 className="px-1 text-[13px] font-semibold tracking-tight text-ink">
                {t('wb.schedules.sectionTask')}
              </h2>
              <div className="flex flex-col divide-y divide-line/55 overflow-hidden rounded-2xl bg-field/55 px-4 dark:bg-surface/65">
                <div className="flex flex-col gap-2 py-4">
                  <label className="text-[13px] leading-5 font-medium text-ink" htmlFor="schedule-prompt-field">
                    {t('wb.schedules.fieldPrompt')}
                  </label>
                  <Textarea
                    id="schedule-prompt-field"
                    disabled={remoteReadOnly}
                    rows={4}
                    value={draft.prompt}
                    data-testid="schedule-prompt-input"
                    placeholder={t('wb.schedules.fieldPromptPlaceholder')}
                    onChange={(e) => setDraft((prev) => ({ ...prev, prompt: e.target.value }))}
                    className="resize-y bg-surface text-body"
                  />
                </div>

                <div className="flex flex-wrap items-center justify-between gap-4 py-3.5">
                  <span className="text-[13px] leading-5 text-ink">{t('wb.schedules.fieldProject')}</span>
                  <Select
                    disabled={remoteReadOnly}
                    value={draft.projectPath || '__default__'}
                    onValueChange={(v) => setDraft((prev) => ({ ...prev, projectPath: v === '__default__' ? '' : v }))}
                  >
                    <SelectTrigger size="sm" className="w-60 bg-surface" data-testid="schedule-project-select">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {projectOptions.length === 0 ? (
                        <SelectItem value="__default__">{t('wb.sessions.noProject')}</SelectItem>
                      ) : (
                        projectOptions.map((p) => (
                          <SelectItem key={p.path} value={p.path}>
                            {p.name}
                          </SelectItem>
                        ))
                      )}
                    </SelectContent>
                  </Select>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-4 py-3.5">
                  <span className="text-[13px] leading-5 text-ink">{t('wb.schedules.fieldHarness')}</span>
                  <Select
                    disabled={remoteReadOnly}
                    value={draft.backendId}
                    onValueChange={(v) => setDraft((prev) => ({ ...prev, backendId: v }))}
                  >
                    <SelectTrigger size="sm" className="w-60 bg-surface" data-testid="schedule-backend-select">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {backends.map((b) => (
                        <SelectItem key={b.id} value={b.id}>
                          <span className="inline-flex items-center gap-2">
                            <BackendLogo backend={b} size="sm" />
                            <span>{b.name}</span>
                          </span>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
            </section>

            {/* 2. 计划 */}
            <section className="flex flex-col gap-2.5">
              <h2 className="px-1 text-[13px] font-semibold tracking-tight text-ink">
                {t('wb.schedules.sectionSchedule')}
              </h2>
              <div className="flex flex-col divide-y divide-line/55 overflow-hidden rounded-2xl bg-field/55 px-4 dark:bg-surface/65">
                <div className="flex flex-col gap-3 py-4">
                  <div className="inline-flex flex-wrap gap-1 self-start rounded-lg bg-canvas/80 p-1 shadow-hairline dark:bg-page/60">
                    {freqTabs.map((tab) => (
                      <Button
                        key={tab.kind}
                        type="button"
                        disabled={remoteReadOnly}
                        size="xs"
                        variant={draft.frequency.kind === tab.kind ? 'secondary' : 'ghost'}
                        data-testid={`schedule-freq-${tab.kind}`}
                        onClick={() => switchFreqKind(tab.kind)}
                        className={cn(
                          draft.frequency.kind === tab.kind
                            ? 'bg-surface font-medium text-ink shadow-hairline'
                            : 'text-ink-2 hover:text-ink',
                        )}
                      >
                        {tab.label}
                      </Button>
                    ))}
                  </div>

                  {draft.frequency.kind === 'daily' ? (
                    <div className="flex items-center gap-3">
                      <span className="text-body-sm text-ink-2">{t('wb.schedules.atTime')}</span>
                      <Input
                        type="time"
                        size="sm"
                        disabled={remoteReadOnly}
                        value={draft.frequency.time}
                        onChange={(e) =>
                          setDraft((prev) => ({ ...prev, frequency: { kind: 'daily', time: e.target.value || '09:00' } }))
                        }
                        className="w-36 bg-surface tabular-nums"
                      />
                    </div>
                  ) : null}

                  {draft.frequency.kind === 'weekly' ? (
                    <div className="flex flex-col gap-3">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {weekdayKeys.map(({ day, key }) => {
                          const active = draft.frequency.kind === 'weekly' && draft.frequency.days.includes(day);
                          return (
                            <Button
                              key={day}
                              type="button"
                              disabled={remoteReadOnly}
                              size="xs"
                              variant={active ? 'default' : 'outline'}
                              data-testid={`schedule-weekday-${day}`}
                              onClick={() => toggleWeekday(day)}
                              className={cn(active && 'bg-brand text-brand-foreground hover:opacity-90')}
                            >
                              {t(key)}
                            </Button>
                          );
                        })}
                      </div>
                      <div className="flex items-center gap-3">
                        <span className="text-body-sm text-ink-2">{t('wb.schedules.atTime')}</span>
                        <Input
                          type="time"
                          size="sm"
                          disabled={remoteReadOnly}
                          value={draft.frequency.time}
                          onChange={(e) =>
                            setDraft((prev) => ({
                              ...prev,
                              frequency: {
                                kind: 'weekly',
                                days: prev.frequency.kind === 'weekly' ? prev.frequency.days : [1, 2, 3, 4, 5],
                                time: e.target.value || '09:00',
                              },
                            }))
                          }
                          className="w-36 bg-surface tabular-nums"
                        />
                      </div>
                    </div>
                  ) : null}

                  {draft.frequency.kind === 'interval' ? (
                    <div className="flex items-center gap-3">
                      <span className="text-body-sm text-ink-2">{t('wb.schedules.everyMinutes')}</span>
                      <Select
                        disabled={remoteReadOnly}
                        value={String(draft.frequency.minutes)}
                        onValueChange={(v) =>
                          setDraft((prev) => ({ ...prev, frequency: { kind: 'interval', minutes: Number(v) } }))
                        }
                      >
                        <SelectTrigger size="sm" className="w-48 bg-surface">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {INTERVAL_MINUTE_OPTIONS.map((mins) => (
                            <SelectItem key={mins} value={String(mins)}>
                              {formatScheduleWords({ kind: 'interval', minutes: mins }, locale)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  ) : null}

                  {draft.frequency.kind === 'once' ? (
                    <div className="flex flex-wrap items-center gap-3">
                      <span className="text-body-sm text-ink-2">{t('wb.schedules.onceAt')}</span>
                      <Input
                        type="date"
                        size="sm"
                        disabled={remoteReadOnly}
                        value={onceParts.date}
                        onChange={(e) => {
                          const next = { ...onceParts, date: e.target.value };
                          setOnceParts(next);
                          setDraft((prev) => ({
                            ...prev,
                            frequency: { kind: 'once', runAt: parseOnceDateParts(next.date, next.time) },
                          }));
                        }}
                        className="w-40 bg-surface tabular-nums"
                      />
                      <Input
                        type="time"
                        size="sm"
                        disabled={remoteReadOnly}
                        value={onceParts.time}
                        onChange={(e) => {
                          const next = { ...onceParts, time: e.target.value };
                          setOnceParts(next);
                          setDraft((prev) => ({
                            ...prev,
                            frequency: { kind: 'once', runAt: parseOnceDateParts(next.date, next.time) },
                          }));
                        }}
                        className="w-32 bg-surface tabular-nums"
                      />
                    </div>
                  ) : null}

                  {draft.frequency.kind === 'cron' ? (
                    <div className="flex flex-col gap-1.5">
                      <Input
                        size="sm"
                        disabled={remoteReadOnly}
                        value={draft.frequency.expression}
                        data-testid="schedule-cron-input"
                        placeholder={t('wb.schedules.cronPlaceholder')}
                        onChange={(e) =>
                          setDraft((prev) => ({ ...prev, frequency: { kind: 'cron', expression: e.target.value } }))
                        }
                        className={cn('max-w-72 bg-surface font-mono', !cronValid && 'border-err')}
                      />
                      <span className={cn('text-caption', cronValid ? 'text-ink-3' : 'text-err')}>
                        {cronValid ? t('wb.schedules.cronHint') : t('wb.schedules.cronInvalid')}
                      </span>
                    </div>
                  ) : null}
                </div>

                {/* 接下来三次预览 */}
                <div className="flex flex-wrap items-center justify-between gap-2 py-3 text-caption">
                  <span className="text-ink-3">{t('wb.schedules.nextThree')}</span>
                  {nextThreeRuns.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-1.5" data-testid="schedule-next-three">
                      {nextThreeRuns.map((ts) => (
                        <span
                          key={ts}
                          className="rounded-full bg-canvas/85 px-2 py-0.5 text-ink-2 tabular-nums shadow-hairline dark:bg-page/55"
                        >
                          {formatRunTimestamp(ts, locale)}
                        </span>
                      ))}
                    </div>
                  ) : (
                    <span className="text-ink-3">{t('wb.schedules.noUpcoming')}</span>
                  )}
                </div>
              </div>
            </section>

            {/* 3. 权限 */}
            <section className="flex flex-col gap-2.5">
              <h2 className="px-1 text-[13px] font-semibold tracking-tight text-ink">
                {t('wb.schedules.sectionPermissions')}
              </h2>
              <div className="flex flex-col divide-y divide-line/55 overflow-hidden rounded-2xl bg-field/55 px-4 dark:bg-surface/65">
                {scopeLevels.map((item) => {
                  const selected = draft.scope.level === item.level;
                  return (
                    <button
                      key={item.level}
                      type="button"
                      disabled={remoteReadOnly}
                      data-testid={`schedule-scope-${item.level}`}
                      onClick={() => setDraft((prev) => ({ ...prev, scope: { ...prev.scope, level: item.level } }))}
                      className="flex items-start gap-3 py-3.5 text-left transition-colors"
                    >
                      <span
                        aria-hidden="true"
                        className={cn(
                          'mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors',
                          selected ? 'border-brand bg-brand' : 'border-line-strong bg-surface',
                        )}
                      >
                        {selected ? <span className="size-1.5 rounded-full bg-brand-foreground" /> : null}
                      </span>
                      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="text-[13px] leading-5 font-medium text-ink">{item.title}</span>
                        <span className="text-caption leading-relaxed text-ink-3">{item.desc}</span>
                      </span>
                    </button>
                  );
                })}

                <div className="flex items-center justify-between gap-6 py-3.5">
                  <div className="flex flex-col gap-0.5">
                    <span className="text-[13px] leading-5 font-medium text-ink">{t('wb.schedules.scopeWeb')}</span>
                    <span className="text-caption text-ink-3">{t('wb.schedules.scopeWebDesc')}</span>
                  </div>
                  <Switch
                    disabled={remoteReadOnly}
                    checked={draft.scope.web}
                    data-testid="schedule-scope-web"
                    onCheckedChange={(checked) =>
                      setDraft((prev) => ({ ...prev, scope: { ...prev.scope, web: checked } }))
                    }
                  />
                </div>
              </div>
            </section>

            {/* 4. 限制 */}
            <section className="flex flex-col gap-2.5">
              <h2 className="px-1 text-[13px] font-semibold tracking-tight text-ink">
                {t('wb.schedules.sectionLimits')}
              </h2>
              <div className="flex flex-col divide-y divide-line/55 overflow-hidden rounded-2xl bg-field/55 px-4 dark:bg-surface/65">
                <div className="flex items-center justify-between gap-6 py-3.5">
                  <span className="text-[13px] leading-5 text-ink">{t('wb.schedules.timeLimit')}</span>
                  <Select
                    disabled={remoteReadOnly}
                    value={String(draft.timeLimitMinutes)}
                    onValueChange={(v) => setDraft((prev) => ({ ...prev, timeLimitMinutes: Number(v) }))}
                  >
                    <SelectTrigger size="sm" className="w-36 bg-surface">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {TIME_LIMIT_MINUTE_OPTIONS.map((mins) => (
                        <SelectItem key={mins} value={String(mins)}>
                          {t('wb.schedules.timeLimitMin', mins)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
            </section>
          </div>

          {/* 右栏：运行记录（仅编辑/详情态展示） */}
          {mode === 'edit' && rule ? (
            <aside className="flex min-w-0 flex-col gap-2.5" data-testid="schedule-runs-panel">
              <div className="flex items-center justify-between gap-2 px-1">
                <div className="flex items-center gap-2">
                  <h2 className="text-[13px] font-semibold tracking-tight text-ink">
                    {t('wb.schedules.sectionRuns')}
                  </h2>
                  <span className="text-caption text-ink-3 tabular-nums">{rule.runs.length}</span>
                </div>
                {unseenInRule > 0 ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => postToHost({ type: 'markScheduleRunRead', payload: { ruleId: rule.id } })}
                  >
                    {t('wb.schedules.markAllRead')}
                  </Button>
                ) : null}
              </div>

              <div className="flex flex-col divide-y divide-line/55 overflow-hidden rounded-2xl bg-field/55 dark:bg-surface/65">
                {rule.enabled && rule.nextRunAt ? (
                  <div className="flex items-center gap-2 px-4 py-3 text-caption text-ink-2">
                    <ClockIcon className="size-3.5 shrink-0 text-ink-3" />
                    <span className="tabular-nums">
                      {t('wb.schedules.nextRun', formatRunTimestamp(rule.nextRunAt, locale, nowTick))}
                    </span>
                  </div>
                ) : null}

                {rule.runs.length === 0 ? (
                  <div className="flex flex-col items-center gap-1.5 px-4 py-10 text-center">
                    <span className="text-body-sm font-medium text-ink-2">{t('wb.schedules.runsEmptyTitle')}</span>
                    <span className="text-caption leading-relaxed text-ink-3">{t('wb.schedules.runsEmptyDesc')}</span>
                  </div>
                ) : (
                  rule.runs.map((run) => (
                    <ScheduleRunRow
                      key={run.id}
                      ruleId={rule.id}
                      run={run}
                      locale={locale}
                      nowTick={nowTick}
                      expanded={expandedRunId === run.id}
                      onToggle={() => {
                        setExpandedRunId((prev) => (prev === run.id ? undefined : run.id));
                        if (run.unread) {
                          postToHost({ type: 'markScheduleRunRead', payload: { ruleId: rule.id, runId: run.id } });
                        }
                      }}
                    />
                  ))
                )}
              </div>
            </aside>
          ) : null}
        </div>
      </ScrollArea>
    </div>
  );
}

function ScheduleRunRow({
  ruleId,
  run,
  locale,
  nowTick,
  expanded,
  onToggle,
}: {
  readonly ruleId: string;
  readonly run: ScheduleRunRecord;
  readonly locale: 'zh' | 'en';
  readonly nowTick: number;
  readonly expanded: boolean;
  readonly onToggle: () => void;
}) {
  const t = useT();
  const durationMs =
    run.status === 'running'
      ? Math.max(1000, nowTick - run.startedAt)
      : run.endedAt
        ? Math.max(1000, run.endedAt - run.startedAt)
        : undefined;
  const triggerText =
    run.trigger === 'manual' ? t('wb.schedules.triggerManual') : t('wb.schedules.triggerSchedule');
  const summaryLine =
    run.status === 'failed' || run.status === 'cancelled'
      ? run.error || (run.status === 'cancelled' ? t('wb.schedules.statusCancelled') : t('wb.schedules.statusFailed'))
      : run.output?.split('\n').find((l) => l.trim().length > 0) ||
        (run.status === 'running' ? t('wb.schedules.statusRunning') : t('wb.schedules.statusSucceeded'));

  return (
    <div data-testid={`schedule-run-row-${run.id}`} className="flex flex-col">
      <button
        type="button"
        onClick={onToggle}
        className="flex w-full items-start gap-2.5 px-4 py-3 text-left transition-colors hover:bg-hover/65"
      >
        <span className="mt-0.5 inline-flex size-4 shrink-0 items-center justify-center">
          {run.status === 'running' ? (
            <LoaderGrid variant="Chase" size="sm" dotClassName="bg-orange" />
          ) : run.status === 'succeeded' ? (
            <CheckCircleIcon className="size-3.5 text-ok" />
          ) : (
            <CircleXIcon className={cn('size-3.5', run.status === 'cancelled' ? 'text-ink-3' : 'text-err')} />
          )}
        </span>

        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-caption font-medium text-ink tabular-nums">
              {relativeTime(run.startedAt, t)}
            </span>
            <div className="flex items-center gap-1.5 text-micro text-ink-3 tabular-nums">
              <span>{triggerText}</span>
              {durationMs !== undefined ? <span>· {formatDurationMs(durationMs, locale)}</span> : null}
              {run.unread ? <span className="session-status-dot-unread" /> : null}
              {expanded ? <ChevronDownIcon className="size-3" /> : <ChevronRightIcon className="size-3" />}
            </div>
          </div>
          <p className="truncate text-caption text-ink-2">{summaryLine}</p>
        </div>
      </button>

      {expanded ? (
        <div className="border-t border-line/40 bg-canvas/70 px-4 py-3 text-body-sm dark:bg-page/45">
          {run.error ? (
            <p className="mb-2 rounded-control bg-err-tint px-2.5 py-1.5 text-caption text-err">{run.error}</p>
          ) : null}
          {run.output ? (
            <div className="max-h-72 overflow-auto">
              <Markdown text={run.output} />
            </div>
          ) : !run.error ? (
            <p className="text-caption text-ink-3">{t('wb.schedules.statusSucceeded')}</p>
          ) : null}
          {run.unread ? (
            <div className="mt-2 flex justify-end">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => postToHost({ type: 'markScheduleRunRead', payload: { ruleId, runId: run.id } })}
              >
                {t('wb.schedules.markRead')}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function DeleteScheduleDialog({
  target,
  onClose,
  onConfirm,
}: {
  readonly target: ScheduleRule | undefined;
  readonly onClose: () => void;
  readonly onConfirm: (rule: ScheduleRule) => void;
}) {
  const t = useT();
  return (
    <Dialog open={target !== undefined} onOpenChange={(open) => !open && onClose()}>
      <DialogContent data-testid="schedule-delete-dialog" className="sm:max-w-[400px]">
        <DialogHeader>
          <DialogTitle className="text-heading-sm">{t('wb.schedules.deleteTitle')}</DialogTitle>
          <DialogDescription className="text-body-sm leading-relaxed">
            {t('wb.schedules.deleteDesc', target?.name ?? '')}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" variant="outline" size="sm" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            data-testid="schedule-delete-confirm"
            onClick={() => target && onConfirm(target)}
          >
            <TrashIcon className="size-3.5" />
            {t('common.delete')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
