import { useT } from '../../../i18n.ts';
import {
  formatScheduleWords,
  formatScopePill,
  ROUTINE_EXAMPLE_TEMPLATES,
  type RoutineExampleTemplate,
} from '../../../lib/scheduleFormat.ts';
import { ArrowRightIcon, CalendarIcon } from '../../icons.tsx';

export interface ExamplesGridProps {
  readonly locale: 'zh' | 'en';
  readonly disabled: boolean;
  readonly onSelect: (template: RoutineExampleTemplate) => void;
}

export function ExamplesGrid({ locale, disabled, onSelect }: ExamplesGridProps) {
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
