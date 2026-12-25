import { useEffect, useState } from 'react';
import type { RemotePairingView, RemoteRouteKind, RemoteScope } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { useT, type MessageKey } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import { postToHost } from '../../../vscode.ts';
import { ValuePill } from '../../beautifului/index.ts';
import { CheckIcon, CloseIcon, CopyIcon, QrCodeIcon, RefreshIcon } from '../../icons.tsx';
import { QrCodeSvg } from '../../QrCodeSvg.tsx';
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
  const [copiedCode, copyCode] = useCopyFeedback();

  useEffect(() => {
    if (defaultScope) setPairScope(defaultScope);
  }, [defaultScope]);

  const routeLabel = t(`remote.route.${routeKind}` as MessageKey);

  const selectScope = (next: RemoteScope) => {
    setPairScope(next);
    postToHost({ type: 'setRemoteConfig', payload: { scope: next } });
  };

  return (
    <Card
      data-testid="remote-pairing-section"
      className="gap-0 overflow-hidden rounded-2xl border border-line/75 bg-surface p-4 shadow-none lg:sticky lg:top-4 dark:bg-surface/85 dark:inset-shadow-[0_1px_rgb(255_255_255/4%)]"
    >
      <div className="flex flex-col gap-3.5">
        {/* 卡片头部：标题 + 当前入口就绪状态 */}
        <div className="flex items-center justify-between gap-2">
          <h3 className="m-0 text-body font-semibold tracking-tight text-ink">{t('remote.pairingCardTitle')}</h3>
          <ValuePill
            tone={selectedRouteReady ? 'green' : 'orange'}
            data-testid="remote-pairing-active-route"
            className="max-w-[65%] truncate px-2 py-0.5 text-micro"
          >
            {selectedRouteReady
              ? t('remote.pairingReadyShort', routeLabel)
              : t('remote.pairingRouteActive', routeLabel)}
          </ValuePill>
        </div>

        {/* 权限分段切换器（完整操控 / 只读查看） */}
        <div
          role="group"
          aria-label={t('remote.scopeLabel')}
          data-testid="remote-scope-select"
          className="grid grid-cols-2 gap-1 rounded-xl bg-field/70 p-1 dark:bg-page/60"
        >
          <Button
            type="button"
            variant="ghost"
            size="xs"
            aria-pressed={pairScope === 'operate'}
            data-testid="remote-scope-operate"
            className={cn(
              'w-full rounded-lg',
              pairScope === 'operate'
                ? 'bg-surface font-medium text-ink shadow-xs hover:bg-surface hover:text-ink dark:bg-hover'
                : 'text-ink-3 hover:text-ink',
            )}
            onClick={() => selectScope('operate')}
          >
            <span>{t('remote.scopeShort.operate')}</span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            aria-pressed={pairScope === 'read-only'}
            data-testid="remote-scope-read-only"
            className={cn(
              'w-full rounded-lg',
              pairScope === 'read-only'
                ? 'bg-surface font-medium text-ink shadow-xs hover:bg-surface hover:text-ink dark:bg-hover'
                : 'text-ink-3 hover:text-ink',
            )}
            onClick={() => selectScope('read-only')}
          >
            <span>{t('remote.scopeShort.readOnly')}</span>
          </Button>
        </div>

        {/* 状态提示 */}
        {!selectedRouteReady ? (
          <p
            className="m-0 rounded-xl bg-orange-tint/60 px-3 py-2 text-caption leading-relaxed text-orange"
            data-testid="remote-pairing-route-hint"
          >
            {t('remote.pairingRouteNotReady', routeLabel)}
          </p>
        ) : pairing && pairing.routeKind !== routeKind ? (
          <p className="m-0 rounded-xl bg-field/70 px-3 py-2 text-caption leading-relaxed text-ink-2 dark:bg-page/55">
            {t('remote.pairingRouteChangedHint', t(`remote.route.${pairing.routeKind}` as MessageKey), routeLabel)}
          </p>
        ) : null}

        {/* 二维码核心展示区 */}
        {pairing ? (
          <div className="flex flex-col items-center gap-3">
            <div className="flex w-full justify-center rounded-2xl bg-field/45 p-4 dark:bg-page/45">
              <QrCodeSvg value={pairing.url} size={172} />
            </div>

            <div className="flex flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5 text-center text-caption text-ink-3">
              <span className="font-medium text-accent-ink">{formatScopeLabel(pairing.scope, t)}</span>
              <span>·</span>
              <span>{t(`remote.route.${pairing.routeKind}` as MessageKey)}</span>
              <span>·</span>
              <span className="tabular-nums">{t('remote.pairingExpires', formatExpiryClock(pairing.expiresAt))}</span>
            </div>

            <div className="flex w-full flex-col divide-y divide-line/55 rounded-xl bg-field/65 dark:bg-page/60">
              <div className="flex items-center justify-between gap-2 px-3 py-2">
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="text-micro text-ink-3">{t('remote.pairingCodeLabel')}</span>
                  <code
                    data-testid="remote-pairing-code"
                    className="truncate font-mono text-body-sm font-semibold tracking-wider text-ink select-all"
                    title={pairing.code}
                  >
                    {pairing.code}
                  </code>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="shrink-0 text-ink-2 hover:text-ink"
                  aria-label={t('remote.copyPairingCode')}
                  title={t('remote.copyPairingCode')}
                  data-testid="remote-copy-pairing-code-btn"
                  onClick={() => copyCode(pairing.code)}
                >
                  {copiedCode ? <CheckIcon className="size-3.5 text-green" /> : <CopyIcon className="size-3.5" />}
                </Button>
              </div>
              <div className="flex flex-col gap-0.5 px-3 py-2">
                <span className="text-micro text-ink-3">{t('remote.pairingLinkLabel')}</span>
                <code
                  className="block w-full truncate font-mono text-micro text-ink-2 select-all"
                  title={pairing.url}
                >
                  {pairing.url}
                </code>
              </div>
            </div>

            <div className="flex w-full items-center gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="min-w-0 flex-1"
                data-testid="remote-copy-pairing-btn"
                onClick={() => copyPairing(pairing.url)}
              >
                {copiedPairing ? <CheckIcon className="size-3.5 text-green" /> : <CopyIcon className="size-3.5" />}
                <span className="truncate">{t('remote.copyPairing')}</span>
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!selectedRouteReady}
                data-testid="remote-generate-pairing-btn"
                onClick={() =>
                  postToHost({ type: 'generateRemotePairing', payload: { scope: pairScope, routeKind } })
                }
              >
                <RefreshIcon className="size-3.5" />
                <span>{t('remote.pairingRegenerate')}</span>
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="shrink-0 text-ink-3 hover:text-ink"
                aria-label={t('remote.clearPairing')}
                title={t('remote.clearPairing')}
                data-testid="remote-clear-pairing-btn"
                onClick={() => postToHost({ type: 'clearRemotePairing', payload: {} })}
              >
                <CloseIcon className="size-3.5" />
              </Button>
            </div>

            <p className="m-0 text-center text-micro leading-relaxed text-ink-3">{t('remote.pairingHint')}</p>
          </div>
        ) : (
          <div className="flex flex-col items-center gap-3.5 rounded-2xl border border-dashed border-line/80 bg-field/30 px-4 py-7 text-center dark:bg-page/30">
            <div className="flex size-12 items-center justify-center rounded-2xl bg-surface text-ink-2 ring-1 ring-line/70 dark:bg-field/60">
              <QrCodeIcon className="size-6" />
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-body-sm font-medium text-ink">{t('remote.pairingEmptyTitle')}</span>
              <span className="text-caption leading-relaxed text-ink-3">
                {!running ? t('remote.pairingAutoStartHint') : t('remote.pairingHint')}
              </span>
            </div>
            <Button
              type="button"
              size="sm"
              className="w-full"
              disabled={!selectedRouteReady}
              data-testid="remote-generate-pairing-btn"
              onClick={() => postToHost({ type: 'generateRemotePairing', payload: { scope: pairScope, routeKind } })}
            >
              <QrCodeIcon className="size-3.5" />
              <span>{t('remote.generatePairing')}</span>
            </Button>
          </div>
        )}
      </div>
    </Card>
  );
}
