import { type ProviderGatewayLogEntry } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useT } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import { postToHost } from '../../../vscode.ts';
import { ValuePill } from '../../beautifului/index.ts';
import { LogIcon, TrashIcon } from '../../icons.tsx';

export function GatewayLogsDialog({
  open,
  logs,
  onOpenChange,
}: {
  readonly open: boolean;
  readonly logs: readonly ProviderGatewayLogEntry[];
  readonly onOpenChange: (open: boolean) => void;
}) {
  const t = useT();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl" data-testid="provider-gateway-logs-dialog">
        <DialogHeader>
          <DialogTitle>{t('settings.providers.gatewayLogsTitle')}</DialogTitle>
          <DialogDescription className="sr-only">{t('settings.providers.gatewayLogsDesc')}</DialogDescription>
        </DialogHeader>

        <div className="flex max-h-[55vh] min-w-0 flex-col gap-2 overflow-y-auto pr-1">
          {logs.length === 0 ? (
            <div
              className="rounded-xl bg-field/60 px-3 py-8 text-center text-body-sm text-ink-3"
              data-testid="provider-gateway-logs-empty"
            >
              {t('settings.providers.gatewayLogsEmpty')}
            </div>
          ) : (
            logs.map((entry) => {
              const tone =
                entry.level === 'error'
                  ? 'red'
                  : entry.level === 'warn'
                    ? 'orange'
                    : entry.status && entry.status < 400
                      ? 'green'
                      : 'neutral';
              const modelText =
                entry.requestModel && entry.mappedModel && entry.requestModel !== entry.mappedModel
                  ? `${entry.requestModel} → ${entry.mappedModel}`
                  : (entry.mappedModel ?? entry.requestModel);
              return (
                <div
                  key={entry.id}
                  data-testid={`provider-gateway-log-${entry.id}`}
                  className="flex min-w-0 flex-col gap-1 rounded-xl bg-field/60 px-3.5 py-2.5 text-caption"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-mono text-micro text-ink-3">
                      {new Date(entry.timestamp).toLocaleTimeString()}
                    </span>
                    <ValuePill tone={tone} className="font-mono text-micro">
                      {entry.status !== undefined ? `HTTP ${entry.status}` : entry.level.toUpperCase()}
                    </ValuePill>
                    <ValuePill tone={entry.converted ? 'accent' : 'neutral'} className="text-micro">
                      {entry.converted
                        ? t('settings.providers.gatewayLogsConverted')
                        : t('settings.providers.gatewayLogsDirect')}
                    </ValuePill>
                    {entry.maskedCount && entry.maskedCount > 0 ? (
                      <ValuePill
                        tone="accent"
                        className="text-micro"
                        data-testid={`provider-gateway-log-masked-${entry.id}`}
                      >
                        {t('settings.providers.gatewayLogsMasked', entry.maskedCount)}
                      </ValuePill>
                    ) : null}
                    {entry.continuedCount && entry.continuedCount > 0 ? (
                      <ValuePill
                        tone="neutral"
                        className="text-micro"
                        data-testid={`provider-gateway-log-continued-${entry.id}`}
                      >
                        {t('settings.providers.gatewayLogsContinued', entry.continuedCount)}
                      </ValuePill>
                    ) : null}
                    {entry.usage?.costUsd ? (
                      <ValuePill
                        tone="green"
                        className="font-mono text-micro tabular-nums"
                        data-testid={`provider-gateway-log-cost-${entry.id}`}
                      >
                        {t('settings.providers.gatewayLogsCost', `$${entry.usage.costUsd.toFixed(4)}`)}
                      </ValuePill>
                    ) : null}
                    <span className="font-medium text-ink">{entry.providerName ?? entry.providerId}</span>
                    {entry.durationMs !== undefined ? (
                      <span className="ml-auto font-mono text-micro text-ink-3 tabular-nums">{entry.durationMs}ms</span>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-caption text-ink-2">
                    <span>
                      {entry.method} {entry.path}
                    </span>
                    {modelText ? <span className="text-accent-ink">[{modelText}]</span> : null}
                  </div>
                  {entry.targetUrl ? (
                    <div className="truncate font-mono text-micro text-ink-3" title={entry.targetUrl}>
                      {entry.targetUrl}
                    </div>
                  ) : null}
                  <div className={cn('text-caption leading-snug', entry.level === 'error' ? 'text-destructive' : 'text-ink')}>
                    {entry.message}
                  </div>
                  {entry.attempts && entry.attempts.length > 1 ? (
                    <div
                      data-testid={`provider-gateway-log-attempts-${entry.id}`}
                      className="mt-1 flex flex-col gap-1 rounded-lg bg-canvas/75 px-2.5 py-2 dark:bg-page/55"
                    >
                      <span className="text-micro font-medium text-ink-3">
                        {t('settings.providers.gatewayLogsAttempts', entry.attempts.length)}
                      </span>
                      <ol className="m-0 flex list-none flex-col gap-1 p-0">
                        {entry.attempts.map((attempt, idx) => {
                          const attemptTone = attempt.skippedCooldown
                            ? 'orange'
                            : attempt.error || (attempt.status !== undefined && attempt.status >= 400)
                              ? 'red'
                              : attempt.status !== undefined && attempt.status < 400
                                ? 'green'
                                : 'neutral';
                          const statusLabel = attempt.skippedCooldown
                            ? 'COOLDOWN'
                            : attempt.status !== undefined
                              ? `HTTP ${attempt.status}`
                              : attempt.error
                                ? 'ERR'
                                : 'OK';
                          return (
                            <li
                              key={`${attempt.providerId}-${idx}`}
                              className="flex flex-wrap items-center gap-1.5 font-mono text-micro"
                            >
                              <span className="text-ink-3 tabular-nums">#{idx + 1}</span>
                              <span className="font-sans font-medium text-ink">
                                {attempt.providerName ?? attempt.providerId}
                              </span>
                              <ValuePill tone={attemptTone} className="px-1.5 py-0 text-micro">
                                {statusLabel}
                              </ValuePill>
                              {attempt.error ? (
                                <span className="truncate font-sans text-destructive" title={attempt.error}>
                                  {attempt.error}
                                </span>
                              ) : null}
                              {attempt.durationMs !== undefined ? (
                                <span className="ml-auto text-ink-3 tabular-nums">{attempt.durationMs}ms</span>
                              ) : null}
                            </li>
                          );
                        })}
                      </ol>
                    </div>
                  ) : null}
                  {entry.detail ? (
                    <pre className="m-0 max-h-24 overflow-auto rounded bg-inset px-2 py-1 font-mono text-micro whitespace-pre-wrap break-all text-ink-2">
                      {entry.detail}
                    </pre>
                  ) : null}
                </div>
              );
            })
          )}
        </div>

        <DialogFooter className="gap-2 sm:justify-between">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={logs.length === 0}
            data-testid="provider-gateway-clear-logs-btn"
            onClick={() => postToHost({ type: 'clearProtocolGatewayLogs', payload: {} })}
          >
            <TrashIcon className="size-3" />
            <span>{t('settings.providers.gatewayClearLogsBtn')}</span>
          </Button>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="provider-gateway-open-output-btn"
              onClick={() => postToHost({ type: 'showLogs', payload: {} })}
            >
              <LogIcon className="size-3" />
              <span>{t('settings.providers.gatewayOpenOutputBtn')}</span>
            </Button>
            <Button type="button" size="sm" onClick={() => onOpenChange(false)}>
              {t('common.close')}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
