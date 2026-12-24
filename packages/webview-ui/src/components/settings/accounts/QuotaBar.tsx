import type { QuotaWindowView } from '@harness-deck/shared';
import { useT } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import { ClockIcon } from '../../icons.tsx';
import {
  estimateWindowElapsedPercent,
  formatQuotaLabel,
  formatQuotaValue,
  formatResetCountdown,
  quotaToneClasses,
  type AggregateQuotaWindow,
} from './accountUtils.ts';

function QuotaTrack({
  remainingPercent,
  severity,
  elapsedPercent,
  compact = false,
  fixedWidth = false,
  elapsedTitle,
}: {
  readonly remainingPercent: number;
  readonly severity?: QuotaWindowView['severity'];
  readonly elapsedPercent?: number;
  readonly compact?: boolean;
  readonly fixedWidth?: boolean;
  readonly elapsedTitle?: string;
}) {
  const pct = Math.max(0, Math.min(100, Math.round(remainingPercent)));
  const tone = quotaToneClasses(pct, severity);

  return (
    <div
      data-slot="quota-track"
      className={cn(
        'relative rounded-full bg-line/75 dark:bg-hover-2/80',
        compact ? 'h-[3px]' : 'h-1',
        fixedWidth ? 'w-24 shrink-0' : 'w-full',
      )}
    >
      <div
        data-slot="quota-fill"
        className={cn('h-full rounded-full transition-[width] duration-300', tone.bar)}
        style={{ width: `${pct}%` }}
      />
      {elapsedPercent !== undefined ? (
        <span
          data-slot="quota-elapsed-tick"
          aria-hidden="true"
          title={elapsedTitle}
          className="pointer-events-none absolute -top-0.5 -bottom-0.5 w-px -translate-x-1/2 rounded-full bg-ink-3/85 dark:bg-ink-2/75"
          style={{ left: `${elapsedPercent}%` }}
        />
      ) : null}
    </div>
  );
}

/**
 * Magpie 风格 4px 精细水平配额条：
 * - `inline`：用于分组池账号行内（标签 + 百分比/积分数 + 水平条 + 时间消耗刻度 + 重置倒计时）
 * - `table`：用于紧凑配额表格列（固定 96px 等宽轨道 + 右侧数值 + 下方重置倒计时，纵向严格对齐）
 */
export function QuotaBar({
  window: win,
  variant = 'inline',
  testId,
  showWindowLabel = true,
}: {
  readonly window: QuotaWindowView;
  readonly variant?: 'inline' | 'table';
  readonly testId?: string;
  readonly showWindowLabel?: boolean;
}) {
  const t = useT();
  const pct = Math.max(0, Math.min(100, Math.round(win.remainingPercent)));
  const tone = quotaToneClasses(pct, win.severity);
  const label = formatQuotaLabel(win, t);
  const valueText = formatQuotaValue(win, t);
  const resetLabel = formatResetCountdown(win.resetsAt, t);
  const elapsed = estimateWindowElapsedPercent(win);
  const elapsedTitle = elapsed !== undefined ? t('settings.accounts.quotaElapsedHint', elapsed) : undefined;
  const hasExplicitAmount = win.remainingAmount !== undefined;

  if (variant === 'table') {
    return (
      <div data-testid={testId} data-slot="quota-bar" className="flex flex-col gap-1">
        <div className="flex items-center gap-2">
          <QuotaTrack
            remainingPercent={pct}
            severity={win.severity}
            elapsedPercent={elapsed}
            elapsedTitle={elapsedTitle}
            fixedWidth
          />
          <span className={cn('font-mono text-caption font-semibold tabular-nums', tone.text)}>
            {hasExplicitAmount ? valueText : `${pct}%`}
          </span>
          {!hasExplicitAmount ? <span className="sr-only">{valueText}</span> : null}
        </div>
        <div className="flex items-center gap-1.5 text-micro leading-3.5 text-ink-3 tabular-nums">
          {showWindowLabel && win.label ? (
            <span className="max-w-28 truncate text-ink-2/85" title={label}>
              {win.label}
            </span>
          ) : null}
          {showWindowLabel && win.label && resetLabel ? <span aria-hidden="true">·</span> : null}
          {resetLabel ? (
            <span className="truncate" title={elapsedTitle}>
              {resetLabel}
            </span>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid={testId}
      data-slot="quota-bar"
      className="flex min-w-0 flex-col gap-1 overflow-hidden"
      title={elapsedTitle}
    >
      <div className="flex min-w-0 items-baseline justify-between gap-1.5">
        <span className="min-w-0 truncate text-caption font-medium text-ink-2" title={label}>
          {label}
        </span>
        <span
          className={cn(
            'shrink-0 whitespace-nowrap font-mono font-semibold tabular-nums',
            hasExplicitAmount ? 'text-micro' : 'text-caption',
            tone.text,
          )}
          title={valueText}
        >
          {hasExplicitAmount ? valueText : `${pct}%`}
        </span>
        {!hasExplicitAmount ? <span className="sr-only">{valueText}</span> : null}
      </div>
      <QuotaTrack
        remainingPercent={pct}
        severity={win.severity}
        elapsedPercent={elapsed}
        elapsedTitle={elapsedTitle}
      />
      {resetLabel ? (
        <span
          className="inline-flex min-w-0 items-center gap-0.5 text-micro leading-3.5 text-ink-3 tabular-nums"
          title={resetLabel}
        >
          <ClockIcon className="size-2.5 shrink-0 opacity-75" />
          <span className="truncate">{resetLabel}</span>
        </span>
      ) : null}
    </div>
  );
}

/** Magpie `.quota-all` 风格的分组池合并余量细条。 */
export function AggregateQuotaPill({ window: win }: { readonly window: AggregateQuotaWindow }) {
  const tone = quotaToneClasses(win.remainingPercent, win.severity);
  return (
    <div
      data-slot="quota-aggregate-item"
      className="flex min-w-0 items-center gap-2"
    >
      <span className="shrink-0 text-micro text-ink-2">{win.label}</span>
      <span className={cn('shrink-0 font-mono text-micro font-semibold tabular-nums', tone.text)}>
        {win.remainingPercent}%
      </span>
      <div className="w-16 shrink-0">
        <QuotaTrack remainingPercent={win.remainingPercent} severity={win.severity} compact />
      </div>
    </div>
  );
}
