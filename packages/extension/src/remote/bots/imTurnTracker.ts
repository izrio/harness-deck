/**
 * IM 机器人回合状态追踪器：观察 HostToWebview 增量补丁与交互更新，驱动流式回复与审批/提问推送。
 */
import { randomUUID } from 'node:crypto';
import type {
  HostSnapshot,
  HostToWebview,
  ImBotBoundUserView,
  ImBotPlatform,
  Item,
  ItemsPatch,
  PendingInteraction,
  WebviewToHost,
} from '@harness-deck/shared';
import { formatInteractionForIm } from './imInteractionCodec.ts';
import type {
  ImBotAdapter,
  ImBotInboundMessage,
  ImBotReplyContext,
  ImBotStreamHandle,
} from './types.ts';

interface ActiveTurnReply {
  readonly platform: ImBotPlatform;
  readonly ctx: ImBotReplyContext;
  readonly handle: ImBotStreamHandle;
  readonly baselineItemIds: ReadonlySet<string>;
  sawRunning: boolean;
  startedAt: number;
  lastRenderedText: string;
  settleTimer?: ReturnType<typeof setTimeout>;
  fallbackTimer?: ReturnType<typeof setTimeout>;
}

export interface ImTurnTrackerOptions {
  readonly locale: () => 'zh' | 'en';
  readonly isWindowFocused: () => boolean;
  readonly getSnapshot: () => HostSnapshot | undefined;
  readonly ensureBackendStarted: () => void;
  readonly dispatchMessage: (message: WebviewToHost) => void;
  readonly getAdapters: () => ReadonlyMap<ImBotPlatform, ImBotAdapter>;
  readonly getLastActiveCtx: (platform: ImBotPlatform) => ImBotReplyContext | undefined;
  readonly getBoundUsers: () => readonly ImBotBoundUserView[];
  readonly log: (line: string) => void;
  readonly now: () => number;
  readonly isEnabled?: () => boolean;
}

export class ImTurnTracker {
  private mirroredSessionKey = '';
  private mirroredItemOrder: string[] = [];
  private mirroredItems = new Map<string, Item>();
  private mirroredRunning = false;
  private mirroredInteractions: readonly PendingInteraction[] = [];
  private readonly notifiedInteractionIds = new Set<string>();
  private activeReply: ActiveTurnReply | undefined;

  constructor(private readonly options: ImTurnTrackerOptions) {}

  /** 观察 HostToWebview 广播流，驱动流式回复与审批/提问双向推送。 */
  observeHostMessage(message: HostToWebview): void {
    if (this.options.isEnabled && !this.options.isEnabled() && !this.activeReply) return;
    if (message.type === 'snapshot') {
      const snap = message.payload;
      this.mirroredSessionKey = snap.session.id ?? '';
      this.mirroredItemOrder = snap.items.map((it) => it.id);
      this.mirroredItems = new Map(snap.items.map((it) => [it.id, it]));
      const wasRunning = this.mirroredRunning;
      this.mirroredRunning = snap.session.running;
      this.handleInteractionsUpdate(snap.interactions);
      this.handleTurnProgress(wasRunning, snap.session.running);
      return;
    }

    if (message.type === 'items') {
      this.applyItemsPatch(message.payload);
      this.handleTurnProgress(this.mirroredRunning, this.mirroredRunning);
      return;
    }

    if (message.type === 'session') {
      const wasRunning = this.mirroredRunning;
      this.mirroredRunning = message.payload.running;
      if ((message.payload.id ?? '') !== this.mirroredSessionKey) {
        this.mirroredSessionKey = message.payload.id ?? '';
      }
      this.handleTurnProgress(wasRunning, message.payload.running);
      return;
    }

    if (message.type === 'interactions') {
      this.handleInteractionsUpdate(message.payload);
    }
  }

  currentPendingInteractions(): readonly PendingInteraction[] {
    const live = this.options.getSnapshot()?.interactions;
    return live && live.length > 0 ? live : this.mirroredInteractions;
  }

