import { useMemo, useState } from 'react';
import type { ScheduleFrequency, ScheduleRule, ScheduleScope } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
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
import { useT } from '../../../i18n.ts';
import {
  formatRunTimestamp,
  isValidCronExpression,
  previewNextRuns,
  TIME_LIMIT_MINUTE_OPTIONS,
} from '../../../lib/scheduleFormat.ts';
import { cn } from '../../../lib/utils.ts';
import { useView } from '../../../store.ts';
import { postToHost } from '../../../vscode.ts';
import { BackendLogo } from '../../BackendLogo.tsx';
import { LoaderGrid } from '../../beautifului/LoaderGrid.tsx';
import {
  ArrowLeftIcon,
  ClockIcon,
  CopyIcon,
  MoreIcon,
  PlayIcon,
  StopIcon,
  TrashIcon,
} from '../../icons.tsx';
import { ScheduleFrequencyFields } from './ScheduleFrequencyFields.tsx';
import {
  defaultOnceDateParts,
  parseOnceDateParts,
  type RoutineDraft,
} from './scheduleHelpers.ts';
import { ScheduleRunRow } from './ScheduleRunRow.tsx';

export interface ScheduleEditorPageProps {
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
}

export function ScheduleEditorPage({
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
}: ScheduleEditorPageProps) {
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
      setDraft((prev) => ({
        ...prev,
        frequency: { kind: 'once', runAt: parseOnceDateParts(parts.date, parts.time) },
      }));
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
      frequency: {
        kind: 'weekly',
        days: nextDays,
        time: prev.frequency.kind === 'weekly' ? prev.frequency.time : '09:00',
      },
    }));
  };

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
            <ScheduleFrequencyFields
              frequency={draft.frequency}
              onceParts={onceParts}
              cronValid={cronValid}
              nextThreeRuns={nextThreeRuns}
              locale={locale}
              remoteReadOnly={remoteReadOnly}
              onSwitchKind={switchFreqKind}
              onToggleWeekday={toggleWeekday}
              onFrequencyChange={(frequency) => setDraft((prev) => ({ ...prev, frequency }))}
              onOncePartsChange={setOnceParts}
            />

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
