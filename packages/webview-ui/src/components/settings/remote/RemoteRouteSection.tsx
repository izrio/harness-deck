import { useEffect, useState } from 'react';
import type { RemoteRouteKind, RemoteState } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { useT, type MessageKey } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import { postToHost } from '../../../vscode.ts';
import { ValuePill } from '../../beautifului/index.ts';
import {
  CheckIcon,
  CopyIcon,
  GlobeIcon,
  LinkIcon,
  RefreshIcon,
  ServerIcon,
  ShieldIcon,
  SpinnerIcon,
  WifiIcon,
} from '../../icons.tsx';
import { RemoteRelayPanel } from './RemoteRelayPanel.tsx';
import { useCopyFeedback } from './remoteUtils.ts';

const EXTERNAL_ROUTE_KINDS: readonly Exclude<RemoteRouteKind, 'lan'>[] = [
  'quick-tunnel',
  'tailscale',
  'relay',
  'tunnel',
];

export function RemoteRouteSection({
  remote,
  running,
  routeKind,
  onRouteKindChange,
}: {
  readonly remote: RemoteState | undefined;
  readonly running: boolean;
  readonly routeKind: RemoteRouteKind;
  readonly onRouteKindChange: (kind: RemoteRouteKind) => void;
}) {
  const t = useT();
  const tailscale = remote?.tailscale;
  const quickTunnel = remote?.quickTunnel;
  const relay = remote?.relay;

  const [tunnelDraft, setTunnelDraft] = useState(remote?.tunnelUrl ?? '');
  const [copiedWslCmd, copyWslCmd] = useCopyFeedback();
  const [copiedQuickTunnel, copyQuickTunnel] = useCopyFeedback();

  useEffect(() => {
    setTunnelDraft(remote?.tunnelUrl ?? '');
  }, [remote?.tunnelUrl]);

  const routeCardMeta = (kind: RemoteRouteKind) => {
    switch (kind) {
      case 'lan':
        return {
          icon: <WifiIcon className="size-4 shrink-0" />,
          ready: true,
          statusText: remote?.selectedHost
            ? `${remote.selectedHost} · ${t('remote.routeDesc.lan')}`
            : t('remote.routeDesc.lan'),
          pillTone: running ? ('green' as const) : ('neutral' as const),
          dotClass: running ? 'bg-green' : 'bg-ink-4',
        };
      case 'quick-tunnel': {
        if (quickTunnel?.status === 'running' && quickTunnel.url) {
          return {
            icon: <GlobeIcon className="size-4 shrink-0" />,
            ready: true,
            statusText: t('remote.routeStatus.active'),
            pillTone: 'green' as const,
            dotClass: 'bg-green',
          };
        }
        if (quickTunnel?.status === 'starting') {
          return {
            icon: <GlobeIcon className="size-4 shrink-0" />,
            ready: false,
            statusText: t('remote.routeStatus.starting'),
            pillTone: 'orange' as const,
            dotClass: 'bg-orange',
          };
        }
        if (quickTunnel && !quickTunnel.installed) {
          return {
            icon: <GlobeIcon className="size-4 shrink-0" />,
            ready: false,
            statusText: t('remote.routeStatus.notInstalled'),
            pillTone: 'neutral' as const,
            dotClass: 'bg-ink-4/60',
          };
        }
        return {
          icon: <GlobeIcon className="size-4 shrink-0" />,
          ready: false,
          statusText: t('remote.routeStatus.off'),
          pillTone: 'neutral' as const,
          dotClass: 'bg-ink-4/60',
        };
      }
      case 'tailscale': {
        if (tailscale?.serveEnabled && tailscale.serveUrl) {
          return {
            icon: <ShieldIcon className="size-4 shrink-0" />,
            ready: true,
            statusText: t('remote.routeStatus.active'),
            pillTone: 'green' as const,
            dotClass: 'bg-green',
          };
        }
        if (!tailscale) {
          return {
            icon: <ShieldIcon className="size-4 shrink-0" />,
            ready: false,
            statusText: t('remote.routeStatus.unprobed'),
            pillTone: 'neutral' as const,
            dotClass: 'bg-ink-4/60',
          };
        }
        if (!tailscale.installed) {
          return {
            icon: <ShieldIcon className="size-4 shrink-0" />,
            ready: false,
            statusText: t('remote.routeStatus.notInstalled'),
            pillTone: 'neutral' as const,
            dotClass: 'bg-ink-4/60',
          };
        }
        return {
          icon: <ShieldIcon className="size-4 shrink-0" />,
          ready: false,
          statusText: t('remote.routeStatus.off'),
          pillTone: 'neutral' as const,
          dotClass: 'bg-ink-4/60',
        };
      }
      case 'relay': {
        if (relay?.status === 'connected' && relay.publicUrl) {
          return {
            icon: <ServerIcon className="size-4 shrink-0" />,
            ready: true,
            statusText: t('remote.routeStatus.active'),
            pillTone: 'green' as const,
            dotClass: 'bg-green',
          };
        }
        if (relay?.status === 'connecting') {
          return {
            icon: <ServerIcon className="size-4 shrink-0" />,
            ready: false,
            statusText: t('remote.routeStatus.starting'),
            pillTone: 'orange' as const,
            dotClass: 'bg-orange',
          };
        }
        if (relay?.status === 'reconnecting') {
          return {
            icon: <ServerIcon className="size-4 shrink-0" />,
            ready: false,
            statusText: t('remote.routeStatus.reconnecting'),
            pillTone: 'orange' as const,
            dotClass: 'bg-orange',
          };
        }
        if (relay?.status === 'error') {
          return {
            icon: <ServerIcon className="size-4 shrink-0" />,
            ready: false,
            statusText: t('remote.routeStatus.error'),
            pillTone: 'red' as const,
            dotClass: 'bg-red',
          };
        }
        return {
          icon: <ServerIcon className="size-4 shrink-0" />,
          ready: false,
          statusText: relay?.serverUrl ? t('remote.routeStatus.off') : t('remote.routeStatus.notConfigured'),
          pillTone: 'neutral' as const,
          dotClass: 'bg-ink-4/60',
        };
      }
      case 'tunnel': {
        const hasUrl = Boolean(remote?.tunnelUrl);
        return {
          icon: <LinkIcon className="size-4 shrink-0" />,
          ready: hasUrl,
          statusText: hasUrl ? t('remote.routeStatus.ready') : t('remote.routeStatus.notConfigured'),
          pillTone: hasUrl ? ('green' as const) : ('neutral' as const),
          dotClass: hasUrl ? 'bg-green' : 'bg-ink-4/60',
        };
      }
    }
  };

  const lanMeta = routeCardMeta('lan');
  const lanActive = routeKind === 'lan';

  return (
    <Card
      data-testid="remote-network-section"
      className="gap-0 overflow-hidden rounded-2xl border border-line/75 bg-surface p-4 shadow-none dark:bg-surface/85 dark:inset-shadow-[0_1px_rgb(255_255_255/4%)]"
    >
      <div className="flex flex-col gap-4">
        <div className="flex items-center justify-between gap-2">
          <h3 className="m-0 text-body font-semibold tracking-tight text-ink">{t('remote.routesTitle')}</h3>
        </div>

        {/* 路由选择区：分为同网直连 + 外网穿透 2×2 */}
        <div className="flex flex-col gap-3" role="radiogroup" aria-label={t('remote.pairingRoute')}>
          {/* 分组 1：同网直连（LAN） */}
          <div className="flex flex-col gap-1.5">
            <span className="text-micro font-medium text-ink-3">{t('remote.routeGroup.lan')}</span>
            <button
              type="button"
              role="radio"
              aria-checked={lanActive}
              data-testid="remote-route-card-lan"
              onClick={() => onRouteKindChange('lan')}
              className={cn(
                'flex w-full cursor-pointer items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 text-left transition-colors',
                lanActive
                  ? 'border-brand/60 bg-accent-tint/20 ring-1 ring-brand/25 dark:bg-accent-tint/15'
                  : 'border-line/70 bg-field/40 hover:bg-field/75 dark:bg-page/35 dark:hover:bg-page/60',
              )}
            >
              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                <span className={cn('inline-flex shrink-0 items-center', lanActive ? 'text-accent-ink' : 'text-ink-2')}>
                  {lanMeta.icon}
                </span>
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="truncate text-body-sm leading-4 font-medium text-ink">{t('remote.route.lan')}</span>
                  <span className="truncate font-mono text-micro leading-3.5 text-ink-3">{lanMeta.statusText}</span>
                </div>
              </div>
              <span aria-hidden="true" className={cn('size-2 shrink-0 rounded-full', lanMeta.dotClass)} />
            </button>
          </div>

          {/* 分组 2：外网穿透（2×2 卡片） */}
          <div className="flex flex-col gap-1.5">
            <span className="text-micro font-medium text-ink-3">{t('remote.routeGroup.external')}</span>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {EXTERNAL_ROUTE_KINDS.map((kind) => {
                const active = routeKind === kind;
                const meta = routeCardMeta(kind);
                return (
                  <button
                    key={kind}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    data-testid={`remote-route-card-${kind}`}
                    onClick={() => onRouteKindChange(kind)}
                    className={cn(
                      'flex min-w-0 cursor-pointer items-center justify-between gap-2 rounded-xl border px-3 py-2.5 text-left transition-colors',
                      active
                        ? 'border-brand/60 bg-accent-tint/20 ring-1 ring-brand/25 dark:bg-accent-tint/15'
                        : 'border-line/70 bg-field/40 hover:bg-field/75 dark:bg-page/35 dark:hover:bg-page/60',
                    )}
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <span
                        className={cn('inline-flex shrink-0 items-center', active ? 'text-accent-ink' : 'text-ink-2')}
                      >
                        {meta.icon}
                      </span>
                      <span className="truncate text-body-sm leading-4 font-medium text-ink">
                        {t(`remote.route.${kind}` as MessageKey)}
                      </span>
                    </div>
                    <ValuePill tone={meta.pillTone} className="shrink-0 px-1.5 py-0.5 text-micro">
                      {meta.statusText}
                    </ValuePill>
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* 选中路由的专属配置内嵌面板 */}
        <div className="rounded-xl bg-field/55 px-3.5 py-3 dark:bg-page/55">
          {routeKind === 'lan' ? (
            <div className="flex flex-col gap-3" data-testid="remote-route-panel-lan">
              <div className="flex flex-col gap-1.5">
                <span className="text-caption font-medium text-ink-2">{t('remote.lanHost')}</span>
                <div className="flex items-center gap-2">
                  <Select
                    value={remote?.selectedHost || ((remote?.interfaces ?? []).length === 0 ? '127.0.0.1' : undefined)}
                    onValueChange={(value) => postToHost({ type: 'setRemoteConfig', payload: { selectedHost: value } })}
                  >
                    <SelectTrigger
                      id="remote-lan-select"
                      size="sm"
                      className="min-w-0 flex-1"
                      data-testid="remote-lan-select"
                      aria-label={t('remote.lanHost')}
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {(remote?.interfaces ?? []).length === 0 ? (
                        <SelectItem value="127.0.0.1">127.0.0.1</SelectItem>
                      ) : (
                        (remote?.interfaces ?? []).map((iface) => (
                          <SelectItem key={`${iface.name}-${iface.address}`} value={iface.address}>
                            {iface.address} ({iface.name})
                          </SelectItem>
                        ))
                      )}
                    </SelectContent>
                  </Select>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    className="shrink-0"
                    data-testid="remote-refresh-network-btn"
                    onClick={() => postToHost({ type: 'refreshRemoteNetwork', payload: {} })}
                  >
                    <RefreshIcon className="size-3.5" />
                    <span>{t('remote.refreshNetwork')}</span>
                  </Button>
                </div>
                <p className="m-0 text-caption leading-relaxed text-ink-3">{t('remote.lanHostHint')}</p>
              </div>

              {remote?.wslNat?.active ? (
                <div
                  data-testid="remote-wsl-nat-card"
                  className="flex flex-col gap-2 rounded-xl bg-canvas/85 px-3 py-2.5 dark:bg-surface/65"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-body-sm font-medium text-ink">{t('remote.wslNatTitle')}</span>
                    <ValuePill tone={remote.wslNat.portProxyConfigured ? 'green' : 'orange'}>
                      {remote.wslNat.portProxyConfigured ? t('remote.wslNatReady') : t('remote.wslNatNeeded')}
                    </ValuePill>
                  </div>
                  <p className="m-0 text-caption leading-relaxed text-ink-3">
                    {remote.wslNat.portProxyConfigured
                      ? t(
                          'remote.wslNatReadyHint',
                          remote.wslNat.windowsAddress,
                          remote.port ?? 37890,
                          remote.wslNat.wslAddress,
                        )
                      : t('remote.wslNatNeededHint', remote.wslNat.windowsAddress, remote.wslNat.wslAddress)}
                  </p>
                  {!remote.wslNat.portProxyConfigured ? (
                    <>
                      <code
                        data-testid="remote-wsl-nat-cmd"
                        className="block rounded-lg bg-field/80 px-2.5 py-2 font-mono text-caption break-all text-ink dark:bg-page/80"
                      >
                        {remote.wslNat.setupCommand}
                      </code>
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          type="button"
                          variant="secondary"
                          size="xs"
                          data-testid="remote-copy-wsl-cmd-btn"
                          onClick={() => copyWslCmd(remote.wslNat?.setupCommand)}
                        >
                          {copiedWslCmd ? <CheckIcon className="size-3 text-green" /> : <CopyIcon className="size-3" />}
                          <span>{t('remote.wslNatCopyCmd')}</span>
                        </Button>
                      </div>
                    </>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}

          {routeKind === 'quick-tunnel' ? (
            <div className="flex flex-col gap-3" data-testid="remote-quick-tunnel-block">
              <div className="flex items-center justify-between gap-3">
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span className="text-body-sm leading-5 font-medium text-ink">{t('remote.quickTunnelTitle')}</span>
                  {quickTunnel?.status === 'starting' ? (
                    <span className="inline-flex items-center gap-1 text-caption font-normal text-accent-ink">
                      <SpinnerIcon className="size-3" />
                      <span>{t('remote.quickTunnelStarting')}</span>
                    </span>
                  ) : quickTunnel?.status === 'running' ? (
                    <span className="text-caption font-normal text-green">{t('remote.quickTunnelReady')}</span>
                  ) : null}
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="text-ink-2 hover:text-ink"
                    data-testid="remote-quick-tunnel-probe-btn"
                    onClick={() => postToHost({ type: 'probeQuickTunnel', payload: {} })}
                  >
                    <RefreshIcon className="size-3" />
                    <span>{t('remote.quickTunnelProbe')}</span>
                  </Button>
                  <Switch
                    data-testid="remote-quick-tunnel-switch"
                    aria-label={t('remote.quickTunnelToggle')}
                    disabled={quickTunnel?.status === 'starting' || quickTunnel?.installed === false}
                    checked={quickTunnel?.status === 'running' || quickTunnel?.status === 'starting'}
                    onCheckedChange={(checked) =>
                      postToHost({ type: 'setQuickTunnelEnabled', payload: { enabled: checked } })
                    }
                  />
                </div>
              </div>
              {quickTunnel && !quickTunnel.installed ? (
                <p className="m-0 text-caption leading-relaxed text-ink-3">{t('remote.quickTunnelNotInstalled')}</p>
              ) : quickTunnel?.url ? (
                <div className="flex items-center justify-between gap-2 rounded-xl bg-canvas/85 px-3 py-2 dark:bg-surface/65">
                  <code
                    className="min-w-0 flex-1 truncate font-mono text-caption text-ink"
                    data-testid="remote-quick-tunnel-url"
                  >
                    {quickTunnel.url}
                  </code>
                  <Button
                    type="button"
                    variant="secondary"
                    size="xs"
                    data-testid="remote-quick-tunnel-copy-btn"
                    onClick={() => copyQuickTunnel(quickTunnel.url)}
                  >
                    {copiedQuickTunnel ? <CheckIcon className="size-3 text-green" /> : <CopyIcon className="size-3" />}
                    <span>{t('remote.quickTunnelCopyUrl')}</span>
                  </Button>
                </div>
              ) : quickTunnel?.error ? (
                <p className="m-0 text-caption text-red">{quickTunnel.error}</p>
              ) : null}
            </div>
          ) : null}

          {routeKind === 'tailscale' ? (
            <div className="flex flex-col gap-3" data-testid="remote-route-panel-tailscale">
              <div className="flex items-center justify-between gap-3">
                <span className="text-body-sm leading-5 font-medium text-ink">{t('remote.tailscaleTitle')}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="text-ink-2 hover:text-ink"
                  data-testid="remote-tailscale-probe-btn"
                  onClick={() => postToHost({ type: 'probeTailscale', payload: {} })}
                >
                  <RefreshIcon className="size-3" />
                  <span>{t('remote.tailscaleProbe')}</span>
                </Button>
              </div>
              {!tailscale ? (
                <p className="m-0 text-caption leading-relaxed text-ink-3">{t('remote.tailscalePromptProbe')}</p>
              ) : !tailscale.installed ? (
                <p className="m-0 text-caption leading-relaxed text-ink-3">{t('remote.tailscaleNotInstalled')}</p>
              ) : !tailscale.loggedIn ? (
                <p className="m-0 text-caption leading-relaxed text-ink-3">
                  {t('remote.tailscaleNotLoggedIn', tailscale.error ?? 'Not running')}
                </p>
              ) : (
                <div className="flex items-center justify-between gap-3 rounded-xl bg-canvas/85 px-3 py-2.5 dark:bg-surface/65">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-body-sm font-medium text-ink">
                      {t('remote.tailscaleReady', tailscale.dnsName ?? '')}
                    </div>
                    <div className="truncate text-caption text-ink-3">
                      {t('remote.tailscaleServeHint', tailscale.serveUrl ?? '')}
                    </div>
                  </div>
                  <Switch
                    data-testid="remote-tailscale-serve-switch"
                    aria-label={t('remote.tailscaleServeToggle')}
                    checked={tailscale.serveEnabled === true}
                    onCheckedChange={(checked) =>
                      postToHost({ type: 'configureTailscaleServe', payload: { enabled: checked } })
                    }
                  />
                </div>
              )}
            </div>
          ) : null}

          {routeKind === 'relay' ? <RemoteRelayPanel relay={relay} embedded /> : null}

          {routeKind === 'tunnel' ? (
            <div className="flex flex-col gap-2" data-testid="remote-route-panel-tunnel">
              <span className="text-body-sm leading-5 font-medium text-ink">{t('remote.tunnelUrl')}</span>
              <div className="flex items-center gap-2">
                <Input
                  size="sm"
                  data-testid="remote-tunnel-input"
                  className="flex-1 font-mono"
                  value={tunnelDraft}
                  placeholder={t('remote.tunnelUrlPlaceholder')}
                  onChange={(e) => setTunnelDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      postToHost({ type: 'setRemoteConfig', payload: { tunnelUrl: tunnelDraft.trim() } });
                    }
                  }}
                />
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  data-testid="remote-tunnel-save-btn"
                  onClick={() => postToHost({ type: 'setRemoteConfig', payload: { tunnelUrl: tunnelDraft.trim() } })}
                >
                  {t('remote.tunnelSave')}
                </Button>
              </div>
              <p className="m-0 text-caption leading-relaxed text-ink-3">{t('remote.tunnelUrlHint')}</p>
            </div>
          ) : null}
        </div>
      </div>
    </Card>
  );
}
