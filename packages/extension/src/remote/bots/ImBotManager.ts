/**
 * IM 双向聊天机器人总编排器（企微 / 飞书 / 钉钉 / Telegram）：
 * - 统一管理 4 个平台的长连接/长轮询生命周期、凭据安全存储（SecretStore）与脱敏视图投影
 * - 提供 6 位一次性配对码（`/pair <码>`）与可选白名单访问控制、群聊 `@机器人` 保护
 * - 同步当前活动会话并支持 `/help`、`/status`、`/new`、`/stop`、`/sessions`、`/switch` 指令
 * - 监听 HostToWebview 事件流，实现跨所有底层（dsh / Claude / Pi / ZCode / Codex / CodeBuddy / ACP）的流式回复与审批/提问双向交互
 */
import type {
  HostSnapshot,
  HostToWebview,
  ImBotBoundUserView,
  ImBotChannelView,
  ImBotFeishuDomain,
  ImBotPairingView,
  ImBotPlatform,
  ImBotsState,
  WebviewToHost,
} from '@harness-deck/shared';
import type { KeyValueStore, SecretStore } from '../../host/HostPlatform.ts';
import type { FetchLike } from '../../providers/proxyFetch.ts';
import { DingTalkBotAdapter } from './DingTalkBotAdapter.ts';
import { FeishuBotAdapter } from './FeishuBotAdapter.ts';
import {
  generatePairingCode,
  handleInteractionReply,
  handlePairCommand,
  handleSlashCommand,
  PAIRING_TTL_MS,
  type ActivePairing,
} from './imCommandRouter.ts';
import { ImTurnTracker } from './imTurnTracker.ts';
import { TelegramBotAdapter } from './TelegramBotAdapter.ts';
import { WeComBotAdapter } from './WeComBotAdapter.ts';
import {
  IM_BOT_PLATFORMS,
  type ImBotAdapter,
  type ImBotAdapterCallbacks,
  type ImBotAdapterStatus,
  type ImBotChannelCredentials,
  type ImBotInboundMessage,
  type ImBotReplyContext,
  type WebSocketFactory,
} from './types.ts';

export { formatInteractionForIm, parseApprovalReply, parseQuestionReply } from './imInteractionCodec.ts';

const IM_BOTS_STORAGE_KEY = 'harnessDeck.remote.imBots';
const IM_BOT_SECRET_PREFIX = 'harnessDeck.imBot.secret.';
const DEDUP_TTL_MS = 5 * 60 * 1000;
const UNAUTH_HINT_COOLDOWN_MS = 60 * 1000;

interface StoredChannelConfig {
  readonly enabled: boolean;
  readonly appId?: string;
  readonly domain?: ImBotFeishuDomain;
  readonly apiBase?: string;
  readonly allowlist: readonly string[];
  readonly requireMentionInGroup: boolean;
}

interface StoredImBotsState {
  readonly channels: Record<ImBotPlatform, StoredChannelConfig>;
  readonly boundUsers: readonly ImBotBoundUserView[];
}

export interface ImBotChannelPatch {
  readonly platform: ImBotPlatform;
  readonly enabled?: boolean;
  readonly appId?: string;
  readonly secret?: string;
  readonly domain?: ImBotFeishuDomain;
  readonly apiBase?: string;
  readonly allowlist?: readonly string[];
  readonly requireMentionInGroup?: boolean;
}

export interface ImBotManagerOptions {
  readonly globalState: KeyValueStore;
  readonly secrets: SecretStore;
  readonly locale: () => 'zh' | 'en';
  readonly isWindowFocused: () => boolean;
  readonly getSnapshot: () => HostSnapshot | undefined;
  readonly ensureBackendStarted: () => void;
  readonly dispatchMessage: (message: WebviewToHost) => void;
  readonly onStateChange: () => void;
  readonly log: (line: string) => void;
  readonly adapterFactory?: (
    credentials: ImBotChannelCredentials,
    callbacks: ImBotAdapterCallbacks,
  ) => ImBotAdapter;
  readonly fetchImpl?: FetchLike;
  readonly createWebSocket?: WebSocketFactory;
  readonly now?: () => number;
}

