/**
 * 总览 v2 按需系统提醒条（对齐 Kettu `OverviewAlertStrip`）：
 * - 健康时为 0px 不占位；
 * - 仅在出现账号登录过期、额度逼近上限 (>=90%) 或已启用 MCP 服务器待授权/报错时展示 36px 轻量提醒条，支持一键跳转或暂时收起。
 */
import { useState } from 'react';
import type { AccountView, McpServerConfig, McpServerStatusView } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { useT } from '../../../i18n.ts';
import { openSettingsPage, setActiveModule } from '../../../store.ts';
import { AlertTriangleIcon, CloseIcon } from '../../icons.tsx';

export interface OverviewAlertStripProps {
  readonly accounts: readonly AccountView[];
  readonly mcpServers: readonly McpServerConfig[];
  readonly mcpStatuses: Readonly<Record<string, McpServerStatusView>> | undefined;
}

interface ActiveAlert {
  readonly key: string;
  readonly text: string;
  readonly actionLabel: string;
  readonly onAction: () => void;
}

export function OverviewAlertStrip({ accounts, mcpServers, mcpStatuses }: OverviewAlertStripProps) {
  const t = useT();
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);

  const alert: ActiveAlert | null = (() => {
    const expired = accounts.find((acc) => !acc.disabled && acc.status === 'expired');
    if (expired) {
      return {
        key: `expired:${expired.id}`,
        text: t('wb.overview.alertAccountExpired', expired.label),
        actionLabel: t('wb.overview.alertGoAccounts'),
        onAction: () => openSettingsPage('accounts'),
      };
    }

    let tightest: { readonly label: string; readonly percent: number } | undefined;
    for (const acc of accounts) {
      if (acc.disabled || !acc.quota?.windows) continue;
      for (const w of acc.quota.windows) {
        const pct = Math.round(w.usedPercent);
        if (pct >= 90 && (!tightest || pct > tightest.percent)) {
          tightest = { label: acc.label, percent: Math.min(100, pct) };
        }
      }
    }
    if (tightest) {
      return {
        key: `quota:${tightest.label}:${tightest.percent >= 100 ? 'max' : 'high'}`,
        text:
          tightest.percent >= 100
            ? t('wb.overview.alertQuotaReached', tightest.label)
            : t('wb.overview.alertQuotaHigh', tightest.label, tightest.percent),
        actionLabel: t('wb.overview.alertGoAccounts'),
        onAction: () => openSettingsPage('accounts'),
      };
    }

    const mcpAttentionCount = mcpServers.filter((s) => {
      if (!s.enabled) return false;
      const st = mcpStatuses?.[s.id]?.status;
      return st === 'auth_required' || st === 'error';
    }).length;
    if (mcpAttentionCount > 0) {
      return {
        key: `mcp:${mcpAttentionCount}`,
        text: t('wb.overview.alertMcpAttention', mcpAttentionCount),
        actionLabel: t('wb.overview.alertGoMarket'),
        onAction: () => setActiveModule('marketplace'),
      };
    }

    return null;
  })();

  if (!alert || dismissedKey === alert.key) return null;

  return (
    <div
      data-testid="overview-alert-strip"
      role="status"
      className="flex h-9 shrink-0 items-center justify-between gap-3 border-b border-line/65 bg-orange-tint/45 px-4 text-caption text-ink"
    >
      <div className="flex min-w-0 items-center gap-2">
        <AlertTriangleIcon className="size-3.5 shrink-0 text-orange" />
        <span className="truncate">{alert.text}</span>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <Button type="button" variant="secondary" size="xs" onClick={alert.onAction}>
          {alert.actionLabel}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={t('wb.overview.alertDismiss')}
          title={t('wb.overview.alertDismiss')}
          onClick={() => setDismissedKey(alert.key)}
          className="text-ink-3 hover:text-ink"
        >
          <CloseIcon className="size-3" />
        </Button>
      </div>
    </div>
  );
}
