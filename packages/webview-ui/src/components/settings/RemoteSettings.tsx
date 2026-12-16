/**
 * 设置 -> 远程互通（HD-23 / HD-26 / HD-27）：
 * 按「手机网页 / IM 机器人 / 消息推送」三大独立能力分栏，每个分栏内部遵循严格的线性操作顺序：
 * - 手机网页：桥接开关 → 1. 选择访问入口（LAN / 公网临时隧道 / Tailscale / 自定义隧道）→ 2. 扫码配对（含权限选择）→ 3. 已授权设备
 * - IM 机器人：1. 配置并启用机器人通道 → 2. 生成配对码并管理已绑定用户
 * - 消息推送：推送策略（前台静默 + 测试）→ 推送渠道（Web Push + Webhook）
 * - 手机端（mobile-web）：当前设备权限、Web Push 订阅、免重扫跨入口切换（Handoff 票据）与安全退出
 */
import { useEffect, useRef, useState } from 'react';
import type { RemoteRouteKind, RemoteWebhookPreset } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useT } from '../../i18n.ts';
import { cn } from '../../lib/utils.ts';
import { useView } from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import { BellIcon, ChatIcon, ShieldOffIcon, SmartphoneIcon } from '../icons.tsx';
import { ImBotSettingsSection } from './ImBotSettingsSection.tsx';
import { SettingsSection } from './SettingsSection.tsx';
import { isWebhookChannelConfigured } from './webhookChannels.ts';
import { MobileRemoteSelfPanel } from './remote/MobileRemoteSelfPanel.tsx';
import { RemoteDevicesSection } from './remote/RemoteDevicesSection.tsx';
import { RemotePairingSection } from './remote/RemotePairingSection.tsx';
import { RemotePushTab, type WebhookDraftState } from './remote/RemotePushTab.tsx';
import { RemoteRouteSection } from './remote/RemoteRouteSection.tsx';
import {
  detectPreferredRoute,
  IM_BOT_PLATFORMS,
  isRouteReady,
  type RemoteSubTab,
} from './remote/remoteUtils.ts';

