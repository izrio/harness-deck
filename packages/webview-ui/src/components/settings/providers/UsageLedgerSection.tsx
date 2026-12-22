/**
 * 设置 -> Agent -> 服务商：本地持久化用量与费用账本面板。
 */
import { useEffect, useRef, useState } from 'react';
import type { UsageBreakdownRow, UsageLedgerRange } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useT } from '../../../i18n.ts';
import { copyTextToClipboard } from '../../../lib/clipboard.ts';
import { useView } from '../../../store.ts';
import { postToHost } from '../../../vscode.ts';
import { AlertTriangleIcon, CoinsIcon, DownloadIcon, RefreshIcon, TrashIcon } from '../../icons.tsx';
import { SettingsSection } from '../SettingsSection.tsx';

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

export function UsageLedgerSection() {
  const t = useT();
  const summary = useView((s) => s.providers.usageSummary);
  const csvResult = useView((s) => s.usageCsvExportResult);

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
    <SettingsSection
      title={t('settings.usage.title')}
      testId="settings-usage-ledger"
      actions={
        <div className="flex flex-wrap items-center gap-1.5">
          <Tabs value={range} onValueChange={handleRangeChange}>
            <TabsList
              className="h-ctl-xs rounded-lg bg-field/70 p-0.5 dark:bg-surface/80"
              data-testid="usage-range-tabs"
            >
              {RANGES.map((r) => (
                <TabsTrigger
                  key={r}
                  value={r}
                  data-testid={`usage-range-${r}`}
                  className="px-2 py-0 text-micro"
                >
                  {rangeLabel(r)}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-testid="usage-refresh-btn"
            onClick={() => requestSummary(range)}
          >
            <RefreshIcon className="size-3" />
            <span>{t('settings.usage.refresh')}</span>
          </Button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-testid="usage-export-csv-btn"
            onClick={handleExportCsv}
          >
            <DownloadIcon className="size-3" />
            <span>{t('settings.usage.exportCsv')}</span>
          </Button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            className="text-destructive hover:text-destructive"
            data-testid="usage-clear-btn"
            onClick={handleClear}
          >
            <TrashIcon className="size-3" />
            <span>{t('settings.usage.clear')}</span>
          </Button>
        </div>
      }
    >
      <div className="flex flex-col divide-y divide-line/55 px-4">
        {/* 概览指标与预算超限告警 */}
        <div className="flex flex-col gap-3 py-4">
          <p className="m-0 text-caption leading-5 text-ink-3">{t('settings.usage.desc')}</p>

          {summary?.budgetAlert ? (
            <div
              role="alert"
              data-testid="usage-budget-alert"
              className="flex items-center gap-2 rounded-xl bg-red-tint px-3 py-2 text-body-sm font-medium text-destructive ring-1 ring-inset ring-red/25"
            >
              <AlertTriangleIcon className="size-4 shrink-0" />
              <span>
                {summary.budgetAlert === 'daily'
                  ? t('settings.usage.budgetAlertDaily')
                  : t('settings.usage.budgetAlertMonthly')}
              </span>
            </div>
          ) : null}

          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4" data-testid="usage-metrics-grid">
            <div
              data-testid="usage-metric-requests"
              className="flex flex-col gap-1 rounded-xl bg-canvas/70 px-3 py-2.5 dark:bg-page/50"
            >
              <span className="text-micro font-medium text-ink-3">{t('settings.usage.requests')}</span>
              <span className="font-mono text-heading font-semibold text-ink tabular-nums">
                {summary?.totalRequests ?? 0}
              </span>
            </div>

            <div
              data-testid="usage-metric-cost"
              className="flex flex-col gap-1 rounded-xl bg-canvas/70 px-3 py-2.5 dark:bg-page/50"
            >
              <span className="inline-flex items-center gap-1 text-micro font-medium text-ink-3">
                <CoinsIcon className="size-3 shrink-0" />
                <span>{t('settings.usage.totalCost')}</span>
              </span>
              <span className="font-mono text-heading font-semibold text-ink tabular-nums">
                {formatUsd(summary?.totalCostUsd ?? 0)}
              </span>
              <span className="truncate font-mono text-micro text-ink-3 tabular-nums">
                {t(
                  'settings.usage.todayMonth',
                  formatUsd(summary?.todayCostUsd ?? 0),
                  formatUsd(summary?.monthCostUsd ?? 0),
                )}
              </span>
            </div>

            <div
              data-testid="usage-metric-cache-hit"
              className="flex flex-col gap-1 rounded-xl bg-canvas/70 px-3 py-2.5 dark:bg-page/50"
            >
              <span className="text-micro font-medium text-ink-3">{t('settings.usage.cacheHit')}</span>
              <span className="font-mono text-heading font-semibold text-ink tabular-nums">
                {formatPercent(summary?.cacheHitRate ?? 0)}
              </span>
            </div>

            <div
              data-testid="usage-metric-tokens"
              className="flex flex-col gap-1 rounded-xl bg-canvas/70 px-3 py-2.5 dark:bg-page/50"
            >
              <span className="text-micro font-medium text-ink-3">{t('settings.usage.tokens')}</span>
              <span className="font-mono text-heading font-semibold text-ink tabular-nums">
                {formatCompactTokens(totalTokens)}
              </span>
            </div>
          </div>
        </div>

        {/* 日/月费用预算告警配置 */}
        <div className="flex flex-wrap items-end gap-3 py-3.5">
          <label className="flex min-w-36 flex-1 flex-col gap-1.5">
            <span className="text-caption font-medium text-ink-2">{t('settings.usage.budgetDaily')}</span>
            <Input
              size="sm"
              type="number"
              min={0}
              step="0.5"
              placeholder="10"
              data-testid="usage-budget-daily"
              className="font-mono text-body-sm tabular-nums"
              value={dailyBudget}
              onChange={(e) => setDailyBudget(e.target.value)}
            />
          </label>
          <label className="flex min-w-36 flex-1 flex-col gap-1.5">
            <span className="text-caption font-medium text-ink-2">{t('settings.usage.budgetMonthly')}</span>
            <Input
              size="sm"
              type="number"
              min={0}
              step="1"
              placeholder="100"
              data-testid="usage-budget-monthly"
              className="font-mono text-body-sm tabular-nums"
              value={monthlyBudget}
              onChange={(e) => setMonthlyBudget(e.target.value)}
            />
          </label>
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

        {/* 多维度明细表格 */}
        <div className="flex flex-col gap-3 py-4">
          <Tabs value={breakdownTab} onValueChange={(v) => setBreakdownTab(v as BreakdownTab)}>
            <TabsList
              className="h-ctl-sm rounded-lg bg-canvas/75 p-0.5 dark:bg-page/60"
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

          {activeRows.length === 0 ? (
            <div
              data-testid="usage-breakdown-empty"
              className="rounded-xl bg-canvas/70 px-3 py-6 text-center text-caption text-ink-3 dark:bg-page/50"
            >
              {t('settings.usage.empty')}
            </div>
          ) : (
            <div className="overflow-x-auto rounded-xl bg-canvas/70 dark:bg-page/50">
              <table className="w-full border-collapse text-caption" data-testid="usage-breakdown-table">
                <thead>
                  <tr className="border-b border-line/55 text-ink-3">
                    <th className="px-3 py-2 text-left font-medium">{breakdownLabel(breakdownTab)}</th>
                    <th className="px-3 py-2 text-right font-medium">{t('settings.usage.requests')}</th>
                    <th className="px-3 py-2 text-right font-medium">{t('settings.usage.tokens')}</th>
                    <th className="px-3 py-2 text-right font-medium">{t('settings.usage.cacheHit')}</th>
                    <th className="px-3 py-2 text-right font-medium">{t('settings.usage.totalCost')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line/40">
                  {activeRows.map((row) => (
                    <tr key={row.key} data-testid={`usage-row-${breakdownTab}-${row.key}`}>
                      <td className="max-w-52 truncate px-3 py-2 font-medium text-ink" title={row.label}>
                        {row.label}
                      </td>
                      <td className="px-3 py-2 text-right font-mono text-ink-2 tabular-nums">
                        {row.requests}
                      </td>
                      <td className="px-3 py-2 text-right font-mono text-ink-2 tabular-nums">
                        {formatCompactTokens(rowTotalTokens(row))}
                      </td>
                      <td className="px-3 py-2 text-right font-mono text-ink-2 tabular-nums">
                        {formatPercent(rowCacheHitRate(row))}
                      </td>
                      <td className="px-3 py-2 text-right font-mono font-medium text-ink tabular-nums">
                        {formatUsd(row.costUsd)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </SettingsSection>
  );
}