function defaultChannelConfig(platform: ImBotPlatform): StoredChannelConfig {
  return {
    enabled: false,
    ...(platform === 'feishu' ? { domain: 'feishu' as const } : {}),
    allowlist: [],
    requireMentionInGroup: true,
  };
}

function parseStoredState(raw: unknown): StoredImBotsState {
  const channels = {} as Record<ImBotPlatform, StoredChannelConfig>;
  const rawObj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const rawChannels =
    rawObj.channels && typeof rawObj.channels === 'object'
      ? (rawObj.channels as Record<string, unknown>)
      : {};

  for (const platform of IM_BOT_PLATFORMS) {
    const base = defaultChannelConfig(platform);
    const entry =
      rawChannels[platform] && typeof rawChannels[platform] === 'object'
        ? (rawChannels[platform] as Record<string, unknown>)
        : {};
    const allowlist = Array.isArray(entry.allowlist)
      ? Array.from(
          new Set(
            entry.allowlist
              .filter((v): v is string => typeof v === 'string')
              .map((v) => v.trim())
              .filter(Boolean),
          ),
        )
      : [];
    const domain: ImBotFeishuDomain | undefined =
      platform === 'feishu' ? (entry.domain === 'lark' ? 'lark' : 'feishu') : undefined;
    const appId = typeof entry.appId === 'string' && entry.appId.trim() ? entry.appId.trim() : undefined;
    const apiBase =
      platform === 'telegram' && typeof entry.apiBase === 'string' && entry.apiBase.trim()
        ? entry.apiBase.trim()
        : undefined;
    channels[platform] = {
      enabled: entry.enabled === true,
      ...(appId ? { appId } : {}),
      ...(domain ? { domain } : {}),
      ...(apiBase ? { apiBase } : {}),
      allowlist,
      requireMentionInGroup:
        typeof entry.requireMentionInGroup === 'boolean'
          ? entry.requireMentionInGroup
          : base.requireMentionInGroup,
    };
  }

  const boundUsers: ImBotBoundUserView[] = [];
  if (Array.isArray(rawObj.boundUsers)) {
    for (const item of rawObj.boundUsers) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const platform = obj.platform as ImBotPlatform;
      if (!IM_BOT_PLATFORMS.includes(platform)) continue;
      if (typeof obj.userId !== 'string' || !obj.userId.trim()) continue;
      const userId = obj.userId.trim();
      const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : `${platform}:${userId}`;
      boundUsers.push({
        id,
        platform,
        userId,
        ...(typeof obj.userName === 'string' && obj.userName.trim() ? { userName: obj.userName.trim() } : {}),
        ...(typeof obj.chatId === 'string' && obj.chatId.trim() ? { chatId: obj.chatId.trim() } : {}),
        ...(obj.chatType === 'single' || obj.chatType === 'group' ? { chatType: obj.chatType } : {}),
        boundAt: typeof obj.boundAt === 'number' ? obj.boundAt : Date.now(),
        lastActiveAt: typeof obj.lastActiveAt === 'number' ? obj.lastActiveAt : Date.now(),
      });
    }
  }

  return { channels, boundUsers };
}

export class ImBotManager {
  private state: StoredImBotsState;
  private readonly secretsCache = new Map<ImBotPlatform, string>();
  private readonly adapters = new Map<ImBotPlatform, ImBotAdapter>();
  private readonly statuses = new Map<ImBotPlatform, ImBotAdapterStatus>();
  private readonly platformQueues = new Map<ImBotPlatform, Promise<void>>();
  private readonly lastMessageAt = new Map<ImBotPlatform, number>();
  private readonly seenMessages = new Map<string, number>();
  private readonly lastUnauthHint = new Map<string, number>();
  private readonly lastActiveCtx = new Map<ImBotPlatform, ImBotReplyContext>();
  private readonly turnTracker: ImTurnTracker;

