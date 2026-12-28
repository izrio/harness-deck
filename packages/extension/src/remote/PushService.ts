/**
 * 移动端推送服务（HD-27）：
 * - 本地 VAPID P-256 密钥生成与持久化（免自建云中继）
 * - 标准 RFC 8291 (aes128gcm) 负载加密与 RFC 8292 (VAPID ES256 JWT) 鉴权
 * - 主流 IM / Webhook 适配（Bark / ntfy / 飞书 / 企业微信 / 钉钉 / Telegram / Slack / Discord / 自定义 JSON）
 * - 支持携带完整可点击远程会话链接（externalUrl）与桌面聚焦静默抑制（suppressWhenFocused）
 */
import {
  createCipheriv,
  createECDH,
  createHmac,
  createPrivateKey,
  createSign,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import type {
  RemotePushConfig,
  RemoteWebhookChannelConfig,
  RemoteWebhookConfig,
  RemoteWebhookPreset,
} from '@harness-deck/shared';
import type { KeyValueStore } from '../host/HostPlatform.ts';
import { describeFetchError, type FetchLike } from '../providers/proxyFetch.ts';
import type { DeviceAuthStore, WebPushSubscriptionRecord } from './DeviceAuthStore.ts';

const VAPID_KEYS_STORAGE_KEY = 'harnessDeck.remote.vapid';
const PUSH_CONFIG_STORAGE_KEY = 'harnessDeck.remote.pushConfig';

const VALID_PRESETS: ReadonlySet<RemoteWebhookPreset> = new Set([
  'bark',
  'ntfy',
  'feishu',
  'wecom',
  'dingtalk',
  'telegram',
  'slack',
  'discord',
  'custom',
]);

export interface VapidKeyPair {
  readonly publicKey: string; // base64url 65-byte uncompressed P-256 point
  readonly privateJwk: JsonWebKey;
}

export interface StoredRemotePushConfig {
  readonly webPushEnabled: boolean;
  readonly suppressWhenFocused: boolean;
  readonly webhook: RemoteWebhookConfig;
}

const DEFAULT_PUSH_CONFIG: StoredRemotePushConfig = {
  webPushEnabled: true,
  suppressWhenFocused: true,
  webhook: {
    enabled: false,
    preset: 'bark',
    url: '',
  },
};

export interface PushPayload {
  readonly kind: 'attention' | 'turnComplete' | 'unexpectedExit' | 'scheduledComplete' | 'test';
  readonly title: string;
  readonly body: string;
  readonly sessionId?: string;
  /** Web Push 相对路径（如 `/?session=xxx`），由 PWA Service Worker 在当前 Origin 打开。 */
  readonly url?: string;
  /** Webhook / IM 外部推送用的完整可点击 URL（优先 Quick Tunnel / Tailscale / 自定义隧道 / LAN）。 */
  readonly externalUrl?: string;
}

export function generateVapidKeys(): VapidKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pubJwk = publicKey.export({ format: 'jwk' });
  const privJwk = privateKey.export({ format: 'jwk' });
  const x = Buffer.from(pubJwk.x ?? '', 'base64url');
  const y = Buffer.from(pubJwk.y ?? '', 'base64url');
  const uncompressed = Buffer.concat([Buffer.from([0x04]), x, y]);
  return {
    publicKey: uncompressed.toString('base64url'),
    privateJwk: privJwk,
  };
}

function parseVapidKeys(raw: unknown): VapidKeyPair | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.publicKey !== 'string' || !obj.publicKey || !obj.privateJwk || typeof obj.privateJwk !== 'object') {
    return undefined;
  }
  const jwk = obj.privateJwk as JsonWebKey;
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || typeof jwk.d !== 'string') return undefined;
  return { publicKey: obj.publicKey, privateJwk: jwk };
}

