import { Button } from '@/components/ui/button';
import { useT } from '../../../i18n.ts';
import { relativeTime } from '../../../lib/time.ts';
import type { OverviewDoneEntry } from '../../../store.ts';
import { BackendLogo } from '../../BackendLogo.tsx';
import { Markdown } from '../../Markdown.tsx';
import { CheckCircleIcon, ExternalLinkIcon } from '../../icons.tsx';

export interface DoneEntryDetailProps {
  readonly entry: OverviewDoneEntry;
  readonly onOpenOrigin: () => void;
  readonly onRemove: () => void;
}

export function DoneEntryDetail({ entry, onOpenOrigin, onRemove }: DoneEntryDetailProps) {
  const t = useT();
  return (
    <div className="flex flex-col gap-5" data-testid="overview-done-detail">
      <div className="flex items-center justify-between gap-2 text-caption text-ink-3">
        <div className="flex items-center gap-2">
          {entry.backendId ? (
            <BackendLogo backend={{ id: entry.backendId, name: entry.backendName ?? entry.backendId }} size="sm" />
          ) : null}
          {entry.projectName ? <span>{entry.projectName}</span> : null}
          <span className="tabular-nums">{relativeTime(entry.answeredAt, t)}</span>
        </div>
        {entry.sessionId || entry.ruleId ? (
          <Button type="button" variant="ghost" size="xs" onClick={onOpenOrigin}>
            <ExternalLinkIcon className="size-3" />
            {entry.ruleId
              ? t('wb.overview.openSchedule')
              : t('wb.overview.openSession')}
          </Button>
        ) : null}
      </div>

      <h2 className="text-[20px] font-semibold tracking-tight text-ink/80">{entry.title}</h2>

      <div className="flex items-center justify-between gap-3 rounded-xl border border-line/70 bg-field/55 px-4 py-3 dark:bg-surface/65">
        <div className="flex items-center gap-2 text-body-sm text-ink">
          <CheckCircleIcon className="size-4 shrink-0 text-ok" />
          <span className="font-medium">{t('wb.overview.chosen')}：</span>
          <span>{entry.outcome}</span>
        </div>
        <Button type="button" variant="ghost" size="xs" onClick={onRemove}>
          {t('common.delete')}
        </Button>
      </div>

      {entry.summary ? (
        <div className="rounded-2xl border border-line/60 bg-surface/70 p-4 text-body-sm text-ink-2">
          <Markdown text={entry.summary} />
        </div>
      ) : null}
    </div>
  );
}
