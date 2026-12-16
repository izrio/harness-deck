import { useMemo } from 'react';
import { backendCapabilities, isProviderReadyForBackend, type BackendView, type ProviderView } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useT } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import { setSettingsTab } from '../../../store.ts';
import { postToHost } from '../../../vscode.ts';
import { BackendLogo } from '../../BackendLogo.tsx';
import { KeyIcon, PlusIcon } from '../../icons.tsx';

export function BackendRoutingCell({
  backend,
  index,
  total,
  accountCount,
  providers,
  protocolGatewayEnabled,
  channel,
  onAdd,
}: {
  readonly backend: BackendView;
  readonly index: number;
  readonly total: number;
  readonly accountCount: number;
  readonly providers: readonly ProviderView[];
  readonly protocolGatewayEnabled: boolean;
  readonly channel: BackendView['activeChannel'];
  readonly onAdd: () => void;
}) {
  const t = useT();
  const caps = backend.capabilities ?? backendCapabilities(backend);
  const accountCap = caps.account;
  const supportsProvider = caps.protocols.kind === 'supported';
  const compatibleProviders = useMemo(
    () =>
      supportsProvider
        ? providers.filter((p) => isProviderReadyForBackend(p, backend, { protocolGatewayEnabled }))
        : [],
    [supportsProvider, providers, backend, protocolGatewayEnabled],
  );

  const activeMode = channel?.mode ?? 'official';
  const activeAccountId =
    channel?.mode === 'official' ? (channel.accountId ?? `system:${backend.id}`) : undefined;
  const activeProviderId = channel?.mode === 'provider' ? channel.providerId : undefined;

  const switchToOfficial = (accountId?: string) => {
    postToHost({
      type: 'setBackendChannel',
      payload: {
        backendId: backend.id,
        mode: 'official',
        accountId: accountId ?? activeAccountId ?? `system:${backend.id}`,
      },
    });
  };

  const switchToProvider = (providerId: string) => {
    if (!providerId) return;
    postToHost({
      type: 'setBackendChannel',
      payload: {
        backendId: backend.id,
        mode: 'provider',
        providerId,
      },
    });
  };

  const isOddTrailingCell = total % 2 === 1 && index === total - 1;

  return (
    <Card
      className={cn(
        'gap-0 rounded-none border-0 bg-transparent py-0 shadow-none transition-colors hover:bg-hover/30',
        index > 0 && 'border-t border-line/55',
        index < 2 && 'md:border-t-0',
        index % 2 === 1 && 'md:border-l md:border-line/55',
        isOddTrailingCell && 'md:col-span-2',
      )}
      data-testid={`account-backend-card-${backend.id}`}
    >
      <div className="flex items-center justify-between gap-2 px-4 py-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <BackendLogo backend={backend} size="sm" />
          <span className="truncate text-body-sm font-medium text-ink">{backend.name}</span>
          {accountCount > 0 ? (
            <span
              className="shrink-0 rounded-full bg-canvas/85 px-1.5 py-0.5 font-mono text-micro text-ink-3 tabular-nums dark:bg-page/60"
              title={t('settings.accounts.accountCount', accountCount)}
              aria-label={t('settings.accounts.accountCount', accountCount)}
            >
              {accountCount}
            </span>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <div
            className="inline-flex items-center gap-0.5 rounded-lg bg-canvas/85 p-0.5 ring-1 ring-inset ring-line/60 dark:bg-page/65"
            role="group"
            aria-label={t('model.channel.label')}
          >
            <Button
              type="button"
              variant="ghost"
              size="xs"
              aria-pressed={activeMode === 'official'}
              data-testid={`channel-official-${backend.id}`}
              className={cn(
                'px-2.5',
                activeMode === 'official'
                  ? 'bg-accent-tint font-medium text-accent-ink ring-1 ring-inset ring-brand/35 hover:bg-accent-tint hover:text-accent-ink'
                  : 'text-ink-3 hover:bg-hover/70 hover:text-ink',
              )}
              onClick={() => switchToOfficial()}
            >
              <span>{t('settings.accounts.channelOfficialShort')}</span>
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              aria-pressed={activeMode === 'provider'}
              disabled={!supportsProvider || compatibleProviders.length === 0}
              data-testid={`channel-provider-${backend.id}`}
              className={cn(
                'px-2.5',
                activeMode === 'provider'
                  ? 'bg-accent-tint font-medium text-accent-ink ring-1 ring-inset ring-brand/35 hover:bg-accent-tint hover:text-accent-ink'
                  : 'text-ink-3 hover:bg-hover/70 hover:text-ink',
              )}
              onClick={() => {
                const target = activeProviderId ?? compatibleProviders[0]?.id;
                if (target) switchToProvider(target);
              }}
            >
              <span>{t('settings.accounts.channelProviderShort')}</span>
            </Button>
          </div>

          {accountCap?.multiAccount ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="text-ink-3 hover:text-ink"
              data-testid={`add-account-${backend.id}`}
              aria-label={t('settings.accounts.add')}
              title={t('settings.accounts.add')}
              onClick={onAdd}
            >
              <PlusIcon className="size-3.5" />
            </Button>
          ) : (
            <span className="size-6 shrink-0" aria-hidden="true" />
          )}
        </div>
      </div>

      {/* 第三方服务商选择栏 */}
      {supportsProvider && activeMode === 'provider' ? (
        <div className="px-4 pb-3">
          <div className="flex flex-wrap items-center gap-2 rounded-xl bg-canvas/75 px-2.5 py-2 dark:bg-page/50">
            <KeyIcon className="size-3.5 shrink-0 text-accent-ink" />
            {compatibleProviders.length > 0 ? (
              <Select value={activeProviderId ?? ''} onValueChange={switchToProvider}>
                <SelectTrigger
                  size="sm"
                  className="min-w-36 flex-1"
                  data-testid={`channel-provider-select-${backend.id}`}
                  aria-label={t('settings.accounts.providerSelectPlaceholder')}
                >
                  <SelectValue placeholder={t('settings.accounts.providerSelectPlaceholder')} />
                </SelectTrigger>
                <SelectContent>
                  {compatibleProviders.map((p) => (
                    <SelectItem key={p.id} value={p.id}>
                      {p.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <span className="flex-1 text-body-sm text-ink-3">{t('settings.accounts.noCompatibleProvider')}</span>
            )}
            <Button type="button" variant="ghost" size="sm" onClick={() => setSettingsTab('providers')}>
              {t('settings.accounts.gotoProviders')}
            </Button>
          </div>
        </div>
      ) : null}
    </Card>
  );
}
