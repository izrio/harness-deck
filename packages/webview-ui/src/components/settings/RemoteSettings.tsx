/**
 * 设置 -> 手机互通（方案 A：统一顶栏 + 3 列全局状态条 + 左右分栏工作台）：
 * - 顶部统一页头：标题 + 实时桥接状态徽章 | 三子页切换（手机网页 / IM 机器人 / 消息推送）| 全部断开 + 桥接总开关
 * - 3 列状态总览条（对齐账号页 SummaryStrip）：一屏掌握手机网页、IM 机器人、消息推送实时状态，点击可快捷跳转
 * - 手机网页：左 60% 分组访问入口（同网直连 LAN + 外网穿透 2×2 + 选中入口配置） / 右 40% 常驻扫码配对卡 + 底部已授权设备
 * - IM 机器人：2×2 平台 Bento 网格 + 单平台内联配置抽屉 + 配对码与已绑定用户
 * - 消息推送：推送策略 + Web Push + 3×3 品牌图标可视化 Webhook 渠道选择器
 * - 手机端（mobile-web）：保留当前设备会话面板（权限、Web Push 订阅、跨入口切换、安全退出）
 */
import { useEffect, useRef, useState } from 'react';
import type { RemoteRouteKind, RemoteWebhookPreset } from '@harness-deck/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Switch } from '@/components/ui/switch';
import { useT, type MessageKey } from '../../i18n.ts';
import { cn } from '../../lib/utils.ts';
import { useView } from '../../store.ts';
import { clearLinkDropJournal, getRecentLinkDrops, getTransportTelemetrySnapshot } from '../../transport.ts';
import { postToHost } from '../../vscode.ts';
import { ValuePill } from '../beautifului/index.ts';
import {
  ActivityIcon,
  BellIcon,
  ChatIcon,
  CheckIcon,
  CloudIcon,
  CopyIcon,
  QuestionIcon,
  ShieldOffIcon,
  SmartphoneIcon,
} from '../icons.tsx';
import { ImBotSettingsSection } from './ImBotSettingsSection.tsx';
import { isWebhookChannelConfigured } from './webhookChannels.ts';
import { MobileRemoteSelfPanel } from './remote/MobileRemoteSelfPanel.tsx';
import { RemoteDevicesSection } from './remote/RemoteDevicesSection.tsx';
import { RemotePairingSection } from './remote/RemotePairingSection.tsx';
import { RemotePushTab, type WebhookDraftState } from './remote/RemotePushTab.tsx';
import { RemoteRouteSection } from './remote/RemoteRouteSection.tsx';
import { RemoteSummaryStrip } from './remote/RemoteSummaryStrip.tsx';
import {
  detectPreferredRoute,
  IM_BOT_PLATFORMS,
  isRouteReady,
  useCopyFeedback,
  type RemoteSubTab,
} from './remote/remoteUtils.ts';

const CF_RELAY_DEPLOY_SNIPPET = `cd packages/relay/cloudflare
npx wrangler secret put HALO_RELAY_AUTH_TOKEN
npx wrangler deploy`;

export function RemoteSettings() {
  const clientSurface = useView((s) => s.clientSurface);
  const clientScope = useView((s) => s.clientScope);
  if (clientSurface === 'mobile-web') {
    if (clientScope === 'read-only') {
      return <MobileRemoteSelfPanel />;
    }
    return (
      <div className="flex flex-col gap-6">
        <MobileRemoteSelfPanel />
        <IdeRemoteSettingsPanel />
      </div>
    );
  }
  return <IdeRemoteSettingsPanel />;
}