function normalizeChannelConfig(raw: unknown): RemoteWebhookChannelConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const url = typeof obj.url === 'string' ? obj.url.trim() : '';
  const secret = typeof obj.secret === 'string' && obj.secret.trim() ? obj.secret.trim() : undefined;
  const chatId = typeof obj.chatId === 'string' && obj.chatId.trim() ? obj.chatId.trim() : undefined;
  const group = typeof obj.group === 'string' && obj.group.trim() ? obj.group.trim() : undefined;
  if (!url && !secret && !chatId && !group) return undefined;
  return {
    url,
    ...(secret ? { secret } : {}),
    ...(chatId ? { chatId } : {}),
    ...(group ? { group } : {}),
  };
}

function parsePushConfig(raw: unknown): StoredRemotePushConfig {
  if (!raw || typeof raw !== 'object') return DEFAULT_PUSH_CONFIG;
  const obj = raw as Record<string, unknown>;
  const wh = obj.webhook && typeof obj.webhook === 'object' ? (obj.webhook as Record<string, unknown>) : {};
  const preset: RemoteWebhookPreset =
    typeof wh.preset === 'string' && VALID_PRESETS.has(wh.preset as RemoteWebhookPreset)
      ? (wh.preset as RemoteWebhookPreset)
      : 'bark';

  const channels: Partial<Record<RemoteWebhookPreset, RemoteWebhookChannelConfig>> = {};
  if (wh.channels && typeof wh.channels === 'object') {
    for (const [k, v] of Object.entries(wh.channels as Record<string, unknown>)) {
      if (!VALID_PRESETS.has(k as RemoteWebhookPreset)) continue;
      const parsed = normalizeChannelConfig(v);
      if (parsed) channels[k as RemoteWebhookPreset] = parsed;
    }
  }

  // 兼容旧版单套 url/secret 持久化结构：自动迁移到当前 preset 对应的独立渠道槽位
  const legacyActive = normalizeChannelConfig({
    url: wh.url,
    secret: wh.secret,
    chatId: wh.chatId,
    group: wh.group,
  });
  if (legacyActive && !channels[preset]) {
    channels[preset] = legacyActive;
  }

  const activeChannel = channels[preset];
  const hasAnyChannels = Object.keys(channels).length > 0;
  return {
    webPushEnabled: typeof obj.webPushEnabled === 'boolean' ? obj.webPushEnabled : DEFAULT_PUSH_CONFIG.webPushEnabled,
    suppressWhenFocused:
      typeof obj.suppressWhenFocused === 'boolean'
        ? obj.suppressWhenFocused
        : DEFAULT_PUSH_CONFIG.suppressWhenFocused,
    webhook: {
      enabled: typeof wh.enabled === 'boolean' ? wh.enabled : false,
      preset,
      url: activeChannel?.url ?? '',
      ...(activeChannel?.secret ? { secret: activeChannel.secret } : {}),
      ...(activeChannel?.chatId ? { chatId: activeChannel.chatId } : {}),
      ...(activeChannel?.group ? { group: activeChannel.group } : {}),
      ...(hasAnyChannels ? { channels } : {}),
    },
  };
}