  private pairing: ActivePairing | undefined;
  private pairingExpiryTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(private readonly options: ImBotManagerOptions) {
    this.state = parseStoredState(options.globalState.get<unknown>(IM_BOTS_STORAGE_KEY));
    for (const platform of IM_BOT_PLATFORMS) {
      this.statuses.set(platform, { status: 'stopped' });
    }
    this.turnTracker = new ImTurnTracker({
      locale: options.locale,
      isWindowFocused: options.isWindowFocused,
      getSnapshot: options.getSnapshot,
      ensureBackendStarted: options.ensureBackendStarted,
      dispatchMessage: options.dispatchMessage,
      getAdapters: () => this.adapters,
      getLastActiveCtx: (platform) => this.lastActiveCtx.get(platform),
      getBoundUsers: () => this.state.boundUsers,
      log: options.log,
      now: options.now ?? Date.now,
    });
  }

  private enqueuePlatform<T>(platform: ImBotPlatform, task: () => Promise<T>): Promise<T> {
    const prev = this.platformQueues.get(platform) ?? Promise.resolve();
    const result = prev.then(task, task);
    this.platformQueues.set(
      platform,
      result.then(
        () => undefined,
        () => undefined,
      ),
    );
    return result;
  }

  /** 启动时加载本机密钥并自动拉起已启用的机器人连接。 */
  async restoreEnabled(): Promise<void> {
    await this.loadAllSecrets();
    if (this.disposed) return;
    this.options.onStateChange();
    await Promise.all(
      IM_BOT_PLATFORMS.map((p) =>
        this.enqueuePlatform(p, async () => {
          if (!this.disposed && this.state.channels[p].enabled) {
            await this.syncAdapter(p);
          }
        }),
      ),
    );
  }

  getState(): ImBotsState {
    const now = (this.options.now ?? Date.now)();
    if (this.pairing && now >= this.pairing.expiresAt) {
      this.pairing = undefined;
    }

    const channels = {} as Record<ImBotPlatform, ImBotChannelView>;
    for (const platform of IM_BOT_PLATFORMS) {
      const cfg = this.state.channels[platform];
      const st = this.statuses.get(platform) ?? { status: 'stopped' };
      const lastMsg = this.lastMessageAt.get(platform);
      channels[platform] = {
        platform,
        enabled: cfg.enabled,
        status: st.status,
        ...(cfg.appId ? { appId: cfg.appId } : {}),
        hasSecret: Boolean(this.secretsCache.get(platform)),
        ...(cfg.domain ? { domain: cfg.domain } : {}),
        ...(cfg.apiBase ? { apiBase: cfg.apiBase } : {}),
        allowlist: cfg.allowlist,
        requireMentionInGroup: cfg.requireMentionInGroup,
        ...(st.botName ? { botName: st.botName } : {}),
        ...(st.lastConnectedAt !== undefined ? { lastConnectedAt: st.lastConnectedAt } : {}),
        ...(lastMsg !== undefined ? { lastMessageAt: lastMsg } : {}),
        ...(st.error ? { error: st.error } : {}),
      };
    }

    const pairing: ImBotPairingView | undefined = this.pairing
      ? {
          code: this.pairing.code,
          expiresAt: this.pairing.expiresAt,
          ...(this.pairing.platform ? { platform: this.pairing.platform } : {}),
        }
      : undefined;

    return {
      channels,
      boundUsers: this.state.boundUsers,
      ...(pairing ? { pairing } : {}),
    };
  }

