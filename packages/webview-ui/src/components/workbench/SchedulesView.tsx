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
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { useT } from '../../i18n.ts';
import type { RoutineExampleTemplate } from '../../lib/scheduleFormat.ts';
import {
  clearInspectScheduleRuleId,
  consumePendingCreateSchedule,
  useView,
} from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import { ArrowLeftIcon, CheckCheckIcon, PlusIcon } from '../icons.tsx';
import { DeleteScheduleDialog } from './schedules/DeleteScheduleDialog.tsx';
import { ExamplesGrid } from './schedules/ExamplesGrid.tsx';
import { ScheduleEditorPage } from './schedules/ScheduleEditorPage.tsx';
import {
  inferScope,
  mapScopeToPermission,
  projectBaseName,
  toMutableFrequency,
  type RoutineDraft,
} from './schedules/scheduleHelpers.ts';
import { ScheduleListRow } from './schedules/ScheduleListRow.tsx';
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