/** RFC 8292 VAPID Authorization header (`vapid t=<jwt>, k=<base64url-pub>`). */
export function buildVapidAuthorizationHeader(
  endpoint: string,
  vapid: VapidKeyPair,
  subject = 'mailto:noreply@harness-deck.local',
  nowSec = Math.floor(Date.now() / 1000),
): string {
  const audience = new URL(endpoint).origin;
  const header = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' }), 'utf8').toString('base64url');
  const claims = Buffer.from(
    JSON.stringify({
      aud: audience,
      exp: nowSec + 12 * 60 * 60,
      sub: subject,
    }),
    'utf8',
  ).toString('base64url');
  const unsigned = `${header}.${claims}`;
  const key = createPrivateKey({ key: vapid.privateJwk as unknown as Record<string, unknown>, format: 'jwk' });
  const signer = createSign('SHA256');
  signer.update(unsigned, 'utf8');
  const signature = signer.sign({ key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${unsigned}.${signature.toString('base64url')}, k=${vapid.publicKey}`;
}

/** RFC 8291 (`aes128gcm`) Web Push payload encryption. */
export function encryptWebPushPayload(
  subscription: WebPushSubscriptionRecord,
  payloadText: string,
  salt: Buffer = randomBytes(16),
): Buffer {
  const uaPublic = Buffer.from(subscription.keys.p256dh, 'base64url');
  const authSecret = Buffer.from(subscription.keys.auth, 'base64url');
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) {
    throw new Error('Invalid p256dh subscription public key');
  }
  if (authSecret.length < 12) {
    throw new Error('Invalid auth subscription secret');
  }

  const as = createECDH('prime256v1');
  as.generateKeys();
  const asPublic = as.getPublicKey();
  const sharedSecret = as.computeSecret(uaPublic);

  const infoAuth = Buffer.concat([Buffer.from('WebPush: info\0', 'utf8'), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync('sha256', sharedSecret, authSecret, infoAuth, 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12));

  const plaintext = Buffer.concat([Buffer.from(payloadText, 'utf8'), Buffer.from([0x02])]);
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);

  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096, 0);
  const idlen = Buffer.from([asPublic.length]);
  return Buffer.concat([salt, rs, idlen, asPublic, encrypted]);
}

function escapeHtml(text: string): string {
  return text.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;');
}

function parseHttpUrl(raw: string): URL | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function buildAuthHeader(token: string | undefined): string | undefined {
  const trimmed = token?.trim();
  if (!trimmed) return undefined;
  if (/^(?:Bearer|Basic)\s+/iu.test(trimmed)) return trimmed;
  return `Bearer ${trimmed}`;
}

export function formatWebhookRequest(
  config: RemoteWebhookConfig,
  payload: PushPayload,
  nowMs = Date.now(),
): { readonly url: string; readonly headers: Record<string, string>; readonly body: string } | undefined {
  const rawUrl = config.url.trim();
  const linkUrl = payload.externalUrl ?? payload.url;
  const secret = config.secret?.trim() || undefined;
  const chatIdField = config.chatId?.trim() || undefined;
  const groupField = config.group?.trim() || undefined;
  const jsonHeaders: Record<string, string> = { 'Content-Type': 'application/json; charset=utf-8' };

  switch (config.preset) {
    case 'bark': {
      // Bark 支持直接粘贴完整 URL，也支持只填 Device Key（自动补全官方服务器前缀）
      let targetUrl = parseHttpUrl(rawUrl);
      if (!targetUrl && rawUrl && !/[\s/?#]/u.test(rawUrl)) {
        targetUrl = parseHttpUrl(`https://api.day.app/${encodeURIComponent(rawUrl)}/`);
      }
      if (!targetUrl) return undefined;
      return {
        url: targetUrl.toString(),
        headers: jsonHeaders,
        body: JSON.stringify({
          title: payload.title,
          body: payload.body,
          group: groupField || 'Halo',
          ...(linkUrl ? { url: linkUrl } : {}),
        }),
      };
    }

    case 'ntfy': {
      const parsed = parseHttpUrl(rawUrl);
      if (!parsed) return undefined;
      const auth = buildAuthHeader(secret);
      return {
        url: parsed.toString(),
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          Title: payload.title,
          ...(linkUrl && /^https?:\/\//iu.test(linkUrl) ? { Click: linkUrl } : {}),
          ...(auth ? { Authorization: auth } : {}),
        },
        body: payload.body,
      };
    }

    case 'feishu': {
      const parsed = parseHttpUrl(rawUrl);
      if (!parsed) return undefined;
      const timestamp = String(Math.floor(nowMs / 1000));
      const sign = secret
        ? createHmac('sha256', `${timestamp}\n${secret}`).update('').digest('base64')
        : undefined;
      const lines: unknown[][] = [[{ tag: 'text', text: payload.body }]];
      if (linkUrl && /^https?:\/\//iu.test(linkUrl)) {
        lines.push([{ tag: 'a', text: '打开会话', href: linkUrl }]);
      }
      return {
        url: parsed.toString(),
        headers: jsonHeaders,
        body: JSON.stringify({
          ...(sign ? { timestamp, sign } : {}),
          msg_type: 'post',
          content: {
            post: {
              zh_cn: {
                title: payload.title,
                content: lines,
              },
            },
          },
        }),
      };
    }

    case 'wecom': {
      const parsed = parseHttpUrl(rawUrl);
      if (!parsed) return undefined;
      const mdLines = [`**${payload.title}**`, payload.body];
      if (linkUrl && /^https?:\/\//iu.test(linkUrl)) {
        mdLines.push(`[打开会话](${linkUrl})`);
      }
      return {
        url: parsed.toString(),
        headers: jsonHeaders,
        body: JSON.stringify({
          msgtype: 'markdown',
          markdown: { content: mdLines.join('\n') },
        }),
      };
    }

    case 'dingtalk': {
      const parsed = parseHttpUrl(rawUrl);
      if (!parsed) return undefined;
      const targetUrl = new URL(parsed.toString());
      if (secret) {
        const timestamp = String(nowMs);
        const sign = createHmac('sha256', secret).update(`${timestamp}\n${secret}`).digest('base64');
        targetUrl.searchParams.set('timestamp', timestamp);
        targetUrl.searchParams.set('sign', sign);
      }
      const mdLines = [`### ${payload.title}`, payload.body];
      if (linkUrl && /^https?:\/\//iu.test(linkUrl)) {
        mdLines.push(`[打开会话](${linkUrl})`);
      }
      return {
        url: targetUrl.toString(),
        headers: jsonHeaders,
        body: JSON.stringify({
          msgtype: 'markdown',
          markdown: { title: payload.title, text: mdLines.join('\n\n') },
        }),
      };
    }

    case 'telegram': {
      // 支持两种配置：
      // 1. 新版分字段：secret = Bot Token，chatId = Chat ID，url 可选（自定义反代 API 根地址，默认 https://api.telegram.org）
      // 2. 兼容旧版完整 URL：https://api.telegram.org/bot<token>/sendMessage?chat_id=<id>
      const parsed = parseHttpUrl(rawUrl);
      let targetUrl: URL | undefined;
      let chatId = chatIdField;

      if (parsed && /\/bot[^/]+\/sendMessage/iu.test(parsed.pathname)) {
        targetUrl = new URL(parsed.toString());
        chatId = targetUrl.searchParams.get('chat_id')?.trim() || chatId || secret;
        targetUrl.searchParams.delete('chat_id');
      } else if (secret) {
        const base = parsed ? parsed.toString().replace(/\/+$/u, '') : 'https://api.telegram.org';
        const token = secret.replace(/^bot/iu, '');
        targetUrl = parseHttpUrl(`${base}/bot${token}/sendMessage`);
      }

      if (!targetUrl) return undefined;
      const lines = [`<b>${escapeHtml(payload.title)}</b>`, escapeHtml(payload.body)];
      if (linkUrl && /^https?:\/\//iu.test(linkUrl)) {
        lines.push(`<a href="${escapeHtml(linkUrl)}">Open Session</a>`);
      }
      return {
        url: targetUrl.toString(),
        headers: jsonHeaders,
        body: JSON.stringify({
          ...(chatId ? { chat_id: chatId } : {}),
          text: lines.join('\n'),
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        }),
      };
    }

    case 'slack': {
      const parsed = parseHttpUrl(rawUrl);
      if (!parsed) return undefined;
      const linkSuffix = linkUrl && /^https?:\/\//iu.test(linkUrl) ? `\n<${linkUrl}|Open Session>` : '';
      return {
        url: parsed.toString(),
        headers: jsonHeaders,
        body: JSON.stringify({
          text: `*${payload.title}*\n${payload.body}${linkSuffix}`,
        }),
      };
    }

    case 'discord': {
      const parsed = parseHttpUrl(rawUrl);
      if (!parsed) return undefined;
      const color = payload.kind === 'unexpectedExit' ? 0xef4444 : payload.kind === 'attention' ? 0xf59e0b : 0x3b82f6;
      return {
        url: parsed.toString(),
        headers: jsonHeaders,
        body: JSON.stringify({
          embeds: [
            {
              title: payload.title,
              description: payload.body,
              ...(linkUrl && /^https?:\/\//iu.test(linkUrl) ? { url: linkUrl } : {}),
              color,
            },
          ],
        }),
      };
    }

    default: {
      const parsed = parseHttpUrl(rawUrl);
      if (!parsed) return undefined;
      const auth = buildAuthHeader(secret);
      return {
        url: parsed.toString(),
        headers: {
          ...jsonHeaders,
          ...(auth ? { Authorization: auth } : {}),
        },
        body: JSON.stringify({
          event: payload.kind,
          title: payload.title,
          message: payload.body,
          ...(payload.sessionId ? { sessionId: payload.sessionId } : {}),
          ...(linkUrl ? { url: linkUrl } : {}),
          timestamp: nowMs,
        }),
      };
    }
  }
}