  async updateChannel(patch: ImBotChannelPatch): Promise<ImBotsState> {
    return await this.enqueuePlatform(patch.platform, async () => {
      const platform = patch.platform;
      const prev = this.state.channels[platform];

      let credentialsChanged = false;
      if (patch.secret !== undefined) {
        const trimmed = patch.secret.trim();
        const key = `${IM_BOT_SECRET_PREFIX}${platform}`;
        if (trimmed) {
          await this.options.secrets.store(key, trimmed);
          this.secretsCache.set(platform, trimmed);
        } else {
          await this.options.secrets.delete(key);
          this.secretsCache.delete(platform);
        }
        credentialsChanged = true;
      }

      const nextAppId = patch.appId !== undefined ? patch.appId.trim() || undefined : prev.appId;
      const nextDomain: ImBotFeishuDomain | undefined =
        platform === 'feishu' ? (patch.domain ?? prev.domain ?? 'feishu') : undefined;
      const nextApiBase =
        platform === 'telegram'
          ? patch.apiBase !== undefined
            ? patch.apiBase.trim() || undefined
            : prev.apiBase
          : undefined;
      const nextAllowlist =
        patch.allowlist !== undefined
          ? Array.from(new Set(patch.allowlist.map((s) => s.trim()).filter(Boolean)))
          : prev.allowlist;
      const nextEnabled = patch.enabled !== undefined ? patch.enabled : prev.enabled;
      const nextRequireMention =
        patch.requireMentionInGroup !== undefined ? patch.requireMentionInGroup : prev.requireMentionInGroup;

      if (nextAppId !== prev.appId || nextDomain !== prev.domain || nextApiBase !== prev.apiBase) {
        credentialsChanged = true;
      }

      this.state = {
        ...this.state,
        channels: {
          ...this.state.channels,
          [platform]: {
            enabled: nextEnabled,
            ...(nextAppId ? { appId: nextAppId } : {}),
            ...(nextDomain ? { domain: nextDomain } : {}),
            ...(nextApiBase ? { apiBase: nextApiBase } : {}),
            allowlist: nextAllowlist,
            requireMentionInGroup: nextRequireMention,
          },
        },
      };
      await this.persistState();

      if (nextEnabled !== prev.enabled || (nextEnabled && credentialsChanged)) {
        await this.syncAdapter(platform, credentialsChanged);
      } else {
        this.options.onStateChange();
      }
      return this.getState();
    });
  }

  generatePairing(platform?: ImBotPlatform): ImBotPairingView {
    const now = (this.options.now ?? Date.now)();
    const code = generatePairingCode();
    const expiresAt = now + PAIRING_TTL_MS;
    this.pairing = {
      code,
      expiresAt,
      ...(platform ? { platform } : {}),
      failedAttempts: 0,
    };
    if (this.pairingExpiryTimer) clearTimeout(this.pairingExpiryTimer);
    this.pairingExpiryTimer = setTimeout(() => {
      this.pairingExpiryTimer = undefined;
      if (this.pairing && (this.options.now ?? Date.now)() >= this.pairing.expiresAt) {
        this.pairing = undefined;
        this.options.onStateChange();
      }
    }, PAIRING_TTL_MS + 50);
    this.pairingExpiryTimer.unref?.();
    this.options.onStateChange();
    return {
      code,
      expiresAt,
      ...(platform ? { platform } : {}),
    };
  }

  clearPairing(): void {
    if (this.pairingExpiryTimer) {
      clearTimeout(this.pairingExpiryTimer);
      this.pairingExpiryTimer = undefined;
    }
    this.pairing = undefined;
    this.options.onStateChange();
  }

  async revokeBoundUser(id: string): Promise<boolean> {
    const next = this.state.boundUsers.filter((u) => u.id !== id);
    if (next.length === this.state.boundUsers.length) return false;
    this.state = { ...this.state, boundUsers: next };
    await this.persistState();
    this.options.onStateChange();
    return true;
  }

  async testChannel(platform: ImBotPlatform): Promise<{ readonly ok: boolean; readonly detail?: string }> {
    return await this.enqueuePlatform(platform, async () => {
      const existing = this.adapters.get(platform);
      if (existing) {
        return await existing.testConnection();
      }
      const creds = this.credentialsFor(platform);
      const missing = this.validateCredentials(creds);
      if (missing) return { ok: false, detail: missing };
      const temp = this.createAdapter(creds, {
        onMessage: () => undefined,
        onStatusChange: () => undefined,
        log: this.options.log,
      });
      return await temp.testConnection();
    });
  }

