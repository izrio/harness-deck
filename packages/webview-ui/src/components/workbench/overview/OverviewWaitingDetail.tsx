import type { OverviewWaitingItem } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { useT } from '../../../i18n.ts';
import { relativeTime } from '../../../lib/time.ts';
import { cn } from '../../../lib/utils.ts';
import { recordOverviewDone } from '../../../store.ts';
import { BackendLogo } from '../../BackendLogo.tsx';
import { InteractionCard } from '../../Interactions.tsx';
import {
  AlertTriangleIcon,
  ClockIcon,
  ExternalLinkIcon,
} from '../../icons.tsx';
import { waitingTagOf } from './overviewTypes.ts';

export interface OverviewWaitingDetailProps {
  readonly item: OverviewWaitingItem;
  readonly backendNameOf: (id?: string, fallback?: string) => string;
  readonly onOpenOrigin: () => void;
  readonly onLater: () => void;
}

export function OverviewWaitingDetail({
  item,
  backendNameOf,
  onOpenOrigin,
  onLater,
}: OverviewWaitingDetailProps) {
  const t = useT();
  const tag = waitingTagOf(item, t);
  const isCmd = item.interaction?.kind === 'approval' && item.interaction.subjectKind === 'command';
  const originLabel = t('wb.overview.openSession');

  return (
    <div className="flex flex-col gap-5" data-testid="overview-waiting-detail">
      {/* Meta Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-caption text-ink-3">
        <div className="flex flex-wrap items-center gap-2">
          <BackendLogo
            backend={{ id: item.backendId ?? 'dsh', name: backendNameOf(item.backendId, item.backendName) }}
            size="sm"
          />
          <span className="font-medium text-ink-2">{backendNameOf(item.backendId, item.backendName)}</span>
          <span
            className={cn(
              'rounded-full px-2 py-0.5 text-micro font-medium',
              tag.tone === 'err'
                ? 'bg-err-tint text-err'
                : tag.tone === 'accent'
                  ? 'bg-accent-tint text-accent-ink'
                  : 'bg-orange-tint text-orange',
            )}
          >
            {tag.label}
          </span>
          {item.projectName ? <span>· {item.projectName}</span> : null}
          {item.askedAt ? <span className="tabular-nums">· {relativeTime(item.askedAt, t)}</span> : null}
        </div>

        <Button
          type="button"
          variant="ghost"
          size="xs"
          data-testid="overview-open-origin"
          onClick={onOpenOrigin}
        >
          <ExternalLinkIcon className="size-3" />
          {originLabel}
        </Button>
      </div>

      {/* 主标题 */}
      <h2
        className={cn(
          'leading-snug font-semibold tracking-tight text-ink',
          isCmd ? 'font-mono text-[17px] break-all' : 'text-[22px]',
        )}
      >
        {item.title}
      </h2>

      {/* 它刚刚说了什么 */}
      {item.lastAssistantText ? (
        <div className="flex flex-col gap-1 rounded-xl border border-line/70 bg-field/45 px-3.5 py-3 dark:bg-surface/55">
          <span className="text-micro font-medium text-ink-3">{t('wb.overview.whatItSaid')}</span>
          <p className="line-clamp-4 text-body-sm leading-relaxed text-ink-2">{item.lastAssistantText}</p>
        </div>
      ) : null}

      {/* 高风险破坏性提示 */}
      {item.risk === 'destructive' ? (
        <div className="flex items-start gap-2 rounded-xl bg-err-tint px-3.5 py-2.5 text-body-sm text-err">
          <AlertTriangleIcon className="mt-0.5 size-4 shrink-0" />
          <span>{t('wb.overview.destructiveHint')}</span>
        </div>
      ) : null}

      {/* 关键事实 Facts 卡片 */}
      <dl className="grid grid-cols-[84px_minmax(0,1fr)] gap-x-3 gap-y-2 rounded-xl bg-field/55 px-4 py-3 text-caption dark:bg-surface/65">
        {item.interaction?.kind === 'approval' && item.interaction.subject ? (
          <>
            <dt className="text-ink-3">
              {item.interaction.subjectKind === 'command'
                ? t('wb.overview.factsCommand')
                : t('wb.overview.factsTarget')}
            </dt>
            <dd className="font-mono break-all text-ink">{item.interaction.subject}</dd>
          </>
        ) : null}
        {item.projectName ? (
          <>
            <dt className="text-ink-3">{t('wb.overview.factsProject')}</dt>
            <dd className="truncate text-ink">{item.projectName}</dd>
          </>
        ) : null}
        <dt className="text-ink-3">{t('wb.overview.factsBackend')}</dt>
        <dd className="truncate text-ink">{backendNameOf(item.backendId, item.backendName)}</dd>
      </dl>

      {/* 内联交互主体 */}
      {item.interaction ? (
        <InteractionCard
          interaction={item.interaction}
          backendId={item.backendId}
          onAnswered={(outcome) => {
            recordOverviewDone({
              id: item.id,
              kind: 'blocking',
              title: item.title,
              outcome,
              answeredAt: Date.now(),
              ...(item.projectName ? { projectName: item.projectName } : {}),
              ...(item.backendName ? { backendName: item.backendName } : {}),
              ...(item.backendId ? { backendId: item.backendId } : {}),
              ...(item.sessionId ? { sessionId: item.sessionId } : {}),
              ...(item.projectPath ? { projectPath: item.projectPath } : {}),
            });
          }}
        />
      ) : (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-line/75 bg-surface px-4 py-3">
          <span className="text-body-sm text-ink-2">{item.subtitle}</span>
          <Button
            type="button"
            size="sm"
            className="bg-brand text-brand-foreground hover:opacity-90"
            onClick={onOpenOrigin}
          >
            {t('wb.overview.handleNow')}
          </Button>
        </div>
      )}

      {/* 底部统一稍后处理条 */}
      <div className="flex items-center justify-between border-t border-line/60 pt-3">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="overview-later-btn"
          onClick={onLater}
          className="text-ink-2 hover:text-ink"
        >
          <ClockIcon className="size-3.5" />
          <span>{t('wb.overview.later')}</span>
          <kbd className="ml-1 hidden rounded border border-line/80 bg-inset px-1 font-mono text-micro text-ink-3 sm:inline">
            L
          </kbd>
        </Button>
      </div>
    </div>
  );
}