export class PushService {
  private vapid: VapidKeyPair | undefined;
  private config: StoredRemotePushConfig;

  constructor(
    private readonly store: KeyValueStore,
    private readonly devices: DeviceAuthStore,
    private readonly options: {
      readonly isWindowFocused: () => boolean;
      readonly fetchImpl?: FetchLike;
      readonly log?: (line: string) => void;
    },
  ) {
    this.vapid = parseVapidKeys(store.get<unknown>(VAPID_KEYS_STORAGE_KEY));
    this.config = parsePushConfig(store.get<unknown>(PUSH_CONFIG_STORAGE_KEY));
  }

  async ensureVapidKeys(): Promise<VapidKeyPair> {
    if (!this.vapid) {
      this.vapid = generateVapidKeys();
      await this.store.update(VAPID_KEYS_STORAGE_KEY, this.vapid);
    }
    return this.vapid;
  }

  getVapidPublicKey(): string | undefined {
    return this.vapid?.publicKey;
  }

  getConfig(): RemotePushConfig {
    return {
      webPushEnabled: this.config.webPushEnabled,
      ...(this.vapid ? { vapidPublicKey: this.vapid.publicKey } : {}),
      suppressWhenFocused: this.config.suppressWhenFocused,
      webhook: this.config.webhook,
    };
  }