  async handleChatPrompt(adapter: ImBotAdapter, msg: ImBotInboundMessage, text: string): Promise<void> {
    this.options.ensureBackendStarted();
    // 同步当前快照作为本轮基线，确保只提取本轮新产生的助手输出
    const snap = this.options.getSnapshot();
    if (snap) {
      this.mirroredSessionKey = snap.session.id ?? '';
      this.mirroredItemOrder = snap.items.map((it) => it.id);
      this.mirroredItems = new Map(snap.items.map((it) => [it.id, it]));
      this.mirroredRunning = snap.session.running;
      this.mirroredInteractions = snap.interactions;
    }

    // 若上一轮 IM 回复尚未收尾，先静默结束旧 handle
    if (this.activeReply) {
      this.clearActiveReplyTimers();
      const prev = this.activeReply;
      this.activeReply = undefined;
      if (prev.lastRenderedText) {
        void prev.handle.finish(prev.lastRenderedText).catch(() => undefined);
      }
    }

    const baselineItemIds = new Set(this.mirroredItemOrder);
    const initialHint =
      msg.platform === 'wecom'
        ? this.options.locale() === 'zh'
          ? '⏳ 思考中…'
          : '⏳ Thinking…'
        : undefined;
    const handle = await adapter.beginReply(msg.replyContext, initialHint);

    const active: ActiveTurnReply = {
      platform: msg.platform,
      ctx: msg.replyContext,
      handle,
      baselineItemIds,
      sawRunning: false,
      startedAt: this.options.now(),
      lastRenderedText: '',
    };
    this.activeReply = active;

    // 兜底：若 10 分钟后仍未观察到结束信号则清理，避免内存泄漏
    active.fallbackTimer = setTimeout(() => {
      if (this.activeReply === active) {
        void this.finishActiveReply();
      }
    }, 10 * 60 * 1000);
    active.fallbackTimer.unref?.();

    this.options.dispatchMessage({
      type: 'sendMessage',
      commandId: `im_${randomUUID()}`,
      payload: { text, includeActive: false },
    });
  }

  finalizeActiveReplySilently(): void {
    this.clearActiveReplyTimers();
    this.activeReply = undefined;
  }

  dispose(): void {
    this.clearActiveReplyTimers();
    this.activeReply = undefined;
  }

  private applyItemsPatch(patch: ItemsPatch): void {
    if (patch.reset) {
      this.mirroredSessionKey = patch.sessionKey;
      this.mirroredItems = new Map(patch.upsert.map((it) => [it.id, it]));
      this.mirroredItemOrder = [...patch.order];
      return;
    }
    if (this.mirroredSessionKey && patch.sessionKey && patch.sessionKey !== this.mirroredSessionKey) {
      // 会话刚从空 key 绑定为真实 sessionId，兼容平滑切换
      this.mirroredSessionKey = patch.sessionKey;
    }
    for (const item of patch.upsert) {
      this.mirroredItems.set(item.id, item);
    }
    const orderSet = new Set(patch.order);
    for (const id of this.mirroredItems.keys()) {
      if (!orderSet.has(id)) this.mirroredItems.delete(id);
    }
    this.mirroredItemOrder = [...patch.order];
  }

  private handleInteractionsUpdate(interactions: readonly PendingInteraction[]): void {
    this.mirroredInteractions = interactions;
    // 若当前存在待处理审批或提问，暂停本轮流式收口计时器，避免在用户批准前提前结束回复流
    if (interactions.length > 0 && this.activeReply?.settleTimer) {
      clearTimeout(this.activeReply.settleTimer);
      this.activeReply.settleTimer = undefined;
    }
    const currentIds = new Set(interactions.map((it) => it.id));
    for (const id of [...this.notifiedInteractionIds]) {
      if (!currentIds.has(id)) this.notifiedInteractionIds.delete(id);
    }

    for (const interaction of interactions) {
      if (this.notifiedInteractionIds.has(interaction.id)) continue;
      this.notifiedInteractionIds.add(interaction.id);
      void this.pushInteractionToIm(interaction);
    }
  }

  private async pushInteractionToIm(interaction: PendingInteraction): Promise<void> {
    const text = formatInteractionForIm(interaction, this.options.locale());
    const adapters = this.options.getAdapters();

    // 优先推送到正在等待的 IM 对话窗口；剥离 reqId 以免企业微信在活动流式会话中误发 finish: true 提前关闭原流
    if (this.activeReply) {
      const adapter = adapters.get(this.activeReply.platform);
      if (adapter) {
        const { reqId: _omitReqId, ...midTurnCtx } = this.activeReply.ctx;
        await adapter.sendMessage(this.activeReply.ctx.chatId, text, midTurnCtx);
        return;
      }
    }

    // 否则在 IDE 不在前台时，主动推送给已连接且近期活跃的已绑定 IM 聊天窗口（剥离过期 reqId，走主动推送接口）
    if (this.options.isWindowFocused()) return;
    const boundUsers = this.options.getBoundUsers();
    for (const [platform, adapter] of adapters.entries()) {
      if (adapter.getStatus().status !== 'connected') continue;
      const ctx = this.options.getLastActiveCtx(platform);
      if (ctx) {
        const { reqId: _omitReqId, ...proactiveCtx } = ctx;
        await adapter.sendMessage(ctx.chatId, text, proactiveCtx);
        continue;
      }
      const bound = boundUsers.find((u) => u.platform === platform && u.chatId);
      if (bound?.chatId) {
        await adapter.sendMessage(bound.chatId, text);
      }
    }
  }