function IdeRemoteSettingsPanel() {
  const t = useT();
  const remote = useView((s) => s.remote);

  const [activeTab, setActiveTab] = useState<RemoteSubTab>('web');
  const [routeKind, setRouteKind] = useState<RemoteRouteKind>(() => detectPreferredRoute(remote));
  const [webhookDraft, setWebhookDraft] = useState<WebhookDraftState>(() => ({
    url: remote?.push?.webhook.url ?? '',
    secret: remote?.push?.webhook.secret ?? '',
    chatId: remote?.push?.webhook.chatId ?? '',
    group: remote?.push?.webhook.group ?? '',
  }));
  const [webhookConfigExpanded, setWebhookConfigExpanded] = useState(false);
  const [telemetryRev, setTelemetryRev] = useState(0);
  const [copiedCfCmd, copyCfCmd] = useCopyFeedback();

  // 自动跟随新就绪的外网入口（例如刚开启公网临时隧道、Tailscale Serve、自建中转或保存自定义隧道）
  const prevExternalReadyRef = useRef({
    quickTunnel: Boolean(remote?.quickTunnel?.status === 'running' && remote.quickTunnel.url),
    tailscale: Boolean(remote?.tailscale?.serveEnabled && remote.tailscale.serveUrl),
    relay: Boolean(remote?.relay?.status === 'connected' && remote.relay.publicUrl),
    tunnel: Boolean(remote?.tunnelUrl),
  });

  useEffect(() => {
    const qtReady = Boolean(remote?.quickTunnel?.status === 'running' && remote.quickTunnel.url);
    const tsReady = Boolean(remote?.tailscale?.serveEnabled && remote.tailscale.serveUrl);
    const relayReady = Boolean(remote?.relay?.status === 'connected' && remote.relay.publicUrl);
    const byoReady = Boolean(remote?.tunnelUrl);
    const prev = prevExternalReadyRef.current;

    if (relayReady && !prev.relay) {
      setRouteKind('relay');
    } else if (qtReady && !prev.quickTunnel) {
      setRouteKind('quick-tunnel');
    } else if (tsReady && !prev.tailscale) {
      setRouteKind('tailscale');
    } else if (byoReady && !prev.tunnel) {
      setRouteKind('tunnel');
    }

    prevExternalReadyRef.current = { quickTunnel: qtReady, tailscale: tsReady, relay: relayReady, tunnel: byoReady };
  }, [
    remote?.quickTunnel?.status,
    remote?.quickTunnel?.url,
    remote?.tailscale?.serveEnabled,
    remote?.tailscale?.serveUrl,
    remote?.relay?.status,
    remote?.relay?.publicUrl,
    remote?.tunnelUrl,
  ]);

  useEffect(() => {
    setWebhookDraft({
      url: remote?.push?.webhook.url ?? '',
      secret: remote?.push?.webhook.secret ?? '',
      chatId: remote?.push?.webhook.chatId ?? '',
      group: remote?.push?.webhook.group ?? '',
    });
  }, [
    remote?.push?.webhook.preset,
    remote?.push?.webhook.url,
    remote?.push?.webhook.secret,
    remote?.push?.webhook.chatId,
    remote?.push?.webhook.group,
  ]);

  const enabled = remote?.enabled === true;
  const running = remote?.running === true;
  const connectedClients = remote?.connectedClients ?? 0;
  const devices = remote?.devices ?? [];
  const pairing = remote?.pairing;
  const push = remote?.push ?? {
    webPushEnabled: true,
    suppressWhenFocused: true,
    webhook: { enabled: false, preset: 'bark' as RemoteWebhookPreset, url: '' },
  };

  // Tab 状态摘要
  const botChannels = remote?.bots?.channels;
  const connectedBotPlatforms = botChannels
    ? IM_BOT_PLATFORMS.filter((p) => botChannels[p]?.status === 'connected')
    : [];
  const connectedBotCount = connectedBotPlatforms.length;
  const busyBotCount = botChannels
    ? IM_BOT_PLATFORMS.filter(
        (p) => botChannels[p]?.status === 'connecting' || botChannels[p]?.status === 'reconnecting',
      ).length
    : 0;
  const errorBotCount = botChannels
    ? IM_BOT_PLATFORMS.filter((p) => botChannels[p]?.enabled && botChannels[p]?.status === 'error').length
    : 0;

  const pushSubscribedDevices = devices.filter((d) => d.pushSubscribed).length;
  const activeWebhookConfigured = isWebhookChannelConfigured(push.webhook.preset, {
    url: webhookDraft.url,
    ...(webhookDraft.secret ? { secret: webhookDraft.secret } : {}),
    ...(webhookDraft.chatId ? { chatId: webhookDraft.chatId } : {}),
    ...(webhookDraft.group ? { group: webhookDraft.group } : {}),
  });
  const pushActive =
    (push.webPushEnabled && pushSubscribedDevices > 0) || (push.webhook.enabled && activeWebhookConfigured);

  const selectedRouteReady = isRouteReady(routeKind, remote);

  const localTelemetry = getTransportTelemetrySnapshot();
  const recentDrops = getRecentLinkDrops();
  const hostTelemetry = remote?.telemetry;
  const activeTelemetryRoute = localTelemetry.activeRouteKind ?? routeKind;
  const activeTelemetryRtt = hostTelemetry?.rttMs ?? localTelemetry.activeRouteRttMs;
  const activeDropsCount = localTelemetry.recentDropsCount || hostTelemetry?.reconnectCount || 0;
  const lastDrop = recentDrops[recentDrops.length - 1];
  const compressionSavedPct =
    hostTelemetry?.compressionRatio !== undefined && hostTelemetry.compressionRatio > 0 && hostTelemetry.compressionRatio < 1
      ? Math.round((1 - hostTelemetry.compressionRatio) * 100)
      : undefined;
  const showTelemetry =
    enabled ||
    running ||
    Boolean(hostTelemetry) ||
    localTelemetry.activeRouteKind !== undefined ||
    localTelemetry.recentDropsCount > 0;
  void telemetryRev;

  return (
    <div className="flex flex-col gap-5" data-testid="settings-remote">
      {/* 顶部统一页头：标题+状态徽章 | 三子页切换 | 全部断开+桥接总开关 */}
      <div
        data-testid="remote-bridge-section"
        className="flex flex-wrap items-center justify-between gap-3 border-b border-line/60 pb-4"
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <h2 className="m-0 flex items-center gap-2 text-heading font-semibold tracking-tight text-ink">
            <SmartphoneIcon className="size-4 shrink-0 text-ink-2" />
            <span>{t('remote.pageTitle')}</span>
          </h2>
          <ValuePill tone={running ? 'green' : 'neutral'} className="gap-1.5 px-2 py-0.5 text-micro tabular-nums">
            <span aria-hidden="true" className={cn('size-1.5 rounded-full', running ? 'bg-green' : 'bg-ink-4')} />
            <span>
              {running ? t('remote.header.listening', remote?.port ?? 0) : t('remote.header.stopped')}
            </span>
          </ValuePill>
        </div>

        <div
          role="tablist"
          aria-label={t('remote.pageTitle')}
          className="inline-flex h-ctl-sm max-w-full items-center gap-0.5 overflow-x-auto rounded-lg border border-line/65 bg-field/65 p-0.5 dark:bg-surface/75"
        >
          <Button
            type="button"
            role="tab"
            variant="ghost"
            size="xs"
            aria-selected={activeTab === 'web'}
            data-testid="remote-tab-web"
            onClick={() => setActiveTab('web')}
            className={cn(
              'gap-1.5 px-2.5',
              activeTab === 'web'
                ? 'bg-surface font-medium text-ink shadow-xs hover:bg-surface hover:text-ink dark:bg-hover'
                : 'text-ink-3 hover:text-ink',
            )}
          >
            <SmartphoneIcon className="size-3.5 shrink-0" />
            <span>{t('remote.tab.web')}</span>
            {running ? (
              <span className="inline-flex items-center gap-1 text-micro font-normal text-green tabular-nums">
                <span aria-hidden="true" className="size-1.5 rounded-full bg-green" />
                {connectedClients > 0 ? <span>{connectedClients}</span> : null}
              </span>
            ) : null}
          </Button>

          <Button
            type="button"
            role="tab"
            variant="ghost"
            size="xs"
            aria-selected={activeTab === 'imbot'}
            data-testid="remote-tab-imbot"
            onClick={() => setActiveTab('imbot')}
            className={cn(
              'gap-1.5 px-2.5',
              activeTab === 'imbot'
                ? 'bg-surface font-medium text-ink shadow-xs hover:bg-surface hover:text-ink dark:bg-hover'
                : 'text-ink-3 hover:text-ink',
            )}
          >
            <ChatIcon className="size-3.5 shrink-0" />
            <span>{t('remote.tab.imbot')}</span>
            {connectedBotCount > 0 ? (
              <span className="inline-flex items-center gap-1 text-micro font-normal text-green tabular-nums">
                <span aria-hidden="true" className="size-1.5 rounded-full bg-green" />
                <span>{connectedBotCount}</span>
              </span>
            ) : busyBotCount > 0 ? (
              <span aria-hidden="true" className="size-1.5 rounded-full bg-orange" />
            ) : errorBotCount > 0 ? (
              <span aria-hidden="true" className="size-1.5 rounded-full bg-red" />
            ) : null}
          </Button>

          <Button
            type="button"
            role="tab"
            variant="ghost"
            size="xs"
            aria-selected={activeTab === 'push'}
            data-testid="remote-tab-push"
            onClick={() => setActiveTab('push')}
            className={cn(
              'gap-1.5 px-2.5',
              activeTab === 'push'
                ? 'bg-surface font-medium text-ink shadow-xs hover:bg-surface hover:text-ink dark:bg-hover'
                : 'text-ink-3 hover:text-ink',
            )}
          >
            <BellIcon className="size-3.5 shrink-0" />
            <span>{t('remote.tab.push')}</span>
            {pushActive ? <span aria-hidden="true" className="size-1.5 rounded-full bg-green" /> : null}
          </Button>
        </div>

        <div className="flex shrink-0 items-center gap-2.5">
          {running && (connectedClients > 0 || Boolean(pairing)) ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="text-ink-2 hover:text-ink"
              data-testid="remote-disconnect-all-btn"
              onClick={() => postToHost({ type: 'disconnectAllRemote', payload: {} })}
            >
              <ShieldOffIcon className="size-3.5" />
              <span>{t('remote.disconnectAll')}</span>
            </Button>
          ) : null}
          <Switch
            data-testid="remote-enabled-switch"
            aria-label={t('remote.enabled')}
            title={t('remote.enabledHint')}
            checked={enabled}
            onCheckedChange={(checked) => postToHost({ type: 'setRemoteEnabled', payload: { enabled: checked } })}
          />
        </div>
      </div>

      {remote?.error ? (
        <p className="m-0 rounded-xl bg-red-tint px-3.5 py-2.5 text-body-sm text-red">{remote.error}</p>
      ) : null}

      {/* 3 列全局状态总览条 */}
      <RemoteSummaryStrip
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        running={running}
        connectedClients={connectedClients}
        routeKind={routeKind}
        connectedBotPlatforms={connectedBotPlatforms}
        busyBotCount={busyBotCount}
        errorBotCount={errorBotCount}
        push={push}
        pushSubscribedDevices={pushSubscribedDevices}
        activeWebhookConfigured={activeWebhookConfigured}
      />

      {/* Tab 1：手机网页（60/40 左右分栏：访问入口 + 常驻扫码配对，下方已授权设备） */}
      {activeTab === 'web' ? (
        <div className="flex flex-col gap-6" data-testid="remote-panel-web">
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1.45fr)_minmax(290px,1fr)] lg:items-start">
            <div className="flex min-w-0 flex-col gap-3">
              <RemoteRouteSection
                remote={remote}
                running={running}
                routeKind={routeKind}
                onRouteKindChange={setRouteKind}
              />

              {/* Cloudflare Workers Relay 轻量部署指引 */}
              <div
                data-testid="remote-cf-relay-bar"
                className="flex items-center justify-between gap-3 rounded-2xl bg-field/55 px-4 py-2.5 dark:bg-surface/65"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <CloudIcon className="size-3.5 shrink-0 text-ink-2" />
                  <span className="truncate text-[13px] text-ink">{t('settings.remote.cloudflare.title')}</span>
                  <Popover>
                    <PopoverTrigger asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        className="text-ink-3 hover:text-ink"
                        aria-label={t('settings.remote.cloudflare.deployGuide')}
                        data-testid="remote-cf-relay-guide-btn"
                      >
                        <QuestionIcon className="size-3.5" />
                      </Button>
                    </PopoverTrigger>
                    <PopoverContent align="start" className="w-80 p-3.5">
                      <div className="flex flex-col gap-2">
                        <span className="text-body-sm font-medium text-ink">
                          {t('settings.remote.cloudflare.deployGuide')}
                        </span>
                        <pre className="m-0 overflow-x-auto rounded-lg bg-field/80 px-2.5 py-2 font-mono text-micro leading-relaxed text-ink dark:bg-surface/80">
                          {CF_RELAY_DEPLOY_SNIPPET}
                        </pre>
                        <div className="flex justify-end">
                          <Button
                            type="button"
                            variant="secondary"
                            size="xs"
                            data-testid="remote-cf-relay-copy-btn"
                            onClick={() => copyCfCmd(CF_RELAY_DEPLOY_SNIPPET)}
                          >
                            {copiedCfCmd ? (
                              <CheckIcon className="size-3 text-green" />
                            ) : (
                              <CopyIcon className="size-3" />
                            )}
                            <span>{copiedCfCmd ? t('settings.cli.copied') : t('remote.relayDeployCopyCmd')}</span>
                          </Button>
                        </div>
                      </div>
                    </PopoverContent>
                  </Popover>
                </div>
                <Badge variant="outline" className="font-mono text-micro text-ink-2">
                  packages/relay/cloudflare
                </Badge>
              </div>
            </div>

            <RemotePairingSection
              running={running}
              routeKind={routeKind}
              selectedRouteReady={selectedRouteReady}
              defaultScope={remote?.scope}
              pairing={pairing}
            />
          </div>

          {showTelemetry ? (
            <div
              data-testid="remote-telemetry-strip"
              className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 rounded-2xl bg-field/55 px-4 py-3 tabular-nums dark:bg-surface/65"
            >
              <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5">
                <span className="inline-flex items-center gap-1.5 text-body-sm font-medium text-ink">
                  <ActivityIcon className="size-3.5 text-ink-2" />
                  <span>{t('settings.remote.telemetry.title')}</span>
                </span>
                <span className="inline-flex items-center gap-1.5 text-caption text-ink-2">
                  <span className="text-ink-3">{t('settings.remote.telemetry.activeRoute')}</span>
                  <span className="font-medium text-ink">
                    {t(`settings.remote.telemetry.route.${activeTelemetryRoute}` as MessageKey)}
                  </span>
                </span>
                <span className="inline-flex items-center gap-1.5 text-caption text-ink-2">
                  <span className="text-ink-3">{t('settings.remote.telemetry.rtt')}</span>
                  <span className="font-mono font-medium text-ink" data-testid="remote-telemetry-rtt">
                    {activeTelemetryRtt !== undefined ? `${activeTelemetryRtt} ms` : '—'}
                  </span>
                </span>
                <span className="inline-flex items-center gap-1.5 text-caption text-ink-2">
                  <span className="text-ink-3">{t('settings.remote.telemetry.drops')}</span>
                  <span
                    className={cn('font-medium', activeDropsCount > 0 ? 'text-orange' : 'text-ink')}
                    data-testid="remote-telemetry-drops"
                  >
                    {activeDropsCount > 0
                      ? t('settings.remote.telemetry.recentDrops', activeDropsCount)
                      : t('settings.remote.telemetry.noDrops')}
                  </span>
                </span>
                {compressionSavedPct !== undefined ? (
                  <Badge variant="secondary" className="font-mono">
                    {t('settings.remote.telemetry.compressionSaved', compressionSavedPct)}
                  </Badge>
                ) : null}
                {lastDrop?.reason ? (
                  <span className="max-w-52 truncate text-micro text-ink-3" title={lastDrop.reason}>
                    {t('settings.remote.telemetry.lastDropReason', lastDrop.reason)}
                  </span>
                ) : null}
              </div>

              {localTelemetry.recentDropsCount > 0 ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-testid="remote-telemetry-clear-btn"
                  onClick={() => {
                    clearLinkDropJournal();
                    setTelemetryRev((n) => n + 1);
                  }}
                >
                  {t('settings.remote.telemetry.clearDrops')}
                </Button>
              ) : null}
            </div>
          ) : null}

          <RemoteDevicesSection devices={devices} />
        </div>
      ) : null}

      {/* Tab 2：IM 机器人双向聊天 */}
      {activeTab === 'imbot' ? (
        <div className="flex flex-col gap-6" data-testid="remote-panel-imbot">
          <ImBotSettingsSection bots={remote?.bots} />
        </div>
      ) : null}

      {/* Tab 3：消息推送 */}
      {activeTab === 'push' ? (
        <div className="flex flex-col gap-6" data-testid="remote-panel-push">
          <RemotePushTab
            push={push}
            pushSubscribedDevices={pushSubscribedDevices}
            activeWebhookConfigured={activeWebhookConfigured}
            webhookDraft={webhookDraft}
            webhookConfigExpanded={webhookConfigExpanded}
            onWebhookDraftChange={setWebhookDraft}
            onToggleWebhookConfigExpanded={() => setWebhookConfigExpanded((prev) => !prev)}
          />
        </div>
      ) : null}
    </div>
  );
}