export function RemoteSettings() {
  const clientSurface = useView((s) => s.clientSurface);
  const clientScope = useView((s) => s.clientScope);
  if (clientSurface === 'mobile-web') {
    if (clientScope === 'read-only') {
      return <MobileRemoteSelfPanel />;
    }
    return (
      <div className="flex flex-col gap-8">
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
  const connectedBotCount = botChannels
    ? IM_BOT_PLATFORMS.filter((p) => botChannels[p]?.status === 'connected').length
    : 0;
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

  return (
    <div className="flex flex-col gap-5" data-testid="settings-remote">
      {/* 顶部标题与三大独立模块分栏 */}
      <div className="flex flex-col gap-1 px-1">
        <h3 className="m-0 truncate text-body font-semibold tracking-tight text-ink">{t('remote.pageTitle')}</h3>
        <p className="m-0 text-body-sm leading-relaxed text-ink-3">{t('remote.pageDesc')}</p>
      </div>

      <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v as RemoteSubTab)} className="gap-6">
        <TabsList className="h-auto w-fit gap-1 rounded-xl bg-field/65 p-1 dark:bg-surface/65">
          <TabsTrigger
            value="web"
            data-testid="remote-tab-web"
            onClick={() => setActiveTab('web')}
            className="flex-none gap-1.5 rounded-lg border-0 px-3 py-1.5 text-body-sm shadow-none data-[state=active]:bg-canvas data-[state=active]:shadow-none dark:data-[state=active]:bg-page/75"
          >
            <SmartphoneIcon className="size-3.5 shrink-0" />
            <span>{t('remote.tab.web')}</span>
            {running ? (
              <span className="inline-flex items-center gap-1 text-caption font-normal text-green tabular-nums">
                <span aria-hidden="true" className="size-1.5 rounded-full bg-green" />
                {connectedClients > 0 ? <span>{connectedClients}</span> : null}
              </span>
            ) : null}
          </TabsTrigger>

          <TabsTrigger
            value="imbot"
            data-testid="remote-tab-imbot"
            onClick={() => setActiveTab('imbot')}
            className="flex-none gap-1.5 rounded-lg border-0 px-3 py-1.5 text-body-sm shadow-none data-[state=active]:bg-canvas data-[state=active]:shadow-none dark:data-[state=active]:bg-page/75"
          >
            <ChatIcon className="size-3.5 shrink-0" />
            <span>{t('remote.tab.imbot')}</span>
            {connectedBotCount > 0 ? (
              <span className="inline-flex items-center gap-1 text-caption font-normal text-green tabular-nums">
                <span aria-hidden="true" className="size-1.5 rounded-full bg-green" />
                <span>{connectedBotCount}</span>
              </span>
            ) : busyBotCount > 0 ? (
              <span aria-hidden="true" className="size-1.5 rounded-full bg-orange" />
            ) : errorBotCount > 0 ? (
              <span aria-hidden="true" className="size-1.5 rounded-full bg-red" />
            ) : null}
          </TabsTrigger>

          <TabsTrigger
            value="push"
            data-testid="remote-tab-push"
            onClick={() => setActiveTab('push')}
            className="flex-none gap-1.5 rounded-lg border-0 px-3 py-1.5 text-body-sm shadow-none data-[state=active]:bg-canvas data-[state=active]:shadow-none dark:data-[state=active]:bg-page/75"
          >
            <BellIcon className="size-3.5 shrink-0" />
            <span>{t('remote.tab.push')}</span>
            {pushActive ? <span aria-hidden="true" className="size-1.5 rounded-full bg-green" /> : null}
          </TabsTrigger>
        </TabsList>

        {/* Tab 1：手机网页（桥接开关 → 1. 选择入口 → 2. 扫码配对 → 3. 已授权设备） */}
        <TabsContent value="web" className="mt-0 flex flex-col gap-8" data-testid="remote-panel-web">
          {/* 桥接服务总开关与状态 */}
          <SettingsSection
            title={t('remote.title')}
            testId="remote-bridge-section"
            actions={
              <div className="flex items-center gap-2">
                <span
                  className={cn(
                    'inline-flex items-center gap-1.5 text-caption tabular-nums',
                    running ? 'text-green' : 'text-ink-3',
                  )}
                >
                  <span className={cn('size-1.5 rounded-full', running ? 'bg-green' : 'bg-ink-4')} />
                  <span>
                    {running
                      ? t('remote.status.running', remote?.port ?? 0, connectedClients)
                      : t('remote.status.stopped')}
                  </span>
                </span>
                {running && (connectedClients > 0 || Boolean(pairing)) ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="text-ink-2 hover:text-ink"
                    data-testid="remote-disconnect-all-btn"
                    onClick={() => postToHost({ type: 'disconnectAllRemote', payload: {} })}
                  >
                    <ShieldOffIcon className="size-3" />
                    <span>{t('remote.disconnectAll')}</span>
                  </Button>
                ) : null}
              </div>
            }
          >
            <div className="flex flex-col gap-3 px-4 py-3.5">
              <div className="flex items-center justify-between gap-6">
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="text-body leading-5 text-ink">{t('remote.enabled')}</span>
                  <span className="text-caption leading-4 text-ink-3">{t('remote.enabledHint')}</span>
                </div>
                <Switch
                  data-testid="remote-enabled-switch"
                  aria-label={t('remote.enabled')}
                  checked={enabled}
                  onCheckedChange={(checked) => postToHost({ type: 'setRemoteEnabled', payload: { enabled: checked } })}
                />
              </div>
              {remote?.error ? (
                <p className="m-0 rounded-xl bg-red-tint px-3 py-2 text-body-sm text-red">{remote.error}</p>
              ) : null}
            </div>
          </SettingsSection>

          {/* 步骤 1：选择访问入口 */}
          <RemoteRouteSection
            remote={remote}
            running={running}
            routeKind={routeKind}
            onRouteKindChange={setRouteKind}
          />

          {/* 步骤 2：扫码配对 */}
          <RemotePairingSection
            running={running}
            routeKind={routeKind}
            selectedRouteReady={selectedRouteReady}
            defaultScope={remote?.scope}
            pairing={pairing}
          />

          {/* 步骤 3：已授权设备列表 */}
          <RemoteDevicesSection devices={devices} />
        </TabsContent>

        {/* Tab 2：IM 机器人双向聊天 */}
        <TabsContent value="imbot" className="mt-0 flex flex-col gap-8" data-testid="remote-panel-imbot">
          <ImBotSettingsSection bots={remote?.bots} />
        </TabsContent>

        {/* Tab 3：消息推送 */}
        <TabsContent value="push" className="mt-0 flex flex-col gap-8" data-testid="remote-panel-push">
          <RemotePushTab
            push={push}
            pushSubscribedDevices={pushSubscribedDevices}
            activeWebhookConfigured={activeWebhookConfigured}
            webhookDraft={webhookDraft}
            webhookConfigExpanded={webhookConfigExpanded}
            onWebhookDraftChange={setWebhookDraft}
            onToggleWebhookConfigExpanded={() => setWebhookConfigExpanded((prev) => !prev)}
          />
        </TabsContent>
      </Tabs>
    </div>
  );
}