  async updateConfig(patch: {
    readonly webPushEnabled?: boolean;
    readonly suppressWhenFocused?: boolean;
    readonly webhook?: {
      readonly enabled?: boolean;
      readonly preset?: RemoteWebhookPreset;
      readonly url?: string;
      readonly secret?: string;
      readonly chatId?: string;
      readonly group?: string;
    };
  }): Promise<RemotePushConfig> {
    const prevWebhook = this.config.webhook;
    const prevPreset = prevWebhook.preset;
    const nextPreset = patch.webhook?.preset ?? prevPreset;

    const channels: Partial<Record<RemoteWebhookPreset, RemoteWebhookChannelConfig>> = {
      ...(prevWebhook.channels ?? {}),
    };

    // 先将当前激活渠道已填内容同步回渠道表，确保切走时不会丢失
    const prevActive = normalizeChannelConfig({
      url: prevWebhook.url,
      secret: prevWebhook.secret,
      chatId: prevWebhook.chatId,
      group: prevWebhook.group,
    });
    if (prevActive) {
      channels[prevPreset] = prevActive;
    }

    // 读取目标渠道原有配置，并合并本次针对目标渠道的字段更新
    const baseChannel = channels[nextPreset];
    const hasFieldPatch =
      patch.webhook?.url !== undefined ||
      patch.webhook?.secret !== undefined ||
      patch.webhook?.chatId !== undefined ||
      patch.webhook?.group !== undefined;

    const nextUrl = patch.webhook?.url !== undefined ? patch.webhook.url.trim() : (baseChannel?.url ?? '');
    const nextSecret =
      patch.webhook?.secret !== undefined ? patch.webhook.secret.trim() : (baseChannel?.secret ?? '');
    const nextChatId =
      patch.webhook?.chatId !== undefined ? patch.webhook.chatId.trim() : (baseChannel?.chatId ?? '');
    const nextGroup =
      patch.webhook?.group !== undefined ? patch.webhook.group.trim() : (baseChannel?.group ?? '');

    if (hasFieldPatch) {
      const merged = normalizeChannelConfig({
        url: nextUrl,
        secret: nextSecret,
        chatId: nextChatId,
        group: nextGroup,
      });
      if (merged) {
        channels[nextPreset] = merged;
      } else {
        delete channels[nextPreset];
      }
    }

    const hasAnyChannels = Object.keys(channels).length > 0;
    const nextWebhook: RemoteWebhookConfig = {
      enabled: patch.webhook?.enabled ?? prevWebhook.enabled,
      preset: nextPreset,
      url: nextUrl,
      ...(nextSecret ? { secret: nextSecret } : {}),
      ...(nextChatId ? { chatId: nextChatId } : {}),
      ...(nextGroup ? { group: nextGroup } : {}),
      ...(hasAnyChannels ? { channels } : {}),
    };
    this.config = {
      webPushEnabled: patch.webPushEnabled ?? this.config.webPushEnabled,
      suppressWhenFocused: patch.suppressWhenFocused ?? this.config.suppressWhenFocused,
      webhook: nextWebhook,
    };
    await this.store.update(PUSH_CONFIG_STORAGE_KEY, this.config);
    return this.getConfig();
  }

