import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { useT, type MessageKey } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import { showToast, useView } from '../../../store.ts';
import {
  logoutMobileDevice,
  navigateToRemoteRoute,
  registerMobilePush,
  unregisterMobilePush,
  useTransportState,
} from '../../../vscode.ts';
import { BellIcon, LinkIcon, LogOutIcon, SmartphoneIcon } from '../../icons.tsx';
import { SettingsSection } from '../SettingsSection.tsx';
import { formatScopeLabel } from './remoteUtils.ts';

export function MobileRemoteSelfPanel() {
  const t = useT();
  const scope = useView((s) => s.clientScope);
  const remote = useView((s) => s.remote);
  const transport = useTransportState();
  const vapidPublicKey = remote?.push?.vapidPublicKey ?? transport.vapidPublicKey;
  const pushSupported =
    typeof window !== 'undefined' &&
    typeof Notification !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    Boolean(vapidPublicKey);
  const [pushBusy, setPushBusy] = useState(false);

  return (
    <div className="flex flex-col gap-8" data-testid="settings-remote-mobile">
      <SettingsSection title={t('remote.mobileCardTitle')} testId="remote-mobile-self">
        <div className="flex flex-col divide-y divide-line/55 px-4">
          <div className="flex flex-wrap items-center justify-between gap-2 py-3.5">
            <div className="flex items-center gap-2 text-body leading-5 font-medium text-ink">
              <SmartphoneIcon className="size-4 text-accent-ink" />
              <span>{transport.device?.name ?? 'Mobile Browser'}</span>
              <span
                className={cn(
                  'rounded-md px-1.5 py-0.5 text-caption',
                  scope === 'operate'
                    ? 'bg-accent-tint/75 text-accent-ink'
                    : 'bg-canvas/80 text-ink-2 dark:bg-page/55',
                )}
              >
                {t('remote.mobileCardScope', formatScopeLabel(scope, t))}
              </span>
            </div>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid="mobile-logout-btn"
              onClick={() => void logoutMobileDevice()}
            >
              <LogOutIcon className="size-3.5" />
              <span>{t('remote.mobileLogout')}</span>
            </Button>
          </div>

          <div className="flex flex-col gap-2.5 py-4">
            <span className="text-body leading-5 font-medium text-ink">{t('remote.mobilePushToggle')}</span>
            {pushSupported && vapidPublicKey ? (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  data-testid="mobile-push-subscribe-btn"
                  disabled={pushBusy}
                  onClick={() => {
                    setPushBusy(true);
                    void registerMobilePush(vapidPublicKey)
                      .then((ok) => {
                        showToast(
                          ok ? 'info' : 'error',
                          t(ok ? 'remote.mobilePushEnabledToast' : 'remote.mobilePushDeniedToast'),
                        );
                      })
                      .catch(() => {
                        showToast('error', t('remote.mobilePushDeniedToast'));
                      })
                      .finally(() => setPushBusy(false));
                  }}
                >
                  <BellIcon className="size-3.5" />
                  <span>{t('remote.mobilePushBtn')}</span>
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="mobile-push-unsubscribe-btn"
                  disabled={pushBusy}
                  onClick={() => {
                    setPushBusy(true);
                    void unregisterMobilePush()
                      .then(() => showToast('info', t('remote.mobilePushDisabledToast')))
                      .finally(() => setPushBusy(false));
                  }}
                >
                  <span>{t('remote.mobilePushOffBtn')}</span>
                </Button>
              </div>
            ) : (
              <p className="m-0 text-body-sm text-ink-3">{t('remote.mobilePushUnsupported')}</p>
            )}
          </div>

          {transport.routes.length > 0 ? (
            <div className="flex flex-col gap-2.5 py-4" data-testid="mobile-routes-list">
              <span className="flex items-center gap-1.5 text-body leading-5 font-medium text-ink">
                <LinkIcon className="size-3.5 text-ink-2" />
                <span>{t('remote.mobileRoutesTitle')}</span>
              </span>
              <div className="flex flex-col gap-1.5">
                {transport.routes.map((route) => (
                  <button
                    key={`${route.kind}:${route.url}`}
                    type="button"
                    onClick={() => void navigateToRemoteRoute(route.url)}
                    className="flex w-full items-center justify-between gap-2.5 rounded-xl bg-canvas/80 px-3 py-2 text-left text-body-sm text-ink transition-colors hover:bg-canvas dark:bg-page/55 dark:hover:bg-page/80"
                  >
                    <span
                      className={cn(
                        'shrink-0 text-caption font-medium',
                        route.kind === 'lan' ? 'text-ink-2' : 'text-accent-ink',
                      )}
                    >
                      {t(`remote.route.${route.kind}` as MessageKey)}
                    </span>
                    <span className="min-w-0 flex-1 truncate font-mono text-caption text-ink-2">{route.url}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      </SettingsSection>
    </div>
  );
}
