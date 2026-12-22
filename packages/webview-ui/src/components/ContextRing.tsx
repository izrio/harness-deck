/**
 * 上下文用量标识：与订阅用量（UsageBadge）保持同一设计语言（图标 + 百分比），
 * 随占用比例变色（70% 以上提醒，90% 以上警告），悬停或点击弹出 Popover 展示 token 明细与费用。
 */
import { useEffect, useRef, useState } from 'react';
import type { ContextDetail, RequestPerformance, TokenBreakdown } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { ScrollArea } from '@/components/ui/scroll-area';
import { cn } from '../lib/utils.ts';
import { HIGH_CONTEXT_WARN_THRESHOLD } from '../lib/contextCompact.ts';
import { useT } from '../i18n.ts';
import { ChartPieIcon, CollapseAllIcon, SlidersIcon, SpinnerIcon } from './icons.tsx';

/** 悬浮多久后弹出明细，避免扫过工具条时误弹。 */
const OPEN_DELAY = 250;
/** 移开后多久收起，留出从标识移到浮层内容的时间。 */
const CLOSE_DELAY = 250;

/** 仅当存在实际上下文用量（已用 token > 0，或无 token 明细时占比 > 0）时才展示上下文图标。 */
export function hasContextUsage(
  usage: number | undefined,
  tokens?: { readonly used: number; readonly window: number },
): boolean {
  if (usage === undefined || !Number.isFinite(usage)) return false;
  if (tokens) return Number.isFinite(tokens.used) && tokens.used > 0;
  return usage > 0;
}

/** 12345 → 12.3k，1048576 → 1.0M */
export function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(value);
}

/** 美元带 $，其他币种带代码；小额多留几位小数。 */
function formatCost(amount: number, currency: string): string {
  const body = amount >= 1 ? amount.toFixed(2) : amount.toFixed(4);
  return currency === 'USD' ? `$${body}` : `${body} ${currency}`;
}

/** 缓存命中比例：cacheRead / (input + cacheRead + cacheWrite) * 100。 */
export function cacheHitRate(b: TokenBreakdown): number | undefined {
  const totalInput = b.input + b.cacheRead + b.cacheWrite;
  if (totalInput <= 0 || b.cacheRead <= 0) return undefined;
  return (b.cacheRead / totalInput) * 100;
}

/** 格式化缓存比例：99.95% 及以上取整为 100%，其余保留 1 位小数。 */
export function formatCacheRate(pct: number): string {
  if (pct >= 99.95) return '100%';
  return `${pct.toFixed(1)}%`;
}

