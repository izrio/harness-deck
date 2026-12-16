import type { ScheduleFrequency } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useT, type MessageKey } from '../../../i18n.ts';
import {
  formatRunTimestamp,
  formatScheduleWords,
  INTERVAL_MINUTE_OPTIONS,
} from '../../../lib/scheduleFormat.ts';
import { cn } from '../../../lib/utils.ts';
import { parseOnceDateParts } from './scheduleHelpers.ts';

export interface ScheduleFrequencyFieldsProps {
  readonly frequency: ScheduleFrequency;
  readonly onceParts: { readonly date: string; readonly time: string };
  readonly cronValid: boolean;
  readonly nextThreeRuns: readonly number[];
  readonly locale: 'zh' | 'en';
  readonly remoteReadOnly: boolean;
  readonly onSwitchKind: (kind: ScheduleFrequency['kind']) => void;
  readonly onToggleWeekday: (day: number) => void;
  readonly onFrequencyChange: (frequency: ScheduleFrequency) => void;
  readonly onOncePartsChange: (parts: { readonly date: string; readonly time: string }) => void;
}

const WEEKDAY_KEYS: readonly { readonly day: number; readonly key: MessageKey }[] = [
  { day: 1, key: 'wb.schedules.day1' },
  { day: 2, key: 'wb.schedules.day2' },
  { day: 3, key: 'wb.schedules.day3' },
  { day: 4, key: 'wb.schedules.day4' },
  { day: 5, key: 'wb.schedules.day5' },
  { day: 6, key: 'wb.schedules.day6' },
  { day: 7, key: 'wb.schedules.day7' },
];

export function ScheduleFrequencyFields({
  frequency,
  onceParts,
  cronValid,
  nextThreeRuns,
  locale,
  remoteReadOnly,
  onSwitchKind,
  onToggleWeekday,
  onFrequencyChange,
  onOncePartsChange,
}: ScheduleFrequencyFieldsProps) {
  const t = useT();

  const freqTabs: readonly { readonly kind: ScheduleFrequency['kind']; readonly label: string }[] = [
    { kind: 'once', label: t('wb.schedules.freqOnce') },
    { kind: 'interval', label: t('wb.schedules.freqEvery') },
    { kind: 'daily', label: t('wb.schedules.freqDaily') },
    { kind: 'weekly', label: t('wb.schedules.freqWeekly') },
    { kind: 'cron', label: t('wb.schedules.freqCron') },
  ];

  return (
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
                variant={frequency.kind === tab.kind ? 'secondary' : 'ghost'}
                data-testid={`schedule-freq-${tab.kind}`}
                onClick={() => onSwitchKind(tab.kind)}
                className={cn(
                  frequency.kind === tab.kind
                    ? 'bg-surface font-medium text-ink shadow-hairline'
                    : 'text-ink-2 hover:text-ink',
                )}
              >
                {tab.label}
              </Button>
            ))}
          </div>

          {frequency.kind === 'daily' ? (
            <div className="flex items-center gap-3">
              <span className="text-body-sm text-ink-2">{t('wb.schedules.atTime')}</span>
              <Input
                type="time"
                size="sm"
                disabled={remoteReadOnly}
                value={frequency.time}
                onChange={(e) => onFrequencyChange({ kind: 'daily', time: e.target.value || '09:00' })}
                className="w-36 bg-surface tabular-nums"
              />
            </div>
          ) : null}

          {frequency.kind === 'weekly' ? (
            <div className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center gap-1.5">
                {WEEKDAY_KEYS.map(({ day, key }) => {
                  const active = frequency.days.includes(day);
                  return (
                    <Button
                      key={day}
                      type="button"
                      disabled={remoteReadOnly}
                      size="xs"
                      variant={active ? 'default' : 'outline'}
                      data-testid={`schedule-weekday-${day}`}
                      onClick={() => onToggleWeekday(day)}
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
                  value={frequency.time}
                  onChange={(e) =>
                    onFrequencyChange({
                      kind: 'weekly',
                      days: frequency.days,
                      time: e.target.value || '09:00',
                    })
                  }
                  className="w-36 bg-surface tabular-nums"
                />
              </div>
            </div>
          ) : null}

          {frequency.kind === 'interval' ? (
            <div className="flex items-center gap-3">
              <span className="text-body-sm text-ink-2">{t('wb.schedules.everyMinutes')}</span>
              <Select
                disabled={remoteReadOnly}
                value={String(frequency.minutes)}
                onValueChange={(v) => onFrequencyChange({ kind: 'interval', minutes: Number(v) })}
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

          {frequency.kind === 'once' ? (
            <div className="flex flex-wrap items-center gap-3">
              <span className="text-body-sm text-ink-2">{t('wb.schedules.onceAt')}</span>
              <Input
                type="date"
                size="sm"
                disabled={remoteReadOnly}
                value={onceParts.date}
                onChange={(e) => {
                  const next = { ...onceParts, date: e.target.value };
                  onOncePartsChange(next);
                  onFrequencyChange({ kind: 'once', runAt: parseOnceDateParts(next.date, next.time) });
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
                  onOncePartsChange(next);
                  onFrequencyChange({ kind: 'once', runAt: parseOnceDateParts(next.date, next.time) });
                }}
                className="w-32 bg-surface tabular-nums"
              />
            </div>
          ) : null}

          {frequency.kind === 'cron' ? (
            <div className="flex flex-col gap-1.5">
              <Input
                size="sm"
                disabled={remoteReadOnly}
                value={frequency.expression}
                data-testid="schedule-cron-input"
                placeholder={t('wb.schedules.cronPlaceholder')}
                onChange={(e) => onFrequencyChange({ kind: 'cron', expression: e.target.value })}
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
  );
}