  private handleTurnProgress(wasRunning: boolean, isRunning: boolean): void {
    const active = this.activeReply;
    if (!active) return;

    const { text, hasStreamingAssistant, hasNewOutput } = this.extractTurnOutput(active.baselineItemIds);
    if (isRunning || hasStreamingAssistant) {
      active.sawRunning = true;
    }

    if (text && text !== active.lastRenderedText) {
      active.lastRenderedText = text;
      void active.handle.update(text).catch((err) => {
        this.options.log(`[IM Bot:${active.platform}] stream update error: ${String(err)}`);
      });
    }

    const hasPendingInteractions = this.mirroredInteractions.length > 0;
    const turnSettled =
      !hasPendingInteractions &&
      ((wasRunning && !isRunning) ||
        (active.sawRunning && !isRunning && !hasStreamingAssistant) ||
        (!isRunning && hasNewOutput && !hasStreamingAssistant));

    if (turnSettled) {
      if (active.settleTimer) clearTimeout(active.settleTimer);
      active.settleTimer = setTimeout(() => {
        if (this.activeReply === active && !this.mirroredRunning && this.mirroredInteractions.length === 0) {
          void this.finishActiveReply();
        }
      }, 250);
      active.settleTimer.unref?.();
    } else if (active.settleTimer && (isRunning || hasPendingInteractions)) {
      clearTimeout(active.settleTimer);
      active.settleTimer = undefined;
    }
  }

  private extractTurnOutput(baselineItemIds: ReadonlySet<string>): {
    readonly text: string;
    readonly hasStreamingAssistant: boolean;
    readonly hasNewOutput: boolean;
  } {
    const zh = this.options.locale() === 'zh';
    const assistantParts: string[] = [];
    const notices: string[] = [];
    const runningTools: string[] = [];
    let changedFilesCount = 0;
    let hasStreamingAssistant = false;
    let hasNewOutput = false;

    for (const id of this.mirroredItemOrder) {
      if (baselineItemIds.has(id)) continue;
      const item = this.mirroredItems.get(id);
      if (!item) continue;
      if (item.kind === 'assistant') {
        if (item.streaming) hasStreamingAssistant = true;
        if (item.markdown.trim()) {
          assistantParts.push(item.markdown.trim());
          hasNewOutput = true;
        }
      } else if (item.kind === 'activity' && item.status === 'running') {
        runningTools.push(item.tool);
      } else if (item.kind === 'changes') {
        changedFilesCount += item.files.length;
      } else if (item.kind === 'notice' && item.level === 'error') {
        notices.push(item.text);
        hasNewOutput = true;
      }
    }

    if (assistantParts.length > 0) {
      const blocks = [assistantParts.join('\n\n')];
      if (changedFilesCount > 0 && !hasStreamingAssistant && !this.mirroredRunning) {
        blocks.push(
          zh ? `---\n📝 本轮共改动 ${changedFilesCount} 个文件` : `---\n📝 Modified ${changedFilesCount} file(s)`,
        );
      }
      if (notices.length > 0) {
        blocks.push(notices.map((n) => `⚠️ ${n}`).join('\n'));
      }
      return { text: blocks.join('\n\n'), hasStreamingAssistant, hasNewOutput };
    }

    if (notices.length > 0) {
      return {
        text: notices.map((n) => `⚠️ ${n}`).join('\n'),
        hasStreamingAssistant,
        hasNewOutput: true,
      };
    }

    if (runningTools.length > 0) {
      const latest = runningTools[runningTools.length - 1]!;
      return {
        text: zh ? `⏳ 正在执行 ${latest}…` : `⏳ Running ${latest}…`,
        hasStreamingAssistant,
        hasNewOutput: false,
      };
    }

    return { text: '', hasStreamingAssistant, hasNewOutput };
  }

  private async finishActiveReply(): Promise<void> {
    const active = this.activeReply;
    if (!active) return;
    this.clearActiveReplyTimers();
    this.activeReply = undefined;

    const { text } = this.extractTurnOutput(active.baselineItemIds);
    const zh = this.options.locale() === 'zh';
    const finalText = text || active.lastRenderedText || (zh ? '本轮已完成。' : 'Turn completed.');
    try {
      await active.handle.finish(finalText);
    } catch (error) {
      this.options.log(`[IM Bot:${active.platform}] finish reply error: ${String(error)}`);
    }
  }

  private clearActiveReplyTimers(): void {
    if (this.activeReply?.settleTimer) {
      clearTimeout(this.activeReply.settleTimer);
      this.activeReply.settleTimer = undefined;
    }
    if (this.activeReply?.fallbackTimer) {
      clearTimeout(this.activeReply.fallbackTimer);
      this.activeReply.fallbackTimer = undefined;
    }
  }
}