/** 格式化耗时（首字耗时等）：<1s 用 ms，<60s 用 1 位小数秒，其余用分秒。 */
export function formatDurationMs(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
  const totalSecs = Math.round(ms / 1_000);
  const mins = Math.floor(totalSecs / 60);
  const secs = totalSecs % 60;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

/** 格式化生成速度（tokens/s）。 */
export function formatSpeed(tokensPerSec: number): string {
  return `${tokensPerSec.toFixed(1)} tok/s`;
}

/** 图标 + 百分比，样式与 UsageBadge 对齐。 */
function ContextBadgeVisual({ percent }: { readonly percent: number }) {
  return (
    <>
      <ChartPieIcon className="size-3.5 shrink-0" aria-hidden="true" />
      <span>{percent}%</span>
    </>
  );
}

function breakdownTotal(b: TokenBreakdown): number {
  return b.input + b.cacheRead + b.cacheWrite + b.output;
}

function sameBreakdown(a: TokenBreakdown | undefined, b: TokenBreakdown | undefined): boolean {
  if (!a || !b) return false;
  return (
    a.input === b.input &&
    a.output === b.output &&
    a.cacheRead === b.cacheRead &&
    a.cacheWrite === b.cacheWrite &&
    (a.reasoning ?? 0) === (b.reasoning ?? 0)
  );
}

/**
 * 将 TokenBreakdown 拆分为互斥的五维构成：
 * Cache Read / Cache Write / Input / Output（纯文本）/ Reasoning（推理）。
 * 因 `b.output` 包含 `b.reasoning`，此处扣除 `reasoning` 以避免堆叠占比条重复计数。
 */
export function splitFiveDimensions(b: TokenBreakdown): {
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly input: number;
  readonly output: number;
  readonly reasoning: number;
} {
  const reasoning = Math.min(b.output, Math.max(0, b.reasoning ?? 0));
  const output = Math.max(0, b.output - reasoning);
  return {
    cacheRead: Math.max(0, b.cacheRead),
    cacheWrite: Math.max(0, b.cacheWrite),
    input: Math.max(0, b.input),
    output,
    reasoning,
  };
}

/** 一组用量的五段精密横向占比条：缓存读取 / 缓存写入 / 输入 / 输出 / 推理。 */
function BreakdownBar({ b }: { readonly b: TokenBreakdown }) {
  const t = useT();
  const dims = splitFiveDimensions(b);
  const segments = [
    { key: 'cacheRead', label: t('context.detail.cacheRead'), value: dims.cacheRead, className: 'bg-green/80' },
    { key: 'cacheWrite', label: t('context.detail.cacheWrite'), value: dims.cacheWrite, className: 'bg-orange/80' },
    { key: 'input', label: t('context.detail.input'), value: dims.input, className: 'bg-brand/80' },
    { key: 'output', label: t('context.detail.output'), value: dims.output, className: 'bg-ink/75' },
    { key: 'reasoning', label: t('context.detail.reasoningLabel'), value: dims.reasoning, colorVar: 'var(--effort-max)' },
  ].filter((s) => s.value > 0);
  const total = segments.reduce((sum, s) => sum + s.value, 0);
  if (total <= 0) return null;
  return (
    <div
      className="flex h-[4px] w-full gap-px overflow-hidden rounded-full bg-field"
      role="img"
      data-testid="context-detail-five-bar"
      aria-label={t('context.detail.barLabel', formatTokens(total))}
    >
      {segments.map((s) => (
        <span
          key={s.key}
          aria-hidden
          className={cn('h-full first:rounded-l-full last:rounded-r-full', s.className)}
          style={{
            width: `${(s.value / total) * 100}%`,
            ...(s.colorVar ? { backgroundColor: s.colorVar } : {}),
          }}
        />
      ))}
    </div>
  );
}

/** 一组用量的五维逐项数字（精致小圆点 + 数值；缓存命中率内联在缓存读取行旁）。 */
function BreakdownRows({
  b,
  cacheRateTestId = 'context-detail-cache-rate',
}: {
  readonly b: TokenBreakdown;
  readonly cacheRateTestId?: string;
}) {
  const t = useT();
  const rate = cacheHitRate(b);
  const dims = splitFiveDimensions(b);
  const rows: Array<{
    readonly key: string;
    readonly label: string;
    readonly value: number;
    readonly dot?: string;
    readonly colorVar?: string;
    readonly hint?: string;
    readonly hintTestId?: string;
  }> = [
    {
      key: 'cacheRead',
      label: t('context.detail.cacheRead'),
      value: dims.cacheRead,
      dot: 'bg-green/80',
      ...(rate !== undefined ? { hint: formatCacheRate(rate), hintTestId: cacheRateTestId } : {}),
    },
    { key: 'cacheWrite', label: t('context.detail.cacheWrite'), value: dims.cacheWrite, dot: 'bg-orange/80' },
    { key: 'input', label: t('context.detail.input'), value: dims.input, dot: 'bg-brand/80' },
    { key: 'output', label: t('context.detail.output'), value: dims.output, dot: 'bg-ink/75' },
    { key: 'reasoning', label: t('context.detail.reasoningLabel'), value: dims.reasoning, colorVar: 'var(--effort-max)' },
  ].filter((r) => r.value > 0);
  return (
    <div className="flex flex-col gap-1.5">
      {rows.map((r) => (
        <div key={r.key} className="flex min-w-0 items-baseline justify-between gap-2 text-caption leading-4">
          <span className="flex min-w-0 items-center gap-2">
            <span
              aria-hidden
              className={cn('size-1.5 shrink-0 rounded-full', r.dot)}
              style={r.colorVar ? { backgroundColor: r.colorVar } : undefined}
            />
            <span className="truncate text-ink-2">{r.label}</span>
            {r.hint ? (
              <span className="shrink-0 font-mono text-micro tabular-nums text-ink-4" data-testid={r.hintTestId}>
                {r.hint}
              </span>
            ) : null}
          </span>
          <span className="shrink-0 font-mono tabular-nums text-ink">{formatTokens(r.value)}</span>
        </div>
      ))}
    </div>
  );
}

/** 精密多列指标条：首字耗时（TTFT）、生成速度（tok/s）与费用合一，省去层叠横行。 */
function MetricsStrip({
  perf,
  cost,
}: {
  readonly perf?: RequestPerformance;
  readonly cost?: { readonly amount: number; readonly currency: string };
}) {
  const t = useT();
  const cells: Array<{ readonly key: string; readonly label: string; readonly value: string; readonly testId: string }> = [];
  if (perf?.ttftMs !== undefined) {
    cells.push({ key: 'ttft', label: t('context.detail.ttft'), value: formatDurationMs(perf.ttftMs), testId: 'context-detail-ttft' });
  }
  if (perf?.tokensPerSec !== undefined) {
    cells.push({ key: 'speed', label: t('context.detail.speed'), value: formatSpeed(perf.tokensPerSec), testId: 'context-detail-speed' });
  }
  if (cost) {
    cells.push({ key: 'cost', label: t('context.detail.cost'), value: formatCost(cost.amount, cost.currency), testId: 'context-detail-cost' });
  }
  if (cells.length === 0) return null;
  return (
    <div
      className="grid border-t border-line/60 pt-2.5"
      style={{ gridTemplateColumns: `repeat(${cells.length}, minmax(0, 1fr))` }}
      data-testid="context-detail-performance"
    >
      {cells.map((cell, idx) => (
        <div
          key={cell.key}
          className={cn(
            'flex min-w-0 flex-col gap-0.5',
            idx > 0 && 'border-l border-line/60 pl-2.5',
            idx < cells.length - 1 && 'pr-2',
          )}
        >
          <span className="truncate text-micro leading-3.5 text-ink-4">{cell.label}</span>
          <span className="truncate font-mono text-caption leading-4 font-medium tabular-nums text-ink" data-testid={cell.testId}>
            {cell.value}
          </span>
        </div>
      ))}
    </div>
  );
}

export function ContextRing({
  usage,
  tokens,
  detail,
  canCompact = false,
  compacting = false,
  compactDisabled = false,
  onCompact,
}: {
  usage: number;
  tokens?: { used: number; window: number };
  detail?: ContextDetail;
  canCompact?: boolean;
  compacting?: boolean;
  compactDisabled?: boolean;
  onCompact?: (instructions?: string) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [scope, setScope] = useState<'last' | 'session'>('last');
  const [focusExpanded, setFocusExpanded] = useState(false);
  const [focusInput, setFocusInput] = useState('');
  const openTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const percent = Math.round(usage * 100);
  const level = usage >= 0.9 ? 'high' : usage >= 0.7 ? 'medium' : 'low';
  const isHighWatermark = usage >= HIGH_CONTEXT_WARN_THRESHOLD;
  const title = tokens ? t('context.ring', percent, formatTokens(tokens.used), formatTokens(tokens.window)) : t('composer.context', percent);

  useEffect(
    () => () => {
      clearTimeout(openTimer.current);
      clearTimeout(closeTimer.current);
    },
    [],
  );

  if (!hasContextUsage(usage, tokens)) return null;

  const badgeClass = cn(
    'context-ring flex h-ctl-xs items-center gap-1.5 rounded-control px-2 text-body-sm leading-4 font-medium tabular-nums transition-colors duration-150 @max-[480px]/composer:gap-1 @max-[480px]/composer:px-1.5',
    level === 'high' ? 'text-red' : level === 'medium' ? 'text-orange' : 'text-ink-2',
  );

  const showCompactAction = Boolean(canCompact && onCompact);
  if (!detail && !tokens && !showCompactAction) {
    return (
      <span className={badgeClass} title={title} role="img" aria-label={title} data-testid="context-ring">
        <ContextBadgeVisual percent={percent} />
      </span>
    );
  }

  const triggerCompact = () => {
    if (!onCompact || compactDisabled || compacting) return;
    const trimmed = focusInput.trim();
    onCompact(trimmed || undefined);
    setFocusInput('');
    clearTimers();
    setOpen(false);
  };

  const clearTimers = () => {
    clearTimeout(openTimer.current);
    clearTimeout(closeTimer.current);
  };
  const enter = () => {
    clearTimeout(closeTimer.current);
    if (!open) openTimer.current = setTimeout(() => setOpen(true), OPEN_DELAY);
  };
  const leave = () => {
    clearTimeout(openTimer.current);
    closeTimer.current = setTimeout(() => setOpen(false), CLOSE_DELAY);
  };
  const toggle = (next: boolean) => {
    clearTimers();
    setOpen(next);
  };

  const barColor = level === 'high' ? 'bg-red' : level === 'medium' ? 'bg-orange' : 'bg-ink/75';
  const clampedPercent = Math.min(100, Math.max(0, percent));
  // 首轮请求时「最近一次请求」与「本会话累计」完全相同，只展示一节避免重复。
  const deduplicated = sameBreakdown(detail?.lastRequest, detail?.session);
  const hasBothScopes = Boolean(detail?.lastRequest && detail?.session && !deduplicated);
  const activeScope: 'last' | 'session' = hasBothScopes
    ? scope
    : detail?.session
      ? 'session'
      : 'last';
  const activeBreakdown = activeScope === 'last' ? detail?.lastRequest : detail?.session;
  const showFocusInput = isHighWatermark || focusExpanded;

  return (
    <Popover open={open} onOpenChange={toggle}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn(badgeClass, 'hover:bg-hover')}
          aria-label={title}
          title={title}
          data-testid="context-ring"
          onPointerEnter={enter}
          onPointerLeave={leave}
          onClick={() => clearTimeout(openTimer.current)}
        >
          <ContextBadgeVisual percent={percent} />
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="end"
        sideOffset={6}
        aria-label={t('context.detail.title')}
        className="w-[276px] max-w-[calc(100vw-24px)] overflow-hidden rounded-xl p-0 shadow-overlay"
        data-testid="context-detail-popover"
        onOpenAutoFocus={(event) => event.preventDefault()}
        onPointerEnter={() => clearTimeout(closeTimer.current)}
        onPointerLeave={leave}
      >
        <ScrollArea className="max-h-[calc(var(--radix-popover-content-available-height)-8px)]">
          <div className="flex flex-col gap-3 px-3.5 py-3" data-testid="context-detail">
            <header className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-micro font-medium tracking-wider uppercase text-ink-4">
                  {t('context.detail.title')}
                </span>
                {tokens ? (
                  <span className="font-mono text-micro leading-4 tabular-nums text-ink-3">
                    {formatTokens(tokens.used)} / {formatTokens(tokens.window)} tokens
                  </span>
                ) : null}
              </div>
              <div className="flex items-baseline justify-between gap-2">
                <span
                  className={cn(
                    'font-mono text-title leading-none font-semibold tracking-tight tabular-nums',
                    level === 'high' ? 'text-red' : level === 'medium' ? 'text-orange' : 'text-ink',
                  )}
                >
                  {percent}%
                </span>
                {hasBothScopes ? (
                  <div
                    role="tablist"
                    aria-label={t('context.detail.title')}
                    data-testid="context-scope-tabs"
                    className="inline-flex items-center rounded-lg bg-field/80 p-0.5 text-micro"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeScope === 'last'}
                      data-testid="context-scope-last"
                      onClick={() => setScope('last')}
                      className={cn(
                        'rounded-md px-2 py-0.5 leading-4 transition-colors',
                        activeScope === 'last' ? 'bg-surface font-medium text-ink shadow-2xs' : 'text-ink-3 hover:text-ink',
                      )}
                    >
                      {t('context.detail.lastShort')}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeScope === 'session'}
                      data-testid="context-scope-session"
                      onClick={() => setScope('session')}
                      className={cn(
                        'rounded-md px-2 py-0.5 leading-4 transition-colors',
                        activeScope === 'session' ? 'bg-surface font-medium text-ink shadow-2xs' : 'text-ink-3 hover:text-ink',
                      )}
                    >
                      {t('context.detail.sessionShort')}
                    </button>
                  </div>
                ) : null}
              </div>
              <div className="mt-0.5 h-[3px] w-full overflow-hidden rounded-full bg-field">
                <div className={cn('h-full rounded-full transition-[width] duration-300', barColor)} style={{ width: `${clampedPercent}%` }} />
              </div>
            </header>

            {activeBreakdown ? (
              <section className="flex flex-col gap-2 border-t border-line/60 pt-2.5">
                <div className="flex items-baseline justify-between gap-2 text-caption leading-4">
                  <span className="min-w-0 truncate text-ink-3">
                    {activeScope === 'last' ? t('context.detail.last') : t('context.detail.session')}
                    {activeScope === 'session' && detail?.requests ? (
                      <span className="ml-1.5 text-micro text-ink-4">{t('context.detail.requests', detail.requests)}</span>
                    ) : null}
                  </span>
                  <span className="shrink-0 font-mono text-caption tabular-nums text-ink-2">
                    {formatTokens(breakdownTotal(activeBreakdown))}
                  </span>
                </div>
                <BreakdownBar b={activeBreakdown} />
                <BreakdownRows
                  b={activeBreakdown}
                  cacheRateTestId={activeScope === 'session' && hasBothScopes ? 'context-detail-session-cache-rate' : 'context-detail-cache-rate'}
                />
              </section>
            ) : null}

            <MetricsStrip
              {...(detail?.performance ? { perf: detail.performance } : {})}
              {...(detail?.cost ? { cost: detail.cost } : {})}
            />

            {showCompactAction ? (
              <div className="flex flex-col gap-2 border-t border-line/60 pt-2.5" data-testid="context-compact-section">
                {showFocusInput ? (
                  <Input
                    size="xs"
                    value={focusInput}
                    disabled={compactDisabled || compacting}
                    onChange={(event) => setFocusInput(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                        event.preventDefault();
                        triggerCompact();
                      }
                    }}
                    placeholder={t('context.compact.placeholder')}
                    aria-label={t('context.compact.placeholder')}
                    data-testid="context-compact-focus-input"
                  />
                ) : null}
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    variant={isHighWatermark ? 'default' : 'secondary'}
                    disabled={compactDisabled || compacting}
                    title={compactDisabled ? t('context.compact.disabledHint') : t('context.compact.action')}
                    data-testid="context-compact-btn"
                    className="flex-1 justify-center gap-1.5"
                    onClick={triggerCompact}
                  >
                    {compacting ? <SpinnerIcon className="size-3" /> : <CollapseAllIcon className="size-3" />}
                    <span>{compacting ? t('context.compact.running') : t('context.compact.action')}</span>
                  </Button>
                  {!isHighWatermark ? (
                    <Button
                      type="button"
                      size="icon-xs"
                      variant={focusExpanded ? 'secondary' : 'ghost'}
                      disabled={compactDisabled || compacting}
                      aria-label={t('context.compact.focusToggle')}
                      title={t('context.compact.focusToggle')}
                      data-testid="context-compact-focus-toggle"
                      className="shrink-0 text-ink-3 hover:text-ink"
                      onClick={() => setFocusExpanded((v) => !v)}
                    >
                      <SlidersIcon className="size-3" />
                    </Button>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>
        </ScrollArea>
      </PopoverContent>
    </Popover>
  );
}
