/**
 * 设置 -> Agent -> 服务商：本地持久化用量与费用账本面板。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { UsageBreakdownRow, UsageLedgerRange } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useT } from '../../../i18n.ts';
import { copyTextToClipboard } from '../../../lib/clipboard.ts';
import { cn } from '../../../lib/utils.ts';
import { useView } from '../../../store.ts';
import { postToHost } from '../../../vscode.ts';
import { AlertTriangleIcon, CoinsIcon, DownloadIcon, RefreshIcon, TrashIcon } from '../../icons.tsx';

type BreakdownTab = 'byModel' | 'byProvider' | 'byBackend' | 'byProject';

const RANGES: readonly UsageLedgerRange[] = ['24h', '7d', '30d', 'all'];

let usageReqSeq = 1;

function formatUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '$0.00';
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2).replace(/\.?0+$/u, '')}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1).replace(/\.0$/u, '')}k`;
  return String(Math.round(tokens));
}

function formatPercent(rate: number): string {
  if (!Number.isFinite(rate) || rate <= 0) return '0%';
  return `${(rate * 100).toFixed(1).replace(/\.0$/u, '')}%`;
}

function parseBudgetInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return parsed;
}

function rowTotalTokens(row: UsageBreakdownRow): number {
  return (
    row.inputTokens +
    row.outputTokens +
    row.cacheReadTokens +
    row.cacheWriteTokens +
    row.reasoningTokens
  );
}

function rowCacheHitRate(row: UsageBreakdownRow): number {
  const denom = row.inputTokens + row.cacheReadTokens + row.cacheWriteTokens;
  if (denom <= 0) return 0;
  return row.cacheReadTokens / denom;
}

function pickAxisIndices(length: number): number[] {
  if (length <= 0) return [];
  if (length <= 4) {
    return Array.from({ length }, (_, i) => i);
  }
  const indices = [
    0,
    Math.round((length - 1) / 3),
    Math.round(((length - 1) * 2) / 3),
    length - 1,
  ];
  return Array.from(new Set(indices));
}

export function UsageLedgerSection() {
  const t = useT();
  const summary = useView((s) => s.providers.usageSummary);
  const providers = useView((s) => s.providers.items);
  const csvResult = useView((s) => s.usageCsvExportResult);

  const providerRateById = useMemo(() => {
    const map = new Map<string, number>();
    for (const p of providers) {
      if (p.priceRate !== undefined && Number.isFinite(p.priceRate) && p.priceRate !== 1) {
        map.set(p.id, Number(p.priceRate.toFixed(2)));
      }
    }
    return map;
  }, [providers]);

  const [range, setRange] = useState<UsageLedgerRange>(summary?.range ?? '7d');
  const [breakdownTab, setBreakdownTab] = useState<BreakdownTab>('byModel');
  const [dailyBudget, setDailyBudget] = useState(
    summary?.budget?.dailyUsd !== undefined ? String(summary.budget.dailyUsd) : '',
  );
  const [monthlyBudget, setMonthlyBudget] = useState(
    summary?.budget?.monthlyUsd !== undefined ? String(summary.budget.monthlyUsd) : '',
  );
  const [pendingExportId, setPendingExportId] = useState<number | undefined>();
  const handledExportRef = useRef<number>(-1);

  useEffect(() => {
    if (summary?.range) {
      setRange(summary.range);
    }
  }, [summary?.range]);

  useEffect(() => {
    setDailyBudget(summary?.budget?.dailyUsd !== undefined ? String(summary.budget.dailyUsd) : '');
    setMonthlyBudget(summary?.budget?.monthlyUsd !== undefined ? String(summary.budget.monthlyUsd) : '');
  }, [summary?.budget?.dailyUsd, summary?.budget?.monthlyUsd]);

  useEffect(() => {
    if (!csvResult || csvResult.requestId !== pendingExportId) return;
    if (handledExportRef.current === csvResult.requestId) return;
    handledExportRef.current = csvResult.requestId;
    setPendingExportId(undefined);

    if (!csvResult.csv) return;
    let downloaded = false;
    if (
      typeof URL !== 'undefined' &&
      typeof URL.createObjectURL === 'function' &&
      typeof document !== 'undefined' &&
      document.body
    ) {
      try {
        const blob = new Blob([csvResult.csv], { type: 'text/csv;charset=utf-8' });
        const objectUrl = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = objectUrl;
        anchor.download = `halo-usage-${range}.csv`;
        anchor.style.display = 'none';
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        if (typeof URL.revokeObjectURL === 'function') {
          URL.revokeObjectURL(objectUrl);
        }
        downloaded = true;
      } catch {
        downloaded = false;
      }
    }
    if (!downloaded) {
      void copyTextToClipboard(csvResult.csv);
    }
  }, [csvResult, pendingExportId, range]);

  const requestSummary = (targetRange: UsageLedgerRange) => {
    postToHost({
      type: 'fetchUsageSummary',
      payload: { requestId: usageReqSeq++, range: targetRange },
    });
  };

  const handleRangeChange = (next: string) => {
    const nextRange = next as UsageLedgerRange;
    setRange(nextRange);
    requestSummary(nextRange);
  };

  const handleExportCsv = () => {
    const requestId = usageReqSeq++;
    setPendingExportId(requestId);
    postToHost({
      type: 'exportUsageCsv',
      payload: { requestId, range },
    });
  };

  const handleClear = () => {
    postToHost({ type: 'clearUsageLedger', payload: {} });
  };

  const handleSaveBudget = () => {
    postToHost({
      type: 'setUsageBudget',
      payload: {
        dailyUsd: parseBudgetInput(dailyBudget),
        monthlyUsd: parseBudgetInput(monthlyBudget),
      },
    });
  };

  const totalTokens = summary
    ? summary.totalInputTokens +
      summary.totalOutputTokens +
      summary.totalCacheReadTokens +
      summary.totalCacheWriteTokens +
      summary.totalReasoningTokens
    : 0;

  const byDay = summary?.byDay ?? [];
  const maxDayTokens = useMemo(() => {
    let max = 0;
    for (const day of byDay) {
      const total = Math.max(0, day.inputTokens) + Math.max(0, day.cacheReadTokens) + Math.max(0, day.outputTokens);
      if (total > max) max = total;
    }
    return max;
  }, [byDay]);

  const axisLabels = useMemo(() => {
    const indices = pickAxisIndices(byDay.length);
    return indices.map((idx) => ({
      idx,
      date: byDay[idx]?.date ?? '',
    }));
  }, [byDay]);

  const savedMonthlyLimit = summary?.budget?.monthlyUsd;
  const monthRatio =
    savedMonthlyLimit !== undefined && savedMonthlyLimit > 0
      ? (summary?.monthCostUsd ?? 0) / savedMonthlyLimit
      : 0;

  const activeRows: readonly UsageBreakdownRow[] = summary ? summary[breakdownTab] : [];

  const rangeLabel = (r: UsageLedgerRange) => {
    switch (r) {
      case '24h':
        return t('settings.usage.range.24h');
      case '7d':
        return t('settings.usage.range.7d');
      case '30d':
        return t('settings.usage.range.30d');
      case 'all':
        return t('settings.usage.range.all');
    }
  };

  const breakdownLabel = (tab: BreakdownTab) => {
    switch (tab) {
      case 'byModel':
        return t('settings.usage.tabModel');
      case 'byProvider':
        return t('settings.usage.tabProvider');
      case 'byBackend':
        return t('settings.usage.tabBackend');
      case 'byProject':
        return t('settings.usage.tabProject');
    }
  };

  return (
    <div className="flex flex-col gap-4" data-testid="settings-usage-ledger">
      {/* 顶部时间范围与操作栏 */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <Tabs value={range} onValueChange={handleRangeChange}>
          <TabsList
            className="rounded-lg bg-field/70 p-0.5 group-data-[orientation=horizontal]/tabs:h-ctl-sm dark:bg-surface/80"
            data-testid="usage-range-tabs"
          >
            {RANGES.map((r) => (
              <TabsTrigger
                key={r}
                value={r}
                data-testid={`usage-range-${r}`}
                className="px-2.5 text-caption"
              >
                {rangeLabel(r)}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>

        <div className="flex flex-wrap items-center gap-2">
          <span className="text-body-sm font-semibold text-ink tabular-nums">
            {t('settings.usage.estimateLabel', formatUsd(summary?.totalCostUsd ?? 0))}
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="usage-export-csv-btn"
            onClick={handleExportCsv}
          >
            <DownloadIcon className="size-3.5" />
            <span>{t('settings.usage.exportCsv')}</span>
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="usage-refresh-btn"
            onClick={() => requestSummary(range)}
          >
            <RefreshIcon className="size-3.5" />
            <span>{t('settings.usage.refresh')}</span>
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="text-destructive hover:text-destructive"
            data-testid="usage-clear-btn"
            onClick={handleClear}
          >
            <TrashIcon className="size-3.5" />
            <span>{t('settings.usage.clear')}</span>
          </Button>
        </div>
      </div>

      {/* 预算超限告警条 */}
      {summary?.budgetAlert ? (
        <div
          role="alert"
          data-testid="usage-budget-alert"
          className="flex items-center gap-2 rounded-xl bg-red-tint px-3.5 py-2.5 text-body-sm font-medium text-destructive ring-1 ring-inset ring-red/25"
        >
          <AlertTriangleIcon className="size-4 shrink-0" />
          <span>
            {summary.budgetAlert === 'daily'
              ? t('settings.usage.budgetAlertDaily')
              : t('settings.usage.budgetAlertMonthly')}
          </span>
        </div>
      ) : null}

      {/* Magpie 标志性单卡 4 列等分 KPI 汇总卡 */}
      <Card className="gap-0 overflow-hidden rounded-2xl border border-line/75 bg-surface py-0 shadow-none dark:bg-surface/85">
        <div
          className="grid grid-cols-2 sm:grid-cols-4 sm:divide-x sm:divide-line/55"
          data-testid="usage-metrics-grid"
        >
          <div
            data-testid="usage-metric-tokens"
            className="flex min-w-0 flex-col gap-1 border-r border-b border-line/55 px-4 py-4 sm:border-r-0 sm:border-b-0"
          >
            <span className="text-title leading-tight font-semibold tracking-tight text-ink tabular-nums">
              {formatCompactTokens(totalTokens)}
            </span>
            <span className="text-caption font-medium text-ink-2">
              {t('settings.usage.tokens')}
            </span>
            <span className="truncate font-mono text-micro text-ink-3 tabular-nums">
              {t(
                'settings.usage.tokensSplit',
                formatCompactTokens(summary?.totalInputTokens ?? 0),
                formatCompactTokens(summary?.totalOutputTokens ?? 0),
              )}
            </span>
          </div>

          <div
            data-testid="usage-metric-cache-hit"
            className="flex min-w-0 flex-col gap-1 border-b border-line/55 px-4 py-4 sm:border-b-0"
          >
            <span className="text-title leading-tight font-semibold tracking-tight text-ink tabular-nums">
              {formatPercent(summary?.cacheHitRate ?? 0)}
            </span>
            <span className="text-caption font-medium text-ink-2">
              {t('settings.usage.cacheHit')}
            </span>
            <span className="truncate font-mono text-micro text-ink-3 tabular-nums">
              {t(
                'settings.usage.cacheReadSub',
                formatCompactTokens(summary?.totalCacheReadTokens ?? 0),
              )}
            </span>
          </div>

          <div
            data-testid="usage-metric-requests"
            className="flex min-w-0 flex-col gap-1 border-r border-line/55 px-4 py-4 sm:border-r-0"
          >
            <span className="text-title leading-tight font-semibold tracking-tight text-ink tabular-nums">
              {summary?.totalRequests ?? 0}
            </span>
            <span className="text-caption font-medium text-ink-2">
              {t('settings.usage.requests')}
            </span>
            <span className="truncate font-mono text-micro text-ink-3 tabular-nums">
              {t('settings.usage.providersSub', summary?.byProvider.length ?? 0)}
            </span>
          </div>

          <div
            data-testid="usage-metric-cost"
            className="flex min-w-0 flex-col gap-1 px-4 py-4"
          >
            <span className="text-title leading-tight font-semibold tracking-tight text-ink tabular-nums">
              {formatUsd(summary?.totalCostUsd ?? 0)}
            </span>
            <span className="text-caption font-medium text-ink-2">
              {t('settings.usage.totalCost')}
            </span>
            <span className="truncate font-mono text-micro text-ink-3 tabular-nums">
              {t(
                'settings.usage.todayMonth',
                formatUsd(summary?.todayCostUsd ?? 0),
                formatUsd(summary?.monthCostUsd ?? 0),
              )}
            </span>
          </div>
        </div>
      </Card>

      {/* 每日堆叠 Token 趋势柱状图 */}
      <Card
        data-testid="usage-daily-chart"
        className="gap-3 overflow-hidden rounded-2xl border border-line/75 bg-surface p-4 shadow-none dark:bg-surface/85"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="text-caption font-medium text-ink-2">
            {t('settings.usage.dailyChartTitle')}
          </span>
          {byDay.length > 0 ? (
            <span className="font-mono text-micro text-ink-3 tabular-nums">
              {formatCompactTokens(maxDayTokens)}
            </span>
          ) : null}
        </div>

        {byDay.length > 0 ? (
          <div className="flex flex-col gap-1.5">
            <div
              className={cn(
                'flex h-32 items-end border-b border-line/55',
                byDay.length > 24 ? 'gap-0.5' : 'gap-1.5',
              )}
            >
              {byDay.map((day) => {
                const baseTokens = Math.max(0, day.inputTokens) + Math.max(0, day.cacheReadTokens);
                const outTokens = Math.max(0, day.outputTokens);
                const total = baseTokens + outTokens;
                const totalPct = maxDayTokens > 0 ? (total / maxDayTokens) * 100 : 0;
                const outSharePct = total > 0 ? (outTokens / total) * 100 : 0;
                return (
                  <div
                    key={day.date}
                    title={t(
                      'settings.usage.dayTooltip',
                      day.date,
                      formatCompactTokens(total),
                      day.requests,
                      formatUsd(day.costUsd),
                    )}
                    className="flex h-full min-w-0 max-w-12 flex-1 flex-col justify-end"
                  >
                    {total > 0 ? (
                      <div
                        className="flex w-full flex-col justify-end overflow-hidden rounded-t-[2px]"
                        style={{ height: `${Math.max(4, totalPct)}%` }}
                      >
                        {outTokens > 0 ? (
                          <div
                            className="w-full shrink-0 rounded-t-xs bg-brand"
                            style={{
                              height: `${outSharePct}%`,
                              minHeight: '2px',
                            }}
                          />
                        ) : null}
                        {baseTokens > 0 ? (
                          <div className="min-h-0 w-full flex-1 rounded-b-xs bg-brand/30 dark:bg-brand/40" />
                        ) : null}
                      </div>
                    ) : (
                      <div className="h-0.5 w-full rounded-t-xs bg-field dark:bg-hover-2/60" />
                    )}
                  </div>
                );
              })}
            </div>
            <div className="flex items-center justify-between text-micro font-mono text-ink-3 tabular-nums">
              {axisLabels.map((item) => (
                <span key={`${item.idx}-${item.date}`}>{item.date}</span>
              ))}
            </div>
          </div>
        ) : (
          <div className="py-6 text-center text-caption text-ink-3">
            {t('settings.usage.dailyChartEmpty')}
          </div>
        )}
      </Card>

      {/* 紧凑行内费用预算告警条 */}
      <Card className="flex flex-row flex-wrap items-center justify-between gap-3 rounded-2xl border border-line/75 bg-surface px-4 py-3 shadow-none dark:bg-surface/85">
        <div className="flex items-center gap-2 text-body-sm font-medium text-ink">
          <CoinsIcon className="size-4 shrink-0 text-ink-3" />
          <span>{t('settings.usage.budgetTitle')}</span>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2">
            <span className="whitespace-nowrap text-caption text-ink-2">
              {t('settings.usage.budgetDailyShort')}
            </span>
            <Input
              size="sm"
              type="number"
              min={0}
              step="0.5"
              placeholder="10"
              data-testid="usage-budget-daily"
              className="w-24 font-mono text-body-sm tabular-nums"
              value={dailyBudget}
              onChange={(e) => setDailyBudget(e.target.value)}
            />
          </label>

          <label className="flex items-center gap-2">
            <span className="whitespace-nowrap text-caption text-ink-2">
              {t('settings.usage.budgetMonthlyShort')}
            </span>
            <Input
              size="sm"
              type="number"
              min={0}
              step="1"
              placeholder="100"
              data-testid="usage-budget-monthly"
              className="w-24 font-mono text-body-sm tabular-nums"
              value={monthlyBudget}
              onChange={(e) => setMonthlyBudget(e.target.value)}
            />
          </label>

          {savedMonthlyLimit !== undefined && savedMonthlyLimit > 0 ? (
            <div className="flex items-center gap-2">
              <span className="whitespace-nowrap text-micro font-medium text-ink-2 tabular-nums">
                {t('settings.usage.budgetMonthUsed', formatPercent(monthRatio))}
              </span>
              <span
                aria-hidden="true"
                className="flex h-1.5 w-20 overflow-hidden rounded-full bg-field dark:bg-page"
              >
                <span
                  className={cn(
                    'h-full rounded-full transition-all',
                    monthRatio >= 1 ? 'bg-destructive' : 'bg-brand',
                  )}
                  style={{ width: `${Math.min(100, Math.max(0, monthRatio * 100))}%` }}
                />
              </span>
            </div>
          ) : null}

          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="usage-budget-save"
            onClick={handleSaveBudget}
          >
            {t('settings.usage.budgetSave')}
          </Button>
        </div>
      </Card>

      {/* 四维度明细表格卡片 */}
      <Card className="gap-0 overflow-hidden rounded-2xl border border-line/75 bg-surface py-0 shadow-none dark:bg-surface/85">
        <div className="border-b border-line/55 px-4 py-3">
          <Tabs value={breakdownTab} onValueChange={(v) => setBreakdownTab(v as BreakdownTab)}>
            <TabsList
              className="rounded-lg bg-field/70 p-0.5 group-data-[orientation=horizontal]/tabs:h-ctl-sm dark:bg-page/60"
              data-testid="usage-breakdown-tabs"
            >
              <TabsTrigger value="byModel" className="px-2.5 text-caption" data-testid="usage-tab-model">
                {t('settings.usage.tabModel')}
              </TabsTrigger>
              <TabsTrigger value="byProvider" className="px-2.5 text-caption" data-testid="usage-tab-provider">
                {t('settings.usage.tabProvider')}
              </TabsTrigger>
              <TabsTrigger value="byBackend" className="px-2.5 text-caption" data-testid="usage-tab-backend">
                {t('settings.usage.tabBackend')}
              </TabsTrigger>
              <TabsTrigger value="byProject" className="px-2.5 text-caption" data-testid="usage-tab-project">
                {t('settings.usage.tabProject')}
              </TabsTrigger>
            </TabsList>
          </Tabs>
        </div>

        {activeRows.length === 0 ? (
          <div
            data-testid="usage-breakdown-empty"
            className="px-4 py-8 text-center text-caption text-ink-3"
          >
            {t('settings.usage.empty')}
          </div>
        ) : (
          <Table data-testid="usage-breakdown-table" className="text-caption">
            <TableHeader>
              <TableRow className="border-line/55 hover:bg-transparent">
                <TableHead className="px-4 text-left text-micro font-medium text-ink-3">
                  {breakdownLabel(breakdownTab)}
                </TableHead>
                <TableHead className="px-4 text-right text-micro font-medium text-ink-3">
                  {t('settings.usage.requests')}
                </TableHead>
                <TableHead className="px-4 text-right text-micro font-medium text-ink-3">
                  {t('settings.usage.tokens')}
                </TableHead>
                <TableHead className="px-4 text-right text-micro font-medium text-ink-3">
                  {t('settings.usage.cacheHit')}
                </TableHead>
                <TableHead className="px-4 text-right text-micro font-medium text-ink-3">
                  {t('settings.usage.totalCost')}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {activeRows.map((row) => (
                <TableRow
                  key={row.key}
                  data-testid={`usage-row-${breakdownTab}-${row.key}`}
                  className="border-line/40 hover:bg-field/45 dark:hover:bg-page/40"
                >
                  <TableCell
                    className="max-w-60 truncate px-4 py-2.5 font-medium text-ink"
                    title={row.label}
                  >
                    <span className="inline-flex max-w-full items-center gap-1.5">
                      <span className="truncate">{row.label}</span>
                      {breakdownTab === 'byProvider' && providerRateById.has(row.key) ? (
                        <span className="shrink-0 rounded-md bg-green-tint px-1.5 py-0 font-mono text-micro text-green tabular-nums">
                          {t('settings.providers.gov.priceRateBadge', providerRateById.get(row.key)!)}
                        </span>
                      ) : null}
                    </span>
                  </TableCell>
                  <TableCell className="px-4 py-2.5 text-right font-mono text-ink-2 tabular-nums">
                    {row.requests}
                  </TableCell>
                  <TableCell className="px-4 py-2.5 text-right font-mono text-ink-2 tabular-nums">
                    {formatCompactTokens(rowTotalTokens(row))}
                  </TableCell>
                  <TableCell className="px-4 py-2.5 text-right font-mono text-ink-2 tabular-nums">
                    {formatPercent(rowCacheHitRate(row))}
                  </TableCell>
                  <TableCell className="px-4 py-2.5 text-right font-mono font-medium text-ink tabular-nums">
                    {formatUsd(row.costUsd)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Card>
    </div>
  );
}
