import type { ScheduleRule } from '@harness-deck/shared';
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
import { Switch } from '@/components/ui/switch';
import { useT } from '../../../i18n.ts';
import {
  formatDurationMs,
  formatRunTimestamp,
  formatScheduleWords,
  formatScopePill,
} from '../../../lib/scheduleFormat.ts';
import { cn } from '../../../lib/utils.ts';
import { postToHost } from '../../../vscode.ts';
import { BackendLogo } from '../../BackendLogo.tsx';
import { LoaderGrid } from '../../beautifului/LoaderGrid.tsx';
import {
  CalendarIcon,
  CopyIcon,
  MoreIcon,
  PlayIcon,
  StopIcon,
  TrashIcon,
} from '../../icons.tsx';
import { projectBaseName } from './scheduleHelpers.ts';

export interface ScheduleListRowProps {
  readonly rule: ScheduleRule;
  readonly backendName: string;
  readonly locale: 'zh' | 'en';
  readonly nowTick: number;
  readonly dimmed?: boolean;
  readonly remoteReadOnly: boolean;
  readonly onOpen: () => void;
  readonly onDuplicate: () => void;
  readonly onRequestDelete: () => void;
}

export function ScheduleListRow({
  rule,
  backendName,
  locale,
  nowTick,
  dimmed = false,
  remoteReadOnly,
  onOpen,
  onDuplicate,
  onRequestDelete,
}: ScheduleListRowProps) {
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
