import { useEffect, useState } from 'react';
import type { RemotePairingView, RemoteRouteKind, RemoteScope } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useT, type MessageKey } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import { postToHost } from '../../../vscode.ts';
import { CheckIcon, CopyIcon, QrCodeIcon } from '../../icons.tsx';
import { QrCodeSvg } from '../../QrCodeSvg.tsx';
import { SettingsSection } from '../SettingsSection.tsx';
import { formatExpiryClock, formatScopeLabel, useCopyFeedback } from './remoteUtils.ts';

export function RemotePairingSection({
  running,
  routeKind,
  selectedRouteReady,
  defaultScope,
  pairing,
}: {
  readonly running: boolean;
  readonly routeKind: RemoteRouteKind;
  readonly selectedRouteReady: boolean;
  readonly defaultScope: RemoteScope | undefined;
  readonly pairing: RemotePairingView | undefined;
}) {
  const t = useT();
  const [pairScope, setPairScope] = useState<RemoteScope>(defaultScope ?? 'operate');
  const [copiedPairing, copyPairing] = useCopyFeedback();

  useEffect(() => {
    if (defaultScope) setPairScope(defaultScope);
  }, [defaultScope]);

  return (
    <SettingsSection
      title={t('remote.step.pair')}
      testId="remote-pairing-section"
      actions={
        <span
          data-testid="remote-pairing-active-route"
          className={cn(
            'inline-flex items-center gap-1.5 text-caption',
            selectedRouteReady ? 'text-ink-2' : 'text-orange',
          )}
        >
          <span
            aria-hidden="true"
            className={cn('size-1.5 rounded-full', selectedRouteReady ? 'bg-green' : 'bg-orange')}
          />
          <span>{t('remote.pairingRouteActive', t(`remote.route.${routeKind}` as MessageKey))}</span>
        </span>
      }
    >
      <div className="flex flex-col gap-3.5 p-4">
        <div className="flex flex-wrap items-center gap-2">
          <Select
            value={pairScope}
            onValueChange={(value) => {
              const next = value as RemoteScope;
              setPairScope(next);
              postToHost({ type: 'setRemoteConfig', payload: { scope: next } });
            }}
          >
            <SelectTrigger
              size="sm"
              className="min-w-44 flex-1 sm:max-w-[280px]"
              data-testid="remote-scope-select"
              aria-label={t('remote.scopeLabel')}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="operate">{t('remote.scope.operate')}</SelectItem>
              <SelectItem value="read-only">{t('remote.scope.readOnly')}</SelectItem>
            </SelectContent>
          </Select>

          <Button
            type="button"
            size="sm"
            disabled={!selectedRouteReady}
            data-testid="remote-generate-pairing-btn"
            onClick={() => postToHost({ type: 'generateRemotePairing', payload: { scope: pairScope, routeKind } })}
          >
            <QrCodeIcon className="size-3.5" />
            <span>{t('remote.generatePairing')}</span>
          </Button>

          {pairing ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="text-ink-2 hover:text-ink"
              data-testid="remote-clear-pairing-btn"
              onClick={() => postToHost({ type: 'clearRemotePairing', payload: {} })}
            >
              <span>{t('remote.clearPairing')}</span>
            </Button>
          ) : null}
        </div>

        {!selectedRouteReady ? (
          <p className="m-0 text-caption leading-relaxed text-orange" data-testid="remote-pairing-route-hint">
            {t('remote.pairingRouteNotReady', t(`remote.route.${routeKind}` as MessageKey))}
          </p>
        ) : !running && !pairing ? (
          <p className="m-0 text-caption leading-relaxed text-ink-3">{t('remote.pairingAutoStartHint')}</p>
        ) : pairing && pairing.routeKind !== routeKind ? (
          <p className="m-0 text-caption leading-relaxed text-ink-3">
            {t(
              'remote.pairingRouteChangedHint',
              t(`remote.route.${pairing.routeKind}` as MessageKey),
              t(`remote.route.${routeKind}` as MessageKey),
            )}
          </p>
        ) : null}

        {pairing ? (
          <div className="flex flex-col items-start gap-4 rounded-xl bg-canvas/85 p-3.5 sm:flex-row sm:items-center dark:bg-page/55">
            <QrCodeSvg value={pairing.url} />
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <div className="flex flex-wrap items-center gap-2 text-caption text-ink-3">
                <span className="font-medium text-accent-ink">{formatScopeLabel(pairing.scope, t)}</span>
                <span>·</span>
                <span>{t(`remote.route.${pairing.routeKind}` as MessageKey)}</span>
                <span>·</span>
                <span className="tabular-nums">{t('remote.pairingExpires', formatExpiryClock(pairing.expiresAt))}</span>
              </div>
              <code className="block rounded-lg bg-field/80 px-2.5 py-2 font-mono text-caption break-all text-ink dark:bg-surface/80">
                {pairing.url}
              </code>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="secondary"
                  size="xs"
                  data-testid="remote-copy-pairing-btn"
                  onClick={() => copyPairing(pairing.url)}
                >
                  {copiedPairing ? <CheckIcon className="size-3 text-green" /> : <CopyIcon className="size-3" />}
                  <span>{t('remote.copyPairing')}</span>
                </Button>
              </div>
              <p className="m-0 text-caption leading-relaxed text-ink-3">{t('remote.pairingHint')}</p>
            </div>
          </div>
        ) : null}
      </div>
    </SettingsSection>
  );
}
