import type { ImBotPlatform, RemotePushConfig, RemoteRouteKind } from '@harness-deck/shared';
import { Card } from '@/components/ui/card';
import { useT, type MessageKey } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import type { RemoteSubTab } from './remoteUtils.ts';

export function RemoteSummaryStrip({
  activeTab,
  onSelectTab,
  running,
  connectedClients,
  routeKind,
  connectedBotPlatforms,
  busyBotCount,
  errorBotCount,
  push,
  pushSubscribedDevices,
  activeWebhookConfigured,
}: {
  readonly activeTab: RemoteSubTab;
  readonly onSelectTab: (tab: RemoteSubTab) => void;
  readonly running: boolean;
  readonly connectedClients: number;
  readonly routeKind: RemoteRouteKind;
  readonly connectedBotPlatforms: readonly ImBotPlatform[];
  readonly busyBotCount: number;
  readonly errorBotCount: number;
  readonly push: RemotePushConfig;
  readonly pushSubscribedDevices: number;
  readonly activeWebhookConfigured: boolean;
}) {
  const t = useT();

  const routeLabel = t(`remote.route.${routeKind}` as MessageKey);
  const webHeadline = running
    ? connectedClients > 0
      ? t('remote.summary.webOnline', connectedClients)
      : t('remote.summary.webIdle')
    : t('remote.summary.webStopped');

  const connectedBotCount = connectedBotPlatforms.length;
  const botDotClass =
    connectedBotCount > 0
      ? 'bg-green'
      : busyBotCount > 0
        ? 'bg-orange'
        : errorBotCount > 0
          ? 'bg-red'
          : 'bg-ink-4';
  const botHeadline =
    connectedBotCount > 0
      ? t('remote.summary.imConnected', connectedBotCount)
      : busyBotCount > 0
        ? t('remote.summary.imConnecting')
        : errorBotCount > 0
          ? t('remote.summary.imError', errorBotCount)
          : t('remote.summary.imStopped');
  const botSubline =
    connectedBotCount > 0
      ? connectedBotPlatforms.map((p) => t(`remote.imBot.platform.${p}` as MessageKey)).join(' · ')
      : t('remote.summary.imZeroIpHint');

  const pushChannels: string[] = [];
  if (push.webhook.enabled && activeWebhookConfigured) {
    pushChannels.push(t(`remote.webhookPreset.${push.webhook.preset}` as MessageKey));
  }
  if (push.webPushEnabled && pushSubscribedDevices > 0) {
    pushChannels.push(t('remote.summary.pushWebPush'));
  }
  const pushActive = pushChannels.length > 0;
  const pushHeadline = pushActive ? pushChannels.join(' + ') : t('remote.summary.pushOff');
  const pushSubline = push.suppressWhenFocused
    ? t('remote.summary.pushSuppressOn')
    : t('remote.summary.pushSuppressOff');

  return (
    <Card
      data-testid="remote-summary-strip"
      className="gap-0 overflow-hidden rounded-2xl border border-line/75 bg-surface py-0 shadow-none dark:bg-surface/85 dark:inset-shadow-[0_1px_rgb(255_255_255/4%)]"
    >
      <div className="grid grid-cols-1 divide-y divide-line/55 sm:grid-cols-3 sm:divide-x sm:divide-y-0">
        {/* 列 1：手机网页 */}
        <button
          type="button"
          data-testid="remote-summary-web"
          onClick={() => onSelectTab('web')}
          className={cn(
            'flex min-w-0 cursor-pointer flex-col gap-1 border-0 bg-transparent px-4 py-3 text-left transition-colors hover:bg-hover/40',
            activeTab === 'web' && 'bg-field/40 dark:bg-hover/30',
          )}
        >
          <span className="text-micro font-medium text-ink-3">{t('remote.tab.web')}</span>
          <div className="flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className={cn('size-2 shrink-0 rounded-full', running ? 'bg-green' : 'bg-ink-4')}
            />
            <span className="truncate text-body font-semibold text-ink tabular-nums">{webHeadline}</span>
          </div>
          <span className="truncate text-micro text-ink-3" title={t('remote.summary.currentRoute', routeLabel)}>
            {t('remote.summary.currentRoute', routeLabel)}
          </span>
        </button>

        {/* 列 2：IM 机器人 */}
        <button
          type="button"
          data-testid="remote-summary-imbot"
          onClick={() => onSelectTab('imbot')}
          className={cn(
            'flex min-w-0 cursor-pointer flex-col gap-1 border-0 bg-transparent px-4 py-3 text-left transition-colors hover:bg-hover/40',
            activeTab === 'imbot' && 'bg-field/40 dark:bg-hover/30',
          )}
        >
          <span className="text-micro font-medium text-ink-3">{t('remote.tab.imbot')}</span>
          <div className="flex items-center gap-1.5">
            <span aria-hidden="true" className={cn('size-2 shrink-0 rounded-full', botDotClass)} />
            <span className="truncate text-body font-semibold text-ink tabular-nums">{botHeadline}</span>
          </div>
          <span className="truncate text-micro text-ink-3" title={botSubline}>
            {botSubline}
          </span>
        </button>

        {/* 列 3：消息推送 */}
        <button
          type="button"
          data-testid="remote-summary-push"
          onClick={() => onSelectTab('push')}
          className={cn(
            'flex min-w-0 cursor-pointer flex-col gap-1 border-0 bg-transparent px-4 py-3 text-left transition-colors hover:bg-hover/40',
            activeTab === 'push' && 'bg-field/40 dark:bg-hover/30',
          )}
        >
          <span className="text-micro font-medium text-ink-3">{t('remote.tab.push')}</span>
          <div className="flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className={cn('size-2 shrink-0 rounded-full', pushActive ? 'bg-green' : 'bg-ink-4')}
            />
            <span className="truncate text-body font-semibold text-ink">{pushHeadline}</span>
          </div>
          <span className="truncate text-micro text-ink-3" title={pushSubline}>
            {pushSubline}
          </span>
        </button>
      </div>
    </Card>
  );
}
