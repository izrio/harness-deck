import { useEffect, useRef, useState } from 'react';
import { copyTextToClipboard } from '../../../lib/clipboard.ts';
import type {
  ImBotPlatform,
  RemoteRouteKind,
  RemoteScope,
  RemoteState,
  RemoteWebhookPreset,
} from '@harness-deck/shared';
import type { useT } from '../../../i18n.ts';

export type RemoteSubTab = 'web' | 'imbot' | 'push';

export const ROUTE_KINDS: readonly RemoteRouteKind[] = ['lan', 'quick-tunnel', 'tailscale', 'relay', 'tunnel'];

export const RELAY_DEPLOY_SNIPPET = `export RELAY_TOKEN="$(openssl rand -hex 24)"
export RELAY_PUBLIC_URL="https://halo.example.com"
docker compose -f packages/relay/docker-compose.yml up -d --build`;

export const IM_BOT_PLATFORMS: readonly ImBotPlatform[] = ['wecom', 'feishu', 'dingtalk', 'telegram'];

export const WEBHOOK_PRESETS: readonly RemoteWebhookPreset[] = [
  'bark',
  'ntfy',
  'feishu',
  'wecom',
  'dingtalk',
  'telegram',
  'slack',
  'discord',
  'custom',
];

export function webhookUrlPlaceholder(preset: RemoteWebhookPreset, fallback: string): string {
  switch (preset) {
    case 'bark':
      return 'https://api.day.app/<key>/';
    case 'ntfy':
      return 'https://ntfy.sh/<topic>';
    case 'feishu':
      return 'https://open.feishu.cn/open-apis/bot/v2/hook/<token>';
    case 'wecom':
      return 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=<key>';
    case 'dingtalk':
      return 'https://oapi.dingtalk.com/robot/send?access_token=<token>';
    case 'telegram':
      return 'https://api.telegram.org';
    case 'slack':
      return 'https://hooks.slack.com/services/T.../B.../...';
    case 'discord':
      return 'https://discord.com/api/webhooks/<id>/<token>';
    default:
      return fallback;
  }
}

export function formatExpiryClock(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return String(ts);
  }
}

export function formatScopeLabel(scope: RemoteScope, t: ReturnType<typeof useT>): string {
  return scope === 'read-only' ? t('remote.scopeShort.readOnly') : t('remote.scopeShort.operate');
}

export function detectPreferredRoute(remote: RemoteState | undefined): RemoteRouteKind {
  if (remote?.relay?.status === 'connected' && remote.relay.publicUrl) return 'relay';
  if (remote?.quickTunnel?.status === 'running' && remote.quickTunnel.url) return 'quick-tunnel';
  if (remote?.tailscale?.serveEnabled && remote.tailscale.serveUrl) return 'tailscale';
  if (remote?.tunnelUrl) return 'tunnel';
  return 'lan';
}

export function isRouteReady(kind: RemoteRouteKind, remote: RemoteState | undefined): boolean {
  switch (kind) {
    case 'lan':
      return true;
    case 'quick-tunnel':
      return Boolean(remote?.quickTunnel?.status === 'running' && remote.quickTunnel.url);
    case 'tailscale':
      return Boolean(remote?.tailscale?.serveEnabled && remote.tailscale.serveUrl);
    case 'relay':
      return Boolean(remote?.relay?.status === 'connected' && remote.relay.publicUrl);
    case 'tunnel':
      return Boolean(remote?.tunnelUrl);
  }
}

export function useCopyFeedback(durationMs = 1_500): readonly [boolean, (text: string | undefined) => void] {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(timerRef.current), []);

  const copy = (text: string | undefined) => {
    if (!text) return;
    void copyTextToClipboard(text).then((ok) => {
      if (!ok) return;
      setCopied(true);
      clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), durationMs);
    });
  };

  return [copied, copy] as const;
}