  /** 观察 HostToWebview 广播流，驱动流式回复与审批/提问双向推送。 */
  observeHostMessage(message: HostToWebview): void {
    if (this.disposed) return;
    this.turnTracker.observeHostMessage(message);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.clearPairing();
    this.turnTracker.dispose();
    const stops = [...this.adapters.values()].map((adapter) => adapter.stop().catch(() => undefined));
    this.adapters.clear();
    await Promise.all(stops);
  }

  private async loadAllSecrets(): Promise<void> {
    await Promise.all(
      IM_BOT_PLATFORMS.map(async (platform) => {
        try {
          const val = await this.options.secrets.get(`${IM_BOT_SECRET_PREFIX}${platform}`);
          if (val?.trim()) {
            this.secretsCache.set(platform, val.trim());
          } else {
            this.secretsCache.delete(platform);
          }
        } catch {
          // ignore secret store read error
        }
      }),
    );
  }

  private credentialsFor(platform: ImBotPlatform): ImBotChannelCredentials {
    const cfg = this.state.channels[platform];
    const secret = this.secretsCache.get(platform);
    return {
      platform,
      ...(cfg.appId ? { appId: cfg.appId } : {}),
      ...(secret ? { secret } : {}),
      ...(cfg.domain ? { domain: cfg.domain } : {}),
      ...(cfg.apiBase ? { apiBase: cfg.apiBase } : {}),
    };
  }

  private validateCredentials(creds: ImBotChannelCredentials): string | undefined {
    const zh = this.options.locale() === 'zh';
    if (creds.platform === 'telegram') {
      if (!creds.secret) return zh ? '请先填写 Telegram Bot Token' : 'Missing Telegram Bot Token';
      return undefined;
    }
    if (!creds.appId || !creds.secret) {
      if (creds.platform === 'wecom') {
        return zh ? '请先填写企业微信 Bot ID 与 Secret' : 'Missing WeCom Bot ID or Secret';
      }
      if (creds.platform === 'feishu') {
        return zh ? '请先填写飞书 App ID 与 App Secret' : 'Missing Feishu App ID or App Secret';
      }
      return zh ? '请先填写钉钉 Client ID 与 Client Secret' : 'Missing DingTalk Client ID or Client Secret';
    }
    return undefined;
  }

  private createAdapter(creds: ImBotChannelCredentials, callbacks: ImBotAdapterCallbacks): ImBotAdapter {
    if (this.options.adapterFactory) {
      return this.options.adapterFactory(creds, callbacks);
    }
    switch (creds.platform) {
      case 'wecom':
        return new WeComBotAdapter(
          {
            botId: creds.appId ?? '',
            secret: creds.secret ?? '',
            ...(this.options.createWebSocket ? { createWebSocket: this.options.createWebSocket } : {}),
            ...(this.options.now ? { now: this.options.now } : {}),
          },
          callbacks,
        );
      case 'feishu':
        return new FeishuBotAdapter(
          {
            appId: creds.appId ?? '',
            appSecret: creds.secret ?? '',
            domain: creds.domain ?? 'feishu',
            ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
            ...(this.options.createWebSocket ? { createWebSocket: this.options.createWebSocket } : {}),
            ...(this.options.now ? { now: this.options.now } : {}),
          },
          callbacks,
        );
      case 'dingtalk':
        return new DingTalkBotAdapter(
          {
            clientId: creds.appId ?? '',
            clientSecret: creds.secret ?? '',
            ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
            ...(this.options.createWebSocket ? { createWebSocket: this.options.createWebSocket } : {}),
            ...(this.options.now ? { now: this.options.now } : {}),
          },
          callbacks,
        );
      case 'telegram':
        return new TelegramBotAdapter(
          {
            botToken: creds.secret ?? '',
            ...(creds.apiBase ? { apiBase: creds.apiBase } : {}),
            ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
            ...(this.options.now ? { now: this.options.now } : {}),
          },
          callbacks,
        );
    }
  }