  async dispatch(
    payload: PushPayload,
    options: { readonly ignoreFocusCheck?: boolean } = {},
  ): Promise<{ readonly webPushSent: number; readonly webhookSent: boolean }> {
    if (!options.ignoreFocusCheck && this.config.suppressWhenFocused && this.options.isWindowFocused()) {
      return { webPushSent: 0, webhookSent: false };
    }

    const fetchFn = this.options.fetchImpl ?? globalThis.fetch;
    let webPushSent = 0;
    let webhookSent = false;

    if (this.config.webPushEnabled) {
      const subs = this.devices.listPushSubscriptions();
      if (subs.length > 0) {
        const vapid = await this.ensureVapidKeys();
        const serialized = JSON.stringify({
          title: payload.title,
          body: payload.body,
          kind: payload.kind,
          ...(payload.sessionId ? { sessionId: payload.sessionId } : {}),
          ...(payload.url ? { url: payload.url } : {}),
        });
        for (const { subscription } of subs) {
          try {
            const encrypted = encryptWebPushPayload(subscription, serialized);
            const authHeader = buildVapidAuthorizationHeader(subscription.endpoint, vapid);
            const res = await fetchFn(subscription.endpoint, {
              method: 'POST',
              headers: {
                Authorization: authHeader,
                TTL: '60',
                'Content-Encoding': 'aes128gcm',
                'Content-Type': 'application/octet-stream',
              },
              body: new Uint8Array(encrypted),
              signal: AbortSignal.timeout(8_000),
            });
            if (res.status === 404 || res.status === 410) {
              await this.devices.removePushSubscriptionByEndpoint(subscription.endpoint);
            } else if (res.ok) {
              webPushSent += 1;
            } else {
              this.options.log?.(`Web Push 返回 HTTP ${res.status}`);
            }
          } catch (error) {
            this.options.log?.(`Web Push 发送失败：${describeFetchError(error)}`);
          }
        }
      }
    }

    if (this.config.webhook.enabled) {
      const req = formatWebhookRequest(this.config.webhook, payload);
      if (req) {
        try {
          const res = await fetchFn(req.url, {
            method: 'POST',
            headers: req.headers,
            body: req.body,
            signal: AbortSignal.timeout(8_000),
          });
          webhookSent = res.ok;
          if (!res.ok) {
            this.options.log?.(`Webhook 推送返回 HTTP ${res.status}`);
          }
        } catch (error) {
          this.options.log?.(`Webhook 推送失败：${describeFetchError(error)}`);
        }
      }
    }

    return { webPushSent, webhookSent };
  }
}
