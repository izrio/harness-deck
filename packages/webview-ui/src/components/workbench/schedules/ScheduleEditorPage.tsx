import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  AutomationEventSource,
  ScheduleFrequency,
  ScheduleNotifyPolicy,
  ScheduleRule,
  ScheduleRunRecord,
  ScheduleScope,
} from '@harness-deck/shared';
import { Badge } from '@/components/ui/badge';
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
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { useT } from '../../../i18n.ts';
import { copyTextToClipboard } from '../../../lib/clipboard.ts';
import {
  formatDurationMs,
  formatRunTimestamp,
  isValidCronExpression,
  previewNextRuns,
  TIME_LIMIT_MINUTE_OPTIONS,
} from '../../../lib/scheduleFormat.ts';
import { relativeTime } from '../../../lib/time.ts';
import { cn } from '../../../lib/utils.ts';
import { useView } from '../../../store.ts';
import { postToHost } from '../../../vscode.ts';
import { BackendLogo } from '../../BackendLogo.tsx';
import { LoaderGrid } from '../../beautifului/LoaderGrid.tsx';
import { Markdown } from '../../Markdown.tsx';
import {
  ArrowLeftIcon,
  CheckCircleIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleXIcon,
  ClockIcon,
  CopyIcon,
  MoreIcon,
  PlayIcon,
  StopIcon,
  TrashIcon,
  ZapIcon,
} from '../../icons.tsx';
import { ScheduleFrequencyFields } from './ScheduleFrequencyFields.tsx';
import {
  AUTOMATION_EVENT_SOURCES,
  defaultOnceDateParts,
  formatEventSourceLabel,
  formatHookEventLabel,
  formatNotifyPolicy,
  GIT_HOOK_EVENTS,
  parseOnceDateParts,
  SCHEDULE_NOTIFY_POLICIES,
  type GitHookEventName,
  type RoutineDraft,
} from './scheduleHelpers.ts';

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
  const [copiedWebhook, setCopiedWebhook] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [onceParts, setOnceParts] = useState(() =>
    defaultOnceDateParts(initialDraft.frequency.kind === 'once' ? initialDraft.frequency.runAt : undefined),
  );

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const isEventTrigger = draft.trigger.kind === 'event';
  const running = rule?.lastStatus === 'running';
  const cronValid =
    isEventTrigger || draft.frequency.kind !== 'cron' || isValidCronExpression(draft.frequency.expression);
  const nextThreeRuns = useMemo(
    () => (!isEventTrigger && cronValid ? previewNextRuns(draft.frequency, Date.now(), 3) : []),
    [isEventTrigger, draft.frequency, cronValid],
  );

  const switchTriggerKind = (kind: string) => {
    if (remoteReadOnly) return;
    if (kind === 'event') {
      setDraft((prev) =>
        prev.trigger.kind === 'event'
          ? prev
          : { ...prev, trigger: { kind: 'event', source: 'webhook' } },
      );
    } else if (kind === 'schedule') {
      setDraft((prev) => ({ ...prev, trigger: { kind: 'schedule' } }));
    }
  };

  const updateEventSource = (source: AutomationEventSource) => {
    setDraft((prev) => {
      const current = prev.trigger.kind === 'event' ? prev.trigger : undefined;
      return {
        ...prev,
        trigger: {
          kind: 'event',
          source,
          ...(current?.repoFilter ? { repoFilter: current.repoFilter } : {}),
          ...(current?.branchFilter && source !== 'webhook' ? { branchFilter: current.branchFilter } : {}),
          ...(source === 'git-hook' ? { hookEvent: current?.hookEvent ?? 'post-commit' } : {}),
          ...(source === 'github-pr-comment' || source === 'ci-failure'
            ? { pollIntervalMinutes: current?.pollIntervalMinutes ?? 5 }
            : {}),
          ...(source === 'webhook' && current?.webhookPath ? { webhookPath: current.webhookPath } : {}),
        },
      };
    });
  };

  const webhookDisplayUrl =
    rule?.webhookUrl || (draft.trigger.kind === 'event' ? draft.trigger.webhookPath : undefined);

  const handleCopyWebhook = async () => {
    if (!webhookDisplayUrl) return;
    await copyTextToClipboard(webhookDisplayUrl);
    setCopiedWebhook(true);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopiedWebhook(false), 1800);
  };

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

            {/* 2. 触发方式切换（定时计划 / 事件驱动） */}
            <section className="flex flex-col gap-2.5">
              <div className="flex items-center justify-between gap-3 px-1">
                <h2 className="text-[13px] font-semibold tracking-tight text-ink">
                  {t('wb.schedules.triggerMode')}
                </h2>
              </div>
              <div className="overflow-hidden rounded-2xl bg-field/55 px-4 py-3.5 dark:bg-surface/65">
                <div className="flex flex-wrap items-center justify-between gap-4">
                  <Tabs value={draft.trigger.kind} onValueChange={switchTriggerKind}>
                    <TabsList>
                      <TabsTrigger
                        value="schedule"
                        disabled={remoteReadOnly}
                        data-testid="schedule-trigger-schedule"
                      >
                        <ClockIcon className="size-3.5" />
                        <span>{t('wb.schedules.triggerModeSchedule')}</span>
                      </TabsTrigger>
                      <TabsTrigger
                        value="event"
                        disabled={remoteReadOnly}
                        data-testid="schedule-trigger-event"
                      >
                        <ZapIcon className="size-3.5" />
                        <span>{t('wb.schedules.triggerModeEvent')}</span>
                      </TabsTrigger>
                    </TabsList>
                  </Tabs>
                </div>
              </div>
            </section>

            {/* 2b. 计划 / 事件配置 */}
            {draft.trigger.kind === 'event' ? (
              <section className="flex flex-col gap-2.5" data-testid="schedule-event-section">
                <div className="flex items-center justify-between gap-2 px-1">
                  <h2 className="text-[13px] font-semibold tracking-tight text-ink">
                    {t('wb.schedules.sectionEvent')}
                  </h2>
                  {mode === 'edit' && rule && !remoteReadOnly ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      data-testid="schedule-test-event-btn"
                      onClick={() =>
                        postToHost({ type: 'testAutomationEvent', payload: { id: rule.id } })
                      }
                    >
                      <ZapIcon className="size-3" />
                      {t('wb.schedules.eventTest')}
                    </Button>
                  ) : null}
                </div>

                <div className="flex flex-col divide-y divide-line/55 overflow-hidden rounded-2xl bg-field/55 px-4 dark:bg-surface/65">
                  <div className="flex flex-wrap items-center justify-between gap-6 py-3.5">
                    <span className="text-[13px] leading-5 text-ink">{t('wb.schedules.eventSource')}</span>
                    <Select
                      disabled={remoteReadOnly}
                      value={draft.trigger.source}
                      onValueChange={(v) => updateEventSource(v as AutomationEventSource)}
                    >
                      <SelectTrigger size="sm" className="w-60 bg-surface" data-testid="schedule-event-source-select">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {AUTOMATION_EVENT_SOURCES.map((source) => (
                          <SelectItem key={source} value={source}>
                            {formatEventSourceLabel(source, t)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  {draft.trigger.source === 'git-hook' ? (
                    <div className="flex flex-wrap items-center justify-between gap-6 py-3.5">
                      <span className="text-[13px] leading-5 text-ink">{t('wb.schedules.eventHook')}</span>
                      <Select
                        disabled={remoteReadOnly}
                        value={draft.trigger.hookEvent ?? 'post-commit'}
                        onValueChange={(v) =>
                          setDraft((prev) =>
                            prev.trigger.kind === 'event'
                              ? { ...prev, trigger: { ...prev.trigger, hookEvent: v as GitHookEventName } }
                              : prev,
                          )
                        }
                      >
                        <SelectTrigger size="sm" className="w-60 bg-surface" data-testid="schedule-hook-event-select">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {GIT_HOOK_EVENTS.map((hook) => (
                            <SelectItem key={hook} value={hook}>
                              {formatHookEventLabel(hook, t)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  ) : null}

                  {draft.trigger.source === 'github-pr-comment' || draft.trigger.source === 'ci-failure' ? (
                    <div className="flex flex-wrap items-center justify-between gap-6 py-3.5">
                      <span className="text-[13px] leading-5 text-ink">
                        {t('wb.schedules.eventPollInterval')}
                      </span>
                      <Input
                        type="number"
                        min={1}
                        max={1440}
                        size="sm"
                        disabled={remoteReadOnly}
                        value={String(draft.trigger.pollIntervalMinutes ?? 5)}
                        data-testid="schedule-poll-interval-input"
                        onChange={(e) => {
                          const parsed = Number(e.target.value);
                          const minutes = Number.isFinite(parsed)
                            ? Math.max(1, Math.min(1440, Math.round(parsed)))
                            : 5;
                          setDraft((prev) =>
                            prev.trigger.kind === 'event'
                              ? { ...prev, trigger: { ...prev.trigger, pollIntervalMinutes: minutes } }
                              : prev,
                          );
                        }}
                        className="w-36 bg-surface tabular-nums"
                      />
                    </div>
                  ) : null}

                  {draft.trigger.source !== 'webhook' ? (
                    <div className="flex flex-wrap items-center justify-between gap-6 py-3.5">
                      <span className="text-[13px] leading-5 text-ink">
                        {t('wb.schedules.eventBranchFilter')}
                      </span>
                      <Input
                        size="sm"
                        disabled={remoteReadOnly}
                        value={draft.trigger.branchFilter ?? ''}
                        data-testid="schedule-branch-filter-input"
                        placeholder={t('wb.schedules.eventBranchPlaceholder')}
                        onChange={(e) =>
                          setDraft((prev) =>
                            prev.trigger.kind === 'event'
                              ? { ...prev, trigger: { ...prev.trigger, branchFilter: e.target.value } }
                              : prev,
                          )
                        }
                        className="w-60 bg-surface font-mono"
                      />
                    </div>
                  ) : (
                    <div className="flex flex-col gap-2 py-3.5">
                      <div className="flex items-center justify-between gap-4">
                        <span className="text-[13px] leading-5 text-ink">
                          {t('wb.schedules.eventWebhookUrl')}
                        </span>
                        {webhookDisplayUrl ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            data-testid="schedule-copy-webhook-btn"
                            onClick={() => void handleCopyWebhook()}
                          >
                            {copiedWebhook ? (
                              <CheckIcon className="size-3 text-ok" />
                            ) : (
                              <CopyIcon className="size-3" />
                            )}
                            {copiedWebhook
                              ? t('wb.schedules.eventWebhookCopied')
                              : t('wb.schedules.eventWebhookCopy')}
                          </Button>
                        ) : null}
                      </div>
                      {webhookDisplayUrl ? (
                        <Input
                          size="sm"
                          readOnly
                          value={webhookDisplayUrl}
                          data-testid="schedule-webhook-url"
                          className="bg-surface font-mono text-caption text-ink-2"
                        />
                      ) : (
                        <p className="text-caption text-ink-3" data-testid="schedule-webhook-pending">
                          {t('wb.schedules.eventWebhookPending')}
                        </p>
                      )}
                      <div className="flex flex-col gap-1.5 pt-1">
                        <div className="flex items-center justify-between gap-2">
                          <label className="text-caption font-medium text-ink-2" htmlFor="schedule-webhook-secret">
                            {t('wb.schedules.eventWebhookSecret')}
                          </label>
                          {rule?.hasWebhookSecret ? (
                            <span className="text-caption text-ok" data-testid="schedule-webhook-secret-configured">
                              {t('wb.schedules.eventWebhookSecretConfigured')}
                            </span>
                          ) : null}
                        </div>
                        <Input
                          id="schedule-webhook-secret"
                          type="password"
                          size="sm"
                          disabled={remoteReadOnly}
                          value={draft.webhookSecret ?? ''}
                          data-testid="schedule-webhook-secret-input"
                          placeholder={
                            rule?.hasWebhookSecret
                              ? t('wb.schedules.eventWebhookSecretReplacePlaceholder')
                              : t('wb.schedules.eventWebhookSecretPlaceholder')
                          }
                          onChange={(e) => setDraft((prev) => ({ ...prev, webhookSecret: e.target.value }))}
                          className="bg-surface font-mono"
                        />
                      </div>
                    </div>
                  )}

                  {mode === 'edit' && rule ? (
                    <div className="py-3 text-caption leading-relaxed text-ink-3">
                      {t('wb.schedules.eventTestHint')}
                    </div>
                  ) : null}
                </div>
              </section>
            ) : (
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
            )}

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
                <div className="flex flex-wrap items-center justify-between gap-6 py-3.5">
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="text-[13px] leading-5 font-medium text-ink">
                      {t('wb.schedules.notifyPolicy')}
                    </span>
                    <span className="text-caption text-ink-3">
                      {draft.notifyPolicy === 'on-findings'
                        ? t('wb.schedules.notifyPolicyDesc.on-findings')
                        : draft.notifyPolicy === 'silent'
                          ? t('wb.schedules.notifyPolicyDesc.silent')
                          : t('wb.schedules.notifyPolicyDesc.always')}
                    </span>
                  </div>
                  <Select
                    disabled={remoteReadOnly}
                    value={draft.notifyPolicy}
                    onValueChange={(v) =>
                      setDraft((prev) => ({ ...prev, notifyPolicy: v as ScheduleNotifyPolicy }))
                    }
                  >
                    <SelectTrigger size="sm" className="w-44 bg-surface" data-testid="schedule-notify-policy-select">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {SCHEDULE_NOTIFY_POLICIES.map((policy) => (
                        <SelectItem key={policy} value={policy}>
                          {formatNotifyPolicy(policy, t)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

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
                {rule.enabled && rule.nextRunAt && rule.trigger?.kind !== 'event' ? (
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
                    <EditorRunRow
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

function EditorRunRow({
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
    run.trigger === 'manual'
      ? t('wb.schedules.triggerManual')
      : run.trigger === 'event'
        ? t('wb.schedules.triggerEvent')
        : t('wb.schedules.triggerSchedule');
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

        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-caption font-medium text-ink tabular-nums">
              <span>{relativeTime(run.startedAt, t)}</span>
              {run.hasFindings === true ? (
                <Badge
                  variant="secondary"
                  data-testid={`schedule-run-findings-${run.id}`}
                  className="bg-orange-tint px-1.5 py-0 text-micro text-orange"
                >
                  {t('wb.schedules.findingsBadge')}
                </Badge>
              ) : run.hasFindings === false ? (
                <Badge
                  variant="secondary"
                  data-testid={`schedule-run-no-findings-${run.id}`}
                  className="bg-canvas px-1.5 py-0 text-micro text-ink-3"
                >
                  {t('wb.schedules.noFindingsBadge')}
                </Badge>
              ) : null}
            </span>
            <div className="flex items-center gap-1.5 text-micro text-ink-3 tabular-nums">
              <span className="inline-flex items-center gap-1">
                {run.trigger === 'event' ? <ZapIcon className="size-2.5 shrink-0" /> : null}
                <span>{triggerText}</span>
              </span>
              {durationMs !== undefined ? <span>· {formatDurationMs(durationMs, locale)}</span> : null}
              {run.unread ? <span className="session-status-dot-unread" /> : null}
              {expanded ? <ChevronDownIcon className="size-3" /> : <ChevronRightIcon className="size-3" />}
            </div>
          </div>
          {run.eventSummary ? (
            <p className="truncate text-micro text-ink-3">{run.eventSummary}</p>
          ) : null}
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