  private async syncAdapter(platform: ImBotPlatform, restart = false): Promise<void> {
    const existing = this.adapters.get(platform);
    const cfg = this.state.channels[platform];

    if (!cfg.enabled || restart) {
      if (existing) {
        this.adapters.delete(platform);
        await existing.stop();
      }
      if (!cfg.enabled) {
        this.statuses.set(platform, { status: 'stopped' });
        this.options.onStateChange();
        return;
      }
    }

    if (this.adapters.has(platform)) return;

    const creds = this.credentialsFor(platform);
    const missing = this.validateCredentials(creds);
    if (missing) {
      this.statuses.set(platform, { status: 'error', error: missing });
      this.options.onStateChange();
      return;
    }

    const adapter = this.createAdapter(creds, {
      onMessage: (msg) => {
        void this.handleInboundMessage(msg);
      },
      onStatusChange: (status) => {
        if (this.adapters.get(platform) !== adapter && status.status !== 'stopped') return;
        this.statuses.set(platform, status);
        this.options.onStateChange();
      },
      log: this.options.log,
    });
    this.adapters.set(platform, adapter);
    await adapter.start();
  }

  private async handleInboundMessage(msg: ImBotInboundMessage): Promise<void> {
    if (this.disposed) return;
    const now = (this.options.now ?? Date.now)();
    const dedupKey = `${msg.platform}:${msg.messageId}`;
    this.pruneSeenMessages(now);
    if (this.seenMessages.has(dedupKey)) return;
    this.seenMessages.set(dedupKey, now);

    const cfg = this.state.channels[msg.platform];
    const text = msg.text.trim();
    if (!text) return;

    const isPairCommand = /^\/pair(?:\s+|$)/iu.test(text);
    if (msg.chatType === 'group' && cfg.requireMentionInGroup && !msg.mentionedBot && !isPairCommand) {
      return;
    }

    const adapter = this.adapters.get(msg.platform);
    if (!adapter) return;

    // 1. 配对指令（优先于授权校验）
    if (isPairCommand) {
      const code = text.replace(/^\/pair\s*/iu, '').trim().toUpperCase();
      await handlePairCommand(
        {
          locale: this.options.locale,
          now: this.options.now ?? Date.now,
          getPairing: () => this.pairing,
          clearPairing: () => this.clearPairing(),
          expirePairing: () => {
            this.pairing = undefined;
            this.options.onStateChange();
          },
          bindUser: (m, ts) => this.bindUser(m, ts),
        },
        adapter,
        msg,
        code,
      );
      return;
    }

    // 2. 授权校验（已配对用户或手动白名单）
    const authorized = this.isAuthorized(msg.platform, msg.senderId, msg.chatId);
    if (!authorized) {
      const hintKey = `${msg.platform}:${msg.senderId}`;
      const lastHint = this.lastUnauthHint.get(hintKey) ?? 0;
      if (now - lastHint >= UNAUTH_HINT_COOLDOWN_MS) {
        this.lastUnauthHint.set(hintKey, now);
        const zh = this.options.locale() === 'zh';
        await adapter.sendMessage(
          msg.chatId,
          zh
            ? '🔒 当前账号尚未授权。请在 Halo「设置 → 手机远程互通 → IM 机器人」中点击「生成配对码」，然后在此发送 `/pair <配对码>` 完成绑定。'
            : '🔒 Unauthorized user. Generate a pairing code in Halo Settings → Mobile Remote → IM Bots, then send `/pair <code>` here.',
          msg.replyContext,
        );
      }
      return;
    }

    // 记录活跃时间与上下文
    this.lastMessageAt.set(msg.platform, now);
    this.lastActiveCtx.set(msg.platform, msg.replyContext);
    await this.touchBoundUser(msg, now);

    // 3. 内置斜杠指令
    if (text.startsWith('/')) {
      const handled = await handleSlashCommand(
        {
          locale: this.options.locale,
          getSnapshot: this.options.getSnapshot,
          ensureBackendStarted: this.options.ensureBackendStarted,
          finalizeActiveReplySilently: () => this.turnTracker.finalizeActiveReplySilently(),
          dispatchMessage: this.options.dispatchMessage,
        },
        adapter,
        msg,
        text,
      );
      if (handled) return;
    }

    // 4. 若当前有待处理的审批或提问卡片，优先作为交互响应解析
    const pending = this.turnTracker.currentPendingInteractions();
    if (pending.length > 0) {
      await handleInteractionReply(
        {
          locale: this.options.locale,
          dispatchMessage: this.options.dispatchMessage,
        },
        adapter,
        msg,
        pending[0]!,
        text,
      );
      return;
    }

    // 5. 普通对话：发送到 Halo 当前活动会话并双向流式回传
    await this.turnTracker.handleChatPrompt(adapter, msg, text);
  }

