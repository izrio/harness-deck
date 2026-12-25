import { useEffect, useState } from 'react';
import type { RemoteRelayView } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Switch } from '@/components/ui/switch';
import { useT } from '../../../i18n.ts';
import { postToHost } from '../../../vscode.ts';
import { CheckIcon, CopyIcon, QuestionIcon, SpinnerIcon } from '../../icons.tsx';
import { RELAY_DEPLOY_SNIPPET, useCopyFeedback } from './remoteUtils.ts';

export function RemoteRelayPanel({
  relay,
  embedded = false,
}: {
  readonly relay: RemoteRelayView | undefined;
  readonly embedded?: boolean;
}) {
  const t = useT();
  const [relayUrlDraft, setRelayUrlDraft] = useState(relay?.serverUrl ?? '');
  const [relayTunnelIdDraft, setRelayTunnelIdDraft] = useState(relay?.tunnelId ?? '');
  const [relayTokenDraft, setRelayTokenDraft] = useState('');
  const [copiedRelayUrl, copyRelayUrl] = useCopyFeedback();
  const [copiedRelayCmd, copyRelayCmd] = useCopyFeedback();

  useEffect(() => {
    setRelayUrlDraft(relay?.serverUrl ?? '');
  }, [relay?.serverUrl]);

  useEffect(() => {
    setRelayTunnelIdDraft(relay?.tunnelId ?? '');
  }, [relay?.tunnelId]);

  const saveRelayConfig = () => {
    const trimmedToken = relayTokenDraft.trim();
    postToHost({
      type: 'setRemoteRelayConfig',
      payload: {
        serverUrl: relayUrlDraft.trim(),
        tunnelId: relayTunnelIdDraft.trim(),
        ...(trimmedToken ? { token: trimmedToken } : {}),
      },
    });
    if (trimmedToken) {
      setRelayTokenDraft('');
    }
  };

  const toggleRelayEnabled = (checked: boolean) => {
    if (checked) {
      const trimmedUrl = relayUrlDraft.trim();
      const trimmedTid = relayTunnelIdDraft.trim();
      const trimmedTok = relayTokenDraft.trim();
      const dirty =
        trimmedUrl !== (relay?.serverUrl ?? '') ||
        trimmedTid !== (relay?.tunnelId ?? '') ||
        trimmedTok.length > 0;
      if (dirty) {
        postToHost({
          type: 'setRemoteRelayConfig',
          payload: {
            serverUrl: trimmedUrl,
            tunnelId: trimmedTid,
            ...(trimmedTok ? { token: trimmedTok } : {}),
          },
        });
        if (trimmedTok) setRelayTokenDraft('');
      }
    }
    postToHost({ type: 'setRemoteRelayEnabled', payload: { enabled: checked } });
  };

  return (
    <div className={embedded ? 'flex flex-col gap-3' : 'flex flex-col gap-3 py-4'} data-testid="remote-route-panel-relay">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="text-body-sm leading-5 font-medium text-ink">{t('remote.relayTitle')}</span>
          {relay?.status === 'connecting' ? (
            <span className="inline-flex items-center gap-1 text-caption font-normal text-accent-ink">
              <SpinnerIcon className="size-3" />
              <span>{t('remote.relayConnecting')}</span>
            </span>
          ) : relay?.status === 'reconnecting' ? (
            <span className="inline-flex items-center gap-1 text-caption font-normal text-orange">
              <SpinnerIcon className="size-3" />
              <span>{t('remote.relayReconnecting')}</span>
            </span>
          ) : relay?.status === 'connected' ? (
            <span className="text-caption font-normal text-green tabular-nums">
              {relay.latencyMs !== undefined
                ? t('remote.relayConnectedLatency', relay.latencyMs)
                : t('remote.relayConnected')}
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Popover>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className="text-ink-3 hover:text-ink"
                aria-label={t('remote.relayDeployGuideTitle')}
                data-testid="remote-relay-guide-btn"
              >
                <QuestionIcon className="size-3.5" />
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-80 p-3.5">
              <div className="flex flex-col gap-2">
                <span className="text-body-sm font-medium text-ink">{t('remote.relayDeployGuideTitle')}</span>
                <p className="m-0 text-caption leading-relaxed text-ink-3">{t('remote.relayDeployGuideDesc')}</p>
                <pre className="m-0 overflow-x-auto rounded-lg bg-field/80 px-2.5 py-2 font-mono text-micro leading-relaxed text-ink dark:bg-surface/80">
                  {RELAY_DEPLOY_SNIPPET}
                </pre>
                <div className="flex justify-end">
                  <Button
                    type="button"
                    variant="secondary"
                    size="xs"
                    data-testid="remote-relay-copy-cmd-btn"
                    onClick={() => copyRelayCmd(RELAY_DEPLOY_SNIPPET)}
                  >
                    {copiedRelayCmd ? <CheckIcon className="size-3 text-green" /> : <CopyIcon className="size-3" />}
                    <span>{t('remote.relayDeployCopyCmd')}</span>
                  </Button>
                </div>
              </div>
            </PopoverContent>
          </Popover>
          <Switch
            data-testid="remote-relay-switch"
            aria-label={t('remote.relayToggle')}
            disabled={
              relay?.status === 'connecting' || (!relay?.enabled && !relay?.serverUrl && !relayUrlDraft.trim())
            }
            checked={
              relay?.enabled === true ||
              relay?.status === 'connecting' ||
              relay?.status === 'connected' ||
              relay?.status === 'reconnecting'
            }
            onCheckedChange={toggleRelayEnabled}
          />
        </div>
      </div>

      <div className="flex flex-col gap-2.5">
        <div className="flex flex-col gap-1">
          <span className="text-body-sm font-medium text-ink-2">{t('remote.relayServerUrl')}</span>
          <div className="flex items-center gap-2">
            <Input
              size="sm"
              data-testid="remote-relay-url-input"
              className="flex-1 font-mono"
              value={relayUrlDraft}
              placeholder={t('remote.relayServerUrlPlaceholder')}
              onChange={(e) => setRelayUrlDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') saveRelayConfig();
              }}
            />
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid="remote-relay-save-btn"
              onClick={saveRelayConfig}
            >
              {t('remote.relaySave')}
            </Button>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-body-sm font-medium text-ink-2">{t('remote.relayToken')}</span>
              {relay?.hasToken ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="text-ink-3 hover:text-ink"
                  data-testid="remote-relay-clear-token-btn"
                  onClick={() => {
                    setRelayTokenDraft('');
                    postToHost({ type: 'setRemoteRelayConfig', payload: { token: '' } });
                  }}
                >
                  <span>{t('remote.relayTokenClear')}</span>
                </Button>
              ) : null}
            </div>
            <Input
              size="sm"
              type="password"
              autoComplete="off"
              data-testid="remote-relay-token-input"
              className="font-mono"
              value={relayTokenDraft}
              placeholder={
                relay?.hasToken ? t('remote.relayTokenSavedPlaceholder') : t('remote.relayTokenPlaceholder')
              }
              onChange={(e) => setRelayTokenDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') saveRelayConfig();
              }}
            />
          </div>

          <div className="flex flex-col gap-1">
            <span className="text-body-sm font-medium text-ink-2">{t('remote.relayTunnelId')}</span>
            <Input
              size="sm"
              data-testid="remote-relay-tunnel-id-input"
              className="font-mono"
              value={relayTunnelIdDraft}
              placeholder={t('remote.relayTunnelIdPlaceholder')}
              onChange={(e) => setRelayTunnelIdDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') saveRelayConfig();
              }}
            />
          </div>
        </div>

        <p className="m-0 text-caption leading-relaxed text-ink-3">{t('remote.relayHint')}</p>
      </div>

      {relay?.publicUrl ? (
        <div className="flex items-center justify-between gap-2 rounded-xl bg-canvas/80 px-3 py-2 dark:bg-page/55">
          <code
            className="min-w-0 flex-1 truncate font-mono text-caption text-ink"
            data-testid="remote-relay-public-url"
          >
            {relay.publicUrl}
          </code>
          <Button
            type="button"
            variant="secondary"
            size="xs"
            data-testid="remote-relay-copy-btn"
            onClick={() => copyRelayUrl(relay.publicUrl)}
          >
            {copiedRelayUrl ? <CheckIcon className="size-3 text-green" /> : <CopyIcon className="size-3" />}
            <span>{t('remote.relayCopyUrl')}</span>
          </Button>
        </div>
      ) : null}

      {relay?.error ? (
        <p className="m-0 rounded-xl bg-red-tint px-3 py-2 text-body-sm text-red" data-testid="remote-relay-error">
          {relay.error}
        </p>
      ) : null}
    </div>
  );
}