  private async bindUser(msg: ImBotInboundMessage, now: number): Promise<void> {
    const id = `${msg.platform}:${msg.senderId}`;
    const existingIdx = this.state.boundUsers.findIndex((u) => u.id === id);
    const record: ImBotBoundUserView = {
      id,
      platform: msg.platform,
      userId: msg.senderId,
      ...(msg.senderName ? { userName: msg.senderName } : {}),
      chatId: msg.chatId,
      chatType: msg.chatType,
      boundAt: existingIdx >= 0 ? this.state.boundUsers[existingIdx]!.boundAt : now,
      lastActiveAt: now,
    };
    const nextUsers =
      existingIdx >= 0
        ? this.state.boundUsers.map((u, i) => (i === existingIdx ? record : u))
        : [record, ...this.state.boundUsers];
    this.state = { ...this.state, boundUsers: nextUsers };
    this.lastActiveCtx.set(msg.platform, msg.replyContext);
    await this.persistState();
    this.options.onStateChange();
  }

  private isAuthorized(platform: ImBotPlatform, senderId: string, chatId: string): boolean {
    if (this.state.boundUsers.some((u) => u.platform === platform && u.userId === senderId)) {
      return true;
    }
    const allow = this.state.channels[platform].allowlist;
    return allow.includes(senderId) || allow.includes(chatId);
  }

  private async touchBoundUser(msg: ImBotInboundMessage, now: number): Promise<void> {
    const id = `${msg.platform}:${msg.senderId}`;
    const idx = this.state.boundUsers.findIndex((u) => u.id === id);
    if (idx < 0) return;
    const prev = this.state.boundUsers[idx]!;
    // 超过 30 秒或聊天上下文变更时再落盘，避免频繁写 globalState
    if (
      now - prev.lastActiveAt < 30_000 &&
      prev.chatId === msg.chatId &&
      (!msg.senderName || prev.userName === msg.senderName)
    ) {
      return;
    }
    const updated: ImBotBoundUserView = {
      ...prev,
      ...(msg.senderName ? { userName: msg.senderName } : {}),
      chatId: msg.chatId,
      chatType: msg.chatType,
      lastActiveAt: now,
    };
    this.state = {
      ...this.state,
      boundUsers: this.state.boundUsers.map((u, i) => (i === idx ? updated : u)),
    };
    await this.persistState();
    this.options.onStateChange();
  }

  private pruneSeenMessages(now: number): void {
    if (this.seenMessages.size < 200) return;
    for (const [key, ts] of this.seenMessages.entries()) {
      if (now - ts > DEDUP_TTL_MS) this.seenMessages.delete(key);
    }
  }

  private async persistState(): Promise<void> {
    await this.options.globalState.update(IM_BOTS_STORAGE_KEY, this.state);
  }
}
